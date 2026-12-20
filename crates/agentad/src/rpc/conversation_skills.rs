use super::*;
use crate::conversation_provider::SessionScopeParams;
use agenta_runtime::skill_catalog;

pub(super) async fn lookup(
    state: &AppState,
    params: ConversationSkillsParams,
    name: Option<String>,
) -> Result<Value, RpcError> {
    let (agent, cwd) = if let Some(id) = params.session_id.as_deref() {
        let session = state
            .store
            .get_session(id)
            .await
            .map_err(internal)?
            .filter(|session| session.status != SessionStatus::Archived)
            .ok_or_else(|| not_found("会话不存在"))?;
        let mut agent =
            recovery_agent(&state.store, &session.agent_id, session.group_id.as_deref()).await?;
        agent.runtime = session.runtime;
        agent.codex_account_id = session.codex_account_id;
        (agent, session.worktree_path)
    } else {
        let scope = resolve_session_scope(
            state,
            SessionScopeParams {
                agent_id: Some(&params.agent_id),
                todo_id: params.todo_id.as_deref(),
                workspace_id: params.workspace_id.as_deref(),
                group_id: params.group_id.as_deref(),
                temporary_workspace: params.temporary_workspace,
                cwd: None,
            },
        )
        .await?;
        let mut agent = scope.agent;
        if let Some(runtime) = params.runtime_override {
            agent.runtime = runtime;
        }
        (agent, scope.workspace.map(|workspace| workspace.path))
    };
    let account = agent
        .codex_account_id
        .as_deref()
        .filter(|_| agent.runtime.capabilities().isolated_account());
    let source = codex_accounts::source_home(state, account).await?;
    let env = state.runtime_env_for(agent.runtime).await;
    tokio::task::spawn_blocking(move || {
        let cwd = cwd.as_deref().map(Path::new);
        match name {
            None => to_value(
                skill_catalog::for_conversation(&agent, &source, &env, cwd).map_err(internal)?,
            ),
            Some(name) => {
                let detail =
                    skill_catalog::detail_for_conversation(&agent, &source, &env, cwd, &name)
                        .map_err(|error| match error.kind() {
                            std::io::ErrorKind::InvalidInput => invalid_params("技能名称无效"),
                            _ => internal(error),
                        })?
                        .ok_or_else(|| not_found("当前会话中没有此技能"))?;
                to_value(detail)
            }
        }
    })
    .await
    .map_err(internal)?
}
