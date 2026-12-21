//! Live deltas are durable before broadcast. Once a turn succeeds we can drop
//! delta rows fully covered by a final message, reasoning summary or tool
//! result. Uncovered deltas keep their original sequence IDs so a reconnecting
//! client using `afterSeq` never loses later chunks folded into an earlier row.
mod compaction;
mod payload;

use crate::Store;
use agenta_protocol::SessionEvent;
use anyhow::Result;

pub(crate) fn limit_output(event: &mut SessionEvent) {
    payload::limit_output(event);
}

impl Store {
    /// Compact one successfully completed turn ending at `end` (`seq` of its
    /// `TurnCompleted` event). Never renumbers history or deletes deltas that
    /// are not covered by a terminal event in the same turn.
    pub async fn compact_turn(&self, id: &str, end: i64) -> Result<()> {
        compaction::compact_turn(self, id, end).await
    }

    /// Return the next completed turn not covered by the durable compaction
    /// watermark as `(session_events.rowid, session_id, end_seq)`. Only
    /// successful terminal states (`completed` / `end_turn`) are candidates.
    pub async fn next_compaction(&self) -> Result<Option<(i64, String, i64)>> {
        compaction::next_compaction(self).await
    }

    /// Persist the compaction watermark after `rowid` has been handled.
    pub async fn mark_compacted(&self, rowid: i64) -> Result<()> {
        compaction::mark_compacted(self, rowid).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use agenta_protocol::SessionEventKind as Kind;
    use serde_json::json;
    use std::path::PathBuf;

    async fn temp_store() -> Result<(Store, PathBuf)> {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let store = Store::open(&dir.join("test.db")).await?;
        Ok((store, dir))
    }

    async fn cleanup(store: Store, dir: PathBuf) -> Result<()> {
        store.pool().close().await;
        std::fs::remove_dir_all(dir)?;
        Ok(())
    }

    fn event(kind: Kind, text: Option<&str>, data: serde_json::Value) -> SessionEvent {
        let mut event = SessionEvent::new("s", 0, kind);
        event.text = text.map(str::to_owned);
        event.data = Some(data);
        event
    }

    fn completed(turn: &str, status: &str) -> SessionEvent {
        let mut event = event(Kind::TurnCompleted, None, json!({"turn": {"id": turn}}));
        event.status = Some(status.to_owned());
        event
    }

    #[test]
    fn keeps_utf8_head_tail_and_metadata() {
        let mut event = SessionEvent::new("s", 0, Kind::ToolCompleted);
        let text = format!("start{}end", "中⚙️".repeat(20000));
        event.data = Some(json!({"rawOutput":{"stdout":text,"exitCode":7}}));
        event.text = Some(text);
        limit_output(&mut event);
        let bounded = event.text.clone().unwrap();
        assert!(
            bounded.len() <= payload::TOOL_LIMIT
                && bounded.starts_with("start")
                && bounded.ends_with("end")
        );
        assert!(serde_json::to_string(&event).unwrap().len() <= payload::ROW_LIMIT);
        let data = event.data.unwrap();
        assert!(data["rawOutput"].get("stdout").is_none());
        assert_eq!(data["rawOutput"]["exitCode"], 7);
    }

    #[test]
    fn dedups_duplicate_outputs_and_bounds_row_budget() {
        let big = "x".repeat(200 * 1024);
        let other = "y".repeat(200 * 1024);
        let mut event = SessionEvent::new("s", 0, Kind::ToolCompleted);
        event.text = Some(big.clone());
        event.data = Some(json!({
            "itemId": "tool",
            "exitCode": 0,
            "rawOutput": {"output": big, "combinedOutput": big, "exitCode": 1},
            "aggregatedOutput": big,
            "content": [{"type": "content", "content": {"type": "text", "text": big}}],
            "rawInput": {"command": big, "arguments": big},
            "result": {"content": [{"type": "text", "text": other}]}
        }));
        limit_output(&mut event);
        let serialized = serde_json::to_string(&event).unwrap();
        assert!(serialized.len() <= payload::ROW_LIMIT);
        assert!(event.text.as_ref().unwrap().len() <= payload::TOOL_LIMIT);
        let data = event.data.unwrap();
        assert_eq!(data["itemId"], "tool");
        assert_eq!(data["exitCode"], 0);
        assert_eq!(data["rawOutput"]["exitCode"], 1);
        assert!(data["rawOutput"].get("output").is_none());
        assert!(data["rawOutput"].get("combinedOutput").is_none());
        assert!(data.get("aggregatedOutput").is_none());
        assert!(data["content"][0]["content"].get("text").is_none());
        assert!(data["rawInput"]["command"].as_str().unwrap().len() <= payload::TOOL_LIMIT);
        assert!(
            data["result"]["content"][0]["text"].as_str().unwrap().len() <= payload::TOOL_LIMIT
        );
    }

    #[test]
    fn preserves_agenta_structured_receipt_while_dropping_duplicate_output() {
        let receipt = "已采纳分工「核验」";
        let mut event = SessionEvent::new("s", 0, Kind::ToolCompleted);
        event.tool = Some("agenta/accept_delegation".to_owned());
        event.text = Some(receipt.to_owned());
        event.data = Some(json!({
            "itemId": "tool",
            "rawOutput": receipt,
            "content": [{"type": "content", "content": {"type": "text", "text": receipt}}],
            "result": {"content": [{"type": "text", "text": receipt}]}
        }));
        limit_output(&mut event);
        let data = event.data.unwrap();
        assert!(data.get("rawOutput").is_none());
        assert_eq!(
            data["content"][0]["content"]["text"].as_str(),
            Some(receipt)
        );
        assert_eq!(data["result"]["content"][0]["text"].as_str(), Some(receipt));
    }

    #[tokio::test]
    async fn compaction_preserves_uncovered_delta_sequences_and_boundaries() -> Result<()> {
        let (store, dir) = temp_store().await?;
        let mut events = Vec::new();
        for (kind, text, item) in [
            (Kind::TurnStarted, "", "0"),
            (Kind::AssistantDelta, "a", "1"),
            (Kind::AssistantDelta, "b", "1"),
            (Kind::AssistantDelta, "c", "2"),
            (Kind::ToolOutputDelta, "old", "3"),
            (Kind::ToolOutputDelta, "latest", "3"),
            (Kind::ReasoningDelta, "x", "4"),
            (Kind::ReasoningDelta, "y", "4"),
            (Kind::AssistantMessage, "answer", "5"),
        ] {
            let mut event = event(
                kind,
                Some(text),
                json!({"itemId": item, "outputSnapshot": item == "3"}),
            );
            if kind == Kind::TurnStarted {
                event.data = Some(json!({"turn": {"id": "t1"}}));
            }
            events.push(event);
        }
        events.push({
            let mut done = completed("t1", "completed");
            done.text = Some(String::new());
            done
        });
        for mut event in events {
            store.append_event(&mut event).await?;
        }
        let mut live = [
            (Kind::AssistantDelta, "live", "6"),
            (Kind::AssistantDelta, "next", "6"),
        ];
        for (kind, text, item) in &mut live {
            let mut event = event(
                *kind,
                Some(*text),
                json!({"itemId": *item, "outputSnapshot": false}),
            );
            store.append_event(&mut event).await?;
        }
        assert_eq!(store.list_events("s", None).await?.len(), 12);
        store.compact_turn("s", 10).await?;
        let events = store.list_events("s", None).await?;
        let replay: Vec<_> = events
            .iter()
            .map(|e| (e.seq, e.text.as_deref().unwrap_or_default()))
            .collect();
        assert_eq!(
            replay,
            [
                (1, ""),
                (2, "a"),
                (3, "b"),
                (4, "c"),
                (5, "old"),
                (6, "latest"),
                (7, "x"),
                (8, "y"),
                (9, "answer"),
                (10, ""),
                (11, "live"),
                (12, "next")
            ]
        );
        let tail = store.list_events("s", Some(10)).await?;
        assert_eq!(
            tail.iter()
                .map(|e| (e.seq, e.text.as_deref().unwrap_or_default()))
                .collect::<Vec<_>>(),
            [(11, "live"), (12, "next")]
        );
        cleanup(store, dir).await?;
        Ok(())
    }

    #[tokio::test]
    async fn compaction_keeps_uncovered_deltas_for_after_seq_cursor() -> Result<()> {
        let (store, dir) = temp_store().await?;
        let events = vec![
            event(Kind::TurnStarted, None, json!({"turn": {"id": "t1"}})),
            event(
                Kind::AssistantDelta,
                Some("10"),
                json!({"itemId": "stream"}),
            ),
            event(
                Kind::AssistantDelta,
                Some("11"),
                json!({"itemId": "stream"}),
            ),
            completed("t1", "completed"),
        ];
        for mut event in events {
            store.append_event(&mut event).await?;
        }
        store.compact_turn("s", 4).await?;
        let all = store.list_events("s", None).await?;
        assert_eq!(
            all.iter().map(|e| e.seq).collect::<Vec<_>>(),
            vec![1, 2, 3, 4]
        );
        let tail = store.list_events("s", Some(2)).await?;
        assert_eq!(
            tail.iter()
                .map(|e| (e.seq, e.text.as_deref()))
                .collect::<Vec<_>>(),
            vec![(3, Some("11")), (4, None)]
        );
        cleanup(store, dir).await?;
        Ok(())
    }

    #[tokio::test]
    async fn compaction_removes_covered_deltas_and_preserves_structure() -> Result<()> {
        let (store, dir) = temp_store().await?;
        let events = vec![
            event(Kind::TurnStarted, None, json!({"turn": {"id": "t1"}})),
            event(Kind::AssistantDelta, Some("hel"), json!({"itemId": "a"})),
            event(Kind::AssistantDelta, Some("lo"), json!({"itemId": "a"})),
            event(
                Kind::AssistantMessage,
                Some("hello"),
                json!({"itemId": "a", "turnId": "t1"}),
            ),
            event(
                Kind::ReasoningDelta,
                Some("th"),
                json!({"itemId": "r", "isSummary": true, "summaryIndex": 0}),
            ),
            event(
                Kind::ReasoningDelta,
                Some("ink"),
                json!({"itemId": "r", "isSummary": true, "summaryIndex": 0}),
            ),
            event(
                Kind::Reasoning,
                Some("think"),
                json!({"itemId": "r", "isSummary": true, "turnId": "t1"}),
            ),
            event(Kind::ToolStarted, None, json!({"itemId": "tool"})),
            event(
                Kind::ToolOutputDelta,
                Some("out"),
                json!({"itemId": "tool"}),
            ),
            event(
                Kind::ToolOutputDelta,
                Some("put"),
                json!({"itemId": "tool"}),
            ),
            event(
                Kind::ToolCompleted,
                Some("output"),
                json!({"itemId": "tool"}),
            ),
            event(
                Kind::AssistantDelta,
                Some("partial"),
                json!({"itemId": "unclosed"}),
            ),
            event(
                Kind::Plan,
                None,
                json!({"steps": [{"title": "Verify", "status": "in_progress"}]}),
            ),
            event(
                Kind::FileChange,
                None,
                json!({"changes": [{"path": "a.ts"}]}),
            ),
            event(
                Kind::Notice,
                Some("rewind"),
                json!({"historyRewind": {"afterSeq": 3, "beforeSeq": 4}}),
            ),
            completed("t1", "completed"),
        ];
        for mut event in events {
            store.append_event(&mut event).await?;
        }
        assert_eq!(store.list_events("s", None).await?.len(), 16);
        store.compact_turn("s", 16).await?;
        let left = store.list_events("s", None).await?;
        let seqs: Vec<i64> = left.iter().map(|e| e.seq).collect();
        assert_eq!(seqs, vec![1, 4, 7, 8, 11, 12, 13, 14, 15, 16]);
        let text = |seq: i64| {
            left.iter()
                .find(|event| event.seq == seq)
                .and_then(|event| event.text.as_deref())
        };
        assert_eq!(text(4), Some("hello"));
        assert_eq!(text(7), Some("think"));
        assert_eq!(text(11), Some("output"));
        assert_eq!(text(12), Some("partial"));
        assert_eq!(text(15), Some("rewind"));
        assert_eq!(
            left.iter().find(|event| event.seq == 13).unwrap().kind,
            Kind::Plan
        );
        assert_eq!(
            left.iter().find(|event| event.seq == 14).unwrap().kind,
            Kind::FileChange
        );
        cleanup(store, dir).await?;
        Ok(())
    }

    #[tokio::test]
    async fn compaction_preserves_acp_thought_deltas_and_uncovered_streams() -> Result<()> {
        let (store, dir) = temp_store().await?;
        let events = vec![
            event(Kind::TurnStarted, None, json!({"turn": {"id": "t1"}})),
            event(Kind::AssistantDelta, Some("hi"), json!({"messageId": null})),
            event(Kind::AssistantMessage, Some("hi"), json!({})),
            event(Kind::AssistantDelta, Some("unfinished"), json!({})),
            event(Kind::AssistantMessage, Some("different"), json!({})),
            event(
                Kind::ReasoningDelta,
                Some("thought"),
                json!({"source": "agent_thought_chunk", "itemId": "th"}),
            ),
            event(
                Kind::Reasoning,
                None,
                json!({"source": "agent_thought_chunk", "itemId": "th"}),
            ),
            completed("t1", "end_turn"),
        ];
        for mut event in events {
            store.append_event(&mut event).await?;
        }
        store.compact_turn("s", 8).await?;
        let left = store.list_events("s", None).await?;
        let seqs: Vec<i64> = left.iter().map(|e| e.seq).collect();
        assert_eq!(seqs, vec![1, 3, 4, 5, 6, 7, 8]);
        assert_eq!(
            left.iter()
                .find(|event| event.seq == 6)
                .and_then(|event| event.text.as_deref()),
            Some("thought")
        );
        cleanup(store, dir).await?;
        Ok(())
    }

    #[tokio::test]
    async fn compaction_does_not_cross_turns_or_touch_failed_turns() -> Result<()> {
        let (store, dir) = temp_store().await?;
        let events = vec![
            event(Kind::TurnStarted, None, json!({"turn": {"id": "A"}})),
            event(Kind::AssistantDelta, Some("a"), json!({"itemId": "x"})),
            event(
                Kind::AssistantMessage,
                Some("a"),
                json!({"itemId": "x", "turnId": "A"}),
            ),
            event(Kind::TurnStarted, None, json!({"turn": {"id": "B"}})),
            event(Kind::AssistantDelta, Some("b"), json!({"itemId": "y"})),
            event(Kind::AssistantDelta, Some("c"), json!({"itemId": "y"})),
            completed("A", "completed"),
            completed("A", "failed"),
        ];
        for mut event in events {
            store.append_event(&mut event).await?;
        }
        store.compact_turn("s", 7).await?;
        let left = store.list_events("s", None).await?;
        let seqs: Vec<i64> = left.iter().map(|e| e.seq).collect();
        // The delayed success record for A follows TurnStarted B, so it must
        // not compact across B or delete A's earlier stream.
        assert_eq!(seqs, vec![1, 2, 3, 4, 5, 6, 7, 8]);
        assert_eq!(
            left.iter()
                .find(|event| event.seq == 2)
                .and_then(|event| event.text.as_deref()),
            Some("a")
        );
        assert_eq!(
            left.iter()
                .find(|event| event.seq == 5)
                .and_then(|event| event.text.as_deref()),
            Some("b")
        );
        assert_eq!(
            left.iter()
                .find(|event| event.seq == 6)
                .and_then(|event| event.text.as_deref()),
            Some("c")
        );
        store.compact_turn("s", 8).await?;
        assert_eq!(store.list_events("s", None).await?.len(), 8);
        cleanup(store, dir).await?;
        Ok(())
    }

    #[tokio::test]
    async fn compaction_rejects_delayed_or_duplicate_success_records() -> Result<()> {
        let (store, dir) = temp_store().await?;
        let events = vec![
            event(Kind::TurnStarted, None, json!({"turn": {"id": "A"}})),
            event(Kind::AssistantDelta, Some("a"), json!({"itemId": "x"})),
            completed("A", "failed"),
            event(Kind::TurnStarted, None, json!({"turn": {"id": "B"}})),
            event(Kind::AssistantDelta, Some("b"), json!({"itemId": "y"})),
            completed("B", "failed"),
            completed("A", "completed"),
            completed("A", "completed"),
            event(Kind::TurnStarted, None, json!({"turn": {"id": "C"}})),
            event(Kind::AssistantDelta, Some("c"), json!({"itemId": "z"})),
            completed("C", "failed"),
            completed("C", "completed"),
        ];
        for mut event in events {
            store.append_event(&mut event).await?;
        }
        for end in [7, 8, 12] {
            store.compact_turn("s", end).await?;
        }
        let left = store.list_events("s", None).await?;
        assert_eq!(left.len(), 12);
        let seqs: Vec<i64> = left.iter().map(|e| e.seq).collect();
        assert_eq!(seqs, (1..=12).collect::<Vec<_>>());
        cleanup(store, dir).await?;
        Ok(())
    }

    #[tokio::test]
    async fn compaction_shrinks_legacy_large_tool_completed_rows() -> Result<()> {
        let (store, dir) = temp_store().await?;
        let mut start = event(Kind::TurnStarted, None, json!({"turn": {"id": "t1"}}));
        store.append_event(&mut start).await?;
        let big = "x".repeat(200 * 1024);
        let mut legacy = SessionEvent::new("s", 0, Kind::ToolCompleted);
        legacy.seq = 2;
        legacy.text = Some(big.clone());
        legacy.data = Some(json!({
            "itemId": "legacy",
            "rawOutput": {"output": big, "exitCode": 3}
        }));
        let raw = serde_json::to_string(&legacy)?;
        sqlx::query(
            "INSERT INTO session_events (id, session_id, seq, data, created_at)
             VALUES (?, ?, ?, ?, ?)",
        )
        .bind(&legacy.id)
        .bind("s")
        .bind(2i64)
        .bind(raw)
        .bind(legacy.created_at.to_rfc3339())
        .execute(store.pool())
        .await?;
        let mut done = completed("t1", "completed");
        store.append_event(&mut done).await?;
        store.compact_turn("s", 3).await?;
        let events = store.list_events("s", None).await?;
        assert_eq!(
            events.iter().map(|event| event.seq).collect::<Vec<_>>(),
            vec![1, 2, 3]
        );
        let stored = events
            .iter()
            .find(|event| event.seq == 2)
            .expect("legacy tool completed row");
        let text = stored.text.as_deref().unwrap_or_default();
        assert!(text.len() <= payload::TOOL_LIMIT);
        let data = stored.data.as_ref().unwrap();
        assert_eq!(data["itemId"], "legacy");
        assert_eq!(data["rawOutput"]["exitCode"], 3);
        assert!(data["rawOutput"].get("output").is_none());
        assert!(serde_json::to_string(stored).unwrap().len() <= payload::ROW_LIMIT);
        cleanup(store, dir).await?;
        Ok(())
    }

    #[tokio::test]
    async fn compaction_watermark_tracks_only_successful_turns_across_restart() -> Result<()> {
        let (store, dir) = temp_store().await?;
        assert_eq!(store.next_compaction().await?, None);
        let mut start = event(Kind::TurnStarted, None, json!({"turn": {"id": "t1"}}));
        let mut first = completed("t1", "completed");
        store.append_event(&mut start).await?;
        store.append_event(&mut first).await?;
        let row1: i64 =
            sqlx::query_scalar("SELECT rowid FROM session_events WHERE session_id=? AND seq=2")
                .bind("s")
                .fetch_one(store.pool())
                .await?;
        assert_eq!(
            store.next_compaction().await?,
            Some((row1, "s".to_owned(), 2))
        );
        assert_eq!(
            store.next_compaction().await?,
            Some((row1, "s".to_owned(), 2))
        );
        store.mark_compacted(row1).await?;
        assert_eq!(store.next_compaction().await?, None);
        for status in ["failed", "interrupted"] {
            let mut ignored = completed(status, status);
            store.append_event(&mut ignored).await?;
        }
        assert_eq!(store.next_compaction().await?, None);
        let mut ok = completed("t2", "end_turn");
        store.append_event(&mut ok).await?;
        let Some((row2, session_id, end2)) = store.next_compaction().await? else {
            panic!("expected second completed turn");
        };
        assert_eq!(session_id, "s");
        assert!(end2 > 2);
        store.mark_compacted(row2).await?;
        assert_eq!(store.next_compaction().await?, None);
        store.pool().close().await;
        let reopened = Store::open(&dir.join("test.db")).await?;
        assert_eq!(reopened.next_compaction().await?, None);
        cleanup(reopened, dir).await?;
        Ok(())
    }
}
