//! Single-flight native metadata lookups. Only successful probes initialize a slot.
use super::AcpLaunch;
use std::{
    collections::{BTreeMap, HashMap},
    future::Future,
    hash::Hash,
    path::PathBuf,
    sync::{Arc, Mutex, OnceLock},
};
use tokio::sync::OnceCell;

pub(super) type Probes<K, T> = OnceLock<Mutex<HashMap<K, Arc<OnceCell<T>>>>>;

pub(super) async fn cached<K: Eq + Hash, T: Clone>(
    probes: &Probes<K, T>,
    key: K,
    probe: impl Future<Output = Option<T>>,
) -> Option<T> {
    let slot = {
        let mut map = probes
            .get_or_init(Default::default)
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        // A draft can have a unique temporary runtime home. Bound inactive
        // entries without ever evicting a probe that is still in flight.
        if map.len() >= 128 && !map.contains_key(&key) {
            map.retain(|_, slot| Arc::strong_count(slot) > 1);
        }
        map.entry(key).or_default().clone()
    };
    slot.get_or_try_init(|| async { probe.await.ok_or(()) })
        .await
        .ok()
        .cloned()
}

fn effective_launch_env(launch: &AcpLaunch, key: &str) -> Option<String> {
    if let Some((_, value)) = launch.env.iter().rev().find(|(name, _)| name == key) {
        return Some(value.clone());
    }
    if launch.unset_env.iter().any(|name| *name == key) {
        return None;
    }
    std::env::var(key).ok()
}

pub(super) fn launch_env_fingerprint(launch: &AcpLaunch) -> u64 {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};
    let mut effective = BTreeMap::new();
    for (key, value) in &launch.env {
        effective.insert(key.as_str(), value.as_str());
    }
    let mut unset: Vec<&str> = launch
        .unset_env
        .iter()
        .copied()
        .filter(|key| !effective.contains_key(key))
        .collect();
    unset.sort_unstable();
    unset.dedup();
    let mut hasher = DefaultHasher::new();
    unset.hash(&mut hasher);
    effective.len().hash(&mut hasher);
    for (key, value) in effective {
        key.hash(&mut hasher);
        value.hash(&mut hasher);
    }
    hasher.finish()
}

pub(super) fn resolve_program_path(launch: &AcpLaunch) -> Option<PathBuf> {
    if launch.program.contains('/') {
        return Some(PathBuf::from(&launch.program));
    }
    let paths = effective_launch_env(launch, "PATH")?;
    std::env::split_paths(&paths)
        .map(|dir| dir.join(&launch.program))
        .find(|candidate| candidate.is_file())
}
