use super::*;
use crate::rpc::dispatch;
use agenta_core::{todo_copies, Store};
use agenta_protocol::PublishTodoCopyParams;

#[tokio::test]
async fn personal_copy_is_a_projection_and_retries_after_the_hub_commits() {
    let mut state = fixture().await;
    let app = crate::ws::router(state.clone());
    let original = owner(
        &app,
        "todo.create",
        json!({
            "title": "Private title",
            "description": "private transcript /Users/developer/notes",
            "doneWhen": "private criteria",
            "tags": ["private tag"],
        }),
    )
    .await;
    let original_id = string(&original, "id");
    let space = owner(&app, "space.create", json!({"name": "Target"})).await;
    let space_id = string(&space, "id");
    let project = owner(
        &app,
        "space.projectCreate",
        json!({"spaceId": space_id, "name": "Review"}),
    )
    .await;
    let project_id = string(&project, "id");
    let fields = json!({
        "title": "Public title",
        "description": "",
        "doneWhen": "Edited public criteria",
        "evidenceLinks": ["https://example.test/share/plan"],
    });
    let params = json!({
        "todoId": original_id, "spaceId": space_id, "projectId": project_id, "fields": fields,
    });

    let (_, bad) = post(
        &app, "/rpc", "test-token", json!({
            "jsonrpc": "2.0", "id": 3, "method": "todo.publishCopy",
            "params": {
                "todoId": original_id, "spaceId": space_id, "projectId": project_id,
                "fields": {"title": "Unsafe", "description": "", "doneWhen": "", "evidenceLinks": ["file:///Users/private"]},
            },
        }),
    ).await;
    assert!(bad["error"].is_object());
    assert_eq!(
        owner(&app, "todo.listCopies", json!({"todoId": original_id})).await,
        json!([])
    );

    // Leave a durable intent, let the Hub commit once, then discard the reply.
    let pending = todo_copies::reserve(
        &state.store,
        serde_json::from_value::<PublishTodoCopyParams>(params.clone()).unwrap(),
        "Target".into(),
        "Review".into(),
    )
    .await
    .unwrap();
    let response = crate::spaces::desktop(
        &state,
        "space.todoCreateCopy",
        Some(json!({
            "spaceId": space_id, "projectId": project_id, "requestId": pending.key,
            "title": "Public title", "description": "https://example.test/share/plan\n",
            "doneWhen": "Edited public criteria",
        })),
    )
    .await
    .unwrap();
    let shared_id = string(&response, "id");
    assert_ne!(shared_id, original_id);

    drop(app);
    state.store.pool().close().await;
    state.store = Store::open(&state.home.join("agenta.db")).await.unwrap();
    let app = crate::ws::router(state.clone());
    let before = owner(&app, "todo.listCopies", json!({"todoId": original_id})).await;
    assert_eq!(before[0]["pendingFields"], fields);
    assert!(before[0]["sharedTodoId"].is_null());
    let mut changed = params.clone();
    changed["fields"]["title"] = json!("Different preview");
    assert!(dispatch(&state, "todo.publishCopy", Some(changed))
        .await
        .is_err());
    let (a, b) = tokio::join!(
        owner(&app, "todo.publishCopy", params.clone()),
        owner(&app, "todo.publishCopy", params)
    );
    assert_eq!(a, b);
    assert_eq!(a["sharedTodoId"], shared_id);
    assert_eq!(a["projectId"], project_id);
    assert!(a["pendingFields"].is_null());
    assert_eq!(
        owner(&app, "todo.listCopies", json!({"todoId": original_id})).await,
        json!([a])
    );
    assert_eq!(owner(&app, "todo.list", json!({})).await, json!([original]));

    let hub = owner(&app, "space.get", json!({"spaceId": space_id})).await;
    assert_eq!(hub["todos"].as_array().unwrap(), &[response]);
    let hub_json = hub.to_string();
    for private in [
        original_id,
        "private transcript",
        "/Users/developer",
        "private criteria",
        "private tag",
    ] {
        assert!(!hub_json.contains(private), "{private}");
    }
    let snapshot = &hub["todos"][0];
    assert_eq!(snapshot["title"], "Public title");
    assert_eq!(snapshot["description"], "https://example.test/share/plan\n");
    assert_eq!(snapshot["doneWhen"], "Edited public criteria");
    cleanup(state).await;
}

#[tokio::test]
async fn personal_copy_hub_receipts_obey_project_and_member_permissions() {
    let state = fixture().await;
    let app = crate::ws::router(state.clone());
    let space = owner(&app, "space.create", json!({"name": "Team"})).await;
    let space_id = string(&space, "id");
    let other = owner(&app, "space.create", json!({"name": "Other"})).await;
    let foreign = string(&other, "id");
    let project = owner(
        &app,
        "space.projectCreate",
        json!({"spaceId": space_id, "name": "Publish"}),
    )
    .await;
    let project_id = string(&project, "id");
    let (path, guest) = join(&app, space_id, "Publisher").await;
    let (_, colleague) = join(&app, space_id, "Colleague").await;
    let (_, snapshot) = member(&app, &path, &guest, "space.get", json!({})).await;
    let guest_id = string(&snapshot["result"], "actorId");

    let operation = "space.todoCreateCopy";
    let params = json!({
        "requestId": uuid::Uuid::new_v4(), "projectId": project_id,
        "title": "Approved", "description": "Approved body", "doneWhen": "",
    });
    let mut invalid = params.clone();
    invalid["projectId"] = json!(foreign);
    assert_eq!(
        member(&app, &path, &guest, operation, invalid).await.0,
        StatusCode::CONFLICT
    );
    let (status, created) = member(&app, &path, &guest, operation, params.clone()).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(created["result"]["updatedBy"], guest_id);
    assert_eq!(
        member(&app, &path, &colleague, operation, params.clone())
            .await
            .0,
        StatusCode::CONFLICT
    );
    let mut changed = params.clone();
    changed["description"] = json!("Changed content");
    assert_eq!(
        member(&app, &path, &guest, operation, changed).await.0,
        StatusCode::CONFLICT
    );

    owner(
        &app,
        "space.projectUpdate",
        json!({"spaceId": space_id, "projectId": project_id, "archived": true}),
    )
    .await;
    let mut new_request = params.clone();
    new_request["requestId"] = json!(uuid::Uuid::new_v4());
    assert_eq!(
        member(&app, &path, &guest, operation, new_request).await.0,
        StatusCode::CONFLICT
    );
    assert_eq!(
        member(&app, &path, &guest, operation, params.clone()).await,
        (StatusCode::OK, created)
    );

    owner(
        &app,
        "space.memberRevoke",
        json!({"spaceId": space_id, "memberId": guest_id}),
    )
    .await;
    assert_eq!(
        member(&app, &path, &guest, operation, params).await.0,
        StatusCode::UNAUTHORIZED
    );
    let snapshot = owner(&app, "space.get", json!({"spaceId": space_id})).await;
    assert_eq!(snapshot["todos"].as_array().unwrap().len(), 1);
    cleanup(state).await;
}
