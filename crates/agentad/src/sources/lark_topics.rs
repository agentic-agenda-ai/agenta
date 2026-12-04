use crate::{conversation_queue, rpc, state::AppState};
use agenta_core::{automation::background, outbox, Store};
use agenta_protocol::{
    Agent, BackgroundRunStatus, DeliveryDestination, InputCommandAction, LarkProjectTarget,
    ServerEvent, Session, SessionStatus, Todo, TodoStatus,
};
use agenta_runtime::RuntimeManager;
use agenta_source::{lark::Topic, SourceEvent};
use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::SqliteConnection;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Binding {
    agent_id: String,
    profile: String,
    owner: String,
    chat_id: String,
    bot_open_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) project: Option<LarkProjectTarget>,
}

impl Binding {
    pub(super) fn from_agent(agent: &Agent) -> Option<Self> {
        let bot = agent.bot.as_ref()?;
        let trigger = bot.group_trigger.as_ref()?;
        let owner = bot.owner_open_id.as_deref()?.trim();
        (!owner.is_empty()).then(|| Self {
            agent_id: agent.id.clone(),
            profile: bot.lark_profile.trim().into(),
            owner: owner.into(),
            chat_id: trigger.chat_id.clone(),
            bot_open_id: trigger.bot_open_id.clone(),
            project: trigger.project.clone(),
        })
    }

    pub(crate) async fn permits_start(store: &Store, todo: &Todo, payload: &Value) -> Result<bool> {
        let binding: Self = serde_json::from_value(payload["larkProjectBinding"].clone())?;
        let Some(target) = binding
            .project
            .as_ref()
            .filter(|target| target.space_id.is_none())
        else {
            return Ok(false);
        };
        let mut conn = store.pool().acquire().await?;
        let agent: Option<String> =
            sqlx::query_scalar("SELECT data FROM entities WHERE kind='agent' AND id=?")
                .bind(&binding.agent_id)
                .fetch_optional(&mut *conn)
                .await?;
        let Some(agent) = agent else { return Ok(false) };
        let agent: Agent = serde_json::from_str(&agent)?;
        if Self::from_agent(&agent).as_ref() != Some(&binding)
            || (payload["ownerMention"] == true && !allows_owner_mention(&agent))
        {
            return Ok(false);
        }
        let Some(bot) = &agent.bot else {
            return Ok(false);
        };
        let destination = agenta_core::source_projects::resolve_personal(
            &mut conn,
            target,
            &agent.id,
            bot.route_to,
            bot.group_id.as_deref(),
            true,
        )
        .await?;
        Ok(destination.is_some_and(|destination| {
            todo.assignee_agent_id == destination.agent_id
                && todo.group_id == destination.group_id
                && todo
                    .workspace_ids
                    .iter()
                    .eq(destination.workspace_id.iter())
                && todo.temporary_workspace == destination.workspace_id.is_none()
        }) && todo.project_id.as_deref() == Some(target.project_id.as_str()))
    }

    fn topic_prefix(&self) -> Result<String> {
        Ok(format!("lark-topic:{}:", serde_json::to_string(self)?))
    }
}

pub(super) struct Message<'a> {
    pub binding: Binding,
    pub id: &'a str,
    pub topic: Topic,
    pub bot_mention: bool,
}

#[derive(Serialize, Deserialize)]
struct Anchor {
    message_id: String,
    root: Option<String>,
    thread: Option<String>,
    parent: Option<String>,
    #[serde(default)]
    start: bool,
}

impl Anchor {
    fn matches(&self, topic: &Topic) -> bool {
        if let Some(root) = &topic.root {
            if let Some(original) = &self.root {
                return root == original;
            }
            if root == &self.message_id || Some(root) == self.parent.as_ref() {
                return true;
            }
        }
        // Older compact envelopes can omit root_id. A thread ID is stronger
        // evidence than a parent, which may be a reply inside the topic.
        if let (Some(thread), Some(original)) = (&topic.thread, &self.thread) {
            return thread == original;
        }
        topic.root.is_none()
            && topic.parent.as_ref().is_some_and(|parent| {
                parent == &self.message_id
                    || Some(parent) == self.root.as_ref()
                    || Some(parent) == self.parent.as_ref()
            })
    }
}

impl Message<'_> {
    pub(super) fn in_scope(&self) -> bool {
        self.binding
            .project
            .as_ref()
            .and_then(|project| project.topic_id.as_deref())
            .is_none_or(|id| {
                if id.starts_with("omt_") {
                    self.topic.thread.as_deref() == Some(id)
                } else {
                    self.topic.root.as_deref() == Some(id)
                        || (!self.topic.is_reply() && self.id == id)
                }
            })
    }

    pub(super) async fn current_agent(&self, conn: &mut SqliteConnection) -> Result<Option<Agent>> {
        let agent: Option<String> =
            sqlx::query_scalar("SELECT data FROM entities WHERE kind='agent' AND id=?")
                .bind(&self.binding.agent_id)
                .fetch_optional(conn)
                .await?;
        let Some(agent) = agent else { return Ok(None) };
        let agent: Agent = serde_json::from_str(&agent)?;
        Ok((Binding::from_agent(&agent).as_ref() == Some(&self.binding)
            && (self.bot_mention || allows_owner_mention(&agent)))
        .then_some(agent))
    }

    pub(super) async fn bind_todo(
        &self,
        conn: &mut SqliteConnection,
        todo_id: &str,
        start: bool,
    ) -> Result<()> {
        let root = self
            .topic
            .root
            .clone()
            .or_else(|| (!self.topic.is_reply()).then(|| self.id.to_owned()));
        let anchor = Anchor {
            message_id: self.id.into(),
            root,
            thread: self.topic.thread.clone(),
            parent: self.topic.parent.clone(),
            start,
        };
        sqlx::query("INSERT INTO kv (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)")
            .bind(format!("{}{todo_id}", self.binding.topic_prefix()?))
            .bind(serde_json::to_string(&anchor)?)
            .execute(conn)
            .await?;
        Ok(())
    }

    pub(super) async fn reply(
        &self,
        conn: &mut SqliteConnection,
        key: &str,
        text: &str,
    ) -> Result<()> {
        outbox::enqueue_on(
            conn,
            outbox::NewDelivery {
                destination: DeliveryDestination::Lark,
                target: self.id.into(),
                kind: "lark_topic_reply".into(),
                payload: json!({
                    "binding": self.binding,
                    "ownerMention": !self.bot_mention,
                    "messageId": self.id,
                    "text": text,
                    "replyInThread": true,
                }),
                idempotency_key: format!("lark-topic-reply:{key}"),
                next_at: None,
            },
        )
        .await?;
        Ok(())
    }

    async fn candidates(&self, conn: &mut SqliteConnection) -> Result<(bool, Vec<String>)> {
        let prefix = self.binding.topic_prefix()?;
        let rows: Vec<(String, String)> =
            sqlx::query_as("SELECT key, value FROM kv WHERE substr(key, 1, length(?)) = ?")
                .bind(&prefix)
                .bind(&prefix)
                .fetch_all(&mut *conn)
                .await?;
        let anchors = rows
            .into_iter()
            .map(|(key, data)| Ok((key, serde_json::from_str::<Anchor>(&data)?)))
            .collect::<Result<Vec<_>>>()?;
        // A later message in an existing topic can supply the thread ID that
        // was missing from the original top-level /do.
        let linked_roots: Vec<_> = anchors
            .iter()
            .filter(|(_, anchor)| anchor.matches(&self.topic))
            .filter_map(|(_, anchor)| anchor.root.as_deref())
            .collect();
        let mut starts = Vec::new();
        let mut records = Vec::new();
        for (key, anchor) in &anchors {
            let linked = self.topic.root.is_none()
                && anchor
                    .root
                    .as_deref()
                    .is_some_and(|root| linked_roots.contains(&root));
            if anchor.matches(&self.topic) || linked {
                let ids = if anchor.start {
                    &mut starts
                } else {
                    &mut records
                };
                ids.push(key[prefix.len()..].to_owned());
            }
        }
        Ok(if starts.is_empty() {
            (false, records)
        } else {
            (true, starts)
        })
    }

    async fn has_legacy_topic(&self, store: &Store, target: &str) -> Result<bool> {
        // SourceRef predates authenticated topic bindings. Recognize an old
        // topic to avoid starting over, but never use it to choose a session.
        Ok(store.list_todos().await?.iter().any(|todo| {
            let Some(source) = &todo.source else {
                return false;
            };
            let Ok(detail) = serde_json::from_str::<Value>(source.detail.as_deref().unwrap_or(""))
            else {
                return false;
            };
            detail["binding"].as_str() == Some(target)
                && detail["chatId"].as_str() == Some(&self.binding.chat_id)
                && detail["chatType"].as_str() == Some("group")
                && (self
                    .topic
                    .thread
                    .as_deref()
                    .is_some_and(|thread| detail["threadId"].as_str() == Some(thread))
                    || self
                        .topic
                        .root
                        .as_ref()
                        .or(self.topic.parent.as_ref())
                        .is_some_and(|id| source.external_id.as_ref() == Some(id)))
        }))
    }

    pub(super) async fn handle(
        &self,
        conn: &mut SqliteConnection,
        store: &Store,
        runtime: Option<&RuntimeManager>,
        event: &SourceEvent,
        key: &str,
        target: &str,
        invocation: Option<(InputCommandAction, &str, bool)>,
    ) -> Result<Option<Effect>> {
        let mut words = event.body.split_whitespace();
        let control = words
            .next()
            .filter(|word| matches!(*word, "/status" | "/stop"));
        let followup =
            self.topic.is_reply() && !event.body.is_empty() && !event.body.starts_with('/');
        let start = invocation.is_some_and(|(action, body, disabled)| {
            action == InputCommandAction::Start && !body.is_empty() && !disabled
        });
        if control.is_none() && !followup && !(start && self.topic.is_reply()) {
            return Ok(None);
        }

        let mut effect = Effect::Reply;
        let text = if !self.bot_mention && (control.is_some() || followup) {
            "请用飞书的 @ 功能直接提及此 Bot，再在原话题发送。".into()
        } else if let Some(command) = control.filter(|_| words.next().is_some()) {
            format!("请在原话题发送 {command}，无需附加参数。")
        } else {
            let (has_start, candidates) = self.candidates(conn).await?;
            // Recorded Todos don't occupy the start slot of a project topic.
            // An explicit /do can create the first execution in that topic.
            if start && !has_start && self.binding.project.is_some() && !candidates.is_empty() {
                return Ok(None);
            }
            match candidates.as_slice() {
                [] if start && !self.has_legacy_topic(store, target).await? => return Ok(None),
                [] => "此话题没有可安全定位的 Todo。旧 Todo 可在 Agenta → 全部 Todo 查找；如需新开工，请在新话题发 /do。".into(),
                [id] if self.binding.project.as_ref().is_some_and(|project| project.space_id.is_some()) => {
                    let project = self.binding.project.as_ref().expect("shared project binding");
                    if let Some(status) = agenta_core::source_projects::shared_topic_status(conn, project, id).await? {
                        if control == Some("/status") {
                            status
                        } else {
                            format!("{status}\n请在原协作 Todo 查看或操作；新任务请在群主流单独发送 @Bot /do。")
                        }
                    } else {
                        "原协作 Todo 或项目已不可用。请在 Agenta 检查绑定。".into()
                    }
                }
                [id] => match store.get_todo(id).await? {
                    None => "此话题关联的 Todo 已删除。如需新开工，请在新话题发 /do。".into(),
                    Some(todo) if start => format!(
                        "此话题已有 Todo「{}」。这条 /do 未开工。继续原任务可在本话题 @Bot 追问；新任务请在群主流单独发送 @Bot /do 任务内容。\nTodo ID {}", todo.title, todo.id
                    ),
                    Some(todo) => {
                        let sessions = store.sessions_for_todo(id).await?;
                        let sessions: Vec<_> = sessions.into_iter()
                            .filter(|session| session.status != SessionStatus::Archived)
                            .collect();
                        if control == Some("/status") {
                            status(conn, store, &todo, &sessions).await?
                        } else if !todo.status.is_open() {
                            format!("Todo「{}」已结束。请在 Agenta → 全部 Todo 查看。", todo.title)
                        } else if let [session] = sessions.as_slice() {
                            if control == Some("/stop") {
                                let anchor = match runtime.filter(|_| conversation_queue::busy(session)) {
                                    Some(runtime) => runtime.interruptible_turn(&session.id).await,
                                    None => None,
                                };
                                if let Some(anchor) = anchor {
                                    conversation_queue::pause_on(conn, &session.id).await?;
                                    effect = Effect::Interrupt { id: session.id.clone(), anchor };
                                    "已登记当前回合的停止请求，待发消息队列已暂停。请用 /status 确认会话状态。".into()
                                } else {
                                    "此话题当前没有可确认的活跃回合。请用 /status 查看会话状态。".into()
                                }
                            } else {
                                match conversation_queue::enqueue_lark_on(conn, session, key, &event.body).await? {
                                    Some(queue) => {
                                        effect = Effect::Followup(session.clone(), key.into());
                                        if queue.paused && conversation_queue::busy(session) {
                                            "已加入原会话的暂停队列。可在 Agenta 恢复队列。".into()
                                        } else {
                                            "已交给原会话的消息队列。可用 /status 查看进度。".into()
                                        }
                                    }
                                    None => "原会话的消息队列已满。请在 Agenta 检查队列。".into(),
                                }
                            }
                        } else if sessions.is_empty() {
                            format!("Todo「{}」暂无会话。请在 Agenta → 全部 Todo 打开。\nTodo ID {}", todo.title, todo.id)
                        } else {
                            "此 Todo 有多个会话。请在 Agenta 选择要操作的会话。".into()
                        }
                    }
                },
                _ if has_start => "此话题有多个开工 Todo。请在 Agenta → 全部 Todo 选择。新任务请在群主流单独发送 @Bot /do 任务内容。".into(),
                _ => "此话题有多条记录，暂无从飞书开工的 Todo。请在 Agenta → 全部 Todo 查看，或在群主流单独发送 @Bot /do 任务内容。".into(),
            }
        };
        self.reply(conn, key, &text).await?;
        Ok(Some(effect))
    }
}

pub(super) enum Effect {
    Reply,
    Interrupt { id: String, anchor: String },
    Followup(Session, String),
}

impl Effect {
    pub(super) async fn apply(self, state: &AppState) {
        let result = match self {
            Self::Reply => return,
            Self::Interrupt { id, anchor } => {
                state.broadcast(ServerEvent::ConversationQueueChanged {
                    session_id: id.clone(),
                });
                rpc::interrupt_session_locked(state, &id, Some(anchor)).await
            }
            Self::Followup(session, id) => {
                conversation_queue::dispatch_lark(state, &session, &id).await
            }
        };
        if let Err(error) = result {
            tracing::warn!(message = %error.message, "飞书话题操作未交付到会话");
        }
    }
}

pub(super) fn todo_status(status: TodoStatus) -> &'static str {
    match status {
        TodoStatus::Unscheduled => "未安排",
        TodoStatus::Ready => "待开始",
        TodoStatus::InProgress => "进行中",
        TodoStatus::NeedsMe => "需要我",
        TodoStatus::Blocked => "受阻",
        TodoStatus::Done => "已完成",
        TodoStatus::Archived => "已归档",
    }
}

async fn status(
    conn: &mut SqliteConnection,
    store: &Store,
    todo: &Todo,
    sessions: &[Session],
) -> Result<String> {
    let background = background::inspect(store, &todo.id).await?;
    let queued = background
        .runs
        .iter()
        .filter(|run| matches!(run.status, BackgroundRunStatus::Queued))
        .count();
    let mut text = format!("Todo「{}」· {}", todo.title, todo_status(todo.status));
    if todo.progress > 0 {
        text.push_str(&format!(" · {}%", todo.progress));
    }
    if queued > 0 || background.paused {
        let paused = if background.paused {
            "（暂停）"
        } else {
            ""
        };
        text.push_str(&format!("\n后台队列 {queued} 条{paused}"));
    }
    match sessions {
        [] => text.push_str("\n暂无会话"),
        [session] => {
            let label = match session.status {
                SessionStatus::Starting => "启动中",
                SessionStatus::Running => "运行中",
                SessionStatus::WaitingApproval => "等待运行时批准",
                SessionStatus::WaitingInput => "等待输入",
                SessionStatus::Completed => "已结束",
                SessionStatus::Failed => "失败",
                SessionStatus::Interrupted => "已中断",
                SessionStatus::Archived => "已归档",
            };
            let queue = conversation_queue::summary_on(conn, &session.id).await?;
            let paused = if queue.paused { "（暂停）" } else { "" };
            text.push_str(&format!(
                "\n会话 {label} · 消息队列 {} 条{paused}",
                queue.messages.len()
            ));
            if queue.error.is_some() {
                text.push_str(" · 请在 Agenta 检查发送错误");
            }
        }
        _ => text.push_str(&format!("\n有 {} 个会话，请在 Agenta 查看", sessions.len())),
    }
    text.push_str(&format!("\nAgenta → 全部 Todo，搜索 ID {}", todo.id));
    Ok(text)
}

pub(crate) async fn reply_target(store: &Store, payload: &Value) -> Result<(String, String)> {
    let binding: Binding = serde_json::from_value(payload["binding"].clone())?;
    let agent = store
        .get_agent(&binding.agent_id)
        .await?
        .context("飞书 Bot 已删除")?;
    anyhow::ensure!(
        Binding::from_agent(&agent).as_ref() == Some(&binding),
        "飞书 Bot 绑定已变更"
    );
    if payload["ownerMention"].as_bool() == Some(true) {
        anyhow::ensure!(allows_owner_mention(&agent), "已关闭接受提及 owner 的消息");
    }
    let message_id = payload["messageId"]
        .as_str()
        .filter(|id| !id.is_empty())
        .context("飞书回执缺少原消息 ID")?;
    Ok((binding.profile, message_id.into()))
}

fn allows_owner_mention(agent: &Agent) -> bool {
    agent
        .bot
        .as_ref()
        .and_then(|bot| bot.group_trigger.as_ref())
        .is_some_and(|group| group.allow_owner_mention)
}
