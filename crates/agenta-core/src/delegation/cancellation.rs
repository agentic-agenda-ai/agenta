use super::*;
use crate::session_decider::{SessionCommand, SessionDecider};
use agenta_protocol::SessionEvent;
use sqlx::SqliteConnection;

pub struct Cancellation {
    pub session_id: String,
    pub todo_id: String,
    pub lead_agent_id: String,
    pub reason: String,
    pub taken_over: bool,
}

pub struct Cancelled {
    pub session: Session,
    pub actions: Vec<PendingAction>,
    pub routines: Vec<String>,
    pub events: Vec<SessionEvent>,
    pub todo: Option<Todo>,
}

/// The caller holds the session writer lock and BEGIN IMMEDIATE. A replacement
/// must reserve its initial turn on this same connection before commit.
pub async fn cancel_on(
    conn: &mut SqliteConnection,
    spec: &Cancellation,
    replacement: Option<&str>,
    now: DateTime<Utc>,
) -> Result<Cancelled> {
    let reason = spec.reason.trim();
    ensure!(
        (1..=500).contains(&reason.chars().count()),
        "取消原因须为 1 至 500 字"
    );
    let id = &spec.session_id;
    let mut todo = Store::get_todo_on(&mut *conn, &spec.todo_id)
        .await?
        .context("Todo 不存在")?;
    let mut session: Session = Store::get_on(&mut *conn, "session", id)
        .await?
        .context("分工不存在")?;
    ensure!(
        todo.status.is_open()
            && session.todo_id.as_ref() == Some(&todo.id)
            && session.group_id.is_some()
            && session.group_id == todo.group_id
            && session.status != SessionStatus::Archived
            && replacement != Some(id.as_str()),
        "分工归属已变更或已结束"
    );
    let work = session.assignment.as_deref().context("会话没有关联分工")?;
    ensure!(
        work.is_open() && work.source_agent_id == spec.lead_agent_id,
        "分工已结案或授权已变更"
    );
    let source = work.source_session_id.clone();
    let approval = session.pending_approval.clone();
    let status = session.status;
    let events = crate::session_recovery::expire_on(
        conn,
        &mut session,
        approval.as_ref().map(|a| a.id.as_str()),
    )
    .await?;
    SessionDecider::apply(&mut session, SessionCommand::CancelAssignment)?;
    let work = session.assignment.as_mut().context("会话没有关联分工")?;
    work.cancelled_at = Some(now);
    work.cancel_reason = Some(reason.to_owned());
    work.notify_lead = Some(false);
    work.taken_over_by_lead = Some(spec.taken_over);
    work.superseded_by_session_id = replacement.map(str::to_owned);
    session.updated_at = now;
    Store::put_on(&mut *conn, "session", id, &session).await?;
    let actions = actions::expire_for_session_on(conn, id, "成员分工已取消").await?;
    let routines = crate::routines::cancel_followup_on(conn, id, &todo.id).await?;
    sqlx::query("DELETE FROM entities WHERE kind='conversation_queue' AND id=?")
        .bind(id)
        .execute(&mut *conn)
        .await?;
    sqlx::query(
        "DELETE FROM event_queue WHERE session_id=? AND kind='session_turn' AND state='reserved'",
    )
    .bind(id)
    .execute(&mut *conn)
    .await?;
    sqlx::query("UPDATE event_queue SET state='cancelled',lease=NULL,lease_until=NULL,finished_at=?1
        WHERE target=?2 AND kind='start' AND state IN ('ready','leased') AND dispatched_at IS NULL
        AND COALESCE(json_extract(payload,'$.retrySessionId'),json_extract(payload,'$.sessionId'))=?3
        AND (replace(key,'retry:','') GLOB 'question:*' OR replace(key,'retry:','') GLOB 'approval:*'
             OR replace(key,'retry:','') GLOB 'delegation:*')")
        .bind(now.timestamp_millis()).bind(format!("todo:{}", todo.id)).bind(id).execute(&mut *conn).await?;

    // Member replies coalesce by lead. Retain a shared wake if another
    // outstanding contribution can still need review.
    sqlx::query(
        "UPDATE event_queue SET state='cancelled',lease=NULL,lease_until=NULL,finished_at=?1
        WHERE target=?2 AND kind='start' AND state IN ('ready','leased') AND dispatched_at IS NULL
        AND key GLOB 'delegation:*' AND json_extract(payload,'$.sessionId')=?3
        AND NOT EXISTS (SELECT 1 FROM entities WHERE kind='session'
          AND json_extract(data,'$.todoId')=?4 AND json_extract(data,'$.status')<>'archived'
          AND json_extract(data,'$.assignment.sourceSessionId')=?3
          AND json_extract(data,'$.assignment.notifyLead')=1
          AND json_extract(data,'$.assignment.acceptedAt') IS NULL
          AND json_extract(data,'$.assignment.cancelledAt') IS NULL)",
    )
    .bind(now.timestamp_millis())
    .bind(format!("todo:{}", todo.id))
    .bind(source)
    .bind(&todo.id)
    .execute(&mut *conn)
    .await?;

    // A shared Todo can have unrelated holds, including the lead's pending review.
    let released = todo.needs_me_reason.as_deref().is_some_and(|r| {
        actions.iter().any(|a| actions::pending_reason(a) == r)
            || approval.as_ref().is_some_and(|a| a.title == r)
            || (status == SessionStatus::WaitingApproval && r == "等待审批")
            || (status == SessionStatus::Failed && r == crate::service::SESSION_FAILED_REASON)
    });
    let todo = if released && todo.status == TodoStatus::NeedsMe {
        let mut next = actions::next_pending_reason_on(&mut *conn, &todo.id).await?;
        if next.is_none() {
            let rows:Vec<String> = sqlx::query_scalar("SELECT data FROM entities WHERE kind='session' AND json_extract(data,'$.todoId')=? AND id<>?")
                .bind(&todo.id).bind(id).fetch_all(&mut *conn).await?;
            for row in rows {
                let other: Session = serde_json::from_str(&row)?;
                if other.assignment.as_deref().is_some_and(|w| w.is_closed())
                    || other.status == SessionStatus::Archived
                {
                    continue;
                }
                if let Some(a) = other.pending_approval {
                    next = Some(a.title);
                    break;
                }
                if other.status == SessionStatus::Failed {
                    next = Some(crate::service::SESSION_FAILED_REASON.into())
                }
            }
        }
        todo.needs_me_reason = next;
        if todo.needs_me_reason.is_none() {
            todo.status = TodoStatus::InProgress;
        }
        todo.updated_at = now;
        Store::save_todo_on(conn, &todo).await?;
        Some(todo)
    } else {
        None
    };
    Ok(Cancelled {
        session,
        actions,
        routines,
        events,
        todo,
    })
}
