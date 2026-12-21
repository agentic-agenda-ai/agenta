//! Process-local diagnostics. Never retain parameter values, paths or whole frames.
use agenta_protocol::{
    ProtocolDriftCategory as Category, ProtocolDriftRecord as Record, RuntimeInfo, RuntimeKind,
};
use chrono::Utc;
use serde_json::Value;
use std::collections::{BTreeMap, HashSet, VecDeque};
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
    // A bounded warning budget outlives FIFO eviction. Cycling through 65
    // different symbols must not continuously wake the UI and write logs.
    warned: BTreeMap<RuntimeKind, HashSet<(Category, String)>>,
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
        let warned = self.warned.entry(kind).or_default();
        let first = warned.len() < LIMIT * 2 && warned.insert((category, symbol.clone()));
        entries.push_back(Record {
            category,
            symbol,
            runtime_version: version.cloned(),
            first_seen_at: now,
            last_seen_at: now,
            count: 1,
        });
        first
    }
}

fn safe_identifier(name: &str) -> &str {
    // Protocol names are short identifiers, optionally separated by slashes.
    // Discard paths, token-like segments, URLs, IDs and unstructured text.
    if name.len() <= 96
        && name.split('/').all(|part| {
            let lower = part.to_ascii_lowercase();
            part.len() <= 48
                && part.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
                && part
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
                && ![
                    "sk-",
                    "sk_",
                    "ghp_",
                    "github_pat_",
                    "eyj",
                    "bearer",
                    "token-",
                    "secret-",
                    "xox",
                    "akia",
                ]
                .iter()
                .any(|prefix| lower.starts_with(prefix))
                && !part
                    .as_bytes()
                    .windows(8)
                    .any(|w| w.iter().all(u8::is_ascii_digit))
                && !(part.len() >= 16 && part.bytes().all(|b| b.is_ascii_hexdigit()))
        })
    {
        name
    } else {
        "<invalid>"
    }
}

fn version_number(value: &str) -> Option<String> {
    value.split_ascii_whitespace().find_map(|word| {
        let version = word.strip_prefix('v').unwrap_or(word);
        (version.len() <= 32
            && (2..=4).contains(&version.split('.').count())
            && version
                .split('.')
                .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit())))
        .then(|| version.to_owned())
    })
}

fn record(kind: RuntimeKind, category: Category, prefix: &str, name: &str) {
    let symbol = format!("{prefix}.{}", safe_identifier(name));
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
    let mut recorder = RECORDER.lock().unwrap_or_else(|p| p.into_inner());
    recorder.records.remove(&kind);
    recorder.warned.remove(&kind);
    drop(recorder);
    CHANGES.send_replace(());
}

// Overlay at the daemon boundary. Diagnostics must not enter persistent
// account data, authentication state, catalog cache or chat history.
pub fn decorate(infos: &mut [RuntimeInfo]) {
    let mut recorder = RECORDER.lock().unwrap_or_else(|p| p.into_inner());
    for info in infos {
        if let Some(version) = info.version.as_deref().and_then(version_number) {
            recorder.versions.insert(info.kind, version);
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
    fn filters_sensitive_names_and_retains_only_version_numbers() {
        for name in [
            "sk-testsecret",
            "/Users/name",
            "token-value",
            "user/12345678",
            "a b",
            "https://example.com",
        ] {
            assert_eq!(safe_identifier(name), "<invalid>");
        }
        assert_eq!(safe_identifier("client/newMethod"), "client/newMethod");
        assert_eq!(
            version_number("codex-cli 0.179.0 private").as_deref(),
            Some("0.179.0")
        );
        assert_eq!(version_number("secret-123456789"), None);
    }

    #[test]
    fn rotating_symbols_do_not_repeatedly_warn_after_eviction() {
        let mut recorder = ProtocolDriftRecorder::default();
        for n in 0..500 {
            assert_eq!(
                recorder.record(
                    RuntimeKind::Claude,
                    Category::UnknownItemField,
                    (n % (LIMIT + 1)).to_string()
                ),
                n <= LIMIT
            );
        }
    }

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
