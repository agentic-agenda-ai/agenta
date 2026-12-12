use super::*;
use agenta_core::{actions, automation};

async fn ask(state: &AppState, session: &Session, question: &str) -> PendingAction {
    serde_json::from_value(
        dispatch(
            state,
            "session.askUser",
            Some(json!({"sessionId": session.id, "question": question})),
        )
        .await
        .unwrap(),
    )
    .unwrap()
}

async fn reopen(state: &mut AppState) {
    state.store.pool().close().await;
    state.store = Store::open(&state.home.join("agenta.db")).await.unwrap();
}

#[tokio::test]
async fn context_reads_edits_after_standalone_session_is_promoted() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let (group, member) = team(&state, "Context test", Vec::new()).await;
    let mut updates = state.broadcast_tx.subscribe();
    let session = launch(
        &state,
        json!({
            "agentId": member.agent_id, "groupId": group.id, "initialPrompt": "Standalone",
        }),
    )
    .await
    .unwrap();
    wait_for_input(&mut updates, &session.id).await;
    assert!(dispatch(
        &state,
        "session.getTodoContext",
        Some(json!({"sessionId": session.id}))
    )
    .await
    .is_err());
    let promoted = dispatch(
        &state,
        "session.promote",
        Some(json!({"sessionId": session.id, "title": "Original"})),
    )
    .await
    .unwrap();
    let todo_id = promoted["id"].as_str().unwrap();
    dispatch(
        &state,
        "todo.update",
        Some(json!({
            "id": todo_id, "title": "Edited goal", "description": "Latest description",
            "doneWhen": "Latest acceptance",
        })),
    )
    .await
    .unwrap();
    let context = dispatch(
        &state,
        "session.getTodoContext",
        Some(json!({"sessionId": session.id})),
    )
    .await
    .unwrap();
    assert_eq!(context["title"], "Edited goal");
    assert_eq!(context["description"], "Latest description");
    assert_eq!(context["doneWhen"], "Latest acceptance");
    assert_eq!(context["todoId"], todo_id);
    assert!(context.get("source").is_none());
    assert!(dispatch(
        &state,
        "session.getTodoContext",
        Some(json!({"sessionId": session.id, "todoId": "other"}))
    )
    .await
    .is_err());
    dispatch(
        &state,
        "todo.update",
        Some(json!({"id": todo_id, "assigneeAgentId": "different-agent"})),
    )
    .await
    .unwrap();
    for method in ["session.getTodoContext", "session.askUser"] {
        let params = if method == "session.askUser" {
            json!({"sessionId": session.id, "question": "Unauthorized"})
        } else {
            json!({"sessionId": session.id})
        };
        assert!(dispatch(&state, method, Some(params)).await.is_err());
    }
    drop(consumer);
    cleanup(state).await;
}

#[tokio::test]
async fn question_survives_restart_and_answer_transaction_delivers_once_to_origin() {
    let (mut state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let (group, _) = team(&state, "Question test", Vec::new()).await;
    let mut todo = Todo::new("Question task");
    todo.group_id = Some(group.id);
    state.store.save_todo(&todo).await.unwrap();
    // Existing data can omit the newer optional task fields.
    sqlx::query("UPDATE entities SET data=json_remove(data,'$.temporaryWorkspace','$.pullRequests') WHERE kind='todo' AND id=?")
        .bind(&todo.id).execute(state.store.pool()).await.unwrap();
    let mut updates = state.broadcast_tx.subscribe();
    let mut origin = launch(
        &state,
        json!({"todoId": todo.id, "initialPrompt": "First session"}),
    )
    .await
    .unwrap();
    wait_for_input(&mut updates, &origin.id).await;
    let other = launch(
        &state,
        json!({"todoId": todo.id, "initialPrompt": "Other session"}),
    )
    .await
    .unwrap();
    wait_for_input(&mut updates, &other.id).await;
    let question = ask(&state, &origin, "Which release should we use?").await;
    actions::update_question_wait(
        &state.store,
        &question.id,
        None,
        Some(Utc::now() + chrono::Duration::minutes(2)),
    )
    .await
    .unwrap()
    .unwrap();
    let context = dispatch(
        &state,
        "session.getTodoContext",
        Some(json!({"sessionId": origin.id})),
    )
    .await
    .unwrap();
    assert_eq!(context["status"], "needs_me");
    assert_eq!(
        actions::pending_for_todo(&state.store, &todo.id)
            .await
            .unwrap()
            .len(),
        1
    );
    consumer.abort();
    let _ = consumer.await;
    state.runtime_manager.stop_all().await;
    origin.status = SessionStatus::Running;
    state.store.save_session(&origin).await.unwrap();
    reopen(&mut state).await;
    service::recover_active_sessions(&state.store)
        .await
        .unwrap();
    crate::scheduler::recover(&state).await.unwrap();
    assert_eq!(
        state
            .store
            .get_todo(&todo.id)
            .await
            .unwrap()
            .unwrap()
            .needs_me_reason,
        Some(actions::pending_reason(&question))
    );
    assert!(state
        .bootstrap()
        .await
        .unwrap()
        .pending_actions
        .iter()
        .any(|item| item.id == question.id
            && item.status == PendingActionStatus::Pending
            && item.question_wait_until.is_none()));
    let answer = json!({"id": question.id, "decision": "answer", "feedback": "Use release 7"});
    for invalid in [
        json!({"id": question.id, "decision": "approve"}),
        json!({"id": question.id, "decision": "answer", "feedback": "  "}),
        json!({"id": question.id, "decision": "answer", "feedback": "a".repeat(4001)}),
    ] {
        assert!(dispatch(&state, "approval.resolve", Some(invalid))
            .await
            .is_err());
    }
    sqlx::query("CREATE TRIGGER fail_answer BEFORE INSERT ON event_queue WHEN NEW.key LIKE 'question:%' BEGIN SELECT RAISE(FAIL,'injected handoff failure'); END")
        .execute(state.store.pool()).await.unwrap();
    assert!(dispatch(&state, "approval.resolve", Some(answer.clone()))
        .await
        .is_err());
    assert_eq!(
        actions::get(&state.store, &question.id)
            .await
            .unwrap()
            .unwrap()
            .status,
        PendingActionStatus::Pending
    );
    assert_eq!(
        state
            .store
            .get_todo(&todo.id)
            .await
            .unwrap()
            .unwrap()
            .status,
        TodoStatus::NeedsMe
    );
    sqlx::query("DROP TRIGGER fail_answer")
        .execute(state.store.pool())
        .await
        .unwrap();
    let (first, second) = tokio::join!(
        dispatch(&state, "approval.resolve", Some(answer.clone())),
        dispatch(&state, "approval.resolve", Some(answer)),
    );
    assert_eq!(usize::from(first.is_ok()) + usize::from(second.is_ok()), 1);
    let saved = actions::get(&state.store, &question.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(saved.result.as_deref(), Some("Use release 7"));
    assert_eq!(saved.status, PendingActionStatus::Approved);
    let key = format!("question:{}", question.id);
    let payload: String = sqlx::query_scalar("SELECT payload FROM event_queue WHERE key=?")
        .bind(&key)
        .fetch_one(state.store.pool())
        .await
        .unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&payload).unwrap()["sessionId"],
        origin.id
    );
    // Crash after the answer commits and the live bridge takes the reply,
    // but before it confirms it wrote the answer to the provider.
    let (old_lease, _) = actions::lease_question_reply(&state.store, &origin.id, &question.id)
        .await
        .unwrap()
        .unwrap();
    origin.status = SessionStatus::Running;
    state.store.save_session(&origin).await.unwrap();
    reopen(&mut state).await;
    service::recover_active_sessions(&state.store).await.unwrap();
    crate::scheduler::recover(&state).await.unwrap();
    assert_eq!(
        state.store.get_todo(&todo.id).await.unwrap().unwrap().status,
        TodoStatus::InProgress,
    );
    assert!(
        actions::confirm_question_reply(&state.store, &origin.id, &question.id, &old_lease)
            .await
            .unwrap()
            .is_none()
    );
    let (events, incoming) = mpsc::unbounded_channel();
    state.runtime_manager = RuntimeManager::new(events, state.home.join("restarted-runtime"));
    let consumer = tokio::spawn(crate::events::consume(state.clone(), incoming));
    let mut updates = state.broadcast_tx.subscribe();
    assert!(crate::scheduler::deliver_next_for_test(&state)
        .await
        .unwrap());
    wait_for_input(&mut updates, &origin.id).await;
    assert!(!crate::scheduler::deliver_next_for_test(&state)
        .await
        .unwrap());
    let count = |events: Vec<SessionEvent>| {
        events
            .iter()
            .filter(|event| {
                event.kind == SessionEventKind::UserMessage
                    && event
                        .text
                        .as_deref()
                        .is_some_and(|text| text.contains("Use release 7"))
            })
            .count()
    };
    let origin_events = state.store.list_events(&origin.id, None).await.unwrap();
    assert_eq!(count(origin_events.clone()), 1);
    let answer_event = origin_events
        .iter()
        .find(|event| {
            event.kind == SessionEventKind::UserMessage
                && event
                    .text
                    .as_deref()
                    .is_some_and(|text| text.contains("Use release 7"))
        })
        .unwrap();
    assert_eq!(
        answer_event.data.as_ref().unwrap()["questionAnswer"],
        json!({
            "actionId": question.id,
            "question": "Which release should we use?",
            "answer": "Use release 7",
        })
    );
    assert_eq!(
        count(state.store.list_events(&other.id, None).await.unwrap()),
        0
    );
    let history = dispatch(
        &state,
        "approval.listForTodo",
        Some(json!({"todoId": todo.id})),
    )
    .await
    .unwrap();
    assert!(history
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["id"] == question.id && item["result"] == "Use release 7"));
    consumer.abort();
    let _ = consumer.await;
    cleanup(state).await;
}

#[tokio::test]
async fn portable_await_returns_answer_in_the_live_turn_and_confirms_only_its_reply() {
    use std::time::Duration;

    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let (group, _) = team(&state, "Live question", Vec::new()).await;
    let mut todo = Todo::new("Task");
    todo.group_id = Some(group.id);
    state.store.save_todo(&todo).await.unwrap();
    let mut updates = state.broadcast_tx.subscribe();
    // The fake kickoff waits indefinitely at a scripted approval, giving the
    // test a live turn without relying on a prompt finishing slowly.
    let origin = launch(&state, json!({"todoId": todo.id})).await.unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let ServerEvent::SessionUpserted { session } = updates.recv().await.unwrap() {
                if session.id == origin.id && session.status == SessionStatus::WaitingApproval {
                    break;
                }
            }
        }
    })
    .await
    .unwrap();
    let anchor = state.runtime_manager.interruptible_turn(&origin.id).await.unwrap();
    let question = ask(&state, &origin, "Which release?").await;
    assert!(question.question_wait_until.is_none());
    let timeout = crate::agent_tools::await_question(
        &state,
        &origin.id,
        &question.id,
        Duration::from_millis(25),
    )
    .await
    .unwrap();
    assert!(timeout.is_null());
    let saved = actions::get(&state.store, &question.id).await.unwrap().unwrap();
    assert_eq!(saved.status, PendingActionStatus::Pending);
    assert!(saved.question_wait_until.is_none());

    let (reply, resolved) = {
        let mut updates = state.broadcast_tx.subscribe();
        let wait = dispatch(
            &state,
            "session.awaitQuestion",
            Some(json!({"sessionId": origin.id, "id": question.id})),
        );
        tokio::pin!(wait);
        let deadline = tokio::select! {
            _ = &mut wait => panic!("the question should wait for an answer"),
            deadline = tokio::time::timeout(Duration::from_secs(2), async {
                loop {
                    if let ServerEvent::PendingActionUpserted { action } = updates.recv().await.unwrap() {
                        if action.id == question.id {
                            if let Some(deadline) = action.question_wait_until {
                                break deadline;
                            }
                        }
                    }
                }
            }) => deadline.expect("listen for the live wait deadline"),
        };
        assert!(deadline > Utc::now());
        assert!(state.bootstrap().await.unwrap().pending_actions.iter().any(|action| {
            action.id == question.id && action.question_wait_until == Some(deadline)
        }));
        let listed = dispatch(&state, "approval.listForTodo", Some(json!({"todoId": todo.id})))
            .await.unwrap();
        assert_eq!(listed[0]["questionWaitUntil"], json!(deadline));
        tokio::time::timeout(Duration::from_secs(5), async {
            tokio::join!(&mut wait, dispatch(
                &state, "approval.resolve",
                Some(json!({"id": question.id, "decision": "answer", "feedback": "Release 7"})),
            ))
        })
        .await
        .unwrap()
    };
    let resolved = resolved.unwrap();
    assert_eq!(resolved["result"], "Release 7");
    assert!(resolved.get("questionWaitUntil").is_none());
    let reply = reply.unwrap();
    assert_eq!(reply["answer"], "Release 7");
    assert_eq!(
        state.runtime_manager.interruptible_turn(&origin.id).await,
        Some(anchor)
    );
    assert!(!crate::scheduler::deliver_next_for_test(&state).await.unwrap());

    let confirm = |session_id: &str, lease: Value| dispatch(
        &state, "session.confirmQuestionReply",
        Some(json!({"sessionId": session_id, "id": question.id, "lease": lease})),
    );
    assert_eq!(confirm("other", reply["lease"].clone()).await.unwrap()["confirmed"], false);
    assert_eq!(confirm(&origin.id, json!("wrong-lease")).await.unwrap()["confirmed"], false);
    assert_eq!(confirm(&origin.id, reply["lease"].clone()).await.unwrap()["confirmed"], true);
    assert_eq!(confirm(&origin.id, reply["lease"].clone()).await.unwrap()["confirmed"], false);
    assert!(!crate::scheduler::deliver_next_for_test(&state).await.unwrap());
    let events = state.store.list_events(&origin.id, None).await.unwrap();
    assert!(!events.iter().any(|event| {
        event.kind == SessionEventKind::TurnCompleted
            || event.data.as_ref().is_some_and(|data| data.get("questionAnswer").is_some())
    }));
    consumer.abort();
    let _ = consumer.await;
    cleanup(state).await;
}

#[tokio::test]
async fn questions_preserve_other_holds_and_expire_with_the_todo() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let (group, _) = team(&state, "Question holds", Vec::new()).await;
    let mut todo = Todo::new("Task");
    todo.group_id = Some(group.id);
    state.store.save_todo(&todo).await.unwrap();
    let mut updates = state.broadcast_tx.subscribe();
    let session = launch(&state, json!({"todoId": todo.id, "initialPrompt": "Start"}))
        .await
        .unwrap();
    wait_for_input(&mut updates, &session.id).await;
    let approval = dispatch(&state, "approval.request", Some(json!({
        "sessionId": session.id, "title": "Review comment", "detail": "Local test",
        "action": {"kind": "githubComment", "url": "https://github.com/acme/repo/pull/7", "body": "Test"},
    }))).await.unwrap();
    let first = ask(&state, &session, "First question").await;
    dispatch(&state, "approval.resolve", Some(json!({"id": approval["id"], "decision": "reject"}))).await.unwrap();
    assert_eq!(state.store.get_todo(&todo.id).await.unwrap().unwrap().needs_me_reason, Some(actions::pending_reason(&first)));
    let second = ask(&state, &session, "Second question").await;
    dispatch(
        &state,
        "approval.resolve",
        Some(json!({"id": first.id, "decision": "answer", "feedback": "First answer"})),
    )
    .await
    .unwrap();
    assert_eq!(
        state
            .store
            .get_todo(&todo.id)
            .await
            .unwrap()
            .unwrap()
            .needs_me_reason,
        Some(actions::pending_reason(&second))
    );
    assert!(crate::scheduler::deliver_next_for_test(&state)
        .await
        .unwrap());
    let queued: String = sqlx::query_scalar("SELECT state FROM event_queue WHERE key=?")
        .bind(format!("question:{}", first.id))
        .fetch_one(state.store.pool())
        .await
        .unwrap();
    assert_eq!(queued, "ready");
    dispatch(
        &state,
        "todo.update",
        Some(json!({"id": todo.id, "status": "archived"})),
    )
    .await
    .unwrap();
    assert_eq!(
        actions::get(&state.store, &second.id)
            .await
            .unwrap()
            .unwrap()
            .status,
        PendingActionStatus::Failed
    );
    assert!(dispatch(
        &state,
        "approval.resolve",
        Some(json!({"id": second.id, "decision": "answer", "feedback": "Late"}))
    )
    .await
    .is_err());
    automation::recover(&state.store).await.unwrap();
    consumer.abort();
    let _ = consumer.await;
    cleanup(state).await;
}
