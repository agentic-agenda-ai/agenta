use agenta_protocol::{AgentPermissions, CodexPermissionPreset};
use anyhow::{ensure, Result};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashSet};

pub(super) const DEFAULT_PERMISSION_MODE: &str = "on-request";
pub(super) const PERMISSION_MODES: [&str; 2] = [DEFAULT_PERMISSION_MODE, "never"];

pub fn permission_preset_allowed(preset: CodexPermissionPreset, limits: &AgentPermissions) -> bool {
    match preset {
        CodexPermissionPreset::AutoAcceptEdits => limits.can_write,
        CodexPermissionPreset::FullAccess => {
            limits.can_write && limits.can_network && limits.can_run_commands
        }
        _ => true,
    }
}

pub(super) fn permission_modes(requirements: &Value) -> Value {
    let allowed = requirements
        .pointer("/requirements/allowedApprovalPolicies")
        .and_then(Value::as_array);
    json!(PERMISSION_MODES
        .into_iter()
        .filter(|mode| allowed.is_none_or(|allowed| allowed.iter().any(|value| value == *mode)))
        .collect::<Vec<_>>())
}

pub(super) fn permission_profile(preset: CodexPermissionPreset, can_write: bool) -> &'static str {
    match preset {
        CodexPermissionPreset::AskForApproval | CodexPermissionPreset::ReadOnly => ":read-only",
        CodexPermissionPreset::AutoAcceptEdits | CodexPermissionPreset::ApproveForMe => {
            if can_write {
                ":workspace"
            } else {
                ":read-only"
            }
        }
        CodexPermissionPreset::FullAccess => {
            if can_write {
                ":danger-full-access"
            } else {
                ":read-only"
            }
        }
    }
}

pub(super) fn permission_presets(
    requirements: &Value,
    profiles: &Value,
    limits: &AgentPermissions,
) -> Vec<CodexPermissionPreset> {
    use CodexPermissionPreset::{ApproveForMe, AskForApproval, AutoAcceptEdits, FullAccess};

    let Some(requirements) = requirements
        .get("requirements")
        .filter(|value| value.is_null() || value.is_object())
    else {
        return Vec::new();
    };
    let allowed = |key: &str, choice: Value| match requirements.get(key) {
        None | Some(Value::Null) => true,
        Some(Value::Array(choices)) => choices.contains(&choice),
        _ => false,
    };
    [AskForApproval, AutoAcceptEdits, ApproveForMe, FullAccess]
        .into_iter()
        .filter(|&preset| {
            if !permission_preset_allowed(preset, limits) {
                return false;
            }
            let profile = permission_profile(preset, limits.can_write);
            let sandbox = match profile {
                ":workspace" => "workspace-write",
                ":danger-full-access" => "danger-full-access",
                _ => "read-only",
            };
            // Only the built-in profiles listed by Codex satisfy Agenta's mode mapping.
            profiles.get("data").and_then(Value::as_array).is_some_and(|items| {
                items.iter().any(|item| item["id"] == profile && item["allowed"] == true)
            })
                && allowed("allowedSandboxModes", json!(sandbox))
                && allowed("allowedApprovalPolicies", json!(preset.approval_policy()))
                && allowed("allowedApprovalsReviewers", json!(preset.reviewer()))
        })
        .collect()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct UserInputRequest {
    pub thread_id: String,
    pub turn_id: String,
    is_blocking: Option<bool>,
    questions: Vec<UserInputQuestion>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UserInputQuestion {
    id: String,
    header: String,
    question: String,
    #[serde(default)]
    is_other: bool,
    #[serde(default)]
    is_secret: bool,
    options: Option<Vec<UserInputOption>>,
}

#[derive(Deserialize, serde::Serialize)]
struct UserInputOption {
    label: String,
    description: String,
}

impl UserInputQuestion {
    fn options(&self) -> &[UserInputOption] {
        self.options.as_deref().unwrap_or_default()
    }

    fn allow_custom(&self) -> bool {
        self.is_other || self.options().is_empty()
    }
}

impl UserInputRequest {
    pub fn blocking(&self) -> bool {
        self.is_blocking.unwrap_or(true)
    }

    pub fn valid(&self) -> bool {
        let mut ids = HashSet::new();
        !self.turn_id.trim().is_empty()
            && !self.questions.is_empty()
            && self
                .questions
                .iter()
                .all(|question| !question.id.trim().is_empty() && ids.insert(question.id.as_str()))
    }

    pub fn event_data(&self, request_id: &str) -> Value {
        let questions: Vec<_> = self
            .questions
            .iter()
            .map(|question| {
                json!({
                    "id": question.id,
                    "header": question.header,
                    "question": question.question,
                    "options": question.options(),
                    "allowCustom": question.allow_custom(),
                    "secret": question.is_secret,
                })
            })
            .collect();
        json!({
            "requestId": request_id,
            "turnId": self.turn_id,
            "blocking": self.blocking(),
            "questions": questions,
        })
    }

    pub fn response(&self, answers: BTreeMap<String, Vec<String>>) -> Result<Value> {
        ensure!(answers.len() == self.questions.len(), "请回答每个问题");
        for question in &self.questions {
            ensure!(
                answers.get(&question.id).is_some_and(|values| {
                    !values.is_empty()
                        && values.iter().all(|answer| {
                            !answer.trim().is_empty()
                                && (question.allow_custom()
                                    || question
                                        .options()
                                        .iter()
                                        .any(|option| option.label == *answer))
                        })
                }),
                "请为每个问题提供有效答案"
            );
        }
        let answers: Map<_, _> = answers
            .into_iter()
            .map(|(id, values)| (id, json!({"answers": values})))
            .collect();
        Ok(json!({"answers": answers}))
    }
}

pub(super) fn context_usage(params: &Value) -> Option<Value> {
    let usage = params.get("tokenUsage")?;
    let mut fields = Map::new();
    for (key, pointer) in [
        ("usedTokens", "/last/totalTokens"),
        ("cumulativeTokens", "/total/totalTokens"),
        ("contextWindowTokens", "/modelContextWindow"),
    ] {
        if let Some(value) = usage.pointer(pointer).and_then(Value::as_u64) {
            if key != "contextWindowTokens" || value > 0 {
                fields.insert(key.to_owned(), json!(value));
            }
        }
    }
    if fields.is_empty() {
        return None;
    }
    if let Some(turn_id) = params.get("turnId").and_then(Value::as_str) {
        fields.insert("turnId".to_owned(), json!(turn_id));
    }
    Some(Value::Object(fields))
}

pub(crate) fn rate_limit_buckets(data: &Value) -> Vec<Value> {
    let mut buckets: Vec<_> = data
        .get("rateLimitsByLimitId")
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
        .filter_map(|(id, value)| rate_limit_bucket(value, Some(id)))
        .collect();
    if buckets.is_empty() {
        buckets.extend(
            data.get("rateLimits")
                .and_then(|value| rate_limit_bucket(value, None)),
        );
    }
    buckets
}

fn rate_limit_bucket(snapshot: &Value, fallback_id: Option<&str>) -> Option<Value> {
    let mut fields = Map::new();
    for key in ["primary", "secondary"] {
        let Some(window) = snapshot.get(key) else {
            continue;
        };
        let Some(used_percent) = window.get("usedPercent").and_then(Value::as_u64) else {
            continue;
        };
        let mut window_fields = Map::from_iter([("usedPercent".to_owned(), json!(used_percent))]);
        for key in ["windowDurationMins", "resetsAt"] {
            if let Some(value) = window.get(key).and_then(Value::as_u64) {
                window_fields.insert(key.to_owned(), json!(value));
            }
        }
        fields.insert(key.to_owned(), Value::Object(window_fields));
    }
    if let Some(reason) = snapshot.get("rateLimitReachedType").and_then(Value::as_str) {
        fields.insert("rateLimitReachedType".to_owned(), json!(reason));
    }
    if let Some(reached) = snapshot.get("spendControlReached").and_then(Value::as_bool) {
        fields.insert("spendControlReached".to_owned(), json!(reached));
    }
    if fields.is_empty() {
        return None;
    }
    if let Some(id) = snapshot
        .get("limitId")
        .and_then(Value::as_str)
        .or(fallback_id)
    {
        fields.insert("limitId".to_owned(), json!(id));
    }
    if let Some(name) = snapshot.get("limitName").and_then(Value::as_str) {
        fields.insert("limitName".to_owned(), json!(name));
    }
    Some(Value::Object(fields))
}

pub(super) fn runtime_limit(
    error: &Value,
    turn_id: Option<&str>,
    will_retry: Option<bool>,
) -> Option<Value> {
    let code = error.get("codexErrorInfo")?.as_str()?;
    let kind = match code {
        "contextWindowExceeded" => "context",
        "usageLimitExceeded"
        | "sessionBudgetExceeded"
        | "apiKeySpendLimitExceeded"
        | "projectSpendLimitExceeded"
        | "organizationSpendLimitExceeded" => "usage",
        "rateLimitExceeded" => "rate",
        _ => return None,
    };
    let mut fields = Map::from_iter([
        ("kind".to_owned(), json!(kind)),
        ("code".to_owned(), json!(code)),
    ]);
    if let Some(turn_id) = turn_id {
        fields.insert("turnId".to_owned(), json!(turn_id));
    }
    if let Some(will_retry) = will_retry {
        fields.insert("willRetry".to_owned(), json!(will_retry));
    }
    Some(Value::Object(fields))
}
