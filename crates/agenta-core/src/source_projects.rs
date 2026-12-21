//! Resolve a configured source destination without applying default-project routing.

use crate::{spaces::source_project as shared, Store};
use agenta_protocol::{
    Agent, BotRoute, Group, LarkProjectAgentOption, LarkProjectOption, LarkProjectTarget,
    Membership, Project, Workspace,
};
use anyhow::Result;
use sqlx::SqliteConnection;

async fn personal(conn: &mut SqliteConnection, id: &str) -> Result<Option<Project>> {
    let project: Option<Project> = Store::get_on(&mut *conn, "project", id).await?;
    let Some(project) = project.filter(|project| project.id == id && !project.archived) else {
        return Ok(None);
    };
    if let Some(id) = &project.workspace_id {
        if Store::get_on::<Workspace>(&mut *conn, "workspace", id)
            .await?
            .is_none()
        {
            return Ok(None);
        }
    }
    Ok(Some(project))
}

async fn personal_agents(
    conn: &mut SqliteConnection,
    project: &Project,
    bot_agent_id: &str,
    route: BotRoute,
    group_id: Option<&str>,
) -> Result<(Option<Group>, Vec<LarkProjectAgentOption>)> {
    let ids = match route {
        BotRoute::Group => group_id.or(project.default_group_id.as_deref()),
        BotRoute::Router => project.default_group_id.as_deref(),
        BotRoute::Self_ => None,
    };
    let group = match ids {
        Some(id) => Store::get_on::<Group>(&mut *conn, "group", id)
            .await?
            .filter(|group| !group.archived)
            .filter(|group| {
                project
                    .workspace_id
                    .as_deref()
                    .is_none_or(|id| group.allows_workspace(id))
            }),
        None => None,
    };
    let mut names = Vec::new();
    if let Some(group) = &group {
        let rows: Vec<String> = sqlx::query_scalar(
            "SELECT data FROM entities WHERE kind='membership' AND json_extract(data, '$.groupId')=?",
        )
        .bind(&group.id)
        .fetch_all(&mut *conn)
        .await?;
        let mut ids = vec![group.lead_agent_id.clone()];
        for row in rows {
            let member: Membership = serde_json::from_str(&row)?;
            if !ids.contains(&member.agent_id) {
                ids.push(member.agent_id);
            }
        }
        for id in ids {
            if let Some(agent) = Store::get_on::<Agent>(&mut *conn, "agent", &id).await?.filter(|a| !a.archived) {
                names.push(LarkProjectAgentOption {
                    id: agent.id,
                    name: agent.name,
                });
            }
        }
    } else if route == BotRoute::Self_ {
        if let Some(agent) = Store::get_on::<Agent>(conn, "agent", bot_agent_id).await?.filter(|a| !a.archived) {
            names.push(LarkProjectAgentOption {
                id: agent.id,
                name: agent.name,
            });
        }
    }
    Ok((group, names))
}

pub struct PersonalDestination {
    pub workspace_id: Option<String>,
    pub group_id: Option<String>,
    pub agent_id: Option<String>,
}

pub async fn resolve_personal(
    conn: &mut SqliteConnection,
    target: &LarkProjectTarget,
    bot_agent_id: &str,
    route: BotRoute,
    group_id: Option<&str>,
    start: bool,
) -> Result<Option<PersonalDestination>> {
    let Some(project) = personal(conn, &target.project_id).await? else {
        return Ok(None);
    };
    let mut destination = PersonalDestination {
        workspace_id: project.workspace_id.clone(),
        group_id: None,
        agent_id: None,
    };
    if start {
        let (group, agents) =
            personal_agents(conn, &project, bot_agent_id, route, group_id).await?;
        let target_id = target.agent_id.as_deref().or_else(|| {
            if route == BotRoute::Self_ {
                Some(bot_agent_id)
            } else {
                group.as_ref().map(|group| group.lead_agent_id.as_str())
            }
        });
        let Some(agent_id) = target_id.filter(|id| agents.iter().any(|agent| agent.id == *id))
        else {
            return Ok(None);
        };
        destination.group_id = group.as_ref().map(|group| group.id.clone());
        destination.agent_id = Some(agent_id.to_owned());
    }
    Ok(Some(destination))
}

pub async fn options(
    store: &Store,
    bot_agent_id: &str,
    route: BotRoute,
    group_id: Option<&str>,
) -> Result<Vec<LarkProjectOption>> {
    let projects = store.list_projects().await?;
    let mut conn = store.pool().acquire().await?;
    let mut options = Vec::new();
    for project in projects {
        if let Some(project) = personal(&mut conn, &project.id).await? {
            let (_, agents) =
                personal_agents(&mut conn, &project, bot_agent_id, route, group_id).await?;
            options.push(LarkProjectOption {
                project_id: project.id,
                space_id: None,
                name: project.name,
                agents,
            });
        }
    }
    options.extend(shared::options(&mut conn).await?);
    Ok(options)
}

pub use shared::{capture_shared, shared_topic_status, SharedCapture};
