use super::*;
use SpaceRunStatus::{Failed, InReview, Queued, Running};

pub(super) const LEASE: TimeDelta = TimeDelta::seconds(90);

#[derive(Serialize, Deserialize)]
struct Lease {
    id: Id,
    expires_at: DateTime<Utc>,
}

#[derive(Serialize, Deserialize)]
pub(super) struct Run {
    pub(super) public: SpaceRun,
    lease: Option<Lease>,
    #[serde(default)]
    completed_lease_id: Option<Id>,
    title: String,
    description: String,
    done_when: String,
    #[serde(default)]
    followup_note: Option<String>,
    #[serde(default)]
    resume_run_id: Option<Id>,
}

pub async fn worker(
    store: &Store,
    space_id: &str,
    credential: &str,
    operation: SpaceWorkerOperation,
) -> Result<Value> {
    let (mut tx, mut space, now) = load(store, space_id).await?;
    let hash = collaboration::digest(credential);
    let agent = space
        .agents
        .iter()
        .position(|agent| {
            agent.public.active
                && agent.credential == hash
                && space.active_member(&agent.public.member_id)
        })
        .context(AccessDenied)?;
    let agent_id = space.agents[agent].public.id.clone();
    space.expire_runs(&mut tx, now).await?;
    let reply = match operation {
        SpaceWorkerOperation::Claim {
            deferred_start,
            followups,
        } => {
            space.agents[agent].supports_followups =
                deferred_start == Some(true) && followups == Some(true);
            if space
                .runs
                .iter()
                .any(|run| run.public.agent_id == agent_id && run.public.status == Running)
            {
                Value::Null
            } else if let Some(run) = space.runs.iter_mut().find(|run| {
                run.public.agent_id == agent_id
                    && run.public.status == Queued
                    && (run.followup_note.is_none()
                        || (deferred_start == Some(true) && followups == Some(true)))
            }) {
                let lease_id = new_id();
                run.public.status = Running;
                run.public.awaiting_start = deferred_start.filter(|enabled| *enabled);
                run.public.updated_at = now;
                run.lease = Some(Lease {
                    id: lease_id.clone(),
                    expires_at: now + LEASE,
                });
                let claim = SpaceWorkerClaim {
                    run_id: run.public.id.clone(),
                    lease_id,
                    todo_id: run.public.todo_id.clone(),
                    title: run.title.clone(),
                    description: run.description.clone(),
                    done_when: run.done_when.clone(),
                    followup_note: run.followup_note.clone(),
                    resume_run_id: run.resume_run_id.clone(),
                };
                let event = run.public.clone();
                space
                    .record(&mut tx, &agent_id, "space.workerClaim", &event, now)
                    .await?;
                json!(claim)
            } else {
                Value::Null
            }
        }
        SpaceWorkerOperation::Heartbeat {
            run_id,
            lease_id,
            started,
        } => match (run_id, lease_id) {
            (Some(run_id), Some(lease_id)) => {
                let index = space.leased_run(&agent_id, &run_id, &lease_id, now)?;
                let run = &mut space.runs[index];
                if let Some(lease) = &mut run.lease {
                    lease.expires_at = now + LEASE;
                }
                if started == Some(true) && run.public.awaiting_start.take().is_some() {
                    run.public.updated_at = now;
                    let event = run.public.clone();
                    space
                        .record(&mut tx, &agent_id, "space.workerStart", &event, now)
                        .await?;
                }
                Value::Null
            }
            (None, None) if started.is_none() => json!({"deferredStart": true, "followups": true}),
            _ => anyhow::bail!("续租须同时提供 runId 和 leaseId"),
        },
        SpaceWorkerOperation::Result {
            run_id,
            lease_id,
            status,
            result,
        } => {
            let status = match status {
                SpaceWorkerResultStatus::InReview => InReview,
                SpaceWorkerResultStatus::Failed => Failed,
            };
            let receipt = space.runs.iter().find(|run| {
                run.public.agent_id == agent_id
                    && run.public.id == run_id
                    && run.completed_lease_id.as_deref() == Some(&lease_id)
            });
            if let Some(run) = receipt {
                // A lost HTTP response can be retried after the lease has closed.
                ensure!(
                    run.public.status == status && run.public.result.as_deref() == Some(&result),
                    "此执行租约已经提交了不同的结果"
                );
            } else {
                let index = space.leased_run(&agent_id, &run_id, &lease_id, now)?;
                let run = &mut space.runs[index];
                ensure!(
                    status != InReview
                        || run.followup_note.is_none()
                        || run.public.awaiting_start.is_none(),
                    "请先确认开始跟进"
                );
                run.lease = None;
                run.completed_lease_id = Some(lease_id);
                run.public.updated_at = now;
                run.public.status = status;
                run.public.awaiting_start = None;
                run.public.result = Some(result.clone());
                let run = run.public.clone();
                let mut projection = None;
                if let Some(todo) = space.todos.iter_mut().find(|todo| {
                    todo.id == run.todo_id
                        && todo.version == run.todo_version
                        && todo.status == SpaceTodoStatus::InProgress
                }) {
                    if run.status == InReview {
                        todo.status = SpaceTodoStatus::InReview;
                        todo.submitted_by = Some(agent_id.clone());
                    }
                    todo.result = Some(result);
                    touch(todo, &agent_id, now)?;
                    projection = Some(todo.clone());
                }
                space
                    .record(
                        &mut tx,
                        &agent_id,
                        "space.workerResult",
                        &json!({
                            "run": run, "todo": projection,
                        }),
                        now,
                    )
                    .await?;
            }
            Value::Null
        }
    };
    space.agents[agent].last_seen = Some(now);
    space.save(&mut tx).await?;
    tx.commit().await?;
    Ok(reply)
}

impl Space {
    pub(super) fn dispatch(
        &mut self,
        index: usize,
        actor: &str,
        group_id: Id,
        agent_id: Id,
        now: DateTime<Utc>,
    ) -> Result<SpaceRun> {
        ensure!(
            self.groups
                .iter()
                .any(|group| group.id == group_id && group.agent_ids.contains(&agent_id)),
            "Agent 未加入此协作空间的小组"
        );
        let agent = self
            .agents
            .iter()
            .find(|agent| {
                agent.public.id == agent_id
                    && agent.public.active
                    && self.active_member(&agent.public.member_id)
            })
            .context("Agent 已撤销")?;
        ensure!(agent.is_online(now), "Agent 当前离线");
        let todo = &mut self.todos[index];
        ensure!(
            matches!(
                todo.status,
                SpaceTodoStatus::Open | SpaceTodoStatus::InProgress
            ),
            "仅可派发待开始或进行中的 Todo"
        );
        ensure!(!todo.done_when.trim().is_empty(), "请填写完成标准后再派工");
        ensure!(
            !self.runs.iter().any(|run| {
                run.public.todo_id == todo.id
                    && run.public.todo_version == todo.version
                    && run.public.group_id == group_id
                    && run.public.agent_id == agent_id
                    && matches!(run.public.status, Queued | Running)
            }),
            "当前 Todo 版本已经派给此小组和 Agent"
        );
        todo.status = SpaceTodoStatus::InProgress;
        todo.result = None;
        todo.submitted_by = None;
        touch(todo, actor, now)?;
        let public = SpaceRun {
            id: new_id(),
            todo_id: todo.id.clone(),
            agent_id,
            status: Queued,
            awaiting_start: None,
            result: None,
            group_id,
            dispatched_by: actor.into(),
            updated_at: now,
            todo_version: todo.version,
        };
        self.runs.push(Run {
            public: public.clone(),
            lease: None,
            completed_lease_id: None,
            title: todo.title.clone(),
            description: todo.description.clone(),
            done_when: todo.done_when.clone(),
            followup_note: None,
            resume_run_id: None,
        });
        Ok(public)
    }

    pub(super) fn dispatch_followup(
        &mut self,
        index: usize,
        actor: &str,
        group_id: Id,
        agent_id: Id,
        note: String,
        now: DateTime<Utc>,
    ) -> Result<SpaceRun> {
        let todo_id = &self.todos[index].id;
        let resume_run_id = self
            .runs
            .iter()
            .rev()
            .find(|run| {
                run.public.todo_id == *todo_id
                    && run.public.group_id == group_id
                    && run.public.agent_id == agent_id
                    && run.completed_lease_id.is_some()
                    && run.public.status == InReview
            })
            .map(|run| run.public.id.clone());
        let run = self.dispatch(index, actor, group_id, agent_id, now)?;
        let entry = self.runs.last_mut().expect("just dispatched");
        entry.followup_note = Some(note);
        entry.resume_run_id = resume_run_id;
        Ok(run)
    }

    fn leased_run(&self, agent: &str, run: &str, lease: &str, now: DateTime<Utc>) -> Result<usize> {
        self.runs
            .iter()
            .position(|entry| {
                entry.public.agent_id == agent
                    && entry.public.id == run
                    && entry.public.status == Running
                    && entry
                        .lease
                        .as_ref()
                        .is_some_and(|entry| entry.id == lease && entry.expires_at > now)
            })
            .context("执行租约无效、过期或不属于此 Agent")
    }

    pub(super) async fn expire_runs(
        &mut self,
        conn: &mut SqliteConnection,
        now: DateTime<Utc>,
    ) -> Result<bool> {
        self.fail_runs(
            conn,
            None,
            now,
            "执行租约已过期，需要人工重新派工",
            |run| {
                run.lease
                    .as_ref()
                    .is_some_and(|lease| lease.expires_at <= now)
            },
        )
        .await
    }

    pub(super) async fn fail_obsolete_queued_runs(
        &mut self,
        conn: &mut SqliteConnection,
        actor: &str,
        todo: &str,
        version: u32,
        now: DateTime<Utc>,
    ) -> Result<()> {
        self.fail_runs(
            conn,
            Some(actor),
            now,
            "Todo 版本已更新，需要重新派工",
            |run| {
                run.public.todo_id == todo
                    && run.public.todo_version != version
                    && run.public.status == Queued
            },
        )
        .await?;
        Ok(())
    }

    pub(super) async fn fail_removed_group_agents(
        &mut self,
        conn: &mut SqliteConnection,
        actor: &str,
        group: &str,
        allowed: &[Id],
        now: DateTime<Utc>,
    ) -> Result<()> {
        self.fail_runs(
            conn,
            Some(actor),
            now,
            "Agent 已移出执行小组",
            |run| run.public.group_id == group && !allowed.contains(&run.public.agent_id),
        )
        .await?;
        Ok(())
    }

    pub(super) async fn revoke_agent(
        &mut self,
        conn: &mut SqliteConnection,
        actor: &str,
        id: &str,
        now: DateTime<Utc>,
    ) -> Result<()> {
        let agent = self
            .agents
            .iter_mut()
            .find(|agent| agent.public.id == id)
            .context(AccessDenied)?;
        agent.public.active = false;
        agent.credential.clear();
        for group in &mut self.groups {
            group.agent_ids.retain(|agent| agent != id);
        }
        self.fail_runs(
            conn,
            Some(actor),
            now,
            "执行 Agent 的权限已撤销",
            |run| run.public.agent_id == id,
        )
        .await?;
        Ok(())
    }

    pub(super) async fn revoke_followup_dispatches(
        &mut self,
        conn: &mut SqliteConnection,
        actor: &str,
        revoked_member: &str,
        now: DateTime<Utc>,
    ) -> Result<()> {
        self.fail_runs(
            conn,
            Some(actor),
            now,
            "跟进发起人的空间成员资格已撤销",
            |run| run.followup_note.is_some() && run.public.dispatched_by == revoked_member,
        )
        .await?;
        Ok(())
    }

    async fn fail_runs(
        &mut self,
        conn: &mut SqliteConnection,
        actor: Option<&str>,
        now: DateTime<Utc>,
        reason: &str,
        condition: impl Fn(&Run) -> bool,
    ) -> Result<bool> {
        let mut failed = vec![];
        for run in &mut self.runs {
            if matches!(run.public.status, Queued | Running) && condition(run) {
                run.lease = None;
                run.public.status = Failed;
                run.public.awaiting_start = None;
                run.public.result = Some(reason.into());
                run.public.updated_at = now;
                failed.push(run.public.clone());
            }
        }
        for run in &failed {
            // Expiration originates from the Hub, unlike a Worker-submitted result.
            self.record(conn, actor.unwrap_or("hub"), "space.runFailed", run, now)
                .await?;
        }
        Ok(!failed.is_empty())
    }
}
