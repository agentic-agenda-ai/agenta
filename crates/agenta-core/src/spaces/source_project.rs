use super::{Access, Reply, Space, KIND};
use crate::Store;
use agenta_protocol::{
    LarkProjectAgentOption, LarkProjectOption, LarkProjectTarget, SpaceOperation, SpaceSnapshot,
};
use anyhow::{ensure, Context, Result};
use chrono::Utc;
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::{Acquire, SqliteConnection};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Project {
    id: String,
    name: String,
    agent_ids: Vec<String>,
    #[serde(default)]
    archived: bool,
}

fn projects(snapshot: &SpaceSnapshot) -> Result<Vec<Project>> {
    // Older Hubs have no explicit project routing. Never map a configured
    // project to the legacy space-wide Todo or execution group.
    match serde_json::to_value(snapshot)?.get("projects") {
        Some(value) => Ok(serde_json::from_value(value.clone())?),
        None => Ok(Vec::new()),
    }
}

fn can_dispatch(snapshot: &SpaceSnapshot, project: &Project, id: &str) -> bool {
    project.agent_ids.iter().any(|agent| agent == id)
        && snapshot.agents.iter().any(|agent| {
            agent.id == id
                && agent.active
                && agent.online
                && snapshot
                    .members
                    .iter()
                    .any(|member| member.id == agent.member_id && member.active)
        })
}

pub(crate) async fn options(conn: &mut SqliteConnection) -> Result<Vec<LarkProjectOption>> {
    let ids: Vec<String> =
        sqlx::query_scalar("SELECT id FROM entities WHERE kind=? ORDER BY rowid")
            .bind(KIND)
            .fetch_all(&mut *conn)
            .await?;
    let mut options = Vec::new();
    for id in ids {
        let Some(space): Option<Space> = Store::get_on(&mut *conn, KIND, &id).await? else {
            continue;
        };
        let Ok(owner) = space.authenticate(Access::Owner) else {
            continue;
        };
        let snapshot = space.snapshot(&owner, Utc::now());
        for project in projects(&snapshot)?
            .into_iter()
            .filter(|project| !project.archived)
        {
            let agents = snapshot
                .agents
                .iter()
                .filter(|agent| can_dispatch(&snapshot, &project, &agent.id))
                .map(|agent| LarkProjectAgentOption {
                    id: agent.id.clone(),
                    name: agent.name.clone(),
                })
                .collect();
            options.push(LarkProjectOption {
                project_id: project.id,
                space_id: Some(id.clone()),
                name: format!("{} / {}", snapshot.name, project.name),
                agents,
            });
        }
    }
    Ok(options)
}

pub struct SharedCapture {
    pub todo_id: String,
    pub dispatched: bool,
}

// The caller owns the source transaction (receipt, topic, outbox). Execute the
// same owner operations as RPC against the Hub, with its normal dispatch guard.
pub async fn capture_shared(
    conn: &mut SqliteConnection,
    target: &LarkProjectTarget,
    title: &str,
    description: &str,
    start: bool,
) -> Result<Option<SharedCapture>> {
    let Some(space_id) = target.space_id.as_deref() else {
        return Ok(None);
    };
    let Some(mut space): Option<Space> = Store::get_on(&mut *conn, KIND, space_id).await? else {
        return Ok(None);
    };
    let Ok(owner) = space.authenticate(Access::Owner) else {
        return Ok(None);
    };
    let now = Utc::now();
    let snapshot = space.snapshot(&owner, now);
    let Some(project) = projects(&snapshot)?
        .into_iter()
        .find(|project| project.id == target.project_id && !project.archived)
    else {
        return Ok(None);
    };
    let Ok(create) = operation(
        "space.todoCreate",
        json!({
            "projectId": project.id, "title": title, "description": description,
            "doneWhen": if start { "完成任务正文中的要求并回报结果" } else { "" },
        }),
    ) else {
        return Ok(None);
    };

    space.expire_runs(conn, now).await?;
    let Reply::Value(todo) = space.apply(conn, &owner, create, now).await? else {
        anyhow::bail!("协作空间未返回已创建的 Todo");
    };
    ensure!(
        todo["projectId"].as_str() == Some(&project.id),
        "协作 Todo 项目归属不一致"
    );
    let todo_id = todo["id"].as_str().context("协作 Todo 缺少 ID")?;
    let dispatch = target
        .agent_id
        .as_deref()
        .filter(|id| start && can_dispatch(&snapshot, &project, id))
        .and_then(|id| {
            operation(
                "space.todoDispatch",
                json!({
                    "todoId": todo_id, "version": todo["version"], "agentId": id,
                }),
            )
            .ok()
        });
    space.save(conn).await?;
    let dispatched = if let Some(dispatch) = dispatch {
        let mut attempt = conn.begin().await?;
        match space.apply(&mut attempt, &owner, dispatch, now).await {
            Ok(_) => {
                space.save(&mut attempt).await?;
                attempt.commit().await?;
                true
            }
            Err(error) if error.is::<sqlx::Error>() || error.is::<serde_json::Error>() => {
                return Err(error);
            }
            Err(_) => {
                attempt.rollback().await?;
                false
            }
        }
    } else {
        false
    };
    Ok(Some(SharedCapture {
        todo_id: todo_id.to_owned(),
        dispatched,
    }))
}

fn operation(method: &str, params: Value) -> serde_json::Result<SpaceOperation> {
    serde_json::from_value(json!({ "method": method, "params": params }))
}

pub async fn shared_topic_status(
    conn: &mut SqliteConnection,
    target: &LarkProjectTarget,
    todo_id: &str,
) -> Result<Option<String>> {
    let Some(space_id) = target.space_id.as_deref() else {
        return Ok(None);
    };
    let Some(space): Option<Space> = Store::get_on(&mut *conn, KIND, space_id).await? else {
        return Ok(None);
    };
    let Ok(owner) = space.authenticate(Access::Owner) else {
        return Ok(None);
    };
    let snapshot = space.snapshot(&owner, Utc::now());
    if !projects(&snapshot)?
        .iter()
        .any(|project| project.id == target.project_id && !project.archived)
    {
        return Ok(None);
    }
    let Some(todo) = snapshot.todos.iter().find(|todo| todo.id == todo_id) else {
        return Ok(None);
    };
    if serde_json::to_value(todo)?["projectId"].as_str() != Some(&target.project_id) {
        return Ok(None);
    }
    let status = match todo.status {
        agenta_protocol::SpaceTodoStatus::Open => "待安排",
        agenta_protocol::SpaceTodoStatus::InProgress => {
            match snapshot
                .runs
                .iter()
                .rev()
                .find(|run| run.todo_id == todo.id)
            {
                Some(run)
                    if run.awaiting_start == Some(true)
                        || run.status == agenta_protocol::SpaceRunStatus::Queued =>
                {
                    "待接单"
                }
                Some(run) if run.status == agenta_protocol::SpaceRunStatus::Failed => "执行失败",
                _ => "进行中",
            }
        }
        agenta_protocol::SpaceTodoStatus::InReview => "待验收",
        agenta_protocol::SpaceTodoStatus::Done => "已完成",
    };
    Ok(Some(format!(
        "「{}」· {status}\nAgenta → 协作空间 · Todo ID {}",
        todo.title, todo.id
    )))
}
