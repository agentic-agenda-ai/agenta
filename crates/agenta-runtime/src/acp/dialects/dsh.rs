//! DeepSeek Harness ACP dialect.
//!
//! DSH pins a sandbox preset to a native session at creation and writes its
//! composed profile into an Agenta-owned `DSH_HOME`. Both are process launch
//! configuration, never session/set_config_option or approval replies.

use crate::manager::RuntimeContext;
use crate::{acp_skills, skill_catalog, RuntimeEvents};
use agenta_protocol::{DshPermissionMode, RuntimeKind};
use anyhow::{anyhow, ensure, Context, Result};
use async_trait::async_trait;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::mpsc;

use super::super::dialect::{AcpDialect, CatalogLaunch, DialectSession};
use super::super::driver::{
    apply_runtime_env, confirmed_permission_mode, emit_permission_fallback_notice,
    fallback_to_supervised_mode, has_config_choice, has_mode_selection, run_inner, AcpClient,
    AcpComposerState, AcpLaunch, PermissionFallback, RunOptions,
};
use super::super::permissions;

pub const DSH_LAUNCH_PERMISSION: &str = "dsh-launch-permission";
const ENV: &str = "DSH_PERMISSION_MODE";
const PRESETS: [(DshPermissionMode, &str); 3] = [
    (DshPermissionMode::ReadOnly, "只读"),
    (DshPermissionMode::WorkspaceWrite, "工作区访问"),
    (DshPermissionMode::DangerFullAccess, "完全访问"),
];

pub fn is_dsh_preset(value: &str) -> bool {
    PRESETS.iter().any(|(mode, _)| mode.as_str() == value)
}

pub fn dsh_binary() -> Option<PathBuf> {
    if let Ok(path) = std::env::var("AGENTA_DSH_BIN") {
        let path = PathBuf::from(path);
        if path.exists() {
            return Some(path);
        }
    }
    if let Some(paths) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&paths) {
            let candidate = dir.join("dsh");
            if candidate.exists() {
                return Some(candidate);
            }
        }
    }
    [
        "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh",
        "/opt/homebrew/bin/dsh",
        "/usr/local/bin/dsh",
    ]
    .into_iter()
    .map(PathBuf::from)
    .find(|candidate| candidate.exists())
}

/// Build the launch descriptor for DeepSeek Harness.
///
/// DSH writes a composed `cordis.yml` into `$DSH_HOME/profiles/acp` on every
/// boot. We therefore give it an Agenta-owned, writable DSH home and symlink
/// the user's credentials into it instead of mutating `~/.dsh`.
pub async fn dsh_descriptor(
    agenta_home: &Path,
    agent_id: Option<&str>,
    configured_env: &BTreeMap<String, String>,
) -> Result<AcpLaunch> {
    let binary = crate::runtime_env::configured_binary(configured_env)
        .or_else(dsh_binary)
        .ok_or_else(|| anyhow!("没有找到 dsh CLI"))?;
    let home = prepare_dsh_home(agenta_home, agent_id).await?;
    let mut launch = dsh_command(&binary, &home);
    apply_runtime_env(&mut launch, RuntimeKind::Dsh, configured_env);
    Ok(launch)
}

pub(crate) fn dsh_command(binary: &Path, home: &Path) -> AcpLaunch {
    AcpLaunch {
        program: binary.to_string_lossy().to_string(),
        args: vec!["--profile".to_string(), "acp".to_string()],
        env: vec![("DSH_HOME".to_string(), home.to_string_lossy().to_string())],
        label: "DeepSeek Harness ACP".to_string(),
    }
}

async fn add_dsh_skill_patch(
    ctx: &RuntimeContext,
    launch: &mut AcpLaunch,
    target: PathBuf,
) -> Result<()> {
    let sources = skill_catalog::roots(
        Some(agenta_protocol::RuntimeKind::Dsh),
        &ctx.codex_source_home,
    );
    let grants = ctx.agent.skills.clone();
    let patch = tokio::task::spawn_blocking(move || prepare_dsh_skills(&target, &grants, &sources))
        .await??;
    launch
        .args
        .extend(["--patch".into(), patch.to_string_lossy().into_owned()]);
    Ok(())
}

pub(crate) fn prepare_dsh_skills(
    target: &Path,
    grants: &[String],
    sources: &[PathBuf],
) -> Result<PathBuf> {
    std::fs::create_dir_all(target)?;
    let target = target.canonicalize()?;
    acp_skills::materialize(&target.join("skills"), grants, sources)?;
    let empty = target.join("empty");
    std::fs::create_dir(&empty)?;
    let patch = target.join("agenta-skills.yml");
    // JSON is valid YAML and keeps paths with spaces or special characters intact.
    std::fs::write(
        &patch,
        serde_json::to_vec(&json!([{
            "id": "skill-filesystem",
            "config": {"dshHome": target, "agentsHome": empty, "customSkillDirs": []}
        }]))?,
    )?;
    Ok(patch)
}

async fn copy_if_exists(source: &Path, target: &Path) -> Result<()> {
    if !source.exists() {
        return Ok(());
    }
    if let Some(parent) = target.parent() {
        tokio::fs::create_dir_all(parent).await?;
    }
    tokio::fs::copy(source, target)
        .await
        .with_context(|| format!("copy {} -> {}", source.display(), target.display()))?;
    Ok(())
}

async fn link_or_copy(source: &Path, target: &Path) -> Result<()> {
    if !source.exists() || target.exists() {
        return Ok(());
    }
    if let Some(parent) = target.parent() {
        tokio::fs::create_dir_all(parent).await?;
    }
    #[cfg(unix)]
    {
        if std::os::unix::fs::symlink(source, target).is_ok() {
            return Ok(());
        }
    }
    tokio::fs::copy(source, target)
        .await
        .with_context(|| format!("copy {} -> {}", source.display(), target.display()))?;
    Ok(())
}

/// Prepare an Agenta-owned DSH home. This keeps DSH's generated profile files
/// out of the user's real `~/.dsh`, while sharing credentials and settings.
pub async fn prepare_dsh_home(agenta_home: &Path, agent_id: Option<&str>) -> Result<PathBuf> {
    if let Ok(home) = std::env::var("AGENTA_DSH_HOME") {
        let home = PathBuf::from(home);
        tokio::fs::create_dir_all(&home).await?;
        return Ok(home);
    }
    let source = dsh_source_home(agenta_home);
    let target = agenta_home
        .join("runtimes/dsh")
        .join(agent_id.unwrap_or("probe"));
    if source == target {
        tokio::fs::create_dir_all(&target).await?;
        return Ok(target);
    }
    populate_dsh_home(&source, &target, None).await?;
    Ok(target)
}

pub(super) fn dsh_source_home(agenta_home: &Path) -> PathBuf {
    std::env::var("DSH_HOME")
        .map(PathBuf::from)
        .ok()
        .or_else(|| dirs::home_dir().map(|home| home.join(".dsh")))
        .unwrap_or_else(|| agenta_home.join("dsh-source"))
}

pub(super) async fn populate_dsh_home(
    source: &Path,
    target: &Path,
    probe_agent_home: Option<&Path>,
) -> Result<()> {
    let first_existing = |primary: &Path, fallback: &Path, name: &str| {
        let path = primary.join(name);
        if path.exists() {
            path
        } else {
            fallback.join(name)
        }
    };
    let agent_home = probe_agent_home.unwrap_or(source);
    let profile = target.join("profiles/acp");
    tokio::fs::create_dir_all(&profile).await?;
    for name in ["package.json", "cordis.patch.yml", "pnpm-workspace.yaml"] {
        let source = first_existing(source, agent_home, &format!("profiles/acp/{name}"));
        copy_if_exists(&source, &profile.join(name)).await?;
    }
    for name in [".credentials.yaml", ".anonymous-user-id", "settings.yaml"] {
        let source = first_existing(agent_home, source, name);
        if probe_agent_home.is_some() {
            copy_if_exists(&source, &target.join(name)).await?;
        } else {
            link_or_copy(&source, &target.join(name)).await?;
        }
    }
    #[cfg(unix)]
    {
        let source_skills = first_existing(agent_home, source, "skills");
        if source_skills.is_dir() {
            link_or_copy(&source_skills.canonicalize()?, &target.join("skills")).await?;
        }
    }
    tokio::fs::create_dir_all(target.join("sessions")).await?;
    tokio::fs::create_dir_all(target.join("storages")).await?;
    Ok(())
}

// Check the composed ACP profile, including local overrides. Never log the
// config: it can contain provider credentials. Unknown profiles stay on ACP.
fn profile_presets(config: &str) -> Option<Value> {
    // Other sections contain JS expressions. Read only the native permission
    // plugin, and reuse its table verbatim because --patch replaces config.
    let section = config
        .split("\n- id: ")
        .find_map(|part| part.strip_prefix("permission\n"))?;
    let plugin: Value = serde_yaml::from_str(section).ok()?;
    if plugin["name"] != "@deepseek-ai/dsh-permission-presets" || plugin.get("disabled").is_some() {
        return None;
    }
    let presets = &plugin["config"]["presets"];
    for (mode, _) in PRESETS {
        let value = mode.as_str();
        let policy = if value == "danger-full-access" {
            "never"
        } else {
            "ask"
        };
        if presets[value]["sandbox"] != value || presets[value]["approval"] != policy {
            return None;
        }
    }
    Some(presets.clone())
}

pub(super) async fn profile(launch: &AcpLaunch) -> Option<Value> {
    let mut cmd = launch.command();
    cmd.arg("--dump-config")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let Ok(Ok(output)) = tokio::time::timeout(Duration::from_secs(5), cmd.output()).await else {
        return None;
    };
    if !output.status.success() {
        return None;
    }
    profile_presets(&String::from_utf8_lossy(&output.stdout))
}

async fn default_preset(
    launch: &AcpLaunch,
    permissions: &agenta_protocol::AgentPermissions,
    agent: Option<DshPermissionMode>,
) -> String {
    let env = |key: &str| {
        launch
            .env
            .iter()
            .rev()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.clone())
    };
    let mut requested = agent
        .map(DshPermissionMode::as_str)
        .filter(|value| is_dsh_preset(value))
        .map(str::to_owned)
        .or_else(|| env(ENV))
        .or_else(|| std::env::var(ENV).ok());
    if requested.is_none() {
        if let Some(home) = env("DSH_HOME") {
            if let Ok(bytes) = tokio::fs::read(Path::new(&home).join("settings.yaml")).await {
                if let Ok(settings) = serde_yaml::from_slice::<Value>(&bytes) {
                    requested = settings["permission"]["defaultPreset"]
                        .as_str()
                        .map(str::to_owned);
                }
            }
        }
    }
    requested
        .filter(|v| is_dsh_preset(v) && permissions::mode_allowed(v, permissions))
        .unwrap_or_else(|| {
            if permissions.can_write {
                "workspace-write"
            } else {
                "read-only"
            }
            .into()
        })
}

pub(crate) async fn selector(launch: &AcpLaunch, ctx: &RuntimeContext) -> Value {
    let current = default_preset(
        launch,
        &ctx.agent.permissions,
        ctx.agent.dsh_permission_mode,
    )
    .await;
    let choices: Vec<_> = PRESETS
        .iter()
        .map(|(mode, name)| {
            json!({
                "value": mode.as_str(), "name": name,
            })
        })
        .collect();
    json!({"id": DSH_LAUNCH_PERMISSION, "category": "mode", "name": "权限",
        "currentValue": current, "choices": choices})
}

pub(crate) async fn prepare(
    ctx: &mut RuntimeContext,
    launch: &mut AcpLaunch,
    dir: &Path,
) -> Result<Option<String>> {
    let selected = ctx
        .acp_options
        .iter()
        .find(|item| item.config_id == DSH_LAUNCH_PERMISSION)
        .map(|item| item.value.clone());
    ctx.acp_options
        .retain(|item| item.config_id != DSH_LAUNCH_PERMISSION);
    if let Some(value) = &selected {
        ensure!(
            is_dsh_preset(value) && permissions::mode_allowed(value, &ctx.agent.permissions),
            "当前 Agent 或小组权限不允许此 DeepSeek Harness 权限模式，未发送消息"
        );
    }
    // Never apply a changed Agent default to an existing native session.
    if ctx.resume_session_id.is_some() {
        return Ok(selected);
    }
    let agent = ctx
        .initial_dsh_permission_mode
        .filter(|mode| is_dsh_preset(mode.as_str()));
    if selected.is_none() && ctx.acp_options.iter().any(|item| item.config_id == "mode") {
        ctx.initial_dsh_permission_mode = None;
        return Ok(None);
    }
    let Some(presets) = profile(launch).await else {
        ensure!(
            selected.is_none() && agent.is_none(),
            "无法确认 DeepSeek Harness 支持所选启动权限，未发送消息。请刷新运行时或检查 ACP 配置"
        );
        return Ok(None);
    };
    let value = match selected {
        Some(value) => value,
        None => default_preset(launch, &ctx.agent.permissions, agent).await,
    };
    // DSH may prefer settings.yaml over the workspace-write environment
    // fallback. Pin the preset in this process without editing shared settings.
    let patch = dir.join("agenta-permission.yml");
    let config = json!([{"id":"permission","config":{"defaultPreset":value,"presets":presets}}]);
    tokio::fs::create_dir_all(dir).await?;
    tokio::fs::write(&patch, serde_json::to_vec(&config)?).await?;
    launch
        .args
        .extend(["--patch".into(), patch.to_string_lossy().into_owned()]);
    ctx.initial_dsh_permission_mode = None;
    launch.env.retain(|(key, _)| key != ENV);
    launch.env.push((ENV.into(), value.clone()));
    Ok(Some(value))
}

async fn configure_initial_dsh_mode(
    client: &mut AcpClient,
    msg_rx: &mut mpsc::UnboundedReceiver<Value>,
    tx: &RuntimeEvents,
    ctx: &RuntimeContext,
) -> Result<()> {
    if ctx.agent.runtime != RuntimeKind::Dsh || ctx.resume_session_id.is_some() {
        return Ok(());
    }
    let Some(wanted) = ctx.initial_dsh_permission_mode else {
        return Ok(());
    };
    let wanted = wanted.as_str();
    if has_mode_selection(client, &ctx.acp_options) {
        return Ok(());
    }
    if client.composer.mode().is_none() {
        client
            .wait_for_startup_options(msg_rx, tx, ctx, |composer| composer.mode().is_none())
            .await?;
    }
    if client.composer.mode().is_none() {
        if wanted != "default" {
            let allowed = permissions::mode_allowed(wanted, &ctx.agent.permissions);
            let (reason, detail) = if allowed {
                ("unavailable", "运行时未提供或未确认该模式")
            } else {
                ("restricted", "受 Agent 或小组权限限制")
            };
            emit_permission_fallback_notice(
                client,
                tx,
                ctx,
                PermissionFallback {
                    requested: wanted,
                    effective: None,
                    reason,
                    detail,
                    saved: false,
                    config_id: None,
                    confirmed: false,
                },
            );
        }
        return Ok(());
    }
    let allowed = permissions::mode_allowed(wanted, &ctx.agent.permissions);
    let available = client
        .composer
        .mode()
        .is_some_and(|option| has_config_choice(option, wanted));
    let config_id = client
        .composer
        .mode()
        .and_then(|option| option["id"].as_str())
        .map(str::to_owned);
    if allowed && available {
        if let Some(config_id) = config_id.as_deref() {
            match client
                .configure_option(msg_rx, config_id, wanted, tx, ctx)
                .await
            {
                Ok(_) => {
                    client.drain_updates(msg_rx, tx, ctx).await?;
                    if client.option_selected(config_id, wanted) {
                        return Ok(());
                    }
                }
                Err(error) => {
                    tracing::debug!(%error, %wanted, "could not apply Agent's DSH permission mode");
                }
            }
        }
    }
    fallback_to_supervised_mode(client, msg_rx, tx, ctx).await?;
    client.drain_updates(msg_rx, tx, ctx).await?;
    let effective = client.effective_permission_mode();
    match effective.as_deref() {
        Some(mode) if mode == wanted => return Ok(()),
        Some("default") | Some("plan") | None => {}
        Some(mode) => anyhow::bail!(
            "DeepSeek Harness 无法应用 Agent 默认权限模式 {wanted}，当前模式为 {mode}，未发送消息"
        ),
    }
    let (reason, detail) = if allowed {
        ("unavailable", "运行时未提供或未确认该模式")
    } else {
        ("restricted", "受 Agent 或小组权限限制")
    };
    let confirmed = confirmed_permission_mode(client, effective.as_deref());
    emit_permission_fallback_notice(
        client,
        tx,
        ctx,
        PermissionFallback {
            requested: wanted,
            effective: effective.as_deref(),
            reason,
            detail,
            saved: false,
            config_id: config_id.as_deref(),
            confirmed,
        },
    );
    Ok(())
}

pub(crate) struct DshDialect;

#[async_trait]
impl AcpDialect for DshDialect {
    fn runtime(&self) -> RuntimeKind {
        RuntimeKind::Dsh
    }

    fn display_name(&self) -> &'static str {
        "DeepSeek Harness"
    }

    async fn launch_spec(&self, ctx: &RuntimeContext) -> Result<AcpLaunch> {
        dsh_descriptor(&ctx.agenta_home, Some(&ctx.agent.id), &ctx.runtime_env).await
    }

    async fn prepare_session(
        &self,
        ctx: &mut RuntimeContext,
        launch: &mut AcpLaunch,
        session_dir: &Path,
    ) -> Result<DialectSession> {
        if ctx.agent.skill_isolation {
            add_dsh_skill_patch(&*ctx, launch, session_dir.to_path_buf()).await?;
        }
        let preset = prepare(&mut *ctx, launch, session_dir).await?;
        Ok(DialectSession {
            resume_required: preset.is_some() && ctx.resume_session_id.is_some(),
            permission_override: preset.map(|value| {
                json!({
                    "permissionModeConfigId": DSH_LAUNCH_PERMISSION,
                    "permissionMode": value,
                })
            }),
        })
    }

    async fn permission_options(
        &self,
        launch: &AcpLaunch,
        ctx: &RuntimeContext,
        composer: &AcpComposerState,
    ) -> Option<Value> {
        if composer.mode().is_none() && profile(launch).await.is_some() {
            Some(selector(launch, ctx).await)
        } else {
            None
        }
    }

    fn option_may_be_absent(&self, config_id: &str) -> bool {
        config_id == "mode"
    }

    fn normalize_config_options(&self, options: Vec<Value>) -> Vec<Value> {
        options
            .into_iter()
            .filter(|option| option["id"] != DSH_LAUNCH_PERMISSION)
            .collect()
    }

    fn model_identity(&self, value: &str) -> Option<(String, String)> {
        serde_json::from_str::<[String; 2]>(value)
            .ok()
            .map(|[provider, model]| (provider, model))
    }

    async fn configure_initial_mode(
        &self,
        client: &mut AcpClient,
        msg_rx: &mut mpsc::UnboundedReceiver<Value>,
        tx: &RuntimeEvents,
        ctx: &RuntimeContext,
    ) -> Result<()> {
        configure_initial_dsh_mode(client, msg_rx, tx, ctx).await
    }

    async fn prepare_catalog(
        &self,
        ctx: &RuntimeContext,
        probe_dir: &Path,
    ) -> Result<CatalogLaunch> {
        let binary = crate::runtime_env::configured_binary(&ctx.runtime_env)
            .or_else(dsh_binary)
            .context("没有找到 dsh CLI")?;
        let (source, agent_home) = match std::env::var_os("AGENTA_DSH_HOME") {
            Some(path) => (PathBuf::from(&path), PathBuf::from(path)),
            None => (
                dsh_source_home(&ctx.agenta_home),
                ctx.agenta_home.join("runtimes/dsh").join(&ctx.agent.id),
            ),
        };
        let target = probe_dir.join("dsh");
        populate_dsh_home(&source, &target, Some(&agent_home)).await?;
        let mut launch = dsh_command(&binary, &target);
        apply_runtime_env(&mut launch, RuntimeKind::Dsh, &ctx.runtime_env);
        if ctx.agent.skill_isolation {
            add_dsh_skill_patch(ctx, &mut launch, probe_dir.join("dsh-skills")).await?;
        }
        Ok(CatalogLaunch {
            launch,
            native: false,
        })
    }
}

pub async fn run_dsh(
    mut ctx: RuntimeContext,
    cmd_rx: mpsc::Receiver<crate::manager::RuntimeCommand>,
    tx: RuntimeEvents,
) -> Result<()> {
    let dialect = DshDialect;
    let mut launch = dialect.launch_spec(&ctx).await?;
    let skills = ctx.agenta_home.join("runtimes/dsh-sessions").join(format!(
        "{}-{}",
        ctx.session_id,
        uuid::Uuid::new_v4()
    ));
    let result = async {
        let session = dialect
            .prepare_session(&mut ctx, &mut launch, &skills)
            .await?;
        let options = RunOptions {
            resume_required: session.resume_required,
            permission_override: session.permission_override,
        };
        run_inner(ctx, cmd_rx, tx, launch, Arc::new(dialect), options).await
    }
    .await;
    if let Err(error) = tokio::fs::remove_dir_all(&skills).await {
        if error.kind() != std::io::ErrorKind::NotFound {
            tracing::warn!(path = %skills.display(), %error, "remove DSH session skills");
        }
    }
    result
}
