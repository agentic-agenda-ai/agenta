use crate::{sleep_or_stop, status, LarkBotConfig, SourceEvent};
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
    events: mpsc::UnboundedSender<SourceEvent>,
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
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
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
        let stderr_status = status_tx.clone();
        let stderr_id = id.clone();
        let stderr_name = name.clone();
        let stderr_task = tokio::spawn(async move {
            let Some(stderr) = stderr else { return };
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                tracing::debug!(profile = %stderr_id, "lark-cli: {line}");
                if line.contains("ready") {
                    status(
                        &stderr_status,
                        &stderr_id,
                        SourceKind::Lark,
                        &stderr_name,
                        true,
                        true,
                        "已连接，等待消息",
                        0,
                        None,
                    );
                }
            }
        });

        let Some(stdout) = stdout else {
            let _ = child.kill().await;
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
                        let _ = child.kill().await;
                        stderr_task.abort();
                        status(
                            &status_tx,
                            &id,
                            SourceKind::Lark,
                            &name,
                            true,
                            false,
                            "已停止",
                            event_count,
                            last_event_at,
                        );
                        return;
                    }
                }
                line = lines.next_line() => {
                    match line {
                        Ok(Some(line)) => {
                            if let Some(event) = parse_event(&line, &bot) {
                                event_count += 1;
                                last_event_at = Some(event.received_at);
                                let _ = events.send(event);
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

        let _ = child.kill().await;
        stderr_task.abort();
        status(
            &status_tx,
            &id,
            SourceKind::Lark,
            &name,
            true,
            false,
            "连接断开，5 秒后重连",
            event_count,
            last_event_at,
        );
        if sleep_or_stop(5, &mut stop).await {
            return;
        }
    }
}

fn parse_event(line: &str, bot: &LarkBotConfig) -> Option<SourceEvent> {
    let value: Value = serde_json::from_str(line).ok()?;
    let payload = value.get("event").unwrap_or(&value);
    let payload = payload.get("message").unwrap_or(payload);

    let message_id = payload
        .get("message_id")
        .or_else(|| payload.get("id"))
        .and_then(Value::as_str)?
        .to_string();
    if message_id.is_empty() {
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
        .and_then(Value::as_str)
        .and_then(|value| value.parse::<i64>().ok())
        .and_then(|millis| Utc.timestamp_millis_opt(millis).single())
        .unwrap_or_else(Utc::now);

    Some(SourceEvent {
        source: SourceKind::Lark,
        external_id: message_id.clone(),
        title,
        body: content,
        sender: payload
            .get("sender_id")
            .and_then(Value::as_str)
            .map(ToString::to_string),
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
        bot_agent_id: Some(bot.agent_id.clone()),
        profile: Some(bot.profile.clone()),
        received_at,
        raw: value,
    })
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

pub async fn reply(cli: &Path, profile: &str, message_id: &str, text: &str) -> Result<String> {
    let output = Command::new(cli)
        .args([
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
        ])
        .stdin(Stdio::null())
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

    fn bot() -> LarkBotConfig {
        LarkBotConfig {
            agent_id: "agent-1".to_string(),
            agent_name: "小助手".to_string(),
            profile: "cli_test".to_string(),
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
    fn parses_wrapped_event() {
        let line =
            r#"{"event":{"message_id":"om_2","content":{"text":"hello"},"sender_id":"ou_2"}}"#;
        let event = parse_event(line, &bot()).unwrap();
        assert_eq!(event.external_id, "om_2");
        assert_eq!(event.body, "hello");
    }
}
