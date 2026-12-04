use super::*;
use agenta_core::service;
use agenta_protocol::{Effort, RuntimeKind};
use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    routing::post,
    Json, Router,
};
use tokio::{net::TcpListener, sync::Mutex, task::JoinHandle, time::timeout};

#[derive(Default)]
struct Hub {
    claim: Option<Value>,
    deferred_start: bool,
    followups: bool,
    claim_rejection: Option<StatusCode>,
    operations: Vec<Value>,
    failure: Option<StatusCode>,
    redirects: usize,
}

async fn mock_hub() -> (String, std::sync::Arc<Mutex<Hub>>, JoinHandle<()>) {
    let hub = std::sync::Arc::new(Mutex::new(Hub::default()));
    let router = Router::new()
        .route(
            "/spaces/test/agent-accept",
            post(|headers: HeaderMap, Json(body): Json<Value>| async move {
                assert_eq!(headers["authorization"], "Bearer invite-secret");
                assert_eq!(body, json!({"name": "Shared Fake", "runtime": "fake"}));
                Json(json!({"credential": "worker-secret", "agentId": "remote-agent"}))
            }),
        )
        .route(
            "/spaces/test/worker",
            post(
                |State(hub): State<std::sync::Arc<Mutex<Hub>>>,
                 headers: HeaderMap,
                 Json(body): Json<Value>| async move {
                    assert_eq!(headers["authorization"], "Bearer worker-secret");
                    let mut hub = hub.lock().await;
                    hub.operations.push(body.clone());
                    let failure = if body["deferredStart"] == true {
                        hub.claim_rejection.take().or(hub.failure)
                    } else {
                        hub.failure
                    };
                    if let Some(status) = failure {
                        return (
                            status,
                            Json(json!({"error": {"message": "untrusted error"}})),
                        )
                            .into_response();
                    }
                    let result = match body["operation"].as_str().unwrap() {
                        "claim" => hub.claim.take().unwrap_or(Value::Null),
                        "heartbeat" if body.get("runId").is_none() => {
                            if hub.followups {
                                json!({"deferredStart": true, "followups": true})
                            } else if hub.deferred_start {
                                json!({"deferredStart": true})
                            } else {
                                Value::Null
                            }
                        }
                        "heartbeat" | "result" => {
                            assert!(matches!(
                                (body["runId"].as_str(), body["leaseId"].as_str()),
                                (Some("run-stable"), Some("lease-stable"))
                                    | (Some("run-followup"), Some("lease-followup"))
                            ));
                            json!({})
                        }
                        other => panic!("unexpected operation {other}"),
                    };
                    Json(json!({"result": result})).into_response()
                },
            ),
        )
        .route(
            "/spaces/redirect/agent-accept",
            post(|| async { (StatusCode::TEMPORARY_REDIRECT, [("location", "/sink")]) }),
        )
        .route(
            "/sink",
            post(|State(hub): State<std::sync::Arc<Mutex<Hub>>>| async move {
                hub.lock().await.redirects += 1;
                StatusCode::OK
            }),
        )
        .with_state(hub.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    (base, hub, server)
}

async fn call(state: &AppState, method: &str, params: Value) -> Value {
    rpc::dispatch(state, method, Some(params))
        .await
        .unwrap_or_else(|error| panic!("{method}: {}", error.message))
}

async fn add_agent(state: &AppState) -> Agent {
    let agent = service::default_agent(RuntimeKind::Fake, "fake", Effort::Medium, "Shared Fake");
    state.store.save_agent(&agent).await.unwrap();
    // A shared conversation must not inherit this personal group's context or workspace.
    let group = service::default_group(&agent.id);
    state.store.save_group(&group).await.unwrap();
    let mut settings = state
        .store
        .settings(&state.home.to_string_lossy())
        .await
        .unwrap();
    settings.default_group_id = Some(group.id);
    state.store.save_settings(&settings).await.unwrap();
    agent
}

fn claim() -> Value {
    json!({
        "runId": "run-stable", "leaseId": "lease-stable", "todoId": "hub-todo",
        "title": "Implement ✓", "description": "goal with \n and \"quotes\"",
        "doneWhen": "criteria", "cwd": "/must-not-use", "agentId": "must-not-use",
    })
}

#[tokio::test]
async fn claim_confirm_run_and_publish_once_through_mock_hub() {
    let (base, hub, server) = mock_hub().await;
    let (state, runtime_events) = rpc::tests::fixture_with_events().await;
    let events = tokio::spawn(crate::events::consume(state.clone(), runtime_events));
    let mut stream = state.broadcast_tx.subscribe();
    let agent = add_agent(&state).await;
    call(
        &state,
        "spaceWorker.connect",
        json!({
            "inviteUrl": format!("{base}/spaces/test/agent-accept#invite-secret"),
            "agentId": agent.id, "workspaceId": null,
        }),
    )
    .await;
    let list = call(&state, "spaceWorker.list", json!({})).await;
    assert!(!list.to_string().contains("-secret"));
    let credential_path = path(&state).join("connections.json");
    assert_eq!(
        std::fs::metadata(credential_path)
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o600
    );
    assert_eq!(
        std::fs::metadata(path(&state))
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o700
    );
    let connection_id = list[0]["id"].as_str().unwrap();
    {
        let mut hub = hub.lock().await;
        hub.deferred_start = true;
        hub.claim = Some(claim());
    }

    tick(&state).await.unwrap();
    assert!(state.store.list_sessions().await.unwrap().is_empty());
    let waiting = call(&state, "spaceWorker.list", json!({})).await;
    assert_eq!(waiting[0]["run"]["status"], "pending");
    assert_eq!(
        hub.lock().await.operations.last().unwrap(),
        &json!({"operation": "claim", "deferredStart": true})
    );
    tick(&state).await.unwrap();
    assert!(hub
        .lock()
        .await
        .operations
        .last()
        .unwrap()
        .get("started")
        .is_none());
    assert_eq!(
        waiting[0]["run"]["description"],
        "goal with \n and \"quotes\""
    );
    assert_eq!(waiting[0]["source"], format!("{base}/spaces/test"));
    assert!(!waiting.to_string().contains("lease-stable"));

    let decision = json!({"connectionId": connection_id, "runId": "run-stable", "accept": true});
    let (first, second) = tokio::join!(
        rpc::dispatch(&state, "spaceWorker.respond", Some(decision.clone())),
        rpc::dispatch(&state, "spaceWorker.respond", Some(decision)),
    );
    let started = match (first, second) {
        (Ok(started), Err(_)) | (Err(_), Ok(started)) => started,
        other => panic!("expected exactly one session creation, got {other:?}"),
    };
    let session_id = started["sessionId"].as_str().unwrap();
    let session = state.store.get_session(session_id).await.unwrap().unwrap();
    assert_eq!(session.agent_id, agent.id);
    assert!(
        session.todo_id.is_none() && session.group_id.is_none() && session.workspace_id.is_none()
    );
    assert_eq!(
        session.worktree_path.as_deref().map(Path::new),
        Some(
            state
                .worktrees
                .root()
                .join("scratch")
                .join(session_id)
                .as_path()
        )
    );

    timeout(Duration::from_secs(10), async {
        loop {
            if let ServerEvent::SessionEvent { event } = stream.recv().await.unwrap() {
                if event.session_id == session_id && event.kind == SessionEventKind::TurnCompleted {
                    break;
                }
            }
        }
    })
    .await
    .unwrap();
    hub.lock().await.failure = Some(StatusCode::SERVICE_UNAVAILABLE);
    tick(&state).await.unwrap();
    let report = hub.lock().await.operations.last().unwrap().clone();
    assert_eq!(report["started"], true);
    let mut connections = load(&state).unwrap();
    assert!(connections[0].run.as_ref().unwrap().report_start);
    connections[0].retry_at = None;
    save(&state, &connections).unwrap();
    hub.lock().await.failure = None;
    tick(&state).await.unwrap();
    assert_eq!(hub.lock().await.operations.last().unwrap(), &report);
    assert!(!load(&state).unwrap()[0].run.as_ref().unwrap().report_start);
    assert_eq!(state.store.list_sessions().await.unwrap().len(), 1);
    let ready = call(&state, "spaceWorker.list", json!({})).await;
    assert_eq!(ready[0]["run"]["status"], "ready");
    let summary = ready[0]["run"]["summary"].as_str().unwrap();
    assert!(summary.contains("criteria"));
    assert!(!summary.contains("must-not-use") && !summary.contains("hub-todo"));
    assert!(hub
        .lock()
        .await
        .operations
        .iter()
        .all(|value| value["operation"] != "result"));

    let result = "Reviewed ✓\n\"safe\" \\ only";
    call(
        &state,
        "spaceWorker.publish",
        json!({
            "connectionId": connection_id, "runId": "run-stable", "result": result,
        }),
    )
    .await;
    // Reopen the database and worker journal with a fresh runtime manager.
    state.runtime_manager.stop_all().await;
    events.abort();
    state.store.pool().close().await;
    let store = agenta_core::Store::open(&state.home.join("agenta.db"))
        .await
        .unwrap();
    let (runtime_tx, _runtime_events) = tokio::sync::mpsc::unbounded_channel();
    let restarted = AppState {
        store,
        runtime_manager: agenta_runtime::RuntimeManager::new(
            runtime_tx,
            state.home.join("runtimes/codex"),
        ),
        space_worker_updates: Default::default(),
        ..state.clone()
    };
    hub.lock().await.failure = Some(StatusCode::SERVICE_UNAVAILABLE);
    tick(&restarted).await.unwrap();
    assert_eq!(
        load(&restarted).unwrap()[0]
            .run
            .as_ref()
            .unwrap()
            .view
            .status,
        RunStatus::Sending
    );
    {
        let mut connections = load(&restarted).unwrap();
        connections[0].retry_at = None;
        save(&restarted, &connections).unwrap();
    }
    hub.lock().await.failure = None;
    tick(&restarted).await.unwrap();
    let published = call(&restarted, "spaceWorker.list", json!({})).await;
    assert_eq!(published[0]["run"]["status"], "published");
    assert_eq!(
        hub.lock().await.operations.last().unwrap(),
        &json!({
            "operation": "result", "runId": "run-stable", "leaseId": "lease-stable",
            "status": "in_review", "result": result,
        })
    );

    hub.lock().await.claim = Some(claim());
    tick(&restarted).await.unwrap();
    let duplicate = call(&restarted, "spaceWorker.list", json!({})).await;
    assert_eq!(duplicate[0]["run"]["status"], "sending");
    assert_eq!(restarted.store.list_sessions().await.unwrap().len(), 1);
    call(
        &restarted,
        "spaceWorker.disconnect",
        json!({"connectionId": connection_id}),
    )
    .await;
    let operations = hub.lock().await.operations.len();
    tick(&restarted).await.unwrap();
    assert_eq!(operations, hub.lock().await.operations.len());
    assert!(load(&restarted).unwrap()[0].credential.is_none());
    restarted.store.pool().close().await;
    server.abort();
    tokio::fs::remove_dir_all(&state.home).await.unwrap();
}

#[tokio::test]
async fn claim_uses_the_legacy_shape_only_without_capability_or_after_schema_rejection() {
    let (base, hub, server) = mock_hub().await;
    let (state, _events) = rpc::tests::fixture_with_events().await;
    let agent = add_agent(&state).await;
    call(
        &state,
        "spaceWorker.connect",
        json!({
            "inviteUrl": format!("{base}/spaces/test/agent-accept#invite-secret"),
            "agentId": agent.id, "workspaceId": null,
        }),
    )
    .await;
    tick(&state).await.unwrap();
    assert_eq!(
        hub.lock().await.operations.last().unwrap(),
        &json!({"operation": "claim"})
    );

    {
        let mut hub = hub.lock().await;
        hub.operations.clear();
        hub.deferred_start = true;
        hub.claim_rejection = Some(StatusCode::SERVICE_UNAVAILABLE);
    }
    tick(&state).await.unwrap();
    assert_eq!(
        hub.lock().await.operations,
        vec![
            json!({"operation": "heartbeat"}),
            json!({"operation": "claim", "deferredStart": true})
        ]
    );

    {
        let mut hub = hub.lock().await;
        hub.operations.clear();
        hub.claim = Some(claim());
        hub.claim_rejection = Some(StatusCode::UNPROCESSABLE_ENTITY);
    }
    let mut connections = load(&state).unwrap();
    let peer = &mut connections[0];
    tick_peer(&state, peer).await.unwrap();
    let run = peer.active().unwrap();
    assert_eq!(run.view.status, RunStatus::Pending);
    assert!(!run.report_start);
    assert_eq!(
        hub.lock().await.operations,
        vec![
            json!({"operation": "heartbeat"}),
            json!({"operation": "claim", "deferredStart": true}),
            json!({"operation": "claim"}),
        ]
    );
    server.abort();
    state.store.pool().close().await;
    tokio::fs::remove_dir_all(&state.home).await.unwrap();
}

#[tokio::test]
async fn redirects_changed_scope_and_revoked_leases_cannot_start_local_sessions() {
    let (base, hub, server) = mock_hub().await;
    let (state, _events) = rpc::tests::fixture_with_events().await;
    let agent = add_agent(&state).await;
    let invite = |space: &str| format!("{base}/spaces/{space}/agent-accept#invite-secret");
    let refused = rpc::dispatch(
        &state,
        "spaceWorker.connect",
        Some(json!({
            "inviteUrl": invite("redirect"), "agentId": agent.id, "workspaceId": null,
        })),
    )
    .await
    .unwrap_err();
    assert!(!refused.message.contains("invite-secret"));
    assert_eq!(hub.lock().await.redirects, 0);
    assert!(load(&state).unwrap().is_empty());

    assert!(rpc::dispatch(
        &state,
        "spaceWorker.connect",
        Some(json!({
            "inviteUrl": invite("test"), "agentId": agent.id,
        }))
    )
    .await
    .is_err());
    let original = state.home.join("approved-workspace");
    tokio::fs::create_dir(&original).await.unwrap();
    let mut workspace = service::workspace_from_path(original.to_str().unwrap(), &state.store)
        .await
        .unwrap();
    state.store.save_workspace(&workspace).await.unwrap();
    call(
        &state,
        "spaceWorker.connect",
        json!({
            "inviteUrl": invite("test"), "agentId": agent.id, "workspaceId": workspace.id,
        }),
    )
    .await;
    hub.lock().await.claim = Some(claim());
    tick(&state).await.unwrap();
    let id = load(&state).unwrap()[0].id.clone();
    let response = json!({"connectionId": id, "runId": "run-stable", "accept": true});
    let replacement = state.home.join("unapproved-workspace");
    tokio::fs::create_dir(&replacement).await.unwrap();
    workspace.path = replacement.to_string_lossy().into_owned();
    state.store.save_workspace(&workspace).await.unwrap();
    assert!(
        rpc::dispatch(&state, "spaceWorker.respond", Some(response.clone()))
            .await
            .is_err()
    );
    assert!(state.store.list_sessions().await.unwrap().is_empty());
    workspace.path = original.to_string_lossy().into_owned();
    state.store.save_workspace(&workspace).await.unwrap();
    hub.lock().await.failure = Some(StatusCode::FORBIDDEN);
    assert!(rpc::dispatch(&state, "spaceWorker.respond", Some(response))
        .await
        .is_err());
    let list = call(&state, "spaceWorker.list", json!({})).await;
    assert_eq!(list[0]["status"], "revoked");
    assert_eq!(list[0]["run"]["status"], "lease_lost");
    assert!(state.store.list_sessions().await.unwrap().is_empty());
    assert!(load(&state).unwrap()[0].credential.is_none());
    server.abort();
    tokio::fs::remove_dir_all(&state.home).await.unwrap();
}

#[tokio::test]
async fn scoped_followup_reuses_only_the_authorized_project_worker_and_workspace() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let (mut hub, _) = rpc::tests::fixture_with_events().await;
    hub.port = listener.local_addr().unwrap().port();
    let router = crate::ws::router(hub.clone());
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });

    let (worker, runtime_events) = rpc::tests::fixture_with_events().await;
    let events = tokio::spawn(crate::events::consume(worker.clone(), runtime_events));
    let mut stream = worker.broadcast_tx.subscribe();
    let agent = add_agent(&worker).await;
    let space = call(&hub, "space.create", json!({"name": "Collaboration"})).await;
    let space_id = &space["id"];
    let mut jobs = vec![];
    for name in ["Release", "Maintenance"] {
        let project = call(
            &hub,
            "space.projectCreate",
            json!({
                "spaceId": space_id, "name": name,
            }),
        )
        .await;
        let project_id = project["id"].as_str().unwrap();
        let todo = call(
            &hub,
            "space.todoCreate",
            json!({
                "spaceId": space_id, "projectId": project_id, "title": name,
                "description": "", "doneWhen": "Verified on this project",
            }),
        )
        .await;

        let directory = worker.home.join(name);
        std::fs::create_dir(&directory).unwrap();
        let workspace = service::workspace_from_path(directory.to_str().unwrap(), &worker.store)
            .await
            .unwrap();
        worker.store.save_workspace(&workspace).await.unwrap();
        let invite = call(
            &hub,
            "space.agentInvite",
            json!({
                "spaceId": space_id, "projectId": project_id,
            }),
        )
        .await;
        let invitation = transport::invite(invite["url"].as_str().unwrap()).unwrap();
        assert_eq!(
            transport::post::<Value>(
                &invitation.source,
                "agent-accept",
                &invitation.token,
                &json!({"name": "Legacy client", "runtime": "fake"})
            )
            .await
            .unwrap_err(),
            HubError::Authorization,
        );
        let params = json!({
            "inviteUrl": invite["url"], "projectId": project_id,
            "agentId": agent.id, "workspaceId": workspace.id,
        });
        call(&worker, "spaceWorker.connect", params.clone()).await;
        assert!(rpc::dispatch(&worker, "spaceWorker.connect", Some(params))
            .await
            .is_err());
        jobs.push((project, todo, workspace));
    }

    recover(&worker).unwrap();
    tick(&worker).await.unwrap();
    let peers = load(&worker).unwrap();
    assert_eq!(peers.len(), 2);
    assert_eq!(peers[0].agent_id, peers[1].agent_id);
    assert_ne!(peers[0].remote_agent_id, peers[1].remote_agent_id);
    assert_ne!(peers[0].credential, peers[1].credential);
    let snapshot = call(&hub, "space.get", json!({"spaceId": space_id})).await;
    let public = call(&worker, "spaceWorker.list", json!({})).await;
    for (index, peer) in peers.iter().enumerate() {
        let project_id = &jobs[index].0["id"];
        assert_eq!(public[index]["projectId"], *project_id);
        assert_eq!(public[index]["workspacePath"], jobs[index].2.path);
        assert_eq!(
            snapshot["projects"][index + 1]["agentIds"],
            json!([peer.remote_agent_id])
        );
        assert_eq!(snapshot["agents"][index]["projectId"], *project_id);
        assert_eq!(snapshot["agents"][index]["name"], agent.name);
        assert_eq!(snapshot["agents"][index]["memberId"], snapshot["actorId"]);
        assert_eq!(snapshot["agents"][index]["runtime"], "fake");
    }
    for (index, (_, todo, _)) in jobs.iter().enumerate() {
        assert!(rpc::dispatch(
            &hub,
            "space.todoScheduleFollowup",
            Some(json!({
                "spaceId": space_id, "todoId": todo["id"], "version": 1,
                "agentId": peers[1 - index].remote_agent_id,
                "at": Utc::now() + chrono::Duration::minutes(1), "note": "Cross-project",
            }))
        )
        .await
        .is_err());

        let wrong = json!({
            "spaceId": space_id, "todoId": todo["id"], "version": 1,
            "agentId": peers[1 - index].remote_agent_id,
        });
        assert!(rpc::dispatch(&hub, "space.todoDispatch", Some(wrong))
            .await
            .is_err());
        call(
            &hub,
            "space.todoDispatch",
            json!({
                "spaceId": space_id, "todoId": todo["id"], "version": 1,
                "agentId": peers[index].remote_agent_id,
            }),
        )
        .await;
    }

    let legacy = call(&hub, "space.agentInvite", json!({"spaceId": space_id})).await;
    let legacy = transport::invite(legacy["url"].as_str().unwrap()).unwrap();
    let registration: Accepted = transport::post(
        &legacy.source,
        "agent-accept",
        &legacy.token,
        &json!({"name": "Legacy", "runtime": "fake"}),
    )
    .await
    .unwrap();
    let reply: Reply<Option<Claim>> = transport::post(
        &legacy.source,
        "worker",
        &registration.credential,
        &json!({"operation": "claim"}),
    )
    .await
    .unwrap();
    assert!(reply.result.is_none());
    assert_eq!(
        peers[0]
            .request::<Value>(json!({"operation": "claim"}))
            .await
            .unwrap_err(),
        HubError::Authorization,
    );

    tick(&worker).await.unwrap();
    let peers = load(&worker).unwrap();
    let (release, maintenance) = (&peers[0], &peers[1]);
    assert_eq!(release.active().unwrap().view.title, "Release");
    assert_eq!(maintenance.active().unwrap().view.title, "Maintenance");
    let forged = Claim {
        run_id: "foreign-run".into(),
        lease_id: "foreign-lease".into(),
        project_id: release.project_id.clone(),
        todo_id: None,
        followup_note: None,
        resume_run_id: None,
        title: "Wrong project".into(),
        description: String::new(),
        done_when: String::new(),
    };
    let mut candidate = load(&worker).unwrap().remove(1);
    assert!(receive_claim(&mut candidate, forged, true).is_err());
    assert_eq!(candidate.active().unwrap().view.title, "Maintenance");

    call(
        &hub,
        "space.agentRevoke",
        json!({
            "spaceId": space_id, "agentId": release.remote_agent_id,
        }),
    )
    .await;
    let release_run = release.active().unwrap();
    assert!(rpc::dispatch(
        &worker,
        "spaceWorker.respond",
        Some(json!({
            "connectionId": release.id, "runId": release_run.view.run_id, "accept": true,
        }))
    )
    .await
    .is_err());
    let run_id = &maintenance.active().unwrap().view.run_id;
    let started = call(
        &worker,
        "spaceWorker.respond",
        json!({
            "connectionId": maintenance.id, "runId": run_id, "accept": true,
        }),
    )
    .await;
    let session_id = started["sessionId"].as_str().unwrap();
    let session = worker.store.get_session(session_id).await.unwrap().unwrap();
    assert_eq!(session.workspace_id.as_ref(), Some(&jobs[1].2.id));
    let expected_cwd = std::fs::canonicalize(&jobs[1].2.path).unwrap();
    assert_eq!(
        session.worktree_path.as_deref().map(Path::new),
        Some(expected_cwd.as_path())
    );
    timeout(Duration::from_secs(10), async {
        loop {
            if let ServerEvent::SessionEvent { event } = stream.recv().await.unwrap() {
                if event.session_id == session_id && event.kind == SessionEventKind::TurnCompleted {
                    break;
                }
            }
        }
    })
    .await
    .unwrap();
    tick(&worker).await.unwrap();
    call(
        &worker,
        "spaceWorker.publish",
        json!({
            "connectionId": maintenance.id, "runId": run_id, "result": "Verified on Maintenance",
        }),
    )
    .await;
    tick(&worker).await.unwrap();
    let snapshot = call(&hub, "space.get", json!({"spaceId": space_id})).await;
    assert_eq!(snapshot["projects"][1]["agentIds"], json!([]));
    assert_eq!(
        snapshot["projects"][2]["agentIds"],
        json!([maintenance.remote_agent_id])
    );
    assert_eq!(snapshot["runs"][0]["status"], "failed");
    assert_eq!(snapshot["todos"][1]["submittedReviewPolicy"], "assignee");
    let at = Utc::now() + chrono::Duration::seconds(5);
    let mut plan = json!({
        "spaceId": space_id, "todoId": jobs[1].1["id"], "version": snapshot["todos"][1]["version"],
        "agentId": release.remote_agent_id, "at": at, "note": "Review one more CI case",
    });
    assert!(
        rpc::dispatch(&hub, "space.todoScheduleFollowup", Some(plan.clone()))
            .await
            .is_err()
    );
    plan["agentId"] = json!(maintenance.remote_agent_id);
    let plan = call(&hub, "space.todoScheduleFollowup", plan).await;
    assert_eq!(plan["projectId"], jobs[1].0["id"]);
    assert!(!plan.to_string().contains(&jobs[1].2.path));

    use agenta_core::{automation, spaces::deliver_followup};
    let event = automation::claim(&hub.store, at).await.unwrap().unwrap();
    deliver_followup(&hub.store, &event, at).await.unwrap();
    let waiting = call(&hub, "space.get", json!({"spaceId": space_id})).await;
    assert_eq!(waiting["runs"].as_array().unwrap().len(), 2);
    assert_eq!(waiting["followups"][0]["status"], "waiting");
    assert!(waiting["followups"][0]["problem"]
        .as_str()
        .unwrap()
        .contains("验收"));
    call(&hub, "space.todoReview", json!({
        "spaceId": space_id, "todoId": jobs[1].1["id"], "version": snapshot["todos"][1]["version"],
        "decision": "changes", "feedback": "Review one more case",
    })).await;
    let retry_at = at + chrono::Duration::seconds(15);
    let event = automation::claim(&hub.store, retry_at)
        .await
        .unwrap()
        .unwrap();
    deliver_followup(&hub.store, &event, retry_at)
        .await
        .unwrap();
    deliver_followup(&hub.store, &event, retry_at)
        .await
        .unwrap();
    let dispatched = call(&hub, "space.get", json!({"spaceId": space_id})).await;
    let resumed_run = &dispatched["runs"][2]["id"];
    assert_eq!(dispatched["runs"].as_array().unwrap().len(), 3);
    assert!(dispatched["runs"][2].get("groupId").is_none());
    assert_eq!(dispatched["followups"][0]["runId"], *resumed_run);
    tick(&worker).await.unwrap();
    let public = call(&worker, "spaceWorker.list", json!({})).await;
    assert_eq!(public[0]["status"], "revoked");
    assert_eq!(public[0]["run"]["status"], "lease_lost");
    assert_eq!(public[1]["run"]["status"], "pending");
    assert_eq!(public[1]["run"]["runId"], *resumed_run);
    assert_eq!(public[1]["run"]["followupNote"], "Review one more CI case");
    assert!(public[1]["run"]["sessionId"].is_null());
    assert_eq!(
        load(&worker).unwrap()[1]
            .active()
            .unwrap()
            .resume_run_id
            .as_ref(),
        Some(run_id)
    );

    let resumed = call(
        &worker,
        "spaceWorker.respond",
        json!({
            "connectionId": maintenance.id, "runId": resumed_run, "accept": true,
        }),
    )
    .await;
    assert_eq!(resumed["sessionId"], session_id);
    completed(&mut stream, session_id).await;
    tick(&worker).await.unwrap();
    let ready = call(&worker, "spaceWorker.list", json!({})).await;
    assert_eq!(ready[1]["run"]["status"], "ready");
    assert!(ready[1]["run"]["summary"]
        .as_str()
        .unwrap()
        .contains("Review one more CI case"));
    let snapshot = call(&hub, "space.get", json!({"spaceId": space_id})).await;
    assert_eq!(snapshot["todos"][1]["status"], "in_progress");
    call(
        &worker,
        "spaceWorker.publish",
        json!({
            "connectionId": maintenance.id, "runId": resumed_run, "result": "New CI case verified",
        }),
    )
    .await;
    tick(&worker).await.unwrap();
    let snapshot = call(&hub, "space.get", json!({"spaceId": space_id})).await;
    assert_eq!(snapshot["todos"][1]["status"], "in_review");
    assert_eq!(snapshot["todos"][1]["result"], "New CI case verified");
    assert_eq!(worker.store.list_sessions().await.unwrap().len(), 1);

    events.abort();
    server.abort();
    worker.runtime_manager.stop_all().await;
    for state in [hub, worker] {
        state.store.pool().close().await;
        std::fs::remove_dir_all(&state.home).unwrap();
    }
}

#[tokio::test]
async fn followup_requires_confirmation_and_only_offers_the_new_turn_for_publication() {
    let (base, hub, server) = mock_hub().await;
    let (state, runtime_events) = rpc::tests::fixture_with_events().await;
    let events = tokio::spawn(crate::events::consume(state.clone(), runtime_events));
    let mut stream = state.broadcast_tx.subscribe();
    let agent = add_agent(&state).await;
    call(
        &state,
        "spaceWorker.connect",
        json!({
            "inviteUrl": format!("{base}/spaces/test/agent-accept#invite-secret"),
            "agentId": agent.id, "workspaceId": null,
        }),
    )
    .await;
    let mut original = claim();
    original["todoId"] = json!("same-todo");
    hub.lock().await.claim = Some(original.clone());
    tick(&state).await.unwrap();
    let view = call(&state, "spaceWorker.list", json!({})).await;
    let connection_id = view[0]["id"].as_str().unwrap();
    let respond = |run_id| json!({"connectionId": connection_id, "runId": run_id, "accept": true});
    let opened = call(&state, "spaceWorker.respond", respond("run-stable")).await;
    let session_id = opened["sessionId"].as_str().unwrap();
    completed(&mut stream, session_id).await;
    tick(&state).await.unwrap();
    call(&state, "spaceWorker.publish", json!({
        "connectionId": connection_id, "runId": "run-stable", "result": "first reviewed summary",
    })).await;
    tick(&state).await.unwrap();
    let prior_events = state
        .store
        .list_events(session_id, None)
        .await
        .unwrap()
        .len();
    state.runtime_manager.stop_all().await;
    events.abort();
    state.store.pool().close().await;
    let (runtime_tx, runtime_events) = tokio::sync::mpsc::unbounded_channel();
    let restarted = AppState {
        store: agenta_core::Store::open(&state.home.join("agenta.db"))
            .await
            .unwrap(),
        runtime_manager: agenta_runtime::RuntimeManager::new(
            runtime_tx,
            state.home.join("runtimes/codex"),
        ),
        space_worker_updates: Default::default(),
        ..state.clone()
    };
    let events = tokio::spawn(crate::events::consume(restarted.clone(), runtime_events));
    recover(&restarted).unwrap();
    original["runId"] = json!("run-followup");
    original["leaseId"] = json!("lease-followup");
    original["followupNote"] = json!("Only examine the new CI run");
    original["resumeRunId"] = json!("run-stable");
    {
        let mut hub = hub.lock().await;
        hub.followups = true;
        // A Hub cannot redirect a run to another Todo's local receipt.
        let mut wrong = original.clone();
        wrong["todoId"] = json!("different-todo");
        hub.claim = Some(wrong);
    }
    tick(&restarted).await.unwrap();
    assert!(rpc::dispatch(
        &restarted,
        "spaceWorker.respond",
        Some(respond("run-followup"))
    )
    .await
    .is_err());
    // Replace the deliberately invalid claim in the test fixture.
    let mut peers = load(&restarted).unwrap();
    peers[0].seen.remove("run-followup");
    peers[0].run = None;
    save(&restarted, &peers).unwrap();
    hub.lock().await.claim = Some(original);
    tick(&restarted).await.unwrap();
    assert_eq!(
        restarted
            .store
            .list_events(session_id, None)
            .await
            .unwrap()
            .len(),
        prior_events
    );
    assert!(!restarted.runtime_manager.is_running(session_id).await);
    let premature = json!({
        "connectionId": connection_id, "runId": "run-followup", "result": "stale result",
    });
    assert!(
        rpc::dispatch(&restarted, "spaceWorker.publish", Some(premature))
            .await
            .is_err()
    );

    // Recover the exact journal state of a crash between persisting the start and sending.
    let mut peers = load(&restarted).unwrap();
    let run = peers[0].active_mut().unwrap();
    run.view.session_id = Some(session_id.into());
    run.view.status = RunStatus::Starting;
    run.after_seq = Some(
        restarted
            .store
            .list_events(session_id, None)
            .await
            .unwrap()
            .last()
            .unwrap()
            .seq,
    );
    let pending = std::mem::replace(&mut peers[0].run, None).unwrap();
    let mut interrupted = pending;
    observe_session(&restarted, &mut interrupted).await.unwrap();
    assert_eq!(interrupted.view.status, RunStatus::Sending);
    assert_eq!(interrupted.outcome.as_ref().unwrap().status, "failed");
    // The journal in this test still contains the pending claim.
    let opened = call(&restarted, "spaceWorker.respond", respond("run-followup")).await;
    assert_eq!(opened["sessionId"], session_id);
    completed(&mut stream, session_id).await;
    tick(&restarted).await.unwrap();
    let view = call(&restarted, "spaceWorker.list", json!({})).await;
    assert_eq!(view[0]["run"]["status"], "ready");
    assert!(view[0]["run"]["summary"]
        .as_str()
        .unwrap()
        .contains("Only examine the new CI run"));
    assert_eq!(restarted.store.list_sessions().await.unwrap().len(), 1);
    assert_eq!(
        hub.lock()
            .await
            .operations
            .iter()
            .filter(|op| op["operation"] == "result")
            .count(),
        1
    );
    call(&restarted, "spaceWorker.publish", json!({
        "connectionId": connection_id, "runId": "run-followup", "result": "second reviewed summary",
    })).await;
    tick(&restarted).await.unwrap();
    assert_eq!(
        hub.lock().await.operations.last().unwrap()["result"],
        "second reviewed summary"
    );
    restarted.runtime_manager.stop_all().await;
    restarted.store.pool().close().await;
    events.abort();
    server.abort();
    tokio::fs::remove_dir_all(&state.home).await.unwrap();
}

async fn completed(stream: &mut tokio::sync::broadcast::Receiver<ServerEvent>, session_id: &str) {
    timeout(Duration::from_secs(10), async {
        loop {
            if let ServerEvent::SessionEvent { event } = stream.recv().await.unwrap() {
                if event.session_id == session_id && event.kind == SessionEventKind::TurnCompleted {
                    break;
                }
            }
        }
    })
    .await
    .unwrap();
}
