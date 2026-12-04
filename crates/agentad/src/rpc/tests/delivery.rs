use super::*;
use agenta_protocol::{
    Agent, Delivery, DeliveryDestination, DeliveryState, RequestApprovalParams, SourceKind, SourceRef,
};
use agenta_source::SourceEvent;

mod topics;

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

async fn bound_group_bot(state: &AppState) -> Agent {
    let (group, _) = team(state, "personal", Vec::new()).await;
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
    agent
}

fn group_event(agent: &Agent, message_id: &str, body: &str) -> SourceEvent {
    serde_json::from_value(json!({
        "source": "lark", "externalId": message_id,
        "title": body, "body": body,
        "sender": "ou_owner", "chatId": "oc_1", "chatType": "group",
        "botAgentId": agent.id, "profile": "bot-a",
        "mentions": ["Test Bot"], "labels": [], "receivedAt": Utc::now(),
        "raw": {
            "sender_type": "user", "message_type": "text",
            "mentions": [{"key": "@_user_1", "id": "ou_bot", "name": "Test Bot"}],
        },
    }))
    .unwrap()
}

async fn ingest_todo(state: &AppState, event: SourceEvent) -> Todo {
    let message_id = event.external_id.clone();
    crate::sources::deliver(state, event).await.unwrap();
    state
        .store
        .list_todos()
        .await
        .unwrap()
        .into_iter()
        .find(|todo| {
            todo.source
                .as_ref()
                .and_then(|source| source.external_id.as_deref())
                == Some(&message_id)
        })
        .unwrap()
}

async fn launch_for_reply(state: &AppState, agent: &Agent, todo: &Todo) -> Session {
    launch(
        state,
        json!({
            "todoId": todo.id, "agentId": agent.id, "temporaryWorkspace": true,
        }),
    )
    .await
    .unwrap()
}

fn reply_params(session: &Session, text: &str) -> RequestApprovalParams {
    RequestApprovalParams {
        session_id: session.id.clone(),
        title: text.into(),
        detail: "最终结果".into(),
        action: ApprovalAction::LarkReply { text: text.into() },
    }
}

async fn request_reply(
    state: &AppState,
    session: &Session,
    text: &str,
) -> Result<PendingAction, RpcError> {
    crate::agent_tools::request_approval(state, reply_params(session, text)).await
}

fn enable_auto_result(agent: &mut Agent, enabled: bool) {
    agent
        .bot
        .as_mut()
        .unwrap()
        .group_trigger
        .as_mut()
        .unwrap()
        .auto_reply_result = enabled;
}

async fn result_deliveries(state: &AppState) -> Vec<Delivery> {
    agenta_core::outbox::list(&state.store, 100)
        .await
        .unwrap()
        .into_iter()
        .filter(|delivery| delivery.kind == "lark_reply")
        .collect()
}

#[tokio::test]
async fn approving_a_group_reply_queues_it_for_the_original_message() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let agent = bound_group_bot(&state).await;
    let event = group_event(&agent, "om_1", "@Test Bot /todo 回复飞书");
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
    assert!(result_deliveries(&state).await.is_empty());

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
    let rows: Vec<_> = deliveries.as_array().unwrap().iter()
        .filter(|row| row["kind"] == "lark_reply").collect();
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
async fn group_result_authorizes_once_and_uses_the_persisted_target() {
    let (mut state, _events) = fixture_with_events().await;
    let mut agent = bound_group_bot(&state).await;
    enable_auto_result(&mut agent, true);
    let (group, _) = team(&state, "execution group", Vec::new()).await;
    let bot = agent.bot.as_mut().unwrap();
    bot.route_to = BotRoute::Group;
    bot.group_id = Some(group.id.clone());
    state.store.save_agent(&agent).await.unwrap();
    let event = group_event(&agent, "om_original", "@Test Bot /do 原任务");
    let mut todo = ingest_todo(&state, event.clone()).await;
    crate::sources::deliver(&state, event).await.unwrap();
    assert_eq!(state.store.count("todo").await.unwrap(), 1);
    assert_eq!(todo.group_id.as_ref(), Some(&group.id));
    let executor = state
        .store
        .get_agent(&group.lead_agent_id)
        .await
        .unwrap()
        .unwrap();
    let session = launch_for_reply(&state, &executor, &todo).await;
    todo = state.store.get_todo(&todo.id).await.unwrap().unwrap();
    let mut changed_source = todo.source.clone().unwrap();
    changed_source.detail = Some(
        json!({
            "messageId": "om_forged", "profile": "other-bot", "chatType": "p2p",
        })
        .to_string(),
    );
    todo.source = Some(changed_source);
    state.store.save_todo(&todo).await.unwrap();

    assert!(result_deliveries(&state).await.is_empty());
    sqlx::query(
        "CREATE TRIGGER fail_reply BEFORE INSERT ON deliveries
                 BEGIN SELECT RAISE(ABORT, 'test rollback'); END",
    )
    .execute(state.store.pool())
    .await
    .unwrap();
    assert!(request_reply(&state, &session, "第一次提交").await.is_err());
    assert!(agenta_core::actions::list_for_todo(&state.store, &todo.id)
        .await
        .unwrap()
        .is_empty());
    sqlx::query("DROP TRIGGER fail_reply")
        .execute(state.store.pool())
        .await
        .unwrap();

    let (first, second) = tokio::join!(
        request_reply(&state, &session, "已完成"),
        request_reply(&state, &session, "重试的结果")
    );
    let first = first.unwrap();
    let second = second.unwrap();
    assert_eq!(first.id, second.id);
    assert!(first.auto_authorized);
    assert_eq!(first.status, PendingActionStatus::Approved);
    assert_eq!(
        state
            .store
            .get_todo(&todo.id)
            .await
            .unwrap()
            .unwrap()
            .status,
        todo.status
    );
    let deliveries = result_deliveries(&state).await;
    assert_eq!(deliveries.len(), 1);
    let delivery = &deliveries[0];
    assert_eq!(delivery.destination, DeliveryDestination::Lark);
    assert_eq!(delivery.target, "om_original");
    assert_eq!(delivery.payload["profile"], "bot-a");
    assert_eq!(delivery.payload["messageId"], "om_original");
    assert_eq!(delivery.payload["replyInThread"], true);
    assert_eq!(delivery.payload["actionId"], first.id);
    let ApprovalAction::LarkReply { text } = first.action else {
        panic!("expected a reply")
    };
    assert_eq!(delivery.payload["text"], text);

    state.store = Store::open(&state.home.join("agenta.db")).await.unwrap();
    assert_eq!(
        request_reply(&state, &session, "重启后再提交")
            .await
            .unwrap()
            .id,
        first.id
    );
    let review = crate::agent_tools::request_approval(
        &state,
        RequestApprovalParams {
            action: ApprovalAction::TodoComplete,
            ..reply_params(&session, "请求验收")
        },
    )
    .await
    .unwrap();
    assert_eq!(review.status, PendingActionStatus::Pending);
    assert!(!review.auto_authorized);
    let comment = crate::agent_tools::request_approval(
        &state,
        RequestApprovalParams {
            action: ApprovalAction::GithubComment {
                url: "https://github.com/acme/agenta/pull/42".into(),
                body: "结果".into(),
            },
            ..reply_params(&session, "提交评论")
        },
    )
    .await
    .unwrap();
    assert_eq!(comment.status, PendingActionStatus::Pending);
    assert!(!comment.auto_authorized);

    // Simulate an expired send lease. The worker settles the existing action
    // through its receipt path without contacting Lark.
    let now = Utc::now();
    let receipt = agenta_core::outbox::claim(&state.store, DeliveryDestination::Lark, now)
        .await.unwrap().unwrap();
    assert_eq!(receipt.kind, "lark_topic_reply");
    agenta_core::outbox::mark_sent(&state.store, &receipt.id, "stub receipt").await.unwrap();
    let claimed = agenta_core::outbox::claim(&state.store, DeliveryDestination::Lark, now)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(claimed.id, delivery.id);
    crate::delivery::tick(&state, now + chrono::Duration::minutes(5))
        .await
        .unwrap();
    let settled = request_reply(&state, &session, "投递失败后再提交")
        .await
        .unwrap();
    assert_eq!(settled.id, first.id);
    assert!(settled.auto_authorized);
    assert_eq!(settled.status, PendingActionStatus::Failed);
    assert!(settled.result.unwrap().contains("结果未知"));
    assert_eq!(
        result_deliveries(&state).await.len(),
        1
    );
    assert_eq!(
        agenta_core::actions::pending_for_todo(&state.store, &todo.id)
            .await
            .unwrap()
            .len(),
        2
    );

    cleanup(state).await;
}

#[tokio::test]
async fn auto_result_requires_an_enabled_group_start_and_current_binding() {
    let (state, _events) = fixture_with_events().await;
    let mut agent = bound_group_bot(&state).await;
    let start = "@Test Bot /do 任务";
    let off = ingest_todo(&state, group_event(&agent, "om_off", start)).await;
    enable_auto_result(&mut agent, true);
    state.store.save_agent(&agent).await.unwrap();
    let record = ingest_todo(
        &state,
        group_event(&agent, "om_record", "@Test Bot /todo 任务"),
    )
    .await;
    let mut dm = group_event(&agent, "om_dm", "/do 任务");
    dm.chat_type = Some("p2p".into());
    let dm = ingest_todo(&state, dm).await;
    crate::sources::deliver(
        &state,
        group_event(&agent, "om_inbox", "@Test Bot /inbox 任务"),
    )
    .await
    .unwrap();
    let inbox = state.store.list_inbox().await.unwrap().pop().unwrap();
    let converted = dispatch(
        &state,
        "inbox.act",
        Some(json!({"id": inbox.id, "action": "todo"})),
    )
    .await
    .unwrap();
    let converted = state
        .store
        .get_todo(converted["todoId"].as_str().unwrap())
        .await
        .unwrap()
        .unwrap();
    let mut wrong_chat = group_event(&agent, "om_other", start);
    wrong_chat.chat_id = Some("oc_other".into());
    crate::sources::deliver(&state, wrong_chat).await.unwrap();
    assert_eq!(state.store.count("todo").await.unwrap(), 4);

    let eligible = ingest_todo(&state, group_event(&agent, "om_eligible", start)).await;
    let forged = service::create_todo(
        &state.store,
        CreateTodoParams {
            title: "伪造来源".into(),
            source: eligible.source.clone(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    for todo in [off, record, dm, converted, forged] {
        let session = launch_for_reply(&state, &agent, &todo).await;
        let params = reply_params(&session, "最终结果");
        let action = crate::agent_tools::request_approval(&state, params.clone())
            .await
            .unwrap();
        assert_eq!(action.status, PendingActionStatus::Pending);
        assert!(!action.auto_authorized);
        assert!(agenta_core::actions::request(
            &state.store,
            &session.id,
            Some(&eligible.id),
            &params.title,
            &params.detail,
            &params.action,
            Utc::now(),
        )
        .await
        .is_err());
    }

    let rebound = ingest_todo(&state, group_event(&agent, "om_rebound", start)).await;
    let closed = ingest_todo(&state, group_event(&agent, "om_closed", start)).await;
    let original = agent.clone();
    enable_auto_result(&mut agent, false);
    state.store.save_agent(&agent).await.unwrap();
    let session = launch_for_reply(&state, &agent, &closed).await;
    let pending = crate::agent_tools::request_approval(&state, reply_params(&session, "关闭后"))
        .await
        .unwrap();
    assert_eq!(pending.status, PendingActionStatus::Pending);
    state.store.save_agent(&original).await.unwrap();
    let after_enable = ingest_todo(&state, group_event(&original, "om_after_enable", start)).await;
    let bot = agent.bot.as_mut().unwrap();
    *bot = original.bot.clone().unwrap();
    bot.owner_open_id = Some("ou_newowner".into());
    state.store.save_agent(&agent).await.unwrap();
    let session = launch_for_reply(&state, &agent, &after_enable).await;
    let pending = crate::agent_tools::request_approval(&state, reply_params(&session, "重绑后"))
        .await
        .unwrap();
    assert_eq!(pending.status, PendingActionStatus::Pending);
    state.store.save_agent(&original).await.unwrap();
    for todo in [eligible, rebound, after_enable] {
        let session = launch_for_reply(&state, &agent, &todo).await;
        let action =
            crate::agent_tools::request_approval(&state, reply_params(&session, "恢复配置后"))
                .await
                .unwrap();
        assert_eq!(action.status, PendingActionStatus::Pending);
        assert!(!action.auto_authorized);
    }
    assert!(result_deliveries(&state).await.is_empty());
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
