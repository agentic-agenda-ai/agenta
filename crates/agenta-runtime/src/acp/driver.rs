//! Generic ACP JSON-RPC driver and session lifecycle.
//!
//! This module owns transport framing, initialize/probe handshakes, prompt
//! turn state, permission response channels, and the ACP run loop. Vendor
//! behavior is delegated to [`AcpDialect`](super::dialect::AcpDialect).

use crate::elicitation;
use crate::manager::{
    attachment_prompt, composer_event, native_session_event, resume_notice, status_event,
    ContextNotes, RuntimeAttachment, RuntimeCommand, RuntimeContext, CONTINUE_IN_CONTEXT_PROMPT,
};
use crate::RuntimeEvents;
use agenta_protocol::{
    AcpOptionSelection, ApprovalElicitation, ApprovalKind, ApprovalOption, ApprovalRequest,
    ElicitationMode, ModelInfo, NativePermissionChoice, QuestionDelivery, RuntimeAuthStatus,
    RuntimeKind, RuntimeModeOption, SessionEvent, SessionEventKind, SessionStatus,
};
use anyhow::{anyhow, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use chrono::Utc;
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::fmt::Write as _;
use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{ChildStdin, Command};
use tokio::sync::mpsc;

use super::agenta_tools;
use super::auth::{is_authentication_required, AcpRequestError, AUTHENTICATION_REQUIRED};
use super::dialect::AcpDialect;
use super::dialects;
use super::permissions;
use super::tools::{tool_changes, tool_command, tool_cwd, tool_exit_code, tool_text};

const PROTOCOL_VERSION: u64 = 1;
const CONFIG_TIMEOUT: Duration = Duration::from_secs(10);
const STARTUP_UPDATE_WAIT: Duration = Duration::from_millis(1_500);
const ACP_QUEUED_PROMPT_ACCEPT_DELAY: Duration = Duration::from_millis(300);
pub(super) const ACP_MAX_PROMPT_RETRIES: u8 = 3;
const AGENT_THOUGHT_CHUNK: &str = "agent_thought_chunk";

fn acp_retry_backoff(attempt: u8) -> Duration {
    if cfg!(test) {
        return Duration::from_millis(20);
    }
    match attempt {
        0 => Duration::from_secs(2),
        1 => Duration::from_secs(5),
        _ => Duration::from_secs(10),
    }
}

fn is_unrecoverable_resume_error(error: &anyhow::Error) -> bool {
    if is_authentication_required(error) {
        return true;
    }
    let lower = format!("{error:#}").to_ascii_lowercase();
    [
        "authentication required",
        "unauthenticated",
        "unauthorized",
        "not logged in",
        "login required",
        "eof",
        "broken pipe",
        "closed",
        "connection",
        "timed out",
        "timeout",
        "econnreset",
        "enotfound",
        "unavailable",
    ]
    .iter()
    .any(|pattern| lower.contains(pattern))
}

fn is_transient_prompt_error(message: &str) -> (bool, bool) {
    let lower = message.to_ascii_lowercase();
    if [
        "authentication",
        "unauthorized",
        "unauthenticated",
        "not logged in",
        "login required",
        "invalid params",
        "not found",
        "cancelled",
        "permission denied",
    ]
    .iter()
    .any(|pattern| lower.contains(pattern))
    {
        return (false, false);
    }
    let connection_lost = [
        "econnreset",
        "econnrefused",
        "etimedout",
        "enotfound",
        "eai_again",
        "network",
        "fetch failed",
        "socket hang up",
        "connection reset",
        "connection closed",
        "connection lost",
        "stream disconnected",
        "dns",
        "offline",
        "broken pipe",
    ]
    .iter()
    .any(|pattern| lower.contains(pattern));
    if connection_lost {
        return (true, true);
    }
    let transient = [
        "502",
        "503",
        "504",
        "bad gateway",
        "service unavailable",
        "gateway timeout",
        "overloaded",
        "temporarily unavailable",
        "unavailable",
        "deadline_exceeded",
        "deadline exceeded",
        "timed out",
        "timeout",
    ]
    .iter()
    .any(|pattern| lower.contains(pattern));
    (transient, false)
}

pub(super) fn client_capabilities(supports_elicitation: bool) -> Value {
    let mut capabilities = json!({
        "fs": {"readTextFile": false, "writeTextFile": false},
        "terminal": false
    });
    if supports_elicitation {
        capabilities["elicitation"] = json!({
            "form": {},
            "url": {}
        });
    }
    capabilities
}

pub(super) fn initialize_params(dialect: &dyn AcpDialect) -> Value {
    json!({
        "protocolVersion": PROTOCOL_VERSION,
        "clientCapabilities": client_capabilities(dialect.supports_elicitation()),
        "clientInfo": {
            "name": "agenta",
            "title": "Agenta",
            "version": env!("CARGO_PKG_VERSION")
        }
    })
}

fn emit(tx: &RuntimeEvents, event: SessionEvent) {
    tx.send(event);
}

pub(super) fn simple_event(
    tx: &RuntimeEvents,
    session_id: &str,
    kind: SessionEventKind,
    text: impl Into<String>,
) {
    let mut event = SessionEvent::new(session_id, 0, kind);
    event.text = Some(text.into());
    emit(tx, event);
}

fn emit_acp_error(tx: &RuntimeEvents, session_id: &str, error: AcpRequestError) {
    let mut event = SessionEvent::new(session_id, 0, SessionEventKind::Error);
    event.text = Some(error.message);
    if error.auth_required {
        event.data = Some(json!({"reason": AUTHENTICATION_REQUIRED}));
    }
    emit(tx, event);
}

/// How to start one ACP endpoint.
#[derive(Debug, Clone)]
pub struct AcpLaunch {
    pub program: String,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
    pub unset_env: &'static [&'static str],
    pub label: String,
}

impl AcpLaunch {
    pub(crate) fn command(&self) -> Command {
        let mut command = Command::new(&self.program);
        command.args(&self.args);
        for key in self.unset_env {
            command.env_remove(key);
        }
        for (key, value) in &self.env {
            command.env(key, value);
        }
        command
    }

    pub(super) fn shell(label: impl Into<String>, command: impl Into<String>) -> Self {
        Self {
            unset_env: &[],
            program: "/bin/sh".to_string(),
            args: vec!["-c".to_string(), command.into()],
            env: Vec::new(),
            label: label.into(),
        }
    }
}

pub(super) fn prepend_env(launch: &mut AcpLaunch, vars: Vec<(String, String)>) {
    if vars.is_empty() {
        return;
    }
    let mut merged = vars;
    merged.append(&mut launch.env);
    launch.env = merged;
}

pub(super) fn apply_runtime_env(
    launch: &mut AcpLaunch,
    runtime: RuntimeKind,
    configured: &BTreeMap<String, String>,
) {
    let resolved = crate::runtime_env::resolve_runtime_env(runtime, configured);
    prepend_env(launch, resolved.vars);
}

pub struct AcpProbe {
    pub agent_name: String,
    pub agent_version: String,
    pub models: Vec<ModelInfo>,
    pub efforts: Vec<String>,
    pub mode_option: Option<RuntimeModeOption>,
    pub resume: bool,
    pub load_session: bool,
    pub images: bool,
    pub mcp: bool,
    pub(crate) auth_status: Option<RuntimeAuthStatus>,
}

/// Capabilities advertised by an ACP agent in `initialize`.
#[derive(Debug, Clone, Default)]
pub(super) struct AcpCapabilities {
    pub(super) load_session: bool,
    pub(super) resume: bool,
    pub(super) images: bool,
    pub(super) embedded_context: bool,
    pub(super) mcp: bool,
    pub(super) auth_logout: bool,
    pub(super) auth_methods: Vec<String>,
}

/// ACP requires stdio MCP servers, which is exactly what the bridge is.
pub(super) fn mcp_servers(ctx: &RuntimeContext) -> Value {
    let Some(mcp) = &ctx.mcp else {
        return json!([]);
    };
    let env = mcp
        .env(ctx)
        .into_iter()
        .map(|(name, value)| json!({"name": name, "value": value}))
        .collect::<Vec<_>>();
    json!([{
        "name": "agenta",
        "command": mcp.command.to_string_lossy(),
        "args": [],
        "env": env,
    }])
}

pub(super) fn capabilities_from_init(init: &Value) -> AcpCapabilities {
    let auth_methods = init
        .get("authMethods")
        .and_then(Value::as_array)
        .map(|methods| {
            methods
                .iter()
                .filter_map(|method| method.get("id").and_then(Value::as_str))
                .map(ToString::to_string)
                .collect()
        })
        .unwrap_or_default();
    AcpCapabilities {
        load_session: init
            .pointer("/agentCapabilities/loadSession")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        resume: init
            .pointer("/agentCapabilities/sessionCapabilities/resume")
            .is_some_and(|v| v.is_object() || v.as_bool() == Some(true)),
        images: init
            .pointer("/agentCapabilities/promptCapabilities/image")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        embedded_context: init
            .pointer("/agentCapabilities/promptCapabilities/embeddedContext")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        mcp: init
            .pointer("/agentCapabilities/mcpCapabilities/http")
            .and_then(Value::as_bool)
            .unwrap_or(false)
            || init
                .pointer("/agentCapabilities/mcpCapabilities/sse")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        auth_logout: init.pointer("/agentCapabilities/auth/logout").is_some(),
        auth_methods,
    }
}

pub async fn probe(
    runtime: RuntimeKind,
    launch: &AcpLaunch,
    cwd: &Path,
    timeout: Duration,
) -> Result<AcpProbe> {
    let dialect = dialects::for_acp_runtime(runtime).context("此运行时不使用 ACP")?;
    probe_with_dialect(launch, cwd, timeout, dialect, false).await
}

pub(super) async fn probe_with_dialect(
    launch: &AcpLaunch,
    cwd: &Path,
    timeout: Duration,
    dialect: Arc<dyn AcpDialect>,
    native: bool,
) -> Result<AcpProbe> {
    let (init, composer, auth_status) =
        probe_inner(launch, cwd, dialect.as_ref(), None, false, timeout).await?;
    let capabilities = capabilities_from_init(&init);
    dialect.validate_probe(native, &capabilities)?;
    let options: Vec<_> = composer
        .selectors()
        .map(|(option, _)| option.clone())
        .collect();
    let (models, efforts) = models_from_config(&options);
    let mode_option = composer
        .data
        .get("options")
        .and_then(Value::as_array)
        .and_then(|options| options.iter().find(|option| option["category"] == "mode"))
        .and_then(runtime_mode_option_from_json);
    Ok(AcpProbe {
        agent_name: init
            .pointer("/agentInfo/name")
            .and_then(Value::as_str)
            .unwrap_or(&launch.label)
            .to_string(),
        agent_version: init
            .pointer("/agentInfo/version")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        models,
        efforts,
        mode_option,
        resume: capabilities.resume,
        load_session: capabilities.load_session,
        images: capabilities.images,
        mcp: capabilities.mcp,
        auth_status,
    })
}

pub(super) async fn probe_inner(
    launch: &AcpLaunch,
    cwd: &Path,
    dialect: &dyn AcpDialect,
    meta: Option<Value>,
    wait_for_updates: bool,
    timeout: Duration,
) -> Result<(Value, AcpComposerState, Option<RuntimeAuthStatus>)> {
    let mut child = launch
        .command()
        .current_dir(cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .with_context(|| format!("启动 {} 失败", launch.label))?;
    let stdin = child.stdin.take().context("ACP stdin 不可用")?;
    let stdout = child.stdout.take().context("ACP stdout 不可用")?;
    let mut probe = ProbeConnection {
        stdin,
        lines: BufReader::new(stdout).lines(),
    };
    let deadline = tokio::time::Instant::now() + timeout;
    let (init, session, early_updates, auth_status) = tokio::time::timeout_at(deadline, async {
        let (init, _) = probe
            .request(1, "initialize", initialize_params(dialect))
            .await?;
        let auth_status = dialect.detect_auth(&mut probe, &init, deadline).await?;
        // Antigravity may return a session ID and model options without a login.
        // Keep this probe non-interactive and use explicit auth evidence only.
        let mut params = json!({"cwd": cwd, "mcpServers": []});
        if let Some(meta) = meta {
            params["_meta"] = meta;
        }
        let (session, updates) = probe.request(2, "session/new", params).await?;
        Ok::<_, anyhow::Error>((init, session, updates, auth_status))
    })
    .await
    .context("ACP 会话启动探测超时")??;
    let session_id = session["sessionId"]
        .as_str()
        .filter(|id| !id.is_empty())
        .context("session/new 没有返回 sessionId")?;
    let mut composer = AcpComposerState::default();
    for message in early_updates {
        if let Some(update) = probe_update(&message, session_id, dialect) {
            composer.apply(update, dialect);
        }
    }
    // A setup response follows any updates buffered while waiting for it.
    composer.apply(AcpComposerUpdate::from_state(&session, dialect), dialect);
    if wait_for_updates {
        // Commands and config may be advertised asynchronously after session/new.
        let update_deadline = deadline.min(tokio::time::Instant::now() + STARTUP_UPDATE_WAIT);
        let updates = tokio::time::timeout_at(update_deadline, async {
            while let Some(message) = probe.next_message().await? {
                if let Some(update) = probe_update(&message, session_id, dialect) {
                    composer.apply(update, dialect);
                }
            }
            Ok::<(), anyhow::Error>(())
        })
        .await;
        if let Ok(result) = updates {
            result?;
        }
    }
    // session/close is optional. Closing stdio also lets standard agents exit.
    let _ = tokio::time::timeout(Duration::from_millis(250), async {
        write_line(&mut probe.stdin, &json!({
            "jsonrpc": "2.0", "id": 3, "method": "session/close", "params": {"sessionId": session_id}
        })).await?;
        drop(probe);
        child.wait().await?;
        Ok::<(), anyhow::Error>(())
    }).await;
    let _ = child.kill().await;
    Ok((init, composer, auth_status))
}

fn probe_update(
    message: &Value,
    session_id: &str,
    dialect: &dyn AcpDialect,
) -> Option<AcpComposerUpdate> {
    let params = &message["params"];
    if message["method"] != "session/update" || params["sessionId"] != session_id {
        return None;
    }
    let update = &params["update"];
    let kind = update["sessionUpdate"].as_str()?;
    // Usage belongs to the probe session, not the shared model catalog.
    if kind == "usage_update" {
        return None;
    }
    composer_update(kind, update, dialect)
}

pub(super) struct ProbeConnection {
    pub(super) stdin: ChildStdin,
    pub(super) lines: tokio::io::Lines<BufReader<tokio::process::ChildStdout>>,
}

impl ProbeConnection {
    pub(super) async fn next_message(&mut self) -> Result<Option<Value>> {
        while let Some(line) = self.lines.next_line().await? {
            let Ok(message) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if let (Some(method), Some(id)) = (message["method"].as_str(), message.get("id")) {
                if method == "session/request_permission" {
                    write_line(&mut self.stdin, &json!({
                        "jsonrpc": "2.0", "id": id, "result": {"outcome": {"outcome": "cancelled"}}
                    })).await?;
                } else if method == "elicitation/create" {
                    write_line(
                        &mut self.stdin,
                        &json!({
                            "jsonrpc": "2.0", "id": id, "result": {"action": "cancel"}
                        }),
                    )
                    .await?;
                } else {
                    respond_error_line(&mut self.stdin, id.clone()).await?;
                }
            } else {
                return Ok(Some(message));
            }
        }
        Ok(None)
    }

    pub(super) async fn request(
        &mut self,
        id: u64,
        method: &str,
        params: Value,
    ) -> Result<(Value, Vec<Value>)> {
        write_line(
            &mut self.stdin,
            &json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}),
        )
        .await?;
        let mut updates = Vec::new();
        while let Some(message) = self.next_message().await? {
            if message["id"].as_u64() == Some(id) && message.get("method").is_none() {
                if let Some(error) = message.get("error") {
                    return Err(AcpRequestError::new(method, error).into());
                }
                return Ok((message["result"].clone(), updates));
            }
            if message["method"] == "session/update" {
                updates.push(message);
            }
        }
        Err(anyhow!("ACP 在 {method} 前退出"))
    }
}

pub(super) fn flatten_options(option: &Value) -> Vec<Value> {
    let Some(items) = option.get("options").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in items {
        if let Some(group) = item.get("options").and_then(Value::as_array) {
            out.extend(group.iter().cloned());
        } else if item.get("value").is_some() {
            out.push(item.clone());
        }
    }
    out
}

fn is_model_option(option: &Value) -> bool {
    match option["category"].as_str() {
        Some(category) => category == "model",
        None => option["id"] == "model",
    }
}

fn model_select(options: &[Value]) -> Option<&Value> {
    options
        .iter()
        .find(|option| is_model_option(option) && is_select(option))
}

pub(super) fn has_config_choice(option: &Value, value: &str) -> bool {
    flatten_options(option)
        .iter()
        .any(|entry| entry["value"].as_str() == Some(value))
}

fn is_effort_option(option: &Value) -> bool {
    option["category"] == "thought_level"
        || matches!(option["id"].as_str(), Some("reasoning_effort" | "effort"))
}

fn option_category(option: &Value) -> &str {
    if is_model_option(option) {
        "model"
    } else if is_effort_option(option) {
        "thought_level"
    } else {
        option["category"].as_str().unwrap_or_else(|| {
            if option["id"] == "mode" {
                "mode"
            } else {
                "other"
            }
        })
    }
}

fn is_select(option: &Value) -> bool {
    option["id"].as_str().is_some_and(|id| !id.is_empty())
        && option.get("type").is_none_or(|kind| kind == "select")
}

/// Convert the normalized catalog option shape into the lightweight snapshot
/// carried on `RuntimeInfo` so new sessions can render before probing.
pub(crate) fn runtime_mode_option_from_json(option: &Value) -> Option<RuntimeModeOption> {
    if option["category"] != "mode" && option["id"] != "mode" {
        return None;
    }
    let id = option["id"].as_str().filter(|id| !id.is_empty())?;
    let name = option["name"]
        .as_str()
        .filter(|name| !name.is_empty())
        .unwrap_or(id);
    let choices =
        serde_json::from_value::<Vec<NativePermissionChoice>>(option["choices"].clone()).ok()?;
    Some(RuntimeModeOption {
        id: id.to_owned(),
        name: name.to_owned(),
        current_value: option["currentValue"]
            .as_str()
            .filter(|value| !value.is_empty())
            .map(str::to_owned),
        choices,
    })
}

pub(super) fn models_from_config(config_options: &[Value]) -> (Vec<ModelInfo>, Vec<String>) {
    let mut models = Vec::new();
    let mut efforts = Vec::new();
    for option in config_options {
        if is_model_option(option) {
            let current = option
                .get("currentValue")
                .and_then(Value::as_str)
                .unwrap_or("");
            for entry in flatten_options(option) {
                let value = entry
                    .get("value")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                if value.is_empty() {
                    continue;
                }
                models.push(ModelInfo {
                    custom: false,
                    id: value.clone(),
                    name: entry
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or(&value)
                        .to_string(),
                    description: entry
                        .get("description")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string(),
                    is_default: value == current,
                    efforts: Vec::new(),
                    default_effort: None,
                    codex_fast: false,
                });
            }
        } else if is_effort_option(option) {
            for entry in flatten_options(option) {
                if let Some(value) = entry.get("value").and_then(Value::as_str) {
                    if !value.is_empty() {
                        efforts.push(value.to_string());
                    }
                }
            }
        }
    }
    let default_effort = config_options
        .iter()
        .find(|option| is_effort_option(option))
        .and_then(|option| option["currentValue"].as_str())
        .map(str::trim)
        .filter(|value| !value.is_empty());
    for model in &mut models {
        model.efforts = efforts.clone();
        model.default_effort = default_effort.map(str::to_owned);
    }
    (models, efforts)
}

fn explicit_model_provider(state: &Value) -> Option<&str> {
    state["modelProvider"]
        .as_str()
        .or_else(|| state["provider"].as_str())
        .or_else(|| {
            state
                .pointer("/_meta/modelProvider")
                .and_then(Value::as_str)
        })
        .filter(|provider| !provider.is_empty())
}

pub(super) fn session_composer_data(state: &Value, dialect: &dyn AcpDialect) -> Map<String, Value> {
    let options = state["configOptions"].as_array();
    let model_option = options.and_then(|options| options.iter().find(|o| is_model_option(o)));
    let models = &state["models"];
    let model = model_option
        .and_then(|option| option["currentValue"].as_str())
        .filter(|model| !model.is_empty())
        .or_else(|| models["currentModelId"].as_str())
        .or_else(|| state["currentModelId"].as_str())
        .or_else(|| state["modelId"].as_str())
        .or_else(|| state["model"].as_str());
    let mut data = Map::new();
    if let Some(model) = model.filter(|model| !model.is_empty()) {
        // DSH encodes the provider key and model ID together as its config value.
        let identity = dialect.model_identity(model);
        let selected = model_option
            .map(flatten_options)
            .and_then(|entries| entries.into_iter().find(|entry| entry["value"] == model));
        let legacy = models["availableModels"]
            .as_array()
            .and_then(|entries| entries.iter().find(|entry| entry["modelId"] == model));
        let (model, provider) = match &identity {
            Some((provider, model)) if !model.is_empty() => {
                (model.as_str(), Some(provider.as_str()))
            }
            _ => (model, None),
        };
        data.insert("model".into(), json!(model));
        if let Some(provider) = provider
            .filter(|provider| !provider.is_empty())
            .or_else(|| selected.as_ref().and_then(explicit_model_provider))
            .or_else(|| model_option.and_then(explicit_model_provider))
            .or_else(|| legacy.and_then(explicit_model_provider))
            .or_else(|| explicit_model_provider(state))
        {
            data.insert("modelProvider".into(), json!(provider));
        }
    } else if let Some(provider) = explicit_model_provider(state) {
        data.insert("modelProvider".into(), json!(provider));
    }
    let effort = options
        .and_then(|options| options.iter().find(|o| is_effort_option(o)))
        .and_then(|option| option["currentValue"].as_str())
        .or_else(|| state["effort"].as_str());
    if let Some(effort) = effort {
        data.insert("effort".into(), json!(effort));
    }
    data
}

fn available_commands(update: &Value) -> Option<Map<String, Value>> {
    let commands: Vec<Value> = update["availableCommands"]
        .as_array()?
        .iter()
        .filter_map(|command| {
            let name = command["name"].as_str()?.trim_start_matches('/');
            let description = command["description"].as_str()?;
            if name.is_empty() || name.contains('/') || name.chars().any(char::is_whitespace) {
                return None;
            }
            let mut item = json!({"name": name, "description": description});
            if let Some(hint) = command.pointer("/input/hint").and_then(Value::as_str) {
                item["inputHint"] = json!(hint);
            }
            Some(item)
        })
        .collect();
    Some(Map::from_iter([("commands".into(), json!(commands))]))
}

#[derive(Default)]
pub(super) struct AcpComposerUpdate {
    pub(super) data: Map<String, Value>,
    config_options: Option<Vec<Value>>,
    legacy_model: Option<Value>,
    legacy_mode: Option<Value>,
    current_model: Option<String>,
    current_mode: Option<String>,
}

impl AcpComposerUpdate {
    fn from_state(state: &Value, dialect: &dyn AcpDialect) -> Self {
        let mut data = session_composer_data(state, dialect);
        if let Some(commands) = available_commands(state) {
            data.extend(commands);
        }
        Self {
            data,
            config_options: state["configOptions"].as_array().cloned(),
            legacy_model: legacy_option(
                state,
                "model",
                "models",
                "availableModels",
                "modelId",
                "currentModelId",
            ),
            legacy_mode: legacy_option(
                state,
                "mode",
                "modes",
                "availableModes",
                "id",
                "currentModeId",
            ),
            current_model: state["currentModelId"].as_str().map(str::to_owned),
            current_mode: state["currentModeId"].as_str().map(str::to_owned),
        }
    }
}

pub(super) fn composer_update(
    kind: &str,
    update: &Value,
    dialect: &dyn AcpDialect,
) -> Option<AcpComposerUpdate> {
    if kind == "usage_update" {
        return context_usage(update).map(|usage| AcpComposerUpdate {
            data: Map::from_iter([("contextUsage".into(), usage)]),
            ..Default::default()
        });
    }
    matches!(
        kind,
        "available_commands_update"
            | "config_option_update"
            | "session_info_update"
            | "current_model_update"
            | "current_mode_update"
    )
    .then(|| AcpComposerUpdate::from_state(update, dialect))
}

fn legacy_option(
    state: &Value,
    id: &str,
    field: &str,
    choices_field: &str,
    value_field: &str,
    current_field: &str,
) -> Option<Value> {
    let state = state.get(field)?.as_object()?;
    let choices = state
        .get(choices_field)
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|entry| {
            let value = entry[value_field].as_str()?;
            let mut choice = entry.clone();
            choice["value"] = json!(value);
            Some(choice)
        })
        .collect::<Vec<_>>();
    Some(json!({
        "id": id, "category": id, "type": "select",
        "name": if id == "model" { "Model" } else { "Mode" },
        "currentValue": state.get(current_field), "options": choices,
    }))
}

#[derive(Clone, Copy)]
pub(super) enum AcpOptionTransport {
    Config,
    LegacyModel,
    LegacyMode,
}

#[derive(Default)]
pub(super) struct AcpComposerState {
    pub(super) data: Map<String, Value>,
    config_options: Vec<Value>,
    legacy_model: Option<Value>,
    legacy_mode: Option<Value>,
    last_reported_mode: Option<String>,
}

impl AcpComposerState {
    pub(super) fn selectors(&self) -> impl Iterator<Item = (&Value, AcpOptionTransport)> {
        self.config_options
            .iter()
            .filter(|option| is_select(option))
            .map(|option| (option, AcpOptionTransport::Config))
            .chain(
                self.legacy_model
                    .as_ref()
                    .map(|option| (option, AcpOptionTransport::LegacyModel)),
            )
            .chain(
                self.legacy_mode
                    .as_ref()
                    .map(|option| (option, AcpOptionTransport::LegacyMode)),
            )
    }

    pub(super) fn selector(&self, id: &str) -> Option<(&Value, AcpOptionTransport)> {
        self.selectors().find(|(option, _)| option["id"] == id)
    }

    pub(super) fn model(&self) -> Option<&Value> {
        model_select(&self.config_options).or(self.legacy_model.as_ref())
    }

    pub(super) fn mode(&self) -> Option<&Value> {
        self.selectors()
            .find(|(option, _)| option_category(option) == "mode")
            .map(|(option, _)| option)
    }

    pub(super) fn apply(
        &mut self,
        update: AcpComposerUpdate,
        dialect: &dyn AcpDialect,
    ) -> Map<String, Value> {
        let AcpComposerUpdate {
            mut data,
            config_options,
            legacy_model,
            legacy_mode,
            current_model,
            current_mode,
        } = update;
        let rebuild = config_options.is_some()
            || legacy_model.is_some()
            || legacy_mode.is_some()
            || current_model.is_some()
            || current_mode.is_some();
        if let Some(options) = config_options {
            self.config_options = dialect.normalize_config_options(options);
        }
        if let Some(model) = legacy_model {
            self.legacy_model = Some(model);
        }
        if let Some(mode) = legacy_mode {
            self.legacy_mode = Some(mode);
        }
        // Once a modern option replaces a legacy selector, removing it must
        // not bring back the legacy values from session setup.
        if model_select(&self.config_options).is_some() {
            self.legacy_model = None;
        }
        if self
            .config_options
            .iter()
            .any(|option| is_select(option) && option_category(option) == "mode")
        {
            self.legacy_mode = None;
        }
        if let (Some(model), Some(current)) = (&mut self.legacy_model, current_model.as_ref()) {
            model["currentValue"] = json!(current);
        }
        if let (Some(mode), Some(current)) = (&mut self.legacy_mode, current_mode.as_ref()) {
            mode["currentValue"] = json!(current);
        }
        for option in &mut self.config_options {
            let current = match option_category(option) {
                "model" => current_model.as_ref(),
                "mode" => current_mode.as_ref(),
                _ => None,
            };
            if let Some(current) = current {
                option["currentValue"] = json!(current);
            }
            dialect.strip_reserved_mode(option);
        }
        if let Some(mode) = &mut self.legacy_mode {
            dialect.strip_reserved_mode(mode);
        }
        if rebuild {
            // A current_mode_update may report a mode without providing choices.
            if let Some(mode) = self
                .mode()
                .and_then(|option| option["currentValue"].as_str())
                .filter(|mode| !dialect.is_reserved_mode_value(*mode))
                .map(str::to_owned)
                .or_else(|| {
                    current_mode.filter(|mode| !dialect.is_reserved_mode_value(mode.as_str()))
                })
            {
                self.last_reported_mode = Some(mode);
            }
            let model = self.model();
            let choices = model
                .into_iter()
                .flat_map(flatten_options)
                .filter_map(|entry| {
                    let mut choice = format_choice(&entry, "id")?;
                    let id = choice["id"].as_str()?;
                    let identity = dialect.model_identity(id);
                    if let Some(provider) = explicit_model_provider(&entry)
                        .or_else(|| {
                            identity
                                .as_ref()
                                .map(|(provider, _)| provider.as_str())
                                .filter(|p| !p.is_empty())
                        })
                        .or_else(|| model.and_then(explicit_model_provider))
                    {
                        choice["provider"] = json!(provider);
                    }
                    Some(choice)
                })
                .collect::<Vec<_>>();
            data.insert("modelChoices".into(), json!(choices));
            data.insert(
                "modelChoiceId".into(),
                json!(model.and_then(|option| option["currentValue"].as_str())),
            );

            let options: Vec<_> = self.selectors().map(|(option, _)| option).collect();
            let derived = session_composer_data(&json!({"configOptions": options}), dialect);
            for (key, value) in derived {
                data.entry(key).or_insert(value);
            }
            data.insert(
                "options".into(),
                json!(options
                    .into_iter()
                    .filter_map(|option| {
                        let id = option["id"].as_str()?;
                        let choices = flatten_options(option)
                            .iter()
                            .filter_map(|entry| {
                                let mut choice = format_choice(entry, "value")?;
                                if option_category(option) == "mode" {
                                    choice["switchScope"] = json!("hot");
                                    choice["elevated"] = json!(entry["elevated"] == true ||
                                        choice["value"].as_str().is_some_and(permissions::is_unrestricted_mode));
                                }
                                Some(choice)
                            })
                            .collect::<Vec<_>>();
                        if choices.is_empty() {
                            return None;
                        }
                        let mut result = json!({
                            "id": id, "category": option_category(option),
                            "name": option["name"].as_str().unwrap_or(id),
                            "currentValue": option["currentValue"].as_str(), "choices": choices,
                        });
                        if let Some(description) = option["description"].as_str() {
                            result["description"] = json!(description);
                        }
                        Some(result)
                    })
                    .collect::<Vec<_>>()),
            );
        }

        if data
            .get("model")
            .is_some_and(|model| self.data.get("model") != Some(model))
        {
            data.entry("modelProvider").or_insert(Value::Null);
        }
        data.retain(|key, value| self.data.get(key) != Some(value));
        self.data.extend(data.clone());
        data
    }
}

fn format_choice(entry: &Value, key: &str) -> Option<Value> {
    let value = entry["value"].as_str().filter(|value| !value.is_empty())?;
    let mut choice = json!({key: value, "name": entry["name"].as_str().unwrap_or(value)});
    if let Some(description) = entry["description"].as_str() {
        choice["description"] = json!(description);
    }
    Some(choice)
}

pub(super) fn context_usage(update: &Value) -> Option<Value> {
    const MAX_SAFE_INTEGER: u64 = (1_u64 << 53) - 1;
    let mut data = Map::new();
    for (field, key) in [("used", "usedTokens"), ("size", "contextWindowTokens")] {
        if let Some(value) = update[field]
            .as_u64()
            .filter(|value| *value <= MAX_SAFE_INTEGER)
        {
            if field == "used" || value > 0 {
                data.insert(key.into(), json!(value));
            }
        }
    }
    (!data.is_empty()).then_some(Value::Object(data))
}

pub(super) fn attachment_uri(path: &Path) -> Option<String> {
    let path = std::path::absolute(path).ok()?;
    let mut uri = String::from("file://");
    for &byte in path.as_os_str().as_encoded_bytes() {
        if byte.is_ascii_alphanumeric() || b"/-._~".contains(&byte) {
            uri.push(char::from(byte));
        } else {
            let _ = write!(uri, "%{byte:02X}");
        }
    }
    Some(uri)
}

async fn attachment_block(
    attachment: &RuntimeAttachment,
    capabilities: &AcpCapabilities,
) -> Option<Value> {
    const MAX_EMBEDDED_TEXT_BYTES: usize = 64 * 1024;
    let mime = attachment.mime_type.as_str();
    let image = capabilities.images
        && matches!(
            mime,
            "image/png" | "image/jpeg" | "image/gif" | "image/webp"
        );
    if !image && !capabilities.embedded_context {
        return None;
    }
    // The daemon has already checked the size and staged these files.
    let bytes = tokio::fs::read(&attachment.path).await.ok()?;
    if image {
        return Some(json!({"type": "image", "mimeType": mime, "data": STANDARD.encode(&bytes)}));
    }
    let uri = attachment_uri(&attachment.path)?;
    let mut resource = json!({"uri": uri, "mimeType": mime});
    match std::str::from_utf8(&bytes) {
        Ok(text)
            if !text
                .chars()
                .any(|c| c.is_control() && !matches!(c, '\t' | '\r' | '\n')) =>
        {
            if text.len() > MAX_EMBEDDED_TEXT_BYTES {
                return None;
            }
            resource["text"] = json!(text);
        }
        _ => resource["blob"] = json!(STANDARD.encode(&bytes)),
    }
    Some(json!({"type": "resource", "resource": resource}))
}

pub(super) fn native_slash_prompt(text: &str) -> bool {
    // T3 Code's ContextHandoffDelivery treats a second slash as part of a file path.
    text.split_whitespace()
        .next()
        .and_then(|word| word.strip_prefix('/'))
        .is_some_and(|command| !command.is_empty() && !command.contains('/'))
}

pub(super) async fn prompt_params(
    session_id: &str,
    text: &str,
    attachments: &[RuntimeAttachment],
    capabilities: &AcpCapabilities,
    dialect: &dyn AcpDialect,
    context: Option<&ContextNotes>,
) -> Value {
    let mut prompt = Vec::new();
    let mut fallback = Vec::new();
    for attachment in attachments {
        if let Some(block) = attachment_block(attachment, capabilities).await {
            prompt.push(block);
        } else {
            fallback.push(attachment.clone());
        }
    }
    let preview = attachment_prompt("", &fallback).await;
    if native_slash_prompt(text) {
        // Neither tags nor attachment previews may precede a native command.
        if !preview.is_empty() {
            prompt.insert(0, json!({"type": "text", "text": preview}));
        }
        prompt.insert(0, json!({"type": "text", "text": text}));
    } else if context.is_some_and(|notes| !notes.is_empty()) || !preview.is_empty() {
        let background = dialect.inject_context(context, &preview);
        prompt.insert(0, json!({"type": "text", "text": background}));
        if !text.is_empty() {
            prompt.push(
                json!({"type": "text", "text": format!("<user_message>\n{text}\n</user_message>")}),
            );
        }
    } else if !text.is_empty() || prompt.is_empty() {
        prompt.insert(0, json!({"type": "text", "text": text}));
    }
    json!({"sessionId": session_id, "prompt": prompt})
}

pub(super) async fn write_line(stdin: &mut ChildStdin, value: &Value) -> Result<()> {
    let mut line = serde_json::to_vec(value)?;
    line.push(b'\n');
    stdin.write_all(&line).await?;
    stdin.flush().await?;
    Ok(())
}

pub(super) async fn respond_error_line(stdin: &mut ChildStdin, id: Value) -> Result<()> {
    write_line(
        stdin,
        &json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": {"code": -32601, "message": "Agenta probe does not support client methods"}
        }),
    )
    .await
}

struct PendingPermission {
    approval_id: String,
    request: ApprovalRequest,
    request_id: Value,
    options: Vec<Value>,
}

struct PendingElicitation {
    approval_id: String,
    request: ApprovalRequest,
    request_id: Value,
    elicitation: ApprovalElicitation,
}

enum PendingApproval {
    Permission(PendingPermission),
    Elicitation(PendingElicitation),
}

impl PendingApproval {
    fn approval_id(&self) -> &str {
        match self {
            Self::Permission(pending) => &pending.approval_id,
            Self::Elicitation(pending) => &pending.approval_id,
        }
    }

    fn request(&self) -> &ApprovalRequest {
        match self {
            Self::Permission(pending) => &pending.request,
            Self::Elicitation(pending) => &pending.request,
        }
    }

    fn request_id(&self) -> &Value {
        match self {
            Self::Permission(pending) => &pending.request_id,
            Self::Elicitation(pending) => &pending.request_id,
        }
    }
}

#[derive(Debug)]
pub struct AcpOptionConfirmation {
    pub model_id: Option<String>,
    pub selections: Vec<AcpOptionSelection>,
}

struct ThoughtBlock {
    item_id: String,
    native_message_id: Option<String>,
}

impl ThoughtBlock {
    fn event(&self, session_id: &str, kind: SessionEventKind) -> SessionEvent {
        SessionEvent::new(session_id, 0, kind)
            .data(json!({"source": AGENT_THOUGHT_CHUNK, "itemId": self.item_id}))
    }
}

struct PendingAcpSteer {
    text: String,
    attachments: Vec<RuntimeAttachment>,
    queue_id: Option<String>,
    event_data: Option<Value>,
}

#[derive(Clone)]
struct PendingAcpQuestion {
    request_id: String,
    turn_id: Option<String>,
    questions: Vec<(String, String)>,
}

struct DeferredAcpQuestion {
    tool_call_id: String,
    turn_id: Option<String>,
    title: Option<String>,
    questions: Vec<Value>,
    prompts: Vec<(String, String)>,
}

/// A question answer sent through `Send` or `Steer` carries the agentad
/// `questionAnswer` metadata. agentad records the complete `QuestionResolved`
/// after delivery succeeds, so the driver only clears its local pending state.
fn answers_pending_question(event_data: Option<&Value>, request_id: &str) -> bool {
    event_data
        .and_then(|data| data.pointer("/questionAnswer/actionId"))
        .and_then(Value::as_str)
        == Some(request_id)
}

struct PendingAcpWarning {
    text: String,
    message_id: Value,
}

struct ActiveAcpPrompt {
    delivers_context: bool,
    turn_id: String,
    // Replay the exact enriched prompt only until the provider starts producing output.
    retry_params: Option<Value>,
    retry_count: u8,
    cancel_requested: bool,
    continuation: bool,
}

pub(super) struct AcpClient {
    stdin: ChildStdin,
    next_id: u64,
    session_id: Option<String>,
    capabilities: AcpCapabilities,
    pub(super) composer: AcpComposerState,
    pub(super) dialect: Arc<dyn AcpDialect>,
    setup_composer_updates: Vec<(String, AcpComposerUpdate)>,
    pending_prompt_id: Option<u64>,
    active_prompt: Option<ActiveAcpPrompt>,
    pending_retry_deadline: Option<tokio::time::Instant>,
    pending_queued_message: Option<SessionEvent>,
    pending_queued_deadline: Option<tokio::time::Instant>,
    pending_steer: Option<PendingAcpSteer>,
    pending_question: Option<PendingAcpQuestion>,
    deferred_question: Option<DeferredAcpQuestion>,
    suppressed_question_tools: HashSet<String>,
    pending_context: ContextNotes,
    pending_permissions: VecDeque<PendingApproval>,
    pub(super) native_full_access: bool,
    // A startup selector can still describe the old (more privileged) mode.
    // Publish one confirmed snapshot, or none if restoration fails.
    pending_startup_composer: Option<Map<String, Value>>,
    // Startup can revisit the same saved mode or Agent default; emit one notice per fallback.
    emitted_permission_fallbacks: HashSet<(String, Option<String>, String)>,
    started_tools: HashSet<String>,
    tool_meta: HashMap<String, Value>,
    assistant_text: String,
    pending_warning: Option<PendingAcpWarning>,
    thought: Option<ThoughtBlock>,
    /// `session/load` replays history. Suppress those updates so Agenta does
    /// not duplicate the timeline it already persisted.
    suppress_updates: bool,
}

impl AcpClient {
    fn publish_composer(
        &mut self,
        tx: &RuntimeEvents,
        session_id: &str,
        update: AcpComposerUpdate,
    ) {
        let mut data = self.composer.apply(update, self.dialect.as_ref());
        if self.dialect.reports_permission_mode() {
            self.dialect.decorate_composer_permissions(
                &mut data,
                &self.composer.data,
                self.native_full_access,
            );
            match self.reported_permission_mode() {
                Some((config_id, value)) => {
                    let mode = json!(value);
                    let config_id = json!(config_id);
                    if self.composer.data.get("permissionMode") != Some(&mode)
                        || self.composer.data.get("permissionModeConfigId") != Some(&config_id)
                    {
                        data.insert("permissionMode".into(), mode.clone());
                        data.insert("permissionModeConfigId".into(), config_id.clone());
                        self.composer.data.insert("permissionMode".into(), mode);
                        self.composer
                            .data
                            .insert("permissionModeConfigId".into(), config_id);
                    }
                }
                None => {
                    if self
                        .composer
                        .data
                        .get("permissionMode")
                        .is_some_and(|value| !value.is_null())
                    {
                        data.insert("permissionMode".into(), Value::Null);
                        data.insert("permissionModeConfigId".into(), Value::Null);
                        self.composer
                            .data
                            .insert("permissionMode".into(), Value::Null);
                        self.composer
                            .data
                            .insert("permissionModeConfigId".into(), Value::Null);
                    }
                }
            }
        }
        if let Some(startup) = self.pending_startup_composer.as_mut() {
            startup.extend(data);
        } else if !data.is_empty() {
            emit(tx, composer_event(session_id, Value::Object(data)));
        }
    }

    fn reported_permission_mode(&self) -> Option<(String, String)> {
        if self.native_full_access {
            return self
                .dialect
                .reserved_mode_value()
                .map(|value| (permissions::MODE_CONFIG_ID.to_string(), value.to_string()));
        }
        let option = self.composer.mode()?;
        let value = option["currentValue"].as_str()?;
        if self.dialect.is_reserved_mode_value(value) {
            return None;
        }
        Some((option["id"].as_str()?.to_string(), value.to_string()))
    }

    pub(super) fn effective_permission_mode(&self) -> Option<String> {
        if self.native_full_access {
            return self.dialect.reserved_mode_value().map(str::to_owned);
        }
        self.composer
            .mode()
            .and_then(|option| option["currentValue"].as_str())
            .filter(|value| !self.dialect.is_reserved_mode_value(*value))
            .map(str::to_owned)
            .or_else(|| self.composer.last_reported_mode.clone())
    }

    async fn send_request(&mut self, method: &str, params: Value) -> Result<u64> {
        let id = self.next_id;
        self.next_id += 1;
        write_line(
            &mut self.stdin,
            &json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": method,
                "params": params
            }),
        )
        .await?;
        Ok(id)
    }

    async fn send_notification(&mut self, method: &str, params: Value) -> Result<()> {
        write_line(
            &mut self.stdin,
            &json!({
                "jsonrpc": "2.0",
                "method": method,
                "params": params
            }),
        )
        .await
    }

    async fn respond(&mut self, id: Value, result: Value) -> Result<()> {
        write_line(
            &mut self.stdin,
            &json!({"jsonrpc": "2.0", "id": id, "result": result}),
        )
        .await
    }

    async fn respond_error(&mut self, id: Value, code: i64, message: &str) -> Result<()> {
        write_line(
            &mut self.stdin,
            &json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": {"code": code, "message": message}
            }),
        )
        .await
    }

    async fn request_until(
        &mut self,
        msg_rx: &mut mpsc::UnboundedReceiver<Value>,
        method: &str,
        params: Value,
        tx: &RuntimeEvents,
        ctx: &RuntimeContext,
    ) -> Result<Value> {
        let id = self.send_request(method, params).await?;
        loop {
            let Some(message) = msg_rx.recv().await else {
                return Err(anyhow!("ACP 进程已退出"));
            };
            if message.get("method").is_none()
                && message.get("id").and_then(Value::as_u64) == Some(id)
            {
                if let Some(error) = message.get("error") {
                    return Err(AcpRequestError::new(method, error).into());
                }
                return Ok(message.get("result").cloned().unwrap_or(Value::Null));
            }
            self.handle_message(message, tx, ctx).await?;
        }
    }

    pub(super) async fn set_option(
        &mut self,
        msg_rx: &mut mpsc::UnboundedReceiver<Value>,
        config_id: &str,
        value: &str,
        tx: &RuntimeEvents,
        ctx: &RuntimeContext,
    ) -> Result<AcpOptionConfirmation> {
        let (_, transport) = self
            .composer
            .selector(config_id)
            .filter(|(option, _)| {
                has_config_choice(option, value)
                    || (is_model_option(option)
                        && crate::runtime_env::is_custom_model(&ctx.runtime_env, value))
            })
            .ok_or_else(|| anyhow!("ACP 会话没有提供所选配置值"))?;
        let session_id = self
            .session_id
            .as_deref()
            .ok_or_else(|| anyhow!("ACP session 尚未创建"))?;
        let (method, params) = match transport {
            AcpOptionTransport::Config => (
                "session/set_config_option",
                json!({"sessionId": session_id, "configId": config_id, "value": value}),
            ),
            AcpOptionTransport::LegacyModel => (
                "session/set_model",
                json!({"sessionId": session_id, "modelId": value}),
            ),
            AcpOptionTransport::LegacyMode => (
                "session/set_mode",
                json!({"sessionId": session_id, "modeId": value}),
            ),
        };
        let state = tokio::time::timeout(
            CONFIG_TIMEOUT,
            self.request_until(msg_rx, method, params, tx, ctx),
        )
        .await
        .context("等待 ACP 配置确认超时")??;
        let mut update = AcpComposerUpdate::from_state(&state, self.dialect.as_ref());
        let accepted = match transport {
            AcpOptionTransport::Config => update.config_options.as_ref().is_some_and(|options| {
                options
                    .iter()
                    .any(|option| option["id"] == config_id && option["currentValue"] == value)
            }),
            // These legacy methods acknowledge success with an empty result.
            AcpOptionTransport::LegacyModel => {
                if update.legacy_model.is_none() {
                    update
                        .current_model
                        .get_or_insert_with(|| value.to_string());
                }
                true
            }
            AcpOptionTransport::LegacyMode => {
                if update.legacy_mode.is_none() {
                    update.current_mode.get_or_insert_with(|| value.to_string());
                }
                true
            }
        };
        self.publish_composer(tx, &ctx.session_id, update);
        anyhow::ensure!(
            accepted && self.option_selected(config_id, value),
            "ACP 未确认所选配置"
        );
        Ok(self.confirmation())
    }

    pub(super) fn option_selected(&self, config_id: &str, value: &str) -> bool {
        if config_id == permissions::MODE_CONFIG_ID && self.dialect.is_reserved_mode_value(value) {
            return self.native_full_access;
        }
        if self.native_full_access
            && self
                .composer
                .mode()
                .is_some_and(|option| option["id"] == config_id)
        {
            return false;
        }
        self.composer
            .selector(config_id)
            .is_some_and(|(option, _)| option["currentValue"] == value)
    }

    fn confirmation(&self) -> AcpOptionConfirmation {
        let mut selections: Vec<AcpOptionSelection> = self
            .composer
            .selectors()
            .filter(|(option, _)| !is_model_option(option))
            .filter(|(option, _)| !(self.native_full_access && option_category(option) == "mode"))
            .filter_map(|(option, _)| {
                Some(AcpOptionSelection {
                    config_id: option["id"].as_str()?.to_owned(),
                    value: option["currentValue"].as_str()?.to_owned(),
                })
            })
            .collect();
        if self.native_full_access {
            if let Some(value) = self.dialect.reserved_mode_value() {
                selections.push(AcpOptionSelection {
                    config_id: permissions::MODE_CONFIG_ID.into(),
                    value: value.into(),
                });
            }
        }
        AcpOptionConfirmation {
            model_id: self
                .composer
                .model()
                .and_then(|option| option["currentValue"].as_str())
                .map(str::to_owned),
            selections,
        }
    }

    pub(super) async fn drain_updates(
        &mut self,
        msg_rx: &mut mpsc::UnboundedReceiver<Value>,
        tx: &RuntimeEvents,
        ctx: &RuntimeContext,
    ) -> Result<()> {
        for _ in 0..msg_rx.len() {
            let Ok(message) = msg_rx.try_recv() else {
                break;
            };
            self.handle_message(message, tx, ctx).await?;
        }
        Ok(())
    }

    pub(super) async fn wait_for_startup_options(
        &mut self,
        msg_rx: &mut mpsc::UnboundedReceiver<Value>,
        tx: &RuntimeEvents,
        ctx: &RuntimeContext,
        options_missing: impl Fn(&AcpComposerState) -> bool,
    ) -> Result<()> {
        self.drain_updates(msg_rx, tx, ctx).await?;
        tokio::time::timeout(STARTUP_UPDATE_WAIT, async {
            while options_missing(&self.composer) {
                let Some(message) = msg_rx.recv().await else {
                    break;
                };
                self.handle_message(message, tx, ctx).await?;
            }
            Ok(())
        })
        .await
        .unwrap_or(Ok(()))
    }

    fn ensure_configurable(&self) -> Result<()> {
        anyhow::ensure!(
            self.pending_prompt_id.is_none() && self.pending_permissions.is_empty(),
            "ACP 会话正忙，无法修改配置"
        );
        Ok(())
    }

    async fn configure_model(
        &mut self,
        msg_rx: &mut mpsc::UnboundedReceiver<Value>,
        model_id: &str,
        tx: &RuntimeEvents,
        ctx: &RuntimeContext,
    ) -> Result<()> {
        self.drain_updates(msg_rx, tx, ctx).await?;
        self.ensure_configurable()?;
        let option = self
            .composer
            .model()
            .filter(|option| {
                has_config_choice(option, model_id)
                    || crate::runtime_env::is_custom_model(&ctx.runtime_env, model_id)
            })
            .ok_or_else(|| anyhow!("ACP 会话没有提供所选模型"))?;
        if option["currentValue"].as_str() == Some(model_id) {
            return Ok(());
        }
        let config_id = option["id"].as_str().unwrap_or_default().to_owned();
        self.set_option(msg_rx, &config_id, model_id, tx, ctx)
            .await?;
        Ok(())
    }

    pub(super) async fn configure_option(
        &mut self,
        msg_rx: &mut mpsc::UnboundedReceiver<Value>,
        config_id: &str,
        value: &str,
        tx: &RuntimeEvents,
        ctx: &RuntimeContext,
    ) -> Result<AcpOptionConfirmation> {
        self.drain_updates(msg_rx, tx, ctx).await?;
        let selector = self.composer.selector(config_id);
        let is_mode = config_id == permissions::MODE_CONFIG_ID
            || selector.is_some_and(|(option, _)| option_category(option) == "mode");
        if is_mode {
            if config_id == permissions::MODE_CONFIG_ID
                && self.dialect.is_reserved_mode_value(value)
            {
                anyhow::bail!(
                    "原生完全访问通过启动参数生效，请等待会话空闲后切换，Agenta 会重连原会话。"
                );
            }
            if self.native_full_access {
                anyhow::bail!(
                    "原生完全访问通过启动参数生效，请等待会话空闲后切换，Agenta 会重连原会话并应用新的权限模式。"
                );
            }
            selector.ok_or_else(|| anyhow!("此会话未提供原生权限模式"))?;
            // A native mode switch while a tool is waiting for approval is
            // allowed, but pending requests must stay manual.
        } else {
            self.ensure_configurable()?;
        }
        self.set_option(msg_rx, config_id, value, tx, ctx).await
    }

    async fn configure_effort(
        &mut self,
        msg_rx: &mut mpsc::UnboundedReceiver<Value>,
        wanted: &str,
        tx: &RuntimeEvents,
        ctx: &RuntimeContext,
    ) -> Result<AcpOptionConfirmation> {
        self.drain_updates(msg_rx, tx, ctx).await?;
        self.ensure_configurable()?;
        let option = self
            .composer
            .selectors()
            .find(|(option, _)| is_effort_option(option))
            .map(|(option, _)| option.clone())
            .ok_or_else(|| anyhow!("当前 ACP 会话未提供思考强度选项"))?;
        let config_id = option["id"].as_str().unwrap_or_default().to_owned();
        let value = choose_option(&option, wanted)
            .ok_or_else(|| anyhow!("当前 ACP 会话不支持所选思考强度"))?;
        self.set_option(msg_rx, &config_id, &value, tx, ctx).await
    }

    async fn handle_message(
        &mut self,
        message: Value,
        tx: &RuntimeEvents,
        ctx: &RuntimeContext,
    ) -> Result<()> {
        if let Some(method) = message.get("method").and_then(Value::as_str) {
            let method = method.to_string();
            let params = message.get("params").cloned().unwrap_or(Value::Null);
            if let Some(id) = message.get("id") {
                self.handle_server_request(&method, id.clone(), params, tx, ctx)
                    .await?;
            } else {
                self.handle_notification(&method, params, tx, ctx).await?;
            }
        } else if let Some(id) = message.get("id") {
            let id_num = id.as_u64();
            if id_num.is_some() && id_num == self.pending_prompt_id {
                self.pending_prompt_id = None;
                self.pending_queued_deadline = None;
                self.pending_retry_deadline = None;
                let next_steer = self.pending_steer.take();
                self.finish_thought(tx, &ctx.session_id);
                self.cancel_pending_permissions(tx, &ctx.session_id).await;
                let stop = if let Some(error) = message.get("error") {
                    self.flush_pending_warning(tx, &ctx.session_id);
                    let Some(active) = self.active_prompt.as_mut() else {
                        return Ok(());
                    };
                    if active.cancel_requested || next_steer.is_some() {
                        // Some providers acknowledge session/cancel with a prompt error.
                        "cancelled"
                    } else {
                        let error = AcpRequestError::new("session/prompt", error);
                        if is_pending_question_media_error(&error.message) {
                            let event = SessionEvent::new(&ctx.session_id, 0, SessionEventKind::Error)
                                .text("当前 Agent 正在等待你回答提问，不支持附带图片或文件；请先用纯文字回复（或点击上方选项提交），再发送图片。")
                                .data(json!({
                                    "turnId": active.turn_id,
                                    "willRetry": false,
                                    "modelConnectionLost": false,
                                    "pendingQuestionMediaRejected": true,
                                }));
                            emit(tx, event);
                            "waiting_question_rejected"
                        } else {
                            let (transient, connection_lost) = if error.auth_required {
                                (false, false)
                            } else {
                                is_transient_prompt_error(&error.message)
                            };
                            let retry = transient
                                && !active.continuation
                                && active.retry_count < ACP_MAX_PROMPT_RETRIES;
                            let mut data = json!({
                                "turnId": active.turn_id,
                                "willRetry": retry,
                                "modelConnectionLost": connection_lost,
                            });
                            if error.auth_required {
                                data["reason"] = json!(AUTHENTICATION_REQUIRED);
                            }
                            if retry {
                                self.pending_retry_deadline = Some(
                                    tokio::time::Instant::now()
                                        + acp_retry_backoff(active.retry_count),
                                );
                                active.retry_count += 1;
                                // Scheduling a retry is not provider acceptance:
                                // keep the queued message pending until actual
                                // activity or a successful response confirms it.
                            }
                            let event =
                                SessionEvent::new(&ctx.session_id, 0, SessionEventKind::Error)
                                    .text(error.message)
                                    .data(data);
                            emit(tx, event);
                            if retry {
                                return Ok(());
                            }
                            "failed"
                        }
                    }
                } else {
                    self.accept_queued_prompt(tx, &ctx.session_id);
                    let stop = message
                        .pointer("/result/stopReason")
                        .and_then(Value::as_str)
                        .unwrap_or("unknown");
                    let normal_end = matches!(stop, "end_turn" | "completed");
                    let pending_network_warning = if normal_end
                        && self.pending_question.is_none()
                        && self.deferred_question.is_none()
                        && next_steer.is_none()
                        && !self
                            .active_prompt
                            .as_ref()
                            .is_some_and(|active| active.cancel_requested)
                    {
                        self.pending_warning.take()
                    } else {
                        None
                    };
                    if normal_end && self.dialect.model_unavailable(&self.assistant_text) {
                        self.assistant_text.clear();
                        self.pending_warning = None;
                        let message = self
                            .dialect
                            .model_unavailable_message()
                            .unwrap_or("当前模型不可用。");
                        let event = SessionEvent::new(&ctx.session_id, 0, SessionEventKind::Error)
                            .text(message)
                            .data(json!({
                                "turnId": self.active_prompt.as_ref().map(|p| &p.turn_id),
                                "reason": "model_unavailable",
                                "willRetry": false,
                                "modelConnectionLost": false,
                            }));
                        emit(tx, event);
                        "failed"
                    } else if let Some(pending) = pending_network_warning {
                        if let Some(message) = self.dialect.network_warning_message() {
                            let kept = self.assistant_text.len().saturating_sub(pending.text.len());
                            let trimmed = self.assistant_text[..kept].trim_end().len();
                            self.assistant_text.truncate(trimmed);
                            self.flush_assistant(tx, &ctx.session_id);
                            let event =
                                SessionEvent::new(&ctx.session_id, 0, SessionEventKind::Error)
                                    .text(message)
                                    .data(json!({
                                        "turnId": self.active_prompt.as_ref().map(|p| &p.turn_id),
                                        "willRetry": false,
                                        "modelConnectionLost": true,
                                    }));
                            emit(tx, event);
                            "failed"
                        } else {
                            self.flush_assistant(tx, &ctx.session_id);
                            stop
                        }
                    } else {
                        self.flush_assistant(tx, &ctx.session_id);
                        stop
                    }
                };
                // Some bridges encode an unavailable model or network failure
                // as an assistant warning followed by a successful end_turn.
                if matches!(stop, "end_turn" | "completed") {
                    self.confirm_context(tx, &ctx.session_id);
                }
                // A completed prompt must not leave native elicitation requests
                // hanging if the agent ended the turn without answering them.
                self.cancel_pending_permissions(tx, &ctx.session_id).await;
                let status = self.finish_prompt(tx, &ctx.session_id, stop, next_steer.is_some());
                if let Some(steer) = next_steer {
                    self.dispatch_steer(steer, tx, ctx).await;
                } else {
                    emit(tx, status_event(&ctx.session_id, status));
                }
            } else if let Some(error) = message.get("error") {
                emit_acp_error(tx, &ctx.session_id, AcpRequestError::new("ACP", error));
            }
        }
        Ok(())
    }

    fn flush_pending_warning(&mut self, tx: &RuntimeEvents, session_id: &str) {
        if let Some(pending) = self.pending_warning.take() {
            let mut event = SessionEvent::new(session_id, 0, SessionEventKind::AssistantDelta);
            event.text = Some(pending.text);
            event.data = Some(json!({"messageId": pending.message_id}));
            emit(tx, event);
        }
    }

    fn flush_assistant(&mut self, tx: &RuntimeEvents, session_id: &str) {
        self.flush_pending_warning(tx, session_id);
        if !self.assistant_text.trim().is_empty() {
            let mut event = SessionEvent::new(session_id, 0, SessionEventKind::AssistantMessage);
            event.text = Some(std::mem::take(&mut self.assistant_text));
            emit(tx, event);
        }
    }

    fn append_thought(&mut self, update: &Value, tx: &RuntimeEvents, session_id: &str) {
        let content = &update["content"];
        if self.pending_prompt_id.is_none()
            || content["type"] != "text"
            || content["annotations"]["audience"]
                .as_array()
                .is_some_and(|roles| !roles.iter().any(|role| role == "user"))
        {
            return;
        }
        let Some(text) = content["text"].as_str().filter(|text| !text.is_empty()) else {
            return;
        };
        self.accept_queued_prompt(tx, session_id);
        let message_id = update["messageId"].as_str().filter(|id| !id.is_empty());
        let previous_id = self
            .thought
            .as_ref()
            .and_then(|block| block.native_message_id.as_deref());
        if previous_id
            .zip(message_id)
            .is_some_and(|(previous, next)| previous != next)
        {
            self.finish_thought(tx, session_id);
        }
        let block = self.thought.get_or_insert_with(|| ThoughtBlock {
            item_id: uuid::Uuid::new_v4().to_string(),
            native_message_id: None,
        });
        // ACP v1 may omit messageId, including on the first chunk of a block.
        if block.native_message_id.is_none() {
            block.native_message_id = message_id.map(str::to_owned);
        }
        emit(
            tx,
            block
                .event(session_id, SessionEventKind::ReasoningDelta)
                .text(text),
        );
    }

    fn finish_thought(&mut self, tx: &RuntimeEvents, session_id: &str) {
        if let Some(block) = self.thought.take() {
            emit(tx, block.event(session_id, SessionEventKind::Reasoning));
        }
    }

    fn activate_question(
        &mut self,
        tx: &RuntimeEvents,
        session_id: &str,
        question: DeferredAcpQuestion,
    ) {
        let DeferredAcpQuestion {
            tool_call_id,
            turn_id,
            title,
            questions,
            prompts,
        } = question;
        let mut requested = SessionEvent::new(session_id, 0, SessionEventKind::QuestionRequested);
        requested.title = title;
        requested.data = Some(json!({
            "requestId": tool_call_id,
            "turnId": turn_id,
            "blocking": true,
            "delivery": QuestionDelivery::Prompt,
            "textOnly": true,
            "allowDismiss": false,
            "questions": questions,
        }));
        emit(tx, requested);
        self.pending_question = Some(PendingAcpQuestion {
            request_id: tool_call_id,
            turn_id,
            questions: prompts,
        });
    }

    async fn handle_notification(
        &mut self,
        method: &str,
        params: Value,
        tx: &RuntimeEvents,
        ctx: &RuntimeContext,
    ) -> Result<()> {
        let session_id = &ctx.session_id;
        match method {
            "session/update" => {
                let native_id = params["sessionId"].as_str();
                if self.session_id.is_some() && native_id != self.session_id.as_deref() {
                    return Ok(());
                }
                let mut merged = params["update"].clone();
                if matches!(
                    merged["sessionUpdate"].as_str(),
                    Some("tool_call" | "tool_call_update")
                ) {
                    if let Some(id) = merged["toolCallId"]
                        .as_str()
                        .filter(|id| !id.is_empty())
                        .map(str::to_owned)
                    {
                        let meta = self.tool_meta.entry(id).or_insert_with(|| json!({}));
                        if let (Some(meta), Some(update)) =
                            (meta.as_object_mut(), merged.as_object())
                        {
                            for (key, value) in update {
                                if !value.is_null() {
                                    meta.insert(key.clone(), value.clone());
                                }
                            }
                        }
                        merged = meta.clone();
                    }
                }
                let update = &merged;
                let kind = update
                    .get("sessionUpdate")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                if let (Some(native_id), Some(data)) = (
                    native_id,
                    composer_update(kind, update, self.dialect.as_ref()),
                ) {
                    if self.session_id.is_some() {
                        self.publish_composer(tx, session_id, data);
                    } else {
                        // Setup notifications can arrive before the session ID is known.
                        self.setup_composer_updates
                            .push((native_id.to_string(), data));
                    }
                    return Ok(());
                }
                if self.suppress_updates {
                    return Ok(());
                }
                if self.pending_warning.is_some()
                    && matches!(
                        kind,
                        "agent_message_chunk"
                            | AGENT_THOUGHT_CHUNK
                            | "tool_call"
                            | "tool_call_update"
                            | "plan"
                            | "compaction_update"
                    )
                {
                    self.flush_pending_warning(tx, session_id);
                }
                if matches!(
                    kind,
                    "agent_message_chunk"
                        | AGENT_THOUGHT_CHUNK
                        | "tool_call"
                        | "tool_call_update"
                        | "plan"
                ) {
                    if matches!(kind, "tool_call" | "tool_call_update" | "plan") {
                        self.confirm_context(tx, session_id);
                    }
                    if let Some(active) = self.active_prompt.as_mut() {
                        active.retry_params = None;
                    }
                }
                if let Some(steps) = self.dialect.plan_from_update(update) {
                    self.accept_queued_prompt(tx, session_id);
                    self.finish_thought(tx, session_id);
                    let mut event = SessionEvent::new(session_id, 0, SessionEventKind::Plan);
                    event.data = Some(json!({"steps": steps}));
                    emit(tx, event);
                    return Ok(());
                }
                if matches!(kind, "tool_call" | "tool_call_update") {
                    let id = update
                        .get("toolCallId")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string();
                    let status = update
                        .get("status")
                        .and_then(Value::as_str)
                        .unwrap_or("in_progress");
                    if !id.is_empty() && self.suppressed_question_tools.contains(&id) {
                        if matches!(status, "completed" | "failed") {
                            if self.dialect.supports_elicitation() {
                                // Keep the id until the next prompt clears the set so
                                // late duplicate updates stay silent; a legacy CLI can
                                // still complete the tool before end_turn.
                                if status == "failed"
                                    && self
                                        .deferred_question
                                        .as_ref()
                                        .is_some_and(|deferred| deferred.tool_call_id == id)
                                {
                                    self.deferred_question = None;
                                }
                            } else {
                                self.suppressed_question_tools.remove(&id);
                            }
                            if self
                                .pending_question
                                .as_ref()
                                .is_some_and(|pending| pending.request_id == id)
                            {
                                self.pending_question = None;
                                let mut resolved = SessionEvent::new(
                                    session_id,
                                    0,
                                    SessionEventKind::QuestionResolved,
                                );
                                resolved.data = Some(json!({
                                    "requestId": id,
                                    "outcome": if status == "completed" { "answered" } else { "cancelled" },
                                }));
                                emit(tx, resolved);
                            }
                        }
                        return Ok(());
                    }
                    if !matches!(status, "completed" | "failed") {
                        if let Some(question) = self.dialect.question_tool_call(update) {
                            self.accept_queued_prompt(tx, session_id);
                            self.finish_thought(tx, session_id);
                            self.flush_assistant(tx, session_id);
                            let tool_call_id = question.tool_call_id;
                            self.suppressed_question_tools.insert(tool_call_id.clone());
                            let title = question
                                .prompts
                                .first()
                                .map(|(_, prompt)| prompt.chars().take(120).collect::<String>());
                            let turn_id = self
                                .active_prompt
                                .as_ref()
                                .map(|active| active.turn_id.clone());
                            let deferred = DeferredAcpQuestion {
                                tool_call_id,
                                turn_id,
                                title,
                                questions: question.questions,
                                prompts: question.prompts,
                            };
                            if self.dialect.supports_elicitation() {
                                // Antigravity emits this tool_call right before
                                // elicitation/create. Wait for end_turn so the
                                // native RPC can win without a duplicate card.
                                self.deferred_question = Some(deferred);
                            } else {
                                self.activate_question(tx, session_id, deferred);
                            }
                            return Ok(());
                        }
                    }
                    if self.dialect.is_question_placeholder(update) {
                        return Ok(());
                    }
                }
                if matches!(
                    kind,
                    "user_message_chunk"
                        | "agent_message_chunk"
                        | "tool_call"
                        | "tool_call_update"
                        | "plan"
                        | "compaction_update"
                ) {
                    self.accept_queued_prompt(tx, session_id);
                }
                match kind {
                    "agent_message_chunk" => {
                        self.finish_thought(tx, session_id);
                        if let Some(text) = update.pointer("/content/text").and_then(Value::as_str)
                        {
                            self.assistant_text.push_str(text);
                            if self.dialect.buffered_warning_chunk(text) {
                                self.pending_warning = Some(PendingAcpWarning {
                                    text: text.to_string(),
                                    message_id: update
                                        .get("messageId")
                                        .cloned()
                                        .unwrap_or(Value::Null),
                                });
                            } else {
                                let mut event = SessionEvent::new(
                                    session_id,
                                    0,
                                    SessionEventKind::AssistantDelta,
                                );
                                event.text = Some(text.to_string());
                                event.data = Some(json!({
                                    "messageId": update.get("messageId"),
                                }));
                                emit(tx, event);
                            }
                        }
                    }
                    AGENT_THOUGHT_CHUNK => self.append_thought(update, tx, session_id),
                    "tool_call" => {
                        let id = update
                            .get("toolCallId")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_string();
                        let status = update
                            .get("status")
                            .and_then(Value::as_str)
                            .unwrap_or("in_progress");
                        self.start_tool(&id, update, tx, session_id);
                        if matches!(status, "completed" | "failed") {
                            self.finish_tool(&id, update, tx, session_id);
                        }
                    }
                    "tool_call_update" => {
                        let id = update
                            .get("toolCallId")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_string();
                        let status = update
                            .get("status")
                            .and_then(Value::as_str)
                            .unwrap_or("in_progress");
                        if !self.started_tools.contains(&id) {
                            self.start_tool(&id, update, tx, session_id);
                        }
                        if matches!(status, "completed" | "failed") {
                            self.finish_tool(&id, update, tx, session_id);
                        } else {
                            let text = tool_text(update);
                            if text.is_some() || tool_command(update).is_some() {
                                let mut event = SessionEvent::new(
                                    session_id,
                                    0,
                                    SessionEventKind::ToolOutputDelta,
                                );
                                event.text = text;
                                event.title = update["title"].as_str().map(str::to_owned);
                                event.data = Some(json!({
                                    "itemId": id, "outputSnapshot": self.dialect.output_snapshot(),
                                    "command": tool_command(update), "cwd": tool_cwd(update),
                                }));
                                emit(tx, event);
                            }
                        }
                    }
                    "plan" => {
                        self.finish_thought(tx, session_id);
                        let steps = update
                            .get("entries")
                            .and_then(Value::as_array)
                            .map(|entries| {
                                entries
                                    .iter()
                                    .map(|entry| {
                                        json!({
                                            "title": entry.get("content").and_then(Value::as_str).unwrap_or_default(),
                                            "status": entry.get("status").and_then(Value::as_str).unwrap_or("pending"),
                                        })
                                    })
                                    .collect::<Vec<_>>()
                            })
                            .unwrap_or_default();
                        let mut event = SessionEvent::new(session_id, 0, SessionEventKind::Plan);
                        event.title = Some("执行计划".to_string());
                        event.data = Some(json!({"steps": steps}));
                        emit(tx, event);
                    }
                    "compaction_update" => {
                        self.finish_thought(tx, session_id);
                        let status = update
                            .get("status")
                            .and_then(Value::as_str)
                            .unwrap_or("in_progress");
                        simple_event(
                            tx,
                            session_id,
                            SessionEventKind::Notice,
                            format!("上下文压缩：{status}"),
                        );
                    }
                    "usage_update"
                    | "config_option_update"
                    | "session_info_update"
                    | "current_model_update"
                    | "available_commands_update"
                    | "current_mode_update" => {}
                    "user_message_chunk" => self.finish_thought(tx, session_id),
                    other => crate::protocol_drift::acp_update(self.dialect.runtime(), other),
                }
            }
            "error" => {
                self.flush_pending_warning(tx, session_id);
                let error = params.get("error").unwrap_or(&params);
                emit_acp_error(tx, session_id, AcpRequestError::new("ACP", error));
            }
            other => crate::protocol_drift::acp_notification(self.dialect.runtime(), other),
        }
        Ok(())
    }

    fn start_tool(&mut self, id: &str, update: &Value, tx: &RuntimeEvents, session_id: &str) {
        if id.is_empty() {
            return;
        }
        self.tool_meta.insert(id.to_string(), update.clone());
        if !self.started_tools.insert(id.to_string()) {
            return;
        }
        self.finish_thought(tx, session_id);
        let title = update
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("工具调用");
        let kind = update
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or("other");
        let tool = self.dialect.normalize_tool_call(kind, update);
        let mut event = SessionEvent::new(session_id, 0, SessionEventKind::ToolStarted);
        event.tool = Some(tool);
        event.title = Some(tool_command(update).unwrap_or(title).to_string());
        event.status = Some("running".to_string());
        event.data = Some(json!({
            "itemId": id,
            "kind": kind,
            "command": tool_command(update),
            "cwd": tool_cwd(update),
            "rawInput": update.get("rawInput"),
            "locations": update.get("locations"),
        }));
        emit(tx, event);
    }

    fn finish_tool(&mut self, id: &str, update: &Value, tx: &RuntimeEvents, session_id: &str) {
        if id.is_empty() {
            return;
        }
        self.started_tools.remove(id);
        let title = update
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("工具调用");
        let kind = update
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or("other");
        let tool = self.dialect.normalize_tool_call(kind, update);
        let status = update
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("completed");
        let output = tool_text(update).unwrap_or_default();
        let mut event = SessionEvent::new(session_id, 0, SessionEventKind::ToolCompleted);
        event.tool = Some(tool);
        event.title = Some(tool_command(update).unwrap_or(title).to_string());
        event.text = Some(output);
        event.status = Some(status.to_string());
        event.data = Some(json!({
            "itemId": id,
            "kind": kind,
            "command": tool_command(update),
            "cwd": tool_cwd(update),
            "exitCode": tool_exit_code(update),
            "rawInput": update.get("rawInput"),
            "rawOutput": update.get("rawOutput"),
            "content": update.get("content"),
            "locations": update.get("locations"),
        }));
        emit(tx, event);

        let changes = tool_changes(update);
        if !changes.is_empty() {
            let mut change = SessionEvent::new(session_id, 0, SessionEventKind::FileChange);
            change.title = Some(format!("修改 {} 个文件", changes.len()));
            change.status = Some(status.to_string());
            change.data = Some(json!({"itemId": id, "changes": changes}));
            emit(tx, change);
        }
    }

    async fn handle_server_request(
        &mut self,
        method: &str,
        id: Value,
        params: Value,
        tx: &RuntimeEvents,
        ctx: &RuntimeContext,
    ) -> Result<()> {
        let session_id = &ctx.session_id;
        match method {
            "session/request_permission" => {
                if self.session_id.is_some()
                    && params["sessionId"]
                        .as_str()
                        .is_some_and(|id| Some(id) != self.session_id.as_deref())
                {
                    self.respond(id, json!({"outcome": {"outcome": "cancelled"}}))
                        .await?;
                    return Ok(());
                }
                if params["sessionId"].as_str() == self.session_id.as_deref() {
                    self.confirm_context(tx, session_id);
                    self.accept_queued_prompt(tx, session_id);
                    self.finish_thought(tx, session_id);
                }
                let approval_id = id
                    .as_str()
                    .map(ToString::to_string)
                    .unwrap_or_else(|| id.to_string());
                let mut tool = params.get("toolCall").cloned().unwrap_or(Value::Null);
                if let Some(tool_id) = tool.get("toolCallId").and_then(Value::as_str) {
                    if let Some(meta) = self.tool_meta.get(tool_id) {
                        if let (Some(tool), Some(meta)) = (tool.as_object_mut(), meta.as_object()) {
                            for (key, value) in meta {
                                tool.entry(key.clone()).or_insert_with(|| value.clone());
                            }
                        }
                    }
                }
                let title = tool
                    .get("title")
                    .and_then(Value::as_str)
                    .or_else(|| tool.get("toolCallId").and_then(Value::as_str))
                    .unwrap_or("工具调用");
                let is_user_input = tool["toolCallId"]
                    .as_str()
                    .is_some_and(|id| id.starts_with("interaction_"));
                let collaboration = agenta_tools::call(&tool);
                let kind = match tool.get("kind").and_then(Value::as_str) {
                    _ if is_user_input => ApprovalKind::UserInput,
                    _ if collaboration.is_some() => ApprovalKind::Other,
                    Some("execute") => ApprovalKind::Command,
                    Some("edit") | Some("delete") | Some("move") => ApprovalKind::FileChange,
                    _ if tool_command(&tool).is_some() => ApprovalKind::Command,
                    _ => ApprovalKind::Other,
                };
                let command = tool_command(&tool).map(str::to_owned);
                let approval_title =
                    if kind == ApprovalKind::Command && command.as_deref() == Some(title) {
                        "执行命令"
                    } else {
                        title
                    };
                let options = params
                    .get("options")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let approval_options = options
                    .iter()
                    .map(|option| {
                        let option_id = option
                            .get("optionId")
                            .and_then(Value::as_str)
                            .unwrap_or("option")
                            .to_string();
                        let option_kind = option
                            .get("kind")
                            .and_then(Value::as_str)
                            .unwrap_or("allow_once");
                        let tone = if option_kind.starts_with("allow") {
                            "primary"
                        } else if option_kind.starts_with("reject") {
                            "danger"
                        } else {
                            "default"
                        };
                        ApprovalOption {
                            id: option_id,
                            label: option
                                .get("name")
                                .and_then(Value::as_str)
                                .unwrap_or("选项")
                                .to_string(),
                            tone: tone.to_string(),
                        }
                    })
                    .collect::<Vec<_>>();
                let (title, detail) = if is_user_input {
                    (
                        format!("等待回答 · {title}"),
                        format!("{} 正在等待你的选择。", ctx.agent.name),
                    )
                } else if let Some((name, args)) = collaboration {
                    let (label, detail) = agenta_tools::approval(name, args);
                    (
                        format!("允许{label}？"),
                        format!("{} · {detail}", ctx.agent.name),
                    )
                } else {
                    (
                        format!("需要批准：{approval_title}"),
                        format!("{} 请求执行操作。", ctx.agent.name),
                    )
                };
                let request = ApprovalRequest {
                    id: approval_id.clone(),
                    session_id: session_id.clone(),
                    kind,
                    title,
                    detail,
                    command,
                    cwd: Some(tool_cwd(&tool).unwrap_or(&ctx.cwd).to_owned()),
                    options: approval_options,
                    elicitation: None,
                    created_at: Utc::now(),
                };
                self.queue_approval(
                    PendingApproval::Permission(PendingPermission {
                        approval_id,
                        request,
                        request_id: id,
                        options,
                    }),
                    tx,
                    session_id,
                );
            }
            "fs/read_text_file" | "fs/write_text_file" => {
                crate::protocol_drift::unsupported_request(self.dialect.runtime(), method);
                self.respond_error(
                    id,
                    -32601,
                    "Agenta 暂不支持 ACP 客户端文件系统能力，请让 Agent 使用自己的工具。",
                )
                .await?;
            }
            "terminal/create"
            | "terminal/output"
            | "terminal/wait_for_exit"
            | "terminal/kill"
            | "terminal/release" => {
                crate::protocol_drift::unsupported_request(self.dialect.runtime(), method);
                self.respond_error(id, -32601, "Agenta 暂不支持 ACP 终端能力。")
                    .await?;
            }
            "elicitation/create" if self.dialect.supports_elicitation() => {
                if self.session_id.is_some()
                    && params["sessionId"]
                        .as_str()
                        .is_some_and(|id| Some(id) != self.session_id.as_deref())
                {
                    self.respond(id, json!({"action": "cancel"})).await?;
                    return Ok(());
                }
                // Antigravity may emit a question tool_call right before its
                // native elicitation/create. The RPC owns the interaction, so
                // drop any deferred fallback and supersede an early question.
                self.deferred_question = None;
                if let Some(pending) = self.pending_question.take() {
                    let mut resolved =
                        SessionEvent::new(session_id, 0, SessionEventKind::QuestionResolved);
                    resolved.data = Some(json!({
                        "requestId": pending.request_id,
                        "outcome": "superseded_by_elicitation",
                    }));
                    emit(tx, resolved);
                }
                let parsed = elicitation::from_acp(&params);
                elicitation::log_request(method, &id, &parsed);
                let approval_id = id
                    .as_str()
                    .map(ToString::to_string)
                    .unwrap_or_else(|| id.to_string());
                let agent_question = elicitation::is_agent_question(&params);
                let server = parsed
                    .server_name
                    .as_deref()
                    .map(str::trim)
                    .filter(|name| !name.is_empty())
                    .map(ToString::to_string)
                    .unwrap_or_else(|| ctx.agent.name.clone());
                let title = if agent_question {
                    format!("{server} 向你提问")
                } else {
                    match parsed.mode {
                        ElicitationMode::Unsupported => {
                            format!("{server} 的授权请求不受支持")
                        }
                        ElicitationMode::Url => format!("{server} 请求完成授权"),
                        ElicitationMode::Form if parsed.fields.is_empty() => {
                            format!("{server} 请求确认")
                        }
                        ElicitationMode::Form => format!("{server} 请求填写表单"),
                    }
                };
                let detail = match (&parsed.mode, &parsed.unsupported_reason) {
                    (ElicitationMode::Unsupported, Some(reason)) => reason.clone(),
                    _ => params
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("Agent 正在等待你的输入。")
                        .to_string(),
                };
                let options = if agent_question {
                    elicitation::question_approval_options(&parsed)
                } else {
                    elicitation::approval_options(&parsed)
                };
                let request = ApprovalRequest {
                    id: approval_id.clone(),
                    session_id: session_id.clone(),
                    kind: ApprovalKind::Elicitation,
                    title,
                    detail,
                    command: None,
                    cwd: None,
                    options,
                    elicitation: Some(parsed.clone()),
                    created_at: Utc::now(),
                };
                self.queue_approval(
                    PendingApproval::Elicitation(PendingElicitation {
                        approval_id,
                        request,
                        request_id: id,
                        elicitation: parsed,
                    }),
                    tx,
                    session_id,
                );
            }
            other => {
                crate::protocol_drift::unsupported_request(self.dialect.runtime(), other);
                self.respond_error(
                    id,
                    -32601,
                    "Agenta 暂不支持这个 ACP 请求",
                )
                .await?;
            }
        }
        Ok(())
    }

    fn has_pending_request(&self, request_id: &Value) -> bool {
        self.pending_permissions
            .iter()
            .any(|pending| pending.request_id() == request_id)
    }

    fn queue_approval(&mut self, pending: PendingApproval, tx: &RuntimeEvents, session_id: &str) {
        if self.has_pending_request(pending.request_id()) {
            return;
        }
        let was_empty = self.pending_permissions.is_empty();
        let request = pending.request().clone();
        self.pending_permissions.push_back(pending);
        if was_empty {
            emit_approval_request(tx, session_id, request);
        }
    }

    fn promote_next_approval(&self, tx: &RuntimeEvents, session_id: &str) {
        if let Some(next) = self.pending_permissions.front() {
            emit_approval_request(tx, session_id, next.request().clone());
        }
    }

    async fn approve(
        &mut self,
        approval_id: &str,
        decision: &str,
        content: Option<&Value>,
        tx: &RuntimeEvents,
        ctx: &RuntimeContext,
    ) -> Result<()> {
        let Some(index) = self
            .pending_permissions
            .iter()
            .position(|pending| pending.approval_id() == approval_id)
        else {
            simple_event(
                tx,
                &ctx.session_id,
                SessionEventKind::Notice,
                "这个审批已经处理过了。",
            );
            return Ok(());
        };
        let result = match &self.pending_permissions[index] {
            PendingApproval::Permission(pending) => {
                let Some(option_id) = pending.options.iter().find_map(|option| {
                    (option.get("optionId").and_then(Value::as_str) == Some(decision))
                        .then(|| option.get("optionId").and_then(Value::as_str))
                        .flatten()
                }) else {
                    return Err(anyhow!("不支持的审批决定：{decision}"));
                };
                json!({
                    "outcome": {"outcome": "selected", "optionId": option_id}
                })
            }
            PendingApproval::Elicitation(pending) => {
                if index > 0 {
                    return Err(anyhow!("请先处理当前审批"));
                }
                elicitation::acp_response(&pending.elicitation, decision, content)
                    .map_err(|error| anyhow!(error))?
            }
        };
        let request_id = self.pending_permissions[index].request_id().clone();
        self.respond(request_id, result).await?;
        self.pending_permissions.remove(index);
        let remaining = self.pending_permissions.len();
        if index == 0 {
            let mut event =
                SessionEvent::new(&ctx.session_id, 0, SessionEventKind::ApprovalResolved);
            event.title = Some("审批结果".to_string());
            event.status = Some(decision.to_string());
            event.data = Some(json!({
                "approvalId": approval_id,
                "decision": decision,
                "remaining": remaining,
            }));
            emit(tx, event);
            if remaining > 0 {
                self.promote_next_approval(tx, &ctx.session_id);
            } else {
                emit(tx, status_event(&ctx.session_id, SessionStatus::Running));
            }
        }
        Ok(())
    }

    async fn prompt(
        &mut self,
        text: &str,
        attachments: &[RuntimeAttachment],
        message: Option<SessionEvent>,
        tx: &RuntimeEvents,
        ctx: &RuntimeContext,
    ) -> Result<()> {
        anyhow::ensure!(
            self.pending_prompt_id.is_none(),
            "ACP 会话已有正在运行的回合"
        );
        let session_id = self
            .session_id
            .clone()
            .ok_or_else(|| anyhow!("ACP session 尚未创建"))?;
        let continuation = message
            .as_ref()
            .and_then(|event| event.data.as_ref())
            .and_then(|data| data["autoResume"].as_bool())
            == Some(true);
        let deliver_context = !continuation && !native_slash_prompt(text);
        let params = prompt_params(
            &session_id,
            text,
            attachments,
            &self.capabilities,
            self.dialect.as_ref(),
            deliver_context.then_some(&self.pending_context),
        )
        .await;
        let id = self.send_request("session/prompt", params.clone()).await?;
        // JSON-RPC request numbers restart when a hibernated session is reattached.
        let turn_id = format!("acp-{}", uuid::Uuid::new_v4());
        self.pending_prompt_id = Some(id);
        self.pending_retry_deadline = None;
        self.active_prompt = Some(ActiveAcpPrompt {
            delivers_context: deliver_context,
            turn_id: turn_id.clone(),
            retry_params: Some(params),
            retry_count: 0,
            cancel_requested: false,
            continuation,
        });
        self.assistant_text.clear();
        self.pending_warning = None;
        self.deferred_question = None;
        if self.dialect.supports_elicitation() {
            self.suppressed_question_tools.clear();
        }
        match message {
            Some(message)
                if message
                    .data
                    .as_ref()
                    .is_some_and(|data| data.get("queueId").is_some() || data["questionReceipt"].is_string()) =>
            {
                // ACP v1 acknowledges the prompt on its first activity, final result,
                // or once the short transport error window elapses without failure.
                // A native answer needs provider activity, not just a quiet socket.
                let receipt = message.data.as_ref().is_some_and(|d| d["questionReceipt"].is_string());
                self.pending_queued_message = Some(message);
                self.pending_queued_deadline = (!receipt).then(||
                    tokio::time::Instant::now() + ACP_QUEUED_PROMPT_ACCEPT_DELAY);
                let mut running = status_event(&ctx.session_id, SessionStatus::Running);
                running.data = Some(json!({"turnId": turn_id}));
                emit(tx, running);
            }
            message => {
                if let Some(message) = message {
                    emit(tx, message);
                }
                Self::emit_prompt_started(tx, &ctx.session_id, Some(&turn_id));
            }
        }
        Ok(())
    }

    // Writing stdin or publishing a queued message on timeout is not proof
    // the provider accepted the prompt. On early failure keep it for retry.
    fn confirm_context(&mut self, tx: &RuntimeEvents, session_id: &str) {
        if self.active_prompt.as_mut().is_some_and(|p| std::mem::take(&mut p.delivers_context)) {
            self.pending_context.entries.clear();
            crate::manager::acknowledge_context(tx, session_id, self.pending_context.receipt.take());
        }
    }

    fn accept_queued_prompt(&mut self, tx: &RuntimeEvents, session_id: &str) {
        self.pending_queued_deadline = None;
        if let Some(message) = self.pending_queued_message.take() {
            // The daemon resolves confirmed direct replies from its durable
            // question log, including after a client was reattached.
            if message.data.as_ref().is_some_and(|d| d["questionReceipt"].is_string()) {
                self.pending_question = None;
            }
            emit(tx, message);
            let turn_id = self
                .active_prompt
                .as_ref()
                .map(|active| active.turn_id.clone());
            Self::emit_prompt_started(tx, session_id, turn_id.as_deref());
        }
    }

    async fn retry_active_prompt(
        &mut self,
        tx: &RuntimeEvents,
        ctx: &RuntimeContext,
    ) -> Result<()> {
        self.pending_retry_deadline = None;
        let Some(active) = self.active_prompt.as_ref() else {
            return Ok(());
        };
        let turn_id = active.turn_id.clone();
        let sent = if let Some(session_id) = self.session_id.as_deref() {
            let params = match &active.retry_params {
                Some(params) => params.clone(),
                None => {
                    prompt_params(
                        session_id,
                        "上一轮回复因临时网络中断未能完成，请接着中断处继续完成，不要重复已经输出或执行过的内容。",
                        &[],
                        &self.capabilities,
                        self.dialect.as_ref(),
                        None,
                    )
                    .await
                }
            };
            self.send_request("session/prompt", params).await
        } else {
            Err(anyhow!("ACP session 尚未就绪"))
        };
        match sent {
            Ok(id) => {
                self.pending_prompt_id = Some(id);
                self.assistant_text.clear();
                self.pending_warning = None;
                let mut running = status_event(&ctx.session_id, SessionStatus::Running);
                running.data = Some(json!({"turnId": turn_id}));
                emit(tx, running);
                Ok(())
            }
            Err(error) => {
                let mut err_event = SessionEvent::new(&ctx.session_id, 0, SessionEventKind::Error);
                err_event.text = Some(format!("重连发送失败：{error:#}"));
                err_event.data = Some(json!({
                    "turnId": turn_id,
                    "willRetry": false,
                    "modelConnectionLost": true,
                }));
                emit(tx, err_event);
                let status = self.finish_prompt(tx, &ctx.session_id, "failed", false);
                emit(tx, status_event(&ctx.session_id, status));
                Err(error)
            }
        }
    }

    fn finish_prompt(
        &mut self,
        tx: &RuntimeEvents,
        session_id: &str,
        stop: &str,
        superseded: bool,
    ) -> SessionStatus {
        self.flush_pending_warning(tx, session_id);
        self.pending_prompt_id = None;
        self.pending_retry_deadline = None;
        self.pending_queued_deadline = None;
        let deferred = self.deferred_question.take();
        let active = self.active_prompt.take();
        // An immediate queue rejection has no accepted user message or TurnStarted.
        if let Some(message) = self.pending_queued_message.take() {
            tx.reject_delivery(message.data.as_ref(), "ACP 未接受回答，请检查会话后重试");
            return if stop == "cancelled" {
                SessionStatus::Interrupted
            } else {
                SessionStatus::WaitingInput
            };
        }
        // Older Antigravity CLIs never send elicitation/create after the
        // ask_question tool call. Promote the deferred question only at a
        // normal end_turn; cancelled, failed and interrupted turns drop it.
        let normal_end = matches!(stop, "end_turn" | "completed");
        if normal_end
            && !superseded
            && active
                .as_ref()
                .is_some_and(|active| !active.cancel_requested)
        {
            if let Some(deferred) = deferred {
                self.activate_question(tx, session_id, deferred);
            }
        }
        let media_rejected = stop == "waiting_question_rejected";
        let waiting_question = media_rejected || (normal_end && self.pending_question.is_some());
        let (outcome, status) = match stop {
            "end_turn" | "completed" => (stop, SessionStatus::WaitingInput),
            "waiting_question_rejected" => ("end_turn", SessionStatus::WaitingInput),
            "cancelled" | "interrupted" => (stop, SessionStatus::Interrupted),
            _ => ("failed", SessionStatus::Failed),
        };
        if let Some(active) = active {
            if matches!(status, SessionStatus::Interrupted | SessionStatus::Failed)
                && self.pending_question.as_ref().is_some_and(|pending| {
                    pending.turn_id.as_deref() == Some(active.turn_id.as_str())
                })
            {
                if let Some(pending) = self.pending_question.take() {
                    let mut resolved =
                        SessionEvent::new(session_id, 0, SessionEventKind::QuestionResolved);
                    resolved.data = Some(json!({
                        "requestId": pending.request_id,
                        "outcome": "cancelled",
                    }));
                    emit(tx, resolved);
                }
            }
            let mut data = json!({"turn": {"id": active.turn_id}});
            if superseded {
                data["superseded"] = json!(true);
            }
            if waiting_question {
                data["waitingQuestion"] = json!(true);
            }
            if media_rejected {
                data["mediaRejected"] = json!(true);
            }
            if outcome != stop && !media_rejected {
                data["stopReason"] = json!(stop);
            }
            let mut done = SessionEvent::new(session_id, 0, SessionEventKind::TurnCompleted);
            done.status = Some(outcome.into());
            done.data = Some(data);
            emit(tx, done);
        }
        status
    }

    async fn dispatch_steer(
        &mut self,
        steer: PendingAcpSteer,
        tx: &RuntimeEvents,
        ctx: &RuntimeContext,
    ) {
        tx.begin_send();
        let message = crate::manager::user_message_event_with_data(
            &ctx.session_id,
            &steer.text,
            &steer.attachments,
            steer.queue_id.as_deref(),
            steer.event_data.as_ref(),
        );
        if let Err(error) = self
            .prompt(&steer.text, &steer.attachments, Some(message), tx, ctx)
            .await
        {
            simple_event(
                tx,
                &ctx.session_id,
                SessionEventKind::Error,
                format!("发送失败：{error:#}"),
            );
            if self.pending_prompt_id.is_none() {
                emit(
                    tx,
                    status_event(&ctx.session_id, SessionStatus::WaitingInput),
                );
            }
        }
    }

    fn emit_prompt_started(tx: &RuntimeEvents, session_id: &str, turn_id: Option<&str>) {
        let mut turn = SessionEvent::new(session_id, 0, SessionEventKind::TurnStarted);
        turn.status = Some("inProgress".to_string());
        if let Some(id) = turn_id {
            turn.data = Some(json!({"turn": {"id": id}}));
        }
        emit(tx, turn);
        let mut running = status_event(session_id, SessionStatus::Running);
        if let Some(id) = turn_id {
            running.data = Some(json!({"turnId": id}));
        }
        emit(tx, running);
    }

    async fn interrupt(&mut self, tx: &RuntimeEvents, ctx: &RuntimeContext) -> Result<()> {
        if self.pending_prompt_id.is_none() && self.pending_retry_deadline.is_none() {
            simple_event(
                tx,
                &ctx.session_id,
                SessionEventKind::Notice,
                "当前没有正在运行的回合。",
            );
            return Ok(());
        }
        if self.pending_prompt_id.is_none() && self.pending_retry_deadline.take().is_some() {
            self.finish_thought(tx, &ctx.session_id);
            self.finish_prompt(tx, &ctx.session_id, "cancelled", false);
            emit(
                tx,
                status_event(&ctx.session_id, SessionStatus::Interrupted),
            );
            simple_event(
                tx,
                &ctx.session_id,
                SessionEventKind::Notice,
                "已打断当前重试回合。",
            );
            return Ok(());
        }
        let Some(session_id) = self.session_id.clone() else {
            simple_event(
                tx,
                &ctx.session_id,
                SessionEventKind::Notice,
                "当前没有可以打断的回合。",
            );
            return Ok(());
        };
        self.send_notification("session/cancel", json!({"sessionId": session_id}))
            .await?;
        if let Some(active) = self.active_prompt.as_mut() {
            active.cancel_requested = true;
        }
        self.deferred_question = None;
        self.cancel_pending_permissions(tx, &ctx.session_id).await;
        simple_event(
            tx,
            &ctx.session_id,
            SessionEventKind::Notice,
            "已请求打断当前回合。",
        );
        Ok(())
    }

    async fn cancel_pending_permissions(&mut self, tx: &RuntimeEvents, session_id: &str) {
        for pending in std::mem::take(&mut self.pending_permissions) {
            let (id, request_id, result, decision) = match pending {
                PendingApproval::Permission(pending) => (
                    pending.approval_id,
                    pending.request_id,
                    json!({"outcome": {"outcome": "cancelled"}}),
                    "cancelled",
                ),
                PendingApproval::Elicitation(pending) => (
                    pending.approval_id,
                    pending.request_id,
                    json!({"action": "cancel"}),
                    "cancel",
                ),
            };
            let _ = self.respond(request_id, result).await;
            let mut event = SessionEvent::new(session_id, 0, SessionEventKind::ApprovalResolved);
            event.status = Some(decision.into());
            event.data = Some(json!({"approvalId": id, "decision": decision}));
            emit(tx, event);
        }
    }

    async fn close(&mut self) {
        if let Some(session_id) = self.session_id.take() {
            let _ = self
                .send_request("session/close", json!({"sessionId": session_id}))
                .await;
        }
    }
}

fn emit_approval_request(tx: &RuntimeEvents, session_id: &str, request: ApprovalRequest) {
    let mut event = SessionEvent::new(session_id, 0, SessionEventKind::ApprovalRequested);
    event.title = Some(request.title.clone());
    event.text = Some(request.detail.clone());
    event.status = Some("pending".to_string());
    event.data = Some(serde_json::to_value(&request).unwrap_or_default());
    emit(tx, event);
    emit(tx, status_event(session_id, SessionStatus::WaitingApproval));
}

fn is_pending_question_media_error(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    lower.contains("media attachments can't answer") && lower.contains("pending question")
}

pub(super) fn normalize(value: &str) -> String {
    value
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

pub(super) fn choose_option(option: &Value, wanted: &str) -> Option<String> {
    if wanted.trim().is_empty() {
        return None;
    }
    let entries = flatten_options(option);
    if has_config_choice(option, wanted) {
        return Some(wanted.to_string());
    }
    let wanted_norm = normalize(wanted);
    let aliases: Vec<String> = match wanted.to_ascii_lowercase().as_str() {
        "high" => vec!["high", "xhigh", "max"],
        "medium" => vec!["medium", "mid"],
        "low" => vec!["low", "min"],
        _ => Vec::new(),
    }
    .into_iter()
    .map(ToString::to_string)
    .collect();
    for entry in &entries {
        let value = entry.get("value").and_then(Value::as_str).unwrap_or("");
        let name = entry.get("name").and_then(Value::as_str).unwrap_or("");
        let value_norm = normalize(value);
        let name_norm = normalize(name);
        if value == wanted
            || name == wanted
            || (!wanted_norm.is_empty()
                && (value_norm.contains(&wanted_norm) || name_norm.contains(&wanted_norm)))
        {
            return Some(value.to_string());
        }
    }
    for alias in aliases {
        for entry in &entries {
            let value = entry.get("value").and_then(Value::as_str).unwrap_or("");
            let name = entry.get("name").and_then(Value::as_str).unwrap_or("");
            let alias_norm = normalize(&alias);
            if normalize(value).contains(&alias_norm) || normalize(name).contains(&alias_norm) {
                return Some(value.to_string());
            }
        }
    }
    None
}

fn session_params(dialect: &dyn AcpDialect, ctx: &RuntimeContext) -> Value {
    let mut params = json!({"cwd": ctx.cwd, "mcpServers": mcp_servers(ctx)});
    if let Some(meta) = dialect.session_meta(ctx) {
        params["_meta"] = meta;
    }
    params
}

async fn open_new_acp_session(
    client: &mut AcpClient,
    msg_rx: &mut mpsc::UnboundedReceiver<Value>,
    tx: &RuntimeEvents,
    ctx: &RuntimeContext,
) -> Result<Value> {
    client.setup_composer_updates.clear();
    let params = session_params(client.dialect.as_ref(), ctx);
    client
        .request_until(msg_rx, "session/new", params, tx, ctx)
        .await
}

async fn configure_session(
    client: &mut AcpClient,
    msg_rx: &mut mpsc::UnboundedReceiver<Value>,
    tx: &RuntimeEvents,
    ctx: &RuntimeContext,
) -> Result<()> {
    let dialect = client.dialect.clone();
    client
        .wait_for_startup_options(msg_rx, tx, ctx, |composer| {
            (ctx.require_acp_model && composer.model().is_none())
                || ctx.acp_options.iter().any(|selection| {
                    !dialect.option_may_be_absent(&selection.config_id)
                        && composer.selector(&selection.config_id).is_none()
                })
        })
        .await?;

    // The model can change which effort and other values the provider offers.
    if ctx.require_acp_model {
        let context = if ctx.send_initial_prompt {
            "ACP 会话无法使用指定模型，未发送初始消息"
        } else {
            "ACP 会话无法使用指定模型，未发送消息"
        };
        client
            .configure_model(msg_rx, &ctx.agent.model, tx, ctx)
            .await
            .context(context)?;
    } else if let Some(model) = client.composer.model() {
        let model = model.clone();
        if !ctx
            .acp_options
            .iter()
            .any(|selection| model["id"] == selection.config_id)
        {
            set_default_option(client, msg_rx, &model, &ctx.agent.model, tx, ctx).await;
        }
    }

    let effort = client
        .composer
        .selectors()
        .find(|(option, _)| is_effort_option(option))
        .map(|(option, _)| option.clone());
    if let Some(effort) = effort {
        if !ctx
            .acp_options
            .iter()
            .any(|selection| effort["id"] == selection.config_id)
        {
            set_default_option(
                client,
                msg_rx,
                &effort,
                ctx.effort_override
                    .as_deref()
                    .or(ctx.agent.reasoning_effort.as_deref())
                    .unwrap_or(ctx.agent.effort.as_str()),
                tx,
                ctx,
            )
            .await;
        }
    }
    for selection in &ctx.acp_options {
        let mode = is_mode_selection(client, selection);
        // Persisted ACP selections predate category metadata. If a selector
        // disappeared, we cannot assume it was harmless (e.g. tool-mode).
        if ctx.resume_session_id.is_some() && !mode
            && client.composer.selector(&selection.config_id).is_none()
            && !matches!(selection.config_id.as_str(), "model" | "effort" | "thought_level" | "reasoning_effort")
        {
            anyhow::bail!("运行时未提供已保存的配置 {}，无法确认权限模式，消息尚未发送", selection.config_id);
        }
        let result = if mode {
            let dialect = client.dialect.clone();
            dialect
                .configure_saved_mode(client, msg_rx, selection, tx, ctx)
                .await
        } else {
            client
                .configure_option(msg_rx, &selection.config_id, &selection.value, tx, ctx)
                .await
                .map(|_| ())
        };
        if mode {
            // A rejected downgrade on wake-up must never release a queued prompt
            // to a provider that is still running with its previous privileges.
            result.context("运行时未确认所选权限模式，消息尚未发送")?;
        } else if ctx.send_initial_prompt {
            result.with_context(|| {
                format!(
                    "ACP 会话无法使用指定配置 {}，未发送初始消息",
                    selection.config_id
                )
            })?;
        } else if let Err(error) = result {
            tracing::warn!(%error, id = selection.config_id, "could not restore ACP configuration");
        }
    }
    if ctx.require_acp_model || ctx.send_initial_prompt {
        client.drain_updates(msg_rx, tx, ctx).await?;
    }
    configure_initial_acp_mode(client, msg_rx, tx, ctx).await?;
    if ctx.require_acp_model {
        anyhow::ensure!(
            client
                .composer
                .model()
                .is_some_and(|model| model["currentValue"] == ctx.agent.model),
            "ACP 会话没有保留指定模型，未发送消息"
        );
    }
    if ctx.send_initial_prompt {
        for selection in &ctx.acp_options {
            if is_mode_selection(client, selection) {
                continue;
            }
            anyhow::ensure!(
                client.option_selected(&selection.config_id, &selection.value),
                "ACP 会话没有保留指定配置 {}，未发送初始消息",
                selection.config_id
            );
        }
    }
    Ok(())
}

fn is_mode_selection(client: &AcpClient, selection: &AcpOptionSelection) -> bool {
    selection.config_id == permissions::MODE_CONFIG_ID
        || client
            .composer
            .selector(&selection.config_id)
            .is_some_and(|(option, _)| option_category(option) == "mode")
}

pub(super) fn has_mode_selection(client: &AcpClient, options: &[AcpOptionSelection]) -> bool {
    options
        .iter()
        .any(|selection| is_mode_selection(client, selection))
}

pub(super) fn native_resume_required(
    requires_resume: bool,
    resume_id: Option<&str>,
    native_full_access: bool,
    options: &[AcpOptionSelection],
    dialect: &dyn AcpDialect,
) -> bool {
    requires_resume
        || (resume_id.is_some() && (native_full_access || dialect.requires_native_resume(options)))
}

pub(super) struct PermissionFallback<'a> {
    pub(super) requested: &'a str,
    pub(super) effective: Option<&'a str>,
    pub(super) reason: &'a str,
    pub(super) detail: &'a str,
    pub(super) saved: bool,
    pub(super) config_id: Option<&'a str>,
    pub(super) confirmed: bool,
}

pub(super) fn confirmed_permission_mode(client: &AcpClient, effective: Option<&str>) -> bool {
    // The provider's selector is the confirmed state; last_reported_mode can be stale.
    effective.is_some()
        && client
            .composer
            .mode()
            .and_then(|option| option["currentValue"].as_str())
            == effective
}

pub(super) fn emit_permission_fallback_notice(
    client: &mut AcpClient,
    tx: &RuntimeEvents,
    ctx: &RuntimeContext,
    fallback: PermissionFallback<'_>,
) {
    let PermissionFallback {
        requested,
        effective,
        reason,
        detail,
        saved,
        config_id,
        confirmed,
    } = fallback;
    let key = (
        requested.to_owned(),
        effective.map(str::to_owned),
        reason.to_owned(),
    );
    if !client.emitted_permission_fallbacks.insert(key) {
        return;
    }
    let runtime_name = client.dialect.display_name();
    let source = if saved {
        "已保存的权限模式"
    } else {
        "Agent 默认权限模式"
    };
    let state = match effective {
        Some("default") => "已使用受监督模式（default）".to_string(),
        Some("plan") => "当前模式为 plan".to_string(),
        Some(mode) => format!("当前模式为 {mode}"),
        None => "运行时未报告当前模式".to_string(),
    };
    let text = client
        .dialect
        .permission_fallback_text(saved, requested, effective, reason, confirmed, &state)
        .unwrap_or_else(|| {
            format!("{runtime_name} 无法应用{source} {requested}（{detail}），{state}。")
        });
    let mut fallback = Map::new();
    fallback.insert("requestedMode".into(), json!(requested));
    fallback.insert("effectiveMode".into(), json!(effective));
    fallback.insert("reason".into(), json!(reason));
    fallback.insert("runtime".into(), json!(ctx.agent.runtime.as_str()));
    fallback.insert("saved".into(), json!(saved));
    fallback.insert("confirmed".into(), json!(confirmed));
    if let Some(config_id) = config_id.map(str::trim).filter(|id| !id.is_empty()) {
        fallback.insert("configId".into(), json!(config_id));
    }
    let fallback = Value::Object(fallback);
    let mut event = SessionEvent::new(&ctx.session_id, 0, SessionEventKind::Notice);
    event.text = Some(text);
    let mut data = Map::new();
    data.insert("acpPermissionFallback".into(), fallback.clone());
    if let Some(key) = client.dialect.permission_fallback_data_key() {
        data.insert(key.into(), fallback);
    }
    event.data = Some(Value::Object(data));
    emit(tx, event);
}

pub(super) async fn configure_saved_mode_default(
    client: &mut AcpClient,
    msg_rx: &mut mpsc::UnboundedReceiver<Value>,
    selection: &AcpOptionSelection,
    tx: &RuntimeEvents,
    ctx: &RuntimeContext,
) -> Result<()> {
    let selector = client
        .composer
        .selector(&selection.config_id)
        .filter(|(option, _)| option_category(option) == "mode")
        .map(|(option, _)| option.clone());
    let available = selector
        .as_ref()
        .is_some_and(|option| has_config_choice(option, &selection.value));
    if !available {
        let (reason, detail) = ("unavailable", "运行时未提供该原生权限模式");
        // Preserve the provider’s current mode when a saved choice has disappeared.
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
        if ctx.resume_session_id.is_some() && effective.as_deref() != Some(&selection.value) {
            anyhow::bail!("运行时无法恢复已保存的权限模式，请重新选择");
        }
        return Ok(());
    }
    client
        .configure_option(msg_rx, &selection.config_id, &selection.value, tx, ctx)
        .await?;
    Ok(())
}

async fn configure_initial_acp_mode(
    client: &mut AcpClient,
    msg_rx: &mut mpsc::UnboundedReceiver<Value>,
    tx: &RuntimeEvents,
    ctx: &RuntimeContext,
) -> Result<()> {
    let Some(wanted) = ctx.initial_permission_mode.as_deref() else {
        return Ok(());
    };
    if ctx.resume_session_id.is_some() || client.native_full_access
        || has_mode_selection(client, &ctx.acp_options) {
        return Ok(());
    }
    // Providers may publish the mode selector in a startup update, including
    // after the model or effort has changed.
    client
        .wait_for_startup_options(msg_rx, tx, ctx, |composer| composer.mode().is_none())
        .await?;
    if has_mode_selection(client, &ctx.acp_options) {
        return Ok(());
    }
    let available = client
        .composer
        .mode()
        .is_some_and(|option| has_config_choice(option, wanted));
    let config_id = client
        .composer
        .mode()
        .and_then(|option| option["id"].as_str())
        .map(str::to_owned);
    if available {
        if let Some(config_id) = config_id.as_deref() {
            match client
                .configure_option(msg_rx, config_id, wanted, tx, ctx)
                .await
            {
                Ok(_) => {
                    client.drain_updates(msg_rx, tx, ctx).await?;
                    if client.option_selected(config_id, wanted) {
                        return Ok(());
                    }
                }
                Err(error) => {
                    tracing::debug!(%error, %wanted, "could not apply Agent's native permission mode");
                }
            }
        }
    }
    client.drain_updates(msg_rx, tx, ctx).await?;
    let effective = client.effective_permission_mode();
    if effective.as_deref() == Some(wanted) {
        return Ok(());
    }
    let (reason, detail) = ("unavailable", "运行时未提供或未确认该模式");
    let confirmed = confirmed_permission_mode(client, effective.as_deref());
    emit_permission_fallback_notice(
        client,
        tx,
        ctx,
        PermissionFallback {
            requested: wanted,
            effective: effective.as_deref(),
            reason,
            detail,
            saved: false,
            config_id: config_id.as_deref(),
            confirmed,
        },
    );
    Ok(())
}

async fn set_default_option(
    client: &mut AcpClient,
    msg_rx: &mut mpsc::UnboundedReceiver<Value>,
    option: &Value,
    wanted: &str,
    tx: &RuntimeEvents,
    ctx: &RuntimeContext,
) {
    if let (Some(id), Some(value)) = (option["id"].as_str(), choose_option(option, wanted)) {
        if option["currentValue"] != value {
            if let Err(error) = client.set_option(msg_rx, id, &value, tx, ctx).await {
                tracing::warn!(%error, id, "could not set default ACP configuration");
            }
        }
    }
}

pub(super) fn initial_prompt(ctx: &RuntimeContext) -> Option<String> {
    if let Some(prompt) = ctx
        .initial_prompt
        .as_ref()
        .filter(|prompt| !prompt.trim().is_empty())
    {
        return Some(prompt.clone());
    }
    if !ctx.initial_attachments.is_empty() {
        return Some(String::new());
    }
    ctx.kickoff.as_ref().map(|kickoff| kickoff.prompt.clone())
}

pub async fn conversation_catalog(
    ctx: &RuntimeContext,
    probe_dir: &Path,
    timeout: Duration,
) -> Result<Map<String, Value>> {
    let dialect = dialects::for_acp_runtime(ctx.agent.runtime)
        .ok_or_else(|| anyhow!("此运行时不使用 ACP"))?;
    let prepared = dialect.prepare_catalog(ctx, probe_dir).await?;
    let (init, composer, _) = probe_inner(
        &prepared.launch,
        Path::new(&ctx.cwd),
        dialect.as_ref(),
        dialect.session_meta(ctx),
        true,
        timeout,
    )
    .await?;
    let capabilities = capabilities_from_init(&init);
    let configured_model = composer
        .model()
        .and_then(|option| choose_option(option, &ctx.agent.model));
    let permission_selector = dialect
        .permission_options(&prepared.launch, ctx, &composer)
        .await;
    let mut data = composer.data;
    data.entry("modelChoices").or_insert_with(|| json!([]));
    data.entry("modelChoiceId").or_insert(Value::Null);
    data.entry("options").or_insert_with(|| json!([]));
    data.entry("commands").or_insert(Value::Null);
    if let (Some(selector), Some(options)) = (permission_selector, data["options"].as_array_mut()) {
        options.push(selector);
    }
    let offer_native_full_access = dialect.offers_native_full_access(&prepared, ctx).await;
    dialect.catalog_mode_choices(&mut data, &ctx.agent.permissions, offer_native_full_access);
    data.insert("configuredModelChoiceId".into(), json!(configured_model));
    data.insert("images".into(), json!(capabilities.images));
    data.insert(
        "embeddedContext".into(),
        json!(capabilities.embedded_context),
    );
    if let Some(detail) = dialect.catalog_detail(ctx, &prepared, data["commands"].is_null()) {
        data.insert("detail".into(), json!(detail));
    } else if data["commands"].is_null() {
        data.insert("detail".into(), json!("运行时在会话启动期间未报告指令。"));
    }
    Ok(data)
}

#[derive(Debug, Clone, Default)]
pub(super) struct RunOptions {
    pub(super) resume_required: bool,
    pub(super) permission_override: Option<Value>,
}

pub async fn run(
    ctx: RuntimeContext,
    cmd_rx: mpsc::Receiver<RuntimeCommand>,
    tx: RuntimeEvents,
    launch: AcpLaunch,
) -> Result<()> {
    let dialect = dialects::for_runtime(ctx.agent.runtime);
    run_inner(ctx, cmd_rx, tx, launch, dialect, RunOptions::default()).await
}

pub(super) async fn run_inner(
    mut ctx: RuntimeContext,
    mut cmd_rx: mpsc::Receiver<RuntimeCommand>,
    tx: RuntimeEvents,
    launch: AcpLaunch,
    dialect: Arc<dyn AcpDialect>,
    options: RunOptions,
) -> Result<()> {
    let session_id = ctx.session_id.clone();
    debug_assert_eq!(dialect.capabilities(), ctx.agent.runtime.capabilities());
    let native_full_access = dialect.native_full_access(&launch);
    let resume_required = native_resume_required(
        tx.requires_resume() || options.resume_required,
        ctx.resume_session_id.as_deref(),
        native_full_access,
        &ctx.acp_options,
        dialect.as_ref(),
    );
    emit(&tx, status_event(&session_id, SessionStatus::Starting));

    tokio::fs::create_dir_all(&ctx.cwd).await.ok();
    let log_stderr = dialect.logs_stderr();
    let mut child = launch
        .command()
        .current_dir(&ctx.cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(if log_stderr {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .kill_on_drop(true)
        .spawn()
        .with_context(|| format!("启动 {} 失败", launch.label))?;

    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| anyhow!("ACP stdin 不可用"))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| anyhow!("ACP stdout 不可用"))?;
    if let Some(stderr) = child.stderr.take() {
        tokio::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                tracing::debug!(target: "acp", "{line}");
            }
        });
    }

    let (msg_tx, mut msg_rx) = mpsc::unbounded_channel::<Value>();
    tokio::spawn(async move {
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            match serde_json::from_str::<Value>(&line) {
                Ok(value) => {
                    if msg_tx.send(value).is_err() {
                        break;
                    }
                }
                Err(error) => tracing::debug!(%error, "ACP emitted a non-JSON line"),
            }
        }
    });

    let mut client = AcpClient {
        stdin,
        next_id: 1,
        session_id: None,
        capabilities: AcpCapabilities::default(),
        composer: AcpComposerState::default(),
        dialect: dialect.clone(),
        setup_composer_updates: Vec::new(),
        pending_prompt_id: None,
        active_prompt: None,
        pending_retry_deadline: None,
        pending_queued_message: None,
        pending_queued_deadline: None,
        pending_steer: None,
        pending_question: None,
        deferred_question: None,
        suppressed_question_tools: HashSet::new(),
        pending_context: if ctx.resume_session_id.is_none() {
            let mut notes = ctx.context_notes.take().unwrap_or_default();
            // A generated kickoff is also a user turn. Keep persona data out of
            // the user block even when no daemon context was supplied.
            if ctx.kickoff.is_some()
                && !ctx.agent.system_prompt.trim().is_empty()
                && !notes
                    .entries
                    .iter()
                    .any(|entry| entry.key == "agenta_persona")
            {
                notes.push_untrusted("agenta_persona", ctx.agent.system_prompt.trim());
            }
            if let Some(history) = ctx.history_context.take() {
                notes.push_untrusted("agenta_history", history);
            }
            notes
        } else {
            ctx.context_notes.take().unwrap_or_default()
        },
        pending_permissions: VecDeque::new(),
        native_full_access,
        pending_startup_composer: (!ctx.acp_options.is_empty() || ctx.initial_permission_mode.is_some())
            .then(Map::new),
        emitted_permission_fallbacks: HashSet::new(),
        started_tools: HashSet::new(),
        tool_meta: HashMap::new(),
        assistant_text: String::new(),
        pending_warning: None,
        thought: None,
        suppress_updates: false,
    };

    let init = client
        .request_until(
            &mut msg_rx,
            "initialize",
            initialize_params(dialect.as_ref()),
            &tx,
            &ctx,
        )
        .await?;
    tracing::info!(runtime = ctx.agent.runtime.as_str(), "ACP initialized");

    let capabilities = capabilities_from_init(&init);
    let resume_id = ctx.resume_session_id.clone();
    let (session_result, resumed) = match resume_id.as_deref() {
        Some(native_id) if capabilities.resume || capabilities.load_session => {
            let mut params = session_params(client.dialect.as_ref(), &ctx);
            params["sessionId"] = json!(native_id);
            let mut restored = if capabilities.resume {
                client
                    .request_until(&mut msg_rx, "session/resume", params.clone(), &tx, &ctx)
                    .await
            } else {
                Err(anyhow!("ACP agent did not advertise session/resume"))
            };
            // A provider can advertise resume but only be able to load some
            // stored conversations. Agenta already has the replayed events.
            if capabilities.load_session
                && restored
                    .as_ref()
                    .is_err_and(|error| !is_authentication_required(error))
            {
                client.setup_composer_updates.clear();
                client.suppress_updates = true;
                restored = client
                    .request_until(&mut msg_rx, "session/load", params, &tx, &ctx)
                    .await;
                client.suppress_updates = false;
            }
            match restored {
                Ok(result) => (result, true),
                Err(error) if resume_required || is_unrecoverable_resume_error(&error) => {
                    return Err(error.context("无法恢复原 ACP 会话，消息尚未发送"))
                }
                Err(error) => {
                    simple_event(
                        &tx,
                        &session_id,
                        SessionEventKind::Notice,
                        format!("恢复 ACP 会话失败，已新建会话：{error:#}"),
                    );
                    (
                        open_new_acp_session(&mut client, &mut msg_rx, &tx, &ctx).await?,
                        false,
                    )
                }
            }
        }
        Some(_) if resume_required => return Err(anyhow!("ACP 未声明恢复能力，消息尚未发送")),
        Some(_) => {
            simple_event(
                &tx,
                &session_id,
                SessionEventKind::Notice,
                "这个 ACP agent 没有声明会话恢复能力，已新建会话。",
            );
            (
                open_new_acp_session(&mut client, &mut msg_rx, &tx, &ctx).await?,
                false,
            )
        }
        None if tx.requires_resume() => return Err(anyhow!("缺少原 ACP 会话 ID，消息尚未发送")),
        None => (
            open_new_acp_session(&mut client, &mut msg_rx, &tx, &ctx).await?,
            false,
        ),
    };
    let acp_session_id = if resumed {
        anyhow::ensure!(
            !resume_required
                || session_result
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .is_none_or(|returned| Some(returned) == resume_id.as_deref()),
            "ACP 返回了不同的会话，消息尚未发送"
        );
        resume_id.clone().unwrap_or_default()
    } else {
        session_result
            .get("sessionId")
            .and_then(Value::as_str)
            .ok_or_else(|| anyhow!("session/new 没有返回 sessionId"))?
            .to_string()
    };
    if acp_session_id.is_empty() {
        return Err(anyhow!("ACP 没有返回 session id"));
    }
    let mut update = AcpComposerUpdate::from_state(&session_result, dialect.as_ref());
    let has_setup_config = update.config_options.is_some();
    // The replayed timeline may contain model choices from an earlier process.
    update.config_options.get_or_insert_with(Vec::new);
    update
        .data
        .insert("images".into(), json!(capabilities.images));
    update.data.insert(
        "embeddedContext".into(),
        json!(capabilities.embedded_context),
    );
    update.data.entry("commands").or_insert_with(|| json!([]));
    if ctx.resume_session_id.is_some() && !resumed {
        update.data.insert("contextUsage".into(), Value::Null);
    }
    client.publish_composer(&tx, &session_id, update);
    for (native_id, update) in std::mem::take(&mut client.setup_composer_updates) {
        // The setup response is newer than notifications buffered before it.
        if native_id == acp_session_id && !(has_setup_config && update.config_options.is_some()) {
            client.publish_composer(&tx, &session_id, update);
        }
    }
    client.session_id = Some(acp_session_id.clone());
    client.capabilities = capabilities;
    configure_session(&mut client, &mut msg_rx, &tx, &ctx).await?;
    if let Some(data) = client.pending_startup_composer.take().filter(|data| !data.is_empty()) {
        emit(&tx, composer_event(&session_id, Value::Object(data)));
    }

    let mut native = native_session_event(&session_id, &acp_session_id);
    if let Some(value) = options
        .permission_override
        .filter(|_| !resumed && client.composer.mode().is_none())
    {
        // Persist the launch selection with the new native id, never on resume.
        native.data.as_mut().unwrap()["composer"] = value;
    }
    emit(&tx, native);

    if ctx.send_initial_prompt {
        emit(&tx, status_event(&session_id, SessionStatus::Running));
        if let Some(prompt) = initial_prompt(&ctx) {
            if let Err(error) = client
                .prompt(&prompt, &ctx.initial_attachments, None, &tx, &ctx)
                .await
            {
                simple_event(
                    &tx,
                    &session_id,
                    SessionEventKind::Error,
                    format!("发送初始任务失败：{error:#}"),
                );
                emit(&tx, status_event(&session_id, SessionStatus::Failed));
            }
        } else {
            simple_event(
                &tx,
                &session_id,
                SessionEventKind::Notice,
                format!("{} 已就绪，发消息开始。", launch.label),
            );
            emit(&tx, status_event(&session_id, SessionStatus::WaitingInput));
        }
    } else {
        tracing::info!(
            session_id = %session_id,
            runtime = launch.label,
            resumed,
            "ACP session ready"
        );
        if client.pending_permissions.is_empty() {
            emit(&tx, status_event(&session_id, SessionStatus::WaitingInput));
        }
    }

    tx.confirm_resume(Ok(()));
    loop {
        let queued_deadline = client.pending_queued_deadline;
        let retry_deadline = client.pending_retry_deadline;
        tokio::select! {
            command = cmd_rx.recv() => {
                let Some(command) = command else { break };
                match command {
                    RuntimeCommand::Send { text, attachments, queue_id, event_data, context_notes, .. } => {
                        client.drain_updates(&mut msg_rx, &tx, &ctx).await?;
                        if client.pending_prompt_id.is_some()
                            || client.pending_retry_deadline.is_some()
                            || !client.pending_permissions.is_empty()
                        {
                            tx.reject_send();
                            tx.reject_delivery(event_data.as_ref(), "当前 ACP 回合仍在运行或等待审批，消息尚未发送");
                            simple_event(&tx, &session_id, SessionEventKind::Error, "当前 ACP 回合仍在运行或等待审批，消息尚未发送");
                            continue;
                        }
                        if client.pending_question.is_some() && !attachments.is_empty() {
                            tx.reject_send();
                            tx.reject_delivery(event_data.as_ref(), "请先用纯文字回答当前提问");
                            simple_event(
                                &tx,
                                &session_id,
                                SessionEventKind::Error,
                                "当前 Agent 正在等待你回答提问，不支持附带图片或文件；请先用纯文字回复（或点击上方选项提交），再发送图片。",
                            );
                            emit(&tx, status_event(&session_id, SessionStatus::WaitingInput));
                            continue;
                        }
                        tx.begin_send();
                        let message = crate::manager::user_message_event_with_data(&session_id, &text, &attachments, queue_id.as_deref(), event_data.as_ref());
                        if let Some(notes) = context_notes {
                            client.pending_context.merge_pending(notes);
                        }
                        if let Err(error) = client.prompt(&text, &attachments, Some(message), &tx, &ctx).await {
                            tx.reject_delivery(event_data.as_ref(), &format!("发送失败：{error:#}"));
                            simple_event(&tx, &session_id, SessionEventKind::Error, format!("发送失败：{error:#}"));
                            if client.pending_prompt_id.is_none() {
                                emit(&tx, status_event(&session_id, SessionStatus::WaitingInput));
                            }
                        } else if event_data.as_ref().is_some_and(|d| d["questionReceipt"].is_string()) {
                            // Keep the question until accept_queued_prompt, even on retries.
                            continue;
                        } else if let Some(pending) = client.pending_question.take() {
                            if !answers_pending_question(event_data.as_ref(), &pending.request_id) {
                                let mut resolved = SessionEvent::new(
                                    &session_id,
                                    0,
                                    SessionEventKind::QuestionResolved,
                                );
                                resolved.data = Some(json!({
                                    "requestId": pending.request_id,
                                    "outcome": "answered",
                                }));
                                emit(&tx, resolved);
                            }
                        }
                    }
                    RuntimeCommand::Resume { native_session_id, reply, restart_seq, .. } => {
                        client.drain_updates(&mut msg_rx, &tx, &ctx).await?;
                        let result = if reply.is_closed()
                            || client.session_id.as_deref() != Some(native_session_id.as_str())
                            || client.pending_prompt_id.is_some()
                            || client.pending_retry_deadline.is_some()
                            || !client.pending_permissions.is_empty()
                            || client.pending_question.is_some()
                        {
                            tx.reject_send();
                            Err(anyhow!("原 ACP 会话已变更，或仍在运行或等待审批"))
                        } else {
                            tx.begin_send();
                            // ACP session/resume only attaches the context. The legacy
                            // continuation prompt starts work on that same session.
                            let notice = resume_notice(&session_id, "已在原 ACP 会话中请求继续运行。", restart_seq);
                            let sent = client.prompt(CONTINUE_IN_CONTEXT_PROMPT, &[], Some(notice), &tx, &ctx).await;
                            if sent.is_err() {
                                tx.reject_turn_start();
                            }
                            sent
                        };
                        let _ = reply.send(result);
                    }
                    RuntimeCommand::Steer { text, attachments, queue_id, event_data, reply, .. } => {
                        client.drain_updates(&mut msg_rx, &tx, &ctx).await?;
                        if !client.pending_permissions.is_empty() {
                            let _ = reply.send(Err(anyhow!("请先处理当前回合的审批")));
                            continue;
                        }
                        if client.pending_steer.is_some() {
                            let _ = reply.send(Err(anyhow!("上一条立即发送消息正在打断当前回合，请稍候")));
                            continue;
                        }
                        if client.pending_prompt_id.is_none() {
                            if client.pending_question.is_some() && !attachments.is_empty() {
                                let _ = reply.send(Err(anyhow!("当前 Agent 正在等待你回答提问，不支持附带图片或文件；请先用纯文字回复")));
                                continue;
                            }
                            if client.pending_retry_deadline.take().is_some() {
                                client.finish_thought(&tx, &session_id);
                                client.finish_prompt(&tx, &session_id, "cancelled", true);
                            }
                            tx.begin_send();
                            let message = crate::manager::user_message_event_with_data(
                                &session_id,
                                &text,
                                &attachments,
                                queue_id.as_deref(),
                                event_data.as_ref(),
                            );
                            let result = client
                                .prompt(&text, &attachments, Some(message), &tx, &ctx)
                                .await;
                            if let Err(error) = result {
                                if client.pending_prompt_id.is_none() {
                                    emit(&tx, status_event(&session_id, SessionStatus::WaitingInput));
                                }
                                let _ = reply.send(Err(error));
                            } else {
                                if let Some(pending) = client.pending_question.take() {
                                    if !answers_pending_question(event_data.as_ref(), &pending.request_id) {
                                        let mut resolved = SessionEvent::new(
                                            &session_id,
                                            0,
                                            SessionEventKind::QuestionResolved,
                                        );
                                        resolved.data = Some(json!({
                                            "requestId": pending.request_id,
                                            "outcome": "answered",
                                        }));
                                        emit(&tx, resolved);
                                    }
                                }
                                let _ = reply.send(Ok(json!({"ok": true})));
                            }
                            continue;
                        }
                        let Some(native_id) = client.session_id.clone() else {
                            let _ = reply.send(Err(anyhow!("当前会话尚未就绪")));
                            continue;
                        };
                        client.pending_steer = Some(PendingAcpSteer {
                            text,
                            attachments,
                            queue_id,
                            event_data,
                        });
                        match client
                            .send_notification("session/cancel", json!({"sessionId": native_id}))
                            .await
                        {
                            Ok(()) => {
                                let _ = reply.send(Ok(json!({"ok": true})));
                            }
                            Err(error) => {
                                client.pending_steer = None;
                                let _ = reply.send(Err(error));
                            }
                        }
                    }
                    RuntimeCommand::ConfigureAcpModel { model_id, reply } => {
                        let result = client.configure_model(&mut msg_rx, &model_id, &tx, &ctx).await;
                        let _ = reply.send(result);
                    }
                    RuntimeCommand::ConfigureAcpOption { config_id, value, reply } => {
                        let result = client.configure_option(&mut msg_rx, &config_id, &value, &tx, &ctx).await;
                        let _ = reply.send(result);
                    }
                    RuntimeCommand::ConfigureAcpEffort { effort, reply } => {
                        let result = client.configure_effort(&mut msg_rx, &effort, &tx, &ctx).await;
                        let _ = reply.send(result);
                    }
                    RuntimeCommand::AnswerQuestion { request_id, answers, reply } => {
                        client.drain_updates(&mut msg_rx, &tx, &ctx).await?;
                        let Some(pending) = client
                            .pending_question
                            .as_ref()
                            .filter(|pending| pending.request_id == request_id)
                            .cloned()
                        else {
                            let _ = reply.send(Err(anyhow!("问题已被回答或已失效")));
                            continue;
                        };
                        if client.pending_prompt_id.is_some()
                            || client.pending_retry_deadline.is_some()
                            || !client.pending_permissions.is_empty()
                        {
                            let _ = reply.send(Err(anyhow!("当前 ACP 回合仍在运行或等待审批")));
                            continue;
                        }
                        let answer_text = crate::format_question_answers(&pending.questions, &answers).unwrap_or_default();
                        if answer_text.trim().is_empty() {
                            let _ = reply.send(Err(anyhow!("请为每个问题提供有效答案")));
                            continue;
                        }
                        let first_prompt = pending
                            .questions
                            .first()
                            .map(|(_, prompt)| prompt.as_str())
                            .unwrap_or("");
                        let event_data = json!({
                            "questionAnswer": {
                                "actionId": request_id,
                                "question": first_prompt,
                                "answer": answer_text,
                            }
                        });
                        tx.begin_send();
                        let message = crate::manager::user_message_event_with_data(
                            &session_id,
                            &answer_text,
                            &[],
                            None,
                            Some(&event_data),
                        );
                        let result = client
                            .prompt(&answer_text, &[], Some(message), &tx, &ctx)
                            .await;
                        match result {
                            Ok(()) => {
                                client.pending_question = None;
                                let mut resolved = SessionEvent::new(
                                    &session_id,
                                    0,
                                    SessionEventKind::QuestionResolved,
                                );
                                resolved.data = Some(json!({
                                    "requestId": request_id,
                                    "outcome": "answered",
                                    "answers": answers,
                                }));
                                emit(&tx, resolved);
                                let _ = reply.send(Ok(()));
                            }
                            Err(error) => {
                                tx.reject_turn_start();
                                let _ = reply.send(Err(error));
                            }
                        }
                    }
                    RuntimeCommand::ConfigurePermissions { reply, .. } => {
                        let _ = reply.send(Err(anyhow!("此 ACP 会话的原生模式由 ACP 配置项管理")));
                    }
                    RuntimeCommand::Interrupt { expected_anchor } => {
                        if expected_anchor.is_some() {
                            client.drain_updates(&mut msg_rx, &tx, &ctx).await?;
                        }
                        if !tx.permits_interrupt(expected_anchor.as_deref()) {
                            continue;
                        }
                        client.pending_steer = None;
                        if let Err(error) = client.interrupt(&tx, &ctx).await {
                            simple_event(&tx, &session_id, SessionEventKind::Error, format!("打断失败：{error:#}"));
                        }
                    }
                    RuntimeCommand::Approve { approval_id, decision, content, reply } => {
                        let result = client
                            .approve(&approval_id, &decision, content.as_ref(), &tx, &ctx)
                            .await;
                        if let Err(error) = &result {
                            tracing::warn!(error = %error, approval_id, "acp approval failed");
                        }
                        if let Some(reply) = reply {
                            let _ = reply.send(result);
                        }
                    }
                    RuntimeCommand::Hibernate { native_id, reply } => {
                        // Closing the native conversation is different from releasing its process.
                        if (client.capabilities.resume || client.capabilities.load_session)
                            && native_id.is_some() && native_id == client.session_id
                            && client.pending_prompt_id.is_none()
                            && client.pending_permissions.is_empty()
                            && client.pending_question.is_none()
                            && msg_rx.is_empty() && tx.hibernate(reply) {
                            let _ = child.kill().await;
                            break;
                        }
                    }
                    RuntimeCommand::Stop => {
                        client.pending_steer = None;
                        client.finish_thought(&tx, &session_id);
                        client.cancel_pending_permissions(&tx, &session_id).await;
                        client.finish_prompt(&tx, &session_id, "cancelled", false);
                        client.close().await;
                        let _ = child.kill().await;
                        emit(&tx, status_event(&session_id, SessionStatus::Interrupted));
                        break;
                    }
                }
            }
            _ = async {
                if let Some(deadline) = retry_deadline {
                    tokio::time::sleep_until(deadline).await;
                }
            }, if retry_deadline.is_some() => {
                if let Err(error) = client.retry_active_prompt(&tx, &ctx).await {
                    tracing::warn!(%error, session_id = %session_id, "ACP retry dispatch failed");
                }
            }
            _ = async {
                if let Some(deadline) = queued_deadline {
                    tokio::time::sleep_until(deadline).await;
                }
            }, if queued_deadline.is_some() => {
                if client.pending_prompt_id.is_some() {
                    client.accept_queued_prompt(&tx, &session_id);
                } else {
                    client.pending_queued_deadline = None;
                }
            }
            message = msg_rx.recv() => {
                match message {
                    Some(message) => {
                        if let Err(error) = client.handle_message(message, &tx, &ctx).await {
                            simple_event(&tx, &session_id, SessionEventKind::Error, format!("处理事件失败：{error:#}"));
                        }
                    }
                    // stdout closing is a provider crash, not a normal stop.
                    // Returning Ok here would let the manager treat the
                    // session as finished without emitting a terminal status.
                    None => {
                        client.finish_thought(&tx, &session_id);
                        client.cancel_pending_permissions(&tx, &session_id).await;
                        client.finish_prompt(&tx, &session_id, "failed", false);
                        return Err(anyhow!("{} 已关闭输出", launch.label));
                    }
                }
            }
            status = child.wait() => {
                client.finish_thought(&tx, &session_id);
                client.cancel_pending_permissions(&tx, &session_id).await;
                let code = status.map(|s| s.code()).unwrap_or(None);
                simple_event(
                    &tx,
                    &session_id,
                    SessionEventKind::Error,
                    format!("{} 已退出（code: {code:?}）", launch.label),
                );
                client.finish_prompt(&tx, &session_id, "failed", false);
                emit(&tx, status_event(&session_id, SessionStatus::Failed));
                break;
            }
        }
    }
    client.finish_thought(&tx, &session_id);
    client.cancel_pending_permissions(&tx, &session_id).await;
    Ok(())
}
