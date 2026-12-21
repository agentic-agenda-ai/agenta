//! Turn compaction and the durable background compaction watermark.
use crate::Store;
use agenta_protocol::{SessionEvent, SessionEventKind as Kind};
use anyhow::Result;
use serde_json::Value;
use std::collections::HashMap;

const WATERMARK_KEY: &str = "event_compaction_watermark_v1";
const SCAN_KEY: &str = "event_compaction_scan_v1";
const MAX_MATCH_TEXT: usize = 64 * 1024;

fn is_success_status(status: Option<&str>) -> bool {
    matches!(status.map(str::trim), Some("completed" | "end_turn"))
}

fn event_turn_id(event: &SessionEvent) -> Option<String> {
    let data = event.data.as_ref()?;
    data.pointer("/turn/id")
        .and_then(Value::as_str)
        .or_else(|| data.get("turnId").and_then(Value::as_str))
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
}

fn event_item_id(event: &SessionEvent) -> Option<String> {
    let data = event.data.as_ref()?;
    data.get("itemId")
        .and_then(Value::as_str)
        .or_else(|| data.get("toolCallId").and_then(Value::as_str))
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
}

fn is_acp_thought(event: &SessionEvent) -> bool {
    event
        .data
        .as_ref()
        .and_then(|data| data.get("source"))
        .and_then(Value::as_str)
        == Some("agent_thought_chunk")
}

fn value_has_text(value: &Value) -> bool {
    match value {
        Value::String(text) => !text.trim().is_empty(),
        Value::Array(items) => items.iter().any(value_has_text),
        Value::Object(map) => [
            "combinedOutput",
            "combined_output",
            "output",
            "text",
            "error",
            "content",
            "result",
            "stdout",
            "stderr",
        ]
        .iter()
        .filter_map(|key| map.get(*key))
        .any(value_has_text),
        _ => false,
    }
}

fn terminal_has_output(event: &SessionEvent) -> bool {
    if event
        .text
        .as_deref()
        .is_some_and(|text| !text.trim().is_empty())
    {
        return true;
    }
    let Some(data) = event.data.as_ref() else {
        return false;
    };
    ["rawOutput", "result", "content"]
        .iter()
        .filter_map(|key| data.get(*key))
        .any(value_has_text)
}

async fn meta_i64(store: &Store, key: &str) -> Result<i64> {
    let value: Option<String> = sqlx::query_scalar("SELECT value FROM meta WHERE key = ?")
        .bind(key)
        .fetch_optional(store.pool())
        .await?;
    Ok(value
        .and_then(|value| value.trim().parse::<i64>().ok())
        .unwrap_or(0))
}

async fn set_meta_i64(store: &Store, key: &str, value: i64) -> Result<()> {
    sqlx::query(
        "INSERT INTO meta (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    )
    .bind(key)
    .bind(value.to_string())
    .execute(store.pool())
    .await?;
    Ok(())
}

pub(super) async fn next_compaction(store: &Store) -> Result<Option<(i64, String, i64)>> {
    let mut watermark = meta_i64(store, WATERMARK_KEY).await?;
    let mut scan = meta_i64(store, SCAN_KEY).await?;
    let through: i64 = sqlx::query_scalar("SELECT COALESCE(MAX(rowid), 0) FROM session_events")
        .fetch_one(store.pool())
        .await?;
    if watermark > through || scan > through {
        // Rows at the tail were deleted, so SQLite may reuse their rowids.
        // Restart once instead of skipping newly appended turns.
        watermark = 0;
        scan = 0;
        set_meta_i64(store, WATERMARK_KEY, 0).await?;
        set_meta_i64(store, SCAN_KEY, 0).await?;
    }
    if scan < watermark {
        scan = watermark;
        set_meta_i64(store, SCAN_KEY, scan).await?;
    }
    if through <= scan {
        return Ok(None);
    }
    let found: Option<(i64, String, i64)> = sqlx::query_as(
        "SELECT rowid, session_id, seq FROM session_events
         WHERE rowid > ?1 AND rowid <= ?2
           AND json_extract(data, '$.kind') = 'turn_completed'
           AND json_extract(data, '$.status') IN ('completed', 'end_turn')
         ORDER BY rowid ASC LIMIT 1",
    )
    .bind(scan)
    .bind(through)
    .fetch_optional(store.pool())
    .await?;
    if found.is_some() {
        return Ok(found);
    }
    set_meta_i64(store, SCAN_KEY, through).await?;
    Ok(None)
}

pub(super) async fn mark_compacted(store: &Store, rowid: i64) -> Result<()> {
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    let current: Option<String> = sqlx::query_scalar("SELECT value FROM meta WHERE key = ?")
        .bind(WATERMARK_KEY)
        .fetch_optional(&mut *tx)
        .await?;
    let current = current
        .and_then(|value| value.trim().parse::<i64>().ok())
        .unwrap_or(0);
    let watermark = current.max(rowid);
    sqlx::query(
        "INSERT INTO meta (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    )
    .bind(WATERMARK_KEY)
    .bind(watermark.to_string())
    .execute(&mut *tx)
    .await?;
    let scan: Option<String> = sqlx::query_scalar("SELECT value FROM meta WHERE key = ?")
        .bind(SCAN_KEY)
        .fetch_optional(&mut *tx)
        .await?;
    let scan = scan
        .and_then(|value| value.trim().parse::<i64>().ok())
        .unwrap_or(0)
        .max(watermark);
    sqlx::query(
        "INSERT INTO meta (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    )
    .bind(SCAN_KEY)
    .bind(scan.to_string())
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

async fn turn_range(
    store: &Store,
    id: &str,
    end: i64,
    end_event: &SessionEvent,
) -> Result<Option<(i64, i64)>> {
    // Only the immediately adjacent TurnStarted can own this completion. A
    // delayed or duplicate success record must not reach across a failed or
    // newer turn and compact its stream.
    let boundary: Option<(i64, String)> = sqlx::query_as(
        "SELECT seq, data FROM session_events WHERE session_id=? AND seq<?
           AND json_extract(data,'$.kind') IN ('turn_started','turn_completed')
         ORDER BY seq DESC LIMIT 1",
    )
    .bind(id)
    .bind(end)
    .fetch_optional(store.pool())
    .await?;
    let Some((start, raw)) = boundary else {
        return Ok(None);
    };
    let marker: SessionEvent = serde_json::from_str(&raw)?;
    if marker.kind != Kind::TurnStarted {
        return Ok(None);
    }
    if let (Some(a), Some(b)) = (event_turn_id(&marker), event_turn_id(end_event)) {
        if a != b {
            return Ok(None);
        }
    }
    Ok(Some((start, end)))
}

#[derive(Default)]
struct PendingAssistant {
    seqs: Vec<i64>,
    text: String,
    truncated: bool,
}

async fn covered_deltas(store: &Store, id: &str, start: i64, stop: i64) -> Result<Vec<i64>> {
    let mut covered = Vec::new();
    let mut assistant: HashMap<Option<String>, PendingAssistant> = HashMap::new();
    let mut reasoning: HashMap<String, Vec<i64>> = HashMap::new();
    let mut tools: HashMap<String, Vec<i64>> = HashMap::new();
    let mut cursor = start;
    loop {
        let rows: Vec<(i64, String)> = sqlx::query_as(
            "SELECT seq, data FROM session_events WHERE session_id=? AND seq>? AND seq<?
             AND json_extract(data,'$.kind') IN (
                'assistant_delta','assistant_message','reasoning_delta','reasoning',
                'tool_output_delta','tool_completed')
             ORDER BY seq ASC LIMIT 128",
        )
        .bind(id)
        .bind(cursor)
        .bind(stop)
        .fetch_all(store.pool())
        .await?;
        let last_page = rows.len() < 128;
        let mut updates = Vec::new();
        for (seq, raw) in rows {
            cursor = seq;
            let mut event: SessionEvent = serde_json::from_str(&raw)?;
            match event.kind {
                Kind::AssistantDelta => {
                    let Some(text) = event.text.as_deref() else {
                        continue;
                    };
                    let pending = assistant.entry(event_item_id(&event)).or_default();
                    pending.seqs.push(seq);
                    if pending.text.len() + text.len() <= MAX_MATCH_TEXT {
                        pending.text.push_str(text);
                    } else {
                        pending.truncated = true;
                    }
                }
                Kind::AssistantMessage => {
                    let item = event_item_id(&event);
                    // A bridge may omit the final item ID. Only match an
                    // unambiguous stream whose text appears in the reply.
                    let key = if item.is_none() && assistant.len() == 1 {
                        assistant.keys().next().cloned().flatten()
                    } else {
                        item.clone()
                    };
                    let Some(pending) = assistant.remove(&key) else {
                        continue;
                    };
                    let Some(text) = event.text.as_deref().filter(|s| !s.trim().is_empty()) else {
                        continue;
                    };
                    if item.is_some() || (!pending.truncated && text.starts_with(&pending.text)) {
                        covered.extend(pending.seqs);
                    }
                }
                Kind::ReasoningDelta => {
                    if event.text.is_some() && !is_acp_thought(&event) {
                        if let Some(item) = event_item_id(&event) {
                            reasoning.entry(item).or_default().push(seq);
                        }
                    }
                }
                Kind::Reasoning => {
                    if event
                        .text
                        .as_deref()
                        .is_some_and(|text| !text.trim().is_empty())
                        && !is_acp_thought(&event)
                    {
                        if let Some(item) = event_item_id(&event) {
                            if let Some(seqs) = reasoning.remove(&item) {
                                covered.extend(seqs);
                            }
                        }
                    }
                }
                Kind::ToolOutputDelta => {
                    if event.text.is_some() {
                        if let Some(item) = event_item_id(&event) {
                            tools.entry(item).or_default().push(seq);
                        }
                    }
                }
                Kind::ToolCompleted => {
                    if terminal_has_output(&event) {
                        if let Some(item) = event_item_id(&event) {
                            if let Some(seqs) = tools.remove(&item) {
                                covered.extend(seqs);
                            }
                        }
                    }

                    // Reuse the page already decoded for stream matching. Preserve
                    // unknown legacy fields and avoid rewriting unchanged rows.
                    super::limit_output(&mut event);
                    let updated = serde_json::to_string(&event)?;
                    if updated.len() < raw.len() {
                        let mut original: Value = serde_json::from_str(&raw)?;
                        let encoded: Value = serde_json::from_str(&updated)?;
                        for field in ["text", "data"] {
                            if original.get(field).is_some() {
                                original[field] = encoded[field].clone();
                            }
                        }
                        let json = serde_json::to_string(&original)?;
                        if json.len() < raw.len() {
                            updates.push((seq, json));
                        }
                    }
                }
                _ => {}
            }
        }
        if !updates.is_empty() {
            let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
            for (seq, data) in updates {
                sqlx::query("UPDATE session_events SET data=? WHERE session_id=? AND seq=?")
                    .bind(data)
                    .bind(id)
                    .bind(seq)
                    .execute(&mut *tx)
                    .await?;
            }
            tx.commit().await?;
        }
        if last_page {
            return Ok(covered);
        }
    }
}

pub(super) async fn compact_turn(store: &Store, id: &str, end: i64) -> Result<()> {
    let raw_end: Option<String> =
        sqlx::query_scalar("SELECT data FROM session_events WHERE session_id=? AND seq=?")
            .bind(id)
            .bind(end)
            .fetch_optional(store.pool())
            .await?;
    let Some(raw_end) = raw_end else {
        return Ok(());
    };
    let end_event: SessionEvent = serde_json::from_str(&raw_end)?;
    if end_event.kind != Kind::TurnCompleted || !is_success_status(end_event.status.as_deref()) {
        return Ok(());
    }
    let Some((start, stop)) = turn_range(store, id, end, &end_event).await? else {
        return Ok(());
    };
    if stop.saturating_sub(start) <= 1 {
        return Ok(());
    }
    let mut covered = covered_deltas(store, id, start, stop).await?;
    // Never merge uncovered chunks. Clients may resume at any afterSeq.
    // One statement per page bounds writer occupancy, even on long turns.
    covered.sort_unstable();
    for page in covered.chunks(128) {
        sqlx::query("DELETE FROM session_events WHERE session_id=? AND seq IN (SELECT value FROM json_each(?))")
            .bind(id)
            .bind(serde_json::to_string(page)?)
            .execute(store.pool())
            .await?;
        tokio::task::yield_now().await;
    }
    Ok(())
}
