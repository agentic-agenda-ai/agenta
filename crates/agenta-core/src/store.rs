use agenta_protocol::{
    Agent, AppSettings, ApprovalReviewer, CodexAccount, CreateProjectParams, Group, Id, InboxItem,
    Membership, Project, RouterRole, Session, SessionEvent, SessionStatus, Todo, TodoStatus,
    Workspace,
};
use anyhow::{ensure, Context, Result};
use chrono::{DateTime, Utc};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions, SqliteSynchronous};
use sqlx::{Executor, Row, Sqlite, SqliteConnection, SqlitePool};
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;

pub mod lifecycle;
mod search;

// Memory references live in Markdown files now; `delete_session_checked`
// checks them separately so the frozen legacy SQLite rows cannot block
// session deletion forever.
const DELETE_SESSION_CHECKS: &str = "SELECT
    EXISTS(SELECT 1 FROM pending_actions WHERE session_id=?1 AND status='pending'),
    EXISTS(
        SELECT 1 FROM pending_actions WHERE session_id=?1
        UNION ALL SELECT 1 FROM routines WHERE json_extract(data,'$.originSessionId')=?1
        UNION ALL SELECT 1 FROM event_queue WHERE session_id=?1 OR origin_session_id=?1
            OR json_extract(payload,'$.sessionId')=?1
            OR json_extract(payload,'$.retrySessionId')=?1
        UNION ALL SELECT 1 FROM entities WHERE kind='todo'
            AND (json_extract(data,'$.progressReport.sessionId')=?1
                OR (json_extract(data,'$.source.kind')='agent'
                    AND json_extract(data,'$.source.detail')=?1))
    ),
    EXISTS(SELECT 1 FROM session_events AS event
        JOIN entities AS session ON session.kind='session' AND session.id=event.session_id
        WHERE event.session_id<>?1
            AND instr(event.data,'attachmentOwner') > 0
            AND json_extract(event.data,'$.data.attachmentOwner')=?1)";

/// SQLite-backed state store.
///
/// The protocol types are the source of truth. Each entity is stored as a JSON
/// document alongside a few indexed columns. This keeps the walking skeleton
/// small while still giving us durable state, an append-only event log, and
/// room to grow into normalized tables later.
#[derive(Clone)]
pub struct Store {
    pool: SqlitePool,
    /// Canonical parent directory of the SQLite database. Memory files live
    /// under `<home>/memory/`, which keeps tests and workspaces isolated.
    home: PathBuf,
    pub(crate) memory: Arc<crate::memory::MemoryState>,
}

pub struct CreateRequest {
    pub id: Id,
    pub fingerprint: String,
}

#[derive(Debug)]
pub enum CreateReplayError {
    Conflict,
    Missing,
}

impl std::fmt::Display for CreateReplayError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(match self {
            Self::Conflict => "同一请求 ID 已用于不同的创建参数",
            Self::Missing => "原创建记录已不可用，请核对创建结果",
        })
    }
}

impl std::error::Error for CreateReplayError {}

#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub struct SessionDeletionBlocked(pub &'static str);

// Older Todo rows used the default Agent as a prefill, so the stored id alone
// cannot tell us whether a nonmember was selected deliberately.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct StoredTodo<T> {
    #[serde(flatten)]
    todo: T,
    #[serde(default)]
    assignee_is_explicit: bool,
}

impl StoredTodo<Todo> {
    fn into_todo(self) -> Todo {
        Todo {
            assignee_is_explicit: self.assignee_is_explicit,
            ..self.todo
        }
    }
}

impl Store {
    pub async fn open(path: &Path) -> Result<Self> {
        let home = if path == Path::new(":memory:") {
            std::env::temp_dir().join(format!("agenta-memory-{}", crate::new_id()))
        } else {
            let parent = path
                .parent()
                .filter(|parent| !parent.as_os_str().is_empty())
                .unwrap_or_else(|| Path::new("."));
            tokio::fs::create_dir_all(parent)
                .await
                .with_context(|| format!("create data directory {}", parent.display()))?;
            tokio::fs::canonicalize(parent)
                .await
                .unwrap_or_else(|_| parent.to_path_buf())
        };
        let options = SqliteConnectOptions::from_str(&format!("sqlite://{}", path.display()))
            .with_context(|| format!("invalid sqlite path {}", path.display()))?
            .create_if_missing(true)
            .journal_mode(sqlx::sqlite::SqliteJournalMode::Wal)
            .busy_timeout(Duration::from_secs(10))
            .synchronous(SqliteSynchronous::Normal)
            .pragma("temp_store", "MEMORY")
            .pragma("cache_size", "-32000");
        let pool = SqlitePoolOptions::new()
            .max_connections(5)
            .connect_with(options)
            .await
            .with_context(|| format!("open sqlite {}", path.display()))?;
        let store = Self {
            pool,
            home,
            memory: Arc::new(crate::memory::MemoryState::default()),
        };
        store.migrate().await?;
        crate::memory::migrate(&store).await?;
        Ok(store)
    }

    pub fn pool(&self) -> &SqlitePool {
        &self.pool
    }

    pub fn home(&self) -> &Path {
        &self.home
    }

    async fn migrate(&self) -> Result<()> {
        let statements = [
            "CREATE TABLE IF NOT EXISTS entities (
                kind TEXT NOT NULL,
                id TEXT NOT NULL,
                data TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                PRIMARY KEY (kind, id)
            )",
            "CREATE INDEX IF NOT EXISTS idx_entities_kind ON entities(kind, updated_at DESC)",
            "CREATE TABLE IF NOT EXISTS create_requests (
                kind TEXT NOT NULL,
                request_id TEXT NOT NULL,
                fingerprint TEXT NOT NULL,
                entity_id TEXT NOT NULL,
                PRIMARY KEY (kind, request_id)
            )",
            "CREATE INDEX IF NOT EXISTS idx_entities_source_external ON entities(json_extract(data,'$.source.externalId'))
                WHERE kind IN ('inbox','todo') AND json_extract(data,'$.source.externalId') IS NOT NULL",
            "CREATE INDEX IF NOT EXISTS idx_session_todo ON entities(json_extract(data,'$.todoId'),updated_at DESC)
                WHERE kind='session'",
            "CREATE INDEX IF NOT EXISTS idx_todo_parent ON entities(json_extract(data,'$.parentId'))
                WHERE kind='todo'",
            crate::reminders::TODO_DUE_INDEX,
            crate::reminders::INBOX_SNOOZE_INDEX,
            "CREATE TABLE IF NOT EXISTS session_events (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                seq INTEGER NOT NULL,
                data TEXT NOT NULL,
                created_at TEXT NOT NULL,
                UNIQUE(session_id, seq)
            )",
            "CREATE INDEX IF NOT EXISTS idx_session_events ON session_events(session_id, seq)",
            // Keep marker lookups off the full transcript. Only candidate rows need JSON parsing.
            "CREATE INDEX IF NOT EXISTS idx_session_rewinds ON session_events(session_id, seq)
                WHERE instr(data, 'historyRewind') > 0",
            "CREATE INDEX IF NOT EXISTS idx_session_interactions ON session_events(session_id, seq)
                WHERE json_extract(data,'$.kind') IN ('question_requested','question_resolved',
                 'turn_completed','turn_started') OR instr(data,'historyRewind')>0
                 OR instr(data,'daemonRestart')>0",
            search::SEARCH_MESSAGES_TABLE,
            search::SEARCH_QUESTION_TRIGGER,
            search::SEARCH_MESSAGES_CREATED_INDEX,
            search::SEARCH_MESSAGES_TRIGGER,
            "CREATE TABLE IF NOT EXISTS session_artifacts (
                session_id TEXT NOT NULL, todo_id TEXT, source TEXT NOT NULL, path TEXT NOT NULL,
                role TEXT NOT NULL, title TEXT, pinned INTEGER NOT NULL DEFAULT 0,
                first_seen_seq INTEGER NOT NULL DEFAULT 0, last_seen_seq INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
                PRIMARY KEY(session_id,source,path)
            )",
            "CREATE INDEX IF NOT EXISTS idx_session_artifacts_todo
                ON session_artifacts(todo_id,pinned DESC,updated_at DESC)",
            "CREATE TABLE IF NOT EXISTS session_artifact_registrations (
                session_id TEXT NOT NULL, seq INTEGER NOT NULL, path TEXT NOT NULL,
                title TEXT, created_at TEXT NOT NULL, PRIMARY KEY(session_id,seq,path)
            )",
            "CREATE TABLE IF NOT EXISTS session_artifact_index_state (
                session_id TEXT PRIMARY KEY, indexed_seq INTEGER NOT NULL DEFAULT 0
            )",
            "CREATE TABLE IF NOT EXISTS kv (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )",
            "CREATE TABLE IF NOT EXISTS meta (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            )",
            "CREATE TABLE IF NOT EXISTS routines (
                id TEXT PRIMARY KEY, next_at INTEGER, data TEXT NOT NULL, failures INTEGER NOT NULL DEFAULT 0
            )",
            "CREATE INDEX IF NOT EXISTS idx_routines_next ON routines(next_at) WHERE next_at IS NOT NULL",
            "CREATE TABLE IF NOT EXISTS event_queue (
                key TEXT PRIMARY KEY, target TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL,
                state TEXT NOT NULL DEFAULT 'ready', available_at INTEGER NOT NULL DEFAULT 0,
                lease TEXT, lease_until INTEGER, attempts INTEGER NOT NULL DEFAULT 0,
                dispatched_at INTEGER, session_id TEXT, outcome TEXT, error TEXT
            )",
            "CREATE INDEX IF NOT EXISTS idx_queue_ready ON event_queue(state, available_at)",
            "CREATE INDEX IF NOT EXISTS idx_queue_target ON event_queue(target, state)",
            "CREATE INDEX IF NOT EXISTS idx_queue_session ON event_queue(session_id) WHERE session_id IS NOT NULL",
            "CREATE INDEX IF NOT EXISTS idx_queue_active ON event_queue(session_id) WHERE outcome='running'",
            "CREATE INDEX IF NOT EXISTS idx_queue_runs ON event_queue(dispatched_at) WHERE dispatched_at IS NOT NULL",
            "CREATE TABLE IF NOT EXISTS memories (
                id TEXT PRIMARY KEY, scope TEXT NOT NULL, scope_id TEXT NOT NULL,
                content TEXT NOT NULL, source_session_id TEXT,
                created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
            )",
            "CREATE INDEX IF NOT EXISTS idx_memories_scope ON memories(scope, scope_id, updated_at DESC)",
            "CREATE TABLE IF NOT EXISTS pending_actions (
                id TEXT PRIMARY KEY, session_id TEXT NOT NULL, todo_id TEXT,
                title TEXT NOT NULL, detail TEXT NOT NULL, action TEXT NOT NULL,
                status TEXT NOT NULL, result TEXT,
                created_at INTEGER NOT NULL, resolved_at INTEGER
            )",
            "CREATE INDEX IF NOT EXISTS idx_actions_pending ON pending_actions(status, created_at)",
            "CREATE INDEX IF NOT EXISTS idx_actions_todo ON pending_actions(todo_id, status)",
            "CREATE TABLE IF NOT EXISTS lark_result_starts (
                todo_id TEXT PRIMARY KEY, bot_agent_id TEXT NOT NULL, binding TEXT NOT NULL,
                message_id TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0
            )",
            "CREATE INDEX IF NOT EXISTS idx_lark_result_bot ON lark_result_starts(bot_agent_id)
                WHERE revoked=0",
            "CREATE TABLE IF NOT EXISTS deliveries (
                id TEXT PRIMARY KEY, destination TEXT NOT NULL, target TEXT NOT NULL,
                kind TEXT NOT NULL, payload TEXT NOT NULL, idempotency_key TEXT NOT NULL UNIQUE,
                state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
                next_at INTEGER NOT NULL DEFAULT 0, last_error TEXT, result TEXT,
                created_at INTEGER NOT NULL, sent_at INTEGER
            )",
            "CREATE INDEX IF NOT EXISTS idx_deliveries_due ON deliveries(state, next_at)",
        ];
        for statement in statements {
            sqlx::query(statement)
                .execute(&self.pool)
                .await
                .with_context(|| format!("migration failed: {statement}"))?;
        }
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        // Building the partial attachment index scans the entire event log. A
        // fresh database can afford it inline and has nothing to backfill into
        // the search projection; existing databases defer both to the
        // background starter so cold start stays responsive.
        let has_events: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM session_events)")
            .fetch_one(&mut *tx)
            .await?;
        if !has_events {
            sqlx::query(search::ATTACHMENT_OWNER_INDEX)
                .execute(&mut *tx)
                .await
                .with_context(|| format!("migration failed: {}", search::ATTACHMENT_OWNER_INDEX))?;
            sqlx::query("INSERT OR IGNORE INTO meta (key, value) VALUES (?, '1')")
                .bind(search::BACKFILLED_META_KEY)
                .execute(&mut *tx)
                .await?;
        }
        for (name, definition) in [
            ("completion_snapshot", "TEXT"),
            ("auto_authorized", "INTEGER NOT NULL DEFAULT 0"),
            ("chief_review", "TEXT"),
            ("question_wait_until", "INTEGER"),
        ] {
            let exists: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM pragma_table_info('pending_actions') WHERE name=?)",
            )
            .bind(name)
            .fetch_one(&mut *tx)
            .await?;
            if !exists {
                sqlx::query(&format!(
                    "ALTER TABLE pending_actions ADD COLUMN {name} {definition}"
                ))
                .execute(&mut *tx)
                .await?;
            }
        }
        crate::projects::migrate_on(&mut tx).await?;
        // Existing idle sessions can have a completed turn in their audit log
        // even after the unread flag has been cleared.
        sqlx::query(
            "UPDATE entities AS session SET data=json_set(data, '$.lastTurnOutcome', (
                SELECT CASE
                    WHEN json_extract(e.data,'$.kind')='turn_completed'
                         AND COALESCE(json_extract(e.data,'$.data.waitingQuestion'),0)=0 THEN
                        CASE json_extract(e.data,'$.status')
                            WHEN 'completed' THEN 'completed'
                            WHEN 'end_turn' THEN 'completed'
                            WHEN 'failed' THEN 'failed'
                            WHEN 'interrupted' THEN 'interrupted'
                            WHEN 'cancelled' THEN 'interrupted'
                        END
                END
                FROM session_events e WHERE e.session_id=session.id
                    AND (json_extract(e.data,'$.kind') IN ('user_message','turn_started')
                         OR (json_extract(e.data,'$.kind')='turn_completed'
                             AND COALESCE(json_extract(e.data,'$.data.superseded'),0)=0))
                ORDER BY e.seq DESC LIMIT 1
            )) WHERE kind='session' AND json_extract(data,'$.status')='waiting_input'
                AND json_type(data,'$.lastTurnOutcome') IS NULL",
        )
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        crate::automation::migrate(self).await?;
        crate::collaboration::migrate(self).await?;
        crate::spaces::migrate(self).await?;
        Ok(())
    }

    // -- generic entity helpers ------------------------------------------------

    async fn put<T: Serialize>(&self, kind: &str, id: &str, value: &T) -> Result<()> {
        Self::put_on(&self.pool, kind, id, value).await
    }

    pub(crate) async fn put_on<'e, T: Serialize>(
        executor: impl Executor<'e, Database = Sqlite>,
        kind: &str,
        id: &str,
        value: &T,
    ) -> Result<()> {
        let data = serde_json::to_string(value)?;
        let now = Utc::now().to_rfc3339();
        sqlx::query(
            "INSERT INTO entities (kind, id, data, updated_at) VALUES (?, ?, ?, ?)
             ON CONFLICT(kind, id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at",
        )
        .bind(kind)
        .bind(id)
        .bind(data)
        .bind(now)
        .execute(executor)
        .await?;
        Ok(())
    }

    async fn list<T: DeserializeOwned>(&self, kind: &str) -> Result<Vec<T>> {
        let rows = sqlx::query("SELECT data FROM entities WHERE kind = ? ORDER BY updated_at DESC")
            .bind(kind)
            .fetch_all(&self.pool)
            .await?;
        let mut out = Vec::with_capacity(rows.len());
        for row in rows {
            let data: String = row.try_get("data")?;
            out.push(serde_json::from_str(&data)?);
        }
        Ok(out)
    }

    async fn get<T: DeserializeOwned>(&self, kind: &str, id: &str) -> Result<Option<T>> {
        Self::get_on(&self.pool, kind, id).await
    }

    pub(crate) async fn get_on<'e, T: DeserializeOwned>(
        executor: impl Executor<'e, Database = Sqlite>,
        kind: &str,
        id: &str,
    ) -> Result<Option<T>> {
        let row = sqlx::query("SELECT data FROM entities WHERE kind = ? AND id = ?")
            .bind(kind)
            .bind(id)
            .fetch_optional(executor)
            .await?;
        match row {
            Some(row) => {
                let data: String = row.try_get("data")?;
                Ok(Some(serde_json::from_str(&data)?))
            }
            None => Ok(None),
        }
    }

    async fn delete(&self, kind: &str, id: &str) -> Result<bool> {
        let result = sqlx::query("DELETE FROM entities WHERE kind = ? AND id = ?")
            .bind(kind)
            .bind(id)
            .execute(&self.pool)
            .await?;
        Ok(result.rows_affected() > 0)
    }

    pub async fn replay_create<T: DeserializeOwned>(
        &self,
        kind: &str,
        request: &CreateRequest,
    ) -> Result<Option<T>> {
        // Keep the request after deletion so a late retry cannot resurrect the object.
        let receipt: Option<(String, Option<String>)> = sqlx::query_as(
            "SELECT r.fingerprint, e.data FROM create_requests r
             LEFT JOIN entities e ON e.kind = r.kind AND e.id = r.entity_id
             WHERE r.kind = ? AND r.request_id = ?",
        )
        .bind(kind)
        .bind(&request.id)
        .fetch_optional(&self.pool)
        .await?;
        let Some((fingerprint, data)) = receipt else {
            return Ok(None);
        };
        ensure!(fingerprint == request.fingerprint, CreateReplayError::Conflict);
        let data = data.ok_or(CreateReplayError::Missing)?;
        Ok(Some(serde_json::from_str(&data)?))
    }

    /// True only for the writer that committed both the request and the entity.
    pub async fn save_created<T: Serialize>(
        &self,
        kind: &str,
        request: &CreateRequest,
        id: &str,
        value: &T,
    ) -> Result<bool> {
        let mut tx = self.pool.begin().await?;
        let inserted = Self::reserve_creation(&mut tx, kind, request, id).await?;
        if inserted {
            Self::put_on(&mut *tx, kind, id, value).await?;
        }
        tx.commit().await?;
        Ok(inserted)
    }

    // -- settings & kv ---------------------------------------------------------

    pub async fn settings(&self, home: &str) -> Result<AppSettings> {
        match self.kv_get("settings").await? {
            Some(value) => Ok(serde_json::from_str(&value)?),
            None => {
                let settings = AppSettings {
                    agenta_home: home.to_string(),
                    ..Default::default()
                };
                self.save_settings(&settings).await?;
                Ok(settings)
            }
        }
    }

    pub async fn save_settings(&self, settings: &AppSettings) -> Result<()> {
        self.kv_set("settings", &serde_json::to_string(settings)?)
            .await
    }

    pub async fn save_settings_with_limit_change(&self, settings: &AppSettings) -> Result<()> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        Self::kv_set_on(&mut *tx, "settings", &serde_json::to_string(settings)?).await?;
        crate::automation::recheck_limit_waits(&mut tx).await?;
        tx.commit().await?;
        Ok(())
    }

    pub async fn router(&self) -> Result<Option<RouterRole>> {
        match self.kv_get("router").await? {
            Some(value) => Ok(Some(serde_json::from_str(&value)?)),
            None => Ok(None),
        }
    }

    pub async fn save_router(&self, router: &RouterRole) -> Result<()> {
        self.kv_set("router", &serde_json::to_string(router)?).await
    }

    pub async fn kv_get(&self, key: &str) -> Result<Option<String>> {
        let row = sqlx::query("SELECT value FROM kv WHERE key = ?")
            .bind(key)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.map(|row| row.get::<String, _>("value")))
    }

    pub async fn kv_set(&self, key: &str, value: &str) -> Result<()> {
        Self::kv_set_on(&self.pool, key, value).await
    }

    async fn kv_set_on<'e>(executor: impl Executor<'e, Database = Sqlite>, key: &str, value: &str) -> Result<()> {
        sqlx::query(
            "INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        )
        .bind(key)
        .bind(value)
        .bind(Utc::now().to_rfc3339())
        .execute(executor)
        .await?;
        Ok(())
    }

    // -- agents ---------------------------------------------------------------

    pub async fn list_codex_accounts(&self) -> Result<Vec<CodexAccount>> {
        self.list("codex_account").await
    }

    pub async fn codex_account(&self, id: &str) -> Result<Option<CodexAccount>> {
        self.get("codex_account", id).await
    }

    pub async fn save_codex_account(&self, account: &CodexAccount) -> Result<()> {
        self.put("codex_account", &account.id, account).await
    }

    pub async fn remove_codex_account(&self, id: &str) -> Result<bool> {
        let deleted = sqlx::query(
            "DELETE FROM entities WHERE kind='codex_account' AND id=?
             AND NOT EXISTS (SELECT 1 FROM entities WHERE kind IN ('agent','session')
                             AND json_extract(data,'$.codexAccountId')=?)",
        )
        .bind(id)
        .bind(id)
        .execute(&self.pool)
        .await?;
        Ok(deleted.rows_affected() == 1)
    }

    pub async fn list_agents(&self) -> Result<Vec<Agent>> {
        self.list("agent").await
    }

    pub async fn get_agent(&self, id: &str) -> Result<Option<Agent>> {
        self.get("agent", id).await
    }

    pub async fn save_agent(&self, agent: &Agent) -> Result<()> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        Self::put_on(&mut *tx, "agent", &agent.id, agent).await?;
        crate::lark_results::revoke_changed_on(&mut tx, &agent.id, agent.bot.as_ref()).await?;
        tx.commit().await?;
        Ok(())
    }

    // -- groups & memberships --------------------------------------------------

    pub async fn list_groups(&self) -> Result<Vec<Group>> {
        self.list("group").await
    }

    pub async fn get_group(&self, id: &str) -> Result<Option<Group>> {
        self.get("group", id).await
    }

    pub async fn save_group(&self, group: &Group) -> Result<()> {
        self.put("group", &group.id, group).await
    }

    /// All group edits use the same atomic write, including the full editor.
    pub async fn save_roster(&self, group: &Group, members: &[Membership], removed: &[String]) -> Result<()> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        Self::put_on(&mut *tx, "group", &group.id, group).await?;
        for id in removed {
            sqlx::query("DELETE FROM entities WHERE kind='membership' AND id=? AND json_extract(data,'$.groupId')=?")
                .bind(id).bind(&group.id).execute(&mut *tx).await?;
        }
        for member in members {
            anyhow::ensure!(member.group_id == group.id, "小组成员归属错误");
            Self::put_on(&mut *tx, "membership", &member.id, member).await?;
        }
        tx.commit().await?;
        Ok(())
    }

    pub async fn list_memberships(&self) -> Result<Vec<Membership>> {
        self.list("membership").await
    }

    pub async fn save_membership(&self, membership: &Membership) -> Result<()> {
        self.put("membership", &membership.id, membership).await
    }

    pub async fn delete_membership(&self, id: &str) -> Result<()> {
        self.delete("membership", id).await?;
        Ok(())
    }

    // -- workspaces ------------------------------------------------------------

    pub async fn list_workspaces(&self) -> Result<Vec<Workspace>> {
        self.list("workspace").await
    }

    pub async fn get_workspace(&self, id: &str) -> Result<Option<Workspace>> {
        self.get("workspace", id).await
    }

    pub async fn find_workspace_by_path(&self, path: &str) -> Result<Option<Workspace>> {
        Ok(self
            .list_workspaces()
            .await?
            .into_iter()
            .find(|workspace| workspace.path == path))
    }

    pub async fn save_workspace(&self, workspace: &Workspace) -> Result<()> {
        self.put("workspace", &workspace.id, workspace).await
    }

    pub async fn register_workspace(&self, workspace: &Workspace) -> Result<Workspace> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let workspace = Self::register_workspace_on(&mut tx, workspace).await?;
        tx.commit().await?;
        Ok(workspace)
    }

    async fn register_workspace_on(
        conn: &mut SqliteConnection,
        workspace: &Workspace,
    ) -> Result<Workspace> {
        // Re-adding an existing workspace must preserve its saved preferences.
        let data: Option<String> = sqlx::query_scalar(
            "SELECT data FROM entities WHERE kind = 'workspace'
             AND (id = ? OR json_extract(data, '$.path') = ?)
             ORDER BY (id = ?) DESC, updated_at DESC LIMIT 1",
        )
        .bind(&workspace.id)
        .bind(&workspace.path)
        .bind(&workspace.id)
        .fetch_optional(&mut *conn)
        .await?;
        if let Some(data) = data {
            return Ok(serde_json::from_str(&data)?);
        }
        Self::put_on(conn, "workspace", &workspace.id, workspace).await?;
        Ok(workspace.clone())
    }

    pub async fn set_workspace_default_group(
        &self,
        workspace_id: &str,
        group_id: Option<&str>,
    ) -> Result<Option<Workspace>> {
        let data: Option<String> = sqlx::query_scalar(
            "UPDATE entities
             SET data = json_set(data, '$.defaultGroupId', ?), updated_at = ?
             WHERE kind = 'workspace' AND id = ? RETURNING data",
        )
        .bind(group_id)
        .bind(Utc::now().to_rfc3339())
        .bind(workspace_id)
        .fetch_optional(&self.pool)
        .await?;
        data.map(|data| serde_json::from_str(&data))
            .transpose()
            .context("decode updated workspace")
    }

    pub async fn delete_workspace(&self, id: &str) -> Result<()> {
        self.delete_project_reference("workspace", id, "$.workspaceId").await
    }

    async fn delete_project_reference(&self, kind: &str, id: &str, path: &str) -> Result<()> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        sqlx::query("DELETE FROM entities WHERE kind = ? AND id = ?")
            .bind(kind)
            .bind(id)
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            "UPDATE entities SET data = json_remove(data, ?)
             WHERE kind = 'project' AND json_extract(data, ?) = ?",
        )
        .bind(path)
        .bind(path)
        .bind(id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    pub async fn list_projects(&self) -> Result<Vec<Project>> {
        self.list("project").await
    }

    pub async fn get_project(&self, id: &str) -> Result<Option<Project>> {
        self.get("project", id).await
    }

    // -- todos -----------------------------------------------------------------

    pub async fn list_todos(&self) -> Result<Vec<Todo>> {
        Ok(self
            .list::<StoredTodo<Todo>>("todo")
            .await?
            .into_iter()
            .map(StoredTodo::into_todo)
            .collect())
    }

    pub async fn get_todo(&self, id: &str) -> Result<Option<Todo>> {
        Self::get_todo_on(&self.pool, id).await
    }

    pub(crate) async fn get_todo_on<'e>(
        executor: impl Executor<'e, Database = Sqlite>,
        id: &str,
    ) -> Result<Option<Todo>> {
        Ok(Self::get_on::<StoredTodo<Todo>>(executor, "todo", id)
            .await?
            .map(StoredTodo::into_todo))
    }

    pub async fn save_todo(&self, todo: &Todo) -> Result<()> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        Self::save_todo_on(&mut tx, todo).await?;
        tx.commit().await?;
        Ok(())
    }

    pub async fn save_todo_on(conn: &mut SqliteConnection, todo: &Todo) -> Result<()> {
        let mut normalized;
        let todo = if todo.project_id.is_some() {
            todo
        } else {
            normalized = todo.clone();
            crate::projects::assign_legacy_on(conn, &mut normalized).await?;
            &normalized
        };
        let stored = StoredTodo { todo, assignee_is_explicit: todo.assignee_is_explicit };
        Self::put_on(conn, "todo", &todo.id, &stored).await
    }

    pub(crate) async fn reserve_creation(conn: &mut SqliteConnection, kind: &str, request: &CreateRequest, id: &str) -> Result<bool> {
        let result = sqlx::query(
            "INSERT INTO create_requests (kind, request_id, fingerprint, entity_id)
             VALUES (?, ?, ?, ?) ON CONFLICT(kind, request_id) DO NOTHING",
        )
        .bind(kind)
        .bind(&request.id)
        .bind(&request.fingerprint)
        .bind(id)
        .execute(conn)
        .await?;
        Ok(result.rows_affected() == 1)
    }

    pub async fn mark_todo_started(&self, id: &str) -> Result<Option<Todo>> {
        let now = Utc::now().to_rfc3339();
        let data: Option<String> = sqlx::query_scalar(
            "UPDATE entities
             SET data = json_set(data, '$.status', 'in_progress', '$.updatedAt', ?), updated_at = ?
             WHERE kind = 'todo' AND id = ?
               AND json_extract(data, '$.status') IN ('unscheduled', 'ready')
             RETURNING data",
        )
        .bind(&now)
        .bind(&now)
        .bind(id)
        .fetch_optional(&self.pool)
        .await?;
        data.map(|data| {
            serde_json::from_str::<StoredTodo<Todo>>(&data).map(StoredTodo::into_todo)
        })
        .transpose()
        .context("decode started todo")
    }

    pub async fn mark_todo_completion_read(
        &self,
        id: &str,
        completed_at: DateTime<Utc>,
    ) -> Result<Option<Todo>> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let todo = Self::get_todo_on(&mut *tx, id).await?;
        let updated = if let Some(mut todo) = todo.filter(|todo| {
            todo.status == TodoStatus::Done
                && todo.completion_unread
                && todo.completed_at == Some(completed_at)
        }) {
            todo.completion_unread = false;
            Self::save_todo_on(&mut tx, &todo).await?;
            Some(todo)
        } else {
            None
        };
        tx.commit().await?;
        Ok(updated)
    }

    pub async fn delete_todo(&self, id: &str) -> Result<bool> {
        let deleted = self.delete("todo", id).await?;
        if deleted && crate::memory::scope_id_is_safe(id) {
            crate::memory::delete_for_scope(self, agenta_protocol::MemoryScope::Todo, id)
                .await?;
        }
        Ok(deleted)
    }

    // -- sessions --------------------------------------------------------------

    pub async fn list_sessions(&self) -> Result<Vec<Session>> {
        self.list("session").await
    }

    pub async fn sessions_for_todo(&self, id: &str) -> Result<Vec<Session>> {
        let rows: Vec<String> = sqlx::query_scalar("SELECT data FROM entities WHERE kind='session'
            AND json_extract(data,'$.todoId')=? ORDER BY updated_at DESC, id")
            .bind(id).fetch_all(&self.pool).await?;
        rows.iter().map(|data| Ok(serde_json::from_str(data)?)).collect()
    }

    pub async fn get_session(&self, id: &str) -> Result<Option<Session>> {
        self.get("session", id).await
    }

    pub async fn save_session(&self, session: &Session) -> Result<()> {
        self.put("session", &session.id, session).await
    }

    pub async fn session_approval_reviewer(&self, session: &Session) -> Result<ApprovalReviewer> {
        if let Some(preset) = session
            .codex_options
            .as_ref()
            .and_then(|options| options.permission_preset)
        {
            return Ok(preset.reviewer());
        }
        match self
            .kv_get(&session_approval_reviewer_key(&session.id))
            .await?
        {
            Some(value) => Ok(serde_json::from_str(&value)?),
            None => Ok(session.default_approval_reviewer),
        }
    }

    /// Returns false when the session cannot carry an override: only an
    /// unarchived Codex session has an approval flow to configure.
    pub async fn set_session_approval_reviewer(
        &self,
        id: &str,
        reviewer: ApprovalReviewer,
    ) -> Result<bool> {
        // Keep the override outside the session snapshot: runtime event writes
        // save the session too, and would otherwise restore an older value.
        let result = sqlx::query(
            "INSERT INTO kv (key, value, updated_at)
             SELECT ?, ?, ? WHERE EXISTS (
               SELECT 1 FROM entities WHERE kind = 'session' AND id = ?
                 AND json_extract(data, '$.runtime') = 'codex'
                 AND json_extract(data, '$.status') <> 'archived'
             )
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        )
        .bind(session_approval_reviewer_key(id))
        .bind(serde_json::to_string(&reviewer)?)
        .bind(Utc::now().to_rfc3339())
        .bind(id)
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected() > 0)
    }

    pub async fn conversation_queue<T: DeserializeOwned>(&self, id: &str) -> Result<Option<T>> {
        self.get("conversation_queue", id).await
    }

    pub async fn conversation_queue_on<T: DeserializeOwned>(
        conn: &mut SqliteConnection,
        id: &str,
    ) -> Result<Option<T>> {
        Self::get_on(conn, "conversation_queue", id).await
    }

    pub async fn save_conversation_queue_on<T: Serialize>(
        conn: &mut SqliteConnection,
        id: &str,
        queue: &T,
    ) -> Result<()> {
        Self::put_on(conn, "conversation_queue", id, queue).await
    }

    pub async fn save_conversation_queue<T: Serialize>(&self, id: &str, queue: &T) -> Result<()> {
        self.put("conversation_queue", id, queue).await
    }

    pub async fn remove_conversation_queue(&self, id: &str) -> Result<()> {
        self.delete("conversation_queue", id).await?;
        Ok(())
    }

    pub async fn attach_scratch_workspace(
        &self,
        checked_session: &Session,
        candidate: &Workspace,
    ) -> Result<(Workspace, Session, Option<Todo>)> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let session: Session = Self::get_on(&mut *tx, "session", &checked_session.id)
            .await?
            .context("会话不存在")?;
        ensure!(
            session.worktree_path == checked_session.worktree_path && session.branch.is_none(),
            "会话工作目录已变更"
        );
        let result = Self::attach_scratch_workspace_on(&mut tx, session, candidate).await?;
        tx.commit().await?;
        Ok(result)
    }

    async fn attach_scratch_workspace_on(
        conn: &mut SqliteConnection,
        mut session: Session,
        candidate: &Workspace,
    ) -> Result<(Workspace, Session, Option<Todo>)> {
        ensure!(session.status != SessionStatus::Archived, "会话已归档");

        let workspace = if let Some(id) = session.workspace_id.as_deref() {
            Self::get_on(&mut *conn, "workspace", id)
                .await?
                .context("会话原有工作区不存在")?
        } else {
            Self::register_workspace_on(conn, candidate).await?
        };
        ensure!(
            workspace.path == candidate.path,
            "会话已关联其他目录的工作区"
        );

        let parent = match session.todo_id.as_deref() {
            Some(id) => Self::get_on::<StoredTodo<Todo>>(&mut *conn, "todo", id)
                .await?
                .map(StoredTodo::into_todo),
            None => None,
        };
        let mut todo = parent.filter(|todo| todo.workspace_ids.is_empty());
        let todo_group = todo.as_ref().and_then(|todo| todo.group_id.as_deref());
        for group_id in [session.group_id.as_deref(), todo_group]
            .into_iter()
            .flatten()
        {
            let group: Group = Self::get_on(&mut *conn, "group", group_id)
                .await?
                .context("会话或 Todo 所属小组不存在")?;
            ensure!(
                group.allows_workspace(&workspace.id),
                "小组「{}」的工作区白名单未授权此目录",
                group.name
            );
        }

        let now = Utc::now();
        if session.workspace_id.is_none() {
            session.workspace_id = Some(workspace.id.clone());
            session.updated_at = now;
            Self::put_on(&mut *conn, "session", &session.id, &session).await?;
        }
        if let Some(todo) = todo.as_mut() {
            todo.workspace_ids.push(workspace.id.clone());
            todo.temporary_workspace = false;
            todo.updated_at = now;
            Self::save_todo_on(conn, todo).await?;
        }
        Ok((workspace, session, todo))
    }

    pub async fn promote_session_project(
        &self,
        checked_session: &Session,
        scratch: Option<&Workspace>,
        name: String,
    ) -> Result<Project> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let session: Session = Self::get_on(&mut *tx, "session", &checked_session.id)
            .await?
            .context("会话不存在")?;
        ensure!(
            session.updated_at == checked_session.updated_at,
            "会话已变更，请刷新后重试"
        );
        ensure!(session.todo_id.is_none(), "此会话已关联 Todo");
        ensure!(session.status != SessionStatus::Archived, "会话已归档");
        let workspace_id = if let Some(candidate) = scratch {
            let (workspace, _, _) =
                Self::attach_scratch_workspace_on(&mut tx, session, candidate).await?;
            workspace.id
        } else {
            session.workspace_id.context("会话没有执行目录")?
        };
        // A workspace may host multiple projects. Retry the promotion of this
        // session without picking or renaming an unrelated project.
        let id = format!("session:{}", checked_session.id);
        let project = if let Some(project) = Self::get_on::<Project>(&mut *tx, "project", &id).await?
        {
            ensure!(
                !project.archived && project.workspace_id.as_deref() == Some(workspace_id.as_str()),
                "此前创建的项目已归档或已更换执行目录"
            );
            project
        } else {
            crate::projects::create_on(
                &mut tx,
                id,
                CreateProjectParams {
                    name,
                    workspace_id: Some(workspace_id),
                    default_group_id: None,
                    default_agent_id: None,
                    default_checkout_mode: None,
                },
            )
            .await?
        };
        tx.commit().await?;
        Ok(project)
    }

    pub async fn delete_independent_session(&self, id: &str) -> Result<()> {
        self.delete_session_checked(id).await
    }

    pub async fn delete_session_checked(&self, id: &str) -> Result<()> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let session: Session = Self::get_on(&mut *tx, "session", id)
            .await?
            .context("会话不存在")?;
        ensure!(
            session.pending_approval.is_none() && session.status != SessionStatus::WaitingApproval,
            SessionDeletionBlocked("请先处理会话的待审批请求")
        );
        ensure!(
            session.turn_id.is_none()
                && !matches!(session.status, SessionStatus::Starting | SessionStatus::Running),
            SessionDeletionBlocked("请先停止会话并结束当前回合")
        );

        // Evidence can still refer to a session after its original Todo is deleted.
        let (pending, evidence, attachment_references): (bool, bool, bool) =
            sqlx::query_as(DELETE_SESSION_CHECKS)
                .bind(id)
                .fetch_one(&mut *tx)
                .await?;
        ensure!(!pending, SessionDeletionBlocked("此会话仍有待批准动作"));
        let memory_reference = crate::memory::referenced_by_session(self, id).await?;
        ensure!(
            !evidence && !memory_reference,
            SessionDeletionBlocked("此会话被审批、记忆或 Todo 执行记录引用")
        );
        ensure!(
            !attachment_references,
            SessionDeletionBlocked("其他会话仍引用此会话的附件")
        );

        Self::delete_session_on(&mut tx, id).await?;
        tx.commit().await?;
        Ok(())
    }

    pub async fn delete_session(&self, id: &str) -> Result<()> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        Self::delete_session_on(&mut tx, id).await?;
        tx.commit().await?;
        Ok(())
    }

    async fn delete_session_on(conn: &mut SqliteConnection, id: &str) -> Result<()> {
        sqlx::query("DELETE FROM entities WHERE id = ? AND kind IN ('session', 'conversation_queue')")
            .bind(id)
            .execute(&mut *conn)
            .await?;
        sqlx::query("DELETE FROM kv WHERE key = ?")
            .bind(session_approval_reviewer_key(id))
            .execute(&mut *conn)
            .await?;
        sqlx::query("DELETE FROM session_artifacts WHERE session_id = ?")
            .bind(id).execute(&mut *conn).await?;
        sqlx::query("DELETE FROM session_artifact_registrations WHERE session_id = ?")
            .bind(id).execute(&mut *conn).await?;
        sqlx::query("DELETE FROM session_artifact_index_state WHERE session_id = ?")
            .bind(id).execute(&mut *conn).await?;
        sqlx::query("DELETE FROM session_search_messages WHERE session_id = ?")
            .bind(id)
            .execute(&mut *conn)
            .await?;
        Self::clear_memory_snapshot_on(conn, id).await?;
        sqlx::query("DELETE FROM session_events WHERE session_id = ?")
            .bind(id)
            .execute(&mut *conn)
            .await?;
        Ok(())
    }

    pub async fn append_event(&self, event: &mut SessionEvent) -> Result<i64> {
        // Keep the event and its search projection in one transaction so a
        // crash cannot leave a message permanently missing from search.
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let seq = Self::append_event_on(&mut tx, event).await?;
        tx.commit().await?;
        Ok(seq)
    }

    async fn append_event_on(conn: &mut SqliteConnection, event: &mut SessionEvent) -> Result<i64> {
        let seq = sqlx::query_scalar(
            "SELECT COALESCE(MAX(seq), 0) + 1 FROM session_events WHERE session_id = ?",
        )
        .bind(&event.session_id)
        .fetch_one(&mut *conn)
        .await?;
        event.seq = seq;
        crate::event_storage::limit_output(event);
        let data = serde_json::to_string(event)?;
        sqlx::query(
            "INSERT INTO session_events (id, session_id, seq, data, created_at) VALUES (?, ?, ?, ?, ?)",
        )
        .bind(&event.id)
        .bind(&event.session_id)
        .bind(seq)
        .bind(data)
        .bind(event.created_at.to_rfc3339())
        .execute(&mut *conn)
        .await?;
        // Point to the acknowledged snapshot in the same transaction as the notice.
        // A primary-key lookup avoids decoding an entire long session on every send.
        if event.kind == agenta_protocol::SessionEventKind::Notice
            && event.data.as_ref().is_some_and(|d| d["memoryContext"]["rulesHash"].is_string())
        {
            sqlx::query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)")
                .bind(format!("memory_snapshot:{}", event.session_id))
                .bind(&event.id)
                .execute(&mut *conn)
                .await?;
        }
        Ok(seq)
    }

    /// A receipt belongs to a native thread, not the lifetime of the UI tab.
    pub async fn clear_memory_snapshot_on(conn: &mut SqliteConnection, id: &str) -> Result<()> {
        sqlx::query("DELETE FROM meta WHERE key=?")
            .bind(format!("memory_snapshot:{id}"))
            .execute(conn)
            .await?;
        Ok(())
    }

    /// A handoff changes who will execute subsequent messages. Keep the
    /// timeline, reviewer override and target in sync across daemon restarts.
    pub async fn save_session_handoff(
        &self,
        session: &mut Session,
        status: &mut SessionEvent,
        notice: &mut SessionEvent,
        agent_changed: bool,
    ) -> Result<()> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        if agent_changed {
            sqlx::query("DELETE FROM kv WHERE key=?")
                .bind(session_approval_reviewer_key(&session.id))
                .execute(&mut *tx)
                .await?;
        }
        // The old thread's receipt is audit history, not proof of delivery
        // to the new provider. Invalidate it atomically with the handoff.
        if session.native_session_id.is_none() {
            Self::clear_memory_snapshot_on(&mut tx, &session.id).await?;
        }
        Self::save_session_with_event_on(&mut tx, session, status).await?;
        Self::save_session_with_event_on(&mut tx, session, notice).await?;
        tx.commit().await?;
        Ok(())
    }

    pub async fn save_session_with_event(
        &self,
        session: &mut Session,
        event: &mut SessionEvent,
    ) -> Result<()> {
        self.save_session_with_events(session, std::slice::from_mut(event))
            .await
    }

    pub async fn save_session_with_events(
        &self,
        session: &mut Session,
        events: &mut [SessionEvent],
    ) -> Result<()> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        Self::save_session_with_events_on(&mut tx, session, events).await?;
        tx.commit().await?;
        Ok(())
    }

    pub(crate) async fn save_session_with_event_on(
        conn: &mut SqliteConnection,
        session: &mut Session,
        event: &mut SessionEvent,
    ) -> Result<()> {
        Self::save_session_with_events_on(conn, session, std::slice::from_mut(event)).await
    }

    async fn save_session_with_events_on(
        conn: &mut SqliteConnection,
        session: &mut Session,
        events: &mut [SessionEvent],
    ) -> Result<()> {
        for event in events {
            ensure!(session.id == event.session_id, "会话事件 ID 不匹配");
            Self::append_event_on(conn, event).await?;
            if event.kind == agenta_protocol::SessionEventKind::UserMessage {
                crate::answers::acknowledge_on(conn, event).await?;
            }
            session.event_count += 1;
            session.last_event_at = Some(event.created_at);
        }
        session.updated_at = Utc::now().max(session.updated_at);
        Self::put_on(conn, "session", &session.id, session).await
    }

    pub async fn latest_user_turn_at(&self, session_id: &str) -> Result<Option<DateTime<Utc>>> {
        let rows: Vec<String> = sqlx::query_scalar(
            "SELECT data FROM session_events
             WHERE session_id = ?1 AND json_extract(data, '$.kind') = 'user_message'
             ORDER BY seq DESC LIMIT 16",
        )
        .bind(session_id)
        .fetch_all(&self.pool)
        .await?;
        for raw in rows {
            let event: SessionEvent = serde_json::from_str(&raw)?;
            let automatic = event.data.as_ref().is_some_and(|data| {
                data["autoResume"] == true && data["reason"] != "manualResume"
            });
            if !automatic {
                return Ok(Some(event.created_at));
            }
        }
        Ok(None)
    }

    pub async fn list_events(
        &self,
        session_id: &str,
        after_seq: Option<i64>,
    ) -> Result<Vec<SessionEvent>> {
        let rows = sqlx::query(
            "SELECT data FROM session_events WHERE session_id = ? AND seq > ? ORDER BY seq ASC",
        )
        .bind(session_id)
        .bind(after_seq.unwrap_or(0))
        .fetch_all(&self.pool)
        .await?;
        let mut out = Vec::with_capacity(rows.len());
        for row in rows {
            let data: String = row.try_get("data")?;
            out.push(serde_json::from_str(&data)?);
        }
        Ok(out)
    }

    /// Read a contiguous suffix without pulling large tool outputs across the
    /// SQLite worker boundary. Always return the newest row, even if oversized.
    pub async fn event_page(
        &self,
        session_id: &str,
        after: Option<i64>,
        before: Option<i64>,
        limit: u32,
    ) -> Result<Vec<SessionEvent>> {
        let rows: Vec<String> = sqlx::query_scalar(
            "WITH recent AS (
                SELECT seq, length(CAST(data AS BLOB)) AS bytes FROM session_events
                WHERE session_id=?1 AND seq>?2 AND seq<?3 ORDER BY seq DESC LIMIT ?4
             ), budget AS (
                SELECT seq, sum(bytes) OVER (ORDER BY seq DESC) AS total FROM recent
             )
             SELECT data FROM session_events
             WHERE session_id=?1 AND seq>=COALESCE(
                (SELECT min(seq) FROM budget WHERE total<=1048576), (SELECT max(seq) FROM recent)
             ) AND seq<?3 ORDER BY seq",
        )
        .bind(session_id)
        .bind(after.unwrap_or(0))
        .bind(before.unwrap_or(i64::MAX))
        .bind(limit.clamp(1, 1000))
        .fetch_all(&self.pool)
        .await?;
        rows.iter().map(|data| Ok(serde_json::from_str(data)?)).collect()
    }

    pub async fn latest_codex_permission_mode(&self, session_id: &str) -> Result<Option<String>> {
        Ok(sqlx::query_scalar(
            "SELECT json_extract(data, '$.data.composer.permissionMode')
             FROM session_events
             WHERE session_id = ? AND json_type(data, '$.data.composer.permissionMode') = 'text'
             ORDER BY seq DESC LIMIT 1",
        )
        .bind(session_id)
        .fetch_optional(&self.pool)
        .await?)
    }

    pub async fn latest_composer_choices(
        &self,
        session_id: &str,
        field: &str,
    ) -> Result<Option<Vec<String>>> {
        let data = sqlx::query_scalar::<_, String>(
            "SELECT CASE WHEN json_type(data, ?2) = 'array' THEN json_extract(data, ?2) ELSE 'null' END
             FROM session_events
             WHERE session_id = ?1 AND json_extract(data, '$.kind') = 'status'
               AND json_type(data, ?2) IS NOT NULL
             ORDER BY seq DESC LIMIT 1",
        )
        .bind(session_id)
        .bind(format!("$.data.composer.{field}"))
        .fetch_optional(&self.pool)
        .await?;
        Ok(data.as_deref().map(serde_json::from_str).transpose()?.flatten())
    }

    pub async fn get_session_event(&self, session_id: &str, seq: i64) -> Result<Option<SessionEvent>> {
        let data = sqlx::query_scalar::<_, String>(
            "SELECT data FROM session_events WHERE session_id = ? AND seq = ?",
        )
        .bind(session_id)
        .bind(seq)
        .fetch_optional(&self.pool)
        .await?;
        data.map(|data| serde_json::from_str(&data))
            .transpose()
            .context("decode session event")
    }

    pub async fn event_count(&self, session_id: &str) -> Result<i64> {
        let row = sqlx::query("SELECT COUNT(*) AS count FROM session_events WHERE session_id = ?")
            .bind(session_id)
            .fetch_one(&self.pool)
            .await?;
        Ok(row.get::<i64, _>("count"))
    }

    // -- inbox -----------------------------------------------------------------

    pub async fn list_inbox(&self) -> Result<Vec<InboxItem>> {
        self.list("inbox").await
    }

    pub async fn get_inbox(&self, id: &str) -> Result<Option<InboxItem>> {
        self.get("inbox", id).await
    }

    pub async fn save_inbox(&self, item: &InboxItem) -> Result<()> {
        self.put("inbox", &item.id, item).await
    }

    pub async fn save_inbox_on(conn: &mut SqliteConnection, item: &InboxItem) -> Result<()> {
        Self::put_on(conn, "inbox", &item.id, item).await
    }

    // -- meta ------------------------------------------------------------------

    pub async fn count(&self, kind: &str) -> Result<i64> {
        let row = sqlx::query("SELECT COUNT(*) AS count FROM entities WHERE kind = ?")
            .bind(kind)
            .fetch_one(&self.pool)
            .await?;
        Ok(row.get::<i64, _>("count"))
    }

    pub async fn clear_all(&self) -> Result<()> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        for statement in [
            "DELETE FROM event_queue",
            "DELETE FROM routines",
            "DELETE FROM memories",
            "DELETE FROM pending_actions",
            "DELETE FROM todo_review_decisions",
            "DELETE FROM todo_review_publications",
            "DELETE FROM todo_shares",
            "DELETE FROM lark_result_starts",
            "DELETE FROM session_artifacts",
            "DELETE FROM session_artifact_registrations",
            "DELETE FROM session_artifact_index_state",
            "DELETE FROM session_search_messages",
            "DELETE FROM session_events",
            "DELETE FROM entities",
            "DELETE FROM kv",
        ] {
            sqlx::query(statement).execute(&mut *tx).await?;
        }
        crate::projects::ensure_default_on(&mut tx).await?;
        tx.commit().await?;
        crate::memory::clear(self).await?;
        Ok(())
    }

    /// The caller holds the session update lock and has stopped the associated runtimes.
    /// Commit all detached records before broadcasting any of them.
    pub async fn delete_todo_and_detach(
        &self,
        todo_id: &str,
        sessions: &[Session],
    ) -> Result<Vec<Todo>> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        sqlx::query("UPDATE session_artifacts SET todo_id=NULL WHERE todo_id=?")
            .bind(todo_id).execute(&mut *tx).await?;
        for session in sessions {
            sqlx::query(
                "UPDATE entities SET data=?, updated_at=CASE
                 WHEN json_extract(data,'$.updatedAt')=? THEN updated_at ELSE ? END
                 WHERE kind='session' AND id=?",
            )
            .bind(serde_json::to_string(session)?)
            .bind(session.updated_at.to_rfc3339_opts(chrono::SecondsFormat::AutoSi, true))
            .bind(session.updated_at.to_rfc3339())
            .bind(&session.id)
            .execute(&mut *tx)
            .await?;
        }
        let rows: Vec<String> = sqlx::query_scalar(
            "SELECT data FROM entities WHERE kind='todo' AND json_extract(data,'$.parentId')=?",
        )
        .bind(todo_id)
        .fetch_all(&mut *tx)
        .await?;
        let mut children = Vec::with_capacity(rows.len());
        for row in rows {
            let mut child = serde_json::from_str::<StoredTodo<Todo>>(&row)?.into_todo();
            child.parent_id = None;
            child.updated_at = Utc::now();
            Self::save_todo_on(&mut tx, &child).await?;
            children.push(child);
        }
        sqlx::query("DELETE FROM memories WHERE scope='todo' AND scope_id=?")
            .bind(todo_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM entities WHERE kind='todo' AND id=?")
            .bind(todo_id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        if crate::memory::scope_id_is_safe(todo_id) {
            crate::memory::delete_for_scope(self, agenta_protocol::MemoryScope::Todo, todo_id)
                .await?;
        }
        Ok(children)
    }
}

fn session_approval_reviewer_key(session_id: &str) -> String {
    format!("session:{session_id}:approval_reviewer")
}
