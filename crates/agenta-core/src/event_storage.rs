//! Live deltas are durable before broadcast. Once a turn succeeds we can
//! represent consecutive chunks of the same stream as one replay event.
use crate::Store;
use agenta_protocol::{SessionEvent, SessionEventKind as Kind};
use anyhow::Result;

const TOOL_LIMIT: usize = 64 * 1024;

fn bound(text: &mut String) {
    const MARK: &str = "\n… [Agenta 已截断过长的工具输出，保留首尾] …\n";
    if text.len() > TOOL_LIMIT {
        let half = (TOOL_LIMIT - MARK.len()) / 2;
        let mut start = half;
        while !text.is_char_boundary(start) {
            start -= 1;
        }
        let mut end = text.len() - half;
        while !text.is_char_boundary(end) {
            end += 1;
        }
        text.replace_range(start..end, MARK);
    }
}

pub(crate) fn limit_output(event: &mut SessionEvent) {
    if !matches!(event.kind, Kind::ToolCompleted | Kind::ToolOutputDelta) {
        return;
    }
    if let Some(text) = &mut event.text {
        bound(text);
    }
    if let Some(data) = &mut event.data {
        // ACP may also include the same stdout in rawOutput.
        for path in [
            "/rawOutput",
            "/rawOutput/combinedOutput",
            "/rawOutput/combined_output",
            "/rawOutput/output",
            "/rawOutput/stdout",
            "/rawOutput/stderr",
            "/rawOutput/text",
            "/item/aggregatedOutput",
            "/aggregatedOutput",
        ] {
            if let Some(serde_json::Value::String(text)) = data.pointer_mut(path) {
                bound(text);
            }
        }
    }
}

fn follows(first: &SessionEvent, last: i64, next: &SessionEvent) -> bool {
    next.seq == last + 1
        && first.kind == next.kind
        && first.tool == next.tool
        && first.title == next.title
        && first.status == next.status
        && first.data == next.data
}

impl Store {
    /// Never renumber history: user prompts, checkpoints, final messages and
    /// the first delta (a timeline anchor) keep their original sequence IDs.
    pub async fn compact_turn(&self, id: &str, end: i64) -> Result<()> {
        let start: Option<i64> = sqlx::query_scalar(
            "SELECT seq FROM session_events WHERE session_id=? AND seq<?
             AND json_extract(data,'$.kind') IN ('turn_started','turn_completed')
             ORDER BY seq DESC LIMIT 1",
        )
        .bind(id)
        .bind(end)
        .fetch_optional(self.pool())
        .await?;
        let Some(mut cursor) = start else {
            return Ok(());
        };
        loop {
            // Limit memory and release the writer between pages. A page
            // boundary simply starts a new chunk, including for snapshots.
            let rows: Vec<String> = sqlx::query_scalar(
                "SELECT data FROM session_events WHERE session_id=? AND seq>? AND seq<?
                 AND json_extract(data,'$.kind') IN ('assistant_delta','reasoning_delta','tool_output_delta')
                 AND json_type(data,'$.text')='text' ORDER BY seq LIMIT 128",
            ).bind(id).bind(cursor).bind(end).fetch_all(self.pool()).await?;
            let last_page = rows.len() < 128;
            let mut runs: Vec<(SessionEvent, i64)> = Vec::new();
            for row in rows {
                let next: SessionEvent = serde_json::from_str(&row)?;
                cursor = next.seq;
                if let Some((first, last)) = runs.last_mut() {
                    if follows(first, *last, &next) {
                        if first.kind == Kind::ToolOutputDelta
                            && first
                                .data
                                .as_ref()
                                .is_some_and(|d| d["outputSnapshot"] == true)
                        {
                            first.text = next.text;
                        } else {
                            first
                                .text
                                .get_or_insert_with(String::new)
                                .push_str(next.text.as_deref().unwrap_or_default());
                        }
                        *last = cursor;
                        continue;
                    }
                }
                runs.push((next, cursor));
            }
            let mut merged = runs
                .into_iter()
                .filter(|(first, last)| first.seq < *last)
                .peekable();
            if merged.peek().is_some() {
                let mut tx = self.pool().begin_with("BEGIN IMMEDIATE").await?;
                for (mut first, last) in merged {
                    limit_output(&mut first);
                    let updated = sqlx::query(
                        "UPDATE session_events SET data=? WHERE id=? AND session_id=? AND seq=?",
                    )
                    .bind(serde_json::to_string(&first)?)
                    .bind(&first.id)
                    .bind(id)
                    .bind(first.seq)
                    .execute(&mut *tx)
                    .await?;
                    if updated.rows_affected() == 1 {
                        sqlx::query(
                            "DELETE FROM session_events WHERE session_id=? AND seq>? AND seq<=?",
                        )
                        .bind(id)
                        .bind(first.seq)
                        .bind(last)
                        .execute(&mut *tx)
                        .await?;
                    }
                }
                tx.commit().await?;
            }
            if last_page {
                return Ok(());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_utf8_head_tail_and_metadata() {
        let mut event = SessionEvent::new("s", 0, Kind::ToolCompleted);
        let text = format!("start{}end", "中⚙️".repeat(20000));
        event.data = Some(serde_json::json!({"rawOutput":{"stdout":text,"exitCode":7}}));
        event.text = Some(text);
        limit_output(&mut event);
        let text = event.text.unwrap();
        assert!(text.len() <= TOOL_LIMIT && text.starts_with("start") && text.ends_with("end"));
        let data = event.data.unwrap();
        assert_eq!(data["rawOutput"]["stdout"], text);
        assert_eq!(data["rawOutput"]["exitCode"], 7);
    }

    #[tokio::test]
    async fn compaction_keeps_boundaries_snapshots_and_final_sequences() -> Result<()> {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let store = Store::open(&dir.join("test.db")).await?;
        for (kind, text, item) in [
            (Kind::TurnStarted, "", 0),
            (Kind::AssistantDelta, "a", 1),
            (Kind::AssistantDelta, "b", 1),
            (Kind::AssistantDelta, "c", 2),
            (Kind::ToolOutputDelta, "old", 3),
            (Kind::ToolOutputDelta, "latest", 3),
            (Kind::ReasoningDelta, "x", 4),
            (Kind::ReasoningDelta, "y", 4),
            (Kind::AssistantMessage, "answer", 5),
            (Kind::TurnCompleted, "", 0),
            (Kind::AssistantDelta, "live", 6),
            (Kind::AssistantDelta, "next", 6),
        ] {
            let mut event = SessionEvent::new("s", 0, kind);
            event.data = Some(serde_json::json!({"itemId":item,"outputSnapshot":item==3}));
            event.text = Some(text.to_owned());
            store.append_event(&mut event).await?;
        }
        assert_eq!(store.list_events("s", None).await?.len(), 12);
        store.compact_turn("s", 10).await?;
        let events = store.list_events("s", None).await?;
        let replay: Vec<_> = events
            .iter()
            .map(|e| (e.seq, e.text.as_deref().unwrap()))
            .collect();
        assert_eq!(
            replay,
            [
                (1, ""),
                (2, "ab"),
                (4, "c"),
                (5, "latest"),
                (7, "xy"),
                (9, "answer"),
                (10, ""),
                (11, "live"),
                (12, "next")
            ]
        );
        store.pool().close().await;
        std::fs::remove_dir_all(dir)?;
        Ok(())
    }
}
