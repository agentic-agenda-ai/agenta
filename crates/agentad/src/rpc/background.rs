use super::{internal, invalid_params, to_value, AppState};
use agenta_core::automation::background;
use agenta_protocol::{
    RetryBackgroundRunParams, RpcError, ServerEvent, SetTodoBackgroundPausedParams,
    TodoBackgroundParams,
};
use serde_json::{json, Value};

pub(super) async fn inspect(
    state: &AppState,
    params: TodoBackgroundParams,
) -> Result<Value, RpcError> {
    to_value(
        background::inspect(&state.store, &params.todo_id)
            .await
            .map_err(internal)?,
    )
}

pub(super) async fn set_paused(
    state: &AppState,
    params: SetTodoBackgroundPausedParams,
) -> Result<Value, RpcError> {
    background::set_paused(&state.store, &params.todo_id, params.paused)
        .await
        .map_err(invalid_params)?;
    state.broadcast(ServerEvent::BackgroundChanged {
        todo_id: params.todo_id,
    });
    Ok(json!({ "paused": params.paused }))
}

pub(super) async fn retry(
    state: &AppState,
    params: RetryBackgroundRunParams,
) -> Result<Value, RpcError> {
    if let Some(todo) = background::retry(&state.store, &params.todo_id, &params.key)
        .await
        .map_err(invalid_params)?
    {
        state.broadcast(ServerEvent::TodoUpserted { todo });
    }
    state.broadcast(ServerEvent::BackgroundChanged {
        todo_id: params.todo_id,
    });
    Ok(json!({ "queued": true }))
}
