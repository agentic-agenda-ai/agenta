//! Recovery of process-bound interactions. Durable questions live in pending_actions.
use crate::Store;
use agenta_protocol::{
    InteractionDurability, InteractionRequest, QuestionDelivery, Session, SessionEvent,
    SessionEventKind, SessionStatus,
};
use anyhow::Result;
use serde_json::{json, Value};
use sqlx::SqliteConnection;
use std::collections::BTreeSet;

const WAITING_QUESTION_REASON: &str = "等待你的回答";
const WAITING_QUESTION_PREFIX: &str = "待回答：";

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
            || matches!(data["delivery"].as_str(), Some("prompt" | "steer_or_message"))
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

struct OpenQuestion {
    id: String,
    blocking: bool,
    delivery: QuestionDelivery,
    turn_id: Option<String>,
    reason: String,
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
        for question in open_questions_on(&mut *conn, &session.id).await? {
            if question.blocking {
                // Match live priority: a blocking question wins over async ones.
                return Ok(Some(question.reason));
            }
            if question.delivery == QuestionDelivery::SteerOrMessage && asynchronous.is_none() {
                asynchronous = Some(question.reason);
            }
        }
    }
    Ok(asynchronous)
}

async fn open_questions_on(
    conn: &mut SqliteConnection,
    session_id: &str,
) -> Result<Vec<OpenQuestion>> {
    let rows: Vec<(i64, String)> = sqlx::query_as(
        "SELECT seq, data FROM session_events
         WHERE session_id = ?1
           AND (json_extract(data,'$.kind') IN
                ('question_requested','question_resolved','turn_completed','turn_started','notice'))
           AND (json_extract(data,'$.kind') != 'notice'
                OR instr(data,'historyRewind') > 0 OR instr(data,'daemonRestart') > 0)
         ORDER BY seq",
    )
    .bind(session_id)
    .fetch_all(&mut *conn)
    .await?;
    let mut events = Vec::with_capacity(rows.len());
    for (seq, raw) in rows {
        events.push((seq, serde_json::from_str::<SessionEvent>(&raw)?));
    }
    let mut ranges: Vec<(i64, i64)> = events
        .iter()
        .filter_map(|(seq, event)| rewind_range(*seq, event))
        .collect();
    ranges.sort_unstable();
    let mut merged: Vec<(i64, i64)> = Vec::new();
    for (after, before) in ranges {
        if let Some(previous) = merged.last_mut().filter(|previous| after <= previous.1) {
            previous.1 = previous.1.max(before);
        } else {
            merged.push((after, before));
        }
    }
    let mut open: Vec<OpenQuestion> = Vec::new();
    let mut resolved = BTreeSet::new();
    for (seq, event) in events {
        let later = merged.partition_point(|&(after, _)| after < seq);
        if (later > 0 && seq <= merged[later - 1].1) || rewind_range(seq, &event).is_some() {
            continue;
        }
        let data = event.data.as_ref().unwrap_or(&Value::Null);
        match event.kind {
            SessionEventKind::QuestionRequested => {
                let Some(id) = data["requestId"]
                    .as_str()
                    .map(str::trim)
                    .filter(|id| !id.is_empty())
                else {
                    continue;
                };
                let delivery = match data.get("delivery") {
                    None | Some(Value::Null) => QuestionDelivery::Rpc,
                    Some(value) => {
                        match serde_json::from_value::<QuestionDelivery>(value.clone()) {
                            Ok(delivery) => delivery,
                            Err(_) => continue,
                        }
                    }
                };
                if delivery != QuestionDelivery::Rpc && resolved.contains(id) {
                    continue;
                }
                if open.iter().any(|question| question.id == id) {
                    continue;
                }
                open.push(OpenQuestion {
                    id: id.to_owned(),
                    blocking: data["blocking"].as_bool().unwrap_or(true),
                    delivery,
                    turn_id: data["turnId"].as_str().map(str::to_owned),
                    reason: question_reason(&event),
                });
            }
            SessionEventKind::QuestionResolved => {
                if let Some(id) = data["requestId"].as_str() {
                    resolved.insert(id.to_owned());
                    open.retain(|question| question.id != id);
                }
            }
            SessionEventKind::TurnStarted | SessionEventKind::TurnCompleted => {
                let turn = data["turn"]["id"]
                    .as_str()
                    .or_else(|| data["turnId"].as_str());
                open.retain(|question| {
                    let same_turn = turn
                        .zip(question.turn_id.as_deref())
                        .map(|(current, requested)| current == requested);
                    if event.kind == SessionEventKind::TurnStarted {
                        return question.delivery != QuestionDelivery::Rpc
                            || same_turn == Some(true);
                    }
                    same_turn == Some(false)
                        || (!question.blocking
                            && question.delivery == QuestionDelivery::SteerOrMessage)
                        || (question.delivery == QuestionDelivery::Prompt
                            && data["waitingQuestion"] == true)
                });
            }
            SessionEventKind::Notice if data["interruption"] == "daemonRestart" => {
                open.retain(|question| question.delivery != QuestionDelivery::Rpc);
            }
            _ => {}
        }
    }
    Ok(open)
}

fn rewind_range(seq: i64, event: &SessionEvent) -> Option<(i64, i64)> {
    if event.kind != SessionEventKind::Notice {
        return None;
    }
    let range = event.data.as_ref()?.get("historyRewind")?;
    let after_seq = range.get("afterSeq")?.as_i64()?;
    let before_seq = range.get("beforeSeq")?.as_i64()?;
    (0 <= after_seq && after_seq < before_seq && before_seq < seq)
        .then_some((after_seq, before_seq))
}

fn question_reason(event: &SessionEvent) -> String {
    let title = event
        .title
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    match title {
        Some(title) => {
            let truncated: String = title.chars().take(60).collect();
            format!("{WAITING_QUESTION_PREFIX}{truncated}")
        }
        None => WAITING_QUESTION_REASON.to_string(),
    }
}
