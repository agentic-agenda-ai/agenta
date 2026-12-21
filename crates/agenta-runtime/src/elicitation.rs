//! Shared parsing, validation, and response building for interactive
//! elicitation requests (Codex `mcpServer/elicitation/request` and ACP
//! `elicitation/create`).
//!
//! The module intentionally keeps schema support flat. Anything that needs a
//! nested object or a constraint we cannot validate is surfaced as
//! `ElicitationMode::Unsupported` so the UI can only offer decline/cancel.

use std::collections::HashSet;

use agenta_protocol::{
    ApprovalElicitation, ApprovalOption, ElicitationField, ElicitationFieldKind,
    ElicitationFieldOption, ElicitationMode,
};
use serde_json::{Map, Number, Value};

/// Parse a Codex `mcpServer/elicitation/request` params object.
pub fn from_codex(params: &Value) -> ApprovalElicitation {
    let server_name = params
        .get("serverName")
        .and_then(Value::as_str)
        .map(ToString::to_string);
    let raw_mode = params
        .get("mode")
        .and_then(Value::as_str)
        .map(ToString::to_string);
    parse(params, server_name, raw_mode)
}

/// Parse an ACP `elicitation/create` params object. ACP omits `mode` for
/// ordinary form elicitations, so a present `requestedSchema` implies form.
pub fn from_acp(params: &Value) -> ApprovalElicitation {
    let server_name = params
        .get("serverName")
        .and_then(Value::as_str)
        .map(ToString::to_string);
    let raw_mode = params
        .get("mode")
        .and_then(Value::as_str)
        .map(ToString::to_string);
    parse(params, server_name, raw_mode)
}

/// An agent tool asking its own question (Claude `AskUserQuestion`) carries a
/// `toolCallId` and no MCP `serverName`.
pub fn is_agent_question(params: &Value) -> bool {
    params
        .get("toolCallId")
        .and_then(Value::as_str)
        .is_some_and(|id| !id.trim().is_empty())
        && params
            .get("serverName")
            .and_then(Value::as_str)
            .is_none_or(|name| name.trim().is_empty())
}

fn parse(
    params: &Value,
    server_name: Option<String>,
    raw_mode: Option<String>,
) -> ApprovalElicitation {
    let has_schema = params.get("requestedSchema").is_some();
    let has_url = params.get("url").and_then(Value::as_str).is_some();
    let mode = match raw_mode.as_deref() {
        Some("form") | Some("openai/form") | Some("openaiForm") => ElicitationMode::Form,
        Some("url") => ElicitationMode::Url,
        Some("") | None => {
            if !has_schema && has_url {
                ElicitationMode::Url
            } else {
                ElicitationMode::Form
            }
        }
        Some(_) => ElicitationMode::Unsupported,
    };

    match mode {
        ElicitationMode::Form => match parse_schema(params.get("requestedSchema")) {
            Ok(fields) => ApprovalElicitation {
                mode,
                server_name,
                raw_mode,
                url: None,
                fields,
                unsupported_reason: None,
            },
            Err(reason) => unsupported(server_name, raw_mode, reason),
        },
        ElicitationMode::Url => {
            let url = params.get("url").and_then(Value::as_str);
            match url {
                Some(url) if valid_http_url(url) => ApprovalElicitation {
                    mode,
                    server_name,
                    raw_mode,
                    url: Some(url.to_string()),
                    fields: Vec::new(),
                    unsupported_reason: None,
                },
                _ => unsupported(
                    server_name,
                    raw_mode,
                    "URL 模式的授权链接无效，仅支持 http/https 链接".to_string(),
                ),
            }
        }
        ElicitationMode::Unsupported => {
            let label = raw_mode.clone().unwrap_or_else(|| "<missing>".to_string());
            unsupported(server_name, raw_mode, format!("不支持的表单模式：{label}"))
        }
    }
}

fn unsupported(
    server_name: Option<String>,
    raw_mode: Option<String>,
    reason: String,
) -> ApprovalElicitation {
    ApprovalElicitation {
        mode: ElicitationMode::Unsupported,
        server_name,
        raw_mode,
        url: None,
        fields: Vec::new(),
        unsupported_reason: Some(reason),
    }
}

fn valid_http_url(url: &str) -> bool {
    url::Url::parse(url)
        .map(|parsed| matches!(parsed.scheme(), "http" | "https") && parsed.host_str().is_some())
        .unwrap_or(false)
}

/// Host + path only. Query strings and fragments may carry tokens, so they are
/// never logged.
pub fn sanitized_url(url: &str) -> String {
    match url::Url::parse(url) {
        Ok(parsed) => {
            let host = parsed.host_str().unwrap_or("");
            format!("{host}{}", parsed.path())
        }
        Err(_) => "<invalid>".to_string(),
    }
}

fn parse_schema(schema: Option<&Value>) -> Result<Vec<ElicitationField>, String> {
    let Some(schema) = schema else {
        return Ok(Vec::new());
    };
    let Some(schema) = schema.as_object() else {
        return Err("requestedSchema 必须是对象".to_string());
    };
    let properties = match schema.get("properties") {
        None | Some(Value::Null) => return Ok(Vec::new()),
        Some(Value::Object(properties)) => properties,
        Some(_) => return Err("requestedSchema.properties 必须是对象".to_string()),
    };
    if properties.is_empty() {
        return Ok(Vec::new());
    }

    let required: HashSet<String> = match schema.get("required") {
        None | Some(Value::Null) => HashSet::new(),
        Some(Value::Array(items)) => {
            let mut required = HashSet::new();
            for item in items {
                let Some(name) = item.as_str() else {
                    return Err("requestedSchema.required 必须是字段名数组".to_string());
                };
                if !properties.contains_key(name) {
                    return Err(format!("required 引用了不存在的字段：{name}"));
                }
                required.insert(name.to_string());
            }
            required
        }
        Some(_) => return Err("requestedSchema.required 必须是字段名数组".to_string()),
    };

    let mut fields = Vec::with_capacity(properties.len());
    for (name, property) in properties {
        let field = parse_field(name, property, required.contains(name))?;
        fields.push(field);
    }
    Ok(fields)
}

fn parse_field(name: &str, property: &Value, required: bool) -> Result<ElicitationField, String> {
    let Some(property) = property.as_object() else {
        return Err(format!("字段 {name} 的定义必须是对象"));
    };
    if property.contains_key("properties") {
        return Err(format!("不支持嵌套对象字段：{name}"));
    }
    let type_name = property.get("type").and_then(Value::as_str);
    if matches!(type_name, Some("object") | Some("null")) {
        return Err(format!("不支持嵌套对象字段：{name}"));
    }
    let has_choice = property.contains_key("oneOf") || property.contains_key("anyOf");
    let has_enum = property.contains_key("enum");

    let kind = match type_name {
        Some("string") if has_choice || has_enum => ElicitationFieldKind::SingleSelect,
        Some("string") => ElicitationFieldKind::String,
        Some("number") => ElicitationFieldKind::Number,
        Some("integer") => ElicitationFieldKind::Integer,
        Some("boolean") => ElicitationFieldKind::Boolean,
        Some("array") => ElicitationFieldKind::MultiSelect,
        Some(other) => return Err(format!("不支持的字段类型 {other}：{name}")),
        None if has_choice || has_enum => ElicitationFieldKind::SingleSelect,
        None => return Err(format!("字段缺少类型：{name}")),
    };

    let options = match kind {
        ElicitationFieldKind::SingleSelect => extract_options(property, name)?,
        ElicitationFieldKind::MultiSelect => {
            let items = property
                .get("items")
                .and_then(Value::as_object)
                .ok_or_else(|| format!("数组字段 {name} 缺少 items 定义"))?;
            if matches!(
                items.get("type").and_then(Value::as_str),
                Some("array") | Some("object")
            ) {
                return Err(format!("不支持的嵌套数组字段：{name}"));
            }
            if items.contains_key("properties") {
                return Err(format!("不支持嵌套对象字段：{name}"));
            }
            extract_options(items, name)?
        }
        _ => Vec::new(),
    };
    if matches!(
        kind,
        ElicitationFieldKind::SingleSelect | ElicitationFieldKind::MultiSelect
    ) && options.is_empty()
    {
        return Err(format!("字段 {name} 的枚举为空"));
    }

    let default_value = property
        .get("default")
        .cloned()
        .filter(|value| !value.is_null());
    let label = property
        .get("title")
        .and_then(Value::as_str)
        .map(ToString::to_string)
        .unwrap_or_else(|| name.to_string());
    let description = property
        .get("description")
        .and_then(Value::as_str)
        .map(ToString::to_string);
    let format = property
        .get("format")
        .and_then(Value::as_str)
        .map(ToString::to_string);

    let mut field = ElicitationField {
        name: name.to_string(),
        label,
        description,
        kind,
        required,
        default_value,
        options,
        format,
        min_length: opt_u32(property, "minLength"),
        max_length: opt_u32(property, "maxLength"),
        minimum: property.get("minimum").and_then(Value::as_f64),
        maximum: property.get("maximum").and_then(Value::as_f64),
        min_items: opt_u32(property, "minItems"),
        max_items: opt_u32(property, "maxItems"),
    };

    // A schema default that does not satisfy its own field would otherwise make
    // every accept fail; drop it instead.
    if let Some(default) = field.default_value.clone() {
        if normalize_value(&field, &default).is_err() {
            field.default_value = None;
        }
    }
    Ok(field)
}

fn opt_u32(property: &Map<String, Value>, key: &str) -> Option<u32> {
    property
        .get(key)
        .and_then(Value::as_u64)
        .and_then(|value| u32::try_from(value).ok())
}

fn extract_options(
    property: &Map<String, Value>,
    field_name: &str,
) -> Result<Vec<ElicitationFieldOption>, String> {
    if let Some(choice) = property.get("oneOf").or_else(|| property.get("anyOf")) {
        let Some(items) = choice.as_array() else {
            return Err(format!("字段 {field_name} 的 oneOf 必须是数组"));
        };
        let mut options = Vec::with_capacity(items.len());
        for item in items {
            let Some(item) = item.as_object() else {
                return Err(format!("字段 {field_name} 的 oneOf 选项必须是对象"));
            };
            let Some(value) = item.get("const") else {
                return Err(format!("字段 {field_name} 的 oneOf 选项缺少 const"));
            };
            let value = primitive_to_string(value, field_name)?;
            let label = item
                .get("title")
                .and_then(Value::as_str)
                .map(ToString::to_string)
                .unwrap_or_else(|| value.clone());
            let description = item
                .get("description")
                .and_then(Value::as_str)
                .filter(|description| !description.trim().is_empty())
                .map(ToString::to_string);
            options.push(ElicitationFieldOption {
                value,
                label,
                description,
            });
        }
        return Ok(options);
    }

    if let Some(values) = property.get("enum") {
        let Some(values) = values.as_array() else {
            return Err(format!("字段 {field_name} 的 enum 必须是数组"));
        };
        let labels = property.get("enumNames").and_then(Value::as_array);
        let mut options = Vec::with_capacity(values.len());
        for (index, value) in values.iter().enumerate() {
            let value = primitive_to_string(value, field_name)?;
            let label = labels
                .and_then(|labels| labels.get(index))
                .and_then(Value::as_str)
                .map(ToString::to_string)
                .unwrap_or_else(|| value.clone());
            options.push(ElicitationFieldOption {
                value,
                label,
                description: None,
            });
        }
        return Ok(options);
    }

    Err(format!("字段 {field_name} 缺少枚举选项"))
}

fn primitive_to_string(value: &Value, field_name: &str) -> Result<String, String> {
    match value {
        Value::String(value) => Ok(value.clone()),
        Value::Number(value) => Ok(value.to_string()),
        Value::Bool(value) => Ok(value.to_string()),
        _ => Err(format!(
            "字段 {field_name} 的枚举值必须是字符串、数字或布尔值"
        )),
    }
}

/// Approval buttons for an elicitation. Unsupported requests never expose an
/// accept button.
pub fn approval_options(elicitation: &ApprovalElicitation) -> Vec<ApprovalOption> {
    let option = |id: &str, label: &str, tone: &str| ApprovalOption {
        id: id.to_string(),
        label: label.to_string(),
        tone: tone.to_string(),
    };
    match elicitation.mode {
        ElicitationMode::Form if elicitation.fields.is_empty() => vec![
            option("accept", "本次允许", "primary"),
            option("decline", "拒绝", "danger"),
            option("cancel", "取消", "default"),
        ],
        ElicitationMode::Form => vec![
            option("accept", "提交并允许", "primary"),
            option("decline", "拒绝", "danger"),
            option("cancel", "取消", "default"),
        ],
        ElicitationMode::Url => vec![
            option("accept", "已完成授权", "primary"),
            option("decline", "拒绝", "danger"),
            option("cancel", "取消", "default"),
        ],
        ElicitationMode::Unsupported => vec![
            option("decline", "拒绝", "danger"),
            option("cancel", "取消", "default"),
        ],
    }
}

/// Approval buttons for an agent tool question form (Claude
/// `AskUserQuestion`), which asks a question rather than granting access.
pub fn question_approval_options(elicitation: &ApprovalElicitation) -> Vec<ApprovalOption> {
    let option = |id: &str, label: &str, tone: &str| ApprovalOption {
        id: id.to_string(),
        label: label.to_string(),
        tone: tone.to_string(),
    };
    match elicitation.mode {
        ElicitationMode::Form => vec![
            option("accept", "提交回答", "primary"),
            option("decline", "跳过", "danger"),
            option("cancel", "取消", "default"),
        ],
        _ => approval_options(elicitation),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Decision {
    Accept,
    Decline,
    Cancel,
}

fn parse_decision(decision: &str) -> Result<Decision, String> {
    match decision {
        "accept" => Ok(Decision::Accept),
        "decline" => Ok(Decision::Decline),
        "cancel" => Ok(Decision::Cancel),
        other => Err(format!("不支持的审批决定：{other}")),
    }
}

/// Build a Codex JSON-RPC response for an elicitation approval.
pub fn codex_response(
    elicitation: &ApprovalElicitation,
    decision: &str,
    content: Option<&Value>,
) -> Result<Value, String> {
    response(elicitation, decision, content, true)
}

/// Build an ACP JSON-RPC response for an elicitation approval.
pub fn acp_response(
    elicitation: &ApprovalElicitation,
    decision: &str,
    content: Option<&Value>,
) -> Result<Value, String> {
    response(elicitation, decision, content, false)
}

fn response(
    elicitation: &ApprovalElicitation,
    decision: &str,
    content: Option<&Value>,
    codex: bool,
) -> Result<Value, String> {
    let decision = parse_decision(decision)?;
    if decision == Decision::Accept && elicitation.mode == ElicitationMode::Unsupported {
        return Err("该请求包含不支持的字段，无法提交，只能拒绝或取消".to_string());
    }

    let mut response = Map::new();
    match decision {
        Decision::Accept => {
            response.insert("action".to_string(), Value::String("accept".to_string()));
            if elicitation.mode == ElicitationMode::Form {
                let normalized = validate_content(elicitation, content)?;
                response.insert("content".to_string(), normalized);
            }
        }
        Decision::Decline => {
            response.insert("action".to_string(), Value::String("decline".to_string()));
        }
        Decision::Cancel => {
            response.insert("action".to_string(), Value::String("cancel".to_string()));
        }
    }
    if codex {
        // Codex's McpServerElicitationRequestResponse expects every field,
        // even when there is no form payload to submit.
        response.entry("content".to_string()).or_insert(Value::Null);
        response.insert("_meta".to_string(), Value::Null);
    }
    Ok(Value::Object(response))
}

/// Validate and normalize form content. Only declared keys survive, defaults
/// fill missing values, and every constraint exposed in the schema is checked.
pub fn validate_content(
    elicitation: &ApprovalElicitation,
    content: Option<&Value>,
) -> Result<Value, String> {
    if elicitation.mode != ElicitationMode::Form {
        return Err("只有表单请求可以提交内容".to_string());
    }
    let provided = match content {
        None | Some(Value::Null) => Map::new(),
        Some(Value::Object(map)) => map.clone(),
        Some(_) => return Err("表单内容必须是对象".to_string()),
    };

    let mut normalized = Map::new();
    for field in &elicitation.fields {
        let value = provided
            .get(&field.name)
            .filter(|value| !value.is_null())
            .cloned()
            .or_else(|| field.default_value.clone().filter(|value| !value.is_null()));
        match value {
            Some(value) if omits_empty_optional_value(field, &value) => {}
            Some(value) => {
                normalized.insert(field.name.clone(), normalize_value(field, &value)?);
            }
            None if field.required => {
                return Err(format!("缺少必填字段：{}", field.label));
            }
            None => {}
        }
    }
    Ok(Value::Object(normalized))
}

/// Claude `AskUserQuestion` marks every field optional and untouched inputs
/// arrive as `""` or `[]`. Omit those so `content` never carries blank keys
/// that a consumer could misread as an actual answer.
fn omits_empty_optional_value(field: &ElicitationField, value: &Value) -> bool {
    if field.required {
        return false;
    }
    match field.kind {
        ElicitationFieldKind::String | ElicitationFieldKind::SingleSelect => value
            .as_str()
            .is_some_and(|text| text.trim().is_empty()),
        ElicitationFieldKind::MultiSelect => {
            field.min_items.unwrap_or(0) == 0 && value.as_array().is_some_and(Vec::is_empty)
        }
        _ => false,
    }
}

fn normalize_value(field: &ElicitationField, value: &Value) -> Result<Value, String> {
    match field.kind {
        ElicitationFieldKind::String => {
            let Some(value) = value.as_str() else {
                return Err(format!("字段 {} 必须是字符串", field.label));
            };
            if field.required && value.trim().is_empty() {
                return Err(format!("字段 {} 不能为空", field.label));
            }
            let length = value.chars().count() as u32;
            if let Some(min) = field.min_length {
                if length < min {
                    return Err(format!("字段 {} 至少需要 {min} 个字符", field.label));
                }
            }
            if let Some(max) = field.max_length {
                if length > max {
                    return Err(format!("字段 {} 最多允许 {max} 个字符", field.label));
                }
            }
            Ok(Value::String(value.to_string()))
        }
        ElicitationFieldKind::Number | ElicitationFieldKind::Integer => {
            let Some(number) = value.as_f64() else {
                return Err(format!("字段 {} 必须是数字", field.label));
            };
            if !number.is_finite() {
                return Err(format!("字段 {} 必须是有限数字", field.label));
            }
            if field.kind == ElicitationFieldKind::Integer && number.fract() != 0.0 {
                return Err(format!("字段 {} 必须是整数", field.label));
            }
            if let Some(min) = field.minimum {
                if number < min {
                    return Err(format!("字段 {} 不能小于 {min}", field.label));
                }
            }
            if let Some(max) = field.maximum {
                if number > max {
                    return Err(format!("字段 {} 不能大于 {max}", field.label));
                }
            }
            if field.kind == ElicitationFieldKind::Integer {
                if number < i64::MIN as f64 || number > i64::MAX as f64 {
                    return Err(format!("字段 {} 超出整数范围", field.label));
                }
                Ok(Value::Number(Number::from(number as i64)))
            } else {
                Number::from_f64(number)
                    .map(Value::Number)
                    .ok_or_else(|| format!("字段 {} 必须是有限数字", field.label))
            }
        }
        ElicitationFieldKind::Boolean => {
            let Some(value) = value.as_bool() else {
                return Err(format!("字段 {} 必须是布尔值", field.label));
            };
            Ok(Value::Bool(value))
        }
        ElicitationFieldKind::SingleSelect => {
            let candidate = primitive_to_string(value, &field.name)?;
            if !field.options.iter().any(|option| option.value == candidate) {
                return Err(format!("字段 {} 的取值不在允许范围内", field.label));
            }
            Ok(Value::String(candidate))
        }
        ElicitationFieldKind::MultiSelect => {
            let Some(values) = value.as_array() else {
                return Err(format!("字段 {} 必须是数组", field.label));
            };
            let length = values.len() as u32;
            if let Some(min) = field.min_items {
                if length < min {
                    return Err(format!("字段 {} 至少需要选择 {min} 项", field.label));
                }
            }
            if let Some(max) = field.max_items {
                if length > max {
                    return Err(format!("字段 {} 最多允许选择 {max} 项", field.label));
                }
            }
            let mut seen = HashSet::new();
            let mut selected = Vec::with_capacity(values.len());
            for value in values {
                let candidate = primitive_to_string(value, &field.name)?;
                if !field.options.iter().any(|option| option.value == candidate) {
                    return Err(format!("字段 {} 的取值不在允许范围内", field.label));
                }
                if !seen.insert(candidate.clone()) {
                    return Err(format!("字段 {} 不能重复选择同一项", field.label));
                }
                selected.push(Value::String(candidate));
            }
            Ok(Value::Array(selected))
        }
    }
}

/// Log only non-sensitive shape information: request method/id, server name,
/// mode, field names/types/required flags, and a sanitized URL.
pub fn log_request(method: &str, id: &Value, elicitation: &ApprovalElicitation) {
    let fields: Vec<String> = elicitation
        .fields
        .iter()
        .map(|field| {
            format!(
                "{}:{}{}",
                field.name,
                kind_name(field.kind),
                if field.required { "*" } else { "" }
            )
        })
        .collect();
    tracing::info!(
        method,
        id = %id,
        server_name = elicitation.server_name.as_deref().unwrap_or(""),
        mode = ?elicitation.mode,
        fields = ?fields,
        url = elicitation
            .url
            .as_deref()
            .map(sanitized_url)
            .unwrap_or_default(),
        "elicitation request"
    );
}

fn kind_name(kind: ElicitationFieldKind) -> &'static str {
    match kind {
        ElicitationFieldKind::String => "string",
        ElicitationFieldKind::Number => "number",
        ElicitationFieldKind::Integer => "integer",
        ElicitationFieldKind::Boolean => "boolean",
        ElicitationFieldKind::SingleSelect => "select",
        ElicitationFieldKind::MultiSelect => "multi-select",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn codex_empty_schema_is_a_simple_confirmation() {
        let parsed = from_codex(&json!({
            "serverName": "calendar",
            "mode": "form",
            "message": "Allow access?",
            "requestedSchema": {"type": "object", "properties": {}}
        }));
        assert_eq!(parsed.mode, ElicitationMode::Form);
        assert!(parsed.fields.is_empty());
        let options = approval_options(&parsed);
        assert_eq!(
            options.iter().map(|o| o.id.as_str()).collect::<Vec<_>>(),
            ["accept", "decline", "cancel"]
        );
        assert_eq!(options[0].label, "本次允许");
        let reply = codex_response(&parsed, "accept", None).unwrap();
        assert_eq!(
            reply,
            json!({"action": "accept", "content": {}, "_meta": null})
        );
    }

    #[test]
    fn codex_parses_flat_primitive_and_enum_fields() {
        let parsed = from_codex(&json!({
            "mode": "openai/form",
            "requestedSchema": {
                "type": "object",
                "properties": {
                    "name": {"type": "string", "title": "Name", "minLength": 2, "maxLength": 5, "default": "ok"},
                    "count": {"type": "integer", "minimum": 1, "maximum": 3},
                    "ratio": {"type": "number"},
                    "flag": {"type": "boolean", "default": true},
                    "color": {"type": "string", "enum": ["red", "blue"], "enumNames": ["Red", "Blue"]},
                    "size": {"oneOf": [{"const": "s", "title": "Small"}, {"const": "l", "title": "Large"}]},
                    "tags": {"type": "array", "items": {"type": "string", "enum": ["a", "b"]}, "minItems": 1, "maxItems": 2}
                },
                "required": ["name", "count"]
            }
        }));
        assert_eq!(parsed.mode, ElicitationMode::Form);
        assert_eq!(parsed.fields.len(), 7);
        let field = |name: &str| {
            parsed
                .fields
                .iter()
                .find(|field| field.name == name)
                .unwrap()
        };
        assert_eq!(field("name").kind, ElicitationFieldKind::String);
        assert!(field("name").required);
        assert_eq!(field("name").min_length, Some(2));
        assert_eq!(field("name").max_length, Some(5));
        assert_eq!(field("color").options[1].label, "Blue");
        assert_eq!(field("size").options[0].label, "Small");
        assert_eq!(field("tags").kind, ElicitationFieldKind::MultiSelect);
        assert_eq!(field("tags").options.len(), 2);

        let content = json!({"name": "abc", "count": 2, "ratio": 1.5, "flag": false, "color": "red", "size": "l", "tags": ["a"], "extra": "drop"});
        let reply = codex_response(&parsed, "accept", Some(&content)).unwrap();
        assert_eq!(
            reply["content"],
            json!({"name": "abc", "count": 2, "ratio": 1.5, "flag": false, "color": "red", "size": "l", "tags": ["a"]})
        );
    }

    #[test]
    fn validation_rejects_missing_required_wrong_type_enum_and_range() {
        let parsed = from_codex(&json!({
            "mode": "form",
            "requestedSchema": {
                "type": "object",
                "properties": {
                    "name": {"type": "string", "title": "Name", "minLength": 2},
                    "count": {"type": "integer", "minimum": 1, "maximum": 3},
                    "color": {"type": "string", "enum": ["red", "blue"]},
                    "tags": {"type": "array", "items": {"enum": ["a", "b"]}, "minItems": 1}
                },
                "required": ["name", "count"]
            }
        }));
        assert!(codex_response(&parsed, "accept", None)
            .unwrap_err()
            .contains("缺少必填字段"));
        assert!(
            codex_response(&parsed, "accept", Some(&json!({"name": "a", "count": 2})))
                .unwrap_err()
                .contains("至少需要 2 个字符")
        );
        assert!(codex_response(
            &parsed,
            "accept",
            Some(&json!({"name": "ab", "count": "2"}))
        )
        .unwrap_err()
        .contains("必须是数字"));
        assert!(codex_response(
            &parsed,
            "accept",
            Some(&json!({"name": "ab", "count": 2.5}))
        )
        .unwrap_err()
        .contains("必须是整数"));
        assert!(
            codex_response(&parsed, "accept", Some(&json!({"name": "ab", "count": 4})))
                .unwrap_err()
                .contains("不能大于 3")
        );
        assert!(codex_response(
            &parsed,
            "accept",
            Some(&json!({"name": "ab", "count": 2, "color": "green"}))
        )
        .unwrap_err()
        .contains("不在允许范围内"));
        assert!(codex_response(
            &parsed,
            "accept",
            Some(&json!({"name": "ab", "count": 2, "tags": []}))
        )
        .unwrap_err()
        .contains("至少需要选择 1 项"));
        assert!(codex_response(
            &parsed,
            "accept",
            Some(&json!({"name": "ab", "count": 2, "tags": ["a", "a"]}))
        )
        .unwrap_err()
        .contains("不能重复"));
    }

    #[test]
    fn unknown_mode_and_nested_objects_are_unsupported_without_accept() {
        let unknown = from_codex(&json!({"mode": "weird", "requestedSchema": {"properties": {}}}));
        assert_eq!(unknown.mode, ElicitationMode::Unsupported);
        assert!(unknown
            .unsupported_reason
            .as_deref()
            .unwrap()
            .contains("不支持的表单模式"));
        assert_eq!(
            approval_options(&unknown)
                .iter()
                .map(|o| o.id.as_str())
                .collect::<Vec<_>>(),
            ["decline", "cancel"]
        );
        assert!(codex_response(&unknown, "accept", None).is_err());

        let nested = from_codex(
            &json!({"mode": "form", "requestedSchema": {"properties": {"user": {"type": "object", "properties": {"name": {"type": "string"}}}}}}),
        );
        assert_eq!(nested.mode, ElicitationMode::Unsupported);
        assert!(nested
            .unsupported_reason
            .as_deref()
            .unwrap()
            .contains("嵌套对象"));

        let missing_required = from_codex(
            &json!({"mode": "form", "requestedSchema": {"properties": {"a": {"type": "string"}}, "required": ["b"]}}),
        );
        assert_eq!(missing_required.mode, ElicitationMode::Unsupported);
        assert!(missing_required
            .unsupported_reason
            .as_deref()
            .unwrap()
            .contains("required 引用了不存在的字段"));
    }

    #[test]
    fn url_mode_requires_http_and_never_returns_content() {
        let parsed = from_codex(
            &json!({"mode": "url", "url": "https://example.com/oauth?token=secret#frag"}),
        );
        assert_eq!(parsed.mode, ElicitationMode::Url);
        assert_eq!(approval_options(&parsed)[0].label, "已完成授权");
        let reply = codex_response(&parsed, "accept", Some(&json!({"x": 1}))).unwrap();
        assert_eq!(reply, json!({"action": "accept", "content": null, "_meta": null}));
        assert_eq!(
            sanitized_url("https://example.com/oauth?token=secret#frag"),
            "example.com/oauth"
        );

        let invalid = from_codex(&json!({"mode": "url", "url": "file:///etc/passwd"}));
        assert_eq!(invalid.mode, ElicitationMode::Unsupported);
        assert!(invalid
            .unsupported_reason
            .as_deref()
            .unwrap()
            .contains("http/https"));
    }

    #[test]
    fn acp_defaults_to_form_and_supports_url() {
        let form = from_acp(
            &json!({"message": "Pick", "requestedSchema": {"properties": {"name": {"type": "string"}}}}),
        );
        assert_eq!(form.mode, ElicitationMode::Form);
        assert_eq!(form.fields.len(), 1);

        let url = from_acp(&json!({"message": "Open", "url": "https://example.com/auth"}));
        assert_eq!(url.mode, ElicitationMode::Url);

        let reply = acp_response(&form, "accept", Some(&json!({"name": "x", "extra": 1}))).unwrap();
        assert_eq!(reply, json!({"action": "accept", "content": {"name": "x"}}));
        let empty = from_acp(&json!({"requestedSchema": {"properties": {}}}));
        assert_eq!(
            acp_response(&empty, "accept", None).unwrap(),
            json!({"action": "accept", "content": {}})
        );
        let decline = acp_response(&url, "decline", None).unwrap();
        assert_eq!(decline, json!({"action": "decline"}));
    }

    #[test]
    fn decisions_are_limited_to_accept_decline_cancel() {
        let parsed = from_codex(&json!({"mode": "form", "requestedSchema": {"properties": {}}}));
        assert!(codex_response(&parsed, "acceptForSession", None).is_err());
        assert!(codex_response(&parsed, "approve", None).is_err());
        assert_eq!(
            codex_response(&parsed, "decline", None).unwrap(),
            json!({"action": "decline", "content": null, "_meta": null})
        );
        assert_eq!(
            codex_response(&parsed, "cancel", None).unwrap(),
            json!({"action": "cancel", "content": null, "_meta": null})
        );
    }

    // Schema generated by @agentclientprotocol/claude-agent-acp 0.118.1
    // askUserQuestionsToCreateRequest() for a single-select question followed
    // by a multi-select question, each with option descriptions and an Other
    // free-text field.
    fn claude_two_question_request() -> Value {
        json!({
            "mode": "form",
            "sessionId": "native-session",
            "toolCallId": "toolu_ask_123",
            "message": "Please answer the following questions.",
            "requestedSchema": {
                "type": "object",
                "properties": {
                    "question_0": {
                        "type": "string",
                        "title": "Environment",
                        "description": "Which environment should I target?",
                        "oneOf": [
                            {
                                "const": "Staging",
                                "title": "Staging",
                                "description": "Deploy to the staging cluster first."
                            },
                            {
                                "const": "Production",
                                "title": "Production",
                                "description": "Deploy directly to production."
                            }
                        ]
                    },
                    "question_0_custom": {
                        "type": "string",
                        "title": "Other",
                        "description": "Type your own answer, or add a note to the option you chose above (optional)."
                    },
                    "question_1": {
                        "type": "array",
                        "title": "Checks",
                        "description": "Which checks should I run?",
                        "items": {
                            "anyOf": [
                                {
                                    "const": "Unit tests",
                                    "title": "Unit tests",
                                    "description": "Run the unit test suite."
                                },
                                {
                                    "const": "Lint",
                                    "title": "Lint",
                                    "description": "Run formatting and lint checks."
                                }
                            ]
                        }
                    },
                    "question_1_custom": {
                        "type": "string",
                        "title": "Other",
                        "description": "Type your own answer to add to your selection above (optional)."
                    }
                }
            }
        })
    }

    #[test]
    fn claude_ask_user_question_schema_preserves_descriptions_and_question_semantics() {
        let params = claude_two_question_request();
        assert!(is_agent_question(&params));
        let parsed = from_acp(&params);
        assert_eq!(parsed.mode, ElicitationMode::Form);
        assert_eq!(parsed.fields.len(), 4);
        let field = |name: &str| {
            parsed
                .fields
                .iter()
                .find(|field| field.name == name)
                .unwrap_or_else(|| panic!("missing field {name}"))
        };
        let select = field("question_0");
        assert_eq!(select.label, "Environment");
        assert_eq!(
            select.description.as_deref(),
            Some("Which environment should I target?")
        );
        assert_eq!(select.kind, ElicitationFieldKind::SingleSelect);
        assert!(!select.required);
        assert_eq!(
            select.options,
            vec![
                ElicitationFieldOption {
                    value: "Staging".into(),
                    label: "Staging".into(),
                    description: Some("Deploy to the staging cluster first.".into()),
                },
                ElicitationFieldOption {
                    value: "Production".into(),
                    label: "Production".into(),
                    description: Some("Deploy directly to production.".into()),
                },
            ]
        );
        let multi = field("question_1");
        assert_eq!(multi.kind, ElicitationFieldKind::MultiSelect);
        assert_eq!(multi.label, "Checks");
        assert_eq!(
            multi.description.as_deref(),
            Some("Which checks should I run?")
        );
        assert_eq!(
            multi.options[0].description.as_deref(),
            Some("Run the unit test suite.")
        );
        assert_eq!(
            multi.options[1].description.as_deref(),
            Some("Run formatting and lint checks.")
        );
        let custom = field("question_0_custom");
        assert_eq!(custom.kind, ElicitationFieldKind::String);
        assert_eq!(custom.label, "Other");
        assert!(custom
            .description
            .as_deref()
            .is_some_and(|description| description.contains("optional")));
    }

    #[test]
    fn claude_single_question_schema_keeps_custom_answer_descriptions() {
        let params = json!({
            "mode": "form",
            "sessionId": "native-session",
            "toolCallId": "toolu_ask_456",
            "message": "Which database should I use?",
            "requestedSchema": {
                "type": "object",
                "properties": {
                    "question_0": {
                        "type": "string",
                        "oneOf": [
                            {
                                "const": "Postgres",
                                "title": "Postgres",
                                "description": "Relational store with JSONB."
                            },
                            {
                                "const": "SQLite",
                                "title": "SQLite",
                                "description": "Embedded local database."
                            }
                        ]
                    },
                    "question_0_custom": {
                        "type": "string",
                        "title": "Other",
                        "description": "Type your own answer, or add a note to the option you chose above (optional)."
                    }
                }
            }
        });
        assert!(is_agent_question(&params));
        let parsed = from_acp(&params);
        assert_eq!(parsed.fields.len(), 2);
        assert_eq!(parsed.fields[0].kind, ElicitationFieldKind::SingleSelect);
        assert_eq!(
            parsed.fields[0].options[0].description.as_deref(),
            Some("Relational store with JSONB.")
        );
        assert_eq!(
            parsed.fields[0].options[1].description.as_deref(),
            Some("Embedded local database.")
        );
        assert_eq!(parsed.fields[1].label, "Other");
    }

    #[test]
    fn claude_question_response_omits_empty_optional_values() {
        let parsed = from_acp(&claude_two_question_request());
        let reply = acp_response(
            &parsed,
            "accept",
            Some(&json!({
                "question_0": "Staging",
                "question_0_custom": "",
                "question_1": [],
                "question_1_custom": "   "
            })),
        )
        .unwrap();
        assert_eq!(
            reply,
            json!({"action": "accept", "content": {"question_0": "Staging"}})
        );

        let empty = acp_response(
            &parsed,
            "accept",
            Some(&json!({
                "question_0": "",
                "question_0_custom": "",
                "question_1": [],
                "question_1_custom": ""
            })),
        )
        .unwrap();
        assert_eq!(empty, json!({"action": "accept", "content": {}}));

        let custom = acp_response(
            &parsed,
            "accept",
            Some(&json!({
                "question_0_custom": "Canary",
                "question_1": ["Unit tests", "Lint"],
                "question_1_custom": ""
            })),
        )
        .unwrap();
        assert_eq!(
            custom,
            json!({
                "action": "accept",
                "content": {
                    "question_0_custom": "Canary",
                    "question_1": ["Unit tests", "Lint"]
                }
            })
        );

        assert_eq!(
            acp_response(&parsed, "decline", None).unwrap(),
            json!({"action": "decline"})
        );
    }

    #[test]
    fn agent_question_detection_and_question_copy_leave_authorization_forms_unchanged() {
        let params = claude_two_question_request();
        assert!(is_agent_question(&params));
        let parsed = from_acp(&params);
        let labels = |options: Vec<ApprovalOption>| {
            options
                .into_iter()
                .map(|option| option.label)
                .collect::<Vec<_>>()
        };
        assert_eq!(
            labels(question_approval_options(&parsed)),
            vec![
                "提交回答".to_string(),
                "跳过".to_string(),
                "取消".to_string()
            ]
        );
        assert_eq!(
            labels(approval_options(&parsed)),
            vec![
                "提交并允许".to_string(),
                "拒绝".to_string(),
                "取消".to_string()
            ]
        );

        for params in [
            json!({"requestedSchema": {"properties": {}}}),
            json!({"toolCallId": "", "requestedSchema": {"properties": {}}}),
            json!({"toolCallId": "  ", "requestedSchema": {"properties": {}}}),
            json!({"serverName": "calendar", "toolCallId": "call_1", "requestedSchema": {"properties": {}}}),
            json!({"serverName": "calendar", "requestedSchema": {"properties": {}}}),
        ] {
            assert!(!is_agent_question(&params), "{params}");
            let parsed = from_acp(&params);
            assert_eq!(
                labels(approval_options(&parsed)),
                vec![
                    "本次允许".to_string(),
                    "拒绝".to_string(),
                    "取消".to_string()
                ],
                "{params}"
            );
        }
        assert!(is_agent_question(&json!({
            "serverName": " ",
            "toolCallId": "toolu_1",
            "requestedSchema": {"properties": {}}
        })));
        let url = from_acp(&json!({"toolCallId": "toolu_1", "url": "https://example.com"}));
        assert_eq!(url.mode, ElicitationMode::Url);
        assert_eq!(
            labels(question_approval_options(&url)),
            vec![
                "已完成授权".to_string(),
                "拒绝".to_string(),
                "取消".to_string()
            ]
        );
    }
}
