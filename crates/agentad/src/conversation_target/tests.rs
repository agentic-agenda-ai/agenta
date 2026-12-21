use super::*;
use agenta_core::{service, service::new_id, Store};
use agenta_node::WorktreeManager;
use agenta_protocol::{
    AcpOptionSelection, Agent, CreateSessionParams, Effort, ModelInfo, RuntimeCapabilities,
    RuntimeInfo, RuntimeKind, SessionEvent, SessionEventKind, SessionStatus, Todo,
};
use agenta_runtime::RuntimeManager;
use serde_json::json;
use tokio::sync::{broadcast, mpsc};

fn runtime_catalog() -> Vec<RuntimeInfo> {
    vec![
        RuntimeInfo {
            protocol_diagnostics: Vec::new(),
            enabled: true,
            install_source: None,
            update_capability: None,
            permission_mode_option: None,
            probe_duration_ms: None,
            diagnostic_error: None,
            account_label: None,
            checked_at: Some(chrono::Utc::now()),
            model_source: None,
            kind: RuntimeKind::Codex,
            name: "Codex".into(),
            available: true,
            logged_in: true,
            auth_status: None,
            adapter_ready: true,
            path: None,
            version: None,
            detail: String::new(),
            models: vec![
                ModelInfo {
                    custom: false,
                    id: "gpt-6.2-sol".into(),
                    name: "GPT-6.2-Sol".into(),
                    description: String::new(),
                    is_default: true,
                    efforts: vec!["low".into(), "medium".into(), "high".into(), "xhigh".into()],
                    default_effort: Some("low".into()),
                    codex_fast: true,
                },
                ModelInfo {
                    custom: false,
                    id: "ferry/ferry-deepseek-v4-1-flash".into(),
                    name: "Ferry DeepSeek-V4.1-Flash".into(),
                    description: String::new(),
                    is_default: false,
                    efforts: vec!["low".into(), "medium".into(), "max".into()],
                    default_effort: Some("max".into()),
                    codex_fast: false,
                },
            ],
            capabilities: RuntimeCapabilities::default(),
        },
        RuntimeInfo {
            protocol_diagnostics: Vec::new(),
            enabled: true,
            install_source: None,
            update_capability: None,
            permission_mode_option: None,
            probe_duration_ms: None,
            diagnostic_error: None,
            account_label: None,
            checked_at: Some(chrono::Utc::now()),
            model_source: None,
            kind: RuntimeKind::Antigravity,
            name: "Antigravity".into(),
            available: true,
            logged_in: true,
            auth_status: Some(agenta_protocol::RuntimeAuthStatus::Authenticated),
            adapter_ready: true,
            path: None,
            version: None,
            detail: String::new(),
            models: vec![
                ModelInfo {
                    custom: false,
                    id: "gemini-4-neon".into(),
                    name: "Gemini 4 Neon".into(),
                    description: String::new(),
                    is_default: true,
                    efforts: vec!["low".into(), "medium".into(), "high".into(), "xhigh".into()],
                    default_effort: Some("high".into()),
                    codex_fast: false,
                },
                ModelInfo {
                    custom: false,
                    id: "gemini-pro-orchestrator-neon".into(),
                    name: "Orchestrator (Neon)".into(),
                    description: String::new(),
                    is_default: false,
                    efforts: vec![],
                    default_effort: None,
                    codex_fast: false,
                },
            ],
            capabilities: RuntimeCapabilities::default(),
        },
        RuntimeInfo {
            protocol_diagnostics: Vec::new(),
            enabled: true,
            install_source: None,
            update_capability: None,
            permission_mode_option: None,
            probe_duration_ms: None,
            diagnostic_error: None,
            account_label: None,
            checked_at: Some(chrono::Utc::now()),
            model_source: None,
            kind: RuntimeKind::Fake,
            name: "Fake Agent".into(),
            available: true,
            logged_in: true,
            auth_status: None,
            adapter_ready: true,
            path: None,
            version: None,
            detail: String::new(),
            models: vec![ModelInfo {
                custom: false,
                id: "fake-smart".into(),
                name: "Fake Smart".into(),
                description: String::new(),
                is_default: true,
                efforts: vec!["low".into(), "medium".into(), "high".into()],
                default_effort: None,
                codex_fast: false,
            }],
            capabilities: RuntimeCapabilities::default(),
        },
    ]
}

async fn test_state() -> AppState {
    let home = std::env::temp_dir().join(format!("agenta-target-{}", new_id()));
    let store = Store::open(&home.join("agenta.db")).await.unwrap();
    let (events, _) = mpsc::unbounded_channel();
    let (source_event_tx, _) = mpsc::unbounded_channel();
    let (source_status_tx, _) = mpsc::unbounded_channel();
    let state = AppState {
        port: 0,
        mcp_bin: None,
        store,
        asset_token: "test-asset".into(),
        auth_token: "test-token".into(),
        codex_source_home: home.join("codex-source"),
        runtimes: Default::default(),
        machines: Vec::new(),
        runtime_manager: RuntimeManager::new(events, home.join("runtimes/codex")),
        worktrees: WorktreeManager::new(&home),
        session_updates: Default::default(),
        maintenance: Default::default(),
        space_worker_updates: Default::default(),
        acp_model_updates: Default::default(),
        broadcast_tx: broadcast::channel(32).0,
        sources: Default::default(),
        catalogs: Default::default(),
        runtime_updates: Default::default(),
        runtime_auth: Default::default(),
        lark_setup: Default::default(),
        lark_bindings: Default::default(),
        source_manager: Default::default(),
        source_event_tx,
        source_status_tx,
        started_at: std::time::Instant::now(),
        home,
    };
    *state.runtimes.write().await = runtime_catalog();
    state
}

async fn cleanup(state: AppState) {
    state.runtime_manager.stop_all().await;
    state.store.pool().close().await;
    let _ = tokio::fs::remove_dir_all(state.home).await;
}

async fn save_base_agent(state: &AppState, runtime: RuntimeKind, model: &str, name: &str) -> Agent {
    let agent = service::default_agent(runtime, model, Effort::Low, name);
    state.store.save_agent(&agent).await.unwrap();
    agent
}

#[tokio::test]
async fn cross_runtime_handoff_preserves_history_worktree_and_todo() {
    let state = test_state().await;
    let agent = save_base_agent(&state, RuntimeKind::Codex, "gpt-6.2-sol", "工程师").await;
    let todo = Todo::new("Fix bug");
    state.store.save_todo(&todo).await.unwrap();
    let now = Utc::now();
    let session = Session {
        native_artifact_origins: None,
        agent_name_snapshot: None,
        agent_color_snapshot: None,
        group_name_snapshot: None,
        id: new_id(),
        todo_id: Some(todo.id.clone()),
        agent_id: agent.id.clone(),
        group_id: None,
        membership_id: None,
        workspace_id: None,
        worktree_path: Some("/tmp/fake-worktree".into()),
        branch: Some("agenta/test".into()),
        base_branch: None,
        runtime: RuntimeKind::Codex,
        model: "gpt-6.2-sol".into(),
        effort: Effort::High,
        reasoning_effort: Some("xhigh".into()),
        codex_options: Some(CodexTurnOptions {
            model: Some("gpt-6.2-sol".into()),
            reasoning_effort: Some("xhigh".into()),
            plan_mode: Some(true),
            fast: Some(true),
            permission_mode: Some("never".into()),
            permission_preset: None,
        }),
        acp_options: None,
        status: SessionStatus::WaitingInput,
        title: "Cross runtime".into(),
        native_session_id: Some("codex-thread-1".into()),
        turn_id: None,
        pending_approval: None,
        unread: false,
        pending_async_question_ids: None,
        event_count: 2,
        created_at: now,
        updated_at: now,
        last_event_at: None,
        last_turn_at: None,
        last_turn_outcome: None,
        sidebar: None,
        codex_account_id: None,
        assignment: None,
        assignment_history: Vec::new(),
        default_approval_reviewer: Default::default(),
    };
    state.store.save_session(&session).await.unwrap();
    for (kind, text) in [
        (SessionEventKind::UserMessage, "先检查一下日志"),
        (SessionEventKind::AssistantMessage, "好的，我先看日志。"),
    ] {
        let mut event = SessionEvent::new(&session.id, 0, kind).text(text);
        state.store.append_event(&mut event).await.unwrap();
    }

    let switched = configure_target(
        &state,
        ConfigureSessionTargetParams {
            session_id: session.id.clone(),
            runtime: Some(RuntimeKind::Antigravity),
            model: Some("gemini-4-neon".into()),
            reasoning_effort: Some("high".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    assert_eq!(switched.runtime, RuntimeKind::Antigravity);
    assert_eq!(switched.model, "gemini-4-neon");
    assert_eq!(switched.reasoning_effort.as_deref(), Some("high"));
    assert_eq!(switched.effort, Effort::High);
    assert_eq!(switched.native_session_id, None);
    assert_eq!(switched.worktree_path.as_deref(), Some("/tmp/fake-worktree"));
    assert_eq!(switched.branch.as_deref(), Some("agenta/test"));
    assert_eq!(switched.todo_id.as_deref(), Some(todo.id.as_str()));
    assert!(switched.codex_options.is_none());
    assert!(switched.acp_options.is_none());

    let events = state.store.list_events(&session.id, None).await.unwrap();
    assert_eq!(events.len(), 4);
    assert_eq!(events[2].kind, SessionEventKind::Status);
    assert_eq!(
        events[2].data.as_ref().unwrap()["composer"]["model"],
        json!("gemini-4-neon")
    );
    assert_eq!(events[3].kind, SessionEventKind::Notice);
    assert!(events[3]
        .text
        .as_deref()
        .unwrap()
        .contains("Antigravity · Gemini 4 Neon"));
    assert_eq!(
        events[3].data.as_ref().unwrap()["modelHandoff"],
        json!({"from": "Codex · GPT-6.2-Sol", "to": "Antigravity · Gemini 4 Neon"})
    );

    let history = crate::conversation_history::history_context(&state.store, &switched)
        .await
        .unwrap()
        .unwrap();
    assert!(history.contains("先检查一下日志"));
    assert!(history.contains("好的，我先看日志。"));

    let fake = configure_target(
        &state,
        ConfigureSessionTargetParams {
            session_id: session.id.clone(),
            runtime: Some(RuntimeKind::Fake),
            model: Some("fake-smart".into()),
            reasoning_effort: Some("medium".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(fake.runtime, RuntimeKind::Fake);
    assert_eq!(fake.model, "fake-smart");
    assert_eq!(fake.reasoning_effort.as_deref(), Some("medium"));
    assert_eq!(fake.effort, Effort::Medium);
    assert_eq!(fake.native_session_id, None);

    cleanup(state).await;
}

#[tokio::test]
async fn switching_agent_mid_conversation_updates_membership_and_passes_scope_check() {
    let state = test_state().await;
    let lead = save_base_agent(&state, RuntimeKind::Codex, "gpt-6.2-sol", "主 Agent").await;
    let specialist =
        save_base_agent(&state, RuntimeKind::Fake, "fake-smart", "专项 Agent").await;
    let group = service::default_group(&lead.id);
    let lead_member = service::default_membership(&lead.id, &group.id);
    let spec_member = service::default_membership(&specialist.id, &group.id);
    state.store.save_group(&group).await.unwrap();
    state.store.save_membership(&lead_member).await.unwrap();
    state.store.save_membership(&spec_member).await.unwrap();

    let now = Utc::now();
    let session = Session {
        native_artifact_origins: None,
        agent_name_snapshot: None,
        agent_color_snapshot: None,
        group_name_snapshot: None,
        id: new_id(),
        todo_id: None,
        agent_id: lead.id.clone(),
        group_id: Some(group.id.clone()),
        membership_id: Some(lead_member.id.clone()),
        workspace_id: None,
        worktree_path: None,
        branch: None,
        base_branch: None,
        runtime: lead.runtime,
        model: lead.model.clone(),
        effort: lead.effort,
        reasoning_effort: None,
        codex_options: None,
        acp_options: None,
        status: SessionStatus::WaitingInput,
        title: "Switch agent".into(),
        native_session_id: Some("codex-1".into()),
        turn_id: None,
        pending_approval: None,
        unread: false,
        pending_async_question_ids: None,
        event_count: 0,
        created_at: now,
        updated_at: now,
        last_event_at: None,
        last_turn_at: None,
        last_turn_outcome: None,
        sidebar: None,
        codex_account_id: None,
        assignment: None,
        assignment_history: Vec::new(),
        default_approval_reviewer: Default::default(),
    };
    state.store.save_session(&session).await.unwrap();

    let switched = configure_target(
        &state,
        ConfigureSessionTargetParams {
            session_id: session.id.clone(),
            agent_id: Some(specialist.id.clone()),
            runtime: Some(specialist.runtime),
            model: Some(specialist.model.clone()),
            reasoning_effort: Some("high".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    assert_eq!(switched.agent_id, specialist.id);
    assert_eq!(switched.membership_id.as_deref(), Some(spec_member.id.as_str()));
    assert_eq!(switched.runtime, RuntimeKind::Fake);
    assert_eq!(switched.native_session_id, None);
    crate::conversation_history::validate_scope(&state.store, &switched)
        .await
        .unwrap();

    let events = state.store.list_events(&session.id, None).await.unwrap();
    assert!(events
        .last()
        .and_then(|event| event.text.as_deref())
        .unwrap()
        .contains("专项 Agent"));

    cleanup(state).await;
}

#[tokio::test]
async fn same_runtime_codex_switch_keeps_native_id_and_resets_fast_for_non_fast_model() {
    let state = test_state().await;
    let agent = save_base_agent(&state, RuntimeKind::Codex, "gpt-6.2-sol", "Codex").await;
    let now = Utc::now();
    let session = Session {
        native_artifact_origins: None,
        agent_name_snapshot: None,
        agent_color_snapshot: None,
        group_name_snapshot: None,
        id: new_id(),
        todo_id: None,
        agent_id: agent.id.clone(),
        group_id: None,
        membership_id: None,
        workspace_id: None,
        worktree_path: None,
        branch: None,
        base_branch: None,
        runtime: RuntimeKind::Codex,
        model: "gpt-6.2-sol".into(),
        effort: Effort::Low,
        reasoning_effort: Some("low".into()),
        codex_options: Some(CodexTurnOptions {
            model: Some("gpt-6.2-sol".into()),
            reasoning_effort: Some("low".into()),
            plan_mode: Some(true),
            fast: Some(true),
            permission_mode: Some("never".into()),
            permission_preset: None,
        }),
        acp_options: None,
        status: SessionStatus::WaitingInput,
        title: "Codex same runtime".into(),
        native_session_id: Some("codex-thread-keep".into()),
        turn_id: None,
        pending_approval: None,
        unread: false,
        pending_async_question_ids: None,
        event_count: 0,
        created_at: now,
        updated_at: now,
        last_event_at: None,
        last_turn_at: None,
        last_turn_outcome: None,
        sidebar: None,
        codex_account_id: None,
        assignment: None,
        assignment_history: Vec::new(),
        default_approval_reviewer: Default::default(),
    };
    state.store.save_session(&session).await.unwrap();

    let updated = configure_target(
        &state,
        ConfigureSessionTargetParams {
            session_id: session.id.clone(),
            model: Some("ferry/ferry-deepseek-v4-1-flash".into()),
            reasoning_effort: Some("max".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    assert_eq!(
        updated.native_session_id.as_deref(),
        Some("codex-thread-keep")
    );
    assert_eq!(updated.model, "ferry/ferry-deepseek-v4-1-flash");
    assert_eq!(updated.reasoning_effort.as_deref(), Some("max"));
    assert_eq!(updated.effort, Effort::High);
    let opts = updated.codex_options.unwrap();
    assert_eq!(opts.plan_mode, Some(true));
    assert_eq!(opts.permission_mode.as_deref(), Some("never"));
    assert_eq!(opts.fast, Some(false));
    assert_eq!(opts.reasoning_effort.as_deref(), Some("max"));

    configure_target(
        &state,
        ConfigureSessionTargetParams {
            session_id: session.id.clone(),
            model: Some("ferry/ferry-deepseek-v4-1-flash".into()),
            reasoning_effort: Some("medium".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let events = state.store.list_events(&session.id, None).await.unwrap();
    assert_eq!(events.len(), 1, "an effort-only change adds no handoff");
    assert_eq!(events[0].kind, SessionEventKind::Notice);
    assert_eq!(
        events[0].data.as_ref().unwrap()["modelHandoff"],
        json!({"from": "GPT-6.2-Sol", "to": "Ferry DeepSeek-V4.1-Flash"})
    );

    cleanup(state).await;
}

#[tokio::test]
async fn stopped_acp_switch_updates_model_effort_and_strips_stale_effort_options() {
    let state = test_state().await;
    let agent =
        save_base_agent(&state, RuntimeKind::Antigravity, "gemini-4-neon", "AGY").await;
    let now = Utc::now();
    let session = Session {
        native_artifact_origins: None,
        agent_name_snapshot: None,
        agent_color_snapshot: None,
        group_name_snapshot: None,
        id: new_id(),
        todo_id: None,
        agent_id: agent.id.clone(),
        group_id: None,
        membership_id: None,
        workspace_id: None,
        worktree_path: None,
        branch: None,
        base_branch: None,
        runtime: RuntimeKind::Antigravity,
        model: "gemini-4-neon".into(),
        effort: Effort::High,
        reasoning_effort: Some("high".into()),
        codex_options: None,
        acp_options: Some(vec![
            AcpOptionSelection {
                config_id: "reasoning_effort".into(),
                value: "high".into(),
            },
            AcpOptionSelection {
                config_id: "mode".into(),
                value: "ask".into(),
            },
        ]),
        status: SessionStatus::Interrupted,
        title: "Stopped ACP".into(),
        native_session_id: Some("acp-1".into()),
        turn_id: None,
        pending_approval: None,
        unread: false,
        pending_async_question_ids: None,
        event_count: 0,
        created_at: now,
        updated_at: now,
        last_event_at: None,
        last_turn_at: None,
        last_turn_outcome: None,
        sidebar: None,
        codex_account_id: None,
        assignment: None,
        assignment_history: Vec::new(),
        default_approval_reviewer: Default::default(),
    };
    state.store.save_session(&session).await.unwrap();

    let updated = configure_target(
        &state,
        ConfigureSessionTargetParams {
            session_id: session.id.clone(),
            model: Some("gemini-pro-orchestrator-neon".into()),
            reasoning_effort: Some("xhigh".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    assert_eq!(updated.model, "gemini-pro-orchestrator-neon");
    assert_eq!(updated.reasoning_effort.as_deref(), Some("xhigh"));
    assert_eq!(updated.effort, Effort::High);
    assert_eq!(
        updated.acp_options.unwrap(),
        vec![AcpOptionSelection {
            config_id: "mode".into(),
            value: "ask".into(),
        }]
    );
    let events = state.store.list_events(&session.id, None).await.unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].kind, SessionEventKind::Status);
    assert_eq!(
        events[0].data.as_ref().unwrap()["modelHandoff"],
        json!({"from": "Gemini 4 Neon", "to": "Orchestrator (Neon)"})
    );
    assert_eq!(
        events[0].data.as_ref().unwrap()["composer"],
        json!({
            "model": "gemini-pro-orchestrator-neon",
            "modelProvider": null,
            "effort": "xhigh",
        })
    );

    cleanup(state).await;
}

#[tokio::test]
async fn busy_session_rejects_runtime_or_agent_switch() {
    let state = test_state().await;
    let agent = save_base_agent(&state, RuntimeKind::Codex, "gpt-6.2-sol", "Codex").await;
    let other = save_base_agent(&state, RuntimeKind::Fake, "fake-smart", "Fake").await;
    let now = Utc::now();

    for status in [SessionStatus::Running, SessionStatus::WaitingApproval] {
        let session = Session {
            native_artifact_origins: None,
            agent_name_snapshot: None,
            agent_color_snapshot: None,
            group_name_snapshot: None,
            id: new_id(),
            todo_id: None,
            agent_id: agent.id.clone(),
            group_id: None,
            membership_id: None,
            workspace_id: None,
            worktree_path: None,
            branch: None,
            base_branch: None,
            runtime: RuntimeKind::Codex,
            model: "gpt-6.2-sol".into(),
            effort: Effort::Low,
            reasoning_effort: Some("low".into()),
            codex_options: None,
            acp_options: None,
            status,
            title: "Busy".into(),
            native_session_id: Some("thread-1".into()),
            turn_id: Some("turn-1".into()),
            pending_approval: None,
            unread: false,
            pending_async_question_ids: None,
            event_count: 0,
            created_at: now,
            updated_at: now,
            last_event_at: None,
            last_turn_at: None,
            last_turn_outcome: None,
            sidebar: None,
            codex_account_id: None,
            assignment: None,
            assignment_history: Vec::new(),
            default_approval_reviewer: Default::default(),
        };
        state.store.save_session(&session).await.unwrap();
        let error = configure_target(
            &state,
            ConfigureSessionTargetParams {
                session_id: session.id.clone(),
                agent_id: Some(other.id.clone()),
                runtime: Some(RuntimeKind::Fake),
                ..Default::default()
            },
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, -32009);
    }

    cleanup(state).await;
}

#[tokio::test]
async fn create_session_honors_runtime_and_effort_overrides() {
    let state = test_state().await;
    let agent = save_base_agent(&state, RuntimeKind::Codex, "gpt-6.2-sol", "Codex").await;
    let created = crate::rpc::create_session_locked(
        &state,
        CreateSessionParams {
            agent_id: Some(agent.id.clone()),
            temporary_workspace: Some(true),
            initial_prompt: Some("hello".into()),
            runtime_override: Some(RuntimeKind::Fake),
            model_override: Some("fake-smart".into()),
            effort_override: Some("high".into()),
            ..Default::default()
        },
        new_id(),
    )
    .await
    .unwrap();

    assert_eq!(created.agent_id, agent.id);
    assert_eq!(created.runtime, RuntimeKind::Fake);
    assert_eq!(created.model, "fake-smart");
    assert_eq!(created.effort, Effort::High);
    assert_eq!(created.reasoning_effort.as_deref(), Some("high"));

    cleanup(state).await;
}

#[tokio::test]
async fn configure_target_preserves_agent_reasoning_effort_when_switching_agents() {
    let state = test_state().await;
    let lead = save_base_agent(&state, RuntimeKind::Codex, "gpt-6.2-sol", "Codex").await;
    let mut xhigh_agent = service::default_agent(
        RuntimeKind::Antigravity,
        "gemini-4-neon",
        Effort::High,
        "Extra High Bot",
    );
    xhigh_agent.reasoning_effort = Some("xhigh".into());
    state.store.save_agent(&xhigh_agent).await.unwrap();

    let group = service::default_group(&lead.id);
    let lead_member = service::default_membership(&lead.id, &group.id);
    let xhigh_member = service::default_membership(&xhigh_agent.id, &group.id);
    state.store.save_group(&group).await.unwrap();
    state.store.save_membership(&lead_member).await.unwrap();
    state.store.save_membership(&xhigh_member).await.unwrap();

    let now = Utc::now();
    let session = Session {
        native_artifact_origins: None,
        agent_name_snapshot: None,
        agent_color_snapshot: None,
        group_name_snapshot: None,
        id: new_id(),
        todo_id: None,
        agent_id: lead.id.clone(),
        group_id: Some(group.id.clone()),
        membership_id: Some(lead_member.id.clone()),
        workspace_id: None,
        worktree_path: None,
        branch: None,
        base_branch: None,
        runtime: lead.runtime,
        model: lead.model.clone(),
        effort: lead.effort,
        reasoning_effort: lead.reasoning_effort.clone(),
        codex_options: None,
        acp_options: None,
        status: SessionStatus::WaitingInput,
        title: "Agent xhigh".into(),
        native_session_id: None,
        turn_id: None,
        pending_approval: None,
        unread: false,
        pending_async_question_ids: None,
        event_count: 0,
        created_at: now,
        updated_at: now,
        last_event_at: None,
        last_turn_at: None,
        last_turn_outcome: None,
        sidebar: None,
        codex_account_id: None,
        assignment: None,
        assignment_history: Vec::new(),
        default_approval_reviewer: Default::default(),
    };
    state.store.save_session(&session).await.unwrap();

    let switched = configure_target(
        &state,
        ConfigureSessionTargetParams {
            session_id: session.id.clone(),
            agent_id: Some(xhigh_agent.id.clone()),
            runtime: Some(xhigh_agent.runtime),
            model: Some(xhigh_agent.model.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(switched.agent_id, xhigh_agent.id);
    assert_eq!(switched.runtime, RuntimeKind::Antigravity);
    assert_eq!(switched.model, "gemini-4-neon");
    assert_eq!(switched.effort, Effort::High);
    assert_eq!(switched.reasoning_effort.as_deref(), Some("xhigh"));

    cleanup(state).await;
}
