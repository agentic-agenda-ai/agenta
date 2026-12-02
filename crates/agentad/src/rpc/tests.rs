use super::*;
use agenta_core::Store;
use agenta_node::WorktreeManager;
use agenta_runtime::RuntimeManager;
use tokio::sync::{broadcast, mpsc};

async fn fixture() -> AppState {
    let home = std::env::temp_dir().join(format!("agenta-rpc-{}", new_id()));
    let store = Store::open(&home.join("agenta.db")).await.unwrap();
    let (events, _) = mpsc::unbounded_channel();
    let (source_event_tx, _) = mpsc::unbounded_channel();
    let (source_status_tx, _) = mpsc::unbounded_channel();
    AppState {
        store,
        auth_token: "test-token".to_string(),
        codex_source_home: home.join("codex-source"),
        runtimes: Default::default(),
        machines: Vec::new(),
        runtime_manager: RuntimeManager::new(events, home.join("runtimes/codex")),
        worktrees: WorktreeManager::new(&home),
        broadcast_tx: broadcast::channel(32).0,
        sources: Default::default(),
        lark_setup: Default::default(),
        lark_bindings: Default::default(),
        source_manager: Default::default(),
        source_event_tx,
        source_status_tx,
        started_at: std::time::Instant::now(),
        home,
    }
}

async fn workspace(state: &AppState, name: &str) -> Workspace {
    let path = state.home.join(name);
    tokio::fs::create_dir(&path).await.unwrap();
    let workspace = service::workspace_from_path(path.to_str().unwrap(), &state.store)
        .await
        .unwrap();
    state.store.save_workspace(&workspace).await.unwrap();
    workspace
}

async fn team(state: &AppState, name: &str, allowed: Vec<Id>) -> (Group, Membership) {
    let agent = service::default_agent(RuntimeKind::Fake, name, Effort::Medium, name);
    let mut group = service::default_group(&agent.id);
    group.allowed_workspace_ids = allowed;
    let lead = service::default_membership(&agent.id, &group.id);
    state.store.save_agent(&agent).await.unwrap();
    state.store.save_group(&group).await.unwrap();
    state.store.save_membership(&lead).await.unwrap();
    (group, lead)
}

async fn launch(state: &AppState, params: Value) -> Result<Session, RpcError> {
    let result = dispatch(state, "session.create", Some(params)).await?;
    Ok(serde_json::from_value(result).unwrap())
}

async fn cleanup(state: AppState) {
    state.runtime_manager.stop_all().await;
    state.store.pool().close().await;
    tokio::fs::remove_dir_all(state.home).await.unwrap();
}

#[tokio::test]
async fn global_commands_migrate_validate_and_persist() {
    let mut state = fixture().await;
    let mut old = serde_json::to_value(AppSettings::default()).unwrap();
    old.as_object_mut().unwrap().remove("inputCommands");
    let migrated: AppSettings = serde_json::from_value(old).unwrap();
    assert_eq!(
        migrated
            .input_commands
            .iter()
            .map(|command| command.trigger.as_str())
            .collect::<Vec<_>>(),
        ["/todo", "/inbox", "/do"]
    );
    let mut commands = migrated.input_commands;
    commands[2].trigger = " /build ".into();
    commands[2].aliases = vec!["开工：".into()];
    let update = |commands: &[InputCommand]| {
        dispatch(
            &state,
            "settings.update",
            Some(json!({"inputCommands": commands})),
        )
    };
    let saved = update(&commands).await.unwrap();
    assert_eq!(saved["inputCommands"][2]["trigger"], "/build");
    assert_eq!(saved["inputCommands"][2]["aliases"], json!(["开工"]));
    commands[0].aliases.push("/build".into());
    assert_eq!(update(&commands).await.unwrap_err().code, -32602);
    let settings = dispatch(&state, "settings.update", Some(json!({"theme": "light"})))
        .await
        .unwrap();
    assert_eq!(settings["inputCommands"], saved["inputCommands"]);

    state.store.pool().close().await;
    state.store = Store::open(&state.home.join("agenta.db")).await.unwrap();
    assert_eq!(
        state.bootstrap().await.unwrap().settings.input_commands[2].trigger,
        "/build"
    );
    cleanup(state).await;
}

#[tokio::test]
async fn local_capture_saves_an_inbox_item_only() {
    let state = fixture().await;
    let repo = workspace(&state, "repo").await;
    let mut events = state.broadcast_tx.subscribe();
    let result = dispatch(
        &state,
        "inbox.capture",
        Some(json!({
            "text": "  反馈标题\n完整说明  ", "workspaceId": repo.id, "kind": "manual"
        })),
    )
    .await
    .unwrap();
    let item: InboxItem = serde_json::from_value(result).unwrap();
    assert_eq!(item.title, "反馈标题");
    assert_eq!(item.body, "反馈标题\n完整说明");
    assert_eq!(item.status, InboxStatus::Unread);
    assert_eq!(item.workspace_id, Some(repo.id));
    assert!(item.todo_id.is_none());
    assert!(state.store.list_todos().await.unwrap().is_empty());
    assert!(state.store.list_sessions().await.unwrap().is_empty());
    assert!(
        matches!(events.recv().await.unwrap(), ServerEvent::InboxUpserted { item: changed } if changed.id == item.id)
    );
    cleanup(state).await;
}

#[tokio::test]
async fn clearing_default_workspace_persists_across_reopen() {
    let mut state = fixture().await;
    let repo = workspace(&state, "repo").await;
    let update = |params| dispatch(&state, "settings.update", Some(params));
    update(json!({"defaultWorkspaceId": repo.id}))
        .await
        .unwrap();

    for params in [json!({}), json!({"defaultWorkspaceId": null})] {
        let settings = update(params).await.unwrap();
        assert_eq!(settings["defaultWorkspaceId"], repo.id);
    }

    let cleared = update(json!({"defaultWorkspaceId": null, "clearDefaultWorkspace": true}))
        .await
        .unwrap();
    assert!(cleared["defaultWorkspaceId"].is_null());

    state.store.pool().close().await;
    state.store = Store::open(&state.home.join("agenta.db")).await.unwrap();
    let bootstrap = state.bootstrap().await.unwrap();
    assert_eq!(bootstrap.settings.default_workspace_id, None);
    assert!(bootstrap
        .workspaces
        .iter()
        .any(|workspace| workspace.id == repo.id));
    cleanup(state).await;
}

#[tokio::test]
async fn workspace_default_group_is_a_validated_prefill() {
    let state = fixture().await;
    let workspace = workspace(&state, "repo").await;
    let mut legacy = serde_json::to_value(&workspace).unwrap();
    legacy.as_object_mut().unwrap().remove("defaultGroupId");
    let legacy: Workspace = serde_json::from_value(legacy).unwrap();
    assert!(legacy.default_group_id.is_none());
    let (group, _) = team(&state, "lead", vec![workspace.id.clone()]).await;
    let (denied, _) = team(&state, "other", vec!["other-repo".to_string()]).await;
    let mut todo = Todo::new("Existing Todo");
    todo.group_id = Some(denied.id.clone());
    todo.workspace_ids = vec![workspace.id.clone()];
    state.store.save_todo(&todo).await.unwrap();

    let mut events = state.broadcast_tx.subscribe();
    let set = |params| dispatch(&state, "workspace.setDefaultGroup", Some(params));
    let result = set(json!({"workspaceId": workspace.id, "groupId": group.id}))
        .await
        .unwrap();
    assert_eq!(result["defaultGroupId"], group.id);
    assert!(
        matches!(events.try_recv().unwrap(), ServerEvent::WorkspaceUpserted { workspace }
        if workspace.default_group_id.as_ref() == Some(&group.id))
    );
    let readded = state.store.register_workspace(&workspace).await.unwrap();
    assert_eq!(readded.default_group_id.as_ref(), Some(&group.id));
    assert_eq!(
        state
            .store
            .get_todo(&todo.id)
            .await
            .unwrap()
            .unwrap()
            .group_id,
        todo.group_id,
    );

    for (params, code) in [
        (
            json!({"workspaceId": workspace.id, "groupId": denied.id}),
            -32602,
        ),
        (
            json!({"workspaceId": workspace.id, "groupId": "missing"}),
            -32004,
        ),
        (json!({"workspaceId": workspace.id}), -32602),
    ] {
        assert_eq!(set(params).await.unwrap_err().code, code);
    }
    let cleared = set(json!({"workspaceId": workspace.id, "groupId": null}))
        .await
        .unwrap();
    assert!(cleared["defaultGroupId"].is_null());
    set(json!({"workspaceId": workspace.id, "groupId": group.id}))
        .await
        .unwrap();
    dispatch(&state, "group.delete", Some(json!({"groupId": group.id})))
        .await
        .unwrap();
    assert!(state
        .store
        .get_workspace(&workspace.id)
        .await
        .unwrap()
        .unwrap()
        .default_group_id
        .is_none());
    state.store.delete_workspace(&workspace.id).await.unwrap();
    let params = json!({"workspaceId": workspace.id, "groupId": group.id});
    assert_eq!(set(params.clone()).await.unwrap_err().code, -32004);
    assert!(state
        .store
        .get_workspace(&workspace.id)
        .await
        .unwrap()
        .is_none());
    assert_eq!(
        launch(
            &state,
            json!({"todoId": todo.id, "agentId": denied.lead_agent_id})
        )
        .await
        .unwrap_err()
        .code,
        -32004
    );
    cleanup(state).await;
}

#[tokio::test]
async fn todo_launch_resolves_the_saved_group_assignee_and_workspace() {
    let state = fixture().await;
    let saved = workspace(&state, "saved").await;
    let fallback = workspace(&state, "fallback").await;
    let (group, membership) = team(&state, "selected", Vec::new()).await;
    let (default_group, default_membership) = team(&state, "global", Vec::new()).await;
    state
        .store
        .save_settings(&AppSettings {
            default_group_id: Some(default_group.id.clone()),
            default_agent_id: Some(default_group.lead_agent_id.clone()),
            default_workspace_id: Some(fallback.id.clone()),
            ..Default::default()
        })
        .await
        .unwrap();
    state
        .store
        .set_workspace_default_group(&saved.id, Some(&default_group.id))
        .await
        .unwrap();
    let create = |assignee_agent_id| {
        service::create_todo(
            &state.store,
            CreateTodoParams {
                title: "Assigned Todo".to_string(),
                group_id: Some(group.id.clone()),
                assignee_agent_id,
                workspace_ids: Some(vec![saved.id.clone()]),
                ..Default::default()
            },
        )
    };
    let mut todo = create(None).await.unwrap();
    assert!(todo.assignee_agent_id.is_none());
    let selected = launch(&state, json!({"todoId": todo.id})).await.unwrap();
    assert_eq!(selected.group_id.as_ref(), Some(&group.id));
    assert_eq!(selected.agent_id, group.lead_agent_id);
    assert_eq!(selected.membership_id.as_ref(), Some(&membership.id));
    assert_eq!(selected.workspace_id.as_ref(), Some(&saved.id));
    assert_eq!(selected.worktree_path.as_ref(), Some(&saved.path));

    // An older Todo may contain a prefill from a previous global default.
    let (old_default, _) = team(&state, "previous default", Vec::new()).await;
    todo.assignee_agent_id = Some(old_default.lead_agent_id);
    state.store.save_todo(&todo).await.unwrap();
    let legacy = launch(&state, json!({"todoId": todo.id})).await.unwrap();
    assert_eq!(legacy.agent_id, group.lead_agent_id);

    let explicit = create(Some(default_group.lead_agent_id.clone()))
        .await
        .unwrap();
    let assigned = launch(&state, json!({"todoId": explicit.id}))
        .await
        .unwrap();
    assert_eq!(assigned.agent_id, default_group.lead_agent_id);
    assert_eq!(assigned.group_id.as_ref(), Some(&group.id));

    let override_session = launch(
        &state,
        json!({
            "todoId": todo.id, "groupId": default_group.id,
            "agentId": group.lead_agent_id, "workspaceId": fallback.id,
        }),
    )
    .await
    .unwrap();
    assert_eq!(override_session.agent_id, group.lead_agent_id);
    assert_eq!(override_session.group_id.as_ref(), Some(&default_group.id));
    assert_eq!(override_session.workspace_id.as_ref(), Some(&fallback.id));
    assert_eq!(
        override_session.worktree_path.as_ref(),
        Some(&fallback.path)
    );

    let standalone = launch(&state, json!({})).await.unwrap();
    assert_eq!(standalone.agent_id, default_group.lead_agent_id);
    assert_eq!(
        standalone.membership_id.as_ref(),
        Some(&default_membership.id)
    );
    assert_eq!(standalone.workspace_id.as_ref(), Some(&fallback.id));
    cleanup(state).await;
}

#[tokio::test]
async fn temporary_workspaces_keep_sessions_away_from_the_default_project() {
    let state = fixture().await;
    let default = workspace(&state, "default").await;
    let (group, _) = team(&state, "lead", vec![default.id.clone()]).await;
    dispatch(
        &state,
        "settings.update",
        Some(json!({
            "defaultGroupId": group.id,
            "defaultAgentId": group.lead_agent_id,
            "defaultWorkspaceId": default.id
        })),
    )
    .await
    .unwrap();

    let create = |params| dispatch(&state, "todo.create", Some(params));
    let todo = create(json!({"title": "临时任务", "temporaryWorkspace": true, "workspaceIds": []}))
        .await
        .unwrap();
    let id = todo["id"].as_str().unwrap();
    assert_eq!(todo["temporaryWorkspace"], true);
    let unsaved = serde_json::from_value::<Todo>(todo.clone()).unwrap();
    assert!(
        state
            .store
            .get_todo(id)
            .await
            .unwrap()
            .unwrap()
            .temporary_workspace
    );

    let first = launch(&state, json!({"todoId": id})).await.unwrap();
    let second = launch(&state, json!({"todoId": id})).await.unwrap();
    for session in [&first, &second] {
        let scratch = state.worktrees.root().join("scratch").join(&session.id);
        assert_eq!(session.workspace_id, None);
        assert_eq!(session.branch, None);
        assert_eq!(session.group_id.as_deref(), Some(group.id.as_str()));
        assert_eq!(session.worktree_path.as_deref(), scratch.to_str());
        assert!(scratch.is_dir());
    }
    assert_ne!(first.worktree_path, second.worktree_path);

    let mut old_row = serde_json::to_value(&unsaved).unwrap();
    old_row
        .as_object_mut()
        .unwrap()
        .remove("temporaryWorkspace");
    assert!(
        !serde_json::from_value::<Todo>(old_row)
            .unwrap()
            .temporary_workspace
    );
    let legacy = create(json!({"title": "未显式选临时工作区的旧任务"}))
        .await
        .unwrap();
    let inherited = launch(&state, json!({"todoId": legacy["id"]}))
        .await
        .unwrap();
    assert_eq!(inherited.workspace_id.as_deref(), Some(default.id.as_str()));

    let standalone = launch(&state, json!({"temporaryWorkspace": true}))
        .await
        .unwrap();
    assert_eq!(standalone.workspace_id, None);
    let scratch = state.home.join("scratch").join(&standalone.id);
    assert_eq!(standalone.worktree_path.as_deref(), scratch.to_str());
    assert!(scratch.is_dir());
    let promoted = service::promote_session(&state.store, &standalone.id)
        .await
        .unwrap();
    assert!(promoted.temporary_workspace);
    assert!(promoted.workspace_ids.is_empty());

    let conflicting = launch(
        &state,
        json!({"temporaryWorkspace": true, "workspaceId": default.id}),
    )
    .await
    .unwrap_err();
    assert_eq!(conflicting.code, -32602);
    let invalid_todo = create(json!({
        "title": "有项目的临时任务", "temporaryWorkspace": true, "workspaceIds": [default.id]
    }))
    .await;
    assert!(invalid_todo.is_err());
    let moved = dispatch(
        &state,
        "todo.update",
        Some(json!({"id": id, "workspaceIds": [default.id]})),
    )
    .await
    .unwrap();
    assert_eq!(moved["temporaryWorkspace"], false);
    let linked = launch(&state, json!({"todoId": id})).await.unwrap();
    assert_eq!(linked.workspace_id.as_deref(), Some(default.id.as_str()));
    cleanup(state).await;
}

#[tokio::test]
async fn restricted_groups_validate_explicit_saved_default_and_cwd_workspaces() {
    let state = fixture().await;
    let allowed = workspace(&state, "allowed").await;
    let denied = workspace(&state, "denied").await;
    let (group, _) = team(&state, "restricted", vec![allowed.id.clone()]).await;
    state
        .store
        .save_settings(&AppSettings {
            default_workspace_id: Some(denied.id.clone()),
            ..Default::default()
        })
        .await
        .unwrap();
    let mut todo = Todo::new("Restricted Todo");
    todo.group_id = Some(group.id.clone());
    state.store.save_todo(&todo).await.unwrap();

    let create = |params| launch(&state, params);
    let scratch = create(json!({"todoId": todo.id})).await.unwrap();
    assert!(scratch.workspace_id.is_none());
    let scratch_path = Path::new(scratch.worktree_path.as_deref().unwrap());
    assert!(scratch_path.starts_with(state.worktrees.root().join("scratch")));
    assert_eq!(
        create(json!({"groupId": group.id, "agentId": group.lead_agent_id}))
            .await
            .unwrap_err()
            .code,
        -32602
    );
    todo.workspace_ids = vec![denied.id.clone()];
    state.store.save_todo(&todo).await.unwrap();
    for params in [
        json!({"todoId": todo.id}),
        json!({"todoId": todo.id, "workspaceId": denied.id}),
        json!({"todoId": todo.id, "workspaceId": allowed.id, "cwd": denied.path}),
    ] {
        assert_eq!(create(params).await.unwrap_err().code, -32602);
    }
    assert_eq!(state.store.list_sessions().await.unwrap().len(), 1);

    let valid = create(json!({"todoId": todo.id, "workspaceId": allowed.id}))
        .await
        .unwrap();
    assert_eq!(valid.workspace_id.as_ref(), Some(&allowed.id));
    todo.workspace_ids.clear();
    state.store.save_todo(&todo).await.unwrap();
    let by_cwd = create(json!({"todoId": todo.id, "cwd": allowed.path}))
        .await
        .unwrap();
    assert_eq!(by_cwd.workspace_id.as_ref(), Some(&allowed.id));
    assert_eq!(by_cwd.worktree_path.as_ref(), Some(&allowed.path));
    cleanup(state).await;
}

#[tokio::test]
async fn todo_start_updates_only_the_initial_stages() {
    let state = fixture().await;
    for (status, can_start) in [
        (TodoStatus::Unscheduled, true),
        (TodoStatus::Ready, true),
        (TodoStatus::NeedsMe, false),
        (TodoStatus::Blocked, false),
        (TodoStatus::Done, false),
        (TodoStatus::Archived, false),
    ] {
        let mut todo = Todo::new("Keep the assignment");
        todo.status = status;
        todo.assignee_agent_id = Some("explicit-agent".to_string());
        todo.assignee_is_explicit = true;
        state.store.save_todo(&todo).await.unwrap();

        let started = state.store.mark_todo_started(&todo.id).await.unwrap();
        assert_eq!(started.is_some(), can_start);
        let persisted = state.store.get_todo(&todo.id).await.unwrap().unwrap();
        assert_eq!(
            persisted.status,
            if can_start {
                TodoStatus::InProgress
            } else {
                status
            },
        );
        assert_eq!(persisted.assignee_agent_id, todo.assignee_agent_id);
        assert!(persisted.assignee_is_explicit);
        assert!(state
            .store
            .mark_todo_started(&todo.id)
            .await
            .unwrap()
            .is_none());
    }
    cleanup(state).await;
}

#[tokio::test]
async fn session_events_preserve_manual_attention_and_reconcile_overlapping_approvals() {
    let state = fixture().await;
    let (group, _) = team(&state, "lead", Vec::new()).await;
    let mut todo = Todo::new("Preserve manual attention");
    todo.group_id = Some(group.id.clone());
    todo.assignee_agent_id = Some(group.lead_agent_id);
    todo.assignee_is_explicit = true;
    todo.status = TodoStatus::NeedsMe;
    todo.needs_me_reason = Some("Manual review".to_string());
    state.store.save_todo(&todo).await.unwrap();
    let first = launch(&state, json!({"todoId": todo.id})).await.unwrap();
    let second = launch(&state, json!({"todoId": todo.id})).await.unwrap();

    for (event, status, reason) in [
        (
            agenta_runtime::status_event(&first.id, SessionStatus::Running),
            TodoStatus::NeedsMe,
            Some("Manual review"),
        ),
        (
            agenta_runtime::status_event(&first.id, SessionStatus::WaitingApproval),
            TodoStatus::NeedsMe,
            Some("等待审批"),
        ),
        (
            agenta_runtime::status_event(&second.id, SessionStatus::WaitingApproval),
            TodoStatus::NeedsMe,
            Some("等待审批"),
        ),
        (
            SessionEvent::new(&first.id, 0, SessionEventKind::ApprovalResolved),
            TodoStatus::NeedsMe,
            Some("等待审批"),
        ),
        (
            SessionEvent::new(&second.id, 0, SessionEventKind::ApprovalResolved),
            TodoStatus::InProgress,
            None,
        ),
    ] {
        let (tx, rx) = mpsc::unbounded_channel();
        tx.send(event).unwrap();
        drop(tx);
        crate::events::consume(state.clone(), rx).await;

        let saved = state.store.get_todo(&todo.id).await.unwrap().unwrap();
        assert_eq!(saved.status, status);
        assert_eq!(saved.needs_me_reason.as_deref(), reason);
        assert_eq!(saved.assignee_agent_id, todo.assignee_agent_id);
        assert!(saved.assignee_is_explicit);
    }
    cleanup(state).await;
}
