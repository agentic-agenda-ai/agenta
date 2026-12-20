use super::*;
use agenta_core::artifacts::{ArtifactChange, IndexedArtifact};
use agenta_protocol::{
    ArtifactRole, ListTodoArtifactsParams, PinArtifactParams, ServerEvent, SessionEvent,
    SessionEventKind, SessionStatus,
};
use pulldown_cmark::{Event, Parser, Tag};
use std::collections::HashMap;

fn target(raw: &str, encoded: bool) -> Option<String> {
    let raw = raw.trim();
    let uri = raw.starts_with("file://") || raw.starts_with("sandbox:/");
    let raw = if encoded || uri {
        raw.split(['#', '?']).next()?
    } else {
        raw.split_once("#L")
            .filter(|(_, n)| n.starts_with(|c: char| c.is_ascii_digit()))
            .map_or(raw, |(p, _)| p)
    };
    let path = if raw.starts_with("file://") {
        link_path(raw)?.to_str()?.to_owned()
    } else if encoded || uri {
        percent_encoding::percent_decode_str(raw.strip_prefix("sandbox:").unwrap_or(raw))
            .decode_utf8()
            .ok()?
            .into_owned()
    } else {
        raw.to_owned()
    };
    let path = link_locator(&path).map_or(path.as_str(), |(p, _, _)| p);
    if path.starts_with("//")
        || path.contains("://")
        || path.contains('\\')
        || path.chars().any(char::is_control)
    {
        return None;
    }
    indexed_format(Path::new(path))?;
    Some(path.to_owned())
}

// Parse destinations, not link captions, fenced examples or arbitrary command output.
fn links(text: &str) -> Vec<String> {
    let mut seen = HashSet::new();
    Parser::new(text)
        .filter_map(|event| match event {
            Event::Start(Tag::Link { dest_url, .. } | Tag::Image { dest_url, .. }) => {
                target(&dest_url, true)
            }
            Event::Code(code) => target(&code, false),
            _ => None,
        })
        .filter(|path| seen.insert(path.clone()))
        .collect()
}

fn changes_for(
    root: &Path,
    start: DateTime<Utc>,
    events: Vec<SessionEvent>,
    roots: &[(i64, PathBuf)],
) -> Vec<ArtifactChange> {
    let mut changes = Vec::new();
    for event in events {
        let data = event.data.as_ref().unwrap_or(&serde_json::Value::Null);
        let original = roots.iter().find(|(seq, _)| *seq > event.seq);
        let rebase = |raw: &str| -> String {
            let path = Path::new(raw);
            original
                .and_then(|(_, old)| path.strip_prefix(old).ok())
                .and_then(Path::to_str)
                .unwrap_or(raw)
                .to_owned()
        };
        let mut add = |raw: &str, written: bool| {
            let file = workspace_file(root, &rebase(raw))?;
            if event.kind != SessionEventKind::ApprovalRequested {
                indexed_format(&file)?;
            }
            let modified: DateTime<Utc> = file.metadata().ok()?.modified().ok()?.into();
            changes.push(ArtifactChange::Seen(
                event.seq,
                IndexedArtifact {
                    source: ArtifactSource::Workspace,
                    path: file.strip_prefix(root).ok()?.to_str()?.into(),
                    role: if event.kind == SessionEventKind::ApprovalRequested {
                        ArtifactRole::Deliverable
                    } else if written || modified >= start {
                        ArtifactRole::Produced
                    } else {
                        ArtifactRole::Referenced
                    },
                    title: event
                        .title
                        .clone()
                        .filter(|_| event.kind == SessionEventKind::ApprovalRequested),
                    pinned: false,
                    created_at: event.created_at,
                    updated_at: event.created_at,
                    registered_at: None,
                },
            ));
            Some(())
        };
        match event.kind {
            SessionEventKind::ApprovalRequested if data["registeredPath"].is_string() => {
                if let Some(path) = data["registeredPath"].as_str() {
                    add(path, false);
                }
            }
            SessionEventKind::AssistantMessage | SessionEventKind::ApprovalRequested => {
                for path in links(event.text.as_deref().unwrap_or_default()) {
                    add(&path, false);
                }
            }
            SessionEventKind::FileChange
                if matches!(event.status.as_deref(), None | Some("completed")) =>
            {
                let mut deleted = Vec::new();
                for change in data["changes"].as_array().into_iter().flatten() {
                    let Some(raw) = change["path"].as_str() else {
                        continue;
                    };
                    let kind = change["kind"]
                        .as_str()
                        .or_else(|| change["kind"]["type"].as_str());
                    if kind == Some("delete") {
                        // A deleted leaf cannot be canonicalized. Normalize only within the root.
                        let path = PathBuf::from(rebase(raw));
                        let rel = path.strip_prefix(root).unwrap_or(&path);
                        if let Some(candidate) = lexical_candidate(root, root, rel) {
                            if let Some(path) =
                                workspace_relative(root, &candidate).and_then(Path::to_str)
                            {
                                deleted.push(ArtifactChange::Deleted(path.to_owned()));
                            }
                        }
                    } else {
                        add(raw, true);
                    }
                }
                changes.extend(deleted);
            }
            _ => {}
        }
    }
    changes
}

async fn catch_up(state: &AppState, id: &str) -> anyhow::Result<Session> {
    // Each replay operates on a bounded range, even for a streaming session.
    let (mut from, mut end) = state.store.artifact_range(id).await?;
    loop {
        // Read the session *after* the watermark, not from a potentially old
        // Todo roster snapshot. The transaction fences another concurrent restore.
        let session = state
            .store
            .get_session(id)
            .await?
            .ok_or_else(|| anyhow::anyhow!("会话不存在"))?;
        if from >= end {
            return Ok(session);
        }
        let Some(root) = workspace_root(&session) else {
            return Ok(session);
        };
        let start = session.created_at;
        let mut events = state.store.artifact_events(id, from, end).await?;
        let rewind = events
            .iter()
            .filter_map(crate::conversation_history::rewind_range)
            .map(|(after, _)| after)
            .min();
        // Rewinding a deletion can restore a file whose row no longer exists.
        // Only on that rare path reproject the full filtered audit log.
        if rewind.is_some() && from > 0 {
            events = state.store.artifact_events(id, 0, end).await?;
        }
        if from < 0 || rewind.is_some() {
            for (seq, millis, detail) in state.store.historical_deliveries(id, end).await? {
                let Some(at) = DateTime::from_timestamp_millis(millis) else {
                    continue;
                };
                let mut event = SessionEvent::new(id, seq, SessionEventKind::ApprovalRequested);
                event.created_at = at;
                event.text = Some(detail);
                events.push(event);
            }
            for (seq, path, title, at) in state.store.artifact_registrations(id, end).await? {
                let mut event = SessionEvent::new(id, seq, SessionEventKind::ApprovalRequested);
                event.created_at = at;
                event.title = title;
                event.data = Some(serde_json::json!({"registeredPath":path}));
                events.push(event);
            }
            events.sort_by_key(|e| e.seq);
        }
        let dir = root.clone();
        let changes = tokio::task::spawn_blocking(move || {
            let Some(after) = rewind else {
                return changes_for(&dir, start, events, &[]);
            };
            let roots: Vec<_> = events
                .iter()
                .filter_map(|e| {
                    crate::conversation_history::rewind_range(e)?;
                    Some((
                        e.seq,
                        PathBuf::from(e.data.as_ref()?["historyRewind"]["previousRoot"].as_str()?),
                    ))
                })
                .collect();
            let visible = crate::conversation_history::visible_events(&events)
                .into_iter()
                .cloned()
                .collect();
            let mut changes = vec![ArtifactChange::Rewind(after)];
            changes.extend(changes_for(&dir, start, visible, &roots));
            changes
        })
        .await?;
        if state
            .store
            .apply_artifacts(&session, Some((from, end)), &changes)
            .await?
        {
            if !changes.is_empty() {
                state.broadcast(ServerEvent::ArtifactsChanged {
                    session_id: id.to_owned(),
                });
            }
            return Ok(session);
        }
        (from, end) = state.store.artifact_range(id).await?;
    }
}

pub(crate) fn index_after_event(state: &AppState, session: &Session) {
    // Never hold session_updates while replaying an old session or doing file IO.
    let state = state.clone();
    let id = session.id.clone();
    tokio::spawn(async move {
        if let Err(error) = catch_up(&state, &id).await {
            tracing::warn!(%error,session_id=%id,"artifact replay deferred to next read");
        }
    });
}

pub(super) fn row(
    a: &ConversationArtifact,
    role: ArtifactRole,
    title: Option<String>,
) -> IndexedArtifact {
    IndexedArtifact {
        source: a.source,
        path: a.path.clone(),
        role,
        title,
        pinned: false,
        created_at: a.created_at.unwrap_or(a.updated_at),
        updated_at: a.updated_at,
        registered_at: None,
    }
}

/// Chat often quotes just the name or a delivery-relative path. Only consult
/// this session's index after an exact miss. Never walk the shared workspace.
pub(super) async fn resolve_short_link(
    state: &AppState,
    id: &str,
    raw: &str,
) -> Result<ConversationArtifact, RpcError> {
    let (name, line, column) = link_locator(raw).map_or((raw, None, None), |(path, line, col)| {
        (path, Some(line), col)
    });
    let name = name.strip_prefix("./").unwrap_or(name);
    if name.contains([':', '\\', '*', '?', '#'])
        || name.chars().any(char::is_control)
        || name
            .split('/')
            .any(|part| matches!(part, "" | "." | "..") || part.eq_ignore_ascii_case(".git"))
    {
        return Err(not_found("文件不可用"));
    }
    let short = PathBuf::from(name);
    let session = catch_up(state, id).await.map_err(internal)?;
    let rows = state.store.indexed_artifacts(id).await.map_err(internal)?;
    tokio::task::spawn_blocking(move || {
        let root = workspace_root(&session).ok_or_else(|| not_found("文件不可用"))?;
        let mut candidates = HashSet::new();
        // A qualified path like results/round3.md may not itself be indexed.
        // Only anchor it at real, registered delivery directories.
        let qualified = short.components().count() > 1 && indexed_format(&short).is_some();
        for row in rows {
            if row.source != ArtifactSource::Workspace {
                continue;
            }
            let path = Path::new(&row.path);
            if path.ends_with(&short) {
                candidates.insert(path.to_owned());
            } else if qualified && row.role == ArtifactRole::Deliverable {
                if let Some(parent) = path.parent() {
                    if workspace_file(&root, &row.path) == Some(root.join(path)) {
                        candidates.insert(parent.join(&short));
                    }
                }
            }
        }
        let mut matches = candidates.into_iter().filter_map(|path| {
            let file = workspace_file(&root, path.to_str()?)?;
            // Do not follow an indexed path replaced by a symlink to another file.
            if file != root.join(&path) {
                return None;
            }
            artifact_from_document(ResolvedDocument {
                source: ArtifactSource::Workspace,
                root: root.clone(),
                file,
                line,
                column,
            })
        });
        let artifact = matches.next().ok_or_else(|| not_found("文件不可用"))?;
        if matches.next().is_some() {
            return Err(crate::rpc::conflict(
                "匹配到多个产物，请在当前会话的产物列表中按目录选择。",
            ));
        }
        Ok(artifact)
    })
    .await
    .map_err(internal)?
}

pub(crate) async fn register(
    state: &AppState,
    session_id: &str,
    path: &str,
    title: Option<String>,
) -> Result<ConversationArtifact, RpcError> {
    let session = catch_up(state, session_id).await.map_err(internal)?;
    let root = workspace_root(&session).ok_or_else(|| not_found("会话目录不可用"))?;
    let path = path.to_owned();
    let mut artifact = tokio::task::spawn_blocking(move || {
        resolve_artifact(Some(&root), None, &path, None, None, None)
    })
    .await
    .map_err(internal)?
    .map_err(not_found)?;
    let title = title.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty());
    let seq = state
        .store
        .artifact_range(session_id)
        .await
        .map_err(internal)?
        .1;
    artifact.created_at = Some(Utc::now());
    artifact.role = ArtifactRole::Deliverable;
    artifact.session_id = Some(session_id.to_owned());
    if let Some(value) = &title {
        artifact.title = value.clone();
    }
    state
        .store
        .apply_artifacts(
            &session,
            None,
            &[ArtifactChange::Seen(
                seq,
                row(&artifact, artifact.role, title),
            )],
        )
        .await
        .map_err(internal)?;
    state.broadcast(ServerEvent::ArtifactsChanged {
        session_id: session_id.into(),
    });
    Ok(artifact)
}

pub(crate) async fn register_report_links(state: &AppState, session_id: &str, detail: &str) {
    for path in links(detail) {
        if let Err(error) = register(state, session_id, &path, None).await {
            tracing::debug!(session_id,reason=%error.message,"ignored unavailable delivery link");
        }
    }
}

// Sort across sessions without changing the wire timestamps used for file previews.
pub(super) struct RankedArtifact {
    pub(super) item: ConversationArtifact,
    rank_at: DateTime<Utc>,
}

pub(super) fn materialize(
    root: Option<&Path>,
    native: Option<&Path>,
    rows: Vec<IndexedArtifact>,
    legacy: Vec<WorkspaceArtifactReference>,
) -> Vec<RankedArtifact> {
    let mut result = Vec::new();
    for entry in rows {
        let found = resolve_artifact(root, native, &entry.path, None, None, Some(entry.source))
            .ok()
            .filter(|a| a.source == entry.source && a.path == entry.path);
        let mut a = match found {
            Some(a) => a,
            None if entry.pinned => ConversationArtifact {
                canonical_id: None,
                registered_at: None,
                session_id: None,
                agent_name: None,
                session_title: None,
                role: entry.role,
                pinned: true,
                exists: false,
                source: entry.source,
                format: ArtifactFormat::File,
                title: Path::new(&entry.path)
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into_owned(),
                path: entry.path,
                created_at: None,
                updated_at: entry.updated_at,
                line: None,
                column: None,
            },
            None => continue,
        };
        if let Some(title) = entry.title {
            a.title = title;
        }
        a.pinned = entry.pinned;
        a.role = entry.role;
        // Mentions and filesystem changes do not count as a new delivery.
        if !a.exists {
            a.updated_at = entry.updated_at;
        }
        a.created_at = Some(entry.created_at);
        result.push(RankedArtifact {
            item: a,
            rank_at: entry.registered_at.unwrap_or(entry.created_at),
        });
    }
    // Compatibility hints from legacy clients must never undo a rewind or change an indexed role.
    if let Some(root) = root.filter(|_| !legacy.is_empty()) {
        for a in workspace_artifacts(root, legacy) {
            if !result
                .iter()
                .any(|old| old.item.source == a.source && old.item.path == a.path)
            {
                result.push(RankedArtifact {
                    rank_at: a.created_at.unwrap_or(a.updated_at),
                    item: a,
                });
            }
        }
    }
    result
}

pub(super) async fn for_session(
    state: &AppState,
    session: Session,
    legacy: Vec<WorkspaceArtifactReference>,
) -> Result<Vec<RankedArtifact>, RpcError> {
    let fresh = catch_up(state, &session.id).await.map_err(internal)?;
    if fresh.todo_id != session.todo_id
        || (fresh.status == SessionStatus::Archived && session.status != SessionStatus::Archived)
    {
        return Ok(Vec::new());
    }
    let session = fresh;
    let mut rows = state
        .store
        .indexed_artifacts(&session.id)
        .await
        .map_err(internal)?;
    let root = workspace_root(&session);
    let native = native_root(&state.home, &session);
    if let Some(dir) = native.clone() {
        let current = tokio::task::spawn_blocking(move || native_artifacts(&dir))
            .await
            .map_err(internal)?;
        let mut additions = Vec::new();
        for a in current {
            if rows
                .iter()
                .any(|r| r.source == a.source && r.path == a.path)
            {
                continue;
            }
            additions.push(ArtifactChange::Seen(
                0,
                row(&a, ArtifactRole::Deliverable, None),
            ));
            rows.push(row(&a, ArtifactRole::Deliverable, None));
        }
        if !additions.is_empty() {
            state
                .store
                .apply_artifacts(&session, None, &additions)
                .await
                .map_err(internal)?;
        }
    }
    let mut artifacts = tokio::task::spawn_blocking(move || {
        materialize(root.as_deref(), native.as_deref(), rows, legacy)
    })
    .await
    .map_err(internal)?;
    for a in &mut artifacts {
        a.item.session_id = Some(session.id.clone());
        a.item.session_title = Some(session.title.clone());
    }
    Ok(artifacts)
}

fn sorted(mut artifacts: Vec<RankedArtifact>) -> Vec<ConversationArtifact> {
    artifacts.sort_by(|a, b| {
        b.item.pinned
            .cmp(&a.item.pinned)
            .then(b.item.role.cmp(&a.item.role))
            .then(b.rank_at.cmp(&a.rank_at))
            .then_with(|| a.item.path.cmp(&b.item.path))
            .then_with(|| a.item.session_id.cmp(&b.item.session_id))
    });
    artifacts.into_iter().map(|a| a.item).collect()
}

pub(crate) async fn list(
    state: &AppState,
    params: ListSessionArtifactsParams,
) -> Result<Vec<ConversationArtifact>, RpcError> {
    let session = load_session(state, &params.session_id).await?;
    let artifacts =
        for_session(state, session, params.workspace_files.unwrap_or_default()).await?;
    Ok(sorted(artifacts))
}

pub(crate) async fn list_todo(
    state: &AppState,
    params: ListTodoArtifactsParams,
) -> Result<Vec<ConversationArtifact>, RpcError> {
    let sessions = state
        .store
        .sessions_for_todo(&params.todo_id)
        .await
        .map_err(internal)?;
    let names: HashMap<_, _> = state
        .store
        .list_agents()
        .await
        .map_err(internal)?
        .into_iter()
        .map(|a| (a.id, a.name))
        .collect();
    let mut result = Vec::new();
    for session in sessions
        .into_iter()
        .filter(|s| s.status != SessionStatus::Archived)
    {
        let name = names.get(&session.agent_id);
        let mut artifacts = for_session(state, session, Vec::new()).await?;
        for a in &mut artifacts {
            a.item.agent_name = name.cloned();
        }
        result.extend(artifacts);
    }
    Ok(sorted(result))
}

pub(crate) async fn pin(state: &AppState, params: PinArtifactParams) -> Result<(), RpcError> {
    state
        .store
        .pin_artifact(
            &params.session_id,
            params.source,
            &params.path,
            params.pinned,
        )
        .await
        .map_err(not_found)?;
    state.broadcast(ServerEvent::ArtifactsChanged {
        session_id: params.session_id,
    });
    Ok(())
}
