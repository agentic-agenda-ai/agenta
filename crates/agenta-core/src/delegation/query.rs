//! Select and rank authorized assignments before fetching any reply text.
use super::*;
use agenta_protocol::{DelegationCounts, DelegationListResult, DelegationScope};
use std::cmp::Reverse;

const LIST_PREVIEW_CHARS: usize = 300;

#[derive(Default, Clone, Copy)]
pub struct QueryOptions<'a> {
    pub scope: DelegationScope,
    pub limit: Option<u32>,
    pub assignment_id: Option<&'a str>,
    pub message_offset: u32,
}

struct Candidate<'a> {
    id: &'a str,
    todo: &'a Todo,
    session: Option<&'a Session>,
    agent_id: Option<&'a str>,
    closed: bool,
    time: DateTime<Utc>,
}

impl Candidate<'_> {
    fn priority(&self, pending: &HashMap<String, String>) -> u8 {
        use SessionStatus::*;
        match self.session {
            None => 3,
            Some(s) if s.pending_approval.is_some() || pending.contains_key(&s.id) => 0,
            Some(s) => match s.status {
                WaitingApproval | Failed | Interrupted => 0,
                WaitingInput | Completed => 1,
                Starting | Running => 2,
                Archived => 3,
            },
        }
    }
}

// Older child Todos can each have several conversations. Batch them, but keep
// the same target selection as steer, including pending human decisions.
async fn legacy_sessions(
    store: &Store,
    todos: &[Todo],
    pending: &mut HashMap<String, String>,
) -> Result<HashMap<String, Vec<Session>>> {
    let mut by_todo = HashMap::<String, Vec<Session>>::new();
    if todos.is_empty() {
        return Ok(by_todo);
    }
    let ids = serde_json::to_string(&todos.iter().map(|t| &t.id).collect::<Vec<_>>())?;
    let rows: Vec<(String, String)> = sqlx::query_as(
        "SELECT session_id,title FROM pending_actions WHERE status='pending'
         AND todo_id IN (SELECT value FROM json_each(?)) ORDER BY created_at",
    )
    .bind(&ids)
    .fetch_all(store.pool())
    .await?;
    for (id, title) in rows {
        pending.entry(id).or_insert(title);
    }
    let rows: Vec<String> = sqlx::query_scalar(
        "SELECT data FROM entities WHERE kind='session'
         AND json_extract(data,'$.todoId') IN (SELECT value FROM json_each(?))
         ORDER BY updated_at DESC, id",
    )
    .bind(ids)
    .fetch_all(store.pool())
    .await?;
    for data in rows {
        let session: Session = serde_json::from_str(&data)?;
        if let Some(id) = session.todo_id.clone() {
            by_todo.entry(id).or_default().push(session);
        }
    }
    Ok(by_todo)
}

pub async fn query_delegations(
    store: &Store,
    parent: &Todo,
    opts: QueryOptions<'_>,
) -> Result<DelegationListResult> {
    let members = assignments(store, parent).await?;
    let mut legacy = children(store, &parent.id).await?;
    legacy.retain(|t| t.group_id == parent.group_id);
    let mut counts = DelegationCounts::default();
    let mut selected = Vec::new();
    for session in &members {
        let work = session.assignment.as_ref().context("缺少成员分工")?;
        let closed = if work.accepted_at.is_some() {
            counts.accepted += 1;
            true
        } else if work.taken_over_by_lead == Some(true) {
            counts.taken_over += 1;
            true
        } else if work.cancelled_at.is_some() {
            counts.cancelled += 1;
            true
        } else {
            counts.open += 1;
            false
        };
        if !include(opts, &session.id, closed) {
            continue;
        }
        selected.push(Candidate {
            id: &session.id,
            todo: parent,
            session: Some(session),
            agent_id: Some(&session.agent_id),
            closed,
            time: work
                .accepted_at
                .or(work.cancelled_at)
                .unwrap_or(session.updated_at),
        });
    }
    legacy.retain(|todo| {
        let open = todo.status.is_open();
        if open {
            counts.legacy_open += 1;
        } else {
            counts.legacy_closed += 1;
        }
        include(opts, &todo.id, !open)
    });
    let mut pending = if selected.is_empty() {
        HashMap::new()
    } else {
        pending_titles(actions::pending_for_todo(store, &parent.id).await?)
    };
    let sessions = legacy_sessions(store, &legacy, &mut pending).await?;
    for todo in &legacy {
        let session = sessions
            .get(&todo.id)
            .and_then(|s| child_session(todo, s, &pending));
        selected.push(Candidate {
            id: &todo.id,
            todo,
            session,
            agent_id: todo.assignee_agent_id.as_deref(),
            closed: !todo.status.is_open(),
            time: session
                .filter(|_| todo.status.is_open())
                .map_or(todo.updated_at, |s| s.updated_at),
        });
    }
    selected.sort_unstable_by_key(|item| {
        (
            if item.closed {
                4
            } else {
                item.priority(&pending)
            },
            Reverse(item.time),
            item.id,
        )
    });
    let total_closed =
        counts.accepted + counts.cancelled + counts.taken_over + counts.legacy_closed;
    if opts.assignment_id.is_none() {
        let limit = match opts.scope {
            DelegationScope::Open => 0,
            DelegationScope::Recent => opts.limit.unwrap_or(10).clamp(1, 50),
            DelegationScope::All => opts.limit.unwrap_or(50).clamp(1, 50),
        };
        selected.truncate((counts.open + counts.legacy_open + limit) as usize);
    }
    let mut hidden_closed = total_closed;
    let mut items = Vec::with_capacity(selected.len());
    let mut names = HashMap::new();
    for item in selected {
        if item.closed {
            hidden_closed -= 1;
        }
        let name = match item.agent_id {
            Some(id) => {
                if let std::collections::hash_map::Entry::Vacant(entry) = names.entry(id) {
                    entry.insert(store.get_agent(id).await?.map(|a| a.name));
                }
                names[id].clone()
            }
            None => None,
        }
        .unwrap_or_else(|| {
            if item.todo.id == parent.id {
                "已移除的成员"
            } else {
                "未分配"
            }
            .into()
        });
        let page = if opts.assignment_id.is_some() {
            Some((opts.message_offset, REPLY_PAGE_CHARS))
        } else if item.closed {
            None
        } else {
            Some((0, LIST_PREVIEW_CHARS))
        };
        items.push(describe(store, item.todo.clone(), item.session, name, &pending, page).await?);
    }
    Ok(DelegationListResult {
        scope: opts.scope,
        items,
        counts,
        hidden_closed,
        has_more_closed: hidden_closed > 0,
    })
}

fn include(opts: QueryOptions<'_>, id: &str, closed: bool) -> bool {
    match opts.assignment_id {
        Some(requested) => id == requested,
        None => !closed || opts.scope != DelegationScope::Open,
    }
}
