use agenta_protocol::UploadAttachment;
use agenta_runtime::manager::RuntimeAttachment;
use anyhow::{ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use std::path::Path;
use tokio::{fs, io::AsyncWriteExt};
use uuid::Uuid;

const MAX_FILES: usize = 4;
const MAX_FILE_BYTES: usize = 4 * 1024 * 1024;
const MAX_TOTAL_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_REQUEST_BYTES: usize = 12 * 1024 * 1024;

pub struct DecodedAttachment {
    name: String,
    mime_type: String,
    data: Vec<u8>,
}

pub fn decode(uploads: Vec<UploadAttachment>) -> Result<Vec<DecodedAttachment>> {
    ensure!(uploads.len() <= MAX_FILES, "一次最多添加 4 个附件");
    let mut total = 0;
    uploads
        .into_iter()
        .map(|upload| {
            let name = upload.name.trim();
            ensure!(
                !name.is_empty()
                    && name.len() <= 240
                    && !matches!(name, "." | "..")
                    && !name.contains(['/', '\\'])
                    && !name.chars().any(char::is_control),
                "附件文件名无效"
            );
            ensure!(
                upload.data.len() <= MAX_FILE_BYTES.div_ceil(3) * 4,
                "单个附件最大 4 MB"
            );
            let data = STANDARD.decode(upload.data).context("附件上传内容无效")?;
            ensure!(data.len() <= MAX_FILE_BYTES, "单个附件最大 4 MB");
            total += data.len();
            ensure!(total <= MAX_TOTAL_BYTES, "附件总大小最大 8 MB");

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
}
