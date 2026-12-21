//! Installation source detection and atomic managed-runtime installation.
//!
//! Source classification must resolve symlinks first: Homebrew's `bin` shims
//! often point into `node_modules`, so matching the raw path prefix would
//! misclassify npm-global installs as Homebrew.
//!
//! Each provider has its own immutable versions and an atomic active.json.
//! External binaries are discovery fallbacks, never installation targets.

mod npm;
mod preflight;
pub use npm::platform_repair;
pub use preflight::{staged_version, PREFLIGHT_TIMEOUT};

use agenta_protocol::{
    RuntimeInstallSource, RuntimeKind, RuntimeSettings, RuntimeUpdateCapability,
};
use anyhow::{Context, Result};
use std::cmp::Ordering;
use std::collections::BTreeMap;
use std::path::{Component, Path, PathBuf};

const CLAUDE_PACKAGE: &str = "@agentclientprotocol/claude-agent-acp";
const CODEX_PACKAGE: &str = "@openai/codex";
const DSH_PACKAGE: &str = "@deepseek-ai/dsh";
const VERSIONS_DIR: &str = "versions";
const ACTIVE_FILE: &str = "active.json";
const STAGING_PREFIX: &str = "staging-";

const CODEX_SEQUENCE: &[&str] = &["node_modules", "@openai", "codex"];
const CLAUDE_SEQUENCE: &[&str] = &["node_modules", "@agentclientprotocol", "claude-agent-acp"];
const DSH_SEQUENCE: &[&str] = &["node_modules", "@deepseek-ai", "dsh"];
const DSH_EXTRA_ENTRIES: &[&str] = &["node_modules/.bin/node", "node_modules/.bin/dsh"];
const ANTIGRAVITY_OVERRIDE_ENVS: &[&str] = &["AGENTA_ANTIGRAVITY_ACP_CMD"];

/// Protocol handshake performed before a staged candidate becomes active.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PreflightProtocol {
    Codex,
    Acp,
}

/// Launch configuration for the read-only activation preflight. Paths created
/// by the setup function live under the temporary probe root.
pub struct PreflightConfig {
    pub protocol: PreflightProtocol,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
}

pub type PreflightSetup = fn(&Path) -> Result<PreflightConfig>;

/// Single source of truth for every runtime that supports managed installs.
/// Layout, npm packaging, validation and staged preflight all derive from this
/// table; adding a managed runtime only needs one new entry.
pub struct RuntimeInstallSpec {
    pub kind: RuntimeKind,
    pub root_rel: &'static str,
    pub entry_rel: &'static str,
    pub npm_package: Option<&'static str>,
    pub package_sequence: Option<&'static [&'static str]>,
    pub supports_native_download: bool,
    pub requires_platform_package_check: bool,
    pub synthesize_wrapper_launcher: Option<fn(&Path) -> Result<()>>,
    pub extra_entry_checks: &'static [&'static str],
    pub extra_override_envs: &'static [&'static str],
    pub npm_private_node: bool,
    pub preflight: Option<PreflightSetup>,
}

pub const INSTALL_SPECS: &[RuntimeInstallSpec] = &[
    RuntimeInstallSpec {
        kind: RuntimeKind::Codex,
        root_rel: "tools/codex",
        entry_rel: "node_modules/.bin/codex",
        npm_package: Some(CODEX_PACKAGE),
        package_sequence: Some(CODEX_SEQUENCE),
        supports_native_download: false,
        requires_platform_package_check: true,
        synthesize_wrapper_launcher: None,
        extra_entry_checks: &[],
        extra_override_envs: &[],
        npm_private_node: false,
        preflight: Some(preflight::codex_setup),
    },
    RuntimeInstallSpec {
        kind: RuntimeKind::Claude,
        root_rel: "tools/claude-acp",
        entry_rel: "node_modules/.bin/claude-agent-acp",
        npm_package: Some(CLAUDE_PACKAGE),
        package_sequence: Some(CLAUDE_SEQUENCE),
        supports_native_download: false,
        requires_platform_package_check: false,
        synthesize_wrapper_launcher: None,
        extra_entry_checks: &[],
        extra_override_envs: &[],
        npm_private_node: false,
        preflight: Some(preflight::claude_setup),
    },
    RuntimeInstallSpec {
        kind: RuntimeKind::Dsh,
        root_rel: "tools/dsh",
        entry_rel: "dsh",
        npm_package: Some(DSH_PACKAGE),
        package_sequence: Some(DSH_SEQUENCE),
        supports_native_download: false,
        requires_platform_package_check: false,
        synthesize_wrapper_launcher: Some(write_dsh_launcher),
        extra_entry_checks: DSH_EXTRA_ENTRIES,
        extra_override_envs: &[],
        npm_private_node: true,
        preflight: Some(preflight::dsh_setup),
    },
    RuntimeInstallSpec {
        kind: RuntimeKind::Antigravity,
        root_rel: "tools/antigravity",
        entry_rel: "antigravity",
        npm_package: None,
        package_sequence: None,
        supports_native_download: true,
        requires_platform_package_check: false,
        synthesize_wrapper_launcher: None,
        extra_entry_checks: &[],
        extra_override_envs: ANTIGRAVITY_OVERRIDE_ENVS,
        npm_private_node: false,
        preflight: Some(preflight::antigravity_setup),
    },
];

pub fn install_spec(kind: RuntimeKind) -> Option<&'static RuntimeInstallSpec> {
    INSTALL_SPECS.iter().find(|spec| spec.kind == kind)
}

/// The source describes the *current* executable. The capability describes
/// where the next install goes. Only an explicit manage action can change source.
pub fn classify(
    home: &Path,
    kind: RuntimeKind,
    path: Option<&str>,
    cfg: &RuntimeSettings,
) -> (RuntimeInstallSource, RuntimeUpdateCapability) {
    classify_with_user_home(home, dirs::home_dir().as_deref(), kind, path, cfg)
}

fn classify_with_user_home(
    home: &Path,
    user_home: Option<&Path>,
    kind: RuntimeKind,
    path: Option<&str>,
    cfg: &RuntimeSettings,
) -> (RuntimeInstallSource, RuntimeUpdateCapability) {
    let raw = path.map(str::trim).filter(|value| !value.is_empty());
    if cfg
        .binary_path
        .as_deref()
        .is_some_and(|s| !s.trim().is_empty())
        || explicit_override(kind)
    {
        return (
            RuntimeInstallSource::Custom,
            RuntimeUpdateCapability::Manual,
        );
    }
    let Some(spec) = install_spec(kind) else {
        return (RuntimeInstallSource::Path, RuntimeUpdateCapability::Manual);
    };
    let managed = (
        RuntimeInstallSource::Managed,
        RuntimeUpdateCapability::AutoManaged,
    );
    let Some(raw) = raw else { return managed };
    let resolved = canonical_or_original(Path::new(raw));
    if resolved.starts_with(canonical_dir_or_join(home, spec.root_rel)) {
        return managed;
    }

    // T3 Code managed tools directory.
    if let Some(user_home) = user_home {
        let t3_tools = canonical_dir_or_join(user_home, ".t3/tools");
        if resolved.starts_with(&t3_tools) {
            return (
                RuntimeInstallSource::T3Managed,
                RuntimeUpdateCapability::AutoManaged,
            );
        }
    }

    // macOS application bundles.
    if is_app_bundle(&resolved) {
        return (
            RuntimeInstallSource::AppBundle,
            RuntimeUpdateCapability::AutoManaged,
        );
    }

    // Package-manager sources are only classified for whitelisted kinds,
    //      and npm packages require exact path segments. npm must precede
    //      Homebrew because `/opt/homebrew/bin/<tool>` usually symlinks into
    //      `node_modules`.
    if let Some(sequence) = spec.package_sequence {
        if has_component_sequence(&resolved, sequence) {
            return (
                RuntimeInstallSource::NpmGlobal,
                RuntimeUpdateCapability::AutoManaged,
            );
        }
        if has_component_sequence(&resolved, &["Cellar"])
            || has_component_sequence(&resolved, &["Caskroom"])
        {
            return (
                RuntimeInstallSource::Homebrew,
                RuntimeUpdateCapability::AutoManaged,
            );
        }
    }

    // Everything else is an unmanaged PATH binary.
    (RuntimeInstallSource::Path, RuntimeUpdateCapability::Manual)
}

fn has_component_sequence(path: &Path, sequence: &[&str]) -> bool {
    if sequence.is_empty() {
        return false;
    }
    let components: Vec<String> = path
        .components()
        .filter_map(|component| match component {
            Component::Normal(name) => Some(name.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect();
    components.windows(sequence.len()).any(|window| {
        window
            .iter()
            .zip(sequence)
            .all(|(component, expected)| component.as_str() == *expected)
    })
}

fn canonical_or_original(path: &Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

fn canonical_dir_or_join(base: &Path, sub: &str) -> PathBuf {
    let canonical_base = canonical_or_original(base);
    let joined = canonical_base.join(sub);
    std::fs::canonicalize(&joined).unwrap_or(joined)
}

fn is_app_bundle(path: &Path) -> bool {
    let Ok(rest) = path.strip_prefix("/Applications") else {
        return false;
    };
    rest.components()
        .next()
        .is_some_and(|component| match component {
            Component::Normal(name) => name.to_string_lossy().ends_with(".app"),
            _ => false,
        })
}

fn explicit_override(kind: RuntimeKind) -> bool {
    let name = format!("AGENTA_{}_BIN", kind.as_str().to_ascii_uppercase());
    let set = |name: &str| std::env::var_os(name).is_some_and(|value| !value.is_empty());
    set(&name)
        || install_spec(kind)
            .is_some_and(|spec| spec.extra_override_envs.iter().any(|name| set(name)))
}

pub fn managed_claude(home: &Path) -> Option<PathBuf> {
    managed_binary(home, RuntimeKind::Claude)
}

pub fn managed_binary(home: &Path, kind: RuntimeKind) -> Option<PathBuf> {
    let spec = install_spec(kind)?;
    let root = home.join(spec.root_rel);
    let base = real_dir_canonical(&root)?;
    if !base.starts_with(home.canonicalize().ok()?) {
        return None;
    }
    let versions = real_dir_canonical(&root.join(VERSIONS_DIR))?;
    let dir = root.join(VERSIONS_DIR).join(read_active_directory(&root)?);
    let real = real_dir_canonical(&dir)?;
    let bin = dir.join(spec.entry_rel);
    (real.starts_with(versions) && bin.is_file() && bin.canonicalize().ok()?.starts_with(real))
        .then_some(bin)
}

pub fn managed_override(home: &Path, kind: RuntimeKind) -> Option<String> {
    if explicit_override(kind) {
        return None;
    }
    managed_binary(home, kind)?
        .into_os_string()
        .into_string()
        .ok()
}

fn real_dir_canonical(path: &Path) -> Option<PathBuf> {
    let metadata = std::fs::symlink_metadata(path).ok()?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return None;
    }
    std::fs::canonicalize(path).ok()
}

pub fn package(kind: RuntimeKind) -> Option<&'static str> {
    install_spec(kind)?.npm_package
}

fn package_version(root: &Path, pkg: &str) -> Result<String> {
    let manifest = root
        .join("node_modules")
        .join(pkg)
        .join("package.json")
        .canonicalize()?;
    anyhow::ensure!(manifest.starts_with(root), "npm 清单越界");
    let data: serde_json::Value = serde_json::from_slice(&std::fs::read(manifest)?)?;
    let version = data["version"].as_str().context("npm 清单缺少版本")?;
    anyhow::ensure!(
        data["name"] == pkg && valid_version(version),
        "npm 包名或版本无效：{pkg}"
    );
    Ok(version.to_string())
}

// An unauthenticated ACP session may not return agentInfo. Only trust a
// manifest alongside the exact managed adapter we probed, never a PATH binary.
pub(crate) fn claude_adapter_version(home: &Path, binary: &Path) -> Option<String> {
    let spec = install_spec(RuntimeKind::Claude)?;
    let base = real_dir_canonical(&home.join(spec.root_rel))?;
    let root = real_dir_canonical(binary.ancestors().nth(3)?)?;
    if !base.starts_with(home.canonicalize().ok()?)
        || !root.starts_with(&base)
        || root.join(spec.entry_rel).canonicalize().ok()? != binary.canonicalize().ok()?
        || !binary.canonicalize().ok()?.starts_with(&root)
    {
        return None;
    }
    package_version(&root, spec.npm_package?).ok()
}

pub fn native_download(kind: RuntimeKind) -> bool {
    install_spec(kind).is_some_and(|spec| spec.supports_native_download)
}

pub fn platform_check(kind: RuntimeKind, stage: &Path, version: &str) -> Result<Option<PathBuf>> {
    let Some(spec) = install_spec(kind) else {
        return Ok(None);
    };
    if !spec.requires_platform_package_check {
        return Ok(None);
    }
    validate_install(stage, kind, version)?;
    Ok(Some(stage.join(spec.entry_rel)))
}

/// Validate a registry version before it is used in a command or directory name.
pub fn valid_version(version: &str) -> bool {
    if version.is_empty() || version.len() > 64 {
        return false;
    }
    let (core_and_prerelease, build) = match version.split_once('+') {
        Some((left, right)) => (left, Some(right)),
        None => (version, None),
    };
    if let Some(build) = build {
        if !valid_identifiers(build, true) {
            return false;
        }
    }
    let (core, prerelease) = match core_and_prerelease.split_once('-') {
        Some((left, right)) => (left, Some(right)),
        None => (core_and_prerelease, None),
    };
    if let Some(prerelease) = prerelease {
        if !valid_identifiers(prerelease, false) {
            return false;
        }
    }
    let mut parts = core.split('.');
    let (Some(major), Some(minor), Some(patch), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return false;
    };
    [major, minor, patch].into_iter().all(valid_number)
}

fn valid_number(value: &str) -> bool {
    !value.is_empty()
        && value.bytes().all(|byte| byte.is_ascii_digit())
        && (value == "0" || !value.starts_with('0'))
}

fn valid_identifiers(value: &str, allow_numeric_leading_zero: bool) -> bool {
    if value.is_empty() {
        return false;
    }
    value.split('.').all(|identifier| {
        !identifier.is_empty()
            && identifier
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
            && (allow_numeric_leading_zero
                || !identifier.bytes().all(|byte| byte.is_ascii_digit())
                || identifier.len() == 1
                || !identifier.starts_with('0'))
    })
}

/// npm never receives -g or a user-provided package name. DSH needs a newer
/// Node than many desktop installations. Keep its Node private to this version.
pub fn npm_args(kind: RuntimeKind, version: &str, staging: &Path) -> Result<Vec<String>> {
    let spec = install_spec(kind).context("此运行时不通过 npm 安装")?;
    let pkg = spec.npm_package.context("此运行时不通过 npm 安装")?;
    anyhow::ensure!(
        valid_version(version) && staging.is_absolute(),
        "无效的版本或安装目录"
    );
    let mut args = vec![
        "install".into(),
        "--no-audit".into(),
        "--no-fund".into(),
        "--prefix".into(),
        staging.to_str().context("安装路径无效")?.into(),
        "--global=false".into(),
        "--ignore-scripts".into(),
        "--include=optional".into(),
        "--no-save".into(),
        format!("{pkg}@{version}"),
    ];
    if spec.npm_private_node {
        let node = match (std::env::consts::OS, std::env::consts::ARCH) {
            ("macos", "aarch64") => "node-bin-darwin-arm64",
            ("macos", "x86_64") => "node-darwin-x64",
            ("linux", "aarch64") => "node-linux-arm64",
            ("linux", "x86_64") => "node-linux-x64",
            _ => anyhow::bail!("当前平台不支持独立安装此运行时"),
        };
        args.push(format!("{node}@24"));
    }
    Ok(args)
}

pub fn create_staging(home: &Path, kind: RuntimeKind) -> Result<PathBuf> {
    let (root, _) = ensure_safe_managed_layout(home, kind)?;
    let stage = root.join(format!("{STAGING_PREFIX}{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&stage)?;
    Ok(stage)
}

// Probe from the final path before switching the pointer. Even a same-version
// repair gets a fresh directory so an in-use adapter is never overwritten.
pub struct Candidate {
    root: PathBuf,
    dir: PathBuf,
    key: String,
    kind: RuntimeKind,
    version: String,
    committed: bool,
}

impl Candidate {
    pub fn prepare(home: &Path, kind: RuntimeKind, stage: &Path, version: &str) -> Result<Self> {
        anyhow::ensure!(valid_version(version), "无效的目标版本");
        let (root, versions) = ensure_safe_managed_layout(home, kind)?;
        ensure_staging_location(&root, stage)?;
        let spec = install_spec(kind).context("不支持托管的运行时")?;
        if let Some(launcher) = spec.synthesize_wrapper_launcher {
            launcher(stage)?;
        }
        validate_install(stage, kind, version)?;
        let key = if versions.join(version).symlink_metadata().is_ok() {
            let core = version.split(['+', '-']).next().unwrap();
            let key = format!("{core}+agenta.{}", uuid::Uuid::new_v4().simple());
            anyhow::ensure!(valid_version(&key), "版本号过长");
            key
        } else {
            version.to_string()
        };
        let dir = versions.join(&key);
        std::fs::rename(stage, &dir).context("提交候选版本目录失败")?;
        let candidate = Self {
            root,
            dir,
            key,
            kind,
            version: version.into(),
            committed: false,
        };
        validate_install(&candidate.dir, kind, version)?;
        Ok(candidate)
    }

    pub fn binary(&self) -> PathBuf {
        let spec = install_spec(self.kind).expect("托管运行时缺少安装配置");
        self.dir.join(spec.entry_rel)
    }

    /// Run the bounded read-only protocol handshake against the staged binary.
    /// Callers must invoke this before [`Candidate::commit`]; a failure drops the
    /// candidate without switching `active.json`.
    pub async fn preflight(&self, env: &BTreeMap<String, String>) -> Result<()> {
        preflight::run(self.kind, &self.binary(), env, PREFLIGHT_TIMEOUT).await
    }

    pub fn commit(mut self, preserve: bool) -> Result<()> {
        validate_install(&self.dir, self.kind, &self.version)?;
        let old = read_active_directory(&self.root);
        write_active_version(&self.root, &self.version, &self.key)?;
        self.committed = true;
        if !preserve {
            cleanup_old_versions(&self.root, &self.key, old.as_deref());
        }
        Ok(())
    }
}

impl Drop for Candidate {
    fn drop(&mut self) {
        if !self.committed {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }
}

fn write_dsh_launcher(stage: &Path) -> Result<()> {
    use std::io::Write;
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    let mut launcher = std::fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o755)
        .open(stage.join("dsh"))?;
    launcher.write_all(b"#!/bin/sh\nbase=${0%/*}/node_modules/.bin\nexec \"$base/node\" \"$base/dsh\" \"$@\"\n")?;
    launcher.set_permissions(std::fs::Permissions::from_mode(0o755))?;
    Ok(())
}

fn ensure_real_dir(path: &Path, label: &str) -> Result<()> {
    match std::fs::symlink_metadata(path) {
        Ok(metadata) => {
            anyhow::ensure!(
                !metadata.file_type().is_symlink() && metadata.is_dir(),
                "{label}不能是符号链接或非目录：{}",
                path.display()
            );
            Ok(())
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            // Two different installations can both need the shared tools directory.
            match std::fs::create_dir(path) {
                Err(err)
                    if err.kind() == std::io::ErrorKind::AlreadyExists
                        && real_dir_canonical(path).is_some() =>
                {
                    Ok(())
                }
                result => result.with_context(|| format!("创建{label}失败：{}", path.display())),
            }
        }
        Err(error) => Err(error).with_context(|| format!("读取{label}失败：{}", path.display())),
    }
}

fn ensure_safe_managed_layout(home: &Path, kind: RuntimeKind) -> Result<(PathBuf, PathBuf)> {
    std::fs::create_dir_all(home)
        .with_context(|| format!("创建 Agenta 根目录失败：{}", home.display()))?;
    let canonical_home = std::fs::canonicalize(home)
        .with_context(|| format!("无法解析 Agenta 根目录：{}", home.display()))?;
    let tools = home.join("tools");
    ensure_real_dir(&tools, "Agenta 工具目录")?;
    let spec = install_spec(kind).context("不支持托管的运行时")?;
    let root = home.join(spec.root_rel);
    ensure_real_dir(&root, "托管运行时根目录")?;
    let versions = root.join(VERSIONS_DIR);
    ensure_real_dir(&versions, "托管运行时版本目录")?;
    let canonical_tools = std::fs::canonicalize(&tools)
        .with_context(|| format!("无法解析 Agenta 工具目录：{}", tools.display()))?;
    let canonical_root = std::fs::canonicalize(&root)
        .with_context(|| format!("无法解析托管运行时根目录：{}", root.display()))?;
    let canonical_versions = std::fs::canonicalize(&versions)
        .with_context(|| format!("无法解析托管运行时版本目录：{}", versions.display()))?;
    anyhow::ensure!(
        canonical_tools.starts_with(&canonical_home)
            && canonical_root.starts_with(&canonical_tools)
            && canonical_versions.starts_with(&canonical_root),
        "托管运行时目录越界：{}",
        root.display()
    );
    Ok((canonical_root, canonical_versions))
}

fn read_active_directory(root: &Path) -> Option<String> {
    let raw = std::fs::read(root.join(ACTIVE_FILE)).ok()?;
    let value: serde_json::Value = serde_json::from_slice(&raw).ok()?;
    let version = value.get("version")?.as_str()?.trim();
    let key = value
        .get("directory")
        .and_then(|v| v.as_str())
        .unwrap_or(version);
    (valid_version(version) && valid_version(key)).then(|| key.to_string())
}

fn write_active_version(root: &Path, version: &str, key: &str) -> Result<()> {
    use std::io::Write;

    let payload = serde_json::to_vec(&serde_json::json!({ "version": version, "directory": key }))?;
    let temp = root.join(format!(".active-{}.tmp", uuid::Uuid::new_v4()));
    let write_result = (|| -> Result<()> {
        let mut file = std::fs::File::create(&temp)
            .with_context(|| format!("创建 active.json 临时文件失败：{}", temp.display()))?;
        file.write_all(&payload)?;
        file.write_all(b"\n")?;
        file.sync_all()?;
        Ok(())
    })();
    if let Err(error) = write_result {
        let _ = std::fs::remove_file(&temp);
        return Err(error);
    }
    let active = root.join(ACTIVE_FILE);
    if let Err(error) = std::fs::rename(&temp, &active) {
        let _ = std::fs::remove_file(&temp);
        return Err(error).with_context(|| format!("替换 active.json 失败：{}", active.display()));
    }
    Ok(())
}

fn ensure_staging_location(root: &Path, staging: &Path) -> Result<()> {
    let metadata = std::fs::symlink_metadata(staging)
        .with_context(|| format!("staging 目录不存在：{}", staging.display()))?;
    anyhow::ensure!(
        !metadata.file_type().is_symlink(),
        "staging 目录不能是符号链接"
    );
    anyhow::ensure!(
        metadata.is_dir(),
        "staging 路径不是目录：{}",
        staging.display()
    );
    let canonical_root = std::fs::canonicalize(root)
        .with_context(|| format!("无法解析托管运行时根目录：{}", root.display()))?;
    let canonical_staging = std::fs::canonicalize(staging)
        .with_context(|| format!("无法解析 staging 目录：{}", staging.display()))?;
    anyhow::ensure!(
        canonical_staging.parent() == Some(canonical_root.as_path()),
        "staging 目录必须直接位于托管运行时根目录下"
    );
    let name = canonical_staging
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or_default();
    anyhow::ensure!(
        name.starts_with(STAGING_PREFIX),
        "staging 目录名必须以 {STAGING_PREFIX} 开头"
    );
    Ok(())
}

fn validate_install(dir: &Path, kind: RuntimeKind, version: &str) -> Result<()> {
    let root = real_dir_canonical(dir).context("托管目录无效")?;
    let spec = install_spec(kind).context("未知运行时")?;
    let check = |path: PathBuf| -> Result<()> {
        use std::os::unix::fs::PermissionsExt;
        anyhow::ensure!(
            path.is_file()
                && path.canonicalize()?.starts_with(&root)
                && path.metadata()?.permissions().mode() & 0o111 != 0,
            "运行时入口无效或指向安装目录外：{}",
            path.display()
        );
        Ok(())
    };
    check(dir.join(spec.entry_rel))?;
    for entry in spec.extra_entry_checks {
        check(dir.join(entry))?;
    }
    if let Some(pkg) = spec.npm_package {
        anyhow::ensure!(
            package_version(&root, pkg)? == version,
            "npm 包名或版本不匹配：{pkg}@{version}"
        );
    }
    Ok(())
}

fn cleanup_old_versions(root: &Path, current: &str, previous_active: Option<&str>) {
    let versions_dir = root.join(VERSIONS_DIR);
    let Ok(entries) = std::fs::read_dir(&versions_dir) else {
        return;
    };
    let mut candidates: Vec<(String, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name == current || !valid_version(&name) {
            continue;
        }
        let Ok(metadata) = entry.metadata() else {
            continue;
        };
        // `DirEntry::metadata` does not follow symlinks, so a symlinked entry
        // is skipped and never traversed for deletion.
        if !metadata.is_dir() || metadata.file_type().is_symlink() {
            continue;
        }
        candidates.push((name, entry.path()));
    }

    let previous = previous_active
        .filter(|previous| *previous != current)
        .filter(|previous| {
            candidates
                .iter()
                .any(|(name, _)| name.as_str() == *previous)
        });
    // Keep the previous active version as a rollback target. If it is unknown,
    // keep the newest remaining version instead.
    let fallback = if previous.is_none() {
        candidates
            .iter()
            .map(|(name, _)| name.to_string())
            .max_by(|left, right| compare_versions(left, right))
    } else {
        None
    };

    for (name, path) in &candidates {
        if Some(name.as_str()) == previous || Some(name.as_str()) == fallback.as_deref() {
            continue;
        }
        if let Err(error) = std::fs::remove_dir_all(path) {
            tracing::warn!(path = %path.display(), %error, "清理旧版运行时失败");
        }
    }
}

/// Compare two valid semver versions; a prerelease sorts before its release.
pub fn compare_versions(left: &str, right: &str) -> Ordering {
    match version_core(left).cmp(&version_core(right)) {
        Ordering::Equal => match (version_prerelease(left), version_prerelease(right)) {
            (None, None) => Ordering::Equal,
            (None, Some(_)) => Ordering::Greater,
            (Some(_), None) => Ordering::Less,
            (Some(left), Some(right)) => left.cmp(right),
        },
        other => other,
    }
}

fn version_core(version: &str) -> (u64, u64, u64) {
    let without_build = version
        .split_once('+')
        .map(|(left, _)| left)
        .unwrap_or(version);
    let core = without_build
        .split_once('-')
        .map(|(left, _)| left)
        .unwrap_or(without_build);
    let mut parts = core.split('.');
    let major = parts.next().and_then(|part| part.parse().ok()).unwrap_or(0);
    let minor = parts.next().and_then(|part| part.parse().ok()).unwrap_or(0);
    let patch = parts.next().and_then(|part| part.parse().ok()).unwrap_or(0);
    (major, minor, patch)
}

fn version_prerelease(version: &str) -> Option<&str> {
    let without_build = version
        .split_once('+')
        .map(|(left, _)| left)
        .unwrap_or(version);
    without_build
        .split_once('-')
        .map(|(_, prerelease)| prerelease)
}

#[cfg(test)]
mod tests {
    use super::*;
    use agenta_protocol::{
        RuntimeInstallSource as Source, RuntimeKind as Kind, RuntimeUpdateCapability as Capability,
    };
    use std::cmp::Ordering;
    use std::fs;
    use std::path::{Path, PathBuf};

    const MANAGED: (Source, Capability) = (Source::Managed, Capability::AutoManaged);
    const NPM_GLOBAL: (Source, Capability) = (Source::NpmGlobal, Capability::AutoManaged);
    const HOMEBREW: (Source, Capability) = (Source::Homebrew, Capability::AutoManaged);
    const APP_BUNDLE: (Source, Capability) = (Source::AppBundle, Capability::AutoManaged);
    const T3_MANAGED: (Source, Capability) = (Source::T3Managed, Capability::AutoManaged);
    const PATH_MANUAL: (Source, Capability) = (Source::Path, Capability::Manual);
    const CUSTOM_MANUAL: (Source, Capability) = (Source::Custom, Capability::Manual);

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(label: &str) -> Self {
            let path =
                std::env::temp_dir().join(format!("agenta-ri-{label}-{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn settings(binary_path: Option<&str>) -> RuntimeSettings {
        RuntimeSettings {
            binary_path: binary_path.map(str::to_string),
            ..Default::default()
        }
    }

    fn write_file(path: &Path, content: &str) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, content).unwrap();
    }

    #[cfg(unix)]
    fn write_exe(path: &Path, content: &str) {
        use std::os::unix::fs::PermissionsExt;
        write_file(path, content);
        let mut permissions = fs::metadata(path).unwrap().permissions();
        permissions.set_mode(0o755);
        fs::set_permissions(path, permissions).unwrap();
    }

    fn fill_staging(staging: &Path, version: &str) {
        let bin = staging.join("node_modules/.bin/claude-agent-acp");
        #[cfg(unix)]
        write_exe(&bin, "#!/bin/sh\n");
        #[cfg(not(unix))]
        write_file(&bin, "stub");
        write_file(
            &staging.join("node_modules/@agentclientprotocol/claude-agent-acp/package.json"),
            &format!(r#"{{"name":"@agentclientprotocol/claude-agent-acp","version":"{version}"}}"#),
        );
    }

    fn make_staging(root: &Path, version: &str) -> PathBuf {
        let staging = root.join(format!("staging-{}", uuid::Uuid::new_v4()));
        fill_staging(&staging, version);
        staging
    }

    fn active_version(home: &Path) -> Option<String> {
        let raw = fs::read_to_string(home.join("tools/claude-acp/active.json")).ok()?;
        let value: serde_json::Value = serde_json::from_str(&raw).ok()?;
        value.get("version")?.as_str().map(str::to_string)
    }

    fn classify_path(home: &Path, kind: Kind, path: &Path) -> (Source, Capability) {
        classify(home, kind, Some(path.to_str().unwrap()), &settings(None))
    }

    #[test]
    fn valid_version_accepts_semver_and_rejects_unsafe_input() {
        for valid in [
            "0.118.1",
            "1.2.3",
            "0.50.0-alpha.1",
            "1.0.0-rc.1+build.5",
            "10.20.30",
        ] {
            assert!(valid_version(valid), "expected valid: {valid}");
        }
        for invalid in [
            "",
            "latest",
            "1.2",
            "1.2.3.4",
            "v1.2.3",
            "01.2.3",
            "1.2.3-",
            "1.2.3+",
            "1.2.3-alpha..1",
            "1.2.3/../x",
            "1.2.3 ",
            " 1.2.3",
            "1.2.3;rm -rf /",
            "1.2.3\n",
        ] {
            assert!(!valid_version(invalid), "expected invalid: {invalid:?}");
        }
        assert!(!valid_version(&format!("1.2.3-{}", "a".repeat(80))));
    }

    #[test]
    fn package_names_and_version_comparison() {
        assert_eq!(package(Kind::Codex), Some("@openai/codex"));
        assert_eq!(
            package(Kind::Claude),
            Some("@agentclientprotocol/claude-agent-acp")
        );
        assert_eq!(package(Kind::Dsh), Some("@deepseek-ai/dsh"));
        for kind in [Kind::Antigravity, Kind::Fake] {
            assert_eq!(package(kind), None);
        }
        assert_eq!(compare_versions("1.0.0", "1.0.0"), Ordering::Equal);
        assert_eq!(compare_versions("1.2.0", "1.0.0"), Ordering::Greater);
        assert_eq!(compare_versions("0.9.0", "0.10.0"), Ordering::Less);
        assert_eq!(compare_versions("1.0.0", "1.0.0-rc.1"), Ordering::Greater);
        assert_eq!(compare_versions("1.0.0-rc.1", "1.0.0"), Ordering::Less);
    }

    #[test]
    fn standalone_candidates_need_no_global_install_and_are_invisible_until_commit() {
        let home = TempDir::new("standalone");
        for kind in [Kind::Antigravity, Kind::Dsh] {
            let stage = create_staging(home.path(), kind).unwrap();
            if kind == Kind::Antigravity {
                write_exe(&stage.join("antigravity"), "#!/bin/sh\nexit 0");
            } else {
                write_exe(
                    &stage.join("node_modules/.bin/node"),
                    "#!/bin/sh\nexec \"$@\"",
                );
                write_exe(
                    &stage.join("node_modules/.bin/dsh"),
                    "#!/bin/sh\necho \"$@\"",
                );
                write_file(
                    &stage.join("node_modules/@deepseek-ai/dsh/package.json"),
                    r#"{"name":"@deepseek-ai/dsh","version":"1.0.0"}"#,
                );
            }
            let candidate = Candidate::prepare(home.path(), kind, &stage, "1.0.0").unwrap();
            assert!(managed_binary(home.path(), kind).is_none());
            let path = candidate.binary();
            if kind == Kind::Dsh {
                let output = std::process::Command::new(&path)
                    .env_clear()
                    .args(["--profile", "acp"])
                    .output()
                    .unwrap();
                assert_eq!(output.stdout, b"--profile acp\n");
            }
            candidate.commit(false).unwrap();
            assert_eq!(
                managed_binary(home.path(), kind)
                    .unwrap()
                    .canonicalize()
                    .unwrap(),
                path
            );
            assert_eq!(classify_path(home.path(), kind, &path), MANAGED);
        }
    }

    #[test]
    fn classify_uninstalled_defaults() {
        let temp = TempDir::new("uninstalled");
        let home = temp.path().join("agenta-home");
        for (kind, path, expected) in [
            (Kind::Claude, None, MANAGED),
            (Kind::Codex, Some("  "), MANAGED),
            (Kind::Antigravity, None, MANAGED),
            (Kind::Dsh, None, MANAGED),
        ] {
            assert_eq!(classify(&home, kind, path, &settings(None)), expected);
        }
    }

    #[test]
    fn classify_installed_sources_with_canonicalization_and_whitelist() {
        let temp = TempDir::new("sources");
        let home = temp.path().join("agenta-home");
        let user_home = temp.path().join("user-home");
        fs::create_dir_all(&home).unwrap();

        let file = |relative: &str| {
            let path = temp.path().join(relative);
            write_file(&path, "bin");
            path
        };
        let managed =
            home.join("tools/claude-acp/versions/1.0.0/node_modules/.bin/claude-agent-acp");
        write_file(&managed, "bin");
        let t3 = user_home.join(".t3/tools/antigravity-acp/darwin-arm64/versions/1.0/antigravity");
        write_file(&t3, "bin");
        let app = PathBuf::from(
            "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh",
        );
        let npm_codex = file("lib/node_modules/@openai/codex/bin/codex.js");
        let npm_codex_extra = file("lib/node_modules/@openai/codex-extra/bin/codex.js");
        let npm_fake_prefix = file("lib/not-node_modules/@openai/codex/bin/codex.js");
        let npm_claude =
            file("lib/node_modules/@agentclientprotocol/claude-agent-acp/bin/claude-agent-acp");
        let npm_claude_extra = file(
            "lib/node_modules/@agentclientprotocol/claude-agent-acp-extra/bin/claude-agent-acp",
        );
        let brew_codex = file("opt/homebrew/Cellar/codex/1.0.0/bin/codex");
        let brew_claude = file("opt/homebrew/Caskroom/claude-code/1.0.0/claude");
        let brew_npm = file("Cellar/node_modules/@openai/codex/bin/codex.js");
        let plain = file("usr/local/bin/codex");

        let cases = [
            (Kind::Claude, &managed, MANAGED),
            (Kind::Codex, &managed, PATH_MANUAL),
            (Kind::Dsh, &app, APP_BUNDLE),
            (Kind::Codex, &plain, PATH_MANUAL),
            (Kind::Codex, &npm_codex, NPM_GLOBAL),
            (Kind::Claude, &npm_claude, NPM_GLOBAL),
            (Kind::Codex, &npm_codex_extra, PATH_MANUAL),
            (Kind::Codex, &npm_fake_prefix, PATH_MANUAL),
            (Kind::Claude, &npm_claude_extra, PATH_MANUAL),
            (Kind::Dsh, &npm_codex, PATH_MANUAL),
            (Kind::Codex, &brew_codex, HOMEBREW),
            (Kind::Claude, &brew_claude, HOMEBREW),
            (Kind::Antigravity, &brew_codex, PATH_MANUAL),
            (Kind::Codex, &brew_npm, NPM_GLOBAL),
        ];
        for (kind, path, expected) in cases {
            assert_eq!(
                classify_path(&home, kind, path),
                expected,
                "{} {kind:?}",
                path.display()
            );
        }
        assert_eq!(
            classify_with_user_home(
                &home,
                Some(&user_home),
                Kind::Antigravity,
                Some(t3.to_str().unwrap()),
                &settings(None),
            ),
            T3_MANAGED
        );
        assert!(is_app_bundle(Path::new(
            "/Applications/Foo.app/Contents/MacOS/foo"
        )));
        assert!(!is_app_bundle(Path::new(
            "/Applications/Foo/Contents/MacOS/foo"
        )));
        assert!(!is_app_bundle(Path::new(
            "/opt/Applications/Foo.app/Contents/MacOS/foo"
        )));
        assert!(!is_app_bundle(Path::new(
            "/Users/me/Applications/Foo.app/Contents/MacOS/foo"
        )));
    }

    #[cfg(unix)]
    #[test]
    fn classify_custom_binary_path_and_symlink_resolution() {
        use std::os::unix::fs::symlink;

        let temp = TempDir::new("custom");
        let home = temp.path().join("agenta-home");
        fs::create_dir_all(&home).unwrap();
        let target = temp
            .path()
            .join("lib/node_modules/@openai/codex/bin/codex.js");
        write_file(&target, "bin");
        let link = temp.path().join("opt/homebrew/bin/codex");
        fs::create_dir_all(link.parent().unwrap()).unwrap();
        symlink(&target, &link).unwrap();
        let link_str = link.to_str().unwrap();
        assert_eq!(
            classify(&home, Kind::Codex, Some(link_str), &settings(None)),
            NPM_GLOBAL
        );
        assert_eq!(
            classify(
                &home,
                Kind::Codex,
                Some(link_str),
                &settings(Some(link_str)),
            ),
            CUSTOM_MANUAL
        );

        let missing = temp.path().join("missing/codex");
        let configured = settings(Some(missing.to_str().unwrap()));
        for path in [None, Some(""), Some("   ")] {
            assert_eq!(
                classify(&home, Kind::Claude, path, &configured),
                CUSTOM_MANUAL
            );
        }
        let invalid = temp.path().join("not-a-file");
        fs::create_dir_all(&invalid).unwrap();
        assert_eq!(
            classify(
                &home,
                Kind::Claude,
                Some(invalid.to_str().unwrap()),
                &configured,
            ),
            CUSTOM_MANUAL
        );
    }

    #[test]
    fn managed_claude_reads_active_json_only() {
        let temp = TempDir::new("managed");
        let home = temp.path().join("agenta-home");
        let root = home.join("tools/claude-acp");
        write_file(&root.join("node_modules/.bin/claude-agent-acp"), "bin");
        assert_eq!(managed_claude(&home), None);

        let binary = root.join("versions/0.118.1/node_modules/.bin/claude-agent-acp");
        write_file(&binary, "bin");
        write_file(&root.join("active.json"), r#"{"version":"0.118.1"}"#);
        assert_eq!(managed_claude(&home), Some(binary));

        for version in ["../0.118.1", "0.118.2"] {
            write_file(
                &root.join("active.json"),
                &format!(
                    r#"{{"name":"@agentclientprotocol/claude-agent-acp","version":"{version}"}}"#
                ),
            );
            assert_eq!(managed_claude(&home), None, "version: {version}");
        }
    }

    #[test]
    fn install_command_templates_and_validation() {
        for kind in [Kind::Dsh, Kind::Codex, Kind::Claude] {
            let stage = Path::new("/tmp/a b");
            let args = npm_args(kind, "1.0.0", stage).unwrap();
            assert_eq!(args[4], "/tmp/a b");
            assert!(!args.iter().any(|arg| arg == "-g"));
            assert!(args.contains(&"--ignore-scripts".to_string()));
            assert!(npm_args(kind, "../foo", stage).is_err());
            assert!(npm_args(kind, "1.0.0", Path::new("relative")).is_err());
        }
        assert!(npm_args(Kind::Antigravity, "1.0.0", Path::new("/tmp")).is_err());
    }

    fn validate_claude_install(dir: &Path, version: &str) -> Result<()> {
        validate_install(dir, Kind::Claude, version)
    }

    fn activate_claude(home: &Path, stage: &Path, version: &str) -> Result<()> {
        activate_claude_preserving(home, stage, version, false)
    }

    fn activate_claude_preserving(
        home: &Path,
        stage: &Path,
        version: &str,
        preserve: bool,
    ) -> Result<()> {
        let result =
            Candidate::prepare(home, Kind::Claude, stage, version).and_then(|c| c.commit(preserve));
        if stage.parent() == Some(home.join("tools/claude-acp").as_path()) {
            let _ = fs::remove_dir_all(stage);
        }
        result
    }

    #[cfg(unix)]
    #[test]
    fn validate_claude_install_blocks_symlink_escape() {
        use std::os::unix::fs::symlink;

        let temp = TempDir::new("validate");
        let staging = make_staging(temp.path(), "1.0.0");
        validate_claude_install(&staging, "1.0.0").expect("valid staging");

        let outside = temp.path().join("outside");
        write_exe(&outside.join("claude-agent-acp"), "#!/bin/sh\n");
        write_file(&outside.join("package.json"), r#"{"version":"1.0.0"}"#);

        let escaped_bin = make_staging(temp.path(), "1.0.0");
        let bin = escaped_bin.join("node_modules/.bin/claude-agent-acp");
        fs::remove_file(&bin).unwrap();
        symlink(&outside.join("claude-agent-acp"), &bin).unwrap();
        assert!(validate_claude_install(&escaped_bin, "1.0.0").is_err());

        let escaped_pkg = make_staging(temp.path(), "1.0.0");
        let pkg =
            escaped_pkg.join("node_modules/@agentclientprotocol/claude-agent-acp/package.json");
        fs::remove_file(&pkg).unwrap();
        symlink(&outside.join("package.json"), &pkg).unwrap();
        assert!(validate_claude_install(&escaped_pkg, "1.0.0").is_err());

        let internal = make_staging(temp.path(), "1.0.0");
        let bin = internal.join("node_modules/.bin/claude-agent-acp");
        fs::remove_file(&bin).unwrap();
        let target =
            internal.join("node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js");
        write_exe(&target, "#!/bin/sh\n");
        symlink(&target, &bin).unwrap();
        validate_claude_install(&internal, "1.0.0").expect("internal symlink allowed");
    }

    #[test]
    fn activate_claude_commits_versions_and_keeps_one_rollback() {
        let temp = TempDir::new("activate");
        let home = temp.path().join("agenta-home");
        let root = home.join("tools/claude-acp");
        for (version, oldest_removed) in [("1.0.0", false), ("2.0.0", false), ("3.0.0", true)] {
            let staging = make_staging(&root, version);
            activate_claude(&home, &staging, version).unwrap();
            assert!(!staging.exists());
            assert_eq!(active_version(&home).as_deref(), Some(version));
            assert!(root.join("versions").join(version).is_dir());
            if oldest_removed {
                assert!(!root.join("versions/1.0.0").exists());
                assert!(root.join("versions/2.0.0").is_dir());
            }
        }
        assert_eq!(
            managed_claude(&home),
            Some(root.join("versions/3.0.0/node_modules/.bin/claude-agent-acp"))
        );
        assert!(fs::read_dir(&root)
            .unwrap()
            .flatten()
            .all(|entry| !entry.file_name().to_string_lossy().starts_with(".active-")));
    }

    #[test]
    fn activate_claude_preserving_skips_old_version_cleanup() {
        let temp = TempDir::new("preserve");
        let home = temp.path().join("agenta-home");
        let root = home.join("tools/claude-acp");
        for version in ["1.0.0", "2.0.0"] {
            let staging = make_staging(&root, version);
            activate_claude(&home, &staging, version).unwrap();
        }
        let staging = make_staging(&root, "3.0.0");
        activate_claude_preserving(&home, &staging, "3.0.0", true).unwrap();
        assert!(!staging.exists());
        assert_eq!(active_version(&home).as_deref(), Some("3.0.0"));
        for version in ["1.0.0", "2.0.0", "3.0.0"] {
            assert!(
                root.join("versions").join(version).is_dir(),
                "kept {version}"
            );
        }
    }

    #[test]
    fn activate_claude_rejects_invalid_staging_and_keeps_active_json() {
        let temp = TempDir::new("invalid");
        let home = temp.path().join("agenta-home");
        let root = home.join("tools/claude-acp");
        let first = make_staging(&root, "1.0.0");
        activate_claude(&home, &first, "1.0.0").unwrap();

        let mismatched = make_staging(&root, "2.0.1");
        let missing_bin = root.join(format!("staging-{}", uuid::Uuid::new_v4()));
        write_file(
            &missing_bin.join("node_modules/@agentclientprotocol/claude-agent-acp/package.json"),
            r#"{"version":"2.0.0"}"#,
        );
        let mut cases = vec![(mismatched, "2.0.0"), (missing_bin, "2.0.0")];
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let non_exec = make_staging(&root, "2.0.0");
            let bin = non_exec.join("node_modules/.bin/claude-agent-acp");
            let mut permissions = fs::metadata(&bin).unwrap().permissions();
            permissions.set_mode(0o644);
            fs::set_permissions(&bin, permissions).unwrap();
            cases.push((non_exec, "2.0.0"));
        }
        for (staging, version) in cases {
            assert!(activate_claude(&home, &staging, version).is_err());
            assert!(!staging.exists());
            assert_eq!(active_version(&home).as_deref(), Some("1.0.0"));
            assert!(!root.join("versions/2.0.0").exists());
        }
    }

    #[test]
    fn activate_claude_rejects_invalid_version_and_outside_staging() {
        let temp = TempDir::new("boundaries");
        let home = temp.path().join("agenta-home");
        let root = home.join("tools/claude-acp");
        let staging = make_staging(&root, "1.0.0");
        assert!(activate_claude(&home, &staging, "../1.0.0").is_err());
        assert!(!staging.exists());
        assert!(!root.join("versions").exists());
        assert!(!root.join("active.json").exists());

        let outside = temp.path().join("staging-outside");
        fill_staging(&outside, "1.0.0");
        assert!(activate_claude(&home, &outside, "1.0.0").is_err());
        assert!(outside.is_dir());
        assert!(!root.join("versions/1.0.0").exists());
        assert!(!root.join("active.json").exists());
    }

    #[cfg(unix)]
    #[test]
    fn activate_claude_rejects_symlinked_managed_root_and_versions() {
        use std::os::unix::fs::symlink;

        let temp = TempDir::new("symlink");

        let home = temp.path().join("home-root-link");
        let tools = home.join("tools");
        fs::create_dir_all(&tools).unwrap();
        let outside_root = temp.path().join("outside-root");
        write_file(&outside_root.join("keep.txt"), "keep");
        symlink(&outside_root, tools.join("claude-acp")).unwrap();
        let staging = make_staging(&tools.join("claude-acp"), "1.0.0");
        assert!(activate_claude(&home, &staging, "1.0.0").is_err());
        assert!(outside_root.join("keep.txt").is_file());
        assert!(!outside_root.join("versions/1.0.0").exists());
        assert!(!outside_root.join("active.json").exists());
        assert!(!staging.exists());

        let home = temp.path().join("home-versions-link");
        let root = home.join("tools/claude-acp");
        fs::create_dir_all(&root).unwrap();
        let outside_versions = temp.path().join("outside-versions");
        write_file(&outside_versions.join("keep.txt"), "keep");
        symlink(&outside_versions, root.join("versions")).unwrap();
        let staging = make_staging(&root, "1.0.0");
        assert!(activate_claude(&home, &staging, "1.0.0").is_err());
        assert!(outside_versions.join("keep.txt").is_file());
        assert!(!outside_versions.join("1.0.0").exists());
        assert!(!root.join("active.json").exists());
        assert!(!staging.exists());

        let home = temp.path().join("home-tools-link");
        fs::create_dir_all(&home).unwrap();
        let outside_tools = temp.path().join("outside-tools");
        fs::create_dir_all(&outside_tools).unwrap();
        symlink(&outside_tools, home.join("tools")).unwrap();
        let staging = make_staging(&home.join("tools/claude-acp"), "1.0.0");
        assert!(activate_claude(&home, &staging, "1.0.0").is_err());
        assert!(!outside_tools.join("claude-acp/versions").exists());
        assert!(!outside_tools.join("claude-acp/active.json").exists());
        assert!(!staging.exists());
    }

    #[cfg(unix)]
    #[test]
    fn activation_rechecks_links_after_moving_staging() {
        let temp = TempDir::new("relocated");
        let home = temp.path();
        let root = home.join("tools/claude-acp");
        activate_claude(home, &make_staging(&root, "1.0.0"), "1.0.0").unwrap();
        let staging = make_staging(&root, "2.0.0");
        let bin = staging.join("node_modules/.bin/claude-agent-acp");
        let real = staging.join("node_modules/adapter");
        fs::rename(&bin, &real).unwrap();
        std::os::unix::fs::symlink(&real, &bin).unwrap();
        validate_claude_install(&staging, "2.0.0").unwrap();
        assert!(activate_claude(home, &staging, "2.0.0").is_err());
        assert_eq!(active_version(home).as_deref(), Some("1.0.0"));
        assert!(managed_claude(home).unwrap().is_file());
        assert!(!root.join("versions/2.0.0").exists());
    }

    #[test]
    fn repair_same_version_preserves_running_copy_and_unknown_entries() {
        let temp = TempDir::new("reuse");
        let home = temp.path().join("agenta-home");
        let root = home.join("tools/claude-acp");
        let first = make_staging(&root, "1.0.0");
        activate_claude(&home, &first, "1.0.0").unwrap();
        let marker = root.join("versions/1.0.0/running.marker");
        write_file(&marker, "in use");

        let second = make_staging(&root, "1.0.0");
        activate_claude(&home, &second, "1.0.0").unwrap();
        assert!(!second.exists());
        assert!(marker.is_file());
        let repaired = managed_claude(&home).unwrap();
        assert!(!repaired.starts_with(marker.parent().unwrap()));

        let versions = root.join("versions");
        write_file(&versions.join("notes/keep.txt"), "keep");
        let external = temp.path().join("external-version");
        write_file(&external.join("keep.txt"), "keep");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&external, versions.join("0.9.0")).unwrap();
        let next = make_staging(&root, "2.0.0");
        activate_claude(&home, &next, "2.0.0").unwrap();
        assert_eq!(active_version(&home).as_deref(), Some("2.0.0"));
        assert!(repaired.is_file());
        assert!(versions.join("notes/keep.txt").is_file());
        assert!(external.join("keep.txt").is_file());
    }

    #[test]
    fn cleanup_keeps_newest_rollback_without_active_json() {
        let temp = TempDir::new("fallback");
        let home = temp.path().join("agenta-home");
        let root = home.join("tools/claude-acp");
        for version in ["1.0.0", "1.2.0"] {
            fill_staging(&root.join("versions").join(version), version);
        }
        let staging = make_staging(&root, "2.0.0");
        activate_claude(&home, &staging, "2.0.0").unwrap();
        assert!(!root.join("versions/1.0.0").exists());
        assert!(root.join("versions/1.2.0").is_dir());
        assert!(root.join("versions/2.0.0").is_dir());
    }

    #[test]
    fn install_spec_table_drives_managed_runtimes() {
        let mut kinds: Vec<_> = INSTALL_SPECS.iter().map(|spec| spec.kind).collect();
        kinds.sort_by_key(|kind| kind.as_str());
        let mut unique = kinds.clone();
        unique.dedup();
        assert_eq!(unique.len(), kinds.len());
        for kind in [Kind::Codex, Kind::Claude, Kind::Dsh, Kind::Antigravity] {
            let spec = install_spec(kind).expect("install spec");
            assert_eq!(spec.kind, kind);
            assert!(spec.preflight.is_some());
            assert!(!spec.root_rel.is_empty());
            assert!(!spec.entry_rel.is_empty());
        }
        assert!(install_spec(Kind::Fake).is_none());
        let codex = install_spec(Kind::Codex).unwrap();
        assert!(codex.requires_platform_package_check);
        assert!(codex.synthesize_wrapper_launcher.is_none());
        assert_eq!(codex.npm_package, Some("@openai/codex"));
        let claude = install_spec(Kind::Claude).unwrap();
        assert!(!claude.supports_native_download);
        assert_eq!(
            claude.npm_package,
            Some("@agentclientprotocol/claude-agent-acp")
        );
        let dsh = install_spec(Kind::Dsh).unwrap();
        assert!(dsh.synthesize_wrapper_launcher.is_some());
        assert!(dsh.npm_private_node);
        assert_eq!(dsh.extra_entry_checks.len(), 2);
        let antigravity = install_spec(Kind::Antigravity).unwrap();
        assert!(antigravity.supports_native_download);
        assert!(antigravity.npm_package.is_none());
        assert_eq!(antigravity.extra_override_envs, ANTIGRAVITY_OVERRIDE_ENVS);
    }

    #[tokio::test]
    async fn failed_preflight_discards_candidate_and_preserves_active_version() {
        let temp = TempDir::new("preflight-fail");
        let home = temp.path().join("agenta-home");
        let root = home.join("tools/claude-acp");
        activate_claude(&home, &make_staging(&root, "1.0.0"), "1.0.0").unwrap();
        let staging = make_staging(&root, "2.0.0");
        let bin = staging.join("node_modules/.bin/claude-agent-acp");
        write_exe(
            &bin,
            "#!/bin/sh\nread -r line\nprintf '%s\\n' '{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":2,\"agentCapabilities\":{}}}'\n",
        );
        let candidate = Candidate::prepare(&home, Kind::Claude, &staging, "2.0.0").unwrap();
        let active = root.join("active.json");
        let before = fs::read(&active).unwrap();
        let env = BTreeMap::new();
        let error = candidate.preflight(&env).await.unwrap_err();
        let text = format!("{error:#}");
        assert!(text.contains("protocolVersion"), "{text}");
        assert!(text.contains("已自动保留原版本"), "{text}");
        assert_eq!(fs::read(&active).unwrap(), before);
        assert_eq!(active_version(&home).as_deref(), Some("1.0.0"));
        assert!(root.join("versions/1.0.0").is_dir());
        drop(candidate);
        assert!(!root.join("versions/2.0.0").exists());
        assert_eq!(
            managed_claude(&home).unwrap(),
            root.join("versions/1.0.0/node_modules/.bin/claude-agent-acp")
        );
    }
}
