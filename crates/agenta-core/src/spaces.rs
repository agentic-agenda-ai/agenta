//! Hub state for collaboration spaces. Public projections contain only space
//! data. Credentials and lease state are persisted separately from the views.
mod followups;
mod work;

use crate::{collaboration, new_id, Store};
use agenta_protocol::*;
use anyhow::{ensure, Context, Result};
use chrono::{DateTime, TimeDelta, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{Sqlite, SqliteConnection, Transaction};

const KIND: &str = "collaboration_space";
const INVITE_LIFETIME: TimeDelta = TimeDelta::days(7);

#[derive(Debug, thiserror::Error)]
#[error("协作空间不存在，或凭证无权访问此空间")]
pub struct AccessDenied;

pub use followups::{deliver_followup, FOLLOWUP_EVENT};
pub use work::worker;

pub enum Access<'a> {
    Owner,
    Member(&'a str),
}

pub enum Reply {
    Value(Value),
    Invite { secret: String, agent: bool },
}

pub enum Redemption {
    Member,
    Agent(SpaceAgentAccept),
}

pub struct Redeemed {
    pub credential: String,
    pub agent_id: Option<Id>,
}

#[derive(Serialize, Deserialize)]
struct Member {
    public: SpaceMember,
    credential: Option<Vec<u8>>,
}

#[derive(Serialize, Deserialize)]
struct RegisteredAgent {
    public: SpaceAgent,
    credential: Vec<u8>,
    last_seen: Option<DateTime<Utc>>,
    #[serde(default)]
    supports_followups: bool,
}

impl RegisteredAgent {
    fn is_online(&self, now: DateTime<Utc>) -> bool {
        self.public.active && self.last_seen.is_some_and(|seen| seen + work::LEASE > now)
    }
}

#[derive(Serialize, Deserialize)]
struct Invite {
    hash: Vec<u8>,
    issuer: Id,
    expires_at: DateTime<Utc>,
    kind: InviteKind,
}

#[derive(Serialize, Deserialize)]
enum InviteKind {
    Member(String),
    Agent,
}

#[derive(Serialize, Deserialize)]
struct Space {
    summary: SpaceSummary,
    members: Vec<Member>,
    todos: Vec<SpaceTodo>,
    groups: Vec<SpaceGroup>,
    agents: Vec<RegisteredAgent>,
    runs: Vec<work::Run>,
    invites: Vec<Invite>,
    #[serde(default)]
    followups: Vec<followups::Plan>,
}

pub(crate) async fn migrate(store: &Store) -> Result<()> {
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS space_activity (
            sequence INTEGER PRIMARY KEY, space_id TEXT NOT NULL,
            actor_id TEXT NOT NULL, operation TEXT NOT NULL,
            data TEXT NOT NULL, created_at TEXT NOT NULL
        )",
    )
    .execute(store.pool())
    .await?;
    Ok(())
}

pub async fn list(store: &Store) -> Result<Vec<SpaceSummary>> {
    let rows: Vec<(Id, String)> = sqlx::query_as(
        "SELECT id, json_extract(data,'$.summary.name') FROM entities
         WHERE kind=? ORDER BY rowid",
    )
    .bind(KIND)
    .fetch_all(store.pool())
    .await?;
    Ok(rows
        .into_iter()
        .map(|(id, name)| SpaceSummary { id, name })
        .collect())
}

pub async fn create(store: &Store, name: &str) -> Result<SpaceSummary> {
    let summary = SpaceSummary {
        id: new_id(),
        name: required_text(name, "空间名称不能为空")?,
    };
    let space = Space {
        summary: summary.clone(),
        members: vec![Member {
            public: SpaceMember {
                id: new_id(),
                name: "空间所有者".into(),
                role: SpaceRole::Owner,
                active: true,
            },
            credential: None,
        }],
        todos: vec![],
        groups: vec![],
        agents: vec![],
        runs: vec![],
        invites: vec![],
        followups: vec![],
    };
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    space
        .record(
            &mut tx,
            &space.members[0].public.id,
            "space.create",
            &summary,
            Utc::now(),
        )
        .await?;
    space.save(&mut tx).await?;
    tx.commit().await?;
    Ok(summary)
}

async fn load(
    store: &Store,
    id: &str,
) -> Result<(Transaction<'static, Sqlite>, Space, DateTime<Utc>)> {
    // Check identity, mutate and append history under the same write lock.
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    let space = Store::get_on(&mut *tx, KIND, id)
        .await?
        .context(AccessDenied)?;
    Ok((tx, space, Utc::now()))
}

pub async fn operate(
    store: &Store,
    id: &str,
    access: Access<'_>,
    operation: SpaceOperation,
) -> Result<Reply> {
    let (mut tx, mut space, now) = load(store, id).await?;
    let actor = space.authenticate(access)?;
    let expired = space.expire_runs(&mut tx, now).await?;
    let read = matches!(operation, SpaceOperation::Get {});
    let invalidates_followups = matches!(
        operation,
        SpaceOperation::MemberRevoke { .. }
            | SpaceOperation::AgentRevoke { .. }
            | SpaceOperation::GroupSetAgents { .. }
            | SpaceOperation::TodoReview { .. }
    );
    let reply = space.apply(&mut tx, &actor, operation, now).await?;
    if invalidates_followups {
        space.invalidate_followups(&mut tx, &actor.id, now).await?;
    }
    if expired || !read {
        space.save(&mut tx).await?;
    }
    tx.commit().await?;
    Ok(reply)
}

pub async fn redeem(
    store: &Store,
    id: &str,
    invite: &str,
    redemption: Redemption,
) -> Result<Redeemed> {
    let (mut tx, mut space, now) = load(store, id).await?;
    let hash = collaboration::digest(invite);
    let index = space
        .invites
        .iter()
        .position(|entry| {
            entry.hash == hash
                && entry.expires_at > now
                && space.active_member(&entry.issuer)
                && matches!(
                    (&entry.kind, &redemption),
                    (InviteKind::Member(_), Redemption::Member)
                        | (InviteKind::Agent, Redemption::Agent(_))
                )
        })
        .context(AccessDenied)?;
    let invite = space.invites.remove(index);
    let credential = collaboration::secret();
    let hash = collaboration::digest(&credential);
    let agent_id = match (invite.kind, redemption) {
        (InviteKind::Member(name), Redemption::Member) => {
            let member = SpaceMember {
                id: new_id(),
                name,
                role: SpaceRole::Member,
                active: true,
            };
            space
                .record(&mut tx, &member.id, "space.join", &member, now)
                .await?;
            space.members.push(Member {
                public: member,
                credential: Some(hash),
            });
            None
        }
        (InviteKind::Agent, Redemption::Agent(params)) => {
            let agent = SpaceAgent {
                id: new_id(),
                name: required_text(&params.name, "Agent 名称不能为空")?,
                member_id: invite.issuer,
                runtime: params.runtime,
                active: true,
                online: false,
            };
            space
                .record(&mut tx, &agent.id, "space.agentAccept", &agent, now)
                .await?;
            let id = agent.id.clone();
            space.agents.push(RegisteredAgent {
                public: agent,
                credential: hash,
                last_seen: None,
                supports_followups: false,
            });
            Some(id)
        }
        _ => unreachable!("redemption was matched against the invitation type"),
    };
    space.save(&mut tx).await?;
    tx.commit().await?;
    Ok(Redeemed {
        credential,
        agent_id,
    })
}

impl Space {
    async fn save(&self, conn: &mut SqliteConnection) -> Result<()> {
        Store::put_on(conn, KIND, &self.summary.id, self).await
    }

    async fn record(
        &self,
        conn: &mut SqliteConnection,
        actor: &str,
        operation: &str,
        payload: &impl Serialize,
        now: DateTime<Utc>,
    ) -> Result<()> {
        sqlx::query(
            "INSERT INTO space_activity(space_id,actor_id,operation,data,created_at)
             VALUES(?,?,?,?,?)",
        )
        .bind(&self.summary.id)
        .bind(actor)
        .bind(operation)
        .bind(serde_json::to_string(payload)?)
        .bind(now.to_rfc3339())
        .execute(conn)
        .await?;
        Ok(())
    }

    fn authenticate(&self, access: Access<'_>) -> Result<SpaceMember> {
        let member = match access {
            Access::Owner => self
                .members
                .iter()
                .find(|member| member.public.role == SpaceRole::Owner),
            Access::Member(token) => {
                let hash = collaboration::digest(token);
                self.members
                    .iter()
                    .find(|member| member.credential.as_ref() == Some(&hash))
            }
        };
        Ok(member
            .filter(|member| member.public.active)
            .context(AccessDenied)?
            .public
            .clone())
    }

    fn active_member(&self, id: &str) -> bool {
        self.members
            .iter()
            .any(|member| member.public.id == id && member.public.active)
    }

    fn snapshot(&self, actor: &SpaceMember, now: DateTime<Utc>) -> SpaceSnapshot {
        SpaceSnapshot {
            id: self.summary.id.clone(),
            name: self.summary.name.clone(),
            role: actor.role,
            actor_id: actor.id.clone(),
            members: self
                .members
                .iter()
                .map(|member| member.public.clone())
                .collect(),
            todos: self.todos.clone(),
            groups: self.groups.clone(),
            agents: self
                .agents
                .iter()
                .map(|agent| {
                    let mut public = agent.public.clone();
                    public.online = agent.is_online(now);
                    public
                })
                .collect(),
            runs: self.runs.iter().map(|run| run.public.clone()).collect(),
            followups: self.followup_views(),
        }
    }

    fn todo_index(&self, id: &str, version: u32) -> Result<usize> {
        let index = self
            .todos
            .iter()
            .position(|todo| todo.id == id)
            .context("Todo 不属于此协作空间")?;
        ensure!(
            self.todos[index].version == version,
            "Todo 版本冲突，请刷新后重试"
        );
        Ok(index)
    }

    fn issue(&mut self, issuer: &str, kind: InviteKind, now: DateTime<Utc>) -> Reply {
        self.invites.retain(|invite| invite.expires_at > now);
        let secret = collaboration::secret();
        let agent = matches!(kind, InviteKind::Agent);
        self.invites.push(Invite {
            hash: collaboration::digest(&secret),
            issuer: issuer.into(),
            expires_at: now + INVITE_LIFETIME,
            kind,
        });
        Reply::Invite { secret, agent }
    }

    async fn apply(
        &mut self,
        conn: &mut SqliteConnection,
        actor: &SpaceMember,
        operation: SpaceOperation,
        now: DateTime<Utc>,
    ) -> Result<Reply> {
        use SpaceOperation::*;
        use SpaceTodoStatus::*;
        let owner = actor.role == SpaceRole::Owner;
        let (event, data) = match operation {
            Get {} => return Ok(Reply::Value(json!(self.snapshot(actor, now)))),
            Invite { name } => {
                require_owner(owner)?;
                let name = required_text(&name, "成员名称不能为空")?;
                self.record(conn, &actor.id, "space.invite", &name, now)
                    .await?;
                return Ok(self.issue(&actor.id, InviteKind::Member(name), now));
            }
            AgentInvite {} => {
                self.record(conn, &actor.id, "space.agentInvite", &(), now)
                    .await?;
                return Ok(self.issue(&actor.id, InviteKind::Agent, now));
            }
            MemberRevoke { member_id } => {
                require_owner(owner)?;
                ensure!(member_id != actor.id, "不能撤销空间所有者");
                let member = self
                    .members
                    .iter_mut()
                    .find(|member| member.public.id == member_id)
                    .context("成员不属于此协作空间")?;
                member.public.active = false;
                member.credential = None;
                self.invites.retain(|invite| invite.issuer != member_id);
                let agents: Vec<_> = self
                    .agents
                    .iter()
                    .filter(|agent| agent.public.member_id == member_id && agent.public.active)
                    .map(|agent| agent.public.id.clone())
                    .collect();
                for id in agents {
                    self.revoke_agent(conn, &actor.id, &id, now).await?;
                }
                self.revoke_followup_dispatches(conn, &actor.id, &member_id, now)
                    .await?;
                ("space.memberRevoke", json!({ "id": member_id }))
            }
            AgentRevoke { agent_id } => {
                let agent = self
                    .agents
                    .iter()
                    .find(|agent| agent.public.id == agent_id)
                    .context("Agent 不属于此协作空间")?;
                ensure!(
                    owner || agent.public.member_id == actor.id,
                    "无权撤销此 Agent"
                );
                self.revoke_agent(conn, &actor.id, &agent_id, now).await?;
                ("space.agentRevoke", json!({ "id": agent_id }))
            }
            TodoCreate {
                title,
                description,
                done_when,
            } => {
                let todo = SpaceTodo {
                    id: new_id(),
                    title: required_text(&title, "Todo 标题不能为空")?,
                    description,
                    done_when,
                    status: Open,
                    version: 1,
                    assignee_id: None,
                    result: None,
                    updated_at: now,
                    updated_by: actor.id.clone(),
                    submitted_by: None,
                    review: None,
                };
                let data = json!(todo);
                self.todos.push(todo);
                ("space.todoCreate", data)
            }
            TodoUpdate {
                todo_id,
                version,
                title,
                description,
                done_when,
                status,
                assignee_id,
                result,
            } => {
                let index = self.todo_index(&todo_id, version)?;
                if let Some(Some(id)) = &assignee_id {
                    ensure!(self.active_member(id), "负责人须为此协作空间的有效成员");
                }
                ensure!(
                    title.is_some()
                        || description.is_some()
                        || done_when.is_some()
                        || status.is_some()
                        || assignee_id.is_some(),
                    "请提供要更新的 Todo 字段",
                );
                let todo = &mut self.todos[index];
                ensure!(status != Some(Done), "完成 Todo 须由第二位成员验收");
                ensure!(
                    todo.status != Done || matches!(status, Some(Open | InProgress)),
                    "请先重开已完成的 Todo"
                );
                ensure!(
                    todo.status != InReview || status != Some(InReview),
                    "请先退回或修改待验收 Todo，再重新提交"
                );
                if let Some(title) = title {
                    todo.title = required_text(&title, "Todo 标题不能为空")?;
                }
                if let Some(description) = description {
                    todo.description = description;
                }
                if let Some(done_when) = done_when {
                    todo.done_when = done_when;
                }
                if let Some(assignee) = assignee_id {
                    todo.assignee_id = assignee;
                }
                todo.status = status.unwrap_or(if todo.status == InReview {
                    InProgress
                } else {
                    todo.status
                });
                if todo.status == InReview {
                    ensure!(
                        !todo.done_when.trim().is_empty(),
                        "请填写完成标准后再提交验收"
                    );
                    todo.result = result;
                    todo.submitted_by = Some(actor.id.clone());
                    todo.review = None;
                } else {
                    ensure!(result.is_none(), "请在提交验收时附上结果");
                    todo.result = None;
                    todo.submitted_by = None;
                }
                touch(todo, &actor.id, now)?;
                let version = todo.version;
                let data = json!(todo);
                self.fail_obsolete_queued_runs(conn, &actor.id, &todo_id, version, now)
                    .await?;
                ("space.todoUpdate", data)
            }
            TodoReview {
                todo_id,
                version,
                decision,
                feedback,
            } => {
                let index = self.todo_index(&todo_id, version)?;
                let todo = &mut self.todos[index];
                ensure!(todo.status == InReview, "Todo 当前未提交验收");
                let submitted_by = todo.submitted_by.as_deref().context("Todo 缺少提交者")?;
                let contributor = self
                    .agents
                    .iter()
                    .find(|agent| agent.public.id == submitted_by)
                    .map(|agent| agent.public.member_id.as_str())
                    .unwrap_or(submitted_by);
                ensure!(contributor != actor.id, "验收须由提交者之外的成员完成");
                todo.status = match decision {
                    SpaceReviewDecision::Approve => Done,
                    SpaceReviewDecision::Changes => InProgress,
                };
                todo.review = Some(SpaceReview {
                    actor_id: actor.id.clone(),
                    version,
                    decision,
                    feedback,
                });
                touch(todo, &actor.id, now)?;
                ("space.todoReview", json!(todo))
            }
            GroupCreate { name } => {
                require_owner(owner)?;
                let group = SpaceGroup {
                    id: new_id(),
                    name: required_text(&name, "小组名称不能为空")?,
                    agent_ids: vec![],
                };
                let data = json!(group);
                self.groups.push(group);
                ("space.groupCreate", data)
            }
            GroupSetAgents {
                group_id,
                mut agent_ids,
            } => {
                require_owner(owner)?;
                for id in &agent_ids {
                    ensure!(
                        self.agents
                            .iter()
                            .any(|agent| &agent.public.id == id && agent.public.active),
                        "Agent 须为此协作空间的有效注册 Agent"
                    );
                }
                let group = self
                    .groups
                    .iter_mut()
                    .find(|group| group.id == group_id)
                    .context("小组不属于此协作空间")?;
                let mut seen = std::collections::HashSet::new();
                agent_ids.retain(|id| seen.insert(id.clone()));
                group.agent_ids = agent_ids;
                let data = json!(group);
                let allowed = group.agent_ids.clone();
                self.fail_removed_group_agents(conn, &actor.id, &group_id, &allowed, now)
                    .await?;
                ("space.groupSetAgents", data)
            }
            TodoScheduleFollowup {
                todo_id,
                version,
                agent_id,
                at,
                note,
            } => {
                let index = self.todo_index(&todo_id, version)?;
                return self
                    .schedule_followup(conn, &actor.id, index, agent_id, at, note, now)
                    .await;
            }
            TodoCancelFollowup { todo_id, version } => {
                self.todo_index(&todo_id, version)?;
                return self.cancel_followup(conn, &actor.id, &todo_id, now).await;
            }
            TodoDispatch {
                todo_id,
                version,
                group_id,
                agent_id,
            } => {
                let index = self.todo_index(&todo_id, version)?;
                let run = self.dispatch(index, &actor.id, group_id, agent_id, now)?;
                self.fail_obsolete_queued_runs(conn, &actor.id, &todo_id, run.todo_version, now)
                    .await?;
                self.record(conn, &actor.id, "space.todoDispatch", &run, now)
                    .await?;
                return Ok(Reply::Value(json!({ "runId": run.id })));
            }
        };
        self.record(conn, &actor.id, event, &data, now).await?;
        Ok(Reply::Value(data))
    }
}

fn touch(todo: &mut SpaceTodo, actor: &str, now: DateTime<Utc>) -> Result<()> {
    todo.version = todo.version.checked_add(1).context("Todo 版本超出范围")?;
    todo.updated_by = actor.into();
    todo.updated_at = now;
    Ok(())
}

fn require_owner(owner: bool) -> Result<()> {
    ensure!(owner, "仅空间所有者可执行此操作");
    Ok(())
}

fn required_text(value: &str, error: &str) -> Result<String> {
    let value = value.trim();
    ensure!(!value.is_empty(), "{error}");
    Ok(value.to_owned())
}

#[cfg(test)]
mod tests;
