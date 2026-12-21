//! Session-scoped tools an Agent calls through its MCP server.
//!
//! Everything here is addressed by the session id the daemon injected into the
//! MCP process, so an Agent cannot act on another Agent's Todo. The daemon
//! owns the clock, the Todo state and the credentials.
use crate::{
    rpc::{conflict, internal, invalid_params, not_found},
    state::AppState,
};
use agenta_core::actions::APPROVAL_REASON;
use agenta_core::{actions, automation, memory, routines, service};
use agenta_protocol::{
    AcceptDelegationParams, Agent, ApprovalAction, AskUserParams, CancelFollowupParams,
    CheckDelegationsParams, ConversationArtifact, CreateTodoFromSessionParams, CreateTodoParams,
    DelegateParams, Delegation, DeleteMemoryParams, DeliveryDestination, GetTodoContextParams,
    Group, GroupMemberDetail, LinkPullRequestParams, ListMemoriesParams, Membership, Memory,
    MemoryScope, PendingAction, PendingActionStatus, PullRequestLink, PullRequestReview,
    PullRequestState, ReadMemoryParams, RecallParams, RememberParams, ReportProgressParams,
    RequestApprovalParams, ResolveActionParams, Routine, RpcError, ScheduleFollowupParams,
    SendMessageParams, ServerEvent, Session, SessionCheckoutMode, SessionStatus, SourceKind,
    SourceRef, SteerDelegationParams, Todo, TodoContext, TodoStatus, UpdateMemoryParams,
    UpdateTodoParams, WorkspaceKind,
};
use chrono::{DateTime, Duration, Utc};
use serde::Deserialize;
use serde_json::json;
use std::collections::HashSet;
use tokio::sync::broadcast::error::RecvError;

pub(crate) mod cancellation;

#[cfg(test)]
mod tests;

pub(crate) struct SessionScope {
    pub(crate) session: Session,
    pub(crate) todo: Option<Todo>,
}

async fn load_scope(state: &AppState, session_id: &str) -> Result<SessionScope, RpcError> {
    let session = state
        .store
        .get_session(session_id)
        .await
        .map_err(internal)?
        .ok_or_else(|| not_found("会话不存在"))?;
    if session
        .assignment
        .as_deref()
        .is_some_and(|work| work.cancelled_at.is_some())
    {
        return Err(conflict("这份分工已取消，会话只读"));
    }
    let todo = match session.todo_id.as_deref() {
        Some(id) => state.store.get_todo(id).await.map_err(internal)?,
        None => None,
    };
    Ok(SessionScope { session, todo })
}

fn require_todo(scope: &SessionScope) -> Result<&Todo, RpcError> {
    scope
        .todo
        .as_ref()
        .ok_or_else(|| conflict("这段对话还没有关联 Todo，先把它升级成 Todo"))
}

pub(crate) async fn report_progress(
    state: &AppState,
    params: ReportProgressParams,
) -> Result<Todo, RpcError> {
    handoff_scope(state, &params.session_id).await?;
    let (todo, changed) = service::report_progress(&state.store, params, Utc::now())
        .await
        .map_err(invalid_params)?;
    if let Some(update) = changed {
        state.broadcast(update);
    }
    Ok(todo)
}

async fn handoff_scope(state: &AppState, session_id: &str) -> Result<SessionScope, RpcError> {
    let scope = load_scope(state, session_id).await?;
    validate_handoff(state, &scope, false).await?;
    Ok(scope)
}

pub(crate) async fn validate_member_session(
    state: &AppState,
    session: &Session,
) -> Result<(), RpcError> {
    if session.assignment.is_some() {
        handoff_scope(state, &session.id).await?;
    }
    Ok(())
}

fn validate_open_session(session: &Session) -> Result<(), RpcError> {
    if matches!(session.status, SessionStatus::Archived | SessionStatus::Completed) {
        return Err(conflict("当前会话的任务授权已变更"));
    }
    Ok(())
}

async fn validate_handoff(state: &AppState, scope: &SessionScope, reply: bool) -> Result<(), RpcError> {
    let todo = require_todo(scope)?;
    let session = &scope.session;
    validate_open_session(session)?;
    let block = if reply {
        service::reply_scope_block(&state.store, session, todo).await
    } else {
        service::session_scope_block(&state.store, session, todo).await
    };
    if let Some(reason) = block.map_err(internal)? {
        return Err(conflict(reason));
    }
    Ok(())
}

pub(crate) async fn list_group_member_details(
    state: &AppState,
    group: &Group,
    memberships: &[Membership],
) -> Result<Vec<GroupMemberDetail>, RpcError> {
    let agents = state.store.active_agents().await.map_err(internal)?;
    Ok(memberships
        .iter()
        .filter(|m| m.group_id == group.id && m.agent_id != group.lead_agent_id)
        .filter_map(|m| {
            let agent = agents.iter().find(|a| a.id == m.agent_id)?;
            Some(GroupMemberDetail {
                agent_id: agent.id.clone(),
                name: agent.name.clone(),
                duty: m.duty.trim().to_owned(),
                runtime: agent.runtime,
                model: agent.model.clone(),
            })
        })
        .collect())
}

pub(crate) fn group_member_label(member: &GroupMemberDetail) -> String {
    if member.duty.is_empty() {
        member.name.clone()
    } else {
        format!("{}（{}）", member.name, member.duty)
    }
}

pub(crate) async fn get_todo_context(
    state: &AppState,
    params: GetTodoContextParams,
) -> Result<TodoContext, RpcError> {
    let scope = handoff_scope(state, &params.session_id).await?;
    let todo = require_todo(&scope)?;
    let mut group_member_details = None;
    let group = match scope.session.group_id.as_deref() {
        Some(id) => state.store.active_group(id).await.map_err(internal)?,
        None => None,
    };
    let (group_name, group_rules, member_duty) = if let Some(group) = group {
        let memberships = state.store.list_memberships().await.map_err(internal)?;
        let my_duty = memberships
            .iter()
            .find(|m| m.group_id == group.id && m.agent_id == scope.session.agent_id)
            .map(|m| m.duty.trim().to_string())
            .filter(|d| !d.is_empty());
        if scope.session.assignment.is_none() && group.lead_agent_id == scope.session.agent_id {
            let members = list_group_member_details(state, &group, &memberships).await?;
            group_member_details = (!members.is_empty()).then_some(members);
        }
        let rules: Vec<String> = group
            .rules
            .iter()
            .map(|r| r.trim().to_string())
            .filter(|r| !r.is_empty())
            .collect();
        (
            Some(group.name),
            (!rules.is_empty()).then_some(rules),
            my_duty,
        )
    } else {
        (None, None, None)
    };
    Ok(TodoContext {
        recent_answered_questions: agenta_core::answers::recent(
            &state.store,
            &todo.id,
            scope
                .session
                .assignment
                .as_ref()
                .map(|_| scope.session.id.as_str()),
            false,
        )
        .await
        .map_err(internal)?,
        session_id: scope.session.id.clone(),
        todo_id: todo.id.clone(),
        title: todo.title.clone(),
        description: todo.description.clone(),
        done_when: todo.done_when.clone(),
        status: todo.status,
        needs_me_reason: todo.needs_me_reason.clone(),
        due_at: todo.due_at,
        progress: todo.progress,
        progress_report: todo.progress_report.clone(),
        assignment_progress: scope
            .session
            .assignment
            .as_ref()
            .and_then(|work| work.progress.clone()),
        updated_at: todo.updated_at,
        agent_id: scope.session.agent_id.clone(),
        group_id: scope.session.group_id.clone(),
        group_name,
        group_rules,
        member_duty,
        group_members: group_member_details
            .as_ref()
            .map(|members| members.iter().map(group_member_label).collect()),
        group_member_details,
        workspace_id: scope.session.workspace_id.clone(),
        cwd: scope.session.worktree_path.clone(),
    })
}

pub(crate) async fn ask_user(
    state: &AppState,
    params: AskUserParams,
) -> Result<PendingAction, RpcError> {
    let scope = handoff_scope(state, &params.session_id).await?;
    let todo = require_todo(&scope)?;
    let question = params.question.trim();
    if question.is_empty() || question.chars().count() > 4000 {
        return Err(invalid_params("请填写 1 到 4000 个字符的明确问题"));
    }
    let (action, updated_todo) = actions::request(
        &state.store,
        &scope.session.id,
        Some(&todo.id),
        "Agent 提问",
        question,
        &ApprovalAction::AskUser,
        Utc::now(),
    )
    .await
    .map_err(invalid_params)?;
    if let Some(todo) = updated_todo {
        state.broadcast(ServerEvent::TodoUpserted { todo });
    }
    state.broadcast(ServerEvent::PendingActionUpserted {
        action: action.clone(),
    });
    Ok(action)
}

pub(crate) async fn await_question(
    state: &AppState,
    session_id: &str,
    id: &str,
    wait: std::time::Duration,
) -> Result<serde_json::Value, RpcError> {
    let mut updates = state.broadcast_tx.subscribe();
    let mut origin_turn = None;
    let mut advertised_wait = None;
    let until = Utc::now() + Duration::from_std(wait).map_err(internal)?;
    tokio::time::timeout(wait, async {
        loop {
            {
                let _update = state.session_updates.lock().await;
                let scope = handoff_scope(state, session_id).await?;
                let todo = require_todo(&scope)?;
                let action = actions::get(&state.store, id)
                    .await
                    .map_err(internal)?
                    .filter(|action| {
                        action.session_id == session_id
                            && action.todo_id.as_deref() == Some(todo.id.as_str())
                            && matches!(action.action, ApprovalAction::AskUser)
                    })
                    .ok_or_else(|| not_found("这段会话没有该问题"))?;
                let active_turn = state.runtime_manager.interruptible_turn(session_id).await;
                if !todo.status.is_open()
                    || todo.status == TodoStatus::Blocked
                    || !crate::conversation_queue::busy(&scope.session)
                    || active_turn.is_none()
                    || (origin_turn.is_some() && origin_turn != active_turn)
                {
                    return Ok(serde_json::Value::Null);
                }
                origin_turn = active_turn;
                match action.status {
                    PendingActionStatus::Pending if advertised_wait.is_none() => {
                        let Some(action) = actions::update_question_wait(&state.store, id, None, Some(until))
                            .await
                            .map_err(internal)?
                        else {
                            return Ok(serde_json::Value::Null);
                        };
                        advertised_wait = Some(QuestionWait {
                            state: state.clone(),
                            id: id.to_owned(),
                            until,
                        });
                        state.broadcast(ServerEvent::PendingActionUpserted { action });
                    }
                    PendingActionStatus::Pending => {}
                    PendingActionStatus::Approved => {
                        let reply = actions::lease_question_reply(&state.store, session_id, id)
                            .await
                            .map_err(internal)?;
                        return Ok(reply.map_or(serde_json::Value::Null, |(lease, answer)| {
                            json!({"lease": lease, "answer": answer})
                        }));
                    }
                    _ => return Ok(serde_json::Value::Null),
                }
            }
            // Keep answer and interrupt RPCs runnable while the tool waits.
            loop {
                match updates.recv().await {
                    Ok(ServerEvent::PendingActionUpserted { action })
                        if action.id == id && action.status != PendingActionStatus::Pending =>
                    {
                        break;
                    }
                    Ok(ServerEvent::SessionUpserted { session }) if session.id == session_id => {
                        break;
                    }
                    Ok(ServerEvent::SessionEvent { event })
                        if event.session_id == session_id
                            && event
                                .data
                                .as_ref()
                                .is_some_and(|data| data["stopRequested"] == true) =>
                    {
                        return Ok(serde_json::Value::Null);
                    }
                    Err(RecvError::Lagged(_)) => break,
                    Err(RecvError::Closed) => return Ok(serde_json::Value::Null),
                    _ => {}
                }
            }
        }
    })
    .await
    .unwrap_or(Ok(serde_json::Value::Null))
}

struct QuestionWait {
    state: AppState,
    id: String,
    until: DateTime<Utc>,
}

impl Drop for QuestionWait {
    fn drop(&mut self) {
        let state = self.state.clone();
        let id = self.id.clone();
        let until = self.until;
        // A disconnected bridge can drop the RPC future before it returns.
        tokio::spawn(async move {
            let _update = state.session_updates.lock().await;
            match actions::update_question_wait(&state.store, &id, Some(until), None).await {
                Ok(Some(action)) => state.broadcast(ServerEvent::PendingActionUpserted { action }),
                Ok(None) => {}
                Err(error) => tracing::warn!(%error, id, "could not clear question wait"),
            }
        });
    }
}

pub(crate) async fn confirm_question_reply(
    state: &AppState,
    session_id: &str,
    id: &str,
    lease: &str,
) -> Result<bool, RpcError> {
    let todo_id = actions::confirm_question_reply(&state.store, session_id, id, lease)
        .await
        .map_err(internal)?;
    let Some(todo_id) = todo_id else {
        return Ok(false);
    };
    state.broadcast(ServerEvent::BackgroundChanged { todo_id });
    Ok(true)
}

pub(crate) async fn schedule_followup(
    state: &AppState,
    params: ScheduleFollowupParams,
) -> Result<Routine, RpcError> {
    let scope = handoff_scope(state, &params.session_id).await?;
    let todo = require_todo(&scope)?;
    if todo.status == TodoStatus::Archived {
        return Err(conflict("Todo 已归档，不再安排跟进"));
    }
    let now = Utc::now();
    let first_run_at = match (params.delay_seconds, params.at) {
        (Some(_), Some(_)) => {
            return Err(invalid_params("请只提供 delaySeconds 或 at 其中一个"));
        }
        (Some(seconds), None) => now + Duration::seconds(seconds),
        (None, Some(at)) => at,
        (None, None) => return Err(invalid_params("请提供 delaySeconds 或 at")),
    };
    let routine = routines::save_followup(
        &state.store,
        &scope.session.id,
        &todo.id,
        first_run_at,
        &params.prompt,
        now,
    )
    .await
    .map_err(invalid_params)?;
    state.broadcast(ServerEvent::RoutineUpserted {
        routine: routine.clone(),
    });
    Ok(routine)
}

pub(crate) async fn cancel_followup(
    state: &AppState,
    params: CancelFollowupParams,
) -> Result<usize, RpcError> {
    let scope = load_scope(state, &params.session_id).await?;
    let Some(todo) = scope.todo else {
        return Ok(0);
    };
    let cancelled = routines::cancel_followup(&state.store, &scope.session.id, &todo.id)
        .await
        .map_err(internal)?;
    for id in &cancelled {
        state.broadcast(ServerEvent::RoutineRemoved { id: id.clone() });
    }
    if !cancelled.is_empty() {
        state.broadcast(ServerEvent::BackgroundChanged { todo_id: todo.id.clone() });
    }
    Ok(cancelled.len())
}

pub(crate) async fn run_followup_now(
    state: &AppState,
    session_id: &str,
) -> Result<bool, RpcError> {
    let scope = load_scope(state, session_id).await?;
    let todo = require_todo(&scope)?;
    if todo.status == TodoStatus::Archived {
        return Err(conflict("Todo 已归档，无法继续定时跟进"));
    }
    if todo.status == TodoStatus::Blocked {
        return Err(conflict("Todo 当前处于阻塞状态"));
    }
    if scope.session.status == SessionStatus::Completed
        || scope
            .session
            .assignment
            .as_ref()
            .is_some_and(|work| work.is_closed())
    {
        return Err(conflict("当前会话已完成或已采纳，无法继续定时跟进"));
    }

    let sessions = state
        .store
        .sessions_for_todo(&todo.id)
        .await
        .map_err(internal)?;
    let is_sole_primary = scope.session.assignment.is_none()
        && sessions
            .iter()
            .filter(|s| {
                s.assignment.is_none()
                    && !matches!(s.status, SessionStatus::Archived | SessionStatus::Completed)
            })
            .count()
            == 1;

    let routines_list = routines::list(&state.store).await.map_err(internal)?;
    let matches_todo = |routine: &Routine| {
        routine.enabled
            && routine.next_run_at.is_some()
            && routine.todo_id.as_deref() == Some(todo.id.as_str())
            && (todo.status.is_open()
                || (todo.status == TodoStatus::Done && routine.continues_completed_todo(todo)))
    };
    let bound = routines_list
        .iter()
        .find(|routine| {
            matches_todo(routine)
                && routine.origin_session_id.as_deref() == Some(scope.session.id.as_str())
                && matches!(
                    scope.session.status,
                    SessionStatus::WaitingInput | SessionStatus::Interrupted
                )
        })
        .cloned();
    let routine = match bound {
        Some(routine) => routine,
        None if is_sole_primary && scope.session.status == SessionStatus::WaitingInput => {
            routines_list
                .into_iter()
                .find(|routine| matches_todo(routine) && routine.origin_session_id.is_none())
                .ok_or_else(|| conflict("当前没有待执行的定时跟进"))?
        }
        None => return Err(conflict("当前没有待执行的定时跟进")),
    };

    Box::pin(crate::rpc::send_session_with_metadata_locked(
        state,
        SendMessageParams {
            session_id: scope.session.id.clone(),
            text: routine.prompt.clone(),
            attachments: None,
        },
        Some(json!({
            "scheduledFollowup": true,
            "routineId": routine.id,
        })),
    ))
    .await?;

    if routine.origin_session_id.is_some() {
        let cancelled = routines::cancel_followup(&state.store, &scope.session.id, &todo.id)
            .await
            .map_err(internal)?;
        for id in cancelled {
            state.broadcast(ServerEvent::RoutineRemoved { id });
        }
    } else if routine.cadence == agenta_protocol::Cadence::Once {
        routines::delete(&state.store, &routine.id)
            .await
            .map_err(internal)?;
        state.broadcast(ServerEvent::RoutineRemoved {
            id: routine.id.clone(),
        });
    }
    state.broadcast(ServerEvent::BackgroundChanged {
        todo_id: todo.id.clone(),
    });
    Ok(true)
}

/// Global inheritance is opt-in for a known active Agent. A missing or
/// archived Agent must not widen access to global memories.
async fn inherit_global_memory(
    state: &AppState,
    scope: &SessionScope,
) -> Result<bool, RpcError> {
    Ok(state
        .store
        .active_agent(&scope.session.agent_id)
        .await
        .map_err(internal)?
        .is_some_and(|agent| agent.inherit_global_memory))
}

/// Every memory scope this session may read, paired with the storage key of
/// that scope. Global access honors the Agent's inheritGlobalMemory switch;
/// Project and Todo scopes only exist when the session resolves to them.
async fn allowed_memory_scopes(
    state: &AppState,
    scope: &SessionScope,
    inherit_global: bool,
) -> Result<Vec<(MemoryScope, String)>, RpcError> {
    let mut scopes = Vec::new();
    if inherit_global {
        scopes.push((MemoryScope::Global, memory::GLOBAL_SCOPE_ID.to_string()));
    }
    if let Some(project_id) = crate::rpc::memory_project_id(state, &scope.session).await? {
        scopes.push((MemoryScope::Project, project_id));
    }
    if let Some(todo) = &scope.todo {
        scopes.push((MemoryScope::Todo, todo.id.clone()));
    }
    Ok(scopes)
}

pub(crate) async fn remember(
    _state: &AppState,
    _params: RememberParams,
) -> Result<Memory, RpcError> {
    Err(conflict(
        "记忆仅支持由用户手动维护，Agent 仅可只读检索（recall/read_memory）",
    ))
}

pub(crate) async fn recall(state: &AppState, params: RecallParams) -> Result<Vec<Memory>, RpcError> {
    let scope = load_scope(state, &params.session_id).await?;
    let inherit_global = inherit_global_memory(state, &scope).await?;
    let mut scopes = allowed_memory_scopes(state, &scope, inherit_global).await?;
    if let Some(wanted) = params.scope {
        scopes.retain(|(candidate, _)| *candidate == wanted);
    }
    memory::search(
        &state.store,
        &scopes,
        params.query.as_deref(),
        params.limit.unwrap_or(10),
    )
    .await
    .map_err(internal)
}

/// Read one memory by id only when it belongs to a scope this session can see.
/// `memory::get` reads the Markdown source through the disk cache, so external
/// edits are observed without restarting the daemon.
pub(crate) async fn read_memory(
    state: &AppState,
    params: ReadMemoryParams,
) -> Result<Memory, RpcError> {
    let scope = load_scope(state, &params.session_id).await?;
    let id = params.id.trim();
    if id.is_empty() {
        return Err(invalid_params("记忆 ID 不能为空"));
    }
    let Some(memory) = memory::get(&state.store, id).await.map_err(internal)? else {
        return Err(not_found("记忆不存在"));
    };
    let inherit_global = inherit_global_memory(state, &scope).await?;
    let allowed = allowed_memory_scopes(state, &scope, inherit_global).await?;
    if allowed.iter().any(|(candidate_scope, scope_id)| {
        *candidate_scope == memory.scope && scope_id == &memory.scope_id
    }) {
        Ok(memory)
    } else {
        // Do not reveal whether an id exists outside this session's scopes.
        Err(not_found("记忆不存在"))
    }
}

pub(crate) async fn update_memory(
    state: &AppState,
    params: UpdateMemoryParams,
) -> Result<Memory, RpcError> {
    let memory = memory::update(&state.store, params, Utc::now())
        .await
        .map_err(invalid_params)?
        .ok_or_else(|| not_found("记忆不存在"))?;
    state.broadcast(ServerEvent::MemoryUpserted {
        memory: memory.clone(),
    });
    Ok(memory)
}

pub(crate) async fn list_memories(
    state: &AppState,
    params: ListMemoriesParams,
) -> Result<Vec<Memory>, RpcError> {
    memory::list(&state.store, params.scope, &params.scope_id)
        .await
        .map_err(internal)
}

pub(crate) async fn delete_memory(
    state: &AppState,
    params: DeleteMemoryParams,
) -> Result<bool, RpcError> {
    let deleted = memory::delete(&state.store, &params.id)
        .await
        .map_err(internal)?;
    if deleted {
        state.broadcast(ServerEvent::MemoryRemoved { id: params.id });
    }
    Ok(deleted)
}

fn validate_action(todo: &Todo, action: &ApprovalAction) -> Result<(), RpcError> {
    if todo.parent_id.is_some() && !todo.status.is_open() {
        return Err(conflict("这个委派已经结束，不再请求批准"));
    }
    match action {
        ApprovalAction::AskUser => return Err(invalid_params("请使用 ask_user 提问")),
        ApprovalAction::TodoComplete => {
            if !todo.status.is_open() {
                return Err(conflict("Todo 已经完成或归档"));
            }
        }
        ApprovalAction::LarkReply { text } => {
            if text.trim().is_empty() {
                return Err(invalid_params("回复内容不能为空"));
            }
            if text.chars().count() > 4000 {
                return Err(invalid_params("回复内容过长"));
            }
            let detail = todo
                .source
                .as_ref()
                .filter(|source| source.kind == agenta_protocol::SourceKind::Lark)
                .and_then(|source| source.detail.as_deref())
                .and_then(|detail| serde_json::from_str::<serde_json::Value>(detail).ok())
                .ok_or_else(|| conflict("这个 Todo 没有飞书来源，无法回复"))?;
            for key in ["messageId", "profile"] {
                if detail
                    .get(key)
                    .and_then(serde_json::Value::as_str)
                    .is_none_or(|value| value.trim().is_empty())
                {
                    return Err(conflict("这个 Todo 的飞书来源缺少回复所需的信息"));
                }
            }
        }
        ApprovalAction::GithubComment { url, body } => {
            if body.trim().is_empty() {
                return Err(invalid_params("评论内容不能为空"));
            }
            if body.chars().count() > 20000 {
                return Err(invalid_params("评论内容过长"));
            }
            if crate::pr_watch::parse_pull_request_url(url).is_none() {
                return Err(invalid_params("需要一个 GitHub PR 链接，例如 https://github.com/acme/repo/pull/42"));
            }
        }
    }
    Ok(())
}

const MAX_AGENT_TODOS: i64 = 5;

/// Opens a Todo for something the Agent found while working. Group and
/// workspaces follow the current Todo, or the standalone conversation's
/// workspace when there is no Todo yet, so the new work stays in context.
pub(crate) async fn create_todo(
    state: &AppState,
    params: CreateTodoFromSessionParams,
) -> Result<Todo, RpcError> {
    let scope = load_scope(state, &params.session_id).await?;
    let parent = if scope.session.todo_id.is_some() {
        let parent = require_todo(&scope)?;
        validate_handoff(state, &scope, false).await?;
        Some(parent)
    } else {
        validate_open_session(&scope.session)?;
        crate::conversation_history::validate_scope(&state.store, &scope.session).await?;
        None
    };
    let title = params.title.trim();
    if title.is_empty() {
        return Err(invalid_params("Todo 标题不能为空"));
    }
    let source_id = parent
        .map(|parent| parent.id.clone())
        .unwrap_or_else(|| scope.session.id.clone());
    // A loop that keeps "finding" work is a real failure mode. The count lives
    // in the store so a restarted bridge cannot reset it.
    let created: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM entities WHERE kind='todo'
         AND json_extract(data,'$.source.kind')='agent'
         AND json_extract(data,'$.source.externalId')=?",
    )
    .bind(&source_id)
    .fetch_one(state.store.pool())
    .await
    .map_err(internal)?;
    if created >= MAX_AGENT_TODOS {
        let scope_label = if parent.is_some() {
            "这个 Todo"
        } else {
            "这段对话"
        };
        return Err(conflict(format!(
            "{scope_label}下已经由 Agent 创建了 5 个 Todo，先处理已有的"
        )));
    }
    let (
        project_id,
        group_id,
        workspace_ids,
        temporary_workspace,
        checkout_mode,
        base_branch,
    ) = if let Some(parent) = parent {
        (
            parent.project_id.clone(),
            parent.group_id.clone(),
            Some(parent.workspace_ids.clone()),
            Some(parent.temporary_workspace),
            parent.checkout_mode,
            parent.base_branch.clone(),
        )
    } else {
        let (checkout_mode, base_branch) = if scope.session.branch.is_some() {
            (
                Some(SessionCheckoutMode::Worktree),
                scope.session.base_branch.clone(),
            )
        } else if let Some(workspace_id) = scope.session.workspace_id.as_deref() {
            let is_repo = state
                .store
                .get_workspace(workspace_id)
                .await
                .map_err(internal)?
                .is_some_and(|workspace| workspace.kind == WorkspaceKind::Repo);
            (is_repo.then_some(SessionCheckoutMode::Local), None)
        } else {
            (None, None)
        };
        (
            crate::rpc::memory_project_id(state, &scope.session).await?,
            scope.session.group_id.clone(),
            scope.session.workspace_id.clone().map(|id| vec![id]),
            Some(scope.session.workspace_id.is_none()),
            checkout_mode,
            base_branch,
        )
    };
    let todo = service::create_todo(
        &state.store,
        CreateTodoParams {
            title: title.to_string(),
            project_id,
            description: params.detail,
            due_at: params.due_at,
            group_id,
            workspace_ids,
            temporary_workspace,
            checkout_mode,
            base_branch,
            source: Some(SourceRef {
                kind: SourceKind::Agent,
                label: "Agent 创建".into(),
                url: None,
                external_id: Some(source_id),
                detail: Some(scope.session.id.clone()),
            }),
            ..Default::default()
        },
    )
    .await
    .map_err(internal)?;
    state.broadcast(ServerEvent::TodoUpserted { todo: todo.clone() });
    Ok(todo)
}

/// Params for the session-scoped MCP `register_artifact` tool. The bridge always
/// supplies the injected session id; it is never taken from tool arguments.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RegisterArtifactParams {
    pub(crate) session_id: String,
    pub(crate) path: String,
    #[serde(default)]
    pub(crate) title: Option<String>,
}

/// Explicitly register a deliverable for the calling conversation. Both main
/// and member sessions may register their own files; the scope checks keep a
/// cancelled, archived or reassigned conversation read-only.
pub(crate) async fn register_artifact(
    state: &AppState,
    params: RegisterArtifactParams,
) -> Result<ConversationArtifact, RpcError> {
    let scope = load_scope(state, &params.session_id).await?;
    if scope.todo.is_some() {
        validate_handoff(state, &scope, false).await?;
    } else {
        validate_open_session(&scope.session)?;
        crate::conversation_history::validate_scope(&state.store, &scope.session).await?;
    }
    let path = params.path.trim();
    if path.is_empty() {
        return Err(invalid_params("请提供当前会话工作目录内的文件路径"));
    }
    let title = params
        .title
        .map(|title| title.trim().to_owned())
        .filter(|title| !title.is_empty());
    crate::conversation_artifacts::register(state, &scope.session.id, path, title).await
}

pub(crate) async fn request_approval(
    state: &AppState,
    params: RequestApprovalParams,
) -> Result<PendingAction, RpcError> {
    let scope = load_scope(state, &params.session_id).await?;
    validate_handoff(state, &scope, matches!(params.action, ApprovalAction::LarkReply { .. })).await?;
    let todo = require_todo(&scope)?;
    if scope.session.assignment.is_some() {
        match params.action {
            ApprovalAction::TodoComplete => {
                return Err(conflict("请直接回复分工结论，由组长统一申请验收 Todo"))
            }
            ApprovalAction::LarkReply { .. } => {
                return Err(conflict("请把结论交给组长，由主会话统一回复原话题"))
            }
            _ => {}
        }
    }
    validate_action(todo, &params.action)?;
    let initial_review = if matches!(params.action, ApprovalAction::TodoComplete) {
        ensure_assignments_reviewed(state, &todo.id).await?;
        crate::chief_review::should_pre_review(state, todo)
            .await
            .map_err(internal)?
            .map(|(agent, round)| crate::chief_review::initial_review(&agent, round))
    } else {
        None
    };
    let (action, reviewed_todo, replaced) = actions::request_with_chief_review(
        &state.store,
        &scope.session.id,
        Some(&todo.id),
        &params.title,
        &params.detail,
        &params.action,
        Utc::now(),
        initial_review.as_ref(),
    )
    .await
    .map_err(invalid_params)?;
    if matches!(&params.action, ApprovalAction::TodoComplete) {
        // Evidence linked from a submitted completion request is a deliverable
        // of this conversation even before the user approves it.
        crate::conversation_artifacts::register_report_links(
            state,
            &scope.session.id,
            &params.detail,
        )
        .await;
    }
    for action in replaced {
        state.broadcast(ServerEvent::PendingActionUpserted { action });
    }
    if action.auto_authorized {
        state.broadcast(ServerEvent::PendingActionUpserted {
            action: action.clone(),
        });
        return Ok(action);
    }
    if let Some(mut review) = initial_review {
        if let Some(todo) = &reviewed_todo {
            state.broadcast(ServerEvent::TodoUpserted { todo: todo.clone() });
        }
        if crate::chief_review::enqueue(state, &todo.id, &action.id)
            .await
            .is_ok()
        {
            state.broadcast(ServerEvent::PendingActionUpserted {
                action: action.clone(),
            });
            state.broadcast(ServerEvent::BackgroundChanged {
                todo_id: todo.id.clone(),
            });
            return Ok(action);
        }
        review.status = agenta_protocol::ChiefReviewStatus::Failed;
        review.summary = "总管初审入队失败，已转交人工确认。".to_string();
        review.updated_at = Utc::now();
        if let Some((updated_action, updated_todo)) =
            actions::set_chief_review(&state.store, &action.id, &review, true, Utc::now())
                .await
                .map_err(internal)?
        {
            if let Some(todo) = updated_todo {
                state.broadcast(ServerEvent::TodoUpserted { todo });
            }
            state.broadcast(ServerEvent::PendingActionUpserted {
                action: updated_action.clone(),
            });
            return Ok(updated_action);
        }
    }
    let reason = format!("{APPROVAL_REASON}{}", action.title);
    // Keep an unrelated "needs me" reason: the person still owes that answer,
    // and the outcome message waits until the Todo can run again.
    let already_other = todo.status == TodoStatus::NeedsMe
        && todo
            .needs_me_reason
            .as_deref()
            .is_some_and(|current| !current.starts_with(APPROVAL_REASON));
    if let Some(todo) = reviewed_todo {
        state.broadcast(ServerEvent::TodoUpserted { todo });
    } else if !already_other {
        let updated = service::update_todo(
            &state.store,
            UpdateTodoParams {
                id: todo.id.clone(),
                status: Some(TodoStatus::NeedsMe),
                needs_me_reason: Some(reason),
                ..Default::default()
            },
        )
        .await
        .map_err(internal)?;
        state.broadcast(ServerEvent::TodoUpserted { todo: updated });
    }
    state.broadcast(ServerEvent::PendingActionUpserted {
        action: action.clone(),
    });
    Ok(action)
}

struct LarkTarget {
    profile: String,
    message_id: String,
    reply_in_thread: bool,
}

/// The Todo's飞书 source carries the bot profile and the message to reply to.
async fn lark_target(state: &AppState, action: &PendingAction) -> Result<LarkTarget, String> {
    let Some(todo_id) = action.todo_id.as_deref() else {
        return Err("待批准动作缺少 Todo".to_string());
    };
    let todo = state
        .store
        .get_todo(todo_id)
        .await
        .map_err(|error| error.to_string())?
        .ok_or_else(|| "Todo 已删除".to_string())?;
    let detail = todo
        .source
        .as_ref()
        .and_then(|source| source.detail.as_deref())
        .and_then(|detail| serde_json::from_str::<serde_json::Value>(detail).ok())
        .ok_or_else(|| "Todo 的飞书来源已不可用".to_string())?;
    Ok(LarkTarget {
        message_id: detail
            .get("messageId")
            .and_then(serde_json::Value::as_str)
            .ok_or_else(|| "缺少飞书 message id".to_string())?
            .to_string(),
        profile: detail
            .get("profile")
            .and_then(serde_json::Value::as_str)
            .ok_or_else(|| "缺少飞书 Bot profile".to_string())?
            .to_string(),
        // Ask Feishu to open a thread even if the group message has none yet.
        reply_in_thread: detail["chatType"] == "group",
    })
}

/// Record the approved reply and let the delivery worker send it. Approval
/// must not block on the network, and a restart in between must not lose it.
async fn queue_lark_reply(
    state: &AppState,
    action: PendingAction,
    text: &str,
) -> Result<PendingAction, RpcError> {
    let target = match lark_target(state, &action).await {
        Ok(target) => target,
        Err(error) => {
            return settle_action(state, action, &format!("执行失败：{error}"), true).await
        }
    };
    agenta_core::outbox::enqueue(
        &state.store,
        agenta_core::outbox::NewDelivery::lark_reply(
            &target.profile,
            &target.message_id,
            target.reply_in_thread,
            text,
            &action.id,
            format!("action:{}", action.id),
        ),
    )
    .await
    .map_err(internal)?;
    state.broadcast(ServerEvent::PendingActionUpserted {
        action: action.clone(),
    });
    Ok(action)
}

async fn queue_github_comment(
    state: &AppState,
    action: PendingAction,
    url: &str,
    body: &str,
) -> Result<PendingAction, RpcError> {
    let Some((repo, number)) = crate::pr_watch::parse_pull_request_url(url) else {
        return settle_action(state, action, "执行失败：PR 链接无法识别", true).await;
    };
    agenta_core::outbox::enqueue(
        &state.store,
        agenta_core::outbox::NewDelivery {
            destination: DeliveryDestination::Github,
            target: format!("{repo}#{number}"),
            kind: "github_comment".to_string(),
            payload: json!({
                "repo": repo,
                "number": number,
                "body": body,
                "actionId": action.id,
            }),
            idempotency_key: format!("action:{}", action.id),
            next_at: None,
        },
    )
    .await
    .map_err(internal)?;
    state.broadcast(ServerEvent::PendingActionUpserted {
        action: action.clone(),
    });
    Ok(action)
}

/// Finish an action and tell the Agent what happened. Reusing the durable
/// queue means the outcome survives a restart between approval and delivery.
pub(crate) async fn settle_action(
    state: &AppState,
    action: PendingAction,
    result: &str,
    failed: bool,
) -> Result<PendingAction, RpcError> {
    let action = actions::finish(&state.store, &action.id, result, failed)
        .await
        .map_err(internal)?;
    state.broadcast(ServerEvent::PendingActionUpserted {
        action: action.clone(),
    });
    if let Some(todo_id) = action.todo_id.clone() {
        if !action.auto_authorized {
            clear_approval_reason(state, &todo_id, &action.title).await;
        }
        let closed = state
            .store
            .get_todo(&todo_id)
            .await
            .ok()
            .flatten()
            .is_some_and(|todo| !todo.status.is_open());
        let prompt = match action.status {
            _ if action.auto_authorized => format!(
                "飞书群触发策略已自动授权原话题结果「{}」。投递回执：{}。",
                action.title, result
            ),
            PendingActionStatus::Rejected => format!(
                "你请求批准的动作「{}」被用户拒绝了。不要重复执行；如果仍有其他做法，说明取舍后再继续。",
                action.title
            ),
            PendingActionStatus::Failed => format!(
                "你请求批准的动作「{}」已获批准，但执行失败：{}。请判断是否需要换一种做法，或请用户处理。",
                action.title, result
            ),
            _ if closed => format!(
                "你请求批准的动作「{}」已获批准并执行：{}。这个 Todo 已结束，不需要再推进。",
                action.title, result
            ),
            _ => format!(
                "你请求批准的动作「{}」已获批准并执行：{}。请据此继续，并在需要时更新进度。",
                action.title, result
            ),
        };
        automation::enqueue(
            &state.store,
            &format!("approval:{}", action.id),
            &format!("todo:{todo_id}"),
            "start",
            &json!({
                "todoId": todo_id,
                "followup": true,
                "sessionId": action.session_id,
                "prompt": prompt,
            }),
        )
        .await
        .map_err(internal)?;
        state.broadcast(ServerEvent::BackgroundChanged {
            todo_id: todo_id.to_owned(),
        });
    }
    Ok(action)
}

pub(crate) async fn resolve_action(
    state: &AppState,
    params: ResolveActionParams,
) -> Result<PendingAction, RpcError> {
    if params.decision == "approve" {
        if let Some(action) = actions::get(&state.store, &params.id)
            .await
            .map_err(internal)?
        {
            if matches!(action.action, ApprovalAction::TodoComplete)
                && action.status == PendingActionStatus::Pending
            {
                if let Some(id) = action.todo_id.as_ref() {
                    // The lead may have delegated more work since submitting the review.
                    ensure_assignments_reviewed(state, id).await?;
                }
            }
        }
    }
    let actions::ActionResolution {
        action,
        todo,
        expired_actions,
    } = actions::resolve(&state.store, params, Utc::now())
        .await
        .map_err(|error| {
            if error.is::<actions::InvalidFeedback>() {
                invalid_params(error)
            } else {
                conflict(error)
            }
        })?;
    match action.action.clone() {
        ApprovalAction::TodoComplete | ApprovalAction::AskUser => {
            if let Some(todo) = todo {
                state.broadcast(ServerEvent::TodoUpserted { todo });
            }
            for expired in expired_actions {
                state.broadcast(ServerEvent::PendingActionUpserted { action: expired });
            }
            state.broadcast(ServerEvent::PendingActionUpserted {
                action: action.clone(),
            });
            if let Some(todo_id) = action.todo_id.as_deref() {
                state.broadcast(ServerEvent::BackgroundChanged {
                    todo_id: todo_id.to_owned(),
                });
            }
            Ok(action)
        }
        _ if action.status == PendingActionStatus::Rejected => {
            settle_action(state, action, "用户拒绝了此操作", false).await
        }
        ApprovalAction::LarkReply { text } => queue_lark_reply(state, action, &text).await,
        ApprovalAction::GithubComment { url, body } => {
            queue_github_comment(state, action, &url, &body).await
        }
    }
}

async fn clear_approval_reason(state: &AppState, todo_id: &str, title: &str) {
    let Ok(Some(todo)) = state.store.get_todo(todo_id).await else {
        return;
    };
    let expected = format!("{APPROVAL_REASON}{title}");
    if todo.needs_me_reason.as_deref() != Some(expected.as_str()) {
        return;
    }
    let Ok(reason) = actions::next_pending_reason_on(state.store.pool(), todo_id).await else {
        return;
    };
    let Ok(updated) = service::update_todo(
        &state.store,
        UpdateTodoParams {
            id: todo_id.to_string(),
            clear_needs_me: Some(reason.is_none()),
            needs_me_reason: reason,
            ..Default::default()
        },
    )
    .await
    else {
        return;
    };
    state.broadcast(ServerEvent::TodoUpserted { todo: updated });
}

// ---------------------------------------------------------------------------
// Group lead delegation
// ---------------------------------------------------------------------------

/// A lead that fans out without bound can spawn more sessions than the person
/// can review, so the fan-out is capped per parent Todo.
const MAX_OPEN_ASSIGNMENTS: usize = 6;

async fn require_lead(state: &AppState, scope: &SessionScope) -> Result<Group, RpcError> {
    if scope.session.assignment.is_some() {
        return Err(conflict("仅组长会话可使用分工管理工具"));
    }
    let group_id = scope
        .session
        .group_id
        .clone()
        .ok_or_else(|| conflict("这段对话不属于任何小组，无法委派"))?;
    if require_todo(scope)?.group_id.as_ref() != Some(&group_id)
        || matches!(
            scope.session.status,
            agenta_protocol::SessionStatus::Archived | agenta_protocol::SessionStatus::Completed
        )
    {
        return Err(conflict("当前会话的委派授权已变更"));
    }
    let group = state
        .store
        .active_group(&group_id)
        .await
        .map_err(internal)?
        .ok_or_else(|| not_found("小组不存在"))?;
    if group.lead_agent_id != scope.session.agent_id {
        return Err(conflict("只有组长可以委派、检查和验收成员的任务"));
    }
    Ok(group)
}

/// An exact group member ID takes precedence even if another member uses it as a name.
async fn resolve_member(state: &AppState, group: &Group, wanted: &str) -> Result<Agent, RpcError> {
    let wanted = wanted.trim();
    if wanted.is_empty() {
        return Err(invalid_params("请说明要委派给谁"));
    }
    let member_ids: HashSet<_> = state
        .store
        .list_memberships()
        .await
        .map_err(internal)?
        .into_iter()
        .filter(|m| m.group_id == group.id)
        .map(|m| m.agent_id)
        .collect();
    let member = if member_ids.contains(wanted) {
        state.store.active_agent(wanted).await.map_err(internal)?
    } else {
        let mut matches = state
            .store
            .active_agents()
            .await
            .map_err(internal)?
            .into_iter()
            .filter(|a| member_ids.contains(&a.id) && a.name.trim().eq_ignore_ascii_case(wanted));
        let first = matches.next();
        if matches.next().is_some() {
            return Err(invalid_params(format!(
                "小组里有多位同名成员「{wanted}」，请将 get_todo_context 返回的 groupMemberDetails 中的 agentId 填入 delegate 的 agent 参数"
            )));
        }
        first
    }
    .ok_or_else(|| invalid_params(format!("小组里没有叫「{wanted}」的成员")))?;
    if member.id == group.lead_agent_id {
        return Err(invalid_params("不能把任务委派给组长自己"));
    }
    Ok(member)
}

fn clamp_chars(value: &str, limit: usize) -> String {
    match value.char_indices().nth(limit) {
        Some((index, _)) => value[..index].trim_end().to_string(),
        None => value.trim().to_string(),
    }
}

async fn delegation_summary(
    state: &AppState,
    parent: &Todo,
    assignment_id: &str,
) -> Result<Delegation, RpcError> {
    if let Some(session) = state
        .store
        .get_session(assignment_id)
        .await
        .map_err(internal)?
        .filter(|s| {
            s.assignment.is_some()
                && s.todo_id.as_ref() == Some(&parent.id)
                && s.group_id == parent.group_id
                && s.status != agenta_protocol::SessionStatus::Archived
        })
    {
        return agenta_core::delegation::assignment_summary(&state.store, parent, &session)
            .await
            .map_err(internal);
    }
    let child = state
        .store
        .get_todo(assignment_id)
        .await
        .map_err(internal)?
        .filter(|todo| {
            todo.parent_id.as_deref() == Some(&parent.id) && todo.group_id == parent.group_id
        })
        .ok_or_else(|| not_found("这个 Todo 不是当前 Todo 委派出去的组内任务"))?;
    agenta_core::delegation::summary(&state.store, child)
        .await
        .map_err(internal)
}

pub(crate) async fn delegate(
    state: &AppState,
    params: DelegateParams,
) -> Result<Delegation, RpcError> {
    // This body holds every candidate session, so keep its frame on the heap.
    // The RPC dispatcher is a single large future shared by every method.
    Box::pin(delegate_inner(state, params)).await
}

async fn delegate_inner(
    state: &AppState,
    params: DelegateParams,
) -> Result<Delegation, RpcError> {
    let scope = handoff_scope(state, &params.session_id).await?;
    let parent = require_todo(&scope)?.clone();
    let group = require_lead(state, &scope).await?;
    if !parent.status.is_open() {
        return Err(conflict("Todo 已完成或归档，不再委派"));
    }
    // One level is enough for a lead to split work; a tree of delegates would
    // make "who is waiting on whom" impossible to explain in the list.
    if parent.parent_id.is_some() {
        return Err(conflict("被委派出去的 Todo 不能再往下委派"));
    }
    let existing = agenta_core::delegation::children(&state.store, &parent.id)
        .await
        .map_err(internal)?;
    let assignments = agenta_core::delegation::assignments(&state.store, &parent)
        .await
        .map_err(internal)?;
    let replacement = params
        .replaces_assignment_id
        .as_deref()
        .map(|id| cancellation::validate(&parent, &group, &assignments, id, "已改派新分工", false))
        .transpose()?;
    if replacement.is_some() && params.target_session_id.is_some() {
        return Err(invalid_params("改派将启动新会话，请勿同时指定复用会话"));
    }
    let open = assignments
        .iter()
        .filter(|s| params.replaces_assignment_id.as_ref() != Some(&s.id))
        .filter(|s| {
            s.assignment
                .as_ref()
                .is_some_and(|a| a.is_open())
        })
        .count()
        + existing.iter().filter(|t| t.status.is_open()).count();
    if open >= MAX_OPEN_ASSIGNMENTS {
        return Err(conflict(format!(
            "这个 Todo 已经委派了 {MAX_OPEN_ASSIGNMENTS} 份分工，请先采纳、取消或用 replaces_assignment_id 改派"
        )));
    }
    let member = resolve_member(state, &group, &params.agent).await?;
    let title = clamp_chars(&params.title, 200);
    if title.is_empty() {
        return Err(invalid_params("请给委派的任务一个标题"));
    }
    let prompt = params.prompt.trim();
    if prompt.is_empty() {
        return Err(invalid_params("请说明要成员做什么"));
    }
    if prompt.chars().count() > 8000 {
        return Err(invalid_params("委派说明过长"));
    }
    let workspace_id = params
        .workspace_id
        .or_else(|| scope.session.workspace_id.clone())
        .or_else(|| parent.workspace_ids.first().cloned());
    if let Some(id) = &workspace_id {
        if !group.allows_workspace(id) {
            return Err(conflict("这个小组没有该工作区的权限"));
        }
        if parent.temporary_workspace
            || (!parent.workspace_ids.contains(id)
                && scope.session.workspace_id.as_ref() != Some(id))
        {
            return Err(conflict("所选工作区不属于当前 Todo"));
        }
    }
    let work = agenta_protocol::MemberAssignment {
        reply_after_seq: None,
        notify_lead: params.notify_lead.filter(|enabled| *enabled),
        source_session_id: scope.session.id,
        source_agent_id: scope.session.agent_id,
        title: title.clone(),
        prompt: prompt.to_owned(),
        progress: None,
        cancelled_at: None,
        cancel_reason: None,
        taken_over_by_lead: None,
        superseded_by_session_id: None,
        accepted_at: None,
        note: None,
    };
    if replacement.is_none() && params.fresh_session != Some(true) {
        if let Some(target) = params.target_session_id.as_deref() {
            let candidate = assignments
                .iter()
                .find(|session| session.id == target)
                .ok_or_else(|| {
                    conflict(format!("会话 {target} 不是这个 Todo 的成员分工，无法复用"))
                })?;
            ensure_reusable(state, &parent, candidate, &member, workspace_id.as_deref()).await?;
            return reuse_member_session(state, &parent, candidate, work, title, prompt).await;
        }
        if let Some(candidate) = pick_reusable(
            state,
            &parent,
            &assignments,
            &member,
            workspace_id.as_deref(),
        )
        .await?
        {
            return reuse_member_session(state, &parent, &candidate, work, title, prompt).await;
        }
    }
    let session = crate::rpc::create_scoped_session_locked(
        state,
        agenta_protocol::CreateSessionParams {
            todo_id: Some(parent.id.clone()),
            agent_id: Some(member.id),
            group_id: Some(group.id),
            temporary_workspace: Some(workspace_id.is_none()),
            workspace_id,
            title: Some(title),
            initial_prompt: Some(prompt.to_owned()),
            ..Default::default()
        },
        agenta_core::new_id(),
        Some(work),
        replacement,
    )
    .await?;
    Ok(Delegation {
        assignment: session.assignment,
        assignment_history: session.assignment_history,
        reused_session: Some(false),
        agent_name: member.name,
        session_id: Some(session.id),
        session_status: Some(session.status),
        session_runtime: Some(session.runtime),
        session_model: Some(session.model).filter(|model| !model.trim().is_empty()),
        steer_status: None,
        last_message: None,
        last_reply_seq: None,
        last_reply_at: None,
        next_message_offset: None,
        pending_approval: None,
        branch: session.branch,
        worktree_path: session.worktree_path,
        todo: parent,
    })
}

/// Reuse targets are closed assignments, which the normal handoff check
/// rejects on purpose. Validate the same scope with acceptance cleared, since
/// the caller installs a new, unaccepted assignment on this conversation.
async fn ensure_reusable(
    state: &AppState,
    parent: &Todo,
    candidate: &Session,
    member: &Agent,
    workspace_id: Option<&str>,
) -> Result<(), RpcError> {
    if candidate.agent_id != member.id {
        return Err(conflict("这个会话属于其他成员，不能用于本次分工"));
    }
    if candidate.workspace_id.as_deref() != workspace_id {
        return Err(conflict("这个会话的工作区与本次分工不一致，无法复用"));
    }
    if candidate.status == SessionStatus::Archived {
        return Err(conflict("这个会话已经归档，不能复用，请用 fresh_session 开新会话"));
    }
    if !candidate
        .assignment
        .as_ref()
        .is_some_and(|work| work.is_closed())
    {
        return Err(conflict(
            "这个会话还有未采纳的分工，请先采纳，或用 fresh_session 开新会话",
        ));
    }
    let mut probe = candidate.clone();
    if let Some(work) = probe.assignment.as_mut() {
        work.accepted_at = None;
        work.cancelled_at = None;
    }
    // Completed is an idle end-of-turn state that the runtime can resume, so
    // reuse allows it. Only the scope checks from the handoff path apply.
    if let Some(reason) = service::session_scope_block(&state.store, &probe, parent)
        .await
        .map_err(internal)?
    {
        return Err(conflict(reason));
    }
    ensure_delegation_settled(state, &parent.id, candidate, false).await
}

/// Idle conversations only. A member with an unaccepted assignment keeps
/// working in its own session, so parallel work still gets an isolated one.
async fn pick_reusable(
    state: &AppState,
    parent: &Todo,
    assignments: &[Session],
    member: &Agent,
    workspace_id: Option<&str>,
) -> Result<Option<Session>, RpcError> {
    let mut candidates: Vec<&Session> = assignments
        .iter()
        .filter(|session| {
            session.agent_id == member.id
                && session.workspace_id.as_deref() == workspace_id
                && session
                    .assignment
                    .as_ref()
                    .is_some_and(|work| work.is_closed())
                && matches!(
                    session.status,
                    SessionStatus::WaitingInput
                        | SessionStatus::Completed
                        | SessionStatus::Failed
                        | SessionStatus::Interrupted
                )
                && session.pending_approval.is_none()
                && session.turn_id.is_none()
        })
        .collect();
    candidates.sort_by(|a, b| reuse_key(b).cmp(&reuse_key(a)));
    for candidate in candidates {
        let queue = crate::conversation_queue::list(state, &candidate.id).await?;
        if queue.paused || queue.sending_id.is_some() || !queue.messages.is_empty() {
            continue;
        }
        if ensure_reusable(state, parent, candidate, member, workspace_id)
            .await
            .is_ok()
        {
            return Ok(Some(candidate.clone()));
        }
    }
    Ok(None)
}

fn reuse_key(session: &Session) -> (DateTime<Utc>, DateTime<Utc>, &str) {
    (
        session.last_turn_at.unwrap_or(session.updated_at),
        session.updated_at,
        session.id.as_str(),
    )
}

/// Keep the conversation's runtime identity and transcript, and record the
/// handoff in history so earlier accepted rounds stay visible to the lead.
async fn reuse_member_session(
    state: &AppState,
    parent: &Todo,
    candidate: &Session,
    mut work: agenta_protocol::MemberAssignment,
    title: String,
    prompt: &str,
) -> Result<Delegation, RpcError> {
    // delegation.create is dispatched under session_updates, so this reload
    // cannot interleave with another session write.
    let mut session = state
        .store
        .get_session(&candidate.id)
        .await
        .map_err(internal)?
        .ok_or_else(|| conflict("成员会话已不存在"))?;
    if !session
        .assignment
        .as_ref()
        .is_some_and(|work| work.is_closed())
    {
        return Err(conflict("这个会话的分工刚被修改，请重新确认后再复用"));
    }
    // Event counts can shrink after compaction. Capture the actual sequence
    // while session_updates excludes other writers, before queueing the handoff.
    work.reply_after_seq = Some(
        agenta_core::delegation::reply_boundary(&state.store, &session.id)
            .await
            .map_err(internal)?,
    );
    let backup = session.clone();
    if let Some(previous) = session.assignment.take() {
        session.assignment_history.push(*previous);
    }
    session.assignment = Some(Box::new(work));
    session.title = title.clone();
    session.last_turn_outcome = None;
    session.unread = false;
    // A completed conversation is reopened for this handoff, so it returns to
    // the idle state that accepts the new prompt.
    if session.status != SessionStatus::WaitingInput {
        agenta_core::session_decider::SessionDecider::apply(
            &mut session,
            agenta_core::session_decider::SessionCommand::RestoreIdle,
        )
        .map_err(crate::rpc::internal)?;
    }
    session.updated_at = Utc::now();
    state.store.save_session(&session).await.map_err(internal)?;
    state.broadcast(ServerEvent::SessionUpserted {
        session: session.clone(),
    });
    let delivered = crate::conversation_queue::enqueue(
        state,
        SendMessageParams {
            session_id: session.id.clone(),
            text: format!("--- 新分工：{title} ---\n\n{prompt}"),
            attachments: None,
        },
    )
    .await;
    if let Err(error) = delivered {
        // Restore only what the handoff changed, so runtime state written by
        // the failed delivery attempt survives.
        let mut restored = state
            .store
            .get_session(&candidate.id)
            .await
            .map_err(internal)?
            .unwrap_or_else(|| backup.clone());
        restored.assignment = backup.assignment.clone();
        restored.assignment_history = backup.assignment_history.clone();
        restored.title = backup.title.clone();
        restored.last_turn_outcome = backup.last_turn_outcome;
        restored.unread = backup.unread;
        agenta_core::session_decider::SessionDecider::apply(
            &mut restored,
            agenta_core::session_decider::SessionCommand::RestoreStatus(backup.status),
        )
        .map_err(internal)?;
        restored.updated_at = backup.updated_at;
        state.store.save_session(&restored).await.map_err(internal)?;
        state.broadcast(ServerEvent::SessionUpserted { session: restored });
        return Err(error);
    }
    let saved = state
        .store
        .get_session(&candidate.id)
        .await
        .map_err(internal)?
        .ok_or_else(|| conflict("成员会话已不存在"))?;
    let mut summary = agenta_core::delegation::assignment_summary(&state.store, parent, &saved)
        .await
        .map_err(internal)?;
    summary.reused_session = Some(true);
    Ok(summary)
}

pub(crate) async fn check_delegations(
    state: &AppState,
    params: CheckDelegationsParams,
) -> Result<Vec<Delegation>, RpcError> {
    let mut params = params;
    if params.assignment_id.is_none() && params.scope.is_none() {
        params.scope = Some(agenta_protocol::DelegationScope::All);
    }
    Ok(query_delegations(state, params).await?.items)
}

pub(crate) async fn query_delegations(
    state: &AppState,
    params: CheckDelegationsParams,
) -> Result<agenta_protocol::DelegationListResult, RpcError> {
    let scope = load_scope(state, &params.session_id).await?;
    let parent = require_todo(&scope)?;
    require_lead(state, &scope).await?;
    if params.message_offset.is_some() && params.assignment_id.is_none() {
        return Err(invalid_params("读取后续内容时请指定分工 ID"));
    }
    if params.limit.is_some_and(|limit| !(1..=50).contains(&limit)) {
        return Err(invalid_params("limit 必须在 1 到 50 之间"));
    }
    let opts = agenta_core::delegation::QueryOptions {
        scope: params.scope.unwrap_or_default(),
        limit: params.limit,
        assignment_id: params.assignment_id.as_deref(),
        message_offset: params.message_offset.unwrap_or_default(),
    };
    agenta_core::delegation::query_delegations(&state.store, parent, opts)
        .await
        .map_err(internal)
}

pub(crate) async fn steer_delegation(
    state: &AppState,
    params: SteerDelegationParams,
) -> Result<Delegation, RpcError> {
    use agenta_protocol::{DelegationSteerStatus, SessionStatus};

    let scope = load_scope(state, &params.session_id).await?;
    let parent = require_todo(&scope)?;
    require_lead(state, &scope).await?;
    let mut summary = delegation_summary(state, parent, &params.assignment_id).await?;
    if !summary.todo.status.is_open() {
        return Err(conflict("这个委派已经结束，不需要再推进"));
    }
    let session_id = summary
        .session_id
        .as_deref()
        .ok_or_else(|| conflict("这个委派没有可用的成员会话"))?;
    handoff_scope(state, session_id).await?;
    let message = params.message.trim();
    if message.is_empty() {
        return Err(invalid_params("请说明要成员怎么调整"));
    }
    // Queueing instead of rejecting a busy member keeps the lead's guidance in
    // order and lets it arrive after the current turn.
    if params.resume_failed && summary.assignment.is_none() {
        return Err(conflict("历史子 Todo 不支持原分工重试，请在原任务中处理"));
    }
    let queue = crate::conversation_queue::enqueue_member(
        state,
        params.resume_failed,
        agenta_protocol::SendMessageParams {
            session_id: session_id.to_owned(),
            text: message.to_string(),
            attachments: None,
        },
    )
    .await?;
    // enqueue appends under session_updates. An older entry may already be in flight.
    summary.steer_status = Some(if queue.paused {
        DelegationSteerStatus::Paused
    } else if queue
        .messages
        .last()
        .is_some_and(|last| queue.sending_id.as_ref() == Some(&last.id))
    {
        summary.session_status = Some(SessionStatus::Starting);
        DelegationSteerStatus::Sending
    } else {
        DelegationSteerStatus::Queued
    });
    Ok(summary)
}

async fn outstanding_assignments(
    state: &AppState,
    todo_id: &str,
) -> Result<Vec<Session>, RpcError> {
    let mut sessions = state
        .store
        .sessions_for_todo(todo_id)
        .await
        .map_err(internal)?;
    sessions.retain(|s| {
        s.status != agenta_protocol::SessionStatus::Archived
            && s.assignment.as_ref().is_some_and(|work| work.is_open())
    });
    Ok(sessions)
}

/// An agent's delivery requires explicit adoption even when the member is idle.
async fn ensure_assignments_reviewed(state: &AppState, todo_id: &str) -> Result<(), RpcError> {
    let outstanding = outstanding_assignments(state, todo_id).await?;
    let Some(session) = outstanding.first() else {
        return Ok(());
    };
    let mut error = match ensure_delegation_settled(state, todo_id, session, true).await {
        Ok(()) => conflict("成员结果尚未采纳"),
        Err(error) => error,
    };
    error.message = format!(
        "暂不能验收 Todo。{}（assignment_id={}）。请组长用 check_delegations 核对分工，\
         失败用 steer_delegation(resume_failed=true) 重试，或用 delegate(replaces_assignment_id=...) 改派。核实后用 accept_delegation 采纳，\
         接管或不再需要时用 cancel_delegation 结案。",
        error.message, session.id
    );
    Err(error)
}

/// Manual completion can override an unreviewed result once work has stopped.
pub(crate) async fn ensure_team_quiet(state: &AppState, todo_id: &str) -> Result<(), RpcError> {
    for session in outstanding_assignments(state, todo_id).await? {
        ensure_delegation_settled(state, todo_id, &session, false).await?;
    }
    Ok(())
}

async fn ensure_delegation_settled(
    state: &AppState,
    todo_id: &str,
    session: &Session,
    adopting: bool,
) -> Result<(), RpcError> {
    use agenta_protocol::{SessionStatus, SessionTurnOutcome};
    let session_id = &session.id;
    let runtime = &state.runtime_manager;
    if session.pending_approval.is_some()
        || session.status == SessionStatus::WaitingApproval
        || runtime.awaits_user_input(session_id).await
    {
        return Err(conflict("成员正在等待审批或回答，请先处理再验收"));
    }
    let queue = crate::conversation_queue::list(state, session_id).await?;
    if queue.sending_id.is_some() || !queue.messages.is_empty() {
        return Err(conflict(if queue.paused {
            "成员的消息队列已暂停，请先检查未发送的消息再验收"
        } else {
            "成员还有排队或发送中的消息，请等处理完成后再验收"
        }));
    }
    if adopting
        && (matches!(
            session.status,
            SessionStatus::Interrupted | SessionStatus::Failed
        ) || matches!(
            session.last_turn_outcome,
            Some(SessionTurnOutcome::Interrupted | SessionTurnOutcome::Failed)
        ))
    {
        return Err(conflict("成员上一轮已中断或失败，请先核对并完成任务再验收"));
    }
    if matches!(
        session.status,
        SessionStatus::Running | SessionStatus::Starting
    ) || session.turn_id.is_some()
        || (runtime.is_running(session_id).await
            && (!runtime.events_settled(session_id).await
                || runtime.interruptible_turn(session_id).await.is_some()))
    {
        return Err(conflict("成员当前回合还未结束，请等完成后再验收"));
    }
    // A previous reply can still be visible after a new turn clears its outcome.
    // Legacy child Todos may predate turn outcomes entirely.
    if adopting
        && session.assignment.is_some()
        && session.last_turn_outcome != Some(SessionTurnOutcome::Completed)
    {
        return Err(conflict("成员最近一轮尚未确认成功完成，请先核对分工再采纳"));
    }

    // Legacy child acceptance expires other obsolete actions. A shared
    // assignment must never discard another decision on the same Todo.
    for action in actions::pending_for_todo(&state.store, todo_id)
        .await
        .map_err(internal)?
    {
        if &action.session_id != session_id {
            continue;
        }
        if matches!(action.action, ApprovalAction::TodoComplete) {
            return Err(conflict("成员已提交验收申请，请等待审批结果"));
        }
        if session.assignment.is_some() {
            return Err(conflict("成员正在等待审批或回答，请先处理再验收"));
        }
    }

    // scheduler::start can deliver these replies even after a Todo closes.
    // Match its retry address and ignore timers, history and sibling sessions.
    let callbacks = sqlx::query_scalar::<_, String>(
        "SELECT key FROM event_queue WHERE target=? AND kind='start'
         AND state IN ('ready','leased','dispatching')
         AND COALESCE(json_extract(payload,'$.retrySessionId'),json_extract(payload,'$.sessionId'))=?",
    )
    .bind(format!("todo:{todo_id}"))
    .bind(session_id)
    .fetch_all(state.store.pool())
    .await
    .map_err(internal)?;
    for key in callbacks {
        let trigger = key.trim_start_matches("retry:");
        if trigger.starts_with("question:")
            || (trigger.starts_with("approval:")
                && !actions::is_obsolete_completion_callback(state.store.pool(), &key, todo_id)
                    .await
                    .map_err(internal)?)
        {
            return Err(conflict(
                "成员还有未送达的审批反馈或答复，请等处理完成后再验收",
            ));
        }
    }
    Ok(())
}

pub(crate) async fn accept_delegation(
    state: &AppState,
    params: AcceptDelegationParams,
) -> Result<Delegation, RpcError> {
    let scope = load_scope(state, &params.session_id).await?;
    let parent = require_todo(&scope)?;
    require_lead(state, &scope).await?;
    let mut summary = delegation_summary(state, parent, &params.assignment_id).await?;
    if !summary.todo.status.is_open() {
        return Err(conflict("这个委派已经结束，不能重复验收"));
    }
    let member_id = summary
        .session_id
        .as_deref()
        .ok_or_else(|| conflict("这个委派没有可用的成员会话"))?;
    let target = state
        .store
        .get_session(member_id)
        .await
        .map_err(internal)?
        .filter(|s| {
            s.todo_id.as_ref() == Some(&summary.todo.id)
                && s.status != agenta_protocol::SessionStatus::Archived
        })
        .ok_or_else(|| conflict("这个委派没有可用的成员会话"))?;
    ensure_delegation_settled(state, &summary.todo.id, &target, true).await?;
    if let Some(work) = &summary.assignment {
        if work.is_closed() {
            return Err(conflict("这份分工已采纳或取消，不能重复验收"));
        }
        if !target.assignment_history.is_empty() && summary.last_reply_seq.is_none() {
            return Err(conflict("成员尚未回复这份新分工，请先核对交付再采纳"));
        }
        if let Some(reason) = service::session_scope_block(&state.store, &target, parent)
            .await
            .map_err(internal)?
        {
            return Err(conflict(reason));
        }
        let (session, cancelled) = agenta_core::delegation::adopt(
            &state.store,
            &parent.id,
            member_id,
            params
                .note
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .or(summary.last_message.as_deref()),
            &scope.session.id,
            Utc::now(),
        )
        .await
        .map_err(invalid_params)?;
        for id in cancelled {
            state.broadcast(ServerEvent::RoutineRemoved { id });
        }
        summary.assignment = session.assignment.clone();
        state.broadcast(ServerEvent::SessionUpserted { session });
        return Ok(summary);
    }
    let (todo, expired) = agenta_core::delegation::accept(
        &state.store,
        &parent.id,
        &params.assignment_id,
        params.note.as_deref(),
        &scope.session.id,
        Utc::now(),
    )
    .await
    .map_err(internal)?;
    for action in expired {
        state.broadcast(ServerEvent::PendingActionUpserted { action });
    }
    // Acceptance is committed. Don't invite a duplicate decision on cleanup failure.
    match routines::delete_for_todo(&state.store, &todo.id).await {
        Ok(ids) => {
            for id in ids {
                state.broadcast(ServerEvent::RoutineRemoved { id });
            }
        }
        Err(error) => {
            tracing::warn!(%error, todo_id = %todo.id, "could not remove delegation follow-ups")
        }
    }
    state.broadcast(ServerEvent::TodoUpserted { todo: todo.clone() });
    summary.todo = todo;
    summary.pending_approval = None;
    Ok(summary)
}

/// Attach a PR the Agent created itself (for example with `gh pr create`).
pub(crate) async fn link_pull_request(
    state: &AppState,
    params: LinkPullRequestParams,
) -> Result<PullRequestLink, RpcError> {
    let scope = handoff_scope(state, &params.session_id).await?;
    let mut todo = require_todo(&scope)?.clone();
    let (repo, number) = match params.url.as_deref().map(str::trim) {
        Some(url) if !url.is_empty() => crate::pr_watch::parse_pull_request_url(url)
            .ok_or_else(|| invalid_params("这不是一个 GitHub PR 链接"))?,
        _ => {
            let repo = params
                .repo
                .as_deref()
                .map(str::trim)
                .filter(|repo| !repo.is_empty())
                .ok_or_else(|| invalid_params("请给出 PR 链接，或者仓库和编号"))?;
            let number = params
                .number
                .ok_or_else(|| invalid_params("请给出 PR 链接，或者仓库和编号"))?;
            (repo.to_string(), number)
        }
    };
    if !repo.contains('/') {
        return Err(invalid_params("仓库要写成 owner/repo"));
    }
    let link = PullRequestLink {
        url: format!("https://github.com/{repo}/pull/{number}"),
        repo,
        number,
        branch: None,
        state: PullRequestState::Open,
        review: PullRequestReview::None,
        failing_checks: Vec::new(),
        updated_at: Utc::now(),
    };
    crate::pr_watch::link(state, &mut todo, link.clone())
        .await
        .map_err(internal)?;
    Ok(link)
}

/// A deleted or archived Todo must not leave an actionable card behind.
pub(crate) async fn expire_for_todo(state: &AppState, todo_id: &str, reason: &str) {
    match actions::expire_for_todo(&state.store, todo_id, reason).await {
        Ok(expired) => {
            for action in expired {
                state.broadcast(ServerEvent::PendingActionUpserted { action });
            }
        }
        Err(error) => tracing::warn!(%error, todo_id, "could not expire pending actions"),
    }
}

pub(crate) async fn expire_for_session(state: &AppState, session_id: &str, reason: &str) {
    match actions::expire_for_session(&state.store, session_id, reason).await {
        Ok(expired) => {
            for action in expired {
                state.broadcast(ServerEvent::PendingActionUpserted { action });
            }
        }
        Err(error) => tracing::warn!(%error, session_id, "could not expire pending actions"),
    }
}
