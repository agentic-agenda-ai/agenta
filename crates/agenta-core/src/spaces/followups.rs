use super::*;
use crate::automation::{self, Event};
use SpaceFollowupStatus::*;
use SpaceTodoStatus::{Done, InProgress, InReview, Open};

pub const FOLLOWUP_EVENT: &str = "space_followup";
const RETRY: TimeDelta = TimeDelta::seconds(15);
const MAX_LATE: TimeDelta = TimeDelta::days(7);

#[derive(Serialize, Deserialize)]
pub(super) struct Plan {
    public: SpaceFollowup,
    actor_id: Id,
    legacy_group_id: Option<Id>,
}

#[derive(PartialEq, Serialize, Deserialize)]
struct Scope {
    project_id: Id,
    agent_id: Id,
    legacy_group_id: Option<Id>,
}

#[derive(Serialize, Deserialize)]
struct Trigger {
    space_id: Id,
    plan_id: Id,
}

fn event_key(plan_id: &str) -> String {
    format!("space-followup:{plan_id}")
}

impl Plan {
    fn pending(&self) -> bool {
        matches!(self.public.status, Scheduled | Waiting)
    }
}

impl Space {
    pub(super) fn followup_views(&self) -> Vec<SpaceFollowup> {
        self.followups
            .iter()
            .map(|plan| {
                let mut view = plan.public.clone();
                if let Some(run) = self.runs.iter().find(|run| {
                    view.run_id.as_ref() == Some(&run.public.id)
                        && run.public.status == SpaceRunStatus::Failed
                }) {
                    view.status = Failed;
                    view.problem.clone_from(&run.public.result);
                }
                view
            })
            .collect()
    }

    fn followup_scope(&self, todo: &SpaceTodo, agent_id: &str) -> Result<Scope> {
        let project = self.project(self.todo_project_id(todo))?;
        let agent = self
            .agents
            .iter()
            .find(|entry| entry.public.id == agent_id)
            .context("Agent 不属于此空间")?;
        self.check_dispatch_scope(project, &agent.public, None)?;
        let legacy_group_id = if agent.public.project_id.is_none() {
            self.groups
                .iter()
                .find(|group| group.agent_ids.contains(&agent.public.id))
                .map(|group| group.id.clone())
        } else {
            None
        };
        Ok(Scope {
            project_id: project.id.clone(),
            agent_id: agent.public.id.clone(),
            legacy_group_id,
        })
    }

    pub(super) async fn schedule_followup(
        &mut self,
        conn: &mut SqliteConnection,
        actor: &str,
        index: usize,
        agent_id: Id,
        at: DateTime<Utc>,
        note: String,
        now: DateTime<Utc>,
    ) -> Result<Reply> {
        let todo = &self.todos[index];
        ensure!(todo.status != Done, "已完成的 Todo 无法安排跟进");
        ensure!(
            !todo.done_when.trim().is_empty(),
            "请填写完成标准后再安排跟进"
        );
        ensure!(
            at > now && at <= now + TimeDelta::days(30),
            "跟进时间须在未来 30 天内"
        );
        let note = required_text(&note, "请填写跟进说明")?;
        ensure!(note.chars().count() <= 4000, "跟进说明不能超过 4000 字");
        let scope = self.followup_scope(todo, &agent_id)?;
        let plan = SpaceFollowup {
            id: new_id(),
            todo_id: todo.id.clone(),
            agent_id: scope.agent_id,
            project_id: scope.project_id,
            at,
            note,
            status: Scheduled,
            problem: None,
            run_id: None,
        };
        self.cancel_pending_followups(conn, actor, now, "已改期", |entry| {
            entry.public.todo_id == plan.todo_id
        })
        .await?;
        automation::enqueue_at_on(
            conn,
            &event_key(&plan.id),
            &format!(
                "space:{}:project:{}:todo:{}",
                self.summary.id, plan.project_id, plan.todo_id
            ),
            FOLLOWUP_EVENT,
            &json!(Trigger {
                space_id: self.summary.id.clone(),
                plan_id: plan.id.clone(),
            }),
            at,
        )
        .await?;
        self.record(conn, actor, "space.todoScheduleFollowup", &plan, now)
            .await?;
        self.followups.push(Plan {
            public: plan.clone(),
            actor_id: actor.into(),
            legacy_group_id: scope.legacy_group_id,
        });
        Ok(Reply::Value(json!(plan)))
    }

    pub(super) async fn cancel_followup(
        &mut self,
        conn: &mut SqliteConnection,
        actor: &str,
        todo: &str,
        now: DateTime<Utc>,
    ) -> Result<Reply> {
        self.cancel_pending_followups(conn, actor, now, "已取消跟进", |entry| {
            entry.public.todo_id == todo
        })
        .await?;
        Ok(Reply::Value(json!({"ok": true})))
    }

    pub(super) async fn cancel_archived_project_followups(
        &mut self,
        conn: &mut SqliteConnection,
        actor: &str,
        project_id: &str,
        now: DateTime<Utc>,
    ) -> Result<()> {
        self.cancel_pending_followups(conn, actor, now, "项目已归档", |plan| {
            plan.public.project_id == project_id
        })
        .await
    }

    async fn cancel_pending_followups(
        &mut self,
        conn: &mut SqliteConnection,
        actor: &str,
        now: DateTime<Utc>,
        reason: &str,
        matches_scope: impl Fn(&Plan) -> bool,
    ) -> Result<()> {
        let mut cancelled = Vec::new();
        for plan in self
            .followups
            .iter_mut()
            .filter(|plan| plan.pending() && matches_scope(plan))
        {
            sqlx::query(
                "UPDATE event_queue SET state='done', lease=NULL, lease_until=NULL,
                 wait_reason=NULL, finished_at=? WHERE key=? AND state IN ('ready','leased')",
            )
            .bind(now.timestamp_millis())
            .bind(event_key(&plan.public.id))
            .execute(&mut *conn)
            .await?;
            plan.public.status = Cancelled;
            plan.public.problem = Some(reason.into());
            cancelled.push(plan.public.clone());
        }
        for plan in cancelled {
            self.record(conn, actor, "space.todoCancelFollowup", &plan, now)
                .await?;
        }
        Ok(())
    }

    pub(super) async fn invalidate_followups(
        &mut self,
        conn: &mut SqliteConnection,
        actor: &str,
        now: DateTime<Utc>,
    ) -> Result<()> {
        // Persist revocation at the moment it happens, even if access is later restored.
        let revoked: std::collections::HashSet<_> = self
            .followups
            .iter()
            .filter(|plan| plan.pending() && self.validate_followup(plan).is_err())
            .map(|plan| plan.public.id.clone())
            .collect();
        self.cancel_pending_followups(conn, actor, now, "Todo 或执行授权已失效", |plan| {
            revoked.contains(&plan.public.id)
        })
        .await
    }

    fn validate_followup(&self, plan: &Plan) -> Result<usize> {
        ensure!(
            self.active_member(&plan.actor_id),
            "跟进发起人的空间成员资格已撤销"
        );
        let index = self
            .todos
            .iter()
            .position(|todo| todo.id == plan.public.todo_id)
            .context("原 Todo 不在此空间")?;
        let todo = &self.todos[index];
        ensure!(todo.status != Done, "原 Todo 已完成");
        ensure!(
            self.followup_scope(todo, &plan.public.agent_id)?
                == (Scope {
                    project_id: plan.public.project_id.clone(),
                    agent_id: plan.public.agent_id.clone(),
                    legacy_group_id: plan.legacy_group_id.clone(),
                }),
            "原执行授权已变更"
        );
        ensure!(!todo.done_when.trim().is_empty(), "原 Todo 缺少完成标准");
        Ok(index)
    }

    fn wait_reason(&self, plan: &Plan, index: usize, now: DateTime<Utc>) -> Option<&'static str> {
        if self.todos[index].status == InReview {
            return Some("等待原 Todo 的验收决定");
        }
        if self.runs.iter().any(|run| {
            run.public.todo_id == plan.public.todo_id
                && matches!(
                    run.public.status,
                    SpaceRunStatus::Running | SpaceRunStatus::Queued
                )
        }) {
            return Some("原 Todo 已有待接单或正在处理的执行");
        }
        let agent = self
            .agents
            .iter()
            .find(|agent| agent.public.id == plan.public.agent_id);
        match agent {
            Some(agent) if agent.is_online(now) && agent.supports_followups => None,
            Some(agent) if agent.is_online(now) => Some("等待支持协作跟进的 Worker 接入"),
            _ => Some("等待已授权的 Agent 执行设备上线"),
        }
    }
}

pub async fn deliver_followup(store: &Store, event: &Event, now: DateTime<Utc>) -> Result<()> {
    let trigger: Trigger = serde_json::from_value(event.payload.clone())?;
    ensure!(
        event.kind == FOLLOWUP_EVENT && event.key == event_key(&trigger.plan_id),
        "无效的协作跟进触发"
    );
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    let space: Option<Space> = Store::get_on(&mut *tx, KIND, &trigger.space_id).await?;
    let Some(mut space) = space else {
        automation::finish_on(&mut tx, event, Some("原协作空间不存在")).await?;
        tx.commit().await?;
        return Ok(());
    };
    let Some(index) = space
        .followups
        .iter()
        .position(|plan| plan.public.id == trigger.plan_id && plan.pending())
    else {
        automation::finish_on(&mut tx, event, None).await?;
        tx.commit().await?;
        return Ok(());
    };
    space.expire_runs(&mut tx, now).await?;
    let plan = &space.followups[index];
    let actor = plan.actor_id.clone();
    if now.timestamp_millis() < plan.public.at.timestamp_millis() {
        if automation::defer_on(&mut tx, event, plan.public.at, None, None).await? {
            tx.commit().await?;
        }
        return Ok(());
    }
    let validation = space.validate_followup(plan);
    let (status, problem, run_id) = match validation {
        Err(error) => (Cancelled, Some(error.to_string()), None),
        Ok(_) if plan.public.at + MAX_LATE <= now => {
            (Failed, Some("已超过跟进时间 7 天，请重新安排".into()), None)
        }
        Ok(todo_index) => {
            if let Some(reason) = space.wait_reason(plan, todo_index, now) {
                if automation::defer_on(&mut tx, event, now + RETRY, None, Some(reason)).await? {
                    let plan = &mut space.followups[index].public;
                    if plan.status != Waiting || plan.problem.as_deref() != Some(reason) {
                        plan.status = Waiting;
                        plan.problem = Some(reason.into());
                        let plan = plan.clone();
                        space
                            .record(&mut tx, &actor, "space.followupWaiting", &plan, now)
                            .await?;
                    }
                    space.save(&mut tx).await?;
                    tx.commit().await?;
                }
                return Ok(());
            }
            debug_assert!(matches!(space.todos[todo_index].status, Open | InProgress));
            let run = space
                .dispatch_followup(
                    &mut tx,
                    &actor,
                    todo_index,
                    plan.legacy_group_id.clone(),
                    plan.public.agent_id.clone(),
                    plan.public.note.clone(),
                    now,
                )
                .await?;
            (Dispatched, None, Some(run.id))
        }
    };
    // Neither a stale queue lease nor an ambiguous commit can create a second run.
    if automation::finish_on(&mut tx, event, problem.as_deref()).await? {
        let plan = &mut space.followups[index].public;
        plan.status = status;
        plan.problem = problem;
        plan.run_id = run_id;
        let plan = plan.clone();
        space
            .record(&mut tx, &actor, "space.followupResolved", &plan, now)
            .await?;
        space.save(&mut tx).await?;
        tx.commit().await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::spaces::tests::{owner, setup};
    use SpaceOperation::*;

    async fn fixture() -> (Store, std::path::PathBuf, Id, Id, Id, Id, String) {
        let (store, path, space) = setup().await;
        let invite = owner(&store, &space, AgentInvite { project_id: None }).await;
        let registration = redeem(
            &store,
            &space,
            invite.as_str().unwrap(),
            Redemption::Agent(SpaceAgentAccept {
                name: "worker".into(),
                runtime: RuntimeKind::Fake,
                project_id: None,
            }),
        )
        .await
        .unwrap();
        let agent = registration.agent_id.unwrap();
        let group = owner(
            &store,
            &space,
            GroupCreate {
                name: "group".into(),
            },
        )
        .await;
        let group = group["id"].as_str().unwrap().to_owned();
        owner(
            &store,
            &space,
            GroupSetAgents {
                group_id: group.clone(),
                agent_ids: vec![agent.clone()],
            },
        )
        .await;
        let todo = owner(
            &store,
            &space,
            TodoCreate {
                title: "Follow up".into(),
                description: "Inspect".into(),
                done_when: "Record observations".into(),
                project_id: None,
                parent_id: None,
            },
        )
        .await;
        let todo = todo["id"].as_str().unwrap().to_owned();
        (
            store,
            path,
            space,
            todo,
            group,
            agent,
            registration.credential,
        )
    }

    fn schedule(todo: &str, agent: &str, at: DateTime<Utc>) -> SpaceOperation {
        TodoScheduleFollowup {
            todo_id: todo.into(),
            version: 1,
            agent_id: agent.into(),
            at,
            note: "Check CI".into(),
        }
    }

    #[tokio::test]
    async fn archiving_a_project_cancels_its_pending_followup() {
        let (store, path, space, default_todo, _, default_agent, _) = fixture().await;
        let project = owner(
            &store,
            &space,
            ProjectCreate {
                name: "Release".into(),
            },
        )
        .await;
        let project_id = project["id"].as_str().unwrap().to_owned();
        let invite = owner(
            &store,
            &space,
            AgentInvite {
                project_id: Some(project_id.clone()),
            },
        )
        .await;
        let agent = redeem(
            &store,
            &space,
            invite.as_str().unwrap(),
            Redemption::Agent(SpaceAgentAccept {
                name: "release worker".into(),
                runtime: RuntimeKind::Fake,
                project_id: Some(project_id.clone()),
            }),
        )
        .await
        .unwrap()
        .agent_id
        .unwrap();
        let todo = owner(
            &store,
            &space,
            TodoCreate {
                title: "Release Todo".into(),
                description: String::new(),
                done_when: "Verified".into(),
                project_id: Some(project_id.clone()),
                parent_id: None,
            },
        )
        .await;
        let todo_id = todo["id"].as_str().unwrap();
        let at = Utc::now() + TimeDelta::minutes(2);
        owner(&store, &space, schedule(todo_id, &agent, at)).await;
        let leased = automation::claim(&store, at).await.unwrap().unwrap();
        owner(&store, &space, schedule(&default_todo, &default_agent, at)).await;

        owner(
            &store,
            &space,
            ProjectUpdate {
                project_id,
                name: None,
                review_policy: None,
                archived: Some(true),
            },
        )
        .await;
        deliver_followup(&store, &leased, at).await.unwrap();
        let view = owner(&store, &space, Get {}).await;
        assert_eq!(view["followups"][0]["status"], "cancelled");
        assert_eq!(view["followups"][0]["problem"], "项目已归档");
        assert_eq!(view["followups"][1]["status"], "scheduled");
        assert_eq!(view["runs"], json!([]));
        let result = operate(&store, &space, Access::Owner, schedule(todo_id, &agent, at)).await;
        assert_eq!(result.err().unwrap().to_string(), "项目已归档");
        store.pool().close().await;
        std::fs::remove_dir_all(path).unwrap();
    }

    #[tokio::test]
    async fn schedule_offline_restart_recover_and_dispatch_once() {
        let (store, path, space, todo, _, agent, token) = fixture().await;
        let at = Utc::now() + TimeDelta::seconds(5);
        let original = owner(&store, &space, schedule(&todo, &agent, at)).await;
        let plan = owner(&store, &space, schedule(&todo, &agent, at)).await;
        assert_ne!(plan["id"], original["id"]);
        assert!(automation::claim(&store, Utc::now())
            .await
            .unwrap()
            .is_none());
        let event = automation::claim(&store, at).await.unwrap().unwrap();
        assert_eq!(event.key, event_key(plan["id"].as_str().unwrap()));

        store.pool().close().await;
        let store = Store::open(&path.join("agenta.db")).await.unwrap();
        assert!(automation::recover(&store).await.unwrap().is_empty());
        // Scheduler may hold a stale event when a claim is replayed after restart.
        let replayed = automation::claim(&store, at).await.unwrap().unwrap();
        deliver_followup(&store, &event, at).await.unwrap();
        let view = owner(&store, &space, Get {}).await;
        assert_eq!(view["followups"][1]["status"], "scheduled");
        deliver_followup(&store, &replayed, at).await.unwrap();
        let view = owner(&store, &space, Get {}).await;
        assert_eq!(view["followups"][0]["status"], "cancelled");
        assert_eq!(view["followups"][1]["status"], "waiting");
        assert!(view["followups"][1]["problem"]
            .as_str()
            .unwrap()
            .contains("上线"));
        assert_eq!(view["runs"], json!([]));

        // Reopen a second time after persisting the offline wait.
        store.pool().close().await;
        let store = Store::open(&path.join("agenta.db")).await.unwrap();
        worker(
            &store,
            &space,
            &token,
            SpaceWorkerOperation::Claim {
                deferred_start: Some(true),
                project_id: None,
                followups: Some(true),
            },
        )
        .await
        .unwrap();
        let retry = automation::claim(&store, at + RETRY)
            .await
            .unwrap()
            .unwrap();
        let now = at + RETRY;
        let (a, b) = tokio::join!(
            deliver_followup(&store, &retry, now),
            deliver_followup(&store, &retry, now)
        );
        a.unwrap();
        b.unwrap();
        let view = owner(&store, &space, Get {}).await;
        assert_eq!(view["followups"][1]["status"], "dispatched");
        assert_eq!(view["followups"][1]["runId"], view["runs"][0]["id"]);
        assert_eq!(view["runs"].as_array().unwrap().len(), 1);
        assert_eq!(view["runs"][0]["todoId"], todo);
        assert_eq!(view["runs"][0]["status"], "queued");
        assert!(worker(
            &store,
            &space,
            &token,
            SpaceWorkerOperation::Claim {
                deferred_start: Some(true),
                project_id: None,
                followups: None,
            }
        )
        .await
        .unwrap()
        .is_null());
        let claim = worker(
            &store,
            &space,
            &token,
            SpaceWorkerOperation::Claim {
                deferred_start: Some(true),
                project_id: None,
                followups: Some(true),
            },
        )
        .await
        .unwrap();
        assert_eq!(claim["followupNote"], "Check CI");
        assert_eq!(claim["todoId"], todo);
        let result = || SpaceWorkerOperation::Result {
            run_id: claim["runId"].as_str().unwrap().into(),
            lease_id: claim["leaseId"].as_str().unwrap().into(),
            status: SpaceWorkerResultStatus::InReview,
            result: "Reviewed locally".into(),
        };
        assert!(worker(&store, &space, &token, result()).await.is_err());

        assert_eq!(
            owner(&store, &space, Get {}).await["runs"][0]["awaitingStart"],
            true
        );

        worker(
            &store,
            &space,
            &token,
            SpaceWorkerOperation::Heartbeat {
                run_id: claim["runId"].as_str().map(str::to_owned),
                lease_id: claim["leaseId"].as_str().map(str::to_owned),
                started: Some(true),
            },
        )
        .await
        .unwrap();
        worker(&store, &space, &token, result()).await.unwrap();
        worker(&store, &space, &token, result()).await.unwrap();
        let view = owner(&store, &space, Get {}).await;
        assert_eq!(view["todos"][0]["status"], "in_review");
        assert_eq!(view["runs"].as_array().unwrap().len(), 1);
        store.pool().close().await;
        std::fs::remove_dir_all(path).unwrap();
    }

    #[tokio::test]
    async fn cancelled_revoked_and_expired_followups_never_dispatch() {
        let (store, path, space, todo, group, agent, _) = fixture().await;
        let at = Utc::now() + TimeDelta::seconds(5);
        owner(&store, &space, schedule(&todo, &agent, at)).await;
        let claimed = automation::claim(&store, at).await.unwrap().unwrap();
        owner(
            &store,
            &space,
            TodoCancelFollowup {
                todo_id: todo.clone(),
                version: 1,
            },
        )
        .await;
        deliver_followup(&store, &claimed, at).await.unwrap();
        owner(&store, &space, schedule(&todo, &agent, at)).await;
        owner(
            &store,
            &space,
            GroupSetAgents {
                group_id: group.clone(),
                agent_ids: vec![],
            },
        )
        .await;
        assert!(
            operate(&store, &space, Access::Owner, schedule(&todo, &agent, at))
                .await
                .is_err()
        );
        owner(
            &store,
            &space,
            GroupSetAgents {
                group_id: group,
                agent_ids: vec![agent.clone()],
            },
        )
        .await;
        assert!(automation::claim(&store, at).await.unwrap().is_none());
        assert!(operate(
            &store,
            &space,
            Access::Owner,
            schedule(&todo, &agent, Utc::now())
        )
        .await
        .is_err());
        owner(&store, &space, schedule(&todo, &agent, at)).await;
        let late = automation::claim(&store, at + MAX_LATE)
            .await
            .unwrap()
            .unwrap();
        deliver_followup(&store, &late, at + MAX_LATE)
            .await
            .unwrap();
        let view = owner(&store, &space, Get {}).await;
        assert_eq!(view["followups"][0]["status"], "cancelled");
        assert_eq!(view["followups"][1]["status"], "cancelled");
        assert_eq!(view["followups"][2]["status"], "failed");
        assert_eq!(view["runs"], json!([]));
        store.pool().close().await;
        std::fs::remove_dir_all(path).unwrap();
    }
    #[tokio::test]
    async fn completion_and_revoked_initiator_invalidate_their_followups() {
        let (store, path, space, todo, _, agent, token) = fixture().await;
        let at = Utc::now() + TimeDelta::seconds(5);
        owner(&store, &space, schedule(&todo, &agent, at)).await;
        owner(
            &store,
            &space,
            TodoUpdate {
                todo_id: todo.clone(),
                version: 1,
                title: None,
                description: None,
                done_when: None,
                status: Some(Done),
                assignee_id: None,
                result: None,
            },
        )
        .await;
        let view = owner(&store, &space, Get {}).await;
        assert_eq!(view["followups"][0]["status"], "cancelled");
        assert!(automation::claim(&store, at).await.unwrap().is_none());

        let invite = owner(
            &store,
            &space,
            SpaceOperation::Invite {
                name: "planner".into(),
                project_id: None,
            },
        )
        .await;
        let member = redeem(&store, &space, invite.as_str().unwrap(), Redemption::Member)
            .await
            .unwrap();
        let member_access = || Access::Member(&member.credential);
        let Reply::Value(view) = operate(&store, &space, member_access(), Get {})
            .await
            .unwrap()
        else {
            panic!("expected snapshot");
        };
        let member_id = view["actorId"].as_str().unwrap().to_owned();
        let todo = owner(
            &store,
            &space,
            TodoCreate {
                title: "Member's plan".into(),
                description: String::new(),
                done_when: "Verified".into(),
                project_id: None,
                parent_id: None,
            },
        )
        .await;
        operate(
            &store,
            &space,
            member_access(),
            schedule(todo["id"].as_str().unwrap(), &agent, at),
        )
        .await
        .unwrap();
        worker(
            &store,
            &space,
            &token,
            SpaceWorkerOperation::Claim {
                deferred_start: Some(true),
                project_id: None,
                followups: Some(true),
            },
        )
        .await
        .unwrap();
        let event = automation::claim(&store, at).await.unwrap().unwrap();
        deliver_followup(&store, &event, at).await.unwrap();
        let claim = worker(
            &store,
            &space,
            &token,
            SpaceWorkerOperation::Claim {
                deferred_start: Some(true),
                project_id: None,
                followups: Some(true),
            },
        )
        .await
        .unwrap();
        assert!(claim["runId"].is_string());
        owner(&store, &space, MemberRevoke { member_id }).await;
        assert!(worker(
            &store,
            &space,
            &token,
            SpaceWorkerOperation::Heartbeat {
                run_id: claim["runId"].as_str().map(str::to_owned),
                lease_id: claim["leaseId"].as_str().map(str::to_owned),
                started: Some(true),
            }
        )
        .await
        .is_err());
        let view = owner(&store, &space, Get {}).await;
        assert_eq!(view["followups"][1]["status"], "failed");
        assert!(view["followups"][1]["problem"]
            .as_str()
            .unwrap()
            .contains("发起人"));
        assert_eq!(view["agents"][0]["active"], true);
        store.pool().close().await;
        std::fs::remove_dir_all(path).unwrap();
    }
}
