//! Durable approvals for writes an Agent may not perform alone.
//!
//! The runtime approval stream dies with its provider process. A pending
//! action lives in SQLite instead: the user can approve it after a restart,
//! and the daemon executes it with credentials the Agent never sees.
use crate::{new_id, Store};
use agenta_protocol::{ApprovalAction, PendingAction, PendingActionStatus};
use anyhow::{ensure, Context, Result};
use chrono::{DateTime, Utc};
use sqlx::{Row, SqliteConnection};

/// An Agent that keeps asking should not bury the user in cards.
const MAX_PENDING_PER_SESSION: i64 = 3;

fn from_row(row: &sqlx::sqlite::SqliteRow) -> Result<PendingAction> {
    let status: String = row.try_get("status")?;
    let action: String = row.try_get("action")?;
    Ok(PendingAction {
        id: row.try_get("id")?,
        session_id: row.try_get("session_id")?,
        todo_id: row.try_get("todo_id")?,
        title: row.try_get("title")?,
        detail: row.try_get("detail")?,
        action: serde_json::from_str(&action)?,
        status: PendingActionStatus::parse(&status).context("未知的待批准动作状态")?,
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
) -> Result<PendingAction> {
    let title = title.trim();
    let detail = detail.trim();
    ensure!(!title.is_empty(), "请填写待批准动作的标题");
    ensure!(!detail.is_empty(), "请说明为什么需要批准");
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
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
    let id = new_id();
    sqlx::query(
        "INSERT INTO pending_actions(id,session_id,todo_id,title,detail,action,status,created_at)
         VALUES(?,?,?,?,?,?,'pending',?)",
    )
    .bind(&id)
    .bind(session_id)
    .bind(todo_id)
    .bind(truncate(title, 200))
    .bind(truncate(detail, 4000))
    .bind(serde_json::to_string(action)?)
    .bind(now.timestamp_millis())
    .execute(&mut *tx)
    .await?;
    let action = get_on(&mut tx, &id).await?.context("待批准动作写入失败")?;
    tx.commit().await?;
    Ok(action)
}

fn truncate(value: &str, limit: usize) -> String {
    match value.char_indices().nth(limit) {
        Some((index, _)) => format!("{}…", value[..index].trim_end()),
        None => value.to_string(),
    }
}

async fn get_on(conn: &mut SqliteConnection, id: &str) -> Result<Option<PendingAction>> {
    let row = sqlx::query(
        "SELECT id,session_id,todo_id,title,detail,action,status,result,created_at,resolved_at
         FROM pending_actions WHERE id=?",
    )
    .bind(id)
    .fetch_optional(&mut *conn)
    .await?;
    row.as_ref().map(from_row).transpose()
}

pub async fn get(store: &Store, id: &str) -> Result<Option<PendingAction>> {
    let mut conn = store.pool().acquire().await?;
    get_on(&mut conn, id).await
}

/// Pending first, then the most recent decisions. The UI only needs a short
/// history to explain what happened to a Todo.
pub async fn list(store: &Store) -> Result<Vec<PendingAction>> {
    let rows = sqlx::query(
        "SELECT id,session_id,todo_id,title,detail,action,status,result,created_at,resolved_at
         FROM pending_actions
         ORDER BY CASE WHEN status='pending' THEN 0 ELSE 1 END, created_at DESC LIMIT 100",
    )
    .fetch_all(store.pool())
    .await?;
    rows.iter().map(from_row).collect()
}

pub async fn pending_for_todo(store: &Store, todo_id: &str) -> Result<Vec<PendingAction>> {
    let rows = sqlx::query(
        "SELECT id,session_id,todo_id,title,detail,action,status,result,created_at,resolved_at
         FROM pending_actions WHERE todo_id=? AND status='pending' ORDER BY created_at",
    )
    .bind(todo_id)
    .fetch_all(store.pool())
    .await?;
    rows.iter().map(from_row).collect()
}

/// Claim a decision. Only the first caller wins, so a double click cannot
/// execute an external write twice.
pub async fn resolve(
    store: &Store,
    id: &str,
    decision: &str,
    now: DateTime<Utc>,
) -> Result<PendingAction> {
    let status = match decision {
        "approve" => PendingActionStatus::Approved,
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
    .bind(id)
    .execute(&mut *tx)
    .await?;
    ensure!(updated.rows_affected() == 1, "这个待批准动作已经处理过了");
    let action = get_on(&mut tx, id).await?.context("待批准动作不存在")?;
    tx.commit().await?;
    Ok(action)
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
    sqlx::query(
        "UPDATE pending_actions SET result=?, status=CASE WHEN ? THEN 'failed' ELSE status END
         WHERE id=?",
    )
    .bind(result)
    .bind(i32::from(failed))
    .bind(id)
    .execute(&mut *tx)
    .await?;
    let action = get_on(&mut tx, id).await?.context("待批准动作不存在")?;
    tx.commit().await?;
    Ok(action)
}

/// A deleted or archived Todo must not leave an actionable card behind.
pub async fn expire_for_todo(store: &Store, todo_id: &str, reason: &str) -> Result<Vec<PendingAction>> {
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    let ids: Vec<String> = sqlx::query_scalar(
        "UPDATE pending_actions SET status='failed', result=?, resolved_at=?
         WHERE todo_id=? AND status='pending' RETURNING id",
    )
    .bind(reason)
    .bind(Utc::now().timestamp_millis())
    .bind(todo_id)
    .fetch_all(&mut *tx)
    .await?;
    let mut out = Vec::new();
    for id in ids {
        out.push(get_on(&mut tx, &id).await?.context("待批准动作不存在")?);
    }
    tx.commit().await?;
    Ok(out)
}

pub async fn expire_for_session(
    store: &Store,
    session_id: &str,
    reason: &str,
) -> Result<Vec<PendingAction>> {
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    let ids: Vec<String> = sqlx::query_scalar(
        "UPDATE pending_actions SET status='failed', result=?, resolved_at=?
         WHERE session_id=? AND status='pending' RETURNING id",
    )
    .bind(reason)
    .bind(Utc::now().timestamp_millis())
    .bind(session_id)
    .fetch_all(&mut *tx)
    .await?;
    let mut out = Vec::new();
    for id in ids {
        out.push(get_on(&mut tx, &id).await?.context("待批准动作不存在")?);
    }
    tx.commit().await?;
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Duration;

    async fn store() -> (Store, std::path::PathBuf) {
        let root = std::env::temp_dir().join(new_id());
        let store = Store::open(&root.join("db")).await.unwrap();
        (store, root)
    }

    #[tokio::test]
    async fn only_one_decision_wins_and_failure_stays_visible() {
        let (store, root) = store().await;
        let now = Utc::now();
        let action = request(
            &store,
            "s1",
            Some("t1"),
            "  合并 PR  ",
            "  改了 3 个文件  ",
            &ApprovalAction::TodoComplete,
            now,
        )
        .await
        .unwrap();
        assert_eq!(action.title, "合并 PR");
        assert_eq!(action.detail, "改了 3 个文件");
        let claimed = resolve(&store, &action.id, "approve", now).await.unwrap();
        assert_eq!(claimed.status, PendingActionStatus::Approved);
        assert!(resolve(&store, &action.id, "reject", now).await.is_err());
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
                &ApprovalAction::TodoComplete,
                now,
            )
            .await
            .unwrap();
        }
        assert!(request(
            &store,
            "s1",
            None,
            "超出上限",
            "说明",
            &ApprovalAction::TodoComplete,
            now
        )
        .await
        .is_err());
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
                &ApprovalAction::TodoComplete,
                now + Duration::seconds(index),
            )
            .await
            .unwrap();
        }
        assert!(request(
            &store,
            "s1",
            Some("t1"),
            "第四个",
            "说明",
            &ApprovalAction::TodoComplete,
            now
        )
        .await
        .is_err());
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
