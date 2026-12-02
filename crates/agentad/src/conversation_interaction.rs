use crate::state::AppState;
use agenta_protocol::{RpcError, Session, SessionStatus};
use std::collections::BTreeMap;

pub(crate) async fn answer_question(
    state: &AppState,
    session_id: &str,
    request_id: String,
    answers: BTreeMap<String, Vec<String>>,
) -> Result<(), RpcError> {
    if request_id.trim().is_empty()
        || answers.is_empty()
        || answers.iter().any(|(id, values)| {
            id.trim().is_empty()
                || values.is_empty()
                || values.iter().any(|answer| answer.trim().is_empty())
        })
    {
        return Err(rpc_error(-32602, "请为每个问题提供有效答案"));
    }
    open_session(state, session_id).await?;
    state
        .runtime_manager
        .answer_question(session_id, request_id, answers)
        .await
        .map_err(|error| rpc_error(-32009, error))
}

pub(crate) async fn configure_permissions(
    state: &AppState,
    session_id: &str,
    mode: String,
) -> Result<(), RpcError> {
    if mode.trim().is_empty() {
        return Err(rpc_error(-32602, "请选择权限模式"));
    }
    let session = open_session(state, session_id).await?;
    if let (Some(group_id), Some(workspace_id)) = (&session.group_id, &session.workspace_id) {
        let group = state
            .store
            .get_group(group_id)
            .await
            .map_err(|error| rpc_error(-32000, error))?
            .ok_or_else(|| rpc_error(-32009, "会话的小组已不存在"))?;
        if !group.allows_workspace(workspace_id) {
            return Err(rpc_error(-32009, "小组无权访问此工作区"));
        }
    }
    // The runtime checks the offered modes and emits the confirmed selection
    // into the session event stream in provider order.
    state
        .runtime_manager
        .configure_permissions(session_id, mode)
        .await
        .map_err(|error| rpc_error(-32009, error))
}

async fn open_session(state: &AppState, session_id: &str) -> Result<Session, RpcError> {
    let session = state
        .store
        .get_session(session_id)
        .await
        .map_err(|error| rpc_error(-32000, error))?
        .ok_or_else(|| rpc_error(-32004, "会话不存在"))?;
    if session.status == SessionStatus::Archived {
        return Err(rpc_error(-32009, "会话已归档"));
    }
    Ok(session)
}

fn rpc_error(code: i64, message: impl ToString) -> RpcError {
    RpcError {
        code,
        message: message.to_string(),
        data: None,
    }
}
