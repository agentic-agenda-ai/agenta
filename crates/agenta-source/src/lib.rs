//! Local source adapters.
//!
//! Both Lark and GitHub are deliberately subprocess-based. The daemon does not
//! hold cloud credentials itself: it reuses `lark-cli` and `gh`, so the same
//! login the user already has in their terminal works here too. When either
//! binary is missing the adapter is reported as disabled instead of failing
//! the whole daemon.

pub mod github;
pub mod lark;

use agenta_protocol::{SourceInfo, SourceKind};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::PathBuf;
use tokio::sync::{mpsc, oneshot, watch};
use tokio::task::JoinHandle;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceEvent {
    pub source: SourceKind,
    pub external_id: String,
    pub title: String,
    pub body: String,
    pub sender: Option<String>,
    pub url: Option<String>,
    pub chat_id: Option<String>,
    pub chat_type: Option<String>,
    pub mentions: Vec<String>,
    pub labels: Vec<String>,
    /// Workspace this source item belongs to (GitHub repo binding).
    pub workspace_id: Option<String>,
    pub github_repo: Option<String>,
    pub bot_agent_id: Option<String>,
    pub profile: Option<String>,
    pub received_at: DateTime<Utc>,
    pub raw: Value,
}

/// An adapter may acknowledge the input only after the daemon has committed it.
pub struct PendingSourceEvent {
    pub event: SourceEvent,
    pub persisted: oneshot::Sender<()>,
}

impl SourceEvent {
    async fn persist(self, sink: &mpsc::UnboundedSender<PendingSourceEvent>) -> bool {
        let (persisted, ack) = oneshot::channel();
        sink.send(PendingSourceEvent {
            event: self,
            persisted,
        })
        .is_ok()
            && ack.await.is_ok()
    }
}

#[derive(Debug, Clone)]
pub struct LarkBotConfig {
    pub agent_id: String,
    pub agent_name: String,
    pub profile: String,
    /// Feishu open_id of the human allowed to drive this bot.
    pub owner_open_id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct GithubRepoConfig {
    pub workspace_id: String,
    pub name: String,
    pub path: PathBuf,
    /// `owner/repo`, parsed from the workspace remote.
    pub repo: String,
}

#[derive(Debug, Clone, Default)]
pub struct SourceConfig {
    pub lark_cli: Option<PathBuf>,
    pub bots: Vec<LarkBotConfig>,
    pub github: Vec<GithubRepoConfig>,
}

pub struct SourceManager {
    stop: watch::Sender<bool>,
    handles: Vec<JoinHandle<()>>,
}

impl SourceManager {
    pub fn start(
        config: SourceConfig,
        events: mpsc::UnboundedSender<PendingSourceEvent>,
        status: mpsc::UnboundedSender<SourceInfo>,
    ) -> Self {
        let (stop, _) = watch::channel(false);
        let mut handles = Vec::new();

        for bot in config.bots {
            let id = format!("lark:{}", bot.agent_id);
            let name = format!("飞书 · {}", bot.agent_name);
            let profile = bot.profile.trim().to_string();
            let (enabled, detail) = if profile.is_empty() {
                (false, "未绑定飞书 Bot profile".to_string())
            } else if config.lark_cli.is_none() {
                (false, "没有找到 lark-cli".to_string())
            } else {
                (true, "正在启动…".to_string())
            };
            let _ = status.send(SourceInfo {
                id: id.clone(),
                kind: SourceKind::Lark,
                name,
                enabled,
                running: false,
                detail,
                last_event_at: None,
                event_count: 0,
            });
            if enabled {
                let cli = config.lark_cli.clone().expect("checked above");
                handles.push(tokio::spawn(lark::run_bot(
                    bot,
                    cli,
                    events.clone(),
                    status.clone(),
                    stop.subscribe(),
                )));
            }
        }

        let repos = config.github;
        let (enabled, detail) = if repos.is_empty() {
            (
                false,
                "还没有绑定 GitHub 仓库；本地仓库仍可正常合并。".to_string(),
            )
        } else {
            (true, "正在检查 gh…".to_string())
        };
        let _ = status.send(SourceInfo {
            id: "github".to_string(),
            kind: SourceKind::Github,
            name: "GitHub".to_string(),
            enabled,
            running: false,
            detail,
            last_event_at: None,
            event_count: 0,
        });
        if enabled {
            handles.push(tokio::spawn(github::run_poll(
                repos,
                events,
                status,
                stop.subscribe(),
            )));
        }

        Self { stop, handles }
    }

    pub fn stop(&self) {
        let _ = self.stop.send(true);
    }

    /// Ask every source loop to stop and wait briefly for graceful child
    /// shutdown (lark-cli exits on stdin EOF). Falls back to abort on timeout.
    pub async fn shutdown(mut self) {
        self.stop();
        for mut handle in self.handles.drain(..) {
            if tokio::time::timeout(std::time::Duration::from_secs(3), &mut handle)
                .await
                .is_err()
            {
                // The persistence worker still owns any event awaiting its ack.
                handle.abort();
                let _ = handle.await;
            }
        }
    }
}

impl Drop for SourceManager {
    fn drop(&mut self) {
        self.stop();
        for handle in &self.handles {
            handle.abort();
        }
    }
}

pub(crate) async fn sleep_or_stop(seconds: u64, stop: &mut watch::Receiver<bool>) -> bool {
    if *stop.borrow() {
        return true;
    }
    tokio::select! {
        _ = tokio::time::sleep(std::time::Duration::from_secs(seconds)) => false,
        _ = stop.changed() => *stop.borrow(),
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn status(
    tx: &mpsc::UnboundedSender<SourceInfo>,
    id: &str,
    kind: SourceKind,
    name: &str,
    enabled: bool,
    running: bool,
    detail: impl Into<String>,
    event_count: u64,
    last_event_at: Option<DateTime<Utc>>,
) {
    let _ = tx.send(SourceInfo {
        id: id.to_string(),
        kind,
        name: name.to_string(),
        enabled,
        running,
        detail: detail.into(),
        last_event_at,
        event_count,
    });
}
