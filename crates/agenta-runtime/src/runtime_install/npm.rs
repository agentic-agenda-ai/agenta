//! npm may exit 0 after discarding the optional package containing the CLI.
//! Install into a private prefix, then exchange only the verified package.
//! The global bin link and all unrelated npm packages stay in place.
use super::{valid_version, CODEX_PACKAGE};
use agenta_protocol::RuntimeKind;
use anyhow::{ensure, Context, Result};
use std::{
    collections::BTreeMap,
    fs,
    os::unix::fs::{symlink, DirBuilderExt, MetadataExt},
    path::{Path, PathBuf},
};

const ENTRY: &str = "bin/codex.js";
const PACKAGE: &str = "lib/node_modules/@openai/codex";

pub struct NpmUpdate {
    prefix: PathBuf,
    stage: PathBuf,
    previous: Option<(u64, u64)>,
    activated: Option<(u64, u64)>,
}

fn identity(dir: &Path) -> Result<(u64, u64)> {
    let meta = dir.symlink_metadata()?;
    ensure!(meta.is_dir(), "npm 包目录异常：{}", dir.display());
    Ok((meta.dev(), meta.ino()))
}

fn manifest(dir: &Path) -> Result<serde_json::Value> {
    let path = dir.join("package.json");
    ensure!(path.symlink_metadata()?.is_file(), "无效的 npm 包清单");
    let data: serde_json::Value = serde_json::from_slice(&fs::read(path)?)?;
    ensure!(data["name"] == CODEX_PACKAGE, "npm 包名不匹配");
    Ok(data)
}

impl NpmUpdate {
    pub fn supported(kind: RuntimeKind) -> bool {
        kind == RuntimeKind::Codex
    }

    pub fn prepare(
        prefix: &Path,
        current: Option<&str>,
        env: &BTreeMap<String, String>,
    ) -> Result<Self> {
        ensure!(prefix.is_absolute(), "npm 未返回有效的全局目录");
        let prefix = prefix.canonicalize()?;
        let bin = prefix.join("bin/codex");
        let dir = prefix.join(PACKAGE);
        let resolved = crate::detect::codex_binary(env);
        ensure!(
            resolved.as_deref() == current.map(Path::new),
            "Codex 路径已变化，请重新检测"
        );
        let previous = if let Some(path) = resolved {
            ensure!(
                path.canonicalize()? == dir.join(ENTRY) && bin.canonicalize()? == dir.join(ENTRY),
                "当前 Codex（{}）与 npm 安装位置（{}）不同，未修改。请检查 PATH",
                path.display(),
                bin.display()
            );
            manifest(&dir)?;
            Some(identity(&dir)?)
        } else {
            ensure!(
                bin.symlink_metadata().is_err() && dir.symlink_metadata().is_err(),
                "npm 安装位置已有文件，未覆盖：{}",
                bin.display()
            );
            ensure!(
                env.get("PATH")
                    .cloned()
                    .or_else(|| std::env::var("PATH").ok())
                    .is_some_and(|path| std::env::split_paths(&path).any(|p| p
                        .canonicalize()
                        .ok()
                        == Some(prefix.join("bin"))
                        || p == prefix.join("bin"))),
                "npm 安装目录不在 PATH 中：{}",
                prefix.join("bin").display()
            );
            fs::create_dir_all(dir.parent().unwrap())?;
            fs::create_dir_all(prefix.join("bin"))?;
            None
        };
        let parent = dir.parent().unwrap();
        ensure!(
            parent.canonicalize()? == parent,
            "npm 包目录包含重定向，未覆盖"
        );
        let stage = parent.join(format!(".agenta-{}", uuid::Uuid::new_v4()));
        fs::DirBuilder::new()
            .mode(0o700)
            .create(&stage)
            .with_context(|| format!("无法写入 npm 目录 {}", parent.display()))?;
        Ok(Self {
            prefix,
            stage,
            previous,
            activated: None,
        })
    }

    pub fn stage(&self) -> &Path {
        &self.stage
    }

    pub fn candidate(&self, version: &str) -> Result<PathBuf> {
        let dir = self.stage.join(PACKAGE);
        let entry = dir.join(ENTRY);
        ensure!(
            entry.canonicalize()? == entry
                && entry.is_file()
                && manifest(&dir)?["version"] == version,
            "npm 候选包与目标版本或路径不匹配"
        );
        Ok(entry)
    }

    // Only the six known aliases are allowed, never an arbitrary npm spec
    // copied from stderr or from a package manifest.
    pub fn repair(
        &self,
        version: &str,
        error: &anyhow::Error,
    ) -> Result<Option<(String, Vec<String>)>> {
        ensure!(valid_version(version), "无效的版本号");
        let dir = self.stage.join(PACKAGE);
        let Some(missing) = error.downcast_ref::<crate::detect::MissingPlatformPackage>() else {
            return Ok(None);
        };
        let data = manifest(&dir)?;
        for platform in [
            "darwin-arm64",
            "darwin-x64",
            "linux-arm64",
            "linux-x64",
            "win32-arm64",
            "win32-x64",
        ] {
            let name = format!("@openai/codex-{platform}");
            let alias = format!("npm:{CODEX_PACKAGE}@{version}-{platform}");
            if missing.0 == name && data["optionalDependencies"][&name] == alias {
                let dest = dir.join("node_modules").join(&name);
                ensure!(!dest.try_exists()?, "已安装的平台包不完整：{name}");
                return Ok(Some((
                    name.clone(),
                    vec![
                        "install".into(),
                        "--prefix".into(),
                        self.stage.join("repair").to_string_lossy().into_owned(),
                        "--no-audit".into(),
                        "--no-fund".into(),
                        "--ignore-scripts".into(),
                        "--no-save".into(),
                        format!("{name}@{alias}"),
                    ],
                )));
            }
        }
        Ok(None)
    }

    pub fn attach_dependency(&self, name: &str) -> Result<()> {
        ensure!(
            name.starts_with("@openai/codex-") && name.split('/').count() == 2,
            "无效的平台包名"
        );
        let src = self.stage.join("repair/node_modules").join(name);
        let dest = self.stage.join(PACKAGE).join("node_modules").join(name);
        fs::create_dir_all(dest.parent().unwrap())?;
        ensure!(
            src.canonicalize()? == src
                && src.starts_with(&self.stage)
                && dest.parent().unwrap().canonicalize()? == dest.parent().unwrap(),
            "平台依赖路径异常"
        );
        rename_package(&src, &dest, false)
    }

    pub fn activate(&mut self) -> Result<()> {
        let dest = self.prefix.join(PACKAGE);
        let bin = self.prefix.join("bin/codex");
        let candidate = self.stage.join(PACKAGE);
        let new = identity(&candidate)?;
        if let Some(old) = self.previous {
            ensure!(
                identity(&dest)? == old && bin.canonicalize()? == dest.join(ENTRY),
                "安装期间原 CLI 已变化，未覆盖"
            );
            rename_package(&candidate, &dest, true)?;
        } else {
            rename_package(&candidate, &dest, false)?;
            if let Err(err) = symlink("../lib/node_modules/@openai/codex/bin/codex.js", bin) {
                rename_package(&dest, &candidate, false)?;
                return Err(err.into());
            }
        }
        self.activated = Some(new);
        Ok(())
    }

    pub fn finish(&mut self, success: bool) -> Result<()> {
        if !success {
            let dest = self.prefix.join(PACKAGE);
            let candidate = self.stage.join(PACKAGE);
            ensure!(
                Some(identity(&dest)?) == self.activated,
                "安装期间 CLI 已被外部修改，未覆盖"
            );
            if self.previous.is_some() {
                rename_package(&candidate, &dest, true)?;
            } else {
                let bin = self.prefix.join("bin/codex");
                ensure!(bin.canonicalize()? == dest.join(ENTRY), "安装入口已变化");
                fs::remove_file(bin)?;
                rename_package(&dest, &candidate, false)?;
            }
        }
        self.activated = None;
        Ok(())
    }
}

impl Drop for NpmUpdate {
    fn drop(&mut self) {
        if self.activated.is_none() {
            let _ = fs::remove_dir_all(&self.stage);
        }
    }
}

// No interval where the executable is missing, including on daemon exit.
// Fail closed on filesystems without atomic exchange support.
fn rename_package(from: &Path, to: &Path, exchange: bool) -> Result<()> {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};
    let from = CString::new(from.as_os_str().as_bytes())?;
    let to = CString::new(to.as_os_str().as_bytes())?;
    // SAFETY: both C strings outlive the syscall and are NUL terminated.
    #[cfg(target_os = "macos")]
    let rc = unsafe {
        libc::renamex_np(
            from.as_ptr(),
            to.as_ptr(),
            if exchange {
                libc::RENAME_SWAP
            } else {
                libc::RENAME_EXCL
            },
        )
    };
    #[cfg(target_os = "linux")]
    let rc = unsafe {
        libc::renameat2(
            libc::AT_FDCWD,
            from.as_ptr(),
            libc::AT_FDCWD,
            to.as_ptr(),
            if exchange {
                libc::RENAME_EXCHANGE
            } else {
                libc::RENAME_NOREPLACE
            },
        )
    };
    if rc != 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    Ok(())
}
