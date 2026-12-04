use super::*;
use agenta_protocol::{DeliveryDestination, DeliveryState, SourceKind, SourceRef};

async fn todo_with_lark_source(state: &AppState) -> Todo {
    let (group, _) = team(state, "personal", Vec::new()).await;
    service::create_todo(
        &state.store,
        CreateTodoParams {
            title: "回复飞书".into(),
            group_id: Some(group.id.clone()),
            source: Some(SourceRef {
                kind: SourceKind::Lark,
                label: "飞书".into(),
                url: None,
                external_id: Some("om_1".into()),
                detail: Some(
                    json!({"messageId": "om_1", "profile": "bot-a", "chatId": "oc_1"})
                        .to_string(),
                ),
            }),
            ..Default::default()
        },
    )
    .await
    .unwrap()
}

async fn pending_reply(state: &AppState, todo: &Todo, session: &Session) -> PendingAction {
    assert_eq!(session.todo_id.as_deref(), Some(todo.id.as_str()));
    crate::agent_tools::request_approval(
        state,
        agenta_protocol::RequestApprovalParams {
            session_id: session.id.clone(),
            title: "回复飞书".into(),
            detail: "用户问进度".into(),
            action: ApprovalAction::LarkReply {
                text: "已经在修了".into(),
            },
        },
    )
    .await
    .unwrap()
}

#[tokio::test]
async fn approving_a_group_reply_queues_it_for_the_original_message() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let (group, _) = team(&state, "personal", Vec::new()).await;
    let mut agent = state
        .store
        .get_agent(&group.lead_agent_id)
        .await
        .unwrap()
        .unwrap();
    agent.bot = Some(
        serde_json::from_value(json!({
            "larkProfile": "bot-a",
            "routeTo": "self_",
            "ownerOpenId": "ou_owner",
            "groupTrigger": {"chatId": "oc_1", "botOpenId": "ou_bot"},
        }))
        .unwrap(),
    );
    state.store.save_agent(&agent).await.unwrap();
    let event = serde_json::from_value(json!({
        "source": "lark", "externalId": "om_1",
        "title": "@Test Bot /todo 回复飞书", "body": "@Test Bot /todo 回复飞书",
        "sender": "ou_owner", "chatId": "oc_1", "chatType": "group",
        "botAgentId": agent.id, "profile": "bot-a",
        "mentions": ["Test Bot"], "labels": [], "receivedAt": Utc::now(),
        "raw": {
            "sender_type": "user", "message_type": "text",
            "mentions": [{"key": "@_user_1", "id": "ou_bot", "name": "Test Bot"}],
        },
    }))
    .unwrap();
    crate::sources::deliver(&state, event).await.unwrap();
    let todo = state.store.list_todos().await.unwrap().pop().unwrap();
    assert_eq!(todo.title, "回复飞书");
    assert!(agenta_runtime::manager::todo_prompt(&todo, "/tmp")
        .contains("request_approval 提交 larkReply"));
    let session = launch(
        &state,
        json!({
            "todoId": todo.id,
            "agentId": state.store.settings("").await.unwrap().default_agent_id,
            "temporaryWorkspace": true,
        }),
    )
    .await
    .unwrap();
    let action = pending_reply(&state, &todo, &session).await;
    assert!(agenta_core::outbox::list(&state.store, 10)
        .await
        .unwrap()
        .is_empty());

    let resolved = dispatch(
        &state,
        "approval.resolve",
        Some(json!({"id": action.id, "decision": "approve"})),
    )
    .await
    .unwrap();
    // Approval no longer waits for lark-cli: the action stays approved until
    // the delivery worker reports back.
    assert_eq!(resolved["status"], "approved");
    assert!(resolved["result"].is_null());

    let deliveries = dispatch(&state, "delivery.list", None).await.unwrap();
    let rows = deliveries.as_array().unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["destination"], "lark");
    assert_eq!(rows[0]["target"], "om_1");
    assert_eq!(rows[0]["state"], "pending");
    assert_eq!(rows[0]["idempotencyKey"], format!("action:{}", action.id));
    assert_eq!(rows[0]["payload"]["text"], "已经在修了");
    assert_eq!(rows[0]["payload"]["profile"], "bot-a");
    assert_eq!(rows[0]["payload"]["messageId"], "om_1");
    assert_eq!(rows[0]["payload"]["replyInThread"], true);

    // Approving the same action again cannot enqueue a second message.
    let again = dispatch(
        &state,
        "approval.resolve",
        Some(json!({"id": action.id, "decision": "approve"})),
    )
    .await
    .unwrap_err();
    assert!(again.message.contains("已经处理"), "{}", again.message);

    drop(consumer);
    cleanup(state).await;
}

#[tokio::test]
async fn a_send_that_outlives_its_lease_is_reported_not_retried() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let todo = todo_with_lark_source(&state).await;
    let session = launch(
        &state,
        json!({
            "todoId": todo.id,
            "agentId": state.store.settings("").await.unwrap().default_agent_id,
            "temporaryWorkspace": true,
        }),
    )
    .await
    .unwrap();
    let action = pending_reply(&state, &todo, &session).await;
    dispatch(
        &state,
        "approval.resolve",
        Some(json!({"id": action.id, "decision": "approve"})),
    )
    .await
    .unwrap();

    // Simulate a daemon that died mid-send: the row is leased, then the lease
    // expires.
    let now = Utc::now();
    let claimed = agenta_core::outbox::claim(&state.store, DeliveryDestination::Lark, now)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(claimed.state, DeliveryState::Sending);
    assert_eq!(claimed.payload["replyInThread"], false);
    crate::delivery::tick(&state, now + chrono::Duration::minutes(5))
        .await
        .unwrap();

    let stored = agenta_core::outbox::get(&state.store, &claimed.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(stored.state, DeliveryState::Failed);
    assert!(stored.last_error.unwrap().contains("结果未知"));

    let settled = agenta_core::actions::get(&state.store, &action.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(settled.status, PendingActionStatus::Failed);
    assert!(settled.result.unwrap().contains("结果未知"));

    // The Agent is told, once, through the same queue as any other outcome.
    let queued: (String, String) = sqlx::query_as(
        "SELECT kind, payload FROM event_queue WHERE target = ? ORDER BY rowid DESC LIMIT 1",
    )
    .bind(format!("todo:{}", todo.id))
    .fetch_one(state.store.pool())
    .await
    .unwrap();
    assert_eq!(queued.0, "start");
    let payload: serde_json::Value = serde_json::from_str(&queued.1).unwrap();
    assert!(payload["prompt"].as_str().unwrap().contains("执行失败"));

    drop(consumer);
    cleanup(state).await;
}

#[tokio::test]
async fn a_reply_without_a_lark_source_fails_the_action() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut todo = todo_with_lark_source(&state).await;
    let session = launch(
        &state,
        json!({
            "todoId": todo.id,
            "agentId": state.store.settings("").await.unwrap().default_agent_id,
            "temporaryWorkspace": true,
        }),
    )
    .await
    .unwrap();
    let action = pending_reply(&state, &todo, &session).await;
    // The source can disappear between the request and the approval (the Todo
    // was edited or its inbox item was deleted).
    todo.source = None;
    state.store.save_todo(&todo).await.unwrap();
    let resolved = dispatch(
        &state,
        "approval.resolve",
        Some(json!({"id": action.id, "decision": "approve"})),
    )
    .await
    .unwrap();
    assert_eq!(resolved["status"], "failed");
    assert!(resolved["result"].as_str().unwrap().contains("飞书来源已不可用"));
    assert!(dispatch(&state, "delivery.list", None)
        .await
        .unwrap()
        .as_array()
        .unwrap()
        .is_empty());

    drop(consumer);
    cleanup(state).await;
}

#[tokio::test]
async fn deliveries_are_listed_newest_first() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    for key in ["a", "b"] {
        agenta_core::outbox::enqueue(
            &state.store,
            agenta_core::outbox::NewDelivery {
                destination: DeliveryDestination::Desktop,
                target: "desktop".into(),
                kind: "notify".into(),
                payload: json!({"text": key}),
                idempotency_key: key.into(),
                next_at: None,
            },
        )
        .await
        .unwrap();
    }
    let listed = dispatch(&state, "delivery.list", Some(json!({"limit": 1})))
        .await
        .unwrap();
    assert_eq!(listed.as_array().unwrap().len(), 1);

    drop(consumer);
    cleanup(state).await;
}

fn clock(offset: chrono::Duration) -> String {
    (chrono::Local::now().naive_local() + offset)
        .format("%H:%M")
        .to_string()
}

async fn set_quiet_hours(state: &AppState, start: &str, end: &str) {
    dispatch(
        state,
        "settings.update",
        Some(json!({
            "quietHours": {"start": start, "end": end},
        })),
    )
    .await
    .unwrap();
}

async fn enqueue_notification(state: &AppState, key: &str) -> serde_json::Value {
    dispatch(
        state,
        "delivery.enqueue",
        Some(json!({
            "destination": "desktop",
            "kind": "approval",
            "target": "session-1",
            "payload": {"title": "Agent 等待批准", "body": "改配置", "sessionId": "session-1"},
            "idempotencyKey": key,
        })),
    )
    .await
    .unwrap()
}

#[tokio::test]
async fn delivery_rpc_cannot_create_unapproved_external_messages() {
    let state = fixture().await;
    for destination in ["lark", "github"] {
        let error = dispatch(
            &state,
            "delivery.enqueue",
            Some(json!({
                "destination": destination,
                "kind": "unapproved",
                "target": "test-only",
                "payload": {"body": "test"},
                "idempotencyKey": "unapproved",
            })),
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, -32602);
        assert!(error.message.contains("已批准"));
    }
    assert!(agenta_core::outbox::list(&state.store, 10).await.unwrap().is_empty());
    cleanup(state).await;
}

#[tokio::test]
async fn quiet_hours_hold_notifications_until_the_window_ends() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));

    // A window around "now" is inside quiet hours whatever time the test runs.
    set_quiet_hours(&state, &clock(chrono::Duration::hours(-1)), &clock(chrono::Duration::hours(1))).await;
    let held = enqueue_notification(&state, "approval:a1").await;
    assert_eq!(held["state"], "pending");
    // Held rows are not due, so the renderer will not show them yet.
    assert!(dispatch(&state, "delivery.due", None)
        .await
        .unwrap()
        .as_array()
        .unwrap()
        .is_empty());

    // Outside the window the same notification is due immediately.
    set_quiet_hours(&state, &clock(chrono::Duration::hours(2)), &clock(chrono::Duration::hours(3))).await;
    enqueue_notification(&state, "approval:a2").await;
    let listed = dispatch(&state, "delivery.due", None).await.unwrap();
    let rows = listed.as_array().unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["idempotencyKey"], "approval:a2");

    let acked = dispatch(
        &state,
        "delivery.ack",
        Some(json!({"ids": [rows[0]["id"]]})),
    )
    .await
    .unwrap();
    assert_eq!(acked["acked"], 1);
    assert!(dispatch(&state, "delivery.due", None)
        .await
        .unwrap()
        .as_array()
        .unwrap()
        .is_empty());

    drop(consumer);
    cleanup(state).await;
}

#[tokio::test]
async fn quiet_hours_must_be_a_real_window() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let error = dispatch(
        &state,
        "settings.update",
        Some(json!({"quietHours": {"start": "22:00", "end": "22:00"}})),
    )
    .await
    .unwrap_err();
    assert!(error.message.contains("不能相同"), "{}", error.message);

    let error = dispatch(
        &state,
        "settings.update",
        Some(json!({"quietHours": {"start": "25:00", "end": "08:00"}})),
    )
    .await
    .unwrap_err();
    assert!(error.message.contains("HH:MM"), "{}", error.message);

    drop(consumer);
    cleanup(state).await;
}

#[tokio::test]
async fn approving_a_comment_queues_it_for_github() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let (group, _) = team(&state, "personal", Vec::new()).await;
    let todo = service::create_todo(
        &state.store,
        CreateTodoParams {
            title: "给 PR 留言".into(),
            group_id: Some(group.id.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let session = launch(
        &state,
        json!({
            "todoId": todo.id,
            "agentId": state.store.settings("").await.unwrap().default_agent_id,
            "temporaryWorkspace": true,
        }),
    )
    .await
    .unwrap();
    let action = crate::agent_tools::request_approval(
        &state,
        agenta_protocol::RequestApprovalParams {
            session_id: session.id.clone(),
            title: "评论 PR".into(),
            detail: "CI 失败的根因已经找到".into(),
            action: ApprovalAction::GithubComment {
                url: "https://github.com/acme/agenta/pull/7".into(),
                body: "这个失败是缓存没有命中导致的，已经修好。".into(),
            },
        },
    )
    .await
    .unwrap();

    let resolved = dispatch(
        &state,
        "approval.resolve",
        Some(json!({"id": action.id, "decision": "approve"})),
    )
    .await
    .unwrap();
    assert_eq!(resolved["status"], "approved");
    assert!(resolved["result"].is_null());

    let deliveries = dispatch(&state, "delivery.list", None).await.unwrap();
    let rows = deliveries.as_array().unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["destination"], "github");
    assert_eq!(rows[0]["target"], "acme/agenta#7");
    assert_eq!(rows[0]["kind"], "github_comment");
    assert_eq!(rows[0]["idempotencyKey"], format!("action:{}", action.id));
    assert_eq!(rows[0]["payload"]["number"], 7);
    assert_eq!(
        rows[0]["payload"]["body"],
        "这个失败是缓存没有命中导致的，已经修好。"
    );

    drop(consumer);
    cleanup(state).await;
}

#[tokio::test]
async fn a_comment_needs_a_pull_request_url() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let (group, _) = team(&state, "personal", Vec::new()).await;
    let todo = service::create_todo(
        &state.store,
        CreateTodoParams {
            title: "给 PR 留言".into(),
            group_id: Some(group.id.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let session = launch(
        &state,
        json!({
            "todoId": todo.id,
            "agentId": state.store.settings("").await.unwrap().default_agent_id,
            "temporaryWorkspace": true,
        }),
    )
    .await
    .unwrap();
    let error = crate::agent_tools::request_approval(
        &state,
        agenta_protocol::RequestApprovalParams {
            session_id: session.id.clone(),
            title: "评论 PR".into(),
            detail: "链接写错了".into(),
            action: ApprovalAction::GithubComment {
                url: "https://github.com/acme/agenta/issues/7".into(),
                body: "看这里".into(),
            },
        },
    )
    .await
    .unwrap_err();
    assert!(error.message.contains("PR 链接"), "{}", error.message);

    drop(consumer);
    cleanup(state).await;
}
