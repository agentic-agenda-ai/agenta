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
    if query.token.as_deref() != Some(state.asset_token.as_str())
        || !super::origin_allowed(&headers)
    {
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
