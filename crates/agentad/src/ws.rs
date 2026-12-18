mod assets;
use crate::state::AppState;
use crate::{attachments::MAX_REQUEST_BYTES, rpc};
use agenta_protocol::{RpcError, RpcRequest, RpcResponse, ServerEvent};
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{DefaultBodyLimit, FromRequest, Query, Request, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::future::Future;
use std::sync::Arc;
use tokio::sync::{broadcast, mpsc, Semaphore};
use tokio::task::JoinSet;

const MAX_INFLIGHT_RPC_REQUESTS: usize = 64;

pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/artifacts/{session_id}/{source}/{*path}", get(assets::read))
        .route(
            "/rpc",
            post(rpc_http).layer(DefaultBodyLimit::max(MAX_REQUEST_BYTES)),
        )
        .route("/ws", get(ws_handler))
        .merge(crate::spaces::router())
        .with_state(state)
}

async fn health() -> Json<Value> {
    Json(json!({
        "ok": true,
        "version": env!("CARGO_PKG_VERSION"),
    }))
}

pub(crate) fn bearer_token(headers: &HeaderMap) -> Option<&str> {
    headers
        .get(header::AUTHORIZATION)?
        .to_str()
        .ok()?
        .strip_prefix("Bearer ")
}

/// Browser pages must not be able to drive the local daemon even if they
/// somehow learn the token. Native callers (CLI, smoke tests) send no Origin.
fn origin_allowed(headers: &HeaderMap) -> bool {
    let Some(origin) = headers.get(header::ORIGIN) else {
        return true;
    };
    let Ok(origin) = origin.to_str() else {
        return false;
    };
    matches!(
        origin,
        "null"
            | "file://"
            | "http://127.0.0.1:5173"
            | "http://localhost:5173"
            | "http://127.0.0.1:4173"
            | "http://localhost:4173"
    )
}

fn authorized(headers: &HeaderMap, token: &str) -> bool {
    bearer_token(headers).is_some_and(|value| value == token) && origin_allowed(headers)
}

async fn rpc_http(State(state): State<AppState>, request: Request) -> Response {
    if !authorized(request.headers(), &state.auth_token) {
        return (StatusCode::UNAUTHORIZED, "unauthorized").into_response();
    }
    let Json(request) = match Json::<RpcRequest>::from_request(request, &state).await {
        Ok(message) => message,
        Err(error) => return error.into_response(),
    };
    Json(handle_request(&state, request).await).into_response()
}

async fn handle_request(state: &AppState, request: RpcRequest) -> RpcResponse {
    let result = rpc::dispatch(state, &request.method, request.params).await;
    match result {
        Ok(result) => RpcResponse {
            jsonrpc: "2.0".to_string(),
            id: request.id,
            result: Some(result),
            error: None,
        },
        Err(error) => RpcResponse {
            jsonrpc: "2.0".to_string(),
            id: request.id,
            result: None,
            error: Some(error),
        },
    }
}

async fn ws_handler(
    State(state): State<AppState>,
    Query(query): Query<HashMap<String, String>>,
    request: Request,
) -> Response {
    let headers = request.headers();
    let query_ok = query
        .get("token")
        .is_some_and(|token| token == &state.auth_token);
    let header_ok = bearer_token(headers).is_some_and(|token| token == state.auth_token);
    if !(query_ok || header_ok) || !origin_allowed(headers) {
        return (StatusCode::UNAUTHORIZED, "unauthorized").into_response();
    }
    use axum::extract::FromRequestParts;
    let (mut parts, _) = request.into_parts();
    let ws = match WebSocketUpgrade::from_request_parts(&mut parts, &state).await {
        Ok(ws) => ws,
        Err(error) => return error.into_response(),
    };
    ws.max_message_size(MAX_REQUEST_BYTES)
        .max_frame_size(MAX_REQUEST_BYTES)
        .on_upgrade(move |socket| handle_socket(socket, state))
}

fn spawn_rpc_task<F, Fut>(
    inflight: &mut JoinSet<()>,
    semaphore: &Arc<Semaphore>,
    out_tx: &mpsc::UnboundedSender<String>,
    request: RpcRequest,
    handler: F,
) where
    F: FnOnce(RpcRequest) -> Fut + Send + 'static,
    Fut: Future<Output = RpcResponse> + Send,
{
    let semaphore = Arc::clone(semaphore);
    let out_tx = out_tx.clone();
    inflight.spawn(async move {
        let Ok(_permit) = semaphore.acquire_owned().await else {
            return;
        };
        let response = handler(request).await;
        if let Ok(text) = serde_json::to_string(&response) {
            let _ = out_tx.send(text);
        }
    });
}

async fn handle_socket(socket: WebSocket, state: AppState) {
    let (mut sender, mut receiver) = socket.split();
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<String>();
    let mut broadcast_rx = state.broadcast_tx.subscribe();

    let writer = tokio::spawn(async move {
        loop {
            tokio::select! {
                event = broadcast_rx.recv() => {
                    let text = match event {
                        Ok(event) => match serde_json::to_string(&event) {
                            Ok(text) => text,
                            Err(error) => {
                                tracing::warn!(%error, "failed to serialize server event");
                                continue;
                            }
                        },
                        Err(broadcast::error::RecvError::Lagged(skipped)) => {
                            let toast = ServerEvent::Toast {
                                level: "warning".to_string(),
                                message: format!("事件积压 {skipped} 条，已跳过；正在重新同步。"),
                            };
                            match serde_json::to_string(&toast) {
                                Ok(text) => text,
                                Err(_) => continue,
                            }
                        }
                        Err(broadcast::error::RecvError::Closed) => break,
                    };
                    if sender.send(Message::Text(text.into())).await.is_err() {
                        break;
                    }
                }
                Some(text) = out_rx.recv() => {
                    if sender.send(Message::Text(text.into())).await.is_err() {
                        break;
                    }
                }
            }
        }
    });

    let semaphore = Arc::new(Semaphore::new(MAX_INFLIGHT_RPC_REQUESTS));
    let mut inflight = JoinSet::new();

    loop {
        tokio::select! {
            _ = inflight.join_next(), if !inflight.is_empty() => {}
            message = receiver.next() => {
                match message {
                    Some(Ok(Message::Text(text))) => {
                        let request = match serde_json::from_str::<RpcRequest>(&text) {
                            Ok(request) => request,
                            Err(error) => {
                                let response = RpcResponse {
                                    jsonrpc: "2.0".to_string(),
                                    id: Value::Null,
                                    result: None,
                                    error: Some(RpcError {
                                        code: -32700,
                                        message: format!("无法解析 JSON-RPC 请求：{error}"),
                                        data: None,
                                    }),
                                };
                                if let Ok(text) = serde_json::to_string(&response) {
                                    let _ = out_tx.send(text);
                                }
                                continue;
                            }
                        };
                        let state = state.clone();
                        spawn_rpc_task(&mut inflight, &semaphore, &out_tx, request, move |req| async move {
                            handle_request(&state, req).await
                        });
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Ok(Message::Ping(_)))
                    | Some(Ok(Message::Pong(_)))
                    | Some(Ok(Message::Binary(_))) => {}
                    Some(Err(error)) => {
                        tracing::debug!(%error, "websocket receive error");
                        break;
                    }
                }
            }
        }
    }
    inflight.abort_all();
    drop(out_tx);
    writer.abort();
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    #[test]
    fn origin_policy_allows_native_and_loopback_only() {
        let mut headers = HeaderMap::new();
        assert!(origin_allowed(&headers));
        headers.insert(header::ORIGIN, HeaderValue::from_static("file://"));
        assert!(origin_allowed(&headers));
        headers.insert(
            header::ORIGIN,
            HeaderValue::from_static("http://127.0.0.1:5173"),
        );
        assert!(origin_allowed(&headers));
        headers.insert(
            header::ORIGIN,
            HeaderValue::from_static("http://127.0.0.1:9999"),
        );
        assert!(!origin_allowed(&headers));
        headers.insert(
            header::ORIGIN,
            HeaderValue::from_static("https://evil.example"),
        );
        assert!(!origin_allowed(&headers));
    }

    #[test]
    fn bearer_auth_requires_matching_token() {
        let mut headers = HeaderMap::new();
        assert!(!authorized(&headers, "secret"));
        headers.insert(
            header::AUTHORIZATION,
            HeaderValue::from_static("Bearer secret"),
        );
        assert!(authorized(&headers, "secret"));
        assert!(!authorized(&headers, "other"));
    }

    #[tokio::test]
    async fn concurrent_rpc_dispatch_does_not_head_of_line_block_fast_requests() {
        let semaphore = Arc::new(Semaphore::new(MAX_INFLIGHT_RPC_REQUESTS));
        let mut inflight = JoinSet::new();
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let gate = Arc::new(tokio::sync::Notify::new());
        let gate_slow = Arc::clone(&gate);

        let slow_req = RpcRequest {
            jsonrpc: "2.0".to_string(),
            id: json!(1),
            method: "runtime.conversationCatalog".to_string(),
            params: None,
        };
        let fast_req = RpcRequest {
            jsonrpc: "2.0".to_string(),
            id: json!(2),
            method: "session.events".to_string(),
            params: None,
        };

        spawn_rpc_task(&mut inflight, &semaphore, &out_tx, slow_req, move |req| async move {
            gate_slow.notified().await;
            RpcResponse {
                jsonrpc: "2.0".to_string(),
                id: req.id,
                result: Some(json!({"slow": true})),
                error: None,
            }
        });
        spawn_rpc_task(&mut inflight, &semaphore, &out_tx, fast_req, move |req| async move {
            RpcResponse {
                jsonrpc: "2.0".to_string(),
                id: req.id,
                result: Some(json!({"fast": true})),
                error: None,
            }
        });

        let first = tokio::time::timeout(std::time::Duration::from_secs(2), out_rx.recv())
            .await
            .expect("fast RPC must not wait behind slow RPC")
            .unwrap();
        let first_val: Value = serde_json::from_str(&first).unwrap();
        assert_eq!(first_val["id"], 2);
        assert_eq!(first_val["result"]["fast"], true);

        gate.notify_one();
        let second = tokio::time::timeout(std::time::Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        let second_val: Value = serde_json::from_str(&second).unwrap();
        assert_eq!(second_val["id"], 1);
        assert_eq!(second_val["result"]["slow"], true);
        while inflight.join_next().await.is_some() {}
    }
}
