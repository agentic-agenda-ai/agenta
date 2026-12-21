use agenta_protocol::{RuntimeCapabilities, SourceKind, Todo};

pub fn kickoff(todo: &Todo, cwd: &str) -> agenta_runtime::manager::SessionKickoff {
    use agenta_protocol::StepStatus;
    agenta_runtime::manager::SessionKickoff {
        prompt: todo_prompt(todo, cwd),
        title: todo.title.clone(),
        steps: todo
            .plan
            .iter()
            .map(|step| {
                let status = match step.status {
                    StepStatus::Done => "completed",
                    StepStatus::Running => "inProgress",
                    _ => "pending",
                };
                (step.title.clone(), status)
            })
            .collect(),
    }
}

/// Build the first message for a brand-new Todo session.
///
/// Keep this in one place: Codex and ACP both need the same context, and a
/// GitHub issue's body lives in `todo.description`. Dropping it here makes
/// issue-driven work lose the actual request.
pub fn todo_prompt(todo: &Todo, cwd: &str) -> String {
    let lark_group = todo.source.as_ref().is_some_and(|source| {
        source.kind == SourceKind::Lark
            && source
                .detail
                .as_deref()
                .and_then(|detail| serde_json::from_str::<serde_json::Value>(detail).ok())
                .is_some_and(|detail| {
                    detail["chatType"] == "group"
                        && ["messageId", "profile"].iter().all(|key| {
                            detail[*key]
                                .as_str()
                                .is_some_and(|value| !value.trim().is_empty())
                        })
                })
    });
    let mut prompt = format!("这是 Agenta 里的 Todo「{}」。\n", todo.title);
    if !todo.description.trim().is_empty() {
        prompt.push_str("\n背景与要求：\n");
        prompt.push_str(todo.description.trim());
        prompt.push('\n');
    }
    prompt.push_str(&format!(
        "\n完成标准：{}\n工作目录：{}\n",
        match (todo.done_when.trim(), lark_group) {
            ("", true) =>
                "按原消息中明确、可执行的要求直接开始，仅在缺少会阻碍执行或验收的关键条件时提问。",
            ("", false) => "（未填写，请先向我确认）",
            (done_when, _) => done_when,
        },
        cwd
    ));
    if let Some(source) = &todo.source {
        if let Some(url) = source.url.as_deref().filter(|url| !url.trim().is_empty()) {
            prompt.push_str(&format!("来源：{url}\n"));
        }
    }
    if lark_group {
        prompt.push_str("\n仅由主会话回复原话题。主会话完成 Todo 工作后，请将简短的最终结果通过 Agenta MCP 的 request_approval 提交 larkReply。Agenta 根据群触发设置自动授权或请用户批准，再回复原话题。进度、告警和等待中的事项请留在 Todo 对话里。用户明确要求不回帖时，跳过这一步。\n");
    }
    prompt.push_str("\n请先快速阅读必要的上下文，给出简短计划，然后开始执行。需要我批准时再停下来；不要修改 Todo 之外的文件。");
    prompt
}

/// Tells the model the Agenta tools' behavioral rules. Tool schemas already
/// publish parameters, so keep this short and focused on cross-tool policy.
pub fn agent_tools_hint(is_lead: bool, capabilities: RuntimeCapabilities) -> String {
    let question_rule = if capabilities.native_async_question {
        "- 需用户决定优先用运行时原生异步提问工具；仅需持久挂单到 Todo「需要我」队列（跨会话/离线待办）时才用 ask_user；禁止用普通文本提问替代。"
    } else if capabilities.native_blocking_question {
        "- 需用户决定且可边做边问用 ask_user(mode=continue) 存「需要我」；必须暂停等待答复时优先使用运行时原生提问工具，禁止用普通文本提问替代。"
    } else {
        "- 需用户决定用 ask_user 存「需要我」，禁止用普通文本提问替代；可并行 mode=continue，否则 mode=await。"
    };
    let wait_rule = if capabilities.native_schedule {
        "- 不要 sleep 或轮询。短时等待优先用运行时原生 schedule；长时间或需跨重启的等待用 schedule_followup 并结束本轮，收到时间才告知，失败说明；不用 cancel_followup。"
    } else {
        "- 不要 sleep 或轮询。等待用 schedule_followup 结束本轮，收到时间才告知，失败说明；不用 cancel_followup。"
    };
    let mut hint = format!(
        "MCP 规则：\n\
         - 仅变更/恢复/成员查 get_todo_context；资料读文件或 read_memory，检索 recall。\n\
         {wait_rule}\n\
         {question_rule}\n\
         - 外部写入用 request_approval：PR 评论/主会话 todoComplete/larkReply 飞书；建 PR 用 link_pull_request，其余 create_todo。\n\
         - 报告/图表用 register_artifact。",
    );
    if is_lead {
        hint.push_str(
            "\n- 组长：delegate 派工写清边界和验证，并行 fresh_session=true。\
             保留 assignment_id；steer_delegation 指导/重试(resume_failed=true)，accept_delegation 采纳；\
             换人 delegate(replaces_assignment_id=...)，接手/放弃 cancel_delegation(taken_over=...)。\
             排队/发送中仅表示未确认送达，勿重复提交；队列暂停先查成员，中断须用户恢复。\
             成员回复且空闲后自动通知，可结束本轮；收到通知优先按 assignment_id 查回复，或用 check_delegations 查未结案分工，勿短间隔重复轮询。\
             采纳不完成主 Todo，验证后 request_approval(todoComplete) 验收。",
        );
    } else {
        hint.push_str(
            "\n- 若本会话承担组长分配的分工，只做分工范围内的工作，遇阻直接说明原因。\
             完成后直接回复结论、证据和未决问题，交组长汇总，无需等待采纳。\
             承担分工时不要再次分派，也不要调用 request_approval(todoComplete)。",
        );
    }
    hint
}

#[cfg(test)]
mod tests {
    use super::*;
    use agenta_protocol::{PermissionSwitchMode, SourceRef};

    fn codex_capabilities() -> RuntimeCapabilities {
        RuntimeCapabilities {
            native_async_question: true,
            native_blocking_question: true,
            supports_async_midturn_messages: true,
            ..Default::default()
        }
    }

    fn antigravity_capabilities() -> RuntimeCapabilities {
        RuntimeCapabilities {
            native_schedule: true,
            native_blocking_question: true,
            permission_switch: PermissionSwitchMode::ReconnectSameSession,
            ..Default::default()
        }
    }

    #[test]
    fn tool_hints_keep_behavior_rules_short_and_hide_lead_tools_from_members() {
        let lead = agent_tools_hint(true, codex_capabilities());
        // The previous Codex lead hint was 1470 characters; the condensed
        // version must stay at or below half that size.
        assert!(
            lead.chars().count() * 2 <= 1470,
            "lead hint is {} chars",
            lead.chars().count()
        );
        assert!(lead.contains("get_todo_context") && lead.contains("recall"));
        assert!(lead.contains("不要 sleep 或轮询"));
        assert!(lead.contains("schedule_followup") && lead.contains("cancel_followup"));
        assert!(lead.contains("ask_user") && !lead.contains("mode=continue"));
        assert!(lead.contains("禁止用普通文本提问替代"));
        assert!(lead.contains("request_approval") && lead.contains("todoComplete"));
        assert!(lead.contains("larkReply") && lead.contains("link_pull_request"));
        assert!(lead.contains("create_todo"));
        assert!(lead.contains("register_artifact"));
        assert!(lead.contains("delegate") && lead.contains("assignment_id"));
        assert!(lead.contains("fresh_session=true"));
        assert!(lead.contains("check_delegations"));
        assert!(lead.contains("steer_delegation"));
        assert!(lead.contains("accept_delegation"));
        assert!(lead.contains("cancel_delegation") && lead.contains("taken_over"));
        assert!(lead.contains("resume_failed=true"));
        assert!(lead.contains("replaces_assignment_id"));
        assert!(lead.contains("队列暂停") && lead.contains("采纳不完成主 Todo"));
        assert!(lead.contains(
            "排队/发送中仅表示未确认送达，勿重复提交；队列暂停先查成员，中断须用户恢复。"
        ));
        assert!(lead.contains("自动通知"));
        assert!(lead.contains("收到通知优先按 assignment_id 查回复"));
        assert!(lead.contains("check_delegations 查未结案分工"));
        assert!(lead.contains("勿短间隔重复轮询"));
        assert!(!lead.contains("先查全部分工"));
        assert!(!lead.contains("report_progress"));
        assert!(!lead.contains("reuse_session_id"));
        assert!(!lead.contains("delay_seconds"));
        assert!(!lead.contains("原生 schedule"));

        let member = agent_tools_hint(false, codex_capabilities());
        assert!(!member.contains("report_progress"));
        assert!(member.contains("register_artifact"));
        assert!(member.contains("若本会话承担组长分配的分工"));
        assert!(member.contains("只做分工范围内的工作"));
        assert!(member.contains("遇阻直接说明原因"));
        assert!(member.contains("直接回复结论"));
        assert!(
            member.contains("承担分工时不要再次分派，也不要调用 request_approval(todoComplete)")
        );
        for lead_tool in [
            "delegate",
            "check_delegations",
            "steer_delegation",
            "accept_delegation",
            "cancel_delegation",
            "assignment_id",
            "fresh_session",
            "resume_failed",
            "replaces_assignment_id",
            "taken_over",
        ] {
            assert!(
                !member.contains(lead_tool),
                "member hint leaked lead tool {lead_tool}"
            );
        }

        let ag = agent_tools_hint(true, antigravity_capabilities());
        assert!(ag.contains("原生 schedule"));
        assert!(ag.contains("长时间或需跨重启的等待用 schedule_followup"));

        let dsh = agent_tools_hint(
            true,
            RuntimeCapabilities {
                permission_switch: PermissionSwitchMode::LaunchOnly,
                ..Default::default()
            },
        );
        assert!(!dsh.contains("原生 schedule"));
        assert!(dsh.contains("mode=await"));
        assert!(lead.contains("原生异步提问"));
        assert!(lead.contains("持久挂单到 Todo「需要我」队列（跨会话/离线待办）"));
        assert!(!lead.contains("45 秒") && !lead.contains("ACP"));
        assert!(ag.contains("原生提问工具") && ag.contains("mode=continue"));
        assert!(ag.contains("必须暂停等待答复时优先使用运行时原生提问工具"));
        assert!(!ag.contains("原生异步提问"));
        let blocking = agent_tools_hint(
            false,
            RuntimeCapabilities {
                native_blocking_question: true,
                ..Default::default()
            },
        );
        assert!(blocking.contains("原生提问工具") && !blocking.contains("原生 schedule"));
        assert!(dsh.contains("mode=await") && !dsh.contains("原生提问"));
        let claude = agent_tools_hint(true, agenta_protocol::RuntimeKind::Claude.capabilities());
        assert!(claude.contains("必须暂停等待答复时优先使用运行时原生提问工具"));
        assert!(!claude.contains("原生 schedule"));
    }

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

    #[test]
    fn lark_group_prompt_requests_a_final_reply_after_work() {
        let mut todo = Todo::new("计算 6 × 7");
        todo.description = "计算 6 × 7，给出结果。".into();
        todo.done_when = " \n ".into();
        todo.source = Some(SourceRef {
            kind: SourceKind::Lark,
            label: "飞书 · 群聊".into(),
            url: None,
            external_id: Some("om_1".into()),
            detail: Some(
                serde_json::json!({
                    "chatType": "group", "messageId": "om_1", "profile": "bot-a"
                })
                .to_string(),
            ),
        });

        let prompt = todo_prompt(&todo, "/tmp/agenta");
        assert!(prompt.contains(&todo.description));
        assert!(prompt.contains("按原消息中明确、可执行的要求直接开始"));
        assert!(prompt.contains("仅在缺少会阻碍执行或验收的关键条件时提问"));
        assert!(!prompt.contains("请先向我确认"));
        assert!(prompt.contains("完成 Todo 工作后，请将简短的最终结果"));
        assert!(prompt.contains("仅由主会话回复原话题"));
        assert!(prompt.contains("request_approval 提交 larkReply"));
        assert!(prompt.contains("进度、告警和等待中的事项请留在 Todo 对话里"));
        assert!(prompt.contains("用户明确要求不回帖时，跳过这一步"));

        todo.done_when = "给出算式并验证结果".into();
        let prompt = todo_prompt(&todo, "/tmp/agenta");
        assert!(prompt.contains("完成标准：给出算式并验证结果"));
        assert!(!prompt.contains("按原消息中明确、可执行的要求直接开始"));
    }

    #[test]
    fn missing_completion_criteria_keep_confirmation_for_other_sources() {
        let mut todo = Todo::new("整理结果");
        assert!(todo_prompt(&todo, "/tmp/agenta").contains("未填写，请先向我确认"));
        for (kind, detail) in [
            (
                SourceKind::Lark,
                r#"{"chatType":"p2p","messageId":"om_1","profile":"bot-a"}"#,
            ),
            (
                SourceKind::Lark,
                r#"{"chatType":"group","messageId":"om_1","profile":" "}"#,
            ),
            (
                SourceKind::Github,
                r#"{"chatType":"group","messageId":"om_1","profile":"bot-a"}"#,
            ),
        ] {
            todo.source = Some(SourceRef {
                kind,
                label: "来源".into(),
                url: None,
                external_id: None,
                detail: Some(detail.into()),
            });
            let prompt = todo_prompt(&todo, "/tmp/agenta");
            assert!(
                prompt.contains("未填写，请先向我确认"),
                "{kind:?}: {detail}"
            );
            assert!(!prompt.contains("larkReply"), "{kind:?}: {detail}");
        }
    }
}
