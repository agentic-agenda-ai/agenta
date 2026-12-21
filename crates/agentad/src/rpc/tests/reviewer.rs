use super::*;

async fn append_composer(state: &AppState, session_id: &str, composer: Value) {
    let mut event = SessionEvent::new(session_id, 0, SessionEventKind::Status);
    event.data = Some(json!({ "composer": composer }));
    state.store.append_event(&mut event).await.unwrap();
}

#[tokio::test]
async fn agent_default_permission_mode_is_open_and_clears_on_null_and_runtime_switch() {
    use agenta_protocol::AntigravityPermissionMode;

    let state = fixture().await;
    for (name, runtime, model, unknown, legacy_key, legacy_value) in [
        (
            "Antigravity open",
            "antigravity",
            "default",
            "turbo",
            "antigravityPermissionMode",
            "accept-edits",
        ),
        (
            "DSH open",
            "dsh",
            "deepseek-v4",
            "custom-review",
            "dshPermissionMode",
            "accept-edits",
        ),
    ] {
        let mut payload = json!({
            "name": name,
            "runtime": runtime,
            "model": model,
            "defaultPermissionMode": unknown,
        });
        payload[legacy_key] = json!(legacy_value);
        let created: Agent = serde_json::from_value(
            dispatch(&state, "agent.create", Some(payload))
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(created.default_permission_mode.as_deref(), Some(unknown));
        assert_eq!(
            created.effective_default_permission_mode().as_deref(),
            Some(unknown)
        );
        if runtime == "antigravity" {
            assert_eq!(
                created.antigravity_permission_mode,
                Some(AntigravityPermissionMode::AcceptEdits)
            );
        } else {
            assert!(created.dsh_permission_mode.is_some());
        }
        assert_eq!(
            created.effective_default_permission_mode().as_deref(),
            Some(unknown),
            "new field wins over legacy provider field"
        );

        let updated: Agent = serde_json::from_value(
            dispatch(
                &state,
                "agent.update",
                Some(json!({
                    "agentId": created.id,
                    "defaultPermissionMode": "future-mode",
                })),
            )
            .await
            .unwrap(),
        )
        .unwrap();
        assert_eq!(
            updated.default_permission_mode.as_deref(),
            Some("future-mode")
        );
        assert!(updated.antigravity_permission_mode.is_none());
        assert!(updated.dsh_permission_mode.is_none());
        assert_eq!(
            updated.effective_default_permission_mode().as_deref(),
            Some("future-mode")
        );

        let cleared = dispatch(
            &state,
            "agent.update",
            Some(json!({ "agentId": created.id, "defaultPermissionMode": null })),
        )
        .await
        .unwrap();
        assert!(cleared.get("defaultPermissionMode").is_none());
        assert!(cleared.get(legacy_key).is_none());
        let saved = state.store.get_agent(&created.id).await.unwrap().unwrap();
        assert_eq!(saved.default_permission_mode, None);
        assert_eq!(saved.antigravity_permission_mode, None);
        assert_eq!(saved.dsh_permission_mode, None);
        assert_eq!(saved.effective_default_permission_mode(), None);

        dispatch(
            &state,
            "agent.update",
            Some(json!({
                "agentId": created.id,
                "defaultPermissionMode": "accept-edits",
            })),
        )
        .await
        .unwrap();
        let switched = dispatch(
            &state,
            "agent.update",
            Some(json!({
                "agentId": created.id,
                "runtime": "codex",
                "model": "gpt-5",
            })),
        )
        .await
        .unwrap();
        assert!(switched.get("defaultPermissionMode").is_none());
        assert!(switched.get("antigravityPermissionMode").is_none());
        assert!(switched.get("dshPermissionMode").is_none());
        let switched: Agent = serde_json::from_value(switched).unwrap();
        assert_eq!(switched.runtime, RuntimeKind::Codex);
        assert_eq!(switched.default_permission_mode, None);
        assert_eq!(switched.antigravity_permission_mode, None);
        assert_eq!(switched.dsh_permission_mode, None);
        assert_eq!(switched.effective_default_permission_mode(), None);
    }
    cleanup(state).await;
}

#[tokio::test]
async fn legacy_default_permission_modes_recover_when_new_field_is_absent() {
    use agenta_protocol::AntigravityPermissionMode;

    let state = fixture().await;
    let mut antigravity_payload = json!({
        "name": "Antigravity legacy",
        "runtime": "antigravity",
        "model": "default",
    });
    antigravity_payload["antigravityPermissionMode"] = json!("accept-edits");
    let antigravity: Agent = serde_json::from_value(
        dispatch(&state, "agent.create", Some(antigravity_payload))
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(antigravity.default_permission_mode, None);
    assert_eq!(
        antigravity.antigravity_permission_mode,
        Some(AntigravityPermissionMode::AcceptEdits)
    );
    assert_eq!(
        antigravity.effective_default_permission_mode().as_deref(),
        Some("accept-edits")
    );
    let updated: Agent = serde_json::from_value(
        dispatch(
            &state,
            "agent.update",
            Some(json!({
                "agentId": antigravity.id,
                "antigravityPermissionMode": "full-access",
            })),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    assert_eq!(updated.default_permission_mode, None);
    assert_eq!(
        updated.antigravity_permission_mode,
        Some(AntigravityPermissionMode::FullAccess)
    );
    assert_eq!(
        updated.effective_default_permission_mode().as_deref(),
        Some("full-access")
    );

    let mut dsh_payload = json!({
        "name": "DSH legacy",
        "runtime": "dsh",
        "model": "deepseek-v4",
    });
    dsh_payload["dshPermissionMode"] = json!("workspace-write");
    let dsh: Agent = serde_json::from_value(
        dispatch(&state, "agent.create", Some(dsh_payload))
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(dsh.default_permission_mode, None);
    assert_eq!(
        dsh.effective_default_permission_mode().as_deref(),
        Some("workspace-write")
    );
    let updated: Agent = serde_json::from_value(
        dispatch(
            &state,
            "agent.update",
            Some(json!({
                "agentId": dsh.id,
                "dshPermissionMode": "danger-full-access",
            })),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    assert_eq!(updated.default_permission_mode, None);
    assert_eq!(
        updated.effective_default_permission_mode().as_deref(),
        Some("danger-full-access")
    );
    let overridden: Agent = serde_json::from_value(
        dispatch(
            &state,
            "agent.update",
            Some(json!({
                "agentId": dsh.id,
                "defaultPermissionMode": "custom-mode",
            })),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    assert_eq!(
        overridden.default_permission_mode.as_deref(),
        Some("custom-mode")
    );
    assert_eq!(overridden.dsh_permission_mode, None);
    assert_eq!(
        overridden.effective_default_permission_mode().as_deref(),
        Some("custom-mode")
    );

    let codex_auto: Agent = serde_json::from_value(
        dispatch(
            &state,
            "agent.create",
            Some(json!({
                "name": "Codex legacy auto review",
                "runtime": "codex",
                "model": "gpt-5",
                "approvalReviewer": "auto_review",
            })),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    assert_eq!(codex_auto.default_permission_mode, None);
    assert_eq!(
        codex_auto.effective_default_permission_mode().as_deref(),
        Some("approve-for-me")
    );
    let codex_user: Agent = serde_json::from_value(
        dispatch(
            &state,
            "agent.create",
            Some(json!({
                "name": "Codex legacy user review",
                "runtime": "codex",
                "model": "gpt-5",
            })),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    assert_eq!(codex_user.default_permission_mode, None);
    assert_eq!(codex_user.effective_default_permission_mode(), None);

    let mut invalid = json!({
        "name": "Invalid legacy",
        "runtime": "antigravity",
        "model": "default",
    });
    invalid["antigravityPermissionMode"] = json!("not-a-mode");
    let rejected = dispatch(&state, "agent.create", Some(invalid))
        .await
        .unwrap_err();
    assert_eq!(rejected.code, -32602);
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
        session.pending_approval = (status == SessionStatus::WaitingApproval).then(|| Box::new(ApprovalRequest {
            id: "existing-approval".into(), session_id: session.id.clone(), kind: ApprovalKind::Other,
            title: "Pending tool".into(), detail: String::new(), command: None, cwd: None,
            options: vec![], elicitation: None, created_at: Utc::now(),
        }));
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

    // Legacy Agent/group permission switches no longer act as a mode ceiling.
    group.permissions.can_write = false;
    state.store.save_group(&group).await.unwrap();
    for (mode, preset, policy) in [
        ("auto-accept-edits", "auto-accept-edits", "on-request"),
        ("full-access", "full-access", "never"),
        ("approve-for-me", "approve-for-me", "on-request"),
    ] {
        let change = dispatch(
            &state,
            "session.configurePermissions",
            Some(json!({ "sessionId": session.id, "mode": mode })),
        )
        .await
        .unwrap();
        assert_eq!(change["ok"], true);
        assert_eq!(change["session"]["codexOptions"]["permissionMode"], policy);
        assert_eq!(
            change["session"]["codexOptions"]["permissionPreset"],
            preset
        );
        let saved: Session = serde_json::from_value(change["session"].clone()).unwrap();
        assert_eq!(saved.native_session_id, session.native_session_id);
        assert_eq!(saved.status, session.status);
        assert_eq!(saved.turn_id, session.turn_id);
        assert_eq!(json!(saved.pending_approval), json!(session.pending_approval));
        session = saved;
    }
    let invalid = dispatch(
        &state,
        "session.configurePermissions",
        Some(json!({ "sessionId": session.id, "mode": "not-a-mode" })),
    )
    .await
    .unwrap_err();
    assert_eq!(invalid.code, -32602);
    assert_eq!(
        state
            .store
            .list_events(&session.id, None)
            .await
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        state
            .store
            .session_approval_reviewer(&session)
            .await
            .unwrap(),
        ApprovalReviewer::AutoReview
    );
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
    previous.codex_options = None;
    state.store.save_session(&previous).await.unwrap();
    for reported in ["untrusted", "never"] {
        append_composer(&state, &previous.id, json!({"permissionMode": reported})).await;
        let recovery = runtime_recovery_context(&state, &previous).await.unwrap();
        assert_eq!(recovery.permission_mode, None, "provider default {reported}");
    }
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
async fn stopped_antigravity_modes_use_reported_choices_without_legacy_permission_switches() {
    let state = fixture().await;
    let (mut group, membership) = team(&state, "Antigravity", Vec::new()).await;
    let mut agent = state.store.get_agent(&membership.agent_id).await.unwrap().unwrap();
    agent.permissions.can_write = true;
    agent.permissions.can_run_commands = true;
    agent.permissions.can_network = true;
    state.store.save_agent(&agent).await.unwrap();
    let mut session = launch(&state, json!({
        "agentId": membership.agent_id, "groupId": group.id, "temporaryWorkspace": true,
    })).await.unwrap();
    state.runtime_manager.stop(&session.id).await.unwrap();
    session.runtime = RuntimeKind::Antigravity;
    session.status = SessionStatus::Interrupted;
    session.acp_options = Some(vec![AcpOptionSelection { config_id: "thought_level".into(), value: "high".into() }]);
    state.store.save_session(&session).await.unwrap();
    append_composer(&state, &session.id, json!({"options": [
        {
            "id": "tool-mode", "category": "mode", "currentValue": "default",
            "choices": [
                {"value": "default"}, {"value": "accept-edits"}, {"value": "auto-accept-edits"},
                {"value": "auto"}, {"value": "approve-for-me"}, {"value": "full-access"},
                {"value": "plan"},
            ],
        },
        {
            "id": "thought_level", "category": "thought_level", "currentValue": "high",
            "choices": [{"value": "low"}, {"value": "high"}],
        },
    ]})).await;
    for value in ["auto", "full-access", "plan", "auto-accept-edits", "approve-for-me"] {
        let updated: Session = serde_json::from_value(dispatch(&state, "session.configureAcpOption", Some(json!({
            "sessionId": session.id, "configId": "tool-mode", "value": value,
        }))).await.unwrap()).unwrap();
        let selections = updated.acp_options.unwrap();
        assert!(selections.iter().any(|selection| selection.config_id == "tool-mode" && selection.value == value));
        assert!(selections.iter().all(|selection| selection.config_id != "mode"));
        assert!(selections.iter().any(|selection| selection.config_id == "thought_level" && selection.value == "high"));
        assert!(updated.codex_options.is_none());
    }
    let rejected = dispatch(&state, "session.configureAcpOption", Some(json!({
        "sessionId": session.id, "configId": "tool-mode", "value": "unavailable",
    }))).await.unwrap_err();
    assert!(rejected.message.contains("不支持"));
    let before_wrong_id = state
        .store
        .get_session(&session.id)
        .await
        .unwrap()
        .unwrap()
        .acp_options;
    let wrong_id = dispatch(
        &state,
        "session.configureAcpOption",
        Some(json!({
            "sessionId": session.id, "configId": "mode", "value": "plan",
        })),
    )
    .await
    .unwrap_err();
    assert_eq!(wrong_id.code, -32009);
    assert!(
        wrong_id.message.contains("尚未报告") || wrong_id.message.contains("不是 mode"),
        "{}",
        wrong_id.message
    );
    assert_eq!(
        state
            .store
            .get_session(&session.id)
            .await
            .unwrap()
            .unwrap()
            .acp_options,
        before_wrong_id
    );
    let non_mode = dispatch(&state, "session.configureAcpOption", Some(json!({
        "sessionId": session.id, "configId": "thought_level", "value": "low",
    }))).await.unwrap_err();
    assert!(non_mode.message.contains("未运行"));

    // Legacy group/Agent permission switches no longer block native mode updates.
    group.permissions.can_write = false;
    state.store.save_group(&group).await.unwrap();
    for value in [
        "accept-edits",
        "auto-accept-edits",
        "auto",
        "approve-for-me",
    ] {
        let updated: Session = serde_json::from_value(
            dispatch(
                &state,
                "session.configureAcpOption",
                Some(json!({
                    "sessionId": session.id, "configId": "tool-mode", "value": value,
                })),
            )
            .await
            .unwrap(),
        )
        .unwrap();
        let selections = updated.acp_options.unwrap();
        assert!(selections
            .iter()
            .any(|selection| selection.config_id == "tool-mode" && selection.value == value));
        assert!(selections
            .iter()
            .any(|selection| selection.config_id == "thought_level" && selection.value == "high"));
    }
    let updated: Session = serde_json::from_value(
        dispatch(
            &state,
            "session.configureAcpOption",
            Some(json!({
                "sessionId": session.id, "configId": "tool-mode", "value": "plan",
            })),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    let selections = updated.acp_options.clone().unwrap();
    assert!(selections
        .iter()
        .any(|selection| selection.config_id == "tool-mode" && selection.value == "plan"));
    assert!(selections
        .iter()
        .any(|selection| selection.config_id == "thought_level" && selection.value == "high"));
    let saved = state.store.get_session(&session.id).await.unwrap().unwrap();
    assert!(saved
        .acp_options
        .as_ref()
        .unwrap()
        .iter()
        .any(|selection| selection.config_id == "tool-mode" && selection.value == "plan"));
    let mut pending = saved;
    pending.status = SessionStatus::WaitingApproval;
    pending.pending_approval = Some(Box::new(ApprovalRequest {
        id: "question".into(),
        session_id: pending.id.clone(),
        kind: ApprovalKind::Other,
        title: "Choose an option".into(),
        detail: String::new(),
        command: None,
        cwd: None,
        options: vec![],
        elicitation: None,
        created_at: Utc::now(),
    }));
    state.store.save_session(&pending).await.unwrap();
    let mut receipt = SessionEvent::new(&session.id, 0, SessionEventKind::ApprovalResolved);
    receipt.data =
        Some(json!({"approvalId": "another-tool", "decision": "accept", "automatic": true}));
    crate::events::record_locked(&state, &mut receipt, true)
        .await
        .unwrap();
    let saved = state.store.get_session(&session.id).await.unwrap().unwrap();
    assert_eq!(saved.status, SessionStatus::WaitingApproval);
    assert_eq!(saved.pending_approval.unwrap().id, "question");
    cleanup(state).await;
}

#[tokio::test]
async fn stopped_antigravity_session_without_native_id_saves_modes_but_rejects_native_full_access() {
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
    sqlx::query("DELETE FROM session_events WHERE session_id = ?")
        .bind(&session.id)
        .execute(state.store.pool())
        .await
        .unwrap();
    session.runtime = RuntimeKind::Antigravity;
    session.native_session_id = None;
    session.status = SessionStatus::WaitingInput;
    session.event_count = 0;
    session.last_event_at = None;
    session.acp_options = None;
    state.store.save_session(&session).await.unwrap();

    let mut saved_options = None;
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
        let selections = updated.acp_options.clone().expect("stopped mode should persist");
        assert!(selections
            .iter()
            .any(|selection| selection.config_id == "mode" && selection.value == value));
        assert!(selections
            .iter()
            .all(|selection| selection.value != "native-full-access"));
        saved_options = updated.acp_options;
    }
    let before_launch_only = saved_options.clone();
    for invalid_native_id in [None, Some(String::new()), Some("   ".to_string())] {
        let mut candidate = state.store.get_session(&session.id).await.unwrap().unwrap();
        candidate.native_session_id = invalid_native_id.clone();
        candidate.acp_options = before_launch_only.clone();
        state.store.save_session(&candidate).await.unwrap();
        let launch_only = dispatch(
            &state,
            "session.configureAcpOption",
            Some(json!({
                "sessionId": session.id,
                "configId": "mode",
                "value": "native-full-access",
            })),
        )
        .await
        .unwrap_err();
        assert_eq!(launch_only.code, -32009);
        assert!(launch_only.message.contains("没有可恢复的原生会话"));
        let saved = state.store.get_session(&session.id).await.unwrap().unwrap();
        assert_eq!(saved.acp_options, before_launch_only);

        let launch_options = Some(vec![
            AcpOptionSelection {
                config_id: "thought_level".into(),
                value: "high".into(),
            },
            AcpOptionSelection {
                config_id: "mode".into(),
                value: "native-full-access".into(),
            },
        ]);
        candidate.native_session_id = invalid_native_id;
        candidate.acp_options = launch_options.clone();
        state.store.save_session(&candidate).await.unwrap();
        let exit = dispatch(
            &state,
            "session.configureAcpOption",
            Some(json!({
                "sessionId": session.id,
                "configId": "mode",
                "value": "default",
            })),
        )
        .await
        .unwrap();
        let saved = state.store.get_session(&session.id).await.unwrap().unwrap();
        assert_eq!(exit["acpOptions"], json!(saved.acp_options));
        assert!(saved.acp_options.unwrap().iter().any(|s| s.config_id == "mode" && s.value == "default"));
        assert!(!exit["acpOptions"].to_string().contains("native-full-access"));
        assert!(!state.runtime_manager.is_running(&session.id).await);
    }
    cleanup(state).await;
}

#[cfg(unix)]
#[tokio::test]
async fn antigravity_configure_target_clears_effort_when_switching_to_model_without_thought_level() {
    use agenta_protocol::{ModelInfo, RuntimeCapabilities, RuntimeInfo};
    use std::os::unix::fs::PermissionsExt;

    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let bin = state.home.join("antigravity-acp");
    let script = r#"#!/usr/bin/env python3
import json, sys

model = "gemini-4-neon"
effort = "xhigh"
mode = "default"

def selector(config_id, category, current, choices):
    return {"id": config_id, "category": category, "type": "select", "currentValue": current,
            "options": [{"value": v, "name": v} for v in choices]}

def options():
    out = [
        selector("model", "model", model, ["gemini-4-neon", "gemini-pro-orchestrator-neon"]),
        selector("mode", "mode", mode, ["default", "accept-edits", "auto"]),
    ]
    if model == "gemini-4-neon":
        out.insert(1, selector("thought_level", "thought_level", effort, ["low", "medium", "high", "xhigh"]))
    return out

for line in sys.stdin:
    req = json.loads(line)
    rid = req.get("id")
    method = req.get("method")
    if method == "initialize":
        result = {"protocolVersion": 1, "agentCapabilities": {"sessionCapabilities": {"resume": {}}}}
    elif method in ("session/new", "session/resume"):
        result = {"sessionId": "ag-native-1", "configOptions": options()}
    elif method == "session/set_config_option":
        cid, val = req["params"]["configId"], req["params"]["value"]
        if cid == "model" and val in ("gemini-4-neon", "gemini-pro-orchestrator-neon"):
            model = val
        elif cid == "thought_level" and model == "gemini-4-neon" and val in ("low", "medium", "high", "xhigh"):
            effort = val
        elif cid == "mode" and val in ("default", "accept-edits", "auto"):
            mode = val
        else:
            print(json.dumps({"id": rid, "error": {"code": -32602, "message": "unsupported option"}}), flush=True)
            continue
        result = {"configOptions": options()}
    elif method == "session/prompt":
        print(json.dumps({"id": rid, "result": {"stopReason": "end_turn"}}), flush=True)
        continue
    elif method == "session/close":
        break
    else:
        print(json.dumps({"id": rid, "error": {"code": -32601, "message": "method not found"}}), flush=True)
        continue
    print(json.dumps({"id": rid, "result": result}), flush=True)
"#;
    tokio::fs::write(&bin, script).await.unwrap();
    tokio::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o700))
        .await
        .unwrap();
    dispatch(
        &state,
        "settings.update",
        Some(json!({"runtimeConfig": {"antigravity": {"binaryPath": bin}}})),
    )
    .await
    .unwrap();
    *state.runtimes.write().await = vec![RuntimeInfo {
        protocol_diagnostics: Vec::new(),
        enabled: true,
        install_source: None,
        update_capability: None,
        permission_mode_option: None,
        probe_duration_ms: None,
        diagnostic_error: None,
        account_label: None,
        checked_at: Some(chrono::Utc::now()),
        model_source: None,
        kind: RuntimeKind::Antigravity,
        name: "Antigravity".into(),
        available: true,
        logged_in: true,
        auth_status: Some(agenta_protocol::RuntimeAuthStatus::Authenticated),
        adapter_ready: true,
        path: Some(bin.to_string_lossy().into_owned()),
        version: None,
        detail: String::new(),
        models: vec![
            ModelInfo {
                custom: false,
                id: "gemini-4-neon".into(),
                name: "Gemini 4 Neon".into(),
                description: String::new(),
                is_default: true,
                efforts: vec!["low".into(), "medium".into(), "high".into(), "xhigh".into()],
                default_effort: Some("high".into()),
                codex_fast: false,
            },
            ModelInfo {
                custom: false,
                id: "gemini-pro-orchestrator-neon".into(),
                name: "Orchestrator (Neon)".into(),
                description: String::new(),
                is_default: false,
                efforts: vec!["low".into(), "medium".into(), "high".into(), "xhigh".into()],
                default_effort: Some("high".into()),
                codex_fast: false,
            },
        ],
        capabilities: RuntimeCapabilities::default(),
    }];

    let agent: Agent = serde_json::from_value(
        dispatch(
            &state,
            "agent.create",
            Some(json!({
                "name": "AG Bot", "runtime": "antigravity",
                "model": "gemini-4-neon", "effort": "high",
            })),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    let mut updates = state.broadcast_tx.subscribe();
    let session = launch(
        &state,
        json!({
            "agentId": agent.id, "temporaryWorkspace": true,
            "initialPrompt": "hello",
        }),
    )
    .await
    .unwrap();
    let _ = wait_for_input(&mut updates, &session.id).await;

    // Switching to Orchestrator while the UI sends stale reasoningEffort must succeed
    // and clear reasoningEffort instead of leaving SQLite on the previous model.
    let switched: Session = serde_json::from_value(
        dispatch(
            &state,
            "session.configureTarget",
            Some(json!({
                "sessionId": session.id,
                "runtime": "antigravity",
                "model": "gemini-pro-orchestrator-neon",
                "reasoningEffort": "xhigh",
            })),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    assert_eq!(switched.model, "gemini-pro-orchestrator-neon");
    assert_eq!(switched.reasoning_effort, None);

    // Simulate an earlier split-brain session where DB stayed on gemini-4-neon while
    // ACP already moved to orchestrator: selecting gemini-4-neon must heal both.
    let mut split = state.store.get_session(&session.id).await.unwrap().unwrap();
    split.model = "gemini-4-neon".into();
    split.reasoning_effort = Some("xhigh".into());
    state.store.save_session(&split).await.unwrap();
    let healed: Session = serde_json::from_value(
        dispatch(
            &state,
            "session.configureTarget",
            Some(json!({
                "sessionId": session.id,
                "runtime": "antigravity",
                "model": "gemini-4-neon",
                "reasoningEffort": "medium",
            })),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    assert_eq!(healed.model, "gemini-4-neon");
    assert_eq!(healed.reasoning_effort.as_deref(), Some("medium"));

    // Rejecting an explicit unsupported effort on the same model still surfaces an error.
    let bad = dispatch(
        &state,
        "session.configureTarget",
        Some(json!({
            "sessionId": session.id,
            "runtime": "antigravity",
            "model": "gemini-4-neon",
            "reasoningEffort": "unsupported",
        })),
    )
    .await
    .unwrap_err();
    assert_eq!(bad.code, -32009);

    consumer.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn dsh_native_mode_choices_configure_session_without_legacy_permission_switches() {
    let state = fixture().await;
    let agent: Agent = serde_json::from_value(
        dispatch(
            &state,
            "agent.create",
            Some(json!({
                "name": "DSH developer", "runtime": "dsh", "model": "deepseek-v4",
                "defaultPermissionMode": "custom-review",
            })),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    assert_eq!(
        agent.default_permission_mode.as_deref(),
        Some("custom-review")
    );
    assert_eq!(
        agent.effective_default_permission_mode().as_deref(),
        Some("custom-review")
    );
    let mut configured = state.store.get_agent(&agent.id).await.unwrap().unwrap();
    configured.permissions.can_write = false;
    configured.permissions.can_run_commands = false;
    configured.permissions.can_network = false;
    state.store.save_agent(&configured).await.unwrap();

    let mut session = launch(
        &state,
        json!({ "agentId": agent.id, "temporaryWorkspace": true }),
    )
    .await
    .unwrap();
    state.runtime_manager.stop(&session.id).await.unwrap();
    session.runtime = RuntimeKind::Dsh;
    session.status = SessionStatus::Running;
    session.acp_options = None;
    state.store.save_session(&session).await.unwrap();

    append_composer(
        &state,
        &session.id,
        json!({"options": [{
            "id": "mode", "category": "mode", "currentValue": "default",
            "choices": [{"value": "default"}, {"value": "accept-edits"}],
        }]}),
    )
    .await;
    for value in ["full-access", "auto"] {
        let rejected = dispatch(
            &state,
            "session.configureAcpOption",
            Some(json!({
                "sessionId": session.id,
                "configId": "mode",
                "value": value,
            })),
        )
        .await
        .unwrap_err();
        assert!(rejected.message.contains("不支持"));
    }
    append_composer(
        &state,
        &session.id,
        json!({"options": [{
            "id": "mode", "category": "mode", "currentValue": "default",
            "choices": [{"value": "default"}, {"value": "accept-edits"}, {"value": "full-access"}],
        }]}),
    )
    .await;
    let busy = dispatch(
        &state,
        "session.configureAcpOption",
        Some(json!({"sessionId": session.id, "configId": "mode", "value": "full-access"})),
    ).await.unwrap_err();
    assert!(busy.message.contains("先结束当前回合"));
    let mut idle = state.store.get_session(&session.id).await.unwrap().unwrap();
    idle.status = SessionStatus::WaitingInput;
    state.store.save_session(&idle).await.unwrap();
    for value in ["full-access", "accept-edits", "default"] {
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
    let launch_only = dispatch(
        &state,
        "session.configureAcpOption",
        Some(json!({
            "sessionId": session.id,
            "configId": "dsh-launch-permission",
            "value": "read-only",
        })),
    )
    .await
    .unwrap_err();
    assert!(launch_only.message.contains("仅能在新建会话时选择"));

    let switched_value = dispatch(
        &state,
        "agent.update",
        Some(json!({ "agentId": agent.id, "runtime": "codex", "model": "gpt-5" })),
    )
    .await
    .unwrap();
    assert!(switched_value.get("dshPermissionMode").is_none());
    assert!(switched_value.get("defaultPermissionMode").is_none());
    let switched: Agent = serde_json::from_value(switched_value).unwrap();
    assert_eq!(switched.default_permission_mode, None);
    assert_eq!(switched.dsh_permission_mode, None);
    assert_eq!(switched.effective_default_permission_mode(), None);
    cleanup(state).await;
}

#[tokio::test]
async fn native_full_access_is_launch_only_and_not_inherited() {
    let state = fixture().await;
    let (_, membership) = team(&state, "AG", vec![]).await;
    let mut agent =
        service::default_agent(RuntimeKind::Antigravity, "gemini-4-neon", Effort::High, "AG");
    agent.permissions.can_write = true;
    agent.permissions.can_run_commands = true;
    agent.permissions.can_network = true;
    state.store.save_agent(&agent).await.unwrap();
    let launch_options = vec![
        AcpOptionSelection {
            config_id: "thought_level".into(),
            value: "high".into(),
        },
        AcpOptionSelection {
            config_id: "mode".into(),
            value: "native-full-access".into(),
        },
    ];
    assert!(crate::conversation_provider::validate_initial_acp_options(
        &agent,
        false,
        Some(&launch_options),
    )
    .is_ok());
    let legacy_full_access = vec![AcpOptionSelection {
        config_id: "tool-mode".into(),
        value: "full-access".into(),
    }];
    assert!(crate::conversation_provider::validate_initial_acp_options(
        &agent,
        false,
        Some(&legacy_full_access),
    )
    .is_ok());
    // Legacy Agent/group permission switches no longer gate launch options.
    let mut restricted = agent.clone();
    restricted.permissions.can_network = false;
    restricted.permissions.can_write = false;
    restricted.permissions.can_run_commands = false;
    assert!(crate::conversation_provider::validate_initial_acp_options(
        &restricted,
        false,
        Some(&launch_options),
    )
    .is_ok());
    assert!(crate::conversation_provider::validate_initial_acp_options(
        &agent,
        true,
        Some(&launch_options),
    )
    .is_err());
    let mut dsh = agent.clone();
    dsh.runtime = RuntimeKind::Dsh;
    assert!(crate::conversation_provider::validate_initial_acp_options(
        &dsh,
        false,
        Some(&launch_options),
    )
    .is_err());
    let wrong_config = vec![AcpOptionSelection {
        config_id: "tool-mode".into(),
        value: "native-full-access".into(),
    }];
    assert!(crate::conversation_provider::validate_initial_acp_options(
        &agent,
        false,
        Some(&wrong_config),
    )
    .is_err());
    let mixed = vec![
        AcpOptionSelection {
            config_id: "mode".into(),
            value: "native-full-access".into(),
        },
        AcpOptionSelection {
            config_id: "tool-mode".into(),
            value: "default".into(),
        },
    ];
    assert!(crate::conversation_provider::validate_initial_acp_options(
        &agent,
        false,
        Some(&mixed),
    )
    .is_err());

    let mut session = launch(
        &state,
        json!({"agentId": membership.agent_id, "temporaryWorkspace": true}),
    )
    .await
    .unwrap();
    state.runtime_manager.stop(&session.id).await.unwrap();
    session.agent_id = agent.id.clone();
    session.runtime = RuntimeKind::Antigravity;
    session.native_session_id = Some("native-ag".into());
    session.status = SessionStatus::Interrupted;
    session.acp_options = Some(launch_options.clone());
    state.store.save_session(&session).await.unwrap();
    append_composer(
        &state,
        &session.id,
        json!({"options": [{
            "id": "tool-mode", "category": "mode", "currentValue": "native-full-access",
            "choices": [{"value": "default"}, {"value": "native-full-access"}],
        }]}),
    )
    .await;

    let recovery = runtime_recovery_context(&state, &session).await.unwrap();
    assert_eq!(recovery.resume_session_id.as_deref(), Some("native-ag"));
    assert!(recovery
        .acp_options
        .iter()
        .any(|selection| selection.value == "native-full-access"));
    assert!(recovery
        .acp_options
        .iter()
        .any(|selection| selection.config_id == "thought_level"));

    let copy: Session = serde_json::from_value(
        dispatch(&state, "session.copy", Some(json!({"sessionId": session.id})))
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(
        copy.acp_options,
        Some(vec![AcpOptionSelection {
            config_id: "thought_level".into(),
            value: "high".into(),
        }])
    );

    let enter = dispatch(
        &state,
        "session.configureAcpOption",
        Some(json!({
            "sessionId": session.id,
            "configId": "tool-mode",
            "value": "native-full-access",
        })),
    )
    .await
    .unwrap_err();
    assert!(enter.message.contains("只能通过 mode"));
    let exit = dispatch(
        &state,
        "session.configureAcpOption",
        Some(json!({
            "sessionId": session.id,
            "configId": "tool-mode",
            "value": "default",
        })),
    )
    .await
    .unwrap_err();
    assert!(exit.message.contains("启动型完全访问"));
    cleanup(state).await;
}

#[tokio::test]
async fn composer_permission_events_cannot_grant_or_drop_launch_mode() {
    let state = fixture().await;
    let (_, membership) = team(&state, "AG", vec![]).await;
    let mut session = launch(
        &state,
        json!({"agentId": membership.agent_id, "temporaryWorkspace": true}),
    )
    .await
    .unwrap();
    state.runtime_manager.stop(&session.id).await.unwrap();
    session.runtime = RuntimeKind::Antigravity;
    session.native_session_id = Some("native-ag".into());
    session.status = SessionStatus::WaitingInput;
    session.acp_options = Some(vec![AcpOptionSelection {
        config_id: "mode".into(),
        value: "default".into(),
    }]);
    state.store.save_session(&session).await.unwrap();

    let mut event = SessionEvent::new(&session.id, 0, SessionEventKind::Status);
    event.data = Some(json!({"composer": {
        "permissionMode": "native-full-access",
        "permissionModeConfigId": "tool-mode",
        "options": [{
            "id": "tool-mode", "category": "mode",
            "choices": [{"value": "default"}, {"value": "native-full-access"}],
        }],
    }}));
    crate::events::record_locked(&state, &mut event, true)
        .await
        .unwrap();
    let saved = state.store.get_session(&session.id).await.unwrap().unwrap();
    assert!(saved
        .acp_options
        .as_ref()
        .unwrap()
        .iter()
        .all(|selection| selection.value != "native-full-access"));

    let mut authorized = saved;
    authorized.acp_options = Some(vec![
        AcpOptionSelection {
            config_id: "thought_level".into(),
            value: "high".into(),
        },
        AcpOptionSelection {
            config_id: "mode".into(),
            value: "native-full-access".into(),
        },
    ]);
    state.store.save_session(&authorized).await.unwrap();
    let mut ordinary_update = SessionEvent::new(&session.id, 0, SessionEventKind::Status);
    ordinary_update.data = Some(json!({"composer": {
        "permissionMode": "default",
        "permissionModeConfigId": "tool-mode",
        "options": [{
            "id": "tool-mode", "category": "mode",
            "choices": [{"value": "default"}, {"value": "accept-edits"}],
        }],
    }}));
    crate::events::record_locked(&state, &mut ordinary_update, true)
        .await
        .unwrap();
    let saved = state.store.get_session(&session.id).await.unwrap().unwrap();
    let selections = saved.acp_options.as_ref().unwrap();
    assert!(selections.iter().any(|selection| {
        selection.config_id == "mode" && selection.value == "native-full-access"
    }));
    assert!(selections
        .iter()
        .any(|selection| selection.config_id == "thought_level"));

    let mut fallback = SessionEvent::new(&session.id, 0, SessionEventKind::Notice);
    fallback.data = Some(json!({"acpPermissionFallback": {
        "requestedMode": "native-full-access",
        "effectiveMode": "default",
        "reason": "restricted",
    }}));
    crate::events::record_locked(&state, &mut fallback, false)
        .await
        .unwrap();
    let downgraded = state.store.get_session(&session.id).await.unwrap().unwrap();
    let selections = downgraded.acp_options.as_ref().unwrap();
    assert!(selections
        .iter()
        .all(|selection| selection.value != "native-full-access"));
    assert!(selections
        .iter()
        .any(|selection| selection.config_id == "mode" && selection.value == "default"));
    assert!(selections
        .iter()
        .any(|selection| selection.config_id == "thought_level" && selection.value == "high"));

    let mut legacy = downgraded;
    legacy.acp_options = Some(vec![AcpOptionSelection {
        config_id: "thought_level".into(),
        value: "high".into(),
    }]);
    state.store.save_session(&legacy).await.unwrap();
    let mut legacy_event = SessionEvent::new(&session.id, 0, SessionEventKind::Status);
    legacy_event.data = Some(json!({"composer": {
        "permissionMode": "full-access",
        "permissionModeConfigId": "tool-mode",
        "options": [{
            "id": "tool-mode", "category": "mode",
            "choices": [{"value": "default"}, {"value": "full-access"}],
        }],
    }}));
    crate::events::record_locked(&state, &mut legacy_event, true)
        .await
        .unwrap();
    let saved = state.store.get_session(&session.id).await.unwrap().unwrap();
    let selections = saved.acp_options.unwrap();
    assert!(selections.iter().any(|selection| {
        selection.config_id == "tool-mode" && selection.value == "full-access"
    }));
    assert!(selections
        .iter()
        .all(|selection| selection.value != "native-full-access"));

    let mut fallback_id = SessionEvent::new(&session.id, 0, SessionEventKind::Status);
    fallback_id.data = Some(json!({"composer": {
        "permissionMode": "accept-edits",
        "options": [{
            "id": "tool-mode", "category": "mode",
            "choices": [{"value": "default"}, {"value": "accept-edits"}],
        }],
    }}));
    crate::events::record_locked(&state, &mut fallback_id, true)
        .await
        .unwrap();
    let saved = state.store.get_session(&session.id).await.unwrap().unwrap();
    assert!(saved.acp_options.unwrap().iter().any(|selection| {
        selection.config_id == "tool-mode" && selection.value == "accept-edits"
    }));
    cleanup(state).await;
}

#[tokio::test]
async fn composer_reported_safe_mode_replaces_saved_legacy_full_access() {
    let state = fixture().await;
    let (_, membership) = team(&state, "AG", vec![]).await;
    let mut session = launch(
        &state,
        json!({"agentId": membership.agent_id, "temporaryWorkspace": true}),
    )
    .await
    .unwrap();
    state.runtime_manager.stop(&session.id).await.unwrap();
    session.runtime = RuntimeKind::Antigravity;
    session.native_session_id = Some("native-ag".into());
    session.status = SessionStatus::Interrupted;
    session.acp_options = Some(vec![
        AcpOptionSelection {
            config_id: "mode".into(),
            value: "full-access".into(),
        },
        AcpOptionSelection {
            config_id: "thought_level".into(),
            value: "high".into(),
        },
    ]);
    state.store.save_session(&session).await.unwrap();

    // The provider's composer report persists the safe mode before any fallback notice.
    let mut composer = SessionEvent::new(&session.id, 0, SessionEventKind::Status);
    composer.data = Some(json!({"composer": {
        "permissionMode": "default",
        "permissionModeConfigId": "mode",
        "options": [{
            "id": "mode", "category": "mode", "currentValue": "default",
            "choices": [
                {"value": "default"}, {"value": "accept-edits"},
                {"value": "auto"}, {"value": "plan"},
            ],
        }],
    }}));
    crate::events::record_locked(&state, &mut composer, true)
        .await
        .unwrap();
    let saved = state.store.get_session(&session.id).await.unwrap().unwrap();
    let selections = saved.acp_options.as_ref().unwrap();
    assert!(selections
        .iter()
        .any(|selection| selection.config_id == "mode" && selection.value == "default"));
    assert!(selections
        .iter()
        .any(|selection| selection.config_id == "thought_level" && selection.value == "high"));
    assert!(selections
        .iter()
        .all(|selection| selection.value != "full-access"));

    // A legacy fallback notice is informational; composer state owns persistence.
    let before = saved.acp_options.clone();
    let mut notice = SessionEvent::new(&session.id, 0, SessionEventKind::Notice);
    notice.data = Some(json!({"acpPermissionFallback": {
        "requestedMode": "full-access",
        "effectiveMode": "default",
        "reason": "unavailable",
        "runtime": "antigravity",
        "configId": "mode",
        "saved": true,
        "confirmed": true,
    }}));
    crate::events::record_locked(&state, &mut notice, false)
        .await
        .unwrap();
    let saved = state.store.get_session(&session.id).await.unwrap().unwrap();
    assert_eq!(saved.acp_options, before);
    cleanup(state).await;
}

#[tokio::test]
async fn catalog_cache_key_is_independent_of_agent_and_group_defaults() {
    let state = fixture().await;
    let (mut group, membership) = team(&state, "Cache", vec![]).await;
    let scope = crate::conversation_provider::resolve_session_scope(
        &state,
        crate::conversation_provider::SessionScopeParams {
            agent_id: Some(&membership.agent_id),
            group_id: Some(&group.id),
            temporary_workspace: Some(true),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let before =
        crate::conversation_provider::catalog_cache_key(&state, &scope.agent, &Default::default()).await;
    group.permissions.can_write = false;
    state.store.save_group(&group).await.unwrap();
    let scope_after = crate::conversation_provider::resolve_session_scope(
        &state,
        crate::conversation_provider::SessionScopeParams {
            agent_id: Some(&membership.agent_id),
            group_id: Some(&group.id),
            temporary_workspace: Some(true),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let after = crate::conversation_provider::catalog_cache_key(&state, &scope_after.agent, &Default::default()).await;
    assert_eq!(before, after);
    assert!(scope_after.agent.permissions.can_write);

    let mut agent = state
        .store
        .get_agent(&membership.agent_id)
        .await
        .unwrap()
        .unwrap();
    agent.default_permission_mode = Some("future-mode".into());
    agent.updated_at = Utc::now();
    state.store.save_agent(&agent).await.unwrap();
    let scope_after_agent = crate::conversation_provider::resolve_session_scope(
        &state,
        crate::conversation_provider::SessionScopeParams {
            agent_id: Some(&membership.agent_id),
            group_id: Some(&group.id),
            temporary_workspace: Some(true),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let after_agent = crate::conversation_provider::catalog_cache_key(&state, &scope_after_agent.agent, &Default::default()).await;
    assert_eq!(before, after_agent);
    let mut other = scope_after_agent.agent;
    other.runtime = RuntimeKind::Codex;
    let default = crate::conversation_provider::catalog_cache_key(&state, &other, &Default::default()).await;
    other.codex_account_id = Some("separate".into());
    assert_ne!(default, crate::conversation_provider::catalog_cache_key(&state, &other, &Default::default()).await);
    cleanup(state).await;
}

#[cfg(unix)]
#[tokio::test]
async fn active_acp_mode_updates_confirm_choices_without_legacy_permission_switches() {
    exercise_active_permissions(RuntimeKind::Antigravity, None).await;
}

#[cfg(unix)]
#[tokio::test]
async fn legacy_permission_switches_do_not_reset_claude_mode_on_direct_or_queued_turns() {
    for queued in [false, true] {
        exercise_active_permissions(RuntimeKind::Claude, Some(queued)).await;
    }
}

#[cfg(unix)]
async fn exercise_active_permissions(kind: RuntimeKind, tighten_before_send: Option<bool>) {
    use agenta_protocol::{GroupPermissions, ModelInfo, RuntimeCapabilities, RuntimeInfo};
    use std::os::unix::fs::PermissionsExt;

    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let bin = state.home.join("antigravity-acp");
    let script = r#"#!/usr/bin/env python3
import json, sys, pathlib

model = "gemini-4-neon"
mode = "default"
effort = "high"

def selector(config_id, category, current, choices):
    return {"id": config_id, "category": category, "type": "select", "currentValue": current,
            "options": [{"value": v, "name": v} for v in choices]}

def options():
    return [
        selector("model", "model", model, ["gemini-4-neon"]),
        selector("tool-mode", "mode", mode, ["default", "accept-edits", "auto", "plan", "review"]),
        selector("thought_level", "thought_level", effort, ["low", "high"]),
    ]

for line in sys.stdin:
    req = json.loads(line)
    rid = req.get("id")
    method = req.get("method")
    if method == "initialize":
        result = {"protocolVersion": 1, "agentCapabilities": {"sessionCapabilities": {"resume": {}}}}
    elif method in ("session/new", "session/resume"):
        if method == "session/resume":
            mode = "accept-edits"
        result = {"sessionId": "ag-native-active", "configOptions": options()}
    elif method == "session/set_config_option":
        cid, val = req["params"]["configId"], req["params"]["value"]
        if cid == "model" and val == "gemini-4-neon":
            pass
        elif cid == "tool-mode" and val in ("default", "accept-edits", "auto", "plan"):
            mode = val
        elif cid == "tool-mode" and val == "review":
            pass
        elif cid == "thought_level" and val in ("low", "high"):
            effort = val
        else:
            print(json.dumps({"id": rid, "error": {"code": -32602, "message": "unsupported option"}}), flush=True)
            continue
        result = {"configOptions": options()}
    elif method == "session/prompt":
        with pathlib.Path(__file__).with_suffix(".modes").open("a") as log:
            print(mode, file=log)
        gate = pathlib.Path(__file__).with_suffix(".gate")
        if gate.exists():
            import socket
            with socket.create_connection(("127.0.0.1", int(gate.read_text())), timeout=5) as sock:
                sock.recv(1)
        print(json.dumps({"id": rid, "result": {"stopReason": "end_turn"}}), flush=True)
        continue
    elif method == "session/close":
        break
    else:
        print(json.dumps({"id": rid, "error": {"code": -32601, "message": "method not found"}}), flush=True)
        continue
    print(json.dumps({"id": rid, "result": result}), flush=True)
"#;
    tokio::fs::write(&bin, script).await.unwrap();
    tokio::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o700))
        .await
        .unwrap();
    dispatch(
        &state,
        "settings.update",
        Some(json!({"runtimeConfig": {(kind.as_str()): {"binaryPath": bin}}})),
    )
    .await
    .unwrap();
    *state.runtimes.write().await = vec![RuntimeInfo {
        protocol_diagnostics: Vec::new(),
        enabled: true,
        install_source: None,
        update_capability: None,
        permission_mode_option: None,
        probe_duration_ms: None,
        diagnostic_error: None,
        account_label: None,
        checked_at: Some(chrono::Utc::now()),
        model_source: None,
        kind,
        name: "Antigravity".into(),
        available: true,
        logged_in: true,
        auth_status: Some(agenta_protocol::RuntimeAuthStatus::Authenticated),
        adapter_ready: true,
        path: Some(bin.to_string_lossy().into_owned()),
        version: None,
        detail: String::new(),
        models: vec![ModelInfo {
            custom: false,
            id: "gemini-4-neon".into(),
            name: "Gemini 4 Neon".into(),
            description: String::new(),
            is_default: true,
            efforts: vec!["low".into(), "high".into()],
            default_effort: Some("high".into()),
            codex_fast: false,
        }],
        capabilities: RuntimeCapabilities::default(),
    }];

    let mut agent =
        service::default_agent(kind, "gemini-4-neon", Effort::High, "AG");
    agent.permissions.can_write = true;
    agent.permissions.can_run_commands = true;
    agent.permissions.can_network = true;
    state.store.save_agent(&agent).await.unwrap();
    let mut group = service::default_group(&agent.id);
    group.permissions = GroupPermissions::default();
    state.store.save_group(&group).await.unwrap();
    state
        .store
        .save_membership(&service::default_membership(&agent.id, &group.id))
        .await
        .unwrap();
    let mut updates = state.broadcast_tx.subscribe();
    let created = launch(
        &state,
        json!({
            "agentId": agent.id,
            "groupId": group.id,
            "temporaryWorkspace": true,
            "initialPrompt": "hello",
        }),
    )
    .await
    .unwrap();
    let session = wait_for_input(&mut updates, &created.id).await;

    let updated: Session = serde_json::from_value(
        dispatch(
            &state,
            "session.configureAcpOption",
            Some(json!({
                "sessionId": session.id,
                "configId": "tool-mode",
                "value": "accept-edits",
            })),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    assert!(updated.acp_options.as_ref().unwrap().iter().any(|selection| {
        selection.config_id == "tool-mode" && selection.value == "accept-edits"
    }));

    if let Some(queued) = tighten_before_send {
        assert!(state.runtime_manager.is_running(&session.id).await);
        if queued {
            // Hold the current turn so the queued follow-up arrives while it is
            // still running. Legacy permission switches must not block or reset
            // the native mode when the queue drains.
            let gate = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let path = bin.with_extension("gate");
            tokio::fs::write(&path, gate.local_addr().unwrap().port().to_string())
                .await
                .unwrap();
            dispatch(
                &state,
                "session.send",
                Some(json!({"sessionId": session.id, "text": "hold"})),
            )
            .await
            .unwrap();
            let (stream, _) =
                tokio::time::timeout(std::time::Duration::from_secs(5), gate.accept())
                    .await
                    .unwrap()
                    .unwrap();
            tokio::fs::remove_file(path).await.unwrap();
            dispatch(
                &state,
                "session.queueAdd",
                Some(json!({
                    "sessionId": session.id, "text": "queued",
                })),
            )
            .await
            .unwrap();
            group.permissions.can_run_commands = false;
            state.store.save_group(&group).await.unwrap();
            agent.permissions.can_run_commands = false;
            state.store.save_agent(&agent).await.unwrap();
            drop(stream);
            let resumed = tokio::time::timeout(std::time::Duration::from_secs(5), async {
                loop {
                    let log = tokio::fs::read_to_string(bin.with_extension("modes"))
                        .await
                        .unwrap_or_default();
                    let queue = crate::conversation_queue::list(&state, &session.id)
                        .await
                        .unwrap();
                    let saved = state.store.get_session(&session.id).await.unwrap().unwrap();
                    if log.lines().count() >= 3
                        && queue.messages.is_empty()
                        && saved.status == SessionStatus::WaitingInput
                    {
                        break saved;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                }
            })
            .await
            .unwrap();
            assert_eq!(resumed.native_session_id, session.native_session_id);
            assert!(
                resumed.acp_options.iter().flatten().any(|option| {
                    option.config_id == "tool-mode" && option.value == "accept-edits"
                }),
                "saved mode after legacy permission switches: {:?}",
                resumed.acp_options
            );
            assert_eq!(
                tokio::fs::read_to_string(bin.with_extension("modes"))
                    .await
                    .unwrap(),
                "default\naccept-edits\naccept-edits\n"
            );
        } else {
            let mut updates = state.broadcast_tx.subscribe();
            agent.permissions.can_run_commands = false;
            group.permissions.can_run_commands = false;
            state.store.save_agent(&agent).await.unwrap();
            state.store.save_group(&group).await.unwrap();
            dispatch(
                &state,
                "session.send",
                Some(json!({"sessionId": session.id, "text": "direct"})),
            )
            .await
            .unwrap();
            let resumed = wait_for_input(&mut updates, &session.id).await;
            assert_eq!(resumed.native_session_id, session.native_session_id);
            assert!(
                resumed.acp_options.iter().flatten().any(|option| {
                    option.config_id == "tool-mode" && option.value == "accept-edits"
                }),
                "saved mode after legacy permission switches: {:?}",
                resumed.acp_options
            );
            assert_eq!(
                tokio::fs::read_to_string(bin.with_extension("modes"))
                    .await
                    .unwrap(),
                "default\naccept-edits\n"
            );
        }
        consumer.abort();
        cleanup(state).await;
        return;
    }

    let mut tight = state.store.get_group(&group.id).await.unwrap().unwrap();
    tight.permissions.can_write = false;
    state.store.save_group(&tight).await.unwrap();
    for value in ["auto", "accept-edits"] {
        let updated: Session = serde_json::from_value(
            dispatch(
                &state,
                "session.configureAcpOption",
                Some(json!({
                    "sessionId": session.id,
                    "configId": "tool-mode",
                    "value": value,
                })),
            )
            .await
            .unwrap(),
        )
        .unwrap();
        assert!(
            updated
                .acp_options
                .as_ref()
                .unwrap()
                .iter()
                .any(|selection| {
                    selection.config_id == "tool-mode" && selection.value == value
                }),
            "mode {value} should persist despite legacy permission switches"
        );
    }

    tight.permissions.can_write = true;
    tight.permissions.can_network = false;
    state.store.save_group(&tight).await.unwrap();
    let updated: Session = serde_json::from_value(
        dispatch(
            &state,
            "session.configureAcpOption",
            Some(json!({
                "sessionId": session.id,
                "configId": "tool-mode",
                "value": "auto",
            })),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    assert!(updated
        .acp_options
        .as_ref()
        .unwrap()
        .iter()
        .any(|selection| { selection.config_id == "tool-mode" && selection.value == "auto" }));
    tight.permissions.can_network = true;
    state.store.save_group(&tight).await.unwrap();

    let unconfirmed = dispatch(
        &state,
        "session.configureAcpOption",
        Some(json!({
            "sessionId": session.id,
            "configId": "tool-mode",
            "value": "review",
        })),
    )
    .await
    .unwrap_err();
    assert!(unconfirmed.message.contains("未确认") || unconfirmed.message.contains("未提供"));
    let saved = state.store.get_session(&session.id).await.unwrap().unwrap();
    assert!(saved
        .acp_options
        .as_ref()
        .unwrap()
        .iter()
        .all(|selection| { selection.value != "review" }));
    assert!(saved
        .acp_options
        .as_ref()
        .unwrap()
        .iter()
        .any(|selection| { selection.config_id == "tool-mode" && selection.value == "auto" }));

    let updated: Session = serde_json::from_value(
        dispatch(
            &state,
            "session.configureAcpOption",
            Some(json!({
                "sessionId": session.id,
                "configId": "thought_level",
                "value": "low",
            })),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    let selections = updated.acp_options.unwrap();
    assert!(selections
        .iter()
        .any(|selection| { selection.config_id == "tool-mode" && selection.value == "auto" }));
    assert!(selections
        .iter()
        .any(|selection| selection.config_id == "thought_level" && selection.value == "low"));

    let launch_only = dispatch(
        &state,
        "session.configureAcpOption",
        Some(json!({
            "sessionId": session.id,
            "configId": "tool-mode",
            "value": "native-full-access",
        })),
    )
    .await
    .unwrap_err();
    assert!(launch_only.message.contains("只能通过 mode"));

    consumer.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn latest_reported_composer_mode_choices_win_over_older_events() {
    let state = fixture().await;
    let (_, membership) = team(&state, "Antigravity", Vec::new()).await;
    let mut agent = state.store.get_agent(&membership.agent_id).await.unwrap().unwrap();
    agent.permissions.can_write = true;
    agent.permissions.can_run_commands = true;
    agent.permissions.can_network = true;
    state.store.save_agent(&agent).await.unwrap();
    let mut session = launch(
        &state,
        json!({"agentId": membership.agent_id, "temporaryWorkspace": true}),
    )
    .await
    .unwrap();
    state.runtime_manager.stop(&session.id).await.unwrap();
    session.runtime = RuntimeKind::Antigravity;
    session.status = SessionStatus::Interrupted;
    session.acp_options = None;
    state.store.save_session(&session).await.unwrap();
    append_composer(&state, &session.id, json!({"options": [{
        "id": "tool-mode", "category": "mode", "currentValue": "default",
        "choices": [{"value": "default"}, {"value": "auto"}],
    }]})).await;
    append_composer(&state, &session.id, json!({"options": [{
        "id": "tool-mode", "category": "mode", "currentValue": "default",
        "choices": [{"value": "default"}, {"value": "plan"}],
    }]})).await;
    let stale = dispatch(
        &state,
        "session.configureAcpOption",
        Some(json!({
            "sessionId": session.id,
            "configId": "tool-mode",
            "value": "auto",
        })),
    )
    .await
    .unwrap_err();
    assert!(stale.message.contains("不支持"));
    let updated: Session = serde_json::from_value(
        dispatch(
            &state,
            "session.configureAcpOption",
            Some(json!({
                "sessionId": session.id,
                "configId": "tool-mode",
                "value": "plan",
            })),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    assert!(updated.acp_options.unwrap().iter().any(|selection| {
        selection.config_id == "tool-mode" && selection.value == "plan"
    }));
    cleanup(state).await;
}

#[cfg(unix)]
mod native_antigravity {
    use super::*;
    use agenta_protocol::RuntimeInfo;
    use std::os::unix::fs::PermissionsExt;
    use std::path::{Path, PathBuf};

    const NATIVE_ID: &str = "ag-native-reconnect";

    struct Fixture {
        agent_id: String,
        group_id: String,
        dir: PathBuf,
        log: PathBuf,
    }

    impl Fixture {
        fn marker(&self, name: &str) -> PathBuf {
            self.dir.join(name)
        }
    }

    async fn setup() -> (AppState, Fixture, tokio::task::JoinHandle<()>) {
        let (state, events) = fixture_with_events().await;
        let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
        let dir = state.home.join("native-antigravity");
        tokio::fs::create_dir_all(&dir).await.unwrap();
        let (bin, log) = (dir.join("antigravity"), dir.join("events.jsonl"));
        let script = r#"#!/usr/bin/env python3
import json, os, sys
BASE = os.path.dirname(os.path.abspath(__file__))
LOG = os.path.join(BASE, "events.jsonl")
NATIVE_ID = "__NATIVE_ID__"
MODES, EFFORTS = ("default", "accept-edits", "auto", "plan"), ("low", "high")
model, effort, mode = "gemini-4-neon", "high", "default"
def log(event, **fields):
    with open(LOG, "a") as f:
        f.write(json.dumps({"event": event, "pid": os.getpid(), **fields}) + "\n")
def send(value):
    print(json.dumps(value), flush=True)
def marker(name):
    return os.path.exists(os.path.join(BASE, name))
def options():
    rows = [("mode", mode, MODES), ("thought_level", effort, EFFORTS),
            ("model", model, ("gemini-4-neon",))]
    return [{"id": cid, "category": cid, "type": "select", "currentValue": cur,
             "options": [{"value": v, "name": v} for v in vals]} for cid, cur, vals in rows]
args = sys.argv[1:]
if "--help" in args:
    flag = True
    print("  --dangerously-skip-permissions    Skip prompts" if flag else "Usage: antigravity acp")
    log("help", args=args, supported=flag)
    sys.exit(0)
log("start", args=args)
for line in sys.stdin:
    if not line.strip(): continue
    req = json.loads(line)
    method, rid, params = req.get("method"), req.get("id"), req.get("params", {})
    log("request", method=method, **{k: params[k] for k in ("sessionId", "configId", "value") if k in params})
    if method == "initialize":
        caps = {"sessionCapabilities": {"resume": {}}} if not marker("no-resume") else {}
        result = {"protocolVersion": 1, "agentCapabilities": caps}
    elif method in ("session/new", "session/resume"):
        if method == "session/resume" and marker("fail-resume"):
            send({"id": rid, "error": {"code": -32000, "message": "resume failed"}})
            sys.exit(0)
        result = {"sessionId": params.get("sessionId", NATIVE_ID), "configOptions": options()}
    elif method == "session/set_config_option":
        cid, val = params["configId"], params["value"]
        if cid == "mode" and val in MODES: mode = val
        elif cid == "thought_level" and val in EFFORTS: effort = val
        elif cid == "model" and val == "gemini-4-neon": model = val
        else:
            send({"id": rid, "error": {"code": -32602, "message": "unsupported option"}})
            continue
        result = {"configOptions": options()}
    elif method == "session/prompt":
        result = {"stopReason": "end_turn"}
    elif method == "session/close":
        break
    else:
        send({"id": rid, "error": {"code": -32601, "message": "method not found"}})
        continue
    send({"id": rid, "result": result})
"#
        .replace("__NATIVE_ID__", NATIVE_ID);
        tokio::fs::write(&bin, script).await.unwrap();
        tokio::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o700)).await.unwrap();
        let patch = json!({"runtimeConfig": {"antigravity": {"binaryPath": bin}}});
        dispatch(&state, "settings.update", Some(patch)).await.unwrap();
        let info: RuntimeInfo = serde_json::from_value(json!({
            "checkedAt": chrono::Utc::now(), "kind": "antigravity", "name": "Antigravity",
            "available": true, "loggedIn": true, "authStatus": "authenticated",
            "adapterReady": true, "path": bin, "detail": "",
            "models": [{"id": "gemini-4-neon", "name": "Gemini 4 Neon", "description": "",
                        "isDefault": true, "efforts": ["low", "high"], "defaultEffort": "high"}],
            "capabilities": {"streaming": true, "approvals": true, "interrupt": true,
                             "resume": false, "plan": true, "mcp": true, "images": false}
        }))
        .unwrap();
        *state.runtimes.write().await = vec![info];
        let mut agent = service::default_agent(RuntimeKind::Antigravity, "gemini-4-neon", Effort::High, "AG");
        agent.permissions.can_network = true;
        state.store.save_agent(&agent).await.unwrap();
        let group = service::default_group(&agent.id);
        state.store.save_group(&group).await.unwrap();
        state.store.save_membership(&service::default_membership(&agent.id, &group.id)).await.unwrap();
        // Seed the legacy Gemini directory so the native launcher never reads real ~/.gemini.
        let legacy = state.home.join("runtimes/antigravity").join(&agent.id);
        for dir in ["config", "skills", "antigravity-cli/skills", "antigravity/skills"] {
            tokio::fs::create_dir_all(legacy.join(dir)).await.unwrap();
        }
        for file in ["settings.json", "antigravity-cli/settings.json"] {
            tokio::fs::write(legacy.join(file), "{}").await.unwrap();
        }
        for root in ["antigravity-cli", "antigravity"] {
            for file in ["antigravity_state.pbtxt", "jetski_state.pbtxt", "installation_id"] {
                tokio::fs::write(legacy.join(root).join(file), "").await.unwrap();
            }
        }
        (state, Fixture { agent_id: agent.id, group_id: group.id, dir, log }, consumer)
    }

    async fn stored(state: &AppState, id: &str) -> Session {
        state.store.get_session(id).await.unwrap().unwrap()
    }

    async fn launch_native_session(state: &AppState, fixture: &Fixture, full_access: bool,
        updates: &mut broadcast::Receiver<ServerEvent>) -> Session {
        let mut acp_options = vec![json!({"configId": "thought_level", "value": "high"})];
        if full_access { acp_options.push(json!({"configId": "mode", "value": "native-full-access"})); }
        let params = json!({
            "agentId": fixture.agent_id, "groupId": fixture.group_id,
            "temporaryWorkspace": true, "initialPrompt": "hello", "acpOptions": acp_options,
        });
        let created = launch(state, params).await.unwrap();
        let ready = wait_for_input(updates, &created.id).await;
        assert_eq!(ready.native_session_id.as_deref(), Some(NATIVE_ID));
        ready
    }

    async fn configure_mode(state: &AppState, id: &str, config_id: &str, value: &str) -> Result<Session, RpcError> {
        let params = json!({"sessionId": id, "configId": config_id, "value": value});
        let updated = dispatch(state, "session.configureAcpOption", Some(params)).await?;
        Ok(serde_json::from_value(updated).unwrap())
    }

    async fn reject(state: &AppState, id: &str, value: &str) -> RpcError {
        configure_mode(state, id, "mode", value).await.unwrap_err()
    }

    async fn switch(state: &AppState, updates: &mut broadcast::Receiver<ServerEvent>,
        session: &Session, value: &str) -> Session {
        let updated = configure_mode(state, &session.id, "mode", value).await.unwrap();
        assert_eq!(updated.native_session_id.as_deref(), Some(NATIVE_ID));
        assert_mode(&updated, value);
        let ready = wait_for_native_session_event(updates, &session.id).await;
        assert_eq!(ready.status, SessionStatus::WaitingInput);
        assert_mode(&ready, value);
        assert!(state.runtime_manager.is_running(&session.id).await);
        ready
    }

    async fn wait_for_native_session_event(updates: &mut broadcast::Receiver<ServerEvent>, id: &str) -> Session {
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            let mut saw = false;
            loop {
                match updates.recv().await {
                    Ok(ServerEvent::SessionEvent { event }) if event.session_id == id
                        && event.data.as_ref().and_then(|d| d.get("nativeSessionId")).and_then(Value::as_str) == Some(NATIVE_ID) => saw = true,
                    Ok(ServerEvent::SessionUpserted { session }) if saw && session.id == id => return session,
                    Ok(_) | Err(broadcast::error::RecvError::Lagged(_)) => {}
                    Err(broadcast::error::RecvError::Closed) => panic!("broadcast closed"),
                }
            }
        }).await.unwrap()
    }

    async fn read_log(log: &Path) -> Vec<Value> {
        let text = tokio::fs::read_to_string(log).await.unwrap_or_default();
        text.lines().filter_map(|line| serde_json::from_str(line).ok()).collect()
    }

    fn starts(entries: &[Value]) -> Vec<&Value> {
        entries.iter().filter(|entry| entry["event"].as_str() == Some("start")).collect()
    }

    fn has_flag(start: &Value) -> bool {
        start["args"].as_array().is_some_and(|args| {
            args.iter().any(|arg| arg.as_str() == Some("--dangerously-skip-permissions"))
        })
    }

    fn requests_for<'a>(entries: &'a [Value], start: &Value) -> Vec<&'a Value> {
        let pid = start["pid"].as_u64().unwrap();
        entries.iter().filter(|entry| entry["event"].as_str() == Some("request") && entry["pid"].as_u64() == Some(pid)).collect()
    }

    fn prompt_count(entries: &[Value]) -> usize {
        entries.iter().filter(|entry| entry["method"].as_str() == Some("session/prompt")).count()
    }

    fn assert_reconnect(log: &[Value], index: usize, flag: bool, mode: Option<&str>) {
        let starts = starts(log);
        let start = starts.get(index).unwrap_or_else(|| panic!("missing reconnect: {log:?}"));
        assert_eq!(has_flag(start), flag, "{start}");
        let requests = requests_for(log, start);
        assert!(requests.iter().any(|r| r["method"].as_str() == Some("session/resume")
            && r["sessionId"].as_str() == Some(NATIVE_ID)), "{requests:?}");
        assert!(requests.iter().all(|r| !matches!(r["method"].as_str(), Some("session/new" | "session/prompt"))), "{requests:?}");
        if let Some(mode) = mode {
            assert!(requests.iter().any(|r| r["method"].as_str() == Some("session/set_config_option")
                && r["configId"].as_str() == Some("mode") && r["value"].as_str() == Some(mode)), "{requests:?}");
        }
    }

    fn assert_mode(session: &Session, expected: &str) {
        let options = session.acp_options.as_ref().expect("ACP options missing");
        assert!(options.iter().any(|s| s.config_id == "mode" && s.value == expected), "{options:?}");
        assert!(options.iter().any(|s| s.config_id == "thought_level" && s.value == "high"), "{options:?}");
        let launch = options.iter().filter(|s| s.value == "native-full-access").count();
        assert_eq!(launch, usize::from(expected == "native-full-access"));
    }

    async fn mark_state(state: &AppState, id: &str, status: SessionStatus, turn: Option<&str>, pending: bool) {
        let mut session = stored(state, id).await;
        session.status = status;
        session.turn_id = turn.map(str::to_owned);
        session.pending_approval = pending.then(|| Box::new(ApprovalRequest {
            id: "pending-approval".into(), session_id: id.to_owned(), kind: ApprovalKind::Other,
            title: "Pending tool".into(), detail: String::new(), command: None, cwd: None,
            options: vec![], elicitation: None, created_at: Utc::now(),
        }));
        state.store.save_session(&session).await.unwrap();
    }

    async fn assert_rejected(state: &AppState, fixture: &Fixture, id: &str, value: &str,
        needle: &str, options: &Option<Vec<AcpOptionSelection>>, start_count: usize) {
        let rejected = reject(state, id, value).await;
        assert_eq!(rejected.code, -32009);
        assert!(rejected.message.contains(needle), "{}", rejected.message);
        assert!(state.runtime_manager.is_running(id).await);
        assert_eq!(&stored(state, id).await.acp_options, options);
        assert_eq!(starts(&read_log(&fixture.log).await).len(), start_count);
    }

    async fn assert_blocked(state: &AppState, fixture: &Fixture, id: &str, value: &str,
        options: &Option<Vec<AcpOptionSelection>>, start_count: usize) {
        for (status, turn, pending) in [
            (SessionStatus::Running, Some("active-turn"), false),
            (SessionStatus::WaitingApproval, Some("active-turn"), true),
        ] {
            mark_state(state, id, status, turn, pending).await;
            assert_rejected(state, fixture, id, value, "", options, start_count).await;
            let saved = stored(state, id).await;
            assert_eq!(saved.status, status);
            assert_eq!(saved.turn_id.as_deref(), turn);
            assert_eq!(saved.pending_approval.is_some(), pending);
        }
    }

    async fn set_group_network(state: &AppState, group_id: &str, allowed: bool) {
        let mut group = state.store.get_group(group_id).await.unwrap().unwrap();
        group.permissions.can_network = allowed;
        state.store.save_group(&group).await.unwrap();
    }

    #[tokio::test]
    async fn antigravity_native_full_access_switches_in_place() {
        let (state, fixture, consumer) = setup().await;
        let mut updates = state.broadcast_tx.subscribe();
        let session = launch_native_session(&state, &fixture, false, &mut updates).await;
        assert_mode(&session, "default");
        let mut switches = state.broadcast_tx.subscribe();
        for (index, (value, flag, mode)) in [
            (1, ("native-full-access", true, None)),
            (2, ("default", false, Some("default"))),
            (3, ("native-full-access", true, None)),
            (4, ("auto", false, Some("auto"))),
        ] {
            switch(&state, &mut switches, &session, value).await;
            assert_reconnect(&read_log(&fixture.log).await, index, flag, mode);
        }
        let log = read_log(&fixture.log).await;
        assert_eq!(starts(&log).len(), 5);
        assert_eq!(prompt_count(&log), 1);
        let saved = stored(&state, &session.id).await;
        assert_eq!(saved.native_session_id.as_deref(), Some(NATIVE_ID));
        assert_mode(&saved, "auto");
        consumer.abort();
        cleanup(state).await;
    }

    #[tokio::test]
    async fn antigravity_native_full_access_switch_does_not_stop_busy_or_pending_session() {
        let (state, fixture, consumer) = setup().await;
        let mut updates = state.broadcast_tx.subscribe();
        let session = launch_native_session(&state, &fixture, false, &mut updates).await;
        let mut switches = state.broadcast_tx.subscribe();
        let original = stored(&state, &session.id).await.acp_options;
        assert_blocked(&state, &fixture, &session.id, "native-full-access", &original, 1).await;
        mark_state(&state, &session.id, SessionStatus::WaitingInput, None, false).await;
        switch(&state, &mut switches, &session, "native-full-access").await;
        let launch = stored(&state, &session.id).await.acp_options;
        assert_blocked(&state, &fixture, &session.id, "default", &launch, 2).await;
        mark_state(&state, &session.id, SessionStatus::WaitingInput, None, false).await;
        switch(&state, &mut switches, &session, "default").await;
        consumer.abort();
        cleanup(state).await;
    }

    #[tokio::test]
    async fn antigravity_native_full_access_reconnect_failure_preserves_saved_mode() {
        for (initial, target, flag) in [(false, "native-full-access", true), (true, "default", false)] {
            let (state, fixture, consumer) = setup().await;
            let mut updates = state.broadcast_tx.subscribe();
            let session = launch_native_session(&state, &fixture, initial, &mut updates).await;
            let before = stored(&state, &session.id).await;
            assert_mode(&before, if initial { "native-full-access" } else { "default" });
            tokio::fs::write(fixture.marker("fail-resume"), b"1").await.unwrap();
            let rejected = reject(&state, &session.id, target).await;
            assert_eq!(rejected.code, -32009);
            assert!(rejected.message.contains("切换权限模式失败"), "{}", rejected.message);
            let saved = stored(&state, &session.id).await;
            assert_eq!((saved.acp_options, saved.status, saved.native_session_id),
                (before.acp_options, before.status, before.native_session_id));
            let log = read_log(&fixture.log).await;
            assert_reconnect(&log, 1, flag, None);
            assert_eq!(starts(&log).len(), 2);
            assert_eq!(prompt_count(&log), 1);
            consumer.abort();
            cleanup(state).await;
        }
    }

    #[tokio::test]
    async fn antigravity_native_full_access_keeps_guards_without_permission_switches() {
        let (state, fixture, consumer) = setup().await;
        let mut updates = state.broadcast_tx.subscribe();
        let session = launch_native_session(&state, &fixture, false, &mut updates).await;
        let mut switches = state.broadcast_tx.subscribe();
        let before = stored(&state, &session.id).await;

        let mut missing = before.clone();
        missing.native_session_id = None;
        state.store.save_session(&missing).await.unwrap();
        assert_rejected(
            &state,
            &fixture,
            &session.id,
            "native-full-access",
            "可恢复的原生会话",
            &before.acp_options,
            1,
        )
        .await;
        state.store.save_session(&before).await.unwrap();

        // Help flags are capabilities of an executable version. Simulate
        // replacing the CLI in place, leaving the live session untouched.
        let binary = fixture.marker("antigravity");
        let supported = tokio::fs::read_to_string(&binary).await.unwrap();
        let unsupported = supported.replace("flag = True", "flag = False");
        assert_ne!(supported.len(), unsupported.len());
        tokio::fs::write(&binary, unsupported).await.unwrap();
        assert_rejected(
            &state,
            &fixture,
            &session.id,
            "native-full-access",
            "不支持",
            &before.acp_options,
            1,
        )
        .await;
        tokio::fs::write(&binary, supported).await.unwrap();

        // Legacy group/Agent permission switches no longer block native full access.
        set_group_network(&state, &fixture.group_id, false).await;
        switch(&state, &mut switches, &session, "native-full-access").await;
        let launch = stored(&state, &session.id).await.acp_options;
        let rejected = reject(&state, &session.id, "unsupported-mode").await;
        assert_eq!(rejected.code, -32009);
        assert!(
            rejected.message.contains("不支持所选权限模式"),
            "{}",
            rejected.message
        );
        assert!(state.runtime_manager.is_running(&session.id).await);
        assert_eq!(stored(&state, &session.id).await.acp_options, launch);
        assert_eq!(starts(&read_log(&fixture.log).await).len(), 2);
        set_group_network(&state, &fixture.group_id, true).await;
        switch(&state, &mut switches, &session, "default").await;
        assert_reconnect(&read_log(&fixture.log).await, 2, false, Some("default"));

        tokio::fs::write(fixture.marker("no-resume"), b"1")
            .await
            .unwrap();
        let rejected = reject(&state, &session.id, "native-full-access").await;
        assert_eq!(rejected.code, -32009);
        assert!(
            rejected.message.contains("恢复能力"),
            "{}",
            rejected.message
        );
        let saved = stored(&state, &session.id).await;
        assert_eq!(
            (saved.acp_options, saved.status, saved.native_session_id),
            (before.acp_options, before.status, before.native_session_id)
        );
        let log = read_log(&fixture.log).await;
        let starts = starts(&log);
        assert_eq!(starts.len(), 4);
        assert!(has_flag(starts[3]), "{}", starts[3]);
        assert!(requests_for(&log, starts[3])
            .iter()
            .all(|r| !matches!(r["method"].as_str(), Some("session/new" | "session/prompt"))));
        assert_eq!(prompt_count(&log), 1);
        consumer.abort();
        cleanup(state).await;
    }

    async fn dormant_fixture() -> (AppState, Fixture, Session) {
        let (state, fixture, consumer) = setup().await;
        // Stop the live event writer before seeding history. Delayed Fake events
        // must not overwrite the dormant session after it has been saved.
        consumer.abort();
        let _ = consumer.await;
        let (_, membership) = team(&state, "Hibernated", Vec::new()).await;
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
        sqlx::query("DELETE FROM session_events WHERE session_id = ?")
            .bind(&session.id)
            .execute(state.store.pool())
            .await
            .unwrap();
        assert!(state
            .store
            .list_events(&session.id, None)
            .await
            .unwrap()
            .is_empty());
        session.agent_id = fixture.agent_id.clone();
        session.group_id = Some(fixture.group_id.clone());
        session.membership_id = None;
        session.runtime = RuntimeKind::Antigravity;
        session.native_session_id = Some(NATIVE_ID.into());
        session.status = SessionStatus::Interrupted;
        session.turn_id = None;
        session.pending_approval = None;
        session.event_count = 0;
        session.last_event_at = None;
        session.acp_options = None;
        state.store.save_session(&session).await.unwrap();
        (state, fixture, session)
    }

    #[tokio::test]
    async fn antigravity_hibernated_session_without_snapshot_can_save_native_full_access() {
        let (state, fixture, mut session) = dormant_fixture().await;
        session.acp_options = Some(vec![AcpOptionSelection {
            config_id: "thought_level".into(),
            value: "high".into(),
        }]);
        state.store.save_session(&session).await.unwrap();

        let entered = configure_mode(&state, &session.id, "mode", "native-full-access")
            .await
            .unwrap();
        assert_eq!(entered.native_session_id.as_deref(), Some(NATIVE_ID));
        assert_eq!(entered.status, SessionStatus::Interrupted);
        assert_mode(&entered, "native-full-access");
        assert!(!state.runtime_manager.is_running(&session.id).await);
        assert_eq!(
            stored(&state, &session.id).await.acp_options,
            entered.acp_options
        );
        assert!(state
            .store
            .list_events(&session.id, None)
            .await
            .unwrap()
            .iter()
            .any(|event| event
                .data
                .as_ref()
                .and_then(|data| data.pointer("/composer/permissionMode"))
                .and_then(Value::as_str)
                == Some("native-full-access")));
        let log = read_log(&fixture.log).await;
        assert!(starts(&log).is_empty());
        assert_eq!(prompt_count(&log), 0);

        let exited = configure_mode(&state, &session.id, "mode", "default")
            .await
            .unwrap();
        assert_mode(&exited, "default");
        assert!(!state.runtime_manager.is_running(&session.id).await);
        let saved = stored(&state, &session.id).await;
        assert_eq!(saved.acp_options, exited.acp_options);
        assert!(state
            .store
            .list_events(&session.id, None)
            .await
            .unwrap()
            .iter()
            .any(|event| event
                .data
                .as_ref()
                .and_then(|data| data.pointer("/composer/permissionMode"))
                .and_then(Value::as_str)
                == Some("default")));
        let log = read_log(&fixture.log).await;
        assert!(starts(&log).is_empty());
        assert_eq!(prompt_count(&log), 0);
        cleanup(state).await;
    }

    #[tokio::test]
    async fn antigravity_hibernated_native_full_access_rejects_wrong_mode_snapshot_id() {
        let (state, fixture, session) = dormant_fixture().await;
        append_composer(
            &state,
            &session.id,
            json!({"options": [{
                "id": "tool-mode", "category": "mode", "currentValue": "default",
                "choices": [{"value": "default"}, {"value": "plan"}],
            }]}),
        )
        .await;

        let launch_options = Some(vec![
            AcpOptionSelection {
                config_id: "thought_level".into(),
                value: "high".into(),
            },
            AcpOptionSelection {
                config_id: "mode".into(),
                value: "native-full-access".into(),
            },
        ]);
        for (initial_options, target) in [
            (None, "native-full-access"),
            (launch_options.clone(), "default"),
        ] {
            let mut candidate = state.store.get_session(&session.id).await.unwrap().unwrap();
            candidate.acp_options = initial_options.clone();
            state.store.save_session(&candidate).await.unwrap();
            let rejected = configure_mode(&state, &session.id, "mode", target)
                .await
                .unwrap_err();
            assert_eq!(rejected.code, -32009);
            assert!(
                rejected.message.contains("尚未报告") || rejected.message.contains("不是 mode"),
                "{}",
                rejected.message
            );
            let saved = stored(&state, &session.id).await;
            assert_eq!(saved.acp_options, initial_options);
            assert!(!state.runtime_manager.is_running(&session.id).await);
            assert!(starts(&read_log(&fixture.log).await).is_empty());
            assert_eq!(prompt_count(&read_log(&fixture.log).await), 0);
        }
        cleanup(state).await;
    }

    #[tokio::test]
    async fn dsh_cannot_spoof_antigravity_native_full_access() {
        let state = fixture().await;
        let (group, member) = team(&state, "DSH", Vec::new()).await;
        let mut session = launch(&state, json!({
            "agentId": member.agent_id, "groupId": group.id, "temporaryWorkspace": true,
        })).await.unwrap();
        assert!(state.runtime_manager.is_running(&session.id).await);
        let default = Some(vec![AcpOptionSelection { config_id: "mode".into(), value: "default".into() }]);
        session.runtime = RuntimeKind::Dsh;
        session.status = SessionStatus::WaitingInput;
        session.native_session_id = Some("dsh-native".into());
        session.acp_options = default.clone();
        state.store.save_session(&session).await.unwrap();
        append_composer(&state, &session.id, json!({
            "permissionMode": "default", "permissionModeConfigId": "mode",
            "options": [{"id": "mode", "category": "mode", "currentValue": "default",
                         "choices": [{"value": "default"}, {"value": "native-full-access"}]}],
        })).await;
        let rejected = reject(&state, &session.id, "native-full-access").await;
        assert_eq!(rejected.code, -32009);
        assert!(rejected.message.contains("仅适用于 Antigravity"), "{}", rejected.message);
        assert!(state.runtime_manager.is_running(&session.id).await);
        let saved = stored(&state, &session.id).await;
        assert_eq!((saved.runtime, saved.native_session_id.as_deref(), saved.acp_options),
            (RuntimeKind::Dsh, Some("dsh-native"), default));
        cleanup(state).await;
    }
}

#[cfg(unix)]
#[tokio::test]
async fn shared_catalog_probes_once_across_three_todos_and_two_agents() {
    use std::os::unix::fs::PermissionsExt;
    let state = fixture().await;
    let bin = state.home.join("claude-agent-acp");
    std::fs::write(&bin, r#"#!/usr/bin/env python3
import json, pathlib, sys
for line in sys.stdin:
    msg=json.loads(line)
    if "id" not in msg: continue
    if msg.get("method") == "initialize":
        result={"protocolVersion":1}
    elif msg.get("method") == "session/new":
        cwd=pathlib.Path(msg["params"]["cwd"])
        assert cwd.name=="workspace" and not list(cwd.iterdir())
        with pathlib.Path(__file__).with_suffix(".log").open("a") as f:
            print("probe",file=f)
        result={"sessionId":"preview","configOptions":[{"id":"model","category":"model","name":"Model","currentValue":"a","options":[{"value":x,"name":x} for x in ["a","b"]]}]}
        print(json.dumps({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"preview","update":{"sessionUpdate":"available_commands_update","availableCommands":[{"name":"help","description":"Help"}]}}}),flush=True)
    else:
        result={}
    print(json.dumps({"jsonrpc":"2.0","id":msg["id"],"result":result}),flush=True)
"#).unwrap();
    std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o700)).unwrap();
    let mut settings = state.store.settings(&state.home.to_string_lossy()).await.unwrap();
    settings.runtime_config.entry("claude".into()).or_default().binary_path = Some(bin.to_string_lossy().into_owned());
    state.store.save_settings(&settings).await.unwrap();
    let agents = ["a", "b"].map(|name| service::default_agent(RuntimeKind::Claude, name, Effort::Medium, name));
    for agent in &agents {
        state.store.save_agent(agent).await.unwrap();
    }
    for index in 0..3 {
        let workspace = workspace(&state, &format!("project-{index}")).await;
        let root = std::path::Path::new(&workspace.path).join(".claude/commands");
        std::fs::create_dir_all(&root).unwrap();
        let name = format!("local-{index}");
        std::fs::write(root.join(format!("{name}.md")), "local").unwrap();
        let mut todo = Todo::new(&name);
        todo.workspace_ids = vec![workspace.id];
        state.store.save_todo(&todo).await.unwrap();
        for agent in &agents {
            for commands in [false, true] {
                let params = serde_json::from_value(json!({
                    "agentId":agent.id, "todoId":todo.id, "includeCommands":commands
                })).unwrap();
                let data = crate::conversation_provider::conversation_catalog(&state, params).await.unwrap();
                assert_eq!(data["status"], "ready", "{data}");
                assert_eq!(data["configuredModelChoiceId"], agent.model);
                if commands {
                    let local = data["commands"].as_array().unwrap().iter()
                        .filter_map(|c| c["name"].as_str()).filter(|s| s.starts_with("local-")).collect::<Vec<_>>();
                    assert_eq!(local, [name.as_str()]);
                } else {
                    assert!(data["commands"].is_null());
                }
            }
        }
    }
    assert_eq!(std::fs::read_to_string(bin.with_extension("log")).unwrap(), "probe\n");
    state.catalogs.invalidate(RuntimeKind::Claude);
    let params = serde_json::from_value(json!({"agentId":agents[0].id})).unwrap();
    let data = crate::conversation_provider::conversation_catalog(&state, params).await.unwrap();
    assert_eq!(data["status"], "ready", "{data}");
    assert_eq!(std::fs::read_to_string(bin.with_extension("log")).unwrap().lines().count(), 2);
    cleanup(state).await;
}
