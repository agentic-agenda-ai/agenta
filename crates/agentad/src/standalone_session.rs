use crate::{
    conversation_checkpoints, conversation_history, conversation_queue,
    rpc::{conflict, internal, invalid_params, not_found},
    space_worker,
    state::AppState,
};
use agenta_core::{service, store::SessionDeletionBlocked};
use agenta_protocol::{
    Project, PromoteSessionWorkspaceParams, RenameSessionParams, RpcError, ServerEvent, Session,
    SessionStatus, TodoStatus, UpdateSessionSidebarParams,
};
use chrono::Utc;
use std::path::Path;
use tokio::fs;

async fn load(state: &AppState, id: &str) -> Result<Session, RpcError> {
    state
        .store
        .get_session(id)
        .await
        .map_err(internal)?
        .ok_or_else(|| not_found("会话不存在"))
}

fn ensure_not_shared(session: &Session) -> Result<(), RpcError> {
    if space_worker::is_shared_session(&session.id) {
        return Err(conflict("此会话属于协作空间执行任务"));
    }
    Ok(())
}

fn ensure_independent(session: &Session) -> Result<(), RpcError> {
    ensure_not_shared(session)?;
    if session.todo_id.is_some() {
        return Err(conflict("此会话已关联 Todo"));
    }
    Ok(())
}

fn turn_active(session: &Session) -> bool {
    session.turn_id.is_some()
        || session.pending_approval.is_some()
        || matches!(
            session.status,
            SessionStatus::Starting | SessionStatus::Running | SessionStatus::WaitingApproval
        )
}

// Dispatch holds session_updates for these mutations, including runtime retirement.
pub(crate) async fn update_sidebar(
    state: &AppState,
    params: UpdateSessionSidebarParams,
) -> Result<Session, RpcError> {
    use agenta_protocol::SessionSidebarAction::*;

    let mut session = load(state, &params.session_id).await?;
    ensure_independent(&session)?;
    if session.status == SessionStatus::Archived {
        return Err(conflict("会话已归档"));
    }

    let mut sidebar = session.sidebar.take().unwrap_or_default();
    match params.action {
        Rename { title } => {
            let title = title.trim();
            if title.is_empty() || title.chars().count() > 120 {
                return Err(invalid_params("会话名称不能为空或超过 120 个字符"));
            }
            session.title = title.to_owned();
        }
        Pin => sidebar.pinned = true,
        Unpin => sidebar.pinned = false,
    }
    session.sidebar = sidebar.pinned.then_some(sidebar);
    save(state, session).await
}

pub(crate) async fn rename(
    state: &AppState,
    params: RenameSessionParams,
) -> Result<Session, RpcError> {
    let mut session = load(state, &params.session_id).await?;
    ensure_not_shared(&session)?;
    if session.status == SessionStatus::Archived {
        return Err(conflict("会话已归档"));
    }
    let title = params.title.trim();
    if title.is_empty() || title.chars().count() > 120 {
        return Err(invalid_params("会话名称不能为空或超过 120 个字符"));
    }
    session.title = title.to_owned();
    save(state, session).await
}

pub(crate) async fn copy(state: &AppState, id: &str) -> Result<Session, RpcError> {
    let source = load(state, id).await?;
    ensure_independent(&source)?;
    conversation_history::fork_locked(state, &source, None).await
}

pub(crate) async fn archive(
    state: &AppState,
    id: &str,
    stop_active: Option<bool>,
) -> Result<Session, RpcError> {
    let mut session = load(state, id).await?;
    match ensure_independent(&session) {
        Ok(()) => {
            if stop_active == Some(false) {
                if turn_active(&session) || state.runtime_manager.awaits_user_input(id).await {
                    return Err(conflict("会话正在运行，请确认后再归档"));
                }
                conversation_queue::ensure_no_delivery(state, id).await?;
            }
            state
                .runtime_manager
                .stop_for_history(id)
                .await
                .map_err(internal)?;
            conversation_checkpoints::discard(id);
            conversation_queue::pause_stopped(state, id)
                .await
                .map_err(internal)?;
            session.pending_approval = None;
            session.sidebar = None;
        }
        Err(_) if stop_active.is_none() => {
            let _ = state.runtime_manager.stop(id).await;
            conversation_checkpoints::discard(id);
            conversation_queue::pause_stopped(state, id)
                .await
                .map_err(internal)?;
            session.pending_approval = None;
        }
        Err(error) => return Err(error),
    }
    agenta_core::session_decider::SessionDecider::apply(&mut session,
        agenta_core::session_decider::SessionCommand::Archive).map_err(crate::rpc::internal)?;
    let session = save(state, session).await?;
    crate::agent_tools::expire_for_session(state, id, "会话已归档，待批准动作已失效").await;
    Ok(session)
}

pub(crate) async fn validate_restore(state: &AppState, session: &Session) -> Result<(), RpcError> {
    ensure_not_shared(session)?;
    if session.status != SessionStatus::Archived {
        return Err(conflict("只有已归档的会话可以恢复"));
    }
    if let Some(todo_id) = session.todo_id.as_deref() {
        if let Some(todo) = state.store.get_todo(todo_id).await.map_err(internal)? {
            if todo.status == TodoStatus::Archived {
                return Err(conflict("所属 Todo 已归档，请先恢复 Todo"));
            }
        }
    }
    if state.runtime_manager.is_running(&session.id).await {
        return Err(conflict("请先停止会话"));
    }
    Ok(())
}

pub(crate) async fn restore(state: &AppState, id: &str) -> Result<Session, RpcError> {
    let mut session = load(state, id).await?;
    validate_restore(state, &session).await?;
    conversation_history::validate_scope(&state.store, &session).await?;
    // Older archived sessions can retain in-flight state from their stopped
    // process. Keep the provider ID and pause the queue for explicit recovery.
    state
        .runtime_manager
        .stop_for_history(id)
        .await
        .map_err(internal)?;
    conversation_queue::pause_stopped(state, id)
        .await
        .map_err(internal)?;
    agenta_core::session_decider::SessionDecider::apply(&mut session,
        agenta_core::session_decider::SessionCommand::RestoreIdle).map_err(crate::rpc::internal)?;
    session.pending_approval = None;
    session.sidebar = None;
    save(state, session).await
}

pub(crate) async fn delete(state: &AppState, id: &str) -> Result<(), RpcError> {
    let session = load(state, id).await?;
    ensure_not_shared(&session)?;
    if state.runtime_manager.has_pending_approval(id).await {
        return Err(conflict("请先处理会话的待审批请求"));
    }
    if state.runtime_manager.awaits_user_input(id).await {
        return Err(conflict("请先回答会话中的问题"));
    }
    conversation_queue::ensure_no_delivery(state, id).await?;
    if !state.runtime_manager.idle_or_stopped(id).await {
        return Err(conflict("会话仍在处理消息，请稍后重试"));
    }
    state
        .store
        .delete_session_checked(id)
        .await
        .map_err(|error| {
            if let Some(reason) = error.downcast_ref::<SessionDeletionBlocked>() {
                conflict(reason)
            } else {
                internal(error)
            }
        })?;
    // The delete has committed. Even a late process cleanup error must not
    // leave connected clients showing a session that no longer exists.
    state.broadcast(ServerEvent::SessionRemoved { id: id.to_owned() });
    state
        .runtime_manager
        .stop_for_history(id)
        .await
        .map_err(internal)?;
    conversation_checkpoints::discard(id);
    Ok(())
}

pub(crate) async fn promote_project(
    state: &AppState,
    params: PromoteSessionWorkspaceParams,
) -> Result<Project, RpcError> {
    let name = params.name.trim();
    if name.is_empty() {
        return Err(invalid_params("项目名称不能为空"));
    }
    let session = load(state, &params.session_id).await?;
    ensure_independent(&session)?;
    if session.status == SessionStatus::Archived {
        return Err(conflict("会话已归档"));
    }
    let workspace = conversation_history::validate_scope(&state.store, &session).await?;
    let scratch = match workspace {
        Some(workspace) => {
            if !fs::metadata(&workspace.path)
                .await
                .is_ok_and(|entry| entry.is_dir())
            {
                return Err(conflict("会话的执行目录不可用"));
            }
            None
        }
        None => {
            let path = managed_scratch_path(state, &session).await?;
            let candidate = service::workspace_for_scratch(path.clone(), name.to_owned()).await;
            if managed_scratch_path(state, &session).await? != path {
                return Err(conflict("临时工作目录已变更"));
            }
            Some(candidate)
        }
    };
    let project = state
        .store
        .promote_session_project(&session, scratch.as_ref(), name.to_owned())
        .await
        .map_err(conflict)?;
    broadcast_snapshot(state).await;
    Ok(project)
}

async fn save(state: &AppState, mut session: Session) -> Result<Session, RpcError> {
    if session.last_turn_at.is_none() {
        // Metadata mutations advance updated_at, so prefer the last recorded
        // event when backfilling old sessions whose last_turn_at is missing.
        session.last_turn_at = Some(session.last_event_at.unwrap_or(session.updated_at));
    }
    session.updated_at = Utc::now();
    state.store.save_session(&session).await.map_err(internal)?;
    state.broadcast(ServerEvent::SessionUpserted {
        session: session.clone(),
    });
    Ok(session)
}

async fn broadcast_snapshot(state: &AppState) {
    match state.bootstrap().await {
        Ok(bootstrap) => state.broadcast(ServerEvent::Bootstrap { bootstrap }),
        Err(error) => tracing::warn!(%error, "could not publish session lifecycle snapshot"),
    }
}

pub(crate) async fn managed_scratch_path(
    state: &AppState,
    session: &Session,
) -> Result<String, RpcError> {
    let invalid = || invalid_params("会话的当前目录不是 Agenta 管理的临时工作区");
    let cwd = Path::new(session.worktree_path.as_deref().ok_or_else(invalid)?);
    if session.branch.is_some()
        || !Path::new(&session.id)
            .file_name()
            .is_some_and(|id| id == session.id.as_str())
    {
        return Err(invalid());
    }
    let home = fs::canonicalize(&state.home).await.map_err(internal)?;
    // Linking a standalone chat to a Todo keeps its original scratch path.
    let relative = [
        state.home.join("scratch"),
        state.worktrees.root().join("scratch"),
    ]
    .into_iter()
    .find_map(|root| {
        let expected = root.join(&session.id);
        let relative = expected.strip_prefix(&state.home).ok()?;
        (cwd == expected || cwd == home.join(relative)).then(|| relative.to_owned())
    })
    .ok_or_else(invalid)?;

    let mut path = home;
    for component in relative.components() {
        path.push(component);
        let metadata = fs::symlink_metadata(&path).await.map_err(|_| invalid())?;
        if !metadata.is_dir() {
            return Err(invalid());
        }
    }
    let canonical = fs::canonicalize(&path).await.map_err(|_| invalid())?;
    if canonical != path {
        return Err(invalid());
    }
    canonical
        .into_os_string()
        .into_string()
        .map_err(|_| invalid())
}
