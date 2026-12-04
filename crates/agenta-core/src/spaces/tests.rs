use super::*;
use SpaceOperation::*;
use SpaceWorkerOperation::Claim;

pub(super) async fn setup() -> (Store, std::path::PathBuf, Id) {
    let path = std::env::temp_dir().join(format!("agenta-space-{}", new_id()));
    let store = Store::open(&path.join("agenta.db")).await.unwrap();
    let space = create(&store, "Test").await.unwrap().id;
    (store, path, space)
}

pub(super) async fn owner(store: &Store, space: &str, operation: SpaceOperation) -> Value {
    match operate(store, space, Access::Owner, operation)
        .await
        .unwrap()
    {
        Reply::Value(value) => value,
        Reply::Invite { secret, .. } => json!(secret),
    }
}

#[tokio::test]
async fn a_lost_lease_fails_the_run_and_requires_explicit_redispatch() {
    let (store, path, space_id) = setup().await;
    let invite = owner(&store, &space_id, AgentInvite { project_id: None }).await;
    let registration = redeem(
        &store,
        &space_id,
        invite.as_str().unwrap(),
        Redemption::Agent(SpaceAgentAccept {
            name: "Worker".into(),
            runtime: RuntimeKind::Fake,
            project_id: None,
        }),
    )
    .await
    .unwrap();
    let agent_id = registration.agent_id.unwrap();
    let credential = registration.credential;

    let todo = owner(
        &store,
        &space_id,
        TodoCreate {
            title: "Todo".into(),
            description: String::new(),
            done_when: "Verified".into(),
            project_id: None,
            parent_id: None,
        },
    )
    .await;
    let todo_id = todo["id"].as_str().unwrap().to_owned();
    let group = owner(
        &store,
        &space_id,
        GroupCreate {
            name: "Group".into(),
        },
    )
    .await;
    let group_id = group["id"].as_str().unwrap().to_owned();
    owner(
        &store,
        &space_id,
        GroupSetAgents {
            group_id: group_id.clone(),
            agent_ids: vec![agent_id.clone()],
        },
    )
    .await;
    let dispatch = |version| TodoDispatch {
        todo_id: todo_id.clone(),
        version,
        group_id: Some(group_id.clone()),
        agent_id: agent_id.clone(),
    };
    let claim_work = |deferred_start| {
        worker(
            &store,
            &space_id,
            &credential,
            Claim {
                deferred_start,
                followups: None,
                project_id: None,
            },
        )
    };
    assert!(claim_work(None).await.unwrap().is_null());
    let first = owner(&store, &space_id, dispatch(1)).await;
    let claim: SpaceWorkerClaim =
        serde_json::from_value(claim_work(Some(true)).await.unwrap()).unwrap();
    assert_eq!(claim.run_id, first["runId"]);
    let waiting = owner(&store, &space_id, Get {}).await;
    assert_eq!(waiting["runs"][0]["awaitingStart"], true);
    assert_eq!(waiting["todos"][0]["version"], 2);
    assert!(claim_work(None).await.unwrap().is_null());

    // Advance the expiry sweep without waiting for a real lease to time out.
    let (mut tx, mut space, now) = load(&store, &space_id).await.unwrap();
    assert!(space.expire_runs(&mut tx, now + work::LEASE).await.unwrap());
    space.save(&mut tx).await.unwrap();
    tx.commit().await.unwrap();
    let expired = SpaceWorkerOperation::Result {
        run_id: claim.run_id,
        lease_id: claim.lease_id,
        status: SpaceWorkerResultStatus::InReview,
        result: "Too late".into(),
    };
    assert!(worker(&store, &space_id, &credential, expired)
        .await
        .is_err());
    assert!(claim_work(None).await.unwrap().is_null());
    let after = owner(&store, &space_id, Get {}).await;
    assert_eq!(after["runs"][0]["status"], "failed");
    assert!(after["runs"][0].get("awaitingStart").is_none());
    assert_eq!(after["todos"][0]["status"], "in_progress");

    let retry = owner(&store, &space_id, dispatch(2)).await;
    assert_ne!(retry["runId"], first["runId"]);
    let claim = claim_work(None).await.unwrap();
    assert_eq!(claim["runId"], retry["runId"]);
    let legacy = owner(&store, &space_id, Get {}).await;
    assert_eq!(legacy["runs"][1]["status"], "running");
    assert!(legacy["runs"][1].get("awaitingStart").is_none());

    store.pool().close().await;
    std::fs::remove_dir_all(path).unwrap();
}

#[tokio::test]
async fn legacy_space_migration_keeps_review_and_default_worker_authorization() {
    let (store, path, space_id) = setup().await;
    let (mut tx, space, _) = load(&store, &space_id).await.unwrap();
    let actor = &space.members[0].public.id;
    let agent_id = new_id();
    let todo_id = new_id();
    let group_id = new_id();
    let mut legacy = json!(space);
    legacy.as_object_mut().unwrap().remove("projects");
    legacy["todos"] = json!([{
        "id": todo_id, "title": "Old review", "description": "", "doneWhen": "Checks",
        "status": "in_review", "version": 3, "updatedAt": Utc::now(), "updatedBy": actor,
        "submittedBy": agent_id, "result": "Evidence",
    }]);
    legacy["groups"] = json!([{"id": group_id, "name": "Old group", "agentIds": [agent_id]}]);
    legacy["agents"] = json!([{
        "public": {"id": agent_id, "name": "Old agent", "memberId": actor,
            "runtime": "fake", "active": true, "online": false},
        "credential": collaboration::digest("legacy-credential"), "last_seen": null,
    }]);
    legacy["runs"] = json!([{
        "public": {"id": new_id(), "todoId": todo_id, "agentId": agent_id,
            "status": "in_review", "result": "Evidence", "groupId": group_id,
            "dispatchedBy": actor, "todoVersion": 2, "updatedAt": Utc::now()},
        "lease": null, "title": "Old review", "description": "", "done_when": "Checks",
    }]);
    Store::put_on(&mut *tx, KIND, &space_id, &legacy)
        .await
        .unwrap();
    tx.commit().await.unwrap();

    let migrated = owner(&store, &space_id, Get {}).await;
    assert_eq!(
        migrated["projects"],
        json!([{
            "id": migrated["defaultProjectId"], "name": "共享待办",
            "reviewPolicy": "two_person", "archived": false, "agentIds": [agent_id],
        }])
    );
    assert_eq!(
        migrated["todos"][0]["projectId"],
        migrated["defaultProjectId"]
    );
    assert_eq!(migrated["todos"][0]["submittedReviewPolicy"], "two_person");
    assert_eq!(migrated["runs"][0]["groupId"], group_id);
    assert!(migrated["agents"][0].get("projectId").is_none());
    assert_eq!(migrated, owner(&store, &space_id, Get {}).await);
    assert!(worker(
        &store,
        &space_id,
        "legacy-credential",
        Claim {
            deferred_start: None,
            project_id: None,
            followups: None,
        }
    )
    .await
    .unwrap()
    .is_null());
    owner(
        &store,
        &space_id,
        ProjectUpdate {
            project_id: migrated["defaultProjectId"].as_str().unwrap().into(),
            name: None,
            review_policy: Some(SpaceReviewPolicy::Assignee),
            archived: None,
        },
    )
    .await;
    assert!(operate(
        &store,
        &space_id,
        Access::Owner,
        TodoReview {
            todo_id,
            version: 3,
            decision: SpaceReviewDecision::Approve,
            feedback: None,
        }
    )
    .await
    .is_err());

    store.pool().close().await;
    std::fs::remove_dir_all(path).unwrap();
}
