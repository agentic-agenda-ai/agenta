use crate::state::{find_lark_cli, AppState};
use agenta_core::{service, Store};
use agenta_protocol::{
    BotRoute, CreateTodoParams, InboxItem, InboxStatus, Priority, Quadrant, ServerEvent,
    SourceInfo, SourceKind, SourceRef, Todo, TodoStatus,
};
use agenta_source::{lark, SourceEvent};
use anyhow::{Context, Result};
use serde_json::{json, Value};
use std::path::Path;
use tokio::sync::mpsc;

pub async fn consume_events(state: AppState, mut rx: mpsc::UnboundedReceiver<SourceEvent>) {
    while let Some(event) = rx.recv().await {
        match ingest_into(&state.store, &state.home, event).await {
            Ok(IngestOutcome::Todo(todo)) => {
                state.broadcast(ServerEvent::TodoUpserted { todo });
            }
            Ok(IngestOutcome::Inbox(item)) => {
                state.broadcast(ServerEvent::InboxUpserted { item });
            }
            Ok(IngestOutcome::Duplicate) => {}
            Err(error) => tracing::warn!("source event ingest failed: {error:#}"),
        }
    }
}

enum IngestOutcome {
    Todo(agenta_protocol::Todo),
    Inbox(InboxItem),
    Duplicate,
}

pub async fn consume_status(state: AppState, mut rx: mpsc::UnboundedReceiver<SourceInfo>) {
    while let Some(info) = rx.recv().await {
        let snapshot = {
            let mut sources = state.sources.write().await;
            match sources.iter_mut().find(|source| source.id == info.id) {
                Some(existing) => *existing = info,
                None => sources.push(info),
            }
            sources.sort_by(|a, b| a.id.cmp(&b.id));
            sources.clone()
        };
        state.broadcast(ServerEvent::Sources { sources: snapshot });
    }
}

async fn ingest_into(store: &Store, home: &Path, event: SourceEvent) -> Result<IngestOutcome> {
    if seen(store, &event).await? {
        tracing::debug!(
            source = event.source.label(),
            external_id = %event.external_id,
            "skipping duplicate source event"
        );
        return Ok(IngestOutcome::Duplicate);
    }

    let agents = store.list_agents().await?;
    let groups = store.list_groups().await?;
    let workspaces = store.list_workspaces().await?;
    let settings = store.settings(&home.to_string_lossy()).await?;

    let bot_agent = event
        .bot_agent_id
        .as_deref()
        .and_then(|id| agents.iter().find(|agent| agent.id == id));
    let route = bot_agent
        .and_then(|agent| agent.bot.as_ref())
        .map(|bot| bot.route_to)
        .unwrap_or(BotRoute::Router);

    let is_agenta_label = event
        .labels
        .iter()
        .any(|label| label.eq_ignore_ascii_case("agenta"));
    let direct = match event.source {
        SourceKind::Lark => bot_agent.is_some() && route != BotRoute::Router,
        SourceKind::Github => is_agenta_label,
        _ => false,
    };

    let source = source_ref(&event);
    if direct {
        let (assignee, group_id) = match event.source {
            SourceKind::Lark => {
                let group_id = if route == BotRoute::Group {
                    bot_agent
                        .and_then(|agent| agent.bot.as_ref())
                        .and_then(|bot| bot.group_id.clone())
                        .or_else(|| settings.default_group_id.clone())
                } else {
                    settings.default_group_id.clone()
                };
                (bot_agent.map(|agent| agent.id.clone()), group_id)
            }
            SourceKind::Github => (
                settings
                    .router_agent_id
                    .clone()
                    .or_else(|| settings.default_agent_id.clone()),
                settings.default_group_id.clone(),
            ),
            _ => (None, settings.default_group_id.clone()),
        };
        let todo = service::create_todo(
            store,
            CreateTodoParams {
                title: event.title.clone(),
                description: Some(event.body.clone()),
                status: Some(TodoStatus::Ready),
                priority: Some(Priority::Medium),
                quadrant: Some(Quadrant::NotUrgentImportant),
                group_id,
                assignee_agent_id: assignee,
                source: Some(source),
                tags: Some(event.labels.clone()),
                workspace_ids: event.workspace_id.clone().map(|id| vec![id]),
                ..Default::default()
            },
        )
        .await?;
        return Ok(IngestOutcome::Todo(todo));
    }

    let suggestion = service::triage(
        &format!("{} {}", event.title, event.body),
        &groups,
        &workspaces,
        settings.default_group_id.as_deref(),
    );
    let item = InboxItem {
        id: service::new_id(),
        source,
        title: event.title,
        body: event.body,
        sender: event.sender,
        received_at: event.received_at,
        status: InboxStatus::Unread,
        suggestion: Some(suggestion),
        todo_id: None,
        workspace_id: event.workspace_id,
    };
    store.save_inbox(&item).await?;
    Ok(IngestOutcome::Inbox(item))
}

async fn seen(store: &Store, event: &SourceEvent) -> Result<bool> {
    let inbox = store.list_inbox().await?;
    if inbox.iter().any(|item| {
        item.source.kind == event.source
            && item.source.external_id.as_deref() == Some(event.external_id.as_str())
    }) {
        return Ok(true);
    }
    let todos = store.list_todos().await?;
    Ok(todos.iter().any(|todo| {
        todo.source.as_ref().is_some_and(|source| {
            source.kind == event.source
                && source.external_id.as_deref() == Some(event.external_id.as_str())
        })
    }))
}

/// Before Todo rows tracked explicit assignees, direct source routes still
/// recorded their routing input in SourceRef.
pub async fn has_legacy_direct_assignee(
    store: &Store,
    todo: &Todo,
    agent_id: &str,
) -> Result<bool> {
    let Some(source) = &todo.source else {
        return Ok(false);
    };
    let detail: Value =
        serde_json::from_str(source.detail.as_deref().unwrap_or_default()).unwrap_or(Value::Null);
    match source.kind {
        SourceKind::Github => Ok(detail["labels"].as_array().is_some_and(|labels| {
            labels.iter().any(|label| {
                label
                    .as_str()
                    .is_some_and(|label| label.eq_ignore_ascii_case("agenta"))
            })
        })),
        SourceKind::Lark => {
            let Some(profile) = detail["profile"].as_str() else {
                return Ok(false);
            };
            Ok(store
                .get_agent(agent_id)
                .await?
                .and_then(|agent| agent.bot)
                .is_some_and(|bot| {
                    bot.route_to != BotRoute::Router && bot.lark_profile.trim() == profile
                }))
        }
        _ => Ok(false),
    }
}

fn source_ref(event: &SourceEvent) -> SourceRef {
    let label = match event.source {
        SourceKind::Lark => {
            let kind = match event.chat_type.as_deref() {
                Some("group") => "群聊",
                Some("p2p") => "私聊",
                _ => "消息",
            };
            format!("飞书 · {kind}")
        }
        SourceKind::Github => {
            if event.external_id.starts_with("pr-") {
                "GitHub · Review 请求".to_string()
            } else {
                "GitHub · Issue".to_string()
            }
        }
        other => other.label().to_string(),
    };
    let detail = json!({
        "chatId": event.chat_id,
        "messageId": event.external_id,
        "profile": event.profile,
        "labels": event.labels,
        "mentions": event.mentions,
    })
    .to_string();
    SourceRef {
        kind: event.source,
        label,
        url: event.url.clone(),
        external_id: Some(event.external_id.clone()),
        detail: Some(detail),
    }
}

pub async fn reply_to_inbox(item: &InboxItem, text: &str) -> Result<()> {
    let detail: Value = serde_json::from_str(item.source.detail.as_deref().unwrap_or("{}"))
        .unwrap_or_else(|_| json!({}));
    let message_id = detail
        .get("messageId")
        .and_then(Value::as_str)
        .context("这条收件箱消息没有飞书 message id")?;
    let profile = detail
        .get("profile")
        .and_then(Value::as_str)
        .context("这条收件箱消息没有 Bot profile")?;
    let cli = find_lark_cli().context("没有找到 lark-cli，无法回复飞书")?;
    lark::reply(&cli, profile, message_id, text).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use agenta_protocol::{Agent, AgentPermissions, AppSettings, BotBinding, Effort, RuntimeKind};
    use chrono::Utc;

    async fn fixture() -> (Store, std::path::PathBuf) {
        let root = std::env::temp_dir().join(format!("agenta-sources-{}", uuid::Uuid::new_v4()));
        tokio::fs::create_dir_all(&root).await.unwrap();
        let store = Store::open(&root.join("agenta.db")).await.unwrap();
        let now = Utc::now();
        let agent = Agent {
            id: "agent-1".to_string(),
            name: "助手".to_string(),
            title: "默认".to_string(),
            description: String::new(),
            avatar: "助".to_string(),
            color: "#0a84ff".to_string(),
            runtime: RuntimeKind::Fake,
            model: "fake-smart".to_string(),
            effort: Effort::Low,
            system_prompt: String::new(),
            skills: Vec::new(),
            skill_isolation: false,
            permissions: AgentPermissions::default(),
            bot: Some(BotBinding {
                lark_profile: "cli_test".to_string(),
                route_to: BotRoute::Self_,
                group_id: None,
                owner_open_id: Some("sender".to_string()),
            }),
            created_at: now,
            updated_at: now,
        };
        store.save_agent(&agent).await.unwrap();
        let settings = AppSettings {
            default_agent_id: Some("agent-1".to_string()),
            router_agent_id: Some("agent-1".to_string()),
            ..Default::default()
        };
        store.save_settings(&settings).await.unwrap();
        (store, root)
    }

    fn event(source: SourceKind, external_id: &str, labels: Vec<String>) -> SourceEvent {
        SourceEvent {
            source,
            external_id: external_id.to_string(),
            title: "标题".to_string(),
            body: "正文".to_string(),
            sender: Some("sender".to_string()),
            url: None,
            chat_id: Some("oc_1".to_string()),
            chat_type: Some("p2p".to_string()),
            mentions: Vec::new(),
            labels,
            workspace_id: None,
            bot_agent_id: (source == SourceKind::Lark).then(|| "agent-1".to_string()),
            profile: (source == SourceKind::Lark).then(|| "cli_test".to_string()),
            received_at: Utc::now(),
            raw: json!({}),
        }
    }

    #[tokio::test]
    async fn lark_self_route_creates_assigned_todo_and_dedupes() {
        let (store, root) = fixture().await;
        let first = ingest_into(&store, &root, event(SourceKind::Lark, "om_1", vec![]))
            .await
            .unwrap();
        let IngestOutcome::Todo(todo) = first else {
            panic!("expected todo");
        };
        assert_eq!(todo.assignee_agent_id.as_deref(), Some("agent-1"));
        assert_eq!(todo.source.as_ref().unwrap().kind, SourceKind::Lark);
        assert!(todo.assignee_is_explicit);
        assert!(has_legacy_direct_assignee(&store, &todo, "agent-1")
            .await
            .unwrap());

        let second = ingest_into(&store, &root, event(SourceKind::Lark, "om_1", vec![]))
            .await
            .unwrap();
        assert!(matches!(second, IngestOutcome::Duplicate));
        tokio::fs::remove_dir_all(root).await.ok();
    }

    #[tokio::test]
    async fn github_label_routes_to_router_and_other_goes_to_inbox() {
        let (store, root) = fixture().await;
        let mut labeled_event = event(SourceKind::Github, "issue-42", vec!["agenta".to_string()]);
        labeled_event.workspace_id = Some("workspace-1".to_string());
        let labeled = ingest_into(&store, &root, labeled_event).await.unwrap();
        let IngestOutcome::Todo(todo) = labeled else {
            panic!("expected todo");
        };
        assert_eq!(todo.assignee_agent_id.as_deref(), Some("agent-1"));
        assert!(todo.assignee_is_explicit);
        assert!(has_legacy_direct_assignee(&store, &todo, "agent-1")
            .await
            .unwrap());
        assert_eq!(todo.workspace_ids, vec!["workspace-1"]);

        let mut unlabeled_event = event(SourceKind::Github, "issue-43", vec![]);
        unlabeled_event.workspace_id = Some("workspace-2".to_string());
        let unlabeled = ingest_into(&store, &root, unlabeled_event).await.unwrap();
        let IngestOutcome::Inbox(item) = unlabeled else {
            panic!("expected inbox");
        };
        assert_eq!(item.source.external_id.as_deref(), Some("issue-43"));
        assert_eq!(item.workspace_id.as_deref(), Some("workspace-2"));
        assert!(item.suggestion.is_some());
        tokio::fs::remove_dir_all(root).await.ok();
    }
}
