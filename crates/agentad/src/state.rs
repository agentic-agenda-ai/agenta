mod maintenance;
mod session_locks;
use session_locks::SessionLockPool;
use agenta_core::service;
use agenta_core::Store;
use agenta_node::WorktreeManager;
use agenta_protocol::{
    Bootstrap, Machine, RuntimeAuthStatus, RuntimeInfo, RuntimeKind, RuntimeSubscriptionQuota,
    ServerEvent, SourceInfo,
};
use agenta_runtime::{detect_runtimes, RuntimeManager};
use agenta_source::{github, LarkBotConfig, PendingSourceEvent, SourceConfig, SourceManager};
use anyhow::{Context, Result};
use chrono::Utc;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;
use tokio::sync::{broadcast, mpsc, Mutex, RwLock};

#[derive(Clone)]
pub struct AppState {
    pub store: Store,
    pub home: PathBuf,
    pub auth_token: String,
    pub asset_token: String,
    /// The port the daemon actually bound. Agent tools call back through it.
    pub port: u16,
    /// The `agenta-mcp` bridge handed to each runtime, when it is installed.
    pub mcp_bin: Option<PathBuf>,
    pub codex_source_home: PathBuf,
    pub runtimes: Arc<RwLock<Vec<RuntimeInfo>>>,
    pub machines: Vec<Machine>,
    pub runtime_manager: RuntimeManager,
    pub worktrees: WorktreeManager,
    pub session_updates: Arc<SessionLockPool>,
    pub(crate) maintenance: maintenance::Maintenance,
    pub space_worker_updates: Arc<Mutex<()>>,
    pub acp_model_updates: Arc<Mutex<()>>,
    pub broadcast_tx: broadcast::Sender<ServerEvent>,
    pub sources: Arc<RwLock<Vec<SourceInfo>>>,
    pub catalogs: Arc<crate::catalog_cache::Catalogs>,
    pub runtime_updates: Arc<crate::runtime_update::Updates>,
    pub runtime_auth: Arc<crate::runtime_auth::RuntimeAuthManager>,
    pub lark_setup: Arc<crate::feishu::SetupManager>,
    pub lark_bindings: Arc<Mutex<()>>,
    pub source_manager: Arc<Mutex<Option<SourceManager>>>,
    pub source_event_tx: mpsc::UnboundedSender<PendingSourceEvent>,
    pub source_status_tx: mpsc::UnboundedSender<SourceInfo>,
    pub started_at: Instant,
}

impl AppState {
    pub async fn new(port: u16) -> Result<Self> {
        let home = agenta_home();
        tokio::fs::create_dir_all(&home)
            .await
            .with_context(|| format!("create AGENTA_HOME {}", home.display()))?;
        let store = Store::open(&home.join("agenta.db")).await?;
        load_environment_id(&store).await?;
        let auth_token = write_auth_token(&home).await?;
        let codex_source_home = std::env::var("CODEX_HOME")
            .map(PathBuf::from)
            .ok()
            .or_else(|| dirs::home_dir().map(|home| home.join(".codex")))
            .unwrap_or_else(|| home.join("codex-source"));
        let worktrees = WorktreeManager::new(&home);
        let (broadcast_tx, _) = broadcast::channel(512);
        let (event_tx, event_rx) = mpsc::unbounded_channel();
        let runtime_manager = RuntimeManager::new(event_tx, home.join("runtimes/codex"));
        let (source_event_tx, source_event_rx) = mpsc::unbounded_channel();
        let (source_status_tx, source_status_rx) = mpsc::unbounded_channel();

        let mut settings = store.settings(&home.to_string_lossy()).await?;
        if settings.background_limits.is_none() {
            if let Some(limits) = crate::scheduler::legacy_background_limits() {
                settings.background_limits = Some(limits);
                store.save_settings(&settings).await?;
            }
        }
        let runtime_env = crate::runtime_auth::environments(&home, &settings, None).await;
        let catalogs = Arc::new(crate::catalog_cache::Catalogs::default());
        let cached = catalogs.restore(&home, &runtime_env, &settings.runtime_config).await;
        let warm = cached.is_some();
        let runtimes = match cached {
            Some(runtimes) => runtimes,
            None => {
                let mut runtimes = detect_runtimes(&home, &runtime_env, &settings.runtime_config).await;
                catalogs.remember(&home, &runtime_env, &settings.runtime_config, None, &mut runtimes).await;
                runtimes
            }
        };
        for runtime in &runtimes {
            tracing::info!(
                kind = runtime.kind.as_str(),
                available = runtime.available,
                logged_in = runtime.logged_in,
                adapter_ready = runtime.adapter_ready,
                models = runtime.models.len(),
                "runtime detected"
            );
        }

        let machine = Machine {
            id: "local".to_string(),
            name: "本机".to_string(),
            kind: "local".to_string(),
            status: "online".to_string(),
            detail: home.to_string_lossy().to_string(),
            is_local: true,
        };

        let mut state = Self {
            store,
            home,
            auth_token,
            asset_token: uuid::Uuid::new_v4().simple().to_string(),
            port,
            mcp_bin: resolve_mcp_bin(),
            codex_source_home,
            runtimes: Arc::new(RwLock::new(runtimes)),
            machines: vec![machine],
            runtime_manager,
            worktrees,
            session_updates: Default::default(),
            maintenance: Default::default(),
            space_worker_updates: Default::default(),
            acp_model_updates: Default::default(),
            broadcast_tx,
            sources: Arc::new(RwLock::new(Vec::new())),
            catalogs,
            runtime_updates: Default::default(),
            runtime_auth: Default::default(),
            lark_setup: Default::default(),
            lark_bindings: Default::default(),
            source_manager: Arc::new(Mutex::new(None)),
            source_event_tx,
            source_status_tx,
            started_at: Instant::now(),
        };
        crate::rpc::reconcile_ungrouped_todo_sessions(&state)
            .await
            .map_err(|error| anyhow::anyhow!(error.message))?;
        state.recover_sessions().await?;
        crate::conversation_queue::recover(&state).await?;
        state.maintenance = maintenance::Maintenance::start(state.store.clone(), state.session_updates.clone());
        tokio::spawn(crate::events::consume(state.clone(), event_rx));
        tokio::spawn(crate::sources::persist_events(
            state.store.clone(),
            source_event_rx,
        ));
        tokio::spawn(crate::sources::consume_status(
            state.clone(),
            source_status_rx,
        ));
        state.refresh_sources().await?;
        let mut drift = agenta_runtime::protocol_drift::subscribe();
        let runtimes = Arc::downgrade(&state.runtimes);
        let updates = state.broadcast_tx.downgrade();
        tokio::spawn(async move {
            while drift.changed().await.is_ok() {
                let (Some(list), Some(tx)) = (runtimes.upgrade(), updates.upgrade()) else {
                    break;
                };
                let current = list.read().await;
                let mut runtimes = current.clone();
                agenta_runtime::protocol_drift::decorate(&mut runtimes);
                let _ = tx.send(ServerEvent::Runtimes { runtimes });
            }
        });
        if warm {
            let app = state.clone();
            tokio::spawn(async move { app.redetect(false).await; });
        }
        Ok(state)
    }

    /// A daemon restart cannot keep provider processes alive. The service
    /// marks mid-flight sessions interrupted while preserving the native
    /// conversation ids and turn evidence needed by startup recovery.
    async fn recover_sessions(&self) -> Result<()> {
        let recovered = service::recover_active_sessions(&self.store).await?;
        if recovered > 0 {
            tracing::info!(recovered, "marked interrupted sessions after restart");
        }
        Ok(())
    }

    pub async fn bootstrap(&self) -> Result<Bootstrap> {
        let mut runtimes = self.runtimes.read().await.clone();
        agenta_runtime::protocol_drift::decorate(&mut runtimes);
        let mut bootstrap = service::snapshot(
            &self.store,
            &runtimes,
            &self.machines,
            &self.home.to_string_lossy(),
        )
        .await?;
        // Account snapshots keep their own live catalog. Runtime-wide overrides are
        // applied on read so deleting a custom model never requires probing every account.
        for account in &mut bootstrap.codex_accounts {
            let kind = account.runtime.kind;
            let cfg = bootstrap
                .settings
                .runtime_config
                .get(kind.as_str())
                .cloned()
                .unwrap_or_default();
            account.runtime.enabled = cfg.enabled != Some(false);
            account.runtime.permission_mode_option = self.catalogs.account_mode(&account.id, kind).await;
            agenta_runtime::detect::merge_custom_models(&mut account.runtime, &cfg);
        }
        bootstrap.asset_token = Some(self.asset_token.clone());
        bootstrap.sources = self.sources.read().await.clone();
        Ok(bootstrap)
    }

    /// Rebuild the source adapters from the current Agent/Workspace state.
    /// Called after onboarding and after any mutation that can add or remove a
    /// Lark bot binding or a GitHub-backed workspace.
    pub async fn refresh_sources(&self) -> Result<()> {
        let mut agents = self.store.active_agents().await?;
        let archived_groups: std::collections::HashSet<_> = self.store.list_groups().await?
            .into_iter().filter(|g| g.archived).map(|g|g.id).collect();
        agents.retain(|agent| !agent.bot.as_ref().is_some_and(|bot|
            bot.group_id.as_ref().is_some_and(|id| archived_groups.contains(id))));
        let workspaces = self.store.list_workspaces().await?;
        let lark_cli = find_cli("AGENTA_LARK_CLI", "lark-cli");

        // Older bindings predate owner_open_id. Resolve it once from the
        // existing lark-cli login and persist it; if that fails the bot stays
        // connected but drops every message (fail closed).
        if let Some(cli) = &lark_cli {
            for agent in &mut agents {
                let Some(bot) = agent.bot.as_ref() else {
                    continue;
                };
                let profile = bot.lark_profile.trim().to_string();
                let has_owner = bot
                    .owner_open_id
                    .as_deref()
                    .is_some_and(|owner| !owner.trim().is_empty());
                if profile.is_empty() || has_owner {
                    continue;
                }
                match agenta_source::lark::whoami_open_id(cli, &profile).await {
                    Some(owner) => {
                        if let Some(bot) = agent.bot.as_mut() {
                            bot.owner_open_id = Some(owner);
                        }
                        agent.updated_at = Utc::now();
                        self.store.save_agent(agent).await?;
                    }
                    None => tracing::warn!(
                        profile,
                        agent = %agent.name,
                        "无法自动获取飞书 owner_open_id，消息将被忽略"
                    ),
                }
            }
        }

        let bots = agents
            .iter()
            .filter_map(|agent| {
                let bot = agent.bot.as_ref()?;
                if bot.lark_profile.trim().is_empty() {
                    return None;
                }
                Some(LarkBotConfig {
                    agent_id: agent.id.clone(),
                    agent_name: agent.name.clone(),
                    profile: bot.lark_profile.trim().to_string(),
                    owner_open_id: bot.owner_open_id.clone(),
                })
            })
            .collect();

        let github = workspaces
            .iter()
            .filter_map(|workspace| {
                let remote = workspace.git_remote.as_deref()?;
                let repo = github::repo_slug(remote)?;
                Some(agenta_source::GithubRepoConfig {
                    workspace_id: workspace.id.clone(),
                    name: workspace.name.clone(),
                    path: PathBuf::from(&workspace.path),
                    repo,
                })
            })
            .collect();

        let config = SourceConfig {
            lark_cli,
            bots,
            github,
        };

        let mut manager = self.source_manager.lock().await;
        if let Some(previous) = manager.take() {
            previous.shutdown().await;
        }
        *self.sources.write().await = Vec::new();
        *manager = Some(SourceManager::start(
            config,
            self.source_event_tx.clone(),
            self.source_status_tx.clone(),
        ));
        Ok(())
    }

    // The existing account table is shared by login and detection. Never
    // hand an account directory to a different runtime, even if both support
    // home directory isolation.
    pub(crate) async fn account_home(
        &self,
        kind: RuntimeKind,
        id: &str,
    ) -> Result<PathBuf, agenta_protocol::RpcError> {
        use crate::rpc::{conflict, internal, invalid_params, not_found};
        if !agenta_runtime::auth::auth_descriptor(kind).supports_account_isolation() {
            return Err(invalid_params("此运行时不支持多账号"));
        }
        let account = self.store.codex_account(id).await.map_err(internal)?
            .filter(|account| account.runtime.kind == kind)
            .ok_or_else(|| not_found("运行时账号不存在，请重新选择"))?;
        let home = Path::new(&account.home).canonicalize().map_err(internal)?;
        if home != Path::new(&account.home) {
            return Err(conflict("账号目录已变更，请重新检查账号"));
        }
        Ok(home)
    }

    pub async fn detect_one(
        &self,
        kind: RuntimeKind,
        account_id: Option<&str>,
    ) -> Result<RuntimeInfo, agenta_protocol::RpcError> {
        use crate::rpc::{codex_accounts, internal};
        let profile = if let Some(id) = account_id {
            Some(self.account_home(kind, id).await?)
        } else {
            None
        };
        let managed = agenta_runtime::runtime_install::managed_override(&self.home, kind);
        let settings = self
            .store
            .settings(&self.home.to_string_lossy())
            .await
            .map_err(internal)?;
        let cfg = settings
            .runtime_config
            .get(kind.as_str())
            .cloned()
            .unwrap_or_default();
        let env = if cfg.enabled == Some(false) {
            BTreeMap::new()
        } else {
            crate::runtime_auth::environments(&self.home, &settings, Some(kind))
                .await
                .remove(kind.as_str())
                .unwrap_or_default()
        };
        self.catalogs.invalidate(kind);
        let mut info =
            agenta_runtime::detect::detect_one(&self.home, kind, &env, &cfg, profile.as_deref())
                .await;
        let current = self
            .store
            .settings(&self.home.to_string_lossy())
            .await
            .map_err(internal)?;
        if settings.runtime_config.get(kind.as_str()) != current.runtime_config.get(kind.as_str())
            || settings.runtime_env.get(kind.as_str()) != current.runtime_env.get(kind.as_str())
        {
            return Err(crate::rpc::conflict("检测期间配置已变更，请重新检测"));
        }
        if managed != agenta_runtime::runtime_install::managed_override(&self.home, kind) {
            return Err(crate::rpc::conflict("检测期间运行时入口已变更，请重新检测"));
        }
        self.catalogs.invalidate(kind);
        self.catalogs.remember(&self.home, &BTreeMap::from([(kind.as_str().into(), env)]),
            &settings.runtime_config, account_id, std::slice::from_mut(&mut info)).await;
        if let Some(id) = account_id {
            if info.enabled {
                codex_accounts::publish_runtime(self, id, &info).await?;
            }
        } else {
            let mut runtimes = self.runtimes.write().await;
            // A slow probe of the old executable must not undo a completed switch.
            if managed != agenta_runtime::runtime_install::managed_override(&self.home, kind) {
                return Err(crate::rpc::conflict("检测期间运行时入口已变更，请重新检测"));
            }
            if let Some(existing) = runtimes.iter_mut().find(|entry| entry.kind == kind) {
                *existing = info.clone();
            } else {
                runtimes.push(info.clone());
            }
            self.broadcast(ServerEvent::Runtimes {
                runtimes: runtimes.clone(),
            });
        }
        Ok(info)
    }

    pub async fn refresh_runtimes(&self) -> Vec<RuntimeInfo> {
        self.redetect(true).await
    }

    async fn redetect(&self, explicit: bool) -> Vec<RuntimeInfo> {
        let Ok(settings) = self.store.settings(&self.home.to_string_lossy()).await else {
            return self.runtimes.read().await.clone();
        };
        let managed = |kind| agenta_runtime::runtime_install::managed_override(&self.home, kind);
        let before = self.runtimes.read().await.iter()
            .map(|r| (r.kind, managed(r.kind)))
            .collect::<Vec<_>>();
        if explicit {
            for (kind, _) in &before {
                self.catalogs.invalidate(*kind);
            }
        }
        let env = crate::runtime_auth::environments(&self.home, &settings, None).await;
        let mut runtimes = Box::pin(detect_runtimes(&self.home, &env, &settings.runtime_config)).await;
        let latest = self.store.settings(&self.home.to_string_lossy()).await;
        let mut current = self.runtimes.write().await;
        if !latest.is_ok_and(|new| new.runtime_config == settings.runtime_config && new.runtime_env == settings.runtime_env)
            || before.iter().any(|(kind, previous)| *previous != managed(*kind)) {
            return current.clone();
        }
        self.catalogs.remember(&self.home, &env, &settings.runtime_config, None, &mut runtimes).await;
        if explicit {
            for info in &runtimes {
                self.catalogs.invalidate(info.kind);
            }
        }
        *current = runtimes.clone();
        self.broadcast(ServerEvent::Runtimes {
            runtimes: runtimes.clone(),
        });
        runtimes
    }

    pub async fn observe_runtime_auth(&self, kind: RuntimeKind, auth_status: RuntimeAuthStatus) {
        let mut runtimes = self.runtimes.write().await;
        let Some(runtime) = runtimes
            .iter_mut()
            .find(|info| info.kind == kind && info.auth_status.is_some())
        else {
            return;
        };
        if runtime.auth_status == Some(auth_status) {
            return;
        }
        self.catalogs.forget(&self.home, kind).await;
        runtime.auth_status = Some(auth_status);
        runtime.logged_in = auth_status == RuntimeAuthStatus::Authenticated;
        runtime.adapter_ready = true;
        runtime.detail = if runtime.logged_in {
            format!("{} 会话通过了登录验证。", runtime.name)
        } else {
            format!("{} 需要登录。登录后可重新检测。", runtime.name)
        };
        self.broadcast(ServerEvent::Runtimes {
            runtimes: runtimes.clone(),
        });
    }

    pub async fn runtime_env_for(&self, runtime: RuntimeKind) -> BTreeMap<String, String> {
        let Ok(settings) = self.store.settings(&self.home.to_string_lossy()).await else {
            return BTreeMap::new();
        };
        let mut env = crate::runtime_auth::environments(&self.home, &settings, Some(runtime))
            .await
            .remove(runtime.as_str())
            .unwrap_or_default();
        if let Some(cfg) = settings
            .runtime_config
            .get(runtime.as_str())
            .filter(|cfg| !cfg.custom_models.is_empty())
        {
            let ids = cfg
                .custom_models
                .iter()
                .map(|m| m.id.as_str())
                .collect::<Vec<_>>();
            env.insert(
                agenta_runtime::runtime_env::CUSTOM_MODELS.into(),
                ids.join("\n"),
            );
        }
        env
    }

    pub async fn subscription_quotas(
        &self,
        runtime: Option<RuntimeKind>,
    ) -> Result<Vec<RuntimeSubscriptionQuota>> {
        let settings = self.store.settings(&self.home.to_string_lossy()).await?;
        Ok(self
            .runtime_manager
            .subscription_quotas(
                runtime,
                &self.home,
                &self.codex_source_home,
                &crate::runtime_auth::environments(&self.home, &settings, runtime).await,
            )
            .await)
    }

    pub fn broadcast(&self, mut event: ServerEvent) {
        if let ServerEvent::Runtimes { runtimes } = &mut event {
            agenta_runtime::protocol_drift::decorate(runtimes);
        }
        let _ = self.broadcast_tx.send(event);
    }

    pub fn mcp_bridge(&self, member: bool, has_todo: bool) -> Option<agenta_runtime::McpBridge> {
        self.mcp_bin
            .as_ref()
            .map(|command| agenta_runtime::McpBridge {
                member,
                has_todo,
                command: command.clone(),
                port: self.port,
            })
    }

    pub async fn environment_id(&self) -> Result<String> {
        load_environment_id(&self.store).await
    }

    pub fn uptime_secs(&self) -> u64 {
        self.started_at.elapsed().as_secs()
    }
}

pub fn find_cli(env: &str, name: &str) -> Option<PathBuf> {
    if let Ok(path) = std::env::var(env) {
        if !path.trim().is_empty() {
            return Some(PathBuf::from(path));
        }
    }
    let output = std::process::Command::new("which")
        .arg(name)
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let path = String::from_utf8_lossy(&output.stdout).trim().to_string();
    (!path.is_empty()).then(|| PathBuf::from(path))
}

async fn load_environment_id(store: &Store) -> Result<String> {
    // Keep the identity with the database, independently of the listener and token.
    const SELECT_ID: &str = "SELECT value FROM meta WHERE key = 'environment_id'";
    if let Some(id) = sqlx::query_scalar(SELECT_ID)
        .fetch_optional(store.pool())
        .await?
    {
        return Ok(id);
    }
    sqlx::query("INSERT OR IGNORE INTO meta (key, value) VALUES ('environment_id', ?)")
        .bind(uuid::Uuid::new_v4().to_string())
        .execute(store.pool())
        .await?;
    Ok(sqlx::query_scalar(SELECT_ID)
        .fetch_one(store.pool())
        .await?)
}

pub fn find_lark_cli() -> Option<PathBuf> {
    find_cli("AGENTA_LARK_CLI", "lark-cli")
}

/// The MCP bridge ships next to the daemon. Tests and packaged apps can point
/// at it explicitly; a missing bridge only disables the Agent tools.
fn resolve_mcp_bin() -> Option<PathBuf> {
    if let Ok(path) = std::env::var("AGENTA_MCP_BIN") {
        let path = PathBuf::from(path);
        if path.is_file() {
            return Some(path);
        }
        tracing::warn!(path = %path.display(), "AGENTA_MCP_BIN does not exist");
    }
    let exe = std::env::current_exe().ok()?;
    let mut dirs = vec![exe.parent()?.to_path_buf()];
    // `cargo test` runs from target/debug/deps, one level below the binaries.
    if let Some(parent) = exe.parent().and_then(Path::parent) {
        dirs.push(parent.to_path_buf());
    }
    dirs.into_iter()
        .map(|dir| dir.join("agenta-mcp"))
        .find(|candidate| candidate.is_file())
}

/// A per-daemon bearer token. It is written with mode 0600 so the Electron
/// shell (same user) can read it, while a web page cannot.
async fn write_auth_token(home: &Path) -> Result<String> {
    let token = uuid::Uuid::new_v4().simple().to_string();
    let path = home.join("auth.token");
    tokio::fs::write(&path, &token)
        .await
        .with_context(|| format!("write {}", path.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        tokio::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))
            .await
            .with_context(|| format!("chmod {}", path.display()))?;
    }
    Ok(token)
}

pub fn agenta_home() -> PathBuf {
    if let Ok(home) = std::env::var("AGENTA_HOME") {
        return PathBuf::from(home);
    }
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".agenta")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn environment_id_survives_reopening_and_is_database_scoped() {
        let root =
            std::env::temp_dir().join(format!("agenta-environment-{}", uuid::Uuid::new_v4()));
        tokio::fs::create_dir_all(&root).await.unwrap();
        let path = root.join("a.db");
        let store = Store::open(&path).await.unwrap();
        let id = load_environment_id(&store).await.unwrap();
        store.pool().close().await;
        let reopened = Store::open(&path).await.unwrap();
        let other = Store::open(&root.join("b.db")).await.unwrap();
        assert_eq!(load_environment_id(&reopened).await.unwrap(), id);
        assert_ne!(load_environment_id(&other).await.unwrap(), id);
        reopened.pool().close().await;
        other.pool().close().await;
        tokio::fs::remove_dir_all(root).await.unwrap();
    }
}
