use serde::de::DeserializeOwned;
use serde_json::Value;
use std::{process::Stdio, time::Duration};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use url::{Host, Url};
use uuid::Uuid;

const RESPONSE_LIMIT: u64 = 128 * 1024;

pub(crate) struct Invite {
    pub source: Url,
    pub token: String,
    pub project_id: Option<String>,
}

pub(crate) fn bearer(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 512
        && value.bytes().any(|b| b.is_ascii_alphanumeric())
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-._~+/=".contains(&b))
}

pub(crate) fn invite(value: &str) -> Option<Invite> {
    parse_invite(value, Some("agent-accept"))
}

pub(crate) fn member_invite(value: &str) -> Option<(Uuid, Invite)> {
    let mut invite = parse_invite(value, None)?;
    let id = Uuid::parse_str(invite.source.path_segments()?.next_back()?).ok()?;
    invite.source.set_path(&format!("/spaces/{id}"));
    Some((id, invite))
}

fn parse_invite(value: &str, expected_action: Option<&str>) -> Option<Invite> {
    if value.len() > 2048 || value.contains(['\r', '\n', '\t', '\\']) {
        return None;
    }
    let value = value.trim();
    let (scheme, _) = value.split_once("://")?;
    if !scheme.eq_ignore_ascii_case("https") && !scheme.eq_ignore_ascii_case("http") {
        return None;
    }
    let mut url = Url::parse(value).ok()?;
    let loopback = match url.host()? {
        Host::Ipv4(addr) => addr.is_loopback(),
        Host::Ipv6(addr) => addr.is_loopback(),
        Host::Domain(name) => name == "localhost",
    };
    if !(url.scheme() == "https" || (url.scheme() == "http" && loopback))
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return None;
    }
    let (prefix, space, action) = {
        let mut segments = url.path_segments()?;
        let values = (segments.next()?, segments.next()?, segments.next());
        if segments.next().is_some() {
            return None;
        }
        values
    };
    if prefix != "spaces"
        || action != expected_action
        || space.is_empty()
        || space.len() > 128
        || !space
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
    {
        return None;
    }
    let token = url.fragment()?.to_owned();
    if !bearer(&token) {
        return None;
    }
    let path = format!("/spaces/{space}");
    let project_id = if let Some(query) = url.query() {
        let project = query.strip_prefix("project=")?;
        Some(Uuid::parse_str(project).ok()?.to_string())
    } else {
        None
    };
    url.set_path(&path);
    url.set_query(None);
    url.set_fragment(None);
    Some(Invite {
        source: url,
        token,
        project_id,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Error {
    Authorization,
    Stale,
    InvalidRequest,
    Unavailable,
    InvalidReply,
}

impl std::fmt::Display for Error {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(match self {
            Self::Authorization => "协作空间服务器拒绝了授权，邀请可能已使用或共享已被撤销",
            Self::Stale | Self::InvalidRequest => "协作空间服务器已拒绝当前请求或租约",
            Self::Unavailable => "无法连接协作空间服务器",
            Self::InvalidReply => "协作空间服务器 返回了无效响应",
        })
    }
}

pub(crate) async fn post<T: DeserializeOwned>(
    source: &Url,
    endpoint: &str,
    token: &str,
    body: &Value,
) -> Result<T, Error> {
    post_with_limit(source, endpoint, token, body, RESPONSE_LIMIT).await
}

pub(crate) async fn post_member<T: DeserializeOwned>(
    source: &Url,
    endpoint: &str,
    token: &str,
    body: &Value,
) -> Result<T, Error> {
    post_with_limit(source, endpoint, token, body, 4 * 1024 * 1024).await
}

async fn post_with_limit<T: DeserializeOwned>(
    source: &Url,
    endpoint: &str,
    token: &str,
    body: &Value,
    response_limit: u64,
) -> Result<T, Error> {
    if !bearer(token) {
        return Err(Error::Authorization);
    }
    let target = format!("{}/{endpoint}", source.as_str().trim_end_matches('/'));
    let protocol = if source.scheme() == "https" {
        "=https"
    } else {
        "=http"
    };
    let mut command = tokio::process::Command::new("/usr/bin/curl");
    command.args([
        "--disable", // Ignore ~/.curlrc, including redirect and insecure TLS settings.
        "--silent",
        "--globoff",
        "--proto",
        protocol,
        "--noproxy",
        "*",
        "--max-time",
        "5",
        "--max-filesize",
        &response_limit.to_string(),
        "--request",
        "POST",
        "--write-out",
        "\n%{http_code}",
        "--url",
        &target,
        "--config",
        "-",
    ]);
    if source.scheme() == "http" && source.host_str() == Some("localhost") {
        command.arg("--resolve").arg(format!(
            "localhost:{}:127.0.0.1",
            source.port_or_known_default().unwrap_or(80)
        ));
    }
    let mut child = command
        .env_remove("SSLKEYLOGFILE")
        .env_remove("CURL_CA_BUNDLE")
        .env_remove("SSL_CERT_FILE")
        .env_remove("SSL_CERT_DIR")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| Error::Unavailable)?;

    // curl config accepts quoted strings with the backslash escapes used here by JSON.
    // Both the bearer and the request body stay off the command line.
    let data = serde_json::to_string(&body.to_string()).map_err(|_| Error::InvalidReply)?;
    let config = format!(
        "header = \"Authorization: Bearer {token}\"\nheader = \"Content-Type: application/json\"\ndata-binary = {data}\n"
    );
    let mut stdin = child.stdin.take().ok_or(Error::Unavailable)?;
    let mut stdout = child
        .stdout
        .take()
        .ok_or(Error::Unavailable)?
        .take(response_limit + 5);
    let mut output = Vec::new();
    let ((), ()) = tokio::time::timeout(Duration::from_secs(6), async {
        tokio::try_join!(
            async {
                stdin.write_all(config.as_bytes()).await?;
                drop(stdin);
                Ok::<_, std::io::Error>(())
            },
            async {
                stdout.read_to_end(&mut output).await?;
                Ok(())
            },
        )
    })
    .await
    .map_err(|_| Error::Unavailable)?
    .map_err(|_| Error::Unavailable)?;
    if output.len() as u64 > response_limit + 4 {
        return Err(Error::InvalidReply);
    }
    if !tokio::time::timeout(Duration::from_secs(1), child.wait())
        .await
        .map_err(|_| Error::Unavailable)?
        .map_err(|_| Error::Unavailable)?
        .success()
    {
        return Err(Error::Unavailable);
    }
    let Some((index, _)) = output.iter().enumerate().rev().find(|(_, b)| **b == b'\n') else {
        return Err(Error::InvalidReply);
    };
    match &output[index + 1..] {
        [b'2', b'0'..=b'9', b'0'..=b'9'] => {
            serde_json::from_slice(&output[..index]).map_err(|_| Error::InvalidReply)
        }
        b"401" | b"403" => Err(Error::Authorization),
        b"400" | b"404" | b"409" | b"410" => Err(Error::Stale),
        b"422" => Err(Error::InvalidRequest),
        [b'5', ..] | b"429" => Err(Error::Unavailable),
        _ => Err(Error::InvalidReply),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_explicit_https_and_loopback() {
        for value in [
            "https://example.test:8443/spaces/a_1/agent-accept#secret-token",
            "http://127.0.0.1:1234/spaces/ab/agent-accept#secret",
            "http://[::1]/spaces/ab/agent-accept#secret",
            "http://localhost/spaces/ab/agent-accept#secret",
        ] {
            let parsed = invite(value).unwrap();
            assert!(!parsed.source.as_str().contains("secret"));
            assert!(!parsed.source.as_str().ends_with("agent-accept"));
        }
    }

    #[test]
    fn rejects_other_invites_and_unsafe_authorities() {
        for value in [
            "http://example.test/spaces/ab/agent-accept#secret",
            "https:example.test/spaces/ab/agent-accept#secret",
            "https://user@example.test/spaces/ab/agent-accept#secret",
            "https://example.test/spaces/a%2fb/agent-accept#secret",
            "https://example.test/spaces/ab/agent-accept?next=evil#secret",
            "https://example.test/spaces/ab#secret",
            "https://example.test/spaces/ab/agent-accept#secret%0d%0aHeader",
        ] {
            assert!(invite(value).is_none(), "{value}");
        }
    }
}
