//! Unprivileged document reads. Never pass the RPC bearer to a DOM node.
use crate::{conversation_artifacts, state::AppState};
use agenta_protocol::ArtifactSource;
use axum::{
    body::Body,
    extract::{Path, Query, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use std::time::UNIX_EPOCH;
use tokio::io::AsyncReadExt;

const MAX_IMAGE: u64 = 20 * 1024 * 1024;
const SVG_POLICY: &str = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct AssetQuery {
    token: Option<String>,
    base_path: Option<String>,
}

pub(super) async fn read(
    State(state): State<AppState>,
    Path((session, source, path)): Path<(String, String, String)>,
    Query(query): Query<AssetQuery>,
    headers: HeaderMap,
) -> Result<Response, StatusCode> {
    if !super::origin_allowed(&headers) {
        return Err(StatusCode::UNAUTHORIZED);
    }
    if source == "workspace" && query.token.is_none() {
        if let Some(scope) = path.strip_prefix(".preview/") {
            return frame(&state, &session, scope, &headers)
                .await
                .ok_or(StatusCode::NOT_FOUND);
        }
    }
    if query.token.as_deref() != Some(state.asset_token.as_str()) {
        return Err(StatusCode::UNAUTHORIZED);
    }
    let source = match source.as_str() {
        "workspace" => ArtifactSource::Workspace,
        "antigravity" => ArtifactSource::Antigravity,
        _ => return Err(StatusCode::NOT_FOUND),
    };
    let (file, mime) = conversation_artifacts::open_asset(
        &state,
        &session,
        source,
        &path,
        query.base_path.as_deref(),
    )
    .await
    .map_err(|_| StatusCode::NOT_FOUND)?;
    let mut response = stream_file(file, mime, &headers, MAX_IMAGE)?;
    // file: renderers use Origin: null. CORS mode allows CORP same-site
    // without weakening the policy for ambient cross-origin image requests.
    if let Some(origin) = headers.get(header::ORIGIN) {
        response
            .headers_mut()
            .insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin.clone());
    }
    Ok(response)
}

fn stream_file(
    file: std::fs::File,
    mime: &'static str,
    headers: &HeaderMap,
    limit: u64,
) -> Result<Response, StatusCode> {
    let meta = file.metadata().map_err(|_| StatusCode::NOT_FOUND)?;
    let len = meta.len();
    if !meta.is_file() || len > limit {
        return Err(StatusCode::PAYLOAD_TOO_LARGE);
    }
    let modified = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|t| t.as_nanos())
        .unwrap_or_default();
    let etag = format!(r#""{len:x}-{modified:x}""#);
    let mut response = if headers
        .get(header::IF_NONE_MATCH)
        .is_some_and(|v| v.as_bytes() == etag.as_bytes())
    {
        StatusCode::NOT_MODIFIED.into_response()
    } else {
        // Bound the descriptor as well as its initial length in case it grows mid-read.
        let reader = tokio::fs::File::from_std(file).take(len);
        let chunks = futures::stream::try_unfold(reader, |mut reader| async move {
            let mut bytes = vec![0; 64 * 1024];
            let n = reader.read(&mut bytes).await?;
            bytes.truncate(n);
            Ok::<_, std::io::Error>((n > 0).then_some((bytes, reader)))
        });
        let mut response = Response::new(Body::from_stream(chunks));
        response
            .headers_mut()
            .insert(header::CONTENT_LENGTH, len.into());
        response
    };
    let h = response.headers_mut();
    h.insert(header::CONTENT_TYPE, mime.parse().unwrap());
    h.insert(header::ETAG, etag.parse().unwrap());
    h.insert(header::CACHE_CONTROL, "no-cache".parse().unwrap());
    h.insert(header::VARY, "Origin".parse().unwrap());
    h.insert(header::X_CONTENT_TYPE_OPTIONS, "nosniff".parse().unwrap());
    h.insert(header::REFERRER_POLICY, "no-referrer".parse().unwrap());
    h.insert("cross-origin-resource-policy", "same-site".parse().unwrap());
    if mime == "image/svg+xml" {
        h.insert(header::CONTENT_SECURITY_POLICY, SVG_POLICY.parse().unwrap());
    }
    Ok(response)
}

// The sandbox can see its location, so a URL must never carry the asset
// token here. A MAC binds its resource prefix to exactly one session/document.
async fn frame(
    state: &AppState,
    session: &str,
    path: &str,
    headers: &HeaderMap,
) -> Option<Response> {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
    use hmac::{Hmac, Mac};
    use sha2::Sha256;

    let (signature, rest) = path.split_once('/')?;
    let (encoded, relative) = rest.split_once('/')?;
    uuid::Uuid::parse_str(session).ok()?;
    let grant = format!("/artifacts/{session}/workspace/.preview/{encoded}/");
    let mut mac = Hmac::<Sha256>::new_from_slice(state.asset_token.as_bytes()).ok()?;
    mac.update(grant.as_bytes());
    mac.verify_slice(&B64.decode(signature).ok()?).ok()?;
    let document = String::from_utf8(B64.decode(encoded).ok()?).ok()?;
    let (file, mime) = conversation_artifacts::open_frame_resource(
        state,
        session,
        document.into(),
        relative.into(),
    )
    .await?;
    let mut response = stream_file(file, mime, headers, MAX_IMAGE).ok()?;
    let h = response.headers_mut();
    // A sandbox without allow-same-origin issues credentialless Origin:null fetches.
    h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, "null".parse().ok()?);
    if mime.starts_with("text/html") {
        let port = headers
            .get(header::HOST)?
            .to_str()
            .ok()?
            .strip_prefix("127.0.0.1:")?
            .parse::<u16>()
            .ok()?;
        let scope = format!(
            "http://127.0.0.1:{port}/artifacts/{session}/workspace/.preview/{signature}/{encoded}/"
        );
        let csp = format!("sandbox allow-scripts; default-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; worker-src 'none'; object-src 'none'; connect-src {scope}; img-src data: blob: {scope}; style-src 'unsafe-inline' {scope}; script-src 'unsafe-inline' {scope}; font-src data:; media-src data: blob:");
        h.insert(header::CONTENT_SECURITY_POLICY, csp.parse().ok()?);
        h.insert("x-dns-prefetch-control", "off".parse().ok()?);
    }
    Some(response)
}
