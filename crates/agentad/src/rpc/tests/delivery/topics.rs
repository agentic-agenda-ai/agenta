use super::*;
use agenta_core::outbox;
use std::os::unix::fs::PermissionsExt;

fn reply_event(agent: &Agent, id: &str, root: &str, body: &str) -> SourceEvent {
    let mut event = group_event(agent, id, body);
    // Compact CLI events can report a root and parent with a blank thread ID.
    event.raw["root_id"] = json!(root);
    event.raw["reply_to"] = json!(root);
    event.raw["thread_id"] = json!("");
    event
}

async fn feed(state: &AppState, event: SourceEvent) {
    let _update = state.session_updates.lock().await;
    crate::sources::deliver(state, event).await.unwrap();
}

async fn receipt(state: &AppState, id: &str) -> Delivery {
    let rows: Vec<_> = outbox::list(&state.store, 100)
        .await
        .unwrap()
        .into_iter()
        .filter(|row| row.kind == "lark_topic_reply" && row.target == id)
        .collect();
    assert_eq!(rows.len(), 1, "{id}");
    rows.into_iter().next().unwrap()
}

async fn assert_reply(state: &AppState, id: &str, substring: &str) {
    let row = receipt(state, id).await;
    let text = row.payload["text"].as_str().unwrap();
    assert!(text.contains(substring), "{text:?} missing {substring:?}");
}

#[tokio::test]
async fn topic_record_receipt_is_atomic_and_recovers_without_starting_a_session() {
    let (mut state, _) = fixture_with_events().await;
    let agent = bound_group_bot(&state).await;
    let record = reply_event(
        &agent,
        "om_record",
        "om_old_thread",
        "@Test Bot /todo 记录一个问题",
    );
    sqlx::query(
        "CREATE TRIGGER fail_receipt BEFORE INSERT ON deliveries
         BEGIN SELECT RAISE(ABORT, 'simulated outbox failure'); END",
    )
    .execute(state.store.pool())
    .await
    .unwrap();
    assert!(crate::sources::deliver(&state, record.clone())
        .await
        .is_err());
    assert_eq!(state.store.count("todo").await.unwrap(), 0);
    sqlx::query("DROP TRIGGER fail_receipt")
        .execute(state.store.pool())
        .await
        .unwrap();

    let todo = ingest_todo(&state, record.clone()).await;
    assert_eq!(todo.status, TodoStatus::Ready);
    assert!(!crate::scheduler::deliver_next_for_test(&state)
        .await
        .unwrap());
    state.store.pool().close().await;
    state.store = Store::open(&state.home.join("agenta.db")).await.unwrap();
    feed(&state, record).await;
    feed(
        &state,
        reply_event(&agent, "om_status", "om_old_thread", "@Test Bot /status"),
    )
    .await;
    assert_reply(&state, "om_status", "暂无会话").await;
    assert_eq!(state.store.count("todo").await.unwrap(), 1);
    assert_eq!(state.store.count("session").await.unwrap(), 0);

    let row = receipt(&state, "om_record").await;
    assert_eq!(row.state, DeliveryState::Pending);
    assert_eq!(row.payload["replyInThread"], true);
    assert_reply(
        &state,
        "om_record",
        &format!(
            "记录一个问题」· 待开始\nAgenta → 全部 Todo，搜索标题或 ID {}",
            todo.id
        ),
    )
    .await;

    let stub = state.home.join("lark-cli-stub");
    let log = state.home.join("lark-cli-stub.args");
    tokio::fs::write(
        &stub,
        "#!/bin/sh\nprintf '%s\\n' \"$@\" >> \"$0.args\"\nexit 1\n",
    )
    .await
    .unwrap();
    tokio::fs::set_permissions(&stub, std::fs::Permissions::from_mode(0o700))
        .await
        .unwrap();
    assert!(crate::delivery::send_topic_reply(&state, &row, &stub)
        .await
        .is_err());
    let args = tokio::fs::read_to_string(&log).await.unwrap();
    assert_eq!(args.matches("+messages-reply\n").count(), 1);
    assert!(args.contains("--profile\nbot-a\nim\n+messages-reply\n--message-id\nom_record\n"));
    assert!(args.contains(&format!(
        "--reply-in-thread\n--idempotency-key\n{}\n",
        row.id
    )));

    let mut rebound = agent;
    rebound.bot.as_mut().unwrap().owner_open_id = Some("ou_new_owner".into());
    state.store.save_agent(&rebound).await.unwrap();
    assert!(crate::delivery::send_topic_reply(&state, &row, &stub)
        .await
        .unwrap_err()
        .to_string()
        .contains("绑定已变更"));
    assert_eq!(tokio::fs::read_to_string(log).await.unwrap(), args);
    cleanup(state).await;
}

#[tokio::test]
async fn start_record_status_queue_stop_and_restart_stay_on_the_original_todo() {
    let (mut state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut updates = state.broadcast_tx.subscribe();
    let agent = bound_group_bot(&state).await;
    let start = group_event(&agent, "om_start", "@Test Bot /do 原开发任务");
    let original = ingest_todo(&state, start.clone()).await;
    feed(&state, start).await;
    assert_reply(&state, "om_start", "已排队启动").await;
    assert!(crate::scheduler::deliver_next_for_test(&state)
        .await
        .unwrap());
    let session = state
        .store
        .sessions_for_todo(&original.id)
        .await
        .unwrap()
        .pop()
        .unwrap();

    let other = ingest_todo(
        &state,
        group_event(&agent, "om_other", "@Test Bot /do 另一个任务"),
    )
    .await;
    assert!(crate::scheduler::deliver_next_for_test(&state)
        .await
        .unwrap());
    let other_session = state
        .store
        .sessions_for_todo(&other.id)
        .await
        .unwrap()
        .pop()
        .unwrap();

    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        let mut waiting = std::collections::HashSet::new();
        while waiting.len() < 2 {
            if let ServerEvent::SessionUpserted { session: updated } = updates.recv().await.unwrap()
            {
                if updated.status == SessionStatus::WaitingApproval {
                    waiting.insert(updated.id);
                }
            }
        }
    })
    .await
    .unwrap();

    let mut note = reply_event(&agent, "om_note", "om_start", "@Test Bot /todo 额外记录");
    note.raw["thread_id"] = json!("omt_dev");
    let record = ingest_todo(&state, note).await;
    assert_reply(&state, "om_note", &record.id).await;
    assert!(state
        .store
        .sessions_for_todo(&record.id)
        .await
        .unwrap()
        .is_empty());
    let topic = |id, body| reply_event(&agent, id, "om_start", body);
    let mut thread_only = group_event(&agent, "om_status", "@Test Bot /status");
    thread_only.raw["thread_id"] = json!("omt_dev");
    feed(&state, thread_only).await;
    assert_reply(&state, "om_status", "原开发任务").await;
    assert_reply(&state, "om_status", "等待运行时批准").await;
    feed(&state, topic("om_conflict", "@Test Bot /do 重启为另一任务")).await;
    assert_reply(&state, "om_conflict", "群主流单独发送 @Bot /do").await;

    let queued = topic("om_queued", "@Test Bot 保留在原会话的排队追问");
    sqlx::query(
        "CREATE TRIGGER fail_followup_receipt BEFORE INSERT ON deliveries
         BEGIN SELECT RAISE(ABORT, 'simulated outbox failure'); END",
    )
    .execute(state.store.pool())
    .await
    .unwrap();
    assert!(crate::sources::deliver(&state, queued.clone())
        .await
        .is_err());
    assert!(crate::conversation_queue::list(&state, &session.id)
        .await
        .unwrap()
        .messages
        .is_empty());
    sqlx::query("DROP TRIGGER fail_followup_receipt")
        .execute(state.store.pool())
        .await
        .unwrap();
    feed(&state, queued.clone()).await;
    feed(&state, queued.clone()).await;
    assert_eq!(
        crate::conversation_queue::list(&state, &session.id)
            .await
            .unwrap()
            .messages
            .len(),
        1
    );
    let stop = topic("om_stop", "@Test Bot /stop");
    feed(&state, stop.clone()).await;
    assert_reply(&state, "om_stop", "待发消息队列已暂停").await;
    wait_for_input(&mut updates, &session.id).await;
    assert_eq!(
        state
            .store
            .get_session(&other_session.id)
            .await
            .unwrap()
            .unwrap()
            .status,
        SessionStatus::WaitingApproval
    );
    assert!(state
        .store
        .get_session(&session.id)
        .await
        .unwrap()
        .unwrap()
        .pending_approval
        .is_none());

    // Simulate losing the daemon and reopening the same DB with a new manager.
    state.runtime_manager.stop_all().await;
    consumer.abort();
    let _ = consumer.await;
    state.store.pool().close().await;
    state.store = Store::open(&state.home.join("agenta.db")).await.unwrap();
    let (tx, rx) = mpsc::unbounded_channel();
    state.runtime_manager =
        agenta_runtime::RuntimeManager::new(tx, state.home.join("runtimes/codex"));
    service::recover_active_sessions(&state.store)
        .await
        .unwrap();
    crate::conversation_queue::recover(&state).await.unwrap();
    let consumer = tokio::spawn(crate::events::consume(state.clone(), rx));
    let mut updates = state.broadcast_tx.subscribe();
    feed(&state, stop).await;
    feed(&state, queued).await;
    let held = crate::conversation_queue::list(&state, &session.id)
        .await
        .unwrap();
    assert!(held.paused);
    assert_eq!(held.messages.len(), 1);

    feed(
        &state,
        topic("om_continue", "@Test Bot 重启后继续原开发任务"),
    )
    .await;
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        let mut accepted = false;
        loop {
            match updates.recv().await.unwrap() {
                ServerEvent::SessionEvent { event }
                    if event.session_id == session.id
                        && event.kind == SessionEventKind::UserMessage =>
                {
                    assert_eq!(event.text.as_deref(), Some("重启后继续原开发任务"));
                    accepted = true;
                }
                ServerEvent::ConversationQueueChanged { session_id }
                    if accepted && session_id == session.id =>
                {
                    break
                }
                _ => {}
            }
        }
    })
    .await
    .unwrap();
    let held = crate::conversation_queue::list(&state, &session.id)
        .await
        .unwrap();
    assert!(held.paused);
    assert_eq!(held.messages.len(), 1);
    assert_eq!(state.store.count("session").await.unwrap(), 2);
    assert_eq!(state.store.count("todo").await.unwrap(), 3);
    consumer.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn controls_and_followups_require_a_scoped_topic_and_structured_bot_mention() {
    let (state, _) = fixture_with_events().await;
    let agent = bound_group_bot(&state).await;
    let original = ingest_todo(
        &state,
        group_event(&agent, "om_start", "@Test Bot /todo 隔离任务"),
    )
    .await;
    let mut literal = reply_event(&agent, "om_literal", "om_start", "@Test Bot /stop");
    literal.raw["mentions"] = json!([]);
    let mut visitor = reply_event(&agent, "om_visitor", "om_start", "@Test Bot /status");
    visitor.sender = Some("ou_visitor".into());
    let mut wrong_chat = reply_event(&agent, "om_wrong_chat", "om_start", "@Test Bot /status");
    wrong_chat.chat_id = Some("oc_wrong".into());
    for event in [literal, visitor, wrong_chat] {
        feed(&state, event).await;
    }
    assert_eq!(outbox::list(&state.store, 10).await.unwrap().len(), 1);
    for (id, body) in [
        ("om_status", "/status"),
        ("om_stop", "/stop"),
        ("om_followup", "随便问问"),
    ] {
        let event = reply_event(&agent, id, "om_unmapped", &format!("@Test Bot {body}"));
        feed(&state, event).await;
        assert_reply(&state, id, "没有可安全定位的 Todo").await;
    }
    let mut other_bot = agent.clone();
    other_bot.id = new_id();
    other_bot
        .bot
        .as_mut()
        .unwrap()
        .group_trigger
        .as_mut()
        .unwrap()
        .bot_open_id = "ou_other_bot".into();
    state.store.save_agent(&other_bot).await.unwrap();
    let mut event = reply_event(&other_bot, "om_other_bot", "om_start", "@Test Bot /status");
    event.raw["mentions"][0]["id"] = json!("ou_other_bot");
    feed(&state, event).await;
    assert_reply(&state, "om_other_bot", "没有可安全定位的 Todo").await;
    assert!(state
        .store
        .sessions_for_todo(&original.id)
        .await
        .unwrap()
        .is_empty());
    assert_eq!(state.store.count("todo").await.unwrap(), 1);
    cleanup(state).await;
}

async fn set_project(state: &AppState, agent: &mut Agent, target: Option<LarkProjectTarget>) {
    agent
        .bot
        .as_mut()
        .unwrap()
        .group_trigger
        .as_mut()
        .unwrap()
        .project = target;
    state.store.save_agent(agent).await.unwrap();
}

#[tokio::test]
async fn project_topic_rejects_other_groups_senders_and_unverified_topic_anchors() {
    let (mut state, _) = fixture_with_events().await;
    let mut agent = bound_group_bot(&state).await;
    let target = LarkProjectTarget {
        project_id: "missing-project".into(),
        space_id: None,
        topic_id: Some("om_expected".into()),
        agent_id: None,
    };
    let mut invalid = agent.bot.clone().unwrap();
    invalid.group_trigger.as_mut().unwrap().project = Some(target.clone());
    let error = dispatch(
        &state,
        "agent.updateBot",
        Some(json!({"agentId": agent.id, "bot": invalid})),
    )
    .await
    .unwrap_err();
    assert!(error.message.contains("项目不可用"));
    set_project(&state, &mut agent, Some(target)).await;

    let event = reply_event(
        &agent,
        "om_candidate",
        "om_expected",
        "@Test Bot /do 绑定目标已失效",
    );
    let mut other_sender = event.clone();
    other_sender.sender = Some("ou_other".into());
    let mut other_group = event.clone();
    other_group.chat_id = Some("oc_other".into());
    let mut other_topic = event.clone();
    other_topic.raw["root_id"] = json!("om_other");
    let mut parent_only = event.clone();
    parent_only.raw["root_id"] = Value::Null;
    for ignored in [other_sender, other_group, other_topic, parent_only] {
        feed(&state, ignored).await;
    }
    assert_eq!(state.store.count("inbox").await.unwrap(), 0);
    assert!(outbox::list(&state.store, 100).await.unwrap().is_empty());

    feed(&state, event.clone()).await;
    state.store = Store::open(&state.home.join("agenta.db")).await.unwrap();
    feed(&state, event).await;
    assert_eq!(state.store.count("todo").await.unwrap(), 0);
    assert_eq!(state.store.count("inbox").await.unwrap(), 1);
    assert_reply(&state, "om_candidate", "绑定的项目或执行目标不可用").await;
    assert!(!crate::scheduler::deliver_next_for_test(&state)
        .await
        .unwrap());

    let queued = reply_event(
        &agent,
        "om_queued_before_rebind",
        "om_expected",
        "@Test Bot /do 不应转入旧路由",
    );
    crate::sources::enqueue_event(&state.store, &queued)
        .await
        .unwrap();
    set_project(&state, &mut agent, None).await;
    assert!(crate::scheduler::deliver_next_for_test(&state)
        .await
        .unwrap());
    assert_eq!(state.store.count("todo").await.unwrap(), 0);
    assert_reply(&state, "om_queued_before_rebind", "项目绑定已变更").await;
    cleanup(state).await;
}

#[tokio::test]
async fn project_topic_personal_todos_keep_scope_and_auto_reply_is_revoked_on_rebind() {
    let (state, _) = fixture_with_events().await;
    let mut agent = bound_group_bot(&state).await;
    let workspace = workspace(&state, "project-workspace").await;
    let project: Project = serde_json::from_value(
        dispatch(
            &state,
            "project.create",
            Some(json!({
                "name": "Personal", "workspaceId": workspace.id,
            })),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    let options = dispatch(
        &state,
        "lark.projectOptions",
        Some(json!({
            "agentId": agent.id, "routeTo": "self_",
        })),
    )
    .await
    .unwrap();
    let option = options
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["projectId"] == project.id)
        .unwrap();
    assert!(option["spaceId"].is_null());
    assert_eq!(option["agents"].as_array().unwrap().len(), 1);
    assert_eq!(option["agents"][0]["id"], agent.id);
    let target = LarkProjectTarget {
        project_id: project.id.clone(),
        space_id: None,
        topic_id: None,
        agent_id: Some(agent.id.clone()),
    };
    enable_auto_result(&mut agent, true);
    set_project(&state, &mut agent, Some(target.clone())).await;
    let record = ingest_todo(
        &state,
        group_event(&agent, "om_record", "@Test Bot /todo 记下来"),
    )
    .await;
    assert_eq!(record.project_id.as_deref(), Some(project.id.as_str()));
    assert_eq!(record.status, TodoStatus::Unscheduled);
    assert_eq!(record.workspace_ids, [workspace.id.clone()]);
    let start = group_event(&agent, "om_start", "@Test Bot /do 检查构建");
    let todo = ingest_todo(&state, start.clone()).await;
    feed(&state, start).await;
    assert_eq!(state.store.count("todo").await.unwrap(), 2);
    assert_eq!(todo.project_id.as_deref(), Some(project.id.as_str()));
    assert_eq!(todo.assignee_agent_id.as_deref(), Some(agent.id.as_str()));
    assert!(crate::scheduler::deliver_next_for_test(&state)
        .await
        .unwrap());
    let session = state
        .store
        .sessions_for_todo(&todo.id)
        .await
        .unwrap()
        .pop()
        .unwrap();
    let approved = request_reply(&state, &session, "本次结果").await.unwrap();
    assert!(approved.auto_authorized);
    assert_eq!(result_deliveries(&state).await[0].target, "om_start");

    let revoked = ingest_todo(
        &state,
        group_event(&agent, "om_revoked", "@Test Bot /do 第二条"),
    )
    .await;
    let revocable = ingest_todo(
        &state,
        group_event(&agent, "om_queue", "@Test Bot /do 第三条"),
    )
    .await;
    let session = launch_for_reply(&state, &agent, &revoked).await;
    set_project(
        &state,
        &mut agent,
        Some(LarkProjectTarget {
            topic_id: Some("omt_changed".into()),
            ..target
        }),
    )
    .await;
    let pending = request_reply(&state, &session, "需人工批准").await.unwrap();
    assert_eq!(pending.status, PendingActionStatus::Pending);
    assert_eq!(result_deliveries(&state).await.len(), 1);
    while crate::scheduler::deliver_next_for_test(&state)
        .await
        .unwrap()
    {}
    assert!(state
        .store
        .sessions_for_todo(&revocable.id)
        .await
        .unwrap()
        .is_empty());
    cleanup(state).await;
}

#[tokio::test]
async fn project_topic_shared_capture_is_atomic_and_dispatches_only_to_the_project_worker() {
    use agenta_core::spaces;
    let (state, _) = fixture_with_events().await;
    let mut agent = bound_group_bot(&state).await;
    let space = spaces::create(&state.store, "Team").await.unwrap();
    let space_id = space.id;
    let get = || dispatch(&state, "space.get", Some(json!({"spaceId": space_id})));
    let initial = get().await.unwrap();
    let project = dispatch(
        &state,
        "space.projectCreate",
        Some(json!({
            "spaceId": space_id, "name": "Bound project",
        })),
    )
    .await
    .unwrap();
    let project_id = project["id"].as_str().unwrap().to_owned();
    let invitation = SpaceOperation::AgentInvite {
        project_id: Some(project_id.clone()),
    };
    let spaces::Reply::Invite { secret, .. } =
        spaces::operate(&state.store, &space_id, spaces::Access::Owner, invitation)
            .await
            .unwrap()
    else {
        panic!("expected an Agent invitation")
    };
    let accepted = spaces::redeem(
        &state.store,
        &space_id,
        &secret,
        spaces::Redemption::Agent(SpaceAgentAccept {
            name: "Fixture Worker".into(),
            runtime: RuntimeKind::Fake,
            project_id: Some(project_id.clone()),
        }),
    )
    .await
    .unwrap();
    let agent_id = accepted.agent_id.unwrap();
    let worker =
        |operation| spaces::worker(&state.store, &space_id, &accepted.credential, operation);
    worker(SpaceWorkerOperation::Heartbeat {
        run_id: None,
        lease_id: None,
        started: None,
    })
    .await
    .unwrap();
    let options = dispatch(
        &state,
        "lark.projectOptions",
        Some(json!({
            "agentId": agent.id, "routeTo": "self_",
        })),
    )
    .await
    .unwrap();
    let options = options.as_array().unwrap();
    let option = |id| {
        options
            .iter()
            .find(|option| option["spaceId"] == space_id && option["projectId"] == id)
            .unwrap()
    };
    assert_eq!(option(project_id.as_str())["agents"][0]["id"], agent_id);
    assert!(
        option(initial["defaultProjectId"].as_str().unwrap())["agents"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    let target = LarkProjectTarget {
        project_id: project_id.clone(),
        space_id: Some(space_id.clone()),
        topic_id: Some("om_sharedroot".into()),
        agent_id: None,
    };
    set_project(&state, &mut agent, Some(target.clone())).await;
    let record = reply_event(
        &agent,
        "om_record",
        "om_sharedroot",
        "@Test Bot /todo 记录共享问题",
    );
    sqlx::query("CREATE TRIGGER fail_receipt BEFORE INSERT ON deliveries BEGIN SELECT RAISE(ABORT, 'fixture'); END")
        .execute(state.store.pool()).await.unwrap();
    assert!(crate::sources::deliver(&state, record.clone())
        .await
        .is_err());
    assert!(get().await.unwrap()["todos"].as_array().unwrap().is_empty());
    sqlx::query("DROP TRIGGER fail_receipt")
        .execute(state.store.pool())
        .await
        .unwrap();
    feed(&state, record.clone()).await;
    feed(&state, record).await;
    let unassigned = reply_event(
        &agent,
        "om_unassigned",
        "om_sharedroot",
        "@Test Bot /do 暂无选定 Agent",
    );
    feed(&state, unassigned).await;
    assert_reply(&state, "om_unassigned", "待安排").await;
    let mismatched = LarkProjectTarget {
        project_id: initial["defaultProjectId"].as_str().unwrap().into(),
        agent_id: Some(agent_id.clone()),
        ..target.clone()
    };
    let mut bot = agent.bot.clone().unwrap();
    bot.group_trigger.as_mut().unwrap().project = Some(mismatched.clone());
    let error = dispatch(
        &state,
        "agent.updateBot",
        Some(json!({"agentId": agent.id, "bot": bot})),
    )
    .await
    .unwrap_err();
    assert!(error.message.contains("缺少项目授权"));
    set_project(&state, &mut agent, Some(mismatched)).await;
    feed(
        &state,
        reply_event(
            &agent,
            "om_other_project",
            "om_sharedroot",
            "@Test Bot /do 不能跨项目派工",
        ),
    )
    .await;
    assert_reply(&state, "om_other_project", "待安排").await;
    let snapshot = get().await.unwrap();
    assert_eq!(snapshot["todos"].as_array().unwrap().len(), 3);
    assert!(snapshot["runs"].as_array().unwrap().is_empty());

    set_project(
        &state,
        &mut agent,
        Some(LarkProjectTarget {
            agent_id: Some(agent_id.clone()),
            ..target
        }),
    )
    .await;
    let start = reply_event(
        &agent,
        "om_dispatch",
        "om_sharedroot",
        "@Test Bot /do 交给项目 Agent",
    );
    sqlx::query("CREATE TRIGGER fail_dispatch_receipt BEFORE INSERT ON deliveries BEGIN SELECT RAISE(ABORT, 'fixture'); END")
        .execute(state.store.pool()).await.unwrap();
    assert!(crate::sources::deliver(&state, start.clone())
        .await
        .is_err());
    let rolled_back = get().await.unwrap();
    assert_eq!(rolled_back["todos"].as_array().unwrap().len(), 3);
    assert!(rolled_back["runs"].as_array().unwrap().is_empty());
    sqlx::query("DROP TRIGGER fail_dispatch_receipt")
        .execute(state.store.pool())
        .await
        .unwrap();
    feed(&state, start.clone()).await;
    feed(&state, start).await;
    assert_reply(&state, "om_dispatch", "待接单").await;
    feed(
        &state,
        reply_event(&agent, "om_status", "om_sharedroot", "@Test Bot /status"),
    )
    .await;
    assert_reply(&state, "om_status", "待接单").await;
    feed(
        &state,
        reply_event(
            &agent,
            "om_conflict",
            "om_sharedroot",
            "@Test Bot /do 另一条请求",
        ),
    )
    .await;
    assert_reply(&state, "om_conflict", "交给项目 Agent").await;
    let snapshot = get().await.unwrap();
    let todos = snapshot["todos"].as_array().unwrap();
    assert_eq!(todos.len(), 4);
    assert_eq!(
        todos
            .iter()
            .filter(|todo| todo["projectId"] == project_id)
            .count(),
        3
    );
    assert_eq!(snapshot["runs"].as_array().unwrap().len(), 1);
    assert_eq!(snapshot["runs"][0]["agentId"], agent_id);
    assert_eq!(snapshot["runs"][0]["status"], "queued");
    let claimed = worker(SpaceWorkerOperation::Claim {
        project_id: Some(project_id.clone()),
        deferred_start: Some(true),
        followups: None,
    })
    .await
    .unwrap();
    assert_eq!(claimed["todoId"], snapshot["runs"][0]["todoId"]);
    assert_eq!(get().await.unwrap()["runs"][0]["awaitingStart"], true);
    dispatch(
        &state,
        "space.projectUpdate",
        Some(json!({"spaceId": space_id, "projectId": project_id, "archived": true})),
    )
    .await
    .unwrap();
    let options = dispatch(
        &state,
        "lark.projectOptions",
        Some(json!({"agentId": agent.id, "routeTo": "self_"})),
    )
    .await
    .unwrap();
    assert!(!options.as_array().unwrap().iter().any(|option| option["projectId"] == project_id));
    feed(
        &state,
        reply_event(&agent, "om_archived", "om_sharedroot", "@Test Bot /todo 已归档项目"),
    )
    .await;
    assert_eq!(get().await.unwrap()["todos"].as_array().unwrap().len(), 4);
    assert_eq!(state.store.count("todo").await.unwrap(), 0);
    assert_eq!(state.store.count("session").await.unwrap(), 0);
    cleanup(state).await;
}
