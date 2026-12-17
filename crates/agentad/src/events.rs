use crate::rpc::network_recovery;
use crate::state::AppState;
use agenta_core::service::{LEGACY_RESTART_NEEDS_ME_REASON, RESTART_NEEDS_ME_REASON};
use agenta_protocol::{
    ApprovalRequest, PlanStep, RuntimeAuthStatus, RuntimeKind, ServerEvent, Session, SessionEvent,
    SessionEventKind, SessionStatus, SessionTurnOutcome, StepStatus, TodoStatus,
};
use chrono::Utc;
use tokio::sync::mpsc;

const WAITING_APPROVAL_REASON: &str = "等待审批";
const WAITING_QUESTION_REASON: &str = "等待你的回答";
const WAITING_QUESTION_PREFIX: &str = "待回答：";
pub(crate) const FAILED_REASON: &str = agenta_core::service::SESSION_FAILED_REASON;

fn is_waiting_question_reason(reason: Option<&str>) -> bool {
    reason.is_some_and(|value| {
        value == WAITING_QUESTION_REASON || value.starts_with(WAITING_QUESTION_PREFIX)
    })
}

fn prompt_question_reason(event: &SessionEvent) -> Option<String> {
    let prompt_delivered = event.kind == SessionEventKind::QuestionRequested
        && event
            .data
            .as_ref()
            .and_then(|data| data["delivery"].as_str())
            == Some("prompt");
    if !prompt_delivered {
        return None;
    }
    let title = event
        .title
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    Some(match title {
        Some(title) => {
            let truncated: String = title.chars().take(60).collect();
            format!("{WAITING_QUESTION_PREFIX}{truncated}")
        }
        None => WAITING_QUESTION_REASON.to_string(),
    })
}

fn is_automatic_resume_event(event: &SessionEvent) -> bool {
    event
        .data
        .as_ref()
        .is_some_and(|data| data["autoResume"] == true && data["reason"] != "manualResume")
}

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
    if fallback.get("requestedMode").and_then(serde_json::Value::as_str)
        != Some(crate::conversation_provider::NATIVE_FULL_ACCESS)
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
    while let Some(mut delivery) = rx.recv().await {
        if let Err(error) = apply_delivery(&state, &mut delivery).await {
            tracing::warn!(%error, session_id = delivery.event.session_id, "failed to persist runtime event");
        }
    }
}

pub(crate) async fn apply_delivery(
    state: &AppState,
    delivery: &mut agenta_runtime::RuntimeEvent,
) -> anyhow::Result<()> {
    let _update = state.session_updates.lock().await;
    if !delivery.is_retired() {
        let current = delivery.projects_current_turn();
        record_locked(state, &mut delivery.event, current).await?;
        delivery.applied();
    }
    Ok(())
}

pub(crate) async fn record_locked(
    state: &AppState,
    event: &mut SessionEvent,
    current: bool,
) -> anyhow::Result<()> {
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
    if let Some(mut session) = session {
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
        let failed_turn = if current_turn && session.runtime == RuntimeKind::Codex
            && previous_status == SessionStatus::Running && session.pending_approval.is_none()
            && matches!(event.kind, SessionEventKind::TurnCompleted | SessionEventKind::Status)
            && event.status.as_deref() == Some("failed")
        {
            session.turn_id.clone()
        } else {
            None
        };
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
                    if matches!(
                        session.runtime,
                        agenta_protocol::RuntimeKind::Antigravity | agenta_protocol::RuntimeKind::Dsh
                    ) {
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
                    if let Some(turn_id) = event.data.as_ref().and_then(|data| data.get("turnId")) {
                        session.turn_id = turn_id.as_str().map(str::to_owned);
                    }
                    if let Some(status) = event.status.as_deref().and_then(parse_status) {
                        if !(previous_status == SessionStatus::Interrupted
                            && status == SessionStatus::WaitingInput
                            && session.turn_id.is_none())
                        {
                            session.status = status;
                            if status == SessionStatus::Failed && previous_status != SessionStatus::Failed {
                                session.unread = true;
                            }
                            if !matches!(status, SessionStatus::WaitingApproval) {
                                session.pending_approval = None;
                            }
                            if !matches!(
                                status,
                                SessionStatus::Running | SessionStatus::WaitingApproval
                            ) {
                                session.turn_id = None;
                            }
                        }
                    }
                }
            }
            SessionEventKind::ApprovalRequested if current => {
                if let Some(data) = event.data.clone() {
                    if let Ok(request) = serde_json::from_value::<ApprovalRequest>(data) {
                        session.pending_approval = Some(Box::new(request));
                    }
                }
            }
            SessionEventKind::ApprovalResolved if current => {
                let resolved_id = event.data.as_ref().and_then(|data| data.get("approvalId")).and_then(serde_json::Value::as_str);
                let remaining = event
                    .data
                    .as_ref()
                    .and_then(|data| data.get("remaining"))
                    .and_then(serde_json::Value::as_u64)
                    .unwrap_or(0);
                if session.pending_approval.as_ref().is_none_or(|pending| resolved_id.is_none_or(|id| pending.id == id)) {
                    if remaining == 0 {
                        session.pending_approval = None;
                        if session.status == SessionStatus::WaitingApproval {
                            session.status = SessionStatus::Running;
                        }
                    }
                }
            }
            SessionEventKind::UserMessage if current => {
                // A background follow-up can start before the previous result is read.
                if !is_automatic_resume_event(event) {
                    session.last_turn_at = Some(
                        session
                            .last_turn_at
                            .map_or(event.created_at, |previous| previous.max(event.created_at)),
                    );
                }
                session.last_turn_outcome = None;
            }
            SessionEventKind::TurnStarted if current => {
                session.last_turn_outcome = None;
            }
            SessionEventKind::TurnCompleted if current_turn => {
                let waiting_question = event
                    .data
                    .as_ref()
                    .and_then(|data| data.get("waitingQuestion"))
                    .and_then(serde_json::Value::as_bool)
                    == Some(true);
                let superseded = event
                    .data
                    .as_ref()
                    .and_then(|data| data.get("superseded"))
                    .and_then(serde_json::Value::as_bool)
                    .unwrap_or(false);
                if superseded {
                    session.status = SessionStatus::Starting;
                    session.last_turn_outcome = None;
                } else if waiting_question {
                    session.status = SessionStatus::WaitingInput;
                    session.last_turn_outcome = None;
                    session.unread = true;
                } else {
                    session.last_turn_outcome =
                        event.status.as_deref().and_then(SessionTurnOutcome::from_turn_status);
                    match session.last_turn_outcome {
                        Some(SessionTurnOutcome::Failed) => {
                            session.status = SessionStatus::Failed;
                            session.unread = true;
                        }
                        Some(SessionTurnOutcome::Interrupted) => {
                            session.status = SessionStatus::Interrupted
                        }
                        Some(SessionTurnOutcome::Completed) => {
                            session.status = SessionStatus::WaitingInput;
                            session.unread = true;
                        }
                        None => {}
                    }
                }
                session.pending_approval = None;
                session.turn_id = None;
            }
            SessionEventKind::Error if current => {
                // Errors can be recoverable; the runtime will emit a status
                // event if the session actually failed.
                if previous_status == SessionStatus::Starting
                    && session.turn_id.is_none()
                    && session.pending_approval.is_none()
                {
                    session.status = SessionStatus::WaitingInput;
                }
            }
            SessionEventKind::Notice => {
                // Native startup fallback is process-level config and can arrive before begin_send.
                if session.runtime == RuntimeKind::Antigravity {
                    apply_permission_fallback_notice(&mut session, event);
                }
            }
            _ => {}
        }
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
                work.notify_lead == Some(true) && work.accepted_at.is_none()
            })
            && session.todo_id.is_some()
        {
            agenta_core::delegation::save_member_reply(&state.store, &mut session, event).await?;
            if let Some(todo_id) = &session.todo_id {
                state.broadcast(ServerEvent::BackgroundChanged { todo_id: todo_id.clone() });
            }
            None
        } else {
            state.store.save_session_with_event(&mut session, event).await?;
            None
        };
        if session.runtime == RuntimeKind::Antigravity {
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
                state.observe_antigravity_auth(auth_status).await;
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
            if let Err(error) = sync_todo(
                state,
                &session,
                event,
                previous_status,
                previous_approval_title.as_deref(),
            )
            .await
            {
                tracing::warn!(%error, session_id = session.id, "failed to sync parent todo");
            }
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
        if current {
            if let Err(error) =
                crate::conversation_queue::after_event(state, &session, event, current_turn).await
            {
                tracing::warn!(error = %error.message, session_id = session.id, "failed to advance conversation queue");
            }
        }
    } else {
        state.store.append_event(event).await?;
        state.broadcast(ServerEvent::SessionEvent {
            event: event.clone(),
        });
    }
    Ok(())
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
    let prompt_question = prompt_question_reason(event);
    let question_released = waiting_question
        && matches!(
            event.kind,
            SessionEventKind::QuestionResolved
                | SessionEventKind::UserMessage
                | SessionEventKind::TurnStarted
        );
    // A provider may finish or interrupt a turn without a separate ApprovalResolved.
    let released = todo.status == TodoStatus::NeedsMe
        && ((resolving_approval
            && session.pending_approval.is_none()
            && session.status != SessionStatus::WaitingApproval)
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
    } else if prompt_question.is_some() {
        prompt_question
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

async fn remaining_reason(
    state: &AppState,
    todo_id: &str,
    current: &Session,
    restore_holds: bool,
) -> anyhow::Result<Option<String>> {
    let sessions = state.store.sessions_for_todo(todo_id).await?;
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

pub fn parse_status(value: &str) -> Option<SessionStatus> {
    match value {
        "starting" => Some(SessionStatus::Starting),
        "running" => Some(SessionStatus::Running),
        "waiting_approval" => Some(SessionStatus::WaitingApproval),
        "waiting_input" => Some(SessionStatus::WaitingInput),
        "completed" => Some(SessionStatus::Completed),
        "failed" => Some(SessionStatus::Failed),
        "interrupted" => Some(SessionStatus::Interrupted),
        "archived" => Some(SessionStatus::Archived),
        _ => None,
    }
}
