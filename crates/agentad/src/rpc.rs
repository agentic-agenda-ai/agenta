use crate::state::AppState;
use agenta_core::service::{self, new_id};
use agenta_node::prepare_codex_home;
use agenta_protocol::*;
use agenta_runtime::RuntimeContext;
use chrono::Utc;
use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use std::path::Path;

#[cfg(test)]
mod tests;

pub async fn dispatch(
    state: &AppState,
    method: &str,
    params: Option<Value>,
) -> Result<Value, RpcError> {
    match method {
        "app.health" => Ok(json!({
            "ok": true,
            "version": env!("CARGO_PKG_VERSION"),
            "home": state.home.to_string_lossy(),
            "uptimeSecs": state.uptime_secs(),
        })),
        "app.bootstrap" => {
            let bootstrap = state.bootstrap().await.map_err(internal)?;
            to_value(bootstrap)
        }
        "app.completeOnboarding" => {
            let params: CompleteOnboardingParams = parse(params)?;
            service::complete_onboarding(&state.store, &params, &state.home.to_string_lossy())
                .await
                .map_err(internal)?;
            state.refresh_sources().await.map_err(internal)?;
            let bootstrap = state.bootstrap().await.map_err(internal)?;
            state.broadcast(ServerEvent::Bootstrap {
                bootstrap: bootstrap.clone(),
            });
            to_value(bootstrap)
        }
        "app.detectRuntimes" => {
            let runtimes = state.refresh_runtimes().await;
            to_value(runtimes)
        }
        "app.seedDemo" => {
            service::seed_demo(&state.store).await.map_err(internal)?;
            let bootstrap = state.bootstrap().await.map_err(internal)?;
            state.broadcast(ServerEvent::Bootstrap {
                bootstrap: bootstrap.clone(),
            });
            to_value(bootstrap)
        }
        "app.reset" => {
            let confirm = params
                .as_ref()
                .and_then(|value| value.get("confirm"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if !confirm {
                return Err(invalid_params("reset 需要 confirm: true"));
            }
            state.runtime_manager.stop_all().await;
            state.store.clear_all().await.map_err(internal)?;
            state.refresh_sources().await.map_err(internal)?;
            let bootstrap = state.bootstrap().await.map_err(internal)?;
            state.broadcast(ServerEvent::Bootstrap {
                bootstrap: bootstrap.clone(),
            });
            to_value(bootstrap)
        }
        "todo.list" => {
            let todos = state.store.list_todos().await.map_err(internal)?;
            to_value(todos)
        }
        "todo.create" => {
            let params: CreateTodoParams = parse(params)?;
            let todo = service::create_todo(&state.store, params)
                .await
                .map_err(internal)?;
            state.broadcast(ServerEvent::TodoUpserted { todo: todo.clone() });
            to_value(todo)
        }
        "todo.update" => {
            let params: UpdateTodoParams = parse(params)?;
            let todo = service::update_todo(&state.store, params)
                .await
                .map_err(internal)?;
            state.broadcast(ServerEvent::TodoUpserted { todo: todo.clone() });
            to_value(todo)
        }
        "todo.complete" => {
            let params: SetTodoDoneParams = parse(params)?;
            let todo = service::update_todo(
                &state.store,
                UpdateTodoParams {
                    id: params.id,
                    status: Some(if params.done {
                        TodoStatus::Done
                    } else {
                        TodoStatus::Ready
                    }),
                    progress: Some(if params.done { 100 } else { 0 }),
                    ..Default::default()
                },
            )
            .await
            .map_err(internal)?;
            state.broadcast(ServerEvent::TodoUpserted { todo: todo.clone() });
            to_value(todo)
        }
        "todo.delete" => {
            let params: DeleteTodoParams = parse(params)?;
            let sessions = state
                .store
                .session_ids_for_todo(&params.id)
                .await
                .map_err(internal)?;
            for session_id in sessions {
                let _ = state.runtime_manager.stop(&session_id).await;
            }
            state
                .store
                .delete_todo(&params.id)
                .await
                .map_err(internal)?;
            state.broadcast(ServerEvent::TodoRemoved { id: params.id });
            Ok(json!({"ok": true}))
        }
        "session.list" => {
            let params: ListSessionsParams = parse_or_default(params)?;
            let mut sessions = state.store.list_sessions().await.map_err(internal)?;
            if let Some(todo_id) = params.todo_id {
                sessions.retain(|session| session.todo_id.as_deref() == Some(todo_id.as_str()));
            }
            if !params.include_archived.unwrap_or(false) {
                sessions.retain(|session| session.status != SessionStatus::Archived);
            }
            to_value(sessions)
        }
        "session.create" => {
            let params: CreateSessionParams = parse(params)?;
            let session = create_session(state, params).await?;
            to_value(session)
        }
        "session.send" => {
            let params: SendMessageParams = parse(params)?;
            let session = state
                .store
                .get_session(&params.session_id)
                .await
                .map_err(internal)?
                .ok_or_else(|| not_found("会话不存在"))?;
            if session.status == SessionStatus::Archived {
                return Err(conflict("会话已归档"));
            }
            ensure_runtime_started(state, &session).await?;
            state
                .runtime_manager
                .send(&params.session_id, params.text)
                .await
                .map_err(internal)?;
            Ok(json!({"ok": true}))
        }
        "session.interrupt" => {
            let params: SessionIdParams = parse(params)?;
            state
                .runtime_manager
                .interrupt(&params.session_id)
                .await
                .map_err(internal)?;
            Ok(json!({"ok": true}))
        }
        "session.approve" => {
            let params: ApproveParams = parse(params)?;
            state
                .runtime_manager
                .approve(&params.session_id, params.approval_id, params.decision)
                .await
                .map_err(internal)?;
            Ok(json!({"ok": true}))
        }
        "session.events" => {
            let params: SessionEventsParams = parse(params)?;
            let session = state
                .store
                .get_session(&params.session_id)
                .await
                .map_err(internal)?
                .ok_or_else(|| not_found("会话不存在"))?;
            let events = state
                .store
                .list_events(&params.session_id, params.after_seq)
                .await
                .map_err(internal)?;
            to_value(SessionEventsResult { events, session })
        }
        "session.diff" => {
            let params: SessionIdParams = parse(params)?;
            let session = state
                .store
                .get_session(&params.session_id)
                .await
                .map_err(internal)?
                .ok_or_else(|| not_found("会话不存在"))?;
            let workspace = match session.workspace_id.as_deref() {
                Some(id) => state.store.get_workspace(id).await.map_err(internal)?,
                None => None,
            };
            let diff = state
                .worktrees
                .diff(&session, workspace.as_ref())
                .await
                .map_err(internal)?;
            to_value(diff)
        }
        "session.finish" => {
            let params: SessionFinishParams = parse(params)?;
            let session = state
                .store
                .get_session(&params.session_id)
                .await
                .map_err(internal)?
                .ok_or_else(|| not_found("会话不存在"))?;
            let workspace_id = session
                .workspace_id
                .as_deref()
                .ok_or_else(|| not_found("会话没有关联仓库"))?;
            let workspace = state
                .store
                .get_workspace(workspace_id)
                .await
                .map_err(internal)?
                .ok_or_else(|| not_found("工作区不存在"))?;
            let todo = match session.todo_id.as_deref() {
                Some(id) => state.store.get_todo(id).await.map_err(internal)?,
                None => None,
            };
            let result = state
                .worktrees
                .finish(&session, &workspace, todo.as_ref())
                .await
                .map_err(internal)?;
            to_value(result)
        }
        "session.promote" => {
            let params: SessionIdParams = parse(params)?;
            let todo = service::promote_session(&state.store, &params.session_id)
                .await
                .map_err(internal)?;
            let session = state
                .store
                .get_session(&params.session_id)
                .await
                .map_err(internal)?
                .ok_or_else(|| not_found("会话不存在"))?;
            state.broadcast(ServerEvent::TodoUpserted { todo: todo.clone() });
            state.broadcast(ServerEvent::SessionUpserted { session });
            to_value(todo)
        }
        "session.archive" => {
            let params: SessionIdParams = parse(params)?;
            let mut session = state
                .store
                .get_session(&params.session_id)
                .await
                .map_err(internal)?
                .ok_or_else(|| not_found("会话不存在"))?;
            let _ = state.runtime_manager.stop(&params.session_id).await;
            session.status = SessionStatus::Archived;
            session.updated_at = Utc::now();
            state.store.save_session(&session).await.map_err(internal)?;
            state.broadcast(ServerEvent::SessionUpserted {
                session: session.clone(),
            });
            to_value(session)
        }
        "workspace.list" => {
            let workspaces = state.store.list_workspaces().await.map_err(internal)?;
            to_value(workspaces)
        }
        "workspace.add" => {
            let params: AddWorkspaceParams = parse(params)?;
            let workspace = service::workspace_from_path(&params.path, &state.store)
                .await
                .map_err(internal)?;
            let workspace = state
                .store
                .register_workspace(&workspace)
                .await
                .map_err(internal)?;
            state.refresh_sources().await.map_err(internal)?;
            state.broadcast(ServerEvent::WorkspaceUpserted {
                workspace: workspace.clone(),
            });
            to_value(workspace)
        }
        "workspace.setDefaultGroup" => {
            let params: SetWorkspaceDefaultGroupParams = parse(params)?;
            state
                .store
                .get_workspace(&params.workspace_id)
                .await
                .map_err(internal)?
                .ok_or_else(|| not_found("仓库不存在"))?;
            if let Some(group_id) = params.group_id.as_deref() {
                let group = state
                    .store
                    .get_group(group_id)
                    .await
                    .map_err(internal)?
                    .ok_or_else(|| not_found("小组不存在"))?;
                if !group.allows_workspace(&params.workspace_id) {
                    return Err(invalid_params("小组无权访问此工作区"));
                }
            }
            let workspace = state
                .store
                .set_workspace_default_group(&params.workspace_id, params.group_id.as_deref())
                .await
                .map_err(internal)?
                .ok_or_else(|| not_found("工作区不存在"))?;
            state.broadcast(ServerEvent::WorkspaceUpserted {
                workspace: workspace.clone(),
            });
            to_value(workspace)
        }
        "workspace.remove" => {
            let id = params
                .as_ref()
                .and_then(|value| value.get("id"))
                .and_then(Value::as_str)
                .ok_or_else(|| invalid_params("缺少 workspace id"))?;
            state.store.delete_workspace(id).await.map_err(internal)?;
            state.refresh_sources().await.map_err(internal)?;
            let bootstrap = state.bootstrap().await.map_err(internal)?;
            state.broadcast(ServerEvent::Bootstrap {
                bootstrap: bootstrap.clone(),
            });
            to_value(bootstrap)
        }
        "inbox.list" => {
            let inbox = state.store.list_inbox().await.map_err(internal)?;
            to_value(inbox)
        }
        "inbox.act" => {
            let params: InboxActionParams = parse(params)?;
            if params.action == "reply" {
                let item = state
                    .store
                    .get_inbox(&params.id)
                    .await
                    .map_err(internal)?
                    .ok_or_else(|| not_found("收件箱条目不存在"))?;
                let text = params
                    .reply
                    .as_deref()
                    .map(str::trim)
                    .filter(|text| !text.is_empty())
                    .ok_or_else(|| invalid_params("回复内容不能为空"))?;
                crate::sources::reply_to_inbox(&item, text)
                    .await
                    .map_err(internal)?;
            }
            let item = service::apply_inbox_action(&state.store, params)
                .await
                .map_err(internal)?;
            state.broadcast(ServerEvent::InboxUpserted { item: item.clone() });
            to_value(item)
        }
        "router.suggest" => {
            let params: TriageParams = parse(params)?;
            let groups = state.store.list_groups().await.map_err(internal)?;
            let workspaces = state.store.list_workspaces().await.map_err(internal)?;
            let settings = state
                .store
                .settings(&state.home.to_string_lossy())
                .await
                .map_err(internal)?;
            let suggestion = agenta_orch::Router::suggest(
                &params.text,
                &groups,
                &workspaces,
                settings.default_group_id.as_deref(),
            );
            to_value(suggestion)
        }
        "agent.create" => {
            let params: CreateAgentParams = parse(params)?;
            let now = Utc::now();
            let name = params.name.trim().to_string();
            if name.is_empty() {
                return Err(invalid_params("Agent 名称不能为空"));
            }
            let agent = Agent {
                id: new_id(),
                avatar: name.chars().next().unwrap_or('A').to_string(),
                name,
                title: params.title.unwrap_or_else(|| "Agent".to_string()),
                description: params.description.unwrap_or_default(),
                color: "#30d158".to_string(),
                runtime: params.runtime,
                model: params.model,
                effort: params.effort.unwrap_or_default(),
                system_prompt: params.system_prompt.unwrap_or_default(),
                skills: params.skills.unwrap_or_default(),
                permissions: AgentPermissions::default(),
                bot: None,
                created_at: now,
                updated_at: now,
            };
            state.store.save_agent(&agent).await.map_err(internal)?;
            state.refresh_sources().await.map_err(internal)?;
            state.broadcast(ServerEvent::AgentUpserted {
                agent: agent.clone(),
            });
            to_value(agent)
        }
        "agent.updateBot" => {
            let params: UpdateAgentBotParams = parse(params)?;
            let mut agent = state
                .store
                .get_agent(&params.agent_id)
                .await
                .map_err(internal)?
                .ok_or_else(|| not_found("Agent 不存在"))?;
            if let Some(bot) = params.bot {
                if bot.lark_profile.trim().is_empty() {
                    return Err(invalid_params("飞书 Bot profile 不能为空"));
                }
                agent.bot = Some(bot);
            } else {
                agent.bot = None;
            }
            agent.updated_at = Utc::now();
            state.store.save_agent(&agent).await.map_err(internal)?;
            state.refresh_sources().await.map_err(internal)?;
            state.broadcast(ServerEvent::AgentUpserted {
                agent: agent.clone(),
            });
            to_value(agent)
        }
        "group.create" => {
            let params: CreateGroupParams = parse(params)?;
            let now = Utc::now();
            let group = Group {
                id: new_id(),
                name: params.name,
                emoji: params.emoji.unwrap_or_else(|| "👥".to_string()),
                color: "#bf5af2".to_string(),
                description: params.description.unwrap_or_default(),
                lead_agent_id: params.lead_agent_id.clone(),
                granted_skills: params.granted_skills.unwrap_or_default(),
                allowed_workspace_ids: params.allowed_workspace_ids.unwrap_or_default(),
                rules: vec!["组长负责拆解、派活和验收。".to_string()],
                created_at: now,
                updated_at: now,
            };
            state.store.save_group(&group).await.map_err(internal)?;
            let lead = Membership {
                id: new_id(),
                agent_id: params.lead_agent_id,
                group_id: group.id.clone(),
                role: MembershipRole::Lead,
                duty: "组长：拆解、执行、验收".to_string(),
                extra_skills: Vec::new(),
            };
            state.store.save_membership(&lead).await.map_err(internal)?;
            for member_id in params.member_ids.unwrap_or_default() {
                let membership = Membership {
                    id: new_id(),
                    agent_id: member_id,
                    group_id: group.id.clone(),
                    role: MembershipRole::Member,
                    duty: "成员".to_string(),
                    extra_skills: Vec::new(),
                };
                state
                    .store
                    .save_membership(&membership)
                    .await
                    .map_err(internal)?;
            }
            state.broadcast(ServerEvent::GroupUpserted {
                group: group.clone(),
            });
            to_value(group)
        }
        "settings.update" => {
            let params: UpdateSettingsParams = parse(params)?;
            let mut settings = state
                .store
                .settings(&state.home.to_string_lossy())
                .await
                .map_err(internal)?;
            if let Some(value) = params.default_agent_id {
                settings.default_agent_id = Some(value);
            }
            if let Some(value) = params.default_group_id {
                settings.default_group_id = Some(value);
            }
            if let Some(value) = params.router_agent_id {
                settings.router_agent_id = Some(value);
            }
            if let Some(value) = params.default_workspace_id {
                settings.default_workspace_id = Some(value);
            }
            if let Some(value) = params.theme {
                settings.theme = value;
            }
            if let Some(value) = params.capture_shortcut {
                settings.capture_shortcut = value;
            }
            state
                .store
                .save_settings(&settings)
                .await
                .map_err(internal)?;
            state.refresh_sources().await.map_err(internal)?;
            state.broadcast(ServerEvent::SettingsUpdated {
                settings: settings.clone(),
            });
            to_value(settings)
        }
        "runtime.models" => {
            let params: RuntimeModelsParams = parse(params)?;
            let runtimes = state.runtimes.read().await;
            let runtime = runtimes
                .iter()
                .find(|runtime| runtime.kind == params.runtime)
                .ok_or_else(|| not_found("运行时不存在"))?;
            to_value(runtime.models.clone())
        }
        other => Err(RpcError {
            code: -32601,
            message: format!("未知方法：{other}"),
            data: None,
        }),
    }
}

async fn create_session(
    state: &AppState,
    params: CreateSessionParams,
) -> Result<Session, RpcError> {
    let settings = state
        .store
        .settings(&state.home.to_string_lossy())
        .await
        .map_err(internal)?;
    let todo = match params.todo_id.as_deref() {
        Some(todo_id) => Some(
            state
                .store
                .get_todo(todo_id)
                .await
                .map_err(internal)?
                .ok_or_else(|| not_found("Todo 不存在"))?,
        ),
        None => None,
    };
    let group_id = params.group_id.or_else(|| match &todo {
        Some(todo) => todo.group_id.clone(),
        None => settings.default_group_id,
    });
    let group = match group_id.as_deref() {
        Some(id) => Some(
            state
                .store
                .get_group(id)
                .await
                .map_err(internal)?
                .ok_or_else(|| not_found("小组不存在"))?,
        ),
        None => None,
    };
    let memberships = if group.is_some() {
        state.store.list_memberships().await.map_err(internal)?
    } else {
        Vec::new()
    };
    let membership = |agent_id: &str| {
        memberships.iter().find(|membership| {
            membership.agent_id == agent_id && Some(&membership.group_id) == group_id.as_ref()
        })
    };
    let agent_id = if let Some(id) = params.agent_id.as_deref() {
        Some(id)
    } else if let Some(todo) = &todo {
        // A launch override to another group selects that group's lead unless
        // the request also names an Agent.
        let saved_id = todo
            .assignee_agent_id
            .as_deref()
            .filter(|_| todo.group_id == group_id);
        let lead_id = group.as_ref().map(|group| group.lead_agent_id.as_str());
        match (saved_id, lead_id) {
            (Some(saved_id), Some(lead_id)) => {
                let honor_saved = todo.assignee_is_explicit
                    || saved_id == lead_id
                    || membership(saved_id).is_some()
                    || crate::sources::has_legacy_direct_assignee(&state.store, todo, saved_id)
                        .await
                        .map_err(internal)?;
                Some(if honor_saved { saved_id } else { lead_id })
            }
            _ => saved_id.or(lead_id),
        }
    } else {
        None
    }
    .or(settings.default_agent_id.as_deref())
    .ok_or_else(|| invalid_params("还没有默认 Agent，请先完成引导"))?;
    let agent = state
        .store
        .get_agent(agent_id)
        .await
        .map_err(internal)?
        .ok_or_else(|| not_found("Agent 不存在"))?;
    let membership_id = membership(agent_id).map(|membership| membership.id.clone());

    let saved_workspace_id = params
        .workspace_id
        .as_deref()
        .or_else(|| todo.as_ref()?.workspace_ids.first().map(String::as_str));
    let default_workspace_id = settings.default_workspace_id.as_deref().filter(|id| {
        // An unbound Todo can run in scratch when its group cannot use the default.
        todo.is_none() || group.as_ref().is_none_or(|group| group.allows_workspace(id))
    });
    let (workspace, cwd_override) = resolve_session_workspace(
        state,
        group.as_ref(),
        saved_workspace_id,
        default_workspace_id,
        params.cwd,
    )
    .await?;
    let session_id = new_id();
    let worktree = if cwd_override.is_none() && todo.is_some() {
        state
            .worktrees
            .ensure(workspace.as_ref(), todo.as_ref(), &session_id)
            .await
            .map_err(internal)?
    } else {
        let cwd = cwd_override
            .or_else(|| workspace.as_ref().map(|workspace| workspace.path.clone()))
            .unwrap_or_else(|| {
                state
                    .home
                    .join("scratch")
                    .join(&session_id)
                    .to_string_lossy()
                    .to_string()
            });
        tokio::fs::create_dir_all(&cwd).await.map_err(internal)?;
        agenta_node::WorktreeInfo {
            path: cwd,
            branch: None,
            is_worktree: false,
        }
    };
    let cwd = worktree.path.clone();
    let codex_home = state.home.join("runtimes/codex").join(&agent.id);
    if agent.runtime == RuntimeKind::Codex {
        prepare_codex_home(&state.codex_source_home, &codex_home, &agent.skills)
            .await
            .map_err(internal)?;
    }
    let now = Utc::now();
    let title = params
        .title
        .or_else(|| todo.as_ref().map(|todo| todo.title.clone()))
        .unwrap_or_else(|| "新会话".to_string());
    let session = Session {
        id: session_id,
        todo_id: todo.as_ref().map(|todo| todo.id.clone()),
        agent_id: agent.id.clone(),
        group_id,
        membership_id,
        workspace_id: workspace.as_ref().map(|workspace| workspace.id.clone()),
        worktree_path: Some(cwd.clone()),
        branch: worktree.branch,
        runtime: agent.runtime,
        model: agent.model.clone(),
        effort: agent.effort,
        status: SessionStatus::Starting,
        title,
        native_session_id: None,
        turn_id: None,
        pending_approval: None,
        unread: false,
        event_count: 0,
        created_at: now,
        updated_at: now,
        last_event_at: None,
    };
    state.store.save_session(&session).await.map_err(internal)?;
    state.broadcast(ServerEvent::SessionUpserted {
        session: session.clone(),
    });

    let context = RuntimeContext {
        session_id: session.id.clone(),
        agent,
        todo,
        workspace,
        cwd,
        codex_home,
        agenta_home: state.home.clone(),
        resume_session_id: None,
        send_initial_prompt: true,
    };
    if let Err(error) = state.runtime_manager.start(context).await {
        let mut failed = session.clone();
        failed.status = SessionStatus::Failed;
        failed.updated_at = Utc::now();
        state.store.save_session(&failed).await.map_err(internal)?;
        state.broadcast(ServerEvent::SessionUpserted { session: failed });
        return Err(internal(error));
    }
    Ok(session)
}

async fn resolve_session_workspace(
    state: &AppState,
    group: Option<&Group>,
    workspace_id: Option<&str>,
    default_workspace_id: Option<&str>,
    cwd: Option<String>,
) -> Result<(Option<Workspace>, Option<String>), RpcError> {
    let restricted = group.filter(|group| !group.allowed_workspace_ids.is_empty());
    let mut workspace = match workspace_id {
        Some(id) => Some(
            state
                .store
                .get_workspace(id)
                .await
                .map_err(internal)?
                .ok_or_else(|| not_found("工作区不存在"))?,
        ),
        None if cwd.is_some() && restricted.is_some() => None,
        None => match default_workspace_id {
            Some(id) => state.store.get_workspace(id).await.map_err(internal)?,
            None => None,
        },
    };
    let Some(group) = restricted else {
        return Ok((workspace, cwd));
    };
    if let Some(workspace) = &workspace {
        if !group.allows_workspace(&workspace.id) {
            return Err(invalid_params("小组无权访问此工作区"));
        }
    }
    let Some(cwd) = cwd else {
        return Ok((workspace, None));
    };

    // A caller-supplied cwd must satisfy the same workspace policy. Resolve
    // symlinks before comparing paths so a cwd cannot escape via a symlink.
    let path = tokio::fs::canonicalize(&cwd)
        .await
        .map_err(|_| invalid_params("工作目录不存在或无法解析"))?;
    if workspace.is_none() {
        workspace = state
            .store
            .list_workspaces()
            .await
            .map_err(internal)?
            .into_iter()
            .filter(|workspace| path.starts_with(&workspace.path))
            .max_by_key(|workspace| Path::new(&workspace.path).components().count());
    }
    if !workspace.as_ref().is_some_and(|workspace| {
        group.allows_workspace(&workspace.id) && path.starts_with(&workspace.path)
    }) {
        return Err(invalid_params("工作目录不在小组可访问的工作区内"));
    }
    Ok((workspace, Some(path.to_string_lossy().into_owned())))
}

async fn ensure_runtime_started(state: &AppState, session: &Session) -> Result<(), RpcError> {
    if state.runtime_manager.is_running(&session.id).await {
        return Ok(());
    }
    let agent = state
        .store
        .get_agent(&session.agent_id)
        .await
        .map_err(internal)?
        .ok_or_else(|| not_found("Agent 不存在"))?;
    let todo = match session.todo_id.as_deref() {
        Some(todo_id) => state.store.get_todo(todo_id).await.map_err(internal)?,
        None => None,
    };
    let workspace = match session.workspace_id.as_deref() {
        Some(workspace_id) => state
            .store
            .get_workspace(workspace_id)
            .await
            .map_err(internal)?,
        None => None,
    };
    let cwd = session.worktree_path.clone().unwrap_or_else(|| {
        state
            .home
            .join("scratch")
            .join(&session.id)
            .to_string_lossy()
            .to_string()
    });
    tokio::fs::create_dir_all(&cwd).await.map_err(internal)?;
    let codex_home = state.home.join("runtimes/codex").join(&agent.id);
    if agent.runtime == RuntimeKind::Codex {
        prepare_codex_home(&state.codex_source_home, &codex_home, &agent.skills)
            .await
            .map_err(internal)?;
    }
    state
        .runtime_manager
        .start(RuntimeContext {
            session_id: session.id.clone(),
            agent,
            todo,
            workspace,
            cwd,
            codex_home,
            agenta_home: state.home.clone(),
            resume_session_id: session.native_session_id.clone(),
            send_initial_prompt: false,
        })
        .await
        .map_err(internal)?;
    Ok(())
}

fn parse<T: DeserializeOwned>(params: Option<Value>) -> Result<T, RpcError> {
    let value = params.unwrap_or_else(|| json!({}));
    serde_json::from_value(value).map_err(|error| invalid_params(error.to_string()))
}

fn parse_or_default<T: DeserializeOwned + Default>(params: Option<Value>) -> Result<T, RpcError> {
    match params {
        Some(Value::Null) | None => Ok(T::default()),
        Some(value) => {
            serde_json::from_value(value).map_err(|error| invalid_params(error.to_string()))
        }
    }
}

fn to_value<T: serde::Serialize>(value: T) -> Result<Value, RpcError> {
    serde_json::to_value(value).map_err(internal)
}

fn invalid_params(message: impl ToString) -> RpcError {
    RpcError {
        code: -32602,
        message: message.to_string(),
        data: None,
    }
}

fn not_found(message: impl ToString) -> RpcError {
    RpcError {
        code: -32004,
        message: message.to_string(),
        data: None,
    }
}

fn conflict(message: impl ToString) -> RpcError {
    RpcError {
        code: -32009,
        message: message.to_string(),
        data: None,
    }
}

fn internal(error: impl std::fmt::Display) -> RpcError {
    RpcError {
        code: -32000,
        message: error.to_string(),
        data: None,
    }
}
