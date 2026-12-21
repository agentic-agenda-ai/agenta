//! Isolate runtime and settings futures from the session dispatch stack.
//! The parent router acquires the mutation locks before forwarding requests.
use super::*;

pub(super) async fn dispatch(
    state: &AppState,
    method: &str,
    params: Option<Value>,
) -> Result<Value, RpcError> {
    match method {
        "codexAccount.add" => Box::pin(codex_accounts::add(state, parse(params)?)).await,
        "codexAccount.remove" => Box::pin(codex_accounts::remove(state, parse(params)?)).await,
        "runtime.refreshCodex" => Box::pin(codex_accounts::refresh(state, parse(params)?)).await,
        "runtime.detectOne" => {
            let p: RuntimeDetectOneParams = parse(params)?;
            let mut info = Box::pin(state.detect_one(p.runtime, p.account_id.as_deref())).await?;
            agenta_runtime::protocol_drift::decorate(std::slice::from_mut(&mut info));
            to_value(info)
        }
        "runtime.protocolDiagnostics" | "runtime.clearProtocolDiagnostics" => {
            let p: RuntimeModelsParams = parse(params)?;
            if method == "runtime.clearProtocolDiagnostics" {
                agenta_runtime::protocol_drift::clear(p.runtime);
            }
            to_value(agenta_runtime::protocol_drift::snapshot(p.runtime))
        }
        "runtime.checkUpdate" => {
            to_value(Box::pin(crate::runtime_update::check(state, parse(params)?)).await?)
        }
        "runtime.update" => {
            to_value(Box::pin(crate::runtime_update::start(state, parse(params)?)).await?)
        }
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
        "runtime.auth.login" => {
            to_value(Box::pin(state.runtime_auth.start(state, parse(params)?)).await?)
        }
        "runtime.auth.cancel" => to_value(state.runtime_auth.cancel(parse(params)?).await?),
        "runtime.auth.logout" => {
            to_value(Box::pin(state.runtime_auth.logout(state, parse(params)?)).await?)
        }
        "app.detectRuntimes" => {
            let mut runtimes = Box::pin(state.refresh_runtimes()).await;
            agenta_runtime::protocol_drift::decorate(&mut runtimes);
            to_value(runtimes)
        }
        "runtime.conversationCatalog" => {
            Box::pin(crate::conversation_provider::conversation_catalog(
                state,
                parse(params)?,
            ))
            .await
        }
        "runtime.conversationSkills" => {
            conversation_skills::lookup(state, parse(params)?, None).await
        }
        "runtime.conversationSkill" => {
            let params: ConversationSkillParams = parse(params)?;
            conversation_skills::lookup(state, params.scope, Some(params.name)).await
        }
        "settings.update" => {
            // Preserve absent fields for clients patching just one setting. Explicit null clears it.
            let fields = params
                .as_ref()
                .and_then(|p| p.get("runtimeConfig"))
                .cloned()
                .unwrap_or_default();
            let params: UpdateSettingsParams = parse(params)?;
            let mut settings = state
                .store
                .settings(&state.home.to_string_lossy())
                .await
                .map_err(internal)?;
            for id in [&params.default_agent_id, &params.router_agent_id]
                .into_iter()
                .flatten()
            {
                if state
                    .store
                    .get_agent(id)
                    .await
                    .map_err(internal)?
                    .is_some_and(|a| a.archived)
                {
                    return Err(conflict("不能将已归档 Agent 设为默认执行者或路由"));
                }
            }
            if let Some(id) = &params.default_group_id {
                if state
                    .store
                    .get_group(id)
                    .await
                    .map_err(internal)?
                    .is_some_and(|g| g.archived)
                {
                    return Err(conflict("不能将已归档小组设为默认小组"));
                }
            }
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
            let mut changed_runtimes = std::collections::BTreeSet::new();
            if let Some(patch) = params.runtime_config {
                let normalized = agenta_runtime::runtime_env::normalize_runtime_config_patch(patch)
                    .map_err(invalid_params)?;
                for (kind, cfg) in normalized {
                    // Changing a binary must never change credential selection.
                    changed_runtimes.insert(kind.clone());
                    let keys = &fields[&kind];
                    let saved = settings.runtime_config.entry(kind).or_default();
                    if keys.get("binaryPath").is_some() {
                        saved.binary_path = cfg.binary_path;
                    }
                    if keys.get("enabled").is_some() {
                        saved.enabled = cfg.enabled;
                    }
                    if keys.get("customModels").is_some() {
                        saved.custom_models = cfg.custom_models;
                    }
                    if keys.get("sensitiveEnvKeys").is_some() {
                        saved.sensitive_env_keys = cfg.sensitive_env_keys;
                    }
                    if saved.auth_method.as_deref() == Some("api-key")
                        && ((keys.get("anthropicBaseUrl").is_some()
                            && saved.anthropic_base_url != cfg.anthropic_base_url)
                            || (keys.get("configDir").is_some()
                                && saved.config_dir != cfg.config_dir))
                    {
                        return Err(invalid_params("请重新输入密钥并验证新网关"));
                    }
                    if keys.get("anthropicBaseUrl").is_some() {
                        saved.anthropic_base_url = cfg.anthropic_base_url;
                    }
                    if keys.get("configDir").is_some() {
                        saved.config_dir = cfg.config_dir;
                    }
                }
            }
            if let Some(patch) = params.runtime_env {
                let normalized = agenta_runtime::runtime_env::normalize_runtime_env_patch(patch)
                    .map_err(invalid_params)?;
                for (runtime, vars) in normalized {
                    changed_runtimes.insert(runtime.clone());
                    if vars.is_empty() {
                        settings.runtime_env.remove(&runtime);
                    } else {
                        settings.runtime_env.insert(runtime, vars);
                    }
                }
            }
            if let Some(limits) = params
                .background_limits
                .filter(|limits| settings.background_limits.as_ref() != Some(limits))
            {
                agenta_core::automation::validate_background_limits(&limits)
                    .map_err(invalid_params)?;
                settings.background_limits = Some(limits);
                state
                    .store
                    .save_settings_with_limit_change(&settings)
                    .await
                    .map_err(internal)?;
            } else {
                state
                    .store
                    .save_settings(&settings)
                    .await
                    .map_err(internal)?;
            }
            for name in changed_runtimes {
                if let Ok(kind) = name.parse() {
                    state.catalogs.forget(&state.home, kind).await;
                    let mut runtimes = state.runtimes.write().await;
                    if let Some(info) = runtimes.iter_mut().find(|info| info.kind == kind) {
                        info.permission_mode_option = None;
                        state.broadcast(ServerEvent::Runtimes {
                            runtimes: runtimes.clone(),
                        });
                    }
                }
            }
            state.broadcast(ServerEvent::SettingsUpdated {
                settings: settings.clone(),
            });
            to_value(settings)
        }
        "runtime.subscriptionQuotas" => {
            let params: RuntimeSubscriptionQuotasParams = parse_or_default(params)?;
            to_value(
                state
                    .subscription_quotas(params.runtime)
                    .await
                    .map_err(internal)?,
            )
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
                Some(id) => Some(
                    state
                        .store
                        .get_session(id)
                        .await
                        .map_err(internal)?
                        .ok_or_else(|| not_found("会话不存在"))?,
                ),
                None => None,
            };
            to_value(
                Box::pin(crate::conversation_provider::codex_permission_presets(
                    state,
                    session.as_ref(),
                    crate::conversation_provider::SessionScopeParams {
                        agent_id: params.agent_id.as_deref(),
                        group_id: params.group_id.as_deref(),
                        workspace_id: params.workspace_id.as_deref(),
                        temporary_workspace: Some(
                            params
                                .temporary_workspace
                                .unwrap_or(params.workspace_id.is_none()),
                        ),
                        ..Default::default()
                    },
                ))
                .await?,
            )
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
