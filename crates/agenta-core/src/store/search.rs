use super::Store;
use agenta_protocol::ConversationSearchHit;
use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use sqlx::Row;

pub(super) const ATTACHMENT_OWNER_INDEX: &str = r#"
    CREATE INDEX IF NOT EXISTS idx_session_attachment_owner
    ON session_events(json_extract(data, '$.data.attachmentOwner'), session_id)
    WHERE instr(data, 'attachmentOwner') > 0
        AND json_extract(data, '$.data.attachmentOwner') IS NOT NULL"#;

pub(super) const SEARCH_MESSAGES_TABLE: &str = r#"
    CREATE TABLE IF NOT EXISTS session_search_messages (
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        text TEXT NOT NULL,
        PRIMARY KEY (session_id, seq)
    )"#;

pub(super) const SEARCH_MESSAGES_CREATED_INDEX: &str = r#"
    CREATE INDEX IF NOT EXISTS idx_search_messages_created
        ON session_search_messages(created_at DESC)"#;

// Project from the event table itself so every insert path stays searchable:
// append_event_on and history forks both write session_events rows.
pub(super) const SEARCH_MESSAGES_TRIGGER: &str = r#"
    CREATE TRIGGER IF NOT EXISTS session_events_search_projection
    AFTER INSERT ON session_events
    WHEN instr(NEW.data, '"user_message"') > 0 OR instr(NEW.data, '"assistant_message"') > 0
    BEGIN
        INSERT OR REPLACE INTO session_search_messages (session_id, seq, created_at, text)
        SELECT NEW.session_id, NEW.seq, NEW.created_at, json_extract(NEW.data, '$.text')
        WHERE json_extract(NEW.data, '$.kind') IN ('user_message', 'assistant_message')
            AND json_type(NEW.data, '$.text') = 'text'
            AND json_extract(NEW.data, '$.text') <> '';
    END"#;

// An independent trigger also upgrades databases whose message projection
// already exists. Native asynchronous questions no longer emit a second message.
pub(super) const SEARCH_QUESTION_TRIGGER: &str = r#"
    CREATE TRIGGER IF NOT EXISTS session_events_question_projection
    AFTER INSERT ON session_events
    WHEN instr(NEW.data, '"question_requested"') > 0
        AND json_extract(NEW.data, '$.kind') = 'question_requested'
        AND json_extract(NEW.data, '$.data.delivery') = 'steer_or_message'
    BEGIN
        INSERT OR REPLACE INTO session_search_messages (session_id, seq, created_at, text)
        VALUES (NEW.session_id, NEW.seq, NEW.created_at,
                COALESCE(NULLIF(json_extract(NEW.data, '$.text'), ''),json_extract(NEW.data, '$.title'),''));
    END"#;

pub(super) const BACKFILLED_META_KEY: &str = "search_messages_backfilled_v1";
pub(super) const BACKFILL_CURSOR_META_KEY: &str = "search_messages_backfill_cursor_v1";
const BACKFILL_PAGE_SIZE: i64 = 128;

pub(super) const SEARCH_MESSAGES_QUERY: &str = r#"
    SELECT message.session_id, message.seq, json_extract(session.data, '$.title') AS title,
        message.text
    FROM session_search_messages AS message
    JOIN entities AS session ON session.kind = 'session' AND session.id = message.session_id
    WHERE json_extract(session.data, '$.status') != 'archived'
        AND instr(lower(message.text), lower(?)) > 0
        AND NOT EXISTS (
            SELECT 1 FROM session_events AS marker
            WHERE marker.session_id = message.session_id AND marker.seq > message.seq
                AND instr(marker.data, 'historyRewind') > 0
                AND json_extract(marker.data, '$.data.historyRewind.afterSeq') < message.seq
                AND json_extract(marker.data, '$.data.historyRewind.beforeSeq') >= message.seq
        )
    ORDER BY message.created_at DESC LIMIT 40"#;

pub(super) const LEGACY_SEARCH_MESSAGES_QUERY: &str = r#"
    SELECT event.session_id, event.seq, json_extract(session.data, '$.title') AS title,
        json_extract(event.data, '$.text') AS text
    FROM session_events AS event
    JOIN entities AS session ON session.kind = 'session' AND session.id = event.session_id
    WHERE json_extract(session.data, '$.status') != 'archived'
        AND (json_extract(event.data, '$.kind') IN ('user_message', 'assistant_message')
          OR (json_extract(event.data,'$.kind')='question_requested' AND json_extract(event.data,'$.data.delivery')='steer_or_message'))
        AND instr(lower(json_extract(event.data, '$.text')), lower(?)) > 0
        AND NOT EXISTS (
            SELECT 1 FROM session_events AS marker
            WHERE marker.session_id = event.session_id AND marker.seq > event.seq
                AND instr(marker.data, 'historyRewind') > 0
                AND json_extract(marker.data, '$.data.historyRewind.afterSeq') < event.seq
                AND json_extract(marker.data, '$.data.historyRewind.beforeSeq') >= event.seq
        )
    ORDER BY event.created_at DESC LIMIT 40"#;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackfillCursor {
    session_id: String,
    after_seq: i64,
}

impl Store {
    async fn search_messages_ready(&self) -> Result<bool> {
        let value: Option<String> = sqlx::query_scalar("SELECT value FROM meta WHERE key = ?")
            .bind(BACKFILLED_META_KEY)
            .fetch_optional(self.pool())
            .await?;
        Ok(value.as_deref() == Some("1"))
    }

    async fn backfill_cursor(&self) -> Result<Option<BackfillCursor>> {
        let value: Option<String> = sqlx::query_scalar("SELECT value FROM meta WHERE key = ?")
            .bind(BACKFILL_CURSOR_META_KEY)
            .fetch_optional(self.pool())
            .await?;
        let Some(value) = value else {
            return Ok(None);
        };
        match serde_json::from_str::<BackfillCursor>(&value) {
            Ok(cursor) => Ok(Some(cursor)),
            Err(error) => {
                tracing::warn!(%error, "ignoring corrupt search backfill cursor");
                Ok(None)
            }
        }
    }

    async fn ensure_attachment_owner_index(&self) -> Result<()> {
        let exists: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master
             WHERE type = 'index' AND name = 'idx_session_attachment_owner')",
        )
        .fetch_one(self.pool())
        .await?;
        if exists {
            return Ok(());
        }
        sqlx::query(ATTACHMENT_OWNER_INDEX)
            .execute(self.pool())
            .await
            .context("create idx_session_attachment_owner")?;
        Ok(())
    }

    /// Create the deferred attachment index and backfill the lightweight
    /// message search projection for pre-existing sessions. Safe to spawn once
    /// after startup; progress is committed per page so a crash resumes where
    /// it stopped instead of rescanning the whole event log.
    pub async fn backfill_search_messages(&self) -> anyhow::Result<()> {
        self.ensure_attachment_owner_index().await?;
        // The question projection must work during a legacy database upgrade.
        // Build its sparse index off the startup path, alongside the search index.
        sqlx::query("CREATE INDEX IF NOT EXISTS idx_session_interactions
            ON session_events(session_id,seq)
            WHERE json_extract(data,'$.kind') IN ('question_requested','question_resolved',
                'turn_completed','turn_started','notice')")
            .execute(self.pool()).await?;
        if self.search_messages_ready().await? {
            return Ok(());
        }

        let cursor = self.backfill_cursor().await?;
        let sessions: Vec<String> =
            sqlx::query_scalar("SELECT id FROM entities WHERE kind = 'session' ORDER BY id")
                .fetch_all(self.pool())
                .await?;
        let (start_index, start_after_seq) = match cursor {
            Some(cursor) => match sessions.binary_search(&cursor.session_id) {
                Ok(index) => (index, cursor.after_seq),
                Err(index) => (index, 0),
            },
            None => (0, 0),
        };

        for (index, session_id) in sessions.iter().enumerate().skip(start_index) {
            let mut after_seq = if index == start_index {
                start_after_seq
            } else {
                0
            };
            loop {
                // Both the cursor step and the candidate read bind session_id,
                // so a page can only ever see the current session's events.
                let seqs: Vec<i64> = sqlx::query_scalar(
                    "SELECT seq FROM session_events WHERE session_id = ? AND seq > ?
                     ORDER BY seq LIMIT ?",
                )
                .bind(session_id)
                .bind(after_seq)
                .bind(BACKFILL_PAGE_SIZE)
                .fetch_all(self.pool())
                .await?;
                let Some(&chunk_end) = seqs.last() else {
                    break;
                };
                let chunk_start = seqs[0];
                let rows = sqlx::query(
                    r#"SELECT seq, created_at, json_extract(data, '$.text') AS text
                       FROM session_events
                       WHERE session_id = ?1 AND seq >= ?2 AND seq <= ?3
                         AND (instr(data, '"user_message"') > 0
                              OR instr(data, '"assistant_message"') > 0)
                         AND json_extract(data, '$.kind') IN ('user_message', 'assistant_message')
                         AND json_type(data, '$.text') = 'text'
                         AND json_extract(data, '$.text') <> ''"#,
                )
                .bind(session_id)
                .bind(chunk_start)
                .bind(chunk_end)
                .fetch_all(self.pool())
                .await?;

                let mut tx = self.pool().begin_with("BEGIN IMMEDIATE").await?;
                // A delete commits entity, events and projection together. If
                // the session vanished after the read above, do not resurrect
                // its rows.
                let alive: bool = sqlx::query_scalar(
                    "SELECT EXISTS(SELECT 1 FROM entities WHERE kind = 'session' AND id = ?)",
                )
                .bind(session_id)
                .fetch_one(&mut *tx)
                .await?;
                if !alive {
                    tx.rollback().await?;
                    break;
                }
                for row in rows {
                    let seq: i64 = row.try_get("seq")?;
                    let created_at: String = row.try_get("created_at")?;
                    let text: String = row.try_get("text")?;
                    sqlx::query(
                        "INSERT OR REPLACE INTO session_search_messages
                         (session_id, seq, created_at, text) VALUES (?, ?, ?, ?)",
                    )
                    .bind(session_id)
                    .bind(seq)
                    .bind(&created_at)
                    .bind(&text)
                    .execute(&mut *tx)
                    .await?;
                }
                let cursor_json = serde_json::to_string(&BackfillCursor {
                    session_id: session_id.clone(),
                    after_seq: chunk_end,
                })?;
                sqlx::query(
                    "INSERT INTO meta (key, value) VALUES (?, ?)
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                )
                .bind(BACKFILL_CURSOR_META_KEY)
                .bind(cursor_json)
                .execute(&mut *tx)
                .await?;
                tx.commit().await?;
                after_seq = chunk_end;
                if seqs.len() < BACKFILL_PAGE_SIZE as usize {
                    break;
                }
                tokio::task::yield_now().await;
            }
        }

        let mut tx = self.pool().begin_with("BEGIN IMMEDIATE").await?;
        sqlx::query(
            "INSERT INTO meta (key, value) VALUES (?, '1')
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        )
        .bind(BACKFILLED_META_KEY)
        .execute(&mut *tx)
        .await?;
        sqlx::query("DELETE FROM meta WHERE key = ?")
            .bind(BACKFILL_CURSOR_META_KEY)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(())
    }

    pub async fn search_conversations(&self, query: &str) -> Result<Vec<ConversationSearchHit>> {
        let titles = sqlx::query(
            "SELECT id, json_extract(data, '$.title') AS title
             FROM entities
             WHERE kind = 'session' AND json_extract(data, '$.status') != 'archived'
                AND instr(lower(json_extract(data, '$.title')), lower(?)) > 0
             ORDER BY updated_at DESC LIMIT 12",
        )
        .bind(query)
        .fetch_all(self.pool())
        .await?;
        let mut hits = titles
            .into_iter()
            .map(|row| ConversationSearchHit {
                session_id: row.get("id"),
                seq: None,
                title: row.get("title"),
                excerpt: String::new(),
            })
            .collect::<Vec<_>>();
        // Until the background backfill finishes, query the original log so
        // results stay complete instead of showing a partial projection.
        let sql = if self.search_messages_ready().await? {
            SEARCH_MESSAGES_QUERY
        } else {
            LEGACY_SEARCH_MESSAGES_QUERY
        };
        let messages = sqlx::query(sql).bind(query).fetch_all(self.pool()).await?;
        hits.extend(messages.into_iter().map(|row| {
            let text: String = row.get("text");
            let exact = text.find(query);
            let folded = (text.is_ascii() && query.is_ascii()).then(|| text.to_ascii_lowercase());
            let index = exact
                .or_else(|| folded.as_ref()?.find(&query.to_ascii_lowercase()))
                .unwrap_or(0);
            let start = text[..index]
                .char_indices()
                .rev()
                .nth(35)
                .map_or(0, |(index, _)| index);
            let excerpt = text[start..]
                .chars()
                .take(200)
                .collect::<String>()
                .replace('\n', " ");
            ConversationSearchHit {
                session_id: row.get("session_id"),
                seq: Some(row.get("seq")),
                title: row.get("title"),
                excerpt: if start == 0 {
                    excerpt
                } else {
                    format!("…{excerpt}")
                },
            }
        }));
        Ok(hits)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::DELETE_SESSION_CHECKS;
    use agenta_protocol::{Session, SessionEvent, SessionEventKind};
    use serde_json::{json, Value};
    use sqlx::Row;
    use std::path::PathBuf;

    async fn temporary_store(label: &str) -> (PathBuf, Store) {
        let dir = std::env::temp_dir().join(format!("agenta-store-{label}-{}", crate::new_id()));
        let store = Store::open(&dir.join("agenta.db")).await.unwrap();
        (dir, store)
    }

    async fn cleanup(dir: PathBuf, store: Store) {
        store.pool().close().await;
        let _ = tokio::fs::remove_dir_all(dir).await;
    }

    fn session(id: &str, title: &str) -> Session {
        serde_json::from_value(json!({
            "id": id,
            "runtime": "fake",
            "status": "waiting_input",
            "title": title,
            "agentId": "agent-1",
            "model": "fake-smart",
            "effort": "medium",
            "unread": false,
            "eventCount": 0,
            "createdAt": "2026-01-01T00:00:00Z",
            "updatedAt": "2026-01-01T00:00:00Z"
        }))
        .unwrap()
    }

    async fn append_event(
        store: &Store,
        session_id: &str,
        kind: SessionEventKind,
        text: Option<&str>,
    ) -> SessionEvent {
        let mut event = SessionEvent::new(session_id, 0, kind);
        event.text = text.map(str::to_owned);
        store.append_event(&mut event).await.unwrap();
        event
    }

    async fn strip_search_projection(store: &Store) {
        for statement in [
            "DROP TRIGGER IF EXISTS session_events_search_projection",
            "DROP TRIGGER IF EXISTS session_events_question_projection",
            "DROP TABLE IF EXISTS session_search_messages",
            "DROP INDEX IF EXISTS idx_session_attachment_owner",
            "DELETE FROM meta WHERE key IN ('search_messages_backfilled_v1', 'search_messages_backfill_cursor_v1')",
        ] {
            sqlx::query(statement)
                .execute(store.pool())
                .await
                .unwrap();
        }
    }

    async fn insert_raw_event(
        store: &Store,
        session_id: &str,
        seq: i64,
        kind: &str,
        text: &str,
        created_at: &str,
        extra_data: Option<Value>,
    ) {
        let id = format!("raw-{session_id}-{seq}");
        let mut data = json!({
            "id": id,
            "sessionId": session_id,
            "seq": seq,
            "kind": kind,
            "text": text,
            "createdAt": created_at,
        });
        if let Some(extra) = extra_data {
            data["data"] = extra;
        }
        sqlx::query(
            "INSERT INTO session_events (id, session_id, seq, data, created_at)
             VALUES (?, ?, ?, ?, ?)",
        )
        .bind(&id)
        .bind(session_id)
        .bind(seq)
        .bind(data.to_string())
        .bind(created_at)
        .execute(store.pool())
        .await
        .unwrap();
    }

    async fn index_exists(store: &Store, name: &str) -> bool {
        sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?)",
        )
        .bind(name)
        .fetch_one(store.pool())
        .await
        .unwrap()
    }

    async fn meta_value(store: &Store, key: &str) -> Option<String> {
        let value: Option<String> = sqlx::query_scalar("SELECT value FROM meta WHERE key = ?")
            .bind(key)
            .fetch_optional(store.pool())
            .await
            .unwrap();
        value
    }

    async fn query_plan(store: &Store, sql: &str, bind: &str) -> Vec<String> {
        sqlx::query(&format!("EXPLAIN QUERY PLAN {sql}"))
            .bind(bind)
            .fetch_all(store.pool())
            .await
            .unwrap()
            .into_iter()
            .map(|row| row.get::<String, _>("detail"))
            .collect()
    }

    async fn search_texts(store: &Store, query: &str) -> Vec<String> {
        let texts: Vec<String> = sqlx::query_scalar(
            "SELECT text FROM session_search_messages
             WHERE instr(lower(text), lower(?)) > 0 ORDER BY session_id, seq",
        )
        .bind(query)
        .fetch_all(store.pool())
        .await
        .unwrap();
        texts
    }

    #[tokio::test]
    async fn fresh_database_creates_attachment_index_and_tunes_pragmas() {
        let (dir, store) = temporary_store("fresh").await;
        assert!(index_exists(&store, "idx_session_attachment_owner").await);
        assert_eq!(
            meta_value(&store, BACKFILLED_META_KEY).await.as_deref(),
            Some("1")
        );
        assert_eq!(meta_value(&store, BACKFILL_CURSOR_META_KEY).await, None);
        store.backfill_search_messages().await.unwrap();
        assert!(index_exists(&store, "idx_session_attachment_owner").await);
        assert_eq!(
            meta_value(&store, BACKFILLED_META_KEY).await.as_deref(),
            Some("1")
        );

        let mut conn = store.pool().acquire().await.unwrap();
        let busy: i64 = sqlx::query_scalar("PRAGMA busy_timeout")
            .fetch_one(&mut *conn)
            .await
            .unwrap();
        let synchronous: i64 = sqlx::query_scalar("PRAGMA synchronous")
            .fetch_one(&mut *conn)
            .await
            .unwrap();
        let temp_store: i64 = sqlx::query_scalar("PRAGMA temp_store")
            .fetch_one(&mut *conn)
            .await
            .unwrap();
        let cache_size: i64 = sqlx::query_scalar("PRAGMA cache_size")
            .fetch_one(&mut *conn)
            .await
            .unwrap();
        let journal: String = sqlx::query_scalar("PRAGMA journal_mode")
            .fetch_one(&mut *conn)
            .await
            .unwrap();
        drop(conn);
        assert_eq!(busy, 10_000);
        assert_eq!(synchronous, 1);
        assert_eq!(temp_store, 2);
        assert_eq!(cache_size, -32_000);
        assert_eq!(journal.to_ascii_lowercase(), "wal");
        cleanup(dir, store).await;
    }

    #[tokio::test]
    async fn delete_session_checks_use_attachment_index_and_block_references() {
        let (dir, store) = temporary_store("attachment").await;
        let plan = query_plan(&store, DELETE_SESSION_CHECKS, "owner").await;
        assert!(
            plan.iter().any(|detail| {
                detail.starts_with("SEARCH event")
                    && detail.contains("USING INDEX idx_session_attachment_owner")
            }),
            "expected attachment index lookup, got {plan:?}"
        );

        let owner = session("owner", "被引用会话");
        let other = session("other", "引用会话");
        store.save_session(&owner).await.unwrap();
        store.save_session(&other).await.unwrap();
        append_event(
            &store,
            &owner.id,
            SessionEventKind::UserMessage,
            Some("owner 卡顿"),
        )
        .await;
        let mut attached = SessionEvent::new(&other.id, 0, SessionEventKind::UserMessage);
        attached.text = Some("引用附件".into());
        attached.data = Some(json!({"attachmentOwner": owner.id}));
        store.append_event(&mut attached).await.unwrap();

        let error = store.delete_session_checked(&owner.id).await.unwrap_err();
        assert!(
            error.to_string().contains("其他会话仍引用此会话的附件"),
            "{error}"
        );
        assert!(store.get_session(&owner.id).await.unwrap().is_some());

        store.delete_session(&other.id).await.unwrap();
        store.delete_session_checked(&owner.id).await.unwrap();
        assert!(search_texts(&store, "卡顿").await.is_empty());
        assert!(search_texts(&store, "引用附件").await.is_empty());
        cleanup(dir, store).await;
    }

    #[tokio::test]
    async fn projection_maintenance_handles_append_trigger_delete_and_clear() {
        let (dir, store) = temporary_store("projection").await;
        let s = session("s1", "投影会话");
        store.save_session(&s).await.unwrap();
        append_event(
            &store,
            &s.id,
            SessionEventKind::UserMessage,
            Some("中文卡顿排查"),
        )
        .await;
        append_event(
            &store,
            &s.id,
            SessionEventKind::AssistantMessage,
            Some("已定位问题"),
        )
        .await;
        append_event(&store, &s.id, SessionEventKind::AssistantMessage, Some("")).await;
        append_event(&store, &s.id, SessionEventKind::UserMessage, None).await;
        append_event(
            &store,
            &s.id,
            SessionEventKind::AssistantDelta,
            Some("delta 卡顿"),
        )
        .await;
        append_event(&store, &s.id, SessionEventKind::Notice, Some("notice 卡顿")).await;

        assert_eq!(
            search_texts(&store, "卡顿").await,
            vec!["中文卡顿排查".to_string()]
        );
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM session_search_messages")
            .fetch_one(store.pool())
            .await
            .unwrap();
        assert_eq!(count, 2);

        // Raw inserts (history forks) are projected by the same AFTER INSERT trigger.
        insert_raw_event(
            &store,
            &s.id,
            7,
            "assistant_message",
            "forked 卡顿",
            "2000-01-01T00:00:07Z",
            None,
        )
        .await;
        assert_eq!(
            search_texts(&store, "卡顿").await,
            vec!["中文卡顿排查".to_string(), "forked 卡顿".to_string()]
        );

        store.delete_session(&s.id).await.unwrap();
        let remaining: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM session_search_messages")
            .fetch_one(store.pool())
            .await
            .unwrap();
        assert_eq!(remaining, 0);

        let another = session("s2", "清空会话");
        store.save_session(&another).await.unwrap();
        append_event(
            &store,
            &another.id,
            SessionEventKind::UserMessage,
            Some("clear 卡顿"),
        )
        .await;
        store.clear_all().await.unwrap();
        let cleared: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM session_search_messages")
            .fetch_one(store.pool())
            .await
            .unwrap();
        assert_eq!(cleared, 0);
        cleanup(dir, store).await;
    }

    #[tokio::test]
    async fn search_conversations_hides_rewound_and_archived_messages() {
        let (dir, store) = temporary_store("search").await;
        let visible = session("visible", "Alpha 路由");
        let other = session("other", "Beta");
        let archived: Session = serde_json::from_value(json!({
            "id": "archived",
            "runtime": "fake",
            "status": "archived",
            "title": "归档",
            "agentId": "agent-1",
            "model": "fake-smart",
            "effort": "medium",
            "unread": false,
            "eventCount": 0,
            "createdAt": "2026-01-01T00:00:00Z",
            "updatedAt": "2026-01-01T00:00:00Z"
        }))
        .unwrap();
        for s in [&visible, &other, &archived] {
            store.save_session(s).await.unwrap();
        }
        append_event(
            &store,
            &visible.id,
            SessionEventKind::UserMessage,
            Some("卡顿 被回退"),
        )
        .await;
        let mut marker = SessionEvent::new(&visible.id, 0, SessionEventKind::Notice);
        marker.data = Some(json!({"historyRewind": {"afterSeq": 0, "beforeSeq": 1}}));
        store.append_event(&mut marker).await.unwrap();
        append_event(
            &store,
            &visible.id,
            SessionEventKind::AssistantMessage,
            Some("卡顿 保留"),
        )
        .await;
        append_event(
            &store,
            &other.id,
            SessionEventKind::AssistantMessage,
            Some("卡顿 另一会话"),
        )
        .await;
        append_event(
            &store,
            &archived.id,
            SessionEventKind::UserMessage,
            Some("卡顿 归档"),
        )
        .await;

        let hits = store.search_conversations("卡顿").await.unwrap();
        let mut message_hits = hits
            .iter()
            .filter(|hit| hit.seq.is_some())
            .map(|hit| {
                (
                    hit.session_id.clone(),
                    hit.seq.unwrap(),
                    hit.excerpt.clone(),
                )
            })
            .collect::<Vec<_>>();
        message_hits.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.cmp(&b.1)));
        assert_eq!(message_hits.len(), 2, "{message_hits:?}");
        assert_eq!(message_hits[0].0, "other");
        assert_eq!(message_hits[1].0, "visible");
        assert_eq!(message_hits[1].1, 3);
        assert!(message_hits[1].2.contains("卡顿 保留"));

        let title_hits = store.search_conversations("路由").await.unwrap();
        assert!(title_hits
            .iter()
            .any(|hit| hit.session_id == "visible" && hit.seq.is_none()));
        cleanup(dir, store).await;
    }

    #[tokio::test]
    async fn search_query_plans_use_projection_and_rewind_index() {
        let (dir, store) = temporary_store("plans").await;
        assert!(SEARCH_MESSAGES_QUERY.contains("FROM session_search_messages"));
        let plan = query_plan(&store, SEARCH_MESSAGES_QUERY, "卡顿").await;
        assert!(
            plan.iter().any(|detail| {
                detail.starts_with("SCAN message") || detail.starts_with("SEARCH message")
            }),
            "expected projected table lookup, got {plan:?}"
        );
        assert!(
            !plan
                .iter()
                .any(|detail| detail.contains("idx_session_events")),
            "projected search must not scan the event log, got {plan:?}"
        );
        assert!(
            plan.iter()
                .any(|detail| { detail.contains("SEARCH marker USING INDEX idx_session_rewinds") }),
            "expected historyRewind lookup to use idx_session_rewinds, got {plan:?}"
        );

        let legacy = query_plan(&store, LEGACY_SEARCH_MESSAGES_QUERY, "卡顿").await;
        assert!(
            legacy
                .iter()
                .any(|detail| { detail.contains("SEARCH marker USING INDEX idx_session_rewinds") }),
            "expected legacy rewind lookup to use idx_session_rewinds, got {legacy:?}"
        );
        cleanup(dir, store).await;
    }

    #[tokio::test]
    async fn legacy_database_defers_index_and_backfills_search_projection() {
        let dir = std::env::temp_dir().join(format!("agenta-store-legacy-{}", crate::new_id()));
        let path = dir.join("agenta.db");
        let store = Store::open(&path).await.unwrap();
        let first = session("legacy-a", "旧会话");
        let second = session("legacy-b", "另一个会话");
        store.save_session(&first).await.unwrap();
        store.save_session(&second).await.unwrap();
        strip_search_projection(&store).await;
        insert_raw_event(
            &store,
            &first.id,
            1,
            "user_message",
            "旧消息 卡顿",
            "2026-01-01T00:00:01Z",
            None,
        )
        .await;
        insert_raw_event(
            &store,
            &first.id,
            2,
            "assistant_message",
            "回填命中",
            "2026-01-01T00:00:02Z",
            None,
        )
        .await;
        insert_raw_event(
            &store,
            &second.id,
            1,
            "user_message",
            "第二会话 卡顿",
            "2026-01-01T00:00:03Z",
            None,
        )
        .await;
        insert_raw_event(
            &store,
            &second.id,
            2,
            "user_message",
            "",
            "2026-01-01T00:00:04Z",
            Some(json!({"attachmentOwner": first.id})),
        )
        .await;
        store.pool().close().await;

        let store = Store::open(&path).await.unwrap();
        assert!(!index_exists(&store, "idx_session_attachment_owner").await);
        assert_eq!(meta_value(&store, BACKFILLED_META_KEY).await, None);
        let hits = store.search_conversations("卡顿").await.unwrap();
        assert_eq!(
            hits.iter().filter(|hit| hit.seq.is_some()).count(),
            2,
            "legacy fallback should still find both messages"
        );

        // Without the deferred index the deletion query must still execute and
        // correctly detect the attachment reference instead of erroring.
        let error = store.delete_session_checked(&first.id).await.unwrap_err();
        assert!(
            error.to_string().contains("其他会话仍引用此会话的附件"),
            "{error}"
        );
        sqlx::query("DELETE FROM session_events WHERE id = ?")
            .bind(format!("raw-{}-2", second.id))
            .execute(store.pool())
            .await
            .unwrap();

        store.backfill_search_messages().await.unwrap();
        assert!(index_exists(&store, "idx_session_attachment_owner").await);
        assert_eq!(
            meta_value(&store, BACKFILLED_META_KEY).await.as_deref(),
            Some("1")
        );
        assert_eq!(meta_value(&store, BACKFILL_CURSOR_META_KEY).await, None);
        assert_eq!(
            search_texts(&store, "卡顿").await,
            vec!["旧消息 卡顿".to_string(), "第二会话 卡顿".to_string()]
        );
        let rows: Vec<(String, i64, String)> = sqlx::query_as(
            "SELECT session_id, seq, text FROM session_search_messages
             ORDER BY session_id, seq",
        )
        .fetch_all(store.pool())
        .await
        .unwrap();
        assert_eq!(
            rows,
            vec![
                (first.id.clone(), 1, "旧消息 卡顿".to_string()),
                (first.id.clone(), 2, "回填命中".to_string()),
                (second.id.clone(), 1, "第二会话 卡顿".to_string()),
            ]
        );
        let hits = store.search_conversations("卡顿").await.unwrap();
        assert_eq!(hits.iter().filter(|hit| hit.seq.is_some()).count(), 2);

        // Running again after completion is a no-op.
        store.backfill_search_messages().await.unwrap();
        store.delete_session_checked(&first.id).await.unwrap();
        assert_eq!(
            search_texts(&store, "卡顿").await,
            vec!["第二会话 卡顿".to_string()]
        );
        store.pool().close().await;
        let _ = tokio::fs::remove_dir_all(&dir).await;
    }

    #[tokio::test]
    async fn backfill_resumes_from_cursor_without_rescanning_finished_pages() {
        let dir = std::env::temp_dir().join(format!("agenta-store-resume-{}", crate::new_id()));
        let path = dir.join("agenta.db");
        let store = Store::open(&path).await.unwrap();
        let first = session("resume-a", "恢复会话");
        let second = session("resume-b", "后续会话");
        store.save_session(&first).await.unwrap();
        store.save_session(&second).await.unwrap();
        strip_search_projection(&store).await;
        insert_raw_event(
            &store,
            &first.id,
            1,
            "user_message",
            "原文本 已回填",
            "2026-01-01T00:00:01Z",
            None,
        )
        .await;
        insert_raw_event(
            &store,
            &first.id,
            2,
            "assistant_message",
            "恢复后继续",
            "2026-01-01T00:00:02Z",
            None,
        )
        .await;
        insert_raw_event(
            &store,
            &second.id,
            1,
            "user_message",
            "后续会话消息",
            "2026-01-01T00:00:03Z",
            None,
        )
        .await;
        store.pool().close().await;

        let store = Store::open(&path).await.unwrap();
        sqlx::query(
            "INSERT INTO session_search_messages (session_id, seq, created_at, text)
             VALUES (?, 1, ?, ?)",
        )
        .bind(&first.id)
        .bind("2026-01-01T00:00:01Z")
        .bind("kept")
        .execute(store.pool())
        .await
        .unwrap();
        sqlx::query("INSERT INTO meta (key, value) VALUES (?, ?)")
            .bind(BACKFILL_CURSOR_META_KEY)
            .bind(json!({"sessionId": first.id, "afterSeq": 1}).to_string())
            .execute(store.pool())
            .await
            .unwrap();

        store.backfill_search_messages().await.unwrap();
        assert_eq!(
            meta_value(&store, BACKFILLED_META_KEY).await.as_deref(),
            Some("1")
        );
        assert_eq!(meta_value(&store, BACKFILL_CURSOR_META_KEY).await, None);
        let kept: String = sqlx::query_scalar(
            "SELECT text FROM session_search_messages WHERE session_id = ? AND seq = 1",
        )
        .bind(&first.id)
        .fetch_one(store.pool())
        .await
        .unwrap();
        assert_eq!(kept, "kept");
        assert_eq!(
            search_texts(&store, "恢复后继续").await,
            vec!["恢复后继续".to_string()]
        );
        assert_eq!(
            search_texts(&store, "后续会话消息").await,
            vec!["后续会话消息".to_string()]
        );
        store.pool().close().await;
        let _ = tokio::fs::remove_dir_all(&dir).await;
    }
}
