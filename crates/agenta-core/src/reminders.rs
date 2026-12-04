use crate::Store;
use agenta_protocol::{InboxItem, InboxStatus, SourceKind, SourceRef};
use anyhow::Result;
use chrono::{DateTime, Datelike, SecondsFormat, Utc};

// Store serializes UTC with variable fractional precision. Dropping Z orders
// an exact second before its fractions. Prefix the year shifted into seven
// positive digits so signed years also sort in time order in one index range.
pub(crate) const TODO_DUE_INDEX: &str = "
    CREATE INDEX IF NOT EXISTS idx_todo_due ON entities (
        printf('%07d%s', 1000000 + CAST(data ->> 'dueAt' AS INTEGER), rtrim(data ->> 'dueAt', 'Z')),
        id, data ->> 'dueAt'
    ) WHERE kind = 'todo' AND data ->> 'dueAt' IS NOT NULL
        AND data ->> 'status' NOT IN ('done', 'archived')";

// printf renders a missing deadline as '0000000', before every Chrono year.
// This wakes legacy snoozes on the first tick and leaves archived rows alone.
pub(crate) const INBOX_SNOOZE_INDEX: &str = "
    CREATE INDEX IF NOT EXISTS idx_inbox_snooze ON entities (
        printf('%07d%s', 1000000 + CAST(data ->> 'snoozeUntil' AS INTEGER), rtrim(data ->> 'snoozeUntil', 'Z'))
    ) WHERE kind = 'inbox' AND data ->> 'status' = 'snoozed'
        AND coalesce(data ->> 'archived', 0) = 0";

const WAKE_SNOOZES: &str = "
    UPDATE entities INDEXED BY idx_inbox_snooze
    SET data = json_set(data, '$.status', 'unread', '$.snoozeUntil', NULL), updated_at = ?2
    WHERE kind = 'inbox' AND data ->> 'status' = 'snoozed' AND coalesce(data ->> 'archived', 0) = 0
        AND printf('%07d%s', 1000000 + CAST(data ->> 'snoozeUntil' AS INTEGER), rtrim(data ->> 'snoozeUntil', 'Z')) <= ?1
    RETURNING data";

const DUE_TODOS: &str = "
    WITH deadlines AS (
        SELECT id, data, data ->> 'dueAt' AS deadline,
               'todo-due/' || id || '/' || (data ->> 'dueAt') AS reminder_id
        FROM entities INDEXED BY idx_todo_due
        WHERE kind = 'todo' AND data ->> 'dueAt' IS NOT NULL
            AND data ->> 'status' NOT IN ('done', 'archived')
            AND printf('%07d%s', 1000000 + CAST(data ->> 'dueAt' AS INTEGER), rtrim(data ->> 'dueAt', 'Z')) <= ?1
    )
    SELECT reminder_id, id, data ->> 'title', deadline, json_extract(data, '$.workspaceIds[0]')
    FROM deadlines
    WHERE NOT EXISTS (
        SELECT 1 FROM entities AS previous
        WHERE previous.kind = 'inbox' AND previous.id = deadlines.reminder_id
    )";

/// Returns only inbox changes committed by this tick. An existing inbox id
/// records delivery for the exact (Todo, deadline) pair across edits and restarts.
pub async fn tick(store: &Store, now: DateTime<Utc>) -> Result<Vec<InboxItem>> {
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    let utc = now.to_rfc3339_opts(SecondsFormat::AutoSi, true);
    let cutoff = format!("{:07}{}", 1_000_000 + now.year(), utc.trim_end_matches('Z'));
    let woken: Vec<String> = sqlx::query_scalar(WAKE_SNOOZES)
        .bind(&cutoff)
        .bind(now.to_rfc3339())
        .fetch_all(&mut *tx)
        .await?;
    let mut changed = woken
        .iter()
        .map(|data| serde_json::from_str(data))
        .collect::<serde_json::Result<Vec<InboxItem>>>()?;

    let due: Vec<(String, String, String, String, Option<String>)> = sqlx::query_as(DUE_TODOS)
        .bind(&cutoff)
        .fetch_all(&mut *tx)
        .await?;
    for (id, todo_id, title, deadline, workspace_id) in due {
        let item = InboxItem {
            source: SourceRef {
                kind: SourceKind::Schedule,
                label: SourceKind::Schedule.label().into(),
                url: None,
                external_id: Some(id.clone()),
                detail: None,
            },
            id,
            title: format!("Todo 到期 · {title}"),
            body: format!("截止时间为 {deadline}。"),
            sender: None,
            received_at: now,
            status: InboxStatus::Unread,
            snooze_until: None,
            archived: false,
            suggestion: None,
            todo_id: Some(todo_id),
            workspace_id,
        };
        Store::save_inbox_on(&mut tx, &item).await?;
        changed.push(item);
    }
    tx.commit().await?;
    Ok(changed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{apply_inbox_action, new_id, update_todo};
    use agenta_protocol::{
        InboxActionParams, SessionEvent, SessionEventKind, Todo, TodoStatus, UpdateTodoParams,
    };
    use chrono::Duration;
    use serde_json::json;
    use std::path::PathBuf;

    async fn database() -> Result<(PathBuf, Store)> {
        let dir = std::env::temp_dir().join(format!("agenta-reminders-{}", new_id()));
        let store = Store::open(&dir.join("agenta.db")).await?;
        Ok((dir, store))
    }

    async fn cleanup(dir: PathBuf, store: Store) -> Result<()> {
        store.pool().close().await;
        tokio::fs::remove_dir_all(dir).await?;
        Ok(())
    }

    fn inbox(id: &str) -> InboxItem {
        InboxItem {
            id: id.into(),
            source: SourceRef {
                kind: SourceKind::Lark,
                label: "飞书".into(),
                url: None,
                external_id: Some(id.into()),
                detail: None,
            },
            title: "待处理消息".into(),
            body: "原消息".into(),
            sender: Some("sender".into()),
            received_at: Utc::now() - Duration::days(2),
            status: InboxStatus::Unread,
            snooze_until: None,
            archived: false,
            suggestion: None,
            todo_id: None,
            workspace_id: None,
        }
    }

    fn action(id: &str, action: &str) -> InboxActionParams {
        serde_json::from_value(json!({ "id": id, "action": action })).unwrap()
    }

    fn snooze(id: &str, until: DateTime<Utc>) -> InboxActionParams {
        InboxActionParams {
            snooze_until: Some(until),
            ..action(id, "snooze")
        }
    }

    #[tokio::test]
    async fn due_reminder_is_exactly_once_across_ticks_edits_and_restart() -> Result<()> {
        let (dir, store) = database().await?;
        let due = DateTime::from_timestamp(1_800_000_000, 1).unwrap();
        let mut todo = Todo::new("确认审批");
        todo.due_at = Some(due);
        todo.status = TodoStatus::NeedsMe;
        todo.needs_me_reason = Some("等待已有审批".into());
        todo.workspace_ids.push("project".into());
        store.save_todo(&todo).await?;
        let mut todo = store.get_todo(&todo.id).await?.unwrap();
        let mut event = SessionEvent::new("session", 0, SessionEventKind::ApprovalRequested);
        store.append_event(&mut event).await?;

        assert!(tick(&store, due - Duration::nanoseconds(1))
            .await?
            .is_empty());
        let (first, second) = tokio::join!(tick(&store, due), tick(&store, due));
        let mut delivered = first?;
        delivered.extend(second?);
        assert_eq!(delivered.len(), 1);
        let item = &delivered[0];
        assert_eq!(item.source.kind, SourceKind::Schedule);
        assert_eq!(item.todo_id.as_ref(), Some(&todo.id));
        assert_eq!(item.workspace_id.as_deref(), Some("project"));
        assert!(item.title.contains(&todo.title));
        assert_eq!(item.received_at, due);
        assert_eq!(item.status, InboxStatus::Unread);
        assert_eq!(
            serde_json::to_value(store.get_todo(&todo.id).await?.unwrap()).unwrap(),
            serde_json::to_value(&todo).unwrap()
        );

        // A user's archive and changes to the Todo survive another process
        // delivering overdue work after the machine wakes.
        apply_inbox_action(&store, action(&item.id, "archive")).await?;
        store.pool().close().await;
        let store = Store::open(&dir.join("agenta.db")).await?;
        todo.title = "新标题".into();
        store.save_todo(&todo).await?;
        assert!(tick(&store, due).await?.is_empty());
        assert!(store.get_inbox(&item.id).await?.unwrap().archived);
        let later = due + Duration::nanoseconds(1);
        todo.due_at = Some(later);
        store.save_todo(&todo).await?;
        assert!(tick(&store, due).await?.is_empty());
        let new = tick(&store, later).await?;
        assert_eq!(new.len(), 1);
        assert_ne!(new[0].id, item.id);
        assert!(new[0].title.contains("新标题"));
        apply_inbox_action(&store, snooze(&new[0].id, later)).await?;
        let converted = apply_inbox_action(&store, action(&new[0].id, "todo")).await?;
        assert_eq!(converted.todo_id.as_ref(), Some(&todo.id));
        assert_eq!(converted.snooze_until, None);
        assert_eq!(store.count("todo").await?, 1);
        todo.due_at = Some(due);
        store.save_todo(&todo).await?;
        assert!(tick(&store, later).await?.is_empty());
        assert_eq!(store.event_count("session").await?, 1);
        cleanup(dir, store).await
    }

    #[tokio::test]
    async fn changed_cleared_closed_and_deleted_deadlines_do_not_fire() -> Result<()> {
        let (dir, store) = database().await?;
        let due = Utc::now();
        let later = due + Duration::days(1);
        let mut moved = Todo::new("改期");
        moved.due_at = Some(due);
        store.save_todo(&moved).await?;
        update_todo(
            &store,
            UpdateTodoParams {
                id: moved.id.clone(),
                due_at: Some(later),
                ..Default::default()
            },
        )
        .await?;
        for operation in ["clear", "done", "archive", "delete"] {
            let mut todo = Todo::new(operation);
            todo.due_at = Some(due);
            store.save_todo(&todo).await?;
            if operation == "delete" {
                store.delete_todo(&todo.id).await?;
                continue;
            }
            update_todo(
                &store,
                UpdateTodoParams {
                    id: todo.id,
                    clear_due_at: Some(operation == "clear"),
                    status: match operation {
                        "done" => Some(TodoStatus::Done),
                        "archive" => Some(TodoStatus::Archived),
                        _ => None,
                    },
                    ..Default::default()
                },
            )
            .await?;
        }
        assert!(tick(&store, due).await?.is_empty());
        let delivered = tick(&store, later).await?;
        assert_eq!(delivered.len(), 1);
        assert_eq!(delivered[0].todo_id.as_ref(), Some(&moved.id));
        cleanup(dir, store).await
    }

    #[tokio::test]
    async fn legacy_snoozes_wake_once_and_omitted_deadlines_default_to_one_hour() -> Result<()> {
        let (dir, store) = database().await?;
        // Reopen with legacy rows already present when the new index is built.
        sqlx::query("DROP INDEX idx_inbox_snooze")
            .execute(store.pool())
            .await?;
        let item = inbox("legacy");
        let mut legacy = serde_json::to_value(&item).unwrap();
        legacy["status"] = json!("snoozed");
        legacy.as_object_mut().unwrap().remove("snoozeUntil");
        legacy.as_object_mut().unwrap().remove("archived");
        Store::put_on(store.pool(), "inbox", &item.id, &legacy).await?;
        legacy["id"] = json!("archived");
        legacy["archived"] = json!(true);
        Store::put_on(store.pool(), "inbox", "archived", &legacy).await?;
        store.pool().close().await;
        let store = Store::open(&dir.join("agenta.db")).await?;

        store.save_inbox(&inbox("old-client")).await?;
        let before = Utc::now();
        let params = action("old-client", "snooze");
        let snoozed = apply_inbox_action(&store, params.clone()).await?;
        let until = snoozed.snooze_until.unwrap();
        assert!((before + Duration::hours(1)..=Utc::now() + Duration::hours(1)).contains(&until));
        assert_eq!(
            apply_inbox_action(&store, params).await?.snooze_until,
            Some(until)
        );

        let changed = tick(&store, before).await?;
        assert_eq!(changed.len(), 1);
        assert_eq!(
            serde_json::to_value(&changed[0]).unwrap(),
            serde_json::to_value(&item).unwrap()
        );
        let restored = apply_inbox_action(&store, action("archived", "restore")).await?;
        assert_eq!(restored.status, InboxStatus::Read);
        assert!(tick(&store, until - Duration::nanoseconds(1))
            .await?
            .is_empty());
        let changed = tick(&store, until).await?;
        assert_eq!(changed.len(), 1);
        assert_eq!(changed[0].id, "old-client");
        assert_eq!(changed[0].status, InboxStatus::Unread);
        assert_eq!(changed[0].snooze_until, None);
        assert!(tick(&store, until).await?.is_empty());
        cleanup(dir, store).await
    }

    #[tokio::test]
    async fn manual_actions_cancel_wakeups_and_concurrent_edits_are_serial() -> Result<()> {
        let (dir, store) = database().await?;
        let due = Utc::now() + Duration::hours(1);
        let later = due + Duration::minutes(30);
        for (op, expected) in [
            ("unsnooze", InboxStatus::Unread),
            ("read", InboxStatus::Read),
            ("unread", InboxStatus::Unread),
            ("reply", InboxStatus::Replied),
            ("archive", InboxStatus::Read),
        ] {
            store.save_inbox(&inbox(op)).await?;
            apply_inbox_action(&store, snooze(op, due)).await?;
            let item = apply_inbox_action(&store, action(op, op)).await?;
            assert_eq!(item.status, expected);
            assert_eq!(item.snooze_until, None);
            if op == "reply" || op == "archive" {
                let retry = apply_inbox_action(&store, snooze(op, due)).await?;
                assert_eq!(retry.status, expected);
                assert_eq!(retry.snooze_until, None);
            }
        }
        assert!(tick(&store, due).await?.is_empty());

        for id in ["convert", "defer"] {
            store.save_inbox(&inbox(id)).await?;
            apply_inbox_action(&store, snooze(id, due)).await?;
        }
        let (woken, first, retry, deferred) = tokio::join!(
            tick(&store, due),
            apply_inbox_action(&store, action("convert", "todo")),
            apply_inbox_action(&store, action("convert", "todo")),
            apply_inbox_action(&store, snooze("defer", later)),
        );
        woken?;
        assert_eq!(first?.todo_id, retry?.todo_id);
        assert_eq!(deferred?.snooze_until, Some(later));
        assert_eq!(store.count("todo").await?, 1);
        let converted = store.get_inbox("convert").await?.unwrap();
        assert_eq!(converted.status, InboxStatus::Converted);
        assert_eq!(converted.snooze_until, None);
        assert!(tick(&store, due).await?.is_empty());
        let changed = tick(&store, later).await?;
        assert_eq!(changed.len(), 1);
        assert_eq!(changed[0].id, "defer");
        cleanup(dir, store).await
    }

    #[tokio::test]
    async fn failed_tick_rolls_back_both_wakeup_and_delivery_for_retry() -> Result<()> {
        let (dir, store) = database().await?;
        let due = Utc::now();
        store.save_inbox(&inbox("wake")).await?;
        apply_inbox_action(&store, snooze("wake", due)).await?;
        for title in ["第一条", "第二条"] {
            let mut todo = Todo::new(title);
            todo.due_at = Some(due);
            store.save_todo(&todo).await?;
        }
        sqlx::query(
            "CREATE TRIGGER fail_reminder BEFORE INSERT ON entities WHEN NEW.kind = 'inbox'
                 AND EXISTS (SELECT 1 FROM entities WHERE kind = 'inbox' AND data ->> '$.source.kind' = 'schedule')
             BEGIN SELECT RAISE(ABORT, 'injected write failure'); END",
        )
        .execute(store.pool())
        .await?;
        assert!(tick(&store, due).await.is_err());
        assert_eq!(
            store.get_inbox("wake").await?.unwrap().status,
            InboxStatus::Snoozed
        );
        assert_eq!(store.count("inbox").await?, 1);
        sqlx::query("DROP TRIGGER fail_reminder")
            .execute(store.pool())
            .await?;
        assert_eq!(tick(&store, due).await?.len(), 3);
        assert!(tick(&store, due).await?.is_empty());
        cleanup(dir, store).await
    }

    #[tokio::test]
    async fn idle_tick_range_searches_the_deadline_indexes() -> Result<()> {
        use sqlx::Row;

        let (dir, store) = database().await?;
        for (sql, index) in [
            (DUE_TODOS, "idx_todo_due"),
            (WAKE_SNOOZES, "idx_inbox_snooze"),
        ] {
            let explain = format!("EXPLAIN QUERY PLAN {sql}");
            let mut plan = sqlx::query(&explain).bind("");
            if sql == WAKE_SNOOZES {
                plan = plan.bind("");
            }
            let rows = plan.fetch_all(store.pool()).await?;
            assert!(
                rows.iter().any(|row| {
                    let detail: &str = row.get("detail");
                    detail.starts_with("SEARCH ") && detail.contains(index)
                }),
                "expected a range search on {index}"
            );
        }

        let mut future = Todo::new("将来");
        future.due_at = Some(DateTime::<Utc>::MAX_UTC);
        store.save_todo(&future).await?;
        let mut old = Todo::new("过去");
        old.due_at = Some(DateTime::<Utc>::MIN_UTC);
        store.save_todo(&old).await?;
        let delivered = tick(&store, Utc::now()).await?;
        assert_eq!(delivered.len(), 1);
        assert_eq!(delivered[0].todo_id.as_ref(), Some(&old.id));
        assert!(tick(&store, Utc::now()).await?.is_empty());
        cleanup(dir, store).await
    }
}
