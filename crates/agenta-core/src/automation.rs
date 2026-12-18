//! Durable daemon work. A claim may be replayed. A runtime dispatch may not:
//! provider processes do not participate in SQLite transactions.
use crate::Store;
use agenta_protocol::{BackgroundLaunchWindow, BackgroundLimits};
use anyhow::{ensure, Result};
use chrono::{DateTime, Duration, Utc};
use serde::Deserialize;
use serde_json::Value;
use sqlx::{Row, SqliteConnection};
use uuid::Uuid;

pub mod background;

pub const WAITING_FOR_SESSION_SLOT: &str = "等待其他后台运行释放名额";
pub const WAITING_FOR_TIMER_SLOT: &str = "等待定时任务释放名额";
pub const WAITING_FOR_LAUNCH_SLOT: &str = "等待后台启动名额";

pub fn validate_background_limits(limits: &BackgroundLimits) -> Result<()> {
    ensure!(
        limits.max_concurrent_sessions != Some(0) && limits.max_concurrent_timers != Some(0),
        "并发上限必须是正整数"
    );
    if let Some(window) = &limits.launch_window {
        ensure!(window.hours > 0, "统计周期至少为 1 小时");
        ensure!(
            window.max_total != Some(0) && window.max_per_todo != Some(0)
                && (window.max_total.is_some() || window.max_per_todo.is_some()),
            "请填写至少一个大于 0 的启动次数上限"
        );
    }
    ensure!(
        !limits.enabled || limits.max_concurrent_sessions.is_some()
            || limits.max_concurrent_timers.is_some() || limits.launch_window.is_some(),
        "请设置至少一项限流规则"
    );
    Ok(())
}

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

// Deferred review callbacks can leave unclaimed chief reviews behind them.
// Let member receipts and timers bound to the original session reach the
// scheduler, which rechecks live approvals. Legacy timers omit sessionId.
// Leased work and older receipts for this Todo always stay ordered.
pub async fn claim(store: &Store, now: DateTime<Utc>) -> Result<Option<Event>> {
    let lease = Uuid::new_v4().to_string();
    let row = sqlx::query(
        "UPDATE event_queue SET state='leased', lease=?, lease_until=? WHERE rowid=(
          SELECT q.rowid FROM event_queue q
          WHERE ((q.state='ready' AND q.available_at<=?) OR (q.state='leased' AND q.lease_until<=?))
            AND NOT EXISTS (SELECT 1 FROM kv WHERE key='background.paused:' || q.target AND value='true')
            AND NOT EXISTS (SELECT 1 FROM event_queue prior WHERE prior.target=q.target
              AND prior.rowid<q.rowid AND prior.state IN ('ready','leased','dispatching')
              AND NOT (prior.state='ready' AND (
                (prior.wait_reason IS NOT NULL
                  AND (q.key GLOB 'approval:*' OR q.key GLOB 'question:*' OR q.key GLOB 'retry:approval:*' OR q.key GLOB 'retry:question:*')
                  AND prior.key NOT GLOB 'approval:*' AND prior.key NOT GLOB 'question:*'
                  AND prior.key NOT GLOB 'retry:approval:*' AND prior.key NOT GLOB 'retry:question:*')
                OR ((q.key GLOB 'delegation:*' OR q.key GLOB 'retry:delegation:*'
                   OR (q.kind='start' AND (q.key GLOB 'routine:*' OR q.key GLOB 'retry:routine:*')
                     AND json_extract(q.payload,'$.followup') IS 1
                     AND EXISTS (SELECT 1 FROM routines r
                       WHERE r.id=json_extract(q.payload,'$.routineId')
                         AND json_extract(r.data,'$.todoId')=json_extract(q.payload,'$.todoId')
                         AND q.target='todo:' || json_extract(r.data,'$.todoId')
                         AND json_extract(r.data,'$.originSessionId')=COALESCE(
                           json_extract(q.payload,'$.retrySessionId'),json_extract(q.payload,'$.sessionId'),
                           json_extract(r.data,'$.originSessionId')))))
                  AND (prior.kind='chief_review' OR prior.key GLOB 'approval:*' OR prior.key GLOB 'retry:approval:*')
                  AND EXISTS (SELECT 1 FROM event_queue head WHERE head.target=q.target
                    AND head.rowid<=prior.rowid AND head.state='ready' AND head.wait_reason IS NOT NULL
                    AND (head.key GLOB 'approval:*' OR head.key GLOB 'retry:approval:*'))))))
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
    // Foreground leases belong to the previous process. Active snapshots
    // are reconciled by recover_active_sessions, never by timer dispatch.
    sqlx::query("DELETE FROM event_queue WHERE kind='session_turn' AND state='reserved'")
        .execute(store.pool())
        .await?;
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

pub async fn recheck_limit_waits(conn: &mut SqliteConnection) -> Result<()> {
    sqlx::query("UPDATE event_queue SET available_at=0 WHERE kind='start' AND state='ready' AND wait_reason IN (?,?,?)")
        .bind(WAITING_FOR_SESSION_SLOT)
        .bind(WAITING_FOR_TIMER_SLOT)
        .bind(WAITING_FOR_LAUNCH_SLOT)
        .execute(conn)
        .await?;
    Ok(())
}

pub struct ActiveRuns {
    pub sessions: u32,
    pub timers: u32,
}

pub async fn active_runs(store: &Store) -> Result<ActiveRuns> {
    let row = sqlx::query(
        "SELECT COUNT(DISTINCT q.session_id) AS sessions,
                COUNT(DISTINCT CASE WHEN json_extract(q.payload,'$.routineId') IS NOT NULL
                  OR q.key GLOB 'weekly:*' OR q.key GLOB 'retry:*weekly:*' THEN q.session_id END) AS timers
         FROM event_queue q JOIN entities e ON e.kind='session' AND e.id=q.session_id
         WHERE q.outcome='running'
           AND json_extract(e.data,'$.status') IN ('starting','running','waiting_approval')",
    )
    .fetch_one(store.pool())
    .await?;
    Ok(ActiveRuns { sessions: row.try_get("sessions")?, timers: row.try_get("timers")? })
}

pub async fn launch_blocked_until(
    store: &Store,
    target: &str,
    now: DateTime<Utc>,
    limit: &BackgroundLaunchWindow,
) -> Result<Option<DateTime<Utc>>> {
    // A recorded origin is a continuation. The payload checks cover old
    // callbacks from before the queue stored the selected origin separately.
    // The Nth newest launch is the one that must expire to open a slot.
    let window = Duration::hours(i64::from(limit.hours));
    let global_offset = limit.max_total.map(|count| i64::from(count) - 1);
    let todo_offset = limit.max_per_todo.map(|count| i64::from(count) - 1);
    let latest: Option<i64> = sqlx::query_scalar(
        "WITH launches AS (
            SELECT target, dispatched_at FROM event_queue
            WHERE kind='start' AND dispatched_at>?1 AND dispatched_at<=?2
              AND origin_session_id IS NULL
              AND json_extract(payload,'$.sessionId') IS NULL
              AND json_extract(payload,'$.retrySessionId') IS NULL
         ),
         global_slot AS (SELECT dispatched_at FROM launches WHERE ?3 IS NOT NULL
                         ORDER BY dispatched_at DESC LIMIT 1 OFFSET COALESCE(?3,0)),
         todo_slot AS (SELECT dispatched_at FROM launches WHERE target=?4 AND ?5 IS NOT NULL
                       ORDER BY dispatched_at DESC LIMIT 1 OFFSET COALESCE(?5,0))
         SELECT MAX(dispatched_at) FROM (SELECT * FROM global_slot UNION ALL SELECT * FROM todo_slot)",
    )
    .bind((now - window).timestamp_millis())
    .bind(now.timestamp_millis())
    .bind(global_offset)
    .bind(target)
    .bind(todo_offset)
    .fetch_one(store.pool())
    .await?;
    Ok(latest.and_then(DateTime::from_timestamp_millis).map(|at| at + window))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::routines;
    use agenta_protocol::{Todo, TodoStatus};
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
        let limit = BackgroundLaunchWindow { hours: 24, max_total: Some(1), max_per_todo: None };
        assert!(launch_blocked_until(&store, &target, now, &limit).await.unwrap().is_some());
        assert_eq!(
            launch_blocked_until(&store, &target, now + Duration::days(2), &limit)
                .await
                .unwrap(),
            None
        );
        reopened.pool().close().await;
        store.pool().close().await;
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn the_launch_window_counts_only_new_sessions() {
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let store = Store::open(&dir.join("db")).await.unwrap();
        let now = DateTime::from_timestamp_millis(Utc::now().timestamp_millis()).unwrap();
        let a = "todo:a";
        let b = "todo:b";
        for (key, target, age, origin, payload) in [
            ("start:1", b, 60, None, json!({})),
            ("start:2", a, 50, None, json!({})),
            ("start:3", b, 40, None, json!({})),
            ("routine:4", a, 5, Some("s"), json!({"followup":true})),
            ("question:5", a, 2, None, json!({"sessionId":"s"})),
        ] {
            let at = now - Duration::minutes(age);
            enqueue(&store, key, target, "start", &payload).await.unwrap();
            let event = claim(&store, now).await.unwrap().unwrap();
            if let Some(session) = origin {
                record_origin(&store, &event, session).await.unwrap();
            }
            reserve_dispatch(&store, &event, "s", at).await.unwrap();
            let mut conn = store.pool().acquire().await.unwrap();
            finish_on(&mut conn, &event, None).await.unwrap();
        }

        let limit = |max_total, max_per_todo| BackgroundLaunchWindow { hours: 2, max_total, max_per_todo };
        let global_ready = now + Duration::hours(1);
        let a_ready = now + Duration::minutes(70);
        assert_eq!(launch_blocked_until(&store, a, now, &limit(Some(3), Some(1))).await.unwrap(), Some(a_ready));
        assert_eq!(launch_blocked_until(&store, a, now, &limit(Some(3), None)).await.unwrap(), Some(global_ready));
        assert_eq!(launch_blocked_until(&store, a, now, &limit(None, Some(1))).await.unwrap(), Some(a_ready));
        assert_eq!(launch_blocked_until(&store, a, now, &limit(Some(4), Some(2))).await.unwrap(), None);
        assert_eq!(launch_blocked_until(&store, a, a_ready, &limit(Some(3), Some(1))).await.unwrap(), None);
        store.pool().close().await;
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn member_receipts_can_pass_a_deferred_review_but_other_work_stays_ordered() {
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let store = Store::open(&dir.join("db")).await.unwrap();
        let now = Utc::now();
        let target = "todo:team";
        for (key, kind) in [
            ("approval:old", "start"),
            ("delegation:a", "start"),
            ("chief_review:b", "chief_review"),
            ("delegation:c", "start"),
            ("routine:timer", "start"),
            ("delegation:d", "start"),
        ] {
            enqueue(&store, key, target, kind, &json!({})).await.unwrap();
        }
        let head = claim(&store, now).await.unwrap().unwrap();
        assert_eq!(head.key, "approval:old");
        assert!(claim(&store, now).await.unwrap().is_none());
        defer_with_reason(&store, &head, now + Duration::seconds(5), None, Some("waiting"))
            .await
            .unwrap();
        for expected in ["delegation:a", "delegation:c"] {
            let event = claim(&store, now).await.unwrap().unwrap();
            assert_eq!(event.key, expected);
            assert!(claim(&store, now).await.unwrap().is_none());
            let mut conn = store.pool().acquire().await.unwrap();
            assert!(finish_on(&mut conn, &event, None).await.unwrap());
        }
        assert!(claim(&store, now).await.unwrap().is_none());
        let retry = claim(&store, now + Duration::seconds(6))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(retry.key, head.key);
        store.pool().close().await;
        std::fs::remove_dir_all(dir).unwrap();
    }
}
