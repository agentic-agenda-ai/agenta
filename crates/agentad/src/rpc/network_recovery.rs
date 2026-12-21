//! Continue an interrupted Codex stream using the original thread and empty input.
//! The scheduled notice is the durable claim. Admission replaces it under
//! session_updates before the runtime can see a request.
use super::*;
use agenta_runtime::codex::retryable_transport_error as transport_error;
use chrono::DateTime;

const DELAYS: [i64; 3] = [5, 15, 45];

#[derive(serde::Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Retry {
    turn_id: String,
    native_session_id: String,
    agent_id: String,
    todo_id: Option<String>,
    codex_account_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    source_seq: Option<i64>,
    attempt: i64,
    retry_at: DateTime<Utc>,
}

impl Retry {
    fn targets(&self, session: &Session) -> bool {
        session.native_session_id.as_ref() == Some(&self.native_session_id)
            && session.todo_id == self.todo_id
            && session.agent_id == self.agent_id
            && session.codex_account_id == self.codex_account_id
    }
}

fn enabled() -> bool {
    std::env::var("AGENTA_DISABLE_AUTO_RESUME").as_deref() != Ok("1")
}

async fn transport_failure(
    state: &AppState,
    event: &SessionEvent,
    turn: &str,
    native: &str,
) -> Result<bool, RpcError> {
    let data = event.data.as_ref().unwrap_or(&Value::Null);
    if data["threadId"].as_str().is_some_and(|id| id != native)
        || data["turnId"].as_str().is_some_and(|id| id != turn)
        || data["superseded"] == true
        || data["willRetry"] == true
    {
        return Ok(false);
    }
    if event.kind == SessionEventKind::TurnCompleted {
        if data["turn"]["id"].as_str() != Some(turn) {
            return Ok(false);
        }
        let error = &data["turn"]["error"];
        if !error.is_null() {
            return Ok(transport_error(error));
        }
    }
    // Some versions emit the reason only on the error notification. A retry
    // followed by progress, or a different turn's error, cannot authorize work.
    let raw = sqlx::query_scalar::<_, String>(
        "SELECT data FROM session_events WHERE session_id = ?
         AND json_extract(data, '$.kind') NOT IN ('status', 'notice')
         ORDER BY seq DESC LIMIT 1",
    )
    .bind(&event.session_id)
    .fetch_optional(state.store.pool())
    .await
    .map_err(internal)?;
    let Some(raw) = raw else { return Ok(false) };
    let error: SessionEvent = serde_json::from_str(&raw).map_err(internal)?;
    Ok(error.kind == SessionEventKind::Error
        && error.data.as_ref().is_some_and(|data| {
            data["turnId"] == turn
                && data["willRetry"] == false
                && data["retryableTransport"] == true
        }))
}

pub(crate) async fn prepare_failure(
    state: &AppState,
    session: &Session,
    turn: &str,
    event: &SessionEvent,
) -> Result<Option<SessionEvent>, RpcError> {
    if !enabled()
        || turn.trim().is_empty()
        || session.status != SessionStatus::Failed
        || !recoverable(session)
    {
        return Ok(None);
    }
    let Some(native) = session.native_session_id.as_deref() else {
        return Ok(None);
    };
    if !transport_failure(state, event, turn, native).await? {
        return Ok(None);
    }
    // This failure isn't in the log yet. Its notice is the adjacent event
    // in one transaction, so no retry can outlive a rolled-back failure.
    let Some(attempt) =
        service::next_continuation_attempt(&state.store, &session.id, turn, i64::MAX)
            .await
            .map_err(internal)?
    else {
        return Ok(None);
    };
    prepare_schedule(state, session, turn, None, attempt).await
}

async fn save_notice(
    state: &AppState,
    session: &mut Session,
    text: &str,
    data: Value,
) -> Result<i64, RpcError> {
    let mut event = SessionEvent::new(&session.id, 0, SessionEventKind::Notice).text(text);
    event.data = Some(data);
    state
        .store
        .save_session_with_event(session, &mut event)
        .await
        .map_err(internal)?;
    let seq = event.seq;
    state.broadcast(ServerEvent::SessionEvent { event });
    state.broadcast(ServerEvent::SessionUpserted {
        session: session.clone(),
    });
    Ok(seq)
}

async fn prepare_schedule(
    state: &AppState,
    session: &Session,
    turn: &str,
    source_seq: Option<i64>,
    attempt: i64,
) -> Result<Option<SessionEvent>, RpcError> {
    let Some(&delay) = DELAYS.get((attempt - 1) as usize) else {
        return Ok(None);
    };
    if !enabled()
        || !service::allows_native_recovery(&state.store, session)
            .await
            .map_err(internal)?
    {
        return Ok(None);
    }
    let retry = Retry {
        turn_id: turn.to_owned(),
        native_session_id: session.native_session_id.clone().unwrap_or_default(),
        agent_id: session.agent_id.clone(),
        todo_id: session.todo_id.clone(),
        codex_account_id: session.codex_account_id.clone(),
        source_seq,
        attempt,
        retry_at: Utc::now() + chrono::Duration::seconds(delay),
    };
    let mut data = json!({"networkRecovery": retry});
    data["networkRecovery"]["phase"] = json!("scheduled");
    let mut notice = SessionEvent::new(&session.id, 0, SessionEventKind::Notice)
        .text("模型连接中断，稍后自动续跑。");
    notice.data = Some(data);
    Ok(Some(notice))
}

pub(crate) fn publish_schedule(state: &AppState, notice: SessionEvent) {
    if let Some(retry) = scheduled(&notice) {
        arm(
            state.clone(),
            notice.session_id.clone(),
            notice.seq,
            retry.retry_at,
        );
    }
    state.broadcast(ServerEvent::SessionEvent { event: notice });
}

async fn schedule(
    state: &AppState,
    session: &mut Session,
    turn: &str,
    source_seq: i64,
    attempt: i64,
) -> Result<(), RpcError> {
    let Some(mut notice) =
        prepare_schedule(state, session, turn, Some(source_seq), attempt).await?
    else {
        return Ok(());
    };
    state
        .store
        .save_session_with_event(session, &mut notice)
        .await
        .map_err(internal)?;
    publish_schedule(state, notice);
    state.broadcast(ServerEvent::SessionUpserted {
        session: session.clone(),
    });
    Ok(())
}

fn scheduled(event: &SessionEvent) -> Option<Retry> {
    let data = event.data.as_ref()?.get("networkRecovery")?;
    if event.kind != SessionEventKind::Notice || data["phase"] != "scheduled" {
        return None;
    }
    serde_json::from_value(data.clone()).ok()
}

fn recoverable(session: &Session) -> bool {
    session.runtime.capabilities().supports_async_midturn_messages
        && matches!(
            session.status,
            SessionStatus::Interrupted | SessionStatus::Failed
        )
        && !crate::space_worker::is_shared_session(&session.id)
}

async fn pending(state: &AppState, session: &Session) -> Result<Option<(i64, Retry)>, RpcError> {
    // Codex can publish composer metadata and a second failed status after
    // turn/completed. Neither is a new user action or a change of target.
    let raw = sqlx::query_scalar::<_, String>(
        "SELECT data FROM session_events WHERE session_id = ?
         AND NOT (json_extract(data, '$.kind') = 'status' AND (
             COALESCE(json_extract(data, '$.status'), '') = 'failed'
             OR (json_extract(data, '$.status') IS NULL AND json_extract(data, '$.data.composer') IS NOT NULL)
         ))
         ORDER BY seq DESC LIMIT 1",
    )
    .bind(&session.id).fetch_optional(state.store.pool()).await.map_err(internal)?;
    let Some(raw) = raw else { return Ok(None) };
    let event: SessionEvent = serde_json::from_str(&raw).map_err(internal)?;
    Ok(scheduled(&event).map(|retry| (event.seq, retry)))
}

pub(super) async fn cancel_pending(
    state: &AppState,
    session: &mut Session,
    expected: Option<i64>,
    reason: &str,
) -> Result<bool, RpcError> {
    if !recoverable(session) {
        return Ok(false);
    }
    let Some((seq, retry)) = pending(state, session).await? else {
        return Ok(false);
    };
    if expected.is_some_and(|expected| expected != seq) {
        return Ok(false);
    }
    cancel(state, session, seq, &retry, reason).await?;
    Ok(true)
}

async fn cancel(
    state: &AppState,
    session: &mut Session,
    seq: i64,
    retry: &Retry,
    reason: &str,
) -> Result<(), RpcError> {
    let mut data = json!({"networkRecovery": {
        "phase": "cancelled", "scheduledSeq": seq, "attempt": retry.attempt,
        "turnId": retry.turn_id, "reason": reason,
    }});
    if reason == "user" {
        data["turnId"] = json!(retry.turn_id);
        data["stopRequested"] = json!(true);
    }
    save_notice(state, session, "已取消自动续跑。", data).await?;
    Ok(())
}

fn arm(state: AppState, id: String, seq: i64, at: DateTime<Utc>) {
    tokio::spawn(async move {
        while let Ok(wait) = (at - Utc::now()).to_std() {
            tokio::time::sleep(wait).await;
        }
        if let Err(error) = resume_due(&state, &id, seq, Utc::now()).await {
            tracing::warn!(session_id = id, error = %error.message, "Codex network recovery failed");
        }
    });
}

pub(super) async fn rearm(state: &AppState) -> Result<(), RpcError> {
    for session in state.store.list_sessions().await.map_err(internal)? {
        if !recoverable(&session) {
            continue;
        }
        if let Some((seq, retry)) = pending(state, &session).await? {
            arm(state.clone(), session.id, seq, retry.retry_at);
        }
    }
    Ok(())
}

async fn eligible(
    state: &AppState,
    session: &Session,
    seq: i64,
    retry: &Retry,
) -> Result<bool, RpcError> {
    let id = &session.id;
    if !enabled()
        || !recoverable(session)
        || !(1..=DELAYS.len() as i64).contains(&retry.attempt)
        || !retry.targets(session)
        || !service::allows_native_recovery(&state.store, session)
            .await
            .map_err(internal)?
        || service::next_continuation_attempt(
            &state.store,
            id,
            &retry.turn_id,
            retry.source_seq.unwrap_or(seq - 1),
        )
        .await
        .map_err(internal)?
        .is_none()
        || conversation_queue::list(state, id)
            .await?
            .sending_id
            .is_some()
    {
        return Ok(false);
    }
    let manager = &state.runtime_manager;
    Ok(!manager.is_running(id).await
        || (manager.is_ready(id).await
            && manager.events_settled(id).await
            && !manager.awaits_user_input(id).await
            && manager.interruptible_turn(id).await.is_none()))
}

pub(super) async fn resume_due(
    state: &AppState,
    id: &str,
    seq: i64,
    now: DateTime<Utc>,
) -> Result<(), RpcError> {
    let admitted = {
        let _update = state.session_updates.for_session(id).await;
        let Some(mut session) = state.store.get_session(id).await.map_err(internal)? else {
            return Ok(());
        };
        // Two timers can observe the same notice across a restart. Only one
        // can publish a transition out of scheduled.
        let Some((current, retry)) = pending(state, &session).await? else {
            return Ok(());
        };
        if current != seq || now < retry.retry_at {
            return Ok(());
        }
        match eligible(state, &session, seq, &retry).await {
            Ok(true) => {}
            result => {
                cancel(state, &mut session, seq, &retry, "ineligible").await?;
                return result.map(|_| ());
            }
        }
        Box::pin(admit_resume_locked(state, session, Some(seq))).await?
    };
    let deadline = tokio::time::Instant::now() + SEND_DELIVERY_BUDGET;
    Box::pin(deliver_admitted_send_unlocked(state, admitted, deadline)).await
}

// Persist the send boundary before passing the empty input to the runtime.
// If the daemon dies beyond this point without a turn ID, delivery is unknown.
pub(super) async fn before_send(state: &AppState, id: &str, seq: i64) -> Result<(), RpcError> {
    let Some(retry) = state
        .store
        .get_session_event(id, seq)
        .await
        .map_err(internal)?
        .as_ref()
        .and_then(scheduled)
    else {
        return Ok(());
    };
    let _update = state.session_updates.for_session(id).await;
    let mut session = state
        .store
        .get_session(id)
        .await
        .map_err(internal)?
        .ok_or_else(|| not_found("会话不存在"))?;
    if !retry.targets(&session)
        || session.status != SessionStatus::Starting
        || session.pending_approval.is_some()
        || session.turn_id.is_some()
    {
        return Err(conflict("当前会话不在可恢复的中断状态"));
    }
    let data = json!({"networkRecovery": {
        "phase": "dispatching", "scheduledSeq": seq, "turnId": retry.turn_id, "attempt": retry.attempt,
    }});
    save_notice(state, &mut session, "正在自动续跑原会话…", data).await?;
    Ok(())
}

// Called under session_updates, with a validated fresh restart marker. Only
// an unfinished preparation can be re-armed. Any later action invalidates it.
pub(super) async fn restore_unsent(
    state: &AppState,
    session: &mut Session,
    restart_seq: i64,
) -> Result<bool, RpcError> {
    if !recoverable(session) {
        return Ok(false);
    }
    let id = &session.id;
    let raw = sqlx::query_scalar::<_, String>(
        "SELECT data FROM session_events WHERE session_id = ? AND seq < ?
         AND NOT (json_extract(data, '$.kind') = 'status' AND json_extract(data, '$.status') IS NULL
                  AND json_extract(data, '$.data.composer') IS NOT NULL)
         ORDER BY seq DESC LIMIT 1",
    )
    .bind(id)
    .bind(restart_seq)
    .fetch_optional(state.store.pool())
    .await
    .map_err(internal)?;
    let Some(raw) = raw else { return Ok(false) };
    let event: SessionEvent = serde_json::from_str(&raw).map_err(internal)?;
    let Some(data) = event.data.as_ref().and_then(|d| d.get("networkRecovery")) else {
        return Ok(false);
    };
    if data["phase"] == "dispatching" {
        return Ok(true);
    }
    let Some(seq) = data["scheduledSeq"]
        .as_i64()
        .filter(|_| data["phase"] == "continuing")
    else {
        return Ok(false);
    };
    if let Some(retry) = state
        .store
        .get_session_event(id, seq)
        .await
        .map_err(internal)?
        .as_ref()
        .and_then(scheduled)
    {
        if eligible(state, session, seq, &retry).await? {
            schedule(
                state,
                session,
                &retry.turn_id,
                retry.source_seq.unwrap_or(seq - 1),
                retry.attempt + 1,
            )
            .await?;
        }
    }
    Ok(true)
}

// The existing runtime echoes the sequence only after Codex confirms the
// empty-input turn. Resolve its origin before storing or broadcasting the notice.
pub(crate) async fn label_phase(
    state: &AppState,
    event: &mut SessionEvent,
    seq: i64,
    phase: &str,
    error: Option<&str>,
) -> Result<(), RpcError> {
    let source = state
        .store
        .get_session_event(&event.session_id, seq)
        .await
        .map_err(internal)?;
    let Some(retry) = source.as_ref().and_then(scheduled) else {
        return Ok(());
    };
    let mut data = json!({"networkRecovery": {
        "phase": phase, "attempt": retry.attempt, "turnId": retry.turn_id, "scheduledSeq": seq,
    }});
    if phase == "resumed" {
        data["autoResume"] = json!(true);
        data["reason"] = json!("networkDisconnect");
    }
    if let Some(message) = error {
        data["networkRecovery"]["error"] = json!(message);
    }
    event.data = Some(data);
    Ok(())
}

pub(super) async fn after_refusal(
    state: &AppState,
    session: &mut Session,
    seq: i64,
    message: &str,
) -> Result<(), RpcError> {
    if !session.runtime.capabilities().supports_async_midturn_messages || !transport_error(&json!({"message": message})) {
        return Ok(());
    }
    let Some(source) = state
        .store
        .get_session_event(&session.id, seq)
        .await
        .map_err(internal)?
    else {
        return Ok(());
    };
    if let Some(retry) = scheduled(&source) {
        schedule(
            state,
            session,
            &retry.turn_id,
            retry.source_seq.unwrap_or(seq - 1),
            retry.attempt + 1,
        )
        .await?;
    } else if let Some(turn) = source
        .data
        .as_ref()
        .filter(|data| data["interruption"] == "daemonRestart")
        .and_then(|data| data["turnId"].as_str())
    {
        if let Some(attempt) =
            service::next_continuation_attempt(&state.store, &session.id, turn, seq)
                .await
                .map_err(internal)?
        {
            schedule(state, session, turn, seq, attempt + 1).await?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_explicit_transient_transport_errors_qualify() {
        for error in [
            json!({"codexErrorInfo": "responseStreamDisconnected"}),
            json!({"codexErrorInfo": {"responseStreamConnectionFailed": {"httpStatusCode": 503}}}),
            json!({"message": "stream disconnected before completion: stream closed before response.completed"}),
            json!({"additionalDetails": "tcp connect error: network is unreachable"}),
        ] {
            assert!(transport_error(&error), "{error}");
        }
        for error in [
            json!({"message": "channel closed"}),
            json!({"message": "timeout waiting for tool result"}),
            json!({"message": "continuation refused"}),
            json!({"codexErrorInfo": "usageLimitExceeded", "message": "connection reset by peer"}),
            json!({"codexErrorInfo": {"responseStreamDisconnected": {"httpStatusCode": 401}}}),
            json!({"codexErrorInfo": {"responseStreamConnectionFailed": {"httpStatusCode": 429}}}),
            json!({"message": "stream disconnected before completion: 403 Forbidden"}),
            json!({"message": "request cancelled: connection reset by peer"}),
        ] {
            assert!(!transport_error(&error), "{error}");
        }
    }
}
