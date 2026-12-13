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
