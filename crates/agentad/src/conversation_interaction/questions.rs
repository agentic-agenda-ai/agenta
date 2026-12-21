//! Native questions are projected from the session log, not an adapter's
//! process-local RPC table. The projection is shared by the UI, Todo and sends.
use super::{open_session, rpc_error};
use crate::{conversation_queue, state::AppState};
use agenta_core::Store;
use agenta_protocol::{
    QuestionDelivery, RpcError, SendMessageParams, Session, SessionEvent, SessionEventKind as Kind,
    SessionStatus,
};
use agenta_runtime::manager::SteerError;
use serde_json::{json, Value};
use std::collections::BTreeMap;

pub(crate) struct Question {
    pub event: SessionEvent,
    pub id: String,
    pub delivery: QuestionDelivery,
    pub blocking: bool,
}

impl Question {
    fn parse(event: &SessionEvent) -> Option<Self> {
        let data = event.data.as_ref()?;
        let id = data["requestId"].as_str()?.trim();
        if id.is_empty() {
            return None;
        }
        let delivery = match data.get("delivery") {
            None | Some(Value::Null) => QuestionDelivery::Rpc,
            Some(value) => serde_json::from_value(value.clone()).ok()?,
        };
        Some(Self {
            event: event.clone(),
            id: id.into(),
            delivery,
            blocking: data["blocking"].as_bool().unwrap_or(true),
        })
    }

    fn data(&self) -> &Value {
        self.event.data.as_ref().expect("parsed question")
    }

    pub fn asynchronous(&self) -> bool {
        !self.blocking && self.delivery == QuestionDelivery::SteerOrMessage
    }

    pub fn text_only(&self) -> bool {
        self.blocking
            && self.data()["textOnly"]
                .as_bool()
                .unwrap_or(self.delivery == QuestionDelivery::Prompt)
    }

    fn dismissible(&self) -> bool {
        self.asynchronous() && self.data()["allowDismiss"].as_bool().unwrap_or(true)
    }

    fn prompts(&self) -> Vec<(String, String)> {
        self.data()["questions"]
            .as_array()
            .into_iter()
            .flatten()
            .enumerate()
            .filter_map(|(i, item)| {
                let title = item["question"].as_str()?.trim();
                let id = item["id"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .unwrap_or_else(|| format!("q{}", i + 1));
                (!title.is_empty()).then(|| (id, title.to_owned()))
            })
            .collect()
    }
}

pub(crate) fn refresh_sidebar(session: &mut Session, event: &SessionEvent) {
    match event.kind {
        Kind::QuestionRequested => {
            if let Some(q) = Question::parse(event).filter(Question::asynchronous) {
                let ids = session
                    .pending_async_question_ids
                    .get_or_insert_with(Vec::new);
                if !ids.contains(&q.id) {
                    ids.push(q.id);
                }
            }
        }
        Kind::QuestionResolved => {
            if let (Some(ids), Some(data)) = (&mut session.pending_async_question_ids, &event.data)
            {
                ids.retain(|id| data["requestId"].as_str() != Some(id.as_str()));
                if ids.is_empty() {
                    session.pending_async_question_ids = None;
                }
            }
        }
        _ => {}
    }
}

fn project(events: &[SessionEvent]) -> Vec<Question> {
    let mut open: Vec<Question> = Vec::new();
    let mut resolved = std::collections::HashSet::new();
    for event in crate::conversation_history::visible_events(events) {
        let data = event.data.as_ref().unwrap_or(&Value::Null);
        match event.kind {
            Kind::QuestionRequested => {
                if let Some(q) = Question::parse(event) {
                    if q.delivery != QuestionDelivery::Rpc && resolved.contains(&q.id) {
                        continue;
                    }
                    if !open.iter().any(|old| old.id == q.id) {
                        open.push(q);
                    }
                }
            }
            Kind::QuestionResolved => {
                if let Some(id) = data["requestId"].as_str() {
                    resolved.insert(id.to_owned());
                    open.retain(|q| q.id != id);
                }
            }
            Kind::TurnStarted | Kind::TurnCompleted => {
                let turn = data["turn"]["id"]
                    .as_str()
                    .or_else(|| data["turnId"].as_str());
                open.retain(|q| {
                    let same_turn = turn.zip(q.data()["turnId"].as_str()).map(|(a, b)| a == b);
                    if event.kind == Kind::TurnStarted {
                        return q.delivery != QuestionDelivery::Rpc || same_turn == Some(true);
                    }
                    same_turn == Some(false)
                        || q.asynchronous()
                        || (q.delivery == QuestionDelivery::Prompt
                            && data["waitingQuestion"] == true)
                });
            }
            Kind::Notice if data["interruption"] == "daemonRestart" => {
                open.retain(|q| q.delivery != QuestionDelivery::Rpc);
            }
            _ => {}
        }
    }
    open
}

async fn history(store: &Store, id: &str) -> anyhow::Result<Vec<SessionEvent>> {
    // Match the partial index exactly. Neither tool output nor streaming deltas
    // should be decoded for a question that survived many history pages.
    let rows = sqlx::query_scalar::<_, String>(
        "SELECT data FROM session_events
         WHERE session_id=? AND (json_extract(data,'$.kind') IN ('question_requested','question_resolved',
                 'turn_completed','turn_started','notice'))
            AND (json_extract(data,'$.kind') != 'notice' OR instr(data,'historyRewind')>0
                 OR instr(data,'daemonRestart')>0) ORDER BY seq"
    ).bind(id).fetch_all(store.pool()).await?;
    let events = rows
        .iter()
        .map(|raw| serde_json::from_str(raw))
        .collect::<Result<Vec<_>, _>>()?;
    Ok(events)
}

pub(crate) async fn pending(store: &Store, id: &str) -> anyhow::Result<Vec<Question>> {
    Ok(project(&history(store, id).await?))
}

// Process-local ingestion only remembers a bounded number of completed IDs.
// Native async items can be replayed by a freshly attached provider.
pub(crate) async fn is_replay(store: &Store, event: &SessionEvent) -> anyhow::Result<bool> {
    let Some(q) = Question::parse(event).filter(Question::asynchronous) else {
        return Ok(false);
    };
    let events = history(store, &event.session_id).await?;
    Ok(crate::conversation_history::visible_events(&events)
        .iter()
        .any(|past| {
            past.kind == Kind::QuestionRequested
                && past
                    .data
                    .as_ref()
                    .is_some_and(|d| d["requestId"] == q.id && d["delivery"] == "steer_or_message")
        }))
}

pub(crate) async fn find_unresolved_prompt_question(
    store: &Store,
    id: &str,
) -> anyhow::Result<Option<Question>> {
    Ok(pending(store, id)
        .await?
        .into_iter()
        .find(|q| q.delivery == QuestionDelivery::Prompt))
}

async fn lookup(state: &AppState, session_id: &str, id: &str) -> Result<Question, RpcError> {
    pending(&state.store, session_id)
        .await
        .map_err(crate::rpc::internal)?
        .into_iter()
        .find(|q| q.id == id)
        .ok_or_else(|| rpc_error(-32009, "问题已结束或不存在"))
}

async fn resolve_locked(
    state: &AppState,
    q: &Question,
    outcome: &str,
    mut data: Value,
) -> Result<(), RpcError> {
    let mut event = SessionEvent::new(&q.event.session_id, 0, Kind::QuestionResolved);
    data["requestId"] = json!(q.id);
    data["outcome"] = json!(outcome);
    data["delivery"] = json!(q.delivery);
    data["interaction"] =
        json!({"id":q.id,"durability":"durable","state":"resolved","outcome":outcome});
    event.data = Some(data);
    Box::pin(crate::events::record_locked(state, &mut event, true))
        .await
        .map_err(crate::rpc::internal)?;
    state
        .runtime_manager
        .observe_question_resolution(event)
        .await;
    Ok(())
}

pub(crate) async fn dismiss_question(
    state: &AppState,
    id: &str,
    request_id: &str,
) -> Result<(), RpcError> {
    let _update = state.session_updates.for_session(id).await;
    open_session(state, id).await?;
    let q = lookup(state, id, request_id).await?;
    if !q.dismissible() {
        return Err(rpc_error(-32009, "当前问题不允许忽略"));
    }
    resolve_locked(state, &q, "dismissed", json!({})).await
}

// Only requests visible *before* the explicit user action may be superseded.
// Generated follow-ups, queue replays and replies to a different card never enter here.
pub(crate) async fn supersede(
    state: &AppState,
    id: &str,
    before: &[Question],
) -> anyhow::Result<()> {
    if !before.iter().any(Question::asynchronous) {
        return Ok(());
    }
    let _update = state.session_updates.for_session(id).await;
    for q in pending(&state.store, id).await? {
        if q.asynchronous()
            && before
                .iter()
                .any(|prior| prior.event.seq == q.event.seq && prior.id == q.id)
        {
            resolve_locked(state, &q, "superseded_by_user_message", json!({}))
                .await
                .map_err(|error| anyhow::anyhow!(error.message))?;
        }
    }
    Ok(())
}

pub(crate) async fn answer_question(
    state: &AppState,
    session_id: &str,
    request_id: String,
    answers: BTreeMap<String, Vec<String>>,
) -> Result<(), RpcError> {
    if request_id.trim().is_empty()
        || answers.is_empty()
        || answers.iter().any(|(id, values)| {
            id.trim().is_empty()
                || values.is_empty()
                || values.iter().any(|answer| answer.trim().is_empty())
        })
    {
        return Err(rpc_error(-32602, "请为每个问题提供有效答案"));
    }
    let session = open_session(state, session_id).await?;
    let q = lookup(state, session_id, &request_id).await?;
    if q.delivery == QuestionDelivery::Rpc {
        // The provider owns the RPC response and its audit event (including
        // secret redaction). Never fall back to copying a secret into chat.
        return state
            .runtime_manager
            .answer_question(session_id, request_id, answers)
            .await
            .map_err(|error| rpc_error(-32009, error));
    }
    let prompts = q.prompts();
    let text = agenta_runtime::format_question_answers(&prompts, &answers)
        .ok_or_else(|| rpc_error(-32602, "请为每个问题提供有效答案"))?;
    let answer = if prompts.len() == 1 {
        answers[&prompts[0].0].join("、")
    } else {
        text.clone()
    };
    let question = prompts
        .iter()
        .map(|(_, prompt)| prompt.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    let metadata =
        json!({"questionAnswer":{"actionId":request_id,"question":question,"answer":answer}});
    let used = deliver(state, &session, &q, text, metadata).await?;
    let _update = state.session_updates.for_session(session_id).await;
    resolve_locked(
        state,
        &q,
        "answered",
        json!({
            "deliveryUsed":used, "answer":answer, "answers":answers
        }),
    )
    .await
}

async fn deliver(
    state: &AppState,
    session: &Session,
    q: &Question,
    text: String,
    metadata: Value,
) -> Result<&'static str, RpcError> {
    let id = &session.id;
    if q.asynchronous()
        && session.status == SessionStatus::Running
        && session.pending_approval.is_none()
        && session.runtime.capabilities().mid_turn_steer
        && state.runtime_manager.is_ready(id).await
        && !state.runtime_manager.has_pending_approval(id).await
        && !state.runtime_manager.awaits_user_input(id).await
    {
        if let Some(turn_id) = session.turn_id.as_ref().filter(|id| !id.is_empty()) {
            let mut updates = state.broadcast_tx.subscribe();
            match state
                .runtime_manager
                .steer_with_metadata(
                    id,
                    turn_id.clone(),
                    text.clone(),
                    vec![],
                    None,
                    Some(metadata.clone()),
                )
                .await
            {
                Ok(_) => return Ok("steer"),
                Err(error)
                    if matches!(
                        error.downcast_ref::<SteerError>(),
                        Some(SteerError::TurnUnavailable)
                    ) =>
                {
                    // A completion can be on the event pump while SQLite still
                    // says Running. Give its projection a bounded chance to land.
                    let _ = tokio::time::timeout(std::time::Duration::from_secs(1), async {
                        while let Ok(update) = updates.recv().await {
                            if let agenta_protocol::ServerEvent::SessionUpserted { session } =
                                update
                            {
                                if session.id == *id && !conversation_queue::busy(&session) {
                                    break;
                                }
                            }
                        }
                    })
                    .await;
                }
                // Unconfirmed is not a rejection: resending could run the answer twice.
                Err(error) => return Err(rpc_error(-32009, error)),
            }
        }
    }
    if q.asynchronous() {
        // A turn can finish while the provider is deciding whether to steer.
        // Read again under the queue lock; do not hold it during native I/O.
        let _update = state.session_updates.for_session(id).await;
        let latest = open_session(state, id).await?;
        if latest.agent_id != session.agent_id
            || latest.runtime != session.runtime
            || latest.assignment.as_deref().is_some_and(|a| a.is_closed())
        {
            return Err(rpc_error(-32009, "会话已变更，请刷新后重试"));
        }
        if conversation_queue::busy(&latest) {
            conversation_queue::enqueue_answer(state, &latest, text, metadata).await?;
            return Ok("queued");
        }
    }
    let mut metadata = metadata;
    metadata["questionReceipt"] = json!(agenta_core::service::new_id());
    crate::rpc::send_session_with_metadata_unlocked(
        state,
        SendMessageParams {
            session_id: id.clone(),
            text,
            attachments: None,
        },
        Some(metadata),
    )
    .await?;
    Ok("message")
}

pub(crate) async fn validate_media(
    state: &AppState,
    id: &str,
    has_media: bool,
) -> Result<(), RpcError> {
    if has_media
        && pending(&state.store, id)
            .await
            .map_err(crate::rpc::internal)?
            .iter()
            .any(|q| q.text_only())
    {
        return Err(RpcError {
            code: -32009,
            message: "当前 Agent 正在等待你回答提问，不支持附带图片或文件；请先用纯文字回复（或点击上方选项提交），再发送图片。".to_owned(),
            data: None,
        });
    }
    Ok(())
}
