use super::{probe_command, ProbeResult, MAX_OUTPUT_BYTES};
use crate::codex::{rate_limit_buckets, ACCOUNT_RATE_LIMITS_READ};
use agenta_protocol::{RuntimeKind, SubscriptionQuotaLimit, SubscriptionQuotaStatus};
use chrono::DateTime;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::Path;
use std::process::Stdio;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::process::ChildStdin;

use SubscriptionQuotaStatus::{AuthRequired, Unavailable, Unsupported};

pub(super) async fn probe(
    bin: Option<&Path>,
    cwd: &Path,
    codex_home: &Path,
    configured: &BTreeMap<String, String>,
) -> ProbeResult {
    let bin = bin.ok_or(Unavailable)?;
    let mut child = probe_command(bin, cwd, RuntimeKind::Codex, configured)
        .arg("app-server")
        .env("CODEX_HOME", codex_home)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| Unavailable)?;
    let mut stdin = child.stdin.take().ok_or(Unavailable)?;
    let stdout = child.stdout.take().ok_or(Unavailable)?;
    let mut lines = BufReader::new(stdout.take(MAX_OUTPUT_BYTES)).lines();

    request(
        &mut stdin,
        &mut lines,
        1,
        "initialize",
        json!({
            "clientInfo": {
                "name": "agenta",
                "title": "Agenta",
                "version": env!("CARGO_PKG_VERSION"),
            },
        }),
    )
    .await?;
    send(
        &mut stdin,
        json!({"jsonrpc": "2.0", "method": "initialized"}),
    )
    .await?;
    let account = request(
        &mut stdin,
        &mut lines,
        2,
        "account/read",
        json!({"refreshToken": false}),
    )
    .await?;
    check_account(&account)?;
    let response = request(
        &mut stdin,
        &mut lines,
        3,
        ACCOUNT_RATE_LIMITS_READ,
        Value::Null,
    )
    .await?;
    normalize(&response)
}

async fn send(stdin: &mut ChildStdin, message: Value) -> Result<(), SubscriptionQuotaStatus> {
    let mut line = message.to_string().into_bytes();
    line.push(b'\n');
    stdin.write_all(&line).await.map_err(|_| Unavailable)
}

async fn request(
    stdin: &mut ChildStdin,
    lines: &mut Lines<impl AsyncBufRead + Unpin>,
    id: u64,
    method: &str,
    params: Value,
) -> Result<Value, SubscriptionQuotaStatus> {
    send(
        stdin,
        json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}),
    )
    .await?;
    while let Some(line) = lines.next_line().await.map_err(|_| Unavailable)? {
        let Ok(mut message) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if message["method"] == "account/chatgptAuthTokens/refresh" {
            return Err(AuthRequired);
        }
        if message["id"].as_u64() == Some(id) && message.get("method").is_none() {
            return match message.get("error") {
                Some(error) => Err(error_status(error)),
                None => message
                    .as_object_mut()
                    .and_then(|response| response.remove("result"))
                    .ok_or(Unavailable),
            };
        }
    }
    Err(Unavailable)
}

fn check_account(response: &Value) -> Result<(), SubscriptionQuotaStatus> {
    let account = response.get("account").ok_or(Unavailable)?;
    if account.is_null() {
        return Err(if response["requiresOpenaiAuth"] == false {
            Unsupported
        } else {
            AuthRequired
        });
    }
    match account["type"].as_str() {
        Some("apiKey" | "bedrock" | "bedrockApiKey") => Err(Unsupported),
        Some(_) => Ok(()),
        None => Err(Unavailable),
    }
}

fn error_status(error: &Value) -> SubscriptionQuotaStatus {
    let message = error["message"].as_str().unwrap_or("").to_ascii_lowercase();
    if error["code"].as_i64() == Some(-32601)
        || message.contains("only available for chatgpt")
        || message.contains("only supported for chatgpt")
    {
        Unsupported
    } else if error["code"].as_i64() == Some(401)
        || message.contains("401 unauthorized")
        || message.contains("not logged in")
        || message.contains("not authenticated")
        || message.contains("authentication required")
    {
        AuthRequired
    } else {
        Unavailable
    }
}

fn normalize(response: &Value) -> ProbeResult {
    let mut limits = Vec::new();
    for bucket in rate_limit_buckets(response) {
        let id = bucket["limitId"].as_str().unwrap_or("codex");
        let name = bucket["limitName"]
            .as_str()
            .filter(|name| !name.is_empty())
            .unwrap_or(if id == "codex" { "Codex" } else { id });
        for (key, default_label) in [("primary", "Primary"), ("secondary", "Secondary")] {
            let window = &bucket[key];
            let Some(used) = window["usedPercent"].as_u64() else {
                continue;
            };
            let length = match window["windowDurationMins"].as_u64() {
                Some(minutes) if minutes > 0 && minutes % 1440 == 0 => {
                    format!("{}d", minutes / 1440)
                }
                Some(minutes) if minutes > 0 && minutes % 60 == 0 => {
                    format!("{}h", minutes / 60)
                }
                Some(minutes) if minutes > 0 => format!("{minutes}m"),
                _ => default_label.to_owned(),
            };
            limits.push(SubscriptionQuotaLimit {
                id: format!("{id}:{key}"),
                label: format!("{name} · {length}"),
                remaining_percent: Some(100_u64.saturating_sub(used) as f64),
                remaining: None,
                limit: None,
                unit: None,
                reset_at: window["resetsAt"]
                    .as_i64()
                    .filter(|seconds| *seconds > 0)
                    .and_then(|seconds| DateTime::from_timestamp(seconds, 0)),
            });
        }
    }
    if limits.is_empty() {
        Err(Unavailable)
    } else {
        Ok(limits)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_chatgpt_windows_and_ignores_the_duplicated_legacy_bucket() {
        let codex = json!({
            "limitId": "codex", "limitName": null,
            "primary": {"usedPercent": 35, "windowDurationMins": 300, "resetsAt": 1730947200},
            "secondary": {"usedPercent": 100, "windowDurationMins": 10080, "resetsAt": 1731283200},
            "credits": {"hasCredits": true, "unlimited": false, "balance": "42"},
            "planType": "plus"
        });
        let response = json!({
            "rateLimits": codex,
            "rateLimitsByLimitId": {
                "codex": codex,
                "codex_other": {
                    "limitId": null, "limitName": "Other models",
                    "primary": {"usedPercent": 105, "windowDurationMins": 60, "resetsAt": null},
                    "secondary": null
                }
            },
            "accountId": "ignored-account",
            "rateLimitResetCredits": {"availableCount": 2}
        });
        let limits = normalize(&response).unwrap();
        assert_eq!(limits.len(), 3);
        assert_eq!(limits[0].id, "codex:primary");
        assert_eq!(limits[0].label, "Codex · 5h");
        assert_eq!(limits[0].remaining_percent, Some(65.0));
        assert_eq!(limits[0].reset_at, DateTime::from_timestamp(1730947200, 0));
        assert_eq!(limits[1].label, "Codex · 7d");
        assert_eq!(limits[1].remaining_percent, Some(0.0));
        assert_eq!(limits[2].id, "codex_other:primary");
        assert_eq!(limits[2].label, "Other models · 1h");
        assert_eq!(limits[2].remaining_percent, Some(0.0));
        assert!(limits[2].reset_at.is_none());

        let encoded = serde_json::to_value(&limits[0]).unwrap();
        assert_eq!(encoded["resetAt"], "2024-11-07T02:40:00Z");
        for key in ["remaining", "limit", "unit", "accountId", "credits"] {
            assert!(encoded.get(key).is_none());
        }
    }

    #[test]
    fn legacy_bucket_without_a_named_window_is_usable() {
        let response = json!({
            "rateLimits": {"primary": {"usedPercent": 0}, "secondary": null}
        });
        let limits = normalize(&response).unwrap();
        assert_eq!(limits[0].id, "codex:primary");
        assert_eq!(limits[0].remaining_percent, Some(100.0));
        assert!(limits[0].reset_at.is_none());
        assert_eq!(normalize(&json!({"rateLimits": null})), Err(Unavailable));
    }

    #[test]
    fn classifies_account_and_rpc_errors_without_returning_provider_details() {
        assert_eq!(
            check_account(&json!({"account": null, "requiresOpenaiAuth": true})),
            Err(AuthRequired)
        );
        assert_eq!(
            check_account(&json!({"account": {"type": "apiKey"}, "requiresOpenaiAuth": true})),
            Err(Unsupported)
        );
        assert_eq!(
            check_account(
                &json!({"account": {"type": "chatgpt", "email": "fixture@example.test"}})
            ),
            Ok(())
        );
        assert_eq!(error_status(&json!({"code": -32601})), Unsupported);
        assert_eq!(
            error_status(&json!({"code": -32603, "message": "HTTP status 401 Unauthorized"})),
            AuthRequired
        );
        assert_eq!(error_status(&json!({"code": -32603})), Unavailable);
    }
}
