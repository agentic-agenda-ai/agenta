use crate::{
    attachments,
    rpc::{conflict, ensure_runtime_started_with_resume, internal, invalid_params, message_uploads, not_found},
    state::AppState,
};
use agenta_core::Store;
use agenta_protocol::{
    CodexTurnOptions, ConversationQueue, QueuedConversationMessage, RpcError, RuntimeKind,
    SendMessageParams, ServerEvent, Session, SessionEvent, SessionEventKind, SessionStatus,
};
use agenta_runtime::manager::RuntimeAttachment;
use serde::{Deserialize, Serialize};

#[derive(Clone, Deserialize, Serialize)]
struct QueueEntry {
    id: String,
    text: String,
    attachments: Vec<RuntimeAttachment>,
    codex_options: Option<CodexTurnOptions>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    require_original: bool,
}

#[derive(Default, Deserialize, Serialize)]
struct Queue {
    entries: Vec<QueueEntry>,
    paused: bool,
    sending_id: Option<String>,
    error: Option<String>,
}

impl Queue {
    fn summary(&self) -> ConversationQueue {
        ConversationQueue {
            messages: self.entries.iter().map(|entry| QueuedConversationMessage {
                id: entry.id.clone(),
                text: entry.text.clone(),
                attachment_names: entry.attachments.iter().map(|file| file.name.clone()).collect(),
            }).collect(),
            paused: self.paused,
            sending_id: self.sending_id.clone(),
            error: self.error.clone(),
        }
    }

    fn complete(&mut self, id: &str) {
        self.entries.retain(|entry| entry.id != id);
        if self.sending_id.as_deref() == Some(id) {
            self.sending_id = None;
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct QueueItemParams {
    pub session_id: String,
    id: String,
    text: Option<String>,
}

pub(crate) fn busy(session: &Session) -> bool {
    session.pending_approval.is_some()
        || matches!(session.status, SessionStatus::Starting | SessionStatus::Running | SessionStatus::WaitingApproval)
}

async fn get_session(state: &AppState, id: &str) -> Result<Session, RpcError> {
    state.store.get_session(id).await.map_err(internal)?
        .filter(|session| session.status != SessionStatus::Archived)
        .ok_or_else(|| not_found("会话不存在或已归档"))
}

async fn load(state: &AppState, session_id: &str) -> Result<Queue, RpcError> {
    Ok(state.store.conversation_queue(session_id).await.map_err(internal)?.unwrap_or_default())
}

async fn save(state: &AppState, session_id: &str, queue: &Queue) -> Result<(), RpcError> {
    if queue.entries.is_empty() {
        state.store.remove_conversation_queue(session_id).await
    } else {
        state.store.save_conversation_queue(session_id, queue).await
    }.map_err(internal)?;
    state.broadcast(ServerEvent::ConversationQueueChanged { session_id: session_id.into() });
    Ok(())
}

pub(crate) async fn list(state: &AppState, id: &str) -> Result<ConversationQueue, RpcError> {
    Ok(load(state, id).await?.summary())
}

pub(crate) async fn enqueue(state: &AppState, params: SendMessageParams) -> Result<ConversationQueue, RpcError> {
    let session = get_session(state, &params.session_id).await?;
    let mut queue = load(state, &session.id).await?;
    if queue.entries.len() >= 64 {
        return Err(conflict("消息队列已满"));
    }
    let uploads = message_uploads(&params.text, params.attachments)?;
    let staged = attachments::stage(&state.home, &session.id, uploads).await.map_err(internal)?;
    queue.entries.push(QueueEntry {
        id: uuid::Uuid::new_v4().to_string(),
        text: params.text,
        attachments: staged.clone(),
        codex_options: session.codex_options.clone(),
        require_original: false,
    });
    if let Err(error) = save(state, &session.id, &queue).await {
        attachments::remove_turn(&staged).await;
        return Err(error);
    }
    if !queue.paused && !busy(&session) && queue.sending_id.is_none() {
        deliver(state, &session, &mut queue, 0, false).await?;
    }
    Ok(queue.summary())
}

/// Lark has no attachments, so the queue entry and the source receipt can
/// commit together. Runtime handoff is performed only after that commit.
pub(crate) async fn enqueue_lark_on(
    conn: &mut sqlx::SqliteConnection,
    session: &Session,
    id: &str,
    text: &str,
) -> anyhow::Result<Option<ConversationQueue>> {
    let mut queue: Queue = Store::conversation_queue_on(conn, &session.id)
        .await?
        .unwrap_or_default();
    if queue.entries.len() >= 64 {
        return Ok(None);
    }
    queue.entries.push(QueueEntry {
        id: id.to_owned(),
        text: text.to_owned(),
        attachments: Vec::new(),
        codex_options: session.codex_options.clone(),
        require_original: true,
    });
    Store::save_conversation_queue_on(conn, &session.id, &queue).await?;
    Ok(Some(queue.summary()))
}

pub(crate) async fn summary_on(
    conn: &mut sqlx::SqliteConnection,
    session_id: &str,
) -> anyhow::Result<ConversationQueue> {
    let queue: Queue = Store::conversation_queue_on(conn, session_id).await?.unwrap_or_default();
    Ok(queue.summary())
}

pub(crate) async fn pause_on(
    conn: &mut sqlx::SqliteConnection,
    session_id: &str,
) -> anyhow::Result<()> {
    let mut queue: Queue = Store::conversation_queue_on(conn, session_id)
        .await?
        .unwrap_or_default();
    // Keep the pause even if the queue is currently empty. A follow-up can
    // arrive before the runtime acknowledges the interrupt.
    queue.paused = true;
    Store::save_conversation_queue_on(conn, session_id, &queue).await
}

pub(crate) async fn dispatch_lark(
    state: &AppState,
    session: &Session,
    id: &str,
) -> Result<(), RpcError> {
    state.broadcast(ServerEvent::ConversationQueueChanged { session_id: session.id.clone() });
    let mut queue = load(state, &session.id).await?;
    if busy(session) || queue.sending_id.is_some() {
        return Ok(());
    }
    // An explicit new prompt can continue an idle session after restart.
    // Previously paused messages still require manual recovery.
    let index = if queue.paused {
        queue.entries.iter().position(|entry| entry.id == id)
    } else {
        (!queue.entries.is_empty()).then_some(0)
    };
    if let Some(index) = index {
        deliver(state, session, &mut queue, index, false).await?;
    }
    Ok(())
}

pub(crate) async fn update_item(
    state: &AppState,
    params: QueueItemParams,
    action: &str,
) -> Result<ConversationQueue, RpcError> {
    let session = get_session(state, &params.session_id).await?;
    let mut queue = load(state, &session.id).await?;
    let index = queue.entries.iter().position(|entry| entry.id == params.id)
        .ok_or_else(|| not_found("排队消息不存在"))?;
    if queue.sending_id.as_deref() == Some(params.id.as_str()) {
        return Err(conflict("这条消息正在发送"));
    }
    match action {
        "session.queueRemove" => {
            let entry = queue.entries.remove(index);
            save(state, &session.id, &queue).await?;
            attachments::remove_turn(&entry.attachments).await;
        }
        "session.queueEdit" => {
            let entry = &mut queue.entries[index];
            let text = params.text.unwrap_or_default().trim().to_owned();
            if text.is_empty() && entry.attachments.is_empty() {
                return Err(invalid_params("请输入消息或添加附件"));
            }
            entry.text = text;
            save(state, &session.id, &queue).await?;
        }
        _ => {
            if queue.sending_id.is_some() || session.pending_approval.is_some() {
                return Err(conflict("当前会话暂时无法发送排队消息"));
            }
            let steer = session.status == SessionStatus::Running
                && ((session.runtime == RuntimeKind::Codex && session.turn_id.is_some())
                    || matches!(session.runtime, RuntimeKind::Antigravity | RuntimeKind::Dsh));
            if busy(&session) && !steer {
                return Err(conflict("等当前回合结束后可以发送"));
            }
            deliver(state, &session, &mut queue, index, steer).await?;
        }
    }
    Ok(queue.summary())
}

pub(crate) async fn resume(state: &AppState, session_id: &str) -> Result<ConversationQueue, RpcError> {
    let session = get_session(state, session_id).await?;
    let mut queue = load(state, session_id).await?;
    if queue.paused && !queue.entries.is_empty() {
        queue.error = None;
        queue.paused = false;
        save(state, session_id, &queue).await?;
        if !busy(&session) && queue.sending_id.is_none() {
            deliver(state, &session, &mut queue, 0, false).await?;
        }
    }
    Ok(queue.summary())
}

pub(crate) async fn pause(state: &AppState, session_id: &str) -> Result<(), RpcError> {
    let mut queue = load(state, session_id).await?;
    if !queue.entries.is_empty() && !queue.paused {
        queue.paused = true;
        save(state, session_id, &queue).await?;
    }
    Ok(())
}

pub(crate) async fn ensure_no_delivery(state: &AppState, session_id: &str) -> Result<(), RpcError> {
    if load(state, session_id).await?.sending_id.is_some() {
        return Err(conflict("正在发送排队消息"));
    }
    Ok(())
}

async fn deliver(
    state: &AppState,
    session: &Session,
    queue: &mut Queue,
    index: usize,
    steer: bool,
) -> Result<(), RpcError> {
    if !steer {
        if let Some(reason) = crate::rpc::session_dependency_block(state, session).await? {
            return pause_with_error(state, &session.id, queue, reason).await;
        }
    }
    let entry = queue.entries[index].clone();
    queue.sending_id = Some(entry.id.clone());
    queue.error = None;
    save(state, &session.id, queue).await?;

    let sent = if steer {
        let state = state.clone();
        let session = session.clone();
        // The provider may need time to acknowledge this without blocking
        // the event pump, other conversations, or the permissions dialog.
        tokio::spawn(async move {
            if let Err(error) = state.runtime_manager.steer(
                &session.id, session.turn_id.unwrap_or_default(), entry.text, entry.attachments, Some(entry.id.clone()),
            ).await {
                let _update = state.session_updates.lock().await;
                if let Ok(mut queue) = load(&state, &session.id).await {
                    if queue.sending_id.as_deref() == Some(entry.id.as_str()) {
                        let _ = pause_with_error(&state, &session.id, &mut queue, error.to_string()).await;
                    }
                }
            }
        });
        Ok(())
    } else {
        async {
            ensure_runtime_started_with_resume(state, session, entry.require_original).await?;
            let (_, reviewer) = tokio::join!(
                Box::pin(crate::conversation_checkpoints::begin(state, session)),
                async {
                    state
                        .store
                        .session_approval_reviewer(session)
                        .await
                        .map_err(internal)
                }
            );
            let reviewer = reviewer?;
            let result = state.runtime_manager.send(
                &session.id,
                entry.text,
                entry.attachments,
                entry.codex_options.or_else(|| {
                    (session.runtime == RuntimeKind::Codex)
                        .then(|| session.codex_options.clone())
                        .flatten()
                }),
                Some(entry.id),
                reviewer,
            ).await.map_err(internal);
            if result.is_err() { crate::conversation_checkpoints::discard(&session.id); }
            result
        }.await
    };
    if let Err(error) = sent {
        pause_with_error(state, &session.id, queue, error.message).await?;
    }
    Ok(())
}

async fn pause_with_error(state: &AppState, id: &str, queue: &mut Queue, error: String) -> Result<(), RpcError> {
    queue.paused = true;
    queue.sending_id = None;
    queue.error = Some(error);
    save(state, id, queue).await
}

fn accepted_id(event: &SessionEvent) -> Option<&str> {
    if event.kind == SessionEventKind::UserMessage {
        event.data.as_ref()?.get("queueId")?.as_str()
    } else {
        None
    }
}

pub(crate) async fn after_event(
    state: &AppState,
    session: &Session,
    event: &SessionEvent,
    current_turn: bool,
) -> Result<(), RpcError> {
    let accepted = accepted_id(event);
    let status = event.status.as_deref();
    let finished = event.kind == SessionEventKind::TurnCompleted && current_turn;
    let superseded = event
        .data
        .as_ref()
        .and_then(|data| data.get("superseded"))
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false);
    let ready = event.kind == SessionEventKind::Status && status == Some("waiting_input");
    let failed = event.kind == SessionEventKind::Error
        || event.kind == SessionEventKind::Status && matches!(status, Some("interrupted" | "failed"))
        || (finished && !superseded && !matches!(status, Some("completed" | "end_turn")));
    if accepted.is_none() && !ready && !failed {
        return Ok(());
    }
    let mut queue = load(state, &session.id).await?;
    if queue.entries.is_empty() {
        return Ok(());
    }
    if let Some(id) = accepted {
        queue.complete(id);
        save(state, &session.id, &queue).await?;
    } else if failed {
        pause_with_error(state, &session.id, &mut queue, event.text.clone().unwrap_or_default()).await?;
    } else if !queue.paused && queue.sending_id.is_none() && !busy(session) {
        deliver(state, session, &mut queue, 0, false).await?;
    }
    Ok(())
}

/// Recover delivery state after the old runtime can no longer acknowledge it.
pub(crate) async fn pause_stopped(state: &AppState, session_id: &str) -> anyhow::Result<()> {
    let Some(mut queue) = state.store.conversation_queue::<Queue>(session_id).await? else {
        return Ok(());
    };
    if let Some(id) = queue.sending_id.take() {
        let events = state.store.list_events(session_id, None).await?;
        if events.iter().any(|event| accepted_id(event) == Some(id.as_str())) {
            queue.complete(&id);
        } else {
            queue.error = Some("上次发送未收到确认，请检查对话后恢复队列。".into());
        }
    }
    queue.paused = true;
    save(state, session_id, &queue).await.map_err(|error| anyhow::anyhow!(error.message))
}

pub(crate) async fn recover(state: &AppState) -> anyhow::Result<()> {
    for session in state.store.list_sessions().await? {
        pause_stopped(state, &session.id).await?;
    }
    Ok(())
}
