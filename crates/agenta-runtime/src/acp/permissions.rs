//! Shared ACP permission-mode bounds.

use agenta_protocol::{AgentPermissions, RuntimeKind};
use serde_json::{Map, Value};

pub(super) const MODE_CONFIG_ID: &str = "mode";
pub(super) const RESERVED_NATIVE_FULL_ACCESS: &str = "native-full-access";

pub(super) fn all_permissions_granted(permissions: &AgentPermissions) -> bool {
    permissions.can_write && permissions.can_network && permissions.can_run_commands
}

/// Native ACP mode values are passed through as reported. Only modes whose
/// semantics we know can exceed the Agent's permission ceiling.
pub fn mode_allowed(value: &str, permissions: &AgentPermissions) -> bool {
    check_mode(value, permissions, false)
}

pub fn mode_allowed_for(runtime: RuntimeKind, value: &str, permissions: &AgentPermissions) -> bool {
    check_mode(
        value,
        permissions,
        super::dialects::for_runtime(runtime).edits_require_commands(),
    )
}

fn check_mode(value: &str, permissions: &AgentPermissions, edits_require_commands: bool) -> bool {
    let normalized: String = value
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect();
    match normalized.as_str() {
        "acceptedits" | "autoacceptedits" => {
            permissions.can_write && (!edits_require_commands || permissions.can_run_commands)
        }
        "workspacewrite" => permissions.can_write,
        // Modes that can approve commands, edits, and network access.
        "auto"
        | "approveforme"
        | "fullaccess"
        | "nativefullaccess"
        | "dangerfullaccess"
        | "dangerouslyskippermissions"
        | "bypasspermissions" => all_permissions_granted(permissions),
        // Supervised, read-only, and unknown provider modes stay bounded by
        // the runtime's action-level approvals.
        _ => true,
    }
}

/// Remove the client-reserved launch value from provider-reported mode choices.
pub(super) fn strip_reserved_mode_value(option: &mut Value, reserved: &str) {
    let is_mode = option["category"] == "mode" || option["id"] == MODE_CONFIG_ID;
    if !is_mode {
        return;
    }
    if let Some(choices) = option.get_mut("choices").and_then(Value::as_array_mut) {
        choices.retain(|choice| choice["value"] != reserved);
    }
    if option["currentValue"] == reserved {
        option["currentValue"] = Value::Null;
    }
}

/// Bound catalog mode choices to the Agent's permissions and hide any
/// client-reserved launch values.
pub(super) fn bound_mode_choices(
    runtime: RuntimeKind,
    data: &mut Map<String, Value>,
    permissions: &AgentPermissions,
    reserved: &[&str],
) {
    let Some(options) = data.get_mut("options").and_then(Value::as_array_mut) else {
        return;
    };
    for option in options.iter_mut() {
        if option["category"] != "mode" {
            continue;
        }
        if option["currentValue"]
            .as_str()
            .is_some_and(|value| reserved.contains(&value))
        {
            option["currentValue"] = Value::Null;
        }
        let Some(choices) = option.get_mut("choices").and_then(Value::as_array_mut) else {
            continue;
        };
        choices.retain(|choice| {
            choice["value"].as_str().is_some_and(|value| {
                !reserved.contains(&value) && mode_allowed_for(runtime, value, permissions)
            })
        });
    }
}
