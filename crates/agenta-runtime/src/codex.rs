use crate::manager::{native_session_event, status_event, RuntimeCommand, RuntimeContext};
use agenta_protocol::{
    ApprovalKind, ApprovalOption, ApprovalRequest, SessionEvent, SessionEventKind, SessionStatus,
};
use anyhow::{anyhow, Context, Result};
use chrono::Utc;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::process::Stdio;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::mpsc;

fn emit(tx: &mpsc::UnboundedSender<SessionEvent>, event: SessionEvent) {
    let _ = tx.send(event);
}

fn simple_event(
    tx: &mpsc::UnboundedSender<SessionEvent>,
    session_id: &str,
    kind: SessionEventKind,
    text: impl Into<String>,
) {
    let mut event = SessionEvent::new(session_id, 0, kind);
    event.text = Some(text.into());
    emit(tx, event);
}

struct PendingApproval {
    request_id: Value,
    method: String,
}

struct CodexClient {
    stdin: tokio::process::ChildStdin,
    next_id: u64,
    thread_id: Option<String>,
    turn_id: Option<String>,
    initial_turn_request: Option<u64>,
    pending: HashMap<String, PendingApproval>,
}

impl CodexClient {
    async fn send(&mut self, method: &str, params: Value) -> Result<u64> {
        let id = self.next_id;
        self.next_id += 1;
        let message = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        let mut line = serde_json::to_vec(&message)?;
        line.push(b'\n');
        self.stdin.write_all(&line).await?;
        self.stdin.flush().await?;
        Ok(id)
    }

    async fn respond(&mut self, id: Value, result: Value) -> Result<()> {
        let message = json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": result,
        });
        let mut line = serde_json::to_vec(&message)?;
        line.push(b'\n');
        self.stdin.write_all(&line).await?;
        self.stdin.flush().await?;
        Ok(())
    }

    async fn request(
        &mut self,
        msg_rx: &mut mpsc::UnboundedReceiver<Value>,
        method: &str,
        params: Value,
        tx: &mpsc::UnboundedSender<SessionEvent>,
        ctx: &RuntimeContext,
    ) -> Result<Value> {
        let id = self.send(method, params).await?;
        loop {
            let Some(message) = msg_rx.recv().await else {
                return Err(anyhow!("codex app-server 已退出"));
            };
            if message.get("method").is_none()
                && message.get("id").and_then(Value::as_u64) == Some(id)
            {
                if let Some(error) = message.get("error") {
                    let text = error
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("未知错误");
                    return Err(anyhow!("{method} 失败：{text}"));
                }
                return Ok(message.get("result").cloned().unwrap_or(Value::Null));
            }
            self.handle_message(message, tx, ctx).await?;
        }
    }

    async fn handle_message(
        &mut self,
        message: Value,
        tx: &mpsc::UnboundedSender<SessionEvent>,
        ctx: &RuntimeContext,
    ) -> Result<()> {
        if let Some(method) = message.get("method").and_then(Value::as_str) {
            let method = method.to_string();
            let params = message.get("params").cloned().unwrap_or(Value::Null);
            if let Some(id) = message.get("id") {
                self.handle_server_request(&method, id.clone(), params, tx, ctx)
                    .await?;
            } else {
                self.handle_notification(&method, params, tx, ctx).await?;
            }
        } else if message.get("id").is_some() {
            let is_initial_turn = self.initial_turn_request.is_some()
                && self.initial_turn_request == message.get("id").and_then(Value::as_u64);
            if is_initial_turn {
                self.initial_turn_request = None;
            }
            if let Some(error) = message.get("error") {
                let text = error
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("未知错误");
                simple_event(tx, &ctx.session_id, SessionEventKind::Error, text);
                if is_initial_turn {
                    emit(tx, status_event(&ctx.session_id, SessionStatus::Failed));
                }
            } else if let Some(turn_id) = message.pointer("/result/turn/id").and_then(Value::as_str)
            {
                self.turn_id = Some(turn_id.to_string());
            }
        }
        Ok(())
    }

    async fn handle_notification(
        &mut self,
        method: &str,
        params: Value,
        tx: &mpsc::UnboundedSender<SessionEvent>,
        ctx: &RuntimeContext,
    ) -> Result<()> {
        let session_id = &ctx.session_id;
        match method {
            "turn/started" => {
                if let Some(turn_id) = params
                    .get("turn")
                    .and_then(|turn| turn.get("id"))
                    .and_then(Value::as_str)
                {
                    self.turn_id = Some(turn_id.to_string());
                }
                let mut event = SessionEvent::new(session_id, 0, SessionEventKind::TurnStarted);
                event.status = Some("inProgress".to_string());
                event.data = Some(params);
                emit(tx, event);
                emit(tx, status_event(session_id, SessionStatus::Running));
            }
            "turn/completed" => {
                let status = params
                    .pointer("/turn/status")
                    .and_then(Value::as_str)
                    .unwrap_or("completed")
                    .to_string();
                let mut event = SessionEvent::new(session_id, 0, SessionEventKind::TurnCompleted);
                event.status = Some(status.clone());
                event.data = Some(params.clone());
                emit(tx, event);
                let session_status = match status.as_str() {
                    "interrupted" => SessionStatus::Interrupted,
                    "failed" => SessionStatus::Failed,
                    _ => SessionStatus::WaitingInput,
                };
                emit(tx, status_event(session_id, session_status));
            }
            "item/agentMessage/delta" => {
                let text = params
                    .get("delta")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let mut event = SessionEvent::new(session_id, 0, SessionEventKind::AssistantDelta);
                event.text = Some(text.to_string());
                event.data = Some(json!({"itemId": params.get("itemId")}));
                emit(tx, event);
            }
            "item/started" => {
                if let Some(item) = params.get("item") {
                    self.handle_item(item, false, tx, ctx);
                }
            }
            "item/completed" => {
                if let Some(item) = params.get("item") {
                    self.handle_item(item, true, tx, ctx);
                }
            }
            "item/commandExecution/outputDelta" | "item/fileChange/outputDelta" => {
                let text = params
                    .get("delta")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let mut event = SessionEvent::new(session_id, 0, SessionEventKind::ToolOutputDelta);
                event.text = Some(text.to_string());
                event.data = Some(json!({"itemId": params.get("itemId")}));
                emit(tx, event);
            }
            "item/reasoning/summaryTextDelta" | "item/reasoning/textDelta" => {
                let text = params
                    .get("delta")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let mut event = SessionEvent::new(session_id, 0, SessionEventKind::ReasoningDelta);
                event.text = Some(text.to_string());
                emit(tx, event);
            }
            "turn/plan/updated" => {
                let mut event = SessionEvent::new(session_id, 0, SessionEventKind::Plan);
                event.title = Some("执行计划".to_string());
                event.data = Some(params);
                emit(tx, event);
            }
            "error" => {
                let text = params
                    .pointer("/error/message")
                    .and_then(Value::as_str)
                    .unwrap_or("Codex 返回错误");
                simple_event(tx, session_id, SessionEventKind::Error, text);
            }
            "warning" => {
                let text = params
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("警告");
                simple_event(tx, session_id, SessionEventKind::Notice, text);
            }
            "thread/status/changed" => {
                let status = params
                    .pointer("/status/type")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                if status == "active" {
                    emit(tx, status_event(session_id, SessionStatus::Running));
                }
            }
            "serverRequest/resolved" => {}
            "thread/tokenUsage/updated" | "account/rateLimits/updated" => {}
            _ => {
                tracing::debug!(method, "unhandled codex notification");
            }
        }
        Ok(())
    }

    fn handle_item(
        &mut self,
        item: &Value,
        completed: bool,
        tx: &mpsc::UnboundedSender<SessionEvent>,
        ctx: &RuntimeContext,
    ) {
        let session_id = &ctx.session_id;
        let item_type = item.get("type").and_then(Value::as_str).unwrap_or_default();
        let item_id = item.get("id").and_then(Value::as_str).unwrap_or_default();
        match item_type {
            "agentMessage" => {
                if completed {
                    let text = item.get("text").and_then(Value::as_str).unwrap_or_default();
                    let mut event =
                        SessionEvent::new(session_id, 0, SessionEventKind::AssistantMessage);
                    event.text = Some(text.to_string());
                    event.data = Some(json!({"itemId": item_id}));
                    emit(tx, event);
                }
            }
            "commandExecution" => {
                let command = item
                    .get("command")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let cwd = item.get("cwd").and_then(Value::as_str).unwrap_or_default();
                let status = item
                    .get("status")
                    .and_then(Value::as_str)
                    .unwrap_or("inProgress");
                if completed {
                    let output = item
                        .get("aggregatedOutput")
                        .and_then(Value::as_str)
                        .unwrap_or_default();
                    let mut event =
                        SessionEvent::new(session_id, 0, SessionEventKind::ToolCompleted);
                    event.tool = Some("bash".to_string());
                    event.title = Some(command.to_string());
                    event.text = Some(output.to_string());
                    event.status = Some(status.to_string());
                    event.data = Some(json!({
                        "itemId": item_id,
                        "exitCode": item.get("exitCode"),
                        "durationMs": item.get("durationMs"),
                        "command": command,
                        "cwd": cwd,
                    }));
                    emit(tx, event);
                } else {
                    let mut event = SessionEvent::new(session_id, 0, SessionEventKind::ToolStarted);
                    event.tool = Some("bash".to_string());
                    event.title = Some(command.to_string());
                    event.status = Some("running".to_string());
                    event.data = Some(json!({
                        "itemId": item_id,
                        "command": command,
                        "cwd": cwd,
                    }));
                    emit(tx, event);
                }
            }
            "fileChange" => {
                let status = item
                    .get("status")
                    .and_then(Value::as_str)
                    .unwrap_or("inProgress");
                if completed {
                    let changes = item
                        .get("changes")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default()
                        .into_iter()
                        .map(|change| {
                            let path = change
                                .get("path")
                                .and_then(Value::as_str)
                                .unwrap_or_default()
                                .to_string();
                            let diff = change
                                .get("diff")
                                .and_then(Value::as_str)
                                .unwrap_or_default();
                            let additions = diff
                                .lines()
                                .filter(|line| line.starts_with('+') && !line.starts_with("+++"))
                                .count();
                            let deletions = diff
                                .lines()
                                .filter(|line| line.starts_with('-') && !line.starts_with("---"))
                                .count();
                            json!({
                                "path": path,
                                "additions": additions,
                                "deletions": deletions,
                                "kind": change.get("kind"),
                            })
                        })
                        .collect::<Vec<_>>();
                    let mut event = SessionEvent::new(session_id, 0, SessionEventKind::FileChange);
                    event.title = Some(format!("修改 {} 个文件", changes.len()));
                    event.status = Some(status.to_string());
                    event.data = Some(json!({"itemId": item_id, "changes": changes}));
                    emit(tx, event);
                }
            }
            "reasoning" => {
                if completed {
                    let summary = item
                        .get("summary")
                        .and_then(Value::as_array)
                        .map(|items| {
                            items
                                .iter()
                                .filter_map(Value::as_str)
                                .collect::<Vec<_>>()
                                .join("\n")
                        })
                        .unwrap_or_default();
                    if !summary.is_empty() {
                        let mut event =
                            SessionEvent::new(session_id, 0, SessionEventKind::Reasoning);
                        event.text = Some(summary);
                        emit(tx, event);
                    }
                }
            }
            "plan" => {
                if completed {
                    let text = item.get("text").and_then(Value::as_str).unwrap_or_default();
                    let mut event = SessionEvent::new(session_id, 0, SessionEventKind::Plan);
                    event.title = Some("执行计划".to_string());
                    event.text = Some(text.to_string());
                    emit(tx, event);
                }
            }
            "mcpToolCall" => {
                let tool = item.get("tool").and_then(Value::as_str).unwrap_or("mcp");
                let server = item.get("server").and_then(Value::as_str).unwrap_or("mcp");
                let status = item
                    .get("status")
                    .and_then(Value::as_str)
                    .unwrap_or("inProgress");
                if completed {
                    let mut event =
                        SessionEvent::new(session_id, 0, SessionEventKind::ToolCompleted);
                    event.tool = Some(format!("{server}/{tool}"));
                    event.title = Some(tool.to_string());
                    event.status = Some(status.to_string());
                    event.data = Some(json!({"itemId": item_id, "result": item.get("result")}));
                    emit(tx, event);
                } else {
                    let mut event = SessionEvent::new(session_id, 0, SessionEventKind::ToolStarted);
                    event.tool = Some(format!("{server}/{tool}"));
                    event.title = Some(tool.to_string());
                    event.status = Some("running".to_string());
                    event.data =
                        Some(json!({"itemId": item_id, "arguments": item.get("arguments")}));
                    emit(tx, event);
                }
            }
            "webSearch" => {
                if completed {
                    let mut event =
                        SessionEvent::new(session_id, 0, SessionEventKind::ToolCompleted);
                    event.tool = Some("web_search".to_string());
                    event.title = Some("联网搜索".to_string());
                    event.status = Some("completed".to_string());
                    event.data = Some(json!({"itemId": item_id, "query": item.get("query")}));
                    emit(tx, event);
                }
            }
            "userMessage" => {}
            _ => {
                tracing::debug!(item_type, "unhandled codex item");
            }
        }
    }

    async fn handle_server_request(
        &mut self,
        method: &str,
        id: Value,
        params: Value,
        tx: &mpsc::UnboundedSender<SessionEvent>,
        ctx: &RuntimeContext,
    ) -> Result<()> {
        let session_id = &ctx.session_id;
        match method {
            "item/commandExecution/requestApproval" | "execCommandApproval" => {
                let approval_id = id
                    .as_str()
                    .map(ToString::to_string)
                    .unwrap_or_else(|| id.to_string());
                let command = params
                    .get("command")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                let cwd = params
                    .get("cwd")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                let reason = params
                    .get("reason")
                    .and_then(Value::as_str)
                    .unwrap_or("Codex 想执行一条命令")
                    .to_string();
                let request = ApprovalRequest {
                    id: approval_id.clone(),
                    session_id: session_id.clone(),
                    kind: ApprovalKind::Command,
                    title: "需要批准：执行命令".to_string(),
                    detail: reason,
                    command: Some(command),
                    cwd: Some(cwd),
                    options: approval_options(),
                    created_at: Utc::now(),
                };
                self.pending.insert(
                    approval_id,
                    PendingApproval {
                        request_id: id,
                        method: method.to_string(),
                    },
                );
                emit_approval(tx, session_id, request);
                emit(tx, status_event(session_id, SessionStatus::WaitingApproval));
            }
            "item/fileChange/requestApproval" | "applyPatchApproval" => {
                let approval_id = id
                    .as_str()
                    .map(ToString::to_string)
                    .unwrap_or_else(|| id.to_string());
                let reason = params
                    .get("reason")
                    .and_then(Value::as_str)
                    .unwrap_or("Codex 想修改文件")
                    .to_string();
                let request = ApprovalRequest {
                    id: approval_id.clone(),
                    session_id: session_id.clone(),
                    kind: ApprovalKind::FileChange,
                    title: "需要批准：修改文件".to_string(),
                    detail: reason,
                    command: None,
                    cwd: params
                        .get("grantRoot")
                        .and_then(Value::as_str)
                        .map(ToString::to_string),
                    options: approval_options(),
                    created_at: Utc::now(),
                };
                self.pending.insert(
                    approval_id,
                    PendingApproval {
                        request_id: id,
                        method: method.to_string(),
                    },
                );
                emit_approval(tx, session_id, request);
                emit(tx, status_event(session_id, SessionStatus::WaitingApproval));
            }
            "item/tool/requestUserInput" => {
                // M1 has no form renderer yet. Answer with an empty map so the
                // turn can continue instead of hanging forever.
                self.respond(id, json!({"answers": {}})).await?;
                simple_event(
                    tx,
                    session_id,
                    SessionEventKind::Notice,
                    "Codex 请求表单输入；M1 暂不支持表单，已自动跳过。",
                );
            }
            "mcpServer/elicitation/request" => {
                self.respond(id, json!({"action": "decline"})).await?;
                simple_event(
                    tx,
                    session_id,
                    SessionEventKind::Notice,
                    "MCP 请求输入已自动拒绝（M1 暂不支持）。",
                );
            }
            "item/permissions/requestApproval" => {
                self.respond(
                    id,
                    json!({
                        "permissions": {},
                        "scope": "turn"
                    }),
                )
                .await?;
                simple_event(
                    tx,
                    session_id,
                    SessionEventKind::Notice,
                    "Codex 请求额外权限；M1 暂不支持，已按最小权限继续。",
                );
            }
            "account/chatgptAuthTokens/refresh" => {
                self.respond(
                    id,
                    json!({"error": "Agenta does not manage ChatGPT tokens"}),
                )
                .await?;
            }
            other => {
                self.respond(
                    id,
                    json!({"error": format!("Agenta 暂不支持这个请求：{other}")}),
                )
                .await?;
                tracing::warn!(other, "unsupported codex server request");
            }
        }
        Ok(())
    }

    async fn approve(
        &mut self,
        approval_id: &str,
        decision: &str,
        tx: &mpsc::UnboundedSender<SessionEvent>,
        ctx: &RuntimeContext,
    ) -> Result<()> {
        let Some(pending) = self.pending.remove(approval_id) else {
            simple_event(
                tx,
                &ctx.session_id,
                SessionEventKind::Notice,
                "这个审批已经处理过了。",
            );
            return Ok(());
        };
        let result = match pending.method.as_str() {
            "item/commandExecution/requestApproval" => json!({
                "decision": match decision {
                    "accept" => "accept",
                    "acceptForSession" => "acceptForSession",
                    "decline" => "decline",
                    _ => "cancel",
                }
            }),
            "item/fileChange/requestApproval" => json!({
                "decision": match decision {
                    "accept" => "accept",
                    "acceptForSession" => "acceptForSession",
                    "decline" => "decline",
                    _ => "cancel",
                }
            }),
            "execCommandApproval" | "applyPatchApproval" => json!({
                "decision": match decision {
                    "accept" => json!("approved"),
                    "acceptForSession" => json!("approved_for_session"),
                    "decline" => json!({"denied": {"rejection": "用户拒绝"}}),
                    _ => json!("abort"),
                }
            }),
            _ => json!({}),
        };
        self.respond(pending.request_id, result).await?;
        let mut event = SessionEvent::new(&ctx.session_id, 0, SessionEventKind::ApprovalResolved);
        event.title = Some("审批结果".to_string());
        event.status = Some(decision.to_string());
        event.data = Some(json!({"approvalId": approval_id, "decision": decision}));
        emit(tx, event);
        emit(tx, status_event(&ctx.session_id, SessionStatus::Running));
        Ok(())
    }

    async fn send_turn(&mut self, text: &str, ctx: &RuntimeContext) -> Result<u64> {
        let thread_id = self
            .thread_id
            .clone()
            .ok_or_else(|| anyhow!("Codex thread 尚未创建"))?;
        let effort = match ctx.agent.effort {
            agenta_protocol::Effort::Low => "low",
            agenta_protocol::Effort::Medium => "medium",
            agenta_protocol::Effort::High => "high",
        };
        self.send(
            "turn/start",
            json!({
                "threadId": thread_id,
                "input": [{"type": "text", "text": text, "text_elements": []}],
                "effort": effort,
            }),
        )
        .await
    }

    async fn interrupt(
        &mut self,
        tx: &mpsc::UnboundedSender<SessionEvent>,
        ctx: &RuntimeContext,
    ) -> Result<()> {
        match (self.thread_id.clone(), self.turn_id.clone()) {
            (Some(thread_id), Some(turn_id)) => {
                self.send(
                    "turn/interrupt",
                    json!({"threadId": thread_id, "turnId": turn_id}),
                )
                .await?;
            }
            _ => {
                simple_event(
                    tx,
                    &ctx.session_id,
                    SessionEventKind::Notice,
                    "当前没有可以打断的回合。",
                );
            }
        }
        Ok(())
    }
}

fn approval_options() -> Vec<ApprovalOption> {
    vec![
        ApprovalOption {
            id: "accept".to_string(),
            label: "批准".to_string(),
            tone: "primary".to_string(),
        },
        ApprovalOption {
            id: "acceptForSession".to_string(),
            label: "本次会话都允许".to_string(),
            tone: "default".to_string(),
        },
        ApprovalOption {
            id: "decline".to_string(),
            label: "拒绝".to_string(),
            tone: "danger".to_string(),
        },
    ]
}

fn emit_approval(
    tx: &mpsc::UnboundedSender<SessionEvent>,
    session_id: &str,
    request: ApprovalRequest,
) {
    let mut event = SessionEvent::new(session_id, 0, SessionEventKind::ApprovalRequested);
    event.title = Some(request.title.clone());
    event.text = Some(request.detail.clone());
    event.status = Some("pending".to_string());
    event.data = Some(serde_json::to_value(&request).unwrap_or_default());
    emit(tx, event);
}

fn personal_skill_config(root: &Path, allowed: &[String]) -> Result<Option<String>> {
    if !root.try_exists()? {
        return Ok(None);
    }

    // Codex discovers this root independently of CODEX_HOME. It resolves
    // directory symlinks, so use the same physical path for config selectors.
    let mut skills = BTreeMap::new();
    let entries = walkdir::WalkDir::new(root)
        .follow_links(true)
        .into_iter()
        .filter_entry(|entry| {
            entry.depth() == 0 || !entry.file_name().to_string_lossy().starts_with('.')
        });
    for entry in entries {
        let entry = match entry {
            Ok(entry) => entry,
            Err(error)
                if error.loop_ancestor().is_some()
                    || error
                        .io_error()
                        .is_some_and(|e| e.kind() == std::io::ErrorKind::NotFound) =>
            {
                continue;
            }
            Err(error) => return Err(error).context("scan Codex personal skills"),
        };
        if entry.file_name() != "SKILL.md"
            || !entry.file_type().is_file()
            || entry.path_is_symlink()
        {
            continue;
        }
        let granted = entry
            .path()
            .parent()
            .and_then(Path::file_name)
            .is_some_and(|name| allowed.iter().any(|skill| name == skill.as_str()));
        let path = entry.path().canonicalize()?;
        *skills.entry(path).or_insert(false) |= granted;
    }

    // Codex merges path selectors into the other config layers. Emit only
    // denials so existing user preferences still apply to granted skills.
    let mut denials = Vec::new();
    for (path, granted) in skills {
        if !granted {
            let path = serde_json::to_string(&path)?.replace('\u{7f}', "\\u007f");
            denials.push(format!("{{ path = {path}, enabled = false }}"));
        }
    }
    Ok((!denials.is_empty()).then(|| format!("skills.config=[{}]", denials.join(", "))))
}

pub async fn run(
    ctx: RuntimeContext,
    mut cmd_rx: mpsc::Receiver<RuntimeCommand>,
    tx: mpsc::UnboundedSender<SessionEvent>,
) -> Result<()> {
    let session_id = ctx.session_id.clone();
    emit(&tx, status_event(&session_id, SessionStatus::Starting));

    let codex_bin = std::env::var("AGENTA_CODEX_BIN").unwrap_or_else(|_| "codex".to_string());
    let codex_home = ctx
        .agenta_home
        .join("runtimes/codex-sessions")
        .join(&session_id);
    let rollouts = ctx.agenta_home.join("runtimes/codex").join(&ctx.agent.id);
    agenta_node::prepare_codex_home(
        &ctx.codex_source_home,
        &codex_home,
        &rollouts,
        &crate::skill_catalog::roots(
            Some(agenta_protocol::RuntimeKind::Codex),
            &ctx.codex_source_home,
        ),
        ctx.agent
            .skill_isolation
            .then_some(ctx.agent.skills.as_slice()),
    )
    .await?;
    let mut command = Command::new(&codex_bin);
    command.arg("app-server");
    if ctx.agent.skill_isolation {
        if let Some(home) = dirs::home_dir() {
            if let Some(config) =
                personal_skill_config(&home.join(".agents/skills"), &ctx.agent.skills)?
            {
                command.args(["-c", &config]);
            }
        }
    }
    let mut child = command
        .env("CODEX_HOME", &codex_home)
        .current_dir(&ctx.cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .with_context(|| format!("启动 {codex_bin} app-server 失败"))?;

    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| anyhow!("codex stdin 不可用"))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| anyhow!("codex stdout 不可用"))?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| anyhow!("codex stderr 不可用"))?;

    tokio::spawn(async move {
        let mut lines = BufReader::new(stderr).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            tracing::debug!(target: "codex", "{line}");
        }
    });

    let (msg_tx, mut msg_rx) = mpsc::unbounded_channel::<Value>();
    tokio::spawn(async move {
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            match serde_json::from_str::<Value>(&line) {
                Ok(value) => {
                    if msg_tx.send(value).is_err() {
                        break;
                    }
                }
                Err(error) => {
                    tracing::warn!(%error, line, "codex emitted non-json line");
                }
            }
        }
    });

    let mut client = CodexClient {
        stdin,
        next_id: 1,
        thread_id: None,
        turn_id: None,
        initial_turn_request: None,
        pending: HashMap::new(),
    };

    let init = client
        .request(
            &mut msg_rx,
            "initialize",
            json!({
                "clientInfo": {
                    "name": "agenta",
                    "title": "Agenta",
                    "version": env!("CARGO_PKG_VERSION"),
                },
                "capabilities": {
                    "experimentalApi": true,
                    "requestAttestation": false,
                }
            }),
            &tx,
            &ctx,
        )
        .await?;
    tracing::info!(?init, "codex initialized");

    let sandbox = if ctx.agent.permissions.can_write {
        "workspace-write"
    } else {
        "read-only"
    };
    let mut thread_params = json!({
        "cwd": ctx.cwd,
        "model": ctx.agent.model,
        "approvalPolicy": "on-request",
        "approvalsReviewer": "user",
        "sandbox": sandbox,
        "ephemeral": false,
    });
    if !ctx.agent.system_prompt.trim().is_empty() {
        thread_params["developerInstructions"] = json!(ctx.agent.system_prompt);
    }
    let (thread, resumed) = if let Some(native_id) = ctx.resume_session_id.clone() {
        let mut resume_params = thread_params.clone();
        // `ephemeral` is a thread/start-only field; resume ignores or rejects it.
        if let Some(object) = resume_params.as_object_mut() {
            object.remove("ephemeral");
        }
        resume_params["threadId"] = json!(native_id.clone());
        resume_params["excludeTurns"] = json!(true);
        let first = client
            .request(
                &mut msg_rx,
                "thread/resume",
                resume_params.clone(),
                &tx,
                &ctx,
            )
            .await;
        let resume = match first {
            Err(error) if error.to_string().contains("archived") => {
                // T3 Code unarchives and retries once; archived threads are
                // otherwise reported as a plain resume failure.
                let _ = client
                    .request(
                        &mut msg_rx,
                        "thread/unarchive",
                        json!({"threadId": native_id}),
                        &tx,
                        &ctx,
                    )
                    .await;
                client
                    .request(&mut msg_rx, "thread/resume", resume_params, &tx, &ctx)
                    .await
            }
            other => other,
        };
        match resume {
            Ok(thread) => (thread, true),
            Err(error) => {
                simple_event(
                    &tx,
                    &session_id,
                    SessionEventKind::Notice,
                    format!("恢复 Codex 会话失败，已新建线程：{error:#}"),
                );
                (
                    client
                        .request(
                            &mut msg_rx,
                            "thread/start",
                            thread_params.clone(),
                            &tx,
                            &ctx,
                        )
                        .await?,
                    false,
                )
            }
        }
    } else {
        (
            client
                .request(
                    &mut msg_rx,
                    "thread/start",
                    thread_params.clone(),
                    &tx,
                    &ctx,
                )
                .await?,
            false,
        )
    };
    let thread_id = thread
        .pointer("/thread/id")
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| ctx.resume_session_id.clone())
        .ok_or_else(|| anyhow!("thread/start 没有返回 thread id"))?;
    client.thread_id = Some(thread_id.clone());
    emit(&tx, native_session_event(&session_id, &thread_id));
    if resumed {
        simple_event(
            &tx,
            &session_id,
            SessionEventKind::Notice,
            "已恢复 Codex 会话，发消息继续。",
        );
    }
    let prompt = if ctx.send_initial_prompt {
        ctx.initial_prompt
            .as_ref()
            .filter(|prompt| !prompt.trim().is_empty())
            .cloned()
            .or_else(|| {
                ctx.todo
                    .as_ref()
                    .map(|todo| crate::manager::todo_prompt(todo, &ctx.cwd))
            })
    } else {
        None
    };
    if let Some(prompt) = prompt {
        client.initial_turn_request = Some(client.send_turn(&prompt, &ctx).await?);
    } else {
        emit(&tx, status_event(&session_id, SessionStatus::WaitingInput));
    }

    loop {
        tokio::select! {
            command = cmd_rx.recv() => {
                let Some(command) = command else { break };
                match command {
                    RuntimeCommand::Send(text) => {
                        let mut user = SessionEvent::new(&session_id, 0, SessionEventKind::UserMessage);
                        user.text = Some(text.clone());
                        emit(&tx, user);
                        if let Err(error) = client.send_turn(&text, &ctx).await {
                            simple_event(&tx, &session_id, SessionEventKind::Error, format!("发送失败：{error:#}"));
                        }
                    }
                    RuntimeCommand::Interrupt => {
                        if let Err(error) = client.interrupt(&tx, &ctx).await {
                            simple_event(&tx, &session_id, SessionEventKind::Error, format!("打断失败：{error:#}"));
                        }
                    }
                    RuntimeCommand::Approve { approval_id, decision } => {
                        if let Err(error) = client.approve(&approval_id, &decision, &tx, &ctx).await {
                            simple_event(&tx, &session_id, SessionEventKind::Error, format!("审批失败：{error:#}"));
                        }
                    }
                    RuntimeCommand::Stop => {
                        let _ = child.kill().await;
                        emit(&tx, status_event(&session_id, SessionStatus::Interrupted));
                        break;
                    }
                }
            }
            message = msg_rx.recv() => {
                match message {
                    Some(message) => {
                        if let Err(error) = client.handle_message(message, &tx, &ctx).await {
                            simple_event(&tx, &session_id, SessionEventKind::Error, format!("处理事件失败：{error:#}"));
                        }
                    }
                    None => break,
                }
            }
            status = child.wait() => {
                let code = status.map(|s| s.code()).unwrap_or(None);
                simple_event(
                    &tx,
                    &session_id,
                    SessionEventKind::Error,
                    format!("Codex app-server 已退出（code: {code:?}）"),
                );
                emit(&tx, status_event(&session_id, SessionStatus::Failed));
                break;
            }
        }
    }
    Ok(())
}

#[cfg(all(test, unix))]
mod skill_tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::symlink;
    use std::path::PathBuf;

    fn test_dir() -> PathBuf {
        std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("agenta-codex-skills-{}", uuid::Uuid::new_v4()))
    }

    fn write_skill(dir: &Path, name: &str) {
        fs::create_dir_all(dir).unwrap();
        fs::write(
            dir.join("SKILL.md"),
            format!("---\nname: {name}\ndescription: Agenta test skill.\n---\n"),
        )
        .unwrap();
    }

    #[test]
    fn personal_skill_denials_use_resolved_paths() {
        let temp = test_dir();
        let root = temp.join("home/.agents/skills");
        let blocked = temp.join("external/blocked");
        write_skill(&blocked, "blocked");
        write_skill(&root.join("allowed"), "allowed");
        symlink(&blocked, root.join("blocked-alias")).unwrap();

        let config = personal_skill_config(&root, &["allowed".into()])
            .unwrap()
            .unwrap();
        let path = serde_json::to_string(&blocked.join("SKILL.md")).unwrap();
        assert_eq!(
            config,
            format!("skills.config=[{{ path = {path}, enabled = false }}]")
        );
        assert!(
            personal_skill_config(&root, &["allowed".into(), "blocked-alias".into()])
                .unwrap()
                .is_none()
        );
        fs::remove_dir_all(temp).unwrap();
    }

    #[tokio::test]
    #[ignore = "requires a local Codex CLI"]
    async fn codex_lists_only_granted_personal_skills_as_enabled() {
        let temp = test_dir();
        let home = temp.join("home");
        let root = home.join(".agents/skills");
        let workspace = home.join("workspace");
        let external = temp.join("external");
        write_skill(&root.join("alpha"), "alpha");
        write_skill(&root.join("already-disabled"), "already-disabled");
        write_skill(&external, "beta");
        symlink(&external, root.join("beta")).unwrap();
        write_skill(&workspace.join(".agents/skills/project"), "project");

        for (allowed, denied) in [("alpha", "beta"), ("beta", "alpha")] {
            let codex_home = temp.join(allowed);
            write_skill(&codex_home.join("skills/legacy-grant"), "legacy-grant");
            let disabled = root.join("already-disabled/SKILL.md");
            fs::write(
                codex_home.join("config.toml"),
                format!(
                    "[[skills.config]]\npath = {}\nenabled = false\n",
                    serde_json::to_string(&disabled).unwrap()
                ),
            )
            .unwrap();
            let config = personal_skill_config(&root, &[allowed.into(), "already-disabled".into()])
                .unwrap()
                .unwrap();
            let mut child = Command::new("codex")
                .args(["app-server", "-c", &config])
                .env("HOME", &home)
                .env("CODEX_HOME", &codex_home)
                .current_dir(&workspace)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .kill_on_drop(true)
                .spawn()
                .unwrap();
            let mut stdin = child.stdin.take().unwrap();
            let mut stdout = BufReader::new(child.stdout.take().unwrap()).lines();
            let denied_dir = if denied == "beta" {
                external.clone()
            } else {
                root.join(denied)
            };
            let requests = [
                (
                    "initialize",
                    json!({"clientInfo":{"name":"agenta-regression","version":"0"}}),
                ),
                (
                    "skills/config/write",
                    json!({"path":denied_dir.join("SKILL.md"), "enabled":true}),
                ),
                (
                    "skills/list",
                    json!({"cwds":[workspace],"forceReload":true}),
                ),
            ];
            let mut result = Value::Null;
            for (id, (method, params)) in requests.into_iter().enumerate() {
                let request = json!({"id":id,"method":method,"params":params});
                stdin
                    .write_all(format!("{request}\n").as_bytes())
                    .await
                    .unwrap();
                loop {
                    let line = tokio::time::timeout(
                        std::time::Duration::from_secs(10),
                        stdout.next_line(),
                    )
                    .await
                    .unwrap()
                    .unwrap()
                    .unwrap();
                    let response: Value = serde_json::from_str(&line).unwrap();
                    if response["id"] == id {
                        assert!(response.get("error").is_none(), "{response}");
                        result = response["result"].clone();
                        break;
                    }
                }
            }
            let skills = result["data"][0]["skills"].as_array().unwrap();
            for (name, enabled) in [
                (allowed, true),
                (denied, false),
                ("already-disabled", false),
                ("project", true),
                ("legacy-grant", true),
            ] {
                assert!(
                    skills
                        .iter()
                        .any(|s| s["name"] == name && s["enabled"] == enabled),
                    "expected {name}, enabled={enabled}: {skills:?}"
                );
            }
            assert!(skills
                .iter()
                .any(|s| s["scope"] == "system" && s["enabled"] == true));
            child.kill().await.unwrap();
        }
        fs::remove_dir_all(temp).unwrap();
    }
}
