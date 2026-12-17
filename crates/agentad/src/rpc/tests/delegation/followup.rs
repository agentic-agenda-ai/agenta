use super::*;
use crate::scheduler::deliver_next_for_test;
use agenta_core::automation;
use agenta_protocol::{BackgroundRunStatus, BackgroundTrigger};

async fn delegate(
    state: &AppState,
    updates: &mut broadcast::Receiver<ServerEvent>,
    leader: &Session,
    worker: &Agent,
) -> String {
    let reply = dispatch(
        state,
        "delegation.create",
        Some(json!({
            "sessionId": leader.id, "agent": worker.id, "title": "Review logs",
            "prompt": "Check samples.", "notifyLead": true
        })),
    )
    .await
    .unwrap();
    let id = reply["sessionId"].as_str().unwrap();
    wait_for_input(updates, id).await;
    id.to_owned()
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
