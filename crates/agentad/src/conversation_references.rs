use crate::{conversation_history, rpc::{internal, not_found, to_value}, state::AppState};
use agenta_protocol::{RpcError, SessionEventKind, SessionStatus};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{process::Stdio, time::Duration};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PullRequestScope {
    pub workspace_id: String,
}

pub(crate) async fn pull_requests(state: &AppState, params: PullRequestScope) -> Result<Value, RpcError> {
    let workspace = state.store.get_workspace(&params.workspace_id).await.map_err(internal)?
        .ok_or_else(|| not_found("工作区不存在"))?;
    let Some(slug) = workspace.git_remote.as_deref().and_then(agenta_source::github::repo_slug) else {
        return Ok(json!([]));
    };
    let output = tokio::time::timeout(
        Duration::from_secs(8),
        tokio::process::Command::new("gh").args([
            "pr", "list", "--repo", &slug, "--limit", "30", "--state", "open",
            "--json", "number,title,url",
        ]).current_dir(workspace.path).kill_on_drop(true).stdin(Stdio::null()).output(),
    ).await;
    match output {
        Ok(Ok(output)) if output.status.success() => serde_json::from_slice::<Value>(&output.stdout).map_err(internal),
        _ => Ok(json!([])),
    }
}

pub(crate) async fn excerpt(state: &AppState, session_id: &str) -> Result<Value, RpcError> {
    let session = state.store.get_session(session_id).await.map_err(internal)?
        .filter(|session| session.status != SessionStatus::Archived)
        .ok_or_else(|| not_found("会话不存在或已归档"))?;
    let events = state.store.list_events(session_id, None).await.map_err(internal)?;
    let visible = conversation_history::visible_events(&events);
    let mut remaining = 10_000;
    let mut messages = Vec::new();
    for event in visible.into_iter().rev() {
        let role = match event.kind {
            SessionEventKind::UserMessage => "user",
            SessionEventKind::AssistantMessage => "assistant",
            _ => continue,
        };
        let Some(content) = event.text.as_deref().filter(|text| !text.is_empty()) else {
            continue;
        };
        let text = content.chars().take(remaining.min(3500)).collect::<String>();
        remaining -= text.chars().count();
        messages.push(json!({ "role": role, "text": text }));
        if remaining == 0 || messages.len() >= 16 { break; }
    }
    messages.reverse();
    to_value(json!({ "title": session.title, "messages": messages }))
}
