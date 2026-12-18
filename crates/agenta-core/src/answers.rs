//! The approved action owns the answer. A queue row only describes transport.
//! A live MCP reply removes its fallback row on acknowledgement.
use crate::{automation, Store};
use agenta_protocol::{AnsweredQuestionSummary, Session, SessionEvent, SessionEventKind};
use anyhow::Result;
use chrono::DateTime;
use serde_json::json;
use sqlx::{Row, SqliteConnection};

pub const LEGACY_HOLD: &str = "原会话已中断或失败，问题答复未送达，请手动继续";

pub async fn recent(
    store: &Store,
    todo_id: &str,
    session_id: Option<&str>,
    failed_only: bool,
) -> Result<Vec<AnsweredQuestionSummary>> {
    let rows = sqlx::query(
        "SELECT a.id,a.session_id,a.detail,a.result,a.resolved_at,
            coalesce(r.state,q.state,'done') AS delivery
         FROM pending_actions a
         LEFT JOIN event_queue q ON q.key='question:'||a.id
         LEFT JOIN event_queue r ON r.key='retry:question:'||a.id
         WHERE a.todo_id=?1 AND a.status='approved' AND json_extract(a.action,'$.kind')='askUser'
           AND a.result IS NOT NULL AND (?2 IS NULL OR a.session_id=?2)
           AND (NOT ?3 OR coalesce(r.state,q.state)='failed')
         ORDER BY a.resolved_at DESC,a.rowid DESC LIMIT ?4",
    )
    .bind(todo_id)
    .bind(session_id)
    .bind(failed_only)
    .bind(if failed_only { -1 } else { 5 })
    .fetch_all(store.pool())
    .await?;
    rows.into_iter()
        .map(|row| {
            Ok(AnsweredQuestionSummary {
                action_id: row.try_get("id")?,
                session_id: row.try_get("session_id")?,
                question: row.try_get("detail")?,
                answer: row.try_get("result")?,
                resolved_at: row
                    .try_get::<Option<i64>, _>("resolved_at")?
                    .and_then(DateTime::from_timestamp_millis),
                delivery_state: match row.try_get::<&str, _>("delivery")? {
                    "done" => "delivered",
                    "failed" => "failed",
                    "cancelled" => "cancelled",
                    _ => "queued",
                }
                .into(),
            })
        })
        .collect()
}

pub(crate) async fn failed_on(
    conn: &mut SqliteConnection,
    event: &automation::Event,
    error: &str,
) -> Result<Option<(Session, SessionEvent)>> {
    let Some(id) = event.trigger_key().strip_prefix("question:") else {
        return Ok(None);
    };
    let Some(session_id) = event.payload["sessionId"].as_str() else {
        return Ok(None);
    };
    let Some(mut session) = Store::get_on::<Session>(&mut *conn, "session", session_id).await?
    else {
        return Ok(None);
    };
    let Some(todo_id) = event.target.strip_prefix("todo:") else {
        return Ok(None);
    };
    let qa = &event.payload["questionAnswer"];
    if session.todo_id.as_deref() != Some(todo_id) || qa["actionId"] != id {
        return Ok(None);
    }
    let mut notice=SessionEvent::new(session_id,0,SessionEventKind::Notice)
        .text(format!("问题答复未送达。{error}"))
        .data(json!({"undeliveredQuestionAnswer":{"actionId":id,"question":qa["question"],"answer":qa["answer"],"error":error}}));
    session.unread = true;
    Store::save_session_with_event_on(conn, &mut session, &mut notice).await?;
    Ok(Some((session, notice)))
}

// Retire only an actual failed delivery after the runtime has echoed the
// compensating user message. Never consume an answer on a failed admission.
pub(crate) async fn acknowledge_on(
    conn: &mut SqliteConnection,
    event: &SessionEvent,
) -> Result<()> {
    let Some(answers) = event
        .data
        .as_ref()
        .and_then(|d| d["questionAnswers"].as_array())
    else {
        return Ok(());
    };
    for answer in answers {
        let Some(id) = answer["actionId"].as_str() else {
            continue;
        };
        sqlx::query(
            "UPDATE event_queue SET state='done',error=NULL,outcome='completed',finished_at=?
            WHERE key IN (?,?) AND state='failed' AND json_extract(payload,'$.sessionId')=?
            AND json_extract(payload,'$.questionAnswer.answer')=?",
        )
        .bind(event.created_at.timestamp_millis())
        .bind(format!("question:{id}"))
        .bind(format!("retry:question:{id}"))
        .bind(&event.session_id)
        .bind(answer["answer"].as_str())
        .execute(&mut *conn)
        .await?;
    }
    Ok(())
}

pub fn carries_answer(event: &SessionEvent) -> bool {
    event.kind == SessionEventKind::UserMessage
        && event.data.as_ref().is_some_and(|data| {
            data["questionAnswer"].is_object()
                || data["questionAnswers"]
                    .as_array()
                    .is_some_and(|v| !v.is_empty())
        })
}

pub async fn owns_hold(store: &Store, session: &Session, reason: &str) -> Result<bool> {
    if reason == LEGACY_HOLD {
        return Ok(true);
    }
    Ok(sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM event_queue
         WHERE target=? AND (key GLOB 'question:*' OR key GLOB 'retry:question:*')
         AND json_extract(payload,'$.sessionId')=? AND json_extract(payload,'$.needsMeAt') IS NOT NULL
         AND json_extract(payload,'$.answerError')=?)")
       .bind(format!("todo:{}",session.todo_id.as_deref().unwrap_or_default())).bind(&session.id).bind(reason).fetch_one(store.pool()).await?)
}
