use super::*;
use crate::watchdog::{tick_at, STALLED_MARKER, STALLED_REASON};
use agenta_orch::{Watchdog, WatchdogAction};
use agenta_runtime::RuntimeEvent;
use chrono::Duration;

async fn through(
    state: &AppState,
    rx: &mut mpsc::UnboundedReceiver<RuntimeEvent>,
    matches: impl Fn(&SessionEvent) -> bool,
) {
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let mut delivery = rx.recv().await.unwrap();
            crate::events::apply_delivery(state, &mut delivery)
                .await
                .unwrap();
            if matches(&delivery.event) {
                return;
            }
        }
    })
    .await
    .unwrap();
}

fn waiting(event: &SessionEvent) -> bool {
    event.kind == SessionEventKind::Status && event.status.as_deref() == Some("waiting_input")
}

async fn saved(state: &AppState, id: &str) -> Session {
    state.store.get_session(id).await.unwrap().unwrap()
}

async fn later(state: &AppState, id: &str, seconds: i64) {
    let session = saved(state, id).await;
    tick_at(
        state,
        session.updated_at + Duration::seconds(seconds),
        &Watchdog::default(),
    )
    .await
    .unwrap();
}

fn has_stalled_notice(history: &[SessionEvent]) -> bool {
    history.iter().any(|event| {
        event.kind == SessionEventKind::Notice
            && event
                .data
                .as_ref()
                .and_then(|data| data["watchdog"].as_str())
                == Some(STALLED_MARKER)
    })
}

#[tokio::test]
async fn idle_reclaim_and_concurrent_manual_and_scheduled_cold_send() {
    let (state, mut rx) = fixture_with_events().await;
    let (group, _) = team(&state, "lead", Vec::new()).await;
    let mut todo = Todo::new("Never replay this Todo");
    todo.group_id = Some(group.id);
    state.store.save_todo(&todo).await.unwrap();
    let session = launch(&state, json!({"todoId": todo.id, "initialPrompt": "first"}))
        .await
        .unwrap();
    let id = &session.id;
    through(&state, &mut rx, waiting).await;
    let before = saved(&state, id).await;
    let old = state.store.list_events(id, None).await.unwrap();
    later(&state, id, 599).await;
    assert!(state.runtime_manager.is_running(id).await);
    later(&state, id, 600).await;
    later(&state, id, 1200).await;
    assert!(!state.runtime_manager.is_running(id).await);
    assert_eq!(json!(before), json!(saved(&state, id).await));
    assert_eq!(
        json!(old),
        json!(state.store.list_events(id, None).await.unwrap())
    );

    let scheduled = async {
        let _update = state.session_updates.lock().await;
        send_session_locked(
            &state,
            serde_json::from_value(json!({"sessionId": id, "text": "scheduled"})).unwrap(),
        )
        .await
    };
    let (manual, scheduled) = tokio::join!(
        dispatch(
            &state,
            "session.send",
            Some(json!({"sessionId": id, "text": "manual"}))
        ),
        scheduled,
    );
    assert_ne!(manual.is_ok(), scheduled.is_ok());
    let accepted = if manual.is_ok() {
        "manual"
    } else {
        "scheduled"
    };
    assert_eq!(saved(&state, id).await.status, SessionStatus::Starting);
    later(&state, id, 3600).await;
    through(&state, &mut rx, |event| {
        event.kind == SessionEventKind::UserMessage
    })
    .await;
    through(&state, &mut rx, waiting).await;
    let history = state.store.list_events(id, None).await.unwrap();
    assert_eq!(json!(&history[..old.len()]), json!(old));
    let messages = history
        .iter()
        .filter(|e| e.kind == SessionEventKind::UserMessage)
        .map(|e| e.text.as_deref().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(messages, ["first", accepted]);
    assert_eq!(
        history
            .iter()
            .filter(|e| e.kind == SessionEventKind::AssistantMessage)
            .count(),
        2
    );
    let after = saved(&state, id).await;
    assert_eq!(after.worktree_path, before.worktree_path);
    assert_eq!(after.todo_id, before.todo_id);
    // Compacted deltas leave sequence gaps. The high-water mark is stable.
    assert_eq!(after.event_count, history.last().unwrap().seq);
    assert!(history.windows(2).all(|pair| pair[0].seq < pair[1].seq));
    cleanup(state).await;
}

#[tokio::test]
async fn delayed_idle_event_cannot_reopen_admission_or_cross_processes() {
    let (state, mut rx) = fixture_with_events().await;
    let (group, _) = team(&state, "lead", Vec::new()).await;
    let session = launch(
        &state,
        json!({"agentId": group.lead_agent_id, "initialPrompt": "first"}),
    )
    .await
    .unwrap();
    let id = &session.id;
    through(&state, &mut rx, |e| {
        e.kind == SessionEventKind::TurnCompleted
    })
    .await;
    let mut delayed = rx.recv().await.unwrap();
    assert!(waiting(&delayed.event));
    later(&state, id, 600).await;
    assert!(state.runtime_manager.is_running(id).await);
    let send = |text: &str| {
        dispatch(
            &state,
            "session.send",
            Some(json!({"sessionId": id, "text": text})),
        )
    };
    send("second").await.unwrap();
    crate::events::apply_delivery(&state, &mut delayed)
        .await
        .unwrap();
    assert_eq!(saved(&state, id).await.status, SessionStatus::Starting);
    assert_eq!(send("duplicate").await.unwrap_err().code, -32009);
    through(&state, &mut rx, |e| {
        e.kind == SessionEventKind::TurnCompleted
    })
    .await;
    let mut old_process = rx.recv().await.unwrap();
    assert!(waiting(&old_process.event));
    state.runtime_manager.stop(id).await.unwrap();
    send("third").await.unwrap();
    let before = saved(&state, id).await;
    crate::events::apply_delivery(&state, &mut old_process)
        .await
        .unwrap();
    assert_eq!(json!(before), json!(saved(&state, id).await));
    assert!(state
        .store
        .list_events(id, None)
        .await
        .unwrap()
        .iter()
        .all(|e| e.id != old_process.event.id));
    cleanup(state).await;
}

#[test]
fn stalled_turn_reminds_once_and_preserves_approval_and_manual_reasons() {
    let provider = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    // SQLx spawns connection returns on the runtime that drops each handle.
    // Keep the daemon driving them while the provider resumes and closes the pool.
    let daemon = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .enable_all()
        .build()
        .unwrap();
    let (state, mut rx, id, mut sibling, todo, initial) = provider.block_on(async {
        let (state, mut rx) = fixture_with_events().await;
        let (group, _) = team(&state, "lead", Vec::new()).await;
        let mut todo = Todo::new("Long task");
        todo.group_id = Some(group.id);
        state.store.save_todo(&todo).await.unwrap();
        let mut sibling = launch(
            &state,
            json!({"agentId": group.lead_agent_id, "todoId": todo.id, "initialPrompt": "sibling"}),
        )
        .await
        .unwrap();
        through(&state, &mut rx, waiting).await;
        sibling = saved(&state, &sibling.id).await;
        sibling.status = SessionStatus::WaitingApproval;
        state.store.save_session(&sibling).await.unwrap();
        let session = launch(&state, json!({"todoId": todo.id})).await.unwrap();
        let mut initial = Vec::new();
        loop {
            let delivery = rx.recv().await.unwrap();
            let working = delivery.event.kind == SessionEventKind::ToolStarted;
            initial.push(delivery);
            if working {
                break;
            }
        }
        (state, rx, session.id, sibling, todo, initial)
    });
    let id = &id;
    // Only drive the daemon while checking the stalled turn. The fake cannot
    // advance its tool into an approval during slow SQLite or checkpoint I/O.
    daemon.block_on(async {
        for mut delivery in initial {
            crate::events::apply_delivery(&state, &mut delivery)
                .await
                .unwrap();
        }
        later(&state, id, 3600).await;
        let mut active = state.store.get_todo(&todo.id).await.unwrap().unwrap();
        assert_ne!(active.needs_me_reason.as_deref(), Some(STALLED_REASON));
        sibling.status = SessionStatus::Interrupted;
        state.store.save_session(&sibling).await.unwrap();
        active.status = TodoStatus::NeedsMe;
        active.needs_me_reason = Some("人工验收".into());
        state.store.save_todo(&active).await.unwrap();
        later(&state, id, 3600).await;
        assert_eq!(
            state
                .store
                .get_todo(&todo.id)
                .await
                .unwrap()
                .unwrap()
                .needs_me_reason,
            active.needs_me_reason
        );
        active.status = TodoStatus::InProgress;
        active.needs_me_reason = None;
        state.store.save_todo(&active).await.unwrap();
        later(&state, id, 1799).await;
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
        later(&state, id, 1800).await;
        assert_eq!(
            state
                .store
                .get_todo(&todo.id)
                .await
                .unwrap()
                .unwrap()
                .needs_me_reason
                .as_deref(),
            Some(STALLED_REASON)
        );
        // A different conversation making progress must not dismiss the only
        // reminder for this still-quiet turn.
        let mut delta = SessionEvent::new(&sibling.id, 0, SessionEventKind::AssistantDelta)
            .text("sibling output");
        crate::events::record_locked(&state, &mut delta, true)
            .await
            .unwrap();
        let pending = state.store.get_todo(&todo.id).await.unwrap().unwrap();
        assert_eq!(pending.needs_me_reason.as_deref(), Some(STALLED_REASON));
        state.store.save_todo(&active).await.unwrap(); // user dismissed it
        later(&state, id, 7200).await;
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
        assert_eq!(saved(&state, id).await.status, SessionStatus::Running);
    });
    provider.block_on(async {
        through(&state, &mut rx, |e| {
            e.status.as_deref() == Some("waiting_approval")
        })
        .await;
        later(&state, id, 7200).await;
        let approval = saved(&state, id).await.pending_approval.unwrap();
        assert_eq!(
            state
                .store
                .get_todo(&todo.id)
                .await
                .unwrap()
                .unwrap()
                .needs_me_reason,
            Some(approval.title)
        );
        assert!(state.runtime_manager.is_running(id).await);
        let history = state.store.list_events(id, None).await.unwrap();
        assert_eq!(
            history
                .iter()
                .filter(|e| e.text.as_deref() == Some(STALLED_REASON))
                .count(),
            1
        );
        assert!(!history
            .iter()
            .any(|e| e.kind == SessionEventKind::UserMessage));
        tokio::time::timeout(std::time::Duration::from_secs(10), cleanup(state))
            .await
            .expect("watchdog fixture cleanup timed out while both runtimes were active");
    });
}

#[tokio::test]
async fn idle_policy_requires_native_identity_and_a_settled_session() {
    let state = fixture().await;
    let (group, _) = team(&state, "lead", Vec::new()).await;
    let mut session = launch(&state, json!({"agentId": group.lead_agent_id}))
        .await
        .unwrap();
    let policy = Watchdog::default();
    let now = session.updated_at + Duration::minutes(10);
    session.status = SessionStatus::WaitingInput;
    for runtime in [
        RuntimeKind::Codex,
        RuntimeKind::Dsh,
        RuntimeKind::Antigravity,
    ] {
        session.runtime = runtime;
        for value in [None, Some("   ".into())] {
            session.native_session_id = value;
            assert_eq!(policy.action(&session, now), None);
        }
        session.native_session_id = Some("native".into());
        assert_eq!(
            policy.action(&session, now),
            Some(WatchdogAction::Hibernate)
        );
    }
    session.turn_id = Some("still running".into());
    assert_eq!(policy.action(&session, now), None);
    session.turn_id = None;
    for status in [
        SessionStatus::Starting,
        SessionStatus::WaitingApproval,
        SessionStatus::Interrupted,
        SessionStatus::Archived,
        SessionStatus::Completed,
        SessionStatus::Failed,
    ] {
        session.status = status;
        assert_eq!(policy.action(&session, now + Duration::hours(1)), None);
    }
    cleanup(state).await;
}

#[tokio::test]
async fn tick_reads_only_live_sessions() {
    let (state, mut rx) = fixture_with_events().await;
    // Decoding this historical row would fail. Neither idle recycling nor
    // checking sibling approvals should read it.
    sqlx::query(
        "INSERT INTO entities(kind,id,data,updated_at) VALUES ('session','historic','{}','')",
    )
    .execute(state.store.pool())
    .await
    .unwrap();
    let (group, _) = team(&state, "lead", Vec::new()).await;
    let session = launch(&state, json!({"agentId": group.lead_agent_id}))
        .await
        .unwrap();
    through(&state, &mut rx, waiting).await;
    assert_eq!(
        state.runtime_manager.live_session_ids().await,
        [session.id.clone()]
    );
    later(&state, &session.id, 600).await;
    assert!(state.runtime_manager.live_session_ids().await.is_empty());
    crate::watchdog::tick(&state).await.unwrap();
    cleanup(state).await;
}

#[tokio::test]
async fn failed_native_wake_returns_the_send_error_and_keeps_the_original_id() {
    let (state, mut rx) = fixture_with_events().await;
    let (group, _) = team(&state, "lead", Vec::new()).await;
    let session = launch(&state, json!({"agentId": group.lead_agent_id}))
        .await
        .unwrap();
    through(&state, &mut rx, waiting).await;
    later(&state, &session.id, 600).await;
    let mut cold = saved(&state, &session.id).await;
    cold.runtime = RuntimeKind::Codex;
    cold.native_session_id = Some("original-native-id".into());
    state.store.save_session(&cold).await.unwrap();
    // A local filesystem error fails the wake before any real provider can start.
    tokio::fs::write(state.home.join("runtimes"), "unavailable")
        .await
        .unwrap();
    let error = dispatch(
        &state,
        "session.send",
        Some(json!({"sessionId": cold.id, "text": "retryable draft"})),
    )
    .await
    .unwrap_err();
    assert!(!error.message.is_empty());
    through(&state, &mut rx, waiting).await;
    let after = saved(&state, &cold.id).await;
    assert_eq!(after.status, SessionStatus::WaitingInput);
    assert_eq!(after.native_session_id, cold.native_session_id);
    let history = state.store.list_events(&cold.id, None).await.unwrap();
    assert!(history.iter().any(|e| e.kind == SessionEventKind::Error));
    assert!(!history
        .iter()
        .any(|e| e.kind == SessionEventKind::UserMessage));
    cleanup(state).await;
}

#[test]
fn stalled_needs_me_clears_automatically_on_fresh_progress_and_preserves_manual_reasons() {
    let provider = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let daemon = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .enable_all()
        .build()
        .unwrap();
    let (state, _rx, id, todo, initial) = provider.block_on(async {
        let (state, mut rx) = fixture_with_events().await;
        let (group, _) = team(&state, "lead", Vec::new()).await;
        let mut todo = Todo::new("Auto-clear stalled attention");
        todo.group_id = Some(group.id);
        state.store.save_todo(&todo).await.unwrap();
        let session = launch(&state, json!({"todoId": todo.id})).await.unwrap();
        let mut initial = Vec::new();
        loop {
            let delivery = rx.recv().await.unwrap();
            let working = delivery.event.kind == SessionEventKind::ToolStarted;
            initial.push(delivery);
            if working {
                break;
            }
        }
        (state, rx, session.id, todo, initial)
    });
    daemon.block_on(async {
        for mut delivery in initial {
            crate::events::apply_delivery(&state, &mut delivery)
                .await
                .unwrap();
        }
        // The watchdog issues a real stalled_turn reminder for the quiet turn.
        later(&state, &id, 1800).await;
        let history = state.store.list_events(&id, None).await.unwrap();
        assert!(has_stalled_notice(&history));
        let active_todo = state.store.get_todo(&todo.id).await.unwrap().unwrap();
        assert_eq!(active_todo.status, TodoStatus::NeedsMe);
        assert_eq!(active_todo.needs_me_reason.as_deref(), Some(STALLED_REASON));

        // 1. Starting a tool clears the issued STALLED_REASON -> InProgress.
        // The historical reminder stays for the timeline's recovery marker.
        let mut started = SessionEvent::new(&id, 0, SessionEventKind::ToolStarted);
        started.tool = Some("bash".into());
        started.status = Some("running".into());
        started.data = Some(json!({"itemId": "cmd-1"}));
        crate::events::record_locked(&state, &mut started, true)
            .await
            .unwrap();
        let updated = state.store.get_todo(&todo.id).await.unwrap().unwrap();
        assert_eq!(updated.status, TodoStatus::InProgress);
        assert_eq!(updated.needs_me_reason, None);
        let history = state.store.list_events(&id, None).await.unwrap();
        assert!(has_stalled_notice(&history));

        // 2. Fresh model output also clears STALLED_REASON -> InProgress.
        let mut stalled_again = updated;
        stalled_again.status = TodoStatus::NeedsMe;
        stalled_again.needs_me_reason = Some(STALLED_REASON.into());
        state.store.save_todo(&stalled_again).await.unwrap();
        let mut delta =
            SessionEvent::new(&id, 0, SessionEventKind::AssistantDelta).text("resumed output");
        crate::events::record_locked(&state, &mut delta, true)
            .await
            .unwrap();
        let updated = state.store.get_todo(&todo.id).await.unwrap().unwrap();
        assert_eq!(updated.status, TodoStatus::InProgress);
        assert_eq!(updated.needs_me_reason, None);

        // 3. Stopping the stalled turn also clears STALLED_REASON.
        let mut stalled_again = updated;
        stalled_again.status = TodoStatus::NeedsMe;
        stalled_again.needs_me_reason = Some(STALLED_REASON.into());
        state.store.save_todo(&stalled_again).await.unwrap();
        let mut interrupted = agenta_runtime::status_event(&id, SessionStatus::Interrupted);
        crate::events::record_locked(&state, &mut interrupted, true)
            .await
            .unwrap();
        let cleared = state.store.get_todo(&todo.id).await.unwrap().unwrap();
        assert_eq!(cleared.status, TodoStatus::InProgress);
        assert_eq!(cleared.needs_me_reason, None);

        // 4. Manual NeedsMe reasons are preserved across fresh progress and turn completion.
        let mut manual = cleared;
        manual.status = TodoStatus::NeedsMe;
        manual.needs_me_reason = Some("等用户确认".into());
        state.store.save_todo(&manual).await.unwrap();
        let mut tool_again = SessionEvent::new(&id, 0, SessionEventKind::ToolStarted);
        tool_again.tool = Some("bash".into());
        tool_again.status = Some("running".into());
        tool_again.data = Some(json!({"itemId": "cmd-2"}));
        crate::events::record_locked(&state, &mut tool_again, true)
            .await
            .unwrap();
        let mut more_delta =
            SessionEvent::new(&id, 0, SessionEventKind::AssistantDelta).text("more");
        crate::events::record_locked(&state, &mut more_delta, true)
            .await
            .unwrap();
        let mut done = SessionEvent::new(&id, 0, SessionEventKind::TurnCompleted);
        done.status = Some("end_turn".into());
        crate::events::record_locked(&state, &mut done, true)
            .await
            .unwrap();
        let preserved = state.store.get_todo(&todo.id).await.unwrap().unwrap();
        assert_eq!(preserved.status, TodoStatus::NeedsMe);
        assert_eq!(preserved.needs_me_reason.as_deref(), Some("等用户确认"));
    });
    provider.block_on(async {
        cleanup(state).await;
    });
}
