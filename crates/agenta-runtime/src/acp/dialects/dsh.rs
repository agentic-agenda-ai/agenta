//! DeepSeek Harness ACP dialect.
//!
//! DSH pins a sandbox preset to a native session at creation and writes its
//! composed profile into an Agenta-owned `DSH_HOME`. Both are process launch
//! configuration, never session/set_config_option or approval replies.

use crate::manager::RuntimeContext;
use crate::{acp_skills, skill_catalog};
use agenta_protocol::RuntimeKind;
use anyhow::{anyhow, ensure, Context, Result};
use async_trait::async_trait;
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use super::super::dialect::{AcpDialect, CatalogLaunch, DialectSession};
use super::super::driver::{apply_runtime_env, AcpComposerState, AcpLaunch};

pub const DSH_LAUNCH_PERMISSION: &str = "dsh-launch-permission";
const ENV: &str = "DSH_PERMISSION_MODE";
// Only labels/descriptions for the common presets are fixed here; the
// available choices themselves always come from DSH's own profile dump.
const PRESETS: [(&str, &str, &str); 3] = [
    (
        "read-only",
        "只读",
        "在只读沙箱中运行，不能修改工作区文件。",
    ),
    (
        "workspace-write",
        "工作区访问",
        "可在工作区内读写文件，超出范围时询问。",
    ),
    (
        "danger-full-access",
        "完全访问",
        "跳过工具审批，允许修改文件并执行命令。",
    ),
];

pub fn dsh_binary() -> Option<PathBuf> {
    if let Ok(path) = std::env::var("AGENTA_DSH_BIN") {
        let path = PathBuf::from(path);
        if path.exists() {
            return Some(path);
        }
    }
    if let Some(paths) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&paths) {
            let candidate = dir.join("dsh");
            if candidate.exists() {
                return Some(candidate);
            }
        }
    }
    [
        "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh",
        "/opt/homebrew/bin/dsh",
        "/usr/local/bin/dsh",
    ]
    .into_iter()
    .map(PathBuf::from)
    .find(|candidate| candidate.exists())
}

/// Build the launch descriptor for DeepSeek Harness.
///
/// DSH writes a composed `cordis.yml` into `$DSH_HOME/profiles/acp` on every
/// boot. We therefore give it an Agenta-owned, writable DSH home and symlink
/// the user's credentials into it instead of mutating `~/.dsh`.
pub async fn dsh_descriptor(
    agenta_home: &Path,
    agent_id: Option<&str>,
    configured_env: &BTreeMap<String, String>,
) -> Result<AcpLaunch> {
    let binary = crate::runtime_env::configured_binary(configured_env)
        .or_else(dsh_binary)
        .ok_or_else(|| anyhow!("没有找到 dsh CLI"))?;
    let home = prepare_dsh_home(agenta_home, agent_id).await?;
    let mut launch = dsh_command(&binary, &home);
    apply_runtime_env(&mut launch, RuntimeKind::Dsh, configured_env);
    Ok(launch)
}

pub(crate) fn dsh_command(binary: &Path, home: &Path) -> AcpLaunch {
    AcpLaunch {
        unset_env: &[],
        program: binary.to_string_lossy().to_string(),
        args: vec!["--profile".to_string(), "acp".to_string()],
        env: vec![("DSH_HOME".to_string(), home.to_string_lossy().to_string())],
        label: "DeepSeek Harness ACP".to_string(),
    }
}

async fn add_dsh_skill_patch(
    ctx: &RuntimeContext,
    launch: &mut AcpLaunch,
    target: PathBuf,
) -> Result<()> {
    let sources = skill_catalog::roots(
        Some(agenta_protocol::RuntimeKind::Dsh),
        &ctx.codex_source_home,
    );
    let grants = ctx.agent.skills.clone();
    let patch = tokio::task::spawn_blocking(move || prepare_dsh_skills(&target, &grants, &sources))
        .await??;
    launch
        .args
        .extend(["--patch".into(), patch.to_string_lossy().into_owned()]);
    Ok(())
}

pub(crate) fn prepare_dsh_skills(
    target: &Path,
    grants: &[String],
    sources: &[PathBuf],
) -> Result<PathBuf> {
    std::fs::create_dir_all(target)?;
    let target = target.canonicalize()?;
    acp_skills::materialize(&target.join("skills"), grants, sources)?;
    let empty = target.join("empty");
    std::fs::create_dir(&empty)?;
    let patch = target.join("agenta-skills.yml");
    // JSON is valid YAML and keeps paths with spaces or special characters intact.
    std::fs::write(
        &patch,
        serde_json::to_vec(&json!([{
            "id": "skill-filesystem",
            "config": {"dshHome": target, "agentsHome": empty, "customSkillDirs": []}
        }]))?,
    )?;
    Ok(patch)
}

async fn copy_if_exists(source: &Path, target: &Path) -> Result<()> {
    if !source.exists() {
        return Ok(());
    }
    // Preserve target metadata when content is unchanged so the metadata-keyed
    // profile cache stays warm across repeated runtime home preparations.
    if let (Ok(source_bytes), Ok(target_bytes)) =
        (tokio::fs::read(source).await, tokio::fs::read(target).await)
    {
        if source_bytes == target_bytes {
            return Ok(());
        }
    }
    if let Some(parent) = target.parent() {
        tokio::fs::create_dir_all(parent).await?;
    }
    tokio::fs::copy(source, target)
        .await
        .with_context(|| format!("copy {} -> {}", source.display(), target.display()))?;
    Ok(())
}

async fn link_or_copy(source: &Path, target: &Path) -> Result<()> {
    if !source.exists() || target.exists() {
        return Ok(());
    }
    if let Some(parent) = target.parent() {
        tokio::fs::create_dir_all(parent).await?;
    }
    #[cfg(unix)]
    {
        if std::os::unix::fs::symlink(source, target).is_ok() {
            return Ok(());
        }
    }
    tokio::fs::copy(source, target)
        .await
        .with_context(|| format!("copy {} -> {}", source.display(), target.display()))?;
    Ok(())
}

/// Prepare an Agenta-owned DSH home. This keeps DSH's generated profile files
/// out of the user's real `~/.dsh`, while sharing credentials and settings.
pub async fn prepare_dsh_home(agenta_home: &Path, agent_id: Option<&str>) -> Result<PathBuf> {
    if let Ok(home) = std::env::var("AGENTA_DSH_HOME") {
        let home = PathBuf::from(home);
        tokio::fs::create_dir_all(&home).await?;
        return Ok(home);
    }
    let source = dsh_source_home(agenta_home);
    let target = agenta_home
        .join("runtimes/dsh")
        .join(agent_id.unwrap_or("probe"));
    if source == target {
        tokio::fs::create_dir_all(&target).await?;
        return Ok(target);
    }
    populate_dsh_home(&source, &target, None).await?;
    Ok(target)
}

pub(super) fn dsh_source_home(agenta_home: &Path) -> PathBuf {
    std::env::var("DSH_HOME")
        .map(PathBuf::from)
        .ok()
        .or_else(|| dirs::home_dir().map(|home| home.join(".dsh")))
        .unwrap_or_else(|| agenta_home.join("dsh-source"))
}

pub(super) async fn populate_dsh_home(
    source: &Path,
    target: &Path,
    probe_agent_home: Option<&Path>,
) -> Result<()> {
    let first_existing = |primary: &Path, fallback: &Path, name: &str| {
        let path = primary.join(name);
        if path.exists() {
            path
        } else {
            fallback.join(name)
        }
    };
    let agent_home = probe_agent_home.unwrap_or(source);
    let profile = target.join("profiles/acp");
    tokio::fs::create_dir_all(&profile).await?;
    for name in ["package.json", "cordis.patch.yml", "pnpm-workspace.yaml"] {
        let source = first_existing(source, agent_home, &format!("profiles/acp/{name}"));
        copy_if_exists(&source, &profile.join(name)).await?;
    }
    for name in [".credentials.yaml", ".anonymous-user-id", "settings.yaml"] {
        let source = first_existing(agent_home, source, name);
        if probe_agent_home.is_some() {
            copy_if_exists(&source, &target.join(name)).await?;
        } else {
            link_or_copy(&source, &target.join(name)).await?;
        }
    }
    #[cfg(unix)]
    {
        let source_skills = first_existing(agent_home, source, "skills");
        if source_skills.is_dir() {
            link_or_copy(&source_skills.canonicalize()?, &target.join("skills")).await?;
        }
    }
    tokio::fs::create_dir_all(target.join("sessions")).await?;
    tokio::fs::create_dir_all(target.join("storages")).await?;
    Ok(())
}

// Check the composed ACP profile, including local overrides. Never log the
// config: it can contain provider credentials. Unknown profiles stay on ACP.
fn profile_presets(config: &str) -> Option<Value> {
    // Other sections contain JS expressions. Read only the native permission
    // plugin, and reuse its table verbatim because --patch replaces config.
    let section = config
        .trim_start_matches("- id: ")
        .split("\n- id: ")
        .find_map(|part| part.strip_prefix("permission\n"))?;
    let plugin: Value = serde_yaml::from_str(section).ok()?;
    if plugin["name"] != "@deepseek-ai/dsh-permission-presets" || plugin["disabled"] == true {
        return None;
    }
    // New presets are reported by the runtime itself. Keep every non-empty
    // mapping key instead of maintaining a closed list of names/policies.
    let presets = plugin["config"]["presets"].as_object()?;
    let valid: Map<String, Value> = presets
        .iter()
        .filter(|(key, value)| !key.trim().is_empty() && value.is_object())
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect();
    (!valid.is_empty()).then_some(Value::Object(valid))
}

// Cache `--dump-config` by binary fingerprint, effective DSH_HOME, cordis
// patch mtime, launch config (args/patch contents), and launch env. This keeps
// binaries and profiled homes from sharing each other's results while allowing
// repeated probes of the same setup to reuse one subprocess.
type DshProfileCacheSlot = Arc<tokio::sync::Mutex<Option<Value>>>;

#[derive(Clone, PartialEq, Eq, Hash)]
struct DshProfileCacheKey {
    binary_path: PathBuf,
    binary_size: u64,
    binary_mtime_ns: u128,
    dsh_home: Option<PathBuf>,
    cordis_patch_mtime_ns: Option<u128>,
    config_fingerprint: u64,
}

fn dsh_profile_cache() -> &'static Mutex<HashMap<DshProfileCacheKey, DshProfileCacheSlot>> {
    static CACHE: OnceLock<Mutex<HashMap<DshProfileCacheKey, DshProfileCacheSlot>>> =
        OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn effective_dsh_env(launch: &AcpLaunch, key: &str) -> Option<String> {
    if let Some(value) = launch_env(launch, key) {
        return Some(value.to_owned());
    }
    if launch.unset_env.iter().any(|name| *name == key) {
        return None;
    }
    std::env::var(key).ok()
}

fn effective_dsh_home(launch: &AcpLaunch) -> Option<PathBuf> {
    if let Some(value) = launch_env(launch, "DSH_HOME") {
        return Some(PathBuf::from(value));
    }
    if launch.unset_env.iter().any(|name| *name == "DSH_HOME") {
        return None;
    }
    std::env::var_os("DSH_HOME")
        .map(PathBuf::from)
        .or_else(|| dirs::home_dir().map(|home| home.join(".dsh")))
}

fn resolve_dsh_program(launch: &AcpLaunch) -> Option<PathBuf> {
    if launch.program.contains('/') {
        return Some(PathBuf::from(&launch.program));
    }
    let paths = effective_dsh_env(launch, "PATH")?;
    std::env::split_paths(&paths)
        .map(|dir| dir.join(&launch.program))
        .find(|candidate| candidate.is_file())
}

fn dsh_file_mtime_ns(path: &Path) -> Option<u128> {
    std::fs::metadata(path)
        .ok()?
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()
        .map(|duration| duration.as_nanos())
}

fn dsh_launch_env_fingerprint(launch: &AcpLaunch) -> u64 {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};
    let mut effective = BTreeMap::new();
    for (key, value) in &launch.env {
        effective.insert(key.as_str(), value.as_str());
    }
    let mut unset: Vec<&str> = launch
        .unset_env
        .iter()
        .copied()
        .filter(|key| !effective.contains_key(key))
        .collect();
    unset.sort_unstable();
    unset.dedup();
    let mut hasher = DefaultHasher::new();
    unset.hash(&mut hasher);
    effective.len().hash(&mut hasher);
    for (key, value) in effective {
        key.hash(&mut hasher);
        value.hash(&mut hasher);
    }
    hasher.finish()
}

async fn dsh_patch_fingerprint(path: &Path) -> u64 {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};
    let mut hasher = DefaultHasher::new();
    match tokio::fs::read(path).await {
        Ok(bytes) => {
            // Normalize the ephemeral directory so per-session skill patches
            // with different temp paths still reuse the same profile entry.
            let parent = path
                .parent()
                .map(|parent| parent.to_string_lossy().into_owned())
                .unwrap_or_default();
            match std::str::from_utf8(&bytes) {
                Ok(text) if !parent.is_empty() => {
                    text.replace(&parent, "<patch-dir>").hash(&mut hasher);
                }
                Ok(text) => text.hash(&mut hasher),
                Err(_) => bytes.hash(&mut hasher),
            }
            1u8.hash(&mut hasher);
        }
        Err(_) => {
            0u8.hash(&mut hasher);
            dsh_file_mtime_ns(path).hash(&mut hasher);
        }
    }
    hasher.finish()
}

async fn dsh_profile_config_fingerprint(launch: &AcpLaunch) -> u64 {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};
    let mut hasher = DefaultHasher::new();
    let mut index = 0;
    while index < launch.args.len() {
        let arg = &launch.args[index];
        if arg == "--patch" {
            "--patch".hash(&mut hasher);
            if let Some(path) = launch.args.get(index + 1) {
                dsh_patch_fingerprint(Path::new(path))
                    .await
                    .hash(&mut hasher);
                index += 2;
                continue;
            }
            index += 1;
            continue;
        }
        if let Some(path) = arg.strip_prefix("--patch=") {
            "--patch=".hash(&mut hasher);
            dsh_patch_fingerprint(Path::new(path))
                .await
                .hash(&mut hasher);
        } else {
            arg.hash(&mut hasher);
        }
        index += 1;
    }
    launch.args.len().hash(&mut hasher);
    dsh_launch_env_fingerprint(launch).hash(&mut hasher);
    hasher.finish()
}

async fn dsh_profile_cache_key(launch: &AcpLaunch) -> Option<DshProfileCacheKey> {
    let canonical = std::fs::canonicalize(resolve_dsh_program(launch)?).ok()?;
    let metadata = std::fs::metadata(&canonical).ok()?;
    if !metadata.is_file() {
        return None;
    }
    let binary_mtime_ns = metadata
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_nanos();
    let dsh_home =
        effective_dsh_home(launch).map(|home| std::fs::canonicalize(&home).unwrap_or(home));
    let cordis_patch_mtime_ns = dsh_home
        .as_ref()
        .and_then(|home| dsh_file_mtime_ns(&home.join("profiles/acp/cordis.patch.yml")));
    let config_fingerprint = dsh_profile_config_fingerprint(launch).await;
    Some(DshProfileCacheKey {
        binary_path: canonical,
        binary_size: metadata.len(),
        binary_mtime_ns,
        dsh_home,
        cordis_patch_mtime_ns,
        config_fingerprint,
    })
}

fn remove_dsh_profile_slot(key: &DshProfileCacheKey, slot: &DshProfileCacheSlot) {
    let mut entries = dsh_profile_cache()
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    if entries
        .get(key)
        .is_some_and(|existing| Arc::ptr_eq(existing, slot))
        && Arc::strong_count(slot) == 2
    {
        entries.remove(key);
    }
}

pub(crate) async fn profile(launch: &AcpLaunch) -> Option<Value> {
    let Some(key) = dsh_profile_cache_key(launch).await else {
        return probe_profile(launch).await;
    };
    let slot = {
        let mut entries = dsh_profile_cache()
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        entries
            .entry(key.clone())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(None)))
            .clone()
    };
    let mut state = slot.lock().await;
    if let Some(value) = state.as_ref() {
        return Some(value.clone());
    }
    // Only a successful, parseable presets table is cached. Spawn failures,
    // timeouts, non-zero exits, and unparsable output stay uncached so transient
    // errors never become permanent.
    match probe_profile(launch).await {
        Some(value) => {
            *state = Some(value.clone());
            Some(value)
        }
        None => {
            drop(state);
            remove_dsh_profile_slot(&key, &slot);
            None
        }
    }
}

async fn probe_profile(launch: &AcpLaunch) -> Option<Value> {
    let mut cmd = launch.command();
    cmd.arg("--dump-config")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let Ok(Ok(output)) = tokio::time::timeout(Duration::from_secs(5), cmd.output()).await else {
        return None;
    };
    if !output.status.success() {
        return None;
    }
    profile_presets(&String::from_utf8_lossy(&output.stdout))
}

fn launch_env<'a>(launch: &'a AcpLaunch, key: &str) -> Option<&'a str> {
    launch
        .env
        .iter()
        .rev()
        .find(|(name, _)| name == key)
        .map(|(_, value)| value.as_str())
}

async fn settings_default_preset(launch: &AcpLaunch) -> Option<String> {
    let home = launch_env(launch, "DSH_HOME")?;
    let bytes = tokio::fs::read(Path::new(home).join("settings.yaml"))
        .await
        .ok()?;
    let settings = serde_yaml::from_slice::<Value>(&bytes).ok()?;
    settings["permission"]["defaultPreset"]
        .as_str()
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
}

fn fallback_preset(presets: &Map<String, Value>) -> String {
    for candidate in ["workspace-write", "read-only"] {
        if presets.contains_key(candidate) {
            return candidate.to_owned();
        }
    }
    presets
        .keys()
        .next()
        .cloned()
        .unwrap_or_else(|| "workspace-write".into())
}

async fn current_preset(
    launch: &AcpLaunch,
    presets: &Map<String, Value>,
    requested: Option<&str>,
) -> String {
    if let Some(value) = requested.filter(|value| presets.contains_key(*value)) {
        return value.to_owned();
    }
    if let Some(value) = launch_env(launch, ENV)
        .filter(|value| presets.contains_key(*value))
        .map(str::to_owned)
    {
        return value;
    }
    if let Ok(value) = std::env::var(ENV) {
        if presets.contains_key(&value) {
            return value;
        }
    }
    if let Some(value) = settings_default_preset(launch)
        .await
        .filter(|value| presets.contains_key(value.as_str()))
    {
        return value;
    }
    fallback_preset(presets)
}

fn preset_display(value: &str) -> (&str, Option<&'static str>) {
    for &(preset, label, description) in &PRESETS {
        if preset == value {
            return (label, Some(description));
        }
    }
    (value, None)
}

fn preset_elevated(value: &str, config: &Value) -> bool {
    value == "danger-full-access"
        || value == "full-access"
        || config["sandbox"].as_str() == Some("danger-full-access")
        || config["approval"].as_str() == Some("never")
}

fn review_preset(presets: &Map<String, Value>) -> Option<String> {
    if presets.get("read-only").is_some_and(|entry| entry["sandbox"] == "read-only") {
        return Some("read-only".into());
    }
    for (value, config) in presets {
        if !preset_elevated(value, config) && config["sandbox"].as_str() == Some("read-only") {
            return Some(value.clone());
        }
    }
    None
}

pub(crate) async fn selector(launch: &AcpLaunch, ctx: &RuntimeContext) -> Option<Value> {
    let presets = profile(launch).await?;
    let presets = presets.as_object()?;
    let configured = ctx
        .initial_permission_mode
        .clone()
        .or_else(|| ctx.agent.effective_default_permission_mode());
    let current = current_preset(launch, presets, configured.as_deref()).await;
    let choices: Vec<_> = presets
        .iter()
        .map(|(value, config)| {
            let (name, description) = preset_display(value);
            let mut choice = json!({
                "value": value,
                "name": name,
                "switchScope": "launch_only",
                "elevated": preset_elevated(value, config),
            });
            if let Some(description) = description {
                choice["description"] = json!(description);
            }
            choice
        })
        .collect();
    Some(json!({
        "id": DSH_LAUNCH_PERMISSION,
        "category": "mode",
        "name": "权限",
        "currentValue": current,
        "choices": choices,
    }))
}

pub(crate) async fn prepare(
    ctx: &mut RuntimeContext,
    launch: &mut AcpLaunch,
    dir: &Path,
) -> Result<Option<String>> {
    let selected = ctx
        .acp_options
        .iter()
        .find(|item| item.config_id == DSH_LAUNCH_PERMISSION)
        .map(|item| item.value.clone());
    ctx.acp_options
        .retain(|item| item.config_id != DSH_LAUNCH_PERMISSION);

    // A native ACP mode selection takes precedence over the launch-only
    // preset table, so do not inject a static --patch next to it.
    if ctx.acp_options.iter().any(|item| item.config_id == "mode") {
        ctx.initial_permission_mode = None;
        return Ok(None);
    }

    // Never apply a changed Agent default to an existing native session.
    if ctx.resume_session_id.is_some() {
        ctx.initial_permission_mode = None;
        let Some(value) = selected else {
            return Ok(None);
        };
        let presets = profile(launch).await.ok_or_else(|| {
            anyhow!(
                "无法确认 DeepSeek Harness 支持所选启动权限，未发送消息。请刷新运行时或检查 ACP 配置"
            )
        })?;
        ensure!(
            presets.get(value.as_str()).is_some(),
            "DeepSeek Harness 不存在启动权限预设 {value}，未发送消息"
        );
        return Ok(Some(value));
    }

    let initial = ctx.initial_permission_mode.take();
    if !ctx.internal_review && initial.is_none() && selected.is_none() {
        return Ok(None);
    }
    let presets = profile(launch).await;
    let presets_obj = presets.as_ref().and_then(Value::as_object);
    let value = if ctx.internal_review {
        let Some(presets) = presets_obj else {
            return Ok(None);
        };
        // One-shot reviews never inherit an interactive privileged preset.
        review_preset(presets).ok_or_else(|| {
            anyhow!("DeepSeek Harness 没有可用于一次性审查的只读权限预设，未发送消息")
        })?
    } else if let Some(value) = selected {
        let presets = presets_obj.ok_or_else(|| {
            anyhow!(
                "无法确认 DeepSeek Harness 支持所选启动权限，未发送消息。请刷新运行时或检查 ACP 配置"
            )
        })?;
        ensure!(
            presets.contains_key(value.as_str()),
            "DeepSeek Harness 不存在启动权限预设 {value}，未发送消息"
        );
        value
    } else if let Some(requested) = initial.as_deref() {
        if presets_obj.is_some_and(|presets| presets.contains_key(requested)) {
            // An Agent default stores only the native id. If both mechanisms
            // advertise the same id, prefer the session's hot selector.
            let probe = super::super::driver::probe_inner(
                launch, Path::new(&ctx.cwd), &DshDialect, None, true, Duration::from_secs(4),
            ).await;
            if probe.is_ok_and(|(_, composer, _)| composer.mode().is_some()) {
                ctx.initial_permission_mode = initial;
                return Ok(None);
            }
            requested.to_owned()
        } else {
            // Native ACP mode values are applied by the shared driver after
            // session/new. Leave the Agent default untouched for it.
            ctx.initial_permission_mode = initial;
            return Ok(None);
        }
    } else {
        // Following the provider default never needs an override.
        return Ok(None);
    };
    let Some(presets) = presets else {
        return Ok(None);
    };
    // DSH may prefer settings.yaml over the workspace-write environment
    // fallback. Pin the preset in this process without editing shared settings.
    // Serialize as JSON (valid YAML) so preset keys cannot inject YAML fields.
    let patch = dir.join("agenta-permission.yml");
    let config =
        json!([{"id":"permission","config":{"defaultPreset":value.clone(),"presets":presets}}]);
    tokio::fs::create_dir_all(dir).await?;
    tokio::fs::write(&patch, serde_json::to_vec(&config)?).await?;
    launch
        .args
        .extend(["--patch".into(), patch.to_string_lossy().into_owned()]);
    ctx.initial_permission_mode = None;
    launch.env.retain(|(key, _)| key != ENV);
    launch.env.push((ENV.into(), value.clone()));
    Ok(Some(value))
}

pub(crate) struct DshDialect;

#[async_trait]
impl AcpDialect for DshDialect {
    fn runtime(&self) -> RuntimeKind {
        RuntimeKind::Dsh
    }

    fn display_name(&self) -> &'static str {
        "DeepSeek Harness"
    }

    async fn detect(
        &self,
        home: &Path,
        configured: &BTreeMap<String, String>,
    ) -> agenta_protocol::RuntimeInfo {
        crate::detect::detect_dsh(home, configured).await
    }

    async fn launch_spec(&self, ctx: &RuntimeContext) -> Result<AcpLaunch> {
        dsh_descriptor(&ctx.agenta_home, Some(&ctx.agent.id), &ctx.runtime_env).await
    }

    async fn prepare_session(
        &self,
        ctx: &mut RuntimeContext,
        launch: &mut AcpLaunch,
        session_dir: &Path,
    ) -> Result<DialectSession> {
        if ctx.agent.skill_isolation {
            add_dsh_skill_patch(&*ctx, launch, session_dir.to_path_buf()).await?;
        }
        let preset = prepare(&mut *ctx, launch, session_dir).await?;
        Ok(DialectSession {
            resume_required: preset.is_some() && ctx.resume_session_id.is_some(),
            permission_override: preset.map(|value| {
                json!({
                    "permissionModeConfigId": DSH_LAUNCH_PERMISSION,
                    "permissionMode": value,
                })
            }),
        })
    }

    async fn permission_options(
        &self,
        launch: &AcpLaunch,
        ctx: &RuntimeContext,
        composer: &AcpComposerState,
    ) -> Option<Value> {
        if composer.mode().is_some() {
            return None;
        }
        selector(launch, ctx).await
    }

    fn option_may_be_absent(&self, config_id: &str) -> bool {
        config_id == "mode"
    }

    fn normalize_config_options(&self, options: Vec<Value>) -> Vec<Value> {
        options
            .into_iter()
            .filter(|option| option["id"] != DSH_LAUNCH_PERMISSION)
            .collect()
    }

    fn model_identity(&self, value: &str) -> Option<(String, String)> {
        serde_json::from_str::<[String; 2]>(value)
            .ok()
            .map(|[provider, model]| (provider, model))
    }

    async fn prepare_catalog(
        &self,
        ctx: &RuntimeContext,
        probe_dir: &Path,
    ) -> Result<CatalogLaunch> {
        let binary = crate::runtime_env::configured_binary(&ctx.runtime_env)
            .or_else(dsh_binary)
            .context("没有找到 dsh CLI")?;
        let (source, agent_home) = match std::env::var_os("AGENTA_DSH_HOME") {
            Some(path) => (PathBuf::from(&path), PathBuf::from(path)),
            None => (
                dsh_source_home(&ctx.agenta_home),
                ctx.agenta_home.join("runtimes/dsh").join(&ctx.agent.id),
            ),
        };
        let target = probe_dir.join("dsh");
        populate_dsh_home(&source, &target, Some(&agent_home)).await?;
        let mut launch = dsh_command(&binary, &target);
        apply_runtime_env(&mut launch, RuntimeKind::Dsh, &ctx.runtime_env);
        if ctx.agent.skill_isolation {
            add_dsh_skill_patch(ctx, &mut launch, probe_dir.join("dsh-skills")).await?;
        }
        Ok(CatalogLaunch {
            launch,
            native: false,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PROFILE_FIXTURE: &str = r#"#!/bin/sh
if [ -n "${DSH_TEST_COUNT:-}" ]; then
  printf 'call\n' >> "$DSH_TEST_COUNT"
fi
case " $* " in
  *" --dump-config "*) ;;
  *) exit 1 ;;
esac
if [ -n "${DSH_TEST_SLEEP:-}" ]; then
  sleep "$DSH_TEST_SLEEP"
fi
if [ -n "${DSH_TEST_FAIL_ONCE:-}" ] && [ ! -f "$DSH_TEST_FAIL_ONCE" ]; then
  : > "$DSH_TEST_FAIL_ONCE"
  exit 1
fi
preset="${DSH_TEST_FALLBACK_PRESET:-__FALLBACK__}"
if [ -n "${DSH_TEST_BAD_OUTPUT:-}" ] && [ ! -f "$DSH_TEST_BAD_OUTPUT" ]; then
  : > "$DSH_TEST_BAD_OUTPUT"
  printf '%s\n' '- id: other' '  name: "unrelated"'
  exit 0
fi
if [ -n "${DSH_HOME:-}" ] && [ -f "$DSH_HOME/profiles/acp/cordis.patch.yml" ]; then
  preset=$(cat "$DSH_HOME/profiles/acp/cordis.patch.yml")
fi
if [ -n "${DSH_TEST_ENV_PRESET:-}" ]; then
  preset="$DSH_TEST_ENV_PRESET"
fi
previous=""
for argument in "$@"; do
  if [ "$previous" = "--preset-name" ]; then
    preset="$argument"
  fi
  previous="$argument"
done
printf '%s\n' '- id: permission' '  name: "@deepseek-ai/dsh-permission-presets"' '  config:' '    presets:'
printf '      %s: {sandbox: read-only, approval: ask}\n' "$preset"
"#;

    struct TempRoot(PathBuf);

    impl TempRoot {
        fn new(name: &str) -> Self {
            let path = std::env::temp_dir().join(format!("agenta-{name}-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&path).expect("create temp root");
            Self(path)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempRoot {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn profile_fixture(fallback: &str) -> String {
        PROFILE_FIXTURE.replace("__FALLBACK__", fallback)
    }

    fn write_executable(path: &Path, body: &str) -> Result<()> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(path, body)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755))?;
        }
        Ok(())
    }

    fn profile_launch(
        program: &Path,
        home: &Path,
        args: &[&str],
        env: &[(&str, String)],
    ) -> AcpLaunch {
        let mut vars = vec![("DSH_HOME".to_string(), home.to_string_lossy().into_owned())];
        vars.extend(
            env.iter()
                .map(|(key, value)| ((*key).to_string(), value.clone())),
        );
        AcpLaunch {
            unset_env: &[],
            program: program.to_string_lossy().into_owned(),
            args: args.iter().map(|arg| (*arg).to_string()).collect(),
            env: vars,
            label: "DSH profile test".into(),
        }
    }

    fn invocation_lines(path: &Path) -> usize {
        std::fs::read_to_string(path)
            .map(|text| text.lines().count())
            .unwrap_or(0)
    }

    fn expect_preset(profile: Option<Value>, name: &str) {
        let profile = profile.expect("profile presets");
        assert!(
            profile.get(name).is_some(),
            "missing preset {name}: {profile}"
        );
        assert_eq!(
            profile.as_object().map(Map::len),
            Some(1),
            "unexpected presets: {profile}"
        );
    }

    fn force_new_mtime(path: &Path) -> Result<()> {
        let file = std::fs::File::options().write(true).open(path)?;
        file.set_modified(std::time::SystemTime::now() + std::time::Duration::from_secs(5))?;
        Ok(())
    }

    #[tokio::test]
    async fn profile_caches_successes_and_single_flights_concurrent_requests() -> Result<()> {
        let root = TempRoot::new("dsh-profile-cache");
        let script = root.path().join("dsh");
        let home = root.path().join("home");
        tokio::fs::create_dir_all(&home).await?;
        let count = root.path().join("calls");
        let count_env = count.to_string_lossy().into_owned();
        write_executable(&script, &profile_fixture("workspace-write"))?;

        let launch = profile_launch(
            &script,
            &home,
            &["--profile", "acp"],
            &[("DSH_TEST_COUNT", count_env.clone())],
        );
        expect_preset(profile(&launch).await, "workspace-write");
        expect_preset(profile(&launch).await, "workspace-write");
        assert_eq!(invocation_lines(&count), 1);

        let slow = profile_launch(
            &script,
            &home,
            &["--profile", "acp"],
            &[
                ("DSH_TEST_COUNT", count_env),
                ("DSH_TEST_SLEEP", "0.2".into()),
            ],
        );
        let (first, second) = tokio::join!(profile(&slow), profile(&slow));
        expect_preset(first, "workspace-write");
        expect_preset(second, "workspace-write");
        assert_eq!(invocation_lines(&count), 2);
        Ok(())
    }

    #[tokio::test]
    async fn profile_reprobes_when_binary_fingerprint_changes() -> Result<()> {
        let root = TempRoot::new("dsh-profile-binary");
        let script = root.path().join("dsh");
        let home = root.path().join("home");
        tokio::fs::create_dir_all(&home).await?;
        let count = root.path().join("calls");
        let env = [("DSH_TEST_COUNT", count.to_string_lossy().into_owned())];
        write_executable(&script, &profile_fixture("preset-one"))?;
        let launch = profile_launch(&script, &home, &["--profile", "acp"], &env);
        expect_preset(profile(&launch).await, "preset-one");
        expect_preset(profile(&launch).await, "preset-one");
        assert_eq!(invocation_lines(&count), 1);

        write_executable(&script, &profile_fixture("preset-two"))?;
        force_new_mtime(&script)?;
        expect_preset(profile(&launch).await, "preset-two");
        assert_eq!(invocation_lines(&count), 2);
        Ok(())
    }

    #[tokio::test]
    async fn profile_separates_homes_and_invalidates_cordis_patch_changes() -> Result<()> {
        let root = TempRoot::new("dsh-profile-config");
        let script = root.path().join("dsh");
        let home_a = root.path().join("home-a");
        let home_b = root.path().join("home-b");
        tokio::fs::create_dir_all(home_a.join("profiles/acp")).await?;
        tokio::fs::create_dir_all(home_b.join("profiles/acp")).await?;
        let count = root.path().join("calls");
        let env = [("DSH_TEST_COUNT", count.to_string_lossy().into_owned())];
        write_executable(&script, &profile_fixture("workspace-write"))?;
        let patch_a = home_a.join("profiles/acp/cordis.patch.yml");
        let patch_b = home_b.join("profiles/acp/cordis.patch.yml");
        tokio::fs::write(&patch_a, "preset-home-a\n").await?;
        tokio::fs::write(&patch_b, "preset-home-b\n").await?;

        let launch_a = profile_launch(&script, &home_a, &["--profile", "acp"], &env);
        let launch_b = profile_launch(&script, &home_b, &["--profile", "acp"], &env);
        expect_preset(profile(&launch_a).await, "preset-home-a");
        expect_preset(profile(&launch_b).await, "preset-home-b");
        assert_eq!(invocation_lines(&count), 2);

        tokio::fs::write(&patch_a, "preset-home-a2\n").await?;
        force_new_mtime(&patch_a)?;
        expect_preset(profile(&launch_a).await, "preset-home-a2");
        assert_eq!(invocation_lines(&count), 3);
        expect_preset(profile(&launch_b).await, "preset-home-b");
        assert_eq!(invocation_lines(&count), 3);
        Ok(())
    }

    #[tokio::test]
    async fn profile_does_not_mix_launch_environments() -> Result<()> {
        let root = TempRoot::new("dsh-profile-env");
        let script = root.path().join("dsh");
        let home = root.path().join("home");
        tokio::fs::create_dir_all(&home).await?;
        let count = root.path().join("calls");
        let base_env = [("DSH_TEST_COUNT", count.to_string_lossy().into_owned())];
        write_executable(&script, &profile_fixture("workspace-write"))?;
        let launch_a = profile_launch(&script, &home, &["--profile", "acp"], &base_env);
        let mut env_b = base_env.to_vec();
        env_b.push(("DSH_TEST_ENV_PRESET", "preset-env".into()));
        let launch_b = profile_launch(&script, &home, &["--profile", "acp"], &env_b);
        expect_preset(profile(&launch_a).await, "workspace-write");
        expect_preset(profile(&launch_b).await, "preset-env");
        expect_preset(profile(&launch_a).await, "workspace-write");
        assert_eq!(invocation_lines(&count), 2);
        Ok(())
    }

    #[tokio::test]
    async fn profile_separates_args_and_reuses_normalized_patch_content() -> Result<()> {
        let root = TempRoot::new("dsh-profile-args");
        let script = root.path().join("dsh");
        let home = root.path().join("home");
        tokio::fs::create_dir_all(&home).await?;
        let count = root.path().join("calls");
        let env = [("DSH_TEST_COUNT", count.to_string_lossy().into_owned())];
        write_executable(&script, &profile_fixture("workspace-write"))?;
        let first = profile_launch(
            &script,
            &home,
            &["--profile", "acp", "--preset-name", "arg-one"],
            &env,
        );
        let second = profile_launch(
            &script,
            &home,
            &["--profile", "acp", "--preset-name", "arg-two"],
            &env,
        );
        expect_preset(profile(&first).await, "arg-one");
        expect_preset(profile(&second).await, "arg-two");
        expect_preset(profile(&first).await, "arg-one");
        assert_eq!(invocation_lines(&count), 2);

        let session_a = root.path().join("session-a");
        let session_b = root.path().join("session-b");
        tokio::fs::create_dir_all(&session_a).await?;
        tokio::fs::create_dir_all(&session_b).await?;
        let patch_a = session_a.join("agenta-skills.yml");
        let patch_b = session_b.join("agenta-skills.yml");
        let patch_body = |dir: &Path| {
            format!(
                "[{{\"id\":\"skill-filesystem\",\"config\":{{\"dshHome\":\"{}\",\"agentsHome\":\"{}/empty\",\"customSkillDirs\":[]}}}}]",
                dir.display(),
                dir.display()
            )
        };
        tokio::fs::write(&patch_a, patch_body(&session_a)).await?;
        tokio::fs::write(&patch_b, patch_body(&session_b)).await?;
        let launch_a = profile_launch(
            &script,
            &home,
            &[
                "--profile",
                "acp",
                "--patch",
                patch_a.to_str().expect("patch path"),
            ],
            &env,
        );
        let launch_b = profile_launch(
            &script,
            &home,
            &[
                "--profile",
                "acp",
                "--patch",
                patch_b.to_str().expect("patch path"),
            ],
            &env,
        );
        expect_preset(profile(&launch_a).await, "workspace-write");
        expect_preset(profile(&launch_b).await, "workspace-write");
        assert_eq!(invocation_lines(&count), 3);

        tokio::fs::write(
            &patch_b,
            patch_body(&session_b).replace("skill-filesystem", "skill-filesystem-2"),
        )
        .await?;
        expect_preset(profile(&launch_b).await, "workspace-write");
        assert_eq!(invocation_lines(&count), 4);
        Ok(())
    }

    #[tokio::test]
    async fn profile_does_not_cache_failures_or_unparsable_output() -> Result<()> {
        let root = TempRoot::new("dsh-profile-failure");
        let script = root.path().join("dsh");
        let home = root.path().join("home");
        tokio::fs::create_dir_all(&home).await?;
        let count = root.path().join("calls");
        let count_env = count.to_string_lossy().into_owned();
        let fail_once = root.path().join("fail-once");
        write_executable(&script, &profile_fixture("workspace-write"))?;
        let launch = profile_launch(
            &script,
            &home,
            &["--profile", "acp"],
            &[
                ("DSH_TEST_COUNT", count_env.clone()),
                (
                    "DSH_TEST_FAIL_ONCE",
                    fail_once.to_string_lossy().into_owned(),
                ),
            ],
        );
        assert!(profile(&launch).await.is_none());
        expect_preset(profile(&launch).await, "workspace-write");
        expect_preset(profile(&launch).await, "workspace-write");
        assert_eq!(invocation_lines(&count), 2);

        let bad_once = root.path().join("bad-once");
        let launch_bad = profile_launch(
            &script,
            &home,
            &["--profile", "acp"],
            &[
                ("DSH_TEST_COUNT", count_env),
                (
                    "DSH_TEST_BAD_OUTPUT",
                    bad_once.to_string_lossy().into_owned(),
                ),
            ],
        );
        assert!(profile(&launch_bad).await.is_none());
        expect_preset(profile(&launch_bad).await, "workspace-write");
        expect_preset(profile(&launch_bad).await, "workspace-write");
        assert_eq!(invocation_lines(&count), 4);
        Ok(())
    }

    #[tokio::test]
    async fn dsh_home_copy_keeps_mtime_when_content_is_unchanged() -> Result<()> {
        let root = TempRoot::new("dsh-copy-idempotent");
        let source = root.path().join("source.yml");
        let target = root.path().join("nested/target.yml");
        tokio::fs::write(&source, "same\n").await?;
        copy_if_exists(&source, &target).await?;
        force_new_mtime(&target)?;
        let before = dsh_file_mtime_ns(&target);
        copy_if_exists(&source, &target).await?;
        assert_eq!(dsh_file_mtime_ns(&target), before);
        tokio::fs::write(&source, "changed\n").await?;
        copy_if_exists(&source, &target).await?;
        assert_eq!(tokio::fs::read_to_string(&target).await?, "changed\n");
        Ok(())
    }
}
