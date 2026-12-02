use crate::state::{find_lark_cli, AppState};
use agenta_core::{input_commands, service, Store};
use agenta_protocol::{
    BotRoute, CreateSessionParams, CreateTodoParams, InboxItem, InboxStatus, InputCommandAction,
    Priority, Quadrant, ServerEvent, SourceInfo, SourceKind, SourceRef, Todo, TodoStatus,
    UpdateTodoParams,
};
use agenta_source::{lark, SourceEvent};
use anyhow::{Context, Result};
use serde_json::{json, Value};
use std::path::Path;
use tokio::sync::mpsc;

pub async fn consume_events(state: AppState, mut rx: mpsc::UnboundedReceiver<SourceEvent>) {
    while let Some(event) = rx.recv().await {
        match ingest_into(&state.store, &state.home, event).await {
            Ok(IngestOutcome::Todo { todo, start }) => {
                state.broadcast(ServerEvent::TodoUpserted { todo: todo.clone() });
                if start {
                    start_lark_todo(&state, &todo).await;
                }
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
    Todo { todo: Todo, start: bool },
    Inbox(InboxItem),
    Duplicate,
}

async fn start_lark_todo(state: &AppState, todo: &Todo) {
    let params = CreateSessionParams {
        todo_id: Some(todo.id.clone()),
        agent_id: None,
        group_id: None,
        workspace_id: None,
        temporary_workspace: None,
        cwd: None,
        title: None,
        initial_prompt: None,
        attachments: None,
        model_override: None,
        codex_options: None,
        acp_options: None,
    };
    if let Err(error) = crate::rpc::create_session(state, params).await {
        tracing::warn!(todo_id = %todo.id, reason = %error.message, "could not start a Feishu Todo");
        let _session_update = state.session_updates.lock().await;
        let update = UpdateTodoParams {
            id: todo.id.clone(),
            status: Some(TodoStatus::NeedsMe),
            needs_me_reason: Some(crate::events::FAILED_REASON.to_string()),
            ..Default::default()
        };
        match service::update_todo(&state.store, update).await {
            Ok(todo) => state.broadcast(ServerEvent::TodoUpserted { todo }),
            Err(error) => tracing::warn!("failed to mark a source Todo for review: {error:#}"),
        }
    }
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
    let owner_bot = bot_agent.and_then(|agent| {
        let bot = agent.bot.as_ref()?;
        let owner = bot.owner_open_id.as_deref()?.trim();
        (!owner.is_empty()
            && event.sender.as_deref() == Some(owner)
            && event.profile.as_deref() == Some(bot.lark_profile.trim()))
        .then_some((agent, bot))
    });
    let invocation = owner_bot
        .filter(|_| event.source == SourceKind::Lark && event.chat_type.as_deref() == Some("p2p"))
        .and_then(|(_, bot)| {
            let (command, content) = input_commands::parse(&settings.input_commands, &event.body)?;
            let disabled = bot
                .disabled_command_ids
                .as_ref()
                .is_some_and(|ids| ids.contains(&command.id));
            Some((command.action, content, disabled))
        });
    let command_inbox_reason = match invocation {
        Some((_, _, true)) => Some("此 Bot 已关闭这条指令"),
        Some((_, "", false)) => Some("指令缺少任务内容"),
        Some((InputCommandAction::Inbox, _, false)) => Some("按指令放入收件箱"),
        _ => None,
    };
    let task = invocation.filter(|_| command_inbox_reason.is_none());
    let start = task.is_some_and(|(action, _, _)| action == InputCommandAction::Start);
    let record = task.is_some_and(|(action, _, _)| action == InputCommandAction::Todo);
    let is_agenta_label = event
        .labels
        .iter()
        .any(|label| label.eq_ignore_ascii_case("agenta"));
    let source = source_ref(&event);
    let explicit_task = task.map(|(_, content, _)| content);
    let text = explicit_task
        .map(str::to_owned)
        .unwrap_or_else(|| format!("{} {}", event.title, event.body));
    let requested_workspace = explicit_task.and_then(|body| {
        body.lines().skip(1).find_map(|line| {
            let line = line.trim();
            line.strip_prefix("工作区：")
                .or_else(|| line.strip_prefix("工作区:"))
                .map(str::trim)
        })
    });
    let mut matches = workspaces
        .iter()
        .filter(|workspace| requested_workspace.is_some_and(|name| workspace.name == name));
    let named_workspace = matches.next().filter(|_| matches.next().is_none());
    let workspace_id = named_workspace
        .map(|workspace| workspace.id.clone())
        .or(event.workspace_id.clone());
    let workspace = workspace_id
        .as_deref()
        .and_then(|id| workspaces.iter().find(|workspace| workspace.id == id));
    let eligible: Vec<_> = groups
        .into_iter()
        .filter(|group| {
            workspace.is_none_or(|workspace| group.allows_workspace(&workspace.id))
                && agents.iter().any(|agent| agent.id == group.lead_agent_id)
        })
        .collect();
    let eligible_group_id = |id: Option<&str>| {
        id.filter(|id| eligible.iter().any(|group| group.id == *id))
            .map(str::to_owned)
    };
    let default_group = eligible_group_id(settings.default_group_id.as_deref());
    let mut suggestion = service::triage(&text, &eligible, &workspaces, default_group.as_deref());
    if let Some(preferred) =
        workspace.and_then(|workspace| eligible_group_id(workspace.default_group_id.as_deref()))
    {
        suggestion.group_id = Some(preferred);
        suggestion.reason = "按工作区的默认小组分配".to_string();
    }
    let assignment = match (event.source, owner_bot) {
        (SourceKind::Lark, Some((agent, bot))) if command_inbox_reason.is_none() => {
            match bot.route_to {
                BotRoute::Self_ => Some((Some(agent.id.clone()), None)),
                BotRoute::Group => eligible_group_id(
                    bot.group_id
                        .as_deref()
                        .or(settings.default_group_id.as_deref()),
                )
                .map(|group_id| (None, Some(group_id))),
                BotRoute::Router if start || record => suggestion
                    .group_id
                    .clone()
                    .map(|id| (None, Some(id)))
                    .or_else(|| {
                        if workspace.is_some() {
                            return None;
                        }
                        [
                            settings.router_agent_id.as_ref(),
                            settings.default_agent_id.as_ref(),
                        ]
                        .into_iter()
                        .flatten()
                        .find(|id| agents.iter().any(|agent| agent.id == **id))
                        .map(|id| (Some(id.clone()), None))
                    }),
                BotRoute::Router => None,
            }
        }
        (SourceKind::Github, _) if is_agenta_label => Some((
            settings
                .router_agent_id
                .clone()
                .or_else(|| settings.default_agent_id.clone()),
            settings.default_group_id.clone(),
        )),
        _ => None,
    };
    if let Some((assignee, group_id)) = assignment
        .or_else(|| record.then_some((None, None)))
        .filter(|_| requested_workspace.is_none() || named_workspace.is_some())
    {
        let content = explicit_task.unwrap_or(&event.body);
        let status = if record && assignee.is_none() && group_id.is_none() {
            TodoStatus::Unscheduled
        } else {
            TodoStatus::Ready
        };
        let todo = service::create_todo(
            store,
            CreateTodoParams {
                title: if start || record {
                    content
                        .lines()
                        .next()
                        .unwrap_or(content)
                        .chars()
                        .take(80)
                        .collect()
                } else {
                    event.title
                },
                description: Some(content.to_string()),
                status: Some(status),
                priority: Some(if start || record {
                    suggestion.priority
                } else {
                    Priority::Medium
                }),
                quadrant: Some(if start || record {
                    suggestion.quadrant
                } else {
                    Quadrant::NotUrgentImportant
                }),
                group_id,
                assignee_agent_id: assignee,
                source: Some(source),
                tags: Some(event.labels.clone()),
                workspace_ids: workspace_id.map(|id| vec![id]),
                ..Default::default()
            },
        )
        .await?;
        return Ok(IngestOutcome::Todo { todo, start });
    }
    if let Some(reason) = command_inbox_reason {
        suggestion.reason = reason.to_string();
    } else if requested_workspace.is_some() && named_workspace.is_none() {
        suggestion.reason = "找不到唯一的同名工作区，请确认后再开始".to_string();
    } else if start || owner_bot.is_some_and(|(_, bot)| bot.route_to == BotRoute::Group) {
        suggestion.reason = "没有可用的小组或 Agent，请确认分配后再开始".to_string();
    }
    let (title, body) = match invocation {
        Some((InputCommandAction::Inbox, content, false)) if !content.is_empty() => (
            content
                .lines()
                .next()
                .unwrap_or(content)
                .chars()
                .take(80)
                .collect(),
            content.to_string(),
        ),
        _ => (event.title, event.body),
    };
    let item = InboxItem {
        id: service::new_id(),
        source,
        title,
        body,
        sender: event.sender,
        received_at: event.received_at,
        status: InboxStatus::Unread,
        archived: false,
        suggestion: Some(suggestion),
        todo_id: None,
        workspace_id,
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
                disabled_command_ids: None,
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
        let IngestOutcome::Todo { todo, start: false } = first else {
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
    async fn lark_router_starts_only_explicit_owner_private_requests() {
        let (store, root) = fixture().await;
        let mut agent = store.get_agent("agent-1").await.unwrap().unwrap();
        agent.bot.as_mut().unwrap().route_to = BotRoute::Router;
        store.save_agent(&agent).await.unwrap();

        let command = |id: &str| {
            let mut request = event(SourceKind::Lark, id, vec![]);
            request.body = "帮我做：私聊测试\n这是完整描述".into();
            request
        };
        let request = command("om_direct");
        let first = ingest_into(&store, &root, request).await.unwrap();
        let IngestOutcome::Todo { todo, start: true } = first else {
            panic!("expected automatic Todo")
        };
        assert_eq!(todo.title, "私聊测试");
        assert_eq!(todo.description, "私聊测试\n这是完整描述");
        assert_eq!(todo.assignee_agent_id.as_deref(), Some("agent-1"));
        assert!(matches!(
            ingest_into(&store, &root, command("om_direct"))
                .await
                .unwrap(),
            IngestOutcome::Duplicate
        ));

        let mut group = command("om_group");
        group.chat_type = Some("group".into());
        let mut someone_else = command("om_other_sender");
        someone_else.sender = Some("another-user".into());
        let mut missing_workspace = command("om_missing_workspace");
        missing_workspace.body.push_str("\n工作区：不存在");
        for record in [
            group,
            someone_else,
            missing_workspace,
            event(SourceKind::Lark, "om_note", vec![]),
        ] {
            assert!(matches!(
                ingest_into(&store, &root, record).await.unwrap(),
                IngestOutcome::Inbox(_)
            ));
        }
        tokio::fs::remove_dir_all(root).await.ok();
    }

    #[tokio::test]
    async fn lark_commands_override_direct_routing_and_inherit_per_bot() {
        let (store, root) = fixture().await;
        let mut first = store.get_agent("agent-1").await.unwrap().unwrap();
        let mut second = first.clone();
        second.id = "agent-2".into();
        second.bot.as_mut().unwrap().lark_profile = "cli_second".into();
        first.bot.as_mut().unwrap().disabled_command_ids = Some(vec!["start".into()]);
        store.save_agent(&first).await.unwrap();
        store.save_agent(&second).await.unwrap();

        let mut settings = store.settings("").await.unwrap();
        let start = settings
            .input_commands
            .iter_mut()
            .find(|cmd| cmd.id == "start")
            .unwrap();
        start.trigger = "/build".into();
        start.aliases = vec!["开始修".into()];
        store.save_settings(&settings).await.unwrap();

        let command = |id: &str, body: &str, other_bot: bool| {
            let mut request = event(SourceKind::Lark, id, vec![]);
            request.body = body.into();
            if other_bot {
                request.bot_agent_id = Some("agent-2".into());
                request.profile = Some("cli_second".into());
            }
            request
        };

        let inbox = ingest_into(
            &store,
            &root,
            command("collect", "/inbox 修复反馈\n附件说明", false),
        )
        .await
        .unwrap();
        let IngestOutcome::Inbox(item) = inbox else {
            panic!("explicit inbox must override self routing")
        };
        assert_eq!(item.title, "修复反馈");
        assert_eq!(item.body, "修复反馈\n附件说明");
        assert_eq!(item.todo_id, None);

        let todo = ingest_into(&store, &root, command("record", "/todo 修复反馈", false))
            .await
            .unwrap();
        let IngestOutcome::Todo { todo, start: false } = todo else {
            panic!("record without launching")
        };
        assert_eq!(todo.title, "修复反馈");
        assert_eq!(todo.assignee_agent_id.as_deref(), Some("agent-1"));

        for (id, body) in [
            ("disabled", "/build 修复反馈"),
            ("disabled_alias", "开始修反馈"),
        ] {
            assert!(matches!(
                ingest_into(&store, &root, command(id, body, false))
                    .await
                    .unwrap(),
                IngestOutcome::Inbox(_)
            ));
        }
        let launched = ingest_into(&store, &root, command("inherited", "/build 修复反馈", true))
            .await
            .unwrap();
        let IngestOutcome::Todo { todo, start: true } = launched else {
            panic!("the second bot inherits the renamed command")
        };
        assert_eq!(todo.assignee_agent_id.as_deref(), Some("agent-2"));
        assert_eq!(todo.title, "修复反馈");
        for (id, body) in [
            ("old_name", "/do 修复反馈"),
            ("prefix_collision", "/builder 修复反馈"),
        ] {
            assert!(matches!(
                ingest_into(&store, &root, command(id, body, true))
                    .await
                    .unwrap(),
                IngestOutcome::Todo { start: false, .. }
            ));
        }
        tokio::fs::remove_dir_all(root).await.ok();
    }

    #[tokio::test]
    async fn lark_named_workspace_prefers_its_group_and_checks_access() {
        let (store, root) = fixture().await;
        let mut agent = store.get_agent("agent-1").await.unwrap().unwrap();
        agent.bot.as_mut().unwrap().route_to = BotRoute::Router;
        store.save_agent(&agent).await.unwrap();
        let mut workspace = service::workspace_from_path(root.to_str().unwrap(), &store)
            .await
            .unwrap();
        workspace.name = "目标项目".to_string();
        workspace.default_group_id = Some("workspace-group".to_string());
        store.save_workspace(&workspace).await.unwrap();
        let now = Utc::now();
        let mut group = agenta_protocol::Group {
            id: "workspace-group".to_string(),
            name: "项目组".to_string(),
            emoji: String::new(),
            color: String::new(),
            description: String::new(),
            lead_agent_id: agent.id.clone(),
            granted_skills: Vec::new(),
            allowed_workspace_ids: vec![workspace.id.clone()],
            rules: Vec::new(),
            created_at: now,
            updated_at: now,
        };
        store.save_group(&group).await.unwrap();
        let command = |id: &str| {
            let mut request = event(SourceKind::Lark, id, vec![]);
            request.body = "帮我做：工作区测试\n工作区：目标项目".into();
            request
        };
        let result = ingest_into(&store, &root, command("om_workspace"))
            .await
            .unwrap();
        let IngestOutcome::Todo { todo, start: true } = result else {
            panic!("expected assigned Todo")
        };
        assert_eq!(todo.group_id.as_deref(), Some(group.id.as_str()));
        assert_eq!(todo.workspace_ids, [workspace.id]);
        assert_eq!(todo.assignee_agent_id, None);

        group.allowed_workspace_ids = vec!["other-workspace".to_string()];
        store.save_group(&group).await.unwrap();
        assert!(matches!(
            ingest_into(&store, &root, command("om_restricted"))
                .await
                .unwrap(),
            IngestOutcome::Inbox(_)
        ));
        tokio::fs::remove_dir_all(root).await.ok();
    }

    #[tokio::test]
    async fn github_label_routes_to_router_and_other_goes_to_inbox() {
        let (store, root) = fixture().await;
        let mut labeled_event = event(SourceKind::Github, "issue-42", vec!["agenta".to_string()]);
        labeled_event.workspace_id = Some("workspace-1".to_string());
        let labeled = ingest_into(&store, &root, labeled_event).await.unwrap();
        let IngestOutcome::Todo { todo, start: false } = labeled else {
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
