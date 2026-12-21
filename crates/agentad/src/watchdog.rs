use crate::state::AppState;
use agenta_orch::{Watchdog, WatchdogAction};
use agenta_protocol::{ServerEvent, Session, SessionEvent, SessionEventKind, SessionStatus};
use anyhow::Result;
use chrono::{DateTime, Utc};

pub(crate) const STALLED_REASON: &str = "会话长时间没有新进展，请检查运行状态";
pub(crate) const STALLED_MARKER: &str = "stalled_turn";

pub(crate) async fn tick(state: &AppState) -> Result<()> {
    tick_at(state, Utc::now(), &Watchdog::daemon()).await
}

pub(crate) async fn tick_at(state: &AppState, now: DateTime<Utc>, policy: &Watchdog) -> Result<()> {
    for id in state.runtime_manager.live_session_ids().await {
        let _update = state.session_updates.for_session(&id).await;
        let Some(mut session) = state.store.get_session(&id).await? else {
            continue;
        };
        // A restored provider can be idle while the old turn still needs review.
        // Use its idle state for hibernation without changing the saved status.
        if session.status == SessionStatus::Interrupted
            && state.runtime_manager.idle_restart_attachment(&session.id).await
        {
            agenta_core::session_decider::SessionDecider::apply(&mut session, agenta_core::session_decider::SessionCommand::RestoreIdle)?;
        }
        match policy.action(&session, now) {
            Some(WatchdogAction::Hibernate) => {
                // A native setting may be acknowledged before its session write gets this lock.
                let Ok(_configure) = state.acp_model_updates.try_lock() else {
                    continue;
                };
                if state
                    .runtime_manager
                    .hibernate_if_idle(&session.id, session.native_session_id)
                    .await
                {
                    tracing::debug!(session_id = session.id, "released idle runtime");
                }
            }
            Some(WatchdogAction::NeedsAttention) => remind(state, &session).await?,
            None => {}
        }
    }
    Ok(())
}

async fn remind(state: &AppState, session: &Session) -> Result<()> {
    let Some(anchor) = state.runtime_manager.quiet_turn(&session.id).await else {
        return Ok(());
    };
    let _projection = match session.todo_id.as_deref() {
        Some(id) => Some(state.session_updates.projection(id).await),
        None => None,
    };
    let mut siblings = Vec::new();
    if let Some(id) = &session.todo_id {
        for sibling in state.runtime_manager.live_session_ids().await {
            if sibling == session.id {
                continue;
            }
            let Some(other) = state.store.get_session(&sibling).await? else {
                continue;
            };
            if other.todo_id.as_ref() != Some(id) {
                continue;
            }
            if other.pending_approval.is_some() || other.status == SessionStatus::WaitingApproval {
                return Ok(());
            }
            siblings.push(sibling);
        }
    }

    // One transaction makes retry after a partial write safe. The anchor is the
    // first running event in this turn; dismissing a reminder cannot rearm it.
    // Reserve the writer before reading MAX(seq), as in the normal event
    // append path. A concurrent commit can invalidate a deferred read snapshot.
    let mut tx = state.store.pool().begin_with("BEGIN IMMEDIATE").await?;
    let seq: i64 = sqlx::query_scalar(
        "SELECT COALESCE(MAX(seq), 0) + 1 FROM session_events WHERE session_id = ?",
    )
    .bind(&session.id)
    .fetch_one(&mut *tx)
    .await?;
    let mut notice =
        SessionEvent::new(&session.id, seq, SessionEventKind::Notice).text(STALLED_REASON);
    notice.id = format!("watchdog-{anchor}");
    notice.data = Some(serde_json::json!({"watchdog": STALLED_MARKER}));
    let timestamp = notice.created_at.to_rfc3339();
    let inserted = sqlx::query(
        "INSERT INTO session_events (id, session_id, seq, data, created_at)
         VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING",
    )
    .bind(&notice.id)
    .bind(&session.id)
    .bind(seq)
    .bind(serde_json::to_string(&notice)?)
    .bind(&timestamp)
    .execute(&mut *tx)
    .await?;
    if inserted.rows_affected() == 0 {
        return Ok(());
    }
    if let Some(id) = session.todo_id.as_deref() {
        let changed = sqlx::query(
            "UPDATE entities SET data = json_set(data, '$.status', 'needs_me',
             '$.needsMeReason', ?, '$.updatedAt', ?), updated_at = ?
             WHERE kind = 'todo' AND id = ? AND json_extract(data, '$.status') = 'in_progress'",
        )
        .bind(STALLED_REASON)
        .bind(&timestamp)
        .bind(&timestamp)
        .bind(id)
        .execute(&mut *tx)
        .await?;
        if changed.rows_affected() == 0 {
            return Ok(());
        }
    }
    let mut session = session.clone();
    session.event_count += 1;
    session.updated_at = notice.created_at;
    session.last_event_at = Some(notice.created_at);
    sqlx::query("UPDATE entities SET data = ?, updated_at = ? WHERE kind = 'session' AND id = ?")
        .bind(serde_json::to_string(&session)?)
        .bind(&timestamp)
        .bind(&session.id)
        .execute(&mut *tx)
        .await?;
    // A permission request or a new piece of output can arrive while SQLite is busy.
    if state.runtime_manager.quiet_turn(&session.id).await.as_ref() != Some(&anchor) {
        return Ok(());
    }
    for sibling in siblings {
        if state.runtime_manager.has_pending_approval(&sibling).await {
            return Ok(());
        }
    }
    tx.commit().await?;
    if let Some(id) = &session.todo_id {
        if let Some(todo) = state.store.get_todo(id).await? {
            state.broadcast(ServerEvent::TodoUpserted { todo });
        }
    }
    state.broadcast(ServerEvent::SessionEvent { event: notice });
    state.broadcast(ServerEvent::SessionUpserted { session });
    Ok(())
}
