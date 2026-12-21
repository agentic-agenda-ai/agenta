//! A stdio MCP server that exposes Agenta's Agent tools.
//!
//! The runtime launches one bridge per session and injects the session id, so
//! a tool call can never address another Agent's Todo. The bridge keeps no
//! durable state. Its requests go to `agentad`, which owns the clock, the policy and the
//! credentials for external writes. Member sessions hide leader-only delegation
//! tools from `tools/list` and reject direct calls to them.
//!
//! Tool visibility and wording come from a static process-start profile so the
//! same session always serves byte-identical `tools/list` responses. That keeps
//! provider prompt caches stable and avoids cross-runtime tool descriptions.
use serde_json::{json, Value};
use std::io::{self, BufRead, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::time::Duration;

const PROTOCOL_VERSION: &str = "2024-11-05";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
// Approval execution can wait on `lark-cli`, so allow more than a UI call.
const READ_TIMEOUT: Duration = Duration::from_secs(120);
// The daemon's longest in-turn wait is 120 seconds. Leave time for the HTTP reply.
const QUESTION_READ_TIMEOUT: Duration = Duration::from_secs(125);
// recall is a directory of pointers; full bodies come from read_memory or the file.
const RECALL_SNIPPET_CHARS: usize = 160;
// Only "1" marks a member session; the runtime injects this value.
const SESSION_MEMBER_ENV: &str = "AGENTA_SESSION_MEMBER";
// Static capability profile injected by the runtime once at process start.
const PROFILE_ENV: &str = "AGENTA_MCP_PROFILE";
const LEADER_TOOLS: [&str; 5] = [
    "delegate",
    "check_delegations",
    "steer_delegation",
    "accept_delegation",
    "cancel_delegation",
];
const TODO_TOOLS: [&str; 11] = [
    "get_todo_context",
    "ask_user",
    "schedule_followup",
    "cancel_followup",
    "request_approval",
    "delegate",
    "check_delegations",
    "steer_delegation",
    "accept_delegation",
    "cancel_delegation",
    "link_pull_request",
];

mod delegation_query;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct McpToolProfile {
    member: bool,
    has_todo: bool,
    native_async_question: bool,
    native_blocking_question: bool,
    native_schedule: bool,
    supports_long_mcp_tool_timeout: bool,
}

impl Default for McpToolProfile {
    fn default() -> Self {
        Self {
            member: false,
            has_todo: true,
            native_async_question: false,
            native_blocking_question: false,
            native_schedule: false,
            supports_long_mcp_tool_timeout: false,
        }
    }
}

impl McpToolProfile {
    fn from_env() -> Self {
        let legacy_member =
            std::env::var(SESSION_MEMBER_ENV).is_ok_and(|value| value.trim() == "1");
        Self::resolve(std::env::var(PROFILE_ENV).ok().as_deref(), legacy_member)
    }

    fn resolve(profile_env: Option<&str>, legacy_member: bool) -> Self {
        let Some(mut profile) = profile_env.and_then(Self::from_json) else {
            return Self::todo(legacy_member);
        };
        if legacy_member {
            profile.member = true;
        }
        profile
    }

    fn from_json(raw: &str) -> Option<Self> {
        let value: Value = serde_json::from_str(raw).ok()?;
        let object = value.as_object()?;
        let flag = |key: &str| object.get(key).and_then(Value::as_bool).unwrap_or(false);
        let has_todo = object
            .get("has_todo")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        Some(Self {
            member: flag("member"),
            has_todo,
            native_async_question: flag("native_async_question"),
            native_blocking_question: flag("native_blocking_question"),
            native_schedule: flag("native_schedule"),
            supports_long_mcp_tool_timeout: flag("supports_long_mcp_tool_timeout"),
        })
    }

    fn todo(member: bool) -> Self {
        Self {
            member,
            ..Self::default()
        }
    }

    #[cfg(test)]
    fn standalone(member: bool) -> Self {
        Self {
            member,
            has_todo: false,
            ..Self::default()
        }
    }

    fn shows_tool(&self, name: &str) -> bool {
        if !self.has_todo && TODO_TOOLS.contains(&name) {
            return false;
        }
        if self.member && LEADER_TOOLS.contains(&name) {
            return false;
        }
        true
    }

    fn await_timeout_seconds(&self) -> u64 {
        if self.supports_long_mcp_tool_timeout {
            120
        } else {
            45
        }
    }
}

struct Bridge {
    session_id: String,
    token: String,
    addr: SocketAddr,
    profile: McpToolProfile,
}

struct QuestionReceipt {
    id: String,
    lease: String,
}

fn main() {
    let session_id = match std::env::var("AGENTA_SESSION_ID") {
        Ok(value) if !value.trim().is_empty() => value,
        _ => {
            eprintln!("agenta-mcp: AGENTA_SESSION_ID is required");
            std::process::exit(2);
        }
    };
    let home = std::env::var("AGENTA_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|_| {
            let mut path = dirs_home();
            path.push(".agenta");
            path
        });
    let port: u16 = std::env::var("AGENTA_PORT")
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(4719);
    let token = match std::fs::read_to_string(home.join("auth.token")) {
        Ok(token) => token.trim().to_string(),
        Err(error) => {
            eprintln!("agenta-mcp: cannot read auth token: {error}");
            std::process::exit(2);
        }
    };
    let profile = McpToolProfile::from_env();
    let bridge = Bridge {
        session_id,
        token,
        addr: SocketAddr::from(([127, 0, 0, 1], port)),
        profile,
    };
    let stdin = io::stdin();
    let mut stdout = io::stdout().lock();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let Ok(message) = serde_json::from_str::<Value>(&line) else {
            eprintln!("agenta-mcp: ignoring non-json line");
            continue;
        };
        // Notifications have no id and must not be answered.
        let Some(id) = message.get("id").cloned() else {
            continue;
        };
        let method = message
            .get("method")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let params = message.get("params").cloned().unwrap_or(Value::Null);
        let (response, receipt) = match bridge.handle(&method, params) {
            Ok((result, receipt)) => (
                json!({"jsonrpc": "2.0", "id": id, "result": result}),
                receipt,
            ),
            Err(RpcFailure::Protocol(code, message)) => (
                json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}}),
                None,
            ),
            Err(RpcFailure::Daemon(message) | RpcFailure::DaemonRpc(_, message)) => (
                json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "content": [{"type": "text", "text": message}],
                        "isError": true,
                    },
                }),
                None,
            ),
        };
        if writeln!(stdout, "{response}").is_err() || stdout.flush().is_err() {
            break;
        }
        if let Some(receipt) = receipt {
            bridge.confirm_question_reply(receipt);
        }
    }
}

fn dirs_home() -> PathBuf {
    std::env::var("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("."))
}

#[cfg_attr(test, derive(Debug))]
enum RpcFailure {
    Protocol(i64, String),
    Daemon(String),
    // A JSON-RPC error returned by the daemon. Keep the code so an older
    // daemon's -32601 can fall back to delegation.list.
    DaemonRpc(i64, String),
}

impl Bridge {
    fn handle(
        &self,
        method: &str,
        params: Value,
    ) -> Result<(Value, Option<QuestionReceipt>), RpcFailure> {
        let result = match method {
            "initialize" => json!({
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": {"tools": {"listChanged": false}},
                "serverInfo": {"name": "agenta", "version": env!("CARGO_PKG_VERSION")},
            }),
            "ping" => json!({}),
            "tools/list" => json!({"tools": scoped_tools(&self.profile)}),
            "tools/call" => return self.call_tool(params),
            other => {
                return Err(RpcFailure::Protocol(
                    -32601,
                    format!("unknown method {other}"),
                ))
            }
        };
        Ok((result, None))
    }

    fn call_tool(&self, params: Value) -> Result<(Value, Option<QuestionReceipt>), RpcFailure> {
        let name = params
            .get("name")
            .and_then(Value::as_str)
            .ok_or_else(|| RpcFailure::Protocol(-32602, "missing tool name".into()))?;
        if !self.profile.shows_tool(name) {
            let message = if is_leader_tool(name) && self.profile.member {
                "仅组长会话可使用分工管理工具。"
            } else {
                "独立会话不可使用 Todo 专属工具。"
            };
            return Err(RpcFailure::Daemon(message.into()));
        }
        let args = params
            .get("arguments")
            .cloned()
            .unwrap_or_else(|| json!({}));
        let mut receipt = None;
        let text = match name {
            "get_todo_context" => {
                check_handoff_args(&args, &[])?;
                let context = self.rpc(
                    "session.getTodoContext",
                    json!({"sessionId": self.session_id}),
                )?;
                serde_json::to_string_pretty(&context).unwrap_or_else(|_| context.to_string())
            }
            "ask_user" => {
                let (text, live_receipt) = self.ask_user(&args)?;
                receipt = live_receipt;
                text
            }
            "schedule_followup" => self.schedule_followup(&args)?,
            "cancel_followup" => self.cancel_followup()?,
            "recall" => self.recall(&args)?,
            "read_memory" => self.read_memory(&args)?,
            "report_progress" => self.report_progress(&args)?,
            "request_approval" => self.request_approval(&args)?,
            "delegate" => self.delegate(&args)?,
            "check_delegations" => self.check_delegations(&args)?,
            "steer_delegation" => self.steer_delegation(&args)?,
            "accept_delegation" => self.accept_delegation(&args)?,
            "cancel_delegation" => self.cancel_delegation(&args)?,
            "link_pull_request" => self.link_pull_request(&args)?,
            "register_artifact" => self.register_artifact(&args)?,
            "create_todo" => self.create_todo(&args)?,
            other => {
                return Err(RpcFailure::Protocol(
                    -32602,
                    format!("unknown tool {other}"),
                ))
            }
        };
        Ok((
            json!({
                "content": [{"type": "text", "text": text}],
                "isError": false,
            }),
            receipt,
        ))
    }

    fn ask_user(&self, args: &Value) -> Result<(String, Option<QuestionReceipt>), RpcFailure> {
        check_handoff_args(args, &["question", "mode"])?;
        let question = string_arg(args, "question")?;
        let wait = match args.get("mode").map(Value::as_str) {
            None | Some(Some("continue")) => false,
            Some(Some("await")) => true,
            _ => {
                return Err(RpcFailure::Protocol(
                    -32602,
                    "mode must be continue or await".into(),
                ))
            }
        };
        let action = self.rpc(
            "session.askUser",
            json!({"sessionId": self.session_id, "question": question}),
        )?;
        let id = action["id"].as_str().unwrap_or_default();
        if wait && !id.is_empty() {
            // An older or restarting daemon may only support the saved handoff.
            if let Ok(reply) = self.rpc_with_timeout(
                "session.awaitQuestion",
                json!({"sessionId": self.session_id, "id": id}),
                QUESTION_READ_TIMEOUT,
            ) {
                if let (Some(answer), Some(lease)) =
                    (reply["answer"].as_str(), reply["lease"].as_str())
                {
                    return Ok((
                        format!("用户已回答问题（{id}）。\n\n答复\n{answer}"),
                        Some(QuestionReceipt {
                            id: id.to_string(),
                            lease: lease.to_string(),
                        }),
                    ));
                }
            }
        }
        Ok((
            format!("问题已保存（{id}），用户可在「需要我」作答，答案将回到这段会话。"),
            None,
        ))
    }

    fn confirm_question_reply(&self, receipt: QuestionReceipt) {
        // A failed write or a bridge exit leaves the durable follow-up eligible for delivery.
        let _ = self.rpc_with_timeout(
            "session.confirmQuestionReply",
            json!({"sessionId": self.session_id, "id": receipt.id, "lease": receipt.lease}),
            CONNECT_TIMEOUT,
        );
    }

    fn schedule_followup(&self, args: &Value) -> Result<String, RpcFailure> {
        let prompt = string_arg(args, "prompt")?;
        let mut params = json!({"sessionId": self.session_id, "prompt": prompt});
        if let Some(delay) = args.get("delay_seconds").and_then(Value::as_i64) {
            params["delaySeconds"] = json!(delay);
        }
        if let Some(at) = args.get("at").and_then(Value::as_str) {
            params["at"] = json!(at);
        }
        let routine = self.rpc("session.followup", params)?;
        let when = routine
            .get("nextRunAt")
            .and_then(Value::as_str)
            .unwrap_or("(未知时间)");
        Ok(format!(
            "已安排跟进，预计 {when} 到点入队。会话忙、后台暂停、任务阻塞或等待操作审批时会延后，原因可在「定时跟进 → 后台运行」查看。再次安排只替换未到期的跟进。"
        ))
    }

    fn cancel_followup(&self) -> Result<String, RpcFailure> {
        let result = self.rpc(
            "session.followupCancel",
            json!({"sessionId": self.session_id}),
        )?;
        let cancelled = result.get("cancelled").and_then(Value::as_u64).unwrap_or(0);
        Ok(if cancelled == 0 {
            "当前没有待执行的跟进。".to_string()
        } else {
            format!("已取消 {cancelled} 个跟进。")
        })
    }

    fn recall(&self, args: &Value) -> Result<String, RpcFailure> {
        let mut params = json!({"sessionId": self.session_id});
        for key in ["query", "scope"] {
            if let Some(value) = args.get(key).and_then(Value::as_str) {
                params[key] = json!(value);
            }
        }
        if let Some(limit) = args.get("limit").and_then(Value::as_u64) {
            params["limit"] = json!(limit);
        }
        let memories = self.rpc("memory.recall", params)?;
        let Some(items) = memories.as_array() else {
            return Ok("没有找到相关记忆。".to_string());
        };
        if items.is_empty() {
            return Ok("没有找到相关记忆。".to_string());
        }
        let mut text = String::from("相关记忆（摘要）：\n");
        for item in items {
            let scope = item.get("scope").and_then(Value::as_str).unwrap_or("todo");
            let id = item.get("id").and_then(Value::as_str).unwrap_or("");
            let title = item
                .get("title")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|title| !title.is_empty())
                .unwrap_or("未命名记忆");
            let path = item.get("filePath").and_then(Value::as_str).unwrap_or("");
            let content = item.get("content").and_then(Value::as_str).unwrap_or("");
            let mut meta = Vec::new();
            if !id.is_empty() {
                meta.push(format!("id={id}"));
            }
            if !path.is_empty() {
                meta.push(format!("path={path}"));
            }
            text.push_str(&format!("- [{scope}] {title}"));
            if !meta.is_empty() {
                text.push_str(&format!(" ({})", meta.join(", ")));
            }
            text.push_str(&format!(
                " — {}\n",
                one_line_excerpt(content, RECALL_SNIPPET_CHARS)
            ));
        }
        text.push_str("\n需要完整正文时优先直接读取 path；沙箱禁止访问时调用 read_memory(id)。\n");
        Ok(text)
    }

    fn read_memory(&self, args: &Value) -> Result<String, RpcFailure> {
        check_handoff_args(args, &["id"])?;
        let id = string_arg(args, "id")?;
        let id = id.trim();
        if id.is_empty() {
            return Err(RpcFailure::Protocol(-32602, "id 不能为空".into()));
        }
        let memory = self.rpc(
            "memory.read",
            json!({"sessionId": self.session_id, "id": id}),
        )?;
        let title = memory
            .get("title")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|title| !title.is_empty())
            .unwrap_or("未命名记忆");
        let content = memory.get("content").and_then(Value::as_str).unwrap_or("");
        let mut text = format!("记忆：{title}\n");
        if let Some(scope) = memory.get("scope").and_then(Value::as_str) {
            text.push_str(&format!("作用域：{scope}\n"));
        }
        if let Some(mode) = memory.get("mode").and_then(Value::as_str) {
            text.push_str(&format!("模式：{mode}\n"));
        }
        if let Some(path) = memory
            .get("filePath")
            .and_then(Value::as_str)
            .filter(|path| !path.is_empty())
        {
            text.push_str(&format!("路径：{path}\n"));
        }
        text.push_str(&format!("id：{id}\n\n{content}"));
        if !content.ends_with('\n') {
            text.push('\n');
        }
        Ok(text)
    }

    fn report_progress(&self, args: &Value) -> Result<String, RpcFailure> {
        let summary = string_arg(args, "summary")?;
        let percent = args
            .get("percent")
            .and_then(Value::as_i64)
            .filter(|value| (0..=100).contains(value))
            .ok_or_else(|| {
                RpcFailure::Protocol(-32602, "percent must be an integer from 0 to 100".into())
            })?;
        self.rpc(
            "session.reportProgress",
            json!({"sessionId": self.session_id, "percent": percent, "summary": summary}),
        )?;
        Ok(format!("已记录本会话的进展（{percent}%）。"))
    }

    fn request_approval(&self, args: &Value) -> Result<String, RpcFailure> {
        let title = string_arg(args, "title")?;
        let detail = string_arg(args, "detail")?;
        let action = approval_action(&args["action"])?;
        let pending = self.rpc(
            "approval.request",
            json!({
                "sessionId": self.session_id,
                "title": title,
                "detail": detail,
                "action": action,
            }),
        )?;
        let id = pending.get("id").and_then(Value::as_str).unwrap_or("");
        if action["kind"] == "todoComplete" {
            return Ok(format!(
                "已提交 Todo 验收「{title}」（{id}），等待验收结果。"
            ));
        }
        if pending["autoAuthorized"] == true {
            let outcome = pending["result"].as_str().unwrap_or("已进入发件箱");
            return Ok(format!(
                "飞书群触发策略已自动授权结果（{id}）。当前投递记录：{outcome}。"
            ));
        }
        Ok(format!(
            "已提交审批「{title}」（{id}）。用户批准前不会执行；批准或拒绝后你会收到结果。"
        ))
    }

    fn delegate(&self, args: &Value) -> Result<String, RpcFailure> {
        let agent = string_arg(args, "agent")?;
        let title = string_arg(args, "title")?;
        let prompt = string_arg(args, "prompt")?;
        let replaces = optional_id_arg(args, "replaces_assignment_id")?;
        let mut params = json!({
            "sessionId": self.session_id,
            "agent": agent,
            "title": title,
            "prompt": prompt,
            "notifyLead": args.get("notify_lead").and_then(Value::as_bool).unwrap_or(true),
        });
        if let Some(workspace) = args.get("workspace_id").and_then(Value::as_str) {
            params["workspaceId"] = json!(workspace);
        }
        if let Some(fresh) = args.get("fresh_session").and_then(Value::as_bool) {
            params["freshSession"] = json!(fresh);
        }
        if let Some(target) = args
            .get("reuse_session_id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
        {
            params["targetSessionId"] = json!(target);
        }
        if let Some(replaces) = replaces {
            params["replacesAssignmentId"] = json!(replaces);
        }
        let delegation = self.rpc("delegation.create", params)?;
        let lead = if delegation["reusedSession"].as_bool() == Some(true) {
            format!("已复用 {agent} 原有会话派发新分工，消息里带「新分工」标题，旧分工记入会话历史。用 check_delegations 查看进展，核实结果后用 accept_delegation 采纳。")
        } else {
            format!("已为 {agent} 创建分工。用 check_delegations 查看进展，核实结果后用 accept_delegation 采纳。")
        };
        let replaced = replaces
            .map(|replaces| format!("已替换旧分工 {replaces}，旧分工已取消。"))
            .unwrap_or_default();
        Ok(format!("{replaced}{lead}\n{}", describe(&delegation)))
    }

    // Only the bridge supplies the caller's sessionId, never the tool arguments.
    fn delegation_params(&self, args: &Value, required: bool) -> Result<Value, RpcFailure> {
        let mut target = None;
        for key in ["assignment_id", "todo_id"] {
            let Some(value) = args.get(key) else { continue };
            let id = value
                .as_str()
                .map(str::trim)
                .filter(|id| !id.is_empty())
                .ok_or_else(|| RpcFailure::Protocol(-32602, format!("{key} 必须是非空字符串")))?;
            if target.is_some_and(|other| other != id) {
                return Err(RpcFailure::Protocol(
                    -32602,
                    "assignment_id 和 todo_id 指向不同分工".into(),
                ));
            }
            target = Some(id);
        }
        let mut params = json!({"sessionId": self.session_id});
        if let Some(id) = target {
            params["assignmentId"] = json!(id);
        } else if required {
            return Err(RpcFailure::Protocol(
                -32602,
                "请提供 assignment_id，旧版委派可用 todo_id".into(),
            ));
        }
        Ok(params)
    }

    fn steer_delegation(&self, args: &Value) -> Result<String, RpcFailure> {
        let mut params = self.delegation_params(args, true)?;
        params["message"] = json!(string_arg(args, "message")?);
        if bool_arg(args, "resume_failed", false)? {
            params["resumeFailed"] = json!(true);
        }
        let delegation = self.rpc("delegation.steer", params)?;
        Ok(describe_steer(&delegation))
    }

    fn cancel_delegation(&self, args: &Value) -> Result<String, RpcFailure> {
        let mut params = self.delegation_params(args, true)?;
        let reason = string_arg(args, "reason")?;
        let reason = reason.trim();
        if reason.is_empty() || reason.chars().count() > 500 {
            return Err(RpcFailure::Protocol(
                -32602,
                "reason 必须是 1 到 500 个字符".into(),
            ));
        }
        let taken_over = bool_arg(args, "taken_over", false)?;
        params["reason"] = json!(reason);
        params["takenOver"] = json!(taken_over);
        let delegation = self.rpc("delegation.cancel", params)?;
        let title = delegation
            .pointer("/assignment/title")
            .or_else(|| delegation.pointer("/todo/title"))
            .and_then(Value::as_str)
            .unwrap_or("这个分工");
        let taken_over = delegation
            .pointer("/assignment/takenOverByLead")
            .and_then(Value::as_bool)
            .unwrap_or(taken_over);
        let outcome = if taken_over {
            format!("已接管分工「{title}」，由组长继续完成。")
        } else {
            format!("已取消分工「{title}」。")
        };
        Ok(format!(
            "{outcome}该分工已结案，不再阻塞主 Todo 验收；请核实其余分工后再汇总提交验收。\n{}",
            describe(&delegation)
        ))
    }

    fn accept_delegation(&self, args: &Value) -> Result<String, RpcFailure> {
        let mut params = self.delegation_params(args, true)?;
        if let Some(note) = args.get("note").and_then(Value::as_str) {
            params["note"] = json!(note);
        }
        let delegation = self.rpc("delegation.accept", params)?;
        if delegation["assignment"].is_object() {
            let title = delegation["assignment"]["title"]
                .as_str()
                .unwrap_or("该分工");
            return Ok(format!(
                "已采纳分工「{title}」。主 Todo 仍需组长汇总验证后单独提交验收。"
            ));
        }
        let title = delegation
            .pointer("/todo/title")
            .and_then(Value::as_str)
            .unwrap_or("这个任务");
        Ok(format!("已验收「{title}」。"))
    }

    fn register_artifact_params(&self, args: &Value) -> Result<Value, RpcFailure> {
        check_handoff_args(args, &["path", "title"])?;
        let path = string_arg(args, "path")?;
        let path = path.trim();
        if path.is_empty() {
            return Err(RpcFailure::Protocol(-32602, "path 不能为空".into()));
        }
        let mut params = json!({"sessionId": self.session_id, "path": path});
        let title = match args.get("title") {
            None | Some(Value::Null) => None,
            Some(Value::String(title)) => Some(title.trim()).filter(|title| !title.is_empty()),
            Some(_) => return Err(RpcFailure::Protocol(-32602, "title 必须是字符串".into())),
        };
        if let Some(title) = title {
            params["title"] = json!(title);
        }
        Ok(params)
    }

    fn register_artifact(&self, args: &Value) -> Result<String, RpcFailure> {
        let params = self.register_artifact_params(args)?;
        let fallback = params["path"].as_str().unwrap_or_default().to_string();
        let artifact = self.rpc("session.registerArtifact", params)?;
        let title = artifact
            .get("title")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|title| !title.is_empty())
            .unwrap_or(&fallback);
        let stored = artifact
            .get("path")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|stored| !stored.is_empty())
            .unwrap_or(&fallback);
        Ok(format!(
            "已登记交付物「{title}」（{stored}），会显示在产物栏。"
        ))
    }

    fn create_todo(&self, args: &Value) -> Result<String, RpcFailure> {
        let title = string_arg(args, "title")?;
        let mut params = json!({"sessionId": self.session_id, "title": title});
        if let Some(detail) = args.get("detail").and_then(Value::as_str) {
            params["detail"] = json!(detail);
        }
        if let Some(due) = args.get("due_at").and_then(Value::as_str) {
            params["dueAt"] = json!(due);
        }
        let todo = self.rpc("todo.createFromSession", params)?;
        let id = todo.get("id").and_then(Value::as_str).unwrap_or("");
        let relation = if self.profile.has_todo {
            "，和当前 Todo 同一个组。"
        } else {
            "。"
        };
        Ok(format!(
            "已创建 Todo「{title}」（{id}）{relation}它不会自动开始，等用户安排。"
        ))
    }

    fn link_pull_request(&self, args: &Value) -> Result<String, RpcFailure> {
        let mut params = json!({"sessionId": self.session_id});
        if let Some(url) = args.get("url").and_then(Value::as_str) {
            params["url"] = json!(url);
        }
        if let Some(repo) = args.get("repo").and_then(Value::as_str) {
            params["repo"] = json!(repo);
        }
        if let Some(number) = args.get("number").and_then(Value::as_u64) {
            params["number"] = json!(number);
        }
        let link = self.rpc("pullRequest.link", params)?;
        let number = link.get("number").and_then(Value::as_u64).unwrap_or(0);
        Ok(format!(
            "已把 PR #{number} 记在这个 Todo 上。CI 失败、review 要求修改或合并时，我会回到这段对话。"
        ))
    }

    fn rpc(&self, method: &str, params: Value) -> Result<Value, RpcFailure> {
        self.rpc_with_timeout(method, params, READ_TIMEOUT)
    }

    fn rpc_with_timeout(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, RpcFailure> {
        let body = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": method,
            "params": params,
        })
        .to_string();
        let response = self
            .post(&body, timeout)
            .map_err(|error| RpcFailure::Daemon(format!("无法连接 Agenta 守护进程：{error}")))?;
        let (status, body) = response;
        let value: Value = serde_json::from_slice(&body)
            .map_err(|error| RpcFailure::Daemon(format!("守护进程返回了无效响应：{error}")))?;
        // The daemon always includes `error`, as `null` on success.
        if let Some(error) = value.get("error").filter(|error| !error.is_null()) {
            let code = error.get("code").and_then(Value::as_i64).unwrap_or(0);
            let message = error
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("调用失败");
            return Err(RpcFailure::DaemonRpc(code, message.to_string()));
        }
        if !(200..300).contains(&status) {
            return Err(RpcFailure::Daemon(format!("守护进程返回 HTTP {status}")));
        }
        Ok(value.get("result").cloned().unwrap_or(Value::Null))
    }

    fn post(&self, body: &str, timeout: Duration) -> io::Result<(u16, Vec<u8>)> {
        let mut stream = TcpStream::connect_timeout(&self.addr, CONNECT_TIMEOUT)?;
        stream.set_read_timeout(Some(timeout))?;
        stream.set_write_timeout(Some(CONNECT_TIMEOUT))?;
        let request = format!(
            "POST /rpc HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            self.token,
            body.len(),
            body
        );
        stream.write_all(request.as_bytes())?;
        stream.flush()?;
        read_http(&mut stream)
    }
}

/// One line the lead can act on: state, owner, and the member's conclusion.
fn describe_steer(delegation: &Value) -> String {
    let agent = delegation["agentName"].as_str().unwrap_or("成员");
    match delegation["steerStatus"].as_str() {
        Some("paused") if delegation["sessionStatus"] == "interrupted" => format!(
            "{agent} 的会话已中断，队列保持暂停，补充说明尚未发送。请用户手动恢复，或改用 cancel_delegation / delegate(replaces_assignment_id=...)；无需重复提交。"
        ),
        Some("paused") => format!(
            "{agent} 的消息队列已暂停。补充说明已保留，尚未发送。成员意外失败时可用 resume_failed=true 重试；中断时请用户恢复，或用 cancel_delegation / delegate(replaces_assignment_id=...)。无需重复提交。"
        ),
        Some("queued") => format!("给 {agent} 的补充说明已排队，尚未发送。"),
        Some("sending") => format!("正在向 {agent} 发送补充说明，尚未确认送达。"),
        _ => format!("已提交给 {agent} 的补充说明，无法确认发送状态。请查看成员会话，无需重复提交。"),
    }
}

// Some ACP clients encode the nested action as a JSON string. Only adapt the
// exact local review request. Never coerce a malformed external write.
fn approval_action(action: &Value) -> Result<Value, RpcFailure> {
    if action.is_object() {
        return Ok(action.clone());
    }
    let complete = json!({"kind":"todoComplete"});
    if action
        .as_str()
        .and_then(|s| serde_json::from_str::<Value>(s).ok())
        .as_ref()
        == Some(&complete)
    {
        return Ok(complete);
    }
    Err(RpcFailure::Protocol(-32602, "action 必须是审批对象".into()))
}

fn describe(delegation: &Value) -> String {
    describe_with_preview(delegation, false)
}

fn describe_with_preview(delegation: &Value, preview: bool) -> String {
    let agent = delegation["agentName"].as_str().unwrap_or("未分配");
    let session = delegation["sessionId"].as_str().filter(|id| !id.is_empty());
    let session_status = delegation["sessionStatus"].as_str().unwrap_or("未知");
    let mut execution = String::new();
    for (field, label) in [("sessionRuntime", "runtime"), ("sessionModel", "model")] {
        if let Some(value) = delegation[field]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            execution.push_str(&format!(" · {label}={value}"));
        }
    }
    if let Some(time) = delegation["lastReplyAt"]
        .as_str()
        .and_then(|s| s.get(11..19))
    {
        execution.push_str(&format!(" · 最近回复 {time} UTC"));
    }
    if let Some(seq) = delegation["lastReplySeq"].as_i64() {
        execution.push_str(&format!(" · seq={seq}"));
    }
    let assignment = &delegation["assignment"];
    let todo = &delegation["todo"];
    // A shared Todo's title, progress and acceptance belong to the lead.
    let (mut text, report) = if assignment.is_object() {
        let title = assignment["title"].as_str().unwrap_or("(未命名分工)");
        let status = delegation_query::member_status(delegation);
        let report = &assignment["progress"];
        let mut text = format!("- [{status}] {title} · {agent}");
        if let Some(history) = delegation["assignmentHistory"]
            .as_array()
            .filter(|history| !history.is_empty())
        {
            text.push_str(&format!("（含此前 {} 轮历史分工）", history.len()));
        }
        if let Some(id) = session {
            text.push_str(&format!(
                " · assignment_id={id}\n  会话：{session_status}{execution}"
            ));
        }
        if let Some(percent) = report["percent"].as_i64() {
            text.push_str(&format!("\n  成员进度：{percent}%"));
        }
        if let Some(reason) = assignment["cancelReason"]
            .as_str()
            .map(str::trim)
            .filter(|reason| !reason.is_empty())
        {
            text.push_str(&format!("\n  取消原因：{reason}"));
        }
        if let Some(superseded) = assignment["supersededBySessionId"]
            .as_str()
            .map(str::trim)
            .filter(|id| !id.is_empty())
        {
            text.push_str(&format!("\n  已改派至：{superseded}"));
        }
        // When the lead omits a note the daemon copies the member's last reply.
        if let Some(note) = assignment["note"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty() && Some(*s) != delegation["lastMessage"].as_str())
        {
            text.push_str(&format!("\n  采纳说明：{note}"));
        }
        (text, report)
    } else {
        let title = todo["title"].as_str().unwrap_or("(无标题)");
        let status = todo["status"].as_str().map(status_label).unwrap_or("未知");
        let progress = todo["progress"].as_i64().unwrap_or(0);
        let mut text = format!("- [{status} {progress}%] {title} · {agent}");
        if let Some(id) = todo["id"].as_str() {
            text.push_str(&format!(" · Todo ID: {id}"));
        }
        if let Some(id) = session {
            text.push_str(&format!("\n  会话：{session_status} · ID: {id}{execution}"));
        }
        (text, &todo["progressReport"])
    };
    if session.is_none() {
        text.push_str("\n  暂无可用会话");
    }
    if let Some(pending) = delegation.get("pendingApproval").and_then(Value::as_str) {
        text.push_str(&format!("\n  等待批准：{pending}"));
    }
    if let Some(summary) = report["summary"]
        .as_str()
        .map(str::trim)
        .filter(|summary| !summary.is_empty())
    {
        text.push_str(&format!("\n  进展说明：{summary}"));
    }
    if !assignment.is_object() {
        if let Some(reason) = todo["needsMeReason"]
            .as_str()
            .filter(|r| !r.trim().is_empty())
        {
            text.push_str(&format!("\n  阻塞原因：{reason}"));
        }
    }
    if let Some(message) = delegation.get("lastMessage").and_then(Value::as_str) {
        let id = if assignment.is_object() {
            session
        } else {
            todo["id"].as_str()
        };
        let next = delegation["nextMessageOffset"].as_u64();
        if preview {
            text.push_str(&format!("\n  最近结论：{message:.300}"));
            if let Some(id) = id.filter(|_| next.is_some() || message.chars().nth(300).is_some()) {
                text.push_str(&format!(
                    "\n  回复未完，用 check_delegations(assignment_id={id}) 查看完整回复"
                ));
            }
        } else {
            text.push_str(&format!("\n  最近结论：{message}"));
            if let (Some(id), Some(offset)) = (id, next) {
                text.push_str(&format!("\n  回复未完。用 check_delegations(assignment_id={id}, message_offset={offset}) 继续读取，无需成员重发。"));
            }
        }
    }
    if preview {
        return text;
    }
    if let Some(branch) = delegation
        .get("branch")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|branch| !branch.is_empty())
    {
        text.push_str(&format!("\n  分支：{branch}"));
    }
    if let Some(worktree) = delegation
        .get("worktreePath")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|path| !path.is_empty())
    {
        text.push_str(&format!("\n  工作树：{worktree}"));
    }
    text
}

fn status_label(status: &str) -> &'static str {
    match status {
        "unscheduled" => "未安排",
        "ready" => "待开始",
        "in_progress" => "进行中",
        "needs_me" => "需要我",
        "blocked" => "阻塞",
        "done" => "已完成",
        _ => "未知",
    }
}

fn string_arg(args: &Value, key: &str) -> Result<String, RpcFailure> {
    args.get(key)
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| RpcFailure::Protocol(-32602, format!("missing {key}")))
}

fn optional_id_arg<'a>(args: &'a Value, key: &str) -> Result<Option<&'a str>, RpcFailure> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => value
            .as_str()
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(Some)
            .ok_or_else(|| RpcFailure::Protocol(-32602, format!("{key} 必须是非空字符串"))),
    }
}

fn bool_arg(args: &Value, key: &str, default: bool) -> Result<bool, RpcFailure> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(default),
        Some(value) => value
            .as_bool()
            .ok_or_else(|| RpcFailure::Protocol(-32602, format!("{key} 必须是布尔值"))),
    }
}

fn check_handoff_args(args: &Value, allowed: &[&str]) -> Result<(), RpcFailure> {
    let object = args
        .as_object()
        .ok_or_else(|| RpcFailure::Protocol(-32602, "arguments must be an object".into()))?;
    if object.keys().any(|key| !allowed.contains(&key.as_str())) {
        return Err(RpcFailure::Protocol(
            -32602,
            "unexpected argument for session-bound tool".into(),
        ));
    }
    Ok(())
}

fn read_http(stream: &mut TcpStream) -> io::Result<(u16, Vec<u8>)> {
    parse_http(stream)
}

fn parse_http<R: Read>(stream: &mut R) -> io::Result<(u16, Vec<u8>)> {
    let mut reader = Reader::new(stream);
    let head = reader.until(b"\r\n\r\n")?;
    let head = String::from_utf8_lossy(&head).to_string();
    let mut lines = head.split("\r\n");
    let status = lines
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "invalid status line"))?;
    let mut length = None;
    let mut chunked = false;
    for line in lines {
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        let value = value.trim();
        if name.eq_ignore_ascii_case("content-length") {
            length = value.parse::<usize>().ok();
        } else if name.eq_ignore_ascii_case("transfer-encoding")
            && value.eq_ignore_ascii_case("chunked")
        {
            chunked = true;
        }
    }
    let body = if chunked {
        reader.chunked()?
    } else {
        reader.exact(length.unwrap_or(0))?
    };
    Ok((status, body))
}

struct Reader<'a, R: Read> {
    stream: &'a mut R,
    buf: Vec<u8>,
}

impl<'a, R: Read> Reader<'a, R> {
    fn new(stream: &'a mut R) -> Self {
        Self {
            stream,
            buf: Vec::new(),
        }
    }

    fn fill(&mut self) -> io::Result<usize> {
        let mut chunk = [0u8; 8192];
        let read = self.stream.read(&mut chunk)?;
        self.buf.extend_from_slice(&chunk[..read]);
        Ok(read)
    }

    fn until(&mut self, needle: &[u8]) -> io::Result<Vec<u8>> {
        loop {
            if let Some(index) = find(&self.buf, needle) {
                let head = self.buf[..index].to_vec();
                self.buf.drain(..index + needle.len());
                return Ok(head);
            }
            if self.fill()? == 0 {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "connection closed before headers",
                ));
            }
        }
    }

    fn exact(&mut self, length: usize) -> io::Result<Vec<u8>> {
        while self.buf.len() < length {
            if self.fill()? == 0 {
                break;
            }
        }
        Ok(self.buf.drain(..length.min(self.buf.len())).collect())
    }

    fn line(&mut self) -> io::Result<String> {
        let line = self.until(b"\r\n")?;
        Ok(String::from_utf8_lossy(&line).to_string())
    }

    fn chunked(&mut self) -> io::Result<Vec<u8>> {
        let mut body = Vec::new();
        loop {
            let size = self.line()?;
            let size = size.split(';').next().unwrap_or_default().trim();
            let size = usize::from_str_radix(size, 16)
                .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "invalid chunk size"))?;
            if size == 0 {
                // Consume the trailer section so the connection can close cleanly.
                while !self.line()?.is_empty() {}
                return Ok(body);
            }
            body.extend_from_slice(&self.exact(size)?);
            let _ = self.line()?;
        }
    }
}

fn one_line_excerpt(content: &str, max_chars: usize) -> String {
    let collapsed = content.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return "（无正文）".to_string();
    }
    match collapsed.char_indices().nth(max_chars) {
        Some((index, _)) => format!("{}…", collapsed[..index].trim_end()),
        None => collapsed,
    }
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

fn is_leader_tool(name: &str) -> bool {
    LEADER_TOOLS.contains(&name)
}

fn ask_user_description(profile: &McpToolProfile) -> String {
    let timeout = profile.await_timeout_seconds();
    if profile.native_async_question {
        format!(
            "向用户提问并持久保存到「需要我」。仅用于需要持久挂单到 Todo「需要我」队列（跨会话/离线待办）的场景；会话内实时提问请直接使用运行时原生异步提问工具，不要用 ask_user(mode=continue) 替代原生提问。await 在当前工具调用中等待答复（最多 {timeout} 秒）。若返回保存回执，答复会由 Agenta 送回原会话，重启后仍可处理。"
        )
    } else if profile.native_blocking_question {
        format!(
            "向用户提问并持久保存到「需要我」。边干活边留单用 mode=continue；必须暂停等待答复时优先使用运行时原生提问工具，禁止用普通文本提问替代。await 在当前工具调用中等待答复（最多 {timeout} 秒）。若返回保存回执，答复会由 Agenta 送回原会话，重启后仍可处理。"
        )
    } else {
        format!(
            "向用户提问并持久保存到「需要我」。continue（默认）立即返回，适合后台或可继续做其他工作的提问；可并行 mode=continue，否则 mode=await。await 在当前工具调用中等待答复（最多 {timeout} 秒）。若返回保存回执，答复会由 Agenta 送回原会话，重启后仍可处理。禁止用普通文本提问替代。"
        )
    }
}

fn schedule_followup_description(profile: &McpToolProfile) -> String {
    let mut description = String::from(
        "为当前 Todo 安排一次跨回合/跨重启的自动跟进。适合较长时间等待（如 30 分钟以上、跨天或等外部回复）。",
    );
    if profile.native_schedule {
        description.push_str("短时等待优先用原生 schedule 保持运行态；");
    }
    description.push_str(
        "调用 schedule_followup 后会先结束当前回合，到点入队，原会话空闲且没有阻塞时派发。再次调用只替换同一会话未到期的跟进。",
    );
    description
}

fn tools(profile: &McpToolProfile) -> Value {
    let assignment_id = json!({
        "type": "string", "minLength": 1,
        "description": "分工 ID，即 delegate 或 check_delegations 返回的成员会话 ID。不要传共享 Todo ID。"
    });
    let todo_id = json!({
        "type": "string", "minLength": 1,
        "description": "兼容旧版委派，填写旧子 Todo ID。与 assignment_id 二选一。"
    });
    let ask_user_description = ask_user_description(profile);
    let schedule_followup_description = schedule_followup_description(profile);
    json!([
        {
            "name": "get_todo_context",
            "description": "读取当前 Todo 的最新目标、完成标准、状态和已授权执行地址。首轮已附带 Todo 背景，无需起手或短时续跑重复调用；仅在用户编辑了 Todo、长时间恢复需核对最新要求，或组长需从 groupMemberDetails 查看成员 agentId、职责和默认模型时调用。成员只执行组长分配给自己的部分。",
            "inputSchema": {"type": "object", "properties": {}, "additionalProperties": false}
        },
        {
            "name": "ask_user",
            "description": ask_user_description,
            "inputSchema": {
                "type": "object",
                "properties": {
                    "question": {"type": "string", "minLength": 1, "maxLength": 4000},
                    "mode": {"type": "string", "enum": ["continue", "await"], "default": "continue"}
                },
                "required": ["question"], "additionalProperties": false
            }
        },
        {
            "name": "schedule_followup",
            "description": schedule_followup_description,
            "inputSchema": {
                "type": "object",
                "properties": {
                    "delay_seconds": {"type": "integer", "minimum": 10, "maximum": 2592000, "description": "多少秒后跟进，例如 1800 表示 30 分钟后；至少 10 秒，最多 30 天"},
                    "at": {"type": "string", "description": "绝对时间（RFC3339），与 delay_seconds 二选一；同样限制在 10 秒到 30 天之间"},
                    "prompt": {"type": "string", "description": "到点时发给自己的指令：要检查什么、做到什么程度"}
                },
                "required": ["prompt"]
            }
        },
        {
            "name": "cancel_followup",
            "description": "取消这段对话为当前 Todo 安排的跟进。",
            "inputSchema": {"type": "object", "properties": {}}
        },
        {
            "name": "recall",
            "description": "只读检索用户记下的记忆（全局公共、当前项目、本 Todo）。返回 id、标题、路径与摘要片段，不返回完整正文；需要详情时优先直接读取 path，沙箱受限时调用 read_memory(id)。常驻规则已在首轮注入，仅在用户新增或修改了记忆、需要按关键词检索更多条目或上下文缺失背景时调用。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": {"type": "string", "description": "关键词；留空返回最近的记忆"},
                    "scope": {"type": "string", "enum": ["global", "project", "todo"]},
                    "limit": {"type": "integer", "minimum": 1, "maximum": 50}
                }
            }
        },
        {
            "name": "read_memory",
            "description": "按 id 只读打开当前会话可见的一条记忆完整正文。用于记忆目录索引或 recall 摘要指向的参考资料，尤其是在严格沙箱中无法直接读取 path 文件时；只能读取全局（受继承开关限制）、当前项目与本 Todo 的记忆。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": {"type": "string", "minLength": 1, "description": "记忆 id，来自记忆目录索引或 recall 返回的摘要"}
                },
                "required": ["id"], "additionalProperties": false
            }
        },
        {
            "name": "request_approval",
            "description": "提交 Todo 验收、回复飞书或评论 GitHub PR。成员分工会话不能提交 todoComplete，请直接回复组长。主会话提交验收时，用 Markdown 在 detail 中简述实际结果、关键验证证据和限制。长报告或交付文件放在本会话工作目录，并用相对路径链接，例如 [验收报告](reports/acceptance.md)，用户可在概览打开。飞书群触发的 Todo 由主会话在工作结束后用 larkReply 提交最终结果，群策略可能直接授权投递。其他动作由用户批准。仍需等待外部结果时，安排跟进。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "title": {"type": "string", "description": "一句话说明要做什么"},
                    "detail": {"type": "string", "description": "为什么需要批准、会改什么"},
                    "action": {
                        "type": "object",
                        "description": "要执行的动作",
                        "properties": {
                            "kind": {"type": "string", "enum": ["todoComplete", "larkReply", "githubComment"]},
                            "text": {"type": "string", "description": "kind=larkReply 时要发送的内容"},
                            "url": {"type": "string", "description": "kind=githubComment 时的 PR 链接，例如 https://github.com/acme/repo/pull/42"},
                            "body": {"type": "string", "description": "kind=githubComment 时要发的评论"}
                        },
                        "required": ["kind"]
                    }
                },
                "required": ["title", "detail", "action"]
            }
        },
        {
            "name": "delegate",
            "description": "组长在同一个 Todo 下为组内成员派发分工。默认复用该成员在同一工作区里空闲且已采纳的会话，旧分工记入会话历史；并行修改或上下文无关的任务传 fresh_session=true 新开会话。成员失败或需要换人重做时，可用 replaces_assignment_id 原子取消旧分工并改派。返回的 assignment_id 是成员会话 ID，用于后续检查、指导、取消和采纳。同时最多保留 6 项未结案的分工。成员不能继续分派。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "agent": {"type": "string", "description": "优先填写 get_todo_context 返回的 groupMemberDetails 中的 agentId，也可填写组内唯一的成员名。同名时必须使用 agentId。"},
                    "title": {"type": "string", "description": "一句话概括这项分工"},
                    "prompt": {"type": "string", "description": "说明分工目标、边界、验证方法和应交给组长的结论"},
                    "notify_lead": {"type": "boolean", "default": true, "description": "成员回复后由 Agenta 在组长原会话自动跟进。已另行安排跟进时可关闭。"},
                    "workspace_id": {"type": "string", "description": "可选，指定当前 Todo 中小组获准使用的工作区，默认沿用组长会话的工作区"},
                    "fresh_session": {"type": "boolean", "default": false, "description": "为 true 时总是新建成员会话。并行修改或与旧分工无关的任务请开启。"},
                    "reuse_session_id": {"type": "string", "description": "可选，指定要复用的成员会话（assignment_id）。默认自动选该成员同一工作区里最近空闲且已采纳的会话。"},
                    "replaces_assignment_id": {"type": "string", "minLength": 1, "description": "可选，要原子替换的未结案分工 ID。校验通过后会取消旧分工并启动新会话，不要同时传 reuse_session_id；校验失败时旧分工不受影响。"}
                },
                "required": ["agent", "title", "prompt"]
            }
        },
        {
            "name": "check_delegations",
            "description": "查看成员分工的实际运行时、模型、状态、分工进度、结论、待审批事项以及采纳、取消或组长接管情况。默认仅列出未结案分工与历史统计；回看历史传 scope=\"recent\"；查看完整回复或续读传 assignment_id（旧版 todo_id），按返回的提示续读，勿要求成员重复提交。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "assignment_id": assignment_id,
                    "todo_id": todo_id,
                    "message_offset": {"type": "integer", "minimum": 0, "description": "仅在指定分工时使用上次返回的后续字符位置。"},
                    "scope": {
                        "type": "string",
                        "enum": ["open", "recent", "all"],
                        "default": "open",
                        "description": "查询范围：open（默认，仅看未结案分工及历史计数）、recent（未结案 + 最近已结案摘要）、all（最多 50 条已结案摘要）。传 assignment_id 时忽略。"
                    },
                    "limit": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 50,
                        "default": 10,
                        "description": "仅限制历史条目数（1~50）。省略时 recent 返回最多 10 条，all 返回最多 50 条，不影响未结案分工。"
                    }
                }
            }
        },
        {
            "name": "steer_delegation",
            "description": "用 assignment_id 或旧版 todo_id 给成员补充说明或要求修改。成员意外失败（Failed）时传 resume_failed=true 解除暂停并重试；会话中断（Interrupted）时仍保持暂停，请用户恢复或改用 cancel_delegation / delegate(replaces_assignment_id=...)。返回发送中、已排队或队列暂停等状态；队列暂停时不要重复提交。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "assignment_id": assignment_id,
                    "todo_id": todo_id,
                    "message": {"type": "string", "description": "要补充或纠正的内容"},
                    "resume_failed": {"type": "boolean", "default": false, "description": "仅当成员意外失败（Failed）时设为 true 以解除失败暂停并重试。会话中断（Interrupted）时不会自动拉起。"}
                },
                "required": ["message"]
            }
        },
        {
            "name": "link_pull_request",
            "description": "把刚创建或已经存在的 GitHub PR 记在当前 Todo 上。之后 CI 失败、review 要求修改或 PR 合并时，Agenta 会回到这段对话提醒你。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "url": {"type": "string", "description": "PR 链接，例如 https://github.com/acme/agenta/pull/42"},
                    "repo": {"type": "string", "description": "owner/repo；没有链接时和 number 一起给"},
                    "number": {"type": "integer", "description": "PR 编号"}
                }
            }
        },
        {
            "name": "register_artifact",
            "description": "把本会话生成的报告、图表或交付文件显式登记为当前 Todo 的交付物，显示在产物栏。仅登记当前会话工作目录内真实存在的文件；path 用相对工作目录的路径，可选 title 用简短中文标题。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": {"type": "string", "minLength": 1, "description": "相对当前会话工作目录的文件路径，例如 reports/REPORT.md"},
                    "title": {"type": "string", "description": "可选，产物栏显示的中文标题"}
                },
                "required": ["path"]
            }
        },
        {
            "name": "create_todo",
            "description": "把工作过程中发现、但不属于当前 Todo 的事记成一个新 Todo，归到当前 Todo 的组里。它不会自动开始，由用户安排。不要用它拆解当前 Todo 的步骤，也不要一次创建很多。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "title": {"type": "string", "description": "一句话说清要做什么"},
                    "detail": {"type": "string", "description": "为什么需要它、从哪里发现的"},
                    "due_at": {"type": "string", "description": "可选的截止时间，ISO 8601"}
                },
                "required": ["title"]
            }
        },
        {
            "name": "accept_delegation",
            "description": "组长先用 check_delegations 核实结果，再通过 assignment_id 采纳分工。旧委派用 todo_id 验收子任务。采纳不会完成主 Todo，汇总验证后须单独提交主 Todo 验收。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "assignment_id": assignment_id,
                    "todo_id": todo_id,
                    "note": {"type": "string", "description": "你验证了什么、结论是什么"}
                }
            }
        },
        {
            "name": "cancel_delegation",
            "description": "组长取消尚未结案的分工，或接管后由组长自行完成。取消会停止活跃成员进程、清理待发消息与待审批动作、释放未结案名额并解除主 Todo 验收拦截；不会删除历史记录。仅组长可用。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "assignment_id": assignment_id,
                    "todo_id": todo_id,
                    "reason": {"type": "string", "minLength": 1, "maxLength": 500, "description": "取消或接管原因，1 到 500 个字符"},
                    "taken_over": {"type": "boolean", "default": false, "description": "为 true 表示由组长接管并自行完成该分工；默认仅取消。"}
                },
                "required": ["reason"]
            }
        }
    ])
}

fn scoped_tools(profile: &McpToolProfile) -> Value {
    let mut tools = tools(profile);
    if let Some(items) = tools.as_array_mut() {
        items.retain(|tool| profile.shows_tool(tool["name"].as_str().unwrap_or_default()));
    }
    tools
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_only_a_stringified_local_completion_request() {
        let action = json!({"kind":"todoComplete"});
        assert_eq!(approval_action(&action).unwrap(), action);
        assert_eq!(approval_action(&json!(action.to_string())).unwrap(), action);
        for bad in [
            "not json",
            r#"{"kind":"larkReply"}"#,
            r#"{"kind":"todoComplete","extra":1}"#,
        ] {
            assert!(approval_action(&json!(bad)).is_err());
        }
        let item = json!({"sessionId":"dsh-worker","assignment":{"title":"测试"},
            "lastMessage":"前半段","nextMessageOffset":1200});
        assert!(describe(&item).contains("assignment_id=dsh-worker, message_offset=1200"));
    }

    #[test]
    fn delegation_summary_keeps_member_progress_separate_from_the_shared_todo() {
        let mut item = json!({
            "todo": {
                "title": "Overall goal", "id": "shared-id", "status": "in_progress",
                "progress": 90, "progressReport": {"summary": "Lead report"}
            },
            "sessionId": "worker-session", "sessionStatus": "running", "agentName": "Worker",
            "assignment": {"title": "Audit", "acceptedAt": null, "progress": null}
        });
        let text = describe(&item);
        assert!(text.contains("[未采纳] Audit") && text.contains("assignment_id=worker-session"));
        assert!(!text.contains("runtime=") && !text.contains("model="));
        for parent_field in ["Overall goal", "shared-id", "90%", "Lead report"] {
            assert!(!text.contains(parent_field));
        }
        item["assignment"]["progress"] = json!({"percent": 70, "summary": "Reviewed inputs"});
        item["sessionRuntime"] = json!("codex");
        item["sessionModel"] = json!("audit-model");
        item["assignment"]["acceptedAt"] = json!("2026-01-01T00:00:00Z");
        item["assignment"]["note"] = json!("Validated");
        item["lastMessage"] = json!("No regressions");
        let text = describe(&item);
        assert!(text.contains("[已采纳] Audit") && text.contains("成员进度：70%"));
        assert!(text.contains("runtime=codex · model=audit-model"));
        assert!(text.contains("Reviewed inputs"));
        assert!(text.contains("Validated") && text.contains("No regressions"));
    }

    #[test]
    fn delegation_tools_accept_both_ids_and_reject_ambiguous_targets() {
        let bridge = Bridge {
            session_id: "leader".into(),
            token: "test".into(),
            addr: "127.0.0.1:0".parse().unwrap(),
            profile: McpToolProfile::todo(false),
        };
        let schemas = tools(&McpToolProfile::todo(false));
        for name in [
            "check_delegations",
            "steer_delegation",
            "accept_delegation",
            "cancel_delegation",
        ] {
            let tool = schemas
                .as_array()
                .unwrap()
                .iter()
                .find(|t| t["name"] == name)
                .unwrap();
            for key in ["assignment_id", "todo_id"] {
                assert_eq!(tool["inputSchema"]["properties"][key]["type"], "string");
                let args = json!({key: " target ", "sessionId": "spoof"});
                let params = bridge
                    .delegation_params(&args, name != "check_delegations")
                    .ok()
                    .unwrap();
                assert_eq!(
                    params,
                    json!({"sessionId": "leader", "assignmentId": "target"})
                );
            }
        }
        let delegate = schemas
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["name"] == "delegate")
            .unwrap();
        assert_eq!(
            delegate["inputSchema"]["properties"]["replaces_assignment_id"]["type"],
            "string"
        );
        let steer = schemas
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["name"] == "steer_delegation")
            .unwrap();
        assert_eq!(
            steer["inputSchema"]["properties"]["resume_failed"]["type"],
            "boolean"
        );
        let cancel = schemas
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["name"] == "cancel_delegation")
            .unwrap();
        assert_eq!(
            cancel["inputSchema"]["properties"]["reason"]["maxLength"],
            500
        );
        assert_eq!(
            cancel["inputSchema"]["properties"]["taken_over"]["type"],
            "boolean"
        );
        assert_eq!(
            bridge.delegation_params(&json!({}), false).ok().unwrap(),
            json!({"sessionId": "leader"})
        );
        for (name, args) in [
            ("steer_delegation", json!({"message": "Review"})),
            ("accept_delegation", json!({})),
            ("check_delegations", json!({"assignment_id":" "})),
            ("cancel_delegation", json!({"assignment_id":"member"})),
            (
                "cancel_delegation",
                json!({"assignment_id":"member", "reason":"   "}),
            ),
            (
                "cancel_delegation",
                json!({"assignment_id":"member", "reason":"x".repeat(501)}),
            ),
            (
                "cancel_delegation",
                json!({"assignment_id":"member", "reason":"原因", "taken_over":"yes"}),
            ),
            (
                "steer_delegation",
                json!({"assignment_id":"member", "message":"Review", "resume_failed":"yes"}),
            ),
            (
                "delegate",
                json!({
                    "agent":"QA", "title":"Verify", "prompt":"Test",
                    "replaces_assignment_id":" "
                }),
            ),
            (
                "accept_delegation",
                json!({"assignment_id":"member", "todo_id":"other"}),
            ),
        ] {
            assert!(matches!(
                bridge.call_tool(json!({"name": name, "arguments": args})),
                Err(RpcFailure::Protocol(-32602, _))
            ));
        }
    }

    #[test]
    fn delegation_steer_reports_queue_state_without_claiming_delivery() {
        let mut delegation = json!({"agentName": "小查", "sessionStatus": "waiting_input"});
        assert!(describe_steer(&delegation).contains("无法确认发送状态"));
        for (status, expected) in [
            ("paused", "队列已暂停"),
            ("queued", "已排队"),
            ("sending", "尚未确认送达"),
            ("unknown", "无法确认发送状态"),
        ] {
            delegation["steerStatus"] = json!(status);
            let receipt = describe_steer(&delegation);
            assert!(receipt.contains("小查") && receipt.contains(expected));
        }
        delegation["steerStatus"] = json!("paused");
        assert!(describe_steer(&delegation).contains("resume_failed=true"));
        delegation["sessionStatus"] = json!("interrupted");
        let interrupted = describe_steer(&delegation);
        assert!(interrupted.contains("会话已中断"));
        assert!(interrupted.contains("cancel_delegation"));
        assert!(interrupted.contains("replaces_assignment_id"));
        assert!(interrupted.contains("无需重复提交"));
    }

    #[test]
    fn delegation_summary_marks_cancelled_taken_over_and_replacement() {
        let mut item = json!({
            "agentName": "QA",
            "sessionId": "worker",
            "sessionStatus": "failed",
            "todo": {"id": "shared", "title": "Release"},
            "assignment": {
                "title": "Verify",
                "acceptedAt": null,
                "cancelledAt": "2026-12-18T00:00:00Z",
                "cancelReason": "  模型持续满载 ",
                "takenOverByLead": false,
                "supersededBySessionId": "new-worker"
            }
        });
        let text = describe(&item);
        assert!(text.contains("[已取消] Verify · QA"));
        assert!(text.contains("取消原因：模型持续满载"));
        assert!(text.contains("已改派至：new-worker"));

        item["assignment"]["takenOverByLead"] = json!(true);
        item["assignment"]["supersededBySessionId"] = Value::Null;
        let text = describe(&item);
        assert!(text.contains("[组长接管] Verify · QA"));
        assert!(text.contains("取消原因：模型持续满载"));
        assert!(!text.contains("已改派至："));

        item["assignment"]["cancelledAt"] = Value::Null;
        item["assignment"]["acceptedAt"] = json!("2026-12-18T02:00:00Z");
        assert!(describe(&item).contains("[已采纳] Verify · QA"));
    }

    #[test]
    fn delegation_summary_shows_session_state_and_ids_separately_from_todo_progress() {
        let mut delegation = json!({
            "todo": {"id": "child-id", "title": "Review", "status": "in_progress", "progress": 0},
            "agentName": "DSH",
        });
        assert!(describe(&delegation).contains("Todo ID: child-id\n  暂无可用会话"));

        delegation["sessionId"] = json!("dsh-session");
        delegation["sessionRuntime"] = json!("dsh");
        delegation["sessionModel"] = json!("  ");
        for status in ["running", "waiting_approval", "failed", "interrupted"] {
            delegation["sessionStatus"] = json!(status);
            let summary = describe(&delegation);
            assert!(summary.contains("[进行中 0%]"));
            assert!(summary.contains(&format!("会话：{status} · ID: dsh-session")));
            assert!(summary.contains("runtime=dsh") && !summary.contains("model="));
        }

        delegation["sessionStatus"] = json!("waiting_input");
        delegation["sessionModel"] = json!("flash");
        delegation["pendingApproval"] = json!("Review the result");
        assert!(describe(&delegation).contains("等待批准：Review the result"));
        delegation["todo"]["status"] = json!("done");
        delegation["todo"]["progress"] = json!(100);
        delegation["pendingApproval"] = Value::Null;
        let summary = describe(&delegation);
        assert!(summary.contains("[已完成 100%]"));
        assert!(summary.contains("会话：waiting_input · ID: dsh-session"));
        assert!(summary.contains("runtime=dsh · model=flash"));
    }

    #[test]
    fn delegation_summary_shows_progress_branch_and_worktree_only_when_present() {
        let mut delegation = json!({
            "todo": {
                "id": "child-id",
                "title": "Review",
                "status": "in_progress",
                "progress": 40,
                "progressReport": {"percent": 40, "summary": "  已复现，定位到前缀缓存  "},
            },
            "agentName": "小查",
            "branch": "  agenta/check-rate  ",
            "worktreePath": "  /tmp/agenta/worktrees/check-rate  ",
        });
        let summary = describe(&delegation);
        assert!(summary
            .lines()
            .any(|line| line == "  进展说明：已复现，定位到前缀缓存"));
        assert!(summary
            .lines()
            .any(|line| line == "  分支：agenta/check-rate"));
        assert!(summary
            .lines()
            .any(|line| line == "  工作树：/tmp/agenta/worktrees/check-rate"));

        delegation["todo"]["progressReport"]["summary"] = json!("   ");
        delegation["branch"] = json!("");
        delegation["worktreePath"] = Value::Null;
        let summary = describe(&delegation);
        assert!(!summary.contains("进展说明："));
        assert!(!summary.contains("分支："));
        assert!(!summary.contains("工作树："));
    }

    #[test]
    fn tools_are_well_formed() {
        let tools = tools(&McpToolProfile::todo(false));
        let tools = tools.as_array().unwrap();
        assert_eq!(tools.len(), 15);
        assert!(!tools
            .iter()
            .any(|tool| tool.get("name").and_then(Value::as_str) == Some("remember")));
        let register = tools
            .iter()
            .find(|tool| tool.get("name").and_then(Value::as_str) == Some("register_artifact"))
            .expect("register_artifact tool");
        assert_eq!(register["inputSchema"]["required"], json!(["path"]));
        assert_eq!(
            register["inputSchema"]["properties"]["title"]["type"],
            "string"
        );
        assert!(!tools
            .iter()
            .any(|tool| tool.get("name").and_then(Value::as_str) == Some("report_progress")));
        let recall = tools
            .iter()
            .find(|tool| tool.get("name").and_then(Value::as_str) == Some("recall"))
            .expect("recall tool");
        assert_eq!(
            recall["inputSchema"]["properties"]["scope"]["enum"],
            json!(["global", "project", "todo"])
        );
        let read_memory = tools
            .iter()
            .find(|tool| tool.get("name").and_then(Value::as_str) == Some("read_memory"))
            .expect("read_memory tool");
        assert_eq!(read_memory["inputSchema"]["required"], json!(["id"]));
        assert_eq!(
            read_memory["inputSchema"]["properties"]["id"]["type"],
            "string"
        );
        for tool in tools {
            assert!(tool.get("name").and_then(Value::as_str).is_some());
            assert!(tool
                .get("inputSchema")
                .and_then(|schema| schema.get("type"))
                .is_some());
        }
    }

    #[test]
    fn member_tool_list_hides_only_leader_tools() {
        let member: std::collections::BTreeSet<_> = scoped_tools(&McpToolProfile::todo(true))
            .as_array()
            .unwrap()
            .iter()
            .map(|tool| tool["name"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(member.len(), 10);
        for name in LEADER_TOOLS {
            assert!(!member.contains(name), "member saw leader tool {name}");
        }
        for name in [
            "get_todo_context",
            "ask_user",
            "schedule_followup",
            "cancel_followup",
            "recall",
            "read_memory",
            "request_approval",
            "link_pull_request",
            "register_artifact",
            "create_todo",
        ] {
            assert!(member.contains(name), "member lost shared tool {name}");
        }
        assert_eq!(
            scoped_tools(&McpToolProfile::todo(false))
                .as_array()
                .unwrap()
                .len(),
            15
        );
    }

    fn tool_by_name<'a>(tools: &'a Value, name: &str) -> &'a Value {
        tools
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool.get("name").and_then(Value::as_str) == Some(name))
            .unwrap_or_else(|| panic!("missing tool {name}"))
    }

    fn tool_names(tools: &Value) -> Vec<String> {
        tools
            .as_array()
            .unwrap()
            .iter()
            .map(|tool| tool["name"].as_str().unwrap().to_owned())
            .collect()
    }

    fn codex_profile() -> McpToolProfile {
        McpToolProfile {
            native_async_question: true,
            native_blocking_question: true,
            supports_long_mcp_tool_timeout: true,
            ..McpToolProfile::todo(false)
        }
    }

    fn blocking_profile(native_schedule: bool) -> McpToolProfile {
        McpToolProfile {
            native_blocking_question: true,
            native_schedule,
            ..McpToolProfile::todo(false)
        }
    }

    #[test]
    fn todo_tool_descriptions_follow_runtime_capabilities_without_crosstalk() {
        let codex = scoped_tools(&codex_profile());
        assert_eq!(codex.as_array().unwrap().len(), 15);
        let ask = tool_by_name(&codex, "ask_user")["description"]
            .as_str()
            .unwrap();
        assert!(ask.contains("仅用于需要持久挂单到 Todo「需要我」队列（跨会话/离线待办）的场景"));
        assert!(ask.contains("会话内实时提问请直接使用运行时原生异步提问工具"));
        assert!(ask.contains("不要用 ask_user(mode=continue) 替代原生提问"));
        assert!(ask.contains("最多 120 秒"));
        assert!(!ask.contains("45 秒") && !ask.contains("ACP") && !ask.contains("Codex"));
        let schedule = tool_by_name(&codex, "schedule_followup")["description"]
            .as_str()
            .unwrap();
        assert!(schedule.contains("跨回合/跨重启"));
        assert!(
            !schedule.contains("原生")
                && !schedule.contains("`schedule`")
                && !schedule.contains("会中")
        );

        let antigravity = scoped_tools(&blocking_profile(true));
        assert_eq!(antigravity.as_array().unwrap().len(), 15);
        let ask = tool_by_name(&antigravity, "ask_user")["description"]
            .as_str()
            .unwrap();
        assert!(ask.contains("边干活边留单用 mode=continue"));
        assert!(ask.contains("必须暂停等待答复时优先使用运行时原生提问工具"));
        assert!(ask.contains("最多 45 秒"));
        assert!(!ask.contains("120 秒") && !ask.contains("ACP") && !ask.contains("Codex"));
        let schedule = tool_by_name(&antigravity, "schedule_followup")["description"]
            .as_str()
            .unwrap();
        assert!(schedule.contains("短时等待优先用原生 schedule"));

        let claude = scoped_tools(&blocking_profile(false));
        assert_eq!(claude.as_array().unwrap().len(), 15);
        assert!(tool_by_name(&claude, "ask_user")["description"]
            .as_str()
            .unwrap()
            .contains("边干活边留单用 mode=continue"));
        let schedule = tool_by_name(&claude, "schedule_followup")["description"]
            .as_str()
            .unwrap();
        assert!(!schedule.contains("原生") && !schedule.contains("`schedule`"));

        let dsh = scoped_tools(&McpToolProfile::todo(false));
        assert_eq!(dsh.as_array().unwrap().len(), 15);
        let ask = tool_by_name(&dsh, "ask_user")["description"]
            .as_str()
            .unwrap();
        assert!(ask.contains("continue（默认）立即返回"));
        assert!(ask.contains("可并行 mode=continue，否则 mode=await"));
        assert!(ask.contains("最多 45 秒"));
        assert!(!ask.contains("120 秒") && !ask.contains("ACP") && !ask.contains("Codex"));
        assert!(!ask.contains("原生提问"));
        let schedule = tool_by_name(&dsh, "schedule_followup")["description"]
            .as_str()
            .unwrap();
        assert!(!schedule.contains("原生") && !schedule.contains("`schedule`"));
    }

    #[test]
    fn standalone_sessions_expose_only_todo_independent_tools() {
        for member in [false, true] {
            let profile = McpToolProfile::standalone(member);
            let tools = scoped_tools(&profile);
            assert_eq!(
                tool_names(&tools),
                vec![
                    "recall".to_string(),
                    "read_memory".to_string(),
                    "register_artifact".to_string(),
                    "create_todo".to_string(),
                ]
            );
            let bridge = Bridge {
                session_id: "solo".into(),
                token: "test".into(),
                addr: "127.0.0.1:0".parse().unwrap(),
                profile,
            };
            for name in TODO_TOOLS {
                let error = match bridge.call_tool(json!({"name": name, "arguments": {}})) {
                    Err(error) => error,
                    Ok(_) => panic!("{name} was not intercepted"),
                };
                let expected = if member && is_leader_tool(name) {
                    "仅组长会话"
                } else {
                    "独立会话不可使用"
                };
                assert!(
                    matches!(&error, RpcFailure::Daemon(message) if message.contains(expected)),
                    "{name} was not intercepted as {expected}: {error:?}"
                );
            }
        }
    }

    #[test]
    fn standalone_session_can_call_generic_tools() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let bridge = Bridge {
            session_id: "solo".into(),
            token: "test".into(),
            addr: listener.local_addr().unwrap(),
            profile: McpToolProfile::standalone(false),
        };
        let server = std::thread::spawn(move || {
            let request = reply_once(&listener, json!([]));
            assert_eq!(request["method"], "memory.recall");
            assert_eq!(request["params"]["sessionId"], "solo");
            let request = reply_once(&listener, json!({"id": "todo-new", "title": "记一下"}));
            assert_eq!(request["method"], "todo.createFromSession");
            assert_eq!(
                request["params"],
                json!({"sessionId": "solo", "title": "记一下"})
            );
        });
        let (recalled, _) = bridge
            .call_tool(json!({"name": "recall", "arguments": {}}))
            .ok()
            .unwrap();
        assert_eq!(recalled["isError"], json!(false));
        let (created, _) = bridge
            .call_tool(json!({"name": "create_todo", "arguments": {"title": "记一下"}}))
            .ok()
            .unwrap();
        assert_eq!(created["isError"], json!(false));
        let text = created["content"][0]["text"].as_str().unwrap();
        assert!(text.contains("todo-new"), "{text}");
        assert!(!text.contains("当前 Todo"), "{text}");
        server.join().unwrap();
    }

    #[test]
    fn tools_list_is_byte_stable_for_a_session_profile() {
        let bridge = Bridge {
            session_id: "stable".into(),
            token: "test".into(),
            addr: "127.0.0.1:0".parse().unwrap(),
            profile: codex_profile(),
        };
        let (first, _) = bridge.handle("tools/list", json!({})).ok().unwrap();
        let first = serde_json::to_string(&first).unwrap();
        for _ in 0..5 {
            let (next, _) = bridge.handle("tools/list", json!({})).ok().unwrap();
            assert_eq!(first, serde_json::to_string(&next).unwrap());
        }
    }

    #[test]
    fn profile_resolution_matches_runtime_json_and_legacy_member_marker() {
        let runtime_json = r#"{"member":false,"has_todo":false,"native_async_question":true,"native_blocking_question":true,"native_schedule":false,"supports_long_mcp_tool_timeout":true}"#;
        let parsed = McpToolProfile::from_json(runtime_json).unwrap();
        assert!(!parsed.member);
        assert!(!parsed.has_todo);
        assert!(parsed.native_async_question);
        assert!(parsed.native_blocking_question);
        assert!(!parsed.native_schedule);
        assert!(parsed.supports_long_mcp_tool_timeout);
        assert!(!parsed.shows_tool("get_todo_context"));
        assert!(parsed.shows_tool("recall"));

        let parsed = McpToolProfile::from_json(
            r#"{"member":false,"has_todo":true,"native_async_question":false,"native_blocking_question":false,"native_schedule":true,"supports_long_mcp_tool_timeout":false}"#,
        )
        .unwrap();
        assert!(!parsed.member && parsed.has_todo && parsed.native_schedule);

        let legacy = McpToolProfile::resolve(None, true);
        assert!(legacy.member && legacy.has_todo);
        assert!(!legacy.native_async_question);
        assert_eq!(legacy.await_timeout_seconds(), 45);
        let malformed = McpToolProfile::resolve(Some("not-json"), false);
        assert_eq!(malformed, McpToolProfile::todo(false));
        let merged = McpToolProfile::resolve(Some(runtime_json), true);
        assert!(merged.member);
        assert!(!merged.has_todo);
    }

    #[test]
    fn member_session_rejects_leader_calls() {
        let bridge = Bridge {
            session_id: "member".into(),
            token: "test".into(),
            addr: "127.0.0.1:0".parse().unwrap(),
            profile: McpToolProfile::todo(true),
        };
        let (listed, _) = bridge.handle("tools/list", json!({})).ok().unwrap();
        assert_eq!(listed["tools"].as_array().unwrap().len(), 10);
        for name in LEADER_TOOLS {
            let error = match bridge.call_tool(json!({"name": name, "arguments": {}})) {
                Err(error) => error,
                Ok(_) => panic!("{name} was not intercepted"),
            };
            assert!(
                matches!(&error, RpcFailure::Daemon(message) if message.contains("仅组长会话")),
                "{name} was not intercepted: {error:?}"
            );
        }
    }

    #[test]
    fn member_session_can_still_call_shared_tools() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let bridge = Bridge {
            session_id: "member".into(),
            token: "test".into(),
            addr: listener.local_addr().unwrap(),
            profile: McpToolProfile::todo(true),
        };
        let server = std::thread::spawn(move || {
            let request = reply_once(&listener, json!({"title": "Shared goal"}));
            assert_eq!(request["method"], "session.getTodoContext");
            assert_eq!(request["params"]["sessionId"], "member");
        });
        let (response, _) = bridge
            .call_tool(json!({"name": "get_todo_context", "arguments": {}}))
            .ok()
            .unwrap();
        assert_eq!(response["isError"], json!(false));
        assert!(response["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("Shared goal"));
        server.join().unwrap();
    }

    #[test]
    fn content_length_bodies_are_read() {
        let raw = b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}";
        let mut cursor = io::Cursor::new(raw.to_vec());
        let (status, body) = parse_http(&mut cursor).unwrap();
        assert_eq!(status, 200);
        assert_eq!(body, b"{}");
    }

    #[test]
    fn chunked_bodies_are_decoded() {
        let raw = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n";
        let mut cursor = io::Cursor::new(raw.to_vec());
        let (status, body) = parse_http(&mut cursor).unwrap();
        assert_eq!(status, 200);
        assert_eq!(body, b"hello world");
    }

    #[test]
    fn missing_arguments_are_protocol_errors() {
        let args = serde_json::Map::new();
        assert!(matches!(
            string_arg(&Value::Object(args), "content"),
            Err(RpcFailure::Protocol(-32602, _))
        ));
    }

    fn reply_once(listener: &std::net::TcpListener, result: Value) -> Value {
        reply_json_once(listener, json!({"result": result, "error": null}))
    }

    fn reply_error_once(listener: &std::net::TcpListener, code: i64, message: &str) -> Value {
        reply_json_once(
            listener,
            json!({
                "result": null,
                "error": {"code": code, "message": message, "data": null}
            }),
        )
    }

    fn reply_json_once(listener: &std::net::TcpListener, response: Value) -> Value {
        let (mut stream, _) = listener.accept().unwrap();
        stream.set_read_timeout(Some(CONNECT_TIMEOUT)).unwrap();
        let mut reader = Reader::new(&mut stream);
        let header = String::from_utf8(reader.until(b"\r\n\r\n").unwrap()).unwrap();
        let length: usize = header
            .lines()
            .find_map(|line| line.strip_prefix("Content-Length: "))
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        let body = serde_json::from_slice(&reader.exact(length).unwrap()).unwrap();
        let payload = response.to_string();
        write!(
            stream,
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{}",
            payload.len(),
            payload
        )
        .unwrap();
        body
    }

    #[test]
    fn delegation_routes_member_sessions_and_legacy_children_through_the_same_rpc() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let bridge = Bridge {
            session_id: "lead".into(),
            token: "test".into(),
            addr: listener.local_addr().unwrap(),
            profile: McpToolProfile::todo(false),
        };
        let server = std::thread::spawn(move || {
            let work = json!({
                "todo": {"id": "shared", "title": "Release"},
                "sessionId": "worker", "agentName": "QA", "assignment": {"title": "Verify"}
            });
            let child = json!({"todo": {"id": "child", "title": "Legacy"}, "sessionId": "old"});
            let request = reply_once(&listener, work.clone());
            assert_eq!(request["method"], "delegation.create");
            assert_eq!(request["params"]["sessionId"], "lead");
            assert!(request["params"].get("replacesAssignmentId").is_none());
            for (method, target, result) in [
                (
                    "delegation.query",
                    "worker",
                    json!({
                        "scope": "open",
                        "items": [work.clone()],
                        "counts": {
                            "open": 1, "accepted": 0, "cancelled": 0,
                            "takenOver": 0, "legacyOpen": 0, "legacyClosed": 0
                        },
                        "hiddenClosed": 0,
                        "hasMoreClosed": false
                    }),
                ),
                (
                    "delegation.steer",
                    "worker",
                    json!({"steerStatus": "paused"}),
                ),
                ("delegation.accept", "worker", work),
                ("delegation.accept", "child", child),
            ] {
                let request = reply_once(&listener, result);
                assert_eq!(request["method"], method);
                assert_eq!(request["params"]["sessionId"], "lead");
                assert_eq!(request["params"]["assignmentId"], target);
                if method == "delegation.query" {
                    assert!(request["params"].get("scope").is_none());
                    assert!(request["params"].get("limit").is_none());
                }
                if method == "delegation.steer" {
                    assert!(request["params"].get("resumeFailed").is_none());
                }
            }
        });
        let call = |name: &str, arguments: Value| {
            let (response, _) = bridge
                .call_tool(json!({"name": name, "arguments": arguments}))
                .ok()
                .unwrap();
            response["content"][0]["text"].as_str().unwrap().to_owned()
        };
        let created = call(
            "delegate",
            json!({"agent": "QA", "title": "Verify", "prompt": "Test"}),
        );
        assert!(created.contains("assignment_id=worker"));
        let id = json!({"assignment_id": "worker"});
        assert!(call("check_delegations", id.clone()).contains("Verify"));
        let steer = json!({"assignment_id": "worker", "message": "Review", "sessionId": "other"});
        assert!(call("steer_delegation", steer).contains("队列已暂停"));
        let adopted = call("accept_delegation", id);
        assert!(adopted.contains("已采纳分工「Verify」") && adopted.contains("单独提交验收"));
        let legacy = call("accept_delegation", json!({"todo_id": "child"}));
        assert!(legacy.contains("已验收「Legacy」。"));
        assert!(!legacy.contains("记忆"));
        server.join().unwrap();
    }

    #[test]
    fn delegate_forwards_reuse_flags_and_reports_a_reused_conversation() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let bridge = Bridge {
            session_id: "lead".into(),
            token: "test".into(),
            addr: listener.local_addr().unwrap(),
            profile: McpToolProfile::todo(false),
        };
        let server = std::thread::spawn(move || {
            let request = reply_once(
                &listener,
                json!({
                    "todo": {"id": "shared", "title": "Release"},
                    "sessionId": "worker", "agentName": "QA",
                    "assignment": {"title": "Verify"},
                    "assignmentHistory": [{"title": "First", "acceptedAt": "2026-01-01T00:00:00Z"}],
                    "reusedSession": true
                }),
            );
            assert_eq!(request["method"], "delegation.create");
            assert_eq!(request["params"]["sessionId"], "lead");
            assert_eq!(request["params"]["freshSession"], true);
            assert_eq!(request["params"]["targetSessionId"], "worker");
        });
        let (response, _) = bridge
            .call_tool(json!({
                "name": "delegate",
                "arguments": {
                    "agent": "QA", "title": "Verify", "prompt": "Test",
                    "fresh_session": true, "reuse_session_id": "worker"
                }
            }))
            .ok()
            .unwrap();
        let text = response["content"][0]["text"].as_str().unwrap();
        assert!(text.contains("已复用 QA 原有会话派发新分工"));
        assert!(text.contains("含此前 1 轮历史分工"));
        server.join().unwrap();
    }

    #[test]
    fn cancel_delegation_forwards_camel_case_request_and_formats_closed_assignment() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let bridge = Bridge {
            session_id: "lead".into(),
            token: "test".into(),
            addr: listener.local_addr().unwrap(),
            profile: McpToolProfile::todo(false),
        };
        let server = std::thread::spawn(move || {
            let request = reply_once(
                &listener,
                json!({
                    "todo": {"id": "shared", "title": "Release"},
                    "sessionId": "worker",
                    "agentName": "QA",
                    "sessionStatus": "failed",
                    "assignment": {
                        "title": "Verify",
                        "acceptedAt": null,
                        "cancelledAt": "2026-12-18T01:00:00Z",
                        "cancelReason": "模型持续满载",
                        "takenOverByLead": true,
                        "supersededBySessionId": null
                    }
                }),
            );
            assert_eq!(request["method"], "delegation.cancel");
            assert_eq!(request["params"]["sessionId"], "lead");
            assert_eq!(request["params"]["assignmentId"], "worker");
            assert_eq!(request["params"]["reason"], "模型持续满载");
            assert_eq!(request["params"]["takenOver"], true);
            for snake in ["assignment_id", "session_id", "taken_over"] {
                assert!(request["params"].get(snake).is_none(), "{snake} leaked");
            }
            let request = reply_once(
                &listener,
                json!({
                    "todo": {"id": "shared", "title": "Release"},
                    "sessionId": "worker2",
                    "agentName": "QA",
                    "sessionStatus": "running",
                    "assignment": {
                        "title": "Audit",
                        "acceptedAt": null,
                        "cancelledAt": "2026-12-18T02:00:00Z",
                        "cancelReason": "不再需要",
                        "takenOverByLead": false,
                        "supersededBySessionId": null
                    }
                }),
            );
            assert_eq!(request["method"], "delegation.cancel");
            assert_eq!(request["params"]["assignmentId"], "worker2");
            assert_eq!(request["params"]["reason"], "不再需要");
            assert_eq!(request["params"]["takenOver"], false);
        });
        let (response, _) = bridge
            .call_tool(json!({
                "name": "cancel_delegation",
                "arguments": {
                    "assignment_id": " worker ",
                    "reason": " 模型持续满载 ",
                    "taken_over": true,
                    "sessionId": "spoof"
                }
            }))
            .ok()
            .unwrap();
        assert_eq!(response["isError"], json!(false));
        let text = response["content"][0]["text"].as_str().unwrap();
        assert!(text.contains("已接管分工「Verify」"));
        assert!(text.contains("[组长接管] Verify · QA"));
        assert!(text.contains("取消原因：模型持续满载"));
        let (response, _) = bridge
            .call_tool(json!({
                "name": "cancel_delegation",
                "arguments": {"assignment_id": "worker2", "reason": "不再需要"}
            }))
            .ok()
            .unwrap();
        let text = response["content"][0]["text"].as_str().unwrap();
        assert!(text.contains("已取消分工「Audit」"));
        assert!(text.contains("[已取消] Audit · QA"));
        assert!(text.contains("取消原因：不再需要"));
        server.join().unwrap();
    }

    #[test]
    fn delegation_lifecycle_flags_are_forwarded_in_camel_case() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let bridge = Bridge {
            session_id: "lead".into(),
            token: "test".into(),
            addr: listener.local_addr().unwrap(),
            profile: McpToolProfile::todo(false),
        };
        let server = std::thread::spawn(move || {
            let request = reply_once(
                &listener,
                json!({"agentName": "QA", "steerStatus": "sending", "sessionStatus": "starting"}),
            );
            assert_eq!(request["method"], "delegation.steer");
            assert_eq!(request["params"]["assignmentId"], "worker");
            assert_eq!(request["params"]["resumeFailed"], true);
            assert!(request["params"].get("resume_failed").is_none());

            let request = reply_once(
                &listener,
                json!({
                    "todo": {"id": "shared", "title": "Release"},
                    "sessionId": "fresh-worker",
                    "agentName": "QA",
                    "assignment": {"title": "Verify"},
                    "reusedSession": false
                }),
            );
            assert_eq!(request["method"], "delegation.create");
            assert_eq!(request["params"]["sessionId"], "lead");
            assert_eq!(request["params"]["replacesAssignmentId"], "worker");
            assert!(request["params"].get("replaces_assignment_id").is_none());
        });
        let call = |name: &str, arguments: Value| {
            let (response, _) = bridge
                .call_tool(json!({"name": name, "arguments": arguments}))
                .ok()
                .unwrap();
            assert_eq!(response["isError"], json!(false));
            response["content"][0]["text"].as_str().unwrap().to_owned()
        };
        let steered = call(
            "steer_delegation",
            json!({"assignment_id": "worker", "message": "重试", "resume_failed": true}),
        );
        assert!(steered.contains("正在向 QA 发送补充说明"));
        let replaced = call(
            "delegate",
            json!({
                "agent": "QA", "title": "Verify", "prompt": "Test",
                "replaces_assignment_id": " worker "
            }),
        );
        assert!(replaced.contains("已替换旧分工 worker"));
        assert!(replaced.contains("已为 QA 创建分工"));
        server.join().unwrap();
    }

    #[test]
    fn describe_reports_how_many_assignments_a_conversation_already_ran() {
        let described = describe(&json!({
            "agentName": "QA",
            "sessionId": "worker",
            "sessionStatus": "waiting_input",
            "assignment": {"title": "Verify"},
            "assignmentHistory": [{"title": "First"}, {"title": "Second"}],
            "todo": {"id": "shared", "title": "Release"}
        }));
        assert!(described.contains("[未采纳] Verify · QA（含此前 2 轮历史分工）"));
        assert!(described.contains("assignment_id=worker"));
        let plain = describe(&json!({
            "agentName": "QA",
            "sessionId": "worker",
            "assignment": {"title": "Verify"},
            "todo": {"id": "shared", "title": "Release"}
        }));
        assert!(!plain.contains("含此前"));
    }

    #[test]
    fn handoff_tools_reject_address_overrides_and_use_the_injected_session() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let bridge = Bridge {
            session_id: "bound-session".into(),
            token: "test".into(),
            addr: listener.local_addr().unwrap(),
            profile: McpToolProfile::todo(false),
        };
        for name in ["get_todo_context", "ask_user"] {
            for key in ["todo_id", "todoId", "session_id", "sessionId"] {
                let mut arguments = json!({"question": "Which release?"});
                if name == "get_todo_context" {
                    arguments = json!({});
                }
                arguments[key] = json!("another-task");
                assert!(matches!(
                    bridge.call_tool(json!({"name": name, "arguments": arguments})),
                    Err(RpcFailure::Protocol(-32602, _))
                ));
            }
        }
        assert!(matches!(
            bridge.call_tool(json!({"name": "ask_user", "arguments": {"question": "Which release?", "mode": "invalid"}})),
            Err(RpcFailure::Protocol(-32602, _))
        ));
        let server = std::thread::spawn(move || {
            for (method, result) in [
                ("session.getTodoContext", json!({"title": "Edited goal"})),
                ("session.askUser", json!({"id": "legacy-id"})),
                ("session.askUser", json!({"id": "live-id"})),
                (
                    "session.awaitQuestion",
                    json!({"answer": "Release 7", "lease": "live-lease"}),
                ),
                ("session.confirmQuestionReply", json!({"confirmed": true})),
                ("session.askUser", json!({"id": "deferred-id"})),
                ("session.awaitQuestion", Value::Null),
            ] {
                let body = reply_once(&listener, result);
                assert_eq!(body["method"], method);
                assert_eq!(body["params"]["sessionId"], "bound-session");
                assert!(body["params"].get("todoId").is_none());
                if method == "session.askUser" {
                    assert_eq!(body["params"]["question"], "Which release?");
                    assert!(body["params"].get("mode").is_none());
                }
                if method == "session.confirmQuestionReply" {
                    assert_eq!(body["params"]["id"], "live-id");
                    assert_eq!(body["params"]["lease"], "live-lease");
                }
            }
        });
        let (context, _) = bridge
            .call_tool(json!({"name": "get_todo_context"}))
            .ok()
            .unwrap();
        assert!(context["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("Edited goal"));
        let call = |mode: Option<&str>| {
            let mut arguments = json!({"question": "Which release?"});
            if let Some(mode) = mode {
                arguments["mode"] = json!(mode);
            }
            bridge
                .call_tool(json!({"name": "ask_user", "arguments": arguments}))
                .ok()
                .unwrap()
        };
        let (legacy, receipt) = call(None);
        assert!(receipt.is_none());
        assert!(legacy["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("legacy-id"));
        let (live, receipt) = call(Some("await"));
        assert!(live["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("Release 7"));
        assert!(live.get("lease").is_none());
        bridge.confirm_question_reply(receipt.unwrap());
        let (deferred, receipt) = call(Some("await"));
        assert!(receipt.is_none());
        assert!(deferred["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("deferred-id"));
        server.join().unwrap();
    }

    #[test]
    fn register_artifact_validates_path_and_optional_title() {
        let bridge = Bridge {
            session_id: "leader".into(),
            token: "test".into(),
            addr: "127.0.0.1:0".parse().unwrap(),
            profile: McpToolProfile::todo(false),
        };
        for bad in [
            json!({}),
            json!({"path": "  "}),
            json!({"path": 7}),
            json!({"path": "reports/REPORT.md", "title": 7}),
            json!({"path": "reports/REPORT.md", "sessionId": "spoof"}),
            json!({"path": "reports/REPORT.md", "session_id": "spoof"}),
        ] {
            assert!(
                matches!(
                    bridge.register_artifact_params(&bad),
                    Err(RpcFailure::Protocol(-32602, _))
                ),
                "{bad}"
            );
        }
        assert_eq!(
            bridge
                .register_artifact_params(&json!({"path": " reports/REPORT.md ", "title": "  "}))
                .ok()
                .unwrap(),
            json!({"sessionId": "leader", "path": "reports/REPORT.md"})
        );
        assert_eq!(
            bridge
                .register_artifact_params(
                    &json!({"path": "reports/REPORT.md", "title": " 验收报告 "})
                )
                .ok()
                .unwrap(),
            json!({
                "sessionId": "leader",
                "path": "reports/REPORT.md",
                "title": "验收报告"
            })
        );
    }

    #[test]
    fn register_artifact_uses_the_injected_session_and_reports_the_stored_artifact() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let bridge = Bridge {
            session_id: "member".into(),
            token: "test".into(),
            addr: listener.local_addr().unwrap(),
            profile: McpToolProfile::todo(true),
        };
        let server = std::thread::spawn(move || {
            let request = reply_once(
                &listener,
                json!({
                    "source": "workspace",
                    "format": "markdown",
                    "path": "reports/REPORT.md",
                    "title": "验收报告",
                    "updatedAt": "2026-12-18T00:00:00Z"
                }),
            );
            assert_eq!(request["method"], "session.registerArtifact");
            assert_eq!(
                request["params"],
                json!({
                    "sessionId": "member",
                    "path": "reports/REPORT.md",
                    "title": "验收报告"
                })
            );
            let request = reply_once(&listener, json!({"path": "chart.png"}));
            assert_eq!(request["method"], "session.registerArtifact");
            assert_eq!(
                request["params"],
                json!({"sessionId": "member", "path": "chart.png"})
            );
        });
        assert!(matches!(
            bridge.call_tool(json!({
                "name": "register_artifact",
                "arguments": {"path": "reports/REPORT.md", "sessionId": "spoof"}
            })),
            Err(RpcFailure::Protocol(-32602, _))
        ));
        let (response, _) = bridge
            .call_tool(json!({
                "name": "register_artifact",
                "arguments": {"path": " reports/REPORT.md ", "title": " 验收报告 "}
            }))
            .ok()
            .unwrap();
        assert_eq!(response["isError"], json!(false));
        let text = response["content"][0]["text"].as_str().unwrap();
        assert!(text.contains("已登记交付物「验收报告」（reports/REPORT.md）"));
        let (response, _) = bridge
            .call_tool(json!({
                "name": "register_artifact",
                "arguments": {"path": "chart.png"}
            }))
            .ok()
            .unwrap();
        let text = response["content"][0]["text"].as_str().unwrap();
        assert!(text.contains("已登记交付物「chart.png」（chart.png）"));
        server.join().unwrap();
    }

    #[test]
    fn check_delegations_schema_exposes_scope_and_limit() {
        let tools = tools(&McpToolProfile::todo(false));
        let tool = tools
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["name"] == "check_delegations")
            .unwrap();
        let properties = &tool["inputSchema"]["properties"];
        assert_eq!(properties["scope"]["type"], "string");
        assert_eq!(
            properties["scope"]["enum"],
            json!(["open", "recent", "all"])
        );
        assert_eq!(properties["scope"]["default"], "open");
        assert_eq!(properties["limit"]["type"], "integer");
        assert_eq!(properties["limit"]["minimum"], 1);
        assert_eq!(properties["limit"]["maximum"], 50);
        assert_eq!(properties["limit"]["default"], 10);
        let description = tool["description"].as_str().unwrap();
        assert!(description.contains("未结案"));
        assert!(description.contains("scope=\"recent\""));
        assert!(description.contains("assignment_id"));
    }

    #[test]
    fn check_delegations_scopes_history_and_preserves_targeted_replies() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let bridge = Bridge {
            session_id: "lead".into(),
            token: "test".into(),
            addr: listener.local_addr().unwrap(),
            profile: McpToolProfile::todo(false),
        };
        for invalid in [
            json!({"scope":"bogus"}),
            json!({"limit":0}),
            json!({"limit":51}),
            json!({"message_offset":1}),
        ] {
            assert!(matches!(
                bridge.check_delegations(&invalid),
                Err(RpcFailure::Protocol(-32602, _))
            ));
        }
        let server = std::thread::spawn(move || {
            let history =
                json!({"items":[],"counts":{"accepted":66,"takenOver":4},"hiddenClosed":70});
            let open = json!({"sessionId":"open","assignment":{"title":"查数据"},"sessionStatus":"failed","agentName":"QA","lastMessage":"文".repeat(300),"nextMessageOffset":300,"lastReplySeq":412,"lastReplyAt":"2026-12-18T15:22:36Z"});
            let closed = json!({"sessionId":"closed","agentName":"QA","assignment":{"title":"旧报告","acceptedAt":"2026-12-18T14:55:32Z","note":"private"},"lastMessage":"完".repeat(8000),"nextMessageOffset":8000,"worktreePath":"private"});
            let request = reply_once(&listener, json!({"items":[],"counts":{},"hiddenClosed":0}));
            assert_eq!(request["method"], "delegation.query");
            assert_eq!(request["params"]["scope"], "open");
            reply_once(&listener, history.clone());
            let mut mixed = history.clone();
            mixed["items"] = json!([open]);
            reply_once(&listener, mixed);
            let recent = reply_once(
                &listener,
                json!({"items":[open,closed],"hiddenClosed":69,"counts":history["counts"]}),
            );
            assert_eq!(recent["params"]["scope"], "recent");
            assert_eq!(recent["params"]["limit"], 1);
            reply_once(&listener, json!({"items":[closed]}));
            let err = reply_error_once(&listener, -32601, "method not found");
            assert_eq!(err["method"], "delegation.query");
            let fallback = reply_once(
                &listener,
                json!([closed,{"sessionId":"run","sessionStatus":"running","assignment":{"title":"Run"}},open]),
            );
            assert_eq!(fallback["method"], "delegation.list");
            assert_eq!(fallback["params"], json!({"sessionId":"lead"}));
            reply_error_once(&listener, -32009, "权限变更");
        });
        let check = |args| bridge.check_delegations(&args).ok().unwrap();
        assert_eq!(check(json!({})), "当前 Todo 还没有成员分工。");
        let compact = check(json!({}));
        assert!(compact.starts_with("当前没有未结案分工（另有 66 项已采纳、4 项组长接管"));
        assert!(compact.chars().count() < 100);
        let mixed = check(json!({}));
        assert!(mixed.contains("最近回复 15:22:36") && mixed.contains("seq=412"));
        assert!(
            mixed.contains("assignment_id=open) 查看完整回复") && !mixed.contains("message_offset")
        );
        assert!(mixed.contains("另有 66 项已采纳"));
        let recent = check(json!({"scope":"recent","limit":1}));
        assert!(recent.contains(
            "- [已采纳] 旧报告 · QA · assignment_id=closed · 2026-12-18 14:55\n还有 69 项"
        ));
        assert!(!recent.contains("private") && !recent.contains("完完完"));
        let detail = check(json!({"assignment_id":"closed"}));
        assert!(
            detail.contains("private")
                && detail.contains(&"完".repeat(8000))
                && detail.contains("message_offset=8000")
        );
        let legacy = check(json!({}));
        assert!(legacy.find("查数据").unwrap() < legacy.find("Run").unwrap());
        assert!(!legacy.contains("旧报告") && legacy.contains("1 项已采纳"));
        assert!(matches!(
            bridge.check_delegations(&json!({})),
            Err(RpcFailure::DaemonRpc(-32009, _))
        ));
        server.join().unwrap();
    }

    #[test]
    fn read_memory_requires_an_id_and_never_takes_a_caller_session() {
        let bridge = Bridge {
            session_id: "member".into(),
            token: "test".into(),
            addr: "127.0.0.1:0".parse().unwrap(),
            profile: McpToolProfile::todo(true),
        };
        for args in [
            json!({}),
            json!({"id": "  "}),
            json!({"id": "m1", "sessionId": "other"}),
        ] {
            assert!(matches!(
                bridge.call_tool(json!({"name": "read_memory", "arguments": args})),
                Err(RpcFailure::Protocol(-32602, _))
            ));
        }
    }

    #[test]
    fn recall_summarizes_entries_and_read_memory_returns_the_full_body() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let bridge = Bridge {
            session_id: "member".into(),
            token: "test".into(),
            addr: listener.local_addr().unwrap(),
            profile: McpToolProfile::todo(true),
        };
        let long_body = format!("开头 {}\n结尾标记TAIL", "长".repeat(300));
        let memory = json!({
            "id": "m1",
            "scope": "project",
            "scopeId": "p1",
            "title": "部署手册",
            "mode": "on_demand",
            "filePath": "/tmp/agenta/memory/projects/p1/deploy.md",
            "content": long_body.clone(),
            "createdAt": "2026-01-01T00:00:00Z",
            "updatedAt": "2026-01-01T00:00:00Z"
        });
        let server_memory = memory.clone();
        let server = std::thread::spawn(move || {
            let request = reply_once(&listener, json!([memory]));
            assert_eq!(request["method"], "memory.recall");
            assert_eq!(request["params"]["sessionId"], "member");
            assert_eq!(request["params"]["query"], "部署");
            assert_eq!(request["params"]["scope"], "project");
            let request = reply_once(&listener, server_memory);
            assert_eq!(request["method"], "memory.read");
            assert_eq!(
                request["params"],
                json!({"sessionId": "member", "id": "m1"})
            );
        });
        let (recalled, _) = bridge
            .call_tool(json!({
                "name": "recall",
                "arguments": {"query": "部署", "scope": "project", "sessionId": "spoof"}
            }))
            .ok()
            .unwrap();
        let recalled = recalled["content"][0]["text"].as_str().unwrap();
        assert!(recalled.contains("[project] 部署手册"), "{recalled}");
        assert!(recalled.contains("id=m1"), "{recalled}");
        assert!(
            recalled.contains("path=/tmp/agenta/memory/projects/p1/deploy.md"),
            "{recalled}"
        );
        assert!(recalled.contains("开头"), "{recalled}");
        assert!(recalled.contains("read_memory(id)"), "{recalled}");
        assert!(!recalled.contains("结尾标记TAIL"), "{recalled}");
        assert!(!recalled.contains(&"长".repeat(200)), "{recalled}");

        let (opened, _) = bridge
            .call_tool(json!({"name": "read_memory", "arguments": {"id": " m1 "}}))
            .ok()
            .unwrap();
        let opened = opened["content"][0]["text"].as_str().unwrap();
        assert!(opened.contains("记忆：部署手册"), "{opened}");
        assert!(opened.contains("作用域：project"), "{opened}");
        assert!(opened.contains("模式：on_demand"), "{opened}");
        assert!(
            opened.contains("路径：/tmp/agenta/memory/projects/p1/deploy.md"),
            "{opened}"
        );
        assert!(opened.contains("id：m1"), "{opened}");
        assert!(opened.contains(&long_body), "{opened}");
        server.join().unwrap();
    }
}
