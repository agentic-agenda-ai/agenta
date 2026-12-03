use super::*;
use crate::pr_watch::{self, Snapshot};
use agenta_protocol::{PullRequestLink, PullRequestReview, PullRequestState};
use std::time::Duration;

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

fn failing(check: &str) -> Snapshot {
    Snapshot {
        state: PullRequestState::Open,
        review: PullRequestReview::None,
        failing_checks: vec![check.into()],
        url: None,
        title: None,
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
async fn a_failing_check_preserves_todo_edits_and_wakes_its_conversation_once() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let (mut todo, session) = todo_with_session(&state).await;
    pr_watch::link(&state, &mut todo, link(42)).await.unwrap();

    let now = Utc::now();
    let poll = pr_watch::tick_with_view(&state, now, |_, _| async {
        dispatch(
            &state,
            "todo.update",
            Some(json!({"id": todo.id, "title": "修重试", "priority": "high"})),
        )
        .await
        .unwrap();
        Ok(failing("build"))
    });
    tokio::time::timeout(Duration::from_secs(5), poll)
        .await
        .expect("Todo edits should proceed during PR observation")
        .unwrap();

    let stored = state.store.get_todo(&todo.id).await.unwrap().unwrap();
    assert_eq!(stored.title, "修重试");
    assert_eq!(stored.priority, Priority::High);
    assert_eq!(stored.pull_requests[0].failing_checks, vec!["build"]);
    assert_eq!(
        stored.pull_requests[0].branch.as_deref(),
        Some("agenta/fix")
    );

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
    pr_watch::tick_with_view(&state, now + chrono::Duration::minutes(2), |_, _| async {
        Ok(failing("build"))
    })
    .await
    .unwrap();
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
async fn a_poll_skips_todos_deleted_or_completed_during_observation() {
    let state = fixture().await;
    let mut deleted = Todo::new("Delete during poll");
    let mut completed = Todo::new("Complete during poll");
    deleted.pull_requests.push(link(42));
    completed.pull_requests.push(link(43));
    state.store.save_todo(&deleted).await.unwrap();
    state.store.save_todo(&completed).await.unwrap();

    let app = &state;
    let (deleted_id, completed_id) = (deleted.id.as_str(), completed.id.as_str());
    let poll = pr_watch::tick_with_view(app, Utc::now(), |_, number| async move {
        let (method, params) = match number {
            42 => ("todo.delete", json!({"id": deleted_id})),
            43 => ("todo.complete", json!({"id": completed_id, "done": true})),
            _ => panic!("unexpected PR #{number}"),
        };
        dispatch(app, method, Some(params)).await.unwrap();
        Ok(failing("build"))
    });
    tokio::time::timeout(Duration::from_secs(5), poll)
        .await
        .expect("Todo lifecycle actions should proceed during PR observation")
        .unwrap();

    assert!(state.store.get_todo(deleted_id).await.unwrap().is_none());
    let stored = state.store.get_todo(completed_id).await.unwrap().unwrap();
    assert_eq!(stored.status, TodoStatus::Done);
    assert!(stored.pull_requests[0].failing_checks.is_empty());
    cleanup(state).await;
}

#[tokio::test]
async fn a_poll_preserves_each_pr_snapshot_on_the_same_todo() {
    let state = fixture().await;
    let mut todo = Todo::new("Two pull requests");
    todo.pull_requests = vec![link(42), link(43)];
    state.store.save_todo(&todo).await.unwrap();

    pr_watch::tick_with_view(&state, Utc::now(), |repo, number| async move {
        assert_eq!(repo, "acme/agenta");
        Ok(failing(&format!("check-{number}")))
    })
    .await
    .unwrap();

    let stored = state.store.get_todo(&todo.id).await.unwrap().unwrap();
    assert_eq!(stored.pull_requests.len(), 2);
    assert_eq!(stored.pull_requests[0].failing_checks, vec!["check-42"]);
    assert_eq!(stored.pull_requests[1].failing_checks, vec!["check-43"]);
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
