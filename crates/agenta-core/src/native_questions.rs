//! Single projection for question routing, Todo attention, restart recovery and paging.
use crate::Store;
use agenta_protocol::{QuestionDelivery, Session, SessionEvent, SessionEventKind as Kind};
use serde_json::Value;

const WAITING_QUESTION_REASON: &str = "等待你的回答";
const WAITING_QUESTION_PREFIX: &str = "待回答：";
pub fn is_waiting_question_reason(reason: Option<&str>) -> bool {
    reason.is_some_and(|value| {
        value == WAITING_QUESTION_REASON || value.starts_with(WAITING_QUESTION_PREFIX)
    })
}

pub fn question_reason(event: &SessionEvent) -> String {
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

pub struct Question {
    pub event: SessionEvent,
    pub id: String,
    pub delivery: QuestionDelivery,
    pub blocking: bool,
}

impl Question {
    fn parse(event: &SessionEvent) -> Option<Self> {
        let data = event.data.as_ref()?;
        let id = data["requestId"].as_str()?.trim();
        if id.is_empty() {
            return None;
        }
        let delivery = match data.get("delivery") {
            None | Some(Value::Null) => QuestionDelivery::Rpc,
            Some(value) => serde_json::from_value(value.clone()).ok()?,
        };
        Some(Self {
            event: event.clone(),
            id: id.into(),
            delivery,
            blocking: data["blocking"].as_bool().unwrap_or(true),
        })
    }

    fn data(&self) -> &Value {
        self.event.data.as_ref().expect("parsed question")
    }

    pub fn asynchronous(&self) -> bool {
        !self.blocking && self.delivery == QuestionDelivery::SteerOrMessage
    }

    pub fn text_only(&self) -> bool {
        self.blocking
            && self.data()["textOnly"]
                .as_bool()
                .unwrap_or(self.delivery == QuestionDelivery::Prompt)
    }

    pub fn dismissible(&self) -> bool {
        self.asynchronous() && self.data()["allowDismiss"].as_bool().unwrap_or(true)
    }

    pub fn prompts(&self) -> Vec<(String, String)> {
        self.data()["questions"]
            .as_array()
            .into_iter()
            .flatten()
            .enumerate()
            .filter_map(|(i, item)| {
                let title = item["question"].as_str()?.trim();
                let id = item["id"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .unwrap_or_else(|| format!("q{}", i + 1));
                (!title.is_empty()).then(|| (id, title.to_owned()))
            })
            .collect()
    }
}

pub fn refresh_sidebar(session: &mut Session, event: &SessionEvent) {
    match event.kind {
        Kind::QuestionRequested => {
            if let Some(q) = Question::parse(event).filter(Question::asynchronous) {
                let ids = session
                    .pending_async_question_ids
                    .get_or_insert_with(Vec::new);
                if !ids.contains(&q.id) {
                    ids.push(q.id);
                }
            }
        }
        Kind::QuestionResolved => {
            if let (Some(ids), Some(data)) = (&mut session.pending_async_question_ids, &event.data)
            {
                ids.retain(|id| data["requestId"].as_str() != Some(id.as_str()));
                if ids.is_empty() {
                    session.pending_async_question_ids = None;
                }
            }
        }
        _ => {}
    }
}

fn project(events: &[SessionEvent]) -> Vec<Question> {
    let mut open: Vec<Question> = Vec::new();
    let mut resolved = std::collections::HashSet::new();
    for event in crate::session_history::visible_events(events) {
        let data = event.data.as_ref().unwrap_or(&Value::Null);
        match event.kind {
            Kind::QuestionRequested => {
                if let Some(q) = Question::parse(event) {
                    if q.delivery != QuestionDelivery::Rpc && resolved.contains(&q.id) {
                        continue;
                    }
                    if !open.iter().any(|old| old.id == q.id) {
                        open.push(q);
                    }
                }
            }
            Kind::QuestionResolved => {
                if let Some(id) = data["requestId"].as_str() {
                    resolved.insert(id.to_owned());
                    open.retain(|q| q.id != id);
                }
            }
            Kind::TurnStarted | Kind::TurnCompleted => {
                let turn = data["turn"]["id"]
                    .as_str()
                    .or_else(|| data["turnId"].as_str());
                open.retain(|q| {
                    let same_turn = turn.zip(q.data()["turnId"].as_str()).map(|(a, b)| a == b);
                    if event.kind == Kind::TurnStarted {
                        return q.delivery != QuestionDelivery::Rpc || same_turn == Some(true);
                    }
                    same_turn == Some(false)
                        || q.asynchronous()
                        || (q.delivery == QuestionDelivery::Prompt
                            && data["waitingQuestion"] == true)
                });
            }
            Kind::Notice if data["interruption"] == "daemonRestart" => {
                open.retain(|q| q.delivery != QuestionDelivery::Rpc);
            }
            _ => {}
        }
    }
    open
}

async fn history(conn: &mut sqlx::SqliteConnection, id: &str) -> anyhow::Result<Vec<SessionEvent>> {
    // Match the partial index exactly. Neither tool output nor streaming deltas
    // should be decoded for a question that survived many history pages.
    let rows = sqlx::query_scalar::<_, String>(
        "SELECT data FROM session_events
         WHERE session_id=? AND (json_extract(data,'$.kind') IN ('question_requested','question_resolved',
                 'turn_completed','turn_started','notice'))
            AND (json_extract(data,'$.kind') != 'notice' OR instr(data,'historyRewind')>0
                 OR instr(data,'daemonRestart')>0) ORDER BY seq"
    ).bind(id).fetch_all(conn).await?;
    let events = rows
        .iter()
        .map(|raw| serde_json::from_str(raw))
        .collect::<Result<Vec<_>, _>>()?;
    Ok(events)
}

pub async fn pending(store: &Store, id: &str) -> anyhow::Result<Vec<Question>> {
    pending_on(&mut *store.pool().acquire().await?, id).await
}

pub(crate) async fn pending_on(
    conn: &mut sqlx::SqliteConnection,
    id: &str,
) -> anyhow::Result<Vec<Question>> {
    Ok(project(&history(conn, id).await?))
}

// Process-local ingestion only remembers a bounded number of completed IDs.
// Native async items can be replayed by a freshly attached provider.
pub async fn is_replay(store: &Store, event: &SessionEvent) -> anyhow::Result<bool> {
    let Some(q) = Question::parse(event).filter(Question::asynchronous) else {
        return Ok(false);
    };
    let events = history(&mut *store.pool().acquire().await?, &event.session_id).await?;
    Ok(crate::session_history::visible_events(&events)
        .iter()
        .any(|past| {
            past.kind == Kind::QuestionRequested
                && past
                    .data
                    .as_ref()
                    .is_some_and(|d| d["requestId"] == q.id && d["delivery"] == "steer_or_message")
        }))
}
