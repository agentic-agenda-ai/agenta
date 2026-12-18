use super::*;
use agenta_core::{actions, automation, routines};

async fn setup() -> (AppState, Session, Agent) {
    let state = fixture().await;
    let (group, lead) = team(&state, "Lead", vec![]).await;
    let worker = member(&state, &group, "Worker").await;
    let (_, leader) = lead_session(&state, &group, &lead).await;
    (state, leader, worker)
}

async fn fresh(state: &AppState, lead: &Session, worker: &Agent) -> String {
    assign_with(
        state,
        lead,
        &worker.id,
        "Review",
        json!({"freshSession":true}),
    )
    .await
    .unwrap()["sessionId"]
        .as_str()
        .unwrap()
        .into()
}

async fn cancel(state: &AppState, lead: &str, id: &str, reason: &str) -> Result<Value, RpcError> {
    dispatch(
        state,
        "delegation.cancel",
        Some(json!({"sessionId":lead,"assignmentId":id,"reason":reason,"takenOver":true})),
    )
    .await
}

async fn retry(state: &AppState, lead: &str, id: &str) -> Result<Value, RpcError> {
    dispatch(
        state,
        "delegation.steer",
        Some(json!({"sessionId":lead,"assignmentId":id,"message":"retry","resumeFailed":true})),
    )
    .await
}

async fn read(state: &AppState, id: &str) -> Session {
    state.store.get_session(id).await.unwrap().unwrap()
}

#[tokio::test]
async fn four_failures_taken_over_release_review_without_fabricated_receipts() {
    let (state, lead, worker) = setup().await;
    let mut ids = vec![];
    for _ in 0..4 {
        let id = fresh(&state, &lead, &worker).await;
        fail_assignment(&state, &id).await;
        ids.push(id);
    }
    assert!(submit_completion(&state, &lead)
        .await
        .unwrap_err()
        .message
        .contains("cancel_delegation"));
    for id in ids {
        let old = read(&state, &id).await;
        let result = cancel(&state, &lead.id, &id, "  capacity  ").await.unwrap();
        assert_eq!(result["assignment"]["cancelReason"], "capacity");
        assert_eq!(result["assignment"]["takenOverByLead"], true);
        let saved = read(&state, &id).await;
        assert_eq!(saved.status, SessionStatus::Failed);
        assert_eq!(saved.last_turn_outcome, old.last_turn_outcome);
        assert_eq!(saved.assignment.unwrap().notify_lead, Some(false));
        assert!(cancel(&state, &lead.id, &id, "again").await.is_err());
        assert!(accept(&state, &lead, &id).await.is_err());
    }
    let review = submit_completion(&state, &lead).await.unwrap();
    assert_eq!(review["status"], "pending");
    assert!(review["completionSnapshot"]["assignments"]
        .as_array()
        .is_none_or(Vec::is_empty));
    cleanup(state).await;
}

#[tokio::test]
async fn lead_retry_retains_fifo_and_cannot_resume_a_stop() {
    let (state, lead, worker) = setup().await;
    let id = fresh(&state, &lead, &worker).await;
    fail_assignment(&state, &id).await;
    assert_eq!(
        steer(&state, &lead, &id).await.unwrap()["steerStatus"],
        "paused"
    );
    retry(&state, &lead.id, &id).await.unwrap();
    let queue = crate::conversation_queue::list(&state, &id).await.unwrap();
    assert!(!queue.paused, "{queue:?}");
    assert_eq!(queue.sending_id.as_ref(), Some(&queue.messages[0].id));
    assert_eq!(queue.messages[1].text, "retry");
    assert_eq!(read(&state, &id).await.status, SessionStatus::Starting);
    assert!(retry(&state, &lead.id, &id).await.is_err());
    let other = fresh(&state, &lead, &worker).await;
    fail_assignment(&state, &other).await;
    let mut stopped = read(&state, &other).await;
    stopped.status = SessionStatus::Interrupted;
    state.store.save_session(&stopped).await.unwrap();
    steer(&state, &lead, &other).await.unwrap();
    assert!(retry(&state, &lead.id, &other).await.is_err());
    let queue = crate::conversation_queue::list(&state, &other)
        .await
        .unwrap();
    assert!(queue.paused && queue.messages.len() == 1);
    assert!(!state.runtime_manager.is_running(&other).await);
    cleanup(state).await;
}

#[tokio::test]
async fn full_team_replacement_rolls_back_until_successor_is_reserved() {
    let (state, lead, worker) = setup().await;
    let id = fresh(&state, &lead, &worker).await;
    fail_assignment(&state, &id).await;
    for _ in 1..6 {
        fresh(&state, &lead, &worker).await;
    }
    assert!(assign_with(&state, &lead, &worker.id, "extra", json!({}))
        .await
        .is_err());
    let replace = |title: &'static str| {
        assign_with(
            &state,
            &lead,
            &worker.id,
            title,
            json!({"replacesAssignmentId":id}),
        )
    };
    assert!(replace("").await.is_err());
    assert!(read(&state, &id).await.assignment.unwrap().is_open());
    sqlx::query("CREATE TRIGGER reject_successor BEFORE INSERT ON event_queue WHEN NEW.kind='session_turn' BEGIN SELECT RAISE(ABORT,'reservation failed'); END").execute(state.store.pool()).await.unwrap();
    assert!(replace("new").await.is_err());
    assert!(read(&state, &id).await.assignment.unwrap().is_open());
    sqlx::query("DROP TRIGGER reject_successor")
        .execute(state.store.pool())
        .await
        .unwrap();
    let next = replace("new").await.unwrap();
    let old = read(&state, &id).await.assignment.unwrap();
    assert_eq!(
        old.superseded_by_session_id.as_deref(),
        next["sessionId"].as_str()
    );
    assert_eq!(old.cancel_reason.as_deref(), Some("已改派新分工"));
    assert!(
        state
            .runtime_manager
            .is_running(next["sessionId"].as_str().unwrap())
            .await
    );
    cleanup(state).await;
}

#[tokio::test]
async fn cancelling_active_member_retires_interactions_files_and_only_its_callbacks() {
    let (state, lead, worker) = setup().await;
    let id = fresh(&state, &lead, &worker).await;
    let todo = lead.todo_id.as_ref().unwrap();
    dispatch(
        &state,
        "session.followup",
        Some(json!({"sessionId":id,"delaySeconds":120,"prompt":"check"})),
    )
    .await
    .unwrap();
    dispatch(
        &state,
        "session.askUser",
        Some(json!({"sessionId":id,"question":"Which?"})),
    )
    .await
    .unwrap();
    dispatch(&state,"session.queueAdd",Some(json!({"sessionId":id,"text":"next","attachments":[{"name":"note.txt","mimeType":"text/plain","data":"bm90ZQ=="}]}))).await.unwrap();
    let root = state.home.join("attachments").join(&id);
    assert!(root.read_dir().unwrap().next().is_some());
    let mut event = SessionEvent::new(&id, 0, SessionEventKind::QuestionRequested)
        .data(json!({"requestId":"native"}));
    state.store.append_event(&mut event).await.unwrap();
    for (key, target) in [
        ("approval:old", &id),
        ("retry:question:old", &id),
        ("delegation:old", &id),
        ("question:sibling", &lead.id),
    ] {
        automation::enqueue(
            &state.store,
            key,
            &format!("todo:{todo}"),
            "start",
            &json!({"sessionId":target}),
        )
        .await
        .unwrap();
    }
    cancel(&state, &lead.id, &id, "done").await.unwrap();
    assert_eq!(read(&state, &id).await.status, SessionStatus::Interrupted);
    assert!(!state.runtime_manager.is_running(&id).await);
    assert!(state.runtime_manager.is_running(&lead.id).await);
    assert!(actions::pending_for_todo(&state.store, todo)
        .await
        .unwrap()
        .is_empty());
    assert!(routines::pending_followups(&state.store, todo)
        .await
        .unwrap()
        .is_empty());
    assert!(state
        .store
        .conversation_queue::<Value>(&id)
        .await
        .unwrap()
        .is_none());
    assert!(root.read_dir().unwrap().next().is_none());
    assert!(state
        .store
        .list_events(&id, None)
        .await
        .unwrap()
        .into_iter()
        .any(|e| e.kind == SessionEventKind::QuestionResolved
            && e.data.unwrap()["interaction"]["outcome"] == "expired"));
    let remaining: Vec<String> =
        sqlx::query_scalar("SELECT key FROM event_queue WHERE state='ready' AND kind='start'")
            .fetch_all(state.store.pool())
            .await
            .unwrap();
    assert_eq!(remaining, vec!["question:sibling"]);
    assert!(dispatch(
        &state,
        "session.getTodoContext",
        Some(json!({"sessionId":id}))
    )
    .await
    .is_err());
    cleanup(state).await;
}

#[tokio::test]
async fn cancelled_failure_reusable_with_audited_history() {
    let (state, lead, worker) = setup().await;
    let id = fresh(&state, &lead, &worker).await;
    fail_assignment(&state, &id).await;
    cancel(&state, &lead.id, &id, "reason").await.unwrap();
    let next = assign_with(
        &state,
        &lead,
        &worker.id,
        "new",
        json!({"targetSessionId":id}),
    )
    .await
    .unwrap();
    assert_eq!(next["sessionId"], id);
    let saved = read(&state, &id).await;
    assert_eq!(
        saved.assignment_history[0].cancel_reason.as_deref(),
        Some("reason")
    );
    assert!(saved.assignment.unwrap().is_open());
    assert_eq!(saved.status, SessionStatus::Starting);
    cleanup(state).await;
}

#[tokio::test]
async fn cancellation_requires_lead_local_assignment_and_bounded_reason() {
    let (state, lead, worker) = setup().await;
    let id = fresh(&state, &lead, &worker).await;
    assert!(cancel(&state, &id, &id, "cancel")
        .await
        .unwrap_err()
        .message
        .contains("组长"));
    for bad in ["  ", &"字".repeat(501)] {
        assert!(cancel(&state, &lead.id, &id, bad).await.is_err());
    }
    assert!(cancel(&state, &lead.id, &lead.id, "not a member")
        .await
        .is_err());
    assert!(read(&state, &id).await.assignment.unwrap().is_open());
    cleanup(state).await;
}

#[tokio::test]
async fn cancellation_expires_native_approval_once_and_drops_last_lead_wake() {
    let (state, lead, worker) = setup().await;
    let id = fresh(&state, &lead, &worker).await;
    let mut member = read(&state, &id).await;
    member.status = SessionStatus::WaitingApproval;
    member.pending_approval = Some(Box::new(agenta_protocol::ApprovalRequest {
        id: "a1".into(),
        session_id: id.clone(),
        kind: agenta_protocol::ApprovalKind::Command,
        title: "Run".into(),
        detail: String::new(),
        command: None,
        cwd: None,
        options: vec![],
        elicitation: None,
        created_at: chrono::Utc::now(),
    }));
    state.store.save_session(&member).await.unwrap();
    automation::enqueue(
        &state.store,
        &format!("delegation:{id}:1"),
        &format!("todo:{}", lead.todo_id.as_ref().unwrap()),
        "start",
        &json!({"sessionId":lead.id}),
    )
    .await
    .unwrap();
    dispatch(
        &state,
        "delegation.cancel",
        Some(json!({"sessionId":lead.id,"assignmentId":id,"reason":"skip"})),
    )
    .await
    .unwrap();
    let saved = read(&state, &id).await;
    assert!(saved.pending_approval.is_none());
    assert_eq!(saved.assignment.unwrap().taken_over_by_lead, Some(false));
    let events = state.store.list_events(&id, None).await.unwrap();
    assert_eq!(
        events
            .iter()
            .filter(|e| e.kind == SessionEventKind::ApprovalResolved
                && e.data.as_ref().unwrap()["approvalId"] == "a1")
            .count(),
        1
    );
    let wakes: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM event_queue WHERE state='ready' AND key GLOB 'delegation:*'",
    )
    .fetch_one(state.store.pool())
    .await
    .unwrap();
    assert_eq!(wakes, 0);
    cleanup(state).await;
}

#[tokio::test]
async fn lead_retry_respects_manual_pause_and_pending_question() {
    let (state, lead, worker) = setup().await;
    let id = fresh(&state, &lead, &worker).await;
    fail_assignment(&state, &id).await;
    steer(&state, &lead, &id).await.unwrap();
    crate::conversation_queue::pause(&state, &id).await.unwrap();
    assert!(retry(&state, &lead.id, &id).await.is_err());
    let other = fresh(&state, &lead, &worker).await;
    dispatch(
        &state,
        "session.askUser",
        Some(json!({"sessionId":other,"question":"Which?"})),
    )
    .await
    .unwrap();
    fail_assignment(&state, &other).await;
    assert!(retry(&state, &lead.id, &other).await.is_err());
    assert!(!state.runtime_manager.is_running(&other).await);
    cleanup(state).await;
}
