use super::*;

async fn call(state: &AppState, method: &str, params: Value) -> Value {
    dispatch(state, method, Some(params)).await.unwrap()
}

async fn historical_session(state: &AppState, group: &Group) -> Session {
    let mut session = launch(
        state,
        json!({"agentId":group.lead_agent_id,"groupId":group.id,"temporaryWorkspace":true}),
    )
    .await
    .unwrap();
    assert!(session.agent_name_snapshot.is_some());
    assert_eq!(session.group_name_snapshot.as_ref(), Some(&group.name));
    state
        .runtime_manager
        .stop_for_history(&session.id)
        .await
        .unwrap();
    session.turn_id = None;
    session.pending_approval = None;
    session.status = SessionStatus::Interrupted;
    session.group_name_snapshot = None;
    session.agent_name_snapshot = None;
    session.agent_color_snapshot = None;
    state.store.save_session(&session).await.unwrap();
    session
}

#[tokio::test]
async fn lifecycle_orphan_group_preview_rechecks_running_and_archives_in_place() {
    let state = fixture().await;
    let (group, _) = team(&state, "Group", vec![]).await;
    let mut session = historical_session(&state, &group).await;
    for status in [SessionStatus::WaitingInput, SessionStatus::Interrupted] {
        let mut other = session.clone();
        other.id = new_id();
        other.status = status;
        state.store.save_session(&other).await.unwrap();
    }
    let project = agenta_core::projects::create(
        &state.store,
        serde_json::from_value(json!({"name":"work","defaultGroupId":group.id})).unwrap(),
    )
    .await
    .unwrap();
    let params = json!({"groupId":group.id});
    let preview = call(&state, "group.inspectRemoval", params.clone()).await;
    assert_eq!(preview["idleSessions"].as_array().unwrap().len(), 3);
    assert_eq!(preview["linkedProjects"][0]["id"], project.id);
    assert!(dispatch(&state, "group.delete", Some(params))
        .await
        .is_err());
    let confirmed = json!({"groupId":group.id,"archiveIdleSessions":true});
    for status in [
        SessionStatus::Running,
        SessionStatus::Starting,
        SessionStatus::WaitingApproval,
    ] {
        session.status = status;
        state.store.save_session(&session).await.unwrap();
        let preview = call(&state, "group.inspectRemoval", confirmed.clone()).await;
        assert_eq!(preview["runningSessions"][0]["id"], session.id);
        assert!(dispatch(&state, "group.delete", Some(confirmed.clone()))
            .await
            .is_err());
    }
    session.status = SessionStatus::Completed;
    session.turn_id = Some("still-running".into());
    state.store.save_session(&session).await.unwrap();
    assert!(dispatch(&state, "group.delete", Some(confirmed.clone()))
        .await
        .is_err());
    session.turn_id = None;
    state.store.save_session(&session).await.unwrap();
    call(&state, "group.delete", confirmed).await;
    assert!(state
        .store
        .get_project(&project.id)
        .await
        .unwrap()
        .unwrap()
        .default_group_id
        .is_none());
    let saved = state.store.list_sessions().await.unwrap();
    assert_eq!(saved.len(), 3);
    for s in saved {
        assert_eq!(s.status, SessionStatus::Archived);
        assert!(s.group_id.is_none() && s.membership_id.is_none());
        assert_eq!(s.group_name_snapshot.as_ref(), Some(&group.name));
    }
    cleanup(state).await;
}

#[tokio::test]
async fn lifecycle_delete_agent_preserves_transcript_directory_and_allows_handoff() {
    let state = fixture().await;
    let (group, _) = team(&state, "Owner", vec![]).await;
    let (other, _) = team(&state, "Replacement", vec![]).await;
    let mut session = historical_session(&state, &group).await;
    session.native_session_id = Some("prior".into());
    session.runtime = RuntimeKind::Antigravity;
    state.store.save_session(&session).await.unwrap();
    let dir = state.home.join(format!(
        "runtimes/antigravity-sessions/{}/antigravity-cli/brain/prior",
        session.id
    ));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("report.md"), "prior evidence").unwrap();
    std::fs::write(
        dir.join("report.md.metadata.json"),
        r#"{"userFacing":true}"#,
    )
    .unwrap();
    let mut event = SessionEvent::new(&session.id, 0, SessionEventKind::AssistantMessage)
        .text("historical evidence");
    state.store.append_event(&mut event).await.unwrap();
    let path = std::path::Path::new(session.worktree_path.as_ref().unwrap()).join("REPORT.md");
    std::fs::write(&path, "evidence").unwrap();
    let mut params = json!({"agentId":group.lead_agent_id,"archiveIdleSessions":true});
    let preview = call(&state, "agent.inspectRemoval", params.clone()).await;
    assert_eq!(preview["leadingGroups"][0]["id"], group.id);
    assert!(dispatch(&state, "agent.delete", Some(params.clone()))
        .await
        .is_err());
    params["replacementLeadByGroup"] = json!({(group.id.clone()):other.lead_agent_id});
    call(&state, "agent.delete", params).await;
    let saved = state.store.get_session(&session.id).await.unwrap().unwrap();
    assert_eq!(saved.status, SessionStatus::Archived);
    assert_eq!(saved.agent_name_snapshot.as_deref(), Some("Owner"));
    assert!(saved.agent_color_snapshot.is_some() && saved.membership_id.is_none());
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "evidence");
    assert_eq!(
        state
            .store
            .get_session_event(&session.id, event.seq)
            .await
            .unwrap()
            .unwrap()
            .text,
        event.text
    );
    let changed = call(
        &state,
        "session.configureTarget",
        json!({"sessionId":session.id,"agentId":other.lead_agent_id}),
    )
    .await;
    assert_eq!(changed["agentId"], other.lead_agent_id);
    assert_eq!(changed["agentNameSnapshot"], "Replacement");
    assert_eq!(changed["status"], "waiting_input");
    assert!(changed["nativeSessionId"].is_null());
    let files = call(&state, "session.artifacts", json!({"sessionId":session.id})).await;
    assert!(files
        .as_array()
        .unwrap()
        .iter()
        .any(|f| f["path"] == "report.md"));
    let preview = call(
        &state,
        "session.artifactPreview",
        json!({"sessionId":session.id,"source":"antigravity","path":"report.md"}),
    )
    .await;
    assert!(preview.to_string().contains("prior evidence"));
    let mut current = state.store.get_session(&session.id).await.unwrap().unwrap();
    current.runtime = RuntimeKind::Antigravity;
    current.native_session_id = Some("later".into());
    state.store.save_session(&current).await.unwrap();
    let later = dir.parent().unwrap().join("later");
    std::fs::create_dir_all(&later).unwrap();
    std::fs::write(later.join("report.md"), "later evidence").unwrap();
    std::fs::write(
        later.join("report.md.metadata.json"),
        r#"{"userFacing":true}"#,
    )
    .unwrap();
    let files = call(&state, "session.artifacts", json!({"sessionId":session.id})).await;
    for (file, evidence) in [
        ("report.md", "prior evidence"),
        ("@origin-1/report.md", "later evidence"),
    ] {
        assert!(files.as_array().unwrap().iter().any(|f| f["path"] == file));
        let preview = call(
            &state,
            "session.artifactPreview",
            json!({"sessionId":session.id,"source":"antigravity","path":file}),
        )
        .await;
        assert!(preview.to_string().contains(evidence));
    }
    std::fs::remove_dir_all(&dir).unwrap();
    assert!(dispatch(
        &state,
        "session.artifactPreview",
        Some(json!({"sessionId":session.id,"source":"antigravity","path":"report.md"}))
    )
    .await
    .is_err());
    cleanup(state).await;
}

#[tokio::test]
async fn lifecycle_archive_hides_from_launch_and_clears_defaults_without_forgetting() {
    let state = fixture().await;
    let (group, _) = team(&state, "Owner", vec![]).await;
    let mut settings = state.store.settings("test").await.unwrap();
    settings.default_agent_id = Some(group.lead_agent_id.clone());
    settings.router_agent_id = Some(group.lead_agent_id.clone());
    settings.default_group_id = Some(group.id.clone());
    state.store.save_settings(&settings).await.unwrap();
    let archive = json!({"agentId":group.lead_agent_id,"archived":true});
    assert!(dispatch(&state, "agent.setArchived", Some(archive.clone()))
        .await
        .is_err());
    call(
        &state,
        "group.setArchived",
        json!({"groupId":group.id,"archived":true}),
    )
    .await;
    assert!(launch(
        &state,
        json!({"groupId":group.id,"agentId":group.lead_agent_id,"temporaryWorkspace":true})
    )
    .await
    .is_err());
    call(&state, "agent.setArchived", archive).await;
    let settings = state.store.settings("test").await.unwrap();
    assert!(
        settings.default_agent_id.is_none()
            && settings.default_group_id.is_none()
            && settings.router_agent_id.is_none()
    );
    assert!(
        state
            .store
            .get_agent(&group.lead_agent_id)
            .await
            .unwrap()
            .unwrap()
            .archived
    );
    assert!(launch(
        &state,
        json!({"agentId":group.lead_agent_id,"temporaryWorkspace":true})
    )
    .await
    .is_err());
    let restore = json!({"groupId":group.id,"archived":false});
    assert!(dispatch(&state, "group.setArchived", Some(restore.clone()))
        .await
        .is_err());
    call(
        &state,
        "agent.setArchived",
        json!({"agentId":group.lead_agent_id,"archived":false}),
    )
    .await;
    call(&state, "group.setArchived", restore).await;
    assert!(state.store.active_group(&group.id).await.unwrap().is_some());
    cleanup(state).await;
}

#[tokio::test]
async fn lifecycle_archived_configuration_revokes_tools_and_retires_stranded_questions() {
    let state = fixture().await;
    let (group, _) = team(&state, "Owner", vec![]).await;
    let (other, _) = team(&state, "Replacement", vec![]).await;
    let mut session = historical_session(&state, &group).await;
    let mut todo = Todo::new("History");
    todo.group_id = Some(group.id.clone());
    todo.assignee_agent_id = Some(group.lead_agent_id.clone());
    state.store.save_todo(&todo).await.unwrap();
    session.todo_id = Some(todo.id.clone());
    state.store.save_session(&session).await.unwrap();
    let question = json!({"sessionId":session.id,"question":"Which?"});
    let action = call(&state, "session.askUser", question.clone()).await;
    call(
        &state,
        "group.setArchived",
        json!({"groupId":group.id,"archived":true}),
    )
    .await;
    assert!(dispatch(&state, "session.askUser", Some(question.clone()))
        .await
        .is_err());
    call(
        &state,
        "agent.setArchived",
        json!({"agentId":group.lead_agent_id,"archived":true}),
    )
    .await;
    call(
        &state,
        "group.setLead",
        json!({"groupId":group.id,"agentId":other.lead_agent_id}),
    )
    .await;
    call(
        &state,
        "group.setArchived",
        json!({"groupId":group.id,"archived":false}),
    )
    .await;
    assert!(dispatch(&state, "session.askUser", Some(question))
        .await
        .is_err());
    let err = dispatch(
        &state,
        "pullRequest.link",
        Some(json!({"sessionId":session.id,"repo":"local/test","number":42})),
    )
    .await
    .unwrap_err();
    assert!(err.message.contains("归档"));
    call(
        &state,
        "agent.delete",
        json!({"agentId":group.lead_agent_id,"archiveIdleSessions":true}),
    )
    .await;
    let saved = agenta_core::actions::get(&state.store, action["id"].as_str().unwrap())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(saved.status, agenta_protocol::PendingActionStatus::Failed);
    let mut todo = state.store.get_todo(&todo.id).await.unwrap().unwrap();
    assert_ne!(todo.status, TodoStatus::NeedsMe);
    todo.status = TodoStatus::Archived;
    state.store.save_todo(&todo).await.unwrap();
    let error = dispatch(
        &state,
        "session.configureTarget",
        Some(json!({"sessionId":session.id,"agentId":other.lead_agent_id})),
    )
    .await
    .unwrap_err();
    assert!(error.message.contains("所属 Todo 已归档"));
    cleanup(state).await;
}
