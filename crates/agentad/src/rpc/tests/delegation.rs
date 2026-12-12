use super::*;

async fn member(state: &AppState, group: &Group, name: &str) -> Agent {
    let agent = service::default_agent(RuntimeKind::Fake, "fake", Effort::Medium, name);
    state.store.save_agent(&agent).await.unwrap();
    state
        .store
        .save_membership(&Membership {
            id: new_id(),
            agent_id: agent.id.clone(),
            group_id: group.id.clone(),
            role: MembershipRole::Member,
            duty: String::new(),
            extra_skills: Vec::new(),
        })
        .await
        .unwrap();
    agent
}

/// A lead session on a parent Todo, ready to delegate.
async fn lead_session(state: &AppState, group: &Group, lead: &Membership) -> (Todo, Session) {
    let parent = service::create_todo(
        &state.store,
        CreateTodoParams {
            title: "排查缓存命中率".into(),
            group_id: Some(group.id.clone()),
            assignee_agent_id: Some(lead.agent_id.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let session = launch(
        state,
        json!({
            "todoId": parent.id,
            "agentId": lead.agent_id,
            "groupId": group.id,
            "temporaryWorkspace": true,
        }),
    )
    .await
    .unwrap();
    (parent, session)
}

#[tokio::test]
async fn lead_delegates_checks_and_accepts_a_member_task() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let (group, lead) = team(&state, "Lead", Vec::new()).await;
    let helper = member(&state, &group, "小查").await;
    let (parent, session) = lead_session(&state, &group, &lead).await;

    let delegated = dispatch(
        &state,
        "delegation.create",
        Some(json!({
            "sessionId": session.id,
            "agent": "小查",
            "title": "查命中率为什么掉到 92%",
            "prompt": "对比基线，找出前缀失效的原因，不要直接改线上配置。",
        })),
    )
    .await
    .unwrap();
    let child_id = delegated["todo"]["id"].as_str().unwrap().to_string();
    assert_eq!(delegated["agentName"], "小查");
    assert_eq!(delegated["todo"]["parentId"], parent.id);
    assert_eq!(delegated["todo"]["groupId"], group.id);
    assert_eq!(delegated["todo"]["assigneeAgentId"], helper.id);
    assert_eq!(delegated["todo"]["status"], "in_progress");
    let source = &delegated["todo"]["source"];
    assert_eq!(source["kind"], "agent");
    assert_eq!(source["externalId"], parent.id);
    let detail: Value = serde_json::from_str(source["detail"].as_str().unwrap()).unwrap();
    assert_eq!(
        detail,
        json!({
            "sourceAgentId": lead.agent_id,
            "sourceSessionId": session.id,
            "targetAgentId": helper.id,
        })
    );
    assert!(delegated["sessionId"].as_str().is_some());
    assert!(delegated["worktreePath"]
        .as_str()
        .is_some_and(|path| !path.is_empty()));
    assert!(delegated["branch"].is_null());

    let list = dispatch(
        &state,
        "delegation.list",
        Some(json!({"sessionId": session.id})),
    )
    .await
    .unwrap();
    let list = list.as_array().unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0]["todo"]["id"], child_id);
    assert_eq!(list[0]["worktreePath"], delegated["worktreePath"]);
    assert_eq!(list[0]["branch"], delegated["branch"]);

    let one = dispatch(
        &state,
        "delegation.list",
        Some(json!({"sessionId": session.id, "todoId": child_id})),
    )
    .await
    .unwrap();
    assert_eq!(one.as_array().unwrap().len(), 1);

    let steered = dispatch(
        &state,
        "delegation.steer",
        Some(json!({
            "sessionId": session.id,
            "todoId": child_id,
            "message": "先只看只读指标，不要改配置",
        })),
    )
    .await
    .unwrap();
    assert_eq!(steered["todo"]["id"], child_id);
    let child_session_id = steered["sessionId"].as_str().unwrap().to_string();
    let queue = crate::conversation_queue::list(&state, &child_session_id)
        .await
        .unwrap();
    assert!(queue
        .messages
        .iter()
        .any(|message| message.text == "先只看只读指标，不要改配置"));

    let accepted = dispatch(
        &state,
        "delegation.accept",
        Some(json!({
            "sessionId": session.id,
            "todoId": child_id,
            "note": "命中率回到 96.8%，确认是前缀里带了时间戳",
        })),
    )
    .await
    .unwrap();
    assert_eq!(accepted["todo"]["status"], "done");
    assert_eq!(accepted["todo"]["progress"], 100);

    let memories = agenta_core::memory::list(&state.store, MemoryScope::Todo, &parent.id)
        .await
        .unwrap();
    assert!(memories
        .iter()
        .any(|memory| memory.content == "验收「查命中率为什么掉到 92%」：命中率回到 96.8%，确认是前缀里带了时间戳"));

    let updated_group = dispatch(
        &state,
        "group.update",
        Some(json!({"groupId": group.id, "leadAgentId": helper.id})),
    )
    .await
    .unwrap();
    assert_eq!(updated_group["leadAgentId"], helper.id);
    for (id, assignee) in [(&parent.id, &helper.id), (&child_id, &lead.agent_id)] {
        let updated = dispatch(
            &state,
            "todo.update",
            Some(json!({"id": id, "assigneeAgentId": assignee})),
        )
        .await
        .unwrap();
        assert_eq!(updated["assigneeAgentId"], *assignee);
    }
    let saved_child = state.store.get_todo(&child_id).await.unwrap().unwrap();
    assert_eq!(&json!(saved_child.source), source);

    drop(consumer);
    cleanup(state).await;
}

#[tokio::test]
async fn delegated_session_exposes_its_branch_and_worktree() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let (mut group, lead) = team(&state, "Lead", Vec::new()).await;
    let (workspace, _) = init_test_git_workspace(&state, "repo-delegation").await;
    group.allowed_workspace_ids = vec![workspace.id.clone()];
    state.store.save_group(&group).await.unwrap();
    let helper = member(&state, &group, "小查").await;
    let parent = service::create_todo(
        &state.store,
        CreateTodoParams {
            title: "排查缓存命中率".into(),
            group_id: Some(group.id.clone()),
            assignee_agent_id: Some(lead.agent_id.clone()),
            workspace_ids: Some(vec![workspace.id.clone()]),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let session = launch(
        &state,
        json!({
            "todoId": parent.id,
            "agentId": lead.agent_id,
            "groupId": group.id,
            "temporaryWorkspace": true,
        }),
    )
    .await
    .unwrap();

    let delegated = dispatch(
        &state,
        "delegation.create",
        Some(json!({
            "sessionId": session.id,
            "agent": "小查",
            "title": "查命中率为什么掉到 92%",
            "prompt": "对比基线，找出前缀失效的原因。",
        })),
    )
    .await
    .unwrap();
    let child_session_id = delegated["sessionId"].as_str().unwrap();
    let child_session = state
        .store
        .get_session(child_session_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(delegated["branch"], json!(child_session.branch));
    assert_eq!(
        delegated["worktreePath"],
        json!(child_session.worktree_path)
    );
    assert!(delegated["branch"]
        .as_str()
        .is_some_and(|branch| branch.starts_with("agenta/")));
    assert!(delegated["worktreePath"]
        .as_str()
        .is_some_and(|path| path.contains("repo-delegation")));

    let list = dispatch(
        &state,
        "delegation.list",
        Some(json!({"sessionId": session.id})),
    )
    .await
    .unwrap();
    let list = list.as_array().unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0]["todo"]["id"], delegated["todo"]["id"]);
    assert_eq!(list[0]["branch"], delegated["branch"]);
    assert_eq!(list[0]["worktreePath"], delegated["worktreePath"]);

    assert_eq!(helper.id, delegated["todo"]["assigneeAgentId"]);
    drop(consumer);
    cleanup(state).await;
}

#[tokio::test]
async fn only_the_lead_can_delegate_and_only_inside_its_group() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let (group, lead) = team(&state, "Lead", Vec::new()).await;
    let helper = member(&state, &group, "小查").await;
    let (parent, session) = lead_session(&state, &group, &lead).await;

    let unknown = dispatch(
        &state,
        "delegation.create",
        Some(json!({
            "sessionId": session.id,
            "agent": "不存在的人",
            "title": "随便",
            "prompt": "随便",
        })),
    )
    .await
    .unwrap_err();
    assert!(unknown.message.contains("小组里没有叫"));

    let self_delegate = dispatch(
        &state,
        "delegation.create",
        Some(json!({
            "sessionId": session.id,
            "agent": "Lead",
            "title": "随便",
            "prompt": "随便",
        })),
    )
    .await
    .unwrap_err();
    assert!(self_delegate.message.contains("不能把任务委派给组长自己"));

    // A member session cannot delegate, even inside the same group.
    let child = dispatch(
        &state,
        "delegation.create",
        Some(json!({
            "sessionId": session.id,
            "agent": "小查",
            "title": "查命中率",
            "prompt": "看下原因",
        })),
    )
    .await
    .unwrap();
    let child_session_id = child["sessionId"].as_str().unwrap().to_string();
    let refused = dispatch(
        &state,
        "delegation.create",
        Some(json!({
            "sessionId": child_session_id,
            "agent": "Lead",
            "title": "再往下派",
            "prompt": "不行",
        })),
    )
    .await
    .unwrap_err();
    assert!(refused.message.contains("只有组长可以委派"));

    // The lead's own Todo is not a child, so it cannot be accepted.
    let not_a_child = dispatch(
        &state,
        "delegation.accept",
        Some(json!({"sessionId": session.id, "todoId": parent.id})),
    )
    .await
    .unwrap_err();
    assert!(not_a_child.message.contains("不是当前 Todo 委派出去的"));

    assert_eq!(helper.id, child["todo"]["assigneeAgentId"]);
    drop(consumer);
    cleanup(state).await;
}
