use crate::session_effects::SessionEffectWorker;
use agenta_core::session_decider::{SessionCommand, SessionDecider};
use crate::{
    attachments,
    conversation_provider::{apply_group_policy, resolve_session_scope, SessionScope},
    conversation_queue,
    state::AppState,
};
use agenta_core::{
    input_commands,
    service::{self, new_id},
    store::{CreateReplayError, CreateRequest},
};
use agenta_protocol::*;
use agenta_runtime::{codex, ContextNotes, RuntimeContext};
use chrono::Utc;
use serde::{de::DeserializeOwned, Deserialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::path::Path;

mod background;
pub(crate) mod codex_accounts;
mod conversation_skills;
pub(crate) mod network_recovery;
#[cfg(test)]
pub(crate) mod tests;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SteerMessageParams {
    #[serde(flatten)]
    message: SendMessageParams,
    expected_turn_id: String,
    #[serde(default)]
    queue_if_unavailable: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConfigureAcpModelParams {
    session_id: String,
    model_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RestartWithPermissionsParams {
    #[serde(flatten)]
    session: SessionIdParams,
    expected_turn_id: String,
    mode: String,
}

pub async fn dispatch(
    state: &AppState,
    method: &str,
    params: Option<Value>,
) -> Result<Value, RpcError> {
    // These explicit user actions are distinct from automatic follow-ups,
    // which also produce UserMessage events in the runtime transcript.
    let message_session = match method {
        "session.send" | "session.steer" | "session.queueAdd" => params
            .as_ref()
            .and_then(|p| p["sessionId"].as_str())
            .map(str::to_owned),
        _ => None,
    };
    let submitted = (message_session.is_some() || method == "session.create").then(Utc::now);
    // Keep the large method-dispatch future off caller stacks, including concurrent RPCs.
    let result = Box::pin(dispatch_inner(state, method, params)).await?;
    let session_id = if method == "session.create" {
        result["id"].as_str()
    } else {
        message_session.as_deref()
    };
    if let (Some(id), Some(submitted)) = (session_id, submitted) {
        // Delivery has succeeded. Never report a send failure and invite a
        // duplicate message if the subsequent Todo update fails.
        if let Err(error) = Box::pin(reopen_after_input(state, id, submitted, method == "session.create")).await {
            tracing::warn!(%error, session_id = id, "could not reopen Todo after user input");
        }
    }
    Ok(result)
}

async fn reopen_after_input(
    state: &AppState,
    id: &str,
    submitted: chrono::DateTime<Utc>,
    created: bool,
) -> anyhow::Result<()> {
    // Do not wait for the global session lock again on ordinary sends.
    let candidate: Option<String> = sqlx::query_scalar(
        "SELECT t.id FROM entities s JOIN entities t ON t.id=json_extract(s.data,'$.todoId')
         WHERE s.kind='session' AND s.id=? AND json_extract(s.data,'$.assignment') IS NULL
           AND t.kind='todo' AND (json_extract(t.data,'$.status')='done' OR
             (json_extract(t.data,'$.assigneeIsExplicit')=1 AND
              json_extract(t.data,'$.assigneeAgentId')<>json_extract(s.data,'$.agentId')))",
    )
    .bind(id)
    .fetch_optional(state.store.pool())
    .await?;
    let Some(todo_id) = candidate else { return Ok(()) };
    let _update = state.session_updates.for_session(id).await;
    let _projection = state.session_updates.projection(&todo_id).await;
    let Some(session) = state.store.get_session(id).await? else { return Ok(()) };
    // Replaying an idempotent create must not undo a later acceptance.
    if session.todo_id.as_ref() != Some(&todo_id)
        || session.assignment.is_some()
        || (created && session.created_at < submitted)
    {
        return Ok(());
    }
    // Existing conversations predate the choice record. Only a new desktop
    // message can authorize them, never a timer, replay or member callback.
    if !created && !crate::space_worker::is_shared_session(id) {
        if let Some(todo) = state.store.get_todo(&todo_id).await? {
            service::record_session_choice(&state.store, &session, &todo).await?;
            if todo.status != TodoStatus::Done {
                return Ok(());
            }
        }
    }
    if let Some(todo) = service::reopen_after_input(&state.store, &todo_id, submitted).await? {
        state.broadcast(ServerEvent::TodoUpserted { todo });
    }
    Ok(())
}

async fn dispatch_inner(
    state: &AppState,
    method: &str,
    params: Option<Value>,
) -> Result<Value, RpcError> {
    if method.starts_with("spaceWorker.") {
        return crate::space_worker::dispatch(state, method, params).await;
    }
    let _worker_reset = if method == "app.reset" {
        Some(state.space_worker_updates.lock().await)
    } else {
        None
    };
    // Serialize session/Todo rewrites and group membership mutations with
    // each other, including cleanup when a group or Agent is deleted.
    let _single = match method {
        "session.archive"
        | "session.restore"
        | "session.delete"
        | "session.rename"
        | "session.updateSidebar"
        | "session.markRead"
        | "session.setApprovalReviewer"
        | "session.interrupt"
        | "session.queueAdd"
        | "session.queueEdit"
        | "session.queueRemove"
        | "session.queueSendNow"
        | "session.queueResume" => {
            let id = params.as_ref().and_then(|p| p.get("sessionId")).and_then(Value::as_str)
                .ok_or_else(|| invalid_params("sessionId"))?;
            Some(state.session_updates.for_session(id).await)
        }
        _ => None,
    };
    let _session_update = match method {
        "app.reset"
        | "app.completeOnboarding"
        | "project.create"
        | "project.update"
        | "todo.createFromSession"
        | "todo.update"
        | "settings.update"
        | "background.setPaused"
        | "background.retry"
        | "routine.save"
        | "routine.setEnabled"
        | "routine.delete"
        | "session.reportProgress"
        | "session.followup"
        | "session.followupCancel"
        | "session.followupRunNow"
        | "session.registerArtifact"
        | "session.getTodoContext"
        | "session.askUser"
        | "delegation.create"
        | "delegation.steer"
        | "delegation.cancel"
        | "delegation.accept"
        | "pullRequest.link"
        | "memory.remember"
        | "memory.add"
        | "memory.update"
        | "memory.delete"
        | "approval.request"
        | "approval.resolve"
        | "router.saveRule"
        | "router.deleteRule"
        | "todo.complete"
        | "todo.markCompletionRead"
        | "todo.delete"
        | "session.promote"
        | "session.finish"
        | "session.cleanup"
        | "session.copy"
        | "session.promoteProject"
        | "workspace.remove"
        | "agent.create"
        | "agent.update"
        | "agent.delete"
        | "agent.updateBot"
        | "group.create"
        | "group.update"
        | "group.addMember"
        | "membership.update"
        | "group.delete" => Some(state.session_updates.lock().await),
        _ => None,
    };
    // Agent edits and legacy owner discovery also write the binding. Keep an
    // older Agent snapshot from restoring a policy the user just disabled.
    let _lark_binding = match method {
        "agent.updateBot" | "agent.update" | "agent.delete" | "workspace.add"
        | "workspace.remove" | "app.reset" | "app.completeOnboarding" => {
            Some(state.lark_bindings.lock().await)
        }
        _ => None,
    };
    match method {
        "app.storageStats" => to_value(state.storage_stats().await?),
        "app.compactStorage" => to_value(state.compact_storage().await?),
        "app.health" => Ok(json!({
            "ok": true,
            "version": env!("CARGO_PKG_VERSION"),
            "home": state.home.to_string_lossy(),
            "uptimeSecs": state.uptime_secs(),
            "environmentId": state.environment_id().await.map_err(internal)?,
        })),
        "app.bootstrap" => {
            let bootstrap = state.bootstrap().await.map_err(internal)?;
            to_value(bootstrap)
        }
        "app.completeOnboarding" => {
            let params: CompleteOnboardingParams = parse(params)?;
            service::complete_onboarding(&state.store, &params, &state.home.to_string_lossy())
                .await
                .map_err(internal)?;
            state.refresh_sources().await.map_err(internal)?;
            let bootstrap = state.bootstrap().await.map_err(internal)?;
            state.broadcast(ServerEvent::Bootstrap {
                bootstrap: bootstrap.clone(),
            });
            to_value(bootstrap)
        }
        "codexAccount.add" => Box::pin(codex_accounts::add(state, parse(params)?)).await,
        "codexAccount.remove" => Box::pin(codex_accounts::remove(state, parse(params)?)).await,
        "runtime.refreshCodex" => Box::pin(codex_accounts::refresh(state, parse(params)?)).await,
        "runtime.detectOne" => {
            let p: RuntimeDetectOneParams = parse(params)?;
            to_value(Box::pin(state.detect_one(p.runtime, p.account_id.as_deref())).await?)
        }
        "runtime.checkUpdate" => to_value(Box::pin(crate::runtime_update::check(state, parse(params)?)).await?),
        "runtime.update" => to_value(Box::pin(crate::runtime_update::start(state, parse(params)?)).await?),
        "runtime.update.cancel" => {
            let p: RuntimeModelsParams = parse(params)?;
            to_value(state.runtime_updates.cancel(p.runtime).await?)
        }
        "runtime.update.status" => {
            let p: RuntimeAuthStatusParams = parse(params)?;
            to_value(state.runtime_updates.status(p.runtime).await)
        }
        "runtime.auth.status" => {
            let params: RuntimeAuthStatusParams = parse(params)?;
            to_value(state.runtime_auth.status(params.runtime).await)
        }
        "runtime.auth.login" => to_value(Box::pin(state.runtime_auth.start(state, parse(params)?)).await?),
        "runtime.auth.cancel" => to_value(state.runtime_auth.cancel(parse(params)?).await?),
        "runtime.auth.logout" => to_value(Box::pin(state.runtime_auth.logout(state, parse(params)?)).await?),
        "app.detectRuntimes" => {
            let runtimes = state.refresh_runtimes().await;
            to_value(runtimes)
        }
        "app.seedDemo" => {
            service::seed_demo(&state.store).await.map_err(internal)?;
            let bootstrap = state.bootstrap().await.map_err(internal)?;
            state.broadcast(ServerEvent::Bootstrap {
                bootstrap: bootstrap.clone(),
            });
            to_value(bootstrap)
        }
        "app.reset" => {
            let confirm = params
                .as_ref()
                .and_then(|value| value.get("confirm"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if !confirm {
                return Err(invalid_params("reset 需要 confirm: true"));
            }
            state.runtime_manager.stop_all().await;
            crate::space_worker::clear(state).await.map_err(internal)?;
            crate::spaces::memberships::clear(state).await.map_err(internal)?;
            state.store.clear_all().await.map_err(internal)?;
            state.refresh_sources().await.map_err(internal)?;
            let bootstrap = state.bootstrap().await.map_err(internal)?;
            state.broadcast(ServerEvent::Bootstrap {
                bootstrap: bootstrap.clone(),
            });
            to_value(bootstrap)
        }
        "routine.list" => {
            let routines = agenta_core::routines::list(&state.store)
                .await
                .map_err(internal)?;
            to_value(routines)
        }
        "background.inspect" => background::inspect(state, parse(params)?).await,
        "background.setPaused" => background::set_paused(state, parse(params)?).await,
        "background.retry" => background::retry(state, parse(params)?).await,
        "routine.save" => {
            let routine = agenta_core::routines::save(&state.store, parse(params)?, Utc::now())
                .await
                .map_err(invalid_params)?;
            state.broadcast(ServerEvent::RoutineUpserted {
                routine: routine.clone(),
            });
            to_value(routine)
        }
        "routine.setEnabled" => {
            let params: SetRoutineEnabledParams = parse(params)?;
            let routine = agenta_core::routines::set_enabled(
                &state.store,
                &params.id,
                params.enabled,
                Utc::now(),
            )
            .await
            .map_err(invalid_params)?;
            state.broadcast(ServerEvent::RoutineUpserted {
                routine: routine.clone(),
            });
            to_value(routine)
        }
        "routine.delete" => {
            let params: DeleteRoutineParams = parse(params)?;
            agenta_core::routines::delete(&state.store, &params.id)
                .await
                .map_err(internal)?;
            state.broadcast(ServerEvent::RoutineRemoved { id: params.id });
            Ok(json!({"ok":true}))
        }
        "session.registerArtifact" => {
            to_value(crate::agent_tools::register_artifact(state, parse(params)?).await?)
        }
        "session.getTodoContext" => {
            to_value(crate::agent_tools::get_todo_context(state, parse(params)?).await?)
        }
        "session.askUser" => to_value(crate::agent_tools::ask_user(state, parse(params)?).await?),
        "session.awaitQuestion" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase", deny_unknown_fields)]
            struct AwaitQuestion {
                session_id: String,
                id: String,
            }
            let params: AwaitQuestion = parse(params)?;
            let session = state
                .store
                .get_session(&params.session_id)
                .await
                .map_err(internal)?
                .ok_or_else(|| not_found("会话不存在"))?;
            let wait = match session.runtime.capabilities().question_protocol {
                QuestionProtocol::NativeBlockingRpc => agenta_runtime::codex::MCP_QUESTION_WAIT,
                // ACP's stdio server descriptor cannot set a tool timeout.
                // Leave margin below the DSH client's 60-second default.
                _ => std::time::Duration::from_secs(45),
            };
            crate::agent_tools::await_question(
                state,
                &params.session_id,
                &params.id,
                wait,
            )
            .await
        }
        "session.confirmQuestionReply" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase", deny_unknown_fields)]
            struct ConfirmQuestionReply {
                session_id: String,
                id: String,
                lease: String,
            }
            let params: ConfirmQuestionReply = parse(params)?;
            let confirmed = crate::agent_tools::confirm_question_reply(
                state,
                &params.session_id,
                &params.id,
                &params.lease,
            )
            .await?;
            Ok(json!({"confirmed": confirmed}))
        }
        "session.followup" => {
            let routine =
                crate::agent_tools::schedule_followup(state, parse(params)?).await?;
            to_value(routine)
        }
        "session.followupCancel" => {
            let params: CancelFollowupParams = parse(params)?;
            let cancelled = crate::agent_tools::cancel_followup(state, params).await?;
            to_value(json!({"cancelled": cancelled}))
        }
        "session.followupRunNow" => {
            let params: SessionIdParams = parse(params)?;
            let ran = Box::pin(crate::agent_tools::run_followup_now(state, &params.session_id)).await?;
            to_value(json!({"ran": ran}))
        }
        "delegation.create" => {
            let delegation = Box::pin(crate::agent_tools::delegate(state, parse(params)?)).await?;
            to_value(delegation)
        }
        "delegation.query" => {
            to_value(Box::pin(crate::agent_tools::query_delegations(state, parse(params)?)).await?)
        }
        "delegation.list" => {
            let delegations =
                Box::pin(crate::agent_tools::check_delegations(state, parse(params)?)).await?;
            to_value(delegations)
        }
        "delegation.steer" => {
            let delegation =
                crate::agent_tools::steer_delegation(state, parse(params)?).await?;
            to_value(delegation)
        }
        "delegation.cancel" => {
            to_value(Box::pin(crate::agent_tools::cancellation::cancel_delegation(state, parse(params)?)).await?)
        }
        "delegation.accept" => {
            let delegation =
                crate::agent_tools::accept_delegation(state, parse(params)?).await?;
            to_value(delegation)
        }
        "pullRequest.link" => {
            let link = crate::agent_tools::link_pull_request(state, parse(params)?).await?;
            to_value(link)
        }
        "memory.remember" => {
            let memory = crate::agent_tools::remember(state, parse(params)?).await?;
            to_value(memory)
        }
        "memory.recall" => {
            let memories = crate::agent_tools::recall(state, parse(params)?).await?;
            to_value(memories)
        }
        "memory.add" => {
            let params: AddMemoryParams = parse(params)?;
            let scope_id = match params.scope {
                MemoryScope::Global => agenta_core::memory::GLOBAL_SCOPE_ID,
                _ => {
                    let trimmed = params.scope_id.trim();
                    if trimmed.is_empty() {
                        return Err(invalid_params("记忆作用域 ID 不能为空"));
                    }
                    trimmed
                }
            };
            let memory = agenta_core::memory::remember(
                &state.store,
                params.scope,
                scope_id,
                &params.content,
                None,
                Utc::now(),
            )
            .await
            .map_err(invalid_params)?;
            state.broadcast(ServerEvent::MemoryUpserted {
                memory: memory.clone(),
            });
            to_value(memory)
        }
        "memory.update" => {
            let memory = crate::agent_tools::update_memory(state, parse(params)?).await?;
            to_value(memory)
        }
        "delivery.enqueue" => {
            let params: agenta_protocol::EnqueueDeliveryParams = parse(params)?;
            if params.destination != agenta_protocol::DeliveryDestination::Desktop {
                return Err(invalid_params("外发消息须由已批准的动作创建"));
            }
            let settings = state
                .store
                .settings(&state.home.to_string_lossy())
                .await
                .map_err(internal)?;
            let next_at = agenta_core::outbox::hold_until(settings.quiet_hours.as_ref(), Utc::now());
            let delivery = agenta_core::outbox::enqueue(
                &state.store,
                agenta_core::outbox::NewDelivery {
                    destination: params.destination,
                    target: params.target,
                    kind: params.kind,
                    payload: params.payload,
                    idempotency_key: params.idempotency_key,
                    next_at,
                },
            )
            .await
            .map_err(internal)?;
            to_value(delivery)
        }
        "delivery.due" => {
            let due = agenta_core::outbox::due(&state.store, Utc::now())
                .await
                .map_err(internal)?;
            to_value(due)
        }
        "delivery.ack" => {
            let params: agenta_protocol::DeliveryAckParams = parse(params)?;
            let acked = agenta_core::outbox::ack(&state.store, &params.ids, Utc::now())
                .await
                .map_err(internal)?;
            to_value(json!({ "acked": acked }))
        }
        "delivery.list" => {
            let limit = params
                .and_then(|value| value.get("limit").and_then(Value::as_u64))
                .unwrap_or(20)
                .min(100) as i64;
            let deliveries = agenta_core::outbox::list(&state.store, limit)
                .await
                .map_err(internal)?;
            to_value(deliveries)
        }
        "memory.list" => {
            let memories = crate::agent_tools::list_memories(state, parse(params)?).await?;
            to_value(memories)
        }
        "memory.delete" => {
            let params: DeleteMemoryParams = parse(params)?;
            let deleted = crate::agent_tools::delete_memory(state, params).await?;
            to_value(json!({"deleted": deleted}))
        }
        "session.reportProgress" => {
            to_value(crate::agent_tools::report_progress(state, parse(params)?).await?)
        }
        "approval.listForTodo" => {
            let params: ListTodoActionsParams = parse(params)?;
            to_value(
                agenta_core::actions::list_for_todo(&state.store, &params.todo_id)
                    .await
                    .map_err(internal)?,
            )
        }
        "approval.request" => {
            let action = crate::agent_tools::request_approval(state, parse(params)?).await?;
            to_value(action)
        }
        "approval.resolve" => {
            let action = crate::agent_tools::resolve_action(state, parse(params)?).await?;
            to_value(action)
        }
        "todo.list" => {
            let todos = state.store.list_todos().await.map_err(internal)?;
            to_value(todos)
        }
        "todo.create" => {
            let mut params: CreateTodoParams = parse(params)?;
            let todo = if let Some(request) = create_request(params.request_id.take(), &params)? {
                if let Some(todo) = replay_create::<Todo>(state, "todo", &request).await? {
                    return to_value(todo);
                }
                match service::create_todo_once(&state.store, params, Some(&request))
                    .await
                    .map_err(internal)?
                {
                    Some(todo) => todo,
                    None => return to_value(created_object::<Todo>(state, "todo", &request).await?),
                }
            } else {
                service::create_todo(&state.store, params).await.map_err(internal)?
            };
            state.broadcast(ServerEvent::TodoUpserted { todo: todo.clone() });
            to_value(todo)
        }
        "todo.listCopies" => {
            let params: crate::todo_copies::ListParams = parse(params)?;
            crate::todo_copies::list(state, &params.todo_id).await
        }
        "todo.publishCopy" => crate::todo_copies::publish(state, parse(params)?).await,
        "todo.createFromSession" => {
            let params: CreateTodoFromSessionParams = parse(params)?;
            to_value(crate::agent_tools::create_todo(state, params).await?)
        }
        "space.list" | "space.create" | "space.join" | "space.get" | "space.invite"
        | "space.projectCreate" | "space.projectUpdate"
        | "space.memberRevoke" | "space.todoCreate" | "space.todoUpdate" | "space.todoReview"
        | "space.groupCreate" | "space.groupSetAgents" | "space.agentInvite"
        | "space.agentRevoke" | "space.todoDispatch" | "space.todoScheduleFollowup"
        | "space.todoCancelFollowup" => {
            crate::spaces::desktop(state, method, params).await
        }
        "todo.update" => Box::pin(handle_todo_update(state, params)).await,
        "todo.complete" => Box::pin(handle_todo_complete(state, params)).await,
        "todo.markCompletionRead" => {
            let params: MarkTodoCompletionReadParams = parse(params)?;
            if let Some(todo) = state.store.mark_todo_completion_read(&params.id, params.completed_at)
                .await.map_err(internal)?
            {
                state.broadcast(ServerEvent::TodoUpserted { todo });
            }
            Ok(json!({"ok": true}))
        }
        "todo.delete" => Box::pin(handle_todo_delete(state, params)).await,
        "session.list" => {
            let params: ListSessionsParams = parse_or_default(params)?;
            let mut sessions = state.store.list_sessions().await.map_err(internal)?;
            if let Some(todo_id) = params.todo_id {
                sessions.retain(|session| session.todo_id.as_deref() == Some(todo_id.as_str()));
            }
            if !params.include_archived.unwrap_or(false) {
                sessions.retain(|session| session.status != SessionStatus::Archived);
            }
            to_value(sessions)
        }
        "session.create" => {
            let params: CreateSessionParams = parse(params)?;
            let session = create_session(state, params).await?;
            to_value(session)
        }
        "session.configureCodex" => {
            let mut params: ConfigureCodexParams = parse(params)?;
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
            let saved_preset = session.codex_options.as_ref().and_then(|options| options.permission_preset);
            if params.options.permission_preset.is_some() && params.options.permission_preset != saved_preset {
                return Err(invalid_params("请通过会话权限配置切换权限"));
            }
            if saved_preset.is_some() {
                params.options.permission_preset = saved_preset;
            }
            if let Some(saved) = &session.codex_options {
                if saved_preset.is_some() || saved.permission_mode.is_some() {
                    params.options.permission_mode.clone_from(&saved.permission_mode);
                }
            }
            validate_codex_options(state, session.runtime, session.codex_account_id.as_deref(), &session.model, &params.options).await?;
            let previous_model = session.model.clone();
            if let Some(model) = params
                .options
                .model
                .as_deref()
                .map(str::trim)
                .filter(|model| !model.is_empty())
            {
                session.model = model.to_owned();
            }
            if let Some(effort) = crate::conversation_target::normalize_effort(
                params.options.reasoning_effort.as_deref(),
            ) {
                session.reasoning_effort = Some(effort.clone());
                session.effort =
                    crate::conversation_target::effort_bucket(&effort, session.effort);
            }
            session.codex_options = Some(params.options);
            crate::conversation_target::save_model_selection(state, &mut session, &previous_model, None).await?;
            to_value(session)
        }
        "session.configureAcpModel" => {
            let params: ConfigureAcpModelParams = parse(params)?;
            let state = state.clone();
            // Persist a native change even if the caller disconnects while it is in flight.
            let session = tokio::spawn(async move { configure_acp_model(&state, params).await })
                .await
                .map_err(internal)??;
            to_value(session)
        }
        "session.configureTarget" => {
            to_value(Box::pin(crate::conversation_target::configure_target(state, parse(params)?)).await?)
        }
        "runtime.conversationCatalog" => {
            crate::conversation_provider::conversation_catalog(state, parse(params)?).await
        }
        "runtime.conversationSkills" => {
            conversation_skills::lookup(state, parse(params)?, None).await
        }
        "runtime.conversationSkill" => {
            let params: ConversationSkillParams = parse(params)?;
            conversation_skills::lookup(state, params.scope, Some(params.name)).await
        }
        "session.configureAcpOption" => {
            to_value(crate::conversation_provider::configure_acp_option(state, parse(params)?).await?)
        }
        "session.answerQuestion" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct QuestionParams {
                session_id: String, request_id: String,
                answers: std::collections::BTreeMap<String, Vec<String>>,
            }
            let params: QuestionParams = parse(params)?;
            crate::conversation_interaction::answer_question(state, &params.session_id, params.request_id, params.answers).await?;
            Ok(json!({"ok": true}))
        }
        "session.configurePermissions" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct PermissionParams { session_id: String, mode: String }
            let params: PermissionParams = parse(params)?;
            let session = crate::conversation_interaction::configure_permissions(state, &params.session_id, params.mode).await?;
            Ok(json!({"ok": true, "session": session}))
        }
        "session.runtimeActive" => {
            let params: SessionIdParams = parse(params)?;
            Ok(json!(state.runtime_manager.is_running(&params.session_id).await))
        }
        "session.search" => {
            #[derive(Deserialize)]
            struct SearchParams { query: String }
            let params: SearchParams = parse(params)?;
            let query = params.query.trim();
            let query = query.strip_prefix('"').and_then(|value| value.strip_suffix('"')).unwrap_or(query);
            if query.is_empty() {
                return Ok(json!([]));
            }
            if query.chars().count() > 300 {
                return Err(invalid_params("搜索词不能超过 300 字"));
            }
            to_value(state.store.search_conversations(query).await.map_err(internal)?)
        }
        "session.contextExcerpt" => {
            let params: SessionIdParams = parse(params)?;
            crate::conversation_references::excerpt(state, &params.session_id).await
        }
        "workspace.conversationPullRequests" => {
            crate::conversation_references::pull_requests(state, parse(params)?).await
        }
        "conversation.searchFiles" => {
            crate::conversation_references::search_files(state, parse(params)?).await
        }
        "session.fork" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct ForkParams { session_id: String, seq: i64 }
            let params: ForkParams = parse(params)?;
            to_value(crate::conversation_history::fork(state, &params.session_id, params.seq).await?)
        }
        "session.rewind" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct RewindParams { session_id: String, seq: i64, restore_files: bool }
            let params: RewindParams = parse(params)?;
            let result = if params.restore_files {
                crate::conversation_history::rewind_with_restore(state, &params.session_id, params.seq, true, |request| async move {
                    crate::conversation_changes::prepare_rewind_workspace(state, &request).await
                }).await?
            } else {
                crate::conversation_history::rewind(state, &params.session_id, params.seq, false).await?
            };
            crate::conversation_checkpoints::discard(&params.session_id);
            to_value(result)
        }
        "session.changeSources" => {
            let params: SessionIdParams = parse(params)?;
            to_value(crate::conversation_changes::change_sources(state, &params.session_id).await.map_err(internal)?)
        }
        "session.changes" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct ChangesParams { session_id: String, source: crate::conversation_changes::ChangeSource }
            let params: ChangesParams = parse(params)?;
            to_value(crate::conversation_changes::review_changes(state, &params.session_id, params.source).await.map_err(internal)?)
        }
        "session.queue" => {
            let params: SessionIdParams = parse(params)?;
            to_value(conversation_queue::list(state, &params.session_id).await?)
        }
        "session.queueAdd" => to_value(conversation_queue::enqueue(state, parse(params)?).await?),
        "session.queueEdit" | "session.queueRemove" | "session.queueSendNow" => to_value(
            Box::pin(conversation_queue::update_item(state, parse(params)?, method)).await?,
        ),
        "session.queueResume" => {
            let params: SessionIdParams = parse(params)?;
            to_value(Box::pin(conversation_queue::resume(state, &params.session_id)).await?)
        }
        "session.send" => {
            Box::pin(send_session_unlocked(state, parse(params)?)).await?;
            Ok(json!({"ok": true}))
        }
        "session.steer" => {
            use agenta_runtime::manager::SteerError;

            let SteerMessageParams {
                message: params,
                expected_turn_id,
                queue_if_unavailable,
            } = parse(params)?;
            let session = state
                .store
                .get_session(&params.session_id)
                .await
                .map_err(internal)?
                .ok_or_else(|| not_found("会话不存在"))?;
            if !session.runtime.capabilities().mid_turn_steer
                && !session.runtime.capabilities().acp_options()
            {
                return Err(conflict("当前运行时不支持运行中立即发送"));
            }
            let codex = session.runtime.capabilities().mid_turn_steer;
            if session.status == SessionStatus::Archived
                || (queue_if_unavailable && (!codex || expected_turn_id.is_empty()))
            {
                return Err(conflict("当前会话无法立即发送"));
            }
            if session.pending_approval.is_some()
                || session.status == SessionStatus::WaitingApproval
            {
                return Err(conflict("请先处理当前回合的审批"));
            }
            let invalid_turn = session.status != SessionStatus::Running
                || (codex
                    && (expected_turn_id.is_empty()
                        || session.turn_id.as_deref() != Some(expected_turn_id.as_str())));
            if invalid_turn && !queue_if_unavailable {
                return Err(conflict(if codex {
                    SteerError::TurnUnavailable.to_string()
                } else {
                    "目标回合已结束或当前无法立即发送".into()
                }));
            }
            let uploads = message_uploads(&params.text, params.attachments)?;
            let state = state.clone();
            // Finalize the files even if the caller disconnects while Codex replies.
            tokio::spawn(async move {
                let staged = attachments::stage(&state.home, &session.id, uploads)
                    .await
                    .map_err(internal)?;
                if !codex {
                    let check = {
                        let _update = state.session_updates.for_session(&session.id).await;
                        crate::conversation_provider::check_steer_permissions(&state, &session).await
                    };
                    if let Err(error) = check {
                        attachments::remove_turn(&staged).await;
                        return Err(error);
                    }
                }
                let result = if invalid_turn || (codex && !state.runtime_manager.is_ready(&session.id).await) {
                    Err(SteerError::TurnUnavailable.into())
                } else {
                    state.runtime_manager
                        .steer(&session.id, expected_turn_id, params.text.clone(), staged.clone(), None)
                        .await
                };
                let error = match result {
                    Ok(result) => return Ok(result),
                    Err(error) => error,
                };
                let kind = error.downcast_ref::<SteerError>();
                if matches!(kind, Some(SteerError::Unconfirmed)) {
                    return Err(conflict(error));
                }
                let result = if queue_if_unavailable && matches!(kind, Some(SteerError::TurnUnavailable)) {
                    conversation_queue::enqueue_rejected_steer(&state, &session, params.text, &staged)
                        .await.map(|queue| json!({"queue": queue}))
                } else {
                    Err(conflict(error))
                };
                if result.is_err() {
                    attachments::remove_turn(&staged).await;
                }
                result
            })
            .await
            .map_err(internal)?
        }
        "session.getApprovalReviewer" => {
            let params: SessionIdParams = parse(params)?;
            let session = state
                .store
                .get_session(&params.session_id)
                .await
                .map_err(internal)?
                .ok_or_else(|| not_found("会话不存在"))?;
            if !session.runtime.capabilities().native_turn_options() {
                return Err(invalid_params("审批方式仅适用于 Codex 会话"));
            }
            let reviewer = state
                .store
                .session_approval_reviewer(&session)
                .await
                .map_err(internal)?;
            to_value(reviewer)
        }
        "session.setApprovalReviewer" => {
            let params: SetSessionApprovalReviewerParams = parse(params)?;
            if !state
                .store
                .set_session_approval_reviewer(&params.session_id, params.reviewer)
                .await
                .map_err(internal)?
            {
                return Err(conflict("审批方式只能改未归档的 Codex 会话"));
            }
            to_value(params.reviewer)
        }
        "session.interrupt" => {
            // A stale cancel button must never fall through to a live interrupt,
            // even when the supplied sequence was malformed.
            let expected = params.as_ref().and_then(|p| p.get("expectedRetrySeq"))
                .map(|seq| seq.as_i64().ok_or_else(|| invalid_params("expectedRetrySeq")))
                .transpose()?;
            let params: SessionIdParams = parse(params)?;
            if let Some(seq) = expected {
                if let Some(mut session) = state.store.get_session(&params.session_id).await.map_err(internal)? {
                    network_recovery::cancel_pending(state, &mut session, Some(seq), "user").await?;
                }
            } else {
                interrupt_session_locked(state, &params.session_id, None).await?;
            }
            Ok(json!({"ok": true}))
        }
        "session.restartWithPermissions" => {
            Box::pin(restart_with_permissions(state, parse(params)?)).await?;
            Ok(json!({"ok": true}))
        }
        "session.resume" => {
            let params: SessionIdParams = parse(params)?;
            Box::pin(resume_interrupted_session(state, &params.session_id)).await?;
            Ok(json!({"ok": true}))
        }
        "session.approve" => {
            let params: ApproveParams = parse(params)?;
            state
                .runtime_manager
                .approve(
                    &params.session_id,
                    params.approval_id,
                    params.decision,
                    params.content,
                )
                .await
                .map_err(|error| invalid_params(error.to_string()))?;
            Ok(json!({"ok": true}))
        }
        "session.events" => {
            let params: SessionEventsParams = parse(params)?;
            let session = state
                .store
                .get_session(&params.session_id)
                .await
                .map_err(internal)?
                .ok_or_else(|| not_found("会话不存在"))?;
            let events = if params.page_size.is_some() || params.before_seq.is_some() {
                state.store.event_page(
                    &params.session_id,
                    params.after_seq,
                    params.before_seq,
                    params.page_size.unwrap_or(400),
                ).await
            } else {
                state.store.list_events(&params.session_id, params.after_seq).await
            }.map_err(internal)?;
            to_value(SessionEventsResult { events, session })
        }
        "session.markRead" => {
            let params: SessionIdParams = parse(params)?;
            let mut session = state
                .store
                .get_session(&params.session_id)
                .await
                .map_err(internal)?
                .ok_or_else(|| not_found("会话不存在"))?;
            if session.unread {
                session.unread = false;
                state
                    .store
                    .save_session(&session)
                    .await
                    .map_err(internal)?;
                state.broadcast(ServerEvent::SessionUpserted { session });
            }
            Ok(json!({"ok": true}))
        }
        "session.attachment" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct AttachmentParams { session_id: String, seq: i64, index: usize }
            let params: AttachmentParams = parse(params)?;
            let event = state.store.get_session_event(&params.session_id, params.seq)
                .await.map_err(internal)?
                .ok_or_else(|| not_found("消息不存在"))?;
            let file = attachments::read_message_file(&state.home, &event, params.index).await.map_err(not_found)?;
            Ok(json!({ "name": file.name, "mimeType": file.mime_type, "dataBase64": file.data }))
        }
        "session.queueAttachment" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct QueueAttachmentParams { session_id: String, id: String, index: usize }
            let params: QueueAttachmentParams = parse(params)?;
            let file = conversation_queue::attachment(state, &params.session_id, &params.id, params.index).await?;
            Ok(json!({ "name": file.name, "mimeType": file.mime_type, "dataBase64": file.data }))
        }
        "todo.artifacts" => {
            to_value(crate::conversation_artifacts::list_todo(state, parse(params)?).await?)
        }
        "session.pinArtifact" => {
            crate::conversation_artifacts::pin(state, parse(params)?).await?;
            Ok(Value::Null)
        }
        "session.artifacts" => {
            to_value(crate::conversation_artifacts::list(state, parse(params)?).await?)
        }
        "session.resolveLink" => {
            to_value(crate::conversation_artifacts::resolve_link(state, parse(params)?).await?)
        }
        "session.resolveFile" => {
            to_value(crate::conversation_artifacts::resolve_file(state, parse(params)?).await?)
        }
        "session.artifactPreview" => {
            to_value(crate::conversation_artifacts::preview(state, parse(params)?).await?)
        }
        "session.artifactLocation" => {
            to_value(crate::conversation_artifacts::location(state, parse(params)?).await?)
        }
        "session.diff" => {
            let params: SessionIdParams = parse(params)?;
            let session = state
                .store
                .get_session(&params.session_id)
                .await
                .map_err(internal)?
                .ok_or_else(|| not_found("会话不存在"))?;
            let workspace = match session.workspace_id.as_deref() {
                Some(id) => state.store.get_workspace(id).await.map_err(internal)?,
                None => None,
            };
            let diff = state
                .worktrees
                .diff(&session, workspace.as_ref())
                .await
                .map_err(internal)?;
            to_value(diff)
        }
        "session.finish" => {
            let params: SessionFinishParams = parse(params)?;
            let session = state
                .store
                .get_session(&params.session_id)
                .await
                .map_err(internal)?
                .ok_or_else(|| not_found("会话不存在"))?;
            let workspace_id = session
                .workspace_id
                .as_deref()
                .ok_or_else(|| not_found("会话没有关联仓库"))?;
            let workspace = state
                .store
                .get_workspace(workspace_id)
                .await
                .map_err(internal)?
                .ok_or_else(|| not_found("工作区不存在"))?;
            let todo = match session.todo_id.as_deref() {
                Some(id) => state.store.get_todo(id).await.map_err(internal)?,
                None => None,
            };
            let result = state
                .worktrees
                .finish(&session, &workspace, todo.as_ref(), params.local_only.unwrap_or(false))
                .await
                .map_err(internal)?;
            if result.mode == "pr" {
                // The PR is how this Todo's work reaches review from now on;
                // remember it so CI and review changes can come back here.
                if let (Some(todo), Some(number)) = (todo.as_ref(), result.pr_number) {
                    let repo = result
                        .remote
                        .as_deref()
                        .and_then(agenta_source::github::repo_slug);
                    if let Some(repo) = repo {
                        let mut updated = todo.clone();
                        let link = agenta_protocol::PullRequestLink {
                            repo,
                            number,
                            url: result.pr_url.clone().unwrap_or_default(),
                            branch: result.branch.clone(),
                            state: agenta_protocol::PullRequestState::Open,
                            review: agenta_protocol::PullRequestReview::None,
                            failing_checks: Vec::new(),
                            updated_at: Utc::now(),
                        };
                        if let Err(error) = crate::pr_watch::link(state, &mut updated, link).await {
                            tracing::warn!(%error, "could not record pull request");
                        }
                    }
                }
            }
            if result.mode == "merge"
                && cleanup_session_worktree(state, &session)
                    .await
                    .unwrap_or(false)
            {
                let mut updated = session.clone();
                updated.worktree_path = None;
                updated.branch = None;
                updated.updated_at = Utc::now();
                state.store.save_session(&updated).await.map_err(internal)?;
                state.broadcast(ServerEvent::SessionUpserted { session: updated });
            }
            to_value(result)
        }
        "session.cleanup" => {
            let params: SessionIdParams = parse(params)?;
            let session = state
                .store
                .get_session(&params.session_id)
                .await
                .map_err(internal)?
                .ok_or_else(|| not_found("会话不存在"))?;
            if session_worktree_branch(&session).is_none() {
                return to_value(session);
            }
            if let Some(workspace_id) = session.workspace_id.as_deref() {
                if let Some(workspace) = state
                    .store
                    .get_workspace(workspace_id)
                    .await
                    .map_err(internal)?
                {
                    let diff = state
                        .worktrees
                        .diff(&session, Some(&workspace))
                        .await
                        .map_err(internal)?;
                    if diff.has_changes {
                        return Err(conflict("worktree 还有未提交或未合并的改动，先合并再清理"));
                    }
                }
            }
            if cleanup_session_worktree(state, &session).await? {
                let mut updated = session.clone();
                updated.worktree_path = None;
                updated.branch = None;
                updated.updated_at = Utc::now();
                state.store.save_session(&updated).await.map_err(internal)?;
                state.broadcast(ServerEvent::SessionUpserted {
                    session: updated.clone(),
                });
                to_value(updated)
            } else {
                to_value(session)
            }
        }
        "session.promote" => {
            let params: SessionIdParams = parse(params)?;
            let todo = service::promote_session(&state.store, &params.session_id)
                .await
                .map_err(internal)?;
            let session = state
                .store
                .get_session(&params.session_id)
                .await
                .map_err(internal)?
                .ok_or_else(|| not_found("会话不存在"))?;
            state.broadcast(ServerEvent::TodoUpserted { todo: todo.clone() });
            state.broadcast(ServerEvent::SessionUpserted { session });
            to_value(todo)
        }
        "session.promoteWorkspace" => {
            let params: PromoteSessionWorkspaceParams = parse(params)?;
            let name = params.name.trim();
            if name.is_empty() {
                return Err(invalid_params("工作区名称不能为空"));
            }
            let session = state
                .store
                .get_session(&params.session_id)
                .await
                .map_err(internal)?
                .ok_or_else(|| not_found("会话不存在"))?;
            if session.status == SessionStatus::Archived {
                return Err(conflict("会话已归档"));
            }
            let path = crate::standalone_session::managed_scratch_path(state, &session).await?;
            let candidate = service::workspace_for_scratch(path.clone(), name.to_string()).await;
            let _session_update = state.session_updates.lock().await;
            if crate::standalone_session::managed_scratch_path(state, &session).await? != path {
                return Err(conflict("临时工作目录已变更"));
            }
            let (workspace, session, todo) = state
                .store
                .attach_scratch_workspace(&session, &candidate)
                .await
                .map_err(internal)?;
            state.broadcast(ServerEvent::WorkspaceUpserted {
                workspace: workspace.clone(),
            });
            if let Some(todo) = todo {
                state.broadcast(ServerEvent::TodoUpserted { todo });
            }
            state.broadcast(ServerEvent::SessionUpserted { session });
            to_value(workspace)
        }
        "session.archive" => {
            let params: ArchiveSessionParams = parse(params)?;
            to_value(crate::standalone_session::archive(
                state,
                &params.session_id,
                params.stop_active,
            ).await?)
        }
        "session.updateSidebar" => {
            to_value(crate::standalone_session::update_sidebar(state, parse(params)?).await?)
        }
        "session.rename" => {
            to_value(crate::standalone_session::rename(state, parse(params)?).await?)
        }
        "session.copy" => {
            let params: SessionIdParams = parse(params)?;
            to_value(crate::standalone_session::copy(state, &params.session_id).await?)
        }
        "session.restore" => {
            let params: SessionIdParams = parse(params)?;
            to_value(crate::standalone_session::restore(state, &params.session_id).await?)
        }
        "session.delete" => {
            let params: SessionIdParams = parse(params)?;
            crate::standalone_session::delete(state, &params.session_id).await?;
            Ok(json!({"ok": true}))
        }
        "session.promoteProject" => {
            to_value(crate::standalone_session::promote_project(state, parse(params)?).await?)
        }
        "project.list" => to_value(state.store.list_projects().await.map_err(internal)?),
        "project.create" | "project.update" => {
            let project = if method == "project.create" {
                agenta_core::projects::create(&state.store, parse(params)?).await
            } else {
                agenta_core::projects::update(&state.store, parse(params)?).await
            }
            .map_err(invalid_params)?;
            state.broadcast(ServerEvent::Bootstrap {
                bootstrap: state.bootstrap().await.map_err(internal)?,
            });
            to_value(project)
        }
        "workspace.list" => {
            let workspaces = state.store.list_workspaces().await.map_err(internal)?;
            to_value(workspaces)
        }
        "workspace.branches" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct WorkspaceBranchesParams {
                workspace_id: Id,
            }
            let params: WorkspaceBranchesParams = parse(params)?;
            let workspace = state
                .store
                .get_workspace(&params.workspace_id)
                .await
                .map_err(internal)?
                .ok_or_else(|| not_found("工作区不存在"))?;
            let result = agenta_node::list_workspace_branches(&workspace)
                .await
                .map_err(internal)?;
            to_value(result)
        }
        "workspace.add" => {
            let params: AddWorkspaceParams = parse(params)?;
            let workspace = service::workspace_from_path(&params.path, &state.store)
                .await
                .map_err(internal)?;
            let workspace = state
                .store
                .register_workspace(&workspace)
                .await
                .map_err(internal)?;
            state.refresh_sources().await.map_err(internal)?;
            state.broadcast(ServerEvent::WorkspaceUpserted {
                workspace: workspace.clone(),
            });
            to_value(workspace)
        }
        "workspace.setDefaultGroup" => {
            let params: SetWorkspaceDefaultGroupParams = parse(params)?;
            state
                .store
                .get_workspace(&params.workspace_id)
                .await
                .map_err(internal)?
                .ok_or_else(|| not_found("仓库不存在"))?;
            if let Some(group_id) = params.group_id.as_deref() {
                let group = state
                    .store
                    .get_group(group_id)
                    .await
                    .map_err(internal)?
                    .ok_or_else(|| not_found("小组不存在"))?;
                if !group.allows_workspace(&params.workspace_id) {
                    return Err(invalid_params("小组无权访问此工作区"));
                }
            }
            let workspace = state
                .store
                .set_workspace_default_group(&params.workspace_id, params.group_id.as_deref())
                .await
                .map_err(internal)?
                .ok_or_else(|| not_found("工作区不存在"))?;
            state.broadcast(ServerEvent::WorkspaceUpserted {
                workspace: workspace.clone(),
            });
            to_value(workspace)
        }
        "workspace.remove" => {
            let id = params
                .as_ref()
                .and_then(|value| value.get("id"))
                .and_then(Value::as_str)
                .ok_or_else(|| invalid_params("缺少 workspace id"))?;
            let sessions: Vec<_> = state
                .store
                .list_sessions()
                .await
                .map_err(internal)?
                .into_iter()
                .filter(|session| session.workspace_id.as_deref() == Some(id))
                .collect();
            if sessions
                .iter()
                .any(|session| session.status != SessionStatus::Archived)
            {
                return Err(conflict("这个仓库还有未归档会话，先归档后再删除"));
            }
            for mut session in sessions {
                if cleanup_session_worktree(state, &session).await? {
                    session.worktree_path = None;
                    session.branch = None;
                }
                session.workspace_id = None;
                session.updated_at = Utc::now();
                state.store.save_session(&session).await.map_err(internal)?;
                state.broadcast(ServerEvent::SessionUpserted {
                    session: session.clone(),
                });
            }
            for mut todo in state.store.list_todos().await.map_err(internal)? {
                let before = todo.workspace_ids.len();
                todo.workspace_ids.retain(|workspace_id| workspace_id != id);
                if todo.workspace_ids.len() != before {
                    todo.updated_at = Utc::now();
                    state.store.save_todo(&todo).await.map_err(internal)?;
                    state.broadcast(ServerEvent::TodoUpserted { todo });
                }
            }
            for mut group in state.store.list_groups().await.map_err(internal)? {
                let before = group.allowed_workspace_ids.len();
                group
                    .allowed_workspace_ids
                    .retain(|workspace_id| workspace_id != id);
                if group.allowed_workspace_ids.len() != before {
                    // Fail closed: removing the last allowed workspace must not silently
                    // open this group up to every workspace.
                    group.restrict_workspaces = true;
                    group.updated_at = Utc::now();
                    state.store.save_group(&group).await.map_err(internal)?;
                }
            }
            let mut settings = state
                .store
                .settings(&state.home.to_string_lossy())
                .await
                .map_err(internal)?;
            if settings.default_workspace_id.as_deref() == Some(id) {
                settings.default_workspace_id = None;
                state
                    .store
                    .save_settings(&settings)
                    .await
                    .map_err(internal)?;
            }
            state.store.delete_workspace(id).await.map_err(internal)?;
            state.refresh_sources().await.map_err(internal)?;
            let bootstrap = state.bootstrap().await.map_err(internal)?;
            state.broadcast(ServerEvent::Bootstrap {
                bootstrap: bootstrap.clone(),
            });
            to_value(bootstrap)
        }
        "inbox.list" => {
            let inbox = state.store.list_inbox().await.map_err(internal)?;
            to_value(inbox)
        }
        "inbox.capture" => {
            let mut params: CaptureInboxParams = parse(params)?;
            let request = create_request(params.request_id.take(), &params)?;
            if let Some(request) = &request {
                if let Some(item) = replay_create::<InboxItem>(state, "inbox", request).await? {
                    return to_value(item);
                }
            }
            let text = params.text.trim();
            if text.is_empty() || !matches!(params.kind, SourceKind::Manual | SourceKind::Capture) {
                return Err(invalid_params("请填写要放入收件箱的内容"));
            }
            if let Some(id) = &params.workspace_id {
                if state
                    .store
                    .get_workspace(id)
                    .await
                    .map_err(internal)?
                    .is_none()
                {
                    return Err(not_found("工作区不存在"));
                }
            }
            let item = InboxItem {
                id: new_id(),
                source: SourceRef {
                    kind: params.kind,
                    label: params.kind.label().into(),
                    url: None,
                    external_id: None,
                    detail: None,
                },
                title: text
                    .lines()
                    .next()
                    .unwrap_or(text)
                    .chars()
                    .take(80)
                    .collect(),
                body: text.into(),
                sender: None,
                received_at: Utc::now(),
                status: InboxStatus::Unread,
                snooze_until: None,
                archived: false,
                suggestion: None,
                todo_id: None,
                workspace_id: params.workspace_id,
            };
            if let Some(request) = &request {
                if !state
                    .store
                    .save_created("inbox", request, &item.id, &item)
                    .await
                    .map_err(internal)?
                {
                    return to_value(created_object::<InboxItem>(state, "inbox", request).await?);
                }
            } else {
                state.store.save_inbox(&item).await.map_err(internal)?;
            }
            state.broadcast(ServerEvent::InboxUpserted { item: item.clone() });
            to_value(item)
        }
        "inbox.act" => {
            let params: InboxActionParams = parse(params)?;
            let _update = state.session_updates.lock().await;
            let convert = params.action == "todo";
            if params.action == "reply" {
                let item = state
                    .store
                    .get_inbox(&params.id)
                    .await
                    .map_err(internal)?
                    .ok_or_else(|| not_found("收件箱条目不存在"))?;
                if item.status == InboxStatus::Replied {
                    state.broadcast(ServerEvent::InboxUpserted { item: item.clone() });
                    return to_value(item);
                }
                let text = params
                    .reply
                    .as_deref()
                    .map(str::trim)
                    .filter(|text| !text.is_empty())
                    .ok_or_else(|| invalid_params("回复内容不能为空"))?;
                crate::sources::reply_to_inbox(&item, text)
                    .await
                    .map_err(internal)?;
            }
            let item = service::apply_inbox_action(&state.store, params)
                .await
                .map_err(internal)?;
            if let Some(todo_id) = item.todo_id.as_deref().filter(|_| convert) {
                if let Some(todo) = state.store.get_todo(todo_id).await.map_err(internal)? {
                    state.broadcast(ServerEvent::TodoUpserted { todo });
                }
            }
            state.broadcast(ServerEvent::InboxUpserted { item: item.clone() });
            to_value(item)
        }
        "router.saveRule" | "router.deleteRule" => {
            let mut role = match state.store.router().await.map_err(internal)? {
                Some(role) => role,
                None => {
                    // Installations predating stored rules can still have a configured router.
                    let settings = state
                        .store
                        .settings(&state.home.to_string_lossy())
                        .await
                        .map_err(internal)?;
                    let agent_id = settings
                        .router_agent_id
                        .or(settings.default_agent_id)
                        .ok_or_else(|| invalid_params("请先设置路由 Agent 或默认 Agent"))?;
                    RouterRole {
                        agent_id,
                        rules: Vec::new(),
                    }
                }
            };
            if method == "router.saveRule" {
                let mut rule: RouterRule = parse(params)?;
                let groups = state.store.list_groups().await.map_err(internal)?;
                let agents = state.store.list_agents().await.map_err(internal)?;
                let workspaces = state.store.list_workspaces().await.map_err(internal)?;
                agenta_orch::validate_rule(&mut rule, &groups, &agents, &workspaces)
                    .map_err(|error| invalid_params(format!("{error:#}")))?;
                if let Some(existing) = role
                    .rules
                    .iter_mut()
                    .find(|existing| existing.id == rule.id)
                {
                    *existing = rule;
                } else {
                    role.rules.push(rule);
                }
            } else {
                #[derive(Deserialize)]
                struct RuleId {
                    id: String,
                }
                let input: RuleId = parse(params)?;
                let id = input.id.trim();
                if id.is_empty() {
                    return Err(invalid_params("规则 ID 不能为空"));
                }
                role.rules.retain(|rule| rule.id != id);
            }
            state.store.save_router(&role).await.map_err(internal)?;
            let bootstrap = state.bootstrap().await.map_err(internal)?;
            state.broadcast(ServerEvent::Bootstrap { bootstrap });
            to_value(role)
        }
        "router.suggest" | "triage.suggest" => {
            let params: TriageParams = parse(params)?;
            let groups = state.store.list_groups().await.map_err(internal)?;
            let agents = state.store.list_agents().await.map_err(internal)?;
            let workspaces = state.store.list_workspaces().await.map_err(internal)?;
            let role = state.store.router().await.map_err(internal)?;
            let settings = state
                .store
                .settings(&state.home.to_string_lossy())
                .await
                .map_err(internal)?;
            let router = agenta_orch::Router::new(
                groups,
                &agents,
                &workspaces,
                params.workspace_id.as_deref(),
                role.as_ref(),
                settings.default_group_id.as_deref(),
            );
            to_value(router.suggest(&params.text, SourceKind::Capture))
        }
        "skills.list" => {
            let runtime = params
                .as_ref()
                .and_then(|params| params.get("runtime"))
                .filter(|value| !value.is_null())
                .cloned()
                .map(serde_json::from_value::<RuntimeKind>)
                .transpose()
                .map_err(|error| invalid_params(error.to_string()))?;
            let account_id = params
                .as_ref()
                .and_then(|v| v["codexAccountId"].as_str())
                .filter(|_| runtime.is_some_and(|kind| kind.capabilities().isolated_account()));
            let source = codex_accounts::source_home(state, account_id).await?;
            let environments = state.store.settings(&state.home.to_string_lossy()).await.map_err(internal)?.runtime_env;
            let skills = tokio::task::spawn_blocking(move || {
                agenta_runtime::skill_catalog::list(runtime, &source, &environments)
            })
            .await
            .map_err(internal)?
            .map_err(internal)?;
            to_value(skills)
        }
        "agent.create" => Box::pin(handle_agent_create(state, params)).await,
        "agent.update" => Box::pin(handle_agent_update(state, params)).await,
        "agent.delete" => Box::pin(handle_agent_delete(state, params)).await,
        "lark.listBots" => {
            let mut result = LarkProfiles {
                available: false,
                profiles: Vec::new(),
                error: None,
            };
            if let Some(cli) = crate::state::find_lark_cli() {
                result.available = true;
                match crate::feishu::profiles(&cli).await {
                    Ok(profiles) => {
                        let agents = state.store.list_agents().await.map_err(internal)?;
                        result.profiles = profiles
                            .iter()
                            .cloned()
                            .map(|mut profile| {
                                if let Some(agent) = crate::feishu::bound_agent(
                                    &profiles,
                                    &agents,
                                    &profile.name,
                                    "",
                                ) {
                                    profile.bound_agent_id = Some(agent.id.clone());
                                    profile.bound_agent_name = Some(agent.name.clone());
                                }
                                profile
                            })
                            .collect();
                    }
                    Err(error) => result.error = Some(error.to_string()),
                }
            }
            to_value(result)
        }
        "lark.startSetup" => {
            #[derive(serde::Deserialize)]
            struct SetupParams {
                profile: Option<String>,
            }
            let input: SetupParams = parse(params)?;
            let cli = crate::state::find_lark_cli()
                .ok_or_else(|| invalid_params("本机未找到飞书 CLI"))?;
            if let Some(profile) = &input.profile {
                let profiles = crate::feishu::profiles(&cli).await.map_err(internal)?;
                if !profiles.iter().any(|item| &item.name == profile) {
                    return Err(invalid_params("本机找不到这个飞书 Bot，请刷新列表"));
                }
            }
            let progress = state
                .lark_setup
                .start(cli, input.profile, state.broadcast_tx.clone())
                .await
                .map_err(internal)?;
            to_value(progress)
        }
        "lark.setupStatus" | "lark.cancelSetup" => {
            #[derive(serde::Deserialize)]
            struct SetupId {
                id: String,
            }
            let input: SetupId = parse(params)?;
            if method == "lark.cancelSetup" {
                state.lark_setup.cancel(&input.id).await;
                Ok(json!({"ok": true}))
            } else {
                let progress = state
                    .lark_setup
                    .status(&input.id)
                    .await
                    .ok_or_else(|| not_found("飞书授权流程已结束，请重新发起"))?;
                to_value(progress)
            }
        }
        "lark.projectOptions" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Options {
                agent_id: Id,
                route_to: BotRoute,
                group_id: Option<Id>,
            }
            let input: Options = parse(params)?;
            if state
                .store
                .get_agent(&input.agent_id)
                .await
                .map_err(internal)?
                .is_none()
            {
                return Err(not_found("Agent 不存在"));
            }
            to_value(
                agenta_core::source_projects::options(
                    &state.store,
                    &input.agent_id,
                    input.route_to,
                    input.group_id.as_deref(),
                )
                .await
                .map_err(internal)?,
            )
        }
        "agent.updateBot" => {
            let params: UpdateAgentBotParams = parse(params)?;
            let mut agent = state
                .store
                .get_agent(&params.agent_id)
                .await
                .map_err(internal)?
                .ok_or_else(|| not_found("Agent 不存在"))?;
            if let Some(mut bot) = params.bot {
                bot.lark_profile = bot.lark_profile.trim().to_string();
                if bot.lark_profile.is_empty() {
                    return Err(invalid_params("请选择飞书 Bot"));
                }
                if let Some(group) = &mut bot.group_trigger {
                    group.chat_id = group.chat_id.trim().to_string();
                    group.bot_open_id = group.bot_open_id.trim().to_string();
                    let valid_id = |id: &str, prefix: &str| {
                        id.strip_prefix(prefix).is_some_and(|suffix| {
                            !suffix.is_empty()
                                && suffix.bytes().all(|byte| byte.is_ascii_alphanumeric())
                        })
                    };
                    if !valid_id(&group.chat_id, "oc_") || !valid_id(&group.bot_open_id, "ou_") {
                        return Err(invalid_params("群触发需要有效的飞书群 ID 和 Bot Open ID"));
                    }
                    if let Some(project) = &mut group.project {
                        project.topic_id = project
                            .topic_id
                            .take()
                            .map(|id| id.trim().to_owned())
                            .filter(|id| !id.is_empty());
                        if project
                            .topic_id
                            .as_deref()
                            .is_some_and(|id| !valid_id(id, "omt_") && !valid_id(id, "om_"))
                        {
                            return Err(invalid_params("话题限定需要飞书话题 ID 或根消息 ID"));
                        }
                        let unchanged = agent.bot.as_ref().is_some_and(|previous| {
                            previous.route_to == bot.route_to
                                && previous.group_id == bot.group_id
                                && previous.lark_profile == bot.lark_profile
                                && previous.group_trigger.as_ref().is_some_and(|old| {
                                    old.chat_id == group.chat_id
                                        && old.bot_open_id == group.bot_open_id
                                        && old.project.as_ref() == Some(project)
                                })
                        });
                        if !unchanged {
                            let options = agenta_core::source_projects::options(
                                &state.store,
                                &agent.id,
                                bot.route_to,
                                bot.group_id.as_deref(),
                            )
                            .await
                            .map_err(internal)?;
                            let Some(option) = options.iter().find(|option| {
                                option.project_id == project.project_id
                                    && option.space_id == project.space_id
                            }) else {
                                return Err(invalid_params("飞书绑定的项目不可用"));
                            };
                            if project.agent_id.as_ref().is_some_and(|id| {
                                !option.agents.iter().any(|agent| &agent.id == id)
                            }) {
                                return Err(invalid_params("目标 Agent 当前不可用或缺少项目授权"));
                            }
                        }
                    }
                }
                if bot.disabled_command_ids.is_none() {
                    bot.disabled_command_ids = agent
                        .bot
                        .as_ref()
                        .filter(|previous| previous.lark_profile.trim() == bot.lark_profile)
                        .and_then(|previous| previous.disabled_command_ids.clone());
                }
                let cli = crate::state::find_lark_cli();
                if agent
                    .bot
                    .as_ref()
                    .is_none_or(|previous| previous.lark_profile.trim() != bot.lark_profile)
                {
                    let agents = state.store.list_agents().await.map_err(internal)?;
                    let profiles = match &cli {
                        Some(cli) => crate::feishu::profiles(cli).await.unwrap_or_default(),
                        None => Vec::new(),
                    };
                    if let Some(bound) =
                        crate::feishu::bound_agent(&profiles, &agents, &bot.lark_profile, &agent.id)
                    {
                        return Err(conflict(format!("这个飞书 Bot 已绑定到 {}", bound.name)));
                    }
                }
                if bot
                    .owner_open_id
                    .as_deref()
                    .is_none_or(|owner| owner.trim().is_empty())
                {
                    let owner = match &cli {
                        Some(cli) => {
                            agenta_source::lark::whoami_open_id(cli, &bot.lark_profile).await
                        }
                        None => None,
                    };
                    let Some(owner) = owner else {
                        return Err(invalid_params(
                            "找不到接收账号，请先完成飞书授权，或在高级配置中指定接收人。",
                        ));
                    };
                    bot.owner_open_id = Some(owner);
                }
                if bot.group_trigger.as_ref().is_some_and(|group| {
                    bot.owner_open_id.as_deref().map(str::trim) == Some(group.bot_open_id.as_str())
                }) {
                    return Err(invalid_params("Bot Open ID 必须与接收人 ID 不同"));
                }
                agent.bot = Some(bot);
            } else {
                agent.bot = None;
            }
            agent.updated_at = Utc::now();
            state.store.save_agent(&agent).await.map_err(internal)?;
            state.refresh_sources().await.map_err(internal)?;
            state.broadcast(ServerEvent::AgentUpserted {
                agent: agent.clone(),
            });
            to_value(agent)
        }
        "group.create" => Box::pin(handle_group_create(state, params)).await,
        "group.update" => Box::pin(handle_group_update(state, params)).await,
        "group.addMember" => {
            let params: AddGroupMemberParams = parse(params)?;
            state
                .store
                .get_group(&params.group_id)
                .await
                .map_err(internal)?
                .ok_or_else(|| not_found("小组不存在"))?;
            state
                .store
                .get_agent(&params.agent_id)
                .await
                .map_err(internal)?
                .ok_or_else(|| not_found(format!("成员 Agent 不存在：{}", params.agent_id)))?;

            let existing = state
                .store
                .list_memberships()
                .await
                .map_err(internal)?
                .into_iter()
                .find(|membership| {
                    membership.group_id == params.group_id && membership.agent_id == params.agent_id
                });
            let membership = if let Some(existing) = existing {
                existing
            } else {
                let membership = default_group_member(params.agent_id, &params.group_id);
                state
                    .store
                    .save_membership(&membership)
                    .await
                    .map_err(internal)?;
                membership
            };
            let bootstrap = state.bootstrap().await.map_err(internal)?;
            state.broadcast(ServerEvent::Bootstrap { bootstrap });
            to_value(membership)
        }
        "membership.update" => Box::pin(handle_membership_update(state, params)).await,
        "group.delete" => Box::pin(handle_group_delete(state, params)).await,
        "settings.update" => {
            // Preserve absent fields for clients patching just one setting. Explicit null clears it.
            let fields = params.as_ref().and_then(|p| p.get("runtimeConfig")).cloned().unwrap_or_default();
            let params: UpdateSettingsParams = parse(params)?;
            let mut settings = state
                .store
                .settings(&state.home.to_string_lossy())
                .await
                .map_err(internal)?;
            if let Some(value) = params.default_agent_id {
                settings.default_agent_id = Some(value);
            }
            if let Some(value) = params.default_group_id {
                settings.default_group_id = Some(value);
            }
            if let Some(value) = params.router_agent_id {
                settings.router_agent_id = Some(value);
            }
            if params.clear_default_workspace == Some(true) {
                settings.default_workspace_id = None;
            } else if let Some(value) = params.default_workspace_id {
                settings.default_workspace_id = Some(value);
            }
            if let Some(value) = params.default_todo_checkout_mode {
                settings.default_todo_checkout_mode = Some(value);
            }
            if let Some(value) = params.theme {
                settings.theme = value;
            }
            if let Some(value) = params.capture_shortcut {
                settings.capture_shortcut = value;
            }
            if let Some(mut commands) = params.input_commands {
                input_commands::normalize(&mut commands).map_err(invalid_params)?;
                settings.input_commands = commands;
            }
            if params.clear_quiet_hours == Some(true) {
                settings.quiet_hours = None;
            } else if let Some(window) = params.quiet_hours {
                agenta_core::outbox::validate_quiet_hours(&window).map_err(invalid_params)?;
                settings.quiet_hours = Some(window);
            }
            if let Some(value) = params.weekly_review {
                settings.weekly_review = value;
            }
            if let Some(value) = params.chief_review {
                settings.chief_review = value;
            }
            if let Some(patch) = params.runtime_config {
                let normalized = agenta_runtime::runtime_env::normalize_runtime_config_patch(patch)
                    .map_err(invalid_params)?;
                for (kind, cfg) in normalized {
                    // Changing a binary must never change credential selection.
                    let keys = &fields[&kind];
                    let saved = settings.runtime_config.entry(kind).or_default();
                    if keys.get("binaryPath").is_some() { saved.binary_path = cfg.binary_path; }
                    if keys.get("enabled").is_some() { saved.enabled = cfg.enabled; }
                    if keys.get("customModels").is_some() { saved.custom_models = cfg.custom_models; }
                    if keys.get("sensitiveEnvKeys").is_some() { saved.sensitive_env_keys = cfg.sensitive_env_keys; }
                    if saved.auth_method.as_deref() == Some("api-key")
                        && ((keys.get("anthropicBaseUrl").is_some() && saved.anthropic_base_url != cfg.anthropic_base_url)
                        || (keys.get("configDir").is_some() && saved.config_dir != cfg.config_dir)) {
                        return Err(invalid_params("请重新输入密钥并验证新网关"));
                    }
                    if keys.get("anthropicBaseUrl").is_some() { saved.anthropic_base_url = cfg.anthropic_base_url; }
                    if keys.get("configDir").is_some() { saved.config_dir = cfg.config_dir; }
                }
            }
            if let Some(patch) = params.runtime_env {
                let normalized = agenta_runtime::runtime_env::normalize_runtime_env_patch(patch)
                    .map_err(invalid_params)?;
                for (runtime, vars) in normalized {
                    if vars.is_empty() {
                        settings.runtime_env.remove(&runtime);
                    } else {
                        settings.runtime_env.insert(runtime, vars);
                    }
                }
            }
            if let Some(limits) = params.background_limits.filter(|limits| settings.background_limits.as_ref() != Some(limits)) {
                agenta_core::automation::validate_background_limits(&limits).map_err(invalid_params)?;
                settings.background_limits = Some(limits);
                state.store.save_settings_with_limit_change(&settings).await.map_err(internal)?;
            } else {
                state.store.save_settings(&settings).await.map_err(internal)?;
            }
            state.broadcast(ServerEvent::SettingsUpdated {
                settings: settings.clone(),
            });
            to_value(settings)
        }
        "runtime.subscriptionQuotas" => {
            let params: RuntimeSubscriptionQuotasParams = parse_or_default(params)?;
            to_value(state.subscription_quotas(params.runtime).await.map_err(internal)?)
        }
        "runtime.models" => {
            let params: RuntimeModelsParams = parse(params)?;
            let runtimes = state.runtimes.read().await;
            let runtime = runtimes
                .iter()
                .find(|runtime| runtime.kind == params.runtime)
                .ok_or_else(|| not_found("运行时不存在"))?;
            to_value(runtime.models.clone())
        }
        "runtime.codexCommands" => to_value(agenta_runtime::codex::composer_commands(true)),
        "runtime.codexPermissionPresets" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct PermissionScope {
                session_id: Option<Id>,
                agent_id: Option<Id>,
                group_id: Option<Id>,
                workspace_id: Option<Id>,
                temporary_workspace: Option<bool>,
            }
            let params: PermissionScope = parse(params)?;
            let session = match params.session_id.as_deref() {
                Some(id) => Some(state.store.get_session(id).await.map_err(internal)?
                    .ok_or_else(|| not_found("会话不存在"))?),
                None => None,
            };
            to_value(crate::conversation_provider::codex_permission_presets(
                state, session.as_ref(), crate::conversation_provider::SessionScopeParams {
                    agent_id: params.agent_id.as_deref(),
                    group_id: params.group_id.as_deref(),
                    workspace_id: params.workspace_id.as_deref(),
                    temporary_workspace: Some(params.temporary_workspace.unwrap_or(params.workspace_id.is_none())),
                    ..Default::default()
                },
            ).await?)
        }
        "runtime.codexReviewBranches" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct ReviewScope {
                session_id: Option<String>,
                workspace_id: Option<String>,
            }
            let scope: ReviewScope = parse(params)?;
            let cwd = match (scope.session_id.as_deref(), scope.workspace_id.as_deref()) {
                (Some(id), None) => {
                    let session = state
                        .store
                        .get_session(id)
                        .await
                        .map_err(internal)?
                        .filter(|session| session.runtime.capabilities().native_turn_options())
                        .ok_or_else(|| not_found("Codex 会话不存在"))?;
                    session
                        .worktree_path
                        .ok_or_else(|| invalid_params("会话没有工作目录"))?
                }
                (None, Some(id)) => {
                    state
                        .store
                        .get_workspace(id)
                        .await
                        .map_err(internal)?
                        .filter(|workspace| workspace.kind == WorkspaceKind::Repo)
                        .ok_or_else(|| not_found("Git 工作区不存在"))?
                        .path
                }
                _ => return Err(invalid_params("请选择一个 Git 工作区")),
            };
            to_value(
                agenta_runtime::codex::review_branches(&cwd)
                    .await
                    .map_err(invalid_params)?,
            )
        }
        other => Err(RpcError {
            code: -32601,
            message: format!("未知方法：{other}"),
            data: None,
        }),
    }
}

pub(crate) async fn interrupt_session_locked(
    state: &AppState,
    session_id: &str,
    expected_anchor: Option<String>,
) -> Result<(), RpcError> {
    let anchor = state.runtime_manager.interruptible_turn(session_id).await;
    // An expired request must not pause the next turn's queue or cancel its retry.
    if expected_anchor.is_some() && expected_anchor != anchor {
        return Ok(());
    }
    if let Some(mut session) = state.store.get_session(session_id).await.map_err(internal)? {
        let turn_id = match (session.status, session.runtime.capabilities().mid_turn_steer, anchor.as_deref()) {
            // Codex anchors the turn at TurnStarted, before Running saves its native ID.
            (SessionStatus::Starting, true, Some(id)) => {
                sqlx::query_scalar::<_, String>(
                    "SELECT json_extract(data, '$.data.turn.id') FROM session_events
                     WHERE session_id = ? AND id = ? AND json_extract(data, '$.kind') = 'turn_started'
                       AND json_type(data, '$.data.turn.id') = 'text'",
                )
                .bind(session_id)
                .bind(id)
                .fetch_optional(state.store.pool())
                .await
                .map_err(internal)?
            }
            (SessionStatus::Running | SessionStatus::WaitingApproval, ..) => session.turn_id.clone(),
            _ => None,
        };
        if session.status == SessionStatus::Starting
            && (anchor.is_none()
                || (session.runtime.capabilities().mid_turn_steer && turn_id.is_none()))
        {
            // An unpersisted start has no safe turn ID. Retire it so queued events
            // cannot revive it after the cancellation has committed.
            let mut event = SessionEvent::new(session_id, 0, SessionEventKind::Notice)
                .text("已取消启动当前回合。")
                .data(json!({ "stopRequested": true }));
            SessionDecider::apply(&mut session, SessionCommand::InterruptTurn).map_err(internal)?;
            state.store.save_session_with_event(&mut session, &mut event)
                .await.map_err(internal)?;
            state.runtime_manager.stop_for_history(session_id).await.map_err(internal)?;
            crate::conversation_checkpoints::discard(session_id);
            state.broadcast(ServerEvent::SessionUpserted { session });
            state.broadcast(ServerEvent::SessionEvent { event });
            return conversation_queue::pause_stopped(state, session_id).await.map_err(internal);
        }
        conversation_queue::pause(state, session_id).await?;
        if expected_anchor.is_none()
            && network_recovery::cancel_pending(state, &mut session, None, "user").await?
        {
            return Ok(());
        }
        if let Some(turn_id) = turn_id {
            let mut event = SessionEvent::new(session_id, 0, SessionEventKind::Notice)
                .text("已提交停止请求。")
                .data(json!({ "turnId": turn_id, "stopRequested": true }));
            state.store.save_session_with_event(&mut session, &mut event)
                .await.map_err(internal)?;
            state.broadcast(ServerEvent::SessionEvent { event });
            state.broadcast(ServerEvent::SessionUpserted { session });
        }
    }
    state
        .runtime_manager
        .interrupt(session_id, anchor)
        .await
        .map_err(internal)
}

// Leave time for the continuation admission and provider acknowledgement
// inside the client's 60s deadline.
const RESTART_INTERRUPT_BUDGET: std::time::Duration = std::time::Duration::from_secs(15);

fn restart_deadline_error() -> RpcError {
    conflict("停止当前回合并以新权限继续超时，请检查原会话后重试")
}

enum RestartTarget {
    AlreadyActive,
    Interrupt(String),
}

async fn validate_restart_common(
    state: &AppState,
    session: &Session,
    preset: CodexPermissionPreset,
) -> Result<(), RpcError> {
    if session.status == SessionStatus::Archived {
        return Err(conflict("会话已归档"));
    }
    if !session.runtime.capabilities().native_turn_options() {
        return Err(conflict("只有 Codex 会话支持停止当前回合并以新权限继续"));
    }
    if crate::space_worker::is_shared_session(&session.id) {
        return Err(conflict("共享 Codex 会话不支持切换权限"));
    }
    let options = session
        .codex_options
        .as_ref()
        .ok_or_else(|| conflict("尚未保存新的权限配置"))?;
    if options.permission_preset != Some(preset) {
        return Err(conflict("已保存的权限配置与请求不一致，请先重新选择权限"));
    }
    if options
        .permission_mode
        .as_deref()
        .is_some_and(|saved| saved != preset.approval_policy())
    {
        return Err(conflict("已保存的权限策略与请求不一致，请先重新选择权限"));
    }
    crate::conversation_interaction::validate_permission_scope(state, session, Some(preset))
        .await?;
    Ok(())
}

async fn active_turn_permission_preset(
    state: &AppState,
    session_id: &str,
    turn_id: &str,
) -> Result<Option<CodexPermissionPreset>, RpcError> {
    let mode: Option<String> = sqlx::query_scalar(
        "SELECT json_extract(data, '$.data.activePermissionPreset')
         FROM session_events
         WHERE session_id = ? AND json_extract(data, '$.kind') = 'turn_started'
           AND json_extract(data, '$.data.turn.id') = ?
         ORDER BY seq DESC LIMIT 1",
    )
    .bind(session_id)
    .bind(turn_id)
    .fetch_optional(state.store.pool())
    .await
    .map_err(internal)?;
    Ok(mode.and_then(|mode| codex::parse_permission_preset(&mode)))
}

async fn validate_restart_target(
    state: &AppState,
    session: &Session,
    expected_turn_id: &str,
    preset: CodexPermissionPreset,
) -> Result<RestartTarget, RpcError> {
    validate_restart_common(state, session, preset).await?;
    if !matches!(
        session.status,
        SessionStatus::Running | SessionStatus::WaitingApproval
    ) {
        return Err(conflict("当前会话没有可重启的活跃回合"));
    }
    if session.turn_id.as_deref() != Some(expected_turn_id) {
        return Err(conflict("目标回合已结束或已切换"));
    }
    let native_session_id = session
        .native_session_id
        .as_deref()
        .filter(|id| !id.trim().is_empty())
        .ok_or_else(|| conflict("没有可恢复的原生会话，请在 Agenta 检查原会话"))?;
    // The saved preset may already be what this turn submitted. In that case
    // the UI only needs to clear its pending state, not restart the turn.
    if active_turn_permission_preset(state, &session.id, expected_turn_id).await? == Some(preset) {
        return Ok(RestartTarget::AlreadyActive);
    }
    Ok(RestartTarget::Interrupt(native_session_id.to_owned()))
}

async fn ensure_restart_turn_interrupted(
    state: &AppState,
    session_id: &str,
    expected_turn_id: &str,
) -> Result<(), RpcError> {
    let row: Option<(Option<String>, Option<String>)> = sqlx::query_as(
        "SELECT json_extract(data, '$.data.turn.id'), json_extract(data, '$.status')
         FROM session_events
         WHERE session_id = ? AND json_extract(data, '$.kind') = 'turn_completed'
         ORDER BY seq DESC LIMIT 1",
    )
    .bind(session_id)
    .fetch_optional(state.store.pool())
    .await
    .map_err(internal)?;
    match row {
        Some((Some(turn), Some(status)))
            if turn == expected_turn_id
                && matches!(status.as_str(), "interrupted" | "cancelled") =>
        {
            Ok(())
        }
        Some((Some(_), Some(_))) => Err(conflict("原回合没有以中断结束，未继续运行")),
        _ => Err(conflict("未找到原回合的中断记录，未继续运行")),
    }
}

async fn validate_restart_stopped(
    state: &AppState,
    session: &Session,
    expected_turn_id: &str,
    preset: CodexPermissionPreset,
    native_session_id: &str,
) -> Result<(), RpcError> {
    if session.status != SessionStatus::Interrupted {
        return Err(conflict(match session.status {
            SessionStatus::WaitingInput | SessionStatus::Completed => {
                "当前回合已结束，未执行重启"
            }
            SessionStatus::Failed => "当前回合已失败，未执行重启",
            SessionStatus::Starting
            | SessionStatus::Running
            | SessionStatus::WaitingApproval => "停止当前回合超时，未继续运行",
            SessionStatus::Archived => "会话已归档",
            SessionStatus::Interrupted => unreachable!(),
        }));
    }
    if session.turn_id.is_some() || session.pending_approval.is_some() {
        return Err(conflict("当前回合尚未完全停止，未继续运行"));
    }
    validate_restart_common(state, session, preset).await?;
    if session.native_session_id.as_deref() != Some(native_session_id) {
        return Err(conflict("原生会话已切换，未继续运行"));
    }
    ensure_restart_turn_interrupted(state, &session.id, expected_turn_id).await
}

fn restart_wait_verdict(
    session: &Session,
    expected_turn_id: &str,
    native_session_id: &str,
) -> Result<bool, RpcError> {
    match session.status {
        SessionStatus::Interrupted => return Ok(true),
        SessionStatus::WaitingInput | SessionStatus::Completed => {
            return Err(conflict("当前回合已结束，未执行重启"));
        }
        SessionStatus::Failed => return Err(conflict("当前回合已失败，未执行重启")),
        SessionStatus::Archived => return Err(conflict("会话已归档")),
        SessionStatus::Starting | SessionStatus::Running | SessionStatus::WaitingApproval => {}
    }
    if session
        .turn_id
        .as_deref()
        .is_some_and(|turn| turn != expected_turn_id)
    {
        return Err(conflict("目标回合已切换，未执行重启"));
    }
    if session.native_session_id.as_deref() != Some(native_session_id) {
        return Err(conflict("原生会话已切换，未执行重启"));
    }
    Ok(false)
}

async fn wait_for_restart_interrupt(
    state: &AppState,
    updates: &mut tokio::sync::broadcast::Receiver<ServerEvent>,
    session_id: &str,
    expected_turn_id: &str,
    native_session_id: &str,
    deadline: tokio::time::Instant,
) -> Result<(), RpcError> {
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return Err(conflict("停止当前回合超时，未继续运行"));
        }
        match tokio::time::timeout(remaining, updates.recv()).await {
            Err(_) => return Err(conflict("停止当前回合超时，未继续运行")),
            Ok(Err(tokio::sync::broadcast::error::RecvError::Lagged(_))) => {
                // A dropped event may be the interruption, so re-sync once.
                let session = state
                    .store
                    .get_session(session_id)
                    .await
                    .map_err(internal)?
                    .ok_or_else(|| not_found("会话不存在"))?;
                if restart_wait_verdict(&session, expected_turn_id, native_session_id)? {
                    return Ok(());
                }
            }
            Ok(Err(tokio::sync::broadcast::error::RecvError::Closed)) => {
                return Err(internal("会话事件流已关闭"))
            }
            Ok(Ok(ServerEvent::SessionUpserted { session })) if session.id == session_id => {
                if restart_wait_verdict(&session, expected_turn_id, native_session_id)? {
                    return Ok(());
                }
            }
            Ok(Ok(_)) => {}
        }
    }
}

async fn restart_with_permissions(
    state: &AppState,
    params: RestartWithPermissionsParams,
) -> Result<(), RpcError> {
    let session_id = params.session.session_id;
    let expected_turn_id = params.expected_turn_id.trim().to_owned();
    let mode = params.mode.trim().to_owned();
    if expected_turn_id.is_empty() {
        return Err(invalid_params("缺少要停止的回合"));
    }
    let preset = codex::parse_permission_preset(&mode)
        .ok_or_else(|| invalid_params("只能使用已保存的 Codex 权限预设重启当前回合"))?;

    // Subscribe before interrupting so a fast terminal event is not lost.
    let mut updates = state.broadcast_tx.subscribe();
    let deadline = tokio::time::Instant::now() + SEND_DELIVERY_BUDGET;

    let native_session_id = {
        let _update = tokio::time::timeout_at(deadline, state.session_updates.for_session(&session_id))
            .await
            .map_err(|_| restart_deadline_error())?;
        let session = state
            .store
            .get_session(&session_id)
            .await
            .map_err(internal)?
            .ok_or_else(|| not_found("会话不存在"))?;
        match validate_restart_target(state, &session, &expected_turn_id, preset).await? {
            RestartTarget::AlreadyActive => return Ok(()),
            RestartTarget::Interrupt(native_session_id) => {
                // Fail before stopping a healthy turn when the continuation could
                // not be admitted, so a queue handoff or dependency cannot strand it.
                conversation_queue::ensure_no_delivery(state, &session_id).await?;
                if let Some(reason) = session_dependency_block(state, &session).await? {
                    return Err(conflict(reason));
                }
                let anchor = state
                    .runtime_manager
                    .interruptible_turn(&session_id)
                    .await
                    .ok_or_else(|| conflict("当前回合已结束或已切换，未执行重启"))?;
                interrupt_session_locked(state, &session_id, Some(anchor)).await?;
                native_session_id
            }
        }
    };

    // Waiting for turn/completed must not hold session_updates: the event pump
    // needs the same lock to persist the interruption.
    let interrupt_deadline =
        (tokio::time::Instant::now() + RESTART_INTERRUPT_BUDGET).min(deadline);
    wait_for_restart_interrupt(
        state,
        &mut updates,
        &session_id,
        &expected_turn_id,
        &native_session_id,
        interrupt_deadline,
    )
    .await?;

    let admitted = {
        let _update = tokio::time::timeout_at(deadline, state.session_updates.for_session(&session_id))
            .await
            .map_err(|_| restart_deadline_error())?;
        let session = state
            .store
            .get_session(&session_id)
            .await
            .map_err(internal)?
            .ok_or_else(|| not_found("会话不存在"))?;
        validate_restart_stopped(
            state,
            &session,
            &expected_turn_id,
            preset,
            &native_session_id,
        )
        .await?;
        Box::pin(admit_resume_locked(state, session, None)).await?
    };
    Box::pin(deliver_admitted_send_unlocked(state, admitted, deadline)).await
}

pub(crate) async fn session_dependency_block(
    state: &AppState,
    session: &Session,
) -> Result<Option<String>, RpcError> {
    if session.assignment.is_some() {
        if let Err(error) = crate::agent_tools::validate_member_session(state, session).await {
            return Ok(Some(error.message));
        }
    }
    if let Some(id) = &session.todo_id {
        if let Some(todo) = state.store.get_todo(id).await.map_err(internal)? {
            return service::todo_dependency_block(&state.store, &todo)
                .await
                .map_err(internal);
        }
    }
    Ok(None)
}

struct AdmittedSend {
    session: Session,
    starting_updated_at: chrono::DateTime<Utc>,
    reservation: agenta_runtime::manager::SendReservation,
    input: TurnInput,
    staged: Vec<agenta_runtime::manager::RuntimeAttachment>,
    reviewer: ApprovalReviewer,
}

pub(crate) enum TurnInput {
    Message {
        text: String,
        context_notes: Option<ContextNotes>,
        event_data: Option<Value>,
    },
    Resume {
        native_session_id: String,
        restart_seq: Option<i64>,
    },
}

impl TurnInput {
    fn restart_seq(&self) -> Option<i64> {
        match self {
            Self::Resume { restart_seq, .. } => *restart_seq,
            Self::Message { .. } => None,
        }
    }
}

async fn restore_admitted_session_locked(
    state: &AppState,
    admitted_session: &Session,
    starting_updated_at: chrono::DateTime<Utc>,
    continuation_failure: Option<(i64, &str)>,
) -> Result<(), RpcError> {
    let latest = state
        .store
        .get_session(&admitted_session.id)
        .await
        .map_err(internal)?;
    if let Some(latest) = latest {
        let rollback_pending = latest.status == SessionStatus::Starting
            || (latest.status == SessionStatus::WaitingInput
                && admitted_session.status != SessionStatus::WaitingInput
                && latest.turn_id.is_none()
                && latest.pending_approval.is_none());
        if !rollback_pending || latest.pending_approval.is_some() {
            return Ok(());
        }
        let mut restored = admitted_session.clone();
        restored.codex_options = latest.codex_options;
        restored.event_count = latest.event_count;
        restored.last_event_at = latest.last_event_at.or(restored.last_event_at);
        if restored.native_session_id.is_none() {
            restored.native_session_id = latest.native_session_id;
        }
        restored.updated_at = Utc::now().max(starting_updated_at).max(latest.updated_at);
        if let Some((restart_seq, message)) = continuation_failure {
            record_restart_phase_locked(
                state,
                &mut restored,
                restart_seq,
                "continuationFailed",
                Some(message),
            )
            .await?;
            return network_recovery::after_refusal(state, &mut restored, restart_seq, message).await;
        }
        state
            .store
            .save_session(&restored)
            .await
            .map_err(internal)?;
        state.broadcast(ServerEvent::SessionUpserted { session: restored });
    }
    Ok(())
}

/// Caller must hold `state.session_updates`.
async fn pending_answer_replay(state:&AppState,session:&Session) -> Result<Vec<AnsweredQuestionSummary>,RpcError> {
    let Some(id) = session.todo_id.as_deref() else { return Ok(Vec::new()) };
    agenta_core::answers::recent(&state.store, id, Some(&session.id), true).await.map_err(internal)
}

async fn attach_failed_answers(
    state:&AppState, session:&Session, params:&mut SendMessageParams, metadata:&mut Option<Value>,
) -> Result<(),RpcError> {
    if !matches!(params.text.trim(), "Continue from where you paused." | agenta_runtime::manager::CONTINUE_IN_CONTEXT_PROMPT)
        || metadata.as_ref().is_some_and(|d| d["reason"] != "manualResume") {return Ok(())}
    let answers = pending_answer_replay(state,session).await?;
    if answers.is_empty(){return Ok(())}
    let todo = state.store.get_todo(session.todo_id.as_deref().unwrap_or_default()).await.map_err(internal)?
        .ok_or_else(|| conflict("原 Todo 已不可用"))?;
    if let Some(reason) = service::session_scope_block(&state.store, session, &todo)
        .await
        .map_err(internal)?
    {
        return Err(conflict(reason));
    }
    let mut items = Vec::new();
    for qa in answers.into_iter().rev() {
        params.text.push_str("\n\n");
        params
            .text
            .push_str(&agenta_core::session_decider::answer_prompt(
                &qa.action_id,
                &qa.question,
                &qa.answer,
            ));
        items.push(json!({"actionId":qa.action_id,"question":qa.question,"answer":qa.answer}));
    }
    metadata.get_or_insert_with(|| json!({}))["questionAnswers"] = Value::Array(items);
    Ok(())
}

async fn admit_send_locked(
    state: &AppState,
    mut params: SendMessageParams,
    mut event_data: Option<serde_json::Value>,
) -> Result<AdmittedSend, RpcError> {
    let session = state
        .store
        .get_session(&params.session_id)
        .await
        .map_err(internal)?
        .ok_or_else(|| not_found("会话不存在"))?;
    if session.status == SessionStatus::Archived {
        return Err(conflict("会话已归档"));
    }
    if matches!(
        session.status,
        SessionStatus::Starting | SessionStatus::Running | SessionStatus::WaitingApproval
    ) || session.pending_approval.is_some()
    {
        return Err(conflict("当前回合还未结束，可以将消息加入队列"));
    }
    if let Some(reason) = session_dependency_block(state, &session).await? {
        return Err(conflict(reason));
    }
    conversation_queue::ensure_no_delivery(state, &session.id).await?;
    attach_failed_answers(state, &session, &mut params, &mut event_data).await?;
    let uploads = message_uploads(&params.text, params.attachments)?;
    if session.runtime.capabilities().question_protocol == QuestionProtocol::ToolCallIntercept
        && !uploads.is_empty()
        && crate::conversation_interaction::find_unresolved_prompt_question(&state.store, &session.id)
            .await
            .map_err(internal)?
            .is_some()
    {
        return Err(RpcError {
            code: -32009,
            message: "当前 Agent 正在等待你回答提问，不支持附带图片或文件；请先用纯文字回复（或点击上方选项提交），再发送图片。".to_owned(),
            data: None,
        });
    }
    let staged = attachments::stage(&state.home, &session.id, uploads)
        .await
        .map_err(internal)?;
    let context_notes = match Box::pin(pending_group_context_notes(state, &session)).await {
        Ok(notes) => notes,
        Err(error) => {
            attachments::remove_turn(&staged).await;
            return Err(error);
        }
    };
    Box::pin(admit_turn_locked(
        state,
        session,
        TurnInput::Message {
            text: params.text,
            context_notes,
            event_data,
        },
        staged,
    ))
    .await
}

async fn admit_turn_locked(
    state: &AppState,
    session: Session,
    input: TurnInput,
    staged: Vec<agenta_runtime::manager::RuntimeAttachment>,
) -> Result<AdmittedSend, RpcError> {
    let resuming = matches!(input, TurnInput::Resume { .. });
    let restart_seq = input.restart_seq();
    let automatic_resume = match &input {
        TurnInput::Resume { restart_seq, .. } => restart_seq.is_some(),
        TurnInput::Message { event_data, .. } => event_data
            .as_ref()
            .is_some_and(|data| data["autoResume"] == true && data["reason"] != "manualResume"),
    };
    let mut starting = session.clone();
    let at = Utc::now();
    let command = if resuming {
        SessionCommand::ResumeTurn {
            at,
            automatic: automatic_resume,
            live: state.runtime_manager.is_running(&session.id).await,
        }
    } else {
        SessionCommand::StartOrSendTurn {
            at,
            automatic: automatic_resume,
        }
    };
    let effect = SessionDecider::admit(&mut starting, command).map_err(|e| conflict(e.0))?;
    let save = if let Some(restart_seq) = restart_seq {
        // Persist admission and the attempt together, before contacting the runtime.
        record_restart_with_effect(
            state,
            &mut starting,
            restart_seq,
            "continuing",
            None,
            Some(&effect),
        )
        .await
    } else {
        SessionEffectWorker::admit(state, &mut starting, &effect, None)
            .await
            .map(|()| {
                state.broadcast(ServerEvent::SessionUpserted {
                    session: starting.clone(),
                });
            })
            .map_err(internal)
    };
    if let Err(error) = save {
        attachments::remove_turn(&staged).await;
        return Err(error);
    }
    let setup = async {
        if resuming {
            if !reusable_runtime(state, &session).await? {
                // Use the strict attach path. Its idle setup status must not
                // reopen the composer or drain the queue before continuation.
                let ctx = Box::pin(runtime_recovery_context(state, &session)).await?;
                state
                    .runtime_manager
                    .start_for_restart(ctx)
                    .await
                    .map_err(internal)?;
            }
        } else {
            Box::pin(ensure_runtime_started(state, &session)).await?;
        }
        let reservation = state
            .runtime_manager
            .reserve_send(&session.id)
            .await
            .map_err(internal)?;
        match state.store.session_approval_reviewer(&session).await {
            Ok(reviewer) => Ok((reviewer, reservation)),
            Err(error) => {
                reservation.reject();
                Err(internal(error))
            }
        }
    }
    .await;
    match setup {
        Ok((reviewer, reservation)) => Ok(AdmittedSend {
            session,
            starting_updated_at: starting.updated_at,
            reservation,
            input,
            staged,
            reviewer,
        }),
        Err(error) => {
            restore_admitted_session_locked(
                state,
                &session,
                starting.updated_at,
                restart_seq.map(|seq| (seq, error.message.as_str())),
            )
            .await?;
            attachments::remove_turn(&staged).await;
            Err(error)
        }
    }
}

async fn deliver_admitted_send_unlocked(
    state: &AppState,
    admitted: AdmittedSend,
    deadline: tokio::time::Instant,
) -> Result<(), RpcError> {
    let resuming = matches!(admitted.input, TurnInput::Resume { .. });
    let restart_seq = admitted.input.restart_seq();
    let deadline_error = if resuming { resume_deadline_error } else { send_deadline_error };
    let deliver = async {
        if tokio::time::Instant::now() >= deadline {
            return Err(deadline_error());
        }
        tokio::try_join!(
            async { admitted.reservation.wait_ready().await.map_err(internal) },
            async {
                Box::pin(crate::conversation_checkpoints::begin(
                    state,
                    &admitted.session,
                ))
                .await;
                Ok(())
            },
        )?;
        if tokio::time::Instant::now() >= deadline {
            return Err(deadline_error());
        }
        if let Some(seq) = restart_seq {
            network_recovery::before_send(state, &admitted.session.id, seq).await?;
        }
        SessionEffectWorker::send_admitted_turn(
            state,
            &admitted.session,
            &admitted.reservation,
            admitted.input,
            admitted.staged.clone(),
            admitted.reviewer,
        )
        .await
    };
    let delivery = tokio::time::timeout_at(deadline, deliver).await;
    let resume_timed_out = resuming && delivery.is_err();
    let result = delivery.unwrap_or_else(|_| Err(deadline_error()));
    if let Err(error) = &result {
        {
            let _update = state.session_updates.for_session(&admitted.session.id).await;
            admitted.reservation.reject();
            if !admitted.reservation.was_cancelled() {
                let id = &admitted.session.id;
                if resume_timed_out
                    && state.store.get_session(id).await.map_err(internal)?
                        .is_some_and(|session| {
                            session.status == SessionStatus::Starting && session.pending_approval.is_none()
                        })
                    && state.runtime_manager.interruptible_turn(id).await.is_none()
                    && !state.runtime_manager.awaits_user_input(id).await
                {
                    // An unanswered request may have reached the provider. Retire
                    // this process before restoring admission for another attempt.
                    state.runtime_manager.stop_for_history(id).await.map_err(internal)?;
                }
                crate::conversation_checkpoints::discard(&admitted.session.id);
                restore_admitted_session_locked(
                    state,
                    &admitted.session,
                    admitted.starting_updated_at,
                    restart_seq.map(|seq| (seq, error.message.as_str())),
                )
                .await?;
            }
        }
        attachments::remove_turn(&admitted.staged).await;
    }
    result
}

// Leave room for RPC transport and draft recovery before the client's 60s deadline.
const SEND_DELIVERY_BUDGET: std::time::Duration = std::time::Duration::from_secs(50);
// Background ACP restart recovery allows a 90s session/load setup window plus prompt dispatch.
const RESTART_ACP_DELIVERY_BUDGET: std::time::Duration = std::time::Duration::from_secs(100);

fn send_deadline_error() -> RpcError {
    conflict("准备发送超时，消息尚未发送")
}

fn resume_deadline_error() -> RpcError {
    conflict("续跑未收到确认，请检查原会话后重试")
}

pub(crate) async fn send_session_unlocked(
    state: &AppState,
    params: SendMessageParams,
) -> Result<(), RpcError> {
    send_session_with_metadata_unlocked(state, params, None).await
}

pub(crate) async fn send_session_with_metadata_unlocked(
    state: &AppState,
    params: SendMessageParams,
    event_data: Option<serde_json::Value>,
) -> Result<(), RpcError> {
    let deadline = tokio::time::Instant::now() + SEND_DELIVERY_BUDGET;
    let admitted = {
        let _update = tokio::time::timeout_at(deadline, state.session_updates.for_session(&params.session_id))
            .await
            .map_err(|_| send_deadline_error())?;
        Box::pin(admit_send_locked(state, params, event_data)).await?
    };
    Box::pin(deliver_admitted_send_unlocked(state, admitted, deadline)).await
}

/// Caller holds `session_updates` from admission through the handoff to the runtime.
#[cfg(test)]
pub(crate) async fn send_session_locked(
    state: &AppState,
    params: SendMessageParams,
) -> Result<(), RpcError> {
    send_session_with_metadata_locked(state, params, None).await
}

pub(crate) async fn send_session_with_metadata_locked(
    state: &AppState,
    params: SendMessageParams,
    event_data: Option<serde_json::Value>,
) -> Result<(), RpcError> {
    Box::pin(send_session_with_metadata_locked_inner(
        state, params, event_data,
    ))
    .await
}

async fn send_session_with_metadata_locked_inner(
    state: &AppState,
    params: SendMessageParams,
    event_data: Option<serde_json::Value>,
) -> Result<(), RpcError> {
    let admitted = Box::pin(admit_send_locked(state, params, event_data)).await?;
    Box::pin(crate::conversation_checkpoints::begin(
        state,
        &admitted.session,
    ))
    .await;
    let result = SessionEffectWorker::send_admitted_turn(
        state,
        &admitted.session,
        &admitted.reservation,
        admitted.input,
        admitted.staged.clone(),
        admitted.reviewer,
    )
    .await;
    if result.is_err() {
        admitted.reservation.reject();
        crate::conversation_checkpoints::discard(&admitted.session.id);
        restore_admitted_session_locked(state, &admitted.session, admitted.starting_updated_at, None)
            .await?;
        attachments::remove_turn(&admitted.staged).await;
    }
    result
}

async fn admit_resume_locked(
    state: &AppState,
    session: Session,
    restart_seq: Option<i64>,
) -> Result<AdmittedSend, RpcError> {
    if session.status == SessionStatus::Archived {
        return Err(conflict("会话已归档"));
    }
    if session.pending_approval.is_some() || session.status == SessionStatus::WaitingApproval {
        return Err(conflict("会话正在等待审批"));
    }
    if !matches!(
        session.status,
        SessionStatus::Interrupted | SessionStatus::Failed
    ) {
        return Err(conflict("当前会话不在可恢复的中断状态"));
    }
    let caps = session.runtime.capabilities();
    let live = state.runtime_manager.is_running(&session.id).await;
    service::can_deliver_followup(
        &session,
        &caps,
        service::FollowupDeliveryKind::RestartFollowup,
        live,
    )
    .map_err(|_| conflict("没有可恢复的原生会话，请在 Agenta 检查原会话"))?;
    if !caps.requires_native_session_id
        || (restart_seq.is_none()
            && (!pending_answer_replay(state, &session).await?.is_empty()
                || (live
                    && session
                        .native_session_id
                        .as_deref()
                        .is_none_or(|id| id.trim().is_empty()))))
    {
        return Box::pin(admit_send_locked(
            state,
            SendMessageParams {
                session_id: session.id,
                text: agenta_runtime::manager::CONTINUE_IN_CONTEXT_PROMPT.to_owned(),
                attachments: None,
            },
            Some(json!({"autoResume": true, "reason": "manualResume"})),
        ))
        .await;
    }
    let native_session_id = session.native_session_id.clone()
        .filter(|id| !id.trim().is_empty())
        .ok_or_else(|| conflict("没有可恢复的原生会话，请在 Agenta 检查原会话"))?;
    if let Some(reason) = session_dependency_block(state, &session).await? {
        return Err(conflict(reason));
    }
    conversation_queue::ensure_no_delivery(state, &session.id).await?;
    Box::pin(admit_turn_locked(
        state,
        session,
        TurnInput::Resume { native_session_id, restart_seq },
        Vec::new(),
    ))
    .await
}

async fn resume_interrupted_session(state: &AppState, session_id: &str) -> Result<(), RpcError> {
    let deadline = tokio::time::Instant::now() + SEND_DELIVERY_BUDGET;
    let admitted = {
        let _update = tokio::time::timeout_at(deadline, state.session_updates.for_session(session_id))
            .await
            .map_err(|_| resume_deadline_error())?;
        let mut session = state
            .store
            .get_session(session_id)
            .await
            .map_err(internal)?
            .ok_or_else(|| not_found("会话不存在"))?;
        network_recovery::cancel_pending(state, &mut session, None, "manualResume").await?;
        Box::pin(admit_resume_locked(state, session, None)).await?
    };
    Box::pin(deliver_admitted_send_unlocked(state, admitted, deadline)).await
}

async fn record_restart_phase_locked(
    state: &AppState,
    session: &mut Session,
    restart_seq: i64,
    phase: &str,
    error: Option<&str>,
) -> Result<(), RpcError> {
    record_restart_with_effect(state, session, restart_seq, phase, error, None).await
}

async fn record_restart_with_effect(
    state: &AppState,
    session: &mut Session,
    restart_seq: i64,
    phase: &str,
    error: Option<&str>,
    effect: Option<&agenta_core::session_decider::SessionEffect>,
) -> Result<(), RpcError> {
    let mut event = SessionEvent::new(&session.id, 0, SessionEventKind::Notice);
    event.text = Some(
        match phase {
            "restoring" => "正在恢复原会话。",
            "restored" => "原会话已恢复，可以继续对话。",
            "continuing" => "正在自动续跑原会话…",
            "continuationFailed" => "自动续跑失败，可以手动继续。",
            "failed" => "恢复原会话失败。",
            _ => "已取消恢复原会话。",
        }
        .to_owned(),
    );
    let mut recovery = json!({ "phase": phase, "restartSeq": restart_seq });
    if let Some(error) = error {
        recovery["error"] = json!(error);
    }
    event.data = Some(json!({ "restartRecovery": recovery }));
    if matches!(phase, "continuing" | "continuationFailed") {
        network_recovery::label_phase(state, &mut event, restart_seq, phase, error).await?;
    }
    if let Some(effect) = effect {
        SessionEffectWorker::admit(state, session, effect, Some(&mut event))
            .await
            .map_err(internal)?;
    } else {
        state
            .store
            .save_session_with_event(session, &mut event)
            .await
            .map_err(internal)?;
    }
    state.broadcast(ServerEvent::SessionEvent { event });
    state.broadcast(ServerEvent::SessionUpserted {
        session: session.clone(),
    });
    Ok(())
}

async fn restore_restarted_session(
    state: &AppState,
    candidate: &Session,
    restart_seq: i64,
) -> Result<(), RpcError> {
    let start = {
        let update = state.session_updates.for_session(&candidate.id).await;
        let Some(mut session) = state
            .store
            .get_session(&candidate.id)
            .await
            .map_err(internal)?
        else {
            return Ok(());
        };
        if session.native_session_id != candidate.native_session_id
            || session.runtime != candidate.runtime
            || state.runtime_manager.is_running(&session.id).await
            || service::restart_candidate_seq(&state.store, &session)
                .await
                .map_err(internal)?
                != Some(restart_seq)
        {
            return Ok(());
        }
        if network_recovery::restore_unsent(state, &mut session, restart_seq).await? {
            return Ok(());
        }
        if service::restart_can_auto_continue(&state.store, &session, restart_seq)
            .await
            .map_err(internal)?
        {
            let budget = if session.runtime.capabilities().acp_options() {
                RESTART_ACP_DELIVERY_BUDGET
            } else {
                SEND_DELIVERY_BUDGET
            };
            let deadline = tokio::time::Instant::now() + budget;
            let admitted = Box::pin(admit_resume_locked(state, session, Some(restart_seq))).await?;
            drop(update);
            return Box::pin(deliver_admitted_send_unlocked(state, admitted, deadline)).await;
        }
        // A known turn rejected by the continuation guard was stopped,
        // needs input or exhausted its budget. Leave it for the user.
        if session.runtime.capabilities().resume
            && state.store.get_session_event(&session.id, restart_seq).await.map_err(internal)?
                .and_then(|event| event.data)
                .is_some_and(|data| data["turnId"].as_str().is_some_and(|id| !id.trim().is_empty()))
        {
            return Ok(());
        }
        conversation_queue::ensure_no_delivery(state, &session.id).await?;
        let effect = SessionDecider::admit(
            &mut session,
            SessionCommand::StartOrSendTurn {
                at: Utc::now(),
                automatic: true,
            },
        )
        .map_err(internal)?;
        record_restart_with_effect(
            state,
            &mut session,
            restart_seq,
            "restoring",
            None,
            Some(&effect),
        )
        .await?;
        match Box::pin(runtime_recovery_context(state, &session)).await {
            Ok(ctx) => state
                .runtime_manager
                .start_for_restart(ctx)
                .await
                .map_err(internal),
            Err(error) => Err(error),
        }
    };
    let result = match &start {
        Ok(readiness) => readiness.wait().await.map_err(internal),
        Err(error) => Err(error.clone()),
    };
    let _update = state.session_updates.for_session(&candidate.id).await;
    let cancelled = start
        .as_ref()
        .is_ok_and(|readiness| readiness.was_cancelled());
    if let Some(mut session) = state
        .store
        .get_session(&candidate.id)
        .await
        .map_err(internal)?
    {
        if session.status != SessionStatus::Archived
            && session.runtime == candidate.runtime
            && session.native_session_id == candidate.native_session_id
        {
            let (phase, error) = if cancelled {
                ("cancelled", None)
            } else if let Err(error) = &result {
                ("failed", Some(error.message.as_str()))
            } else {
                ("restored", None)
            };
            let finishing_attach = !cancelled && session.status == SessionStatus::Starting;
            if finishing_attach {
                SessionDecider::apply(&mut session, SessionCommand::InterruptTurn)
                    .map_err(internal)?;
            }
            record_restart_phase_locked(state, &mut session, restart_seq, phase, error).await?;
            if finishing_attach {
                conversation_queue::finish_restart_attachment(state, &session, error).await?;
            }
        }
    }
    if cancelled {
        Ok(())
    } else {
        result
    }
}

pub(crate) async fn auto_resume_restarted_sessions(state: AppState) {
    use futures::StreamExt;

    if std::env::var("AGENTA_DISABLE_AUTO_RESUME").ok().as_deref() == Some("1") {
        return;
    }
    if let Err(error) = network_recovery::rearm(&state).await {
        tracing::warn!(error = %error.message, "failed to recover pending Codex retries");
    }
    let sessions = match service::auto_resumable_restart_sessions(&state.store).await {
        Ok(sessions) => sessions,
        Err(error) => {
            tracing::warn!(%error, "failed to find sessions to restore after restart");
            return;
        }
    };
    futures::stream::iter(sessions)
        .filter(|(session, _)| futures::future::ready(!crate::space_worker::is_shared_session(&session.id)))
        .for_each_concurrent(3, |(session, restart_seq)| {
            let state = &state;
            async move {
                if let Err(error) = Box::pin(restore_restarted_session(state, &session, restart_seq)).await {
                    tracing::warn!(session_id = %session.id, error = %error.message, "failed to restore session after restart");
                }
            }
        })
        .await;
}

pub(crate) async fn validate_codex_options(
    state: &AppState,
    runtime: RuntimeKind,
    account_id: Option<&str>,
    current_model: &str,
    options: &CodexTurnOptions,
) -> Result<(), RpcError> {
    if !runtime.capabilities().native_turn_options() {
        return Err(invalid_params("这些会话设置需要 Codex 运行时"));
    }
    let requested_model = options.model.as_deref().unwrap_or(current_model);
    let info = codex_accounts::catalog(state, runtime, account_id).await?;
    let catalog_entry = info.as_ref()
        .and_then(|runtime| {
            runtime
                .models
                .iter()
                .find(|entry| entry.id == requested_model)
        });
    if requested_model != current_model && catalog_entry.is_none() {
        return Err(invalid_params("当前运行时没有这个模型"));
    }
    if let Some(effort) = options.reasoning_effort.as_deref() {
        if catalog_entry.is_some_and(|model| !model.efforts.iter().any(|level| level == effort)) {
            return Err(invalid_params("这个模型不支持所选思考强度"));
        }
    }
    if options.fast == Some(true) && !catalog_entry.is_some_and(|model| model.codex_fast) {
        return Err(invalid_params("这个模型没有提供快速模式"));
    }
    if let Some(mode) = options.permission_mode.as_deref() {
        let valid = matches!(mode, "on-request" | "never")
            || (options.permission_preset.is_some() && mode == "untrusted");
        if !valid {
            return Err(invalid_params("不支持的审批方式"));
        }
    }
    Ok(())
}

async fn configure_acp_model(
    state: &AppState,
    params: ConfigureAcpModelParams,
) -> Result<Session, RpcError> {
    // Keep provider requests and their writes ordered while events continue to persist.
    let _model_update = state.acp_model_updates.lock().await;
    let previous = state
        .store
        .get_session(&params.session_id)
        .await
        .map_err(internal)?
        .ok_or_else(|| not_found("会话不存在"))?;
    if !previous.runtime.capabilities().acp_options() {
        return Err(conflict("只有 ACP 会话支持此模型配置"));
    }
    if previous.native_session_id.is_none() || !state.runtime_manager.is_running(&previous.id).await
    {
        return Err(conflict("ACP 会话当前未运行"));
    }
    if !matches!(
        previous.status,
        SessionStatus::WaitingInput | SessionStatus::Interrupted
    ) {
        return Err(conflict("ACP 会话正忙，无法切换模型"));
    }
    state
        .runtime_manager
        .configure_acp_model(&previous.id, params.model_id.clone())
        .await
        .map_err(conflict)?;

    let _update = state.session_updates.for_session(&previous.id).await;
    let mut session = state
        .store
        .get_session(&previous.id)
        .await
        .map_err(internal)?
        .ok_or_else(|| not_found("会话不存在"))?;
    if session.runtime != previous.runtime
        || session.native_session_id != previous.native_session_id
    {
        return Err(conflict("ACP 会话已变更"));
    }
    let previous_model = std::mem::replace(&mut session.model, params.model_id);
    crate::conversation_target::save_model_selection(state, &mut session, &previous_model, None).await?;
    Ok(session)
}

pub(crate) async fn create_session(
    state: &AppState,
    params: CreateSessionParams,
) -> Result<Session, RpcError> {
    let _update = state.session_updates.lock().await;
    Box::pin(create_session_locked(state, params, new_id())).await
}

pub(crate) async fn create_session_locked(
    state: &AppState,
    params: CreateSessionParams,
    session_id: Id,
) -> Result<Session, RpcError> {
    Box::pin(create_scoped_session_locked(
        state, params, session_id, None, None,
    ))
    .await
}

// Assignment provenance is only issued by the validated team dispatcher.
pub(crate) async fn create_scoped_session_locked(
    state: &AppState,
    mut params: CreateSessionParams,
    session_id: Id,
    assignment: Option<agenta_protocol::MemberAssignment>,
    replacement: Option<agenta_core::delegation::Cancellation>,
) -> Result<Session, RpcError> {
    let shared = crate::space_worker::is_shared_session(&session_id);
    let explicit_agent = params.agent_id.is_some() && !shared && assignment.is_none();
    let request = create_request(params.request_id.take(), &params)?;
    if let Some(request) = &request {
        if let Some(session) = replay_create(state, "session", request).await? {
            return Ok(session);
        }
    }
    let SessionScope {
        mut agent,
        mut todo,
        group_id,
        inherited_project_group,
        membership_id,
        workspace,
        cwd_override,
        default_checkout_mode,
    } = crate::conversation_provider::resolve_session_scope_with_default_group(
        state, (&params).into(), !shared,
    ).await?;
    if shared {
        agent.approval_reviewer = ApprovalReviewer::User;
    }
    if let Some(todo) = &todo {
        if let Some(reason) = service::todo_dependency_block(&state.store, todo)
            .await
            .map_err(internal)?
        {
            return Err(conflict(reason));
        }
    }
    let uploads =
        attachments::decode(params.attachments.unwrap_or_default()).map_err(invalid_params)?;
    let runtime_changed = params
        .runtime_override
        .is_some_and(|runtime| runtime != agent.runtime);
    let target_runtime = params.runtime_override.unwrap_or(agent.runtime);
    let runtime_info = codex_accounts::catalog(state, target_runtime, agent.codex_account_id.as_deref()).await?;
    if params.runtime_override.is_some() && runtime_info.as_ref().is_some_and(|info| !crate::conversation_target::runtime_usable(info)) {
        return Err(invalid_params("目标运行时当前不可用"));
    }
    agent.runtime = target_runtime;
    let codex_source_home = codex_accounts::source_home(
        state,
        agent
            .codex_account_id
            .as_deref()
            .filter(|_| agent.runtime.capabilities().isolated_account()),
    )
    .await?;
    let is_acp = agent.runtime.capabilities().acp_options();
    let requested_model = params
        .model_override
        .as_deref()
        .map(str::trim)
        .filter(|model| !model.is_empty())
        .map(str::to_owned);
    let require_acp_model = is_acp && (requested_model.is_some() || runtime_changed);
    if params.acp_options.as_ref().is_some_and(|options| !options.is_empty()) && !is_acp {
        return Err(invalid_params("这些会话设置需要 ACP 运行时"));
    }
    crate::conversation_provider::validate_initial_acp_options(
        &agent,
        shared,
        params.acp_options.as_deref(),
    )?;
    if let Some(model) = requested_model {
        if model != agent.model || runtime_changed {
            if is_acp {
                agent.model = model;
            } else {
                let model = runtime_info.as_ref()
                    .and_then(|runtime| runtime.models.iter().find(|entry| entry.id == model))
                    .ok_or_else(|| invalid_params("当前运行时没有这个模型"))?;
                agent.model.clone_from(&model.id);
                if !model.efforts.is_empty()
                    && !model.efforts.iter().any(|effort| effort == agent.effort.as_str())
                {
                    if let Some(effort) = [Effort::Medium, Effort::Low, Effort::High]
                        .into_iter()
                        .find(|effort| model.efforts.iter().any(|value| value == effort.as_str()))
                    {
                        agent.effort = effort;
                    }
                }
            }
        }
    } else if runtime_changed {
        agent.model = runtime_info.as_ref()
            .and_then(|runtime| {
                runtime
                    .models
                    .iter()
                    .find(|entry| entry.is_default)
                    .or_else(|| runtime.models.first())
                    .map(|entry| entry.id.clone())
            })
            .or_else(|| crate::conversation_target::fallback_default_model(agent.runtime).map(str::to_owned))
            .ok_or_else(|| invalid_params(format!("没有可选的 {} 模型，请刷新模型目录", agent.runtime.display_name())))?;
    }
    let mut session_codex_options = params.codex_options.clone();
    if let Some(options) = session_codex_options.as_mut() {
        if let Some(preset) = options.permission_preset {
            if shared {
                return Err(invalid_params("权限配置仅适用于非共享 Codex 对话"));
            }
            options.permission_mode = Some(preset.approval_policy().into());
        }
        validate_codex_options(state, agent.runtime, agent.codex_account_id.as_deref(), &agent.model, options).await?;
        if let Some(model) = options.model.as_ref() {
            agent.model.clone_from(model);
        }
    }
    let catalog_model = runtime_info.as_ref()
        .and_then(|runtime| runtime.models.iter().find(|entry| entry.id == agent.model));
    let explicit_effort = crate::conversation_target::normalize_effort(
        params.effort_override.as_deref(),
    )
    .or_else(|| {
        crate::conversation_target::normalize_effort(
            session_codex_options
                .as_ref()
                .and_then(|options| options.reasoning_effort.as_deref()),
        )
    });
    let resolved_reasoning_effort = if let Some(ref requested) = explicit_effort {
        if let Some(model) = catalog_model.as_ref().filter(|_| !is_acp) {
            if !model.efforts.is_empty() && !model.efforts.iter().any(|entry| entry == requested) {
                return Err(invalid_params("这个模型不支持所选思考强度"));
            }
        }
        Some(requested.clone())
    } else if let Some(ref model) = catalog_model {
        let preferred_effort = agent
            .reasoning_effort
            .as_deref()
            .unwrap_or(agent.effort.as_str());
        crate::conversation_target::default_effort_for_model(model, Some(preferred_effort))
    } else {
        crate::conversation_target::normalize_effort(agent.reasoning_effort.as_deref())
    };
    if let Some(ref effort) = resolved_reasoning_effort {
        agent.effort = crate::conversation_target::effort_bucket(effort, agent.effort);
        if agent.runtime.capabilities().native_turn_options() && params.effort_override.is_some() {
            let options = session_codex_options.get_or_insert_with(Default::default);
            if options.model.is_none() {
                options.model = Some(agent.model.clone());
            }
            if options.reasoning_effort.is_none() {
                options.reasoning_effort = Some(effort.clone());
            }
        }
    }
    let effective_checkout_mode = params.checkout_mode.unwrap_or(default_checkout_mode);
    let use_worktree = if cwd_override.is_some() {
        false
    } else if shared {
        true
    } else {
        effective_checkout_mode == agenta_protocol::SessionCheckoutMode::Worktree
    };
    let todo_primary_workspace_matches = params.workspace_id.is_none()
        || params.workspace_id.as_deref()
            == todo
                .as_ref()
                .and_then(|todo| todo.workspace_ids.first().map(String::as_str));
    let requested_base_branch = params
        .base_branch
        .as_deref()
        .map(str::trim)
        .filter(|branch| !branch.is_empty())
        .or_else(|| {
            todo_primary_workspace_matches
                .then(|| {
                    todo.as_ref()
                        .and_then(|todo| todo.base_branch.as_deref())
                        .map(str::trim)
                        .filter(|branch| !branch.is_empty())
                })
                .flatten()
        });
    let worktree = if use_worktree {
        state
            .worktrees
            .ensure_with_base(
                workspace.as_ref(),
                todo.as_ref(),
                &session_id,
                requested_base_branch,
            )
            .await
            .map_err(internal)?
    } else {
        let cwd = cwd_override
            .or_else(|| workspace.as_ref().map(|workspace| workspace.path.clone()))
            .unwrap_or_else(|| {
                state
                    .home
                    .join("scratch")
                    .join(&session_id)
                    .to_string_lossy()
                    .to_string()
            });
        tokio::fs::create_dir_all(&cwd).await.map_err(internal)?;
        agenta_node::WorktreeInfo {
            path: cwd,
            branch: None,
            base_branch: None,
            is_worktree: false,
        }
    };
    let cwd = worktree.path.clone();
    let now = Utc::now();
    let title = params
        .title
        .or_else(|| todo.as_ref().map(|todo| todo.title.clone()))
        .unwrap_or_else(|| "新会话".to_string());
    let mut session = Session {
        id: session_id,
        todo_id: todo.as_ref().map(|todo| todo.id.clone()),
        agent_id: agent.id.clone(),
        group_id,
        membership_id,
        workspace_id: workspace.as_ref().map(|workspace| workspace.id.clone()),
        worktree_path: Some(cwd.clone()),
        branch: worktree.branch,
        base_branch: worktree.base_branch,
        runtime: agent.runtime,
        model: agent.model.clone(),
        effort: agent.effort,
        reasoning_effort: resolved_reasoning_effort.clone(),
        codex_options: session_codex_options.clone(),
        acp_options: params.acp_options.clone(),
        status: SessionStatus::WaitingInput,
        title,
        native_session_id: None,
        turn_id: None,
        pending_approval: None,
        unread: false,
        event_count: 0,
        created_at: now,
        updated_at: now,
        last_event_at: None,
        last_turn_at: Some(now),
        last_turn_outcome: None,
        sidebar: None,
        codex_account_id: agent.codex_account_id.clone(),
        assignment: assignment.map(Box::new),
        assignment_history: Vec::new(),
        default_approval_reviewer: agent.approval_reviewer,
    };
    let effect = SessionDecider::admit(&mut session, SessionCommand::Create).map_err(internal)?;
    let has_custom_initial_prompt = params
        .initial_prompt
        .as_deref()
        .is_some_and(|prompt| !prompt.trim().is_empty())
        || !uploads.is_empty();
    let context_notes = if shared {
        SessionContextNotes::default()
    } else {
        Box::pin(build_session_context_notes_with_memories(
            state,
            &session,
            &agent,
            todo.as_ref(),
            inherited_project_group,
            has_custom_initial_prompt,
            has_custom_initial_prompt || todo.is_none(),
        ))
        .await?
    };
    let approval_reviewer = state
        .store
        .session_approval_reviewer(&session)
        .await
        .map_err(internal)?;
    let staged = attachments::stage(&state.home, &session.id, uploads)
        .await
        .map_err(internal)?;
    // Only the transaction winner can hand the initial prompt to the runtime.
    // If the daemon exits after committing, startup recovery exposes the interrupted session.
    use agenta_core::session_outbox::Admission;
    let admission = if let Some(spec) = replacement {
        Box::pin(crate::agent_tools::cancellation::replace(
            state,
            &spec,
            &mut session,
            &effect,
        ))
        .await
    } else {
        state
            .store
            .commit_turn(
                &mut session,
                &effect,
                request.as_ref(),
                inherited_project_group,
                None,
            )
            .await
    };
    let lease = match admission {
        Ok(Admission::Committed(lease, updated)) => {
            if let Some(updated) = updated {
                state.broadcast(ServerEvent::TodoUpserted {
                    todo: updated.clone(),
                });
                todo = Some(updated);
            }
            lease
        }
        Ok(Admission::Replay) => {
            attachments::remove_turn(&staged).await;
            return created_object(
                state,
                "session",
                request.as_ref().ok_or_else(|| conflict("会话已创建"))?,
            )
            .await;
        }
        Err(error) => {
            attachments::remove_turn(&staged).await;
            return Err(internal(error));
        }
    };
    if let Some(todo) = todo.as_ref().filter(|_| explicit_agent) {
        service::record_session_choice(&state.store, &session, todo).await.map_err(internal)?;
    }
    state.broadcast(ServerEvent::SessionUpserted { session: session.clone() });
    if !context_notes.memory_items.is_empty() {
        Box::pin(record_memory_context_notice_locked(
            state,
            &mut session,
            &context_notes.memory_items,
        ))
        .await?;
    }

    let runtime_env = state.runtime_env_for(agent.runtime).await;
    let require_acp_model = require_acp_model || (agent.runtime.capabilities().acp_options()
        && agenta_runtime::runtime_env::is_custom_model(&runtime_env, &agent.model));
    let initial_antigravity_permission_mode = agent.antigravity_permission_mode.filter(|_| {
        agent.runtime.capabilities().permission_preset == PermissionPreset::Antigravity
            && !shared
            && !runtime_changed
    });
    let initial_dsh_permission_mode = agent.dsh_permission_mode.filter(|_| {
        agent.runtime.capabilities().permission_preset == PermissionPreset::Dsh
            && !shared
            && !runtime_changed
    });
    let context = RuntimeContext {
        session_id: session.id.clone(),
        agent,
        kickoff: todo
            .as_ref()
            .map(|task| crate::session_prompt::kickoff(task, &cwd)),
        workspace,
        cwd,
        approval_reviewer,
        codex_source_home,
        agenta_home: state.home.clone(),
        mcp: if shared { None } else { state.mcp_bridge(session.assignment.is_some()) },
        resume_session_id: None,
        send_initial_prompt: true,
        initial_prompt: params.initial_prompt,
        initial_attachments: staged.clone(),
        require_acp_model,
        acp_options: params.acp_options.unwrap_or_default(),
        initial_antigravity_permission_mode,
        initial_dsh_permission_mode,
        effort_override: resolved_reasoning_effort,
        history_context: None,
        context_notes: context_notes.notes,
        permission_mode: session_codex_options
            .as_ref()
            .and_then(|options| options.permission_mode.clone()),
        codex_options: session_codex_options,
        runtime_env,
    };
    crate::conversation_checkpoints::begin(state, &session).await;
    let start = async {
        state.store.consume_turn(lease).await?;
        state.runtime_manager.start(context).await
    };
    if let Err(error) = start.await {
        crate::conversation_checkpoints::discard(&session.id);
        attachments::remove_turn(&staged).await;
        let mut failed = session.clone();
        SessionDecider::apply(&mut failed, SessionCommand::LaunchFailed).map_err(internal)?;
        failed.updated_at = Utc::now();
        state.store.save_session(&failed).await.map_err(internal)?;
        state.broadcast(ServerEvent::SessionUpserted { session: failed });
        return Err(internal(error));
    }
    Ok(session)
}

fn session_worktree_branch(session: &Session) -> Option<&str> {
    session
        .branch
        .as_deref()
        .filter(|branch| branch.starts_with("agenta/"))
}

async fn cleanup_session_worktree(state: &AppState, session: &Session) -> Result<bool, RpcError> {
    let (Some(path), Some(workspace_id), Some(branch)) = (
        session.worktree_path.as_deref(),
        session.workspace_id.as_deref(),
        session_worktree_branch(session),
    ) else {
        return Ok(false);
    };
    let Some(workspace) = state
        .store
        .get_workspace(workspace_id)
        .await
        .map_err(internal)?
    else {
        return Ok(false);
    };
    if Path::new(path) == Path::new(&workspace.path)
        || tokio::fs::canonicalize(path)
            .await
            .ok()
            .zip(tokio::fs::canonicalize(&workspace.path).await.ok())
            .is_some_and(|(a, b)| a == b)
    {
        return Ok(false);
    }
    state
        .worktrees
        .cleanup(&workspace, path, Some(branch))
        .await
        .map_err(internal)?;
    Ok(true)
}

#[derive(Default)]
struct SessionContextNotes {
    notes: Option<ContextNotes>,
    memory_items: Vec<agenta_core::memory::InjectedMemoryItem>,
}

/// Caller must hold `state.session_updates`.
async fn record_memory_context_notice_locked(
    state: &AppState,
    session_out: &mut Session,
    items: &[agenta_core::memory::InjectedMemoryItem],
) -> Result<(), RpcError> {
    if items.is_empty() {
        return Ok(());
    }
    let mut todo_count = 0usize;
    let mut group_count = 0usize;
    let mut agent_count = 0usize;
    let mut global_count = 0usize;
    for item in items {
        match item.scope {
            agenta_protocol::MemoryScope::Todo => todo_count += 1,
            agenta_protocol::MemoryScope::Group => group_count += 1,
            agenta_protocol::MemoryScope::Agent => agent_count += 1,
            agenta_protocol::MemoryScope::Global => global_count += 1,
        }
    }
    let mut parts = Vec::new();
    if todo_count > 0 {
        parts.push(format!("本 Todo {todo_count}"));
    }
    if group_count > 0 {
        parts.push(format!("小组共享 {group_count}"));
    }
    if agent_count > 0 {
        parts.push(format!("Agent 个人 {agent_count}"));
    }
    if global_count > 0 {
        parts.push(format!("全局公共 {global_count}"));
    }
    let mut event = SessionEvent::new(&session_out.id, 0, SessionEventKind::Notice);
    event.title = Some("已自动带入记忆".into());
    event.text = Some(format!(
        "首轮已自动带入 {} 条记忆（{}）",
        items.len(),
        parts.join(" · ")
    ));
    event.data = Some(serde_json::json!({
        "memoryContext": {
            "count": items.len(),
            "scopes": {
                "todo": todo_count,
                "group": group_count,
                "agent": agent_count,
                "global": global_count,
            },
            "items": items,
        }
    }));
    let Some(mut session) = state.store.get_session(&session_out.id).await.map_err(internal)? else {
        return Ok(());
    };
    state
        .store
        .save_session_with_event(&mut session, &mut event)
        .await
        .map_err(internal)?;
    state.broadcast(ServerEvent::SessionEvent { event });
    state.broadcast(ServerEvent::SessionUpserted { session: session.clone() });
    *session_out = session;
    Ok(())
}

/// Caller must hold `state.session_updates`.
async fn ensure_memory_context_notice_locked(
    state: &AppState,
    session: &Session,
    items: &[agenta_core::memory::InjectedMemoryItem],
) -> Result<(), RpcError> {
    if items.is_empty() {
        return Ok(());
    }
    let already_recorded = state
        .store
        .list_events(&session.id, None)
        .await
        .map_err(internal)?
        .iter()
        .any(|event| {
            event.kind == SessionEventKind::Notice
                && event
                    .data
                    .as_ref()
                    .and_then(|data| data.get("memoryContext"))
                    .is_some()
        });
    if !already_recorded {
        let mut updated = session.clone();
        record_memory_context_notice_locked(state, &mut updated, items).await?;
    }
    Ok(())
}

#[cfg(test)]
async fn build_session_context_notes(
    state: &AppState,
    session: &Session,
    agent: &Agent,
    todo: Option<&Todo>,
    inherited_project_group: bool,
    has_custom_initial_prompt: bool,
    include_acp_persona: bool,
) -> Result<Option<ContextNotes>, RpcError> {
    Ok(
        build_session_context_notes_with_memories(
            state,
            session,
            agent,
            todo,
            inherited_project_group,
            has_custom_initial_prompt,
            include_acp_persona,
        )
        .await?
        .notes,
    )
}

/// Adds the canonical tool rules for the current session role. Tool guidance is
/// only meaningful when a Todo exists, the MCP bridge is installed, and the
/// session can actually talk to it.
fn push_agent_tools_guidance(
    notes: &mut ContextNotes,
    state: &AppState,
    session: &Session,
    runtime: RuntimeKind,
    todo_present: bool,
    is_lead: bool,
) {
    if !todo_present
        || state.mcp_bin.is_none()
        || !runtime.capabilities().mcp
        || crate::space_worker::is_shared_session(&session.id)
    {
        return;
    }
    notes.push_application(
        "agenta_tools",
        crate::session_prompt::agent_tools_hint(is_lead, runtime.capabilities()),
    );
}

async fn build_group_context_section(
    state: &AppState,
    group: &Group,
    agent_id: &str,
    is_lead: bool,
    memberships: &[Membership],
) -> Result<String, RpcError> {
    let my_membership = memberships
        .iter()
        .find(|m| m.group_id == group.id && m.agent_id == agent_id);
    let role_label = if is_lead { "组长" } else { "成员" };
    let mut group_lines = vec![format!("所在小组：{}（身份：{}）", group.name, role_label)];
    if let Some(duty) = my_membership.map(|m| m.duty.trim()).filter(|d| !d.is_empty()) {
        group_lines.push(format!("你的职责：{duty}"));
    }
    let clean_rules: Vec<&str> = group
        .rules
        .iter()
        .map(String::as_str)
        .map(str::trim)
        .filter(|rule| !rule.is_empty())
        .collect();
    if !clean_rules.is_empty() {
        group_lines.push("小组规则：".to_string());
        for rule in clean_rules {
            group_lines.push(format!("- {rule}"));
        }
    }
    if is_lead {
        let members =
            crate::agent_tools::list_group_member_details(state, group, memberships).await?;
        if !members.is_empty() {
            group_lines.push("可委派的小组成员及默认配置：".into());
            for member in members {
                group_lines.push(format!(
                    "- {} · agentId={} · runtime={} · model={}",
                    crate::agent_tools::group_member_label(&member),
                    member.agent_id,
                    member.runtime.as_str(),
                    member.model
                ));
            }
        }
    }
    Ok(group_lines.join("\n"))
}

pub(crate) async fn pending_group_context_notes(
    state: &AppState,
    session: &Session,
) -> Result<Option<ContextNotes>, RpcError> {
    if session.assignment.is_some()
        || session
            .native_session_id
            .as_deref()
            .is_none_or(|id| id.trim().is_empty())
    {
        return Ok(None);
    }
    let Some(group_id) = session.group_id.as_deref() else {
        return Ok(None);
    };
    let sync_seq: Option<i64> = sqlx::query_scalar(
        "SELECT MAX(seq) FROM session_events
         WHERE session_id = ?1
           AND json_extract(data, '$.kind') = 'notice'
           AND json_extract(data, '$.data.groupContextSync.groupId') = ?2",
    )
    .bind(&session.id)
    .bind(group_id)
    .fetch_one(state.store.pool())
    .await
    .map_err(internal)?;
    let Some(sync_seq) = sync_seq else {
        return Ok(None);
    };
    let user_seq: Option<i64> = sqlx::query_scalar(
        "SELECT MAX(seq) FROM session_events
         WHERE session_id = ?1
           AND json_extract(data, '$.kind') = 'user_message'",
    )
    .bind(&session.id)
    .fetch_one(state.store.pool())
    .await
    .map_err(internal)?;
    if user_seq.is_some_and(|user| user >= sync_seq) {
        return Ok(None);
    }
    let Some(group) = state.store.get_group(group_id).await.map_err(internal)? else {
        return Ok(None);
    };
    let memberships = state.store.list_memberships().await.map_err(internal)?;
    let is_lead = group.lead_agent_id == session.agent_id;
    let group_section =
        build_group_context_section(state, &group, &session.agent_id, is_lead, &memberships)
            .await?;
    let mut notes = ContextNotes::default();
    notes.push_untrusted(
        "agenta_group",
        format!("--- Agenta 小组上下文更新（当前会话已关联小组） ---\n{group_section}"),
    );
    push_agent_tools_guidance(
        &mut notes,
        state,
        session,
        session.runtime,
        session.todo_id.is_some(),
        is_lead,
    );
    Ok((!notes.is_empty()).then_some(notes))
}

async fn build_session_context_notes_with_memories(
    state: &AppState,
    session: &Session,
    agent: &Agent,
    todo: Option<&Todo>,
    inherited_project_group: bool,
    has_custom_initial_prompt: bool,
    include_acp_persona: bool,
) -> Result<SessionContextNotes, RpcError> {
    let mut notes = ContextNotes::default();
    let group = match session.group_id.as_deref() {
        Some(group_id) => state.store.get_group(group_id).await.map_err(internal)?,
        None => None,
    };
    let is_lead = session.assignment.is_none()
        && group
            .as_ref()
            .is_some_and(|group| group.lead_agent_id == agent.id);
    if agent.runtime.capabilities().context_injection == ContextInjectionMode::PromptEnvelope
        && include_acp_persona
        && !agent.system_prompt.trim().is_empty()
    {
        notes.push_untrusted(
            "agenta_persona",
            format!("你的角色设定：\n{}", agent.system_prompt.trim()),
        );
    }
    if let Some(group) = group.as_ref() {
        let memberships = state.store.list_memberships().await.map_err(internal)?;
        let group_section =
            build_group_context_section(state, group, &agent.id, is_lead, &memberships).await?;
        notes.push_untrusted("agenta_group", group_section);
    }
    let mut restrictions = Vec::new();
    if !agent.permissions.can_write {
        restrictions.push("只读模式，禁止修改文件");
    }
    if !agent.permissions.can_run_commands {
        restrictions.push("禁止执行命令");
    }
    if !agent.permissions.can_network {
        restrictions.push("禁止访问网络");
    }
    if !restrictions.is_empty() {
        notes.push_application(
            "agenta_permissions",
            format!("当前会话权限限制：{}。", restrictions.join("；")),
        );
    }
    if let Some(todo) = todo.filter(|_| has_custom_initial_prompt) {
        let status_label = match todo.status {
            TodoStatus::Unscheduled => "未安排",
            TodoStatus::Ready => "待开始",
            TodoStatus::InProgress => "进行中",
            TodoStatus::NeedsMe => "需要我",
            TodoStatus::Blocked => "阻塞",
            TodoStatus::Done => "已完成",
            TodoStatus::Archived => "已归档",
        };
        let mut todo_lines = vec![
            "关联 Todo 仅作背景，若目标不同，以本轮用户消息为准。".to_string(),
            format!("- 标题：{}", todo.title),
            format!("- 状态：{status_label}"),
        ];
        if !todo.done_when.trim().is_empty() {
            todo_lines.push(format!("- 完成标准：{}", todo.done_when.trim()));
        }
        if !todo.description.trim().is_empty() {
            let desc = todo.description.trim();
            let snippet = match desc.char_indices().nth(600) {
                Some((idx, _)) => format!("{}…", desc[..idx].trim_end()),
                None => desc.to_string(),
            };
            todo_lines.push(format!("- 描述：{snippet}"));
        }
        if let Some(due_at) = todo.due_at {
            todo_lines.push(format!("- 截止时间：{}", due_at.to_rfc3339()));
        }
        notes.push_untrusted("agenta_todo", todo_lines.join("\n"));
    }
    push_agent_tools_guidance(
        &mut notes,
        state,
        session,
        agent.runtime,
        todo.is_some(),
        is_lead,
    );
    if let Some(work) = &session.assignment {
        notes.push_untrusted(
            "agenta_assignment",
            format!(
                "你和组长共同完成同一个 Todo。你的分工是「{}」。仅汇报这份分工的进展，完成后直接回复结论、证据和未决问题，交给组长汇总。不要再次委派或申请完成整个 Todo。\n分工说明：{}",
                work.title, work.prompt
            ),
        );
    }
    if agent.runtime.capabilities().mcp && session.worktree_path.is_some() {
        notes.push_application(
            "agenta_artifacts",
            "在 Agenta 聊天里交付截图或文件时，把文件保存到当前会话工作目录内，确认文件存在，再用相对路径发送 Markdown 链接。",
        );
    }
    let memory_group_id = if inherited_project_group {
        session.group_id.as_deref()
    } else {
        todo.and_then(|todo| todo.group_id.as_deref())
            .or(session.group_id.as_deref())
    };
    let memory_items = if let Some(memory) = agenta_core::memory::context_with_items(
        &state.store,
        todo.map(|todo| todo.id.as_str()),
        memory_group_id,
        Some(agent.id.as_str()),
        agent.inherit_global_memory,
    )
    .await
    .map_err(internal)?
    {
        notes.push_untrusted("agenta_memory", memory.rendered);
        memory.items
    } else {
        Vec::new()
    };
    Ok(SessionContextNotes {
        notes: (!notes.is_empty()).then_some(notes),
        memory_items,
    })
}

/// Codex can resume an existing native thread, so its client starts without
/// the first-turn context. Reapply only the fixed tool rules; durable memory
/// and its audit stay attached to the first turn.
async fn build_codex_reconnect_context_notes(
    state: &AppState,
    session: &Session,
    agent: &Agent,
    todo: Option<&Todo>,
) -> Result<SessionContextNotes, RpcError> {
    if agent.runtime.capabilities().context_injection
        != ContextInjectionMode::NativeAdditionalContext
        || todo.is_none()
        || state.mcp_bin.is_none()
    {
        return Ok(SessionContextNotes::default());
    }
    let group = match session.group_id.as_deref() {
        Some(group_id) => state.store.get_group(group_id).await.map_err(internal)?,
        None => None,
    };
    let is_lead = session.assignment.is_none()
        && group
            .as_ref()
            .is_some_and(|group| group.lead_agent_id == agent.id);
    let mut notes = ContextNotes::default();
    push_agent_tools_guidance(
        &mut notes,
        state,
        session,
        agent.runtime,
        todo.is_some(),
        is_lead,
    );
    Ok(SessionContextNotes {
        notes: (!notes.is_empty()).then_some(notes),
        memory_items: Vec::new(),
    })
}

pub(crate) async fn recovery_agent(
    store: &agenta_core::Store,
    agent_id: &str,
    group_id: Option<&str>,
) -> Result<Agent, RpcError> {
    let mut agent = store
        .get_agent(agent_id)
        .await
        .map_err(internal)?
        .ok_or_else(|| not_found("Agent 不存在"))?;
    let Some(group_id) = group_id else {
        return Ok(agent);
    };
    let group = store.get_group(group_id).await.map_err(internal)?;
    let memberships = store.list_memberships().await.map_err(internal)?;
    let membership = memberships
        .iter()
        .find(|member| member.group_id == group_id && member.agent_id == agent_id);
    apply_group_policy(&mut agent, group.as_ref(), membership);
    Ok(agent)
}

pub(crate) async fn ensure_runtime_started(
    state: &AppState,
    session: &Session,
) -> Result<(), RpcError> {
    ensure_runtime_started_with_resume(state, session, false).await
}

/// Callers hold session_updates through turn admission. Group and Agent edits
/// use the same lock, so a new turn cannot reuse an obsolete permission ceiling.
async fn reusable_runtime(state: &AppState, session: &Session) -> Result<bool, RpcError> {
    if !state.runtime_manager.is_running(&session.id).await {
        return Ok(false);
    }
    if session.runtime.capabilities().acp_options() {
        let permissions = crate::conversation_provider::effective_acp_permissions(state, session).await?;
        let can_resume = session.native_session_id.as_deref().is_some_and(|id| !id.trim().is_empty());
        if state.runtime_manager.retire_if_restricted(&session.id, &permissions, can_resume)
            .await.map_err(conflict)?
        {
            return Ok(false);
        }
    }
    Ok(true)
}

pub(crate) async fn ensure_runtime_started_with_resume(
    state: &AppState,
    session: &Session,
    require_original: bool,
) -> Result<(), RpcError> {
    if reusable_runtime(state, session).await? {
        return Ok(());
    }
    let require_original =
        require_original && session.runtime.capabilities().requires_native_session_id;
    let has_native_session = session
        .native_session_id
        .as_deref()
        .is_some_and(|id| !id.trim().is_empty());
    if require_original && !has_native_session {
        return Err(conflict("没有可恢复的原生会话，请在 Agenta 检查原会话"));
    }
    let (ctx, memory_items) = Box::pin(runtime_recovery_context_with_memories(state, session)).await?;
    if !memory_items.is_empty() {
        Box::pin(ensure_memory_context_notice_locked(state, session, &memory_items)).await?;
    }
    state
        .runtime_manager
        .start_with_resume(
            ctx,
            require_original
                || (matches!(
                    session.status,
                    SessionStatus::WaitingInput
                        | SessionStatus::Interrupted
                        | SessionStatus::Failed
                        | SessionStatus::Completed
                ) && session.runtime.capabilities().requires_native_session_id
                    && has_native_session),
        )
        .await
        .map_err(internal)
}

pub(crate) async fn runtime_recovery_context(
    state: &AppState,
    session: &Session,
) -> Result<RuntimeContext, RpcError> {
    Ok(
        Box::pin(runtime_recovery_context_with_memories(state, session))
            .await?
            .0,
    )
}

async fn runtime_recovery_context_with_memories(
    state: &AppState,
    session: &Session,
) -> Result<(RuntimeContext, Vec<agenta_core::memory::InjectedMemoryItem>), RpcError> {
    let mut agent =
        recovery_agent(&state.store, &session.agent_id, session.group_id.as_deref()).await?;
    agent.runtime = session.runtime;
    agent.codex_account_id.clone_from(&session.codex_account_id);
    let codex_source_home = codex_accounts::source_home(
        state,
        agent
            .codex_account_id
            .as_deref()
            .filter(|_| agent.runtime.capabilities().isolated_account()),
    )
    .await?;
    agent.model.clone_from(&session.model);
    agent.effort = session.effort;
    agent.reasoning_effort = session.reasoning_effort.clone();
    let todo = match session.todo_id.as_deref() {
        Some(todo_id) => state.store.get_todo(todo_id).await.map_err(internal)?,
        None => None,
    };
    let workspace = match session.workspace_id.as_deref() {
        Some(workspace_id) => state
            .store
            .get_workspace(workspace_id)
            .await
            .map_err(internal)?,
        None => None,
    };
    let shared = crate::space_worker::is_shared_session(&session.id);
    let context_notes = if shared {
        SessionContextNotes::default()
    } else if session.native_session_id.is_none() {
        Box::pin(build_session_context_notes_with_memories(
            state,
            session,
            &agent,
            todo.as_ref(),
            false,
            false,
            true,
        ))
        .await?
    } else if session.runtime.capabilities().native_turn_options() {
        Box::pin(build_codex_reconnect_context_notes(
            state,
            session,
            &agent,
            todo.as_ref(),
        ))
        .await?
    } else {
        SessionContextNotes::default()
    };
    let history_context = if session.native_session_id.is_none() {
        if session.runtime.capabilities().native_turn_options() {
            crate::conversation_history::prepend_history(&state.store, session, &mut agent).await?;
            None
        } else {
            crate::conversation_history::history_context(&state.store, session).await?
        }
    } else {
        None
    };
    let permission_mode = if session.runtime.capabilities().native_turn_options() {
        if let Some(mode) = session
            .codex_options
            .as_ref()
            .and_then(|options| options.permission_mode.clone().or_else(|| {
                options.permission_preset.map(|preset| preset.approval_policy().into())
            }))
        {
            Some(mode)
        } else {
            state
                .store
                .latest_codex_permission_mode(&session.id)
                .await
                .map_err(internal)?
        }
    } else {
        None
    };
    let cwd = session.worktree_path.clone().unwrap_or_else(|| {
        state
            .home
            .join("scratch")
            .join(&session.id)
            .to_string_lossy()
            .to_string()
    });
    tokio::fs::create_dir_all(&cwd).await.map_err(internal)?;
    // A handoff with no native session must use the chosen model before delivering the next turn.
    let require_acp_model = session.runtime.capabilities().acp_options()
        && session.native_session_id.is_none()
        && !session.model.trim().is_empty();
    let runtime_env = state.runtime_env_for(agent.runtime).await;
    Ok((
        RuntimeContext {
            session_id: session.id.clone(),
            agent,
            kickoff: todo
                .as_ref()
                .map(|task| crate::session_prompt::kickoff(task, &cwd)),
            workspace,
            cwd,
            approval_reviewer: state
                .store
                .session_approval_reviewer(session)
                .await
                .map_err(internal)?,
            codex_source_home,
            agenta_home: state.home.clone(),
            mcp: if shared {
                None
            } else {
                state.mcp_bridge(session.assignment.is_some())
            },
            resume_session_id: session.native_session_id.clone(),
            send_initial_prompt: false,
            initial_prompt: None,
            initial_attachments: Vec::new(),
            require_acp_model,
            acp_options: crate::conversation_provider::sanitize_acp_options(
                session.acp_options.clone(),
            )
            .unwrap_or_default(),
            initial_antigravity_permission_mode: None,
            initial_dsh_permission_mode: None,
            effort_override: session.reasoning_effort.clone(),
            history_context,
            context_notes: context_notes.notes,
            permission_mode,
            codex_options: session.codex_options.clone(),
            runtime_env,
        },
        context_notes.memory_items,
    ))
}

#[cfg(test)]
#[tokio::test]
async fn acp_recovery_merges_only_the_sessions_group_and_membership_grants() {
    let home = std::env::temp_dir().join(format!("agenta-recovery-{}", new_id()));
    let store = agenta_core::Store::open(&home.join("agenta.db"))
        .await
        .unwrap();

    for runtime in RuntimeKind::ALL.into_iter().filter(|kind| kind.capabilities().acp_options()) {
        let mut agent = service::default_agent(runtime, "test", Effort::Medium, "test");
        agent.skills = vec!["agent".into(), "shared".into()];
        store.save_agent(&agent).await.unwrap();

        let mut group = service::default_group(&agent.id);
        group.granted_skills = vec!["group".into(), "shared".into()];
        store.save_group(&group).await.unwrap();
        let mut member = service::default_membership(&agent.id, &group.id);
        member.extra_skills = vec!["member".into(), "shared".into()];
        store.save_membership(&member).await.unwrap();

        let mut other_group = service::default_group(&agent.id);
        other_group.granted_skills = vec!["other-group".into()];
        store.save_group(&other_group).await.unwrap();
        let mut other_member = service::default_membership(&agent.id, &other_group.id);
        other_member.extra_skills = vec!["other-member".into()];
        store.save_membership(&other_member).await.unwrap();

        let (first, second) = tokio::join!(
            recovery_agent(&store, &agent.id, Some(&group.id)),
            recovery_agent(&store, &agent.id, Some(&other_group.id)),
        );
        assert_eq!(
            first.unwrap().skills,
            ["agent", "group", "member", "shared"]
        );
        assert_eq!(
            second.unwrap().skills,
            ["agent", "other-group", "other-member", "shared"]
        );
        assert_eq!(
            recovery_agent(&store, &agent.id, None)
                .await
                .unwrap()
                .skills,
            agent.skills
        );
    }

    store.pool().close().await;
    tokio::fs::remove_dir_all(home).await.unwrap();
}

async fn handle_todo_update(state: &AppState, params: Option<Value>) -> Result<Value, RpcError> {
    let params: UpdateTodoParams = parse(params)?;
    if params.status.is_some_and(|status| !status.is_open()) {
        crate::agent_tools::ensure_team_quiet(state, &params.id).await?;
    }
    if let Some(ref group_id) = params.group_id {
        if state
            .store
            .get_group(group_id)
            .await
            .map_err(internal)?
            .is_none()
        {
            return Err(not_found("小组不存在"));
        }
    }
    if let Some(ref workspace_ids) = params.workspace_ids {
        for workspace_id in workspace_ids {
            if state
                .store
                .get_workspace(workspace_id)
                .await
                .map_err(internal)?
                .is_none()
            {
                return Err(not_found(format!("工作区不存在：{workspace_id}")));
            }
        }
    }
    let todo = service::update_todo(&state.store, params)
        .await
        .map_err(internal)?;
    if !todo.status.is_open() {
        crate::agent_tools::expire_for_todo(state, &todo.id, "Todo 已结束，这个批准不再需要").await;
        let removed = agenta_core::routines::delete_for_todo(&state.store, &todo.id)
            .await
            .map_err(internal)?;
        for id in removed {
            state.broadcast(ServerEvent::RoutineRemoved { id });
        }
    }
    state.broadcast(ServerEvent::TodoUpserted { todo: todo.clone() });
    if todo.status.is_open() && todo.group_id.is_some() {
        Box::pin(sync_ungrouped_sessions_for_todo_locked(state, &todo.id)).await?;
    }
    to_value(todo)
}

pub(crate) async fn sync_ungrouped_sessions_for_todo(
    state: &AppState,
    todo_id: &str,
) -> Result<usize, RpcError> {
    let _update = state.session_updates.lock().await;
    Box::pin(sync_ungrouped_sessions_for_todo_locked(state, todo_id)).await
}

async fn sync_ungrouped_sessions_for_todo_locked(
    state: &AppState,
    todo_id: &str,
) -> Result<usize, RpcError> {
    let Some(todo) = state.store.get_todo(todo_id).await.map_err(internal)? else {
        return Ok(0);
    };
    if !todo.status.is_open() {
        return Ok(0);
    }
    let Some(group_id) = todo.group_id.as_deref() else {
        return Ok(0);
    };
    let Some(group) = state.store.get_group(group_id).await.map_err(internal)? else {
        return Ok(0);
    };
    let memberships = state.store.list_memberships().await.map_err(internal)?;
    let sessions = state
        .store
        .sessions_for_todo(&todo.id)
        .await
        .map_err(internal)?;
    let mut synced = 0usize;
    for mut session in sessions {
        if session.assignment.is_some()
            || session.group_id.is_some()
            || matches!(
                session.status,
                SessionStatus::Archived | SessionStatus::Completed
            )
            || session
                .workspace_id
                .as_ref()
                .is_some_and(|ws_id| !group.allows_workspace(ws_id))
        {
            continue;
        }
        let membership = memberships
            .iter()
            .find(|m| m.group_id == group.id && m.agent_id == session.agent_id);
        let is_lead = group.lead_agent_id == session.agent_id;
        if !is_lead && membership.is_none() {
            continue;
        }
        let Some(agent) = state
            .store
            .get_agent(&session.agent_id)
            .await
            .map_err(internal)?
        else {
            continue;
        };
        let tightens = (!group.permissions.can_write && agent.permissions.can_write)
            || (!group.permissions.can_run_commands && agent.permissions.can_run_commands)
            || (!group.permissions.can_network && agent.permissions.can_network);
        let busy = session.pending_approval.is_some()
            || session.turn_id.is_some()
            || matches!(
                session.status,
                SessionStatus::Starting | SessionStatus::Running | SessionStatus::WaitingApproval
            );
        if tightens && state.runtime_manager.is_running(&session.id).await {
            if busy {
                continue;
            }
            state
                .runtime_manager
                .stop_for_history(&session.id)
                .await
                .map_err(internal)?;
        }
        session.group_id = Some(group.id.clone());
        session.membership_id = membership.map(|m| m.id.clone());
        session.updated_at = Utc::now();
        let mut notice = SessionEvent::new(&session.id, 0, SessionEventKind::Notice);
        notice.text = Some(format!(
            "已关联小组「{}」（{}）",
            group.name,
            if is_lead { "组长" } else { "成员" }
        ));
        notice.data = Some(json!({
            "groupContextSync": {
                "groupId": group.id,
                "groupName": group.name,
                "isLead": is_lead,
            }
        }));
        state
            .store
            .save_session_with_event(&mut session, &mut notice)
            .await
            .map_err(internal)?;
        state.broadcast(ServerEvent::SessionEvent { event: notice });
        state.broadcast(ServerEvent::SessionUpserted { session });
        synced += 1;
    }
    Ok(synced)
}

pub(crate) async fn reconcile_ungrouped_todo_sessions(state: &AppState) -> Result<usize, RpcError> {
    let todos = state.store.list_todos().await.map_err(internal)?;
    let mut synced = 0usize;
    for todo in todos {
        if todo.status.is_open() && todo.group_id.is_some() {
            synced += sync_ungrouped_sessions_for_todo(state, &todo.id).await?;
        }
    }
    if synced > 0 {
        tracing::info!(synced, "reconciled ungrouped sessions for grouped todos");
    }
    Ok(synced)
}

async fn handle_todo_complete(state: &AppState, params: Option<Value>) -> Result<Value, RpcError> {
    let params: SetTodoDoneParams = parse(params)?;
    if params.done {
        crate::agent_tools::ensure_team_quiet(state, &params.id).await?;
    }
    let todo = service::update_todo(
        &state.store,
        UpdateTodoParams {
            id: params.id,
            status: Some(if params.done {
                TodoStatus::Done
            } else {
                TodoStatus::Ready
            }),
            clear_needs_me: params.done.then_some(true),
            progress: Some(if params.done { 100 } else { 0 }),
            ..Default::default()
        },
    )
    .await
    .map_err(internal)?;
    state.broadcast(ServerEvent::TodoUpserted { todo: todo.clone() });
    if params.done {
        crate::agent_tools::expire_for_todo(state, &todo.id, "Todo 已完成，待批准动作已失效")
            .await;
        let removed = agenta_core::routines::delete_for_todo(&state.store, &todo.id)
            .await
            .map_err(internal)?;
        for id in removed {
            state.broadcast(ServerEvent::RoutineRemoved { id });
        }
    }
    to_value(todo)
}

async fn handle_todo_delete(state: &AppState, params: Option<Value>) -> Result<Value, RpcError> {
    let params: DeleteTodoParams = parse(params)?;
    crate::agent_tools::expire_for_todo(state, &params.id, "Todo 已删除，待批准动作已失效").await;
    let removed = agenta_core::routines::delete_for_todo(&state.store, &params.id)
        .await
        .map_err(internal)?;
    for id in removed {
        state.broadcast(ServerEvent::RoutineRemoved { id });
    }
    let mut sessions = state.store.sessions_for_todo(&params.id).await.map_err(internal)?;
    for session in &mut sessions {
        // Retire the runtime before committing the archive so queued events
        // cannot project back into the session after the Todo is gone.
        state
            .runtime_manager
            .stop_for_history(&session.id)
            .await
            .map_err(internal)?;
        crate::conversation_checkpoints::discard(&session.id);
        conversation_queue::pause_stopped(state, &session.id).await.map_err(internal)?;
        network_recovery::cancel_pending(state, session, None, "todoDeleted").await?;
        if cleanup_session_worktree(state, session).await.unwrap_or(false) {
            session.worktree_path = None;
            session.branch = None;
        }
        SessionDecider::apply(session, SessionCommand::DetachOnTodoDelete(Utc::now()))
            .map_err(internal)?;
    }
    let children = state.store.delete_todo_and_detach(&params.id, &sessions).await.map_err(internal)?;
    for session in sessions {
        state.broadcast(ServerEvent::SessionUpserted { session });
    }
    for todo in children {
        state.broadcast(ServerEvent::TodoUpserted { todo });
    }
    state.broadcast(ServerEvent::TodoRemoved { id: params.id });
    Ok(json!({"ok": true}))
}

async fn handle_agent_create(state: &AppState, params: Option<Value>) -> Result<Value, RpcError> {
    let params: CreateAgentParams = parse(params)?;
    let now = Utc::now();
    let name = params.name.trim().to_string();
    if name.is_empty() {
        return Err(invalid_params("Agent 名称不能为空"));
    }
    let model = params.model.trim().to_string();
    if model.is_empty() {
        return Err(invalid_params("模型不能为空"));
    }
    let reviewer = params.approval_reviewer.unwrap_or_default();
    if !params.runtime.capabilities().native_turn_options()
        && reviewer == ApprovalReviewer::AutoReview
    {
        return Err(invalid_params("自动审查仅适用于 Codex"));
    }
    if params.runtime.capabilities().permission_preset != PermissionPreset::Antigravity
        && params.antigravity_permission_mode.is_some()
    {
        return Err(invalid_params("此默认权限模式仅适用于 Antigravity"));
    }
    if params.runtime.capabilities().permission_preset != PermissionPreset::Dsh
        && params.dsh_permission_mode.is_some()
    {
        return Err(invalid_params("此默认权限模式仅适用于 DeepSeek Harness"));
    }
    let reasoning_effort =
        crate::conversation_target::normalize_effort(params.reasoning_effort.as_deref());
    let effort = reasoning_effort
        .as_deref()
        .map(|eff| {
            crate::conversation_target::effort_bucket(eff, params.effort.unwrap_or_default())
        })
        .or(params.effort)
        .unwrap_or_default();
    let reasoning_effort =
        reasoning_effort.or_else(|| params.effort.map(|eff| eff.as_str().to_string()));
    // Omitted fields retain legacy defaults. An explicitly blank summary stays blank.
    let title = params.title.as_deref().unwrap_or("Agent").trim().to_string();
    let color = params
        .color
        .map(|c| c.trim().to_string())
        .filter(|c| !c.is_empty())
        .unwrap_or_else(|| "#30d158".to_string());
    let agent = Agent {
        id: new_id(),
        avatar: name.chars().next().unwrap_or('A').to_string(),
        name,
        title,
        description: params.description.unwrap_or_default(),
        color,
        runtime: params.runtime,
        model,
        effort,
        reasoning_effort,
        approval_reviewer: reviewer,
        codex_account_id: codex_accounts::binding(state, params.runtime, params.codex_account_id).await?,
        antigravity_permission_mode: params.antigravity_permission_mode,
        dsh_permission_mode: params.dsh_permission_mode,
        system_prompt: params.system_prompt.unwrap_or_default(),
        skill_isolation: params.skill_isolation.unwrap_or_else(|| {
            params
                .skills
                .as_ref()
                .is_some_and(|skills| !skills.is_empty())
        }),
        skills: params.skills.unwrap_or_default(),
        inherit_global_memory: params.inherit_global_memory.unwrap_or(true),
        permissions: params.permissions.unwrap_or_default(),
        bot: None,
        created_at: now,
        updated_at: now,
    };
    state.store.save_agent(&agent).await.map_err(internal)?;
    state.broadcast(ServerEvent::AgentUpserted {
        agent: agent.clone(),
    });
    to_value(agent)
}

async fn handle_agent_update(state: &AppState, params: Option<Value>) -> Result<Value, RpcError> {
    let params: UpdateAgentParams = parse(params)?;
    let mut agent = state
        .store
        .get_agent(&params.agent_id)
        .await
        .map_err(internal)?
        .ok_or_else(|| not_found("Agent 不存在"))?;
    if let Some(name) = params.name {
        let name = name.trim().to_string();
        if name.is_empty() {
            return Err(invalid_params("Agent 名称不能为空"));
        }
        agent.avatar = name.chars().next().unwrap_or('A').to_string();
        agent.name = name;
    }
    if let Some(title) = params.title {
        agent.title = title;
    }
    if let Some(description) = params.description {
        agent.description = description;
    }
    if let Some(color) = params.color {
        let color = color.trim().to_string();
        if !color.is_empty() {
            agent.color = color;
        }
    }
    if let Some(runtime) = params.runtime {
        agent.runtime = runtime;
    }
    if params.codex_account_id.is_some() || !agent.runtime.capabilities().isolated_account() {
        agent.codex_account_id = codex_accounts::binding(state, agent.runtime, params.codex_account_id).await?;
    }
    if let Some(model) = params.model {
        let model = model.trim().to_string();
        if model.is_empty() {
            return Err(invalid_params("模型不能为空"));
        }
        agent.model = model;
    }
    if let Some(raw_effort) = params.reasoning_effort {
        let normalized = crate::conversation_target::normalize_effort(Some(&raw_effort));
        if let Some(ref eff) = normalized {
            agent.effort = crate::conversation_target::effort_bucket(eff, agent.effort);
        }
        agent.reasoning_effort = normalized;
    }
    if let Some(effort) = params.effort {
        agent.effort = effort;
        if agent
            .reasoning_effort
            .as_deref()
            .is_none_or(|re| crate::conversation_target::effort_bucket(re, effort) != effort)
        {
            agent.reasoning_effort = Some(effort.as_str().to_string());
        }
    }
    if let Some(reviewer) = params.approval_reviewer {
        if !agent.runtime.capabilities().native_turn_options()
            && reviewer == ApprovalReviewer::AutoReview
        {
            return Err(invalid_params("自动审查仅适用于 Codex"));
        }
        agent.approval_reviewer = reviewer;
    }
    if !agent.runtime.capabilities().native_turn_options() {
        agent.approval_reviewer = ApprovalReviewer::User;
    }
    if let Some(mode) = params.antigravity_permission_mode {
        if agent.runtime.capabilities().permission_preset != PermissionPreset::Antigravity {
            return Err(invalid_params("此默认权限模式仅适用于 Antigravity"));
        }
        agent.antigravity_permission_mode = Some(mode);
    } else if agent.runtime.capabilities().permission_preset != PermissionPreset::Antigravity {
        agent.antigravity_permission_mode = None;
    }
    if let Some(mode) = params.dsh_permission_mode {
        if agent.runtime.capabilities().permission_preset != PermissionPreset::Dsh {
            return Err(invalid_params("此默认权限模式仅适用于 DeepSeek Harness"));
        }
        agent.dsh_permission_mode = Some(mode);
    } else if agent.runtime.capabilities().permission_preset != PermissionPreset::Dsh {
        agent.dsh_permission_mode = None;
    }
    if let Some(system_prompt) = params.system_prompt {
        agent.system_prompt = system_prompt;
    }
    if let Some(isolation) = params.skill_isolation {
        agent.skill_isolation = isolation;
    }
    if let Some(inherit_global_memory) = params.inherit_global_memory {
        agent.inherit_global_memory = inherit_global_memory;
    }
    if let Some(skills) = params.skills {
        agent.skills = skills;
    }
    if let Some(permissions) = params.permissions {
        agent.permissions = permissions;
    }
    agent.updated_at = Utc::now();
    state.store.save_agent(&agent).await.map_err(internal)?;
    state.broadcast(ServerEvent::AgentUpserted {
        agent: agent.clone(),
    });
    to_value(agent)
}

async fn handle_agent_delete(state: &AppState, params: Option<Value>) -> Result<Value, RpcError> {
    let params: DeleteAgentParams = parse(params)?;
    let agent = state
        .store
        .get_agent(&params.agent_id)
        .await
        .map_err(internal)?
        .ok_or_else(|| not_found("Agent 不存在"))?;
    let sessions = state.store.list_sessions().await.map_err(internal)?;
    let agent_sessions: Vec<_> = sessions
        .into_iter()
        .filter(|session| session.agent_id == agent.id)
        .collect();
    if agent_sessions
        .iter()
        .any(|session| session.status != SessionStatus::Archived)
    {
        return Err(conflict("这个 Agent 还有未归档会话，先归档后再删除"));
    }
    let groups = state.store.list_groups().await.map_err(internal)?;
    if groups.iter().any(|group| group.lead_agent_id == agent.id) {
        return Err(conflict("这个 Agent 还是小组组长，先更换组长"));
    }
    for session in &agent_sessions {
        let _ = state.runtime_manager.stop(&session.id).await;
    }
    for session in &agent_sessions {
        cleanup_session_worktree(state, session).await?;
    }
    for session in &agent_sessions {
        state
            .store
            .delete_session(&session.id)
            .await
            .map_err(internal)?;
    }
    for membership in state.store.list_memberships().await.map_err(internal)? {
        if membership.agent_id == agent.id {
            state
                .store
                .delete_membership(&membership.id)
                .await
                .map_err(internal)?;
        }
    }
    state
        .store
        .delete_agent(&agent.id)
        .await
        .map_err(internal)?;
    agenta_core::memory::delete_for_scope(&state.store, MemoryScope::Agent, &agent.id)
        .await
        .map_err(internal)?;
    for mut todo in state.store.list_todos().await.map_err(internal)? {
        if todo.assignee_agent_id.as_deref() == Some(agent.id.as_str()) {
            todo.assignee_agent_id = None;
            todo.assignee_is_explicit = false;
            todo.updated_at = Utc::now();
            state.store.save_todo(&todo).await.map_err(internal)?;
        }
    }
    agenta_core::routines::clear_agent(&state.store, &agent.id)
        .await
        .map_err(internal)?;
    let mut settings = state
        .store
        .settings(&state.home.to_string_lossy())
        .await
        .map_err(internal)?;
    let clear_default = settings.default_agent_id.as_deref() == Some(agent.id.as_str());
    let clear_router = settings.router_agent_id.as_deref() == Some(agent.id.as_str());
    if clear_default {
        settings.default_agent_id = None;
    }
    if clear_router {
        settings.router_agent_id = None;
    }
    if clear_default || clear_router {
        state
            .store
            .save_settings(&settings)
            .await
            .map_err(internal)?;
    }
    if let Some(mut router) = state.store.router().await.map_err(internal)? {
        if router.agent_id == agent.id {
            let remaining_agents = state.store.list_agents().await.map_err(internal)?;
            router.agent_id = settings
                .default_agent_id
                .clone()
                .filter(|id| remaining_agents.iter().any(|a| a.id == *id))
                .or_else(|| remaining_agents.first().map(|a| a.id.clone()))
                .unwrap_or_default();
            state.store.save_router(&router).await.map_err(internal)?;
        }
    }
    state.refresh_sources().await.map_err(internal)?;
    let bootstrap = state.bootstrap().await.map_err(internal)?;
    state.broadcast(ServerEvent::Bootstrap {
        bootstrap: bootstrap.clone(),
    });
    to_value(bootstrap)
}

async fn handle_group_create(state: &AppState, params: Option<Value>) -> Result<Value, RpcError> {
    let params: CreateGroupParams = parse(params)?;
    let name = params.name.trim().to_string();
    if name.is_empty() {
        return Err(invalid_params("小组名称不能为空"));
    }
    let allowed_workspace_ids = params.allowed_workspace_ids.unwrap_or_default();
    let member_inputs = params.members.unwrap_or_default();
    let legacy_member_ids = params.member_ids.unwrap_or_default();
    let mut ref_member_ids: Vec<String> = member_inputs
        .iter()
        .map(|member| member.agent_id.clone())
        .collect();
    ref_member_ids.extend(legacy_member_ids.iter().cloned());
    validate_group_refs(
        state,
        &params.lead_agent_id,
        &ref_member_ids,
        &allowed_workspace_ids,
    )
    .await?;
    let now = Utc::now();
    let rules = params
        .rules
        .map(|items| {
            items
                .into_iter()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
        })
        .unwrap_or_else(|| vec!["组长负责拆解、派活和验收。".to_string()]);
    let restrict_workspaces = !allowed_workspace_ids.is_empty();
    let group = Group {
        id: new_id(),
        name,
        emoji: params.emoji.unwrap_or_else(|| "👥".to_string()),
        color: "#bf5af2".to_string(),
        description: params.description.unwrap_or_default(),
        lead_agent_id: params.lead_agent_id.clone(),
        granted_skills: params.granted_skills.unwrap_or_default(),
        allowed_workspace_ids,
        restrict_workspaces,
        permissions: params.permissions.unwrap_or_default(),
        rules,
        created_at: now,
        updated_at: now,
    };
    state.store.save_group(&group).await.map_err(internal)?;
    let lead_from_members = member_inputs
        .iter()
        .find(|member| member.agent_id == params.lead_agent_id);
    let lead_duty = params
        .lead_duty
        .as_deref()
        .or_else(|| lead_from_members.and_then(|member| member.duty.as_deref()))
        .map(str::trim)
        .unwrap_or("组长：拆解、执行、验收")
        .to_string();
    let lead_extra_skills = params
        .lead_extra_skills
        .or_else(|| lead_from_members.and_then(|member| member.extra_skills.clone()))
        .unwrap_or_default();
    let lead = Membership {
        id: new_id(),
        agent_id: params.lead_agent_id.clone(),
        group_id: group.id.clone(),
        role: MembershipRole::Lead,
        duty: lead_duty,
        extra_skills: lead_extra_skills,
    };
    state.store.save_membership(&lead).await.map_err(internal)?;
    let mut seen = HashSet::new();
    for member in member_inputs {
        if member.agent_id == params.lead_agent_id || !seen.insert(member.agent_id.clone()) {
            continue;
        }
        let mut membership = default_group_member(member.agent_id, &group.id);
        if let Some(duty) = member.duty.as_deref().map(str::trim) {
            membership.duty = duty.to_string();
        }
        if let Some(extra_skills) = member.extra_skills {
            membership.extra_skills = extra_skills;
        }
        state
            .store
            .save_membership(&membership)
            .await
            .map_err(internal)?;
    }
    for member_id in legacy_member_ids {
        if member_id == params.lead_agent_id || !seen.insert(member_id.clone()) {
            continue;
        }
        let membership = default_group_member(member_id, &group.id);
        state
            .store
            .save_membership(&membership)
            .await
            .map_err(internal)?;
    }
    let bootstrap = state.bootstrap().await.map_err(internal)?;
    state.broadcast(ServerEvent::Bootstrap { bootstrap });
    to_value(group)
}

async fn handle_group_update(state: &AppState, params: Option<Value>) -> Result<Value, RpcError> {
    let params: UpdateGroupParams = parse(params)?;
    if let Some(lead) = params.lead_agent_id.as_deref() {
        validate_group_refs(state, lead, &[], &[]).await?;
    }
    if let Some(members) = params.members.as_deref() {
        let ids: Vec<String> = members.iter().map(|m| m.agent_id.clone()).collect();
        validate_group_refs(state, "", &ids, &[]).await?;
    }
    if let Some(members) = params.member_ids.as_deref() {
        validate_group_refs(state, "", members, &[]).await?;
    }
    if let Some(workspaces) = params.allowed_workspace_ids.as_deref() {
        validate_group_refs(state, "", &[], workspaces).await?;
    }
    let mut group = state
        .store
        .get_group(&params.group_id)
        .await
        .map_err(internal)?
        .ok_or_else(|| not_found("小组不存在"))?;
    if let Some(name) = params.name {
        let name = name.trim().to_string();
        if name.is_empty() {
            return Err(invalid_params("小组名称不能为空"));
        }
        group.name = name;
    }
    if let Some(emoji) = params.emoji {
        group.emoji = emoji;
    }
    if let Some(description) = params.description {
        group.description = description;
    }
    if let Some(granted_skills) = params.granted_skills {
        group.granted_skills = granted_skills;
    }
    if let Some(allowed_workspace_ids) = params.allowed_workspace_ids {
        group.restrict_workspaces = !allowed_workspace_ids.is_empty();
        group.allowed_workspace_ids = allowed_workspace_ids;
    }
    if let Some(permissions) = params.permissions {
        group.permissions = permissions;
    }
    if let Some(rules) = params.rules {
        group.rules = rules
            .into_iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
    }
    let old_lead_id = group.lead_agent_id.clone();
    if let Some(lead_agent_id) = params.lead_agent_id {
        if state
            .store
            .get_agent(&lead_agent_id)
            .await
            .map_err(internal)?
            .is_none()
        {
            return Err(not_found("组长 Agent 不存在"));
        }
        group.lead_agent_id = lead_agent_id;
    }
    group.updated_at = Utc::now();
    state.store.save_group(&group).await.map_err(internal)?;

    let mut memberships = state.store.list_memberships().await.map_err(internal)?;
    memberships.retain(|membership| membership.group_id == group.id);
    if group.lead_agent_id != old_lead_id {
        for membership in memberships
            .iter_mut()
            .filter(|membership| membership.agent_id == old_lead_id)
        {
            membership.role = MembershipRole::Member;
            if membership.duty.trim().is_empty() || membership.duty == "组长：拆解、执行、验收"
            {
                membership.duty = "成员".to_string();
            }
            state
                .store
                .save_membership(membership)
                .await
                .map_err(internal)?;
        }
        if let Some(membership) = memberships
            .iter_mut()
            .find(|membership| membership.agent_id == group.lead_agent_id)
        {
            membership.role = MembershipRole::Lead;
            if membership.duty.trim().is_empty() || membership.duty == "成员" {
                membership.duty = "组长：拆解、执行、验收".to_string();
            }
            state
                .store
                .save_membership(membership)
                .await
                .map_err(internal)?;
        } else {
            let lead = Membership {
                id: new_id(),
                agent_id: group.lead_agent_id.clone(),
                group_id: group.id.clone(),
                role: MembershipRole::Lead,
                duty: "组长：拆解、执行、验收".to_string(),
                extra_skills: Vec::new(),
            };
            state.store.save_membership(&lead).await.map_err(internal)?;
            memberships.push(lead);
        }
    }
    if params.lead_duty.is_some() || params.lead_extra_skills.is_some() {
        let mut current = state.store.list_memberships().await.map_err(internal)?;
        if let Some(lead_membership) = current
            .iter_mut()
            .find(|m| m.group_id == group.id && m.agent_id == group.lead_agent_id)
        {
            if let Some(duty) = params.lead_duty.as_deref() {
                lead_membership.duty = duty.trim().to_string();
            }
            if let Some(extra_skills) = params.lead_extra_skills.as_ref() {
                lead_membership.extra_skills = extra_skills.clone();
            }
            state
                .store
                .save_membership(lead_membership)
                .await
                .map_err(internal)?;
        }
    }
    if let Some(member_inputs) = params.members {
        let mut seen = HashSet::new();
        let mut non_lead = Vec::new();
        let mut lead_input = None;
        for member in member_inputs {
            if member.agent_id == group.lead_agent_id {
                lead_input = Some(member);
                continue;
            }
            if seen.insert(member.agent_id.clone()) {
                non_lead.push(member);
            }
        }
        let mut current = state.store.list_memberships().await.map_err(internal)?;
        current.retain(|membership| membership.group_id == group.id);
        if let Some(lead_override) = lead_input {
            if params.lead_duty.is_none() || params.lead_extra_skills.is_none() {
                if let Some(lead_m) = current
                    .iter_mut()
                    .find(|m| m.agent_id == group.lead_agent_id)
                {
                    if params.lead_duty.is_none() {
                        if let Some(duty) = lead_override.duty.as_deref() {
                            lead_m.duty = duty.trim().to_string();
                        }
                    }
                    if params.lead_extra_skills.is_none() {
                        if let Some(extra) = lead_override.extra_skills {
                            lead_m.extra_skills = extra;
                        }
                    }
                    state
                        .store
                        .save_membership(lead_m)
                        .await
                        .map_err(internal)?;
                }
            }
        }
        let wanted_ids: HashSet<String> = non_lead.iter().map(|m| m.agent_id.clone()).collect();
        for membership in current
            .iter()
            .filter(|membership| membership.role == MembershipRole::Member)
        {
            if !wanted_ids.contains(&membership.agent_id) {
                state
                    .store
                    .delete_membership(&membership.id)
                    .await
                    .map_err(internal)?;
            }
        }
        for input in non_lead {
            if let Some(mut existing) = current
                .iter()
                .find(|m| m.agent_id == input.agent_id)
                .cloned()
            {
                let mut changed = false;
                if let Some(duty) = input.duty {
                    existing.duty = duty.trim().to_string();
                    changed = true;
                }
                if let Some(extra) = input.extra_skills {
                    existing.extra_skills = extra;
                    changed = true;
                }
                if changed {
                    state
                        .store
                        .save_membership(&existing)
                        .await
                        .map_err(internal)?;
                }
            } else {
                let mut membership = default_group_member(input.agent_id, &group.id);
                if let Some(duty) = input.duty.as_deref().map(str::trim) {
                    membership.duty = duty.to_string();
                }
                if let Some(extra) = input.extra_skills {
                    membership.extra_skills = extra;
                }
                state
                    .store
                    .save_membership(&membership)
                    .await
                    .map_err(internal)?;
            }
        }
    } else if let Some(member_ids) = params.member_ids {
        let mut seen = HashSet::new();
        let member_ids: Vec<String> = member_ids
            .into_iter()
            .filter(|agent_id| agent_id != &group.lead_agent_id && seen.insert(agent_id.clone()))
            .collect();
        let mut current = state.store.list_memberships().await.map_err(internal)?;
        current.retain(|membership| membership.group_id == group.id);
        for membership in current
            .iter()
            .filter(|membership| membership.role == MembershipRole::Member)
        {
            if !member_ids.contains(&membership.agent_id) {
                state
                    .store
                    .delete_membership(&membership.id)
                    .await
                    .map_err(internal)?;
            }
        }
        let existing: Vec<String> = current
            .iter()
            .map(|membership| membership.agent_id.clone())
            .collect();
        for agent_id in member_ids {
            if !existing.contains(&agent_id) {
                let membership = default_group_member(agent_id, &group.id);
                state
                    .store
                    .save_membership(&membership)
                    .await
                    .map_err(internal)?;
            }
        }
    }
    let bootstrap = state.bootstrap().await.map_err(internal)?;
    state.broadcast(ServerEvent::Bootstrap {
        bootstrap: bootstrap.clone(),
    });
    to_value(group)
}

async fn handle_membership_update(
    state: &AppState,
    params: Option<Value>,
) -> Result<Value, RpcError> {
    let params: UpdateMembershipParams = parse(params)?;
    let mut membership = state
        .store
        .list_memberships()
        .await
        .map_err(internal)?
        .into_iter()
        .find(|m| m.id == params.membership_id)
        .ok_or_else(|| not_found("成员关系不存在"))?;
    if let Some(duty) = params.duty {
        membership.duty = duty.trim().to_string();
    }
    if let Some(extra_skills) = params.extra_skills {
        membership.extra_skills = extra_skills;
    }
    state
        .store
        .save_membership(&membership)
        .await
        .map_err(internal)?;
    let bootstrap = state.bootstrap().await.map_err(internal)?;
    state.broadcast(ServerEvent::Bootstrap { bootstrap });
    to_value(membership)
}

async fn handle_group_delete(state: &AppState, params: Option<Value>) -> Result<Value, RpcError> {
    let params: DeleteGroupParams = parse(params)?;
    let group = state
        .store
        .get_group(&params.group_id)
        .await
        .map_err(internal)?
        .ok_or_else(|| not_found("小组不存在"))?;
    let sessions = state.store.list_sessions().await.map_err(internal)?;
    let group_sessions: Vec<_> = sessions
        .into_iter()
        .filter(|session| session.group_id.as_deref() == Some(group.id.as_str()))
        .collect();
    if group_sessions
        .iter()
        .any(|session| session.status != SessionStatus::Archived)
    {
        return Err(conflict("这个小组还有未归档会话，先归档后再删除"));
    }
    for mut session in group_sessions {
        session.group_id = None;
        session.membership_id = None;
        session.updated_at = Utc::now();
        state.store.save_session(&session).await.map_err(internal)?;
    }
    for membership in state.store.list_memberships().await.map_err(internal)? {
        if membership.group_id == group.id {
            state
                .store
                .delete_membership(&membership.id)
                .await
                .map_err(internal)?;
        }
    }
    for workspace in state.store.list_workspaces().await.map_err(internal)? {
        if workspace.default_group_id.as_deref() == Some(group.id.as_str()) {
            state
                .store
                .set_workspace_default_group(&workspace.id, None)
                .await
                .map_err(internal)?;
        }
    }
    state
        .store
        .delete_group(&group.id)
        .await
        .map_err(internal)?;
    if let Some(mut router) = state.store.router().await.map_err(internal)? {
        let before = router.rules.len();
        router.rules.retain(|rule| rule.group_id != group.id);
        if router.rules.len() != before {
            state.store.save_router(&router).await.map_err(internal)?;
        }
    }
    let mut bots_changed = false;
    for mut agent in state.store.list_agents().await.map_err(internal)? {
        let points_to_group = agent
            .bot
            .as_ref()
            .is_some_and(|bot| bot.group_id.as_deref() == Some(group.id.as_str()));
        if points_to_group {
            if let Some(ref mut bot) = agent.bot {
                bot.group_id = None;
                if bot.route_to == BotRoute::Group {
                    bot.route_to = BotRoute::Self_;
                }
            }
            agent.updated_at = Utc::now();
            state.store.save_agent(&agent).await.map_err(internal)?;
            bots_changed = true;
        }
    }
    if bots_changed {
        state.refresh_sources().await.map_err(internal)?;
    }
    agenta_core::routines::clear_group(&state.store, &group.id)
        .await
        .map_err(internal)?;
    agenta_core::memory::delete_for_scope(&state.store, MemoryScope::Group, &group.id)
        .await
        .map_err(internal)?;
    for mut todo in state.store.list_todos().await.map_err(internal)? {
        if todo.group_id.as_deref() == Some(group.id.as_str()) {
            todo.group_id = None;
            todo.updated_at = Utc::now();
            state.store.save_todo(&todo).await.map_err(internal)?;
        }
    }
    let mut settings = state
        .store
        .settings(&state.home.to_string_lossy())
        .await
        .map_err(internal)?;
    if settings.default_group_id.as_deref() == Some(group.id.as_str()) {
        settings.default_group_id = None;
        state
            .store
            .save_settings(&settings)
            .await
            .map_err(internal)?;
    }
    let bootstrap = state.bootstrap().await.map_err(internal)?;
    state.broadcast(ServerEvent::Bootstrap {
        bootstrap: bootstrap.clone(),
    });
    to_value(bootstrap)
}

pub(crate) fn message_uploads(
    text: &str,
    attachments: Option<Vec<UploadAttachment>>,
) -> Result<Vec<attachments::DecodedAttachment>, RpcError> {
    let uploads = attachments::decode(attachments.unwrap_or_default()).map_err(invalid_params)?;
    if text.trim().is_empty() && uploads.is_empty() {
        return Err(invalid_params("请输入消息或添加附件"));
    }
    Ok(uploads)
}

pub(crate) fn parse<T: DeserializeOwned>(params: Option<Value>) -> Result<T, RpcError> {
    let value = params.unwrap_or_else(|| json!({}));
    serde_json::from_value(value).map_err(|error| invalid_params(error.to_string()))
}

fn create_request(
    id: Option<Id>,
    params: &impl serde::Serialize,
) -> Result<Option<CreateRequest>, RpcError> {
    let Some(id) = id else { return Ok(None) };
    if id.trim().is_empty() || id.len() > 128 {
        return Err(invalid_params("创建请求 ID 必须为 1 到 128 字节"));
    }
    let encoded = serde_json::to_vec(params).map_err(internal)?;
    let fingerprint = format!("{:x}", Sha256::digest(encoded));
    Ok(Some(CreateRequest { id, fingerprint }))
}

async fn replay_create<T: DeserializeOwned>(
    state: &AppState,
    kind: &str,
    request: &CreateRequest,
) -> Result<Option<T>, RpcError> {
    state
        .store
        .replay_create(kind, request)
        .await
        .map_err(|error| match error.downcast_ref::<CreateReplayError>() {
            Some(CreateReplayError::Conflict) => conflict(error),
            Some(CreateReplayError::Missing) => not_found(error),
            None => internal(error),
        })
}

async fn created_object<T: DeserializeOwned>(
    state: &AppState,
    kind: &str,
    request: &CreateRequest,
) -> Result<T, RpcError> {
    replay_create(state, kind, request)
        .await?
        .ok_or_else(|| not_found(CreateReplayError::Missing))
}

fn parse_or_default<T: DeserializeOwned + Default>(params: Option<Value>) -> Result<T, RpcError> {
    match params {
        Some(Value::Null) | None => Ok(T::default()),
        Some(value) => {
            serde_json::from_value(value).map_err(|error| invalid_params(error.to_string()))
        }
    }
}

pub(crate) fn to_value<T: serde::Serialize>(value: T) -> Result<Value, RpcError> {
    serde_json::to_value(value).map_err(internal)
}

fn default_group_member(agent_id: Id, group_id: &str) -> Membership {
    Membership {
        id: new_id(),
        agent_id,
        group_id: group_id.to_string(),
        role: MembershipRole::Member,
        duty: "成员".to_string(),
        extra_skills: Vec::new(),
    }
}

async fn validate_group_refs(
    state: &AppState,
    lead: &str,
    members: &[String],
    workspace_ids: &[String],
) -> Result<(), RpcError> {
    let agents = state.store.list_agents().await.map_err(internal)?;
    if !lead.is_empty() && !agents.iter().any(|agent| agent.id == lead) {
        return Err(not_found("组长 Agent 不存在"));
    }
    for member in members {
        if !agents.iter().any(|agent| agent.id == *member) {
            return Err(not_found(format!("成员 Agent 不存在：{member}")));
        }
    }
    if !workspace_ids.is_empty() {
        let workspaces = state.store.list_workspaces().await.map_err(internal)?;
        for id in workspace_ids {
            if !workspaces.iter().any(|workspace| workspace.id == *id) {
                return Err(not_found(format!("仓库不存在：{id}")));
            }
        }
    }
    Ok(())
}

pub(crate) fn invalid_params(message: impl ToString) -> RpcError {
    RpcError {
        code: -32602,
        message: message.to_string(),
        data: None,
    }
}

pub(crate) fn not_found(message: impl ToString) -> RpcError {
    RpcError {
        code: -32004,
        message: message.to_string(),
        data: None,
    }
}

pub(crate) fn conflict(message: impl ToString) -> RpcError {
    RpcError {
        code: -32009,
        message: message.to_string(),
        data: None,
    }
}

pub(crate) fn internal(error: impl std::fmt::Display) -> RpcError {
    RpcError {
        code: -32000,
        message: error.to_string(),
        data: None,
    }
}
