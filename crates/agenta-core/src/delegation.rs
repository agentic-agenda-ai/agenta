//! A team shares one Todo. Each assignment is a member session, so runtime,
//! progress and results survive restarts without duplicating the user's agenda.
//! Children created by earlier versions keep their original lifecycle.
use crate::{actions, Store};
mod cancellation;
mod query;
use agenta_protocol::{Delegation, PendingAction, Session, SessionStatus, Todo, TodoStatus};
use anyhow::{ensure, Context, Result};
pub use cancellation::{cancel_on, Cancellation, Cancelled};
use chrono::{DateTime, Utc};
pub use query::{query_delegations, QueryOptions};
use std::collections::HashMap;

/// How much of the member's last message the lead sees. Enough to judge a
/// conclusion, small enough that a status check stays cheap.
const LAST_MESSAGE_CHARS: usize = 1200;
const REPLY_PAGE_CHARS: usize = 8000;

// A new user message (including a delivered follow-up) supersedes the old receipt.
async fn lead_message(conn: &mut sqlx::SqliteConnection, lead: &str) -> Result<i64> {
    Ok(sqlx::query_scalar::<_, i64>(
        "SELECT seq FROM session_events WHERE session_id=? AND json_extract(data,'$.kind')='user_message'
         ORDER BY seq DESC LIMIT 1",
    )
    .bind(lead)
    .fetch_optional(conn)
    .await?
    .unwrap_or_default())
}

pub async fn save_member_reply(
    store: &Store,
    member: &mut Session,
    event: &mut agenta_protocol::SessionEvent,
) -> Result<()> {
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    Store::save_session_with_event_on(&mut tx, member, event).await?;
    let work = member.assignment.as_ref().context("缺少成员分工")?;
    let todo = member.todo_id.as_deref().context("缺少分工所属的 Todo")?;
    let lead = &work.source_session_id;
    let after = lead_message(&mut tx, lead).await?;
    let target = format!("todo:{todo}");
    // Coalesce replies while a check is pending, but allow a fresh receipt if
    // the last check was skipped because another instruction was still queued.
    let pending: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM event_queue WHERE target=? AND key GLOB 'delegation:*'
         AND state IN ('ready','leased') AND json_extract(payload,'$.sessionId')=?
         AND json_extract(payload,'$.leadMessageSeq')=?)",
    )
    .bind(&target)
    .bind(lead)
    .bind(after)
    .fetch_one(&mut *tx)
    .await?;
    if pending {
        return Ok(tx.commit().await?);
    }
    crate::automation::enqueue_on(
        &mut tx,
        &format!("delegation:{}:{}", member.id, event.seq),
        &target,
        "start",
        &serde_json::json!({
            "todoId": todo, "sessionId": lead, "followup": true, "leadMessageSeq": after,
            "memberSessionId": member.id,
            "prompt": "Agenta 自动跟进 · 成员已回复。请用 check_delegations 查看这条 Todo 的未结案分工，核对交付和测试证据。需要补充时指导原成员，核实后逐份采纳。整合并验证后再向用户提交验收。"
        }),
    )
    .await?;
    tx.commit().await?;
    Ok(())
}

pub async fn lead_turn_unchanged(store: &Store, lead: &str, after: i64) -> Result<bool> {
    Ok(lead_message(&mut *store.pool().acquire().await?, lead).await? == after)
}

pub async fn children(store: &Store, parent_id: &str) -> Result<Vec<Todo>> {
    let mut todos: Vec<Todo> = store
        .list_todos()
        .await?
        .into_iter()
        .filter(|todo| todo.parent_id.as_deref() == Some(parent_id))
        .collect();
    todos.sort_by_key(|todo| todo.created_at);
    Ok(todos)
}

pub async fn summaries(store: &Store, parent_id: &str) -> Result<Vec<Delegation>> {
    let mut out = Vec::new();
    for todo in children(store, parent_id).await? {
        out.push(summary(store, todo).await?);
    }
    Ok(out)
}

/// Check and steer must agree on the member's conversation. Opening another
/// conversation on the child does not transfer the delegation to its Agent.
pub async fn summary(store: &Store, todo: Todo) -> Result<Delegation> {
    let agent_name = match todo.assignee_agent_id.as_deref() {
        Some(id) => store.get_agent(id).await?.map(|agent| agent.name),
        None => None,
    }
    .unwrap_or_else(|| "未分配".to_string());
    let sessions = store.sessions_for_todo(&todo.id).await?;
    let pending = actions::pending_for_todo(store, &todo.id).await?;
    let pending = pending_titles(pending);
    let session = child_session(&todo, &sessions, &pending);
    describe(
        store,
        todo,
        session,
        agent_name,
        &pending,
        Some((0, LAST_MESSAGE_CHARS)),
    )
    .await
}

fn pending_titles(actions: Vec<agenta_protocol::PendingAction>) -> HashMap<String, String> {
    let mut titles = HashMap::new();
    for action in actions {
        titles.entry(action.session_id).or_insert(action.title);
    }
    titles
}

fn child_session<'a>(
    todo: &Todo,
    sessions: &'a [Session],
    pending: &HashMap<String, String>,
) -> Option<&'a Session> {
    // Only prefer the recorded conversation within the current assignee's group.
    // Older delegations and unavailable targets retain the original ranking.
    let detail = todo
        .source
        .as_ref()
        .filter(|source| source.kind == agenta_protocol::SourceKind::Agent)
        .and_then(|source| source.detail.as_deref())
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok());
    let target = detail
        .as_ref()
        .and_then(|data| data["targetSessionId"].as_str());
    sessions
        .iter()
        .filter(|s| {
            s.status != SessionStatus::Archived
                && Some(&s.agent_id) == todo.assignee_agent_id.as_ref()
                && s.group_id == todo.group_id
        })
        .max_by_key(|s| {
            let waiting = s.pending_approval.is_some()
                || s.status == SessionStatus::WaitingApproval
                || pending.contains_key(&s.id);
            let running = matches!(s.status, SessionStatus::Starting | SessionStatus::Running);
            (
                s.status != SessionStatus::Completed && target == Some(s.id.as_str()),
                waiting,
                running,
                s.status != SessionStatus::Completed,
                s.created_at,
            )
        })
}

pub async fn assignments(store: &Store, todo: &Todo) -> Result<Vec<Session>> {
    Ok(store
        .sessions_for_todo(&todo.id)
        .await?
        .into_iter()
        .filter(|s| {
            s.assignment.is_some()
                && s.group_id == todo.group_id
                && s.status != SessionStatus::Archived
        })
        .collect())
}

pub async fn assignment_summary(
    store: &Store,
    todo: &Todo,
    session: &Session,
) -> Result<Delegation> {
    let name = store
        .get_agent(&session.agent_id)
        .await?
        .map(|a| a.name)
        .unwrap_or_else(|| "已移除的成员".into());
    let pending = actions::pending_for_todo(store, &todo.id).await?;
    describe(
        store,
        todo.clone(),
        Some(session),
        name,
        &pending_titles(pending),
        Some((0, LAST_MESSAGE_CHARS)),
    )
    .await
}

async fn describe(
    store: &Store,
    todo: Todo,
    session: Option<&Session>,
    agent_name: String,
    pending: &HashMap<String, String>,
    page: Option<(u32, usize)>,
) -> Result<Delegation> {
    let reply = match (session, page) {
        (Some(session), Some((offset, limit))) => {
            reply_page(
                store,
                &session.id,
                ReplyBoundary::for_session(session),
                offset,
                limit,
            )
            .await?
        }
        _ => ReplyPage::default(),
    };
    let pending_approval = session.filter(|_| todo.status.is_open()).and_then(|s| {
        s.pending_approval
            .as_ref()
            .map(|a| a.title.clone())
            .or_else(|| pending.get(&s.id).cloned())
    });
    Ok(Delegation {
        assignment: session.and_then(|s| s.assignment.clone()),
        assignment_history: session
            .map(|s| s.assignment_history.clone())
            .unwrap_or_default(),
        reused_session: None,
        agent_name,
        session_id: session.map(|s| s.id.clone()),
        session_status: session.map(|s| s.status),
        session_runtime: session.map(|s| s.runtime),
        session_model: session
            .map(|s| s.model.clone())
            .filter(|model| !model.trim().is_empty()),
        steer_status: None,
        last_message: reply.text,
        last_reply_at: reply.at,
        last_reply_seq: reply.seq,
        next_message_offset: reply.next,
        pending_approval,
        branch: session.and_then(|s| s.branch.clone()),
        worktree_path: session.and_then(|s| s.worktree_path.clone()),
        todo,
    })
}

pub async fn expand_reply(store: &Store, item: &mut Delegation, offset: u32) -> Result<()> {
    if let Some(id) = &item.session_id {
        if item.next_message_offset.is_some() || offset > 0 {
            let boundary =
                ReplyBoundary::from_work(item.assignment.as_deref(), &item.assignment_history);
            let reply = reply_page(store, id, boundary, offset, REPLY_PAGE_CHARS).await?;
            item.last_message = reply.text;
            item.last_reply_at = reply.at;
            item.last_reply_seq = reply.seq;
            item.next_message_offset = reply.next;
        }
    }
    Ok(())
}

#[derive(Default)]
struct ReplyPage {
    text: Option<String>,
    next: Option<u32>,
    at: Option<DateTime<Utc>>,
    seq: Option<i64>,
}

pub async fn reply_boundary(store: &Store, session_id: &str) -> Result<i64> {
    Ok(
        sqlx::query_scalar("SELECT COALESCE(MAX(seq), 0) FROM session_events WHERE session_id=?")
            .bind(session_id)
            .fetch_one(store.pool())
            .await?,
    )
}

#[derive(Default)]
struct ReplyBoundary {
    seq: i64,
    // Stored handoffs before reply_after_seq can only be dated by closure.
    previous_close: Option<DateTime<Utc>>,
}

impl ReplyBoundary {
    fn for_session(session: &Session) -> Self {
        Self::from_work(session.assignment.as_deref(), &session.assignment_history)
    }

    fn from_work(
        work: Option<&agenta_protocol::MemberAssignment>,
        history: &[agenta_protocol::MemberAssignment],
    ) -> Self {
        if let Some(seq) = work.and_then(|w| w.reply_after_seq) {
            return Self {
                seq,
                previous_close: None,
            };
        }
        Self {
            seq: 0,
            previous_close: history
                .last()
                .and_then(|w| w.accepted_at.or(w.cancelled_at)),
        }
    }
}

pub async fn has_current_reply(store: &Store, session: &Session) -> Result<bool> {
    Ok(reply_page(
        store,
        &session.id,
        ReplyBoundary::for_session(session),
        0,
        1,
    )
    .await?
    .seq
    .is_some())
}

async fn reply_page(
    store: &Store,
    session_id: &str,
    boundary: ReplyBoundary,
    offset: u32,
    limit: usize,
) -> Result<ReplyPage> {
    // Steer and accept hold the daemon's session lock. Avoid loading every
    // token from the transcript, and don't report a conclusion that was undone.
    // A delayed item from a previous assignment gets a fresh seq. If the
    // provider identifies its turn, that turn must also belong to this handoff.
    let row: Option<(String, i64, Option<String>)> = sqlx::query_as(
        "SELECT json_extract(e.data, '$.text'), e.seq, json_extract(e.data, '$.createdAt') FROM session_events e
         WHERE e.session_id=?1 AND e.seq>?2 AND json_extract(e.data, '$.kind')='assistant_message'
           AND trim(json_extract(e.data, '$.text'), char(9,10,13,32)) != ''
           AND ((?2 = 0 AND ?3 IS NULL)
                OR (json_extract(e.data, '$.data.turnId') IS NULL
                    AND COALESCE(json_extract(e.data, '$.data.midTurnAsync'),0) = 0)
                OR EXISTS (
                  SELECT 1 FROM session_events t
                  WHERE t.session_id=e.session_id AND t.seq>?2 AND t.seq<e.seq
                    AND json_extract(t.data, '$.kind')='turn_started'
                    AND COALESCE(json_extract(t.data, '$.data.turn.id'),json_extract(t.data, '$.data.turnId'))
                        = json_extract(e.data, '$.data.turnId')
                    AND (?3 IS NULL OR julianday(t.created_at)>julianday(?3))))
           AND NOT EXISTS (
             SELECT 1 FROM session_events m WHERE m.session_id=e.session_id AND m.seq>e.seq
               AND json_extract(m.data, '$.data.historyRewind.afterSeq') < e.seq
               AND json_extract(m.data, '$.data.historyRewind.beforeSeq') >= e.seq)
         ORDER BY e.seq DESC LIMIT 1",
    )
    .bind(session_id)
    .bind(boundary.seq)
    .bind(boundary.previous_close.map(|at| at.to_rfc3339()))
    .fetch_optional(store.pool())
    .await?;
    let Some((text, seq, at)) = row else {
        return Ok(ReplyPage::default());
    };
    let at = at.and_then(|s| s.parse().ok());
    if boundary.previous_close.is_some() && at <= boundary.previous_close {
        return Ok(ReplyPage::default());
    }
    let mut chars = text.trim().chars().skip(offset as usize);
    let page: String = chars.by_ref().take(limit).collect();
    let next = chars.next().and_then(|_| offset.checked_add(limit as u32));
    Ok(ReplyPage {
        text: Some(page),
        next,
        at,
        seq: Some(seq),
    })
}

/// Adopt one contribution without closing the shared Todo, clearing other
/// members' approvals, or deleting the team's scheduled follow-ups.
pub async fn adopt(
    store: &Store,
    parent_id: &str,
    member_session_id: &str,
    note: Option<&str>,
    _lead_session_id: &str,
    now: DateTime<Utc>,
) -> Result<(Session, Vec<String>)> {
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    let todo = Store::get_todo_on(&mut *tx, parent_id)
        .await?
        .context("Todo 不存在")?;
    let mut member: Session = Store::get_on(&mut *tx, "session", member_session_id)
        .await?
        .context("分工会话不存在")?;
    ensure!(
        todo.status.is_open()
            && member.todo_id.as_deref() == Some(parent_id)
            && member.group_id == todo.group_id,
        "Todo 已结束或分工归属已变更"
    );
    let work = member.assignment.as_mut().context("会话没有关联分工")?;
    ensure!(work.is_open(), "这份分工已采纳或取消");
    work.accepted_at = Some(now);
    work.note = note
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    member.updated_at = now;
    Store::put_on(&mut *tx, "session", &member.id, &member).await?;
    let cancelled =
        crate::routines::cancel_followup_on(&mut tx, member_session_id, parent_id).await?;
    tx.commit().await?;
    Ok((member, cancelled))
}

/// Close a child the lead has verified and expire its pending approvals.
/// Acceptance notes are not copied into Todo memory, which only the user
/// maintains.
pub async fn accept(
    store: &Store,
    parent_id: &str,
    todo_id: &str,
    _note: Option<&str>,
    _session_id: &str,
    now: DateTime<Utc>,
) -> Result<(Todo, Vec<PendingAction>)> {
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    let mut todo = Store::get_todo_on(&mut *tx, todo_id)
        .await?
        .context("找不到这个被委派的 Todo")?;
    ensure!(
        todo.parent_id.as_deref() == Some(parent_id),
        "这个 Todo 不是当前 Todo 委派出去的"
    );
    ensure!(todo.status.is_open(), "这个委派已经结束，不能重复验收");
    let parent = Store::get_todo_on(&mut *tx, parent_id)
        .await?
        .context("上级 Todo 已删除")?;
    ensure!(parent.group_id == todo.group_id, "委派小组已变更");
    todo.completion_unread = true;
    todo.completed_at = Some(now);
    todo.status = TodoStatus::Done;
    todo.progress = 100;
    todo.needs_me_reason = None;
    todo.updated_at = now;
    Store::save_todo_on(&mut tx, &todo).await?;

    let expired =
        actions::expire_for_todo_on(&mut tx, todo_id, "组长已验收，这个批准不再需要", now).await?;
    tx.commit().await?;
    Ok((todo, expired))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{memory, service};
    use agenta_protocol::{
        Agent, CreateTodoParams, Effort, MemberAssignment, MemoryScope, RuntimeKind, Session,
        SessionEventKind,
    };

    async fn store() -> Store {
        let root = std::env::temp_dir().join(crate::new_id());
        Store::open(&root.join("db")).await.unwrap()
    }

    async fn child(store: &Store, parent: &str, title: &str, agent_id: &str) -> Todo {
        service::create_todo(
            store,
            CreateTodoParams {
                title: title.into(),
                parent_id: Some(parent.into()),
                assignee_agent_id: Some(agent_id.into()),
                ..Default::default()
            },
        )
        .await
        .unwrap()
    }

    async fn agent(store: &Store, name: &str) -> Agent {
        let agent = service::default_agent(RuntimeKind::Fake, "fake-smart", Effort::Medium, name);
        store.save_agent(&agent).await.unwrap();
        agent
    }

    #[tokio::test]
    async fn summaries_only_include_children_and_their_latest_conclusion() {
        let store = store().await;
        let parent = service::create_todo(
            &store,
            CreateTodoParams {
                title: "排查缓存".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let member = agent(&store, "小查").await;
        let child = child(&store, &parent.id, "查命中率", &member.id).await;
        let unstarted = summary(&store, child.clone()).await.unwrap();
        assert!(unstarted.session_runtime.is_none() && unstarted.session_model.is_none());
        service::create_todo(
            &store,
            CreateTodoParams {
                title: "无关的 Todo".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();

        let now = Utc::now();
        let session = Session {
            native_artifact_origins: None,
            agent_name_snapshot: None,
            agent_color_snapshot: None,
            group_name_snapshot: None,
            id: crate::new_id(),
            todo_id: Some(child.id.clone()),
            agent_id: member.id.clone(),
            group_id: None,
            membership_id: None,
            workspace_id: None,
            worktree_path: Some("/tmp/agenta/worktrees/check-rate".into()),
            branch: Some("agenta/check-rate".into()),
            base_branch: None,
            runtime: RuntimeKind::Dsh,
            model: "session-model".into(),
            effort: Effort::Medium,
            reasoning_effort: None,
            codex_options: None,
            acp_options: None,
            status: SessionStatus::WaitingInput,
            title: "查命中率".into(),
            native_session_id: None,
            turn_id: None,
            pending_approval: None,
            unread: false,
            pending_async_question_ids: None,
            event_count: 0,
            created_at: now,
            updated_at: now,
            last_event_at: None,
            last_turn_at: None,
            last_turn_outcome: None,
            sidebar: None,
            codex_account_id: None,
            assignment: None,
            assignment_history: Vec::new(),
            default_approval_reviewer: Default::default(),
        };
        store.save_session(&session).await.unwrap();
        for (seq, kind, text) in [
            (1, SessionEventKind::UserMessage, "查一下"),
            (2, SessionEventKind::AssistantMessage, "第一次结论"),
            (
                3,
                SessionEventKind::AssistantMessage,
                "命中率 92%，前缀带了时间戳",
            ),
            (4, SessionEventKind::AssistantMessage, "已撤回的结论"),
        ] {
            let mut event = agenta_protocol::SessionEvent::new(&session.id, seq, kind);
            event.text = Some(text.into());
            store.append_event(&mut event).await.unwrap();
        }
        let mut rewind =
            agenta_protocol::SessionEvent::new(&session.id, 0, SessionEventKind::Notice)
                .data(serde_json::json!({"historyRewind": {"afterSeq": 3, "beforeSeq": 4}}));
        store.append_event(&mut rewind).await.unwrap();

        let summary = summaries(&store, &parent.id).await.unwrap();
        assert_eq!(summary.len(), 1);
        assert_eq!(summary[0].last_reply_seq, Some(3));
        assert_eq!(summary[0].agent_name, "小查");
        assert_eq!(summary[0].session_id.as_deref(), Some(session.id.as_str()));
        assert_eq!(summary[0].session_runtime, Some(RuntimeKind::Dsh));
        assert_eq!(summary[0].session_model.as_deref(), Some("session-model"));
        assert_eq!(
            summary[0].last_message.as_deref(),
            Some("命中率 92%，前缀带了时间戳")
        );
        assert_eq!(summary[0].branch.as_deref(), Some("agenta/check-rate"));
        assert_eq!(
            summary[0].worktree_path.as_deref(),
            Some("/tmp/agenta/worktrees/check-rate")
        );
        assert!(summary[0].pending_approval.is_none());

        let mut cleared = session.clone();
        cleared.branch = None;
        cleared.worktree_path = None;
        store.save_session(&cleared).await.unwrap();
        let cleared_summaries = summaries(&store, &parent.id).await.unwrap();
        assert!(cleared_summaries[0].branch.is_none());
        assert!(cleared_summaries[0].worktree_path.is_none());

        let reply = format!("{}TC-06 失败与交付", "测🌟".repeat(REPLY_PAGE_CHARS));
        let mut event =
            agenta_protocol::SessionEvent::new(&session.id, 0, SessionEventKind::AssistantMessage);
        event.text = Some(reply.clone());
        store.append_event(&mut event).await.unwrap();
        let mut item = summaries(&store, &parent.id).await.unwrap().remove(0);
        assert_eq!(item.next_message_offset, Some(1200));
        let mut joined = item.last_message.clone().unwrap();
        while let Some(offset) = item.next_message_offset {
            expand_reply(&store, &mut item, offset).await.unwrap();
            joined.push_str(item.last_message.as_deref().unwrap());
        }
        assert_eq!(joined, reply);
        let mut targeted = summaries(&store, &parent.id).await.unwrap().remove(0);
        expand_reply(&store, &mut targeted, 0).await.unwrap();
        assert_eq!(targeted.next_message_offset, Some(REPLY_PAGE_CHARS as u32));
    }

    #[tokio::test]
    async fn accept_closes_the_child_and_keeps_user_memories_untouched() {
        let store = store().await;
        let parent = service::create_todo(
            &store,
            CreateTodoParams {
                title: "排查缓存".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let member = agent(&store, "小查").await;
        let child = child(&store, &parent.id, "查命中率", &member.id).await;
        let stranger = service::create_todo(
            &store,
            CreateTodoParams {
                title: "别人的 Todo".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();

        let previous = memory::remember(
            &store,
            MemoryScope::Todo,
            &parent.id,
            "手动记下：命中率基线是 96.8%",
            Some("user"),
            Utc::now(),
        )
        .await
        .unwrap();
        // Legacy acceptance no longer copies its note into Todo memory.
        let (done, expired) = accept(
            &store,
            &parent.id,
            &child.id,
            Some("  命中率回到 96.8%  "),
            "session-1",
            Utc::now(),
        )
        .await
        .unwrap();
        assert_eq!(done.status, TodoStatus::Done);
        assert!(done.completion_unread);
        assert!(done.completed_at.is_some());
        assert!(expired.is_empty());
        assert_eq!(done.progress, 100);
        let memories = memory::list(&store, MemoryScope::Todo, &parent.id)
            .await
            .unwrap();
        assert_eq!(memories.len(), 1);
        assert_eq!(memories[0].id, previous.id);
        assert_eq!(memories[0].content, "手动记下：命中率基线是 96.8%");
        assert_eq!(memories[0].source_session_id.as_deref(), Some("user"));

        let err = accept(
            &store,
            &parent.id,
            &stranger.id,
            None,
            "session-1",
            Utc::now(),
        )
        .await
        .unwrap_err();
        assert!(err.to_string().contains("不是当前 Todo 委派出去的"));
    }

    async fn assignment_fixture(store: &Store) -> (Todo, Session) {
        let parent = service::create_todo(
            store,
            CreateTodoParams {
                title: "排查缓存".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let member_agent = agent(store, "小查").await;
        let now = Utc::now();
        let session = Session {
            native_artifact_origins: None,
            agent_name_snapshot: None,
            agent_color_snapshot: None,
            group_name_snapshot: None,
            id: crate::new_id(),
            todo_id: Some(parent.id.clone()),
            agent_id: member_agent.id.clone(),
            group_id: None,
            membership_id: None,
            workspace_id: None,
            worktree_path: Some("/tmp/agenta/worktrees/check-rate".into()),
            branch: Some("agenta/check-rate".into()),
            base_branch: None,
            runtime: RuntimeKind::Fake,
            model: "fake-smart".into(),
            effort: Effort::Medium,
            reasoning_effort: None,
            codex_options: None,
            acp_options: None,
            status: SessionStatus::WaitingInput,
            title: "查命中率".into(),
            native_session_id: None,
            turn_id: None,
            pending_approval: None,
            unread: false,
            pending_async_question_ids: None,
            event_count: 0,
            created_at: now,
            updated_at: now,
            last_event_at: None,
            last_turn_at: None,
            last_turn_outcome: None,
            sidebar: None,
            codex_account_id: None,
            assignment: Some(Box::new(MemberAssignment {
                reply_after_seq: None,
                source_session_id: "lead".into(),
                source_agent_id: "lead-agent".into(),
                title: "查命中率".into(),
                prompt: "对比基线，说明调查结果。".into(),
                progress: None,
                cancelled_at: None,
                cancel_reason: None,
                taken_over_by_lead: None,
                superseded_by_session_id: None,
                accepted_at: None,
                note: None,
                notify_lead: None,
            })),
            assignment_history: Vec::new(),
            default_approval_reviewer: Default::default(),
        };
        (parent, session)
    }

    #[tokio::test]
    async fn query_bounds_history_before_reading_replies_and_never_hides_open_work() {
        use agenta_protocol::{DelegationCounts, DelegationScope::*};
        let store = store().await;
        let (parent, mut member) = assignment_fixture(&store).await;
        let now = Utc::now();
        for i in 0..70 {
            member.id = format!("closed-{i:02}");
            let work = member.assignment.as_mut().unwrap();
            let closed = now - chrono::Duration::seconds(i);
            work.accepted_at = (i < 66).then_some(closed);
            work.cancelled_at = (i >= 66).then_some(closed);
            work.taken_over_by_lead = (i >= 66).then_some(true);
            store.save_session(&member).await.unwrap();
        }
        let mut event =
            agenta_protocol::SessionEvent::new("closed-00", 0, SessionEventKind::AssistantMessage);
        event.text = Some(format!("{}末尾", "测🌟".repeat(4000)));
        store.append_event(&mut event).await.unwrap();
        let query = |opts| query_delegations(&store, &parent, opts);
        let empty = query(QueryOptions::default()).await.unwrap();
        assert!(empty.items.is_empty());
        assert_eq!(empty.hidden_closed, 70);
        let work = member.assignment.as_mut().unwrap();
        work.cancelled_at = None;
        work.taken_over_by_lead = None;
        for (id, status) in [
            ("z", SessionStatus::Failed),
            ("y", SessionStatus::WaitingInput),
            ("a", SessionStatus::Running),
        ] {
            member.id = id.into();
            member.status = status;
            member.updated_at = member.updated_at + chrono::Duration::seconds(1);
            store.save_session(&member).await.unwrap();
            let mut reply =
                agenta_protocol::SessionEvent::new(id, 0, SessionEventKind::AssistantMessage);
            reply.text = Some("测".repeat(301));
            store.append_event(&mut reply).await.unwrap();
        }
        for (scope, limit, returned) in [
            (Open, None, 0),
            (Recent, Some(5), 5),
            (Recent, None, 10),
            (All, None, 50),
        ] {
            let list = query(QueryOptions {
                scope,
                limit,
                ..Default::default()
            })
            .await
            .unwrap();
            assert_eq!(
                list.counts,
                DelegationCounts {
                    open: 3,
                    accepted: 66,
                    taken_over: 4,
                    ..Default::default()
                }
            );
            assert_eq!(list.hidden_closed, 70 - returned);
            assert!(list.has_more_closed);
            assert_eq!(list.items.len(), 3 + returned as usize);
            for (item, id) in list.items[..3].iter().zip(["z", "y", "a"]) {
                assert_eq!(item.session_id.as_deref(), Some(id));
                assert_eq!(item.last_message.as_ref().unwrap().chars().count(), 300);
                assert_eq!(item.next_message_offset, Some(300));
                assert!(item.last_reply_at.is_some() && item.last_reply_seq.is_some());
            }
            for (i, item) in list.items[3..].iter().enumerate() {
                assert_eq!(item.session_id.as_ref().unwrap(), &format!("closed-{i:02}"));
                assert!(
                    item.last_message.is_none()
                        && item.next_message_offset.is_none()
                        && item.last_reply_seq.is_none()
                );
            }
        }
        for (offset, len, next) in [(0, 8000, Some(8000)), (8000, 2, None)] {
            let detail = query(QueryOptions {
                assignment_id: Some("closed-00"),
                message_offset: offset,
                ..Default::default()
            })
            .await
            .unwrap();
            assert_eq!(detail.items.len(), 1);
            let item = &detail.items[0];
            assert_eq!(item.last_message.as_ref().unwrap().chars().count(), len);
            assert_eq!(item.next_message_offset, next);
            assert_eq!(item.last_reply_seq, Some(event.seq));
            assert_eq!(item.last_reply_at, Some(event.created_at));
        }
    }

    #[tokio::test]
    async fn adopt_marks_the_assignment_and_cancels_only_its_followup() {
        let store = store().await;
        let (parent, session) = assignment_fixture(&store).await;
        let now = Utc::now();
        store.save_session(&session).await.unwrap();
        let followup = crate::routines::save_followup(
            &store,
            &session.id,
            &parent.id,
            now + chrono::Duration::seconds(60),
            "检查结果",
            now,
        )
        .await
        .unwrap();
        let previous = memory::remember(
            &store,
            MemoryScope::Todo,
            &parent.id,
            "手动记下：只查只读指标",
            Some("user"),
            now,
        )
        .await
        .unwrap();

        let (adopted, cancelled) = adopt(
            &store,
            &parent.id,
            &session.id,
            Some("  确认是前缀里带了时间戳  "),
            "lead",
            now,
        )
        .await
        .unwrap();
        assert_eq!(cancelled, vec![followup.id.clone()]);
        let work = adopted.assignment.as_ref().unwrap();
        assert_eq!(work.accepted_at, Some(now));
        assert_eq!(work.note.as_deref(), Some("确认是前缀里带了时间戳"));
        assert!(crate::routines::find(&store, &followup.id)
            .await
            .unwrap()
            .is_none());
        let memories = memory::list(&store, MemoryScope::Todo, &parent.id)
            .await
            .unwrap();
        assert_eq!(memories.len(), 1);
        assert_eq!(memories[0].id, previous.id);
        assert_eq!(memories[0].content, "手动记下：只查只读指标");
    }
}
