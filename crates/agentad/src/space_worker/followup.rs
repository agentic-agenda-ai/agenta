use super::*;
use agenta_protocol::{ApprovalReviewer, Session};

#[derive(Serialize, Deserialize)]
pub(super) struct Published {
    session_id: String,
    todo_id: String,
    scope: Option<Scope>,
    project_id: Option<String>,
    grant_id: Option<String>,
}

pub(super) fn remember_published(
    published: &mut HashMap<String, Published>,
    scope: &Option<Scope>,
    project_id: &Option<String>,
    grant_id: &str,
    run: &Assignment,
) {
    if let (Some(session_id), Some(todo_id)) = (&run.view.session_id, &run.todo_id) {
        // Both the receipt and the native session stay on the authorized Worker.
        published.retain(|_, previous| previous.todo_id != *todo_id);
        published.insert(
            run.view.run_id.clone(),
            Published {
                session_id: session_id.clone(),
                todo_id: todo_id.clone(),
                scope: scope.clone(),
                project_id: project_id.clone(),
                grant_id: Some(grant_id.into()),
            },
        );
    }
}

pub(super) async fn original_session(
    state: &AppState,
    peer: &Connection,
    start_fresh: bool,
) -> Result<Option<(Session, i64)>, RpcError> {
    let run = peer.active().expect("pending run");
    let Some(prior) = run.resume_run_id.as_deref().filter(|_| !start_fresh) else {
        return Ok(None);
    };
    let unavailable =
        || rpc::conflict("此设备的原会话无法安全续跑。请检查原会话或明确选择新开会话");
    let receipt = peer
        .published
        .get(prior)
        .filter(|receipt| {
            run.view.followup_note.is_some()
                && run.todo_id.as_ref() == Some(&receipt.todo_id)
                && receipt.scope == peer.scope
                && receipt.project_id == peer.project_id
                && receipt.grant_id.as_deref() == Some(peer.remote_agent_id.as_str())
                && is_shared_session(&receipt.session_id)
        })
        .ok_or_else(unavailable)?;
    let session = state
        .store
        .get_session(&receipt.session_id)
        .await
        .map_err(rpc::internal)?
        .filter(|session| {
            session.agent_id == peer.agent_id
                && session.runtime == peer.runtime
                && session.todo_id.is_none()
                && session.group_id.is_none()
                && session.workspace_id.as_ref() == peer.scope.as_ref().map(|scope| &scope.id)
                && matches!(
                    session.status,
                    SessionStatus::Completed
                        | SessionStatus::WaitingInput
                        | SessionStatus::Interrupted
                )
                && session.pending_approval.is_none()
                && (!session.runtime.capabilities().requires_native_session_id || session.native_session_id.is_some())
        })
        .ok_or_else(unavailable)?;
    let cwd = session
        .worktree_path
        .clone()
        .map(PathBuf::from)
        .unwrap_or_else(|| state.home.join("scratch").join(&session.id));
    if !cwd.is_dir() {
        return Err(unavailable());
    }
    let queue = {
        let mut conn = state.store.pool().acquire().await.map_err(rpc::internal)?;
        crate::conversation_queue::summary_on(&mut conn, &session.id)
            .await
            .map_err(rpc::internal)?
    };
    if queue.sending_id.is_some() || !queue.messages.is_empty() {
        return Err(rpc::conflict("原会话还有待发送的消息，请先处理原会话"));
    }
    let events = state
        .store
        .list_events(&session.id, None)
        .await
        .map_err(rpc::internal)?;
    let after_seq = events.last().map_or(0, |event| event.seq);
    Ok(Some((session, after_seq)))
}

pub(super) fn message_key(run: &Assignment) -> String {
    format!("space-followup:{}", run.view.run_id)
}

pub(super) async fn continue_session(
    state: &AppState,
    session: &Session,
    prompt: String,
    key: String,
) -> Result<(), RpcError> {
    rpc::ensure_runtime_started_with_resume(state, session, true).await?;
    state
        .runtime_manager
        .send(
            &session.id,
            prompt,
            Vec::new(),
            session.codex_options.clone(),
            Some(key),
            ApprovalReviewer::User,
        )
        .await
        .map_err(rpc::internal)
}

pub(super) async fn observe_continuation(
    state: &AppState,
    run: &mut Assignment,
    session: &Session,
    events: &[SessionEvent],
) -> Result<()> {
    let key = message_key(run);
    let marker = events.iter().position(|event| {
        event.kind == SessionEventKind::UserMessage
            && event
                .data
                .as_ref()
                .and_then(|data| data["queueId"].as_str())
                == Some(key.as_str())
    });
    if let Some(marker) = marker {
        let events = &events[marker + 1..];
        let mut turns = events.split(|event| event.kind == SessionEventKind::UserMessage);
        let events = turns.next().unwrap_or_default();
        if let Some(start) = events
            .iter()
            .position(|event| event.kind == SessionEventKind::TurnStarted)
        {
            let turn_id = events[start]
                .data
                .as_ref()
                .and_then(|data| data.pointer("/turn/id"));
            let result = events[start + 1..]
                .iter()
                .take_while(|event| event.kind != SessionEventKind::TurnStarted)
                .position(|event| {
                    event.kind == SessionEventKind::TurnCompleted
                        && turn_id
                            == event
                                .data
                                .as_ref()
                                .and_then(|data| data.pointer("/turn/id"))
                });
            if let Some(result) = result {
                let preceding = &events[start + 1..start + 1 + result];
                if matches!(
                    events[start + 1 + result].status.as_deref(),
                    Some("completed" | "end_turn")
                ) && !matches!(
                    session.status,
                    SessionStatus::Failed | SessionStatus::Archived
                ) {
                    run.view.status = RunStatus::Ready;
                    run.view.summary = preceding
                        .iter()
                        .rev()
                        .find(|event| event.kind == SessionEventKind::AssistantMessage)
                        .and_then(|event| event.text.as_ref())
                        .map(|text| text.chars().take(MAX_RESULT).collect());
                } else {
                    run.reject("跟进回合未正常完成，请检查原会话");
                }
                return Ok(());
            }
        }
    }
    if matches!(
        session.status,
        SessionStatus::Failed | SessionStatus::Archived
    ) || !state.runtime_manager.is_running(&session.id).await
        || events
            .iter()
            .any(|event| event.kind == SessionEventKind::Error)
    {
        run.reject("未确认本轮跟进完成，请检查原会话");
    }
    Ok(())
}
