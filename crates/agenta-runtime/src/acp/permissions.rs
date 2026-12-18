//! Native ACP permission-mode bounds and Antigravity's launch-time full access.

use agenta_protocol::{AcpOptionSelection, AgentPermissions, RuntimeKind};
use serde_json::{json, Map, Value};

pub(super) const MODE_CONFIG_ID: &str = "mode";
pub(super) const NATIVE_FULL_ACCESS: &str = "native-full-access";
pub(super) const NATIVE_FULL_ACCESS_FLAG: &str = "--dangerously-skip-permissions";
pub(super) const NATIVE_FULL_ACCESS_NAME: &str = "完全访问";
pub(super) const NATIVE_FULL_ACCESS_DESCRIPTION: &str =
    "以 --dangerously-skip-permissions 启动，会话空闲时可重连原会话切换";

pub(super) fn all_permissions_granted(permissions: &AgentPermissions) -> bool {
    permissions.can_write && permissions.can_network && permissions.can_run_commands
}

/// Native ACP mode values are passed through as reported. Only modes whose
/// semantics we know can exceed the Agent's permission ceiling.
pub fn mode_allowed(value: &str, permissions: &AgentPermissions) -> bool {
    let normalized: String = value
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect();
    match normalized.as_str() {
        // Edit-only auto approval, including Codex-style synonyms.
        "acceptedits" | "autoacceptedits" | "workspacewrite" => permissions.can_write,
        // Modes that can approve commands, edits, and network access.
        "auto" | "approveforme" | "fullaccess" | "nativefullaccess" | "dangerfullaccess"
        | "dangerouslyskippermissions" | "bypasspermissions" => all_permissions_granted(permissions),
        // Supervised, read-only, and unknown provider modes stay bounded by
        // the runtime's action-level approvals.
        _ => true,
    }
}

pub(super) fn wants_native_full_access(selections: &[AcpOptionSelection]) -> bool {
    selections.iter().any(|selection| {
        selection.config_id == MODE_CONFIG_ID && selection.value == NATIVE_FULL_ACCESS
    })
}

/// Remove the client-reserved launch value from provider-reported mode choices.
pub(super) fn strip_reserved_mode_value(option: &mut Value) {
    let is_mode = option["category"] == "mode" || option["id"] == MODE_CONFIG_ID;
    if !is_mode {
        return;
    }
    if let Some(choices) = option.get_mut("choices").and_then(Value::as_array_mut) {
        choices.retain(|choice| choice["value"] != NATIVE_FULL_ACCESS);
    }
    if option["currentValue"] == NATIVE_FULL_ACCESS {
        option["currentValue"] = Value::Null;
    }
}

pub(super) fn should_launch_native_full_access(
    native: bool,
    flag_supported: bool,
    permissions: &AgentPermissions,
    selections: &[AcpOptionSelection],
) -> bool {
    native
        && flag_supported
        && all_permissions_granted(permissions)
        && wants_native_full_access(selections)
}

pub(super) fn help_advertises_native_full_access(help: &str) -> bool {
    help.lines().any(|line| {
        let trimmed = line.trim_start();
        trimmed == NATIVE_FULL_ACCESS_FLAG
            || trimmed.starts_with(&format!("{NATIVE_FULL_ACCESS_FLAG} "))
            || trimmed.starts_with(&format!("{NATIVE_FULL_ACCESS_FLAG}\t"))
    })
}

/// Bound the catalog's native mode choices by the Agent's permissions and
/// expose the launch-time full-access value only under the real `mode` id.
pub(super) fn catalog_mode_choices(
    data: &mut Map<String, Value>,
    runtime: RuntimeKind,
    permissions: &AgentPermissions,
    offer_native_full_access: bool,
) {
    let Some(options) = data.get_mut("options").and_then(Value::as_array_mut) else {
        return;
    };
    for option in options.iter_mut() {
        if option["category"] != "mode" {
            continue;
        }
        let config_id = option["id"].as_str().unwrap_or_default().to_owned();
        if option["currentValue"] == NATIVE_FULL_ACCESS {
            option["currentValue"] = Value::Null;
        }
        let Some(choices) = option.get_mut("choices").and_then(Value::as_array_mut) else {
            continue;
        };
        // The launch-argument value is reserved for the client. Never surface
        // a provider-reported copy, and never offer it outside the real `mode`
        // selector after the native flag has been confirmed.
        choices.retain(|choice| choice["value"] != NATIVE_FULL_ACCESS);
        let has_native_full_access = choices
            .iter()
            .any(|choice| choice["value"] == "full-access");
        choices.retain(|choice| {
            choice["value"]
                .as_str()
                .is_some_and(|value| mode_allowed(value, permissions))
        });
        if runtime == RuntimeKind::Antigravity
            && config_id == MODE_CONFIG_ID
            && offer_native_full_access
            && all_permissions_granted(permissions)
            && !has_native_full_access
        {
            choices.push(json!({
                "value": NATIVE_FULL_ACCESS,
                "name": NATIVE_FULL_ACCESS_NAME,
                "description": NATIVE_FULL_ACCESS_DESCRIPTION
            }));
        }
    }
}
