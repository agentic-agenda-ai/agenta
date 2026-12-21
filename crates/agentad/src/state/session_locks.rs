use std::{
    collections::HashMap,
    sync::{Arc, Mutex as Registry, Weak},
};
use tokio::sync::{Mutex, OwnedMutexGuard, RwLock, RwLockReadGuard, RwLockWriteGuard};

#[derive(Default)]
struct Keys(Registry<HashMap<String, Weak<Mutex<()>>>>);

impl Keys {
    async fn acquire(&self, id: &str) -> OwnedMutexGuard<()> {
        let lock = {
            let mut keys = self.0.lock().unwrap_or_else(|err| err.into_inner());
            if let Some(lock) = keys.get(id).and_then(Weak::upgrade) {
                lock
            } else {
                keys.retain(|_, value| value.strong_count() != 0);
                let lock = Arc::new(Mutex::new(()));
                keys.insert(id.to_owned(), Arc::downgrade(&lock));
                lock
            }
        };
        lock.lock_owned().await
    }
}

/// Acquire either the exclusive barrier, or a read permit followed by a session
/// lock. A shared Todo projection comes last. Never upgrade a read permit.
#[derive(Default)]
pub(crate) struct SessionLockPool {
    barrier: RwLock<()>,
    sessions: Keys,
    todos: Keys,
    replies: Keys,
}

#[must_use]
pub(crate) struct SessionGuard<'a> {
    _session: OwnedMutexGuard<()>,
    _permit: RwLockReadGuard<'a, ()>,
}

impl SessionLockPool {
    /// Serialize user replies and dismissals, never the event pump. Always take
    /// this before any session guard: native steer waits for an acknowledgement.
    pub(crate) async fn reply(&self, id: &str) -> OwnedMutexGuard<()> {
        self.replies.acquire(id).await
    }

    /// Cross-session operations (including legacy callers) stay exclusive.
    pub(crate) async fn lock(&self) -> RwLockWriteGuard<'_, ()> {
        self.barrier.write().await
    }

    pub(crate) async fn for_session(&self, id: &str) -> SessionGuard<'_> {
        let permit = self.barrier.read().await;
        let session = self.sessions.acquire(id).await;
        SessionGuard {
            _session: session,
            _permit: permit,
        }
    }

    pub(crate) async fn projection(&self, todo_id: &str) -> OwnedMutexGuard<()> {
        self.todos.acquire(todo_id).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::FutureExt;

    #[tokio::test]
    async fn session_isolation_and_exclusive_barrier() {
        let locks = SessionLockPool::default();
        let a = locks.for_session("a").await;
        assert!(locks.for_session("a").now_or_never().is_none());
        assert!(locks.for_session("b").now_or_never().is_some());
        assert!(locks.lock().now_or_never().is_none());
        drop(a);
        let all = locks.lock().await;
        assert!(locks.for_session("b").now_or_never().is_none());
        drop(all);
        let _next = locks.for_session("c").await;
        assert_eq!(locks.sessions.0.lock().unwrap().len(), 1);
    }
}
