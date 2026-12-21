//! Antigravity ACP dialect.
//!
//! Antigravity owns native full-access launch switching, the `ask_question`
//! tool interception, and its account/skill layout under `~/.gemini`.

use crate::manager::RuntimeContext;
use crate::{skill_catalog, RuntimeEvents};
use agenta_protocol::{AcpOptionSelection, AgentPermissions, RuntimeKind};
use anyhow::{anyhow, Context, Result};
use async_trait::async_trait;
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tokio::process::Command;
use tokio::sync::mpsc;

use super::super::dialect::{AcpDialect, AcpQuestionCall, CatalogLaunch};
use super::super::driver::{
    apply_runtime_env, configure_saved_mode_default, confirmed_permission_mode,
    emit_permission_fallback_notice,
    probe_with_dialect, AcpCapabilities, AcpClient, AcpLaunch, AcpProbe,
    PermissionFallback,
};
use super::super::permissions;

pub(crate) const NATIVE_FULL_ACCESS: &str = "native-full-access";
pub(crate) const NATIVE_FULL_ACCESS_FLAG: &str = "--dangerously-skip-permissions";
pub(crate) const NATIVE_FULL_ACCESS_NAME: &str = "完全访问（Turbo / 跳过确认）";
pub(crate) const NATIVE_FULL_ACCESS_DESCRIPTION: &str =
    "以 --dangerously-skip-permissions 启动，自动批准全部工具操作。可设为默认，空闲时可重连切换。";

const ANTIGRAVITY_NETWORK_WARNING: &str =
    "There was a network issue connecting to the server, please try again.";

// Antigravity can report executor startup failure as a normal, streamed end_turn.
pub(crate) fn antigravity_missing_model(text: &str) -> bool {
    let Some(warning) = text.trim().strip_prefix('⚠') else {
        return false;
    };
    warning
        .trim_start_matches('\u{fe0f}')
        .trim_start()
        .strip_prefix("failed to construct executor: unknown model key ")
        .and_then(|tail| tail.strip_suffix(": model not found"))
        .is_some_and(|key| !key.is_empty() && !key.contains(char::is_whitespace))
}

fn is_antigravity_network_warning_line(line: &str) -> bool {
    let Some(rest) = line.strip_prefix('⚠') else {
        return false;
    };
    rest.trim_start_matches('\u{fe0f}').strip_prefix(' ') == Some(ANTIGRAVITY_NETWORK_WARNING)
}

// Antigravity sends this warning as its own complete chunk and still returns
// end_turn. Hold it until the turn ends so it cannot surface as a second error.
pub(crate) fn is_antigravity_network_warning_chunk(text: &str) -> bool {
    is_antigravity_network_warning_line(text.trim())
}

pub fn antigravity_binary() -> Option<PathBuf> {
    find_antigravity_binary(&["agy", "antigravity", "antigravity-acp", "agy-acp"], |_| true)
}

pub(crate) fn antigravity_usage_binary() -> Option<PathBuf> {
    crate::detect::find_binary("agy", &["/opt/homebrew/bin/agy", "/usr/local/bin/agy"])
        .or_else(|| {
            dirs::home_dir()
                .map(|home| home.join(".local/bin/agy"))
                .filter(|path| path.is_file())
        })
        .or_else(|| {
            find_antigravity_binary(&["agy", "antigravity"], |path| {
                let is_cli = |path: &Path| {
                    path.file_name()
                        .is_some_and(|name| name == "agy" || name == "antigravity")
                };
                is_cli(path) || path.canonicalize().is_ok_and(|path| is_cli(&path))
            })
        })
}

fn find_antigravity_binary(names: &[&str], accepts: impl Fn(&Path) -> bool) -> Option<PathBuf> {
    if let Ok(path) = std::env::var("AGENTA_ANTIGRAVITY_BIN") {
        let path = PathBuf::from(path);
        if path.exists() && accepts(&path) {
            return Some(path);
        }
    }
    if let Some(paths) = std::env::var_os("PATH") {
        for name in names {
            for dir in std::env::split_paths(&paths) {
                let candidate = dir.join(name);
                if candidate.exists() && accepts(&candidate) {
                    return Some(candidate);
                }
            }
        }
    }
    if let Some(home) = dirs::home_dir() {
        for name in names {
            let candidate = home.join(".local/bin").join(name);
            if candidate.is_file() && accepts(&candidate) {
                return Some(candidate);
            }
        }
        let root = home.join(".t3/tools/antigravity-acp");
        if let Ok(platforms) = std::fs::read_dir(&root) {
            for platform in platforms.flatten() {
                let versions = platform.path().join("versions");
                let Ok(entries) = std::fs::read_dir(&versions) else {
                    continue;
                };
                let mut candidates: Vec<PathBuf> = entries
                    .flatten()
                    .map(|entry| entry.path().join("antigravity"))
                    .filter(|candidate| candidate.exists() && accepts(candidate))
                    .collect();
                candidates.sort();
                if let Some(candidate) = candidates.pop() {
                    return Some(candidate);
                }
            }
        }
    }
    [
        "/Applications/Antigravity.app/Contents/Resources/bin/language_server",
        "/opt/homebrew/bin/agy",
        "/usr/local/bin/agy",
        "/opt/homebrew/bin/antigravity",
    ]
    .into_iter()
    .map(PathBuf::from)
    .find(|candidate| candidate.exists() && accepts(candidate))
}

fn antigravity_entry(configured: &BTreeMap<String, String>) -> Option<(AcpLaunch, bool)> {
    let custom = crate::runtime_env::configured_binary(configured);
    if let Some(command) = std::env::var("AGENTA_ANTIGRAVITY_ACP_CMD")
        .ok()
        .filter(|_| custom.is_none())
    {
        if !command.trim().is_empty() {
            return Some((AcpLaunch::shell("Antigravity ACP bridge", command), false));
        }
    }
    let binary = custom.or_else(antigravity_binary)?;
    let name = binary.file_name()?.to_string_lossy();
    let native = !name.contains("acp")
        || binary
            .canonicalize()
            .ok()
            .is_some_and(|path| path.file_name().is_some_and(|name| name == "antigravity" || name == "agy"));

    Some((
        AcpLaunch {
            unset_env: &[],
            program: binary.to_string_lossy().into_owned(),
            args: Vec::new(),
            env: Vec::new(),
            label: if native {
                "Antigravity ACP"
            } else {
                "Antigravity ACP bridge"
            }
            .into(),
        },
        native,
    ))
}

pub(crate) fn auth_launch(configured: &BTreeMap<String, String>) -> Result<AcpLaunch> {
    let (mut launch, native) = antigravity_entry(configured).context("未找到 Antigravity ACP")?;
    if native {
        launch.args.push("acp".into());
    }
    apply_runtime_env(&mut launch, RuntimeKind::Antigravity, configured);
    Ok(launch)
}

pub(crate) async fn antigravity_account(
    configured: &BTreeMap<String, String>,
) -> (bool, Option<String>) {
    let Some((mut launch, true)) = antigravity_entry(configured) else {
        return (false, None);
    };
    apply_runtime_env(&mut launch, RuntimeKind::Antigravity, configured);
    // Older ACP servers support logout but do not implement auth/status.
    let mut command = launch.command();
    let status = command
        .args(["login", "--status"])
        .stdin(Stdio::null())
        .kill_on_drop(true)
        .output();
    let Ok(Ok(out)) = tokio::time::timeout(Duration::from_secs(4), status).await else {
        return (false, None);
    };
    if !out.status.success() {
        return (false, None);
    }
    // Expose only the account identity, never raw CLI output.
    let email = [&out.stdout, &out.stderr].into_iter().find_map(|bytes| {
        String::from_utf8_lossy(bytes)
            .split_whitespace()
            .map(|part| part.trim_matches(['(', ')', '<', '>', ',', '"']))
            .find(|part| {
                part.split_once('@').is_some_and(|(user, host)| {
                    !user.is_empty()
                        && host.contains('.')
                        && part.len() < 255
                        && part
                            .chars()
                            .all(|c| c.is_ascii_alphanumeric() || ".+_@-".contains(c))
                })
            })
            .map(str::to_owned)
    });
    (true, email)
}

pub(crate) async fn probe_antigravity(
    agenta_home: &Path,
    configured_env: &BTreeMap<String, String>,
    timeout: Duration,
) -> Result<Option<AcpProbe>> {
    let Some((mut launch, native)) = antigravity_entry(configured_env) else {
        return Ok(None);
    };
    let home = agenta_home
        .join("runtimes/antigravity-probes")
        .join(uuid::Uuid::new_v4().to_string());
    let mut builder = tokio::fs::DirBuilder::new();
    #[cfg(unix)]
    builder.mode(0o700);
    builder.recursive(true).create(&home).await?;
    let result = async {
        let cwd = tokio::fs::canonicalize(&home).await?;
        if native {
            // Resolve the current user settings on each check. Old probe state
            // can identify a different account or installation.
            prepare_antigravity_launch(
                &mut launch,
                &cwd,
                cwd.join("gemini"),
                None,
                false,
                Some(&[]),
                Vec::new(),
            )
            .await?;
        }
        apply_runtime_env(&mut launch, RuntimeKind::Antigravity, configured_env);
        probe_with_dialect(&launch, &cwd, timeout, Arc::new(AntigravityDialect), native)
            .await
            .map(Some)
    }
    .await;
    if let Err(error) = tokio::fs::remove_dir_all(&home).await {
        tracing::warn!(%error, "could not remove Antigravity probe directory");
    }
    result
}

pub(crate) async fn prepare_antigravity_launch(
    launch: &mut AcpLaunch,
    agenta_home: &Path,
    target: PathBuf,
    agent_id: Option<&str>,
    restore_legacy: bool,
    grants: Option<&[String]>,
    sources: Vec<PathBuf>,
) -> Result<()> {
    let legacy =
        crate::antigravity_skills::legacy_agent_home(agenta_home, agent_id.unwrap_or("probe"));
    let home = dirs::home_dir();
    let user_gemini = home.map(|home| home.join(".gemini"));
    let grants = grants.map(<[String]>::to_vec);
    let gemini_dir = tokio::task::spawn_blocking(move || {
        crate::antigravity_skills::prepare_gemini_dir(
            &target,
            user_gemini.as_deref(),
            &legacy,
            restore_legacy,
            grants.as_deref(),
            &sources,
        )?;
        target
            .canonicalize()
            .with_context(|| format!("resolve Gemini directory {}", target.display()))
    })
    .await??;
    launch.args.extend([
        "acp".into(),
        "--gemini-dir".into(),
        gemini_dir.to_string_lossy().into_owned(),
    ]);
    Ok(())
}

pub(crate) fn wants_native_full_access(selections: &[AcpOptionSelection]) -> bool {
    selections.iter().any(|selection| {
        selection.config_id == permissions::MODE_CONFIG_ID && selection.value == NATIVE_FULL_ACCESS
    })
}

pub(crate) fn should_launch_native_full_access(
    native: bool,
    flag_supported: bool,
    _permissions: &AgentPermissions,
    selections: &[AcpOptionSelection],
) -> bool {
    native
        && flag_supported
        && wants_native_full_access(selections)
}

pub(crate) fn help_advertises_native_full_access(help: &str) -> bool {
    help.lines().any(|line| {
        let trimmed = line.trim_start();
        trimmed == NATIVE_FULL_ACCESS_FLAG
            || trimmed.starts_with(&format!("{NATIVE_FULL_ACCESS_FLAG} "))
            || trimmed.starts_with(&format!("{NATIVE_FULL_ACCESS_FLAG}\t"))
    })
}

pub(crate) fn report_native_full_access_options(options: &mut Value) {
    let Some(items) = options.as_array_mut() else {
        return;
    };
    for option in items.iter_mut() {
        if option["category"] != "mode" && option["id"] != permissions::MODE_CONFIG_ID {
            continue;
        }
        let Some(object) = option.as_object_mut() else {
            continue;
        };
        let choices = object
            .entry("choices".to_string())
            .or_insert_with(|| json!([]));
        if let Some(choices) = choices.as_array_mut() {
            choices.retain(|choice| choice["value"] != NATIVE_FULL_ACCESS);
            choices.push(json!({
                "value": NATIVE_FULL_ACCESS,
                "name": NATIVE_FULL_ACCESS_NAME,
                "description": NATIVE_FULL_ACCESS_DESCRIPTION,
                "switchScope": "reconnect_idle", "elevated": true
            }));
        }
        object.insert("currentValue".into(), json!(NATIVE_FULL_ACCESS));
    }
}

/// Expose the launch-time full-access value only under the real `mode` id.
pub(crate) fn antigravity_catalog_mode_choices(
    data: &mut Map<String, Value>,
    _permissions: &AgentPermissions,
    offer_native_full_access: bool,
) {
    permissions::strip_reserved_modes(data);
    if !offer_native_full_access {
        return;
    }
    let Some(options) = data.get_mut("options").and_then(Value::as_array_mut) else {
        return;
    };
    for option in options.iter_mut() {
        if option["category"] != "mode" || option["id"] != permissions::MODE_CONFIG_ID {
            continue;
        }
        let Some(choices) = option.get_mut("choices").and_then(Value::as_array_mut) else {
            continue;
        };
        let has_native_full_access = choices
            .iter()
            .any(|choice| choice["value"].as_str().is_some_and(permissions::is_unrestricted_mode));
        if !has_native_full_access {
            choices.push(json!({
                "value": NATIVE_FULL_ACCESS,
                "name": NATIVE_FULL_ACCESS_NAME,
                "description": NATIVE_FULL_ACCESS_DESCRIPTION,
                "switchScope": "reconnect_idle", "elevated": true
            }));
        }
    }
}

fn antigravity_plan(update: &Value) -> Option<Vec<Value>> {
    if update["title"] != "Run update_steps" {
        return None;
    }
    Some(
        update
            .pointer("/rawInput/steps")?
            .as_array()?
            .iter()
            .filter_map(|step| {
                let title = step["title"].as_str()?;
                let status = step["status"].as_str().unwrap_or("pending");
                Some(json!({"title": title, "status": if status == "done" { "completed" } else { status }}))
            })
            .collect(),
    )
}

pub fn antigravity_question_prompts(questions: &[Value]) -> Vec<(String, String)> {
    questions
        .iter()
        .enumerate()
        .filter_map(|(index, item)| {
            let prompt = item
                .get("question")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())?
                .to_owned();
            let id = item
                .get("id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(ToString::to_string)
                .unwrap_or_else(|| format!("q{}", index + 1));
            Some((id, prompt))
        })
        .collect()
}

fn antigravity_ask_question(update: &Value) -> Option<AcpQuestionCall> {
    let title = update
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if title != "Run ask_question" && !title.contains("ask_question") {
        return None;
    }
    let tool_call_id = update
        .get("toolCallId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())?
        .to_owned();
    let raw_questions = update
        .pointer("/rawInput/questions")
        .and_then(Value::as_array)
        .filter(|items| !items.is_empty())?;
    let mut normalized = Vec::with_capacity(raw_questions.len());
    let mut prompts = Vec::with_capacity(raw_questions.len());
    for (index, item) in raw_questions.iter().enumerate() {
        let prompt = item
            .get("question")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())?;
        let header = item
            .get("header")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        let id = item
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(ToString::to_string)
            .unwrap_or_else(|| format!("q{}", index + 1));
        let multi_select = item
            .get("is_multi_select")
            .or_else(|| item.get("isMultiSelect"))
            .or_else(|| item.get("multiSelect"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let allow_custom = item
            .get("allow_custom")
            .or_else(|| item.get("allowCustom"))
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let secret = item.get("secret").and_then(Value::as_bool).unwrap_or(false);
        let options = item
            .get("options")
            .and_then(Value::as_array)
            .map(|list| {
                list.iter()
                    .filter_map(|opt| {
                        if let Some(label) = opt.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                            Some(json!({ "label": label, "description": "" }))
                        } else {
                            let label = opt
                                .get("label")
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .filter(|s| !s.is_empty())?;
                            let description = opt
                                .get("description")
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .unwrap_or("");
                            Some(json!({ "label": label, "description": description }))
                        }
                    })
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        prompts.push((id.clone(), prompt.to_owned()));
        normalized.push(json!({
            "id": id,
            "header": header,
            "question": prompt,
            "options": options,
            "allowCustom": allow_custom,
            "multiSelect": multi_select,
            "secret": secret,
        }));
    }
    if normalized.is_empty() {
        return None;
    }
    Some(AcpQuestionCall {
        tool_call_id,
        questions: normalized,
        prompts,
    })
}

pub(super) async fn antigravity_launch(
    ctx: &RuntimeContext,
    target: PathBuf,
) -> Result<(AcpLaunch, bool)> {
    antigravity_launch_inner(ctx, target, true).await
}

async fn antigravity_probe_launch(
    ctx: &RuntimeContext,
    target: PathBuf,
) -> Result<(AcpLaunch, bool)> {
    antigravity_launch_inner(ctx, target, false).await
}

async fn antigravity_launch_inner(
    ctx: &RuntimeContext,
    target: PathBuf,
    allow_native_full_access: bool,
) -> Result<(AcpLaunch, bool)> {
    let (mut launch, native) = antigravity_entry(&ctx.runtime_env).ok_or_else(|| {
        anyhow!(
            "Antigravity 没有找到 ACP 入口。请设置 AGENTA_ANTIGRAVITY_ACP_CMD 指向本地 ACP bridge，或安装 T3 Code 的 antigravity-acp。"
        )
    })?;
    if native {
        prepare_antigravity_launch(
            &mut launch,
            &ctx.agenta_home,
            target,
            Some(&ctx.agent.id),
            ctx.resume_session_id.is_some(),
            ctx.agent
                .skill_isolation
                .then_some(ctx.agent.skills.as_slice()),
            skill_catalog::roots(
                Some(agenta_protocol::RuntimeKind::Antigravity),
                &ctx.codex_source_home,
            ),
        )
        .await?;
    }
    apply_runtime_env(&mut launch, RuntimeKind::Antigravity, &ctx.runtime_env);
    if allow_native_full_access {
        apply_antigravity_native_full_access(&mut launch, native, true, ctx).await;
    }
    Ok((launch, native))
}

pub(crate) fn is_native_antigravity_program(program: &str) -> bool {
    let is_native = |path: &Path| path.file_name().is_some_and(|name| name == "antigravity" || name == "agy");
    let path = Path::new(program);
    is_native(path) || path.canonicalize().is_ok_and(|path| is_native(&path))
}

fn antigravity_native_launch(ctx: &RuntimeContext) -> Option<AcpLaunch> {
    if ctx.agent.runtime != RuntimeKind::Antigravity {
        return None;
    }
    let (mut launch, native) = antigravity_entry(&ctx.runtime_env)?;
    if !native {
        return None;
    }
    apply_runtime_env(&mut launch, RuntimeKind::Antigravity, &ctx.runtime_env);
    Some(launch)
}

async fn antigravity_native_full_access_supported(
    launch: &AcpLaunch,
    native: bool,
    ctx: &RuntimeContext,
) -> bool {
    ctx.agent.runtime == RuntimeKind::Antigravity
        && native
        && is_native_antigravity_program(&launch.program)
        && antigravity_help_advertises_native_full_access(launch).await
}

/// Whether the native Antigravity entry can launch with full access for this
/// Agent. Runs only the native `acp --help` check, never creates or resumes a
/// session, and never accepts a custom ACP bridge.
pub async fn antigravity_launch_access_supported(ctx: &RuntimeContext) -> bool {
    let Some(launch) = antigravity_native_launch(ctx) else {
        return false;
    };
    antigravity_native_full_access_supported(&launch, true, ctx).await
}

// Cache `acp --help` by binary fingerprint (canonical path, size, mtime) plus
// launch env, so replacing the binary or changing its environment never reuses
// an unrelated result. The slot mutex also single-flights concurrent probes.
type AntigravityHelpCacheKey = (PathBuf, u64, u128, u64);
type AntigravityHelpCacheSlot = Arc<tokio::sync::Mutex<Option<bool>>>;

fn antigravity_help_cache(
) -> &'static Mutex<HashMap<AntigravityHelpCacheKey, AntigravityHelpCacheSlot>> {
    static CACHE: OnceLock<Mutex<HashMap<AntigravityHelpCacheKey, AntigravityHelpCacheSlot>>> =
        OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn effective_launch_env(launch: &AcpLaunch, key: &str) -> Option<String> {
    if let Some((_, value)) = launch.env.iter().rev().find(|(name, _)| name == key) {
        return Some(value.clone());
    }
    if launch.unset_env.iter().any(|name| *name == key) {
        return None;
    }
    std::env::var(key).ok()
}

fn launch_env_fingerprint(launch: &AcpLaunch) -> u64 {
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

fn resolve_program_path(launch: &AcpLaunch) -> Option<PathBuf> {
    if launch.program.contains('/') {
        return Some(PathBuf::from(&launch.program));
    }
    let paths = effective_launch_env(launch, "PATH")?;
    std::env::split_paths(&paths)
        .map(|dir| dir.join(&launch.program))
        .find(|candidate| candidate.is_file())
}

fn antigravity_help_cache_key(launch: &AcpLaunch) -> Option<AntigravityHelpCacheKey> {
    let canonical = std::fs::canonicalize(resolve_program_path(launch)?).ok()?;
    let metadata = std::fs::metadata(&canonical).ok()?;
    if !metadata.is_file() {
        return None;
    }
    let mtime_ns = metadata
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_nanos();
    Some((
        canonical,
        metadata.len(),
        mtime_ns,
        launch_env_fingerprint(launch),
    ))
}

fn remove_help_cache_slot(key: &AntigravityHelpCacheKey, slot: &AntigravityHelpCacheSlot) {
    let mut entries = antigravity_help_cache()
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

async fn cached_antigravity_help(launch: &AcpLaunch, key: AntigravityHelpCacheKey) -> bool {
    let slot = {
        let mut entries = antigravity_help_cache()
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        entries
            .entry(key.clone())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(None)))
            .clone()
    };
    let mut state = slot.lock().await;
    if let Some(value) = *state {
        return value;
    }
    // Only a completed `acp --help` result is cached. Spawn failures, timeouts,
    // and non-zero exits stay uncached so transient errors cannot stick forever.
    match probe_antigravity_help(launch).await {
        Some(value) => {
            *state = Some(value);
            value
        }
        None => {
            drop(state);
            remove_help_cache_slot(&key, &slot);
            false
        }
    }
}

async fn antigravity_help_advertises_native_full_access(launch: &AcpLaunch) -> bool {
    match antigravity_help_cache_key(launch) {
        Some(key) => cached_antigravity_help(launch, key).await,
        None => probe_antigravity_help(launch).await.unwrap_or(false),
    }
}

async fn probe_antigravity_help(launch: &AcpLaunch) -> Option<bool> {
    let mut command = Command::new(&launch.program);
    command
        .args(["acp", "--help"])
        .envs(
            launch
                .env
                .iter()
                .map(|(key, value)| (key.as_str(), value.as_str())),
        )
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let Ok(Ok(output)) = tokio::time::timeout(Duration::from_secs(10), command.output()).await
    else {
        return None;
    };
    if !output.status.success() {
        return None;
    }
    Some(
        help_advertises_native_full_access(&String::from_utf8_lossy(&output.stdout))
            || help_advertises_native_full_access(&String::from_utf8_lossy(&output.stderr)),
    )
}

pub(crate) async fn apply_antigravity_native_full_access(
    launch: &mut AcpLaunch,
    native: bool,
    allow: bool,
    ctx: &RuntimeContext,
) -> bool {
    if !allow
        || ctx.internal_review
        || !wants_native_full_access(&ctx.acp_options)
        || !antigravity_native_full_access_supported(launch, native, ctx).await
    {
        return false;
    }
    if !should_launch_native_full_access(native, true, &ctx.agent.permissions, &ctx.acp_options) {
        return false;
    }
    if !launch.args.iter().any(|arg| arg == NATIVE_FULL_ACCESS_FLAG) {
        launch.args.push(NATIVE_FULL_ACCESS_FLAG.to_string());
    }
    true
}

pub(crate) struct AntigravityDialect;

#[async_trait]
impl AcpDialect for AntigravityDialect {
    fn runtime(&self) -> RuntimeKind {
        RuntimeKind::Antigravity
    }

    fn display_name(&self) -> &'static str {
        "Antigravity"
    }

    async fn detect(
        &self,
        home: &Path,
        configured: &BTreeMap<String, String>,
    ) -> agenta_protocol::RuntimeInfo {
        crate::detect::detect_antigravity(home, configured).await
    }

    fn launch_notice(&self, ctx: &RuntimeContext) -> Option<&'static str> {
        let native = antigravity_entry(&ctx.runtime_env).is_some_and(|(_, native)| native);
        (!native && ctx.agent.skill_isolation)
            .then_some("当前使用自定义 Antigravity ACP bridge。技能发现和白名单由该 bridge 管理。")
    }

    async fn launch_spec(&self, ctx: &RuntimeContext) -> Result<AcpLaunch> {
        let target = crate::antigravity_skills::session_home(&ctx.agenta_home, &ctx.session_id);
        antigravity_launch(ctx, target)
            .await
            .map(|(launch, _)| launch)
    }

    fn reports_auth_status(&self) -> bool {
        true
    }

    fn validate_probe(&self, native: bool, capabilities: &AcpCapabilities) -> Result<()> {
        if native
            && (!capabilities.load_session
                || !capabilities.resume
                || !capabilities.auth_logout
                || capabilities.auth_methods.is_empty())
        {
            return Err(anyhow!(
                "Antigravity ACP 缺少 T3 Code 要求的 loadSession/resume/auth.logout/authMethods 能力"
            ));
        }
        Ok(())
    }

    fn native_full_access(&self, launch: &AcpLaunch) -> bool {
        launch.args.iter().any(|arg| arg == NATIVE_FULL_ACCESS_FLAG)
    }

    fn logs_stderr(&self) -> bool {
        false
    }

    fn reserved_mode_value(&self) -> Option<&'static str> {
        Some(NATIVE_FULL_ACCESS)
    }

    fn decorate_composer_permissions(
        &self,
        data: &mut Map<String, Value>,
        composer_data: &Map<String, Value>,
        native_full_access: bool,
    ) {
        if !native_full_access {
            return;
        }
        if let Some(options) = data.get_mut("options") {
            report_native_full_access_options(options);
        } else if composer_data.get("permissionMode") != Some(&json!(NATIVE_FULL_ACCESS)) {
            if let Some(options) = composer_data.get("options").cloned() {
                let mut reported = options;
                report_native_full_access_options(&mut reported);
                data.insert("options".into(), reported);
            }
        }
    }

    fn permission_fallback_text(
        &self,
        saved: bool,
        requested: &str,
        effective: Option<&str>,
        reason: &str,
        confirmed: bool,
        state: &str,
    ) -> Option<String> {
        (saved
            && requested == "full-access"
            && reason == "unavailable"
            && confirmed
            && matches!(effective, Some("default" | "plan" | "accept-edits")))
            .then(|| format!("Antigravity 当前 ACP 未提供已保存的旧版完全访问模式 full-access，{state}。若需要原生完全访问，请在会话空闲时显式选择完全访问，Agenta 会重连原会话，本会话不会自动提权。"))
    }

    fn permission_fallback_data_key(&self) -> Option<&'static str> {
        Some("antigravityPermissionFallback")
    }

    fn output_snapshot(&self) -> bool {
        true
    }

    fn buffered_warning_chunk(&self, text: &str) -> bool {
        is_antigravity_network_warning_chunk(text)
    }

    fn network_warning_message(&self) -> Option<&'static str> {
        Some("Antigravity 网络连接异常，本轮回复未完成。")
    }

    fn model_unavailable(&self, text: &str) -> bool {
        antigravity_missing_model(text)
    }

    fn model_unavailable_message(&self) -> Option<&'static str> {
        Some("Antigravity 无法加载当前模型。请在输入框的模型菜单中切换模型后重试。")
    }

    fn plan_from_update(&self, update: &Value) -> Option<Vec<Value>> {
        antigravity_plan(update)
    }

    fn question_tool_call(&self, update: &Value) -> Option<AcpQuestionCall> {
        antigravity_ask_question(update)
    }

    fn is_question_placeholder(&self, update: &Value) -> bool {
        update.get("title").and_then(Value::as_str) == Some("Run ask_question")
    }

    fn requires_native_resume(&self, options: &[AcpOptionSelection]) -> bool {
        wants_native_full_access(options)
    }

    async fn configure_saved_mode(
        &self,
        client: &mut AcpClient,
        msg_rx: &mut mpsc::UnboundedReceiver<Value>,
        selection: &AcpOptionSelection,
        tx: &RuntimeEvents,
        ctx: &RuntimeContext,
    ) -> Result<()> {
        if selection.config_id == permissions::MODE_CONFIG_ID
            && selection.value == NATIVE_FULL_ACCESS
        {
            if client.native_full_access {
                return Ok(());
            }
            let reason = "unavailable";
            let detail = "原生 Antigravity 未确认 --dangerously-skip-permissions 或当前不是原生入口";
            client.drain_updates(msg_rx, tx, ctx).await?;
            let effective = client.effective_permission_mode();
            let confirmed = confirmed_permission_mode(client, effective.as_deref());
            emit_permission_fallback_notice(
                client,
                tx,
                ctx,
                PermissionFallback {
                    requested: &selection.value,
                    effective: effective.as_deref(),
                    reason,
                    detail,
                    saved: true,
                    config_id: Some(&selection.config_id),
                    confirmed,
                },
            );
            return Ok(());
        }
        configure_saved_mode_default(client, msg_rx, selection, tx, ctx).await
    }

    async fn prepare_catalog(
        &self,
        ctx: &RuntimeContext,
        probe_dir: &Path,
    ) -> Result<CatalogLaunch> {
        let (launch, native) = antigravity_probe_launch(ctx, probe_dir.join("gemini")).await?;
        Ok(CatalogLaunch { launch, native })
    }

    async fn offers_native_full_access(
        &self,
        prepared: &CatalogLaunch,
        ctx: &RuntimeContext,
    ) -> bool {
        antigravity_native_full_access_supported(&prepared.launch, prepared.native, ctx).await
    }

    fn catalog_mode_choices(
        &self,
        data: &mut Map<String, Value>,
        permissions: &AgentPermissions,
        offer_native_full_access: bool,
    ) {
        antigravity_catalog_mode_choices(data, permissions, offer_native_full_access);
    }

    fn catalog_detail(
        &self,
        ctx: &RuntimeContext,
        prepared: &CatalogLaunch,
        _commands_missing: bool,
    ) -> Option<String> {
        (!prepared.native && ctx.agent.skill_isolation)
            .then(|| "技能和指令的可见范围由 Antigravity ACP bridge 管理。".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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

    fn test_launch(program: &Path, env: &[(&str, String)]) -> AcpLaunch {
        AcpLaunch {
            unset_env: &[],
            program: program.to_string_lossy().into_owned(),
            args: Vec::new(),
            env: env
                .iter()
                .map(|(key, value)| ((*key).to_string(), value.clone()))
                .collect(),
            label: "Antigravity test".into(),
        }
    }

    fn invocation_lines(path: &Path) -> usize {
        std::fs::read_to_string(path)
            .map(|text| text.lines().count())
            .unwrap_or(0)
    }

    #[tokio::test]
    async fn help_probe_caches_by_binary_fingerprint() -> Result<()> {
        let root = TempRoot::new("antigravity-help-cache");
        let script = root.path().join("antigravity");
        let counter = root.path().join("calls");
        let body = |flag: bool| {
            format!(
                "#!/bin/sh\nprintf 'call\\n' >> '{}'\necho '{}'\n",
                counter.display(),
                if flag {
                    "  --dangerously-skip-permissions  Auto"
                } else {
                    "  --other  No"
                }
            )
        };
        write_executable(&script, &body(true))?;
        let launch = test_launch(&script, &[]);
        assert!(antigravity_help_advertises_native_full_access(&launch).await);
        assert!(antigravity_help_advertises_native_full_access(&launch).await);
        assert_eq!(invocation_lines(&counter), 1);

        // A new mtime alone invalidates the fingerprint.
        let file = std::fs::File::options().write(true).open(&script)?;
        file.set_modified(std::time::SystemTime::now() + std::time::Duration::from_secs(5))?;
        assert!(antigravity_help_advertises_native_full_access(&launch).await);
        assert_eq!(invocation_lines(&counter), 2);

        // Rewrite the same path with changed contents and a later mtime.
        write_executable(&script, &body(false))?;
        let file = std::fs::File::options().write(true).open(&script)?;
        file.set_modified(std::time::SystemTime::now() + std::time::Duration::from_secs(10))?;
        assert!(!antigravity_help_advertises_native_full_access(&launch).await);
        assert_eq!(invocation_lines(&counter), 3);
        Ok(())
    }

    #[tokio::test]
    async fn help_probe_single_flights_concurrent_requests() -> Result<()> {
        let root = TempRoot::new("antigravity-help-single-flight");
        let script = root.path().join("antigravity");
        let counter = root.path().join("calls");
        write_executable(
            &script,
            &format!(
                "#!/bin/sh\nprintf 'call\\n' >> '{}'\nsleep 0.2\necho '  --dangerously-skip-permissions  Auto'\n",
                counter.display()
            ),
        )?;
        let launch = test_launch(&script, &[]);
        let (first, second) = tokio::join!(
            antigravity_help_advertises_native_full_access(&launch),
            antigravity_help_advertises_native_full_access(&launch),
        );
        assert!(first);
        assert!(second);
        assert_eq!(invocation_lines(&counter), 1);
        Ok(())
    }

    #[tokio::test]
    async fn help_probe_does_not_mix_launch_environments() -> Result<()> {
        let root = TempRoot::new("antigravity-help-env");
        let script = root.path().join("antigravity");
        let counter = root.path().join("calls");
        write_executable(
            &script,
            &format!(
                "#!/bin/sh\nprintf 'call\\n' >> '{}'\nif [ \"${{AGENTA_TEST_ANTIGRAVITY_HELP_PHASE:-}}\" = \"full\" ]; then\n  echo '  --dangerously-skip-permissions  Auto'\nelse\n  echo '  --other  No'\nfi\n",
                counter.display()
            ),
        )?;
        let base = test_launch(&script, &[]);
        let enabled = test_launch(
            &script,
            &[("AGENTA_TEST_ANTIGRAVITY_HELP_PHASE", "full".to_string())],
        );
        assert!(!antigravity_help_advertises_native_full_access(&base).await);
        assert!(antigravity_help_advertises_native_full_access(&enabled).await);
        assert!(!antigravity_help_advertises_native_full_access(&base).await);
        assert_eq!(invocation_lines(&counter), 2);
        Ok(())
    }

    #[tokio::test]
    async fn help_probe_failures_are_not_cached() -> Result<()> {
        let root = TempRoot::new("antigravity-help-failure");
        let script = root.path().join("antigravity");
        let counter = root.path().join("calls");
        let failed_once = root.path().join("failed-once");
        write_executable(
            &script,
            &format!(
                "#!/bin/sh\nprintf 'call\\n' >> '{}'\nif [ ! -f '{}' ]; then\n  : > '{}'\n  exit 1\nfi\necho '  --dangerously-skip-permissions  Auto'\n",
                counter.display(),
                failed_once.display(),
                failed_once.display()
            ),
        )?;
        let launch = test_launch(&script, &[]);
        assert!(!antigravity_help_advertises_native_full_access(&launch).await);
        assert!(antigravity_help_advertises_native_full_access(&launch).await);
        assert!(antigravity_help_advertises_native_full_access(&launch).await);
        assert_eq!(invocation_lines(&counter), 2);
        Ok(())
    }

    #[tokio::test]
    async fn help_probe_spawn_failure_is_not_cached() -> Result<()> {
        let root = TempRoot::new("antigravity-help-missing");
        let script = root.path().join("antigravity");
        let launch = test_launch(&script, &[]);
        assert!(!antigravity_help_advertises_native_full_access(&launch).await);
        write_executable(
            &script,
            "#!/bin/sh\necho '  --dangerously-skip-permissions  Auto'\n",
        )?;
        assert!(antigravity_help_advertises_native_full_access(&launch).await);
        Ok(())
    }
}
