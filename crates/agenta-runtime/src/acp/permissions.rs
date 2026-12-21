//! ACP values are opaque. Classification is only for risk hints and avoiding
//! duplicate launch options, never for granting or filtering permissions.
use serde_json::{Map, Value};

pub(super) const MODE_CONFIG_ID: &str = "mode";
pub(super) const RESERVED_NATIVE_FULL_ACCESS: &str = "native-full-access";

pub fn is_unrestricted_mode(value: &str) -> bool {
    let normalized: String = value.chars().filter(char::is_ascii_alphanumeric)
        .map(|c| c.to_ascii_lowercase()).collect();
    matches!(normalized.as_str(), "fullaccess" | "turbo" | "bypasspermissions"
        | "dangerfullaccess" | "dangerouslyskippermissions" | "alwaysproceed")
}

fn remove_reserved(items: &mut Value, reserved: &str) {
    if let Some(choices) = items.as_array_mut() {
        choices.retain(|choice| choice["value"] != reserved && choice["id"] != reserved);
        for choice in choices {
            if let Some(children) = choice.get_mut("options") {
                remove_reserved(children, reserved);
            }
        }
    }
}

pub(super) fn strip_reserved_mode_value(option: &mut Value, reserved: &str) {
    if option["category"] != "mode" && option["id"] != MODE_CONFIG_ID {
        return;
    }
    for key in ["choices", "options"] {
        if let Some(items) = option.get_mut(key) {
            remove_reserved(items, reserved);
        }
    }
    if option["currentValue"] == reserved {
        option["currentValue"] = Value::Null;
    }
}

pub(super) fn strip_reserved_modes(data: &mut Map<String, Value>) {
    if let Some(options) = data.get_mut("options").and_then(Value::as_array_mut) {
        for option in options {
            strip_reserved_mode_value(option, RESERVED_NATIVE_FULL_ACCESS);
        }
    }
}
