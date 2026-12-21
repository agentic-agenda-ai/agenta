//! Read-only files explicitly opened through authenticated RPC. No asset URLs,
//! artifact registration, or directory enumeration are available here.
use crate::{
    conversation_artifacts::{
        preview_format, raster_preview_mime, read_image_preview, read_preview, MAX_IMAGE_BYTES,
    },
    rpc::{internal, not_found},
};
use agenta_protocol::{
    ArtifactFormat, ConversationArtifactPreview, ExternalFileView,
    FileResolutionOutcome as Outcome, ReadExternalFileParams, RpcError,
};
use std::path::{Path, PathBuf};

pub(crate) fn absolute_path(path: &str) -> Option<PathBuf> {
    let path = if let Some(relative) = path.strip_prefix("~/") {
        dirs::home_dir()?.join(relative.trim_start_matches('/'))
    } else {
        PathBuf::from(path)
    };
    path.is_absolute().then_some(path)
}

fn display_path(path: &Path) -> String {
    if let Some(home) = dirs::home_dir() {
        if let Ok(suffix) = path.strip_prefix(home.canonicalize().unwrap_or(home)) {
            return Path::new("~").join(suffix).to_string_lossy().into_owned();
        }
    }
    path.to_string_lossy().into_owned()
}

fn format(path: &Path, size: u64) -> ArtifactFormat {
    match preview_format(path) {
        ArtifactFormat::Image if size > MAX_IMAGE_BYTES || raster_preview_mime(path).is_none() => {
            ArtifactFormat::File
        }
        format => format,
    }
}

pub(crate) fn describe(
    path: &Path,
    directory_only: bool,
    line: Option<u32>,
    column: Option<u32>,
) -> Option<Outcome> {
    let meta = path.symlink_metadata().ok()?;
    let display_path = display_path(path);
    let absolute = path.to_str()?.to_owned();
    if meta.is_dir() && line.is_none() {
        return Some(Outcome::ExternalDirectory {
            path: absolute,
            display_path,
        });
    }
    if !meta.is_file() || directory_only {
        return None;
    }
    Some(Outcome::ExternalFile {
        file: ExternalFileView {
            path: absolute,
            display_path,
            title: path.file_name()?.to_str()?.into(),
            format: format(path, meta.len()),
            updated_at: meta.modified().ok()?.into(),
            line,
            column,
        },
    })
}

fn read(path: &str) -> Option<ConversationArtifactPreview> {
    let file = absolute_path(path)?.canonicalize().ok()?;
    let meta = file.symlink_metadata().ok()?;
    if !meta.is_file() {
        return None;
    }
    match format(&file, meta.len()) {
        ArtifactFormat::Image => read_image_preview(&file),
        ArtifactFormat::Text | ArtifactFormat::Markdown => read_preview(&file),
        ArtifactFormat::File => None,
    }
}

pub(crate) async fn preview(
    params: ReadExternalFileParams,
) -> Result<ConversationArtifactPreview, RpcError> {
    tokio::task::spawn_blocking(move || read(&params.path))
        .await
        .map_err(internal)?
        .ok_or_else(|| not_found("无法预览文件"))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn external_viewer_uses_os_home() {
        let home = dirs::home_dir().unwrap();
        let path = absolute_path("~/.agents/skill.py").unwrap();
        assert_eq!(path, home.join(".agents/skill.py"));
        assert_eq!(
            display_path(&home.canonicalize().unwrap().join(".agents/skill.py")),
            "~/.agents/skill.py"
        );
        assert_eq!(absolute_path("scripts/test.py"), None);
        assert_eq!(absolute_path("file:///etc/test"), None);
    }
}
