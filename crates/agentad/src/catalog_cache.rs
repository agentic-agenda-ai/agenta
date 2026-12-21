//! Capability probes are independent of a Todo, its grants and its checkout.
//! A detached refresh owns its slot, so invalidation also fences late results.
use agenta_protocol::{RuntimeInfo, RuntimeKind};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap},
    future::Future,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::Mutex as AsyncMutex;

const SOFT: Duration = Duration::from_secs(300);
const HARD: Duration = Duration::from_secs(1800);
const RETRY: Duration = Duration::from_secs(5);
pub type Env = BTreeMap<String, String>;

pub fn fingerprint(runtime: RuntimeKind, path: Option<&str>, env: &Env) -> String {
    let executable =
        agenta_runtime::runtime_env::configured_binary(env).or_else(|| path.map(PathBuf::from));
    let binary = executable.map(|path| {
        let canonical = path.canonicalize().unwrap_or(path);
        let stat = canonical
            .metadata()
            .ok()
            .map(|m| (m.len(), m.modified().ok()));
        (canonical.into_os_string().into_encoded_bytes(), stat)
    });
    let resolved = agenta_runtime::runtime_env::resolve_runtime_env(runtime, env);
    // Never put raw environment values or credentials in a key or on disk.
    let prefix = runtime.as_str().to_ascii_uppercase();
    let process = [
        "PATH".to_owned(),
        format!("{prefix}_HOME"),
        format!("AGENTA_{prefix}_HOME"),
        format!("AGENTA_{prefix}_BIN"),
        format!("AGENTA_{prefix}_ACP_CMD"),
    ]
    .map(|key| std::env::var(key).ok());
    let identity = (runtime, binary, env, resolved.vars, process);
    format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(&identity).expect("runtime identity"))
    )
}

#[derive(Debug, Clone, Hash, PartialEq, Eq)]
pub struct Key {
    pub runtime: RuntimeKind,
    pub fingerprint: String,
    pub account: Option<String>,
}

#[derive(Debug, Clone, Hash, PartialEq, Eq)]
pub struct CommandKey {
    pub provider: Key,
    pub cwd: Option<PathBuf>,
    pub isolated: bool,
    pub skills: Vec<String>,
}

#[derive(Default)]
pub struct Catalogs {
    // One instance per AppState (and therefore per AGENTA_HOME).
    pub runtime: Cache<Key>,
    pub commands: Cache<CommandKey>,
    disk: AsyncMutex<Vec<Snapshot>>,
}

impl Catalogs {
    pub fn invalidate(&self, kind: RuntimeKind) {
        self.runtime
            .0
            .lock()
            .unwrap()
            .retain(|key, _| key.runtime != kind);
        self.commands
            .0
            .lock()
            .unwrap()
            .retain(|key, _| key.provider.runtime != kind);
    }
}

struct Entry {
    value: Value,
    refresh_at: Instant,
    expires: Instant,
}

#[derive(Default)]
struct Slot {
    entry: Mutex<Option<Entry>>,
    refresh: Arc<AsyncMutex<()>>,
}

pub struct Cache<K>(Mutex<HashMap<K, Arc<Slot>>>);

impl<K> Default for Cache<K> {
    fn default() -> Self {
        Self(Mutex::new(HashMap::new()))
    }
}

impl<K: Eq + std::hash::Hash> Cache<K> {
    pub async fn get<F>(&self, key: K, soft: Duration, hard: Duration, load: F) -> Value
    where
        F: Future<Output = Result<Value, Value>> + Send + 'static,
    {
        let slot = {
            let mut slots = self.0.lock().unwrap();
            slots.retain(|_, s| {
                Arc::strong_count(s) > 1
                    || s.entry
                        .lock()
                        .unwrap()
                        .as_ref()
                        .is_some_and(|e| e.expires > Instant::now())
            });
            slots.entry(key).or_default().clone()
        };
        let stale = {
            let guard = slot.entry.lock().unwrap();
            guard
                .as_ref()
                .filter(|e| e.expires > Instant::now())
                .map(|e| (e.value.clone(), e.refresh_at))
        };
        if let Some((value, at)) = stale {
            if at <= Instant::now() {
                if let Ok(leader) = slot.refresh.clone().try_lock_owned() {
                    tokio::spawn(async move {
                        let _leader = leader;
                        slot.resolve(soft, hard, load).await
                    });
                }
            }
            return value;
        }
        // Finish closing the provider even if the requesting draft disappears.
        tokio::spawn(async move {
            let _leader = slot.refresh.clone().lock_owned().await;
            slot.resolve(soft, hard, load).await
        })
        .await
        .unwrap_or_else(|_| serde_json::json!({"status":"unavailable"}))
    }

    pub async fn capabilities<F>(&self, key: K, load: F) -> Value
    where
        F: Future<Output = Result<Value, Value>> + Send + 'static,
    {
        self.get(key, SOFT, HARD, load).await
    }
}

impl Slot {
    async fn resolve(
        self: Arc<Self>,
        soft: Duration,
        hard: Duration,
        load: impl Future<Output = Result<Value, Value>>,
    ) -> Value {
        if let Some(entry) = self
            .entry
            .lock()
            .unwrap()
            .as_ref()
            .filter(|e| e.refresh_at > Instant::now())
        {
            return entry.value.clone();
        }
        let result = load.await;
        let now = Instant::now();
        let mut entry = self.entry.lock().unwrap();
        let (value, retry, ttl) = match result {
            Ok(value) => (value, soft, hard),
            Err(error) => {
                if let Some(old) = entry.as_mut().filter(|e| e.expires > now) {
                    old.refresh_at = (now + RETRY).min(old.expires);
                    return old.value.clone();
                }
                (error, RETRY, RETRY)
            }
        };
        *entry = Some(Entry {
            value: value.clone(),
            refresh_at: now + retry,
            expires: now + ttl,
        });
        value
    }
}

const FILE: &str = "runtimes/runtime-catalog-cache.json";
type Environments = BTreeMap<String, Env>;
type Config = BTreeMap<String, agenta_protocol::RuntimeSettings>;

#[derive(serde::Serialize, serde::Deserialize)]
struct Snapshot {
    fingerprint: String,
    account: Option<String>,
    saved: chrono::DateTime<chrono::Utc>,
    info: RuntimeInfo,
}

fn disk_identity(info: &RuntimeInfo, env: &Environments, config: &Config) -> String {
    let name = info.kind.as_str();
    let id = fingerprint(
        info.kind,
        info.path.as_deref(),
        env.get(name).unwrap_or(&Env::new()),
    );
    let inputs = (id, config.get(name));
    format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(&inputs).expect("runtime settings"))
    )
}

impl Snapshot {
    fn valid(&self, env: &Environments, config: &Config) -> bool {
        let age = chrono::Utc::now().signed_duration_since(self.saved);
        age.to_std().is_ok_and(|ttl| ttl < HARD)
            && self.fingerprint == disk_identity(&self.info, env, config)
    }
}

impl Catalogs {
    pub async fn restore(
        &self,
        home: &Path,
        env: &Environments,
        config: &Config,
    ) -> Option<Vec<RuntimeInfo>> {
        let bytes = tokio::fs::read(home.join(FILE)).await.ok()?;
        let mut rows: Vec<Snapshot> = serde_json::from_slice(&bytes).ok()?;
        rows.retain(|s| s.valid(env, config));
        // One invalidated runtime must not delay other providers on startup.
        let warm = rows.iter().any(|s| s.account.is_none());
        let runtimes = warm.then(|| {
            agenta_runtime::detect::detected_kinds(agenta_runtime::detect::fake_runtime_enabled())
                .map(|kind| {
                    rows.iter()
                        .find(|s| s.account.is_none() && s.info.kind == kind)
                        .map(|s| s.info.clone())
                        .unwrap_or_else(|| {
                            let enabled =
                                config.get(kind.as_str()).and_then(|c| c.enabled) != Some(false);
                            agenta_runtime::detect::pending_runtime(kind, enabled)
                        })
                })
                .collect()
        });
        *self.disk.lock().await = rows;
        runtimes
    }

    /// SQLite also holds account snapshots, but it has no fingerprint. A stale
    /// persisted selector must never override an invalidated account catalog.
    pub async fn account_mode(
        &self,
        id: &str,
        kind: RuntimeKind,
    ) -> Option<agenta_protocol::RuntimeModeOption> {
        let rows = self.disk.lock().await;
        rows.iter()
            .find(|s| {
                s.account.as_deref() == Some(id)
                    && s.info.kind == kind
                    && chrono::Utc::now()
                        .signed_duration_since(s.saved)
                        .to_std()
                        .is_ok_and(|ttl| ttl < HARD)
            })
            .and_then(|s| s.info.permission_mode_option.clone())
    }

    pub async fn remember(
        &self,
        home: &Path,
        env: &Environments,
        config: &Config,
        account: Option<&str>,
        infos: &mut [RuntimeInfo],
    ) {
        let mut rows = self.disk.lock().await;
        for info in infos {
            let matches =
                |s: &Snapshot| s.info.kind == info.kind && s.account.as_deref() == account;
            if info.enabled && info.permission_mode_option.is_none() {
                if let Some(old) = rows.iter().find(|s| {
                    matches(s)
                        && s.valid(env, config)
                        && s.fingerprint == disk_identity(info, env, config)
                        && s.info.permission_mode_option.is_some()
                }) {
                    // Keep the last good menu without extending its deadline or restoring auth.
                    info.permission_mode_option
                        .clone_from(&old.info.permission_mode_option);
                    continue;
                }
            }
            rows.retain(|s| !matches(s));
            let mut snapshot = info.clone();
            snapshot.detail.clear();
            snapshot.account_label = None;
            snapshot.diagnostic_error = None;
            rows.push(Snapshot {
                fingerprint: disk_identity(info, env, config),
                account: account.map(str::to_owned),
                saved: chrono::Utc::now(),
                info: snapshot,
            });
        }
        Self::write(home, &rows).await;
    }

    pub async fn forget_account(&self, home: &Path, id: &str) {
        let mut rows = self.disk.lock().await;
        rows.retain(|s| s.account.as_deref() != Some(id));
        Self::write(home, &rows).await;
    }

    pub async fn forget(&self, home: &Path, kind: RuntimeKind) {
        self.invalidate(kind);
        let mut rows = self.disk.lock().await;
        rows.retain(|s| s.info.kind != kind);
        Self::write(home, &rows).await;
    }

    async fn write(home: &Path, rows: &[Snapshot]) {
        let path = home.join(FILE);
        let tmp = path.with_extension(uuid::Uuid::new_v4().to_string());
        let result: anyhow::Result<()> = async {
            use tokio::io::AsyncWriteExt;
            tokio::fs::create_dir_all(home.join("runtimes")).await?;
            let mut options = tokio::fs::OpenOptions::new();
            options.create_new(true).write(true);
            #[cfg(unix)]
            options.mode(0o600);
            let mut file = options.open(&tmp).await?;
            file.write_all(&serde_json::to_vec(rows)?).await?;
            file.flush().await?;
            tokio::fs::rename(&tmp, path).await?;
            Ok(())
        }
        .await;
        if let Err(error) = result {
            let _ = tokio::fs::remove_file(tmp).await;
            tracing::warn!(%error, "could not persist runtime catalog");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[tokio::test]
    async fn concurrent_cold_and_stale_loads_share_one_probe_and_keep_success() {
        let cache = Arc::new(Cache::default());
        let probes = Arc::new(AtomicUsize::new(0));
        let mut tasks = tokio::task::JoinSet::new();
        for _ in 0..16 {
            let cache = cache.clone();
            let probes = probes.clone();
            tasks.spawn(async move {
                cache
                    .capabilities(1, async move {
                        probes.fetch_add(1, Ordering::SeqCst);
                        Ok(json!("ready"))
                    })
                    .await
            });
        }
        while let Some(result) = tasks.join_next().await {
            assert_eq!(result.unwrap(), "ready");
        }
        assert_eq!(probes.load(Ordering::SeqCst), 1);
        let slot = cache.0.lock().unwrap()[&1].clone();
        slot.entry.lock().unwrap().as_mut().unwrap().refresh_at = Instant::now();
        let gate = Arc::new(tokio::sync::Notify::new());
        for _ in 0..16 {
            let probes = probes.clone();
            let gate = gate.clone();
            let value = cache
                .capabilities(1, async move {
                    probes.fetch_add(1, Ordering::SeqCst);
                    gate.notified().await;
                    Err(json!("unavailable"))
                })
                .await;
            assert_eq!(value, "ready");
        }
        gate.notify_one();
        drop(slot.refresh.lock().await);
        assert_eq!(probes.load(Ordering::SeqCst), 2);
        assert_eq!(
            cache
                .capabilities(1, async { Ok(json!("unexpected")) })
                .await,
            "ready"
        );
        slot.entry.lock().unwrap().as_mut().unwrap().expires = Instant::now();
        drop(slot);
        assert_eq!(
            cache.capabilities(1, async { Ok(json!("fresh")) }).await,
            "fresh"
        );
    }

    #[tokio::test]
    async fn restart_restores_only_current_binary_and_environment_without_secrets(
    ) -> anyhow::Result<()> {
        let home = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        tokio::fs::create_dir(&home).await?;
        let bin = home.join("binary");
        tokio::fs::write(&bin, "test").await?;
        let cache = Catalogs::default();
        let config = Config::new();
        let mut env = Environments::new();
        let mut infos = Vec::new();
        for kind in
            agenta_runtime::detect::detected_kinds(agenta_runtime::detect::fake_runtime_enabled())
        {
            let mut disabled = agenta_protocol::RuntimeSettings::default();
            disabled.enabled = Some(false);
            let mut info =
                agenta_runtime::detect::detect_one(&home, kind, &Env::new(), &disabled, None).await;
            info.enabled = true;
            info.path = Some(bin.to_string_lossy().into_owned());
            info.permission_mode_option = Some(serde_json::from_value(json!({
                "id":"mode","name":"Mode","currentValue":"plan","choices":[{"value":"plan"}]
            }))?);
            infos.push(info);
        }
        env.insert(
            infos[0].kind.as_str().into(),
            Env::from([("TEST_KEY".into(), "sensitive value".into())]),
        );
        cache.remember(&home, &env, &config, None, &mut infos).await;
        infos[0].permission_mode_option = None;
        cache
            .remember(&home, &env, &config, None, &mut infos[..1])
            .await;
        assert!(infos[0].permission_mode_option.is_some());
        infos[0]
            .permission_mode_option
            .as_mut()
            .unwrap()
            .current_value = Some("account".into());
        cache
            .remember(&home, &env, &config, Some("other"), &mut infos[..1])
            .await;
        assert!(!tokio::fs::read_to_string(home.join(FILE))
            .await?
            .contains("sensitive value"));
        let restarted = Catalogs::default();
        let warm = restarted.restore(&home, &env, &config).await.unwrap();
        assert_eq!(
            warm[0]
                .permission_mode_option
                .as_ref()
                .unwrap()
                .current_value
                .as_deref(),
            Some("plan")
        );
        let account = restarted
            .account_mode("other", infos[0].kind)
            .await
            .unwrap();
        assert_eq!(account.current_value.as_deref(), Some("account"));
        let partial = restarted
            .restore(&home, &Environments::new(), &config)
            .await
            .unwrap();
        assert!(partial[0].permission_mode_option.is_none());
        assert!(partial[1].permission_mode_option.is_some());
        assert!(restarted
            .account_mode("other", infos[0].kind)
            .await
            .is_none());
        std::fs::File::open(&bin)?
            .set_modified(std::time::SystemTime::UNIX_EPOCH + Duration::from_secs(10))?;
        assert!(restarted.restore(&home, &env, &config).await.is_none());
        tokio::fs::remove_dir_all(home).await?;
        Ok(())
    }
}
