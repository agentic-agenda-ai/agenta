//! Durable outbound deliveries.
//!
//! A message that leaves the machine — a Lark reply, a GitHub comment — is
//! written here before it is attempted. An approval therefore survives a
//! restart between the decision and the network call, and the attempt count
//! and result stay visible instead of living in a log line.

use crate::{new_id, Store};
use agenta_protocol::{Delivery, DeliveryDestination, DeliveryState};
use anyhow::{Context, Result};
use chrono::{DateTime, Duration, Utc};
use serde_json::{json, Value};
use sqlx::{Row, SqliteConnection};

/// A broken credential fails the same way every time; three attempts is enough
/// to tell a transient network error from a permanent one.
pub const MAX_ATTEMPTS: u32 = 3;
/// A send that outlives its lease is treated as an unknown outcome, not
/// retried: a duplicate Lark message is worse than a reported failure.
const LEASE_SECONDS: i64 = 120;

pub struct NewDelivery {
    pub destination: DeliveryDestination,
    pub target: String,
    pub kind: String,
    pub payload: Value,
    pub idempotency_key: String,
}

fn from_row(row: &sqlx::sqlite::SqliteRow) -> Result<Delivery> {
    let state: String = row.try_get("state")?;
    let destination: String = row.try_get("destination")?;
    Ok(Delivery {
        id: row.try_get("id")?,
        destination: match destination.as_str() {
            "lark" => DeliveryDestination::Lark,
            "github" => DeliveryDestination::Github,
            _ => DeliveryDestination::Desktop,
        },
        target: row.try_get("target")?,
        kind: row.try_get("kind")?,
        payload: serde_json::from_str(row.try_get("payload")?).unwrap_or(json!({})),
        idempotency_key: row.try_get("idempotency_key")?,
        state: match state.as_str() {
            "sending" => DeliveryState::Sending,
            "sent" => DeliveryState::Sent,
            "failed" => DeliveryState::Failed,
            _ => DeliveryState::Pending,
        },
        attempts: row.try_get::<i64, _>("attempts")? as u32,
        last_error: row.try_get("last_error")?,
        result: row.try_get("result")?,
        created_at: DateTime::from_timestamp_millis(row.try_get("created_at")?)
            .unwrap_or_default(),
        sent_at: row
            .try_get::<Option<i64>, _>("sent_at")?
            .and_then(DateTime::from_timestamp_millis),
    })
}

/// Enqueue once per idempotency key: approving the same action twice, or
/// replaying a recovery, must not send twice.
pub async fn enqueue(store: &Store, new: NewDelivery) -> Result<Delivery> {
    let mut conn = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    sqlx::query(
        "INSERT INTO deliveries(id,destination,target,kind,payload,idempotency_key,state,attempts,next_at,created_at)
         VALUES(?,?,?,?,?,?,'pending',0,0,?)
         ON CONFLICT(idempotency_key) DO NOTHING",
    )
    .bind(new_id())
    .bind(destination_str(new.destination))
    .bind(&new.target)
    .bind(&new.kind)
    .bind(new.payload.to_string())
    .bind(&new.idempotency_key)
    .bind(Utc::now().timestamp_millis())
    .execute(&mut *conn)
    .await?;
    let delivery = get_by_key_on(&mut conn, &new.idempotency_key)
        .await?
        .context("投递记录写入失败")?;
    conn.commit().await?;
    Ok(delivery)
}

fn destination_str(destination: DeliveryDestination) -> &'static str {
    match destination {
        DeliveryDestination::Lark => "lark",
        DeliveryDestination::Desktop => "desktop",
        DeliveryDestination::Github => "github",
    }
}

async fn get_by_key_on(conn: &mut SqliteConnection, key: &str) -> Result<Option<Delivery>> {
    let row = sqlx::query("SELECT * FROM deliveries WHERE idempotency_key=?")
        .bind(key)
        .fetch_optional(&mut *conn)
        .await?;
    row.as_ref().map(from_row).transpose()
}

pub async fn get(store: &Store, id: &str) -> Result<Option<Delivery>> {
    let row = sqlx::query("SELECT * FROM deliveries WHERE id=?")
        .bind(id)
        .fetch_optional(store.pool())
        .await?;
    row.as_ref().map(from_row).transpose()
}

/// Claim one due delivery. The lease (`next_at`) is what makes a crash
/// detectable: `recover` turns an expired lease into a reported failure.
pub async fn claim(store: &Store, now: DateTime<Utc>) -> Result<Option<Delivery>> {
    let row = sqlx::query(
        "UPDATE deliveries SET state='sending', attempts=attempts+1, next_at=?
         WHERE id=(SELECT id FROM deliveries WHERE state='pending' AND next_at<=?
                   ORDER BY next_at, created_at LIMIT 1)
         RETURNING *",
    )
    .bind(now.timestamp_millis() + LEASE_SECONDS * 1000)
    .bind(now.timestamp_millis())
    .fetch_optional(store.pool())
    .await?;
    row.as_ref().map(from_row).transpose()
}

/// A `sending` row whose lease expired means the process died mid-send. The
/// message may or may not have arrived, so it is reported rather than retried.
pub async fn recover(store: &Store, now: DateTime<Utc>) -> Result<Vec<Delivery>> {
    let rows = sqlx::query(
        "UPDATE deliveries SET state='failed',
           last_error='投递结果未知：守护进程在发送过程中退出'
         WHERE state='sending' AND next_at<=?
         RETURNING *",
    )
    .bind(now.timestamp_millis())
    .fetch_all(store.pool())
    .await?;
    rows.iter().map(from_row).collect()
}

pub async fn mark_sent(store: &Store, id: &str, result: &str) -> Result<Delivery> {
    let row = sqlx::query(
        "UPDATE deliveries SET state='sent', result=?, last_error=NULL, sent_at=?
         WHERE id=? RETURNING *",
    )
    .bind(result)
    .bind(Utc::now().timestamp_millis())
    .bind(id)
    .fetch_one(store.pool())
    .await?;
    from_row(&row)
}

/// Retry with backoff until `MAX_ATTEMPTS`, then stay failed.
pub async fn fail(
    store: &Store,
    id: &str,
    error: &str,
    now: DateTime<Utc>,
) -> Result<Delivery> {
    let attempts: i64 = sqlx::query_scalar("SELECT attempts FROM deliveries WHERE id=?")
        .bind(id)
        .fetch_one(store.pool())
        .await?;
    let permanent = attempts as u32 >= MAX_ATTEMPTS;
    let delay = Duration::seconds(30 * (1 << attempts.min(4)));
    let row = sqlx::query(
        "UPDATE deliveries SET state=?, last_error=?, next_at=? WHERE id=? RETURNING *",
    )
    .bind(if permanent { "failed" } else { "pending" })
    .bind(error)
    .bind(if permanent {
        now.timestamp_millis()
    } else {
        (now + delay).timestamp_millis()
    })
    .bind(id)
    .fetch_one(store.pool())
    .await?;
    from_row(&row)
}

/// Newest first, for the settings view.
pub async fn list(store: &Store, limit: i64) -> Result<Vec<Delivery>> {
    let rows = sqlx::query("SELECT * FROM deliveries ORDER BY created_at DESC LIMIT ?")
        .bind(limit)
        .fetch_all(store.pool())
        .await?;
    rows.iter().map(from_row).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Store;

    async fn store() -> Store {
        let root = std::env::temp_dir().join(new_id());
        Store::open(&root.join("agenta.db")).await.unwrap()
    }

    fn new(key: &str) -> NewDelivery {
        NewDelivery {
            destination: DeliveryDestination::Lark,
            target: "om_1".into(),
            kind: "lark_reply".into(),
            payload: json!({"text": "收到"}),
            idempotency_key: key.into(),
        }
    }

    #[tokio::test]
    async fn enqueue_is_idempotent_by_key() {
        let store = store().await;
        let first = enqueue(&store, new("action:a1")).await.unwrap();
        let again = enqueue(&store, new("action:a1")).await.unwrap();
        assert_eq!(first.id, again.id);
        assert_eq!(list(&store, 10).await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn claim_leases_and_recover_reports_an_unknown_outcome() {
        let store = store().await;
        let now = Utc::now();
        let queued = enqueue(&store, new("action:a1")).await.unwrap();
        assert!(claim(&store, now).await.unwrap().is_some());
        // The lease is still live, so nothing else may claim it.
        assert!(claim(&store, now).await.unwrap().is_none());
        assert!(recover(&store, now).await.unwrap().is_empty());

        let later = now + Duration::seconds(LEASE_SECONDS + 1);
        let recovered = recover(&store, later).await.unwrap();
        assert_eq!(recovered.len(), 1);
        assert_eq!(recovered[0].state, DeliveryState::Failed);
        assert_eq!(recovered[0].attempts, 1);
        assert!(recovered[0].last_error.as_deref().unwrap().contains("结果未知"));

        let stored = get(&store, &queued.id).await.unwrap().unwrap();
        assert_eq!(stored.state, DeliveryState::Failed);
    }

    #[tokio::test]
    async fn failures_back_off_then_stop() {
        let store = store().await;
        let now = Utc::now();
        let queued = enqueue(&store, new("action:a1")).await.unwrap();
        claim(&store, now).await.unwrap();

        let retry = fail(&store, &queued.id, "网络错误", now).await.unwrap();
        assert_eq!(retry.state, DeliveryState::Pending);
        assert_eq!(retry.attempts, 1);
        // Not due yet, so the backoff is respected.
        assert!(claim(&store, now).await.unwrap().is_none());

        let mut due = now + Duration::minutes(5);
        for _ in 0..MAX_ATTEMPTS {
            if claim(&store, due).await.unwrap().is_none() {
                break;
            }
            fail(&store, &queued.id, "网络错误", due).await.unwrap();
            due += Duration::minutes(5);
        }
        let stored = get(&store, &queued.id).await.unwrap().unwrap();
        assert_eq!(stored.state, DeliveryState::Failed);
        assert_eq!(stored.attempts, MAX_ATTEMPTS);
        assert!(claim(&store, due + Duration::days(1)).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn sent_deliveries_are_never_claimed_again() {
        let store = store().await;
        let now = Utc::now();
        let queued = enqueue(&store, new("action:a1")).await.unwrap();
        claim(&store, now).await.unwrap();
        let sent = mark_sent(&store, &queued.id, "已回复飞书消息").await.unwrap();
        assert_eq!(sent.state, DeliveryState::Sent);
        assert!(sent.sent_at.is_some());
        assert!(claim(&store, now + Duration::days(1)).await.unwrap().is_none());
    }
}
