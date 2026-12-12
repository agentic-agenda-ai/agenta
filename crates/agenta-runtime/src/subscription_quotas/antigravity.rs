use super::{probe_command, ProbeResult, MAX_OUTPUT_BYTES};
use agenta_protocol::{RuntimeKind, SubscriptionQuotaLimit, SubscriptionQuotaStatus};
use chrono::{DateTime, Utc};
use serde_json::Value;
use std::collections::BTreeMap;
use std::io;
use std::path::Path;
use std::process::{Output, Stdio};
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command;

use SubscriptionQuotaStatus::{AuthRequired, Unavailable, Unsupported};

const MIN_USAGE_VERSION: (u64, u64, u64) = (1, 5, 22);
const VERSION_TIMEOUT: Duration = Duration::from_secs(3);
// The CLI refreshes quota over the network and can take tens of seconds
// before writing its JSON.
pub(super) const PROBE_TIMEOUT: Duration = Duration::from_secs(45);

pub(super) async fn probe(
    bin: Option<&Path>,
    cwd: &Path,
    configured: &BTreeMap<String, String>,
) -> ProbeResult {
    let Some(bin) = bin else {
        return Err(
            if crate::acp::antigravity_binary().is_some()
                || std::env::var("AGENTA_ANTIGRAVITY_ACP_CMD")
                    .is_ok_and(|cmd| !cmd.trim().is_empty())
            {
                Unsupported
            } else {
                Unavailable
            },
        );
    };
    let command = || probe_command(bin, cwd, RuntimeKind::Antigravity, configured);
    let version = tokio::time::timeout(VERSION_TIMEOUT, output(command().arg("--version")))
        .await
        .map_err(|_| {
            tracing::debug!("Antigravity quota version check timed out");
            Unavailable
        })??;
    if !version.status.success() {
        return Err(Unavailable);
    }
    if !supports_usage(&String::from_utf8_lossy(&version.stdout)).ok_or(Unavailable)? {
        return Err(Unsupported);
    }

    let started = Instant::now();
    let output = output(command().args(["usage", "--json"])).await?;
    tracing::debug!(
        elapsed_ms = started.elapsed().as_millis() as u64,
        exit_code = ?output.status.code(),
        "Antigravity quota command finished"
    );
    if output.status.success() {
        if let Ok(response) = serde_json::from_slice::<Value>(&output.stdout) {
            if let Ok(limits) = normalize(&response) {
                return Ok(limits);
            }
        }
    }
    Err(error_status(&output.stdout, &output.stderr))
}

async fn output(command: &mut Command) -> Result<Output, SubscriptionQuotaStatus> {
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|_| Unavailable)?;
    let stdout = child.stdout.take().ok_or(Unavailable)?;
    let stderr = child.stderr.take().ok_or(Unavailable)?;
    let (status, stdout, stderr) =
        tokio::try_join!(child.wait(), read_output(stdout), read_output(stderr))
            .map_err(|_| Unavailable)?;
    Ok(Output {
        status,
        stdout,
        stderr,
    })
}

async fn read_output(pipe: impl AsyncRead + Unpin) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    pipe.take(MAX_OUTPUT_BYTES + 1)
        .read_to_end(&mut bytes)
        .await?;
    if bytes.len() as u64 > MAX_OUTPUT_BYTES {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(bytes)
}

fn supports_usage(output: &str) -> Option<bool> {
    output.split_whitespace().find_map(|word| {
        let release = word.trim_start_matches('v').split('+').next()?;
        let version = release.split('-').next()?;
        let mut parts = version.split('.').map(str::parse::<u64>);
        let version = (
            parts.next()?.ok()?,
            parts.next()?.ok()?,
            parts.next()?.ok()?,
        );
        if parts.next().is_some() {
            return None;
        }
        Some(
            version > MIN_USAGE_VERSION || (version == MIN_USAGE_VERSION && !release.contains('-')),
        )
    })
}

fn error_status(stdout: &[u8], stderr: &[u8]) -> SubscriptionQuotaStatus {
    let message = format!(
        "{}\n{}",
        String::from_utf8_lossy(stdout),
        String::from_utf8_lossy(stderr),
    )
    .to_ascii_lowercase();
    if [
        "unknown command",
        "unknown subcommand",
        "unrecognized subcommand",
    ]
    .iter()
    .any(|text| message.contains(text))
        || (message.contains("api key")
            && [
                "not available",
                "unavailable",
                "not supported",
                "unsupported",
            ]
            .iter()
            .any(|text| message.contains(text)))
    {
        Unsupported
    } else if [
        "sign in",
        "not logged in",
        "not authenticated",
        "authentication required",
        "login required",
        "invalid_grant",
        "401 unauthorized",
    ]
    .iter()
    .any(|text| message.contains(text))
    {
        AuthRequired
    } else {
        Unavailable
    }
}

fn normalize(response: &Value) -> ProbeResult {
    let groups = response
        .pointer("/command/data/groups")
        .and_then(Value::as_array)
        .ok_or(Unavailable)?;
    let mut limits = Vec::new();
    for group in groups {
        let Some(name) = group["name"].as_str() else {
            continue;
        };
        if let Some(buckets) = group["buckets"].as_array() {
            limits.extend(
                buckets
                    .iter()
                    .filter_map(|bucket| normalize_bucket(name, bucket)),
            );
        }
    }
    if limits.is_empty() {
        Err(Unavailable)
    } else {
        Ok(limits)
    }
}

fn normalize_bucket(group: &str, bucket: &Value) -> Option<SubscriptionQuotaLimit> {
    let id = bucket["id"].as_str()?;
    let name = bucket["name"].as_str()?;
    let remaining_percent = bucket["remaining_fraction"]
        .as_f64()
        .filter(|fraction| (0.0..=1.0).contains(fraction))
        .map(|fraction| fraction * 100.0);
    let remaining = bucket["remaining_count"]
        .as_f64()
        .or_else(|| bucket["remaining"].as_f64());
    let limit = bucket["limit_count"]
        .as_f64()
        .or_else(|| bucket["limit"].as_f64());
    if remaining_percent.is_none() && remaining.is_none() {
        return None;
    }
    Some(SubscriptionQuotaLimit {
        id: format!("{group}:{id}"),
        label: format!("{group} · {name}"),
        remaining_percent,
        remaining,
        limit,
        unit: bucket["unit"].as_str().map(str::to_owned),
        reset_at: bucket["reset_time"]
            .as_str()
            .and_then(|value| DateTime::parse_from_rfc3339(value).ok())
            .map(|timestamp| timestamp.with_timezone(&Utc)),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn normalizes_the_usage_command_envelope_with_multiple_model_groups() {
        let response = json!({
            "conversation_id": "fixture",
            "status": "completed",
            "num_turns": 0,
            "usage": {"total_tokens": 0},
            "command": {"name": "usage", "data": {"description": "Model quotas", "groups": [
                {"name": "Gemini Pro", "buckets": [
                    {"id": "weekly", "name": "Weekly Limit Remaining", "window": "weekly",
                     "remaining_fraction": 0.75, "reset_time": "2026-12-16T14:00:00+08:00"},
                    {"id": "five_hour", "name": "Five Hour Limit Remaining", "window": "five_hour",
                     "remaining_fraction": 0}
                ]},
                {"name": "Claude and GPT", "buckets": [
                    {"id": "weekly", "name": "Weekly Limit Remaining", "window": "weekly",
                     "remaining_fraction": 1.0, "reset_time": "2026-12-17T02:00:00Z"}
                ]}
            ]}}
        });
        let limits = normalize(&response).unwrap();
        assert_eq!(limits.len(), 3);
        assert_eq!(limits[0].id, "Gemini Pro:weekly");
        assert_eq!(limits[0].label, "Gemini Pro · Weekly Limit Remaining");
        assert_eq!(limits[0].remaining_percent, Some(75.0));
        assert_eq!(limits[1].remaining_percent, Some(0.0));
        assert!(limits[1].reset_at.is_none());
        assert_eq!(limits[2].id, "Claude and GPT:weekly");
        assert_eq!(limits[2].remaining_percent, Some(100.0));
        assert_eq!(
            serde_json::to_value(&limits[0]).unwrap()["resetAt"],
            "2026-12-16T06:00:00Z"
        );
    }

    #[test]
    fn supports_count_buckets_and_rejects_invalid_or_missing_measurements() {
        let counted = json!({
            "id": "messages", "name": "Requests Remaining",
            "remaining_count": 12, "limit_count": 50, "unit": "requests"
        });
        let limit = normalize_bucket("Model", &counted).unwrap();
        assert_eq!(limit.remaining, Some(12.0));
        assert_eq!(limit.limit, Some(50.0));
        assert_eq!(limit.unit.as_deref(), Some("requests"));
        assert!(limit.remaining_percent.is_none());
        assert!(normalize_bucket(
            "Model",
            &json!({"id": "other", "name": "Quota", "remaining_fraction": -1}),
        )
        .is_none());
        assert_eq!(
            normalize(&json!({"command": {"name": "usage", "data": {"groups": []}}})),
            Err(Unavailable)
        );
    }

    #[test]
    fn requires_a_version_with_the_read_only_command() {
        assert_eq!(supports_usage("antigravity 1.5.21"), Some(false));
        assert_eq!(supports_usage("Antigravity CLI v1.5.22"), Some(true));
        assert_eq!(supports_usage("1.5.22-rc.1"), Some(false));
        assert_eq!(supports_usage("1.5.22+local-build"), Some(true));
        assert_eq!(supports_usage("1.5.27"), Some(true));
        assert_eq!(supports_usage("invalid version"), None);
    }

    #[test]
    fn classifies_cli_errors() {
        assert_eq!(error_status(b"", b"Sign in to continue."), AuthRequired);
        assert_eq!(
            error_status(b"Usage is not available with a Gemini API key", b""),
            Unsupported
        );
        assert_eq!(error_status(b"", b"Unknown command: usage"), Unsupported);
        assert_eq!(error_status(b"", b"Connection timed out"), Unavailable);
    }
}
