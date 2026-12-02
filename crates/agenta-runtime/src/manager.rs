use agenta_protocol::{
    Agent, CodexTurnOptions, SessionEvent, SessionEventKind, SessionStatus, Todo, Workspace,
};
use anyhow::{anyhow, Result};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::io::AsyncReadExt;
use tokio::sync::{mpsc, oneshot, RwLock};
use tokio::task::JoinHandle;

use crate::{acp, codex, fake};

/// Everything a runtime needs to start one session.
#[derive(Debug, Clone)]
pub struct RuntimeContext {
    pub session_id: String,
    pub agent: Agent,
    pub todo: Option<Todo>,
    pub workspace: Option<Workspace>,
    pub cwd: String,
    pub codex_source_home: PathBuf,
    pub agenta_home: PathBuf,
    /// Provider-native conversation id to resume, when one was persisted.
    pub resume_session_id: Option<String>,
    /// Only a brand-new Agenta session gets the Todo prompt. Restarts and
    /// resumed sessions must never replay it.
    pub send_initial_prompt: bool,
    /// Explicit first user message. Takes precedence over the generated Todo
    /// prompt when `send_initial_prompt` is true.
    pub initial_prompt: Option<String>,
    pub initial_attachments: Vec<RuntimeAttachment>,
    /// An explicit ACP model override must be accepted before the first prompt.
    pub require_acp_model: bool,
    pub codex_options: Option<CodexTurnOptions>,
}

#[derive(Debug, Clone)]
pub struct RuntimeAttachment {
    pub path: PathBuf,
    pub name: String,
    pub mime_type: String,
}

#[derive(Debug)]
pub enum RuntimeCommand {
    Send {
        text: String,
        attachments: Vec<RuntimeAttachment>,
        codex_options: Option<CodexTurnOptions>,
    },
    Steer {
        expected_turn_id: String,
        text: String,
        attachments: Vec<RuntimeAttachment>,
        reply: oneshot::Sender<Result<serde_json::Value>>,
    },
    ConfigureAcpModel {
        model_id: String,
        reply: oneshot::Sender<Result<()>>,
    },
    Interrupt,
    Approve {
        approval_id: String,
        decision: String,
    },
    Stop,
}

struct SessionHandle {
    tx: mpsc::Sender<RuntimeCommand>,
    join: JoinHandle<()>,
}

/// Owns live runtime processes. Sessions are keyed by Agenta session id.
#[derive(Clone)]
pub struct RuntimeManager {
    sessions: Arc<RwLock<HashMap<String, SessionHandle>>>,
    event_tx: mpsc::UnboundedSender<SessionEvent>,
    codex_home_root: PathBuf,
}

impl RuntimeManager {
    pub fn new(event_tx: mpsc::UnboundedSender<SessionEvent>, codex_home_root: PathBuf) -> Self {
        Self {
            sessions: Arc::new(RwLock::new(HashMap::new())),
            event_tx,
            codex_home_root,
        }
    }

    pub fn codex_home_root(&self) -> &PathBuf {
        &self.codex_home_root
    }

    pub async fn start(&self, ctx: RuntimeContext) -> Result<()> {
        let mut sessions = self.sessions.write().await;
        sessions.retain(|_, handle| !handle.join.is_finished());
        if sessions.contains_key(&ctx.session_id) {
            return Err(anyhow!("会话已在运行：{}", ctx.session_id));
        }

        let (cmd_tx, cmd_rx) = mpsc::channel(32);
        let event_tx = self.event_tx.clone();
        let session_id = ctx.session_id.clone();
        let join = tokio::spawn(async move {
            // Every runtime uses the same transcript for the user's first message.
            let prompt = ctx.initial_prompt.as_deref().unwrap_or_default();
            if ctx.send_initial_prompt
                && (!prompt.trim().is_empty() || !ctx.initial_attachments.is_empty())
            {
                let _ = event_tx.send(user_message_event(
                    &ctx.session_id,
                    prompt,
                    &ctx.initial_attachments,
                ));
            }
            let result = match ctx.agent.runtime {
                agenta_protocol::RuntimeKind::Fake => {
                    fake::run(ctx.clone(), cmd_rx, event_tx.clone()).await
                }
                agenta_protocol::RuntimeKind::Codex => {
                    codex::run(ctx.clone(), cmd_rx, event_tx.clone()).await
                }
                agenta_protocol::RuntimeKind::Dsh => {
                    acp::run_dsh(ctx.clone(), cmd_rx, event_tx.clone()).await
                }
                agenta_protocol::RuntimeKind::Antigravity => {
                    acp::run_antigravity(ctx.clone(), cmd_rx, event_tx.clone()).await
                }
            };
            if let Err(error) = result {
                let mut event = SessionEvent::new(&ctx.session_id, 0, SessionEventKind::Error);
                event.text = Some(format!("运行时出错：{error:#}"));
                let _ = event_tx.send(event);
                let mut status = SessionEvent::new(&ctx.session_id, 0, SessionEventKind::Status);
                status.status = Some("failed".to_string());
                let _ = event_tx.send(status);
            }
        });

        sessions.insert(session_id, SessionHandle { tx: cmd_tx, join });
        Ok(())
    }

    pub async fn send(
        &self,
        session_id: &str,
        text: String,
        attachments: Vec<RuntimeAttachment>,
        codex_options: Option<CodexTurnOptions>,
    ) -> Result<()> {
        self.command(
            session_id,
            RuntimeCommand::Send {
                text,
                attachments,
                codex_options,
            },
        )
        .await
    }

    pub async fn interrupt(&self, session_id: &str) -> Result<()> {
        self.command(session_id, RuntimeCommand::Interrupt).await
    }

    pub async fn steer(
        &self,
        session_id: &str,
        expected_turn_id: String,
        text: String,
        attachments: Vec<RuntimeAttachment>,
    ) -> Result<serde_json::Value> {
        let (reply, acknowledgement) = oneshot::channel();
        self.command(
            session_id,
            RuntimeCommand::Steer {
                expected_turn_id,
                text,
                attachments,
                reply,
            },
        )
        .await?;
        acknowledgement
            .await
            .map_err(|_| anyhow!("会话已结束，未收到 Codex 追加消息的确认"))?
    }

    pub async fn approve(
        &self,
        session_id: &str,
        approval_id: String,
        decision: String,
    ) -> Result<()> {
        self.command(
            session_id,
            RuntimeCommand::Approve {
                approval_id,
                decision,
            },
        )
        .await
    }

    pub async fn configure_acp_model(&self, session_id: &str, model_id: String) -> Result<()> {
        let (reply, acknowledgement) = oneshot::channel();
        self.command(
            session_id,
            RuntimeCommand::ConfigureAcpModel { model_id, reply },
        )
        .await?;
        acknowledgement
            .await
            .map_err(|_| anyhow!("会话已结束，未收到 ACP 模型变更的确认"))?
    }

    pub async fn stop(&self, session_id: &str) -> Result<()> {
        let handle = self.sessions.write().await.remove(session_id);
        if let Some(handle) = handle {
            let _ = handle.tx.send(RuntimeCommand::Stop).await;
            handle.join.abort();
        }
        Ok(())
    }

    pub async fn is_running(&self, session_id: &str) -> bool {
        let sessions = self.sessions.read().await;
        sessions
            .get(session_id)
            .map(|handle| !handle.join.is_finished())
            .unwrap_or(false)
    }

    pub async fn stop_all(&self) {
        let handles: Vec<_> = self
            .sessions
            .write()
            .await
            .drain()
            .map(|(_, h)| h)
            .collect();
        for handle in handles {
            let _ = handle.tx.send(RuntimeCommand::Stop).await;
            handle.join.abort();
        }
    }

    async fn command(&self, session_id: &str, command: RuntimeCommand) -> Result<()> {
        let sender = {
            let sessions = self.sessions.read().await;
            sessions
                .get(session_id)
                .map(|handle| handle.tx.clone())
                .ok_or_else(|| anyhow!("会话没有在运行：{session_id}"))?
        };
        sender
            .send(command)
            .await
            .map_err(|_| anyhow!("会话已结束：{session_id}"))
    }
}

/// Build the first message for a brand-new Todo session.
///
/// Keep this in one place: Codex and ACP both need the same context, and a
/// GitHub issue's body lives in `todo.description`. Dropping it here makes
/// issue-driven work lose the actual request.
pub fn todo_prompt(todo: &Todo, cwd: &str) -> String {
    let mut prompt = format!("这是 Agenta 里的 Todo「{}」。\n", todo.title);
    if !todo.description.trim().is_empty() {
        prompt.push_str("\n背景与要求：\n");
        prompt.push_str(todo.description.trim());
        prompt.push('\n');
    }
    prompt.push_str(&format!(
        "\n完成标准：{}\n工作目录：{}\n",
        if todo.done_when.trim().is_empty() {
            "（未填写，请先向我确认）"
        } else {
            todo.done_when.trim()
        },
        cwd
    ));
    if let Some(source) = &todo.source {
        if let Some(url) = source.url.as_deref().filter(|url| !url.trim().is_empty()) {
            prompt.push_str(&format!("来源：{url}\n"));
        }
    }
    prompt.push_str("\n请先快速阅读必要的上下文，给出简短计划，然后开始执行。需要我批准时再停下来；不要修改 Todo 之外的文件。");
    prompt
}

/// A status event carrying the provider-native conversation id. It has no
/// status text, so the timeline ignores it; the daemon persists the id.
pub fn native_session_event(session_id: &str, native_id: &str) -> SessionEvent {
    let mut event = SessionEvent::new(session_id, 0, SessionEventKind::Status);
    event.data = Some(serde_json::json!({"nativeSessionId": native_id}));
    event
}

pub fn composer_event(session_id: &str, data: serde_json::Value) -> SessionEvent {
    let mut event = SessionEvent::new(session_id, 0, SessionEventKind::Status);
    event.data = Some(serde_json::json!({ "composer": data }));
    event
}

pub fn user_message_event(
    session_id: &str,
    text: &str,
    attachments: &[RuntimeAttachment],
) -> SessionEvent {
    let mut event = SessionEvent::new(session_id, 0, SessionEventKind::UserMessage).text(text);
    if !attachments.is_empty() {
        let files: Vec<_> = attachments
            .iter()
            .map(|file| serde_json::json!({ "name": file.name, "mimeType": file.mime_type }))
            .collect();
        event.data = Some(serde_json::json!({ "attachments": files }));
    }
    event
}

pub async fn attachment_prompt(text: &str, attachments: &[RuntimeAttachment]) -> String {
    const PREVIEW_BYTES: u64 = 32 * 1024;
    let mut prompt = text.to_owned();
    for file in attachments {
        prompt.push_str(&format!(
            "\n\nAttached file: {} ({}), local path {}\n",
            file.name,
            file.mime_type,
            file.path.display()
        ));
        let Ok(reader) = tokio::fs::File::open(&file.path).await else {
            continue;
        };
        let mut bytes = Vec::new();
        let Ok(_) = reader.take(PREVIEW_BYTES + 1).read_to_end(&mut bytes).await else {
            continue;
        };
        let truncated = bytes.len() > PREVIEW_BYTES as usize;
        let slice = &bytes[..bytes.len().min(PREVIEW_BYTES as usize)];
        let sample = match std::str::from_utf8(slice) {
            Ok(sample) => sample,
            Err(error) if truncated && error.error_len().is_none() => {
                std::str::from_utf8(&slice[..error.valid_up_to()]).unwrap_or_default()
            }
            Err(_) => continue,
        };
        if sample.is_empty()
            || sample
                .chars()
                .any(|c| c.is_control() && !matches!(c, '\t' | '\r' | '\n'))
        {
            continue;
        }
        prompt.push_str("File content supplied as reference:\n");
        prompt.push_str(sample);
        if truncated {
            prompt.push_str(
                "\n[Preview truncated. Read the attached file at the local path for the rest.]",
            );
        }
    }
    prompt
}

pub fn status_event(session_id: &str, status: SessionStatus) -> SessionEvent {
    let mut event = SessionEvent::new(session_id, 0, SessionEventKind::Status);
    event.status = Some(status_name(status).to_string());
    event
}

pub fn status_name(status: SessionStatus) -> &'static str {
    match status {
        SessionStatus::Starting => "starting",
        SessionStatus::Running => "running",
        SessionStatus::WaitingApproval => "waiting_approval",
        SessionStatus::WaitingInput => "waiting_input",
        SessionStatus::Completed => "completed",
        SessionStatus::Failed => "failed",
        SessionStatus::Interrupted => "interrupted",
        SessionStatus::Archived => "archived",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use agenta_protocol::{SourceKind, SourceRef};

    #[test]
    fn todo_prompt_keeps_description_and_source() {
        let mut todo = Todo::new("#42 Fix reconnect");
        todo.description = "After a daemon restart the UI stays offline.".to_string();
        todo.done_when = "Reconnect without a reload".to_string();
        todo.source = Some(SourceRef {
            kind: SourceKind::Github,
            label: "GitHub · Issue".to_string(),
            url: Some("https://github.com/acme/agenta/issues/42".to_string()),
            external_id: Some("issue-42".to_string()),
            detail: None,
        });

        let prompt = todo_prompt(&todo, "/tmp/agenta");
        assert!(prompt.contains("After a daemon restart"));
        assert!(prompt.contains("Reconnect without a reload"));
        assert!(prompt.contains("https://github.com/acme/agenta/issues/42"));
        assert!(prompt.contains("/tmp/agenta"));
    }
}
