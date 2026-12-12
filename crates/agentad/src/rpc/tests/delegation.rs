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
    assert_eq!(accepted["todo"]["completionUnread"], true);
    assert!(accepted["todo"]["completedAt"].is_string());
    assert_eq!(&accepted["todo"]["source"], source);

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
    let (other, _) = team(&state, "Other lead", vec![]).await;
    let child_id = &child["todo"]["id"];
    dispatch(
        &state,
        "todo.update",
        Some(json!({"id": child_id, "groupId": other.id})),
    )
    .await
    .unwrap();
    let list = || {
        dispatch(
            &state,
            "delegation.list",
            Some(json!({"sessionId": session.id})),
        )
    };
    assert!(list().await.unwrap().as_array().unwrap().is_empty());
    for method in ["delegation.steer", "delegation.accept"] {
        let result = dispatch(
            &state,
            method,
            Some(json!({"sessionId": session.id, "todoId": child_id, "message": "Continue"})),
        )
        .await;
        assert_eq!(result.unwrap_err().code, -32004);
    }
    dispatch(
        &state,
        "todo.update",
        Some(json!({"id": parent.id, "groupId": other.id})),
    )
    .await
    .unwrap();
    assert_eq!(list().await.unwrap_err().code, -32009);
    drop(consumer);
    cleanup(state).await;
}

#[tokio::test]
async fn delegation_check_and_steer_stay_with_the_assigned_member() {
    let state = fixture().await;
    let (group, lead) = team(&state, "Lead", vec![]).await;
    let member = member(&state, &group, "Worker").await;
    let (_, leader) = lead_session(&state, &group, &lead).await;
    let child = dispatch(
        &state,
        "delegation.create",
        Some(json!({
            "sessionId": leader.id, "agent": member.id,
            "title": "Check inputs", "prompt": "Report the result"
        })),
    )
    .await
    .unwrap();
    let todo_id = child["todo"]["id"].as_str().unwrap();
    let origin = child["sessionId"].as_str().unwrap();
    // The person opens a parallel conversation on the same child Todo.
    let other = launch(&state, json!({"todoId": todo_id, "agentId": lead.agent_id}))
        .await
        .unwrap();
    let idle = launch(&state, json!({"todoId": todo_id, "agentId": member.id}))
        .await
        .unwrap();
    let mut settled = agenta_runtime::status_event(&idle.id, SessionStatus::WaitingInput);
    crate::events::record_locked(&state, &mut settled, true)
        .await
        .unwrap();
    let mut request = agenta_runtime::status_event(origin, SessionStatus::WaitingApproval);
    crate::events::record_locked(&state, &mut request, true)
        .await
        .unwrap();
    let check = || {
        dispatch(
            &state,
            "delegation.list",
            Some(json!({"sessionId": leader.id})),
        )
    };
    let list = check().await.unwrap();
    assert_eq!(list[0]["sessionId"], origin);
    assert_eq!(list[0]["sessionStatus"], "waiting_approval");
    assert_eq!(list[0]["worktreePath"], child["worktreePath"]);

    let steer = || {
        dispatch(
            &state,
            "delegation.steer",
            Some(json!({"sessionId": leader.id, "todoId": todo_id, "message": "Verify again"})),
        )
    };
    assert_eq!(steer().await.unwrap()["sessionId"], origin);
    let queue = conversation_queue::list(&state, origin).await.unwrap();
    assert_eq!(queue.messages[0].text, "Verify again");
    let mut original = state.store.get_session(origin).await.unwrap().unwrap();
    original.status = SessionStatus::Archived;
    state.store.save_session(&original).await.unwrap();
    assert_eq!(check().await.unwrap()[0]["sessionId"], idle.id);
    let mut archived = idle;
    archived.status = SessionStatus::Archived;
    state.store.save_session(&archived).await.unwrap();
    assert!(check().await.unwrap()[0]["sessionId"].is_null());
    assert!(steer().await.is_err());
    assert!(conversation_queue::list(&state, &other.id)
        .await
        .unwrap()
        .messages
        .is_empty());
    cleanup(state).await;
}

#[tokio::test]
async fn delegation_acceptance_rolls_back_and_only_one_lead_session_can_win() {
    use agenta_core::{actions, memory, routines};

    let state = fixture().await;
    let (group, lead) = team(&state, "Lead", vec![]).await;
    let member = member(&state, &group, "Member").await;
    let (parent, leader) = lead_session(&state, &group, &lead).await;
    let other = launch(&state, json!({"todoId": parent.id})).await.unwrap();
    let child = dispatch(
        &state,
        "delegation.create",
        Some(json!({
            "sessionId": leader.id, "agent": member.id, "title": "Check", "prompt": "Verify"
        })),
    )
    .await
    .unwrap();
    let id = child["todo"]["id"].as_str().unwrap();
    let question = dispatch(
        &state,
        "session.askUser",
        Some(json!({"sessionId": child["sessionId"], "question": "Publish?"})),
    )
    .await
    .unwrap();
    let timer = dispatch(
        &state,
        "session.followup",
        Some(json!({"sessionId": child["sessionId"], "delaySeconds": 60, "prompt": "Follow up"})),
    )
    .await
    .unwrap();
    let accept = |session: &Session, note: &str| {
        dispatch(
            &state,
            "delegation.accept",
            Some(json!({"sessionId": session.id, "todoId": id, "note": note})),
        )
    };
    let before = state.store.get_todo(id).await.unwrap().unwrap();
    for (name, target) in [
        ("fail_memory", "INSERT ON memories"),
        ("fail_expire", "UPDATE ON pending_actions"),
    ] {
        sqlx::query(&format!(
            "CREATE TRIGGER {name} BEFORE {target}
             BEGIN SELECT RAISE(ABORT, 'injected acceptance failure'); END"
        ))
        .execute(state.store.pool())
        .await
        .unwrap();
        let error = accept(&leader, "rollback").await.unwrap_err();
        assert!(error.message.contains("injected acceptance failure"));
        assert_eq!(
            json!(state.store.get_todo(id).await.unwrap().unwrap()),
            json!(before)
        );
        assert!(memory::list(&state.store, MemoryScope::Todo, &parent.id)
            .await
            .unwrap()
            .is_empty());
        assert_eq!(
            actions::pending_for_todo(&state.store, id)
                .await
                .unwrap()
                .len(),
            1
        );
        sqlx::query(&format!("DROP TRIGGER {name}"))
            .execute(state.store.pool())
            .await
            .unwrap();
    }

    let (first, second) = tokio::join!(accept(&leader, "first"), accept(&other, "second"));
    assert_ne!(first.is_ok(), second.is_ok());
    let notes = memory::list(&state.store, MemoryScope::Todo, &parent.id)
        .await
        .unwrap();
    assert_eq!(notes.len(), 1);
    let winner = if first.is_ok() { &leader } else { &other };
    assert_eq!(notes[0].source_session_id.as_ref(), Some(&winner.id));
    let completed = state.store.get_todo(id).await.unwrap().unwrap();
    assert_eq!(completed.status, TodoStatus::Done);
    assert!(completed.completion_unread);
    dispatch(
        &state,
        "todo.markCompletionRead",
        Some(json!({"id": id, "completedAt": completed.completed_at.unwrap()})),
    )
    .await
    .unwrap();
    assert!(accept(&leader, "duplicate").await.is_err());
    let read = state.store.get_todo(id).await.unwrap().unwrap();
    assert!(!read.completion_unread);
    assert_eq!(read.completed_at, completed.completed_at);
    let expired = actions::get(&state.store, question["id"].as_str().unwrap())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(expired.status, PendingActionStatus::Failed);
    assert!(routines::find(&state.store, timer["id"].as_str().unwrap())
        .await
        .unwrap()
        .is_none());
    let late = dispatch(
        &state,
        "approval.request",
        Some(json!({
            "sessionId": child["sessionId"], "title": "Late", "detail": "Late result",
            "action": {"kind": "githubComment", "url": "https://github.com/acme/demo/pull/7", "body": "Done"}
        })),
    )
    .await;
    assert_eq!(late.unwrap_err().code, -32009);
    assert!(actions::pending_for_todo(&state.store, id)
        .await
        .unwrap()
        .is_empty());
    cleanup(state).await;
}
