use super::*;

async fn onboard(state: &AppState) {
    dispatch(
        state,
        "app.completeOnboarding",
        Some(json!({"runtime": "fake", "model": "fake-smart", "effort": "medium"})),
    )
    .await
    .unwrap();
}

fn worker(name: &str) -> Agent {
    service::default_agent(RuntimeKind::Fake, "fake-smart", Effort::Medium, name)
}

fn routine_params(
    agent_id: Option<&str>,
    project_id: Option<&str>,
    group_id: Option<&str>,
    workspace_id: Option<&str>,
) -> Value {
    json!({
        "title": "例行检查",
        "prompt": "检查项目状态并汇报",
        "firstRunAt": Utc::now() + chrono::Duration::minutes(5),
        "timezone": "UTC",
        "cadence": "once",
        "todoId": null,
        "agentId": agent_id,
        "projectId": project_id,
        "groupId": group_id,
        "workspaceId": workspace_id,
    })
}

#[tokio::test]
async fn legacy_weekly_review_settings_load_without_creating_reviews() {
    let state = fixture().await;
    let legacy = json!({
        "onboarded": true,
        "weeklyReview": true,
        "theme": "dark",
        "captureShortcut": "Alt+Space",
        "agentaHome": state.home,
        "createdAt": "2026-12-01T00:00:00Z"
    });
    state
        .store
        .kv_set("settings", &legacy.to_string())
        .await
        .unwrap();
    let loaded = dispatch(&state, "app.bootstrap", None).await.unwrap();
    assert_eq!(loaded["settings"]["weeklyReview"], true);

    // The old opt-in flag is inert: no Todo, no queued weekly launch.
    let changes = agenta_core::routines::tick(&state.store, Utc::now())
        .await
        .unwrap();
    assert!(changes.todos.is_empty());
    assert!(state.store.list_todos().await.unwrap().is_empty());
    assert!(!crate::scheduler::deliver_next_for_test(&state)
        .await
        .unwrap());
    assert!(state.store.list_sessions().await.unwrap().is_empty());

    // The retained field still round-trips through settings.update.
    let updated = dispatch(
        &state,
        "settings.update",
        Some(json!({"weeklyReview": false})),
    )
    .await
    .unwrap();
    assert_eq!(updated["weeklyReview"], false);
    cleanup(state).await;
}

#[tokio::test]
async fn legacy_settings_without_the_flag_default_to_off() {
    let state = fixture().await;
    let legacy = json!({
        "onboarded": true,
        "theme": "dark",
        "captureShortcut": "Alt+Space",
        "agentaHome": state.home,
        "createdAt": "2026-12-01T00:00:00Z"
    });
    state
        .store
        .kv_set("settings", &legacy.to_string())
        .await
        .unwrap();
    let loaded = dispatch(&state, "app.bootstrap", None).await.unwrap();
    assert_eq!(loaded["settings"]["weeklyReview"], false);
    assert!(!state.store.settings("").await.unwrap().weekly_review);
    cleanup(state).await;
}

#[tokio::test]
async fn routine_with_one_agent_project_and_directory_starts_that_agent() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    onboard(&state).await;
    let directory = workspace(&state, "routine-agent").await;
    let project: Project = serde_json::from_value(
        dispatch(
            &state,
            "project.create",
            Some(json!({"name": "Routine", "workspaceId": directory.id})),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    let agent = worker("Routine runner");
    state.store.save_agent(&agent).await.unwrap();
    let saved: Routine = serde_json::from_value(
        dispatch(
            &state,
            "routine.save",
            Some(routine_params(
                Some(&agent.id),
                Some(&project.id),
                None,
                Some(&directory.id),
            )),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    assert_eq!(saved.agent_id.as_deref(), Some(agent.id.as_str()));
    assert_eq!(saved.project_id.as_deref(), Some(project.id.as_str()));

    let changes = agenta_core::routines::tick(&state.store, Utc::now() + chrono::Duration::minutes(6))
        .await
        .unwrap();
    let todo = changes.todos.first().expect("routine occurrence creates a Todo");
    assert_eq!(todo.project_id.as_deref(), Some(project.id.as_str()));
    assert!(todo.group_id.is_none());
    assert_eq!(todo.assignee_agent_id.as_deref(), Some(agent.id.as_str()));
    assert_eq!(todo.workspace_ids, vec![directory.id.clone()]);
    assert!(crate::scheduler::deliver_next_for_test(&state)
        .await
        .unwrap());
    let sessions = state.store.list_sessions().await.unwrap();
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0].agent_id, agent.id);
    assert!(sessions[0].group_id.is_none());
    assert_eq!(sessions[0].todo_id.as_deref(), Some(todo.id.as_str()));
    assert_eq!(sessions[0].workspace_id.as_ref(), Some(&directory.id));

    consumer.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn routine_with_group_and_project_starts_the_group_lead() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    onboard(&state).await;
    let directory = workspace(&state, "routine-group").await;
    let (group, _) = team(&state, "Routine team", vec![directory.id.clone()]).await;
    let project: Project = serde_json::from_value(
        dispatch(
            &state,
            "project.create",
            Some(json!({"name": "Group routine", "workspaceId": directory.id})),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    dispatch(
        &state,
        "routine.save",
        Some(routine_params(
            None,
            Some(&project.id),
            Some(&group.id),
            None,
        )),
    )
    .await
    .unwrap();

    let changes = agenta_core::routines::tick(&state.store, Utc::now() + chrono::Duration::minutes(6))
        .await
        .unwrap();
    let todo = changes.todos.first().expect("routine occurrence creates a Todo");
    assert_eq!(todo.group_id.as_deref(), Some(group.id.as_str()));
    assert!(todo.assignee_agent_id.is_none());
    assert_eq!(todo.project_id.as_deref(), Some(project.id.as_str()));
    assert_eq!(todo.workspace_ids, vec![directory.id.clone()]);
    assert!(crate::scheduler::deliver_next_for_test(&state)
        .await
        .unwrap());
    let sessions = state.store.list_sessions().await.unwrap();
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0].group_id.as_deref(), Some(group.id.as_str()));
    assert_eq!(sessions[0].agent_id, group.lead_agent_id);
    assert_eq!(sessions[0].workspace_id.as_ref(), Some(&directory.id));

    consumer.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn deleting_an_agent_clears_routine_assignments() {
    let state = fixture().await;
    let agent = worker("Departing");
    state.store.save_agent(&agent).await.unwrap();
    dispatch(
        &state,
        "routine.save",
        Some(routine_params(Some(&agent.id), None, None, None)),
    )
    .await
    .unwrap();
    dispatch(
        &state,
        "agent.delete",
        Some(json!({"agentId": agent.id})),
    )
    .await
    .unwrap();
    let routines = agenta_core::routines::list(&state.store).await.unwrap();
    assert_eq!(routines.len(), 1);
    assert!(routines[0].agent_id.is_none());
    cleanup(state).await;
}
