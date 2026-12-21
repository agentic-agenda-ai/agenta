//! Google publishes an HTTPS manifest, not an npm package. Never execute the
//! remote shell installer or unpack an archive directly into the tools directory.
use super::Target;
use agenta_runtime::runtime_install;
use anyhow::{ensure, Context, Result};
use sha2::{Digest, Sha512};
use std::{os::unix::fs::PermissionsExt, path::Path, time::Duration};
use tokio::{fs, io::AsyncReadExt, time::timeout};

const BASE: &str =
    "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests";

#[derive(serde::Deserialize)]
pub(super) struct Release {
    pub version: String,
    url: String,
    sha512: String,
}

fn parse(bytes: &[u8]) -> Result<Release> {
    let release: Release = serde_json::from_slice(bytes)?;
    let url = url::Url::parse(&release.url)?;
    ensure!(
        runtime_install::valid_version(&release.version)
            && url.scheme() == "https"
            && url.host_str() == Some("storage.googleapis.com")
            && url.port().is_none()
            && url.username().is_empty()
            && url.password().is_none()
            && url
                .path()
                .starts_with("/antigravity-public/antigravity-cli/")
            && release.sha512.len() == 128
            && release.sha512.bytes().all(|b| b.is_ascii_hexdigit()),
        "Antigravity 发布清单无效"
    );
    Ok(release)
}

fn curl(target: &Target) -> tokio::process::Command {
    let mut cmd = target.command("/usr/bin/curl");
    cmd.args([
        "-q",
        "--fail",
        "--silent",
        "--show-error",
        "--proto",
        "=https",
        "--connect-timeout",
        "12",
    ]);
    cmd
}

pub(super) async fn latest(target: &Target) -> Result<Release> {
    let os = match std::env::consts::OS {
        "macos" => "darwin",
        "linux" => "linux",
        _ => anyhow::bail!("不支持当前操作系统"),
    };
    let arch = match std::env::consts::ARCH {
        "aarch64" => "arm64",
        "x86_64" => "amd64",
        _ => anyhow::bail!("不支持当前 CPU 架构"),
    };
    let out = timeout(
        Duration::from_secs(15),
        curl(target)
            .args(["--max-filesize", "65536"])
            .arg(format!("{BASE}/{os}_{arch}.json"))
            .output(),
    )
    .await
    .context("检查 Antigravity 版本超时")??;
    ensure!(
        out.status.success(),
        "无法获取 Antigravity 发布清单：{}",
        String::from_utf8_lossy(&out.stderr)
    );
    parse(&out.stdout)
}

async fn verify(file: &Path, expected: &str) -> Result<()> {
    let mut input = fs::File::open(file).await?;
    let mut sha = Sha512::new();
    let mut buffer = vec![0; 128 * 1024];
    loop {
        let n = input.read(&mut buffer).await?;
        if n == 0 {
            break;
        }
        sha.update(&buffer[..n]);
    }
    ensure!(
        format!("{:x}", sha.finalize()).eq_ignore_ascii_case(expected),
        "Antigravity SHA-512 校验失败"
    );
    Ok(())
}

pub(super) async fn download(target: &Target, release: &Release, stage: &Path) -> Result<()> {
    let payload = stage.join("download");
    let binary = stage.join("antigravity");
    let out = curl(target)
        .args(["--max-filesize", "536870912", "-o"])
        .arg(&payload)
        .arg(&release.url)
        .output()
        .await?;
    ensure!(
        out.status.success(),
        "下载 Antigravity 失败：{}",
        String::from_utf8_lossy(&out.stderr)
    );
    verify(&payload, &release.sha512).await?;
    if url::Url::parse(&release.url)?.path().ends_with(".tar.gz") {
        let file = std::fs::File::create_new(&binary)?;
        let out = target
            .command("/usr/bin/tar")
            .arg("-xzOf")
            .arg(&payload)
            .arg("antigravity")
            .stdout(file)
            .stderr(std::process::Stdio::piped())
            .spawn()?
            .wait_with_output()
            .await?;
        ensure!(
            out.status.success() && binary.metadata()?.len() > 0,
            "无法提取 Antigravity CLI"
        );
        fs::remove_file(payload).await?;
    } else {
        fs::rename(payload, &binary).await?;
    }
    fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o555)).await?;
    #[cfg(target_os = "macos")]
    {
        let out = target
            .command("/usr/bin/codesign")
            .args([
                "--verify",
                "--strict",
                "-R=anchor apple generic and certificate leaf[subject.OU] = \"EQHXZ8M8AV\"",
            ])
            .arg(&binary)
            .output()
            .await?;
        ensure!(out.status.success(), "Antigravity 的 Google 签名无效");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn pinned_host_and_verified_download() {
        let sha = format!("{:x}", Sha512::digest(b"cli"));
        let manifest = serde_json::json!({"version":"1.6.1","url":"https://storage.googleapis.com/antigravity-public/antigravity-cli/file","sha512":sha}).to_string();
        assert!(parse(manifest.as_bytes()).is_ok());
        for bad in [
            manifest.replace("https:", "http:"),
            manifest.replace("googleapis.com", "googleapis.com.invalid"),
            manifest.replace("1.6.1", "../bad"),
            manifest.replace(&sha, "123"),
        ] {
            assert!(parse(bad.as_bytes()).is_err());
        }
        let file = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::write(&file, b"cli").await.unwrap();
        verify(&file, &sha).await.unwrap();
        fs::write(&file, b"bad").await.unwrap();
        assert!(verify(&file, &sha).await.is_err());
        fs::remove_file(file).await.unwrap();
    }
}
