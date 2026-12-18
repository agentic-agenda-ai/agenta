//! Shared ACP authentication error classification.

use serde_json::Value;

pub(super) const AUTHENTICATION_REQUIRED: &str = "authentication_required";
const AUTH_REQUIRED_CODE: i64 = -32000;

#[derive(Debug)]
pub(super) struct AcpRequestError {
    pub(super) method: String,
    pub(super) code: Option<i64>,
    pub(super) message: String,
    pub(super) auth_required: bool,
}

impl AcpRequestError {
    pub(super) fn new(method: &str, error: &Value) -> Self {
        let code = error["code"].as_i64();
        let message = error["message"]
            .as_str()
            .or_else(|| error.as_str())
            .unwrap_or("");
        // Some ACP bridges reuse -32000 for transport failures.
        let auth_required = is_authentication_message(message)
            || (code == Some(AUTH_REQUIRED_CODE)
                && (message.trim().is_empty()
                    || error
                        .pointer("/data/authMethods")
                        .is_some_and(Value::is_array)))
            || (method == "authenticate"
                && code == Some(-32603)
                && message.starts_with("No browser is available here"));
        let message = if auth_required {
            "Authentication required"
        } else if message.is_empty() || message.contains("https://accounts.google.com/") {
            "ACP 返回错误"
        } else {
            message
        };
        Self {
            method: method.to_string(),
            code,
            message: message.to_string(),
            auth_required,
        }
    }
}

impl std::fmt::Display for AcpRequestError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} 失败", self.method)?;
        if let Some(code) = self.code {
            write!(f, " (ACP {code})")?;
        }
        write!(f, "：{}", self.message)
    }
}

impl std::error::Error for AcpRequestError {}

fn is_authentication_message(message: &str) -> bool {
    let headline = message
        .trim()
        .split([':', '.', '\n'])
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    matches!(
        headline.as_str(),
        "authentication required"
            | "auth_required"
            | "authentication is required"
            | "unauthenticated"
            | "not authenticated"
            | "not logged in"
            | "login required"
            | "sign-in required"
            | "sign in required"
            | "antigravity requires sign-in"
            | "invalid_grant"
    )
}

pub(crate) fn is_authentication_required(error: &anyhow::Error) -> bool {
    if let Some(error) = error.downcast_ref::<AcpRequestError>() {
        return error.auth_required;
    }
    error
        .chain()
        .any(|source| is_authentication_message(&source.to_string()))
}
