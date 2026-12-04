//! Durable outbound deliveries.
//!
//! A message that leaves the machine — a Lark reply, a GitHub comment — is
//! written here before it is attempted. An approval therefore survives a
//! restart between the decision and the network call, and the attempt count
//! and result stay visible instead of living in a log line.

use crate::{new_id, Store};
use agenta_protocol::{Delivery, DeliveryDestination, DeliveryState, QuietHours};
use anyhow::{Context, Result};
use chrono::{DateTime, Duration, Local, NaiveDateTime, NaiveTime, TimeZone, Utc};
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
    /// Set when the delivery is held (quiet hours); `None` means "as soon as
    /// possible".
    pub next_at: Option<DateTime<Utc>>,
}

impl NewDelivery {
    pub fn lark_reply(
        profile: &str,
        message_id: &str,
        reply_in_thread: bool,
        text: &str,
        action_id: &str,
        idempotency_key: String,
    ) -> Self {
        Self {
            destination: DeliveryDestination::Lark,
            target: message_id.to_owned(),
            kind: "lark_reply".to_owned(),
            payload: json!({
                "profile": profile,
                "messageId": message_id,
                "replyInThread": reply_in_thread,
                "text": text,
                "actionId": action_id,
            }),
            idempotency_key,
            next_at: None,
        }
    }
}

fn parse_clock(value: &str) -> Result<NaiveTime> {
    NaiveTime::parse_from_str(value.trim(), "%H:%M")
        .with_context(|| format!("时间要写成 HH:MM，收到 {value}"))
}

pub fn validate_quiet_hours(window: &QuietHours) -> Result<()> {
    let start = parse_clock(&window.start)?;
    let end = parse_clock(&window.end)?;
    anyhow::ensure!(start != end, "免打扰的开始和结束时间不能相同");
    Ok(())
}

/// The local time the window ends, when `local_now` falls inside it.
pub fn quiet_end(window: &QuietHours, local_now: NaiveDateTime) -> Option<NaiveDateTime> {
    let start = parse_clock(&window.start).ok()?;
    let end = parse_clock(&window.end).ok()?;
    let now = local_now.time();
    let today = local_now.date();
    if start < end {
        // "12:00"–"13:00": a same-day window.
        return (start <= now && now < end).then(|| today.and_time(end));
    }
    // "22:00"–"08:00": crossing midnight.
    if now >= start {
        return Some((today + Duration::days(1)).and_time(end));
    }
    (now < end).then(|| today.and_time(end))
}

/// When a desktop notification may be shown. `None` means immediately.
pub fn hold_until(window: Option<&QuietHours>, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
    let window = window?;
    let local = now.with_timezone(&Local).naive_local();
    let end = quiet_end(window, local)?;
    Local
        .from_local_datetime(&end)
        .single()
        .map(|time| time.with_timezone(&Utc))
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
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    let delivery = enqueue_on(&mut tx, new).await?;
    tx.commit().await?;
    Ok(delivery)
}

pub(crate) async fn enqueue_on(conn: &mut SqliteConnection, new: NewDelivery) -> Result<Delivery> {
    sqlx::query(
        "INSERT INTO deliveries(id,destination,target,kind,payload,idempotency_key,state,attempts,next_at,created_at)
         VALUES(?,?,?,?,?,?,'pending',0,?,?)
         ON CONFLICT(idempotency_key) DO NOTHING",
    )
    .bind(new_id())
    .bind(destination_str(new.destination))
    .bind(&new.target)
    .bind(&new.kind)
    .bind(new.payload.to_string())
    .bind(&new.idempotency_key)
    .bind(new.next_at.map(|at| at.timestamp_millis()).unwrap_or(0))
    .bind(Utc::now().timestamp_millis())
    .execute(&mut *conn)
    .await?;
    get_by_key_on(conn, &new.idempotency_key)
        .await?
        .context("投递记录写入失败")
}

fn destination_str(destination: DeliveryDestination) -> &'static str {
    match destination {
        DeliveryDestination::Lark => "lark",
        DeliveryDestination::Desktop => "desktop",
        DeliveryDestination::Github => "github",
    }
}

pub(crate) async fn get_by_key_on(
    conn: &mut SqliteConnection,
    key: &str,
) -> Result<Option<Delivery>> {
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
/// Claims the next delivery the daemon itself can send. Desktop notifications
/// are claimed by the renderer through `due`/`ack`, so they are never picked up
/// here.
pub async fn claim(
    store: &Store,
    destination: DeliveryDestination,
    now: DateTime<Utc>,
) -> Result<Option<Delivery>> {
    let row = sqlx::query(
        "UPDATE deliveries SET state='sending', attempts=attempts+1, next_at=?
         WHERE id=(SELECT id FROM deliveries
                   WHERE state='pending' AND destination=? AND next_at<=?
                   ORDER BY next_at, created_at LIMIT 1)
         RETURNING *",
    )
    .bind(now.timestamp_millis() + LEASE_SECONDS * 1000)
    .bind(destination_str(destination))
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

/// Desktop notifications that are due. The caller shows them and acks.
pub async fn due(store: &Store, now: DateTime<Utc>) -> Result<Vec<Delivery>> {
    let rows = sqlx::query(
        "SELECT * FROM deliveries
         WHERE destination='desktop' AND state='pending' AND next_at<=?
         ORDER BY created_at",
    )
    .bind(now.timestamp_millis())
    .fetch_all(store.pool())
    .await?;
    rows.iter().map(from_row).collect()
}

/// The consumer confirms it showed these; a notification is at-most-once.
pub async fn ack(store: &Store, ids: &[String], now: DateTime<Utc>) -> Result<usize> {
    let mut acked = 0;
    for id in ids {
        let result = sqlx::query(
            "UPDATE deliveries SET state='sent', result='已显示', sent_at=?
             WHERE id=? AND state='pending'",
        )
        .bind(now.timestamp_millis())
        .bind(id)
        .execute(store.pool())
        .await?;
        acked += result.rows_affected() as usize;
    }
    Ok(acked)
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
            next_at: None,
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
        assert!(claim(&store, DeliveryDestination::Lark, now).await.unwrap().is_some());
        // The lease is still live, so nothing else may claim it.
        assert!(claim(&store, DeliveryDestination::Lark, now).await.unwrap().is_none());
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
        claim(&store, DeliveryDestination::Lark, now).await.unwrap();

        let retry = fail(&store, &queued.id, "网络错误", now).await.unwrap();
        assert_eq!(retry.state, DeliveryState::Pending);
        assert_eq!(retry.attempts, 1);
        // Not due yet, so the backoff is respected.
        assert!(claim(&store, DeliveryDestination::Lark, now).await.unwrap().is_none());

        let mut due = now + Duration::minutes(5);
        for _ in 0..MAX_ATTEMPTS {
            if claim(&store, DeliveryDestination::Lark, due).await.unwrap().is_none() {
                break;
            }
            fail(&store, &queued.id, "网络错误", due).await.unwrap();
            due += Duration::minutes(5);
        }
        let stored = get(&store, &queued.id).await.unwrap().unwrap();
        assert_eq!(stored.state, DeliveryState::Failed);
        assert_eq!(stored.attempts, MAX_ATTEMPTS);
        assert!(claim(&store, DeliveryDestination::Lark, due + Duration::days(1)).await.unwrap().is_none());
    }

    #[test]
    fn quiet_hours_cover_overnight_and_same_day_windows() {
        let overnight = QuietHours {
            start: "22:00".into(),
            end: "08:00".into(),
        };
        let at = |hour, minute| {
            NaiveDateTime::parse_from_str(
                &format!("2026-03-01 {hour:02}:{minute:02}:00"),
                "%Y-%m-%d %H:%M:%S",
            )
            .unwrap()
        };
        // Inside the window, before midnight: held until tomorrow morning.
        assert_eq!(
            quiet_end(&overnight, at(23, 30)),
            Some(at(8, 0) + Duration::days(1))
        );
        // Inside the window, after midnight: held until this morning.
        assert_eq!(quiet_end(&overnight, at(2, 0)), Some(at(8, 0)));
        // Outside the window on both sides.
        assert_eq!(quiet_end(&overnight, at(21, 59)), None);
        assert_eq!(quiet_end(&overnight, at(8, 0)), None);

        let daytime = QuietHours {
            start: "12:00".into(),
            end: "13:30".into(),
        };
        assert_eq!(quiet_end(&daytime, at(12, 30)), Some(at(13, 30)));
        assert_eq!(quiet_end(&daytime, at(13, 30)), None);
        assert_eq!(quiet_end(&daytime, at(11, 0)), None);
    }

    #[test]
    fn quiet_hours_must_be_a_real_window() {
        assert!(validate_quiet_hours(&QuietHours {
            start: "22:00".into(),
            end: "08:00".into()
        })
        .is_ok());
        assert!(validate_quiet_hours(&QuietHours {
            start: "22:00".into(),
            end: "22:00".into()
        })
        .is_err());
        assert!(validate_quiet_hours(&QuietHours {
            start: "25:00".into(),
            end: "08:00".into()
        })
        .is_err());
    }

    #[tokio::test]
    async fn held_notifications_wait_for_the_window_to_end() {
        let store = store().await;
        let now = Utc::now();
        let mut notification = new("approval:a1");
        notification.destination = DeliveryDestination::Desktop;
        notification.next_at = Some(now + Duration::hours(6));
        enqueue(&store, notification).await.unwrap();

        assert!(due(&store, now).await.unwrap().is_empty());
        let released = due(&store, now + Duration::hours(7)).await.unwrap();
        assert_eq!(released.len(), 1);
        assert_eq!(ack(&store, &[released[0].id.clone()], now).await.unwrap(), 1);
        // Ack is at-most-once: a second ack changes nothing.
        assert_eq!(ack(&store, &[released[0].id.clone()], now).await.unwrap(), 0);
        assert!(due(&store, now + Duration::hours(8)).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn desktop_notifications_are_left_for_the_renderer() {
        let store = store().await;
        let mut notification = new("approval:desktop");
        notification.destination = DeliveryDestination::Desktop;
        enqueue(&store, notification).await.unwrap();

        // The worker only sends what it has a sender for.
        assert!(claim(&store, DeliveryDestination::Lark, Utc::now())
            .await
            .unwrap()
            .is_none());
        let due = due(&store, Utc::now()).await.unwrap();
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].attempts, 0);
    }

    #[tokio::test]
    async fn sent_deliveries_are_never_claimed_again() {
        let store = store().await;
        let now = Utc::now();
        let queued = enqueue(&store, new("action:a1")).await.unwrap();
        claim(&store, DeliveryDestination::Lark, now).await.unwrap();
        let sent = mark_sent(&store, &queued.id, "已回复飞书消息").await.unwrap();
        assert_eq!(sent.state, DeliveryState::Sent);
        assert!(sent.sent_at.is_some());
        assert!(claim(&store, DeliveryDestination::Lark, now + Duration::days(1)).await.unwrap().is_none());
    }
}
