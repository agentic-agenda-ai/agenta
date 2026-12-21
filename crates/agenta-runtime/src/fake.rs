use crate::manager::{composer_event, status_event, RuntimeCommand, RuntimeContext};
use crate::RuntimeEvents;
use agenta_protocol::{
    ApprovalKind, ApprovalOption, ApprovalRequest, SessionEvent, SessionEventKind, SessionStatus,
};
use anyhow::Result;
use chrono::Utc;
use serde_json::json;
use tokio::sync::mpsc;

fn emit(tx: &RuntimeEvents, event: SessionEvent) {
    tx.send(event);
}

fn assistant(tx: &RuntimeEvents, session_id: &str, text: &str) {
    let mut event = SessionEvent::new(session_id, 0, SessionEventKind::AssistantMessage);
    event.text = Some(text.to_string());
    emit(tx, event);
}

fn notice(tx: &RuntimeEvents, session_id: &str, text: &str) {
    let mut event = SessionEvent::new(session_id, 0, SessionEventKind::Notice);
    event.text = Some(text.to_string());
    emit(tx, event);
}

fn tool_started(
    tx: &RuntimeEvents,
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
    tx: &RuntimeEvents,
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

fn plan(tx: &RuntimeEvents, session_id: &str, steps: &[(&str, &str)]) {
    let mut event = SessionEvent::new(session_id, 0, SessionEventKind::Plan);
    event.title = Some("执行计划".to_string());
    event.data = Some(json!({
        "steps": steps.iter().map(|(title, status)| json!({"title": title, "status": status})).collect::<Vec<_>>()
    }));
    emit(tx, event);
}

fn approval(
    tx: &RuntimeEvents,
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
        elicitation: None,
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
    tx: RuntimeEvents,
) -> Result<()> {
    let session_id = ctx.session_id.clone();
    emit(&tx, status_event(&session_id, SessionStatus::Starting));
    tokio::time::sleep(std::time::Duration::from_millis(220)).await;
    emit(&tx, status_event(&session_id, SessionStatus::Running));
    emit(
        &tx,
        composer_event(
            &session_id,
            json!({
                "model": ctx.agent.model,
                "effort": ctx
                    .effort_override
                    .as_deref()
                    .or(ctx.agent.reasoning_effort.as_deref())
                    .unwrap_or_else(|| ctx.agent.effort.as_str()),
                "commands": [],
                "images": false,
            }),
        ),
    );

    let mut pending_context = ctx.context_notes.unwrap_or_default();
    let mut pending_approval: Option<String> = None;
    let first_text = ctx.initial_prompt.unwrap_or_default();
    let mut initial = (ctx.send_initial_prompt
        && (!first_text.trim().is_empty() || !ctx.initial_attachments.is_empty()))
    .then_some(RuntimeCommand::Send {
        text: first_text,
        attachments: ctx.initial_attachments,
        codex_options: None,
        queue_id: None,
        approval_reviewer: ctx.approval_reviewer,
        event_data: None,
        context_notes: None,
    });

    if let Some(start) = ctx
        .kickoff
        .as_ref()
        .filter(|_| ctx.send_initial_prompt && initial.is_none())
    {
        crate::manager::acknowledge_context(&tx, &session_id, pending_context.receipt.take());
        assistant(
            &tx,
            &session_id,
            &format!(
                "收到：{}。我先确认完成标准和工作目录，然后把计划拆出来。",
                start.title
            ),
        );
        let steps = if start.steps.is_empty() {
            vec![
                ("确认完成标准与工作目录", "completed"),
                ("阅读相关代码与上下文", "inProgress"),
                ("实现改动并跑测试", "pending"),
                ("等你验收", "pending"),
            ]
        } else {
            start
                .steps
                .iter()
                .map(|(title, status)| (title.as_str(), *status))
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
    } else if initial.is_none() {
        if ctx.send_initial_prompt {
            assistant(
                &tx,
                &session_id,
                "你好，我是助手。你可以直接跟我对话，需要跟踪进度时再从对话创建 Todo。",
            );
        }
        emit(&tx, status_event(&session_id, SessionStatus::WaitingInput));
    }

    loop {
        let (command, record_user) = match initial.take() {
            Some(message) => (Some(message), false),
            None => (cmd_rx.recv().await, true),
        };
        let Some(command) = command else { break };
        match command {
            RuntimeCommand::Send {
                text,
                attachments,
                queue_id,
                event_data,
                context_notes,
                ..
            } => {
                if let Some(notes) = context_notes {
                    pending_context.merge_pending(notes);
                }
                crate::manager::acknowledge_context(&tx, &session_id, pending_context.receipt.take());
                if record_user {
                    tx.begin_send();
                    emit(
                        &tx,
                        crate::manager::user_message_event_with_data(
                            &session_id,
                            &text,
                            &attachments,
                            queue_id.as_deref(),
                            event_data.as_ref(),
                        ),
                    );
                }
                emit(&tx, status_event(&session_id, SessionStatus::Running));
                let mut turn = SessionEvent::new(&session_id, 0, SessionEventKind::TurnStarted);
                turn.status = Some("inProgress".to_string());
                emit(&tx, turn);

                if text.contains("[AGENTA_CHIEF_REVIEW]") {
                    let reply = fake_chief_review_reply(&text);
                    assistant(&tx, &session_id, reply);
                    let mut done =
                        SessionEvent::new(&session_id, 0, SessionEventKind::TurnCompleted);
                    done.status = Some("completed".to_string());
                    emit(&tx, done);
                    emit(&tx, status_event(&session_id, SessionStatus::WaitingInput));
                    continue;
                }

                let mut reply = if text.trim().is_empty() {
                    String::new()
                } else {
                    format!("我理解你的意思是：{}。", text.trim())
                };
                if !attachments.is_empty() {
                    let names = attachments
                        .iter()
                        .map(|file| file.name.as_str())
                        .collect::<Vec<_>>()
                        .join("、");
                    reply.push_str(&format!("已收到附件：{names}。"));
                }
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
            RuntimeCommand::Steer { reply, .. } => {
                let _ = reply.send(Err(anyhow::anyhow!("只有 Codex 会话支持追加消息")));
            }
            RuntimeCommand::Resume { reply, .. } => {
                tx.reject_send();
                let _ = reply.send(Err(anyhow::anyhow!("模拟运行时没有原生会话")));
            }
            RuntimeCommand::ConfigureAcpModel { reply, .. } => {
                let _ = reply.send(Err(anyhow::anyhow!("只有 ACP 会话支持此模型配置")));
            }
            RuntimeCommand::ConfigureAcpOption { reply, .. }
            | RuntimeCommand::ConfigureAcpEffort { reply, .. } => {
                let _ = reply.send(Err(anyhow::anyhow!("只有 ACP 会话支持此选项配置")));
            }
            RuntimeCommand::AnswerQuestion { reply, .. } => {
                let _ = reply.send(Err(anyhow::anyhow!("此运行时不提供这个对话操作")));
            }
            RuntimeCommand::ConfigurePermissions { reply, .. } => {
                let _ = reply.send(Err(anyhow::anyhow!("此运行时不提供这个对话操作")));
            }
            RuntimeCommand::Approve {
                approval_id,
                decision,
                reply,
                ..
            } => {
                if pending_approval.as_deref() != Some(approval_id.as_str()) {
                    if let Some(reply) = reply {
                        let _ = reply.send(Ok(()));
                    }
                    notice(&tx, &session_id, "这个审批已经处理过了。");
                    continue;
                }
                if let Some(reply) = reply {
                    let _ = reply.send(Ok(()));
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
            RuntimeCommand::Interrupt { expected_anchor } => {
                if !tx.permits_interrupt(expected_anchor.as_deref()) {
                    continue;
                }
                let mut turn = SessionEvent::new(&session_id, 0, SessionEventKind::TurnCompleted);
                turn.status = Some("interrupted".to_string());
                emit(&tx, turn);
                notice(&tx, &session_id, "已打断当前回合。");
                emit(&tx, status_event(&session_id, SessionStatus::WaitingInput));
            }
            RuntimeCommand::Hibernate { reply, .. } => {
                if pending_approval.is_none() && tx.hibernate(reply) {
                    break;
                }
            }
            RuntimeCommand::Stop => {
                emit(&tx, status_event(&session_id, SessionStatus::Interrupted));
                break;
            }
        }
    }
    Ok(())
}

fn fake_chief_review_reply(prompt: &str) -> &'static str {
    if prompt.contains("[FAKE_CHIEF_PASS_CONFLICT]") {
        return r#"{"verdict":"pass","checks":[{"criterion":"编译","passed":true,"note":"成功"},{"criterion":"回归测试","passed":false,"note":"有一条失败"}]}"#;
    }
    if prompt.contains("[FAKE_CHIEF_REJECT_CONFLICT]") {
        return r#"{"verdict":"reject","checks":[{"criterion":"回归测试","passed":true,"note":"全部通过"}],"feedback":"请返工"}"#;
    }
    if prompt.contains("[FAKE_CHIEF_NO_CHECKS]") {
        return r#"{"verdict":"pass"}"#;
    }
    if prompt.contains("[FAKE_CHIEF_INVALID_JSON]") {
        return "无法解析的纯文本输出";
    }
    if prompt.contains("[FAKE_CHIEF_ALWAYS_REJECT]")
        || (prompt.contains("[FAKE_CHIEF_REJECT_ONCE]") && prompt.contains("第 1/"))
    {
        return r#"{"verdict":"reject","summary":"初审未通过：尚缺验证证据。","checks":[{"criterion":"完成标准核对","passed":false,"note":"仍需补充验证结果"}],"feedback":"请补充验证结果并重新提交验收。"}"#;
    }
    r#"{"verdict":"pass","summary":"初审通过：交付说明与完成标准一致。","checks":[{"criterion":"完成标准核对","passed":true,"note":"已对照交付说明确认满足"}],"feedback":""}"#
}
