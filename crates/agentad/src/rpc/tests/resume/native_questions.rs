use super::*;
use crate::conversation_interaction::questions::pending;
use SessionEventKind as Kind;

const INTERACTIONS: &str = r#"
        *'"method":"turn/start"'*'"text":"ask two"'*)
            printf '%s\n' '{"method":"turn/started","params":{"threadId":"original-thread","turn":{"id":"asking","status":"inProgress"}}}'
            printf '{"id":%s,"result":{"turn":{"id":"asking","status":"inProgress"}}}\n' "$id"
            for item in first second; do
                printf '{"method":"item/completed","params":{"threadId":"original-thread","turnId":"asking","item":{"type":"agentMessage","id":"%s","text":"Pick","governanceFixture":"private-value","delivery":"async","questions":[{"title":"Color?","options":["red","blue"]}]}}}\n' "$item"
            done
            ;;
        *'"method":"turn/steer"'*'"text":'*race*)
            printf '%s\n' '{"method":"turn/completed","params":{"threadId":"original-thread","turn":{"id":"asking","status":"completed"}}}'
            printf '{"id":%s,"error":{"code":-32600,"message":"no active turn to steer"}}\n' "$id"
            ;;
        *'"method":"turn/steer"'*)
            printf '{"id":%s,"result":{"turnId":"asking"}}\n' "$id"
            ;;
"#;

async fn record(state: &AppState, id: &str, kind: Kind, data: Value) {
    let _guard = state.session_updates.for_session(id).await;
    let mut e = SessionEvent::new(id, 0, kind);
    e.title = Some("Color?".into());
    e.data = Some(data);
    if kind == Kind::TurnCompleted {
        e.status = Some("completed".into());
    }
    crate::events::record_locked(state, &mut e, true)
        .await
        .unwrap();
}

async fn ask(state: &AppState, id: &str, key: &str) {
    record(state,id,Kind::QuestionRequested,json!({"requestId":key,"delivery":"steer_or_message","blocking":false,"questions":[{"id":"q1","question":"Color?"}]})).await;
}

async fn ask_titled(state: &AppState, id: &str, key: &str, title: &str) {
    let _guard = state.session_updates.for_session(id).await;
    let mut event = SessionEvent::new(id, 0, Kind::QuestionRequested);
    event.title = Some(title.into());
    event.data = Some(json!({
        "requestId": key,
        "delivery": "steer_or_message",
        "blocking": false,
        "questions": [{"id": "q1", "question": title}],
    }));
    crate::events::record_locked(state, &mut event, true)
        .await
        .unwrap();
}

fn answer(id: &str, key: &str) -> Option<Value> {
    Some(json!({"sessionId":id,"requestId":key,"answers":{"q1":["blue"]}}))
}

async fn resolution(state: &AppState, id: &str, key: &str) -> Value {
    let results: Vec<_> = state
        .store
        .list_events(id, None)
        .await
        .unwrap()
        .into_iter()
        .filter(|e| e.kind == Kind::QuestionResolved)
        .filter_map(|e| e.data)
        .filter(|d| d["requestId"] == key)
        .collect();
    assert_eq!(results.len(), 1, "{results:?}");
    results.into_iter().next().unwrap()
}

#[tokio::test]
async fn native_steer_preserves_peer_and_explicit_text_supersedes_it() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut session = codex_worktree_before_turn(&state).await;
    let bin = state.home.join("bin");
    let marker = r#"        *'"method":"turn/start"'*'"text":"lost receipt"'*)"#;
    assert!(CODEX.contains(marker));
    fs::write(
        bin.join("codex"),
        CODEX.replace(marker, &format!("{INTERACTIONS}{marker}")),
    )
    .await
    .unwrap();
    session.status = SessionStatus::WaitingInput;
    state.store.save_session(&session).await.unwrap();
    let id = &session.id;
    let mut updates = state.broadcast_tx.subscribe();
    dispatch(
        &state,
        "session.send",
        Some(json!({"sessionId":id,"text":"ask two"})),
    )
    .await
    .unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Ok(ServerEvent::SessionEvent { event }) = updates.recv().await {
                if event.kind == Kind::QuestionRequested
                    && event.data.unwrap()["requestId"] == "second"
                {
                    break;
                }
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(pending(&state.store, id).await.unwrap().len(), 2);
    let runtime = Some(json!({"runtime":"codex"}));
    let diagnostics = dispatch(&state, "runtime.protocolDiagnostics", runtime.clone()).await.unwrap();
    let hit = diagnostics.as_array().unwrap().iter()
        .find(|row| row["symbol"] == "codex.item.agentMessage.governanceFixture").unwrap();
    assert_eq!(hit["count"], 2);
    assert!(!diagnostics.to_string().contains("private-value"));
    let cleared = dispatch(&state, "runtime.clearProtocolDiagnostics", runtime).await.unwrap();
    assert!(!cleared.to_string().contains("governanceFixture"));
    dispatch(&state, "session.answerQuestion", answer(id, "second"))
        .await
        .unwrap();
    assert_eq!(
        resolution(&state, id, "second").await["deliveryUsed"],
        "steer"
    );
    assert_eq!(pending(&state.store, id).await.unwrap()[0].id, "first");
    dispatch(
        &state,
        "session.steer",
        Some(json!({"sessionId":id,"text":"continue","expectedTurnId":"asking"})),
    )
    .await
    .unwrap();
    assert_eq!(
        resolution(&state, id, "first").await["outcome"],
        "superseded_by_user_message"
    );
    let frames = wire(&bin).await;
    let steers: Vec<_> = frames
        .iter()
        .filter(|f| f["method"] == "turn/steer")
        .collect();
    assert_eq!(steers.len(), 2);
    assert!(steers[0].to_string().contains("关于「Color?」：blue"));
    ask(&state, id, "race").await;
    dispatch(
        &state,
        "session.answerQuestion",
        Some(json!({"sessionId":id,
        "requestId":"race","answers":{"q1":["race"]}})),
    )
    .await
    .unwrap();
    assert_eq!(
        resolution(&state, id, "race").await["deliveryUsed"],
        "message"
    );
    let frames = wire(&bin).await;
    assert_eq!(
        frames
            .iter()
            .filter(|f| f["method"] == "turn/start" && f.to_string().contains("race"))
            .count(),
        1
    );
    state.runtime_manager.stop_for_history(id).await.unwrap();
    consumer.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn durable_questions_survive_paging_and_only_idle_questions_hold_todo() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut session = codex_worktree_before_turn(&state).await;
    let id = &session.id;
    let mut todo = state
        .store
        .get_todo(session.todo_id.as_ref().unwrap())
        .await
        .unwrap()
        .unwrap();
    todo.status = TodoStatus::InProgress;
    state.store.save_todo(&todo).await.unwrap();
    session.status = SessionStatus::Running;
    session.turn_id = Some("current".into());
    state.store.save_session(&session).await.unwrap();
    ask(&state, id, "a").await;
    ask(&state, id, "b").await;
    assert_eq!(
        state
            .store
            .get_todo(&todo.id)
            .await
            .unwrap()
            .unwrap()
            .status,
        TodoStatus::InProgress
    );
    record(
        &state,
        id,
        Kind::TurnCompleted,
        json!({"turn":{"id":"current"}}),
    )
    .await;
    let held = state.store.get_todo(&todo.id).await.unwrap().unwrap();
    assert_eq!(held.status, TodoStatus::NeedsMe);
    assert_eq!(held.needs_me_reason.as_deref(), Some("待回答：Color?"));
    let page = dispatch(
        &state,
        "session.events",
        Some(json!({"sessionId":id,"afterSeq":0,"pageSize":1})),
    )
    .await
    .unwrap();
    assert_eq!(
        page["session"]["pendingAsyncQuestionIds"],
        json!(["a", "b"])
    );
    assert_eq!(page["pendingQuestions"].as_array().unwrap().len(), 2);
    let dismiss = || {
        dispatch(
            &state,
            "session.dismissQuestion",
            Some(json!({"sessionId":id,"requestId":"b"})),
        )
    };
    let (x, y) = tokio::join!(dismiss(), dismiss());
    assert_ne!(x.is_ok(), y.is_ok());
    assert_eq!(resolution(&state, id, "b").await["outcome"], "dismissed");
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
    dispatch(
        &state,
        "session.dismissQuestion",
        Some(json!({"sessionId":id,"requestId":"a"})),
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
            .status,
        TodoStatus::InProgress
    );
    for delivery in ["prompt", "rpc"] {
        record(
            &state,
            id,
            Kind::QuestionRequested,
            json!({"requestId":delivery,"delivery":delivery}),
        )
        .await;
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
        assert_eq!(
            dispatch(
                &state,
                "session.dismissQuestion",
                Some(json!({"sessionId":id,"requestId":delivery}))
            )
            .await
            .unwrap_err()
            .code,
            -32009
        );
        record(
            &state,
            id,
            Kind::QuestionResolved,
            json!({"requestId":delivery}),
        )
        .await;
    }
    consumer.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn dismissing_first_async_question_after_restart_keeps_remaining_todo_hold() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut session = codex_worktree_before_turn(&state).await;
    let id = &session.id;
    let todo_id = session.todo_id.clone().unwrap();
    let mut todo = state.store.get_todo(&todo_id).await.unwrap().unwrap();
    todo.status = TodoStatus::InProgress;
    state.store.save_todo(&todo).await.unwrap();
    session.status = SessionStatus::Running;
    session.turn_id = Some("old".into());
    state.store.save_session(&session).await.unwrap();
    ask_titled(&state, id, "first", "First color?").await;
    ask_titled(&state, id, "second", "Second color?").await;
    assert_eq!(
        state.store.get_todo(&todo_id).await.unwrap().unwrap().status,
        TodoStatus::InProgress
    );

    service::recover_active_sessions(&state.store)
        .await
        .unwrap();
    assert_eq!(
        state.store.get_session(id).await.unwrap().unwrap().status,
        SessionStatus::Interrupted
    );
    let held = state.store.get_todo(&todo_id).await.unwrap().unwrap();
    assert_eq!(held.status, TodoStatus::NeedsMe);
    assert_eq!(
        held.needs_me_reason.as_deref(),
        Some("待回答：First color?")
    );

    dispatch(
        &state,
        "session.dismissQuestion",
        Some(json!({"sessionId":id,"requestId":"first"})),
    )
    .await
    .unwrap();
    assert_eq!(resolution(&state, id, "first").await["outcome"], "dismissed");
    let remaining = pending(&state.store, id).await.unwrap();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].id, "second");
    let held = state.store.get_todo(&todo_id).await.unwrap().unwrap();
    assert_eq!(held.status, TodoStatus::NeedsMe);
    assert_eq!(
        held.needs_me_reason.as_deref(),
        Some("待回答：Second color?")
    );
    consumer.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn confirmed_free_reply_closes_persisted_prompt_without_driver_memory() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    // Use the stdio responder only as a transport: the fresh driver has no
    // knowledge of the durable prompt left by the previous process.
    let mut session = codex_worktree_before_turn(&state).await;
    let id = &session.id;
    session.status = SessionStatus::Running;
    session.turn_id = Some("old".into());
    state.store.save_session(&session).await.unwrap();
    record(
        &state,
        id,
        Kind::QuestionRequested,
        json!({"requestId":"persisted","delivery":"prompt","blocking":true,"turnId":"old",
            "questions":[{"id":"q","question":"Color?"}]}),
    )
    .await;
    service::recover_active_sessions(&state.store).await.unwrap();
    assert_eq!(pending(&state.store, id).await.unwrap()[0].id, "persisted");
    let mut updates = state.broadcast_tx.subscribe();
    dispatch(
        &state,
        "session.send",
        Some(json!({"sessionId": id, "text": "blue"})),
    )
    .await
    .unwrap();
    wait_for_approval(&mut updates, id).await;
    assert_eq!(resolution(&state, id, "persisted").await["outcome"], "answered");
    assert!(pending(&state.store, id).await.unwrap().is_empty());
    state.runtime_manager.stop_for_history(id).await.unwrap();
    consumer.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn answer_after_restart_resumes_thread_and_followup_during_approval_queues() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut session = codex_worktree_before_turn(&state).await;
    let id = &session.id;
    session.status = SessionStatus::Running;
    session.turn_id = Some("old".into());
    state.store.save_session(&session).await.unwrap();
    ask(&state, id, "delayed").await;
    ask(&state, id, "other").await;
    service::recover_active_sessions(&state.store)
        .await
        .unwrap();
    let mut updates = state.broadcast_tx.subscribe();
    dispatch(&state, "session.answerQuestion", answer(id, "delayed"))
        .await
        .unwrap();
    wait_for_approval(&mut updates, id).await;
    assert_eq!(
        resolution(&state, id, "delayed").await["deliveryUsed"],
        "message"
    );
    dispatch(&state, "session.answerQuestion", answer(id, "other"))
        .await
        .unwrap();
    assert_eq!(
        resolution(&state, id, "other").await["deliveryUsed"],
        "queued"
    );
    let history = state.store.list_events(id, None).await.unwrap();
    assert!(history.iter().any(|e| e.kind == Kind::UserMessage
        && e.data
            .as_ref()
            .is_some_and(|d| d["questionAnswer"]["actionId"] == "delayed")));
    assert!(pending(&state.store, id).await.unwrap().is_empty());
    state.runtime_manager.stop_for_history(id).await.unwrap();
    consumer.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn rejected_codex_turn_does_not_consume_a_durable_answer() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut session = codex_worktree_before_turn(&state).await;
    session.status = SessionStatus::WaitingInput;
    state.store.save_session(&session).await.unwrap();
    let id = &session.id;
    ask(&state, id, "retry").await;
    fs::write(state.home.join("bin/reject-turn"), "")
        .await
        .unwrap();
    let err = dispatch(&state, "session.answerQuestion", answer(id, "retry"))
        .await
        .unwrap_err();
    assert!(
        err.message.contains("continuation refused"),
        "{}",
        err.message
    );
    assert_eq!(pending(&state.store, id).await.unwrap()[0].id, "retry");
    let history = state.store.list_events(id, None).await.unwrap();
    assert!(!history.iter().any(|e| e.kind == Kind::QuestionResolved
        || e.data
            .as_ref()
            .is_some_and(|d| d["questionAnswer"]["actionId"] == "retry")));
    state.runtime_manager.stop_for_history(id).await.unwrap();
    consumer.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn stale_turn_cannot_expire_an_active_rpc_and_reattach_cannot_reopen_resolved_items() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let session = codex_worktree_before_turn(&state).await;
    let id = &session.id;
    record(
        &state,
        id,
        Kind::QuestionRequested,
        json!({"requestId":"rpc","turnId":"active"}),
    )
    .await;
    record(
        &state,
        id,
        Kind::TurnStarted,
        json!({"turn":{"id":"active"}}),
    )
    .await;
    record(
        &state,
        id,
        Kind::TurnCompleted,
        json!({"turn":{"id":"old"}}),
    )
    .await;
    assert_eq!(pending(&state.store, id).await.unwrap()[0].id, "rpc");
    record(
        &state,
        id,
        Kind::TurnCompleted,
        json!({"turn":{"id":"active"}}),
    )
    .await;
    ask(&state, id, "replayed").await;
    dispatch(
        &state,
        "session.dismissQuestion",
        Some(json!({"sessionId":id,"requestId":"replayed"})),
    )
    .await
    .unwrap();
    ask(&state, id, "replayed").await;
    assert!(pending(&state.store, id).await.unwrap().is_empty());
    assert!(state
        .store
        .get_session(id)
        .await
        .unwrap()
        .unwrap()
        .pending_async_question_ids
        .is_none());
    consumer.abort();
    cleanup(state).await;
}
