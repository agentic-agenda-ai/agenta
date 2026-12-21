//! Claude Code via claude-agent-acp. The adapter owns the CLI version, native
//! sessions and approval decisions. Never start the interactive claude binary.
use super::super::auth::is_authentication_required;
use super::super::dialect::{AcpDialect, CatalogLaunch};
use super::super::driver::{apply_runtime_env, probe, AcpLaunch};
use crate::{acp_skills, runtime_env, skill_catalog, RuntimeContext};
use agenta_protocol::{ModelCatalogSource, RuntimeAuthStatus, RuntimeInfo, RuntimeKind};
use anyhow::{anyhow, Result};
use async_trait::async_trait;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

pub(super) struct ClaudeDialect;
type Env = BTreeMap<String, String>;
const BINARY: &str = "claude-agent-acp";
const MISSING: &str = "未找到 claude-agent-acp。请安装 @agentclientprotocol/claude-agent-acp 或在运行时设置中指定适配器路径。";

fn binary(home: &Path, configured: &Env) -> Option<PathBuf> {
    // An explicit, stale override must not silently launch another executable.
    if let Some(path) = runtime_env::configured_binary(configured)
        .or_else(|| std::env::var_os("AGENTA_CLAUDE_BIN").map(PathBuf::from))
    {
        return path.is_absolute().then_some(path).filter(|p| p.is_file());
    }
    let managed = home.join("tools/claude-acp/node_modules/.bin").join(BINARY);
    crate::runtime_install::managed_claude(home)
        .into_iter()
        .chain(std::iter::once(managed))
        .chain(
            std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
                .filter(|dir| dir.is_absolute())
                .map(|dir| dir.join(BINARY)),
        )
        .chain(["/opt/homebrew/bin", "/usr/local/bin"].map(|dir| Path::new(dir).join(BINARY)))
        .find(|path| path.is_file())
}

fn command(path: &Path, configured: &Env) -> AcpLaunch {
    let mut launch = AcpLaunch {
        unset_env: &[
            "ANTHROPIC_API_KEY",
            "ANTHROPIC_AUTH_TOKEN",
            "ANTHROPIC_BASE_URL",
            "CLAUDE_CODE_OAUTH_TOKEN",
            "CLAUDE_CONFIG_DIR",
        ],
        program: path.to_string_lossy().into_owned(),
        args: vec!["--hide-claude-auth".into()],
        env: vec![("CLAUDE_AGENT_ACP_PROTOCOL".into(), "v1".into())],
        label: "Claude Code ACP".into(),
    };
    apply_runtime_env(&mut launch, RuntimeKind::Claude, configured);
    launch
}

pub(crate) fn claude_auth_launch(home: &Path, configured: &Env) -> Result<AcpLaunch> {
    let path = binary(home, configured).ok_or_else(|| anyhow!(MISSING))?;
    Ok(command(&path, configured))
}

async fn session_launch(ctx: &RuntimeContext, root: &Path) -> Result<AcpLaunch> {
    let mut launch = claude_auth_launch(&ctx.agenta_home, &ctx.runtime_env)?;
    if ctx.agent.skill_isolation {
        // Keep native transcripts across resumes. Rebuild only Agenta's skill
        // directory, never link or overwrite the user's config or credentials.
        let sources = skill_catalog::configured_roots(
            Some(RuntimeKind::Claude),
            &ctx.codex_source_home,
            &ctx.runtime_env,
        );
        let grants = ctx.agent.skills.clone();
        let dir = root.to_owned();
        tokio::task::spawn_blocking(move || {
            std::fs::create_dir_all(&dir)?;
            anyhow::ensure!(
                !dir.symlink_metadata()?.is_symlink(),
                "无效的 Claude 配置目录"
            );
            let skills = dir.join("skills");
            if skills.try_exists()? {
                std::fs::remove_dir_all(&skills)?;
            }
            acp_skills::materialize(&skills, &grants, &sources)
        })
        .await??;
        launch.env.push((
            "CLAUDE_CONFIG_DIR".into(),
            root.to_string_lossy().into_owned(),
        ));
    }
    Ok(launch)
}

#[async_trait]
impl AcpDialect for ClaudeDialect {
    fn runtime(&self) -> RuntimeKind {
        RuntimeKind::Claude
    }

    fn display_name(&self) -> &'static str {
        self.runtime().display_name()
    }

    fn session_meta(&self, ctx: &RuntimeContext) -> Option<serde_json::Value> {
        let mut options = serde_json::Map::new();
        if ctx.agent.skill_isolation {
            // Only the staged user catalog. Project and local settings can add
            // skills, hooks and servers independently of CLAUDE_CONFIG_DIR.
            options.insert("settingSources".into(), serde_json::json!(["user"]));
            options.insert("strictMcpConfig".into(), true.into());
        }
        if !super::super::permissions::all_permissions_granted(&ctx.agent.permissions) {
            options.insert("allowDangerouslySkipPermissions".into(), false.into());
        }
        (!options.is_empty()).then(|| serde_json::json!({"claudeCode":{"options":options}}))
    }

    // Claude can also auto-approve filesystem commands in acceptEdits.
    fn edits_require_commands(&self) -> bool {
        true
    }

    fn reports_auth_status(&self) -> bool {
        true
    }

    fn logs_stderr(&self) -> bool {
        false
    }

    async fn launch_spec(&self, ctx: &RuntimeContext) -> Result<AcpLaunch> {
        anyhow::ensure!(
            Path::new(&ctx.session_id)
                .file_name()
                .is_some_and(|id| id == ctx.session_id.as_str()),
            "无效的 Claude 会话标识"
        );
        let root = ctx
            .agenta_home
            .join("runtimes/claude-sessions")
            .join(&ctx.session_id);
        session_launch(ctx, &root).await
    }

    async fn prepare_catalog(
        &self,
        ctx: &RuntimeContext,
        probe_dir: &Path,
    ) -> Result<CatalogLaunch> {
        Ok(CatalogLaunch {
            launch: session_launch(ctx, &probe_dir.join("claude")).await?,
            native: false,
        })
    }

    async fn detect(&self, home: &Path, configured: &Env) -> RuntimeInfo {
        let path = binary(home, configured);
        let mut info = RuntimeInfo {
            enabled: true,
            install_source: None,
            update_capability: None,
            probe_duration_ms: None,
            diagnostic_error: None,
            kind: self.runtime(),
            name: self.display_name().into(),
            available: path.is_some(),
            path: path.as_ref().map(|p| p.to_string_lossy().into_owned()),
            checked_at: Some(chrono::Utc::now()),
            logged_in: false,
            auth_status: Some(RuntimeAuthStatus::Unverified),
            adapter_ready: false,
            account_label: None,
            model_source: Some(ModelCatalogSource::Unavailable),
            version: None,
            models: Vec::new(),
            capabilities: self.capabilities(),
            detail: MISSING.into(),
        };
        let Some(path) = path else { return info };
        let launch = command(&path, configured);
        let dir = home
            .join("runtimes/claude-probes")
            .join(uuid::Uuid::new_v4().to_string());
        let result = async {
            tokio::fs::create_dir_all(&dir).await?;
            probe(self.runtime(), &launch, &dir, Duration::from_secs(18)).await
        }
        .await;
        let _ = tokio::fs::remove_dir_all(dir).await;
        let detail = match result {
            Ok(probe) => {
                info.adapter_ready = true;
                info.auth_status = probe.auth_status;
                info.logged_in = info.auth_status == Some(RuntimeAuthStatus::Authenticated);
                info.version = Some(probe.agent_version).filter(|v| !v.is_empty());
                info.capabilities.images = probe.images;
                info.capabilities.resume = probe.resume || probe.load_session;
                info.capabilities.mcp = probe.mcp;
                info.models = probe.models;
                if !info.models.is_empty() {
                    info.model_source = Some(ModelCatalogSource::Live);
                }
                if info.logged_in {
                    "Claude Code ACP 已就绪，登录状态已验证。"
                } else {
                    "Claude Code ACP 已就绪，登录状态未确认。"
                }
            }
            Err(error) if is_authentication_required(&error) => {
                info.adapter_ready = true;
                info.auth_status = Some(RuntimeAuthStatus::AuthenticationRequired);
                "Claude Code 需要授权。请配置可用的 API 凭据后重新检测。"
            }
            Err(error) => {
                info.diagnostic_error = Some(format!("{error:#}"));
                "Claude Code ACP 探测失败，请检查适配器路径、Node.js 和版本兼容性。"
            }
        };
        if info.version.is_none() {
            info.version = crate::runtime_install::claude_adapter_version(home, &path);
        }
        let env = runtime_env::resolve_runtime_env(self.runtime(), configured);
        info.detail = crate::detect::append_proxy_detail(detail.into(), &env);
        info
    }
}
