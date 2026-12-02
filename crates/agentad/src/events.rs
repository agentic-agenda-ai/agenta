use crate::state::AppState;
use agenta_protocol::{
    ApprovalRequest, PlanStep, ServerEvent, Session, SessionEvent, SessionEventKind, SessionStatus,
    StepStatus, TodoStatus,
};
use chrono::Utc;
use tokio::sync::mpsc;

const WAITING_APPROVAL_REASON: &str = "等待审批";
pub(crate) const FAILED_REASON: &str = "会话失败，需要处理";
const RESTART_REASON: &str = "agentad 重启，会话已中断，需要继续";

pub async fn consume(state: AppState, mut rx: mpsc::UnboundedReceiver<SessionEvent>) {
    while let Some(mut event) = rx.recv().await {
        if let Err(error) = handle(&state, &mut event).await {
            tracing::warn!(%error, session_id = event.session_id, "failed to persist runtime event");
        }
    }
}

async fn handle(state: &AppState, event: &mut SessionEvent) -> anyhow::Result<()> {
    let _session_update = state.session_updates.lock().await;
    state.store.append_event(event).await?;

    let session = state.store.get_session(&event.session_id).await?;
    if let Some(mut session) = session {
        let previous_status = session.status;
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
                if let Some(turn_id) = event.data.as_ref().and_then(|data| data.get("turnId")) {
                    session.turn_id = turn_id.as_str().map(str::to_owned);
                }
                if let Some(status) = event.status.as_deref().and_then(parse_status) {
                    session.status = status;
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
            SessionEventKind::ApprovalRequested => {
                if let Some(data) = event.data.clone() {
                    if let Ok(request) = serde_json::from_value::<ApprovalRequest>(data) {
                        session.pending_approval = Some(request);
                    }
                }
            }
            SessionEventKind::ApprovalResolved => {
                session.pending_approval = None;
                if session.status == SessionStatus::WaitingApproval {
                    session.status = SessionStatus::Running;
                }
            }
            SessionEventKind::TurnCompleted => {
                match event.status.as_deref() {
                    Some("failed") => session.status = SessionStatus::Failed,
                    Some("interrupted") => session.status = SessionStatus::Interrupted,
                    Some("completed") => session.status = SessionStatus::WaitingInput,
                    _ => {}
                }
                session.pending_approval = None;
                session.turn_id = None;
            }
            SessionEventKind::Error => {
                // Errors can be recoverable; the runtime will emit a status
                // event if the session actually failed.
            }
            _ => {}
        }
        session.event_count += 1;
        session.last_event_at = Some(event.created_at);
        session.updated_at = Utc::now();
        state.store.save_session(&session).await?;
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
        state.broadcast(ServerEvent::SessionEvent {
            event: event.clone(),
        });
        state.broadcast(ServerEvent::SessionUpserted { session });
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

    let reason = todo.needs_me_reason.as_deref();
    let resolving_approval = previous_approval_title.is_some_and(|title| reason == Some(title))
        || (previous_status == SessionStatus::WaitingApproval
            && reason == Some(WAITING_APPROVAL_REASON));
    let mut changed = false;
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
                                || matches!(reason, Some(FAILED_REASON | RESTART_REASON)))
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
    for session in state.store.list_sessions().await? {
        if session.todo_id.as_deref() != Some(todo_id)
            || session.id == current_session_id
            || session.status == SessionStatus::Archived
        {
            continue;
        }
        if let Some(approval) = session.pending_approval {
            return Ok(Some(approval.title));
        }
        if session.status == SessionStatus::WaitingApproval {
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
