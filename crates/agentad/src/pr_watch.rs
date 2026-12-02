//! Pull request reflow.
//!
//! A Todo carries the pull requests that implement it. GitHub's own view of a
//! PR (CI, review, merge) is polled here and a *change* wakes the Todo's own
//! session through the same durable queue as routines, so a failed check or a
//! review comment reaches the Agent that wrote the code.

use crate::AppState;
use agenta_core::{automation, Store};
use agenta_protocol::{
    PullRequestLink, PullRequestReview, PullRequestState, ServerEvent, Todo,
};
use anyhow::{Context, Result};
use chrono::{DateTime, Duration, Utc};
use serde_json::{json, Value};
use std::process::Stdio;
use std::time::Duration as StdDuration;
use tokio::process::Command;

/// `gh` is a network call; polling faster than this would only burn quota.
const POLL_SECONDS: i64 = 90;
/// One poll covers a bounded number of PRs so a slow network cannot stall the
/// scheduler for long.
const MAX_PRS: usize = 8;
const MAX_FAILING: usize = 5;
const GH_TIMEOUT: StdDuration = StdDuration::from_secs(20);
const LAST_POLL_KEY: &str = "pr_watch.last";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Snapshot {
    pub state: PullRequestState,
    pub review: PullRequestReview,
    pub failing_checks: Vec<String>,
    pub url: Option<String>,
    pub title: Option<String>,
}

impl Snapshot {
    /// `gh pr view --json state,reviewDecision,statusCheckRollup,url,title`.
    pub fn from_json(value: &Value) -> Snapshot {
        let state = match value.get("state").and_then(Value::as_str) {
            Some("MERGED") => PullRequestState::Merged,
            Some("CLOSED") => PullRequestState::Closed,
            _ => PullRequestState::Open,
        };
        let review = match value.get("reviewDecision").and_then(Value::as_str) {
            Some("APPROVED") => PullRequestReview::Approved,
            Some("CHANGES_REQUESTED") => PullRequestReview::ChangesRequested,
            Some("REVIEW_REQUIRED") => PullRequestReview::Required,
            _ => PullRequestReview::None,
        };
        let mut failing_checks = Vec::new();
        for check in value
            .get("statusCheckRollup")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let conclusion = check
                .get("conclusion")
                .or_else(|| check.get("state"))
                .and_then(Value::as_str)
                .unwrap_or_default();
            if !matches!(
                conclusion,
                "FAILURE" | "TIMED_OUT" | "CANCELLED" | "ACTION_REQUIRED" | "ERROR"
            ) {
                continue;
            }
            let name = check
                .get("name")
                .or_else(|| check.get("context"))
                .and_then(Value::as_str)
                .unwrap_or("检查");
            if !failing_checks.iter().any(|seen| seen == name) {
                failing_checks.push(name.to_string());
            }
        }
        failing_checks.truncate(MAX_FAILING);
        Snapshot {
            state,
            review,
            failing_checks,
            url: value
                .get("url")
                .and_then(Value::as_str)
                .map(ToString::to_string),
            title: value
                .get("title")
                .and_then(Value::as_str)
                .map(ToString::to_string),
        }
    }

    fn differs_from(&self, link: &PullRequestLink) -> bool {
        self.state != link.state
            || self.review != link.review
            || self.failing_checks != link.failing_checks
    }
}

/// `https://github.com/owner/repo/pull/42` -> ("owner/repo", 42).
pub fn parse_pull_request_url(url: &str) -> Option<(String, u64)> {
    let rest = url
        .trim()
        .split("github.com/")
        .nth(1)?
        .trim_end_matches('/');
    let mut parts = rest.split('/');
    let owner = parts.next()?;
    let repo = parts.next()?;
    let marker = parts.next()?;
    let number = parts.next()?.parse().ok()?;
    if marker != "pull" || owner.is_empty() || repo.is_empty() {
        return None;
    }
    Some((format!("{owner}/{repo}"), number))
}

/// Only a change the Agent can act on becomes a message; a green CI run just
/// updates the record.
fn prompt_for(snapshot: &Snapshot, link: &PullRequestLink) -> Option<String> {
    let reference = format!("PR #{}", link.number);
    if snapshot.state == PullRequestState::Merged && link.state != PullRequestState::Merged {
        return Some(format!(
            "{reference} 已合并。核对这个 Todo 的完成标准，收尾或标记完成。"
        ));
    }
    if snapshot.state == PullRequestState::Closed && link.state != PullRequestState::Closed {
        return Some(format!(
            "{reference} 被关闭但没有合并。判断是否需要重开，或者换个做法。"
        ));
    }
    if !snapshot.failing_checks.is_empty() && snapshot.failing_checks != link.failing_checks {
        return Some(format!(
            "{reference} 的 CI 失败了：{}。看日志，修好再推。",
            snapshot.failing_checks.join("、")
        ));
    }
    if snapshot.review == PullRequestReview::ChangesRequested
        && link.review != PullRequestReview::ChangesRequested
    {
        return Some(format!(
            "{reference} 的 review 要求修改。先看评论，改完再推。"
        ));
    }
    if snapshot.review == PullRequestReview::Approved
        && link.review != PullRequestReview::Approved
        && snapshot.failing_checks.is_empty()
    {
        return Some(format!("{reference} 已通过 review，CI 没有失败。可以合并。"));
    }
    None
}

fn upsert_link(todo: &mut Todo, link: PullRequestLink) -> usize {
    match todo
        .pull_requests
        .iter()
        .position(|existing| existing.repo == link.repo && existing.number == link.number)
    {
        Some(index) => {
            todo.pull_requests[index] = link;
            index
        }
        None => {
            todo.pull_requests.push(link);
            todo.pull_requests.len() - 1
        }
    }
}

/// Attach a PR to the Todo that owns the session. The first snapshot is filled
/// in by the watcher, so linking never needs the network.
pub async fn link(state: &AppState, todo: &mut Todo, link: PullRequestLink) -> Result<Todo> {
    upsert_link(todo, link);
    todo.updated_at = Utc::now();
    state.store.save_todo(todo).await?;
    state.broadcast(ServerEvent::TodoUpserted {
        todo: todo.clone(),
    });
    Ok(todo.clone())
}

/// Record a changed snapshot and, when the Agent should react, queue a run into
/// the Todo's own conversation. The update and the intent share one commit, so
/// a crash cannot deliver the same change twice.
async fn apply(
    state: &AppState,
    mut todo: Todo,
    index: usize,
    snapshot: Snapshot,
    now: DateTime<Utc>,
) -> Result<bool> {
    let previous = todo.pull_requests[index].clone();
    if !snapshot.differs_from(&previous) {
        return Ok(false);
    }
    let prompt = prompt_for(&snapshot, &previous);
    let mut updated = previous.clone();
    updated.state = snapshot.state;
    updated.review = snapshot.review;
    updated.failing_checks = snapshot.failing_checks.clone();
    if let Some(url) = snapshot.url.clone() {
        updated.url = url;
    }
    updated.updated_at = now;
    todo.pull_requests[index] = updated.clone();
    todo.updated_at = now;

    let session = state
        .store
        .sessions_for_todo(&todo.id)
        .await?
        .into_iter()
        .filter(|session| session.status != agenta_protocol::SessionStatus::Archived)
        .max_by_key(|session| session.created_at);

    let mut conn = state.store.pool().begin_with("BEGIN IMMEDIATE").await?;
    Store::save_todo_on(&mut conn, &todo).await?;
    if let (Some(prompt), Some(session)) = (prompt.as_deref(), session.as_ref()) {
        let key = format!(
            "pr:{}:{}#{}:{}",
            todo.id,
            updated.repo,
            updated.number,
            now.timestamp_millis()
        );
        automation::enqueue_on(
            &mut conn,
            &key,
            &format!("todo:{}", todo.id),
            "start",
            &json!({
                "todoId": todo.id,
                "followup": true,
                "prompt": prompt,
                "sessionId": session.id,
            }),
        )
        .await?;
    }
    conn.commit().await?;
    state.broadcast(ServerEvent::TodoUpserted {
        todo: todo.clone(),
    });
    Ok(true)
}

#[cfg(test)]
pub async fn apply_for_test(
    state: &AppState,
    todo: Todo,
    index: usize,
    snapshot: Snapshot,
    now: DateTime<Utc>,
) -> Result<bool> {
    apply(state, todo, index, snapshot, now).await
}

/// Poll every linked open PR, at most once per `POLL_SECONDS`.
pub async fn tick(state: &AppState, now: DateTime<Utc>) -> Result<()> {
    let last = state.store.kv_get(LAST_POLL_KEY).await?;
    let due = last
        .as_deref()
        .and_then(|value| DateTime::parse_from_rfc3339(value).ok())
        .is_none_or(|last| now - last.with_timezone(&Utc) >= Duration::seconds(POLL_SECONDS));
    if !due {
        return Ok(());
    }
    let targets: Vec<(Todo, usize)> = state
        .store
        .list_todos()
        .await?
        .into_iter()
        .filter(|todo| todo.status.is_open())
        .flat_map(|todo| {
            let indexes: Vec<usize> = todo
                .pull_requests
                .iter()
                .enumerate()
                .filter(|(_, link)| link.state == PullRequestState::Open)
                .map(|(index, _)| index)
                .collect();
            indexes.into_iter().map(move |index| (todo.clone(), index))
        })
        .take(MAX_PRS)
        .collect();
    if targets.is_empty() {
        return Ok(());
    }
    state.store.kv_set(LAST_POLL_KEY, &now.to_rfc3339()).await?;

    let mut changed = 0usize;
    for (todo, index) in targets {
        let link = todo.pull_requests[index].clone();
        match view(&link).await {
            Ok(snapshot) => {
                let _update = state.session_updates.lock().await;
                match apply(state, todo.clone(), index, snapshot, Utc::now()).await {
                    Ok(applied) => changed += usize::from(applied),
                    Err(error) => tracing::warn!(%error, todo = %todo.id, "could not record pull request change"),
                }
            }
            Err(error) => {
                tracing::debug!(%error, repo = %link.repo, number = link.number, "pull request poll skipped")
            }
        }
    }
    if changed > 0 {
        tracing::info!(changed, "pull request changes delivered");
    }
    Ok(())
}

async fn view(link: &PullRequestLink) -> Result<Snapshot> {
    let output = tokio::time::timeout(
        GH_TIMEOUT,
        Command::new("gh")
            .args([
                "pr",
                "view",
                &link.number.to_string(),
                "--repo",
                &link.repo,
                "--json",
                "state,reviewDecision,statusCheckRollup,url,title",
            ])
            .stdin(Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .context("gh pr view 超时")?
    .context("运行 gh pr view 失败")?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        anyhow::bail!("{stderr}");
    }
    let value: Value = serde_json::from_slice(&output.stdout).context("解析 gh 输出失败")?;
    Ok(Snapshot::from_json(&value))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn link() -> PullRequestLink {
        PullRequestLink {
            repo: "acme/agenta".into(),
            number: 42,
            url: "https://github.com/acme/agenta/pull/42".into(),
            branch: Some("agenta/fix-429".into()),
            state: PullRequestState::Open,
            review: PullRequestReview::None,
            failing_checks: Vec::new(),
            updated_at: Utc::now(),
        }
    }

    #[test]
    fn parses_pull_request_urls() {
        assert_eq!(
            parse_pull_request_url("https://github.com/acme/agenta/pull/42"),
            Some(("acme/agenta".into(), 42))
        );
        assert_eq!(
            parse_pull_request_url("https://github.com/acme/agenta/pull/42/"),
            Some(("acme/agenta".into(), 42))
        );
        assert_eq!(
            parse_pull_request_url("https://github.com/acme/agenta/issues/42"),
            None
        );
        assert_eq!(parse_pull_request_url("not a url"), None);
    }

    #[test]
    fn failing_checks_are_named_once_and_capped() {
        let value = json!({
            "state": "OPEN",
            "reviewDecision": "CHANGES_REQUESTED",
            "statusCheckRollup": [
                {"name": "build", "conclusion": "FAILURE"},
                {"name": "build", "conclusion": "FAILURE"},
                {"name": "test", "conclusion": "TIMED_OUT"},
                {"name": "lint", "conclusion": "SUCCESS"},
                {"context": "ci/circleci", "state": "ERROR"}
            ]
        });
        let snapshot = Snapshot::from_json(&value);
        assert_eq!(snapshot.state, PullRequestState::Open);
        assert_eq!(snapshot.review, PullRequestReview::ChangesRequested);
        assert_eq!(snapshot.failing_checks, vec!["build", "test", "ci/circleci"]);
    }

    #[test]
    fn only_actionable_changes_become_messages() {
        let mut previous = link();
        let green = Snapshot {
            state: PullRequestState::Open,
            review: PullRequestReview::None,
            failing_checks: Vec::new(),
            url: None,
            title: None,
        };
        assert!(prompt_for(&green, &previous).is_none());

        let failing = Snapshot {
            failing_checks: vec!["build".into()],
            ..green.clone()
        };
        assert!(prompt_for(&failing, &previous)
            .unwrap()
            .contains("CI 失败了：build"));

        previous.state = PullRequestState::Merged;
        let merged = Snapshot {
            state: PullRequestState::Merged,
            ..green.clone()
        };
        assert!(prompt_for(&merged, &link()).unwrap().contains("已合并"));

        let approved = Snapshot {
            review: PullRequestReview::Approved,
            ..green
        };
        assert!(prompt_for(&approved, &link()).unwrap().contains("通过 review"));
    }

    #[test]
    fn snapshots_compare_against_the_recorded_link() {
        let mut recorded = link();
        let same = Snapshot {
            state: PullRequestState::Open,
            review: PullRequestReview::None,
            failing_checks: Vec::new(),
            url: None,
            title: None,
        };
        assert!(!same.differs_from(&recorded));
        recorded.failing_checks = vec!["build".into()];
        assert!(same.differs_from(&recorded));
    }
}
