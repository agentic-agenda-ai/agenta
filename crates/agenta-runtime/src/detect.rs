use crate::acp::runtime_mode_option_from_json;
use crate::manager::RuntimeContext;
use crate::runtime_env::{resolve_runtime_env, ResolvedRuntimeEnv};
use crate::{acp, runtime_install};
use agenta_protocol::RuntimeSettings;
use agenta_protocol::{
    Agent, CodexPermissionPreset, Effort, ModelCatalogSource, ModelInfo, RuntimeAuthStatus,
    RuntimeCapabilities, RuntimeInfo, RuntimeKind, RuntimeModeOption,
};
use anyhow::{anyhow, Result};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;

pub async fn detect_runtimes(
    home: &Path,
    runtime_env: &BTreeMap<String, BTreeMap<String, String>>,
    config: &BTreeMap<String, RuntimeSettings>,
) -> Vec<RuntimeInfo> {
    let mut probes = tokio::task::JoinSet::new();
    for kind in detected_kinds(fake_runtime_enabled()) {
        let home = home.to_owned();
        let env = runtime_env.get(kind.as_str()).cloned().unwrap_or_default();
        let cfg = config.get(kind.as_str()).cloned().unwrap_or_default();
        probes.spawn(async move { detect_one(&home, kind, &env, &cfg, None).await });
    }
    let mut results = Vec::new();
    while let Some(result) = probes.join_next().await {
        match result {
            Ok(info) => results.push(info),
            Err(error) => tracing::warn!(%error, "runtime probe task failed"),
        }
    }
    results.sort_by_key(|info| info.kind);
    results
}

/// Placeholder for a disabled or invalidated runtime during a warm start.
pub fn pending_runtime(kind: RuntimeKind, enabled: bool) -> RuntimeInfo {
    RuntimeInfo {
        protocol_diagnostics: Vec::new(),
        kind,
        name: kind.display_name().into(),
        enabled,
        available: false,
        logged_in: false,
        adapter_ready: false,
        auth_status: None,
        path: None,
        version: None,
        detail: if enabled { "检测中".into() } else { "已停用".into() },
        models: vec![],
        capabilities: kind.capabilities(),
        account_label: None,
        checked_at: None,
        model_source: None,
        install_source: None,
        update_capability: None,
        permission_mode_option: None,
        probe_duration_ms: None,
        diagnostic_error: None,
    }
}

pub async fn detect_one(
    home: &Path,
    kind: RuntimeKind,
    env: &BTreeMap<String, String>,
    cfg: &RuntimeSettings,
    account_home: Option<&Path>,
) -> RuntimeInfo {
    if cfg.enabled == Some(false) {
        return pending_runtime(kind, false);
    }
    let start = std::time::Instant::now();
    let mut info = match kind {
        RuntimeKind::Codex => detect_codex(env, account_home).await,
        RuntimeKind::Fake => fake_runtime_info(),
        _ => acp::detect_one(home, kind, env).await,
    };
    let (source, capability) = runtime_install::classify(home, kind, info.path.as_deref(), cfg);
    info.install_source = Some(source);
    info.update_capability = Some(capability);
    info.probe_duration_ms = Some(start.elapsed().as_millis() as u64);
    info.detail = crate::runtime_env::redact_diagnostic(&info.detail, env, cfg);
    info.diagnostic_error = info
        .diagnostic_error
        .map(|error| crate::runtime_env::redact_diagnostic(&error, env, cfg))
        .or_else(|| (!info.available || !info.adapter_ready).then(|| info.detail.clone()));
    merge_custom_models(&mut info, cfg);
    info
}

pub fn merge_custom_models(info: &mut RuntimeInfo, cfg: &RuntimeSettings) {
    info.models.retain(|model| !model.custom);
    let mut seen: HashSet<_> = info.models.iter().map(|model| model.id.clone()).collect();
    for model in &cfg.custom_models {
        if seen.insert(model.id.clone()) {
            info.models.push(ModelInfo {
                id: model.id.clone(),
                name: model.name.clone().unwrap_or_else(|| model.id.clone()),
                custom: true,
                description: String::new(),
                is_default: false,
                efforts: vec![],
                default_effort: None,
                codex_fast: false,
            });
        }
    }
}

pub fn fake_runtime_enabled() -> bool {
    fake_runtime_enabled_value(std::env::var("AGENTA_ENABLE_FAKE_RUNTIME").ok().as_deref())
}

fn fake_runtime_enabled_value(value: Option<&str>) -> bool {
    matches!(
        value.map(str::trim),
        Some("1" | "true" | "TRUE" | "yes" | "YES")
    )
}

pub fn detected_kinds(include_fake: bool) -> impl Iterator<Item = RuntimeKind> {
    RuntimeKind::ALL
        .into_iter()
        .filter(move |kind| include_fake || *kind != RuntimeKind::Fake)
}

fn fake_runtime_info() -> RuntimeInfo {
    RuntimeInfo {
        protocol_diagnostics: Vec::new(),
        enabled: true,
        install_source: None,
        update_capability: None,
        permission_mode_option: None,
        probe_duration_ms: None,
        diagnostic_error: None,
        account_label: None,
        checked_at: Some(chrono::Utc::now()),
        model_source: None,
        kind: RuntimeKind::Fake,
        name: "Fake Agent".to_string(),
        available: true,
        logged_in: true,
        auth_status: None,
        adapter_ready: true,
        path: None,
        version: Some(env!("CARGO_PKG_VERSION").to_string()),
        detail: "本地脚本运行时，用于开发、测试和演示，不消耗 token。".to_string(),
        models: vec![
            ModelInfo {
                custom: false,
                id: "fake-smart".to_string(),
                name: "Fake Smart".to_string(),
                description: "会模拟计划、工具调用和审批的演示模型。".to_string(),
                is_default: true,
                efforts: vec!["low".to_string(), "medium".to_string(), "high".to_string()],
                default_effort: None,
                codex_fast: false,
            },
            ModelInfo {
                custom: false,
                id: "fake-fast".to_string(),
                name: "Fake Fast".to_string(),
                description: "更短的演示输出。".to_string(),
                is_default: false,
                efforts: vec!["low".to_string(), "medium".to_string()],
                default_effort: None,
                codex_fast: false,
            },
        ],
        capabilities: RuntimeCapabilities {
            mcp: false,
            ..RuntimeKind::Fake.capabilities()
        },
    }
}

pub(crate) fn find_binary(name: &str, known: &[&str]) -> Option<PathBuf> {
    find_binary_with_path(name, known, None)
}

fn find_binary_with_path(
    name: &str,
    known: &[&str],
    configured: Option<&String>,
) -> Option<PathBuf> {
    if let Ok(path) = std::env::var(format!("AGENTA_{}_BIN", name.to_uppercase())) {
        let path = PathBuf::from(path);
        if path.exists() {
            return Some(path);
        }
    }
    if let Some(paths) = configured
        .map(std::ffi::OsString::from)
        .or_else(|| std::env::var_os("PATH"))
    {
        for dir in std::env::split_paths(&paths) {
            let candidate = dir.join(name);
            if candidate.exists() {
                return Some(candidate);
            }
        }
    }
    known
        .iter()
        .map(PathBuf::from)
        .find(|candidate| candidate.exists())
}

pub(crate) fn codex_binary(configured: &BTreeMap<String, String>) -> Option<PathBuf> {
    if let Some(bin) = crate::runtime_env::configured_binary(configured) {
        return Some(bin);
    }
    find_binary_with_path(
        "codex",
        &["/opt/homebrew/bin/codex", "/usr/local/bin/codex"],
        configured.get("PATH"),
    )
}

pub(crate) fn append_proxy_detail(detail: String, resolved: &ResolvedRuntimeEnv) -> String {
    let Some(proxy) = resolved.proxy_display.as_deref() else {
        return detail;
    };
    format!("{detail} 代理 {proxy}。")
}

fn apply_env(command: &mut Command, vars: &[(String, String)]) {
    for (key, value) in vars {
        command.env(key, value);
    }
}

#[derive(Debug)]
pub struct MissingPlatformPackage(pub String);

impl std::fmt::Display for MissingPlatformPackage {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "缺少平台依赖 {}，CLI 无法启动", self.0)
    }
}

impl std::error::Error for MissingPlatformPackage {}

/// Use the launch PATH for env-based npm shims. Keep errors distinct from a
/// successful probe returning a different version.
pub async fn probe_version(mut command: Command) -> Result<String> {
    let output = tokio::time::timeout(
        Duration::from_secs(8),
        command
            .arg("--version")
            .stdin(Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| anyhow!("--version 超时"))?
    .map_err(|e| anyhow!("无法启动 --version：{e}"))?;
    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr);
        let reason = err
            .lines()
            .find(|line| line.starts_with("Error: "))
            .or_else(|| err.lines().find(|line| !line.trim().is_empty()))
            .unwrap_or_default();
        if let Some(dep) = reason.strip_prefix("Error: Missing optional dependency ") {
            let dep = dep
                .split_whitespace()
                .next()
                .unwrap_or_default()
                .trim_end_matches('.');
            return Err(MissingPlatformPackage(dep.into()).into());
        }
        anyhow::bail!("--version 失败（{}）{reason}", output.status);
    }
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| anyhow!("--version 未返回版本号"))
}

// Named profiles must not silently inherit the daemon's default CLI login.
pub(crate) fn isolate_codex_account(command: &mut Command) {
    command
        .env_remove("OPENAI_API_KEY")
        .env_remove("CODEX_API_KEY")
        .env_remove("CODEX_ACCESS_TOKEN")
        .env_remove("CODEX_REFRESH_TOKEN")
        .args(["-c", "cli_auth_credentials_store=\"file\""]);
}

pub async fn detect_codex(
    configured: &BTreeMap<String, String>,
    account_home: Option<&Path>,
) -> RuntimeInfo {
    let Some(path) = codex_binary(configured) else {
        return RuntimeInfo {
            protocol_diagnostics: Vec::new(),
            enabled: true,
            install_source: None,
            update_capability: None,
            permission_mode_option: None,
            probe_duration_ms: None,
            diagnostic_error: None,
            account_label: None,
            checked_at: Some(chrono::Utc::now()),
            model_source: Some(ModelCatalogSource::Unavailable),
            kind: RuntimeKind::Codex,
            name: "Codex".to_string(),
            available: false,
            logged_in: false,
            auth_status: None,
            adapter_ready: true,
            path: None,
            version: None,
            detail: "没有找到 Codex CLI。请检查安装路径后重新检测。".into(),
            models: vec![],
            capabilities: RuntimeKind::Codex.capabilities(),
        };
    };

    let resolved = resolve_runtime_env(RuntimeKind::Codex, configured);
    let command = || {
        let mut command = Command::new(&path);
        apply_env(&mut command, &resolved.vars);
        if let Some(home) = account_home {
            isolate_codex_account(&mut command);
            command.env("CODEX_HOME", home);
        }
        command.kill_on_drop(true);
        command
    };
    let mut initialized = false;
    let (version, logged_in, result, permission_mode_option) = tokio::join!(
        probe_version(command()),
        check_codex_login(command()),
        query_codex_models(command(), &mut initialized),
        detect_codex_permission_mode_option(configured, account_home),
    );
    // A cached catalog cannot prove a broken launcher is usable. Preserve
    // compatibility with wrappers implementing app-server but not --version.
    let available = version.is_ok() || initialized;
    let mut detail = if logged_in {
        "已登录，支持流式输出、审批和打断。".to_string()
    } else {
        "未检测到登录状态，请检查此账号的 Codex 登录。".to_string()
    };
    let mut account_label = None;
    let mut diagnostic_error = None;
    let (model_source, models) = match result {
        Ok((models, label)) => {
            account_label = label;
            (ModelCatalogSource::Live, models)
        }
        Err(error) => {
            diagnostic_error = Some(crate::runtime_env::redact_diagnostic(
                &format!("{error:#}"),
                configured,
                &RuntimeSettings::default(),
            ));
            let home = account_home
                .map(Path::to_owned)
                .or_else(|| std::env::var_os("CODEX_HOME").map(PathBuf::from))
                .or_else(|| dirs::home_dir().map(|dir| dir.join(".codex")));
            let cached = match home {
                Some(home) => cached_models(&home).await,
                None => Vec::new(),
            };
            if cached.is_empty() {
                detail.push_str(" 未能读取模型目录，请检查 CLI 和网络后刷新。");
                (ModelCatalogSource::Unavailable, cached)
            } else {
                detail.push_str(" 实时查询失败，正使用此账号的本地模型缓存。请稍后刷新。");
                (ModelCatalogSource::Cache, cached)
            }
        }
    };
    if !initialized {
        if let Err(error) = &version {
            detail = crate::runtime_env::redact_diagnostic(
                &format!("Codex CLI 检测失败：{error}"),
                configured,
                &RuntimeSettings::default(),
            );
        } else {
            detail = format!(
                "Codex app-server 初始化失败：{}",
                diagnostic_error.as_deref().unwrap_or_default()
            );
        }
        diagnostic_error = Some(detail.clone());
    }
    RuntimeInfo {
        protocol_diagnostics: Vec::new(),
        enabled: true,
        install_source: None,
        update_capability: None,
        permission_mode_option,
        probe_duration_ms: None,
        diagnostic_error,
        account_label,
        checked_at: Some(chrono::Utc::now()),
        model_source: Some(model_source),
        kind: RuntimeKind::Codex,
        name: "Codex".to_string(),
        available,
        logged_in,
        auth_status: None,
        adapter_ready: initialized,
        path: Some(path.to_string_lossy().to_string()),
        version: version.ok(),
        detail: append_proxy_detail(detail, &resolved),
        models,
        capabilities: RuntimeCapabilities {
            streaming: true,
            approvals: true,
            interrupt: true,
            resume: true,
            plan: true,
            mcp: true,
            images: true,
            ..RuntimeKind::Codex.capabilities()
        },
    }
}

async fn check_codex_login(mut command: Command) -> bool {
    let output = tokio::time::timeout(
        Duration::from_secs(8),
        command
            .args(["login", "status"])
            .stdin(Stdio::null())
            .output(),
    )
    .await;
    matches!(output, Ok(Ok(output)) if output.status.success())
}

async fn query_codex_models(
    mut command: Command,
    initialized: &mut bool,
) -> Result<(Vec<ModelInfo>, Option<String>)> {
    tokio::time::timeout(Duration::from_secs(15), async {
        let mut child = command
            .arg("app-server")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()?;
        let stdin = child.stdin.take().ok_or_else(|| anyhow!("no stdin"))?;
        let stdout = child.stdout.take().ok_or_else(|| anyhow!("no stdout"))?;
        let result = read_catalog(stdin, stdout, initialized).await;
        let _ = child.kill().await;
        result
    })
    .await
    .map_err(|_| anyhow!("查询 Codex 模型超时"))?
}

async fn read_catalog(
    mut input: impl tokio::io::AsyncWrite + Unpin,
    output: impl tokio::io::AsyncRead + Unpin,
    initialized: &mut bool,
) -> Result<(Vec<ModelInfo>, Option<String>)> {
    let mut lines = BufReader::new(output).lines();
    let mut models = Vec::new();
    let mut cursors = HashSet::new();
    let mut account_label = None;
    let mut request = json!({
        "jsonrpc": "2.0", "id": 1, "method": "initialize",
        "params": {
            "clientInfo": {"name": "agenta", "title": "Agenta", "version": env!("CARGO_PKG_VERSION")},
            "capabilities": {"experimentalApi": true, "requestAttestation": false}
        }
    });
    let mut id = 1u64;
    loop {
        input.write_all(request.to_string().as_bytes()).await?;
        input.write_all(b"\n").await?;
        input.flush().await?;
        let response = loop {
            let line = lines
                .next_line()
                .await?
                .ok_or_else(|| anyhow!("codex app-server closed"))?;
            let Ok(value) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if value["id"] == 0 {
                account_label = Some(codex_account_label(&value));
            }
            if value["id"].as_u64() == Some(id) && value.get("method").is_none() {
                break value;
            }
        };
        if response.get("error").is_some() || !response["result"].is_object() {
            return Err(anyhow!("Codex {} failed", request["method"]));
        }
        let mut params = json!({"limit": 50, "includeHidden": false});
        if id == 1 {
            input
                .write_all(b"{\"jsonrpc\":\"2.0\",\"method\":\"initialized\",\"params\":{}}\n")
                .await?;
            input.flush().await?;
            // The handshake needs both directions. Later account or catalog
            // errors do not invalidate the CLI installation.
            *initialized = true;
            input.write_all(b"{\"jsonrpc\":\"2.0\",\"id\":0,\"method\":\"account/read\",\"params\":{\"refreshToken\":false}}\n").await?;
        } else {
            let result = &response["result"];
            let data = result["data"]
                .as_array()
                .ok_or_else(|| anyhow!("invalid model/list response"))?;
            append_models(&mut models, data, false);
            let Some(cursor) = result["nextCursor"].as_str().filter(|s| !s.is_empty()) else {
                break;
            };
            if !cursors.insert(cursor.to_owned()) {
                return Err(anyhow!("repeated model/list cursor"));
            }
            params["cursor"] = json!(cursor);
        }
        id += 1;
        request = json!({"jsonrpc":"2.0", "id":id, "method":"model/list", "params":params});
    }
    if models.is_empty() {
        return Err(anyhow!("model/list returned no visible models"));
    }
    // app-server can finish model/list before account/read. Bound the wait so
    // older servers that ignore account/read still provide a usable catalog.
    if account_label.is_none() {
        let late_identity = async {
            while let Ok(Some(line)) = lines.next_line().await {
                if let Ok(value) = serde_json::from_str::<Value>(&line) {
                    if value["id"] == 0 {
                        return codex_account_label(&value);
                    }
                }
            }
            None
        };
        account_label = tokio::time::timeout(Duration::from_secs(2), late_identity)
            .await
            .ok();
    }
    Ok((models, account_label.flatten()))
}

fn codex_account_label(response: &Value) -> Option<String> {
    let account = &response["result"]["account"];
    match account["type"].as_str() {
        Some("apiKey") => Some("OpenAI API Key".into()),
        Some("chatgpt") => account["email"].as_str().map(str::to_owned),
        _ => None,
    }
}

fn append_models(models: &mut Vec<ModelInfo>, data: &[Value], cached: bool) {
    for entry in data {
        if entry["hidden"] == true || (cached && entry["visibility"] != "list") {
            continue;
        }
        let field = |live: &str, cache: &str| if cached { &entry[cache] } else { &entry[live] };
        let Some(id) = field("model", "slug")
            .as_str()
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .or_else(|| {
                entry["id"]
                    .as_str()
                    .map(str::trim)
                    .filter(|v| !v.is_empty())
            })
        else {
            continue;
        };
        if models.iter().any(|model| model.id == id) {
            continue;
        }
        let efforts = field("supportedReasoningEfforts", "supported_reasoning_levels")
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|level| level[if cached { "effort" } else { "reasoningEffort" }].as_str())
            .map(str::to_owned)
            .collect();
        models.push(ModelInfo {
            custom: false,
            id: id.into(),
            name: field("displayName", "display_name")
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(id)
                .into(),
            description: entry["description"].as_str().unwrap_or_default().into(),
            is_default: entry["isDefault"] == true,
            efforts,
            default_effort: field("defaultReasoningEffort", "default_reasoning_level")
                .as_str()
                .map(str::to_owned),
            codex_fast: field("serviceTiers", "service_tiers")
                .as_array()
                .is_some_and(|tiers| {
                    tiers
                        .iter()
                        .any(|tier| matches!(tier["id"].as_str(), Some("priority" | "fast")))
                })
                || field("additionalSpeedTiers", "additional_speed_tiers")
                    .as_array()
                    .is_some_and(|tiers| tiers.iter().any(|tier| tier == "fast")),
        });
    }
}

async fn cached_models(home: &Path) -> Vec<ModelInfo> {
    for file in ["opencodex-catalog.json", "models_cache.json"] {
        let path = home.join(file);
        if !tokio::fs::metadata(&path)
            .await
            .is_ok_and(|m| m.is_file() && m.len() <= 16 * 1024 * 1024)
        {
            continue;
        }
        let Ok(bytes) = tokio::fs::read(&path).await else {
            continue;
        };
        let Ok(cache) = serde_json::from_slice::<Value>(&bytes) else {
            continue;
        };
        if let Some(entries) = cache["models"].as_array() {
            let mut models = Vec::new();
            append_models(&mut models, entries, true);
            if !models.is_empty() {
                return models;
            }
        }
    }
    Vec::new()
}

pub(crate) async fn detect_dsh(home: &Path, configured: &BTreeMap<String, String>) -> RuntimeInfo {
    let path = crate::runtime_env::configured_binary(configured).or_else(acp::dsh_binary);
    let version = match &path {
        Some(path) => {
            let mut cmd = Command::new(path);
            apply_env(
                &mut cmd,
                &resolve_runtime_env(RuntimeKind::Dsh, configured).vars,
            );
            probe_version(cmd).await.ok()
        }
        None => None,
    };
    let credentials = dirs::home_dir()
        .map(|home| home.join(".dsh/.credentials.yaml").exists())
        .unwrap_or(false);
    let fallback = vec![ModelInfo {
        custom: false,
        id: "deepseek-v4.1-flash".to_string(),
        name: "DeepSeek-V4.1-Flash".to_string(),
        description: "DSH 默认模型。".to_string(),
        is_default: true,
        efforts: vec!["low".to_string(), "medium".to_string(), "high".to_string()],
        default_effort: None,
        codex_fast: false,
    }];
    let Some(path) = path else {
        return RuntimeInfo {
            protocol_diagnostics: Vec::new(),
            enabled: true,
            install_source: None,
            update_capability: None,
            permission_mode_option: None,
            probe_duration_ms: None,
            diagnostic_error: None,
            account_label: None,
            checked_at: Some(chrono::Utc::now()),
            model_source: None,
            kind: RuntimeKind::Dsh,
            name: "DeepSeek Harness".to_string(),
            available: false,
            logged_in: false,
            auth_status: None,
            adapter_ready: false,
            path: None,
            version: None,
            detail: "没有找到 dsh CLI。安装 DeepSeek Harness 后重启 Agenta。".to_string(),
            models: fallback,
            capabilities: RuntimeKind::Dsh.capabilities(),
        };
    };

    let mut adapter_ready = false;
    let mut logged_in = credentials;
    let mut models = fallback;
    let mut capabilities = RuntimeCapabilities {
        streaming: true,
        approvals: true,
        interrupt: true,
        resume: false,
        plan: false,
        mcp: false,
        images: false,
        ..RuntimeKind::Dsh.capabilities()
    };
    let resolved = resolve_runtime_env(RuntimeKind::Dsh, configured);
    let mut mode_option = None;
    let detail = match acp::dsh_descriptor(home, None, configured).await {
        Ok(launch) => {
            let detail =
                match acp::probe(RuntimeKind::Dsh, &launch, home, Duration::from_secs(18)).await {
                    Ok(probe) => {
                        mode_option = probe.mode_option;
                        adapter_ready = true;
                        logged_in = true;
                        if !probe.models.is_empty() {
                            models = probe.models;
                        }
                        capabilities.resume = probe.resume || probe.load_session;
                        capabilities.mcp = probe.mcp;
                        capabilities.images = probe.images;
                        format!(
                            "已通过 ACP 验证（{} {}），支持流式输出、审批、打断{}。",
                            probe.agent_name,
                            probe.agent_version,
                            if capabilities.resume {
                                "、会话恢复"
                            } else {
                                ""
                            }
                        )
                    }
                    Err(error) => format!("找到 dsh CLI，但 ACP 探测失败：{error:#}"),
                };
            if mode_option.is_none() {
                mode_option = dsh_fallback_mode_option(&launch, configured).await;
            }
            detail
        }
        Err(error) => format!("找到 dsh CLI，但无法准备 ACP 运行环境：{error:#}"),
    };
    let detail = append_proxy_detail(detail, &resolved);

    RuntimeInfo {
        protocol_diagnostics: Vec::new(),
        enabled: true,
        install_source: None,
        update_capability: None,
        permission_mode_option: mode_option,
        probe_duration_ms: None,
        diagnostic_error: None,
        account_label: None,
        checked_at: Some(chrono::Utc::now()),
        model_source: None,
        kind: RuntimeKind::Dsh,
        name: "DeepSeek Harness".to_string(),
        available: true,
        logged_in,
        auth_status: None,
        adapter_ready,
        path: Some(path.to_string_lossy().to_string()),
        version,
        detail,
        models,
        capabilities,
    }
}

pub(crate) async fn detect_antigravity(
    home: &Path,
    configured: &BTreeMap<String, String>,
) -> RuntimeInfo {
    let path = crate::runtime_env::configured_binary(configured).or_else(acp::antigravity_binary);
    let fallback = vec![ModelInfo {
        custom: false,
        id: "gemini-pro".to_string(),
        name: "Gemini Pro".to_string(),
        description: "Antigravity 默认模型。".to_string(),
        is_default: true,
        efforts: vec!["low".to_string(), "medium".to_string(), "high".to_string()],
        default_effort: None,
        codex_fast: false,
    }];
    let resolved = resolve_runtime_env(RuntimeKind::Antigravity, configured);
    let mut info = RuntimeInfo {
        protocol_diagnostics: Vec::new(),
        enabled: true,
        install_source: None,
        update_capability: None,
        permission_mode_option: None,
        probe_duration_ms: None,
        diagnostic_error: None,
        account_label: None,
        checked_at: Some(chrono::Utc::now()),
        model_source: None,
        kind: RuntimeKind::Antigravity,
        name: "Antigravity".into(),
        available: path.is_some(),
        logged_in: false,
        auth_status: Some(RuntimeAuthStatus::Unverified),
        adapter_ready: false,
        path: path
            .as_ref()
            .map(|path| path.to_string_lossy().into_owned()),
        version: None,
        detail: String::new(),
        models: fallback,
        capabilities: RuntimeKind::Antigravity.capabilities(),
    };

    let mut mode_option = None;
    let detail = match acp::probe_antigravity(home, configured, Duration::from_secs(18)).await {
        Ok(Some(probe)) => {
            info.available = true;
            info.adapter_ready = true;
            info.auth_status = probe.auth_status;
            mode_option = probe.mode_option;
            let (signed_in, label) = acp::antigravity_account(configured).await;
            info.account_label = label;
            if info.auth_status == Some(RuntimeAuthStatus::Unverified) && signed_in {
                info.auth_status = Some(RuntimeAuthStatus::Authenticated);
            }
            info.logged_in = info.auth_status == Some(RuntimeAuthStatus::Authenticated);
            info.version = Some(probe.agent_version).filter(|version| !version.is_empty());
            if !probe.models.is_empty() {
                info.models = probe.models;
            }
            info.capabilities = RuntimeCapabilities {
                streaming: true,
                approvals: true,
                interrupt: true,
                resume: probe.resume || probe.load_session,
                plan: false,
                mcp: probe.mcp,
                images: probe.images,
                ..RuntimeKind::Antigravity.capabilities()
            };
            if info.logged_in {
                format!("ACP 已就绪（{}），登录状态已验证。", probe.agent_name)
            } else {
                format!("ACP 已就绪（{}），登录状态未验证。", probe.agent_name)
            }
        }
        Ok(None) if path.is_some() => {
            "找到 Antigravity App，但没有 ACP 入口。可通过 AGENTA_ANTIGRAVITY_ACP_CMD 指定本地 ACP bridge。".into()
        }
        Ok(None) => "没有找到 Antigravity CLI / ACP 入口。".into(),
        Err(error) if acp::is_authentication_required(&error) => {
            info.available = true;
            info.adapter_ready = true;
            info.auth_status = Some(RuntimeAuthStatus::AuthenticationRequired);
            "Antigravity 需要登录。".into()
        }
        Err(error) => {
            info.available = true;
            if error.downcast_ref::<tokio::time::error::Elapsed>().is_some() {
                "Antigravity ACP 探测超时，暂时无法验证登录状态。".into()
            } else {
                "Antigravity ACP 探测未完成，暂时无法验证登录状态。".into()
            }
        }
    };
    if let Some(path) = path.filter(|p| {
        p.file_name().is_some_and(|name| name == "antigravity")
            && p.starts_with(home.join("tools/antigravity"))
    }) {
        let mut command = Command::new(path);
        apply_env(&mut command, &resolved.vars);
        info.version = probe_version(command).await.ok();
    }
    info.detail = append_proxy_detail(detail, &resolved);
    if let Some(option) = mode_option {
        let ctx = detection_context(RuntimeKind::Antigravity, configured);
        let offer_native_full_access = acp::antigravity_launch_access_supported(&ctx).await;
        info.permission_mode_option = Some(merge_antigravity_mode_option(
            option,
            offer_native_full_access,
        ));
    }
    info
}

const CODEX_PERMISSION_PROBE_TIMEOUT: Duration = Duration::from_secs(15);

fn detection_context(
    runtime: RuntimeKind,
    runtime_env: &BTreeMap<String, String>,
) -> RuntimeContext {
    let dir = std::env::temp_dir();
    RuntimeContext {
        session_id: "runtime-detect".into(),
        agent: Agent {
            archived: false,
            id: "runtime-detect".into(),
            name: "Runtime detect".into(),
            title: String::new(),
            description: String::new(),
            avatar: String::new(),
            color: String::new(),
            codex_account_id: None,
            runtime,
            model: String::new(),
            effort: Effort::Medium,
            reasoning_effort: None,
            approval_reviewer: Default::default(),
            default_permission_mode: None,
            antigravity_permission_mode: None,
            dsh_permission_mode: None,
            system_prompt: String::new(),
            skills: Vec::new(),
            skill_isolation: false,
            inherit_global_memory: true,
            permissions: Default::default(),
            bot: None,
            created_at: chrono::Utc::now(),
            updated_at: chrono::Utc::now(),
        },
        kickoff: None,
        workspace: None,
        cwd: dir.to_string_lossy().into_owned(),
        approval_reviewer: Default::default(),
        codex_source_home: dir.clone(),
        agenta_home: dir,
        mcp: None,
        resume_session_id: None,
        send_initial_prompt: false,
        initial_prompt: None,
        initial_attachments: Vec::new(),
        require_acp_model: false,
        acp_options: Vec::new(),
        internal_review: false,
        initial_permission_mode: None,
        effort_override: None,
        history_context: None,
        context_notes: None,
        permission_mode: None,
        codex_options: None,
        runtime_env: runtime_env.clone(),
    }
}

async fn detect_codex_permission_mode_option(
    configured: &BTreeMap<String, String>,
    account_home: Option<&Path>,
) -> Option<RuntimeModeOption> {
    let dir = std::env::temp_dir().join(format!("agenta-codex-presets-{}", uuid::Uuid::new_v4()));
    let mut builder = tokio::fs::DirBuilder::new();
    #[cfg(unix)]
    builder.mode(0o700);
    builder.recursive(true).create(&dir).await.ok()?;
    let result = probe_codex_permission_mode_option(
        &dir,
        configured,
        account_home,
        CODEX_PERMISSION_PROBE_TIMEOUT,
    )
    .await;
    if let Err(error) = tokio::fs::remove_dir_all(&dir).await {
        if error.kind() != std::io::ErrorKind::NotFound {
            tracing::warn!(%error, path = %dir.display(), "could not remove Codex permission probe directory");
        }
    }
    result
}

async fn probe_codex_permission_mode_option(
    dir: &Path,
    configured: &BTreeMap<String, String>,
    account_home: Option<&Path>,
    timeout: Duration,
) -> Option<RuntimeModeOption> {
    let workspace = dir.join("workspace");
    tokio::fs::create_dir_all(&workspace).await.ok()?;
    let source_home = account_home
        .map(Path::to_owned)
        .or_else(|| std::env::var_os("CODEX_HOME").map(PathBuf::from))
        .or_else(|| dirs::home_dir().map(|home| home.join(".codex")));
    let mut ctx = detection_context(RuntimeKind::Codex, configured);
    ctx.session_id = format!("codex-detect-{}", uuid::Uuid::new_v4());
    ctx.cwd = workspace.to_string_lossy().into_owned();
    ctx.agenta_home = dir.to_owned();
    ctx.codex_source_home = source_home.unwrap_or_else(|| dir.join("codex-source"));
    if account_home.is_some() {
        ctx.agent.codex_account_id = Some("runtime-detect".to_string());
    }
    let result =
        tokio::time::timeout(timeout, crate::codex::probe_permission_presets(&ctx, dir)).await;
    match result {
        Ok(Ok(presets)) => Some(codex_mode_option(&presets)),
        Ok(Err(error)) => {
            tracing::debug!(%error, "Codex permission presets unavailable during detect");
            None
        }
        Err(_) => {
            tracing::debug!("Codex permission presets detection timed out");
            None
        }
    }
}

fn codex_mode_option(presets: &[CodexPermissionPreset]) -> RuntimeModeOption {
    RuntimeModeOption {
        id: "permission_preset".to_string(),
        name: "权限模式".to_string(),
        current_value: None,
        choices: crate::codex::native_permission_choices(presets),
    }
}

async fn dsh_fallback_mode_option(
    launch: &acp::AcpLaunch,
    configured: &BTreeMap<String, String>,
) -> Option<RuntimeModeOption> {
    let ctx = detection_context(RuntimeKind::Dsh, configured);
    let selector = acp::dsh_permission_option(launch, &ctx).await?;
    runtime_mode_option_from_json(&selector)
}

fn merge_antigravity_mode_option(
    option: RuntimeModeOption,
    offer_native_full_access: bool,
) -> RuntimeModeOption {
    let mut data = serde_json::Map::from_iter([(
        "options".to_string(),
        json!([{
            "id": &option.id,
            "category": "mode",
            "name": &option.name,
            "currentValue": &option.current_value,
            "choices": &option.choices,
        }]),
    )]);
    acp::antigravity_catalog_mode_choices(&mut data, &Default::default(), offer_native_full_access);
    data.get("options")
        .and_then(Value::as_array)
        .and_then(|options| options.first())
        .and_then(runtime_mode_option_from_json)
        .unwrap_or(option)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn catalog_keeps_the_identity_when_models_arrive_first() {
        let replies = [
            json!({"id":1,"result":{}}),
            json!({"id":2,"result":{"data":[{"model":"latest"}]}}),
            json!({"id":0,"result":{"account":{"type":"chatgpt","email":"user@example.test"}}}),
        ]
        .map(|v| v.to_string())
        .join("\n");
        let (models, label) = read_catalog(Vec::new(), replies.as_bytes(), &mut false)
            .await
            .unwrap();
        assert_eq!(models[0].id, "latest");
        assert_eq!(label.as_deref(), Some("user@example.test"));
    }

    #[tokio::test]
    async fn catalog_initializes_paginates_and_ignores_notifications_and_duplicates() {
        let replies = [
            json!({"id":1,"result":{}}),
            json!({"method":"account/updated"}),
            json!({"id":2,"result":{"data":[{"model":"first","displayName":"First","isDefault":true},{"model":"hidden","hidden":true}],"nextCursor":"more"}}),
            json!({"id":3,"result":{"data":[{"model":"first"},{"id":"latest","supportedReasoningEfforts":[{"reasoningEffort":"ultra"}],"serviceTiers":[{"id":"priority"}]}]}}),
        ].map(|v| v.to_string()).join("\n");
        let mut sent = vec![];
        let (models, _) = read_catalog(&mut sent, replies.as_bytes(), &mut false)
            .await
            .unwrap();
        assert_eq!(models.len(), 2);
        assert!(models[0].is_default);
        assert_eq!(models[1].id, "latest");
        assert!(models[1].codex_fast);
        assert_eq!(models[1].efforts, ["ultra"]);
        let requests: Vec<Value> = std::str::from_utf8(&sent)
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(requests[1]["method"], "initialized");
        assert_eq!(requests[4]["params"]["cursor"], "more");
    }

    #[tokio::test]
    async fn failed_or_stalled_probes_do_not_report_partial_success() {
        let init = json!({"id":1,"result":{}});
        let page =
            |id| json!({"id":id,"result":{"data":[{"model":"partial"}],"nextCursor":"same"}});
        for messages in [
            vec![json!({"id":1,"error":{"message":"failed"}})],
            vec![init.clone(), page(2), page(3)],
            vec![init.clone(), page(2)],
            vec![init, json!({"id":2,"result":{"data":[]}})],
        ] {
            let expected_handshake = messages[0].get("result").is_some();
            let mut ready = false;
            let replies = messages
                .into_iter()
                .map(|v| v.to_string())
                .collect::<Vec<_>>()
                .join("\n");
            assert!(read_catalog(Vec::new(), replies.as_bytes(), &mut ready)
                .await
                .is_err());
            assert_eq!(ready, expected_handshake);
        }
    }

    #[test]
    fn local_models_keep_visible_entries_and_reported_efforts_only() {
        let mut models = Vec::new();
        append_models(
            &mut models,
            &[
                json!({"slug":"legacy","visibility":"hide"}),
                json!({"slug":"internal"}),
                json!({"slug":"new","display_name":"New","visibility":"list","default_reasoning_level":"max",
                "supported_reasoning_levels":[{"effort":"max"}],"additional_speed_tiers":["fast"]}),
            ],
            true,
        );
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].name, "New");
        assert_eq!(models[0].efforts, ["max"]);
        assert_eq!(models[0].default_effort.as_deref(), Some("max"));
        assert!(models[0].codex_fast);
    }

    #[test]
    fn fake_runtime_flag_requires_an_explicit_enable_value() {
        for value in [
            None,
            Some(""),
            Some(" "),
            Some("0"),
            Some("false"),
            Some("no"),
        ] {
            assert!(!fake_runtime_enabled_value(value), "{value:?}");
        }
        for value in [
            Some("1"),
            Some("true"),
            Some("TRUE"),
            Some("yes"),
            Some("YES"),
            Some(" yes "),
        ] {
            assert!(fake_runtime_enabled_value(value), "{value:?}");
        }
    }

    #[test]
    fn detected_runtimes_only_include_fake_when_requested() {
        assert_eq!(detected_kinds(true).collect::<Vec<_>>(), RuntimeKind::ALL);
        assert_eq!(detected_kinds(false).count(), RuntimeKind::ALL.len() - 1);
        assert!(!detected_kinds(false).any(|kind| kind == RuntimeKind::Fake));
    }

    #[test]
    fn codex_mode_option_uses_native_presets_and_marks_full_access_elevated() {
        use agenta_protocol::ModeSwitchScope;

        let presets = [
            CodexPermissionPreset::FullAccess,
            CodexPermissionPreset::ReadOnly,
        ];
        let option = codex_mode_option(&presets);
        assert_eq!(option.id, "permission_preset");
        assert_eq!(option.name, "权限模式");
        assert_eq!(option.current_value, None);
        assert_eq!(
            option
                .choices
                .iter()
                .map(|choice| choice.value.as_str())
                .collect::<Vec<_>>(),
            ["full-access", "read-only"]
        );
        assert!(option.choices[0].elevated);
        assert!(!option.choices[1].elevated);
        assert!(option
            .choices
            .iter()
            .all(|choice| choice.switch_scope == ModeSwitchScope::Hot));
    }

    #[test]
    fn dsh_selector_json_maps_to_launch_permission_mode_option() {
        use agenta_protocol::ModeSwitchScope;

        let option = runtime_mode_option_from_json(&json!({
            "id": "dsh-launch-permission",
            "category": "mode",
            "name": "权限",
            "currentValue": "workspace-write",
            "choices": [
                {
                    "value": "read-only",
                    "name": "只读",
                    "description": "只读沙箱",
                    "switchScope": "launch_only",
                    "elevated": false
                },
                {
                    "value": "danger-full-access",
                    "name": "完全访问",
                    "switchScope": "launch_only",
                    "elevated": true
                }
            ]
        }))
        .expect("dsh mode option");
        assert_eq!(option.id, "dsh-launch-permission");
        assert_eq!(option.name, "权限");
        assert_eq!(option.current_value.as_deref(), Some("workspace-write"));
        assert_eq!(option.choices.len(), 2);
        assert_eq!(option.choices[0].name.as_deref(), Some("只读"));
        assert_eq!(option.choices[0].description.as_deref(), Some("只读沙箱"));
        assert_eq!(option.choices[0].switch_scope, ModeSwitchScope::LaunchOnly);
        assert!(!option.choices[0].elevated);
        assert!(option.choices[1].elevated);
        assert!(runtime_mode_option_from_json(&json!({
            "id": "model",
            "category": "model",
            "choices": [{"value": "fast", "name": "Fast"}]
        }))
        .is_none());
    }

    #[test]
    fn antigravity_mode_option_merges_native_full_access_choice() {
        use agenta_protocol::{ModeSwitchScope, NativePermissionChoice};

        let choice = |value: &str, name: &str| NativePermissionChoice {
            value: value.into(),
            name: Some(name.into()),
            description: None,
            switch_scope: ModeSwitchScope::Hot,
            elevated: false,
        };
        let option = RuntimeModeOption {
            id: "mode".into(),
            name: "Mode".into(),
            current_value: Some("default".into()),
            choices: vec![
                choice("default", "Default"),
                choice("plan", "Plan"),
                choice("native-full-access", "Spoofed"),
            ],
        };
        let merged = merge_antigravity_mode_option(option.clone(), true);
        assert_eq!(
            merged
                .choices
                .iter()
                .map(|choice| choice.value.as_str())
                .collect::<Vec<_>>(),
            ["default", "plan", "native-full-access"]
        );
        let full = merged.choices.last().unwrap();
        assert_eq!(full.name.as_deref(), Some("完全访问（Turbo / 跳过确认）"));
        assert_eq!(full.switch_scope, ModeSwitchScope::ReconnectIdle);
        assert!(full.elevated);
        assert_eq!(merged.current_value.as_deref(), Some("default"));

        let hidden = merge_antigravity_mode_option(option.clone(), false);
        assert_eq!(
            hidden
                .choices
                .iter()
                .map(|choice| choice.value.as_str())
                .collect::<Vec<_>>(),
            ["default", "plan"]
        );

        let mut reserved = option;
        reserved.current_value = Some("native-full-access".into());
        let hidden = merge_antigravity_mode_option(reserved, false);
        assert_eq!(hidden.current_value, None);
    }

    #[tokio::test]
    async fn dsh_fallback_mode_option_uses_profile_presets_and_launch_env() {
        use agenta_protocol::ModeSwitchScope;
        use std::os::unix::fs::PermissionsExt;

        let root = std::env::temp_dir().join(format!("agenta-detect-dsh-{}", uuid::Uuid::new_v4()));
        let script = root.join("dsh");
        tokio::fs::create_dir_all(&root).await.unwrap();
        tokio::fs::write(
            &script,
            r#"#!/bin/sh
cat <<'YAML'
- id: permission
  name: '@deepseek-ai/dsh-permission-presets'
  config:
    presets:
      read-only: {sandbox: read-only, approval: ask}
      workspace-write: {sandbox: workspace-write, approval: ask}
      danger-full-access: {sandbox: danger-full-access, approval: never}
- id: other
YAML
"#,
        )
        .await
        .unwrap();
        tokio::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755))
            .await
            .unwrap();
        let launch = acp::AcpLaunch {
            program: script.to_string_lossy().into_owned(),
            args: Vec::new(),
            env: vec![("DSH_PERMISSION_MODE".into(), "read-only".into())],
            unset_env: &[],
            label: "DSH detect fixture".into(),
        };
        let option = dsh_fallback_mode_option(&launch, &BTreeMap::new())
            .await
            .expect("dsh fallback mode option");
        assert_eq!(option.id, "dsh-launch-permission");
        assert_eq!(option.name, "权限");
        assert_eq!(option.current_value.as_deref(), Some("read-only"));
        let values: Vec<_> = option
            .choices
            .iter()
            .map(|choice| choice.value.as_str())
            .collect();
        for expected in ["read-only", "workspace-write", "danger-full-access"] {
            assert!(values.contains(&expected), "{values:?}");
        }
        let read_only = option
            .choices
            .iter()
            .find(|choice| choice.value == "read-only")
            .unwrap();
        assert_eq!(read_only.name.as_deref(), Some("只读"));
        assert!(!read_only.elevated);
        let full = option
            .choices
            .iter()
            .find(|choice| choice.value == "danger-full-access")
            .unwrap();
        assert_eq!(full.name.as_deref(), Some("完全访问"));
        assert!(full.elevated);
        assert_eq!(full.switch_scope, ModeSwitchScope::LaunchOnly);
        let _ = tokio::fs::remove_dir_all(&root).await;
    }

    #[tokio::test]
    async fn codex_detect_reads_native_permission_presets_in_isolated_home() {
        use std::os::unix::fs::PermissionsExt;

        let root =
            std::env::temp_dir().join(format!("agenta-detect-codex-{}", uuid::Uuid::new_v4()));
        let script = root.join("codex");
        let source_home = root.join("source");
        let probe_dir = root.join("probe");
        tokio::fs::create_dir_all(&source_home).await.unwrap();
        tokio::fs::create_dir_all(&probe_dir).await.unwrap();
        tokio::fs::write(
            &script,
            r#"#!/bin/sh
while IFS= read -r request; do
    id=${request#*'"id":'}
    id=${id%%,*}
    case "$request" in
        *'"method":"initialize"'*) printf '{"jsonrpc":"2.0","id":%s,"result":{}}\n' "$id" ;;
        *'"method":"initialized"'*) ;;
        *'"method":"permissionProfile/list"'*) printf '{"jsonrpc":"2.0","id":%s,"result":{"data":[{"id":":read-only","allowed":true},{"id":":workspace","allowed":true},{"id":":danger-full-access","allowed":true}]}}\n' "$id" ;;
        *'"method":"configRequirements/read"'*) printf '{"jsonrpc":"2.0","id":%s,"result":{"requirements":null}}\n' "$id" ;;
        *) exit 1 ;;
    esac
done
"#,
        )
        .await
        .unwrap();
        tokio::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755))
            .await
            .unwrap();
        let configured = BTreeMap::from([(
            "AGENTA_RUNTIME_BINARY".to_string(),
            script.to_string_lossy().into_owned(),
        )]);
        let option = probe_codex_permission_mode_option(
            &probe_dir,
            &configured,
            Some(&source_home),
            Duration::from_secs(5),
        )
        .await
        .expect("codex mode option");
        assert_eq!(option.id, "permission_preset");
        assert_eq!(option.name, "权限模式");
        assert_eq!(option.current_value, None);
        assert_eq!(
            option
                .choices
                .iter()
                .map(|choice| choice.value.as_str())
                .collect::<Vec<_>>(),
            [
                "ask-for-approval",
                "auto-accept-edits",
                "approve-for-me",
                "full-access",
                "read-only"
            ]
        );
        assert_eq!(
            option
                .choices
                .iter()
                .filter(|choice| choice.elevated)
                .map(|choice| choice.value.as_str())
                .collect::<Vec<_>>(),
            ["full-access"]
        );
        assert!(probe_dir.join("codex").is_dir());
        let _ = tokio::fs::remove_dir_all(&root).await;
    }

    #[tokio::test]
    async fn codex_permission_probe_times_out_without_blocking_detect() {
        use std::os::unix::fs::PermissionsExt;

        let root = std::env::temp_dir().join(format!(
            "agenta-detect-codex-timeout-{}",
            uuid::Uuid::new_v4()
        ));
        let script = root.join("codex");
        let source_home = root.join("source");
        let probe_dir = root.join("probe");
        tokio::fs::create_dir_all(&source_home).await.unwrap();
        tokio::fs::create_dir_all(&probe_dir).await.unwrap();
        tokio::fs::write(&script, "#!/bin/sh\nread -r request\nexec sleep 5\n")
            .await
            .unwrap();
        tokio::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755))
            .await
            .unwrap();
        let configured = BTreeMap::from([(
            "AGENTA_RUNTIME_BINARY".to_string(),
            script.to_string_lossy().into_owned(),
        )]);
        let option = probe_codex_permission_mode_option(
            &probe_dir,
            &configured,
            Some(&source_home),
            Duration::from_millis(200),
        )
        .await;
        assert!(option.is_none());
        let _ = tokio::fs::remove_dir_all(&root).await;
    }
}
