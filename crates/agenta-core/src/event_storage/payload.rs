//! Bound persisted tool payloads and drop output duplicated across fields.
use agenta_protocol::{SessionEvent, SessionEventKind as Kind};
use serde_json::Value;

pub(super) const TOOL_LIMIT: usize = 32 * 1024;
pub(super) const ROW_LIMIT: usize = 48 * 1024;
const MARK: &str = "\n… [Agenta 已截断过长的工具输出，保留首尾] …\n";
const MIN_STRING: usize = MARK.len() + 64;
const MAX_SHRINK_ROUNDS: usize = 64;

fn bound_to(text: &mut String, limit: usize) {
    if text.len() <= limit {
        return;
    }
    if limit <= MARK.len() {
        let mut end = limit;
        while end > 0 && !text.is_char_boundary(end) {
            end -= 1;
        }
        text.truncate(end);
        return;
    }
    let keep = limit - MARK.len();
    let half = keep / 2;
    let mut start = half;
    while start > 0 && !text.is_char_boundary(start) {
        start -= 1;
    }
    let mut end = text.len() - half;
    while end < text.len() && !text.is_char_boundary(end) {
        end += 1;
    }
    if start > end {
        start = end;
    }
    text.replace_range(start..end, MARK);
}

fn is_dedup_key(key: &str) -> bool {
    matches!(
        key,
        "rawOutput"
            | "combinedOutput"
            | "combined_output"
            | "output"
            | "stdout"
            | "stderr"
            | "text"
            | "aggregatedOutput"
            | "aggregated_output"
            | "content"
            | "result"
    )
}

fn is_output_container(key: &str) -> bool {
    matches!(
        key,
        "rawOutput" | "content" | "result" | "item" | "aggregatedOutput" | "aggregated_output"
    )
}

/// Strip strings equal to `event.text` from known output containers. Only
/// duplicate copies are removed; metadata such as exitCode and rawInput stays.
fn dedup_value(value: &mut Value, canonical: &str, preserve_content: bool, allow: bool) {
    match value {
        Value::Array(items) => {
            for item in items {
                dedup_value(item, canonical, preserve_content, allow);
            }
        }
        Value::Object(map) => {
            let keys: Vec<String> = map.keys().cloned().collect();
            for key in keys {
                let is_content = matches!(key.as_str(), "content" | "result");
                let can_strip = allow && !(preserve_content && is_content);
                if can_strip && is_dedup_key(&key) {
                    let is_duplicate =
                        matches!(map.get(&key), Some(Value::String(text)) if text == canonical);
                    let keep_raw = preserve_content
                        && key == "rawOutput"
                        && map.get("content").is_none()
                        && map.get("result").is_none();
                    if is_duplicate && !keep_raw {
                        map.remove(&key);
                        continue;
                    }
                }
                if can_strip && is_output_container(&key) {
                    if let Some(child) = map.get_mut(&key) {
                        dedup_value(child, canonical, preserve_content, true);
                    }
                }
            }
        }
        _ => {}
    }
}

/// Agenta receipts are reconstructed from `data.content`/`data.result` by the
/// UI, so keep that structured copy and only deduplicate plain output fields.
fn is_agenta_tool(event: &SessionEvent) -> bool {
    if event
        .tool
        .as_deref()
        .is_some_and(|tool| tool.starts_with("agenta/"))
    {
        return true;
    }
    if event
        .title
        .as_deref()
        .is_some_and(|title| title.starts_with("mcp__agenta__"))
    {
        return true;
    }
    let Some(data) = event.data.as_ref() else {
        return false;
    };
    let input = data.get("rawInput").or_else(|| data.get("arguments"));
    let Some(input) = input else {
        return false;
    };
    ["ServerName", "serverName", "server_name", "server"]
        .iter()
        .any(|key| {
            input
                .get(key)
                .and_then(Value::as_str)
                .is_some_and(|server| server.eq_ignore_ascii_case("agenta"))
        })
}

fn bound_value_strings(value: &mut Value) {
    match value {
        Value::String(text) => bound_to(text, TOOL_LIMIT),
        Value::Array(items) => {
            for item in items {
                bound_value_strings(item);
            }
        }
        Value::Object(map) => {
            for child in map.values_mut() {
                bound_value_strings(child);
            }
        }
        _ => {}
    }
}

fn max_data_string_len(value: &Value) -> usize {
    match value {
        Value::String(text) => text.len(),
        Value::Array(items) => items.iter().map(max_data_string_len).max().unwrap_or(0),
        Value::Object(map) => map.values().map(max_data_string_len).max().unwrap_or(0),
        _ => 0,
    }
}

fn shrink_first_string(value: &mut Value, max_len: usize, limit: usize) -> bool {
    match value {
        Value::String(text) if text.len() == max_len => {
            bound_to(text, limit);
            true
        }
        Value::Array(items) => {
            for item in items {
                if shrink_first_string(item, max_len, limit) {
                    return true;
                }
            }
            false
        }
        Value::Object(map) => {
            for child in map.values_mut() {
                if shrink_first_string(child, max_len, limit) {
                    return true;
                }
            }
            false
        }
        _ => false,
    }
}

fn drop_largest_payload(event: &mut SessionEvent) -> bool {
    let Some(map) = event.data.as_mut().and_then(Value::as_object_mut) else {
        return false;
    };
    let mut best: Option<(usize, &'static str)> = None;
    for key in [
        "rawOutput",
        "content",
        "result",
        "rawInput",
        "item",
        "aggregatedOutput",
        "aggregated_output",
    ] {
        let Some(value) = map.get(key) else {
            continue;
        };
        let len = serde_json::to_string(value).map_or(0, |json| json.len());
        if len > 0 && best.map_or(true, |(best_len, _)| len > best_len) {
            best = Some((len, key));
        }
    }
    let Some((_, key)) = best else {
        return false;
    };
    map.remove(key).is_some()
}

fn shrink_row(event: &mut SessionEvent) {
    for _ in 0..MAX_SHRINK_ROUNDS {
        let Ok(json) = serde_json::to_string(event) else {
            return;
        };
        if json.len() <= ROW_LIMIT {
            return;
        }
        let excess = json.len() - ROW_LIMIT;
        let text_len = event.text.as_ref().map_or(0, |text| text.len());
        let data_len = event.data.as_ref().map_or(0, max_data_string_len);
        let max_len = text_len.max(data_len);
        if max_len <= MIN_STRING {
            if !drop_largest_payload(event) {
                return;
            }
            continue;
        }
        let target = max_len.saturating_sub(excess).max(MIN_STRING);
        if text_len == max_len && text_len > target {
            if let Some(text) = event.text.as_mut() {
                bound_to(text, target);
            }
        } else {
            let shrunk = event
                .data
                .as_mut()
                .is_some_and(|data| shrink_first_string(data, max_len, target));
            if !shrunk && !drop_largest_payload(event) {
                return;
            }
        }
    }
    // Many medium-sized fields can exceed the round cap. Drop optional payload
    // containers rather than persisting an oversized row.
    for _ in 0..8 {
        let Ok(json) = serde_json::to_string(event) else {
            return;
        };
        if json.len() <= ROW_LIMIT || !drop_largest_payload(event) {
            return;
        }
    }
}

pub(super) fn limit_output(event: &mut SessionEvent) {
    if !matches!(
        event.kind,
        Kind::ToolStarted | Kind::ToolCompleted | Kind::ToolOutputDelta
    ) {
        return;
    }
    let preserve_content = is_agenta_tool(event);
    let canonical = event.text.take();
    if let Some(data) = event.data.as_mut() {
        if let Some(text) = canonical.as_deref().filter(|text| !text.trim().is_empty()) {
            dedup_value(data, text, preserve_content, true);
        }
        bound_value_strings(data);
    }
    if let Some(mut text) = canonical {
        bound_to(&mut text, TOOL_LIMIT);
        event.text = Some(text);
    }
    shrink_row(event);
}
