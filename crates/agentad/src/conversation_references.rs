use crate::{
    conversation_history,
    rpc::{internal, not_found, to_value},
    state::AppState,
};
use agenta_protocol::{RpcError, SessionEventKind, SessionStatus};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashSet, VecDeque},
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PullRequestScope {
    pub workspace_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileSearchParams {
    pub session_id: Option<String>,
    pub workspace_id: Option<String>,
    pub query: Option<String>,
    pub limit: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileSearchHit {
    pub path: String,
    pub name: String,
    pub dir: String,
}

const SKIP_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    ".data",
    ".next",
    "dist",
    "build",
    "__pycache__",
    ".venv",
];

pub(crate) async fn search_files(
    state: &AppState,
    params: FileSearchParams,
) -> Result<Value, RpcError> {
    let root = if let Some(session_id) = params.session_id.as_deref() {
        let session = state
            .store
            .get_session(session_id)
            .await
            .map_err(internal)?
            .filter(|session| session.status != SessionStatus::Archived)
            .ok_or_else(|| not_found("会话不存在或已归档"))?;
        session.worktree_path
    } else if let Some(workspace_id) = params.workspace_id.as_deref() {
        let workspace = state
            .store
            .get_workspace(workspace_id)
            .await
            .map_err(internal)?
            .ok_or_else(|| not_found("工作区不存在"))?;
        Some(workspace.path)
    } else {
        None
    };

    let Some(root) = root.filter(|path| Path::new(path).is_dir()) else {
        return Ok(json!([]));
    };

    let query = params.query.unwrap_or_default();
    let limit = params.limit.unwrap_or(40).clamp(1, 100);
    let hits = tokio::task::spawn_blocking(move || {
        let files = collect_workspace_files(Path::new(&root));
        rank_files(files, &query, limit)
    })
    .await
    .map_err(internal)?;
    to_value(hits)
}

fn collect_workspace_files(root: &Path) -> Vec<String> {
    if let Ok(output) = std::process::Command::new("git")
        .arg("-C")
        .arg(root)
        .args(["ls-files", "--cached", "--others", "--exclude-standard", "-z"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
    {
        if output.status.success() {
            let mut seen = HashSet::new();
            let mut files = Vec::new();
            for raw in output.stdout.split(|&byte| byte == 0) {
                if raw.is_empty() {
                    continue;
                }
                let normalized = String::from_utf8_lossy(raw).replace('\\', "/");
                if seen.insert(normalized.clone()) {
                    files.push(normalized);
                    if files.len() >= 8000 {
                        break;
                    }
                }
            }
            return files;
        }
    }

    collect_files_bfs(root, 8, 4000)
}

fn collect_files_bfs(root: &Path, max_depth: usize, max_files: usize) -> Vec<String> {
    let mut files = Vec::new();
    let mut queue = VecDeque::new();
    queue.push_back((PathBuf::new(), 0usize));

    while let Some((rel, depth)) = queue.pop_front() {
        let full = if rel.as_os_str().is_empty() {
            root.to_path_buf()
        } else {
            root.join(&rel)
        };
        let Ok(entries) = std::fs::read_dir(&full) else {
            continue;
        };
        let mut children: Vec<_> = entries.filter_map(Result::ok).collect();
        children.sort_by_key(|entry| entry.file_name());
        for entry in children {
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            let name = entry.file_name();
            let name_str = name.to_string_lossy();
            if file_type.is_dir() {
                if depth < max_depth && !SKIP_DIRS.contains(&name_str.as_ref()) {
                    queue.push_back((rel.join(&name), depth + 1));
                }
            } else if file_type.is_file() {
                let rel_path = rel.join(&name).to_string_lossy().replace('\\', "/");
                files.push(rel_path);
                if files.len() >= max_files {
                    return files;
                }
            }
        }
    }
    files
}

fn is_subsequence(needle: &str, haystack: &str) -> bool {
    let mut needle_chars = needle.chars();
    let Some(mut target) = needle_chars.next() else {
        return true;
    };
    for ch in haystack.chars() {
        if ch == target {
            if let Some(next) = needle_chars.next() {
                target = next;
            } else {
                return true;
            }
        }
    }
    false
}

fn match_tier(path: &str, query: &str) -> Option<u8> {
    let lower = path.to_ascii_lowercase();
    let name = lower.rsplit('/').next().unwrap_or(&lower);
    if name == query {
        Some(0)
    } else if name.starts_with(query) {
        Some(1)
    } else if name.contains(query) {
        Some(2)
    } else if lower.split('/').any(|segment| segment.starts_with(query)) {
        Some(3)
    } else if lower.contains(query) {
        Some(4)
    } else if is_subsequence(query, &lower) {
        Some(5)
    } else {
        None
    }
}

fn rank_files(files: Vec<String>, query: &str, limit: usize) -> Vec<FileSearchHit> {
    let trimmed = query.trim().to_ascii_lowercase();
    let mut ranked: Vec<(u8, usize, String)> = if trimmed.is_empty() {
        files
            .into_iter()
            .map(|path| (path.matches('/').count().min(u8::MAX as usize) as u8, path.len(), path))
            .collect()
    } else {
        files
            .into_iter()
            .filter_map(|path| match_tier(&path, &trimmed).map(|tier| (tier, path.len(), path)))
            .collect()
    };
    ranked.sort_by(|left, right| left.cmp(right));
    ranked
        .into_iter()
        .take(limit)
        .map(|(_, _, path)| {
            let (dir, name) = match path.rsplit_once('/') {
                Some((parent, file)) => (parent.to_owned(), file.to_owned()),
                None => (String::new(), path.clone()),
            };
            FileSearchHit { path, name, dir }
        })
        .collect()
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bfs_collection_skips_ignored_dirs_and_respects_depth() {
        let root = std::env::temp_dir().join(format!("agenta-file-search-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join("src/nested")).unwrap();
        std::fs::create_dir_all(root.join(".git/objects")).unwrap();
        std::fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
        std::fs::write(root.join("README.md"), "hi").unwrap();
        std::fs::write(root.join("src/App.tsx"), "app").unwrap();
        std::fs::write(root.join("src/nested/helper.ts"), "helper").unwrap();
        std::fs::write(root.join(".git/objects/abc"), "git").unwrap();
        std::fs::write(root.join("node_modules/pkg/index.js"), "dep").unwrap();

        let files = collect_files_bfs(&root, 8, 4000);
        assert_eq!(
            files,
            vec!["README.md", "src/App.tsx", "src/nested/helper.ts"]
        );

        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn ranks_exact_prefix_substring_and_fuzzy_matches() {
        let files = vec![
            "docs/notes/todo.txt".into(),
            "src/components/TodoConversation.tsx".into(),
            "src/todo.ts".into(),
            "src/lib/conversation-drafts.ts".into(),
            "src/unrelated.rs".into(),
        ];

        let hits = rank_files(files.clone(), "todo.ts", 10);
        assert_eq!(hits[0].path, "src/todo.ts");
        assert_eq!(hits[0].dir, "src");
        assert_eq!(hits[0].name, "todo.ts");

        let fuzzy = rank_files(files.clone(), "tdconv", 10);
        assert_eq!(fuzzy.len(), 1);
        assert_eq!(fuzzy[0].path, "src/components/TodoConversation.tsx");

        let empty = rank_files(files, "", 2);
        assert_eq!(empty.len(), 2);
        assert_eq!(empty[0].path, "src/todo.ts");
    }

    #[tokio::test]
    async fn search_files_returns_empty_when_scope_missing() {
        let home = std::env::temp_dir().join(format!("agenta-search-empty-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&home).unwrap();
        let store = agenta_core::Store::open(&home.join("agenta.db")).await.unwrap();
        let (events, _) = tokio::sync::mpsc::unbounded_channel();
        let (source_event_tx, _) = tokio::sync::mpsc::unbounded_channel();
        let (source_status_tx, _) = tokio::sync::mpsc::unbounded_channel();
        let state = AppState {
        port: 0,
        mcp_bin: None,
            store,
            asset_token: "test-asset".into(),
            auth_token: "test-token".to_string(),
            codex_source_home: home.join("codex-source"),
            runtimes: Default::default(),
            machines: Vec::new(),
            runtime_manager: agenta_runtime::RuntimeManager::new(events, home.join("runtimes/codex")),
            worktrees: agenta_node::WorktreeManager::new(&home),
            session_updates: Default::default(),
            maintenance: Default::default(),
            space_worker_updates: Default::default(),
            acp_model_updates: Default::default(),
            broadcast_tx: tokio::sync::broadcast::channel(16).0,
            sources: Default::default(),
            catalogs: Default::default(),
            runtime_updates: Default::default(),
            runtime_auth: Default::default(),
            lark_setup: Default::default(),
            lark_bindings: Default::default(),
            source_manager: Default::default(),
            source_event_tx,
            source_status_tx,
            started_at: std::time::Instant::now(),
            home: home.clone(),
        };

        let value = search_files(
            &state,
            FileSearchParams {
                session_id: None,
                workspace_id: None,
                query: Some("App".into()),
                limit: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(value, json!([]));
        std::fs::remove_dir_all(&home).unwrap();
    }
}
