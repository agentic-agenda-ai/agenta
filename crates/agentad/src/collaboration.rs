use crate::{rpc, state::AppState, ws::bearer_token};
use agenta_core::collaboration::{self, AccessDenied};
use agenta_protocol::{
    PublishTodoReviewParams, RpcError, ServerEvent, TodoInvite, TodoInviteParams,
};
use anyhow::{ensure, Context, Result};
use axum::{
    extract::{DefaultBodyLimit, Path, State},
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
            "/collaboration/page.js",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "text/javascript; charset=utf-8")],
                    include_str!("collaboration/page.js"),
                )
            }),
        )
        .route(
            "/collaboration/page.css",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "text/css; charset=utf-8")],
                    include_str!("collaboration/page.css"),
                )
            }),
        )
        .route("/collaboration/{id}", get(page))
        .route("/collaboration/{id}/accept", post(redeem))
        .route("/collaboration/{id}/todo", get(open))
        .route("/collaboration/{id}/review", post(decide))
        .layer(DefaultBodyLimit::max(24 * 1024))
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

async fn page(Path(_): Path<Uuid>) -> Html<&'static str> {
    Html(include_str!("collaboration/page.html"))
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
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TodoRef {
    todo_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ShareRef {
    todo_id: String,
    share_id: String,
}

pub async fn owner(
    state: &AppState,
    method: &str,
    params: Option<Value>,
) -> Result<Value, RpcError> {
    match method {
        "todo.shareStatus" => {
            let params: TodoRef = rpc::parse(params)?;
            rpc::to_value(
                collaboration::status(&state.store, &params.todo_id)
                    .await
                    .map_err(rpc::conflict)?,
            )
        }
        "todo.shareInvite" => {
            let params: TodoInviteParams = rpc::parse(params)?;
            let base = base(state.port).map_err(rpc::invalid_params)?;
            let todo_id = params.todo_id.clone();
            let (id, secret, status) = collaboration::invite(&state.store, params)
                .await
                .map_err(rpc::conflict)?;
            let mut url = base
                .join(&format!("collaboration/{id}"))
                .map_err(rpc::internal)?;
            url.set_fragment(Some(&secret));
            notify_owner(state, &todo_id).await;
            rpc::to_value(TodoInvite {
                url: url.into(),
                status,
            })
        }
        "todo.shareRevoke" => {
            let params: ShareRef = rpc::parse(params)?;
            let status = collaboration::revoke(&state.store, &params.todo_id, &params.share_id)
                .await
                .map_err(rpc::conflict)?;
            notify_owner(state, &params.todo_id).await;
            rpc::to_value(status)
        }
        "todo.sharePublish" => {
            let params: PublishTodoReviewParams = rpc::parse(params)?;
            let todo_id = params.todo_id.clone();
            let (status, created) = collaboration::publish(&state.store, params)
                .await
                .map_err(rpc::conflict)?;
            if let Some((action, todo)) = created {
                state.broadcast(ServerEvent::PendingActionUpserted { action });
                state.broadcast(ServerEvent::TodoUpserted { todo });
            } else {
                notify_owner(state, &todo_id).await;
            }
            rpc::to_value(status)
        }
        _ => unreachable!("owner method allowlist is in RPC dispatch"),
    }
}

async fn notify_owner(state: &AppState, todo_id: &str) {
    if let Ok(Some(todo)) = state.store.get_todo(todo_id).await {
        state.broadcast(ServerEvent::TodoUpserted { todo });
    }
}

fn rejected(error: anyhow::Error) -> Response {
    let (status, code) = if error.is::<AccessDenied>() {
        (StatusCode::UNAUTHORIZED, "access_denied")
    } else if error.is::<sqlx::Error>() {
        (StatusCode::INTERNAL_SERVER_ERROR, "unavailable")
    } else {
        (StatusCode::CONFLICT, "review_conflict")
    };
    (status, Json(json!({ "error": code }))).into_response()
}

fn credential(headers: &HeaderMap) -> Result<&str> {
    bearer_token(headers)
        .filter(|token| token.len() == 72)
        .context(AccessDenied)
}

async fn redeem(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    headers: HeaderMap,
) -> Response {
    async {
        let (key, todo_id) =
            collaboration::redeem(&state.store, &id.to_string(), credential(&headers)?).await?;
        notify_owner(&state, &todo_id).await;
        Ok(Json(json!({ "credential": key })).into_response())
    }
    .await
    .unwrap_or_else(rejected)
}

async fn open(State(state): State<AppState>, Path(id): Path<Uuid>, headers: HeaderMap) -> Response {
    async {
        let todo =
            collaboration::open(&state.store, &id.to_string(), credential(&headers)?).await?;
        Ok(Json(todo).into_response())
    }
    .await
    .unwrap_or_else(rejected)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Decision {
    version: Uuid,
    decision: String,
    feedback: Option<String>,
}

async fn decide(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    headers: HeaderMap,
    Json(decision): Json<Decision>,
) -> Response {
    async {
        let todo_id = collaboration::decide(
            &state.store,
            &id.to_string(),
            credential(&headers)?,
            &decision.version.to_string(),
            &decision.decision,
            decision.feedback.as_deref(),
        )
        .await?;
        notify_owner(&state, &todo_id).await;
        Ok(StatusCode::NO_CONTENT.into_response())
    }
    .await
    .unwrap_or_else(rejected)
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
