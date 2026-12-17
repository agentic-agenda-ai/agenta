use crate::{conversation_queue, rpc, state::AppState};
use agenta_core::{
    actions,
    automation::{self, Event},
    routines::{self, Changes},
    service::{LEGACY_RESTART_NEEDS_ME_REASON, RESTART_NEEDS_ME_REASON},
};
use agenta_protocol::{
    ApprovalAction, BackgroundLaunchWindow, BackgroundLimits, CreateSessionParams, RuntimeKind,
    SendMessageParams, ServerEvent, SessionStatus, TodoStatus,
};
use anyhow::{anyhow, Result};
use chrono::{DateTime, Duration, Utc};
use std::time::Duration as StdDuration;
use tokio::sync::watch;

const MAX_DELIVERY_ATTEMPTS: u32 = 3;
const INTERRUPTED_DISPATCH_REASON: &str = "后台任务提交时守护进程中断，请核对会话后继续";
const UNCONFIRMED_DISPATCH_REASON: &str = "后台运行的交付结果未能确认，请核对会话";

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
        "start" => start(state, &event).await,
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

async fn defer(state: &AppState, event: &Event, reason: &str) -> Result<()> {
    defer_until(state, event, Utc::now() + Duration::seconds(5), reason).await
}

async fn defer_until(state: &AppState, event: &Event, until: DateTime<Utc>, reason: &str) -> Result<()> {
    automation::defer_with_reason(&state.store, event, until, None, Some(reason)).await?;
    notify_background_changed(state, event);
    Ok(())
}

// This is a receipt for the original lead, never permission to start a
// replacement conversation. Re-read the assignments after the team settles:
// the lead may already have accepted them while this receipt was queued.
async fn needs_team_review(
    state: &AppState,
    todo: &agenta_protocol::Todo,
    lead: &agenta_protocol::Session,
    sessions: &[agenta_protocol::Session],
) -> Result<bool> {
    use agenta_protocol::SessionTurnOutcome;
    if lead.status != SessionStatus::WaitingInput
        || lead.last_turn_outcome != Some(SessionTurnOutcome::Completed)
    {
        return Ok(false);
    }
    // A deliberately scheduled check takes precedence over an automatic one.
    let timers = routines::pending_followups(&state.store, &todo.id).await?;
    let scheduled = |id: &str| {
        timers.iter().any(|r| r.origin_session_id.as_deref() == Some(id))
    };
    if scheduled(&lead.id) {
        return Ok(false);
    }
    for member in sessions {
        let Some(work) = &member.assignment else { continue };
        if work.notify_lead != Some(true)
            || work.source_session_id != lead.id
            || work.source_agent_id != lead.agent_id
            || work.accepted_at.is_some()
            || member.status != SessionStatus::WaitingInput
            || member.last_turn_outcome != Some(SessionTurnOutcome::Completed)
            || scheduled(&member.id)
            || agenta_core::service::session_scope_block(&state.store, member, todo).await?.is_some()
        {
            continue;
        }
        let queue = conversation_queue::list(state, &member.id).await.map_err(|e| anyhow!(e.message))?;
        if queue.messages.is_empty() && queue.sending_id.is_none() {
            return Ok(true);
        }
    }
    Ok(false)
}

async fn start(state: &AppState, event: &Event) -> Result<()> {
    let request: automation::Start = serde_json::from_value(event.payload.clone())?;
    let Some(todo) = state.store.get_todo(&request.todo_id).await? else {
        return finish(state, event, None, false).await;
    };
    // The durable trigger key identifies user responses independently of their address.
    let approval_outcome = event.trigger_key().starts_with("approval:");
    let question_outcome = event.trigger_key().starts_with("question:");
    let user_response = approval_outcome || question_outcome;
    let member_reply = event.trigger_key().starts_with("delegation:");
    let routine = match &request.routine_id {
        Some(id) => routines::find(&state.store, id).await?,
        None => None,
    };
    let scheduled_origin = routine.as_ref().and_then(|entry| entry.origin_session_id.as_ref());
    let session_timer = request.followup && event.trigger_key().starts_with("routine:");
    let continues_completed = session_timer
        && routine.as_ref().is_some_and(|entry| entry.continues_completed_todo(&todo));
    if !todo.status.is_open() && !user_response && !continues_completed {
        return finish(state, event, None, false).await;
    }
    if actions::is_obsolete_completion_callback(state.store.pool(), &event.key, &todo.id).await? {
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
    let addressed_session = if continues_completed {
        scheduled_origin
    } else {
        request.retry_session_id
            .as_ref()
            .or(request.session_id.as_ref())
            // Older queued occurrences stored only the routine ID.
            .or(scheduled_origin)
    };
    if addressed_session.is_none() && request.routine_id.is_some() && routine.is_none() {
        return finish(state, event, Some("定时任务已不可用，跟进未送达"), false).await;
    }
    let callback = if approval_outcome {
        "审批结果"
    } else if member_reply {
        "成员交付跟进"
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
            && addressed_session.map_or_else(|| s.assignment.is_none(), |id| s.id == *id)
    });
    if member_reply && (addressed_session.is_none() || previous.is_none_or(|lead| {
        matches!(lead.status, SessionStatus::Interrupted | SessionStatus::Failed)
            || !sessions.iter().any(|session| {
                session.status != SessionStatus::Archived && session.assignment.as_ref().is_some_and(|a| {
                    a.source_session_id == lead.id && a.notify_lead == Some(true) && a.accepted_at.is_none()
                })
            })
    })) {
        return finish(state, event, None, false).await;
    }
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
    // Drop superseded receipts before the busy/approval checks. This runs
    // under session_updates, so the lead cannot change between here and send.
    if member_reply {
        let (Some(lead), Some(after)) = (previous, event.payload["leadMessageSeq"].as_i64()) else {
            return finish(state, event, None, false).await;
        };
        if lead.assignment.is_some()
            || !agenta_core::delegation::lead_turn_unchanged(&state.store, &lead.id, after).await?
        {
            return finish(state, event, None, false).await;
        }
    }
    if !request.followup && !sessions.is_empty() {
        // A person already started this Todo while its launch was queued.
        return finish(state, event, None, false).await;
    }
    if let Some(session) = previous {
        automation::record_origin(&state.store, event, &session.id).await?;
    }
    // A reply has exactly one recipient. An unrelated busy thread must
    // not deadlock a member waiting for the user while the lead waits on it.
    let targeted = addressed_session.is_some()
        && (user_response || session_timer)
        && !matches!(
            todo.needs_me_reason.as_deref(),
            Some(
                INTERRUPTED_DISPATCH_REASON
                    | UNCONFIRMED_DISPATCH_REASON
                    | RESTART_NEEDS_ME_REASON
                    | LEGACY_RESTART_NEEDS_ME_REASON
            )
        );
    let relevant = |s: &&agenta_protocol::Session| !targeted || Some(&s.id) == addressed_session;
    if todo.status == TodoStatus::Blocked {
        return defer(state, event, "等待 Todo 解除阻塞").await;
    }
    if sessions.iter().filter(relevant).any(|s| {
        s.status == SessionStatus::WaitingApproval || s.pending_approval.is_some()
    }) {
        return defer(state, event, "等待处理审批").await;
    }
    if sessions.iter().filter(relevant).any(|s| {
        matches!(s.status, SessionStatus::Starting | SessionStatus::Running)
    }) {
        return defer(state, event, "等待会话空闲").await;
    }
    let restart_followup = match previous {
        Some(session) if session_timer && scheduled_origin == Some(&session.id) => {
            agenta_core::service::restart_can_receive_followup(&state.store, session).await?
        }
        _ => false,
    };
    // Ordinary Todo schedules must not inherit the original session's exception.
    let origin_timer = session_timer
        && scheduled_origin.is_some()
        && scheduled_origin == addressed_session
        && routine.as_ref().and_then(|r| r.todo_id.as_ref()) == Some(&todo.id)
        && event.target == format!("todo:{}", todo.id);
    let check_holds = todo.status == TodoStatus::NeedsMe || restart_followup || origin_timer;
    let pending = if check_holds {
        actions::pending_for_todo(&state.store, &todo.id).await?
    } else {
        Vec::new()
    };
    // A pending delivery review alone must not starve a member receipt or a
    // return to the session that requested the timer. Keep the review intact.
    let review_only = (member_reply || origin_timer)
        && pending.iter().any(|action| {
            todo.needs_me_reason.as_deref() == Some(actions::pending_reason(action).as_str())
        })
        && pending
            .iter()
            .all(|action| matches!(action.action, ApprovalAction::TodoComplete));
    let other_wait = targeted
        && user_response
        && todo.needs_me_reason.as_ref().is_some_and(|reason| {
            pending.iter().any(|a| {
                Some(&a.session_id) != addressed_session && &actions::pending_reason(a) == reason
            }) || sessions
                .iter()
                .filter(|s| Some(&s.id) != addressed_session)
                .any(|s| {
                    s.pending_approval
                        .as_ref()
                        .is_some_and(|a| &a.title == reason)
                        || (s.status == SessionStatus::WaitingApproval && reason == "等待审批")
                })
        });
    if todo.status == TodoStatus::NeedsMe && !other_wait && !review_only {
        let reason = todo.needs_me_reason.as_deref();
        let restart_hold = matches!(reason, Some(RESTART_NEEDS_ME_REASON | LEGACY_RESTART_NEEDS_ME_REASON));
        if !(restart_followup && restart_hold) {
            let recovery_hold = restart_hold
                || matches!(reason, Some(INTERRUPTED_DISPATCH_REASON | UNCONFIRMED_DISPATCH_REASON));
            let Some(session) = previous.filter(|_| approval_outcome && recovery_hold) else {
                let hold = if pending.iter().any(|a| matches!(a.action, ApprovalAction::AskUser)) {
                    "等待用户答复"
                } else if pending.iter().any(|a| !matches!(a.action, ApprovalAction::TodoComplete)) {
                    "等待处理审批"
                } else {
                    "等待处理 Todo 的「需要我」事项"
                };
                return defer(state, event, hold).await;
            };
            // A handoff record binds this failure hold to the same session and Todo revision.
            if reason != Some(INTERRUPTED_DISPATCH_REASON)
                || !routines::dispatch_set_needs_me(&state.store, &todo, &session.id).await?
            {
                let problem = "无法确认「需要我」来自原会话的中断，审批结果未送达，请手动继续";
                tracing::warn!(key = %event.key, %problem);
                return finish(state, event, Some(problem), false).await;
            }
        }
    }
    if check_holds {
        if !review_only
            && pending
                .iter()
                .any(|a| !targeted || addressed_session == Some(&a.session_id))
        {
            return defer(state, event, "等待处理审批").await;
        }
        for session in sessions.iter().filter(relevant) {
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
        if member_reply && !needs_team_review(state, &todo, s, &sessions).await? {
            return finish(state, event, None, false).await;
        }
        let live = state.runtime_manager.is_running(&s.id).await;
        if live && !state.runtime_manager.events_settled(&s.id).await {
            return defer(state, event, "等待原会话完成当前回合").await;
        }
        let deliverable = s.status == SessionStatus::WaitingInput
            || ((user_response || restart_followup) && s.status == SessionStatus::Interrupted);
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
        if let Some(reason) =
            agenta_core::service::session_scope_block(&state.store, s, &todo).await?
        {
            return finish(state, event, Some(reason), false).await;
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
    let settings = state.store.settings(&state.home.to_string_lossy()).await?;
    let now = Utc::now();
    if let Some(limits) = settings.background_limits.filter(|limits| limits.enabled) {
        if let Some(limit) = limits.launch_window.as_ref().filter(|_| previous.is_none()) {
            if let Some(until) = automation::launch_blocked_until(&state.store, &event.target, now, limit).await? {
                return defer_until(state, event, until, automation::WAITING_FOR_LAUNCH_SLOT).await;
            }
        }
        let is_timer = request.routine_id.is_some() || event.trigger_key().starts_with("weekly:");
        let timer_limit = limits.max_concurrent_timers.filter(|_| is_timer);
        if limits.max_concurrent_sessions.is_some() || timer_limit.is_some() {
            let active = automation::active_runs(&state.store).await?;
            if limits.max_concurrent_sessions.is_some_and(|cap| active.sessions >= cap) {
                return defer(state, event, automation::WAITING_FOR_SESSION_SLOT).await;
            }
            if timer_limit.is_some_and(|cap| active.timers >= cap) {
                return defer(state, event, automation::WAITING_FOR_TIMER_SLOT).await;
            }
        }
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
                .map(|qa| serde_json::json!({ "questionAnswer": qa }))
                .or_else(|| member_reply.then(|| serde_json::json!({ "delegationFollowup": true })))
                .or_else(|| {
                    session_timer.then(|| {
                        serde_json::json!({
                            "scheduledFollowup": true,
                            "routineId": request.routine_id,
                        })
                    })
                }),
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
