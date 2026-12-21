//! Normalize the two ACP representations without mistaking a shell command for an MCP call.
use super::tools::tool_command;
use serde_json::Value;

fn local_review(action: &Value) -> bool {
    let expected = serde_json::json!({"kind":"todoComplete"});
    *action == expected
        || action
            .as_str()
            .and_then(|s| serde_json::from_str::<Value>(s).ok())
            .as_ref()
            == Some(&expected)
}

pub(super) fn call(update: &Value) -> Option<(&str, &Value)> {
    if tool_command(update).is_some()
        || !matches!(update["kind"].as_str(), None | Some("execute" | "other"))
    {
        return None;
    }
    let raw = &update["rawInput"];
    let (name, args) = if raw["ServerName"] == "agenta" {
        (raw["ToolName"].as_str()?, &raw["Arguments"])
    } else if raw["ServerName"].is_null()
        && raw["server"].is_null()
        && raw["serverName"].is_null()
        && raw["server_name"].is_null()
    {
        (
            update["title"].as_str()?.strip_prefix("mcp__agenta__")?,
            raw,
        )
    } else {
        return None;
    };
    (!name.is_empty() && name.bytes().all(|c| c == b'_' || c.is_ascii_lowercase()))
        .then_some((name, args))
}

pub(super) fn approval(name: &str, args: &Value) -> (String, String) {
    let field = |key: &str| args[key].as_str().unwrap_or("").trim();
    let assignment_target = field("assignment_id");
    let target = if assignment_target.is_empty() {
        field("todo_id")
    } else {
        assignment_target
    };
    let (title, detail) = match name {
        "get_todo_context" => (
            "读取 Todo 上下文",
            "查看当前任务、执行环境和小组成员。".into(),
        ),
        "read_memory" => ("读取资料", "按 ID 读取当前会话有权访问的资料。".into()),
        "recall" => ("检索记忆", "读取当前会话有权访问的历史记忆。".into()),
        "check_delegations" if target.is_empty() => {
            ("检查分工", "查看本 Todo 的成员进度和交付摘要。".into())
        }
        "check_delegations" => ("查看成员交付", format!("查看分工 {target} 的状态与回复。")),
        "delegate" => {
            let replaces = field("replaces_assignment_id");
            if replaces.is_empty() {
                (
                    "分派给成员",
                    format!("{} · {}", field("agent"), field("title")),
                )
            } else {
                (
                    "改派给成员",
                    format!("{} · {} · 替换 {replaces}", field("agent"), field("title")),
                )
            }
        }
        "steer_delegation" => (
            if args["resume_failed"].as_bool() == Some(true) {
                "重试失败成员"
            } else {
                "指导成员"
            },
            format!("{target} · {}", field("message")),
        ),
        "cancel_delegation" => {
            let taken_over = args["taken_over"].as_bool() == Some(true);
            let reason = field("reason");
            let detail = match (target.is_empty(), reason.is_empty()) {
                (false, false) => format!("{target} · {reason}"),
                (false, true) => target.to_string(),
                (true, false) => reason.to_string(),
                (true, true) => String::new(),
            };
            (
                if taken_over {
                    "接管成员分工"
                } else {
                    "取消成员分工"
                },
                detail,
            )
        }
        "accept_delegation" => ("采纳成员交付", format!("{target} · {}", field("note"))),
        "report_progress" => ("汇报进度", field("summary").into()),
        "register_artifact" => ("登记交付物", field("path").into()),
        "schedule_followup" => (
            "安排定时跟进",
            match args["delay_seconds"].as_u64() {
                Some(n) => format!("{n} 秒后唤醒当前会话。{}", field("prompt")),
                None => field("prompt").into(),
            },
        ),
        "cancel_followup" => ("取消定时跟进", "取消当前会话已经安排的跟进。".into()),
        "ask_user" => ("向你提问", field("question").into()),
        "request_approval" if local_review(&args["action"]) => (
            "提交 Todo 验收申请",
            "允许后将生成待验收项，仍需你单独确认完成。".into(),
        ),
        "request_approval" => ("提交审批申请", field("title").into()),
        _ => ("调用 Agenta 工具", name.into()),
    };
    let mut detail: String = detail.trim().chars().take(240).collect();
    if detail.chars().count() == 240 {
        detail.push('…');
    }
    (title.into(), detail)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn recognizes_both_providers_but_never_relabels_commands_or_foreign_tools() {
        let ag = json!({"kind":"execute", "rawInput":{"ServerName":"agenta","ToolName":"delegate",
            "Arguments":{"agent":"DSH", "title":"用例", "prompt":"private"}}});
        let (name, args) = call(&ag).unwrap();
        assert_eq!(
            approval(name, args),
            ("分派给成员".into(), "DSH · 用例".into())
        );
        let dsh = json!({"kind":"other","title":"mcp__agenta__recall","rawInput":{"limit":2}});
        assert_eq!(call(&dsh).unwrap().1["limit"], 2);
        assert_eq!(super::super::tools::tool_name("other", &dsh), "agenta/recall");
        assert_eq!(super::super::tools::tool_name("execute", &ag), "agenta/delegate");
        for raw in [
            json!({"command":"pwd"}),
            json!({"ServerName":"foreign","ToolName":"recall"}),
        ] {
            assert!(
                call(&json!({"kind":"execute","title":"mcp__agenta__recall","rawInput":raw}))
                    .is_none()
            );
        }
        assert!(approval(
            "request_approval",
            &json!({"action":{"kind":"todoComplete"}})
        )
        .1
        .contains("单独确认"));
    }

    #[test]
    fn delegation_lifecycle_calls_get_specific_approval_labels() {
        assert_eq!(
            approval(
                "cancel_delegation",
                &json!({"assignment_id":"worker", "reason":"模型持续满载", "taken_over":true})
            ),
            ("接管成员分工".into(), "worker · 模型持续满载".into())
        );
        assert_eq!(
            approval(
                "cancel_delegation",
                &json!({"todo_id":"child", "reason":"不再需要"})
            ),
            ("取消成员分工".into(), "child · 不再需要".into())
        );
        assert_eq!(
            approval(
                "steer_delegation",
                &json!({"assignment_id":"worker", "message":"重试", "resume_failed":true})
            ),
            ("重试失败成员".into(), "worker · 重试".into())
        );
        assert_eq!(
            approval(
                "delegate",
                &json!({
                    "agent":"DSH", "title":"用例", "prompt":"private",
                    "replaces_assignment_id":"old"
                })
            ),
            ("改派给成员".into(), "DSH · 用例 · 替换 old".into())
        );
        assert_eq!(
            approval("check_delegations", &json!({"todo_id":"child"})),
            (
                "查看成员交付".into(),
                "查看分工 child 的状态与回复。".into()
            )
        );
        assert_eq!(
            approval(
                "register_artifact",
                &json!({"path":" reports/REPORT.md ", "title":"报告"})
            ),
            ("登记交付物".into(), "reports/REPORT.md".into())
        );
    }
}
