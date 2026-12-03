use crate::{
    rpc::{internal, not_found},
    state::AppState,
};
use agenta_protocol::{
    ArtifactFormat, ArtifactSource, ConversationArtifact, ConversationArtifactPreview,
    ListSessionArtifactsParams, ReadSessionArtifactParams, RpcError, RuntimeKind, Session,
    WorkspaceArtifactReference,
};
use chrono::{DateTime, Utc};
use serde::Deserialize;
use std::{
    collections::HashSet,
    fs::{self, File},
    io::Read,
    path::{Path, PathBuf},
};

const MAX_PREVIEW_BYTES: u64 = 512 * 1024;
const MAX_METADATA_BYTES: u64 = 64 * 1024;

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

pub(crate) async fn preview(
    state: &AppState,
    params: ReadSessionArtifactParams,
) -> Result<ConversationArtifactPreview, RpcError> {
    let session = load_session(state, &params.session_id).await?;
    let home = state.home.clone();
    let preview = tokio::task::spawn_blocking(move || match params.source {
        ArtifactSource::Workspace => {
            let root = workspace_root(&session)?;
            let (file, format) = workspace_file(&root, &params.path)?;
            if format == ArtifactFormat::File {
                return None;
            }
            read_preview(&file)
        }
        ArtifactSource::Antigravity => {
            let root = native_root(&home, &session)?;
            native_metadata(&root, &params.path)?;
            read_preview(&root.join(&params.path))
        }
    })
    .await
    .map_err(internal)?;
    preview.ok_or_else(|| not_found("无法预览产物"))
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

fn artifact_format(path: &Path) -> Option<ArtifactFormat> {
    match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "md" | "markdown" => Some(ArtifactFormat::Markdown),
        "txt" | "csv" | "tsv" => Some(ArtifactFormat::Text),
        "pdf" | "html" | "htm" | "docx" | "xlsx" | "pptx" | "png" | "jpg" | "jpeg" | "webp" => {
            Some(ArtifactFormat::File)
        }
        _ => None,
    }
}

fn workspace_file(root: &Path, requested: &str) -> Option<(PathBuf, ArtifactFormat)> {
    let requested = Path::new(requested);
    artifact_format(requested)?;
    let file = root.join(requested).canonicalize().ok()?;
    let relative = file.strip_prefix(root).ok()?;
    if relative.components().any(|part| part.as_os_str() == ".git") || !file.is_file() {
        return None;
    }
    let format = artifact_format(&file)?;
    Some((file, format))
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
            let (file, format) = workspace_file(root, &reference.path)?;
            let path = file.strip_prefix(root).ok()?.to_str()?.to_owned();
            if !seen.insert(path.clone()) {
                return None;
            }
            Some(ConversationArtifact {
                source: ArtifactSource::Workspace,
                format,
                path,
                title: file.file_name()?.to_str()?.to_owned(),
                updated_at: reference.updated_at,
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
    if path.file_name()?.to_str()? != name || artifact_format(path)? != ArtifactFormat::Markdown {
        return None;
    }
    let file = root.join(path);
    let sidecar = root.join(format!("{name}.metadata.json"));
    if !fs::symlink_metadata(file).ok()?.is_file()
        || !fs::symlink_metadata(&sidecar).ok()?.is_file()
    {
        return None;
    }
    let contents = File::open(sidecar).ok()?.take(MAX_METADATA_BYTES);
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
            let metadata = native_metadata(root, &name)?;
            let updated_at = metadata
                .updated_at
                .or_else(|| Some(entry.metadata().ok()?.modified().ok()?.into()))?;
            let title = Path::new(&name).file_stem()?.to_str()?.replace('_', " ");
            Some(ConversationArtifact {
                source: ArtifactSource::Antigravity,
                format: ArtifactFormat::Markdown,
                path: name,
                title,
                updated_at,
            })
        })
        .collect()
}

fn read_preview(file: &Path) -> Option<ConversationArtifactPreview> {
    let mut bytes = Vec::new();
    File::open(file)
        .ok()?
        .take(MAX_PREVIEW_BYTES + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    let truncated = bytes.len() as u64 > MAX_PREVIEW_BYTES;
    bytes.truncate(MAX_PREVIEW_BYTES as usize);
    let content = String::from_utf8_lossy(&bytes).into_owned();
    Some(ConversationArtifactPreview { content, truncated })
}

#[cfg(test)]
mod tests;
