use crate::{rpc, spaces, state::AppState};
use agenta_core::todo_copies;
use agenta_protocol::{PublishTodoCopyParams, RpcError, SpaceProject, SpaceTodo, TodoCopyFields};
use serde::Deserialize;
use serde_json::{json, Value};
use url::Url;
use uuid::Uuid;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ListParams {
    pub todo_id: String,
}

#[derive(Deserialize)]
struct CopySpace {
    name: String,
    #[serde(default)]
    projects: Vec<SpaceProject>,
}

pub(crate) async fn list(state: &AppState, todo_id: &str) -> Result<Value, RpcError> {
    require_source(state, todo_id).await?;
    rpc::to_value(
        todo_copies::list(&state.store, todo_id)
            .await
            .map_err(rpc::internal)?,
    )
}

async fn require_source(state: &AppState, id: &str) -> Result<(), RpcError> {
    state
        .store
        .get_todo(id)
        .await
        .map_err(rpc::internal)?
        .ok_or_else(|| rpc::not_found("原 Todo 不存在"))?;
    Ok(())
}

pub(crate) async fn publish(
    state: &AppState,
    mut params: PublishTodoCopyParams,
) -> Result<Value, RpcError> {
    params.space_id = Uuid::parse_str(&params.space_id)
        .map_err(|_| rpc::invalid_params("协作空间 ID 无效"))?
        .to_string();
    params.project_id = Uuid::parse_str(&params.project_id)
        .map_err(|_| rpc::invalid_params("共享项目 ID 无效"))?
        .to_string();
    require_source(state, &params.todo_id).await?;
    let previous = todo_copies::list(&state.store, &params.todo_id)
        .await
        .map_err(rpc::internal)?
        .into_iter()
        .find(|copy| copy.space_id == params.space_id && copy.project_id == params.project_id);
    let (space_name, project_name) = if let Some(copy) = previous {
        if copy.shared_todo_id.is_some() {
            return rpc::to_value(copy);
        }
        (copy.space_name, copy.project_name)
    } else {
        let value = spaces::desktop(
            state,
            "space.get",
            Some(json!({"spaceId": params.space_id})),
        )
        .await?;
        let snapshot: CopySpace = serde_json::from_value(value).map_err(rpc::internal)?;
        let project = snapshot
            .projects
            .into_iter()
            .find(|project| project.id == params.project_id && !project.archived)
            .ok_or_else(|| rpc::conflict("共享项目不存在或已归档"))?;
        (snapshot.name, project.name)
    };
    let description = shared_description(&params.fields)?;
    let record = todo_copies::reserve(&state.store, params, space_name, project_name)
        .await
        .map_err(rpc::conflict)?;
    if record.target.shared_todo_id.is_some() {
        return rpc::to_value(record.target);
    }
    let fields = record
        .target
        .pending_fields
        .as_ref()
        .ok_or_else(|| rpc::internal("发布记录缺少确认内容"))?;
    // The local source ID and its evidence never enter the Hub request.
    let reply = spaces::desktop(
        state,
        "space.todoCreateCopy",
        Some(json!({
            "spaceId": record.target.space_id,
            "projectId": record.target.project_id,
            "requestId": record.key,
            "title": fields.title,
            "description": description,
            "doneWhen": fields.done_when,
        })),
    )
    .await?;
    let shared: SpaceTodo = serde_json::from_value(reply).map_err(rpc::internal)?;
    if shared.project_id.as_deref() != Some(record.target.project_id.as_str())
        || Uuid::parse_str(&shared.id).is_err()
    {
        return Err(rpc::internal("共享副本与目标项目不匹配"));
    }
    rpc::to_value(
        todo_copies::finish(&state.store, &record, &shared.id)
            .await
            .map_err(rpc::internal)?,
    )
}

fn shared_description(fields: &TodoCopyFields) -> Result<String, RpcError> {
    if fields.title.trim().is_empty() {
        return Err(rpc::invalid_params("Todo 标题不能为空"));
    }
    let mut description = fields.description.clone();
    if fields.evidence_links.len() > 20 {
        return Err(rpc::invalid_params("最多可分享 20 条证据链接"));
    }
    if !fields.evidence_links.is_empty() {
        if !description.is_empty() {
            description.push_str("\n\n");
        }
        for link in &fields.evidence_links {
            let link = link.trim();
            let valid = !link.contains(char::is_whitespace)
                && Url::parse(link).is_ok_and(|url| {
                    matches!(url.scheme(), "http" | "https")
                        && url.host_str().is_some()
                        && url.username().is_empty()
                        && url.password().is_none()
                });
            if !valid {
                return Err(rpc::invalid_params("证据链接须为 HTTP 或 HTTPS 地址"));
            }
            description.push_str(link);
            description.push('\n');
        }
    }
    if fields.title.len() + fields.done_when.len() + description.len() > 48 * 1024 {
        return Err(rpc::invalid_params("共享副本内容过长"));
    }
    Ok(description)
}
