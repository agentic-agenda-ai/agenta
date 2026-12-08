use super::*;
use base64::Engine;

#[tokio::test]
async fn terminal_failure_pauses_the_queue_and_resumes_the_same_message() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let (group, _) = team(&state, "personal", Vec::new()).await;
    let mut updates = state.broadcast_tx.subscribe();
    let session = launch(
        &state,
        json!({
            "agentId": group.lead_agent_id,
            "groupId": group.id,
            "temporaryWorkspace": true,
        }),
    )
    .await
    .unwrap();
    let _ = wait_for_input(&mut updates, &session.id).await;

    // Keep the next message queued instead of delivering it to the idle fake.
    let queued_id = new_id();
    state
        .store
        .save_conversation_queue(
            &session.id,
            &json!({
                "entries": [{
                    "id": queued_id,
                    "text": "retry after crash",
                    "attachments": [],
                    "codex_options": null,
                }],
                "paused": true,
                "sending_id": null,
                "error": null,
            }),
        )
        .await
        .unwrap();
    let queued = crate::conversation_queue::list(&state, &session.id)
        .await
        .unwrap();
    assert!(queued.paused);
    assert_eq!(queued.messages.len(), 1);
    assert_eq!(queued.messages[0].id, queued_id);

    // These are the two events the runtime manager emits after ACP stdout EOF:
    // one error and one terminal failed status.
    state.runtime_manager.stop(&session.id).await.unwrap();
    let mut error = SessionEvent::new(&session.id, 0, SessionEventKind::Error);
    error.text = Some("运行时出错：DeepSeek Harness ACP 已关闭输出".into());
    crate::events::record_locked(&state, &mut error, true)
        .await
        .unwrap();
    let mut failed = agenta_runtime::status_event(&session.id, SessionStatus::Failed);
    crate::events::record_locked(&state, &mut failed, true)
        .await
        .unwrap();

    let paused = crate::conversation_queue::list(&state, &session.id)
        .await
        .unwrap();
    assert!(paused.paused);
    assert_eq!(paused.messages.len(), 1);
    assert_eq!(paused.messages[0].id, queued_id);
    assert_eq!(paused.sending_id, None);
    let stored = state.store.get_session(&session.id).await.unwrap().unwrap();
    assert_eq!(stored.status, SessionStatus::Failed);

    let resumed = dispatch(
        &state,
        "session.queueResume",
        Some(json!({"sessionId": session.id})),
    )
    .await
    .unwrap();
    assert_eq!(resumed["paused"], false);
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let queue = crate::conversation_queue::list(&state, &session.id)
                .await
                .unwrap();
            if queue.messages.is_empty() && queue.sending_id.is_none() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("resumed queue should drain");

    // The resumed send is the same queued message, accepted exactly once.
    let events = state.store.list_events(&session.id, None).await.unwrap();
    let accepted = events
        .iter()
        .filter(|event| {
            event.kind == SessionEventKind::UserMessage
                && event
                    .data
                    .as_ref()
                    .and_then(|data| data.get("queueId"))
                    .and_then(|value| value.as_str())
                    == Some(queued_id.as_str())
        })
        .count();
    assert_eq!(accepted, 1);

    drop(consumer);
    cleanup(state).await;
}

#[tokio::test]
async fn queued_message_preserves_attachments_through_delivery() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let (group, _) = team(&state, "personal", Vec::new()).await;
    let mut updates = state.broadcast_tx.subscribe();
    let session = launch(
        &state,
        json!({
            "agentId": group.lead_agent_id,
            "groupId": group.id,
            "temporaryWorkspace": true,
        }),
    )
    .await
    .unwrap();
    let _ = wait_for_input(&mut updates, &session.id).await;

    let png_bytes = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR";
    let png_b64 = base64::engine::general_purpose::STANDARD.encode(png_bytes);
    let queued = dispatch(
        &state,
        "session.queueAdd",
        Some(json!({
            "sessionId": session.id,
            "text": "check screenshot",
            "attachments": [{
                "name": "screenshot.png",
                "mimeType": "image/png",
                "data": png_b64,
            }],
        })),
    )
    .await
    .unwrap();
    assert_eq!(queued["messages"].as_array().unwrap().len(), 1);
    assert_eq!(
        queued["messages"][0]["attachmentNames"],
        json!(["screenshot.png"])
    );

    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let queue = crate::conversation_queue::list(&state, &session.id)
                .await
                .unwrap();
            if queue.messages.is_empty() && queue.sending_id.is_none() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("queued attachment message should deliver");

    let events = state.store.list_events(&session.id, None).await.unwrap();
    let user_event = events
        .iter()
        .find(|event| {
            event.kind == SessionEventKind::UserMessage
                && event.text.as_deref() == Some("check screenshot")
        })
        .expect("persisted queued user_message");
    let attachments = user_event
        .data
        .as_ref()
        .and_then(|data| data.get("attachments"))
        .and_then(|value| value.as_array())
        .expect("persisted attachments metadata");
    assert_eq!(attachments.len(), 1);
    assert_eq!(attachments[0]["name"], "screenshot.png");
    assert_eq!(attachments[0]["mimeType"], "image/png");
    assert!(attachments[0]["storageKey"].as_str().is_some());

    let loaded = dispatch(
        &state,
        "session.attachment",
        Some(json!({
            "sessionId": session.id,
            "seq": user_event.seq,
            "index": 0,
        })),
    )
    .await
    .unwrap();
    assert_eq!(loaded["name"], "screenshot.png");
    assert_eq!(loaded["mimeType"], "image/png");
    assert_eq!(loaded["dataBase64"], png_b64);

    drop(consumer);
    cleanup(state).await;
}
