use super::*;

async fn deliver_issue(state: &AppState, id: &str) -> Todo {
    let event = serde_json::from_value(json!({
        "source": "github", "externalId": id, "title": "Release ticket",
        "body": "", "mentions": [], "labels": ["agenta"], "workspaceId": null,
        "receivedAt": Utc::now(), "raw": {}
    }))
    .unwrap();
    let _update = state.session_updates.lock().await;
    crate::sources::deliver(state, event).await.unwrap();
    state
        .store
        .list_todos()
        .await
        .unwrap()
        .into_iter()
        .find(|todo| todo.source.as_ref().and_then(|s| s.external_id.as_deref()) == Some(id))
        .unwrap()
}

#[tokio::test]
async fn rule_edits_reach_capture_and_sources_and_preserve_other_rules() {
    let state = fixture().await;
    let seed = service::complete_onboarding(
        &state.store,
        &CompleteOnboardingParams {
            reasoning_effort: None,
            runtime: RuntimeKind::Fake,
            model: "fake".into(),
            effort: Effort::Low,
            working_dir: None,
            agent_name: None,
        },
        &state.home.to_string_lossy(),
    )
    .await
    .unwrap();
    let default_id = seed.settings.default_group_id.unwrap();
    let original = seed.router.unwrap().rules.remove(0);
    let (specific, _) = team(&state, "Release", vec![]).await;
    let mut rule = json!({
        "id": new_id(), "name":"Release team", "enabled":true, "priority":3,
        "matchKind":"keyword", "matchValue":"old trigger", "groupId":specific.id,
    });
    let other = json!({
        "id": new_id(), "name":"Separate rule", "enabled":true, "priority":2,
        "matchKind":"regex", "matchValue":"^unrelated$", "groupId":specific.id,
    });
    let save = |rule| dispatch(&state, "router.saveRule", Some(rule));
    let mut broadcasts = state.broadcast_tx.subscribe();
    let (first, second) = tokio::join!(save(rule.clone()), save(other.clone()));
    assert!(first.unwrap()["rules"].as_array().unwrap().contains(&rule));
    assert!(second.unwrap()["rules"]
        .as_array()
        .unwrap()
        .contains(&other));
    for _ in 0..2 {
        assert!(matches!(
            broadcasts.try_recv().unwrap(),
            ServerEvent::Bootstrap { .. }
        ));
    }
    rule["matchValue"] = json!("release ticket");
    let updated = save(rule.clone()).await.unwrap();
    let ServerEvent::Bootstrap { bootstrap } = broadcasts.try_recv().unwrap() else {
        panic!("expected updated settings")
    };
    assert_eq!(json!(bootstrap.router.unwrap()), updated);
    let rules = updated["rules"].as_array().unwrap();
    assert_eq!(rules.len(), 3);
    assert!(rules.contains(&json!(original)));
    assert!(rules.contains(&other));
    assert!(rules.contains(&rule));

    let suggest = || {
        dispatch(
            &state,
            "router.suggest",
            Some(json!({"text":"Release ticket"})),
        )
    };
    assert_eq!(suggest().await.unwrap()["groupId"], specific.id);
    assert_eq!(
        deliver_issue(&state, "issue-1").await.group_id.as_ref(),
        Some(&specific.id)
    );
    let delete = || dispatch(&state, "router.deleteRule", Some(json!({"id":rule["id"]})));
    let deleted = delete().await.unwrap();
    assert_eq!(deleted["rules"], json!([original, other]));
    assert_eq!(delete().await.unwrap(), deleted);
    assert_eq!(suggest().await.unwrap()["groupId"], default_id);
    assert_eq!(
        deliver_issue(&state, "issue-2").await.group_id.as_ref(),
        Some(&default_id)
    );
    cleanup(state).await;
}

#[tokio::test]
async fn invalid_rule_edits_leave_the_stored_role_intact() {
    let state = fixture().await;
    let project = workspace(&state, "Project").await;
    let (group, lead) = team(&state, "Restricted", vec!["other-project".into()]).await;
    let original = RouterRole {
        agent_id: lead.agent_id,
        rules: vec![],
    };
    state.store.save_router(&original).await.unwrap();
    let base = json!({"id":"old-id", "name":"test", "enabled":true, "priority":5,
        "matchKind":"keyword", "matchValue":"hello", "groupId":group.id});
    for change in [
        json!({"id":" "}),
        json!({"name":" "}),
        json!({"matchValue":" "}),
        json!({"groupId":"missing"}),
        json!({"matchKind":"regex", "matchValue":"("}),
        json!({"matchKind":"source", "matchValue":"unknown"}),
        json!({"matchKind":"workspace", "matchValue":"missing"}),
        json!({"matchKind":"workspace","matchValue":project.id}),
    ] {
        let mut value = base.clone();
        value
            .as_object_mut()
            .unwrap()
            .extend(change.as_object().unwrap().clone());
        let err = dispatch(&state, "router.saveRule", Some(value))
            .await
            .unwrap_err();
        assert_eq!(err.code, -32602);
    }
    assert!(
        dispatch(&state, "router.deleteRule", Some(json!({"id":" "})))
            .await
            .is_err()
    );
    assert_eq!(
        json!(state.store.router().await.unwrap().unwrap()),
        json!(original)
    );
    cleanup(state).await;
}
