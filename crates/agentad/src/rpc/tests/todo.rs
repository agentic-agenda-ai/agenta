use super::*;

#[tokio::test]
async fn tier_warning_is_deduplicated_per_session_and_model() {
    let state = fixture().await;
    for (session, model) in [("a","m"), ("a","m"), ("a","other"), ("b","m")] {
        let mut event = SessionEvent::new(session, 0, SessionEventKind::Notice);
        event.text = Some(format!("Configured service tier `priority` is not advertised as supported for model `{model}` and will be omitted"));
        crate::events::record_locked(&state, &mut event, true).await.unwrap();
    }
    assert_eq!(state.store.event_count("a").await.unwrap(), 2);
    assert_eq!(state.store.event_count("b").await.unwrap(), 1);
    cleanup(state).await;
}

#[tokio::test]
async fn an_agent_todo_inherits_the_group_and_records_where_it_came_from() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let (group, _) = team(&state, "personal", Vec::new()).await;
    let parent = service::create_todo(
        &state.store,
        CreateTodoParams {
            title: "整理发布清单".into(),
            group_id: Some(group.id.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let session = launch(
        &state,
        json!({
            "todoId": parent.id,
            "agentId": state.store.settings("").await.unwrap().default_agent_id,
            "temporaryWorkspace": true,
        }),
    )
    .await
    .unwrap();

    let created = dispatch(
        &state,
        "todo.createFromSession",
        Some(json!({
            "sessionId": session.id,
            "title": "补充回滚步骤",
            "detail": "发布清单里缺回滚",
        })),
    )
    .await
    .unwrap();

    assert_eq!(created["title"], "补充回滚步骤");
    assert_eq!(created["groupId"], group.id);
    assert_eq!(created["description"], "发布清单里缺回滚");
    assert_eq!(created["source"]["kind"], "agent");
    // The parent Todo is the reason this exists; the session is the audit trail.
    assert_eq!(created["source"]["externalId"], parent.id);
    assert_eq!(created["source"]["detail"], session.id);
    // A finding waits for the person to schedule it.
    assert_eq!(created["status"], "ready");

    drop(consumer);
    cleanup(state).await;
}

#[tokio::test]
async fn an_agent_cannot_keep_opening_todos() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let (group, _) = team(&state, "personal", Vec::new()).await;
    let parent = service::create_todo(
        &state.store,
        CreateTodoParams {
            title: "整理发布清单".into(),
            group_id: Some(group.id.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let session = launch(
        &state,
        json!({
            "todoId": parent.id,
            "agentId": state.store.settings("").await.unwrap().default_agent_id,
            "temporaryWorkspace": true,
        }),
    )
    .await
    .unwrap();

    for index in 0..5 {
        dispatch(
            &state,
            "todo.createFromSession",
            Some(json!({"sessionId": session.id, "title": format!("发现 {index}")})),
        )
        .await
        .unwrap();
    }
    let error = dispatch(
        &state,
        "todo.createFromSession",
        Some(json!({"sessionId": session.id, "title": "再发现一个"})),
    )
    .await
    .unwrap_err();
    assert!(error.message.contains("已经由 Agent 创建"), "{}", error.message);

    drop(consumer);
    cleanup(state).await;
}

#[tokio::test]
async fn an_agent_todo_needs_a_title() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let (group, _) = team(&state, "personal", Vec::new()).await;
    let parent = dispatch(
        &state,
        "todo.create",
        Some(json!({"title": "整理发布清单", "groupId": group.id})),
    )
    .await
    .unwrap();
    let session = launch(
        &state,
        json!({
            "todoId": parent["id"],
            "agentId": state.store.settings("").await.unwrap().default_agent_id,
            "temporaryWorkspace": true,
        }),
    )
    .await
    .unwrap();

    let error = dispatch(
        &state,
        "todo.createFromSession",
        Some(json!({"sessionId": session.id, "title": "   "})),
    )
    .await
    .unwrap_err();
    assert!(error.message.contains("标题"), "{}", error.message);

    drop(consumer);
    cleanup(state).await;
}

async fn todo_for_acceptance(state: &AppState) -> (Todo, Session) {
    let (group, lead) = team(state, "Acceptance", Vec::new()).await;
    let mut todo = Todo::new("验证发布结果");
    todo.group_id = Some(group.id);
    todo.assignee_agent_id = Some(lead.agent_id);
    todo.assignee_is_explicit = true;
    todo.progress = 42;
    state.store.save_todo(&todo).await.unwrap();
    let session = launch(
        state,
        json!({"todoId": todo.id, "temporaryWorkspace": true, "initialPrompt": "检查发布结果"}),
    )
    .await
    .unwrap();
    (todo, session)
}

async fn request_review(
    state: &AppState,
    session: &Session,
    title: &str,
    action: ApprovalAction,
) -> PendingAction {
    let action = dispatch(
        state,
        "approval.request",
        Some(json!({"sessionId": session.id, "title": title, "detail": "结果已准备好", "action": action})),
    )
    .await
    .unwrap();
    serde_json::from_value(action).unwrap()
}

fn comment_review() -> ApprovalAction {
    ApprovalAction::GithubComment {
        url: "https://github.com/acme/agenta/pull/7".into(),
        body: "发布结果已核对".into(),
    }
}

#[tokio::test]
async fn repeated_acceptance_only_replaces_this_sessions_pending_delivery() {
    use agenta_core::actions;
    use agenta_protocol::PendingActionStatus;
    let state = fixture().await;
    let (todo, session) = todo_for_acceptance(&state).await;
    let mut other = session.clone();
    other.id = new_id();
    state.store.save_session(&other).await.unwrap();
    let parallel = request_review(&state, &other, "另一会话", ApprovalAction::TodoComplete).await;
    let comment = request_review(&state, &session, "评论", comment_review()).await;
    let mut old = request_review(&state, &session, "验收", ApprovalAction::TodoComplete).await;
    for n in 1..=4 {
        let title = format!("第 {n} 版");
        let current = request_review(&state, &session, &title, ApprovalAction::TodoComplete).await;
        let replaced = actions::get(&state.store, &old.id).await.unwrap().unwrap();
        assert_eq!(replaced.status, PendingActionStatus::Superseded);
        assert!(replaced.resolved_at.is_some());
        assert!(dispatch(&state, "approval.resolve", Some(json!({
            "id": old.id, "decision": "approve"
        }))).await.is_err());
        old = current;
    }
    assert_eq!(actions::pending_for_todo(&state.store, &todo.id).await.unwrap().len(), 3);
    for action in [parallel, comment, old] {
        assert_eq!(actions::get(&state.store, &action.id).await.unwrap().unwrap().status,
            PendingActionStatus::Pending);
    }
    cleanup(state).await;
}

#[tokio::test]
async fn todo_acceptance_persists_its_outcome_without_queueing_a_turn() {
    use agenta_core::{actions, automation};

    let state = fixture().await;
    let (todo, session) = todo_for_acceptance(&state).await;
    let review = request_review(&state, &session, "验收发布", ApprovalAction::TodoComplete).await;
    let other = request_review(&state, &session, "给 PR 留言", comment_review()).await;
    let before = state.store.get_todo(&todo.id).await.unwrap().unwrap();
    let mut updates = state.broadcast_tx.subscribe();
    let approve = || {
        dispatch(
            &state,
            "approval.resolve",
            Some(json!({"id": review.id, "decision": "approve"})),
        )
    };

    sqlx::query(
        "CREATE TRIGGER fail_outcome BEFORE UPDATE OF result ON pending_actions
         WHEN NEW.status='approved'
         BEGIN SELECT RAISE(ABORT, 'acceptance outcome write failed'); END",
    )
    .execute(state.store.pool())
    .await
    .unwrap();
    let error = approve().await.unwrap_err();
    assert!(error.message.contains("acceptance outcome write failed"));
    assert_eq!(
        json!(state.store.get_todo(&todo.id).await.unwrap().unwrap()),
        json!(before)
    );
    for id in [&review.id, &other.id] {
        let action = actions::get(&state.store, id).await.unwrap().unwrap();
        assert_eq!(action.status, PendingActionStatus::Pending);
        assert!(action.result.is_none());
        assert!(action.resolved_at.is_none());
    }
    assert!(automation::claim(&state.store, Utc::now())
        .await
        .unwrap()
        .is_none());
    assert!(matches!(
        updates.try_recv(),
        Err(broadcast::error::TryRecvError::Empty)
    ));

    sqlx::query("DROP TRIGGER fail_outcome")
        .execute(state.store.pool())
        .await
        .unwrap();
    let approved = approve().await.unwrap();
    assert_eq!(approved["status"], "approved");
    assert_eq!(approved["result"], "Todo 已标记为完成");
    assert!(approved["resolvedAt"].is_string());
    assert_eq!(approved["completionSnapshot"], json!(review.completion_snapshot));
    let saved = state.store.get_todo(&todo.id).await.unwrap().unwrap();
    assert_eq!(saved.status, TodoStatus::Done);
    assert_eq!(saved.progress, 100);
    assert!(saved.completed_at.is_some());
    assert!(saved.assignee_is_explicit);
    assert!(saved.needs_me_reason.is_none());
    let expired = actions::get(&state.store, &other.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(expired.status, PendingActionStatus::Failed);
    assert!(expired.result.unwrap().contains("已失效"));

    let history = dispatch(
        &state,
        "approval.listForTodo",
        Some(json!({"todoId": todo.id})),
    )
    .await
    .unwrap();
    assert!(history.as_array().unwrap().contains(&approved));
    assert!(matches!(
        updates.try_recv().unwrap(),
        ServerEvent::TodoUpserted { todo } if todo.id == saved.id && todo.status == TodoStatus::Done
    ));
    assert!(matches!(
        updates.try_recv().unwrap(),
        ServerEvent::PendingActionUpserted { action }
            if action.id == other.id && action.status == PendingActionStatus::Failed
    ));
    assert!(matches!(
        updates.try_recv().unwrap(),
        ServerEvent::PendingActionUpserted { action } if json!(action) == approved
    ));
    assert!(matches!(
        updates.try_recv().unwrap(),
        ServerEvent::BackgroundChanged { todo_id } if todo_id == todo.id
    ));

    let repeated = dispatch(
        &state,
        "approval.resolve",
        Some(json!({"id": review.id, "decision": "reject", "feedback": null})),
    )
    .await
    .unwrap_err();
    assert_eq!(repeated.code, -32009);
    assert!(repeated.message.contains("已经处理"));
    let queued: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM event_queue")
        .fetch_one(state.store.pool())
        .await
        .unwrap();
    assert_eq!(queued, 0);
    cleanup(state).await;
}

#[tokio::test]
async fn todo_acceptance_rejection_preserves_other_reasons_and_persists_feedback() {
    use agenta_core::{actions, automation};

    let mut state = fixture().await;
    let (todo, session) = todo_for_acceptance(&state).await;
    let other = request_review(&state, &session, "给 PR 留言", comment_review()).await;
    let review = request_review(&state, &session, "验收发布", ApprovalAction::TodoComplete).await;
    let reject = |feedback: Value| {
        dispatch(
            &state,
            "approval.resolve",
            Some(json!({"id": review.id, "decision": "reject", "feedback": feedback})),
        )
    };
    for invalid in [json!(42), json!(" \n\t"), json!("补".repeat(4001))] {
        assert_eq!(reject(invalid).await.unwrap_err().code, -32602);
        let pending = actions::get(&state.store, &review.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(pending.status, PendingActionStatus::Pending);
    }

    let feedback = "请补充失败用例\n再重新运行。";
    let result = format!("用户拒绝了此操作。验收反馈：{feedback}");
    let rejected = reject(json!(format!(" \n{feedback}\t "))).await.unwrap();
    assert_eq!(rejected["status"], "rejected");
    assert_eq!(rejected["result"], result);
    let saved = state.store.get_todo(&todo.id).await.unwrap().unwrap();
    assert_eq!(saved.status, TodoStatus::NeedsMe);
    assert_eq!(saved.progress, todo.progress);
    assert_eq!(
        saved.needs_me_reason.as_deref(),
        Some("等待批准：给 PR 留言")
    );
    let other = actions::get(&state.store, &other.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(other.status, PendingActionStatus::Pending);

    dispatch(
        &state,
        "todo.update",
        Some(json!({"id": todo.id, "needsMeReason": "等用户确认发布窗口"})),
    )
    .await
    .unwrap();
    let legacy = request_review(&state, &session, "再次验收", ApprovalAction::TodoComplete).await;
    let legacy = dispatch(
        &state,
        "approval.resolve",
        Some(json!({"id": legacy.id, "decision": "reject"})),
    )
    .await
    .unwrap();
    assert_eq!(legacy["result"], "用户拒绝了此操作");
    let saved = state.store.get_todo(&todo.id).await.unwrap().unwrap();
    assert_eq!(saved.status, TodoStatus::NeedsMe);
    assert_eq!(saved.needs_me_reason.as_deref(), Some("等用户确认发布窗口"));

    state.store.pool().close().await;
    state.store = Store::open(&state.home.join("agenta.db")).await.unwrap();
    let action = actions::get(&state.store, &review.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(action.status, PendingActionStatus::Rejected);
    assert_eq!(action.result.as_deref(), Some(result.as_str()));
    let outcome = automation::claim(&state.store, Utc::now())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(outcome.key, format!("approval:{}", review.id));
    assert_eq!(outcome.kind, "start");
    assert_eq!(outcome.target, format!("todo:{}", todo.id));
    assert_eq!(outcome.payload["sessionId"], session.id);
    assert_eq!(outcome.payload["followup"], true);
    assert!(outcome.payload["prompt"]
        .as_str()
        .unwrap()
        .ends_with(&format!("用户反馈：\n{feedback}")));
    cleanup(state).await;
}

#[tokio::test]
async fn planned_start_and_deadline_survive_reopen_and_can_be_cleared_independently() {
    let mut state = fixture().await;
    let todo = dispatch(
        &state,
        "todo.create",
        Some(json!({
            "title": "Planned work",
            "plannedStartAt": "2026-12-05T09:30:00Z",
            "dueAt": "2026-12-07T15:00:00Z",
        })),
    )
    .await
    .unwrap();
    let id = todo["id"].as_str().unwrap();
    let legacy = Todo::new("Legacy row");
    state.store.save_todo(&legacy).await.unwrap();
    sqlx::query("UPDATE entities SET data=json_remove(data,'$.plannedStartAt','$.prerequisiteIds') WHERE kind='todo' AND id=?")
        .bind(&legacy.id)
        .execute(state.store.pool())
        .await
        .unwrap();
    state.store.pool().close().await;
    state.store = Store::open(&state.home.join("agenta.db")).await.unwrap();

    let stored = state.store.get_todo(id).await.unwrap().unwrap();
    assert_eq!(json!(stored.planned_start_at), todo["plannedStartAt"]);
    assert_eq!(json!(stored.due_at), todo["dueAt"]);
    let legacy = state.store.get_todo(&legacy.id).await.unwrap().unwrap();
    assert!(legacy.planned_start_at.is_none());
    assert!(legacy.prerequisite_ids.is_empty());
    assert!(state.store.sessions_for_todo(id).await.unwrap().is_empty());

    let edited = dispatch(&state, "todo.update", Some(json!({"id": id, "clearDueAt": true})))
        .await
        .unwrap();
    assert!(edited["dueAt"].is_null());
    assert_eq!(edited["plannedStartAt"], todo["plannedStartAt"]);
    let edited = dispatch(
        &state,
        "todo.update",
        Some(json!({"id": id, "clearPlannedStartAt": true, "dueAt": todo["dueAt"]})),
    )
    .await
    .unwrap();
    assert!(edited["plannedStartAt"].is_null());
    assert_eq!(edited["dueAt"], todo["dueAt"]);
    cleanup(state).await;
}

#[tokio::test]
async fn prerequisites_reject_invalid_edges_and_gate_new_sessions() {
    let state = fixture().await;
    let (group, _) = team(&state, "Prerequisites", Vec::new()).await;
    let create = |title: &str, prerequisites: Vec<&str>| {
        dispatch(
            &state,
            "todo.create",
            Some(json!({"title": title, "groupId": group.id, "prerequisiteIds": prerequisites})),
        )
    };
    let update = |id: &str, prerequisites: Vec<&str>| {
        dispatch(
            &state,
            "todo.update",
            Some(json!({"id": id, "prerequisiteIds": prerequisites})),
        )
    };
    let a = create("Prepare inputs", vec![]).await.unwrap();
    let a = a["id"].as_str().unwrap();
    let b = create("Build", vec![a]).await.unwrap();
    let b = b["id"].as_str().unwrap();
    let c = create("Verify", vec![b]).await.unwrap();
    let c = c["id"].as_str().unwrap();

    assert!(create("Invalid", vec!["missing"]).await.unwrap_err().message.contains("不存在"));
    assert!(update(a, vec![a]).await.unwrap_err().message.contains("自身"));
    assert!(update(a, vec![c]).await.unwrap_err().message.contains("循环"));
    assert!(update(b, vec!["missing"]).await.unwrap_err().message.contains("不存在"));

    let start = || launch(&state, json!({"todoId": b, "temporaryWorkspace": true}));
    assert!(start().await.unwrap_err().message.contains("Prepare inputs"));
    assert!(state.store.sessions_for_todo(b).await.unwrap().is_empty());

    dispatch(&state, "todo.complete", Some(json!({"id": a, "done": true})))
        .await
        .unwrap();
    assert_eq!(start().await.unwrap().todo_id.as_deref(), Some(b));

    dispatch(&state, "todo.delete", Some(json!({"id": a}))).await.unwrap();
    assert!(start().await.unwrap_err().message.contains("无法确认已完成"));
    let saved = state.store.get_todo(b).await.unwrap().unwrap();
    assert_eq!(saved.prerequisite_ids, vec![a]);
    assert!(update(b, vec![]).await.is_ok());
    cleanup(state).await;
}

#[tokio::test]
async fn ask_user_reason_and_todo_complete_and_delete_cleanup() {
    let state = fixture().await;
    let (group, lead) = team(&state, "Owner", Vec::new()).await;
    let todo: Todo = serde_json::from_value(
        dispatch(
            &state,
            "todo.create",
            Some(json!({
                "title": "Parent task",
                "groupId": group.id,
                "temporaryWorkspace": true,
            })),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    let child: Todo = serde_json::from_value(
        dispatch(
            &state,
            "todo.create",
            Some(json!({
                "title": "Child task",
                "groupId": group.id,
                "parentId": todo.id,
                "temporaryWorkspace": true,
            })),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    let session = launch(
        &state,
        json!({ "todoId": todo.id, "agentId": lead.agent_id, "temporaryWorkspace": true }),
    )
    .await
    .unwrap();

    let question = dispatch(
        &state,
        "session.askUser",
        Some(json!({ "sessionId": session.id, "question": "Confirm API schema?\nMore details here" })),
    )
    .await
    .unwrap();
    let after_ask = state.store.get_todo(&todo.id).await.unwrap().unwrap();
    assert_eq!(
        after_ask.needs_me_reason.as_deref(),
        Some("等待回答：Confirm API schema?")
    );
    assert_ne!(
        after_ask.needs_me_reason.as_deref(),
        Some(format!("等待回答：{}", question["id"].as_str().unwrap()).as_str())
    );

    let followup = dispatch(
        &state,
        "session.followup",
        Some(json!({ "sessionId": session.id, "delaySeconds": 60, "prompt": "Check again" })),
    )
    .await
    .unwrap();
    agenta_core::memory::remember(
        &state.store,
        MemoryScope::Todo,
        &todo.id,
        "Todo memory",
        None,
        Utc::now(),
    )
    .await
    .unwrap();

    let completed: Todo = serde_json::from_value(
        dispatch(&state, "todo.complete", Some(json!({ "id": todo.id, "done": true })))
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(completed.needs_me_reason, None);
    assert!(completed.completion_unread);
    dispatch(&state, "todo.markCompletionRead", Some(json!({
        "id": todo.id, "completedAt": completed.completed_at.unwrap(),
    })))
    .await
    .unwrap();
    assert!(!state.store.get_todo(&todo.id).await.unwrap().unwrap().completion_unread);
    assert!(agenta_core::routines::find(&state.store, followup["id"].as_str().unwrap())
        .await
        .unwrap()
        .is_none());

    let old = Utc::now() - chrono::Duration::days(3);
    let mut snapshots = Vec::new();
    for status in [
        SessionStatus::Starting,
        SessionStatus::WaitingInput,
        SessionStatus::Completed,
        SessionStatus::Archived,
        SessionStatus::Failed,
        SessionStatus::Interrupted,
        SessionStatus::Running,
        SessionStatus::WaitingApproval,
    ] {
        let mut copy = session.clone();
        copy.id = new_id();
        copy.status = status;
        copy.created_at = old - chrono::Duration::days(1);
        copy.updated_at = old;
        copy.last_event_at = Some(old - chrono::Duration::hours(1));
        copy.last_turn_at = Some(old - chrono::Duration::hours(2));
        copy.last_turn_outcome = Some(match status {
            SessionStatus::Failed => SessionTurnOutcome::Failed,
            SessionStatus::Interrupted => SessionTurnOutcome::Interrupted,
            _ => SessionTurnOutcome::Completed,
        });
        copy.sidebar = Some(SessionSidebar { pinned: true });
        copy.turn_id = matches!(
            status,
            SessionStatus::Starting | SessionStatus::Running | SessionStatus::WaitingApproval
        )
        .then(|| "active-turn".to_string());
        let session_id = copy.id.clone();
        copy.pending_approval = (status == SessionStatus::WaitingApproval).then(|| {
            Box::new(ApprovalRequest {
                id: "pending-approval".into(),
                session_id,
                kind: ApprovalKind::Other,
                title: "Pending".into(),
                detail: String::new(),
                command: None,
                cwd: None,
                options: vec![],
                elicitation: None,
                created_at: old,
            })
        });
        if status == SessionStatus::Running {
            let work = MemberAssignment {
                source_session_id: session.id.clone(),
                source_agent_id: lead.agent_id.clone(),
                title: "Member work".into(),
                prompt: "Investigate".into(),
                progress: None,
                accepted_at: None,
                note: None,
                notify_lead: None,
            };
            copy.assignment_history = vec![MemberAssignment {
                title: "Earlier work".into(),
                ..work.clone()
            }];
            copy.assignment = Some(Box::new(work));
        }
        state.store.save_session(&copy).await.unwrap();
        let mut event = SessionEvent::new(&copy.id, 0, SessionEventKind::AssistantMessage)
            .text("retained snapshot history");
        state.store.append_event(&mut event).await.unwrap();
        snapshots.push(copy);
    }

    let unrelated: Todo = service::create_todo(
        &state.store,
        CreateTodoParams {
            title: "Unrelated task".into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let unrelated_session = launch(
        &state,
        json!({ "todoId": unrelated.id, "agentId": lead.agent_id, "temporaryWorkspace": true }),
    )
    .await
    .unwrap();
    let mut unrelated_session = state
        .store
        .get_session(&unrelated_session.id)
        .await
        .unwrap()
        .unwrap();
    unrelated_session.status = SessionStatus::Running;
    unrelated_session.turn_id = Some("unrelated-turn".into());
    unrelated_session.updated_at = old;
    state.store.save_session(&unrelated_session).await.unwrap();

    let mut before_original = state
        .store
        .get_session(&session.id)
        .await
        .unwrap()
        .unwrap();
    before_original.created_at = old - chrono::Duration::days(1);
    before_original.updated_at = old;
    before_original.last_event_at = Some(old - chrono::Duration::hours(1));
    before_original.last_turn_at = Some(old - chrono::Duration::hours(2));
    before_original.last_turn_outcome = Some(SessionTurnOutcome::Completed);
    before_original.sidebar = Some(SessionSidebar { pinned: true });
    before_original.turn_id = Some("starting-turn".into());
    state.store.save_session(&before_original).await.unwrap();
    let mut retained = SessionEvent::new(&session.id, 0, SessionEventKind::AssistantMessage)
        .text("retained lead history");
    state.store.append_event(&mut retained).await.unwrap();

    dispatch(&state, "todo.delete", Some(json!({ "id": todo.id })))
        .await
        .unwrap();
    assert!(agenta_core::memory::list(&state.store, MemoryScope::Todo, &todo.id)
        .await
        .unwrap()
        .is_empty());
    for before in &snapshots {
        let after = state.store.get_session(&before.id).await.unwrap().unwrap();
        assert_eq!(after.status, SessionStatus::Archived);
        assert!(after.todo_id.is_none() && after.assignment.is_none());
        assert!(after.turn_id.is_none() && after.pending_approval.is_none() && after.sidebar.is_none());
        assert_eq!(after.last_turn_outcome, before.last_turn_outcome);
        assert_eq!(after.created_at, before.created_at);
        assert_eq!(after.last_event_at, before.last_event_at);
        assert_eq!(after.last_turn_at, before.last_turn_at);
        if matches!(
            before.status,
            SessionStatus::Starting | SessionStatus::Running | SessionStatus::WaitingApproval
        ) {
            assert!(after.updated_at > before.updated_at);
        } else {
            assert_eq!(after.updated_at, before.updated_at);
        }
        let history = state.store.list_events(&before.id, None).await.unwrap();
        assert_eq!(history.len(), 1);
        assert_eq!(history[0].text.as_deref(), Some("retained snapshot history"));
    }
    let member = snapshots.iter().find(|session| session.assignment.is_some()).unwrap();
    let member_after = state.store.get_session(&member.id).await.unwrap().unwrap();
    assert_eq!(member_after.assignment_history.len(), 1);
    assert_eq!(member_after.assignment_history[0].title, "Earlier work");

    let detached = state.store.get_session(&session.id).await.unwrap().unwrap();
    assert_eq!(detached.status, SessionStatus::Archived);
    assert!(detached.todo_id.is_none() && detached.assignment.is_none());
    assert!(detached.pending_approval.is_none() && detached.turn_id.is_none() && detached.sidebar.is_none());
    assert_eq!(detached.last_turn_outcome, before_original.last_turn_outcome);
    assert_eq!(detached.created_at, before_original.created_at);
    assert_eq!(detached.last_event_at, before_original.last_event_at);
    assert_eq!(detached.last_turn_at, before_original.last_turn_at);
    assert!(detached.updated_at > before_original.updated_at);
    let retained_history = state.store.list_events(&session.id, None).await.unwrap();
    assert!(retained_history.iter().any(|event| event.id == retained.id));

    let untouched_todo = state.store.get_todo(&unrelated.id).await.unwrap().unwrap();
    assert_eq!(untouched_todo.id, unrelated.id);
    let untouched_session = state.store.get_session(&unrelated_session.id).await.unwrap().unwrap();
    assert_eq!(untouched_session.todo_id.as_deref(), Some(unrelated.id.as_str()));
    assert_eq!(untouched_session.status, SessionStatus::Running);
    assert_eq!(untouched_session.turn_id.as_deref(), Some("unrelated-turn"));
    assert_eq!(untouched_session.updated_at, old);

    let detached_child = state.store.get_todo(&child.id).await.unwrap().unwrap();
    assert_eq!(detached_child.parent_id, None);
    cleanup(state).await;
}

#[tokio::test]
async fn deleting_todo_archives_starting_session_and_retires_late_events() {
    let (state, mut runtime_events) = fixture_with_events().await;
    let (group, lead) = team(&state, "Starting", Vec::new()).await;
    let todo = service::create_todo(
        &state.store,
        CreateTodoParams {
            title: "Archive while starting".into(),
            group_id: Some(group.id.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let session = launch(
        &state,
        json!({
            "todoId": todo.id,
            "agentId": lead.agent_id,
            "temporaryWorkspace": true,
            "initialPrompt": "Start work",
        }),
    )
    .await
    .unwrap();
    assert_eq!(session.status, SessionStatus::Starting);
    let mut late = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let delivery = runtime_events.recv().await.expect("runtime event");
            if delivery.event.kind == SessionEventKind::Status
                && delivery.event.status.as_deref() == Some("starting")
            {
                break delivery;
            }
        }
    })
    .await
    .expect("fake runtime should enter starting");
    assert!(!late.is_retired());
    let late_id = late.event.id.clone();

    let old = Utc::now() - chrono::Duration::days(2);
    let mut before = state.store.get_session(&session.id).await.unwrap().unwrap();
    before.created_at = old - chrono::Duration::days(1);
    before.updated_at = old;
    before.last_event_at = Some(old - chrono::Duration::hours(1));
    before.last_turn_at = Some(old - chrono::Duration::hours(2));
    before.last_turn_outcome = Some(SessionTurnOutcome::Interrupted);
    before.sidebar = Some(SessionSidebar { pinned: true });
    before.turn_id = Some("starting-turn".into());
    state.store.save_session(&before).await.unwrap();
    let history_before = state.store.list_events(&session.id, None).await.unwrap();

    dispatch(&state, "todo.delete", Some(json!({"id": todo.id})))
        .await
        .unwrap();

    assert!(late.is_retired());
    crate::events::apply_delivery(&state, &mut late).await.unwrap();
    while let Ok(mut delivery) = runtime_events.try_recv() {
        assert!(delivery.is_retired());
        crate::events::apply_delivery(&state, &mut delivery).await.unwrap();
    }
    assert!(!state.runtime_manager.is_running(&session.id).await);
    let after = state.store.get_session(&session.id).await.unwrap().unwrap();
    assert_eq!(after.status, SessionStatus::Archived);
    assert!(after.todo_id.is_none() && after.assignment.is_none());
    assert!(after.turn_id.is_none() && after.pending_approval.is_none() && after.sidebar.is_none());
    assert_eq!(after.last_turn_outcome, Some(SessionTurnOutcome::Interrupted));
    assert_eq!(after.created_at, before.created_at);
    assert_eq!(after.last_event_at, before.last_event_at);
    assert_eq!(after.last_turn_at, before.last_turn_at);
    assert!(after.updated_at > before.updated_at);
    let history_after = state.store.list_events(&session.id, None).await.unwrap();
    assert_eq!(history_after.len(), history_before.len());
    assert!(history_after.iter().all(|event| event.id != late_id));
    cleanup(state).await;
}

#[tokio::test]
async fn deleting_todo_keeps_inactive_session_timestamps_and_last_result() {
    let state = fixture().await;
    let (group, lead) = team(&state, "Inactive", Vec::new()).await;
    let todo = service::create_todo(
        &state.store,
        CreateTodoParams {
            title: "Inactive sessions".into(),
            group_id: Some(group.id.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let base = launch(
        &state,
        json!({
            "todoId": todo.id,
            "agentId": lead.agent_id,
            "temporaryWorkspace": true,
        }),
    )
    .await
    .unwrap();
    let old = Utc::now() - chrono::Duration::days(4);
    let mut snapshots = Vec::new();
    for (status, outcome) in [
        (SessionStatus::WaitingInput, SessionTurnOutcome::Completed),
        (SessionStatus::Completed, SessionTurnOutcome::Completed),
        (SessionStatus::Archived, SessionTurnOutcome::Interrupted),
        (SessionStatus::Failed, SessionTurnOutcome::Failed),
        (SessionStatus::Interrupted, SessionTurnOutcome::Interrupted),
    ] {
        let mut copy = base.clone();
        copy.id = new_id();
        copy.status = status;
        copy.created_at = old - chrono::Duration::days(2);
        copy.updated_at = old;
        copy.last_event_at = Some(old - chrono::Duration::hours(1));
        copy.last_turn_at = Some(old - chrono::Duration::hours(2));
        copy.last_turn_outcome = Some(outcome);
        copy.turn_id = Some("stale-turn".into());
        let session_id = copy.id.clone();
        copy.pending_approval = Some(Box::new(ApprovalRequest {
            id: format!("stale-approval-{session_id}"),
            session_id,
            kind: ApprovalKind::Other,
            title: "Stale approval".into(),
            detail: String::new(),
            command: None,
            cwd: None,
            options: vec![],
            elicitation: None,
            created_at: old,
        }));
        copy.sidebar = Some(SessionSidebar { pinned: true });
        state.store.save_session(&copy).await.unwrap();
        let mut event = SessionEvent::new(&copy.id, 0, SessionEventKind::AssistantMessage)
            .text("inactive history");
        state.store.append_event(&mut event).await.unwrap();
        snapshots.push((copy, event.id));
    }

    dispatch(&state, "todo.delete", Some(json!({"id": todo.id})))
        .await
        .unwrap();
    let mut archived_ids = Vec::new();
    for (before, event_id) in &snapshots {
        let after = state.store.get_session(&before.id).await.unwrap().unwrap();
        assert_eq!(after.status, SessionStatus::Archived);
        assert!(after.todo_id.is_none() && after.assignment.is_none());
        assert!(after.turn_id.is_none() && after.pending_approval.is_none() && after.sidebar.is_none());
        assert_eq!(after.updated_at, before.updated_at);
        assert_eq!(after.created_at, before.created_at);
        assert_eq!(after.last_event_at, before.last_event_at);
        assert_eq!(after.last_turn_at, before.last_turn_at);
        assert_eq!(after.last_turn_outcome, before.last_turn_outcome);
        let history = state.store.list_events(&before.id, None).await.unwrap();
        assert_eq!(history.len(), 1);
        assert_eq!(history[0].id, event_id.as_str());
        archived_ids.push(before.id.clone());
    }
    let active: Vec<Session> = serde_json::from_value(
        dispatch(&state, "session.list", Some(json!({}))).await.unwrap(),
    )
    .unwrap();
    assert!(active.iter().all(|session| !archived_ids.contains(&session.id)));
    let archived: Vec<Session> = serde_json::from_value(
        dispatch(&state, "session.list", Some(json!({"includeArchived": true})))
            .await
            .unwrap(),
    )
    .unwrap();
    assert!(archived_ids
        .iter()
        .all(|id| archived.iter().any(|session| &session.id == id)));
    cleanup(state).await;
}

#[tokio::test]
async fn deleting_todo_archived_sessions_can_be_restored_with_history() {
    let state = fixture().await;
    let (group, lead) = team(&state, "Restore", Vec::new()).await;
    let todo = service::create_todo(
        &state.store,
        CreateTodoParams {
            title: "Restorable sessions".into(),
            group_id: Some(group.id.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let lead_session = launch(
        &state,
        json!({
            "todoId": todo.id,
            "agentId": lead.agent_id,
            "temporaryWorkspace": true,
        }),
    )
    .await
    .unwrap();
    let old = Utc::now() - chrono::Duration::days(2);
    let mut lead_session = state
        .store
        .get_session(&lead_session.id)
        .await
        .unwrap()
        .unwrap();
    lead_session.status = SessionStatus::Running;
    lead_session.turn_id = Some("lead-turn".into());
    lead_session.native_session_id = Some("native-lead".into());
    lead_session.sidebar = Some(SessionSidebar { pinned: true });
    lead_session.last_turn_outcome = Some(SessionTurnOutcome::Completed);
    lead_session.updated_at = old;
    state.store.save_session(&lead_session).await.unwrap();
    let mut lead_event = SessionEvent::new(&lead_session.id, 0, SessionEventKind::AssistantMessage)
        .text("lead answer");
    state.store.append_event(&mut lead_event).await.unwrap();

    let mut member = lead_session.clone();
    member.id = new_id();
    member.status = SessionStatus::WaitingInput;
    member.turn_id = None;
    member.pending_approval = None;
    member.native_session_id = Some("native-member".into());
    member.title = "Member work".into();
    member.last_turn_outcome = Some(SessionTurnOutcome::Interrupted);
    member.assignment = Some(Box::new(MemberAssignment {
        source_session_id: lead_session.id.clone(),
        source_agent_id: lead.agent_id.clone(),
        title: "Member work".into(),
        prompt: "Do the thing".into(),
        progress: None,
        accepted_at: None,
        note: None,
        notify_lead: None,
    }));
    state.store.save_session(&member).await.unwrap();
    let mut member_event = SessionEvent::new(&member.id, 0, SessionEventKind::AssistantMessage)
        .text("member answer");
    state.store.append_event(&mut member_event).await.unwrap();

    dispatch(&state, "todo.delete", Some(json!({"id": todo.id})))
        .await
        .unwrap();
    let archived_lead = state.store.get_session(&lead_session.id).await.unwrap().unwrap();
    assert_eq!(archived_lead.status, SessionStatus::Archived);
    assert!(archived_lead.todo_id.is_none() && archived_lead.assignment.is_none());
    assert!(archived_lead.updated_at > lead_session.updated_at);
    let archived_member = state.store.get_session(&member.id).await.unwrap().unwrap();
    assert_eq!(archived_member.status, SessionStatus::Archived);
    assert!(archived_member.todo_id.is_none() && archived_member.assignment.is_none());
    assert_eq!(archived_member.updated_at, member.updated_at);

    for (session, event, native) in [
        (&lead_session, &lead_event, "native-lead"),
        (&member, &member_event, "native-member"),
    ] {
        let restored: Session = serde_json::from_value(
            dispatch(
                &state,
                "session.restore",
                Some(json!({"sessionId": session.id})),
            )
            .await
            .unwrap(),
        )
        .unwrap();
        assert_eq!(restored.id, session.id);
        assert_eq!(restored.status, SessionStatus::WaitingInput);
        assert!(restored.todo_id.is_none() && restored.assignment.is_none());
        assert!(restored.turn_id.is_none() && restored.pending_approval.is_none() && restored.sidebar.is_none());
        assert_eq!(restored.native_session_id.as_deref(), Some(native));
        assert_eq!(restored.last_turn_outcome, session.last_turn_outcome);
        let history = state.store.list_events(&session.id, None).await.unwrap();
        assert!(history.iter().any(|stored| stored.id == event.id));
        assert!(!state.runtime_manager.is_running(&session.id).await);
    }
    cleanup(state).await;
}

#[tokio::test]
async fn parallel_runtime_approval_restores_the_unanswered_question() {
    let state = fixture().await;
    let (todo, origin) = todo_for_acceptance(&state).await;
    let other = launch(&state, json!({"todoId": todo.id})).await.unwrap();
    state.runtime_manager.stop_all().await;
    let question = dispatch(
        &state,
        "session.askUser",
        Some(json!({"sessionId": origin.id, "question": "Which release?"})),
    )
    .await
    .unwrap();
    let mut waiting = agenta_runtime::status_event(&other.id, SessionStatus::WaitingApproval);
    crate::events::record_locked(&state, &mut waiting, true)
        .await
        .unwrap();
    let mut resolved = SessionEvent::new(&other.id, 0, SessionEventKind::ApprovalResolved);
    crate::events::record_locked(&state, &mut resolved, true)
        .await
        .unwrap();
    let saved = state.store.get_todo(&todo.id).await.unwrap().unwrap();
    assert_eq!(saved.status, TodoStatus::NeedsMe);
    assert_eq!(
        saved.needs_me_reason.as_deref(),
        Some("等待回答：Which release?")
    );

    dispatch(
        &state,
        "approval.resolve",
        Some(json!({"id": question["id"], "decision": "answer", "feedback": "v2"})),
    )
    .await
    .unwrap();
    let saved = state.store.get_todo(&todo.id).await.unwrap().unwrap();
    assert_eq!(saved.status, TodoStatus::InProgress);
    let event = agenta_core::automation::claim(&state.store, Utc::now())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(event.payload["sessionId"], origin.id);
    cleanup(state).await;
}

#[tokio::test]
async fn parallel_restart_keeps_a_queued_answer_deliverable_across_sibling_approvals() {
    let state = fixture().await;
    let (todo, origin) = todo_for_acceptance(&state).await;
    let other = launch(&state, json!({"todoId": todo.id})).await.unwrap();
    state.runtime_manager.stop_all().await;
    let question = dispatch(
        &state,
        "session.askUser",
        Some(json!({"sessionId": origin.id, "question": "Which release?"})),
    )
    .await
    .unwrap();
    let mut waiting = agenta_runtime::status_event(&other.id, SessionStatus::WaitingApproval);
    crate::events::record_locked(&state, &mut waiting, true)
        .await
        .unwrap();
    dispatch(
        &state,
        "approval.resolve",
        Some(json!({"id": question["id"], "decision": "answer", "feedback": "v2"})),
    )
    .await
    .unwrap();
    assert_eq!(
        service::recover_active_sessions(&state.store).await.unwrap(),
        2
    );
    let saved = state.store.get_todo(&todo.id).await.unwrap().unwrap();
    assert_eq!(saved.status, TodoStatus::InProgress);
    assert!(saved.needs_me_reason.is_none());

    // The other session resumes first. Releasing its new approval must not
    // reinstate a restart hold while the answer is waiting for dispatch.
    for status in [
        SessionStatus::Running,
        SessionStatus::WaitingApproval,
        SessionStatus::WaitingInput,
    ] {
        let mut event = agenta_runtime::status_event(&other.id, status);
        crate::events::record_locked(&state, &mut event, true)
            .await
            .unwrap();
        let saved = state.store.get_todo(&todo.id).await.unwrap().unwrap();
        let expected = if status == SessionStatus::WaitingApproval {
            TodoStatus::NeedsMe
        } else {
            TodoStatus::InProgress
        };
        assert_eq!(saved.status, expected);
    }
    let event = agenta_core::automation::claim(&state.store, Utc::now())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(event.payload["sessionId"], origin.id);
    assert_eq!(event.payload["questionAnswer"]["answer"], "v2");
    cleanup(state).await;
}

#[tokio::test]
async fn parallel_failure_survives_sibling_approval_and_progress_until_retry() {
    let state = fixture().await;
    let (todo, first) = todo_for_acceptance(&state).await;
    let second = launch(&state, json!({"todoId": todo.id})).await.unwrap();
    state.runtime_manager.stop_all().await;
    let mut failure = SessionEvent::new(&first.id, 0, SessionEventKind::TurnCompleted);
    failure.status = Some("failed".into());
    for (mut event, expected) in [
        (failure, Some(crate::events::FAILED_REASON)),
        (
            agenta_runtime::status_event(&second.id, SessionStatus::WaitingApproval),
            Some("等待审批"),
        ),
        (
            agenta_runtime::status_event(&second.id, SessionStatus::WaitingInput),
            Some(crate::events::FAILED_REASON),
        ),
        (
            agenta_runtime::status_event(&second.id, SessionStatus::Running),
            Some(crate::events::FAILED_REASON),
        ),
        (
            agenta_runtime::status_event(&first.id, SessionStatus::Running),
            None,
        ),
    ] {
        crate::events::record_locked(&state, &mut event, true)
            .await
            .unwrap();
        let saved = state.store.get_todo(&todo.id).await.unwrap().unwrap();
        assert_eq!(saved.needs_me_reason.as_deref(), expected);
        assert_eq!(saved.status == TodoStatus::NeedsMe, expected.is_some());
    }
    cleanup(state).await;
}

#[tokio::test]
async fn parallel_restart_keeps_the_interrupted_sibling_until_both_resume() {
    let state = fixture().await;
    let (todo, first) = todo_for_acceptance(&state).await;
    let second = launch(&state, json!({"todoId": todo.id})).await.unwrap();
    state.runtime_manager.stop_all().await;
    // The provider event committed, but its session snapshot didn't.
    let mut partial = SessionEvent::new(&first.id, 0, SessionEventKind::ToolStarted);
    state.store.append_event(&mut partial).await.unwrap();
    assert_eq!(
        service::recover_active_sessions(&state.store)
            .await
            .unwrap(),
        2
    );
    for (id, expected) in [
        (&second.id, Some(service::RESTART_NEEDS_ME_REASON)),
        (&first.id, None),
    ] {
        let mut resumed = agenta_runtime::status_event(id, SessionStatus::Running);
        crate::events::record_locked(&state, &mut resumed, true)
            .await
            .unwrap();
        let saved = state.store.get_todo(&todo.id).await.unwrap().unwrap();
        assert_eq!(saved.needs_me_reason.as_deref(), expected);
        assert!(saved.assignee_is_explicit);
    }
    cleanup(state).await;
}

#[tokio::test]
async fn scheduled_followup_tags_wakeup_event_and_run_now_dispatches_without_double_firing() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut updates = state.broadcast_tx.subscribe();
    let (_todo, origin) = todo_for_acceptance(&state).await;
    wait_for_input(&mut updates, &origin.id).await;

    let scheduled = dispatch(
        &state,
        "session.followup",
        Some(json!({
            "sessionId": origin.id,
            "delaySeconds": 120,
            "prompt": "Check build status now",
        })),
    )
    .await
    .unwrap();
    let routine_id = scheduled["id"].as_str().unwrap().to_owned();

    let ran = dispatch(
        &state,
        "session.followupRunNow",
        Some(json!({ "sessionId": origin.id })),
    )
    .await
    .unwrap();
    assert_eq!(ran["ran"], true);
    wait_for_input(&mut updates, &origin.id).await;

    assert!(agenta_core::routines::find(&state.store, &routine_id)
        .await
        .unwrap()
        .is_none());
    let history = state.store.list_events(&origin.id, None).await.unwrap();
    let followup_event = history
        .iter()
        .find(|event| {
            event.kind == SessionEventKind::UserMessage
                && event.text.as_deref() == Some("Check build status now")
        })
        .expect("immediate followup user_message");
    assert_eq!(
        followup_event.data.as_ref().and_then(|d| d.get("scheduledFollowup")),
        Some(&json!(true))
    );
    assert_eq!(
        followup_event.data.as_ref().and_then(|d| d.get("routineId")),
        Some(&json!(routine_id))
    );

    let err = dispatch(
        &state,
        "session.followupRunNow",
        Some(json!({ "sessionId": origin.id })),
    )
    .await
    .unwrap_err();
    assert_eq!(err.code, -32009);

    let later = dispatch(
        &state,
        "session.followup",
        Some(json!({
            "sessionId": origin.id,
            "delaySeconds": 120,
            "prompt": "Scheduled timer check",
        })),
    )
    .await
    .unwrap();
    let later_id = later["id"].as_str().unwrap().to_owned();
    let due = chrono::DateTime::parse_from_rfc3339(later["nextRunAt"].as_str().unwrap())
        .unwrap()
        .with_timezone(&Utc);
    agenta_core::routines::tick(&state.store, due).await.unwrap();
    assert!(crate::scheduler::deliver_next_for_test(&state).await.unwrap());
    wait_for_input(&mut updates, &origin.id).await;
    let history = state.store.list_events(&origin.id, None).await.unwrap();
    let scheduled_event = history
        .iter()
        .find(|event| {
            event.kind == SessionEventKind::UserMessage
                && event.text.as_deref() == Some("Scheduled timer check")
        })
        .expect("scheduled followup user_message");
    assert_eq!(
        scheduled_event.data.as_ref().and_then(|d| d.get("scheduledFollowup")),
        Some(&json!(true))
    );
    assert_eq!(
        scheduled_event.data.as_ref().and_then(|d| d.get("routineId")),
        Some(&json!(later_id))
    );

    consumer.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn event_pages_limit_rows_and_bytes_without_losing_large_events() {
    let state = fixture().await;
    for size in [1, 2, 1_200_000, 600_000, 600_000, 3] {
        let mut event = SessionEvent::new("page", 0, SessionEventKind::AssistantMessage);
        event.text = Some("a".repeat(size));
        state.store.append_event(&mut event).await.unwrap();
    }
    let store = &state.store;
    for (before, limit, expected) in [
        (None, 400, vec![5, 6]),
        (Some(5), 400, vec![4]),
        (Some(4), 400, vec![3]),
        (Some(3), 1, vec![2]),
        (Some(2), 1, vec![1]),
        (Some(1), 400, vec![]),
    ] {
        let page = store.event_page("page", None, before, limit).await.unwrap();
        assert_eq!(page.iter().map(|e| e.seq).collect::<Vec<_>>(), expected);
        if before == Some(4) {
            assert_eq!(page[0].text.as_ref().unwrap().len(), 1_200_000);
        }
    }
    assert_eq!(store.list_events("page", None).await.unwrap().len(), 6);
    cleanup(state).await;
}
