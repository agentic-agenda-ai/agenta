use crate::{
    conversation_changes::{capture_turn_checkpoint, capture_workspace_checkpoint, record_turn_checkpoint, CheckpointPhase, WorkspaceCheckpoint},
    state::AppState,
};
use agenta_protocol::{Session, SessionEvent, SessionEventKind};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

struct Capture {
    before: WorkspaceCheckpoint,
    prompt_id: Option<String>,
}

static IN_PROGRESS: OnceLock<Mutex<HashMap<String, Capture>>> = OnceLock::new();

fn captures() -> &'static Mutex<HashMap<String, Capture>> {
    IN_PROGRESS.get_or_init(Mutex::default)
}

// The daemon serializes dispatch and runtime event projection per checkout.
pub(crate) async fn begin(state: &AppState, session: &Session) {
    discard(&session.id);
    match capture_workspace_checkpoint(state, session).await {
        Ok(Some(before)) => {
            captures().lock().unwrap().insert(session.id.clone(), Capture { before, prompt_id: None });
        }
        Ok(None) => {}
        Err(error) => tracing::warn!(%error, session_id = session.id, "workspace checkpoint unavailable"),
    }
}

pub(crate) fn discard(session_id: &str) {
    captures().lock().unwrap().remove(session_id);
}

fn mark(event: &mut SessionEvent, key: &str) {
    let data = event.data.get_or_insert_with(|| serde_json::json!({}));
    if let Some(fields) = data.as_object_mut() {
        fields.insert("checkpointTurnId".into(), key.into());
    }
}

pub(crate) async fn on_event(state: &AppState, session: &Session, event: &mut SessionEvent) {
    let result = match event.kind {
        SessionEventKind::UserMessage => {
            let pending = {
                let mut all = captures().lock().unwrap();
                all.get_mut(&session.id).filter(|capture| capture.prompt_id.is_none()).map(|capture| {
                    capture.prompt_id = Some(event.id.clone());
                    capture.before.clone()
                })
            };
            let Some(before) = pending else { return; };
            let id = event.id.clone();
            let saved = record_turn_checkpoint(state, session, &id, CheckpointPhase::Before, &before).await;
            if matches!(saved, Ok(true)) { mark(event, &id); }
            saved
        }
        SessionEventKind::TurnCompleted => {
            let pending = captures().lock().unwrap().remove(&session.id);
            let Some(capture) = pending else { return; };
            let key = capture.prompt_id.unwrap_or_else(|| event.id.clone());
            async {
                record_turn_checkpoint(state, session, &key, CheckpointPhase::Before, &capture.before).await?;
                let saved = capture_turn_checkpoint(state, session, &key, CheckpointPhase::After).await?;
                if saved { mark(event, &key); }
                Ok(saved)
            }.await
        }
        SessionEventKind::Status if matches!(event.status.as_deref(), Some("failed" | "interrupted")) => {
            discard(&session.id);
            return;
        }
        _ => return,
    };
    if let Err(error) = result {
        tracing::warn!(%error, session_id = session.id, "workspace checkpoint unavailable");
    }
}
