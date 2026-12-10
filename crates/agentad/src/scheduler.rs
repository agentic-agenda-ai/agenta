use crate::{conversation_queue, rpc, state::AppState};
use agenta_core::{
    actions,
    automation::{self, Event},
    routines::{self, Changes},
    service::{LEGACY_RESTART_NEEDS_ME_REASON, RESTART_NEEDS_ME_REASON},
};
use agenta_protocol::{
    CreateSessionParams, RuntimeKind, SendMessageParams, ServerEvent, SessionStatus, TodoStatus,
};
use anyhow::{anyhow, Context, Result};
use chrono::{Duration, Utc};
use std::time::Duration as StdDuration;
use tokio::sync::watch;

const MAX_DELIVERY_ATTEMPTS: u32 = 3;
const INTERRUPTED_DISPATCH_REASON: &str = "后台任务提交时守护进程中断，请核对会话后继续";
const UNCONFIRMED_DISPATCH_REASON: &str = "后台运行的交付结果未能确认，请核对会话";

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

fn notify_background_changed(state: &AppState, event: &Event) {
    if let Some(todo_id) = event.target.strip_prefix("todo:") {
        state.broadcast(ServerEvent::BackgroundChanged {
            todo_id: todo_id.to_owned(),
        });
    }
}

async fn finish(state: &AppState, event: &Event, problem: Option<&str>, pause: bool) -> Result<()> {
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
        finish(state, &event, Some(UNCONFIRMED_DISPATCH_REASON), true).await?;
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
    next_event_inner(state, limits, true).await
}

async fn next_event_inner(
    state: &AppState,
    limits: &Limits,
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
        "start" => start(state, &event, limits).await,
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
    next_event_inner(
        state,
        &Limits {
            concurrent: i64::MAX,
            daily: i64::MAX,
            per_todo: i64::MAX,
        },
        false,
    )
    .await
}

async fn defer(state: &AppState, event: &Event, reason: &str) -> Result<()> {
    automation::defer_with_reason(
        &state.store,
        event,
        Utc::now() + Duration::seconds(5),
        None,
        Some(reason),
    )
    .await?;
    notify_background_changed(state, event);
    Ok(())
}

async fn start(state: &AppState, event: &Event, limits: &Limits) -> Result<()> {
    let request: automation::Start = serde_json::from_value(event.payload.clone())?;
    let Some(todo) = state.store.get_todo(&request.todo_id).await? else {
        return finish(state, event, None, false).await;
    };
    // The durable trigger key identifies user responses independently of their address.
    let approval_outcome = event.trigger_key().starts_with("approval:");
    let question_outcome = event.trigger_key().starts_with("question:");
    let user_response = approval_outcome || question_outcome;
    if !todo.status.is_open() && !user_response {
        return finish(state, event, None, false).await;
    }
    if actions::is_successful_completion_callback(state.store.pool(), &event.key, &todo.id).await? {
        return finish(state, event, None, false).await;
    }
    if let Some(reason) = agenta_core::service::todo_dependency_block(&state.store, &todo)
        .await? {
        return defer(state, event, &reason).await;
    }
    if request.followup
        && request
            .prompt
            .as_deref()
            .is_none_or(|p| p.trim().is_empty())
    {
        anyhow::bail!("缺少后台跟进内容");
    }
    let addressed_session = match (
        request
            .retry_session_id
            .as_ref()
            .or(request.session_id.as_ref()),
        &request.routine_id,
    ) {
        (Some(id), _) => Some(id.clone()),
        (None, Some(id)) => {
            // Older queued occurrences stored only the routine ID.
            let Some(routine) = routines::find(&state.store, id).await? else {
                return finish(state, event, Some("定时任务已不可用，跟进未送达"), false).await;
            };
            routine.origin_session_id
        }
        (None, None) => None,
    };
    let callback = if approval_outcome {
        "审批结果"
    } else if question_outcome {
        "问题答复"
    } else if event.trigger_key().starts_with("pr:") {
        "PR 状态更新"
    } else {
        "定时跟进"
    };
    let sessions = state.store.sessions_for_todo(&todo.id).await?;
    let previous = sessions.iter().find(|s| {
        !matches!(s.status, SessionStatus::Archived | SessionStatus::Completed)
            && addressed_session.as_ref().is_none_or(|id| s.id == *id)
    });
    if (addressed_session.is_some() && previous.is_none())
        || (user_response && addressed_session.is_none())
    {
        return finish(
            state,
            event,
            Some(&format!("原会话已不可用，{callback}未送达")),
            false,
        )
        .await;
    }
    if !request.followup && !sessions.is_empty() {
        // A person already started this Todo while its launch was queued.
        return finish(state, event, None, false).await;
    }
    if let Some(session) = previous {
        automation::record_origin(&state.store, event, &session.id).await?;
    }
    if todo.status == TodoStatus::Blocked
        || sessions.iter().any(|s| {
            matches!(
                s.status,
                SessionStatus::Starting | SessionStatus::Running | SessionStatus::WaitingApproval
            ) || s.pending_approval.is_some()
        })
    {
        return defer(state, event, "等待 Todo 解除阻塞或会话空闲").await;
    }
    if todo.status == TodoStatus::NeedsMe {
        let reason = todo.needs_me_reason.as_deref();
        let recovery_hold = matches!(
            reason,
            Some(
                INTERRUPTED_DISPATCH_REASON
                    | UNCONFIRMED_DISPATCH_REASON
                    | RESTART_NEEDS_ME_REASON
                    | LEGACY_RESTART_NEEDS_ME_REASON
            )
        );
        let Some(session) = previous.filter(|_| approval_outcome && recovery_hold) else {
            return defer(state, event, "等待处理 Todo 的「需要我」事项").await;
        };
        // Session recovery may have replaced an unrelated hold. Only a
        // recorded handoff failure for this exact session and Todo state
        // proves that the current hold came from its interrupted dispatch.
        if reason != Some(INTERRUPTED_DISPATCH_REASON)
            || !routines::dispatch_set_needs_me(&state.store, &todo, &session.id).await?
        {
            let problem = "无法确认「需要我」来自原会话的中断，审批结果未送达，请手动继续";
            tracing::warn!(key = %event.key, %problem);
            return finish(state, event, Some(problem), false).await;
        }
        if !actions::pending_for_todo(&state.store, &todo.id)
            .await?
            .is_empty()
        {
            return defer(state, event, "等待处理审批").await;
        }
        for session in &sessions {
            if state
                .runtime_manager
                .has_pending_approval(&session.id)
                .await
            {
                return defer(state, event, "等待处理审批").await;
            }
        }
    }
    if let Some(s) = previous {
        let live = state.runtime_manager.is_running(&s.id).await;
        if live && !state.runtime_manager.events_settled(&s.id).await {
            return defer(state, event, "等待原会话完成当前回合").await;
        }
        // An approval outcome is a new message, so an interrupted session can
        // still receive it (the runtime resumes or restarts). A scheduled
        // follow-up needs the original turn to be intact.
        let deliverable = s.status == SessionStatus::WaitingInput
            || (user_response && s.status == SessionStatus::Interrupted);
        if !deliverable {
            return finish(
                state,
                event,
                Some(&format!("原会话已中断或失败，{callback}未送达，请手动继续")),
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
            return defer(state, event, "等待原会话处理已排队的消息").await;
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
        return defer(state, event, "等待其他后台运行释放名额").await;
    }
    if event.payload.get("larkProjectBinding").is_some()
        && !crate::sources::lark_topics::Binding::permits_start(&state.store, &todo, &event.payload)
            .await?
    {
        return finish(
            state,
            event,
            Some("飞书项目绑定或执行授权已变更，请核对后重新安排"),
            true,
        )
        .await;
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
        rpc::send_session_with_metadata_locked(
            state,
            params,
            request
                .question_answer
                .map(|qa| serde_json::json!({ "questionAnswer": qa })),
        )
        .await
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
