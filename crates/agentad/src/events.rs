use agenta_core::native_questions::{is_waiting_question_reason, question_reason};
use crate::rpc::network_recovery;
use crate::state::AppState;
use agenta_core::service::{LEGACY_RESTART_NEEDS_ME_REASON, RESTART_NEEDS_ME_REASON};
use agenta_protocol::{
    PlanStep, RuntimeAuthStatus, ServerEvent, Session, SessionEvent, SessionEventKind,
    SessionStatus, SessionTurnOutcome, StepStatus, TodoStatus,
};
use chrono::Utc;
use tokio::sync::mpsc;

const WAITING_APPROVAL_REASON: &str = "等待审批";
pub(crate) const FAILED_REASON: &str = agenta_core::service::SESSION_FAILED_REASON;

fn apply_permission_fallback_notice(session: &mut Session, event: &SessionEvent) {
    if event.kind != SessionEventKind::Notice {
        return;
    }
    let Some(fallback) = event
        .data
        .as_ref()
        .and_then(|data| data.get("acpPermissionFallback"))
    else {
        return;
    };
    let Some(requested) = fallback["requestedMode"].as_str() else {
        return;
    };
    if requested != crate::conversation_provider::NATIVE_FULL_ACCESS {
        // Strict reattach can emit its composer snapshot before begin_send.
        // Persist a confirmed downgrade only while the rejected choice is still saved.
        if fallback["reason"] == "restricted"
            && fallback["saved"] == true
            && fallback["confirmed"] == true
            && fallback["runtime"] == session.runtime.as_str()
            && fallback["effectiveMode"] == "default"
        {
            if let Some(option) = session.acp_options.iter_mut().flatten().find(|option| {
                Some(option.config_id.as_str()) == fallback["configId"].as_str()
                    && option.value == requested
            }) {
                option.value = "default".into();
            }
        }
        return;
    }
    if session.runtime.capabilities().permission_preset
        != agenta_protocol::PermissionPreset::Antigravity
    {
        return;
    }
    let effective = fallback
        .get("effectiveMode")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty());
    if effective == Some(crate::conversation_provider::NATIVE_FULL_ACCESS) {
        return;
    }
    let Some(options) = session.acp_options.as_mut() else {
        return;
    };
    let Some(launch) = options
        .iter()
        .find(|selection| {
            selection.value == crate::conversation_provider::NATIVE_FULL_ACCESS
        })
        .cloned()
    else {
        return;
    };
    options.retain(|selection| {
        selection.value != crate::conversation_provider::NATIVE_FULL_ACCESS
    });
    if let Some(effective) = effective {
        let mode_config_id = if launch.config_id.trim().is_empty() {
            "mode".to_owned()
        } else {
            launch.config_id.clone()
        };
        options.retain(|selection| {
            selection.config_id != "mode" && selection.config_id != mode_config_id
        });
        options.push(agenta_protocol::AcpOptionSelection {
            config_id: mode_config_id,
            value: effective.to_owned(),
        });
    }
    if options.is_empty() {
        session.acp_options = None;
    }
}

pub async fn consume(
    state: AppState,
    mut rx: mpsc::UnboundedReceiver<agenta_runtime::RuntimeEvent>,
) {
    use futures::{stream::FuturesUnordered, StreamExt};
    use std::collections::{HashMap, VecDeque};
    // One in-flight delivery per session preserves provider order without
    // blocking unrelated streams behind a slow session or a history rewrite.
    let mut pending = HashMap::<String, VecDeque<agenta_runtime::RuntimeEvent>>::new();
    let mut active = FuturesUnordered::new();
    let mut open = true;
    let run = |mut delivery: agenta_runtime::RuntimeEvent| {
        let state = &state;
        async move {
            if let Err(error) = apply_delivery(state, &mut delivery).await {
                tracing::warn!(%error, session_id = delivery.event.session_id, "failed to persist runtime event");
            }
            delivery.event.session_id.clone()
        }
    };
    while open || !active.is_empty() {
        tokio::select! {
            event = rx.recv(), if open => {
                let Some(event) = event else { open = false; continue };
                let id = &event.event.session_id;
                if let Some(queue) = pending.get_mut(id) {
                    queue.push_back(event);
                } else {
                    pending.insert(id.clone(), VecDeque::new());
                    active.push(run(event));
                }
            }
            Some(id) = active.next(), if !active.is_empty() => {
                if let Some(next) = pending.get_mut(&id).and_then(VecDeque::pop_front) {
                    active.push(run(next));
                } else {
                    pending.remove(&id);
                }
            }
        }
    }
}

pub(crate) async fn apply_delivery(
    state: &AppState,
    delivery: &mut agenta_runtime::RuntimeEvent,
) -> anyhow::Result<()> {
    let _update = state.session_updates.for_session(&delivery.event.session_id).await;
    if !delivery.is_retired() {
        let current = delivery.projects_current_turn();
        let projection = persist_locked(state, &mut delivery.event, current).await?;
        // A waiting_input event is durable now. Mark it applied before the
        // queue checks whether the old process can be safely retired.
        delivery.applied();
        advance_queue(state, &delivery.event, projection).await;
    }
    Ok(())
}

fn tier_notice_key(event: &SessionEvent) -> Option<String> {
    if event.kind != SessionEventKind::Notice {
        return None;
    }
    let (tier, rest) = event.text.as_deref()?.strip_prefix("Configured service tier ")?
        .split_once(" is not advertised as supported for model ")?;
    let model = rest.split_whitespace().next()?.trim_matches('`');
    Some(format!("tier-warning:{}:{}:{model}", event.session_id, tier.trim_matches('`')))
}

/// Called during queue admission under the session lock. A notice cannot
/// complete a turn and must never recursively advance that same queue.
pub(crate) async fn notice_during_admission(
    state: &AppState,
    session_id: &str,
    text: &str,
) -> anyhow::Result<()> {
    let mut notice = SessionEvent::new(session_id, 0, SessionEventKind::Notice);
    notice.text = Some(text.to_owned());
    persist_locked(state, &mut notice, false).await?;
    Ok(())
}

pub(crate) async fn record_locked(
    state: &AppState,
    event: &mut SessionEvent,
    current: bool,
) -> anyhow::Result<()> {
    let projection = persist_locked(state, event, current).await?;
    advance_queue(state, event, projection).await;
    Ok(())
}

async fn advance_queue(
    state: &AppState,
    event: &SessionEvent,
    projection: Option<(Session, bool)>,
) {
    if let Some((session, current_turn)) = projection {
        if let Err(error) =
            crate::conversation_queue::after_event(state, &session, event, current_turn).await
        {
            tracing::warn!(error = %error.message, session_id = session.id, "failed to advance conversation queue");
        }
    }
}

async fn persist_locked(
    state: &AppState,
    event: &mut SessionEvent,
    current: bool,
) -> anyhow::Result<Option<(Session, bool)>> {
    if event.kind == SessionEventKind::QuestionRequested
        && crate::conversation_interaction::questions::is_replay(&state.store,event).await? {
        return Ok(None);
    }
    let tier_warning = tier_notice_key(event);
    if let Some(key) = &tier_warning {
        if state.store.kv_get(key).await?.is_some() {
            return Ok(None);
        }
    }
    if event.kind == SessionEventKind::Notice {
        if let Some(seq) = event.data.as_ref()
            .filter(|data| data["autoResume"] == true && data["reason"] == "daemonRestart")
            .and_then(|data| data["restartSeq"].as_i64())
        {
            network_recovery::label_phase(state, event, seq, "resumed", None)
                .await.map_err(|error| anyhow::anyhow!(error.message))?;
        }
    }
    let session = state.store.get_session(&event.session_id).await?;
    if session
        .as_ref()
        .and_then(|s| s.assignment.as_ref())
        .is_some_and(|w| w.cancelled_at.is_some())
    {
        // Cancellation already persisted the expiry of every pending interaction.
        return Ok(None);
    }
    if let Some(session) = session.as_ref().filter(|_| current) {
        let turn = event
            .data
            .as_ref()
            .and_then(|data| data.pointer("/turn/id"))
            .and_then(serde_json::Value::as_str);
        if session
            .turn_id
            .as_deref()
            .zip(turn)
            .is_none_or(|(active, observed)| active == observed)
        {
            crate::conversation_checkpoints::on_event(state, session, event).await;
        }
    }
    let projection = if let Some(mut session) = session {
        let previous_status = session.status;
        let completed_turn_id = event
            .data
            .as_ref()
            .and_then(|data| data.pointer("/turn/id"))
            .and_then(serde_json::Value::as_str);
        let current_turn = current
            && session
                .turn_id
                .as_deref()
                .zip(completed_turn_id)
                .is_none_or(|(current, complete)| current == complete);
        let previous_approval_title = session
            .pending_approval
            .as_ref()
            .map(|approval| approval.title.clone());
        // Terminal events clear the native turn ID. Only its active owner can
        // schedule a continuation, never the following duplicate idle status.
        let failed_turn = if current_turn
            && session
                .runtime
                .capabilities()
                .supports_async_midturn_messages
            && previous_status == SessionStatus::Running
            && session.pending_approval.is_none()
            && matches!(
                event.kind,
                SessionEventKind::TurnCompleted | SessionEventKind::Status
            )
            && event.status.as_deref() == Some("failed")
        {
            session.turn_id.clone()
        } else {
            None
        };
        if current
            && matches!(
                event.kind,
                SessionEventKind::Status
                    | SessionEventKind::ApprovalRequested
                    | SessionEventKind::ApprovalResolved
                    | SessionEventKind::TurnStarted
                    | SessionEventKind::UserMessage
                    | SessionEventKind::TurnCompleted
                    | SessionEventKind::Error
            )
        {
            use agenta_core::session_decider::{SessionCommand, SessionDecider};
            SessionDecider::apply(&mut session, SessionCommand::ApplyRuntimeEvent(event))?;
        }
        match event.kind {
            SessionEventKind::Status => {
                if let Some(native_id) = event
                    .data
                    .as_ref()
                    .and_then(|data| data.get("nativeSessionId"))
                    .and_then(serde_json::Value::as_str)
                {
                    session.native_session_id = Some(native_id.to_string());
                }
                if current {
                    if session.runtime.capabilities().acp_options() {
                        let composer = event.data.as_ref().and_then(|data| data.get("composer"));
                        if let Some(mode) = composer.and_then(|data| data["permissionMode"].as_str()) {
                            let config_id = composer
                                .and_then(|data| data["permissionModeConfigId"].as_str())
                                .or_else(|| {
                                    composer
                                        .and_then(|data| data["options"].as_array())
                                        .and_then(|options| {
                                            options
                                                .iter()
                                                .find(|option| option["category"] == "mode")
                                        })
                                        .and_then(|option| option["id"].as_str())
                                })
                                .unwrap_or("mode");
                            let launch_authorized =
                                crate::conversation_provider::has_authorized_launch_mode(
                                    session.acp_options.as_deref(),
                                );
                            // A runtime must never grant itself the launch-only mode, and
                            // ordinary updates must keep an already-authorized startup mode.
                            if mode != crate::conversation_provider::NATIVE_FULL_ACCESS
                                && !launch_authorized
                            {
                                let options = session.acp_options.get_or_insert_with(Vec::new);
                                options.retain(|selection| {
                                    selection.config_id != "mode" && selection.config_id != config_id
                                });
                                options.push(agenta_protocol::AcpOptionSelection {
                                    config_id: config_id.into(),
                                    value: mode.into(),
                                });
                            }
                        }
                        session.acp_options = crate::conversation_provider::sanitize_acp_options(
                            session.acp_options.take(),
                        );
                    }
                }
            }
            SessionEventKind::Notice => {
                if session.runtime.capabilities().acp_options() {
                    apply_permission_fallback_notice(&mut session, event);
                }
            }
            _ => {}
        }
        crate::conversation_interaction::questions::refresh_sidebar(&mut session, event);
        let mut schedule = None;
        if let Some(turn) = failed_turn {
            match network_recovery::prepare_failure(state, &session, &turn, event).await {
                Ok(notice) => schedule = notice,
                Err(error) => tracing::warn!(error = %error.message, session_id = session.id, "could not schedule Codex recovery"),
            }
        }
        if session.last_turn_at.is_none() {
            session.last_turn_at = Some(
                state
                    .store
                    .latest_user_turn_at(&session.id)
                    .await
                    .ok()
                    .flatten()
                    .unwrap_or(session.created_at),
            );
        }
        // Commit the terminal event, snapshot and optional retry claim together.
        // A process exit between writes must not lose the retry or repeat it.
        let schedule = if let Some(notice) = schedule {
            let mut pair = [event.clone(), notice];
            state.store.save_session_with_events(&mut session, &mut pair).await?;
            let [failure, scheduled] = pair;
            *event = failure;
            Some(scheduled)
        } else if current_turn
            && event.kind == SessionEventKind::TurnCompleted
            && matches!(previous_status, SessionStatus::Running | SessionStatus::Starting)
            && session.last_turn_outcome == Some(SessionTurnOutcome::Completed)
            && session.assignment.as_ref().is_some_and(|work| {
                work.notify_lead == Some(true) && work.is_open()
            })
            && session.todo_id.is_some()
        {
            agenta_core::delegation::save_member_reply(&state.store, &mut session, event).await?;
            if let Some(todo_id) = &session.todo_id {
                state.broadcast(ServerEvent::BackgroundChanged { todo_id: todo_id.clone() });
            }
            None
        } else {
            state
                .store
                .save_session_with_event(&mut session, event)
                .await?;
            None
        };
        if session.runtime.capabilities().acp_options() {
            let data = event.data.as_ref();
            let auth_status = match event.kind {
                SessionEventKind::Error
                    if data.and_then(|data| data["reason"].as_str())
                        == Some("authentication_required") =>
                {
                    Some(RuntimeAuthStatus::AuthenticationRequired)
                }
                SessionEventKind::TurnCompleted
                    if current_turn
                        && event.status.as_deref().and_then(SessionTurnOutcome::from_turn_status)
                            == Some(SessionTurnOutcome::Completed) =>
                {
                    Some(RuntimeAuthStatus::Authenticated)
                }
                _ => None,
            };
            if let Some(auth_status) = auth_status {
                // An auth rejection can arrive before the subprocess has
                // begun projecting turn status.
                state
                    .observe_runtime_auth(session.runtime, auth_status)
                    .await;
            }
        }
        let terminal_status = event.kind == SessionEventKind::Status
            && matches!(
                session.status,
                SessionStatus::Failed | SessionStatus::Interrupted | SessionStatus::Completed
            );
        let approval_finished = previous_status == SessionStatus::WaitingApproval
            && session.status == SessionStatus::WaitingInput;
        if current_turn
            && (event.kind == SessionEventKind::TurnCompleted || terminal_status || approval_finished)
        {
            match agenta_core::routines::settle_run(
                &state.store,
                &session.id,
                event.created_at,
                session.status,
                agenta_orch::Watchdog::default().max_consecutive_failures,
            )
            .await
            {
                Ok(Some(routine)) => state.broadcast(ServerEvent::RoutineUpserted { routine }),
                Err(error) => tracing::warn!(%error, session_id = %session.id, "could not record background run outcome"),
                Ok(None) => {}
            }
        }
        if current_turn {
            if let Err(error) = Box::pin(sync_todo(
                state,
                &session,
                event,
                previous_status,
                previous_approval_title.as_deref(),
            ))
            .await
            {
                tracing::warn!(%error, session_id = session.id, "failed to sync parent todo");
            }
        }
        // The terminal event is durable. Defer only redundant replay data.
        if current_turn && event.kind == SessionEventKind::TurnCompleted
            && event.status.as_deref().and_then(SessionTurnOutcome::from_turn_status)
                == Some(SessionTurnOutcome::Completed)
        {
            state.maintenance.enqueue(&event.session_id, event.seq);
        }
        if matches!(event.kind, SessionEventKind::AssistantMessage | SessionEventKind::FileChange) {
            crate::conversation_artifacts::index_after_event(state, &session);
        }
        state.broadcast(ServerEvent::SessionEvent {
            event: event.clone(),
        });
        if let Some(notice) = schedule {
            network_recovery::publish_schedule(state, notice);
        }
        state.broadcast(ServerEvent::SessionUpserted {
            session: session.clone(),
        });
        current.then_some((session, current_turn))
    } else {
        state.store.append_event(event).await?;
        state.broadcast(ServerEvent::SessionEvent {
            event: event.clone(),
        });
        None
    };
    if let Some(key) = tier_warning {
        state.store.kv_set(&key, "shown").await?;
    }
    Ok(projection)
}

async fn sync_todo(
    state: &AppState,
    session: &Session,
    event: &SessionEvent,
    previous_status: SessionStatus,
    previous_approval_title: Option<&str>,
) -> anyhow::Result<()> {
    let Some(todo_id) = session.todo_id.as_deref() else {
        return Ok(());
    };
    let _projection = state.session_updates.projection(todo_id).await;
    let Some(mut todo) = state.store.get_todo(todo_id).await? else {
        return Ok(());
    };
    if matches!(todo.status, TodoStatus::Done | TodoStatus::Archived) {
        return Ok(());
    }

    let status = if event.kind == SessionEventKind::Status {
        event.status.as_deref().and_then(parse_status)
    } else {
        None
    };
    let stalled = todo.status == TodoStatus::NeedsMe
        && todo.needs_me_reason.as_deref() == Some(crate::watchdog::STALLED_REASON);
    let resolving_approval = previous_approval_title
        .is_some_and(|title| todo.needs_me_reason.as_deref() == Some(title))
        || (previous_status == SessionStatus::WaitingApproval
            && todo.needs_me_reason.as_deref() == Some(WAITING_APPROVAL_REASON));
    let mut changed = false;
    let clears_stalled = matches!(
        event.kind,
        SessionEventKind::UserMessage
            | SessionEventKind::TurnStarted
            | SessionEventKind::AssistantMessage
            | SessionEventKind::AssistantDelta
            | SessionEventKind::ReasoningDelta
            | SessionEventKind::Reasoning
            | SessionEventKind::ToolStarted
            | SessionEventKind::ToolOutputDelta
            | SessionEventKind::ToolCompleted
            | SessionEventKind::FileChange
            | SessionEventKind::Plan
    ) || (event.kind == SessionEventKind::TurnCompleted
        && event.status.as_deref() != Some("failed"))
        || matches!(
            status,
            Some(
                SessionStatus::Starting
                    | SessionStatus::Running
                    | SessionStatus::WaitingInput
                    | SessionStatus::Interrupted
                    | SessionStatus::Completed
            )
        );
    let running = status == Some(SessionStatus::Running);
    let failed = status == Some(SessionStatus::Failed)
        || (event.kind == SessionEventKind::TurnCompleted
            && session.status == SessionStatus::Failed);
    let waiting_question = todo.status == TodoStatus::NeedsMe
        && is_waiting_question_reason(todo.needs_me_reason.as_deref());
    // Consult only interaction boundaries. Streaming deltas must not read
    // the transcript or flip a running Todo to NeedsMe.
    let finished = event.kind == SessionEventKind::TurnCompleted
        && !failed && !matches!(event.status.as_deref(), Some("failed" | "interrupted" | "cancelled"))
        && !event.data.as_ref().is_some_and(|d| d["superseded"] == true);
    let pending_reason = if finished || matches!(event.kind,
        SessionEventKind::QuestionRequested | SessionEventKind::QuestionResolved)
    {
        pending_question_reason(state, session, finished).await?
    } else {
        None
    };
    let question_released = waiting_question
        && (finished || matches!(
            event.kind,
            SessionEventKind::QuestionResolved
                | SessionEventKind::UserMessage
                | SessionEventKind::TurnStarted
        ));
    // A provider may finish or interrupt a turn without a separate ApprovalResolved.
    let answered = agenta_core::answers::carries_answer(event)
        && agenta_core::answers::owns_hold(
            &state.store,
            session,
            todo.needs_me_reason.as_deref().unwrap_or_default(),
        )
        .await?;
    let released = todo.status == TodoStatus::NeedsMe
        && ((resolving_approval
            && session.pending_approval.is_none()
            && session.status != SessionStatus::WaitingApproval)
            || answered
            || question_released
            || (stalled && clears_stalled)
            || (running
                && matches!(
                    todo.needs_me_reason.as_deref(),
                    Some(FAILED_REASON | RESTART_NEEDS_ME_REASON | LEGACY_RESTART_NEEDS_ME_REASON)
                )));
    let reason = if status == Some(SessionStatus::WaitingApproval) {
        Some(
            session
                .pending_approval
                .as_ref()
                .map(|a| a.title.clone())
                .or_else(|| event.title.clone())
                .unwrap_or_else(|| WAITING_APPROVAL_REASON.to_string()),
        )
    } else if event.kind == SessionEventKind::ApprovalRequested {
        session.pending_approval.as_ref().map(|a| a.title.clone())
    } else if pending_reason.is_some() && session.pending_approval.is_none()
        && (todo.status != TodoStatus::NeedsMe || waiting_question || released)
    {
        pending_reason
    } else if released || failed || running {
        remaining_reason(state, todo_id, session, released || failed).await?
    } else {
        None
    };
    if let Some(reason) = reason {
        if todo.status != TodoStatus::NeedsMe
            || todo.needs_me_reason.as_deref() != Some(reason.as_str())
        {
            todo.status = TodoStatus::NeedsMe;
            todo.needs_me_reason = Some(reason);
            changed = true;
        }
    } else if released {
        todo.status = TodoStatus::InProgress;
        todo.needs_me_reason = None;
        changed = true;
    } else if running && matches!(todo.status, TodoStatus::Ready | TodoStatus::Unscheduled) {
        if let Some(todo) = state.store.mark_todo_started(todo_id).await? {
            state.broadcast(ServerEvent::TodoUpserted { todo });
        }
    }
    if event.kind == SessionEventKind::Plan && owns_plan(state, &todo, session).await? {
        let steps = parse_plan(event);
        if !steps.is_empty() {
            let done = steps
                .iter()
                .filter(|step| step.status == StepStatus::Done)
                .count();
            todo.progress = ((done * 100) / steps.len()) as i32;
            todo.plan_session_id = Some(session.id.clone());
            todo.plan = steps;
            changed = true;
        }
    }

    if changed {
        todo.updated_at = Utc::now();
        state.store.save_todo(&todo).await?;
        state.broadcast(ServerEvent::TodoUpserted { todo });
    }
    Ok(())
}

// Keep an independent conversation from replacing the shared plan. An
// archived, detached or reassigned owner hands it off on the next plan event.
async fn owns_plan(
    state: &AppState,
    todo: &agenta_protocol::Todo,
    session: &Session,
) -> anyhow::Result<bool> {
    if session.assignment.is_some()
        || agenta_core::service::session_scope_block(&state.store, session, todo)
            .await?
            .is_some()
    {
        return Ok(false);
    }
    let Some(id) = todo
        .plan_session_id
        .as_ref()
        .filter(|id| **id != session.id)
    else {
        return Ok(true);
    };
    let Some(owner) = state.store.get_session(id).await? else {
        return Ok(true);
    };
    Ok(matches!(
        owner.status,
        SessionStatus::Completed | SessionStatus::Archived
    ) || agenta_core::service::session_scope_block(&state.store, &owner, todo)
        .await?
        .is_some())
}

async fn pending_question_reason(
    state: &AppState, session: &Session, finished: bool,
) -> anyhow::Result<Option<String>> {
    let open = crate::conversation_interaction::questions::pending(&state.store, &session.id).await?;
    // Async questions hold the Todo once the turn is no longer advancing,
    // including after a restart interrupted or failed the session. This
    // matches the settled states produced by restart recovery.
    let settled = finished
        || matches!(
            session.status,
            SessionStatus::Completed
                | SessionStatus::WaitingInput
                | SessionStatus::Interrupted
                | SessionStatus::Failed
        );
    Ok(open.iter().find(|q| q.blocking)
        .or_else(|| open.iter().find(|q| settled && q.asynchronous()))
        .map(|q| question_reason(&q.event)))
}

async fn remaining_reason(
    state: &AppState,
    todo_id: &str,
    current: &Session,
    restore_holds: bool,
) -> anyhow::Result<Option<String>> {
    let mut sessions = state.store.sessions_for_todo(todo_id).await?;
    sessions.retain(|s| s.assignment.as_deref().is_none_or(|work| work.is_open()));
    for session in &sessions {
        if session.id == current.id || session.status == SessionStatus::Archived {
            continue;
        }
        if let Some(approval) = &session.pending_approval {
            return Ok(Some(approval.title.clone()));
        }
        if session.status == SessionStatus::WaitingApproval
            || state
                .runtime_manager
                .has_pending_approval(&session.id)
                .await
        {
            return Ok(Some(WAITING_APPROVAL_REASON.to_string()));
        }
    }
    // An ordinary start shouldn't resurrect historical failures after dismissal.
    if !restore_holds {
        return Ok(None);
    }
    if let Some(reason) =
        agenta_core::actions::next_pending_reason_on(state.store.pool(), todo_id).await?
    {
        return Ok(Some(reason));
    }
    if sessions.iter().any(|s| s.status == SessionStatus::Failed) {
        return Ok(Some(FAILED_REASON.to_string()));
    }
    for sibling in &sessions {
        if sibling.status != SessionStatus::Archived {
            if let Some(reason) = pending_question_reason(state, sibling, false).await? {
                return Ok(Some(reason));
            }
        }
    }
    let mut interrupted = false;
    for sibling in sessions {
        if sibling.id == current.id
            || !matches!(
                sibling.status,
                SessionStatus::Starting | SessionStatus::Running | SessionStatus::Interrupted
            )
        {
            continue;
        }
        // A crash between append_event and save_session can leave event_count
        // behind the log. Use the actual tail to identify the outstanding hold.
        let last: Option<String> = sqlx::query_scalar(
            "SELECT data FROM session_events WHERE session_id=? ORDER BY seq DESC LIMIT 1",
        )
        .bind(&sibling.id)
        .fetch_optional(state.store.pool())
        .await?;
        let Some(last) = last else { continue };
        let Some(data) = serde_json::from_str::<SessionEvent>(&last)?.data else {
            continue;
        };
        if sibling.status == SessionStatus::Running
            && data["watchdog"] == crate::watchdog::STALLED_MARKER
        {
            return Ok(Some(crate::watchdog::STALLED_REASON.to_string()));
        }
        if matches!(
            sibling.status,
            SessionStatus::Interrupted | SessionStatus::Starting
        ) && ((data["interruption"] == "daemonRestart"
            && data["previousTurnOutcome"] == "unknown")
            || matches!(
                data["restartRecovery"]["phase"].as_str(),
                Some("restoring" | "restored" | "continuing" | "continuationFailed" | "failed")
            ))
        {
            interrupted = true;
        }
    }
    // As in restart recovery, keep a queued answer deliverable when another
    // session releases its approval. Stalls and pending actions still apply.
    if interrupted
        && !agenta_core::actions::has_queued_question_reply_on(state.store.pool(), todo_id, None)
            .await?
    {
        return Ok(Some(RESTART_NEEDS_ME_REASON.to_string()));
    }
    Ok(None)
}

/// Rewinding drops the suffix after the selected prompt from visible history.
/// A Todo held only by a native prompt or async question in that suffix must
/// release or fall back to the same remaining holds as live `sync_todo`.
pub(crate) async fn sync_todo_after_history_rewind(
    state: &AppState,
    session: &Session,
) -> anyhow::Result<()> {
    let Some(todo_id) = session.todo_id.as_deref() else {
        return Ok(());
    };
    // Rewind holds the exclusive session barrier; the shared Todo projection
    // stays the innermost lock, matching live event ingestion.
    let _projection = state.session_updates.projection(todo_id).await;
    let Some(mut todo) = state.store.get_todo(todo_id).await? else {
        return Ok(());
    };
    let held = todo.status == TodoStatus::NeedsMe
        && is_waiting_question_reason(todo.needs_me_reason.as_deref());
    if !held && todo.status != TodoStatus::InProgress {
        return Ok(());
    }
    // Rewinding an answer restores the question. Only look for other holds
    // when actually releasing one, so ordinary edits don't revive old failures.
    let reason = match pending_question_reason(state, session, false).await? {
        None if held => remaining_reason(state, todo_id, session, true).await?,
        reason => reason,
    };
    let status = if reason.is_some() {
        TodoStatus::NeedsMe
    } else if held {
        TodoStatus::InProgress
    } else {
        return Ok(());
    };
    if todo.status == status && todo.needs_me_reason == reason {
        return Ok(());
    }
    todo.status = status;
    todo.needs_me_reason = reason;
    todo.updated_at = Utc::now();
    state.store.save_todo(&todo).await?;
    state.broadcast(ServerEvent::TodoUpserted { todo });
    Ok(())
}

fn parse_plan(event: &SessionEvent) -> Vec<PlanStep> {
    let Some(data) = event.data.as_ref() else {
        return Vec::new();
    };
    let items = data
        .get("steps")
        .and_then(serde_json::Value::as_array)
        .or_else(|| data.get("plan").and_then(serde_json::Value::as_array));
    let Some(items) = items else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| {
            let title = item
                .get("title")
                .or_else(|| item.get("step"))
                .or_else(|| item.get("content"))
                .and_then(serde_json::Value::as_str)?
                .trim();
            if title.is_empty() {
                return None;
            }
            let status = match item
                .get("status")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("pending")
            {
                "completed" | "done" | "success" => StepStatus::Done,
                "in_progress" | "inProgress" | "running" | "active" => StepStatus::Running,
                "blocked" => StepStatus::Blocked,
                "failed" | "error" => StepStatus::Failed,
                _ => StepStatus::Pending,
            };
            Some(PlanStep {
                id: uuid::Uuid::new_v4().to_string(),
                title: title.to_string(),
                status,
                agent_id: None,
                detail: None,
                started_at: None,
                completed_at: None,
            })
        })
        .collect()
}

pub use agenta_core::session_decider::parse_status;
