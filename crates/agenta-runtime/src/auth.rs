//! Interactive runtime authentication and logout flows.
//!
//! Spawns the target runtime's native ACP or Codex app-server process with
//! Agenta's resolved proxy / credential environment overrides so browser
//! OAuth, API keys, Vertex ADC, and account switching behave consistently.

use crate::acp;
use crate::detect;
use crate::runtime_env::{resolve_runtime_env, BINARY_OVERRIDE};
use agenta_protocol::{RuntimeAuthPhase, RuntimeKind, RuntimeSettings};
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
    let mut env = configured_env.clone();
    if let Some(path) = &settings.binary_path {
        env.insert(BINARY_OVERRIDE.into(), path.clone());
    }
    if runtime == RuntimeKind::Claude {
        apply_claude_config(&mut env, settings);
        if method_id == "api-key" {
            if let Some(key) = api_key {
                apply_claude_api_key(&mut env, key);
            }
        }
    }
    let configured_env = &env;
    match runtime {
        RuntimeKind::Antigravity => {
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
        RuntimeKind::Codex => {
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
        RuntimeKind::Claude => login_claude(method_id, api_key, progress_tx, &mut cancel_rx).await,
        RuntimeKind::Dsh => Err(anyhow!("{} 暂不支持在应用内登录", runtime.display_name())),
        RuntimeKind::Fake => Ok(()),
    }
}

pub async fn logout_runtime(
    home: &Path,
    runtime: RuntimeKind,
    configured_env: &BTreeMap<String, String>,
    settings: &RuntimeSettings,
) -> Result<()> {
    let mut env = configured_env.clone();
    if let Some(path) = &settings.binary_path {
        env.insert(BINARY_OVERRIDE.into(), path.clone());
    }
    if runtime == RuntimeKind::Claude {
        apply_claude_config(&mut env, settings);
    }
    let configured_env = &env;
    let result = match runtime {
        RuntimeKind::Antigravity => logout_antigravity(home, configured_env, settings).await,
        RuntimeKind::Codex => logout_codex(configured_env, settings).await,
        RuntimeKind::Claude => logout_claude(home, configured_env, settings).await,
        RuntimeKind::Dsh => Err(anyhow!(
            "{} 暂不支持在应用内退出登录",
            runtime.display_name()
        )),
        RuntimeKind::Fake => Ok(()),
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
}
