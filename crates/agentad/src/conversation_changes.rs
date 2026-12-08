use crate::{conversation_history::RestoreRequest, rpc::conflict, state::AppState};
use agenta_node::checkpoints::{ChangeDiff, ChangeSources, GitBoundary, ReviewWorkspace};
pub(crate) use agenta_node::checkpoints::{ChangeSource, CheckpointPhase, WorkspaceCheckpoint};
use agenta_node::WorktreeInfo;
use agenta_protocol::{RpcError, Session, SessionStatus};
use anyhow::{ensure, Context, Result};
use std::io::ErrorKind;
use std::path::Path;
use tokio::fs;

struct ScopedReview {
    review: ReviewWorkspace,
    owned_checkout: bool,
    configured_base: Option<String>,
}

pub(crate) async fn change_sources(
    state: &AppState,
    session_id: &str,
) -> Result<Option<ChangeSources>> {
    let session = load_session(state, session_id).await?;
    let Some(scope) = scoped_review(state, &session).await? else {
        return Ok(None);
    };
    Ok(Some(
        scope
            .review
            .sources(scope.configured_base.as_deref())
            .await?,
    ))
}

pub(crate) async fn review_changes(
    state: &AppState,
    session_id: &str,
    source: ChangeSource,
) -> Result<Option<ChangeDiff>> {
    let session = load_session(state, session_id).await?;
    let Some(scope) = scoped_review(state, &session).await? else {
        return Ok(None);
    };
    scope.review.diff(&source).await
}

/// Capture before runtime dispatch when possible. Associate the snapshot with
/// the stable turn key once the runtime emits TurnStarted.
pub(crate) async fn capture_workspace_checkpoint(
    state: &AppState,
    session: &Session,
) -> Result<Option<WorkspaceCheckpoint>> {
    let Some(scope) = scoped_review(state, session).await? else {
        return Ok(None);
    };
    Ok(Some(scope.review.capture().await?))
}

pub(crate) async fn record_turn_checkpoint(
    state: &AppState,
    session: &Session,
    turn_id: &str,
    phase: CheckpointPhase,
    checkpoint: &WorkspaceCheckpoint,
) -> Result<bool> {
    let Some(scope) = scoped_review(state, session).await? else {
        return Ok(false);
    };
    scope.review.record(turn_id, phase, checkpoint).await
}

/// Convenient for the terminal event, or for runtimes that guarantee the
/// start hook runs before writes. An end capture requires a saved start.
pub(crate) async fn capture_turn_checkpoint(
    state: &AppState,
    session: &Session,
    turn_id: &str,
    phase: CheckpointPhase,
) -> Result<bool> {
    let Some(scope) = scoped_review(state, session).await? else {
        return Ok(false);
    };
    scope.review.capture_turn(turn_id, phase).await
}

/// Called by history while holding session_updates. The original checkout
/// is left intact, including any edits made after the captured prompt.
pub(crate) async fn prepare_rewind_workspace(
    state: &AppState,
    request: &RestoreRequest,
) -> Result<WorktreeInfo, RpcError> {
    prepare_rewind(state, request).await.map_err(conflict)
}

async fn prepare_rewind(state: &AppState, request: &RestoreRequest) -> Result<WorktreeInfo> {
    let session = &request.session;
    ensure!(
        matches!(
            session.status,
            SessionStatus::WaitingInput
                | SessionStatus::Completed
                | SessionStatus::Interrupted
                | SessionStatus::Failed
        ) && session.pending_approval.is_none()
            && session.turn_id.is_none(),
        "当前回合尚未结束"
    );
    ensure!(
        request.prompt.session_id == session.id
            && request.prompt.kind == agenta_protocol::SessionEventKind::UserMessage
            && session.workspace_id.as_deref() == Some(request.workspace.id.as_str()),
        "消息与工作区检查点不匹配"
    );
    let agent = state
        .store
        .get_agent(&session.agent_id)
        .await?
        .context("Agent 不存在")?;
    ensure!(agent.permissions.can_write, "Agent 无权修改文件");
    let scope = scoped_review(state, session)
        .await?
        .context("会话工作目录不可用")?;
    ensure!(scope.owned_checkout, "只允许从 Agenta 独立 worktree 还原");
    let cwd = scope.review.cwd();
    for other in state.store.list_sessions().await? {
        if other.id != session.id {
            if let Some(path) = other.worktree_path.as_deref().map(Path::new) {
                let overlaps = |path: &Path| path.starts_with(cwd) || cwd.starts_with(path);
                ensure!(
                    !overlaps(path)
                        && !fs::canonicalize(path)
                            .await
                            .is_ok_and(|path| overlaps(&path)),
                    "此 worktree 与其他会话共享"
                );
            }
        }
    }
    scope
        .review
        .prepare_rewind_checkout(
            &state.worktrees,
            session,
            &request.workspace,
            &request.prompt.id,
            &request.destination_id,
        )
        .await?
        .context("此消息没有可恢复的工作区检查点，请保留当前文件")
}

async fn load_session(state: &AppState, session_id: &str) -> Result<Session> {
    state
        .store
        .get_session(session_id)
        .await?
        .context("会话不存在")
}

async fn scoped_review(state: &AppState, session: &Session) -> Result<Option<ScopedReview>> {
    let Some(path) = session.worktree_path.as_deref() else {
        return Ok(None);
    };
    let cwd = match fs::canonicalize(path).await {
        Ok(cwd) if cwd.is_dir() => cwd,
        Ok(_) => return Ok(None),
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    let group = match session.group_id.as_deref() {
        Some(id) => Some(state.store.get_group(id).await?.context("小组不存在")?),
        None => None,
    };
    let restricted = group
        .as_ref()
        .filter(|group| group.restrict_workspaces || !group.allowed_workspace_ids.is_empty());
    let workspace = match session.workspace_id.as_deref() {
        Some(id) => {
            ensure!(
                restricted.is_none_or(|group| group.allows_workspace(id)),
                "小组无权访问此工作区"
            );
            let workspace = state.store.get_workspace(id).await?;
            ensure!(restricted.is_none() || workspace.is_some(), "工作区不存在");
            workspace
        }
        None => None,
    };

    let owned_scratch = state.worktrees.owns_scratch(&session.id, &cwd).await;
    let (workspace_path, owned_checkout) = if let Some(workspace) = workspace.as_ref() {
        let path = fs::canonicalize(&workspace.path).await.ok();
        let owned = path.is_some()
            && state
                .worktrees
                .owns_checkout(session, workspace, &cwd)
                .await?;
        (path, owned)
    } else {
        (None, false)
    };

    if let Some(group) = restricted {
        ensure!(
            owned_checkout
                || (owned_scratch && workspace.is_none())
                || workspace_path
                    .as_deref()
                    .is_some_and(|path| cwd.starts_with(path)),
            "工作目录不在小组可访问的工作区内：{}",
            group.name
        );
    }
    let git_boundary = if owned_checkout || owned_scratch {
        Some(GitBoundary {
            directory: &cwd,
            trusted_linked_root: owned_checkout.then_some(cwd.as_path()),
        })
    } else if restricted.is_some() {
        workspace_path.as_deref().map(|directory| GitBoundary {
            directory,
            trusted_linked_root: workspace
                .as_ref()
                .filter(|workspace| workspace.kind == agenta_protocol::WorkspaceKind::Repo)
                .map(|_| directory),
        })
    } else {
        None
    };
    let Some(mut review) = ReviewWorkspace::open(
        &state.home,
        &session.id,
        cwd.clone(),
        git_boundary,
        owned_scratch,
    )
    .await?
    else {
        return Ok(None);
    };
    if owned_checkout {
        review.use_managed_checkout_identity().await?;
    }

    let configured_base = workspace
        .as_ref()
        .filter(|workspace| {
            workspace.kind == agenta_protocol::WorkspaceKind::Repo
                && (owned_checkout || workspace_path.as_deref() == review.git_root())
        })
        .and_then(|workspace| workspace.default_branch.clone());
    Ok(Some(ScopedReview {
        review,
        owned_checkout,
        configured_base,
    }))
}
