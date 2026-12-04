//! A grant authorizes one projection of one Todo. Publications and decisions
//! are append-only and tied to an existing completion action and snapshot.
use crate::{actions, new_id, Store};
use agenta_protocol::{
    PendingAction, PendingActionStatus, PublishTodoReviewParams, Todo, TodoInviteParams,
    TodoReviewState, TodoShare, TodoShareStatus, TodoSharedReview, TodoStatus,
};
use anyhow::{ensure, Context, Result};
use chrono::{DateTime, TimeDelta, Utc};
use serde::Serialize;
use sha2::{Digest, Sha256};
use sqlx::{Row, SqliteConnection};

pub const COMPLETION_REQUIRED: &str = "此 Todo 启用了共同验收，请通过验收卡完成";
const REVIEW_REQUIRED: &str = "请先发布当前版本并取得协作者同意";
const STALE: &str = "验收版本已更新，请刷新后重试";

#[derive(Debug, thiserror::Error)]
#[error("邀请或共享访问已失效")]
pub struct AccessDenied;

pub async fn migrate(store: &Store) -> Result<()> {
    for sql in [
        "CREATE TABLE IF NOT EXISTS todo_shares (
            id TEXT PRIMARY KEY, todo_id TEXT NOT NULL,
            invite_hash BLOB NOT NULL, access_hash BLOB,
            reviewer INTEGER NOT NULL, collaborator_id TEXT,
            title TEXT NOT NULL, goal TEXT NOT NULL, criteria TEXT NOT NULL,
            criteria_revision TEXT, expires_at INTEGER NOT NULL,
            created_at INTEGER NOT NULL, accepted_at INTEGER, revoked_at INTEGER
        )",
        "CREATE INDEX IF NOT EXISTS todo_shares_todo ON todo_shares(todo_id)",
        "CREATE UNIQUE INDEX IF NOT EXISTS todo_shares_current ON todo_shares(todo_id)
            WHERE revoked_at IS NULL",
        "CREATE TABLE IF NOT EXISTS todo_review_publications (
            id TEXT PRIMARY KEY, share_id TEXT NOT NULL, action_id TEXT NOT NULL,
            evidence TEXT NOT NULL, created_at INTEGER NOT NULL
        )",
        "CREATE INDEX IF NOT EXISTS todo_review_publications_share
            ON todo_review_publications(share_id)",
        "CREATE TABLE IF NOT EXISTS todo_review_decisions (
            publication_id TEXT NOT NULL, actor_id TEXT NOT NULL,
            decision TEXT NOT NULL, feedback TEXT, created_at INTEGER NOT NULL,
            PRIMARY KEY(publication_id, actor_id)
        )",
    ] {
        sqlx::query(sql).execute(store.pool()).await?;
    }
    Ok(())
}

struct Grant {
    id: String,
    todo_id: String,
    reviewer: bool,
    collaborator_id: Option<String>,
    title: String,
    goal: String,
    criteria: String,
    criteria_revision: Option<String>,
    expires_at: i64,
    revoked: bool,
}

impl Grant {
    fn from_row(row: sqlx::sqlite::SqliteRow) -> Result<Self> {
        Ok(Self {
            id: row.try_get("id")?,
            todo_id: row.try_get("todo_id")?,
            reviewer: row.try_get("reviewer")?,
            collaborator_id: row.try_get("collaborator_id")?,
            title: row.try_get("title")?,
            goal: row.try_get("goal")?,
            criteria: row.try_get("criteria")?,
            criteria_revision: row.try_get("criteria_revision")?,
            expires_at: row.try_get("expires_at")?,
            revoked: row.try_get::<Option<i64>, _>("revoked_at")?.is_some(),
        })
    }

    fn active(&self, now: DateTime<Utc>) -> bool {
        !self.revoked && self.expires_at > now.timestamp_millis()
    }
}

struct Publication {
    id: String,
    action_id: String,
    evidence: String,
}

async fn publication(conn: &mut SqliteConnection, share_id: &str) -> Result<Option<Publication>> {
    let row: Option<(String, String, String)> = sqlx::query_as(
        "SELECT id,action_id,evidence FROM todo_review_publications
         WHERE share_id=? ORDER BY rowid DESC LIMIT 1",
    )
    .bind(share_id)
    .fetch_optional(conn)
    .await?;
    Ok(row.map(|(id, action_id, evidence)| Publication {
        id,
        action_id,
        evidence,
    }))
}

async fn current_grant(conn: &mut SqliteConnection, todo_id: &str) -> Result<Option<Grant>> {
    sqlx::query("SELECT * FROM todo_shares WHERE todo_id=? ORDER BY rowid DESC LIMIT 1")
        .bind(todo_id)
        .fetch_optional(conn)
        .await?
        .map(Grant::from_row)
        .transpose()
}

pub(crate) async fn required_on(conn: &mut SqliteConnection, todo_id: &str) -> Result<bool> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM todo_shares WHERE todo_id=? AND reviewer=1)",
    )
    .bind(todo_id)
    .fetch_one(conn)
    .await?)
}

fn secret() -> String {
    format!("{}{}", new_id(), new_id())
}

fn digest(secret: &str) -> Vec<u8> {
    Sha256::digest(secret.as_bytes()).to_vec()
}

async fn todo_on(conn: &mut SqliteConnection, id: &str) -> Result<Todo> {
    Store::get_todo_on(conn, id).await?.context(AccessDenied)
}

fn matches_criteria(action: &PendingAction, todo: &Todo) -> bool {
    action.completion_snapshot.as_ref().is_some_and(|snapshot| {
        snapshot.done_when_revision == todo.done_when_revision
            && snapshot.done_when == todo.done_when
            && snapshot.pull_requests == actions::completion_pull_requests(todo)
    })
}

async fn vote(
    conn: &mut SqliteConnection,
    publication_id: &str,
    actor_id: &str,
) -> Result<Option<(String, Option<String>)>> {
    Ok(sqlx::query_as(
        "SELECT decision,feedback FROM todo_review_decisions WHERE publication_id=? AND actor_id=?",
    )
    .bind(publication_id)
    .bind(actor_id)
    .fetch_optional(conn)
    .await?)
}

async fn record(
    conn: &mut SqliteConnection,
    publication_id: &str,
    actor_id: &str,
    decision: &str,
    feedback: Option<&str>,
    now: DateTime<Utc>,
) -> Result<()> {
    sqlx::query(
        "INSERT INTO todo_review_decisions(publication_id,actor_id,decision,feedback,created_at)
         VALUES(?,?,?,?,?)",
    )
    .bind(publication_id)
    .bind(actor_id)
    .bind(decision)
    .bind(feedback)
    .bind(now.timestamp_millis())
    .execute(conn)
    .await?;
    Ok(())
}

async fn review(
    conn: &mut SqliteConnection,
    grant: &Grant,
    todo: &Todo,
    latest: Option<&PendingAction>,
) -> Result<Option<TodoSharedReview>> {
    if !grant.reviewer {
        return Ok(None);
    }
    let mut review = TodoSharedReview {
        state: TodoReviewState::WaitingForSubmission,
        version: None,
        criteria: None,
        evidence: None,
        reviewer_id: grant.collaborator_id.clone(),
        feedback: None,
    };
    if let (Some(publication), Some(action)) = (publication(conn, &grant.id).await?, latest) {
        if publication.action_id == action.id && matches_criteria(action, todo) {
            let owner = vote(conn, &publication.id, "owner").await?;
            let reviewer = match &grant.collaborator_id {
                Some(id) => vote(conn, &publication.id, id).await?,
                None => None,
            };
            review.state = match (action.status, owner.as_ref(), reviewer.as_ref()) {
                (PendingActionStatus::Approved, Some(_), _) if todo.status == TodoStatus::Done => {
                    TodoReviewState::Completed
                }
                (PendingActionStatus::Rejected, Some(_), _) => TodoReviewState::Returned,
                (PendingActionStatus::Pending, _, Some((decision, _))) if decision == "approve" => {
                    TodoReviewState::Approved
                }
                (PendingActionStatus::Pending, _, Some(_)) => TodoReviewState::ChangesRequested,
                (PendingActionStatus::Pending, _, None) => TodoReviewState::WaitingForReviewer,
                _ => return Ok(Some(review)),
            };
            review.criteria = Some(todo.done_when.clone());
            review.version = Some(publication.id);
            review.evidence = Some(publication.evidence);
            review.feedback = reviewer.and_then(|(_, feedback)| feedback);
        }
    }
    Ok(Some(review))
}

async fn status_on(
    conn: &mut SqliteConnection,
    todo: &Todo,
    now: DateTime<Utc>,
) -> Result<TodoShareStatus> {
    let latest = actions::latest_completion_on(conn, &todo.id).await?;
    let share = match current_grant(conn, &todo.id).await? {
        Some(grant) => Some(TodoShare {
            id: grant.id.clone(),
            title: grant.title.clone(),
            goal: grant.goal.clone(),
            reviewer: grant.reviewer,
            accepted: grant.collaborator_id.is_some(),
            active: grant.active(now) && todo.status != TodoStatus::Archived,
            expires_at: DateTime::from_timestamp_millis(grant.expires_at).context(AccessDenied)?,
            review: review(conn, &grant, todo, latest.as_ref()).await?,
        }),
        None => None,
    };
    Ok(TodoShareStatus {
        review_required: required_on(conn, &todo.id).await?,
        latest_action_id: latest.map(|action| action.id),
        share,
    })
}

pub async fn status(store: &Store, todo_id: &str) -> Result<TodoShareStatus> {
    let mut tx = store.pool().begin().await?;
    let todo = todo_on(&mut tx, todo_id).await?;
    status_on(&mut tx, &todo, Utc::now()).await
}

pub async fn invite(
    store: &Store,
    params: TodoInviteParams,
) -> Result<(String, String, TodoShareStatus)> {
    let title = params.title.trim();
    let goal = params.goal.trim();
    ensure!(
        !title.is_empty() && title.chars().count() <= 200 && goal.chars().count() <= 4000,
        "请填写共享标题（最多 200 字）和目标（最多 4000 字）"
    );
    ensure!((1..=7).contains(&params.days), "邀请有效期须为 1 到 7 天");
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    let now = Utc::now();
    let todo = todo_on(&mut tx, &params.todo_id).await?;
    ensure!(todo.status.is_open(), "Todo 已经完成或归档");
    ensure!(params.criteria_revision == todo.done_when_revision, STALE);
    ensure!(
        params.reviewer || !required_on(&mut tx, &todo.id).await?,
        COMPLETION_REQUIRED
    );
    ensure!(
        !current_grant(&mut tx, &todo.id)
            .await?
            .is_some_and(|grant| grant.active(now)),
        "请先撤销当前共享"
    );
    revoke_on(&mut tx, &todo.id, None, now).await?;
    let id = new_id();
    let key = secret();
    sqlx::query(
        "INSERT INTO todo_shares(id,todo_id,invite_hash,reviewer,title,goal,criteria,
                               criteria_revision,expires_at,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
    )
    .bind(&id)
    .bind(&todo.id)
    .bind(digest(&key))
    .bind(params.reviewer)
    .bind(title)
    .bind(goal)
    .bind(&todo.done_when)
    .bind(&todo.done_when_revision)
    .bind((now + TimeDelta::days(i64::from(params.days))).timestamp_millis())
    .bind(now.timestamp_millis())
    .execute(&mut *tx)
    .await?;
    let status = status_on(&mut tx, &todo, now).await?;
    tx.commit().await?;
    Ok((id, key, status))
}

pub(crate) async fn revoke_on(
    conn: &mut SqliteConnection,
    todo_id: &str,
    share_id: Option<&str>,
    now: DateTime<Utc>,
) -> Result<()> {
    sqlx::query(
        "UPDATE todo_shares SET revoked_at=? WHERE todo_id=? AND revoked_at IS NULL
         AND (? IS NULL OR id=?)",
    )
    .bind(now.timestamp_millis())
    .bind(todo_id)
    .bind(share_id)
    .bind(share_id)
    .execute(conn)
    .await?;
    Ok(())
}

pub async fn revoke(store: &Store, todo_id: &str, share_id: &str) -> Result<TodoShareStatus> {
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    let now = Utc::now();
    let todo = todo_on(&mut tx, todo_id).await?;
    revoke_on(&mut tx, todo_id, Some(share_id), now).await?;
    let status = status_on(&mut tx, &todo, now).await?;
    tx.commit().await?;
    Ok(status)
}

pub async fn publish(
    store: &Store,
    params: PublishTodoReviewParams,
) -> Result<(TodoShareStatus, Option<(PendingAction, Todo)>)> {
    let evidence = params.evidence.trim();
    ensure!(
        !evidence.is_empty() && evidence.chars().count() <= 4000,
        "请填写共享验收证据（最多 4000 字）"
    );
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    let now = Utc::now();
    let mut todo = todo_on(&mut tx, &params.todo_id).await?;
    ensure!(
        todo.status.is_open() && !todo.done_when.trim().is_empty(),
        "请先填写完成标准"
    );
    ensure!(params.criteria_revision == todo.done_when_revision, STALE);
    let grant = current_grant(&mut tx, &todo.id)
        .await?
        .context(AccessDenied)?;
    ensure!(
        grant.id == params.share_id && grant.reviewer && grant.active(now),
        AccessDenied
    );
    let latest = actions::latest_completion_on(&mut tx, &todo.id).await?;
    ensure!(
        latest.as_ref().map(|action| &action.id) == params.latest_action_id.as_ref(),
        STALE
    );
    let previous = review(&mut tx, &grant, &todo, latest.as_ref()).await?;
    ensure!(
        previous.and_then(|review| review.version) == params.previous_version,
        STALE
    );
    let (action_id, created) = match latest {
        Some(action)
            if action.status == PendingActionStatus::Pending
                && matches_criteria(&action, &todo) =>
        {
            (action.id, None)
        }
        _ => {
            let action =
                actions::request_owner_completion_on(&mut tx, &mut todo, evidence, now).await?;
            (action.id.clone(), Some((action, todo.clone())))
        }
    };
    sqlx::query(
        "INSERT INTO todo_review_publications(id,share_id,action_id,evidence,created_at)
         VALUES(?,?,?,?,?)",
    )
    .bind(new_id())
    .bind(grant.id)
    .bind(action_id)
    .bind(evidence)
    .bind(now.timestamp_millis())
    .execute(&mut *tx)
    .await?;
    let status = status_on(&mut tx, &todo, now).await?;
    tx.commit().await?;
    Ok((status, created))
}

async fn authorized_grant(
    conn: &mut SqliteConnection,
    id: &str,
    access_key: &str,
    now: DateTime<Utc>,
) -> Result<(Grant, Todo)> {
    let row = sqlx::query(
        "SELECT * FROM todo_shares WHERE id=? AND access_hash=? AND revoked_at IS NULL AND expires_at>?",
    )
    .bind(id)
    .bind(digest(access_key))
    .bind(now.timestamp_millis())
    .fetch_optional(&mut *conn)
    .await?
    .context(AccessDenied)?;
    let grant = Grant::from_row(row)?;
    let todo = todo_on(conn, &grant.todo_id).await?;
    ensure!(todo.status != TodoStatus::Archived, AccessDenied);
    Ok((grant, todo))
}

pub async fn redeem(store: &Store, id: &str, invite_key: &str) -> Result<(String, String)> {
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    let now = Utc::now();
    let key = secret();
    let todo_id: String = sqlx::query_scalar(
        "UPDATE todo_shares SET access_hash=?,collaborator_id=?,accepted_at=?
         WHERE id=? AND invite_hash=? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at>?
         RETURNING todo_id",
    )
    .bind(digest(&key))
    .bind(new_id())
    .bind(now.timestamp_millis())
    .bind(id)
    .bind(digest(invite_key))
    .bind(now.timestamp_millis())
    .fetch_optional(&mut *tx)
    .await?
    .context(AccessDenied)?;
    ensure!(
        todo_on(&mut tx, &todo_id).await?.status != TodoStatus::Archived,
        AccessDenied
    );
    tx.commit().await?;
    Ok((key, todo_id))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedTodo {
    title: String,
    goal: String,
    progress: i32,
    criteria: Option<String>,
    completed: bool,
    review: Option<TodoSharedReview>,
}

pub async fn open(store: &Store, id: &str, key: &str) -> Result<SharedTodo> {
    let mut tx = store.pool().begin().await?;
    let (grant, todo) = authorized_grant(&mut tx, id, key, Utc::now()).await?;
    let latest = actions::latest_completion_on(&mut tx, &todo.id).await?;
    let review = review(&mut tx, &grant, &todo, latest.as_ref()).await?;
    let criteria = review
        .as_ref()
        .and_then(|review| review.criteria.clone())
        .or_else(|| {
            (grant.criteria_revision == todo.done_when_revision && grant.criteria == todo.done_when)
                .then_some(grant.criteria)
        });
    Ok(SharedTodo {
        title: grant.title,
        goal: grant.goal,
        criteria,
        progress: if todo.status == TodoStatus::Done {
            100
        } else {
            todo.progress_report
                .as_ref()
                .map_or(todo.progress, |report| report.percent)
        },
        completed: todo.status == TodoStatus::Done,
        review,
    })
}

pub async fn decide(
    store: &Store,
    id: &str,
    key: &str,
    version: &str,
    decision: &str,
    feedback: Option<&str>,
) -> Result<String> {
    let feedback = feedback.map(str::trim).filter(|text| !text.is_empty());
    ensure!(matches!(decision, "approve" | "changes"), "未知的评审决定");
    ensure!(
        feedback.is_none_or(|text| text.chars().count() <= 4000)
            && (decision != "changes" || feedback.is_some()),
        "请填写最多 4000 字的修改意见"
    );
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    let now = Utc::now();
    let (grant, todo) = authorized_grant(&mut tx, id, key, now).await?;
    ensure!(grant.reviewer && todo.status.is_open(), AccessDenied);
    let actor = grant.collaborator_id.as_deref().context(AccessDenied)?;
    let latest = actions::latest_completion_on(&mut tx, &todo.id).await?;
    let review = review(&mut tx, &grant, &todo, latest.as_ref())
        .await?
        .context(AccessDenied)?;
    ensure!(review.version.as_deref() == Some(version), STALE);
    if review.state != TodoReviewState::WaitingForReviewer {
        // A repeated identical request is safe after a lost response.
        ensure!(
            vote(&mut tx, version, actor).await?
                == Some((decision.to_owned(), feedback.map(str::to_owned))),
            "此版本已有评审决定"
        );
        return Ok(todo.id);
    }
    record(&mut tx, version, actor, decision, feedback, now).await?;
    tx.commit().await?;
    Ok(todo.id)
}

/// Called inside approval.resolve after claiming the action, before saving Done.
/// The same write transaction serializes this check with every grant and vote.
pub(crate) async fn resolve_on(
    conn: &mut SqliteConnection,
    todo: &Todo,
    action: &PendingAction,
    expected_version: Option<&str>,
    now: DateTime<Utc>,
) -> Result<bool> {
    if !required_on(conn, &todo.id).await? {
        return Ok(false);
    }
    let approved = action.status == PendingActionStatus::Approved;
    let grant = current_grant(conn, &todo.id)
        .await?
        .context(REVIEW_REQUIRED)?;
    let publication = publication(conn, &grant.id).await?;
    let latest = actions::latest_completion_on(conn, &todo.id).await?;
    let current = publication.filter(|entry| {
        entry.action_id == action.id
            && latest.as_ref().is_some_and(|latest| latest.id == action.id)
            && matches_criteria(action, todo)
    });
    if approved {
        ensure!(grant.active(now), REVIEW_REQUIRED);
        let version = current.as_ref().context(REVIEW_REQUIRED)?;
        ensure!(expected_version == Some(version.id.as_str()), STALE);
        let reviewer_id = grant.collaborator_id.as_deref().context(REVIEW_REQUIRED)?;
        let decision = vote(conn, &version.id, reviewer_id).await?;
        ensure!(
            decision.is_some_and(|(decision, _)| decision == "approve"),
            REVIEW_REQUIRED
        );
    }
    if !approved {
        ensure!(
            current.as_ref().map(|version| version.id.as_str()) == expected_version,
            STALE
        );
    }
    if let Some(version) = current {
        record(
            conn,
            &version.id,
            "owner",
            if approved { "approve" } else { "return" },
            None,
            now,
        )
        .await?;
    }
    Ok(approved)
}

#[cfg(test)]
mod tests;
