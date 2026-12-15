use super::*;

async fn call<T: DeserializeOwned>(state: &AppState, method: &str, params: Value) -> T {
    serde_json::from_value(dispatch(state, method, Some(params)).await.unwrap()).unwrap()
}

#[tokio::test]
async fn personal_projects_share_one_registered_directory_and_resolve_each_assignment() {
    let state = fixture().await;
    let path = state.home.join("shared");
    tokio::fs::create_dir(&path).await.unwrap();
    let directory: Workspace = call(&state, "workspace.add", json!({"path": path})).await;
    let (release, _) = team(&state, "Release", vec![directory.id.clone()]).await;
    let (maintenance, _) = team(&state, "Maintenance", vec![directory.id.clone()]).await;
    let create_project = |name: &str, group: &Group| {
        call::<Project>(
            &state,
            "project.create",
            json!({"name": name, "workspaceId": directory.id, "defaultGroupId": group.id}),
        )
    };
    let first = create_project("Release", &release).await;
    let second = create_project("Maintenance", &maintenance).await;
    assert_ne!(first.id, second.id);

    let boot: Bootstrap = call(&state, "app.bootstrap", json!({})).await;
    assert_eq!(boot.workspaces.len(), 1);
    assert_eq!(boot.projects.len(), 3);
    assert!(boot
        .projects
        .iter()
        .any(|project| project.is_default && project.name == "个人待办"));

    let ready: Todo = call(
        &state,
        "todo.create",
        json!({"title": "Ship", "projectId": first.id}),
    )
    .await;
    let recorded: Todo = call(
        &state,
        "todo.create",
        json!({"title": "Record", "projectId": second.id, "status": "unscheduled"}),
    )
    .await;
    assert_eq!(ready.project_id.as_ref(), Some(&first.id));
    assert_eq!(ready.group_id.as_ref(), Some(&release.id));
    assert_eq!(recorded.project_id.as_ref(), Some(&second.id));
    assert!(recorded.group_id.is_none());
    assert!(state.store.list_sessions().await.unwrap().is_empty());

    for (todo, group) in [(&ready, &release), (&recorded, &maintenance)] {
        let session = launch(&state, json!({"todoId": todo.id})).await.unwrap();
        assert_eq!(session.group_id.as_ref(), Some(&group.id));
        assert_eq!(session.agent_id, group.lead_agent_id);
        assert_eq!(session.workspace_id.as_ref(), Some(&directory.id));
        assert_eq!(session.worktree_path.as_ref(), Some(&directory.path));
        let context: TodoContext = call(
            &state,
            "session.getTodoContext",
            json!({"sessionId": session.id}),
        )
        .await;
        assert_eq!(context.todo_id, todo.id);
        let derived: Todo = call(
            &state,
            "todo.createFromSession",
            json!({"sessionId": session.id, "title": "Follow-on task"}),
        )
        .await;
        assert_eq!(derived.project_id, todo.project_id);
    }

    let other = workspace(&state, "explicit").await;
    let (override_group, _) = team(&state, "Override", vec![other.id.clone()]).await;
    let explicit: Todo = call(
        &state,
        "todo.create",
        json!({
            "title": "Override", "projectId": first.id, "groupId": override_group.id,
            "workspaceIds": [other.id],
        }),
    )
    .await;
    let session = launch(&state, json!({"todoId": explicit.id}))
        .await
        .unwrap();
    assert_eq!(session.group_id.as_ref(), Some(&override_group.id));
    assert_eq!(session.worktree_path.as_ref(), Some(&other.path));

    let denied: Todo = call(
        &state,
        "todo.create",
        json!({"title": "Denied", "projectId": first.id, "groupId": override_group.id}),
    )
    .await;
    assert_eq!(denied.status, TodoStatus::Unscheduled);
    assert!(denied.needs_me_reason.is_some());
    assert_eq!(
        launch(&state, json!({"todoId": denied.id}))
            .await
            .unwrap_err()
            .code,
        -32602,
    );
    assert!(dispatch(
        &state, "project.create",
        Some(json!({"name": "Denied", "workspaceId": directory.id, "defaultGroupId": override_group.id})),
    ).await.is_err());

    cleanup(state).await;
}

#[tokio::test]
async fn personal_projects_patch_move_and_archive_keep_saved_execution_scope() {
    let state = fixture().await;
    let old = workspace(&state, "old").await;
    let new = workspace(&state, "new").await;
    let (group, _) = team(&state, "Runner", Vec::new()).await;
    let project: Project = call(
        &state,
        "project.create",
        json!({"name": "Work", "workspaceId": old.id, "defaultGroupId": group.id}),
    )
    .await;
    let params = json!({"title": "Work item", "projectId": project.id, "requestId": new_id()});
    let todo: Todo = call(&state, "todo.create", params.clone()).await;
    let original = launch(&state, json!({"todoId": todo.id})).await.unwrap();
    let renamed: Project = call(
        &state,
        "project.update",
        json!({"id": project.id, "name": "Renamed", "workspaceId": new.id}),
    )
    .await;
    assert_eq!(renamed.default_group_id.as_ref(), Some(&group.id));
    let next = launch(&state, json!({"todoId": todo.id})).await.unwrap();
    assert_eq!(next.worktree_path.as_ref(), Some(&new.path));
    let context: TodoContext = call(
        &state,
        "session.getTodoContext",
        json!({"sessionId": original.id}),
    )
    .await;
    assert_eq!(context.cwd.as_ref(), Some(&old.path));

    let archived: Project = call(
        &state,
        "project.update",
        json!({"id": project.id, "workspaceId": null, "defaultGroupId": null, "archived": true}),
    )
    .await;
    assert!(archived.archived);
    assert!(archived.workspace_id.is_none() && archived.default_group_id.is_none());
    let projects: Vec<Project> = call(&state, "project.list", json!({})).await;
    assert!(projects
        .iter()
        .any(|entry| entry.id == project.id && entry.archived));
    let replayed: Todo = call(&state, "todo.create", params).await;
    assert_eq!(replayed.id, todo.id);
    assert!(dispatch(
        &state,
        "todo.create",
        Some(json!({"title": "New", "projectId": project.id})),
    )
    .await
    .is_err());
    assert!(launch(&state, json!({"todoId": todo.id})).await.is_err());

    let destination: Project = call(&state, "project.create", json!({"name": "Destination"})).await;
    let moved: Todo = call(
        &state,
        "todo.update",
        json!({"id": todo.id, "projectId": destination.id}),
    )
    .await;
    assert_eq!(moved.project_id.as_ref(), Some(&destination.id));
    assert_eq!(moved.group_id, todo.group_id);
    let stored: Session = state
        .store
        .get_session(&original.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(stored.workspace_id.as_ref(), Some(&old.id));
    assert_eq!(stored.worktree_path.as_ref(), Some(&old.path));
    cleanup(state).await;
}

#[tokio::test]
async fn personal_projects_migrate_existing_entities_once_and_cover_legacy_writers() {
    let mut state = fixture().await;
    let primary = workspace(&state, "primary").await;
    let secondary = workspace(&state, "secondary").await;
    let (group, _) = team(&state, "Old group", vec![primary.id.clone()]).await;
    state
        .store
        .set_workspace_default_group(&primary.id, Some(&group.id))
        .await
        .unwrap();

    let scoped: Todo = call(
        &state,
        "todo.create",
        json!({"title": "Old", "workspaceIds": [primary.id, secondary.id], "groupId": group.id}),
    )
    .await;
    let loose: Todo = call(&state, "todo.create", json!({"title": "Loose"})).await;
    let original = launch(&state, json!({"todoId": scoped.id})).await.unwrap();
    let standalone = launch(
        &state,
        json!({"workspaceId": primary.id, "agentId": group.lead_agent_id}),
    )
    .await
    .unwrap();
    let now = Utc::now();
    let first_run = now + chrono::Duration::hours(1);
    let saved = agenta_core::routines::save(
        &state.store,
        SaveRoutineParams {
            id: None,
            title: "Old schedule".into(),
            prompt: "Use the registered directory".into(),
            first_run_at: first_run,
            timezone: "UTC".into(),
            cadence: Cadence::Once,
            todo_id: None,
            group_id: Some(group.id.clone()),
            agent_id: None,
            project_id: None,
            workspace_id: Some(primary.id.clone()),
        },
        now,
    )
    .await
    .unwrap();

    // Recreate the pre-project on-disk shape without changing unrelated rows.
    for statement in [
        "DELETE FROM meta WHERE key = 'personal_projects_v1'",
        "DELETE FROM entities WHERE kind = 'project'",
        "UPDATE entities SET data = json_remove(data, '$.projectId') WHERE kind = 'todo'",
    ] {
        sqlx::query(statement)
            .execute(state.store.pool())
            .await
            .unwrap();
    }
    let path = state.home.join("agenta.db");
    state.store = Store::open(&path).await.unwrap();

    let projects = state.store.list_projects().await.unwrap();
    assert_eq!(projects.len(), 3);
    let migrated = projects
        .iter()
        .find(|project| project.workspace_id.as_ref() == Some(&primary.id))
        .unwrap();
    assert_eq!(migrated.default_group_id.as_ref(), Some(&group.id));
    let builtin = projects.iter().find(|project| project.is_default).unwrap();

    let upgraded = state.store.get_todo(&scoped.id).await.unwrap().unwrap();
    assert_eq!(upgraded.project_id.as_ref(), Some(&migrated.id));
    assert_eq!(upgraded.workspace_ids, scoped.workspace_ids);
    assert_eq!(upgraded.updated_at, scoped.updated_at);
    assert_eq!(
        state
            .store
            .get_todo(&loose.id)
            .await
            .unwrap()
            .unwrap()
            .project_id
            .as_ref(),
        Some(&builtin.id)
    );
    let session = state
        .store
        .get_session(&original.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(session.todo_id.as_ref(), Some(&scoped.id));
    assert_eq!(session.worktree_path, original.worktree_path);
    let routine = agenta_core::routines::find(&state.store, &saved.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(routine.next_run_at, saved.next_run_at);
    assert_eq!(routine.workspace_id, saved.workspace_id);

    let promoted: Todo = call(
        &state,
        "session.promote",
        json!({"sessionId": standalone.id}),
    )
    .await;
    assert_eq!(promoted.project_id.as_ref(), Some(&migrated.id));
    let changes = agenta_core::routines::tick(&state.store, first_run)
        .await
        .unwrap();
    assert_eq!(changes.todos.len(), 1);
    assert_eq!(changes.todos[0].project_id.as_ref(), Some(&migrated.id));
    assert_eq!(changes.todos[0].workspace_ids, [primary.id]);

    let _: Project = call(
        &state,
        "project.update",
        json!({"id": migrated.id, "name": "Renamed", "archived": true}),
    )
    .await;
    workspace(&state, "registered after upgrade").await;
    state.store = Store::open(&path).await.unwrap();
    let projects = state.store.list_projects().await.unwrap();
    assert_eq!(projects.len(), 3);
    assert!(projects
        .iter()
        .any(|project| project.id == migrated.id && project.name == "Renamed" && project.archived));
    assert_eq!(
        state
            .store
            .get_todo(&scoped.id)
            .await
            .unwrap()
            .unwrap()
            .project_id
            .as_ref(),
        Some(&migrated.id)
    );
    cleanup(state).await;
}

#[tokio::test]
async fn personal_projects_keep_legacy_launch_without_a_workspace() {
    let state = fixture().await;
    let fallback = workspace(&state, "global fallback").await;
    let (group, _) = team(&state, "Global group", vec![fallback.id.clone()]).await;
    let mut settings = AppSettings {
        default_group_id: Some(group.id.clone()),
        default_agent_id: Some(group.lead_agent_id.clone()),
        default_workspace_id: Some(fallback.id.clone()),
        ..Default::default()
    };
    state.store.save_settings(&settings).await.unwrap();

    let todo: Todo = call(&state, "todo.create", json!({"title": "Legacy Todo"})).await;
    let default = state
        .store
        .get_project(todo.project_id.as_deref().unwrap())
        .await
        .unwrap()
        .unwrap();
    assert!(default.is_default);
    assert!(todo.workspace_ids.is_empty());
    let session = launch(&state, json!({"todoId": todo.id})).await.unwrap();
    assert_eq!(session.group_id.as_ref(), Some(&group.id));
    assert_eq!(session.worktree_path.as_ref(), Some(&fallback.path));
    let chat = launch(&state, json!({})).await.unwrap();
    assert_eq!(chat.worktree_path.as_ref(), Some(&fallback.path));

    settings.default_workspace_id = None;
    state.store.save_settings(&settings).await.unwrap();
    let scratch = launch(&state, json!({"todoId": todo.id})).await.unwrap();
    assert!(scratch.workspace_id.is_none());
    let cwd = Path::new(scratch.worktree_path.as_deref().unwrap());
    assert!(cwd.is_dir());
    assert!(cwd.starts_with(state.worktrees.root().join("scratch")));
    cleanup(state).await;
}

#[tokio::test]
async fn personal_project_default_agent_assigns_todos_and_launches_without_group() {
    let state = fixture().await;
    let directory = workspace(&state, "solo-repo").await;
    let (group, _) = team(&state, "Team", vec![directory.id.clone()]).await;
    let solo = service::default_agent(RuntimeKind::Fake, "solo-model", Effort::Medium, "Solo");
    state.store.save_agent(&solo).await.unwrap();

    // Reject simultaneous group + agent default
    assert!(dispatch(
        &state,
        "project.create",
        Some(json!({
            "name": "Conflict",
            "workspaceId": directory.id,
            "defaultGroupId": group.id,
            "defaultAgentId": solo.id,
        })),
    )
    .await
    .is_err());

    let project: Project = call(
        &state,
        "project.create",
        json!({
            "name": "Solo Project",
            "workspaceId": directory.id,
            "defaultAgentId": solo.id,
        }),
    )
    .await;
    assert_eq!(project.default_agent_id.as_ref(), Some(&solo.id));
    assert!(project.default_group_id.is_none());

    let ready: Todo = call(
        &state,
        "todo.create",
        json!({"title": "Solo ready", "projectId": project.id}),
    )
    .await;
    assert!(ready.group_id.is_none());
    assert_eq!(ready.assignee_agent_id.as_ref(), Some(&solo.id));

    let recorded: Todo = call(
        &state,
        "todo.create",
        json!({"title": "Solo unscheduled", "projectId": project.id, "status": "unscheduled"}),
    )
    .await;
    assert!(recorded.group_id.is_none());
    assert!(recorded.assignee_agent_id.is_none());

    for todo in [&ready, &recorded] {
        let session = launch(&state, json!({"todoId": todo.id})).await.unwrap();
        assert!(session.group_id.is_none());
        assert_eq!(session.agent_id, solo.id);
        assert_eq!(session.worktree_path.as_ref(), Some(&directory.path));
    }

    // Switching to defaultGroupId clears defaultAgentId and vice versa
    let switched_group: Project = call(
        &state,
        "project.update",
        json!({"id": project.id, "defaultGroupId": group.id}),
    )
    .await;
    assert_eq!(switched_group.default_group_id.as_ref(), Some(&group.id));
    assert!(switched_group.default_agent_id.is_none());

    let switched_agent: Project = call(
        &state,
        "project.update",
        json!({"id": project.id, "defaultAgentId": solo.id}),
    )
    .await;
    assert_eq!(switched_agent.default_agent_id.as_ref(), Some(&solo.id));
    assert!(switched_agent.default_group_id.is_none());

    let cleared: Project = call(
        &state,
        "project.update",
        json!({"id": project.id, "defaultAgentId": null}),
    )
    .await;
    assert!(cleared.default_agent_id.is_none());
    assert!(cleared.default_group_id.is_none());

    cleanup(state).await;
}
