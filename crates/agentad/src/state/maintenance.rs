//! One bounded queue per daemon. Completion never waits on historical writes.
use super::{AppState, SessionLockPool};
use crate::rpc::{conflict, internal};
use agenta_core::Store;
use agenta_protocol::{RpcError, StorageStats};
use std::{collections::VecDeque, sync::Arc};

const CAPACITY: usize = 64;
use tokio::sync::{mpsc, Mutex};

#[derive(Clone, Default)]
pub(crate) struct Maintenance {
    queue: Option<mpsc::Sender<(String, i64)>>,
    // Serialize page reclamation with index creation and cursor advancement.
    reclaim: Arc<Mutex<()>>,
}

impl Maintenance {
    pub(super) fn start(store: Store, locks: Arc<SessionLockPool>) -> Self {
        let (tx, mut rx) = mpsc::channel::<(String, i64)>(CAPACITY);
        let reclaim = Arc::new(Mutex::new(()));
        let gate = reclaim.clone();
        tokio::spawn(async move {
            {
                let _maintenance = gate.lock().await;
                if let Err(error) = store.backfill_search_messages().await {
                    tracing::warn!(%error, "could not finish session search migration");
                }
            }
            // Catch up after restart or a full queue. The durable turn boundary
            // also covers the case where the process exited before try_send.
            let mut catch_up = true;
            // Live jobs jump ahead of the historical scan. Skip that second
            // pass without ever advancing the cursor past an unprocessed turn.
            let mut recent = VecDeque::with_capacity(CAPACITY);
            loop {
                let next = if catch_up {
                    match rx.try_recv() {
                        Ok(job) => Some(job),
                        Err(mpsc::error::TryRecvError::Disconnected) => break,
                        Err(mpsc::error::TryRecvError::Empty) => None,
                    }
                } else {
                    let Some(job) = rx.recv().await else { break };
                    Some(job)
                };
                let _maintenance = gate.lock().await;
                if let Some((id, seq)) = next {
                    if let Err(error) = compact(&store, &locks, &id, seq).await {
                        tracing::warn!(%error, session_id = id, "could not compact completed turn");
                    } else {
                        if recent.len() == CAPACITY {
                            recent.pop_front();
                        }
                        recent.push_back((id, seq));
                    }
                    catch_up = true;
                } else {
                    match advance(&store, &locks, &mut recent).await {
                        Ok(more) => catch_up = more,
                        Err(error) => {
                            tracing::warn!(%error, "history maintenance paused");
                            catch_up = false;
                        }
                    }
                }
                drop(_maintenance);
                tokio::task::yield_now().await;
            }
        });
        Self {
            queue: Some(tx),
            reclaim,
        }
    }

    pub(crate) fn enqueue(&self, id: &str, seq: i64) {
        if let Some(tx) = &self.queue {
            // A full queue implies the worker will check its durable cursor.
            let _ = tx.try_send((id.to_owned(), seq));
        }
    }
}

async fn compact(store: &Store, locks: &SessionLockPool, id: &str, seq: i64) -> anyhow::Result<()> {
    let _session = locks.for_session(id).await;
    store.compact_turn(id, seq).await
}

async fn advance(
    store: &Store,
    locks: &SessionLockPool,
    recent: &mut VecDeque<(String, i64)>,
) -> anyhow::Result<bool> {
    let Some((row, id, end)) = store.next_compaction().await? else {
        return Ok(false);
    };
    if let Some(index) = recent
        .iter()
        .position(|(key, seq)| key == &id && *seq == end)
    {
        recent.remove(index);
    } else {
        compact(store, locks, &id, end).await?;
    }
    store.mark_compacted(row).await?;
    Ok(true)
}

impl AppState {
    pub(crate) async fn storage_stats(&self) -> Result<StorageStats, RpcError> {
        let (size_bytes, reclaimable_bytes, busy): (i64, i64, bool) = sqlx::query_as(
            "SELECT page_size * page_count, page_size * freelist_count,
                EXISTS (SELECT 1 FROM entities WHERE kind='session'
                        AND json_extract(data,'$.status') IN ('starting','running','waiting_approval'))
             FROM pragma_page_size, pragma_page_count, pragma_freelist_count",
        ).fetch_one(self.store.pool()).await.map_err(internal)?;
        Ok(StorageStats {
            size_bytes,
            reclaimable_bytes,
            busy,
        })
    }

    pub(crate) async fn compact_storage(&self) -> Result<StorageStats, RpcError> {
        let _gate = self
            .maintenance
            .reclaim
            .try_lock()
            .map_err(|_| conflict("数据库正在后台整理，请稍后再试"))?;
        // Never acquire the maintenance gate underneath the session barrier.
        let _exclusive = self.session_updates.lock().await;
        if self.storage_stats().await?.busy {
            return Err(conflict("还有正在运行的会话，请在空闲时压缩数据库"));
        }
        let mut conn = self.store.pool().acquire().await.map_err(internal)?;
        sqlx::query("PRAGMA auto_vacuum = INCREMENTAL")
            .execute(&mut *conn)
            .await
            .map_err(internal)?;
        sqlx::query("VACUUM")
            .execute(&mut *conn)
            .await
            .map_err(internal)?;
        drop(conn);
        self.storage_stats().await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use agenta_protocol::{SessionEvent, SessionEventKind as Kind};
    use futures::FutureExt;

    #[tokio::test]
    async fn storage_compaction_recovers_missed_work_and_serializes_with_its_session(
    ) -> anyhow::Result<()> {
        let dir = std::env::temp_dir().join(agenta_core::service::new_id());
        let store = Store::open(&dir.join("test.db")).await?;
        let locks = SessionLockPool::default();
        for kind in [
            Kind::TurnStarted,
            Kind::AssistantDelta,
            Kind::AssistantMessage,
            Kind::TurnCompleted,
        ] {
            let mut event = SessionEvent::new("slow", 0, kind);
            if kind == Kind::TurnCompleted {
                event.status = Some("completed".into());
            } else if kind != Kind::TurnStarted {
                event.text = Some("hello".into());
                event.data = Some(serde_json::json!({"itemId":"id"}));
            }
            store.append_event(&mut event).await?;
        }
        let slow = locks.for_session("slow").await;
        assert!(compact(&store, &locks, "slow", 4).now_or_never().is_none());
        assert!(locks.for_session("fast").now_or_never().is_some());
        drop(slow);
        // No queue entry survives a restart. The persisted cursor alone
        // should recover the job and never rewrite the final message's seq.
        let mut recent = VecDeque::new();
        assert!(advance(&store, &locks, &mut recent).await?);
        assert!(!advance(&store, &locks, &mut recent).await?);
        let replay = store.list_events("slow", None).await?;
        assert_eq!(replay.iter().map(|e| e.seq).collect::<Vec<_>>(), [1, 3, 4]);
        store.pool().close().await;
        std::fs::remove_dir_all(dir)?;
        Ok(())
    }
}
