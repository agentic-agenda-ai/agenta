use crate::{sleep_or_stop, status, GithubRepoConfig, PendingSourceEvent, SourceEvent};
use agenta_protocol::{SourceInfo, SourceKind};
use anyhow::{bail, Context, Result};
use chrono::{DateTime, Utc};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use tokio::sync::{mpsc, watch};

const POLL_SECONDS: u64 = 120;

pub async fn run_poll(
    repos: Vec<GithubRepoConfig>,
    events: mpsc::UnboundedSender<PendingSourceEvent>,
    status_tx: mpsc::UnboundedSender<SourceInfo>,
    mut stop: watch::Receiver<bool>,
) {
    let gh = match gh_path().await {
        Some(gh) => gh,
        None => {
            status(
                &status_tx,
                "github",
                SourceKind::Github,
                "GitHub",
                false,
                false,
                "未安装 gh；GitHub 来源暂不可用，本地仓库仍可正常合并。",
                0,
                None,
            );
            return;
        }
    };

    let mut event_count = 0u64;
    let mut last_event_at: Option<DateTime<Utc>> = None;
    loop {
        if *stop.borrow() {
            return;
        }
        let mut round = 0u64;
        let mut errors = Vec::new();
        for repo in &repos {
            for (kind, filter, value) in [
                ("issue", "--assignee", "@me"),
                ("pr", "--search", "review-requested:@me"),
            ] {
                match poll_items(&gh, repo, kind, filter, value).await {
                    Ok(items) => {
                        for item in items.as_array().into_iter().flatten() {
                            let Some(event) = item_to_event(kind, item, repo) else {
                                continue;
                            };
                            let received_at = event.received_at;
                            if !event.persist(&events).await {
                                return;
                            }
                            round += 1;
                            event_count += 1;
                            last_event_at = Some(received_at);
                        }
                    }
                    Err(error) => errors.push(format!("{} ({kind}): {error}", repo.name)),
                }
            }
        }
        let detail = if errors.is_empty() {
            format!(
                "已同步 {} 个仓库，本轮 {round} 条，累计 {event_count} 条",
                repos.len()
            )
        } else {
            format!("部分仓库同步失败：{}", errors.join("；"))
        };
        status(
            &status_tx,
            "github",
            SourceKind::Github,
            "GitHub",
            true,
            errors.is_empty(),
            detail,
            event_count,
            last_event_at,
        );
        if sleep_or_stop(POLL_SECONDS, &mut stop).await {
            return;
        }
    }
}

pub fn repo_slug(remote: &str) -> Option<String> {
    let trimmed = remote.trim().trim_end_matches(".git");
    let path = trimmed
        .strip_prefix("git@github.com:")
        .or_else(|| trimmed.strip_prefix("ssh://git@github.com/"))
        .or_else(|| trimmed.strip_prefix("https://github.com/"))
        .or_else(|| trimmed.strip_prefix("http://github.com/"))?;
    let mut parts = path.split('/');
    let owner = parts.next()?.trim();
    let repo = parts.next()?.trim();
    if owner.is_empty() || repo.is_empty() {
        return None;
    }
    Some(format!("{owner}/{repo}"))
}

/// Posts a comment on a pull request. The body goes through stdin so a comment
/// full of quotes or newlines needs no escaping.
pub async fn comment(repo: &str, number: u64, body: &str) -> Result<()> {
    let mut child = Command::new("gh")
        .args([
            "pr",
            "comment",
            &number.to_string(),
            "--repo",
            repo,
            "--body-file",
            "-",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .context("运行 gh pr comment 失败")?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(body.as_bytes()).await?;
        // Dropping stdin closes the pipe, which is what `--body-file -` waits for.
    }
    let output = tokio::time::timeout(std::time::Duration::from_secs(30), child.wait_with_output())
        .await
        .context("gh pr comment 超时")?
        .context("等待 gh pr comment 失败")?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        bail!("GitHub 评论失败：{stderr}");
    }
    Ok(())
}

async fn gh_path() -> Option<PathBuf> {
    let output = Command::new("gh")
        .arg("--version")
        .stdin(Stdio::null())
        .kill_on_drop(true)
        .output()
        .await
        .ok()?;
    output.status.success().then(|| PathBuf::from("gh"))
}

async fn poll_items(
    gh: &Path,
    repo: &GithubRepoConfig,
    kind: &str,
    filter: &str,
    value: &str,
) -> Result<Value> {
    gh_json(
        gh,
        &[
            kind,
            "list",
            "--repo",
            &repo.repo,
            filter,
            value,
            "--state",
            "open",
            "--json",
            "number,title,body,url,labels,updatedAt",
            "--limit",
            "30",
        ],
    )
    .await
}

async fn gh_json(gh: &Path, args: &[&str]) -> Result<Value> {
    let output = Command::new(gh)
        .args(args)
        .stdin(Stdio::null())
        .kill_on_drop(true)
        .output()
        .await
        .with_context(|| format!("运行 {} 失败", gh.display()))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        bail!("{stderr}");
    }
    serde_json::from_slice(&output.stdout).context("解析 gh 输出失败")
}

fn item_to_event(kind: &str, item: &Value, repo: &GithubRepoConfig) -> Option<SourceEvent> {
    let number = item.get("number").and_then(Value::as_u64)?;
    let title = item.get("title").and_then(Value::as_str).unwrap_or("");
    let labels = item
        .get("labels")
        .and_then(Value::as_array)
        .map(|labels| {
            labels
                .iter()
                .filter_map(|label| label.get("name").and_then(Value::as_str))
                .map(ToString::to_string)
                .collect()
        })
        .unwrap_or_default();
    let received_at = item
        .get("updatedAt")
        .and_then(Value::as_str)
        .and_then(|value| DateTime::parse_from_rfc3339(value).ok())
        .map(|value| value.with_timezone(&Utc))
        .unwrap_or_else(Utc::now);

    Some(SourceEvent {
        source: SourceKind::Github,
        external_id: format!("{kind}-{number}"),
        title: format!("#{number} {title}"),
        body: item
            .get("body")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        sender: Some("GitHub".to_string()),
        url: item
            .get("url")
            .and_then(Value::as_str)
            .map(ToString::to_string),
        chat_id: None,
        chat_type: None,
        mentions: Vec::new(),
        labels,
        workspace_id: Some(repo.workspace_id.clone()),
        github_repo: Some(repo.repo.to_ascii_lowercase()),
        bot_agent_id: None,
        profile: None,
        received_at,
        raw: item.clone(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_github_remote_slugs() {
        assert_eq!(
            repo_slug("git@github.com:acme/agenta.git").as_deref(),
            Some("acme/agenta")
        );
        assert_eq!(
            repo_slug("https://github.com/acme/agenta").as_deref(),
            Some("acme/agenta")
        );
        assert_eq!(repo_slug("git@gitlab.com:acme/agenta.git"), None);
    }

    #[test]
    fn maps_issue_to_event() {
        let repo = GithubRepoConfig {
            workspace_id: "w".to_string(),
            name: "agenta".to_string(),
            path: PathBuf::from("/tmp/agenta"),
            repo: "acme/agenta".to_string(),
        };
        let item = serde_json::json!({
            "number": 42,
            "title": "Fix 429",
            "body": "details",
            "url": "https://github.com/acme/agenta/issues/42",
            "labels": [{"name": "agenta"}],
            "updatedAt": "2026-12-01T00:00:00Z"
        });
        let event = item_to_event("issue", &item, &repo).unwrap();
        assert_eq!(event.external_id, "issue-42");
        assert_eq!(event.title, "#42 Fix 429");
        assert_eq!(event.labels, vec!["agenta"]);
        assert_eq!(event.workspace_id.as_deref(), Some("w"));
        assert!(event.url.unwrap().ends_with("/issues/42"));
    }
}
