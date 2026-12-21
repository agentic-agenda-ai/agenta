//! Interactive sends use the same durable queue as background followups, with
//! an exclusive, caller-bound lease. Never replay a foreground send from the
//! scheduler: uploads, authorization and the native channel belong to this RPC.
use crate::{session_decider::SessionEffect, store::CreateRequest, Store};
use agenta_protocol::{Session, SessionEvent, SessionStatus, Todo};
use anyhow::{ensure, Context, Result};
use chrono::Utc;

pub struct TurnLease {
    key: String,
    token: String,
}

pub enum Admission {
    Replay,
    Committed(TurnLease, Option<Todo>),
}

impl Store {
    /// Compare-and-set the previous state and persist the intent, request
    /// receipt, project choice and optional restart marker as one transaction.
    pub async fn commit_turn(
        &self,
        session: &mut Session,
        effect: &SessionEffect,
        request: Option<&CreateRequest>,
        pin_group: bool,
        marker: Option<&mut SessionEvent>,
    ) -> Result<Admission> {
        let mut tx = self.pool().begin_with("BEGIN IMMEDIATE").await?;
        let result =
            Self::commit_turn_on(&mut tx, session, effect, request, pin_group, marker).await?;
        tx.commit().await?;
        Ok(result)
    }

    // Replacement must close the outgoing assignment and admit its successor
    // together. The caller owns the transaction and dispatches only after commit.
    pub async fn commit_turn_on(
        tx: &mut sqlx::SqliteConnection,
        session: &mut Session,
        effect: &SessionEffect,
        request: Option<&CreateRequest>,
        pin_group: bool,
        marker: Option<&mut SessionEvent>,
    ) -> Result<Admission> {
        ensure!(
            session.status == SessionStatus::Starting
                && effect.target == format!("session:{}", session.id),
            "回合意图与会话不匹配"
        );
        if let Some(request) = request {
            if !Self::reserve_creation(tx, "session", request, &session.id).await? {
                return Ok(Admission::Replay);
            }
        }
        let previous: Option<(String, i64, Option<chrono::DateTime<Utc>>)> = sqlx::query_as(
            "SELECT json_extract(data,'$.status'), json_extract(data,'$.eventCount'),
                    json_extract(data,'$.lastEventAt')
             FROM entities WHERE kind='session' AND id=?",
        )
        .bind(&session.id)
        .fetch_optional(&mut *tx)
        .await?;
        ensure!(
            previous.as_ref().map(|row| row.0.as_str()) == effect.payload["previous"].as_str(),
            "会话状态已变化，请重新发送"
        );
        // Runtime setup can persist a notice after the queue took its snapshot
        // without changing status. Carry that event forward before any marker.
        if let Some((_, count, last_event_at)) = previous {
            if count > session.event_count {
                session.event_count = count;
                session.last_event_at = last_event_at;
            }
        }
        let updated = if pin_group {
            let id = session.todo_id.as_deref().context("会话缺少 Todo")?;
            let mut todo = Self::get_todo_on(&mut *tx, id)
                .await?
                .context("Todo 不存在")?;
            ensure!(
                todo.group_id.is_none() && !todo.assignee_is_explicit,
                "Todo 分配已变更"
            );
            todo.group_id.clone_from(&session.group_id);
            todo.updated_at = Utc::now();
            Self::save_todo_on(tx, &todo).await?;
            Some(todo)
        } else {
            None
        };
        if let Some(marker) = marker {
            Self::save_session_with_event_on(tx, session, marker).await?;
        } else {
            Self::put_on(&mut *tx, "session", &session.id, session).await?;
        }
        // A cancelled RPC can still be holding its old token. Invalidate it
        // before starting again, even if the new snapshot is also Starting.
        sqlx::query("DELETE FROM event_queue WHERE session_id=? AND kind='session_turn' AND state='reserved'")
            .bind(&session.id)
            .execute(&mut *tx)
            .await?;
        let token = crate::new_id();
        let now = Utc::now().timestamp_millis();
        sqlx::query("INSERT INTO event_queue(key,target,kind,state,payload,session_id,lease,lease_until,queued_at)
             VALUES(?,?,'session_turn','reserved',?,?,?,?,?)")
            .bind(&effect.key).bind(&effect.target).bind(effect.payload.to_string()).bind(&session.id)
            .bind(&token).bind(now+120_000).bind(now).execute(&mut *tx).await?;
        Ok(Admission::Committed(
            TurnLease {
                key: effect.key.clone(),
                token,
            },
            updated,
        ))
    }

    /// Consume exactly once immediately before handing ownership to a driver.
    /// From this point a crash is an uncertain start, handled by turn recovery.
    pub async fn consume_turn(&self, lease: TurnLease) -> Result<()> {
        let row = sqlx::query(
            "DELETE FROM event_queue WHERE kind='session_turn' AND state='reserved'
            AND key=? AND lease=? AND lease_until>=? AND EXISTS(
              SELECT 1 FROM entities WHERE kind='session' AND id=event_queue.session_id
              AND json_extract(data,'$.status')='starting')",
        )
        .bind(lease.key)
        .bind(lease.token)
        .bind(Utc::now().timestamp_millis())
        .execute(self.pool())
        .await?;
        ensure!(row.rows_affected() == 1, "回合已取消或租约已失效");
        Ok(())
    }
}
