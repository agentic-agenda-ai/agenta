use crate::{conversation_queue, rpc, state::AppState};
use agenta_core::{
    automation::{self, Event},
    routines::{self, Changes},
};
use agenta_protocol::{
    CreateSessionParams, RuntimeKind, SendMessageParams, ServerEvent, SessionStatus, TodoStatus,
};
use anyhow::{anyhow, Context, Result};
use chrono::{Duration, Utc};
use serde::Deserialize;
use std::time::Duration as StdDuration;
use tokio::sync::watch;

const MAX_DELIVERY_ATTEMPTS: u32 = 3;

struct Limits {
    concurrent: i64,
    daily: i64,
    per_todo: i64,
}

impl Limits {
    fn from_env() -> Self {
        fn read(name: &str, default: i64) -> i64 {
            std::env::var(name)
                .ok()
                .and_then(|v| v.parse().ok())
                .filter(|v| *v > 0)
                .unwrap_or(default)
        }
        Self {
            concurrent: read("AGENTA_BACKGROUND_CONCURRENCY", 3),
            daily: read("AGENTA_BACKGROUND_RUNS_PER_DAY", 48),
            per_todo: read("AGENTA_TODO_RUNS_PER_DAY", 6),
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Start {
    todo_id: String,
    #[serde(default)]
    followup: bool,
    prompt: Option<String>,
    /// The session that asked for this run, when it is not a routine. An
    /// approval outcome must go back to the Agent that requested it.
    #[serde(default)]
    session_id: Option<String>,
}

fn broadcast(state: &AppState, changes: Changes) {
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

async fn finish(state: &AppState, event: &Event, problem: Option<&str>, pause: bool) -> Result<()> {
    broadcast(
        state,
        routines::finish(&state.store, event, problem, pause).await?,
    );
    Ok(())
}

pub(crate) async fn recover(state: &AppState) -> Result<()> {
    let _update = state.session_updates.lock().await;
    for event in automation::recover(&state.store).await? {
        finish(
            state,
            &event,
            Some("后台任务提交时守护进程中断，请核对会话后继续"),
            true,
        )
        .await?;
    }
    Ok(())
}

pub(crate) async fn run(state: AppState, mut stop: watch::Receiver<bool>) {
    let limits = Limits::from_env();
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
                    match next_event(&state, &limits).await {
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
        finish(
            state,
            &event,
            Some("后台运行的交付结果未能确认，请核对会话"),
            true,
        )
        .await?;
    }
    let now = Utc::now();
    broadcast(state, routines::tick(&state.store, now).await?);
    if let Some(todo) = crate::weekly::tick(state, now).await? {
        state.broadcast(ServerEvent::TodoUpserted { todo });
    }
    for item in agenta_core::reminders::tick(&state.store, now).await? {
        state.broadcast(ServerEvent::InboxUpserted { item });
    }
    Ok(())
}

async fn next_event(state: &AppState, limits: &Limits) -> Result<bool> {
    let _update = state.session_updates.lock().await;
    let Some(event) = automation::claim(&state.store, Utc::now()).await? else {
        return Ok(false);
    };
    let result = match event.kind.as_str() {
        "source" => {
            async {
                crate::sources::deliver(state, serde_json::from_value(event.payload.clone())?)
                    .await?;
                finish(state, &event, None, false).await
            }
            .await
        }
        "start" => start(state, &event, limits).await,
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
        }
    }
    Ok(true)
}

async fn wait_for_capacity(state: &AppState, event: &Event) -> Result<()> {
    automation::defer(&state.store, event, Utc::now() + Duration::seconds(5), None).await
}

async fn start(state: &AppState, event: &Event, limits: &Limits) -> Result<()> {
    let request: Start = serde_json::from_value(event.payload.clone())?;
    if request.followup
        && request
            .prompt
            .as_deref()
            .is_none_or(|p| p.trim().is_empty())
    {
        anyhow::bail!("缺少定时跟进内容");
    }
    let Some(todo) = state.store.get_todo(&request.todo_id).await? else {
        return finish(state, event, None, false).await;
    };
    // An approval outcome must reach the Agent even when the approved action
    // closed the Todo; a routine follow-up on a closed Todo must not start.
    let outcome_reply = request.session_id.is_some();
    if !todo.status.is_open() && !outcome_reply {
        return finish(state, event, None, false).await;
    }
    let sessions = state.store.sessions_for_todo(&todo.id).await?;
    if !request.followup && !sessions.is_empty() {
        // A person already started this Todo while its launch was queued.
        return finish(state, event, None, false).await;
    }
    if matches!(todo.status, TodoStatus::NeedsMe | TodoStatus::Blocked)
        || sessions.iter().any(|s| {
            matches!(
                s.status,
                SessionStatus::Starting | SessionStatus::Running | SessionStatus::WaitingApproval
            ) || s.pending_approval.is_some()
        })
    {
        return wait_for_capacity(state, event).await;
    }
    // An addressed run (an approval outcome) must never fall back to another
    // conversation: the result belongs to the Agent that asked for it.
    let previous = match request.session_id.as_deref() {
        Some(id) => sessions.iter().find(|s| {
            s.id == id && !matches!(s.status, SessionStatus::Archived | SessionStatus::Completed)
        }),
        None => sessions
            .iter()
            .find(|s| !matches!(s.status, SessionStatus::Archived | SessionStatus::Completed)),
    };
    if request.session_id.is_some() && previous.is_none() {
        return finish(state, event, Some("原会话已不可用，审批结果未送达"), false).await;
    }
    if let Some(s) = previous {
        let live = state.runtime_manager.is_running(&s.id).await;
        if live && !state.runtime_manager.events_settled(&s.id).await {
            return wait_for_capacity(state, event).await;
        }
        // An approval outcome is a new message, so an interrupted session can
        // still receive it (the runtime resumes or restarts). A scheduled
        // follow-up needs the original turn to be intact.
        let deliverable = s.status == SessionStatus::WaitingInput
            || (outcome_reply && s.status == SessionStatus::Interrupted);
        if !deliverable {
            return finish(
                state,
                event,
                Some("原会话已中断或失败，请核对后继续定时跟进"),
                false,
            )
            .await;
        }
        if !conversation_queue::list(state, &s.id)
            .await
            .map_err(|e| anyhow!(e.message))?
            .messages
            .is_empty()
        {
            return wait_for_capacity(state, event).await;
        }
        // A scheduled follow-up must not silently switch agents or directories
        // after the Todo is reassigned, or bypass a tightened workspace grant.
        let group = match &s.group_id {
            Some(id) => Some(state.store.get_group(id).await?.context("会话小组已移除")?),
            None => None,
        };
        if s.group_id != todo.group_id
            || (todo.assignee_is_explicit && todo.assignee_agent_id.as_ref() != Some(&s.agent_id))
            || (!todo.workspace_ids.is_empty()
                && !s
                    .workspace_id
                    .as_ref()
                    .is_some_and(|id| todo.workspace_ids.contains(id)))
            || (todo.temporary_workspace && s.workspace_id.is_some())
            || s.workspace_id
                .as_ref()
                .zip(group.as_ref())
                .is_some_and(|(id, g)| !g.allows_workspace(id))
        {
            return finish(
                state,
                event,
                Some("Todo 分配或工作区权限已变更，请确认定时跟进使用的会话"),
                false,
            )
            .await;
        }
        if !live
            && s.runtime != RuntimeKind::Fake
            && s.native_session_id
                .as_deref()
                .is_none_or(|id| id.trim().is_empty())
        {
            return finish(
                state,
                event,
                Some("原会话缺少可恢复的运行时标识，请手动继续"),
                false,
            )
            .await;
        }
    }
    let now = Utc::now();
    let counts = automation::run_counts(&state.store, &event.target, now).await?;
    if counts.day >= limits.daily || counts.target_day >= limits.per_todo {
        return finish(
            state,
            event,
            Some("已达到过去 24 小时的后台运行次数上限，请核对后继续"),
            true,
        )
        .await;
    }
    if counts.active >= limits.concurrent {
        return wait_for_capacity(state, event).await;
    }
    let session_id = previous
        .map(|s| s.id.clone())
        .unwrap_or_else(agenta_core::new_id);
    automation::reserve_dispatch(&state.store, event, &session_id, now).await?;
    let result = if previous.is_some() {
        let params = SendMessageParams {
            session_id,
            text: request.prompt.unwrap_or_default(),
            attachments: None,
        };
        rpc::send_session_locked(state, params).await
    } else {
        let initial_prompt = if request.followup {
            request.prompt.map(|check| {
                format!(
                    "Todo「{}」\n{}\n完成标准：{}\n\n本次定时跟进：\n{check}",
                    todo.title, todo.description, todo.done_when
                )
            })
        } else {
            request.prompt
        };
        let params = CreateSessionParams {
            todo_id: Some(todo.id),
            initial_prompt,
            ..Default::default()
        };
        rpc::create_session_locked(state, params, session_id)
            .await
            .map(|_| ())
    };
    match result {
        Ok(()) => finish(state, event, None, false).await,
        Err(error) => {
            finish(
                state,
                event,
                Some(&format!("后台启动失败：{}", error.message)),
                true,
            )
            .await
        }
    }
}
