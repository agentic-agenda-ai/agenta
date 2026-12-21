use crate::{
    conversation_queue,
    rpc::{conflict, internal, invalid_params, not_found, validate_codex_options},
    state::AppState,
};
use agenta_protocol::{
    ApprovalReviewer, CodexPermissionPreset, CodexTurnOptions, ConfigureSessionTargetParams, Effort, ModelInfo, RpcError, RuntimeInfo,
    RuntimeKind, ServerEvent, Session, SessionEvent, SessionEventKind, SessionStatus,
};
use chrono::Utc;
use serde_json::{json, Value};

#[cfg(test)]
mod tests;

pub(crate) fn effort_bucket(effort: &str, fallback: Effort) -> Effort {
    match effort.trim().to_ascii_lowercase().as_str() {
        "none" | "minimal" | "low" => Effort::Low,
        "medium" => Effort::Medium,
        "high" | "xhigh" | "max" | "ultra" | "persistent" => Effort::High,
        _ => fallback,
    }
}

pub(crate) fn is_effort_config_id(id: &str) -> bool {
    matches!(id, "reasoning_effort" | "effort" | "thought_level")
}

pub(crate) fn runtime_usable(info: &RuntimeInfo) -> bool {
    info.kind.capabilities().model_catalog_source == agenta_protocol::ModelCatalogMode::Static
        || (info.available && info.adapter_ready)
}

pub(crate) fn normalize_effort(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_owned)
}

pub(crate) fn default_effort_for_model(
    model: &ModelInfo,
    preferred: Option<&str>,
) -> Option<String> {
    if model.efforts.is_empty() {
        return None;
    }
    if let Some(preferred) = normalize_effort(preferred) {
        if model.efforts.iter().any(|entry| entry == &preferred) {
            return Some(preferred);
        }
    }
    if let Some(default_effort) = normalize_effort(model.default_effort.as_deref()) {
        if model.efforts.iter().any(|entry| entry == &default_effort) {
            return Some(default_effort);
        }
    }
    model.efforts.first().cloned()
}

pub(crate) fn fallback_default_model(runtime: RuntimeKind) -> Option<&'static str> {
    agenta_runtime::adapter::fallback_default_model(runtime)
}

pub(crate) fn model_display_name(
    runtime: RuntimeKind,
    model_id: &str,
    catalog: Option<&ModelInfo>,
) -> String {
    if let Some(model) = catalog {
        if !model.name.trim().is_empty() {
            return model.name.clone();
        }
    }
    agenta_runtime::adapter::model_label(runtime, model_id)
}

async fn model_handoff_labels(
    state: &AppState,
    previous_runtime: RuntimeKind,
    previous_model: &str,
    previous_account: Option<&str>,
    session: &Session,
) -> Option<(String, String)> {
    let runtime_changed = previous_runtime != session.runtime;
    if !runtime_changed && previous_model == session.model {
        return None;
    }
    let label = async |runtime: RuntimeKind, model: &str, account: Option<&str>| {
        // A named account can expose a different catalog. If the old one is
        // gone, the saved model ID is still a valid label for its history.
        let info = crate::rpc::codex_accounts::catalog(state, runtime, account).await.ok().flatten();
        let catalog = info.as_ref()
            .and_then(|entry| entry.models.iter().find(|entry| entry.id == model));
        let name = model_display_name(runtime, model, catalog);
        if runtime_changed {
            format!("{} · {name}", runtime.display_name())
        } else {
            name
        }
    };
    Some((
        label(previous_runtime, previous_model, previous_account).await,
        label(session.runtime, &session.model, session.codex_account_id.as_deref()).await,
    ))
}

pub(crate) async fn save_model_selection(
    state: &AppState,
    session: &mut Session,
    previous_model: &str,
    mut event: Option<SessionEvent>,
) -> Result<(), RpcError> {
    if let Some((from, to)) =
        model_handoff_labels(state, session.runtime, previous_model, session.codex_account_id.as_deref(), session).await
    {
        let event = event.get_or_insert_with(|| {
            SessionEvent::new(&session.id, 0, SessionEventKind::Notice)
                .text(format!("上下文交接 · {from} → {to}"))
        });
        event.data.get_or_insert_with(|| json!({}))["modelHandoff"] =
            json!({ "from": from, "to": to });
    }
    session.updated_at = Utc::now();
    if let Some(mut event) = event {
        state
            .store
            .save_session_with_event(session, &mut event)
            .await
            .map_err(internal)?;
        state.broadcast(ServerEvent::SessionEvent { event });
    } else {
        state.store.save_session(session).await.map_err(internal)?;
    }
    state.broadcast(ServerEvent::SessionUpserted {
        session: session.clone(),
    });
    Ok(())
}

pub(crate) fn effort_display_name(effort: &str) -> &str {
    match effort {
        "none" => "关闭",
        "minimal" => "最低",
        "low" => "低",
        "medium" => "中",
        "high" => "高",
        "xhigh" => "很高",
        "max" => "最高",
        "ultra" => "超高",
        "persistent" => "Persistent",
        other => other,
    }
}

fn session_busy(session: &Session) -> bool {
    session.pending_approval.is_some()
        || session.turn_id.is_some()
        || matches!(
            session.status,
            SessionStatus::Starting | SessionStatus::Running | SessionStatus::WaitingApproval
        )
}

fn validate_effort_for_model(
    catalog_model: Option<&ModelInfo>,
    requested: &str,
) -> Result<(), RpcError> {
    if let Some(model) = catalog_model {
        if !model.efforts.is_empty() && !model.efforts.iter().any(|entry| entry == requested) {
            return Err(invalid_params("这个模型不支持所选思考强度"));
        }
    }
    Ok(())
}

fn strip_effort_acp_options(
    options: Option<Vec<agenta_protocol::AcpOptionSelection>>,
) -> Option<Vec<agenta_protocol::AcpOptionSelection>> {
    let filtered: Vec<_> = options
        .unwrap_or_default()
        .into_iter()
        .filter(|selection| !is_effort_config_id(&selection.config_id))
        .collect();
    (!filtered.is_empty()).then_some(filtered)
}

pub(crate) async fn configure_target(
    state: &AppState,
    params: ConfigureSessionTargetParams,
) -> Result<Session, RpcError> {
    let initial = state
        .store
        .get_session(&params.session_id)
        .await
        .map_err(internal)?
        .ok_or_else(|| not_found("会话不存在"))?;
    // This is the sole write allowed directly from archived history.
    // A normal archive still requires the explicit restore operation.
    let recover_owner = initial.status == SessionStatus::Archived
        && params.agent_id.as_ref().is_some_and(|id|id != &initial.agent_id)
        && state.store.active_agent(&initial.agent_id).await.map_err(internal)?.is_none();
    if recover_owner {
        crate::standalone_session::validate_restore(state, &initial).await?;
    } else if initial.status == SessionStatus::Archived {
        return Err(conflict("会话已归档"));
    }

    let requested_agent_id = params
        .agent_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty());
    let target_agent_id = requested_agent_id.unwrap_or(initial.agent_id.as_str());
    let target_agent = state
        .store
        .active_agent(target_agent_id)
        .await
        .map_err(internal)?
        .ok_or_else(|| not_found("Agent 不存在"))?;

    let mut target_membership_id = if target_agent.id == initial.agent_id {
        initial.membership_id.clone()
    } else {
        None
    };
    let mut attached_group_id = None;
    if let Some(group_id) = initial.group_id.as_deref() {
        let group = state
            .store
            .active_group(group_id)
            .await
            .map_err(internal)?
            .ok_or_else(|| not_found("会话所属小组不存在"))?;
        if let Some(workspace_id) = initial.workspace_id.as_deref() {
            if !group.allows_workspace(workspace_id) {
                return Err(conflict("小组无权访问此工作区"));
            }
        }
        if target_agent.id != initial.agent_id {
            let memberships = state.store.list_memberships().await.map_err(internal)?;
            target_membership_id = memberships
                .into_iter()
                .find(|member| member.group_id == group_id && member.agent_id == target_agent.id)
                .map(|member| member.id);
        }
    } else if initial.assignment.is_none() {
        if let Some(todo_id) = initial.todo_id.as_deref() {
            if let Some(todo) = state.store.get_todo(todo_id).await.map_err(internal)? {
                if todo.status.is_open() {
                    if let Some(group_id) = todo.group_id.as_deref() {
                        if let Some(group) = state.store.active_group(group_id).await.map_err(internal)? {
                            let ws_ok = initial
                                .workspace_id
                                .as_deref()
                                .is_none_or(|ws_id| group.allows_workspace(ws_id));
                            if ws_ok {
                                let memberships = state.store.list_memberships().await.map_err(internal)?;
                                let membership = memberships
                                    .into_iter()
                                    .find(|member| member.group_id == group.id && member.agent_id == target_agent.id);
                                if group.lead_agent_id == target_agent.id || membership.is_some() {
                                    attached_group_id = Some(group.id);
                                    target_membership_id = membership.map(|member| member.id);
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    let agent_changed = target_agent.id != initial.agent_id;
    let target_runtime = params.runtime.unwrap_or(if agent_changed { target_agent.runtime } else { initial.runtime });
    let is_acp = target_runtime.capabilities().acp_options();
    let requested_model = params
        .model
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_owned);

    let account_id = if target_agent.id == initial.agent_id {
        initial.codex_account_id.as_deref()
    } else {
        target_agent.codex_account_id.as_deref()
    };
    let catalog_model = {
        let info = crate::rpc::codex_accounts::catalog(state, target_runtime, account_id).await?;
        let runtime_info = info.as_ref();
        if let Some(rt) = runtime_info {
            if !runtime_usable(rt) {
                return Err(invalid_params("目标运行时当前不可用"));
            }
        }
        let target_model_preview = if let Some(model) = requested_model.as_ref() {
            if !is_acp
                && (model != &initial.model || target_runtime != initial.runtime || agent_changed)
            {
                if let Some(rt) = runtime_info {
                    if !rt.models.iter().any(|entry| entry.id == *model)
                        && !(rt.models.is_empty() && target_agent.model == *model && target_agent.runtime == target_runtime)
                    {
                        return Err(invalid_params("当前运行时没有这个模型"));
                    }
                }
            }
            model.clone()
        } else if target_runtime != initial.runtime || target_agent.id != initial.agent_id {
            if target_agent.runtime == target_runtime && !target_agent.model.trim().is_empty() {
                target_agent.model.clone()
            } else {
                runtime_info
                    .and_then(|rt| {
                        rt.models
                            .iter()
                            .find(|entry| entry.is_default)
                            .or_else(|| rt.models.first())
                            .map(|entry| entry.id.clone())
                    })
                    .or_else(|| fallback_default_model(target_runtime).map(str::to_owned))
                    .ok_or_else(|| invalid_params(format!("没有可选的 {} 模型，请刷新模型目录", target_runtime.display_name())))?
            }
        } else {
            initial.model.clone()
        };
        let found = runtime_info.and_then(|rt| {
            rt.models
                .iter()
                .find(|entry| entry.id == target_model_preview)
                .cloned()
        });
        (target_model_preview, found)
    };
    let (target_model, catalog_model) = catalog_model;

    let explicit_effort = normalize_effort(params.reasoning_effort.as_deref());
    let target_reasoning_effort = if params.clear_reasoning_effort == Some(true) {
        None
    } else if let Some(ref requested) = explicit_effort {
        // ACP can report different choices for this session and after changing its model.
        if !is_acp {
            validate_effort_for_model(catalog_model.as_ref(), requested)?;
        }
        Some(requested.clone())
    } else if target_runtime != initial.runtime
        || target_model != initial.model
        || target_agent.id != initial.agent_id
    {
        if let Some(model) = catalog_model.as_ref() {
            let agent_preferred = normalize_effort(target_agent.reasoning_effort.as_deref());
            let preferred = if target_agent.id != initial.agent_id {
                agent_preferred
                    .as_deref()
                    .or(Some(target_agent.effort.as_str()))
            } else {
                initial
                    .reasoning_effort
                    .as_deref()
                    .or(agent_preferred.as_deref())
                    .or(Some(target_agent.effort.as_str()))
            };
            default_effort_for_model(model, preferred)
        } else if target_agent.id != initial.agent_id {
            normalize_effort(target_agent.reasoning_effort.as_deref())
                .or_else(|| initial.reasoning_effort.clone())
        } else {
            initial.reasoning_effort.clone()
        }
    } else {
        initial.reasoning_effort.clone()
    };

    if params.fast == Some(true) {
        if !target_runtime.capabilities().native_turn_options() {
            return Err(invalid_params("只有 Codex 运行时支持快速模式"));
        }
        if let Some(model) = catalog_model.as_ref() {
            if !model.codex_fast {
                return Err(invalid_params("这个模型没有提供快速模式"));
            }
        }
    }

    let needs_handoff =
        target_agent.id != initial.agent_id || target_runtime != initial.runtime;

    if !needs_handoff
        && is_acp
        && initial.native_session_id.is_some()
        && state.runtime_manager.is_running(&initial.id).await
    {
        let state = state.clone();
        let target_agent_id = target_agent.id.clone();
        let target_model = target_model.clone();
        let target_reasoning_effort = target_reasoning_effort.clone();
        let explicit_effort_given = explicit_effort.is_some();
        let clear_effort = params.clear_reasoning_effort == Some(true);
        return tokio::spawn(async move {
            let _model_update = state.acp_model_updates.lock().await;
            let previous = state
                .store
                .get_session(&params.session_id)
                .await
                .map_err(internal)?
                .ok_or_else(|| not_found("会话不存在"))?;
            if previous.status == SessionStatus::Archived {
                return Err(conflict("会话已归档"));
            }
            if previous.agent_id != target_agent_id || previous.runtime != target_runtime {
                return Err(conflict("会话配置已变更，请重试"));
            }
            if previous.native_session_id.is_none()
                || !state.runtime_manager.is_running(&previous.id).await
            {
                return update_stopped_or_fake_locked(
                    &state,
                    &params.session_id,
                    target_runtime,
                    target_model,
                    target_reasoning_effort,
                    explicit_effort_given || clear_effort,
                    target_agent.effort,
                )
                .await;
            }
            if !matches!(
                previous.status,
                SessionStatus::WaitingInput | SessionStatus::Interrupted
            ) || previous.pending_approval.is_some()
                || previous.turn_id.is_some()
            {
                return Err(conflict("请先结束当前回合并处理待审批请求"));
            }
            conversation_queue::ensure_no_delivery(&state, &previous.id).await?;
            let model_changed = target_model != previous.model;
            let explicit_model_given = requested_model.is_some();
            let mut effective_reasoning_effort = target_reasoning_effort;
            let mut clear_saved_effort = explicit_effort_given || clear_effort;
            if model_changed || explicit_model_given {
                state
                    .runtime_manager
                    .configure_acp_model(&previous.id, target_model.clone())
                    .await
                    .map_err(conflict)?;
            }
            if explicit_effort_given || effective_reasoning_effort != previous.reasoning_effort {
                if let Some(eff) = effective_reasoning_effort.as_deref() {
                    let result = state
                        .runtime_manager
                        .configure_acp_effort(&previous.id, eff.to_owned())
                        .await;
                    if let Err(error) = result {
                        // A target model change may drop thought_level entirely (or self-heal a drifted session);
                        // never leave SQLite pointing at the old model after configure_acp_model succeeded.
                        if model_changed || !explicit_effort_given {
                            tracing::warn!(
                                %error,
                                session_id = %previous.id,
                                model = %target_model,
                                "ACP session does not support requested effort; clearing reasoning effort"
                            );
                            effective_reasoning_effort = None;
                            clear_saved_effort = true;
                        } else {
                            return Err(conflict(error));
                        }
                    }
                }
            }

            let _update = state.session_updates.for_session(&previous.id).await;
            let mut session = state
                .store
                .get_session(&previous.id)
                .await
                .map_err(internal)?
                .ok_or_else(|| not_found("会话不存在"))?;
            if session.status == SessionStatus::Archived
                || session.runtime != previous.runtime
                || session.native_session_id != previous.native_session_id
                || session.agent_id != previous.agent_id
            {
                return Err(conflict("ACP 会话已变更"));
            }
            let previous_model = std::mem::replace(&mut session.model, target_model);
            session.reasoning_effort = effective_reasoning_effort;
            if let Some(eff) = session.reasoning_effort.as_deref() {
                session.effort = effort_bucket(eff, session.effort);
            }
            if clear_saved_effort {
                session.acp_options = strip_effort_acp_options(session.acp_options);
            }
            save_model_selection(&state, &mut session, &previous_model, None).await?;
            Ok(session)
        })
        .await
        .map_err(internal)?;
    }

    if needs_handoff {
        let _update = state.session_updates.for_session(&params.session_id).await;
        let mut session = state
            .store
            .get_session(&params.session_id)
            .await
            .map_err(internal)?
            .ok_or_else(|| not_found("会话不存在"))?;
        if session.status == SessionStatus::Archived {
            if !recover_owner || !agent_changed
                || state.store.active_agent(&session.agent_id).await.map_err(internal)?.is_some()
            {
                return Err(conflict("会话已归档"));
            }
            crate::standalone_session::validate_restore(state, &session).await?;
            session.sidebar = None;
        }
        if session_busy(&session) {
            return Err(conflict("请先结束当前回合并处理待审批请求"));
        }
        if session.agent_id != initial.agent_id || session.runtime != initial.runtime
            || session.codex_account_id != initial.codex_account_id
            || session.group_id != initial.group_id
        {
            return Err(conflict("会话执行者已变更，请刷新后再试"));
        }
        if agent_changed && state.store.active_agent(&target_agent.id).await.map_err(internal)?
            .is_none_or(|agent| agent.updated_at != target_agent.updated_at)
        {
            return Err(conflict("Agent 配置已变更，请重新选择"));
        }
        if target_runtime.capabilities().native_turn_options() {
            crate::rpc::codex_accounts::source_home(state, account_id).await?;
        }
        conversation_queue::pause_for_handoff(state, &session).await?;
        state
            .runtime_manager
            .stop_for_history(&session.id)
            .await
            .map_err(internal)?;

        agenta_runtime::adapter::remember_artifact_origin(&mut session);
        let previous_agent_id = session.agent_id.clone();
        let previous_runtime = session.runtime;
        let previous_model = std::mem::replace(&mut session.model, target_model.clone());
        session.agent_id = target_agent.id.clone();
        if session.group_id.is_none() {
            session.group_id = attached_group_id;
        }
        if agent_changed {
            session.agent_name_snapshot = Some(target_agent.name.clone());
            session.agent_color_snapshot = Some(target_agent.color.clone());
            if let Some(group_id) = &session.group_id {
                let group = state.store.active_group(group_id).await.map_err(internal)?
                    .ok_or_else(||conflict("会话所属小组已归档或删除"))?;
                session.group_name_snapshot = Some(group.name);
            }
            session.default_approval_reviewer = ApprovalReviewer::User;
        }
        session.codex_account_id = account_id.map(str::to_owned);
        session.membership_id = target_membership_id;
        session.runtime = target_runtime;
        session.reasoning_effort = target_reasoning_effort.clone();
        session.effort = session
            .reasoning_effort
            .as_deref()
            .map(|effort| effort_bucket(effort, target_agent.effort))
            .unwrap_or(target_agent.effort);
        session.native_session_id = None;
        agenta_core::session_decider::SessionDecider::apply(
            &mut session,
            agenta_core::session_decider::SessionCommand::RestoreIdle,
        )
        .map_err(internal)?;

        if target_runtime.capabilities().native_turn_options() {
            let previous_codex = (previous_runtime.capabilities().native_turn_options())
                .then(|| session.codex_options.as_ref())
                .flatten();
            let plan_mode = previous_codex.and_then(|options| options.plan_mode);
            // A different Agent must not inherit unattended execution or billing
            // preferences. Keep explicit read-only and supervised restrictions.
            let permission_preset = previous_codex
                .and_then(|options| options.permission_preset)
                .filter(|preset| !agent_changed || matches!(preset,
                    CodexPermissionPreset::ReadOnly | CodexPermissionPreset::AskForApproval));
            let permission_mode = if agent_changed {
                Some(permission_preset.map(|preset| preset.approval_policy()).unwrap_or("on-request").into())
            } else {
                previous_codex.and_then(|options| options.permission_mode.clone())
            };
            let supports_fast = catalog_model.as_ref().is_some_and(|model| model.codex_fast);
            let fast = match params.fast {
                Some(fast) => Some(fast),
                None if supports_fast && !agent_changed => previous_codex.and_then(|options| options.fast),
                None => Some(false),
            };
            session.codex_options = Some(CodexTurnOptions {
                model: Some(session.model.clone()),
                reasoning_effort: session.reasoning_effort.clone(),
                plan_mode,
                fast,
                permission_mode,
                permission_preset,
            });
            session.acp_options = None;
        } else {
            session.codex_options = None;
            session.acp_options = None;
        }

        let permission_mode_value = if target_runtime.capabilities().native_turn_options() {
            json!(session
                .codex_options
                .as_ref()
                .and_then(|options| options.permission_mode.as_deref())
                .unwrap_or("on-request"))
        } else {
            Value::Null
        };
        let permission_modes_value = if target_runtime.capabilities().native_turn_options() {
            json!(["on-request", "never"])
        } else {
            json!([])
        };
        let service_tier_value = if target_runtime.capabilities().native_turn_options()
            && session.codex_options.as_ref().and_then(|options| options.fast) == Some(true)
        {
            json!("priority")
        } else {
            Value::Null
        };
        let mut status_event = SessionEvent::new(&session.id, 0, SessionEventKind::Status);
        status_event.data = Some(json!({
            "composer": {
                "model": session.model,
                "modelProvider": Value::Null,
                "effort": session.reasoning_effort,
                "serviceTier": service_tier_value,
                "modelChoices": [],
                "modelChoiceId": Value::Null,
                "options": [],
                "commands": Value::Null,
                "contextUsage": Value::Null,
                "permissionMode": permission_mode_value,
                "permissionModes": permission_modes_value,
                "permissionPresets": Value::Null,
            }
        }));
        let model_label = model_display_name(target_runtime, &session.model, catalog_model.as_ref());
        let effort_suffix = session
            .reasoning_effort
            .as_deref()
            .map(|effort| format!(" · 思考强度：{}", effort_display_name(effort)))
            .unwrap_or_default();
        let notice_text = if target_agent.id != previous_agent_id {
            format!(
                "已切换 Agent 为「{}」（{} · {model_label}{effort_suffix}）。已保留对话记录。",
                target_agent.name,
                target_runtime.display_name(),
            )
        } else {
            format!(
                "已切换为 {} · {model_label}{effort_suffix}。已保留对话记录。",
                target_runtime.display_name(),
            )
        };
        let mut notice_event = SessionEvent::new(&session.id, 0, SessionEventKind::Notice);
        notice_event.text = Some(notice_text);
        if let Some((from, to)) =
            model_handoff_labels(state, previous_runtime, &previous_model, initial.codex_account_id.as_deref(), &session).await
        {
            notice_event.data = Some(json!({ "modelHandoff": { "from": from, "to": to } }));
        } else {
            // Switching agents can reset the cursor without changing the model label.
            notice_event.data = Some(json!({ "memorySyncReset": true }));
        }
        state
            .store
            .save_session_handoff(&mut session, &mut status_event, &mut notice_event, agent_changed)
            .await
            .map_err(internal)?;
        if agent_changed && !crate::space_worker::is_shared_session(&session.id) {
            if let Some(id) = session.todo_id.as_deref() {
                if let Some(todo) = state.store.get_todo(id).await.map_err(internal)? {
                    agenta_core::service::record_session_choice(&state.store, &session, &todo)
                        .await.map_err(internal)?;
                }
            }
        }
        for event in [status_event, notice_event] {
            state.broadcast(ServerEvent::SessionEvent { event });
        }
        state.broadcast(ServerEvent::SessionUpserted {
            session: session.clone(),
        });
        return Ok(session);
    }

    if target_runtime.capabilities().native_turn_options() {
        let _update = state.session_updates.for_session(&params.session_id).await;
        let mut session = state
            .store
            .get_session(&params.session_id)
            .await
            .map_err(internal)?
            .ok_or_else(|| not_found("会话不存在"))?;
        if session.status == SessionStatus::Archived {
            return Err(conflict("会话已归档"));
        }
        if !session.runtime.capabilities().native_turn_options()
            || session.agent_id != initial.agent_id
            || session.codex_account_id != initial.codex_account_id
        {
            return Err(conflict("会话运行时已变更"));
        }
        let previous = session.codex_options.clone().unwrap_or_default();
        let next_fast = match params.fast {
            Some(fast) => Some(fast),
            None
                if target_model != session.model
                    && !catalog_model.as_ref().is_some_and(|model| model.codex_fast) =>
            {
                Some(false)
            }
            None => previous.fast,
        };
        let next_options = CodexTurnOptions {
            model: Some(target_model.clone()),
            reasoning_effort: target_reasoning_effort.clone(),
            plan_mode: previous.plan_mode,
            fast: next_fast,
            permission_mode: previous.permission_mode,
            permission_preset: previous.permission_preset,
        };
        validate_codex_options(
            state,
            target_runtime,
            session.codex_account_id.as_deref(),
            &session.model,
            &next_options,
        )
        .await?;
        let previous_model = std::mem::replace(&mut session.model, target_model);
        session.reasoning_effort = target_reasoning_effort;
        if let Some(eff) = session.reasoning_effort.as_deref() {
            session.effort = effort_bucket(eff, session.effort);
        }
        session.codex_options = Some(next_options);
        save_model_selection(state, &mut session, &previous_model, None).await?;
        return Ok(session);
    }

    update_stopped_or_fake_locked(
        state,
        &params.session_id,
        target_runtime,
        target_model,
        target_reasoning_effort,
        explicit_effort.is_some() || params.clear_reasoning_effort == Some(true),
        target_agent.effort,
    )
    .await
}

async fn update_stopped_or_fake_locked(
    state: &AppState,
    session_id: &str,
    target_runtime: RuntimeKind,
    target_model: String,
    target_reasoning_effort: Option<String>,
    update_acp_effort_options: bool,
    fallback_effort: Effort,
) -> Result<Session, RpcError> {
    let _update = state.session_updates.for_session(session_id).await;
    let mut session = state
        .store
        .get_session(session_id)
        .await
        .map_err(internal)?
        .ok_or_else(|| not_found("会话不存在"))?;
    if session.status == SessionStatus::Archived {
        return Err(conflict("会话已归档"));
    }
    if session.runtime != target_runtime {
        return Err(conflict("会话运行时已变更"));
    }
    if session_busy(&session) {
        return Err(conflict("请先结束当前回合并处理待审批请求"));
    }
    conversation_queue::ensure_no_delivery(state, &session.id).await?;
    if target_runtime.capabilities().model_catalog_source
        == agenta_protocol::ModelCatalogMode::Static
        && state.runtime_manager.is_running(&session.id).await
    {
        state
            .runtime_manager
            .stop_for_history(&session.id)
            .await
            .map_err(internal)?;
    }

    let previous_model = std::mem::replace(&mut session.model, target_model);
    session.reasoning_effort = target_reasoning_effort;
    if let Some(eff) = session.reasoning_effort.as_deref() {
        session.effort = effort_bucket(eff, fallback_effort);
    }
    if target_runtime.capabilities().acp_options() && update_acp_effort_options {
        session.acp_options = strip_effort_acp_options(session.acp_options);
    }

    let mut status_event = SessionEvent::new(&session.id, 0, SessionEventKind::Status);
    status_event.data = Some(json!({
        "composer": {
            "model": session.model,
            "modelProvider": Value::Null,
            "effort": session.reasoning_effort,
        }
    }));
    save_model_selection(state, &mut session, &previous_model, Some(status_event)).await?;
    Ok(session)
}
