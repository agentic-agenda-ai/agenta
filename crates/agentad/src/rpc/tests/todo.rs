use super::*;

#[tokio::test]
async fn an_agent_todo_inherits_the_group_and_records_where_it_came_from() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let (group, _) = team(&state, "personal", Vec::new()).await;
    let parent = service::create_todo(
        &state.store,
        CreateTodoParams {
            title: "整理发布清单".into(),
            group_id: Some(group.id.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let session = launch(
        &state,
        json!({
            "todoId": parent.id,
            "agentId": state.store.settings("").await.unwrap().default_agent_id,
            "temporaryWorkspace": true,
        }),
    )
    .await
    .unwrap();

    let created = dispatch(
        &state,
        "todo.createFromSession",
        Some(json!({
            "sessionId": session.id,
            "title": "补充回滚步骤",
            "detail": "发布清单里缺回滚",
        })),
    )
    .await
    .unwrap();

    assert_eq!(created["title"], "补充回滚步骤");
    assert_eq!(created["groupId"], group.id);
    assert_eq!(created["description"], "发布清单里缺回滚");
    assert_eq!(created["source"]["kind"], "agent");
    // The parent Todo is the reason this exists; the session is the audit trail.
    assert_eq!(created["source"]["externalId"], parent.id);
    assert_eq!(created["source"]["detail"], session.id);
    // A finding waits for the person to schedule it.
    assert_eq!(created["status"], "ready");

    drop(consumer);
    cleanup(state).await;
}

#[tokio::test]
async fn an_agent_cannot_keep_opening_todos() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let (group, _) = team(&state, "personal", Vec::new()).await;
    let parent = service::create_todo(
        &state.store,
        CreateTodoParams {
            title: "整理发布清单".into(),
            group_id: Some(group.id.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let session = launch(
        &state,
        json!({
            "todoId": parent.id,
            "agentId": state.store.settings("").await.unwrap().default_agent_id,
            "temporaryWorkspace": true,
        }),
    )
    .await
    .unwrap();

    for index in 0..5 {
        dispatch(
            &state,
            "todo.createFromSession",
            Some(json!({"sessionId": session.id, "title": format!("发现 {index}")})),
        )
        .await
        .unwrap();
    }
    let error = dispatch(
        &state,
        "todo.createFromSession",
        Some(json!({"sessionId": session.id, "title": "再发现一个"})),
    )
    .await
    .unwrap_err();
    assert!(error.message.contains("已经由 Agent 创建"), "{}", error.message);

    drop(consumer);
    cleanup(state).await;
}

#[tokio::test]
async fn an_agent_todo_needs_a_title() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let (group, _) = team(&state, "personal", Vec::new()).await;
    let parent = dispatch(
        &state,
        "todo.create",
        Some(json!({"title": "整理发布清单", "groupId": group.id})),
    )
    .await
    .unwrap();
    let session = launch(
        &state,
        json!({
            "todoId": parent["id"],
            "agentId": state.store.settings("").await.unwrap().default_agent_id,
            "temporaryWorkspace": true,
        }),
    )
    .await
    .unwrap();

    let error = dispatch(
        &state,
        "todo.createFromSession",
        Some(json!({"sessionId": session.id, "title": "   "})),
    )
    .await
    .unwrap_err();
    assert!(error.message.contains("标题"), "{}", error.message);

    drop(consumer);
    cleanup(state).await;
}
