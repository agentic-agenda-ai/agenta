//! Schema and credential helpers retained from private Todo collaboration.
use crate::{new_id, Store};
use anyhow::Result;
use chrono::Utc;
use sha2::{Digest, Sha256};

pub(crate) async fn migrate(store: &Store) -> Result<()> {
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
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
        sqlx::query(sql).execute(&mut *tx).await?;
    }
    // Private Todo invitations are retired. Preserve their records and votes.
    sqlx::query("UPDATE todo_shares SET revoked_at=? WHERE revoked_at IS NULL")
        .bind(Utc::now().timestamp_millis())
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}

pub(crate) fn secret() -> String {
    format!("{}{}", new_id(), new_id())
}

pub(crate) fn digest(secret: &str) -> Vec<u8> {
    Sha256::digest(secret.as_bytes()).to_vec()
}

#[cfg(test)]
mod tests;
