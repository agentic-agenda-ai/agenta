//! Process-local diagnostics. Never retain parameter values, paths or whole frames.
use agenta_protocol::{
    ProtocolDriftCategory as Category, ProtocolDriftRecord as Record, RuntimeInfo, RuntimeKind,
};
use chrono::Utc;
use serde_json::Value;
use std::collections::{BTreeMap, VecDeque};
use std::sync::{LazyLock, Mutex};
use tokio::sync::watch;

const LIMIT: usize = 64;
static CODEX: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("codex/known_protocol.json")).expect("reviewed Codex schema")
});
static RECORDER: LazyLock<Mutex<ProtocolDriftRecorder>> = LazyLock::new(Default::default);
// Only additions and clears wake the daemon. A repeated hit must not fan
// out large model catalogs over WebSocket for each token.
static CHANGES: LazyLock<watch::Sender<()>> = LazyLock::new(|| watch::channel(()).0);

#[derive(Default)]
struct ProtocolDriftRecorder {
    records: BTreeMap<RuntimeKind, VecDeque<Record>>,
    versions: BTreeMap<RuntimeKind, String>,
}

impl ProtocolDriftRecorder {
    fn record(&mut self, kind: RuntimeKind, category: Category, symbol: String) -> bool {
        let now = Utc::now();
        let entries = self.records.entry(kind).or_default();
        let version = self.versions.get(&kind);
        if let Some(entry) = entries
            .iter_mut()
            .find(|r| r.category == category && r.symbol == symbol)
        {
            entry.count = entry.count.saturating_add(1);
            entry.last_seen_at = now;
            entry.runtime_version = version.cloned();
            return false;
        }
        if entries.len() >= LIMIT {
            entries.pop_front();
        }
        entries.push_back(Record {
            category,
            symbol,
            runtime_version: version.cloned(),
            first_seen_at: now,
            last_seen_at: now,
            count: 1,
        });
        true
    }
}

fn record(kind: RuntimeKind, category: Category, prefix: &str, name: &str) {
    // Identifiers are untrusted. Drop non-protocol strings instead of logging
    // URLs, user text or malformed input under arbitrary attacker-controlled keys.
    let safe = if !name.is_empty()
        && name.len() <= 96
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-/".contains(&b))
        && !name.starts_with('/')
    {
        name
    } else {
        "<invalid>"
    };
    let symbol = format!("{prefix}.{safe}");
    let first =
        RECORDER
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .record(kind, category, symbol.clone());
    if first {
        tracing::warn!(?kind, ?category, %symbol, "runtime protocol drift");
        CHANGES.send_replace(());
    }
}

pub fn subscribe() -> watch::Receiver<()> {
    CHANGES.subscribe()
}

pub fn snapshot(kind: RuntimeKind) -> Vec<Record> {
    let recorder = RECORDER.lock().unwrap_or_else(|p| p.into_inner());
    recorder
        .records
        .get(&kind)
        .into_iter()
        .flatten()
        .cloned()
        .collect()
}

pub fn clear(kind: RuntimeKind) {
    RECORDER
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .records
        .remove(&kind);
    CHANGES.send_replace(());
}

// Overlay at the daemon boundary. Diagnostics must not enter persistent
// account data, authentication state, catalog cache or chat history.
pub fn decorate(infos: &mut [RuntimeInfo]) {
    let mut recorder = RECORDER.lock().unwrap_or_else(|p| p.into_inner());
    for info in infos {
        if let Some(version) = &info.version {
            recorder.versions.insert(info.kind, version.clone());
        }
        info.protocol_diagnostics = recorder
            .records
            .get(&info.kind)
            .into_iter()
            .flatten()
            .cloned()
            .collect();
    }
}

pub(crate) fn codex_item(item_type: &str, item: &Value) {
    let item_keys = &CODEX["surface"]["items"][item_type];
    if item_keys.is_null() {
        record(
            RuntimeKind::Codex,
            Category::UnknownItemType,
            "codex.item",
            item_type,
        );
    } else if let Some(fields) = item.as_object() {
        // The reviewed schema also registers intentionally ignored keys
        // (including agentMessage.memoryCitation and moderation).
        for (key, value) in fields {
            if !value.is_null() && item_keys.get(key).is_none() {
                record(
                    RuntimeKind::Codex,
                    Category::UnknownItemField,
                    &format!("codex.item.{item_type}"),
                    key,
                );
            }
        }
    }
}

pub(crate) fn codex_notification(method: &str) {
    if !method.starts_with("codex/event/")
        && CODEX["surface"]["notifications"].get(method).is_none()
    {
        record(
            RuntimeKind::Codex,
            Category::UnhandledNotification,
            "codex.notification",
            method,
        );
    }
}

pub(crate) fn unsupported_request(kind: RuntimeKind, method: &str) {
    let prefix = if kind == RuntimeKind::Codex {
        "codex.serverRequest"
    } else {
        "acp.serverRequest"
    };
    record(kind, Category::UnsupportedServerRequest, prefix, method);
}

pub(crate) fn acp_update(kind: RuntimeKind, update: &str) {
    record(
        kind,
        Category::UnhandledSessionUpdate,
        "acp.sessionUpdate",
        update,
    );
}

pub(crate) fn acp_notification(kind: RuntimeKind, method: &str) {
    record(
        kind,
        Category::UnhandledNotification,
        "acp.notification",
        method,
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn fifo_is_bounded_per_runtime_and_logs_once_per_key() {
        let mut recorder = ProtocolDriftRecorder::default();
        for kind in [RuntimeKind::Codex, RuntimeKind::Claude] {
            recorder.versions.insert(kind, "fixture".into());
            for i in 0..=LIMIT {
                for hit in 0..5 {
                    assert_eq!(
                        recorder.record(kind, Category::UnknownItemField, i.to_string()),
                        hit == 0
                    );
                }
            }
        }
        for records in recorder.records.values() {
            assert_eq!(records.len(), LIMIT);
            assert_eq!(records[0].symbol, "1");
            assert!(records.iter().all(|r| r.count == 5
                && r.last_seen_at >= r.first_seen_at
                && r.runtime_version.as_deref() == Some("fixture")));
        }
    }
}
