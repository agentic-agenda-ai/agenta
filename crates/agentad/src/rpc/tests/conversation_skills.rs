use super::*;
use tokio::fs;

const LIST: &str = "runtime.conversationSkills";
const DETAIL: &str = "runtime.conversationSkill";
const CONTENT: &str = "---\nname: fixture-skill\ndescription: An installed skill\n---\n# Fixture\n";

async fn install(root: &Path, name: &str, contents: &str) -> PathBuf {
    let directory = root.join("skills").join(name);
    fs::create_dir_all(&directory).await.unwrap();
    let path = directory.join("SKILL.md");
    fs::write(&path, contents).await.unwrap();
    path.canonicalize().unwrap()
}

async fn detail(state: &AppState, scope: &Value, name: &str) -> Result<Value, RpcError> {
    let mut params = scope.clone();
    params["name"] = json!(name);
    dispatch(state, DETAIL, Some(params)).await
}

#[tokio::test]
async fn draft_list_and_detail_share_todo_workspace_and_current_grants() {
    let state = fixture().await;
    let project = workspace(&state, "project").await;
    let other = workspace(&state, "other").await;
    let (mut group, mut member) = team(&state, "lead", vec![project.id.clone()]).await;
    let mut agent = state
        .store
        .get_agent(&member.agent_id)
        .await
        .unwrap()
        .unwrap();
    agent.skill_isolation = true;
    agent.skills = vec!["fixture-skill".into()];
    group.granted_skills = vec!["fixture-group".into()];
    member.extra_skills = vec!["fixture-member".into()];
    state.store.save_agent(&agent).await.unwrap();
    state.store.save_group(&group).await.unwrap();
    state.store.save_membership(&member).await.unwrap();
    let mut todo = Todo::new("Skill preview");
    todo.group_id = Some(group.id.clone());
    todo.workspace_ids = vec![project.id.clone()];
    state.store.save_todo(&todo).await.unwrap();

    let root = Path::new(&project.path).join(".agents");
    let path = install(&root, "fixture-skill", CONTENT).await;
    install(&root, "fixture-denied", "secret").await;
    install(&state.codex_source_home, "fixture-skill", "fallback").await;
    install(&state.codex_source_home, "fixture-group", "group").await;
    install(&state.codex_source_home, "fixture-member", "member").await;
    let scope = json!({"agentId":agent.id, "todoId":todo.id});
    let list = dispatch(&state, LIST, Some(scope.clone())).await.unwrap();
    assert_eq!(list.as_array().unwrap().len(), 3);
    assert_eq!(
        list[2],
        json!({
            "name":"fixture-skill", "description":"An installed skill", "path":path
        })
    );
    for item in list.as_array().unwrap() {
        let mut result = detail(&state, &scope, item["name"].as_str().unwrap())
            .await
            .unwrap();
        let content = result.as_object_mut().unwrap().remove("content").unwrap();
        assert_eq!(result, *item);
        if item["name"] == "fixture-skill" {
            assert_eq!(content, CONTENT);
        }
    }
    member.extra_skills.clear();
    state.store.save_membership(&member).await.unwrap();
    for name in ["fixture-member", "fixture-denied", "fixture-missing"] {
        assert_eq!(detail(&state, &scope, name).await.unwrap_err().code, -32004);
    }
    let temporary = json!({"agentId":agent.id,"todoId":todo.id,"temporaryWorkspace":true});
    assert_eq!(
        detail(&state, &temporary, "fixture-skill").await.unwrap()["content"],
        "fallback"
    );
    let blocked = json!({"agentId":agent.id,"groupId":group.id,"workspaceId":other.id});
    let error = dispatch(&state, LIST, Some(blocked.clone()))
        .await
        .unwrap_err();
    assert_eq!(error.code, -32602);
    assert_eq!(
        detail(&state, &blocked, "fixture-skill")
            .await
            .unwrap_err()
            .message,
        error.message
    );
    cleanup(state).await;
}

#[tokio::test]
async fn session_uses_its_pinned_account_runtime_and_worktree_until_archived() {
    let state = fixture().await;
    let (mut group, member) = team(&state, "lead", Vec::new()).await;
    group.granted_skills = vec!["fixture-skill".into(), "fixture-account".into()];
    state.store.save_group(&group).await.unwrap();
    let mut session = launch(
        &state,
        json!({"agentId":member.agent_id,"groupId":group.id,"temporaryWorkspace":true}),
    )
    .await
    .unwrap();
    let worktree = Path::new(session.worktree_path.as_deref().unwrap()).join(".agents");
    let local = install(&worktree, "fixture-skill", CONTENT).await;
    let home = state.home.join("pinned");
    let pinned = install(&home, "fixture-account", "pinned").await;
    install(&state.codex_source_home, "fixture-account", "default").await;
    fs::write(home.join("auth.json"), "{}").await.unwrap();
    let account = CodexAccount {
        id: new_id(),
        name: "Fixture".into(),
        home: home.canonicalize().unwrap().to_str().unwrap().into(),
        runtime: RuntimeInfo {
            protocol_diagnostics: Vec::new(),
            enabled: true,
            install_source: None,
            update_capability: None,
            permission_mode_option: None,
            probe_duration_ms: None,
            diagnostic_error: None,
            account_label: None,
            checked_at: Some(chrono::Utc::now()),
            kind: RuntimeKind::Codex,
            name: "Codex".into(),
            available: true,
            logged_in: true,
            model_source: None,
            auth_status: None,
            adapter_ready: true,
            path: None,
            version: None,
            detail: String::new(),
            models: Vec::new(),
            capabilities: RuntimeCapabilities::default(),
        },
        checked_at: Utc::now(),
    };
    state.store.save_codex_account(&account).await.unwrap();
    let mut agent = state
        .store
        .get_agent(&member.agent_id)
        .await
        .unwrap()
        .unwrap();
    agent.skill_isolation = true;
    agent.runtime = RuntimeKind::Codex;
    agent.codex_account_id = Some(account.id.clone());
    state.store.save_agent(&agent).await.unwrap();
    let mut draft = json!({"agentId":agent.id,"groupId":group.id,"temporaryWorkspace":true});
    assert_eq!(
        detail(&state, &draft, "fixture-account").await.unwrap()["content"],
        "pinned"
    );
    draft["runtimeOverride"] = json!("fake");
    assert_eq!(
        detail(&state, &draft, "fixture-account").await.unwrap()["content"],
        "default"
    );

    // Only the stored session is Codex. The test never starts the real runtime.
    session.runtime = RuntimeKind::Codex;
    session.codex_account_id = Some(account.id);
    state.store.save_session(&session).await.unwrap();
    agent.codex_account_id = None;
    agent.runtime = RuntimeKind::Fake;
    state.store.save_agent(&agent).await.unwrap();
    let scope = json!({
        "sessionId":session.id, "agentId":"ignored", "groupId":"ignored",
        "workspaceId":"ignored", "runtimeOverride":"fake"
    });
    let list = dispatch(&state, LIST, Some(scope.clone())).await.unwrap();
    assert_eq!(list[0]["path"], json!(pinned));
    assert_eq!(list[1]["path"], json!(local));
    assert_eq!(
        detail(&state, &scope, "fixture-account").await.unwrap()["content"],
        "pinned"
    );
    assert_eq!(
        detail(&state, &scope, "fixture-skill").await.unwrap()["content"],
        CONTENT
    );
    session.status = SessionStatus::Archived;
    state.store.save_session(&session).await.unwrap();
    assert_eq!(
        dispatch(&state, LIST, Some(scope.clone()))
            .await
            .unwrap_err()
            .code,
        -32004
    );
    assert_eq!(
        detail(&state, &scope, "fixture-skill")
            .await
            .unwrap_err()
            .code,
        -32004
    );
    cleanup(state).await;
}

#[tokio::test]
async fn detail_requires_a_flat_scope_and_name_and_rejects_file_paths() {
    let state = fixture().await;
    let (group, _) = team(&state, "lead", Vec::new()).await;
    let id = &group.lead_agent_id;
    let path = install(&state.codex_source_home, "fixture-skill", CONTENT).await;
    for params in [
        json!({"agentId":id}),
        json!({"agentId":id, "name":null}),
        json!({"agentId":id, "name":42}),
        json!({"scope":{"agentId":id},"name":"fixture-skill"}),
        json!({"agentId":id,"name":"fixture-skill","path":path}),
        json!({"agentId":id,"name":"fixture-skill","cwd":state.home}),
    ] {
        assert_eq!(
            dispatch(&state, DETAIL, Some(params))
                .await
                .unwrap_err()
                .code,
            -32602
        );
    }
    let scope = json!({"agentId":id});
    for name in [
        "",
        ".",
        "..",
        ".system",
        "../fixture-skill",
        "a/b",
        "a\\b",
        "x\0y",
        " fixture-skill ",
        "$fixture-skill",
        path.to_str().unwrap(),
    ] {
        assert_eq!(detail(&state, &scope, name).await.unwrap_err().code, -32602);
    }
    cleanup(state).await;
}
