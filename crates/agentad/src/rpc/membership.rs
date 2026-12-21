use super::*;
use serde::Deserialize;
use std::collections::HashSet;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GroupMemberActionParams {
    group_id: Id,
    agent_id: Id,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CloneAgentParams {
    agent_id: Id,
    #[serde(default)]
    name: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CloneGroupParams {
    group_id: Id,
    #[serde(default)]
    name: Option<String>,
}

pub(super) async fn handle(
    state: &AppState,
    method: &str,
    params: Option<Value>,
) -> Result<Value, RpcError> {
    match method {
        "group.setLead" => set_lead(state, parse(params)?).await,
        "group.removeMember" => remove_member(state, parse(params)?).await,
        "agent.clone" => clone_agent(state, parse(params)?).await,
        "group.clone" => clone_group(state, parse(params)?).await,
        _ => Err(invalid_params(format!("未知的方法：{method}"))),
    }
}

async fn set_lead(state: &AppState, params: GroupMemberActionParams) -> Result<Value, RpcError> {
    let mut group = state
        .store
        .get_group(&params.group_id)
        .await
        .map_err(internal)?
        .ok_or_else(|| not_found("小组不存在"))?;
    let agent = state
        .store
        .get_agent(&params.agent_id)
        .await
        .map_err(internal)?
        .ok_or_else(|| not_found("组长 Agent 不存在"))?;
    if agent.archived {
        return Err(conflict("已归档的 Agent 不能设为组长"));
    }
    let mut memberships: Vec<Membership> = state
        .store
        .list_memberships()
        .await
        .map_err(internal)?
        .into_iter()
        .filter(|membership| membership.group_id == group.id)
        .collect();
    agenta_core::store::lifecycle::handover(&mut group, &mut memberships, &params.agent_id);
    state
        .store
        .save_roster(&group, &memberships, &[])
        .await
        .map_err(internal)?;
    broadcast_bootstrap(state).await?;
    to_value(group)
}

async fn remove_member(
    state: &AppState,
    params: GroupMemberActionParams,
) -> Result<Value, RpcError> {
    let group = state
        .store
        .get_group(&params.group_id)
        .await
        .map_err(internal)?
        .ok_or_else(|| not_found("小组不存在"))?;
    if group.lead_agent_id == params.agent_id {
        return Err(conflict("这个 Agent 是小组组长，请先更换组长后再移出"));
    }
    let membership = state
        .store
        .list_memberships()
        .await
        .map_err(internal)?
        .into_iter()
        .find(|membership| {
            membership.group_id == group.id && membership.agent_id == params.agent_id
        })
        .ok_or_else(|| not_found("该 Agent 不在这个小组中"))?;
    if membership.role == MembershipRole::Lead {
        return Err(conflict("这个 Agent 是小组组长，请先更换组长后再移出"));
    }
    check_removal(state, &group.id, &params.agent_id).await?;
    state
        .store
        .delete_membership(&membership.id)
        .await
        .map_err(internal)?;
    broadcast_bootstrap(state).await?;
    to_value(group)
}

pub(super) async fn check_removal(
    state: &AppState,
    group_id: &str,
    agent_id: &str,
) -> Result<(), RpcError> {
    let todos = state.store.list_todos().await.map_err(internal)?;
    let open_todos: HashSet<&str> = todos
        .iter()
        .filter(|todo| todo.status.is_open())
        .map(|todo| todo.id.as_str())
        .collect();
    if open_todos.is_empty() {
        return Ok(());
    }
    let sessions = state.store.list_sessions().await.map_err(internal)?;
    for session in sessions.iter().filter(|session| {
        session.group_id.as_deref() == Some(group_id)
            && session.agent_id == agent_id
            && session.status != SessionStatus::Archived
            && session
                .todo_id
                .as_deref()
                .is_some_and(|todo_id| open_todos.contains(todo_id))
    }) {
        // A closed delegation is history even if its session row kept a stale
        // in-flight flag; only open work blocks removing the member.
        if session
            .assignment
            .as_deref()
            .is_some_and(|assignment| assignment.is_closed())
        {
            continue;
        }
        if agenta_core::store::lifecycle::busy(session)
            || state.runtime_manager.awaits_user_input(&session.id).await
        {
            return Err(conflict(
                "这个成员还有运行中的委派，请先停止或等待完成后再移出",
            ));
        }
    }
    Ok(())
}

async fn clone_agent(state: &AppState, params: CloneAgentParams) -> Result<Value, RpcError> {
    let source = state
        .store
        .get_agent(&params.agent_id)
        .await
        .map_err(internal)?
        .ok_or_else(|| not_found("Agent 不存在"))?;
    let name = clone_name(params.name.as_deref(), &source.name, "Agent 名称不能为空")?;
    let now = Utc::now();
    let mut cloned = source.clone();
    cloned.id = new_id();
    cloned.name = name;
    cloned.avatar = cloned.name.chars().next().unwrap_or('A').to_string();
    // A clone is a fresh configuration entity: never duplicate a Lark profile
    // binding or a shared-worker identity, and never start out archived.
    cloned.bot = None;
    cloned.archived = false;
    cloned.created_at = now;
    cloned.updated_at = now;
    state.store.save_agent(&cloned).await.map_err(internal)?;
    broadcast_bootstrap(state).await?;
    to_value(cloned)
}

async fn clone_group(state: &AppState, params: CloneGroupParams) -> Result<Value, RpcError> {
    let source = state
        .store
        .get_group(&params.group_id)
        .await
        .map_err(internal)?
        .ok_or_else(|| not_found("小组不存在"))?;
    let name = clone_name(params.name.as_deref(), &source.name, "小组名称不能为空")?;
    let now = Utc::now();
    let mut group = source.clone();
    group.id = new_id();
    group.name = name;
    group.archived = false;
    group.created_at = now;
    group.updated_at = now;
    let memberships: Vec<Membership> = state
        .store
        .list_memberships()
        .await
        .map_err(internal)?
        .into_iter()
        .filter(|membership| membership.group_id == source.id)
        .map(|membership| Membership {
            id: new_id(),
            group_id: group.id.clone(),
            ..membership
        })
        .collect();
    if state
        .store
        .active_agent(&group.lead_agent_id)
        .await
        .map_err(internal)?
        .is_none()
    {
        return Err(conflict("请先恢复组长或更换组长"));
    }
    state
        .store
        .save_roster(&group, &memberships, &[])
        .await
        .map_err(internal)?;
    broadcast_bootstrap(state).await?;
    to_value(group)
}

fn clone_name(raw: Option<&str>, source: &str, empty_error: &str) -> Result<String, RpcError> {
    match raw {
        Some(name) => {
            let name = name.trim();
            if name.is_empty() {
                return Err(invalid_params(empty_error));
            }
            Ok(name.to_string())
        }
        None => Ok(format!("{source}（副本）")),
    }
}

async fn broadcast_bootstrap(state: &AppState) -> Result<(), RpcError> {
    let bootstrap = state.bootstrap().await.map_err(internal)?;
    state.broadcast(ServerEvent::Bootstrap { bootstrap });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::super::dispatch;
    use super::super::tests::fixture_with_events;
    use super::*;
    use crate::state::AppState;
    use agenta_core::service;
    use agenta_protocol::{
        Agent, AgentPermissions, ApprovalReviewer, BotBinding, BotRoute, Effort, Group,
        GroupPermissions, MemberAssignment, Membership, MembershipRole, RuntimeKind, ServerEvent,
        Session, SessionStatus, Todo, TodoStatus,
    };
    use serde_json::json;

    const LEAD_DUTY: &str = "组长：拆解、执行、验收";
    const MEMBER_DUTY: &str = "成员";

    async fn cleanup(state: AppState) {
        state.runtime_manager.stop_all().await;
        state.store.pool().close().await;
        let _ = tokio::fs::remove_dir_all(&state.home).await;
    }

    async fn team(state: &AppState, name: &str) -> (Group, Membership) {
        let agent = service::default_agent(RuntimeKind::Fake, "fake", Effort::Medium, name);
        let group = service::default_group(&agent.id);
        let lead = service::default_membership(&agent.id, &group.id);
        state.store.save_agent(&agent).await.unwrap();
        state.store.save_group(&group).await.unwrap();
        state.store.save_membership(&lead).await.unwrap();
        (group, lead)
    }

    async fn member(
        state: &AppState,
        group: &Group,
        name: &str,
        duty: &str,
    ) -> (Agent, Membership) {
        let agent = service::default_agent(RuntimeKind::Fake, "fake", Effort::Medium, name);
        state.store.save_agent(&agent).await.unwrap();
        let membership = Membership {
            id: service::new_id(),
            agent_id: agent.id.clone(),
            group_id: group.id.clone(),
            role: MembershipRole::Member,
            duty: duty.to_string(),
            extra_skills: vec!["member-skill".into()],
        };
        state.store.save_membership(&membership).await.unwrap();
        (agent, membership)
    }

    fn test_session(
        state: &AppState,
        agent_id: &str,
        group_id: &str,
        todo_id: Option<&str>,
        status: SessionStatus,
    ) -> Session {
        let now = Utc::now();
        Session {
            native_artifact_origins: None,
            agent_name_snapshot: None,
            agent_color_snapshot: None,
            group_name_snapshot: None,
            id: service::new_id(),
            todo_id: todo_id.map(str::to_owned),
            agent_id: agent_id.to_string(),
            group_id: Some(group_id.to_string()),
            membership_id: None,
            workspace_id: None,
            worktree_path: Some(state.home.to_string_lossy().into_owned()),
            branch: None,
            base_branch: None,
            runtime: RuntimeKind::Fake,
            model: "fake".into(),
            effort: Effort::Medium,
            reasoning_effort: None,
            codex_options: None,
            acp_options: None,
            status,
            title: "Delegation".into(),
            sidebar: None,
            native_session_id: None,
            turn_id: None,
            pending_approval: None,
            unread: false,
            pending_async_question_ids: None,
            event_count: 0,
            created_at: now,
            updated_at: now,
            last_event_at: None,
            last_turn_at: None,
            default_approval_reviewer: ApprovalReviewer::User,
            last_turn_outcome: None,
            codex_account_id: None,
            assignment: None,
            assignment_history: Vec::new(),
        }
    }

    #[tokio::test]
    async fn set_lead_rpc_updates_group_and_broadcasts_bootstrap() {
        let (state, _runtime_events) = fixture_with_events().await;
        let (group, mut lead) = team(&state, "Lead").await;
        lead.duty = "Tech lead".into();
        state.store.save_membership(&lead).await.unwrap();
        let (agent, member) = member(&state, &group, "Member", "审查").await;
        let mut events = state.broadcast_tx.subscribe();
        let result = dispatch(
            &state,
            "group.setLead",
            Some(json!({"groupId": group.id, "agentId": agent.id})),
        )
        .await
        .unwrap();
        let updated: Group = serde_json::from_value(result).unwrap();
        assert_eq!(updated.lead_agent_id, agent.id);
        assert_eq!(updated.archived, group.archived);
        let stored = state.store.get_group(&group.id).await.unwrap().unwrap();
        assert_eq!(stored.lead_agent_id, agent.id);
        assert_eq!(stored.updated_at, updated.updated_at);
        let memberships: Vec<Membership> = state
            .store
            .list_memberships()
            .await
            .unwrap()
            .into_iter()
            .filter(|entry| entry.group_id == group.id)
            .collect();
        assert_eq!(memberships.len(), 2);
        let old = memberships
            .iter()
            .find(|entry| entry.agent_id == lead.agent_id)
            .unwrap();
        assert_eq!(old.role, MembershipRole::Member);
        assert_eq!(old.duty, "Tech lead");
        let new = memberships
            .iter()
            .find(|entry| entry.agent_id == agent.id)
            .unwrap();
        assert_eq!(new.id, member.id);
        assert_eq!(new.role, MembershipRole::Lead);
        assert_eq!(new.duty, "审查");
        assert_eq!(new.extra_skills, vec!["member-skill".to_string()]);
        let ServerEvent::Bootstrap { bootstrap } = events.try_recv().unwrap() else {
            panic!("expected Bootstrap event");
        };
        let pushed = bootstrap
            .groups
            .iter()
            .find(|entry| entry.id == group.id)
            .unwrap();
        assert_eq!(pushed.lead_agent_id, agent.id);
        cleanup(state).await;
    }

    #[tokio::test]
    async fn set_lead_adds_outsider_and_validates_active_targets() {
        let (state, _runtime_events) = fixture_with_events().await;
        let (group, lead) = team(&state, "Lead").await;
        let outsider =
            service::default_agent(RuntimeKind::Fake, "fake", Effort::Medium, "Outsider");
        let mut archived =
            service::default_agent(RuntimeKind::Fake, "fake", Effort::Medium, "Archived");
        archived.archived = true;
        state.store.save_agent(&outsider).await.unwrap();
        state.store.save_agent(&archived).await.unwrap();
        let mut events = state.broadcast_tx.subscribe();
        let result = dispatch(
            &state,
            "group.setLead",
            Some(json!({"groupId": group.id, "agentId": outsider.id})),
        )
        .await
        .unwrap();
        let updated: Group = serde_json::from_value(result).unwrap();
        assert_eq!(updated.lead_agent_id, outsider.id);
        let memberships = state.store.list_memberships().await.unwrap();
        let group_memberships: Vec<_> = memberships
            .iter()
            .filter(|entry| entry.group_id == group.id)
            .collect();
        assert_eq!(group_memberships.len(), 2);
        let added = group_memberships
            .iter()
            .find(|entry| entry.agent_id == outsider.id)
            .unwrap();
        assert_eq!(added.role, MembershipRole::Lead);
        assert_eq!(added.duty, LEAD_DUTY);
        assert!(added.extra_skills.is_empty());
        let old = group_memberships
            .iter()
            .find(|entry| entry.agent_id == lead.agent_id)
            .unwrap();
        assert_eq!(old.role, MembershipRole::Member);
        assert_eq!(old.duty, MEMBER_DUTY);
        let ServerEvent::Bootstrap { .. } = events.try_recv().unwrap() else {
            panic!("expected Bootstrap event");
        };

        let error = dispatch(
            &state,
            "group.setLead",
            Some(json!({"groupId": group.id, "agentId": archived.id})),
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, -32009);
        assert!(events.try_recv().is_err());
        assert_eq!(
            state
                .store
                .get_group(&group.id)
                .await
                .unwrap()
                .unwrap()
                .lead_agent_id,
            outsider.id
        );
        for (params, code) in [
            (
                json!({"groupId": "missing", "agentId": outsider.id}),
                -32004,
            ),
            (json!({"groupId": group.id, "agentId": "missing"}), -32004),
            (json!({"groupId": group.id}), -32602),
            (json!({"groupId": group.id, "agentId": 7}), -32602),
        ] {
            assert_eq!(
                dispatch(&state, "group.setLead", Some(params))
                    .await
                    .unwrap_err()
                    .code,
                code
            );
        }
        cleanup(state).await;
    }

    #[tokio::test]
    async fn set_lead_rolls_back_when_membership_write_fails() {
        let (state, _runtime_events) = fixture_with_events().await;
        let (group, lead) = team(&state, "Lead").await;
        let (agent, _) = member(&state, &group, "Member", MEMBER_DUTY).await;
        sqlx::query(
            "CREATE TRIGGER fail_lead_update BEFORE UPDATE ON entities
             WHEN NEW.kind='membership' AND json_extract(NEW.data,'$.role')='lead'
             BEGIN SELECT RAISE(ABORT,'injected lead failure'); END",
        )
        .execute(state.store.pool())
        .await
        .unwrap();
        let error = dispatch(
            &state,
            "group.setLead",
            Some(json!({"groupId": group.id, "agentId": agent.id})),
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, -32000);
        let stored = state.store.get_group(&group.id).await.unwrap().unwrap();
        assert_eq!(stored.lead_agent_id, lead.agent_id);
        let memberships = state.store.list_memberships().await.unwrap();
        let old = memberships
            .iter()
            .find(|entry| entry.agent_id == lead.agent_id)
            .unwrap();
        assert_eq!(old.role, MembershipRole::Lead);
        let candidate = memberships
            .iter()
            .find(|entry| entry.agent_id == agent.id)
            .unwrap();
        assert_eq!(candidate.role, MembershipRole::Member);
        sqlx::query("DROP TRIGGER fail_lead_update")
            .execute(state.store.pool())
            .await
            .unwrap();
        cleanup(state).await;
    }

    #[tokio::test]
    async fn group_update_preserves_hidden_members_until_explicit_removal() {
        let (state, _runtime_events) = fixture_with_events().await;
        let (group, _) = team(&state, "Lead").await;
        let (agent, membership) = member(&state, &group, "Reviewer", "Review").await;
        dispatch(
            &state,
            "agent.setArchived",
            Some(json!({"agentId":agent.id,"archived":true})),
        )
        .await
        .unwrap();
        dispatch(
            &state,
            "group.update",
            Some(json!({"groupId":group.id,"name":"Edited","members":[]})),
        )
        .await
        .unwrap();
        let memberships = state.store.list_memberships().await.unwrap();
        assert!(memberships
            .iter()
            .any(|m| m.id == membership.id && m.duty == "Review"));
        dispatch(
            &state,
            "group.removeMember",
            Some(json!({"groupId":group.id,"agentId":agent.id})),
        )
        .await
        .unwrap();
        assert!(!state
            .store
            .list_memberships()
            .await
            .unwrap()
            .iter()
            .any(|m| m.id == membership.id));
        cleanup(state).await;
    }

    #[tokio::test]
    async fn remove_member_only_deletes_this_groups_membership() {
        let (state, _runtime_events) = fixture_with_events().await;
        let (group, lead) = team(&state, "Lead").await;
        let (agent, membership) = member(&state, &group, "Member", "Implement").await;
        let other_group = service::default_group(&lead.agent_id);
        state.store.save_group(&other_group).await.unwrap();
        let other_membership = Membership {
            id: service::new_id(),
            agent_id: agent.id.clone(),
            group_id: other_group.id.clone(),
            role: MembershipRole::Member,
            duty: "Other".into(),
            extra_skills: Vec::new(),
        };
        state
            .store
            .save_membership(&other_membership)
            .await
            .unwrap();
        let mut events = state.broadcast_tx.subscribe();
        let result = dispatch(
            &state,
            "group.removeMember",
            Some(json!({"groupId": group.id, "agentId": agent.id})),
        )
        .await
        .unwrap();
        let returned: Group = serde_json::from_value(result).unwrap();
        assert_eq!(returned.id, group.id);
        assert_eq!(returned.lead_agent_id, lead.agent_id);
        let memberships = state.store.list_memberships().await.unwrap();
        assert!(!memberships.iter().any(|entry| entry.id == membership.id));
        assert!(memberships
            .iter()
            .any(|entry| entry.id == other_membership.id && entry.group_id == other_group.id));
        let ServerEvent::Bootstrap { bootstrap } = events.try_recv().unwrap() else {
            panic!("expected Bootstrap event");
        };
        assert!(!bootstrap
            .memberships
            .iter()
            .any(|entry| entry.id == membership.id));

        let lead_error = dispatch(
            &state,
            "group.removeMember",
            Some(json!({"groupId": group.id, "agentId": lead.agent_id})),
        )
        .await
        .unwrap_err();
        assert_eq!(lead_error.code, -32009);
        assert!(lead_error.message.contains("组长"));
        assert!(state
            .store
            .list_memberships()
            .await
            .unwrap()
            .iter()
            .any(|entry| entry.id == lead.id));
        for (params, code) in [
            (json!({"groupId": "missing", "agentId": agent.id}), -32004),
            (json!({"groupId": group.id, "agentId": "missing"}), -32004),
            (json!({"groupId": group.id}), -32602),
        ] {
            assert_eq!(
                dispatch(&state, "group.removeMember", Some(params))
                    .await
                    .unwrap_err()
                    .code,
                code
            );
        }
        cleanup(state).await;
    }

    #[tokio::test]
    async fn remove_member_blocks_running_delegation_but_keeps_idle_history() {
        let (state, _runtime_events) = fixture_with_events().await;
        let (group, lead) = team(&state, "Lead").await;
        let (agent, membership) = member(&state, &group, "Member", "Implement").await;
        let mut todo = Todo::new("Investigate cache");
        todo.group_id = Some(group.id.clone());
        todo.assignee_agent_id = Some(agent.id.clone());
        state.store.save_todo(&todo).await.unwrap();
        let lead_session = test_session(
            &state,
            &lead.agent_id,
            &group.id,
            Some(&todo.id),
            SessionStatus::Completed,
        );
        state.store.save_session(&lead_session).await.unwrap();
        let mut delegation = test_session(
            &state,
            &agent.id,
            &group.id,
            Some(&todo.id),
            SessionStatus::Running,
        );
        let assignment = MemberAssignment {
            source_session_id: lead_session.id.clone(),
            source_agent_id: lead.agent_id.clone(),
            title: "Investigate cache".into(),
            prompt: "Compare baseline".into(),
            progress: None,
            accepted_at: None,
            note: None,
            notify_lead: None,
            cancelled_at: None,
            cancel_reason: None,
            taken_over_by_lead: None,
            superseded_by_session_id: None,
            reply_after_seq: None,
        };
        delegation.assignment = Some(Box::new(assignment));
        state.store.save_session(&delegation).await.unwrap();

        let blocked = dispatch(
            &state,
            "group.removeMember",
            Some(json!({"groupId": group.id, "agentId": agent.id})),
        )
        .await
        .unwrap_err();
        assert_eq!(blocked.code, -32009);
        assert!(blocked.message.contains("委派"));
        assert!(state
            .store
            .list_memberships()
            .await
            .unwrap()
            .iter()
            .any(|entry| entry.id == membership.id));

        for input in [
            json!({"groupId": group.id, "members": [], "name": "should roll back"}),
            json!({"groupId": group.id, "memberIds": [], "name": "should roll back"}),
        ] {
            let error = dispatch(&state, "group.update", Some(input))
                .await
                .unwrap_err();
            assert_eq!(error.code, -32009);
            assert_eq!(
                state
                    .store
                    .get_group(&group.id)
                    .await
                    .unwrap()
                    .unwrap()
                    .name,
                group.name
            );
        }

        let mut waiting = delegation.clone();
        waiting.id = service::new_id();
        waiting.status = SessionStatus::WaitingApproval;
        state.store.save_session(&waiting).await.unwrap();
        let blocked = dispatch(
            &state,
            "group.removeMember",
            Some(json!({"groupId": group.id, "agentId": agent.id})),
        )
        .await
        .unwrap_err();
        assert_eq!(blocked.code, -32009);
        state.store.delete_session(&waiting.id).await.unwrap();

        let mut idle = delegation.clone();
        idle.status = SessionStatus::WaitingInput;
        idle.turn_id = None;
        state.store.save_session(&idle).await.unwrap();
        let mut events = state.broadcast_tx.subscribe();
        dispatch(
            &state,
            "group.removeMember",
            Some(json!({"groupId": group.id, "agentId": agent.id})),
        )
        .await
        .unwrap();
        let ServerEvent::Bootstrap { .. } = events.try_recv().unwrap() else {
            panic!("expected Bootstrap event");
        };
        let saved = state
            .store
            .get_session(&delegation.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(saved.status, SessionStatus::WaitingInput);
        assert_eq!(
            saved.assignment.as_ref().unwrap().title,
            "Investigate cache"
        );
        assert_eq!(saved.todo_id.as_deref(), Some(todo.id.as_str()));
        assert_eq!(saved.group_id.as_deref(), Some(group.id.as_str()));

        // Finished Todos no longer block removal even if an old session row still looks active.
        let (second, second_membership) = member(&state, &group, "Second", "Implement").await;
        let mut done = todo.clone();
        done.status = TodoStatus::Done;
        state.store.save_todo(&done).await.unwrap();
        let mut finished = test_session(
            &state,
            &second.id,
            &group.id,
            Some(&todo.id),
            SessionStatus::Running,
        );
        finished.assignment = delegation.assignment.clone();
        state.store.save_session(&finished).await.unwrap();
        dispatch(
            &state,
            "group.removeMember",
            Some(json!({"groupId": group.id, "agentId": second.id})),
        )
        .await
        .unwrap();
        assert!(!state
            .store
            .list_memberships()
            .await
            .unwrap()
            .iter()
            .any(|entry| entry.id == second_membership.id));
        assert!(state
            .store
            .get_session(&finished.id)
            .await
            .unwrap()
            .is_some());

        // An accepted (closed) delegation on an open Todo is history and does not block.
        let mut reopened = done.clone();
        reopened.status = TodoStatus::InProgress;
        state.store.save_todo(&reopened).await.unwrap();
        let (third, third_membership) = member(&state, &group, "Third", "Implement").await;
        let mut closed = test_session(
            &state,
            &third.id,
            &group.id,
            Some(&todo.id),
            SessionStatus::Running,
        );
        let mut closed_assignment = delegation.assignment.as_deref().unwrap().clone();
        closed_assignment.accepted_at = Some(Utc::now());
        closed.assignment = Some(Box::new(closed_assignment));
        state.store.save_session(&closed).await.unwrap();
        dispatch(
            &state,
            "group.removeMember",
            Some(json!({"groupId": group.id, "agentId": third.id})),
        )
        .await
        .unwrap();
        assert!(!state
            .store
            .list_memberships()
            .await
            .unwrap()
            .iter()
            .any(|entry| entry.id == third_membership.id));
        assert!(state.store.get_session(&closed.id).await.unwrap().is_some());
        cleanup(state).await;
    }

    #[tokio::test]
    async fn group_clone_copies_membership_configuration_and_resets_archive() {
        let (state, _runtime_events) = fixture_with_events().await;
        let lead = service::default_agent(RuntimeKind::Fake, "fake", Effort::Medium, "Lead");
        let member_agent =
            service::default_agent(RuntimeKind::Fake, "fake", Effort::Medium, "Member");
        state.store.save_agent(&lead).await.unwrap();
        state.store.save_agent(&member_agent).await.unwrap();
        let mut source = service::default_group(&lead.id);
        source.name = "Platform".into();
        source.emoji = "🛠️".into();
        source.color = "#123456".into();
        source.description = "Platform team".into();
        source.granted_skills = vec!["skill-a".into(), "skill-b".into()];
        source.allowed_workspace_ids = vec!["ws-1".into(), "ws-2".into()];
        source.restrict_workspaces = true;
        source.permissions = GroupPermissions {
            can_write: false,
            can_network: false,
            can_run_commands: true,
        };
        source.rules = vec!["rule one".into(), "rule two".into()];
        source.archived = true;
        state.store.save_group(&source).await.unwrap();
        let source_lead = Membership {
            id: service::new_id(),
            agent_id: lead.id.clone(),
            group_id: source.id.clone(),
            role: MembershipRole::Lead,
            duty: "Tech lead".into(),
            extra_skills: vec!["lead-skill".into()],
        };
        let source_member = Membership {
            id: service::new_id(),
            agent_id: member_agent.id.clone(),
            group_id: source.id.clone(),
            role: MembershipRole::Member,
            duty: "Review".into(),
            extra_skills: vec!["review-skill".into()],
        };
        state.store.save_membership(&source_lead).await.unwrap();
        state.store.save_membership(&source_member).await.unwrap();
        let other = service::default_group(&lead.id);
        state.store.save_group(&other).await.unwrap();
        let other_membership = Membership {
            id: service::new_id(),
            agent_id: member_agent.id.clone(),
            group_id: other.id.clone(),
            role: MembershipRole::Member,
            duty: "Other".into(),
            extra_skills: Vec::new(),
        };
        state
            .store
            .save_membership(&other_membership)
            .await
            .unwrap();
        let mut events = state.broadcast_tx.subscribe();
        let result = dispatch(&state, "group.clone", Some(json!({"groupId": source.id})))
            .await
            .unwrap();
        let cloned: Group = serde_json::from_value(result).unwrap();
        assert_ne!(cloned.id, source.id);
        assert_eq!(cloned.name, "Platform（副本）");
        assert!(!cloned.archived);
        assert_eq!(cloned.emoji, source.emoji);
        assert_eq!(cloned.color, source.color);
        assert_eq!(cloned.description, source.description);
        assert_eq!(cloned.lead_agent_id, source.lead_agent_id);
        assert_eq!(cloned.granted_skills, source.granted_skills);
        assert_eq!(cloned.allowed_workspace_ids, source.allowed_workspace_ids);
        assert_eq!(cloned.restrict_workspaces, source.restrict_workspaces);
        assert_eq!(cloned.permissions, source.permissions);
        assert_eq!(cloned.rules, source.rules);
        let stored = state.store.get_group(&cloned.id).await.unwrap().unwrap();
        assert_eq!(stored.lead_agent_id, source.lead_agent_id);
        assert_eq!(stored.name, cloned.name);
        let all_memberships = state.store.list_memberships().await.unwrap();
        let source_members: Vec<_> = all_memberships
            .iter()
            .filter(|entry| entry.group_id == source.id)
            .collect();
        let cloned_members: Vec<_> = all_memberships
            .iter()
            .filter(|entry| entry.group_id == cloned.id)
            .collect();
        assert_eq!(source_members.len(), 2);
        assert_eq!(cloned_members.len(), 2);
        for original in &source_members {
            let copy = cloned_members
                .iter()
                .find(|entry| entry.agent_id == original.agent_id)
                .unwrap();
            assert_ne!(copy.id, original.id);
            assert_eq!(copy.role, original.role);
            assert_eq!(copy.duty, original.duty);
            assert_eq!(copy.extra_skills, original.extra_skills);
        }
        assert!(all_memberships
            .iter()
            .any(|entry| entry.id == other_membership.id));
        let ServerEvent::Bootstrap { bootstrap } = events.try_recv().unwrap() else {
            panic!("expected Bootstrap event");
        };
        assert!(bootstrap
            .groups
            .iter()
            .any(|entry| entry.id == cloned.id && entry.name == cloned.name));
        assert_eq!(
            bootstrap
                .memberships
                .iter()
                .filter(|entry| entry.group_id == cloned.id)
                .count(),
            2
        );
        cleanup(state).await;
    }

    #[tokio::test]
    async fn group_clone_rolls_back_group_when_membership_insert_fails() {
        let (state, _runtime_events) = fixture_with_events().await;
        let (group, _) = team(&state, "Lead").await;
        sqlx::query(
            "CREATE TRIGGER fail_clone_member BEFORE INSERT ON entities
             WHEN NEW.kind='membership' BEGIN SELECT RAISE(ABORT,'injected'); END",
        )
        .execute(state.store.pool())
        .await
        .unwrap();
        let error = dispatch(&state, "group.clone", Some(json!({"groupId": group.id})))
            .await
            .unwrap_err();
        assert_eq!(error.code, -32000);
        assert_eq!(state.store.list_groups().await.unwrap().len(), 1);
        assert_eq!(state.store.list_memberships().await.unwrap().len(), 1);
        sqlx::query("DROP TRIGGER fail_clone_member")
            .execute(state.store.pool())
            .await
            .unwrap();
        cleanup(state).await;
    }

    #[tokio::test]
    async fn agent_clone_copies_configuration_without_bot_or_memberships() {
        let (state, _runtime_events) = fixture_with_events().await;
        let (group, _) = team(&state, "Lead").await;
        let mut source =
            service::default_agent(RuntimeKind::Codex, "gpt-5-codex", Effort::High, "Original");
        source.title = "Reviewer".into();
        source.description = "Review code".into();
        source.color = "#ff453a".into();
        source.codex_account_id = Some("acct-1".into());
        source.reasoning_effort = Some("high".into());
        source.approval_reviewer = ApprovalReviewer::AutoReview;
        source.system_prompt = "Be precise".into();
        source.skills = vec!["skill-a".into(), "skill-b".into()];
        source.skill_isolation = true;
        source.inherit_global_memory = false;
        source.permissions = AgentPermissions {
            can_write: false,
            can_network: true,
            can_run_commands: false,
            allowed_machines: vec!["local".into(), "remote".into()],
        };
        source.archived = true;
        source.bot = Some(BotBinding {
            lark_profile: "lark-main".into(),
            route_to: BotRoute::Group,
            group_id: Some(group.id.clone()),
            owner_open_id: Some("ou_owner".into()),
            disabled_command_ids: None,
            group_trigger: None,
        });
        state.store.save_agent(&source).await.unwrap();
        let membership = Membership {
            id: service::new_id(),
            agent_id: source.id.clone(),
            group_id: group.id.clone(),
            role: MembershipRole::Member,
            duty: "Review".into(),
            extra_skills: Vec::new(),
        };
        state.store.save_membership(&membership).await.unwrap();
        let mut events = state.broadcast_tx.subscribe();
        let result = dispatch(&state, "agent.clone", Some(json!({"agentId": source.id})))
            .await
            .unwrap();
        let cloned: Agent = serde_json::from_value(result).unwrap();
        assert_ne!(cloned.id, source.id);
        assert_eq!(cloned.name, "Original（副本）");
        assert_eq!(cloned.avatar, "O");
        assert!(cloned.bot.is_none());
        assert!(!cloned.archived);
        assert_eq!(cloned.title, source.title);
        assert_eq!(cloned.description, source.description);
        assert_eq!(cloned.color, source.color);
        assert_eq!(cloned.runtime, source.runtime);
        assert_eq!(cloned.model, source.model);
        assert_eq!(cloned.effort, source.effort);
        assert_eq!(cloned.reasoning_effort, source.reasoning_effort);
        assert_eq!(cloned.approval_reviewer, source.approval_reviewer);
        assert_eq!(cloned.codex_account_id, source.codex_account_id);
        assert_eq!(cloned.system_prompt, source.system_prompt);
        assert_eq!(cloned.skills, source.skills);
        assert_eq!(cloned.skill_isolation, source.skill_isolation);
        assert_eq!(cloned.inherit_global_memory, source.inherit_global_memory);
        assert_eq!(cloned.permissions.can_write, source.permissions.can_write);
        assert_eq!(
            cloned.permissions.can_network,
            source.permissions.can_network
        );
        assert_eq!(
            cloned.permissions.can_run_commands,
            source.permissions.can_run_commands
        );
        assert_eq!(
            cloned.permissions.allowed_machines,
            source.permissions.allowed_machines
        );
        assert!(cloned.created_at >= source.created_at);
        let stored = state.store.get_agent(&cloned.id).await.unwrap().unwrap();
        assert_eq!(stored.id, cloned.id);
        assert_eq!(stored.name, cloned.name);
        assert!(stored.bot.is_none());
        let memberships = state.store.list_memberships().await.unwrap();
        assert!(!memberships.iter().any(|entry| entry.agent_id == cloned.id));
        assert!(memberships.iter().any(|entry| entry.id == membership.id));
        let stored_source = state.store.get_agent(&source.id).await.unwrap().unwrap();
        assert_eq!(stored_source.bot.unwrap().lark_profile, "lark-main");
        let ServerEvent::Bootstrap { bootstrap } = events.try_recv().unwrap() else {
            panic!("expected Bootstrap event");
        };
        assert!(bootstrap
            .agents
            .iter()
            .any(|entry| entry.id == cloned.id && entry.bot.is_none()));
        cleanup(state).await;
    }

    #[tokio::test]
    async fn clone_name_overrides_trim_and_validate() {
        let (state, _runtime_events) = fixture_with_events().await;
        let (group, _) = team(&state, "Lead").await;
        let result = dispatch(
            &state,
            "agent.clone",
            Some(json!({"agentId": group.lead_agent_id, "name": "  Renamed  "})),
        )
        .await
        .unwrap();
        let cloned: Agent = serde_json::from_value(result).unwrap();
        assert_eq!(cloned.name, "Renamed");
        assert_eq!(cloned.avatar, "R");
        assert_eq!(
            dispatch(
                &state,
                "agent.clone",
                Some(json!({"agentId": group.lead_agent_id, "name": "   "})),
            )
            .await
            .unwrap_err()
            .code,
            -32602
        );
        assert_eq!(
            dispatch(&state, "agent.clone", Some(json!({"agentId": "missing"})),)
                .await
                .unwrap_err()
                .code,
            -32004
        );
        assert_eq!(
            dispatch(&state, "agent.clone", Some(json!({})))
                .await
                .unwrap_err()
                .code,
            -32602
        );

        let result = dispatch(
            &state,
            "group.clone",
            Some(json!({"groupId": group.id, "name": "  New Group  "})),
        )
        .await
        .unwrap();
        let cloned_group: Group = serde_json::from_value(result).unwrap();
        assert_eq!(cloned_group.name, "New Group");
        assert_eq!(
            dispatch(
                &state,
                "group.clone",
                Some(json!({"groupId": group.id, "name": " "})),
            )
            .await
            .unwrap_err()
            .code,
            -32602
        );
        assert_eq!(
            dispatch(&state, "group.clone", Some(json!({"groupId": "missing"})),)
                .await
                .unwrap_err()
                .code,
            -32004
        );
        assert_eq!(
            dispatch(&state, "group.clone", Some(json!({})))
                .await
                .unwrap_err()
                .code,
            -32602
        );
        cleanup(state).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn agent_clone_does_not_copy_space_worker_binding() {
        use std::os::unix::fs::PermissionsExt;
        let (state, _runtime_events) = fixture_with_events().await;
        let source = service::default_agent(RuntimeKind::Fake, "fake", Effort::Medium, "Worker");
        state.store.save_agent(&source).await.unwrap();
        let directory = state.home.join("space-worker");
        tokio::fs::create_dir_all(&directory).await.unwrap();
        std::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o700)).unwrap();
        let connection = json!([{
            "id": "conn-1",
            "source": "https://space.example/spaces/demo",
            "project_id": null,
            "agent_id": source.id,
            "remote_agent_id": "remote-1",
            "runtime": "fake",
            "scope": null,
            "credential": null,
            "status": "paused",
            "failures": 0,
            "retry_at": null,
            "seen": [],
            "published": {},
            "run": null
        }]);
        let file = directory.join("connections.json");
        std::fs::write(&file, serde_json::to_vec(&connection).unwrap()).unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600)).unwrap();
        let before = dispatch(&state, "spaceWorker.list", Some(json!({})))
            .await
            .unwrap();
        assert_eq!(before[0]["agentId"], source.id);
        let cloned: Agent = serde_json::from_value(
            dispatch(&state, "agent.clone", Some(json!({"agentId": source.id})))
                .await
                .unwrap(),
        )
        .unwrap();
        assert_ne!(cloned.id, source.id);
        assert!(cloned.bot.is_none());
        let after = dispatch(&state, "spaceWorker.list", Some(json!({})))
            .await
            .unwrap();
        assert_eq!(after, before);
        assert!(after
            .as_array()
            .unwrap()
            .iter()
            .all(|entry| entry["agentId"] != cloned.id));
        cleanup(state).await;
    }
}
