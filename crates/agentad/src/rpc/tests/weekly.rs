use super::*;
use chrono::{Datelike, TimeZone, Weekday};
use chrono::Local;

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
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    assert_eq!(monday(9).with_timezone(&Local).weekday(), Weekday::Mon);

    let created = crate::weekly::tick(&state, monday(9)).await.unwrap();
    let todo = created.expect("Monday morning should open a review");
    assert!(todo.title.starts_with("周回顾"), "{}", todo.title);
    assert!(!todo.description.is_empty());
    assert!(todo.source.as_ref().is_some_and(|source| source.label == "周回顾"));

    // The same week must not open a second review, even after a restart.
    assert!(crate::weekly::tick(&state, monday(10)).await.unwrap().is_none());
    assert!(crate::weekly::tick(&state, monday(9) + chrono::Duration::days(3))
        .await
        .unwrap()
        .is_none());

    drop(consumer);
    cleanup(state).await;
}

#[tokio::test]
async fn the_review_waits_for_monday_morning() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));

    // Sunday evening and Monday before 9:00 are both too early.
    let sunday = monday(9) - chrono::Duration::hours(12);
    assert!(crate::weekly::tick(&state, sunday).await.unwrap().is_none());
    assert!(crate::weekly::tick(&state, monday(8)).await.unwrap().is_none());

    drop(consumer);
    cleanup(state).await;
}

#[tokio::test]
async fn turning_the_review_off_stops_it() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut settings = state.store.settings("").await.unwrap();
    settings.weekly_review = false;
    state.store.save_settings(&settings).await.unwrap();

    assert!(crate::weekly::tick(&state, monday(9)).await.unwrap().is_none());

    drop(consumer);
    cleanup(state).await;
}

#[tokio::test]
async fn the_review_counts_what_moved() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));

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
