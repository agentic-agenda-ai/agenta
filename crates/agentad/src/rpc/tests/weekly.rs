use super::*;
use chrono::Local;
use chrono::{Datelike, TimeZone, Weekday};

async fn onboard(state: &AppState) {
    dispatch(
        state,
        "app.completeOnboarding",
        Some(json!({"runtime": "fake", "model": "fake-smart", "effort": "medium"})),
    )
    .await
    .unwrap();
}

async fn enable_review(state: &AppState) {
    let settings = dispatch(
        state,
        "settings.update",
        Some(json!({"weeklyReview": true})),
    )
    .await
    .unwrap();
    assert_eq!(settings["weeklyReview"], true);
}

/// A fixed Monday, so the test does not depend on when it runs.
fn monday(hour: u32) -> chrono::DateTime<Utc> {
    Local
        .with_ymd_and_hms(2026, 12, 7, hour, 30, 0)
        .single()
        .unwrap()
        .with_timezone(&Utc)
}

#[tokio::test]
async fn the_review_runs_once_a_week() {
    let mut state = fixture().await;
    onboard(&state).await;
    enable_review(&state).await;
    assert_eq!(monday(9).with_timezone(&Local).weekday(), Weekday::Mon);

    let created = crate::weekly::tick(&state, monday(9)).await.unwrap();
    let todo = created.expect("Monday morning should open a review");
    assert!(todo.title.starts_with("周回顾"), "{}", todo.title);
    assert!(!todo.description.is_empty());
    assert!(todo
        .source
        .as_ref()
        .is_some_and(|source| source.label == "周回顾"));

    // The same week must not open a second review, even after a restart.
    state.store.pool().close().await;
    state.store = Store::open(&state.home.join("agenta.db")).await.unwrap();
    assert!(crate::weekly::tick(&state, monday(10))
        .await
        .unwrap()
        .is_none());
    assert!(
        crate::weekly::tick(&state, monday(9) + chrono::Duration::days(3))
            .await
            .unwrap()
            .is_none()
    );

    cleanup(state).await;
}

#[tokio::test]
async fn a_sleeping_machine_catches_up_later_in_the_week() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    onboard(&state).await;
    enable_review(&state).await;

    // Wednesday afternoon: Monday 9:00 is long past, so the review is overdue.
    let wednesday = monday(9) + chrono::Duration::days(2);
    let todo = crate::weekly::tick(&state, wednesday).await.unwrap();
    assert!(
        todo.is_some(),
        "a missed Monday must still produce a review"
    );

    drop(consumer);
    cleanup(state).await;
}

#[tokio::test]
async fn the_review_waits_for_monday_morning() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    onboard(&state).await;
    enable_review(&state).await;

    // Monday before 9:00 is too early; the week has not been reviewed yet but
    // the review window has not opened either.
    assert!(crate::weekly::tick(&state, monday(8))
        .await
        .unwrap()
        .is_none());

    drop(consumer);
    cleanup(state).await;
}

#[tokio::test]
async fn turning_the_review_off_stops_it() {
    let state = fixture().await;
    onboard(&state).await;
    enable_review(&state).await;
    dispatch(
        &state,
        "settings.update",
        Some(json!({"weeklyReview": false})),
    )
    .await
    .unwrap();

    assert!(crate::weekly::tick(&state, monday(9))
        .await
        .unwrap()
        .is_none());

    cleanup(state).await;
}

#[tokio::test]
async fn first_friday_waits_for_opt_in_even_with_a_todo_and_inbox_item() {
    let (mut state, events) = fixture_with_events().await;
    let initial = dispatch(&state, "app.bootstrap", None).await.unwrap();
    assert_eq!(initial["settings"]["onboarded"], false);
    onboard(&state).await;
    let todo = dispatch(&state, "todo.create", Some(json!({"title": "记一条 Todo"})))
        .await
        .unwrap();
    let item = dispatch(
        &state,
        "inbox.capture",
        Some(json!({"kind": "manual", "text": "留一条消息"})),
    )
    .await
    .unwrap();

    let friday = monday(9) - chrono::Duration::days(3);
    assert!(crate::weekly::tick(&state, friday).await.unwrap().is_none());
    assert!(!crate::scheduler::deliver_next_for_test(&state)
        .await
        .unwrap());
    assert_eq!(
        dispatch(&state, "todo.list", None).await.unwrap(),
        json!([todo])
    );
    assert_eq!(
        dispatch(&state, "inbox.list", None).await.unwrap(),
        json!([item])
    );
    assert!(state.store.list_sessions().await.unwrap().is_empty());
    assert_eq!(initial["settings"]["weeklyReview"], false);

    enable_review(&state).await;
    state.store.pool().close().await;
    state.store = Store::open(&state.home.join("agenta.db")).await.unwrap();
    assert!(state.bootstrap().await.unwrap().settings.weekly_review);

    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let review = crate::weekly::tick(&state, friday).await.unwrap().unwrap();
    assert!(crate::scheduler::deliver_next_for_test(&state)
        .await
        .unwrap());
    let sessions = state.store.list_sessions().await.unwrap();
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0].todo_id.as_deref(), Some(review.id.as_str()));
    assert_eq!(sessions[0].runtime, RuntimeKind::Fake);

    consumer.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn saved_weekly_review_preferences_survive_loading_and_saving() {
    let state = fixture().await;
    // Missing fields used to resolve to enabled. Keep that behavior for
    // existing profiles, and preserve either explicit choice.
    let legacy = json!({
        "onboarded": true,
        "theme": "dark",
        "captureShortcut": "Alt+Space",
        "agentaHome": state.home,
        "createdAt": "2026-12-01T00:00:00Z"
    });
    for (saved, expected) in [(None, true), (Some(true), true), (Some(false), false)] {
        let mut fixture = legacy.clone();
        if let Some(saved) = saved {
            fixture["weeklyReview"] = json!(saved);
        }
        state
            .store
            .kv_set("settings", &fixture.to_string())
            .await
            .unwrap();
        let loaded = dispatch(&state, "app.bootstrap", None).await.unwrap();
        assert_eq!(loaded["settings"]["weeklyReview"], expected);

        dispatch(&state, "settings.update", Some(json!({"theme": "light"})))
            .await
            .unwrap();
        let saved = state.store.kv_get("settings").await.unwrap().unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&saved).unwrap()["weeklyReview"],
            expected
        );
    }
    cleanup(state).await;
}

#[tokio::test]
async fn the_review_counts_what_moved() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    onboard(&state).await;

    let done = dispatch(&state, "todo.create", Some(json!({"title": "修好缓存"})))
        .await
        .unwrap();
    dispatch(
        &state,
        "todo.update",
        Some(json!({"id": done["id"], "status": "done"})),
    )
    .await
    .unwrap();
    let waiting = dispatch(&state, "todo.create", Some(json!({"title": "等你看一眼"})))
        .await
        .unwrap();
    dispatch(
        &state,
        "todo.update",
        Some(json!({"id": waiting["id"], "status": "needs_me"})),
    )
    .await
    .unwrap();

    // The window is relative to the tick, so ask for the facts of the last week
    // rather than pinning a date the fresh Todos would fall outside of.
    let now = Utc::now();
    let facts = crate::weekly::facts(&state.store, now - chrono::Duration::days(7), now)
        .await
        .unwrap();
    assert!(facts.contains("完成 1 个 Todo"), "{facts}");
    assert!(facts.contains("修好缓存"), "{facts}");
    assert!(facts.contains("1 件需要你"), "{facts}");

    drop(consumer);
    cleanup(state).await;
}
