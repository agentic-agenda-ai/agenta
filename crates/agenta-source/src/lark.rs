use crate::{sleep_or_stop, status, LarkBotConfig, PendingSourceEvent, SourceEvent};
use agenta_protocol::{SourceInfo, SourceKind};
use anyhow::{bail, Context, Result};
use chrono::{DateTime, TimeZone, Utc};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::{mpsc, watch};

pub async fn run_bot(
    bot: LarkBotConfig,
    cli: PathBuf,
    events: mpsc::UnboundedSender<PendingSourceEvent>,
    status_tx: mpsc::UnboundedSender<SourceInfo>,
    mut stop: watch::Receiver<bool>,
) {
    let id = format!("lark:{}", bot.agent_id);
    let name = format!("飞书 · {}", bot.agent_name);
    let mut event_count = 0u64;
    let mut last_event_at: Option<DateTime<Utc>> = None;

    loop {
        if *stop.borrow() {
            return;
        }
        status(
            &status_tx,
            &id,
            SourceKind::Lark,
            &name,
            true,
            false,
            "正在连接…",
            event_count,
            last_event_at,
        );

        let mut command = Command::new(&cli);
        command
            .args([
                "--profile",
                &bot.profile,
                "event",
                "consume",
                "im.message.receive_v1",
                "--as",
                "bot",
            ])
            // `event consume` treats stdin EOF as a graceful shutdown. Keep the
            // pipe open for the lifetime of the child; dropping `Child` closes it.
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            // If the task is aborted (unbind / daemon shutdown), do not leak a
            // long-running `event consume` child.
            .kill_on_drop(true);
        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(error) => {
                status(
                    &status_tx,
                    &id,
                    SourceKind::Lark,
                    &name,
                    true,
                    false,
                    format!("启动 lark-cli 失败：{error}"),
                    event_count,
                    last_event_at,
                );
                if sleep_or_stop(5, &mut stop).await {
                    return;
                }
                continue;
            }
        };

        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let (ready_tx, ready_rx) = tokio::sync::oneshot::channel();
        let profile = bot.profile.clone();
        let stderr_task = tokio::spawn(async move {
            let Some(stderr) = stderr else {
                return String::new();
            };
            let mut lines = BufReader::new(stderr).lines();
            let mut captured: Vec<String> = Vec::new();
            let mut ready_tx = Some(ready_tx);
            while let Ok(Some(line)) = lines.next_line().await {
                tracing::debug!(profile = %profile, "lark-cli: {line}");
                if line.contains("[event] ready") {
                    if let Some(tx) = ready_tx.take() {
                        let _ = tx.send(());
                    }
                }
                captured.push(line);
                if captured.len() > 80 {
                    captured.remove(0);
                }
            }
            stderr_detail(&captured)
        });

        let ready = tokio::select! {
            _ = stop.changed() => {
                if *stop.borrow() {
                    shutdown(&mut child).await;
                    stderr_task.abort();
                    return;
                }
                false
            }
            result = ready_rx => result.is_ok(),
            _ = tokio::time::sleep(std::time::Duration::from_secs(10)) => false,
        };

        if !ready {
            shutdown(&mut child).await;
            let detail = stderr_task
                .await
                .ok()
                .filter(|line| !line.trim().is_empty())
                .map(|line| format!("连接失败：{}", truncate(&line, 180)))
                .unwrap_or_else(|| "连接失败，5 秒后重连".to_string());
            status(
                &status_tx,
                &id,
                SourceKind::Lark,
                &name,
                true,
                false,
                detail,
                event_count,
                last_event_at,
            );
            if sleep_or_stop(5, &mut stop).await {
                return;
            }
            continue;
        }

        let detail = if bot
            .owner_open_id
            .as_deref()
            .is_some_and(|owner| !owner.trim().is_empty())
        {
            "已连接，只接收本人消息"
        } else {
            "已连接，但未配置 owner，消息会被忽略"
        };
        status(
            &status_tx,
            &id,
            SourceKind::Lark,
            &name,
            true,
            true,
            detail,
            event_count,
            last_event_at,
        );

        let Some(stdout) = stdout else {
            shutdown(&mut child).await;
            stderr_task.abort();
            if sleep_or_stop(5, &mut stop).await {
                return;
            }
            continue;
        };
        let mut lines = BufReader::new(stdout).lines();
        loop {
            tokio::select! {
                _ = stop.changed() => {
                    if *stop.borrow() {
                        shutdown(&mut child).await;
                        stderr_task.abort();
                        return;
                    }
                }
                line = lines.next_line() => {
                    match line {
                        Ok(Some(line)) => {
                            if let Some(event) = parse_event(&line, &bot) {
                                let received_at = event.received_at;
                                if !event.persist(&events).await {
                                    shutdown(&mut child).await;
                                    stderr_task.abort();
                                    return;
                                }
                                event_count += 1;
                                last_event_at = Some(received_at);
                                status(
                                    &status_tx,
                                    &id,
                                    SourceKind::Lark,
                                    &name,
                                    true,
                                    true,
                                    format!("已连接，已接收 {event_count} 条消息"),
                                    event_count,
                                    last_event_at,
                                );
                            }
                        }
                        Ok(None) => break,
                        Err(error) => {
                            tracing::warn!(profile = %bot.profile, "读取 lark-cli 输出失败：{error}");
                            break;
                        }
                    }
                }
            }
        }

        shutdown(&mut child).await;
        let detail = stderr_task
            .await
            .ok()
            .filter(|line| !line.trim().is_empty())
            .map(|line| format!("连接断开：{}", truncate(&line, 180)))
            .unwrap_or_else(|| "连接断开，5 秒后重连".to_string());
        status(
            &status_tx,
            &id,
            SourceKind::Lark,
            &name,
            true,
            false,
            detail,
            event_count,
            last_event_at,
        );
        if sleep_or_stop(5, &mut stop).await {
            return;
        }
    }
}

async fn shutdown(child: &mut tokio::process::Child) {
    // Closing stdin asks `event consume` to unsubscribe and exit cleanly.
    drop(child.stdin.take());
    if tokio::time::timeout(std::time::Duration::from_secs(3), child.wait())
        .await
        .is_err()
    {
        let _ = child.kill().await;
    }
}

fn stderr_detail(lines: &[String]) -> String {
    let start = lines
        .iter()
        .position(|line| line.trim_start().starts_with('{'))
        .unwrap_or(0);
    let text = lines[start..].join("\n");
    if let Ok(value) = serde_json::from_str::<Value>(&text) {
        if let Some(error) = value.get("error") {
            if let Some(message) = error
                .get("message")
                .and_then(Value::as_str)
                .or_else(|| error.as_str())
            {
                let mut detail = message.to_string();
                if let Some(hint) = error.get("hint").and_then(Value::as_str) {
                    detail.push('；');
                    detail.push_str(hint);
                }
                return truncate(&detail, 180);
            }
        }
    }
    lines
        .iter()
        .rev()
        .find(|line| !line.trim().is_empty())
        .map(|line| truncate(line, 180))
        .unwrap_or_default()
}

fn truncate(text: &str, limit: usize) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= limit {
        return trimmed.to_string();
    }
    trimmed.chars().take(limit).collect::<String>() + "…"
}

fn message_parts(value: &Value) -> (&Value, &Value) {
    let event = value.get("event").unwrap_or(value);
    let payload = event.get("message").unwrap_or(event);
    let sender = event.get("sender").or_else(|| payload.get("sender"));
    (payload, sender.unwrap_or(payload))
}

fn parse_event(line: &str, bot: &LarkBotConfig) -> Option<SourceEvent> {
    let value: Value = serde_json::from_str(line).ok()?;
    let (payload, sender_info) = message_parts(&value);

    let message_id = payload
        .get("message_id")
        .or_else(|| payload.get("id"))
        .and_then(Value::as_str)?
        .to_string();
    if message_id.is_empty() {
        return None;
    }
    let sender = payload
        .get("sender_id")
        .and_then(Value::as_str)
        .map(ToString::to_string)
        .or_else(|| {
            sender_info
                .get("sender_id")
                .and_then(|sender_id| {
                    sender_id
                        .get("open_id")
                        .and_then(Value::as_str)
                        .or_else(|| sender_id.as_str())
                })
                .map(ToString::to_string)
        });
    let Some(owner) = bot
        .owner_open_id
        .as_deref()
        .map(str::trim)
        .filter(|owner| !owner.is_empty())
    else {
        tracing::warn!(
            profile = %bot.profile,
            "飞书 Bot 没有配置 owner_open_id，消息已丢弃"
        );
        return None;
    };
    if sender.as_deref() != Some(owner) {
        tracing::warn!(
            profile = %bot.profile,
            sender = sender.as_deref().unwrap_or("unknown"),
            owner,
            "飞书消息发送者不是 Bot owner，已丢弃"
        );
        return None;
    }
    let content = payload
        .get("content")
        .map(value_to_text)
        .unwrap_or_default();
    let title = content
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(|line| line.chars().take(80).collect::<String>())
        .unwrap_or_else(|| "飞书消息".to_string());
    let mentions = payload
        .get("mentions")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    item.get("name")
                        .or_else(|| item.get("id"))
                        .and_then(Value::as_str)
                        .map(ToString::to_string)
                })
                .collect()
        })
        .unwrap_or_default();
    let received_at = payload
        .get("create_time")
        .and_then(|value| {
            value
                .as_i64()
                .or_else(|| value.as_str().and_then(|text| text.parse::<i64>().ok()))
        })
        .and_then(|millis| Utc.timestamp_millis_opt(millis).single())
        .unwrap_or_else(Utc::now);

    Some(SourceEvent {
        source: SourceKind::Lark,
        external_id: message_id.clone(),
        title,
        body: content,
        sender,
        url: Some(format!(
            "https://applink.feishu.cn/client/message/open?message_id={message_id}"
        )),
        chat_id: payload
            .get("chat_id")
            .and_then(Value::as_str)
            .map(ToString::to_string),
        chat_type: payload
            .get("chat_type")
            .and_then(Value::as_str)
            .map(ToString::to_string),
        mentions,
        labels: Vec::new(),
        workspace_id: None,
        github_repo: None,
        bot_agent_id: Some(bot.agent_id.clone()),
        profile: Some(bot.profile.clone()),
        received_at,
        raw: value,
    })
}

/// Recover a leading mention from the native placeholder or CLI-rendered text.
/// The rendered name locates the prefix only after the mention's ID is checked.
pub fn group_command_text<'a>(
    event: &'a SourceEvent,
    group: &agenta_protocol::LarkGroupTrigger,
    owner: &str,
) -> Option<&'a str> {
    group_text(event, group, owner, group.allow_owner_mention)
}

pub fn group_bot_text<'a>(
    event: &'a SourceEvent,
    group: &agenta_protocol::LarkGroupTrigger,
    owner: &str,
) -> Option<&'a str> {
    group_text(event, group, owner, false)
}

fn group_text<'a>(
    event: &'a SourceEvent,
    group: &agenta_protocol::LarkGroupTrigger,
    owner: &str,
    allow_owner_mention: bool,
) -> Option<&'a str> {
    let (message, sender) = message_parts(&event.raw);
    if event.chat_id.as_deref() != Some(group.chat_id.as_str())
        || event.sender.as_deref() != Some(owner)
        || owner == group.bot_open_id
        || sender["sender_type"]
            .as_str()
            .is_some_and(|kind| kind != "user")
        || message["message_type"]
            .as_str()
            .is_some_and(|kind| kind != "text")
    {
        return None;
    }

    let body = event.body.trim_start();
    let uses_key = event.raw["event"]["message"].is_object() || body.starts_with("@_");
    let mentions = message["mentions"].as_array()?;
    let mut matched = None;
    for mention in mentions {
        let key = mention["key"].as_str().filter(|key| key.starts_with("@_"));
        let name = mention["name"].as_str().filter(|name| !name.is_empty());
        let rendered = name.map(|name| format!("@{name}"));
        let prefix = if uses_key { key } else { rendered.as_deref() };
        let Some(tail) = prefix.and_then(|prefix| body.strip_prefix(prefix)) else {
            continue;
        };
        if !tail.starts_with(|ch: char| ch.is_whitespace() || matches!(ch, ':' | '：' | '/'))
            && !tail.is_empty()
        {
            continue;
        }
        let id = mention["id"]
            .as_str()
            .or_else(|| mention["id"]["open_id"].as_str());
        if matched.is_some()
            || !(id == Some(group.bot_open_id.as_str())
                || (allow_owner_mention && id == Some(owner)))
        {
            return None;
        }
        // CLI rendering erases the placeholder position. A second occurrence
        // makes it impossible to tell whether the leading spelling was literal.
        if !uses_key && rendered.as_deref().is_some_and(|name| tail.contains(name)) {
            return None;
        }
        matched = Some(
            tail.trim_start_matches(|ch: char| ch.is_whitespace() || matches!(ch, ':' | '：'))
                .trim_end(),
        );
    }
    matched
}

pub fn thread_id(event: &SourceEvent) -> Option<&str> {
    let (message, _) = message_parts(&event.raw);
    message["thread_id"]
        .as_str()
        .or_else(|| message["threadId"].as_str())
}

/// Only message envelope fields can identify a topic. Text and mention names
/// can never supply an anchor.
#[derive(Debug, Default, serde::Deserialize, serde::Serialize)]
pub struct Topic {
    pub root: Option<String>,
    pub parent: Option<String>,
    pub thread: Option<String>,
}

impl Topic {
    pub fn from_event(event: &SourceEvent) -> Self {
        let (message, _) = message_parts(&event.raw);
        let id = |keys: &[&str]| {
            keys.iter().find_map(|key| {
                message[*key].as_str().filter(|id| !id.trim().is_empty()).map(str::to_owned)
            })
        };
        Self {
            root: id(&["root_id", "rootId"]),
            parent: id(&["parent_id", "reply_to", "parentId"]),
            thread: id(&["thread_id", "threadId"]),
        }
    }

    pub fn is_reply(&self) -> bool {
        self.root.is_some() || self.parent.is_some() || self.thread.is_some()
    }
}

fn value_to_text(value: &Value) -> String {
    match value {
        Value::String(text) => {
            if let Ok(parsed) = serde_json::from_str::<Value>(text) {
                if parsed.is_object() {
                    return value_to_text(&parsed);
                }
            }
            text.clone()
        }
        Value::Object(map) => map
            .get("text")
            .or_else(|| map.get("content"))
            .map(value_to_text)
            .unwrap_or_else(|| value.to_string()),
        other => other.to_string(),
    }
}

/// Resolve the human behind a lark-cli profile. Used once when a Bot is
/// bound, so a stranger can never create Todos through the bot.
pub async fn whoami_open_id(cli: &Path, profile: &str) -> Option<String> {
    let output = tokio::time::timeout(
        std::time::Duration::from_secs(8),
        Command::new(cli)
            .args(["--profile", profile, "whoami", "--as", "user"])
            .stdin(Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .ok()?
    .ok()?;
    if !output.status.success() {
        return None;
    }
    let value: Value = serde_json::from_slice(&output.stdout).ok()?;
    if value
        .get("identity")
        .and_then(Value::as_str)
        .is_some_and(|identity| identity != "user")
    {
        return None;
    }
    value
        .get("onBehalfOf")
        .and_then(|value| value.get("openId"))
        .or_else(|| value.get("openId"))
        .and_then(Value::as_str)
        .filter(|open_id| open_id.starts_with("ou_"))
        .map(ToString::to_string)
}

pub async fn reply(
    cli: &Path,
    profile: &str,
    message_id: &str,
    text: &str,
    reply_in_thread: bool,
) -> Result<String> {
    reply_message(cli, profile, message_id, text, reply_in_thread, None).await
}

pub async fn reply_message(
    cli: &Path,
    profile: &str,
    message_id: &str,
    text: &str,
    reply_in_thread: bool,
    idempotency_key: Option<&str>,
) -> Result<String> {
    let mut command = Command::new(cli);
    command.args([
        "--profile",
        profile,
        "im",
        "+messages-reply",
        "--message-id",
        message_id,
        "--text",
        text,
        "--as",
        "bot",
    ]);
    if reply_in_thread {
        command.arg("--reply-in-thread");
    }
    if let Some(key) = idempotency_key {
        command.args(["--idempotency-key", key]);
    }
    let output = command
        .stdin(Stdio::null())
        .kill_on_drop(true)
        .output()
        .await
        .with_context(|| format!("运行 {} 回复飞书消息失败", cli.display()))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        bail!("飞书回复失败：{stderr}");
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[tokio::test]
    async fn reply_passes_the_thread_flag_only_when_requested() {
        let cli = Path::new("/bin/echo");
        let expected = "--profile bot-a im +messages-reply --message-id om_1 --text 已处理 --as bot";
        assert_eq!(
            reply(cli, "bot-a", "om_1", "已处理", false).await.unwrap(),
            expected
        );
        assert_eq!(
            reply(cli, "bot-a", "om_1", "已处理", true).await.unwrap(),
            format!("{expected} --reply-in-thread")
        );
    }

    fn bot() -> LarkBotConfig {
        LarkBotConfig {
            agent_id: "agent-1".to_string(),
            agent_name: "小助手".to_string(),
            profile: "cli_test".to_string(),
            owner_open_id: Some("ou_1".to_string()),
        }
    }

    #[test]
    fn parses_flat_event() {
        let line = r#"{"type":"im.message.receive_v1","message_id":"om_1","chat_id":"oc_1","chat_type":"p2p","sender_id":"ou_1","content":"帮我看下这个 PR\n第二行","create_time":"1760000000000","mentions":[{"name":"严志博"}]}"#;
        let event = parse_event(line, &bot()).unwrap();
        assert_eq!(event.external_id, "om_1");
        assert_eq!(event.title, "帮我看下这个 PR");
        assert_eq!(event.chat_id.as_deref(), Some("oc_1"));
        assert_eq!(event.mentions, vec!["严志博"]);
        assert_eq!(event.bot_agent_id.as_deref(), Some("agent-1"));
    }

    #[test]
    fn summarizes_stderr_error_envelope() {
        let lines = vec![
            "[event] local bus not found".to_string(),
            r#"{"ok":false,"error": {"#.to_string(),
            r#"  "type": "permission","subtype": "denied","#.to_string(),
            r#"  "message": "cannot create event bus","hint": "check permissions"}}"#.to_string(),
        ];
        assert_eq!(
            stderr_detail(&lines),
            "cannot create event bus；check permissions"
        );
    }

    #[test]
    fn parses_wrapped_event() {
        let line =
            r#"{"event":{"message_id":"om_2","content":{"text":"hello"},"sender_id":"ou_1"}}"#;
        let event = parse_event(line, &bot()).unwrap();
        assert_eq!(event.external_id, "om_2");
        assert_eq!(event.body, "hello");
    }

    #[tokio::test]
    async fn adapter_only_accepts_a_durable_acknowledgement() {
        let (sink, mut requests) = mpsc::unbounded_channel();
        for committed in [false, true] {
            let event =
                parse_event(r#"{"message_id":"om_ack","sender_id":"ou_1"}"#, &bot()).unwrap();
            let sink = sink.clone();
            let pending = tokio::spawn(async move { event.persist(&sink).await });
            let request = requests.recv().await.unwrap();
            assert!(!pending.is_finished());
            if committed {
                request.persisted.send(()).unwrap();
            } else {
                drop(request);
            }
            assert_eq!(pending.await.unwrap(), committed);
        }
    }

    #[test]
    fn parses_native_feishu_sender_shape() {
        let line = r#"{"event":{"message":{"message_id":"om_native","content":"{\"text\":\"hello\"}","sender":{"sender_id":{"open_id":"ou_1","union_id":"on_1"},"sender_type":"user"},"chat_id":"oc_1","chat_type":"p2p"}}}"#;
        let event = parse_event(line, &bot()).unwrap();
        assert_eq!(event.external_id, "om_native");
        assert_eq!(event.body, "hello");
        assert_eq!(event.sender.as_deref(), Some("ou_1"));
    }

    #[test]
    fn group_mentions_use_structured_ids_and_preserve_topic_context() {
        let group = agenta_protocol::LarkGroupTrigger {
            chat_id: "oc_1".into(),
            bot_open_id: "ou_bot".into(),
            allow_owner_mention: false,
            auto_reply_result: false,
            project: None,
        };
        let compact = r#"{"message_id":"om_reply","chat_type":"group","chat_id":"oc_1","thread_id":"omt_topic","root_id":"om_root","reply_to":"om_parent","sender_type":"user","sender_id":"ou_1","message_type":"text","content":" @Test Bot /do 检查\n保留正文 @同事","mentions":[{"key":"@_user_1","id":"ou_bot","name":"Test Bot"},{"key":"@_user_2","id":"ou_other","name":"同事"}]}"#;
        let native = r#"{"schema":"2.0","event":{"sender":{"sender_type":"user","sender_id":{"open_id":"ou_1"}},"message":{"message_id":"om_reply","chat_type":"group","chat_id":"oc_1","thread_id":"omt_topic","root_id":"om_root","parent_id":"om_parent","message_type":"text","content":"{\"text\":\"@_user_1 /todo 检查 @_user_2\"}","mentions":[{"key":"@_user_1","id":{"open_id":"ou_bot","user_id":"unrelated"},"name":"Test Bot"},{"key":"@_user_2","id":{"open_id":"ou_other"},"name":"同事"}]}}}"#;
        for (line, expected) in [
            (compact, "/do 检查\n保留正文 @同事"),
            (native, "/todo 检查 @_user_2"),
        ] {
            let event = parse_event(line, &bot()).unwrap();
            assert_eq!(group_command_text(&event, &group, "ou_1"), Some(expected));
            assert_eq!(thread_id(&event), Some("omt_topic"));
            assert_eq!(event.external_id, "om_reply");
        }

        for forged in [
            compact.replace("\"id\":\"ou_bot\"", "\"id\":\"ou_other\""),
            compact.replace("\"id\":\"ou_bot\"", "\"id\":{\"user_id\":\"ou_bot\"}"),
            compact.replace(" @Test Bot /do", " /do mention later @Test Bot"),
            compact.replace(" @Test Bot /do", " @Test Bot /do text @Test Bot"),
            compact.replace("\"name\":\"同事\"", "\"name\":\"Test Bot\""),
            native.replace("@_user_1 /todo", "@_user_2 /todo"),
        ] {
            let event = parse_event(&forged, &bot()).unwrap();
            assert_eq!(group_command_text(&event, &group, "ou_1"), None, "{forged}");
        }
    }

    #[test]
    fn rejects_messages_from_other_senders() {
        let line = r#"{"message_id":"om_3","content":"hi","sender_id":"ou_stranger"}"#;
        assert!(parse_event(line, &bot()).is_none());
    }

    #[test]
    fn rejects_when_owner_is_not_configured() {
        let mut bot = bot();
        bot.owner_open_id = None;
        let line = r#"{"message_id":"om_4","content":"hi","sender_id":"ou_1"}"#;
        assert!(parse_event(line, &bot).is_none());
    }
}
