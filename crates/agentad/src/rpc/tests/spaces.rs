mod todo_copies;

use super::{cleanup, fixture};
use axum::{
    body::{to_bytes, Body},
    http::{header, Method, Request, StatusCode},
    Router,
};
use serde_json::{json, Value};
use tower::ServiceExt;
use url::Url;

async fn post(app: &Router, route: &str, token: &str, params: Value) -> (StatusCode, Value) {
    let response = app
        .clone()
        .oneshot(
            Request::post(route)
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(params.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    let data =
        serde_json::from_slice(&bytes).unwrap_or_else(|_| json!(String::from_utf8_lossy(&bytes)));
    (status, data)
}

async fn owner(app: &Router, method: &str, params: Value) -> Value {
    let (status, json) = post(
        app,
        "/rpc",
        "test-token",
        json!({
            "jsonrpc": "2.0", "id": 1, "method": method, "params": params,
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(json["error"].is_null(), "{json}");
    json["result"].clone()
}

async fn member(
    app: &Router,
    path: &str,
    token: &str,
    method: &str,
    params: Value,
) -> (StatusCode, Value) {
    post(
        app,
        &format!("{path}/rpc"),
        token,
        json!({"method": method, "params": params}),
    )
    .await
}

fn string<'a>(json: &'a Value, key: &str) -> &'a str {
    json[key].as_str().unwrap()
}

fn invite(value: &Value) -> Url {
    Url::parse(string(value, "url")).unwrap()
}

async fn join(app: &Router, space: &str, name: &str) -> (String, String) {
    let link = invite(&owner(app, "space.invite", json!({"spaceId": space, "name": name})).await);
    let path = link.path().to_owned();
    let token = link.fragment().unwrap();
    let route = format!("{path}/join");
    let (status, response) = post(app, &route, token, json!({})).await;
    assert_eq!(status, StatusCode::OK, "{response}");
    assert_eq!(
        post(app, &route, token, json!({})).await.0,
        StatusCode::UNAUTHORIZED
    );
    (path, string(&response, "credential").to_owned())
}

async fn register(app: &Router, path: &str, member_token: &str, name: &str) -> (String, String) {
    let (status, json) = member(app, path, member_token, "space.agentInvite", json!({})).await;
    assert_eq!(status, StatusCode::OK, "{json}");
    let link = invite(&json["result"]);
    assert_eq!(link.path(), format!("{path}/agent-accept"));
    let params = json!({"name": name, "runtime": "fake"});
    let token = link.fragment().unwrap();
    let (status, json) = post(app, link.path(), token, params.clone()).await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(
        post(app, link.path(), token, params).await.0,
        StatusCode::UNAUTHORIZED
    );
    (
        string(&json, "agentId").to_owned(),
        string(&json, "credential").to_owned(),
    )
}

async fn require_two_person_review(app: &Router, space: &str) {
    let snapshot = owner(app, "space.get", json!({"spaceId": space})).await;
    owner(app, "space.projectUpdate", json!({
        "spaceId": space, "projectId": snapshot["defaultProjectId"], "reviewPolicy": "two_person",
    })).await;
}

#[tokio::test]
async fn spaces_http_isolates_credentials_private_todos_and_other_spaces() {
    let state = fixture().await;
    let app = crate::ws::router(state.clone());
    let private = agenta_protocol::Todo::new("Private data");
    state.store.save_todo(&private).await.unwrap();
    let a = owner(&app, "space.create", json!({"name": "Design"})).await;
    let b = owner(&app, "space.create", json!({"name": "Build"})).await;
    assert_eq!(owner(&app, "space.list", json!({})).await, json!([a, b]));
    let a = string(&a, "id");
    let b = string(&b, "id");
    let (path, guest) = join(&app, a, "Alex").await;
    let (status, result) = member(&app, &path, &guest, "space.get", json!({"spaceId": a})).await;
    assert_eq!(status, StatusCode::OK, "{result}");
    assert_eq!(result["result"]["role"], "member");
    assert_eq!(result["result"]["todos"], json!([]));
    assert!(!result.to_string().contains(&guest));
    let owner_view = owner(&app, "space.get", json!({"spaceId": a})).await;
    assert_ne!(owner_view["actorId"], result["result"]["actorId"]);
    assert_eq!(owner_view["role"], "owner");

    let (status, refused) = member(&app, &path, &guest, "space.get", json!({"spaceId": b})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(string(&refused["error"], "message").contains("spaceId"));
    let (status, refused) = member(
        &app,
        &format!("/spaces/{b}"),
        &guest,
        "space.get",
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert!(refused["error"]["message"].is_string());
    let foreign_todo = owner(
        &app,
        "space.todoCreate",
        json!({
            "spaceId": b, "title": "Foreign", "description": "", "doneWhen": "Verified",
        }),
    )
    .await;
    for todo_id in [private.id.clone(), string(&foreign_todo, "id").to_owned()] {
        let (status, result) = member(
            &app,
            &path,
            &guest,
            "space.todoUpdate",
            json!({
                "todoId": todo_id, "version": 1, "title": "Invalid",
            }),
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT, "{result}");
        assert!(result.get("result").is_none());
    }
    assert_eq!(
        member(
            &app,
            &path,
            &guest,
            "space.groupCreate",
            json!({"name": "Forbidden"})
        )
        .await
        .0,
        StatusCode::CONFLICT,
    );
    assert_eq!(
        member(&app, &path, &guest, "todo.list", json!({})).await.0,
        StatusCode::BAD_REQUEST,
    );
    assert_eq!(
        post(
            &app,
            "/rpc",
            &guest,
            json!({"jsonrpc": "2.0", "id": 1, "method": "space.list"})
        )
        .await
        .0,
        StatusCode::UNAUTHORIZED,
    );
    let (_, legacy_rpc) = post(&app, "/rpc", "test-token", json!({
        "jsonrpc": "2.0", "id": 1, "method": "todo.shareInvite", "params": {"todoId": private.id},
    })).await;
    assert_eq!(legacy_rpc["error"]["code"], -32601);

    for (route, expected) in [
        (path, StatusCode::OK),
        ("/spaces/page.js".into(), StatusCode::OK),
        ("/spaces/page.css".into(), StatusCode::OK),
        (format!("/collaboration/{a}"), StatusCode::NOT_FOUND),
    ] {
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::GET)
                    .uri(route)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), expected);
        if expected == StatusCode::OK {
            assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
            assert_eq!(response.headers()[header::REFERRER_POLICY], "no-referrer");
            assert!(response
                .headers()
                .contains_key(header::CONTENT_SECURITY_POLICY));
        }
    }
    cleanup(state).await;
}

#[tokio::test]
async fn spaces_member_updates_and_reviews_require_current_versions_and_distinct_actors() {
    let state = fixture().await;
    let app = crate::ws::router(state.clone());
    let space = owner(&app, "space.create", json!({"name": "Shared"})).await;
    let space = string(&space, "id");
    require_two_person_review(&app, space).await;
    let (path, alex) = join(&app, space, "Alex").await;
    let (_, jo) = join(&app, space, "Jo").await;
    let (status, todo) = member(
        &app,
        &path,
        &alex,
        "space.todoCreate",
        json!({
            "title": "Review", "description": "The objective", "doneWhen": "Tests pass",
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{todo}");
    let todo = &todo["result"];
    let id = string(todo, "id");
    let update = |token, description| {
        member(
            &app,
            &path,
            token,
            "space.todoUpdate",
            json!({
                "todoId": id, "version": todo["version"], "description": description,
            }),
        )
    };
    let (one, two) = tokio::join!(update(&alex, "Alex edit"), update(&jo, "Jo edit"));
    let ((good, saved), (bad, conflict)) = if one.0 == StatusCode::OK {
        (one, two)
    } else {
        (two, one)
    };
    assert_eq!(good, StatusCode::OK);
    assert_eq!(bad, StatusCode::CONFLICT);
    assert!(string(&conflict["error"], "message").contains("版本冲突"));
    assert_eq!(saved["result"]["version"], 2);
    assert_eq!(
        member(
            &app,
            &path,
            &alex,
            "space.todoUpdate",
            json!({
                "todoId": id, "version": 2, "status": "done",
            })
        )
        .await
        .0,
        StatusCode::CONFLICT,
    );

    let (_, alex_view) = member(&app, &path, &alex, "space.get", json!({})).await;
    let (_, jo_view) = member(&app, &path, &jo, "space.get", json!({})).await;
    let submit = |version| {
        member(
            &app,
            &path,
            &alex,
            "space.todoUpdate",
            json!({
                "todoId": id, "version": version, "status": "in_review", "result": "Tests passed",
            }),
        )
    };
    let review = |token, version, decision| {
        member(
            &app,
            &path,
            token,
            "space.todoReview",
            json!({
                "todoId": id, "version": version, "decision": decision, "feedback": "Check edge cases",
            }),
        )
    };
    let (status, submission) = submit(2).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        submission["result"]["submittedBy"],
        alex_view["result"]["actorId"]
    );
    assert_eq!(review(&alex, 3, "approve").await.0, StatusCode::CONFLICT);
    assert_eq!(review(&jo, 2, "approve").await.0, StatusCode::CONFLICT);
    let (status, changes) = review(&jo, 3, "changes").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(changes["result"]["status"], "in_progress");
    assert_eq!(
        changes["result"]["review"]["actorId"],
        jo_view["result"]["actorId"]
    );
    assert_eq!(changes["result"]["review"]["feedback"], "Check edge cases");
    assert_eq!(submit(4).await.0, StatusCode::OK);
    let (status, approved) = review(&jo, 5, "approve").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(approved["result"]["status"], "done");
    assert_eq!(approved["result"]["review"]["version"], 5);
    cleanup(state).await;
}

#[tokio::test]
async fn spaces_workers_run_only_their_leases_and_keep_obsolete_results_in_history() {
    let state = fixture().await;
    let app = crate::ws::router(state.clone());
    let space = owner(&app, "space.create", json!({"name": "Workers"})).await;
    let space = string(&space, "id");
    require_two_person_review(&app, space).await;
    let other = owner(&app, "space.create", json!({"name": "Other"})).await;
    let (path, alex) = join(&app, space, "Alex").await;
    let (_, jo) = join(&app, space, "Jo").await;
    let (_, view) = member(&app, &path, &alex, "space.get", json!({})).await;
    let alex_id = string(&view["result"], "actorId");
    let group = owner(
        &app,
        "space.groupCreate",
        json!({"spaceId": space, "name": "Group"}),
    )
    .await;
    let group = string(&group, "id");
    let (agent, token) = register(&app, &path, &alex, "Alex Worker").await;
    let (replacement, replacement_token) = register(&app, &path, &jo, "Jo Worker").await;
    owner(
        &app,
        "space.groupSetAgents",
        json!({
            "spaceId": space, "groupId": group, "agentIds": [agent],
        }),
    )
    .await;

    let todo = owner(&app, "space.todoCreate", json!({
        "spaceId": space, "title": "First", "description": "Old goal", "doneWhen": "Old criteria",
    })).await;
    let todo_id = string(&todo, "id");
    let dispatch = |todo_id, version, agent_id| {
        owner(
            &app,
            "space.todoDispatch",
            json!({
                "spaceId": space, "todoId": todo_id, "version": version, "groupId": group, "agentId": agent_id,
            }),
        )
    };
    let worker_path = format!("{path}/worker");
    let member_dispatch = |path, group_id, agent_id| {
        member(
            &app,
            path,
            &jo,
            "space.todoDispatch",
            json!({"todoId": todo_id, "version": 1, "groupId": group_id, "agentId": agent_id}),
        )
    };
    let (status, offline) = member_dispatch(&path, group, &agent).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert!(string(&offline["error"], "message").contains("离线"));

    for credential in [&token, &replacement_token] {
        assert_eq!(
            post(
                &app,
                &worker_path,
                credential,
                json!({"operation": "heartbeat"})
            )
            .await,
            (StatusCode::OK, json!({"result": {"deferredStart": true, "followups": true}})),
        );
    }
    let other_path = format!("/spaces/{}", string(&other, "id"));
    let other_group = owner(
        &app,
        "space.groupCreate",
        json!({
            "spaceId": other["id"], "name": "Other group",
        }),
    )
    .await;
    assert_eq!(
        member_dispatch(&other_path, group, &agent).await.0,
        StatusCode::UNAUTHORIZED
    );
    for (group_id, agent_id) in [(string(&other_group, "id"), &agent), (group, &replacement)] {
        let (status, refused) = member_dispatch(&path, group_id, agent_id).await;
        assert_eq!(status, StatusCode::CONFLICT);
        assert!(string(&refused["error"], "message").contains("未加入"));
    }
    let (status, run) = member_dispatch(&path, group, &agent).await;
    assert_eq!(status, StatusCode::OK, "{run}");
    let run = &run["result"];
    let (_, jo_view) = member(&app, &path, &jo, "space.get", json!({})).await;
    assert_eq!(
        jo_view["result"]["runs"][0]["dispatchedBy"],
        jo_view["result"]["actorId"]
    );
    owner(
        &app,
        "space.groupSetAgents",
        json!({
            "spaceId": space, "groupId": group, "agentIds": [agent, replacement],
        }),
    )
    .await;

    assert_eq!(
        member(&app, &path, &token, "space.get", json!({})).await.0,
        StatusCode::UNAUTHORIZED,
    );
    assert_eq!(
        post(&app, &worker_path, &alex, json!({"operation": "claim"}))
            .await
            .0,
        StatusCode::UNAUTHORIZED,
    );
    assert_eq!(
        post(
            &app,
            &format!("/spaces/{}/worker", string(&other, "id")),
            &token,
            json!({"operation": "claim"}),
        )
        .await
        .0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        post(
            &app,
            &worker_path,
            &replacement_token,
            json!({"operation":"claim"})
        )
        .await,
        (StatusCode::OK, json!({"result": null}))
    );
    let (status, claimed) = post(&app, &worker_path, &token, json!({"operation":"claim"})).await;
    assert_eq!(status, StatusCode::OK);
    let claimed = &claimed["result"];
    assert_eq!(claimed["runId"], run["runId"]);
    assert_eq!(claimed["doneWhen"], "Old criteria");
    assert_eq!(claimed["description"], "Old goal");
    let legacy = owner(&app, "space.get", json!({"spaceId": space})).await;
    assert_eq!(legacy["runs"][0]["status"], "running");
    assert!(legacy["runs"][0].get("awaitingStart").is_none());

    let result = |claim: &Value, text| {
        json!({
            "operation": "result", "runId": claim["runId"], "leaseId": claim["leaseId"],
            "status": "in_review", "result": text,
        })
    };
    assert_eq!(
        post(
            &app,
            &worker_path,
            &replacement_token,
            result(claimed, "Stolen")
        )
        .await
        .0,
        StatusCode::CONFLICT,
    );
    let mut wrong_lease = result(claimed, "Invalid");
    wrong_lease["leaseId"] = json!("wrong");
    assert_eq!(
        post(&app, &worker_path, &token, wrong_lease).await.0,
        StatusCode::CONFLICT
    );
    assert_eq!(
        post(
            &app,
            &worker_path,
            &token,
            json!({
                "operation": "heartbeat", "runId": claimed["runId"], "leaseId": claimed["leaseId"],
            })
        )
        .await
        .0,
        StatusCode::OK
    );

    let (status, revised) = member(
        &app,
        &path,
        &jo,
        "space.todoUpdate",
        json!({
            "todoId": todo_id, "version": 2, "doneWhen": "New criteria", "description": "New goal",
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{revised}");
    assert_eq!(revised["result"]["version"], 3);
    assert_eq!(
        post(
            &app,
            &worker_path,
            &token,
            result(claimed, "Obsolete evidence")
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        post(
            &app,
            &worker_path,
            &token,
            result(claimed, "Obsolete evidence")
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        post(
            &app,
            &worker_path,
            &token,
            result(claimed, "Different evidence")
        )
        .await
        .0,
        StatusCode::CONFLICT
    );
    let snapshot = owner(&app, "space.get", json!({"spaceId": space})).await;
    assert_eq!(snapshot["todos"][0]["status"], "in_progress");
    assert_eq!(snapshot["todos"][0]["version"], 3);
    assert_eq!(snapshot["todos"][0]["doneWhen"], "New criteria");
    assert!(snapshot["todos"][0].get("result").is_none());
    assert_eq!(snapshot["runs"][0]["todoVersion"], 2);
    assert_eq!(snapshot["runs"][0]["result"], "Obsolete evidence");

    let next = dispatch(todo_id, 3, &agent).await;
    let (_, claim) = post(
        &app,
        &worker_path,
        &token,
        json!({"operation":"claim", "deferredStart": true}),
    )
    .await;
    let replaced = &claim["result"];
    assert_eq!(replaced["runId"], next["runId"]);
    let mut heartbeat = json!({
        "operation": "heartbeat", "runId": replaced["runId"], "leaseId": replaced["leaseId"],
    });
    assert_eq!(
        post(&app, &worker_path, &token, heartbeat.clone()).await.0,
        StatusCode::OK,
    );
    heartbeat["started"] = json!(true);
    assert_eq!(
        post(&app, &worker_path, &replacement_token, heartbeat.clone())
            .await
            .0,
        StatusCode::CONFLICT,
    );
    let waiting = owner(&app, "space.get", json!({"spaceId": space})).await;
    let (_, jo_waiting) = member(&app, &path, &jo, "space.get", json!({})).await;
    assert_eq!(waiting["runs"][1]["awaitingStart"], true);
    assert_eq!(waiting["runs"], jo_waiting["result"]["runs"]);
    for _ in 0..2 {
        assert_eq!(
            post(&app, &worker_path, &token, heartbeat.clone()).await.0,
            StatusCode::OK,
        );
    }
    let started = owner(&app, "space.get", json!({"spaceId": space})).await;
    let (_, jo_started) = member(&app, &path, &jo, "space.get", json!({})).await;
    assert_eq!(started["runs"][1]["status"], "running");
    assert!(started["runs"][1].get("awaitingStart").is_none());
    assert_eq!(started["runs"], jo_started["result"]["runs"]);
    assert_eq!(started["todos"], waiting["todos"]);
    let starts: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM space_activity WHERE operation='space.workerStart'",
    )
    .fetch_one(state.store.pool())
    .await
    .unwrap();
    assert_eq!(starts, 1);
    let new_run = dispatch(todo_id, 4, &replacement).await;
    assert_eq!(
        post(
            &app,
            &worker_path,
            &token,
            result(replaced, "Superseded run")
        )
        .await
        .0,
        StatusCode::OK
    );
    let snapshot = owner(&app, "space.get", json!({"spaceId": space})).await;
    assert_eq!(snapshot["todos"][0]["status"], "in_progress");
    assert_eq!(snapshot["todos"][0]["version"], 5);
    assert_eq!(snapshot["runs"][1]["result"], "Superseded run");
    assert_eq!(snapshot["runs"][2]["status"], "queued");

    let (_, claim) = post(
        &app,
        &worker_path,
        &replacement_token,
        json!({"operation":"claim"}),
    )
    .await;
    let claim = &claim["result"];
    assert_eq!(claim["runId"], new_run["runId"]);
    assert_eq!(claim["doneWhen"], "New criteria");
    assert_eq!(
        post(
            &app,
            &worker_path,
            &replacement_token,
            result(claim, "Fresh evidence")
        )
        .await
        .0,
        StatusCode::OK
    );
    let retry = result(claim, "Fresh evidence");
    assert_eq!(
        post(&app, &worker_path, &replacement_token, retry.clone()).await,
        (StatusCode::OK, json!({"result": null}))
    );
    let mut wrong_status = retry.clone();
    wrong_status["status"] = json!("failed");
    assert_eq!(
        post(&app, &worker_path, &replacement_token, wrong_status)
            .await
            .0,
        StatusCode::CONFLICT
    );
    let snapshot = owner(&app, "space.get", json!({"spaceId": space})).await;
    assert_eq!(snapshot["todos"][0]["status"], "in_review");
    assert_eq!(snapshot["todos"][0]["version"], 6);
    assert_eq!(snapshot["todos"][0]["submittedBy"], replacement);
    assert_eq!(snapshot["todos"][0]["updatedBy"], replacement);
    let decision = json!({"todoId": todo_id, "version": 6, "decision": "approve"});
    assert_eq!(
        member(&app, &path, &jo, "space.todoReview", decision.clone())
            .await
            .0,
        StatusCode::CONFLICT
    );
    assert_eq!(
        member(&app, &path, &alex, "space.todoReview", decision)
            .await
            .0,
        StatusCode::OK
    );
    assert_eq!(
        post(&app, &worker_path, &replacement_token, retry).await.0,
        StatusCode::OK
    );
    let receipts: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM space_activity WHERE operation='space.workerResult'",
    )
    .fetch_one(state.store.pool())
    .await
    .unwrap();
    assert_eq!(receipts, 3);

    let queued = owner(
        &app,
        "space.todoCreate",
        json!({
            "spaceId": space, "title": "Queued", "description": "", "doneWhen": "Verified",
        }),
    )
    .await;
    dispatch(string(&queued, "id"), 1, &agent).await;
    let pending_invite = member(&app, &path, &alex, "space.agentInvite", json!({}))
        .await
        .1;
    owner(
        &app,
        "space.memberRevoke",
        json!({"spaceId": space, "memberId": alex_id}),
    )
    .await;
    assert_eq!(
        member(&app, &path, &alex, "space.get", json!({})).await.0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        post(&app, &worker_path, &token, json!({"operation":"claim"}))
            .await
            .0,
        StatusCode::UNAUTHORIZED
    );
    let link = invite(&pending_invite["result"]);
    assert_eq!(
        post(
            &app,
            link.path(),
            link.fragment().unwrap(),
            json!({
                "name": "Revoked member", "runtime": "fake",
            })
        )
        .await
        .0,
        StatusCode::UNAUTHORIZED
    );
    let snapshot = owner(&app, "space.get", json!({"spaceId": space})).await;
    assert_eq!(snapshot["runs"][3]["status"], "failed");
    assert_eq!(snapshot["groups"][0]["agentIds"], json!([replacement]));
    assert_eq!(snapshot["agents"][0]["active"], false);
    assert_eq!(snapshot["agents"][0]["online"], false);
    cleanup(state).await;
}

#[tokio::test]
async fn project_invites_preserve_space_membership_and_review_recovers_revoked_assignee() {
    let state = fixture().await;
    let app = crate::ws::router(state.clone());
    let space = owner(&app, "space.create", json!({"name": "Shared"})).await;
    let space = string(&space, "id");
    let view = owner(&app, "space.get", json!({"spaceId": space})).await;
    assert_eq!(
        view["projects"],
        json!([{
            "id": view["defaultProjectId"], "name": "共享待办",
            "reviewPolicy": "assignee", "archived": false, "agentIds": [],
        }])
    );
    let default_todo = owner(
        &app,
        "space.todoCreate",
        json!({
            "spaceId": space, "title": "Manual", "description": "", "doneWhen": "Checked",
        }),
    )
    .await;
    assert_eq!(default_todo["projectId"], view["defaultProjectId"]);
    assert_eq!(default_todo["assigneeId"], view["actorId"]);
    let done = owner(
        &app,
        "space.todoUpdate",
        json!({
            "spaceId": space, "todoId": default_todo["id"], "version": 1,
            "status": "done", "result": "Checked",
        }),
    )
    .await;
    assert_eq!(done["status"], "done");

    let project = owner(
        &app,
        "space.projectCreate",
        json!({"spaceId": space, "name": "Release"}),
    )
    .await;
    let project_id = string(&project, "id");
    let link = invite(
        &owner(
            &app,
            "space.invite",
            json!({
                "spaceId": space, "name": "Invited", "projectId": project_id,
            }),
        )
        .await,
    );
    assert_eq!(link.query(), Some(format!("project={project_id}").as_str()));
    let path = link.path();
    let (status, joined) = post(
        &app,
        &format!("{path}/join"),
        link.fragment().unwrap(),
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let invited = string(&joined, "credential");
    let (_, member_view) = member(&app, path, invited, "space.get", json!({})).await;
    assert_eq!(
        member_view["result"]["projects"].as_array().unwrap().len(),
        2
    );
    assert_eq!(member_view["result"]["todos"][0]["id"], default_todo["id"]);
    assert_eq!(
        member(
            &app,
            path,
            invited,
            "space.projectUpdate",
            json!({
                "projectId": project_id, "name": "Forbidden",
            })
        )
        .await
        .0,
        StatusCode::CONFLICT
    );
    for method in ["space.todoCreate", "space.agentInvite"] {
        let params = if method == "space.todoCreate" {
            json!({"projectId": "foreign", "title": "X", "description": "", "doneWhen": ""})
        } else {
            json!({"projectId": "foreign"})
        };
        assert_eq!(
            member(&app, path, invited, method, params).await.0,
            StatusCode::CONFLICT
        );
    }
    let (status, created) = member(
        &app,
        path,
        invited,
        "space.todoCreate",
        json!({
            "projectId": project_id, "title": "Pending", "description": "", "doneWhen": "Checked",
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let todo = &created["result"];
    assert_eq!(todo["assigneeId"], member_view["result"]["actorId"]);
    let id = &todo["id"];
    let (status, submitted) = member(
        &app,
        path,
        invited,
        "space.todoUpdate",
        json!({
            "todoId": id, "version": 1, "status": "in_review", "result": "Review evidence",
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(submitted["result"]["submittedReviewPolicy"], "assignee");

    let updated = owner(&app, "space.projectUpdate", json!({
        "spaceId": space, "projectId": project_id, "name": "Renamed", "reviewPolicy": "two_person",
    })).await;
    assert_eq!(updated["name"], "Renamed");
    let (path, other) = join(&app, space, "Reviewer").await;
    let (_, other_view) = member(&app, &path, &other, "space.get", json!({})).await;
    let other_id = &other_view["result"]["actorId"];
    let review = json!({"todoId": id, "version": 2, "decision": "approve"});
    assert_eq!(
        member(&app, &path, &other, "space.todoReview", review.clone())
            .await
            .0,
        StatusCode::CONFLICT
    );
    owner(
        &app,
        "space.memberRevoke",
        json!({
            "spaceId": space, "memberId": member_view["result"]["actorId"],
        }),
    )
    .await;
    assert_eq!(
        member(&app, &path, invited, "space.todoReview", review.clone())
            .await
            .0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        member(&app, &path, &other, "space.todoReview", review)
            .await
            .0,
        StatusCode::CONFLICT
    );
    let (status, recovered) = member(
        &app,
        &path,
        &other,
        "space.todoUpdate",
        json!({
            "todoId": id, "version": 2, "assigneeId": other_id,
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{recovered}");
    assert_eq!(recovered["result"]["status"], "in_review");
    assert_eq!(recovered["result"]["result"], "Review evidence");
    assert_eq!(recovered["result"]["submittedReviewPolicy"], "assignee");
    let (status, approved) = member(
        &app,
        &path,
        &other,
        "space.todoReview",
        json!({
            "todoId": id, "version": 3, "decision": "approve",
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{approved}");
    assert_eq!(approved["result"]["status"], "done");
    cleanup(state).await;
}

#[tokio::test]
async fn shared_child_todos_require_a_parent_in_the_same_project_and_complete_independently() {
    let state = fixture().await;
    let app = crate::ws::router(state.clone());
    let space = owner(&app, "space.create", json!({"name": "Shared"})).await;
    let space = string(&space, "id");
    let project = owner(
        &app,
        "space.projectCreate",
        json!({
            "spaceId": space, "name": "Project",
        }),
    )
    .await;
    let parent = owner(
        &app,
        "space.todoCreate",
        json!({
            "spaceId": space, "projectId": project["id"], "title": "Parent",
            "description": "", "doneWhen": "All done",
        }),
    )
    .await;
    let (path, member_token) = join(&app, space, "Child assignee").await;
    let create = |project_id: Value, parent_id: &Value| {
        member(
            &app,
            &path,
            &member_token,
            "space.todoCreate",
            json!({
                "projectId": project_id, "parentId": parent_id, "title": "Child",
                "description": "", "doneWhen": "Child done",
            }),
        )
    };
    assert_eq!(
        create(Value::Null, &parent["id"]).await.0,
        StatusCode::CONFLICT
    );
    assert_eq!(
        create(project["id"].clone(), &json!("missing")).await.0,
        StatusCode::CONFLICT
    );
    let (status, child) = create(project["id"].clone(), &parent["id"]).await;
    assert_eq!(status, StatusCode::OK, "{child}");
    let child = &child["result"];
    assert_eq!(child["parentId"], parent["id"]);
    assert_eq!(child["projectId"], parent["projectId"]);
    assert_ne!(child["assigneeId"], parent["assigneeId"]);

    let (status, result) = member(
        &app,
        &path,
        &member_token,
        "space.todoUpdate",
        json!({
            "todoId": child["id"], "version": 1, "status": "done", "result": "Child evidence",
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{result}");
    let historical = owner(&app, "space.get", json!({"spaceId": space})).await;
    assert_eq!(historical["todos"], json!([parent, result["result"]]));
    assert_eq!(historical["todos"][0]["status"], "open");
    assert_eq!(historical["todos"][1]["result"], "Child evidence");
    cleanup(state).await;
}

#[tokio::test]
async fn archiving_keeps_history_and_clears_unstarted_runs_and_agent_invites() {
    let state = fixture().await;
    let app = crate::ws::router(state.clone());
    let space = owner(&app, "space.create", json!({"name": "Shared"})).await;
    let space = string(&space, "id");
    let (path, member_token) = join(&app, space, "Operator").await;
    let worker_path = format!("{path}/worker");
    let project = owner(
        &app,
        "space.projectCreate",
        json!({
            "spaceId": space, "name": "Project",
        }),
    )
    .await;
    let project_id = &project["id"];
    assert_eq!(project["archived"], false);
    let create = |title| {
        json!({
            "spaceId": space, "projectId": project_id, "title": title,
            "description": "", "doneWhen": "Checked",
        })
    };
    let invitation = || async {
        let (status, result) = member(
            &app,
            &path,
            &member_token,
            "space.agentInvite",
            json!({
                "projectId": project_id,
            }),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{result}");
        invite(&result["result"])
    };
    let accept = async |link: Url| {
        post(
            &app,
            link.path(),
            link.fragment().unwrap(),
            json!({
                "projectId": project_id, "name": "Worker", "runtime": "fake",
            }),
        )
        .await
    };
    let pending_invite = invitation().await;
    let (status, worker) = accept(invitation().await).await;
    assert_eq!(status, StatusCode::OK, "{worker}");
    let token = string(&worker, "credential");
    let call_worker = |params| post(&app, &worker_path, token, params);
    let claim = || {
        call_worker(json!({
            "operation": "claim", "projectId": project_id, "deferredStart": true,
        }))
    };
    assert_eq!(claim().await.0, StatusCode::OK);

    let ready = owner(&app, "space.todoCreate", create("Ready")).await;
    let queued = owner(&app, "space.todoCreate", create("Queued")).await;
    let evidence = owner(&app, "space.todoCreate", create("Completed")).await;
    let evidence = owner(
        &app,
        "space.todoUpdate",
        json!({
            "spaceId": space, "todoId": evidence["id"], "version": 1,
            "status": "done", "result": "Previously delivered",
        }),
    )
    .await;
    let dispatch = |todo: &Value, version| {
        json!({
            "todoId": todo["id"], "version": version, "agentId": worker["agentId"],
        })
    };
    assert_eq!(
        member(
            &app,
            &path,
            &member_token,
            "space.todoDispatch",
            dispatch(&ready, 1)
        )
        .await
        .0,
        StatusCode::OK
    );
    let (status, leased) = claim().await;
    assert_eq!(status, StatusCode::OK);
    let lease = &leased["result"];
    assert_eq!(lease["todoId"], ready["id"]);
    assert_eq!(
        member(
            &app,
            &path,
            &member_token,
            "space.todoDispatch",
            dispatch(&queued, 1)
        )
        .await
        .0,
        StatusCode::OK
    );

    let archive = |archived| {
        owner(
            &app,
            "space.projectUpdate",
            json!({
                "spaceId": space, "projectId": project_id, "archived": archived,
            }),
        )
    };
    assert_eq!(archive(true).await["archived"], true);
    for (method, patch) in [
        ("space.todoUpdate", json!({"title": "Changed after archival"})),
        ("space.todoReview", json!({"decision": "approve"})),
    ] {
        let mut params = patch;
        params["todoId"] = evidence["id"].clone();
        params["version"] = evidence["version"].clone();
        let (status, denied) = member(&app, &path, &member_token, method, params).await;
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(denied["error"]["message"], "项目已归档");
    }
    assert_eq!(
        member(
            &app,
            &path,
            &member_token,
            "space.agentInvite",
            json!({
                "projectId": project_id,
            })
        )
        .await
        .0,
        StatusCode::CONFLICT
    );
    assert_eq!(
        accept(pending_invite.clone()).await.0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        member(
            &app,
            &path,
            &member_token,
            "space.todoCreate",
            create("Blocked")
        )
        .await
        .0,
        StatusCode::CONFLICT
    );
    assert_eq!(
        member(
            &app,
            &path,
            &member_token,
            "space.todoDispatch",
            dispatch(&queued, 2)
        )
        .await
        .0,
        StatusCode::CONFLICT
    );
    assert_eq!(call_worker(json!({
        "operation": "heartbeat", "runId": lease["runId"], "leaseId": lease["leaseId"], "started": true,
    })).await.0, StatusCode::CONFLICT);
    assert_eq!(claim().await, (StatusCode::OK, json!({"result": null})));

    let (status, view) = member(&app, &path, &member_token, "space.get", json!({})).await;
    assert_eq!(status, StatusCode::OK);
    let view = &view["result"];
    assert_eq!(view["projects"][1]["archived"], true);
    assert_eq!(view["todos"][2], evidence);
    assert_eq!(view["runs"][0]["status"], "failed");
    assert_eq!(view["runs"][1]["status"], "failed");

    let (_, rejected) = post(
        &app,
        "/rpc",
        "test-token",
        json!({
            "jsonrpc": "2.0", "id": 1, "method": "space.projectUpdate",
            "params": {"spaceId": space, "projectId": view["defaultProjectId"], "archived": true},
        }),
    )
    .await;
    assert!(string(&rejected["error"], "message").contains("默认项目不可归档"));
    assert_eq!(archive(false).await["archived"], false);
    assert_eq!(accept(pending_invite).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(claim().await, (StatusCode::OK, json!({"result": null})));
    assert_eq!(
        member(
            &app,
            &path,
            &member_token,
            "space.todoDispatch",
            dispatch(&queued, 2)
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(claim().await.1["result"]["todoId"], queued["id"]);
    cleanup(state).await;
}

async fn loopback(
    mut state: super::AppState,
) -> (super::AppState, Url, tokio::task::JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    state.port = listener.local_addr().unwrap().port();
    let origin = Url::parse(&format!("http://127.0.0.1:{}", state.port)).unwrap();
    let app = crate::ws::router(state.clone());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (state, origin, server)
}

async fn desktop_rpc(origin: &Url, token: &str, method: &str, params: Value) -> Value {
    crate::space_worker::transport::post_member(
        origin,
        "rpc",
        token,
        &json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}),
    )
    .await
    .unwrap()
}

#[tokio::test]
async fn desktop_member_join_lists_projects_and_preserves_hub_permissions_after_restart() {
    use std::os::unix::fs::PermissionsExt;
    let (hub, hub_origin, hub_server) = loopback(fixture().await).await;
    let (desktop, desktop_origin, desktop_server) = loopback(fixture().await).await;
    let hub_token = &hub.auth_token;
    let desktop_token = desktop.auth_token.clone();

    let mut local_space = desktop_rpc(
        &desktop_origin,
        &desktop_token,
        "space.create",
        json!({"name": "Desktop-owned"}),
    )
    .await;
    local_space = local_space["result"].take();
    let space = desktop_rpc(
        &hub_origin,
        hub_token,
        "space.create",
        json!({"name": "Hub-owned"}),
    )
    .await;
    let space = &space["result"];
    let scope = json!({"spaceId": space["id"]});
    let project = desktop_rpc(
        &hub_origin,
        hub_token,
        "space.projectCreate",
        json!({"spaceId": space["id"], "name": "Release"}),
    )
    .await;
    let project_id = &project["result"]["id"];
    let todo = desktop_rpc(
        &hub_origin,
        hub_token,
        "space.todoCreate",
        json!({
            "spaceId": space["id"], "projectId": project_id, "title": "Verify release",
            "description": "", "doneWhen": "Checked",
        }),
    )
    .await;
    assert_eq!(todo["result"]["projectId"], *project_id);
    let link = desktop_rpc(
        &hub_origin,
        hub_token,
        "space.invite",
        json!({
            "spaceId": space["id"], "projectId": project_id, "name": "Alex",
        }),
    )
    .await;
    let link = string(&link["result"], "url");
    let params = json!({"inviteUrl": link});
    let unsigned = crate::space_worker::transport::post_member::<Value>(
        &desktop_origin,
        "rpc",
        "invalid-token",
        &json!({
            "jsonrpc": "2.0", "id": 1, "method": "space.join", "params": params,
        }),
    )
    .await;
    assert_eq!(
        unsigned.unwrap_err(),
        crate::space_worker::transport::Error::Authorization
    );
    assert_eq!(
        desktop_rpc(&desktop_origin, &desktop_token, "space.list", json!({})).await["result"],
        json!([local_space])
    );
    let joined = desktop_rpc(
        &desktop_origin,
        &desktop_token,
        "space.join",
        params.clone(),
    )
    .await;
    assert_eq!(
        joined["result"],
        json!({"space": space, "projectId": project_id})
    );
    let credential_path = desktop.home.join("space-members/connections.json");
    assert_eq!(
        std::fs::metadata(&credential_path)
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o600
    );
    assert_eq!(
        std::fs::metadata(credential_path.parent().unwrap())
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o700
    );
    let saved: Value = serde_json::from_slice(&std::fs::read(&credential_path).unwrap()).unwrap();
    let credential = string(&saved[0], "credential");
    let invitation = Url::parse(link).unwrap();
    assert!(!saved.to_string().contains(invitation.fragment().unwrap()));
    assert!(!joined.to_string().contains(credential));
    assert_eq!(
        saved[0]["source"],
        format!("{}spaces/{}", hub_origin, string(space, "id"))
    );
    assert_eq!(
        desktop_rpc(
            &desktop_origin,
            &desktop_token,
            "space.join",
            params.clone()
        )
        .await["result"],
        joined["result"]
    );
    let local_view = desktop_rpc(
        &desktop_origin,
        &desktop_token,
        "space.get",
        json!({"spaceId": local_space["id"]}),
    )
    .await;
    assert_eq!(local_view["result"]["role"], "owner");

    let member = desktop_rpc(&desktop_origin, &desktop_token, "space.get", scope.clone()).await;
    assert!(!member.to_string().contains(credential));
    let member = &member["result"];
    assert_eq!(member["role"], "member");
    assert_eq!(member["projects"][1]["id"], *project_id);
    let member_id = &member["actorId"];
    let denied = desktop_rpc(
        &desktop_origin,
        &desktop_token,
        "space.projectCreate",
        json!({"spaceId": space["id"], "name": "Forbidden"}),
    )
    .await;
    assert!(denied["error"].is_object());
    let mutation = |version, title| {
        json!({
            "spaceId": space["id"], "todoId": todo["result"]["id"], "version": version, "title": title,
        })
    };
    let updated = desktop_rpc(
        &desktop_origin,
        &desktop_token,
        "space.todoUpdate",
        mutation(1, "Updated by Alex"),
    )
    .await;
    assert_eq!(updated["result"]["updatedBy"], *member_id);
    assert_eq!(
        desktop_rpc(&hub_origin, hub_token, "space.get", scope.clone()).await["result"]["todos"][0]
            ["title"],
        "Updated by Alex"
    );

    desktop_server.abort();
    let _ = desktop_server.await;
    desktop.store.pool().close().await;
    let restarted = super::AppState {
        store: agenta_core::Store::open(&desktop.home.join("agenta.db"))
            .await
            .unwrap(),
        auth_token: "rotated-desktop-auth".into(),
        ..desktop
    };
    let (restarted, origin, restarted_server) = loopback(restarted).await;
    let token = &restarted.auth_token;
    let list = desktop_rpc(&origin, token, "space.list", json!({})).await;
    assert_eq!(list["result"], json!([local_space, space]));
    assert!(!list.to_string().contains(credential));
    assert_eq!(
        desktop_rpc(&origin, token, "space.get", scope.clone()).await["result"]["actorId"],
        *member_id
    );
    let updated = desktop_rpc(
        &origin,
        token,
        "space.todoUpdate",
        mutation(2, "Updated after restart"),
    )
    .await;
    assert_eq!(updated["result"]["title"], "Updated after restart");

    let revoked = desktop_rpc(
        &hub_origin,
        hub_token,
        "space.memberRevoke",
        json!({
            "spaceId": space["id"], "memberId": member_id,
        }),
    )
    .await;
    assert!(revoked["error"].is_null());
    for (method, params) in [
        ("space.get", scope.clone()),
        ("space.todoUpdate", mutation(3, "Must not update")),
        ("space.join", params),
    ] {
        let reply = desktop_rpc(&origin, token, method, params).await;
        assert!(reply["result"].is_null());
        assert!(reply["error"].is_object());
        assert!(!reply.to_string().contains(credential));
    }
    assert_eq!(
        desktop_rpc(&hub_origin, hub_token, "space.get", scope).await["result"]["todos"][0]
            ["title"],
        "Updated after restart"
    );
    restarted_server.abort();
    hub_server.abort();
    cleanup(restarted).await;
    cleanup(hub).await;
}

#[tokio::test]
async fn desktop_member_transport_never_follows_redirects_or_returns_echoed_credentials() {
    use axum::{extract::State, response::IntoResponse, routing::post as route_post, Json};
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };

    let sink_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let redirect_url = format!("http://{}/capture", sink_listener.local_addr().unwrap());
    let hits = Arc::new(AtomicUsize::new(0));
    let sink = Router::new()
        .route(
            "/capture",
            route_post(|State(hits): State<Arc<AtomicUsize>>| async move {
                hits.fetch_add(1, Ordering::Relaxed);
                StatusCode::OK
            }),
        )
        .with_state(hits.clone());
    let sink_server = tokio::spawn(async move { axum::serve(sink_listener, sink).await.unwrap() });

    let hub_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let hub_address = hub_listener.local_addr().unwrap();
    let space_id = uuid::Uuid::new_v4().to_string();
    let secret = "x".repeat(72);
    let redemption = json!({"space": {"id": space_id, "name": "Scope"}, "credential": secret});
    let compromised = Router::new()
        .route("/spaces/{id}/join", route_post(move || async move { Json(redemption) }))
        .route("/spaces/{id}/rpc", route_post(move |headers: axum::http::HeaderMap, Json(body): Json<Value>| async move {
            if body["method"] == "space.get" {
                Json(json!({"result": {"credential": headers["authorization"].to_str().unwrap()}})).into_response()
            } else {
                (StatusCode::TEMPORARY_REDIRECT, [(header::LOCATION, redirect_url)]).into_response()
            }
        }));
    let hub_server =
        tokio::spawn(async move { axum::serve(hub_listener, compromised).await.unwrap() });
    let state = fixture().await;
    let app = crate::ws::router(state.clone());
    owner(
        &app,
        "space.join",
        json!({"inviteUrl": format!("http://{hub_address}/spaces/{space_id}#{}", "i".repeat(72))}),
    )
    .await;
    for (method, params) in [
        ("space.get", json!({"spaceId": space_id})),
        (
            "space.todoCreate",
            json!({"spaceId": space_id, "title": "Test", "description": "", "doneWhen": "Test"}),
        ),
    ] {
        let (_, reply) = post(
            &app,
            "/rpc",
            "test-token",
            json!({
                "jsonrpc": "2.0", "id": 1, "method": method, "params": params,
            }),
        )
        .await;
        assert!(reply["error"].is_object());
        assert!(!reply.to_string().contains(&secret));
    }
    assert_eq!(hits.load(Ordering::Relaxed), 0);
    hub_server.abort();
    sink_server.abort();
    cleanup(state).await;
}
