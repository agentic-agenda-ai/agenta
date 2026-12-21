use crate::{
    rpc::{internal, not_found},
    state::AppState,
};
use agenta_protocol::{
    ArtifactFormat, ArtifactSource, ConversationArtifact, ConversationArtifactPreview,
    ListSessionArtifactsParams, ReadSessionArtifactParams, ResolveSessionFileParams, RpcError,
    Session, WorkspaceArtifactReference,
};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use chrono::{DateTime, Utc};
use serde::Deserialize;
use std::{
    collections::HashSet,
    ffi::OsString,
    fmt,
    fs::{self, File},
    io::Read,
    path::{Component, Path, PathBuf},
};

const MAX_PREVIEW_BYTES: u64 = 512 * 1024;
/// Legacy `data:` previews stay for small raster images. SVG, AVIF, and
/// larger images are streamed through the read-only `/artifacts/...` route.
pub(crate) const MAX_IMAGE_BYTES: u64 = 4 * 1024 * 1024;
const TEXT_SAMPLE_BYTES: u64 = 8 * 1024;
const MAX_METADATA_BYTES: u64 = 64 * 1024;
const OUTSIDE_WORKSPACE_MESSAGE: &str =
    "链接指向会话目录外的文件。请让 Agent 把文件保存到当前会话目录，再发送链接。";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AssetError {
    SessionNotFound,
    NotFound,
    OutsideScope,
    Unsupported,
}

impl fmt::Display for AssetError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::SessionNotFound => "会话不存在",
            Self::NotFound => "文件不可用",
            Self::OutsideScope => OUTSIDE_WORKSPACE_MESSAGE,
            Self::Unsupported => "不支持的文件类型",
        })
    }
}

impl std::error::Error for AssetError {}

mod registry;
pub(crate) use registry::{
    index_after_event, list, list_todo, pin, register, register_report_links,
};

mod resolution;
pub(crate) use resolution::{resolve_file, resolve_link};

/// Opens one whitelisted image inside the session's workspace or native root.
/// The HTTP layer owns the 20 MB stream limit and response headers.
pub(crate) async fn open_asset(
    state: &AppState,
    session_id: &str,
    source: ArtifactSource,
    path: &str,
    base_path: Option<&str>,
) -> anyhow::Result<(File, &'static str)> {
    open_document(state, session_id, source, path, base_path, image_mime_type).await
}

async fn open_document(
    state: &AppState,
    session_id: &str,
    source: ArtifactSource,
    path: &str,
    base_path: Option<&str>,
    mime_type: fn(&Path) -> Option<&'static str>,
) -> anyhow::Result<(File, &'static str)> {
    let session = state
        .store
        .get_session(session_id)
        .await
        .map_err(|error| anyhow::anyhow!("load session for artifact asset: {error}"))?
        .ok_or(anyhow::Error::new(AssetError::SessionNotFound))?;
    let home = state.home.clone();
    let path = path.to_owned();
    let base_path = base_path.map(str::to_owned);
    tokio::task::spawn_blocking(move || {
        let workspace = workspace_root(&session);
        let roots = native_artifact_roots(&home, &session);
        let requested = link_path(&path).ok_or(anyhow::Error::new(AssetError::NotFound))?;
        let (_, (_, _, file)) = native_document(
            &roots, &requested, base_path.as_deref(), Some(source),
            |native, requested, base| resolve_document_asset(
                workspace.as_deref(), native, requested, base, Some(source), Some(source),
            ),
        ).map_err(anyhow::Error::new)?;
        let mime = mime_type(&file).ok_or(anyhow::Error::new(AssetError::Unsupported))?;
        let file = open_canonical_file(&file).ok_or(anyhow::Error::new(AssetError::NotFound))?;
        Ok((file, mime))
    })
    .await
    .map_err(anyhow::Error::new)?
}

pub(crate) async fn preview(
    state: &AppState,
    params: ReadSessionArtifactParams,
) -> Result<ConversationArtifactPreview, RpcError> {
    let session = load_session(state, &params.session_id).await?;
    let home = state.home.clone();
    let preview = tokio::task::spawn_blocking(move || {
        let file = artifact_file(&home, &session, params.source, &params.path)?;
        match preview_format(&file) {
            ArtifactFormat::Image => read_image_preview(&file),
            ArtifactFormat::Markdown | ArtifactFormat::Text => read_preview(&file),
            ArtifactFormat::File => None,
        }
    })
    .await
    .map_err(internal)?;
    preview.ok_or_else(|| not_found("无法预览产物"))
}

pub(crate) async fn location(
    state: &AppState,
    params: ReadSessionArtifactParams,
) -> Result<String, RpcError> {
    let session = load_session(state, &params.session_id).await?;
    let home = state.home.clone();
    let file = tokio::task::spawn_blocking(move || {
        artifact_file(&home, &session, params.source, &params.path)?
            .into_os_string()
            .into_string()
            .ok()
    })
    .await
    .map_err(internal)?;
    file.ok_or_else(|| not_found("文件不可用"))
}

async fn load_session(state: &AppState, id: &str) -> Result<Session, RpcError> {
    state
        .store
        .get_session(id)
        .await
        .map_err(internal)?
        .ok_or_else(|| not_found("会话不存在"))
}

fn workspace_root(session: &Session) -> Option<PathBuf> {
    let root = fs::canonicalize(session.worktree_path.as_deref()?).ok()?;
    root.is_dir().then_some(root)
}

use agenta_runtime::adapter::native_artifact_roots;

// Keep original links unchanged, and distinguish newer providers' files
// without putting absolute paths or provider credentials on the wire.
fn native_path(slot: usize, path: &str) -> String {
    if slot == 0 { path.to_owned() } else { format!("@origin-{slot}/{path}") }
}

fn native_locator(path: &str) -> (usize, &str) {
    if let Some((slot, relative)) = path.strip_prefix("@origin-").and_then(|s| s.split_once('/')) {
        if let Ok(slot) = slot.parse::<usize>() {
            return (slot, relative);
        }
    }
    (0, path)
}

fn native_document<T>(
    roots: &[Option<PathBuf>],
    path: &Path,
    base: Option<&str>,
    source: Option<ArtifactSource>,
    resolve: impl Fn(Option<&Path>, &Path, Option<&str>) -> Result<T, AssetError>,
) -> Result<(usize, T), AssetError> {
    if path.is_absolute() {
        let mut error = AssetError::NotFound;
        for (slot, root) in roots.iter().enumerate() {
            match resolve(root.as_deref(), path, base) {
                Ok(file) => return Ok((slot, file)),
                Err(AssetError::NotFound) => {}
                Err(other) => error = other,
            }
        }
        if !roots.is_empty() { return Err(error); }
    }
    let (slot, request, base) = if source == Some(ArtifactSource::Antigravity) {
        if let Some(base) = base.filter(|value| !value.is_empty()) {
            let (slot, base) = native_locator(base);
            (slot, path, Some(base))
        } else {
            let (slot, path) = native_locator(path.to_str().ok_or(AssetError::NotFound)?);
            (slot, Path::new(path), None)
        }
    } else {
        (0, path, base)
    };
    let root = roots.get(slot).and_then(Option::as_deref);
    if root.is_none() && slot != 0 {
        return Err(AssetError::NotFound);
    }
    resolve(root, request, base).map(|file| (slot, file))
}

fn artifact_file(
    home: &Path,
    session: &Session,
    source: ArtifactSource,
    path: &str,
) -> Option<PathBuf> {
    let workspace = workspace_root(session);
    let roots = native_artifact_roots(home, session);
    let requested = link_path(path)?;
    let (_, (resolved_source, _, file)) = native_document(
        &roots, &requested, None, Some(source),
        |native, path, _| resolve_document_asset(workspace.as_deref(), native, path, None, None, Some(source)),
    ).ok()?;
    (resolved_source == source).then_some(file)
}

fn link_path(requested: &str) -> Option<PathBuf> {
    if requested.starts_with("file://") {
        url::Url::parse(requested).ok()?.to_file_path().ok()
    } else {
        Some(PathBuf::from(requested))
    }
}

#[derive(Debug)]
struct ResolvedDocument {
    source: ArtifactSource,
    root: PathBuf,
    file: PathBuf,
    line: Option<u32>,
    column: Option<u32>,
}

/// Single path resolver shared by `session.resolveFile` and the read-only
/// artifact route. Absolute paths must canonicalize inside a session root.
/// Relative paths prefer the document directory, then fall back to legacy
/// workspace-root (and single-file-name native) resolution.
fn resolve_document_asset(
    workspace: Option<&Path>,
    native: Option<&Path>,
    requested: &Path,
    base_path: Option<&str>,
    base_source: Option<ArtifactSource>,
    source_hint: Option<ArtifactSource>,
) -> Result<(ArtifactSource, PathBuf, PathBuf), AssetError> {
    resolve_document_target(
        workspace,
        native,
        requested,
        base_path,
        base_source,
        source_hint,
        false,
    )
}

fn resolve_document_target(
    workspace: Option<&Path>,
    native: Option<&Path>,
    requested: &Path,
    base_path: Option<&str>,
    base_source: Option<ArtifactSource>,
    source_hint: Option<ArtifactSource>,
    directories: bool,
) -> Result<(ArtifactSource, PathBuf, PathBuf), AssetError> {
    if requested.is_absolute() {
        return resolve_absolute_asset(workspace, native, requested, directories);
    }
    if workspace.is_none() && native.is_none() {
        return Err(AssetError::NotFound);
    }
    let mut outside_seen = false;
    let base_path = base_path.filter(|path| !path.is_empty());

    if let Some(base_path) = base_path {
        let base_source = base_source.unwrap_or(ArtifactSource::Workspace);
        if let Some(root) = root_for_source(workspace, native, base_source) {
            if let Some(base_dir) = base_directory(root, base_path) {
                match resolve_in_root(root, base_source, requested, &base_dir, directories) {
                    Ok(file) => return Ok((base_source, root.to_path_buf(), file)),
                    Err(AssetError::OutsideScope) => outside_seen = true,
                    Err(_) => {}
                }
            }
        }
    }

    if base_path.is_none() {
        if let Some(source) = source_hint {
            if let Some(root) = root_for_source(workspace, native, source) {
                match resolve_in_root(root, source, requested, root, directories) {
                    Ok(file) => return Ok((source, root.to_path_buf(), file)),
                    Err(AssetError::OutsideScope) => outside_seen = true,
                    Err(_) => {}
                }
            }
        }
    }

    if let Some(root) = workspace {
        match resolve_in_root(
            root,
            ArtifactSource::Workspace,
            requested,
            root,
            directories,
        ) {
            Ok(file) => return Ok((ArtifactSource::Workspace, root.to_path_buf(), file)),
            Err(AssetError::OutsideScope) => outside_seen = true,
            Err(_) => {}
        }
    }

    if let Some(root) = native {
        if requested.file_name() == Some(requested.as_os_str()) {
            match resolve_in_root(
                root,
                ArtifactSource::Antigravity,
                requested,
                root,
                directories,
            ) {
                Ok(file) => return Ok((ArtifactSource::Antigravity, root.to_path_buf(), file)),
                Err(AssetError::OutsideScope) => outside_seen = true,
                Err(_) => {}
            }
        }
    }

    Err(if outside_seen {
        AssetError::OutsideScope
    } else {
        AssetError::NotFound
    })
}

fn root_for_source<'a>(
    workspace: Option<&'a Path>,
    native: Option<&'a Path>,
    source: ArtifactSource,
) -> Option<&'a Path> {
    match source {
        ArtifactSource::Workspace => workspace,
        ArtifactSource::Antigravity => native,
    }
}

fn resolve_absolute_asset(
    workspace: Option<&Path>,
    native: Option<&Path>,
    requested: &Path,
    directories: bool,
) -> Result<(ArtifactSource, PathBuf, PathBuf), AssetError> {
    let file = match requested.canonicalize() {
        Ok(file) => file,
        Err(_) => {
            // Missing absolute links get the same guidance whether the external
            // file exists or not, while a missing file inside a session root is
            // a plain unavailable file.
            let within = [workspace, native].into_iter().flatten().any(|root| {
                requested.starts_with(root)
                    || requested
                        .parent()
                        .and_then(|parent| parent.canonicalize().ok())
                        .is_some_and(|parent| parent.starts_with(root))
            });
            return Err(if within {
                AssetError::NotFound
            } else {
                AssetError::OutsideScope
            });
        }
    };
    if let Some(root) = workspace {
        if file.starts_with(root) {
            return if workspace_relative(root, &file).is_some()
                && (file.is_file() || (directories && file.is_dir()))
            {
                Ok((ArtifactSource::Workspace, root.to_path_buf(), file))
            } else {
                Err(AssetError::NotFound)
            };
        }
    }
    if let Some(root) = native {
        if file.starts_with(root) {
            return if allowed_in_root(ArtifactSource::Antigravity, root, &file) {
                Ok((ArtifactSource::Antigravity, root.to_path_buf(), file))
            } else {
                Err(AssetError::NotFound)
            };
        }
    }
    Err(AssetError::OutsideScope)
}

fn resolve_in_root(
    root: &Path,
    source: ArtifactSource,
    requested: &Path,
    base_dir: &Path,
    directories: bool,
) -> Result<PathBuf, AssetError> {
    let candidate = lexical_candidate(root, base_dir, requested).ok_or(AssetError::OutsideScope)?;
    let file = candidate.canonicalize().map_err(|_| AssetError::NotFound)?;
    if !file.starts_with(root) {
        return Err(AssetError::OutsideScope);
    }
    if directories
        && source == ArtifactSource::Workspace
        && file.is_dir()
        && workspace_relative(root, &file).is_some()
    {
        return Ok(file);
    }
    if !allowed_in_root(source, root, &file) {
        return Err(AssetError::NotFound);
    }
    Ok(file)
}

/// Normalizes `requested` against `base_dir` without touching the filesystem.
/// Canonicalization still happens later to reject symlink escapes.
fn lexical_candidate(root: &Path, base_dir: &Path, requested: &Path) -> Option<PathBuf> {
    let relative_base = base_dir.strip_prefix(root).ok()?;
    let mut parts: Vec<OsString> = relative_base
        .components()
        .filter_map(|component| match component {
            Component::Normal(part) => Some(part.to_os_string()),
            _ => None,
        })
        .collect();
    for component in requested.components() {
        match component {
            Component::CurDir => {}
            Component::Normal(part) => parts.push(part.to_os_string()),
            Component::ParentDir => {
                parts.pop()?;
            }
            Component::RootDir | Component::Prefix(_) => return None,
        }
    }
    Some(
        parts
            .into_iter()
            .fold(root.to_path_buf(), |mut path, part| {
                path.push(part);
                path
            }),
    )
}

fn base_directory(root: &Path, base_path: &str) -> Option<PathBuf> {
    let base = link_path(base_path)?;
    let relative = if base.is_absolute() {
        base.canonicalize()
            .ok()?
            .strip_prefix(root)
            .ok()?
            .to_path_buf()
    } else {
        base
    };
    let candidate = lexical_candidate(root, root, &relative)?;
    let parent = candidate.parent()?.canonicalize().ok()?;
    (parent.strip_prefix(root).is_ok() && parent.is_dir()).then_some(parent)
}

fn allowed_in_root(source: ArtifactSource, root: &Path, file: &Path) -> bool {
    if !file
        .metadata()
        .map(|metadata| metadata.is_file())
        .unwrap_or(false)
    {
        return false;
    }
    match source {
        ArtifactSource::Workspace => workspace_relative(root, file).is_some(),
        ArtifactSource::Antigravity => {
            let Ok(relative) = file.strip_prefix(root) else {
                return false;
            };
            // Native images are resources: no metadata sidecar and no
            // top-level-only restriction. The artifact list keeps its strict
            // user-facing markdown filter.
            if image_mime_type(file).is_some() {
                return true;
            }
            let Some(name) = relative.to_str() else {
                return false;
            };
            relative.components().count() == 1 && native_metadata(root, name).is_some()
        }
    }
}

fn resolve_path_with_locator(
    workspace: Option<&Path>,
    native: Option<&Path>,
    requested: &Path,
    base_path: Option<&str>,
    base_source: Option<ArtifactSource>,
    source_hint: Option<ArtifactSource>,
    directories: bool,
) -> Result<ResolvedDocument, AssetError> {
    let lookup = |path: &Path| {
        resolve_document_target(
            workspace,
            native,
            path,
            base_path,
            base_source,
            source_hint,
            directories,
        )
    };
    let ((source, root, file), line, column) = match lookup(requested) {
        Ok(target) => (target, None, None),
        Err(AssetError::NotFound) => {
            let (name, line, column) = requested
                .to_str()
                .and_then(link_locator)
                .ok_or(AssetError::NotFound)?;
            (lookup(Path::new(name))?, Some(line), column)
        }
        Err(error) => return Err(error),
    };
    Ok(ResolvedDocument {
        source,
        root,
        file,
        line,
        column,
    })
}

fn resolve_artifact(
    workspace: Option<&Path>,
    native: Option<&Path>,
    requested: &str,
    base_path: Option<&str>,
    base_source: Option<ArtifactSource>,
    source_hint: Option<ArtifactSource>,
) -> Result<ConversationArtifact, AssetError> {
    let path = link_path(requested).ok_or(AssetError::NotFound)?;
    let document = resolve_path_with_locator(
        workspace,
        native,
        &path,
        base_path,
        base_source,
        source_hint,
        false,
    )?;
    artifact_from_document(document).ok_or(AssetError::NotFound)
}

#[cfg(test)]
fn resolve_test_link(
    workspace: Option<&Path>,
    native: Option<&Path>,
    requested: &Path,
) -> Option<ConversationArtifact> {
    let document =
        resolve_path_with_locator(workspace, native, requested, None, None, None, false).ok()?;
    artifact_from_document(document)
}

// Keep absolute workspace paths out of list responses.
fn canonical_id(file: &Path) -> String {
    use sha2::{Digest, Sha256};
    format!("{:x}", Sha256::digest(file.as_os_str().as_encoded_bytes()))
}

fn artifact_from_document(document: ResolvedDocument) -> Option<ConversationArtifact> {
    let metadata = document.file.metadata().ok()?;
    if !metadata.is_file() {
        return None;
    }
    let relative = document.file.strip_prefix(&document.root).ok()?;
    let path = relative.to_str()?.to_owned();
    match document.source {
        ArtifactSource::Workspace => {
            workspace_relative(&document.root, &document.file)?;
            Some(ConversationArtifact {
                canonical_id: Some(canonical_id(&document.file)),
                registered_at: None,
                session_id: None,
                agent_name: None,
                session_title: None,
                role: agenta_protocol::ArtifactRole::Referenced,
                pinned: false,
                exists: true,
                created_at: None,
                source: ArtifactSource::Workspace,
                format: preview_format(&document.file),
                path,
                title: document.file.file_name()?.to_str()?.to_owned(),
                updated_at: metadata.modified().ok()?.into(),
                line: document.line,
                column: document.column,
            })
        }
        ArtifactSource::Antigravity => {
            if let Some(mut artifact) = native_artifact(&document.root, &path) {
                artifact.line = document.line;
                artifact.column = document.column;
                return Some(artifact);
            }
            image_mime_type(&document.file)?;
            Some(ConversationArtifact {
                canonical_id: Some(canonical_id(&document.file)),
                registered_at: None,
                session_id: None,
                agent_name: None,
                session_title: None,
                role: agenta_protocol::ArtifactRole::Referenced,
                pinned: false,
                exists: true,
                created_at: None,
                source: ArtifactSource::Antigravity,
                format: ArtifactFormat::Image,
                path,
                title: document.file.file_name()?.to_str()?.to_owned(),
                updated_at: metadata.modified().ok()?.into(),
                line: document.line,
                column: document.column,
            })
        }
    }
}

fn link_locator(path: &str) -> Option<(&str, u32, Option<u32>)> {
    fn position(value: &str) -> Option<u32> {
        if !value.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        value.parse::<u32>().ok().filter(|number| *number > 0)
    }

    let (path, suffix) = path.rsplit_once(':')?;
    let position_at_end = position(suffix)?;
    if let Some((base, line)) = path.rsplit_once(':') {
        if let Some(line) = position(line) {
            return Some((base, line, Some(position_at_end)));
        }
    }
    Some((path, position_at_end, None))
}

// Discovery is intentionally narrower than explicit registration and link resolution.
fn indexed_format(path: &Path) -> Option<()> {
    match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "md" | "markdown" | "txt" | "csv" | "tsv" | "pdf" | "html" | "htm" | "docx" | "xlsx"
        | "pptx" | "png" | "jpg" | "jpeg" | "gif" | "webp" | "svg" | "avif" | "zip" | "tar"
        | "gz" | "tgz" | "7z" | "json" | "jsonl" | "ndjson" | "parquet" | "yaml" | "yml"
        | "ipynb" => Some(()),
        _ => None,
    }
}

fn is_markdown(path: &Path) -> bool {
    path.extension()
        .and_then(|s| s.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("md") || ext.eq_ignore_ascii_case("markdown"))
}

fn workspace_relative<'a>(root: &Path, file: &'a Path) -> Option<&'a Path> {
    let relative = file.strip_prefix(root).ok()?;
    (!relative.components().any(|part| {
        part.as_os_str()
            .to_str()
            .is_some_and(|name| name.eq_ignore_ascii_case(".git"))
    }))
    .then_some(relative)
}

fn workspace_file(root: &Path, requested: &str) -> Option<PathBuf> {
    let file = root.join(requested).canonicalize().ok()?;
    workspace_relative(root, &file)?;
    file.is_file().then_some(file)
}

/// An HTML renderer receives a grant for one document, never a workspace
/// token. Its subresources must remain below the document's real directory.
pub(crate) async fn open_frame_resource(
    state: &AppState,
    session_id: &str,
    document: PathBuf,
    relative: PathBuf,
) -> Option<(File, &'static str)> {
    let session = state.store.get_session(session_id).await.ok()??;
    tokio::task::spawn_blocking(move || {
        let root = workspace_root(&session)?;
        if ![&document, &relative]
            .iter()
            .all(|path| path.components().all(|c| matches!(c, Component::Normal(_))))
        {
            return None;
        }
        let html = workspace_file(&root, document.to_str()?)?;
        if !matches!(
            html.extension()?.to_str()?.to_ascii_lowercase().as_str(),
            "htm" | "html"
        ) {
            return None;
        }
        let scope = html.parent()?;
        let target = workspace_file(scope, relative.to_str()?)?;
        let mime = if target == html {
            "text/html; charset=utf-8"
        } else if let Some(mime) = image_mime_type(&target) {
            mime
        } else {
            match target.extension()?.to_str()?.to_ascii_lowercase().as_str() {
                "css" => "text/css; charset=utf-8",
                "js" | "mjs" => "text/javascript; charset=utf-8",
                "json" => "application/json",
                _ => return None,
            }
        };
        Some((open_canonical_file(&target)?, mime))
    })
    .await
    .ok()?
}

fn workspace_artifacts(
    root: &Path,
    mut references: Vec<WorkspaceArtifactReference>,
) -> Vec<ConversationArtifact> {
    references.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    let mut seen = HashSet::new();
    references
        .into_iter()
        .filter_map(|reference| {
            indexed_format(Path::new(&reference.path))?;
            let file = workspace_file(root, &reference.path)?;
            indexed_format(&file)?;
            let path = file.strip_prefix(root).ok()?.to_str()?.to_owned();
            if !seen.insert(path.clone()) {
                return None;
            }
            Some(ConversationArtifact {
                canonical_id: Some(canonical_id(&file)),
                registered_at: None,
                session_id: None,
                agent_name: None,
                session_title: None,
                role: agenta_protocol::ArtifactRole::Referenced,
                pinned: false,
                exists: true,
                created_at: None,
                source: ArtifactSource::Workspace,
                format: preview_format(&file),
                path,
                title: file.file_name()?.to_str()?.to_owned(),
                updated_at: reference.updated_at,
                line: None,
                column: None,
            })
        })
        .collect()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NativeMetadata {
    user_facing: bool,
    updated_at: Option<DateTime<Utc>>,
}

fn native_metadata(root: &Path, name: &str) -> Option<NativeMetadata> {
    let path = Path::new(name);
    if path.file_name()?.to_str()? != name || !is_markdown(path) {
        return None;
    }
    let file = root.join(path);
    let sidecar = root.join(format!("{name}.metadata.json"));
    if !fs::symlink_metadata(file).ok()?.is_file() {
        return None;
    }
    let contents = open_canonical_file(&sidecar)?.take(MAX_METADATA_BYTES);
    let metadata: NativeMetadata = serde_json::from_reader(contents).ok()?;
    metadata.user_facing.then_some(metadata)
}

fn native_artifacts(root: &Path) -> Vec<ConversationArtifact> {
    let Ok(entries) = fs::read_dir(root) else {
        return Vec::new();
    };
    entries
        .filter_map(|entry| {
            let entry = entry.ok()?;
            let name = entry.file_name().into_string().ok()?;
            native_artifact(root, &name)
        })
        .collect()
}

fn native_artifact(root: &Path, name: &str) -> Option<ConversationArtifact> {
    let metadata = native_metadata(root, name)?;
    let modified: DateTime<Utc> = root.join(name).metadata().ok()?.modified().ok()?.into();
    let updated_at = metadata
        .updated_at
        .map_or(modified, |sidecar| sidecar.max(modified));
    let title = Path::new(name).file_stem()?.to_str()?.replace('_', " ");
    Some(ConversationArtifact {
        canonical_id: Some(canonical_id(&root.join(name))),
        registered_at: None,
        session_id: None,
        agent_name: None,
        session_title: None,
        role: agenta_protocol::ArtifactRole::Referenced,
        pinned: false,
        exists: true,
        created_at: None,
        source: ArtifactSource::Antigravity,
        format: ArtifactFormat::Markdown,
        path: name.to_owned(),
        title,
        updated_at,
        line: None,
        column: None,
    })
}

pub(crate) fn preview_format(file: &Path) -> ArtifactFormat {
    if image_mime_type(file).is_some() {
        return ArtifactFormat::Image;
    }
    if is_markdown(file) {
        return ArtifactFormat::Markdown;
    }
    match file
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase()
        .as_str()
    {
        "html" | "htm" | "txt" | "csv" | "tsv" => ArtifactFormat::Text,
        "pdf" | "docx" | "xlsx" | "pptx" | "zip" | "tar" | "gz" | "tgz" | "7z" | "parquet" => {
            ArtifactFormat::File
        }
        _ if looks_like_text(file) => ArtifactFormat::Text,
        _ => ArtifactFormat::File,
    }
}

fn looks_like_text(file: &Path) -> bool {
    let Some(sample) = read_bytes(file, TEXT_SAMPLE_BYTES) else {
        return false;
    };
    let text = match std::str::from_utf8(&sample) {
        Ok(text) => text,
        Err(error) if error.error_len().is_none() && sample.len() as u64 == TEXT_SAMPLE_BYTES => {
            std::str::from_utf8(&sample[..error.valid_up_to()]).unwrap_or_default()
        }
        Err(_) => return false,
    };
    text.chars()
        .all(|ch| !ch.is_control() || matches!(ch, '\t' | '\n' | '\r'))
}

fn image_mime_type(file: &Path) -> Option<&'static str> {
    match file.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "svg" => Some("image/svg+xml"),
        "avif" => Some("image/avif"),
        _ => None,
    }
}

pub(crate) fn raster_preview_mime(file: &Path) -> Option<&'static str> {
    let mime_type = image_mime_type(file)?;
    // Keep the legacy `data:` preview only for small raster formats the old
    // renderer understood. SVG/AVIF and large images stream over HTTP.
    if !matches!(
        mime_type,
        "image/png" | "image/jpeg" | "image/gif" | "image/webp"
    ) {
        return None;
    }
    Some(mime_type)
}

pub(crate) fn read_image_preview(file: &Path) -> Option<ConversationArtifactPreview> {
    let mime_type = raster_preview_mime(file)?;
    let bytes = read_bytes(file, MAX_IMAGE_BYTES + 1)?;
    if bytes.len() as u64 > MAX_IMAGE_BYTES {
        return None;
    }
    Some(ConversationArtifactPreview {
        content: format!("data:{mime_type};base64,{}", STANDARD.encode(bytes)),
        truncated: false,
    })
}

fn read_bytes(file: &Path, limit: u64) -> Option<Vec<u8>> {
    let mut bytes = Vec::new();
    open_canonical_file(file)?
        .take(limit)
        .read_to_end(&mut bytes)
        .ok()?;
    Some(bytes)
}

fn open_canonical_file(path: &Path) -> Option<File> {
    let before = path.symlink_metadata().ok()?;
    if !before.is_file() || path.canonicalize().ok()? != path {
        return None;
    }
    let mut options = File::options();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        // A FIFO swapped in after lstat must not block a worker at open().
        options.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW | libc::O_NOCTTY);
    }
    let file = options.open(path).ok()?;
    let opened = file.metadata().ok()?;
    if !opened.is_file() || path.canonicalize().ok()? != path {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt as _;
        // Check the opened handle against the validated path before reading.
        let current = path.symlink_metadata().ok()?;
        let identity = (opened.dev(), opened.ino());
        if identity != (before.dev(), before.ino()) || identity != (current.dev(), current.ino()) {
            return None;
        }
    }
    Some(file)
}

pub(crate) fn read_preview(file: &Path) -> Option<ConversationArtifactPreview> {
    let mut bytes = read_bytes(file, MAX_PREVIEW_BYTES + 1)?;
    let truncated = bytes.len() as u64 > MAX_PREVIEW_BYTES;
    bytes.truncate(MAX_PREVIEW_BYTES as usize);
    let content = String::from_utf8_lossy(&bytes).into_owned();
    Some(ConversationArtifactPreview { content, truncated })
}

#[cfg(test)]
mod tests;
