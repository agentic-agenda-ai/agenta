use super::*;

#[tokio::test]
async fn an_antigravity_agent_can_save_and_change_its_default_permission_mode() {
    use agenta_protocol::AntigravityPermissionMode;

    let state = fixture().await;
    let agent: Agent = serde_json::from_value(
        dispatch(
            &state,
            "agent.create",
            Some(json!({
                "name": "Antigravity developer", "runtime": "antigravity", "model": "default",
                "antigravityPermissionMode": "accept-edits",
            })),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    assert_eq!(
        agent.antigravity_permission_mode,
        Some(AntigravityPermissionMode::AcceptEdits)
    );
    for (mode, expected) in [
        ("full-access", AntigravityPermissionMode::FullAccess),
        ("default", AntigravityPermissionMode::Default),
    ] {
        dispatch(
            &state,
            "agent.update",
            Some(json!({ "agentId": agent.id, "antigravityPermissionMode": mode })),
        )
        .await
        .unwrap();
        let saved = state.store.get_agent(&agent.id).await.unwrap().unwrap();
        assert_eq!(
            saved.antigravity_permission_mode,
            Some(expected),
        );
    }

    let switched = dispatch(
        &state,
        "agent.update",
        Some(json!({ "agentId": agent.id, "runtime": "codex", "model": "gpt-5" })),
    )
    .await
    .unwrap();
    assert!(switched.get("antigravityPermissionMode").is_none());
    let rejected = dispatch(
        &state,
        "agent.update",
        Some(json!({ "agentId": agent.id, "antigravityPermissionMode": "full-access" })),
    )
    .await
    .unwrap_err();
    assert!(rejected.message.contains("仅适用于 Antigravity"));
    cleanup(state).await;
}

async fn codex_session(state: &AppState, agent_id: &str) -> Session {
    let mut session = launch(
        state,
        json!({"agentId": agent_id, "temporaryWorkspace": true}),
    )
    .await
    .unwrap();
    // The fake runtime keeps the fixture cheap; only the stored runtime decides
    // whether the approval flow exists.
    session.runtime = RuntimeKind::Codex;
    state.store.save_session(&session).await.unwrap();
    session
}

#[tokio::test]
async fn auto_review_is_only_offered_for_codex() {
    let state = fixture().await;
    let rejected = dispatch(
        &state,
        "agent.create",
        Some(json!({
            "name": "小研",
            "runtime": "fake",
            "model": "fake-smart",
            "approvalReviewer": "auto_review",
        })),
    )
    .await
    .unwrap_err();
    assert!(rejected.message.contains("自动审查仅适用于 Codex"));

    let created: Agent = serde_json::from_value(
        dispatch(
            &state,
            "agent.create",
            Some(json!({
                "name": "小研",
                "runtime": "codex",
                "model": "gpt-5",
                "approvalReviewer": "auto_review",
            })),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    assert_eq!(created.approval_reviewer, ApprovalReviewer::AutoReview);
    cleanup(state).await;
}

#[tokio::test]
async fn a_session_override_wins_over_the_agent_default() {
    let state = fixture().await;
    let (group, _) = team(&state, "personal", Vec::new()).await;
    let agent = service::default_agent(RuntimeKind::Codex, "小研", Effort::Medium, "小研");
    state.store.save_agent(&agent).await.unwrap();
    let session = codex_session(&state, &agent.id).await;
    assert_eq!(
        session.default_approval_reviewer,
        ApprovalReviewer::User,
        "the session copies the agent default"
    );

    let reviewer: ApprovalReviewer = serde_json::from_value(
        dispatch(
            &state,
            "session.setApprovalReviewer",
            Some(json!({"sessionId": session.id, "reviewer": "auto_review"})),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    assert_eq!(reviewer, ApprovalReviewer::AutoReview);
    assert_eq!(
        state
            .store
            .session_approval_reviewer(&session)
            .await
            .unwrap(),
        ApprovalReviewer::AutoReview
    );

    let read: ApprovalReviewer = serde_json::from_value(
        dispatch(
            &state,
            "session.getApprovalReviewer",
            Some(json!({"sessionId": session.id})),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    assert_eq!(read, ApprovalReviewer::AutoReview);

    let mut archived = session.clone();
    archived.status = SessionStatus::Archived;
    state.store.save_session(&archived).await.unwrap();
    let rejected = dispatch(
        &state,
        "session.setApprovalReviewer",
        Some(json!({"sessionId": session.id, "reviewer": "user"})),
    )
    .await
    .unwrap_err();
    assert!(rejected.message.contains("未归档的 Codex 会话"));
    let _ = group;
    cleanup(state).await;
}

#[tokio::test]
async fn a_fake_session_has_no_reviewer_setting() {
    let state = fixture().await;
    let (group, membership) = team(&state, "personal", Vec::new()).await;
    let session = launch(
        &state,
        json!({
            "agentId": membership.agent_id,
            "groupId": group.id,
            "temporaryWorkspace": true,
        }),
    )
    .await
    .unwrap();

    let rejected = dispatch(
        &state,
        "session.getApprovalReviewer",
        Some(json!({"sessionId": session.id})),
    )
    .await
    .unwrap_err();
    assert!(rejected.message.contains("仅适用于 Codex 会话"));
    for mode in ["never", "auto-accept-edits"] {
        let rejected = dispatch(&state, "session.configurePermissions", Some(json!({
            "sessionId": session.id, "mode": mode,
        }))).await.unwrap_err();
        assert_eq!(rejected.code, -32009);
    }
    cleanup(state).await;
}

#[tokio::test]
async fn busy_codex_permission_changes_preserve_the_active_turn_and_approval() {
    let state = fixture().await;
    let (mut group, membership) = team(&state, "personal", Vec::new()).await;
    let mut session = codex_session(&state, &membership.agent_id).await;
    assert!(state.runtime_manager.is_running(&session.id).await);
    session.group_id = Some(group.id.clone());
    session.native_session_id = Some("original-thread".into());
    let mut catalog = SessionEvent::new(&session.id, 0, SessionEventKind::Status);
    catalog.data = Some(json!({"composer": {
        "permissionMode": "on-request",
        "permissionModes": ["on-request", "never"],
        "permissionPresets": ["auto-accept-edits", "approve-for-me", "full-access"],
    }}));
    state.store.append_event(&mut catalog).await.unwrap();

    for (status, mode, preset, policy) in [
        (SessionStatus::Starting, "never", Value::Null, "never"),
        (SessionStatus::Running, "auto-accept-edits", json!("auto-accept-edits"), "on-request"),
        (SessionStatus::WaitingApproval, "approve-for-me", json!("approve-for-me"), "on-request"),
    ] {
        session.status = status;
        session.turn_id = (status != SessionStatus::Starting).then(|| "current-turn".into());
        session.pending_approval = (status == SessionStatus::WaitingApproval).then(|| ApprovalRequest {
            id: "existing-approval".into(), session_id: session.id.clone(), kind: ApprovalKind::Other,
            title: "Pending tool".into(), detail: String::new(), command: None, cwd: None,
            options: vec![], created_at: Utc::now(),
        });
        state.store.save_session(&session).await.unwrap();
        let change = dispatch(&state, "session.configurePermissions", Some(json!({
            "sessionId": session.id, "mode": mode,
        }))).await.unwrap();
        assert_eq!(change["ok"], true);
        assert_eq!(change["session"]["codexOptions"]["permissionMode"], policy);
        assert_eq!(change["session"]["codexOptions"]["permissionPreset"], preset);
        let saved: Session = serde_json::from_value(change["session"].clone()).unwrap();
        assert_eq!(saved.native_session_id, session.native_session_id);
        assert_eq!(saved.status, status);
        assert_eq!(saved.turn_id, session.turn_id);
        assert_eq!(change["session"]["pendingApproval"], json!(session.pending_approval));
        session = saved;
    }

    group.permissions.can_write = false;
    state.store.save_group(&group).await.unwrap();
    for mode in ["auto-accept-edits", "full-access", "ask-for-approval"] {
        let rejected = dispatch(&state, "session.configurePermissions", Some(json!({
            "sessionId": session.id, "mode": mode,
        }))).await.unwrap_err();
        assert_eq!(rejected.code, -32009);
    }
    assert_eq!(state.store.list_events(&session.id, None).await.unwrap().len(), 1);
    assert_eq!(state.store.session_approval_reviewer(&session).await.unwrap(), ApprovalReviewer::AutoReview);
    cleanup(state).await;
}

#[tokio::test]
async fn saved_legacy_permission_survives_composer_updates_and_a_failed_cold_send() {
    let state = fixture().await;
    let (_, membership) = team(&state, "personal", Vec::new()).await;
    let mut previous = codex_session(&state, &membership.agent_id).await;
    state.runtime_manager.stop(&previous.id).await.unwrap();
    previous.status = SessionStatus::Interrupted;
    previous.native_session_id = Some("original-thread".into());
    let mut starting = previous.clone();
    starting.status = SessionStatus::Starting;
    state.store.save_session(&starting).await.unwrap();
    let mut catalog = SessionEvent::new(&previous.id, 0, SessionEventKind::Status);
    catalog.data = Some(json!({"composer": {"permissionModes": ["on-request"]}}));
    state.store.append_event(&mut catalog).await.unwrap();
    let set_permission = || dispatch(&state, "session.configurePermissions", Some(json!({
        "sessionId": previous.id, "mode": "never",
    })));
    assert_eq!(set_permission().await.unwrap_err().code, -32009);
    let mut available = SessionEvent::new(&previous.id, 0, SessionEventKind::Status);
    available.data = Some(json!({"composer": {"permissionModes": ["on-request", "never"]}}));
    state.store.append_event(&mut available).await.unwrap();
    set_permission().await.unwrap();
    let updated = dispatch(&state, "session.configureCodex", Some(json!({
        "sessionId": previous.id, "options": {"permissionMode": "on-request", "planMode": true},
    }))).await.unwrap();
    assert_eq!(updated["codexOptions"]["permissionMode"], "never");
    assert_eq!(updated["codexOptions"]["planMode"], true);

    let mut stale = SessionEvent::new(&previous.id, 0, SessionEventKind::Status);
    stale.data = Some(json!({"composer": {"permissionMode": "on-request"}}));
    crate::events::record_locked(&state, &mut stale, true).await.unwrap();
    restore_admitted_session_locked(&state, &previous, starting.updated_at, None)
        .await
        .unwrap();
    let saved = state.store.get_session(&previous.id).await.unwrap().unwrap();
    assert_eq!(saved.status, SessionStatus::Interrupted);
    let recovery = runtime_recovery_context(&state, &saved).await.unwrap();
    assert_eq!(recovery.resume_session_id, previous.native_session_id);
    assert_eq!(recovery.permission_mode.as_deref(), Some("never"));
    assert_eq!(recovery.codex_options.unwrap().plan_mode, Some(true));
    cleanup(state).await;
}

#[tokio::test]
async fn stopped_antigravity_modes_are_validated_and_persisted() {
    let state = fixture().await;
    let (_, membership) = team(&state, "Antigravity", Vec::new()).await;
    let mut session = launch(&state, json!({
        "agentId": membership.agent_id, "temporaryWorkspace": true,
    })).await.unwrap();
    state.runtime_manager.stop(&session.id).await.unwrap();
    session.runtime = RuntimeKind::Antigravity;
    session.status = SessionStatus::Interrupted;
    session.acp_options = Some(vec![AcpOptionSelection { config_id: "thought_level".into(), value: "high".into() }]);
    state.store.save_session(&session).await.unwrap();
    let mut catalog = SessionEvent::new(&session.id, 0, SessionEventKind::Status);
    catalog.data = Some(json!({"composer": {"options": [{
        "id": "mode", "category": "mode", "currentValue": "default",
        "choices": [{"value": "default"}, {"value": "auto"}, {"value": "plan"}],
    }]}}));
    state.store.append_event(&mut catalog).await.unwrap();
    for value in ["auto", "full-access", "plan"] {
        let updated: Session = serde_json::from_value(dispatch(&state, "session.configureAcpOption", Some(json!({
            "sessionId": session.id, "configId": "mode", "value": value,
        }))).await.unwrap()).unwrap();
        let selections = updated.acp_options.unwrap();
        assert!(selections.iter().any(|selection| selection.config_id == "mode" && selection.value == value));
        assert!(selections.iter().any(|selection| selection.config_id == "thought_level" && selection.value == "high"));
        assert!(updated.codex_options.is_none());
    }
    let rejected = dispatch(&state, "session.configureAcpOption", Some(json!({
        "sessionId": session.id, "configId": "mode", "value": "unavailable",
    }))).await.unwrap_err();
    assert!(rejected.message.contains("不支持"));
    let saved = state.store.get_session(&session.id).await.unwrap().unwrap();
    assert!(saved.acp_options.as_ref().unwrap().iter().any(|selection| selection.config_id == "mode" && selection.value == "plan"));
    let mut pending = saved;
    pending.status = SessionStatus::WaitingApproval;
    pending.pending_approval = Some(ApprovalRequest {
        id: "question".into(), session_id: pending.id.clone(), kind: ApprovalKind::Other,
        title: "Choose an option".into(), detail: String::new(), command: None, cwd: None,
        options: vec![], created_at: Utc::now(),
    });
    state.store.save_session(&pending).await.unwrap();
    let mut receipt = SessionEvent::new(&session.id, 0, SessionEventKind::ApprovalResolved);
    receipt.data = Some(json!({"approvalId": "another-tool", "decision": "accept", "automatic": true}));
    crate::events::record_locked(&state, &mut receipt, true).await.unwrap();
    let saved = state.store.get_session(&session.id).await.unwrap().unwrap();
    assert_eq!(saved.status, SessionStatus::WaitingApproval);
    assert_eq!(saved.pending_approval.unwrap().id, "question");
    cleanup(state).await;
}

#[tokio::test]
async fn switched_stopped_antigravity_session_accepts_modes_before_first_turn() {
    let state = fixture().await;
    let (_, membership) = team(&state, "Antigravity", Vec::new()).await;
    let mut session = launch(
        &state,
        json!({
            "agentId": membership.agent_id,
            "temporaryWorkspace": true,
        }),
    )
    .await
    .unwrap();
    state.runtime_manager.stop(&session.id).await.unwrap();
    session.runtime = RuntimeKind::Antigravity;
    session.native_session_id = None;
    session.status = SessionStatus::WaitingInput;
    session.acp_options = None;
    state.store.save_session(&session).await.unwrap();

    for value in ["default", "accept-edits", "auto", "full-access"] {
        let updated: Session = serde_json::from_value(
            dispatch(
                &state,
                "session.configureAcpOption",
                Some(json!({
                    "sessionId": session.id,
                    "configId": "mode",
                    "value": value,
                })),
            )
            .await
            .unwrap(),
        )
        .unwrap();
        let selections = updated.acp_options.unwrap();
        assert!(selections
            .iter()
            .any(|selection| selection.config_id == "mode" && selection.value == value));
    }

    let rejected = dispatch(
        &state,
        "session.configureAcpOption",
        Some(json!({
            "sessionId": session.id,
            "configId": "mode",
            "value": "unavailable",
        })),
    )
    .await
    .unwrap_err();
    assert!(rejected.message.contains("不支持"));
    cleanup(state).await;
}
