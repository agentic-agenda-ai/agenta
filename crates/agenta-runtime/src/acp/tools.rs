//! Normalize ACP tool call updates into Agenta's tool events.

use super::agenta_tools;
use serde_json::{json, Value};

pub(super) fn tool_command(update: &Value) -> Option<&str> {
    [
        "/rawInput/CommandLine",
        "/rawInput/command_line",
        "/rawInput/commandLine",
        "/rawInput/command",
        "/rawOutput/commandLine",
        "/rawOutput/command_line",
    ]
    .iter()
    .find_map(|path| {
        update
            .pointer(path)
            .and_then(Value::as_str)
            .filter(|value| !value.trim().is_empty())
    })
}

pub(super) fn tool_cwd(update: &Value) -> Option<&str> {
    [
        "/rawInput/Cwd",
        "/rawInput/WorkingDirectory",
        "/rawInput/working_dir",
        "/rawInput/workingDir",
        "/rawInput/cwd",
        "/rawOutput/workingDir",
        "/rawOutput/working_dir",
    ]
    .iter()
    .find_map(|path| update.pointer(path).and_then(Value::as_str))
}

pub(super) fn tool_exit_code(update: &Value) -> Option<i64> {
    update
        .pointer("/rawOutput/exitCode")
        .or_else(|| update.pointer("/rawOutput/exit_code"))
        .and_then(Value::as_i64)
}

pub(super) fn tool_name(kind: &str, update: &Value) -> String {
    if let Some((name, _)) = agenta_tools::call(update) {
        return format!("agenta/{name}");
    }
    match kind {
        "execute" => "bash",
        "read" => "read",
        "edit" => "edit",
        "delete" => "delete",
        "move" => "move",
        "search" => "search",
        "fetch" => "fetch",
        "think" => "think",
        _ if tool_command(update).is_some() => "bash",
        _ => "tool",
    }
    .to_owned()
}

pub(super) fn tool_text(update: &Value) -> Option<String> {
    if let Some(output) = [
        "combinedOutput",
        "combined_output",
        "output",
        "text",
        "error",
    ]
    .iter()
    .find_map(|key| update["rawOutput"].get(key).and_then(Value::as_str))
    {
        return Some(output.to_owned());
    }
    if let Some(output) = update["rawOutput"].as_str() {
        return Some(output.to_owned());
    }
    let content = update.get("content")?.as_array()?;
    let mut out = String::new();
    for item in content {
        if item.get("type").and_then(Value::as_str) == Some("content") {
            if let Some(text) = item.pointer("/content/text").and_then(Value::as_str) {
                if !out.is_empty() {
                    out.push('\n');
                }
                out.push_str(text);
            }
        } else if item.get("type").and_then(Value::as_str) == Some("diff") {
            let path = item.get("path").and_then(Value::as_str).unwrap_or("file");
            if !out.is_empty() {
                out.push('\n');
            }
            out.push_str(path);
        }
    }
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

pub(super) fn tool_changes(update: &Value) -> Vec<Value> {
    let Some(content) = update.get("content").and_then(Value::as_array) else {
        return Vec::new();
    };
    content
        .iter()
        .filter(|item| item.get("type").and_then(Value::as_str) == Some("diff"))
        .map(|item| {
            let old_text = item.get("oldText").and_then(Value::as_str).unwrap_or("");
            let new_text = item.get("newText").and_then(Value::as_str).unwrap_or("");
            let additions = new_text.lines().count();
            let deletions = old_text.lines().count();
            json!({
                "path": item.get("path").and_then(Value::as_str).unwrap_or("file"),
                "additions": additions,
                "deletions": deletions,
                "kind": "update",
            })
        })
        .collect()
}
