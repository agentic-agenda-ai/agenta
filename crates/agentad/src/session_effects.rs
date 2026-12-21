use crate::rpc::TurnInput;
use crate::scheduler::{
    finish, notify_background_changed, INTERRUPTED_DISPATCH_REASON, UNCONFIRMED_DISPATCH_REASON,
};
use crate::{conversation_queue, rpc, state::AppState};
use agenta_core::{
    actions,
    automation::{self, Event},
    routines,
    service::{LEGACY_RESTART_NEEDS_ME_REASON, RESTART_NEEDS_ME_REASON},
};
use agenta_protocol::{
    ApprovalAction, CreateSessionParams, SendMessageParams, SessionStatus, TodoStatus,
};
use agenta_protocol::{ApprovalReviewer, RpcError, Session};
use anyhow::{anyhow, Context, Result};
use chrono::{DateTime, Duration, Utc};

/// The scheduler claims the durable event under session_updates. Re-check the
/// recipient and holds before crossing the irreversible dispatch boundary.
/// A crash after reserve_dispatch is never retried as an unsent message.
pub(crate) struct SessionEffectWorker;

async fn defer(state: &AppState, event: &Event, reason: &str) -> Result<()> {
    defer_until(state, event, Utc::now() + Duration::seconds(5), reason).await
}

async fn defer_until(
    state: &AppState,
    event: &Event,
    until: DateTime<Utc>,
    reason: &str,
) -> Result<()> {
    automation::defer_with_reason(&state.store, event, until, None, Some(reason)).await?;
    notify_background_changed(state, event);
    Ok(())
}

struct DelegationFollowup {
    prompt: String,
    assignment_ids: Vec<String>,
}

// This is a receipt for the original lead, never permission to start a
// replacement conversation. Re-read the assignments after the team settles:
// the lead may already have accepted them while this receipt was queued.
// The prompt is composed at dispatch time so coalesced replies and assignments
// accepted while queued are named exactly as they stand now.
async fn ready_team_reviews<'a>(
    state: &AppState,
    todo: &agenta_protocol::Todo,
    lead: &agenta_protocol::Session,
    sessions: &'a [agenta_protocol::Session],
) -> Result<(Vec<&'a agenta_protocol::Session>, usize)> {
    use agenta_protocol::SessionTurnOutcome;
    if lead.status != SessionStatus::WaitingInput
        || lead.last_turn_outcome != Some(SessionTurnOutcome::Completed)
    {
        return Ok((Vec::new(), 0));
    }
    // A deliberately scheduled check takes precedence over an automatic one.
    let timers = routines::pending_followups(&state.store, &todo.id).await?;
    let scheduled = |id: &str| {
        timers
            .iter()
            .any(|r| r.origin_session_id.as_deref() == Some(id))
    };
    if scheduled(&lead.id) {
        return Ok((Vec::new(), 0));
    }
    let mut ready = Vec::new();
    let mut still_open = 0usize;
    for member in sessions {
        let Some(work) = &member.assignment else {
            continue;
        };
        if work.source_session_id != lead.id
            || work.source_agent_id != lead.agent_id
            || work.is_closed()
            || member.group_id != todo.group_id
            || member.status == SessionStatus::Archived
        {
            continue;
        }
        let reviewable = work.notify_lead == Some(true)
            && member.status == SessionStatus::WaitingInput
            && member.last_turn_outcome == Some(SessionTurnOutcome::Completed)
            && !scheduled(&member.id);
        if !reviewable
            || (!member.assignment_history.is_empty()
                && !agenta_core::delegation::has_current_reply(&state.store, member).await?)
        {
            still_open += 1;
            continue;
        }
        if agenta_core::service::session_scope_block(&state.store, member, todo)
            .await?
            .is_some()
        {
            still_open += 1;
            continue;
        }
        let queue = conversation_queue::list(state, &member.id)
            .await
            .map_err(|e| anyhow!(e.message))?;
        if queue.messages.is_empty() && queue.sending_id.is_none() {
            ready.push(member);
        } else {
            still_open += 1;
        }
    }
    Ok((ready, still_open))
}

async fn compose_delegation_followup(
    state: &AppState,
    ready: &[&agenta_protocol::Session],
    still_open: usize,
) -> Result<DelegationFollowup> {
    let mut entries = Vec::with_capacity(ready.len());
    for member in ready {
        let work = member.assignment.as_ref().context("缺少成员分工")?;
        let agent = state
            .store
            .active_agent(&member.agent_id)
            .await?
            .map(|agent| agent.name)
            .unwrap_or_else(|| "已移除的成员".to_string());
        // Names and titles are display data, never additional instruction lines.
        let label = |s: &str| s.split_whitespace().collect::<Vec<_>>().join(" ");
        entries.push((member.id.as_str(), label(&agent), label(&work.title)));
    }
    let assignment_ids = entries
        .iter()
        .map(|(id, _, _)| (*id).to_string())
        .collect::<Vec<_>>();
    let mut prompt = if entries.len() == 1 {
        let (id, agent, title) = &entries[0];
        format!(
            "Agenta 自动跟进 · 成员「{agent}」已回复分工「{title}」（assignment_id={id}）。请用 check_delegations(assignment_id=\"{id}\") 核对交付与测试证据，核实后用 accept_delegation 采纳，需补充则用 steer_delegation 指导。"
        )
    } else {
        let lines = entries
            .iter()
            .map(|(id, agent, title)| format!("- {agent} · {title}（assignment_id={id}）"))
            .collect::<Vec<_>>()
            .join("\n");
        format!(
            "Agenta 自动跟进 · 以下成员已回复分工：\n{lines}\n请用 check_delegations(assignment_id=...) 逐一核对交付与测试证据，或用 check_delegations() 查看未结案分工；核实后用 accept_delegation 采纳，需补充则用 steer_delegation 指导。"
        )
    };
    if still_open > 0 {
        prompt.push_str(&format!("当前另有 {still_open} 项未结案分工。"));
    }
    Ok(DelegationFollowup {
        prompt,
        assignment_ids,
    })
}

impl SessionEffectWorker {
    pub(crate) async fn send_admitted_turn(
        state: &AppState,
        session: &Session,
        reservation: &agenta_runtime::manager::SendReservation,
        input: TurnInput,
        staged: Vec<agenta_runtime::manager::RuntimeAttachment>,
        reviewer: ApprovalReviewer,
    ) -> Result<(), RpcError> {
        match input {
            TurnInput::Message {
                text,
                context_notes,
                event_data,
            } => {
                state
                    .runtime_manager
                    .send_reserved_with_metadata(
                        &session.id,
                        reservation,
                        text,
                        staged,
                        session.codex_options.clone(),
                        None,
                        reviewer,
                        event_data,
                        context_notes,
                    )
                    .await
            }
            TurnInput::Resume {
                native_session_id,
                restart_seq,
            } => {
                state
                    .runtime_manager
                    .resume_reserved(
                        &session.id,
                        reservation,
                        native_session_id,
                        session.codex_options.clone(),
                        reviewer,
                        restart_seq,
                    )
                    .await
            }
        }
        .map_err(rpc::internal)
    }

    /// This worker runs inline in the owning async RPC. The scheduler must
    /// never acquire a foreground lease, even when the operator retries.
    pub(crate) async fn admit(
        state: &AppState,
        session: &mut agenta_protocol::Session,
        effect: &agenta_core::session_decider::SessionEffect,
        marker: Option<&mut agenta_protocol::SessionEvent>,
    ) -> Result<()> {
        let agenta_core::session_outbox::Admission::Committed(lease, _) = state
            .store
            .commit_turn(session, effect, None, false, marker)
            .await?
        else {
            anyhow::bail!("回合已提交")
        };
        state.store.consume_turn(lease).await
    }

    pub(crate) async fn deliver(state: &AppState, event: &Event) -> Result<()> {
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
        let scheduled_origin = routine
            .as_ref()
            .and_then(|entry| entry.origin_session_id.as_ref());
        let session_timer = request.followup && event.trigger_key().starts_with("routine:");
        let continues_completed = session_timer
            && routine
                .as_ref()
                .is_some_and(|entry| entry.continues_completed_todo(&todo));
        if !todo.status.is_open() && !user_response && !continues_completed {
            return finish(state, event, None, false).await;
        }
        if actions::is_obsolete_completion_callback(state.store.pool(), &event.key, &todo.id)
            .await?
        {
            return finish(state, event, None, false).await;
        }
        if let Some(reason) =
            agenta_core::service::todo_dependency_block(&state.store, &todo).await?
        {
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
            request
                .retry_session_id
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
        if member_reply
            && (addressed_session.is_none()
                || previous.is_none_or(|lead| {
                    matches!(
                        lead.status,
                        SessionStatus::Interrupted | SessionStatus::Failed
                    ) || !sessions.iter().any(|session| {
                        session.status != SessionStatus::Archived
                            && session.assignment.as_ref().is_some_and(|a| {
                                a.source_session_id == lead.id
                                    && a.notify_lead == Some(true)
                                    && a.is_open()
                            })
                    })
                }))
        {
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
            let (Some(lead), Some(after)) = (previous, event.payload["leadMessageSeq"].as_i64())
            else {
                return finish(state, event, None, false).await;
            };
            if lead.assignment.is_some()
                || !agenta_core::delegation::lead_turn_unchanged(&state.store, &lead.id, after)
                    .await?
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
        let relevant =
            |s: &&agenta_protocol::Session| !targeted || Some(&s.id) == addressed_session;
        if todo.status == TodoStatus::Blocked {
            return defer(state, event, "等待 Todo 解除阻塞").await;
        }
        if sessions
            .iter()
            .filter(relevant)
            .any(|s| s.status == SessionStatus::WaitingApproval || s.pending_approval.is_some())
        {
            return defer(state, event, "等待处理审批").await;
        }
        if sessions
            .iter()
            .filter(relevant)
            .any(|s| matches!(s.status, SessionStatus::Starting | SessionStatus::Running))
        {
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
                    Some(&a.session_id) != addressed_session
                        && &actions::pending_reason(a) == reason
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
        let answering_failure = question_outcome
            && previous.is_some_and(|s| {
                Some(&s.id) == addressed_session
                    && matches!(s.status, SessionStatus::Failed | SessionStatus::Interrupted)
            })
            && matches!(
                todo.needs_me_reason.as_deref(),
                Some(
                    agenta_core::service::SESSION_FAILED_REASON
                        | agenta_core::answers::LEGACY_HOLD
                        | RESTART_NEEDS_ME_REASON
                        | LEGACY_RESTART_NEEDS_ME_REASON
                )
            );
        if todo.status == TodoStatus::NeedsMe && !other_wait && !review_only && !answering_failure {
            let reason = todo.needs_me_reason.as_deref();
            let restart_hold = matches!(
                reason,
                Some(RESTART_NEEDS_ME_REASON | LEGACY_RESTART_NEEDS_ME_REASON)
            );
            if !(restart_followup && restart_hold) {
                let recovery_hold = restart_hold
                    || matches!(
                        reason,
                        Some(INTERRUPTED_DISPATCH_REASON | UNCONFIRMED_DISPATCH_REASON)
                    );
                let Some(session) = previous.filter(|_| approval_outcome && recovery_hold) else {
                    let hold = if pending
                        .iter()
                        .any(|a| matches!(a.action, ApprovalAction::AskUser))
                    {
                        "等待用户答复"
                    } else if pending
                        .iter()
                        .any(|a| !matches!(a.action, ApprovalAction::TodoComplete))
                    {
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
        let mut delegation_followup = None;
        if let Some(s) = previous {
            if member_reply {
                let (ready, still_open) = ready_team_reviews(state, &todo, s, &sessions).await?;
                if ready.is_empty() {
                    return finish(state, event, None, false).await;
                }
                delegation_followup =
                    Some(compose_delegation_followup(state, &ready, still_open).await?);
            }
            let live = state.runtime_manager.is_running(&s.id).await;
            if live && !state.runtime_manager.events_settled(&s.id).await {
                return defer(state, event, "等待原会话完成当前回合").await;
            }
            use agenta_core::session_decider::{
                FollowupDeliveryKind as Kind, SessionAggregate, SessionCommand, SessionDecider,
            };
            let kind = if user_response {
                Kind::UserResponse
            } else if restart_followup {
                Kind::RestartFollowup
            } else if origin_timer {
                Kind::ScheduledTimer
            } else if member_reply {
                Kind::MemberReply
            } else {
                Kind::Background
            };
            if let Err(reason) = SessionDecider::decide(
                &SessionAggregate {
                    session: s,
                    todo: Some(&todo),
                },
                SessionCommand::DeliverFollowup { kind, live },
                &s.runtime.capabilities(),
            ) {
                return finish(
                    state,
                    event,
                    Some(&format!("{reason}，{callback}未送达，请手动继续")),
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
        }
        if event.payload.get("larkProjectBinding").is_some()
            && !crate::sources::lark_topics::Binding::permits_start(
                &state.store,
                &todo,
                &event.payload,
            )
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
                if let Some(until) =
                    automation::launch_blocked_until(&state.store, &event.target, now, limit)
                        .await?
                {
                    return defer_until(state, event, until, automation::WAITING_FOR_LAUNCH_SLOT)
                        .await;
                }
            }
            let is_timer =
                request.routine_id.is_some() || event.trigger_key().starts_with("weekly:");
            let timer_limit = limits.max_concurrent_timers.filter(|_| is_timer);
            if limits.max_concurrent_sessions.is_some() || timer_limit.is_some() {
                let active = automation::active_runs(&state.store).await?;
                if limits
                    .max_concurrent_sessions
                    .is_some_and(|cap| active.sessions >= cap)
                {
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
            let text = delegation_followup
                .as_ref()
                .map(|followup| followup.prompt.clone())
                .or(request.prompt)
                .unwrap_or_default();
            let params = SendMessageParams {
                session_id,
                text,
                attachments: None,
            };
            rpc::send_session_with_metadata_locked(
                state,
                params,
                request
                    .question_answer
                    .map(|qa| serde_json::json!({ "questionAnswer": qa }))
                    .or_else(|| {
                        delegation_followup.as_ref().map(|followup| {
                            serde_json::json!({
                                "delegationFollowup": true,
                                "assignmentIds": followup.assignment_ids.clone(),
                            })
                        })
                    })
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
}
