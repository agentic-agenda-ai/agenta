use super::*;
use crate::{actions, service};
use agenta_protocol::{
    ApprovalAction, PendingActionStatus, ResolveActionParams, Todo, TodoStatus, UpdateTodoParams,
};

#[tokio::test]
async fn legacy_grants_are_revoked_without_retiring_private_todo_approval() {
    let path = std::env::temp_dir().join(format!("agenta-legacy-{}", new_id()));
    let db = path.join("agenta.db");
    let store = Store::open(&db).await.unwrap();
    let todo = Todo::new("Private Todo");
    store.save_todo(&todo).await.unwrap();
    let direct = Todo::new("Direct completion");
    store.save_todo(&direct).await.unwrap();

    let now = Utc::now();
    for todo in [&todo, &direct] {
        sqlx::query(
            "INSERT INTO todo_shares
             (id,todo_id,invite_hash,access_hash,reviewer,title,goal,criteria,expires_at,created_at)
             VALUES(?,?,?,?,1,?,?,?, ?,?)",
        )
        .bind(&todo.id)
        .bind(&todo.id)
        .bind(digest("old invite"))
        .bind(digest("old access"))
        .bind(&todo.title)
        .bind("Goal")
        .bind("Criteria")
        .bind((now + chrono::TimeDelta::days(1)).timestamp_millis())
        .bind(now.timestamp_millis())
        .execute(store.pool())
        .await
        .unwrap();
    }
    let session: agenta_protocol::Session = serde_json::from_value(serde_json::json!({
        "id": "private-session", "todoId": todo.id, "runtime": "fake",
        "status": "waiting_input", "title": "Private session", "agentId": "fixture-agent",
        "model": "fake-smart", "effort": "medium", "unread": false, "eventCount": 0,
        "createdAt": now, "updatedAt": now,
    }))
    .unwrap();
    store.save_session(&session).await.unwrap();
    let (action, _) = actions::request(
        &store,
        "private-session",
        Some(&todo.id),
        "Complete",
        "Evidence",
        &ApprovalAction::TodoComplete,
        now,
    )
    .await
    .unwrap();
    sqlx::query("INSERT INTO todo_review_publications VALUES('old-publication',?,?,'evidence',?)")
        .bind(&todo.id)
        .bind(&action.id)
        .bind(now.timestamp_millis())
        .execute(store.pool())
        .await
        .unwrap();
    sqlx::query("INSERT INTO todo_review_decisions VALUES('old-publication','former-guest','changes','feedback',?)")
        .bind(now.timestamp_millis()).execute(store.pool()).await.unwrap();
    store.pool().close().await;

    let store = Store::open(&db).await.unwrap();
    let revoked: i64 =
        sqlx::query_scalar("SELECT count(*) FROM todo_shares WHERE revoked_at IS NOT NULL")
            .fetch_one(store.pool())
            .await
            .unwrap();
    assert_eq!(revoked, 2);
    let feedback: String = sqlx::query_scalar(
        "SELECT feedback FROM todo_review_decisions d JOIN todo_review_publications p ON p.id=d.publication_id WHERE p.action_id=?",
    ).bind(&action.id).fetch_one(store.pool()).await.unwrap();
    assert_eq!(feedback, "feedback");
    assert_eq!(
        actions::get(&store, &action.id)
            .await
            .unwrap()
            .unwrap()
            .status,
        PendingActionStatus::Pending
    );

    let updated = service::update_todo(
        &store,
        UpdateTodoParams {
            id: direct.id,
            status: Some(TodoStatus::Done),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(updated.status, TodoStatus::Done);
    let approved = actions::resolve(
        &store,
        ResolveActionParams {
            id: action.id,
            decision: "approve".into(),
            feedback: None,
            review_version: None,
        },
        Utc::now(),
    )
    .await
    .unwrap();
    assert_eq!(approved.action.status, PendingActionStatus::Approved);
    assert_eq!(approved.todo.unwrap().status, TodoStatus::Done);

    store.pool().close().await;
    std::fs::remove_dir_all(path).unwrap();
}
