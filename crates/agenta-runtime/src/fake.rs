use crate::manager::{status_event, RuntimeCommand, RuntimeContext};
use agenta_protocol::{
    ApprovalKind, ApprovalOption, ApprovalRequest, SessionEvent, SessionEventKind, SessionStatus,
};
use anyhow::Result;
use chrono::Utc;
use serde_json::json;
use tokio::sync::mpsc;

fn emit(tx: &mpsc::UnboundedSender<SessionEvent>, event: SessionEvent) {
    let _ = tx.send(event);
}

fn assistant(tx: &mpsc::UnboundedSender<SessionEvent>, session_id: &str, text: &str) {
    let mut event = SessionEvent::new(session_id, 0, SessionEventKind::AssistantMessage);
    event.text = Some(text.to_string());
    emit(tx, event);
}

fn user_message(tx: &mpsc::UnboundedSender<SessionEvent>, session_id: &str, text: &str) {
    let mut event = SessionEvent::new(session_id, 0, SessionEventKind::UserMessage);
    event.text = Some(text.to_string());
    emit(tx, event);
}

fn notice(tx: &mpsc::UnboundedSender<SessionEvent>, session_id: &str, text: &str) {
    let mut event = SessionEvent::new(session_id, 0, SessionEventKind::Notice);
    event.text = Some(text.to_string());
    emit(tx, event);
}

fn tool_started(
    tx: &mpsc::UnboundedSender<SessionEvent>,
    session_id: &str,
    tool: &str,
    title: &str,
    data: serde_json::Value,
) {
    let mut event = SessionEvent::new(session_id, 0, SessionEventKind::ToolStarted);
    event.tool = Some(tool.to_string());
    event.title = Some(title.to_string());
    event.status = Some("running".to_string());
    event.data = Some(data);
    emit(tx, event);
}

fn tool_completed(
    tx: &mpsc::UnboundedSender<SessionEvent>,
    session_id: &str,
    tool: &str,
    title: &str,
    text: &str,
    data: serde_json::Value,
) {
    let mut event = SessionEvent::new(session_id, 0, SessionEventKind::ToolCompleted);
    event.tool = Some(tool.to_string());
    event.title = Some(title.to_string());
    event.text = Some(text.to_string());
    event.status = Some("completed".to_string());
    event.data = Some(data);
    emit(tx, event);
}

fn plan(tx: &mpsc::UnboundedSender<SessionEvent>, session_id: &str, steps: &[(&str, &str)]) {
    let mut event = SessionEvent::new(session_id, 0, SessionEventKind::Plan);
    event.title = Some("执行计划".to_string());
    event.data = Some(json!({
        "steps": steps.iter().map(|(title, status)| json!({"title": title, "status": status})).collect::<Vec<_>>()
    }));
    emit(tx, event);
}

fn approval(
    tx: &mpsc::UnboundedSender<SessionEvent>,
    session_id: &str,
    approval_id: &str,
    title: &str,
    detail: &str,
    command: &str,
) {
    let request = ApprovalRequest {
        id: approval_id.to_string(),
        session_id: session_id.to_string(),
        kind: ApprovalKind::Command,
        title: title.to_string(),
        detail: detail.to_string(),
        command: Some(command.to_string()),
        cwd: None,
        options: vec![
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
        ],
        created_at: Utc::now(),
    };
    let mut event = SessionEvent::new(session_id, 0, SessionEventKind::ApprovalRequested);
    event.title = Some(title.to_string());
    event.text = Some(detail.to_string());
    event.status = Some("pending".to_string());
    event.data = Some(serde_json::to_value(&request).unwrap_or_default());
    emit(tx, event);
}

pub async fn run(
    ctx: RuntimeContext,
    mut cmd_rx: mpsc::Receiver<RuntimeCommand>,
    tx: mpsc::UnboundedSender<SessionEvent>,
) -> Result<()> {
    let session_id = ctx.session_id.clone();
    emit(&tx, status_event(&session_id, SessionStatus::Starting));
    tokio::time::sleep(std::time::Duration::from_millis(220)).await;
    emit(&tx, status_event(&session_id, SessionStatus::Running));

    let mut pending_approval: Option<String> = None;
    if let Some(prompt) = ctx.initial_prompt.as_deref().filter(|_| ctx.send_initial_prompt) {
        user_message(&tx, &session_id, prompt);
    }

    if let Some(todo) = &ctx.todo {
        assistant(
            &tx,
            &session_id,
            &format!(
                "收到：{}。我先确认完成标准和工作目录，然后把计划拆出来。",
                todo.title
            ),
        );
        let steps: Vec<(&str, &str)> = if todo.plan.is_empty() {
            vec![
                ("确认完成标准与工作目录", "completed"),
                ("阅读相关代码与上下文", "inProgress"),
                ("实现改动并跑测试", "pending"),
                ("等你验收", "pending"),
            ]
        } else {
            todo.plan
                .iter()
                .map(|step| {
                    (
                        step.title.as_str(),
                        match step.status {
                            agenta_protocol::StepStatus::Done => "completed",
                            agenta_protocol::StepStatus::Running => "inProgress",
                            _ => "pending",
                        },
                    )
                })
                .collect()
        };
        plan(&tx, &session_id, &steps);
        tool_started(
            &tx,
            &session_id,
            "bash",
            "git status --short",
            json!({"command": "git status --short", "cwd": ctx.cwd}),
        );
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        tool_completed(
            &tx,
            &session_id,
            "bash",
            "git status --short",
            "working tree clean",
            json!({"exitCode": 0, "durationMs": 480}),
        );
        let mut change = SessionEvent::new(&session_id, 0, SessionEventKind::FileChange);
        change.title = Some("修改 2 个文件".to_string());
        change.status = Some("completed".to_string());
        change.data = Some(json!({
            "changes": [
                {"path": "engine/kv_cache/fp8.py", "additions": 96, "deletions": 8},
                {"path": "engine/scheduler/chunked.py", "additions": 31, "deletions": 22}
            ]
        }));
        emit(&tx, change);
        assistant(
            &tx,
            &session_id,
            "补丁已经在 worktree 里跑通了单测（41 passed / 2 failed，失败的是已知的 overflow case，我修完再汇报）。接下来要部署到 PPE 做 A/B，会占用 1 个实例约 40 分钟。",
        );
        approval(
            &tx,
            &session_id,
            "fake-approval-1",
            "部署到 PPE 做 A/B",
            "会占用 1 个 PPE 实例约 40 分钟；部署后跑两组压测并回报 TPOT / 吞吐。",
            "agenta deploy --target ppe --todo tpot-h20 --duration 40m",
        );
        pending_approval = Some("fake-approval-1".to_string());
        emit(
            &tx,
            status_event(&session_id, SessionStatus::WaitingApproval),
        );
    } else {
        assistant(
            &tx,
            &session_id,
            "你好，我是助手。你可以直接说「帮我做 X」，我会把它变成 Todo 并开始；也可以说「记一下 X」，我只记下来，不派活。",
        );
        emit(&tx, status_event(&session_id, SessionStatus::WaitingInput));
    }

    loop {
        let command = cmd_rx.recv().await;
        let Some(command) = command else { break };
        match command {
            RuntimeCommand::Send(text) => {
                user_message(&tx, &session_id, &text);
                emit(&tx, status_event(&session_id, SessionStatus::Running));
                let mut turn = SessionEvent::new(&session_id, 0, SessionEventKind::TurnStarted);
                turn.status = Some("inProgress".to_string());
                emit(&tx, turn);

                let reply = if text.contains("记一下") || text.contains("记录") {
                    format!(
                        "好，我先把「{}」记成一个未安排的 Todo，不派给任何人。你之后可以在列表里决定什么时候做、交给谁。",
                        text.trim_start_matches("记一下").trim()
                    )
                } else if text.contains("帮我做") {
                    format!(
                        "收到。我会把「{}」建成 Todo，按路由交给默认组，然后在这里实时汇报。",
                        text.trim_start_matches("帮我做").trim()
                    )
                } else {
                    format!(
                        "我理解你的意思是：{}。\n\n下一步我建议先确认完成标准；如果你说「帮我做」，我就直接开工。",
                        text.trim()
                    )
                };
                let mut buffer = String::new();
                for chunk in reply.chars().collect::<Vec<_>>().chunks(6) {
                    let piece: String = chunk.iter().collect();
                    buffer.push_str(&piece);
                    let mut delta =
                        SessionEvent::new(&session_id, 0, SessionEventKind::AssistantDelta);
                    delta.text = Some(piece);
                    delta.data = Some(json!({"itemId": "fake-message"}));
                    emit(&tx, delta);
                    tokio::time::sleep(std::time::Duration::from_millis(28)).await;
                }
                assistant(&tx, &session_id, &buffer);
                let mut done = SessionEvent::new(&session_id, 0, SessionEventKind::TurnCompleted);
                done.status = Some("completed".to_string());
                emit(&tx, done);
                emit(&tx, status_event(&session_id, SessionStatus::WaitingInput));
            }
            RuntimeCommand::Approve {
                approval_id,
                decision,
            } => {
                if pending_approval.as_deref() != Some(approval_id.as_str()) {
                    notice(&tx, &session_id, "这个审批已经处理过了。");
                    continue;
                }
                pending_approval = None;
                let mut resolved =
                    SessionEvent::new(&session_id, 0, SessionEventKind::ApprovalResolved);
                resolved.title = Some("审批结果".to_string());
                resolved.status = Some(decision.clone());
                resolved.data = Some(json!({"approvalId": approval_id, "decision": decision}));
                emit(&tx, resolved);
                if decision == "decline" || decision == "cancel" {
                    assistant(
                        &tx,
                        &session_id,
                        "好，先不部署。补丁和压测数据都还在，等你想继续时再叫我。",
                    );
                    emit(&tx, status_event(&session_id, SessionStatus::WaitingInput));
                } else {
                    emit(&tx, status_event(&session_id, SessionStatus::Running));
                    tool_started(
                        &tx,
                        &session_id,
                        "bash",
                        "部署到 PPE",
                        json!({"command": "agenta deploy --target ppe", "cwd": ctx.cwd}),
                    );
                    tokio::time::sleep(std::time::Duration::from_millis(900)).await;
                    tool_completed(
                        &tx,
                        &session_id,
                        "bash",
                        "部署到 PPE",
                        "deployed: ppe-agenta-tpot-h20 (1 instance)",
                        json!({"exitCode": 0, "durationMs": 900}),
                    );
                    assistant(
                        &tx,
                        &session_id,
                        "已部署到 PPE，A/B 压测正在跑。结果出来后我会把 TPOT、吞吐和结论写到这里；需要的话也可以同步回飞书原话题。",
                    );
                    let mut done =
                        SessionEvent::new(&session_id, 0, SessionEventKind::TurnCompleted);
                    done.status = Some("completed".to_string());
                    emit(&tx, done);
                    emit(&tx, status_event(&session_id, SessionStatus::WaitingInput));
                }
            }
            RuntimeCommand::Interrupt => {
                let mut turn = SessionEvent::new(&session_id, 0, SessionEventKind::TurnCompleted);
                turn.status = Some("interrupted".to_string());
                emit(&tx, turn);
                notice(&tx, &session_id, "已打断当前回合。");
                emit(&tx, status_event(&session_id, SessionStatus::WaitingInput));
            }
            RuntimeCommand::Stop => {
                emit(&tx, status_event(&session_id, SessionStatus::Interrupted));
                break;
            }
        }
    }
    Ok(())
}
