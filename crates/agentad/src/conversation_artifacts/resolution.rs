//! Exact links, chat references and the legacy file RPC share one resolution policy.
//! Neither cross-session search nor delivery roots apply to document subresources.
use super::*;
use agenta_protocol::{
    ArtifactRole, FileResolutionOutcome as Outcome, ResolveSessionLinkParams, SessionStatus,
};
use registry::RankedArtifact;
use std::collections::BTreeMap;

pub(crate) async fn resolve_file(
    state: &AppState,
    p: ResolveSessionFileParams,
) -> Result<ConversationArtifact, RpcError> {
    let params = ResolveSessionLinkParams {
        session_id: p.session_id,
        path: p.path,
        base_path: p.base_path,
        base_source: p.base_source,
        allow_todo_fallback: None,
    };
    match resolve_link(state, params).await? {
        Outcome::Resolved { artifact } => Ok(artifact),
        Outcome::Ambiguous { .. } => Err(crate::rpc::conflict(
            "匹配到多个产物，请在当前会话的产物列表中按目录选择。",
        )),
        Outcome::OutsideScope { .. } => Err(not_found(OUTSIDE_WORKSPACE_MESSAGE)),
        Outcome::NotFound { .. } | Outcome::Directory { .. } => Err(not_found("文件不可用")),
    }
}

fn miss(requested: String, error: AssetError) -> Outcome {
    match error {
        AssetError::OutsideScope => Outcome::OutsideScope { requested },
        _ => Outcome::NotFound { requested },
    }
}

fn exact(
    home: &Path,
    session: &Session,
    p: &ResolveSessionLinkParams,
    path: &Path,
) -> Result<Outcome, AssetError> {
    let workspace = workspace_root(session);
    let native = native_root(home, session);
    let lookup = |target: &Path| {
        resolve_document_target(
            workspace.as_deref(),
            native.as_deref(),
            target,
            p.base_path.as_deref(),
            p.base_source,
            None,
            true,
        )
    };
    let ((source, root, file), line, column) = match lookup(path) {
        Ok(target) => (target, None, None),
        Err(AssetError::NotFound) => {
            let (name, line, column) = path
                .to_str()
                .and_then(link_locator)
                .ok_or(AssetError::NotFound)?;
            (lookup(Path::new(name))?, Some(line), column)
        }
        Err(error) => return Err(error),
    };
    if file.is_dir() {
        let path = file
            .strip_prefix(root)
            .ok()
            .and_then(Path::to_str)
            .ok_or(AssetError::NotFound)?;
        return Ok(Outcome::Directory {
            source,
            path: path.into(),
            session_id: session.id.clone(),
        });
    }
    if p.path.ends_with('/') {
        return Err(AssetError::NotFound);
    }
    let mut artifact = artifact_from_document(ResolvedDocument {
        source,
        root,
        file,
        line,
        column,
    })
    .ok_or(AssetError::NotFound)?;
    artifact.session_id = Some(session.id.clone());
    Ok(Outcome::Resolved { artifact })
}

#[derive(Default)]
struct Matches {
    files: Vec<RankedArtifact>,
    // Different sessions may share a canonical directory. Never pick from two
    // distinct directories: the protocol has no directory-ambiguity variant.
    directories: BTreeMap<PathBuf, Outcome>,
    outside: bool,
}

impl Matches {
    fn add(&mut self, item: ConversationArtifact) {
        let rank_at = item
            .registered_at
            .or(item.created_at)
            .unwrap_or(item.updated_at);
        self.files.push(RankedArtifact { item, rank_at });
    }

    fn finish(self, requested: String) -> Outcome {
        let mut files = self.files;
        // Both produced and delivered files are authoritative. An untracked
        // root file must not shadow them. Sort before physical deduplication.
        if files
            .iter()
            .any(|a| a.item.role != ArtifactRole::Referenced)
        {
            files.retain(|a| a.item.role != ArtifactRole::Referenced);
        }
        let mut seen = HashSet::new();
        let mut candidates: Vec<_> = registry::sorted(files)
            .into_iter()
            .filter(|a| {
                seen.insert((
                    a.source == ArtifactSource::Workspace,
                    a.canonical_id.clone(),
                ))
            })
            .take(20)
            .collect();
        match candidates.len() {
            0 if self.directories.len() == 1 => self.directories.into_values().next().unwrap(),
            0 if self.outside => Outcome::OutsideScope { requested },
            0 => Outcome::NotFound { requested },
            1 => Outcome::Resolved {
                artifact: candidates.remove(0),
            },
            _ => Outcome::Ambiguous { candidates },
        }
    }

    fn collect(
        &mut self,
        session: &Session,
        indexed: Vec<RankedArtifact>,
        raw: &str,
        agent: Option<&String>,
    ) {
        let (name, line, column) =
            link_locator(raw).map_or((raw, None, None), |(n, l, c)| (n, Some(l), c));
        let short = Path::new(name);
        let mut parents = HashSet::new();
        for row in indexed {
            let mut item = row.item;
            if !item.exists {
                continue;
            }
            let path = Path::new(&item.path);
            if item.source == ArtifactSource::Workspace && item.role != ArtifactRole::Referenced {
                if let Some(parent) = path.parent().filter(|dir| !dir.as_os_str().is_empty()) {
                    parents.insert(parent.to_owned());
                }
            }
            if !name.ends_with('/') && path.ends_with(short) {
                item.line = line;
                item.column = column;
                item.agent_name = agent.cloned();
                self.files.push(RankedArtifact {
                    item,
                    rank_at: row.rank_at,
                });
            }
        }
        let Some(root) = workspace_root(session) else {
            return;
        };
        for parent in parents {
            let dir = root.join(parent);
            // Never let a delivery-relative symlink point at another project
            // folder, even if that folder also happens to be in this workspace.
            let file = match resolve_in_root(&dir, ArtifactSource::Workspace, short, &dir, true) {
                Ok(file) => file,
                Err(AssetError::OutsideScope) => {
                    self.outside = true;
                    continue;
                }
                Err(_) => continue,
            };
            let Some(path) = workspace_relative(&root, &file).and_then(Path::to_str) else {
                continue;
            };
            if file.is_dir() {
                self.directories
                    .entry(file.clone())
                    .or_insert_with(|| Outcome::Directory {
                        session_id: session.id.clone(),
                        source: ArtifactSource::Workspace,
                        path: path.into(),
                    });
            } else if !name.ends_with('/') {
                if let Some(mut item) = artifact_from_document(ResolvedDocument {
                    root: root.clone(),
                    file,
                    source: ArtifactSource::Workspace,
                    line,
                    column,
                }) {
                    item.session_id = Some(session.id.clone());
                    item.session_title = Some(session.title.clone());
                    item.agent_name = agent.cloned();
                    self.add(item);
                }
            }
        }
    }
}

pub(crate) async fn resolve_link(
    state: &AppState,
    params: ResolveSessionLinkParams,
) -> Result<Outcome, RpcError> {
    let session = load_session(state, &params.session_id).await?;
    let Some(path) = link_path(&params.path) else {
        return Ok(Outcome::NotFound {
            requested: params.path,
        });
    };
    let home = state.home.clone();
    let (session, params, direct) = tokio::task::spawn_blocking(move || {
        let result = exact(&home, &session, &params, &path);
        (session, params, result)
    })
    .await
    .map_err(internal)?;
    let requested = params.path;
    let short = requested.trim_end_matches('/');
    if params.base_path.is_some()
        || params.base_source.is_some()
        || short.is_empty()
        || short
            .split('/')
            .any(|p| matches!(p, "" | "." | "..") || p.eq_ignore_ascii_case(".git"))
        || short.contains(['\\', '*', '?', '#'])
        || short.chars().any(char::is_control)
        || matches!(direct, Err(AssetError::OutsideScope))
    {
        return Ok(direct.unwrap_or_else(|e| miss(requested, e)));
    }
    let indexed = registry::for_session(state, session.clone(), vec![]).await?;
    let (mut found, session, requested) = tokio::task::spawn_blocking(move || {
        let mut found = Matches::default();
        found.collect(&session, indexed, &requested, None);
        match direct {
            Ok(Outcome::Resolved { artifact }) => found.add(artifact),
            Ok(dir @ Outcome::Directory { .. }) => {
                if let (Some(root), Outcome::Directory { path, .. }) =
                    (workspace_root(&session), &dir)
                {
                    found.directories.insert(root.join(path), dir);
                }
            }
            _ => {}
        }
        (found, session, requested)
    })
    .await
    .map_err(internal)?;
    if found.files.is_empty()
        && found.directories.is_empty()
        && !found.outside
        && params.allow_todo_fallback != Some(false)
    {
        if let Some(todo) = session.todo_id {
            let peers = state
                .store
                .sessions_for_todo(&todo)
                .await
                .map_err(internal)?;
            let agents = state.store.list_agents().await.map_err(internal)?;
            for peer in peers
                .into_iter()
                .filter(|s| s.id != session.id && s.status != SessionStatus::Archived)
            {
                let name = agents
                    .iter()
                    .find(|a| a.id == peer.agent_id)
                    .map(|a| a.name.clone());
                let indexed = registry::for_session(state, peer.clone(), vec![]).await?;
                if indexed.is_empty() {
                    continue;
                }
                let raw = requested.clone();
                found = tokio::task::spawn_blocking(move || {
                    found.collect(&peer, indexed, &raw, name.as_ref());
                    found
                })
                .await
                .map_err(internal)?;
            }
        }
    }
    Ok(found.finish(requested))
}
