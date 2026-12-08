//! Durable daemon work. A claim may be replayed. A runtime dispatch may not:
//! provider processes do not participate in SQLite transactions.
use crate::Store;
use anyhow::{ensure, Result};
use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::Value;
use sqlx::{Row, SqliteConnection};
use uuid::Uuid;

pub mod background;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Start {
    pub todo_id: String,
    #[serde(default)]
    pub followup: bool,
    pub prompt: Option<String>,
    pub session_id: Option<String>,
    pub routine_id: Option<String>,
    pub retry_session_id: Option<String>,
    #[serde(default)]
    pub question_answer: Option<Value>,
}

pub(crate) async fn migrate(store: &Store) -> Result<()> {
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    let columns: Vec<String> =
        sqlx::query_scalar("SELECT name FROM pragma_table_info('event_queue')")
            .fetch_all(&mut *tx)
            .await?;
    for (column, datatype) in [
        ("queued_at", "INTEGER"),
        ("finished_at", "INTEGER"),
        ("wait_reason", "TEXT"),
        ("origin_session_id", "TEXT"),
    ] {
        if !columns.iter().any(|existing| existing == column) {
            sqlx::query(&format!(
                "ALTER TABLE event_queue ADD COLUMN {column} {datatype}"
            ))
            .execute(&mut *tx)
            .await?;
        }
    }
    tx.commit().await?;
    Ok(())
}

pub struct Event {
    pub key: String,
    pub kind: String,
    pub target: String,
    pub payload: Value,
    pub attempts: u32,
    lease: String,
}

impl Event {
    pub fn trigger_key(&self) -> &str {
        self.key.trim_start_matches("retry:")
    }
}

pub async fn enqueue(
    store: &Store,
    key: &str,
    target: &str,
    kind: &str,
    payload: &Value,
) -> Result<()> {
    enqueue_on(
        &mut *store.pool().acquire().await?,
        key,
        target,
        kind,
        payload,
    )
    .await
}

pub async fn enqueue_on(
    conn: &mut SqliteConnection,
    key: &str,
    target: &str,
    kind: &str,
    payload: &Value,
) -> Result<()> {
    enqueue_at_on(conn, key, target, kind, payload, DateTime::UNIX_EPOCH).await
}

pub(crate) async fn enqueue_at_on(
    conn: &mut SqliteConnection,
    key: &str,
    target: &str,
    kind: &str,
    payload: &Value,
    at: DateTime<Utc>,
) -> Result<()> {
    sqlx::query("INSERT INTO event_queue(key,target,kind,payload,queued_at,available_at) VALUES(?,?,?,?,?,?) ON CONFLICT(key) DO NOTHING")
        .bind(key).bind(target).bind(kind).bind(payload.to_string()).bind(Utc::now().timestamp_millis()).bind(at.timestamp_millis())
        .execute(conn).await?;
    Ok(())
}

pub async fn claim(store: &Store, now: DateTime<Utc>) -> Result<Option<Event>> {
    let lease = Uuid::new_v4().to_string();
    let row = sqlx::query(
        "UPDATE event_queue SET state='leased', lease=?, lease_until=? WHERE rowid=(
          SELECT q.rowid FROM event_queue q
          WHERE ((q.state='ready' AND q.available_at<=?) OR (q.state='leased' AND q.lease_until<=?))
            AND NOT EXISTS (SELECT 1 FROM kv WHERE key='background.paused:' || q.target AND value='true')
            AND NOT EXISTS (SELECT 1 FROM event_queue prior WHERE prior.target=q.target
              AND prior.rowid<q.rowid AND prior.state IN ('ready','leased','dispatching')
              AND NOT (prior.state='ready' AND prior.wait_reason IS NOT NULL
                AND (q.key GLOB 'approval:*' OR q.key GLOB 'question:*' OR q.key GLOB 'retry:approval:*' OR q.key GLOB 'retry:question:*')
                AND prior.key NOT GLOB 'approval:*' AND prior.key NOT GLOB 'question:*'
                AND prior.key NOT GLOB 'retry:approval:*' AND prior.key NOT GLOB 'retry:question:*'))
          ORDER BY q.rowid LIMIT 1)
         RETURNING key, target, kind, payload, attempts",
    )
    .bind(&lease)
    .bind(now.timestamp_millis() + 60_000)
    .bind(now.timestamp_millis())
    .bind(now.timestamp_millis())
    .fetch_optional(store.pool())
    .await?;
    row.map(|r| {
        Ok(Event {
            key: r.try_get("key")?,
            target: r.try_get("target")?,
            kind: r.try_get("kind")?,
            payload: serde_json::from_str(r.try_get("payload")?)?,
            attempts: r.try_get("attempts")?,
            lease,
        })
    })
    .transpose()
}

/// Only called after acquiring the exclusive home lock, before starting the worker.
pub async fn recover(store: &Store) -> Result<Vec<Event>> {
    sqlx::query(
        "UPDATE event_queue SET state='ready', lease=NULL, lease_until=NULL WHERE state='leased'",
    )
    .execute(store.pool())
    .await?;
    sqlx::query(
        "UPDATE event_queue SET outcome=CASE WHEN EXISTS(SELECT 1 FROM entities e
        WHERE e.kind='session' AND e.id=event_queue.session_id AND json_extract(e.data,'$.status')
        IN ('completed','waiting_input')) THEN 'completed' ELSE 'interrupted' END
        WHERE state='done' AND outcome='running'",
    )
    .execute(store.pool())
    .await?;
    unconfirmed_dispatches(store).await
}

pub async fn unconfirmed_dispatches(store: &Store) -> Result<Vec<Event>> {
    let rows = sqlx::query(
        "SELECT key,target,kind,payload,attempts,lease FROM event_queue WHERE state='dispatching'",
    )
    .fetch_all(store.pool())
    .await?;
    rows.into_iter()
        .map(|r| {
            Ok(Event {
                key: r.try_get("key")?,
                target: r.try_get("target")?,
                kind: r.try_get("kind")?,
                payload: serde_json::from_str(r.try_get("payload")?)?,
                attempts: r.try_get("attempts")?,
                lease: r.try_get("lease")?,
            })
        })
        .collect()
}

pub async fn reserve_dispatch(
    store: &Store,
    event: &Event,
    session_id: &str,
    now: DateTime<Utc>,
) -> Result<()> {
    let result = sqlx::query(
        "UPDATE event_queue SET state='dispatching',outcome='running',session_id=?,dispatched_at=?,
         wait_reason=NULL,error=NULL WHERE key=? AND state='leased' AND lease=?
         AND NOT EXISTS (SELECT 1 FROM kv WHERE key='background.paused:' || event_queue.target AND value='true')",
    )
    .bind(session_id)
    .bind(now.timestamp_millis())
    .bind(&event.key)
    .bind(&event.lease)
    .execute(store.pool())
    .await?;
    ensure!(result.rows_affected() == 1, "事件已取消或租约已失效");
    Ok(())
}

pub async fn record_origin(store: &Store, event: &Event, session_id: &str) -> Result<()> {
    sqlx::query(
        "UPDATE event_queue SET origin_session_id=? WHERE key=? AND state='leased' AND lease=?",
    )
    .bind(session_id)
    .bind(&event.key)
    .bind(&event.lease)
    .execute(store.pool())
    .await?;
    Ok(())
}

pub async fn defer(
    store: &Store,
    event: &Event,
    until: DateTime<Utc>,
    error: Option<&str>,
) -> Result<()> {
    defer_with_reason(store, event, until, error, None).await
}

pub async fn defer_with_reason(
    store: &Store,
    event: &Event,
    until: DateTime<Utc>,
    error: Option<&str>,
    waiting: Option<&str>,
) -> Result<()> {
    defer_on(
        &mut *store.pool().acquire().await?,
        event,
        until,
        error,
        waiting,
    )
    .await?;
    Ok(())
}

pub(crate) async fn defer_on(
    conn: &mut SqliteConnection,
    event: &Event,
    until: DateTime<Utc>,
    error: Option<&str>,
    waiting: Option<&str>,
) -> Result<bool> {
    let result = sqlx::query(
        "UPDATE event_queue SET state='ready', lease=NULL, lease_until=NULL, available_at=?,
        attempts=attempts+?, error=?, wait_reason=? WHERE key=? AND state='leased' AND lease=?",
    )
    .bind(until.timestamp_millis())
    .bind(i32::from(error.is_some()))
    .bind(error)
    .bind(waiting)
    .bind(&event.key)
    .bind(&event.lease)
    .execute(conn)
    .await?;
    Ok(result.rows_affected() == 1)
}

pub async fn finish_on(
    conn: &mut SqliteConnection,
    event: &Event,
    error: Option<&str>,
) -> Result<bool> {
    let result = sqlx::query(
        "UPDATE event_queue SET state=?, error=?, lease=NULL, lease_until=NULL, wait_reason=NULL, finished_at=?,
        outcome=CASE WHEN ? IS NOT NULL AND dispatched_at IS NOT NULL THEN 'failed' ELSE outcome END,
        payload=CASE WHEN kind='source' AND ? IS NULL THEN '{}' ELSE payload END
        WHERE key=? AND lease=? AND state IN ('leased','dispatching')",
    )
    .bind(if error.is_some() { "failed" } else { "done" })
    .bind(error)
    .bind(Utc::now().timestamp_millis())
    .bind(error)
    .bind(error)
    .bind(&event.key)
    .bind(&event.lease)
    .execute(conn)
    .await?;
    Ok(result.rows_affected() == 1)
}

pub struct RunCounts {
    pub active: i64,
    pub day: i64,
    pub target_day: i64,
}

pub async fn run_counts(store: &Store, target: &str, now: DateTime<Utc>) -> Result<RunCounts> {
    let row = sqlx::query(
        "SELECT COUNT(*) AS total, COUNT(CASE WHEN target=? THEN 1 END) AS per_target
         FROM event_queue WHERE dispatched_at>=?",
    )
    .bind(target)
    .bind((now - chrono::Duration::days(1)).timestamp_millis())
    .fetch_one(store.pool())
    .await?;
    let active = sqlx::query_scalar(
        "SELECT COUNT(*) FROM entities e WHERE kind='session'
         AND id IN (SELECT session_id FROM event_queue WHERE outcome='running')
         AND json_extract(e.data,'$.status') IN ('starting','running','waiting_approval')",
    )
    .fetch_one(store.pool())
    .await?;
    Ok(RunCounts {
        active,
        day: row.try_get("total")?,
        target_day: row.try_get("per_target")?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::routines;
    use agenta_protocol::{Todo, TodoStatus};
    use chrono::Duration;
    use serde_json::json;

    #[tokio::test]
    async fn duplicate_delivery_expired_lease_and_independent_targets() {
        let root = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let store = Store::open(&root.join("db")).await.unwrap();
        let now = Utc::now();
        for (key, target) in [("1", "a"), ("1", "a"), ("2", "a"), ("3", "b")] {
            enqueue(&store, key, target, "source", &json!({"id":key}))
                .await
                .unwrap();
        }
        let first = claim(&store, now).await.unwrap().unwrap();
        let other = claim(&store, now).await.unwrap().unwrap();
        assert_eq!((&*first.key, &*other.key), ("1", "3"));
        assert!(claim(&store, now).await.unwrap().is_none());
        let later = now + Duration::minutes(2);
        let retry = claim(&store, later).await.unwrap().unwrap();
        assert_eq!(first.key, retry.key);
        let mut conn = store.pool().acquire().await.unwrap();
        assert!(!finish_on(&mut conn, &first, None).await.unwrap());
        assert!(finish_on(&mut conn, &retry, None).await.unwrap());
        let next = claim(&store, later).await.unwrap().unwrap();
        assert_eq!(next.key, "2");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn crash_before_handoff_requeues_and_after_handoff_needs_confirmation() {
        let root = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let path = root.join("db");
        let store = Store::open(&path).await.unwrap();
        let now = Utc::now();
        let todo = Todo::new("运行一次");
        store.save_todo(&todo).await.unwrap();
        let target = format!("todo:{}", todo.id);
        enqueue(&store, "run", &target, "start", &json!({"todoId":todo.id}))
            .await
            .unwrap();
        let first = claim(&store, now).await.unwrap().unwrap();
        let reopened = Store::open(&path).await.unwrap();
        assert!(recover(&reopened).await.unwrap().is_empty());
        let retry = claim(&reopened, now).await.unwrap().unwrap();
        assert!(reserve_dispatch(&store, &first, "old-worker", now)
            .await
            .is_err());
        reserve_dispatch(&reopened, &retry, "session", now)
            .await
            .unwrap();
        let pending = recover(&store).await.unwrap();
        assert_eq!(pending.len(), 1);
        assert!(claim(&store, now + Duration::days(1))
            .await
            .unwrap()
            .is_none());
        let changes = routines::finish(&store, &pending[0], Some("请核对"), true)
            .await
            .unwrap();
        assert_eq!(changes.todos[0].status, TodoStatus::NeedsMe);
        assert!(recover(&store).await.unwrap().is_empty());
        let counts = run_counts(&store, &target, now).await.unwrap();
        assert_eq!((counts.day, counts.target_day), (1, 1));
        assert_eq!(
            run_counts(&store, &target, now + Duration::days(2))
                .await
                .unwrap()
                .day,
            0
        );
        std::fs::remove_dir_all(root).unwrap();
    }
}
