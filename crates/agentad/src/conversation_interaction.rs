use crate::state::AppState;
use agenta_protocol::{
    RpcError, RuntimeKind, ServerEvent, Session, SessionEvent, SessionEventKind, SessionStatus,
};
use chrono::Utc;
use serde_json::json;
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
) -> Result<Session, RpcError> {
    let mode = mode.trim().to_owned();
    if mode.is_empty() {
        return Err(rpc_error(-32602, "请选择权限模式"));
    }
    let _update = state.session_updates.lock().await;
    let mut session = open_session(state, session_id).await?;
    let preset = agenta_runtime::codex::parse_permission_preset(&mode);
    if preset.is_some()
        && (session.runtime != RuntimeKind::Codex
            || crate::space_worker::is_shared_session(session_id))
    {
        return Err(rpc_error(-32009, "权限配置仅适用于非共享 Codex 对话"));
    }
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

    if state.runtime_manager.is_running(session_id).await {
        // The runtime checks the offered modes and emits the confirmed selection
        // into the session event stream in provider order.
        state
            .runtime_manager
            .configure_permissions(session_id, mode.clone())
            .await
            .map_err(|error| rpc_error(-32009, error))?;
    } else if let Some(preset) = preset {
        let available = crate::conversation_provider::codex_permission_presets(
            state, Some(&session), Default::default(),
        ).await?;
        if !available.contains(&preset) {
            return Err(rpc_error(-32009, "当前 Codex 会话不支持此权限配置"));
        }
    } else {
        if session.runtime != RuntimeKind::Codex {
            return Err(rpc_error(-32009, "当前运行时不支持切换审批方式"));
        }
        if !matches!(mode.as_str(), "on-request" | "never") {
            return Err(rpc_error(-32602, "当前 Codex 会话不支持此权限模式"));
        }
        let events = state
            .store
            .list_events(session_id, None)
            .await
            .map_err(|error| rpc_error(-32000, error))?;
        let recorded_modes = events.iter().rev().find_map(|event| {
            event
                .data
                .as_ref()?
                .pointer("/composer/permissionModes")?
                .as_array()
                .cloned()
        });
        if let Some(allowed) = recorded_modes {
            if !allowed.iter().any(|value| value.as_str() == Some(mode.as_str())) {
                return Err(rpc_error(-32009, "当前 Codex 会话不支持此权限模式"));
            }
        }
        let mut event = SessionEvent::new(session_id, 0, SessionEventKind::Status);
        event.data = Some(json!({ "composer": { "permissionMode": mode } }));
        state
            .store
            .append_event(&mut event)
            .await
            .map_err(|error| rpc_error(-32000, error))?;
        session.event_count += 1;
        session.last_event_at = Some(event.created_at);
        state.broadcast(ServerEvent::SessionEvent { event });
    }

    let options = session.codex_options.get_or_insert_with(Default::default);
    if let Some(preset) = preset {
        options.permission_preset = Some(preset);
        options.permission_mode = Some(preset.approval_policy().into());
    } else {
        options.permission_mode = Some(mode);
    }
    session.updated_at = Utc::now();
    state
        .store
        .save_session(&session)
        .await
        .map_err(|error| rpc_error(-32000, error))?;
    state.broadcast(ServerEvent::SessionUpserted { session: session.clone() });
    Ok(session)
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

#[cfg(test)]
mod tests {
    use super::*;
    use agenta_protocol::{Effort, SessionStatus};

    #[tokio::test]
    async fn configure_permissions_persists_when_session_is_stopped() {
        let home = std::env::temp_dir().join(format!("agenta-perm-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&home).unwrap();
        let store = agenta_core::Store::open(&home.join("agenta.db")).await.unwrap();
        let (events, _) = tokio::sync::mpsc::unbounded_channel();
        let (source_event_tx, _) = tokio::sync::mpsc::unbounded_channel();
        let (source_status_tx, _) = tokio::sync::mpsc::unbounded_channel();
        let state = AppState {
        port: 0,
        mcp_bin: None,
            store,
            auth_token: "test-token".to_string(),
            codex_source_home: home.join("codex-source"),
            runtimes: Default::default(),
            machines: Vec::new(),
            runtime_manager: agenta_runtime::RuntimeManager::new(events, home.join("runtimes/codex")),
            worktrees: agenta_node::WorktreeManager::new(&home),
            session_updates: Default::default(),
            space_worker_updates: Default::default(),
            acp_model_updates: Default::default(),
            broadcast_tx: tokio::sync::broadcast::channel(16).0,
            sources: Default::default(),
            lark_setup: Default::default(),
            lark_bindings: Default::default(),
            source_manager: Default::default(),
            source_event_tx,
            source_status_tx,
            started_at: std::time::Instant::now(),
            home: home.clone(),
        };

        let now = Utc::now();
        let session = Session {
            id: uuid::Uuid::new_v4().to_string(),
            todo_id: None,
            agent_id: "agent-1".into(),
            group_id: None,
            membership_id: None,
            workspace_id: None,
            worktree_path: None,
            branch: None,
            base_branch: None,
            runtime: RuntimeKind::Codex,
            model: "gpt-6.2-sol".into(),
            effort: Effort::Low,
            reasoning_effort: None,
            codex_options: None,
            acp_options: None,
            status: SessionStatus::Interrupted,
            title: "Stopped Codex".into(),
            native_session_id: Some("thread-1".into()),
            turn_id: None,
            pending_approval: None,
            unread: false,
            event_count: 0,
            created_at: now,
            updated_at: now,
            last_event_at: None,
            sidebar: None,
            default_approval_reviewer: Default::default(),
        };
        state.store.save_session(&session).await.unwrap();

        configure_permissions(&state, &session.id, "never".into())
            .await
            .unwrap();

        let saved = state.store.get_session(&session.id).await.unwrap().unwrap();
        assert_eq!(
            saved.codex_options.as_ref().and_then(|o| o.permission_mode.as_deref()),
            Some("never")
        );
        let events = state.store.list_events(&session.id, None).await.unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(
            events[0].data.as_ref().and_then(|d| d.pointer("/composer/permissionMode")).and_then(|v| v.as_str()),
            Some("never")
        );
        let mut later = SessionEvent::new(&session.id, 0, SessionEventKind::Status);
        later.data = Some(json!({ "composer": { "permissionMode": null } }));
        state.store.append_event(&mut later).await.unwrap();
        assert_eq!(
            state.store.latest_codex_permission_mode(&session.id).await.unwrap().as_deref(),
            Some("never")
        );
        assert!(configure_permissions(&state, &session.id, "invalid-mode".into()).await.is_err());
        std::fs::remove_dir_all(&home).unwrap();
    }
}
