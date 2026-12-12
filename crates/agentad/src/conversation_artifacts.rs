use crate::{
    rpc::{internal, not_found},
    state::AppState,
};
use agenta_protocol::{
    ArtifactFormat, ArtifactSource, ConversationArtifact, ConversationArtifactPreview,
    ListSessionArtifactsParams, ReadSessionArtifactParams, ResolveSessionFileParams, RpcError,
    RuntimeKind, Session, WorkspaceArtifactReference,
};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use chrono::{DateTime, Utc};
use serde::Deserialize;
use std::{
    collections::HashSet,
    fs::{self, File},
    io::{self, Read},
    path::{Path, PathBuf},
};

const MAX_PREVIEW_BYTES: u64 = 512 * 1024;
const MAX_IMAGE_BYTES: u64 = 4 * 1024 * 1024;
const TEXT_SAMPLE_BYTES: u64 = 8 * 1024;
const MAX_METADATA_BYTES: u64 = 64 * 1024;
const OUTSIDE_WORKSPACE_MESSAGE: &str =
    "链接指向会话目录外的文件。请让 Agent 把文件保存到当前会话目录，再发送链接。";

pub(crate) async fn list(
    state: &AppState,
    params: ListSessionArtifactsParams,
) -> Result<Vec<ConversationArtifact>, RpcError> {
    let session = load_session(state, &params.session_id).await?;
    let home = state.home.clone();
    tokio::task::spawn_blocking(move || {
        let mut artifacts = Vec::new();
        if let Some(root) = workspace_root(&session) {
            artifacts.extend(workspace_artifacts(
                &root,
                params.workspace_files.unwrap_or_default(),
            ));
        }
        if let Some(root) = native_root(&home, &session) {
            artifacts.extend(native_artifacts(&root));
        }
        artifacts.sort_by(|a, b| {
            b.updated_at
                .cmp(&a.updated_at)
                .then_with(|| a.path.cmp(&b.path))
        });
        artifacts
    })
    .await
    .map_err(internal)
}

pub(crate) async fn resolve_file(
    state: &AppState,
    params: ResolveSessionFileParams,
) -> Result<ConversationArtifact, RpcError> {
    let session = load_session(state, &params.session_id).await?;
    let home = state.home.clone();
    let requested = link_path(&params.path).ok_or_else(|| not_found("文件不可用"))?;
    tokio::task::spawn_blocking(move || {
        let workspace = workspace_root(&session);
        let native = native_root(&home, &session);
        resolve_link(workspace.as_deref(), native.as_deref(), &requested).ok_or_else(|| {
            // Failed absolute links get the same guidance whether the external file exists or not.
            let within_scope = [
                session.worktree_path.as_deref().map(Path::new),
                workspace.as_deref(),
                native.as_deref(),
            ]
            .into_iter()
            .flatten()
            .any(|root| requested.starts_with(root));
            not_found(if requested.is_absolute() && !within_scope {
                OUTSIDE_WORKSPACE_MESSAGE
            } else {
                "文件不可用"
            })
        })
    })
    .await
    .map_err(internal)?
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

fn native_root(home: &Path, session: &Session) -> Option<PathBuf> {
    if session.runtime != RuntimeKind::Antigravity {
        return None;
    }
    agenta_runtime::antigravity_artifact_root(
        home,
        &session.id,
        &session.agent_id,
        session.native_session_id.as_deref()?,
    )
}

fn artifact_file(
    home: &Path,
    session: &Session,
    source: ArtifactSource,
    path: &str,
) -> Option<PathBuf> {
    match source {
        ArtifactSource::Workspace => workspace_file(&workspace_root(session)?, path),
        ArtifactSource::Antigravity => {
            let root = native_root(home, session)?;
            native_metadata(&root, path)?;
            let file = root.join(path);
            (file.canonicalize().ok()? == file).then_some(file)
        }
    }
}

fn link_path(requested: &str) -> Option<PathBuf> {
    if requested.starts_with("file://") {
        url::Url::parse(requested).ok()?.to_file_path().ok()
    } else {
        Some(PathBuf::from(requested))
    }
}

fn resolve_link(
    workspace: Option<&Path>,
    native: Option<&Path>,
    requested: &Path,
) -> Option<ConversationArtifact> {
    if workspace.is_none() && native.is_none() {
        return None;
    }
    let (requested, file, line, column) = match canonical_link(workspace, native, requested) {
        Ok((requested, file)) => (requested, file, None, None),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            let (path, line, column) = link_locator(requested.to_str()?)?;
            let (requested, file) = canonical_link(workspace, native, Path::new(path)).ok()?;
            (requested, file, Some(line), column)
        }
        Err(_) => return None,
    };
    let mut artifact =
        if let Some(relative) = workspace.and_then(|root| workspace_relative(root, &file)) {
            let metadata = file.metadata().ok()?;
            if !metadata.is_file() {
                return None;
            }
            ConversationArtifact {
                source: ArtifactSource::Workspace,
                format: preview_format(&file),
                path: relative.to_str()?.to_owned(),
                title: file.file_name()?.to_str()?.to_owned(),
                updated_at: metadata.modified().ok()?.into(),
                line: None,
                column: None,
            }
        } else {
            let root = native?;
            let name = file.strip_prefix(root).ok()?.to_str()?;
            if !requested.symlink_metadata().ok()?.is_file() {
                return None;
            }
            native_artifact(root, name)?
        };
    artifact.line = line;
    artifact.column = column;
    Some(artifact)
}

fn canonical_link(
    workspace: Option<&Path>,
    native: Option<&Path>,
    requested: &Path,
) -> io::Result<(PathBuf, PathBuf)> {
    if requested.is_absolute() {
        return Ok((requested.to_owned(), requested.canonicalize()?));
    }
    let native = native.filter(|_| requested.file_name() == Some(requested.as_os_str()));
    for root in [workspace, native].into_iter().flatten() {
        let candidate = root.join(requested);
        match candidate.canonicalize() {
            Ok(file) => return Ok((candidate, file)),
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error),
        }
    }
    Err(io::ErrorKind::NotFound.into())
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

fn indexed_format(path: &Path) -> Option<ArtifactFormat> {
    match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "md" | "markdown" => Some(ArtifactFormat::Markdown),
        "txt" | "csv" | "tsv" => Some(ArtifactFormat::Text),
        "pdf" | "html" | "htm" | "docx" | "xlsx" | "pptx" | "png" | "jpg" | "jpeg" | "webp" => {
            Some(ArtifactFormat::File)
        }
        _ => None,
    }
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
    if path.file_name()?.to_str()? != name || indexed_format(path)? != ArtifactFormat::Markdown {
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
    let updated_at = metadata
        .updated_at
        .or_else(|| Some(root.join(name).metadata().ok()?.modified().ok()?.into()))?;
    let title = Path::new(name).file_stem()?.to_str()?.replace('_', " ");
    Some(ConversationArtifact {
        source: ArtifactSource::Antigravity,
        format: ArtifactFormat::Markdown,
        path: name.to_owned(),
        title,
        updated_at,
        line: None,
        column: None,
    })
}

fn preview_format(file: &Path) -> ArtifactFormat {
    if image_mime_type(file).is_some() {
        return ArtifactFormat::Image;
    }
    match indexed_format(file) {
        Some(ArtifactFormat::File)
            if file
                .extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(|ext| {
                    ext.eq_ignore_ascii_case("html") || ext.eq_ignore_ascii_case("htm")
                }) =>
        {
            ArtifactFormat::Text
        }
        Some(format) => format,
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
        _ => None,
    }
}

fn read_image_preview(file: &Path) -> Option<ConversationArtifactPreview> {
    let mime_type = image_mime_type(file)?;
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
    if !path.symlink_metadata().ok()?.is_file() || path.canonicalize().ok()? != path {
        return None;
    }
    let file = File::open(path).ok()?;
    let opened = file.metadata().ok()?;
    if !opened.is_file() || path.canonicalize().ok()? != path {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt as _;
        // Check the opened handle against the validated path before reading.
        let current = path.symlink_metadata().ok()?;
        if (opened.dev(), opened.ino()) != (current.dev(), current.ino()) {
            return None;
        }
    }
    Some(file)
}

fn read_preview(file: &Path) -> Option<ConversationArtifactPreview> {
    let mut bytes = read_bytes(file, MAX_PREVIEW_BYTES + 1)?;
    let truncated = bytes.len() as u64 > MAX_PREVIEW_BYTES;
    bytes.truncate(MAX_PREVIEW_BYTES as usize);
    let content = String::from_utf8_lossy(&bytes).into_owned();
    Some(ConversationArtifactPreview { content, truncated })
}

#[cfg(test)]
mod tests;
