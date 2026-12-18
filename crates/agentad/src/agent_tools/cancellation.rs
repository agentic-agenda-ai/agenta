use super::*;
use agenta_core::{
    delegation::{self, Cancellation, Cancelled},
    session_decider::SessionEffect,
    session_outbox::Admission,
    Store,
};
use agenta_runtime::manager::RuntimeAttachment;

pub(super) fn validate(
    parent: &Todo,
    group: &Group,
    sessions: &[Session],
    id: &str,
    reason: &str,
    taken_over: bool,
) -> Result<Cancellation, RpcError> {
    let reason = reason.trim();
    if !(1..=500).contains(&reason.chars().count()) {
        return Err(invalid_params("请填写 1 至 500 字的取消原因"));
    }
    let work = sessions
        .iter()
        .find(|s| s.id == id)
        .and_then(|s| s.assignment.as_ref())
        .ok_or_else(|| conflict("请指定当前 Todo 的成员分工。历史子 Todo 请在原任务中处理"))?;
    if !work.is_open() || work.source_agent_id != group.lead_agent_id {
        return Err(conflict("分工已结案或组长授权已变更"));
    }
    Ok(Cancellation {
        session_id: id.into(),
        todo_id: parent.id.clone(),
        lead_agent_id: group.lead_agent_id.clone(),
        reason: reason.into(),
        taken_over,
    })
}

pub(crate) async fn cancel_delegation(
    state: &AppState,
    params: agenta_protocol::CancelDelegationParams,
) -> Result<Delegation, RpcError> {
    let scope = handoff_scope(state, &params.session_id).await?;
    let group = require_lead(state, &scope).await?;
    let parent = require_todo(&scope)?;
    let sessions = delegation::assignments(&state.store, parent)
        .await
        .map_err(internal)?;
    let spec = validate(
        parent,
        &group,
        &sessions,
        &params.assignment_id,
        &params.reason,
        params.taken_over,
    )?;
    let mut tx = state
        .store
        .pool()
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(internal)?;
    let closed = close_on(&mut tx, &spec, None).await.map_err(internal)?;
    tx.commit().await.map_err(internal)?;
    finish(state, closed).await;
    delegation_summary(state, parent, &spec.session_id).await
}

pub(crate) async fn replace(
    state: &AppState,
    spec: &Cancellation,
    session: &mut Session,
    effect: &SessionEffect,
) -> anyhow::Result<Admission> {
    let mut tx = state.store.pool().begin_with("BEGIN IMMEDIATE").await?;
    let closed = close_on(&mut tx, spec, Some(&session.id)).await?;
    let admission = Store::commit_turn_on(&mut tx, session, effect, None, false, None).await?;
    anyhow::ensure!(matches!(admission, Admission::Committed(..)), "改派失败");
    tx.commit().await?;
    finish(state, closed).await;
    Ok(admission)
}

struct Closure {
    cancelled: Cancelled,
    staged: Vec<RuntimeAttachment>,
}

async fn close_on(
    conn: &mut sqlx::SqliteConnection,
    spec: &Cancellation,
    replacement: Option<&str>,
) -> anyhow::Result<Closure> {
    let staged = crate::conversation_queue::staged_on(conn, &spec.session_id).await?;
    let cancelled = delegation::cancel_on(conn, spec, replacement, Utc::now()).await?;
    Ok(Closure { cancelled, staged })
}

// Do not retire a process or unlink staged files until rollback is impossible.
// session_updates still excludes event dispatch and reuse of this session ID.
async fn finish(state: &AppState, closed: Closure) {
    let Cancelled {
        session,
        actions,
        routines,
        events,
        todo,
    } = closed.cancelled;
    let id = session.id.clone();
    if let Err(error) = state.runtime_manager.stop_for_history(&id).await {
        tracing::warn!(%error, "failed to retire cancelled member");
    }
    crate::conversation_checkpoints::discard(&id);
    let root = state.home.join("attachments").join(&id);
    for file in closed.staged {
        if file.path.parent().and_then(|p| p.parent()) == Some(root.as_path()) {
            crate::attachments::remove_turn(&[file]).await;
        }
    }
    for event in events {
        state.broadcast(ServerEvent::SessionEvent { event });
    }
    for action in actions {
        state.broadcast(ServerEvent::PendingActionUpserted { action });
    }
    for id in routines {
        state.broadcast(ServerEvent::RoutineRemoved { id });
    }
    if let Some(todo) = todo {
        state.broadcast(ServerEvent::TodoUpserted { todo });
    }
    state.broadcast(ServerEvent::ConversationQueueChanged { session_id: id });
    state.broadcast(ServerEvent::SessionUpserted { session });
}
