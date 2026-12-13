use agenta_core::{actions, automation, automation::background, Store};
use agenta_protocol::{
    ApprovalAction, BackgroundRunStatus, ChiefReview, ChiefReviewStatus, PendingActionStatus,
    ResolveActionParams, Session, Todo, TodoStatus,
};
use anyhow::Result;
use chrono::Utc;
use serde_json::json;
use std::path::Path;

async fn fixture() -> Result<(Store, Todo)> {
    let store = Store::open(Path::new(":memory:")).await?;
    let todo = Todo::new("Shared delivery");
    store.save_todo(&todo).await?;
    for id in ["A", "B"] {
        let session: Session = serde_json::from_value(json!({
            "id": id, "todoId": todo.id, "runtime": "fake",
            "status": "waiting_input", "title": id, "agentId": "agent",
            "model": "fake", "effort": "medium", "unread": false, "eventCount": 0,
            "createdAt": todo.created_at, "updatedAt": todo.created_at,
        }))?;
        store.save_session(&session).await?;
    }
    Ok((store, todo))
}

async fn submit(
    store: &Store,
    todo: &Todo,
    session: &str,
    action: ApprovalAction,
) -> Result<String> {
    let (action, _) = actions::request(
        store,
        session,
        Some(&todo.id),
        "Review",
        "Evidence",
        &action,
        todo.created_at,
    )
    .await?;
    Ok(action.id)
}

async fn decide(store: &Store, todo: &Todo, id: &str, decision: &str) -> Result<()> {
    actions::resolve(
        store,
        ResolveActionParams {
            id: id.into(),
            decision: decision.into(),
            feedback: (decision != "approve").then(|| "Check the report".into()),
            review_version: None,
        },
        // Deliberately exercise decisions in the same millisecond.
        todo.created_at,
    )
    .await?;
    Ok(())
}

#[tokio::test]
async fn accepting_b_revokes_a_lease_and_pending_chief_feedback_only() -> Result<()> {
    let (store, todo) = fixture().await?;
    let a = submit(&store, &todo, "A", ApprovalAction::TodoComplete).await?;
    decide(&store, &todo, &a, "reject").await?;
    let leased = automation::claim(&store, Utc::now()).await?.unwrap();
    assert_eq!(leased.key, format!("approval:{a}"));
    let chief_id = submit(&store, &todo, "A", ApprovalAction::TodoComplete).await?;
    let chief = ChiefReview {
        status: ChiefReviewStatus::Rejected,
        agent_id: "chief".into(),
        agent_name: "Chief".into(),
        round: 1,
        max_rounds: 2,
        summary: "Missing evidence".into(),
        checks: vec![],
        updated_at: todo.created_at,
    };
    actions::reject_by_chief(&store, &chief_id, &chief, "", todo.created_at)
        .await?
        .unwrap();

    let question = submit(&store, &todo, "A", ApprovalAction::AskUser).await?;
    decide(&store, &todo, &question, "answer").await?;
    let external = submit(
        &store,
        &todo,
        "A",
        ApprovalAction::LarkReply {
            text: "Done".into(),
        },
    )
    .await?;
    decide(&store, &todo, &external, "reject").await?;
    let receipt = format!("approval:{external}");
    automation::enqueue(&store, &receipt, &leased.target, "start", &leased.payload).await?;

    let b = submit(&store, &todo, "B", ApprovalAction::TodoComplete).await?;
    decide(&store, &todo, &b, "approve").await?;
    assert_eq!(
        store.get_todo(&todo.id).await?.unwrap().status,
        TodoStatus::Done
    );
    let runs = background::inspect(&store, &todo.id).await?.runs;
    let status = |key: &str| &runs.iter().find(|run| run.key == key).unwrap().status;
    assert!(matches!(
        status(&leased.key),
        BackgroundRunStatus::Cancelled
    ));
    assert!(matches!(
        status(&format!("approval:{chief_id}")),
        BackgroundRunStatus::Cancelled
    ));
    assert!(matches!(
        status(&format!("question:{question}")),
        BackgroundRunStatus::Queued
    ));
    assert!(matches!(status(&receipt), BackgroundRunStatus::Queued));
    assert!(!actions::is_obsolete_completion_callback(store.pool(), &receipt, &todo.id).await?);
    assert!(
        automation::reserve_dispatch(&store, &leased, "A", Utc::now())
            .await
            .is_err()
    );
    automation::recover(&store).await?;
    assert_eq!(
        automation::claim(&store, Utc::now()).await?.unwrap().key,
        format!("question:{question}")
    );
    let rejected = actions::get(&store, &a).await?.unwrap();
    assert_eq!(rejected.status, PendingActionStatus::Rejected);
    assert!(rejected.result.unwrap().contains("Check the report"));
    Ok(())
}

#[tokio::test]
async fn accepting_b_cancels_nested_retries_and_blocks_legacy_redelivery() -> Result<()> {
    let (store, mut todo) = fixture().await?;
    let a = submit(&store, &todo, "A", ApprovalAction::TodoComplete).await?;
    decide(&store, &todo, &a, "reject").await?;
    let mut key = format!("approval:{a}");
    for _ in 0..2 {
        let event = automation::claim(&store, Utc::now()).await?.unwrap();
        assert_eq!(event.key, key);
        assert!(
            automation::finish_on(&mut *store.pool().acquire().await?, &event, Some("offline"))
                .await?
        );
        background::retry(&store, &todo.id, &key).await?;
        key = format!("retry:{key}");
    }
    let b = submit(&store, &todo, "B", ApprovalAction::TodoComplete).await?;
    decide(&store, &todo, &b, "approve").await?;
    assert!(automation::claim(&store, Utc::now()).await?.is_none());
    // A legacy daemon could have left a failed, retryable copy after accepting B.
    sqlx::query("UPDATE event_queue SET state='failed' WHERE key=?")
        .bind(&key)
        .execute(store.pool())
        .await?;
    assert!(actions::is_obsolete_completion_callback(store.pool(), &key, &todo.id).await?);
    assert!(!actions::is_obsolete_completion_callback(store.pool(), &key, "other-todo").await?);
    assert!(background::inspect(&store, &todo.id)
        .await?
        .runs
        .iter()
        .all(|run| !run.can_retry));
    assert!(background::retry(&store, &todo.id, &key).await.is_err());

    // Reopening must not revive the old request or suppress a new rejection.
    todo.status = TodoStatus::InProgress;
    store.save_todo(&todo).await?;
    assert!(background::retry(&store, &todo.id, &key).await.is_err());
    let fresh = submit(&store, &todo, "A", ApprovalAction::TodoComplete).await?;
    decide(&store, &todo, &fresh, "reject").await?;
    let next = automation::claim(&store, Utc::now()).await?.unwrap();
    assert_eq!(next.key, format!("approval:{fresh}"));
    assert!(!actions::is_obsolete_completion_callback(store.pool(), &next.key, &todo.id).await?);
    Ok(())
}

#[tokio::test]
async fn old_closed_todo_without_an_approval_record_suppresses_rejected_feedback() -> Result<()> {
    let (store, mut todo) = fixture().await?;
    let a = submit(&store, &todo, "A", ApprovalAction::TodoComplete).await?;
    decide(&store, &todo, &a, "reject").await?;
    let key = format!("approval:{a}");
    assert!(!actions::is_obsolete_completion_callback(store.pool(), &key, &todo.id).await?);
    // Older manual completions have no approving action or queue cleanup.
    todo.status = TodoStatus::Done;
    store.save_todo(&todo).await?;
    assert!(actions::is_obsolete_completion_callback(store.pool(), &key, &todo.id).await?);
    sqlx::query("UPDATE event_queue SET state='failed' WHERE key=?")
        .bind(&key)
        .execute(store.pool())
        .await?;
    assert!(background::retry(&store, &todo.id, &key).await.is_err());
    Ok(())
}

#[tokio::test]
async fn acceptance_preserves_an_unconfirmed_runtime_handoff() -> Result<()> {
    let (store, todo) = fixture().await?;
    let a = submit(&store, &todo, "A", ApprovalAction::TodoComplete).await?;
    decide(&store, &todo, &a, "reject").await?;
    let event = automation::claim(&store, Utc::now()).await?.unwrap();
    automation::reserve_dispatch(&store, &event, "A", Utc::now()).await?;
    let b = submit(&store, &todo, "B", ApprovalAction::TodoComplete).await?;
    decide(&store, &todo, &b, "approve").await?;
    let pending = automation::recover(&store).await?;
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].key, event.key);
    assert!(automation::claim(&store, Utc::now()).await?.is_none());
    Ok(())
}

#[tokio::test]
async fn failed_acceptance_does_not_discard_pending_feedback() -> Result<()> {
    let (store, todo) = fixture().await?;
    let a = submit(&store, &todo, "A", ApprovalAction::TodoComplete).await?;
    decide(&store, &todo, &a, "reject").await?;
    let b = submit(&store, &todo, "B", ApprovalAction::TodoComplete).await?;
    sqlx::query(
        "CREATE TRIGGER fail_final_receipt BEFORE UPDATE OF result ON pending_actions
         WHEN NEW.status='approved' BEGIN SELECT RAISE(ABORT, 'failed receipt'); END",
    )
    .execute(store.pool())
    .await?;
    assert!(decide(&store, &todo, &b, "approve").await.is_err());
    assert!(store.get_todo(&todo.id).await?.unwrap().status.is_open());
    assert_eq!(
        actions::get(&store, &b).await?.unwrap().status,
        PendingActionStatus::Pending
    );
    assert_eq!(
        automation::claim(&store, Utc::now()).await?.unwrap().key,
        format!("approval:{a}")
    );
    Ok(())
}
