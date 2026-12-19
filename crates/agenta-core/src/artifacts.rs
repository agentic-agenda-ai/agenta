//! Derived, rebuildable event index. Explicit registrations and pins live here too.
use crate::store::Store;
use agenta_protocol::{ArtifactRole, ArtifactSource, Session, SessionEvent};
use anyhow::{ensure, Result};
use chrono::{DateTime, Utc};
use sqlx::Row;

pub struct IndexedArtifact {
    pub source: ArtifactSource,
    pub path: String,
    pub title: Option<String>,
    pub role: ArtifactRole,
    pub pinned: bool,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    /// Derived from registration history, independent of file edits and mentions.
    pub registered_at: Option<DateTime<Utc>>,
}

pub enum ArtifactChange {
    Seen(i64, IndexedArtifact),
    Deleted(String),
    Rewind(i64),
}

fn source_name(source: ArtifactSource) -> &'static str {
    match source {
        ArtifactSource::Workspace => "workspace",
        ArtifactSource::Antigravity => "antigravity",
    }
}

impl Store {
    pub async fn artifact_range(&self, id: &str) -> Result<(i64, i64)> {
        Ok(sqlx::query_as(
            "SELECT COALESCE((SELECT indexed_seq FROM session_artifact_index_state WHERE session_id=?1),-1),
                    COALESCE((SELECT MAX(seq) FROM session_events WHERE session_id=?1),0)",
        ).bind(id).fetch_one(self.pool()).await?)
    }

    pub async fn artifact_events(
        &self,
        id: &str,
        from: i64,
        through: i64,
    ) -> Result<Vec<SessionEvent>> {
        let rows: Vec<String> = sqlx::query_scalar(
            "SELECT data FROM session_events WHERE session_id=? AND seq>? AND seq<=?
             AND (json_extract(data,'$.kind') IN ('assistant_message','file_change') OR
                  (json_extract(data,'$.kind')='notice' AND json_type(data,'$.data.historyRewind')='object'))
             ORDER BY seq",
        ).bind(id).bind(from).bind(through).fetch_all(self.pool()).await?;
        rows.iter().map(|s| Ok(serde_json::from_str(s)?)).collect()
    }

    // Old completion requests were persisted outside the event log. Locate each
    // at its historical position so later rewinds and deletes also apply to them.
    pub async fn historical_deliveries(
        &self,
        id: &str,
        end: i64,
    ) -> Result<Vec<(i64, i64, String)>> {
        Ok(sqlx::query_as(
            "SELECT COALESCE((SELECT MAX(e.seq) FROM session_events e
                WHERE e.session_id=p.session_id AND e.seq<=?
                AND julianday(e.created_at)<=julianday(p.created_at/1000.0,'unixepoch')),0),
                p.created_at,p.detail FROM pending_actions p
             WHERE p.session_id=? AND json_extract(p.action,'$.kind')='todoComplete'
             ORDER BY p.created_at",
        )
        .bind(end)
        .bind(id)
        .fetch_all(self.pool())
        .await?)
    }

    pub async fn artifact_registrations(
        &self,
        id: &str,
        end: i64,
    ) -> Result<Vec<(i64, String, Option<String>, DateTime<Utc>)>> {
        Ok(sqlx::query_as(
            "SELECT seq,path,title,created_at FROM session_artifact_registrations
              WHERE session_id=? AND seq<=? ORDER BY seq",
        )
        .bind(id)
        .bind(end)
        .fetch_all(self.pool())
        .await?)
    }

    // Path resolution is done outside the write transaction. A competing reader may have
    // already replayed this range, including a delete or rewind. Never replay it twice.
    pub async fn apply_artifacts(
        &self,
        session: &Session,
        range: Option<(i64, i64)>,
        changes: &[ArtifactChange],
    ) -> Result<bool> {
        let mut tx = self.pool().begin_with("BEGIN IMMEDIATE").await?;
        let id = &session.id;
        let (todo, root): (Option<String>, Option<String>) = sqlx::query_as(
            "SELECT json_extract(data,'$.todoId'),json_extract(data,'$.worktreePath')
             FROM entities WHERE kind='session' AND id=?",
        )
        .bind(id)
        .fetch_one(&mut *tx)
        .await?;
        if session.worktree_path != root {
            // A rewind committed a different checkout while files were resolved.
            // Do not advance its cursor with observations from the old root.
            ensure!(range.is_some(), "会话工作目录已变更");
            tx.rollback().await?;
            return Ok(false);
        }
        if let Some((from, through)) = range {
            let applied = sqlx::query(
                "INSERT INTO session_artifact_index_state(session_id,indexed_seq) VALUES(?,?)
                 ON CONFLICT(session_id) DO UPDATE SET indexed_seq=excluded.indexed_seq WHERE indexed_seq=?",
            ).bind(id).bind(through).bind(from).execute(&mut *tx).await?;
            if applied.rows_affected() == 0 {
                tx.rollback().await?;
                return Ok(false);
            }
        }
        for change in changes {
            match change {
                ArtifactChange::Seen(seq, a) => {
                    // A registration is not a chat event. Preserve its original relative
                    // path and title so a later delete can be undone on history restore.
                    if range.is_none()
                        && a.source == ArtifactSource::Workspace
                        && a.role == ArtifactRole::Deliverable
                    {
                        sqlx::query("INSERT INTO session_artifact_registrations(session_id,seq,path,title,created_at)
                            VALUES(?,?,?,?,?) ON CONFLICT(session_id,seq,path) DO UPDATE SET
                            title=COALESCE(excluded.title,title), created_at=MAX(created_at,excluded.created_at)")
                            .bind(id).bind(seq).bind(&a.path).bind(&a.title).bind(a.created_at)
                            .execute(&mut *tx).await?;
                    }
                    let role = match a.role {
                        ArtifactRole::Referenced => "referenced",
                        ArtifactRole::Produced => "produced",
                        ArtifactRole::Deliverable => "deliverable",
                    };
                    sqlx::query(
                        "INSERT INTO session_artifacts(session_id,todo_id,source,path,role,title,
                            first_seen_seq,last_seen_seq,created_at,updated_at)
                         VALUES(?,?,?,?,?,?,?,?,?,?)
                         ON CONFLICT(session_id,source,path) DO UPDATE SET
                            todo_id=excluded.todo_id,
                            role=CASE WHEN role='deliverable' OR excluded.role='deliverable' THEN 'deliverable'
                                      WHEN role='produced' OR excluded.role='produced' THEN 'produced'
                                      ELSE 'referenced' END,
                            title=COALESCE(excluded.title,title),
                            last_seen_seq=MAX(last_seen_seq,excluded.last_seen_seq),
                            updated_at=MAX(updated_at,excluded.updated_at)",
                    ).bind(id).bind(&todo).bind(source_name(a.source)).bind(&a.path).bind(role)
                     .bind(&a.title).bind(seq).bind(seq).bind(a.created_at).bind(a.updated_at)
                     .execute(&mut *tx).await?;
                }
                ArtifactChange::Deleted(path) => {
                    sqlx::query("DELETE FROM session_artifacts WHERE session_id=? AND source='workspace' AND path=? AND pinned=0")
                        .bind(id).bind(path).execute(&mut *tx).await?;
                }
                ArtifactChange::Rewind(after) => {
                    sqlx::query("DELETE FROM session_artifacts WHERE session_id=? AND first_seen_seq>? AND pinned=0")
                        .bind(id).bind(after).execute(&mut *tx).await?;
                }
            }
        }
        tx.commit().await?;
        Ok(true)
    }

    pub async fn indexed_artifacts(&self, id: &str) -> Result<Vec<IndexedArtifact>> {
        // Aggregate once per session, including registrations made by older builds.
        // Never match a native file or a different session sharing the same path.
        let rows = sqlx::query(
            "SELECT a.*, r.registered_at FROM session_artifacts a
             LEFT JOIN (
                SELECT path, MAX(created_at) AS registered_at
                FROM session_artifact_registrations reg WHERE session_id=?1
                AND NOT EXISTS (
                    SELECT 1 FROM session_events m INDEXED BY idx_session_rewinds
                    WHERE m.session_id=reg.session_id AND m.seq>reg.seq
                      AND instr(m.data, 'historyRewind') > 0
                      AND json_extract(m.data,'$.kind')='notice'
                      AND json_extract(m.data,'$.data.historyRewind.afterSeq') BETWEEN 0 AND reg.seq-1
                      AND json_extract(m.data,'$.data.historyRewind.beforeSeq') BETWEEN reg.seq AND m.seq-1
                ) GROUP BY path
             ) r ON a.source='workspace' AND a.role='deliverable' AND a.path=r.path
             WHERE a.session_id=?1",
        )
        .bind(id)
        .fetch_all(self.pool())
        .await?;
        rows.iter()
            .map(|r| {
                Ok(IndexedArtifact {
                    source: serde_json::from_value(r.try_get::<String, _>("source")?.into())?,
                    path: r.try_get("path")?,
                    title: r.try_get("title")?,
                    role: serde_json::from_value(r.try_get::<String, _>("role")?.into())?,
                    pinned: r.try_get("pinned")?,
                    created_at: r.try_get("created_at")?,
                    updated_at: r.try_get("updated_at")?,
                    registered_at: r.try_get("registered_at")?,
                })
            })
            .collect()
    }

    pub async fn pin_artifact(
        &self,
        id: &str,
        source: ArtifactSource,
        path: &str,
        pinned: bool,
    ) -> Result<()> {
        let result = sqlx::query(
            "UPDATE session_artifacts SET pinned=? WHERE session_id=? AND source=? AND path=?",
        )
        .bind(pinned)
        .bind(id)
        .bind(source_name(source))
        .bind(path)
        .execute(self.pool())
        .await?;
        ensure!(result.rows_affected() == 1, "产物不存在");
        Ok(())
    }
}
