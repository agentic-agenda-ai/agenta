use crate::state::AppState;
use agenta_protocol::{
    CodexPermissionPreset, RpcError, ServerEvent, Session, SessionEvent, SessionEventKind,
    SessionStatus,
};
use agenta_runtime::{codex, manager::PermissionUpdate};
use chrono::Utc;
use serde_json::json;
use std::collections::BTreeMap;

pub(crate) async fn find_unresolved_prompt_question(
    store: &agenta_core::Store,
    session_id: &str,
) -> anyhow::Result<Option<(String, Vec<(String, String)>)>> {
    let events = store.list_events(session_id, None).await?;
    let mut resolved = std::collections::HashSet::<String>::new();
    let mut skipped_media_turns = std::collections::HashSet::<String>::new();
    let mut crossed_waiting_completion = false;
    for event in events.iter().rev() {
        let data = event.data.as_ref();
        match event.kind {
            SessionEventKind::TurnStarted => {
                let turn_id = data
                    .and_then(|d| d.pointer("/turn/id").or_else(|| d.get("turnId")))
                    .and_then(serde_json::Value::as_str);
                if turn_id.is_some_and(|id| skipped_media_turns.contains(id)) {
                    continue;
                }
                break;
            }
            SessionEventKind::TurnCompleted => {
                let waiting = data
                    .and_then(|d| d.get("waitingQuestion"))
                    .and_then(serde_json::Value::as_bool)
                    == Some(true);
                let media_rejected = data
                    .and_then(|d| d.get("mediaRejected"))
                    .and_then(serde_json::Value::as_bool)
                    == Some(true);
                if waiting && media_rejected {
                    if let Some(id) = data
                        .and_then(|d| d.pointer("/turn/id"))
                        .and_then(serde_json::Value::as_str)
                    {
                        skipped_media_turns.insert(id.to_owned());
                    }
                    continue;
                }
                if waiting && !crossed_waiting_completion {
                    crossed_waiting_completion = true;
                    continue;
                }
                break;
            }
            SessionEventKind::QuestionResolved => {
                if let Some(id) = data.and_then(|d| d["requestId"].as_str()) {
                    resolved.insert(id.to_owned());
                }
            }
            SessionEventKind::QuestionRequested => {
                let delivery = data.and_then(|d| d["delivery"].as_str());
                let Some(req_id) = data.and_then(|d| d["requestId"].as_str()) else {
                    continue;
                };
                if delivery == Some("prompt") && !resolved.contains(req_id) {
                    let prompts = data
                        .and_then(|d| d["questions"].as_array())
                        .map(|list| agenta_runtime::acp::antigravity_question_prompts(list))
                        .unwrap_or_default();
                    return Ok(Some((req_id.to_owned(), prompts)));
                }
                if crossed_waiting_completion {
                    continue;
                }
                break;
            }
            _ => {}
        }
    }
    Ok(None)
}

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
    let session = open_session(state, session_id).await?;
    match state
        .runtime_manager
        .answer_question(session_id, request_id.clone(), answers.clone())
        .await
    {
        Ok(()) => Ok(()),
        Err(error)
            if session.runtime.capabilities().question_protocol
                == agenta_protocol::QuestionProtocol::ToolCallIntercept =>
        {
            let pending = find_unresolved_prompt_question(&state.store, session_id)
                .await
                .map_err(|err| rpc_error(-32000, err))?;
            let Some((pending_id, prompts)) = pending.filter(|(id, _)| id == &request_id) else {
                return Err(rpc_error(-32009, error));
            };
            let answer_text = agenta_runtime::acp::format_acp_question_answers(&prompts, &answers);
            if answer_text.trim().is_empty() {
                return Err(rpc_error(-32602, "请为每个问题提供有效答案"));
            }
            let first_prompt = prompts
                .first()
                .map(|(_, prompt)| prompt.as_str())
                .unwrap_or("")
                .to_owned();
            let event_data = json!({
                "questionAnswer": {
                    "actionId": pending_id,
                    "question": first_prompt,
                    "answer": answer_text,
                }
            });
            crate::rpc::send_session_with_metadata_unlocked(
                state,
                agenta_protocol::SendMessageParams {
                    session_id: session_id.to_owned(),
                    text: answer_text,
                    attachments: None,
                },
                Some(event_data),
            )
            .await?;
            let _update = state.session_updates.for_session(session_id).await;
            let mut resolved =
                SessionEvent::new(session_id, 0, SessionEventKind::QuestionResolved);
            resolved.data = Some(json!({
                "requestId": request_id,
                "outcome": "answered",
                "answers": answers,
            }));
            crate::events::record_locked(state, &mut resolved, true)
                .await
                .map_err(|err| rpc_error(-32000, err))
        }
        Err(error) => Err(rpc_error(-32009, error)),
    }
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
    let mut update = state.session_updates.for_session(session_id).await;
    let mut session = open_session(state, session_id).await?;
    let preset = codex::parse_permission_preset(&mode);
    if preset.is_some()
        && (!session.runtime.capabilities().native_turn_options()
            || crate::space_worker::is_shared_session(session_id))
    {
        return Err(rpc_error(-32009, "权限配置仅适用于非共享 Codex 对话"));
    }
    if !session.runtime.capabilities().native_turn_options() {
        return Err(rpc_error(-32009, "当前运行时不支持切换审批方式"));
    }
    if preset.is_none() && !matches!(mode.as_str(), "on-request" | "never") {
        return Err(rpc_error(-32602, "当前 Codex 会话不支持此权限模式"));
    }
    let limits = validate_permission_scope(state, &session, preset).await?;
    let mut running = state.runtime_manager.is_running(session_id).await;
    if !confirm_idle_permissions(state, &session, &mode, running).await? {
        // During a turn, the saved choice belongs to the next admission. Use
        // the running provider's catalog when it has already reported one.
        let field = if preset.is_some() { "permissionPresets" } else { "permissionModes" };
        let recorded = reported_choices(state, session_id, field).await?;
        let supported = match (preset, recorded) {
            (Some(_), Some(choices)) if running => choices.contains(&mode),
            (Some(preset), _) => {
                // A cold probe starts a separate process. Events, stop and
                // approval RPCs must keep flowing while that process is starting.
                drop(update);
                let choices = crate::conversation_provider::codex_permission_presets(
                    state, Some(&session), Default::default(),
                ).await?;
                update = state.session_updates.for_session(session_id).await;
                let latest = open_session(state, session_id).await?;
                if !same_permission_scope(&session, &latest)
                    || validate_permission_scope(state, &latest, Some(preset)).await? != limits
                {
                    return Err(rpc_error(-32009, "会话权限配置已变化，请重试"));
                }
                session = latest;
                running = state.runtime_manager.is_running(session_id).await;
                if confirm_idle_permissions(state, &session, &mode, running).await? {
                    true
                } else if running {
                    reported_choices(state, session_id, field).await?
                        .map_or_else(|| choices.contains(&preset), |reported| reported.contains(&mode))
                } else {
                    choices.contains(&preset)
                }
            }
            (None, choices) => choices.is_none_or(|choices| choices.contains(&mode)),
        };
        if !supported {
            return Err(rpc_error(-32009, "当前 Codex 会话不支持此权限模式"));
        }
    }

    let options = session.codex_options.get_or_insert_with(Default::default);
    if let Some(preset) = preset {
        options.permission_preset = Some(preset);
        options.permission_mode = Some(preset.approval_policy().into());
    } else {
        options.permission_mode = Some(mode.clone());
    }
    session.updated_at = Utc::now();
    if !running && !crate::conversation_queue::busy(&session) && preset.is_none() {
        // Existing idle legacy clients read the saved policy from the transcript.
        let mut event = SessionEvent::new(session_id, 0, SessionEventKind::Status);
        event.data = Some(json!({ "composer": { "permissionMode": mode } }));
        state.store.save_session_with_event(&mut session, &mut event).await
            .map_err(|error| rpc_error(-32000, error))?;
        state.broadcast(ServerEvent::SessionEvent { event });
    } else {
        state.store.save_session(&session).await
            .map_err(|error| rpc_error(-32000, error))?;
    }
    state.broadcast(ServerEvent::SessionUpserted { session: session.clone() });
    drop(update);
    Ok(session)
}

async fn confirm_idle_permissions(
    state: &AppState,
    session: &Session,
    mode: &str,
    running: bool,
) -> Result<bool, RpcError> {
    if !running || crate::conversation_queue::busy(session) || !state.runtime_manager.is_ready(&session.id).await {
        return Ok(false);
    }
    // The provider can observe a new turn before the event pump does.
    let result = state.runtime_manager.configure_permissions(&session.id, mode.into()).await
        .map_err(|error| rpc_error(-32009, error))?;
    Ok(result == PermissionUpdate::Confirmed)
}

async fn reported_choices(state: &AppState, session_id: &str, field: &str) -> Result<Option<Vec<String>>, RpcError> {
    state.store.latest_composer_choices(session_id, field).await
        .map_err(|error| rpc_error(-32000, error))
}

pub(crate) async fn validate_permission_scope(
    state: &AppState,
    session: &Session,
    preset: Option<CodexPermissionPreset>,
) -> Result<Option<(bool, bool, bool)>, RpcError> {
    if let Some(group_id) = &session.group_id {
        let group = state.store.get_group(group_id).await
            .map_err(|error| rpc_error(-32000, error))?
            .ok_or_else(|| rpc_error(-32009, "会话的小组已不存在"))?;
        if session.workspace_id.as_ref().is_some_and(|id| !group.allows_workspace(id)) {
            return Err(rpc_error(-32009, "小组无权访问此工作区"));
        }
    }
    let Some(preset) = preset else { return Ok(None); };
    let agent = crate::rpc::recovery_agent(&state.store, &session.agent_id, session.group_id.as_deref()).await?;
    let limits = &agent.permissions;
    if !codex::permission_preset_allowed(preset, limits) {
        return Err(rpc_error(-32009, "当前 Agent 或小组不允许此权限配置"));
    }
    Ok(Some((limits.can_write, limits.can_network, limits.can_run_commands)))
}

fn same_permission_scope(previous: &Session, latest: &Session) -> bool {
    fn selection(session: &Session) -> Option<(Option<CodexPermissionPreset>, Option<&str>)> {
        let options = session.codex_options.as_ref()?;
        Some((options.permission_preset, options.permission_mode.as_deref()))
            .filter(|(preset, mode)| preset.is_some() || mode.is_some())
    }

    previous.runtime == latest.runtime
        && previous.agent_id == latest.agent_id
        && previous.group_id == latest.group_id
        && previous.membership_id == latest.membership_id
        && previous.workspace_id == latest.workspace_id
        && previous.worktree_path == latest.worktree_path
        && previous.todo_id == latest.todo_id
        && previous.native_session_id.as_ref().is_none_or(|id| latest.native_session_id.as_ref() == Some(id))
        && selection(previous) == selection(latest)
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
            asset_token: "test-asset".into(),
            auth_token: "test-token".to_string(),
            codex_source_home: home.join("codex-source"),
            runtimes: Default::default(),
            machines: Vec::new(),
            runtime_manager: agenta_runtime::RuntimeManager::new(events, home.join("runtimes/codex")),
            worktrees: agenta_node::WorktreeManager::new(&home),
            session_updates: Default::default(),
            maintenance: Default::default(),
            space_worker_updates: Default::default(),
            acp_model_updates: Default::default(),
            broadcast_tx: tokio::sync::broadcast::channel(16).0,
            sources: Default::default(),
            runtime_updates: Default::default(),
            runtime_auth: Default::default(),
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
            native_artifact_origins: None,
            agent_name_snapshot: None,
            agent_color_snapshot: None,
            group_name_snapshot: None,
            id: uuid::Uuid::new_v4().to_string(),
            todo_id: None,
            agent_id: "agent-1".into(),
            group_id: None,
            membership_id: None,
            workspace_id: None,
            worktree_path: None,
            branch: None,
            base_branch: None,
            runtime: agenta_protocol::RuntimeKind::Codex,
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
            last_turn_at: None,
            last_turn_outcome: None,
            sidebar: None,
            codex_account_id: None,
            assignment: None,
            assignment_history: Vec::new(),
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
