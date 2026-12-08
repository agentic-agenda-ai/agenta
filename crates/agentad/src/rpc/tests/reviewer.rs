use super::*;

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
