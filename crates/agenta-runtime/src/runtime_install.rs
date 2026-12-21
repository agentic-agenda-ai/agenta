//! Installation source detection and atomic managed-runtime installation.
//!
//! Source classification must resolve symlinks first: Homebrew's `bin` shims
//! often point into `node_modules`, so matching the raw path prefix would
//! misclassify npm-global installs as Homebrew.
//!
//! Managed Claude installs live in versioned directories so an update never
//! overwrites files a running session may still load:
//!
//! ```text
//! <AGENTA_HOME>/tools/claude-acp/
//!   active.json
//!   versions/<version>/node_modules/.bin/claude-agent-acp
//!   staging-<uuid>/                    (created and cleaned by this module)
//! ```

mod npm;
pub use npm::NpmUpdate;

use agenta_protocol::{
    RuntimeInstallSource, RuntimeKind, RuntimeSettings, RuntimeUpdateCapability,
};
use anyhow::{anyhow, Context, Result};
use std::cmp::Ordering;
use std::path::{Component, Path, PathBuf};

const CLAUDE_PACKAGE: &str = "@agentclientprotocol/claude-agent-acp";
const CLAUDE_BINARY: &str = "claude-agent-acp";
const CODEX_PACKAGE: &str = "@openai/codex";
const CLAUDE_TOOLS_DIR: &str = "tools/claude-acp";
const VERSIONS_DIR: &str = "versions";
const ACTIVE_FILE: &str = "active.json";
const STAGING_PREFIX: &str = "staging-";

/// Classify where a detected runtime binary came from and how it can be updated.
///
/// Priority follows the UX spec: an explicit `binaryPath` override is always
/// `Custom` (even when the detected path is missing or invalid), then
/// Agenta-managed, T3-managed, `.app` bundle, npm global, Homebrew, and finally
/// a plain PATH lookup. Only whitelisted kinds get `AutoManaged`/`PackageManager`
/// capabilities. Uninstalled runtimes use the install defaults for their kind.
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
    let configured = cfg
        .binary_path
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());

    // 1. A user-chosen binaryPath must never be silently auto-overwritten,
    //    including when the effective path is missing or no longer valid.
    if let Some(configured) = configured {
        let configured_path = Path::new(configured);
        let is_custom = match raw {
            None => true,
            Some(raw) => {
                let raw_path = Path::new(raw);
                configured == raw || same_file(configured_path, raw_path) || !raw_path.is_file()
            }
        };
        if is_custom {
            return (
                RuntimeInstallSource::Custom,
                RuntimeUpdateCapability::Manual,
            );
        }
    }

    let Some(raw) = raw else {
        return uninstalled_default(kind);
    };
    let raw_path = Path::new(raw);
    let resolved = canonical_or_original(raw_path);

    // 2. Agenta-managed tools directory (auto-update is Claude-only).
    if kind == RuntimeKind::Claude && resolved.starts_with(&canonical_dir_or_join(home, "tools")) {
        return (
            RuntimeInstallSource::Managed,
            RuntimeUpdateCapability::AutoManaged,
        );
    }

    // 3. T3 Code managed tools directory.
    if let Some(user_home) = user_home {
        let t3_tools = canonical_dir_or_join(user_home, ".t3/tools");
        if resolved.starts_with(&t3_tools) {
            return (
                RuntimeInstallSource::T3Managed,
                RuntimeUpdateCapability::AppExternal,
            );
        }
    }

    // 4. macOS application bundles.
    if is_app_bundle(&resolved) {
        return (
            RuntimeInstallSource::AppBundle,
            RuntimeUpdateCapability::AppExternal,
        );
    }

    // 5/6. Package-manager sources are only classified for whitelisted kinds,
    //      and npm packages require exact path segments. npm must precede
    //      Homebrew because `/opt/homebrew/bin/<tool>` usually symlinks into
    //      `node_modules`.
    if let Some(sequence) = npm_package_sequence(kind) {
        if has_component_sequence(&resolved, sequence) {
            return (
                RuntimeInstallSource::NpmGlobal,
                RuntimeUpdateCapability::PackageManager,
            );
        }
        if has_component_sequence(&resolved, &["Cellar"])
            || has_component_sequence(&resolved, &["Caskroom"])
        {
            return (
                RuntimeInstallSource::Homebrew,
                RuntimeUpdateCapability::PackageManager,
            );
        }
    }

    // 7. Everything else is an unmanaged PATH binary.
    (RuntimeInstallSource::Path, RuntimeUpdateCapability::Manual)
}

fn npm_package_sequence(kind: RuntimeKind) -> Option<&'static [&'static str]> {
    match kind {
        RuntimeKind::Codex => Some(&["node_modules", "@openai", "codex"]),
        RuntimeKind::Claude => Some(&["node_modules", "@agentclientprotocol", "claude-agent-acp"]),
        _ => None,
    }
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

fn uninstalled_default(kind: RuntimeKind) -> (RuntimeInstallSource, RuntimeUpdateCapability) {
    match kind {
        RuntimeKind::Claude => (
            RuntimeInstallSource::Managed,
            RuntimeUpdateCapability::AutoManaged,
        ),
        RuntimeKind::Codex => (
            RuntimeInstallSource::NpmGlobal,
            RuntimeUpdateCapability::PackageManager,
        ),
        _ => (
            RuntimeInstallSource::Path,
            RuntimeUpdateCapability::AppExternal,
        ),
    }
}

fn canonical_or_original(path: &Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

fn canonical_dir_or_join(base: &Path, sub: &str) -> PathBuf {
    let canonical_base = canonical_or_original(base);
    let joined = canonical_base.join(sub);
    std::fs::canonicalize(&joined).unwrap_or(joined)
}

fn same_file(left: &Path, right: &Path) -> bool {
    match (std::fs::canonicalize(left), std::fs::canonicalize(right)) {
        (Ok(left), Ok(right)) => left == right,
        _ => false,
    }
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

/// Resolve the currently active managed Claude adapter binary.
///
/// Only `active.json` is consulted; callers that want to keep the legacy flat
/// `tools/claude-acp/node_modules/.bin/claude-agent-acp` fallback chain it
/// themselves.
pub fn managed_claude(home: &Path) -> Option<PathBuf> {
    let root = managed_root(home);
    let canonical_root = real_dir_canonical(&root)?;
    let canonical_versions = real_dir_canonical(&root.join(VERSIONS_DIR))?;
    if !canonical_versions.starts_with(&canonical_root) {
        return None;
    }
    let version = read_active_version(&root)?;
    let binary = version_binary(&root, &version);
    let canonical_binary = std::fs::canonicalize(&binary).ok()?;
    canonical_binary
        .starts_with(&canonical_versions)
        .then_some(binary)
}

fn real_dir_canonical(path: &Path) -> Option<PathBuf> {
    let metadata = std::fs::symlink_metadata(path).ok()?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return None;
    }
    std::fs::canonicalize(path).ok()
}

/// npm package name for runtimes that Agenta can install/update via npm.
pub fn package(kind: RuntimeKind) -> Option<&'static str> {
    match kind {
        RuntimeKind::Codex => Some(CODEX_PACKAGE),
        RuntimeKind::Claude => Some(CLAUDE_PACKAGE),
        _ => None,
    }
}

fn brew_formula(kind: RuntimeKind) -> Option<&'static str> {
    match kind {
        RuntimeKind::Codex => Some("codex"),
        RuntimeKind::Claude => Some("claude-agent-acp"),
        _ => None,
    }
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

/// Build the fixed, whitelisted command template for an install or update.
///
/// Commands are always returned as `(program, args)` so callers can spawn them
/// without shell interpolation. `staging` is required for managed Claude
/// installs and is passed to npm via `--prefix`.
pub fn install_command(
    kind: RuntimeKind,
    source: RuntimeInstallSource,
    action: &str,
    version: &str,
    staging: Option<&Path>,
) -> Result<(String, Vec<String>)> {
    anyhow::ensure!(
        matches!(action, "install" | "update"),
        "不支持的运行时操作：{action}"
    );
    match source {
        RuntimeInstallSource::Managed => {
            anyhow::ensure!(
                kind == RuntimeKind::Claude,
                "仅 Claude 适配器支持 Agenta 托管安装"
            );
            anyhow::ensure!(valid_version(version), "无效的版本号：{version}");
            let staging = staging.ok_or_else(|| anyhow!("托管安装需要 staging 目录"))?;
            anyhow::ensure!(staging.is_absolute(), "staging 目录必须是绝对路径");
            let staging = staging
                .to_str()
                .ok_or_else(|| anyhow!("staging 目录不是有效的 UTF-8 路径"))?;
            Ok((
                "npm".to_string(),
                vec![
                    "install".to_string(),
                    "--no-audit".to_string(),
                    "--no-fund".to_string(),
                    "--prefix".to_string(),
                    staging.to_string(),
                    format!("{CLAUDE_PACKAGE}@{version}"),
                ],
            ))
        }
        RuntimeInstallSource::NpmGlobal => {
            let pkg = package(kind)
                .ok_or_else(|| anyhow!("运行时 {} 不支持 npm 安装", kind.display_name()))?;
            anyhow::ensure!(valid_version(version), "无效的版本号：{version}");
            let mut args = vec![
                "install".into(),
                "-g".into(),
                "--no-audit".into(),
                "--no-fund".into(),
                "--include=optional".into(),
            ];
            if let Some(dir) = staging {
                anyhow::ensure!(dir.is_absolute(), "staging 目录必须是绝对路径");
                args.extend([
                    "--ignore-scripts".into(),
                    "--prefix".into(),
                    dir.to_str().context("无效的安装路径")?.to_owned(),
                ]);
            }
            args.push(format!("{pkg}@{version}"));
            Ok(("npm".to_string(), args))
        }
        RuntimeInstallSource::Homebrew => {
            let formula = brew_formula(kind)
                .ok_or_else(|| anyhow!("运行时 {} 不支持 Homebrew 更新", kind.display_name()))?;
            let verb = if action == "install" {
                "install"
            } else {
                "upgrade"
            };
            Ok((
                "brew".to_string(),
                vec![verb.to_string(), formula.to_string()],
            ))
        }
        _ => anyhow::bail!("当前安装来源不支持自动安装或更新"),
    }
}

/// Atomically activate a validated Claude adapter staging directory.
///
/// Callers validate the staged binary by running it before calling this
/// function. Here we verify the staged executable layout, check that
/// `package.json` matches `version`, atomically rename the staging directory
/// into `versions/<version>`, atomically replace `active.json`, and only then
/// clean up old versions. Any failure removes only the staging directory and
/// leaves the previous `active.json` and installed versions untouched.
pub fn activate_claude(home: &Path, staging: &Path, version: &str) -> Result<()> {
    activate_claude_preserving(home, staging, version, false)
}

/// Like [`activate_claude`], but `preserve_old = true` skips pruning old
/// versions so sessions still running an older version keep their files.
pub fn activate_claude_preserving(
    home: &Path,
    staging: &Path,
    version: &str,
    preserve_old: bool,
) -> Result<()> {
    match activate_claude_inner(home, staging, version, preserve_old) {
        Ok(()) => Ok(()),
        Err(error) => {
            cleanup_staging(&managed_root(home), staging);
            Err(error)
        }
    }
}

fn activate_claude_inner(
    home: &Path,
    staging: &Path,
    version: &str,
    preserve_old: bool,
) -> Result<()> {
    anyhow::ensure!(
        valid_version(version),
        "无效的 Claude 适配器版本号：{version}"
    );
    let (root, versions_dir) = ensure_safe_managed_layout(home)?;
    ensure_staging_location(&root, staging)?;
    validate_claude_install(staging, version)?;

    let previous_active = read_active_version(&root);
    let target = versions_dir.join(version);
    let target_exists = std::fs::symlink_metadata(&target).is_ok();
    if target_exists {
        // Never replace an existing version directory: a session may still be
        // running from it. Reuse it only when it is complete and matches.
        validate_claude_install(&target, version)
            .with_context(|| format!("已有 Claude 版本目录不可用：{}", target.display()))?;
        cleanup_staging(&root, staging);
    } else {
        std::fs::rename(staging, &target)
            .with_context(|| format!("提交 Claude 版本目录失败：{}", target.display()))?;
    }

    // npm links may be absolute and only work before the staging directory moves.
    if let Err(error) = validate_claude_install(&target, version)
        .and_then(|()| write_active_version(&root, version))
    {
        if !target_exists {
            // Roll back the newly committed directory so `active.json` and the
            // on-disk versions stay consistent.
            let _ = std::fs::remove_dir_all(&target);
        }
        return Err(error);
    }

    if !preserve_old {
        cleanup_old_versions(&root, version, previous_active.as_deref());
    }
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
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => std::fs::create_dir(path)
            .with_context(|| format!("创建{label}失败：{}", path.display())),
        Err(error) => Err(error).with_context(|| format!("读取{label}失败：{}", path.display())),
    }
}

pub fn ensure_safe_managed_layout(home: &Path) -> Result<(PathBuf, PathBuf)> {
    std::fs::create_dir_all(home)
        .with_context(|| format!("创建 Agenta 根目录失败：{}", home.display()))?;
    let canonical_home = std::fs::canonicalize(home)
        .with_context(|| format!("无法解析 Agenta 根目录：{}", home.display()))?;
    let tools = home.join("tools");
    ensure_real_dir(&tools, "Agenta 工具目录")?;
    let root = managed_root(home);
    ensure_real_dir(&root, "托管 Claude 根目录")?;
    let versions = root.join(VERSIONS_DIR);
    ensure_real_dir(&versions, "托管 Claude 版本目录")?;
    let canonical_tools = std::fs::canonicalize(&tools)
        .with_context(|| format!("无法解析 Agenta 工具目录：{}", tools.display()))?;
    let canonical_root = std::fs::canonicalize(&root)
        .with_context(|| format!("无法解析托管 Claude 根目录：{}", root.display()))?;
    let canonical_versions = std::fs::canonicalize(&versions)
        .with_context(|| format!("无法解析托管 Claude 版本目录：{}", versions.display()))?;
    anyhow::ensure!(
        canonical_tools.starts_with(&canonical_home)
            && canonical_root.starts_with(&canonical_tools)
            && canonical_versions.starts_with(&canonical_root),
        "托管 Claude 目录越界：{}",
        root.display()
    );
    Ok((canonical_root, canonical_versions))
}

fn managed_root(home: &Path) -> PathBuf {
    home.join(CLAUDE_TOOLS_DIR)
}

fn version_binary(root: &Path, version: &str) -> PathBuf {
    root.join(VERSIONS_DIR)
        .join(version)
        .join("node_modules/.bin")
        .join(CLAUDE_BINARY)
}

fn read_active_version(root: &Path) -> Option<String> {
    let raw = std::fs::read(root.join(ACTIVE_FILE)).ok()?;
    let value: serde_json::Value = serde_json::from_slice(&raw).ok()?;
    let version = value.get("version")?.as_str()?.trim();
    valid_version(version).then(|| version.to_string())
}

fn write_active_version(root: &Path, version: &str) -> Result<()> {
    use std::io::Write;

    let payload = serde_json::to_vec(&serde_json::json!({ "version": version }))?;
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
        .with_context(|| format!("无法解析托管 Claude 根目录：{}", root.display()))?;
    let canonical_staging = std::fs::canonicalize(staging)
        .with_context(|| format!("无法解析 staging 目录：{}", staging.display()))?;
    anyhow::ensure!(
        canonical_staging.parent() == Some(canonical_root.as_path()),
        "staging 目录必须直接位于托管 Claude 根目录下"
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

/// Validate a staged or installed Claude adapter directory.
///
/// Both the executable and `package.json` are canonicalized and must resolve
/// inside `dir`, so a malicious symlink cannot point validation at files
/// outside the staging directory.
pub fn validate_claude_install(dir: &Path, version: &str) -> Result<()> {
    let metadata = std::fs::symlink_metadata(dir)
        .with_context(|| format!("Claude 安装目录不存在：{}", dir.display()))?;
    anyhow::ensure!(
        !metadata.file_type().is_symlink() && metadata.is_dir(),
        "Claude 安装目录无效：{}",
        dir.display()
    );
    let canonical_dir = std::fs::canonicalize(dir)
        .with_context(|| format!("无法解析 Claude 安装目录：{}", dir.display()))?;

    let binary = dir.join("node_modules/.bin").join(CLAUDE_BINARY);
    let canonical_binary = std::fs::canonicalize(&binary)
        .with_context(|| format!("缺少 Claude 适配器可执行文件：{}", binary.display()))?;
    anyhow::ensure!(
        canonical_binary.starts_with(&canonical_dir),
        "Claude 适配器可执行文件指向安装目录之外"
    );
    let binary_metadata = std::fs::metadata(&canonical_binary)
        .with_context(|| format!("无法读取 Claude 适配器可执行文件：{}", binary.display()))?;
    anyhow::ensure!(
        binary_metadata.is_file(),
        "Claude 适配器可执行文件不是普通文件"
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        anyhow::ensure!(
            binary_metadata.permissions().mode() & 0o111 != 0,
            "Claude 适配器可执行文件缺少执行权限"
        );
    }

    let package_json = dir
        .join("node_modules")
        .join(CLAUDE_PACKAGE)
        .join("package.json");
    let canonical_package = std::fs::canonicalize(&package_json).with_context(|| {
        format!(
            "缺少 Claude 适配器 package.json：{}",
            package_json.display()
        )
    })?;
    anyhow::ensure!(
        canonical_package.starts_with(&canonical_dir),
        "Claude 适配器 package.json 指向安装目录之外"
    );
    let raw = std::fs::read(&canonical_package).with_context(|| {
        format!(
            "读取 Claude 适配器 package.json 失败：{}",
            package_json.display()
        )
    })?;
    let parsed: serde_json::Value = serde_json::from_slice(&raw).with_context(|| {
        format!(
            "解析 Claude 适配器 package.json 失败：{}",
            package_json.display()
        )
    })?;
    let actual = parsed
        .get("version")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| anyhow!("Claude 适配器 package.json 缺少 version 字段"))?;
    anyhow::ensure!(
        actual == version,
        "Claude 适配器版本不匹配：期望 {version}，实际 {actual}"
    );
    Ok(())
}

fn cleanup_staging(root: &Path, staging: &Path) {
    let Ok(canonical_root) = std::fs::canonicalize(root) else {
        return;
    };
    let Ok(metadata) = std::fs::symlink_metadata(staging) else {
        return;
    };
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return;
    }
    let Ok(canonical_staging) = std::fs::canonicalize(staging) else {
        return;
    };
    if canonical_staging.parent() != Some(canonical_root.as_path()) {
        return;
    }
    let name = canonical_staging
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or_default();
    if !name.starts_with(STAGING_PREFIX) {
        return;
    }
    if let Err(error) = std::fs::remove_dir_all(&canonical_staging) {
        tracing::warn!(
            path = %canonical_staging.display(),
            %error,
            "清理 Claude staging 目录失败"
        );
    }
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
            tracing::warn!(path = %path.display(), %error, "清理旧版 Claude 适配器失败");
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
    const NPM_GLOBAL: (Source, Capability) = (Source::NpmGlobal, Capability::PackageManager);
    const HOMEBREW: (Source, Capability) = (Source::Homebrew, Capability::PackageManager);
    const APP_BUNDLE: (Source, Capability) = (Source::AppBundle, Capability::AppExternal);
    const T3_MANAGED: (Source, Capability) = (Source::T3Managed, Capability::AppExternal);
    const PATH_MANUAL: (Source, Capability) = (Source::Path, Capability::Manual);
    const CUSTOM_MANUAL: (Source, Capability) = (Source::Custom, Capability::Manual);
    const EXTERNAL: (Source, Capability) = (Source::Path, Capability::AppExternal);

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
            &format!(r#"{{"version":"{version}"}}"#),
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
        for kind in [Kind::Dsh, Kind::Antigravity, Kind::Fake] {
            assert_eq!(package(kind), None);
        }
        assert_eq!(compare_versions("1.0.0", "1.0.0"), Ordering::Equal);
        assert_eq!(compare_versions("1.2.0", "1.0.0"), Ordering::Greater);
        assert_eq!(compare_versions("0.9.0", "0.10.0"), Ordering::Less);
        assert_eq!(compare_versions("1.0.0", "1.0.0-rc.1"), Ordering::Greater);
        assert_eq!(compare_versions("1.0.0-rc.1", "1.0.0"), Ordering::Less);
    }

    #[test]
    fn classify_uninstalled_defaults() {
        let temp = TempDir::new("uninstalled");
        let home = temp.path().join("agenta-home");
        for (kind, path, expected) in [
            (Kind::Claude, None, MANAGED),
            (Kind::Codex, Some("  "), NPM_GLOBAL),
            (Kind::Antigravity, None, EXTERNAL),
            (Kind::Dsh, None, EXTERNAL),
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
                &format!(r#"{{"version":"{version}"}}"#),
            );
            assert_eq!(managed_claude(&home), None, "version: {version}");
        }
    }

    #[test]
    fn install_command_templates_and_validation() {
        let staging = Path::new("/tmp/stage");
        let managed_args = [
            "install",
            "--no-audit",
            "--no-fund",
            "--prefix",
            "/tmp/stage",
            "@agentclientprotocol/claude-agent-acp@0.118.1",
        ];
        let npm_args = [
            "install",
            "-g",
            "--no-audit",
            "--no-fund",
            "--include=optional",
            "@openai/codex@0.50.0",
        ];
        let cases: [(Kind, Source, &str, &str, Option<&Path>, &str, &[&str]); 4] = [
            (
                Kind::Claude,
                Source::Managed,
                "install",
                "0.118.1",
                Some(staging),
                "npm",
                &managed_args[..],
            ),
            (
                Kind::Codex,
                Source::NpmGlobal,
                "update",
                "0.50.0",
                None,
                "npm",
                &npm_args[..],
            ),
            (
                Kind::Codex,
                Source::Homebrew,
                "install",
                "0.50.0",
                None,
                "brew",
                &["install", "codex"],
            ),
            (
                Kind::Codex,
                Source::Homebrew,
                "update",
                "0.50.0",
                None,
                "brew",
                &["upgrade", "codex"],
            ),
        ];
        for (kind, source, action, version, staging, program, expected_args) in cases {
            let (actual_program, actual_args) =
                install_command(kind, source, action, version, staging).unwrap();
            assert_eq!(actual_program, program);
            assert_eq!(
                actual_args.iter().map(String::as_str).collect::<Vec<_>>(),
                expected_args
            );
        }

        let invalid = [
            (Kind::Claude, Source::Managed, "install", "1.2.3", None),
            (
                Kind::Claude,
                Source::Managed,
                "remove",
                "1.2.3",
                Some(staging),
            ),
            (
                Kind::Claude,
                Source::Managed,
                "install",
                "1.2.3;rm",
                Some(staging),
            ),
            (Kind::Codex, Source::NpmGlobal, "install", "latest", None),
            (Kind::Dsh, Source::NpmGlobal, "install", "1.2.3", None),
            (Kind::Codex, Source::Custom, "update", "1.2.3", None),
            (
                Kind::Codex,
                Source::Managed,
                "install",
                "1.2.3",
                Some(staging),
            ),
        ];
        for (kind, source, action, version, staging) in invalid {
            assert!(
                install_command(kind, source, action, version, staging).is_err(),
                "{kind:?} {source:?} {action} {version}"
            );
        }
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
    fn activate_claude_reuses_same_version_and_preserves_unknown_entries() {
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

        let versions = root.join("versions");
        write_file(&versions.join("notes/keep.txt"), "keep");
        let external = temp.path().join("external-version");
        write_file(&external.join("keep.txt"), "keep");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&external, versions.join("0.9.0")).unwrap();
        let next = make_staging(&root, "2.0.0");
        activate_claude(&home, &next, "2.0.0").unwrap();
        assert_eq!(active_version(&home).as_deref(), Some("2.0.0"));
        assert!(versions.join("1.0.0").is_dir());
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
}
