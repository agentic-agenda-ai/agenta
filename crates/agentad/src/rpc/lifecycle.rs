use super::*;
use agenta_core::store::lifecycle::{Action, Options, Target};

pub(super) async fn handle(
    state: &AppState,
    method: &str,
    params: Option<Value>,
) -> Result<Value, RpcError> {
    let action = match method {
        "agent.inspectRemoval" | "group.inspectRemoval" => Action::Inspect,
        "agent.delete" | "group.delete" => Action::Delete,
        _ => match params.as_ref().and_then(|p| p["archived"].as_bool()) {
            Some(true) => Action::Archive,
            Some(false) => Action::Restore,
            None => return Err(invalid_params("缺少 archived")),
        },
    };
    let mut options = Options::default();
    let id;
    let target = if method.starts_with("agent.") {
        let p: DeleteAgentParams = parse(params)?;
        id = p.agent_id;
        options.archive_idle_sessions = p.archive_idle_sessions.unwrap_or_default();
        options.replacements = p.replacement_lead_by_group.unwrap_or_default();
        (options.has_worker, options.active_worker) =
            crate::space_worker::agent_usage(state, &id).map_err(internal)?;
        Target::Agent(&id)
    } else {
        let p: DeleteGroupParams = parse(params)?;
        id = p.group_id;
        options.archive_idle_sessions = p.archive_idle_sessions.unwrap_or_default();
        Target::Group(&id)
    };
    if action != Action::Restore {
        for key in state.runtime_manager.live_session_ids().await {
            if state.runtime_manager.awaits_user_input(&key).await {
                options.awaiting_input.insert(key);
            }
        }
    }
    let impact = state
        .store
        .lifecycle(target, action, options)
        .await
        .map_err(|error| {
            if error.downcast_ref::<sqlx::Error>().is_some() {
                internal(error)
            } else {
                conflict(error)
            }
        })?;
    if action == Action::Inspect {
        return to_value(impact);
    }
    // Retire idle provider handles only after commit. Never delete a checkout,
    // transcript, attachment or checkpoint as part of configuration removal.
    for session in &impact.idle_sessions {
        state
            .runtime_manager
            .stop_for_history(&session.id)
            .await
            .map_err(internal)?;
    }
    if impact.has_space_worker && action == Action::Delete {
        if let Err(error) = crate::space_worker::forget_agent(state, &id) {
            tracing::warn!(%error, "failed to clear retired worker binding");
        }
    }
    if impact.has_bot
        || impact.linked_bots_count > 0
        || matches!(target, Target::Group(_)) && action == Action::Restore
    {
        state.refresh_sources().await.map_err(internal)?;
    }
    let bootstrap = state.bootstrap().await.map_err(internal)?;
    state.broadcast(ServerEvent::Bootstrap {
        bootstrap: bootstrap.clone(),
    });
    to_value(bootstrap)
}
