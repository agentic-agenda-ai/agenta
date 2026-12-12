use super::*;

async fn stopped_codex() -> (AppState, Session) {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let session = codex_worktree_before_turn(&state).await;
    consumer.abort();
    let _ = consumer.await;
    (state, session)
}

async fn phases(state: &AppState, id: &str) -> Vec<SessionEvent> {
    state
        .store
        .list_events(id, None)
        .await
        .unwrap()
        .into_iter()
        .filter(|event| {
            event
                .data
                .as_ref()
                .is_some_and(|d| d["networkRecovery"].is_object())
        })
        .collect()
}

fn phase(event: &SessionEvent) -> &Value {
    &event.data.as_ref().unwrap()["networkRecovery"]
}

async fn cancel(state: &AppState, id: &str, seq: i64) {
    assert_eq!(
        dispatch(
            state,
            "session.interrupt",
            Some(json!({
                "sessionId": id, "expectedRetrySeq": seq,
            }))
        )
        .await
        .unwrap(),
        json!({"ok": true})
    );
}

async fn due(state: &AppState, id: &str, seq: i64) -> Result<(), RpcError> {
    network_recovery::resume_due(state, id, seq, Utc::now() + chrono::Duration::minutes(1)).await
}

async fn fail_turn(state: &AppState, session: &Session, turn: &str, prior: Vec<SessionEvent>) {
    let _update = state.session_updates.lock().await;
    let mut session = session.clone();
    session.turn_id = Some(turn.into());
    session.status = SessionStatus::Running;
    let mut start = SessionEvent::new(&session.id, 0, SessionEventKind::TurnStarted);
    start.data = Some(json!({"threadId": session.native_session_id, "turn": {"id": turn}}));
    state
        .store
        .save_session_with_event(&mut session, &mut start)
        .await
        .unwrap();
    for mut event in prior {
        crate::events::record_locked(state, &mut event, true)
            .await
            .unwrap();
    }
    let mut failure =
        SessionEvent::new(&session.id, 0, SessionEventKind::TurnCompleted).status("failed");
    failure.data = Some(json!({
        "threadId": session.native_session_id,
        "turn": {"id": turn, "status": "failed", "error": {"codexErrorInfo": "responseStreamConnectionFailed"}},
    }));
    crate::events::record_locked(state, &mut failure, true)
        .await
        .unwrap();
}

#[tokio::test]
async fn stream_failure_rearms_once_and_continues_on_the_same_live_thread() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut session = codex_worktree_before_turn(&state).await;
    session.status = SessionStatus::WaitingInput;
    state.store.save_session(&session).await.unwrap();
    let id = &session.id;
    let mut updates = state.broadcast_tx.subscribe();
    dispatch(
        &state,
        "session.send",
        Some(json!({
            "sessionId": id, "text": "network fault fixture",
        })),
    )
    .await
    .unwrap();
    let notice = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let ServerEvent::SessionEvent { event } = updates.recv().await.unwrap() {
                if event
                    .data
                    .as_ref()
                    .is_some_and(|d| d["networkRecovery"]["phase"] == "scheduled")
                {
                    break event;
                }
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(phase(&notice)["attempt"], 1);
    assert_eq!(phase(&notice)["turnId"], "lost-turn");
    assert_eq!(phase(&notice)["nativeSessionId"], "original-thread");
    let mut model = SessionEvent::new(id, 0, SessionEventKind::Status);
    model.data = Some(json!({"composer":{"model":"test-codex"}}));
    {
        let _update = state.session_updates.lock().await;
        crate::events::record_locked(&state, &mut model, true)
            .await
            .unwrap();
    }
    network_recovery::resume_due(&state, id, notice.seq, notice.created_at)
        .await
        .unwrap();
    assert_eq!(phases(&state, id).await.len(), 1);
    // A second timer for the durable schedule must lose the admission race.
    run_startup_recovery(&state).await;
    let mut updates = state.broadcast_tx.subscribe();
    let approval = tokio::time::timeout(Duration::from_secs(12), async {
        loop {
            if let ServerEvent::SessionUpserted { session } = updates.recv().await.unwrap() {
                if session.id == *id && session.status == SessionStatus::WaitingApproval {
                    break session.pending_approval.unwrap();
                }
            }
        }
    })
    .await
    .expect("the scheduled retry must reach the fixture");
    cancel(&state, id, notice.seq).await;
    due(&state, id, notice.seq).await.unwrap();
    let saved = state.store.get_session(id).await.unwrap().unwrap();
    assert_eq!(saved.pending_approval.unwrap().id, approval.id);
    let notices = phases(&state, id).await;
    assert_eq!(
        notices
            .iter()
            .map(|e| phase(e)["phase"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["scheduled", "continuing", "dispatching", "resumed"]
    );
    for event in &notices[1..] {
        assert_eq!(phase(event)["scheduledSeq"], notice.seq);
    }
    assert_eq!(
        notices[3].data.as_ref().unwrap()["reason"],
        "networkDisconnect"
    );
    let history = state.store.list_events(id, None).await.unwrap();
    assert_eq!(
        history
            .iter()
            .filter(|e| e.kind == SessionEventKind::UserMessage)
            .map(|e| e.text.as_deref().unwrap())
            .collect::<Vec<_>>(),
        ["original user request", "network fault fixture"]
    );
    let queue = conversation_queue::list(&state, id).await.unwrap();
    assert!(queue.paused);
    assert_eq!(queue.messages[0].id, "held");
    let frames = wire(&state.home.join("bin")).await;
    let turns: Vec<_> = frames
        .iter()
        .filter(|frame| frame["method"] == "turn/start")
        .collect();
    assert_eq!(turns.len(), 2);
    assert_eq!(turns[1]["params"]["input"], json!([]));
    assert_eq!(turns[1]["params"]["threadId"], "original-thread");
    assert_eq!(
        frames
            .iter()
            .filter(|f| f["method"] == "thread/resume")
            .count(),
        1
    );
    assert!(frames
        .iter()
        .all(|f| f["method"] != "thread/start" && f["method"] != "turn/interrupt"));
    consumer.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn deleting_the_todo_cancels_a_retry_before_detaching_the_thread() {
    let (state, session) = stopped_codex().await;
    let id = &session.id;
    fail_turn(&state, &session, "deleted", vec![]).await;
    let seq = phases(&state, id).await[0].seq;
    dispatch(&state, "todo.delete", Some(json!({"id": session.todo_id})))
        .await
        .unwrap();
    due(&state, id, seq).await.unwrap();
    let notices = phases(&state, id).await;
    assert_eq!(phase(notices.last().unwrap())["reason"], "todoDeleted");
    assert!(state
        .store
        .get_session(id)
        .await
        .unwrap()
        .unwrap()
        .todo_id
        .is_none());
    assert!(!state.home.join("bin/wire.ndjson").exists());
    cleanup(state).await;
}

#[tokio::test]
async fn restart_rearms_unsent_preparation_but_never_repeats_an_uncertain_delivery() {
    let (state, session) = stopped_codex().await;
    let id = &session.id;
    fail_turn(&state, &session, "disconnected", vec![]).await;
    for sent in [false, true] {
        let seq = phases(&state, id).await.last().unwrap().seq;
        let mut latest = state.store.get_session(id).await.unwrap().unwrap();
        latest.status = SessionStatus::Starting;
        record_restart_phase_locked(&state, &mut latest, seq, "continuing", None)
            .await
            .unwrap();
        if sent {
            network_recovery::before_send(&state, id, seq)
                .await
                .unwrap();
        }
        service::recover_active_sessions(&state.store)
            .await
            .unwrap();
        run_startup_recovery(&state).await;
        let notices = phases(&state, id).await;
        let last = phase(notices.last().unwrap());
        assert_eq!(last["attempt"], 2);
        assert_eq!(
            last["phase"],
            if sent { "dispatching" } else { "scheduled" }
        );
        due(&state, id, seq).await.unwrap();
        assert!(!state.home.join("bin/wire.ndjson").exists());
    }
    cleanup(state).await;
}

#[tokio::test]
async fn startup_and_transient_refusals_share_three_attempts() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let (session, _) = recover_unfinished_codex_turn(&state).await;
    let bin = state.home.join("bin");
    fs::write(bin.join("offline"), "").await.unwrap();
    run_startup_recovery(&state).await;
    for (attempt, delay) in [(2, 15), (3, 45)] {
        let notices = phases(&state, &session.id).await;
        let scheduled = notices.last().unwrap();
        assert_eq!(phase(scheduled)["phase"], "scheduled");
        assert_eq!(phase(scheduled)["attempt"], attempt);
        let at: chrono::DateTime<Utc> =
            serde_json::from_value(phase(scheduled)["retryAt"].clone()).unwrap();
        assert!(((at - scheduled.created_at).num_milliseconds() - delay * 1000_i64).abs() < 1000);
        let error = due(&state, &session.id, scheduled.seq).await.unwrap_err();
        assert!(
            error.message.contains("connection reset"),
            "{}",
            error.message
        );
        due(&state, &session.id, scheduled.seq).await.unwrap();
    }
    let notices = phases(&state, &session.id).await;
    assert_eq!(
        phase(notices.last().unwrap())["phase"],
        "continuationFailed"
    );
    let saved = state.store.get_session(&session.id).await.unwrap().unwrap();
    assert_eq!(saved.status, SessionStatus::Interrupted);
    let history = state.store.list_events(&session.id, None).await.unwrap();
    assert_conversation_preserved(&state, &session.id, &history).await;
    let frames = wire(&bin).await;
    let turns: Vec<_> = frames
        .iter()
        .filter(|f| f["method"] == "turn/start")
        .collect();
    assert_eq!(turns.len(), 3);
    assert!(turns.iter().all(|f| f["params"]["input"] == json!([])));
    consumer.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn cancel_checks_exact_schedule_without_interrupting_a_later_turn() {
    let (state, session) = stopped_codex().await;
    let id = &session.id;
    fail_turn(&state, &session, "first", vec![]).await;
    let seq = phases(&state, id).await[0].seq;
    cancel(&state, id, seq - 1).await;
    assert_eq!(phases(&state, id).await.len(), 1);
    cancel(&state, id, seq).await;
    cancel(&state, id, seq).await;
    due(&state, id, seq).await.unwrap();
    let notices = phases(&state, id).await;
    assert_eq!(notices.len(), 2);
    assert_eq!(phase(&notices[1])["phase"], "cancelled");
    assert_eq!(phase(&notices[1])["scheduledSeq"], seq);
    assert_eq!(phase(&notices[1])["reason"], "user");
    let mut later = state.store.get_session(id).await.unwrap().unwrap();
    later.turn_id = Some("later".into());
    later.status = SessionStatus::Running;
    state.store.save_session(&later).await.unwrap();
    state.store.remove_conversation_queue(id).await.unwrap();
    cancel(&state, id, seq).await;
    assert!(dispatch(
        &state,
        "session.interrupt",
        Some(json!({
            "sessionId": id, "expectedRetrySeq": null
        }))
    )
    .await
    .is_err());
    assert!(!conversation_queue::list(&state, id).await.unwrap().paused);
    assert_eq!(
        state.store.get_session(id).await.unwrap().unwrap().turn_id,
        later.turn_id
    );
    assert!(!state.home.join("bin/wire.ndjson").exists());
    cleanup(state).await;
}

#[tokio::test]
async fn only_a_final_connection_loss_for_the_current_turn_allows_a_failed_status_to_retry() {
    let (state, session) = stopped_codex().await;
    let id = &session.id;
    for (turn, error_turn, will_retry, lost, progress, expected) in [
        ("busy", "busy", true, true, false, false),
        ("current", "older", false, true, false, false),
        ("quota", "quota", false, false, false, false),
        ("denied", "denied", false, true, false, false),
        ("recovered", "recovered", false, true, true, false),
        ("lost", "lost", false, true, false, true),
    ] {
        let _update = state.session_updates.lock().await;
        let mut start = SessionEvent::new(id, 0, SessionEventKind::TurnStarted);
        start.data = Some(json!({"turn":{"id":turn}, "threadId":"original-thread"}));
        crate::events::record_locked(&state, &mut start, true)
            .await
            .unwrap();
        let mut running = agenta_runtime::status_event(id, SessionStatus::Running);
        running.data = Some(json!({"turnId": turn}));
        crate::events::record_locked(&state, &mut running, true)
            .await
            .unwrap();
        let mut failure = SessionEvent::new(id, 0, SessionEventKind::Error);
        failure.data = Some(json!({
            "turnId": error_turn, "willRetry": will_retry, "modelConnectionLost": lost,
            "retryableTransport": lost && turn != "denied",
        }));
        crate::events::record_locked(&state, &mut failure, true)
            .await
            .unwrap();
        assert!(phases(&state, id).await.is_empty(), "still running: {turn}");
        if progress {
            let mut delta =
                SessionEvent::new(id, 0, SessionEventKind::AssistantDelta).text("back online");
            crate::events::record_locked(&state, &mut delta, true)
                .await
                .unwrap();
        }
        let mut terminal = agenta_runtime::status_event(id, SessionStatus::Failed);
        crate::events::record_locked(&state, &mut terminal, true)
            .await
            .unwrap();
        assert_eq!(
            phases(&state, id).await.len(),
            usize::from(expected),
            "{turn}"
        );
    }
    let seq = phases(&state, id).await[0].seq;
    cancel(&state, id, seq).await;
    cleanup(state).await;
}

#[tokio::test]
async fn restart_does_not_even_attach_after_a_durable_user_stop() {
    let (state, mut session) = stopped_codex().await;
    session.status = SessionStatus::Running;
    session.turn_id = Some("stopped".into());
    let mut stop = SessionEvent::new(&session.id, 0, SessionEventKind::Notice);
    stop.data = Some(json!({"turnId": "stopped", "stopRequested": true}));
    state
        .store
        .save_session_with_event(&mut session, &mut stop)
        .await
        .unwrap();
    service::recover_active_sessions(&state.store)
        .await
        .unwrap();
    run_startup_recovery(&state).await;
    assert!(!state.home.join("bin/wire.ndjson").exists());
    assert!(!state.runtime_manager.is_running(&session.id).await);
    let saved = state.store.get_session(&session.id).await.unwrap().unwrap();
    assert_eq!(saved.status, SessionStatus::Interrupted);
    cleanup(state).await;
}

#[tokio::test]
async fn stop_approval_and_cancelled_questions_block_network_recovery() {
    let (state, session) = stopped_codex().await;
    let id = &session.id;
    let event = |kind, data| {
        let mut event = SessionEvent::new(id, 0, kind);
        event.data = Some(data);
        event
    };
    fail_turn(
        &state,
        &session,
        "stopped",
        vec![event(
            SessionEventKind::Notice,
            json!({"turnId": "stopped", "stopRequested": true}),
        )],
    )
    .await;
    fail_turn(
        &state,
        &session,
        "approval",
        vec![event(
            SessionEventKind::ApprovalRequested,
            json!({"id": "pending"}),
        )],
    )
    .await;
    fail_turn(
        &state,
        &session,
        "question",
        vec![
            event(
                SessionEventKind::QuestionRequested,
                json!({"requestId":"q", "turnId":"question"}),
            ),
            event(
                SessionEventKind::QuestionResolved,
                json!({"requestId":"q", "outcome":"cancelled"}),
            ),
        ],
    )
    .await;
    assert!(phases(&state, id).await.is_empty());
    assert!(!state.home.join("bin/wire.ndjson").exists());
    cleanup(state).await;
}

#[tokio::test]
async fn changed_session_expires_the_pending_notice_once() {
    let (state, session) = stopped_codex().await;
    let id = &session.id;
    for status in [
        SessionStatus::Running,
        SessionStatus::Archived,
        SessionStatus::Failed,
    ] {
        fail_turn(&state, &session, &format!("turn-{status:?}"), vec![]).await;
        let seq = phases(&state, id).await.last().unwrap().seq;
        let mut changed = state.store.get_session(id).await.unwrap().unwrap();
        changed.status = status;
        changed.native_session_id = Some("changed-thread".into());
        state.store.save_session(&changed).await.unwrap();
        due(&state, id, seq).await.unwrap();
        due(&state, id, seq).await.unwrap();
        let notices = phases(&state, id).await;
        let terminal = phase(notices.last().unwrap());
        assert_eq!(terminal["phase"], "cancelled");
        assert_eq!(terminal["scheduledSeq"], seq);
        assert_eq!(
            notices
                .iter()
                .filter(|e| phase(e)["scheduledSeq"] == seq)
                .count(),
            1
        );
        assert_eq!(
            state.store.get_session(id).await.unwrap().unwrap().status,
            status
        );
    }
    assert!(!state.home.join("bin/wire.ndjson").exists());
    cleanup(state).await;
}
