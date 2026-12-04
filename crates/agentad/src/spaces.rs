pub(crate) mod credentials;
pub(crate) mod memberships;

use crate::{rpc, state::AppState, ws::bearer_token};
use agenta_core::spaces::{self, Access, AccessDenied, Redemption, Reply};
use agenta_protocol::{
    RpcError, SpaceAgentAccept, SpaceAgentRegistration, SpaceOperation, SpaceWorkerOperation,
};
use anyhow::{ensure, Context, Result};
use axum::{
    extract::{rejection::JsonRejection, DefaultBodyLimit, Path, State},
    http::{header, HeaderMap, StatusCode},
    middleware::map_response,
    response::{Html, IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use url::Url;
use uuid::Uuid;

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/spaces/page.js",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "text/javascript; charset=utf-8")],
                    include_str!("spaces/page.js"),
                )
            }),
        )
        .route(
            "/spaces/page.css",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "text/css; charset=utf-8")],
                    include_str!("spaces/page.css"),
                )
            }),
        )
        .route(
            "/spaces/{id}",
            get(|Path(_): Path<Uuid>| async { Html(include_str!("spaces/page.html")) }),
        )
        .route("/spaces/{id}/join", post(join))
        .route("/spaces/{id}/rpc", post(member))
        .route("/spaces/{id}/agent-accept", post(agent_accept))
        .route("/spaces/{id}/worker", post(worker))
        .layer(DefaultBodyLimit::max(256 * 1024))
        .layer(map_response(private_response))
}

async fn private_response(mut response: Response) -> Response {
    let headers = response.headers_mut();
    headers.insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
    headers.insert(header::REFERRER_POLICY, "no-referrer".parse().unwrap());
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, "nosniff".parse().unwrap());
    headers.insert(header::CONTENT_SECURITY_POLICY,
        "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"
            .parse().unwrap());
    response
}

fn base(port: u16) -> Result<Url> {
    match std::env::var("AGENTA_COLLABORATION_BASE") {
        Ok(value) => https_origin(&value),
        Err(std::env::VarError::NotPresent) => {
            Ok(Url::parse(&format!("http://127.0.0.1:{port}/"))?)
        }
        Err(_) => anyhow::bail!("协作地址必须为 HTTPS 源地址"),
    }
}

fn https_origin(value: &str) -> Result<Url> {
    let url = Url::parse(value)
        .ok()
        .context("协作地址必须为 HTTPS 源地址")?;
    ensure!(
        url.scheme() == "https"
            && url.host_str().is_some()
            && url.username().is_empty()
            && url.password().is_none()
            && url.path() == "/"
            && url.query().is_none()
            && url.fragment().is_none(),
        "协作地址必须为 HTTPS 源地址"
    );
    Ok(url)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct MemberRequest {
    method: String,
    params: Option<Value>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CreateParams {
    name: String,
}

fn scoped_operation(
    method: &str,
    mut params: Value,
    scope: Option<Uuid>,
) -> Result<(Uuid, SpaceOperation, Value)> {
    let fields = params.as_object_mut().context("params 必须是对象")?;
    let provided = fields
        .remove("spaceId")
        .map(serde_json::from_value::<Uuid>)
        .transpose()
        .context("spaceId 无效")?;
    if let Some(scope) = scope {
        ensure!(
            provided.is_none_or(|provided| provided == scope),
            "spaceId 与请求路径不一致"
        );
    }
    let id = scope.or(provided).context("缺少 spaceId")?;
    let operation = serde_json::from_value(json!({ "method": method, "params": params }))
        .context("空间操作或参数无效")?;
    Ok((id, operation, params))
}

pub async fn desktop(
    state: &AppState,
    method: &str,
    params: Option<Value>,
) -> Result<Value, RpcError> {
    match method {
        "space.list" => rpc::to_value(memberships::list(state).await?),
        "space.join" => rpc::to_value(memberships::join(state, rpc::parse(params)?).await?),
        "space.create" => {
            let params: CreateParams = rpc::parse(params)?;
            rpc::to_value(
                spaces::create(&state.store, &params.name)
                    .await
                    .map_err(owner_error)?,
            )
        }
        _ => {
            let (id, operation, params) =
                scoped_operation(method, params.unwrap_or_else(|| json!({})), None)
                    .map_err(rpc::invalid_params)?;
            if spaces::is_local(&state.store, &id.to_string())
                .await
                .map_err(owner_error)?
            {
                call(state, id, Access::Owner, operation)
                    .await
                    .map_err(owner_error)
            } else {
                memberships::forward(state, id, method, params).await
            }
        }
    }
}

async fn call(
    state: &AppState,
    id: Uuid,
    access: Access<'_>,
    operation: SpaceOperation,
) -> Result<Value> {
    let origin = matches!(
        operation,
        SpaceOperation::Invite { .. } | SpaceOperation::AgentInvite { .. }
    )
    .then(|| base(state.port))
    .transpose()?;
    match spaces::operate(&state.store, &id.to_string(), access, operation).await? {
        Reply::Value(value) => Ok(value),
        Reply::Invite {
            secret,
            agent,
            project_id,
        } => {
            let suffix = if agent { "/agent-accept" } else { "" };
            let mut url = origin
                .expect("only invitation operations return a secret")
                .join(&format!("spaces/{id}{suffix}"))?;
            if let Some(project) = project_id {
                url.query_pairs_mut().append_pair("project", &project);
            }
            url.set_fragment(Some(&secret));
            Ok(json!({ "url": url.as_str() }))
        }
    }
}

fn credential(headers: &HeaderMap) -> Result<&str> {
    bearer_token(headers)
        .filter(|token| token.len() == 72)
        .context(AccessDenied)
}

fn internal(error: &anyhow::Error) -> bool {
    error.is::<sqlx::Error>() || error.is::<serde_json::Error>()
}

fn owner_error(error: anyhow::Error) -> RpcError {
    if internal(&error) {
        tracing::error!(%error, "space persistence error");
        rpc::internal("协作空间暂不可用")
    } else {
        rpc::conflict(error)
    }
}

fn rejected(error: anyhow::Error) -> Response {
    if error.is::<AccessDenied>() {
        rejection(StatusCode::UNAUTHORIZED, &error.to_string())
    } else if internal(&error) {
        tracing::error!(%error, "space persistence error");
        rejection(StatusCode::INTERNAL_SERVER_ERROR, "协作空间暂不可用")
    } else {
        rejection(StatusCode::CONFLICT, &error.to_string())
    }
}

fn rejection(status: StatusCode, message: &str) -> Response {
    (status, Json(json!({ "error": { "message": message } }))).into_response()
}

fn respond(result: Result<Value>) -> Response {
    match result {
        Ok(value) => Json(value).into_response(),
        Err(error) => rejected(error),
    }
}

fn bad_json(error: JsonRejection) -> Response {
    rejection(error.status(), "请求 JSON 无效或超过限制")
}

async fn join(State(state): State<AppState>, Path(id): Path<Uuid>, headers: HeaderMap) -> Response {
    respond(
        async {
            let registration = spaces::redeem(
                &state.store,
                &id.to_string(),
                credential(&headers)?,
                Redemption::Member,
            )
            .await?;
            Ok(json!({
                "credential": registration.credential,
                "space": registration.space,
                "projectId": registration.project_id,
            }))
        }
        .await,
    )
}

async fn member(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    headers: HeaderMap,
    body: Result<Json<MemberRequest>, JsonRejection>,
) -> Response {
    let Json(request) = match body {
        Ok(request) => request,
        Err(error) => return bad_json(error),
    };
    let (_, operation, _) = match scoped_operation(
        &request.method,
        request.params.unwrap_or_else(|| json!({})),
        Some(id),
    ) {
        Ok(parsed) => parsed,
        Err(error) => return rejection(StatusCode::BAD_REQUEST, &error.to_string()),
    };
    respond(
        async {
            let result = call(&state, id, Access::Member(credential(&headers)?), operation).await?;
            Ok(json!({ "result": result }))
        }
        .await,
    )
}

async fn agent_accept(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    headers: HeaderMap,
    body: Result<Json<SpaceAgentAccept>, JsonRejection>,
) -> Response {
    let Json(params) = match body {
        Ok(params) => params,
        Err(error) => return bad_json(error),
    };
    respond(
        async {
            let registration = spaces::redeem(
                &state.store,
                &id.to_string(),
                credential(&headers)?,
                Redemption::Agent(params),
            )
            .await?;
            Ok(json!(SpaceAgentRegistration {
                credential: registration.credential,
                project_id: registration.project_id,
                agent_id: registration
                    .agent_id
                    .expect("Agent redemption returns an Agent id"),
            }))
        }
        .await,
    )
}

async fn worker(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    headers: HeaderMap,
    body: Result<Json<SpaceWorkerOperation>, JsonRejection>,
) -> Response {
    let Json(operation) = match body {
        Ok(operation) => operation,
        Err(error) => return bad_json(error),
    };
    respond(
        async {
            let result = spaces::worker(
                &state.store,
                &id.to_string(),
                credential(&headers)?,
                operation,
            )
            .await?;
            Ok(json!({ "result": result }))
        }
        .await,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn external_base_is_an_explicit_https_origin() {
        assert_eq!(
            https_origin("https://review.example:8443")
                .unwrap()
                .as_str(),
            "https://review.example:8443/"
        );
        for invalid in [
            "http://example.com",
            "https://x:y@example.com",
            "https://example.com/forward",
            "https://example.com/?token=foo",
            "https://example.com/#foo",
        ] {
            assert!(https_origin(invalid).is_err(), "{invalid}");
        }
    }
}
