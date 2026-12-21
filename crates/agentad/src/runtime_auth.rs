use crate::{
    rpc::{codex_accounts, internal, invalid_params},
    state::AppState,
};
use agenta_protocol::*;
use agenta_runtime::{
    auth::{
        apply_claude_api_key, apply_claude_config, login_runtime, logout_runtime,
        RuntimeAuthProgress,
    },
    runtime_env::{
        is_valid_auth_method, normalize_runtime_config_patch, redact_diagnostic, BINARY_OVERRIDE,
    },
};
use chrono::Utc;
use std::{collections::BTreeMap, path::Path};
use tokio::sync::{mpsc, watch, Mutex};

type Env = BTreeMap<String, String>;

const GEMINI_KEYCHAIN_SERVICE: &str = "ai.agenticagenda.agenta.gemini";
const CLAUDE_KEYCHAIN_SERVICE: &str = "ai.agenticagenda.agenta.claude";

#[derive(Default)]
pub struct RuntimeAuthManager {
    // Credentials are shared by native processes. Serialize changes for each provider.
    entries: Mutex<BTreeMap<RuntimeKind, (RuntimeAuthState, Option<watch::Sender<bool>>)>>,
}

#[cfg(test)]
mod keychain_store {
    use std::collections::BTreeMap;
    use std::sync::{Mutex, OnceLock};

    pub(super) fn access(
        service: &str,
        account: &str,
        change: Option<Option<String>>,
    ) -> anyhow::Result<Option<String>> {
        static STORE: OnceLock<Mutex<BTreeMap<(String, String), String>>> = OnceLock::new();
        let store = STORE.get_or_init(|| Mutex::new(BTreeMap::new()));
        let mut store = store
            .lock()
            .map_err(|_| anyhow::anyhow!("keychain test store poisoned"))?;
        let key = (service.to_string(), account.to_string());
        match change {
            None => Ok(store.get(&key).cloned()),
            Some(Some(value)) => {
                store.insert(key, value);
                Ok(None)
            }
            Some(None) => {
                store.remove(&key);
                Ok(None)
            }
        }
    }
}

async fn keychain_key(
    service: &'static str,
    home: &Path,
    change: Option<Option<String>>,
    label: &str,
) -> anyhow::Result<Option<String>> {
    #[cfg(test)]
    {
        let _ = label;
        let account = home.to_string_lossy().into_owned();
        return keychain_store::access(service, &account, change);
    }
    #[cfg(not(test))]
    {
        #[cfg(target_os = "macos")]
        {
            let _ = label;
            let account = home.to_string_lossy().into_owned();
            use security_framework::passwords::{
                delete_generic_password, get_generic_password, set_generic_password,
            };
            tokio::task::spawn_blocking(move || {
                match change {
                    None => match get_generic_password(service, &account) {
                        Ok(bytes) => return Ok(Some(String::from_utf8(bytes)?)),
                        Err(e) if e.code() == -25300 => (),
                        Err(e) => return Err(e.into()),
                    },
                    Some(Some(key)) => set_generic_password(service, &account, key.as_bytes())?,
                    Some(None) => match delete_generic_password(service, &account) {
                        Err(e) if e.code() != -25300 => return Err(e.into()),
                        _ => (),
                    },
                }
                Ok(None)
            })
            .await?
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (service, home);
            anyhow::ensure!(
                !matches!(change, Some(Some(_))),
                "{label} 密钥保存需要 macOS 钥匙串"
            );
            Ok(None)
        }
    }
}

async fn gemini_key(home: &Path, change: Option<Option<String>>) -> anyhow::Result<Option<String>> {
    keychain_key(GEMINI_KEYCHAIN_SERVICE, home, change, "Gemini").await
}

async fn claude_key(home: &Path, change: Option<Option<String>>) -> anyhow::Result<Option<String>> {
    keychain_key(CLAUDE_KEYCHAIN_SERVICE, home, change, "Claude").await
}

// SQLite snapshots and Keychain writes cannot commit atomically. Keep the
// destination with the secret so even an in-flight old snapshot fails closed.
#[derive(serde::Serialize, serde::Deserialize)]
struct ClaudeCredential {
    gateway: Option<String>,
    config_dir: Option<String>,
    key: String,
}

fn bound_credential(cfg: &RuntimeSettings, key: String) -> anyhow::Result<String> {
    Ok(serde_json::to_string(&ClaudeCredential {
        gateway: cfg.anthropic_base_url.clone(),
        config_dir: cfg.config_dir.clone(),
        key,
    })?)
}

async fn verified_claude_key(home: &Path, cfg: &RuntimeSettings) -> anyhow::Result<Option<String>> {
    let Some(raw) = claude_key(home, None).await? else {
        return Ok(None);
    };
    let saved: ClaudeCredential = serde_json::from_str(&raw)?;
    anyhow::ensure!(
        saved.gateway == cfg.anthropic_base_url && saved.config_dir == cfg.config_dir,
        "Claude 密钥与当前网关或配置目录不匹配，请重新验证"
    );
    Ok(Some(saved.key))
}

fn apply_config(runtime: RuntimeKind, env: &mut Env, cfg: &RuntimeSettings) {
    if let Some(path) = &cfg.binary_path {
        env.insert(BINARY_OVERRIDE.into(), path.clone());
    }
    match runtime {
        RuntimeKind::Antigravity => {
            if cfg.auth_method.as_deref() == Some("agent-platform") {
                for (name, value) in [
                    ("GOOGLE_CLOUD_PROJECT", &cfg.gcp_project),
                    ("GOOGLE_CLOUD_LOCATION", &cfg.gcp_location),
                ] {
                    if let Some(v) = value {
                        env.insert(name.into(), v.clone());
                    }
                }
            }
        }
        RuntimeKind::Claude => apply_claude_config(env, cfg),
        _ => (),
    }
}

// Only called when preparing processes. Never copy the resolved environment back to settings.
pub async fn environments(
    home: &Path,
    settings: &AppSettings,
    only: Option<RuntimeKind>,
) -> BTreeMap<String, Env> {
    let mut envs = settings.runtime_env.clone();
    // Apply the same selection even when this runtime has no settings entry.
    for kind in RuntimeKind::ALL {
        if only.is_some_and(|k| k != kind) {
            continue;
        }
        if let Some(binary) = agenta_runtime::runtime_install::managed_override(home, kind) {
            envs.entry(kind.as_str().to_owned())
                .or_default()
                .insert(BINARY_OVERRIDE.into(), binary);
        }
    }
    for (runtime, cfg) in &settings.runtime_config {
        if only.is_some_and(|kind| kind.as_str() != runtime) {
            continue;
        }
        let env = envs.entry(runtime.clone()).or_default();
        if let Ok(kind) = runtime.parse::<RuntimeKind>() {
            apply_config(kind, env, cfg);
        }
        // Full detection skips disabled runtimes, so do not touch the Keychain
        // for them. A targeted lookup still resolves credentials for existing
        // sessions bound to a disabled runtime.
        let read_keychain = !(only.is_none() && cfg.enabled == Some(false));
        if read_keychain
            && runtime == "antigravity"
            && cfg.auth_method.as_deref() == Some("gemini-api-key")
        {
            match gemini_key(home, None).await {
                Ok(Some(key)) => {
                    env.insert("GEMINI_API_KEY".into(), key);
                }
                Ok(None) => (),
                Err(_) => tracing::warn!("could not read Gemini credentials from Keychain"),
            }
        }
        if read_keychain && runtime == "claude" && cfg.auth_method.as_deref() == Some("api-key") {
            match verified_claude_key(home, cfg).await {
                Ok(Some(key)) => apply_claude_api_key(env, &key),
                Ok(None) => (),
                Err(_) => tracing::warn!("could not read Claude credentials from Keychain"),
            }
        }
    }
    envs
}

async fn target(
    state: &AppState,
    runtime: RuntimeKind,
    id: Option<&str>,
) -> Result<(Env, RuntimeSettings), RpcError> {
    let settings = state
        .store
        .settings(&state.home.to_string_lossy())
        .await
        .map_err(internal)?;
    let cfg = settings
        .runtime_config
        .get(runtime.as_str())
        .cloned()
        .unwrap_or_default();
    let mut env = settings
        .runtime_env
        .get(runtime.as_str())
        .cloned()
        .unwrap_or_default();
    if let Some(binary) = agenta_runtime::runtime_install::managed_override(&state.home, runtime) {
        env.insert(BINARY_OVERRIDE.into(), binary);
    }
    match (runtime, id) {
        (RuntimeKind::Codex, Some(id)) => {
            let home = codex_accounts::profile_home(state, id).await?;
            env.insert("CODEX_HOME".into(), home.to_string_lossy().into_owned());
        }
        (RuntimeKind::Codex | RuntimeKind::Antigravity | RuntimeKind::Claude, None) => (),
        _ => return Err(invalid_params("该运行时或账号不支持登录操作")),
    }
    Ok((env, cfg))
}

async fn verify(state: &AppState, auth: &RuntimeAuthState) -> Result<RuntimeInfo, RpcError> {
    state
        .detect_one(auth.runtime, auth.account_id.as_deref())
        .await
}

fn verification_failure(runtime: RuntimeKind, has_key: bool, info: &RuntimeInfo) -> String {
    if runtime == RuntimeKind::Claude && !info.available {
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
    if runtime == RuntimeKind::Claude {
        return "未能验证本机 Claude 登录态，请先登录 Claude Code 或改用 API 密钥".into();
    }
    "未能验证登录，请重新检测运行时".into()
}

async fn save_method(
    state: &AppState,
    runtime: RuntimeKind,
    cfg: &RuntimeSettings,
    key: Option<String>,
) -> anyhow::Result<()> {
    let _lock = state.session_updates.lock().await;
    let mut settings = state.store.settings(&state.home.to_string_lossy()).await?;
    match runtime {
        RuntimeKind::Antigravity => {
            let current = settings
                .runtime_config
                .entry("antigravity".into())
                .or_default();
            if key.is_some() || current.auth_method.as_deref() == Some("gemini-api-key") {
                gemini_key(&state.home, Some(key)).await?;
            }
            current.auth_method.clone_from(&cfg.auth_method);
            current.gcp_project.clone_from(&cfg.gcp_project);
            current.gcp_location.clone_from(&cfg.gcp_location);
        }
        RuntimeKind::Claude => {
            match (cfg.auth_method.as_deref(), key) {
                (Some("api-key"), Some(key)) => {
                    claude_key(&state.home, Some(Some(bound_credential(cfg, key)?))).await?;
                }
                (Some("api-key"), None) => (),
                _ => {
                    claude_key(&state.home, Some(None)).await?;
                }
            }
            let current = settings.runtime_config.entry("claude".into()).or_default();
            current.auth_method.clone_from(&cfg.auth_method);
            current
                .anthropic_base_url
                .clone_from(&cfg.anthropic_base_url);
            current.config_dir.clone_from(&cfg.config_dir);
        }
        _ => return Ok(()),
    }
    state.store.save_settings(&settings).await?;
    state.broadcast(ServerEvent::SettingsUpdated { settings });
    Ok(())
}

async fn restore_method(
    state: &AppState,
    runtime: RuntimeKind,
    previous: &RuntimeSettings,
    previous_key: Option<Option<String>>,
) -> anyhow::Result<()> {
    let _lock = state.session_updates.lock().await;
    let mut settings = state.store.settings(&state.home.to_string_lossy()).await?;
    let mut keychain_error = None;
    match runtime {
        RuntimeKind::Antigravity => {
            let current = settings
                .runtime_config
                .entry("antigravity".into())
                .or_default();
            current.auth_method.clone_from(&previous.auth_method);
            current.gcp_project.clone_from(&previous.gcp_project);
            current.gcp_location.clone_from(&previous.gcp_location);
            if let Some(key) = previous_key {
                if let Err(error) = gemini_key(&state.home, Some(key)).await {
                    keychain_error = Some(error);
                }
            }
        }
        RuntimeKind::Claude => {
            let current = settings.runtime_config.entry("claude".into()).or_default();
            current.auth_method.clone_from(&previous.auth_method);
            current
                .anthropic_base_url
                .clone_from(&previous.anthropic_base_url);
            current.config_dir.clone_from(&previous.config_dir);
            if let Some(key) = previous_key {
                if let Err(error) = claude_key(&state.home, Some(key)).await {
                    keychain_error = Some(error);
                }
            }
        }
        _ => return Ok(()),
    }
    state.store.save_settings(&settings).await?;
    state.broadcast(ServerEvent::SettingsUpdated { settings });
    match keychain_error {
        Some(error) => Err(error),
        None => Ok(()),
    }
}

async fn publish_runtime_info(state: &AppState, info: RuntimeInfo) {
    state.catalogs.forget(&state.home, info.kind).await;
    let mut runtimes = state.runtimes.write().await;
    if let Some(existing) = runtimes.iter_mut().find(|entry| entry.kind == info.kind) {
        *existing = info;
    } else {
        runtimes.push(info);
    }
    state.broadcast(ServerEvent::Runtimes {
        runtimes: runtimes.clone(),
    });
}

impl RuntimeAuthManager {
    pub async fn status(&self, kind: Option<RuntimeKind>) -> Vec<RuntimeAuthState> {
        self.entries
            .lock()
            .await
            .values()
            .filter(|(a, _)| kind.is_none_or(|k| k == a.runtime))
            .map(|(a, _)| a.clone())
            .collect()
    }

    async fn publish(&self, state: &AppState, auth: &mut RuntimeAuthState, done: bool) {
        auth.updated_at = Utc::now();
        let mut entries = self.entries.lock().await;
        if let Some((prev, cancel)) = entries.get_mut(&auth.runtime) {
            *prev = auth.clone();
            if done {
                *cancel = None;
            }
            state.broadcast(ServerEvent::RuntimeAuthUpdated { auth: auth.clone() });
        }
    }

    pub async fn start(
        &self,
        state: &AppState,
        params: RuntimeAuthLoginParams,
    ) -> Result<RuntimeAuthState, RpcError> {
        let runtime = params.runtime;
        let requested_base_url = params.anthropic_base_url.clone();
        let requested_config_dir = params.config_dir.clone();
        let method = params.method_id.unwrap_or_else(|| match runtime {
            RuntimeKind::Codex => "chatgpt".into(),
            RuntimeKind::Claude => "local".into(),
            _ => "oauth-personal".into(),
        });
        if !is_valid_auth_method(runtime.as_str(), &method) {
            return Err(invalid_params("不支持的登录方式"));
        }
        let key = params
            .api_key
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty());
        let has_key = key.is_some();
        if key
            .as_ref()
            .is_some_and(|v| v.chars().any(char::is_control))
            || matches!(method.as_str(), "apiKey" | "gemini-api-key" | "api-key") != has_key
        {
            return Err(invalid_params("请检查登录方式与 API 密钥"));
        }
        let (mut env, previous_cfg) = target(state, runtime, params.account_id.as_deref()).await?;
        let mut cfg = previous_cfg.clone();
        cfg.auth_method = Some(method.clone());
        if runtime == RuntimeKind::Claude {
            let mut patch = RuntimeSettings::default();
            patch.anthropic_base_url = requested_base_url.clone();
            patch.config_dir = requested_config_dir.clone();
            let normalized = normalize_runtime_config_patch(BTreeMap::from([(
                runtime.as_str().to_string(),
                patch,
            )]))
            .map_err(invalid_params)?;
            if let Some(normalized) = normalized.get(runtime.as_str()) {
                if requested_base_url.is_some() {
                    cfg.anthropic_base_url = normalized.anthropic_base_url.clone();
                }
                if requested_config_dir.is_some() {
                    cfg.config_dir = normalized.config_dir.clone();
                }
            }
        }
        if method == "agent-platform" {
            let field = |value: Option<String>| {
                value
                    .map(|v| v.trim().to_owned())
                    .filter(|v| !v.is_empty() && !v.chars().any(char::is_control))
                    .ok_or_else(|| invalid_params("请填写 Google Cloud 项目和区域"))
            };
            cfg.gcp_project = Some(field(params.gcp_project)?);
            cfg.gcp_location = Some(field(params.gcp_location)?);
        }
        apply_config(runtime, &mut env, &cfg);
        if method == "gemini-api-key" {
            env.insert("GEMINI_API_KEY".into(), key.clone().unwrap());
        }
        if runtime == RuntimeKind::Claude && method == "api-key" {
            if let Some(key) = key.as_deref() {
                apply_claude_api_key(&mut env, key);
            }
        }
        let mut auth = RuntimeAuthState {
            runtime,
            account_id: params.account_id,
            method_id: Some(method.clone()),
            phase: RuntimeAuthPhase::Starting,
            auth_url: None,
            detail: None,
            error: None,
            updated_at: Utc::now(),
        };
        let (cancel, rx) = watch::channel(false);
        let mut entries = self.entries.lock().await;
        if entries.get(&runtime).is_some_and(|(_, tx)| tx.is_some()) {
            return Err(invalid_params("此运行时已有登录操作进行中"));
        }
        entries.insert(runtime, (auth.clone(), Some(cancel)));
        state.broadcast(ServerEvent::RuntimeAuthUpdated { auth: auth.clone() });
        let initial = auth.clone();
        let state = state.clone();
        tokio::spawn(async move {
            let manager = &state.runtime_auth;
            let (tx, mut updates) = mpsc::unbounded_channel::<RuntimeAuthProgress>();
            let result = {
                let login = login_runtime(
                    &state.home,
                    runtime,
                    &env,
                    &cfg,
                    &method,
                    params.switch_account.unwrap_or(false),
                    key.as_deref(),
                    tx,
                    rx.clone(),
                );
                tokio::pin!(login);
                loop {
                    tokio::select! {
                        outcome = &mut login => break outcome,
                        Some(update) = updates.recv() => {
                            auth.phase = update.phase;
                            auth.detail = update.detail.or(auth.detail);
                            auth.auth_url = update.auth_url.or(auth.auth_url);
                            manager.publish(&state, &mut auth, false).await;
                        }
                    }
                }
            };
            auth.auth_url = None;
            auth.detail = None;
            if *rx.borrow() {
                auth.phase = RuntimeAuthPhase::Cancelled;
                let _ = verify(&state, &auth).await;
            } else if let Err(e) = result {
                auth.phase = RuntimeAuthPhase::Failed;
                auth.error = Some(if has_key {
                    "密钥验证失败，请检查密钥及代理设置".into()
                } else {
                    e.to_string()
                });
                if params.switch_account == Some(true) {
                    let _ = verify(&state, &auth).await;
                }
            } else {
                auth.phase = RuntimeAuthPhase::Verifying;
                manager.publish(&state, &mut auth, false).await;
                let failure = if runtime == RuntimeKind::Claude {
                    // Validate the new key + gateway/config dir before persisting
                    // anything, so a failed attempt never leaves the old key paired
                    // with a new gateway.
                    let info =
                        agenta_runtime::detect::detect_one(&state.home, runtime, &env, &cfg, None)
                            .await;
                    if info.logged_in {
                        let previous_key = claude_key(&state.home, None).await.ok();
                        match save_method(&state, runtime, &cfg, key).await {
                            Ok(()) => {
                                publish_runtime_info(&state, info).await;
                                None
                            }
                            Err(error) => {
                                if let Err(restore_error) =
                                    restore_method(&state, runtime, &previous_cfg, previous_key)
                                        .await
                                {
                                    tracing::warn!(
                                        %restore_error,
                                        "could not restore previous runtime auth method"
                                    );
                                }
                                Some(error.to_string())
                            }
                        }
                    } else {
                        Some(verification_failure(runtime, has_key, &info))
                    }
                } else {
                    let previous_key = match runtime {
                        RuntimeKind::Antigravity
                            if cfg.auth_method.as_deref() == Some("gemini-api-key")
                                || previous_cfg.auth_method.as_deref()
                                    == Some("gemini-api-key") =>
                        {
                            gemini_key(&state.home, None).await.ok()
                        }
                        _ => None,
                    };
                    let saved = if runtime == RuntimeKind::Antigravity {
                        save_method(&state, runtime, &cfg, key).await
                    } else {
                        Ok(())
                    };
                    let failure = match saved {
                        Err(e) => Some(e.to_string()),
                        Ok(()) => match verify(&state, &auth).await {
                            Ok(info) if info.logged_in => None,
                            Ok(info) => Some(verification_failure(runtime, has_key, &info)),
                            Err(e) => Some(if has_key {
                                "密钥验证失败，请检查密钥及代理设置".into()
                            } else {
                                e.message
                            }),
                        },
                    };
                    if let Some(message) = failure {
                        if runtime == RuntimeKind::Antigravity {
                            if let Err(error) =
                                restore_method(&state, runtime, &previous_cfg, previous_key).await
                            {
                                tracing::warn!(
                                    %error,
                                    "could not restore previous runtime auth method"
                                );
                            }
                        }
                        Some(message)
                    } else {
                        None
                    }
                };
                if let Some(message) = failure {
                    auth.error = Some(message);
                }
                auth.phase = if auth.error.is_some() {
                    RuntimeAuthPhase::Failed
                } else {
                    RuntimeAuthPhase::Succeeded
                };
            }
            manager.publish(&state, &mut auth, true).await;
        });
        Ok(initial)
    }

    pub async fn cancel(&self, params: RuntimeAuthCancelParams) -> Result<(), RpcError> {
        let entries = self.entries.lock().await;
        if let Some((auth, Some(tx))) = entries.get(&params.runtime) {
            if auth.account_id != params.account_id || auth.phase == RuntimeAuthPhase::Verifying {
                return Err(invalid_params("当前账号没有可取消的登录操作"));
            }
            let _ = tx.send(true);
        }
        Ok(())
    }

    pub async fn logout(
        &self,
        state: &AppState,
        params: RuntimeAuthLogoutParams,
    ) -> Result<(), RpcError> {
        let runtime = params.runtime;
        let (mut env, mut cfg) = target(state, runtime, params.account_id.as_deref()).await?;
        let strict_logout =
            !(runtime == RuntimeKind::Claude && cfg.auth_method.as_deref() == Some("api-key"));
        apply_config(runtime, &mut env, &cfg);
        let mut auth = RuntimeAuthState {
            runtime,
            account_id: params.account_id,
            method_id: None,
            phase: RuntimeAuthPhase::Verifying,
            auth_url: None,
            detail: Some("正在退出登录…".into()),
            error: None,
            updated_at: Utc::now(),
        };
        let (tx, _rx) = watch::channel(false);
        {
            let mut entries = self.entries.lock().await;
            if entries.get(&runtime).is_some_and(|(_, tx)| tx.is_some()) {
                return Err(invalid_params("请先完成或取消登录"));
            }
            entries.insert(runtime, (auth.clone(), Some(tx)));
        }
        let result = async {
            logout_runtime(&state.home, runtime, &env, &cfg)
                .await
                .map_err(internal)?;
            if matches!(runtime, RuntimeKind::Antigravity | RuntimeKind::Claude) {
                // Do not fall back to legacy runtimeEnv tokens after explicit logout.
                cfg.auth_method = (runtime == RuntimeKind::Claude).then(|| "local".to_owned());
                save_method(state, runtime, &cfg, None)
                    .await
                    .map_err(internal)?;
            }
            state.catalogs.forget(&state.home, runtime).await;
            let info = verify(state, &auth).await?;
            if info.logged_in && strict_logout {
                return Err(invalid_params("仍检测到登录凭据，请检查运行时环境变量"));
            }
            Ok(())
        }
        .await
        .map_err(|error| {
            let message = redact_diagnostic(&error.message, &env, &cfg);
            RpcError { message, ..error }
        });
        auth.phase = RuntimeAuthPhase::Idle;
        auth.detail = None;
        self.publish(state, &mut auth, true).await;
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use agenta_runtime::auth::CLAUDE_API_KEY_ENV;
    use std::os::unix::fs::PermissionsExt;

    async fn wait_for_terminal(state: &AppState, runtime: RuntimeKind) -> RuntimeAuthState {
        tokio::time::timeout(std::time::Duration::from_secs(30), async {
            loop {
                let auth = state.runtime_auth.status(Some(runtime)).await;
                if let Some(auth) = auth.first() {
                    if matches!(
                        auth.phase,
                        RuntimeAuthPhase::Succeeded
                            | RuntimeAuthPhase::Failed
                            | RuntimeAuthPhase::Cancelled
                    ) {
                        return auth.clone();
                    }
                }
                tokio::time::sleep(std::time::Duration::from_millis(25)).await;
            }
        })
        .await
        .expect("runtime auth did not finish in time")
    }

    async fn cleanup(state: AppState) {
        let _ = state.runtime_manager.stop_all().await;
        state.store.pool().close().await;
        let _ = tokio::fs::remove_dir_all(&state.home).await;
    }

    fn write_mock_adapter(root: &Path, script: &str) -> std::path::PathBuf {
        let bin = root.join("claude-agent-acp");
        std::fs::write(&bin, script).unwrap();
        let mut perms = std::fs::metadata(&bin).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&bin, perms).unwrap();
        bin
    }

    fn adapter_script(log: &Path, condition: &str) -> String {
        r#"#!/bin/sh
LOG="__LOG__"
echo "API_KEY:${ANTHROPIC_API_KEY:-}" >> "$LOG"
echo "AUTH_TOKEN:${ANTHROPIC_AUTH_TOKEN:-}" >> "$LOG"
echo "OAUTH_TOKEN:${CLAUDE_CODE_OAUTH_TOKEN:-}" >> "$LOG"
echo "BASE_URL:${ANTHROPIC_BASE_URL:-}" >> "$LOG"
echo "CONFIG_DIR:${CLAUDE_CONFIG_DIR:-}" >> "$LOG"
while IFS= read -r req; do
    id=${req#*'"id":'}
    id=${id%%,*}
    case "$req" in
        *'"method":"initialize"'*)
            printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentCapabilities":{"auth":{"logout":{},"status":{}}},"agentInfo":{"name":"claude-agent-acp","version":"0.118.1"}}}\n' "$id"
            ;;
        *'"method":"auth/status"'*)
            if __CONDITION__; then state=authenticated; else state=unauthenticated; fi
            printf '{"jsonrpc":"2.0","id":%s,"result":{"state":"%s","accounts":[]}}\n' "$id" "$state"
            ;;
        *'"method":"session/new"'*)
            if __CONDITION__; then
                printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"fixture-session"}}\n' "$id"
            else
                printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32000,"message":"Authentication required"}}\n' "$id"
            fi
            ;;
        *'"method":"session/close"'*)
            printf '{"jsonrpc":"2.0","id":%s,"result":{}}\n' "$id"
            ;;
    esac
done
"#
        .replace("__LOG__", &log.to_string_lossy())
        .replace("__CONDITION__", condition)
    }

    fn claude_runtime_info() -> RuntimeInfo {
        RuntimeInfo {
            enabled: true,
            install_source: None,
            update_capability: None,
            permission_mode_option: None,
            probe_duration_ms: None,
            diagnostic_error: None,
            account_label: None,
            checked_at: None,
            model_source: None,
            kind: RuntimeKind::Claude,
            name: RuntimeKind::Claude.display_name().into(),
            available: false,
            logged_in: false,
            auth_status: Some(RuntimeAuthStatus::Unverified),
            adapter_ready: false,
            path: None,
            version: None,
            detail: String::new(),
            models: Vec::new(),
            capabilities: RuntimeKind::Claude.capabilities(),
        }
    }

    #[test]
    fn verification_failure_explains_claude_failures() {
        let mut info = claude_runtime_info();
        info.detail = "missing adapter".into();
        assert_eq!(
            verification_failure(RuntimeKind::Claude, true, &info),
            "missing adapter"
        );
        info.available = true;
        assert_eq!(
            verification_failure(RuntimeKind::Claude, true, &info),
            "密钥验证失败，请检查密钥及代理设置"
        );
        assert_eq!(
            verification_failure(RuntimeKind::Claude, false, &info),
            "未能验证本机 Claude 登录态，请先登录 Claude Code 或改用 API 密钥"
        );
        assert_eq!(
            verification_failure(RuntimeKind::Codex, false, &info),
            "未能验证登录，请重新检测运行时"
        );
    }

    #[test]
    fn claude_local_selection_removes_env_api_key_and_injects_gateway() {
        let mut env = BTreeMap::new();
        for (key, value) in [
            (CLAUDE_API_KEY_ENV, "from-env"),
            ("ANTHROPIC_AUTH_TOKEN", "stale-auth-token"),
            ("CLAUDE_CODE_OAUTH_TOKEN", "stale-oauth-token"),
            ("ANTHROPIC_BASE_URL", "https://stale.example.test"),
        ] {
            env.insert(key.into(), value.into());
        }
        let cfg = RuntimeSettings {
            auth_method: Some("local".into()),
            anthropic_base_url: Some("https://gateway.example.test".into()),
            config_dir: Some("/tmp/claude-profile".into()),
            ..Default::default()
        };
        apply_config(RuntimeKind::Claude, &mut env, &cfg);
        assert!(!env.contains_key(CLAUDE_API_KEY_ENV));
        assert!(!env.contains_key("ANTHROPIC_AUTH_TOKEN"));
        assert!(!env.contains_key("CLAUDE_CODE_OAUTH_TOKEN"));
        assert_eq!(
            env.get("ANTHROPIC_BASE_URL").map(String::as_str),
            Some("https://gateway.example.test")
        );
        assert_eq!(
            env.get("CLAUDE_CONFIG_DIR").map(String::as_str),
            Some("/tmp/claude-profile")
        );
    }

    #[tokio::test]
    async fn environments_for_claude_local_ignore_env_api_key_but_legacy_keeps_it() {
        let home =
            std::env::temp_dir().join(format!("agenta-runtime-env-{}", uuid::Uuid::new_v4()));
        let stale_env = || {
            BTreeMap::from([
                ("ANTHROPIC_API_KEY".to_string(), "env-key".to_string()),
                (
                    "ANTHROPIC_AUTH_TOKEN".to_string(),
                    "stale-auth-token".to_string(),
                ),
                (
                    "CLAUDE_CODE_OAUTH_TOKEN".to_string(),
                    "stale-oauth-token".to_string(),
                ),
                (
                    "ANTHROPIC_BASE_URL".to_string(),
                    "https://stale.example.test".to_string(),
                ),
            ])
        };
        let mut settings = AppSettings::default();
        settings.runtime_env.insert("claude".into(), stale_env());
        let mut cfg = RuntimeSettings::default();
        cfg.auth_method = Some("local".into());
        cfg.anthropic_base_url = Some("https://gateway.example.test".into());
        cfg.config_dir = Some("/tmp/claude-profile".into());
        settings.runtime_config.insert("claude".into(), cfg);

        let envs = environments(&home, &settings, Some(RuntimeKind::Claude)).await;
        let env = envs.get("claude").expect("claude environment");
        assert!(!env.contains_key(CLAUDE_API_KEY_ENV));
        assert!(!env.contains_key("ANTHROPIC_AUTH_TOKEN"));
        assert!(!env.contains_key("CLAUDE_CODE_OAUTH_TOKEN"));
        assert_eq!(
            env.get("ANTHROPIC_BASE_URL").map(String::as_str),
            Some("https://gateway.example.test")
        );
        assert_eq!(
            env.get("CLAUDE_CONFIG_DIR").map(String::as_str),
            Some("/tmp/claude-profile")
        );

        let mut api_settings = AppSettings::default();
        api_settings
            .runtime_env
            .insert("claude".into(), stale_env());
        let mut api_cfg = RuntimeSettings::default();
        api_cfg.auth_method = Some("api-key".into());
        api_cfg.anthropic_base_url = Some("https://gateway.example.test".into());
        claude_key(
            &home,
            Some(Some(
                bound_credential(&api_cfg, "sk-ant-keychain-key".into()).unwrap(),
            )),
        )
        .await
        .unwrap();
        api_settings.runtime_config.insert("claude".into(), api_cfg);
        let envs = environments(&home, &api_settings, Some(RuntimeKind::Claude)).await;
        let env = envs.get("claude").expect("claude api-key environment");
        assert_eq!(
            env.get(CLAUDE_API_KEY_ENV).map(String::as_str),
            Some("sk-ant-keychain-key")
        );
        assert!(!env.contains_key("ANTHROPIC_AUTH_TOKEN"));
        assert!(!env.contains_key("CLAUDE_CODE_OAUTH_TOKEN"));
        assert_eq!(
            env.get("ANTHROPIC_BASE_URL").map(String::as_str),
            Some("https://gateway.example.test")
        );
        claude_key(&home, Some(None)).await.unwrap();

        let mut legacy = AppSettings::default();
        legacy.runtime_env.insert("claude".into(), stale_env());
        let envs = environments(&home, &legacy, Some(RuntimeKind::Claude)).await;
        assert_eq!(
            envs["claude"].get(CLAUDE_API_KEY_ENV).map(String::as_str),
            Some("env-key")
        );
        assert_eq!(
            envs["claude"]
                .get("ANTHROPIC_AUTH_TOKEN")
                .map(String::as_str),
            Some("stale-auth-token")
        );
        assert_eq!(
            envs["claude"]
                .get("CLAUDE_CODE_OAUTH_TOKEN")
                .map(String::as_str),
            Some("stale-oauth-token")
        );
        assert_eq!(
            envs["claude"].get("ANTHROPIC_BASE_URL").map(String::as_str),
            Some("https://stale.example.test")
        );
    }

    #[tokio::test]
    async fn environments_skip_keychain_reads_for_disabled_runtimes_in_full_scan() {
        let home =
            std::env::temp_dir().join(format!("agenta-disabled-env-{}", uuid::Uuid::new_v4()));

        gemini_key(&home, Some(Some("gemini-disabled-secret".into())))
            .await
            .unwrap();
        let mut settings = AppSettings::default();
        let mut claude = RuntimeSettings::default();
        claude.enabled = Some(false);
        claude.auth_method = Some("api-key".into());
        claude_key(
            &home,
            Some(Some(
                bound_credential(&claude, "sk-ant-disabled-secret".into()).unwrap(),
            )),
        )
        .await
        .unwrap();
        settings.runtime_config.insert("claude".into(), claude);
        let mut antigravity = RuntimeSettings::default();
        antigravity.enabled = Some(false);
        antigravity.auth_method = Some("gemini-api-key".into());
        settings
            .runtime_config
            .insert("antigravity".into(), antigravity);

        let full = environments(&home, &settings, None).await;
        assert!(!full
            .get("claude")
            .is_some_and(|env| env.contains_key(CLAUDE_API_KEY_ENV)));
        assert!(!full
            .get("antigravity")
            .is_some_and(|env| env.contains_key("GEMINI_API_KEY")));

        let claude_only = environments(&home, &settings, Some(RuntimeKind::Claude)).await;
        assert_eq!(
            claude_only["claude"]
                .get(CLAUDE_API_KEY_ENV)
                .map(String::as_str),
            Some("sk-ant-disabled-secret")
        );
        let antigravity_only = environments(&home, &settings, Some(RuntimeKind::Antigravity)).await;
        assert_eq!(
            antigravity_only["antigravity"]
                .get("GEMINI_API_KEY")
                .map(String::as_str),
            Some("gemini-disabled-secret")
        );
        claude_key(&home, Some(None)).await.unwrap();
        gemini_key(&home, Some(None)).await.unwrap();
    }

    #[tokio::test]
    async fn concurrent_or_interrupted_gateway_switch_never_crosses_credentials() {
        let home = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let snapshot = |url: &str, dir: &str| {
            let mut s = AppSettings::default();
            s.runtime_config.insert(
                "claude".into(),
                RuntimeSettings {
                    auth_method: Some("api-key".into()),
                    anthropic_base_url: Some(url.into()),
                    config_dir: Some(dir.into()),
                    ..Default::default()
                },
            );
            s
        };
        let old = snapshot("https://a.invalid", "/tmp/a");
        let new = snapshot("https://b.invalid", "/tmp/a");
        let other = snapshot("https://b.invalid", "/tmp/b");
        // Keychain write succeeded, but the process stopped before saving SQLite.
        let encoded =
            bound_credential(&new.runtime_config["claude"], "fixture-key".into()).unwrap();
        claude_key(&home, Some(Some(encoded))).await.unwrap();
        let (stale, current, wrong_dir) = tokio::join!(
            environments(&home, &old, None),
            environments(&home, &new, None),
            environments(&home, &other, Some(RuntimeKind::Claude))
        );
        assert!(!stale["claude"].contains_key(CLAUDE_API_KEY_ENV));
        assert!(!wrong_dir["claude"].contains_key(CLAUDE_API_KEY_ENV));
        assert_eq!(current["claude"][CLAUDE_API_KEY_ENV], "fixture-key");
        claude_key(&home, Some(None)).await.unwrap();
    }

    #[tokio::test]
    async fn claude_keychain_roundtrip_is_scoped_to_agenta_home() {
        let home = std::env::temp_dir().join(format!("agenta-claude-key-{}", uuid::Uuid::new_v4()));
        let other =
            std::env::temp_dir().join(format!("agenta-claude-key-{}", uuid::Uuid::new_v4()));
        assert_eq!(claude_key(&home, None).await.unwrap(), None);
        claude_key(&home, Some(Some("sk-ant-keychain-secret".into())))
            .await
            .unwrap();
        assert_eq!(
            claude_key(&home, None).await.unwrap().as_deref(),
            Some("sk-ant-keychain-secret")
        );
        assert_eq!(claude_key(&other, None).await.unwrap(), None);
        claude_key(&home, Some(None)).await.unwrap();
        assert_eq!(claude_key(&home, None).await.unwrap(), None);
    }

    #[tokio::test]
    async fn claude_api_key_local_selection_logout_and_no_secret_leak() {
        let (state, _events) = crate::rpc::tests::fixture_with_events().await;
        let root = state.home.clone();
        let config_dir = root.join("claude-config");
        tokio::fs::create_dir_all(&config_dir).await.unwrap();
        let marker = config_dir.join(".credentials.json");
        tokio::fs::write(&marker, "local-login-fixture")
            .await
            .unwrap();
        let log_file = root.join("claude-adapter.log");
        let bin = root.join("claude-agent-acp");
        let script = r#"#!/bin/sh
LOG="__LOG__"
MARKER="__MARKER__"
echo "ARGS:$*" >> "$LOG"
echo "API_KEY:${ANTHROPIC_API_KEY:-}" >> "$LOG"
echo "BASE_URL:${ANTHROPIC_BASE_URL:-}" >> "$LOG"
echo "CONFIG_DIR:${CLAUDE_CONFIG_DIR:-}" >> "$LOG"
while IFS= read -r req; do
    echo "REQ:$req" >> "$LOG"
    id=${req#*'"id":'}
    id=${id%%,*}
    case "$req" in
        *'"method":"initialize"'*)
            printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentCapabilities":{"auth":{"logout":{},"status":{}}},"agentInfo":{"name":"claude-agent-acp","version":"0.118.1"}}}\n' "$id"
            ;;
        *'"method":"auth/status"'*)
            if [ "${ANTHROPIC_API_KEY:-}" = "sk-ant-good-key" ]; then
                state=authenticated
            elif [ -z "${ANTHROPIC_API_KEY:-}" ] && [ -f "$MARKER" ]; then
                state=authenticated
            else
                state=unauthenticated
            fi
            printf '{"jsonrpc":"2.0","id":%s,"result":{"state":"%s","accounts":[]}}\n' "$id" "$state"
            ;;
        *'"method":"session/new"'*)
            if [ "${ANTHROPIC_API_KEY:-}" = "sk-ant-good-key" ]; then
                printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"fixture-session"}}\n' "$id"
            elif [ -z "${ANTHROPIC_API_KEY:-}" ] && [ -f "$MARKER" ]; then
                printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"fixture-session"}}\n' "$id"
            else
                printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32000,"message":"Authentication required"}}\n' "$id"
            fi
            ;;
        *'"method":"logout"'*)
            rm -f "$MARKER"
            printf '{"jsonrpc":"2.0","id":%s,"result":{}}\n' "$id"
            ;;
        *'"method":"session/close"'*)
            printf '{"jsonrpc":"2.0","id":%s,"result":{}}\n' "$id"
            ;;
    esac
done
"#
        .replace("__LOG__", &log_file.to_string_lossy())
        .replace("__MARKER__", &marker.to_string_lossy());
        std::fs::write(&bin, script).unwrap();
        let mut perms = std::fs::metadata(&bin).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&bin, perms).unwrap();

        state.runtimes.write().await.push(claude_runtime_info());
        let mut settings = AppSettings::default();
        let mut cfg = RuntimeSettings::default();
        cfg.binary_path = Some(bin.to_string_lossy().into_owned());
        cfg.anthropic_base_url = Some("https://gateway.example.test".into());
        cfg.config_dir = Some(config_dir.to_string_lossy().into_owned());
        settings.runtime_config.insert("claude".into(), cfg);
        state.store.save_settings(&settings).await.unwrap();

        let wrong_key = "sk-ant-wrong-key-123";
        state
            .runtime_auth
            .start(
                &state,
                RuntimeAuthLoginParams {
                    anthropic_base_url: None,
                    config_dir: None,
                    account_id: None,
                    runtime: RuntimeKind::Claude,
                    method_id: Some("api-key".into()),
                    switch_account: None,
                    api_key: Some(wrong_key.into()),
                    gcp_project: None,
                    gcp_location: None,
                },
            )
            .await
            .unwrap();
        let failed = wait_for_terminal(&state, RuntimeKind::Claude).await;
        assert_eq!(failed.phase, RuntimeAuthPhase::Failed);
        assert_eq!(
            failed.error.as_deref(),
            Some("密钥验证失败，请检查密钥及代理设置")
        );
        assert!(!serde_json::to_string(&failed).unwrap().contains(wrong_key));
        let saved = state.store.settings(&root.to_string_lossy()).await.unwrap();
        assert!(!serde_json::to_string(&saved).unwrap().contains(wrong_key));
        assert!(saved.runtime_config["claude"].auth_method.is_none());
        assert_eq!(claude_key(&root, None).await.unwrap(), None);

        state
            .runtime_auth
            .start(
                &state,
                RuntimeAuthLoginParams {
                    anthropic_base_url: None,
                    config_dir: None,
                    account_id: None,
                    runtime: RuntimeKind::Claude,
                    method_id: Some("api-key".into()),
                    switch_account: None,
                    api_key: Some("sk-ant-good-key".into()),
                    gcp_project: None,
                    gcp_location: None,
                },
            )
            .await
            .unwrap();
        let succeeded = wait_for_terminal(&state, RuntimeKind::Claude).await;
        assert_eq!(
            succeeded.phase,
            RuntimeAuthPhase::Succeeded,
            "{:?}",
            succeeded.error
        );
        assert_eq!(succeeded.method_id.as_deref(), Some("api-key"));
        let log = tokio::fs::read_to_string(&log_file).await.unwrap();
        assert!(log.lines().any(|line| line == "API_KEY:sk-ant-good-key"));
        assert!(log
            .lines()
            .any(|line| line == "BASE_URL:https://gateway.example.test"));
        let expected_config_dir = format!("CONFIG_DIR:{}", config_dir.display());
        assert!(log.lines().any(|line| line == expected_config_dir.as_str()));
        let saved = state.store.settings(&root.to_string_lossy()).await.unwrap();
        assert_eq!(
            saved.runtime_config["claude"].auth_method.as_deref(),
            Some("api-key")
        );
        assert_eq!(
            saved.runtime_config["claude"].anthropic_base_url.as_deref(),
            Some("https://gateway.example.test")
        );
        assert_eq!(
            saved.runtime_config["claude"].config_dir.as_deref(),
            Some(config_dir.to_string_lossy().as_ref())
        );
        assert!(!serde_json::to_string(&saved)
            .unwrap()
            .contains("sk-ant-good-key"));
        let info = state.detect_one(RuntimeKind::Claude, None).await.unwrap();
        assert!(info.logged_in, "{}", info.detail);
        assert!(!serde_json::to_string(&info)
            .unwrap()
            .contains("sk-ant-good-key"));
        let bootstrap = state.bootstrap().await.unwrap();
        assert!(!serde_json::to_string(&bootstrap)
            .unwrap()
            .contains("sk-ant-good-key"));

        // A failed switch must not clobber the working API key.
        tokio::fs::remove_file(&marker).await.unwrap();
        state
            .runtime_auth
            .start(
                &state,
                RuntimeAuthLoginParams {
                    anthropic_base_url: None,
                    config_dir: None,
                    account_id: None,
                    runtime: RuntimeKind::Claude,
                    method_id: Some("local".into()),
                    switch_account: Some(true),
                    api_key: None,
                    gcp_project: None,
                    gcp_location: None,
                },
            )
            .await
            .unwrap();
        let failed_switch = wait_for_terminal(&state, RuntimeKind::Claude).await;
        assert_eq!(failed_switch.phase, RuntimeAuthPhase::Failed);
        assert!(failed_switch
            .error
            .as_deref()
            .unwrap_or("")
            .contains("本机 Claude 登录态"));
        let saved = state.store.settings(&root.to_string_lossy()).await.unwrap();
        assert_eq!(
            saved.runtime_config["claude"].auth_method.as_deref(),
            Some("api-key")
        );
        assert_eq!(
            verified_claude_key(&root, &saved.runtime_config["claude"])
                .await
                .unwrap()
                .as_deref(),
            Some("sk-ant-good-key")
        );
        tokio::fs::write(&marker, "local-login-fixture")
            .await
            .unwrap();

        state
            .runtime_auth
            .start(
                &state,
                RuntimeAuthLoginParams {
                    anthropic_base_url: None,
                    config_dir: None,
                    account_id: None,
                    runtime: RuntimeKind::Claude,
                    method_id: Some("local".into()),
                    switch_account: None,
                    api_key: None,
                    gcp_project: None,
                    gcp_location: None,
                },
            )
            .await
            .unwrap();
        let local = wait_for_terminal(&state, RuntimeKind::Claude).await;
        assert_eq!(
            local.phase,
            RuntimeAuthPhase::Succeeded,
            "{:?}",
            local.error
        );
        assert_eq!(local.method_id.as_deref(), Some("local"));
        assert_eq!(claude_key(&root, None).await.unwrap(), None);
        let saved = state.store.settings(&root.to_string_lossy()).await.unwrap();
        assert_eq!(
            saved.runtime_config["claude"].auth_method.as_deref(),
            Some("local")
        );
        let envs = environments(&root, &saved, Some(RuntimeKind::Claude)).await;
        assert!(!envs["claude"].contains_key(CLAUDE_API_KEY_ENV));
        let log = tokio::fs::read_to_string(&log_file).await.unwrap();
        assert_eq!(
            log.lines()
                .filter(|line| line.starts_with("API_KEY:"))
                .last(),
            Some("API_KEY:")
        );

        state
            .runtime_auth
            .logout(
                &state,
                RuntimeAuthLogoutParams {
                    account_id: None,
                    runtime: RuntimeKind::Claude,
                },
            )
            .await
            .unwrap();
        let log = tokio::fs::read_to_string(&log_file).await.unwrap();
        assert!(log.contains(r#""method":"logout""#));
        assert!(!marker.exists());
        let saved = state.store.settings(&root.to_string_lossy()).await.unwrap();
        assert_eq!(
            saved.runtime_config["claude"].auth_method.as_deref(),
            Some("local")
        );
        let info = state.detect_one(RuntimeKind::Claude, None).await.unwrap();
        assert!(!info.logged_in);

        cleanup(state).await;
    }

    #[tokio::test]
    async fn claude_login_validates_and_saves_new_gateway_and_config_dir() {
        let (state, _events) = crate::rpc::tests::fixture_with_events().await;
        let root = state.home.clone();
        let old_dir = root.join("old-claude");
        let new_dir = root.join("new-claude");
        tokio::fs::create_dir_all(&old_dir).await.unwrap();
        tokio::fs::create_dir_all(&new_dir).await.unwrap();
        let log_file = root.join("claude-gateway.log");
        let condition = r#"[ "${ANTHROPIC_API_KEY:-}" = "sk-ant-good-key" ] && [ "${ANTHROPIC_BASE_URL:-}" = "https://new.example.test" ]"#;
        let bin = write_mock_adapter(&root, &adapter_script(&log_file, condition));

        state.runtimes.write().await.push(claude_runtime_info());
        let mut settings = AppSettings::default();
        settings.runtime_env.insert(
            "claude".into(),
            BTreeMap::from([
                (
                    "ANTHROPIC_AUTH_TOKEN".to_string(),
                    "stale-auth-token".to_string(),
                ),
                (
                    "CLAUDE_CODE_OAUTH_TOKEN".to_string(),
                    "stale-oauth-token".to_string(),
                ),
                (
                    "ANTHROPIC_BASE_URL".to_string(),
                    "https://stale.example.test".to_string(),
                ),
            ]),
        );
        let mut cfg = RuntimeSettings::default();
        cfg.binary_path = Some(bin.to_string_lossy().into_owned());
        cfg.anthropic_base_url = Some("https://old.example.test".into());
        cfg.config_dir = Some(old_dir.to_string_lossy().into_owned());
        settings.runtime_config.insert("claude".into(), cfg);
        state.store.save_settings(&settings).await.unwrap();

        state
            .runtime_auth
            .start(
                &state,
                RuntimeAuthLoginParams {
                    anthropic_base_url: Some("https://new.example.test".into()),
                    config_dir: Some(new_dir.to_string_lossy().into_owned()),
                    account_id: None,
                    runtime: RuntimeKind::Claude,
                    method_id: Some("api-key".into()),
                    switch_account: None,
                    api_key: Some("sk-ant-good-key".into()),
                    gcp_project: None,
                    gcp_location: None,
                },
            )
            .await
            .unwrap();
        let auth = wait_for_terminal(&state, RuntimeKind::Claude).await;
        assert_eq!(auth.phase, RuntimeAuthPhase::Succeeded, "{:?}", auth.error);
        let saved = state.store.settings(&root.to_string_lossy()).await.unwrap();
        let claude = &saved.runtime_config["claude"];
        assert_eq!(claude.auth_method.as_deref(), Some("api-key"));
        assert_eq!(
            claude.anthropic_base_url.as_deref(),
            Some("https://new.example.test")
        );
        assert_eq!(
            claude.config_dir.as_deref(),
            Some(new_dir.to_string_lossy().as_ref())
        );
        assert_eq!(
            verified_claude_key(&root, &saved.runtime_config["claude"])
                .await
                .unwrap()
                .as_deref(),
            Some("sk-ant-good-key")
        );
        let log = tokio::fs::read_to_string(&log_file).await.unwrap();
        assert!(log.lines().any(|line| line == "API_KEY:sk-ant-good-key"));
        assert!(log.lines().any(|line| line == "AUTH_TOKEN:"));
        assert!(log.lines().any(|line| line == "OAUTH_TOKEN:"));
        assert!(log
            .lines()
            .any(|line| line == "BASE_URL:https://new.example.test"));
        let expected_dir = format!("CONFIG_DIR:{}", new_dir.display());
        assert!(log.lines().any(|line| line == expected_dir.as_str()));
        assert!(!log.contains("stale-auth-token"));
        assert!(!log.contains("stale-oauth-token"));
        assert!(!log.contains("https://stale.example.test"));
        assert!(!log.contains("https://old.example.test"));
        {
            let runtimes = state.runtimes.read().await;
            let runtime_info = runtimes
                .iter()
                .find(|entry| entry.kind == RuntimeKind::Claude)
                .expect("claude runtime info");
            assert!(runtime_info.logged_in);
            assert_eq!(
                runtime_info.path.as_deref(),
                Some(bin.to_string_lossy().as_ref())
            );
        }
        cleanup(state).await;
    }

    #[tokio::test]
    async fn claude_login_failure_keeps_old_gateway_and_key() {
        let (state, _events) = crate::rpc::tests::fixture_with_events().await;
        let root = state.home.clone();
        let old_dir = root.join("old-claude");
        let new_dir = root.join("new-claude");
        tokio::fs::create_dir_all(&old_dir).await.unwrap();
        tokio::fs::create_dir_all(&new_dir).await.unwrap();
        let log_file = root.join("claude-gateway-fail.log");
        let condition = r#"[ "${ANTHROPIC_API_KEY:-}" = "sk-ant-old-key" ] && [ "${ANTHROPIC_BASE_URL:-}" = "https://old.example.test" ]"#;
        let bin = write_mock_adapter(&root, &adapter_script(&log_file, condition));

        let mut old_info = claude_runtime_info();
        old_info.available = true;
        old_info.logged_in = true;
        old_info.auth_status = Some(RuntimeAuthStatus::Authenticated);
        state.runtimes.write().await.push(old_info);
        let mut settings = AppSettings::default();
        let mut cfg = RuntimeSettings::default();
        cfg.binary_path = Some(bin.to_string_lossy().into_owned());
        cfg.auth_method = Some("api-key".into());
        cfg.anthropic_base_url = Some("https://old.example.test".into());
        cfg.config_dir = Some(old_dir.to_string_lossy().into_owned());
        claude_key(
            &root,
            Some(Some(
                bound_credential(&cfg, "sk-ant-old-key".into()).unwrap(),
            )),
        )
        .await
        .unwrap();
        settings.runtime_config.insert("claude".into(), cfg);
        state.store.save_settings(&settings).await.unwrap();

        state
            .runtime_auth
            .start(
                &state,
                RuntimeAuthLoginParams {
                    anthropic_base_url: Some("https://new.example.test".into()),
                    config_dir: Some(new_dir.to_string_lossy().into_owned()),
                    account_id: None,
                    runtime: RuntimeKind::Claude,
                    method_id: Some("api-key".into()),
                    switch_account: None,
                    api_key: Some("sk-ant-new-key".into()),
                    gcp_project: None,
                    gcp_location: None,
                },
            )
            .await
            .unwrap();
        let failed = wait_for_terminal(&state, RuntimeKind::Claude).await;
        assert_eq!(failed.phase, RuntimeAuthPhase::Failed);
        assert_eq!(
            failed.error.as_deref(),
            Some("密钥验证失败，请检查密钥及代理设置")
        );
        assert!(state
            .runtimes
            .read()
            .await
            .iter()
            .any(|entry| entry.kind == RuntimeKind::Claude && entry.logged_in));
        let saved = state.store.settings(&root.to_string_lossy()).await.unwrap();
        let claude = &saved.runtime_config["claude"];
        assert_eq!(claude.auth_method.as_deref(), Some("api-key"));
        assert_eq!(
            claude.anthropic_base_url.as_deref(),
            Some("https://old.example.test")
        );
        assert_eq!(
            claude.config_dir.as_deref(),
            Some(old_dir.to_string_lossy().as_ref())
        );
        let saved_json = serde_json::to_string(&saved).unwrap();
        assert!(!saved_json.contains("https://new.example.test"));
        assert!(!saved_json.contains(new_dir.to_string_lossy().as_ref()));
        assert_eq!(
            verified_claude_key(&root, &saved.runtime_config["claude"])
                .await
                .unwrap()
                .as_deref(),
            Some("sk-ant-old-key")
        );
        let log = tokio::fs::read_to_string(&log_file).await.unwrap();
        assert!(log.lines().any(|line| line == "API_KEY:sk-ant-new-key"));
        assert!(log
            .lines()
            .any(|line| line == "BASE_URL:https://new.example.test"));
        assert!(!log.contains("API_KEY:sk-ant-old-key"));

        let info = state.detect_one(RuntimeKind::Claude, None).await.unwrap();
        assert!(info.logged_in, "{}", info.detail);
        cleanup(state).await;
    }

    #[tokio::test]
    async fn claude_login_empty_strings_clear_gateway_and_config_dir() {
        let (state, _events) = crate::rpc::tests::fixture_with_events().await;
        let root = state.home.clone();
        let old_dir = root.join("old-claude");
        tokio::fs::create_dir_all(&old_dir).await.unwrap();
        let log_file = root.join("claude-clear.log");
        let condition = r#"[ "${ANTHROPIC_API_KEY:-}" = "sk-ant-good-key" ]"#;
        let bin = write_mock_adapter(&root, &adapter_script(&log_file, condition));

        state.runtimes.write().await.push(claude_runtime_info());
        let mut settings = AppSettings::default();
        let mut cfg = RuntimeSettings::default();
        cfg.binary_path = Some(bin.to_string_lossy().into_owned());
        cfg.anthropic_base_url = Some("https://old.example.test".into());
        cfg.config_dir = Some(old_dir.to_string_lossy().into_owned());
        settings.runtime_config.insert("claude".into(), cfg);
        state.store.save_settings(&settings).await.unwrap();

        state
            .runtime_auth
            .start(
                &state,
                RuntimeAuthLoginParams {
                    anthropic_base_url: Some(String::new()),
                    config_dir: Some(String::new()),
                    account_id: None,
                    runtime: RuntimeKind::Claude,
                    method_id: Some("api-key".into()),
                    switch_account: None,
                    api_key: Some("sk-ant-good-key".into()),
                    gcp_project: None,
                    gcp_location: None,
                },
            )
            .await
            .unwrap();
        let auth = wait_for_terminal(&state, RuntimeKind::Claude).await;
        assert_eq!(auth.phase, RuntimeAuthPhase::Succeeded, "{:?}", auth.error);
        let saved = state.store.settings(&root.to_string_lossy()).await.unwrap();
        let claude = &saved.runtime_config["claude"];
        assert_eq!(claude.auth_method.as_deref(), Some("api-key"));
        assert!(claude.anthropic_base_url.is_none());
        assert!(claude.config_dir.is_none());
        let log = tokio::fs::read_to_string(&log_file).await.unwrap();
        assert!(!log.contains("https://old.example.test"));
        cleanup(state).await;
    }

    #[tokio::test]
    async fn claude_login_rejects_invalid_gateway_and_relative_config_dir() {
        let (state, _events) = crate::rpc::tests::fixture_with_events().await;
        let root = state.home.clone();
        let old_dir = root.join("old-claude");
        tokio::fs::create_dir_all(&old_dir).await.unwrap();
        let mut settings = AppSettings::default();
        let mut cfg = RuntimeSettings::default();
        cfg.auth_method = Some("api-key".into());
        cfg.anthropic_base_url = Some("https://old.example.test".into());
        cfg.config_dir = Some(old_dir.to_string_lossy().into_owned());
        settings.runtime_config.insert("claude".into(), cfg);
        state.store.save_settings(&settings).await.unwrap();

        let error = state
            .runtime_auth
            .start(
                &state,
                RuntimeAuthLoginParams {
                    anthropic_base_url: Some("https://user:pass@gateway.example.test".into()),
                    config_dir: Some("/tmp/claude-profile".into()),
                    account_id: None,
                    runtime: RuntimeKind::Claude,
                    method_id: Some("api-key".into()),
                    switch_account: None,
                    api_key: Some("sk-ant-good-key".into()),
                    gcp_project: None,
                    gcp_location: None,
                },
            )
            .await
            .unwrap_err();
        assert_eq!(error.code, -32602);
        assert!(error.message.contains("网关地址"), "{}", error.message);

        let error = state
            .runtime_auth
            .start(
                &state,
                RuntimeAuthLoginParams {
                    anthropic_base_url: None,
                    config_dir: Some("relative/claude".into()),
                    account_id: None,
                    runtime: RuntimeKind::Claude,
                    method_id: Some("api-key".into()),
                    switch_account: None,
                    api_key: Some("sk-ant-good-key".into()),
                    gcp_project: None,
                    gcp_location: None,
                },
            )
            .await
            .unwrap_err();
        assert_eq!(error.code, -32602);
        assert!(error.message.contains("绝对路径"), "{}", error.message);

        let saved = state.store.settings(&root.to_string_lossy()).await.unwrap();
        let claude = &saved.runtime_config["claude"];
        assert_eq!(claude.auth_method.as_deref(), Some("api-key"));
        assert_eq!(
            claude.anthropic_base_url.as_deref(),
            Some("https://old.example.test")
        );
        assert_eq!(
            claude.config_dir.as_deref(),
            Some(old_dir.to_string_lossy().as_ref())
        );
        assert_eq!(claude_key(&root, None).await.unwrap(), None);
        cleanup(state).await;
    }
}
