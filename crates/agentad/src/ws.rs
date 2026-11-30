use crate::rpc;
use crate::state::AppState;
use agenta_protocol::{RpcError, RpcRequest, RpcResponse, ServerEvent};
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::State;
use axum::response::Response;
use axum::routing::{get, post};
use axum::{Json, Router};
use futures::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::sync::{broadcast, mpsc};
use tower_http::cors::CorsLayer;

pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/rpc", post(rpc_http))
        .route("/ws", get(ws_handler))
        .layer(CorsLayer::permissive())
        .with_state(state)
}

async fn health(State(state): State<AppState>) -> Json<Value> {
    Json(json!({
        "ok": true,
        "version": env!("CARGO_PKG_VERSION"),
        "home": state.home.to_string_lossy(),
        "uptimeSecs": state.uptime_secs(),
    }))
}

async fn rpc_http(
    State(state): State<AppState>,
    Json(request): Json<RpcRequest>,
) -> Json<RpcResponse> {
    Json(handle_request(&state, request).await)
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

async fn ws_handler(ws: WebSocketUpgrade, State(state): State<AppState>) -> Response {
    ws.on_upgrade(move |socket| handle_socket(socket, state))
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

    while let Some(message) = receiver.next().await {
        match message {
            Ok(Message::Text(text)) => {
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
                let response = handle_request(&state, request).await;
                if let Ok(text) = serde_json::to_string(&response) {
                    if out_tx.send(text).is_err() {
                        break;
                    }
                }
            }
            Ok(Message::Close(_)) => break,
            Ok(Message::Ping(_)) | Ok(Message::Pong(_)) | Ok(Message::Binary(_)) => {}
            Err(error) => {
                tracing::debug!(%error, "websocket receive error");
                break;
            }
        }
    }
    drop(out_tx);
    writer.abort();
}
