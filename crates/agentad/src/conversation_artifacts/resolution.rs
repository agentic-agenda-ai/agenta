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
        base_external_path: None,
        base_source: p.base_source,
        allow_todo_fallback: None,
    };
    match resolve_scoped(state, params).await? {
        Outcome::Resolved { artifact } => Ok(artifact),
        Outcome::Ambiguous { .. } => Err(crate::rpc::conflict(
            "匹配到多个产物，请在当前会话的产物列表中按目录选择。",
        )),
        Outcome::ExternalFile { .. } | Outcome::ExternalDirectory { .. } | Outcome::OutsideScope { .. } => {
            Err(not_found(OUTSIDE_WORKSPACE_MESSAGE))
        }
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
    let roots = native_artifact_roots(home, session);
    let (slot, doc) = native_document(
        &roots, path, p.base_path.as_deref(), p.base_source,
        |native, requested, base| resolve_path_with_locator(
            workspace.as_deref(), native, requested, base, p.base_source, None, true,
        ),
    )?;
    let slot = if doc.source == ArtifactSource::Antigravity { slot } else { 0 };
    if doc.file.is_dir() {
        let path = doc
            .file
            .strip_prefix(&doc.root)
            .ok()
            .and_then(Path::to_str)
            .ok_or(AssetError::NotFound)?;
        return Ok(Outcome::Directory {
            source: doc.source,
            path: native_path(slot, path),
            session_id: session.id.clone(),
        });
    }
    if p.path.ends_with('/') {
        return Err(AssetError::NotFound);
    }
    let mut artifact = artifact_from_document(doc).ok_or(AssetError::NotFound)?;
    artifact.path = native_path(slot, &artifact.path);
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

    fn collect(&mut self, mut index: registry::SessionIndex, raw: &str, agent: Option<&String>) {
        let (name, line, column) =
            link_locator(raw).map_or((raw, None, None), |(n, l, c)| (n, Some(l), c));
        let short = Path::new(name);
        let id = index.session.id.clone();
        let title = index.session.title.clone();
        let root = index.root.clone();
        let mut parents = HashSet::new();
        // Only hydrate suffix hits. An unrelated file must not be opened or
        // sampled merely to identify a delivery directory. Validate one live
        // anchor per parent, ignoring stale pins and replaced symlinks.
        index.rows.retain(|row| {
            let path = Path::new(&row.path);
            if row.source == ArtifactSource::Workspace && row.role != ArtifactRole::Referenced {
                if let (Some(root), Some(parent)) = (&root, path.parent()) {
                    if !parent.as_os_str().is_empty()
                        && !parents.contains(parent)
                        && workspace_file(root, &row.path) == Some(root.join(path))
                    {
                        parents.insert(parent.to_owned());
                    }
                }
            }
            !name.ends_with('/') && path.ends_with(short)
        });
        for mut row in index.materialize(vec![]) {
            if row.item.exists {
                row.item.line = line;
                row.item.column = column;
                row.item.agent_name = agent.cloned();
                self.files.push(row);
            }
        }
        let Some(root) = root else { return };
        for parent in parents {
            let dir = root.join(&parent);
            if parent.ends_with(short) {
                self.directories
                    .entry(dir.clone())
                    .or_insert_with(|| Outcome::Directory {
                        session_id: id.clone(),
                        source: ArtifactSource::Workspace,
                        path: parent.to_string_lossy().into_owned(),
                    });
            }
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
                        session_id: id.clone(),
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
                    item.session_id = Some(id.clone());
                    item.session_title = Some(title.clone());
                    item.agent_name = agent.cloned();
                    self.add(item);
                }
            }
        }
    }
}

// Only the typed, user-initiated link RPC can cross the artifact boundary.
// The legacy file RPC goes directly to resolve_scoped, as do ordinary chat links.
pub(crate) async fn resolve_link(
    state: &AppState,
    params: ResolveSessionLinkParams,
) -> Result<Outcome, RpcError> {
    let explicit = params.path.starts_with('/')
        || params.path.starts_with("~/")
        || params.path.starts_with("file://");
    if !explicit
        && params
            .base_external_path
            .as_deref()
            .unwrap_or_default()
            .is_empty()
    {
        return resolve_scoped(state, params).await;
    }
    let session = load_session(state, &params.session_id).await?;
    let home = state.home.clone();
    tokio::task::spawn_blocking(move || {
        resolve_clicked_path(&home, &session, &params)
            .unwrap_or_else(|error| miss(params.path, error))
    })
    .await
    .map_err(internal)
}

fn resolve_clicked_path(
    home: &Path,
    session: &Session,
    params: &ResolveSessionLinkParams,
) -> Result<Outcome, AssetError> {
    use crate::external_files::{absolute_path, describe};
    let workspace = workspace_root(session);
    let native = native_artifact_roots(home, session);
    let scoped = |path: &Path| {
        workspace
            .iter()
            .chain(native.iter().flatten())
            .any(|root| path.starts_with(root))
    };
    let path = if params.path.starts_with("file://") {
        link_path(&params.path)
            .filter(|path| path.is_absolute())
            .ok_or(AssetError::NotFound)?
    } else if let Some(path) = absolute_path(&params.path) {
        path
    } else {
        let base = params
            .base_external_path
            .as_deref()
            .and_then(absolute_path)
            .and_then(|p| p.canonicalize().ok())
            .filter(|p| p.is_file())
            .ok_or(AssetError::NotFound)?;
        if scoped(&base) {
            // A skill may itself live in the workspace. Its relative links must
            // follow the same traversal rules as any other scoped document.
            let mut local = params.clone();
            local.path = base.to_string_lossy().into_owned();
            let Outcome::Resolved { artifact } = exact(home, session, &local, &base)? else {
                return Err(AssetError::OutsideScope);
            };
            local.path.clone_from(&params.path);
            local.base_path = Some(artifact.path);
            local.base_source = Some(artifact.source);
            return exact(home, session, &local, Path::new(&params.path));
        }
        base.parent()
            .ok_or(AssetError::NotFound)?
            .join(&params.path)
    };

    // Prefer literal names (including colons) before interpreting a locator.
    let (file, line, column) = match path.canonicalize() {
        Ok(file) => (file, None, None),
        Err(_) => {
            let (name, line, column) = path
                .to_str()
                .and_then(link_locator)
                .ok_or(AssetError::NotFound)?;
            let file = Path::new(name)
                .canonicalize()
                .map_err(|_| AssetError::NotFound)?;
            (file, Some(line), column)
        }
    };
    if scoped(&file) {
        // A rejected scoped file (e.g. .git or private native metadata) cannot
        // fall through to the external viewer.
        let mut result = exact(home, session, params, &file)?;
        if let Outcome::Resolved { artifact } = &mut result {
            artifact.line = line;
            artifact.column = column;
        }
        return Ok(result);
    }
    describe(&file, params.path.ends_with('/'), line, column).ok_or(AssetError::NotFound)
}

async fn resolve_scoped(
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
    let short = params.path.trim_end_matches('/');
    let anchored = params.base_path.is_some()
        || params.base_source.is_some()
        || short.is_empty()
        || short
            .split('/')
            .any(|p| matches!(p, "" | "." | "..") || p.eq_ignore_ascii_case(".git"))
        || short.contains(['\\', '*', '?', '#'])
        || short.chars().any(char::is_control);
    let current = session.clone();
    let (direct, index) = tokio::join!(
        tokio::task::spawn_blocking(move || {
            let result = exact(&home, &current, &params, &path);
            (params, result)
        }),
        async {
            if anchored {
                Ok(None)
            } else {
                registry::load_index(state, session.clone()).await
            }
        }
    );
    let (params, direct) = direct.map_err(internal)?;
    let requested = params.path;
    if anchored || matches!(direct, Err(AssetError::OutsideScope)) {
        return Ok(direct.unwrap_or_else(|e| miss(requested, e)));
    }
    let Some(index) = index? else {
        return Ok(Outcome::NotFound { requested });
    };
    let (mut found, session, requested) = tokio::task::spawn_blocking(move || {
        let mut found = Matches::default();
        found.collect(index, &requested, None);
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
                    .map(|a| a.name.clone()).or_else(||peer.agent_name_snapshot.clone());
                let Some(index) = registry::load_index(state, peer).await? else {
                    continue;
                };
                if index.rows.is_empty() {
                    continue;
                }
                let raw = requested.clone();
                found = tokio::task::spawn_blocking(move || {
                    found.collect(index, &raw, name.as_ref());
                    found
                })
                .await
                .map_err(internal)?;
            }
        }
    }
    Ok(found.finish(requested))
}
