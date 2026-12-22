use agenta_protocol::{
    CodexPermissionPreset, ModeSwitchScope, NativePermissionChoice, QuestionDelivery,
};
use anyhow::{ensure, Result};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashSet};

pub(super) const DEFAULT_PERMISSION_MODE: &str = "on-request";
pub(super) const PERMISSION_MODES: [&str; 2] = [DEFAULT_PERMISSION_MODE, "never"];

pub fn native_permission_choices(presets: &[CodexPermissionPreset]) -> Vec<NativePermissionChoice> {
    presets.iter().map(|preset| NativePermissionChoice {
        value: json!(preset).as_str().unwrap().to_owned(),
        name: None,
        description: None,
        switch_scope: ModeSwitchScope::Hot,
        elevated: *preset == CodexPermissionPreset::FullAccess,
    }).collect()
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

pub(super) fn permission_profile(preset: CodexPermissionPreset) -> &'static str {
    match preset {
        CodexPermissionPreset::AskForApproval | CodexPermissionPreset::ReadOnly => ":read-only",
        CodexPermissionPreset::AutoAcceptEdits | CodexPermissionPreset::ApproveForMe => ":workspace",
        CodexPermissionPreset::FullAccess => ":danger-full-access",
    }
}

pub(super) fn permission_presets(
    requirements: &Value,
    profiles: &Value,
) -> Vec<CodexPermissionPreset> {
    use CodexPermissionPreset::{ApproveForMe, AskForApproval, AutoAcceptEdits, FullAccess, ReadOnly};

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
    [AskForApproval, AutoAcceptEdits, ApproveForMe, FullAccess, ReadOnly]
        .into_iter()
        .filter(|&preset| {
            let profile = permission_profile(preset);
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

/// One question from Codex `request_user_input_async`. Unlike the blocking
/// `item/tool/requestUserInput` RPC, this arrives inside an `agentMessage`
/// item completed notification.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct AsyncUserInputQuestion {
    pub title: String,
    #[serde(default)]
    pub options: Option<Vec<String>>,
}

impl AsyncUserInputQuestion {
    fn normalized(&self, index: usize) -> Value {
        let options: Vec<_> = self
            .options
            .as_deref()
            .unwrap_or_default()
            .iter()
            .map(|label| json!({"label": label, "description": ""}))
            .collect();
        json!({
            "id": format!("q{}", index + 1),
            "header": "",
            "question": self.title,
            "options": options,
            "allowCustom": true,
            "multiSelect": false,
            "secret": false,
        })
    }
}

/// Parse the `questions` array from a completed `agentMessage` item. Malformed
/// entries and blank titles are skipped so one bad question cannot hide valid
/// questions from the same call.
pub(super) fn async_questions(item: &Value) -> Vec<AsyncUserInputQuestion> {
    let Some(entries) = item.get("questions").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut questions = Vec::with_capacity(entries.len());
    for entry in entries {
        match serde_json::from_value::<AsyncUserInputQuestion>(entry.clone()) {
            Ok(question) if !question.title.trim().is_empty() => questions.push(question),
            Ok(_) => {}
            Err(error) => tracing::debug!(%error, "ignoring malformed codex async question"),
        }
    }
    questions
}

pub(super) fn async_question_event_data(
    request_id: &str,
    item_id: &str,
    turn_id: Option<&str>,
    thread_id: Option<&str>,
    questions: &[AsyncUserInputQuestion],
) -> Value {
    json!({
        "requestId": request_id,
        "itemId": item_id,
        "turnId": turn_id,
        "threadId": thread_id,
        "blocking": false,
        "delivery": QuestionDelivery::SteerOrMessage,
        "textOnly": false,
        "allowDismiss": true,
        "questions": questions
            .iter()
            .enumerate()
            .map(|(index, question)| question.normalized(index))
            .collect::<Vec<_>>(),
    })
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
            "delivery": QuestionDelivery::Rpc,
            "questions": questions,
        })
    }

    // The RPC receives all values, but the transcript may only retain
    // non-secret answers. Preserve question order, not map key order.
    pub fn transcript_answer(&self, answers: &BTreeMap<String, Vec<String>>) -> Option<String> {
        let visible: Vec<_> = self
            .questions
            .iter()
            .filter(|question| !question.is_secret)
            .filter_map(|question| answers.get(&question.id))
            .map(|values| values.join("、"))
            .collect();
        (!visible.is_empty()).then(|| visible.join("\n"))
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn transcript_answer_omits_secrets_and_preserves_question_order() {
        let mut request: UserInputRequest = serde_json::from_value(json!({
            "threadId": "thread", "turnId": "turn",
            "questions": [
                {"id": "z", "header": "", "question": "Regions?"},
                {"id": "token", "header": "", "question": "Token?", "isSecret": true},
                {"id": "a", "header": "", "question": "Stage?"}
            ]
        }))
        .unwrap();
        let answers = BTreeMap::from([
            ("a".into(), vec!["Canary".into()]),
            ("token".into(), vec!["private".into()]),
            ("z".into(), vec!["East".into(), "West".into()]),
        ]);
        assert_eq!(
            request.transcript_answer(&answers).as_deref(),
            Some("East、West\nCanary")
        );
        request.questions.retain(|q| q.is_secret);
        assert_eq!(request.transcript_answer(&answers), None);
    }

    #[test]
    fn blocking_request_user_input_declares_rpc_delivery() {
        for (blocking, expected) in [(true, true), (false, false)] {
            let request: UserInputRequest = serde_json::from_value(json!({
                "threadId": "thread",
                "turnId": "turn",
                "itemId": "input",
                "isBlocking": blocking,
                "questions": [
                    {"id": "color", "header": "Color", "question": "Which color?",
                     "isOther": false, "options": [
                        {"label": "Blue", "description": "Use the blue theme"}
                    ]}
                ]
            }))
            .unwrap();
            assert!(request.valid());
            let data = request.event_data("request-1");
            assert_eq!(data["delivery"], "rpc");
            assert_eq!(data["blocking"], expected);
            assert_eq!(data["requestId"], "request-1");
            assert_eq!(data["questions"][0]["id"], "color");
        }
    }

    #[test]
    fn async_questions_match_codex_item_completed_schema() {
        // Real shape from codex-cli 0.179.0 v2/ItemCompletedNotification.json:
        // ThreadItem::AgentMessageThreadItem -> AsyncUserInputQuestion.
        let notification = json!({
            "completedAtMs": 1_700_000_000_000_i64,
            "contentTokenCount": null,
            "item": {
                "type": "agentMessage",
                "id": "call_6d5099b2847d430f800403af47b8135b",
                "text": "你说的 Claude 想配置到哪里？",
                "delivery": "async",
                "phase": "commentary",
                "memoryCitation": null,
                "moderation": null,
                "questions": [
                    {
                        "title": "你说的 Claude 想配置到哪里？",
                        "options": ["只配置 Claude Code（终端）", "Claude Code 和 Claude 桌面版都配置"]
                    },
                    {"title": "需要写进项目配置吗？", "options": null},
                    {"title": "   ", "options": []}
                ]
            },
            "threadId": "01a29668-e339-77a1-a352-51c7e1ce06ac",
            "turnId": "01a29668-e3c3-70f2-851b-e4f10ecf63f4"
        });
        let item = &notification["item"];
        let questions = async_questions(item);
        assert_eq!(
            questions
                .iter()
                .map(|question| question.title.as_str())
                .collect::<Vec<_>>(),
            ["你说的 Claude 想配置到哪里？", "需要写进项目配置吗？"]
        );
        let data = async_question_event_data(
            "call_6d5099b2847d430f800403af47b8135b",
            "call_6d5099b2847d430f800403af47b8135b",
            notification.get("turnId").and_then(Value::as_str),
            notification.get("threadId").and_then(Value::as_str),
            &questions,
        );
        assert_eq!(
            data,
            json!({
                "requestId": "call_6d5099b2847d430f800403af47b8135b",
                "itemId": "call_6d5099b2847d430f800403af47b8135b",
                "turnId": "01a29668-e3c3-70f2-851b-e4f10ecf63f4",
                "threadId": "01a29668-e339-77a1-a352-51c7e1ce06ac",
                "blocking": false,
                "delivery": "steer_or_message",
                "textOnly": false,
                "allowDismiss": true,
                "questions": [
                    {
                        "id": "q1",
                        "header": "",
                        "question": "你说的 Claude 想配置到哪里？",
                        "options": [
                            {"label": "只配置 Claude Code（终端）", "description": ""},
                            {"label": "Claude Code 和 Claude 桌面版都配置", "description": ""}
                        ],
                        "allowCustom": true,
                        "multiSelect": false,
                        "secret": false
                    },
                    {
                        "id": "q2",
                        "header": "",
                        "question": "需要写进项目配置吗？",
                        "options": [],
                        "allowCustom": true,
                        "multiSelect": false,
                        "secret": false
                    }
                ]
            })
        );
    }

    #[test]
    fn async_questions_skip_malformed_and_blank_entries() {
        let item = json!({
            "questions": [
                {"title": "Keep", "options": ["A"]},
                {"options": ["missing title"]},
                {"title": "Bad options", "options": [1]},
                {"title": "  "},
                {"title": "Also keep", "options": ["B"], "futureField": true}
            ]
        });
        let questions = async_questions(&item);
        assert_eq!(
            questions
                .iter()
                .map(|question| question.title.as_str())
                .collect::<Vec<_>>(),
            ["Keep", "Also keep"]
        );
        let data = async_question_event_data("call", "call", None, None, &questions);
        assert_eq!(data["questions"][0]["id"], "q1");
        assert_eq!(data["questions"][1]["id"], "q2");
        assert_eq!(data["turnId"], Value::Null);
        assert_eq!(data["threadId"], Value::Null);

        assert!(async_questions(&json!({"questions": null})).is_empty());
        assert!(async_questions(&json!({})).is_empty());
    }
}
