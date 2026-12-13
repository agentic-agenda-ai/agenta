//! Normalize the two ACP representations without mistaking a shell command for an MCP call.
use super::{tool_command, Value};

pub(super) const READ_TURN: &str = "agenta_allow_todo_reads_this_turn";

// A display label is not permission evidence. Require a structured call to
// this bridge, known read-only arguments and a provider's one-time grant.
pub(super) fn scoped_read(tool: &Value, options: &[Value]) -> bool {
    if tool["rawInput"]["ServerName"] != "agenta"
        || !options
            .iter()
            .any(|o| o["kind"] == "allow_once" && o["optionId"].is_string())
        || options.iter().any(|o| o["optionId"] == READ_TURN)
    {
        return false;
    }
    match call(tool) {
        Some(("get_todo_context", args)) => args.as_object().is_some_and(|m| m.is_empty()),
        Some(("check_delegations", args)) => args.as_object().is_some_and(|m| {
            m.iter().all(|(key, value)| match key.as_str() {
                "assignment_id" | "todo_id" => value.is_string(),
                "message_offset" => value.is_u64(),
                _ => false,
            })
        }),
        _ => false,
    }
}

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
    let target = field("assignment_id");
    let (title, detail) = match name {
        "get_todo_context" => (
            "读取 Todo 上下文",
            "查看当前任务、执行环境和小组成员。".into(),
        ),
        "recall" => ("检索记忆", "读取当前会话有权访问的历史记忆。".into()),
        "check_delegations" if target.is_empty() => {
            ("检查分工", "查看本 Todo 的成员进度和交付摘要。".into())
        }
        "check_delegations" => ("查看成员交付", format!("查看分工 {target} 的状态与回复。")),
        "delegate" => (
            "分派给成员",
            format!("{} · {}", field("agent"), field("title")),
        ),
        "steer_delegation" => ("指导成员", format!("{target} · {}", field("message"))),
        "accept_delegation" => ("采纳成员交付", format!("{target} · {}", field("note"))),
        "report_progress" => ("汇报进度", field("summary").into()),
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
    fn read_grants_require_structured_read_only_calls_and_one_time_options() {
        let once = [json!({"optionId":"one","kind":"allow_once"})];
        let read = json!({"kind":"execute","rawInput":{"ServerName":"agenta",
            "ToolName":"check_delegations","Arguments":{"assignment_id":"session"}}});
        assert!(scoped_read(&read, &once));
        assert!(!scoped_read(
            &read,
            &[json!({"optionId":"all", "kind":"allow_always"})]
        ));
        assert!(!scoped_read(
            &json!({"title":"mcp__agenta__get_todo_context"}),
            &once
        ));
        for (k, v) in [
            ("ToolName", "accept_delegation"),
            ("ServerName", "other"),
            ("command", "pwd"),
        ] {
            let mut changed = read.clone();
            changed["rawInput"][k] = json!(v);
            assert!(!scoped_read(&changed, &once));
        }
    }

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
        assert_eq!(super::super::tool_name("other", &dsh), "agenta/recall");
        assert_eq!(super::super::tool_name("execute", &ag), "agenta/delegate");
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
}
