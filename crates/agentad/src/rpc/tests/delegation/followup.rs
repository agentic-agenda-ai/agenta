use super::*;
use crate::scheduler::deliver_next_for_test;
use agenta_core::automation;
use agenta_protocol::{BackgroundRunStatus, BackgroundTrigger};

async fn delegate_titled(
    state: &AppState,
    updates: &mut broadcast::Receiver<ServerEvent>,
    leader: &Session,
    worker: &Agent,
    title: &str,
) -> String {
    let reply = dispatch(
        state,
        "delegation.create",
        Some(json!({
            "sessionId": leader.id, "agent": worker.id, "title": title,
            "prompt": "Check samples.", "notifyLead": true
        })),
    )
    .await
    .unwrap();
    let id = reply["sessionId"].as_str().unwrap();
    wait_for_input(updates, id).await;
    id.to_owned()
}

async fn delegate(
    state: &AppState,
    updates: &mut broadcast::Receiver<ServerEvent>,
    leader: &Session,
    worker: &Agent,
) -> String {
    delegate_titled(state, updates, leader, worker, "Review logs").await
}

async fn delegation_followup_event(state: &AppState, session_id: &str) -> SessionEvent {
    state
        .store
        .list_events(session_id, None)
        .await
        .unwrap()
        .into_iter()
        .rev()
        .find(|event| {
            event.kind == SessionEventKind::UserMessage
                && event
                    .data
                    .as_ref()
                    .is_some_and(|data| data["delegationFollowup"] == true)
        })
        .expect("missing delegation followup event")
}

#[tokio::test]
async fn two_replies_wake_only_the_original_lead_once() {
    let (state, events) = fixture_with_events().await;
    let (group, lead) = team(&state, "Lead", vec![]).await;
    let worker = member(&state, &group, "Worker").await;
    let mut updates = state.broadcast_tx.subscribe();
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let (todo, leader) = lead_session(&state, &group, &lead).await;
    wait_for_input(&mut updates, &leader.id).await;
    let first = delegate(&state, &mut updates, &leader, &worker).await;
    delegate(&state, &mut updates, &leader, &worker).await;
    // The first reply is resolved before dispatch, the second still needs review.
    accept(&state, &leader, &first).await.unwrap();
    let bg = automation::background::inspect(&state.store, &todo.id)
        .await
        .unwrap();
    assert_eq!(bg.runs.len(), 1);
    assert!(matches!(bg.runs[0].source, BackgroundTrigger::Delegation));
    assert!(deliver_next_for_test(&state).await.unwrap());
    wait_for_input(&mut updates, &leader.id).await;
    assert!(!deliver_next_for_test(&state).await.unwrap());
    let history = state.store.list_events(&leader.id, None).await.unwrap();
    assert_eq!(
        history
            .iter()
            .filter(|event| {
                event.kind == SessionEventKind::UserMessage
                    && event
                        .data
                        .as_ref()
                        .is_some_and(|d| d["delegationFollowup"] == true)
            })
            .count(),
        1
    );
    assert_eq!(
        state.store.sessions_for_todo(&todo.id).await.unwrap().len(),
        3
    );
    consumer.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn manual_assignments_and_handled_or_stale_replies_do_not_wake_a_lead() {
    let (state, events) = fixture_with_events().await;
    let (group, lead) = team(&state, "Lead", vec![]).await;
    let worker = member(&state, &group, "Worker").await;
    let mut updates = state.broadcast_tx.subscribe();
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let (todo, leader) = lead_session(&state, &group, &lead).await;
    wait_for_input(&mut updates, &leader.id).await;
    let manual = assign(&state, &leader, &worker.id, "Manual").await;
    wait_for_input(&mut updates, manual["sessionId"].as_str().unwrap()).await;
    assert!(!deliver_next_for_test(&state).await.unwrap());
    for mode in ["adopted", "user", "interrupted"] {
        let id = delegate(&state, &mut updates, &leader, &worker).await;
        match mode {
            "adopted" => {
                accept(&state, &leader, &id).await.unwrap();
            }
            "user" => {
                dispatch(
                    &state,
                    "session.send",
                    Some(json!({"sessionId": leader.id, "text": "I took over."})),
                )
                .await
                .unwrap();
                wait_for_input(&mut updates, &leader.id).await;
            }
            _ => {
                let mut stopped = state.store.get_session(&leader.id).await.unwrap().unwrap();
                stopped.status = SessionStatus::Interrupted;
                state.store.save_session(&stopped).await.unwrap();
            }
        }
        assert!(deliver_next_for_test(&state).await.unwrap(), "{mode}");
        let bg = automation::background::inspect(&state.store, &todo.id)
            .await
            .unwrap();
        assert!(
            bg.runs
                .iter()
                .all(|r| matches!(r.status, BackgroundRunStatus::Skipped)),
            "{mode}: {bg:?}"
        );
        if mode == "adopted" {
            dispatch(
                &state,
                "session.send",
                Some(json!({"sessionId": leader.id, "text": "Next."})),
            )
            .await
            .unwrap();
            wait_for_input(&mut updates, &leader.id).await;
        }
    }
    consumer.abort();
    cleanup(state).await;
}

async fn submit_review(state: &AppState, leader: &Session, title: &str) -> String {
    let review = dispatch(
        state,
        "approval.request",
        Some(json!({
            "sessionId": leader.id, "title": title, "detail": "交付结果",
            "action": {"kind": "todoComplete"}
        })),
    )
    .await
    .unwrap();
    review["id"].as_str().unwrap().to_owned()
}

async fn delegation_followups(state: &AppState, session_id: &str) -> usize {
    state
        .store
        .list_events(session_id, None)
        .await
        .unwrap()
        .iter()
        .filter(|event| {
            event.kind == SessionEventKind::UserMessage
                && event
                    .data
                    .as_ref()
                    .is_some_and(|data| data["delegationFollowup"] == true)
        })
        .count()
}

#[tokio::test]
async fn deferred_acceptance_does_not_hide_new_work_or_bypass_user_decisions() {
    for case in [
        "review",
        "question",
        "approval",
        "paused",
        "timer",
        "new_input",
    ] {
        let (state, events) = fixture_with_events().await;
        let (group, lead) = team(&state, "Lead", vec![]).await;
        let worker = member(&state, &group, "Worker").await;
        let mut updates = state.broadcast_tx.subscribe();
        let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
        let (todo, leader) = lead_session(&state, &group, &lead).await;
        wait_for_input(&mut updates, &leader.id).await;
        let first = delegate(&state, &mut updates, &leader, &worker).await;
        accept(&state, &leader, &first).await.unwrap();
        assert!(deliver_next_for_test(&state).await.unwrap());

        let old = submit_review(&state, &leader, "Previous delivery").await;
        dispatch(
            &state,
            "approval.resolve",
            Some(json!({"id":old, "decision":"reject", "feedback":"Add evidence"})),
        )
        .await
        .unwrap();
        let current = submit_review(&state, &leader, "Current delivery").await;
        assert!(deliver_next_for_test(&state).await.unwrap());
        let target = format!("todo:{}", todo.id);
        // A deferred decision, stale receipt and chief review all precede the live reply.
        automation::enqueue(&state.store, "delegation:old", &target, "start", &json!({
            "todoId":todo.id, "sessionId":leader.id, "followup":true, "leadMessageSeq":0, "prompt":"Stale"
        })).await.unwrap();
        crate::chief_review::enqueue(&state, &todo.id, &current)
            .await
            .unwrap();
        delegate(&state, &mut updates, &leader, &worker).await;
        match case {
            "question" => {
                dispatch(
                    &state,
                    "session.askUser",
                    Some(json!({"sessionId":leader.id, "question":"Which release?"})),
                )
                .await
                .unwrap();
            }
            "approval" => {
                dispatch(&state,"approval.request",Some(json!({
                    "sessionId":leader.id,"title":"Comment","detail":"Ask first",
                    "action":{"kind":"githubComment","url":"https://github.com/acme/repo/pull/42","body":"Ready"}
                }))).await.unwrap();
            }
            "timer" => {
                dispatch(
                    &state,
                    "session.followup",
                    Some(
                        json!({"sessionId":leader.id,"delaySeconds":60,"prompt":"Scheduled check"}),
                    ),
                )
                .await
                .unwrap();
            }
            "paused" => state
                .store
                .kv_set(&format!("background.paused:{target}"), "true")
                .await
                .unwrap(),
            "new_input" => {
                dispatch(
                    &state,
                    "session.send",
                    Some(json!({"sessionId":leader.id,"text":"I took over."})),
                )
                .await
                .unwrap();
                wait_for_input(&mut updates, &leader.id).await;
            }
            _ => {}
        }
        if case != "paused" {
            assert!(
                deliver_next_for_test(&state).await.unwrap(),
                "stale receipt: {case}"
            );
            assert!(
                deliver_next_for_test(&state).await.unwrap(),
                "current receipt: {case}"
            );
        }
        if case == "review" {
            wait_for_input(&mut updates, &leader.id).await;
        }
        assert!(!deliver_next_for_test(&state).await.unwrap(), "{case}");
        assert_eq!(
            delegation_followups(&state, &leader.id).await,
            usize::from(case == "review"),
            "{case}"
        );
        let held: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM event_queue WHERE target=? AND state='ready' AND (key GLOB 'approval:*' OR kind='chief_review')")
            .bind(&target).fetch_one(state.store.pool()).await.unwrap();
        assert_eq!(held, 2, "leave existing decisions untouched: {case}");
        consumer.abort();
        cleanup(state).await;
    }
}

#[tokio::test]
async fn single_member_reply_names_the_exact_assignment_id() {
    let (state, events) = fixture_with_events().await;
    let (group, lead) = team(&state, "Lead", vec![]).await;
    let worker = member(&state, &group, "Worker").await;
    let mut updates = state.broadcast_tx.subscribe();
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let (_todo, leader) = lead_session(&state, &group, &lead).await;
    wait_for_input(&mut updates, &leader.id).await;
    let assignment = delegate(&state, &mut updates, &leader, &worker).await;
    assert!(deliver_next_for_test(&state).await.unwrap());
    wait_for_input(&mut updates, &leader.id).await;

    let event = delegation_followup_event(&state, &leader.id).await;
    let text = event.text.as_deref().unwrap_or_default();
    assert!(
        text.contains(&format!(
            "成员「Worker」已回复分工「Review logs」（assignment_id={assignment}）"
        )),
        "{text}"
    );
    assert!(
        text.contains(&format!(
            "check_delegations(assignment_id=\"{assignment}\")"
        )),
        "{text}"
    );
    assert!(
        text.contains("accept_delegation") && text.contains("steer_delegation"),
        "{text}"
    );
    assert!(!text.contains("全部分工"), "{text}");
    assert!(!text.contains("当前另有"), "{text}");
    assert_eq!(
        event.data.as_ref().unwrap()["assignmentIds"],
        json!([assignment])
    );
    consumer.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn coalesced_replies_name_every_ready_assignment() {
    let (state, events) = fixture_with_events().await;
    let (group, lead) = team(&state, "Lead", vec![]).await;
    let first_worker = member(&state, &group, "Worker A").await;
    let second_worker = member(&state, &group, "Worker B").await;
    let mut updates = state.broadcast_tx.subscribe();
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let (_todo, leader) = lead_session(&state, &group, &lead).await;
    wait_for_input(&mut updates, &leader.id).await;
    let first = delegate_titled(&state, &mut updates, &leader, &first_worker, "Review logs").await;
    let second = delegate_titled(
        &state,
        &mut updates,
        &leader,
        &second_worker,
        "Check metrics",
    )
    .await;
    assert!(deliver_next_for_test(&state).await.unwrap());
    wait_for_input(&mut updates, &leader.id).await;

    let event = delegation_followup_event(&state, &leader.id).await;
    let text = event.text.as_deref().unwrap_or_default();
    assert!(
        text.contains(&format!(
            "- Worker A · Review logs（assignment_id={first}）"
        )),
        "{text}"
    );
    assert!(
        text.contains(&format!(
            "- Worker B · Check metrics（assignment_id={second}）"
        )),
        "{text}"
    );
    assert!(
        text.contains("check_delegations(assignment_id=...)"),
        "{text}"
    );
    assert!(text.contains("check_delegations()"), "{text}");
    assert!(!text.contains("当前另有"), "{text}");
    let ids = event.data.as_ref().unwrap()["assignmentIds"]
        .as_array()
        .unwrap();
    assert_eq!(ids.len(), 2, "{text}");
    assert!(
        ids.iter().any(|id| id.as_str() == Some(first.as_str())),
        "{text}"
    );
    assert!(
        ids.iter().any(|id| id.as_str() == Some(second.as_str())),
        "{text}"
    );
    assert!(!deliver_next_for_test(&state).await.unwrap());
    consumer.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn accepted_assignment_is_not_named_in_a_queued_followup() {
    let (state, events) = fixture_with_events().await;
    let (group, lead) = team(&state, "Lead", vec![]).await;
    let first_worker = member(&state, &group, "Worker A").await;
    let second_worker = member(&state, &group, "Worker B").await;
    let mut updates = state.broadcast_tx.subscribe();
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let (_todo, leader) = lead_session(&state, &group, &lead).await;
    wait_for_input(&mut updates, &leader.id).await;
    let first = delegate_titled(&state, &mut updates, &leader, &first_worker, "Review logs").await;
    let second = delegate_titled(
        &state,
        &mut updates,
        &leader,
        &second_worker,
        "Check metrics",
    )
    .await;
    accept(&state, &leader, &first).await.unwrap();
    assert!(deliver_next_for_test(&state).await.unwrap());
    wait_for_input(&mut updates, &leader.id).await;

    let event = delegation_followup_event(&state, &leader.id).await;
    let text = event.text.as_deref().unwrap_or_default();
    assert!(
        text.contains(&format!(
            "成员「Worker B」已回复分工「Check metrics」（assignment_id={second}）"
        )),
        "{text}"
    );
    assert!(
        text.contains(&format!("check_delegations(assignment_id=\"{second}\")")),
        "{text}"
    );
    assert!(!text.contains(&first), "{text}");
    assert!(!text.contains("当前另有"), "{text}");
    assert_eq!(
        event.data.as_ref().unwrap()["assignmentIds"],
        json!([second])
    );
    consumer.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn an_empty_reused_round_cannot_notify_or_adopt_the_previous_reply() {
    let (state, events) = fixture_with_events().await;
    let (group, lead) = team(&state, "Lead", vec![]).await;
    let worker = member(&state, &group, "Worker").await;
    let mut updates = state.broadcast_tx.subscribe();
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let (_, leader) = lead_session(&state, &group, &lead).await;
    wait_for_input(&mut updates, &leader.id).await;
    let id = delegate(&state, &mut updates, &leader, &worker).await;

    // Reproduce the window after a handoff completed without assistant text.
    let mut member = state.store.get_session(&id).await.unwrap().unwrap();
    let mut previous = member.assignment.as_deref().unwrap().clone();
    let mut prior_turn = SessionEvent::new(&id, 0, SessionEventKind::TurnStarted)
        .data(json!({"turn":{"id":"earlier"}}));
    state.store.append_event(&mut prior_turn).await.unwrap();
    previous.accepted_at = Some(chrono::Utc::now());
    member.assignment_history.push(previous);
    let work = member.assignment.as_mut().unwrap();
    work.title = "Next task".into();
    work.reply_after_seq = Some(
        agenta_core::delegation::reply_boundary(&state.store, &id)
            .await
            .unwrap(),
    );
    let mut current_turn = SessionEvent::new(&id, 0, SessionEventKind::TurnStarted)
        .data(json!({"turn":{"id":"current"}}));
    state.store.append_event(&mut current_turn).await.unwrap();
    let mut late = SessionEvent::new(&id, 0, SessionEventKind::AssistantMessage)
        .data(json!({"turnId":"earlier","delivery":"async","midTurnAsync":true}));
    late.text = Some("Late conclusion from previous assignment".into());
    state.store.append_event(&mut late).await.unwrap();
    let boundary = work.reply_after_seq;
    for after in [boundary, None] {
        member.assignment.as_mut().unwrap().reply_after_seq = after;
        state.store.save_session(&member).await.unwrap();
        let list = dispatch(
            &state,
            "delegation.query",
            Some(json!({
                "sessionId": leader.id, "assignmentId": id, "messageOffset": 1
            })),
        )
        .await
        .unwrap();
        assert_eq!(list["items"][0]["sessionId"], id);
        assert!(list["items"][0]["lastMessage"].is_null());
        assert!(list["items"][0]["lastReplySeq"].is_null());
        assert!(accept(&state, &leader, &id)
            .await
            .unwrap_err()
            .message
            .contains("尚未回复"));
    }
    assert!(deliver_next_for_test(&state).await.unwrap());
    assert_eq!(delegation_followups(&state, &leader.id).await, 0);
    // A late item cannot mask a valid answer from the current assignment either.
    member.assignment.as_mut().unwrap().reply_after_seq = boundary;
    state.store.save_session(&member).await.unwrap();
    let mut answer = SessionEvent::new(&id, 0, SessionEventKind::AssistantMessage)
        .data(json!({"turnId":"current"}));
    answer.text = Some("Current result".into());
    state.store.append_event(&mut answer).await.unwrap();
    late.id = new_id();
    state.store.append_event(&mut late).await.unwrap();
    let detail = dispatch(
        &state,
        "delegation.query",
        Some(json!({
            "sessionId":leader.id,"assignmentId":id
        })),
    )
    .await
    .unwrap();
    assert_eq!(detail["items"][0]["lastReplySeq"], answer.seq);
    assert_eq!(detail["items"][0]["lastMessage"], "Current result");
    consumer.abort();
    cleanup(state).await;
}
