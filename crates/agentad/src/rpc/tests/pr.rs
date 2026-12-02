use super::*;
use agenta_protocol::{PullRequestLink, PullRequestReview, PullRequestState};

fn link(number: u64) -> PullRequestLink {
    PullRequestLink {
        repo: "acme/agenta".into(),
        number,
        url: format!("https://github.com/acme/agenta/pull/{number}"),
        branch: Some("agenta/fix".into()),
        state: PullRequestState::Open,
        review: PullRequestReview::None,
        failing_checks: Vec::new(),
        updated_at: Utc::now(),
    }
}

async fn todo_with_session(state: &AppState) -> (Todo, Session) {
    let (group, _) = team(state, "personal", Vec::new()).await;
    let todo = service::create_todo(
        &state.store,
        CreateTodoParams {
            title: "修 429".into(),
            group_id: Some(group.id.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let session = launch(
        state,
        json!({
            "todoId": todo.id,
            "agentId": group.lead_agent_id,
            "groupId": group.id,
            "temporaryWorkspace": true,
        }),
    )
    .await
    .unwrap();
    (todo, session)
}

#[tokio::test]
async fn a_failing_check_wakes_the_todo_conversation_once() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let (mut todo, session) = todo_with_session(&state).await;
    crate::pr_watch::link(&state, &mut todo, link(42))
        .await
        .unwrap();

    let failing = crate::pr_watch::Snapshot {
        state: PullRequestState::Open,
        review: PullRequestReview::None,
        failing_checks: vec!["build".into()],
        url: None,
        title: None,
    };
    let applied = crate::pr_watch::apply_for_test(&state, todo.clone(), 0, failing.clone(), Utc::now())
        .await
        .unwrap();
    assert!(applied);

    let stored = state.store.get_todo(&todo.id).await.unwrap().unwrap();
    assert_eq!(stored.pull_requests[0].failing_checks, vec!["build"]);

    let queued: (String, String) = sqlx::query_as(
        "SELECT kind, payload FROM event_queue WHERE target = ? ORDER BY rowid DESC LIMIT 1",
    )
    .bind(format!("todo:{}", todo.id))
    .fetch_one(state.store.pool())
    .await
    .unwrap();
    assert_eq!(queued.0, "start");
    let payload: serde_json::Value = serde_json::from_str(&queued.1).unwrap();
    assert_eq!(payload["sessionId"], session.id);
    assert_eq!(payload["followup"], true);
    assert!(payload["prompt"].as_str().unwrap().contains("CI 失败了：build"));

    // The same snapshot is not delivered twice.
    let again = crate::pr_watch::apply_for_test(&state, stored, 0, failing, Utc::now())
        .await
        .unwrap();
    assert!(!again);
    let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM event_queue WHERE target = ?")
        .bind(format!("todo:{}", todo.id))
        .fetch_one(state.store.pool())
        .await
        .unwrap();
    assert_eq!(count, 1);

    drop(consumer);
    cleanup(state).await;
}

#[tokio::test]
async fn agent_links_a_pull_request_to_its_todo() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let (todo, session) = todo_with_session(&state).await;

    let linked = dispatch(
        &state,
        "pullRequest.link",
        Some(json!({
            "sessionId": session.id,
            "url": "https://github.com/acme/agenta/pull/42",
        })),
    )
    .await
    .unwrap();
    assert_eq!(linked["repo"], "acme/agenta");
    assert_eq!(linked["number"], 42);

    // Linking twice replaces the entry instead of stacking duplicates.
    dispatch(
        &state,
        "pullRequest.link",
        Some(json!({
            "sessionId": session.id,
            "repo": "acme/agenta",
            "number": 42,
        })),
    )
    .await
    .unwrap();
    let stored = state.store.get_todo(&todo.id).await.unwrap().unwrap();
    assert_eq!(stored.pull_requests.len(), 1);
    assert_eq!(stored.pull_requests[0].url, "https://github.com/acme/agenta/pull/42");

    let bad = dispatch(
        &state,
        "pullRequest.link",
        Some(json!({"sessionId": session.id, "url": "https://github.com/acme/agenta/issues/1"})),
    )
    .await
    .unwrap_err();
    assert!(bad.message.contains("不是一个 GitHub PR 链接"));

    drop(consumer);
    cleanup(state).await;
}
