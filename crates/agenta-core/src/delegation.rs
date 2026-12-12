//! Child Todos a group lead handed to its members.
//!
//! A delegation is not a separate table: it is a Todo with `parent_id` set and
//! a member as assignee. That keeps the list, filters and cleanup that already
//! exist working, and the lead only needs a compact summary of each child.
use crate::{actions, memory, Store};
use agenta_protocol::{Delegation, Memory, MemoryScope, SessionEventKind, Todo, TodoStatus};
use anyhow::{ensure, Context, Result};
use chrono::{DateTime, Utc};

/// How much of the member's last message the lead sees. Enough to judge a
/// conclusion, small enough that a status check stays cheap.
const LAST_MESSAGE_CHARS: usize = 1200;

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

/// One summary per child, newest session last so the lead sees the live one.
pub async fn summaries(store: &Store, parent_id: &str) -> Result<Vec<Delegation>> {
    let mut out = Vec::new();
    for todo in children(store, parent_id).await? {
        let agent_name = match todo.assignee_agent_id.as_deref() {
            Some(id) => store
                .get_agent(id)
                .await?
                .map(|agent| agent.name)
                .unwrap_or_else(|| "未分配".to_string()),
            None => "未分配".to_string(),
        };
        let sessions = store.sessions_for_todo(&todo.id).await?;
        let session = sessions
            .iter()
            .filter(|session| session.status != agenta_protocol::SessionStatus::Archived)
            .max_by_key(|session| session.created_at);
        let last_message = match session {
            Some(session) => last_assistant_message(store, &session.id).await?,
            None => None,
        };
        let pending_approval = actions::pending_for_todo(store, &todo.id)
            .await?
            .first()
            .map(|action| action.title.clone());
        out.push(Delegation {
            agent_name,
            session_id: session.map(|session| session.id.clone()),
            session_status: session.map(|session| session.status),
            last_message,
            pending_approval,
            branch: session.and_then(|session| session.branch.clone()),
            worktree_path: session.and_then(|session| session.worktree_path.clone()),
            todo,
        });
    }
    Ok(out)
}

async fn last_assistant_message(store: &Store, session_id: &str) -> Result<Option<String>> {
    let events = store.list_events(session_id, None).await?;
    let text = events
        .iter()
        .rev()
        .filter(|event| event.kind == SessionEventKind::AssistantMessage)
        .find_map(|event| event.text.as_deref().map(str::trim))
        .filter(|text| !text.is_empty());
    Ok(text.map(clamp))
}

fn clamp(text: &str) -> String {
    match text.char_indices().nth(LAST_MESSAGE_CHARS) {
        Some((index, _)) => format!("{}…", text[..index].trim_end()),
        None => text.to_string(),
    }
}

/// Close a child the lead has verified and keep the conclusion on the parent,
/// so the next session on this Todo inherits what was accepted.
pub async fn accept(
    store: &Store,
    parent_id: &str,
    todo_id: &str,
    note: Option<&str>,
    session_id: &str,
    now: DateTime<Utc>,
) -> Result<(Todo, Memory)> {
    let mut todo = store
        .get_todo(todo_id)
        .await?
        .context("找不到这个被委派的 Todo")?;
    ensure!(
        todo.parent_id.as_deref() == Some(parent_id),
        "这个 Todo 不是当前 Todo 委派出去的"
    );
    if todo.status != TodoStatus::Done {
        todo.completion_unread = true;
        todo.completed_at = Some(now);
    }
    todo.status = TodoStatus::Done;
    todo.progress = 100;
    todo.needs_me_reason = None;
    todo.updated_at = now;
    store.save_todo(&todo).await?;

    let note = note.map(str::trim).filter(|note| !note.is_empty());
    let content = match note {
        Some(note) => format!("验收「{}」：{}", todo.title, note),
        None => format!("验收「{}」", todo.title),
    };
    let memory = memory::remember(
        store,
        MemoryScope::Todo,
        parent_id,
        &content,
        Some(session_id),
        now,
    )
    .await?;
    Ok((todo, memory))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::service;
    use agenta_protocol::{
        Agent, CreateTodoParams, Effort, MemoryScope, RuntimeKind, Session, SessionStatus,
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
            CreateTodoParams { title: "排查缓存".into(), ..Default::default() },
        )
        .await
        .unwrap();
        let member = agent(&store, "小查").await;
        let child = child(&store, &parent.id, "查命中率", &member.id).await;
        service::create_todo(
            &store,
            CreateTodoParams { title: "无关的 Todo".into(), ..Default::default() },
        )
        .await
        .unwrap();

        let now = Utc::now();
        let session = Session {
            id: crate::new_id(),
            todo_id: Some(child.id.clone()),
            agent_id: member.id.clone(),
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
            event_count: 0,
            created_at: now,
            updated_at: now,
            last_event_at: None,
            last_turn_outcome: None,
            sidebar: None,
            default_approval_reviewer: Default::default(),
        };
        store.save_session(&session).await.unwrap();
        for (seq, kind, text) in [
            (1, SessionEventKind::UserMessage, "查一下"),
            (2, SessionEventKind::AssistantMessage, "第一次结论"),
            (3, SessionEventKind::AssistantMessage, "命中率 92%，前缀带了时间戳"),
        ] {
            let mut event = agenta_protocol::SessionEvent::new(&session.id, seq, kind);
            event.text = Some(text.into());
            store.append_event(&mut event).await.unwrap();
        }

        let summary = summaries(&store, &parent.id).await.unwrap();
        assert_eq!(summary.len(), 1);
        assert_eq!(summary[0].agent_name, "小查");
        assert_eq!(summary[0].session_id.as_deref(), Some(session.id.as_str()));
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
    }

    #[tokio::test]
    async fn accept_closes_the_child_and_keeps_the_note_on_the_parent() {
        let store = store().await;
        let parent = service::create_todo(
            &store,
            CreateTodoParams { title: "排查缓存".into(), ..Default::default() },
        )
        .await
        .unwrap();
        let member = agent(&store, "小查").await;
        let child = child(&store, &parent.id, "查命中率", &member.id).await;
        let stranger = service::create_todo(
            &store,
            CreateTodoParams { title: "别人的 Todo".into(), ..Default::default() },
        )
        .await
        .unwrap();

        let (done, memory) = accept(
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
        assert_eq!(done.progress, 100);
        assert_eq!(memory.scope, MemoryScope::Todo);
        assert_eq!(memory.scope_id, parent.id);
        assert_eq!(memory.content, "验收「查命中率」：命中率回到 96.8%");

        let err = accept(&store, &parent.id, &stranger.id, None, "session-1", Utc::now())
            .await
            .unwrap_err();
        assert!(err.to_string().contains("不是当前 Todo 委派出去的"));
    }
}
