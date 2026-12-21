//! User-maintained memory documents shared across sessions.
//!
//! Markdown files under `<AGENTA_HOME>/memory/` are the single source of
//! truth: `global/`, `projects/<project_id>/` and `todos/<todo_id>/`, each with
//! an auto-generated `index.md`. SQLite is only read once to export legacy
//! rows; every read and write after that goes through the filesystem with a
//! lightweight mtime cache so external edits are picked up without a restart.
mod disk;

#[cfg(test)]
mod tests;

use crate::Store;
use agenta_protocol::{AddMemoryParams, Memory, MemoryScope, UpdateMemoryParams};
use anyhow::Result;
use chrono::{DateTime, Utc};
use std::collections::HashMap;
use std::path::PathBuf;

/// Scope id used for global memories. Historical callers and migrated rows
/// already depend on the literal value.
pub const GLOBAL_SCOPE_ID: &str = "global";

/// Recommended ceiling for a single `always` rule. Longer rules are still
/// saved in full; the UI warns instead of truncating user content.
pub const ALWAYS_RULE_RECOMMENDED_CHARS: usize = 500;
/// Budget for all `always` rules injected into one session.
pub const ALWAYS_RULES_MAX_CHARS: usize = 4000;
/// Budget for the injected on-demand memory index, in lines.
pub const MEMORY_INDEX_MAX_LINES: usize = 200;
/// Budget for the injected on-demand memory index, in characters.
pub const MEMORY_INDEX_MAX_CHARS: usize = 6000;

#[derive(Clone)]
pub(crate) struct CachedFile {
    pub(super) modified: Option<(u64, u32)>,
    pub(super) len: u64,
    pub(super) memory: Option<Memory>,
}

/// In-memory scan cache and coordination lock shared by every clone of a
/// `Store`. The cache is keyed by canonical file path and validated by
/// `(mtime, len)` on each directory scan.
pub(crate) struct MemoryState {
    pub(super) cache: std::sync::Mutex<HashMap<PathBuf, CachedFile>>,
    pub(super) lock: tokio::sync::RwLock<()>,
}

impl Default for MemoryState {
    fn default() -> Self {
        Self {
            cache: std::sync::Mutex::new(HashMap::new()),
            lock: tokio::sync::RwLock::new(()),
        }
    }
}

pub(crate) use disk::scope_id_is_safe;

/// Canonical root directory for Markdown memory files.
pub fn root(store: &Store) -> PathBuf {
    disk::memory_root(store)
}

/// Export legacy SQLite rows once and make sure the startup marker is set.
pub(crate) async fn migrate(store: &Store) -> Result<()> {
    let _guard = store.memory.lock.write().await;
    disk::migrate_unlocked(store).await
}

/// Remove the whole Markdown tree, used by `Store::clear_all`.
pub(crate) async fn clear(store: &Store) -> Result<()> {
    let _guard = store.memory.lock.write().await;
    disk::clear_unlocked(store).await
}

/// Whether any active memory was written by this session; deleting the
/// session is blocked until those files are removed.
pub(crate) async fn referenced_by_session(store: &Store, session_id: &str) -> Result<bool> {
    let _guard = store.memory.lock.read().await;
    disk::referenced_by_session_unlocked(store, session_id).await
}

pub async fn list(store: &Store, scope: MemoryScope, scope_id: &str) -> Result<Vec<Memory>> {
    let _guard = store.memory.lock.read().await;
    let scope_id = disk::normalize_scope_id(scope, scope_id)?;
    disk::list_scope_unlocked(store, scope, &scope_id).await
}

/// Everything the UI needs for its memory panels.
pub async fn all(store: &Store) -> Result<Vec<Memory>> {
    let _guard = store.memory.lock.read().await;
    disk::all_unlocked(store).await
}

pub async fn get(store: &Store, id: &str) -> Result<Option<Memory>> {
    let _guard = store.memory.lock.read().await;
    disk::get_unlocked(store, id).await
}

/// Search every scope the session can see. `query` matches title or content
/// case-insensitively; an empty query returns the most recent entries.
pub async fn search(
    store: &Store,
    scopes: &[(MemoryScope, String)],
    query: Option<&str>,
    limit: u32,
) -> Result<Vec<Memory>> {
    let _guard = store.memory.lock.read().await;
    disk::search_unlocked(store, scopes, query, limit).await
}

pub async fn add(store: &Store, params: AddMemoryParams, now: DateTime<Utc>) -> Result<Memory> {
    let _guard = store.memory.lock.write().await;
    disk::add_unlocked(store, params, now).await
}

/// Writing the same conclusion twice refreshes it instead of duplicating it.
/// Agent writes stay `on_demand` so summaries never silently become rules.
pub async fn remember(
    store: &Store,
    scope: MemoryScope,
    scope_id: &str,
    content: &str,
    source_session_id: Option<&str>,
    now: DateTime<Utc>,
) -> Result<Memory> {
    let _guard = store.memory.lock.write().await;
    disk::remember_unlocked(store, scope, scope_id, content, source_session_id, now).await
}

pub async fn update(
    store: &Store,
    params: UpdateMemoryParams,
    now: DateTime<Utc>,
) -> Result<Option<Memory>> {
    let _guard = store.memory.lock.write().await;
    disk::update_unlocked(store, params, now).await
}

pub async fn delete(store: &Store, id: &str) -> Result<bool> {
    let _guard = store.memory.lock.write().await;
    disk::delete_unlocked(store, id).await
}

/// Remove every memory in one scope and delete its directory.
pub async fn delete_for_scope(store: &Store, scope: MemoryScope, scope_id: &str) -> Result<u64> {
    let _guard = store.memory.lock.write().await;
    disk::delete_for_scope_unlocked(store, scope, scope_id).await
}

/// Number of read-only legacy entries archived under `_legacy/`.
pub async fn legacy_count(store: &Store) -> Result<usize> {
    let _guard = store.memory.lock.read().await;
    disk::legacy_count_unlocked(store).await
}
