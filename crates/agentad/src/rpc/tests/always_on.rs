use super::*;
use crate::scheduler;
use agenta_core::{automation, routines};
use agenta_protocol::Routine;
use std::future::Future;

async fn start_todo(state: &AppState) -> Todo {
    let (group, _) = team(state, "Always-On test", Vec::new()).await;
    let mut todo = Todo::new("Verify background delivery");
    todo.group_id = Some(group.id);
    state.store.save_todo(&todo).await.unwrap();
    todo
}

async fn idle_session(
    state: &AppState,
    updates: &mut broadcast::Receiver<ServerEvent>,
    todo: &Todo,
    prompt: &str,
) -> Session {
    let session = launch(state, json!({"todoId": todo.id, "initialPrompt": prompt}))
        .await
        .unwrap();
    wait_for_input(updates, &session.id).await
}

async fn queue_timer(state: &AppState, session: &Session, prompt: &str) -> (Routine, String) {
    let routine: Routine = serde_json::from_value(
        dispatch(
            state,
            "session.followup",
            Some(json!({"sessionId": session.id, "delaySeconds": 60, "prompt": prompt})),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    let due = routine.next_run_at.unwrap();
    routines::tick(&state.store, due).await.unwrap();
    let key = format!("routine:{}:{}", routine.id, due.timestamp_millis());
    (routine, key)
}

async fn request_approval(state: &AppState, session: &Session, title: &str) -> String {
    let action = dispatch(
        state,
        "approval.request",
        Some(json!({
            "sessionId": session.id, "title": title, "detail": "Test action",
            "action": {"kind": "todoComplete"},
        })),
    )
    .await
    .unwrap();
    action["id"].as_str().unwrap().to_owned()
}

async fn resolve_approval(state: &AppState, id: &str, decision: &str) -> String {
    dispatch(
        state,
        "approval.resolve",
        Some(json!({"id": id, "decision": decision})),
    )
    .await
    .unwrap();
    format!("approval:{id}")
}

async fn delivery(state: &AppState, key: &str) -> (String, Option<String>, Option<String>) {
    sqlx::query_as("SELECT state, session_id, error FROM event_queue WHERE key=?")
        .bind(key)
        .fetch_one(state.store.pool())
        .await
        .unwrap()
}

async fn wait_for_callback(
    updates: &mut broadcast::Receiver<ServerEvent>,
    session: &Session,
    text: &str,
) {
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            if let ServerEvent::SessionEvent { event } = updates.recv().await.unwrap() {
                if event.session_id == session.id
                    && event.kind == SessionEventKind::UserMessage
                    && event
                        .text
                        .as_deref()
                        .is_some_and(|body| body.contains(text))
                {
                    break;
                }
            }
        }
    })
    .await
    .unwrap();
    wait_for_input(updates, &session.id).await;
}

async fn saved_todo(state: &AppState, todo: &Todo) -> Todo {
    state.store.get_todo(&todo.id).await.unwrap().unwrap()
}

async fn restart_during_turn(state: &AppState, mut session: Session) {
    state.runtime_manager.stop_all().await;
    session.status = SessionStatus::Running;
    state.store.save_session(&session).await.unwrap();
    assert_eq!(
        service::recover_active_sessions(&state.store)
            .await
            .unwrap(),
        1
    );
}

async fn received(state: &AppState, session: &Session, text: &str) -> bool {
    state
        .store
        .list_events(&session.id, None)
        .await
        .unwrap()
        .iter()
        .any(|event| {
            event.kind == SessionEventKind::UserMessage
                && event
                    .text
                    .as_deref()
                    .is_some_and(|body| body.contains(text))
        })
}

#[tokio::test]
async fn agent_timer_targets_its_origin_and_explains_an_unavailable_legacy_origin() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut updates = state.broadcast_tx.subscribe();
    let todo = start_todo(&state).await;
    let origin = idle_session(&state, &mut updates, &todo, "Origin").await;
    let sibling = idle_session(&state, &mut updates, &todo, "Newer session").await;
    let sessions = state.store.sessions_for_todo(&todo.id).await.unwrap();
    assert_eq!(sessions[0].id, sibling.id);

    let (_, key) = queue_timer(&state, &origin, "Timer goes to the origin").await;
    assert!(scheduler::deliver_next_for_test(&state).await.unwrap());
    let landed = delivery(&state, &key).await;
    assert_eq!(landed, ("done".into(), Some(origin.id.clone()), None));
    wait_for_callback(&mut updates, &origin, "Timer goes to the origin").await;
    assert!(received(&state, &origin, "Timer goes to the origin").await);
    assert!(!received(&state, &sibling, "Timer goes to the origin").await);

    let (routine, key) = queue_timer(&state, &origin, "Queued by the old daemon").await;
    sqlx::query("UPDATE event_queue SET payload=json_remove(payload,'$.sessionId') WHERE key=?")
        .bind(&key)
        .execute(state.store.pool())
        .await
        .unwrap();
    dispatch(
        &state,
        "session.archive",
        Some(json!({"sessionId": origin.id})),
    )
    .await
    .unwrap();
    assert!(scheduler::deliver_next_for_test(&state).await.unwrap());
    let (status, dispatched_to, error) = delivery(&state, &key).await;
    assert_eq!(status, "failed");
    assert!(dispatched_to.is_none());
    let error = error.unwrap();
    assert!(error.contains("原会话已不可用，定时跟进未送达"));
    let saved = routines::find(&state.store, &routine.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(saved.last_error.as_deref(), Some(error.as_str()));
    assert_eq!(
        state.store.sessions_for_todo(&todo.id).await.unwrap().len(),
        2
    );

    consumer.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn closed_todo_skips_legacy_completion_receipts_and_delivers_external_results() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut updates = state.broadcast_tx.subscribe();
    let todo = start_todo(&state).await;
    let origin = idle_session(&state, &mut updates, &todo, "Origin").await;
    let (_, timer) = queue_timer(&state, &origin, "Skip the timer after closing").await;
    // Exercise the persisted PR callback shape without polling GitHub.
    let pr = format!("pr:{}:example/agenta#42:1", todo.id);
    automation::enqueue(
        &state.store,
        &pr,
        &format!("todo:{}", todo.id),
        "start",
        &json!({
            "todoId": todo.id, "followup": true, "sessionId": origin.id,
            "prompt": "Skip the PR update after closing",
        }),
    )
    .await
    .unwrap();
    let comment = dispatch(
        &state,
        "approval.request",
        Some(json!({
            "sessionId": origin.id, "title": "Post the result", "detail": "Test action",
            "action": {"kind": "githubComment", "url": "https://github.com/example/agenta/pull/42", "body": "Complete"},
        })),
    )
    .await
    .unwrap();
    let comment_id = comment["id"].as_str().unwrap();
    let comment_outcome = resolve_approval(&state, comment_id, "approve").await;
    let approval = request_approval(&state, &origin, "Complete this Todo").await;
    let approval = resolve_approval(&state, &approval, "approve").await;
    assert_eq!(saved_todo(&state, &todo).await.status, TodoStatus::Done);

    let target = format!("todo:{}", todo.id);
    let legacy_payload = json!({
        "todoId": todo.id, "followup": true, "sessionId": origin.id,
        "prompt": "Legacy completion receipt",
    });
    automation::enqueue(&state.store, &approval, &target, "start", &legacy_payload)
        .await
        .unwrap();
    sqlx::query("UPDATE event_queue SET state='failed' WHERE key=?")
        .bind(&approval)
        .execute(state.store.pool())
        .await
        .unwrap();
    assert_eq!(run(&background(&state, &todo).await, &approval)["canRetry"], false);
    assert!(retry_run(&state, &todo, &approval).await.is_err());

    // Simulate a completion callback already retried by an older daemon.
    let legacy_retry = format!("retry:{approval}");
    automation::enqueue(&state.store, &legacy_retry, &target, "start", &legacy_payload)
        .await
        .unwrap();
    let comment = agenta_core::actions::get(&state.store, comment_id)
        .await
        .unwrap()
        .unwrap();
    let result = "已在 example/agenta#42 留言";
    crate::agent_tools::settle_action(&state, comment, result, false)
        .await
        .unwrap();
    restart_during_turn(&state, origin.clone()).await;

    for key in [timer, pr, legacy_retry] {
        assert!(scheduler::deliver_next_for_test(&state).await.unwrap());
        assert_eq!(delivery(&state, &key).await, ("done".into(), None, None));
    }
    assert!(scheduler::deliver_next_for_test(&state).await.unwrap());
    assert_eq!(
        delivery(&state, &comment_outcome).await,
        ("done".into(), Some(origin.id.clone()), None)
    );
    wait_for_callback(&mut updates, &origin, result).await;
    assert!(!scheduler::deliver_next_for_test(&state).await.unwrap());
    assert!(!received(&state, &origin, "Legacy completion receipt").await);
    assert!(!received(&state, &origin, "Skip the timer after closing").await);
    assert!(!received(&state, &origin, "Skip the PR update after closing").await);
    assert_eq!(saved_todo(&state, &todo).await.status, TodoStatus::Done);

    consumer.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn manual_attention_survives_restart_and_a_legacy_hold_reports_failure() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut updates = state.broadcast_tx.subscribe();
    let todo = start_todo(&state).await;
    let session = idle_session(&state, &mut updates, &todo, "Origin").await;
    let approval = request_approval(&state, &session, "Review needed").await;
    let approval = resolve_approval(&state, &approval, "reject").await;
    dispatch(
        &state,
        "todo.update",
        Some(json!({"id": todo.id, "status": "needs_me", "needsMeReason": "Manual hold"})),
    )
    .await
    .unwrap();
    assert!(scheduler::deliver_next_for_test(&state).await.unwrap());
    assert_eq!(
        delivery(&state, &approval).await,
        ("ready".into(), None, None)
    );
    assert_eq!(
        saved_todo(&state, &todo).await.needs_me_reason.as_deref(),
        Some("Manual hold")
    );

    restart_during_turn(&state, session).await;
    assert_eq!(
        saved_todo(&state, &todo).await.needs_me_reason.as_deref(),
        Some("Manual hold")
    );
    dispatch(
        &state,
        "todo.update",
        Some(json!({
            "id": todo.id, "status": "needs_me", "needsMeReason": "agentad 重启，会话已中断，需要继续",
        })),
    )
    .await
    .unwrap();
    sqlx::query("UPDATE event_queue SET available_at=0 WHERE key=?")
        .bind(&approval)
        .execute(state.store.pool())
        .await
        .unwrap();
    assert!(scheduler::deliver_next_for_test(&state).await.unwrap());
    let (status, dispatched_to, error) = delivery(&state, &approval).await;
    assert_eq!(status, "failed");
    assert!(dispatched_to.is_none());
    assert!(error.unwrap().contains("审批结果未送达"));

    consumer.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn review_requested_before_interruption_can_return_feedback_after_restart() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut updates = state.broadcast_tx.subscribe();
    let todo = start_todo(&state).await;
    let session = idle_session(&state, &mut updates, &todo, "Origin").await;
    let review_id = request_approval(&state, &session, "Review my result").await;
    restart_during_turn(&state, session.clone()).await;
    assert_eq!(
        saved_todo(&state, &todo).await.needs_me_reason.as_deref(),
        Some("等待批准：Review my result")
    );

    dispatch(
        &state,
        "approval.resolve",
        Some(json!({
            "id": review_id, "decision": "reject", "feedback": "Explain the coverage",
        })),
    )
    .await
    .unwrap();
    assert_eq!(saved_todo(&state, &todo).await.status, TodoStatus::InProgress);
    assert!(scheduler::deliver_next_for_test(&state).await.unwrap());
    wait_for_callback(&mut updates, &session, "Explain the coverage").await;

    consumer.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn approval_only_bypasses_a_proven_dispatch_hold_without_other_approvals() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut updates = state.broadcast_tx.subscribe();
    let todo = start_todo(&state).await;
    let origin = idle_session(&state, &mut updates, &todo, "Origin").await;
    let sibling = idle_session(&state, &mut updates, &todo, "Sibling").await;
    let (_, timer) = queue_timer(&state, &origin, "Interrupted handoff").await;
    let first = request_approval(&state, &origin, "First approval").await;
    let first = resolve_approval(&state, &first, "reject").await;
    let now = Utc::now();
    let handoff = automation::claim(&state.store, now).await.unwrap().unwrap();
    assert_eq!(handoff.key, timer);
    automation::reserve_dispatch(&state.store, &handoff, &origin.id, now)
        .await
        .unwrap();
    state.runtime_manager.stop_all().await;
    scheduler::recover(&state).await.unwrap();
    let held = saved_todo(&state, &todo).await;
    assert_eq!(held.status, TodoStatus::NeedsMe);

    let other = request_approval(&state, &sibling, "Sibling approval").await;
    assert!(scheduler::deliver_next_for_test(&state).await.unwrap());
    assert_eq!(delivery(&state, &first).await, ("ready".into(), None, None));
    let other = resolve_approval(&state, &other, "reject").await;
    sqlx::query("UPDATE event_queue SET available_at=0 WHERE key=?")
        .bind(&first)
        .execute(state.store.pool())
        .await
        .unwrap();

    assert!(scheduler::deliver_next_for_test(&state).await.unwrap());
    assert_eq!(
        delivery(&state, &first).await,
        ("done".into(), Some(origin.id.clone()), None)
    );
    wait_for_callback(&mut updates, &origin, "First approval").await;
    assert!(received(&state, &origin, "First approval").await);
    assert!(scheduler::deliver_next_for_test(&state).await.unwrap());
    let (status, dispatched_to, error) = delivery(&state, &other).await;
    assert_eq!(status, "failed");
    assert!(dispatched_to.is_none());
    assert!(error.unwrap().contains("审批结果未送达"));
    assert_eq!(
        saved_todo(&state, &todo).await.needs_me_reason,
        held.needs_me_reason
    );

    consumer.abort();
    cleanup(state).await;
}

// Box the dispatcher so several RPC calls can share a small test task stack.
fn delivery_rpc<'a>(
    state: &'a AppState,
    method: &'a str,
    params: Option<Value>,
) -> std::pin::Pin<Box<impl Future<Output = Result<Value, RpcError>> + 'a>> {
    Box::pin(dispatch(state, method, params))
}

#[tokio::test]
async fn changed_completion_criteria_require_a_new_submission() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut updates = state.broadcast_tx.subscribe();
    let todo = start_todo(&state).await;
    let edit_criteria = |criteria: &str| {
        delivery_rpc(
            &state,
            "todo.update",
            Some(json!({"id": todo.id, "doneWhen": criteria})),
        )
    };
    edit_criteria("Run unit tests").await.unwrap();
    let session = idle_session(&state, &mut updates, &todo, "Implement").await;
    let first = request_approval(&state, &session, "First delivery").await;
    edit_criteria("Run unit and integration tests")
        .await
        .unwrap();

    let decide = |id: &str, decision: &str| {
        delivery_rpc(
            &state,
            "approval.resolve",
            Some(json!({"id": id, "decision": decision})),
        )
    };
    let stale = decide(&first, "approve")
        .await
        .expect_err("old criteria were silently approved");
    assert!(stale.message.contains("完成标准"));
    assert_eq!(saved_todo(&state, &todo).await.status, TodoStatus::NeedsMe);
    edit_criteria("Run unit tests").await.unwrap();
    assert!(
        decide(&first, "approve").await.is_err(),
        "restoring the wording does not restore the submission version"
    );
    let rejected = decide(&first, "reject").await.unwrap();
    assert_eq!(rejected["completionSnapshot"]["doneWhen"], "Run unit tests");
    assert_eq!(rejected["sessionId"], session.id);
    edit_criteria("Run unit and integration tests")
        .await
        .unwrap();
    let second = request_approval(&state, &session, "Second delivery").await;
    let accepted = decide(&second, "approve").await.unwrap();
    assert_eq!(
        accepted["completionSnapshot"]["doneWhen"],
        "Run unit and integration tests"
    );
    assert_eq!(saved_todo(&state, &todo).await.status, TodoStatus::Done);

    let reopened = Store::open(&state.home.join("agenta.db")).await.unwrap();
    let history = agenta_core::actions::list(&reopened).await.unwrap();
    assert_eq!(history.len(), 2);
    let previous = history.iter().find(|action| action.id == first).unwrap();
    assert_eq!(
        previous.completion_snapshot.as_ref().unwrap().done_when,
        "Run unit tests"
    );
    assert_ne!(
        rejected["completionSnapshot"]["doneWhenRevision"],
        accepted["completionSnapshot"]["doneWhenRevision"]
    );

    consumer.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn session_progress_is_durable_idempotent_and_preserves_the_review_hold() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut updates = state.broadcast_tx.subscribe();
    let todo = start_todo(&state).await;
    let session = idle_session(&state, &mut updates, &todo, "Implement").await;
    let review = request_approval(&state, &session, "Review delivery").await;
    let held = saved_todo(&state, &todo).await;
    let report = |percent: i32, summary: &str| {
        delivery_rpc(
            &state,
            "session.reportProgress",
            Some(json!({
                "sessionId": session.id, "percent": percent, "summary": summary,
            })),
        )
    };
    assert!(report(101, "Invalid").await.is_err());
    let first = report(65, "  Tests pass  ").await.unwrap();
    let duplicate = report(65, "Tests pass").await.unwrap();
    assert_eq!(first["progressReport"], duplicate["progressReport"]);
    let latest = report(80, "Integration tests pass").await.unwrap();
    assert_eq!(latest["progressReport"]["percent"], 80);
    assert_eq!(latest["progressReport"]["sessionId"], session.id);
    assert_eq!(latest["progressReport"]["agentId"], session.agent_id);

    let reopened = Store::open(&state.home.join("agenta.db")).await.unwrap();
    let saved = reopened.get_todo(&todo.id).await.unwrap().unwrap();
    assert_eq!(saved.status, TodoStatus::NeedsMe);
    assert_eq!(saved.needs_me_reason, held.needs_me_reason);
    assert_eq!(
        saved.progress_report.unwrap().summary,
        "Integration tests pass"
    );
    drop(reopened);

    resolve_approval(&state, &review, "approve").await;
    assert!(report(100, "Late report").await.is_err());
    assert_eq!(saved_todo(&state, &todo).await.status, TodoStatus::Done);
    consumer.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn legacy_review_remains_readable_and_returnable() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut updates = state.broadcast_tx.subscribe();
    let todo = start_todo(&state).await;
    let session = idle_session(&state, &mut updates, &todo, "Implement").await;
    let review = request_approval(&state, &session, "Legacy delivery").await;
    sqlx::query("UPDATE pending_actions SET completion_snapshot=NULL WHERE id=?")
        .bind(&review)
        .execute(state.store.pool())
        .await
        .unwrap();
    let action = agenta_core::actions::get(&state.store, &review)
        .await
        .unwrap()
        .unwrap();
    assert!(action.completion_snapshot.is_none());
    let denied = delivery_rpc(
        &state,
        "approval.resolve",
        Some(json!({"id": review, "decision": "approve"})),
    )
    .await
    .unwrap_err();
    assert!(denied.message.contains("未保存完成标准"));
    resolve_approval(&state, &review, "reject").await;
    let replacement = request_approval(&state, &session, "New delivery").await;
    resolve_approval(&state, &replacement, "approve").await;
    assert_eq!(saved_todo(&state, &todo).await.status, TodoStatus::Done);

    consumer.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn prerequisites_hold_background_followups_and_new_turns_until_completed() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut updates = state.broadcast_tx.subscribe();
    let todo = start_todo(&state).await;
    let session = idle_session(&state, &mut updates, &todo, "Origin").await;
    let (_, key) = queue_timer(&state, &session, "Follow up after prerequisite").await;

    let prerequisite = Todo::new("Prepare inputs");
    state.store.save_todo(&prerequisite).await.unwrap();
    dispatch(
        &state,
        "todo.update",
        Some(json!({"id": todo.id, "prerequisiteIds": [prerequisite.id]})),
    )
    .await
    .unwrap();

    let error = dispatch(
        &state,
        "session.send",
        Some(json!({"sessionId": session.id, "text": "Start a new turn"})),
    )
    .await
    .unwrap_err();
    assert!(error.message.contains("Prepare inputs"));
    assert!(scheduler::deliver_next_for_test(&state).await.unwrap());
    assert_eq!(delivery(&state, &key).await, ("ready".into(), None, None));
    assert!(!received(&state, &session, "Follow up after prerequisite").await);

    dispatch(
        &state,
        "todo.complete",
        Some(json!({"id": prerequisite.id, "done": true})),
    )
    .await
    .unwrap();
    sqlx::query("UPDATE event_queue SET available_at=0 WHERE key=?")
        .bind(&key)
        .execute(state.store.pool())
        .await
        .unwrap();
    assert!(scheduler::deliver_next_for_test(&state).await.unwrap());
    wait_for_callback(&mut updates, &session, "Follow up after prerequisite").await;
    assert_eq!(delivery(&state, &key).await, ("done".into(), Some(session.id.clone()), None));

    consumer.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn paused_todo_does_not_dispatch_an_existing_automatic_followup() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut updates = state.broadcast_tx.subscribe();
    let todo = start_todo(&state).await;
    let session = idle_session(&state, &mut updates, &todo, "Origin").await;
    let (_, followup) = queue_timer(&state, &session, "Pause regression").await;
    state
        .store
        .kv_set(&format!("background.paused:todo:{}", todo.id), "true")
        .await
        .unwrap();

    assert!(
        !scheduler::deliver_next_for_test(&state).await.unwrap(),
        "paused Todo dispatched its queued follow-up"
    );
    assert_eq!(delivery(&state, &followup).await.0, "ready");

    consumer.abort();
    cleanup(state).await;
}

async fn background(state: &AppState, todo: &Todo) -> Value {
    Box::pin(dispatch(
        state,
        "background.inspect",
        Some(json!({"todoId": todo.id})),
    ))
    .await
    .unwrap()
}

async fn pause(state: &AppState, todo: &Todo, paused: bool) -> Result<Value, RpcError> {
    Box::pin(dispatch(
        state,
        "background.setPaused",
        Some(json!({"todoId": todo.id, "paused": paused})),
    ))
    .await
}

async fn retry_run(state: &AppState, todo: &Todo, key: &str) -> Result<Value, RpcError> {
    Box::pin(dispatch(
        state,
        "background.retry",
        Some(json!({"todoId": todo.id, "key": key})),
    ))
    .await
}

fn run<'a>(history: &'a Value, key: &str) -> &'a Value {
    history["runs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|run| run["key"] == key)
        .unwrap()
}

async fn reopen_background(
    state: &mut AppState,
    consumer: tokio::task::JoinHandle<()>,
) -> tokio::task::JoinHandle<()> {
    consumer.abort();
    let _ = consumer.await;
    state.runtime_manager.stop_all().await;
    state.store.pool().close().await;
    state.store = Store::open(&state.home.join("agenta.db")).await.unwrap();
    let (sender, events) = mpsc::unbounded_channel();
    state.runtime_manager = RuntimeManager::new(sender, state.home.join("runtimes/codex"));
    service::recover_active_sessions(&state.store)
        .await
        .unwrap();
    scheduler::recover(state).await.unwrap();
    tokio::spawn(crate::events::consume(state.clone(), events))
}

#[tokio::test]
async fn todo_pause_serializes_with_dispatch_and_survives_reopening() {
    let (mut state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut updates = state.broadcast_tx.subscribe();
    let todo = start_todo(&state).await;
    let origin = idle_session(&state, &mut updates, &todo, "Origin").await;
    let (_, followup) = queue_timer(&state, &origin, "Queued before pause").await;

    // Put the pause RPC ahead of the scheduler in the existing lock's FIFO.
    let lock = state.session_updates.lock().await;
    let (paused, dispatched, ()) = tokio::join!(
        biased;
        pause(&state, &todo, true),
        Box::pin(scheduler::deliver_next_for_test(&state)),
        async { drop(lock) },
    );
    assert_eq!(paused.unwrap()["paused"], true);
    assert!(!dispatched.unwrap());

    let consumer = reopen_background(&mut state, consumer).await;
    assert_eq!(background(&state, &todo).await["paused"], true);
    let (_, later) = queue_timer(&state, &origin, "Queued after restart").await;
    let other = start_todo(&state).await;
    let other_session = idle_session(&state, &mut updates, &other, "Other Todo").await;
    let (_, other_key) = queue_timer(&state, &other_session, "Independent queued follow-up").await;
    assert!(scheduler::deliver_next_for_test(&state).await.unwrap());
    wait_for_callback(&mut updates, &other_session, "Independent queued follow-up").await;
    assert_eq!(delivery(&state, &other_key).await.0, "done");
    assert!(!scheduler::deliver_next_for_test(&state).await.unwrap());
    let history = background(&state, &todo).await;
    for key in [&followup, &later] {
        let entry = run(&history, key);
        assert_eq!(entry["status"], "queued");
        assert_eq!(entry["source"], "agent_followup");
        assert_eq!(entry["sessionId"], origin.id);
        assert!(entry["queuedAt"].is_string());
        assert_eq!(entry["reason"], "后台已暂停，继续后处理");
    }
    Box::pin(dispatch(
        &state,
        "session.send",
        Some(json!({"sessionId": origin.id, "text": "Manual while paused"})),
    ))
    .await
    .unwrap();
    wait_for_callback(&mut updates, &origin, "Manual while paused").await;
    assert_eq!(pause(&state, &todo, false).await.unwrap()["paused"], false);
    for (key, prompt) in [
        (&followup, "Queued before pause"),
        (&later, "Queued after restart"),
    ] {
        assert!(scheduler::deliver_next_for_test(&state).await.unwrap());
        wait_for_callback(&mut updates, &origin, prompt).await;
        let history = background(&state, &todo).await;
        let entry = run(&history, key);
        assert_eq!(entry["status"], "delivered");
        assert_eq!(entry["sessionId"], origin.id);
        assert!(entry["dispatchedAt"].is_string());
        assert!(entry["finishedAt"].is_string());
        assert_eq!(entry["canRetry"], false);
    }

    consumer.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn retry_requeues_only_the_confirmed_failure_once_and_never_replays_a_handoff() {
    let (mut state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut updates = state.broadcast_tx.subscribe();
    let todo = start_todo(&state).await;
    let mut origin = idle_session(&state, &mut updates, &todo, "Origin").await;
    let (_, failed) = queue_timer(&state, &origin, "Retry exactly once").await;
    let (_, uncertain) = queue_timer(&state, &origin, "Do not replay this").await;

    // The scheduler rejects delivery before reserving a handoff when the
    // addressed conversation is interrupted.
    origin.status = SessionStatus::Interrupted;
    state.store.save_session(&origin).await.unwrap();
    assert!(scheduler::deliver_next_for_test(&state).await.unwrap());
    let history = background(&state, &todo).await;
    let entry = run(&history, &failed);
    assert_eq!(entry["status"], "failed");
    assert_eq!(entry["canRetry"], true);
    assert_eq!(entry["sessionId"], origin.id);
    assert!(entry["dispatchedAt"].is_null());
    assert!(entry["reason"].as_str().unwrap().contains("原会话已中断"));

    let other = start_todo(&state).await;
    assert!(retry_run(&state, &other, &failed).await.is_err());

    // Reserve a different event and simulate a crash in the handoff window.
    let handoff = automation::claim(&state.store, Utc::now())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(handoff.key, uncertain);
    automation::reserve_dispatch(&state.store, &handoff, &origin.id, Utc::now())
        .await
        .unwrap();
    assert_eq!(
        run(&background(&state, &todo).await, &uncertain)["status"],
        "unconfirmed"
    );
    assert!(retry_run(&state, &todo, &uncertain).await.is_err());

    let consumer = reopen_background(&mut state, consumer).await;
    let history = background(&state, &todo).await;
    let entry = run(&history, &uncertain);
    assert_eq!(entry["status"], "unconfirmed");
    assert_eq!(entry["sessionId"], origin.id);
    assert_eq!(entry["canRetry"], false);
    assert!(retry_run(&state, &todo, &uncertain).await.is_err());

    let (first, second) = tokio::join!(
        retry_run(&state, &todo, &failed),
        retry_run(&state, &todo, &failed)
    );
    assert_ne!(first.is_ok(), second.is_ok());
    assert_eq!(
        saved_todo(&state, &todo).await.status,
        TodoStatus::InProgress
    );
    let retry = format!("retry:{failed}");
    let history = background(&state, &todo).await;
    assert_eq!(history["runs"].as_array().unwrap().len(), 3);
    assert_eq!(run(&history, &failed)["canRetry"], false);
    let attempt = run(&history, &retry);
    assert_eq!(attempt["retryOf"], failed);
    assert_eq!(attempt["status"], "queued");
    assert_eq!(attempt["sessionId"], origin.id);

    let consumer = reopen_background(&mut state, consumer).await;
    assert!(retry_run(&state, &todo, &failed).await.is_err());
    assert!(retry_run(&state, &todo, &uncertain).await.is_err());
    Box::pin(dispatch(
        &state,
        "session.send",
        Some(json!({"sessionId": origin.id, "text": "Manually restore origin"})),
    ))
    .await
    .unwrap();
    wait_for_callback(&mut updates, &origin, "Manually restore origin").await;

    assert!(scheduler::deliver_next_for_test(&state).await.unwrap());
    wait_for_callback(&mut updates, &origin, "Retry exactly once").await;
    assert!(!scheduler::deliver_next_for_test(&state).await.unwrap());
    let history = background(&state, &todo).await;
    assert_eq!(run(&history, &retry)["status"], "delivered");
    assert_eq!(history["runs"].as_array().unwrap().len(), 3);
    let timeline = state.store.list_events(&origin.id, None).await.unwrap();
    assert_eq!(
        timeline
            .iter()
            .filter(|event| {
                event.kind == SessionEventKind::UserMessage
                    && event.text.as_deref() == Some("Retry exactly once")
            })
            .count(),
        1
    );
    assert!(!received(&state, &origin, "Do not replay this").await);

    consumer.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn deferred_timer_keeps_its_place_while_answer_waits_for_resume_and_dependencies() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut updates = state.broadcast_tx.subscribe();
    let todo = start_todo(&state).await;
    let origin = idle_session(&state, &mut updates, &todo, "Origin").await;
    let (_, timer) = queue_timer(&state, &origin, "Later timer").await;
    let question = dispatch(&state, "session.askUser", Some(json!({"sessionId":origin.id, "question":"Which input?"}))).await.unwrap();
    assert!(scheduler::deliver_next_for_test(&state).await.unwrap());
    pause(&state, &todo, true).await.unwrap();
    let prerequisite = Todo::new("Inputs");
    state.store.save_todo(&prerequisite).await.unwrap();
    dispatch(&state, "todo.update", Some(json!({"id":todo.id,"prerequisiteIds":[prerequisite.id]}))).await.unwrap();
    dispatch(&state, "approval.resolve", Some(json!({"id":question["id"], "decision":"answer","feedback":"Use input B"}))).await.unwrap();
    let key = format!("question:{}", question["id"].as_str().unwrap());
    assert!(!scheduler::deliver_next_for_test(&state).await.unwrap());
    pause(&state, &todo, false).await.unwrap();
    assert!(scheduler::deliver_next_for_test(&state).await.unwrap());
    let history = background(&state, &todo).await;
    assert_eq!(run(&history,&key)["source"], "question");
    assert!(run(&history,&key)["reason"].as_str().unwrap().contains("Inputs"));
    dispatch(&state, "todo.complete", Some(json!({"id":prerequisite.id,"done":true}))).await.unwrap();
    sqlx::query("UPDATE event_queue SET available_at=0 WHERE key=?").bind(&key).execute(state.store.pool()).await.unwrap();
    assert!(scheduler::deliver_next_for_test(&state).await.unwrap());
    wait_for_callback(&mut updates, &origin, "Use input B").await;
    assert_eq!(delivery(&state,&key).await.0, "done");
    assert_eq!(delivery(&state,&timer).await.0, "ready");
    consumer.abort();
    cleanup(state).await;
}
