use crate::state::AppState;
use agenta_protocol::{
    ApprovalRequest, ServerEvent, SessionEvent, SessionEventKind, SessionStatus,
};
use chrono::Utc;
use tokio::sync::mpsc;

pub async fn consume(state: AppState, mut rx: mpsc::UnboundedReceiver<SessionEvent>) {
    while let Some(mut event) = rx.recv().await {
        if let Err(error) = handle(&state, &mut event).await {
            tracing::warn!(%error, session_id = event.session_id, "failed to persist runtime event");
        }
    }
}

async fn handle(state: &AppState, event: &mut SessionEvent) -> anyhow::Result<()> {
    state.store.append_event(event).await?;

    let session = state.store.get_session(&event.session_id).await?;
    if let Some(mut session) = session {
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
                if let Some(status) = event.status.as_deref().and_then(parse_status) {
                    session.status = status;
                    if !matches!(status, SessionStatus::WaitingApproval) {
                        session.pending_approval = None;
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
            }
            SessionEventKind::TurnCompleted => {
                match event.status.as_deref() {
                    Some("failed") => session.status = SessionStatus::Failed,
                    Some("interrupted") => session.status = SessionStatus::Interrupted,
                    Some("completed") => session.status = SessionStatus::WaitingInput,
                    _ => {}
                }
                session.pending_approval = None;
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
        if event.kind == SessionEventKind::Status && session.status == SessionStatus::Running {
            if let Some(todo_id) = &session.todo_id {
                if let Some(todo) = state.store.mark_todo_started(todo_id).await? {
                    state.broadcast(ServerEvent::TodoUpserted { todo });
                }
            }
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
