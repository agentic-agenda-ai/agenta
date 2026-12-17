use agenta_protocol::{
    AcpOptionSelection, Agent, AntigravityPermissionMode, ApprovalReviewer, CodexTurnOptions,
    DshPermissionMode, RuntimeKind, RuntimeSubscriptionQuota, SessionEvent, SessionEventKind,
    SessionStatus, Todo, Workspace,
};
use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tokio::sync::{mpsc, oneshot, RwLock};
use tokio::task::{AbortHandle, JoinHandle};

use crate::lifecycle::RuntimeEventStager;
use crate::{
    acp, codex, fake, subscription_quotas::SubscriptionQuotas, RuntimeEvent, RuntimeEvents,
};

/// One ordered section of session context passed from the daemon to a runtime.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContextEntry {
    /// Stable section id such as `agenta_tools` or `agenta_todo`.
    pub key: &'static str,
    pub text: String,
    /// True only for fixed in-program rules. User and external data stays false.
    pub trusted: bool,
}

/// Structured session context assembled by the daemon.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ContextNotes {
    pub entries: Vec<ContextEntry>,
}

impl ContextNotes {
    /// Fixed Agenta rules that a runtime may place in its trusted channel.
    pub fn push_application(&mut self, key: &'static str, text: impl Into<String>) {
        self.entries.push(ContextEntry {
            key,
            text: text.into(),
            trusted: true,
        });
    }

    /// Data from the user, group, Todo, or memory. Runtimes must keep it
    /// separate from trusted instructions.
    pub fn push_untrusted(&mut self, key: &'static str, text: impl Into<String>) {
        self.entries.push(ContextEntry {
            key,
            text: text.into(),
            trusted: false,
        });
    }

    /// An update may arrive while the first turn is deferred by a native command.
    pub(crate) fn merge_pending(&mut self, update: Self) {
        for entry in update.entries {
            if let Some(current) = self.entries.iter_mut().find(|old| old.key == entry.key) {
                *current = entry;
            } else {
                self.entries.push(entry);
            }
        }
    }

    pub fn is_empty(&self) -> bool {
        self.entries.iter().all(|entry| entry.text.trim().is_empty())
    }
}

/// Everything a runtime needs to start one session.
#[derive(Debug, Clone)]
pub struct RuntimeContext {
    pub session_id: String,
    pub agent: Agent,
    pub todo: Option<Todo>,
    pub workspace: Option<Workspace>,
    pub cwd: String,
    /// Who reviews Codex approval requests. Read again on every turn so a
    /// per-session override applies without restarting the runtime.
    pub approval_reviewer: ApprovalReviewer,
    pub codex_source_home: PathBuf,
    pub agenta_home: PathBuf,
    /// The Agent tools bridge. Absent when the binary is not installed, in
    /// which case the runtime starts without the Agenta MCP server.
    pub mcp: Option<McpBridge>,
    /// Provider-native conversation id to resume, when one was persisted.
    pub resume_session_id: Option<String>,
    /// Only a brand-new Agenta session gets the Todo prompt. Restarts and
    /// resumed sessions must never replay it.
    pub send_initial_prompt: bool,
    /// Explicit first user message. Takes precedence over the generated Todo
    /// prompt when `send_initial_prompt` is true.
    pub initial_prompt: Option<String>,
    pub initial_attachments: Vec<RuntimeAttachment>,
    /// An explicit ACP model override must be accepted before the first prompt.
    pub require_acp_model: bool,
    pub acp_options: Vec<AcpOptionSelection>,
    /// Agent preset for a new Antigravity session, superseded by a session mode.
    pub initial_antigravity_permission_mode: Option<AntigravityPermissionMode>,
    /// Agent preset for a new DSH session, superseded by a session mode.
    pub initial_dsh_permission_mode: Option<DshPermissionMode>,
    pub effort_override: Option<String>,
    pub history_context: Option<String>,
    /// Structured context prepended to the first user message: durable memory,
    /// group/Todo data, and fixed rules. Never replayed on resume.
    pub context_notes: Option<ContextNotes>,
    pub permission_mode: Option<String>,
    pub codex_options: Option<CodexTurnOptions>,
    /// Persisted per-runtime environment overrides from `AppSettings.runtime_env`.
    pub runtime_env: BTreeMap<String, String>,
}

#[derive(Debug, Clone)]
pub struct McpBridge {
    pub member: bool,
    pub command: PathBuf,
    pub port: u16,
}

impl McpBridge {
    /// The daemon injects the session identity; the Agent never supplies it.
    pub fn env(&self, ctx: &RuntimeContext) -> Vec<(String, String)> {
        let mut env = vec![
            (
                "AGENTA_HOME".to_string(),
                ctx.agenta_home.to_string_lossy().into_owned(),
            ),
            ("AGENTA_SESSION_ID".to_string(), ctx.session_id.clone()),
            ("AGENTA_PORT".to_string(), self.port.to_string()),
        ];
        if self.member {
            env.push(("AGENTA_SESSION_MEMBER".to_string(), "1".to_string()));
        }
        env
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RuntimeAttachment {
    pub path: PathBuf,
    pub name: String,
    pub mime_type: String,
}

#[derive(Debug)]
pub enum RuntimeCommand {
    Send {
        text: String,
        attachments: Vec<RuntimeAttachment>,
        codex_options: Option<CodexTurnOptions>,
        queue_id: Option<String>,
        approval_reviewer: ApprovalReviewer,
        event_data: Option<serde_json::Value>,
        context_notes: Option<ContextNotes>,
    },
    Resume {
        native_session_id: String,
        codex_options: Option<CodexTurnOptions>,
        approval_reviewer: ApprovalReviewer,
        restart_seq: Option<i64>,
        reply: oneshot::Sender<Result<()>>,
    },
    Steer {
        expected_turn_id: String,
        text: String,
        attachments: Vec<RuntimeAttachment>,
        queue_id: Option<String>,
        reply: oneshot::Sender<Result<serde_json::Value>>,
    },
    ConfigureAcpModel {
        model_id: String,
        reply: oneshot::Sender<Result<()>>,
    },
    ConfigureAcpOption {
        config_id: String,
        value: String,
        reply: oneshot::Sender<Result<acp::AcpOptionConfirmation>>,
    },
    ConfigureAcpEffort {
        effort: String,
        reply: oneshot::Sender<Result<acp::AcpOptionConfirmation>>,
    },
    AnswerQuestion {
        request_id: String,
        answers: BTreeMap<String, Vec<String>>,
        reply: oneshot::Sender<Result<()>>,
    },
    ConfigurePermissions {
        mode: String,
        reply: oneshot::Sender<Result<PermissionUpdate>>,
    },
    Interrupt { expected_anchor: Option<String> },
    Approve {
        approval_id: String,
        decision: String,
        content: Option<serde_json::Value>,
        reply: Option<oneshot::Sender<Result<()>>>,
    },
    Hibernate {
        native_id: Option<String>,
        reply: oneshot::Sender<()>,
    },
    Stop,
}

#[derive(Debug, PartialEq, Eq)]
pub enum PermissionUpdate {
    Confirmed,
    NextTurn,
}

pub const CONTINUE_IN_CONTEXT_PROMPT: &str = "请根据原会话和已有结果确认上一轮状态。工作已完成时直接汇报结果；还有未完成事项时，从断点继续并保留已完成的工作。";

pub(crate) fn resume_notice(
    session_id: &str,
    manual_text: &str,
    restart_seq: Option<i64>,
) -> SessionEvent {
    let (text, data) = match restart_seq {
        Some(seq) => (
            "已自动继续原会话。",
            serde_json::json!({"autoResume": true, "reason": "daemonRestart", "restartSeq": seq}),
        ),
        None => (
            manual_text,
            serde_json::json!({"autoResume": true, "reason": "manualResume"}),
        ),
    };
    let mut event = SessionEvent::new(session_id, 0, SessionEventKind::Notice).text(text);
    event.data = Some(data);
    event
}

#[derive(Debug)]
pub enum SteerError {
    TurnUnavailable,
    Unconfirmed,
}

impl std::fmt::Display for SteerError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::TurnUnavailable => "目标回合已变更或尚未启动。",
            Self::Unconfirmed => "未收到立即发送的确认，请检查对话后再发送。",
        })
    }
}

impl std::error::Error for SteerError {}

struct SessionHandle {
    tx: mpsc::Sender<RuntimeCommand>,
    join: JoinHandle<()>,
    events: RuntimeEvents,
}

/// Keeps the readiness result tied to the runtime that was actually started.
pub struct RestartReadiness(RuntimeEvents);

impl RestartReadiness {
    pub async fn wait(&self) -> Result<()> {
        self.0.wait_for_resume().await
    }

    pub fn was_cancelled(&self) -> bool {
        self.0.retired()
    }
}

/// A strict Antigravity resume that stages startup events until the caller
/// confirms the requested permission mode and activates the runtime.
pub struct PermissionSwitch {
    inner: Option<PermissionSwitchInner>,
}

struct PermissionSwitchInner {
    manager: RuntimeManager,
    session_id: String,
    events: RuntimeEvents,
    abort: AbortHandle,
    expected_native_id: String,
    expected_mode: String,
    validated: bool,
}

impl PermissionSwitch {
    pub async fn wait(&mut self) -> Result<()> {
        let inner = self
            .inner
            .as_mut()
            .ok_or_else(|| anyhow!("权限切换句柄已失效"))?;
        inner.validated = false;
        inner.events.wait_for_resume().await?;
        if inner.events.retired() {
            return Err(anyhow!("权限切换已取消"));
        }
        if inner.abort.is_finished() {
            return Err(anyhow!("权限切换启动进程已退出"));
        }
        let startup = inner
            .events
            .startup_events()
            .ok_or_else(|| anyhow!("权限切换未确认启动事件"))?;
        validate_permission_switch_startup(
            &startup,
            &inner.session_id,
            &inner.expected_native_id,
            &inner.expected_mode,
        )?;
        inner.validated = true;
        if let Err(error) = ensure_permission_switch_current(inner) {
            inner.validated = false;
            return Err(error);
        }
        Ok(())
    }

    /// Verify that the validated switch instance is still live before the
    /// caller persists the target mode or commits the staged events.
    pub fn ensure_current(&self) -> Result<()> {
        let inner = self
            .inner
            .as_ref()
            .ok_or_else(|| anyhow!("权限切换句柄已失效"))?;
        ensure_permission_switch_current(inner)
    }

    pub fn commit(mut self) -> Result<()> {
        self.ensure_current()?;
        // Keep the drop guard armed until the provider is ready to accept input.
        let inner = self.inner.as_ref().expect("validated switch");
        anyhow::ensure!(inner.events.commit_staged(), "权限切换期间运行时状态已变化");
        self.inner.take();
        Ok(())
    }
}

impl Drop for PermissionSwitch {
    fn drop(&mut self) {
        let Some(inner) = self.inner.take() else {
            return;
        };
        cleanup_uncommitted_permission_switch(inner);
    }
}

fn cleanup_uncommitted_permission_switch(inner: PermissionSwitchInner) {
    inner.events.retire();
    inner.abort.abort();
    if let Ok(mut sessions) = inner.manager.sessions.try_write() {
        let matches = sessions
            .get(&inner.session_id)
            .is_some_and(|handle| handle.events.same_instance(&inner.events));
        if matches {
            if let Some(handle) = sessions.remove(&inner.session_id) {
                handle.events.retire();
                handle.join.abort();
            }
        }
    };
}

fn ensure_permission_switch_current(inner: &PermissionSwitchInner) -> Result<()> {
    anyhow::ensure!(inner.validated, "权限切换尚未确认就绪");
    anyhow::ensure!(!inner.events.retired(), "权限切换已取消");
    anyhow::ensure!(!inner.abort.is_finished(), "权限切换启动进程已退出");
    anyhow::ensure!(
        !inner.events.pending_approval(),
        "权限切换启动期间出现待审批请求"
    );
    if let Ok(sessions) = inner.manager.sessions.try_read() {
        let current = sessions.get(&inner.session_id).is_some_and(|handle| {
            handle.events.same_instance(&inner.events)
                && !handle.events.retired()
                && !handle.join.is_finished()
        });
        anyhow::ensure!(current, "权限切换实例已失效");
    }
    Ok(())
}

fn is_permission_switch_failure(event: &SessionEvent) -> bool {
    event.kind == SessionEventKind::Error
        || matches!(event.status.as_deref(), Some("failed" | "interrupted"))
        || (event.kind == SessionEventKind::TurnCompleted
            && matches!(event.status.as_deref(), Some("failed" | "cancelled")))
}

fn is_pending_approval_event(event: &SessionEvent) -> bool {
    event.kind == SessionEventKind::ApprovalRequested
        || event.status.as_deref() == Some("waiting_approval")
}

fn has_permission_fallback(event: &SessionEvent) -> bool {
    event.data.as_ref().is_some_and(|data| {
        ["acpPermissionFallback", "antigravityPermissionFallback"]
            .iter()
            .any(|key| data.get(*key).is_some_and(|value| !value.is_null()))
    })
}

fn validate_permission_switch_startup(
    events: &[SessionEvent],
    expected_session_id: &str,
    expected_native_id: &str,
    expected_mode: &str,
) -> Result<()> {
    let mut native_confirmed = false;
    let mut final_mode: Option<&str> = None;
    for event in events {
        if event.session_id != expected_session_id {
            return Err(anyhow!("权限切换收到了其他会话的事件"));
        }
        if is_permission_switch_failure(event) {
            let detail = event.text.as_deref().unwrap_or("运行时返回失败");
            return Err(anyhow!("权限切换启动失败：{detail}"));
        }
        if is_pending_approval_event(event) {
            return Err(anyhow!("权限切换启动期间出现待审批请求"));
        }
        if has_permission_fallback(event) {
            return Err(anyhow!("权限切换启动期间发生权限回退"));
        }
        if let Some(native_id) = event
            .data
            .as_ref()
            .and_then(|data| data.get("nativeSessionId"))
        {
            let native_id = native_id
                .as_str()
                .filter(|id| !id.is_empty())
                .ok_or_else(|| anyhow!("权限切换未确认原会话的原生 ID"))?;
            if native_id != expected_native_id {
                return Err(anyhow!("权限切换恢复了不同的原生会话：{native_id}"));
            }
            native_confirmed = true;
        }
        if let Some(composer) = event.data.as_ref().and_then(|data| data.get("composer")) {
            if let Some(mode) = composer.get("permissionMode") {
                final_mode = mode.as_str();
            }
        }
    }
    anyhow::ensure!(native_confirmed, "权限切换未确认原会话的原生 ID");
    anyhow::ensure!(
        final_mode == Some(expected_mode),
        "权限切换未确认目标权限模式：期望 {expected_mode}，实际 {}",
        final_mode.unwrap_or("未报告")
    );
    Ok(())
}

fn setup_timeout(runtime: RuntimeKind, require_resume: bool, restart_only: bool) -> Duration {
    match (runtime, require_resume, restart_only) {
        // Loading an ACP conversation can replay a long transcript. Give the
        // background attach extra time without extending interactive RPCs.
        (RuntimeKind::Antigravity | RuntimeKind::Dsh, _, true) => Duration::from_secs(90),
        (RuntimeKind::Codex, true, _) => Duration::from_secs(20),
        _ => Duration::from_secs(45),
    }
}

pub struct SendReservation {
    sender: mpsc::Sender<RuntimeCommand>,
    events: RuntimeEvents,
}

impl SendReservation {
    pub async fn wait_ready(&self) -> Result<()> {
        self.events.wait_for_resume().await
    }

    pub fn reject(&self) {
        self.events.reject_send();
    }

    pub fn was_cancelled(&self) -> bool {
        self.events.retired()
    }
}

/// Owns live runtime processes. Sessions are keyed by Agenta session id.
#[derive(Clone)]
pub struct RuntimeManager {
    sessions: Arc<RwLock<HashMap<String, SessionHandle>>>,
    subscription_quotas: Arc<SubscriptionQuotas>,
    event_tx: mpsc::UnboundedSender<RuntimeEvent>,
    codex_home_root: PathBuf,
    /// Tests inject a fixture ACP launch so process-exit paths never touch the
    /// user's real DSH/Antigravity installation.
    #[cfg(test)]
    acp_launch: Option<acp::AcpLaunch>,
    #[cfg(test)]
    setup_timeout_override: Option<Duration>,
}

impl RuntimeManager {
    pub fn new(event_tx: mpsc::UnboundedSender<RuntimeEvent>, codex_home_root: PathBuf) -> Self {
        Self {
            sessions: Arc::new(RwLock::new(HashMap::new())),
            subscription_quotas: Default::default(),
            event_tx,
            codex_home_root,
            #[cfg(test)]
            acp_launch: None,
            #[cfg(test)]
            setup_timeout_override: None,
        }
    }

    #[cfg(test)]
    fn with_acp_launch(mut self, launch: acp::AcpLaunch) -> Self {
        self.acp_launch = Some(launch);
        self
    }

    #[cfg(test)]
    fn with_setup_timeout(mut self, timeout: Duration) -> Self {
        self.setup_timeout_override = Some(timeout);
        self
    }

    fn setup_timeout_for(
        &self,
        runtime: RuntimeKind,
        require_resume: bool,
        restart_only: bool,
    ) -> Duration {
        #[cfg(test)]
        if let Some(timeout) = self.setup_timeout_override {
            return timeout;
        }
        setup_timeout(runtime, require_resume, restart_only)
    }

    pub fn codex_home_root(&self) -> &PathBuf {
        &self.codex_home_root
    }

    pub async fn subscription_quotas(
        &self,
        runtime: Option<RuntimeKind>,
        cwd: &Path,
        codex_source_home: &Path,
        runtime_env: &BTreeMap<String, BTreeMap<String, String>>,
    ) -> Vec<RuntimeSubscriptionQuota> {
        self.subscription_quotas
            .read(runtime, cwd, codex_source_home, runtime_env)
            .await
    }

    pub async fn start(&self, ctx: RuntimeContext) -> Result<()> {
        self.start_with_resume(ctx, false).await
    }

    pub async fn start_with_resume(&self, ctx: RuntimeContext, require_resume: bool) -> Result<()> {
        self.start_runtime(ctx, require_resume, false).await?;
        Ok(())
    }

    pub async fn start_for_restart(&self, ctx: RuntimeContext) -> Result<RestartReadiness> {
        Ok(RestartReadiness(self.start_runtime(ctx, true, true).await?))
    }

    pub async fn start_permission_switch(
        &self,
        ctx: RuntimeContext,
        expected_mode: String,
    ) -> Result<PermissionSwitch> {
        anyhow::ensure!(!expected_mode.trim().is_empty(), "权限切换需要目标权限模式");
        let expected_native_id = ctx
            .resume_session_id
            .clone()
            .filter(|id| !id.trim().is_empty())
            .ok_or_else(|| anyhow!("权限切换需要原会话的原生 ID"))?;
        let session_id = ctx.session_id.clone();
        let stager = RuntimeEventStager::new(self.event_tx.clone());
        let (events, abort) = self
            .start_runtime_inner(ctx, true, true, Some(stager))
            .await?;
        Ok(PermissionSwitch {
            inner: Some(PermissionSwitchInner {
                manager: self.clone(),
                session_id,
                events,
                abort,
                expected_native_id,
                expected_mode,
                validated: false,
            }),
        })
    }

    async fn start_runtime(
        &self,
        ctx: RuntimeContext,
        require_resume: bool,
        restart_only: bool,
    ) -> Result<RuntimeEvents> {
        Ok(self
            .start_runtime_inner(ctx, require_resume, restart_only, None)
            .await?
            .0)
    }

    async fn start_runtime_inner(
        &self,
        ctx: RuntimeContext,
        require_resume: bool,
        restart_only: bool,
        switch_stager: Option<RuntimeEventStager>,
    ) -> Result<(RuntimeEvents, AbortHandle)> {
        anyhow::ensure!(
            !require_resume
                || (!ctx.send_initial_prompt
                    && ctx
                        .resume_session_id
                        .as_deref()
                        .is_some_and(|id| !id.trim().is_empty())),
            "严格恢复需要原生会话 ID，且只能发送后续消息"
        );
        let permission_switch = switch_stager.is_some();
        let mut sessions = self.sessions.write().await;
        if permission_switch {
            let active = sessions
                .get(&ctx.session_id)
                .is_some_and(|h| !h.events.retired() && !h.join.is_finished());
            if active {
                return Err(anyhow!(
                    "会话已有运行实例，无法切换权限：{}",
                    ctx.session_id
                ));
            }
            if let Some(previous) = sessions.remove(&ctx.session_id) {
                previous.events.retire();
                previous.join.abort();
                let _ = previous.join.await;
            }
        } else {
            if sessions
                .get(&ctx.session_id)
                .is_some_and(|h| !h.events.retired() && !h.join.is_finished())
            {
                return Err(anyhow!("会话已在运行：{}", ctx.session_id));
            }
            if let Some(previous) = sessions.remove(&ctx.session_id) {
                previous.events.retire();
                let _ = previous.join.await;
            }
            sessions.retain(|_, h| {
                !h.join.is_finished() || !(h.events.retired() || h.events.settled())
            });
        }

        let (cmd_tx, cmd_rx) = mpsc::channel(32);
        // Start RPCs return before native setup completes. Waiting for the
        // ready handshake in the spawned task bounds a hung new-session setup
        // without blocking the caller. Fake has no setup handshake to guard.
        let wait_ready = require_resume || ctx.agent.runtime != agenta_protocol::RuntimeKind::Fake;
        let setup_timeout = self.setup_timeout_for(ctx.agent.runtime, require_resume, restart_only);
        let events = if let Some(stager) = switch_stager {
            RuntimeEvents::for_permission_switch(stager)
        } else if restart_only {
            RuntimeEvents::for_restart(self.event_tx.clone())
        } else {
            RuntimeEvents::new_with_ready(
                self.event_tx.clone(),
                !ctx.send_initial_prompt,
                require_resume,
                wait_ready,
            )
        };
        let event_tx = events.clone();
        let session_id = ctx.session_id.clone();
        #[cfg(test)]
        let test_acp_launch = self.acp_launch.clone();
        let join = tokio::spawn(async move {
            let new_session_start = ctx.send_initial_prompt && !require_resume;
            // Every runtime uses the same transcript for the user's first message.
            let prompt = ctx.initial_prompt.as_deref().unwrap_or_default();
            if ctx.send_initial_prompt
                && (!prompt.trim().is_empty() || !ctx.initial_attachments.is_empty())
            {
                event_tx.send(user_message_event(
                    &ctx.session_id,
                    prompt,
                    &ctx.initial_attachments,
                ));
            } else if ctx.send_initial_prompt {
                if let Some(todo) = ctx.todo.as_ref() {
                    let mut kickoff =
                        SessionEvent::new(&ctx.session_id, 0, SessionEventKind::Notice);
                    kickoff.title = Some("自动开工指令".to_string());
                    kickoff.text = Some(kickoff_prompt_preview(&ctx, todo));
                    kickoff.data = Some(serde_json::json!({ "kickoffPrompt": true }));
                    event_tx.send(kickoff);
                }
            }
            let run = async {
                #[cfg(test)]
                if let Some(launch) = test_acp_launch {
                    return acp::run(ctx.clone(), cmd_rx, event_tx.clone(), launch).await;
                }
                match ctx.agent.runtime {
                    agenta_protocol::RuntimeKind::Fake => {
                        fake::run(ctx.clone(), cmd_rx, event_tx.clone()).await
                    }
                    agenta_protocol::RuntimeKind::Codex => {
                        codex::run(ctx.clone(), cmd_rx, event_tx.clone()).await
                    }
                    agenta_protocol::RuntimeKind::Dsh => {
                        acp::run_dsh(ctx.clone(), cmd_rx, event_tx.clone()).await
                    }
                    agenta_protocol::RuntimeKind::Antigravity => {
                        acp::run_antigravity(ctx.clone(), cmd_rx, event_tx.clone()).await
                    }
                }
            };
            let mut run = Box::pin(run);
            let result = if wait_ready {
                // Bound native setup even if the initiating RPC disconnects.
                tokio::select! {
                    result = &mut run => result,
                    ready = tokio::time::timeout(setup_timeout, event_tx.wait_for_resume()) => {
                        match ready {
                            Ok(Ok(())) => run.await,
                            Ok(Err(error)) => {
                                drop(run);
                                Err(error)
                            }
                            Err(_) => {
                                // Setup may have completed at the timeout
                                // boundary. Never kill a ready runtime.
                                if event_tx.is_ready() {
                                    run.await
                                } else {
                                    // Drop the runtime future before publishing
                                    // the failure so its child process is killed
                                    // first.
                                    drop(run);
                                    Err(anyhow!(
                                        "{}，消息尚未发送",
                                        if require_resume { "恢复原会话超时" } else { "启动会话超时" }
                                    ))
                                }
                            }
                        }
                    }
                }
            } else {
                run.await
            };
            if let Err(error) = result {
                event_tx.reject_send();
                let auth_required = ctx.agent.runtime == RuntimeKind::Antigravity
                    && acp::is_authentication_required(&error);
                let detail = format!("{error:#}");
                let failed_before_ready = event_tx.confirm_resume(Err(if auth_required {
                    "Antigravity 需要登录，消息尚未发送。".into()
                } else {
                    detail.clone()
                }));
                if restart_only && failed_before_ready {
                    // The daemon records the failed restart phase without opening input.
                    return;
                }
                // A new session has no prior context to reopen. Its setup
                // failures, including timeouts, are terminal failures.
                let before_send = failed_before_ready && !new_session_start;
                let mut event = SessionEvent::new(&ctx.session_id, 0, SessionEventKind::Error);
                event.text = Some(if auth_required {
                    "Antigravity 需要登录。".into()
                } else {
                    format!("运行时出错：{detail}")
                });
                if before_send {
                    event.data = Some(serde_json::json!({
                        "phase": "before_send",
                        "reason": if auth_required { "authentication_required" } else { "runtime_error" },
                    }));
                } else if auth_required {
                    event.data = Some(serde_json::json!({"reason": "authentication_required"}));
                }
                event_tx.send(event);
                let mut status = SessionEvent::new(&ctx.session_id, 0, SessionEventKind::Status);
                let status_name = if before_send {
                    "waiting_input"
                } else {
                    "failed"
                };
                status.status = Some(status_name.to_owned());
                event_tx.send(status);
            }
        });

        let abort = join.abort_handle();
        sessions.insert(
            session_id,
            SessionHandle {
                tx: cmd_tx,
                join,
                events: events.clone(),
            },
        );
        Ok((events, abort))
    }

    pub async fn send(
        &self,
        session_id: &str,
        text: String,
        attachments: Vec<RuntimeAttachment>,
        codex_options: Option<CodexTurnOptions>,
        queue_id: Option<String>,
        approval_reviewer: ApprovalReviewer,
    ) -> Result<()> {
        self.send_with_metadata(
            session_id,
            text,
            attachments,
            codex_options,
            queue_id,
            approval_reviewer,
            None,
            None,
        )
        .await
    }

    pub async fn send_with_metadata(
        &self,
        session_id: &str,
        text: String,
        attachments: Vec<RuntimeAttachment>,
        codex_options: Option<CodexTurnOptions>,
        queue_id: Option<String>,
        approval_reviewer: ApprovalReviewer,
        event_data: Option<serde_json::Value>,
        context_notes: Option<ContextNotes>,
    ) -> Result<()> {
        self.command(
            session_id,
            RuntimeCommand::Send {
                text,
                attachments,
                codex_options,
                queue_id,
                approval_reviewer,
                event_data,
                context_notes,
            },
        )
        .await
    }

    pub async fn send_reserved_with_metadata(
        &self,
        session_id: &str,
        reservation: &SendReservation,
        text: String,
        attachments: Vec<RuntimeAttachment>,
        codex_options: Option<CodexTurnOptions>,
        queue_id: Option<String>,
        approval_reviewer: ApprovalReviewer,
        event_data: Option<serde_json::Value>,
        context_notes: Option<ContextNotes>,
    ) -> Result<()> {
        self.command_inner(
            session_id,
            RuntimeCommand::Send {
                text,
                attachments,
                codex_options,
                queue_id,
                approval_reviewer,
                event_data,
                context_notes,
            },
            Some(reservation),
        )
        .await
    }

    pub async fn resume_reserved(
        &self,
        session_id: &str,
        reservation: &SendReservation,
        native_session_id: String,
        codex_options: Option<CodexTurnOptions>,
        approval_reviewer: ApprovalReviewer,
        restart_seq: Option<i64>,
    ) -> Result<()> {
        let (reply, acknowledgement) = oneshot::channel();
        self.command_inner(
            session_id,
            RuntimeCommand::Resume {
                native_session_id,
                codex_options,
                approval_reviewer,
                restart_seq,
                reply,
            },
            Some(reservation),
        )
        .await?;
        acknowledgement.await.context("会话已结束，未收到续跑确认")?
    }

    pub async fn reserve_send(&self, session_id: &str) -> Result<SendReservation> {
        let reservation = {
            let sessions = self.sessions.read().await;
            let handle = sessions
                .get(session_id)
                .filter(|h| !h.events.retired())
                .ok_or_else(|| anyhow!("会话没有在运行：{session_id}"))?;
            SendReservation {
                sender: handle.tx.clone(),
                events: handle.events.clone(),
            }
        };
        if !reservation.events.reserve_send() {
            return Err(anyhow!("当前回合还未结束，无法开始新回合"));
        }
        Ok(reservation)
    }

    pub async fn interrupt(&self, session_id: &str, expected_anchor: Option<String>) -> Result<()> {
        self.command(session_id, RuntimeCommand::Interrupt { expected_anchor }).await
    }

    pub async fn interruptible_turn(&self, session_id: &str) -> Option<String> {
        self.sessions.read().await.get(session_id)
            .filter(|handle| !handle.join.is_finished())
            .and_then(|handle| handle.events.interruptible_turn())
    }

    pub async fn steer(
        &self,
        session_id: &str,
        expected_turn_id: String,
        text: String,
        attachments: Vec<RuntimeAttachment>,
        queue_id: Option<String>,
    ) -> Result<serde_json::Value> {
        let (reply, acknowledgement) = oneshot::channel();
        self.command(
            session_id,
            RuntimeCommand::Steer {
                expected_turn_id,
                text,
                attachments,
                queue_id,
                reply,
            },
        )
        .await
        .context(SteerError::TurnUnavailable)?;
        acknowledgement
            .await
            .map_err(|_| SteerError::Unconfirmed)?
    }

    pub async fn approve(
        &self,
        session_id: &str,
        approval_id: String,
        decision: String,
        content: Option<serde_json::Value>,
    ) -> Result<()> {
        let (reply, acknowledgement) = oneshot::channel();
        self.command(
            session_id,
            RuntimeCommand::Approve {
                approval_id,
                decision,
                content,
                reply: Some(reply),
            },
        )
        .await?;
        acknowledgement
            .await
            .map_err(|_| anyhow!("会话已结束，未收到审批确认"))?
    }

    pub async fn configure_acp_model(&self, session_id: &str, model_id: String) -> Result<()> {
        let (reply, acknowledgement) = oneshot::channel();
        self.command(
            session_id,
            RuntimeCommand::ConfigureAcpModel { model_id, reply },
        )
        .await?;
        acknowledgement
            .await
            .map_err(|_| anyhow!("会话已结束，未收到 ACP 模型变更的确认"))?
    }

    pub async fn configure_acp_option(
        &self, session_id: &str, config_id: String, value: String,
    ) -> Result<acp::AcpOptionConfirmation> {
        let (reply, acknowledgement) = oneshot::channel();
        self.command(session_id, RuntimeCommand::ConfigureAcpOption { config_id, value, reply }).await?;
        acknowledgement.await.map_err(|_| anyhow!("会话已结束，未收到 ACP 选项变更的确认"))?
    }

    pub async fn configure_acp_effort(
        &self,
        session_id: &str,
        effort: String,
    ) -> Result<acp::AcpOptionConfirmation> {
        let (reply, acknowledgement) = oneshot::channel();
        self.command(
            session_id,
            RuntimeCommand::ConfigureAcpEffort { effort, reply },
        )
        .await?;
        acknowledgement
            .await
            .map_err(|_| anyhow!("会话已结束，未收到 ACP 思考强度变更的确认"))?
    }

    pub async fn stop(&self, session_id: &str) -> Result<()> {
        let handle = self.sessions.write().await.remove(session_id);
        if let Some(handle) = handle {
            handle.events.retire();
            let _ = handle.tx.send(RuntimeCommand::Stop).await;
            handle.join.abort();
        }
        Ok(())
    }

    pub async fn stop_for_history(&self, session_id: &str) -> Result<()> {
        let handle = self.sessions.write().await.remove(session_id);
        if let Some(handle) = handle {
            handle.events.retire();
            handle.join.abort();
            let _ = handle.join.await;
        }
        Ok(())
    }

    pub async fn answer_question(&self, session_id: &str, request_id: String, answers: BTreeMap<String, Vec<String>>) -> Result<()> {
        let (reply, acknowledgement) = oneshot::channel();
        self.command(session_id, RuntimeCommand::AnswerQuestion { request_id, answers, reply }).await?;
        acknowledgement.await.map_err(|_| anyhow!("会话已结束，未收到回答确认"))?
    }

    pub async fn configure_permissions(&self, session_id: &str, mode: String) -> Result<PermissionUpdate> {
        let (reply, acknowledgement) = oneshot::channel();
        self.command(session_id, RuntimeCommand::ConfigurePermissions { mode, reply }).await?;
        acknowledgement.await.map_err(|_| anyhow!("会话已结束，未收到权限设置确认"))?
    }

    pub async fn is_running(&self, session_id: &str) -> bool {
        let sessions = self.sessions.read().await;
        sessions
            .get(session_id)
            .map(|handle| !handle.events.retired() && !handle.join.is_finished())
            .unwrap_or(false)
    }

    pub async fn is_ready(&self, session_id: &str) -> bool {
        let sessions = self.sessions.read().await;
        sessions
            .get(session_id)
            .is_some_and(|handle| !handle.join.is_finished() && handle.events.is_ready())
    }

    pub async fn idle_restart_attachment(&self, session_id: &str) -> bool {
        self.sessions
            .read()
            .await
            .get(session_id)
            .is_some_and(|handle| !handle.join.is_finished() && handle.events.idle_restart_attachment())
    }

    pub async fn live_session_ids(&self) -> Vec<String> {
        let sessions = self.sessions.read().await;
        let mut ids: Vec<_> = sessions
            .iter()
            .filter(|(_, handle)| !handle.join.is_finished() && !handle.events.retired())
            .map(|(id, _)| id.clone())
            .collect();
        ids.sort_unstable();
        ids
    }

    pub async fn stop_all(&self) {
        let handles: Vec<_> = self
            .sessions
            .write()
            .await
            .drain()
            .map(|(_, h)| h)
            .collect();
        for handle in handles {
            handle.events.retire();
            let _ = handle.tx.send(RuntimeCommand::Stop).await;
            handle.join.abort();
        }
    }

    async fn command(&self, session_id: &str, command: RuntimeCommand) -> Result<()> {
        self.command_inner(session_id, command, None).await
    }

    async fn command_inner(
        &self,
        session_id: &str,
        command: RuntimeCommand,
        reservation: Option<&SendReservation>,
    ) -> Result<()> {
        let (sender, events) = if let Some(reservation) = reservation {
            (reservation.sender.clone(), reservation.events.clone())
        } else {
            let sessions = self.sessions.read().await;
            let handle = sessions
                .get(session_id)
                .filter(|h| !h.events.retired())
                .ok_or_else(|| anyhow!("会话没有在运行：{session_id}"))?;
            (handle.tx.clone(), handle.events.clone())
        };
        let is_send = matches!(command, RuntimeCommand::Send { .. } | RuntimeCommand::Resume { .. });
        if is_send && reservation.is_none() && !events.reserve_send() {
            return Err(anyhow!("当前回合还未结束，无法开始新回合"));
        }
        if is_send {
            if let Err(error) = events.wait_for_resume().await {
                events.reject_send();
                return Err(error);
            }
        }
        let permit = match sender.reserve().await {
            Ok(permit) => permit,
            Err(_) => {
                if is_send {
                    events.reject_send();
                }
                return Err(anyhow!("会话已结束：{session_id}"));
            }
        };
        let sessions = self.sessions.read().await;
        if !sessions
            .get(session_id)
            .is_some_and(|handle| handle.tx.same_channel(&sender) && !events.retired())
        {
            if is_send {
                events.reject_send();
            }
            return Err(anyhow!("会话进程已变更：{session_id}"));
        }
        permit.send(command);
        Ok(())
    }

    pub async fn events_settled(&self, session_id: &str) -> bool {
        self.sessions
            .read()
            .await
            .get(session_id)
            .is_some_and(|h| !h.join.is_finished() && h.events.settled())
    }

    pub async fn has_pending_approval(&self, session_id: &str) -> bool {
        self.sessions
            .read()
            .await
            .get(session_id)
            .is_some_and(|h| !h.join.is_finished() && h.events.pending_approval())
    }

    pub async fn awaits_user_input(&self, session_id: &str) -> bool {
        self.sessions
            .read()
            .await
            .get(session_id)
            .is_some_and(|h| !h.join.is_finished() && h.events.awaits_user_input())
    }

    pub async fn quiet_turn(&self, session_id: &str) -> Option<String> {
        self.sessions
            .read()
            .await
            .get(session_id)
            .filter(|h| !h.join.is_finished())
            .and_then(|h| h.events.quiet_turn())
    }

    pub async fn hibernate_if_idle(&self, session_id: &str, native_id: Option<String>) -> bool {
        let (reply, ack) = oneshot::channel();
        let Ok(mut sessions) = self.sessions.try_write() else {
            return false;
        };
        let Some(handle) = sessions.get(session_id) else {
            return false;
        };
        if !handle.events.settled()
            || handle
                .tx
                .try_send(RuntimeCommand::Hibernate { native_id, reply })
                .is_err()
        {
            return false;
        }
        // A busy or unresponsive provider must not hold the daemon's update lock.
        if !matches!(
            tokio::time::timeout(std::time::Duration::from_millis(100), ack).await,
            Ok(Ok(()))
        ) {
            return false;
        }
        let retired = sessions.remove(session_id).unwrap();
        // Reap the child before a new process can open the same native files.
        let _ = retired.join.await;
        true
    }

    /// Run a single isolated, read-only, non-persisted turn (e.g. Chief-of-Staff delivery pre-review).
    ///
    /// Never registers in `self.sessions` or emits onto `self.event_tx`, forces read-only
    /// permissions with `mcp = None`, and always cleans up the ephemeral runtime process on exit.
    pub async fn run_oneshot(
        &self,
        mut ctx: RuntimeContext,
        timeout: std::time::Duration,
    ) -> Result<String> {
        let prompt_present = ctx
            .initial_prompt
            .as_deref()
            .is_some_and(|prompt| !prompt.trim().is_empty());
        anyhow::ensure!(prompt_present, "缺少一次性审查提示词");

        ctx.agent.permissions.can_write = false;
        ctx.agent.permissions.can_run_commands = false;
        ctx.agent.permissions.can_network = false;
        ctx.mcp = None;
        ctx.resume_session_id = None;
        ctx.send_initial_prompt = true;
        ctx.todo = None;
        ctx.permission_mode = None;
        ctx.codex_options = None;
        ctx.approval_reviewer = ApprovalReviewer::User;
        ctx.require_acp_model = false;

        let runtime_kind = ctx.agent.runtime;
        let codex_session_dir = ctx
            .agenta_home
            .join("runtimes/codex-sessions")
            .join(&ctx.session_id);

        let (local_tx, mut local_rx) = mpsc::unbounded_channel::<RuntimeEvent>();
        let (cmd_tx, cmd_rx) = mpsc::channel(16);
        let events = RuntimeEvents::new(local_tx, false, false);
        let event_tx = events.clone();
        let session_id = ctx.session_id.clone();
        #[cfg(test)]
        let test_acp_launch = self.acp_launch.clone();

        let mut join = tokio::spawn(async move {
            let run = async {
                #[cfg(test)]
                if let Some(launch) = test_acp_launch {
                    return acp::run(ctx.clone(), cmd_rx, event_tx.clone(), launch).await;
                }
                match ctx.agent.runtime {
                    agenta_protocol::RuntimeKind::Fake => {
                        fake::run(ctx.clone(), cmd_rx, event_tx.clone()).await
                    }
                    agenta_protocol::RuntimeKind::Codex => {
                        codex::run(ctx.clone(), cmd_rx, event_tx.clone()).await
                    }
                    agenta_protocol::RuntimeKind::Dsh => {
                        acp::run_dsh(ctx.clone(), cmd_rx, event_tx.clone()).await
                    }
                    agenta_protocol::RuntimeKind::Antigravity => {
                        acp::run_antigravity(ctx.clone(), cmd_rx, event_tx.clone()).await
                    }
                }
            };
            if let Err(error) = run.await {
                let mut event = SessionEvent::new(&session_id, 0, SessionEventKind::Error);
                event.text = Some(format!("运行时出错：{error:#}"));
                event_tx.send(event);
                let mut status = SessionEvent::new(&session_id, 0, SessionEventKind::Status);
                status.status = Some("failed".to_string());
                event_tx.send(status);
            }
        });

        let collect = async {
            let mut messages: Vec<String> = Vec::new();
            let mut delta_buffer = String::new();
            let mut last_error: Option<String> = None;

            while let Some(envelope) = local_rx.recv().await {
                let event = envelope.event;
                match event.kind {
                    SessionEventKind::AssistantDelta => {
                        if let Some(text) = event.text.as_deref() {
                            delta_buffer.push_str(text);
                        }
                    }
                    SessionEventKind::AssistantMessage => {
                        delta_buffer.clear();
                        if let Some(text) = event.text.as_deref() {
                            if !text.trim().is_empty() {
                                messages.push(text.to_string());
                            }
                        }
                    }
                    SessionEventKind::Error => {
                        if let Some(text) = event.text {
                            last_error = Some(text);
                        }
                    }
                    SessionEventKind::ApprovalRequested => {
                        if let Some(approval_id) = event
                            .data
                            .as_ref()
                            .and_then(|d| d.get("id"))
                            .and_then(|v| v.as_str())
                        {
                            let _ = cmd_tx.try_send(RuntimeCommand::Approve {
                                approval_id: approval_id.to_string(),
                                decision: "decline".to_string(),
                                content: None,
                                reply: None,
                            });
                        }
                    }
                    SessionEventKind::TurnCompleted => {
                        if matches!(
                            event.status.as_deref(),
                            Some("failed" | "interrupted" | "cancelled")
                        ) {
                            return Err(anyhow!(
                                "{}",
                                last_error.unwrap_or_else(|| "审查回合未能完成".to_string())
                            ));
                        }
                        break;
                    }
                    SessionEventKind::Status => match event.status.as_deref() {
                        Some("failed" | "interrupted") => {
                            return Err(anyhow!(
                                "{}",
                                last_error.unwrap_or_else(|| "审查会话异常中断".to_string())
                            ));
                        }
                        Some("waiting_input" | "completed")
                            if !messages.is_empty() || !delta_buffer.trim().is_empty() =>
                        {
                            break;
                        }
                        _ => {}
                    },
                    _ => {}
                }
            }

            let output = if !messages.is_empty() {
                messages.join("\n\n")
            } else {
                delta_buffer
            };
            if output.trim().is_empty() {
                return Err(anyhow!(
                    "{}",
                    last_error.unwrap_or_else(|| "审查回合未返回内容".to_string())
                ));
            }
            Ok(output)
        };

        let result = tokio::time::timeout(timeout, collect)
            .await
            .map_err(|_| anyhow!("总管初审超时"))
            .and_then(|inner| inner);

        let _ = cmd_tx.try_send(RuntimeCommand::Stop);
        events.retire();
        if tokio::time::timeout(std::time::Duration::from_secs(2), &mut join)
            .await
            .is_err()
        {
            join.abort();
        }
        if runtime_kind == agenta_protocol::RuntimeKind::Codex {
            let _ = tokio::fs::remove_dir_all(&codex_session_dir).await;
        }
        result
    }
}

/// Build the first message for a brand-new Todo session.
///
/// Keep this in one place: Codex and ACP both need the same context, and a
/// GitHub issue's body lives in `todo.description`. Dropping it here makes
/// issue-driven work lose the actual request.
pub fn todo_prompt(todo: &Todo, cwd: &str) -> String {
    let lark_group = todo.source.as_ref().is_some_and(|source| {
        source.kind == agenta_protocol::SourceKind::Lark
            && source
                .detail
                .as_deref()
                .and_then(|detail| serde_json::from_str::<serde_json::Value>(detail).ok())
                .is_some_and(|detail| {
                    detail["chatType"] == "group"
                        && ["messageId", "profile"].iter().all(|key| {
                            detail[*key]
                                .as_str()
                                .is_some_and(|value| !value.trim().is_empty())
                        })
                })
    });
    let mut prompt = format!("这是 Agenta 里的 Todo「{}」。\n", todo.title);
    if !todo.description.trim().is_empty() {
        prompt.push_str("\n背景与要求：\n");
        prompt.push_str(todo.description.trim());
        prompt.push('\n');
    }
    prompt.push_str(&format!(
        "\n完成标准：{}\n工作目录：{}\n",
        match (todo.done_when.trim(), lark_group) {
            ("", true) =>
                "按原消息中明确、可执行的要求直接开始，仅在缺少会阻碍执行或验收的关键条件时提问。",
            ("", false) => "（未填写，请先向我确认）",
            (done_when, _) => done_when,
        },
        cwd
    ));
    if let Some(source) = &todo.source {
        if let Some(url) = source.url.as_deref().filter(|url| !url.trim().is_empty()) {
            prompt.push_str(&format!("来源：{url}\n"));
        }
    }
    if lark_group {
        prompt.push_str("\n仅由主会话回复原话题。主会话完成 Todo 工作后，请将简短的最终结果通过 Agenta MCP 的 request_approval 提交 larkReply。Agenta 根据群触发设置自动授权或请用户批准，再回复原话题。进度、告警和等待中的事项请留在 Todo 对话里。用户明确要求不回帖时，跳过这一步。\n");
    }
    prompt.push_str("\n请先快速阅读必要的上下文，给出简短计划，然后开始执行。需要我批准时再停下来；不要修改 Todo 之外的文件。");
    prompt
}

/// Task instruction shown in the transcript when starting a Todo without a
/// custom user prompt. Hidden runtime context stays out of the preview.
pub fn kickoff_prompt_preview(ctx: &RuntimeContext, todo: &Todo) -> String {
    let mut parts = Vec::new();
    if matches!(
        ctx.agent.runtime,
        agenta_protocol::RuntimeKind::Dsh | agenta_protocol::RuntimeKind::Antigravity
    ) && !ctx.agent.system_prompt.trim().is_empty()
    {
        parts.push(format!("[系统提示词]\n{}", ctx.agent.system_prompt.trim()));
    }
    parts.push(todo_prompt(todo, &ctx.cwd));
    parts.join("\n\n")
}

/// Tells the model the Agenta tools' behavioral rules. Tool schemas already
/// publish parameters, so keep this short and focused on cross-tool policy.
pub fn agent_tools_hint(is_lead: bool, runtime: RuntimeKind) -> String {
    let wait_rule = if runtime == RuntimeKind::Antigravity {
        "- 不要 sleep 或轮询。短时等待优先用运行时原生 schedule 保持会话运行态；长时间或需跨重启的等待用 schedule_followup 并结束本轮，收到含时间的成功回执再告知已安排，失败时说明原因；不再需要时用 cancel_followup 取消。"
    } else {
        "- 不要 sleep 或轮询。等待用 schedule_followup 并结束本轮，收到含时间的成功回执再告知已安排，失败时说明原因；不再需要时用 cancel_followup 取消。"
    };
    let mut hint = format!(
        "Agenta MCP 工具规则：\n\
         - 首轮已注入 Todo、小组、记忆和权限；仅 Todo 被修改、长时恢复要核对或要看成员信息时查 get_todo_context，记忆更新、需检索或上下文缺失时查 recall。\n\
         {wait_rule}\n\
         - 需要用户决定时用 ask_user 保存到「需要我」；有原生提问工具且用户在线时优先原生，能并行推进用 mode=continue，否则用 mode=await，依赖答复的部分留待答复后。\n\
         - 外部写入用 request_approval：PR 评论都可以提交，主会话还可用 todoComplete 验收或 larkReply 回复飞书。建好 PR 后用 link_pull_request 记录，Todo 之外的事用 create_todo 记下。",
    );
    if is_lead {
        hint.push_str(
            "\n- 你是组长：用 delegate 在同一 Todo 下派工，写清范围、文件边界和验证要求，并行修改用 fresh_session=true。\
             保留 assignment_id，用 check_delegations 看进度、steer_delegation 补充要求、accept_delegation 采纳。\
             排队或发送中仅表示未确认送达，不要重复提交；队列暂停时才提示用户检查。\
             成员回复且小组空闲后自动通知，等待时可结束本轮，收到通知先检查全部分工。\
             采纳不完成主 Todo，汇总验证后再用 request_approval(todoComplete) 验收。",
        );
    } else {
        hint.push_str(
            "\n- 若本会话承担组长分配的分工，只做分工范围内的工作，遇阻直接说明原因。\
             完成后直接回复结论、证据和未决问题，交组长汇总，无需等待采纳。\
             承担分工时不要再次分派，也不要调用 request_approval(todoComplete)。",
        );
    }
    hint
}

/// A status event carrying the provider-native conversation id. It has no
/// status text, so the timeline ignores it; the daemon persists the id.
pub fn native_session_event(session_id: &str, native_id: &str) -> SessionEvent {
    let mut event = SessionEvent::new(session_id, 0, SessionEventKind::Status);
    event.data = Some(serde_json::json!({"nativeSessionId": native_id}));
    event
}

pub fn composer_event(session_id: &str, data: serde_json::Value) -> SessionEvent {
    let mut event = SessionEvent::new(session_id, 0, SessionEventKind::Status);
    event.data = Some(serde_json::json!({ "composer": data }));
    event
}

pub fn user_message_event(
    session_id: &str,
    text: &str,
    attachments: &[RuntimeAttachment],
) -> SessionEvent {
    queued_user_message_event(session_id, text, attachments, None)
}

pub fn queued_user_message_event(
    session_id: &str,
    text: &str,
    attachments: &[RuntimeAttachment],
    queue_id: Option<&str>,
) -> SessionEvent {
    user_message_event_with_data(session_id, text, attachments, queue_id, None)
}

pub fn user_message_event_with_data(
    session_id: &str,
    text: &str,
    attachments: &[RuntimeAttachment],
    queue_id: Option<&str>,
    extra_data: Option<&serde_json::Value>,
) -> SessionEvent {
    let mut event = SessionEvent::new(session_id, 0, SessionEventKind::UserMessage).text(text);
    let mut data = match extra_data {
        Some(serde_json::Value::Object(map)) => map.clone(),
        _ => serde_json::Map::new(),
    };
    if !attachments.is_empty() {
        let files: Vec<_> = attachments
            .iter()
            .map(|file| serde_json::json!({
                "name": file.name,
                "mimeType": file.mime_type,
                "storageKey": file.path.parent().and_then(std::path::Path::file_name).and_then(std::ffi::OsStr::to_str),
            }))
            .collect();
        data.insert("attachments".into(), files.into());
    }
    if let Some(id) = queue_id {
        data.insert("queueId".into(), id.into());
    }
    if !data.is_empty() {
        event.data = Some(data.into());
    }
    event
}

pub async fn attachment_prompt(text: &str, attachments: &[RuntimeAttachment]) -> String {
    const PREVIEW_BYTES: u64 = 32 * 1024;
    let mut prompt = text.to_owned();
    for file in attachments {
        prompt.push_str(&format!(
            "\n\nAttached file: {} ({}), local path {}\n",
            file.name,
            file.mime_type,
            file.path.display()
        ));
        let Ok(reader) = tokio::fs::File::open(&file.path).await else {
            continue;
        };
        let mut bytes = Vec::new();
        let Ok(_) = reader.take(PREVIEW_BYTES + 1).read_to_end(&mut bytes).await else {
            continue;
        };
        let truncated = bytes.len() > PREVIEW_BYTES as usize;
        let slice = &bytes[..bytes.len().min(PREVIEW_BYTES as usize)];
        let sample = match std::str::from_utf8(slice) {
            Ok(sample) => sample,
            Err(error) if truncated && error.error_len().is_none() => {
                std::str::from_utf8(&slice[..error.valid_up_to()]).unwrap_or_default()
            }
            Err(_) => continue,
        };
        if sample.is_empty()
            || sample
                .chars()
                .any(|c| c.is_control() && !matches!(c, '\t' | '\r' | '\n'))
        {
            continue;
        }
        prompt.push_str("File content supplied as reference:\n");
        prompt.push_str(sample);
        if truncated {
            prompt.push_str(
                "\n[Preview truncated. Read the attached file at the local path for the rest.]",
            );
        }
    }
    prompt
}

pub fn status_event(session_id: &str, status: SessionStatus) -> SessionEvent {
    let mut event = SessionEvent::new(session_id, 0, SessionEventKind::Status);
    event.status = Some(status_name(status).to_string());
    event
}

pub fn status_name(status: SessionStatus) -> &'static str {
    match status {
        SessionStatus::Starting => "starting",
        SessionStatus::Running => "running",
        SessionStatus::WaitingApproval => "waiting_approval",
        SessionStatus::WaitingInput => "waiting_input",
        SessionStatus::Completed => "completed",
        SessionStatus::Failed => "failed",
        SessionStatus::Interrupted => "interrupted",
        SessionStatus::Archived => "archived",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use agenta_protocol::{SourceKind, SourceRef};

    #[tokio::test]
    async fn steer_rejects_an_unavailable_runtime_before_dispatch() {
        let (tx, _events) = mpsc::unbounded_channel();
        let manager = RuntimeManager::new(tx, std::env::temp_dir());

        let error = manager
            .steer("missing", "prior-turn".into(), "Keep my message".into(), vec![], None)
            .await
            .unwrap_err();

        assert!(matches!(
            error.downcast_ref::<SteerError>(),
            Some(SteerError::TurnUnavailable)
        ));
    }

    #[test]
    fn context_notes_preserve_order_trust_and_render_for_acp() {
        let mut notes = ContextNotes::default();
        assert!(notes.is_empty());
        assert_eq!(notes.render(), "");

        notes.push_untrusted("agenta_todo", "  Fix reconnect  ");
        notes.push_application("agenta_tools", "Follow the group workflow");
        notes.push_untrusted("agenta_memory", "   ");
        notes.push_application("agenta_permissions", "Read only");

        assert!(!notes.is_empty());
        assert_eq!(notes.entries.len(), 4);
        assert_eq!(notes.entries[0].key, "agenta_todo");
        assert!(!notes.entries[0].trusted);
        assert_eq!(notes.entries[1].key, "agenta_tools");
        assert!(notes.entries[1].trusted);
        assert_eq!(notes.entries[3].key, "agenta_permissions");
        assert!(notes.entries[3].trusted);
        let rendered = notes.render();
        assert!(rendered.contains(concat!(
            "<agenta_todo kind=\"background\">\nFix reconnect\n</agenta_todo>\n",
            "<agenta_tools kind=\"application\">\nFollow the group workflow\n</agenta_tools>\n",
            "<agenta_permissions kind=\"application\">\nRead only\n</agenta_permissions>"
        )));

        let mut blank = ContextNotes::default();
        blank.push_untrusted("agenta_group", " \n ");
        assert!(blank.is_empty());
        assert_eq!(blank.render(), "");
    }

    #[test]
    fn tool_hints_keep_behavior_rules_short_and_hide_lead_tools_from_members() {
        let lead = agent_tools_hint(true, RuntimeKind::Codex);
        // The previous Codex lead hint was 1470 characters; the condensed
        // version must stay at or below half that size.
        assert!(
            lead.chars().count() * 2 <= 1470,
            "lead hint is {} chars",
            lead.chars().count()
        );
        assert!(lead.contains("get_todo_context") && lead.contains("recall"));
        assert!(lead.contains("不要 sleep 或轮询"));
        assert!(lead.contains("schedule_followup") && lead.contains("cancel_followup"));
        assert!(lead.contains("ask_user") && lead.contains("mode=continue"));
        assert!(lead.contains("request_approval") && lead.contains("todoComplete"));
        assert!(lead.contains("larkReply") && lead.contains("link_pull_request"));
        assert!(lead.contains("create_todo"));
        assert!(lead.contains("delegate") && lead.contains("assignment_id"));
        assert!(lead.contains("fresh_session=true"));
        assert!(lead.contains("check_delegations"));
        assert!(lead.contains("steer_delegation"));
        assert!(lead.contains("accept_delegation"));
        assert!(lead.contains("队列暂停") && lead.contains("采纳不完成主 Todo"));
        assert!(lead.contains(
            "排队或发送中仅表示未确认送达，不要重复提交；队列暂停时才提示用户检查。"
        ));
        assert!(lead.contains("自动通知") && lead.contains("先检查全部分工"));
        assert!(!lead.contains("report_progress"));
        assert!(!lead.contains("reuse_session_id"));
        assert!(!lead.contains("delay_seconds"));
        assert!(!lead.contains("原生 schedule"));

        let member = agent_tools_hint(false, RuntimeKind::Codex);
        assert!(!member.contains("report_progress"));
        assert!(member.contains("若本会话承担组长分配的分工"));
        assert!(member.contains("只做分工范围内的工作"));
        assert!(member.contains("遇阻直接说明原因"));
        assert!(member.contains("直接回复结论"));
        assert!(member
            .contains("承担分工时不要再次分派，也不要调用 request_approval(todoComplete)"));
        for lead_tool in [
            "delegate",
            "check_delegations",
            "steer_delegation",
            "accept_delegation",
            "assignment_id",
            "fresh_session",
        ] {
            assert!(
                !member.contains(lead_tool),
                "member hint leaked lead tool {lead_tool}"
            );
        }

        let ag = agent_tools_hint(true, RuntimeKind::Antigravity);
        assert!(ag.contains("原生 schedule"));
        assert!(ag.contains("长时间或需跨重启的等待用 schedule_followup"));
    }

    #[test]
    fn todo_prompt_keeps_description_and_source() {
        let mut todo = Todo::new("#42 Fix reconnect");
        todo.description = "After a daemon restart the UI stays offline.".to_string();
        todo.done_when = "Reconnect without a reload".to_string();
        todo.source = Some(SourceRef {
            kind: SourceKind::Github,
            label: "GitHub · Issue".to_string(),
            url: Some("https://github.com/acme/agenta/issues/42".to_string()),
            external_id: Some("issue-42".to_string()),
            detail: None,
        });

        let prompt = todo_prompt(&todo, "/tmp/agenta");
        assert!(prompt.contains("After a daemon restart"));
        assert!(prompt.contains("Reconnect without a reload"));
        assert!(prompt.contains("https://github.com/acme/agenta/issues/42"));
        assert!(prompt.contains("/tmp/agenta"));
    }

    #[test]
    fn lark_group_prompt_requests_a_final_reply_after_work() {
        let mut todo = Todo::new("计算 6 × 7");
        todo.description = "计算 6 × 7，给出结果。".into();
        todo.done_when = " \n ".into();
        todo.source = Some(SourceRef {
            kind: SourceKind::Lark,
            label: "飞书 · 群聊".into(),
            url: None,
            external_id: Some("om_1".into()),
            detail: Some(
                serde_json::json!({
                    "chatType": "group", "messageId": "om_1", "profile": "bot-a"
                })
                .to_string(),
            ),
        });

        let prompt = todo_prompt(&todo, "/tmp/agenta");
        assert!(prompt.contains(&todo.description));
        assert!(prompt.contains("按原消息中明确、可执行的要求直接开始"));
        assert!(prompt.contains("仅在缺少会阻碍执行或验收的关键条件时提问"));
        assert!(!prompt.contains("请先向我确认"));
        assert!(prompt.contains("完成 Todo 工作后，请将简短的最终结果"));
        assert!(prompt.contains("仅由主会话回复原话题"));
        assert!(prompt.contains("request_approval 提交 larkReply"));
        assert!(prompt.contains("进度、告警和等待中的事项请留在 Todo 对话里"));
        assert!(prompt.contains("用户明确要求不回帖时，跳过这一步"));

        todo.done_when = "给出算式并验证结果".into();
        let prompt = todo_prompt(&todo, "/tmp/agenta");
        assert!(prompt.contains("完成标准：给出算式并验证结果"));
        assert!(!prompt.contains("按原消息中明确、可执行的要求直接开始"));
    }

    #[test]
    fn missing_completion_criteria_keep_confirmation_for_other_sources() {
        let mut todo = Todo::new("整理结果");
        assert!(todo_prompt(&todo, "/tmp/agenta").contains("未填写，请先向我确认"));
        for (kind, detail) in [
            (
                SourceKind::Lark,
                r#"{"chatType":"p2p","messageId":"om_1","profile":"bot-a"}"#,
            ),
            (
                SourceKind::Lark,
                r#"{"chatType":"group","messageId":"om_1","profile":" "}"#,
            ),
            (
                SourceKind::Github,
                r#"{"chatType":"group","messageId":"om_1","profile":"bot-a"}"#,
            ),
        ] {
            todo.source = Some(SourceRef {
                kind,
                label: "来源".into(),
                url: None,
                external_id: None,
                detail: Some(detail.into()),
            });
            let prompt = todo_prompt(&todo, "/tmp/agenta");
            assert!(
                prompt.contains("未填写，请先向我确认"),
                "{kind:?}: {detail}"
            );
            assert!(!prompt.contains("larkReply"), "{kind:?}: {detail}");
        }
    }

    fn acp_context(session_id: &str, prompt: Option<&str>) -> RuntimeContext {
        let now = chrono::Utc::now();
        RuntimeContext {
            session_id: session_id.into(),
            agent: Agent {
                id: "agent".into(),
                name: "Agent".into(),
                title: String::new(),
                description: String::new(),
                avatar: String::new(),
                color: String::new(),
                runtime: agenta_protocol::RuntimeKind::Dsh,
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
                created_at: now,
                updated_at: now,
            },
            todo: None,
            workspace: None,
            cwd: std::env::temp_dir().to_string_lossy().into_owned(),
            approval_reviewer: Default::default(),
            codex_source_home: std::env::temp_dir(),
            agenta_home: std::env::temp_dir(),
            mcp: None,
            resume_session_id: None,
            send_initial_prompt: prompt.is_some(),
            initial_prompt: prompt.map(str::to_owned),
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
            runtime_env: BTreeMap::new(),
        }
    }

    fn eof_launch(close_after: &str) -> acp::AcpLaunch {
        acp::AcpLaunch {
            program: "/bin/sh".into(),
            args: vec![
                "-c".into(),
                r#"
while IFS= read -r request; do
    id=${request#*'"id":'}
    id=${id%%,*}
    case "$request" in
        *'"method":"initialize"'*)
            printf '{"id":%s,"result":{"agentCapabilities":{}}}\n' "$id"
            ;;
        *'"method":"session/new"'*)
            printf '{"id":%s,"result":{"sessionId":"fresh"}}\n' "$id"
            if [ "$CLOSE_AFTER" = "new" ]; then
                exec 1>&-
                exec sleep 10
            fi
            ;;
        *'"method":"session/prompt"'*)
            if [ "$CLOSE_AFTER" = "prompt" ]; then
                exec 1>&-
                exec sleep 10
            fi
            ;;
        *'"method":"session/close"'*) exit 0 ;;
        *) exit 1 ;;
    esac
done
"#
                .into(),
            ],
            env: vec![("CLOSE_AFTER".into(), close_after.into())],
            label: "EOF ACP fixture".into(),
        }
    }

    fn hanging_startup_launch(pid_file: &Path, release_file: &Path) -> acp::AcpLaunch {
        acp::AcpLaunch {
            program: "/bin/sh".into(),
            args: vec![
                "-c".into(),
                r#"
while IFS= read -r request; do
    id=${request#*'"id":'}
    id=${id%%,*}
    case "$request" in
        *'"method":"initialize"'*)
            if [ ! -f "$RELEASE_FILE" ]; then
                printf '%s' "$$" > "$PID_FILE"
                exec sleep 10
            fi
            printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentCapabilities":{}}}\n' "$id"
            ;;
        *'"method":"session/new"'*)
            printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"native-1"}}\n' "$id"
            ;;
        *'"method":"session/prompt"'*)
            printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$id"
            ;;
        *'"method":"session/close"'*) exit 0 ;;
        *) exit 1 ;;
    esac
done
"#
                .into(),
            ],
            env: vec![
                ("PID_FILE".into(), pid_file.to_string_lossy().into_owned()),
                (
                    "RELEASE_FILE".into(),
                    release_file.to_string_lossy().into_owned(),
                ),
            ],
            label: "ACP hanging startup fixture".into(),
        }
    }

    fn delayed_turn_launch(delay: &str) -> acp::AcpLaunch {
        acp::AcpLaunch {
            program: "/bin/sh".into(),
            args: vec![
                "-c".into(),
                r#"
while IFS= read -r request; do
    id=${request#*'"id":'}
    id=${id%%,*}
    case "$request" in
        *'"method":"initialize"'*)
            printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentCapabilities":{}}}\n' "$id"
            ;;
        *'"method":"session/new"'*)
            printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"native-1"}}\n' "$id"
            ;;
        *'"method":"session/prompt"'*)
            sleep "$PROMPT_DELAY"
            printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$id"
            ;;
        *'"method":"session/close"'*) exit 0 ;;
        *) exit 1 ;;
    esac
done
"#
                .into(),
            ],
            env: vec![("PROMPT_DELAY".into(), delay.into())],
            label: "ACP delayed turn fixture".into(),
        }
    }

    async fn process_alive(pid: u32) -> bool {
        let probe = format!("kill -0 {pid} 2>/dev/null");
        tokio::process::Command::new("/bin/sh")
            .args(["-c", probe.as_str()])
            .status()
            .await
            .is_ok_and(|status| status.success())
    }

    #[tokio::test]
    async fn acp_stdout_eof_emits_exactly_one_terminal_failure() {
        for (mode, prompt) in [("new", None), ("prompt", Some("hello"))] {
            let (tx, mut rx) = mpsc::unbounded_channel();
            let manager = RuntimeManager::new(tx, std::env::temp_dir())
                .with_acp_launch(eof_launch(mode));
            manager
                .start(acp_context("session", prompt))
                .await
                .unwrap();

            let mut errors = 0;
            let mut failed = 0;
            tokio::time::timeout(std::time::Duration::from_secs(5), async {
                while let Some(delivery) = rx.recv().await {
                    match (delivery.event.kind, delivery.event.status.as_deref()) {
                        (SessionEventKind::Error, _) => errors += 1,
                        (SessionEventKind::Status, Some("failed")) => {
                            failed += 1;
                            break;
                        }
                        _ => {}
                    }
                }
            })
            .await
            .expect("ACP stdout EOF should produce a terminal failure");

            assert_eq!(errors, 1, "{mode}");
            assert_eq!(failed, 1, "{mode}");
            // The failed status is terminal; a later duplicate would leave the
            // UI and queue reacting to the same crash twice.
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            while let Ok(delivery) = rx.try_recv() {
                assert_ne!(delivery.event.status.as_deref(), Some("failed"), "{mode}");
                assert_ne!(
                    delivery.event.status.as_deref(),
                    Some("interrupted"),
                    "{mode}"
                );
            }
            manager.stop("session").await.unwrap();
        }
    }

    #[test]
    fn kickoff_prompt_preview_shows_task_instructions_without_hidden_context() {
        let mut todo = Todo::new("排查空输出");
        todo.description = "核对网关日志与上游响应".into();
        todo.done_when = "确认根因并验证".into();
        let mut ctx = RuntimeContext {
            session_id: "s1".into(),
            agent: Agent {
                id: "a1".into(),
                avatar: "O".into(),
                name: "Oncall bot".into(),
                title: "排查助手".into(),
                description: String::new(),
                color: "#ff9f0a".into(),
                runtime: agenta_protocol::RuntimeKind::Codex,
                model: "gpt".into(),
                effort: agenta_protocol::Effort::High,
                reasoning_effort: None,
                codex_account_id: None,
                antigravity_permission_mode: None,
                dsh_permission_mode: None,
                approval_reviewer: ApprovalReviewer::User,
                system_prompt: String::new(),
                skills: Vec::new(),
                skill_isolation: false,
                inherit_global_memory: true,
                permissions: Default::default(),
                bot: None,
                created_at: chrono::Utc::now(),
                updated_at: chrono::Utc::now(),
            },
            todo: Some(todo.clone()),
            workspace: None,
            cwd: "/tmp/maas".into(),
            approval_reviewer: ApprovalReviewer::User,
            codex_source_home: PathBuf::from("/tmp/codex"),
            agenta_home: PathBuf::from("/tmp/agenta"),
            mcp: None,
            resume_session_id: None,
            send_initial_prompt: true,
            initial_prompt: None,
            initial_attachments: Vec::new(),
            require_acp_model: false,
            acp_options: Vec::new(),
            initial_antigravity_permission_mode: None,
            initial_dsh_permission_mode: None,
            effort_override: None,
            history_context: None,
            context_notes: Some({
                let mut notes = ContextNotes::default();
                notes.push_untrusted("agenta_memory", "Agenta 记忆：\n- 历史结论");
                notes.push_application("agenta_tools", "隐藏工具说明");
                notes
            }),
            permission_mode: None,
            codex_options: None,
            runtime_env: BTreeMap::new(),
        };
        let codex_preview = kickoff_prompt_preview(&ctx, &todo);
        assert!(codex_preview.contains("排查空输出"));
        assert!(codex_preview.contains("确认根因并验证"));
        assert!(!codex_preview.contains("历史结论"));
        assert!(!codex_preview.contains("隐藏工具说明"));
        assert!(!codex_preview.contains("附带上下文"));

        ctx.agent.runtime = agenta_protocol::RuntimeKind::Antigravity;
        ctx.agent.system_prompt = "你是一个专业排查助手。".into();
        let acp_preview = kickoff_prompt_preview(&ctx, &todo);
        assert!(acp_preview.contains("[系统提示词]\n你是一个专业排查助手。"));
        assert!(acp_preview.contains("排查空输出"));
        assert!(!acp_preview.contains("历史结论"));
    }

    #[test]
    fn user_message_event_with_data_merges_question_answer_and_queue_id() {
        let extra = serde_json::json!({
            "questionAnswer": {
                "actionId": "q1",
                "question": "Use prod or canary?",
                "answer": "Canary first",
            }
        });
        let event = user_message_event_with_data(
            "session-1",
            "wrapped prompt",
            &[],
            Some("queue-1"),
            Some(&extra),
        );
        assert_eq!(event.kind, SessionEventKind::UserMessage);
        assert_eq!(event.text.as_deref(), Some("wrapped prompt"));
        let data = event.data.unwrap();
        assert_eq!(data["queueId"], "queue-1");
        assert_eq!(data["questionAnswer"]["actionId"], "q1");
        assert_eq!(data["questionAnswer"]["question"], "Use prod or canary?");
        assert_eq!(data["questionAnswer"]["answer"], "Canary first");
    }

    #[tokio::test]
    async fn strict_resume_auth_error_fails_send_without_dropping_command_or_emitting_failed_status() {
        let launch = acp::AcpLaunch {
            program: "/bin/sh".into(),
            args: vec![
                "-c".into(),
                r#"
while IFS= read -r request; do
    id=${request#*'"id":'}
    id=${id%%,*}
    case "$request" in
        *'"method":"initialize"'*)
            printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true}}}\n' "$id"
            ;;
        *'"method":"session/load"'*)
            printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32000,"message":"Authentication required"}}\n' "$id"
            ;;
        *'"method":"session/new"'*)
            exit 9
            ;;
        *'"method":"session/close"'*) exit 0 ;;
        *) exit 1 ;;
    esac
done
"#
                .into(),
            ],
            env: Vec::new(),
            label: "ACP strict resume auth failure fixture".into(),
        };
        let (tx, mut rx) = mpsc::unbounded_channel();
        let manager = RuntimeManager::new(tx, std::env::temp_dir()).with_acp_launch(launch);
        let mut ctx = acp_context("session-auth-fail", None);
        ctx.resume_session_id = Some("native-1".into());
        manager.start_with_resume(ctx, true).await.unwrap();

        let err = manager
            .send(
                "session-auth-fail",
                "User message must not be lost".into(),
                Vec::new(),
                None,
                None,
                Default::default(),
            )
            .await
            .unwrap_err();
        assert!(format!("{err:#}").contains("Authentication required"), "{err:#}");

        let mut saw_error = false;
        while let Ok(delivery) = rx.try_recv() {
            delivery.applied();
            let event = delivery.event;
            assert_ne!(event.kind, SessionEventKind::UserMessage);
            assert_ne!(event.kind, SessionEventKind::TurnStarted);
            if event.kind == SessionEventKind::Status {
                assert_ne!(event.status.as_deref(), Some("failed"));
            }
            if event.kind == SessionEventKind::Error {
                saw_error = true;
            }
        }
        assert!(saw_error);
        let _ = manager.stop("session-auth-fail").await;
    }

    #[tokio::test]
    async fn slow_acp_cold_wake_tracks_is_ready_and_skips_pre_turn_running_status() {
        let launch = acp::AcpLaunch {
            program: "/bin/sh".into(),
            args: vec![
                "-c".into(),
                r#"
while IFS= read -r request; do
    id=${request#*'"id":'}
    id=${id%%,*}
    case "$request" in
        *'"method":"initialize"'*)
            sleep 0.25
            printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true}}}\n' "$id"
            ;;
        *'"method":"session/load"'*)
            printf '{"jsonrpc":"2.0","id":%s,"result":{"modes":{"currentModeId":"default"}}}\n' "$id"
            ;;
        *'"method":"session/prompt"'*)
            printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$id"
            ;;
        *'"method":"session/close"'*) exit 0 ;;
        *) exit 1 ;;
    esac
done
"#
                .into(),
            ],
            env: Vec::new(),
            label: "ACP slow cold wake fixture".into(),
        };
        let (tx, mut rx) = mpsc::unbounded_channel();
        let manager = RuntimeManager::new(tx, std::env::temp_dir()).with_acp_launch(launch);
        let mut ctx = acp_context("session-cold-wake", None);
        ctx.resume_session_id = Some("native-1".into());
        manager.start_with_resume(ctx, false).await.unwrap();
        let reservation = manager.reserve_send("session-cold-wake").await.unwrap();
        assert!(
            !manager.is_ready("session-cold-wake").await,
            "cold wake should not report ready before ACP initialize/load completes"
        );

        reservation.wait_ready().await.unwrap();
        assert!(manager.is_ready("session-cold-wake").await);

        manager
            .send_reserved_with_metadata(
                "session-cold-wake",
                &reservation,
                "hello".into(),
                Vec::new(),
                None,
                None,
                Default::default(),
                None,
                None,
            )
            .await
            .unwrap();

        let mut saw_user_message = false;
        let mut saw_completed = false;
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while let Some(delivery) = rx.recv().await {
                delivery.applied();
                let event = delivery.event;
                if event.kind == SessionEventKind::UserMessage {
                    saw_user_message = true;
                }
                if !saw_user_message && event.kind == SessionEventKind::Status {
                    assert_ne!(
                        event.status.as_deref(),
                        Some("running"),
                        "cold wake must not flicker into running before prompt starts"
                    );
                }
                if event.kind == SessionEventKind::TurnCompleted {
                    saw_completed = true;
                    break;
                }
            }
        })
        .await
        .unwrap();
        assert!(saw_user_message && saw_completed);
        let _ = manager.stop("session-cold-wake").await;
    }

    #[tokio::test]
    async fn stop_unblocks_wait_ready_on_cold_acp_wake() {
        let launch = acp::AcpLaunch {
            program: "/bin/sh".into(),
            args: vec![
                "-c".into(),
                r#"
while IFS= read -r request; do
    case "$request" in
        *'"method":"initialize"'*)
            sleep 10
            exit 0
            ;;
        *) exit 0 ;;
    esac
done
"#
                .into(),
            ],
            env: Vec::new(),
            label: "ACP stalled init fixture".into(),
        };
        let (tx, _rx) = mpsc::unbounded_channel();
        let manager = std::sync::Arc::new(
            RuntimeManager::new(tx, std::env::temp_dir()).with_acp_launch(launch),
        );
        let mut ctx = acp_context("session-stop-wake", None);
        ctx.resume_session_id = Some("native-1".into());
        manager.start_with_resume(ctx, false).await.unwrap();
        let reservation = manager.reserve_send("session-stop-wake").await.unwrap();
        assert!(!manager.is_ready("session-stop-wake").await);

        let waiter = tokio::spawn(async move { reservation.wait_ready().await });
        tokio::task::yield_now().await;
        manager.stop("session-stop-wake").await.unwrap();
        let err = tokio::time::timeout(std::time::Duration::from_secs(2), waiter)
            .await
            .unwrap()
            .unwrap()
            .unwrap_err();
        assert!(format!("{err:#}").contains("运行时已关闭"), "{err:#}");
    }

    #[test]
    fn only_background_acp_attach_can_exceed_interactive_rpc_budget() {
        for runtime in [RuntimeKind::Antigravity, RuntimeKind::Dsh] {
            assert_eq!(setup_timeout(runtime, true, true), Duration::from_secs(90));
            assert_eq!(setup_timeout(runtime, true, false), Duration::from_secs(45));
            assert_eq!(
                setup_timeout(runtime, false, false),
                Duration::from_secs(45)
            );
        }
        assert_eq!(
            setup_timeout(RuntimeKind::Codex, true, true),
            Duration::from_secs(20)
        );
    }

    #[tokio::test]
    async fn new_session_startup_timeout_fails_reaps_and_allows_restart() {
        let unique = uuid::Uuid::new_v4();
        let dir = std::env::temp_dir().join(format!("agenta-startup-timeout-{unique}"));
        tokio::fs::create_dir_all(&dir).await.unwrap();
        let pid_file = dir.join("runtime.pid");
        let release_file = dir.join("release");
        let (tx, mut rx) = mpsc::unbounded_channel();
        let manager = RuntimeManager::new(tx, std::env::temp_dir())
            .with_acp_launch(hanging_startup_launch(&pid_file, &release_file))
            .with_setup_timeout(Duration::from_millis(800));
        let id = format!("startup-timeout-{unique}");

        // The start RPC must return before native setup finishes or times out.
        tokio::time::timeout(
            Duration::from_millis(250),
            manager.start(acp_context(&id, Some("initial task"))),
        )
        .await
        .expect("start RPC must not wait for native setup")
        .unwrap();

        tokio::time::timeout(Duration::from_secs(2), async {
            while tokio::fs::metadata(&pid_file).await.is_err() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("fixture should record its pid");
        let pid: u32 = tokio::fs::read_to_string(&pid_file)
            .await
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        assert!(manager.is_running(&id).await);
        assert!(!manager.is_ready(&id).await);

        let mut error_text = None;
        let mut failed = false;
        tokio::time::timeout(Duration::from_secs(3), async {
            while let Some(delivery) = rx.recv().await {
                let event = delivery.event.clone();
                delivery.applied();
                match (event.kind, event.status.as_deref()) {
                    (SessionEventKind::Error, _) => error_text = event.text.clone(),
                    (SessionEventKind::Status, Some("failed")) => {
                        failed = true;
                        break;
                    }
                    (SessionEventKind::Status, Some("waiting_input")) if error_text.is_some() => {
                        panic!("new session startup timeout must fail, not reopen input");
                    }
                    _ => {}
                }
            }
        })
        .await
        .expect("startup timeout should emit a terminal failure");
        assert!(failed, "startup timeout must end in failed status");
        let error_text = error_text.expect("startup timeout error event");
        assert!(error_text.contains("启动会话超时"), "{error_text}");
        assert!(error_text.contains("消息尚未发送"), "{error_text}");

        tokio::time::timeout(Duration::from_secs(2), async {
            while manager.is_running(&id).await || manager.is_ready(&id).await {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("timed-out runtime handle must be reclaimed");
        tokio::time::timeout(Duration::from_secs(2), async {
            while process_alive(pid).await {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("timed-out runtime process should be killed and reaped");

        tokio::fs::write(&release_file, b"go").await.unwrap();
        manager
            .start(acp_context(&id, Some("retry task")))
            .await
            .unwrap();
        let mut saw_completed = false;
        tokio::time::timeout(Duration::from_secs(3), async {
            while let Some(delivery) = rx.recv().await {
                let event = delivery.event.clone();
                delivery.applied();
                if event.kind == SessionEventKind::TurnCompleted {
                    saw_completed = true;
                    break;
                }
            }
        })
        .await
        .expect("retry should run after reclamation");
        assert!(saw_completed);
        manager.stop(&id).await.unwrap();
        let _ = tokio::fs::remove_dir_all(&dir).await;
    }

    #[tokio::test]
    async fn new_session_long_turn_outlives_startup_timeout() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let manager = RuntimeManager::new(tx, std::env::temp_dir())
            .with_acp_launch(delayed_turn_launch("1.2"))
            .with_setup_timeout(Duration::from_millis(500));
        let id = "new-session-long-turn";
        let started_at = tokio::time::Instant::now();
        manager
            .start(acp_context(id, Some("long task")))
            .await
            .unwrap();

        let mut saw_running = false;
        let mut saw_completed = false;
        let mut error = None;
        tokio::time::timeout(Duration::from_secs(3), async {
            while let Some(delivery) = rx.recv().await {
                let event = delivery.event.clone();
                delivery.applied();
                if event.status.as_deref() == Some("running") {
                    saw_running = true;
                }
                if event.kind == SessionEventKind::Error {
                    error = event.text.clone();
                }
                if event.kind == SessionEventKind::TurnCompleted {
                    saw_completed = true;
                    break;
                }
            }
        })
        .await
        .expect("long turn should complete after startup guard disarms");
        assert!(saw_running, "initial turn should have started");
        assert!(saw_completed, "long turn should complete");
        assert!(
            error.is_none(),
            "startup timeout must not fire after ready: {error:?}"
        );
        assert!(
            started_at.elapsed() >= Duration::from_millis(1000),
            "test turn must outlast the startup timeout"
        );
        assert!(manager.is_running(id).await);
        assert!(manager.is_ready(id).await);
        manager.stop(id).await.unwrap();
    }

    #[tokio::test]
    async fn fake_new_session_is_not_guarded_by_native_setup_timeout() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let manager = RuntimeManager::new(tx, std::env::temp_dir())
            .with_setup_timeout(Duration::from_millis(50));
        let mut ctx = acp_context("fake-new-session", Some("hello"));
        ctx.agent.runtime = RuntimeKind::Fake;
        manager.start(ctx).await.unwrap();

        tokio::time::timeout(Duration::from_secs(2), async {
            while let Some(delivery) = rx.recv().await {
                let event = delivery.event.clone();
                delivery.applied();
                if event.kind == SessionEventKind::TurnCompleted {
                    break;
                }
            }
        })
        .await
        .expect("fake turn should complete");
        tokio::time::sleep(Duration::from_millis(120)).await;
        while let Ok(delivery) = rx.try_recv() {
            delivery.applied();
            assert_ne!(delivery.event.kind, SessionEventKind::Error);
            assert_ne!(delivery.event.status.as_deref(), Some("failed"));
        }
        assert!(manager.is_running("fake-new-session").await);
        manager.stop("fake-new-session").await.unwrap();
    }

    #[tokio::test]
    async fn restart_attach_loads_original_context_without_starting_a_turn() {
        let launch = acp::AcpLaunch {
            program: "/bin/sh".into(),
            args: vec!["-c".into(), r#"
while IFS= read -r request; do
    id=${request#*'"id":'}
    id=${id%%,*}
    case "$request" in
        *'"method":"initialize"'*)
            printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true}}}\n' "$id"
            ;;
        *'"method":"session/load"'*'"sessionId":"native-1"'*)
            printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"native-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"old output"}}}}'
            printf '{"jsonrpc":"2.0","id":%s,"result":{}}\n' "$id"
            ;;
        *'"method":"session/prompt"'*'"explicit follow-up"'*)
            printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$id"
            ;;
        *'"method":"session/close"'*) exit 0 ;;
        *) exit 1 ;;
    esac
done
"#.into()],
            env: Vec::new(),
            label: "ACP restart attach fixture".into(),
        };
        let (tx, mut rx) = mpsc::unbounded_channel();
        let manager = RuntimeManager::new(tx, std::env::temp_dir()).with_acp_launch(launch);
        let id = "restart-attach";
        let mut ctx = acp_context(id, None);
        ctx.resume_session_id = Some("native-1".into());
        let readiness = manager.start_for_restart(ctx).await.unwrap();
        tokio::time::timeout(Duration::from_secs(5), readiness.wait())
            .await
            .unwrap()
            .unwrap();
        assert!(manager.idle_restart_attachment(id).await);

        let mut native = None;
        while let Ok(delivery) = rx.try_recv() {
            delivery.applied();
            let event = delivery.event;
            assert_eq!(event.kind, SessionEventKind::Status);
            assert!(event.status.is_none(), "the daemon owns restart progress");
            if let Some(id) = event
                .data
                .and_then(|data| data["nativeSessionId"].as_str().map(str::to_owned))
            {
                native = Some(id);
            }
        }
        assert_eq!(native.as_deref(), Some("native-1"));

        manager
            .send(
                id,
                "explicit follow-up".into(),
                Vec::new(),
                None,
                None,
                Default::default(),
            )
            .await
            .unwrap();
        assert!(!manager.idle_restart_attachment(id).await);
        tokio::time::timeout(Duration::from_secs(5), async {
            let mut saw_prompt = false;
            while let Some(delivery) = rx.recv().await {
                let event = delivery.event;
                if event.kind == SessionEventKind::UserMessage {
                    assert_eq!(event.text.as_deref(), Some("explicit follow-up"));
                    saw_prompt = true;
                } else if event.kind == SessionEventKind::TurnCompleted {
                    assert!(saw_prompt);
                    return;
                }
            }
            panic!("restart attach lost the runtime before the explicit follow-up completed");
        })
        .await
        .unwrap();
        manager.stop(id).await.unwrap();
    }

    #[tokio::test]
    async fn cold_wake_auth_error_fails_wait_ready_without_failed_status() {
        let launch = acp::AcpLaunch {
            program: "/bin/sh".into(),
            args: vec![
                "-c".into(),
                r#"
while IFS= read -r request; do
    id=${request#*'"id":'}
    id=${id%%,*}
    case "$request" in
        *'"method":"initialize"'*)
            printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true}}}\n' "$id"
            ;;
        *'"method":"session/load"'*)
            printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32000,"message":"Authentication required"}}\n' "$id"
            ;;
        *) exit 1 ;;
    esac
done
"#
                .into(),
            ],
            env: Vec::new(),
            label: "ACP cold wake auth failure fixture".into(),
        };
        let (tx, mut rx) = mpsc::unbounded_channel();
        let manager = RuntimeManager::new(tx, std::env::temp_dir()).with_acp_launch(launch);
        let mut ctx = acp_context("session-wake-auth-fail", None);
        ctx.agent.runtime = RuntimeKind::Antigravity;
        ctx.resume_session_id = Some("native-1".into());
        manager.start_with_resume(ctx, false).await.unwrap();
        let reservation = manager.reserve_send("session-wake-auth-fail").await.unwrap();

        let err = reservation.wait_ready().await.unwrap_err();
        assert_eq!(err.to_string(), "Antigravity 需要登录，消息尚未发送。");

        let mut errors = 0;
        while let Ok(delivery) = rx.try_recv() {
            delivery.applied();
            let event = delivery.event;
            assert_ne!(event.kind, SessionEventKind::UserMessage);
            assert_ne!(event.kind, SessionEventKind::TurnStarted);
            if event.kind == SessionEventKind::Status {
                assert_ne!(event.status.as_deref(), Some("failed"));
            }
            if event.kind == SessionEventKind::Error {
                errors += 1;
                assert_eq!(
                    event.data,
                    Some(serde_json::json!({"phase": "before_send", "reason": "authentication_required"})),
                );
            }
        }
        assert_eq!(errors, 1);
        let _ = manager.stop("session-wake-auth-fail").await;
    }

    #[tokio::test]
    async fn running_acp_command_suppresses_quiet_turn_until_completion() {
        let unique = uuid::Uuid::new_v4();
        let trigger = std::env::temp_dir().join(format!("agenta-acp-command-{unique}.go"));
        let finish = std::env::temp_dir().join(format!("agenta-acp-command-{unique}.done"));
        let launch = acp::AcpLaunch {
            program: "/bin/sh".into(),
            args: vec![
                "-c".into(),
                r#"
while IFS= read -r request; do
    id=${request#*'"id":'}
    id=${id%%,*}
    case "$request" in
        *'"method":"initialize"'*)
            printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentCapabilities":{}}}\n' "$id"
            ;;
        *'"method":"session/new"'*)
            printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"native-1"}}\n' "$id"
            ;;
        *'"method":"session/prompt"'*)
            printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"native-1","update":{"sessionUpdate":"tool_call","toolCallId":"cmd-1","title":"sleep 600","kind":"execute","status":"in_progress","rawInput":{"command":"sleep 600"}}}}\n'
            while [ ! -f "$TRIGGER" ]; do sleep 0.02; done
            printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"native-1","update":{"sessionUpdate":"tool_call_update","toolCallId":"cmd-1","status":"completed"}}}\n'
            while [ ! -f "$FINISH" ]; do sleep 0.02; done
            printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$id"
            ;;
        *'"method":"session/close"'*) exit 0 ;;
        *) exit 1 ;;
    esac
done
"#
                .into(),
            ],
            env: vec![
                ("TRIGGER".into(), trigger.to_string_lossy().into_owned()),
                ("FINISH".into(), finish.to_string_lossy().into_owned()),
            ],
            label: "ACP running command fixture".into(),
        };
        let (tx, mut rx) = mpsc::unbounded_channel();
        let manager = RuntimeManager::new(tx, std::env::temp_dir()).with_acp_launch(launch);
        let id = "acp-running-command";
        manager
            .start(acp_context(id, Some("run a long command")))
            .await
            .unwrap();

        tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(delivery) = rx.recv().await {
                let event = delivery.event.clone();
                delivery.applied();
                if event.kind == SessionEventKind::ToolStarted {
                    assert_eq!(event.tool.as_deref(), Some("bash"));
                    assert_eq!(event.data.as_ref().unwrap()["itemId"], "cmd-1");
                    break;
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(
            manager.quiet_turn(id).await,
            None,
            "a running native command must keep the turn out of stalled_turn"
        );

        tokio::fs::write(&trigger, b"go").await.unwrap();
        tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(delivery) = rx.recv().await {
                let event = delivery.event.clone();
                delivery.applied();
                if event.kind == SessionEventKind::ToolCompleted {
                    assert_eq!(event.tool.as_deref(), Some("bash"));
                    assert_eq!(event.data.as_ref().unwrap()["itemId"], "cmd-1");
                    break;
                }
            }
        })
        .await
        .unwrap();
        // The fixture holds the prompt open, so the turn is still running and
        // only the command tracker can decide whether it is quiet.
        assert!(
            manager.quiet_turn(id).await.is_some(),
            "completing the last command must restore quiet turn detection"
        );

        tokio::fs::write(&finish, b"done").await.unwrap();
        tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(delivery) = rx.recv().await {
                let event = delivery.event.clone();
                delivery.applied();
                if event.kind == SessionEventKind::TurnCompleted {
                    break;
                }
            }
        })
        .await
        .unwrap();
        let _ = manager.stop(id).await;
        let _ = tokio::fs::remove_file(&trigger).await;
        let _ = tokio::fs::remove_file(&finish).await;
    }

    fn permission_switch_launch(scenario: &str) -> acp::AcpLaunch {
        acp::AcpLaunch {
            program: "/bin/sh".into(),
            args: vec![
                "-c".into(),
                r#"
while IFS= read -r request; do
    id=${request#*'"id":'}
    id=${id%%,*}
    case "$request" in
        *'"method":"initialize"'*)
            if [ "$SCENARIO" = "slow-start" ]; then
                exec sleep 10
            fi
            printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true}}}\n' "$id"
            ;;
        *'"method":"session/new"'*)
            printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"native-new","configOptions":[]}}\n' "$id"
            if [ "$SCENARIO" = "stale-finished" ]; then
                exit 0
            fi
            ;;
        *'"method":"session/load"'*)
            case "$SCENARIO" in
                identity-mismatch)
                    printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"native-other","configOptions":[{"id":"mode","category":"mode","name":"Mode","type":"select","currentValue":"default","options":[{"value":"default","name":"Default"},{"value":"accept-edits","name":"Accept edits"}]}]}}\n' "$id"
                    ;;
                pending-approval)
                    printf '%s\n' '{"jsonrpc":"2.0","id":"perm-1","method":"session/request_permission","params":{"sessionId":"native-1","toolCall":{"toolCallId":"tool-1","title":"Run","kind":"execute"},"options":[{"optionId":"allow","name":"Allow","kind":"allow_once"}]}}'
                    printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"native-1","configOptions":[{"id":"mode","category":"mode","name":"Mode","type":"select","currentValue":"default","options":[{"value":"default","name":"Default"},{"value":"accept-edits","name":"Accept edits"}]}]}}\n' "$id"
                    ;;
                *)
                    printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"native-1","configOptions":[{"id":"mode","category":"mode","name":"Mode","type":"select","currentValue":"default","options":[{"value":"default","name":"Default"},{"value":"accept-edits","name":"Accept edits"}]}]}}\n' "$id"
                    ;;
            esac
            ;;
        *'"method":"session/set_config_option"'*)
            current=accept-edits
            if [ "$SCENARIO" = "mode-mismatch" ]; then
                current=default
            fi
            printf '{"jsonrpc":"2.0","id":%s,"result":{"configOptions":[{"id":"mode","category":"mode","name":"Mode","type":"select","currentValue":"%s","options":[{"value":"default","name":"Default"},{"value":"accept-edits","name":"Accept edits"}]}]}}\n' "$id" "$current"
            ;;
        *'"method":"session/prompt"'*)
            printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"native-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"ok"}}}}'
            printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$id"
            ;;
        *'"method":"session/close"'*) exit 0 ;;
        *) exit 1 ;;
    esac
done
"#
                .into(),
            ],
            env: vec![("SCENARIO".into(), scenario.into())],
            label: "ACP permission switch fixture".into(),
        }
    }

    fn permission_switch_context(session_id: &str, selected_mode: Option<&str>) -> RuntimeContext {
        let mut ctx = acp_context(session_id, None);
        ctx.agent.runtime = RuntimeKind::Antigravity;
        ctx.resume_session_id = Some("native-1".into());
        ctx.send_initial_prompt = false;
        ctx.acp_options = selected_mode
            .map(|mode| {
                vec![AcpOptionSelection {
                    config_id: "mode".into(),
                    value: mode.into(),
                }]
            })
            .unwrap_or_default();
        ctx
    }

    #[test]
    fn permission_switch_startup_validation_rejects_bad_modes_identity_and_failures() {
        let session = "session-switch";
        let expected_native = "native-1";
        let expected_mode = "accept-edits";
        let valid = vec![
            composer_event(session, serde_json::json!({"permissionMode": "default"})),
            composer_event(
                session,
                serde_json::json!({"permissionMode": expected_mode}),
            ),
            native_session_event(session, expected_native),
        ];
        validate_permission_switch_startup(&valid, session, expected_native, expected_mode)
            .unwrap();

        let mut wrong_mode = valid.clone();
        wrong_mode.push(composer_event(
            session,
            serde_json::json!({"permissionMode": "default"}),
        ));
        assert!(validate_permission_switch_startup(
            &wrong_mode,
            session,
            expected_native,
            expected_mode
        )
        .unwrap_err()
        .to_string()
        .contains("目标权限模式"));

        let mut wrong_native = valid.clone();
        wrong_native[2] = native_session_event(session, "native-other");
        assert!(validate_permission_switch_startup(
            &wrong_native,
            session,
            expected_native,
            expected_mode
        )
        .unwrap_err()
        .to_string()
        .contains("不同的原生会话"));

        let missing_native = valid[..2].to_vec();
        assert!(validate_permission_switch_startup(
            &missing_native,
            session,
            expected_native,
            expected_mode
        )
        .unwrap_err()
        .to_string()
        .contains("未确认原会话的原生 ID"));

        let mut pending = valid.clone();
        let mut approval = SessionEvent::new(session, 0, SessionEventKind::ApprovalRequested);
        approval.data = Some(serde_json::json!({"id": "approval-1"}));
        pending.push(approval);
        assert!(validate_permission_switch_startup(
            &pending,
            session,
            expected_native,
            expected_mode
        )
        .unwrap_err()
        .to_string()
        .contains("待审批"));

        let mut failed = valid.clone();
        failed.push(SessionEvent::new(session, 0, SessionEventKind::Error).text("boom"));
        assert!(validate_permission_switch_startup(
            &failed,
            session,
            expected_native,
            expected_mode
        )
        .unwrap_err()
        .to_string()
        .contains("启动失败"));

        let mut fallback = valid.clone();
        let mut notice = SessionEvent::new(session, 0, SessionEventKind::Notice);
        notice.data = Some(serde_json::json!({
            "acpPermissionFallback": {
                "requestedMode": "full-access",
                "effectiveMode": expected_mode
            }
        }));
        fallback.push(notice);
        assert!(validate_permission_switch_startup(
            &fallback,
            session,
            expected_native,
            expected_mode
        )
        .unwrap_err()
        .to_string()
        .contains("权限回退"));
    }

    #[tokio::test]
    async fn permission_switch_stages_startup_and_activates_only_after_commit() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let manager = RuntimeManager::new(tx, std::env::temp_dir())
            .with_acp_launch(permission_switch_launch("success"));
        let id = "permission-switch-success";
        let ctx = permission_switch_context(id, Some("accept-edits"));
        let mut switch = manager
            .start_permission_switch(ctx, "accept-edits".into())
            .await
            .unwrap();

        assert!(manager.reserve_send(id).await.is_err());
        assert!(!manager.events_settled(id).await);
        assert!(!manager.is_ready(id).await);
        assert!(rx.try_recv().is_err());

        tokio::time::timeout(Duration::from_secs(5), switch.wait())
            .await
            .unwrap()
            .unwrap();
        assert!(
            rx.try_recv().is_err(),
            "startup events must stay staged until commit"
        );
        assert!(manager.reserve_send(id).await.is_err());
        assert!(!manager.events_settled(id).await);

        switch.ensure_current().unwrap();
        switch.commit().unwrap();

        let mut startup = Vec::new();
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let Some(delivery) = rx.recv().await else {
                    panic!("event stream closed before native session confirmation");
                };
                let event = delivery.event.clone();
                delivery.applied();
                let done = event
                    .data
                    .as_ref()
                    .is_some_and(|data| data.get("nativeSessionId").is_some());
                startup.push(event);
                if done {
                    break;
                }
            }
        })
        .await
        .unwrap();
        let modes: Vec<_> = startup
            .iter()
            .filter_map(|event| {
                event
                    .data
                    .as_ref()?
                    .pointer("/composer/permissionMode")?
                    .as_str()
                    .map(str::to_owned)
            })
            .collect();
        assert_eq!(modes, ["accept-edits"]);
        assert_eq!(startup.len(), 2);
        let composer = startup[0]
            .data
            .as_ref()
            .and_then(|data| data.get("composer"))
            .expect("merged composer");
        assert_eq!(composer["permissionMode"], "accept-edits");
        assert_eq!(composer["options"][0]["currentValue"], "accept-edits");
        assert_eq!(composer["images"], false);
        assert_eq!(composer["embeddedContext"], false);
        assert!(composer.get("commands").is_some());
        assert!(startup.iter().any(|event| {
            event
                .data
                .as_ref()
                .and_then(|data| data["nativeSessionId"].as_str())
                == Some("native-1")
        }));
        assert!(rx.try_recv().is_err());
        assert!(manager.is_ready(id).await);
        assert!(manager.events_settled(id).await);

        let reservation = manager.reserve_send(id).await.unwrap();
        manager
            .send_reserved_with_metadata(
                id,
                &reservation,
                "follow-up".into(),
                Vec::new(),
                None,
                None,
                Default::default(),
                None,
                None,
            )
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let Some(delivery) = rx.recv().await else {
                    panic!("event stream closed before follow-up completed");
                };
                let event = delivery.event.clone();
                delivery.applied();
                if event.kind == SessionEventKind::TurnCompleted {
                    break;
                }
            }
        })
        .await
        .unwrap();
        manager.stop(id).await.unwrap();
    }

    #[tokio::test]
    async fn permission_switch_rejects_unconfirmed_startup_without_leaking_events() {
        let cases: [(&str, Option<&str>, &str, &[&str]); 5] = [
            (
                "mode-mismatch",
                Some("accept-edits"),
                "accept-edits",
                &["权限回退", "目标权限模式"],
            ),
            (
                "success",
                None,
                "accept-edits",
                &["目标权限模式"],
            ),
            (
                "fallback",
                Some("full-access"),
                "default",
                &["权限回退"],
            ),
            (
                "pending-approval",
                Some("accept-edits"),
                "accept-edits",
                &["待审批"],
            ),
            (
                "identity-mismatch",
                Some("accept-edits"),
                "accept-edits",
                &["不同的会话"],
            ),
        ];
        for (scenario, selected_mode, expected_mode, expected_errors) in cases {
            let (tx, mut rx) = mpsc::unbounded_channel();
            let manager = RuntimeManager::new(tx, std::env::temp_dir())
                .with_acp_launch(permission_switch_launch(scenario));
            let id = format!("permission-switch-{scenario}");
            let ctx = permission_switch_context(&id, selected_mode);
            let mut switch = manager
                .start_permission_switch(ctx, expected_mode.into())
                .await
                .unwrap();
            let error = tokio::time::timeout(Duration::from_secs(5), switch.wait())
                .await
                .unwrap()
                .unwrap_err();
            let error_text = format!("{error:#}");
            assert!(
                expected_errors
                    .iter()
                    .any(|expected| error_text.contains(expected)),
                "{scenario}: {error_text}"
            );
            assert!(manager.reserve_send(&id).await.is_err(), "{scenario}");
            assert!(!manager.events_settled(&id).await, "{scenario}");
            assert!(rx.try_recv().is_err(), "{scenario} leaked startup events");
            drop(switch);
            assert!(!manager.is_running(&id).await, "{scenario}");
            assert!(
                rx.try_recv().is_err(),
                "{scenario} leaked events after stop"
            );
        }
    }

    #[tokio::test]
    async fn permission_switch_does_not_replace_an_existing_session() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let manager = RuntimeManager::new(tx, std::env::temp_dir())
            .with_acp_launch(permission_switch_launch("success"));
        let id = "permission-switch-existing";
        manager.start(acp_context(id, None)).await.unwrap();

        let ctx = permission_switch_context(id, Some("accept-edits"));
        let error = match manager
            .start_permission_switch(ctx, "accept-edits".into())
            .await
        {
            Ok(_) => panic!("existing session must not be replaced"),
            Err(error) => error,
        };
        assert!(error.to_string().contains("已有运行实例"), "{error:#}");
        assert!(manager.is_running(id).await);

        manager.stop(id).await.unwrap();
        assert!(!manager.is_running(id).await);
        while let Ok(delivery) = rx.try_recv() {
            delivery.applied();
        }
    }

    #[tokio::test]
    async fn permission_switch_timeout_drop_cleans_up_without_leaking_events() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let manager = RuntimeManager::new(tx, std::env::temp_dir())
            .with_acp_launch(permission_switch_launch("slow-start"));
        let id = "permission-switch-timeout";
        let ctx = permission_switch_context(id, Some("accept-edits"));
        let mut switch = manager
            .start_permission_switch(ctx, "accept-edits".into())
            .await
            .unwrap();

        assert!(
            tokio::time::timeout(Duration::from_millis(50), switch.wait())
                .await
                .is_err()
        );
        assert!(manager.reserve_send(id).await.is_err());
        assert!(!manager.events_settled(id).await);
        assert!(rx.try_recv().is_err());

        drop(switch);
        assert!(!manager.is_running(id).await);
        assert!(rx.try_recv().is_err());
    }

    #[tokio::test]
    async fn permission_switch_reaps_finished_and_retired_handles_for_retry() {
        for scenario in ["stale-finished", "success"] {
            let (tx, mut rx) = mpsc::unbounded_channel();
            let manager = RuntimeManager::new(tx, std::env::temp_dir())
                .with_acp_launch(permission_switch_launch(scenario));
            let id = format!("permission-switch-reap-{scenario}");
            manager.start(acp_context(&id, None)).await.unwrap();

            if scenario == "stale-finished" {
                tokio::time::timeout(Duration::from_secs(5), async {
                    loop {
                        let finished = manager
                            .sessions
                            .read()
                            .await
                            .get(&id)
                            .is_some_and(|handle| handle.join.is_finished());
                        if finished {
                            break;
                        }
                        tokio::task::yield_now().await;
                    }
                })
                .await
                .unwrap();
            } else {
                let sessions = manager.sessions.read().await;
                let handle = sessions.get(&id).expect("existing handle");
                assert!(!handle.join.is_finished());
                handle.events.retire();
            }
            assert!(manager.sessions.read().await.contains_key(&id));

            let ctx = permission_switch_context(&id, Some("accept-edits"));
            let mut switch = manager
                .start_permission_switch(ctx, "accept-edits".into())
                .await
                .unwrap();
            tokio::time::timeout(Duration::from_secs(5), switch.wait())
                .await
                .unwrap()
                .unwrap();
            switch.ensure_current().unwrap();
            switch.commit().unwrap();

            tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    let Some(delivery) = rx.recv().await else {
                        panic!("event stream closed before switch confirmation");
                    };
                    let event = delivery.event.clone();
                    delivery.applied();
                    if event
                        .data
                        .as_ref()
                        .and_then(|data| data["nativeSessionId"].as_str())
                        == Some("native-1")
                    {
                        break;
                    }
                }
            })
            .await
            .unwrap();
            assert!(manager.events_settled(&id).await, "{scenario}");
            manager.stop(&id).await.unwrap();
        }
    }

    #[tokio::test]
    async fn permission_switch_ensure_current_detects_changes_after_wait() {
        for action in ["retire", "finish"] {
            let (tx, mut rx) = mpsc::unbounded_channel();
            let manager = RuntimeManager::new(tx, std::env::temp_dir())
                .with_acp_launch(permission_switch_launch("success"));
            let id = format!("permission-switch-current-{action}");
            let ctx = permission_switch_context(&id, Some("accept-edits"));
            let mut switch = manager
                .start_permission_switch(ctx, "accept-edits".into())
                .await
                .unwrap();
            tokio::time::timeout(Duration::from_secs(5), switch.wait())
                .await
                .unwrap()
                .unwrap();
            switch.ensure_current().unwrap();

            if action == "retire" {
                manager.stop(&id).await.unwrap();
            } else {
                let abort = manager
                    .sessions
                    .read()
                    .await
                    .get(&id)
                    .expect("switch handle")
                    .join
                    .abort_handle();
                abort.abort();
                tokio::time::timeout(Duration::from_secs(5), async {
                    loop {
                        let finished = manager
                            .sessions
                            .read()
                            .await
                            .get(&id)
                            .is_none_or(|handle| handle.join.is_finished());
                        if finished {
                            break;
                        }
                        tokio::task::yield_now().await;
                    }
                })
                .await
                .unwrap();
            }

            assert!(switch.ensure_current().is_err(), "{action}");
            assert!(switch.commit().is_err(), "{action}");
            assert!(rx.try_recv().is_err(), "{action} leaked staged events");
            assert!(!manager.is_running(&id).await, "{action}");
        }
    }
}
