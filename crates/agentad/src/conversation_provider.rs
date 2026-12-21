use crate::{
    rpc::{conflict, internal, invalid_params, not_found},
    state::AppState,
};
use agenta_protocol::{
    AcpOptionSelection, Agent, CodexPermissionPreset, ConfigureAcpOptionParams,
    ConversationCatalogParams, CreateSessionParams, Group, Membership, RpcError, RuntimeKind,
    ServerEvent, Session, SessionCheckoutMode, SessionEvent, SessionEventKind, SessionStatus,
    Todo, Workspace, WorkspaceKind,
};
use agenta_runtime::{acp, RuntimeContext};
use anyhow::{anyhow, Context, Result};
use chrono::Utc;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::Mutex;

const CATALOG_TTL: Duration = Duration::from_secs(45);
const UNAVAILABLE_TTL: Duration = Duration::from_secs(5);
const PROBE_TIMEOUT: Duration = Duration::from_secs(18);
const PERMISSION_SWITCH_TIMEOUT: Duration = Duration::from_secs(40);

#[derive(Default)]
pub(crate) struct SessionScopeParams<'a> {
    pub(crate) agent_id: Option<&'a str>,
    pub(crate) todo_id: Option<&'a str>,
    pub(crate) workspace_id: Option<&'a str>,
    pub(crate) group_id: Option<&'a str>,
    pub(crate) temporary_workspace: Option<bool>,
    pub(crate) cwd: Option<&'a str>,
}

impl<'a> From<&'a CreateSessionParams> for SessionScopeParams<'a> {
    fn from(params: &'a CreateSessionParams) -> Self {
        Self {
            agent_id: params.agent_id.as_deref(),
            todo_id: params.todo_id.as_deref(),
            workspace_id: params.workspace_id.as_deref(),
            group_id: params.group_id.as_deref(),
            temporary_workspace: params.temporary_workspace,
            cwd: params.cwd.as_deref(),
        }
    }
}

pub(crate) struct SessionScope {
    pub(crate) agent: Agent,
    pub(crate) todo: Option<Todo>,
    pub(crate) group_id: Option<String>,
    pub(crate) inherited_project_group: bool,
    pub(crate) membership_id: Option<String>,
    pub(crate) workspace: Option<Workspace>,
    pub(crate) cwd_override: Option<String>,
    pub(crate) default_checkout_mode: SessionCheckoutMode,
}

/// Both draft discovery and session creation must resolve the same grants and workspace.
pub(crate) async fn resolve_session_scope(
    state: &AppState,
    params: SessionScopeParams<'_>,
) -> Result<SessionScope, RpcError> {
    resolve_session_scope_with_default_group(state, params, true).await
}

pub(crate) async fn resolve_session_scope_with_default_group(
    state: &AppState,
    params: SessionScopeParams<'_>,
    inherit_default_group: bool,
) -> Result<SessionScope, RpcError> {
    let settings = state
        .store
        .settings(&state.home.to_string_lossy())
        .await
        .map_err(internal)?;
    let todo = match params.todo_id {
        Some(id) => Some(
            state
                .store
                .get_todo(id)
                .await
                .map_err(internal)?
                .ok_or_else(|| not_found("Todo 不存在"))?,
        ),
        None => None,
    };
    let project = match todo.as_ref().and_then(|todo| todo.project_id.as_deref()) {
        Some(id) => Some(
            state.store.get_project(id).await.map_err(internal)?
                .ok_or_else(|| not_found("项目不存在"))?,
        ),
        None => None,
    };
    if project.as_ref().is_some_and(|project| project.archived) {
        return Err(conflict("项目已归档"));
    }
    let project_group = project.as_ref().and_then(|project| project.default_group_id.as_ref());
    let project_agent = project.as_ref().and_then(|project| project.default_agent_id.as_ref());
    let todo_unassigned = todo
        .as_ref()
        .is_some_and(|todo| {
            todo.group_id.is_none()
                && todo.assignee_agent_id.is_none()
                && !todo.assignee_is_explicit
        });
    let inherited_project_group = project_group.is_some()
        && params.group_id.is_none()
        && params.agent_id.is_none()
        && todo_unassigned;
    let inherited_project_agent = project_agent.is_some()
        && params.group_id.is_none()
        && params.agent_id.is_none()
        && todo_unassigned;
    let group_id = params.group_id.map(str::to_owned).or_else(|| match &todo {
        Some(_) if inherited_project_group => project_group.cloned(),
        Some(todo) => todo.group_id.clone(),
        None if inherit_default_group => settings.default_group_id,
        None => None,
    });
    let group = match group_id.as_deref() {
        Some(id) => Some(
            state
                .store
                .active_group(id)
                .await
                .map_err(internal)?
                .ok_or_else(|| not_found("小组不存在"))?,
        ),
        None => None,
    };
    let memberships = if group.is_some() {
        state.store.list_memberships().await.map_err(internal)?
    } else {
        Vec::new()
    };
    let membership = |agent_id: &str| {
        memberships.iter().find(|member| {
            member.agent_id == agent_id && Some(&member.group_id) == group_id.as_ref()
        })
    };
    let agent_id = if let Some(id) = params.agent_id {
        Some(id)
    } else if let Some(todo) = &todo {
        let saved_id = todo
            .assignee_agent_id
            .as_deref()
            .filter(|_| todo.group_id == group_id);
        let lead_id = group.as_ref().map(|group| group.lead_agent_id.as_str());
        match (saved_id, lead_id) {
            (Some(saved_id), Some(lead_id)) => {
                let honor_saved = todo.assignee_is_explicit
                    || saved_id == lead_id
                    || membership(saved_id).is_some()
                    || crate::sources::has_legacy_direct_assignee(&state.store, todo, saved_id)
                        .await
                        .map_err(internal)?;
                Some(if honor_saved { saved_id } else { lead_id })
            }
            _ => saved_id
                .or(lead_id)
                .or_else(|| if inherited_project_agent { project_agent.map(String::as_str) } else { None }),
        }
    } else {
        None
    }
    .or(settings.default_agent_id.as_deref())
    .ok_or_else(|| invalid_params("还没有默认 Agent，请先完成引导"))?;
    let mut agent = state
        .store
        .active_agent(agent_id)
        .await
        .map_err(internal)?
        .ok_or_else(|| not_found("Agent 不存在"))?;
    let membership = membership(agent_id);
    let membership_id = membership.map(|membership| membership.id.clone());
    apply_group_policy(&mut agent, group.as_ref(), membership);

    let temporary_workspace = params.temporary_workspace.unwrap_or_else(|| {
        params.workspace_id.is_none()
            && params.cwd.is_none()
            && todo.as_ref().is_some_and(|todo| todo.temporary_workspace)
    });
    if temporary_workspace && (params.workspace_id.is_some() || params.cwd.is_some()) {
        return Err(invalid_params("临时工作区不能同时指定工作目录"));
    }
    let (workspace, cwd_override) = if temporary_workspace {
        (None, None)
    } else {
        let saved_workspace_id = params
            .workspace_id
            .or_else(|| todo.as_ref()?.workspace_ids.first().map(String::as_str))
            .or_else(|| {
                if params.cwd.is_some() { None } else { project.as_ref()?.workspace_id.as_deref() }
            });
        let default_workspace_id = settings.default_workspace_id.as_deref().filter(|id| {
            todo.is_none()
                || group
                    .as_ref()
                    .is_none_or(|group| group.allows_workspace(id))
        });
        resolve_workspace(
            state,
            group.as_ref(),
            saved_workspace_id,
            default_workspace_id,
            params.cwd,
        )
        .await?
    };
    let default_checkout_mode = if todo.is_some() {
        todo.as_ref()
            .and_then(|todo| todo.checkout_mode)
            .or_else(|| project.as_ref().and_then(|project| project.default_checkout_mode))
            .or(settings.default_todo_checkout_mode)
            .unwrap_or(SessionCheckoutMode::Worktree)
    } else {
        SessionCheckoutMode::Local
    };
    Ok(SessionScope {
        agent,
        todo,
        group_id,
        inherited_project_group,
        membership_id,
        workspace,
        cwd_override,
        default_checkout_mode,
    })
}

async fn resolve_workspace(
    state: &AppState,
    group: Option<&Group>,
    workspace_id: Option<&str>,
    default_workspace_id: Option<&str>,
    cwd: Option<&str>,
) -> Result<(Option<Workspace>, Option<String>), RpcError> {
    let restricted = group.filter(|group| {
        group.restrict_workspaces || !group.allowed_workspace_ids.is_empty()
    });
    let mut workspace = match workspace_id {
        Some(id) => Some(
            state
                .store
                .get_workspace(id)
                .await
                .map_err(internal)?
                .ok_or_else(|| not_found("工作区不存在"))?,
        ),
        None if cwd.is_some() && restricted.is_some() => None,
        None => match default_workspace_id {
            Some(id) => state.store.get_workspace(id).await.map_err(internal)?,
            None => None,
        },
    };
    let Some(group) = restricted else {
        return Ok((workspace, cwd.map(str::to_owned)));
    };
    if workspace
        .as_ref()
        .is_some_and(|workspace| !group.allows_workspace(&workspace.id))
    {
        return Err(invalid_params("小组无权访问此工作区"));
    }
    let Some(cwd) = cwd else {
        return Ok((workspace, None));
    };

    // Explicit paths must stay inside a permitted workspace after resolving symlinks.
    let path = tokio::fs::canonicalize(cwd)
        .await
        .map_err(|_| invalid_params("工作目录不存在或无法解析"))?;
    if workspace.is_none() {
        workspace = state
            .store
            .list_workspaces()
            .await
            .map_err(internal)?
            .into_iter()
            .filter(|workspace| path.starts_with(&workspace.path))
            .max_by_key(|workspace| Path::new(&workspace.path).components().count());
    }
    if !workspace.as_ref().is_some_and(|workspace| {
        group.allows_workspace(&workspace.id) && path.starts_with(&workspace.path)
    }) {
        return Err(invalid_params("工作目录不在小组可访问的工作区内"));
    }
    Ok((workspace, Some(path.to_string_lossy().into_owned())))
}

pub(crate) fn apply_group_policy(
    agent: &mut Agent,
    group: Option<&Group>,
    membership: Option<&Membership>,
) {
    merge_skill_grants(agent, group, membership);
}

pub(crate) fn merge_skill_grants(
    agent: &mut Agent,
    group: Option<&Group>,
    membership: Option<&Membership>,
) {
    agent.skills.extend(
        group
            .into_iter()
            .flat_map(|group| group.granted_skills.iter().cloned()),
    );
    agent.skills.extend(
        membership
            .into_iter()
            .flat_map(|member| member.extra_skills.iter().cloned()),
    );
    agent.skills.sort();
    agent.skills.dedup();
}

struct CachedCatalog {
    value: Value,
    expires: Instant,
}

type CatalogSlot = Arc<Mutex<Option<CachedCatalog>>>;
static CATALOGS: OnceLock<Mutex<HashMap<String, CatalogSlot>>> = OnceLock::new();

pub(crate) async fn conversation_catalog(
    state: &AppState,
    params: ConversationCatalogParams,
) -> Result<Value, RpcError> {
    let mut scope = resolve_session_scope(
        state,
        SessionScopeParams {
            agent_id: Some(&params.agent_id),
            todo_id: params.todo_id.as_deref(),
            workspace_id: params.workspace_id.as_deref(),
            group_id: params.group_id.as_deref(),
            temporary_workspace: params.temporary_workspace,
            cwd: None,
        },
    )
    .await?;
    if let Some(override_runtime) = params.runtime_override {
        if override_runtime != scope.agent.runtime {
            scope.agent.runtime = override_runtime;
            scope.agent.default_permission_mode = None;
            scope.agent.antigravity_permission_mode = None;
            scope.agent.dsh_permission_mode = None;
            scope.agent.model.clear();
        }
    }
    let runtime = scope.agent.runtime;
    if !is_acp(runtime) && !runtime.capabilities().native_turn_options() {
        return Ok(empty_catalog(
            runtime,
            "unsupported",
            "此运行时不使用 ACP。",
        ));
    }
    if state.runtimes.read().await.iter().any(|rt| rt.kind == runtime && !rt.enabled) {
        return Ok(empty_catalog(runtime, "unavailable", "运行时已停用"));
    }
    let key = catalog_cache_key(state, &scope, runtime)?;
    let slot = {
        let mut entries = CATALOGS.get_or_init(Default::default).lock().await;
        entries.retain(|_, slot| {
            slot.try_lock().ok().is_none_or(|entry| {
                Arc::strong_count(slot) > 1
                    || entry
                        .as_ref()
                        .is_some_and(|item| item.expires > Instant::now())
            })
        });
        entries.entry(key).or_default().clone()
    };
    let state = state.clone();
    // Finish closing the provider and removing the probe directory if the UI disconnects.
    tokio::spawn(async move {
        let mut entry = slot.lock().await;
        if let Some(cached) = entry
            .as_ref()
            .filter(|cached| cached.expires > Instant::now())
        {
            return cached.value.clone();
        }
        let (value, ttl) = match probe_catalog(&state, scope).await {
            Ok(data) => (data, CATALOG_TTL),
            Err(error) => (
                empty_catalog(runtime, "unavailable", &format!("{error:#}")),
                UNAVAILABLE_TTL,
            ),
        };
        *entry = Some(CachedCatalog {
            value: value.clone(),
            expires: Instant::now() + ttl,
        });
        value
    })
    .await
    .map_err(internal)
}

pub(crate) fn catalog_cache_key(
    state: &AppState,
    scope: &SessionScope,
    runtime: RuntimeKind,
) -> Result<String, RpcError> {
    serde_json::to_string(&(
        &state.home,
        &state.codex_source_home,
        agenta_runtime::runtime_install::managed_override(&state.home, runtime),
        (
            &scope.agent.id,
            runtime,
            &scope.agent.model,
            scope.agent.effort,
            scope.agent.skill_isolation,
            &scope.agent.skills,
            scope.agent.updated_at,
            (
                &scope.agent.codex_account_id,
                &scope.agent.permissions.allowed_machines,
            ),
        ),
        (&scope.group_id, &scope.membership_id),
        scope.todo.as_ref().map(|todo| &todo.id),
        &scope.workspace,
        &scope.cwd_override,
    ))
    .map_err(internal)
}

pub(crate) async fn codex_permission_presets(
    state: &AppState,
    session: Option<&Session>,
    draft: SessionScopeParams<'_>,
) -> Result<Vec<CodexPermissionPreset>, RpcError> {
    let mut scope = if let Some(session) = session {
        if !session.runtime.capabilities().native_turn_options()
            || session.status == SessionStatus::Archived
            || crate::space_worker::is_shared_session(&session.id)
        {
            return Ok(Vec::new());
        }
        let mut scope = resolve_session_scope_with_default_group(state, SessionScopeParams {
            agent_id: Some(&session.agent_id),
            group_id: session.group_id.as_deref(),
            workspace_id: session.workspace_id.as_deref(),
            temporary_workspace: Some(session.workspace_id.is_none()),
            ..Default::default()
        }, false).await?;
        scope.cwd_override.clone_from(&session.worktree_path);
        scope.agent.codex_account_id.clone_from(&session.codex_account_id);
        scope
    } else {
        resolve_session_scope(state, draft).await?
    };
    scope.agent.runtime = agenta_runtime::adapter::PRESET_PROVIDER;
    let state = state.clone();
    // Keep probe cleanup running if the draft or requested session is closed.
    tokio::spawn(async move {
        match probe_catalog(&state, scope).await {
            Ok(catalog) => serde_json::from_value(catalog["permissionPresets"].clone()).map_err(internal),
            Err(error) => {
                tracing::debug!(%error, "Codex permission profiles unavailable");
                Ok(Vec::new())
            }
        }
    })
    .await
    .map_err(internal)?
}

fn empty_catalog(runtime: RuntimeKind, status: &str, detail: &str) -> Value {
    json!({
        "runtime": runtime, "status": status, "detail": detail,
        "modelChoices": [], "modelChoiceId": null, "options": [], "commands": null,
    })
}

async fn probe_catalog(state: &AppState, scope: SessionScope) -> Result<Value> {
    let session_id = uuid::Uuid::new_v4().to_string();
    let parent = state.home.join("runtimes/conversation-probes");
    tokio::fs::create_dir_all(&parent).await?;
    let dir = parent.join(&session_id);
    let mut builder = tokio::fs::DirBuilder::new();
    #[cfg(unix)]
    builder.mode(0o700);
    builder.create(&dir).await?;
    let runtime = scope.agent.runtime;
    let runtime_env = state.runtime_env_for(runtime).await;
    let result: Result<Value> = async {
        let dir = tokio::fs::canonicalize(&dir).await?;
        let cwd = probe_cwd(&scope, &dir).await?;
        let codex_source_home = crate::rpc::codex_accounts::source_home(
            state,
            scope
                .agent
                .codex_account_id
                .as_deref()
                .filter(|_| runtime.capabilities().isolated_account()),
        )
        .await
        .map_err(|error| anyhow!(error.message))?;
        let ctx = RuntimeContext {
            session_id,
            agent: scope.agent,
            kickoff: None,
            workspace: scope.workspace,
            cwd: cwd.to_string_lossy().into_owned(),
            // A capability probe never sends a turn, so the reviewer is moot.
            approval_reviewer: Default::default(),
            codex_source_home,
            agenta_home: state.home.clone(),
            // A catalog probe must not spawn the Agent tools server.
            mcp: None,
            resume_session_id: None,
            history_context: None,
            context_notes: None,
            send_initial_prompt: false,
            initial_prompt: None,
            initial_attachments: Vec::new(),
            require_acp_model: false,
            acp_options: Vec::new(),
            internal_review: false,
            initial_permission_mode: None,
            codex_options: None,
            effort_override: None,
            permission_mode: None,
            runtime_env: runtime_env.clone(),
        };
        if runtime.capabilities().native_turn_options() {
            let presets = tokio::time::timeout(PROBE_TIMEOUT, agenta_runtime::codex::probe_permission_presets(&ctx, &dir))
                .await??;
            let mut catalog = empty_catalog(runtime, "ready", "");
            catalog["permissionPresets"] = json!(presets);
            catalog["options"] = json!([{
                "id": "permission_preset", "category": "mode", "name": "权限模式",
                "currentValue": null,
                "choices": agenta_runtime::codex::native_permission_choices(&presets),
            }]);
            return Ok(catalog);
        }
        let mut data = acp::conversation_catalog(&ctx, &dir, PROBE_TIMEOUT).await?;
        data.insert("runtime".into(), json!(runtime));
        data.insert("status".into(), json!("ready"));
        Ok(Value::Object(data))
    }
    .await;
    if let Err(error) = tokio::fs::remove_dir_all(&dir).await {
        tracing::warn!(%error, probe = %dir.display(), "could not remove provider probe directory");
    }
    match result {
        Ok(data) => Ok(data),
        Err(error) => {
            let settings = state.store.settings(&state.home.to_string_lossy()).await?;
            let cfg = settings.runtime_config.get(runtime.as_str()).cloned().unwrap_or_default();
            Err(anyhow!(agenta_runtime::runtime_env::redact_diagnostic(&format!("{error:#}"), &runtime_env, &cfg)))
        }
    }
}

async fn probe_cwd(scope: &SessionScope, dir: &Path) -> Result<PathBuf> {
    if let Some(cwd) = &scope.cwd_override {
        return Ok(tokio::fs::canonicalize(cwd).await?);
    }
    let scratch = dir.join("workspace");
    let Some(workspace) = &scope.workspace else {
        tokio::fs::create_dir(&scratch).await?;
        return Ok(scratch);
    };
    let root = tokio::fs::canonicalize(&workspace.path)
        .await
        .context("无法读取工作区目录")?;
    if workspace.kind != WorkspaceKind::Repo || scope.todo.is_none() {
        return Ok(root);
    }
    // A Todo runs from its base commit. A private checkout reads that same tree
    // without creating a branch or worktree registration in the source repository.
    let base = format!(
        "{}^{{commit}}",
        workspace.default_branch.as_deref().unwrap_or("HEAD")
    );
    let commit = git(&root, ["rev-parse", "--verify", "--end-of-options", &base]).await?;
    git(
        dir,
        [
            OsString::from("clone"),
            "--quiet".into(),
            "--local".into(),
            "--shared".into(),
            "--no-checkout".into(),
            "--".into(),
            root.into_os_string(),
            scratch.clone().into_os_string(),
        ],
    )
    .await?;
    git(
        &scratch,
        ["checkout", "--quiet", "--detach", commit.trim(), "--"],
    )
    .await?;
    Ok(scratch)
}

async fn git(cwd: &Path, args: impl IntoIterator<Item = impl AsRef<OsStr>>) -> Result<String> {
    let mut command = tokio::process::Command::new("git");
    command
        .args(["-c", "core.hooksPath=/dev/null"])
        .args(args)
        .current_dir(cwd)
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .env("GIT_LFS_SKIP_SMUDGE", "1")
        .stdin(Stdio::null())
        .kill_on_drop(true);
    let result = tokio::time::timeout(Duration::from_secs(10), command.output())
        .await
        .context("准备 ACP 预览目录超时")??;
    if !result.status.success() {
        return Err(anyhow!(
            "准备 ACP 预览目录失败：{}",
            String::from_utf8_lossy(&result.stderr).trim()
        ));
    }
    Ok(String::from_utf8(result.stdout)?)
}

fn is_acp(runtime: RuntimeKind) -> bool {
    runtime.capabilities().acp_options()
}

pub(crate) const NATIVE_FULL_ACCESS: &str = "native-full-access";

fn normalized_mode_value(value: &str) -> String {
    value
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

fn is_known_non_mode_config_id(config_id: &str) -> bool {
    matches!(
        config_id,
        "model" | "thought_level" | "effort" | "reasoning_effort"
    )
}

pub(crate) fn looks_like_other_mode(selection: &AcpOptionSelection) -> bool {
    if selection.config_id == "mode" {
        return true;
    }
    if is_known_non_mode_config_id(&selection.config_id) {
        return false;
    }
    let config_id = selection.config_id.to_ascii_lowercase();
    let value = normalized_mode_value(&selection.value);
    config_id.contains("mode")
        || config_id.contains("permission")
        || matches!(
            value.as_str(),
            "acceptedits"
                | "autoacceptedits"
                | "auto"
                | "approveforme"
                | "fullaccess"
                | "nativefullaccess"
                | "dangerouslyskippermissions"
                | "bypasspermissions"
        )
}

pub(crate) fn has_authorized_launch_mode(
    options: Option<&[AcpOptionSelection]>,
) -> bool {
    options.is_some_and(|options| {
        options
            .iter()
            .filter(|selection| selection.value == NATIVE_FULL_ACCESS)
            .count()
            == 1
            && options.iter().any(|selection| {
                selection.config_id == "mode" && selection.value == NATIVE_FULL_ACCESS
            })
            && options
                .iter()
                .all(|selection| selection.value == NATIVE_FULL_ACCESS || !looks_like_other_mode(selection))
    })
}

pub(crate) fn strip_launch_mode_options(
    options: Option<Vec<AcpOptionSelection>>,
) -> Option<Vec<AcpOptionSelection>> {
    let filtered: Vec<_> = options
        .unwrap_or_default()
        .into_iter()
        .filter(|selection| selection.value != NATIVE_FULL_ACCESS
            && !(selection.config_id == acp::DSH_LAUNCH_PERMISSION && !matches!(selection.value.as_str(), "read-only" | "workspace-write")))
        .collect();
    (!filtered.is_empty()).then_some(filtered)
}

pub(crate) fn sanitize_acp_options(
    options: Option<Vec<AcpOptionSelection>>,
) -> Option<Vec<AcpOptionSelection>> {
    let options = options.unwrap_or_default();
    if !options
        .iter()
        .any(|selection| selection.value == NATIVE_FULL_ACCESS)
    {
        return (!options.is_empty()).then_some(options);
    }
    let authorized = has_authorized_launch_mode(Some(&options));
    let filtered: Vec<_> = options
        .into_iter()
        .filter(|selection| selection.value != NATIVE_FULL_ACCESS || authorized)
        .collect();
    (!filtered.is_empty()).then_some(filtered)
}

pub(crate) fn validate_initial_acp_options(
    agent: &Agent,
    shared: bool,
    options: Option<&[AcpOptionSelection]>,
) -> Result<(), RpcError> {
    let Some(options) = options else {
        return Ok(());
    };
    if let Some(selection) = options
        .iter()
        .find(|s| s.config_id == acp::DSH_LAUNCH_PERMISSION)
    {
        if agent.runtime.capabilities().permission_preset != agenta_protocol::PermissionPreset::Dsh
            || shared
            || selection.value.trim().is_empty()
        {
            return Err(invalid_params("无效的 DeepSeek Harness 会话启动权限"));
        }
        if options.iter().filter(|s| looks_like_other_mode(s)).count() != 1 {
            return Err(invalid_params("DeepSeek Harness 只能选择一种启动权限"));
        }
    }
    let launch_selections: Vec<_> = options
        .iter()
        .filter(|selection| selection.value == NATIVE_FULL_ACCESS)
        .collect();
    if launch_selections.is_empty() {
        return Ok(());
    }
    if agent.runtime.capabilities().permission_preset
        != agenta_protocol::PermissionPreset::Antigravity
        || shared
    {
        return Err(invalid_params("原生完全访问仅适用于个人 Antigravity 会话"));
    }
    if launch_selections.len() != 1
        || launch_selections[0].config_id != "mode"
        || options
            .iter()
            .any(|selection| selection.value != NATIVE_FULL_ACCESS && looks_like_other_mode(selection))
    {
        return Err(invalid_params("原生完全访问只能作为唯一的 mode 选项选择"));
    }
    Ok(())
}

#[derive(Default)]
struct AcpComposerSnapshot {
    options: Vec<Value>,
    permission_mode: Option<String>,
    permission_mode_config_id: Option<String>,
}

enum AcpOptionClass<'a> {
    Mode { option: Option<&'a Value> },
    Other,
}

async fn latest_acp_composer_snapshot(
    state: &AppState,
    session_id: &str,
) -> Result<AcpComposerSnapshot, RpcError> {
    let events = state
        .store
        .list_events(session_id, None)
        .await
        .map_err(internal)?;
    let mut snapshot = AcpComposerSnapshot::default();
    let mut options_seen = false;
    let mut mode_seen = false;
    let mut config_id_seen = false;
    for event in events.iter().rev() {
        let Some(composer) = event.data.as_ref().and_then(|data| data.get("composer")) else {
            continue;
        };
        if !options_seen {
            if let Some(options) = composer.get("options") {
                snapshot.options = options.as_array().cloned().unwrap_or_default();
                options_seen = true;
            }
        }
        if !mode_seen {
            if let Some(mode) = composer.get("permissionMode") {
                snapshot.permission_mode = mode.as_str().map(str::to_owned);
                mode_seen = true;
            }
        }
        if !config_id_seen {
            if let Some(config_id) = composer.get("permissionModeConfigId") {
                snapshot.permission_mode_config_id = config_id.as_str().map(str::to_owned);
                config_id_seen = true;
            }
        }
        if options_seen && mode_seen && config_id_seen {
            break;
        }
    }
    Ok(snapshot)
}

fn classify_acp_option<'a>(
    snapshot: &'a AcpComposerSnapshot,
    config_id: &str,
) -> Option<AcpOptionClass<'a>> {
    if let Some(option) = snapshot
        .options
        .iter()
        .find(|option| option["id"].as_str() == Some(config_id))
    {
        return Some(if option["category"].as_str() == Some("mode") {
            AcpOptionClass::Mode { option: Some(option) }
        } else {
            AcpOptionClass::Other
        });
    }
    if snapshot.permission_mode_config_id.as_deref() == Some(config_id) {
        return Some(AcpOptionClass::Mode { option: None });
    }
    if snapshot.permission_mode_config_id.is_none()
        && snapshot.permission_mode.is_some()
        && config_id == "mode"
    {
        return Some(AcpOptionClass::Mode { option: None });
    }
    None
}

fn option_has_choice(option: &Value, value: &str) -> bool {
    option["choices"].as_array().is_some_and(|choices| {
        choices
            .iter()
            .any(|choice| choice["value"].as_str() == Some(value))
    })
}

pub(crate) async fn check_steer_permissions(state: &AppState, session: &Session) -> Result<(), RpcError> {
    if session.runtime.capabilities().acp_options() {
        validate_acp_scope(state, session).await?;
    }
    Ok(())
}

pub(crate) async fn validate_acp_scope(
    state: &AppState,
    session: &Session,
) -> Result<(), RpcError> {
    if let Some(group_id) = session.group_id.as_deref() {
        let group = state
            .store
            .active_group(group_id)
            .await
            .map_err(internal)?
            .ok_or_else(|| conflict("会话的小组已不存在"))?;
        if session
            .workspace_id
            .as_deref()
            .is_some_and(|id| !group.allows_workspace(id))
        {
            return Err(conflict("小组无权访问此工作区"));
        }
    }
    crate::rpc::recovery_agent(
        &state.store,
        &session.agent_id,
        session.group_id.as_deref(),
    )
    .await?;
    Ok(())
}

fn push_unique_selection(
    selections: &mut Vec<AcpOptionSelection>,
    selection: &AcpOptionSelection,
) {
    if !selections
        .iter()
        .any(|existing| existing.config_id == selection.config_id)
    {
        selections.push(selection.clone());
    }
}

fn merge_confirmed_acp_selections(
    previous: &[AcpOptionSelection],
    confirmed: &[AcpOptionSelection],
    changed_config_id: &str,
    changed_is_mode: bool,
) -> Vec<AcpOptionSelection> {
    let mut merged = Vec::new();
    for selection in previous {
        if selection.value == NATIVE_FULL_ACCESS {
            push_unique_selection(&mut merged, selection);
            continue;
        }
        if changed_is_mode && selection.config_id == "mode" && changed_config_id != "mode" {
            continue;
        }
        let updated = confirmed.iter().find(|candidate| {
            candidate.config_id == selection.config_id
                && candidate.value != NATIVE_FULL_ACCESS
        });
        match updated {
            Some(candidate) => push_unique_selection(&mut merged, candidate),
            None => push_unique_selection(&mut merged, selection),
        }
    }
    if let Some(changed) = confirmed.iter().find(|candidate| {
        candidate.config_id == changed_config_id && candidate.value != NATIVE_FULL_ACCESS
    }) {
        push_unique_selection(&mut merged, changed);
    }
    merged
}

fn apply_stopped_mode_selection(
    previous: &[AcpOptionSelection],
    config_id: &str,
    value: &str,
) -> Vec<AcpOptionSelection> {
    let mut selections: Vec<_> = previous
        .iter()
        .filter(|selection| selection.config_id != "mode" && selection.config_id != config_id)
        .cloned()
        .collect();
    selections.push(AcpOptionSelection {
        config_id: config_id.to_owned(),
        value: value.to_owned(),
    });
    selections
}

fn has_any_launch_mode(options: Option<&[AcpOptionSelection]>) -> bool {
    options.is_some_and(|options| {
        options
            .iter()
            .any(|selection| selection.value == NATIVE_FULL_ACCESS)
    })
}

fn real_native_session_id(session: &Session) -> Option<&str> {
    session
        .native_session_id
        .as_deref()
        .filter(|id| !id.trim().is_empty())
}

fn mode_selector_offers_ordinary_full_access(option: &Value) -> bool {
    let is_full_access = |value: &Value| {
        value
            .as_str()
            .is_some_and(acp::is_unrestricted_mode)
    };
    is_full_access(&option["currentValue"])
        || option["choices"]
            .as_array()
            .is_some_and(|choices| choices.iter().any(|choice| is_full_access(&choice["value"])))
}

fn reported_mode_selector(snapshot: &AcpComposerSnapshot) -> Result<&Value, RpcError> {
    if snapshot
        .permission_mode_config_id
        .as_deref()
        .is_some_and(|config_id| config_id != "mode")
    {
        return Err(conflict(
            "当前会话的权限模式选择器不是 mode，无法切换启动权限",
        ));
    }
    if snapshot.options.iter().any(|option| {
        option["category"].as_str() == Some("mode") && option["id"].as_str() != Some("mode")
    }) {
        return Err(conflict(
            "当前会话的权限模式选择器不是 mode，无法切换启动权限",
        ));
    }
    let option = snapshot
        .options
        .iter()
        .find(|option| option["id"].as_str() == Some("mode"))
        .ok_or_else(|| conflict("会话尚未报告真实的 mode 权限模式选择器，无法切换启动权限"))?;
    if option["category"].as_str() != Some("mode") {
        return Err(conflict("mode 不是权限模式选择器，无法切换启动权限"));
    }
    if !option["choices"].is_array() {
        return Err(conflict(
            "会话尚未报告真实的 mode 权限模式选择器，无法切换启动权限",
        ));
    }
    Ok(option)
}

fn launch_switch_options(
    previous: Option<&[AcpOptionSelection]>,
    target_mode: &str,
) -> Vec<AcpOptionSelection> {
    // Native launch-time full access must be the only mode-like selection;
    // keep the session's other composer options intact.
    let mut options = Vec::new();
    for selection in previous.unwrap_or_default() {
        if selection.config_id == "mode"
            || selection.value == NATIVE_FULL_ACCESS
            || looks_like_other_mode(selection)
        {
            continue;
        }
        push_unique_selection(&mut options, selection);
    }
    options.push(AcpOptionSelection {
        config_id: "mode".into(),
        value: target_mode.to_owned(),
    });
    options
}

async fn permission_switch_context(
    state: &AppState,
    session: &Session,
    native_id: &str,
    options: Vec<AcpOptionSelection>,
) -> Result<RuntimeContext, RpcError> {
    let mut ctx = crate::rpc::runtime_recovery_context(state, session).await?;
    // A permission switch only attaches the original native conversation and
    // must never replay a user, Todo, or memory prompt.
    ctx.resume_session_id = Some(native_id.to_owned());
    ctx.send_initial_prompt = false;
    ctx.initial_prompt = None;
    ctx.initial_attachments.clear();
    ctx.require_acp_model = false;
    ctx.context_notes = None;
    ctx.history_context = None;
    ctx.acp_options = options;
    Ok(ctx)
}

async fn ensure_idle_for_permission_change(state: &AppState, session: &Session) -> Result<(), RpcError> {
    if !matches!(
        session.status,
        SessionStatus::WaitingInput | SessionStatus::Interrupted | SessionStatus::Failed
    ) {
        return Err(conflict(
            "请先结束当前回合并处理待审批或提问后再切换权限模式",
        ));
    }
    if session.pending_approval.is_some()
        || state
            .runtime_manager
            .has_pending_approval(&session.id)
            .await
        || state.runtime_manager.awaits_user_input(&session.id).await
    {
        return Err(conflict("请先处理当前审批或提问后再切换权限模式"));
    }
    crate::conversation_queue::ensure_no_delivery(state, &session.id).await?;
    Ok(())
}

async fn ensure_no_pending_question(state: &AppState, session: &Session) -> Result<(), RpcError> {
    if crate::conversation_interaction::find_unresolved_prompt_question(&state.store, &session.id)
        .await
        .map_err(internal)?
        .is_some()
    {
        return Err(conflict("请先回答当前提问后再切换权限模式"));
    }
    Ok(())
}

async fn validate_antigravity_switch_state(
    state: &AppState,
    session: &Session,
    native_id: &str,
    entering: bool,
    target_mode: &str,
) -> Result<(), RpcError> {
    if session.status == SessionStatus::Archived {
        return Err(conflict("会话已归档"));
    }
    if session.runtime.capabilities().permission_preset
        != agenta_protocol::PermissionPreset::Antigravity
    {
        return Err(conflict("原生完全访问切换仅适用于 Antigravity 会话"));
    }
    if crate::space_worker::is_shared_session(&session.id) {
        return Err(conflict("共享会话不支持切换原生完全访问"));
    }
    if real_native_session_id(session).unwrap_or_default() != native_id {
        return Err(conflict("原生会话已变更，请重试"));
    }
    ensure_idle_for_permission_change(state, session).await?;
    validate_acp_scope(state, session).await?;
    if target_mode.trim().is_empty() {
        return Err(invalid_params("权限模式不能为空"));
    }
    if entering {
        if has_authorized_launch_mode(session.acp_options.as_deref()) {
            return Err(conflict("当前会话已处于原生完全访问"));
        }
        if has_any_launch_mode(session.acp_options.as_deref()) {
            return Err(conflict(
                "会话的启动型完全访问记录无效，无法通过会话配置修改",
            ));
        }
    } else if !has_authorized_launch_mode(session.acp_options.as_deref())
        && state.runtime_manager.is_running(&session.id).await
    {
        return Err(conflict("当前会话没有合法的启动型完全访问，无法退出"));
    }
    Ok(())
}

async fn validate_antigravity_switch_locked(
    state: &AppState,
    session: &Session,
    native_id: &str,
    entering: bool,
    target_mode: &str,
) -> Result<(), RpcError> {
    validate_antigravity_switch_state(state, session, native_id, entering, target_mode).await?;
    // Both checks read the full session history; run them once under the lock
    // instead of repeating them during precheck and commit.
    ensure_no_pending_question(state, session).await?;
    if !state.runtime_manager.is_running(&session.id).await {
        // A stopped provider may have no selector until the next wake-up.
        let snapshot = latest_acp_composer_snapshot(state, &session.id).await?;
        if snapshot.options.iter().any(|o| o["category"] == "mode" && o["id"] != "mode") {
            return Err(conflict("会话尚未报告该 ACP 配置选项，无法校验所选值"));
        }
        return Ok(());
    }
    let snapshot = latest_acp_composer_snapshot(state, &session.id).await?;
    let mode_option = reported_mode_selector(&snapshot)?;
    if entering {
        if mode_selector_offers_ordinary_full_access(mode_option) {
            return Err(conflict(
                "当前会话的 mode 选择器已提供普通 full-access，不支持切换启动型完全访问",
            ));
        }
    } else if !option_has_choice(mode_option, target_mode) {
        return Err(conflict("此会话不支持所选权限模式"));
    }
    Ok(())
}

async fn configure_antigravity_permission_switch(
    state: &AppState,
    previous: Session,
    entering: bool,
    target_mode: String,
) -> Result<Session, RpcError> {
    // A switch starts a fresh runtime on the original native conversation.
    // Hold acp_model_updates across the wait, release session_updates while
    // the provider attaches, then commit the saved mode and startup events.
    let native_id = match real_native_session_id(&previous) {
        Some(id) => id.to_owned(),
        None if !entering && !has_any_launch_mode(previous.acp_options.as_deref())
            && !state.runtime_manager.is_running(&previous.id).await => String::new(),
        None => return Err(conflict("当前会话没有可恢复的原生会话，无法切换原生完全访问")),
    };
    if entering {
        validate_antigravity_switch_state(state, &previous, &native_id, entering, &target_mode)
            .await?;
        let options = launch_switch_options(previous.acp_options.as_deref(), &target_mode);
        if !has_authorized_launch_mode(Some(&options)) {
            return Err(conflict("无法构建原生完全访问启动配置"));
        }
        // Probe provider support before taking session_updates; the manager
        // wait below can take tens of seconds.
        let ctx = permission_switch_context(state, &previous, &native_id, options).await?;
        if !agenta_runtime::acp::antigravity_launch_access_supported(&ctx).await {
            return Err(conflict(
                "当前 Antigravity 运行时不支持原生完全访问启动参数，无法切换",
            ));
        }
    }

    let update = state.session_updates.for_session(&previous.id).await;
    let session = state
        .store
        .get_session(&previous.id)
        .await
        .map_err(internal)?
        .ok_or_else(|| not_found("会话不存在"))?;
    validate_antigravity_switch_locked(state, &session, &native_id, entering, &target_mode).await?;
    let options = launch_switch_options(session.acp_options.as_deref(), &target_mode);
    if entering && !has_authorized_launch_mode(Some(&options)) {
        return Err(conflict("无法构建原生完全访问启动配置"));
    }
    if !state.runtime_manager.is_running(&session.id).await {
        let mut session = session;
        session.acp_options = Some(options);
        let mut event = SessionEvent::new(&session.id, 0, SessionEventKind::Status);
        event.data = Some(json!({"composer": {
            "permissionMode": target_mode, "permissionModeConfigId": "mode",
        }}));
        state.store.append_event(&mut event).await.map_err(internal)?;
        session.event_count += 1;
        session.last_event_at = Some(event.created_at);
        session.updated_at = Utc::now();
        state.store.save_session(&session).await.map_err(internal)?;
        state.broadcast(ServerEvent::SessionEvent { event });
        state.broadcast(ServerEvent::SessionUpserted { session: session.clone() });
        return Ok(session);
    }
    let ctx = permission_switch_context(state, &session, &native_id, options).await?;
    if state.runtime_manager.is_running(&session.id).await
        && !state
            .runtime_manager
            .hibernate_if_idle(&session.id, Some(native_id.clone()))
            .await
    {
        return Err(conflict("会话正忙，无法切换权限模式"));
    }
    let mut switch = state
        .runtime_manager
        .start_permission_switch(ctx, target_mode.clone())
        .await
        .map_err(conflict)?;
    drop(update);

    match tokio::time::timeout(PERMISSION_SWITCH_TIMEOUT, switch.wait()).await {
        Ok(Ok(())) => {}
        Ok(Err(error)) => return Err(conflict(format!("切换权限模式失败：{error:#}"))),
        Err(_) => return Err(conflict("切换权限模式超时，请稍后重试")),
    }

    let _update = state.session_updates.for_session(&previous.id).await;
    let mut session = state
        .store
        .get_session(&previous.id)
        .await
        .map_err(internal)?
        .ok_or_else(|| not_found("会话不存在"))?;
    validate_antigravity_switch_state(state, &session, &native_id, entering, &target_mode).await?;
    switch.ensure_current().map_err(conflict)?;
    let options = launch_switch_options(session.acp_options.as_deref(), &target_mode);
    if entering && !has_authorized_launch_mode(Some(&options)) {
        return Err(conflict("无法构建原生完全访问启动配置"));
    }
    let before_switch = session.clone();
    session.acp_options = Some(options);
    session.updated_at = Utc::now();
    state.store.save_session(&session).await.map_err(internal)?;
    // The provider can exit during the database write. Restore the last
    // confirmed selection before releasing session_updates or notifying the UI.
    if let Err(error) = switch.commit() {
        state.store.save_session(&before_switch).await.map_err(internal)?;
        return Err(conflict(error));
    }
    state.broadcast(ServerEvent::SessionUpserted {
        session: session.clone(),
    });
    Ok(session)
}

pub(crate) async fn configure_acp_option(
    state: &AppState,
    params: ConfigureAcpOptionParams,
) -> Result<Session, RpcError> {
    let state = state.clone();
    if params.config_id == acp::DSH_LAUNCH_PERMISSION {
        return Err(conflict("DeepSeek Harness 的启动权限仅能在新建会话时选择"));
    }
    // A disconnected caller should not leave the provider and stored selection out of sync.
    tokio::spawn(async move {
        let _option_update = state.acp_model_updates.lock().await;
        let previous = state
            .store
            .get_session(&params.session_id)
            .await
            .map_err(internal)?
            .ok_or_else(|| not_found("会话不存在"))?;
        if !is_acp(previous.runtime) {
            return Err(conflict("只有 ACP 会话支持此配置"));
        }
        if previous.status == SessionStatus::Archived {
            return Err(conflict("会话已归档"));
        }
        if previous.runtime.capabilities().permission_preset
            == agenta_protocol::PermissionPreset::Antigravity
        {
            if params.value == NATIVE_FULL_ACCESS {
                if params.config_id != "mode" {
                    return Err(conflict("原生完全访问只能通过 mode 选项切换"));
                }
                return configure_antigravity_permission_switch(
                    &state,
                    previous,
                    true,
                    NATIVE_FULL_ACCESS.to_owned(),
                )
                .await;
            }
            if params.config_id == "mode" {
                if has_authorized_launch_mode(previous.acp_options.as_deref())
                    || (!has_any_launch_mode(previous.acp_options.as_deref())
                        && !state.runtime_manager.is_running(&previous.id).await)
                {
                    return configure_antigravity_permission_switch(
                        &state,
                        previous,
                        false,
                        params.value,
                    )
                    .await;
                }
                if has_any_launch_mode(previous.acp_options.as_deref()) {
                    return Err(conflict(
                        "会话的启动型完全访问记录无效，无法通过会话配置修改",
                    ));
                }
            }
        } else if params.value == NATIVE_FULL_ACCESS {
            return Err(conflict("原生完全访问仅适用于 Antigravity 会话"));
        }
        let snapshot = latest_acp_composer_snapshot(&state, &previous.id).await?;
        let classification = classify_acp_option(&snapshot, &params.config_id);
        let is_mode = matches!(classification, Some(AcpOptionClass::Mode { .. }));
        let active = previous.native_session_id.is_some()
            && state.runtime_manager.is_running(&previous.id).await;
        if classification.is_none() {
            return Err(conflict("会话尚未报告该 ACP 配置选项，无法校验所选值"));
        }
        if !active {
            match classification {
                Some(AcpOptionClass::Mode { option: Some(_) }) => {}
                Some(AcpOptionClass::Mode { option: None }) => {
                    return Err(conflict("会话尚未报告该权限模式的实际选项，无法校验所选值"));
                }
                _ => return Err(conflict("ACP 会话当前未运行")),
            }
        }
        if !matches!(
            previous.status,
            SessionStatus::WaitingInput | SessionStatus::Interrupted
        ) && !is_mode
        {
            return Err(conflict("ACP 会话正忙，无法修改配置"));
        }
        if is_mode {
            if has_authorized_launch_mode(previous.acp_options.as_deref()) {
                return Err(conflict("启动型完全访问不能通过会话配置修改"));
            }
            if let Some(AcpOptionClass::Mode { option: Some(option) }) = classification {
                if !option_has_choice(option, &params.value) {
                    return Err(conflict("此会话不支持所选权限模式"));
                }
            }
            validate_acp_scope(&state, &previous).await?;
        }
        let confirmed = if active {
            let confirmed = state
                .runtime_manager
                .configure_acp_option(&previous.id, params.config_id.clone(), params.value.clone())
                .await
                .map_err(conflict)?;
            let model_option = snapshot.options.iter().any(|option| {
                option["id"].as_str() == Some(params.config_id.as_str())
                    && option["category"].as_str() == Some("model")
            });
            let confirmed_value = if model_option {
                confirmed.model_id.as_deref() == Some(params.value.as_str())
            } else {
                confirmed.selections.iter().any(|selection| {
                    selection.config_id == params.config_id && selection.value == params.value
                })
            };
            if !confirmed_value {
                return Err(conflict("运行时未确认所选配置"));
            }
            if is_mode {
                validate_acp_scope(&state, &previous).await?;
            }
            confirmed
        } else {
            let Some(AcpOptionClass::Mode { option: Some(option) }) = classification else {
                return Err(conflict("会话尚未报告该权限模式的实际选项，无法校验所选值"));
            };
            if !option_has_choice(option, &params.value) {
                return Err(conflict("此会话不支持所选权限模式"));
            }
            agenta_runtime::acp::AcpOptionConfirmation {
                model_id: None,
                selections: Vec::new(),
            }
        };

        let _update = state.session_updates.for_session(&previous.id).await;
        let mut session = state
            .store
            .get_session(&previous.id)
            .await
            .map_err(internal)?
            .ok_or_else(|| not_found("会话不存在"))?;
        if session.status == SessionStatus::Archived
            || session.runtime != previous.runtime
            || session.native_session_id != previous.native_session_id
        {
            return Err(conflict("ACP 会话已变更"));
        }
        if !active {
            // An inactive selector is a saved selection for the next connection.
            // Recheck under the session lock in case a turn started during validation.
            if state.runtime_manager.is_running(&session.id).await {
                return Err(conflict("ACP 会话已变更"));
            }
            ensure_idle_for_permission_change(&state, &session).await?;
            ensure_no_pending_question(&state, &session).await?;
        }
        if let Some(model_id) = confirmed.model_id {
            session.model = model_id;
        }
        if crate::conversation_target::is_effort_config_id(&params.config_id) {
            if let Some(selection) = confirmed
                .selections
                .iter()
                .find(|selection| selection.config_id == params.config_id)
            {
                session.reasoning_effort = Some(selection.value.clone());
                session.effort = crate::conversation_target::effort_bucket(
                    &selection.value,
                    session.effort,
                );
            }
        }
        let previous_options = session.acp_options.as_deref().unwrap_or_default();
        let selections = if active {
            merge_confirmed_acp_selections(
                previous_options,
                &confirmed.selections,
                &params.config_id,
                is_mode,
            )
        } else {
            apply_stopped_mode_selection(previous_options, &params.config_id, &params.value)
        };
        let selections = sanitize_acp_options(Some(selections)).unwrap_or_default();
        session.acp_options = (!selections.is_empty()).then_some(selections);
        if !active {
            let mut event = SessionEvent::new(&session.id, 0, SessionEventKind::Status);
            event.data = Some(json!({"composer": {"permissionMode": params.value}}));
            state.store.append_event(&mut event).await.map_err(internal)?;
            session.event_count += 1;
            session.last_event_at = Some(event.created_at);
            state.broadcast(ServerEvent::SessionEvent { event });
        }
        session.updated_at = Utc::now();
        state.store.save_session(&session).await.map_err(internal)?;
        state.broadcast(ServerEvent::SessionUpserted {
            session: session.clone(),
        });
        Ok(session)
    })
    .await
    .map_err(internal)?
}

#[cfg(test)]
mod tests {
    use super::*;
    use agenta_core::service;
    use agenta_protocol::Effort;

    #[test]
    fn dsh_launch_options_accept_dynamic_presets_but_check_provider_and_shared_scope() {
        let mut agent = service::default_agent(RuntimeKind::Dsh, "base", Effort::Medium, "DSH");
        agent.permissions.can_network = true;
        agent.permissions.can_write = true;
        agent.permissions.can_run_commands = true;
        let preset = |value: &str| AcpOptionSelection {
            config_id: acp::DSH_LAUNCH_PERMISSION.into(),
            value: value.into(),
        };
        let full = [preset("danger-full-access")];
        assert!(validate_initial_acp_options(&agent, false, Some(&full)).is_ok());
        assert!(validate_initial_acp_options(&agent, true, Some(&full)).is_err());
        assert!(validate_initial_acp_options(&agent, false, Some(&[preset("future-custom")])).is_ok());
        let duplicate = [preset("read-only"), preset("danger-full-access")];
        assert!(validate_initial_acp_options(&agent, false, Some(&duplicate)).is_err());
        assert!(strip_launch_mode_options(Some(full.to_vec())).is_none());
        agent.permissions.can_network = false;
        assert!(validate_initial_acp_options(&agent, false, Some(&full)).is_ok());
        agent.permissions.can_write = false;
        assert!(validate_initial_acp_options(&agent, false, Some(&[preset("workspace-write")])).is_ok());
        assert!(validate_initial_acp_options(&agent, false, Some(&[preset("read-only")])).is_ok());
        agent.runtime = RuntimeKind::Antigravity;
        assert!(validate_initial_acp_options(&agent, false, Some(&[preset("read-only")])).is_err());
    }

    #[tokio::test]
    async fn todo_probe_checks_out_the_selected_base_without_mutating_source() -> Result<()> {
        let root = std::env::temp_dir().join(format!("agenta-provider-{}", uuid::Uuid::new_v4()));
        let repo = root.join("source repo");
        let probe = root.join("probe");
        tokio::fs::create_dir_all(&repo).await?;
        tokio::fs::create_dir(&probe).await?;
        let result = async {
            git(&repo, ["init", "--quiet", "-b", "base"]).await?;
            let file = repo.join("AGENTS.md");
            tokio::fs::write(&file, "tracked provider config").await?;
            git(&repo, ["add", "--", "AGENTS.md"]).await?;
            git(
                &repo,
                [
                    "-c",
                    "user.name=Agenta Test",
                    "-c",
                    "user.email=test@example.invalid",
                    "-c",
                    "commit.gpgSign=false",
                    "commit",
                    "--quiet",
                    "-m",
                    "Fixture",
                ],
            )
            .await?;
            git(&repo, ["checkout", "--quiet", "-b", "working"]).await?;
            tokio::fs::write(&file, "uncommitted changes").await?;
            let worktrees = git(&repo, ["worktree", "list", "--porcelain"]).await?;

            let scope = SessionScope {
                agent: service::default_agent(RuntimeKind::Dsh, "base", Effort::Medium, "Fixture"),
                todo: Some(Todo::new("Todo fixture")),
                group_id: None,
                inherited_project_group: false,
                membership_id: None,
                workspace: Some(Workspace {
                    id: "repo".into(),
                    name: "Repo".into(),
                    path: repo.to_string_lossy().into_owned(),
                    kind: WorkspaceKind::Repo,
                    git_remote: None,
                    default_branch: Some("base".into()),
                    default_group_id: None,
                    created_at: Utc::now(),
                }),
                cwd_override: None,
                default_checkout_mode: SessionCheckoutMode::Worktree,
            };
            let cwd = probe_cwd(&scope, &probe).await?;
            assert!(cwd.starts_with(&probe));
            assert_eq!(
                tokio::fs::read_to_string(cwd.join("AGENTS.md")).await?,
                "tracked provider config"
            );
            assert_eq!(
                tokio::fs::read_to_string(&file).await?,
                "uncommitted changes"
            );
            assert_eq!(
                git(&repo, ["worktree", "list", "--porcelain"]).await?,
                worktrees
            );
            Ok(())
        }
        .await;
        tokio::fs::remove_dir_all(root).await?;
        result
    }
}
