//! Todo controls and history over the scheduler's durable queue.
use super::{enqueue_on, Start};
use crate::{actions, Store};
use agenta_protocol::{
    BackgroundRun, BackgroundRunStatus, BackgroundTrigger, Routine, SourceKind, Todo,
    TodoBackground, TodoStatus,
};
use anyhow::{ensure, Context, Result};
use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::Value;
use sqlx::{Row, SqliteConnection};

const LEGACY_QUOTA_HOLD: &str = "已达到过去 24 小时的后台运行次数上限，请核对后继续";

fn target(todo_id: &str) -> String {
    format!("todo:{todo_id}")
}

fn pause_key(todo_id: &str) -> String {
    format!("background.paused:{}", target(todo_id))
}

pub async fn set_paused(store: &Store, todo_id: &str, paused: bool) -> Result<()> {
    ensure!(store.get_todo(todo_id).await?.is_some(), "Todo 不存在");
    store
        .kv_set(&pause_key(todo_id), if paused { "true" } else { "false" })
        .await
}

const RUNS: &str = "
    SELECT q.*, r.data AS routine_data, json_extract(r.data,'$.originSessionId') AS legacy_origin,
           CASE WHEN q.state='ready' AND q.wait_reason IS NULL AND q.error IS NULL THEN
             EXISTS(SELECT 1 FROM event_queue prior WHERE prior.target=q.target
                    AND prior.rowid<q.rowid AND prior.state IN ('ready','leased','dispatching'))
           ELSE 0 END AS queued_behind,
           EXISTS(SELECT 1 FROM event_queue WHERE key='retry:' || q.key) AS retried
    FROM event_queue q LEFT JOIN routines r ON r.id=json_extract(q.payload,'$.routineId')
    WHERE q.target=? AND q.kind='start'";

struct Run {
    record: BackgroundRun,
    payload: Value,
}

async fn read_run(
    conn: &mut SqliteConnection,
    row: sqlx::sqlite::SqliteRow,
    todo: &Todo,
    paused: bool,
) -> Result<Run> {
    use BackgroundRunStatus as Status;
    use BackgroundTrigger as Trigger;
    let key: String = row.try_get("key")?;
    let state: &str = row.try_get("state")?;
    let outcome: Option<&str> = row.try_get("outcome")?;
    let dispatched_at: Option<i64> = row.try_get("dispatched_at")?;
    let payload: Value = serde_json::from_str(row.try_get("payload")?)?;
    let addressed_session = payload["sessionId"].as_str();
    let legacy_origin: Option<&str> = row.try_get("legacy_origin")?;
    let session_id: Option<String> = row.try_get("session_id")?;
    let origin: Option<String> = row.try_get("origin_session_id")?;
    let followup = payload["followup"].as_bool().unwrap_or_default();
    let trigger = key.trim_start_matches("retry:");
    let response = trigger.starts_with("approval:") || trigger.starts_with("question:");
    let todo_source = todo.source.as_ref().map(|source| source.kind);
    let source = match trigger.split(':').next() {
        Some("question") => Trigger::Question,
        Some("delegation") => Trigger::Delegation,
        Some("approval") => Trigger::Approval,
        Some("pr") => Trigger::PullRequest,
        Some("weekly") => Trigger::Weekly,
        Some("routine") if !followup => Trigger::Routine,
        Some("routine") if addressed_session.or(legacy_origin).is_some() => Trigger::AgentFollowup,
        Some("routine") => Trigger::Followup,
        Some("start") if todo_source == Some(SourceKind::Lark) => Trigger::Lark,
        Some("start") if todo_source == Some(SourceKind::Github) => Trigger::Github,
        _ => Trigger::Other,
    };
    let (status, note) = match (state, dispatched_at, outcome) {
        ("ready" | "leased", _, _) if paused => (Status::Queued, Some("后台已暂停，继续后处理")),
        ("ready", _, _) if row.try_get::<bool, _>("queued_behind")? => {
            (Status::Queued, Some("等待同一 Todo 中更早的任务"))
        }
        ("ready" | "leased", _, _) => (Status::Queued, row.try_get("wait_reason")?),
        // A provider RPC error after reservation may still have reached the provider.
        ("dispatching", _, _) | ("failed", Some(_), _) => (Status::Unconfirmed, None),
        ("failed", None, _) => (Status::Failed, None),
        ("done", Some(_), Some("failed")) => (Status::Failed, Some("已交付，原会话执行失败")),
        ("done", Some(_), Some("interrupted")) => (Status::Delivered, Some("已交付，原会话已中断")),
        ("done", Some(_), _) => (Status::Delivered, None),
        ("done", None, _) => (Status::Skipped, Some("触发已跳过")),
        ("cancelled", _, _) => (Status::Cancelled, Some("关联日程已变更或取消")),
        _ => (Status::Unconfirmed, None),
    };
    let completed_followup = if todo.status == TodoStatus::Done && matches!(source, Trigger::AgentFollowup) {
        row.try_get::<Option<&str>, _>("routine_data")?
            .map(serde_json::from_str::<Routine>)
            .transpose()?
            .is_some_and(|routine| routine.continues_completed_todo(todo))
    } else {
        false
    };
    // Legacy failed rows have the same pre-handoff invariant. Require a
    // coherent trigger and payload before giving them a retry entry point.
    let can_retry = state == "failed"
        && dispatched_at.is_none()
        && !row.try_get::<bool, _>("retried")?
        && (todo.status.is_open() || response || completed_followup)
        && Start::deserialize(&payload).is_ok_and(|start| {
            start.todo_id == todo.id
                && (!start.followup || start.prompt.is_some_and(|prompt| !prompt.trim().is_empty()))
                && (!response || (start.followup && start.session_id.is_some()))
        })
        && !actions::is_obsolete_completion_callback(conn, &key, &todo.id).await?;
    let reason = note.map(str::to_owned).or(row.try_get("error")?);
    let record = BackgroundRun {
        retry_of: key.strip_prefix("retry:").map(str::to_owned),
        key,
        source,
        status,
        reason,
        session_id: session_id.or(origin).or_else(|| {
            payload["retrySessionId"]
                .as_str()
                .or(addressed_session)
                .or(legacy_origin)
                .map(str::to_owned)
        }),
        queued_at: row
            .try_get::<Option<i64>, _>("queued_at")?
            .and_then(DateTime::from_timestamp_millis),
        dispatched_at: dispatched_at.and_then(DateTime::from_timestamp_millis),
        finished_at: row
            .try_get::<Option<i64>, _>("finished_at")?
            .and_then(DateTime::from_timestamp_millis),
        can_retry,
    };
    Ok(Run { record, payload })
}

pub async fn inspect(store: &Store, todo_id: &str) -> Result<TodoBackground> {
    let mut tx = store.pool().begin().await?;
    let todo = Store::get_on::<Todo>(&mut *tx, "todo", todo_id)
        .await?
        .context("Todo 不存在")?;
    let paused: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM kv WHERE key=? AND value='true')")
            .bind(pause_key(todo_id))
            .fetch_one(&mut *tx)
            .await?;
    let rows = sqlx::query(&format!("{RUNS} ORDER BY q.rowid DESC"))
        .bind(target(todo_id))
        .fetch_all(&mut *tx)
        .await?;
    let mut runs = Vec::with_capacity(rows.len());
    for row in rows {
        runs.push(read_run(&mut tx, row, &todo, paused).await?.record);
    }
    tx.commit().await?;
    Ok(TodoBackground { paused, runs })
}

pub async fn recover_quota_blocked_followups(store: &Store) -> Result<()> {
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    let rows = sqlx::query(
        "SELECT q.key, t.id AS todo_id, r.id AS routine_id,
            json_extract(t.data,'$.updatedAt') AS todo_revision,
            json_extract(q.payload,'$.previousTodoStatus') AS previous_status,
            (json_extract(q.payload,'$.needsMeAt')=json_extract(t.data,'$.updatedAt')) AS same_revision,
            EXISTS(SELECT 1 FROM session_events e WHERE e.session_id=q.origin_session_id
               AND json_extract(e.data,'$.kind')='user_message'
               AND julianday(e.created_at)>=julianday(json_extract(q.payload,'$.needsMeAt'))) AS continued,
            (s.id IS NULL OR r.id IS NULL
             OR EXISTS(SELECT 1 FROM event_queue newer WHERE newer.target=q.target AND newer.rowid>q.rowid
               AND (newer.state IN ('ready','leased','dispatching') OR newer.dispatched_at IS NOT NULL))
             OR EXISTS(SELECT 1 FROM routines newer WHERE newer.next_at IS NOT NULL
               AND json_extract(newer.data,'$.todoId')=t.id
               AND json_extract(newer.data,'$.originSessionId') IS q.origin_session_id)) AS superseded
         FROM event_queue q
         JOIN entities t ON t.kind='todo' AND q.target='todo:' || t.id
         LEFT JOIN routines r ON r.id=json_extract(q.payload,'$.routineId') AND r.next_at IS NULL
            AND json_extract(r.data,'$.lastError')=q.error
            AND json_extract(r.data,'$.todoId')=t.id
            AND json_extract(r.data,'$.prompt')=json_extract(q.payload,'$.prompt')
         LEFT JOIN entities s ON s.kind='session' AND s.id=q.origin_session_id
            AND json_extract(s.data,'$.todoId')=t.id
            AND json_extract(s.data,'$.status') NOT IN ('archived','completed')
         WHERE q.kind='start' AND q.state='failed' AND q.dispatched_at IS NULL AND q.error=?
            AND (q.key GLOB 'routine:*' OR q.key GLOB 'retry:routine:*')
            AND json_extract(q.payload,'$.followup')=1
            AND q.origin_session_id IS NOT NULL
            AND json_extract(q.payload,'$.needsMeAt') IS NOT NULL
            AND json_extract(q.payload,'$.previousTodoStatus') IN ('unscheduled','ready','in_progress')
            AND json_extract(t.data,'$.status')='needs_me' AND json_extract(t.data,'$.needsMeReason')=q.error",
    )
    .bind(LEGACY_QUOTA_HOLD)
    .fetch_all(&mut *tx)
    .await?;
    for row in rows {
        let todo_id: &str = row.try_get("todo_id")?;
        let continued: bool = row.try_get("continued")?;
        if !continued && !row.try_get::<bool, _>("same_revision")? {
            continue;
        }
        let status = if continued { "in_progress" } else { row.try_get("previous_status")? };
        let restored = restore_failure_hold_on(
            &mut tx, todo_id, Some(LEGACY_QUOTA_HOLD), status, row.try_get("todo_revision")?,
        ).await?;
        if restored.is_none() {
            continue;
        }

        // This row stopped before handoff. A newer turn or schedule already
        // covers the continuation, so only restore the Todo in that case.
        let superseded = continued || row.try_get::<bool, _>("superseded")?;
        sqlx::query(
            "UPDATE event_queue SET state=?,error=NULL,available_at=0,
                payload=json_remove(payload,'$.needsMeAt','$.previousTodoStatus'),
                finished_at=CASE WHEN ? THEN finished_at ELSE NULL END WHERE key=?",
        )
        .bind(if superseded { "cancelled" } else { "ready" })
        .bind(superseded)
        .bind(row.try_get::<&str, _>("key")?)
        .execute(&mut *tx)
        .await?;
        if let Some(routine_id) = row.try_get::<Option<&str>, _>("routine_id")? {
            sqlx::query("UPDATE routines SET data=json_set(data,'$.lastError',NULL) WHERE id=?")
                .bind(routine_id)
                .execute(&mut *tx)
                .await?;
        }
    }
    tx.commit().await?;
    Ok(())
}

pub async fn retry(store: &Store, todo_id: &str, key: &str) -> Result<Option<Todo>> {
    let target = target(todo_id);
    let retry_key = format!("retry:{key}");
    // The eligibility check and insert share the SQLite writer lock. The new
    // key is deterministic and survives both concurrent clicks and restarts.
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    let todo = Store::get_on::<Todo>(&mut *tx, "todo", todo_id)
        .await?
        .context("Todo 不存在")?;
    let row = sqlx::query(&format!("{RUNS} AND q.key=?"))
        .bind(&target)
        .bind(key)
        .fetch_optional(&mut *tx)
        .await?
        .context("该 Todo 没有这条后台执行记录")?;
    let Run {
        record,
        mut payload,
    } = read_run(&mut tx, row, &todo, false).await?;
    ensure!(record.can_retry, "这条后台执行记录当前无法重试");
    let changed = release_failure_hold(&mut tx, &todo.id, record.reason.as_deref(), &mut payload).await?;
    if payload["followup"].as_bool() == Some(true) {
        if let Some(id) = record.session_id {
            payload["retrySessionId"] = Value::String(id);
        }
    }
    enqueue_on(&mut tx, &retry_key, &target, "start", &payload).await?;
    tx.commit().await?;
    Ok(changed)
}

async fn release_failure_hold(
    conn: &mut SqliteConnection,
    todo_id: &str,
    reason: Option<&str>,
    payload: &mut Value,
) -> Result<Option<Todo>> {
    let marked_at = payload
        .as_object_mut()
        .and_then(|fields| fields.remove("needsMeAt"));
    let previous_status = payload
        .as_object_mut()
        .and_then(|fields| fields.remove("previousTodoStatus"));
    let (Some(marked_at), Some(previous_status)) = (
        marked_at.as_ref().and_then(Value::as_str),
        previous_status.as_ref().and_then(Value::as_str),
    ) else {
        return Ok(None);
    };
    // Clear only the exact NeedsMe revision written by this failed attempt.
    restore_failure_hold_on(conn, todo_id, reason, previous_status, marked_at).await
}

async fn restore_failure_hold_on(
    conn: &mut SqliteConnection,
    todo_id: &str,
    reason: Option<&str>,
    previous_status: &str,
    revision: &str,
) -> Result<Option<Todo>> {
    let now = Utc::now().to_rfc3339();
    let updated: Option<String> = sqlx::query_scalar(
        "UPDATE entities SET data=json_set(data,'$.status',?,'$.needsMeReason',NULL,'$.updatedAt',?), updated_at=?
         WHERE kind='todo' AND id=? AND json_extract(data,'$.status')='needs_me'
         AND json_extract(data,'$.updatedAt')=? AND json_extract(data,'$.needsMeReason')=?
         AND NOT EXISTS(SELECT 1 FROM pending_actions WHERE todo_id=? AND status='pending')
         RETURNING data",
    )
    .bind(previous_status)
    .bind(&now)
    .bind(&now)
    .bind(todo_id)
    .bind(revision)
    .bind(reason)
    .bind(todo_id)
    .fetch_optional(conn)
    .await?;
    updated
        .map(|data| Ok(serde_json::from_str(&data)?))
        .transpose()
}

#[cfg(test)]
mod tests {
    use super::*;
    use agenta_protocol::TodoStatus;
    use serde_json::json;
    use sqlx::{sqlite::SqliteConnectOptions, Connection};
    use uuid::Uuid;

    #[tokio::test]
    async fn legacy_queue_migrates_and_concurrent_retry_keeps_manual_attention() {
        let root = std::env::temp_dir().join(Uuid::new_v4().to_string());
        std::fs::create_dir(&root).unwrap();
        let path = root.join("agenta.db");
        let options = SqliteConnectOptions::new()
            .filename(&path)
            .create_if_missing(true);
        let mut old = SqliteConnection::connect_with(&options).await.unwrap();
        sqlx::query(
            "CREATE TABLE event_queue (
                key TEXT PRIMARY KEY, target TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL,
                state TEXT NOT NULL DEFAULT 'ready', available_at INTEGER NOT NULL DEFAULT 0,
                lease TEXT, lease_until INTEGER, attempts INTEGER NOT NULL DEFAULT 0,
                dispatched_at INTEGER, session_id TEXT, outcome TEXT, error TEXT
            )",
        )
        .execute(&mut old)
        .await
        .unwrap();
        let mut todo = Todo::new("Legacy backgrounds");
        todo.status = TodoStatus::NeedsMe;
        todo.needs_me_reason = Some("Manual review".into());
        let payload = json!({"todoId": todo.id}).to_string();
        let sent_at = Utc::now().timestamp_millis();
        sqlx::query(
            "INSERT INTO event_queue(key,target,kind,payload,state,error,dispatched_at,session_id)
             VALUES('weekly:old',?,'start',?,'failed','Manual review',NULL,NULL),
                   ('weekly:unknown',?,'start',?,'failed','Provider timed out',?,'old-session')",
        )
        .bind(target(&todo.id))
        .bind(&payload)
        .bind(target(&todo.id))
        .bind(&payload)
        .bind(sent_at)
        .execute(&mut old)
        .await
        .unwrap();
        old.close().await.unwrap();

        let store = Store::open(&path).await.unwrap();
        store.save_todo(&todo).await.unwrap();
        let history = inspect(&store, &todo.id).await.unwrap();
        assert!(!history.paused);
        assert_eq!(history.runs.len(), 2);
        let unknown = &history.runs[0];
        assert!(matches!(unknown.status, BackgroundRunStatus::Unconfirmed));
        assert_eq!(unknown.dispatched_at.unwrap().timestamp_millis(), sent_at);
        assert_eq!(unknown.session_id.as_deref(), Some("old-session"));
        assert!(retry(&store, &todo.id, &unknown.key).await.is_err());
        assert!(history.runs[1].queued_at.is_none());

        let (first, second) = tokio::join!(
            retry(&store, &todo.id, "weekly:old"),
            retry(&store, &todo.id, "weekly:old"),
        );
        assert_ne!(first.is_ok(), second.is_ok());
        assert_eq!(inspect(&store, &todo.id).await.unwrap().runs.len(), 3);
        let saved = store.get_todo(&todo.id).await.unwrap().unwrap();
        assert_eq!(saved.status, TodoStatus::NeedsMe);
        assert_eq!(saved.needs_me_reason, todo.needs_me_reason);

        store.pool().close().await;
        std::fs::remove_dir_all(root).unwrap();
    }
}
