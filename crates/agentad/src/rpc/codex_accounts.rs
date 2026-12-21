use super::*;
use agenta_runtime::detect::{detect_one, merge_custom_models};
use std::path::PathBuf;

async fn lookup(state: &AppState, id: &str) -> Result<CodexAccount, RpcError> {
    state
        .store
        .codex_account(id)
        .await
        .map_err(internal)?
        .ok_or_else(|| not_found("Codex 账号不存在，请重新选择"))
}

fn checked_home(path: &Path) -> Result<PathBuf, RpcError> {
    let home = path
        .canonicalize()
        .map_err(|_| invalid_params("无法打开 Codex 账号目录"))?;
    if !home.join("auth.json").is_file() {
        return Err(invalid_params(
            "此目录没有 auth.json，请先使用 Codex CLI 登录该目录",
        ));
    }
    Ok(home)
}

pub(crate) async fn source_home(state: &AppState, id: Option<&str>) -> Result<PathBuf, RpcError> {
    let Some(id) = id else {
        return Ok(state.codex_source_home.clone());
    };
    let home = profile_home(state, id).await?;
    checked_home(&home)
}

// A signed-out profile still needs to be addressable for re-authentication.
pub(crate) async fn profile_home(state: &AppState, id: &str) -> Result<PathBuf, RpcError> {
    let account = lookup(state, id).await?;
    let home = Path::new(&account.home).canonicalize().map_err(internal)?;
    if home != Path::new(&account.home) {
        return Err(conflict("Codex 账号目录已变更，请重新检查账号"));
    }
    Ok(home)
}

pub(crate) async fn catalog(
    state: &AppState,
    runtime: RuntimeKind,
    id: Option<&str>,
) -> Result<Option<RuntimeInfo>, RpcError> {
    if let (RuntimeKind::Codex, Some(id)) = (runtime, id) {
        let mut info = lookup(state, id).await?.runtime;
        let settings = state.store.settings(&state.home.to_string_lossy()).await.map_err(internal)?;
        merge_custom_models(&mut info, &settings.runtime_config.get(runtime.as_str()).cloned().unwrap_or_default());
        return Ok(Some(info));
    }
    Ok(state
        .runtimes
        .read()
        .await
        .iter()
        .find(|rt| rt.kind == runtime)
        .cloned())
}

pub(super) async fn binding(
    state: &AppState,
    runtime: RuntimeKind,
    id: Option<String>,
) -> Result<Option<Id>, RpcError> {
    let Some(id) = id.filter(|v| !v.is_empty()) else {
        return Ok(None);
    };
    if runtime != RuntimeKind::Codex {
        return Err(invalid_params("仅 Codex Agent 可以指定 Codex 账号"));
    }
    source_home(state, Some(&id)).await?;
    Ok(Some(id))
}

async fn publish(state: &AppState) -> Result<(), RpcError> {
    state.catalogs.invalidate(RuntimeKind::Codex);
    let bootstrap = state.bootstrap().await.map_err(internal)?;
    state.broadcast(ServerEvent::Bootstrap { bootstrap });
    Ok(())
}

pub(super) async fn add(
    state: &AppState,
    params: AddCodexAccountParams,
) -> Result<Value, RpcError> {
    let name = params.name.trim();
    if name.is_empty() || name.chars().count() > 48 || name.contains(char::is_control) {
        return Err(invalid_params("请填写不超过 48 个字符的账号名称"));
    }
    let id = new_id();
    let path = params.home.trim();
    let home = if params.create_profile {
        if !path.is_empty() {
            return Err(invalid_params("新建账号无需指定已有目录"));
        }
        if state
            .store
            .list_codex_accounts()
            .await
            .map_err(internal)?
            .iter()
            .any(|account| account.name.eq_ignore_ascii_case(name))
        {
            return Err(conflict("已添加同名账号"));
        }
        let dir = state.home.join("codex-accounts").join(&id);
        let mut builder = tokio::fs::DirBuilder::new();
        #[cfg(unix)]
        builder.mode(0o700);
        builder
            .recursive(true)
            .create(&dir)
            .await
            .map_err(internal)?;
        dir.canonicalize().map_err(internal)?
    } else {
        let path = match path.strip_prefix("~/") {
            Some(rest) => dirs::home_dir()
                .ok_or_else(|| invalid_params("无法确定用户目录"))?
                .join(rest),
            None => PathBuf::from(path),
        };
        if !path.is_absolute() {
            return Err(invalid_params("请填写 Codex 账号目录的绝对路径"));
        }
        checked_home(&path)?
    };
    let agenta_home = state.home.canonicalize().map_err(internal)?;
    if home.starts_with(agenta_home.join("runtimes"))
        || state.codex_source_home.canonicalize().ok().as_ref() == Some(&home)
    {
        return Err(conflict("请使用独立于默认账号和 Agenta 会话的 Codex 目录"));
    }
    let home = home
        .to_str()
        .ok_or_else(|| invalid_params("账号路径必须是 UTF-8"))?;
    let check_duplicate = |accounts: Vec<CodexAccount>| {
        if accounts
            .iter()
            .any(|a| a.home == home || a.name.eq_ignore_ascii_case(name))
        {
            return Err(conflict("已添加同名账号或相同目录"));
        }
        Ok(())
    };
    check_duplicate(state.store.list_codex_accounts().await.map_err(internal)?)?;
    let env = state.runtime_env_for(RuntimeKind::Codex).await;
    let settings = state.store.settings(&state.home.to_string_lossy()).await.map_err(internal)?;
    let cfg = settings.runtime_config.get("codex").cloned().unwrap_or_default();
    let runtime = detect_one(&state.home, RuntimeKind::Codex, &env, &cfg, Some(Path::new(home))).await;
    if !params.create_profile && !runtime.logged_in {
        return Err(conflict(
            "未检测到有效的 Codex 登录，请确认 CLI 与账号目录后重试",
        ));
    }
    // Never hold the session lock while waiting on an external CLI.
    let _lock = state.session_updates.lock().await;
    check_duplicate(state.store.list_codex_accounts().await.map_err(internal)?)?;
    let account = CodexAccount {
        id,
        name: name.to_owned(),
        home: home.to_owned(),
        runtime,
        checked_at: Utc::now(),
    };
    state
        .store
        .save_codex_account(&account)
        .await
        .map_err(internal)?;
    state.catalogs.remember(&state.home, &std::collections::BTreeMap::from([("codex".into(), env)]),
        &settings.runtime_config, Some(&account.id), &mut [account.runtime.clone()]).await;
    publish(state).await?;
    to_value(account)
}

pub(super) async fn remove(
    state: &AppState,
    params: CodexAccountParams,
) -> Result<Value, RpcError> {
    let id = params
        .account_id
        .ok_or_else(|| invalid_params("不能移除默认账号"))?;
    let _lock = state.session_updates.lock().await;
    lookup(state, &id).await?;
    if !state
        .store
        .remove_codex_account(&id)
        .await
        .map_err(internal)?
    {
        return Err(conflict("仍有 Agent 或会话使用此账号，暂时无法移除"));
    }
    state.catalogs.forget_account(&state.home, &id).await;
    publish(state).await?;
    Ok(json!(true))
}

pub(crate) async fn refresh(
    state: &AppState,
    params: CodexAccountParams,
) -> Result<Value, RpcError> {
    to_value(state.detect_one(RuntimeKind::Codex, params.account_id.as_deref()).await?)
}

pub(crate) async fn publish_runtime(
    state: &AppState,
    id: &str,
    runtime: &RuntimeInfo,
) -> Result<(), RpcError> {
    let _lock = state.session_updates.lock().await;
    // A simultaneous removal must not be undone by a late probe.
    let mut account = lookup(state, id).await?;
    account.runtime = runtime.clone();
    account.checked_at = Utc::now();
    state
        .store
        .save_codex_account(&account)
        .await
        .map_err(internal)?;
    publish(state).await?;
    Ok(())
}
