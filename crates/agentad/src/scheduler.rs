use crate::{session_effects::SessionEffectWorker, state::AppState};
use agenta_core::{
    automation::{self, Event},
    routines::{self, Changes},
};
use agenta_protocol::{BackgroundLaunchWindow, BackgroundLimits, ServerEvent};
use anyhow::{anyhow, Result};
use chrono::{Duration, Utc};
use std::time::Duration as StdDuration;
use tokio::sync::watch;

const MAX_DELIVERY_ATTEMPTS: u32 = 3;
pub(super) const INTERRUPTED_DISPATCH_REASON: &str = "后台任务提交时守护进程中断，请核对会话后继续";
pub(super) const UNCONFIRMED_DISPATCH_REASON: &str = "后台运行的交付结果未能确认，请核对会话";

pub(crate) fn legacy_background_limits() -> Option<BackgroundLimits> {
    fn read(name: &str) -> Option<u32> {
        std::env::var(name).ok()?.parse().ok().filter(|count| *count > 0)
    }
    let sessions = read("AGENTA_BACKGROUND_CONCURRENCY");
    let total = read("AGENTA_BACKGROUND_RUNS_PER_DAY");
    let per_todo = read("AGENTA_TODO_RUNS_PER_DAY");
    // Only import an administrator's explicit overrides. A stored preference
    // takes precedence, including one that explicitly disables all limits.
    (sessions.is_some() || total.is_some() || per_todo.is_some()).then_some(BackgroundLimits {
        enabled: true,
        max_concurrent_sessions: Some(sessions.unwrap_or(3)),
        max_concurrent_timers: None,
        launch_window: Some(BackgroundLaunchWindow {
            hours: 24,
            max_total: Some(total.unwrap_or(48)),
            max_per_todo: Some(per_todo.unwrap_or(6)),
        }),
    })
}

fn broadcast(state: &AppState, changes: Changes) {
    if let Some((session, event)) = changes.failed_answer {
        state.broadcast(ServerEvent::SessionUpserted { session });
        state.broadcast(ServerEvent::SessionEvent { event });
    }
    for todo in changes.todos {
        state.broadcast(ServerEvent::TodoUpserted { todo });
    }
    for routine in changes.routines {
        state.broadcast(ServerEvent::RoutineUpserted { routine });
    }
    for item in changes.inbox {
        state.broadcast(ServerEvent::InboxUpserted { item });
    }
}

pub(super) fn notify_background_changed(state: &AppState, event: &Event) {
    if let Some(todo_id) = event.target.strip_prefix("todo:") {
        state.broadcast(ServerEvent::BackgroundChanged {
            todo_id: todo_id.to_owned(),
        });
    }
}

pub(super) async fn finish(
    state: &AppState,
    event: &Event,
    problem: Option<&str>,
    pause: bool,
) -> Result<()> {
    broadcast(
        state,
        routines::finish(&state.store, event, problem, pause).await?,
    );
    notify_background_changed(state, event);
    Ok(())
}

pub(crate) async fn recover(state: &AppState) -> Result<()> {
    let _update = state.session_updates.lock().await;
    for event in automation::recover(&state.store).await? {
        finish(state, &event, Some(INTERRUPTED_DISPATCH_REASON), true).await?;
    }
    automation::background::recover_quota_blocked_followups(&state.store).await?;
    automation::recheck_limit_waits(&mut *state.store.pool().acquire().await?).await?;
    Ok(())
}

pub(crate) async fn run(state: AppState, mut stop: watch::Receiver<bool>) {
    let mut interval = tokio::time::interval(StdDuration::from_secs(2));
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut watchdog_timer = tokio::time::interval(StdDuration::from_secs(30));
    watchdog_timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        tokio::select! {
            biased;
            _ = stop.changed() => break,
            _ = watchdog_timer.tick() => {
                if let Err(error) = crate::watchdog::tick(&state).await {
                    tracing::warn!(%error, "watchdog tick failed");
                }
            }
            _ = interval.tick() => {
                if let Err(error) = tick(&state).await {
                    tracing::warn!(%error, "background timer tick failed");
                }
                // Polling `gh` is a network call, so it runs outside the
                // session lock the timer tick holds.
                if let Err(error) = crate::pr_watch::tick(&state, Utc::now()).await {
                    tracing::warn!(%error, "pull request poll failed");
                }
                if let Err(error) = crate::delivery::tick(&state, Utc::now()).await {
                    tracing::warn!(%error, "delivery worker failed");
                }
                for _ in 0..32 {
                    if *stop.borrow() { return; }
                    match next_event_inner(&state, true).await {
                        Ok(true) => {}
                        Ok(false) => break,
                        Err(error) => {
                            tracing::warn!(%error, "background event worker failed");
                            break;
                        }
                    }
                }
            }
        }
    }
}

async fn tick(state: &AppState) -> Result<()> {
    let _update = state.session_updates.lock().await;
    // A storage failure after a provider handoff needs the same treatment as a crash.
    // This single worker finishes delivery before the next tick can start.
    for event in automation::unconfirmed_dispatches(&state.store).await? {
        finish(state, &event, Some(UNCONFIRMED_DISPATCH_REASON), true).await?;
    }
    let now = Utc::now();
    broadcast(state, routines::tick(&state.store, now).await?);
    for item in agenta_core::reminders::tick(&state.store, now).await? {
        state.broadcast(ServerEvent::InboxUpserted { item });
    }
    Ok(())
}

async fn next_event_inner(
    state: &AppState,
    spawn_chief_review: bool,
) -> Result<bool> {
    // Todo pause/resume uses this same lock. Check the persisted pause on
    // claim, after acquiring it, even if the entry was queued before pause.
    let update = state.session_updates.lock().await;
    let Some(event) = automation::claim(&state.store, Utc::now()).await? else {
        return Ok(false);
    };
    if event.kind == crate::chief_review::EVENT_KIND {
        // Release session_updates before gathering git diff or invoking run_oneshot.
        drop(update);
        if spawn_chief_review {
            tokio::spawn({
                let state = state.clone();
                async move {
                    if let Err(error) = crate::chief_review::deliver(&state, &event).await {
                        tracing::warn!(%error, key = %event.key, "chief review delivery failed");
                        let _ =
                            finish(&state, &event, Some(&error.to_string()), false).await;
                    }
                }
            });
        } else if let Err(error) = crate::chief_review::deliver(state, &event).await {
            tracing::warn!(%error, key = %event.key, "chief review delivery failed");
            let _ = finish(state, &event, Some(&error.to_string()), false).await;
        }
        return Ok(true);
    }
    let result = match event.kind.as_str() {
        "source" => {
            async {
                crate::sources::deliver_persisted(state, event.payload.clone()).await?;
                finish(state, &event, None, false).await
            }
            .await
        }
        "start" => SessionEffectWorker::deliver(state, &event).await,
        agenta_core::spaces::FOLLOWUP_EVENT => {
            // The Hub commits the queue lease, shared run and plan together.
            // A storage error leaves the lease recoverable without a runtime handoff.
            agenta_core::spaces::deliver_followup(&state.store, &event, Utc::now()).await?;
            return Ok(true);
        }
        other => Err(anyhow!("未知后台事件 {other}")),
    };
    if let Err(error) = result {
        tracing::warn!(%error,key=%event.key,"could not deliver background event");
        let message = error.to_string();
        if event.attempts + 1 >= MAX_DELIVERY_ATTEMPTS {
            finish(state, &event, Some(&message), true).await?;
        } else {
            let delay = Duration::seconds(2 << event.attempts);
            automation::defer(&state.store, &event, Utc::now() + delay, Some(&message)).await?;
            notify_background_changed(state, &event);
        }
    }
    Ok(true)
}

#[cfg(test)]
pub(crate) async fn deliver_next_for_test(state: &AppState) -> Result<bool> {
    next_event_inner(state, false).await
}
