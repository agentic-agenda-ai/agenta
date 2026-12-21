use crate::{
    attachments,
    rpc::{conflict, ensure_runtime_started_with_resume, internal, invalid_params, message_uploads, not_found},
    state::AppState,
};
use agenta_core::Store;
use agenta_protocol::{
    CodexTurnOptions, ConversationQueue, QueuedAttachment, QueuedConversationMessage, RpcError,
    SendMessageParams, ServerEvent, Session, SessionEvent, SessionEventKind, SessionStatus,
    UploadAttachment,
};
use agenta_runtime::manager::{RuntimeAttachment, SteerError};
use serde::{Deserialize, Serialize};

#[derive(Clone, Deserialize, Serialize)]
struct QueueEntry {
    id: String,
    text: String,
    attachments: Vec<RuntimeAttachment>,
    codex_options: Option<CodexTurnOptions>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    codex_owner: Option<(String, Option<String>)>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    require_original: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    event_data: Option<serde_json::Value>,
}

#[derive(Default, Deserialize, Serialize)]
struct Queue {
    entries: Vec<QueueEntry>,
    paused: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    paused_by_restart: bool,
    // An unclassified (legacy) pause must not override a possible manual stop.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    paused_by_failure: bool,
    sending_id: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    steering: bool,
    error: Option<String>,
}

impl Queue {
    fn summary(&self) -> ConversationQueue {
        ConversationQueue {
            messages: self.entries.iter().map(|entry| QueuedConversationMessage {
                id: entry.id.clone(),
                text: entry.text.clone(),
                attachment_names: entry.attachments.iter().map(|file| file.name.clone()).collect(),
                attachments: entry.attachments.iter().enumerate().map(|(index, file)| QueuedAttachment {
                    index,
                    name: file.name.clone(),
                    mime_type: file.mime_type.clone(),
                    storage_key: file
                        .path
                        .parent()
                        .and_then(|parent| parent.file_name())
                        .and_then(|name| name.to_str())
                        .map(str::to_owned),
                }).collect(),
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
            self.steering = false;
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct QueueItemParams {
    pub session_id: String,
    id: String,
    text: Option<String>,
    keep_attachment_indices: Option<Vec<usize>>,
    add_attachments: Option<Vec<UploadAttachment>>,
    // Omitted by older clients. An explicit null targets an idle Codex session.
    #[serde(default, deserialize_with = "deserialize_turn_target")]
    expected_turn_id: Option<Option<String>>,
}

fn deserialize_turn_target<'de, D: serde::Deserializer<'de>>(
    value: D,
) -> Result<Option<Option<String>>, D::Error> {
    Option::deserialize(value).map(Some)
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

pub(crate) async fn staged_on(
    conn: &mut sqlx::SqliteConnection,
    id: &str,
) -> anyhow::Result<Vec<RuntimeAttachment>> {
    let queue = Store::conversation_queue_on::<Queue>(conn, id)
        .await?
        .unwrap_or_default();
    Ok(queue
        .entries
        .into_iter()
        .flat_map(|entry| entry.attachments)
        .collect())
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

pub(crate) async fn attachment(
    state: &AppState,
    session_id: &str,
    id: &str,
    index: usize,
) -> Result<UploadAttachment, RpcError> {
    let _session = get_session(state, session_id).await?;
    let queue = load(state, session_id).await?;
    let entry = queue
        .entries
        .iter()
        .find(|entry| entry.id == id)
        .ok_or_else(|| not_found("排队消息不存在"))?;
    let file = entry
        .attachments
        .get(index)
        .ok_or_else(|| not_found("附件不存在"))?;
    attachments::read_staged_file(&state.home, session_id, file)
        .await
        .map_err(not_found)
}

pub(crate) async fn enqueue(state: &AppState, params: SendMessageParams) -> Result<ConversationQueue, RpcError> {
    enqueue_member(state, false, params).await
}

pub(crate) async fn enqueue_member(
    state: &AppState,
    retry: bool,
    params: SendMessageParams,
) -> Result<ConversationQueue, RpcError> {
    let session = get_session(state, &params.session_id).await?;
    if session
        .assignment
        .as_deref()
        .is_some_and(|work| work.is_closed())
    {
        return Err(conflict("这份分工已结案，会话只读"));
    }
    let mut queue = load(state, &session.id).await?;
    if retry {
        use agenta_core::{
            actions,
            service::{can_deliver_followup, FollowupDeliveryKind},
        };
        let runtime = &state.runtime_manager;
        can_deliver_followup(&session, &session.runtime.capabilities(), FollowupDeliveryKind::LeadRetry,
            runtime.is_running(&session.id).await)
            .map_err(|reason| conflict(format!("{reason}。可用 cancel_delegation 取消或 delegate(replaces_assignment_id=...) 改派")))?;
        if queue.sending_id.is_some() || (queue.paused && !queue.paused_by_failure) || queue.paused_by_restart {
            return Err(conflict("成员队列已暂停或正在发送，请先由用户检查"));
        }
        let todo = session
            .todo_id
            .as_deref()
            .ok_or_else(|| conflict("分工缺少 Todo"))?;
        if runtime.awaits_user_input(&session.id).await
            || runtime.has_pending_approval(&session.id).await
            || actions::pending_for_todo(&state.store, todo)
                .await
                .map_err(internal)?
                .iter()
                .any(|a| a.session_id == session.id)
            || crate::conversation_interaction::find_unresolved_prompt_question(
                &state.store,
                &session.id,
            )
            .await
            .map_err(internal)?
            .is_some()
        {
            return Err(conflict("成员正在等待审批或回答，请先处理"));
        }
        queue.paused_by_failure = false;
        queue.paused = false;
        queue.error = None;
        if let Some(first) = queue.entries.first_mut() {
            first.require_original = true;
        }
    }
    if queue.entries.len() >= 64 {
        return Err(conflict("消息队列已满"));
    }
    let uploads = message_uploads(&params.text, params.attachments)?;
    crate::conversation_interaction::questions::validate_media(state, &session.id, !uploads.is_empty()).await?;
    let staged = attachments::stage(&state.home, &session.id, uploads)
        .await
        .map_err(internal)?;
    if let Err(error) = append_message(
        state,
        &session,
        &mut queue,
        params.text,
        &staged,
        retry,
        retry,
        None,
    )
    .await
    {
        attachments::remove_turn(&staged).await;
        return Err(error);
    }
    if !queue.paused && !busy(&session) && queue.sending_id.is_none() {
        deliver_prompt(state, &session, &mut queue, 0).await?;
    }
    Ok(queue.summary())
}

pub(crate) async fn enqueue_rejected_steer(
    state: &AppState,
    target: &Session,
    text: String,
    staged: &[RuntimeAttachment],
) -> Result<ConversationQueue, RpcError> {
    let _update = state.session_updates.for_session(&target.id).await;
    let session = get_session(state, &target.id).await?;
    if !session.runtime.capabilities().native_turn_options() || target.native_session_id.as_ref().is_some_and(|id| {
        session.native_session_id.as_ref() != Some(id)
    }) {
        return Err(conflict("Codex 原会话已变更，请检查对话后再发送。"));
    }
    let mut queue = load(state, &session.id).await?;
    if queue.entries.len() >= 64 {
        return Err(conflict("消息队列已满"));
    }
    let require_original = session.native_session_id.is_some();
    append_message(
        state,
        &session,
        &mut queue,
        text,
        staged,
        require_original,
        false,
        None,
    )
    .await?;
    // The queue owns the staged files after the write, even if starting delivery fails.
    if let Err(error) = advance_after_steer(state, &session, &mut queue).await {
        tracing::warn!(error = %error.message, session_id = %session.id, "could not start queued follow-up");
    }
    Ok(queue.summary())
}

/// Called while holding session_updates. Once saved, only the queue owns
/// delivery; an immediate launch error must not invite a duplicate reply.
pub(crate) async fn enqueue_answer(
    state: &AppState,
    session: &Session,
    text: String,
    data: serde_json::Value,
) -> Result<(), RpcError> {
    let mut queue = load(state, &session.id).await?;
    if queue.entries.len() >= 64 {
        return Err(conflict("消息队列已满"));
    }
    append_message(state, session, &mut queue, text, &[], session.native_session_id.is_some(), false, Some(data)).await?;
    if let Err(error) = advance_after_steer(state, session, &mut queue).await {
        tracing::warn!(error = %error.message, session_id = %session.id, "could not start queued answer");
    }
    Ok(())
}

async fn append_message(
    state: &AppState,
    session: &Session,
    queue: &mut Queue,
    text: String,
    attachments: &[RuntimeAttachment],
    require_original: bool,
    retry: bool,
    event_data: Option<serde_json::Value>,
) -> Result<(), RpcError> {
    // A queue request can reach the daemon just after the stop was recorded.
    if !retry
        && !queue.paused
        && matches!(
            session.status,
            SessionStatus::Interrupted | SessionStatus::Failed
        )
    {
        queue.paused_by_failure = session.status == SessionStatus::Failed;
        queue.paused = true;
        queue.paused_by_restart = false;
    }
    queue.entries.push(QueueEntry {
        id: uuid::Uuid::new_v4().to_string(),
        text,
        attachments: attachments.to_vec(),
        codex_options: session.codex_options.clone(),
        codex_owner: None,
        require_original,
        event_data,
    });
    save(state, &session.id, queue).await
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
        codex_owner: None,
        require_original: true,
        event_data: None,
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
    queue.paused_by_failure = false;
    queue.paused = true;
    queue.paused_by_restart = false;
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
            let text = params.text.unwrap_or_default().trim().to_owned();
            let editing_attachments = params.keep_attachment_indices.is_some()
                || params.add_attachments.as_ref().is_some_and(|files| !files.is_empty());
            if !editing_attachments {
                let entry = &mut queue.entries[index];
                if text.is_empty() && entry.attachments.is_empty() {
                    return Err(invalid_params("请输入消息或添加附件"));
                }
                entry.text = text;
                save(state, &session.id, &queue).await?;
            } else {
                let existing = &queue.entries[index].attachments;
                let kept = match params.keep_attachment_indices {
                    Some(indices) => {
                        let mut seen = std::collections::HashSet::with_capacity(indices.len());
                        let mut selected = Vec::with_capacity(indices.len());
                        for idx in indices {
                            if !seen.insert(idx) {
                                return Err(invalid_params("保留的附件索引重复"));
                            }
                            let file = existing.get(idx).ok_or_else(|| invalid_params("附件索引无效"))?;
                            selected.push(file.clone());
                        }
                        selected
                    }
                    None => existing.clone(),
                };
                let added = attachments::decode(params.add_attachments.unwrap_or_default())
                    .map_err(invalid_params)?;
                if text.is_empty() && kept.is_empty() && added.is_empty() {
                    return Err(invalid_params("请输入消息或添加附件"));
                }
                let restaged = attachments::restage(&state.home, &session.id, &kept, added)
                    .await
                    .map_err(|error| {
                        if error.downcast_ref::<attachments::InvalidAttachment>().is_some() {
                            invalid_params(error)
                        } else {
                            internal(error)
                        }
                    })?;
                let old_attachments =
                    std::mem::replace(&mut queue.entries[index].attachments, restaged.clone());
                if let Some(answer) = queue.entries[index].event_data.as_mut()
                    .and_then(|data| data.get_mut("questionAnswer")) {
                    answer["answer"] = serde_json::json!(text);
                }
                queue.entries[index].text = text;
                if let Err(error) = save(state, &session.id, &queue).await {
                    attachments::remove_turn(&restaged).await;
                    return Err(error);
                }
                attachments::remove_turn(&old_attachments).await;
            }
        }
        _ => {
            if queue.sending_id.is_some() || session.pending_approval.is_some() {
                return Err(conflict("当前会话暂时无法发送排队消息"));
            }
            let steer = session.status == SessionStatus::Running
                && ((session.runtime.capabilities().mid_turn_steer && session.turn_id.is_some())
                    || session.runtime.capabilities().acp_options());
            if busy(&session) && !steer {
                return Err(conflict("等当前回合结束后可以发送"));
            }
            let target = if steer { session.turn_id.as_deref() } else { None };
            if session.runtime.capabilities().mid_turn_steer
                && params.expected_turn_id.is_some_and(|id| id.as_deref() != target)
            {
                return Err(conflict("当前回合已变更，消息仍在队列中。"));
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
        queue.paused_by_failure = false;
        queue.paused = false;
        queue.paused_by_restart = false;
        save(state, session_id, &queue).await?;
        if !busy(&session) && queue.sending_id.is_none() {
            deliver(state, &session, &mut queue, 0, false).await?;
        }
    }
    Ok(queue.summary())
}

pub(crate) async fn pause(state: &AppState, session_id: &str) -> Result<(), RpcError> {
    let mut queue = load(state, session_id).await?;
    if queue.entries.is_empty() {
        // As in pause_on, a follow-up can arrive after stop but before the
        // provider reports the outcome, which can still be a normal success.
        if (!queue.paused || queue.paused_by_restart) && state.store.get_session(session_id).await.map_err(internal)?
            .is_some_and(|s| matches!(s.status, SessionStatus::Running | SessionStatus::WaitingApproval))
        {
            queue.paused_by_failure = false;
            queue.paused = true;
            queue.paused_by_restart = false;
            state.store.save_conversation_queue(session_id, &queue).await.map_err(internal)?;
            state.broadcast(ServerEvent::ConversationQueueChanged { session_id: session_id.into() });
        }
        return Ok(());
    }
    if queue.sending_id.is_some() && !queue.steering
        && get_session(state, session_id).await?.status == SessionStatus::Starting
        && state.runtime_manager.interruptible_turn(session_id).await.is_none()
    {
        // Cancelling startup retires the provider without a terminal event.
        // Fence its pending command before making the item retryable.
        state.runtime_manager.stop_for_history(session_id).await.map_err(internal)?;
        return pause_stopped(state, session_id).await.map_err(internal);
    }
    if !queue.paused || queue.paused_by_restart || queue.paused_by_failure {
        queue.paused_by_failure = false;
        queue.paused = true;
        queue.paused_by_restart = false;
        save(state, session_id, &queue).await?;
    }
    Ok(())
}

pub(crate) async fn pause_for_handoff(state: &AppState, session: &Session) -> Result<(), RpcError> {
    let mut queue = load(state, &session.id).await?;
    if queue.sending_id.is_some() {
        return Err(conflict("正在发送排队消息"));
    }
    if queue.entries.is_empty() {
        return Ok(());
    }
    // Bind existing snapshots, including legacy ones, before changing the
    // target. A failed handoff must leave their original options usable.
    for entry in &mut queue.entries {
        if entry.codex_options.is_some() && entry.codex_owner.is_none() {
            entry.codex_owner = Some((session.agent_id.clone(), session.codex_account_id.clone()));
        }
    }
    queue.paused_by_failure = false;
    queue.paused = true;
    queue.paused_by_restart = false;
    save(state, &session.id, &queue).await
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
        return deliver_prompt(state, session, queue, index).await;
    }
    crate::conversation_provider::check_steer_permissions(state, session).await?;
    let entry = begin_delivery(
        state,
        session,
        queue,
        index,
        session.runtime.capabilities().mid_turn_steer,
    )
    .await?;
    let state = state.clone();
    let session = session.clone();
    // The event pump must stay available while Codex acknowledges the steer.
    tokio::spawn(async move {
        if let Err(error) = state.runtime_manager.steer_with_metadata(
            &session.id, session.turn_id.unwrap_or_default(), entry.text, entry.attachments, Some(entry.id.clone()), entry.event_data,
        ).await {
            if let Err(failure) = settle_rejected_steer(&state, &session.id, &entry.id, error).await {
                tracing::warn!(error = %failure.message, session_id = %session.id, "could not settle queued steer");
            }
        }
    });
    Ok(())
}

async fn settle_rejected_steer(state: &AppState, session_id: &str, id: &str, error: anyhow::Error) -> Result<(), RpcError> {
    let _update = state.session_updates.for_session(session_id).await;
    let mut queue = load(state, session_id).await?;
    if queue.sending_id.as_deref() != Some(id) {
        return Ok(());
    }
    if !queue.steering || queue.paused
        || !matches!(error.downcast_ref::<SteerError>(), Some(SteerError::TurnUnavailable))
    {
        return pause_with_error(state, session_id, &mut queue, error.to_string()).await;
    }

    // The steer was rejected before acceptance. Leave the item at its original FIFO position.
    queue.sending_id = None;
    queue.steering = false;
    save(state, session_id, &queue).await?;
    let session = get_session(state, session_id).await?;
    advance_after_steer(state, &session, &mut queue).await
}

async fn advance_after_steer(state: &AppState, session: &Session, queue: &mut Queue) -> Result<(), RpcError> {
    if session.status == SessionStatus::WaitingInput
        && !busy(session) && !queue.paused && queue.sending_id.is_none() && !queue.entries.is_empty()
        && state.runtime_manager.interruptible_turn(&session.id).await.is_none()
    {
        deliver_prompt(state, session, queue, 0).await?;
    }
    Ok(())
}

pub(crate) async fn finish_restart_attachment(
    state: &AppState,
    session: &Session,
    error: Option<&str>,
) -> Result<(), RpcError> {
    let mut queue = load(state, &session.id).await?;
    if queue.entries.is_empty() || queue.paused || queue.sending_id.is_some() {
        return Ok(());
    }
    if let Some(reason) = error {
        return pause_with_error(state, &session.id, &mut queue, reason.to_owned()).await;
    }
    // An explicit send during reattachment can now use the original runtime.
    deliver_prompt(state, session, &mut queue, 0).await
}

async fn begin_delivery(
    state: &AppState, session: &Session, queue: &mut Queue, index: usize, steering: bool,
) -> Result<QueueEntry, RpcError> {
    let entry = queue.entries[index].clone();
    queue.sending_id = Some(entry.id.clone());
    queue.steering = steering;
    queue.error = None;
    save(state, &session.id, queue).await?;
    Ok(entry)
}

async fn deliver_prompt(state: &AppState, session: &Session, queue: &mut Queue, index: usize) -> Result<(), RpcError> {
    if let Some(reason) = crate::rpc::session_dependency_block(state, session).await? {
        return pause_with_error(state, &session.id, queue, reason).await;
    }
    if let Err(error) = crate::conversation_interaction::questions::validate_media(
        state, &session.id, !queue.entries[index].attachments.is_empty(),
    ).await {
        return pause_with_error(state, &session.id, queue, error.message).await;
    }
    let context_notes = match Box::pin(crate::rpc::pending_context_notes(state, session)).await {
        Ok(notes) => notes,
        Err(error) => return pause_with_error(state, &session.id, queue, error.message).await,
    };
    let entry = begin_delivery(state, session, queue, index, false).await?;
    let admission = async {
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
        let reservation = state.runtime_manager.reserve_send(&session.id).await.map_err(internal)?;
        let mut starting = session.clone();
        use agenta_core::session_decider::{SessionCommand, SessionDecider};
        let effect = SessionDecider::admit(
            &mut starting,
            SessionCommand::StartOrSendTurn {
                at: chrono::Utc::now(),
                automatic: true,
            },
        )
        .map_err(internal)?;
        if let Err(error) =
            crate::session_effects::SessionEffectWorker::admit(state, &mut starting, &effect, None)
                .await
        {
            reservation.reject();
            return Err(internal(error));
        }
        state.broadcast(ServerEvent::SessionUpserted { session: starting });
        Ok((reservation, reviewer))
    }.await;
    let (reservation, reviewer) = match admission {
        Ok(admitted) => admitted,
        Err(error) => {
            crate::conversation_checkpoints::discard(&session.id);
            return pause_with_error(state, &session.id, queue, error.message).await;
        }
    };

    // The caller holds session_updates. Native resume can take tens of seconds,
    // so wait outside that lock with a reservation bound to this exact process.
    let state = state.clone();
    let session_id = session.id.clone();
    let previous = session.status;
    let options = if session.runtime.capabilities().native_turn_options() {
        let queued = entry.codex_options.filter(|_| {
            entry.codex_owner.as_ref().is_none_or(|(agent, account)| {
                agent == &session.agent_id && account == &session.codex_account_id
            })
        });
        codex_prompt_options(queued, session.codex_options.as_ref())
    } else {
        None
    };
    tokio::spawn(async move {
        if let Err(error) = state.runtime_manager.send_reserved_with_metadata(
            &session_id, &reservation, entry.text, entry.attachments, options,
            Some(entry.id.clone()), reviewer, entry.event_data, context_notes,
        ).await {
            let _update = state.session_updates.for_session(&session_id).await;
            if !reservation.was_cancelled() {
                if let Err(failure) = fail_delivery(&state, &session_id, &entry.id, previous, error.to_string()).await {
                    tracing::warn!(error = %failure.message, %session_id, "could not settle queued prompt");
                }
            }
        }
    });
    Ok(())
}

async fn fail_delivery(
    state: &AppState, session_id: &str, id: &str, previous: SessionStatus, error: String,
) -> Result<(), RpcError> {
    // The event pump may already have settled the failure. Never write back
    // the old queue or session over edits made during native setup.
    let mut queue = load(state, session_id).await?;
    if queue.sending_id.as_deref() != Some(id) {
        return Ok(());
    }
    crate::conversation_checkpoints::discard(session_id);
    pause_with_error(state, session_id, &mut queue, error).await?;
    let mut session = get_session(state, session_id).await?;
    if session.status == SessionStatus::Starting && session.pending_approval.is_none() {
        agenta_core::session_decider::SessionDecider::apply(
            &mut session,
            agenta_core::session_decider::SessionCommand::RestoreStatus(previous),
        )
        .map_err(internal)?;
        session.updated_at = chrono::Utc::now();
        state.store.save_session(&session).await.map_err(internal)?;
        state.broadcast(ServerEvent::SessionUpserted { session });
    }
    Ok(())
}

fn codex_prompt_options(
    queued: Option<CodexTurnOptions>,
    current: Option<&CodexTurnOptions>,
) -> Option<CodexTurnOptions> {
    let mut options = queued.or_else(|| current.cloned())?;
    // Queue snapshots own the prompt's model settings. Permissions are the
    // session's policy at delivery, including entries saved by older versions.
    options.permission_mode = current.and_then(|options| options.permission_mode.clone());
    options.permission_preset = current.and_then(|options| options.permission_preset);
    Some(options)
}

async fn pause_with_error(state: &AppState, id: &str, queue: &mut Queue, error: String) -> Result<(), RpcError> {
    queue.paused = true;
    queue.paused_by_restart = false;
    queue.sending_id = None;
    queue.steering = false;
    // A bare terminal status often follows the provider's detailed error.
    if !error.trim().is_empty() {
        queue.error = Some(error);
    }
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
    let ready = event.kind == SessionEventKind::Status && status == Some("waiting_input");
    let restarted_auto_resume = current_turn
        && event.kind == SessionEventKind::Notice
        && event.data.as_ref().is_some_and(|data| {
            data["autoResume"] == true && data["reason"] == "daemonRestart"
        });
    let failed = match event.kind {
        // Both Codex and ACP report transport retries as Error. A late error
        // carries a top-level turnId, unlike the nested ID on TurnCompleted.
        SessionEventKind::Error if current_turn => event.data.as_ref().is_none_or(|data| {
            let turn = session.turn_id.as_deref().zip(data["turnId"].as_str());
            data["willRetry"] != true && turn.is_none_or(|(active, observed)| active == observed)
        }),
        SessionEventKind::Status => matches!(status, Some("interrupted" | "failed")),
        SessionEventKind::TurnCompleted if current_turn => {
            !matches!(status, Some("completed" | "end_turn"))
                && !event.data.as_ref().is_some_and(|data| data["superseded"] == true)
        }
        _ => false,
    };
    if accepted.is_none() && !ready && !failed && !restarted_auto_resume {
        return Ok(());
    }
    let mut queue = load(state, &session.id).await?;
    if queue.entries.is_empty() {
        if (queue.paused || queue.paused_by_restart) && !busy(session) {
            // No follow-up arrived before the stop settled. Do not pause a future turn.
            save(state, &session.id, &queue).await?;
        }
        return Ok(());
    }
    if let Some(id) = accepted {
        let accepted_steer = queue.steering && queue.sending_id.as_deref() == Some(id);
        queue.complete(id);
        save(state, &session.id, &queue).await?;
        // WaitingInput may have arrived while this steer was still in flight.
        if accepted_steer {
            advance_after_steer(state, session, &mut queue).await?;
        }
    } else if restarted_auto_resume {
        if queue.paused
            && queue.paused_by_restart
            && queue.error.is_none()
            && queue.sending_id.is_none()
        {
            queue.paused_by_failure = false;
            queue.paused = false;
            queue.paused_by_restart = false;
            save(state, &session.id, &queue).await?;
        }
    } else if failed {
        if !queue.paused && queue.sending_id.is_none() && session.status == SessionStatus::Failed {
            queue.paused_by_failure = true;
        }
        let error = event.text.clone().unwrap_or_default();
        if queue.steering {
            // A terminal event does not settle the separate turn/steer request.
            queue.paused = true;
            queue.paused_by_restart = false;
            if !error.is_empty() {
                queue.error = Some(error);
            }
            save(state, &session.id, &queue).await?;
        } else {
            pause_with_error(state, &session.id, &mut queue, error).await?;
        }
    } else if !queue.paused
        && queue.sending_id.is_none()
        && !busy(session)
        && session.status == SessionStatus::WaitingInput
        && !state.runtime_manager.awaits_user_input(&session.id).await
    {
        deliver(state, session, &mut queue, 0, false).await?;
    }
    Ok(())
}

/// Recover delivery state after the old runtime can no longer acknowledge it.
pub(crate) async fn pause_stopped(state: &AppState, session_id: &str) -> anyhow::Result<()> {
    pause_stopped_inner(state, session_id, false).await
}

async fn pause_stopped_inner(
    state: &AppState,
    session_id: &str,
    by_restart: bool,
) -> anyhow::Result<()> {
    let Some(mut queue) = state.store.conversation_queue::<Queue>(session_id).await? else {
        return Ok(());
    };
    let was_paused_manually = queue.paused && !queue.paused_by_restart;
    if let Some(id) = queue.sending_id.take() {
        queue.steering = false;
        // The receipt is normally at the tail. Avoid loading a long transcript
        // into memory while stopping a session or recovering after a crash.
        let accepted = sqlx::query_scalar::<_, i64>(
            "SELECT seq FROM session_events WHERE session_id = ?
             AND json_extract(data, '$.kind') = 'user_message'
             AND json_extract(data, '$.data.queueId') = ?
             ORDER BY seq DESC LIMIT 1",
        )
        .bind(session_id)
        .bind(&id)
        .fetch_optional(state.store.pool())
        .await?;
        if accepted.is_some() {
            queue.complete(&id);
        } else {
            queue.error = Some("上次发送未收到确认，请检查对话后恢复队列。".into());
        }
    }
    queue.paused_by_failure = false;
    queue.paused = true;
    queue.paused_by_restart = by_restart && !was_paused_manually && queue.error.is_none();
    save(state, session_id, &queue).await.map_err(|error| anyhow::anyhow!(error.message))
}

pub(crate) async fn recover(state: &AppState) -> anyhow::Result<()> {
    for session in state.store.list_sessions().await? {
        pause_stopped_inner(state, &session.id, true).await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use agenta_protocol::CodexPermissionPreset;

    #[test]
    fn existing_codex_queue_uses_saved_permissions_and_keeps_its_model_settings() {
        let queued: QueueEntry = serde_json::from_value(serde_json::json!({
            "id": "existing",
            "text": "follow-up",
            "attachments": [],
            "codex_options": {
                "model": "queued-model",
                "reasoningEffort": "low",
                "fast": true,
                "planMode": true,
                "permissionMode": "never",
                "permissionPreset": "full-access"
            }
        })).unwrap();
        for (preset, mode) in [
            (Some(CodexPermissionPreset::ApproveForMe), "on-request"),
            (None, "on-request"),
        ] {
            let current = CodexTurnOptions {
                model: Some("new-model".into()),
                reasoning_effort: Some("high".into()),
                permission_preset: preset,
                permission_mode: Some(mode.into()),
                ..Default::default()
            };
            let next = codex_prompt_options(queued.codex_options.clone(), Some(&current)).unwrap();
            assert_eq!(next.model.as_deref(), Some("queued-model"));
            assert_eq!(next.reasoning_effort.as_deref(), Some("low"));
            assert_eq!(next.fast, Some(true));
            assert_eq!(next.plan_mode, Some(true));
            assert_eq!(next.permission_preset, preset);
            assert_eq!(next.permission_mode.as_deref(), Some(mode));
        }
        let next = codex_prompt_options(queued.codex_options, None).unwrap();
        assert_eq!(next.permission_preset, None);
        assert_eq!(next.permission_mode, None);
    }
}
