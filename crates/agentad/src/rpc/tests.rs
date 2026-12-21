use super::*;
use agenta_core::Store;
use agenta_node::WorktreeManager;
use agenta_runtime::RuntimeManager;
use std::path::PathBuf;
use tokio::sync::{broadcast, mpsc};

mod always_on;
mod chief_review;
#[cfg(unix)]
mod codex_accounts;
mod context_notes;
mod conversation_skills;
mod handoff;
mod lifecycle;
mod delegation;
mod delivery;
mod pr;
mod projects;
mod queue;
#[cfg(unix)]
mod resume;
mod reviewer;
mod router;
#[cfg(unix)]
mod runtime_update;
mod spaces;
mod standalone_session;
mod todo;
mod watchdog;
mod weekly;

async fn fixture() -> AppState {
    fixture_with_events().await.0
}

pub(crate) async fn fixture_with_events() -> (AppState, mpsc::UnboundedReceiver<agenta_runtime::RuntimeEvent>) {
    let home = std::env::temp_dir().join(format!("agenta-rpc-{}", new_id()));
    let store = Store::open(&home.join("agenta.db")).await.unwrap();
    let (events, runtime_events) = mpsc::unbounded_channel();
    let (source_event_tx, _) = mpsc::unbounded_channel();
    let (source_status_tx, _) = mpsc::unbounded_channel();
    let state = AppState {
        port: 0,
        mcp_bin: None,
        store,
        asset_token: "test-asset".into(),
        auth_token: "test-token".to_string(),
        codex_source_home: home.join("codex-source"),
        runtimes: Default::default(),
        machines: Vec::new(),
        runtime_manager: RuntimeManager::new(events, home.join("runtimes/codex")),
        worktrees: WorktreeManager::new(&home),
        session_updates: Default::default(),
        maintenance: Default::default(),
        space_worker_updates: Default::default(),
        acp_model_updates: Default::default(),
        broadcast_tx: broadcast::channel(32).0,
        sources: Default::default(),
        catalogs: Default::default(),
        runtime_updates: Default::default(),
        runtime_auth: Default::default(),
        lark_setup: Default::default(),
        lark_bindings: Default::default(),
        source_manager: Default::default(),
        source_event_tx,
        source_status_tx,
        started_at: std::time::Instant::now(),
        home,
    };
    (state, runtime_events)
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

#[tokio::test]
async fn subscription_quotas_accept_a_provider_filter() {
    let state = fixture().await;
    let response = dispatch(
        &state,
        "runtime.subscriptionQuotas",
        Some(json!({"runtime": "fake"})),
    )
    .await
    .unwrap();
    assert_eq!(
        response,
        json!([{"runtime": "fake", "status": "unsupported", "stale": false, "limits": []}])
    );
    let error = dispatch(
        &state,
        "runtime.subscriptionQuotas",
        Some(json!({"runtime": "unknown"})),
    )
    .await
    .unwrap_err();
    assert_eq!(error.code, -32602);
}

#[tokio::test]
async fn acp_auth_rejection_updates_only_its_runtime_and_keeps_retryable_session() {
    for (kind, other) in [
        (RuntimeKind::Claude, RuntimeKind::Antigravity),
        (RuntimeKind::Antigravity, RuntimeKind::Claude),
    ] {
        check_runtime_auth_rejection(kind, other).await;
    }
}

async fn check_runtime_auth_rejection(kind: RuntimeKind, other: RuntimeKind) {
    let state = fixture().await;
    let (group, _) = team(&state, "test", Vec::new()).await;
    let mut session = launch(
        &state,
        json!({"agentId": group.lead_agent_id, "groupId": group.id, "temporaryWorkspace": true}),
    )
    .await
    .unwrap();
    session.runtime = kind;
    session.status = SessionStatus::Starting;
    session.native_session_id = Some("original".into());
    state.store.save_session(&session).await.unwrap();
    state.runtimes.write().await.push(RuntimeInfo {
        enabled: true,
        install_source: None,
        update_capability: None,
        permission_mode_option: None,
        probe_duration_ms: None,
        diagnostic_error: None,
        account_label: None,
        checked_at: Some(chrono::Utc::now()),
        kind,
        name: kind.display_name().into(),
        available: true,
        logged_in: true,
        auth_status: Some(RuntimeAuthStatus::Authenticated),
        model_source: None,
        adapter_ready: true,
        path: None,
        version: None,
        detail: String::new(),
        models: Vec::new(),
        capabilities: kind.capabilities(),
    });
    let mut sibling = state.runtimes.read().await[0].clone();
    sibling.kind = other;
    sibling.name = other.display_name().into();
    sibling.capabilities = other.capabilities();
    state.runtimes.write().await.push(sibling);
    let mut changes = state.broadcast_tx.subscribe();
    let mut failure = SessionEvent::new(&session.id, 0, SessionEventKind::Error);
    failure.text = Some(format!("{} 需要登录。", kind.display_name()));
    failure.data = Some(json!({"phase": "before_send", "reason": "authentication_required"}));
    crate::events::record_locked(&state, &mut failure, true)
        .await
        .unwrap();
    let ServerEvent::Runtimes { runtimes } = changes.try_recv().unwrap() else {
        panic!("authentication updates should reach connected settings");
    };
    assert_eq!(
        runtimes[0].auth_status,
        Some(RuntimeAuthStatus::AuthenticationRequired)
    );
    assert!(!runtimes[0].logged_in);
    assert!(runtimes[1].logged_in);
    assert!(runtimes[0].detail.contains(kind.display_name()));
    assert!(runtimes[0].adapter_ready);

    let history: SessionEventsResult = serde_json::from_value(
        dispatch(
            &state,
            "session.events",
            Some(json!({"sessionId": session.id})),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    assert_eq!(history.session.status, SessionStatus::WaitingInput);
    assert_eq!(history.session.native_session_id, session.native_session_id);
    assert!(history.events.iter().any(|event| event.id == failure.id && event.data == failure.data));
    assert!(!history.events.iter().any(|event| event.kind == SessionEventKind::UserMessage));

    let mut ready = agenta_runtime::manager::native_session_event(&session.id, "original");
    crate::events::record_locked(&state, &mut ready, false).await.unwrap();
    assert_eq!(
        state.runtimes.read().await[0].auth_status,
        Some(RuntimeAuthStatus::AuthenticationRequired)
    );
    let mut completed = SessionEvent::new(&session.id, 0, SessionEventKind::TurnCompleted);
    completed.status = Some("end_turn".into());
    crate::events::record_locked(&state, &mut completed, true).await.unwrap();
    let runtimes = state.runtimes.read().await;
    assert_eq!(runtimes[0].auth_status, Some(RuntimeAuthStatus::Authenticated));
    assert!(runtimes[0].logged_in);
    drop(runtimes);
    cleanup(state).await;
}

#[tokio::test]
async fn group_add_member_preserves_existing_memberships_and_broadcasts_bootstrap() {
    let state = fixture().await;
    let (group, mut lead) = team(&state, "Lead", Vec::new()).await;
    let (_, other_lead) = team(&state, "Joining agent", Vec::new()).await;
    let agent = service::default_agent(RuntimeKind::Fake, "fake", Effort::Medium, "Member");
    state.store.save_agent(&agent).await.unwrap();
    lead.duty = "Custom lead duty".into();
    lead.extra_skills = vec!["lead-skill".into()];
    state.store.save_membership(&lead).await.unwrap();
    let member = Membership {
        id: new_id(),
        agent_id: agent.id,
        group_id: group.id.clone(),
        role: MembershipRole::Member,
        duty: "Custom member duty".into(),
        extra_skills: vec!["member-skill".into()],
    };
    state.store.save_membership(&member).await.unwrap();

    let mut events = state.broadcast_tx.subscribe();
    let add = |agent_id: &str| {
        dispatch(
            &state,
            "group.addMember",
            Some(json!({"groupId": group.id, "agentId": agent_id})),
        )
    };
    let added = add(&other_lead.agent_id).await.unwrap();
    assert!(added["id"].as_str().is_some_and(|id| !id.is_empty()));
    assert_eq!(
        added,
        json!({
            "id": added["id"],
            "groupId": group.id,
            "agentId": other_lead.agent_id,
            "role": "member",
            "duty": "成员",
            "extraSkills": [],
        })
    );
    let ServerEvent::Bootstrap { bootstrap } = events.try_recv().unwrap() else {
        panic!("expected a Bootstrap event after adding a member");
    };
    let memberships = serde_json::to_value(bootstrap.memberships).unwrap();
    let memberships = memberships.as_array().unwrap();
    assert_eq!(memberships.len(), 4);
    assert!(memberships.contains(&added));
    for existing in [&lead, &member, &other_lead] {
        assert!(memberships.contains(&serde_json::to_value(existing).unwrap()));
    }

    for existing in [&lead, &member] {
        assert_eq!(
            add(&existing.agent_id).await.unwrap(),
            serde_json::to_value(existing).unwrap()
        );
    }
    assert_eq!(add(&other_lead.agent_id).await.unwrap(), added);
    assert_eq!(state.store.list_memberships().await.unwrap().len(), 4);
    cleanup(state).await;
}

#[tokio::test]
async fn group_add_member_validates_group_and_agent_ids() {
    let state = fixture().await;
    let (group, lead) = team(&state, "Lead", Vec::new()).await;
    let mut events = state.broadcast_tx.subscribe();
    for (params, code) in [
        (
            json!({"groupId": "missing", "agentId": lead.agent_id}),
            -32004,
        ),
        (json!({"groupId": group.id, "agentId": "missing"}), -32004),
        (json!({"agentId": lead.agent_id}), -32602),
        (json!({"groupId": group.id, "agentId": 42}), -32602),
    ] {
        let error = dispatch(&state, "group.addMember", Some(params))
            .await
            .unwrap_err();
        assert_eq!(error.code, code);
    }
    let memberships = state.store.list_memberships().await.unwrap();
    assert_eq!(serde_json::to_value(memberships).unwrap(), json!([lead]));
    assert!(matches!(
        events.try_recv(),
        Err(broadcast::error::TryRecvError::Empty)
    ));
    cleanup(state).await;
}

#[tokio::test]
async fn group_add_member_serializes_concurrent_additions_and_lead_changes() {
    let state = fixture().await;
    let (group, lead) = team(&state, "Lead", Vec::new()).await;
    let first = service::default_agent(RuntimeKind::Fake, "fake", Effort::Medium, "First");
    let second = service::default_agent(RuntimeKind::Fake, "fake", Effort::Medium, "Second");
    state.store.save_agent(&first).await.unwrap();
    state.store.save_agent(&second).await.unwrap();

    let add = |agent_id: &str| {
        dispatch(
            &state,
            "group.addMember",
            Some(json!({"groupId": group.id, "agentId": agent_id})),
        )
    };
    let (added, retried, promoted, updated) = tokio::join!(
        add(&first.id),
        add(&first.id),
        add(&second.id),
        dispatch(
            &state,
            "group.update",
            Some(json!({"groupId": group.id, "leadAgentId": second.id})),
        ),
    );
    let added = added.unwrap();
    let promoted = promoted.unwrap();
    assert_eq!(added, retried.unwrap());
    assert_eq!(updated.unwrap()["leadAgentId"], second.id);

    let memberships = state.store.list_memberships().await.unwrap();
    assert_eq!(memberships.len(), 3);
    for (id, role) in [
        (added["id"].as_str().unwrap(), MembershipRole::Member),
        (promoted["id"].as_str().unwrap(), MembershipRole::Lead),
        (lead.id.as_str(), MembershipRole::Member),
    ] {
        assert!(memberships
            .iter()
            .any(|membership| membership.id == id && membership.role == role));
    }
    cleanup(state).await;
}

async fn launch(state: &AppState, params: Value) -> Result<Session, RpcError> {
    let result = dispatch(state, "session.create", Some(params)).await?;
    Ok(serde_json::from_value(result).unwrap())
}

async fn promote_workspace(
    state: &AppState,
    session_id: &str,
    name: &str,
) -> Result<Workspace, RpcError> {
    let result = dispatch(
        state,
        "session.promoteWorkspace",
        Some(json!({"sessionId": session_id, "name": name})),
    )
    .await?;
    Ok(serde_json::from_value(result).unwrap())
}

async fn wait_for_input(
    updates: &mut broadcast::Receiver<ServerEvent>,
    session_id: &str,
) -> Session {
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        let mut settled = false;
        loop {
            match updates.recv().await.unwrap() {
                ServerEvent::SessionEvent { event }
                    if event.session_id == session_id
                        && event.kind == SessionEventKind::Status
                        && event.status.as_deref() == Some("waiting_input") =>
                {
                    settled = true;
                }
                ServerEvent::SessionUpserted { session } if settled && session.id == session_id => {
                    return session;
                }
                _ => {}
            }
        }
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn configure_acp_model_does_not_reopen_a_saved_session() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let (group, _) = team(&state, "personal", Vec::new()).await;
    let mut updates = state.broadcast_tx.subscribe();
    let session = launch(
        &state,
        json!({"agentId": group.lead_agent_id, "groupId": group.id, "temporaryWorkspace": true}),
    )
    .await
    .unwrap();
    let _ = wait_for_input(&mut updates, &session.id).await;
    state.runtime_manager.stop(&session.id).await.unwrap();
    {
        let _update = state.session_updates.lock().await;
        let mut saved = state.store.get_session(&session.id).await.unwrap().unwrap();
        saved.runtime = RuntimeKind::Dsh;
        saved.native_session_id = Some("saved-native-session".into());
        state.store.save_session(&saved).await.unwrap();
    }

    let result = {
        let _update = state.session_updates.lock().await;
        tokio::time::timeout(
            std::time::Duration::from_secs(2),
            dispatch(
                &state,
                "session.configureAcpModel",
                Some(json!({"sessionId": session.id, "modelId": "other"})),
            ),
        )
        .await
        .expect("Model validation should run while unrelated session updates hold the lock")
        .unwrap_err()
    };
    assert_eq!(result.code, -32009);
    assert!(result.message.contains("未运行"));
    assert!(!state.runtime_manager.is_running(&session.id).await);
    let saved = state.store.get_session(&session.id).await.unwrap().unwrap();
    assert_eq!(saved.model, session.model);
    consumer.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn steer_requires_current_running_codex_turn_and_cleans_rejected_upload() {
    let state = fixture().await;
    let (group, _) = team(&state, "personal", Vec::new()).await;
    let mut session = launch(
        &state,
        json!({
            "agentId": group.lead_agent_id, "groupId": group.id,
            "temporaryWorkspace": true
        }),
    )
    .await
    .unwrap();
    let steer = |params| dispatch(&state, "session.steer", Some(params));
    let mut params = json!({
        "sessionId": session.id, "text": "Keep this draft",
        "attachments": [{"name": "note.txt", "mimeType": "text/plain", "data": "ZmlsZQ=="}],
    });
    assert_eq!(steer(params.clone()).await.unwrap_err().code, -32602);
    params["expectedTurnId"] = json!("old");
    let mut missing = params.clone();
    missing["sessionId"] = json!("missing");
    assert_eq!(steer(missing).await.unwrap_err().code, -32004);
    assert_eq!(steer(params.clone()).await.unwrap_err().code, -32009);

    state.runtime_manager.stop(&session.id).await.unwrap();
    session.runtime = RuntimeKind::Codex;
    session.status = SessionStatus::Running;
    session.turn_id = Some("live".into());
    state.store.save_session(&session).await.unwrap();
    assert_eq!(steer(params.clone()).await.unwrap_err().code, -32009);

    params["expectedTurnId"] = json!("live");
    session.status = SessionStatus::Starting;
    state.store.save_session(&session).await.unwrap();
    assert_eq!(steer(params.clone()).await.unwrap_err().code, -32009);

    session.status = SessionStatus::WaitingApproval;
    state.store.save_session(&session).await.unwrap();
    assert_eq!(steer(params.clone()).await.unwrap_err().code, -32009);
    let attachments = state.home.join("attachments");
    assert!(!attachments.exists());

    session.status = SessionStatus::Running;
    state.store.save_session(&session).await.unwrap();
    assert_eq!(steer(params).await.unwrap_err().code, -32009);
    let mut staged = tokio::fs::read_dir(attachments.join(&session.id))
        .await
        .unwrap();
    assert!(staged.next_entry().await.unwrap().is_none());
    assert!(state
        .store
        .list_events(&session.id, None)
        .await
        .unwrap()
        .is_empty());
    assert!(!state.runtime_manager.is_running(&session.id).await);
    cleanup(state).await;
}

#[tokio::test]
async fn standalone_scratch_promotion_preserves_the_live_conversation_and_files() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let (group, _) = team(&state, "personal", Vec::new()).await;
    let mut updates = state.broadcast_tx.subscribe();
    let session = launch(
        &state,
        json!({
            "agentId": group.lead_agent_id, "groupId": group.id,
            "temporaryWorkspace": true
        }),
    )
    .await
    .unwrap();
    wait_for_input(&mut updates, &session.id).await;
    dispatch(
        &state,
        "session.send",
        Some(json!({"sessionId": session.id, "text": "Original prompt"})),
    )
    .await
    .unwrap();
    let mut before = wait_for_input(&mut updates, &session.id).await;
    before.native_session_id = Some("native-conversation".into());
    state.store.save_session(&before).await.unwrap();
    let history = state.store.list_events(&session.id, None).await.unwrap();
    assert!(history
        .iter()
        .any(|event| event.kind == SessionEventKind::UserMessage));
    let cwd = Path::new(before.worktree_path.as_deref().unwrap());
    let file = cwd.join("notes.txt");
    tokio::fs::write(&file, "keep these notes").await.unwrap();

    let (first, retry) = tokio::join!(
        promote_workspace(&state, &session.id, "  Notes  "),
        promote_workspace(&state, &session.id, "  Notes  "),
    );
    let project = first.unwrap();
    let retry = retry.unwrap();
    assert_eq!(
        serde_json::to_value(&project).unwrap(),
        serde_json::to_value(retry).unwrap()
    );
    assert_eq!(project.name, "Notes");
    assert_eq!(project.kind, WorkspaceKind::Directory);
    assert_eq!(Path::new(&project.path), cwd.canonicalize().unwrap());
    assert!(!cwd.join(".git").exists());
    assert_eq!(
        tokio::fs::read_to_string(&file).await.unwrap(),
        "keep these notes"
    );
    assert_eq!(state.store.list_workspaces().await.unwrap().len(), 1);
    assert!(state.store.list_todos().await.unwrap().is_empty());

    let saved: SessionEventsResult = serde_json::from_value(
        dispatch(
            &state,
            "session.events",
            Some(json!({"sessionId": session.id})),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    before.workspace_id = Some(project.id.clone());
    before.updated_at = saved.session.updated_at;
    assert_eq!(
        serde_json::to_value(&saved.session).unwrap(),
        serde_json::to_value(before).unwrap()
    );
    assert_eq!(
        serde_json::to_value(saved.events).unwrap(),
        serde_json::to_value(history).unwrap()
    );

    while updates.try_recv().is_ok() {}
    dispatch(
        &state,
        "session.send",
        Some(json!({"sessionId": session.id, "text": "Continue in place"})),
    )
    .await
    .unwrap();
    let continued = wait_for_input(&mut updates, &session.id).await;
    assert_eq!(continued.workspace_id.as_deref(), Some(project.id.as_str()));
    assert_eq!(continued.worktree_path, session.worktree_path);
    assert_eq!(
        continued.native_session_id.as_deref(),
        Some("native-conversation")
    );
    assert!(continued.event_count > saved.session.event_count);
    consumer.abort();
    let _ = consumer.await;
    cleanup(state).await;
}

#[tokio::test]
async fn linked_scratch_promotion_attaches_the_existing_todo_for_either_scratch_root() {
    let state = fixture().await;
    let (group, _) = team(&state, "team", Vec::new()).await;
    for standalone in [false, true] {
        let mut todo = Todo::new("Existing task");
        todo.temporary_workspace = true;
        todo.group_id = Some(group.id.clone());
        todo.assignee_agent_id = Some(group.lead_agent_id.clone());
        todo.assignee_is_explicit = true;
        let session = if standalone {
            let session = launch(
                &state,
                json!({
                    "agentId": group.lead_agent_id, "groupId": group.id,
                    "temporaryWorkspace": true
                }),
            )
            .await
            .unwrap();
            let promoted = dispatch(
                &state,
                "session.promote",
                Some(json!({"sessionId": session.id})),
            )
            .await
            .unwrap();
            todo.id = promoted["id"].as_str().unwrap().to_string();
            session
        } else {
            state.store.save_todo(&todo).await.unwrap();
            launch(&state, json!({"todoId": todo.id})).await.unwrap()
        };
        let before = state.store.get_todo(&todo.id).await.unwrap().unwrap();
        let mut updates = state.broadcast_tx.subscribe();
        let project = promote_workspace(&state, &session.id, "Project")
            .await
            .unwrap();
        assert!(matches!(
            updates.try_recv().unwrap(),
            ServerEvent::WorkspaceUpserted { workspace } if workspace.id == project.id
        ));
        assert!(matches!(
            updates.try_recv().unwrap(),
            ServerEvent::TodoUpserted { todo: updated } if updated.id == todo.id
        ));
        assert!(matches!(
            updates.try_recv().unwrap(),
            ServerEvent::SessionUpserted { session: updated } if updated.id == session.id
        ));
        let saved = state.store.get_session(&session.id).await.unwrap().unwrap();
        assert_eq!(saved.todo_id.as_deref(), Some(todo.id.as_str()));
        assert_eq!(saved.workspace_id.as_deref(), Some(project.id.as_str()));
        assert_eq!(saved.worktree_path, session.worktree_path);
        let updated = state.store.get_todo(&todo.id).await.unwrap().unwrap();
        assert_eq!(updated.workspace_ids, [project.id.clone()]);
        assert!(!updated.temporary_workspace);
        assert_eq!(updated.assignee_is_explicit, before.assignee_is_explicit);
        assert_eq!(updated.title, before.title);
        assert_eq!(updated.status, before.status);

        let next = launch(&state, json!({"todoId": todo.id})).await.unwrap();
        assert_eq!(next.workspace_id.as_deref(), Some(project.id.as_str()));
        assert_eq!(next.worktree_path.as_deref(), Some(project.path.as_str()));
    }
    assert_eq!(state.store.list_todos().await.unwrap().len(), 2);
    cleanup(state).await;
}

#[tokio::test]
async fn concurrent_promotions_bind_the_todo_to_only_one_project() {
    let state = fixture().await;
    let (group, _) = team(&state, "team", Vec::new()).await;
    let mut todo = Todo::new("Two scratch sessions");
    todo.group_id = Some(group.id);
    todo.temporary_workspace = true;
    state.store.save_todo(&todo).await.unwrap();
    let params = json!({"todoId": todo.id});
    let first = launch(&state, params.clone()).await.unwrap();
    let second = launch(&state, params).await.unwrap();
    let (one, two) = tokio::join!(
        promote_workspace(&state, &first.id, "First"),
        promote_workspace(&state, &second.id, "Second"),
    );
    let (one, two) = (one.unwrap(), two.unwrap());
    assert_ne!(one.id, two.id);
    let winner = state.store.get_todo(&todo.id).await.unwrap().unwrap();
    assert_eq!(winner.workspace_ids.len(), 1);
    assert!([&one.id, &two.id].contains(&&winner.workspace_ids[0]));
    for (session, project) in [(&first, &one), (&second, &two)] {
        let saved = state.store.get_session(&session.id).await.unwrap().unwrap();
        assert_eq!(saved.workspace_id.as_ref(), Some(&project.id));
        promote_workspace(&state, &session.id, "Retry")
            .await
            .unwrap();
    }
    let current = state.store.get_todo(&todo.id).await.unwrap().unwrap();
    assert_eq!(current.workspace_ids, winner.workspace_ids);
    cleanup(state).await;
}

#[tokio::test]
async fn scratch_promotion_preserves_other_associations_and_existing_workspace_settings() {
    let state = fixture().await;
    let other = workspace(&state, "other-project").await;
    let (group, _) = team(&state, "team", Vec::new()).await;
    let mut todo = Todo::new("Has a project");
    todo.workspace_ids.push(other.id.clone());
    todo.group_id = Some(group.id.clone());
    state.store.save_todo(&todo).await.unwrap();
    let mut session = launch(
        &state,
        json!({"todoId": todo.id, "temporaryWorkspace": true}),
    )
    .await
    .unwrap();
    session.workspace_id = Some(other.id.clone());
    state.store.save_session(&session).await.unwrap();
    let error = promote_workspace(&state, &session.id, "Project")
        .await
        .unwrap_err();
    assert!(error.message.contains("其他目录"));
    assert_eq!(state.store.list_workspaces().await.unwrap().len(), 1);

    session.workspace_id = None;
    state.store.save_session(&session).await.unwrap();
    let mut registered =
        service::workspace_from_path(session.worktree_path.as_deref().unwrap(), &state.store)
            .await
            .unwrap();
    registered.name = "Saved project name".into();
    registered.default_group_id = Some(group.id.clone());
    state.store.register_workspace(&registered).await.unwrap();
    let promoted = promote_workspace(&state, &session.id, "Ignored new name")
        .await
        .unwrap();
    assert_eq!(
        serde_json::to_value(promoted).unwrap(),
        serde_json::to_value(registered).unwrap()
    );
    let updated = state.store.get_todo(&todo.id).await.unwrap().unwrap();
    assert_eq!(updated.workspace_ids, [other.id]);
    assert_eq!(updated.updated_at, todo.updated_at);
    cleanup(state).await;
}

#[tokio::test]
async fn scratch_promotion_requires_an_existing_directory_owned_by_this_session() {
    let state = fixture().await;
    let (group, _) = team(&state, "personal", Vec::new()).await;
    let mut session = launch(
        &state,
        json!({"agentId": group.lead_agent_id, "temporaryWorkspace": true}),
    )
    .await
    .unwrap();
    let scratch = session.worktree_path.clone().unwrap();
    let outside = state.home.join("outside-scratch");
    let different_session = state.home.join("scratch").join(new_id());
    for path in [&outside, &different_session] {
        tokio::fs::create_dir(path).await.unwrap();
        session.worktree_path = Some(path.to_str().unwrap().into());
        state.store.save_session(&session).await.unwrap();
        assert_eq!(
            promote_workspace(&state, &session.id, "Project")
                .await
                .unwrap_err()
                .code,
            -32602
        );
    }
    session.worktree_path = Some(scratch.clone());
    state.store.save_session(&session).await.unwrap();
    assert_eq!(
        promote_workspace(&state, &session.id, "  ")
            .await
            .unwrap_err()
            .code,
        -32602
    );
    tokio::fs::remove_dir(&scratch).await.unwrap();
    assert_eq!(
        promote_workspace(&state, &session.id, "Project")
            .await
            .unwrap_err()
            .code,
        -32602
    );

    #[cfg(unix)]
    {
        tokio::fs::symlink(&outside, &scratch).await.unwrap();
        assert_eq!(
            promote_workspace(&state, &session.id, "Project")
                .await
                .unwrap_err()
                .code,
            -32602
        );

        let todo_scratch = state.worktrees.root().join("scratch");
        tokio::fs::create_dir_all(state.worktrees.root())
            .await
            .unwrap();
        tokio::fs::create_dir(outside.join(&session.id))
            .await
            .unwrap();
        tokio::fs::symlink(&outside, &todo_scratch).await.unwrap();
        session.worktree_path = Some(todo_scratch.join(&session.id).to_str().unwrap().into());
        state.store.save_session(&session).await.unwrap();
        assert_eq!(
            promote_workspace(&state, &session.id, "Project")
                .await
                .unwrap_err()
                .code,
            -32602
        );
    }
    assert!(state.store.list_workspaces().await.unwrap().is_empty());
    assert!(state
        .store
        .get_session(&session.id)
        .await
        .unwrap()
        .unwrap()
        .workspace_id
        .is_none());
    cleanup(state).await;
}

#[tokio::test]
async fn scratch_promotion_uses_both_group_allowlists_without_modifying_them() {
    let state = fixture().await;
    let allowed = workspace(&state, "allowed-project").await;
    let (mut restricted, _) = team(&state, "restricted", vec![allowed.id.clone()]).await;
    let (unrestricted, _) = team(&state, "unrestricted", Vec::new()).await;
    let mut todo = Todo::new("Restricted parent");
    todo.temporary_workspace = true;
    todo.group_id = Some(restricted.id.clone());
    state.store.save_todo(&todo).await.unwrap();

    for group in [&restricted, &unrestricted] {
        let session = launch(
            &state,
            json!({"todoId": todo.id, "groupId": group.id, "agentId": group.lead_agent_id}),
        )
        .await
        .unwrap();
        let error = promote_workspace(&state, &session.id, "Project")
            .await
            .unwrap_err();
        assert!(error.message.contains("白名单"));
        assert_eq!(state.store.list_workspaces().await.unwrap().len(), 1);
        let preserved = state.store.get_todo(&todo.id).await.unwrap().unwrap();
        assert!(preserved.temporary_workspace && preserved.workspace_ids.is_empty());
        assert!(state
            .store
            .get_session(&session.id)
            .await
            .unwrap()
            .unwrap()
            .workspace_id
            .is_none());
    }

    let session = launch(
        &state, json!({"agentId": restricted.lead_agent_id, "groupId": restricted.id, "temporaryWorkspace": true}),
    )
    .await.unwrap();
    assert!(promote_workspace(&state, &session.id, "Project")
        .await
        .is_err());
    let registered =
        service::workspace_from_path(session.worktree_path.as_deref().unwrap(), &state.store)
            .await
            .unwrap();
    state.store.register_workspace(&registered).await.unwrap();
    restricted.allowed_workspace_ids.push(registered.id.clone());
    state.store.save_group(&restricted).await.unwrap();
    let promoted = promote_workspace(&state, &session.id, "Project")
        .await
        .unwrap();
    assert_eq!(promoted.id, registered.id);
    let saved = state
        .store
        .get_group(&restricted.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(saved.allowed_workspace_ids, [allowed.id, registered.id]);
    cleanup(state).await;
}

#[tokio::test]
async fn scratch_promotion_preserves_staged_and_unstaged_git_work() {
    let state = fixture().await;
    let (group, _) = team(&state, "personal", Vec::new()).await;
    let session = launch(
        &state,
        json!({"agentId": group.lead_agent_id, "temporaryWorkspace": true}),
    )
    .await
    .unwrap();
    let cwd = Path::new(session.worktree_path.as_deref().unwrap());
    let git = |args: &[&str]| {
        let output = std::process::Command::new("git")
            .args(args)
            .current_dir(cwd)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        output.stdout
    };
    git(&["init", "-b", "main"]);
    tokio::fs::write(cwd.join("draft.txt"), "staged")
        .await
        .unwrap();
    git(&["add", "draft.txt"]);
    tokio::fs::write(cwd.join("draft.txt"), "edited")
        .await
        .unwrap();
    let before = git(&["status", "--porcelain"]);
    assert_eq!(before, b"AM draft.txt\n");

    let project = promote_workspace(&state, &session.id, "Git project")
        .await
        .unwrap();
    assert_eq!(project.kind, WorkspaceKind::Repo);
    assert_eq!(project.default_branch.as_deref(), Some("main"));
    assert_eq!(git(&["status", "--porcelain"]), before);
    assert_eq!(git(&["show", ":draft.txt"]), b"staged");
    assert_eq!(
        tokio::fs::read(cwd.join("draft.txt")).await.unwrap(),
        b"edited"
    );
    let saved = state.store.get_session(&session.id).await.unwrap().unwrap();
    assert_eq!(saved.worktree_path, session.worktree_path);
    assert!(saved.branch.is_none());
    assert_eq!(saved.workspace_id.as_deref(), Some(project.id.as_str()));
    cleanup(state).await;
}

async fn cleanup(state: AppState) {
    state.runtime_manager.stop_all().await;
    state.store.pool().close().await;
    // A closing SQLite worker can still create a WAL sidecar while the
    // test directory is being enumerated. Retry teardown only, never the test.
    for delay in [10, 30, 90] {
        match tokio::fs::remove_dir_all(&state.home).await {
            Ok(()) => return,
            Err(_) if state.home.is_dir() => {
                tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
            }
            Err(error) => panic!("could not clean up {:?}: {error}", state.home),
        }
    }
    tokio::fs::remove_dir_all(&state.home).await.unwrap();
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
async fn settings_update_validates_merges_and_clears_runtime_env() {
    let state = fixture().await;

    let first = dispatch(
        &state,
        "settings.update",
        Some(json!({
            "runtimeEnv": {
                "antigravity": {
                    "HTTPS_PROXY": " http://127.0.0.1:17890 ",
                    "NO_PROXY": "127.0.0.1,localhost,::1"
                },
                "codex": {
                    "HTTP_PROXY": "http://127.0.0.1:8888"
                }
            }
        })),
    )
    .await
    .unwrap();
    assert_eq!(
        first["runtimeEnv"]["antigravity"]["HTTPS_PROXY"],
        "http://127.0.0.1:17890"
    );
    assert_eq!(
        first["runtimeEnv"]["codex"]["HTTP_PROXY"],
        "http://127.0.0.1:8888"
    );

    // Partial update merges per runtime key and empty map clears that runtime only.
    let updated = dispatch(
        &state,
        "settings.update",
        Some(json!({
            "runtimeEnv": {
                "codex": {}
            }
        })),
    )
    .await
    .unwrap();
    assert_eq!(
        updated["runtimeEnv"]["antigravity"]["HTTPS_PROXY"],
        "http://127.0.0.1:17890"
    );
    assert!(updated["runtimeEnv"].get("codex").is_none());

    for invalid in [
        json!({"runtimeEnv": {"fake": {"HTTPS_PROXY": "http://127.0.0.1:1"}}}),
        json!({"runtimeEnv": {"antigravity": {"1BAD": "x"}}}),
        json!({"runtimeEnv": {"codex": {"CODEX_HOME": "/tmp/evil"}}}),
    ] {
        assert_eq!(
            dispatch(&state, "settings.update", Some(invalid))
                .await
                .unwrap_err()
                .code,
            -32602
        );
    }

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
async fn inbox_reading_and_archiving_keep_the_processing_result() {
    let state = fixture().await;
    let captured = dispatch(
        &state,
        "inbox.capture",
        Some(json!({ "text": "GitHub review", "kind": "manual" })),
    )
    .await
    .unwrap();
    let id = captured["id"].as_str().unwrap();
    let act = |action| {
        dispatch(
            &state,
            "inbox.act",
            Some(json!({ "id": id, "action": action })),
        )
    };

    assert_eq!(act("read").await.unwrap()["status"], "read");
    assert_eq!(act("unread").await.unwrap()["status"], "unread");

    let mut conversion_events = state.broadcast_tx.subscribe();
    let (converted, retry) = tokio::join!(act("todo"), act("todo"));
    let converted = converted.unwrap();
    assert_eq!(converted["status"], "converted");
    assert_eq!(retry.unwrap()["todoId"], converted["todoId"]);
    assert_eq!(state.store.list_todos().await.unwrap().len(), 1);
    assert!(matches!(
        conversion_events.try_recv().unwrap(),
        ServerEvent::TodoUpserted { todo } if Some(todo.id.as_str()) == converted["todoId"].as_str()
    ));
    assert!(matches!(
        conversion_events.try_recv().unwrap(),
        ServerEvent::InboxUpserted { item } if item.todo_id.as_deref() == converted["todoId"].as_str()
    ));

    let archived = act("archive").await.unwrap();
    assert_eq!(archived["archived"], true);
    assert_eq!(archived["status"], "converted");
    assert_eq!(act("read").await.unwrap(), archived);
    let restored = act("restore").await.unwrap();
    assert_eq!(restored["archived"], false);
    assert_eq!(restored["todoId"], converted["todoId"]);

    let mut old_archive = converted;
    old_archive["status"] = json!("archived");
    old_archive.as_object_mut().unwrap().remove("archived");
    let old_item: InboxItem = serde_json::from_value(old_archive).unwrap();
    state.store.save_inbox(&old_item).await.unwrap();
    let restored = act("restore").await.unwrap();
    assert_eq!(restored["archived"], false);
    assert_eq!(restored["status"], "converted");

    cleanup(state).await;
}

#[tokio::test]
async fn inbox_reply_retry_to_a_replied_item_never_calls_the_adapter() {
    let state = fixture().await;
    let captured = dispatch(
        &state,
        "inbox.capture",
        Some(json!({ "text": "Fixture message", "kind": "manual" })),
    )
    .await
    .unwrap();
    let mut item: InboxItem = serde_json::from_value(captured).unwrap();
    item.source.kind = SourceKind::Lark;
    // A missing message ID fails before the adapter can send anything.
    state.store.save_inbox(&item).await.unwrap();
    let act = || {
        dispatch(
            &state,
            "inbox.act",
            Some(json!({ "id": item.id, "action": "reply", "reply": "Fixture reply" })),
        )
    };
    assert!(act().await.is_err());
    let replied = InboxItem {
        status: InboxStatus::Replied,
        ..item.clone()
    };
    state.store.save_inbox(&replied).await.unwrap();
    let retried = act().await.unwrap();
    assert_eq!(retried, serde_json::to_value(replied).unwrap());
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
    // This test drives persisted events directly. Live fake approvals would
    // otherwise race the synthetic approvals (especially during checkpoint I/O).
    state.runtime_manager.stop(&first.id).await.unwrap();
    state.runtime_manager.stop(&second.id).await.unwrap();

    for (mut event, status, reason) in [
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
        let _update = state.session_updates.lock().await;
        crate::events::record_locked(&state, &mut event, true).await.unwrap();

        let saved = state.store.get_todo(&todo.id).await.unwrap().unwrap();
        assert_eq!(saved.status, status);
        assert_eq!(saved.needs_me_reason.as_deref(), reason);
        assert_eq!(saved.assignee_agent_id, todo.assignee_agent_id);
        assert!(saved.assignee_is_explicit);
    }
    cleanup(state).await;
}

#[tokio::test]
async fn capture_create_retries_after_lost_replies() {
    let mut state = fixture().await;
    let (group, lead) = team(&state, "Capture", Vec::new()).await;
    let request_id = new_id();
    let cases = [
        ("todo.create", "todo", "title", json!({"title": "Capture once"})),
        ("inbox.capture", "inbox", "text", json!({"text": "Capture once", "kind": "capture"})),
        ("session.create", "session", "initialPrompt", json!({
            "title": "Capture once", "agentId": lead.agent_id, "groupId": group.id,
            "temporaryWorkspace": true, "initialPrompt": "Capture once",
        })),
    ];
    for (method, kind, changed_field, mut params) in cases {
        params["requestId"] = json!(request_id);
        let send = || dispatch(&state, method, Some(params.clone()));
        // The server completed the mutation; the client never saw the first result.
        let (lost, retry) = tokio::join!(send(), send());
        let id = lost.unwrap()["id"].clone();
        assert_eq!(retry.unwrap()["id"], id, "{method} duplicated a lost reply");
        assert_eq!(state.store.count(kind).await.unwrap(), 1);

        state.runtime_manager.stop_all().await;
        state.store.pool().close().await;
        state.store = Store::open(&state.home.join("agenta.db")).await.unwrap();
        service::recover_active_sessions(&state.store).await.unwrap();
        let replay = dispatch(&state, method, Some(params.clone())).await.unwrap();
        assert_eq!(replay["id"], id);
        if kind == "session" {
            assert_eq!(replay["status"], "interrupted");
            assert!(!state.runtime_manager.is_running(id.as_str().unwrap()).await);
        }
        params[changed_field] = json!("Changed draft");
        assert_eq!(dispatch(&state, method, Some(params)).await.unwrap_err().code, -32009);
        assert_eq!(state.store.count(kind).await.unwrap(), 1);
    }
    cleanup(state).await;
}

#[tokio::test]
async fn capture_create_rolls_back_receipt_and_remembers_deleted_todo() {
    let state = fixture().await;
    let prerequisite = Todo::new("Inputs");
    let params = json!({"requestId": new_id(), "title": "Rollback capture", "prerequisiteIds": [prerequisite.id]});
    assert!(dispatch(&state, "todo.create", Some(params.clone())).await.unwrap_err().message.contains("不存在"));
    state.store.save_todo(&prerequisite).await.unwrap();
    let create = || dispatch(&state, "todo.create", Some(params.clone()));
    sqlx::query(
        "CREATE TRIGGER fail_todo_create BEFORE INSERT ON entities
         WHEN NEW.kind = 'todo'
         BEGIN SELECT RAISE(ABORT, 'injected create failure'); END",
    )
    .execute(state.store.pool())
    .await
    .unwrap();
    assert_eq!(create().await.unwrap_err().code, -32000);
    assert_eq!(state.store.count("todo").await.unwrap(), 1);

    sqlx::query("DROP TRIGGER fail_todo_create")
        .execute(state.store.pool())
        .await
        .unwrap();
    // The same request can now commit because the failed write left no receipt.
    let saved = create().await.unwrap();
    let id = saved["id"].as_str().unwrap();
    assert!(state.store.delete_todo(id).await.unwrap());
    // Deletion leaves the receipt, so this retry cannot resurrect the Todo.
    assert_eq!(create().await.unwrap_err().code, -32004);
    assert_eq!(state.store.count("todo").await.unwrap(), 1);
    cleanup(state).await;
}

#[tokio::test]
async fn explicit_empty_profile_and_duties_survive_create_and_edit() {
    let state = fixture().await;
    let (team, _) = team(&state, "Lead", vec![]).await;
    let agent = dispatch(
        &state,
        "agent.create",
        Some(json!({
            "name": "Reader", "runtime": "fake", "model": "fake", "title": ""
        })),
    )
    .await
    .unwrap();
    assert_eq!(agent["title"], "");
    let group = dispatch(
        &state,
        "group.create",
        Some(json!({
            "name": "Review", "leadAgentId": team.lead_agent_id, "leadDuty": "",
            "members": [{"agentId": agent["id"], "duty": ""}]
        })),
    )
    .await
    .unwrap();
    let members: Vec<_> = state
        .store
        .list_memberships()
        .await
        .unwrap()
        .into_iter()
        .filter(|m| m.group_id == group["id"].as_str().unwrap())
        .collect();
    assert_eq!(members.len(), 2);
    for m in &members {
        assert!(m.duty.is_empty());
        dispatch(
            &state,
            "membership.update",
            Some(json!({
                "membershipId": m.id, "duty": "Review changes"
            })),
        )
        .await
        .unwrap();
    }
    dispatch(
        &state,
        "group.update",
        Some(json!({
            "groupId": group["id"], "leadDuty": "",
            "members": [{"agentId": agent["id"]}]
        })),
    )
    .await
    .unwrap();
    let edited = state.store.list_memberships().await.unwrap();
    for m in members {
        let saved = edited.iter().find(|entry| entry.id == m.id).unwrap();
        if saved.role == MembershipRole::Lead {
            assert!(saved.duty.is_empty());
        } else {
            assert_eq!(saved.duty, "Review changes");
            let cleared = dispatch(
                &state,
                "membership.update",
                Some(json!({
                    "membershipId": saved.id, "duty": " "
                })),
            )
            .await
            .unwrap();
            assert_eq!(cleared["duty"], "");
        }
    }
    cleanup(state).await;
}

#[tokio::test]
async fn group_context_preserves_explicit_rules_without_legacy_permission_prompts() {
    let state = fixture().await;
    let agent_value = dispatch(
        &state,
        "agent.create",
        Some(json!({
            "name": "Reviewer",
            "runtime": "fake",
            "model": "fake-smart",
            "reasoningEffort": "high",
            "color": "#0a84ff",
            "permissions": {
                "canWrite": true,
                "canNetwork": true,
                "canRunCommands": true,
                "allowedMachines": ["local"],
            },
        })),
    )
    .await
    .unwrap();
    let agent: Agent = serde_json::from_value(agent_value).unwrap();
    assert_eq!(agent.color, "#0a84ff");
    assert_eq!(agent.reasoning_effort.as_deref(), Some("high"));

    let member = service::default_agent(RuntimeKind::Fake, "Coder", Effort::Medium, "Coder");
    state.store.save_agent(&member).await.unwrap();

    let created_group: Group = serde_json::from_value(
        dispatch(
            &state,
            "group.create",
            Some(json!({
                "name": "AuditTeam",
                "leadAgentId": agent.id,
                "leadDuty": "审查负责人：统筹拆分与验收",
                "members": [{ "agentId": member.id, "duty": "负责单测验证" }],
                "rules": ["只做只读审查，不得改文件", "先给风险排序"],
                "permissions": { "canWrite": false, "canNetwork": false, "canRunCommands": true },
            })),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    assert!(!created_group.permissions.can_write);
    assert!(!created_group.permissions.can_network);
    assert!(created_group.permissions.can_run_commands);

    let todo: Todo = serde_json::from_value(
        dispatch(
            &state,
            "todo.create",
            Some(json!({
                "title": "Audit security",
                "groupId": created_group.id,
                "temporaryWorkspace": true,
            })),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    let session = launch(
        &state,
        json!({ "todoId": todo.id, "temporaryWorkspace": true, "initialPrompt": "Start check" }),
    )
    .await
    .unwrap();
    let notes = build_session_context_notes(
        &state,
        &session,
        &recovery_agent(&state.store, &agent.id, Some(&created_group.id))
            .await
            .unwrap(),
        Some(&todo),
        false,
        true,
        false,
    )
    .await
    .unwrap()
    .unwrap();
    let rendered = notes.render();
    assert!(rendered.contains("AuditTeam"));
    assert!(rendered.contains("审查负责人：统筹拆分与验收"));
    assert!(rendered.contains("只做只读审查，不得改文件"));
    assert!(rendered.contains("Coder（负责单测验证）"));
    assert!(!rendered.contains("只读模式，禁止修改文件"));
    assert!(!rendered.contains("禁止访问网络"));
    assert!(rendered.contains("Audit security"));
    assert!(notes.entries.iter().any(|entry| {
        entry.key == "agenta_group"
            && !entry.trusted
            && entry.text.contains("AuditTeam")
            && entry.text.contains("只做只读审查，不得改文件")
    }));
    assert!(notes.entries.iter().all(|entry| entry.key != "agenta_permissions"));
    assert!(notes.entries.iter().any(|entry| {
        entry.key == "agenta_todo" && !entry.trusted && entry.text.contains("Audit security")
    }));
    assert!(notes
        .entries
        .iter()
        .all(|entry| entry.key != "agenta_tools"));

    let recovered = recovery_agent(&state.store, &agent.id, Some(&created_group.id))
        .await
        .unwrap();
    assert!(recovered.permissions.can_write);
    assert!(recovered.permissions.can_network);
    assert!(recovered.permissions.can_run_commands);
    cleanup(state).await;
}

#[tokio::test]
async fn removing_groups_last_workspace_fails_closed() {
    let state = fixture().await;
    let first = workspace(&state, "first-repo").await;
    let second = workspace(&state, "second-repo").await;
    let (group, lead) = team(&state, "RestrictedLead", vec![first.id.clone()]).await;

    dispatch(&state, "workspace.remove", Some(json!({ "id": first.id })))
        .await
        .unwrap();
    let saved_group = state.store.get_group(&group.id).await.unwrap().unwrap();
    assert!(saved_group.allowed_workspace_ids.is_empty());
    assert!(saved_group.restrict_workspaces);
    assert!(!saved_group.allows_workspace(&second.id));

    let err = dispatch(
        &state,
        "session.create",
        Some(json!({
            "agentId": lead.agent_id,
            "groupId": group.id,
            "workspaceId": second.id,
            "initialPrompt": "Try forbidden workspace",
        })),
    )
    .await
    .unwrap_err();
    assert!(err.message.contains("小组无权访问"));
    cleanup(state).await;
}

#[tokio::test]
async fn group_and_agent_delete_clean_router_bots_routines_and_memories() {
    let state = fixture().await;
    let (backup_group, backup_lead) = team(&state, "Backup", Vec::new()).await;
    let lead_agent = service::default_agent(RuntimeKind::Fake, "LeadA", Effort::Medium, "LeadA");
    state.store.save_agent(&lead_agent).await.unwrap();
    let member_agent = service::default_agent(RuntimeKind::Fake, "MemberB", Effort::Medium, "MemberB");
    state.store.save_agent(&member_agent).await.unwrap();

    let created_group: Group = serde_json::from_value(
        dispatch(
            &state,
            "group.create",
            Some(json!({
                "name": "TempGroup",
                "leadAgentId": lead_agent.id,
                "members": [{ "agentId": member_agent.id, "duty": "OldDuty" }],
            })),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    let memberships = state.store.list_memberships().await.unwrap();
    let member_membership = memberships
        .iter()
        .find(|m| m.group_id == created_group.id && m.agent_id == member_agent.id)
        .unwrap();
    let updated_membership: Membership = serde_json::from_value(
        dispatch(
            &state,
            "membership.update",
            Some(json!({ "membershipId": member_membership.id, "duty": "NewDuty" })),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    assert_eq!(updated_membership.duty, "NewDuty");

    state
        .store
        .save_router(&RouterRole {
            agent_id: member_agent.id.clone(),
            rules: vec![RouterRule {
                id: new_id(),
                name: "route-temp".into(),
                enabled: true,
                priority: 1,
                match_kind: MatchKind::Keyword,
                match_value: "temp".into(),
                group_id: created_group.id.clone(),
            }],
        })
        .await
        .unwrap();
    let mut bot_agent = member_agent.clone();
    bot_agent.bot = Some(BotBinding {
        lark_profile: "default".into(),
        route_to: BotRoute::Group,
        group_id: Some(created_group.id.clone()),
        owner_open_id: None,
        disabled_command_ids: None,
        group_trigger: None,
    });
    state.store.save_agent(&bot_agent).await.unwrap();
    let routine = dispatch(
        &state,
        "routine.save",
        Some(json!({
            "title": "group check",
            "prompt": "ping",
            "firstRunAt": (Utc::now() + chrono::Duration::hours(1)).to_rfc3339(),
            "timezone": "UTC",
            "cadence": "daily",
            "groupId": created_group.id,
        })),
    )
    .await
    .unwrap();
    agenta_core::memory::remember(
        &state.store,
        MemoryScope::Group,
        &created_group.id,
        "Group memory",
        None,
        Utc::now(),
    )
    .await
    .unwrap();
    agenta_core::memory::remember(
        &state.store,
        MemoryScope::Agent,
        &member_agent.id,
        "Agent memory",
        None,
        Utc::now(),
    )
    .await
    .unwrap();

    dispatch(&state, "group.delete", Some(json!({ "groupId": created_group.id })))
        .await
        .unwrap();
    assert!(state.store.router().await.unwrap().unwrap().rules.is_empty());
    let reloaded_bot_agent = state.store.get_agent(&member_agent.id).await.unwrap().unwrap();
    let bot = reloaded_bot_agent.bot.unwrap();
    assert_eq!(bot.group_id, None);
    assert_eq!(bot.route_to, BotRoute::Self_);
    assert_eq!(
        agenta_core::routines::find(&state.store, routine["id"].as_str().unwrap())
            .await
            .unwrap()
            .unwrap()
            .group_id,
        None
    );
    assert!(agenta_core::memory::list(&state.store, MemoryScope::Group, &created_group.id)
        .await
        .unwrap()
        .is_empty());

    let renamed: Agent = serde_json::from_value(
        dispatch(
            &state,
            "agent.update",
            Some(json!({ "agentId": member_agent.id, "name": "Zed" })),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    assert_eq!(renamed.avatar, "Z");

    dispatch(&state, "agent.delete", Some(json!({ "agentId": member_agent.id })))
        .await
        .unwrap();
    assert!(agenta_core::memory::list(&state.store, MemoryScope::Agent, &member_agent.id)
        .await
        .unwrap()
        .is_empty());
    let router_after = state.store.router().await.unwrap().unwrap();
    assert_ne!(router_after.agent_id, member_agent.id);
    let _ = (backup_group, backup_lead);
    cleanup(state).await;
}

#[tokio::test]
async fn turn_completed_sets_unread_and_mark_read_clears_without_touching_updated_at() {
    let state = fixture().await;
    let (group, _) = team(&state, "personal", Vec::new()).await;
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
    assert!(!session.unread);

    let mut prompt = SessionEvent::new(&session.id, 0, SessionEventKind::UserMessage);
    prompt.text = Some("run task".into());
    crate::events::record_locked(&state, &mut prompt, true)
        .await
        .unwrap();
    assert!(!state.store.get_session(&session.id).await.unwrap().unwrap().unread);

    let mut completed = SessionEvent::new(&session.id, 0, SessionEventKind::TurnCompleted);
    completed.status = Some("end_turn".into());
    crate::events::record_locked(&state, &mut completed, true)
        .await
        .unwrap();
    let after_turn = state.store.get_session(&session.id).await.unwrap().unwrap();
    assert!(after_turn.unread);
    assert_eq!(after_turn.status, SessionStatus::WaitingInput);
    assert_eq!(after_turn.last_turn_outcome, Some(agenta_protocol::SessionTurnOutcome::Completed));

    dispatch(
        &state,
        "session.markRead",
        Some(json!({ "sessionId": session.id })),
    )
    .await
    .unwrap();
    let after_read = state.store.get_session(&session.id).await.unwrap().unwrap();
    assert!(!after_read.unread);
    assert_eq!(after_read.updated_at, after_turn.updated_at);
    assert_eq!(after_read.last_turn_outcome, after_turn.last_turn_outcome);

    // Simulate a session saved before turn outcomes became part of the snapshot.
    sqlx::query("UPDATE entities SET data=json_remove(data,'$.lastTurnOutcome') WHERE kind='session' AND id=?")
        .bind(&session.id)
        .execute(state.store.pool())
        .await
        .unwrap();
    let reopened = Store::open(&state.home.join("agenta.db")).await.unwrap();
    let backfilled = reopened.get_session(&session.id).await.unwrap().unwrap();
    assert_eq!(backfilled.last_turn_outcome, after_turn.last_turn_outcome);
    assert!(!backfilled.unread);
    reopened.pool().close().await;

    let mut failed = SessionEvent::new(&session.id, 0, SessionEventKind::Status);
    failed.status = Some("failed".into());
    crate::events::record_locked(&state, &mut failed, true).await.unwrap();
    let after_failure = state.store.get_session(&session.id).await.unwrap().unwrap();
    assert_eq!(after_failure.status, SessionStatus::Failed);
    assert!(after_failure.unread);
    let mut followup = SessionEvent::new(&session.id, 0, SessionEventKind::UserMessage);
    followup.text = Some("Check again".into());
    crate::events::record_locked(&state, &mut followup, true).await.unwrap();
    assert!(state.store.get_session(&session.id).await.unwrap().unwrap().unread);

    cleanup(state).await;
}

async fn init_test_git_workspace(state: &AppState, name: &str) -> (Workspace, PathBuf) {
    let repo = state.home.join(name);
    tokio::fs::create_dir_all(&repo).await.unwrap();
    let run_git = |args: &[&str]| {
        let output = std::process::Command::new("git")
            .args(args)
            .current_dir(&repo)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "git {args:?} failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    };
    run_git(&["init", "-b", "main"]);
    run_git(&["config", "user.email", "test@example.com"]);
    run_git(&["config", "user.name", "Test"]);
    std::fs::write(repo.join("README.md"), "main\n").unwrap();
    run_git(&["add", "."]);
    run_git(&["commit", "-m", "init"]);
    run_git(&["checkout", "-b", "feature/release"]);
    std::fs::write(repo.join("release.txt"), "release-only\n").unwrap();
    run_git(&["add", "."]);
    run_git(&["commit", "-m", "release"]);
    run_git(&["checkout", "main"]);

    let workspace: Workspace = serde_json::from_value(
        dispatch(
            state,
            "workspace.add",
            Some(json!({ "path": repo.to_string_lossy() })),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    (workspace, repo)
}

#[tokio::test]
async fn todo_session_can_opt_into_local_checkout_without_worktree_or_cleanup_risk() {
    let state = fixture().await;
    let (group, _) = team(&state, "personal", Vec::new()).await;
    let (workspace, repo) = init_test_git_workspace(&state, "repo-local").await;
    let mut todo = Todo::new("Local Todo");
    todo.workspace_ids = vec![workspace.id.clone()];
    todo.group_id = Some(group.id.clone());
    todo.assignee_agent_id = Some(group.lead_agent_id.clone());
    state.store.save_todo(&todo).await.unwrap();

    let session = launch(
        &state,
        json!({
            "todoId": todo.id,
            "agentId": group.lead_agent_id,
            "groupId": group.id,
            "workspaceId": workspace.id,
            "checkoutMode": "local",
            "initialPrompt": "edit directly",
        }),
    )
    .await
    .unwrap();

    assert_eq!(
        session.worktree_path.as_deref(),
        Some(workspace.path.as_str())
    );
    assert!(session.branch.is_none());
    assert!(session.base_branch.is_none());

    // Local checkout must never treat the main workspace as an agenta worktree.
    assert!(!cleanup_session_worktree(&state, &session).await.unwrap());
    assert!(repo.exists());

    let diff: SessionDiff = serde_json::from_value(
        dispatch(&state, "session.diff", Some(json!({ "sessionId": session.id })))
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(diff.branch.as_deref(), Some("main"));

    cleanup(state).await;
}

#[tokio::test]
async fn todo_session_can_branch_worktree_from_custom_base_branch_and_list_workspace_branches() {
    let state = fixture().await;
    let (group, _) = team(&state, "personal", Vec::new()).await;
    let (workspace, _repo) = init_test_git_workspace(&state, "repo-custom-base").await;

    let branches: WorkspaceBranchesResult = serde_json::from_value(
        dispatch(
            &state,
            "workspace.branches",
            Some(json!({ "workspaceId": workspace.id })),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    assert_eq!(branches.default_branch.as_deref(), Some("main"));
    assert_eq!(branches.current.as_deref(), Some("main"));
    assert!(branches.branches.contains(&"feature/release".to_string()));

    let mut todo = Todo::new("Custom base Todo");
    todo.workspace_ids = vec![workspace.id.clone()];
    todo.group_id = Some(group.id.clone());
    todo.assignee_agent_id = Some(group.lead_agent_id.clone());
    state.store.save_todo(&todo).await.unwrap();

    let session = launch(
        &state,
        json!({
            "todoId": todo.id,
            "agentId": group.lead_agent_id,
            "groupId": group.id,
            "workspaceId": workspace.id,
            "checkoutMode": "worktree",
            "baseBranch": "feature/release",
            "initialPrompt": "work on release base",
        }),
    )
    .await
    .unwrap();

    let wt_path = PathBuf::from(session.worktree_path.as_deref().unwrap());
    assert!(wt_path.join("release.txt").exists());
    assert!(session.branch.as_deref().unwrap().starts_with("agenta/"));
    assert_eq!(session.base_branch.as_deref(), Some("feature/release"));

    cleanup(state).await;
}

#[tokio::test]
async fn standalone_session_can_opt_into_worktree_checkout() {
    let state = fixture().await;
    let (group, _) = team(&state, "personal", Vec::new()).await;
    let (workspace, _repo) = init_test_git_workspace(&state, "repo-standalone-wt").await;

    let session = launch(
        &state,
        json!({
            "agentId": group.lead_agent_id,
            "groupId": group.id,
            "workspaceId": workspace.id,
            "checkoutMode": "worktree",
            "baseBranch": "feature/release",
            "initialPrompt": "isolated standalone chat",
        }),
    )
    .await
    .unwrap();

    let wt_path = PathBuf::from(session.worktree_path.as_deref().unwrap());
    assert_ne!(wt_path, PathBuf::from(&workspace.path));
    assert!(wt_path.join("release.txt").exists());
    assert!(session.branch.as_deref().unwrap().starts_with("agenta/"));
    assert_eq!(session.base_branch.as_deref(), Some("feature/release"));

    cleanup(state).await;
}

#[tokio::test]
async fn todo_checkout_mode_local_and_custom_base_apply_on_session_launch_and_allow_overrides() {
    let state = fixture().await;
    let (group, _) = team(&state, "personal", Vec::new()).await;
    let (workspace, repo) = init_test_git_workspace(&state, "repo-todo-checkout").await;

    let local_todo: Todo = serde_json::from_value(
        dispatch(
            &state,
            "todo.create",
            Some(json!({
                "title": "Direct local Todo",
                "groupId": group.id,
                "assigneeAgentId": group.lead_agent_id,
                "workspaceIds": [workspace.id],
                "checkoutMode": "local",
            })),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    assert_eq!(local_todo.checkout_mode, Some(SessionCheckoutMode::Local));
    assert!(local_todo.base_branch.is_none());

    let local_session = launch(&state, json!({ "todoId": local_todo.id }))
        .await
        .unwrap();
    assert_eq!(
        local_session.worktree_path.as_deref(),
        Some(workspace.path.as_str())
    );
    assert!(local_session.branch.is_none());
    assert!(local_session.base_branch.is_none());
    assert!(!cleanup_session_worktree(&state, &local_session).await.unwrap());
    assert!(repo.exists());

    // A per-session override can still launch an isolated worktree on a local Todo.
    let override_session = launch(
        &state,
        json!({
            "todoId": local_todo.id,
            "checkoutMode": "worktree",
            "baseBranch": "feature/release",
        }),
    )
    .await
    .unwrap();
    let override_wt = PathBuf::from(override_session.worktree_path.as_deref().unwrap());
    assert_ne!(override_wt, repo);
    assert!(override_wt.join("release.txt").exists());
    assert!(override_session
        .branch
        .as_deref()
        .unwrap()
        .starts_with("agenta/"));
    assert_eq!(
        override_session.base_branch.as_deref(),
        Some("feature/release")
    );

    let custom_base_todo: Todo = serde_json::from_value(
        dispatch(
            &state,
            "todo.create",
            Some(json!({
                "title": "Release base Todo",
                "groupId": group.id,
                "assigneeAgentId": group.lead_agent_id,
                "workspaceIds": [workspace.id],
                "checkoutMode": "worktree",
                "baseBranch": "feature/release",
            })),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    assert_eq!(
        custom_base_todo.checkout_mode,
        Some(SessionCheckoutMode::Worktree)
    );
    assert_eq!(
        custom_base_todo.base_branch.as_deref(),
        Some("feature/release")
    );

    let inherited_session = launch(&state, json!({ "todoId": custom_base_todo.id }))
        .await
        .unwrap();
    let inherited_wt = PathBuf::from(inherited_session.worktree_path.as_deref().unwrap());
    assert!(inherited_wt.join("release.txt").exists());
    assert_eq!(
        inherited_session.base_branch.as_deref(),
        Some("feature/release")
    );

    let main_override_session = launch(
        &state,
        json!({
            "todoId": custom_base_todo.id,
            "baseBranch": "main",
        }),
    )
    .await
    .unwrap();
    let main_wt = PathBuf::from(main_override_session.worktree_path.as_deref().unwrap());
    assert!(!main_wt.join("release.txt").exists());
    assert_eq!(main_override_session.base_branch.as_deref(), Some("main"));

    cleanup(state).await;
}

#[tokio::test]
async fn todo_checkout_mode_precedence_project_and_global_settings_and_updates() {
    let state = fixture().await;
    let (group, _) = team(&state, "personal", Vec::new()).await;
    let (workspace, _repo) = init_test_git_workspace(&state, "repo-precedence").await;
    let (other_workspace, _other_repo) = init_test_git_workspace(&state, "repo-other").await;

    let updated_settings: AppSettings = serde_json::from_value(
        dispatch(
            &state,
            "settings.update",
            Some(json!({ "defaultTodoCheckoutMode": "local" })),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    assert_eq!(
        updated_settings.default_todo_checkout_mode,
        Some(SessionCheckoutMode::Local)
    );

    let global_inherited_todo: Todo = serde_json::from_value(
        dispatch(
            &state,
            "todo.create",
            Some(json!({
                "title": "Global default local Todo",
                "groupId": group.id,
                "assigneeAgentId": group.lead_agent_id,
                "workspaceIds": [workspace.id],
            })),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    let global_session = launch(&state, json!({ "todoId": global_inherited_todo.id }))
        .await
        .unwrap();
    assert_eq!(
        global_session.worktree_path.as_deref(),
        Some(workspace.path.as_str())
    );
    assert!(global_session.branch.is_none());

    let project: Project = serde_json::from_value(
        dispatch(
            &state,
            "project.create",
            Some(json!({
                "name": "Isolated Repo Project",
                "workspaceId": workspace.id,
                "defaultGroupId": group.id,
                "defaultCheckoutMode": "worktree",
            })),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    assert_eq!(
        project.default_checkout_mode,
        Some(SessionCheckoutMode::Worktree)
    );

    let project_todo: Todo = serde_json::from_value(
        dispatch(
            &state,
            "todo.create",
            Some(json!({
                "title": "Project override Todo",
                "projectId": project.id,
                "workspaceIds": [workspace.id],
            })),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    let project_wt_session = launch(&state, json!({ "todoId": project_todo.id }))
        .await
        .unwrap();
    assert!(project_wt_session
        .branch
        .as_deref()
        .unwrap()
        .starts_with("agenta/"));

    let updated_project: Project = serde_json::from_value(
        dispatch(
            &state,
            "project.update",
            Some(json!({ "id": project.id, "defaultCheckoutMode": "local" })),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    assert_eq!(
        updated_project.default_checkout_mode,
        Some(SessionCheckoutMode::Local)
    );
    let project_local_session = launch(&state, json!({ "todoId": project_todo.id }))
        .await
        .unwrap();
    assert_eq!(
        project_local_session.worktree_path.as_deref(),
        Some(workspace.path.as_str())
    );
    assert!(project_local_session.branch.is_none());

    // Verify todo.update transitions, baseBranch cleanup, and flag-like branch rejection.
    let edited_wt: Todo = serde_json::from_value(
        dispatch(
            &state,
            "todo.update",
            Some(json!({
                "id": project_todo.id,
                "checkoutMode": "worktree",
                "baseBranch": "feature/release",
            })),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    assert_eq!(edited_wt.checkout_mode, Some(SessionCheckoutMode::Worktree));
    assert_eq!(edited_wt.base_branch.as_deref(), Some("feature/release"));

    let cleared_base: Todo = serde_json::from_value(
        dispatch(
            &state,
            "todo.update",
            Some(json!({
                "id": project_todo.id,
                "clearBaseBranch": true,
            })),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    assert!(cleared_base.base_branch.is_none());

    dispatch(
        &state,
        "todo.update",
        Some(json!({
            "id": project_todo.id,
            "baseBranch": "feature/release",
        })),
    )
    .await
    .unwrap();
    let switched_ws: Todo = serde_json::from_value(
        dispatch(
            &state,
            "todo.update",
            Some(json!({
                "id": project_todo.id,
                "workspaceIds": [other_workspace.id],
            })),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    assert!(switched_ws.base_branch.is_none());

    let switched_local: Todo = serde_json::from_value(
        dispatch(
            &state,
            "todo.update",
            Some(json!({
                "id": project_todo.id,
                "checkoutMode": "worktree",
                "baseBranch": "feature/release",
            })),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    assert_eq!(switched_local.base_branch.as_deref(), Some("feature/release"));

    let switched_temp: Todo = serde_json::from_value(
        dispatch(
            &state,
            "todo.update",
            Some(json!({
                "id": project_todo.id,
                "workspaceIds": [],
                "temporaryWorkspace": true,
            })),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    assert!(switched_temp.temporary_workspace);
    assert!(switched_temp.checkout_mode.is_none());
    assert!(switched_temp.base_branch.is_none());

    let create_bad_branch = dispatch(
        &state,
        "todo.create",
        Some(json!({
            "title": "Bad base branch",
            "workspaceIds": [workspace.id],
            "checkoutMode": "worktree",
            "baseBranch": "--orphan",
        })),
    )
    .await
    .unwrap_err();
    assert!(
        create_bad_branch.message.contains("无效的基线分支"),
        "{}",
        create_bad_branch.message
    );

    let update_bad_branch = dispatch(
        &state,
        "todo.update",
        Some(json!({
            "id": global_inherited_todo.id,
            "checkoutMode": "worktree",
            "baseBranch": "--orphan",
        })),
    )
    .await
    .unwrap_err();
    assert!(
        update_bad_branch.message.contains("无效的基线分支"),
        "{}",
        update_bad_branch.message
    );

    // Promoting a local standalone repo session carries forward Local checkout mode.
    let standalone_local = launch(
        &state,
        json!({
            "agentId": group.lead_agent_id,
            "groupId": group.id,
            "workspaceId": workspace.id,
            "checkoutMode": "local",
            "initialPrompt": "standalone local chat",
        }),
    )
    .await
    .unwrap();
    let promoted: Todo = serde_json::from_value(
        dispatch(
            &state,
            "session.promote",
            Some(json!({ "sessionId": standalone_local.id })),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    assert_eq!(promoted.checkout_mode, Some(SessionCheckoutMode::Local));
    assert!(promoted.base_branch.is_none());

    cleanup(state).await;
}

#[tokio::test]
async fn session_send_broadcasts_starting_immediately_and_rolls_back_on_error() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let (group, _) = team(&state, "lead", Vec::new()).await;
    let mut updates = state.broadcast_tx.subscribe();
    let session = launch(
        &state,
        json!({"agentId": group.lead_agent_id, "groupId": group.id, "initialPrompt": "first"}),
    )
    .await
    .unwrap();
    wait_for_input(&mut updates, &session.id).await;

    while updates.try_recv().is_ok() {}
    dispatch(
        &state,
        "session.send",
        Some(json!({"sessionId": session.id, "text": "second"})),
    )
    .await
    .unwrap();
    let mut saw_starting = false;
    while let Ok(event) = updates.try_recv() {
        if let ServerEvent::SessionUpserted { session: upserted } = event {
            if upserted.id == session.id && upserted.status == SessionStatus::Starting {
                saw_starting = true;
            }
        }
    }
    assert!(saw_starting, "session.send should immediately broadcast Starting");
    wait_for_input(&mut updates, &session.id).await;

    // Force ensure_runtime_started to fail after admission and verify rollback broadcast.
    state.runtime_manager.stop(&session.id).await.unwrap();
    let mut idle_session = state.store.get_session(&session.id).await.unwrap().unwrap();
    idle_session.status = SessionStatus::WaitingInput;
    state.store.save_session(&idle_session).await.unwrap();
    // Simulate a corrupt legacy reference. Normal removal requires a successor.
    sqlx::query("DELETE FROM entities WHERE kind='agent' AND id=?")
        .bind(&group.lead_agent_id)
        .execute(state.store.pool())
        .await
        .unwrap();

    while updates.try_recv().is_ok() {}
    let err = dispatch(
        &state,
        "session.send",
        Some(json!({"sessionId": session.id, "text": "will fail"})),
    )
    .await
    .unwrap_err();
    assert_eq!(err.code, -32004);

    let mut upserts = Vec::new();
    while let Ok(event) = updates.try_recv() {
        if let ServerEvent::SessionUpserted { session: upserted } = event {
            if upserted.id == session.id {
                upserts.push(upserted);
            }
        }
    }
    assert_eq!(upserts.len(), 2);
    assert_eq!(upserts[0].status, SessionStatus::Starting);
    assert_eq!(upserts[1].status, SessionStatus::WaitingInput);
    assert!(upserts[1].updated_at >= upserts[0].updated_at);
    assert_eq!(
        state
            .store
            .get_session(&session.id)
            .await
            .unwrap()
            .unwrap()
            .status,
        SessionStatus::WaitingInput
    );

    consumer.abort();
    let _ = consumer.await;
    cleanup(state).await;
}

#[tokio::test]
async fn auto_resumable_restart_sessions_skips_waiting_approval_and_prevents_crash_loop() {
    let state = fixture().await;
    let (group, _) = team(&state, "lead", Vec::new()).await;

    let mut dsh_agent = service::default_agent(RuntimeKind::Dsh, "dsh", Effort::Medium, "DSH");
    state.store.save_agent(&dsh_agent).await.unwrap();
    let _ = &mut dsh_agent;

    let mut running_session = launch(
        &state,
        json!({"agentId": group.lead_agent_id, "groupId": group.id}),
    )
    .await
    .unwrap();
    state.runtime_manager.stop(&running_session.id).await.unwrap();
    running_session.agent_id = dsh_agent.id.clone();
    running_session.runtime = RuntimeKind::Dsh;
    running_session.model = "deepseek-reasoner".into();
    running_session.status = SessionStatus::Running;
    running_session.native_session_id = Some("native-run-1".into());
    running_session.turn_id = Some("turn-1".into());
    state.store.save_session(&running_session).await.unwrap();

    let mut approval_session = launch(
        &state,
        json!({"agentId": group.lead_agent_id, "groupId": group.id}),
    )
    .await
    .unwrap();
    state.runtime_manager.stop(&approval_session.id).await.unwrap();
    approval_session.agent_id = dsh_agent.id.clone();
    approval_session.runtime = RuntimeKind::Dsh;
    approval_session.model = "deepseek-reasoner".into();
    approval_session.status = SessionStatus::WaitingApproval;
    approval_session.native_session_id = Some("native-app-1".into());
    state.store.save_session(&approval_session).await.unwrap();

    assert_eq!(service::recover_active_sessions(&state.store).await.unwrap(), 2);
    let candidates = service::auto_resumable_restart_sessions(&state.store)
        .await
        .unwrap();
    assert_eq!(candidates.len(), 1);
    assert_eq!(candidates[0].0.id, running_session.id);

    // Simulate an auto-resume attempt immediately followed by another daemonRestart without progress.
    let mut updated = state
        .store
        .get_session(&running_session.id)
        .await
        .unwrap()
        .unwrap();
    updated.status = SessionStatus::Running;
    state.store.save_session(&updated).await.unwrap();
    let mut resume_msg = SessionEvent::new(&updated.id, 0, SessionEventKind::UserMessage);
    resume_msg.text = Some("auto resume".into());
    resume_msg.data = Some(json!({ "autoResume": true, "reason": "daemonRestart" }));
    state.store.append_event(&mut resume_msg).await.unwrap();

    assert_eq!(service::recover_active_sessions(&state.store).await.unwrap(), 1);
    let after_loop = service::auto_resumable_restart_sessions(&state.store)
        .await
        .unwrap();
    assert!(after_loop.is_empty(), "crash loop guard should prevent immediate second auto-resume");

    cleanup(state).await;
}

#[tokio::test]
async fn failed_restart_attach_records_both_phases_without_sending_a_prompt() {
    let state = fixture().await;
    let (group, _) = team(&state, "lead", Vec::new()).await;
    let mut session = launch(&state, json!({"agentId": group.lead_agent_id}))
        .await
        .unwrap();
    state.runtime_manager.stop(&session.id).await.unwrap();
    // A missing agent fails before starting the real ACP process.
    session.agent_id = "removed-agent".into();
    session.runtime = RuntimeKind::Antigravity;
    session.status = SessionStatus::Running;
    session.native_session_id = Some("native-1".into());
    session.turn_id = None;
    state.store.save_session(&session).await.unwrap();
    assert_eq!(
        service::recover_active_sessions(&state.store)
            .await
            .unwrap(),
        1
    );
    let (candidate, restart_seq) = service::auto_resumable_restart_sessions(&state.store)
        .await
        .unwrap()
        .pop()
        .unwrap();

    let error = restore_restarted_session(&state, &candidate, restart_seq)
        .await
        .unwrap_err();
    let latest = state.store.get_session(&session.id).await.unwrap().unwrap();
    assert_eq!(latest.status, SessionStatus::Interrupted);
    assert_eq!(latest.native_session_id, session.native_session_id);
    let history = state.store.list_events(&session.id, None).await.unwrap();
    assert_eq!(history.len(), 3);
    assert!(history
        .iter()
        .all(|event| event.kind == SessionEventKind::Notice));
    for (event, phase) in history[1..].iter().zip(["restoring", "failed"]) {
        let data = event.data.as_ref().unwrap();
        assert_eq!(data["restartRecovery"]["phase"], phase);
        assert_eq!(data["restartRecovery"]["restartSeq"], restart_seq);
        assert!(event.text.is_some());
    }
    assert_eq!(
        history[2].data.as_ref().unwrap()["restartRecovery"]["error"],
        error.message
    );
    assert_eq!(latest.event_count, history.len() as i64);
    cleanup(state).await;
}

#[tokio::test]
async fn failed_acp_restart_continuation_records_continuing_and_continuation_failed() {
    let state = fixture().await;
    let (group, _) = team(&state, "lead", Vec::new()).await;
    let mut session = launch(&state, json!({"agentId": group.lead_agent_id}))
        .await
        .unwrap();
    state.runtime_manager.stop(&session.id).await.unwrap();
    // A missing agent fails before starting the real ACP process while turn_id authorizes continuation.
    session.agent_id = "removed-agent".into();
    session.runtime = RuntimeKind::Antigravity;
    session.status = SessionStatus::Running;
    session.native_session_id = Some("native-1".into());
    session.turn_id = Some("acp-turn-1".into());
    state.store.save_session(&session).await.unwrap();
    assert_eq!(service::recover_active_sessions(&state.store).await.unwrap(), 1);
    let (candidate, restart_seq) = service::auto_resumable_restart_sessions(&state.store)
        .await
        .unwrap()
        .pop()
        .unwrap();

    let error = restore_restarted_session(&state, &candidate, restart_seq)
        .await
        .unwrap_err();
    let latest = state.store.get_session(&session.id).await.unwrap().unwrap();
    assert_eq!(latest.status, SessionStatus::Interrupted);
    let history = state.store.list_events(&session.id, None).await.unwrap();
    assert_eq!(history.len(), 3);
    for (event, phase) in history[1..].iter().zip(["continuing", "continuationFailed"]) {
        let data = event.data.as_ref().unwrap();
        assert_eq!(data["restartRecovery"]["phase"], phase);
        assert_eq!(data["restartRecovery"]["restartSeq"], restart_seq);
    }
    assert_eq!(
        history[2].data.as_ref().unwrap()["restartRecovery"]["error"],
        error.message
    );
    cleanup(state).await;
}

#[tokio::test]
async fn stopped_acp_restart_turn_is_left_for_the_user() {
    let state = fixture().await;
    let (group, _) = team(&state, "lead", Vec::new()).await;
    let mut session = launch(&state, json!({"agentId": group.lead_agent_id}))
        .await
        .unwrap();
    state.runtime_manager.stop(&session.id).await.unwrap();
    session.agent_id = "removed-agent".into();
    session.runtime = RuntimeKind::Antigravity;
    session.status = SessionStatus::Running;
    session.native_session_id = Some("native-1".into());
    session.turn_id = Some("acp-turn-1".into());
    state.store.save_session(&session).await.unwrap();
    let mut stop = SessionEvent::new(&session.id, 0, SessionEventKind::Notice)
        .data(json!({"turnId": "acp-turn-1", "stopRequested": true}));
    state.store.append_event(&mut stop).await.unwrap();
    assert_eq!(service::recover_active_sessions(&state.store).await.unwrap(), 1);

    let (candidate, restart_seq) = service::auto_resumable_restart_sessions(&state.store)
        .await
        .unwrap()
        .pop()
        .unwrap();
    assert!(!service::restart_can_auto_continue(&state.store, &candidate, restart_seq).await.unwrap());
    restore_restarted_session(&state, &candidate, restart_seq)
        .await
        .unwrap();
    let history = state.store.list_events(&session.id, Some(restart_seq)).await.unwrap();
    assert!(history.is_empty(), "guard-rejected ACP turn should not attach or add recovery phases");
    assert!(!state.runtime_manager.is_running(&session.id).await);
    cleanup(state).await;
}

#[tokio::test]
async fn expired_send_preparation_cannot_deliver_a_prompt_and_allows_retry() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let (group, _) = team(&state, "lead", Vec::new()).await;
    let mut updates = state.broadcast_tx.subscribe();
    let session = launch(&state, json!({"agentId": group.lead_agent_id}))
        .await
        .unwrap();
    wait_for_input(&mut updates, &session.id).await;

    let admitted = {
        let _updates = state.session_updates.lock().await;
        Box::pin(admit_send_locked(
            &state,
            SendMessageParams {
                session_id: session.id.clone(),
                text: "expired prompt".into(),
                attachments: None,
            },
            None,
        ))
        .await
        .unwrap()
    };
    let error = Box::pin(deliver_admitted_send_unlocked(
        &state,
        admitted,
        tokio::time::Instant::now(),
    ))
    .await
    .unwrap_err();
    assert_eq!(error.message, "准备发送超时，消息尚未发送");
    assert_eq!(
        state
            .store
            .get_session(&session.id)
            .await
            .unwrap()
            .unwrap()
            .status,
        SessionStatus::WaitingInput
    );

    dispatch(
        &state,
        "session.send",
        Some(json!({"sessionId": session.id, "text": "retry prompt"})),
    )
    .await
    .unwrap();
    wait_for_input(&mut updates, &session.id).await;
    let prompts = state
        .store
        .list_events(&session.id, None)
        .await
        .unwrap()
        .into_iter()
        .filter(|event| event.kind == SessionEventKind::UserMessage)
        .filter_map(|event| event.text)
        .collect::<Vec<_>>();
    assert_eq!(prompts, ["retry prompt"]);
    consumer.abort();
    let _ = consumer.await;
    cleanup(state).await;
}

#[tokio::test]
async fn session_resume_rpc_continues_interrupted_session_with_auto_resume_metadata() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let (group, _) = team(&state, "lead", Vec::new()).await;
    let mut todo = Todo::new("Resume after restart");
    todo.group_id = Some(group.id.clone());
    todo.status = TodoStatus::InProgress;
    state.store.save_todo(&todo).await.unwrap();

    let mut updates = state.broadcast_tx.subscribe();
    let mut session = launch(
        &state,
        json!({"todoId": todo.id, "initialPrompt": "initial task"}),
    )
    .await
    .unwrap();
    wait_for_input(&mut updates, &session.id).await;

    state.runtime_manager.stop(&session.id).await.unwrap();
    session.status = SessionStatus::Running;
    session.native_session_id = Some("native-fake-id".into());
    state.store.save_session(&session).await.unwrap();

    assert_eq!(service::recover_active_sessions(&state.store).await.unwrap(), 1);
    let interrupted_todo = state.store.get_todo(&todo.id).await.unwrap().unwrap();
    assert_eq!(interrupted_todo.status, TodoStatus::NeedsMe);
    assert_eq!(
        interrupted_todo.needs_me_reason.as_deref(),
        Some(service::RESTART_NEEDS_ME_REASON)
    );

    let res = dispatch(
        &state,
        "session.resume",
        Some(json!({"sessionId": session.id})),
    )
    .await
    .unwrap();
    assert_eq!(res["ok"], json!(true));
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        let mut saw_completed = false;
        while let Ok(event) = updates.recv().await {
            match event {
                ServerEvent::SessionEvent { event }
                    if event.session_id == session.id
                        && event.kind == SessionEventKind::TurnCompleted =>
                {
                    saw_completed = true;
                }
                ServerEvent::SessionUpserted { session: updated }
                    if saw_completed
                        && updated.id == session.id
                        && updated.status == SessionStatus::WaitingInput =>
                {
                    break;
                }
                _ => {}
            }
        }
    })
    .await
    .unwrap();

    let history = state.store.list_events(&session.id, None).await.unwrap();
    let auto_msg = history
        .iter()
        .rev()
        .find(|e| e.kind == SessionEventKind::UserMessage)
        .expect("resumed user message");
    let data = auto_msg.data.as_ref().unwrap();
    assert_eq!(data["autoResume"], json!(true));
    assert_eq!(data["reason"], json!("manualResume"));

    let resumed_todo = state.store.get_todo(&todo.id).await.unwrap().unwrap();
    assert_eq!(resumed_todo.status, TodoStatus::InProgress);
    assert_eq!(resumed_todo.needs_me_reason, None);

    consumer.abort();
    let _ = consumer.await;
    cleanup(state).await;
}

#[tokio::test]
async fn interrupt_aborts_starting_session_immediately() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let (group, _) = team(&state, "lead", Vec::new()).await;
    let mut todo = Todo::new("Cancel startup quickly");
    todo.group_id = Some(group.id.clone());
    state.store.save_todo(&todo).await.unwrap();

    let mut updates = state.broadcast_tx.subscribe();
    let mut session = launch(
        &state,
        json!({"todoId": todo.id, "initialPrompt": "initial task"}),
    )
    .await
    .unwrap();
    wait_for_input(&mut updates, &session.id).await;

    session.status = SessionStatus::Starting;
    state.store.save_session(&session).await.unwrap();

    let res = dispatch(
        &state,
        "session.interrupt",
        Some(json!({"sessionId": session.id})),
    )
    .await
    .unwrap();
    assert_eq!(res["ok"], json!(true));

    let updated = state.store.get_session(&session.id).await.unwrap().unwrap();
    assert_eq!(updated.status, SessionStatus::Interrupted);
    assert_eq!(updated.turn_id, None);
    assert!(updated.pending_approval.is_none());
    assert!(!state.runtime_manager.is_running(&session.id).await);

    let history = state.store.list_events(&session.id, None).await.unwrap();
    let cancel_notice = history
        .iter()
        .rev()
        .find(|e| e.kind == SessionEventKind::Notice)
        .expect("cancel notice");
    assert_eq!(cancel_notice.text.as_deref(), Some("已取消启动当前回合。"));

    consumer.abort();
    let _ = consumer.await;
    cleanup(state).await;
}

#[tokio::test]
async fn concurrent_unlocked_session_send_admits_once_and_rejects_second() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let (group, _) = team(&state, "lead", Vec::new()).await;
    let mut todo = Todo::new("Concurrent unlocked send");
    todo.group_id = Some(group.id.clone());
    state.store.save_todo(&todo).await.unwrap();

    let mut updates = state.broadcast_tx.subscribe();
    let session = launch(
        &state,
        json!({"todoId": todo.id, "initialPrompt": "initial task"}),
    )
    .await
    .unwrap();
    wait_for_input(&mut updates, &session.id).await;

    let (first, second) = tokio::join!(
        dispatch(
            &state,
            "session.send",
            Some(json!({"sessionId": session.id, "text": "first follow-up"}))
        ),
        dispatch(
            &state,
            "session.send",
            Some(json!({"sessionId": session.id, "text": "second follow-up"}))
        ),
    );
    assert_ne!(first.is_ok(), second.is_ok(), "first={first:?} second={second:?}");
    let rejected = first.err().or_else(|| second.err()).unwrap();
    assert!(
        rejected.message.contains("当前回合还未结束"),
        "{}",
        rejected.message
    );

    wait_for_input(&mut updates, &session.id).await;
    consumer.abort();
    let _ = consumer.await;
    cleanup(state).await;
}

#[tokio::test]
async fn streaming_deltas_auto_resume_and_sidebar_renames_keep_last_turn_at_stable() {
    let state = fixture().await;
    let (group, _) = team(&state, "stable-order", Vec::new()).await;
    let created = launch(
        &state,
        json!({
            "agentId": group.lead_agent_id,
            "temporaryWorkspace": true,
        }),
    )
    .await
    .unwrap();
    let initial_turn_at = created.last_turn_at.expect("new session initializes last_turn_at");
    assert_eq!(initial_turn_at, created.created_at);

    let t_delta = initial_turn_at + chrono::Duration::seconds(5);
    let mut delta = SessionEvent::new(&created.id, 0, SessionEventKind::AssistantDelta);
    delta.created_at = t_delta;
    delta.text = Some("streaming chunk".into());
    crate::events::record_locked(&state, &mut delta, true)
        .await
        .unwrap();

    let mut status = SessionEvent::new(&created.id, 0, SessionEventKind::Status);
    status.created_at = t_delta + chrono::Duration::seconds(1);
    status.status = Some("running".into());
    crate::events::record_locked(&state, &mut status, true)
        .await
        .unwrap();

    let mut completed = SessionEvent::new(&created.id, 0, SessionEventKind::TurnCompleted);
    completed.created_at = t_delta + chrono::Duration::seconds(2);
    completed.status = Some("end_turn".into());
    crate::events::record_locked(&state, &mut completed, true)
        .await
        .unwrap();

    let after_stream = state.store.get_session(&created.id).await.unwrap().unwrap();
    assert_eq!(after_stream.last_turn_at, Some(initial_turn_at));
    assert!(after_stream.updated_at >= initial_turn_at);
    assert_eq!(
        after_stream.last_event_at,
        Some(t_delta + chrono::Duration::seconds(2))
    );

    let t_user = initial_turn_at + chrono::Duration::seconds(20);
    let mut user_msg = SessionEvent::new(&created.id, 0, SessionEventKind::UserMessage);
    user_msg.created_at = t_user;
    user_msg.text = Some("follow-up prompt".into());
    crate::events::record_locked(&state, &mut user_msg, true)
        .await
        .unwrap();
    let after_user = state.store.get_session(&created.id).await.unwrap().unwrap();
    assert_eq!(after_user.last_turn_at, Some(t_user));

    let t_auto = initial_turn_at + chrono::Duration::seconds(30);
    let mut auto_resume = SessionEvent::new(&created.id, 0, SessionEventKind::UserMessage);
    auto_resume.created_at = t_auto;
    auto_resume.data = Some(json!({ "autoResume": true, "reason": "daemonRestart" }));
    auto_resume.text = Some("auto resume".into());
    crate::events::record_locked(&state, &mut auto_resume, true)
        .await
        .unwrap();
    let after_auto = state.store.get_session(&created.id).await.unwrap().unwrap();
    assert_eq!(after_auto.last_turn_at, Some(t_user));

    let renamed: Session = dispatch(
        &state,
        "session.updateSidebar",
        Some(json!({
            "sessionId": created.id,
            "action": { "type": "rename", "title": "Stable order chat" },
        })),
    )
    .await
    .and_then(|value| serde_json::from_value(value).map_err(internal))
    .unwrap();
    assert_eq!(renamed.last_turn_at, Some(t_user));
    assert!(renamed.updated_at >= after_auto.updated_at);

    // Legacy session without lastTurnAt backfills once from its latest real user message.
    sqlx::query("UPDATE entities SET data = json_remove(data, '$.lastTurnAt') WHERE kind = 'session' AND id = ?1")
        .bind(&created.id)
        .execute(state.store.pool())
        .await
        .unwrap();
    let mut legacy_delta = SessionEvent::new(&created.id, 0, SessionEventKind::AssistantDelta);
    legacy_delta.created_at = t_auto + chrono::Duration::seconds(5);
    legacy_delta.text = Some("after backfill".into());
    crate::events::record_locked(&state, &mut legacy_delta, true)
        .await
        .unwrap();
    let backfilled = state.store.get_session(&created.id).await.unwrap().unwrap();
    assert_eq!(backfilled.last_turn_at, Some(t_user));

    let mut legacy_delta_2 = SessionEvent::new(&created.id, 0, SessionEventKind::AssistantDelta);
    legacy_delta_2.created_at = t_auto + chrono::Duration::seconds(10);
    legacy_delta_2.text = Some("second delta".into());
    crate::events::record_locked(&state, &mut legacy_delta_2, true)
        .await
        .unwrap();
    let after_second_delta = state.store.get_session(&created.id).await.unwrap().unwrap();
    assert_eq!(after_second_delta.last_turn_at, Some(t_user));

    cleanup(state).await;
}

#[test]
fn native_defaults_apply_to_todo_auto_start_without_overriding_drafts_or_crossing_runtimes() {
    let mut agent = service::default_agent(RuntimeKind::Codex, "test", Effort::Medium, "test");
    for mode in ["read-only", "ask-for-approval", "auto-accept-edits", "approve-for-me", "full-access"] {
        agent.default_permission_mode = Some(mode.into());
        let mut params: CreateSessionParams = serde_json::from_value(json!({"todoId":"todo"})).unwrap();
        assert!(apply_creation_permission_defaults(&agent, &mut params, false, false).unwrap().is_none());
        assert_eq!(json!(params.codex_options.unwrap().permission_preset), json!(mode));
    }
    let mut draft: CreateSessionParams = serde_json::from_value(json!({
        "codexOptions":{"permissionPreset":"read-only"}
    })).unwrap();
    apply_creation_permission_defaults(&agent, &mut draft, false, false).unwrap();
    assert_eq!(json!(draft.codex_options.unwrap().permission_preset), json!("read-only"));

    agent.runtime = RuntimeKind::Antigravity;
    agent.default_permission_mode = Some("native-full-access".into());
    for (shared, changed) in [(true, false), (false, true), (false, false)] {
        let mut params: CreateSessionParams = serde_json::from_value(json!({})).unwrap();
        let selected = apply_creation_permission_defaults(&agent, &mut params, shared, changed).unwrap();
        if shared || changed {
            assert!(selected.is_none() && params.acp_options.is_none());
        } else {
            assert_eq!(selected.as_deref(), Some("native-full-access"));
            assert_eq!(json!(params.acp_options), json!([{"configId":"mode","value":"native-full-access"}]));
        }
    }
    let mut draft: CreateSessionParams = serde_json::from_value(json!({
        "acpOptions":[{"configId":"mode","value":"plan"}]
    })).unwrap();
    assert!(apply_creation_permission_defaults(&agent, &mut draft, false, false).unwrap().is_none());
    assert_eq!(json!(draft.acp_options), json!([{"configId":"mode","value":"plan"}]));
}
