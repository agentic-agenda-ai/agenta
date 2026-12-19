use super::*;
use crate::scheduler;
use agenta_protocol::{ChiefReviewStatus, PendingActionStatus};

async fn setup_chief_profile(state: &AppState) -> (Agent, Group) {
    let mut chief = service::default_agent(RuntimeKind::Fake, "fake-smart", Effort::Medium, "总管");
    chief.id = new_id();
    let worker = service::default_agent(RuntimeKind::Fake, "fake-smart", Effort::Medium, "研发");
    let mut group = service::default_group(&worker.id);
    group.name = "工程组".to_string();
    let lead = service::default_membership(&worker.id, &group.id);
    state.store.save_agent(&chief).await.unwrap();
    state.store.save_agent(&worker).await.unwrap();
    state.store.save_group(&group).await.unwrap();
    state.store.save_membership(&lead).await.unwrap();

    let mut settings = state
        .store
        .settings(&state.home.to_string_lossy())
        .await
        .unwrap();
    settings.onboarded = true;
    settings.default_agent_id = Some(chief.id.clone());
    settings.default_group_id = Some(group.id.clone());
    settings.router_agent_id = Some(chief.id.clone());
    settings.chief_review = true;
    state.store.save_settings(&settings).await.unwrap();
    (chief, group)
}

async fn create_todo_session(
    state: &AppState,
    updates: &mut broadcast::Receiver<ServerEvent>,
    group: &Group,
    title: &str,
    done_when: &str,
    parent_id: Option<&str>,
) -> (Todo, Session) {
    let mut todo = Todo::new(title);
    todo.group_id = Some(group.id.clone());
    todo.done_when = done_when.to_string();
    todo.done_when_revision = Some(new_id());
    todo.parent_id = parent_id.map(str::to_string);
    todo.status = TodoStatus::InProgress;
    state.store.save_todo(&todo).await.unwrap();

    let session = launch(
        state,
        json!({"todoId": todo.id, "initialPrompt": "开始处理任务"}),
    )
    .await
    .unwrap();
    let session = wait_for_input(updates, &session.id).await;
    (todo, session)
}

async fn submit_complete(
    state: &AppState,
    session: &Session,
    title: &str,
    detail: &str,
) -> PendingAction {
    serde_json::from_value(
        dispatch(
            state,
            "approval.request",
            Some(json!({
                "sessionId": session.id,
                "title": title,
                "detail": detail,
                "action": {"kind": "todoComplete"},
            })),
        )
        .await
        .unwrap(),
    )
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

#[tokio::test]
async fn replacing_a_backlog_keeps_only_the_current_chief_review_live() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut updates = state.broadcast_tx.subscribe();
    let (_, group) = setup_chief_profile(&state).await;
    let (todo, session) = create_todo_session(
        &state, &mut updates, &group, "滚动交付", "所有单测通过", None,
    ).await;
    let old = submit_complete(&state, &session, "旧版", "待初审").await;
    let late_pass = crate::chief_review::deferred_pass(&state).await;
    // Simulate older builds which allowed three outstanding submissions.
    for id in ["legacy-1", "legacy-2"] {
        sqlx::query(
            "INSERT INTO pending_actions(id,session_id,todo_id,title,detail,action,status,created_at)
             SELECT ?,session_id,todo_id,title,detail,action,status,created_at FROM pending_actions WHERE id=?",
        ).bind(id).bind(&old.id).execute(state.store.pool()).await.unwrap();
    }
    assert_eq!(agenta_core::actions::pending_for_todo(&state.store, &todo.id).await.unwrap().len(), 3);
    let new = submit_complete(&state, &session, "新版", "已验证").await;
    late_pass.await;
    let pending = agenta_core::actions::pending_for_todo(&state.store, &todo.id).await.unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].id, new.id);
    assert_eq!(pending[0].chief_review.as_ref().unwrap().status, ChiefReviewStatus::Pending);
    let replaced = agenta_core::actions::get(&state.store, &old.id).await.unwrap().unwrap();
    assert_eq!(replaced.status, PendingActionStatus::Superseded);
    assert_ne!(replaced.chief_review.unwrap().status, ChiefReviewStatus::Passed);
    let queued: Vec<String> = sqlx::query_scalar(
        "SELECT key FROM event_queue WHERE kind='chief_review' AND state IN ('ready','leased')",
    ).fetch_all(state.store.pool()).await.unwrap();
    assert_eq!(queued, [format!("chief_review:{}", new.id)]);
    let stale = agenta_core::actions::set_chief_review(
        &state.store, &old.id, old.chief_review.as_ref().unwrap(), true, Utc::now(),
    ).await.unwrap();
    assert!(stale.is_none());
    consumer.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn chief_review_auto_rejects_wakes_worker_and_passes_second_round() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut updates = state.broadcast_tx.subscribe();
    let (chief, group) = setup_chief_profile(&state).await;
    let (todo, session) = create_todo_session(
        &state,
        &mut updates,
        &group,
        "修复超时问题",
        "所有单测通过 [FAKE_CHIEF_REJECT_ONCE]",
        None,
    )
    .await;

    // Round 1 submission stays in progress during pre-review and never disturbs NeedsMe.
    let action1 = submit_complete(&state, &session, "交付第 1 版", "改了超时配置").await;
    assert_eq!(action1.status, PendingActionStatus::Pending);
    let review1 = action1.chief_review.expect("chief_review should be attached");
    assert_eq!(review1.status, ChiefReviewStatus::Pending);
    assert_eq!(review1.round, 1);
    assert_eq!(review1.agent_id, chief.id);
    assert_eq!(
        state.store.get_todo(&todo.id).await.unwrap().unwrap().status,
        TodoStatus::InProgress
    );

    // Run chief_review -> rejects Round 1 and enqueues worker callback.
    assert!(scheduler::deliver_next_for_test(&state).await.unwrap());
    let stored1 = agenta_core::actions::get(&state.store, &action1.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(stored1.status, PendingActionStatus::Rejected);
    assert_eq!(
        stored1.chief_review.as_ref().unwrap().status,
        ChiefReviewStatus::Rejected
    );
    assert_eq!(
        state.store.get_todo(&todo.id).await.unwrap().unwrap().status,
        TodoStatus::InProgress
    );

    // Deliver approval callback to worker session.
    assert!(scheduler::deliver_next_for_test(&state).await.unwrap());
    wait_for_callback(&mut updates, &session, "总管初审意见").await;

    // Round 2 resubmission -> passes pre-review -> lands in NeedsMe with checklist.
    let action2 = submit_complete(&state, &session, "交付第 2 版", "已补齐单测日志").await;
    assert_eq!(action2.chief_review.as_ref().unwrap().round, 2);
    assert!(scheduler::deliver_next_for_test(&state).await.unwrap());

    let stored2 = agenta_core::actions::get(&state.store, &action2.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(stored2.status, PendingActionStatus::Pending);
    let review2 = stored2.chief_review.unwrap();
    assert_eq!(review2.status, ChiefReviewStatus::Passed);
    assert_eq!(review2.round, 2);
    assert!(!review2.checks.is_empty());

    let todo_after = state.store.get_todo(&todo.id).await.unwrap().unwrap();
    assert_eq!(todo_after.status, TodoStatus::NeedsMe);
    assert!(todo_after
        .needs_me_reason
        .as_deref()
        .is_some_and(|r| r.contains("交付第 2 版")));

    consumer.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn chief_review_escalates_when_max_rounds_reached() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut updates = state.broadcast_tx.subscribe();
    let (_, group) = setup_chief_profile(&state).await;
    let (todo, session) = create_todo_session(
        &state,
        &mut updates,
        &group,
        "顽固缺项任务",
        "必须通过审查 [FAKE_CHIEF_ALWAYS_REJECT]",
        None,
    )
    .await;

    // Round 1 -> auto-rejected + woken.
    let action1 = submit_complete(&state, &session, "提交 1", "初稿").await;
    assert!(scheduler::deliver_next_for_test(&state).await.unwrap());
    assert_eq!(
        agenta_core::actions::get(&state.store, &action1.id)
            .await
            .unwrap()
            .unwrap()
            .chief_review
            .unwrap()
            .status,
        ChiefReviewStatus::Rejected
    );
    assert!(scheduler::deliver_next_for_test(&state).await.unwrap());
    wait_for_callback(&mut updates, &session, "总管初审意见").await;

    // Round 2 -> still rejected -> hits max_rounds(2), so Escalated to NeedsMe!
    let action2 = submit_complete(&state, &session, "提交 2", "再试").await;
    assert_eq!(action2.chief_review.as_ref().unwrap().round, 2);
    assert!(scheduler::deliver_next_for_test(&state).await.unwrap());

    let stored2 = agenta_core::actions::get(&state.store, &action2.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(stored2.status, PendingActionStatus::Pending);
    assert_eq!(stored2.chief_review.unwrap().status, ChiefReviewStatus::Escalated);
    assert_eq!(
        state.store.get_todo(&todo.id).await.unwrap().unwrap().status,
        TodoStatus::NeedsMe
    );

    consumer.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn chief_review_fails_open_on_invalid_output() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut updates = state.broadcast_tx.subscribe();
    let (_, group) = setup_chief_profile(&state).await;
    let (todo, session) = create_todo_session(
        &state,
        &mut updates,
        &group,
        "格式异常测试",
        "输出严格格式 [FAKE_CHIEF_INVALID_JSON]",
        None,
    )
    .await;

    let action = submit_complete(&state, &session, "提交验收", "交付内容").await;
    assert!(scheduler::deliver_next_for_test(&state).await.unwrap());

    let stored = agenta_core::actions::get(&state.store, &action.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(stored.status, PendingActionStatus::Pending);
    assert_eq!(stored.chief_review.unwrap().status, ChiefReviewStatus::Failed);
    assert_eq!(
        state.store.get_todo(&todo.id).await.unwrap().unwrap().status,
        TodoStatus::NeedsMe
    );

    consumer.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn chief_review_bypasses_when_disabled_empty_criteria_or_child_todo() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut updates = state.broadcast_tx.subscribe();
    let (_, group) = setup_chief_profile(&state).await;

    // Case 1: empty done_when -> bypasses pre-review directly to NeedsMe.
    let (empty_todo, empty_session) =
        create_todo_session(&state, &mut updates, &group, "无标准 Todo", "   ", None).await;
    let a1 = submit_complete(&state, &empty_session, "无标准提交", "完成").await;
    assert!(a1.chief_review.is_none());
    assert_eq!(
        state
            .store
            .get_todo(&empty_todo.id)
            .await
            .unwrap()
            .unwrap()
            .status,
        TodoStatus::NeedsMe
    );

    // Case 2: child Todo -> bypasses pre-review (delegated children report to lead).
    let (child_todo, child_session) = create_todo_session(
        &state,
        &mut updates,
        &group,
        "子 Todo",
        "完成子任务",
        Some(&empty_todo.id),
    )
    .await;
    let a2 = submit_complete(&state, &child_session, "子任务交付", "完成").await;
    assert!(a2.chief_review.is_none());
    assert_eq!(
        state
            .store
            .get_todo(&child_todo.id)
            .await
            .unwrap()
            .unwrap()
            .status,
        TodoStatus::NeedsMe
    );

    // Case 3: disabled in settings -> bypasses pre-review.
    dispatch(&state, "settings.update", Some(json!({"chiefReview": false})))
        .await
        .unwrap();
    let (off_todo, off_session) = create_todo_session(
        &state,
        &mut updates,
        &group,
        "关闭初审",
        "有标准但关闭",
        None,
    )
    .await;
    let a3 = submit_complete(&state, &off_session, "直接提交", "完成").await;
    assert!(a3.chief_review.is_none());
    assert_eq!(
        state
            .store
            .get_todo(&off_todo.id)
            .await
            .unwrap()
            .unwrap()
            .status,
        TodoStatus::NeedsMe
    );

    consumer.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn user_manual_override_and_criteria_drift_are_handled_safely() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut updates = state.broadcast_tx.subscribe();
    let (_, group) = setup_chief_profile(&state).await;

    // 1. User manually approves while chief_review is still Pending -> marks Done and review event becomes no-op.
    let (todo_override, session_override) = create_todo_session(
        &state,
        &mut updates,
        &group,
        "人工提前验收",
        "确认完成",
        None,
    )
    .await;
    let pending_action = submit_complete(&state, &session_override, "提前提交", "ok").await;
    assert_eq!(
        pending_action.chief_review.as_ref().unwrap().status,
        ChiefReviewStatus::Pending
    );
    dispatch(
        &state,
        "approval.resolve",
        Some(json!({"id": pending_action.id, "decision": "approve"})),
    )
    .await
    .unwrap();
    assert_eq!(
        state
            .store
            .get_todo(&todo_override.id)
            .await
            .unwrap()
            .unwrap()
            .status,
        TodoStatus::Done
    );
    assert!(scheduler::deliver_next_for_test(&state).await.unwrap());
    assert!(!scheduler::deliver_next_for_test(&state).await.unwrap());
    assert_eq!(
        state
            .store
            .get_todo(&todo_override.id)
            .await
            .unwrap()
            .unwrap()
            .status,
        TodoStatus::Done
    );

    // 2. Criteria edited while chief_review is Running -> drift escalates to NeedsMe as Failed.
    let (todo_drift, session_drift) = create_todo_session(
        &state,
        &mut updates,
        &group,
        "标准变更测试",
        "原始完成标准",
        None,
    )
    .await;
    let drift_action = submit_complete(&state, &session_drift, "按旧标准提交", "ok").await;
    let late_pass = crate::chief_review::deferred_pass(&state).await;
    dispatch(
        &state,
        "todo.update",
        Some(json!({"id": todo_drift.id, "doneWhen": "新增的严格验收标准"})),
    )
    .await
    .unwrap();
    late_pass.await;
    let stored_drift = agenta_core::actions::get(&state.store, &drift_action.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(stored_drift.status, PendingActionStatus::Pending);
    let review = stored_drift.chief_review.unwrap();
    assert_eq!(review.status, ChiefReviewStatus::Failed);
    assert!(review.summary.contains("变更"));
    assert_eq!(
        state
            .store
            .get_todo(&todo_drift.id)
            .await
            .unwrap()
            .unwrap()
            .status,
        TodoStatus::NeedsMe
    );

    consumer.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn chief_review_conflicts_keep_evidence_and_never_wake_the_worker() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut updates = state.broadcast_tx.subscribe();
    let (_, group) = setup_chief_profile(&state).await;
    let (todo, session) = create_todo_session(
        &state,
        &mut updates,
        &group,
        "审核冲突",
        "编译和回归测试通过",
        None,
    )
    .await;

    for (prompt, reason) in [
        ("[FAKE_CHIEF_PASS_CONFLICT]", "第 2 项「回归测试」未通过"),
        ("[FAKE_CHIEF_REJECT_CONFLICT]", "检查项全部通过"),
        ("[FAKE_CHIEF_NO_CHECKS]", "缺少检查清单"),
    ] {
        let action = submit_complete(&state, &session, "请验收", prompt).await;
        assert!(scheduler::deliver_next_for_test(&state).await.unwrap());
        let stored = agenta_core::actions::get(&state.store, &action.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stored.status, PendingActionStatus::Pending);
        let review = stored.chief_review.unwrap();
        assert_eq!(review.round, 1);
        assert_eq!(review.status, ChiefReviewStatus::Failed);
        assert!(review.summary.contains(reason), "{}", review.summary);
        if prompt == "[FAKE_CHIEF_PASS_CONFLICT]" {
            assert_eq!(review.checks[1].criterion, "回归测试");
            assert_eq!(review.checks[1].note.as_deref(), Some("有一条失败"));
            assert!(!review.checks[1].passed);
        }
        assert_eq!(
            state
                .store
                .get_todo(&todo.id)
                .await
                .unwrap()
                .unwrap()
                .status,
            TodoStatus::NeedsMe
        );
        assert!(!scheduler::deliver_next_for_test(&state).await.unwrap());
    }
    consumer.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn chief_review_checks_trimmed_unicode_length_before_starting_runtime() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut updates = state.broadcast_tx.subscribe();
    let (_, group) = setup_chief_profile(&state).await;
    for length in [2000, 2001] {
        let criteria = format!("  {}尾  ", "验".repeat(length - 1));
        let (todo, session) =
            create_todo_session(&state, &mut updates, &group, "完整标准", &criteria, None).await;
        let action = submit_complete(&state, &session, "请验收", "已完成").await;
        let mut changes = state.broadcast_tx.subscribe();
        assert!(scheduler::deliver_next_for_test(&state).await.unwrap());
        let mut ran = false;
        while let Ok(change) = changes.try_recv() {
            if let ServerEvent::PendingActionUpserted { action: update } = change {
                ran |= update.id == action.id
                    && update
                        .chief_review
                        .is_some_and(|r| r.status == ChiefReviewStatus::Running);
            }
        }
        assert_eq!(ran, length == 2000);
        let stored = agenta_core::actions::get(&state.store, &action.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stored.status, PendingActionStatus::Pending);
        assert_eq!(stored.completion_snapshot.unwrap().done_when, criteria);
        assert_eq!(
            state
                .store
                .get_todo(&todo.id)
                .await
                .unwrap()
                .unwrap()
                .status,
            TodoStatus::NeedsMe
        );
        let review = stored.chief_review.unwrap();
        if length == 2000 {
            assert_eq!(review.status, ChiefReviewStatus::Passed);
            assert!(!review.checks.is_empty());
        } else {
            assert_eq!(review.status, ChiefReviewStatus::Failed);
            assert!(review.summary.contains("2001") && review.summary.contains("2000"));
            assert!(!scheduler::deliver_next_for_test(&state).await.unwrap());
        }
    }
    consumer.abort();
    cleanup(state).await;
}
