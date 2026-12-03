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
