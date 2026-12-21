use super::*;

mod followup;
mod lifecycle;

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

/// A short explicit prompt avoids the fake runtime's demo approval on the lead.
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
            "initialPrompt": "Plan",
        }),
    )
    .await
    .unwrap();
    (parent, session)
}

async fn assign(state: &AppState, lead: &Session, agent: &str, title: &str) -> Value {
    dispatch(
        state,
        "delegation.create",
        Some(json!({
            "sessionId": lead.id, "agent": agent, "title": title,
            "prompt": "对比基线，说明调查结果。",
        })),
    )
    .await
    .unwrap()
}

async fn assign_with(
    state: &AppState,
    lead: &Session,
    agent: &str,
    title: &str,
    extra: Value,
) -> Result<Value, RpcError> {
    let mut params = json!({
        "sessionId": lead.id, "agent": agent, "title": title,
        "prompt": "对比基线，说明调查结果。",
    });
    if let Value::Object(fields) = extra {
        for (key, value) in fields {
            params[key] = value;
        }
    }
    dispatch(state, "delegation.create", Some(params)).await
}

async fn context(state: &AppState, session_id: &str) -> Value {
    dispatch(
        state,
        "session.getTodoContext",
        Some(json!({"sessionId": session_id})),
    )
    .await
    .unwrap()
}

async fn accept(state: &AppState, lead: &Session, target: &str) -> Result<Value, RpcError> {
    dispatch(
        state,
        "delegation.accept",
        Some(json!({"sessionId": lead.id, "todoId": target, "note": "确认是前缀里带了时间戳"})),
    )
    .await
}

async fn steer(state: &AppState, lead: &Session, target: &str) -> Result<Value, RpcError> {
    dispatch(
        state,
        "delegation.steer",
        Some(json!({"sessionId": lead.id, "todoId": target, "message": "先只看只读指标"})),
    )
    .await
}

async fn submit_completion(state: &AppState, lead: &Session) -> Result<Value, RpcError> {
    dispatch(
        state,
        "approval.request",
        Some(json!({
            "sessionId": lead.id, "title": "提交验收", "detail": "已核实结果",
            "action": {"kind": "todoComplete"}
        })),
    )
    .await
}

async fn fail_assignment(state: &AppState, id: &str) {
    state.runtime_manager.stop(id).await.unwrap();
    let _update = state.session_updates.lock().await;
    let mut end = SessionEvent::new(id, 0, SessionEventKind::TurnCompleted).status("failed");
    crate::events::record_locked(state, &mut end, true)
        .await
        .unwrap();
}

#[tokio::test]
async fn lead_context_and_hints_show_only_in_group_member_defaults() {
    let state = fixture().await;
    let (group, lead) = team(&state, "Lead", vec![]).await;
    let (todo, mut leader) = lead_session(&state, &group, &lead).await;
    let (other, _) = team(&state, "Other", vec![]).await;
    let outsider = member(&state, &other, "Outsider").await;
    let mut coder = member(&state, &group, "Reviewer").await;
    coder.runtime = RuntimeKind::Codex;
    coder.model = "code-model".into();
    coder.system_prompt = "private persona".into();
    coder.codex_account_id = Some("private-account".into());
    state.store.save_agent(&coder).await.unwrap();
    let mut duty = state
        .store
        .list_memberships()
        .await
        .unwrap()
        .into_iter()
        .find(|m| m.agent_id == coder.id)
        .unwrap();
    duty.duty = "  Test  ".into();
    state.store.save_membership(&duty).await.unwrap();
    let mut analyst = member(&state, &group, "Reviewer").await;
    analyst.runtime = RuntimeKind::Dsh;
    analyst.model = "flash".into();
    state.store.save_agent(&analyst).await.unwrap();

    // Exercise the Antigravity lead's context without launching a live runtime.
    let mut agent = state
        .store
        .get_agent(&leader.agent_id)
        .await
        .unwrap()
        .unwrap();
    agent.runtime = RuntimeKind::Antigravity;
    leader.runtime = agent.runtime;
    state.store.save_session(&leader).await.unwrap();
    let current = context(&state, &leader.id).await;
    let notes =
        build_session_context_notes(&state, &leader, &agent, Some(&todo), false, true, true)
            .await
            .unwrap()
            .unwrap();
    let rendered = notes.render();
    assert!(notes.entries.iter().any(|entry| {
        entry.key == "agenta_group" && !entry.trusted && entry.text.contains(&group.name)
    }));
    assert!(notes
        .entries
        .iter()
        .all(|entry| entry.key != "agenta_tools"));
    let details = current["groupMemberDetails"].as_array().unwrap();
    assert_eq!(details.len(), 2);
    assert_eq!(current["groupMembers"].as_array().unwrap().len(), 2);
    for (member, duty, label) in [
        (&coder, "Test", "Reviewer（Test）"),
        (&analyst, "", "Reviewer"),
    ] {
        let i = details
            .iter()
            .position(|d| d["agentId"] == member.id)
            .unwrap();
        assert_eq!(current["groupMembers"][i], label);
        assert_eq!(
            details[i],
            json!({
                "agentId": member.id, "name": member.name, "duty": duty,
                "runtime": member.runtime, "model": member.model,
            })
        );
        assert!(rendered.contains(&format!(
            "{label} · agentId={} · runtime={} · model={}",
            member.id,
            member.runtime.as_str(),
            member.model
        )));
    }
    for private in [outsider.id.as_str(), "private-account", "private persona"] {
        assert!(!rendered.contains(private) && !current.to_string().contains(private));
    }
    cleanup(state).await;
}

#[tokio::test]
async fn duplicate_member_names_require_an_exact_id_even_when_another_name_matches_it() {
    let state = fixture().await;
    let (group, lead) = team(&state, "Lead", vec![]).await;
    let worker = member(&state, &group, "Reviewer").await;
    member(&state, &group, "reviewer").await;
    member(&state, &group, &worker.id).await;
    let (todo, leader) = lead_session(&state, &group, &lead).await;
    let error = dispatch(
        &state,
        "delegation.create",
        Some(json!({
            "sessionId": leader.id, "agent": " Reviewer ", "title": "Check", "prompt": "Verify",
        })),
    )
    .await
    .unwrap_err();
    assert_eq!(error.code, -32602);
    assert!(error.message.contains("agentId"));
    assert_eq!(
        state.store.sessions_for_todo(&todo.id).await.unwrap().len(),
        1
    );

    let assigned = assign(&state, &leader, &worker.id, "Check").await;
    let id = assigned["sessionId"].as_str().unwrap();
    let mut session = state.store.get_session(id).await.unwrap().unwrap();
    assert_eq!(session.agent_id, worker.id);
    assert_eq!(assigned["sessionRuntime"], "fake");
    assert_eq!(assigned["sessionModel"], session.model);
    state.runtime_manager.stop(id).await.unwrap();
    session.runtime = RuntimeKind::Dsh;
    session.model = "changed-session-model".into();
    state.store.save_session(&session).await.unwrap();
    let checked = dispatch(
        &state,
        "delegation.list",
        Some(json!({"sessionId": leader.id, "assignmentId": id})),
    )
    .await
    .unwrap();
    assert_eq!(checked[0]["sessionId"], id);
    assert_eq!(checked[0]["sessionRuntime"], "dsh");
    assert_eq!(checked[0]["sessionModel"], session.model);
    cleanup(state).await;
}

#[tokio::test]
async fn explicit_alternate_agent_has_scoped_tools_until_reassignment() {
    let state = fixture().await;
    let (group, lead) = team(&state, "Lead", vec![]).await;
    let chosen = member(&state, &group, "Selected").await;
    let next = member(&state, &group, "Next").await;
    let (mut todo, _) = lead_session(&state, &group, &lead).await;
    let session = launch(&state, json!({
        "todoId": todo.id, "agentId": chosen.id, "temporaryWorkspace": true,
        "initialPrompt": "Inspect"
    })).await.unwrap();
    assert_eq!(session.agent_id, chosen.id);
    let saved = state.store.get_todo(&todo.id).await.unwrap().unwrap();
    assert_eq!(saved.assignee_agent_id, todo.assignee_agent_id);
    context(&state, &session.id).await;
    dispatch(&state, "session.followup", Some(json!({
        "sessionId": session.id, "delaySeconds": 60, "prompt": "Check again"
    }))).await.unwrap();
    submit_completion(&state, &session).await.unwrap();
    assert!(service::reply_scope_block(&state.store, &session, &saved).await.unwrap().is_some());
    todo.assignee_agent_id = Some(next.id);
    state.store.save_todo(&todo).await.unwrap();
    assert!(service::session_scope_block(&state.store, &session, &todo).await.unwrap().is_some());
    cleanup(state).await;
}

#[tokio::test]
async fn reassigned_main_session_cannot_report_progress_or_request_approval() {
    let state = fixture().await;
    let (group, lead) = team(&state, "Lead", vec![]).await;
    let next = member(&state, &group, "Next").await;
    let (todo, leader) = lead_session(&state, &group, &lead).await;
    dispatch(
        &state,
        "todo.update",
        Some(json!({"id": todo.id, "assigneeAgentId": next.id})),
    )
    .await
    .unwrap();
    let before = state.store.get_todo(&todo.id).await.unwrap().unwrap();
    assert_eq!(before.assignee_agent_id.as_ref(), Some(&next.id));
    let progress = dispatch(
        &state,
        "session.reportProgress",
        Some(json!({"sessionId": leader.id, "percent": 95, "summary": "Stale"})),
    )
    .await;
    assert_eq!(progress.unwrap_err().code, -32009);
    assert_eq!(
        submit_completion(&state, &leader).await.unwrap_err().code,
        -32009
    );
    assert!(
        agenta_core::actions::pending_for_todo(&state.store, &todo.id)
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        json!(state.store.get_todo(&todo.id).await.unwrap().unwrap()),
        json!(before)
    );
    cleanup(state).await;
}

#[tokio::test]
async fn agent_completion_requires_review_of_each_member_assignment() {
    let state = fixture().await;
    let (group, lead) = team(&state, "Lead", vec![]).await;
    let worker = member(&state, &group, "Worker").await;
    let (todo, leader) = lead_session(&state, &group, &lead).await;
    // An ordinary conversation with the same agent is not a delegated assignment.
    let ordinary = launch(&state, json!({"todoId": todo.id, "agentId": worker.id}))
        .await
        .unwrap();
    assert!(ordinary.assignment.is_none());
    let assigned = assign(&state, &leader, &worker.id, "Check logs").await;
    let id = assigned["sessionId"].as_str().unwrap();
    state.runtime_manager.stop(id).await.unwrap();
    let mut session = state.store.get_session(id).await.unwrap().unwrap();
    let before = state.store.get_todo(&todo.id).await.unwrap().unwrap();
    for (status, outcome) in [
        (SessionStatus::Running, None),
        (SessionStatus::WaitingApproval, None),
        (SessionStatus::Failed, Some(SessionTurnOutcome::Failed)),
        (
            SessionStatus::Interrupted,
            Some(SessionTurnOutcome::Interrupted),
        ),
        (
            SessionStatus::WaitingInput,
            Some(SessionTurnOutcome::Completed),
        ),
    ] {
        session.status = status;
        session.last_turn_outcome = outcome;
        state.store.save_session(&session).await.unwrap();
        let error = submit_completion(&state, &leader).await.unwrap_err();
        assert_eq!(error.code, -32009, "{status:?}");
        assert!(error.message.contains(id));
        assert!(error.message.contains("check_delegations"));
        assert!(error.message.contains("accept_delegation"));
    }
    assert!(
        agenta_core::actions::pending_for_todo(&state.store, &todo.id)
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        json!(state.store.get_todo(&todo.id).await.unwrap().unwrap()),
        json!(before)
    );

    dispatch(
        &state,
        "session.reportProgress",
        Some(json!({"sessionId": id, "percent": 90, "summary": "核实了时间戳"})),
    )
    .await
    .unwrap();
    let accepted = accept(&state, &leader, id).await.unwrap();
    let detail = "交付".repeat(2500) + "最终用例";
    let review = dispatch(
        &state,
        "approval.request",
        Some(json!({
            "sessionId": leader.id, "title": "提交验收", "detail": detail,
            "action": {"kind": "todoComplete"}
        })),
    )
    .await
    .unwrap();
    assert_eq!(review["detail"], detail);
    assert_eq!(review["status"], "pending");
    assert_eq!(
        review["completionSnapshot"]["assignments"],
        json!([{
            "sessionId": id,
            "agentName": worker.name,
            "runtime": session.runtime,
            "model": session.model,
            "progress": accepted["assignment"]["progress"],
            "title": "Check logs",
            "acceptedAt": accepted["assignment"]["acceptedAt"],
            "note": "确认是前缀里带了时间戳",
        }])
    );

    // Approval must return the evidence originally submitted, even if the
    // member is renamed and its session archived in the meantime.
    let mut renamed = worker;
    renamed.name = "New name".into();
    state.store.save_agent(&renamed).await.unwrap();
    dispatch(&state, "session.archive", Some(json!({"sessionId": id})))
        .await
        .unwrap();
    let approved = dispatch(
        &state,
        "approval.resolve",
        Some(json!({"id": review["id"], "decision": "approve"})),
    )
    .await
    .unwrap();
    assert_eq!(approved["completionSnapshot"], review["completionSnapshot"]);
    cleanup(state).await;
}

#[tokio::test]
async fn agent_completion_rechecks_new_assignments_before_approval() {
    let state = fixture().await;
    let (group, lead) = team(&state, "Lead", vec![]).await;
    let worker = member(&state, &group, "Worker").await;
    let (todo, leader) = lead_session(&state, &group, &lead).await;
    let review = submit_completion(&state, &leader).await.unwrap();
    let approve = || {
        dispatch(
            &state,
            "approval.resolve",
            Some(json!({"id": review["id"], "decision": "approve"})),
        )
    };
    let assigned = assign(&state, &leader, &worker.id, "Late check").await;
    let id = assigned["sessionId"].as_str().unwrap();
    fail_assignment(&state, id).await;
    let error = approve().await.unwrap_err();
    assert_eq!(error.code, -32009);
    assert!(error.message.contains("失败"));
    let pending = agenta_core::actions::pending_for_todo(&state.store, &todo.id)
        .await
        .unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].id, review["id"]);
    let saved = state.store.get_todo(&todo.id).await.unwrap().unwrap();
    assert!(saved.status.is_open());

    dispatch(&state, "session.archive", Some(json!({"sessionId": id})))
        .await
        .unwrap();
    assert_eq!(approve().await.unwrap()["status"], "approved");
    cleanup(state).await;
}

#[tokio::test]
async fn manual_completion_can_override_a_settled_failed_assignment() {
    let state = fixture().await;
    let (group, lead) = team(&state, "Lead", vec![]).await;
    let worker = member(&state, &group, "Worker").await;
    let (todo, leader) = lead_session(&state, &group, &lead).await;
    let review = submit_completion(&state, &leader).await.unwrap();
    let assigned = assign(&state, &leader, &worker.id, "Check logs").await;
    let id = assigned["sessionId"].as_str().unwrap();
    fail_assignment(&state, id).await;
    dispatch(
        &state,
        "approval.resolve",
        Some(json!({"id": review["id"], "decision": "reject"})),
    )
    .await
    .unwrap();
    dispatch(
        &state,
        "todo.complete",
        Some(json!({"id": todo.id, "done": true})),
    )
    .await
    .unwrap();
    let saved = state.store.get_todo(&todo.id).await.unwrap().unwrap();
    assert_eq!(saved.status, TodoStatus::Done);
    cleanup(state).await;
}

#[tokio::test]
async fn lead_delegates_checks_and_accepts_a_member_task() {
    let (state, events) = fixture_with_events().await;
    let (group, lead) = team(&state, "Lead", Vec::new()).await;
    let helper = member(&state, &group, "小查").await;
    let (todo, leader) = lead_session(&state, &group, &lead).await;
    let assigned = assign(&state, &leader, "小查", "查命中率").await;
    let id = assigned["sessionId"].as_str().unwrap();
    assert_ne!(id, leader.id);
    assert_eq!(assigned["agentName"], "小查");
    assert_eq!(assigned["todo"]["id"], todo.id);
    assert_eq!(assigned["todo"]["assigneeAgentId"], lead.agent_id);
    assert_eq!(assigned["assignment"]["sourceAgentId"], lead.agent_id);
    assert_eq!(assigned["assignment"]["sourceSessionId"], leader.id);
    assert_eq!(assigned["assignment"]["title"], "查命中率");
    assert_eq!(assigned["assignment"]["prompt"], "对比基线，说明调查结果。");
    assert!(assigned["assignment"]["acceptedAt"].is_null());
    let worker = state.store.get_session(id).await.unwrap().unwrap();
    assert_eq!(worker.todo_id, leader.todo_id);
    assert_eq!(worker.group_id, leader.group_id);
    assert_eq!(worker.agent_id, helper.id);
    assert_eq!(json!(worker.assignment), assigned["assignment"]);
    assert!(worker.workspace_id.is_none() && worker.branch.is_none());
    assert!(worker
        .worktree_path
        .as_deref()
        .is_some_and(|path| !path.is_empty()));
    assert_ne!(worker.worktree_path, leader.worktree_path);
    assert_eq!(assigned["worktreePath"], json!(worker.worktree_path));
    assert_eq!(state.store.list_todos().await.unwrap().len(), 1);

    // Hold the event pump so the follow-up is definitely queued at acceptance.
    assert_eq!(accept(&state, &leader, id).await.unwrap_err().code, -32009);
    for (method, params) in [
        ("todo.complete", json!({"id": todo.id, "done": true})),
        ("todo.update", json!({"id": todo.id, "status": "done"})),
        (
            "approval.request",
            json!({"sessionId": id, "action": {"kind": "larkReply", "text": "Result"}, "title": "结果", "detail": "待汇总"}),
        ),
    ] {
        assert_eq!(
            dispatch(&state, method, Some(params))
                .await
                .unwrap_err()
                .code,
            -32009
        );
    }
    let receipt = steer(&state, &leader, id).await.unwrap();
    assert_eq!(receipt["sessionId"], id);
    assert_eq!(receipt["steerStatus"], "queued");
    let blocked = accept(&state, &leader, id).await.unwrap_err();
    assert_eq!(blocked.code, -32009);
    assert!(blocked.message.contains("排队"));
    let queue = conversation_queue::list(&state, id).await.unwrap();
    assert_eq!(queue.messages[0].text, "先只看只读指标");
    assert!(
        agenta_core::memory::list(&state.store, MemoryScope::Todo, &todo.id)
            .await
            .unwrap()
            .is_empty()
    );

    let mut updates = state.broadcast_tx.subscribe();
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    wait_for_input(&mut updates, id).await;
    wait_for_input(&mut updates, id).await;
    let drained = conversation_queue::list(&state, id).await.unwrap();
    assert!(drained.messages.is_empty() && drained.sending_id.is_none());
    let checked = dispatch(
        &state,
        "delegation.list",
        Some(json!({"sessionId": leader.id, "todoId": id})),
    )
    .await
    .unwrap();
    assert_eq!(checked.as_array().unwrap().len(), 1);
    assert_eq!(checked[0]["assignment"], assigned["assignment"]);
    assert!(checked[0]["lastMessage"]
        .as_str()
        .unwrap()
        .contains("只读指标"));

    // The lead's pending question and follow-up belong to the shared Todo.
    let question = dispatch(
        &state,
        "session.askUser",
        Some(json!({"sessionId": leader.id, "question": "确认上线时间？"})),
    )
    .await
    .unwrap();
    let followup = dispatch(
        &state,
        "session.followup",
        Some(json!({"sessionId": leader.id, "delaySeconds": 60, "prompt": "复查"})),
    )
    .await
    .unwrap();
    let member_timer = dispatch(
        &state,
        "session.followup",
        Some(json!({"sessionId": id, "delaySeconds": 60, "prompt": "检查结果"})),
    )
    .await
    .unwrap();
    let before = state.store.get_todo(&todo.id).await.unwrap().unwrap();
    let accepted = accept(&state, &leader, id).await.unwrap();
    assert_eq!(accepted["sessionId"], id);
    assert!(
        agenta_core::routines::find(&state.store, member_timer["id"].as_str().unwrap())
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(accepted["todo"], json!(before));
    assert!(accepted["assignment"]["acceptedAt"].is_string());
    assert_eq!(accepted["assignment"]["note"], "确认是前缀里带了时间戳");
    let saved = state.store.get_session(id).await.unwrap().unwrap();
    assert_eq!(json!(saved.assignment), accepted["assignment"]);
    assert_eq!(accept(&state, &leader, id).await.unwrap_err().code, -32009);
    assert_eq!(steer(&state, &leader, id).await.unwrap_err().code, -32009);
    assert!(conversation_queue::list(&state, id)
        .await
        .unwrap()
        .messages
        .is_empty());
    assert_eq!(
        json!(state.store.get_todo(&todo.id).await.unwrap().unwrap()),
        json!(before)
    );
    let pending = agenta_core::actions::pending_for_todo(&state.store, &todo.id)
        .await
        .unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].id, question["id"]);
    assert!(
        agenta_core::routines::find(&state.store, followup["id"].as_str().unwrap())
            .await
            .unwrap()
            .is_some()
    );
    let memories = agenta_core::memory::list(&state.store, MemoryScope::Todo, &todo.id)
        .await
        .unwrap();
    assert!(memories.is_empty());
    consumer.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn delegated_session_inherits_the_leads_workspace_and_stays_within_the_todo() {
    let state = fixture().await;
    let first = workspace(&state, "first").await;
    let outside = workspace(&state, "outside").await;
    let (repo, _) = init_test_git_workspace(&state, "repo-delegation").await;
    let allowed = vec![first.id.clone(), repo.id.clone(), outside.id.clone()];
    let (group, lead) = team(&state, "Lead", allowed).await;
    let helper = member(&state, &group, "小查").await;
    let todo = service::create_todo(
        &state.store,
        CreateTodoParams {
            title: "检查仓库".into(),
            group_id: Some(group.id.clone()),
            assignee_agent_id: Some(lead.agent_id.clone()),
            workspace_ids: Some(vec![first.id.clone(), repo.id.clone()]),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let leader = launch(
        &state,
        json!({"todoId": todo.id, "agentId": lead.agent_id, "workspaceId": repo.id}),
    )
    .await
    .unwrap();

    // The active workspace is the second one on this Todo.
    let assigned = assign(&state, &leader, "小查", "检查仓库").await;
    let id = assigned["sessionId"].as_str().unwrap();
    let worker = state.store.get_session(id).await.unwrap().unwrap();
    assert_eq!(worker.agent_id, helper.id);
    assert_eq!(worker.workspace_id.as_ref(), Some(&repo.id));
    assert_eq!(assigned["branch"], json!(worker.branch));
    assert_eq!(assigned["worktreePath"], json!(worker.worktree_path));
    assert_ne!(worker.worktree_path, leader.worktree_path);
    assert!(worker.branch.as_deref().unwrap().starts_with("agenta/"));
    assert!(worker
        .worktree_path
        .as_deref()
        .unwrap()
        .contains("repo-delegation"));
    let list = dispatch(
        &state,
        "delegation.list",
        Some(json!({"sessionId": leader.id})),
    )
    .await
    .unwrap();
    assert_eq!(list.as_array().unwrap().len(), 1);
    assert_eq!(list[0]["todo"]["id"], todo.id);
    assert_eq!(list[0]["branch"], assigned["branch"]);
    assert_eq!(list[0]["worktreePath"], assigned["worktreePath"]);

    let select = |workspace: &str| {
        dispatch(
            &state,
            "delegation.create",
            Some(json!({
                "sessionId": leader.id, "agent": helper.id, "title": "核对",
                "prompt": "检查输入", "workspaceId": workspace
            })),
        )
    };
    // The group can access this directory, but the shared Todo cannot.
    assert_eq!(select(&outside.id).await.unwrap_err().code, -32009);
    assert_eq!(
        state.store.sessions_for_todo(&todo.id).await.unwrap().len(),
        2
    );
    let explicit = select(&first.id).await.unwrap();
    let id = explicit["sessionId"].as_str().unwrap();
    let worker = state.store.get_session(id).await.unwrap().unwrap();
    assert_eq!(worker.workspace_id, Some(first.id));
    cleanup(state).await;
}

#[tokio::test]
async fn only_the_lead_can_delegate_and_only_inside_its_group() {
    let state = fixture().await;
    let (group, lead) = team(&state, "Lead", vec![]).await;
    let worker = member(&state, &group, "Worker").await;
    let (todo, leader) = lead_session(&state, &group, &lead).await;
    let (other, other_lead) = team(&state, "Other lead", vec![]).await;
    let (_, outsider) = lead_session(&state, &other, &other_lead).await;
    let create = |from: &str, agent: &str| {
        dispatch(
            &state,
            "delegation.create",
            Some(json!({
                "sessionId": from, "agent": agent, "title": "Check", "prompt": "Verify",
            })),
        )
    };
    let unknown = create(&leader.id, &other_lead.agent_id).await.unwrap_err();
    assert!(unknown.message.contains("小组里没有叫"));
    let self_delegate = create(&leader.id, &lead.agent_id).await.unwrap_err();
    assert!(self_delegate.message.contains("不能把任务委派给组长自己"));

    let assigned = create(&leader.id, &worker.id).await.unwrap();
    let id = assigned["sessionId"].as_str().unwrap();
    let refused = create(id, &lead.agent_id).await.unwrap_err();
    assert_eq!(refused.code, -32009);
    let complete = dispatch(
        &state,
        "approval.request",
        Some(json!({
            "sessionId": id, "title": "提交整个任务", "detail": "已完成",
            "action": {"kind": "todoComplete"}
        })),
    )
    .await
    .unwrap_err();
    assert_eq!(complete.code, -32009);
    assert!(
        agenta_core::actions::pending_for_todo(&state.store, &todo.id)
            .await
            .unwrap()
            .is_empty()
    );

    // Neither the Todo id nor an ordinary conversation is a member assignment.
    for target in [&todo.id, &leader.id] {
        assert_eq!(
            accept(&state, &leader, target).await.unwrap_err().code,
            -32004
        );
        assert_eq!(
            steer(&state, &leader, target).await.unwrap_err().code,
            -32004
        );
    }
    for method in ["delegation.steer", "delegation.accept"] {
        for (caller, code) in [(id, -32009), (outsider.id.as_str(), -32004)] {
            let error = dispatch(
                &state,
                method,
                Some(json!({"sessionId": caller, "todoId": id, "message": "Continue"})),
            )
            .await
            .unwrap_err();
            assert_eq!(error.code, code, "{method}: {}", error.message);
        }
    }
    let list = |caller: &str| {
        dispatch(
            &state,
            "delegation.list",
            Some(json!({"sessionId": caller, "todoId": id})),
        )
    };
    assert_eq!(list(id).await.unwrap_err().code, -32009);
    assert!(list(&outsider.id)
        .await
        .unwrap()
        .as_array()
        .unwrap()
        .is_empty());
    assert!(conversation_queue::list(&state, id)
        .await
        .unwrap()
        .messages
        .is_empty());

    dispatch(
        &state,
        "todo.update",
        Some(json!({"id": todo.id, "groupId": other.id})),
    )
    .await
    .unwrap();
    assert_eq!(list(&leader.id).await.unwrap_err().code, -32009);
    assert_eq!(steer(&state, &leader, id).await.unwrap_err().code, -32009);
    assert_eq!(accept(&state, &leader, id).await.unwrap_err().code, -32009);
    cleanup(state).await;
}

#[tokio::test]
async fn same_member_assignments_keep_separate_progress_queues_and_acceptance() {
    let state = fixture().await;
    let (group, lead) = team(&state, "Lead", vec![]).await;
    let worker = member(&state, &group, "Worker").await;
    let (todo, leader) = lead_session(&state, &group, &lead).await;
    let first = assign(&state, &leader, &worker.id, "Check logs").await;
    let second = assign(&state, &leader, &worker.id, "Check inputs").await;
    let a = first["sessionId"].as_str().unwrap();
    let b = second["sessionId"].as_str().unwrap();
    let ordinary = launch(&state, json!({"todoId": todo.id, "agentId": worker.id}))
        .await
        .unwrap();
    assert_ne!(a, b);
    assert!(ordinary.assignment.is_none());
    let report = |id: &str, percent: i32, summary: &str| {
        dispatch(
            &state,
            "session.reportProgress",
            Some(json!({"sessionId": id, "percent": percent, "summary": summary})),
        )
    };
    // Use the fake runtime's plan payload for both sessions. Only the lead
    // projects its steps onto the shared Todo.
    let plan = |id: &str, steps: Value| {
        SessionEvent::new(id, 0, SessionEventKind::Plan).data(json!({"steps": steps}))
    };
    {
        let _update = state.session_updates.lock().await;
        let mut main = plan(
            &leader.id,
            json!([
                {"title": "Plan", "status": "completed"},
                {"title": "Review", "status": "inProgress"}
            ]),
        );
        crate::events::record_locked(&state, &mut main, true)
            .await
            .unwrap();
    }
    report(&leader.id, 25, "Planning").await.unwrap();
    let earlier = context(&state, a).await;
    assert!(earlier.get("assignmentProgress").is_none());
    assert_eq!(earlier["progressReport"]["percent"], 25);
    let before = state.store.get_todo(&todo.id).await.unwrap().unwrap();
    assert_eq!(
        before.progress_report.as_ref().unwrap().session_id,
        leader.id
    );
    assert_eq!(before.plan.len(), 2);
    assert_eq!(before.progress, 50);
    {
        let _update = state.session_updates.lock().await;
        let mut local = plan(a, json!([{"title": "Read logs", "status": "completed"}]));
        crate::events::record_locked(&state, &mut local, true)
            .await
            .unwrap();
    }
    report(a, 80, "Logs checked").await.unwrap();
    report(b, 35, "Inputs sampled").await.unwrap();
    let shared = state.store.get_todo(&todo.id).await.unwrap().unwrap();
    assert_eq!(json!(shared.plan), json!(before.plan));
    assert_eq!(json!(shared.progress_report), json!(before.progress_report));
    assert_eq!(shared.progress, before.progress);
    let main = context(&state, &leader.id).await;
    assert_eq!(main["progressReport"], json!(shared.progress_report));
    assert!(main.get("assignmentProgress").is_none());

    let all = dispatch(
        &state,
        "delegation.list",
        Some(json!({"sessionId": leader.id})),
    )
    .await
    .unwrap();
    assert_eq!(all.as_array().unwrap().len(), 2);
    for (id, expected, percent, summary) in [
        (a, &first, 80, "Logs checked"),
        (b, &second, 35, "Inputs sampled"),
    ] {
        let one = dispatch(
            &state,
            "delegation.list",
            Some(json!({"sessionId": leader.id, "todoId": id})),
        )
        .await
        .unwrap();
        assert_eq!(one.as_array().unwrap().len(), 1);
        assert_eq!(one[0]["sessionId"], id);
        assert_eq!(one[0]["todo"]["id"], todo.id);
        assert_eq!(one[0]["worktreePath"], expected["worktreePath"]);
        assert_eq!(
            one[0]["assignment"]["title"],
            expected["assignment"]["title"]
        );
        assert!(one[0].get("steerStatus").is_none());
        let progress = &one[0]["assignment"]["progress"];
        assert_eq!(progress["percent"], percent);
        assert_eq!(progress["summary"], summary);
        assert_eq!(progress["sessionId"], id);
        assert_eq!(progress["agentId"], worker.id);
        let refreshed = context(&state, id).await;
        assert_eq!(refreshed["progress"], 50);
        assert_eq!(refreshed["progressReport"], main["progressReport"]);
        assert_eq!(&refreshed["assignmentProgress"], progress);
        for field in ["groupMembers", "groupMemberDetails", "assignment"] {
            assert!(refreshed.get(field).is_none());
        }
    }
    assert_eq!(
        steer(&state, &leader, &ordinary.id).await.unwrap_err().code,
        -32004
    );
    let receipt = steer(&state, &leader, b).await.unwrap();
    assert_eq!(receipt["sessionId"], b);
    assert_eq!(receipt["steerStatus"], "queued");
    for id in [a, &ordinary.id] {
        assert!(conversation_queue::list(&state, id)
            .await
            .unwrap()
            .messages
            .is_empty());
    }

    // Other work and its feedback on the same Todo must not hold up A.
    state.runtime_manager.stop(a).await.unwrap();
    let mut ready = state.store.get_session(a).await.unwrap().unwrap();
    ready.status = SessionStatus::WaitingInput;
    ready.last_turn_outcome = Some(SessionTurnOutcome::Completed);
    state.store.save_session(&ready).await.unwrap();
    agenta_core::automation::enqueue(
        &state.store,
        "retry:approval:sibling",
        &format!("todo:{}", todo.id),
        "start",
        &json!({
            "todoId": todo.id, "sessionId": a, "retrySessionId": b,
            "followup": true, "prompt": "Fix"
        }),
    )
    .await
    .unwrap();
    let accepted = accept(&state, &leader, a).await.unwrap();
    assert_eq!(accepted["sessionId"], a);
    assert_eq!(accepted["assignment"]["progress"]["percent"], 80);
    let pending = state.store.get_session(b).await.unwrap().unwrap();
    assert!(pending.assignment.unwrap().accepted_at.is_none());
    assert_eq!(report(a, 100, "Late edit").await.unwrap_err().code, -32009);
    assert_eq!(
        conversation_queue::list(&state, b)
            .await
            .unwrap()
            .messages
            .len(),
        1
    );
    assert_eq!(accept(&state, &leader, b).await.unwrap_err().code, -32009);
    cleanup(state).await;
}

#[tokio::test]
async fn idle_accepted_member_session_is_reused_with_history() {
    let (state, events) = fixture_with_events().await;
    let (group, lead) = team(&state, "Lead", vec![]).await;
    let worker = member(&state, &group, "Worker").await;
    let (todo, leader) = lead_session(&state, &group, &lead).await;
    let mut updates = state.broadcast_tx.subscribe();
    let first = assign(&state, &leader, &worker.id, "Check logs").await;
    let id = first["sessionId"].as_str().unwrap().to_owned();
    assert_eq!(first["reusedSession"], false);
    assert!(first.get("assignmentHistory").is_none());
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    wait_for_input(&mut updates, &id).await;
    let accepted = accept(&state, &leader, &id).await.unwrap();
    assert!(accepted["assignment"]["acceptedAt"].is_string());

    // Same member, same workspace, idle and accepted: continue that conversation.
    let second = assign(&state, &leader, &worker.id, "Check inputs").await;
    assert_eq!(second["sessionId"], id);
    assert_eq!(second["reusedSession"], true);
    assert_eq!(second["assignment"]["title"], "Check inputs");
    assert!(second["assignment"]["acceptedAt"].is_null());
    assert_eq!(second["assignment"]["prompt"], "对比基线，说明调查结果。");
    let history = second["assignmentHistory"].as_array().unwrap();
    assert_eq!(history.len(), 1);
    assert_eq!(history[0]["title"], "Check logs");
    assert!(second["assignment"]["replyAfterSeq"].as_i64().unwrap() > 0);
    assert!(second["lastMessage"].is_null());
    assert!(second["lastReplySeq"].is_null());
    assert!(history[0]["acceptedAt"].is_string());
    assert_eq!(second["todo"]["id"], todo.id);
    assert_eq!(
        agenta_core::delegation::assignments(&state.store, &todo)
            .await
            .unwrap()
            .len(),
        1
    );
    let reused = state.store.get_session(&id).await.unwrap().unwrap();
    assert_eq!(reused.title, "Check inputs");
    assert!(reused.last_turn_outcome.is_none());
    assert!(!reused.unread);
    assert_eq!(reused.assignment.as_ref().unwrap().title, "Check inputs");
    assert_eq!(reused.assignment_history.len(), 1);
    assert_eq!(reused.assignment_history[0].title, "Check logs");

    // The new handoff reaches the same conversation as its next prompt.
    wait_for_input(&mut updates, &id).await;
    let checked = dispatch(
        &state,
        "delegation.list",
        Some(json!({"sessionId": leader.id, "todoId": id})),
    )
    .await
    .unwrap();
    assert_eq!(checked.as_array().unwrap().len(), 1);
    assert_eq!(checked[0]["assignmentHistory"].as_array().unwrap().len(), 1);
    assert!(checked[0]["lastMessage"]
        .as_str()
        .unwrap()
        .contains("新分工：Check inputs"));

    let accepted_again = accept(&state, &leader, &id).await.unwrap();
    assert!(accepted_again["assignment"]["acceptedAt"].is_string());
    assert_eq!(
        accepted_again["assignmentHistory"].as_array().unwrap().len(),
        1
    );
    let third = assign(&state, &leader, &worker.id, "Check latency").await;
    assert_eq!(third["sessionId"], id);
    let history = third["assignmentHistory"].as_array().unwrap();
    assert_eq!(history.len(), 2);
    assert_eq!(history[1]["title"], "Check inputs");
    assert!(history[1]["acceptedAt"].is_string());
    consumer.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn completed_accepted_member_session_is_reused_instead_of_opening_a_new_one() {
    let (state, events) = fixture_with_events().await;
    let (group, lead) = team(&state, "Lead", vec![]).await;
    let worker = member(&state, &group, "Worker").await;
    let (_todo, leader) = lead_session(&state, &group, &lead).await;
    let mut updates = state.broadcast_tx.subscribe();
    let first = assign(&state, &leader, &worker.id, "Check logs").await;
    let id = first["sessionId"].as_str().unwrap().to_owned();
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    wait_for_input(&mut updates, &id).await;
    accept(&state, &leader, &id).await.unwrap();

    // A finished turn is idle, and the runtime can resume it for the next round.
    let mut finished = state.store.get_session(&id).await.unwrap().unwrap();
    finished.status = SessionStatus::Completed;
    state.store.save_session(&finished).await.unwrap();

    let second = assign(&state, &leader, &worker.id, "Check inputs").await;
    assert_eq!(second["sessionId"], id);
    assert_eq!(second["reusedSession"], true);
    assert_eq!(second["assignmentHistory"].as_array().unwrap().len(), 1);
    wait_for_input(&mut updates, &id).await;
    consumer.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn fresh_session_opens_a_new_member_conversation() {
    let (state, events) = fixture_with_events().await;
    let (group, lead) = team(&state, "Lead", vec![]).await;
    let worker = member(&state, &group, "Worker").await;
    let (_todo, leader) = lead_session(&state, &group, &lead).await;
    let mut updates = state.broadcast_tx.subscribe();
    let first = assign(&state, &leader, &worker.id, "Check logs").await;
    let id = first["sessionId"].as_str().unwrap().to_owned();
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    wait_for_input(&mut updates, &id).await;
    accept(&state, &leader, &id).await.unwrap();

    // fresh_session wins even when an idle accepted conversation is available.
    let fresh = assign_with(
        &state,
        &leader,
        &worker.id,
        "Check inputs",
        json!({"freshSession": true, "targetSessionId": id}),
    )
    .await
    .unwrap();
    let other = fresh["sessionId"].as_str().unwrap();
    assert_ne!(other, id);
    assert_eq!(fresh["reusedSession"], false);
    assert!(fresh.get("assignmentHistory").is_none());
    let untouched = state.store.get_session(&id).await.unwrap().unwrap();
    assert_eq!(untouched.assignment.as_ref().unwrap().title, "Check logs");
    assert!(untouched.assignment_history.is_empty());
    consumer.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn unaccepted_member_work_keeps_parallel_tasks_in_their_own_session() {
    let state = fixture().await;
    let (group, lead) = team(&state, "Lead", vec![]).await;
    let worker = member(&state, &group, "Worker").await;
    let (_todo, leader) = lead_session(&state, &group, &lead).await;
    let first = assign(&state, &leader, &worker.id, "Check logs").await;
    let a = first["sessionId"].as_str().unwrap().to_owned();
    let second = assign(&state, &leader, &worker.id, "Check inputs").await;
    let b = second["sessionId"].as_str().unwrap().to_owned();
    assert_ne!(a, b);
    assert_eq!(second["reusedSession"], false);
    let running = state.store.get_session(&a).await.unwrap().unwrap();
    assert_eq!(running.assignment.as_ref().unwrap().title, "Check logs");
    assert!(running.assignment_history.is_empty());

    // An explicit target still needs an accepted, idle handoff.
    let blocked = assign_with(
        &state,
        &leader,
        &worker.id,
        "Check latency",
        json!({"targetSessionId": a}),
    )
    .await
    .unwrap_err();
    assert_eq!(blocked.code, -32009);
    assert!(blocked.message.contains("未采纳"));
    cleanup(state).await;
}

#[tokio::test]
async fn explicit_reuse_requires_the_members_own_handoff_session() {
    let state = fixture().await;
    let (group, lead) = team(&state, "Lead", vec![]).await;
    let worker = member(&state, &group, "Worker").await;
    let other = member(&state, &group, "Other").await;
    let (todo, leader) = lead_session(&state, &group, &lead).await;
    let theirs = assign(&state, &leader, &other.id, "Check logs").await;
    let foreign = theirs["sessionId"].as_str().unwrap();
    let error = assign_with(
        &state,
        &leader,
        &worker.id,
        "Check inputs",
        json!({"targetSessionId": foreign}),
    )
    .await
    .unwrap_err();
    assert!(error.message.contains("其他成员"));
    let unknown = launch(
        &state,
        json!({"todoId": todo.id, "agentId": worker.id, "initialPrompt": "Plan"}),
    )
    .await
    .unwrap();
    let error = assign_with(
        &state,
        &leader,
        &worker.id,
        "Check inputs",
        json!({"targetSessionId": unknown.id}),
    )
    .await
    .unwrap_err();
    assert!(error.message.contains("不是这个 Todo 的成员分工"));
    assert!(state
        .store
        .get_session(foreign)
        .await
        .unwrap()
        .unwrap()
        .assignment_history
        .is_empty());
    cleanup(state).await;
}

#[tokio::test]
async fn explicit_reuse_rejects_a_handoff_from_another_workspace() {
    let state = fixture().await;
    let first = workspace(&state, "first").await;
    let (repo, _) = init_test_git_workspace(&state, "repo-reuse").await;
    let allowed = vec![first.id.clone(), repo.id.clone()];
    let (group, lead) = team(&state, "Lead", allowed).await;
    let worker = member(&state, &group, "Worker").await;
    let todo = service::create_todo(
        &state.store,
        CreateTodoParams {
            title: "检查仓库".into(),
            group_id: Some(group.id.clone()),
            assignee_agent_id: Some(lead.agent_id.clone()),
            workspace_ids: Some(vec![first.id.clone(), repo.id.clone()]),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let leader = launch(
        &state,
        json!({"todoId": todo.id, "agentId": lead.agent_id, "workspaceId": first.id}),
    )
    .await
    .unwrap();
    let assigned = assign_with(
        &state,
        &leader,
        &worker.id,
        "Check logs",
        json!({"workspaceId": first.id}),
    )
    .await
    .unwrap();
    let id = assigned["sessionId"].as_str().unwrap();
    let error = assign_with(
        &state,
        &leader,
        &worker.id,
        "Check inputs",
        json!({"workspaceId": repo.id, "targetSessionId": id}),
    )
    .await
    .unwrap_err();
    assert_eq!(error.code, -32009);
    assert!(error.message.contains("工作区"));
    assert_eq!(
        state.store.sessions_for_todo(&todo.id).await.unwrap().len(),
        2
    );
    cleanup(state).await;
}

#[tokio::test]
async fn adoption_requires_a_successful_latest_turn_even_after_a_previous_reply() {
    async fn record(state: &AppState, mut event: SessionEvent) {
        let _update = state.session_updates.lock().await;
        crate::events::record_locked(state, &mut event, true)
            .await
            .unwrap();
    }

    let state = fixture().await;
    let (group, lead) = team(&state, "Lead", vec![]).await;
    let worker = member(&state, &group, "Worker").await;
    let (todo, leader) = lead_session(&state, &group, &lead).await;
    let assigned = assign(&state, &leader, &worker.id, "Check").await;
    let id = assigned["sessionId"].as_str().unwrap();
    state.runtime_manager.stop(id).await.unwrap();
    let event = |kind| SessionEvent::new(id, 0, kind);
    let mut reply = event(SessionEventKind::AssistantMessage);
    reply.text = Some("Earlier result".into());
    record(&state, reply).await;
    record(
        &state,
        event(SessionEventKind::TurnCompleted).status("completed"),
    )
    .await;
    for (next, outcome) in [
        (event(SessionEventKind::TurnStarted), None),
        (
            event(SessionEventKind::TurnCompleted).status("failed"),
            Some(SessionTurnOutcome::Failed),
        ),
    ] {
        record(&state, next).await;
        record(
            &state,
            agenta_runtime::status_event(id, SessionStatus::WaitingInput),
        )
        .await;
        let saved = state.store.get_session(id).await.unwrap().unwrap();
        assert_eq!(saved.status, SessionStatus::WaitingInput);
        assert_eq!(saved.last_turn_outcome, outcome);
        assert_eq!(accept(&state, &leader, id).await.unwrap_err().code, -32009);
    }
    let saved = state.store.get_session(id).await.unwrap().unwrap();
    assert!(saved.assignment.unwrap().accepted_at.is_none());
    assert!(
        agenta_core::memory::list(&state.store, MemoryScope::Todo, &todo.id)
            .await
            .unwrap()
            .is_empty()
    );
    cleanup(state).await;
}

#[tokio::test]
async fn adoption_commits_once_and_requires_an_open_todo() {
    let state = fixture().await;
    let (group, lead) = team(&state, "Lead", vec![]).await;
    let worker = member(&state, &group, "Worker").await;
    let (todo, leader) = lead_session(&state, &group, &lead).await;
    let assigned = assign(&state, &leader, &worker.id, "Check").await;
    let id = assigned["sessionId"].as_str().unwrap();
    state.runtime_manager.stop(id).await.unwrap();
    let mut ready = state.store.get_session(id).await.unwrap().unwrap();
    ready.status = SessionStatus::WaitingInput;
    ready.last_turn_outcome = Some(SessionTurnOutcome::Completed);
    state.store.save_session(&ready).await.unwrap();

    let timer = dispatch(
        &state,
        "session.followup",
        Some(json!({"sessionId": id, "delaySeconds": 60, "prompt": "检查结果"})),
    )
    .await
    .unwrap();

    // Fail the follow-up cleanup after the session update so the whole
    // adoption transaction has to roll back.
    sqlx::query(
        "CREATE TRIGGER fail_adoption BEFORE DELETE ON routines
         BEGIN SELECT RAISE(ABORT, 'injected routine failure'); END",
    )
    .execute(state.store.pool())
    .await
    .unwrap();
    let err = accept(&state, &leader, id).await.unwrap_err();
    assert!(err.message.contains("injected routine failure"));
    let saved = state.store.get_session(id).await.unwrap().unwrap();
    assert_eq!(json!(saved.assignment), assigned["assignment"]);
    assert!(
        agenta_core::routines::find(&state.store, timer["id"].as_str().unwrap())
            .await
            .unwrap()
            .is_some()
    );
    sqlx::query("DROP TRIGGER fail_adoption")
        .execute(state.store.pool())
        .await
        .unwrap();

    let mut closed = todo.clone();
    for status in [TodoStatus::Done, TodoStatus::Archived] {
        closed.status = status;
        state.store.save_todo(&closed).await.unwrap();
        assert_eq!(steer(&state, &leader, id).await.unwrap_err().code, -32009);
        assert_eq!(accept(&state, &leader, id).await.unwrap_err().code, -32009);
    }
    state.store.save_todo(&todo).await.unwrap();
    let (left, right) = tokio::join!(accept(&state, &leader, id), accept(&state, &leader, id));
    assert_ne!(left.is_ok(), right.is_ok());
    assert_eq!(left.err().or(right.err()).unwrap().code, -32009);
    let memories = agenta_core::memory::list(&state.store, MemoryScope::Todo, &todo.id)
        .await
        .unwrap();
    assert!(memories.is_empty());
    assert!(state
        .store
        .get_session(id)
        .await
        .unwrap()
        .unwrap()
        .assignment
        .unwrap()
        .accepted_at
        .is_some());
    assert!(
        agenta_core::routines::find(&state.store, timer["id"].as_str().unwrap())
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(
        json!(state.store.get_todo(&todo.id).await.unwrap().unwrap()),
        json!(todo)
    );
    cleanup(state).await;
}

#[tokio::test]
async fn a_stopped_member_keeps_queued_work_even_if_the_turn_finishes_normally() {
    // Hold runtime events to reproduce a stop racing with a final successful turn.
    let state = fixture().await;
    let (group, lead) = team(&state, "Lead", vec![]).await;
    let worker = member(&state, &group, "Worker").await;
    let (_, leader) = lead_session(&state, &group, &lead).await;
    let assigned = assign(&state, &leader, &worker.id, "Check logs").await;
    let id = assigned["sessionId"].as_str().unwrap();
    let mut session = state.store.get_session(id).await.unwrap().unwrap();
    for status in [
        SessionStatus::WaitingApproval,
        SessionStatus::Failed,
        SessionStatus::Interrupted,
        SessionStatus::Running,
    ] {
        session.status = status;
        state.store.save_session(&session).await.unwrap();
        assert_eq!(accept(&state, &leader, id).await.unwrap_err().code, -32009);
    }
    dispatch(&state, "session.interrupt", Some(json!({"sessionId": id})))
        .await
        .unwrap();
    assert_eq!(
        steer(&state, &leader, id).await.unwrap()["steerStatus"],
        "paused"
    );
    state.runtime_manager.stop(id).await.unwrap();
    {
        let _update = state.session_updates.lock().await;
        let mut end = SessionEvent::new(id, 0, SessionEventKind::TurnCompleted).status("completed");
        crate::events::record_locked(&state, &mut end, true)
            .await
            .unwrap();
        let mut idle = agenta_runtime::status_event(id, SessionStatus::WaitingInput);
        crate::events::record_locked(&state, &mut idle, true)
            .await
            .unwrap();
    }
    let blocked = accept(&state, &leader, id).await.unwrap_err();
    assert_eq!(blocked.code, -32009);
    assert!(blocked.message.contains("暂停"));
    let queue = conversation_queue::list(&state, id).await.unwrap();
    assert!(queue.paused && queue.sending_id.is_none());
    assert_eq!(queue.messages.len(), 1);
    assert!(!state.runtime_manager.is_running(id).await);

    // Only the user's explicit removal clears the outstanding instruction.
    dispatch(
        &state,
        "session.queueRemove",
        Some(json!({"sessionId": id, "id": queue.messages[0].id})),
    )
    .await
    .unwrap();
    accept(&state, &leader, id).await.unwrap();
    assert!(!state.runtime_manager.is_running(id).await);
    cleanup(state).await;
}

#[tokio::test]
async fn member_answer_reaches_its_session_while_the_lead_is_busy_with_another_question() {
    use crate::scheduler::deliver_next_for_test;
    use agenta_core::actions;

    let (state, events) = fixture_with_events().await;
    let (group, lead) = team(&state, "Lead", vec![]).await;
    let member = member(&state, &group, "Worker").await;
    let mut updates = state.broadcast_tx.subscribe();
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let (todo, leader) = lead_session(&state, &group, &lead).await;
    wait_for_input(&mut updates, &leader.id).await;
    let assigned = assign(&state, &leader, &member.id, "Check input").await;
    let id = assigned["sessionId"].as_str().unwrap();
    wait_for_input(&mut updates, id).await;

    // Keep the lead's fake turn streaming throughout the reply, without
    // relying on a fixed sleep to guess when that turn has started.
    dispatch(
        &state,
        "session.send",
        Some(json!({"sessionId": leader.id, "text": "Review ".repeat(400)})),
    )
    .await
    .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            if let ServerEvent::SessionUpserted { session } = updates.recv().await.unwrap() {
                if session.id == leader.id && session.status == SessionStatus::Running {
                    break;
                }
            }
        }
    })
    .await
    .unwrap();
    let ask = |caller: &str, question: &str| {
        dispatch(
            &state,
            "session.askUser",
            Some(json!({"sessionId": caller, "question": question})),
        )
    };
    let question = ask(id, "Which input?").await.unwrap();
    let other = ask(&leader.id, "When to release?").await.unwrap();
    assert_eq!(accept(&state, &leader, id).await.unwrap_err().code, -32009);
    dispatch(
        &state,
        "approval.resolve",
        Some(json!({"id": question["id"], "decision": "answer", "feedback": "Use input B"})),
    )
    .await
    .unwrap();
    let blocked = accept(&state, &leader, id).await.unwrap_err();
    assert_eq!(blocked.code, -32009);
    assert!(blocked.message.contains("未送达"));
    let busy = state.store.get_session(&leader.id).await.unwrap().unwrap();
    assert_eq!(busy.status, SessionStatus::Running);
    let mut updates = state.broadcast_tx.subscribe();
    assert!(deliver_next_for_test(&state).await.unwrap());
    assert!(
        !actions::has_queued_question_reply_on(state.store.pool(), &todo.id, Some(id))
            .await
            .unwrap()
    );
    wait_for_input(&mut updates, id).await;
    assert!(!deliver_next_for_test(&state).await.unwrap());
    let answer = json!({
        "actionId": question["id"], "question": "Which input?", "answer": "Use input B"
    });
    for (session_id, expected) in [(id, 1), (leader.id.as_str(), 0)] {
        let history = state.store.list_events(session_id, None).await.unwrap();
        let replies: Vec<_> = history
            .iter()
            .filter(|event| {
                event.kind == SessionEventKind::UserMessage
                    && event
                        .text
                        .as_deref()
                        .is_some_and(|text| text.contains("Use input B"))
            })
            .collect();
        assert_eq!(replies.len(), expected);
        for reply in replies {
            assert_eq!(reply.data.as_ref().unwrap()["questionAnswer"], answer);
        }
    }
    let pending = actions::pending_for_todo(&state.store, &todo.id)
        .await
        .unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].id, other["id"]);
    assert_eq!(pending[0].session_id, leader.id);
    let saved = state.store.get_todo(&todo.id).await.unwrap().unwrap();
    assert_eq!(saved.status, TodoStatus::NeedsMe);
    assert_eq!(
        saved.needs_me_reason,
        Some(actions::pending_reason(&pending[0]))
    );
    accept(&state, &leader, id).await.unwrap();
    consumer.abort();
    cleanup(state).await;
}

// Seed the persisted child-Todo format directly. New RPC calls only create assignments.
async fn legacy_member_session(state: &AppState) -> (Session, Session) {
    let (group, lead) = team(state, "Lead", vec![]).await;
    let worker = member(state, &group, "Worker").await;
    let (parent, leader) = lead_session(state, &group, &lead).await;
    let id = new_id();
    let child = service::create_todo(
        &state.store,
        CreateTodoParams {
            title: "Check".into(),
            parent_id: Some(parent.id.clone()),
            group_id: Some(group.id.clone()),
            assignee_agent_id: Some(worker.id.clone()),
            status: Some(TodoStatus::InProgress),
            temporary_workspace: Some(true),
            source: Some(SourceRef {
                kind: SourceKind::Agent,
                label: "委派自组长".into(),
                url: None,
                external_id: Some(parent.id),
                detail: Some(
                    json!({
                        "sourceAgentId": lead.agent_id, "sourceSessionId": leader.id,
                        "targetAgentId": worker.id, "targetSessionId": id,
                    })
                    .to_string(),
                ),
            }),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let _update = state.session_updates.lock().await;
    let session = create_session_locked(
        state,
        CreateSessionParams {
            todo_id: Some(child.id),
            group_id: Some(group.id),
            agent_id: Some(worker.id),
            initial_prompt: Some("Verify".into()),
            ..Default::default()
        },
        id,
    )
    .await
    .unwrap();
    assert!(session.assignment.is_none());
    (leader, session)
}

#[tokio::test]
async fn legacy_child_without_a_recorded_outcome_can_still_be_accepted() {
    let state = fixture().await;
    let (leader, mut child) = legacy_member_session(&state).await;
    state.runtime_manager.stop(&child.id).await.unwrap();
    child.status = SessionStatus::WaitingInput;
    child.last_turn_outcome = None;
    state.store.save_session(&child).await.unwrap();
    let accepted = accept(&state, &leader, child.todo_id.as_deref().unwrap())
        .await
        .unwrap();
    assert_eq!(accepted["todo"]["status"], "done");
    cleanup(state).await;
}

#[tokio::test]
async fn legacy_delegation_falls_back_for_old_records_and_reassignment() {
    let state = fixture().await;
    let (leader, mut origin) = legacy_member_session(&state).await;
    let id = origin.todo_id.as_deref().unwrap();
    let mut todo = state.store.get_todo(id).await.unwrap().unwrap();
    let replacement = launch(&state, json!({"todoId": id, "agentId": origin.agent_id}))
        .await
        .unwrap();
    origin.status = SessionStatus::WaitingInput;
    state.store.save_session(&origin).await.unwrap();
    let check = || {
        dispatch(
            &state,
            "delegation.list",
            Some(json!({"sessionId": leader.id, "todoId": id})),
        )
    };
    let listed = check().await.unwrap();
    assert_eq!(listed.as_array().unwrap().len(), 1);
    assert_eq!(listed[0]["todo"]["id"], id);
    assert_eq!(listed[0]["sessionId"], origin.id);
    assert!(listed[0]["assignment"].is_null());

    let mut old = todo.clone();
    let source = old.source.as_mut().unwrap();
    let mut detail: Value = serde_json::from_str(source.detail.as_deref().unwrap()).unwrap();
    assert_eq!(detail["targetSessionId"], origin.id);
    detail.as_object_mut().unwrap().remove("targetSessionId");
    source.detail = Some(detail.to_string());
    state.store.save_todo(&old).await.unwrap();
    assert_eq!(check().await.unwrap()[0]["sessionId"], replacement.id);
    assert_eq!(
        steer(&state, &leader, id).await.unwrap()["sessionId"],
        replacement.id
    );
    assert!(conversation_queue::list(&state, &origin.id)
        .await
        .unwrap()
        .messages
        .is_empty());

    let reassigned = launch(&state, json!({"todoId": id, "agentId": leader.agent_id}))
        .await
        .unwrap();
    todo.assignee_agent_id = Some(leader.agent_id.clone());
    state.store.save_todo(&todo).await.unwrap();
    assert_eq!(check().await.unwrap()[0]["sessionId"], reassigned.id);
    cleanup(state).await;
}

#[tokio::test]
async fn legacy_steer_reports_paused_without_resuming_or_retrying() {
    let state = fixture().await;
    let (leader, mut origin) = legacy_member_session(&state).await;
    let mut expected = 0;
    for status in [
        SessionStatus::Interrupted,
        SessionStatus::Failed,
        SessionStatus::WaitingInput,
    ] {
        origin.status = status;
        state.store.save_session(&origin).await.unwrap();
        let result = dispatch(
            &state,
            "delegation.steer",
            Some(json!({"sessionId": leader.id, "todoId": origin.todo_id, "message": "Review"})),
        )
        .await
        .unwrap();
        assert_eq!(result["steerStatus"], "paused");
        assert_eq!(result["sessionStatus"], json!(status));
        let error = accept(&state, &leader, origin.todo_id.as_deref().unwrap())
            .await
            .unwrap_err();
        assert_eq!(error.code, -32009);
        assert!(error.message.contains("暂停"));
        let queue = conversation_queue::list(&state, &origin.id).await.unwrap();
        expected += 1;
        assert!(queue.paused && queue.sending_id.is_none());
        assert_eq!(queue.messages.len(), expected);
    }
    cleanup(state).await;
}

#[tokio::test]
async fn legacy_steer_distinguishes_the_new_instruction_from_an_in_flight_one() {
    let (state, events) = fixture_with_events().await;
    let (leader, origin) = legacy_member_session(&state).await;
    let mut updates = state.broadcast_tx.subscribe();
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    wait_for_input(&mut updates, &origin.id).await;
    // Hold the delivery receipt until both calls have returned.
    consumer.abort();
    let _ = consumer.await;
    let steer = |message: &str| {
        dispatch(
            &state,
            "delegation.steer",
            Some(json!({"sessionId": leader.id, "todoId": origin.todo_id, "message": message})),
        )
    };
    let first = steer("First").await.unwrap();
    assert_eq!(first["steerStatus"], "sending");
    assert_eq!(first["sessionStatus"], "starting");
    assert_eq!(
        accept(&state, &leader, origin.todo_id.as_deref().unwrap())
            .await
            .unwrap_err()
            .code,
        -32009
    );
    assert_eq!(steer("Second").await.unwrap()["steerStatus"], "queued");
    let queue = conversation_queue::list(&state, &origin.id).await.unwrap();
    assert_eq!(queue.messages.len(), 2);
    assert_eq!(queue.sending_id.as_ref(), Some(&queue.messages[0].id));
    cleanup(state).await;
}

#[tokio::test]
async fn legacy_acceptance_waits_for_review_and_delivery_of_rejected_work() {
    let (state, events) = fixture_with_events().await;
    let (leader, worker) = legacy_member_session(&state).await;
    let id = worker.todo_id.as_deref().unwrap();
    let mut updates = state.broadcast_tx.subscribe();
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    wait_for_input(&mut updates, &worker.id).await;
    let review = dispatch(
        &state,
        "approval.request",
        Some(json!({
            "sessionId": worker.id, "title": "Review", "detail": "First pass",
            "action": {"kind": "todoComplete"}
        })),
    )
    .await
    .unwrap();
    assert_eq!(accept(&state, &leader, id).await.unwrap_err().code, -32009);
    dispatch(
        &state,
        "approval.resolve",
        Some(json!({"id": review["id"], "decision": "reject", "feedback": "Add evidence"})),
    )
    .await
    .unwrap();
    let error = accept(&state, &leader, id).await.unwrap_err();
    assert_eq!(error.code, -32009);
    assert!(error.message.contains("未送达"));
    assert!(state
        .store
        .get_todo(id)
        .await
        .unwrap()
        .unwrap()
        .status
        .is_open());

    let mut updates = state.broadcast_tx.subscribe();
    assert!(crate::scheduler::deliver_next_for_test(&state)
        .await
        .unwrap());
    wait_for_input(&mut updates, &worker.id).await;
    let history = state.store.list_events(&worker.id, None).await.unwrap();
    assert!(history.iter().any(|event| {
        event.kind == SessionEventKind::UserMessage
            && event
                .text
                .as_deref()
                .is_some_and(|text| text.contains("Add evidence"))
    }));
    let accepted = accept(&state, &leader, id).await.unwrap();
    assert_eq!(accepted["todo"]["status"], "done");
    assert_eq!(accepted["sessionId"], worker.id);
    assert!(!crate::scheduler::deliver_next_for_test(&state)
        .await
        .unwrap());
    consumer.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn legacy_delegation_acceptance_rolls_back_and_only_one_lead_session_can_win() {
    use agenta_core::{actions, memory, routines};

    let (state, events) = fixture_with_events().await;
    let (leader, child) = legacy_member_session(&state).await;
    let parent_id = leader.todo_id.as_deref().unwrap();
    let other = launch(
        &state,
        json!({"todoId": parent_id, "initialPrompt": "Review"}),
    )
    .await
    .unwrap();
    let id = child.todo_id.as_deref().unwrap();
    let mut updates = state.broadcast_tx.subscribe();
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    wait_for_input(&mut updates, &child.id).await;
    let question = dispatch(
        &state,
        "session.askUser",
        Some(json!({"sessionId": child.id, "question": "Publish?"})),
    )
    .await
    .unwrap();
    let timer = dispatch(
        &state,
        "session.followup",
        Some(json!({"sessionId": child.id, "delaySeconds": 60, "prompt": "Follow up"})),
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
    for (name, target) in [("fail_expire", "UPDATE ON pending_actions")] {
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
        assert!(memory::list(&state.store, MemoryScope::Todo, parent_id)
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
    assert!(memory::list(&state.store, MemoryScope::Todo, parent_id)
        .await
        .unwrap()
        .is_empty());
    let completed = state.store.get_todo(id).await.unwrap().unwrap();
    assert_eq!(completed.status, TodoStatus::Done);
    assert_eq!(completed.progress, 100);
    assert_eq!(json!(completed.source), json!(before.source));
    assert!(completed.completed_at.is_some());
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
            "sessionId": child.id, "title": "Late", "detail": "Late result",
            "action": {"kind": "githubComment", "url": "https://github.com/acme/demo/pull/7", "body": "Done"}
        })),
    )
    .await;
    assert_eq!(late.unwrap_err().code, -32009);
    assert!(actions::pending_for_todo(&state.store, id)
        .await
        .unwrap()
        .is_empty());
    consumer.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn plan_ownership_survives_another_chat_and_transfers_when_archived() {
    let state = fixture().await;
    let (group, lead) = team(&state, "Lead", vec![]).await;
    let (todo, first) = lead_session(&state, &group, &lead).await;
    let second = launch(
        &state,
        json!({"todoId": todo.id, "agentId": first.agent_id, "initialPrompt":"Second"}),
    )
    .await
    .unwrap();
    let plan = |session: &Session| {
        SessionEvent::new(&session.id, 0, SessionEventKind::Plan)
            .data(json!({"steps":[{"title": session.id, "status":"completed"}]}))
    };
    let lock = state.session_updates.lock().await;
    for s in [&first, &second] {
        crate::events::record_locked(&state, &mut plan(s), true)
            .await
            .unwrap();
        let shared = state.store.get_todo(&todo.id).await.unwrap().unwrap();
        assert_eq!(shared.plan_session_id.as_ref(), Some(&first.id));
        assert_eq!(shared.plan[0].title, first.id);
    }
    let mut archived = state.store.get_session(&first.id).await.unwrap().unwrap();
    archived.status = SessionStatus::Archived;
    state.store.save_session(&archived).await.unwrap();
    crate::events::record_locked(&state, &mut plan(&second), true)
        .await
        .unwrap();
    let shared = state.store.get_todo(&todo.id).await.unwrap().unwrap();
    assert_eq!(shared.plan_session_id, Some(second.id));
    drop(lock);
    cleanup(state).await;
}

#[tokio::test]
async fn recovery_rechecks_member_grants_and_current_todo_owner() {
    let state = fixture().await;
    let (group, lead) = team(&state, "Lead", vec![]).await;
    let worker = member(&state, &group, "Worker").await;
    let (mut todo, leader) = lead_session(&state, &group, &lead).await;
    let assigned = assign(&state, &leader, &worker.id, "Check").await;
    let mut target = state
        .store
        .get_session(assigned["sessionId"].as_str().unwrap())
        .await
        .unwrap()
        .unwrap();
    let mut main = leader;
    for s in [&mut main, &mut target] {
        s.status = SessionStatus::Interrupted;
        s.native_session_id = Some("previous-thread".into());
        s.runtime = RuntimeKind::Codex;
        s.turn_id = None;
        assert!(service::allows_native_recovery(&state.store, s)
            .await
            .unwrap());
    }
    todo.assignee_agent_id = Some(worker.id);
    todo.assignee_is_explicit = true;
    state.store.save_todo(&todo).await.unwrap();
    for s in [&main, &target] {
        assert!(!service::allows_native_recovery(&state.store, s)
            .await
            .unwrap());
    }
    todo.assignee_agent_id = Some(lead.agent_id);
    state.store.save_todo(&todo).await.unwrap();
    target.membership_id = Some("removed".into());
    assert!(!service::allows_native_recovery(&state.store, &target)
        .await
        .unwrap());
    cleanup(state).await;
}

#[tokio::test]
async fn attaching_group_to_todo_syncs_open_lead_session_and_enables_delegation() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut updates = state.broadcast_tx.subscribe();
    let (group, lead) = team(&state, "Lead", vec![]).await;
    let worker = member(&state, &group, "Worker").await;
    agenta_core::memory::remember(
        &state.store,
        MemoryScope::Group,
        &group.id,
        "小组共享约束：先跑单测",
        None,
        Utc::now(),
    )
    .await
    .unwrap();
    let todo = service::create_todo(
        &state.store,
        CreateTodoParams {
            title: "先独立讨论后入组".into(),
            assignee_agent_id: Some(lead.agent_id.clone()),
            temporary_workspace: Some(true),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let mut leader = launch(
        &state,
        json!({
            "todoId": todo.id,
            "agentId": lead.agent_id,
            "temporaryWorkspace": true,
            "initialPrompt": "Plan",
        }),
    )
    .await
    .unwrap();
    wait_for_input(&mut updates, &leader.id).await;
    assert!(leader.group_id.is_none());
    leader = state.store.get_session(&leader.id).await.unwrap().unwrap();
    leader.native_session_id = Some("native-lead".into());
    state.store.save_session(&leader).await.unwrap();

    dispatch(
        &state,
        "todo.update",
        Some(json!({"id": todo.id, "groupId": group.id})),
    )
    .await
    .unwrap();

    let updated = state.store.get_session(&leader.id).await.unwrap().unwrap();
    assert_eq!(updated.group_id.as_ref(), Some(&group.id));
    assert_eq!(updated.membership_id.as_ref(), Some(&lead.id));

    let events = state.store.list_events(&leader.id, None).await.unwrap();
    let sync_event = events
        .iter()
        .find(|event| {
            event.kind == SessionEventKind::Notice
                && event
                    .data
                    .as_ref()
                    .and_then(|data| data.get("groupContextSync"))
                    .is_some()
        })
        .expect("groupContextSync notice persisted");
    assert_eq!(sync_event.data.as_ref().unwrap()["groupContextSync"]["groupId"], group.id);
    assert_eq!(sync_event.data.as_ref().unwrap()["groupContextSync"]["isLead"], true);

    let pending_notes = crate::rpc::pending_group_context_notes(&state, &updated)
        .await
        .unwrap()
        .expect("pending group context notes before next turn");
    let rendered = pending_notes.render();
    assert!(rendered.contains(&group.name));
    assert!(rendered.contains("组长"));
    assert!(rendered.contains(&worker.id));
    assert!(!rendered.contains("delegate"));
    assert!(!rendered.contains("Agenta 工具"));
    assert!(pending_notes.entries.iter().any(|entry| {
        entry.key == "agenta_group"
            && !entry.trusted
            && entry.text.contains(&group.name)
            && entry.text.contains(&worker.id)
    }));
    assert!(pending_notes
        .entries
        .iter()
        .all(|entry| entry.key != "agenta_tools"));
    assert!(pending_notes
        .entries
        .iter()
        .all(|entry| !entry.trusted || !entry.text.contains(&worker.id)));

    let current = context(&state, &leader.id).await;
    assert_eq!(current["groupId"], group.id);
    assert_eq!(current["groupMemberDetails"][0]["agentId"], worker.id);

    let recalled = dispatch(
        &state,
        "memory.recall",
        Some(json!({"sessionId": leader.id, "scope": "group"})),
    )
    .await
    .unwrap();
    assert_eq!(recalled.as_array().unwrap().len(), 1);
    assert!(recalled[0]["content"].as_str().unwrap().contains("先跑单测"));

    dispatch(
        &state,
        "session.send",
        Some(json!({"sessionId": leader.id, "text": "Dispatch worker"})),
    )
    .await
    .unwrap();
    wait_for_input(&mut updates, &leader.id).await;
    assert!(crate::rpc::pending_group_context_notes(&state, &updated)
        .await
        .unwrap()
        .is_none());

    let assigned = assign(&state, &updated, &worker.id, "Check details").await;
    assert_eq!(assigned["todo"]["id"], todo.id);
    assert_eq!(assigned["agentName"], "Worker");

    consumer.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn startup_reconciliation_heals_historical_ungrouped_lead_session_without_overwriting_other_group() {
    let state = fixture().await;
    let (group, lead) = team(&state, "Lead", vec![]).await;
    let (other, _) = team(&state, "Other", vec![]).await;
    let outsider = member(&state, &other, "Outsider").await;
    let mut todo = Todo::new("Historical grouped todo");
    todo.group_id = Some(group.id.clone());
    todo.temporary_workspace = true;
    state.store.save_todo(&todo).await.unwrap();

    let now = Utc::now();
    let make_session = |agent_id: String, group_id: Option<String>, status: SessionStatus| Session {
        native_artifact_origins: None,
        agent_name_snapshot: None,
        agent_color_snapshot: None,
        group_name_snapshot: None,
        id: new_id(),
        todo_id: Some(todo.id.clone()),
        agent_id,
        group_id,
        membership_id: None,
        workspace_id: None,
        worktree_path: Some(state.home.to_string_lossy().into_owned()),
        branch: None,
        base_branch: None,
        runtime: RuntimeKind::Antigravity,
        model: "gemini-pro".into(),
        effort: Effort::High,
        reasoning_effort: None,
        codex_options: None,
        acp_options: None,
        status,
        title: "Historical session".into(),
        sidebar: None,
        native_session_id: Some(format!("native-{}", new_id())),
        turn_id: None,
        pending_approval: None,
        unread: false,
        event_count: 0,
        created_at: now,
        updated_at: now,
        last_event_at: None,
        last_turn_at: None,
        assignment_history: Vec::new(),
        default_approval_reviewer: ApprovalReviewer::User,
        last_turn_outcome: None,
        codex_account_id: None,
        assignment: None,
    };

    let mut lead_hist = make_session(lead.agent_id.clone(), None, SessionStatus::Interrupted);
    let mut restart_notice = SessionEvent::new(&lead_hist.id, 0, SessionEventKind::Notice);
    restart_notice.text = Some("agentad 重启，会话已中断".into());
    restart_notice.data = Some(json!({
        "interruption": "daemonRestart",
        "turnId": "acp-turn-1",
        "wasWaitingApproval": false,
    }));
    state
        .store
        .save_session_with_event(&mut lead_hist, &mut restart_notice)
        .await
        .unwrap();

    let other_hist = make_session(lead.agent_id.clone(), Some(other.id.clone()), SessionStatus::WaitingInput);
    state.store.save_session(&other_hist).await.unwrap();
    let outsider_hist = make_session(outsider.id.clone(), None, SessionStatus::WaitingInput);
    state.store.save_session(&outsider_hist).await.unwrap();
    let completed_hist = make_session(lead.agent_id.clone(), None, SessionStatus::Completed);
    state.store.save_session(&completed_hist).await.unwrap();

    let synced = crate::rpc::reconcile_ungrouped_todo_sessions(&state)
        .await
        .unwrap();
    assert_eq!(synced, 1);

    let healed = state.store.get_session(&lead_hist.id).await.unwrap().unwrap();
    assert_eq!(healed.group_id.as_ref(), Some(&group.id));
    assert_eq!(healed.membership_id.as_ref(), Some(&lead.id));
    // Even though groupContextSync Notice was appended after daemonRestart,
    // restart_candidate_seq must still locate the daemonRestart marker.
    assert_eq!(
        service::restart_candidate_seq(&state.store, &healed)
            .await
            .unwrap(),
        Some(restart_notice.seq)
    );
    assert_eq!(
        state
            .store
            .get_session(&other_hist.id)
            .await
            .unwrap()
            .unwrap()
            .group_id
            .as_ref(),
        Some(&other.id)
    );
    assert!(state
        .store
        .get_session(&outsider_hist.id)
        .await
        .unwrap()
        .unwrap()
        .group_id
        .is_none());
    assert!(state
        .store
        .get_session(&completed_hist.id)
        .await
        .unwrap()
        .unwrap()
        .group_id
        .is_none());
    cleanup(state).await;
}

#[tokio::test]
async fn legacy_group_flags_never_stop_or_orphan_live_sessions() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut updates = state.broadcast_tx.subscribe();
    let (mut tight_group, lead) = team(&state, "Tight", vec![]).await;
    tight_group.permissions.can_write = false;
    state.store.save_group(&tight_group).await.unwrap();

    let idle_todo = service::create_todo(
        &state.store,
        CreateTodoParams {
            title: "Idle tighten".into(),
            assignee_agent_id: Some(lead.agent_id.clone()),
            temporary_workspace: Some(true),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let idle_session = launch(
        &state,
        json!({
            "todoId": idle_todo.id,
            "agentId": lead.agent_id,
            "temporaryWorkspace": true,
            "initialPrompt": "Idle first",
        }),
    )
    .await
    .unwrap();
    wait_for_input(&mut updates, &idle_session.id).await;
    assert!(state.runtime_manager.is_running(&idle_session.id).await);

    dispatch(
        &state,
        "todo.update",
        Some(json!({"id": idle_todo.id, "groupId": tight_group.id})),
    )
    .await
    .unwrap();
    assert!(state.runtime_manager.is_running(&idle_session.id).await);
    assert_eq!(
        state
            .store
            .get_session(&idle_session.id)
            .await
            .unwrap()
            .unwrap()
            .group_id
            .as_ref(),
        Some(&tight_group.id)
    );

    let busy_todo = service::create_todo(
        &state.store,
        CreateTodoParams {
            title: "Busy tighten".into(),
            assignee_agent_id: Some(lead.agent_id.clone()),
            temporary_workspace: Some(true),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let busy_session = launch(
        &state,
        json!({
            "todoId": busy_todo.id,
            "agentId": lead.agent_id,
            "temporaryWorkspace": true,
            "initialPrompt": "Busy first",
        }),
    )
    .await
    .unwrap();
    wait_for_input(&mut updates, &busy_session.id).await;
    dispatch(
        &state,
        "session.send",
        Some(json!({"sessionId": busy_session.id, "text": "Work ".repeat(400)})),
    )
    .await
    .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            if let ServerEvent::SessionUpserted { session } = updates.recv().await.unwrap() {
                if session.id == busy_session.id && session.status == SessionStatus::Running {
                    break;
                }
            }
        }
    })
    .await
    .unwrap();

    dispatch(
        &state,
        "todo.update",
        Some(json!({"id": busy_todo.id, "groupId": tight_group.id})),
    )
    .await
    .unwrap();
    assert!(state.runtime_manager.is_running(&busy_session.id).await);
    assert!(state
        .store
        .get_session(&busy_session.id)
        .await
        .unwrap()
        .unwrap()
        .group_id
        .as_ref() == Some(&tight_group.id));

    consumer.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn handoff_to_group_lead_attaches_ungrouped_session_to_todo_group() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut updates = state.broadcast_tx.subscribe();
    let (group, lead) = team(&state, "Lead", vec![]).await;
    let worker = member(&state, &group, "Worker").await;
    let outsider = service::default_agent(RuntimeKind::Fake, "fake", Effort::Medium, "Outsider");
    state.store.save_agent(&outsider).await.unwrap();
    let todo = service::create_todo(
        &state.store,
        CreateTodoParams {
            title: "Outsider then handover".into(),
            temporary_workspace: Some(true),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let session = launch(
        &state,
        json!({
            "todoId": todo.id,
            "agentId": outsider.id,
            "temporaryWorkspace": true,
            "initialPrompt": "Start",
        }),
    )
    .await
    .unwrap();
    wait_for_input(&mut updates, &session.id).await;

    dispatch(
        &state,
        "todo.update",
        Some(json!({"id": todo.id, "groupId": group.id})),
    )
    .await
    .unwrap();
    assert!(state
        .store
        .get_session(&session.id)
        .await
        .unwrap()
        .unwrap()
        .group_id
        .is_none());

    let configured = dispatch(
        &state,
        "session.configureTarget",
        Some(json!({"sessionId": session.id, "agentId": lead.agent_id})),
    )
    .await
    .unwrap();
    assert_eq!(configured["groupId"], group.id);
    assert_eq!(configured["membershipId"], lead.id);

    let saved = state.store.get_session(&session.id).await.unwrap().unwrap();
    let assigned = assign(&state, &saved, &worker.id, "Delegated after handoff").await;
    assert_eq!(assigned["todo"]["id"], todo.id);

    consumer.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn scoped_queries_validate_paging_and_include_only_authorized_legacy_children() {
    let state = fixture().await;
    let (group, lead) = team(&state, "Lead", vec![]).await;
    let (parent, leader) = lead_session(&state, &group, &lead).await;
    let query = |mut params: Value| {
        params["sessionId"] = json!(leader.id);
        dispatch(&state, "delegation.query", Some(params))
    };
    for invalid in [
        json!({"limit":0}),
        json!({"limit":51}),
        json!({"scope":"unknown"}),
        json!({"messageOffset":1}),
    ] {
        assert_eq!(query(invalid).await.unwrap_err().code, -32602);
    }
    let mut child = parent.clone();
    child.parent_id = Some(parent.id.clone());
    child.id = new_id();
    state.store.save_todo(&child).await.unwrap();
    child.id = new_id();
    child.status = agenta_protocol::TodoStatus::Done;
    state.store.save_todo(&child).await.unwrap();
    let done = child.id.clone();
    child.id = new_id();
    child.group_id = None;
    state.store.save_todo(&child).await.unwrap();
    let open = query(json!({})).await.unwrap();
    assert_eq!(open["scope"], "open");
    assert_eq!(open["counts"]["legacyOpen"], 1);
    assert_eq!(open["counts"]["legacyClosed"], 1);
    assert_eq!(open["items"].as_array().unwrap().len(), 1);
    assert_eq!(open["hiddenClosed"], 1);
    assert_eq!(open["hasMoreClosed"], true);
    for (scope, limit) in [("recent", 1), ("all", 50)] {
        let list = query(json!({"scope":scope,"limit":limit})).await.unwrap();
        assert_eq!(list["items"][1]["todo"]["id"], done);
        assert_eq!(list["hasMoreClosed"], false);
    }
    let old = dispatch(
        &state,
        "delegation.list",
        Some(json!({"sessionId":leader.id})),
    )
    .await
    .unwrap();
    assert_eq!(old.as_array().unwrap().len(), 2);
    assert_eq!(
        query(json!({"todoId":done})).await.unwrap()["items"][0]["todo"]["id"],
        done
    );
    assert_eq!(
        query(json!({"assignmentId":child.id})).await.unwrap()["items"],
        json!([])
    );
    cleanup(state).await;
}
