use super::*;
use agenta_protocol::{
    ApprovalAction, ResolveActionParams, RuntimeKind, Session, SessionStatus, UpdateTodoParams,
};

async fn setup() -> (Store, Todo, std::path::PathBuf) {
    let path = std::env::temp_dir().join(format!("agenta-collaboration-{}", new_id()));
    let store = Store::open(&path.join("agenta.db")).await.unwrap();
    let mut todo = Todo::new("Review");
    todo.done_when = "Tests pass".into();
    store.save_todo(&todo).await.unwrap();
    (store, todo, path)
}

async fn invite_reviewer(store: &Store, todo: &Todo) -> (String, String) {
    let (id, invite, _) = invite(
        store,
        TodoInviteParams {
            todo_id: todo.id.clone(),
            title: todo.title.clone(),
            goal: "Shared goal".into(),
            reviewer: true,
            days: 1,
            criteria_revision: todo.done_when_revision.clone(),
        },
    )
    .await
    .unwrap();
    let (key, _) = redeem(store, &id, &invite).await.unwrap();
    (id, key)
}

async fn publish_evidence(
    store: &Store,
    todo: &Todo,
    share: &str,
    evidence: &str,
) -> (String, String) {
    let previous = status(store, &todo.id).await.unwrap();
    let result = publish(
        store,
        PublishTodoReviewParams {
            todo_id: todo.id.clone(),
            share_id: share.into(),
            latest_action_id: previous.latest_action_id,
            previous_version: previous.share.unwrap().review.unwrap().version,
            criteria_revision: todo.done_when_revision.clone(),
            evidence: evidence.into(),
        },
    )
    .await
    .unwrap()
    .0;
    (
        result.latest_action_id.unwrap(),
        result.share.unwrap().review.unwrap().version.unwrap(),
    )
}

async fn owner_decision(
    store: &Store,
    action: &str,
    version: &str,
    decision: &str,
) -> Result<actions::ActionResolution> {
    actions::resolve(
        store,
        ResolveActionParams {
            id: action.into(),
            decision: decision.into(),
            feedback: None,
            review_version: Some(version.into()),
        },
        Utc::now(),
    )
    .await
}

#[tokio::test]
async fn expiry_and_revocation_do_not_restore_solo_completion_or_delegation() {
    let (store, mut todo, path) = setup().await;
    let parent_id = new_id();
    todo.parent_id = Some(parent_id.clone());
    store.save_todo(&todo).await.unwrap();
    let (share, key) = invite_reviewer(&store, &todo).await;
    let (action, version) = publish_evidence(&store, &todo, &share, "Evidence").await;
    decide(&store, &share, &key, &version, "approve", None)
        .await
        .unwrap();
    sqlx::query("UPDATE todo_shares SET expires_at=? WHERE id=?")
        .bind(Utc::now().timestamp_millis())
        .bind(&share)
        .execute(store.pool())
        .await
        .unwrap();
    assert!(open(&store, &share, &key).await.is_err());
    assert!(owner_decision(&store, &action, &version, "approve")
        .await
        .is_err());
    let rejected =
        crate::delegation::accept(&store, &parent_id, &todo.id, None, "lead", Utc::now()).await;
    assert_eq!(rejected.unwrap_err().to_string(), COMPLETION_REQUIRED);
    assert_eq!(
        actions::get(&store, &action).await.unwrap().unwrap().status,
        PendingActionStatus::Pending
    );

    let (replacement, _) = invite_reviewer(&store, &todo).await;
    assert_ne!(replacement, share);
    revoke(&store, &todo.id, &share).await.unwrap();
    assert!(
        status(&store, &todo.id)
            .await
            .unwrap()
            .share
            .unwrap()
            .active
    );
    assert!(owner_decision(&store, &action, &version, "approve")
        .await
        .is_err());
    store.pool().close().await;
    std::fs::remove_dir_all(path).unwrap();
}

#[tokio::test]
async fn new_snapshot_and_owner_return_invalidate_the_previous_vote() {
    let (store, todo, path) = setup().await;
    let (share, key) = invite_reviewer(&store, &todo).await;
    let (action, version) = publish_evidence(&store, &todo, &share, "Evidence").await;
    decide(&store, &share, &key, &version, "approve", None)
        .await
        .unwrap();
    let now = Utc::now();
    let session = Session {
        id: new_id(),
        todo_id: Some(todo.id.clone()),
        status: SessionStatus::WaitingInput,
        runtime: RuntimeKind::Fake,
        created_at: now,
        updated_at: now,
        ..test_session()
    };
    store.save_session(&session).await.unwrap();
    let (submission, _) = actions::request(
        &store,
        &session.id,
        Some(&todo.id),
        "Agent resubmitted",
        "Private response",
        &ApprovalAction::TodoComplete,
        now,
    )
    .await
    .unwrap();
    assert!(owner_decision(&store, &action, &version, "approve")
        .await
        .is_err());
    assert!(decide(&store, &share, &key, &version, "approve", None)
        .await
        .is_err());
    let (action, version) = publish_evidence(&store, &todo, &share, "Revised evidence").await;
    assert_eq!(action, submission.id);
    decide(&store, &share, &key, &version, "approve", None)
        .await
        .unwrap();
    owner_decision(&store, &action, &version, "reject")
        .await
        .unwrap();
    assert_eq!(
        open(&store, &share, &key)
            .await
            .unwrap()
            .review
            .unwrap()
            .state,
        TodoReviewState::Returned
    );
    let (next_action, next_version) = publish_evidence(&store, &todo, &share, "After return").await;
    assert_ne!(
        (next_action.clone(), next_version.clone()),
        (action, version)
    );
    assert!(
        owner_decision(&store, &next_action, &next_version, "approve")
            .await
            .is_err()
    );

    crate::service::update_todo(
        &store,
        UpdateTodoParams {
            id: todo.id.clone(),
            status: Some(TodoStatus::Archived),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    crate::service::update_todo(
        &store,
        UpdateTodoParams {
            id: todo.id,
            status: Some(TodoStatus::Ready),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(
        open(&store, &share, &key).await.is_err(),
        "archival permanently revokes access"
    );
    store.pool().close().await;
    std::fs::remove_dir_all(path).unwrap();
}

fn test_session() -> Session {
    // Use the wire defaults for fields unrelated to the completion snapshot.
    serde_json::from_value(serde_json::json!({
        "id": "", "runtime": "fake", "status": "waiting_input", "title": "Review fixture",
        "agentId": "fixture-agent", "model": "fake-smart", "effort": "medium",
        "unread": false, "eventCount": 0, "createdAt": Utc::now(), "updatedAt": Utc::now()
    }))
    .unwrap()
}

#[tokio::test]
async fn conflicting_votes_and_owner_revocation_serialize() {
    let (store, todo, path) = setup().await;
    let (share, key) = invite_reviewer(&store, &todo).await;
    let (action, version) = publish_evidence(&store, &todo, &share, "Evidence").await;
    let (approved, changed) = tokio::join!(
        decide(&store, &share, &key, &version, "approve", None),
        decide(
            &store,
            &share,
            &key,
            &version,
            "changes",
            Some("Add coverage")
        ),
    );
    assert_ne!(approved.is_ok(), changed.is_ok());
    let (action, version) = if approved.is_ok() {
        (action, version)
    } else {
        let (action, version) = publish_evidence(&store, &todo, &share, "Added coverage").await;
        decide(&store, &share, &key, &version, "approve", None)
            .await
            .unwrap();
        (action, version)
    };
    let (resolved, revoked) = tokio::join!(
        owner_decision(&store, &action, &version, "approve"),
        revoke(&store, &todo.id, &share),
    );
    revoked.unwrap();
    assert!(open(&store, &share, &key).await.is_err());
    let after = store.get_todo(&todo.id).await.unwrap().unwrap();
    assert_eq!(after.status == TodoStatus::Done, resolved.is_ok());
    let actors: Vec<String> = sqlx::query_scalar(
        "SELECT actor_id FROM todo_review_decisions WHERE publication_id=? ORDER BY created_at, rowid",
    ).bind(&version).fetch_all(store.pool()).await.unwrap();
    assert_eq!(actors.len(), 1 + usize::from(resolved.is_ok()));
    if resolved.is_ok() {
        assert_eq!(actors[1], "owner");
    }
    store.pool().close().await;
    std::fs::remove_dir_all(path).unwrap();
}
