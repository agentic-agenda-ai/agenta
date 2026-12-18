use crate::acp;
use crate::lifecycle::RuntimeEvents;
use crate::manager::{RuntimeCommand, RuntimeContext};
use agenta_protocol::{ContextInjectionMode, RuntimeCapabilities, RuntimeKind};
use anyhow::{anyhow, Result};
use async_trait::async_trait;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::mpsc;

/// Bound native setup so a hung launch or resume never leaves a session in
/// `starting`. The default derives from stable capabilities; a dialect can
/// override it when transcript replay is known to be slower.
pub fn setup_timeout_for(
    capabilities: &RuntimeCapabilities,
    require_resume: bool,
    restart_only: bool,
) -> Duration {
    match capabilities.context_injection {
        // Loading an ACP conversation can replay a long transcript. Give the
        // background attach extra time without extending interactive RPCs.
        ContextInjectionMode::PromptEnvelope if restart_only && capabilities.resume => {
            Duration::from_secs(90)
        }
        // Resuming a native Codex thread should fail fast instead of waiting
        // for the generic interactive budget.
        ContextInjectionMode::NativeAdditionalContext if require_resume => Duration::from_secs(20),
        _ => Duration::from_secs(45),
    }
}

/// One runtime driver behind the manager. The manager selects an adapter by
/// runtime kind and never branches on concrete provider names itself.
#[async_trait]
pub trait RuntimeAdapter: Send + Sync {
    fn kind(&self) -> RuntimeKind;

    fn capabilities(&self) -> RuntimeCapabilities {
        self.kind().capabilities()
    }

    fn setup_timeout(&self, require_resume: bool, restart_only: bool) -> Duration {
        setup_timeout_for(&self.capabilities(), require_resume, restart_only)
    }

    /// Fake has no native setup handshake for a brand-new session.
    fn waits_for_ready(&self, _require_resume: bool) -> bool {
        true
    }

    /// Translate a dialect-specific sign-in failure into the user-facing hint.
    fn is_authentication_error(&self, _error: &anyhow::Error) -> bool {
        false
    }

    /// Session-scoped temp path a one-shot turn leaves behind.
    fn oneshot_cleanup_path(&self, _ctx: &RuntimeContext) -> Option<PathBuf> {
        None
    }

    async fn run(
        &self,
        ctx: RuntimeContext,
        cmd_rx: mpsc::Receiver<RuntimeCommand>,
        tx: RuntimeEvents,
    ) -> Result<()>;
}

pub struct FakeAdapter;

#[async_trait]
impl RuntimeAdapter for FakeAdapter {
    fn kind(&self) -> RuntimeKind {
        RuntimeKind::Fake
    }

    fn waits_for_ready(&self, require_resume: bool) -> bool {
        require_resume
    }

    async fn run(
        &self,
        ctx: RuntimeContext,
        cmd_rx: mpsc::Receiver<RuntimeCommand>,
        tx: RuntimeEvents,
    ) -> Result<()> {
        crate::fake::run(ctx, cmd_rx, tx).await
    }
}

pub struct CodexAdapter;

#[async_trait]
impl RuntimeAdapter for CodexAdapter {
    fn kind(&self) -> RuntimeKind {
        RuntimeKind::Codex
    }

    fn oneshot_cleanup_path(&self, ctx: &RuntimeContext) -> Option<PathBuf> {
        Some(
            ctx.agenta_home
                .join("runtimes/codex-sessions")
                .join(&ctx.session_id),
        )
    }

    async fn run(
        &self,
        ctx: RuntimeContext,
        cmd_rx: mpsc::Receiver<RuntimeCommand>,
        tx: RuntimeEvents,
    ) -> Result<()> {
        crate::codex::run(ctx, cmd_rx, tx).await
    }
}

pub struct AcpDshAdapter;

#[async_trait]
impl RuntimeAdapter for AcpDshAdapter {
    fn kind(&self) -> RuntimeKind {
        RuntimeKind::Dsh
    }

    async fn run(
        &self,
        ctx: RuntimeContext,
        cmd_rx: mpsc::Receiver<RuntimeCommand>,
        tx: RuntimeEvents,
    ) -> Result<()> {
        crate::acp::run_dsh(ctx, cmd_rx, tx).await
    }
}

pub struct AcpAntigravityAdapter;

#[async_trait]
impl RuntimeAdapter for AcpAntigravityAdapter {
    fn kind(&self) -> RuntimeKind {
        RuntimeKind::Antigravity
    }

    fn is_authentication_error(&self, error: &anyhow::Error) -> bool {
        acp::is_authentication_required(error)
    }

    async fn run(
        &self,
        ctx: RuntimeContext,
        cmd_rx: mpsc::Receiver<RuntimeCommand>,
        tx: RuntimeEvents,
    ) -> Result<()> {
        crate::acp::run_antigravity(ctx, cmd_rx, tx).await
    }
}

/// The manager resolves every runtime through this Arc registry.
#[derive(Clone)]
pub struct RuntimeAdapterRegistry {
    adapters: HashMap<RuntimeKind, Arc<dyn RuntimeAdapter>>,
}

impl Default for RuntimeAdapterRegistry {
    fn default() -> Self {
        Self::new()
    }
}

impl RuntimeAdapterRegistry {
    pub fn new() -> Self {
        let mut registry = Self {
            adapters: HashMap::new(),
        };
        registry.insert(Arc::new(FakeAdapter));
        registry.insert(Arc::new(CodexAdapter));
        registry.insert(Arc::new(AcpDshAdapter));
        registry.insert(Arc::new(AcpAntigravityAdapter));
        registry
    }

    pub fn insert(&mut self, adapter: Arc<dyn RuntimeAdapter>) {
        self.adapters.insert(adapter.kind(), adapter);
    }

    pub fn get(&self, kind: RuntimeKind) -> Result<Arc<dyn RuntimeAdapter>> {
        self.adapters
            .get(&kind)
            .cloned()
            .ok_or_else(|| anyhow!("未注册运行时适配器：{}", kind.as_str()))
    }

    /// Tests inject a fixture ACP launch so process-exit paths never touch the
    /// user's real DSH/Antigravity installation. Keep each runtime's declared
    /// capabilities and timeout budget while running the fixture transport.
    #[cfg(test)]
    pub fn with_acp_launch(launch: acp::AcpLaunch) -> Self {
        let mut registry = Self {
            adapters: HashMap::new(),
        };
        for kind in [
            RuntimeKind::Fake,
            RuntimeKind::Codex,
            RuntimeKind::Dsh,
            RuntimeKind::Antigravity,
        ] {
            registry.insert(Arc::new(AcpLaunchAdapter {
                kind,
                launch: launch.clone(),
            }));
        }
        registry
    }
}

#[cfg(test)]
struct AcpLaunchAdapter {
    kind: RuntimeKind,
    launch: acp::AcpLaunch,
}

#[cfg(test)]
#[async_trait]
impl RuntimeAdapter for AcpLaunchAdapter {
    fn kind(&self) -> RuntimeKind {
        self.kind
    }

    fn waits_for_ready(&self, require_resume: bool) -> bool {
        require_resume || self.kind != RuntimeKind::Fake
    }

    fn is_authentication_error(&self, error: &anyhow::Error) -> bool {
        self.kind == RuntimeKind::Antigravity && acp::is_authentication_required(error)
    }

    fn oneshot_cleanup_path(&self, ctx: &RuntimeContext) -> Option<PathBuf> {
        (self.kind == RuntimeKind::Codex).then(|| {
            ctx.agenta_home
                .join("runtimes/codex-sessions")
                .join(&ctx.session_id)
        })
    }

    async fn run(
        &self,
        ctx: RuntimeContext,
        cmd_rx: mpsc::Receiver<RuntimeCommand>,
        tx: RuntimeEvents,
    ) -> Result<()> {
        acp::run(ctx, cmd_rx, tx, self.launch.clone()).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn runtime_kinds() -> [RuntimeKind; 4] {
        [
            RuntimeKind::Fake,
            RuntimeKind::Codex,
            RuntimeKind::Dsh,
            RuntimeKind::Antigravity,
        ]
    }

    #[test]
    fn registry_resolves_every_runtime_and_its_capabilities() {
        let registry = RuntimeAdapterRegistry::new();
        for kind in runtime_kinds() {
            let adapter = registry.get(kind).unwrap();
            assert_eq!(adapter.kind(), kind);
            assert_eq!(adapter.capabilities(), kind.capabilities());
        }
    }

    #[test]
    fn setup_timeout_derives_from_capabilities_and_keeps_attach_budget() {
        let registry = RuntimeAdapterRegistry::new();
        for kind in [RuntimeKind::Antigravity, RuntimeKind::Dsh] {
            let adapter = registry.get(kind).unwrap();
            assert_eq!(adapter.setup_timeout(true, true), Duration::from_secs(90));
            assert_eq!(adapter.setup_timeout(true, false), Duration::from_secs(45));
            assert_eq!(adapter.setup_timeout(false, false), Duration::from_secs(45));
        }
        let codex = registry.get(RuntimeKind::Codex).unwrap();
        assert_eq!(codex.setup_timeout(true, true), Duration::from_secs(20));
        assert_eq!(codex.setup_timeout(true, false), Duration::from_secs(20));
        assert_eq!(codex.setup_timeout(false, false), Duration::from_secs(45));

        let fake = registry.get(RuntimeKind::Fake).unwrap();
        assert_eq!(fake.setup_timeout(false, false), Duration::from_secs(45));
        assert!(!fake.waits_for_ready(false));
        assert!(fake.waits_for_ready(true));
    }

    #[test]
    fn registry_insert_replaces_the_adapter_used_for_dispatch() {
        struct StubAdapter;

        #[async_trait]
        impl RuntimeAdapter for StubAdapter {
            fn kind(&self) -> RuntimeKind {
                RuntimeKind::Fake
            }

            fn capabilities(&self) -> RuntimeCapabilities {
                RuntimeCapabilities {
                    images: true,
                    ..Default::default()
                }
            }

            async fn run(
                &self,
                _ctx: RuntimeContext,
                _cmd_rx: mpsc::Receiver<RuntimeCommand>,
                _tx: RuntimeEvents,
            ) -> Result<()> {
                Ok(())
            }
        }

        let mut registry = RuntimeAdapterRegistry::new();
        registry.insert(Arc::new(StubAdapter));
        let adapter = registry.get(RuntimeKind::Fake).unwrap();
        assert!(adapter.capabilities().images);
        assert_eq!(
            registry.get(RuntimeKind::Codex).unwrap().capabilities(),
            RuntimeKind::Codex.capabilities()
        );
    }

    #[test]
    fn only_antigravity_translates_authentication_errors() {
        let registry = RuntimeAdapterRegistry::new();
        let error = anyhow!("Authentication required");
        assert!(registry
            .get(RuntimeKind::Antigravity)
            .unwrap()
            .is_authentication_error(&error));
        assert!(!registry
            .get(RuntimeKind::Dsh)
            .unwrap()
            .is_authentication_error(&error));
        assert!(!registry
            .get(RuntimeKind::Codex)
            .unwrap()
            .is_authentication_error(&error));
    }

    #[test]
    fn codex_owns_a_one_shot_session_cleanup_path() {
        let registry = RuntimeAdapterRegistry::new();
        let ctx = RuntimeContext {
            session_id: "oneshot".into(),
            agent: agenta_protocol::Agent {
                id: "agent".into(),
                name: "Agent".into(),
                title: String::new(),
                description: String::new(),
                avatar: String::new(),
                color: String::new(),
                runtime: RuntimeKind::Codex,
                model: String::new(),
                effort: agenta_protocol::Effort::Medium,
                reasoning_effort: None,
                codex_account_id: None,
                antigravity_permission_mode: None,
                dsh_permission_mode: None,
                approval_reviewer: Default::default(),
                system_prompt: String::new(),
                skills: Vec::new(),
                skill_isolation: false,
                inherit_global_memory: true,
                permissions: Default::default(),
                bot: None,
                created_at: chrono::Utc::now(),
                updated_at: chrono::Utc::now(),
            },
            kickoff: None,
            workspace: None,
            cwd: "/tmp".into(),
            approval_reviewer: Default::default(),
            codex_source_home: PathBuf::from("/tmp"),
            agenta_home: PathBuf::from("/tmp/agenta-home"),
            mcp: None,
            resume_session_id: None,
            send_initial_prompt: true,
            initial_prompt: Some("review".into()),
            initial_attachments: Vec::new(),
            require_acp_model: false,
            acp_options: Vec::new(),
            initial_antigravity_permission_mode: None,
            initial_dsh_permission_mode: None,
            effort_override: None,
            history_context: None,
            context_notes: None,
            permission_mode: None,
            codex_options: None,
            runtime_env: Default::default(),
        };
        assert_eq!(
            registry
                .get(RuntimeKind::Codex)
                .unwrap()
                .oneshot_cleanup_path(&ctx),
            Some(PathBuf::from(
                "/tmp/agenta-home/runtimes/codex-sessions/oneshot"
            ))
        );
        assert_eq!(
            registry
                .get(RuntimeKind::Dsh)
                .unwrap()
                .oneshot_cleanup_path(&ctx),
            None
        );
    }
}

pub fn fallback_default_model(runtime: RuntimeKind) -> Option<&'static str> {
    match runtime {
        RuntimeKind::Codex => None,
        RuntimeKind::Dsh => Some("deepseek-v4.1-flash"),
        RuntimeKind::Antigravity => Some("gemini-pro"),
        RuntimeKind::Fake => Some("fake-smart"),
    }
}

pub fn model_label(runtime: RuntimeKind, model_id: &str) -> String {
    if runtime == RuntimeKind::Dsh {
        if let Ok([_, model]) = serde_json::from_str::<[String; 2]>(model_id) {
            if !model.is_empty() {
                return model;
            }
        }
    }
    model_id.to_owned()
}

pub const PRESET_PROVIDER: RuntimeKind = RuntimeKind::Codex;

/// Native artifact layouts belong to the provider, outside workspace discovery.
pub fn native_artifact_root(
    home: &std::path::Path,
    session: &agenta_protocol::Session,
) -> Option<PathBuf> {
    match session.runtime {
        RuntimeKind::Antigravity => crate::antigravity_artifact_root(
            home,
            &session.id,
            &session.agent_id,
            session.native_session_id.as_deref()?,
        ),
        _ => None,
    }
}
