//! A preview is advisory. Mutations load the same graph again under BEGIN
//! IMMEDIATE, so no stale preview can authorize dropping a new reference.
use super::{Store, StoredTodo};
use agenta_protocol::*;
use anyhow::{ensure, Context, Result};
use chrono::Utc;
use serde::de::DeserializeOwned;
use sqlx::SqliteConnection;
use std::collections::{BTreeMap, HashSet};

#[derive(Clone, Copy)]
pub enum Target<'a> {
    Agent(&'a str),
    Group(&'a str),
}

#[derive(Clone, Copy, PartialEq)]
pub enum Action {
    Inspect,
    Archive,
    Restore,
    Delete,
}

#[derive(Default)]
pub struct Options {
    pub archive_idle_sessions: bool,
    pub replacements: BTreeMap<Id, Id>,
    pub awaiting_input: HashSet<Id>,
    pub has_worker: bool,
    pub active_worker: bool,
}

pub fn handover(group: &mut Group, members: &mut Vec<Membership>, new_lead: &str) {
    if !members.iter().any(|m| m.agent_id == new_lead) {
        members.push(crate::service::default_membership(new_lead, &group.id));
    }
    for member in members {
        if member.agent_id == new_lead {
            member.role = MembershipRole::Lead;
            if member.duty.trim().is_empty() || member.duty == "成员" {
                member.duty = "组长：拆解、执行、验收".into();
            }
        } else if member.role == MembershipRole::Lead {
            member.role = MembershipRole::Member;
            if member.duty.trim().is_empty() || member.duty == "组长：拆解、执行、验收" {
                member.duty = "成员".into();
            }
        }
    }
    group.lead_agent_id = new_lead.into();
    group.updated_at = Utc::now();
}

async fn entities<T: DeserializeOwned>(conn: &mut SqliteConnection, kind: &str) -> Result<Vec<T>> {
    let rows: Vec<String> =
        sqlx::query_scalar("SELECT data FROM entities WHERE kind=? ORDER BY updated_at DESC")
            .bind(kind)
            .fetch_all(conn)
            .await?;
    rows.into_iter()
        .map(|row| Ok(serde_json::from_str(&row)?))
        .collect()
}

async fn config<T: DeserializeOwned>(conn: &mut SqliteConnection, key: &str) -> Result<Option<T>> {
    let row: Option<String> = sqlx::query_scalar("SELECT value FROM kv WHERE key=?")
        .bind(key)
        .fetch_optional(conn)
        .await?;
    Ok(row.map(|v| serde_json::from_str(&v)).transpose()?)
}

pub fn busy(session: &Session) -> bool {
    matches!(
        session.status,
        SessionStatus::Starting | SessionStatus::Running | SessionStatus::WaitingApproval
    ) || session.turn_id.is_some()
        || session.pending_approval.is_some()
}

impl Store {
    pub async fn active_agent(&self, id: &str) -> Result<Option<Agent>> {
        Ok(self.get_agent(id).await?.filter(|item| !item.archived))
    }

    pub async fn active_group(&self, id: &str) -> Result<Option<Group>> {
        Ok(self.get_group(id).await?.filter(|item| !item.archived))
    }

    pub async fn active_agents(&self) -> Result<Vec<Agent>> {
        Ok(self
            .list_agents()
            .await?
            .into_iter()
            .filter(|item| !item.archived)
            .collect())
    }

    pub async fn active_groups(&self) -> Result<Vec<Group>> {
        Ok(self
            .list_groups()
            .await?
            .into_iter()
            .filter(|item| !item.archived)
            .collect())
    }

    pub async fn lifecycle(
        &self,
        target: Target<'_>,
        action: Action,
        options: Options,
    ) -> Result<RemovalImpact> {
        let mut tx = if action == Action::Inspect {
            self.pool.begin().await?
        } else {
            self.pool.begin_with("BEGIN IMMEDIATE").await?
        };
        let impact = lifecycle_on(&mut tx, target, action, options).await?;
        tx.commit().await?;
        Ok(impact)
    }
}

async fn lifecycle_on(
    conn: &mut SqliteConnection,
    target: Target<'_>,
    action: Action,
    options: Options,
) -> Result<RemovalImpact> {
    let (id, kind, routine_key, member_key) = match target {
        Target::Agent(id) => (id, "agent", "$.agentId", "$.agentId"),
        Target::Group(id) => (id, "group", "$.groupId", "$.groupId"),
    };
    let agent = matches!(target, Target::Agent(_));
    let agents: Vec<Agent> = entities(conn, "agent").await?;
    let groups: Vec<Group> = entities(conn, "group").await?;
    let owner = agents.iter().find(|a| agent && a.id == id);
    let team = groups.iter().find(|g| !agent && g.id == id);
    ensure!(
        owner.is_some() || team.is_some(),
        "配置不存在，请刷新后重试"
    );
    let available = |key: &str| agents.iter().any(|a| a.id == key && !a.archived);
    if action == Action::Restore {
        if let Some(group) = team {
            ensure!(available(&group.lead_agent_id), "请先恢复组长或更换组长");
        }
        set_archived(conn, kind, id, false).await?;
        return Ok(RemovalImpact {
            has_bot: owner.is_some_and(|a| a.bot.is_some()),
            ..Default::default()
        });
    }

    let mut settings: AppSettings = config(conn, "settings").await?.unwrap_or_default();
    let router: Option<RouterRole> = config(conn, "router").await?;
    let members: Vec<Membership> = entities(conn, "membership").await?;
    let mut impact = RemovalImpact {
        is_default_agent: agent && settings.default_agent_id.as_deref() == Some(id),
        is_default_group: !agent && settings.default_group_id.as_deref() == Some(id),
        is_router_agent: agent
            && (settings.router_agent_id.as_deref() == Some(id)
                || router.as_ref().is_some_and(|r| r.agent_id == id)),
        has_bot: owner.is_some_and(|a| a.bot.is_some()),
        has_space_worker: options.has_worker,
        active_worker: options.active_worker,
        ..Default::default()
    };
    if agent {
        for group in &groups {
            if group.lead_agent_id == id {
                impact.leading_groups.push(group.clone());
            } else if members
                .iter()
                .any(|m| m.group_id == group.id && m.agent_id == id)
            {
                impact.member_groups.push(group.clone());
            }
        }
    }
    // Filter before decoding. In particular, leave unrelated session payloads
    // out of the writer's transaction on large historical installations.
    let session_query = if agent {
        "SELECT data FROM entities WHERE kind='session' AND json_extract(data,'$.agentId')=? ORDER BY updated_at DESC"
    } else {
        "SELECT data FROM entities WHERE kind='session' AND json_extract(data,'$.groupId')=? ORDER BY updated_at DESC"
    };
    let sessions: Vec<Session> = sqlx::query_scalar::<_, String>(session_query)
        .bind(id)
        .fetch_all(&mut *conn)
        .await?
        .into_iter()
        .map(|row| serde_json::from_str(&row))
        .collect::<serde_json::Result<_>>()?;
    for session in &sessions {
        if busy(session) || options.awaiting_input.contains(&session.id) {
            impact.running_sessions.push(session.clone());
        } else if session.status != SessionStatus::Archived {
            impact.idle_sessions.push(session.clone());
        }
    }
    let todos: Vec<StoredTodo<Todo>> = entities(conn, "todo").await?;
    impact.active_todos = todos
        .into_iter()
        .map(StoredTodo::into_todo)
        .filter(|t| {
            t.status.is_open()
                && (if agent {
                    t.assignee_agent_id.as_deref()
                } else {
                    t.group_id.as_deref()
                }) == Some(id)
        })
        .collect();
    impact.linked_projects = entities::<Project>(conn, "project")
        .await?
        .into_iter()
        .filter(|p| {
            (if agent {
                p.default_agent_id.as_deref()
            } else {
                p.default_group_id.as_deref()
            }) == Some(id)
        })
        .collect();
    if !agent {
        impact.linked_workspaces = entities::<Workspace>(conn, "workspace")
            .await?
            .into_iter()
            .filter(|w| w.default_group_id.as_deref() == Some(id))
            .collect();
        impact.linked_bots_count = agents
            .iter()
            .filter(|a| a.bot.as_ref().and_then(|b| b.group_id.as_deref()) == Some(id))
            .count() as u32;
    }
    impact.memories_count =
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM memories WHERE scope=? AND scope_id=?")
            .bind(kind)
            .bind(id)
            .fetch_one(&mut *conn)
            .await? as u32;
    impact.linked_routines_count =
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM routines WHERE json_extract(data,?)=?")
            .bind(routine_key)
            .bind(id)
            .fetch_one(&mut *conn)
            .await? as u32;
    if action == Action::Inspect {
        return Ok(impact);
    }

    let delete = action == Action::Delete;
    ensure!(
        !options.active_worker,
        "协作空间 Worker 正在执行任务，请先等待任务结束"
    );
    ensure!(
        impact.running_sessions.is_empty(),
        "存在正在运行或等待操作的会话，请先结束这些会话"
    );
    ensure!(
        !delete || options.archive_idle_sessions || impact.idle_sessions.is_empty(),
        "请勾选归档静止会话后再删除"
    );
    for group in &mut impact.leading_groups {
        if group.archived && !delete {
            continue;
        }
        let next = options
            .replacements
            .get(&group.id)
            .with_context(|| format!("请先为「{}」选择继任组长", group.name))?;
        ensure!(
            next != id && available(next),
            "请选择其他未归档的 Agent 作为组长"
        );
        let mut roster: Vec<_> = members
            .iter()
            .filter(|m| m.group_id == group.id)
            .cloned()
            .collect();
        handover(group, &mut roster, next);
        Store::put_on(&mut *conn, "group", &group.id, group).await?;
        for m in roster {
            Store::put_on(&mut *conn, "membership", &m.id, &m).await?;
        }
    }
    for mut session in sessions {
        if let Some(a) = owner {
            session.agent_name_snapshot = Some(a.name.clone());
            session.agent_color_snapshot = Some(a.color.clone());
        }
        if let Some(g) = team {
            session.group_name_snapshot = Some(g.name.clone());
        }
        if delete {
            if !agent {
                session.group_id = None;
            }
            session.membership_id = None;
        }
        if options.archive_idle_sessions && session.status != SessionStatus::Archived {
            use crate::session_decider::{SessionCommand, SessionDecider};
            SessionDecider::apply(&mut session, SessionCommand::Archive)?;
        }
        if session.status == SessionStatus::Archived {
            crate::actions::retire_session_on(conn, &session.id).await?;
        }
        // No updated_at bump: configuration changes aren't new activity.
        sqlx::query("UPDATE entities SET data=? WHERE kind='session' AND id=?")
            .bind(serde_json::to_string(&session)?)
            .bind(&session.id)
            .execute(&mut *conn)
            .await?;
    }
    if impact.is_default_agent
        || impact.is_default_group
        || (agent && settings.router_agent_id.as_deref() == Some(id))
    {
        if impact.is_default_agent {
            settings.default_agent_id = None;
        }
        if impact.is_default_group {
            settings.default_group_id = None;
        }
        if agent && settings.router_agent_id.as_deref() == Some(id) {
            settings.router_agent_id = None;
        }
        Store::kv_set_on(&mut *conn, "settings", &serde_json::to_string(&settings)?).await?;
    }
    if let Some(mut router) = router {
        if agent && router.agent_id == id {
            router.agent_id = settings
                .default_agent_id
                .clone()
                .filter(|key| available(key))
                .unwrap_or_default();
        } else if !agent {
            router.rules.retain(|r| r.group_id != id);
        }
        Store::kv_set_on(&mut *conn, "router", &serde_json::to_string(&router)?).await?;
    }
    // Personal projects and workspaces are JSON entities, not separate tables.
    let default_key = if agent {
        "$.defaultAgentId"
    } else {
        "$.defaultGroupId"
    };
    sqlx::query("UPDATE entities SET data=json_remove(data,?1) WHERE kind IN ('project','workspace') AND json_extract(data,?1)=?2")
        .bind(default_key).bind(id).execute(&mut *conn).await?;
    if agent {
        crate::lark_results::revoke_changed_on(conn, id, None).await?;
    }
    if !delete {
        set_archived(conn, kind, id, true).await?;
        return Ok(impact);
    }
    if !agent {
        for mut a in agents {
            if let Some(bot) = a.bot.as_mut().filter(|b| b.group_id.as_deref() == Some(id)) {
                bot.group_id = None;
                if bot.route_to == BotRoute::Group {
                    bot.route_to = BotRoute::Self_;
                }
                a.updated_at = Utc::now();
                Store::put_on(&mut *conn, "agent", &a.id, &a).await?;
                crate::lark_results::revoke_changed_on(conn, &a.id, a.bot.as_ref()).await?;
            }
        }
    }
    sqlx::query("DELETE FROM entities WHERE kind='membership' AND json_extract(data,?)=?")
        .bind(member_key)
        .bind(id)
        .execute(&mut *conn)
        .await?;
    let detach = if agent {
        "UPDATE entities SET data=json_set(data,'$.assigneeAgentId',NULL,'$.assigneeIsExplicit',json('false')) WHERE kind='todo' AND json_extract(data,'$.assigneeAgentId')=?"
    } else {
        "UPDATE entities SET data=json_set(data,'$.groupId',NULL) WHERE kind='todo' AND json_extract(data,'$.groupId')=?"
    };
    sqlx::query(detach).bind(id).execute(&mut *conn).await?;
    sqlx::query("UPDATE routines SET data=json_remove(data,?1) WHERE json_extract(data,?1)=?2")
        .bind(routine_key)
        .bind(id)
        .execute(&mut *conn)
        .await?;
    sqlx::query("DELETE FROM memories WHERE scope=? AND scope_id=?")
        .bind(kind)
        .bind(id)
        .execute(&mut *conn)
        .await?;
    sqlx::query("DELETE FROM entities WHERE kind=? AND id=?")
        .bind(kind)
        .bind(id)
        .execute(conn)
        .await?;
    Ok(impact)
}

async fn set_archived(
    conn: &mut SqliteConnection,
    kind: &str,
    id: &str,
    archived: bool,
) -> Result<()> {
    sqlx::query("UPDATE entities SET data=json_set(data,'$.archived',json(?1),'$.updatedAt',?2),updated_at=?2 WHERE kind=?3 AND id=?4")
        .bind(if archived {"true"}else{"false"}).bind(Utc::now().to_rfc3339()).bind(kind).bind(id).execute(conn).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::service;

    #[tokio::test]
    async fn lifecycle_rollback_restores_handover_defaults_and_references() -> Result<()> {
        let dir = std::env::temp_dir().join(service::new_id());
        let store = Store::open(&dir.join("fixture.db")).await?;
        let agent = service::default_agent(RuntimeKind::Fake, "a", Effort::Medium, "Owner");
        let next = service::default_agent(RuntimeKind::Fake, "b", Effort::Medium, "New lead");
        let group = service::default_group(&agent.id);
        store.save_agent(&agent).await?;
        store.save_agent(&next).await?;
        store.save_group(&group).await?;
        store
            .save_membership(&service::default_membership(&agent.id, &group.id))
            .await?;
        let mut settings = store.settings("test").await?;
        settings.default_agent_id = Some(agent.id.clone());
        store.save_settings(&settings).await?;
        let project = crate::projects::create(
            &store,
            serde_json::from_value(serde_json::json!({
                "name":"fixture","defaultAgentId":agent.id
            }))?,
        )
        .await?;
        let opts = || Options {
            replacements: BTreeMap::from([(group.id.clone(), next.id.clone())]),
            ..Default::default()
        };
        let target = Target::Agent(&agent.id);
        sqlx::query("CREATE TRIGGER reject_last BEFORE DELETE ON entities WHEN old.kind='agent' BEGIN SELECT RAISE(ABORT,'fixture'); END").execute(store.pool()).await?;
        let err = store
            .lifecycle(target, Action::Delete, opts())
            .await
            .unwrap_err();
        assert!(err.to_string().contains("fixture"), "{err:?}");
        assert_eq!(
            store.get_group(&group.id).await?.unwrap().lead_agent_id,
            agent.id
        );
        assert_eq!(store.list_memberships().await?.len(), 1);
        assert_eq!(
            store.settings("test").await?.default_agent_id,
            Some(agent.id.clone())
        );
        assert_eq!(
            store
                .get_project(&project.id)
                .await?
                .unwrap()
                .default_agent_id,
            Some(agent.id.clone())
        );
        sqlx::query("DROP TRIGGER reject_last")
            .execute(store.pool())
            .await?;
        store.lifecycle(target, Action::Delete, opts()).await?;
        assert!(store.get_agent(&agent.id).await?.is_none());
        assert!(store
            .get_project(&project.id)
            .await?
            .unwrap()
            .default_agent_id
            .is_none());
        assert_eq!(
            store.get_group(&group.id).await?.unwrap().lead_agent_id,
            next.id
        );
        store.pool().close().await;
        std::fs::remove_dir_all(dir)?;
        Ok(())
    }
}
