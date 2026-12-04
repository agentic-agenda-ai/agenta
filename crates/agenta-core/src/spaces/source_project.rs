use super::{Access, Space, KIND};
use crate::Store;
use agenta_protocol::{
    LarkProjectAgentOption, LarkProjectOption, LarkProjectTarget, SpaceAgent, SpaceOperation,
    SpaceProject, SpaceRunStatus, SpaceSnapshot, SpaceTodoStatus,
};
use anyhow::{Context, Result};
use chrono::Utc;
use sqlx::SqliteConnection;

fn available(project: &SpaceProject, snapshot: &SpaceSnapshot, agent: &SpaceAgent) -> bool {
    agent.active
        && agent.online
        && agent
            .project_id
            .as_deref()
            .unwrap_or(&snapshot.default_project_id)
            == project.id
        && project.agent_ids.contains(&agent.id)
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
        for project in snapshot.projects.iter().filter(|project| !project.archived) {
            let agents = snapshot
                .agents
                .iter()
                .filter(|agent| available(project, &snapshot, agent))
                .map(|agent| LarkProjectAgentOption {
                    id: agent.id.clone(),
                    name: agent.name.clone(),
                })
                .collect();
            options.push(LarkProjectOption {
                project_id: project.id.clone(),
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

// The source owns the transaction containing the receipt, topic and outbox.
// Use the Hub's owner operations and guarded queue on that same connection.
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
    let Some(project) = snapshot
        .projects
        .iter()
        .find(|project| project.id == target.project_id && !project.archived)
    else {
        return Ok(None);
    };
    let agent = target.agent_id.as_ref().filter(|id| {
        start
            && snapshot
                .agents
                .iter()
                .any(|agent| &agent.id == *id && available(project, &snapshot, agent))
    });

    space.expire_runs(conn, now).await?;
    let index = space.todos.len();
    space
        .apply(
            conn,
            &owner,
            SpaceOperation::TodoCreate {
                title: title.to_owned(),
                description: description.to_owned(),
                done_when: if start {
                    "完成任务正文中的要求并回报结果".into()
                } else {
                    String::new()
                },
                project_id: Some(project.id.clone()),
                parent_id: None,
            },
            now,
        )
        .await?;
    let todo = space
        .todos
        .get(index)
        .filter(|todo| todo.project_id.as_ref() == Some(&project.id))
        .context("协作 Todo 项目归属不一致")?;
    let todo_id = todo.id.clone();
    if let Some(agent) = agent {
        space
            .enqueue(
                conn,
                &owner.id,
                &todo_id,
                todo.version,
                None,
                agent.clone(),
                now,
            )
            .await?;
    }
    space.save(conn).await?;
    Ok(Some(SharedCapture {
        todo_id,
        dispatched: agent.is_some(),
    }))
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
    if !snapshot
        .projects
        .iter()
        .any(|project| project.id == target.project_id)
    {
        return Ok(None);
    }
    let Some(todo) = snapshot
        .todos
        .iter()
        .find(|todo| todo.id == todo_id && todo.project_id.as_ref() == Some(&target.project_id))
    else {
        return Ok(None);
    };
    let status = match todo.status {
        SpaceTodoStatus::Open => "待安排",
        SpaceTodoStatus::InProgress => {
            match snapshot
                .runs
                .iter()
                .rev()
                .find(|run| run.todo_id == todo.id)
            {
                Some(run)
                    if run.awaiting_start == Some(true) || run.status == SpaceRunStatus::Queued =>
                {
                    "待接单"
                }
                Some(run) if run.status == SpaceRunStatus::Failed => "执行失败",
                _ => "进行中",
            }
        }
        SpaceTodoStatus::InReview => "待验收",
        SpaceTodoStatus::Done => "已完成",
    };
    Ok(Some(format!(
        "「{}」· {status}\nAgenta → 协作空间 · Todo ID {}",
        todo.title, todo.id
    )))
}
