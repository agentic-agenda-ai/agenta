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
    #[serde(default)]
    submitted_review_policy: Option<SpaceReviewPolicy>,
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
    let registration = space.agents[agent].public.clone();
    let agent_id = registration.id.clone();
    let scope = registration.project_id.clone();
    space.expire_runs(&mut tx, now).await?;
    let reply = match operation {
        SpaceWorkerOperation::Claim {
            deferred_start,
            followups,
            project_id,
        } => {
            ensure!(project_id == scope, AccessDenied);
            let supports_followups = deferred_start == Some(true) && followups == Some(true);
            space.agents[agent].supports_followups = supports_followups;
            if space
                .runs
                .iter()
                .any(|run| run.public.agent_id == agent_id && run.public.status == Running)
            {
                Value::Null
            } else if let Some(index) = space.runs.iter().position(|run| {
                run.public.agent_id == agent_id
                    && run.public.status == Queued
                    && (run.followup_note.is_none() || supports_followups)
            }) {
                let queued = &space.runs[index].public;
                let todo = &space.todos[space.todo_index(&queued.todo_id, queued.todo_version)?];
                let project = space.project(space.todo_project_id(todo))?;
                ensure!(
                    todo.status == SpaceTodoStatus::InProgress,
                    "Todo 已不在执行队列"
                );
                if space.runs[index].followup_note.is_some() {
                    ensure!(space.active_member(&queued.dispatched_by), AccessDenied);
                    space.check_dispatch_scope(project, &registration, None)?;
                }
                space.check_dispatch_scope(project, &registration, queued.group_id.as_deref())?;
                let lease_id = new_id();
                let run = &mut space.runs[index];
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
                    project_id: scope,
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
                let todo_id = &space.runs[index].public.todo_id;
                let todo = space
                    .todos
                    .iter()
                    .find(|todo| &todo.id == todo_id)
                    .context("Todo 不属于此协作空间")?;
                let policy = space.project(space.todo_project_id(todo))?.review_policy;
                let run = &mut space.runs[index];
                ensure!(
                    status != InReview
                        || (scope.is_none() && run.followup_note.is_none())
                        || run.public.awaiting_start.is_none(),
                    "请确认本机开工后再提交结果"
                );
                run.lease = None;
                run.completed_lease_id = Some(lease_id);
                run.submitted_review_policy = (status == InReview).then_some(policy);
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
                        todo.submitted_review_policy = Some(policy);
                        todo.review = None;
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
                            "reviewPolicy": (status == InReview).then_some(policy),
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
    // User dispatch and future scheduled dispatch share the versioned queue write.
    // A scheduler must authenticate its actor before entering this transaction.
    pub(super) async fn enqueue(
        &mut self,
        conn: &mut SqliteConnection,
        actor: &str,
        todo_id: &str,
        version: u32,
        group_id: Option<Id>,
        agent_id: Id,
        now: DateTime<Utc>,
    ) -> Result<SpaceRun> {
        let index = self.todo_index(todo_id, version)?;
        let run = self.dispatch(index, actor, group_id, agent_id, now)?;
        if run.group_id.is_none() {
            self.cancel_todo_runs(conn, actor, todo_id, Some(&run.id), now)
                .await?;
        } else {
            self.fail_obsolete_unstarted_runs(conn, actor, todo_id, run.todo_version, now)
                .await?;
        }
        self.record(conn, actor, "space.todoDispatch", &run, now)
            .await?;
        Ok(run)
    }

    pub(super) fn check_dispatch_scope(
        &self,
        project: &Project,
        agent: &SpaceAgent,
        group_id: Option<&str>,
    ) -> Result<()> {
        project.ensure_active()?;
        ensure!(
            agent
                .project_id
                .as_deref()
                .unwrap_or(self.default_project_id())
                == project.id,
            "Agent 未获此项目授权"
        );
        if let Some(group_id) = group_id {
            ensure!(
                project.id == self.default_project_id()
                    && self
                        .groups
                        .iter()
                        .any(|group| group.id == group_id && group.agent_ids.contains(&agent.id)),
                "Agent 未加入此协作空间的小组"
            );
        } else {
            ensure!(
                self.project_authorizes(project, agent),
                "Agent 未获此项目授权"
            );
        }
        Ok(())
    }

    fn dispatch(
        &mut self,
        index: usize,
        actor: &str,
        group_id: Option<Id>,
        agent_id: Id,
        now: DateTime<Utc>,
    ) -> Result<SpaceRun> {
        let agent = self
            .agents
            .iter()
            .find(|agent| {
                agent.public.id == agent_id
                    && agent.public.active
                    && self.active_member(&agent.public.member_id)
            })
            .context("Agent 已撤销")?;
        let project = self.project(self.todo_project_id(&self.todos[index]))?;
        self.check_dispatch_scope(project, &agent.public, group_id.as_deref())?;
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
        todo.submitted_review_policy = None;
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
            submitted_review_policy: None,
            title: todo.title.clone(),
            description: todo.description.clone(),
            done_when: todo.done_when.clone(),
            followup_note: None,
            resume_run_id: None,
        });
        Ok(public)
    }

    pub(super) async fn dispatch_followup(
        &mut self,
        conn: &mut SqliteConnection,
        actor: &str,
        index: usize,
        group_id: Option<Id>,
        agent_id: Id,
        note: String,
        now: DateTime<Utc>,
    ) -> Result<SpaceRun> {
        let todo = &self.todos[index];
        let todo_id = todo.id.clone();
        let version = todo.version;
        let resume_run_id = self
            .runs
            .iter()
            .rev()
            .find(|run| {
                run.public.todo_id == todo_id
                    && run.completed_lease_id.is_some()
                    && run.public.status == InReview
            })
            .filter(|run| run.public.agent_id == agent_id)
            .map(|run| run.public.id.clone());
        let run = self
            .enqueue(conn, actor, &todo_id, version, group_id, agent_id, now)
            .await?;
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

    pub(super) async fn fail_obsolete_unstarted_runs(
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
                    && run.is_unstarted()
            },
        )
        .await?;
        Ok(())
    }

    pub(super) async fn fail_archived_project_runs(
        &mut self,
        conn: &mut SqliteConnection,
        actor: &str,
        project_id: &str,
        now: DateTime<Utc>,
    ) -> Result<()> {
        let todo_ids: std::collections::HashSet<_> = self
            .todos
            .iter()
            .filter(|todo| self.todo_project_id(todo) == project_id)
            .map(|todo| todo.id.clone())
            .collect();
        self.fail_runs(
            conn,
            Some(actor),
            now,
            "项目已归档，需要人工重新派工",
            |run| run.is_unstarted() && todo_ids.contains(&run.public.todo_id),
        )
        .await?;
        Ok(())
    }

    pub(super) fn has_current_run(&self, todo: &SpaceTodo) -> bool {
        self.runs.iter().any(|run| {
            run.public.todo_id == todo.id
                && run.public.todo_version == todo.version
                && matches!(run.public.status, Queued | Running)
        })
    }

    pub(super) async fn cancel_todo_runs(
        &mut self,
        conn: &mut SqliteConnection,
        actor: &str,
        todo: &str,
        keep_run: Option<&str>,
        now: DateTime<Utc>,
    ) -> Result<()> {
        self.fail_runs(
            conn,
            Some(actor),
            now,
            "Todo 已撤回或重新派工",
            |run| run.public.todo_id == todo && Some(run.public.id.as_str()) != keep_run,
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
        let unlisted: std::collections::HashSet<_> = self
            .agents
            .iter()
            .filter(|agent| {
                agent.public.project_id.is_none() && !self.in_legacy_group(&agent.public.id)
            })
            .map(|agent| agent.public.id.clone())
            .collect();
        self.fail_runs(
            conn,
            Some(actor),
            now,
            "Agent 已移出执行小组",
            |run| match run.public.group_id.as_deref() {
                Some(id) => id == group && !allowed.contains(&run.public.agent_id),
                None => unlisted.contains(&run.public.agent_id),
            },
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

impl Run {
    fn is_unstarted(&self) -> bool {
        self.public.status == Queued || self.public.awaiting_start == Some(true)
    }
}
