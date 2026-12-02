//! Session-scoped tools an Agent calls through its MCP server.
//!
//! Everything here is addressed by the session id the daemon injected into the
//! MCP process, so an Agent cannot act on another Agent's Todo. The daemon
//! owns the clock, the Todo state and the credentials.
use crate::{
    rpc::{conflict, internal, invalid_params, not_found},
    state::AppState,
};
use agenta_core::{actions, automation, memory, routines, service};
use agenta_protocol::{
    AcceptDelegationParams, Agent, ApprovalAction, CancelFollowupParams, CheckDelegationsParams,
    CreateTodoFromSessionParams, CreateTodoParams, DelegateParams, Delegation, DeleteMemoryParams,
    DeliveryDestination, Group,
    LinkPullRequestParams,
    ListMemoriesParams, Memory, MemoryScope, PendingAction, PendingActionStatus,
    PullRequestLink, PullRequestReview, PullRequestState, RecallParams, RememberParams,
    RequestApprovalParams, ResolveActionParams, Routine, RpcError, ScheduleFollowupParams,
    ServerEvent, Session, SourceKind, SourceRef, SteerDelegationParams, Todo, TodoStatus,
    UpdateTodoParams,
};
use chrono::{Duration, Utc};
use serde_json::json;

const APPROVAL_REASON: &str = "等待批准：";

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

pub(crate) async fn schedule_followup(
    state: &AppState,
    params: ScheduleFollowupParams,
) -> Result<Routine, RpcError> {
    let scope = load_scope(state, &params.session_id).await?;
    let todo = require_todo(&scope)?;
    if !todo.status.is_open() {
        return Err(conflict("Todo 已完成或归档，不再安排跟进"));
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
    Ok(cancelled.len())
}

fn resolve_scope_id(
    scope: &SessionScope,
    requested: MemoryScope,
) -> Result<(MemoryScope, String), RpcError> {
    match requested {
        MemoryScope::Todo => Ok((
            MemoryScope::Todo,
            require_todo(scope)?.id.clone(),
        )),
        MemoryScope::Group => Ok((
            MemoryScope::Group,
            scope
                .session
                .group_id
                .clone()
                .ok_or_else(|| conflict("这段对话不属于任何小组"))?,
        )),
        MemoryScope::Agent => Ok((MemoryScope::Agent, scope.session.agent_id.clone())),
    }
}

pub(crate) async fn remember(
    state: &AppState,
    params: RememberParams,
) -> Result<Memory, RpcError> {
    let scope = load_scope(state, &params.session_id).await?;
    // A Todo-scoped memory is the default because that is what the next
    // follow-up needs; personal notes must be asked for explicitly.
    let requested = params.scope.unwrap_or(MemoryScope::Todo);
    let (scope, scope_id) = resolve_scope_id(&scope, requested)?;
    let memory = memory::remember(
        &state.store,
        scope,
        &scope_id,
        &params.content,
        Some(&params.session_id),
        Utc::now(),
    )
    .await
    .map_err(invalid_params)?;
    state.broadcast(ServerEvent::MemoryUpserted {
        memory: memory.clone(),
    });
    Ok(memory)
}

pub(crate) async fn recall(state: &AppState, params: RecallParams) -> Result<Vec<Memory>, RpcError> {
    let scope = load_scope(state, &params.session_id).await?;
    let mut scopes = Vec::new();
    let wanted = params.scope;
    for candidate in [MemoryScope::Todo, MemoryScope::Group, MemoryScope::Agent] {
        if wanted.is_some_and(|wanted| wanted != candidate) {
            continue;
        }
        if let Ok((scope, id)) = resolve_scope_id(&scope, candidate) {
            scopes.push((scope, id));
        }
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
    match action {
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
/// workspaces follow the current Todo so the new work stays in context.
pub(crate) async fn create_todo(
    state: &AppState,
    params: CreateTodoFromSessionParams,
) -> Result<Todo, RpcError> {
    let scope = load_scope(state, &params.session_id).await?;
    let parent = require_todo(&scope)?;
    let title = params.title.trim();
    if title.is_empty() {
        return Err(invalid_params("Todo 标题不能为空"));
    }
    // A loop that keeps "finding" work is a real failure mode. The count lives
    // in the store so a restarted bridge cannot reset it.
    let created: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM entities WHERE kind='todo'
         AND json_extract(data,'$.source.kind')='agent'
         AND json_extract(data,'$.source.externalId')=?",
    )
    .bind(&parent.id)
    .fetch_one(state.store.pool())
    .await
    .map_err(internal)?;
    if created >= MAX_AGENT_TODOS {
        return Err(conflict("这个 Todo 下已经由 Agent 创建了 5 个 Todo，先处理已有的"));
    }
    let todo = service::create_todo(
        &state.store,
        CreateTodoParams {
            title: title.to_string(),
            description: params.detail,
            due_at: params.due_at,
            group_id: parent.group_id.clone(),
            workspace_ids: Some(parent.workspace_ids.clone()),
            source: Some(SourceRef {
                kind: SourceKind::Agent,
                label: "Agent 创建".into(),
                url: None,
                external_id: Some(parent.id.clone()),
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

pub(crate) async fn request_approval(
    state: &AppState,
    params: RequestApprovalParams,
) -> Result<PendingAction, RpcError> {
    let scope = load_scope(state, &params.session_id).await?;
    let todo = require_todo(&scope)?;
    validate_action(todo, &params.action)?;
    let action = actions::request(
        &state.store,
        &scope.session.id,
        Some(&todo.id),
        &params.title,
        &params.detail,
        &params.action,
        Utc::now(),
    )
    .await
    .map_err(invalid_params)?;
    let reason = format!("{APPROVAL_REASON}{}", action.title);
    // Keep an unrelated "needs me" reason: the person still owes that answer,
    // and the outcome message waits until the Todo can run again.
    let already_other = todo.status == TodoStatus::NeedsMe
        && todo
            .needs_me_reason
            .as_deref()
            .is_some_and(|current| !current.starts_with(APPROVAL_REASON));
    if !already_other {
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

/// Execute an approved action that is a local write. Anything that leaves the
/// machine goes through the delivery queue instead.
async fn execute(state: &AppState, action: &PendingAction) -> Result<String, String> {
    match &action.action {
        ApprovalAction::TodoComplete => {
            let Some(todo_id) = action.todo_id.as_deref() else {
                return Err("待批准动作缺少 Todo".to_string());
            };
            let updated = service::update_todo(
                &state.store,
                UpdateTodoParams {
                    id: todo_id.to_string(),
                    status: Some(TodoStatus::Done),
                    progress: Some(100),
                    ..Default::default()
                },
            )
            .await
            .map_err(|error| error.to_string())?;
            state.broadcast(ServerEvent::TodoUpserted { todo: updated });
            Ok("Todo 已标记为完成".to_string())
        }
        ApprovalAction::LarkReply { .. } => {
            Err("飞书回复由投递队列执行".to_string())
        }
        ApprovalAction::GithubComment { .. } => {
            Err("GitHub 评论由投递队列执行".to_string())
        }
    }
}

struct LarkTarget {
    profile: String,
    message_id: String,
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
        agenta_core::outbox::NewDelivery {
            destination: DeliveryDestination::Lark,
            target: target.message_id.clone(),
            kind: "lark_reply".to_string(),
            payload: json!({
                "profile": target.profile,
                "messageId": target.message_id,
                "text": text,
                "actionId": action.id,
            }),
            idempotency_key: format!("action:{}", action.id),
            // A reply the person just approved is not held by quiet hours.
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
        clear_approval_reason(state, &todo_id, &action.title).await;
        let closed = state
            .store
            .get_todo(&todo_id)
            .await
            .ok()
            .flatten()
            .is_some_and(|todo| !todo.status.is_open());
        let prompt = match action.status {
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
    }
    Ok(action)
}

pub(crate) async fn resolve_action(
    state: &AppState,
    params: ResolveActionParams,
) -> Result<PendingAction, RpcError> {
    let claimed = actions::resolve(&state.store, &params.id, &params.decision, Utc::now())
        .await
        .map_err(conflict)?;
    if claimed.status == PendingActionStatus::Rejected {
        return settle_action(state, claimed, "用户拒绝了此操作", false).await;
    }
    if let ApprovalAction::LarkReply { text } = claimed.action.clone() {
        return queue_lark_reply(state, claimed, &text).await;
    }
    if let ApprovalAction::GithubComment { url, body } = claimed.action.clone() {
        return queue_github_comment(state, claimed, &url, &body).await;
    }
    let (result, failed) = match execute(state, &claimed).await {
        Ok(result) => (result, false),
        Err(error) => (format!("执行失败：{error}"), true),
    };
    settle_action(state, claimed, &result, failed).await
}

async fn clear_approval_reason(state: &AppState, todo_id: &str, title: &str) {
    let Ok(Some(todo)) = state.store.get_todo(todo_id).await else {
        return;
    };
    let expected = format!("{APPROVAL_REASON}{title}");
    if todo.needs_me_reason.as_deref() != Some(expected.as_str()) {
        return;
    }
    let Ok(updated) = service::update_todo(
        &state.store,
        UpdateTodoParams {
            id: todo_id.to_string(),
            clear_needs_me: Some(true),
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
const MAX_CHILDREN: usize = 6;

async fn require_lead(state: &AppState, scope: &SessionScope) -> Result<Group, RpcError> {
    let group_id = scope
        .session
        .group_id
        .clone()
        .ok_or_else(|| conflict("这段对话不属于任何小组，无法委派"))?;
    let group = state
        .store
        .get_group(&group_id)
        .await
        .map_err(internal)?
        .ok_or_else(|| not_found("小组不存在"))?;
    if group.lead_agent_id != scope.session.agent_id {
        return Err(conflict("只有组长可以委派、检查和验收成员的任务"));
    }
    Ok(group)
}

/// Resolve a member by name or id inside the lead's own group.
async fn resolve_member(
    state: &AppState,
    group: &Group,
    wanted: &str,
    lead_id: &str,
) -> Result<Agent, RpcError> {
    let wanted = wanted.trim();
    if wanted.is_empty() {
        return Err(invalid_params("请说明要委派给谁"));
    }
    let memberships = state.store.list_memberships().await.map_err(internal)?;
    for membership in memberships
        .into_iter()
        .filter(|membership| membership.group_id == group.id)
    {
        let Some(agent) = state
            .store
            .get_agent(&membership.agent_id)
            .await
            .map_err(internal)?
        else {
            continue;
        };
        if agent.id == wanted || agent.name.eq_ignore_ascii_case(wanted) {
            if agent.id == lead_id {
                return Err(invalid_params("不能把任务委派给组长自己"));
            }
            return Ok(agent);
        }
    }
    Err(invalid_params(format!("小组里没有叫「{wanted}」的成员")))
}

fn clamp_chars(value: &str, limit: usize) -> String {
    match value.char_indices().nth(limit) {
        Some((index, _)) => value[..index].trim_end().to_string(),
        None => value.trim().to_string(),
    }
}

async fn delegation_summary(
    state: &AppState,
    parent_id: &str,
    todo_id: &str,
) -> Result<Delegation, RpcError> {
    agenta_core::delegation::summaries(&state.store, parent_id)
        .await
        .map_err(internal)?
        .into_iter()
        .find(|summary| summary.todo.id == todo_id)
        .ok_or_else(|| not_found("找不到这个被委派的 Todo"))
}

pub(crate) async fn delegate(
    state: &AppState,
    params: DelegateParams,
) -> Result<Delegation, RpcError> {
    let scope = load_scope(state, &params.session_id).await?;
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
    if existing.len() >= MAX_CHILDREN {
        return Err(conflict(format!(
            "这个 Todo 已经委派了 {MAX_CHILDREN} 个任务，先验收或删掉一些"
        )));
    }
    let member = resolve_member(state, &group, &params.agent, &scope.session.agent_id).await?;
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
    let workspace_ids = match params.workspace_id.clone() {
        Some(id) => {
            if !group.allows_workspace(&id) {
                return Err(conflict("这个小组没有该工作区的权限"));
            }
            vec![id]
        }
        None => parent
            .workspace_ids
            .iter()
            .filter(|id| group.allows_workspace(id))
            .cloned()
            .collect(),
    };
    let temporary_workspace = workspace_ids.is_empty();
    let child = service::create_todo(
        &state.store,
        agenta_protocol::CreateTodoParams {
            title: title.clone(),
            description: Some(prompt.to_string()),
            status: Some(TodoStatus::InProgress),
            group_id: Some(group.id.clone()),
            assignee_agent_id: Some(member.id.clone()),
            workspace_ids: Some(workspace_ids),
            temporary_workspace: Some(temporary_workspace),
            parent_id: Some(parent.id.clone()),
            ..Default::default()
        },
    )
    .await
    .map_err(invalid_params)?;
    let session = match crate::rpc::create_session_locked(
        state,
        agenta_protocol::CreateSessionParams {
            todo_id: Some(child.id.clone()),
            agent_id: Some(member.id.clone()),
            group_id: Some(group.id.clone()),
            initial_prompt: Some(prompt.to_string()),
            ..Default::default()
        },
        agenta_core::new_id(),
    )
    .await
    {
        Ok(session) => session,
        Err(error) => {
            // A Todo without a session looks like work in progress that never
            // started; drop it so a retry does not leave duplicates behind.
            let _ = state.store.delete_todo(&child.id).await;
            return Err(error);
        }
    };
    state.broadcast(ServerEvent::TodoUpserted {
        todo: child.clone(),
    });
    Ok(Delegation {
        agent_name: member.name,
        session_id: Some(session.id),
        session_status: Some(session.status),
        last_message: None,
        pending_approval: None,
        todo: child,
    })
}

pub(crate) async fn check_delegations(
    state: &AppState,
    params: CheckDelegationsParams,
) -> Result<Vec<Delegation>, RpcError> {
    let scope = load_scope(state, &params.session_id).await?;
    let parent = require_todo(&scope)?;
    require_lead(state, &scope).await?;
    let summaries = agenta_core::delegation::summaries(&state.store, &parent.id)
        .await
        .map_err(internal)?;
    match params.todo_id {
        Some(todo_id) => Ok(summaries
            .into_iter()
            .filter(|summary| summary.todo.id == todo_id)
            .collect()),
        None => Ok(summaries),
    }
}

pub(crate) async fn steer_delegation(
    state: &AppState,
    params: SteerDelegationParams,
) -> Result<Delegation, RpcError> {
    let scope = load_scope(state, &params.session_id).await?;
    let parent = require_todo(&scope)?;
    require_lead(state, &scope).await?;
    let child = state
        .store
        .get_todo(&params.todo_id)
        .await
        .map_err(internal)?
        .filter(|todo| todo.parent_id.as_deref() == Some(parent.id.as_str()))
        .ok_or_else(|| not_found("这个 Todo 不是当前 Todo 委派出去的"))?;
    if !child.status.is_open() {
        return Err(conflict("这个委派已经结束，不需要再推进"));
    }
    let sessions = state
        .store
        .sessions_for_todo(&child.id)
        .await
        .map_err(internal)?;
    let session = sessions
        .iter()
        .filter(|session| session.status != agenta_protocol::SessionStatus::Archived)
        .max_by_key(|session| session.created_at)
        .ok_or_else(|| conflict("这个委派还没有会话"))?;
    let message = params.message.trim();
    if message.is_empty() {
        return Err(invalid_params("请说明要成员怎么调整"));
    }
    // Queueing instead of rejecting a busy member keeps the lead's guidance in
    // order and lets it arrive after the current turn.
    crate::conversation_queue::enqueue(
        state,
        agenta_protocol::SendMessageParams {
            session_id: session.id.clone(),
            text: message.to_string(),
            attachments: None,
        },
    )
    .await?;
    delegation_summary(state, &parent.id, &child.id).await
}

pub(crate) async fn accept_delegation(
    state: &AppState,
    params: AcceptDelegationParams,
) -> Result<Delegation, RpcError> {
    let scope = load_scope(state, &params.session_id).await?;
    let parent = require_todo(&scope)?;
    require_lead(state, &scope).await?;
    let (todo, memory) = agenta_core::delegation::accept(
        &state.store,
        &parent.id,
        &params.todo_id,
        params.note.as_deref(),
        &scope.session.id,
        Utc::now(),
    )
    .await
    .map_err(invalid_params)?;
    expire_for_todo(state, &todo.id, "组长已验收，这个批准不再需要").await;
    state.broadcast(ServerEvent::TodoUpserted { todo: todo.clone() });
    state.broadcast(ServerEvent::MemoryUpserted { memory });
    delegation_summary(state, &parent.id, &todo.id).await
}

/// Attach a PR the Agent created itself (for example with `gh pr create`).
pub(crate) async fn link_pull_request(
    state: &AppState,
    params: LinkPullRequestParams,
) -> Result<PullRequestLink, RpcError> {
    let scope = load_scope(state, &params.session_id).await?;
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
