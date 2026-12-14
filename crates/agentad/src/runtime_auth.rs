use crate::{
    rpc::{codex_accounts, internal, invalid_params},
    state::AppState,
};
use agenta_protocol::*;
use agenta_runtime::{
    auth::{login_runtime, logout_runtime, RuntimeAuthProgress},
    runtime_env::{is_valid_auth_method, BINARY_OVERRIDE},
};
use chrono::Utc;
use std::{collections::BTreeMap, path::Path};
use tokio::sync::{mpsc, watch, Mutex};

type Env = BTreeMap<String, String>;

#[derive(Default)]
pub struct RuntimeAuthManager {
    // Credentials are shared by native processes. Serialize changes for each provider.
    entries: Mutex<BTreeMap<RuntimeKind, (RuntimeAuthState, Option<watch::Sender<bool>>)>>,
}

#[cfg(target_os = "macos")]
async fn gemini_key(home: &Path, change: Option<Option<String>>) -> anyhow::Result<Option<String>> {
    use security_framework::passwords::{
        delete_generic_password, get_generic_password, set_generic_password,
    };
    let account = home.to_string_lossy().into_owned();
    tokio::task::spawn_blocking(move || {
        let service = "ai.agenticagenda.agenta.gemini";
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
async fn gemini_key(_: &Path, change: Option<Option<String>>) -> anyhow::Result<Option<String>> {
    anyhow::ensure!(
        !matches!(change, Some(Some(_))),
        "Gemini 密钥保存需要 macOS 钥匙串"
    );
    Ok(None)
}

fn apply_config(env: &mut Env, cfg: &RuntimeSettings) {
    if let Some(path) = &cfg.binary_path {
        env.insert(BINARY_OVERRIDE.into(), path.clone());
    }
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

// Only called when preparing processes. Never copy the resolved environment back to settings.
pub async fn environments(
    home: &Path,
    settings: &AppSettings,
    only: Option<RuntimeKind>,
) -> BTreeMap<String, Env> {
    let mut envs = settings.runtime_env.clone();
    for (runtime, cfg) in &settings.runtime_config {
        if only.is_some_and(|kind| kind.as_str() != runtime) {
            continue;
        }
        let env = envs.entry(runtime.clone()).or_default();
        apply_config(env, cfg);
        if runtime == "antigravity" && cfg.auth_method.as_deref() == Some("gemini-api-key") {
            match gemini_key(home, None).await {
                Ok(Some(key)) => {
                    env.insert("GEMINI_API_KEY".into(), key);
                }
                Ok(None) => (),
                Err(_) => tracing::warn!("could not read Gemini credentials from Keychain"),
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
    match (runtime, id) {
        (RuntimeKind::Codex, Some(id)) => {
            let home = codex_accounts::profile_home(state, id).await?;
            env.insert("CODEX_HOME".into(), home.to_string_lossy().into_owned());
        }
        (RuntimeKind::Codex | RuntimeKind::Antigravity, None) => (),
        _ => return Err(invalid_params("该运行时或账号不支持登录操作")),
    }
    Ok((env, cfg))
}

async fn verify(state: &AppState, auth: &RuntimeAuthState) -> Result<bool, RpcError> {
    if auth.runtime == RuntimeKind::Codex {
        let result = codex_accounts::refresh(
            state,
            CodexAccountParams {
                account_id: auth.account_id.clone(),
            },
        )
        .await?;
        Ok(result["loggedIn"] == true)
    } else {
        Ok(state
            .refresh_runtimes()
            .await
            .iter()
            .any(|entry| entry.kind == auth.runtime && entry.logged_in))
    }
}

async fn save_method(
    state: &AppState,
    cfg: &RuntimeSettings,
    key: Option<String>,
) -> anyhow::Result<()> {
    let _lock = state.session_updates.lock().await;
    let mut settings = state.store.settings(&state.home.to_string_lossy()).await?;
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
    state.store.save_settings(&settings).await?;
    state.broadcast(ServerEvent::SettingsUpdated { settings });
    Ok(())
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
        let method = params.method_id.unwrap_or_else(|| {
            if runtime == RuntimeKind::Codex {
                "chatgpt".into()
            } else {
                "oauth-personal".into()
            }
        });
        if !is_valid_auth_method(runtime.as_str(), &method) {
            return Err(invalid_params("不支持的登录方式"));
        }
        let key = params
            .api_key
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty());
        if key
            .as_ref()
            .is_some_and(|v| v.chars().any(char::is_control))
            || matches!(method.as_str(), "apiKey" | "gemini-api-key") != key.is_some()
        {
            return Err(invalid_params("请检查登录方式与 API 密钥"));
        }
        let (mut env, mut cfg) = target(state, runtime, params.account_id.as_deref()).await?;
        cfg.auth_method = Some(method.clone());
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
        apply_config(&mut env, &cfg);
        if method == "gemini-api-key" {
            env.insert("GEMINI_API_KEY".into(), key.clone().unwrap());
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
                auth.error = Some(if key.is_some() {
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
                let saved = if runtime == RuntimeKind::Antigravity {
                    save_method(&state, &cfg, key).await
                } else {
                    Ok(())
                };
                match saved {
                    Err(e) => auth.error = Some(e.to_string()),
                    Ok(()) => match verify(&state, &auth).await {
                        Ok(true) => (),
                        Ok(false) => auth.error = Some("未能验证登录，请重新检测运行时".into()),
                        Err(e) => auth.error = Some(e.message),
                    },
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
        let (env, mut cfg) = target(state, runtime, params.account_id.as_deref()).await?;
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
            if runtime == RuntimeKind::Antigravity {
                cfg.auth_method = None;
                save_method(state, &cfg, None).await.map_err(internal)?;
            }
            if verify(state, &auth).await? {
                return Err(invalid_params("仍检测到登录凭据，请检查运行时环境变量"));
            }
            Ok(())
        }
        .await;
        auth.phase = RuntimeAuthPhase::Idle;
        auth.detail = None;
        self.publish(state, &mut auth, true).await;
        result
    }
}
