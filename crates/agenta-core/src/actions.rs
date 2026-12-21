//! Durable questions and approvals addressed to the originating session.
//!
//! The runtime approval stream dies with its provider process. A pending
//! action lives in SQLite instead: the user can approve it after a restart,
//! and the daemon executes it with credentials the Agent never sees.
use crate::{automation, lark_results, new_id, outbox, service, Store};
use agenta_protocol::{
    ApprovalAction, AssignmentReceipt, ChiefReview, ChiefReviewStatus, PendingAction,
    PendingActionStatus, ResolveActionParams, Session, Todo, TodoCompletionSnapshot, TodoStatus,
    UpdateTodoParams,
};
use anyhow::{ensure, Context, Result};
use chrono::{DateTime, Utc};
use serde_json::json;
use sqlx::{Row, SqliteConnection};

pub const APPROVAL_REASON: &str = "等待批准：";
pub const QUESTION_REASON: &str = "等待回答：";

fn summarize_question(detail: &str, fallback: &str) -> String {
    let line = detail
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or_default();
    if line.is_empty() {
        return fallback.trim().to_string();
    }
    match line.char_indices().nth(60) {
        Some((idx, _)) => format!("{}…", line[..idx].trim_end()),
        None => line.to_string(),
    }
}

pub fn pending_reason(action: &PendingAction) -> String {
    if matches!(action.action, ApprovalAction::AskUser) {
        format!(
            "{QUESTION_REASON}{}",
            summarize_question(&action.detail, &action.title)
        )
    } else {
        format!("{APPROVAL_REASON}{}", action.title)
    }
}

/// An Agent that keeps asking should not bury the user in cards.
const MAX_PENDING_PER_SESSION: i64 = 3;
const MAX_FEEDBACK_CHARS: usize = 4000;
pub const MAX_DELIVERY_CHARS: usize = 12_000;

#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub struct InvalidFeedback(&'static str);

pub struct ActionResolution {
    pub action: PendingAction,
    pub todo: Option<Todo>,
    pub expired_actions: Vec<PendingAction>,
}

fn from_row(row: &sqlx::sqlite::SqliteRow) -> Result<PendingAction> {
    let status: String = row.try_get("status")?;
    let action: String = row.try_get("action")?;
    let snapshot: Option<String> = row.try_get("completion_snapshot")?;
    let chief_review: Option<String> = row.try_get("chief_review")?;
    let question_wait_until = row
        .try_get::<Option<i64>, _>("question_wait_until")?
        .and_then(DateTime::from_timestamp_millis)
        .filter(|until| status == "pending" && *until > Utc::now());
    Ok(PendingAction {
        id: row.try_get("id")?,
        session_id: row.try_get("session_id")?,
        todo_id: row.try_get("todo_id")?,
        title: row.try_get("title")?,
        detail: row.try_get("detail")?,
        action: serde_json::from_str(&action)?,
        completion_snapshot: snapshot.as_deref().map(serde_json::from_str).transpose()?,
        chief_review: chief_review.as_deref().map(serde_json::from_str).transpose()?,
        status: PendingActionStatus::parse(&status).context("未知的待批准动作状态")?,
        question_wait_until,
        auto_authorized: row.try_get("auto_authorized")?,
        result: row.try_get("result")?,
        created_at: DateTime::from_timestamp_millis(row.try_get("created_at")?)
            .unwrap_or_default(),
        resolved_at: row
            .try_get::<Option<i64>, _>("resolved_at")?
            .and_then(DateTime::from_timestamp_millis),
    })
}

pub async fn request(
    store: &Store,
    session_id: &str,
    todo_id: Option<&str>,
    title: &str,
    detail: &str,
    action: &ApprovalAction,
    now: DateTime<Utc>,
) -> Result<(PendingAction, Option<Todo>)> {
    request_with_chief_review(store, session_id, todo_id, title, detail, action, now, None)
        .await
        .map(|(action, todo, _)| (action, todo))
}

#[allow(clippy::too_many_arguments)]
pub async fn request_with_chief_review(
    store: &Store,
    session_id: &str,
    todo_id: Option<&str>,
    title: &str,
    detail: &str,
    action: &ApprovalAction,
    now: DateTime<Utc>,
    initial_chief_review: Option<&ChiefReview>,
) -> Result<(PendingAction, Option<Todo>, Vec<PendingAction>)> {
    let title = title.trim();
    let detail = detail.trim();
    ensure!(!title.is_empty(), "请填写待批准动作的标题");
    ensure!(!detail.is_empty(), "请说明为什么需要批准");
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    let auto_delivery = match (todo_id, action) {
        (Some(todo_id), ApprovalAction::LarkReply { text }) => {
            if let Some((profile, message_id)) =
                lark_results::authorized_target_on(&mut tx, todo_id).await?
            {
                let session: Session = Store::get_on(&mut *tx, "session", session_id)
                    .await?
                    .context("会话不存在")?;
                ensure!(
                    session.todo_id.as_deref() == Some(todo_id),
                    "会话与 Todo 不匹配"
                );
                todo_on(&mut tx, todo_id).await?;
                let key = format!("lark-result:{todo_id}");
                if let Some(delivery) = outbox::get_by_key_on(&mut tx, &key).await? {
                    let action_id = delivery.payload["actionId"]
                        .as_str()
                        .context("自动投递缺少审批记录 ID")?;
                    let previous = get_on(&mut tx, action_id)
                        .await?
                        .context("自动投递缺少审批记录")?;
                    tx.commit().await?;
                    return Ok((previous, None, Vec::new()));
                }
                Some((profile, message_id, key, text))
            } else {
                None
            }
        }
        _ => None,
    };
    // Replace only this session's delivery. Validation and the new insert
    // share the transaction so a failed resubmission keeps the original live.
    let mut replaced = Vec::new();
    if let (Some(todo_id), ApprovalAction::TodoComplete) = (todo_id, action) {
        let ids: Vec<String> = sqlx::query_scalar(
            "UPDATE pending_actions SET status='superseded', resolved_at=?, result='已由新验收申请替代'
             WHERE session_id=? AND todo_id=? AND status='pending'
               AND json_extract(action,'$.kind')='todoComplete' RETURNING id",
        )
        .bind(now.timestamp_millis())
        .bind(session_id)
        .bind(todo_id)
        .fetch_all(&mut *tx)
        .await?;
        for id in ids {
            sqlx::query(
                "UPDATE event_queue SET state='done', finished_at=?, lease=NULL, lease_until=NULL,
                 wait_reason=NULL WHERE key=? AND kind='chief_review' AND state IN ('ready','leased')",
            )
            .bind(now.timestamp_millis())
            .bind(format!("chief_review:{id}"))
            .execute(&mut *tx)
            .await?;
            replaced.push(get_on(&mut tx, &id).await?.context("原验收申请不存在")?);
        }
    }
    if auto_delivery.is_none() {
        let pending: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM pending_actions WHERE session_id=? AND status='pending'",
        )
        .bind(session_id)
        .fetch_one(&mut *tx)
        .await?;
        ensure!(
            pending < MAX_PENDING_PER_SESSION,
            "这段会话已有 {MAX_PENDING_PER_SESSION} 个待批准动作，请先处理"
        );
    }
    let (snapshot, mut updated_todo) = if matches!(action, ApprovalAction::TodoComplete) {
        let todo_id = todo_id.context("待批准动作缺少 Todo")?;
        let mut todo = Store::get_todo_on(&mut *tx, todo_id)
            .await?
            .context("Todo 已删除")?;
        ensure!(todo.status.is_open(), "Todo 已经完成或归档");
        let session: Session = Store::get_on(&mut *tx, "session", session_id)
            .await?
            .context("会话不存在")?;
        ensure!(
            session.todo_id.as_deref() == Some(todo_id),
            "会话与 Todo 不匹配"
        );
        ensure!(session.assignment.is_none(), "成员分工须由组长统一申请验收");
        let assignments = assignment_receipts_on(&mut tx, &todo).await?;
        let snapshot = completion_snapshot(&todo, session, assignments);
        let has_other_hold = todo.status == TodoStatus::NeedsMe
            && todo
                .needs_me_reason
                .as_deref()
                .is_some_and(|reason| !reason.starts_with(APPROVAL_REASON));
        let saved_todo = if initial_chief_review.is_none() && !has_other_hold {
            todo.status = TodoStatus::NeedsMe;
            todo.needs_me_reason = Some(format!("{APPROVAL_REASON}{}", truncate(title, 200)));
            todo.updated_at = now;
            Store::save_todo_on(&mut tx, &todo).await?;
            Some(todo)
        } else if todo.status == TodoStatus::NeedsMe
            && replaced.iter().any(|old| todo.needs_me_reason.as_ref() == Some(&pending_reason(old)))
        {
            todo.needs_me_reason = next_pending_reason_on(&mut *tx, todo_id).await?;
            if todo.needs_me_reason.is_none() {
                todo.status = TodoStatus::InProgress;
            }
            todo.updated_at = now;
            Store::save_todo_on(&mut tx, &todo).await?;
            Some(todo)
        } else {
            None
        };
        (Some(serde_json::to_string(&snapshot)?), saved_todo)
    } else {
        (None, None)
    };
    let id = new_id();
    let auto_authorized = auto_delivery.is_some();
    // Retain the boundary whitespace so an over-limit delivery remains detectable
    // by chief review even if the cut falls between paragraphs.
    let stored_detail = match action {
        ApprovalAction::TodoComplete => match detail.char_indices().nth(MAX_DELIVERY_CHARS) {
            Some((end, _)) => format!("{}…", &detail[..end]),
            None => detail.to_owned(),
        },
        _ => truncate(detail, 4000),
    };
    let chief_review_json = initial_chief_review
        .filter(|_| matches!(action, ApprovalAction::TodoComplete))
        .map(serde_json::to_string)
        .transpose()?;
    sqlx::query(
        "INSERT INTO pending_actions(id,session_id,todo_id,title,detail,action,status,created_at,completion_snapshot,auto_authorized,resolved_at,chief_review)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
    )
    .bind(&id)
    .bind(session_id)
    .bind(todo_id)
    .bind(truncate(title, 200))
    .bind(stored_detail)
    .bind(serde_json::to_string(action)?)
    .bind(if auto_authorized { "approved" } else { "pending" })
    .bind(now.timestamp_millis())
    .bind(snapshot)
    .bind(auto_authorized)
    .bind(auto_authorized.then(|| now.timestamp_millis()))
    .bind(chief_review_json)
    .execute(&mut *tx)
    .await?;
    if let Some((profile, message_id, key, text)) = auto_delivery {
        outbox::enqueue_on(
            &mut tx,
            outbox::NewDelivery::lark_reply(&profile, &message_id, true, text, &id, key),
        )
        .await?;
    }
    let action = get_on(&mut tx, &id).await?.context("待批准动作写入失败")?;
    if matches!(action.action, ApprovalAction::AskUser) {
        let mut todo = todo_on(&mut tx, todo_id.context("问题缺少 Todo")?).await?;
        ensure!(todo.status.is_open(), "Todo 已完成或归档");
        if !matches!(todo.status, TodoStatus::NeedsMe | TodoStatus::Blocked) {
            let update = UpdateTodoParams {
                id: todo.id.clone(),
                status: Some(TodoStatus::NeedsMe),
                needs_me_reason: Some(pending_reason(&action)),
                ..Default::default()
            };
            service::apply_todo_update(&mut todo, update)?;
            Store::save_todo_on(&mut tx, &todo).await?;
        }
        updated_todo = Some(todo);
    }
    tx.commit().await?;
    Ok((action, updated_todo, replaced))
}

fn truncate(value: &str, limit: usize) -> String {
    match value.char_indices().nth(limit) {
        Some((index, _)) => format!("{}…", value[..index].trim_end()),
        None => value.to_string(),
    }
}

async fn get_on(conn: &mut SqliteConnection, id: &str) -> Result<Option<PendingAction>> {
    let row = sqlx::query(
        "SELECT id,session_id,todo_id,title,detail,action,status,result,created_at,resolved_at,completion_snapshot,auto_authorized,chief_review,question_wait_until
         FROM pending_actions WHERE id=?",
    )
    .bind(id)
    .fetch_optional(&mut *conn)
    .await?;
    row.as_ref().map(from_row).transpose()
}

fn completion_pull_requests(todo: &Todo) -> Vec<String> {
    todo.pull_requests.iter().map(|pr| format!("{}#{}", pr.repo, pr.number)).collect()
}

async fn assignment_receipts_on(
    conn: &mut SqliteConnection,
    todo: &Todo,
) -> Result<Vec<AssignmentReceipt>> {
    // Match delegation::assignments in the submission transaction. Project only
    // receipt fields so member prompts and session history stay out of review.
    let rows = sqlx::query(
        "SELECT s.id AS session_id,
                COALESCE(NULLIF(json_extract(a.data,'$.name'), ''),
                         json_extract(s.data,'$.agentId')) AS agent_name,
                json_extract(s.data,'$.runtime') AS runtime,
                NULLIF(TRIM(json_extract(s.data,'$.model')), '') AS model,
                json_extract(s.data,'$.assignment.progress') AS progress,
                json_extract(s.data,'$.assignment.title') AS title,
                json_extract(s.data,'$.assignment.acceptedAt') AS accepted_at,
                json_extract(s.data,'$.assignment.note') AS note
         FROM entities s LEFT JOIN entities a
           ON a.kind='agent' AND a.id=json_extract(s.data,'$.agentId')
         WHERE s.kind='session' AND json_extract(s.data,'$.todoId')=?
           AND json_extract(s.data,'$.groupId') IS ?
           AND json_extract(s.data,'$.status') <> 'archived'
           AND json_extract(s.data,'$.assignment.acceptedAt') IS NOT NULL",
    )
    .bind(&todo.id)
    .bind(todo.group_id.as_deref())
    .fetch_all(conn)
    .await?;
    let mut assignments = Vec::with_capacity(rows.len());
    for row in rows {
        assignments.push(AssignmentReceipt {
            session_id: row.try_get("session_id")?,
            agent_name: row.try_get("agent_name")?,
            runtime: row
                .try_get::<Option<&str>, _>("runtime")?
                .and_then(|v| v.parse().ok()),
            model: row.try_get("model")?,
            progress: row
                .try_get::<Option<&str>, _>("progress")?
                .map(serde_json::from_str)
                .transpose()?,
            title: row.try_get("title")?,
            accepted_at: row.try_get("accepted_at")?,
            note: row.try_get("note")?,
        });
    }
    assignments.sort_unstable_by(|a, b| {
        a.accepted_at
            .cmp(&b.accepted_at)
            .then_with(|| a.session_id.cmp(&b.session_id))
    });
    Ok(assignments)
}

fn completion_snapshot(
    todo: &Todo,
    session: Session,
    assignments: Vec<AssignmentReceipt>,
) -> TodoCompletionSnapshot {
    TodoCompletionSnapshot {
        done_when: todo.done_when.clone(),
        done_when_revision: todo.done_when_revision.clone(),
        workspace_id: session.workspace_id,
        branch: session.branch,
        turn_id: session.turn_id,
        pull_requests: completion_pull_requests(todo),
        assignments: Some(assignments),
    }
}

pub async fn get(store: &Store, id: &str) -> Result<Option<PendingAction>> {
    let mut conn = store.pool().acquire().await?;
    get_on(&mut conn, id).await
}

fn approval_id(key: &str) -> Option<&str> {
    key.trim_start_matches("retry:").strip_prefix("approval:")
}

/// Shared by dispatch and manual retry. Older queues may contain both a success
/// receipt and superseded requests for changes. Reopening the Todo should allow
/// new feedback without reviving the old review. Row order breaks millisecond ties.
pub async fn is_obsolete_completion_callback<'e>(
    executor: impl sqlx::SqliteExecutor<'e>,
    key: &str,
    todo_id: &str,
) -> Result<bool> {
    let Some(id) = approval_id(key) else {
        return Ok(false);
    };
    Ok(sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM pending_actions a
         WHERE a.id=?1 AND a.todo_id=?2 AND json_extract(a.action,'$.kind')='todoComplete'
           AND (a.status='approved' OR (a.status='rejected' AND (
             EXISTS(SELECT 1 FROM entities WHERE kind='todo' AND id=?2
                    AND json_extract(data,'$.status') IN ('done','archived'))
             OR EXISTS(SELECT 1 FROM pending_actions accepted
                       WHERE accepted.todo_id=?2 AND accepted.status='approved'
                         AND json_extract(accepted.action,'$.kind')='todoComplete'
                         AND (COALESCE(accepted.resolved_at,accepted.created_at),accepted.rowid)
                           > (COALESCE(a.resolved_at,a.created_at),a.rowid))
           ))))",
    )
    .bind(id)
    .bind(todo_id)
    .fetch_one(executor)
    .await?)
}

/// Keep review history with the Todo even when newer actions fill the feed.
pub async fn list(store: &Store) -> Result<Vec<PendingAction>> {
    let rows = sqlx::query(
        "SELECT id,session_id,todo_id,title,detail,action,status,result,created_at,resolved_at,completion_snapshot,auto_authorized,chief_review,question_wait_until
         FROM pending_actions
         WHERE status='pending' OR json_extract(action,'$.kind')='todoComplete'
            OR id IN (
                SELECT id FROM pending_actions WHERE status!='pending'
                  AND json_extract(action,'$.kind')!='todoComplete'
                ORDER BY created_at DESC LIMIT 100
            )
         ORDER BY CASE WHEN status='pending' THEN 0 ELSE 1 END, created_at DESC",
    )
    .fetch_all(store.pool())
    .await?;
    rows.iter().map(from_row).collect()
}

pub async fn pending_for_todo(store: &Store, todo_id: &str) -> Result<Vec<PendingAction>> {
    let rows = sqlx::query(
        "SELECT id,session_id,todo_id,title,detail,action,status,result,created_at,resolved_at,completion_snapshot,auto_authorized,chief_review,question_wait_until
         FROM pending_actions WHERE todo_id=? AND status='pending' ORDER BY created_at",
    )
    .bind(todo_id)
    .fetch_all(store.pool())
    .await?;
    rows.iter().map(from_row).collect()
}

pub async fn list_for_todo(store: &Store, todo_id: &str) -> Result<Vec<PendingAction>> {
    let rows = sqlx::query(
        "SELECT id,session_id,todo_id,title,detail,action,status,result,created_at,resolved_at,completion_snapshot,auto_authorized,chief_review,question_wait_until
         FROM pending_actions WHERE todo_id=? ORDER BY created_at DESC, rowid DESC",
    )
    .bind(todo_id)
    .fetch_all(store.pool())
    .await?;
    rows.iter().map(from_row).collect()
}

/// Publish or clear the current wait without overwriting a newer waiter or a user decision.
pub async fn update_question_wait(
    store: &Store,
    id: &str,
    previous: Option<DateTime<Utc>>,
    until: Option<DateTime<Utc>>,
) -> Result<Option<PendingAction>> {
    let row = sqlx::query(
        "UPDATE pending_actions SET question_wait_until=?3 WHERE id=?1 AND status='pending'
         AND (question_wait_until IS ?2 OR (?2 IS NULL AND question_wait_until<=?4)) RETURNING *",
    )
    .bind(id)
    .bind(previous.map(|time| time.timestamp_millis()))
    .bind(until.map(|time| time.timestamp_millis()))
    .bind(Utc::now().timestamp_millis())
    .fetch_optional(store.pool())
    .await?;
    row.as_ref().map(from_row).transpose()
}

/// The answer and its fallback already exist in the durable queue. A short
/// lease lets the bridge reply to the live tool before the scheduler can send
/// a follow-up. An unconfirmed lease is reclaimed on expiry or daemon restart.
pub async fn lease_question_reply(
    store: &Store,
    session_id: &str,
    id: &str,
) -> Result<Option<(String, String)>> {
    let lease = new_id();
    let answer: Option<String> = sqlx::query_scalar(
        "UPDATE event_queue SET state='leased', lease=?, lease_until=?
         WHERE key=? AND state='ready' AND json_extract(payload,'$.sessionId')=?
         AND json_type(payload,'$.questionAnswer.answer')='text'
         RETURNING json_extract(payload,'$.questionAnswer.answer')",
    )
    .bind(&lease)
    .bind((Utc::now() + chrono::Duration::seconds(10)).timestamp_millis())
    .bind(format!("question:{id}"))
    .bind(session_id)
    .fetch_optional(store.pool())
    .await?;
    Ok(answer.map(|answer| (lease, answer)))
}

pub async fn confirm_question_reply(
    store: &Store,
    session_id: &str,
    id: &str,
    lease: &str,
) -> Result<Option<String>> {
    // A live reply is not a background run. The answered action keeps the audit record.
    Ok(sqlx::query_scalar(
        "DELETE FROM event_queue WHERE key=? AND state='leased' AND lease=?
         AND json_extract(payload,'$.sessionId')=?
         RETURNING json_extract(payload,'$.todoId')",
    )
    .bind(format!("question:{id}"))
    .bind(lease)
    .bind(session_id)
    .fetch_optional(store.pool())
    .await?)
}

pub async fn has_queued_question_reply_on<'e>(
    executor: impl sqlx::SqliteExecutor<'e>,
    todo_id: &str,
    session_id: Option<&str>,
) -> Result<bool> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM event_queue WHERE target=?1 AND state IN ('ready','leased')
         AND (key GLOB 'question:*' OR key GLOB 'retry:question:*')
         AND (?2 IS NULL OR json_extract(payload,'$.sessionId')=?2))",
    )
    .bind(format!("todo:{todo_id}"))
    .bind(session_id)
    .fetch_one(executor)
    .await?)
}

/// Claim a decision once. Todo acceptance commits its local effects and its
/// approval record together.
pub async fn resolve(
    store: &Store,
    params: ResolveActionParams,
    now: DateTime<Utc>,
) -> Result<ActionResolution> {
    let status = match params.decision.as_str() {
        "approve" | "answer" => PendingActionStatus::Approved,
        "reject" => PendingActionStatus::Rejected,
        other => anyhow::bail!("未知的审批决定 {other}"),
    };
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    let updated = sqlx::query(
        "UPDATE pending_actions SET status=?, resolved_at=?
         WHERE id=? AND status='pending'",
    )
    .bind(status.as_str())
    .bind(now.timestamp_millis())
    .bind(&params.id)
    .execute(&mut *tx)
    .await?;
    ensure!(updated.rows_affected() == 1, "这个待批准动作已经处理过了");
    let action = get_on(&mut tx, &params.id)
        .await?
        .context("待批准动作不存在")?;
    ensure!(
        matches!(action.action, ApprovalAction::AskUser) == (params.decision == "answer"),
        "请通过问题答复入口回答提问"
    );
    let resolution = if matches!(action.action, ApprovalAction::AskUser) {
        resolve_question_on(&mut tx, action, params.feedback.as_deref(), now).await?
    } else if matches!(action.action, ApprovalAction::TodoComplete) {
        resolve_todo_completion_on(
            &mut tx, action, params.feedback.as_deref(), now,
        ).await?
    } else {
        ActionResolution {
            action,
            todo: None,
            expired_actions: Vec::new(),
        }
    };
    tx.commit().await?;
    Ok(resolution)
}

async fn todo_on(conn: &mut SqliteConnection, id: &str) -> Result<Todo> {
    Store::get_todo_on(conn, id).await?.context("Todo 已删除")
}

/// A review still running in the background has not been handed to the user.
pub async fn next_pending_reason_on<'e>(
    executor: impl sqlx::SqliteExecutor<'e>,
    todo_id: &str,
) -> Result<Option<String>> {
    let row = sqlx::query(
        "SELECT * FROM pending_actions WHERE todo_id=? AND status='pending'
         AND COALESCE(json_extract(chief_review,'$.status'), '') NOT IN ('pending','running')
         ORDER BY created_at DESC, rowid DESC LIMIT 1",
    )
    .bind(todo_id)
    .fetch_optional(executor)
    .await?;
    Ok(row
        .as_ref()
        .map(from_row)
        .transpose()?
        .as_ref()
        .map(pending_reason))
}

async fn resolve_question_on(
    conn: &mut SqliteConnection,
    action: PendingAction,
    answer: Option<&str>,
    now: DateTime<Utc>,
) -> Result<ActionResolution> {
    let answer = answer
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .context(InvalidFeedback("答复不能为空"))?;
    ensure!(
        answer.chars().count() <= MAX_FEEDBACK_CHARS,
        InvalidFeedback("答复不能超过 4000 个字符")
    );
    let todo_id = action.todo_id.as_deref().context("问题缺少 Todo")?;
    let session: agenta_protocol::Session =
        Store::get_on(&mut *conn, "session", &action.session_id)
            .await?
            .context("原会话已删除")?;
    let todo = todo_on(conn, todo_id).await?;
    ensure!(todo.status.is_open(), "Todo 已完成或归档");
    use crate::session_decider::{SessionAggregate, SessionCommand, SessionDecider};
    let current_reason = pending_reason(&action);
    let decision = SessionDecider::decide(
        &SessionAggregate {
            session: &session,
            todo: Some(&todo),
        },
        SessionCommand::ResolveInteraction {
            action_id: &action.id,
            question: &action.detail,
            answer,
            current_reason: &current_reason,
            remaining_reason: next_pending_reason_on(&mut *conn, todo_id).await?,
            at: now,
        },
        &session.runtime.capabilities(),
    )?;
    let updated = decision.updated_todo;
    if let Some(todo) = &updated {
        Store::save_todo_on(conn, todo).await?;
    }
    let action = finish_on(conn, &action.id, answer, false).await?;
    for effect in decision.outbox_effects {
        automation::enqueue_on(conn, &effect.key, &effect.target, "start", &effect.payload).await?;
    }
    Ok(ActionResolution {
        action,
        todo: updated,
        expired_actions: Vec::new(),
    })
}

async fn resolve_todo_completion_on(
    conn: &mut SqliteConnection,
    action: PendingAction,
    feedback: Option<&str>,
    now: DateTime<Utc>,
) -> Result<ActionResolution> {
    let todo_id = action.todo_id.as_deref().context("待批准动作缺少 Todo")?;
    let mut todo = Store::get_todo_on(&mut *conn, todo_id)
        .await?
        .context("Todo 已删除")?;

    let approved = action.status == PendingActionStatus::Approved;
    let (update, result, rejection_prompt) = if approved {
        ensure!(todo.status.is_open(), "Todo 已经完成或归档");
        let snapshot = action
            .completion_snapshot
            .as_ref()
            .context("本次提交未保存完成标准，请退回并重新提交验收")?;
        ensure!(
            snapshot.done_when_revision == todo.done_when_revision
                && snapshot.done_when == todo.done_when,
            "完成标准已变更，请退回并重新提交验收"
        );
        let update = UpdateTodoParams {
            id: todo_id.to_string(),
            status: Some(TodoStatus::Done),
            clear_needs_me: Some(
                todo.needs_me_reason
                    .as_deref()
                    .is_some_and(|reason| reason.starts_with(APPROVAL_REASON)),
            ),
            ..Default::default()
        };
        (Some(update), "Todo 已标记为完成".to_string(), None)
    } else {
        let feedback = feedback.map(str::trim);
        if let Some(feedback) = feedback {
            ensure!(!feedback.is_empty(), InvalidFeedback("验收反馈不能为空"));
            ensure!(
                feedback.chars().count() <= MAX_FEEDBACK_CHARS,
                InvalidFeedback("验收反馈不能超过 4000 个字符")
            );
        }
        let reason = format!("{APPROVAL_REASON}{}", action.title);
        let update = if todo.needs_me_reason.as_deref() == Some(reason.as_str()) {
            // The rejected card may have replaced another still-pending reason.
            let reason = next_pending_reason_on(&mut *conn, todo_id).await?;
            Some(UpdateTodoParams {
                id: todo_id.to_string(),
                clear_needs_me: Some(reason.is_none()),
                needs_me_reason: reason,
                ..Default::default()
            })
        } else {
            None
        };

        let result = "用户拒绝了此操作";
        let prompt = format!("你请求批准的动作「{}」被用户拒绝了。", action.title);
        let (result, prompt) = match feedback {
            Some(feedback) => (
                format!("{result}。验收反馈：{feedback}"),
                format!("{prompt}请根据用户的验收反馈修改，再请求验收。\n\n用户反馈：\n{feedback}"),
            ),
            None => (
                result.to_string(),
                format!("{prompt}不要重复执行；如果仍有其他做法，说明取舍后再继续。"),
            ),
        };
        (update, result, Some(prompt))
    };

    let todo = if let Some(update) = update {
        service::apply_todo_update(&mut todo, update)?;
        Store::save_todo_on(conn, &todo).await?;
        Some(todo)
    } else {
        None
    };
    let expired_actions = if approved {
        expire_for_todo_on(conn, todo_id, "Todo 已完成，待批准动作已失效", now).await?
    } else {
        Vec::new()
    };
    let action = finish_on(conn, &action.id, &result, false).await?;
    if let Some(prompt) = rejection_prompt.filter(|_| !action.session_id.is_empty()) {
        automation::enqueue_on(
            conn,
            &format!("approval:{}", action.id),
            &format!("todo:{todo_id}"),
            "start",
            &json!({
                "todoId": todo_id,
                "followup": true,
                "sessionId": action.session_id,
                "prompt": prompt,
            }),
        )
        .await?;
    }
    Ok(ActionResolution {
        action,
        todo,
        expired_actions,
    })
}

/// Record the execution outcome. A failed write stays visible instead of
/// silently looking approved.
pub async fn finish(
    store: &Store,
    id: &str,
    result: &str,
    failed: bool,
) -> Result<PendingAction> {
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    let action = finish_on(&mut tx, id, result, failed).await?;
    tx.commit().await?;
    Ok(action)
}

async fn finish_on(
    conn: &mut SqliteConnection,
    id: &str,
    result: &str,
    failed: bool,
) -> Result<PendingAction> {
    sqlx::query(
        "UPDATE pending_actions SET result=?, status=CASE WHEN ? THEN 'failed' ELSE status END
         WHERE id=?",
    )
    .bind(result)
    .bind(i32::from(failed))
    .bind(id)
    .execute(&mut *conn)
    .await?;
    get_on(conn, id).await?.context("待批准动作不存在")
}

/// A deleted or archived Todo must not leave an actionable card behind.
pub async fn expire_for_todo(store: &Store, todo_id: &str, reason: &str) -> Result<Vec<PendingAction>> {
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    let expired = expire_for_todo_on(&mut tx, todo_id, reason, Utc::now()).await?;
    tx.commit().await?;
    Ok(expired)
}

pub(crate) async fn expire_for_todo_on(
    conn: &mut SqliteConnection,
    todo_id: &str,
    reason: &str,
    now: DateTime<Utc>,
) -> Result<Vec<PendingAction>> {
    cancel_completion_feedback_on(conn, todo_id, now).await?;
    let ids: Vec<String> = sqlx::query_scalar(
        "UPDATE pending_actions SET status='failed', result=?, resolved_at=?
         WHERE todo_id=? AND status='pending' RETURNING id",
    )
    .bind(reason)
    .bind(now.timestamp_millis())
    .bind(todo_id)
    .fetch_all(&mut *conn)
    .await?;
    let mut out = Vec::new();
    for id in ids {
        out.push(get_on(conn, &id).await?.context("待批准动作不存在")?);
    }
    Ok(out)
}

/// Revoking a lease here also fences a worker that already read the rejection
/// but has yet to reserve dispatch. The caller holds the SQLite writer lock.
async fn cancel_completion_feedback_on(
    conn: &mut SqliteConnection,
    todo_id: &str,
    now: DateTime<Utc>,
) -> Result<()> {
    let keys: Vec<String> = sqlx::query_scalar(
        "SELECT key FROM event_queue WHERE target=? AND kind='start'
         AND state IN ('ready','leased') AND dispatched_at IS NULL",
    )
    .bind(format!("todo:{todo_id}"))
    .fetch_all(&mut *conn)
    .await?;
    for key in keys {
        let Some(id) = approval_id(&key) else {
            continue;
        };
        sqlx::query(
            "UPDATE event_queue SET state='cancelled', lease=NULL, lease_until=NULL,
             wait_reason=NULL, finished_at=? WHERE key=?
             AND EXISTS(SELECT 1 FROM pending_actions WHERE id=? AND todo_id=?
                        AND status='rejected' AND json_extract(action,'$.kind')='todoComplete')",
        )
        .bind(now.timestamp_millis())
        .bind(&key)
        .bind(id)
        .bind(todo_id)
        .execute(&mut *conn)
        .await?;
    }
    Ok(())
}

pub async fn expire_for_session(
    store: &Store,
    session_id: &str,
    reason: &str,
) -> Result<Vec<PendingAction>> {
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    let expired = expire_for_session_on(&mut tx, session_id, reason).await?;
    tx.commit().await?;
    Ok(expired)
}

/// An archived conversation cannot receive answers. Release only holds owned
/// by the expired actions and keep the receipts for historical review.
pub(crate) async fn retire_session_on(conn: &mut SqliteConnection, session_id: &str) -> Result<()> {
    let expired = expire_for_session_on(conn, session_id, "会话已归档，待批准动作已失效").await?;
    for action in expired {
        let Some(id) = action.todo_id.as_deref() else { continue };
        let Some(mut todo) = Store::get_todo_on(&mut *conn, id).await? else { continue };
        if todo.status == TodoStatus::NeedsMe && todo.needs_me_reason.as_ref() == Some(&pending_reason(&action)) {
            todo.needs_me_reason = next_pending_reason_on(&mut *conn, id).await?;
            if todo.needs_me_reason.is_none() {
                todo.status = TodoStatus::InProgress;
            }
            todo.updated_at = Utc::now();
            Store::save_todo_on(&mut *conn, &todo).await?;
        }
    }
    Ok(())
}

pub(crate) async fn expire_for_session_on(
    conn: &mut SqliteConnection,
    session_id: &str,
    reason: &str,
) -> Result<Vec<PendingAction>> {
    let ids: Vec<String> = sqlx::query_scalar(
        "UPDATE pending_actions SET status='failed', result=?, resolved_at=?
         WHERE session_id=? AND status='pending' RETURNING id",
    )
    .bind(reason)
    .bind(Utc::now().timestamp_millis())
    .bind(session_id)
    .fetch_all(&mut *conn)
    .await?;
    let mut out = Vec::new();
    for id in ids {
        out.push(get_on(conn, &id).await?.context("待批准动作不存在")?);
    }
    Ok(out)
}

pub async fn count_chief_rejections(
    store: &Store,
    todo_id: &str,
    done_when: &str,
    done_when_revision: Option<&str>,
) -> Result<u32> {
    let rows = sqlx::query(
        "SELECT chief_review, completion_snapshot FROM pending_actions
         WHERE todo_id=? AND status='rejected' AND chief_review IS NOT NULL",
    )
    .bind(todo_id)
    .fetch_all(store.pool())
    .await?;
    let mut count = 0u32;
    for row in rows {
        let review_raw: Option<String> = row.try_get("chief_review")?;
        let snapshot_raw: Option<String> = row.try_get("completion_snapshot")?;
        let Some(review) = review_raw
            .as_deref()
            .and_then(|raw| serde_json::from_str::<ChiefReview>(raw).ok())
        else {
            continue;
        };
        if review.status != ChiefReviewStatus::Rejected {
            continue;
        }
        let matches_criteria = snapshot_raw
            .as_deref()
            .and_then(|raw| serde_json::from_str::<TodoCompletionSnapshot>(raw).ok())
            .is_some_and(|snapshot| {
                snapshot.done_when_revision.as_deref() == done_when_revision
                    && snapshot.done_when == done_when
            });
        if matches_criteria {
            count = count.saturating_add(1);
        }
    }
    Ok(count)
}

pub async fn set_chief_review(
    store: &Store,
    id: &str,
    review: &ChiefReview,
    promote_to_needs_me: bool,
    now: DateTime<Utc>,
) -> Result<Option<(PendingAction, Option<Todo>)>> {
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    let Some(existing) = get_on(&mut tx, id).await? else {
        return Ok(None);
    };
    if existing.status != PendingActionStatus::Pending {
        return Ok(None);
    }
    let updated = sqlx::query(
        "UPDATE pending_actions SET chief_review=? WHERE id=? AND status='pending'",
    )
    .bind(serde_json::to_string(review)?)
    .bind(id)
    .execute(&mut *tx)
    .await?;
    if updated.rows_affected() != 1 {
        return Ok(None);
    }
    let action = get_on(&mut tx, id).await?.context("待批准动作不存在")?;
    let updated_todo = if promote_to_needs_me {
        if let Some(todo_id) = action.todo_id.as_deref() {
            let mut todo = Store::get_todo_on(&mut *tx, todo_id)
                .await?
                .context("Todo 已删除")?;
            if todo.status.is_open() {
                let has_other_hold = todo.status == TodoStatus::NeedsMe
                    && todo
                        .needs_me_reason
                        .as_deref()
                        .is_some_and(|reason| !reason.starts_with(APPROVAL_REASON));
                if !has_other_hold {
                    todo.status = TodoStatus::NeedsMe;
                    todo.needs_me_reason =
                        Some(format!("{APPROVAL_REASON}{}", truncate(&action.title, 200)));
                    todo.updated_at = now;
                    Store::save_todo_on(&mut tx, &todo).await?;
                    Some(todo)
                } else {
                    None
                }
            } else {
                None
            }
        } else {
            None
        }
    } else {
        None
    };
    tx.commit().await?;
    Ok(Some((action, updated_todo)))
}

pub async fn reject_by_chief(
    store: &Store,
    id: &str,
    review: &ChiefReview,
    feedback: &str,
    now: DateTime<Utc>,
) -> Result<Option<ActionResolution>> {
    let feedback_text = if feedback.trim().is_empty() {
        review.summary.trim()
    } else {
        feedback.trim()
    };
    let feedback_text = truncate(feedback_text, MAX_FEEDBACK_CHARS);
    let result = if feedback_text.is_empty() {
        format!(
            "总管初审自动退回（第 {}/{} 轮）",
            review.round, review.max_rounds
        )
    } else {
        format!(
            "总管初审自动退回（第 {}/{} 轮）：{feedback_text}",
            review.round, review.max_rounds
        )
    };
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    let updated = sqlx::query(
        "UPDATE pending_actions SET status='rejected', resolved_at=?, chief_review=?, result=?
         WHERE id=? AND status='pending'",
    )
    .bind(now.timestamp_millis())
    .bind(serde_json::to_string(review)?)
    .bind(&result)
    .bind(id)
    .execute(&mut *tx)
    .await?;
    if updated.rows_affected() != 1 {
        return Ok(None);
    }
    let action = get_on(&mut tx, id).await?.context("待批准动作不存在")?;
    let todo_id = action.todo_id.as_deref().context("待批准动作缺少 Todo")?;
    let mut todo = Store::get_todo_on(&mut *tx, todo_id)
        .await?
        .context("Todo 已删除")?;
    let reason = format!("{APPROVAL_REASON}{}", action.title);
    let updated_todo = if todo.needs_me_reason.as_deref() == Some(reason.as_str()) {
        let next_reason = next_pending_reason_on(&mut *tx, todo_id).await?;
        service::apply_todo_update(
            &mut todo,
            UpdateTodoParams {
                id: todo_id.to_string(),
                clear_needs_me: Some(next_reason.is_none()),
                needs_me_reason: next_reason,
                ..Default::default()
            },
        )?;
        Store::save_todo_on(&mut tx, &todo).await?;
        Some(todo)
    } else {
        None
    };
    if !action.session_id.is_empty() {
        let prompt = format!(
            "你请求验收的动作「{}」未能通过总管（{}）交付前初审（第 {}/{} 轮），已自动退回给你修改，暂未打扰用户。\n\n总管初审意见：\n{}\n\n请先补充或修正上述问题，再重新调用 request_approval(todoComplete) 提交验收。",
            action.title,
            review.agent_name,
            review.round,
            review.max_rounds,
            if feedback_text.is_empty() {
                "请对照完成标准补齐交付说明与验证证据。"
            } else {
                feedback_text.as_str()
            }
        );
        automation::enqueue_on(
            &mut tx,
            &format!("approval:{}", action.id),
            &format!("todo:{todo_id}"),
            "start",
            &json!({
                "todoId": todo_id,
                "followup": true,
                "sessionId": action.session_id,
                "prompt": prompt,
            }),
        )
        .await?;
    }
    tx.commit().await?;
    Ok(Some(ActionResolution {
        action,
        todo: updated_todo,
        expired_actions: Vec::new(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Duration;

    fn comment() -> ApprovalAction {
        ApprovalAction::GithubComment {
            url: "https://github.com/acme/project/pull/1".into(),
            body: "已验证".into(),
        }
    }

    async fn store() -> (Store, std::path::PathBuf) {
        let root = std::env::temp_dir().join(new_id());
        let store = Store::open(&root.join("db")).await.unwrap();
        (store, root)
    }

    #[tokio::test]
    async fn receipts_use_the_submission_transaction_and_only_current_accepted_work() {
        let (store, root) = store().await;
        let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await.unwrap();
        let mut todo = Todo::new("Review");
        todo.group_id = Some("team".into());
        let todo_id = todo.id.as_str();
        let first = DateTime::<Utc>::UNIX_EPOCH;
        let later = first + Duration::milliseconds(1);
        let progress = json!({
            "percent": 80, "summary": "已复核", "reportedAt": first,
            "sessionId": "a", "agentId": "worker"
        });
        let agent = json!({"name": "小查", "runtime": "codex", "model": "preset"});
        Store::put_on(&mut *tx, "agent", "worker", &agent)
            .await
            .unwrap();
        for (id, owner, group, status, accepted) in [
            ("a", todo_id, "team", "waiting_input", Some(later)),
            ("z", todo_id, "team", "waiting_input", Some(first)),
            ("pending", todo_id, "team", "waiting_input", None),
            ("archived", todo_id, "team", "archived", Some(first)),
            ("prior", todo_id, "prior", "waiting_input", Some(first)),
            ("other-todo", "other", "team", "waiting_input", Some(first)),
        ] {
            let mut data = json!({
                "todoId": owner, "groupId": group, "agentId": "worker", "status": status,
                "assignment": {"title": id, "acceptedAt": accepted, "note": null, "prompt": "private"}
            });
            if id == "a" {
                data["runtime"] = json!("dsh");
                data["model"] = json!("session-model");
                data["assignment"]["progress"] = progress.clone();
            }
            Store::put_on(&mut *tx, "session", id, &data).await.unwrap();
        }
        let receipts = assignment_receipts_on(&mut tx, &todo).await.unwrap();
        assert_eq!(
            json!(receipts),
            json!([
                {"sessionId": "z", "agentName": "小查", "title": "z", "acceptedAt": first, "note": null},
                {"sessionId": "a", "agentName": "小查", "title": "a", "acceptedAt": later, "note": null,
                 "runtime": "dsh", "model": "session-model", "progress": progress}
            ])
        );
        tx.rollback().await.unwrap();
        store.pool().close().await;
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn pending_cards_and_old_todo_history_are_not_hidden_by_the_recent_limit() {
        let (store, root) = store().await;
        let now = Utc::now();
        let mut oldest = String::new();
        for index in 0..105 {
            let (action, _) = request(
                &store,
                &format!("resolved-{index}"),
                Some("old-todo"),
                "Old approval",
                "Evidence",
                &comment(),
                now + Duration::seconds(index),
            )
            .await
            .unwrap();
            if index == 0 {
                oldest = action.id.clone();
            }
            finish(&store, &action.id, "Old result", true)
                .await
                .unwrap();
        }
        for index in 0..101 {
            request(
                &store,
                &format!("pending-{index}"),
                Some("pending-todo"),
                "Pending",
                "Evidence",
                &comment(),
                now,
            )
            .await
            .unwrap();
        }
        let recent = list(&store).await.unwrap();
        assert_eq!(
            recent
                .iter()
                .filter(|action| action.status == PendingActionStatus::Pending)
                .count(),
            101
        );
        assert!(!recent.iter().any(|action| action.id == oldest));
        let history = list_for_todo(&store, "old-todo").await.unwrap();
        assert_eq!(history.len(), 105);
        assert!(history
            .iter()
            .any(|action| action.id == oldest && action.result.as_deref() == Some("Old result")));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn only_one_decision_wins_and_failure_stays_visible() {
        let (store, root) = store().await;
        let now = Utc::now();
        let (action, _) = request(
            &store,
            "s1",
            Some("t1"),
            "  合并 PR  ",
            "  改了 3 个文件  ",
            &ApprovalAction::GithubComment {
                url: "https://github.com/acme/project/pull/1".into(),
                body: "已验证".into(),
            },
            now,
        )
        .await
        .unwrap();
        assert_eq!(action.title, "合并 PR");
        assert_eq!(action.detail, "改了 3 个文件");
        let decide = |decision: &str| {
            resolve(
                &store,
                ResolveActionParams {
                    id: action.id.clone(),
                    decision: decision.to_string(),
                    feedback: None,
                    review_version: None,
                },
                now,
            )
        };
        let claimed = decide("approve").await.unwrap().action;
        assert_eq!(claimed.status, PendingActionStatus::Approved);
        assert!(decide("reject").await.is_err());
        let failed = finish(&store, &action.id, "lark-cli 未登录", true)
            .await
            .unwrap();
        assert_eq!(failed.status, PendingActionStatus::Failed);
        assert_eq!(failed.result.as_deref(), Some("lark-cli 未登录"));
        // A finished action frees its slot, but the per-session cap still holds.
        for index in 0..MAX_PENDING_PER_SESSION {
            request(
                &store,
                "s1",
                None,
                &format!("后续 {index}"),
                "说明",
                &comment(),
                now,
            )
            .await
            .unwrap();
        }
        assert!(
            request(&store, "s1", None, "超出上限", "说明", &comment(), now)
                .await
                .is_err()
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn pending_limit_expiry_and_listing() {
        let (store, root) = store().await;
        let now = Utc::now();
        for index in 0..MAX_PENDING_PER_SESSION {
            request(
                &store,
                "s1",
                Some("t1"),
                &format!("动作 {index}"),
                "说明",
                &comment(),
                now + Duration::seconds(index),
            )
            .await
            .unwrap();
        }
        assert!(
            request(&store, "s1", Some("t1"), "第四个", "说明", &comment(), now)
                .await
                .is_err()
        );
        assert_eq!(pending_for_todo(&store, "t1").await.unwrap().len(), 3);
        let expired = expire_for_todo(&store, "t1", "Todo 已完成").await.unwrap();
        assert_eq!(expired.len(), 3);
        assert!(expired
            .iter()
            .all(|action| action.status == PendingActionStatus::Failed));
        assert!(pending_for_todo(&store, "t1").await.unwrap().is_empty());
        assert_eq!(list(&store).await.unwrap().len(), 3);
        std::fs::remove_dir_all(root).unwrap();
    }
}
