use agenta_core::service;
use agenta_core::Store;
use agenta_node::WorktreeManager;
use agenta_protocol::{Bootstrap, Machine, RuntimeInfo, ServerEvent};
use agenta_runtime::{detect_runtimes, RuntimeManager};
use anyhow::{Context, Result};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Instant;
use tokio::sync::{broadcast, mpsc, RwLock};

#[derive(Clone)]
pub struct AppState {
    pub store: Store,
    pub home: PathBuf,
    pub codex_source_home: PathBuf,
    pub runtimes: Arc<RwLock<Vec<RuntimeInfo>>>,
    pub machines: Vec<Machine>,
    pub runtime_manager: RuntimeManager,
    pub worktrees: WorktreeManager,
    pub broadcast_tx: broadcast::Sender<ServerEvent>,
    pub started_at: Instant,
}

impl AppState {
    pub async fn new() -> Result<Self> {
        let home = agenta_home();
        tokio::fs::create_dir_all(&home)
            .await
            .with_context(|| format!("create AGENTA_HOME {}", home.display()))?;
        let store = Store::open(&home.join("agenta.db")).await?;
        let codex_source_home = std::env::var("CODEX_HOME")
            .map(PathBuf::from)
            .ok()
            .or_else(|| dirs::home_dir().map(|home| home.join(".codex")))
            .unwrap_or_else(|| home.join("codex-source"));
        let worktrees = WorktreeManager::new(&home);
        let (broadcast_tx, _) = broadcast::channel(512);
        let (event_tx, event_rx) = mpsc::unbounded_channel();
        let runtime_manager = RuntimeManager::new(event_tx, home.join("runtimes/codex"));

        let runtimes = detect_runtimes(&home).await;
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

        let state = Self {
            store,
            home,
            codex_source_home,
            runtimes: Arc::new(RwLock::new(runtimes)),
            machines: vec![machine],
            runtime_manager,
            worktrees,
            broadcast_tx,
            started_at: Instant::now(),
        };
        tokio::spawn(crate::events::consume(state.clone(), event_rx));
        Ok(state)
    }

    pub async fn bootstrap(&self) -> Result<Bootstrap> {
        let runtimes = self.runtimes.read().await.clone();
        service::snapshot(
            &self.store,
            &runtimes,
            &self.machines,
            &self.home.to_string_lossy(),
        )
        .await
    }

    pub async fn refresh_runtimes(&self) -> Vec<RuntimeInfo> {
        let runtimes = detect_runtimes(&self.home).await;
        *self.runtimes.write().await = runtimes.clone();
        let _ = self.broadcast_tx.send(ServerEvent::Runtimes {
            runtimes: runtimes.clone(),
        });
        runtimes
    }

    pub fn broadcast(&self, event: ServerEvent) {
        let _ = self.broadcast_tx.send(event);
    }

    pub fn uptime_secs(&self) -> u64 {
        self.started_at.elapsed().as_secs()
    }
}

pub fn agenta_home() -> PathBuf {
    if let Ok(home) = std::env::var("AGENTA_HOME") {
        return PathBuf::from(home);
    }
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".agenta")
}
