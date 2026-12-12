use crate::state::AppState;
use agenta_core::service::{LEGACY_RESTART_NEEDS_ME_REASON, RESTART_NEEDS_ME_REASON};
use agenta_protocol::{
    ApprovalRequest, PlanStep, RuntimeAuthStatus, RuntimeKind, ServerEvent, Session, SessionEvent,
    SessionEventKind, SessionStatus, SessionTurnOutcome, StepStatus, TodoStatus,
};
use chrono::Utc;
use tokio::sync::mpsc;

const WAITING_APPROVAL_REASON: &str = "等待审批";
pub(crate) const FAILED_REASON: &str = "会话失败，需要处理";

pub async fn consume(
    state: AppState,
    mut rx: mpsc::UnboundedReceiver<agenta_runtime::RuntimeEvent>,
) {
    while let Some(mut delivery) = rx.recv().await {
        if let Err(error) = apply_delivery(&state, &mut delivery).await {
            tracing::warn!(%error, session_id = delivery.event.session_id, "failed to persist runtime event");
        }
    }
}

pub(crate) async fn apply_delivery(
    state: &AppState,
    delivery: &mut agenta_runtime::RuntimeEvent,
) -> anyhow::Result<()> {
    let _update = state.session_updates.lock().await;
    if !delivery.is_retired() {
        let current = delivery.projects_current_turn();
        record_locked(state, &mut delivery.event, current).await?;
        delivery.applied();
    }
    Ok(())
}

pub(crate) async fn record_locked(
    state: &AppState,
    event: &mut SessionEvent,
    current: bool,
) -> anyhow::Result<()> {
    let session = state.store.get_session(&event.session_id).await?;
    if let Some(session) = session.as_ref().filter(|_| current) {
        let turn = event
            .data
            .as_ref()
            .and_then(|data| data.pointer("/turn/id"))
            .and_then(serde_json::Value::as_str);
        if session
            .turn_id
            .as_deref()
            .zip(turn)
            .is_none_or(|(active, observed)| active == observed)
        {
            crate::conversation_checkpoints::on_event(state, session, event).await;
        }
    }
    state.store.append_event(event).await?;
    if let Some(mut session) = session {
        let previous_status = session.status;
        let completed_turn_id = event
            .data
            .as_ref()
            .and_then(|data| data.pointer("/turn/id"))
            .and_then(serde_json::Value::as_str);
        let current_turn = current
            && session
                .turn_id
                .as_deref()
                .zip(completed_turn_id)
                .is_none_or(|(current, complete)| current == complete);
        let previous_approval_title = session
            .pending_approval
            .as_ref()
            .map(|approval| approval.title.clone());
        match event.kind {
            SessionEventKind::Status => {
                if let Some(native_id) = event
                    .data
                    .as_ref()
                    .and_then(|data| data.get("nativeSessionId"))
                    .and_then(serde_json::Value::as_str)
                {
                    session.native_session_id = Some(native_id.to_string());
                }
                if current {
                    if session.runtime == agenta_protocol::RuntimeKind::Antigravity {
                        let composer = event.data.as_ref().and_then(|data| data.get("composer"));
                        if let Some(mode) = composer.and_then(|data| data["permissionMode"].as_str()) {
                            let config_id = composer
                                .and_then(|data| data["permissionModeConfigId"].as_str())
                                .unwrap_or("mode");
                            let options = session.acp_options.get_or_insert_with(Vec::new);
                            options.retain(|selection| {
                                selection.config_id != "mode" && selection.config_id != config_id
                            });
                            options.push(agenta_protocol::AcpOptionSelection {
                                config_id: config_id.into(),
                                value: mode.into(),
                            });
                        }
                    }
                    if let Some(turn_id) = event.data.as_ref().and_then(|data| data.get("turnId")) {
                        session.turn_id = turn_id.as_str().map(str::to_owned);
                    }
                    if let Some(status) = event.status.as_deref().and_then(parse_status) {
                        if !(previous_status == SessionStatus::Interrupted
                            && status == SessionStatus::WaitingInput
                            && session.turn_id.is_none())
                        {
                            session.status = status;
                            if status == SessionStatus::Failed && previous_status != SessionStatus::Failed {
                                session.unread = true;
                            }
                            if !matches!(status, SessionStatus::WaitingApproval) {
                                session.pending_approval = None;
                            }
                            if !matches!(
                                status,
                                SessionStatus::Running | SessionStatus::WaitingApproval
                            ) {
                                session.turn_id = None;
                            }
                        }
                    }
                }
            }
            SessionEventKind::ApprovalRequested if current => {
                if let Some(data) = event.data.clone() {
                    if let Ok(request) = serde_json::from_value::<ApprovalRequest>(data) {
                        session.pending_approval = Some(request);
                    }
                }
            }
            SessionEventKind::ApprovalResolved if current => {
                let resolved_id = event.data.as_ref().and_then(|data| data.get("approvalId")).and_then(serde_json::Value::as_str);
                if session.pending_approval.as_ref().is_none_or(|pending| resolved_id.is_none_or(|id| pending.id == id)) {
                    session.pending_approval = None;
                    if session.status == SessionStatus::WaitingApproval {
                        session.status = SessionStatus::Running;
                    }
                }
            }
            SessionEventKind::UserMessage if current => {
                // A background follow-up can start before the previous result is read.
                session.last_turn_outcome = None;
            }
            SessionEventKind::TurnStarted if current => {
                session.last_turn_outcome = None;
            }
            SessionEventKind::TurnCompleted if current_turn => {
                let superseded = event
                    .data
                    .as_ref()
                    .and_then(|data| data.get("superseded"))
                    .and_then(serde_json::Value::as_bool)
                    .unwrap_or(false);
                if superseded {
                    session.status = SessionStatus::Starting;
                    session.last_turn_outcome = None;
                } else {
                    session.last_turn_outcome =
                        event.status.as_deref().and_then(SessionTurnOutcome::from_turn_status);
                    match session.last_turn_outcome {
                        Some(SessionTurnOutcome::Failed) => {
                            session.status = SessionStatus::Failed;
                            session.unread = true;
                        }
                        Some(SessionTurnOutcome::Interrupted) => {
                            session.status = SessionStatus::Interrupted
                        }
                        Some(SessionTurnOutcome::Completed) => {
                            session.status = SessionStatus::WaitingInput;
                            session.unread = true;
                        }
                        None => {}
                    }
                }
                session.pending_approval = None;
                session.turn_id = None;
            }
            SessionEventKind::Error if current => {
                // Errors can be recoverable; the runtime will emit a status
                // event if the session actually failed.
                if previous_status == SessionStatus::Starting
                    && session.turn_id.is_none()
                    && session.pending_approval.is_none()
                {
                    session.status = SessionStatus::WaitingInput;
                }
            }
            _ => {}
        }
        session.event_count += 1;
        session.last_event_at = Some(event.created_at);
        session.updated_at = Utc::now();
        state.store.save_session(&session).await?;
        if session.runtime == RuntimeKind::Antigravity {
            let data = event.data.as_ref();
            let auth_status = match event.kind {
                SessionEventKind::Error
                    if data.and_then(|data| data["reason"].as_str())
                        == Some("authentication_required") =>
                {
                    Some(RuntimeAuthStatus::AuthenticationRequired)
                }
                SessionEventKind::TurnCompleted
                    if current_turn
                        && event.status.as_deref().and_then(SessionTurnOutcome::from_turn_status)
                            == Some(SessionTurnOutcome::Completed) =>
                {
                    Some(RuntimeAuthStatus::Authenticated)
                }
                _ => None,
            };
            if let Some(auth_status) = auth_status {
                // An auth rejection can arrive before the subprocess has
                // begun projecting turn status.
                state.observe_antigravity_auth(auth_status).await;
            }
        }
        let terminal_status = event.kind == SessionEventKind::Status
            && matches!(
                session.status,
                SessionStatus::Failed | SessionStatus::Interrupted | SessionStatus::Completed
            );
        let approval_finished = previous_status == SessionStatus::WaitingApproval
            && session.status == SessionStatus::WaitingInput;
        if current_turn
            && (event.kind == SessionEventKind::TurnCompleted || terminal_status || approval_finished)
        {
            match agenta_core::routines::settle_run(
                &state.store,
                &session.id,
                event.created_at,
                session.status,
                agenta_orch::Watchdog::default().max_consecutive_failures,
            )
            .await
            {
                Ok(Some(routine)) => state.broadcast(ServerEvent::RoutineUpserted { routine }),
                Err(error) => tracing::warn!(%error, session_id = %session.id, "could not record background run outcome"),
                Ok(None) => {}
            }
        }
        if current {
            if let Err(error) = sync_todo(
                state,
                &session,
                event,
                previous_status,
                previous_approval_title.as_deref(),
            )
            .await
            {
                tracing::warn!(%error, session_id = session.id, "failed to sync parent todo");
            }
        }
        state.broadcast(ServerEvent::SessionEvent {
            event: event.clone(),
        });
        state.broadcast(ServerEvent::SessionUpserted {
            session: session.clone(),
        });
        if current {
            if let Err(error) =
                crate::conversation_queue::after_event(state, &session, event, current_turn).await
            {
                tracing::warn!(error = %error.message, session_id = session.id, "failed to advance conversation queue");
            }
        }
    } else {
        state.broadcast(ServerEvent::SessionEvent {
            event: event.clone(),
        });
    }
    Ok(())
}

async fn sync_todo(
    state: &AppState,
    session: &Session,
    event: &SessionEvent,
    previous_status: SessionStatus,
    previous_approval_title: Option<&str>,
) -> anyhow::Result<()> {
    let Some(todo_id) = session.todo_id.as_deref() else {
        return Ok(());
    };
    let Some(mut todo) = state.store.get_todo(todo_id).await? else {
        return Ok(());
    };
    if matches!(todo.status, TodoStatus::Done | TodoStatus::Archived) {
        return Ok(());
    }

    let stalled = todo.status == TodoStatus::NeedsMe
        && todo.needs_me_reason.as_deref() == Some(crate::watchdog::STALLED_REASON);
    let resolving_approval = previous_approval_title
        .is_some_and(|title| todo.needs_me_reason.as_deref() == Some(title))
        || (previous_status == SessionStatus::WaitingApproval
            && todo.needs_me_reason.as_deref() == Some(WAITING_APPROVAL_REASON));
    let mut changed = false;
    let clears_stalled = matches!(
        event.kind,
        SessionEventKind::UserMessage
            | SessionEventKind::TurnStarted
            | SessionEventKind::AssistantMessage
            | SessionEventKind::AssistantDelta
            | SessionEventKind::ReasoningDelta
            | SessionEventKind::Reasoning
            | SessionEventKind::ToolStarted
            | SessionEventKind::ToolOutputDelta
            | SessionEventKind::ToolCompleted
            | SessionEventKind::FileChange
            | SessionEventKind::Plan
    ) || (event.kind == SessionEventKind::TurnCompleted
        && event.status.as_deref() != Some("failed"))
        || (event.kind == SessionEventKind::Status
            && matches!(
                event.status.as_deref().and_then(parse_status),
                Some(
                    SessionStatus::Starting
                        | SessionStatus::Running
                        | SessionStatus::WaitingInput
                        | SessionStatus::Interrupted
                        | SessionStatus::Completed
                )
            ));
    if stalled && clears_stalled {
        if let Some(other) = other_pending_reason(state, todo_id, &session.id).await? {
            if todo.needs_me_reason.as_deref() != Some(other.as_str()) {
                todo.needs_me_reason = Some(other);
                changed = true;
            }
        } else {
            todo.status = TodoStatus::InProgress;
            todo.needs_me_reason = None;
            changed = true;
        }
    }
    let reason = todo.needs_me_reason.as_deref();
    match event.kind {
        SessionEventKind::Status => {
            if let Some(status) = event.status.as_deref().and_then(parse_status) {
                match status {
                    SessionStatus::Running => {
                        if let Some(reason) =
                            other_pending_reason(state, todo_id, &session.id).await?
                        {
                            if todo.status != TodoStatus::NeedsMe
                                || todo.needs_me_reason.as_deref() != Some(reason.as_str())
                            {
                                todo.status = TodoStatus::NeedsMe;
                                todo.needs_me_reason = Some(reason);
                                changed = true;
                            }
                        } else if matches!(todo.status, TodoStatus::Ready | TodoStatus::Unscheduled)
                        {
                            if let Some(todo) = state.store.mark_todo_started(todo_id).await? {
                                state.broadcast(ServerEvent::TodoUpserted { todo });
                            }
                        } else if todo.status == TodoStatus::NeedsMe
                            && (resolving_approval
                                || matches!(
                                    reason,
                                    Some(
                                        FAILED_REASON
                                            | RESTART_NEEDS_ME_REASON
                                            | LEGACY_RESTART_NEEDS_ME_REASON
                                            | crate::watchdog::STALLED_REASON
                                    )
                                ))
                        {
                            // Only clear reasons created by runtime reconciliation.
                            todo.status = TodoStatus::InProgress;
                            todo.needs_me_reason = None;
                            changed = true;
                        }
                    }
                    SessionStatus::Failed => {
                        if todo.status != TodoStatus::NeedsMe || reason != Some(FAILED_REASON) {
                            todo.status = TodoStatus::NeedsMe;
                            todo.needs_me_reason = Some(FAILED_REASON.to_string());
                            changed = true;
                        }
                    }
                    SessionStatus::WaitingApproval => {
                        let reason = session
                            .pending_approval
                            .as_ref()
                            .map(|approval| approval.title.clone())
                            .or_else(|| event.title.clone())
                            .unwrap_or_else(|| WAITING_APPROVAL_REASON.to_string());
                        if todo.status != TodoStatus::NeedsMe
                            || todo.needs_me_reason.as_deref() != Some(reason.as_str())
                        {
                            todo.status = TodoStatus::NeedsMe;
                            todo.needs_me_reason = Some(reason);
                            changed = true;
                        }
                    }
                    _ => {}
                }
            }
        }
        SessionEventKind::ApprovalRequested => {
            if let Some(approval) = session.pending_approval.as_ref() {
                if todo.status != TodoStatus::NeedsMe
                    || todo.needs_me_reason.as_deref() != Some(approval.title.as_str())
                {
                    todo.status = TodoStatus::NeedsMe;
                    todo.needs_me_reason = Some(approval.title.clone());
                    changed = true;
                }
            }
        }
        SessionEventKind::ApprovalResolved => {
            if let Some(reason) = other_pending_reason(state, todo_id, &session.id).await? {
                if todo.status != TodoStatus::NeedsMe
                    || todo.needs_me_reason.as_deref() != Some(reason.as_str())
                {
                    todo.status = TodoStatus::NeedsMe;
                    todo.needs_me_reason = Some(reason);
                    changed = true;
                }
            } else if todo.status == TodoStatus::NeedsMe && resolving_approval {
                todo.status = TodoStatus::InProgress;
                todo.needs_me_reason = None;
                changed = true;
            }
        }
        SessionEventKind::Plan => {
            let steps = parse_plan(event);
            if !steps.is_empty() {
                let done = steps
                    .iter()
                    .filter(|step| step.status == StepStatus::Done)
                    .count();
                todo.progress = ((done * 100) / steps.len()) as i32;
                todo.plan = steps;
                changed = true;
            }
        }
        _ => {}
    }

    if changed {
        todo.updated_at = Utc::now();
        state.store.save_todo(&todo).await?;
        state.broadcast(ServerEvent::TodoUpserted { todo });
    }
    Ok(())
}

async fn other_pending_reason(
    state: &AppState,
    todo_id: &str,
    current_session_id: &str,
) -> anyhow::Result<Option<String>> {
    for session in state.store.sessions_for_todo(todo_id).await? {
        if session.id == current_session_id || session.status == SessionStatus::Archived {
            continue;
        }
        if let Some(approval) = session.pending_approval {
            return Ok(Some(approval.title));
        }
        if session.status == SessionStatus::WaitingApproval
            || state
                .runtime_manager
                .has_pending_approval(&session.id)
                .await
        {
            return Ok(Some(WAITING_APPROVAL_REASON.to_string()));
        }
    }
    Ok(None)
}

fn parse_plan(event: &SessionEvent) -> Vec<PlanStep> {
    let Some(data) = event.data.as_ref() else {
        return Vec::new();
    };
    let items = data
        .get("steps")
        .and_then(serde_json::Value::as_array)
        .or_else(|| data.get("plan").and_then(serde_json::Value::as_array));
    let Some(items) = items else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| {
            let title = item
                .get("title")
                .or_else(|| item.get("step"))
                .or_else(|| item.get("content"))
                .and_then(serde_json::Value::as_str)?
                .trim();
            if title.is_empty() {
                return None;
            }
            let status = match item
                .get("status")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("pending")
            {
                "completed" | "done" | "success" => StepStatus::Done,
                "in_progress" | "inProgress" | "running" | "active" => StepStatus::Running,
                "blocked" => StepStatus::Blocked,
                "failed" | "error" => StepStatus::Failed,
                _ => StepStatus::Pending,
            };
            Some(PlanStep {
                id: uuid::Uuid::new_v4().to_string(),
                title: title.to_string(),
                status,
                agent_id: None,
                detail: None,
                started_at: None,
                completed_at: None,
            })
        })
        .collect()
}

pub fn parse_status(value: &str) -> Option<SessionStatus> {
    match value {
        "starting" => Some(SessionStatus::Starting),
        "running" => Some(SessionStatus::Running),
        "waiting_approval" => Some(SessionStatus::WaitingApproval),
        "waiting_input" => Some(SessionStatus::WaitingInput),
        "completed" => Some(SessionStatus::Completed),
        "failed" => Some(SessionStatus::Failed),
        "interrupted" => Some(SessionStatus::Interrupted),
        "archived" => Some(SessionStatus::Archived),
        _ => None,
    }
}
