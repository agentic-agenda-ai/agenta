use agenta_protocol::{
    RuntimeKind, RuntimeSubscriptionQuota, SubscriptionQuotaLimit, SubscriptionQuotaStatus,
};
use chrono::Utc;
use std::collections::{hash_map::DefaultHasher, BTreeMap};
use std::future::Future;
use std::hash::{Hash, Hasher};
use std::path::Path;
use std::time::{Duration, Instant};
use tokio::process::Command;
use tokio::sync::Mutex;

use SubscriptionQuotaStatus::{Available, Unavailable, Unsupported};

mod antigravity;
mod codex;

const CODEX_PROBE_TIMEOUT: Duration = Duration::from_secs(8);
const FRESH_FOR: Duration = Duration::from_secs(60);
const RETRY_AFTER: Duration = Duration::from_secs(15);
const MAX_STALE_AGE: Duration = Duration::from_secs(10 * 60);
const MAX_OUTPUT_BYTES: u64 = 512 * 1024;

type ProbeResult = Result<Vec<SubscriptionQuotaLimit>, SubscriptionQuotaStatus>;
type CacheSlot = Mutex<Option<CachedQuota>>;

#[derive(Default)]
pub(crate) struct SubscriptionQuotas {
    codex: CacheSlot,
    antigravity: CacheSlot,
}

struct CachedQuota {
    key: u64,
    quota: RuntimeSubscriptionQuota,
    retry_at: Instant,
    stale_until: Option<Instant>,
}

impl SubscriptionQuotas {
    pub(crate) async fn read(
        &self,
        runtime: Option<RuntimeKind>,
        cwd: &Path,
        codex_home: &Path,
        runtime_env: &BTreeMap<String, BTreeMap<String, String>>,
    ) -> Vec<RuntimeSubscriptionQuota> {
        let read = |kind| self.read_one(kind, cwd, codex_home, runtime_env);
        if let Some(runtime) = runtime {
            return vec![read(runtime).await];
        }
        let (codex, antigravity) =
            tokio::join!(read(RuntimeKind::Codex), read(RuntimeKind::Antigravity));
        vec![codex, antigravity]
    }

    async fn read_one(
        &self,
        runtime: RuntimeKind,
        cwd: &Path,
        codex_home: &Path,
        runtime_env: &BTreeMap<String, BTreeMap<String, String>>,
    ) -> RuntimeSubscriptionQuota {
        let empty_env = BTreeMap::new();
        let env = runtime_env.get(runtime.as_str()).unwrap_or(&empty_env);
        match runtime {
            RuntimeKind::Codex => {
                let bin = crate::detect::codex_binary(env);
                read_cached(
                    &self.codex,
                    runtime,
                    cache_key((&bin, codex_home, env)),
                    codex::probe(bin.as_deref(), cwd, codex_home, env),
                )
                .await
            }
            RuntimeKind::Antigravity => {
                let bin = crate::runtime_env::configured_binary(env)
                    .filter(|path| {
                        path.file_name()
                            .is_some_and(|s| s == "antigravity" || s == "agy")
                    })
                    .or_else(crate::acp::antigravity_usage_binary);
                read_cached(
                    &self.antigravity,
                    runtime,
                    cache_key((&bin, env)),
                    antigravity::probe(bin.as_deref(), cwd, env),
                )
                .await
            }
            RuntimeKind::Dsh | RuntimeKind::Claude | RuntimeKind::Fake => {
                missing_quota(runtime, Unsupported)
            }
        }
    }
}

fn missing_quota(
    runtime: RuntimeKind,
    status: SubscriptionQuotaStatus,
) -> RuntimeSubscriptionQuota {
    RuntimeSubscriptionQuota {
        runtime,
        status,
        stale: false,
        updated_at: None,
        limits: Vec::new(),
    }
}

fn cache_key(config: impl Hash) -> u64 {
    let mut hasher = DefaultHasher::new();
    config.hash(&mut hasher);
    hasher.finish()
}

async fn read_cached(
    slot: &CacheSlot,
    runtime: RuntimeKind,
    key: u64,
    probe: impl Future<Output = ProbeResult>,
) -> RuntimeSubscriptionQuota {
    // Keep the slot locked through the bounded probe so overlapping reads use one result.
    let mut slot = slot.lock().await;
    let previous = slot.as_ref().filter(|entry| entry.key == key);
    if let Some(entry) = previous.filter(|entry| Instant::now() < entry.retry_at) {
        return entry.quota.clone();
    }

    let timeout = match runtime {
        RuntimeKind::Antigravity => antigravity::PROBE_TIMEOUT,
        _ => CODEX_PROBE_TIMEOUT,
    };
    let result = tokio::time::timeout(timeout, probe)
        .await
        .unwrap_or_else(|_| {
            tracing::debug!(?runtime, "subscription quota probe timed out");
            Err(Unavailable)
        });
    let now = Instant::now();
    let (quota, retry_at, stale_until) = match result {
        Ok(limits) => (
            RuntimeSubscriptionQuota {
                runtime,
                status: Available,
                stale: false,
                updated_at: Some(Utc::now()),
                limits,
            },
            now + FRESH_FOR,
            Some(now + MAX_STALE_AGE),
        ),
        Err(status) => {
            let stale = previous.and_then(|entry| {
                let until = entry.stale_until?;
                (status == Unavailable && now < until).then_some((entry, until))
            });
            if let Some((entry, until)) = stale {
                let mut quota = entry.quota.clone();
                quota.stale = true;
                (quota, (now + RETRY_AFTER).min(until), Some(until))
            } else {
                (missing_quota(runtime, status), now + RETRY_AFTER, None)
            }
        }
    };
    *slot = Some(CachedQuota {
        key,
        quota: quota.clone(),
        retry_at,
        stale_until,
    });
    quota
}

fn probe_command(
    bin: &Path,
    cwd: &Path,
    runtime: RuntimeKind,
    configured: &BTreeMap<String, String>,
) -> Command {
    let program = std::path::absolute(bin).unwrap_or_else(|_| bin.to_owned());
    let mut command = Command::new(program);
    command
        .current_dir(cwd)
        .envs(crate::runtime_env::resolve_runtime_env(runtime, configured).vars)
        .kill_on_drop(true);
    command
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use SubscriptionQuotaStatus::AuthRequired;

    fn reading() -> Vec<SubscriptionQuotaLimit> {
        vec![SubscriptionQuotaLimit {
            id: "codex:primary".into(),
            label: "Codex · 5h".into(),
            remaining_percent: Some(65.0),
            remaining: None,
            limit: None,
            unit: None,
            reset_at: None,
        }]
    }

    async fn expire(slot: &CacheSlot) {
        slot.lock().await.as_mut().unwrap().retry_at = Instant::now();
    }

    #[tokio::test]
    async fn overlapping_requests_share_one_probe_and_fresh_result() {
        let slot = CacheSlot::default();
        let calls = AtomicUsize::new(0);
        let probe = || async {
            calls.fetch_add(1, Ordering::SeqCst);
            tokio::task::yield_now().await;
            Ok(reading())
        };
        let get = || read_cached(&slot, RuntimeKind::Codex, 1, probe());
        let (first, second) = tokio::join!(get(), get());
        assert_eq!(first, second);
        assert_eq!(first, get().await);
        assert_eq!(first.status, Available);
        assert_eq!(first.limits, reading());
        assert!(!first.stale);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn stale_result_survives_transient_failure_until_its_deadline() {
        let slot = CacheSlot::default();
        let get = |result| read_cached(&slot, RuntimeKind::Codex, 1, std::future::ready(result));
        let first = get(Ok(reading())).await;
        expire(&slot).await;
        let stale = get(Err(Unavailable)).await;
        assert!(stale.stale);
        assert_eq!(stale.updated_at, first.updated_at);
        assert_eq!(stale.limits, first.limits);
        assert_eq!(stale.status, Available);

        {
            let mut guard = slot.lock().await;
            let entry = guard.as_mut().unwrap();
            entry.retry_at = Instant::now();
            entry.stale_until = Some(Instant::now());
        }
        let unavailable = get(Err(Unavailable)).await;
        assert_eq!(unavailable.status, Unavailable);
        assert!(!unavailable.stale);
        assert!(unavailable.updated_at.is_none());
        assert!(unavailable.limits.is_empty());
    }

    #[tokio::test]
    async fn stale_result_is_discarded_for_auth_unsupported_and_config_changes() {
        for (key, status) in [(1, AuthRequired), (1, Unsupported), (2, Unavailable)] {
            let slot = CacheSlot::default();
            let get = |key, result| {
                read_cached(&slot, RuntimeKind::Codex, key, std::future::ready(result))
            };
            get(1, Ok(reading())).await;
            expire(&slot).await;
            let quota = get(key, Err(status)).await;
            assert_eq!(quota.status, status);
            assert!(quota.limits.is_empty());
            assert!(quota.updated_at.is_none());
            assert!(!quota.stale);
        }
    }
}
