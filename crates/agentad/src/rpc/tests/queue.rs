use super::*;
use base64::Engine;

async fn wait_for_empty_queue(state: &AppState, session_id: &str) {
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let queue = crate::conversation_queue::list(state, session_id).await.unwrap();
            if queue.messages.is_empty() { break; }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    }).await.expect("the queue should settle after the Codex turn ends");
}

#[tokio::test]
async fn queue_send_now_keeps_the_item_when_the_visible_codex_turn_changes() {
    let state = fixture().await;
    let (group, _) = team(&state, "personal", Vec::new()).await;
    let mut session = launch(&state, json!({
        "agentId": group.lead_agent_id, "groupId": group.id, "temporaryWorkspace": true,
    })).await.unwrap();
    state.runtime_manager.stop(&session.id).await.unwrap();
    session.runtime = RuntimeKind::Codex;
    session.status = SessionStatus::Starting;
    session.turn_id = Some("restored".into());
    state.store.save_session(&session).await.unwrap();

    let queued = dispatch(&state, "session.queueAdd", Some(json!({
        "sessionId": session.id, "text": "Follow up after recovery",
    }))).await.unwrap();
    let send_now = |expected| dispatch(&state, "session.queueSendNow", Some(json!({
        "sessionId": session.id, "id": queued["messages"][0]["id"], "expectedTurnId": expected,
    })));
    assert_eq!(send_now(json!("restored")).await.unwrap_err().code, -32009);

    session.status = SessionStatus::Running;
    session.turn_id = Some("real-turn".into());
    state.store.save_session(&session).await.unwrap();
    assert_eq!(send_now(json!("restored")).await.unwrap_err().code, -32009);
    assert_eq!(send_now(Value::Null).await.unwrap_err().code, -32009);

    session.status = SessionStatus::WaitingInput;
    session.turn_id = None;
    state.store.save_session(&session).await.unwrap();
    assert_eq!(send_now(json!("real-turn")).await.unwrap_err().code, -32009);
    let actual = crate::conversation_queue::list(&state, &session.id).await.unwrap();
    assert_eq!(serde_json::to_value(actual).unwrap(), queued);
    cleanup(state).await;
}

#[tokio::test]
async fn codex_steer_opt_in_queues_an_expired_message_with_its_attachment() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let (group, _) = team(&state, "personal", Vec::new()).await;
    let mut updates = state.broadcast_tx.subscribe();
    let mut session = launch(&state, json!({
        "agentId": group.lead_agent_id, "groupId": group.id, "temporaryWorkspace": true,
    })).await.unwrap();
    wait_for_input(&mut updates, &session.id).await;
    session.runtime = RuntimeKind::Codex;
    session.status = SessionStatus::Starting;
    state.store.save_session(&session).await.unwrap();

    let pending = dispatch(&state, "session.steer", Some(json!({
        "sessionId": session.id, "expectedTurnId": "old-turn", "queueIfUnavailable": true,
        "text": "Retain after recovery",
        "attachments": [{"name": "note.txt", "mimeType": "text/plain", "data": "bm90ZQ=="}],
    }))).await.unwrap();
    let queued = &pending["queue"];
    let queued_id = queued["messages"][0]["id"].as_str().unwrap();
    assert_eq!(queued["messages"][0]["text"], "Retain after recovery");
    assert_eq!(queued["messages"][0]["attachmentNames"], json!(["note.txt"]));
    assert_eq!(queued["sendingId"], Value::Null);

    {
        let _update = state.session_updates.lock().await;
        let mut idle = agenta_runtime::status_event(&session.id, SessionStatus::WaitingInput);
        crate::events::record_locked(&state, &mut idle, true).await.unwrap();
    }
    wait_for_empty_queue(&state, &session.id).await;
    let mut accepted = state.store.list_events(&session.id, None).await.unwrap().into_iter()
        .filter(|event| event.kind == SessionEventKind::UserMessage);
    let event = accepted.next().unwrap();
    assert!(accepted.next().is_none());
    assert_eq!(event.text.as_deref(), Some("Retain after recovery"));
    assert_eq!(event.data.unwrap()["queueId"], queued_id);
    let attachment = dispatch(&state, "session.attachment", Some(json!({
        "sessionId": session.id, "seq": event.seq, "index": 0,
    }))).await.unwrap();
    assert_eq!(attachment["dataBase64"], "bm90ZQ==");
    consumer.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn restart_attach_delivers_new_input_and_keeps_old_paused_items() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let (group, _) = team(&state, "personal", Vec::new()).await;
    let mut updates = state.broadcast_tx.subscribe();
    let mut session = launch(&state, json!({
        "agentId": group.lead_agent_id, "groupId": group.id, "temporaryWorkspace": true,
    })).await.unwrap();
    wait_for_input(&mut updates, &session.id).await;
    session = state.store.get_session(&session.id).await.unwrap().unwrap();

    for (message, error) in [
        ("Send when the original session is ready", None),
        ("Keep when the original session is unavailable", Some("Restore timed out")),
    ] {
        session.status = SessionStatus::Starting;
        state.store.save_session(&session).await.unwrap();
        let queued = dispatch(&state, "session.queueAdd", Some(json!({
            "sessionId": session.id, "text": message,
        }))).await.unwrap();
        assert_eq!(queued["messages"][0]["text"], message);
        assert_eq!(queued["sendingId"], Value::Null);

        let _update = state.session_updates.lock().await;
        session.status = SessionStatus::Interrupted;
        state.store.save_session(&session).await.unwrap();
        crate::conversation_queue::finish_restart_attachment(&state, &session, error).await.unwrap();
        drop(_update);
        if error.is_none() {
            wait_for_empty_queue(&state, &session.id).await;
            wait_for_input(&mut updates, &session.id).await;
            session = state.store.get_session(&session.id).await.unwrap().unwrap();
        }
    }

    let _update = state.session_updates.lock().await;
    crate::conversation_queue::finish_restart_attachment(&state, &session, None).await.unwrap();
    drop(_update);
    let queue = crate::conversation_queue::list(&state, &session.id).await.unwrap();
    assert!(queue.paused);
    assert_eq!(queue.error.as_deref(), Some("Restore timed out"));
    assert_eq!(queue.messages[0].text, "Keep when the original session is unavailable");
    let history = state.store.list_events(&session.id, None).await.unwrap();
    let sent: Vec<_> = history.iter().filter(|event| event.kind == SessionEventKind::UserMessage)
        .filter_map(|event| event.text.as_deref()).collect();
    assert_eq!(sent, ["Send when the original session is ready"]);

    consumer.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn queue_send_now_ack_after_completion_drains_the_next_item_once() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let (group, _) = team(&state, "personal", Vec::new()).await;
    let mut updates = state.broadcast_tx.subscribe();
    let session = launch(&state, json!({
        "agentId": group.lead_agent_id, "groupId": group.id, "temporaryWorkspace": true,
    })).await.unwrap();
    wait_for_input(&mut updates, &session.id).await;

    state.store.save_conversation_queue(&session.id, &json!({
        "entries": [
            {"id": "older", "text": "Next turn", "attachments": []},
            {"id": "promoted", "text": "Steered", "attachments": []},
        ],
        "paused": false, "sending_id": "promoted", "steering": true,
    })).await.unwrap();
    {
        let _update = state.session_updates.lock().await;
        let mut idle = agenta_runtime::status_event(&session.id, SessionStatus::WaitingInput);
        crate::events::record_locked(&state, &mut idle, true).await.unwrap();
        let queue = crate::conversation_queue::list(&state, &session.id).await.unwrap();
        assert_eq!(queue.sending_id.as_deref(), Some("promoted"));

        let mut accepted = SessionEvent::new(&session.id, 0, SessionEventKind::UserMessage).text("Steered");
        accepted.data = Some(json!({"queueId": "promoted"}));
        crate::events::record_locked(&state, &mut accepted, true).await.unwrap();
    }

    wait_for_empty_queue(&state, &session.id).await;
    let events = state.store.list_events(&session.id, None).await.unwrap();
    let ids: Vec<_> = events.iter().filter_map(|event| {
        if event.kind != SessionEventKind::UserMessage { return None; }
        event.data.as_ref()?.get("queueId")?.as_str()
    }).collect();
    assert_eq!(ids, ["promoted", "older"]);
    consumer.abort();
    cleanup(state).await;
}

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
