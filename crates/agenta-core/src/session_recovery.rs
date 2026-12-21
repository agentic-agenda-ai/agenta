//! Recovery of process-bound interactions. Durable native questions survive in the event log.
use crate::Store;
use agenta_protocol::{
    InteractionDurability, InteractionRequest, QuestionDelivery, Session, SessionEvent,
    SessionEventKind, SessionStatus,
};
use anyhow::Result;
use serde_json::json;
use sqlx::SqliteConnection;
use std::collections::BTreeSet;

pub(super) async fn expire_on(
    conn: &mut SqliteConnection,
    session: &mut Session,
    pending: Option<&str>,
) -> Result<Vec<SessionEvent>> {
    // Scan only the current turn. A native provider may reuse RPC IDs across processes.
    let rows=sqlx::query_scalar::<_,String>(
        "SELECT data FROM session_events WHERE session_id=?1 AND seq>coalesce((
           SELECT seq FROM session_events WHERE session_id=?1 AND json_extract(data,'$.kind')
           IN ('turn_started','user_message','turn_completed') ORDER BY seq DESC LIMIT 1),0)
         AND json_extract(data,'$.kind') IN ('approval_requested','approval_resolved','question_requested','question_resolved')
         ORDER BY seq")
        .bind(&session.id).fetch_all(&mut *conn).await?;
    let mut open = BTreeSet::new();
    if let Some(id) = pending {
        open.insert((true, id.to_owned()));
    }
    for raw in rows {
        let event: SessionEvent = serde_json::from_str(&raw)?;
        let Some(data) = event.data else { continue };
        let approval = matches!(
            event.kind,
            SessionEventKind::ApprovalRequested | SessionEventKind::ApprovalResolved
        );
        let Some(id) = data["interaction"]["id"]
            .as_str()
            .or_else(|| data[if approval { "approvalId" } else { "requestId" }].as_str())
            .or_else(|| data["id"].as_str())
        else {
            continue;
        };
        let key = (approval, id.to_owned());
        if data["interaction"]["durability"] == "durable"
            || matches!(
                data["delivery"].as_str(),
                Some("prompt" | "steer_or_message")
            )
            || matches!(
                event.kind,
                SessionEventKind::ApprovalResolved | SessionEventKind::QuestionResolved
            )
        {
            open.remove(&key);
        } else {
            open.insert(key);
        }
    }
    let mut expired = Vec::new();
    for (approval, id) in open {
        let interaction = InteractionRequest {
            id: id.clone(),
            durability: InteractionDurability::EphemeralRpc,
            state: "resolved".into(),
            outcome: Some("expired".into()),
        };
        let mut event = if approval {
            SessionEvent::new(&session.id,0,SessionEventKind::ApprovalResolved)
                .data(json!({"approvalId":id,"decision":"expired","remaining":0,"interaction":interaction}))
        } else {
            SessionEvent::new(&session.id, 0, SessionEventKind::QuestionResolved)
                .data(json!({"requestId":id,"outcome":"expired","interaction":interaction}))
        };
        event.status = Some("expired".into());
        Store::save_session_with_event_on(conn, session, &mut event).await?;
        expired.push(event);
    }
    Ok(expired)
}

/// First surviving native question reason across a Todo's sessions. Reads only
/// interaction events scoped to those sessions (the same projection as the
/// live question timeline), never a global event scan.
pub(super) async fn surviving_question_reason_on(
    conn: &mut SqliteConnection,
    sessions: &[Session],
) -> Result<Option<String>> {
    let mut asynchronous = None;
    for session in sessions {
        if session.status == SessionStatus::Archived
            || session
                .assignment
                .as_deref()
                .is_some_and(|work| work.is_closed())
        {
            continue;
        }
        for question in crate::native_questions::pending_on(&mut *conn, &session.id).await? {
            if question.blocking {
                // Match live priority: a blocking question wins over async ones.
                return Ok(Some(crate::native_questions::question_reason(
                    &question.event,
                )));
            }
            if question.delivery == QuestionDelivery::SteerOrMessage && asynchronous.is_none() {
                asynchronous = Some(crate::native_questions::question_reason(&question.event));
            }
        }
    }
    Ok(asynchronous)
}
