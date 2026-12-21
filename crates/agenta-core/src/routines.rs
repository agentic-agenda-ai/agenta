use crate::{automation, new_id, Store};
use agenta_protocol::{
    Agent, AppSettings, Cadence, CreateTodoParams, Group, InboxItem, InboxStatus, Project,
    Routine, SaveRoutineParams, Session, SessionEvent, SessionStatus, SourceKind, SourceRef,
    Todo, TodoStatus, Workspace,
};
use anyhow::{ensure, Context, Result};
use chrono::{DateTime, Days, TimeZone, Utc};
use chrono_tz::Tz;
use serde_json::json;
use sqlx::SqliteConnection;

/// Calculate directly from the original wall clock. Repeated local times fire
/// once. If the clock skips the scheduled time, skip that occurrence.
fn next_after(routine: &Routine, now: DateTime<Utc>) -> Result<Option<DateTime<Utc>>> {
    if routine.first_run_at > now {
        return Ok(Some(routine.first_run_at));
    }
    let step = match routine.cadence {
        Cadence::Once => return Ok(None),
        Cadence::Daily => 1,
        Cadence::Weekly => 7,
    };
    let tz: Tz = routine.timezone.parse().context("未知时区")?;
    let first = routine.first_run_at.with_timezone(&tz);
    let today = now.with_timezone(&tz).date_naive();
    let elapsed = (today - first.date_naive()).num_days().max(0) as u64;
    let mut days = elapsed / step * step;
    loop {
        let date = first
            .date_naive()
            .checked_add_days(Days::new(days))
            .context("日期超出范围")?;
        if let Some(at) = tz
            .from_local_datetime(&date.and_time(first.time()))
            .earliest()
        {
            if at > now {
                return Ok(Some(at.to_utc()));
            }
        }
        days += step;
    }
}

async fn get(conn: &mut SqliteConnection, id: &str) -> Result<Option<Routine>> {
    let data: Option<String> = sqlx::query_scalar("SELECT data FROM routines WHERE id=?")
        .bind(id)
        .fetch_optional(conn)
        .await?;
    Ok(data.as_deref().map(serde_json::from_str).transpose()?)
}

async fn put(conn: &mut SqliteConnection, routine: &Routine) -> Result<()> {
    sqlx::query(
        "INSERT INTO routines(id,next_at,data) VALUES(?,?,?)
        ON CONFLICT(id) DO UPDATE SET next_at=excluded.next_at, data=excluded.data",
    )
    .bind(&routine.id)
    .bind(routine.next_run_at.map(|d| d.timestamp_millis()))
    .bind(serde_json::to_string(routine)?)
    .execute(conn)
    .await?;
    Ok(())
}

pub async fn list(store: &Store) -> Result<Vec<Routine>> {
    let rows: Vec<String> =
        sqlx::query_scalar("SELECT data FROM routines ORDER BY next_at IS NULL,next_at,id")
            .fetch_all(store.pool())
            .await?;
    rows.iter().map(|s| Ok(serde_json::from_str(s)?)).collect()
}

pub async fn find(store: &Store, id: &str) -> Result<Option<Routine>> {
    get(&mut *store.pool().acquire().await?, id).await
}

async fn cancel_pending(conn: &mut SqliteConnection, routine_id: &str) -> Result<()> {
    sqlx::query("UPDATE event_queue SET state='cancelled',lease=NULL,lease_until=NULL,finished_at=?
        WHERE kind='start' AND state IN ('ready','leased') AND json_extract(payload,'$.routineId')=?")
        .bind(Utc::now().timestamp_millis())
        .bind(routine_id).execute(conn).await?;
    Ok(())
}

async fn validate_target(conn: &mut SqliteConnection, routine: &Routine) -> Result<()> {
    if let Some(id) = &routine.todo_id {
        ensure!(
            routine.cadence == Cadence::Once
                && routine.group_id.is_none()
                && routine.agent_id.is_none()
                && routine.project_id.is_none()
                && routine.workspace_id.is_none(),
            "已有 Todo 的定时跟进只支持一次，执行时继承 Todo 的分配"
        );
        let todo: Todo = Store::get_on(&mut *conn, "todo", id)
            .await?
            .context("目标 Todo 已删除")?;
        ensure!(
            todo.status.is_open() || routine.continues_completed_todo(&todo),
            "目标 Todo 已完成或归档"
        );
        return Ok(());
    }
    ensure!(
        !(routine.group_id.is_some() && routine.agent_id.is_some()),
        "例行任务执行者只能选择小组或单个 Agent"
    );
    let project = match &routine.project_id {
        Some(id) => {
            let project: Project = Store::get_on(&mut *conn, "project", id)
                .await?
                .context("定时任务的所属项目已移除")?;
            ensure!(!project.archived, "定时任务的所属项目已归档");
            Some(project)
        }
        None => None,
    };
    let effective_workspace_id = routine
        .workspace_id
        .as_deref()
        .or(project
            .as_ref()
            .and_then(|project| project.workspace_id.as_deref()));
    if let Some(id) = &routine.workspace_id {
        Store::get_on::<Workspace>(&mut *conn, "workspace", id)
            .await?
            .context("定时任务的工作区已移除")?;
    }
    if let Some(id) = &routine.group_id {
        let group = Store::get_on::<Group>(&mut *conn, "group", id)
            .await?
            .filter(|g| !g.archived)
            .context("定时任务的小组已移除")?;
        ensure!(
            effective_workspace_id.is_none_or(|id| group.allows_workspace(id)),
            "小组没有此工作区的执行权限"
        );
    }
    if let Some(id) = &routine.agent_id {
        Store::get_on::<Agent>(&mut *conn, "agent", id)
            .await?
            .filter(|a| !a.archived)
            .context("定时任务的 Agent 已移除")?;
    }
    Ok(())
}

pub async fn save(store: &Store, params: SaveRoutineParams, now: DateTime<Utc>) -> Result<Routine> {
    ensure!(
        !params.title.trim().is_empty() && !params.prompt.trim().is_empty(),
        "请填写标题和执行内容"
    );
    let _: Tz = params.timezone.parse().context("未知时区")?;
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    let old = match &params.id {
        Some(id) => Some(get(&mut tx, id).await?.context("定时任务不存在")?),
        None => None,
    };
    let rescheduled = old.as_ref().is_none_or(|routine| {
        routine.first_run_at != params.first_run_at
            || routine.cadence != params.cadence
            || routine.timezone != params.timezone
    });
    if rescheduled {
        ensure!(params.first_run_at > now, "首次执行时间须晚于现在");
    }
    let mut routine = Routine {
        id: params.id.unwrap_or_else(new_id),
        title: params.title.trim().into(),
        prompt: params.prompt.trim().into(),
        first_run_at: params.first_run_at,
        timezone: params.timezone,
        cadence: params.cadence,
        todo_id: params.todo_id,
        group_id: params.group_id,
        agent_id: params.agent_id,
        project_id: params.project_id,
        workspace_id: params.workspace_id,
        enabled: true,
        next_run_at: Some(params.first_run_at),
        last_run_at: None,
        last_todo_id: None,
        last_error: None,
        origin_session_id: old.as_ref().and_then(|entry| entry.origin_session_id.clone()),
        scheduled_while_completed_at: old.as_ref().and_then(|entry| entry.scheduled_while_completed_at),
    };
    validate_target(&mut tx, &routine).await?;
    if let Some(old) = old {
        ensure!(
            old.origin_session_id.is_none() || routine.todo_id == old.todo_id,
            "Agent 安排的定时跟进不能更换目标 Todo"
        );
        // A completed one-shot can be scheduled again by choosing a new date.
        routine.enabled = old.enabled
            || (rescheduled && old.cadence == Cadence::Once && old.last_run_at.is_some());
        routine.last_run_at = old.last_run_at;
        routine.last_todo_id = old.last_todo_id.clone();
        routine.last_error = old.last_error;
        if rescheduled {
            cancel_pending(&mut tx, &routine.id).await?;
        } else {
            routine.next_run_at = old.next_run_at;
        }
    }
    if !routine.enabled {
        routine.next_run_at = None;
    }
    put(&mut tx, &routine).await?;
    tx.commit().await?;
    Ok(routine)
}

pub async fn set_enabled(
    store: &Store,
    id: &str,
    enabled: bool,
    now: DateTime<Utc>,
) -> Result<Routine> {
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    let mut routine = get(&mut tx, id).await?.context("定时任务不存在")?;
    if enabled && !routine.enabled {
        validate_target(&mut tx, &routine).await?;
        routine.next_run_at =
            Some(next_after(&routine, now)?.context("请先为单次任务选择新的执行时间")?);
        routine.last_error = None;
        sqlx::query("UPDATE routines SET failures=0 WHERE id=?")
            .bind(id)
            .execute(&mut *tx)
            .await?;
    } else if !enabled {
        routine.next_run_at = None;
        cancel_pending(&mut tx, id).await?;
    }
    routine.enabled = enabled;
    put(&mut tx, &routine).await?;
    tx.commit().await?;
    Ok(routine)
}

pub async fn delete(store: &Store, id: &str) -> Result<()> {
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    cancel_pending(&mut tx, id).await?;
    sqlx::query("DELETE FROM routines WHERE id=?")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}

pub async fn clear_group(store: &Store, group_id: &str) -> Result<()> {
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    let rows: Vec<String> = sqlx::query_scalar("SELECT data FROM routines")
        .fetch_all(&mut *tx)
        .await?;
    for row in rows {
        let mut routine: Routine = serde_json::from_str(&row)?;
        if routine.group_id.as_deref() == Some(group_id) {
            routine.group_id = None;
            put(&mut tx, &routine).await?;
        }
    }
    tx.commit().await?;
    Ok(())
}

pub async fn clear_agent(store: &Store, agent_id: &str) -> Result<()> {
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    let rows: Vec<String> = sqlx::query_scalar("SELECT data FROM routines")
        .fetch_all(&mut *tx)
        .await?;
    for row in rows {
        let mut routine: Routine = serde_json::from_str(&row)?;
        if routine.agent_id.as_deref() == Some(agent_id) {
            routine.agent_id = None;
            put(&mut tx, &routine).await?;
        }
    }
    tx.commit().await?;
    Ok(())
}

pub async fn delete_for_todo(store: &Store, todo_id: &str) -> Result<Vec<String>> {
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    let deleted: Vec<String> = sqlx::query_scalar(
        "DELETE FROM routines WHERE json_extract(data,'$.todoId')=? RETURNING id",
    )
    .bind(todo_id)
    .fetch_all(&mut *tx)
    .await?;
    for id in &deleted {
        cancel_pending(&mut tx, id).await?;
    }
    tx.commit().await?;
    Ok(deleted)
}

/// An Agent may only schedule a follow-up for its own Todo, and only one at a
/// time: calling again replaces the pending one instead of stacking timers.
pub async fn save_followup(
    store: &Store,
    session_id: &str,
    todo_id: &str,
    first_run_at: DateTime<Utc>,
    prompt: &str,
    now: DateTime<Utc>,
) -> Result<Routine> {
    let prompt = prompt.trim();
    ensure!(!prompt.is_empty(), "请填写跟进时要继续做的事");
    // Keep self-scheduled wake-ups far enough apart to avoid a tight loop.
    ensure!(
        first_run_at > now + chrono::Duration::seconds(10),
        "跟进时间至少要在 10 秒之后"
    );
    ensure!(
        first_run_at < now + chrono::Duration::days(30),
        "跟进时间不能超过 30 天"
    );
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    let todo = Store::get_todo_on(&mut *tx, todo_id)
        .await?
        .context("目标 Todo 已删除")?;
    let scheduled_while_completed_at = if todo.status == TodoStatus::Done {
        let session = Store::get_on::<Session>(&mut *tx, "session", session_id)
            .await?
            .context("原会话已不可用")?;
        ensure!(
            session.todo_id.as_deref() == Some(todo_id)
                && !matches!(session.status, SessionStatus::Archived | SessionStatus::Completed),
            "原会话已不可用"
        );
        let message = sqlx::query_scalar::<_, String>(
            "SELECT data FROM session_events WHERE session_id = ?
             AND json_extract(data, '$.kind') = 'user_message' ORDER BY seq DESC LIMIT 1",
        )
        .bind(session_id)
        .fetch_optional(&mut *tx)
        .await?
        .map(|data| serde_json::from_str::<SessionEvent>(&data))
        .transpose()?;
        // Acceptance closes the previous round. Only a later user message can
        // give this conversation work to follow up on.
        ensure!(
            message.is_some_and(|event| event.created_at > todo.completed_at.unwrap_or(todo.updated_at)),
            "Todo 已完成，请在原会话发送新消息后再安排跟进"
        );
        Some(now)
    } else {
        None
    };
    // Scheduling replaces the next alarm. Already due deliveries keep their
    // place in the queue until explicitly cancelled by the owner.
    let existing: Vec<_> = pending_followups_on(&mut tx, todo_id, Some(session_id))
        .await?
        .into_iter()
        .filter(|r| r.next_run_at.is_some())
        .collect();
    let mut routine = Routine {
        id: existing
            .first()
            .map(|routine| routine.id.clone())
            .unwrap_or_else(new_id),
        title: format!("跟进：{}", first_line(prompt, 40)),
        prompt: prompt.to_string(),
        first_run_at,
        timezone: "UTC".to_string(),
        cadence: Cadence::Once,
        todo_id: Some(todo_id.to_string()),
        group_id: None,
        agent_id: None,
        project_id: None,
        workspace_id: None,
        enabled: true,
        next_run_at: Some(first_run_at),
        last_run_at: None,
        last_todo_id: None,
        last_error: None,
        origin_session_id: Some(session_id.to_string()),
        scheduled_while_completed_at,
    };
    validate_target(&mut tx, &routine).await?;
    cancel_pending(&mut tx, &routine.id).await?;
    for stale in existing.iter().skip(1) {
        cancel_pending(&mut tx, &stale.id).await?;
        sqlx::query("DELETE FROM routines WHERE id=?")
            .bind(&stale.id)
            .execute(&mut *tx)
            .await?;
    }
    if let Some(old) = existing.first() {
        routine.last_run_at = old.last_run_at;
        routine.last_todo_id = old.last_todo_id.clone();
    }
    put(&mut tx, &routine).await?;
    tx.commit().await?;
    Ok(routine)
}

// A one-shot timer loses next_at as soon as it becomes due. Its undelivered
// message may still be waiting behind a review, an approval or a pause.
async fn pending_followups_on(
    conn: &mut SqliteConnection,
    todo_id: &str,
    session_id: Option<&str>,
) -> Result<Vec<Routine>> {
    let rows: Vec<String> = sqlx::query_scalar(
        "SELECT data FROM routines
         WHERE json_extract(data,'$.todoId')=?1
           AND json_extract(data,'$.originSessionId') IS NOT NULL
           AND (?2 IS NULL OR json_extract(data,'$.originSessionId')=?2)
           AND (next_at IS NOT NULL OR id IN (
               SELECT json_extract(payload,'$.routineId') FROM event_queue
               WHERE target='todo:' || ?1 AND kind='start' AND state IN ('ready','leased')
           ))
         ORDER BY next_at IS NULL, id",
    )
    .bind(todo_id)
    .bind(session_id)
    .fetch_all(&mut *conn)
    .await?;
    rows.iter().map(|s| Ok(serde_json::from_str(s)?)).collect()
}

pub async fn pending_followups(store: &Store, todo_id: &str) -> Result<Vec<Routine>> {
    pending_followups_on(&mut *store.pool().acquire().await?, todo_id, None).await
}

/// Cancel only the follow-ups this session scheduled for this Todo.
pub async fn cancel_followup(
    store: &Store,
    session_id: &str,
    todo_id: &str,
) -> Result<Vec<String>> {
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    let cancelled = cancel_followup_on(&mut tx, session_id, todo_id).await?;
    tx.commit().await?;
    Ok(cancelled)
}

pub(crate) async fn cancel_followup_on(
    conn: &mut sqlx::SqliteConnection,
    session_id: &str,
    todo_id: &str,
) -> Result<Vec<String>> {
    let mut cancelled = Vec::new();
    for routine in pending_followups_on(conn, todo_id, Some(session_id)).await? {
        cancel_pending(conn, &routine.id).await?;
        sqlx::query("DELETE FROM routines WHERE id=?")
            .bind(&routine.id)
            .execute(&mut *conn)
            .await?;
        cancelled.push(routine.id);
    }
    Ok(cancelled)
}

fn first_line(value: &str, limit: usize) -> String {
    let line = value.lines().next().unwrap_or_default().trim();
    match line.char_indices().nth(limit) {
        Some((index, _)) => format!("{}…", line[..index].trim_end()),
        None => line.to_string(),
    }
}

#[derive(Default)]
pub struct Changes {
    pub failed_answer: Option<(agenta_protocol::Session, agenta_protocol::SessionEvent)>,
    pub routines: Vec<Routine>,
    pub todos: Vec<Todo>,
    pub inbox: Vec<InboxItem>,
}

/// Providers may emit both a terminal turn event and a terminal status. Only
/// the first one for the dispatched run counts towards the failure limit.
pub async fn settle_run(
    store: &Store,
    session_id: &str,
    at: DateTime<Utc>,
    status: agenta_protocol::SessionStatus,
    failure_limit: u32,
) -> Result<Option<Routine>> {
    use agenta_protocol::SessionStatus;
    let outcome = match status {
        SessionStatus::Failed => "failed",
        SessionStatus::WaitingInput | SessionStatus::Completed => "completed",
        SessionStatus::Interrupted | SessionStatus::Archived => "interrupted",
        _ => return Ok(None),
    };
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    let run: Option<(Option<String>, Option<String>)> = sqlx::query_as(
        "UPDATE event_queue SET outcome=?
        WHERE key=(SELECT key FROM event_queue WHERE session_id=? AND outcome='running'
          AND dispatched_at<=? ORDER BY dispatched_at DESC,rowid DESC LIMIT 1)
        RETURNING json_extract(payload,'$.routineId'),json_extract(payload,'$.todoId')",
    )
    .bind(outcome)
    .bind(session_id)
    .bind(at.timestamp_millis())
    .fetch_optional(&mut *tx)
    .await?;
    let mut changed = None;
    if let Some((Some(id), todo_id)) = run {
        if let Some(mut routine) = get(&mut tx, &id).await? {
            let failures: u32 = sqlx::query_scalar(
                "UPDATE routines SET failures=
                CASE WHEN ?='failed' THEN failures+1 ELSE 0 END WHERE id=? RETURNING failures",
            )
            .bind(outcome)
            .bind(&id)
            .fetch_one(&mut *tx)
            .await?;
            if failures >= failure_limit {
                routine.enabled = false;
                routine.next_run_at = None;
                routine.last_error =
                    Some(format!("连续 {failures} 次后台运行失败，定时任务已暂停"));
                cancel_pending(&mut tx, &id).await?;
            } else if routine.last_todo_id == todo_id {
                routine.last_error = match outcome {
                    "failed" => Some("后台运行失败，请查看关联 Todo 的会话".into()),
                    "interrupted" => Some("后台运行已中断".into()),
                    _ => None,
                };
            }
            put(&mut tx, &routine).await?;
            changed = Some(routine);
        }
    }
    tx.commit().await?;
    Ok(changed)
}

async fn enqueue_occurrence(
    conn: &mut SqliteConnection,
    routine: &mut Routine,
    due: DateTime<Utc>,
    now: DateTime<Utc>,
    settings: &AppSettings,
) -> Result<Option<Todo>> {
    let key = format!("routine:{}:{}", routine.id, due.timestamp_millis());
    let pending: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM event_queue WHERE key=?)
         OR EXISTS(SELECT 1 FROM event_queue WHERE kind='start'
             AND state IN ('ready','leased','dispatching') AND json_extract(payload,'$.routineId')=?)",
    )
    .bind(&key)
    .bind(&routine.id)
    .fetch_one(&mut *conn)
    .await?;
    if pending {
        return Ok(None);
    }

    let (todo_id, created) = match &routine.todo_id {
        Some(id) => (id.clone(), None),
        None => {
            let project = match &routine.project_id {
                Some(id) => Some(crate::projects::require_active_on(&mut *conn, id).await?),
                None => None,
            };
            let effective_workspace_id = routine.workspace_id.clone().or_else(|| {
                project
                    .as_ref()
                    .and_then(|project| project.workspace_id.clone())
            });
            let workspace_group = match &effective_workspace_id {
                Some(id) => Store::get_on::<Workspace>(&mut *conn, "workspace", id)
                    .await?
                    .and_then(|workspace| workspace.default_group_id),
                None => None,
            };
            let (default_group_id, default_agent_id) = if project
                .as_ref()
                .is_some_and(|project| project.default_agent_id.is_some())
            {
                (
                    None,
                    project
                        .as_ref()
                        .and_then(|project| project.default_agent_id.as_deref()),
                )
            } else {
                (
                    project
                        .as_ref()
                        .and_then(|project| project.default_group_id.as_deref())
                        .or(workspace_group.as_deref())
                        .or(settings.default_group_id.as_deref()),
                    settings.default_agent_id.as_deref(),
                )
            };
            let mut todo = crate::service::build_todo(
                CreateTodoParams {
                    project_id: routine.project_id.clone(),
                    title: routine.title.clone(),
                    description: Some(routine.prompt.clone()),
                    group_id: routine.group_id.clone(),
                    assignee_agent_id: routine.agent_id.clone(),
                    workspace_ids: Some(effective_workspace_id.into_iter().collect()),
                    source: Some(SourceRef {
                        kind: SourceKind::Schedule,
                        label: routine.title.clone(),
                        url: None,
                        external_id: Some(key.clone()),
                        detail: Some(due.to_rfc3339()),
                    }),
                    ..Default::default()
                },
                default_group_id,
                default_agent_id,
            )?;
            crate::projects::assign_legacy_on(conn, &mut todo).await?;
            Store::save_todo_on(conn, &todo).await?;
            (todo.id.clone(), Some(todo))
        }
    };
    let payload = json!({
        "routineId": routine.id,
        "todoId": todo_id,
        "followup": routine.todo_id.is_some(),
        "prompt": routine.prompt,
        "sessionId": routine.origin_session_id,
    });
    automation::enqueue_on(conn, &key, &format!("todo:{todo_id}"), "start", &payload).await?;
    routine.last_todo_id = Some(todo_id);
    routine.last_run_at = Some(now);
    routine.last_error = None;
    Ok(created)
}

/// One occurrence, its Todo and its launch intent share a commit. A sleeping
/// machine catches up once per routine, regardless of the number of missed days.
pub async fn tick(store: &Store, now: DateTime<Utc>) -> Result<Changes> {
    let ids: Vec<String> =
        sqlx::query_scalar("SELECT id FROM routines WHERE next_at<=? ORDER BY next_at LIMIT 32")
            .bind(now.timestamp_millis())
            .fetch_all(store.pool())
            .await?;
    let mut changes = Changes::default();
    if ids.is_empty() {
        return Ok(changes);
    }
    let settings = store.settings("").await?;
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    for id in ids {
        let Some(mut routine) = get(&mut tx, &id).await? else {
            continue;
        };
        let Some(due) = routine.next_run_at.filter(|d| *d <= now) else {
            continue;
        };
        if let Err(error) = validate_target(&mut tx, &routine).await {
            // Database failures must roll back the tick, rather than silently pausing work.
            if error.is::<sqlx::Error>() || error.is::<serde_json::Error>() {
                return Err(error);
            }
            routine.last_error = Some(error.to_string());
            routine.next_run_at = None;
        } else {
            routine.next_run_at = next_after(&routine, now)?;
            if let Some(todo) =
                enqueue_occurrence(&mut tx, &mut routine, due, now, &settings).await?
            {
                changes.todos.push(todo);
            }
        }
        routine.enabled = routine.next_run_at.is_some();
        put(&mut tx, &routine).await?;
        changes.routines.push(routine);
    }
    tx.commit().await?;
    Ok(changes)
}

/// Make a dead letter visible in the same transaction that stops retrying it.
pub async fn finish(
    store: &Store,
    event: &automation::Event,
    problem: Option<&str>,
    pause: bool,
) -> Result<Changes> {
    let mut changes = Changes::default();
    let Some(reason) = problem else {
        let mut conn = store.pool().acquire().await?;
        automation::finish_on(&mut conn, event, None).await?;
        return Ok(changes);
    };
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    if !automation::finish_on(&mut tx, event, Some(reason)).await? {
        return Ok(changes);
    }
    changes.failed_answer = crate::answers::failed_on(&mut tx, event, reason).await?;
    if changes.failed_answer.is_some() {
        sqlx::query("UPDATE event_queue SET payload=json_set(payload,'$.answerError',?) WHERE key=?")
            .bind(reason).bind(&event.key).execute(&mut *tx).await?;
    }
    if let Some(id) = event.payload.get("routineId").and_then(|v| v.as_str()) {
        if let Some(mut routine) = get(&mut tx, id).await? {
            routine.last_error = Some(reason.to_owned());
            if pause {
                routine.enabled = false;
                routine.next_run_at = None;
                cancel_pending(&mut tx, id).await?;
            }
            put(&mut tx, &routine).await?;
            changes.routines.push(routine);
        }
    }
    if let Some(id) = event.target.strip_prefix("todo:") {
        // JSON patch preserves the stored explicit-assignee bit and any existing approval reason.
        let previous_status: Option<String> = sqlx::query_scalar(
            "SELECT json_extract(data,'$.status') FROM entities WHERE kind='todo' AND id=?",
        )
        .bind(id)
        .fetch_optional(&mut *tx)
        .await?;
        let timestamp = Utc::now().to_rfc3339();
        let data: Option<String> = sqlx::query_scalar(
            "UPDATE entities SET data=json_set(data,'$.status','needs_me',
             '$.needsMeReason',?,'$.updatedAt',?), updated_at=?
             WHERE kind='todo' AND id=?
             AND json_extract(data,'$.status') NOT IN ('done','archived','needs_me','blocked')
             RETURNING data",
        )
        .bind(reason)
        .bind(&timestamp)
        .bind(&timestamp)
        .bind(id)
        .fetch_optional(&mut *tx)
        .await?;
        if let Some(data) = data {
            // Tie this NeedsMe state to the dispatch that set it. A later
            // Todo edit invalidates the receipt even if the reason is reused.
            sqlx::query(
                "UPDATE event_queue SET payload=json_set(payload,'$.needsMeAt',?,'$.previousTodoStatus',?)
                 WHERE key=?",
            )
            .bind(&timestamp)
            .bind(previous_status)
            .bind(&event.key)
            .execute(&mut *tx)
            .await?;
            changes.todos.push(serde_json::from_str(&data)?);
        }
    } else {
        let item = InboxItem {
            id: new_id(),
            source: SourceRef {
                kind: SourceKind::Agent,
                label: "后台事件".into(),
                external_id: Some(event.key.clone()),
                url: None,
                detail: None,
            },
            title: "来源事件处理失败".into(),
            body: reason.into(),
            sender: None,
            received_at: Utc::now(),
            status: InboxStatus::Unread,
            archived: false,
            suggestion: None,
            todo_id: None,
            workspace_id: None,
            snooze_until: None,
        };
        Store::save_inbox_on(&mut tx, &item).await?;
        changes.inbox.push(item);
    }
    tx.commit().await?;
    Ok(changes)
}

pub async fn dispatch_set_needs_me(store: &Store, todo: &Todo, session_id: &str) -> Result<bool> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM event_queue WHERE session_id=? AND target=?
         AND state='failed' AND error=? AND json_extract(payload,'$.needsMeAt')=?)",
    )
    .bind(session_id)
    .bind(format!("todo:{}", todo.id))
    .bind(&todo.needs_me_reason)
    .bind(todo.updated_at.to_rfc3339())
    .fetch_one(store.pool())
    .await?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Duration;

    fn at(value: &str) -> DateTime<Utc> {
        value.parse().unwrap()
    }

    fn schedule(first: &str, cadence: Cadence) -> SaveRoutineParams {
        SaveRoutineParams {
            id: None,
            title: "周报".into(),
            prompt: "总结本周进展".into(),
            first_run_at: at(first),
            timezone: "America/New_York".into(),
            cadence,
            todo_id: None,
            group_id: None,
            agent_id: None,
            project_id: None,
            workspace_id: None,
        }
    }

    #[test]
    fn legacy_routines_and_params_load_without_the_new_optional_fields() {
        let routine: Routine = serde_json::from_value(serde_json::json!({
            "id": "legacy",
            "title": "周报",
            "prompt": "总结本周进展",
            "firstRunAt": "2025-03-08T17:00:00Z",
            "timezone": "UTC",
            "cadence": "weekly",
            "todoId": null,
            "groupId": null,
            "workspaceId": null,
            "enabled": true,
            "nextRunAt": null,
            "lastRunAt": null,
            "lastTodoId": null,
            "lastError": null
        }))
        .unwrap();
        assert!(routine.agent_id.is_none());
        assert!(routine.project_id.is_none());
        let serialized = serde_json::to_value(&routine).unwrap();
        assert!(serialized.get("agentId").is_none());
        assert!(serialized.get("projectId").is_none());

        let params: SaveRoutineParams = serde_json::from_value(serde_json::json!({
            "title": "周报",
            "prompt": "总结本周进展",
            "firstRunAt": "2025-03-08T17:00:00Z",
            "timezone": "UTC",
            "cadence": "weekly",
            "todoId": null,
            "groupId": null,
            "workspaceId": null
        }))
        .unwrap();
        assert!(params.agent_id.is_none());
        assert!(params.project_id.is_none());
    }

    fn agent(name: &str) -> Agent {
        crate::service::default_agent(
            agenta_protocol::RuntimeKind::Fake,
            "fake-smart",
            agenta_protocol::Effort::Medium,
            name,
        )
    }

    fn group(lead: &str, allowed: Vec<String>) -> Group {
        let mut group = crate::service::default_group(lead);
        group.allowed_workspace_ids = allowed;
        group
    }

    fn workspace(id: &str, default_group: Option<&str>) -> Workspace {
        Workspace {
            id: id.into(),
            name: format!("dir-{id}"),
            path: format!("/tmp/agenta-routine-{id}"),
            kind: agenta_protocol::WorkspaceKind::Directory,
            git_remote: None,
            default_branch: None,
            default_group_id: default_group.map(str::to_owned),
            created_at: Utc::now(),
        }
    }

    fn project(
        id: &str,
        workspace_id: Option<&str>,
        default_group: Option<&str>,
        default_agent: Option<&str>,
        archived: bool,
    ) -> Project {
        Project {
            id: id.into(),
            name: format!("project-{id}"),
            workspace_id: workspace_id.map(str::to_owned),
            default_group_id: default_group.map(str::to_owned),
            default_agent_id: default_agent.map(str::to_owned),
            default_checkout_mode: None,
            archived,
            is_default: false,
        }
    }

    async fn put_project(store: &Store, project: Project) {
        let mut conn = store.pool().acquire().await.unwrap();
        Store::put_on(&mut *conn, "project", &project.id, &project)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn independent_routines_validate_project_workspace_group_and_agent() {
        let root = std::env::temp_dir().join(new_id());
        let store = Store::open(&root.join("agenta.db")).await.unwrap();
        let now = at("2025-03-08T09:00:00Z");
        let lead = agent("Lead");
        let member = agent("Member");
        store.save_agent(&lead).await.unwrap();
        store.save_agent(&member).await.unwrap();
        let allowed = group(&lead.id, Vec::new());
        let denied = group(&lead.id, vec!["other".into()]);
        store.save_group(&allowed).await.unwrap();
        store.save_group(&denied).await.unwrap();
        let directory = workspace("dir", None);
        store.save_workspace(&directory).await.unwrap();
        put_project(&store, project("bound", Some(&directory.id), None, None, false)).await;
        put_project(&store, project("gone", None, None, None, true)).await;

        let mut params = schedule("2025-03-08T17:00:00Z", Cadence::Once);
        params.group_id = Some(allowed.id.clone());
        params.agent_id = Some(member.id.clone());
        let error = save(&store, params, now).await.unwrap_err().to_string();
        assert_eq!(error, "例行任务执行者只能选择小组或单个 Agent");

        params = schedule("2025-03-08T17:00:00Z", Cadence::Once);
        params.project_id = Some("missing".into());
        let error = save(&store, params, now).await.unwrap_err().to_string();
        assert_eq!(error, "定时任务的所属项目已移除");

        params = schedule("2025-03-08T17:00:00Z", Cadence::Once);
        params.project_id = Some("gone".into());
        let error = save(&store, params, now).await.unwrap_err().to_string();
        assert_eq!(error, "定时任务的所属项目已归档");

        params = schedule("2025-03-08T17:00:00Z", Cadence::Once);
        params.workspace_id = Some("missing".into());
        let error = save(&store, params, now).await.unwrap_err().to_string();
        assert_eq!(error, "定时任务的工作区已移除");

        params = schedule("2025-03-08T17:00:00Z", Cadence::Once);
        params.group_id = Some("missing".into());
        let error = save(&store, params, now).await.unwrap_err().to_string();
        assert_eq!(error, "定时任务的小组已移除");

        params = schedule("2025-03-08T17:00:00Z", Cadence::Once);
        params.group_id = Some(denied.id.clone());
        params.project_id = Some("bound".into());
        let error = save(&store, params, now).await.unwrap_err().to_string();
        assert_eq!(error, "小组没有此工作区的执行权限");

        params = schedule("2025-03-08T17:00:00Z", Cadence::Once);
        params.agent_id = Some("missing".into());
        let error = save(&store, params, now).await.unwrap_err().to_string();
        assert_eq!(error, "定时任务的 Agent 已移除");

        // A follow-up on an existing Todo inherits its execution scope.
        let todo = Todo::new("等待 CI");
        store.save_todo(&todo).await.unwrap();
        let mutations: Vec<Box<dyn Fn(&mut SaveRoutineParams)>> = vec![
            Box::new(|params| params.agent_id = Some(member.id.clone())),
            Box::new(|params| params.project_id = Some("bound".into())),
            Box::new(|params| params.group_id = Some(allowed.id.clone())),
            Box::new(|params| params.workspace_id = Some(directory.id.clone())),
        ];
        for change in mutations {
            let mut params = schedule("2025-03-08T17:00:00Z", Cadence::Once);
            params.todo_id = Some(todo.id.clone());
            change(&mut params);
            let error = save(&store, params, now).await.unwrap_err().to_string();
            assert_eq!(
                error,
                "已有 Todo 的定时跟进只支持一次，执行时继承 Todo 的分配"
            );
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn saved_routines_keep_agent_and_project_and_followups_clear_them() {
        let root = std::env::temp_dir().join(new_id());
        let store = Store::open(&root.join("agenta.db")).await.unwrap();
        let now = at("2025-03-08T09:00:00Z");
        let worker = agent("Worker");
        store.save_agent(&worker).await.unwrap();
        put_project(&store, project("p", None, None, None, false)).await;
        let mut params = schedule("2025-03-08T17:00:00Z", Cadence::Daily);
        params.agent_id = Some(worker.id.clone());
        params.project_id = Some("p".into());
        let saved = save(&store, params, now).await.unwrap();
        assert_eq!(saved.agent_id.as_deref(), Some(worker.id.as_str()));
        assert_eq!(saved.project_id.as_deref(), Some("p"));
        let reloaded = find(&store, &saved.id).await.unwrap().unwrap();
        assert_eq!(reloaded.agent_id, saved.agent_id);
        assert_eq!(reloaded.project_id, saved.project_id);

        let todo = Todo::new("等待 CI");
        store.save_todo(&todo).await.unwrap();
        let followup = save_followup(
            &store,
            "session",
            &todo.id,
            now + Duration::minutes(30),
            "查看结果",
            now,
        )
        .await
        .unwrap();
        assert!(followup.agent_id.is_none());
        assert!(followup.project_id.is_none());

        clear_agent(&store, &worker.id).await.unwrap();
        let cleared = find(&store, &saved.id).await.unwrap().unwrap();
        assert!(cleared.agent_id.is_none());
        assert_eq!(cleared.project_id.as_deref(), Some("p"));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn occurrences_inherit_project_workspace_and_defaults() {
        let root = std::env::temp_dir().join(new_id());
        let store = Store::open(&root.join("agenta.db")).await.unwrap();
        let now = at("2025-03-08T09:00:00Z");
        let first = at("2025-03-08T17:00:00Z");
        let lead = agent("Lead");
        let fallback = agent("Fallback");
        let explicit = agent("Explicit");
        for entry in [&lead, &fallback, &explicit] {
            store.save_agent(entry).await.unwrap();
        }
        let project_group = group(&lead.id, Vec::new());
        let workspace_group = group(&lead.id, Vec::new());
        let settings_group = group(&lead.id, Vec::new());
        for entry in [&project_group, &workspace_group, &settings_group] {
            store.save_group(entry).await.unwrap();
        }
        let directory = workspace("dir", Some(&workspace_group.id));
        store.save_workspace(&directory).await.unwrap();
        put_project(
            &store,
            project("agent-default", Some(&directory.id), None, Some(&fallback.id), false),
        )
        .await;
        put_project(
            &store,
            project(
                "group-default",
                Some(&directory.id),
                Some(&project_group.id),
                None,
                false,
            ),
        )
        .await;
        let mut settings = AppSettings::default();
        settings.default_group_id = Some(settings_group.id.clone());
        settings.default_agent_id = Some(lead.id.clone());
        store.save_settings(&settings).await.unwrap();

        let mut cases = Vec::new();
        let mut add = |title: &str,
                       project_id: Option<&str>,
                       group_id: Option<&str>,
                       agent_id: Option<&str>,
                       workspace_id: Option<&str>| {
            let mut params = schedule("2025-03-08T17:00:00Z", Cadence::Once);
            params.title = title.into();
            params.project_id = project_id.map(str::to_owned);
            params.group_id = group_id.map(str::to_owned);
            params.agent_id = agent_id.map(str::to_owned);
            params.workspace_id = workspace_id.map(str::to_owned);
            cases.push(params);
        };
        add("project-agent", Some("agent-default"), None, None, None);
        add("project-group", Some("group-default"), None, None, None);
        add("workspace-group", None, None, None, Some(&directory.id));
        add("settings-group", None, None, None, None);
        add(
            "explicit-agent",
            Some("agent-default"),
            None,
            Some(&explicit.id),
            None,
        );
        add(
            "explicit-group",
            Some("agent-default"),
            Some(&project_group.id),
            None,
            None,
        );
        for params in cases {
            save(&store, params, now).await.unwrap();
        }
        let changes = tick(&store, first).await.unwrap();
        assert_eq!(changes.todos.len(), 6);
        let by_title = |title: &str| {
            changes
                .todos
                .iter()
                .find(|todo| todo.title == title)
                .unwrap()
        };
        let created = by_title("project-agent");
        assert_eq!(created.project_id.as_deref(), Some("agent-default"));
        assert!(created.group_id.is_none());
        assert_eq!(created.assignee_agent_id.as_deref(), Some(fallback.id.as_str()));
        assert_eq!(created.workspace_ids, vec![directory.id.clone()]);

        let created = by_title("project-group");
        assert_eq!(created.project_id.as_deref(), Some("group-default"));
        assert_eq!(created.group_id.as_deref(), Some(project_group.id.as_str()));
        assert!(created.assignee_agent_id.is_none());
        assert_eq!(created.workspace_ids, vec![directory.id.clone()]);

        let created = by_title("workspace-group");
        assert_eq!(created.project_id.as_deref(), Some("personal-todos"));
        assert_eq!(created.group_id.as_deref(), Some(workspace_group.id.as_str()));
        assert_eq!(created.workspace_ids, vec![directory.id.clone()]);

        let created = by_title("settings-group");
        assert_eq!(created.project_id.as_deref(), Some("personal-todos"));
        assert_eq!(created.group_id.as_deref(), Some(settings_group.id.as_str()));
        assert!(created.workspace_ids.is_empty());

        let created = by_title("explicit-agent");
        assert!(created.group_id.is_none());
        assert_eq!(created.assignee_agent_id.as_deref(), Some(explicit.id.as_str()));
        assert_eq!(created.project_id.as_deref(), Some("agent-default"));

        let created = by_title("explicit-group");
        assert_eq!(created.group_id.as_deref(), Some(project_group.id.as_str()));
        assert!(created.assignee_agent_id.is_none());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn closed_machine_coalesces_and_keeps_new_york_wall_clock() {
        let root = std::env::temp_dir().join(new_id());
        let path = root.join("agenta.db");
        let store = Store::open(&path).await.unwrap();
        let routine = save(
            &store,
            schedule("2025-02-28T22:00:00Z", Cadence::Weekly),
            at("2025-02-01T00:00:00Z"),
        )
        .await
        .unwrap();
        let now = at("2025-03-22T10:00:00Z");
        let reopened = Store::open(&path).await.unwrap();
        let (a, b) = tokio::join!(tick(&store, now), tick(&reopened, now));
        assert_eq!(a.unwrap().todos.len() + b.unwrap().todos.len(), 1);
        let first = list(&store).await.unwrap().pop().unwrap();
        assert_eq!(first.next_run_at, Some(at("2025-03-28T21:00:00Z")));
        let event = automation::claim(&reopened, now).await.unwrap().unwrap();
        assert_eq!(
            event.payload["todoId"].as_str(),
            first.last_todo_id.as_deref()
        );
        assert_eq!(event.payload["routineId"], routine.id);
        // A still-queued launch coalesces even across another period.
        let later = tick(&store, at("2025-03-30T10:00:00Z")).await.unwrap();
        assert!(later.todos.is_empty());
        set_enabled(&store, &routine.id, false, now).await.unwrap();
        assert!(
            automation::reserve_dispatch(&store, &event, "never-launch", now)
                .await
                .is_err()
        );
        assert!(automation::claim(&store, now).await.unwrap().is_none());
        let resumed = set_enabled(&store, &routine.id, true, now).await.unwrap();
        assert_eq!(resumed.next_run_at, first.next_run_at);
        delete(&store, &routine.id).await.unwrap();
        assert!(list(&store).await.unwrap().is_empty());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn one_shot_follows_existing_todo_and_requires_new_date_to_rearm() {
        let root = std::env::temp_dir().join(new_id());
        let store = Store::open(&root.join("agenta.db")).await.unwrap();
        let todo = Todo::new("等待 CI");
        store.save_todo(&todo).await.unwrap();
        let now = at("2025-03-08T09:00:00Z");
        let mut p = schedule("2025-03-08T17:00:00Z", Cadence::Weekly);
        p.todo_id = Some(todo.id.clone());
        assert!(save(&store, p.clone(), now).await.is_err());
        p.cadence = Cadence::Once;
        let routine = save(&store, p.clone(), now).await.unwrap();
        let due = p.first_run_at;
        let c = tick(&store, due).await.unwrap();
        assert!(c.todos.is_empty());
        assert_eq!(c.routines[0].next_run_at, None);
        assert_eq!(c.routines[0].last_todo_id, Some(todo.id.clone()));
        assert!(!c.routines[0].enabled);
        assert!(set_enabled(&store, &routine.id, true, due).await.is_err());
        p.id = Some(routine.id);
        p.first_run_at = due + Duration::days(1);
        let routine = save(&store, p, due).await.unwrap();
        assert!(routine.enabled);
        assert!(automation::claim(&store, due).await.unwrap().is_none());
        let mut closed = todo;
        closed.status = agenta_protocol::TodoStatus::Done;
        store.save_todo(&closed).await.unwrap();
        let changed = tick(&store, due + Duration::days(2)).await.unwrap();
        assert!(changed.routines[0]
            .last_error
            .as_deref()
            .unwrap()
            .contains("完成"));
        assert!(automation::claim(&store, due + Duration::days(2))
            .await
            .unwrap()
            .is_none());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn due_followups_survive_rescheduling_until_explicitly_cancelled_by_the_owner() {
        let root = std::env::temp_dir().join(new_id());
        let store = Store::open(&root.join("agent.db")).await.unwrap();
        let todo = Todo::new("Review results");
        store.save_todo(&todo).await.unwrap();
        let now = Utc::now();
        let due = now + Duration::minutes(1);
        let initial = save_followup(&store, "lead", &todo.id, due, "Check", now).await.unwrap();
        tick(&store, due).await.unwrap();
        assert!(find(&store, &initial.id).await.unwrap().unwrap().next_run_at.is_none());
        assert!(cancel_followup(&store, "member", &todo.id).await.unwrap().is_empty());
        let next = due + Duration::minutes(1);
        let updated = save_followup(&store, "lead", &todo.id, next, "Recheck", due).await.unwrap();
        assert_ne!(updated.id, initial.id);
        assert_eq!(pending_followups(&store, &todo.id).await.unwrap().len(), 2);
        assert_eq!(cancel_followup(&store, "lead", &todo.id).await.unwrap(), vec![updated.id, initial.id]);
        tick(&store, next).await.unwrap();
        assert!(automation::claim(&store, next).await.unwrap().is_none());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn agent_followup_replaces_its_own_timer_and_stays_on_its_todo() {
        let root = std::env::temp_dir().join(new_id());
        let store = Store::open(&root.join("agenta.db")).await.unwrap();
        let todo = Todo::new("等待 CI");
        store.save_todo(&todo).await.unwrap();
        let now = at("2025-03-08T09:00:00Z");
        let first = save_followup(&store, "s1", &todo.id, now + Duration::minutes(30), "看 CI 结果", now)
            .await
            .unwrap();
        assert_eq!(first.origin_session_id.as_deref(), Some("s1"));
        assert_eq!(first.cadence, Cadence::Once);
        assert!(first.title.starts_with("跟进："));
        assert!(automation::claim(&store, now).await.unwrap().is_none());
        let edited = SaveRoutineParams {
            id: Some(first.id.clone()),
            todo_id: Some(todo.id.clone()),
            ..schedule("2025-03-08T09:30:00Z", Cadence::Once)
        };
        let saved = save(&store, edited.clone(), now).await.unwrap();
        assert_eq!(saved.origin_session_id.as_deref(), Some("s1"));
        let retargeted = SaveRoutineParams { todo_id: None, ..edited };
        assert!(save(&store, retargeted, now).await.is_err());
        let replaced = save_followup(&store, "s1", &todo.id, now + Duration::hours(2), "再看一次", now)
            .await
            .unwrap();
        assert_eq!(replaced.id, first.id);
        assert_eq!(replaced.prompt, "再看一次");
        assert_eq!(list(&store).await.unwrap().len(), 1);
        // Another session's follow-up is a different timer.
        save_followup(&store, "s2", &todo.id, now + Duration::hours(1), "接手检查", now)
            .await
            .unwrap();
        assert_eq!(list(&store).await.unwrap().len(), 2);
        assert_eq!(cancel_followup(&store, "s1", &todo.id).await.unwrap().len(), 1);
        assert_eq!(list(&store).await.unwrap().len(), 1);
        // The daemon owns the clock: too soon and too far are both rejected.
        assert!(save_followup(&store, "s1", &todo.id, now + Duration::seconds(1), "太快", now)
            .await
            .is_err());
        assert!(save_followup(&store, "s1", &todo.id, now + Duration::days(31), "太远", now)
            .await
            .is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn dst_gap_is_skipped_and_fall_fold_runs_once() {
        let root = std::env::temp_dir().join(new_id());
        let store = Store::open(&root.join("agenta.db")).await.unwrap();
        let now = at("2025-01-01T00:00:00Z");
        let routine = save(
            &store,
            schedule("2025-03-08T07:30:00Z", Cadence::Daily),
            now,
        )
        .await
        .unwrap();
        assert_eq!(
            next_after(&routine, routine.first_run_at).unwrap(),
            Some(at("2025-03-10T06:30:00Z"))
        );
        let routine = save(
            &store,
            schedule("2025-11-01T05:30:00Z", Cadence::Daily),
            now,
        )
        .await
        .unwrap();
        let first_fold = at("2025-11-02T05:30:00Z");
        assert_eq!(
            next_after(&routine, routine.first_run_at).unwrap(),
            Some(first_fold)
        );
        assert_eq!(
            next_after(&routine, first_fold).unwrap(),
            Some(at("2025-11-03T06:30:00Z"))
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn failed_background_turns_pause_the_routine_once_each() {
        let root = std::env::temp_dir().join(new_id());
        let store = Store::open(&root.join("db")).await.unwrap();
        let first = at("2025-02-01T14:00:00Z");
        let routine = save(
            &store,
            schedule("2025-02-01T14:00:00Z", Cadence::Daily),
            first - Duration::days(1),
        )
        .await
        .unwrap();
        for day in 0..3 {
            let now = first + Duration::days(day);
            let changes = tick(&store, now).await.unwrap();
            assert_eq!(changes.todos.len(), 1);
            let run = automation::claim(&store, now).await.unwrap().unwrap();
            let session = new_id();
            automation::reserve_dispatch(&store, &run, &session, now)
                .await
                .unwrap();
            finish(&store, &run, None, false).await.unwrap();
            let failed = agenta_protocol::SessionStatus::Failed;
            let updated = settle_run(&store, &session, now, failed, 3)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(updated.enabled, day < 2);
            assert!(settle_run(&store, &session, now, failed, 3)
                .await
                .unwrap()
                .is_none());
        }
        assert!(tick(&store, first + Duration::days(3))
            .await
            .unwrap()
            .todos
            .is_empty());
        let routine = set_enabled(&store, &routine.id, true, first + Duration::days(3))
            .await
            .unwrap();
        assert_eq!(routine.last_error, None);
        assert!(routine.enabled);
        std::fs::remove_dir_all(root).unwrap();
    }
}
