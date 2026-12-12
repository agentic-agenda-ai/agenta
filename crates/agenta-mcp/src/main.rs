//! A stdio MCP server that exposes Agenta's Agent tools.
//!
//! The runtime launches one bridge per session and injects the session id, so
//! a tool call can never address another Agent's Todo. The bridge keeps no
//! durable state. Its requests go to `agentad`, which owns the clock, the policy and the
//! credentials for external writes.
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

struct Bridge {
    session_id: String,
    token: String,
    addr: SocketAddr,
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
    let bridge = Bridge {
        session_id,
        token,
        addr: SocketAddr::from(([127, 0, 0, 1], port)),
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
            Err(RpcFailure::Daemon(message)) => (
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

enum RpcFailure {
    Protocol(i64, String),
    Daemon(String),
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
            "tools/list" => json!({"tools": tools()}),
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
            "report_progress" => self.report_progress(&args)?,
            "request_approval" => self.request_approval(&args)?,
            "delegate" => self.delegate(&args)?,
            "check_delegations" => self.check_delegations(&args)?,
            "steer_delegation" => self.steer_delegation(&args)?,
            "accept_delegation" => self.accept_delegation(&args)?,
            "link_pull_request" => self.link_pull_request(&args)?,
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
            "已安排跟进，将在 {when} 唤醒这段对话。再次调用会替换这个跟进。"
        ))
    }

    fn cancel_followup(&self) -> Result<String, RpcFailure> {
        let result = self.rpc(
            "session.followupCancel",
            json!({"sessionId": self.session_id}),
        )?;
        let cancelled = result
            .get("cancelled")
            .and_then(Value::as_u64)
            .unwrap_or(0);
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
        let mut text = String::from("相关记忆：\n");
        for item in items {
            let scope = item.get("scope").and_then(Value::as_str).unwrap_or("todo");
            let content = item.get("content").and_then(Value::as_str).unwrap_or("");
            text.push_str(&format!("- [{scope}] {content}\n"));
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
        Ok("已记录当前 Todo 的进展。".into())
    }

    fn request_approval(&self, args: &Value) -> Result<String, RpcFailure> {
        let title = string_arg(args, "title")?;
        let detail = string_arg(args, "detail")?;
        let action = args
            .get("action")
            .cloned()
            .ok_or_else(|| RpcFailure::Protocol(-32602, "missing action".into()))?;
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
        let mut params = json!({
            "sessionId": self.session_id,
            "agent": agent,
            "title": title,
            "prompt": prompt,
        });
        if let Some(workspace) = args.get("workspace_id").and_then(Value::as_str) {
            params["workspaceId"] = json!(workspace);
        }
        let delegation = self.rpc("delegation.create", params)?;
        Ok(format!(
            "已把「{title}」委派给 {agent}。用 check_delegations 查看进展，用 accept_delegation 验收。\n{}",
            describe(&delegation)
        ))
    }

    fn check_delegations(&self, args: &Value) -> Result<String, RpcFailure> {
        let mut params = json!({"sessionId": self.session_id});
        if let Some(todo_id) = args.get("todo_id").and_then(Value::as_str) {
            params["todoId"] = json!(todo_id);
        }
        let delegations = self.rpc("delegation.list", params)?;
        let items = delegations.as_array().cloned().unwrap_or_default();
        if items.is_empty() {
            return Ok("还没有委派出去的任务。".to_string());
        }
        let mut text = String::from("委派进展：\n");
        for item in &items {
            text.push_str(&describe(item));
            text.push('\n');
        }
        Ok(text)
    }

    fn steer_delegation(&self, args: &Value) -> Result<String, RpcFailure> {
        let todo_id = string_arg(args, "todo_id")?;
        let message = string_arg(args, "message")?;
        let delegation = self.rpc(
            "delegation.steer",
            json!({
                "sessionId": self.session_id,
                "todoId": todo_id,
                "message": message,
            }),
        )?;
        let agent = delegation
            .pointer("/agentName")
            .and_then(Value::as_str)
            .unwrap_or("成员");
        Ok(format!(
            "已把补充说明发给 {agent}。如果它正在执行，会在当前回合结束后收到。"
        ))
    }

    fn accept_delegation(&self, args: &Value) -> Result<String, RpcFailure> {
        let todo_id = string_arg(args, "todo_id")?;
        let mut params = json!({"sessionId": self.session_id, "todoId": todo_id});
        if let Some(note) = args.get("note").and_then(Value::as_str) {
            params["note"] = json!(note);
        }
        let delegation = self.rpc("delegation.accept", params)?;
        let title = delegation
            .pointer("/todo/title")
            .and_then(Value::as_str)
            .unwrap_or("这个任务");
        Ok(format!(
            "已验收「{title}」，并把结论记在当前 Todo 的记忆里。"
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
        Ok(format!(
            "已创建 Todo「{title}」（{id}），和当前 Todo 同一个组。它不会自动开始，等用户安排。"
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
            let message = error
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("调用失败");
            return Err(RpcFailure::Daemon(message.to_string()));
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
fn describe(delegation: &Value) -> String {
    let title = delegation
        .pointer("/todo/title")
        .and_then(Value::as_str)
        .unwrap_or("(无标题)");
    let status = delegation
        .pointer("/todo/status")
        .and_then(Value::as_str)
        .map(status_label)
        .unwrap_or("未知");
    let progress = delegation
        .pointer("/todo/progress")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let agent = delegation
        .pointer("/agentName")
        .and_then(Value::as_str)
        .unwrap_or("未分配");
    let mut text = format!("- [{status} {progress}%] {title} · {agent}");
    if let Some(todo_id) = delegation.pointer("/todo/id").and_then(Value::as_str) {
        text.push_str(&format!(" · Todo ID: {todo_id}"));
    }
    if let Some(session_id) = delegation.get("sessionId").and_then(Value::as_str) {
        let session_status = delegation
            .get("sessionStatus")
            .and_then(Value::as_str)
            .unwrap_or("未知");
        text.push_str(&format!("\n  会话：{session_status} · ID: {session_id}"));
    } else {
        text.push_str("\n  暂无可用会话");
    }
    if let Some(message) = delegation.get("lastMessage").and_then(Value::as_str) {
        text.push_str(&format!("\n  最近结论：{message}"));
    }
    if let Some(pending) = delegation.get("pendingApproval").and_then(Value::as_str) {
        text.push_str(&format!("\n  等待批准：{pending}"));
    }
    if let Some(summary) = delegation
        .pointer("/todo/progressReport/summary")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|summary| !summary.is_empty())
    {
        text.push_str(&format!("\n  进展说明：{summary}"));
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

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

fn tools() -> Value {
    json!([
        {
            "name": "get_todo_context",
            "description": "读取当前会话绑定 Todo 的最新目标、完成标准、状态和已授权执行地址。用户编辑任务后，下个回合调用即可取得新值。",
            "inputSchema": {"type": "object", "properties": {}, "additionalProperties": false}
        },
        {
            "name": "ask_user",
            "description": "向用户提问并持久保存到「需要我」。continue（默认）立即返回，适合后台或可继续做其他工作的提问。await 在当前工具调用中等待答复（Codex 最多 120 秒，ACP 最多 45 秒）。若返回保存回执，答复会由 Agenta 送回原会话，重启后仍可处理。前台在线交互优先使用运行时提供的原生提问工具。",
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
            "description": "为当前 Todo 安排一次自动跟进。到点后 Agenta 会唤醒这段对话。同一会话同一 Todo 只保留一个待执行跟进，再次调用会替换它。收到包含时间的成功回执后再告诉用户已安排，失败时说明原因。",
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
            "description": "只读检索用户记下的记忆（本 Todo、小组、个人）。接手 Todo 或需要了解背景约束时先调用。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": {"type": "string", "description": "关键词；留空返回最近的记忆"},
                    "scope": {"type": "string", "enum": ["todo", "group", "agent"]},
                    "limit": {"type": "integer", "minimum": 1, "maximum": 50}
                }
            }
        },
        {
            "name": "report_progress",
            "description": "为当前 Todo 更新用户可见的最新进展。说明已完成什么、接下来做什么或当前卡在哪里。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "percent": {"type": "integer", "minimum": 0, "maximum": 100},
                    "summary": {"type": "string", "minLength": 1, "maxLength": 500}
                },
                "required": ["percent", "summary"]
            }
        },
        {
            "name": "request_approval",
            "description": "提交 Todo 验收、回复飞书或评论 GitHub PR。提交验收时，用 Markdown 在 detail 中简述实际结果、关键验证证据和限制。长报告或交付文件放在本会话工作目录，并用相对路径链接，例如 [验收报告](reports/acceptance.md)，用户可在概览打开。飞书群触发 Todo 只在工作结束后用 larkReply 提交最终结果，群策略可能直接授权投递。其他动作由用户批准。仍需等待外部结果时，安排跟进。",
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
            "description": "把一件事委派给本组的成员，并立刻为它开一段新会话。只有组长可以调用；每个 Todo 最多 6 个委派，被委派的 Todo 不能再往下委派。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "agent": {"type": "string", "description": "成员的名字或 id"},
                    "title": {"type": "string", "description": "一句话任务标题，显示在父 Todo 的委派列表里"},
                    "prompt": {"type": "string", "description": "给成员的完整说明：目标、边界、做到什么算完成"},
                    "workspace_id": {"type": "string", "description": "可选，指定工作区；默认沿用当前 Todo 的工作区"}
                },
                "required": ["agent", "title", "prompt"]
            }
        },
        {
            "name": "check_delegations",
            "description": "查看自己委派出去的任务：状态、进度、成员最近的结论、是否卡在审批上。不传 todo_id 时返回全部。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "todo_id": {"type": "string", "description": "只看某一个委派"}
                }
            }
        },
        {
            "name": "steer_delegation",
            "description": "给某个委派补充说明或纠正方向。成员正在执行时会排队，等当前回合结束后收到。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "todo_id": {"type": "string", "description": "委派出去的 Todo id"},
                    "message": {"type": "string", "description": "要补充或纠正的内容"}
                },
                "required": ["todo_id", "message"]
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
            "description": "验收一个委派：把子 Todo 标记完成，并把验收结论写进当前 Todo 的记忆。验收前先 check_delegations 看结论。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "todo_id": {"type": "string", "description": "委派出去的 Todo id"},
                    "note": {"type": "string", "description": "你验证了什么、结论是什么"}
                },
                "required": ["todo_id"]
            }
        }
    ])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn delegation_summary_shows_session_state_and_ids_separately_from_todo_progress() {
        let mut delegation = json!({
            "todo": {"id": "child-id", "title": "Review", "status": "in_progress", "progress": 0},
            "agentName": "DSH",
        });
        assert!(describe(&delegation).contains("Todo ID: child-id\n  暂无可用会话"));

        delegation["sessionId"] = json!("dsh-session");
        for status in ["running", "waiting_approval", "failed", "interrupted"] {
            delegation["sessionStatus"] = json!(status);
            let summary = describe(&delegation);
            assert!(summary.contains("[进行中 0%]"));
            assert!(summary.contains(&format!("会话：{status} · ID: dsh-session")));
        }

        delegation["sessionStatus"] = json!("waiting_input");
        delegation["pendingApproval"] = json!("Review the result");
        assert!(describe(&delegation).contains("等待批准：Review the result"));
        delegation["todo"]["status"] = json!("done");
        delegation["todo"]["progress"] = json!(100);
        delegation["pendingApproval"] = Value::Null;
        let summary = describe(&delegation);
        assert!(summary.contains("[已完成 100%]"));
        assert!(summary.contains("会话：waiting_input · ID: dsh-session"));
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
        let tools = tools();
        let tools = tools.as_array().unwrap();
        assert_eq!(tools.len(), 13);
        assert!(
            !tools
                .iter()
                .any(|tool| tool.get("name").and_then(Value::as_str) == Some("remember"))
        );
        assert!(tools
            .iter()
            .any(|tool| tool.get("name").and_then(Value::as_str) == Some("recall")));
        for tool in tools {
            assert!(tool.get("name").and_then(Value::as_str).is_some());
            assert!(tool
                .get("inputSchema")
                .and_then(|schema| schema.get("type"))
                .is_some());
        }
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

    #[test]
    fn handoff_tools_reject_address_overrides_and_use_the_injected_session() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let bridge = Bridge {
            session_id: "bound-session".into(),
            token: "test".into(),
            addr: listener.local_addr().unwrap(),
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
                let body: Value = serde_json::from_slice(&reader.exact(length).unwrap()).unwrap();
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
                let result = json!({"result": result, "error": null}).to_string();
                write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{}",
                    result.len(),
                    result
                )
                .unwrap();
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
        assert!(legacy["content"][0]["text"].as_str().unwrap().contains("legacy-id"));
        let (live, receipt) = call(Some("await"));
        assert!(live["content"][0]["text"].as_str().unwrap().contains("Release 7"));
        assert!(live.get("lease").is_none());
        bridge.confirm_question_reply(receipt.unwrap());
        let (deferred, receipt) = call(Some("await"));
        assert!(receipt.is_none());
        assert!(deferred["content"][0]["text"].as_str().unwrap().contains("deferred-id"));
        server.join().unwrap();
    }
}
