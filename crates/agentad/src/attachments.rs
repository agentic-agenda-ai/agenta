use agenta_protocol::{SessionEvent, SessionEventKind, UploadAttachment};
use agenta_runtime::manager::RuntimeAttachment;
use anyhow::{ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use std::{
    fmt,
    path::{Path, PathBuf},
};
use tokio::{fs, io::{AsyncReadExt, AsyncWriteExt}};
use uuid::Uuid;

#[derive(Debug)]
pub struct InvalidAttachment(pub String);

impl fmt::Display for InvalidAttachment {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for InvalidAttachment {}

const MAX_FILES: usize = 12;
const MAX_FILE_BYTES: usize = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES: usize = 20 * 1024 * 1024;
pub const MAX_REQUEST_BYTES: usize = 28 * 1024 * 1024;

pub struct DecodedAttachment {
    name: String,
    mime_type: String,
    data: Vec<u8>,
}

fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 240
        && !matches!(name, "." | "..")
        && !name.contains(['/', '\\'])
        && !name.chars().any(char::is_control)
}

pub fn decode(uploads: Vec<UploadAttachment>) -> Result<Vec<DecodedAttachment>> {
    ensure!(uploads.len() <= MAX_FILES, "一次最多添加 12 个附件");
    let mut total = 0;
    uploads
        .into_iter()
        .map(|upload| {
            let name = upload.name.trim();
            ensure!(valid_name(name), "附件文件名无效");
            ensure!(
                upload.data.len() <= MAX_FILE_BYTES.div_ceil(3) * 4,
                "单个附件最大 8 MB"
            );
            let data = STANDARD.decode(upload.data).context("附件上传内容无效")?;
            ensure!(data.len() <= MAX_FILE_BYTES, "单个附件最大 8 MB");
            total += data.len();
            ensure!(total <= MAX_TOTAL_BYTES, "附件总大小最大 20 MB");

            let mime_type = upload.mime_type.to_ascii_lowercase();
            let mime_type = if mime_type.len() <= 100
                && mime_type.split_once('/').is_some_and(|(kind, subtype)| {
                    [kind, subtype].into_iter().all(|part| {
                        !part.is_empty()
                            && part
                                .bytes()
                                .all(|b| b.is_ascii_alphanumeric() || b"+-._".contains(&b))
                    })
                }) {
                mime_type
            } else {
                "application/octet-stream".into()
            };
            let mime_type = match mime_type.as_str() {
                "image/png" if !data.starts_with(b"\x89PNG\r\n\x1a\n") => {
                    "application/octet-stream".into()
                }
                "image/jpeg" if !data.starts_with(b"\xff\xd8\xff") => {
                    "application/octet-stream".into()
                }
                "image/gif" if !data.starts_with(b"GIF87a") && !data.starts_with(b"GIF89a") => {
                    "application/octet-stream".into()
                }
                "image/webp" if !data.starts_with(b"RIFF") || data.get(8..12) != Some(b"WEBP") => {
                    "application/octet-stream".into()
                }
                _ => mime_type,
            };
            Ok(DecodedAttachment {
                name: name.into(),
                mime_type,
                data,
            })
        })
        .collect()
}

async fn private_directory(path: &Path) -> Result<()> {
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    builder.mode(0o700);
    match builder.create(path).await {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            ensure!(fs::symlink_metadata(path).await?.is_dir(), "附件目录不可用");
            Ok(())
        }
        Err(error) => Err(error.into()),
    }
}

pub async fn stage(
    home: &Path,
    session_id: &str,
    uploads: Vec<DecodedAttachment>,
) -> Result<Vec<RuntimeAttachment>> {
    if uploads.is_empty() {
        return Ok(Vec::new());
    }
    ensure!(Uuid::parse_str(session_id).is_ok(), "会话 ID 无效");
    let root = home.join("attachments");
    let session = root.join(session_id);
    let turn = session.join(Uuid::new_v4().to_string());
    for directory in [&root, &session, &turn] {
        private_directory(directory).await?;
    }

    let result = async {
        let mut staged = Vec::with_capacity(uploads.len());
        for (index, upload) in uploads.into_iter().enumerate() {
            let path = turn.join(format!("{}-{}", index + 1, upload.name));
            let mut options = fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            options.mode(0o600);
            options.open(&path).await?.write_all(&upload.data).await?;
            staged.push(RuntimeAttachment {
                path,
                name: upload.name,
                mime_type: upload.mime_type,
            });
        }
        Ok(staged)
    }
    .await;
    if result.is_err() {
        let _ = fs::remove_dir_all(turn).await;
    }
    result
}

pub async fn remove_turn(staged: &[RuntimeAttachment]) {
    if let Some(path) = staged.first().and_then(|file| file.path.parent()) {
        let _ = fs::remove_dir_all(path).await;
    }
}

async fn read_validated_file_bytes(home: &Path, session_id: &str, file_path: &Path) -> Result<Vec<u8>> {
    ensure!(Uuid::parse_str(session_id).is_ok(), "会话 ID 无效");
    let root = home.join("attachments").join(session_id);
    let canonical_home = fs::canonicalize(home).await?;
    let allowed = canonical_home.join("attachments").join(session_id);
    ensure!(fs::canonicalize(&root).await? == allowed, "附件目录不可用");
    ensure!(fs::symlink_metadata(file_path).await?.is_file(), "附件不可用");
    let canonical_file = fs::canonicalize(file_path).await?;
    ensure!(canonical_file.starts_with(&allowed), "附件不可用");
    let mut bytes = Vec::new();
    fs::File::open(&canonical_file)
        .await?
        .take(MAX_FILE_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .await?;
    ensure!(bytes.len() <= MAX_FILE_BYTES, "附件超过大小限制");
    Ok(bytes)
}

pub async fn read_staged_file(
    home: &Path,
    session_id: &str,
    file: &RuntimeAttachment,
) -> Result<UploadAttachment> {
    ensure!(valid_name(&file.name), "附件文件名无效");
    let bytes = read_validated_file_bytes(home, session_id, &file.path).await?;
    Ok(UploadAttachment {
        name: file.name.clone(),
        mime_type: file.mime_type.clone(),
        data: STANDARD.encode(bytes),
    })
}

pub async fn restage(
    home: &Path,
    session_id: &str,
    kept: &[RuntimeAttachment],
    added: Vec<DecodedAttachment>,
) -> Result<Vec<RuntimeAttachment>> {
    if kept.len() + added.len() > MAX_FILES {
        return Err(InvalidAttachment("一次最多添加 12 个附件".into()).into());
    }
    if kept.is_empty() && added.is_empty() {
        return Ok(Vec::new());
    }
    let mut total: usize = added.iter().map(|item| item.data.len()).sum();
    if total > MAX_TOTAL_BYTES {
        return Err(InvalidAttachment("附件总大小最大 20 MB".into()).into());
    }
    let mut combined = Vec::with_capacity(kept.len() + added.len());
    for file in kept {
        if !valid_name(&file.name) {
            return Err(InvalidAttachment("附件文件名无效".into()).into());
        }
        let data = read_validated_file_bytes(home, session_id, &file.path).await?;
        total += data.len();
        if total > MAX_TOTAL_BYTES {
            return Err(InvalidAttachment("附件总大小最大 20 MB".into()).into());
        }
        combined.push(DecodedAttachment {
            name: file.name.clone(),
            mime_type: file.mime_type.clone(),
            data,
        });
    }
    combined.extend(added);
    stage(home, session_id, combined).await
}

// Only read attachments referenced by a persisted user message. Legacy records
// didn't include the upload directory ID, so recover them only when unique.
pub async fn read_message_file(home: &Path, event: &SessionEvent, index: usize) -> Result<UploadAttachment> {
    ensure!(event.kind == SessionEventKind::UserMessage, "这条消息没有附件");
    let data = event.data.as_ref().context("这条消息没有附件")?;
    let owner = data.get("attachmentOwner").and_then(serde_json::Value::as_str).unwrap_or(&event.session_id);
    ensure!(Uuid::parse_str(owner).is_ok(), "附件不存在");
    let files = data.get("attachments").and_then(serde_json::Value::as_array).context("这条消息没有附件")?;
    let file = files.get(index).context("附件不存在")?;
    let name = file.get("name").and_then(serde_json::Value::as_str).filter(|name| valid_name(name)).context("附件文件名无效")?;
    let mime = file.get("mimeType").and_then(serde_json::Value::as_str).unwrap_or("application/octet-stream");
    let root = home.join("attachments").join(owner);
    let filename = format!("{}-{name}", index + 1);
    let directory = if let Some(key) = file.get("storageKey").and_then(serde_json::Value::as_str) {
        ensure!(Uuid::parse_str(key).is_ok(), "附件不存在");
        root.join(key)
    } else {
        legacy_message_dir(&root, files, event.created_at.into()).await?
    };
    let path = directory.join(filename);
    let canonical_home = fs::canonicalize(home).await?;
    let allowed = canonical_home.join("attachments").join(owner);
    ensure!(fs::canonicalize(&root).await? == allowed, "附件目录不可用");
    ensure!(fs::symlink_metadata(&directory).await?.is_dir(), "附件目录不可用");
    ensure!(fs::symlink_metadata(&path).await?.is_file(), "附件不可用");
    let mut bytes = Vec::new();
    fs::File::open(&path).await?.take(MAX_FILE_BYTES as u64 + 1).read_to_end(&mut bytes).await?;
    ensure!(bytes.len() <= MAX_FILE_BYTES, "附件超过大小限制");
    Ok(UploadAttachment { name: name.to_owned(), mime_type: mime.to_owned(), data: STANDARD.encode(bytes) })
}

async fn legacy_message_dir(root: &Path, files: &[serde_json::Value], sent_at: std::time::SystemTime) -> Result<PathBuf> {
    let mut expected = Vec::with_capacity(files.len());
    for (index, file) in files.iter().enumerate() {
        let name = file.get("name").and_then(serde_json::Value::as_str).filter(|name| valid_name(name)).context("附件文件名无效")?;
        expected.push(format!("{}-{name}", index + 1));
    }
    let mut dirs = fs::read_dir(root).await?;
    let mut matched = None;
    while let Some(entry) = dirs.next_entry().await? {
        if !entry.file_type().await?.is_dir()
            || Uuid::parse_str(&entry.file_name().to_string_lossy()).is_err() {
            continue;
        }
        let modified = entry.metadata().await?.modified()?;
        if !sent_at.duration_since(modified).is_ok_and(|age| age.as_secs() <= 180) {
            continue;
        }
        let mut contents = fs::read_dir(entry.path()).await?;
        let mut names = Vec::new();
        while let Some(item) = contents.next_entry().await? {
            if !item.file_type().await?.is_file() {
                break;
            }
            names.push(item.file_name().to_string_lossy().into_owned());
        }
        if names.len() == expected.len() && expected.iter().all(|name| names.contains(name)) {
            ensure!(matched.is_none(), "无法确定旧消息对应的附件版本");
            matched = Some(entry.path());
        }
    }
    matched.context("找不到这条旧消息的附件")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file(name: &str, mime: &str, bytes: &[u8]) -> UploadAttachment {
        UploadAttachment {
            name: name.into(),
            mime_type: mime.into(),
            data: STANDARD.encode(bytes),
        }
    }

    #[tokio::test]
    async fn stages_attachments_only_under_the_session() {
        let home = std::env::temp_dir().join(format!("agenta-attachments-{}", Uuid::new_v4()));
        fs::create_dir(&home).await.unwrap();
        let id = Uuid::new_v4().to_string();
        let uploads = decode(vec![file("报告.md", "text/markdown", b"contents")]).unwrap();
        let staged = stage(&home, &id, uploads).await.unwrap();
        assert!(staged[0]
            .path
            .starts_with(home.join("attachments").join(id)));
        assert_eq!(staged[0].name, "报告.md");
        assert_eq!(fs::read(&staged[0].path).await.unwrap(), b"contents");
        remove_turn(&staged).await;
        assert!(!staged[0].path.exists());
        fs::remove_dir_all(home).await.unwrap();
    }

    #[test]
    fn validates_names_sizes_and_image_signatures() {
        assert!(decode(vec![file("../unsafe.md", "text/plain", b"hi")]).is_err());
        assert!(decode(vec![file(
            "too-big",
            "text/plain",
            &vec![0; MAX_FILE_BYTES + 1]
        )])
        .is_err());
        assert!(decode(vec![file("a", "text/plain", b"a"); MAX_FILES + 1]).is_err());
        let disguised = decode(vec![file("test.png", "image/png", b"plain text")]).unwrap();
        assert_eq!(disguised[0].mime_type, "application/octet-stream");
    }

    #[tokio::test]
    async fn reads_and_restages_kept_and_added_attachments_safely() {
        let home = std::env::temp_dir().join(format!("agenta-restage-{}", Uuid::new_v4()));
        fs::create_dir(&home).await.unwrap();
        let session_id = Uuid::new_v4().to_string();
        let initial = decode(vec![
            file("a.png", "image/png", b"\x89PNG\r\n\x1a\na"),
            file("b.txt", "text/plain", b"b"),
        ])
        .unwrap();
        let staged = stage(&home, &session_id, initial).await.unwrap();
        let loaded = read_staged_file(&home, &session_id, &staged[0]).await.unwrap();
        assert_eq!(loaded.name, "a.png");
        assert_eq!(loaded.mime_type, "image/png");

        let added = decode(vec![file("c.txt", "text/plain", b"c")]).unwrap();
        let restaged = restage(&home, &session_id, &[staged[0].clone()], added)
            .await
            .unwrap();
        assert_eq!(restaged.len(), 2);
        assert_ne!(restaged[0].path.parent(), staged[0].path.parent());
        assert_eq!(restaged[0].name, "a.png");
        assert_eq!(restaged[1].name, "c.txt");
        assert!(restaged[0].path.file_name().unwrap().to_string_lossy().starts_with("1-"));
        assert!(restaged[1].path.file_name().unwrap().to_string_lossy().starts_with("2-"));
        remove_turn(&staged).await;
        assert!(!staged[0].path.exists());
        assert!(restaged[0].path.exists());

        let too_many = decode(vec![file("x.txt", "text/plain", b"x"); MAX_FILES]).unwrap();
        let err = restage(&home, &session_id, &[restaged[0].clone()], too_many)
            .await
            .unwrap_err();
        assert!(err.downcast_ref::<InvalidAttachment>().is_some());

        let outside = RuntimeAttachment {
            path: home.join("outside.txt"),
            name: "outside.txt".into(),
            mime_type: "text/plain".into(),
        };
        fs::write(&outside.path, b"nope").await.unwrap();
        assert!(read_staged_file(&home, &session_id, &outside).await.is_err());

        fs::remove_dir_all(home).await.unwrap();
    }
}
