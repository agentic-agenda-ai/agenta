//! DSH ACP pins a sandbox preset to a native session at creation. This is
//! process configuration, never a session/set_config_option or approval reply.
use super::{permissions, AcpLaunch, RuntimeContext};
use agenta_protocol::{AgentPermissions, DshPermissionMode};
use anyhow::{ensure, Result};
use serde_json::{json, Value};
use std::{path::Path, process::Stdio, time::Duration};

pub const DSH_LAUNCH_PERMISSION: &str = "dsh-launch-permission";
const ENV: &str = "DSH_PERMISSION_MODE";
const PRESETS: [(DshPermissionMode, &str); 3] = [
    (DshPermissionMode::ReadOnly, "只读"),
    (DshPermissionMode::WorkspaceWrite, "工作区访问"),
    (DshPermissionMode::DangerFullAccess, "完全访问"),
];

pub fn is_dsh_preset(value: &str) -> bool {
    PRESETS.iter().any(|(mode, _)| mode.as_str() == value)
}

// Check the composed ACP profile, including local overrides. Never log the
// config: it can contain provider credentials. Unknown profiles stay on ACP.
fn profile_presets(config: &str) -> Option<Value> {
    // Other sections contain JS expressions. Read only the native permission
    // plugin, and reuse its table verbatim because --patch replaces config.
    let section = config
        .split("\n- id: ")
        .find_map(|part| part.strip_prefix("permission\n"))?;
    let plugin: Value = serde_yaml::from_str(section).ok()?;
    if plugin["name"] != "@deepseek-ai/dsh-permission-presets" || plugin.get("disabled").is_some() {
        return None;
    }
    let presets = &plugin["config"]["presets"];
    for (mode, _) in PRESETS {
        let value = mode.as_str();
        let policy = if value == "danger-full-access" {
            "never"
        } else {
            "ask"
        };
        if presets[value]["sandbox"] != value || presets[value]["approval"] != policy {
            return None;
        }
    }
    Some(presets.clone())
}

pub(super) async fn profile(launch: &AcpLaunch) -> Option<Value> {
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

async fn default_preset(
    launch: &AcpLaunch,
    permissions: &AgentPermissions,
    agent: Option<DshPermissionMode>,
) -> String {
    let env = |key: &str| {
        launch
            .env
            .iter()
            .rev()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.clone())
    };
    let mut requested = agent
        .map(DshPermissionMode::as_str)
        .filter(|value| is_dsh_preset(value))
        .map(str::to_owned)
        .or_else(|| env(ENV))
        .or_else(|| std::env::var(ENV).ok());
    if requested.is_none() {
        if let Some(home) = env("DSH_HOME") {
            if let Ok(bytes) = tokio::fs::read(Path::new(&home).join("settings.yaml")).await {
                if let Ok(settings) = serde_yaml::from_slice::<Value>(&bytes) {
                    requested = settings["permission"]["defaultPreset"]
                        .as_str()
                        .map(str::to_owned);
                }
            }
        }
    }
    requested
        .filter(|v| is_dsh_preset(v) && permissions::mode_allowed(v, permissions))
        .unwrap_or_else(|| {
            if permissions.can_write {
                "workspace-write"
            } else {
                "read-only"
            }
            .into()
        })
}

pub(super) async fn selector(launch: &AcpLaunch, ctx: &RuntimeContext) -> Value {
    let current = default_preset(
        launch,
        &ctx.agent.permissions,
        ctx.agent.dsh_permission_mode,
    )
    .await;
    let choices: Vec<_> = PRESETS
        .iter()
        .map(|(mode, name)| {
            json!({
                "value": mode.as_str(), "name": name,
            })
        })
        .collect();
    json!({"id": DSH_LAUNCH_PERMISSION, "category": "mode", "name": "权限",
        "currentValue": current, "choices": choices})
}

pub(super) async fn prepare(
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
    if let Some(value) = &selected {
        ensure!(
            is_dsh_preset(value) && permissions::mode_allowed(value, &ctx.agent.permissions),
            "当前 Agent 或小组权限不允许此 DeepSeek Harness 权限模式，未发送消息"
        );
    }
    // Never apply a changed Agent default to an existing native session.
    if ctx.resume_session_id.is_some() {
        return Ok(selected);
    }
    let agent = ctx
        .initial_dsh_permission_mode
        .filter(|mode| is_dsh_preset(mode.as_str()));
    if selected.is_none() && ctx.acp_options.iter().any(|item| item.config_id == "mode") {
        ctx.initial_dsh_permission_mode = None;
        return Ok(None);
    }
    let Some(presets) = profile(launch).await else {
        ensure!(
            selected.is_none() && agent.is_none(),
            "无法确认 DeepSeek Harness 支持所选启动权限，未发送消息。请刷新运行时或检查 ACP 配置"
        );
        return Ok(None);
    };
    let value = match selected {
        Some(value) => value,
        None => default_preset(launch, &ctx.agent.permissions, agent).await,
    };
    // DSH may prefer settings.yaml over the workspace-write environment
    // fallback. Pin the preset in this process without editing shared settings.
    let patch = dir.join("agenta-permission.yml");
    let config = json!([{"id":"permission","config":{"defaultPreset":value,"presets":presets}}]);
    tokio::fs::create_dir_all(dir).await?;
    tokio::fs::write(&patch, serde_json::to_vec(&config)?).await?;
    launch
        .args
        .extend(["--patch".into(), patch.to_string_lossy().into_owned()]);
    ctx.initial_dsh_permission_mode = None;
    launch.env.retain(|(key, _)| key != ENV);
    launch.env.push((ENV.into(), value.clone()));
    Ok(Some(value))
}
