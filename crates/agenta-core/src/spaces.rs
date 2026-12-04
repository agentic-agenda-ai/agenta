//! Hub state for collaboration spaces. Public projections contain only space
//! data. Credentials and lease state are persisted separately from the views.
mod followups;
pub(crate) mod source_project;
mod work;

use crate::{collaboration, new_id, Store};
use agenta_protocol::*;
use anyhow::{ensure, Context, Result};
use chrono::{DateTime, TimeDelta, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{Sqlite, SqliteConnection, Transaction};

const KIND: &str = "collaboration_space";
const COPY_RECEIPT: &str = "space_copy_receipt";

#[derive(Serialize, Deserialize)]
struct CopyReceipt {
    actor: Id,
    fingerprint: String,
    todo: Id,
}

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
    Invite {
        secret: String,
        agent: bool,
        project_id: Option<Id>,
    },
}

pub enum Redemption {
    Member,
    Agent(SpaceAgentAccept),
}

pub struct Redeemed {
    pub space: SpaceSummary,
    pub credential: String,
    pub agent_id: Option<Id>,
    pub project_id: Option<Id>,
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
    #[serde(default)]
    project_id: Option<Id>,
}

#[derive(Serialize, Deserialize)]
enum InviteKind {
    Member(String),
    Agent,
}

#[derive(Serialize, Deserialize)]
struct Project {
    id: Id,
    name: String,
    review_policy: SpaceReviewPolicy,
    #[serde(default)]
    archived: bool,
}

impl Project {
    fn ensure_active(&self) -> Result<()> {
        ensure!(!self.archived, "项目已归档");
        Ok(())
    }
}

#[derive(Serialize, Deserialize)]
struct Space {
    summary: SpaceSummary,
    members: Vec<Member>,
    #[serde(default)]
    projects: Vec<Project>,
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

pub async fn is_local(store: &Store, id: &str) -> Result<bool> {
    Ok(
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM entities WHERE kind=? AND id=?)")
            .bind(KIND)
            .bind(id)
            .fetch_one(store.pool())
            .await?,
    )
}

pub async fn create(store: &Store, name: &str) -> Result<SpaceSummary> {
    let summary = SpaceSummary {
        id: new_id(),
        name: required_text(name, "空间名称不能为空")?,
    };
    let space = Space {
        summary: summary.clone(),
        projects: vec![default_project(&summary.id, SpaceReviewPolicy::Assignee)],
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
    let mut space: Space = Store::get_on(&mut *tx, KIND, id)
        .await?
        .context(AccessDenied)?;
    if space.projects.is_empty() {
        space
            .projects
            .push(default_project(id, SpaceReviewPolicy::TwoPerson));
        for todo in &mut space.todos {
            todo.project_id = Some(id.into());
            if todo.submitted_by.is_some() {
                todo.submitted_review_policy = Some(SpaceReviewPolicy::TwoPerson);
            }
        }
        space.save(&mut tx).await?;
    }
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
    let (operation, receipt) = match operation {
        SpaceOperation::TodoCreateCopy {
            request_id,
            title,
            description,
            done_when,
            project_id,
        } => {
            use sha2::{Digest, Sha256};

            let request_id = uuid::Uuid::parse_str(&request_id).context("发布请求 ID 无效")?;
            let receipt_id = format!("{id}/{request_id}");
            let payload = serde_json::to_vec(&(&title, &description, &done_when, &project_id))?;
            let fingerprint = format!("{:x}", Sha256::digest(payload));
            if let Some(receipt) =
                Store::get_on::<CopyReceipt>(&mut *tx, COPY_RECEIPT, &receipt_id).await?
            {
                ensure!(
                    receipt.actor == actor.id && receipt.fingerprint == fingerprint,
                    "发布请求内容或成员已变更"
                );
                let todo = space
                    .todos
                    .iter()
                    .find(|todo| todo.id == receipt.todo)
                    .context("共享副本不存在")?;
                let reply = Reply::Value(json!(todo));
                tx.commit().await?;
                return Ok(reply);
            }
            (
                SpaceOperation::TodoCreate {
                    title,
                    description,
                    done_when,
                    project_id: Some(project_id),
                    parent_id: None,
                },
                Some((receipt_id, fingerprint)),
            )
        }
        operation => (operation, None),
    };
    let expired = space.expire_runs(&mut tx, now).await?;
    let read = matches!(operation, SpaceOperation::Get {});
    let invalidates_followups = matches!(
        operation,
        SpaceOperation::MemberRevoke { .. }
            | SpaceOperation::AgentRevoke { .. }
            | SpaceOperation::GroupSetAgents { .. }
            | SpaceOperation::TodoReview { .. }
            | SpaceOperation::TodoUpdate {
                status: Some(SpaceTodoStatus::Done),
                ..
            }
    );
    let reply = space.apply(&mut tx, &actor, operation, now).await?;
    if let Some((receipt_id, fingerprint)) = receipt {
        let Reply::Value(value) = &reply else {
            anyhow::bail!("无法读取共享副本");
        };
        let todo = value["id"].as_str().context("共享副本缺少 ID")?;
        let receipt = CopyReceipt {
            actor: actor.id.clone(),
            fingerprint,
            todo: todo.into(),
        };
        Store::put_on(&mut *tx, COPY_RECEIPT, &receipt_id, &receipt).await?;
    }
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
                && match &redemption {
                    Redemption::Agent(params) => params.project_id == entry.project_id,
                    Redemption::Member => true,
                }
        })
        .context(AccessDenied)?;
    let invite = space.invites.remove(index);
    let project_id = invite.project_id;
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
            space
                .project(project_id.as_deref().unwrap_or(space.default_project_id()))?
                .ensure_active()?;
            let agent = SpaceAgent {
                id: new_id(),
                project_id: project_id.clone(),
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
        space: space.summary,
        credential,
        agent_id,
        project_id,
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

    fn project(&self, id: &str) -> Result<&Project> {
        self.projects
            .iter()
            .find(|project| project.id == id)
            .context("项目不属于此协作空间")
    }

    fn default_project_id(&self) -> &str {
        &self.summary.id
    }

    fn todo_project_id<'a>(&'a self, todo: &'a SpaceTodo) -> &'a str {
        todo.project_id
            .as_deref()
            .unwrap_or(self.default_project_id())
    }

    fn project_view(&self, project: &Project) -> SpaceProject {
        SpaceProject {
            id: project.id.clone(),
            name: project.name.clone(),
            review_policy: project.review_policy,
            archived: project.archived,
            agent_ids: self
                .agents
                .iter()
                .filter(|agent| self.project_authorizes(project, &agent.public))
                .map(|agent| agent.public.id.clone())
                .collect(),
        }
    }

    fn in_legacy_group(&self, agent_id: &str) -> bool {
        self.groups
            .iter()
            .any(|group| group.agent_ids.iter().any(|id| id == agent_id))
    }

    fn project_authorizes(&self, project: &Project, agent: &SpaceAgent) -> bool {
        agent.active
            && self.active_member(&agent.member_id)
            && match agent.project_id.as_deref() {
                Some(id) => id == project.id,
                None => project.id == self.default_project_id() && self.in_legacy_group(&agent.id),
            }
    }

    fn snapshot(&self, actor: &SpaceMember, now: DateTime<Utc>) -> SpaceSnapshot {
        SpaceSnapshot {
            id: self.summary.id.clone(),
            name: self.summary.name.clone(),
            role: actor.role,
            actor_id: actor.id.clone(),
            default_project_id: self.default_project_id().into(),
            projects: self
                .projects
                .iter()
                .map(|project| self.project_view(project))
                .collect(),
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

    fn issue(
        &mut self,
        issuer: &str,
        kind: InviteKind,
        project_id: Option<Id>,
        now: DateTime<Utc>,
    ) -> Reply {
        self.invites.retain(|invite| invite.expires_at > now);
        let secret = collaboration::secret();
        let agent = matches!(kind, InviteKind::Agent);
        self.invites.push(Invite {
            hash: collaboration::digest(&secret),
            issuer: issuer.into(),
            expires_at: now + INVITE_LIFETIME,
            kind,
            project_id: project_id.clone(),
        });
        Reply::Invite {
            secret,
            agent,
            project_id,
        }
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
            Invite { name, project_id } => {
                require_owner(owner)?;
                let name = required_text(&name, "成员名称不能为空")?;
                if let Some(id) = &project_id {
                    self.project(id)?;
                }
                self.record(
                    conn,
                    &actor.id,
                    "space.invite",
                    &json!({"name": name, "projectId": project_id}),
                    now,
                )
                .await?;
                return Ok(self.issue(&actor.id, InviteKind::Member(name), project_id, now));
            }
            AgentInvite { project_id } => {
                self.project(project_id.as_deref().unwrap_or(self.default_project_id()))?
                    .ensure_active()?;
                self.record(
                    conn,
                    &actor.id,
                    "space.agentInvite",
                    &json!({"projectId": project_id}),
                    now,
                )
                .await?;
                return Ok(self.issue(&actor.id, InviteKind::Agent, project_id, now));
            }
            ProjectCreate { name } => {
                require_owner(owner)?;
                let project = Project {
                    id: new_id(),
                    name: required_text(&name, "项目名称不能为空")?,
                    review_policy: SpaceReviewPolicy::Assignee,
                    archived: false,
                };
                let data = json!(self.project_view(&project));
                self.projects.push(project);
                ("space.projectCreate", data)
            }
            ProjectUpdate {
                project_id,
                name,
                review_policy,
                archived,
            } => {
                require_owner(owner)?;
                ensure!(
                    name.is_some() || review_policy.is_some() || archived.is_some(),
                    "请提供要更新的项目字段"
                );
                ensure!(
                    archived != Some(true) || project_id != self.default_project_id(),
                    "内置默认项目不可归档"
                );
                let project = self
                    .projects
                    .iter_mut()
                    .find(|project| project.id == project_id)
                    .context("项目不属于此协作空间")?;
                if let Some(name) = name {
                    project.name = required_text(&name, "项目名称不能为空")?;
                }
                if let Some(policy) = review_policy {
                    project.review_policy = policy;
                }
                if let Some(archived) = archived {
                    project.archived = archived;
                    if archived {
                        self.invites.retain(|invite| {
                            !matches!(invite.kind, InviteKind::Agent)
                                || invite.project_id.as_deref() != Some(&project_id)
                        });
                        self.fail_archived_project_runs(conn, &actor.id, &project_id, now)
                            .await?;
                        self.cancel_archived_project_followups(conn, &actor.id, &project_id, now)
                            .await?;
                    }
                }
                (
                    "space.projectUpdate",
                    json!(self.project_view(self.project(&project_id)?)),
                )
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
            TodoCreateCopy { .. } => anyhow::bail!("发布请求未经过幂等检查"),
            TodoCreate {
                title,
                description,
                done_when,
                project_id,
                parent_id,
            } => {
                let project =
                    self.project(project_id.as_deref().unwrap_or(self.default_project_id()))?;
                project.ensure_active()?;
                if let Some(id) = &parent_id {
                    let parent = self
                        .todos
                        .iter()
                        .find(|todo| &todo.id == id)
                        .context("父 Todo 不属于此协作空间")?;
                    ensure!(
                        self.todo_project_id(parent) == project.id,
                        "父子 Todo 必须属于同一项目"
                    );
                }
                let todo = SpaceTodo {
                    id: new_id(),
                    project_id: Some(project.id.clone()),
                    parent_id,
                    title: required_text(&title, "Todo 标题不能为空")?,
                    description,
                    done_when,
                    status: Open,
                    version: 1,
                    assignee_id: Some(actor.id.clone()),
                    result: None,
                    updated_at: now,
                    updated_by: actor.id.clone(),
                    submitted_by: None,
                    submitted_review_policy: None,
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
                let current = &self.todos[index];
                let project = self.project(self.todo_project_id(current))?;
                project.ensure_active()?;
                let policy = project.review_policy;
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
                let has_assignee = current
                    .assignee_id
                    .as_deref()
                    .is_some_and(|id| self.active_member(id));
                if current.status == InReview
                    && current.submitted_review_policy == Some(SpaceReviewPolicy::Assignee)
                    && !has_assignee
                    && title.is_none()
                    && description.is_none()
                    && done_when.is_none()
                    && status.is_none()
                    && result.is_none()
                {
                    let replacement = assignee_id.flatten().context("请指定有效负责人")?;
                    ensure!(
                        owner || replacement == actor.id,
                        "请领取负责人，或由空间所有者指定"
                    );
                    let todo = &mut self.todos[index];
                    todo.assignee_id = Some(replacement);
                    touch(todo, &actor.id, now)?;
                    let data = json!(todo);
                    self.record(conn, &actor.id, "space.todoUpdate", &data, now)
                        .await?;
                    return Ok(Reply::Value(data));
                }
                if status == Some(Done) {
                    ensure!(
                        policy == SpaceReviewPolicy::Assignee
                            && matches!(current.status, Open | InProgress)
                            && current.assignee_id.as_deref() == Some(&actor.id)
                            && assignee_id.is_none()
                            && !self.has_current_run(current),
                        "请由有效负责人完成手动 Todo，待验收结果须通过验收操作"
                    );
                }
                let todo = &mut self.todos[index];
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
                if matches!(todo.status, InReview | Done) {
                    ensure!(
                        !todo.done_when.trim().is_empty(),
                        "请填写完成标准后再提交验收"
                    );
                    todo.result = result;
                    todo.submitted_by = Some(actor.id.clone());
                    todo.submitted_review_policy = Some(policy);
                    todo.review = (todo.status == Done).then(|| SpaceReview {
                        actor_id: actor.id.clone(),
                        version,
                        decision: SpaceReviewDecision::Approve,
                        feedback: None,
                    });
                } else {
                    ensure!(result.is_none(), "请在提交验收时附上结果");
                    todo.result = None;
                    todo.submitted_by = None;
                    todo.submitted_review_policy = None;
                }
                touch(todo, &actor.id, now)?;
                let version = todo.version;
                let data = json!(todo);
                if status == Some(Open) {
                    self.cancel_todo_runs(conn, &actor.id, &todo_id, None, now)
                        .await?;
                } else {
                    self.fail_obsolete_unstarted_runs(conn, &actor.id, &todo_id, version, now)
                        .await?;
                }
                ("space.todoUpdate", data)
            }
            TodoReview {
                todo_id,
                version,
                decision,
                feedback,
            } => {
                let index = self.todo_index(&todo_id, version)?;
                let todo = &self.todos[index];
                self.project(self.todo_project_id(todo))?.ensure_active()?;
                ensure!(todo.status == InReview, "Todo 当前未提交验收");
                let submitted_by = todo.submitted_by.as_deref().context("Todo 缺少提交者")?;
                match todo
                    .submitted_review_policy
                    .unwrap_or(SpaceReviewPolicy::TwoPerson)
                {
                    SpaceReviewPolicy::Assignee => ensure!(
                        todo.assignee_id.as_deref() == Some(&actor.id),
                        "验收须由有效负责人完成"
                    ),
                    SpaceReviewPolicy::TwoPerson => {
                        let contributor = self
                            .agents
                            .iter()
                            .find(|agent| agent.public.id == submitted_by)
                            .map(|agent| agent.public.member_id.as_str())
                            .unwrap_or(submitted_by);
                        ensure!(
                            contributor != actor.id && self.active_member(contributor),
                            "验收须由提交者之外的有效成员完成，提交者也须为有效成员"
                        );
                    }
                }
                let todo = &mut self.todos[index];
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
                        self.agents.iter().any(|agent| &agent.public.id == id
                            && agent.public.active
                            && agent
                                .public
                                .project_id
                                .as_deref()
                                .is_none_or(|id| id == self.default_project_id())),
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
                let run = self
                    .enqueue(conn, &actor.id, &todo_id, version, group_id, agent_id, now)
                    .await?;
                return Ok(Reply::Value(json!({ "runId": run.id })));
            }
        };
        self.record(conn, &actor.id, event, &data, now).await?;
        Ok(Reply::Value(data))
    }
}

fn default_project(id: &str, review_policy: SpaceReviewPolicy) -> Project {
    // The space ID also names its compatibility project, including on old local Workers.
    Project {
        id: id.into(),
        name: "共享待办".into(),
        review_policy,
        archived: false,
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
