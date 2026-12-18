//! Scoped delegation receipts. Only a pre-query daemon needs local selection.
use super::{describe, describe_with_preview, status_label, Bridge, RpcFailure};
use serde_json::{json, Value};
use std::cmp::Reverse;

const MAX_CLOSED: u64 = 50;
const HISTORY: [(&str, &str); 4] = [
    ("accepted", "已采纳"),
    ("cancelled", "已取消"),
    ("takenOver", "组长接管"),
    ("legacyClosed", "旧子 Todo 已结案"),
];

impl Bridge {
    pub(super) fn check_delegations(&self, args: &Value) -> Result<String, RpcFailure> {
        let mut params = self.delegation_params(args, false)?;
        let target = params["assignmentId"].as_str().map(str::to_owned);
        if let Some(offset) = args.get("message_offset") {
            if target.is_none() || !offset.as_u64().is_some_and(|n| n <= u32::MAX.into()) {
                return Err(RpcFailure::Protocol(
                    -32602,
                    "续读需要指定分工和非负整数 message_offset".into(),
                ));
            }
            params["messageOffset"] = offset.clone();
        }
        let scope = match args.get("scope") {
            None => "open",
            Some(Value::String(s)) if matches!(s.as_str(), "open" | "recent" | "all") => s,
            _ => {
                return Err(RpcFailure::Protocol(
                    -32602,
                    "scope 必须是 open、recent 或 all".into(),
                ))
            }
        };
        let limit = match args.get("limit") {
            None => {
                if scope == "recent" {
                    10
                } else {
                    MAX_CLOSED
                }
            }
            Some(v) => v
                .as_u64()
                .filter(|n| (1..=MAX_CLOSED).contains(n))
                .ok_or_else(|| RpcFailure::Protocol(-32602, "limit 必须在 1 到 50 之间".into()))?,
        };
        if target.is_none() {
            params["scope"] = json!(scope);
            if args.get("limit").is_some() {
                params["limit"] = json!(limit);
            }
        }
        let result = match self.rpc("delegation.query", params.clone()) {
            Ok(value) => value,
            Err(RpcFailure::DaemonRpc(-32601, _)) => {
                // Keep the legacy wire request identical to pre-upgrade calls.
                if let Some(map) = params.as_object_mut() {
                    map.remove("scope");
                    map.remove("limit");
                }
                let old = self.rpc("delegation.list", params)?;
                legacy_result(old, scope, limit as usize, target.is_some())?
            }
            Err(e) => return Err(e),
        };
        render(&result, scope, target.as_deref())
    }
}

fn id(item: &Value) -> &str {
    let key = if item["assignment"].is_object() {
        &item["sessionId"]
    } else {
        &item["todo"]["id"]
    };
    key.as_str().unwrap_or_default()
}

fn closed_kind(item: &Value) -> Option<usize> {
    let assignment = &item["assignment"];
    if assignment.is_object() {
        if assignment["acceptedAt"].is_string() {
            Some(0)
        } else if assignment["takenOverByLead"] == true {
            Some(2)
        } else if assignment["cancelledAt"].is_string() {
            Some(1)
        } else {
            None
        }
    } else {
        matches!(item["todo"]["status"].as_str(), Some("done" | "archived")).then_some(3)
    }
}

pub(super) fn member_status(item: &Value) -> &'static str {
    closed_kind(item).map_or("未采纳", |n| HISTORY[n].1)
}

fn closed_at(item: &Value) -> &str {
    item["assignment"]["acceptedAt"]
        .as_str()
        .or_else(|| item["assignment"]["cancelledAt"].as_str())
        .or_else(|| item["todo"]["updatedAt"].as_str())
        .unwrap_or_default()
}

fn legacy_result(
    old: Value,
    scope: &str,
    limit: usize,
    targeted: bool,
) -> Result<Value, RpcFailure> {
    let Value::Array(items) = old else {
        return Err(RpcFailure::Daemon("分工列表格式无效".into()));
    };
    if targeted {
        return Ok(json!({"items":items}));
    }
    let mut counts = [0usize; 4];
    let mut open = Vec::new();
    let mut closed = Vec::new();
    for item in items {
        if let Some(kind) = closed_kind(&item) {
            counts[kind] += 1;
            if scope != "open" {
                closed.push(item);
            }
        } else {
            open.push(item);
        }
    }
    // Old lists already preserve descending session update time within each rank.
    open.sort_by_key(|item| match item["sessionStatus"].as_str() {
        _ if item["pendingApproval"].is_string() => 0,
        Some("waiting_approval" | "failed" | "interrupted") => 0,
        Some("completed" | "waiting_input") => 1,
        Some("running" | "starting") => 2,
        _ => 3,
    });
    closed.sort_by(|a, b| (Reverse(closed_at(a)), id(a)).cmp(&(Reverse(closed_at(b)), id(b))));
    let hidden = counts.iter().sum::<usize>() - limit.min(closed.len());
    open.extend(closed.into_iter().take(limit));
    let mut result = json!({"hiddenClosed":hidden,"counts":{}});
    result["items"] = Value::Array(open);
    for ((key, _), n) in HISTORY.into_iter().zip(counts) {
        result["counts"][key] = json!(n);
    }
    Ok(result)
}

fn closed_line(item: &Value, kind: usize) -> String {
    let agent = item["agentName"].as_str().unwrap_or("未分配");
    let assignment = &item["assignment"];
    let todo = &item["todo"];
    let mut text = if assignment.is_object() {
        let title = assignment["title"].as_str().unwrap_or("(未命名分工)");
        format!(
            "- [{}] {title} · {agent} · assignment_id={}",
            HISTORY[kind].1,
            id(item)
        )
    } else {
        let status = status_label(todo["status"].as_str().unwrap_or(""));
        let progress = todo["progress"].as_i64().unwrap_or(0);
        let title = todo["title"].as_str().unwrap_or("(无标题)");
        format!(
            "- [{status} {progress}%] {title} · {agent} · Todo ID: {}",
            id(item)
        )
    };
    if let Some(date) = closed_at(item).get(..16) {
        text.push_str(&format!(" · {}", date.replace('T', " ")));
    }
    if let Some(history) = item["assignmentHistory"]
        .as_array()
        .filter(|h| !h.is_empty())
    {
        text.push_str(&format!("（含此前 {} 轮历史）", history.len()));
    }
    if let Some(reason) = assignment["cancelReason"]
        .as_str()
        .map(str::trim)
        .filter(|r| !r.is_empty())
    {
        text.push_str(&format!(" · 原因：{reason:.60}"));
    }
    text.replace(['\r', '\n'], " ")
}

fn render(result: &Value, scope: &str, target: Option<&str>) -> Result<String, RpcFailure> {
    let items = result["items"]
        .as_array()
        .ok_or_else(|| RpcFailure::Daemon("分工查询结果格式无效".into()))?;
    if let Some(target) = target {
        return Ok(items
            .iter()
            .find(|item| id(item) == target)
            .map(describe)
            .unwrap_or_else(|| "未找到这项分工，请核对 assignment_id 或旧版 todo_id。".into()));
    }
    let hidden = result["hiddenClosed"].as_u64().unwrap_or(0);
    let summary = HISTORY
        .iter()
        .filter_map(|&(key, label)| {
            let n = result["counts"][key].as_u64()?;
            (n > 0).then(|| format!("{n} 项{label}"))
        })
        .collect::<Vec<_>>()
        .join("、");
    if items.is_empty() {
        return Ok(if summary.is_empty() {
            "当前 Todo 还没有成员分工。".into()
        } else {
            format!("当前没有未结案分工（另有 {summary}；如需回看历史请传 scope=\"recent\"，或指定 assignment_id 查看单条详情）。")
        });
    }
    let mut lines = items
        .iter()
        .map(|item| match closed_kind(item) {
            Some(kind) => closed_line(item, kind),
            None => describe_with_preview(item, true),
        })
        .collect::<Vec<_>>();
    if hidden > 0 {
        lines.push(if scope=="open" {
            format!("另有 {summary} 未展开（传 scope=\"recent\" 查看最近历史，或指定 assignment_id 查单条详情）。")
        }else{
            format!("还有 {hidden} 项更早的已结案分工未显示，可调大 limit（最大 50）或按 assignment_id 查询。")
        });
    }
    Ok(lines.join("\n"))
}
