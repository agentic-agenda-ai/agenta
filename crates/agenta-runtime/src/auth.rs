//! Interactive runtime authentication and logout flows.
//!
//! Spawns the target runtime's native ACP or Codex app-server process with
//! Agenta's resolved proxy / credential environment overrides so browser
//! OAuth, API keys, Vertex ADC, and account switching behave consistently.

use crate::acp;
use crate::detect;
use crate::runtime_env::{normalize_runtime_config_patch, resolve_runtime_env, BINARY_OVERRIDE};
use agenta_protocol::{
    RuntimeAuthLoginParams, RuntimeAuthPhase, RuntimeInfo, RuntimeKind, RuntimeSettings,
};
use anyhow::{anyhow, Context, Result};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fmt;
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{ChildStdin, ChildStdout, Command};
use tokio::sync::{mpsc, watch};

const CONTROL_TIMEOUT: Duration = Duration::from_secs(15);
const LOGIN_TIMEOUT: Duration = Duration::from_secs(300);

pub const CLAUDE_API_KEY_ENV: &str = "ANTHROPIC_API_KEY";
pub const CLAUDE_AUTH_TOKEN_ENV: &str = "ANTHROPIC_AUTH_TOKEN";
pub const CLAUDE_OAUTH_TOKEN_ENV: &str = "CLAUDE_CODE_OAUTH_TOKEN";
pub const CLAUDE_BASE_URL_ENV: &str = "ANTHROPIC_BASE_URL";
pub const CLAUDE_CONFIG_DIR_ENV: &str = "CLAUDE_CONFIG_DIR";

fn clean_env_value(raw: Option<&str>) -> Option<&str> {
    raw.map(str::trim)
        .filter(|value| !value.is_empty() && !value.chars().any(char::is_control))
}

/// Apply the Claude credential settings that are stored in runtimeConfig.
/// An explicit login-method selection replaces credentials and endpoints
/// inherited from `runtime_env` so stale tokens or gateway URLs cannot redirect
/// the verified configuration: local login ignores API keys, and API-key login
/// injects the Keychain key after this step.
pub fn apply_claude_config(env: &mut BTreeMap<String, String>, settings: &RuntimeSettings) {
    if matches!(settings.auth_method.as_deref(), Some("local" | "api-key")) {
        for key in [
            CLAUDE_API_KEY_ENV,
            CLAUDE_AUTH_TOKEN_ENV,
            CLAUDE_OAUTH_TOKEN_ENV,
            CLAUDE_BASE_URL_ENV,
            CLAUDE_CONFIG_DIR_ENV,
        ] {
            env.remove(key);
        }
    }
    if let Some(url) = clean_env_value(settings.anthropic_base_url.as_deref()) {
        env.insert(CLAUDE_BASE_URL_ENV.to_string(), url.to_string());
    }
    if let Some(dir) = clean_env_value(settings.config_dir.as_deref()) {
        env.insert(CLAUDE_CONFIG_DIR_ENV.to_string(), dir.to_string());
    }
}

pub fn apply_claude_api_key(env: &mut BTreeMap<String, String>, api_key: &str) {
    if let Some(key) = clean_env_value(Some(api_key)) {
        env.insert(CLAUDE_API_KEY_ENV.to_string(), key.to_string());
    }
}

pub type Env = BTreeMap<String, String>;

pub const GEMINI_KEYCHAIN_SERVICE: &str = "ai.agenticagenda.agenta.gemini";
pub const CLAUDE_KEYCHAIN_SERVICE: &str = "ai.agenticagenda.agenta.claude";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeychainFormat {
    Plain,
    BoundGatewayConfigDir,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct KeychainRequirement {
    pub method: &'static str,
    pub service: &'static str,
    pub env_var: &'static str,
    pub label: &'static str,
    pub format: KeychainFormat,
}

// SQLite snapshots and Keychain writes cannot commit atomically. Keep the
// destination with the secret so even an in-flight old snapshot fails closed.
#[derive(serde::Serialize, serde::Deserialize)]
struct BoundCredential {
    gateway: Option<String>,
    config_dir: Option<String>,
    key: String,
}

impl KeychainRequirement {
    pub fn encode(&self, cfg: &RuntimeSettings, key: &str) -> Result<String> {
        match self.format {
            KeychainFormat::Plain => Ok(key.to_owned()),
            KeychainFormat::BoundGatewayConfigDir => Ok(serde_json::to_string(&BoundCredential {
                gateway: cfg.anthropic_base_url.clone(),
                config_dir: cfg.config_dir.clone(),
                key: key.to_owned(),
            })?),
        }
    }

    pub fn decode(&self, cfg: &RuntimeSettings, stored: &str) -> Result<String> {
        match self.format {
            KeychainFormat::Plain => Ok(stored.to_owned()),
            KeychainFormat::BoundGatewayConfigDir => {
                let saved: BoundCredential = serde_json::from_str(stored)?;
                anyhow::ensure!(
                    saved.gateway == cfg.anthropic_base_url && saved.config_dir == cfg.config_dir,
                    "Claude 密钥与当前网关或配置目录不匹配，请重新验证"
                );
                Ok(saved.key)
            }
        }
    }

    pub fn apply_secret(&self, env: &mut Env, secret: &str) {
        match self.format {
            KeychainFormat::Plain => {
                env.insert(self.env_var.to_owned(), secret.to_owned());
            }
            KeychainFormat::BoundGatewayConfigDir => {
                if let Some(secret) = clean_env_value(Some(secret)) {
                    env.insert(self.env_var.to_owned(), secret.to_owned());
                }
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KeychainMutation {
    None,
    Set(String),
    Delete,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LogoutSettingsReset {
    None,
    ClearAuthMethod,
    SetAuthMethod(&'static str),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AuthFlow {
    Antigravity,
    Codex,
    Claude,
    Unsupported,
    Noop,
}

type ApplyEnvFn = fn(&mut Env, &RuntimeSettings);
type PrepareLoginFn =
    fn(&mut RuntimeSettings, &RuntimeAuthLoginParams) -> std::result::Result<(), String>;
type VerificationFailureFn = fn(bool, &RuntimeInfo) -> String;
type CopyAuthSettingsFn = fn(&mut RuntimeSettings, &RuntimeSettings);
type KeychainMutationFn = fn(
    &KeychainRequirement,
    Option<&str>,
    &RuntimeSettings,
    Option<&str>,
) -> Result<KeychainMutation>;
type StrictLogoutFn = fn(&RuntimeSettings) -> bool;

struct KeychainSpec {
    requirement: KeychainRequirement,
    save_mutation: KeychainMutationFn,
}

pub struct RuntimeAuthDescriptor {
    kind: RuntimeKind,
    supported_methods: &'static [&'static str],
    default_method: Option<&'static str>,
    api_key_methods: &'static [&'static str],
    supports_account_isolation: bool,
    account_home_env: Option<&'static str>,
    keychain: Option<KeychainSpec>,
    apply_env: ApplyEnvFn,
    prepare_login: PrepareLoginFn,
    verification_failure: VerificationFailureFn,
    copy_auth_settings: Option<CopyAuthSettingsFn>,
    logout_reset: LogoutSettingsReset,
    strict_logout: StrictLogoutFn,
    flow: AuthFlow,
    verify_before_save: bool,
}

impl RuntimeAuthDescriptor {
    pub fn kind(&self) -> RuntimeKind {
        self.kind
    }

    pub fn supported_auth_methods(&self) -> &'static [&'static str] {
        self.supported_methods
    }

    pub fn default_auth_method(&self) -> Option<&'static str> {
        self.default_method
    }

    pub fn supports_account_isolation(&self) -> bool {
        self.supports_account_isolation
    }

    pub fn supports_interactive_auth(&self) -> bool {
        !self.supported_methods.is_empty()
    }

    pub fn account_home_env(&self) -> Option<&'static str> {
        self.account_home_env
    }

    pub fn method_requires_api_key(&self, method: &str) -> bool {
        self.api_key_methods.contains(&method)
    }

    pub fn apply_settings_env(&self, env: &mut Env, cfg: &RuntimeSettings) {
        if let Some(path) = &cfg.binary_path {
            env.insert(BINARY_OVERRIDE.into(), path.clone());
        }
        (self.apply_env)(env, cfg);
    }

    pub fn keychain_binding(&self, cfg: &RuntimeSettings) -> Option<KeychainRequirement> {
        self.keychain
            .as_ref()
            .map(|spec| spec.requirement)
            .filter(|requirement| cfg.auth_method.as_deref() == Some(requirement.method))
    }

    pub fn keychain(&self) -> Option<KeychainRequirement> {
        self.keychain.as_ref().map(|spec| spec.requirement)
    }

    pub fn keychain_save_mutation(
        &self,
        current_auth_method: Option<&str>,
        cfg: &RuntimeSettings,
        key: Option<&str>,
    ) -> Result<KeychainMutation> {
        match &self.keychain {
            Some(spec) => (spec.save_mutation)(&spec.requirement, current_auth_method, cfg, key),
            None => Ok(KeychainMutation::None),
        }
    }

    pub fn prepare_login_settings(
        &self,
        cfg: &mut RuntimeSettings,
        params: &RuntimeAuthLoginParams,
    ) -> std::result::Result<(), String> {
        (self.prepare_login)(cfg, params)
    }

    pub fn apply_login_api_key(&self, env: &mut Env, method: &str, key: Option<&str>) {
        let Some(key) = key else {
            return;
        };
        let Some(requirement) = self
            .keychain
            .as_ref()
            .map(|spec| spec.requirement)
            .filter(|requirement| requirement.method == method)
        else {
            return;
        };
        if let Some(clean) = clean_env_value(Some(key)) {
            requirement.apply_secret(env, clean);
        }
    }

    pub fn verification_failure(&self, has_key: bool, info: &RuntimeInfo) -> String {
        (self.verification_failure)(has_key, info)
    }

    pub fn login_failure_message(&self, has_key: bool, error: String) -> String {
        if has_key {
            "密钥验证失败，请检查密钥及代理设置".to_owned()
        } else {
            error
        }
    }

    pub fn persists_auth_settings(&self) -> bool {
        self.copy_auth_settings.is_some()
    }

    pub fn copy_auth_settings(&self, current: &mut RuntimeSettings, source: &RuntimeSettings) {
        if let Some(copy) = self.copy_auth_settings {
            copy(current, source);
        }
    }

    pub fn logout_settings_reset(&self) -> LogoutSettingsReset {
        self.logout_reset
    }

    pub fn requires_signed_out_after_logout(&self, cfg: &RuntimeSettings) -> bool {
        (self.strict_logout)(cfg)
    }

    pub fn verifies_before_save(&self) -> bool {
        self.verify_before_save
    }

    fn flow(&self) -> AuthFlow {
        self.flow
    }
}

fn apply_noop_env(_env: &mut Env, _cfg: &RuntimeSettings) {}

fn apply_antigravity_env(env: &mut Env, cfg: &RuntimeSettings) {
    if cfg.auth_method.as_deref() == Some("agent-platform") {
        for (name, value) in [
            ("GOOGLE_CLOUD_PROJECT", &cfg.gcp_project),
            ("GOOGLE_CLOUD_LOCATION", &cfg.gcp_location),
        ] {
            if let Some(value) = value {
                env.insert(name.into(), value.clone());
            }
        }
    }
}

fn apply_claude_env(env: &mut Env, cfg: &RuntimeSettings) {
    apply_claude_config(env, cfg);
}

fn prepare_noop_login(
    _cfg: &mut RuntimeSettings,
    _params: &RuntimeAuthLoginParams,
) -> std::result::Result<(), String> {
    Ok(())
}

fn prepare_antigravity_login(
    cfg: &mut RuntimeSettings,
    params: &RuntimeAuthLoginParams,
) -> std::result::Result<(), String> {
    if cfg.auth_method.as_deref() != Some("agent-platform") {
        return Ok(());
    }
    let field = |value: Option<&str>| {
        value
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty() && !v.chars().any(char::is_control))
            .ok_or_else(|| "请填写 Google Cloud 项目和区域".to_string())
    };
    cfg.gcp_project = Some(field(params.gcp_project.as_deref())?);
    cfg.gcp_location = Some(field(params.gcp_location.as_deref())?);
    Ok(())
}

fn prepare_claude_login(
    cfg: &mut RuntimeSettings,
    params: &RuntimeAuthLoginParams,
) -> std::result::Result<(), String> {
    let mut patch = RuntimeSettings::default();
    patch.anthropic_base_url = params.anthropic_base_url.clone();
    patch.config_dir = params.config_dir.clone();
    let normalized = normalize_runtime_config_patch(BTreeMap::from([(
        RuntimeKind::Claude.as_str().to_owned(),
        patch,
    )]))?;
    if let Some(normalized) = normalized.get(RuntimeKind::Claude.as_str()) {
        if params.anthropic_base_url.is_some() {
            cfg.anthropic_base_url = normalized.anthropic_base_url.clone();
        }
        if params.config_dir.is_some() {
            cfg.config_dir = normalized.config_dir.clone();
        }
    }
    Ok(())
}

fn default_verification_failure(has_key: bool, _info: &RuntimeInfo) -> String {
    if has_key {
        "密钥验证失败，请检查密钥及代理设置".into()
    } else {
        "未能验证登录，请重新检测运行时".into()
    }
}

fn claude_verification_failure(has_key: bool, info: &RuntimeInfo) -> String {
    if !info.available {
        let detail = info.detail.trim();
        return if detail.is_empty() {
            "未找到 claude-agent-acp，请先安装适配器".into()
        } else {
            detail.to_string()
        };
    }
    if has_key {
        return "密钥验证失败，请检查密钥及代理设置".into();
    }
    "未能验证本机 Claude 登录态，请先登录 Claude Code 或改用 API 密钥".into()
}

fn copy_antigravity_auth_settings(current: &mut RuntimeSettings, source: &RuntimeSettings) {
    current.auth_method.clone_from(&source.auth_method);
    current.gcp_project.clone_from(&source.gcp_project);
    current.gcp_location.clone_from(&source.gcp_location);
}

fn copy_claude_auth_settings(current: &mut RuntimeSettings, source: &RuntimeSettings) {
    current.auth_method.clone_from(&source.auth_method);
    current
        .anthropic_base_url
        .clone_from(&source.anthropic_base_url);
    current.config_dir.clone_from(&source.config_dir);
}

fn antigravity_keychain_mutation(
    requirement: &KeychainRequirement,
    current_auth_method: Option<&str>,
    cfg: &RuntimeSettings,
    key: Option<&str>,
) -> Result<KeychainMutation> {
    if let Some(key) = key {
        return Ok(KeychainMutation::Set(requirement.encode(cfg, key)?));
    }
    if current_auth_method == Some(requirement.method) {
        Ok(KeychainMutation::Delete)
    } else {
        Ok(KeychainMutation::None)
    }
}

fn claude_keychain_mutation(
    requirement: &KeychainRequirement,
    _current_auth_method: Option<&str>,
    cfg: &RuntimeSettings,
    key: Option<&str>,
) -> Result<KeychainMutation> {
    if cfg.auth_method.as_deref() == Some(requirement.method) {
        match key {
            Some(key) => Ok(KeychainMutation::Set(requirement.encode(cfg, key)?)),
            None => Ok(KeychainMutation::None),
        }
    } else {
        Ok(KeychainMutation::Delete)
    }
}

fn always_requires_signed_out(_cfg: &RuntimeSettings) -> bool {
    true
}

fn claude_requires_signed_out(cfg: &RuntimeSettings) -> bool {
    cfg.auth_method.as_deref() != Some("api-key")
}

const ANTIGRAVITY_METHODS: &[&str] = &[
    "oauth-personal",
    "oauth-business",
    "gemini-api-key",
    "agent-platform",
];
const CODEX_METHODS: &[&str] = &["chatgpt", "apiKey"];
const CLAUDE_METHODS: &[&str] = &["local", "api-key"];

static DESCRIPTORS: [RuntimeAuthDescriptor; 5] = [
    RuntimeAuthDescriptor {
        kind: RuntimeKind::Codex,
        supported_methods: CODEX_METHODS,
        default_method: Some("chatgpt"),
        api_key_methods: &["apiKey"],
        supports_account_isolation: true,
        account_home_env: Some("CODEX_HOME"),
        keychain: None,
        apply_env: apply_noop_env,
        prepare_login: prepare_noop_login,
        verification_failure: default_verification_failure,
        copy_auth_settings: None,
        logout_reset: LogoutSettingsReset::None,
        strict_logout: always_requires_signed_out,
        flow: AuthFlow::Codex,
        verify_before_save: false,
    },
    RuntimeAuthDescriptor {
        kind: RuntimeKind::Dsh,
        supported_methods: &[],
        default_method: None,
        api_key_methods: &[],
        supports_account_isolation: false,
        account_home_env: None,
        keychain: None,
        apply_env: apply_noop_env,
        prepare_login: prepare_noop_login,
        verification_failure: default_verification_failure,
        copy_auth_settings: None,
        logout_reset: LogoutSettingsReset::None,
        strict_logout: always_requires_signed_out,
        flow: AuthFlow::Unsupported,
        verify_before_save: false,
    },
    RuntimeAuthDescriptor {
        kind: RuntimeKind::Antigravity,
        supported_methods: ANTIGRAVITY_METHODS,
        default_method: Some("oauth-personal"),
        api_key_methods: &["gemini-api-key"],
        supports_account_isolation: false,
        account_home_env: None,
        keychain: Some(KeychainSpec {
            requirement: KeychainRequirement {
                method: "gemini-api-key",
                service: GEMINI_KEYCHAIN_SERVICE,
                env_var: "GEMINI_API_KEY",
                label: "Gemini",
                format: KeychainFormat::Plain,
            },
            save_mutation: antigravity_keychain_mutation,
        }),
        apply_env: apply_antigravity_env,
        prepare_login: prepare_antigravity_login,
        verification_failure: default_verification_failure,
        copy_auth_settings: Some(copy_antigravity_auth_settings),
        logout_reset: LogoutSettingsReset::ClearAuthMethod,
        strict_logout: always_requires_signed_out,
        flow: AuthFlow::Antigravity,
        verify_before_save: false,
    },
    RuntimeAuthDescriptor {
        kind: RuntimeKind::Claude,
        supported_methods: CLAUDE_METHODS,
        default_method: Some("local"),
        api_key_methods: &["api-key"],
        supports_account_isolation: false,
        account_home_env: None,
        keychain: Some(KeychainSpec {
            requirement: KeychainRequirement {
                method: "api-key",
                service: CLAUDE_KEYCHAIN_SERVICE,
                env_var: CLAUDE_API_KEY_ENV,
                label: "Claude",
                format: KeychainFormat::BoundGatewayConfigDir,
            },
            save_mutation: claude_keychain_mutation,
        }),
        apply_env: apply_claude_env,
        prepare_login: prepare_claude_login,
        verification_failure: claude_verification_failure,
        copy_auth_settings: Some(copy_claude_auth_settings),
        logout_reset: LogoutSettingsReset::SetAuthMethod("local"),
        strict_logout: claude_requires_signed_out,
        flow: AuthFlow::Claude,
        verify_before_save: true,
    },
    RuntimeAuthDescriptor {
        kind: RuntimeKind::Fake,
        supported_methods: &[],
        default_method: None,
        api_key_methods: &[],
        supports_account_isolation: false,
        account_home_env: None,
        keychain: None,
        apply_env: apply_noop_env,
        prepare_login: prepare_noop_login,
        verification_failure: default_verification_failure,
        copy_auth_settings: None,
        logout_reset: LogoutSettingsReset::None,
        strict_logout: always_requires_signed_out,
        flow: AuthFlow::Noop,
        verify_before_save: false,
    },
];

pub fn auth_descriptors() -> &'static [RuntimeAuthDescriptor] {
    &DESCRIPTORS
}

pub fn auth_descriptor(kind: RuntimeKind) -> &'static RuntimeAuthDescriptor {
    auth_descriptors()
        .iter()
        .find(|descriptor| descriptor.kind == kind)
        .expect("runtime auth descriptor registry is missing a runtime")
}

pub fn auth_descriptor_for_id(id: &str) -> Option<&'static RuntimeAuthDescriptor> {
    auth_descriptors()
        .iter()
        .find(|descriptor| descriptor.kind.as_str() == id)
}

#[derive(Debug, Clone)]
pub struct AuthCancelled;

impl fmt::Display for AuthCancelled {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("已取消登录")
    }
}

impl std::error::Error for AuthCancelled {}

#[derive(Debug, Clone)]
pub struct RuntimeAuthProgress {
    pub phase: RuntimeAuthPhase,
    pub auth_url: Option<String>,
    pub detail: Option<String>,
}

pub fn extract_oauth_url(line: &str) -> Option<String> {
    let idx = line.find("https://").or_else(|| line.find("http://"))?;
    let tail = &line[idx..];
    let url: String = tail
        .chars()
        .take_while(|ch| {
            !ch.is_whitespace() && !matches!(ch, '"' | '\'' | '<' | '>' | ')' | ']' | ',')
        })
        .collect();
    if url.starts_with("http://") || url.starts_with("https://") {
        let lower = url.to_ascii_lowercase();
        if lower.contains("accounts.google.com")
            || lower.contains("oauth")
            || lower.contains("auth.openai.com")
            || lower.contains("chatgpt.com")
            || lower.contains("authorize")
            || lower.contains("login")
        {
            return Some(url);
        }
    }
    None
}

fn find_auth_url_in_value(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => extract_oauth_url(text),
        Value::Object(map) => {
            for key in ["authUrl", "auth_url", "verificationUrl", "url", "loginUrl"] {
                if let Some(found) = map.get(key).and_then(Value::as_str) {
                    if found.starts_with("http://") || found.starts_with("https://") {
                        return Some(found.to_string());
                    }
                }
            }
            for child in map.values() {
                if let Some(found) = find_auth_url_in_value(child) {
                    return Some(found);
                }
            }
            None
        }
        Value::Array(items) => items.iter().find_map(find_auth_url_in_value),
        _ => None,
    }
}

async fn write_json_line(stdin: &mut ChildStdin, value: &Value) -> Result<()> {
    let mut line = serde_json::to_vec(value)?;
    line.push(b'\n');
    stdin.write_all(&line).await?;
    stdin.flush().await?;
    Ok(())
}

fn emit_progress(
    tx: &mpsc::UnboundedSender<RuntimeAuthProgress>,
    phase: RuntimeAuthPhase,
    auth_url: Option<String>,
    detail: Option<String>,
) {
    let _ = tx.send(RuntimeAuthProgress {
        phase,
        auth_url,
        detail,
    });
}

async fn rpc_call(
    stdin: &mut ChildStdin,
    lines: &mut tokio::io::Lines<BufReader<ChildStdout>>,
    id: u64,
    method: &str,
    params: Value,
    timeout: Duration,
    progress_tx: Option<&mpsc::UnboundedSender<RuntimeAuthProgress>>,
    cancel_rx: Option<&mut watch::Receiver<bool>>,
) -> Result<std::result::Result<Value, Value>> {
    write_json_line(
        stdin,
        &json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}),
    )
    .await?;

    let mut cancel_rx = cancel_rx;
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        if cancel_rx.as_ref().is_some_and(|rx| *rx.borrow()) {
            return Err(anyhow::Error::new(AuthCancelled));
        }
        let next_line = tokio::select! {
            _ = tokio::time::sleep_until(deadline) => {
                return Err(anyhow!("{method} 超时"));
            }
            changed = async {
                match cancel_rx.as_deref_mut() {
                    Some(rx) => rx.changed().await.is_ok(),
                    None => std::future::pending::<bool>().await,
                }
            } => {
                if changed {
                    return Err(anyhow::Error::new(AuthCancelled));
                }
                continue;
            }
            line = lines.next_line() => line?,
        };
        let Some(line) = next_line else {
            return Err(anyhow!("进程在 {method} 返回前已退出"));
        };
        let Ok(msg) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if let Some(tx) = progress_tx {
            if msg.get("id").is_none() || msg.get("id").and_then(Value::as_u64) != Some(id) {
                if let Some(url) = find_auth_url_in_value(&msg) {
                    emit_progress(tx, RuntimeAuthPhase::AwaitingBrowser, Some(url), None);
                }
            }
        }
        if msg.get("id").and_then(Value::as_u64) == Some(id) && msg.get("method").is_none() {
            if let Some(err) = msg.get("error") {
                return Ok(Err(err.clone()));
            }
            return Ok(Ok(msg.get("result").cloned().unwrap_or(Value::Null)));
        }
    }
}

fn rpc_error_text(err: &Value) -> String {
    err.get("message")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(ToString::to_string)
        .unwrap_or_else(|| err.to_string())
}

pub async fn login_runtime(
    home: &Path,
    runtime: RuntimeKind,
    configured_env: &BTreeMap<String, String>,
    settings: &RuntimeSettings,
    method_id: &str,
    switch_account: bool,
    api_key: Option<&str>,
    progress_tx: mpsc::UnboundedSender<RuntimeAuthProgress>,
    mut cancel_rx: watch::Receiver<bool>,
) -> Result<()> {
    let descriptor = auth_descriptor(runtime);
    let mut env = configured_env.clone();
    descriptor.apply_settings_env(&mut env, settings);
    descriptor.apply_login_api_key(&mut env, method_id, api_key);
    let configured_env = &env;
    match descriptor.flow() {
        AuthFlow::Antigravity => {
            login_antigravity(
                home,
                configured_env,
                settings,
                method_id,
                switch_account,
                api_key,
                progress_tx,
                &mut cancel_rx,
            )
            .await
        }
        AuthFlow::Codex => {
            login_codex(
                configured_env,
                settings,
                method_id,
                switch_account,
                api_key,
                progress_tx,
                &mut cancel_rx,
            )
            .await
        }
        AuthFlow::Claude => login_claude(method_id, api_key, progress_tx, &mut cancel_rx).await,
        AuthFlow::Unsupported => Err(anyhow!("{} 暂不支持在应用内登录", runtime.display_name())),
        AuthFlow::Noop => Ok(()),
    }
}

pub async fn logout_runtime(
    home: &Path,
    runtime: RuntimeKind,
    configured_env: &BTreeMap<String, String>,
    settings: &RuntimeSettings,
) -> Result<()> {
    let descriptor = auth_descriptor(runtime);
    let mut env = configured_env.clone();
    descriptor.apply_settings_env(&mut env, settings);
    let configured_env = &env;
    let result = match descriptor.flow() {
        AuthFlow::Antigravity => logout_antigravity(home, configured_env, settings).await,
        AuthFlow::Codex => logout_codex(configured_env, settings).await,
        AuthFlow::Claude => logout_claude(home, configured_env, settings).await,
        AuthFlow::Unsupported => Err(anyhow!(
            "{} 暂不支持在应用内退出登录",
            runtime.display_name()
        )),
        AuthFlow::Noop => Ok(()),
    };
    result.map_err(|error| {
        anyhow!(
            "{}",
            crate::runtime_env::redact_diagnostic(&format!("{error:#}"), &env, settings)
        )
    })
}

async fn login_claude(
    method_id: &str,
    api_key: Option<&str>,
    progress_tx: mpsc::UnboundedSender<RuntimeAuthProgress>,
    cancel_rx: &mut watch::Receiver<bool>,
) -> Result<()> {
    if *cancel_rx.borrow() {
        return Err(anyhow::Error::new(AuthCancelled));
    }
    match method_id {
        "api-key" => {
            let key = api_key
                .map(str::trim)
                .filter(|key| !key.is_empty())
                .ok_or_else(|| anyhow!("请输入 Anthropic API 密钥"))?;
            if key.chars().any(char::is_control) {
                return Err(anyhow!("Anthropic API 密钥格式不正确"));
            }
            emit_progress(
                &progress_tx,
                RuntimeAuthPhase::Verifying,
                None,
                Some("正在保存 Claude API 密钥…".to_string()),
            );
            Ok(())
        }
        "local" => {
            emit_progress(
                &progress_tx,
                RuntimeAuthPhase::Verifying,
                None,
                Some("正在检查本机 Claude 登录态…".to_string()),
            );
            Ok(())
        }
        _ => Err(anyhow!("不支持的 Claude 登录方式")),
    }
}

async fn logout_claude(
    home: &Path,
    configured_env: &BTreeMap<String, String>,
    settings: &RuntimeSettings,
) -> Result<()> {
    // An API key lives in the Keychain; runtime_auth clears it without touching
    // the user's native Claude CLI login.
    if settings.auth_method.as_deref() == Some("api-key") {
        return Ok(());
    }
    let launch = crate::acp::claude_auth_launch(home, configured_env)?;
    let auth_cwd = home.join("runtimes/claude-sessions/auth");
    tokio::fs::create_dir_all(&auth_cwd).await?;
    let mut child = launch
        .command()
        .current_dir(&auth_cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .with_context(|| format!("启动 {} 失败", launch.label))?;

    let mut stdin = child.stdin.take().context("Claude stdin 不可用")?;
    let stdout = child.stdout.take().context("Claude stdout 不可用")?;
    let mut lines = BufReader::new(stdout).lines();

    let init = rpc_call(
        &mut stdin,
        &mut lines,
        1,
        "initialize",
        json!({
            "protocolVersion": 1,
            "clientCapabilities": {"fs": {"readTextFile": false, "writeTextFile": false}, "terminal": false},
            "clientInfo": {"name": "agenta", "title": "Agenta", "version": env!("CARGO_PKG_VERSION")}
        }),
        CONTROL_TIMEOUT,
        None,
        None,
    )
    .await?;
    if let Err(err) = init {
        let _ = child.kill().await;
        return Err(anyhow!(
            "Claude Code ACP 初始化失败：{}",
            rpc_error_text(&err)
        ));
    }

    let logout_res = rpc_call(
        &mut stdin,
        &mut lines,
        2,
        "logout",
        json!({}),
        CONTROL_TIMEOUT,
        None,
        None,
    )
    .await;
    let _ = child.kill().await;
    match logout_res {
        Ok(Ok(_)) => Ok(()),
        Ok(Err(err)) => Err(anyhow!(
            "Claude Code 退出登录失败：{}",
            rpc_error_text(&err)
        )),
        Err(error) => Err(anyhow!("Claude Code 退出登录失败：{}", error.to_string())),
    }
}

async fn login_antigravity(
    home: &Path,
    configured_env: &BTreeMap<String, String>,
    _settings: &RuntimeSettings,
    method_id: &str,
    switch_account: bool,
    api_key: Option<&str>,
    progress_tx: mpsc::UnboundedSender<RuntimeAuthProgress>,
    cancel_rx: &mut watch::Receiver<bool>,
) -> Result<()> {
    let launch = acp::auth_launch(configured_env)?;
    let auth_cwd = home.join("runtimes/antigravity-sessions/auth");
    tokio::fs::create_dir_all(&auth_cwd).await?;

    let mut child = launch
        .command()
        .current_dir(&auth_cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .with_context(|| format!("启动 {} 失败", launch.label))?;

    let mut stdin = child.stdin.take().context("Antigravity stdin 不可用")?;
    let stdout = child.stdout.take().context("Antigravity stdout 不可用")?;
    let stderr = child.stderr.take().context("Antigravity stderr 不可用")?;
    let mut lines = BufReader::new(stdout).lines();

    let err_tx = progress_tx.clone();
    let is_oauth = matches!(method_id, "oauth-personal" | "oauth-business");
    let stderr_handle = tokio::spawn(async move {
        let mut err_lines = BufReader::new(stderr).lines();
        while let Ok(Some(line)) = err_lines.next_line().await {
            if !is_oauth {
                continue;
            }
            if let Some(url) = extract_oauth_url(&line) {
                emit_progress(&err_tx, RuntimeAuthPhase::AwaitingBrowser, Some(url), None);
            }
        }
    });

    let init = rpc_call(
        &mut stdin,
        &mut lines,
        1,
        "initialize",
        json!({
            "protocolVersion": 1,
            "clientCapabilities": {"fs": {"readTextFile": false, "writeTextFile": false}, "terminal": false},
            "clientInfo": {"name": "agenta", "title": "Agenta", "version": env!("CARGO_PKG_VERSION")}
        }),
        CONTROL_TIMEOUT,
        None,
        Some(cancel_rx),
    )
    .await?;
    if let Err(err) = init {
        let _ = child.kill().await;
        return Err(anyhow!("Antigravity 初始化失败：{}", rpc_error_text(&err)));
    }

    if let Ok(info) = &init {
        if let Some(methods) = info["authMethods"].as_array() {
            if !methods.iter().any(|entry| entry["id"] == method_id) {
                return Err(anyhow!("当前 Antigravity 版本不支持此登录方式"));
            }
        }
    }
    let mut next_id = 2u64;
    if switch_account {
        rpc_call(
            &mut stdin,
            &mut lines,
            next_id,
            "logout",
            json!({}),
            CONTROL_TIMEOUT,
            None,
            Some(cancel_rx),
        )
        .await?
        .map_err(|err| anyhow!("退出当前账号失败：{}", rpc_error_text(&err)))?;
        next_id += 1;
    }

    if is_oauth {
        emit_progress(
            &progress_tx,
            RuntimeAuthPhase::AwaitingBrowser,
            None,
            Some("正在打开浏览器完成 Google 授权…".to_string()),
        );
    } else {
        emit_progress(
            &progress_tx,
            RuntimeAuthPhase::Verifying,
            None,
            Some("正在验证凭据…".to_string()),
        );
    }

    let mut params = json!({"methodId": method_id});
    if method_id == "gemini-api-key" {
        if let Some(key) = api_key.map(str::trim).filter(|key| !key.is_empty()) {
            params["_meta"] = json!({"apiKey": key});
        }
    }

    let auth_result = rpc_call(
        &mut stdin,
        &mut lines,
        next_id,
        "authenticate",
        params,
        if is_oauth {
            LOGIN_TIMEOUT
        } else {
            CONTROL_TIMEOUT
        },
        is_oauth.then_some(&progress_tx),
        Some(cancel_rx),
    )
    .await;
    next_id += 1;

    match auth_result {
        Ok(Ok(_)) => {}
        Ok(Err(err)) => {
            let _ = child.kill().await;
            return Err(anyhow!("Antigravity 登录失败：{}", rpc_error_text(&err)));
        }
        Err(error) => {
            let _ = child.kill().await;
            return Err(error);
        }
    }

    if !is_oauth {
        let session_result = rpc_call(
            &mut stdin,
            &mut lines,
            next_id,
            "session/new",
            json!({"cwd": auth_cwd, "mcpServers": []}),
            CONTROL_TIMEOUT,
            None,
            Some(cancel_rx),
        )
        .await;
        if let Err(err) = session_result? {
            let _ = child.kill().await;
            return Err(anyhow!(
                "Antigravity 凭据验证失败：{}",
                rpc_error_text(&err)
            ));
        }
    }

    let _ = child.kill().await;
    let _ = tokio::time::timeout(Duration::from_millis(100), stderr_handle).await;
    Ok(())
}

async fn logout_antigravity(
    home: &Path,
    configured_env: &BTreeMap<String, String>,
    _settings: &RuntimeSettings,
) -> Result<()> {
    let launch = acp::auth_launch(configured_env)?;
    let auth_cwd = home.join("runtimes/antigravity-sessions/auth");
    tokio::fs::create_dir_all(&auth_cwd).await?;

    let mut child = launch
        .command()
        .current_dir(&auth_cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .with_context(|| format!("启动 {} 失败", launch.label))?;

    let mut stdin = child.stdin.take().context("Antigravity stdin 不可用")?;
    let stdout = child.stdout.take().context("Antigravity stdout 不可用")?;
    let mut lines = BufReader::new(stdout).lines();

    let init = rpc_call(
        &mut stdin,
        &mut lines,
        1,
        "initialize",
        json!({
            "protocolVersion": 1,
            "clientCapabilities": {"fs": {"readTextFile": false, "writeTextFile": false}, "terminal": false},
            "clientInfo": {"name": "agenta", "title": "Agenta", "version": env!("CARGO_PKG_VERSION")}
        }),
        CONTROL_TIMEOUT,
        None,
        None,
    )
    .await?;
    if let Err(err) = init {
        let _ = child.kill().await;
        return Err(anyhow!("Antigravity 初始化失败：{}", rpc_error_text(&err)));
    }

    let logout_res = rpc_call(
        &mut stdin,
        &mut lines,
        2,
        "logout",
        json!({}),
        CONTROL_TIMEOUT,
        None,
        None,
    )
    .await;
    let _ = child.kill().await;
    match logout_res {
        Ok(Ok(_)) => Ok(()),
        Ok(Err(err)) => Err(anyhow!(
            "Antigravity 退出登录失败：{}",
            rpc_error_text(&err)
        )),
        Err(error) => Err(error),
    }
}

fn bind_account(cmd: &mut Command, env: &BTreeMap<String, String>) {
    if let Some(home) = env.get("CODEX_HOME") {
        detect::isolate_codex_account(cmd);
        cmd.env("CODEX_HOME", home);
    }
}

async fn login_codex(
    configured_env: &BTreeMap<String, String>,
    _settings: &RuntimeSettings,
    method_id: &str,
    switch_account: bool,
    api_key: Option<&str>,
    progress_tx: mpsc::UnboundedSender<RuntimeAuthProgress>,
    cancel_rx: &mut watch::Receiver<bool>,
) -> Result<()> {
    let bin = detect::codex_binary(configured_env).ok_or_else(|| anyhow!("没有找到 codex CLI"))?;
    let resolved = resolve_runtime_env(RuntimeKind::Codex, configured_env);

    let mut cmd = Command::new(&bin);
    for (key, value) in &resolved.vars {
        cmd.env(key, value);
    }
    bind_account(&mut cmd, configured_env);
    let mut child = cmd
        .arg("app-server")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .with_context(|| format!("启动 {} app-server 失败", bin.display()))?;

    let mut stdin = child.stdin.take().context("Codex stdin 不可用")?;
    let stdout = child.stdout.take().context("Codex stdout 不可用")?;
    let mut lines = BufReader::new(stdout).lines();

    let init = rpc_call(
        &mut stdin,
        &mut lines,
        1,
        "initialize",
        json!({
            "clientInfo": {"name": "agenta", "title": "Agenta", "version": env!("CARGO_PKG_VERSION")},
            "capabilities": {"experimentalApi": true, "requestAttestation": false}
        }),
        CONTROL_TIMEOUT,
        None,
        Some(cancel_rx),
    )
    .await?;
    if let Err(err) = init {
        let _ = child.kill().await;
        return Err(anyhow!("Codex 初始化失败：{}", rpc_error_text(&err)));
    }

    let mut next_id = 2u64;
    if switch_account {
        rpc_call(
            &mut stdin,
            &mut lines,
            next_id,
            "account/logout",
            json!({}),
            CONTROL_TIMEOUT,
            None,
            Some(cancel_rx),
        )
        .await?
        .map_err(|err| anyhow!("退出当前账号失败：{}", rpc_error_text(&err)))?;
        next_id += 1;
    }

    if method_id == "apiKey" {
        let key = api_key
            .map(str::trim)
            .filter(|val| !val.is_empty())
            .ok_or_else(|| anyhow!("请输入 OpenAI API 密钥"))?;
        emit_progress(
            &progress_tx,
            RuntimeAuthPhase::Verifying,
            None,
            Some("正在验证 OpenAI API 密钥…".to_string()),
        );
        let res = rpc_call(
            &mut stdin,
            &mut lines,
            next_id,
            "account/login/start",
            json!({"type": "apiKey", "apiKey": key}),
            CONTROL_TIMEOUT,
            None,
            Some(cancel_rx),
        )
        .await;
        let _ = child.kill().await;
        return match res {
            Ok(Ok(_)) => Ok(()),
            Ok(Err(err)) => Err(anyhow!("OpenAI API 密钥登录失败：{}", rpc_error_text(&err))),
            Err(error) => Err(error),
        };
    }

    let start = rpc_call(
        &mut stdin,
        &mut lines,
        next_id,
        "account/login/start",
        json!({"type": "chatgpt"}),
        CONTROL_TIMEOUT,
        None,
        Some(cancel_rx),
    )
    .await?;
    let start_result = match start {
        Ok(result) => result,
        Err(err) => {
            let _ = child.kill().await;
            return Err(anyhow!("启动 Codex 登录失败：{}", rpc_error_text(&err)));
        }
    };
    let login_id = start_result
        .get("loginId")
        .and_then(Value::as_str)
        .map(str::to_string);
    let auth_url = start_result
        .get("authUrl")
        .and_then(Value::as_str)
        .map(str::to_string);

    emit_progress(
        &progress_tx,
        RuntimeAuthPhase::AwaitingBrowser,
        auth_url,
        Some("请在浏览器中完成 ChatGPT 登录…".to_string()),
    );

    let deadline = tokio::time::Instant::now() + LOGIN_TIMEOUT;
    loop {
        if *cancel_rx.borrow() {
            cancel_codex_login(&mut stdin, &mut child, next_id + 1, login_id.as_deref()).await;
            return Err(anyhow::Error::new(AuthCancelled));
        }

        let next_line = tokio::select! {
            _ = tokio::time::sleep_until(deadline) => {
                let _ = child.kill().await;
                return Err(anyhow!("Codex 浏览器登录超时"));
            }
            changed = cancel_rx.changed() => {
                if changed.is_ok() && *cancel_rx.borrow() {
                    cancel_codex_login(&mut stdin, &mut child, next_id + 1, login_id.as_deref()).await;
                    return Err(anyhow::Error::new(AuthCancelled));
                }
                continue;
            }
            line = lines.next_line() => line?,
        };

        let Some(line) = next_line else {
            let _ = child.kill().await;
            return Err(anyhow!("Codex 登录进程提前退出"));
        };
        let Ok(msg) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if msg.get("method").and_then(Value::as_str) == Some("account/login/completed") {
            let params = &msg["params"];
            if let (Some(expected), Some(actual)) = (
                login_id.as_deref(),
                params.get("loginId").and_then(Value::as_str),
            ) {
                if expected != actual {
                    continue;
                }
            }
            let _ = child.kill().await;
            if params.get("success").and_then(Value::as_bool) == Some(true) {
                return Ok(());
            }
            let error = params
                .get("error")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("Codex 登录未完成");
            return Err(anyhow!("{error}"));
        }
    }
}

async fn cancel_codex_login(
    stdin: &mut ChildStdin,
    child: &mut tokio::process::Child,
    cancel_id: u64,
    login_id: Option<&str>,
) {
    if let Some(id) = login_id {
        let _ = write_json_line(
            stdin,
            &json!({"jsonrpc": "2.0", "id": cancel_id, "method": "account/login/cancel", "params": {"loginId": id}}),
        )
        .await;
        let _ = tokio::time::timeout(Duration::from_millis(200), child.wait()).await;
    }
    let _ = child.kill().await;
}

async fn logout_codex(
    configured_env: &BTreeMap<String, String>,
    _settings: &RuntimeSettings,
) -> Result<()> {
    let bin = detect::codex_binary(configured_env).ok_or_else(|| anyhow!("没有找到 codex CLI"))?;
    let resolved = resolve_runtime_env(RuntimeKind::Codex, configured_env);

    let mut cmd = Command::new(&bin);
    for (key, value) in &resolved.vars {
        cmd.env(key, value);
    }
    bind_account(&mut cmd, configured_env);
    let mut child = cmd
        .arg("app-server")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .with_context(|| format!("启动 {} app-server 失败", bin.display()))?;

    let mut stdin = child.stdin.take().context("Codex stdin 不可用")?;
    let stdout = child.stdout.take().context("Codex stdout 不可用")?;
    let mut lines = BufReader::new(stdout).lines();

    let init = rpc_call(
        &mut stdin,
        &mut lines,
        1,
        "initialize",
        json!({
            "clientInfo": {"name": "agenta", "title": "Agenta", "version": env!("CARGO_PKG_VERSION")},
            "capabilities": {"experimentalApi": true, "requestAttestation": false}
        }),
        CONTROL_TIMEOUT,
        None,
        None,
    )
    .await?;
    if let Err(err) = init {
        let _ = child.kill().await;
        return Err(anyhow!("Codex 初始化失败：{}", rpc_error_text(&err)));
    }

    let logout_res = rpc_call(
        &mut stdin,
        &mut lines,
        2,
        "account/logout",
        json!({}),
        CONTROL_TIMEOUT,
        None,
        None,
    )
    .await;
    let _ = child.kill().await;
    match logout_res {
        Ok(Ok(_)) => Ok(()),
        Ok(Err(err)) if err.get("code").and_then(Value::as_i64) == Some(-32601) => {
            let mut fallback = Command::new(&bin);
            for (key, value) in &resolved.vars {
                fallback.env(key, value);
            }
            bind_account(&mut fallback, configured_env);
            let output = tokio::time::timeout(
                CONTROL_TIMEOUT,
                fallback.arg("logout").stdin(Stdio::null()).output(),
            )
            .await
            .context("codex logout 超时")?
            .with_context(|| format!("执行 {} logout 失败", bin.display()))?;
            if output.status.success() {
                Ok(())
            } else {
                Err(anyhow!(
                    "Codex 退出登录失败：{}",
                    String::from_utf8_lossy(&output.stderr).trim()
                ))
            }
        }
        Ok(Err(err)) => Err(anyhow!("Codex 退出登录失败：{}", rpc_error_text(&err))),
        Err(error) => Err(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn write_executable(dir: &Path, name: &str, body: &str) -> Result<std::path::PathBuf> {
        let path = dir.join(name);
        std::fs::write(&path, body)?;
        let mut perms = std::fs::metadata(&path)?.permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&path, perms)?;
        Ok(path)
    }

    #[tokio::test]
    async fn antigravity_switch_account_and_logout_forward_proxy_env() -> Result<()> {
        let root = std::env::temp_dir().join(format!("agenta-auth-ag-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root)?;
        let log_file = root.join("calls.log");
        let bin = write_executable(
            &root,
            "antigravity",
            &format!(
                r#"#!/bin/sh
echo "ARGS:$*" >> "{log}"
echo "PROXY:${{HTTPS_PROXY:-}} NO_PROXY:${{NO_PROXY:-}}" >> "{log}"
while IFS= read -r req; do
    echo "REQ:$req" >> "{log}"
    id=${{req#*'"id":'}}
    id=${{id%%,*}}
    case "$req" in
        *'"method":"initialize"'*)
            printf '{{"jsonrpc":"2.0","id":%s,"result":{{"protocolVersion":1}}}}\n' "$id"
            ;;
        *'"method":"logout"'*)
            printf '{{"jsonrpc":"2.0","id":%s,"result":{{}}}}\n' "$id"
            ;;
        *'"method":"authenticate"'*)
            printf 'Open browser: https://accounts.google.com/o/oauth2/v2/auth?client_id=test-ag\n' >&2
            printf '{{"jsonrpc":"2.0","id":%s,"result":{{}}}}\n' "$id"
            ;;
    esac
done
"#,
                log = log_file.display()
            ),
        )?;

        let mut configured = BTreeMap::new();
        configured.insert(
            "HTTPS_PROXY".to_string(),
            "http://127.0.0.1:17890".to_string(),
        );
        let settings = RuntimeSettings {
            binary_path: Some(bin.to_string_lossy().into_owned()),
            auth_method: Some("oauth-personal".to_string()),
            ..Default::default()
        };

        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_cancel_tx, cancel_rx) = watch::channel(false);
        login_runtime(
            &root,
            RuntimeKind::Antigravity,
            &configured,
            &settings,
            "oauth-personal",
            true,
            None,
            tx,
            cancel_rx,
        )
        .await?;

        let mut saw_browser_url = None;
        while let Ok(progress) = rx.try_recv() {
            if let Some(url) = progress.auth_url {
                saw_browser_url = Some(url);
            }
        }
        assert_eq!(
            saw_browser_url.as_deref(),
            Some("https://accounts.google.com/o/oauth2/v2/auth?client_id=test-ag")
        );

        logout_runtime(&root, RuntimeKind::Antigravity, &configured, &settings).await?;

        let log = tokio::fs::read_to_string(&log_file).await?;
        let _ = std::fs::remove_dir_all(&root);
        assert!(log.lines().any(|line| line.trim() == "ARGS:acp"));
        assert!(log.contains("PROXY:http://127.0.0.1:17890 NO_PROXY:"));
        let req_methods: Vec<String> = log
            .lines()
            .filter_map(|line| line.strip_prefix("REQ:"))
            .filter_map(|raw| serde_json::from_str::<Value>(raw).ok())
            .filter_map(|val| val["method"].as_str().map(str::to_owned))
            .collect();
        assert_eq!(
            req_methods,
            [
                "initialize",
                "logout",
                "authenticate",
                "initialize",
                "logout"
            ]
        );
        Ok(())
    }

    #[tokio::test]
    async fn codex_chatgpt_login_emits_auth_url_and_handles_cancel() -> Result<()> {
        let root = std::env::temp_dir().join(format!("agenta-auth-cx-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root)?;
        let cancel_log = root.join("cancel.log");
        let bin = write_executable(
            &root,
            "mock-codex",
            &format!(
                r#"#!/bin/sh
while IFS= read -r req; do
    echo "$req" >> "{log}"
    id=${{req#*'"id":'}}
    id=${{id%%,*}}
    case "$req" in
        *'"method":"initialize"'*)
            printf '{{"id":%s,"result":{{}}}}\n' "$id"
            ;;
        *'"method":"account/login/start"'*)
            printf '{{"id":%s,"result":{{"type":"chatgpt","loginId":"l1","authUrl":"https://auth.openai.com/authorize?test=1"}}}}\n' "$id"
            if [ "${{HOLD_AUTH:-0}}" != "1" ]; then
                sleep 0.05
                printf '{{"method":"account/login/completed","params":{{"loginId":"l1","success":true,"error":null}}}}\n'
            fi
            ;;
        *'"method":"account/login/cancel"'*)
            exit 0
            ;;
        *'"method":"account/logout"'*)
            printf '{{"id":%s,"result":{{}}}}\n' "$id"
            ;;
    esac
done
"#,
                log = cancel_log.display()
            ),
        )?;

        let settings = RuntimeSettings {
            binary_path: Some(bin.to_string_lossy().into_owned()),
            auth_method: Some("chatgpt".to_string()),
            ..Default::default()
        };

        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_cancel_tx, cancel_rx) = watch::channel(false);
        login_runtime(
            &root,
            RuntimeKind::Codex,
            &BTreeMap::new(),
            &settings,
            "chatgpt",
            false,
            None,
            tx,
            cancel_rx,
        )
        .await?;

        let mut saw_url = None;
        while let Ok(progress) = rx.try_recv() {
            if let Some(url) = progress.auth_url {
                saw_url = Some(url);
            }
        }
        assert_eq!(
            saw_url.as_deref(),
            Some("https://auth.openai.com/authorize?test=1")
        );

        let mut env_hold = BTreeMap::new();
        env_hold.insert("HOLD_AUTH".to_string(), "1".to_string());
        let (tx2, mut rx2) = mpsc::unbounded_channel::<RuntimeAuthProgress>();
        let (cancel_tx2, cancel_rx2) = watch::channel(false);
        let cancel_task = tokio::spawn(async move {
            while let Some(progress) = rx2.recv().await {
                if progress.auth_url.is_some() {
                    let _ = cancel_tx2.send(true);
                    break;
                }
            }
        });
        let cancelled = login_runtime(
            &root,
            RuntimeKind::Codex,
            &env_hold,
            &settings,
            "chatgpt",
            false,
            None,
            tx2,
            cancel_rx2,
        )
        .await;
        let _ = cancel_task.await;
        assert!(cancelled
            .unwrap_err()
            .downcast_ref::<AuthCancelled>()
            .is_some());

        logout_runtime(&root, RuntimeKind::Codex, &BTreeMap::new(), &settings).await?;

        let logged = tokio::fs::read_to_string(&cancel_log).await?;
        let _ = std::fs::remove_dir_all(&root);
        assert!(logged.contains(r#""method":"account/login/cancel""#));
        assert!(logged.contains(r#""method":"account/logout""#));
        Ok(())
    }

    #[tokio::test]
    async fn claude_local_logout_uses_adapter_and_forwards_gateway_env() -> Result<()> {
        let root =
            std::env::temp_dir().join(format!("agenta-auth-claude-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root)?;
        let log_file = root.join("claude.log");
        let bin = write_executable(
            &root,
            "claude-agent-acp",
            &format!(
                r#"#!/bin/sh
echo "ARGS:$*" >> "{log}"
echo "BASE:${{ANTHROPIC_BASE_URL:-}}" >> "{log}"
echo "CONFIG:${{CLAUDE_CONFIG_DIR:-}}" >> "{log}"
echo "KEY:${{ANTHROPIC_API_KEY:-}}" >> "{log}"
while IFS= read -r req; do
    echo "REQ:$req" >> "{log}"
    id=${{req#*'"id":'}}
    id=${{id%%,*}}
    case "$req" in
        *'"method":"initialize"'*)
            printf '{{"jsonrpc":"2.0","id":%s,"result":{{"protocolVersion":1}}}}\n' "$id"
            ;;
        *'"method":"logout"'*)
            printf '{{"jsonrpc":"2.0","id":%s,"result":{{}}}}\n' "$id"
            ;;
        *) exit 1 ;;
    esac
done
"#,
                log = log_file.display()
            ),
        )?;
        let config_dir = root.join("claude-config");
        let settings = RuntimeSettings {
            binary_path: Some(bin.to_string_lossy().into_owned()),
            auth_method: Some("local".to_string()),
            anthropic_base_url: Some("https://gateway.example.test".to_string()),
            config_dir: Some(config_dir.to_string_lossy().into_owned()),
            ..Default::default()
        };
        let mut configured = BTreeMap::new();
        configured.insert(
            CLAUDE_API_KEY_ENV.to_string(),
            "sk-ant-should-not-leak-123".to_string(),
        );

        logout_runtime(&root, RuntimeKind::Claude, &configured, &settings).await?;

        let log = tokio::fs::read_to_string(&log_file).await?;
        let _ = std::fs::remove_dir_all(&root);
        assert!(log.lines().any(|line| line == "ARGS:--hide-claude-auth"));
        assert!(log.contains("BASE:https://gateway.example.test"));
        assert!(log.contains(&format!("CONFIG:{}", config_dir.display())));
        assert!(log.lines().any(|line| line == "KEY:"));
        assert!(!log.contains("sk-ant-should-not-leak-123"));
        let methods: Vec<String> = log
            .lines()
            .filter_map(|line| line.strip_prefix("REQ:"))
            .filter_map(|raw| serde_json::from_str::<Value>(raw).ok())
            .filter_map(|val| val["method"].as_str().map(str::to_owned))
            .collect();
        assert_eq!(methods, ["initialize", "logout"]);
        Ok(())
    }

    #[tokio::test]
    async fn claude_api_key_logout_does_not_touch_the_local_cli_login() -> Result<()> {
        let root =
            std::env::temp_dir().join(format!("agenta-auth-claude-key-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root)?;
        let settings = RuntimeSettings {
            binary_path: Some(
                root.join("missing-claude-agent-acp")
                    .to_string_lossy()
                    .into_owned(),
            ),
            auth_method: Some("api-key".to_string()),
            ..Default::default()
        };

        logout_runtime(&root, RuntimeKind::Claude, &BTreeMap::new(), &settings).await?;
        let _ = std::fs::remove_dir_all(&root);
        Ok(())
    }

    #[tokio::test]
    async fn claude_login_selection_validates_key_without_spawning() -> Result<()> {
        let root =
            std::env::temp_dir().join(format!("agenta-auth-claude-login-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root)?;
        let settings = RuntimeSettings::default();

        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_cancel_tx, cancel_rx) = watch::channel(false);
        login_runtime(
            &root,
            RuntimeKind::Claude,
            &BTreeMap::new(),
            &settings,
            "local",
            false,
            None,
            tx,
            cancel_rx,
        )
        .await?;
        let progress = rx.try_recv().expect("Claude local selection progress");
        assert_eq!(progress.phase, RuntimeAuthPhase::Verifying);

        let (tx2, _rx2) = mpsc::unbounded_channel();
        let (_cancel_tx2, cancel_rx2) = watch::channel(false);
        login_runtime(
            &root,
            RuntimeKind::Claude,
            &BTreeMap::new(),
            &settings,
            "api-key",
            false,
            Some("sk-ant-valid-fixture-key"),
            tx2,
            cancel_rx2,
        )
        .await?;

        let (tx3, _rx3) = mpsc::unbounded_channel();
        let (_cancel_tx3, cancel_rx3) = watch::channel(false);
        let missing = login_runtime(
            &root,
            RuntimeKind::Claude,
            &BTreeMap::new(),
            &settings,
            "api-key",
            false,
            None,
            tx3,
            cancel_rx3,
        )
        .await
        .unwrap_err();
        assert!(missing.to_string().contains("Anthropic API 密钥"));

        let bad_key = "sk-ant-bad\nsecret";
        let (tx4, _rx4) = mpsc::unbounded_channel();
        let (_cancel_tx4, cancel_rx4) = watch::channel(false);
        let bad = login_runtime(
            &root,
            RuntimeKind::Claude,
            &BTreeMap::new(),
            &settings,
            "api-key",
            false,
            Some(bad_key),
            tx4,
            cancel_rx4,
        )
        .await
        .unwrap_err();
        assert!(!bad.to_string().contains("sk-ant-bad"));
        let _ = std::fs::remove_dir_all(&root);
        Ok(())
    }

    #[test]
    fn claude_env_helpers_inject_trimmed_values_and_select_local() {
        let stale_env = |env: &mut BTreeMap<String, String>| {
            env.insert(CLAUDE_API_KEY_ENV.to_string(), "from-env".to_string());
            env.insert(
                CLAUDE_AUTH_TOKEN_ENV.to_string(),
                "stale-auth-token".to_string(),
            );
            env.insert(
                CLAUDE_OAUTH_TOKEN_ENV.to_string(),
                "stale-oauth-token".to_string(),
            );
            env.insert(
                CLAUDE_BASE_URL_ENV.to_string(),
                "https://stale.example.test".to_string(),
            );
        };

        let mut env = BTreeMap::new();
        stale_env(&mut env);
        let local = RuntimeSettings {
            auth_method: Some("local".to_string()),
            anthropic_base_url: Some(" https://gateway.example.test ".to_string()),
            config_dir: Some(" /tmp/claude-profile ".to_string()),
            ..Default::default()
        };
        apply_claude_config(&mut env, &local);
        assert!(!env.contains_key(CLAUDE_API_KEY_ENV));
        assert!(!env.contains_key(CLAUDE_AUTH_TOKEN_ENV));
        assert!(!env.contains_key(CLAUDE_OAUTH_TOKEN_ENV));
        assert_eq!(
            env.get(CLAUDE_BASE_URL_ENV).map(String::as_str),
            Some("https://gateway.example.test")
        );
        assert_eq!(
            env.get(CLAUDE_CONFIG_DIR_ENV).map(String::as_str),
            Some("/tmp/claude-profile")
        );

        let mut api_env = BTreeMap::new();
        stale_env(&mut api_env);
        let api_key = RuntimeSettings {
            auth_method: Some("api-key".to_string()),
            anthropic_base_url: Some("https://gateway.example.test".to_string()),
            config_dir: None,
            ..Default::default()
        };
        apply_claude_config(&mut api_env, &api_key);
        assert!(!api_env.contains_key(CLAUDE_API_KEY_ENV));
        assert!(!api_env.contains_key(CLAUDE_AUTH_TOKEN_ENV));
        assert!(!api_env.contains_key(CLAUDE_OAUTH_TOKEN_ENV));
        assert_eq!(
            api_env.get(CLAUDE_BASE_URL_ENV).map(String::as_str),
            Some("https://gateway.example.test")
        );
        assert!(!api_env.contains_key(CLAUDE_CONFIG_DIR_ENV));
        apply_claude_api_key(&mut api_env, " sk-ant-test-key ");
        assert_eq!(
            api_env.get(CLAUDE_API_KEY_ENV).map(String::as_str),
            Some("sk-ant-test-key")
        );
        apply_claude_api_key(&mut api_env, "   ");
        assert_eq!(
            api_env.get(CLAUDE_API_KEY_ENV).map(String::as_str),
            Some("sk-ant-test-key")
        );
    }

    #[test]
    fn claude_auth_launch_does_not_fall_back_from_a_stale_override() {
        let root =
            std::env::temp_dir().join(format!("agenta-auth-claude-bin-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let bin = write_executable(&root, "claude-agent-acp", "#!/bin/sh\n").unwrap();
        let mut configured = BTreeMap::new();
        configured.insert(
            BINARY_OVERRIDE.to_string(),
            bin.to_string_lossy().into_owned(),
        );
        let launch = acp::claude_auth_launch(&root, &configured).unwrap();
        assert_eq!(launch.program, bin.to_string_lossy().to_string());
        assert!(launch.args.iter().any(|arg| arg == "--hide-claude-auth"));

        let mut stale = BTreeMap::new();
        stale.insert(
            BINARY_OVERRIDE.to_string(),
            root.join("missing-claude-agent-acp")
                .to_string_lossy()
                .into_owned(),
        );
        assert!(acp::claude_auth_launch(&root, &stale).is_err());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn claude_logout_errors_are_redacted() -> Result<()> {
        let root =
            std::env::temp_dir().join(format!("agenta-auth-claude-err-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root)?;
        let bin = write_executable(
            &root,
            "claude-agent-acp",
            r#"#!/bin/sh
while IFS= read -r req; do
    id=${req#*'"id":'}
    id=${id%%,*}
    case "$req" in
        *'"method":"initialize"'*)
            printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1}}\n' "$id"
            ;;
        *'"method":"logout"'*)
            printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32000,"message":"logout failed sk-ant-leak-fixture-123"}}\n' "$id"
            ;;
    esac
done
"#,
        )?;
        let settings = RuntimeSettings {
            binary_path: Some(bin.to_string_lossy().into_owned()),
            auth_method: Some("local".to_string()),
            anthropic_base_url: Some("https://gateway.example.test".to_string()),
            ..Default::default()
        };

        let error = logout_runtime(&root, RuntimeKind::Claude, &BTreeMap::new(), &settings)
            .await
            .unwrap_err();
        let _ = std::fs::remove_dir_all(&root);
        let message = format!("{error:#}");
        assert!(message.contains("Claude Code 退出登录失败"), "{message}");
        assert!(!message.contains("sk-ant-leak-fixture-123"), "{message}");
        assert!(message.contains("***"), "{message}");
        Ok(())
    }

    fn login_params(runtime: RuntimeKind) -> RuntimeAuthLoginParams {
        RuntimeAuthLoginParams {
            anthropic_base_url: None,
            config_dir: None,
            account_id: None,
            runtime,
            method_id: None,
            switch_account: None,
            api_key: None,
            gcp_project: None,
            gcp_location: None,
        }
    }

    #[test]
    fn descriptors_cover_every_runtime_with_matching_auth_methods() {
        use crate::runtime_env::is_valid_auth_method;

        assert_eq!(auth_descriptors().len(), RuntimeKind::ALL.len());
        for kind in RuntimeKind::ALL {
            let descriptor = auth_descriptor(kind);
            assert_eq!(descriptor.kind(), kind);
            assert_eq!(
                descriptor.supports_account_isolation(),
                kind.capabilities().isolated_account(),
                "{kind:?}"
            );
            if let Some(default_method) = descriptor.default_auth_method() {
                assert!(descriptor
                    .supported_auth_methods()
                    .contains(&default_method));
            }
            for method in [
                "chatgpt",
                "apiKey",
                "oauth-personal",
                "oauth-business",
                "gemini-api-key",
                "agent-platform",
                "local",
                "api-key",
                "unknown",
                "",
            ] {
                assert_eq!(
                    descriptor.supported_auth_methods().contains(&method),
                    is_valid_auth_method(kind.as_str(), method),
                    "{kind:?} {method}"
                );
                if descriptor.method_requires_api_key(method) {
                    assert!(descriptor.supported_auth_methods().contains(&method));
                    assert!(matches!(method, "apiKey" | "gemini-api-key" | "api-key"));
                }
            }
        }

        assert_eq!(
            auth_descriptor(RuntimeKind::Codex).supported_auth_methods(),
            &["chatgpt", "apiKey"][..]
        );
        assert_eq!(
            auth_descriptor(RuntimeKind::Codex).default_auth_method(),
            Some("chatgpt")
        );
        assert_eq!(
            auth_descriptor(RuntimeKind::Codex).account_home_env(),
            Some("CODEX_HOME")
        );
        assert_eq!(
            auth_descriptor(RuntimeKind::Claude).supported_auth_methods(),
            &["local", "api-key"][..]
        );
        assert_eq!(
            auth_descriptor(RuntimeKind::Claude).default_auth_method(),
            Some("local")
        );
        assert_eq!(
            auth_descriptor(RuntimeKind::Antigravity).default_auth_method(),
            Some("oauth-personal")
        );
        assert!(auth_descriptor(RuntimeKind::Antigravity)
            .supported_auth_methods()
            .contains(&"agent-platform"));
        for kind in [RuntimeKind::Dsh, RuntimeKind::Fake] {
            assert!(auth_descriptor(kind).supported_auth_methods().is_empty());
            assert_eq!(auth_descriptor(kind).default_auth_method(), None);
            assert!(!auth_descriptor(kind).supports_interactive_auth());
        }
    }

    #[test]
    fn keychain_binding_is_declared_per_runtime_and_binds_claude_destination() -> Result<()> {
        let ag_key = RuntimeSettings {
            auth_method: Some("gemini-api-key".into()),
            ..Default::default()
        };
        let ag = auth_descriptor(RuntimeKind::Antigravity)
            .keychain_binding(&ag_key)
            .expect("gemini keychain binding");
        assert_eq!(ag.service, GEMINI_KEYCHAIN_SERVICE);
        assert_eq!(ag.env_var, "GEMINI_API_KEY");
        assert_eq!(ag.format, KeychainFormat::Plain);
        assert!(auth_descriptor(RuntimeKind::Antigravity)
            .keychain_binding(&RuntimeSettings {
                auth_method: Some("oauth-personal".into()),
                ..Default::default()
            })
            .is_none());

        let cfg = RuntimeSettings {
            auth_method: Some("api-key".into()),
            anthropic_base_url: Some("https://gateway.example.test".into()),
            config_dir: Some("/tmp/claude".into()),
            ..Default::default()
        };
        let claude = auth_descriptor(RuntimeKind::Claude)
            .keychain_binding(&cfg)
            .expect("claude keychain binding");
        assert_eq!(claude.service, CLAUDE_KEYCHAIN_SERVICE);
        assert_eq!(claude.env_var, CLAUDE_API_KEY_ENV);
        assert_eq!(claude.format, KeychainFormat::BoundGatewayConfigDir);
        assert!(auth_descriptor(RuntimeKind::Claude)
            .keychain_binding(&RuntimeSettings {
                auth_method: Some("local".into()),
                ..Default::default()
            })
            .is_none());
        assert!(auth_descriptor(RuntimeKind::Codex)
            .keychain_binding(&RuntimeSettings {
                auth_method: Some("apiKey".into()),
                ..Default::default()
            })
            .is_none());

        let stored = claude.encode(&cfg, "sk-ant-fixture")?;
        assert_eq!(claude.decode(&cfg, &stored)?, "sk-ant-fixture");
        let mut other_gateway = cfg.clone();
        other_gateway.anthropic_base_url = Some("https://other.example.test".into());
        let mismatch = claude.decode(&other_gateway, &stored).unwrap_err();
        assert!(mismatch.to_string().contains("不匹配"), "{mismatch}");
        let mut other_dir = cfg.clone();
        other_dir.config_dir = Some("/tmp/other".into());
        assert!(claude.decode(&other_dir, &stored).is_err());
        assert!(claude.decode(&cfg, "not-json").is_err());
        assert_eq!(ag.encode(&ag_key, "gemini-fixture")?, "gemini-fixture");
        assert_eq!(ag.decode(&ag_key, "gemini-fixture")?, "gemini-fixture");
        Ok(())
    }

    #[test]
    fn descriptor_env_application_preserves_claude_and_cloud_contracts() {
        let mut env = BTreeMap::from([
            (BINARY_OVERRIDE.to_string(), "/old/bin".to_string()),
            (CLAUDE_API_KEY_ENV.to_string(), "from-env".to_string()),
            (CLAUDE_AUTH_TOKEN_ENV.to_string(), "stale-auth".to_string()),
            (
                CLAUDE_OAUTH_TOKEN_ENV.to_string(),
                "stale-oauth".to_string(),
            ),
            (
                CLAUDE_BASE_URL_ENV.to_string(),
                "https://stale.example.test".to_string(),
            ),
            (
                CLAUDE_CONFIG_DIR_ENV.to_string(),
                "/stale-claude".to_string(),
            ),
        ]);
        let cfg = RuntimeSettings {
            binary_path: Some("/new/bin".into()),
            auth_method: Some("local".into()),
            anthropic_base_url: Some(" https://gateway.example.test ".into()),
            config_dir: Some(" /tmp/claude ".into()),
            ..Default::default()
        };
        auth_descriptor(RuntimeKind::Claude).apply_settings_env(&mut env, &cfg);
        assert_eq!(
            env.get(BINARY_OVERRIDE).map(String::as_str),
            Some("/new/bin")
        );
        assert!(!env.contains_key(CLAUDE_API_KEY_ENV));
        assert!(!env.contains_key(CLAUDE_AUTH_TOKEN_ENV));
        assert!(!env.contains_key(CLAUDE_OAUTH_TOKEN_ENV));
        assert_eq!(
            env.get(CLAUDE_BASE_URL_ENV).map(String::as_str),
            Some("https://gateway.example.test")
        );
        assert_eq!(
            env.get(CLAUDE_CONFIG_DIR_ENV).map(String::as_str),
            Some("/tmp/claude")
        );

        let mut ag_env = BTreeMap::new();
        let ag_cfg = RuntimeSettings {
            auth_method: Some("agent-platform".into()),
            gcp_project: Some("sample-project".into()),
            gcp_location: Some("global".into()),
            ..Default::default()
        };
        auth_descriptor(RuntimeKind::Antigravity).apply_settings_env(&mut ag_env, &ag_cfg);
        assert_eq!(
            ag_env.get("GOOGLE_CLOUD_PROJECT").map(String::as_str),
            Some("sample-project")
        );
        assert_eq!(
            ag_env.get("GOOGLE_CLOUD_LOCATION").map(String::as_str),
            Some("global")
        );

        let mut oauth_env = BTreeMap::new();
        let oauth_cfg = RuntimeSettings {
            auth_method: Some("oauth-personal".into()),
            gcp_project: Some("ignored".into()),
            gcp_location: Some("ignored".into()),
            ..Default::default()
        };
        auth_descriptor(RuntimeKind::Antigravity).apply_settings_env(&mut oauth_env, &oauth_cfg);
        assert!(!oauth_env.contains_key("GOOGLE_CLOUD_PROJECT"));
        assert!(!oauth_env.contains_key("GOOGLE_CLOUD_LOCATION"));
    }

    #[test]
    fn descriptor_prepare_login_validates_runtime_specific_settings() {
        let claude = auth_descriptor(RuntimeKind::Claude);
        let mut cfg = RuntimeSettings {
            auth_method: Some("api-key".into()),
            ..Default::default()
        };
        let mut params = login_params(RuntimeKind::Claude);
        params.anthropic_base_url = Some("https://user:pass@gateway.example.test".into());
        let error = claude
            .prepare_login_settings(&mut cfg, &params)
            .unwrap_err();
        assert!(error.contains("网关地址"), "{error}");

        params.anthropic_base_url = None;
        params.config_dir = Some("relative/claude".into());
        let error = claude
            .prepare_login_settings(&mut cfg, &params)
            .unwrap_err();
        assert!(error.contains("绝对路径"), "{error}");

        params.anthropic_base_url = Some(" https://new.example.test ".into());
        params.config_dir = Some(" /tmp/new-claude ".into());
        claude.prepare_login_settings(&mut cfg, &params).unwrap();
        assert_eq!(
            cfg.anthropic_base_url.as_deref(),
            Some("https://new.example.test")
        );
        assert_eq!(cfg.config_dir.as_deref(), Some("/tmp/new-claude"));

        params.anthropic_base_url = Some(String::new());
        params.config_dir = Some(String::new());
        claude.prepare_login_settings(&mut cfg, &params).unwrap();
        assert!(cfg.anthropic_base_url.is_none());
        assert!(cfg.config_dir.is_none());

        let ag = auth_descriptor(RuntimeKind::Antigravity);
        let mut ag_cfg = RuntimeSettings {
            auth_method: Some("agent-platform".into()),
            ..Default::default()
        };
        let mut ag_params = login_params(RuntimeKind::Antigravity);
        let error = ag
            .prepare_login_settings(&mut ag_cfg, &ag_params)
            .unwrap_err();
        assert!(error.contains("Google Cloud 项目"), "{error}");
        ag_params.gcp_project = Some(" sample-project ".into());
        ag_params.gcp_location = Some(" global ".into());
        ag.prepare_login_settings(&mut ag_cfg, &ag_params).unwrap();
        assert_eq!(ag_cfg.gcp_project.as_deref(), Some("sample-project"));
        assert_eq!(ag_cfg.gcp_location.as_deref(), Some("global"));

        let mut oauth_cfg = RuntimeSettings {
            auth_method: Some("oauth-personal".into()),
            gcp_project: Some("kept".into()),
            ..Default::default()
        };
        ag_params.gcp_project = Some("ignored".into());
        ag_params.gcp_location = Some("ignored".into());
        ag.prepare_login_settings(&mut oauth_cfg, &ag_params)
            .unwrap();
        assert_eq!(oauth_cfg.gcp_project.as_deref(), Some("kept"));
        assert!(oauth_cfg.gcp_location.is_none());
    }

    #[test]
    fn keychain_save_mutation_preserves_binding_and_cleanup_rules() -> Result<()> {
        let ag = auth_descriptor(RuntimeKind::Antigravity);
        let ag_cfg = RuntimeSettings {
            auth_method: Some("gemini-api-key".into()),
            ..Default::default()
        };
        assert_eq!(
            ag.keychain_save_mutation(None, &ag_cfg, Some("gem-key"))?,
            KeychainMutation::Set("gem-key".into())
        );
        let oauth_cfg = RuntimeSettings {
            auth_method: Some("oauth-personal".into()),
            ..Default::default()
        };
        assert_eq!(
            ag.keychain_save_mutation(Some("gemini-api-key"), &oauth_cfg, None)?,
            KeychainMutation::Delete
        );
        assert_eq!(
            ag.keychain_save_mutation(Some("oauth-personal"), &oauth_cfg, None)?,
            KeychainMutation::None
        );

        let claude = auth_descriptor(RuntimeKind::Claude);
        let claude_cfg = RuntimeSettings {
            auth_method: Some("api-key".into()),
            anthropic_base_url: Some("https://gateway.example.test".into()),
            config_dir: Some("/tmp/claude".into()),
            ..Default::default()
        };
        let mutation = claude.keychain_save_mutation(None, &claude_cfg, Some("sk-ant-x"))?;
        let KeychainMutation::Set(encoded) = mutation else {
            panic!("expected bound credential");
        };
        let decoded = claude
            .keychain_binding(&claude_cfg)
            .expect("claude binding")
            .decode(&claude_cfg, &encoded)?;
        assert_eq!(decoded, "sk-ant-x");
        assert_eq!(
            claude.keychain_save_mutation(Some("api-key"), &claude_cfg, None)?,
            KeychainMutation::None
        );
        let local_cfg = RuntimeSettings {
            auth_method: Some("local".into()),
            ..Default::default()
        };
        assert_eq!(
            claude.keychain_save_mutation(Some("api-key"), &local_cfg, None)?,
            KeychainMutation::Delete
        );

        let codex = auth_descriptor(RuntimeKind::Codex);
        assert_eq!(
            codex.keychain_save_mutation(
                None,
                &RuntimeSettings {
                    auth_method: Some("apiKey".into()),
                    ..Default::default()
                },
                Some("openai-key"),
            )?,
            KeychainMutation::None
        );
        Ok(())
    }

    #[test]
    fn descriptor_login_key_injection_logout_and_verification_policy() {
        let mut ag_env = BTreeMap::new();
        auth_descriptor(RuntimeKind::Antigravity).apply_login_api_key(
            &mut ag_env,
            "gemini-api-key",
            Some(" gem-key "),
        );
        assert_eq!(
            ag_env.get("GEMINI_API_KEY").map(String::as_str),
            Some("gem-key")
        );

        let mut claude_env = BTreeMap::new();
        auth_descriptor(RuntimeKind::Claude).apply_login_api_key(
            &mut claude_env,
            "api-key",
            Some(" sk-ant-x "),
        );
        assert_eq!(
            claude_env.get(CLAUDE_API_KEY_ENV).map(String::as_str),
            Some("sk-ant-x")
        );

        let mut codex_env = BTreeMap::new();
        auth_descriptor(RuntimeKind::Codex).apply_login_api_key(
            &mut codex_env,
            "apiKey",
            Some("openai-key"),
        );
        assert!(codex_env.is_empty());

        let mut bad_env = BTreeMap::new();
        auth_descriptor(RuntimeKind::Claude).apply_login_api_key(
            &mut bad_env,
            "api-key",
            Some("bad\nkey"),
        );
        assert!(bad_env.is_empty());

        assert_eq!(
            auth_descriptor(RuntimeKind::Antigravity).logout_settings_reset(),
            LogoutSettingsReset::ClearAuthMethod
        );
        assert_eq!(
            auth_descriptor(RuntimeKind::Claude).logout_settings_reset(),
            LogoutSettingsReset::SetAuthMethod("local")
        );
        assert_eq!(
            auth_descriptor(RuntimeKind::Codex).logout_settings_reset(),
            LogoutSettingsReset::None
        );
        let api_key = RuntimeSettings {
            auth_method: Some("api-key".into()),
            ..Default::default()
        };
        assert!(!auth_descriptor(RuntimeKind::Claude).requires_signed_out_after_logout(&api_key));
        let local = RuntimeSettings {
            auth_method: Some("local".into()),
            ..Default::default()
        };
        assert!(auth_descriptor(RuntimeKind::Claude).requires_signed_out_after_logout(&local));
        assert!(!auth_descriptor(RuntimeKind::Antigravity).verifies_before_save());
        assert!(auth_descriptor(RuntimeKind::Claude).verifies_before_save());
        assert_eq!(
            auth_descriptor(RuntimeKind::Codex).login_failure_message(true, "detail".into()),
            "密钥验证失败，请检查密钥及代理设置"
        );
        assert_eq!(
            auth_descriptor(RuntimeKind::Codex).login_failure_message(false, "detail".into()),
            "detail"
        );
    }
}
