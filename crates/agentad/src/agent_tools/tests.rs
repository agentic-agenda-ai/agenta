use super::*;
use crate::rpc::{dispatch, tests::fixture_with_events};
use agenta_protocol::{Effort, MembershipRole, RuntimeKind};
use std::path::PathBuf;

async fn fixture() -> AppState {
    fixture_with_events().await.0
}

async fn cleanup(state: AppState) {
    state.runtime_manager.stop_all().await;
    state.store.pool().close().await;
    let _ = tokio::fs::remove_dir_all(&state.home).await;
}

async fn save_agent(state: &AppState, name: &str) -> Agent {
    let agent = service::default_agent(RuntimeKind::Fake, "fake", Effort::Medium, name);
    state.store.save_agent(&agent).await.unwrap();
    agent
}

async fn team(state: &AppState, name: &str) -> (Group, Agent) {
    let lead = save_agent(state, name).await;
    let mut group = service::default_group(&lead.id);
    group.allowed_workspace_ids = Vec::new();
    let membership = service::default_membership(&lead.id, &group.id);
    state.store.save_group(&group).await.unwrap();
    state.store.save_membership(&membership).await.unwrap();
    (group, lead)
}

async fn member(state: &AppState, group: &Group, name: &str) -> Agent {
    let member = save_agent(state, name).await;
    state
        .store
        .save_membership(&Membership {
            id: agenta_core::new_id(),
            agent_id: member.id.clone(),
            group_id: group.id.clone(),
            role: MembershipRole::Member,
            duty: String::new(),
            extra_skills: Vec::new(),
        })
        .await
        .unwrap();
    member
}

async fn new_todo(state: &AppState, group: &Group, lead: &Agent) -> Todo {
    service::create_todo(
        &state.store,
        CreateTodoParams {
            title: "产物登记".into(),
            group_id: Some(group.id.clone()),
            assignee_agent_id: Some(lead.id.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap()
}

async fn create_session(
    state: &AppState,
    todo_id: Option<&str>,
    group_id: Option<&str>,
    agent_id: &str,
) -> Session {
    let mut params = json!({
        "agentId": agent_id,
        "temporaryWorkspace": true,
    });
    if let Some(todo_id) = todo_id {
        params["todoId"] = json!(todo_id);
    }
    if let Some(group_id) = group_id {
        params["groupId"] = json!(group_id);
    }
    serde_json::from_value(
        dispatch(state, "session.create", Some(params))
            .await
            .unwrap(),
    )
    .unwrap()
}

fn write_report(session: &Session, relative: &str) -> PathBuf {
    let root = PathBuf::from(session.worktree_path.as_deref().unwrap());
    let file = root.join(relative);
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(&file, "# 验收报告\n").unwrap();
    file
}

fn artifact_entry<'a>(artifacts: &'a serde_json::Value, path: &str) -> &'a serde_json::Value {
    artifacts
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["path"] == path)
        .unwrap_or_else(|| panic!("artifact {path} missing from {artifacts}"))
}

#[tokio::test]
async fn main_session_registers_an_existing_workspace_file_as_a_deliverable() {
    let state = fixture().await;
    let (group, lead) = team(&state, "Lead").await;
    let todo = new_todo(&state, &group, &lead).await;
    let session = create_session(&state, Some(&todo.id), Some(&group.id), &lead.id).await;
    write_report(&session, "reports/REPORT.md");

    let artifact = register_artifact(
        &state,
        RegisterArtifactParams {
            session_id: session.id.clone(),
            path: " reports/REPORT.md ".into(),
            title: Some(" 验收报告 ".into()),
        },
    )
    .await
    .unwrap();
    assert_eq!(artifact.path, "reports/REPORT.md");
    assert_eq!(artifact.title, "验收报告");

    let listed = dispatch(
        &state,
        "session.artifacts",
        Some(json!({"sessionId": session.id})),
    )
    .await
    .unwrap();
    let entry = artifact_entry(&listed, "reports/REPORT.md");
    assert_eq!(entry["role"], "deliverable");
    cleanup(state).await;
}

#[tokio::test]
async fn reregistered_report_moves_up_in_both_scopes_without_changing_first_seen() {
    use agenta_protocol::{SessionEvent, SessionEventKind};
    let state = fixture().await;
    let (group, lead) = team(&state, "Lead").await;
    let todo = new_todo(&state, &group, &lead).await;
    let session = create_session(&state, Some(&todo.id), Some(&group.id), &lead.id).await;
    let register = |path: &'static str| {
        crate::conversation_artifacts::register(&state, &session.id, path, None)
    };
    let list = || {
        dispatch(
            &state,
            "session.artifacts",
            Some(json!({"sessionId":session.id})),
        )
    };
    let names = ["REPORT.md", "a.md", "b.md", "c.md", "d.md", "e.md", "f.md"];
    for name in names {
        write_report(&session, name);
        register(name).await.unwrap();
    }
    let before = list().await.unwrap();
    assert_eq!(before[6]["path"], "REPORT.md");
    // No intervening event: registration upserts at the same sequence must also refresh rank.
    register("REPORT.md").await.unwrap();
    write_report(&session, "a.md");
    let mut mention = SessionEvent::new(&session.id, 0, SessionEventKind::AssistantMessage);
    mention.text = Some("[a](a.md)".into());
    state.store.append_event(&mut mention).await.unwrap();
    let all = dispatch(&state, "todo.artifacts", Some(json!({"todoId":todo.id})))
        .await
        .unwrap();
    for items in [list().await.unwrap(), all] {
        assert_eq!(items.as_array().unwrap().len(), 7);
        assert_eq!(items[0]["path"], "REPORT.md");
        assert_eq!(items[0]["createdAt"], before[6]["createdAt"]);
        assert_eq!(items[6]["path"], "a.md");
    }
    dispatch(
        &state,
        "session.pinArtifact",
        Some(json!({
            "sessionId":session.id, "source":"workspace", "path":"a.md", "pinned":true
        })),
    )
    .await
    .unwrap();
    let pinned = list().await.unwrap();
    assert_eq!(pinned[0]["path"], "a.md");
    assert_eq!(pinned[1]["path"], "REPORT.md");

    // A later registration must not affect order once its turn has been rewound.
    register("b.md").await.unwrap();
    assert_eq!(list().await.unwrap()[1]["path"], "b.md");
    let mut marker = SessionEvent::new(&session.id, 0, SessionEventKind::Notice);
    marker.data = Some(json!({"historyRewind":{"afterSeq":mention.seq-1,"beforeSeq":mention.seq}}));
    state.store.append_event(&mut marker).await.unwrap();
    let restored = list().await.unwrap();
    assert_eq!(restored[1]["path"], "REPORT.md");
    assert_eq!(restored[6]["path"], "b.md");
    cleanup(state).await;
}

#[tokio::test]
async fn member_session_can_register_its_own_deliverable() {
    let state = fixture().await;
    let (group, lead) = team(&state, "Lead").await;
    let worker = member(&state, &group, "Worker").await;
    let todo = new_todo(&state, &group, &lead).await;
    let leader = create_session(&state, Some(&todo.id), Some(&group.id), &lead.id).await;
    let assigned = dispatch(
        &state,
        "delegation.create",
        Some(json!({
            "sessionId": leader.id,
            "agent": worker.id,
            "title": "核实产物",
            "prompt": "生成报告并登记。",
        })),
    )
    .await
    .unwrap();
    let member_id = assigned["sessionId"].as_str().unwrap().to_owned();
    let member_session = state.store.get_session(&member_id).await.unwrap().unwrap();
    write_report(&member_session, "reports/member.md");

    let artifact = register_artifact(
        &state,
        RegisterArtifactParams {
            session_id: member_id,
            path: "reports/member.md".into(),
            title: None,
        },
    )
    .await
    .unwrap();
    assert_eq!(artifact.path, "reports/member.md");
    assert_eq!(artifact.title, "member.md");
    cleanup(state).await;
}

#[tokio::test]
async fn standalone_session_without_a_todo_can_register_artifacts() {
    let state = fixture().await;
    let agent = save_agent(&state, "Solo").await;
    let session = create_session(&state, None, None, &agent.id).await;
    write_report(&session, "notes/summary.md");

    let artifact = register_artifact(
        &state,
        RegisterArtifactParams {
            session_id: session.id.clone(),
            path: "notes/summary.md".into(),
            title: Some("摘要".into()),
        },
    )
    .await
    .unwrap();
    assert_eq!(artifact.path, "notes/summary.md");
    assert_eq!(artifact.title, "摘要");
    let mut session = session;
    for status in [SessionStatus::Archived, SessionStatus::Completed] {
        session.status = status;
        state.store.save_session(&session).await.unwrap();
        assert!(register_artifact(&state, RegisterArtifactParams {
            session_id: session.id.clone(),
            path: "notes/summary.md".into(),
            title: None,
        }).await.is_err());
    }
    cleanup(state).await;
}

#[tokio::test]
async fn standalone_session_can_create_a_todo_in_its_own_context() {
    let state = fixture().await;
    let (group, agent) = team(&state, "Solo").await;
    let session = create_session(&state, None, Some(&group.id), &agent.id).await;
    let created = create_todo(
        &state,
        CreateTodoFromSessionParams {
            session_id: session.id.clone(),
            title: "后续检查".into(),
            detail: Some("独立会话里发现".into()),
            due_at: None,
        },
    )
    .await
    .unwrap();
    assert_eq!(created.title, "后续检查");
    assert_eq!(created.group_id.as_deref(), Some(group.id.as_str()));
    assert_eq!(created.group_id, session.group_id);
    assert_eq!(
        created.workspace_ids,
        session
            .workspace_id
            .clone()
            .map(|id| vec![id])
            .unwrap_or_default()
    );
    assert_eq!(created.temporary_workspace, session.workspace_id.is_none());
    let source = created.source.as_ref().expect("agent source");
    assert_eq!(source.kind, SourceKind::Agent);
    assert_eq!(source.external_id.as_deref(), Some(session.id.as_str()));
    assert_eq!(source.detail.as_deref(), Some(session.id.as_str()));

    for index in 1..MAX_AGENT_TODOS {
        create_todo(
            &state,
            CreateTodoFromSessionParams {
                session_id: session.id.clone(),
                title: format!("后续检查 {index}"),
                detail: None,
                due_at: None,
            },
        )
        .await
        .unwrap();
    }
    let error = create_todo(
        &state,
        CreateTodoFromSessionParams {
            session_id: session.id.clone(),
            title: "再来一个".into(),
            detail: None,
            due_at: None,
        },
    )
    .await
    .unwrap_err();
    assert!(
        error.message.contains("这段对话下已经由 Agent 创建"),
        "{}",
        error.message
    );
    cleanup(state).await;
}

#[tokio::test]
async fn register_artifact_rejects_unknown_revoked_and_reassigned_sessions() {
    let state = fixture().await;
    let (group, lead) = team(&state, "Lead").await;
    let worker = member(&state, &group, "Worker").await;
    let next = member(&state, &group, "Next").await;
    let todo = new_todo(&state, &group, &lead).await;
    let leader = create_session(&state, Some(&todo.id), Some(&group.id), &lead.id).await;

    let unknown = register_artifact(
        &state,
        RegisterArtifactParams {
            session_id: "missing-session".into(),
            path: "report.md".into(),
            title: None,
        },
    )
    .await
    .unwrap_err();
    assert_eq!(unknown.code, -32004);

    let assigned = dispatch(
        &state,
        "delegation.create",
        Some(json!({
            "sessionId": leader.id,
            "agent": worker.id,
            "title": "核实",
            "prompt": "生成报告。",
        })),
    )
    .await
    .unwrap();
    let member_id = assigned["sessionId"].as_str().unwrap().to_owned();
    dispatch(
        &state,
        "delegation.cancel",
        Some(json!({
            "sessionId": leader.id,
            "assignmentId": member_id,
            "reason": "不再需要",
        })),
    )
    .await
    .unwrap();
    let cancelled = register_artifact(
        &state,
        RegisterArtifactParams {
            session_id: member_id,
            path: "report.md".into(),
            title: None,
        },
    )
    .await
    .unwrap_err();
    assert_eq!(cancelled.code, -32009);
    assert!(cancelled.message.contains("只读"), "{}", cancelled.message);

    dispatch(
        &state,
        "todo.update",
        Some(json!({"id": todo.id, "assigneeAgentId": next.id})),
    )
    .await
    .unwrap();
    let reassigned = register_artifact(
        &state,
        RegisterArtifactParams {
            session_id: leader.id.clone(),
            path: "report.md".into(),
            title: None,
        },
    )
    .await
    .unwrap_err();
    assert_eq!(reassigned.code, -32009);
    assert!(
        reassigned.message.contains("授权已变更"),
        "{}",
        reassigned.message
    );
    cleanup(state).await;
}

#[tokio::test]
async fn todo_complete_request_registers_links_from_its_detail_as_deliverables() {
    let state = fixture().await;
    let (group, lead) = team(&state, "Lead").await;
    let todo = new_todo(&state, &group, &lead).await;
    let leader = create_session(&state, Some(&todo.id), Some(&group.id), &lead.id).await;
    write_report(&leader, "reports/acceptance.md");

    let action = dispatch(
        &state,
        "approval.request",
        Some(json!({
            "sessionId": leader.id,
            "title": "提交验收",
            "detail": "验证完成，详见 [验收报告](reports/acceptance.md) 与 [旧报告](reports/missing.md)。",
            "action": {"kind": "todoComplete"},
        })),
    )
    .await
    .unwrap();
    assert_eq!(action["status"], "pending");

    // Recreate the legacy database state where only the acceptance details existed.
    for table in ["session_artifacts", "session_artifact_index_state"] {
        sqlx::query(&format!("DELETE FROM {table} WHERE session_id=?"))
            .bind(&leader.id).execute(state.store.pool()).await.unwrap();
    }
    let listed = dispatch(
        &state,
        "session.artifacts",
        Some(json!({"sessionId": leader.id})),
    )
    .await
    .unwrap();
    let entry = artifact_entry(&listed, "reports/acceptance.md");
    assert_eq!(entry["role"], "deliverable");
    assert!(
        listed
            .as_array()
            .unwrap()
            .iter()
            .all(|item| item["path"] != "reports/missing.md"),
        "{listed}"
    );
    cleanup(state).await;
}

#[tokio::test]
async fn register_artifact_rpc_dispatches_to_the_session_scoped_tool() {
    let state = fixture().await;
    let agent = save_agent(&state, "Solo").await;
    let session = create_session(&state, None, None, &agent.id).await;
    write_report(&session, "reports/rpc.md");

    let result = dispatch(
        &state,
        "session.registerArtifact",
        Some(json!({
            "sessionId": session.id,
            "path": "reports/rpc.md",
            "title": "RPC 报告",
        })),
    )
    .await
    .unwrap();
    assert_eq!(result["path"], "reports/rpc.md");
    assert_eq!(result["title"], "RPC 报告");
    cleanup(state).await;
}

#[tokio::test]
async fn register_artifact_rejects_a_blank_path() {
    let state = fixture().await;
    let agent = save_agent(&state, "Solo").await;
    let session = create_session(&state, None, None, &agent.id).await;
    let error = register_artifact(
        &state,
        RegisterArtifactParams {
            session_id: session.id,
            path: "   ".into(),
            title: None,
        },
    )
    .await
    .unwrap_err();
    assert_eq!(error.code, -32602);
    cleanup(state).await;
}
