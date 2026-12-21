pub(crate) mod lark_topics;

use crate::state::{find_lark_cli, AppState};
use agenta_core::{automation, input_commands, service, source_projects, Store};
use agenta_orch::Router;
use agenta_protocol::{
    Agent, BotBinding, BotRoute, CreateTodoParams, InboxItem, InboxStatus, InputCommandAction,
    Priority, Quadrant, ServerEvent, SourceInfo, SourceKind, SourceRef, Todo, TodoStatus,
};
use agenta_source::{lark, PendingSourceEvent, SourceEvent};
use anyhow::{Context, Result};
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::SqliteConnection;
use std::path::Path;
use std::time::Duration;
use tokio::sync::mpsc;

fn source_address(event: &SourceEvent) -> (String, String) {
    let binding = match event.source {
        SourceKind::Lark => json!([event.source, event.bot_agent_id, event.profile]),
        SourceKind::Github => json!([event.source, event.workspace_id, event.github_repo]),
        kind => json!([kind]),
    };
    let target = format!("source:{binding}");
    let key = format!("{target}:{}", event.external_id);
    (key, target)
}

fn project_scope(bot: Option<&BotBinding>) -> Value {
    bot.and_then(|bot| {
        let target = bot.group_trigger.as_ref()?.project.as_ref()?;
        Some(json!([target, bot.route_to, bot.group_id]))
    })
    .unwrap_or(Value::Null)
}

pub(crate) async fn enqueue_event(store: &Store, event: &SourceEvent) -> Result<()> {
    let (key, target) = source_address(event);
    let mut payload = serde_json::to_value(event)?;
    if event.source == SourceKind::Lark && event.chat_type.as_deref() == Some("group") {
        let agent = match event.bot_agent_id.as_deref() {
            Some(id) => store.active_agent(id).await?,
            None => None,
        };
        let scope = project_scope(agent.as_ref().and_then(|agent| agent.bot.as_ref()));
        if !scope.is_null() {
            payload["projectScope"] = scope;
        }
    }
    automation::enqueue(store, &key, &target, "source", &payload).await
}

pub async fn persist_events(store: Store, mut rx: mpsc::UnboundedReceiver<PendingSourceEvent>) {
    while let Some(pending) = rx.recv().await {
        while let Err(error) = enqueue_event(&store, &pending.event).await {
            tracing::warn!(external_id = %pending.event.external_id, "retrying source persistence: {error:#}");
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
        let _ = pending.persisted.send(());
    }
}

pub(crate) async fn deliver_persisted(state: &AppState, payload: Value) -> Result<()> {
    let scope = payload.get("projectScope").cloned().unwrap_or(Value::Null);
    deliver_inner(state, serde_json::from_value(payload)?, Some(&scope)).await
}

#[cfg(test)]
pub(crate) async fn deliver(state: &AppState, event: SourceEvent) -> Result<()> {
    deliver_inner(state, event, None).await
}

async fn deliver_inner(state: &AppState, event: SourceEvent, scope: Option<&Value>) -> Result<()> {
    // Both ingestion and topic delivery may reach session admission. Keep
    // those nested futures off the source worker's stack.
    match Box::pin(ingest(
        &state.store,
        &state.home,
        event,
        Some(&state.runtime_manager),
        scope,
    ))
    .await?
    {
        IngestOutcome::Todo(todo) => state.broadcast(ServerEvent::TodoUpserted { todo }),
        IngestOutcome::Inbox(item) => state.broadcast(ServerEvent::InboxUpserted { item }),
        IngestOutcome::Topic(effect) => Box::pin(effect.apply(state)).await,
        IngestOutcome::Duplicate | IngestOutcome::Ignored => {}
    }
    Ok(())
}

enum IngestOutcome {
    Todo(Todo),
    Inbox(InboxItem),
    Topic(lark_topics::Effect),
    Duplicate,
    Ignored,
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

#[cfg(test)]
async fn ingest_into(store: &Store, home: &Path, event: SourceEvent) -> Result<IngestOutcome> {
    ingest(store, home, event, None, None).await
}

async fn ingest(
    store: &Store,
    home: &Path,
    mut event: SourceEvent,
    runtime: Option<&agenta_runtime::RuntimeManager>,
    queued_scope: Option<&Value>,
) -> Result<IngestOutcome> {
    let agents = store.active_agents().await?;
    let groups = store.active_groups().await?;
    let workspaces = store.list_workspaces().await?;
    let settings = store.settings(&home.to_string_lossy()).await?;
    let role = store.router().await?;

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
    let group_trigger = bot_agent
        .and_then(|agent| agent.bot.as_ref())
        .and_then(|bot| bot.group_trigger.as_ref())
        .filter(|_| {
            event.source == SourceKind::Lark && event.chat_type.as_deref() == Some("group")
        });
    let topic = if let Some(group) = group_trigger {
        let Some((agent, _)) = owner_bot else {
            return Ok(IngestOutcome::Ignored);
        };
        let Some(binding) = lark_topics::Binding::from_agent(agent) else {
            return Ok(IngestOutcome::Ignored);
        };
        let owner = event.sender.as_deref().unwrap_or_default();
        let Some(body) = lark::group_command_text(&event, group, owner) else {
            return Ok(IngestOutcome::Ignored);
        };
        let bot_mention = lark::group_bot_text(&event, group, owner).is_some();
        event.body = body.to_string();
        event.title = event
            .body
            .lines()
            .next()
            .filter(|line| !line.is_empty())
            .map(|line| line.chars().take(80).collect())
            .unwrap_or_else(|| "飞书消息".to_string());
        Some(lark_topics::Message {
            binding,
            id: &event.external_id,
            topic: lark::Topic::from_event(&event),
            bot_mention,
        })
    } else {
        None
    };
    let (key, target) = source_address(&event);
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    let current_agent = if let Some(message) = &topic {
        if !message.in_scope() {
            return Ok(IngestOutcome::Ignored);
        }
        let Some(agent) = message.current_agent(&mut tx).await? else {
            return Ok(IngestOutcome::Ignored);
        };
        Some(agent)
    } else {
        None
    };
    let owner_bot = current_agent
        .as_ref()
        .map(|agent| {
            (
                agent,
                agent.bot.as_ref().expect("authenticated group binding"),
            )
        })
        .or(owner_bot);
    // The receipt survives edits or deletion of the Todo between commit and
    // queue acknowledgement. All effects below roll back with this receipt.
    if !insert_receipt(&mut tx, &key).await? || already_ingested(&mut tx, &event, &target).await? {
        tx.commit().await?;
        return Ok(IngestOutcome::Duplicate);
    }

    let unknown_group_command = group_trigger.is_some() && event.body.starts_with('/');
    let explicit = owner_bot
        .filter(|_| {
            event.source == SourceKind::Lark
                && (group_trigger.is_some() || event.chat_type.as_deref() == Some("p2p"))
        })
        .and_then(|(_, bot)| {
            let (command, content) = input_commands::parse(&settings.input_commands, &event.body)?;
            let disabled = bot
                .disabled_command_ids
                .as_ref()
                .is_some_and(|ids| ids.contains(&command.id));
            Some((command.action, content, disabled))
        });
    let scope_changed = event.source == SourceKind::Lark
        && event.chat_type.as_deref() == Some("group")
        && queued_scope.is_some_and(|scope| *scope != project_scope(owner_bot.map(|(_, bot)| bot)));
    if let Some(message) = topic.as_ref().filter(|_| !scope_changed) {
        if let Some(effect) = message
            .handle(&mut tx, store, runtime, &event, &key, &target, explicit)
            .await?
        {
            tx.commit().await?;
            return Ok(IngestOutcome::Topic(effect));
        }
    }
    let bound_project = topic
        .as_ref()
        .and_then(|message| message.binding.project.as_ref());
    let invocation =
        explicit.or_else(|| {
            (group_trigger.is_some() && bound_project.is_none() && !unknown_group_command)
                .then_some((InputCommandAction::Start, event.body.as_str(), false))
        });
    let mut command_inbox_reason = match invocation {
        Some((_, _, true)) => Some("此 Bot 已关闭这条指令"),
        Some((_, "", false)) => Some("指令缺少任务内容"),
        Some((InputCommandAction::Inbox, _, false)) => Some("按指令放入收件箱"),
        None if unknown_group_command => Some("无法识别这条指令"),
        None if bound_project.is_some() => Some("请用 /todo 记录或 /do 请求开工"),
        _ => None,
    };
    if scope_changed {
        if current_agent.is_none() {
            return Ok(IngestOutcome::Ignored);
        }
        command_inbox_reason = Some("消息排队后飞书项目绑定已变更，请确认归属");
    }
    let task = invocation.filter(|_| command_inbox_reason.is_none());
    let start = task.is_some_and(|(action, _, _)| action == InputCommandAction::Start);
    let record = task.is_some_and(|(action, _, _)| action == InputCommandAction::Todo);
    let is_agenta_label = event
        .labels
        .iter()
        .any(|label| label.eq_ignore_ascii_case("agenta"));
    let source = source_ref(&event, &target);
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
    if let (Some(message), Some((agent, _)), Some(content)) = (&topic, owner_bot, explicit_task) {
        if bound_project.is_some() {
            if requested_workspace.is_some() {
                command_inbox_reason = Some("已绑定项目，请移除消息中的工作区选择");
            } else if let Some(outcome) =
                capture_project(&mut tx, message, agent, &key, &source, content, start).await?
            {
                tx.commit().await?;
                return Ok(outcome);
            } else {
                command_inbox_reason = Some("绑定的项目或执行目标不可用，请核对飞书 Bot 设置");
            }
        }
    }
    let mut matches = workspaces
        .iter()
        .filter(|workspace| requested_workspace.is_some_and(|name| workspace.name == name));
    let named_workspace = matches.next().filter(|_| matches.next().is_none());
    let workspace_id = named_workspace
        .map(|workspace| workspace.id.clone())
        .or(event.workspace_id.clone());
    let router = Router::new(
        groups,
        &agents,
        &workspaces,
        workspace_id.as_deref(),
        role.as_ref(),
        settings.default_group_id.as_deref(),
    );
    let mut suggestion = router.suggest(&text, event.source);
    let router_agent = || {
        [
            settings.router_agent_id.as_ref(),
            settings.default_agent_id.as_ref(),
        ]
        .into_iter()
        .flatten()
        .find(|id| agents.iter().any(|agent| agent.id == **id))
        .cloned()
    };
    let assignment = match (event.source, owner_bot) {
        (SourceKind::Lark, Some((agent, bot))) if command_inbox_reason.is_none() => {
            match bot.route_to {
                BotRoute::Self_ => Some((Some(agent.id.clone()), None)),
                BotRoute::Group => router
                    .eligible_group_id(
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
                        if workspace_id.is_some() {
                            return None;
                        }
                        router_agent().map(|id| (Some(id), None))
                    }),
                BotRoute::Router => None,
            }
        }
        (SourceKind::Github, _) if is_agenta_label => {
            let group = suggestion.group_id.clone();
            // Keep the direct router Agent on the original default route. A
            // different destination group will run the Todo with its own lead.
            let assignee = if group.is_none() || group == settings.default_group_id {
                router_agent()
            } else {
                None
            };
            Some((assignee, group))
        }
        _ => None,
    };
    if let Some((assignee, group_id)) = assignment
        .or_else(|| record.then_some((None, None)))
        .filter(|_| {
            bound_project.is_none() && (requested_workspace.is_none() || named_workspace.is_some())
        })
    {
        let content = explicit_task.unwrap_or(&event.body);
        let status = if record && assignee.is_none() && group_id.is_none() {
            TodoStatus::Unscheduled
        } else {
            TodoStatus::Ready
        };
        let mut todo = service::build_todo(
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
            None,
            None,
        )?;
        agenta_core::projects::assign_legacy_on(&mut tx, &mut todo).await?;
        Store::save_todo_on(&mut tx, &todo).await?;
        if let Some(message) = &topic {
            message.bind_todo(&mut tx, &todo.id, start).await?;
            let receipt = if start { "已接单，已排队启动" } else { "已保存" };
            message
                .reply(
                    &mut tx,
                    &key,
                    &format!(
                        "{receipt} ·「{}」· {}\nAgenta → 全部 Todo，搜索标题或 ID {}",
                        todo.title,
                        lark_topics::todo_status(todo.status),
                        todo.id
                    ),
                )
                .await?;
        }
        if start {
            if let Some((agent, bot)) = owner_bot.filter(|_| group_trigger.is_some()) {
                agenta_core::lark_results::record_start_on(
                    &mut tx,
                    &todo.id,
                    &agent.id,
                    bot,
                    &event.external_id,
                )
                .await?;
            }
            let target = format!("todo:{}", todo.id);
            automation::enqueue_on(
                &mut tx,
                &format!("start:{key}"),
                &target,
                "start",
                &json!({"todoId": todo.id}),
            )
            .await?;
        }
        tx.commit().await?;
        return Ok(IngestOutcome::Todo(todo));
    }
    if bound_project.is_some() || scope_changed {
        suggestion.group_id = None;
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
        snooze_until: None,
        archived: false,
        suggestion: Some(suggestion),
        todo_id: None,
        workspace_id: workspace_id.filter(|_| bound_project.is_none() && !scope_changed),
    };
    Store::save_inbox_on(&mut tx, &item).await?;
    if let Some(message) = &topic {
        let reason = item.suggestion.as_ref().map(|value| value.reason.as_str()).unwrap_or_default();
        message
            .reply(
                &mut tx,
                &key,
                &format!("已放入 Agenta 收件箱 ·「{}」\n{reason}", item.title),
            )
            .await?;
    }
    tx.commit().await?;
    Ok(IngestOutcome::Inbox(item))
}

async fn capture_project(
    conn: &mut SqliteConnection,
    message: &lark_topics::Message<'_>,
    agent: &Agent,
    key: &str,
    source: &SourceRef,
    content: &str,
    start: bool,
) -> Result<Option<IngestOutcome>> {
    let Some(target) = message.binding.project.as_ref() else {
        return Ok(None);
    };
    let title: String = content
        .lines()
        .next()
        .unwrap_or(content)
        .chars()
        .take(80)
        .collect();
    if target.space_id.is_some() {
        let Some(capture) =
            source_projects::capture_shared(conn, target, &title, content, start).await?
        else {
            return Ok(None);
        };
        message.bind_todo(conn, &capture.todo_id, start).await?;
        let status = if capture.dispatched {
            "已派工，待接单"
        } else if start {
            "已保存为待安排 · 当前未选择可用的项目 Agent"
        } else {
            "已保存为待安排"
        };
        message
            .reply(
                conn,
                key,
                &format!(
                    "{status} ·「{title}」\nAgenta → 协作空间 · Todo ID {}",
                    capture.todo_id
                ),
            )
            .await?;
        return Ok(Some(IngestOutcome::Topic(lark_topics::Effect::Reply)));
    }

    let bot = agent.bot.as_ref().context("认证的 Bot 绑定不存在")?;
    let Some(destination) = source_projects::resolve_personal(
        conn,
        target,
        &agent.id,
        bot.route_to,
        bot.group_id.as_deref(),
        start,
    )
    .await?
    else {
        return Ok(None);
    };
    let todo = service::build_todo(
        CreateTodoParams {
            title,
            description: Some(content.to_owned()),
            project_id: Some(target.project_id.clone()),
            source: Some(source.clone()),
            status: Some(if start {
                TodoStatus::Ready
            } else {
                TodoStatus::Unscheduled
            }),
            group_id: destination.group_id,
            assignee_agent_id: destination.agent_id,
            temporary_workspace: Some(destination.workspace_id.is_none()),
            workspace_ids: destination.workspace_id.map(|id| vec![id]),
            ..Default::default()
        },
        None,
        None,
    )?;
    Store::save_todo_on(conn, &todo).await?;
    message.bind_todo(conn, &todo.id, start).await?;
    if start {
        agenta_core::lark_results::record_start_on(conn, &todo.id, &agent.id, bot, message.id)
            .await?;
        automation::enqueue_on(
            conn, &format!("start:{key}"), &format!("todo:{}", todo.id), "start",
            &json!({"todoId": todo.id, "larkProjectBinding": message.binding, "ownerMention": !message.bot_mention}),
        ).await?;
    }
    let receipt = if start {
        "已接单，已排队启动"
    } else {
        "已保存为待安排"
    };
    message
        .reply(
            conn,
            key,
            &format!(
                "{receipt} ·「{}」\nAgenta → 个人空间 · Todo ID {}",
                todo.title, todo.id
            ),
        )
        .await?;
    Ok(Some(IngestOutcome::Todo(todo)))
}

async fn insert_receipt(conn: &mut SqliteConnection, key: &str) -> Result<bool> {
    let result = sqlx::query(
        "INSERT INTO kv(key, value, updated_at) VALUES (?, '1', CURRENT_TIMESTAMP)
         ON CONFLICT(key) DO NOTHING",
    )
    .bind(key)
    .execute(conn)
    .await?;
    Ok(result.rows_affected() == 1)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LegacyItem {
    id: String,
    source: SourceRef,
    workspace_id: Option<String>,
    #[serde(default)]
    workspace_ids: Vec<String>,
}

async fn already_ingested(
    conn: &mut SqliteConnection,
    event: &SourceEvent,
    target: &str,
) -> Result<bool> {
    let candidates: Vec<(String, String)> = sqlx::query_as(
        "SELECT kind, data FROM entities WHERE kind IN ('inbox', 'todo')
         AND json_extract(data, '$.source.externalId') = ?",
    )
    .bind(&event.external_id)
    .fetch_all(&mut *conn)
    .await?;
    let mut seen = false;
    for (kind, data) in candidates {
        let item: LegacyItem = serde_json::from_str(&data)?;
        let detail: Value = serde_json::from_str(item.source.detail.as_deref().unwrap_or(""))
            .unwrap_or(Value::Null);
        if item.source.kind != event.source {
            continue;
        }
        if let Some(binding) = detail["binding"].as_str() {
            seen |= binding == target;
            continue;
        }
        let compatible = match event.source {
            SourceKind::Lark => detail["profile"]
                .as_str()
                .is_none_or(|profile| event.profile.as_deref() == Some(profile)),
            SourceKind::Github => {
                let mut ids = item
                    .workspace_id
                    .iter()
                    .chain(&item.workspace_ids)
                    .peekable();
                (ids.peek().is_none() || ids.any(|id| Some(id) == event.workspace_id.as_ref()))
                    && item
                        .source
                        .url
                        .as_deref()
                        .zip(event.url.as_deref())
                        .is_none_or(|(old, new)| old.eq_ignore_ascii_case(new))
            }
            _ => true,
        };
        // Older rows lack a binding id. Attribute each matching historical
        // row once, even if another workspace polls the same remote later.
        if compatible {
            seen |= insert_receipt(conn, &format!("legacy-source:{kind}:{}", item.id)).await?;
        }
    }
    Ok(seen)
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
                .active_agent(agent_id)
                .await?
                .and_then(|agent| agent.bot)
                .is_some_and(|bot| {
                    bot.route_to != BotRoute::Router && bot.lark_profile.trim() == profile
                }))
        }
        _ => Ok(false),
    }
}

fn source_ref(event: &SourceEvent, target: &str) -> SourceRef {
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
        "binding": target,
        "chatId": event.chat_id,
        "chatType": event.chat_type,
        "threadId": (event.source == SourceKind::Lark).then(|| lark::thread_id(event)).flatten(),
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
    lark::reply(&cli, profile, message_id, text, false).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use agenta_protocol::{
        Agent, AgentPermissions, AppSettings, BotBinding, Effort, LarkGroupTrigger, RuntimeKind,
    };
    use chrono::Utc;

    async fn fixture() -> (Store, std::path::PathBuf) {
        let root = std::env::temp_dir().join(format!("agenta-sources-{}", uuid::Uuid::new_v4()));
        tokio::fs::create_dir_all(&root).await.unwrap();
        let store = Store::open(&root.join("agenta.db")).await.unwrap();
        let now = Utc::now();
        let agent = Agent {
            archived: false,
            id: "agent-1".to_string(),
            name: "助手".to_string(),
            title: "默认".to_string(),
            description: String::new(),
            avatar: "助".to_string(),
            color: "#0a84ff".to_string(),
            runtime: RuntimeKind::Fake,
            model: "fake-smart".to_string(),
            effort: Effort::Low,
            reasoning_effort: None,
            approval_reviewer: Default::default(),
            codex_account_id: None,
            default_permission_mode: None,
            antigravity_permission_mode: None,
            dsh_permission_mode: None,
            system_prompt: String::new(),
            skills: Vec::new(),
            skill_isolation: false,
            inherit_global_memory: true,
            permissions: AgentPermissions::default(),
            bot: Some(BotBinding {
                lark_profile: "cli_test".to_string(),
                route_to: BotRoute::Self_,
                group_id: None,
                owner_open_id: Some("sender".to_string()),
                disabled_command_ids: None,
                group_trigger: None,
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
            github_repo: None,
            bot_agent_id: (source == SourceKind::Lark).then(|| "agent-1".to_string()),
            profile: (source == SourceKind::Lark).then(|| "cli_test".to_string()),
            received_at: Utc::now(),
            raw: json!({}),
        }
    }

    async fn assert_start(store: &Store, todo: &Todo, expected: bool) {
        let payloads: Vec<String> = sqlx::query_scalar(
            "SELECT payload FROM event_queue WHERE kind = 'start' AND target = ?",
        )
        .bind(format!("todo:{}", todo.id))
        .fetch_all(store.pool())
        .await
        .unwrap();
        assert_eq!(payloads.len(), usize::from(expected));
        if expected {
            assert_eq!(
                serde_json::from_str::<Value>(&payloads[0]).unwrap(),
                json!({"todoId": todo.id})
            );
        }
    }

    async fn configure_group_trigger(store: &Store, allow_owner_mention: bool) {
        let mut agent = store.get_agent("agent-1").await.unwrap().unwrap();
        let bot = agent.bot.as_mut().unwrap();
        bot.owner_open_id = Some("ou_owner".into());
        bot.group_trigger = Some(LarkGroupTrigger {
            chat_id: "oc_1".into(),
            bot_open_id: "ou_bot".into(),
            allow_owner_mention,
            auto_reply_result: false,
            project: None,
        });
        store.save_agent(&agent).await.unwrap();
    }

    fn group_event(id: &str, body: &str) -> SourceEvent {
        let mut request = event(SourceKind::Lark, id, vec![]);
        request.chat_type = Some("group".into());
        request.sender = Some("ou_owner".into());
        request.body = body.into();
        request.raw = json!({
            "sender_type": "user",
            "message_type": "text",
            "thread_id": format!("omt_{id}"),
            "root_id": format!("om_root_{id}"),
            "mentions": [{"key": "@_user_1", "id": "ou_bot", "name": "Bot"}],
        });
        request
    }

    #[tokio::test]
    async fn configured_group_commands_use_existing_todo_and_inbox_paths() {
        let (store, root) = fixture().await;
        configure_group_trigger(&store, false).await;
        for (id, body, start) in [
            ("plain", "@Bot 检查\n保留正文", true),
            ("start", "@Bot /do 检查\n保留正文", true),
            ("record", "@Bot /todo 检查\n保留正文", false),
        ] {
            let mut request = group_event(id, body);
            if id == "plain" {
                request.raw.as_object_mut().unwrap().remove("root_id");
                request.raw.as_object_mut().unwrap().remove("thread_id");
            }
            let IngestOutcome::Todo(todo) = ingest_into(&store, &root, request).await.unwrap()
            else {
                panic!("expected Todo for {body}");
            };
            assert_eq!(todo.title, "检查");
            assert_eq!(todo.description, "检查\n保留正文");
            assert_start(&store, &todo, start).await;
            let source = todo.source.unwrap();
            let detail: Value = serde_json::from_str(&source.detail.unwrap()).unwrap();
            assert_eq!(detail["chatId"], "oc_1");
            assert_eq!(detail["chatType"], "group");
            if id == "plain" {
                assert!(detail["threadId"].is_null());
            } else {
                assert_eq!(detail["threadId"], format!("omt_{id}"));
            }
            assert_eq!(detail["messageId"], id);
            assert_eq!(detail["profile"], "cli_test");
        }
        for (body, expected) in [
            ("@Bot /inbox 保存", "保存"),
            ("@Bot /do", "/do"),
            ("@Bot", ""),
            ("@Bot /unknown 检查", "/unknown 检查"),
        ] {
            let IngestOutcome::Inbox(item) = ingest_into(&store, &root, group_event(body, body))
                .await
                .unwrap()
            else {
                panic!("expected inbox for {body}");
            };
            assert_eq!(item.body, expected);
        }
        assert_eq!(store.count("todo").await.unwrap(), 3);
        tokio::fs::remove_dir_all(root).await.ok();
    }

    #[tokio::test]
    async fn group_dispatch_example_starts_with_or_without_a_named_workspace() {
        let (store, root) = fixture().await;
        configure_group_trigger(&store, false).await;
        let mut workspace = service::workspace_from_path(root.to_str().unwrap(), &store)
            .await
            .unwrap();
        workspace.name = "示例项目".into();
        store.save_workspace(&workspace).await.unwrap();

        for (id, body, expected_workspaces) in [
            ("without-workspace", "@Bot /do 检查构建结果", vec![]),
            (
                "with-workspace",
                "@Bot /do 检查构建结果\n工作区：示例项目",
                vec![workspace.id.clone()],
            ),
        ] {
            let IngestOutcome::Todo(todo) = ingest_into(&store, &root, group_event(id, body))
                .await
                .unwrap()
            else {
                panic!("expected the dispatch example to create a Todo");
            };
            assert_start(&store, &todo, true).await;
            assert_eq!(todo.title, "检查构建结果");
            assert_eq!(todo.workspace_ids, expected_workspaces);
            let project_id = todo.project_id.as_deref().unwrap();
            assert!(store.get_project(project_id).await.unwrap().is_some());
        }
        tokio::fs::remove_dir_all(root).await.ok();
    }

    #[tokio::test]
    async fn configured_group_checks_chat_sender_profile_and_owner_mention_opt_in() {
        let (store, root) = fixture().await;
        configure_group_trigger(&store, false).await;
        let mut wrong_chat = group_event("wrong-chat", "@Bot /do 检查");
        wrong_chat.chat_id = Some("oc_other".into());
        let mut wrong_profile = group_event("wrong-profile", "@Bot /do 检查");
        wrong_profile.profile = Some("different-profile".into());
        let mut other_sender = group_event("other-sender", "@Bot /do 检查");
        other_sender.sender = Some("ou_other".into());
        let mut bot_sender = group_event("bot", "@Bot /do 检查");
        bot_sender.sender = Some("ou_bot".into());
        let mut impersonated_sender = group_event("sender-type", "@Bot /do 检查");
        impersonated_sender.raw["sender_type"] = json!("bot");
        let mut unstructured = group_event("literal", "@Bot /do 检查");
        unstructured.raw["mentions"] = json!([]);
        let mut self_mention = group_event("self-mention", "@Owner /todo 检查");
        self_mention.raw["mentions"] =
            json!([{"key": "@_user_1", "id": "ou_owner", "name": "Owner"}]);
        for request in [
            wrong_chat,
            wrong_profile,
            other_sender,
            bot_sender,
            impersonated_sender,
            unstructured,
            self_mention.clone(),
        ] {
            assert!(matches!(
                ingest_into(&store, &root, request).await.unwrap(),
                IngestOutcome::Ignored
            ));
        }
        assert_eq!(store.count("todo").await.unwrap(), 0);
        assert_eq!(store.count("inbox").await.unwrap(), 0);
        configure_group_trigger(&store, true).await;
        let IngestOutcome::Todo(todo) = ingest_into(&store, &root, self_mention).await.unwrap()
        else {
            panic!("the owner opted in to self-mentions");
        };
        assert_start(&store, &todo, false).await;

        let mut direct = group_event("direct", "/do 私聊检查");
        direct.chat_type = Some("p2p".into());
        let IngestOutcome::Todo(todo) = ingest_into(&store, &root, direct).await.unwrap() else {
            panic!("group settings must not affect private commands");
        };
        assert_start(&store, &todo, true).await;
        tokio::fs::remove_dir_all(root).await.ok();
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
        assert_start(&store, &todo, false).await;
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
        let IngestOutcome::Todo(todo) = first else {
            panic!("expected automatic Todo")
        };
        assert_start(&store, &todo, true).await;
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
        let IngestOutcome::Todo(todo) = todo else {
            panic!("record without launching")
        };
        assert_start(&store, &todo, false).await;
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
        let IngestOutcome::Todo(todo) = launched else {
            panic!("the second bot inherits the renamed command")
        };
        assert_start(&store, &todo, true).await;
        assert_eq!(todo.assignee_agent_id.as_deref(), Some("agent-2"));
        assert_eq!(todo.title, "修复反馈");
        for (id, body) in [
            ("old_name", "/do 修复反馈"),
            ("prefix_collision", "/builder 修复反馈"),
        ] {
            let IngestOutcome::Todo(todo) = ingest_into(&store, &root, command(id, body, true))
                .await
                .unwrap()
            else {
                panic!("expected a direct Todo");
            };
            assert_start(&store, &todo, false).await;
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
            archived: false,
            id: "workspace-group".to_string(),
            name: "项目组".to_string(),
            emoji: String::new(),
            color: String::new(),
            description: String::new(),
            lead_agent_id: agent.id.clone(),
            granted_skills: Vec::new(),
            allowed_workspace_ids: vec![workspace.id.clone()],
            restrict_workspaces: true,
            permissions: Default::default(),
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
        let IngestOutcome::Todo(todo) = result else {
            panic!("expected assigned Todo")
        };
        assert_start(&store, &todo, true).await;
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
    async fn replay_after_failed_or_unacknowledged_delivery_preserves_one_start() {
        let (store, root) = fixture().await;
        configure_group_trigger(&store, false).await;
        let request = group_event("om-replay", "@Bot /do 修复回放");
        sqlx::query(
            "CREATE TRIGGER reject_source BEFORE INSERT ON event_queue WHEN NEW.kind='source'
                     BEGIN SELECT RAISE(ABORT, 'simulated queue failure'); END",
        )
        .execute(store.pool())
        .await
        .unwrap();
        let (tx, rx) = mpsc::unbounded_channel();
        let writer = tokio::spawn(persist_events(store.clone(), rx));
        let (persisted, mut ack) = tokio::sync::oneshot::channel();
        tx.send(PendingSourceEvent {
            event: request.clone(),
            persisted,
        })
        .unwrap();
        assert!(tokio::time::timeout(Duration::from_millis(50), &mut ack)
            .await
            .is_err());
        sqlx::query("DROP TRIGGER reject_source")
            .execute(store.pool())
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(10), ack)
            .await
            .unwrap()
            .unwrap();
        drop(tx);
        writer.await.unwrap();
        // A second poll/stream delivery must retain the first acknowledged payload.
        let mut changed = request.clone();
        changed.body = "/todo 保存".into();
        enqueue_event(&store, &changed).await.unwrap();
        let queued = automation::claim(&store, Utc::now())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(queued.kind, "source");
        assert_eq!(queued.payload, serde_json::to_value(&request).unwrap());

        sqlx::query(
            "CREATE TRIGGER reject_start BEFORE INSERT ON event_queue WHEN NEW.kind='start'
                     BEGIN SELECT RAISE(ABORT, 'simulated start insert failure'); END",
        )
        .execute(store.pool())
        .await
        .unwrap();
        assert!(ingest_into(&store, &root, request.clone()).await.is_err());
        assert_eq!(store.count("todo").await.unwrap(), 0);
        sqlx::query("DROP TRIGGER reject_start")
            .execute(store.pool())
            .await
            .unwrap();
        store.pool().close().await;

        let store = Store::open(&root.join("agenta.db")).await.unwrap();
        automation::recover(&store).await.unwrap();
        let queued = automation::claim(&store, Utc::now())
            .await
            .unwrap()
            .unwrap();
        let IngestOutcome::Todo(todo) = ingest_into(
            &store,
            &root,
            serde_json::from_value(queued.payload).unwrap(),
        )
        .await
        .unwrap() else {
            panic!("rolled-back delivery must retry");
        };
        assert_start(&store, &todo, true).await;
        store.pool().close().await;

        // Crash after commit, before acknowledging the source claim.
        let store = Store::open(&root.join("agenta.db")).await.unwrap();
        automation::recover(&store).await.unwrap();
        let queued = automation::claim(&store, Utc::now())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(queued.kind, "source");
        assert!(matches!(
            ingest_into(
                &store,
                &root,
                serde_json::from_value(queued.payload).unwrap()
            )
            .await
            .unwrap(),
            IngestOutcome::Duplicate
        ));
        assert_eq!(store.count("todo").await.unwrap(), 1);
        assert!(
            store
                .get_todo(&todo.id)
                .await
                .unwrap()
                .unwrap()
                .assignee_is_explicit
        );
        assert_start(&store, &todo, true).await;
        store.delete_todo(&todo.id).await.unwrap();
        assert!(matches!(
            ingest_into(&store, &root, request).await.unwrap(),
            IngestOutcome::Duplicate
        ));
        assert_eq!(store.count("todo").await.unwrap(), 0);
        tokio::fs::remove_dir_all(root).await.ok();
    }

    #[tokio::test]
    async fn identical_external_ids_are_independent_across_source_bindings() {
        let (store, root) = fixture().await;
        let mut repo = event(SourceKind::Github, "issue-1", vec![]);
        repo.workspace_id = Some("w1".into());
        repo.github_repo = Some("acme/first".into());
        let mut other_workspace = repo.clone();
        other_workspace.workspace_id = Some("w2".into());
        let mut other_repo = repo.clone();
        other_repo.github_repo = Some("acme/second".into());
        let bot = event(SourceKind::Lark, "om-1", vec![]);
        let mut other_bot = bot.clone();
        other_bot.bot_agent_id = Some("agent-2".into());
        let mut other_profile = bot.clone();
        other_profile.profile = Some("cli_second".into());
        for input in [
            repo,
            other_workspace,
            other_repo,
            bot,
            other_bot,
            other_profile,
        ] {
            enqueue_event(&store, &input).await.unwrap();
            enqueue_event(&store, &input).await.unwrap();
            assert!(!matches!(
                ingest_into(&store, &root, input.clone()).await.unwrap(),
                IngestOutcome::Duplicate
            ));
            assert!(matches!(
                ingest_into(&store, &root, input).await.unwrap(),
                IngestOutcome::Duplicate
            ));
        }
        let (events, targets): (i64, i64) = sqlx::query_as(
            "SELECT count(*), count(DISTINCT target) FROM event_queue WHERE kind='source'",
        )
        .fetch_one(store.pool())
        .await
        .unwrap();
        assert_eq!((events, targets), (6, 6));
        assert_eq!(store.count("todo").await.unwrap(), 1);
        assert_eq!(store.count("inbox").await.unwrap(), 5);
        tokio::fs::remove_dir_all(root).await.ok();
    }

    #[tokio::test]
    async fn legacy_rows_dedupe_only_their_original_binding() {
        let (store, root) = fixture().await;
        let mut request = event(SourceKind::Lark, "om-legacy", vec![]);
        request.body = "/do 修复".into();
        let mut original = Todo::new("旧任务");
        original.source = Some(SourceRef {
            kind: SourceKind::Lark,
            label: "飞书".into(),
            external_id: Some(request.external_id.clone()),
            detail: Some(json!({"profile": "cli_test"}).to_string()),
            url: None,
        });
        store.save_todo(&original).await.unwrap();
        assert!(matches!(
            ingest_into(&store, &root, request.clone()).await.unwrap(),
            IngestOutcome::Duplicate
        ));
        assert_start(&store, &original, false).await;
        request.bot_agent_id = Some("rebound-agent".into());
        assert!(matches!(
            ingest_into(&store, &root, request).await.unwrap(),
            IngestOutcome::Inbox(_)
        ));

        let mut issue = event(SourceKind::Github, "issue-42", vec![]);
        issue.url = Some("https://github.com/acme/agenta/issues/42".into());
        issue.workspace_id = Some("original".into());
        let inbox = InboxItem {
            id: service::new_id(),
            title: issue.title.clone(),
            body: issue.body.clone(),
            sender: None,
            source: SourceRef {
                kind: SourceKind::Github,
                label: "GitHub".into(),
                url: issue.url.clone(),
                external_id: Some(issue.external_id.clone()),
                detail: None,
            },
            workspace_id: issue.workspace_id.clone(),
            received_at: Utc::now(),
            status: InboxStatus::Archived,
            snooze_until: None,
            archived: true,
            todo_id: None,
            suggestion: None,
        };
        store.save_inbox(&inbox).await.unwrap();
        let mut fork = issue.clone();
        fork.workspace_id = Some("second-checkout".into());
        assert!(matches!(
            ingest_into(&store, &root, fork).await.unwrap(),
            IngestOutcome::Inbox(_)
        ));
        assert!(matches!(
            ingest_into(&store, &root, issue).await.unwrap(),
            IngestOutcome::Duplicate
        ));
        assert_eq!(store.count("inbox").await.unwrap(), 3);
        tokio::fs::remove_dir_all(root).await.ok();
    }

    #[tokio::test]
    async fn matching_a_rule_routes_work_without_granting_start_permission() {
        use agenta_protocol::{MatchKind, RouterRole, RouterRule};

        let (store, root) = fixture().await;
        let mut bot = store.get_agent("agent-1").await.unwrap().unwrap();
        bot.bot.as_mut().unwrap().route_to = BotRoute::Router;
        store.save_agent(&bot).await.unwrap();
        let group = service::default_group(&bot.id);
        store.save_group(&group).await.unwrap();
        store
            .save_router(&RouterRole {
                agent_id: bot.id,
                rules: vec![RouterRule {
                    id: "alerts".into(),
                    name: "告警分派".into(),
                    enabled: true,
                    priority: 1,
                    match_kind: MatchKind::Keyword,
                    match_value: "alert".into(),
                    group_id: group.id.clone(),
                }],
            })
            .await
            .unwrap();
        for (id, sender, chat_type, starts) in [
            ("owner-private", "sender", "p2p", true),
            ("owner-group", "sender", "group", false),
            ("stranger", "other", "p2p", false),
        ] {
            let mut message = event(SourceKind::Lark, id, vec![]);
            message.body = "/do ALERT".into();
            message.sender = Some(sender.into());
            message.chat_type = Some(chat_type.into());
            match ingest_into(&store, &root, message).await.unwrap() {
                IngestOutcome::Todo(todo) if starts => {
                    assert_eq!(todo.group_id.as_ref(), Some(&group.id));
                    assert_start(&store, &todo, true).await;
                }
                IngestOutcome::Inbox(item) if !starts => {
                    assert_eq!(item.suggestion.unwrap().group_id.as_ref(), Some(&group.id));
                    assert!(item.snooze_until.is_none());
                }
                _ => panic!("unexpected result for {id}"),
            }
        }
        let mut issue = event(SourceKind::Github, "issue-10", vec!["agenta".into()]);
        issue.body = "/do ALERT".into();
        let IngestOutcome::Todo(todo) = ingest_into(&store, &root, issue).await.unwrap() else {
            panic!("labeled issue should create a Todo");
        };
        assert_eq!(todo.group_id.as_ref(), Some(&group.id));
        assert!(todo.assignee_agent_id.is_none());
        assert_start(&store, &todo, false).await;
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
        assert_start(&store, &todo, false).await;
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
