use super::*;
use std::os::unix::fs::PermissionsExt;
use tokio::{fs, time::Duration};

mod network;
mod native_questions;

const CODEX: &str = r#"#!/bin/sh
fixture_dir=${0%/*}
while IFS= read -r frame; do
    printf '%s\n' "$frame" >> "$fixture_dir/wire.ndjson"
    id=${frame#*'"id":'}
    id=${id%%,*}
    case "$frame" in
        *'"method":"thread/resume"'*)
            if [ -f "$fixture_dir/hold-resume" ]; then continue; fi
            native_id=original-thread
            if [ -f "$fixture_dir/wrong-thread" ]; then native_id=other-thread; fi
            if [ -f "$fixture_dir/model-resume-warning" ]; then
                printf '%s\n' '{"method":"warning","params":{"threadId":"original-thread","message":"This session was recorded with model `test-codex` but is resuming with `next-model`. Consider switching back to `test-codex` as it may affect Codex performance."}}'
            fi
            if [ -f "$fixture_dir/permission-preset" ]; then
                printf '{"id":%s,"result":{"thread":{"id":"%s","status":{"type":"idle"}},"activePermissionProfile":{"id":":workspace"},"approvalPolicy":"on-request","approvalsReviewer":"user","sandbox":{"type":"workspaceWrite","networkAccess":false,"writableRoots":[]}}}\n' "$id" "$native_id"
            else
                printf '{"id":%s,"result":{"thread":{"id":"%s","status":{"type":"idle"}}}}\n' "$id" "$native_id"
            fi
            ;;
        *'"method":"thread/start"'*)
            if [ ! -f "$fixture_dir/allow-thread-start" ]; then exit 1; fi
            if [ -f "$fixture_dir/permission-preset" ]; then
                printf '{"id":%s,"result":{"thread":{"id":"original-thread","status":{"type":"idle"}},"activePermissionProfile":{"id":":workspace"},"approvalPolicy":"on-request","approvalsReviewer":"user","sandbox":{"type":"workspaceWrite","networkAccess":false,"writableRoots":[]}}}\n' "$id"
            else
                printf '{"id":%s,"result":{"thread":{"id":"original-thread","status":{"type":"idle"}}}}\n' "$id"
            fi
            ;;
        *'"method":"turn/start"'*'"text":"lost receipt"'*)
            printf '%s\n' '{"method":"turn/started","params":{"threadId":"original-thread","turn":{"id":"answered-turn","status":"inProgress"}}}'
            printf '{"id":%s,"result":{"turn":{"id":"answered-turn","status":"inProgress"}}}\n' "$id"
            printf '%s\n' '{"method":"item/completed","params":{"threadId":"original-thread","turnId":"answered-turn","item":{"type":"agentMessage","id":"reply","phase":"final_answer","text":"Delivered"}}}'
            ;;
        *'"method":"turn/start"'*'"text":"network fault fixture"'*)
            printf \
                '%s\n' \
                '{"method":"turn/started","params":{"threadId":"original-thread","turn":{"id":"lost-turn","status":"inProgress"}}}'
            printf \
                '{"id":%s,"result":{"turn":{"id":"lost-turn","status":"inProgress"}}}\n' \
                "$id"
            printf \
                '%s\n' \
                '{"method":"turn/completed","params":{"threadId":"original-thread","turn":{"id":"lost-turn","status":"failed","error":{"codexErrorInfo":{"responseStreamDisconnected":{"httpStatusCode":null}}}}}}'
            ;;
        *'"method":"turn/start"'*)
            if [ -f "$fixture_dir/permission-restart" ]; then
                printf '%s\n' '{"method":"turn/started","params":{"threadId":"original-thread","turn":{"id":"permission-restart-turn","status":"inProgress"}}}'
                printf '{"id":%s,"result":{"turn":{"id":"permission-restart-turn","status":"inProgress"}}}\n' "$id"
                printf '%s\n' '{"id":"approval-2","method":"item/commandExecution/requestApproval","params":{"threadId":"original-thread","turnId":"permission-restart-turn","command":"echo restarted"}}'
            elif [ -f "$fixture_dir/offline" ]; then
                printf \
                    '{"id":%s,"error":{"code":-32000,"message":"connection reset by peer"}}\n' \
                    "$id"
            elif [ -f "$fixture_dir/reject-turn" ]; then
                printf '{"id":%s,"error":{"code":-32000,"message":"continuation refused"}}\n' "$id"
            else
                printf '%s\n' '{"method":"turn/started","params":{"threadId":"original-thread","turn":{"id":"continued-turn","status":"inProgress"}}}'
                printf '{"id":%s,"result":{"turn":{"id":"continued-turn","status":"inProgress"}}}\n' "$id"
                if [ -f "$fixture_dir/elicitation" ]; then
                    printf '%s\n' '{"id":"approval-1","method":"mcpServer/elicitation/request","params":{"threadId":"original-thread","turnId":"continued-turn","serverName":"fixture","mode":"form","message":"Name?","requestedSchema":{"type":"object","properties":{"name":{"type":"string","title":"Name"}},"required":["name"]}}}'
                else
                    printf '%s\n' '{"id":"approval-1","method":"item/commandExecution/requestApproval","params":{"threadId":"original-thread","turnId":"continued-turn","command":"echo ready"}}'
                fi
            fi
            ;;
        *'"id":"approval-1"'*'"action":"accept"'*'"content":'*)
            printf '%s\n' '{"method":"turn/completed","params":{"threadId":"original-thread","turn":{"id":"continued-turn","status":"completed"}}}'
            ;;
        *'"id":"approval-1"'*'"decision":"accept"'*)
            printf '%s\n' '{"method":"turn/completed","params":{"threadId":"original-thread","turn":{"id":"continued-turn","status":"completed"}}}'
            ;;
        *'"id":"approval-2"'*'"decision":"accept"'*)
            printf '%s\n' '{"method":"turn/completed","params":{"threadId":"original-thread","turn":{"id":"permission-restart-turn","status":"completed"}}}'
            ;;
        *'"method":"turn/interrupt"'*)
            if [ -f "$fixture_dir/complete-instead-of-interrupt" ]; then
                status=completed
            else
                status=interrupted
            fi
            printf '%s\n' '{"method":"turn/completed","params":{"threadId":"original-thread","turn":{"id":"continued-turn","status":"'"$status"'"}}}'
            printf '{"id":%s,"result":{}}\n' "$id"
            ;;
        *'"method":"permissionProfile/list"'*)
            printf '%s\n' '{"id":'"$id"',"result":{"data":[{"id":":read-only","allowed":true},{"id":":workspace","allowed":true},{"id":":danger-full-access","allowed":true}]}}'
            ;;
        *'"method":"configRequirements/read"'*)
            printf '%s\n' '{"id":'"$id"',"result":{"requirements":null}}'
            ;;
        *'"method":"initialized"'*) ;;
        *'"id":'*) printf '{"id":%s,"result":{}}\n' "$id" ;;
    esac
done
"#;

async fn wire(bin: &Path) -> Vec<Value> {
    fs::read_to_string(bin.join("wire.ndjson"))
        .await
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

async fn codex_worktree_before_turn(state: &AppState) -> Session {
    let bin = state.home.join("bin");
    fs::create_dir(&bin).await.unwrap();
    let codex = bin.join("codex");
    fs::write(&codex, CODEX).await.unwrap();
    fs::set_permissions(&codex, std::fs::Permissions::from_mode(0o700))
        .await
        .unwrap();
    let path = std::env::join_paths(std::iter::once(bin.clone()).chain(std::env::split_paths(
        &std::env::var_os("PATH").unwrap_or_default(),
    )))
    .unwrap();
    let mut settings = AppSettings::default();
    settings.runtime_env.insert(
        "codex".into(),
        [("PATH".into(), path.to_string_lossy().into_owned())].into(),
    );
    state.store.save_settings(&settings).await.unwrap();

    let (workspace, repo) = init_test_git_workspace(state, "resume-repo").await;
    let (group, _) = team(state, "lead", vec![workspace.id.clone()]).await;
    let mut todo = Todo::new("Resume check");
    todo.group_id = Some(group.id.clone());
    todo.workspace_ids = vec![workspace.id.clone()];
    state.store.save_todo(&todo).await.unwrap();
    let mut updates = state.broadcast_tx.subscribe();
    // Use the local runtime to provision the worktree and persist the original user message.
    let created = launch(
        state,
        json!({
            "todoId": todo.id,
            "workspaceId": workspace.id,
            "initialPrompt": "original user request",
        }),
    )
    .await
    .unwrap();
    let mut session = wait_for_input(&mut updates, &created.id).await;
    let worktree = PathBuf::from(session.worktree_path.as_ref().unwrap());
    assert_ne!(worktree, repo);
    assert!(worktree.join(".git").is_file());
    state
        .runtime_manager
        .stop_for_history(&session.id)
        .await
        .unwrap();

    let mut agent = state
        .store
        .get_agent(&session.agent_id)
        .await
        .unwrap()
        .unwrap();
    agent.runtime = RuntimeKind::Codex;
    agent.model = "test-codex".into();
    state.store.save_agent(&agent).await.unwrap();
    session.runtime = RuntimeKind::Codex;
    session.model.clone_from(&agent.model);
    session.native_session_id = Some("original-thread".into());
    session.turn_id = None;
    session.status = SessionStatus::Starting;
    state.store.save_session(&session).await.unwrap();
    {
        let mut runtimes = state.runtimes.write().await;
        runtimes.retain(|runtime| runtime.kind != RuntimeKind::Codex);
        runtimes.push(agenta_protocol::RuntimeInfo {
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
            name: "Test Codex".into(),
            available: true,
            logged_in: true,
            auth_status: None,
            model_source: None,
            adapter_ready: true,
            path: None,
            version: None,
            detail: String::new(),
            models: ["test-codex", "next-model"]
                .into_iter()
                .map(|id| agenta_protocol::ModelInfo {
                    custom: false,
                    id: id.into(),
                    name: id.into(),
                    description: String::new(),
                    is_default: id == "test-codex",
                    efforts: Vec::new(),
                    default_effort: None,
                    codex_fast: false,
                })
                .collect(),
            capabilities: Default::default(),
        });
    }
    state
        .store
        .save_conversation_queue(
            &session.id,
            &json!({
                "entries": [{"id": "held", "text": "held queue message", "attachments": []}],
                "paused": true,
            }),
        )
        .await
        .unwrap();

    session
}

async fn recover_unfinished_codex_turn(state: &AppState) -> (Session, i64) {
    let mut session = codex_worktree_before_turn(state).await;
    session.turn_id = Some("interrupted-turn".into());
    session.status = SessionStatus::Running;
    let mut started = SessionEvent::new(&session.id, 0, SessionEventKind::TurnStarted);
    started.status = Some("inProgress".into());
    started.data = Some(json!({
        "threadId": session.native_session_id,
        "turn": {"id": session.turn_id, "status": "inProgress"},
    }));
    state
        .store
        .save_session_with_event(&mut session, &mut started)
        .await
        .unwrap();

    assert_eq!(
        service::recover_active_sessions(&state.store)
            .await
            .unwrap(),
        1
    );
    conversation_queue::recover(state).await.unwrap();
    let history = state.store.list_events(&session.id, None).await.unwrap();
    let restart = history.last().unwrap();
    assert_eq!(restart.kind, SessionEventKind::Notice);
    let data = restart.data.as_ref().unwrap();
    assert_eq!(data["interruption"], "daemonRestart");
    assert_eq!(data["turnId"], "interrupted-turn");
    assert_eq!(data["previousTurnOutcome"], "unknown");
    (session, restart.seq)
}

async fn run_startup_recovery(state: &AppState) {
    tokio::time::timeout(
        Duration::from_secs(5),
        auto_resume_restarted_sessions(state.clone()),
    )
    .await
    .expect("startup recovery should return");
}

async fn wait_for_approval(
    updates: &mut broadcast::Receiver<ServerEvent>,
    session_id: &str,
) -> ApprovalRequest {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            match updates.recv().await {
                Ok(ServerEvent::SessionUpserted { session })
                    if session.id == session_id
                        && session.status == SessionStatus::WaitingApproval =>
                {
                    break *session.pending_approval.unwrap();
                }
                Ok(_) => {}
                Err(broadcast::error::RecvError::Lagged(_)) => {}
                Err(error) => panic!("session event stream closed: {error}"),
            }
        }
    })
    .await
    .expect("the continued Codex turn should request approval")
}

async fn wait_for_approval_id(
    updates: &mut broadcast::Receiver<ServerEvent>,
    session_id: &str,
    approval_id: &str,
) -> ApprovalRequest {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            match updates.recv().await {
                Ok(ServerEvent::SessionUpserted { session })
                    if session.id == session_id
                        && session.status == SessionStatus::WaitingApproval
                        && session
                            .pending_approval
                            .as_ref()
                            .is_some_and(|pending| pending.id == approval_id) =>
                {
                    break *session.pending_approval.unwrap();
                }
                Ok(_) => {}
                Err(broadcast::error::RecvError::Lagged(_)) => {}
                Err(error) => panic!("session event stream closed: {error}"),
            }
        }
    })
    .await
    .expect("the restarted Codex turn should request its own approval")
}

async fn waiting_codex_approval(
    state: &AppState,
    updates: &mut broadcast::Receiver<ServerEvent>,
) -> Session {
    waiting_codex_approval_with_preset(state, updates, None).await
}

async fn waiting_codex_approval_with_preset(
    state: &AppState,
    updates: &mut broadcast::Receiver<ServerEvent>,
    preset: Option<CodexPermissionPreset>,
) -> Session {
    let mut session = codex_worktree_before_turn(state).await;
    if preset.is_some() {
        fs::write(state.home.join("bin/permission-preset"), "")
            .await
            .unwrap();
    }
    session.status = SessionStatus::WaitingInput;
    session.codex_options = Some(CodexTurnOptions {
        model: Some(session.model.clone()),
        permission_mode: Some(
            preset
                .map(CodexPermissionPreset::approval_policy)
                .unwrap_or("on-request")
                .into(),
        ),
        permission_preset: preset,
        ..Default::default()
    });
    state.store.save_session(&session).await.unwrap();
    // Drop setup events so the runtime start and approval fit in the channel.
    while updates.try_recv().is_ok() {}
    dispatch(
        state,
        "session.send",
        Some(json!({"sessionId": session.id, "text": "first request"})),
    )
    .await
    .unwrap();
    let pending = wait_for_approval(updates, &session.id).await;
    assert_eq!(pending.id, "approval-1");
    let saved = state.store.get_session(&session.id).await.unwrap().unwrap();
    assert_eq!(saved.status, SessionStatus::WaitingApproval);
    assert_eq!(saved.turn_id.as_deref(), Some("continued-turn"));
    saved
}

fn restart_options(session: &Session, preset: CodexPermissionPreset) -> CodexTurnOptions {
    CodexTurnOptions {
        model: Some(session.model.clone()),
        permission_preset: Some(preset),
        permission_mode: Some(preset.approval_policy().into()),
        ..Default::default()
    }
}

async fn assert_conversation_preserved(
    state: &AppState,
    session_id: &str,
    history: &[SessionEvent],
) {
    let prompts: Vec<_> = history
        .iter()
        .filter(|event| event.kind == SessionEventKind::UserMessage)
        .map(|event| event.text.as_deref())
        .collect();
    assert_eq!(prompts, [Some("original user request")]);
    assert_eq!(
        dispatch(
            state,
            "session.queue",
            Some(json!({"sessionId": session_id}))
        )
        .await
        .unwrap(),
        json!({
            "messages": [{"id": "held", "text": "held queue message", "attachmentNames": [], "attachments": []}],
            "paused": true, "sendingId": null, "error": null,
        })
    );
}

#[tokio::test]
async fn model_switch_resumes_the_original_codex_thread_with_the_new_model() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut session = codex_worktree_before_turn(&state).await;
    session.status = SessionStatus::WaitingInput;
    state.store.save_session(&session).await.unwrap();
    let bin = state.home.join("bin");
    fs::write(bin.join("model-resume-warning"), "")
        .await
        .unwrap();

    dispatch(
        &state,
        "session.configureTarget",
        Some(json!({
            "sessionId": session.id, "runtime": "codex", "model": "next-model",
        })),
    )
    .await
    .unwrap();
    let mut updates = state.broadcast_tx.subscribe();
    dispatch(
        &state,
        "session.send",
        Some(json!({
            "sessionId": session.id, "text": "Continue the original request",
        })),
    )
    .await
    .unwrap();
    let pending = wait_for_approval(&mut updates, &session.id).await;
    dispatch(
        &state,
        "session.approve",
        Some(json!({
            "sessionId": session.id, "approvalId": pending.id, "decision": "accept",
        })),
    )
    .await
    .unwrap();
    let completed = wait_for_input(&mut updates, &session.id).await;
    assert_eq!(completed.native_session_id, session.native_session_id);
    assert_eq!(completed.worktree_path, session.worktree_path);

    let frames = wire(&bin).await;
    assert!(!frames.iter().any(|frame| frame["method"] == "thread/start"));
    let resume = frames
        .iter()
        .find(|frame| frame["method"] == "thread/resume")
        .unwrap();
    let turn = frames
        .iter()
        .find(|frame| frame["method"] == "turn/start")
        .unwrap();
    for frame in [resume, turn] {
        assert_eq!(frame["params"]["threadId"], "original-thread");
        assert_eq!(frame["params"]["model"], "next-model");
    }
    assert_eq!(
        turn["params"]["input"][0]["text"],
        "Continue the original request"
    );
    assert_eq!(turn["params"]["input"].as_array().unwrap().len(), 1);

    let history = state.store.list_events(&session.id, None).await.unwrap();
    let handoffs: Vec<_> = history
        .iter()
        .filter_map(|event| event.data.as_ref()?.get("modelHandoff"))
        .collect();
    assert_eq!(
        handoffs,
        [&json!({"from": "test-codex", "to": "next-model"})]
    );
    assert!(history
        .iter()
        .any(|event| event.kind == SessionEventKind::TurnCompleted));
    assert!(history.iter().all(|event| event
        .text
        .as_deref()
        .is_none_or(|text| !text.starts_with("This session was recorded with model"))));

    consumer.abort();
    let _ = consumer.await;
    cleanup(state).await;
}

#[tokio::test]
async fn session_approve_forwards_elicitation_content_and_rejects_invalid_forms() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut session = codex_worktree_before_turn(&state).await;
    session.status = SessionStatus::WaitingInput;
    state.store.save_session(&session).await.unwrap();
    let bin = state.home.join("bin");
    fs::write(bin.join("elicitation"), "").await.unwrap();

    let mut updates = state.broadcast_tx.subscribe();
    dispatch(
        &state,
        "session.send",
        Some(json!({"sessionId": session.id, "text": "Need approval"})),
    )
    .await
    .unwrap();
    let pending = wait_for_approval(&mut updates, &session.id).await;
    assert_eq!(pending.kind, agenta_protocol::ApprovalKind::Elicitation);
    let elicitation = pending.elicitation.as_ref().unwrap();
    assert_eq!(elicitation.mode, agenta_protocol::ElicitationMode::Form);
    assert_eq!(elicitation.fields.len(), 1);
    assert_eq!(elicitation.fields[0].name, "name");
    assert!(elicitation.fields[0].required);

    // Invalid form content is surfaced to the caller and leaves the approval
    // pending so the user can correct it.
    let error = dispatch(
        &state,
        "session.approve",
        Some(json!({
            "sessionId": session.id, "approvalId": pending.id,
            "decision": "accept", "content": {}
        })),
    )
    .await
    .unwrap_err();
    assert!(error.message.contains("缺少必填字段"));
    let saved = state.store.get_session(&session.id).await.unwrap().unwrap();
    assert_eq!(saved.status, SessionStatus::WaitingApproval);
    assert_eq!(saved.pending_approval.unwrap().id, pending.id);

    let error = dispatch(
        &state,
        "session.approve",
        Some(json!({
            "sessionId": session.id, "approvalId": pending.id,
            "decision": "acceptForSession"
        })),
    )
    .await
    .unwrap_err();
    assert!(error.message.contains("不支持的审批决定"));

    dispatch(
        &state,
        "session.approve",
        Some(json!({
            "sessionId": session.id, "approvalId": pending.id,
            "decision": "accept", "content": {"name": "Ada", "extra": 1}
        })),
    )
    .await
    .unwrap();
    let completed = wait_for_input(&mut updates, &session.id).await;
    assert_eq!(completed.status, SessionStatus::WaitingInput);

    let frames = wire(&bin).await;
    let reply = frames
        .iter()
        .find(|frame| frame["id"] == "approval-1" && frame.get("result").is_some())
        .unwrap();
    assert_eq!(
        reply["result"],
        json!({"action": "accept", "content": {"name": "Ada"}, "_meta": null})
    );

    consumer.abort();
    let _ = consumer.await;
    cleanup(state).await;
}

#[tokio::test]
async fn switching_runtime_delivers_saved_context_to_the_new_codex_thread() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut session = codex_worktree_before_turn(&state).await;
    session.runtime = RuntimeKind::Antigravity;
    session.model = "previous-model".into();
    session.native_session_id = Some("original-acp-thread".into());
    session.status = SessionStatus::WaitingInput;
    state.store.save_session(&session).await.unwrap();
    let mut prior_reply = SessionEvent::new(&session.id, 0, SessionEventKind::AssistantMessage)
        .text("Earlier work found the project build step.");
    state
        .store
        .save_session_with_event(&mut session, &mut prior_reply)
        .await
        .unwrap();
    let bin = state.home.join("bin");
    fs::write(bin.join("allow-thread-start"), "").await.unwrap();

    dispatch(
        &state,
        "session.configureTarget",
        Some(json!({
            "sessionId": session.id, "runtime": "codex", "model": "next-model",
        })),
    )
    .await
    .unwrap();
    let mut updates = state.broadcast_tx.subscribe();
    dispatch(
        &state,
        "session.send",
        Some(json!({
            "sessionId": session.id, "text": "Use the earlier build result",
        })),
    )
    .await
    .unwrap();
    wait_for_approval(&mut updates, &session.id).await;

    let frames = wire(&bin).await;
    assert!(!frames
        .iter()
        .any(|frame| frame["method"] == "thread/resume"));
    let start = frames
        .iter()
        .find(|frame| frame["method"] == "thread/start")
        .unwrap();
    assert_eq!(
        start["params"]["cwd"],
        session.worktree_path.as_deref().unwrap()
    );
    assert_eq!(start["params"]["model"], "next-model");
    let instructions = start["params"]["developerInstructions"].as_str().unwrap();
    assert!(instructions.contains("original user request"));
    assert!(instructions.contains("Earlier work found the project build step."));
    let turn = frames
        .iter()
        .find(|frame| frame["method"] == "turn/start")
        .unwrap();
    assert_eq!(
        turn["params"]["input"][0]["text"],
        "Use the earlier build result"
    );

    consumer.abort();
    let _ = consumer.await;
    cleanup(state).await;
}

#[tokio::test]
async fn queued_prompt_after_agent_handoff_uses_the_new_account_and_approval_policy() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut session = codex_worktree_before_turn(&state).await;
    session.status = SessionStatus::Interrupted;
    session.default_approval_reviewer = ApprovalReviewer::AutoReview;
    session.codex_options = Some(CodexTurnOptions {
        model: Some(session.model.clone()),
        permission_mode: Some("never".into()),
        permission_preset: Some(CodexPermissionPreset::FullAccess),
        fast: Some(true),
        ..Default::default()
    });
    state.store.save_session(&session).await.unwrap();
    assert!(state.store.set_session_approval_reviewer(&session.id, ApprovalReviewer::AutoReview).await.unwrap());
    // A queue saved before the handoff still contains the old account's options.
    state.store.save_conversation_queue(&session.id, &json!({
        "entries": [{"id": "held", "text": "held queue message", "attachments": [],
                     "codex_options": session.codex_options}],
        "paused": true,
    })).await.unwrap();

    let home = state.home.join("other-account");
    fs::create_dir(&home).await.unwrap();
    fs::write(home.join("auth.json"), "{}").await.unwrap();
    let mut runtime = state.runtimes.read().await.iter()
        .find(|rt| rt.kind == RuntimeKind::Codex).unwrap().clone();
    runtime.models.retain(|model| model.id == "next-model");
    runtime.models[0].name = "New account model".into();
    let account = CodexAccount {
        id: new_id(),
        name: "Other".into(),
        home: home.canonicalize().unwrap().to_string_lossy().into_owned(),
        runtime,
        checked_at: Utc::now(),
    };
    state.store.save_codex_account(&account).await.unwrap();
    let mut agent = service::default_agent(RuntimeKind::Codex, "next-model", Effort::Medium, "Other");
    agent.codex_account_id = Some(account.id.clone());
    state.store.save_agent(&agent).await.unwrap();
    let switched = dispatch(&state, "session.configureTarget", Some(json!({
        "sessionId": session.id, "agentId": agent.id,
    }))).await.unwrap();
    assert_eq!(switched["codexAccountId"], account.id);
    assert!(conversation_queue::list(&state, &session.id).await.unwrap().paused);

    let bin = state.home.join("bin");
    fs::write(bin.join("allow-thread-start"), "").await.unwrap();
    let mut updates = state.broadcast_tx.subscribe();
    dispatch(&state, "session.queueResume", Some(json!({"sessionId": session.id}))).await.unwrap();
    wait_for_approval(&mut updates, &session.id).await;
    let frames = wire(&bin).await;
    for method in ["thread/start", "turn/start"] {
        let frame = frames.iter().find(|frame| frame["method"] == method).unwrap();
        let params = &frame["params"];
        assert_eq!(params["model"], "next-model", "{method}");
        assert_eq!(params["serviceTier"], "default", "{method}");
        assert_eq!(params["approvalsReviewer"], "user", "{method}");
        assert_eq!(params["approvalPolicy"], "on-request", "{method}");
    }
    let history = state.store.list_events(&session.id, None).await.unwrap();
    let handoff = history.iter().find_map(|event| event.data.as_ref()?.get("modelHandoff")).unwrap();
    assert_eq!(handoff, &json!({"from": "test-codex", "to": "New account model"}));
    assert!(conversation_queue::list(&state, &session.id).await.unwrap().messages.is_empty());
    consumer.abort();
    let _ = consumer.await;
    cleanup(state).await;
}

#[tokio::test]
async fn queue_resume_allows_stop_during_native_attach_then_retries_once() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut session = codex_worktree_before_turn(&state).await;
    session.status = SessionStatus::Interrupted;
    state.store.save_session(&session).await.unwrap();
    let bin = state.home.join("bin");
    let gate = bin.join("hold-resume");
    fs::write(&gate, "").await.unwrap();
    let params = || Some(json!({"sessionId": session.id}));

    let sending = tokio::time::timeout(
        Duration::from_secs(3),
        dispatch(&state, "session.queueResume", params()),
    ).await.expect("queue admission must not wait for thread/resume").unwrap();
    assert_eq!(sending["sendingId"], "held");
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if fs::read_to_string(bin.join("wire.ndjson")).await.unwrap_or_default()
                .contains("thread/resume")
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }).await.expect("the fixture should be waiting on thread/resume");

    tokio::time::timeout(Duration::from_secs(2), async {
        let starting = state.store.get_session(&session.id).await.unwrap().unwrap();
        assert_eq!(starting.status, SessionStatus::Starting);
        dispatch(&state, "session.queueAdd", Some(json!({
            "sessionId": session.id, "text": "later",
        }))).await.unwrap();
        dispatch(&state, "session.interrupt", params()).await.unwrap();
    }).await.expect("the interrupted handoff must not hold session_updates");
    let held = conversation_queue::list(&state, &session.id).await.unwrap();
    assert!(held.paused);
    assert!(held.sending_id.is_none());
    assert_eq!(held.messages.len(), 2);
    assert_eq!(held.messages[0].id, "held");
    assert_eq!(held.messages[1].text, "later");
    assert!(!state.runtime_manager.is_running(&session.id).await);
    assert!(wire(&bin).await.iter().all(|frame| frame["method"] != "turn/start"));

    fs::remove_file(gate).await.unwrap();
    // A failed native attach must release only its own reservation and keep
    // the extra message that arrived while the first attempt was blocked.
    fs::write(bin.join("wrong-thread"), "").await.unwrap();
    let mut updates = state.broadcast_tx.subscribe();
    dispatch(&state, "session.queueResume", params()).await.unwrap();
    let restored = wait_for_input(&mut updates, &session.id).await;
    assert_eq!(restored.native_session_id, session.native_session_id);
    let history = state.store.list_events(&session.id, None).await.unwrap();
    assert!(history.iter().any(|event| event.kind == SessionEventKind::Error
        && event.data.as_ref().is_some_and(|data| data["phase"] == "before_send")));
    assert!(!history.iter().any(|event| event.kind == SessionEventKind::UserMessage
        && event.data.as_ref().is_some_and(|data| data["queueId"].is_string())));
    let failed = conversation_queue::list(&state, &session.id).await.unwrap();
    assert!(failed.paused);
    assert_eq!(failed.sending_id, None);
    assert!(failed.error.as_deref().unwrap().contains("不同的线程"));
    assert_eq!(json!(failed.messages), json!(held.messages));

    fs::remove_file(bin.join("wrong-thread")).await.unwrap();
    let mut updates = state.broadcast_tx.subscribe();
    dispatch(&state, "session.queueResume", params()).await.unwrap();
    wait_for_approval(&mut updates, &session.id).await;
    let pending = conversation_queue::list(&state, &session.id).await.unwrap();
    assert!(!pending.paused);
    assert_eq!(pending.sending_id, None);
    assert_eq!(pending.messages.len(), 1);
    assert_eq!(pending.messages[0].id, held.messages[1].id);
    let frames = wire(&bin).await;
    let mut starts = frames.iter().filter(|frame| frame["method"] == "turn/start");
    let start = starts.next().unwrap();
    assert_eq!(start["params"]["threadId"], "original-thread");
    assert_eq!(start["params"]["input"][0]["text"], "held queue message");
    assert!(starts.next().is_none());
    assert!(frames.iter().all(|frame| frame["method"] != "thread/start"));
    consumer.abort();
    let _ = consumer.await;
    cleanup(state).await;
}

async fn restarting_before_turn_projection() -> (
    AppState,
    String,
    agenta_runtime::RuntimeEvent,
    mpsc::UnboundedReceiver<agenta_runtime::RuntimeEvent>,
) {
    let (mut state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let (session, _) = recover_unfinished_codex_turn(&state).await;
    consumer.abort();
    let _ = consumer.await;

    // Control the restarted event pump so the stop can land between durable writes.
    let (tx, mut events) = mpsc::unbounded_channel();
    state.runtime_manager = RuntimeManager::new(tx, state.home.join("runtimes/codex"));
    run_startup_recovery(&state).await;
    let start = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let mut delivery = events.recv().await.unwrap();
            if delivery.event.kind == SessionEventKind::TurnStarted {
                break delivery;
            }
            crate::events::apply_delivery(&state, &mut delivery).await.unwrap();
        }
    })
    .await
    .unwrap();
    assert_eq!(
        state.runtime_manager.interruptible_turn(&session.id).await.as_ref(),
        Some(&start.event.id)
    );
    (state, session.id, start, events)
}

#[tokio::test]
async fn stopping_an_unpersisted_codex_start_retires_queued_events() {
    let (state, id, mut start, _events) = restarting_before_turn_projection().await;
    {
        let _update = state.session_updates.lock().await;
        interrupt_session_locked(&state, &id, Some(start.event.id.clone())).await.unwrap();
    }
    assert!(start.is_retired());
    crate::events::apply_delivery(&state, &mut start).await.unwrap();
    let saved = state.store.get_session(&id).await.unwrap().unwrap();
    assert_eq!(saved.status, SessionStatus::Interrupted);
    assert!(saved.turn_id.is_none());
    let history = state.store.list_events(&id, None).await.unwrap();
    assert!(history.iter().all(|event| event.id != start.event.id));
    let stop = history.last().unwrap().data.as_ref().unwrap();
    assert_eq!(stop["stopRequested"], true);
    assert!(stop["turnId"].is_null());
    assert_eq!(service::recover_active_sessions(&state.store).await.unwrap(), 0);
    run_startup_recovery(&state).await;
    assert!(!state.runtime_manager.is_running(&id).await);
    cleanup(state).await;
}

#[tokio::test]
async fn only_the_current_stop_blocks_restart_before_codex_acknowledges() {
    for (status, scoped) in [
        (SessionStatus::Starting, false),
        (SessionStatus::Starting, true),
        (SessionStatus::Running, true),
    ] {
        let (state, id, mut start, mut events) = restarting_before_turn_projection().await;
        crate::events::apply_delivery(&state, &mut start).await.unwrap();
        if status == SessionStatus::Running {
            let mut running = events.recv().await.unwrap();
            assert_eq!(running.event.status.as_deref(), Some("running"));
            crate::events::apply_delivery(&state, &mut running).await.unwrap();
        }
        let saved = state.store.get_session(&id).await.unwrap().unwrap();
        assert_eq!(saved.status, status);
        assert_eq!(saved.turn_id.is_none(), status == SessionStatus::Starting);
        let history = state.store.list_events(&id, None).await.unwrap();
        let old = history.iter().find(|event| {
            event.kind == SessionEventKind::TurnStarted
                && event.data.as_ref().is_some_and(|data| data["turn"]["id"] == "interrupted-turn")
        }).unwrap();
        let queue = dispatch(&state, "session.queueResume", Some(json!({"sessionId": id})))
            .await.unwrap();
        assert_eq!(queue["paused"], false);
        {
            let _update = state.session_updates.lock().await;
            interrupt_session_locked(&state, &id, Some(old.id.clone())).await.unwrap();
            assert!(!conversation_queue::list(&state, &id).await.unwrap().paused);
            assert_eq!(state.store.list_events(&id, None).await.unwrap().len(), history.len());
            interrupt_session_locked(&state, &id, scoped.then(|| start.event.id.clone()))
                .await.unwrap();
        }
        assert!(conversation_queue::list(&state, &id).await.unwrap().paused);
        let history = state.store.list_events(&id, None).await.unwrap();
        let stop = history.last().unwrap();
        assert_eq!(stop.kind, SessionEventKind::Notice);
        assert_eq!(stop.data.as_ref().unwrap()["stopRequested"], true);
        assert_eq!(stop.data.as_ref().unwrap()["turnId"], "continued-turn");

        // Observe the native interrupt without persisting its notification or any reply.
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let event = events.recv().await.unwrap().event;
                if let Some(data) = event.data.filter(|data| data["interruptRequested"] == true) {
                    assert_eq!(data["turnId"], "continued-turn");
                    break;
                }
            }
        })
        .await
        .expect("the active turn should receive the interrupt");
        state.runtime_manager.stop_for_history(&id).await.unwrap();
        assert_eq!(service::recover_active_sessions(&state.store).await.unwrap(), 1);
        let recovered = state.store.get_session(&id).await.unwrap().unwrap();
        let seq = service::restart_candidate_seq(&state.store, &recovered).await.unwrap().unwrap();
        let restart = state.store.get_session_event(&id, seq).await.unwrap().unwrap();
        assert_eq!(restart.data.unwrap()["turnId"], "continued-turn");
        assert!(!service::restart_can_auto_continue(&state.store, &recovered, seq).await.unwrap());
        run_startup_recovery(&state).await;
        assert!(!state.runtime_manager.is_running(&id).await);
        cleanup(state).await;
    }
}

#[tokio::test]
async fn expired_anchor_leaves_network_retry_for_explicit_cancellation() {
    let (state, id, mut start, mut events) = restarting_before_turn_projection().await;
    crate::events::apply_delivery(&state, &mut start).await.unwrap();
    let mut running = events.recv().await.unwrap();
    assert_eq!(running.event.status.as_deref(), Some("running"));
    crate::events::apply_delivery(&state, &mut running).await.unwrap();
    state.runtime_manager.stop_for_history(&id).await.unwrap();
    let mut failure = SessionEvent::new(&id, 0, SessionEventKind::TurnCompleted)
        .status("failed")
        .data(json!({
            "threadId": "original-thread",
            "turn": {"id": "continued-turn", "status": "failed",
                     "error": {"codexErrorInfo": "responseStreamDisconnected"}},
        }));
    {
        let _update = state.session_updates.lock().await;
        crate::events::record_locked(&state, &mut failure, true).await.unwrap();
        interrupt_session_locked(&state, &id, Some(start.event.id)).await.unwrap();
        let history = state.store.list_events(&id, Some(failure.seq)).await.unwrap();
        let [scheduled] = history.as_slice() else { panic!("expected one pending retry") };
        assert_eq!(scheduled.data.as_ref().unwrap()["networkRecovery"]["phase"], "scheduled");
        interrupt_session_locked(&state, &id, None).await.unwrap();
        let history = state.store.list_events(&id, Some(scheduled.seq)).await.unwrap();
        let [cancelled] = history.as_slice() else { panic!("expected one cancellation") };
        let data = cancelled.data.as_ref().unwrap();
        assert_eq!(data["networkRecovery"]["phase"], "cancelled");
        assert_eq!(data["networkRecovery"]["scheduledSeq"], scheduled.seq);
        assert_eq!(data["stopRequested"], true);
    }
    cleanup(state).await;
}

#[tokio::test]
async fn startup_preserves_codex_final_answer_without_resubmitting_the_turn() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut session = codex_worktree_before_turn(&state).await;
    session.status = SessionStatus::WaitingInput;
    state.store.save_session(&session).await.unwrap();
    let mut updates = state.broadcast_tx.subscribe();
    dispatch(
        &state,
        "session.send",
        Some(json!({
            "sessionId": session.id, "text": "lost receipt",
        })),
    )
    .await
    .unwrap();
    let answer_seq = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let ServerEvent::SessionEvent { event } = updates.recv().await.unwrap() {
                if event.session_id == session.id
                    && event.kind == SessionEventKind::AssistantMessage
                {
                    break event.seq;
                }
            }
        }
    })
    .await
    .unwrap();
    state
        .runtime_manager
        .stop_for_history(&session.id)
        .await
        .unwrap();
    assert_eq!(
        service::recover_active_sessions(&state.store)
            .await
            .unwrap(),
        1
    );
    conversation_queue::recover(&state).await.unwrap();
    run_startup_recovery(&state).await;
    let saved = state.store.get_session(&session.id).await.unwrap().unwrap();
    assert_eq!(saved.status, SessionStatus::WaitingInput);
    assert_eq!(saved.native_session_id, session.native_session_id);
    assert!(saved.turn_id.is_none() && saved.last_turn_outcome.is_none() && saved.unread);
    let history = state.store.list_events(&session.id, None).await.unwrap();
    let restart = history.last().unwrap();
    let data = restart.data.as_ref().unwrap();
    assert_eq!(data["previousTurnOutcome"], "answered");
    assert_eq!(data["previousFinalAnswerSeq"], answer_seq);
    assert!(data["previousTurnEndSeq"].is_null());
    assert!(
        !service::restart_can_auto_continue(&state.store, &saved, restart.seq)
            .await
            .unwrap()
    );
    assert_eq!(
        service::recover_active_sessions(&state.store)
            .await
            .unwrap(),
        0
    );

    dispatch(
        &state,
        "session.send",
        Some(json!({
            "sessionId": session.id, "text": "next request",
        })),
    )
    .await
    .unwrap();
    wait_for_approval(&mut updates, &session.id).await;
    let frames = wire(&state.home.join("bin")).await;
    let prompts: Vec<_> = frames
        .iter()
        .filter(|f| f["method"] == "turn/start")
        .map(|f| f["params"]["input"][0]["text"].as_str().unwrap())
        .collect();
    assert_eq!(prompts, ["lost receipt", "next request"]);
    consumer.abort();
    let _ = consumer.await;
    cleanup(state).await;
}

#[tokio::test]
async fn startup_continues_an_unfinished_codex_turn_without_a_user_message() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let (session, restart_seq) = recover_unfinished_codex_turn(&state).await;
    let mut updates = state.broadcast_tx.subscribe();

    run_startup_recovery(&state).await;
    let pending = wait_for_approval(&mut updates, &session.id).await;
    assert_eq!(pending.id, "approval-1");
    let saved = state.store.get_session(&session.id).await.unwrap().unwrap();
    assert_eq!(saved.status, SessionStatus::WaitingApproval);
    assert_eq!(saved.turn_id.as_deref(), Some("continued-turn"));
    assert_eq!(saved.pending_approval.unwrap().id, pending.id);

    dispatch(
        &state,
        "session.approve",
        Some(json!({
            "sessionId": session.id, "approvalId": pending.id, "decision": "accept",
        })),
    )
    .await
    .unwrap();
    let completed = wait_for_input(&mut updates, &session.id).await;
    assert_eq!(completed.status, SessionStatus::WaitingInput);
    assert!(completed.pending_approval.is_none());
    assert_eq!(completed.native_session_id, session.native_session_id);
    assert_eq!(completed.worktree_path, session.worktree_path);

    let history = state.store.list_events(&session.id, None).await.unwrap();
    let continuing: Vec<_> = history
        .iter()
        .filter(|event| {
            event.kind == SessionEventKind::Notice
                && event
                    .data
                    .as_ref()
                    .is_some_and(|data| data["restartRecovery"]["phase"] == "continuing")
        })
        .collect();
    assert_eq!(continuing.len(), 1);
    assert!(continuing[0].seq > restart_seq);
    assert_eq!(
        continuing[0].data.as_ref().unwrap()["restartRecovery"]["restartSeq"],
        restart_seq
    );
    assert!(history
        .iter()
        .any(|event| event.kind == SessionEventKind::Notice
            && event.seq > continuing[0].seq
            && event
                .data
                .as_ref()
                .is_some_and(|data| data["autoResume"] == true
                    && data["reason"] == "daemonRestart"
                    && data["restartSeq"] == restart_seq)));
    assert!(history
        .iter()
        .any(|event| event.kind == SessionEventKind::TurnCompleted
            && event.status.as_deref() == Some("completed")
            && event
                .data
                .as_ref()
                .is_some_and(|data| data["turn"]["id"] == "continued-turn")));
    assert_conversation_preserved(&state, &session.id, &history).await;

    let frames = wire(&state.home.join("bin")).await;
    let thread_and_turn_requests: Vec<_> = frames
        .iter()
        .filter(|frame| {
            matches!(
                frame["method"].as_str(),
                Some("thread/resume" | "thread/start" | "turn/start" | "turn/steer")
            )
        })
        .collect();
    let [resume, start] = thread_and_turn_requests.as_slice() else {
        panic!("expected one thread/resume followed by one turn/start, got {thread_and_turn_requests:?}");
    };
    assert_eq!(resume["method"], "thread/resume");
    assert_eq!(resume["params"]["threadId"], "original-thread");
    assert_eq!(resume["params"]["excludeTurns"], true);
    assert_eq!(
        resume["params"]["cwd"],
        session.worktree_path.as_deref().unwrap()
    );
    assert_eq!(start["method"], "turn/start");
    assert_eq!(start["params"]["threadId"], "original-thread");
    assert_eq!(start["params"]["input"], json!([]));

    consumer.abort();
    let _ = consumer.await;
    cleanup(state).await;
}

#[tokio::test]
async fn rejected_startup_continuation_can_be_retried_manually() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let (session, restart_seq) = recover_unfinished_codex_turn(&state).await;
    let bin = state.home.join("bin");
    fs::write(bin.join("reject-turn"), "").await.unwrap();

    run_startup_recovery(&state).await;
    let saved = state.store.get_session(&session.id).await.unwrap().unwrap();
    assert_eq!(saved.status, SessionStatus::Interrupted);
    assert_eq!(saved.native_session_id, session.native_session_id);
    let history = state.store.list_events(&session.id, None).await.unwrap();
    let failure = history
        .iter()
        .find_map(|event| {
            event
                .data
                .as_ref()
                .and_then(|data| data.get("restartRecovery"))
                .filter(|recovery| recovery["phase"] == "continuationFailed")
        })
        .expect("startup recovery should persist the continuation failure");
    assert_eq!(failure["restartSeq"], restart_seq);
    assert!(failure["error"]
        .as_str()
        .unwrap()
        .contains("continuation refused"));
    assert!(history.iter().all(|event| event
        .data
        .as_ref()
        .is_none_or(|data| data["autoResume"] != true)));
    assert_conversation_preserved(&state, &session.id, &history).await;

    fs::remove_file(bin.join("reject-turn")).await.unwrap();
    let mut updates = state.broadcast_tx.subscribe();
    let response = dispatch(
        &state,
        "session.resume",
        Some(json!({"sessionId": session.id})),
    )
    .await
    .unwrap();
    assert_eq!(response, json!({"ok": true}));
    assert_eq!(
        wait_for_approval(&mut updates, &session.id).await.id,
        "approval-1"
    );

    consumer.abort();
    let _ = consumer.await;
    cleanup(state).await;
}

#[tokio::test]
async fn session_resume_codex_uses_empty_input_on_the_original_thread() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let session = codex_worktree_before_turn(&state).await;
    let mut updates = state.broadcast_tx.subscribe();
    let bin = state.home.join("bin");

    assert_eq!(
        service::recover_active_sessions(&state.store)
            .await
            .unwrap(),
        1
    );
    let (candidate, seq) = service::auto_resumable_restart_sessions(&state.store)
        .await
        .unwrap()
        .pop()
        .unwrap();
    restore_restarted_session(&state, &candidate, seq)
        .await
        .unwrap();
    let saved = || async { state.store.get_session(&session.id).await.unwrap().unwrap() };
    assert_eq!(saved().await.status, SessionStatus::Interrupted);
    let wire_after_restart = wire(&bin).await;
    assert!(wire_after_restart.iter().any(|frame| {
        frame["method"] == "thread/resume"
            && frame["params"]["threadId"] == "original-thread"
            && frame["params"]["cwd"] == session.worktree_path.as_deref().unwrap()
            && frame["params"]["excludeTurns"] == true
    }));
    assert!(wire_after_restart
        .iter()
        .all(|frame| frame["method"] != "turn/start"));

    let params = || Some(json!({"sessionId": session.id}));
    fs::write(bin.join("reject-turn"), "").await.unwrap();
    let error = dispatch(&state, "session.resume", params())
        .await
        .unwrap_err();
    assert!(
        error.message.contains("continuation refused"),
        "{}",
        error.message
    );
    assert_eq!(saved().await.status, SessionStatus::Interrupted);

    fs::remove_file(bin.join("reject-turn")).await.unwrap();
    while updates.try_recv().is_ok() {}
    assert_eq!(
        dispatch(&state, "session.resume", params()).await.unwrap(),
        json!({"ok": true})
    );
    let pending = wait_for_approval(&mut updates, &session.id).await;
    let blocked = dispatch(&state, "session.resume", params())
        .await
        .unwrap_err();
    assert_eq!(blocked.message, "会话正在等待审批");
    assert_eq!(saved().await.pending_approval.unwrap().id, pending.id);
    dispatch(
        &state,
        "session.approve",
        Some(json!({
            "sessionId": session.id, "approvalId": pending.id, "decision": "accept",
        })),
    )
    .await
    .unwrap();
    assert_eq!(
        wait_for_input(&mut updates, &session.id).await.status,
        SessionStatus::WaitingInput
    );

    let history = state.store.list_events(&session.id, None).await.unwrap();
    assert_conversation_preserved(&state, &session.id, &history).await;
    assert_eq!(
        history
            .iter()
            .filter(|event| {
                event.kind == SessionEventKind::Notice
                    && event
                        .data
                        .as_ref()
                        .is_some_and(|data| data["autoResume"] == true)
            })
            .count(),
        1
    );
    assert!(history
        .iter()
        .any(|event| event.kind == SessionEventKind::TurnCompleted
            && event
                .data
                .as_ref()
                .is_some_and(|data| data["turn"]["id"] == "continued-turn")));

    state
        .runtime_manager
        .stop_for_history(&session.id)
        .await
        .unwrap();
    let mut failed = saved().await;
    failed.status = SessionStatus::Failed;
    state.store.save_session(&failed).await.unwrap();
    fs::write(bin.join("wrong-thread"), "").await.unwrap();
    let error = dispatch(&state, "session.resume", params())
        .await
        .unwrap_err();
    assert!(error.message.contains("不同的线程"), "{}", error.message);
    assert_eq!(saved().await.status, SessionStatus::Failed);
    assert_eq!(saved().await.native_session_id, session.native_session_id);

    let frames = wire(&bin).await;
    let starts: Vec<_> = frames
        .iter()
        .filter(|frame| frame["method"] == "turn/start")
        .collect();
    assert_eq!(starts.len(), 2);
    for start in starts {
        assert_eq!(start["params"]["threadId"], "original-thread");
        assert_eq!(start["params"]["input"], json!([]));
    }
    assert!(frames.iter().all(|frame| frame["method"] != "thread/start"));
    consumer.abort();
    let _ = consumer.await;
    cleanup(state).await;
}

#[tokio::test]
async fn startup_auto_resumes_unpaused_queue_after_restart_continuation_completes() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut session = codex_worktree_before_turn(&state).await;
    state
        .store
        .save_conversation_queue(
            &session.id,
            &json!({
                "entries": [{
                    "id": "queued-after-restart",
                    "text": "deliver after auto resume",
                    "attachments": [],
                }],
                "paused": false,
                "sending_id": null,
            }),
        )
        .await
        .unwrap();
    session.turn_id = Some("interrupted-turn".into());
    session.status = SessionStatus::Running;
    let mut started = SessionEvent::new(&session.id, 0, SessionEventKind::TurnStarted);
    started.status = Some("inProgress".into());
    started.data = Some(json!({
        "threadId": session.native_session_id,
        "turn": {"id": session.turn_id, "status": "inProgress"},
    }));
    state
        .store
        .save_session_with_event(&mut session, &mut started)
        .await
        .unwrap();

    assert_eq!(
        service::recover_active_sessions(&state.store)
            .await
            .unwrap(),
        1
    );
    conversation_queue::recover(&state).await.unwrap();
    // Safe before continuation begins: still paused until daemonRestart confirms.
    let recovered_queue = conversation_queue::list(&state, &session.id).await.unwrap();
    assert!(recovered_queue.paused);
    assert_eq!(recovered_queue.messages.len(), 1);

    let mut updates = state.broadcast_tx.subscribe();
    run_startup_recovery(&state).await;
    let pending = wait_for_approval(&mut updates, &session.id).await;
    let during_continuation = conversation_queue::list(&state, &session.id).await.unwrap();
    assert!(!during_continuation.paused);
    assert_eq!(during_continuation.messages.len(), 1);
    assert_eq!(during_continuation.messages[0].id, "queued-after-restart");

    dispatch(
        &state,
        "session.approve",
        Some(json!({
            "sessionId": session.id, "approvalId": pending.id, "decision": "accept",
        })),
    )
    .await
    .unwrap();
    // After the continued turn ends, the queued message is automatically started.
    let next_approval = wait_for_approval(&mut updates, &session.id).await;
    let drained = conversation_queue::list(&state, &session.id).await.unwrap();
    assert!(drained.messages.is_empty());
    assert!(!drained.paused);

    dispatch(
        &state,
        "session.approve",
        Some(json!({
            "sessionId": session.id, "approvalId": next_approval.id, "decision": "accept",
        })),
    )
    .await
    .unwrap();
    let completed = wait_for_input(&mut updates, &session.id).await;
    assert_eq!(completed.status, SessionStatus::WaitingInput);

    let history = state.store.list_events(&session.id, None).await.unwrap();
    assert!(history.iter().any(|event| {
        event.kind == SessionEventKind::UserMessage
            && event.text.as_deref() == Some("deliver after auto resume")
            && event
                .data
                .as_ref()
                .and_then(|data| data.get("queueId"))
                .and_then(|value| value.as_str())
                == Some("queued-after-restart")
    }));

    let frames = wire(&state.home.join("bin")).await;
    let starts: Vec<_> = frames
        .iter()
        .filter(|frame| frame["method"] == "turn/start")
        .collect();
    assert_eq!(starts.len(), 2);
    assert_eq!(starts[0]["params"]["input"], json!([]));
    assert_eq!(
        starts[1]["params"]["input"][0]["text"],
        "deliver after auto resume"
    );

    consumer.abort();
    let _ = consumer.await;
    cleanup(state).await;
}

#[tokio::test]
async fn startup_keeps_queue_paused_after_restart_when_continuation_fails_or_unconfirmed_send() {
    // Subcase A: unconfirmed sending_id before restart stays paused even after continuation succeeds.
    {
        let (state, events) = fixture_with_events().await;
        let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
        let mut session = codex_worktree_before_turn(&state).await;
        state
            .store
            .save_conversation_queue(
                &session.id,
                &json!({
                    "entries": [{
                        "id": "unconfirmed",
                        "text": "unconfirmed followup",
                        "attachments": [],
                    }],
                    "paused": false,
                    "sending_id": "unconfirmed",
                }),
            )
            .await
            .unwrap();
        session.turn_id = Some("interrupted-turn".into());
        session.status = SessionStatus::Running;
        let mut started = SessionEvent::new(&session.id, 0, SessionEventKind::TurnStarted);
        started.status = Some("inProgress".into());
        started.data = Some(json!({
            "threadId": session.native_session_id,
            "turn": {"id": session.turn_id, "status": "inProgress"},
        }));
        state
            .store
            .save_session_with_event(&mut session, &mut started)
            .await
            .unwrap();

        assert_eq!(
            service::recover_active_sessions(&state.store)
                .await
                .unwrap(),
            1
        );
        conversation_queue::recover(&state).await.unwrap();
        let recovered_queue = conversation_queue::list(&state, &session.id).await.unwrap();
        assert!(recovered_queue.paused);
        assert!(recovered_queue
            .error
            .as_deref()
            .is_some_and(|msg| msg.contains("未收到确认")));

        let mut updates = state.broadcast_tx.subscribe();
        run_startup_recovery(&state).await;
        let pending = wait_for_approval(&mut updates, &session.id).await;
        dispatch(
            &state,
            "session.approve",
            Some(json!({
                "sessionId": session.id, "approvalId": pending.id, "decision": "accept",
            })),
        )
        .await
        .unwrap();
        let completed = wait_for_input(&mut updates, &session.id).await;
        assert_eq!(completed.status, SessionStatus::WaitingInput);

        let held = conversation_queue::list(&state, &session.id).await.unwrap();
        assert!(held.paused);
        assert!(held.error.is_some());
        assert_eq!(held.messages.len(), 1);
        assert_eq!(held.messages[0].id, "unconfirmed");
        let history = state.store.list_events(&session.id, None).await.unwrap();
        assert!(!history.iter().any(|event| {
            event.kind == SessionEventKind::UserMessage
                && event.text.as_deref() == Some("unconfirmed followup")
        }));

        consumer.abort();
        let _ = consumer.await;
        cleanup(state).await;
    }

    // Subcase B: continuation fails -> queue stays paused and undelivered.
    {
        let (state, events) = fixture_with_events().await;
        let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
        let mut session = codex_worktree_before_turn(&state).await;
        state
            .store
            .save_conversation_queue(
                &session.id,
                &json!({
                    "entries": [{
                        "id": "queued-after-failure",
                        "text": "do not send on failure",
                        "attachments": [],
                    }],
                    "paused": false,
                    "sending_id": null,
                }),
            )
            .await
            .unwrap();
        session.turn_id = Some("interrupted-turn".into());
        session.status = SessionStatus::Running;
        let mut started = SessionEvent::new(&session.id, 0, SessionEventKind::TurnStarted);
        started.status = Some("inProgress".into());
        started.data = Some(json!({
            "threadId": session.native_session_id,
            "turn": {"id": session.turn_id, "status": "inProgress"},
        }));
        state
            .store
            .save_session_with_event(&mut session, &mut started)
            .await
            .unwrap();

        assert_eq!(
            service::recover_active_sessions(&state.store)
                .await
                .unwrap(),
            1
        );
        conversation_queue::recover(&state).await.unwrap();
        let bin = state.home.join("bin");
        fs::write(bin.join("reject-turn"), "").await.unwrap();

        run_startup_recovery(&state).await;
        let saved = state.store.get_session(&session.id).await.unwrap().unwrap();
        assert_eq!(saved.status, SessionStatus::Interrupted);

        let held = conversation_queue::list(&state, &session.id).await.unwrap();
        assert!(held.paused);
        assert_eq!(held.messages.len(), 1);
        assert_eq!(held.messages[0].id, "queued-after-failure");
        let history = state.store.list_events(&session.id, None).await.unwrap();
        assert!(!history.iter().any(|event| {
            event.kind == SessionEventKind::UserMessage
                && event.text.as_deref() == Some("do not send on failure")
        }));

        consumer.abort();
        let _ = consumer.await;
        cleanup(state).await;
    }
}

#[tokio::test]
async fn restart_with_permissions_interrupts_pending_approval_and_resumes_empty_input() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut updates = state.broadcast_tx.subscribe();
    let session = waiting_codex_approval(&state, &mut updates).await;
    let bin = state.home.join("bin");

    let mut saved = session.clone();
    saved.codex_options = Some(restart_options(&session, CodexPermissionPreset::AutoAcceptEdits));
    state.store.save_session(&saved).await.unwrap();

    // A stale turn id and an unsaved mode must not stop the live turn.
    let error = dispatch(
        &state,
        "session.restartWithPermissions",
        Some(json!({
            "sessionId": session.id,
            "expectedTurnId": "already-finished",
            "mode": "auto-accept-edits",
        })),
    )
    .await
    .unwrap_err();
    assert_eq!(error.message, "目标回合已结束或已切换");
    let error = dispatch(
        &state,
        "session.restartWithPermissions",
        Some(json!({
            "sessionId": session.id,
            "expectedTurnId": "continued-turn",
            "mode": "full-access",
        })),
    )
    .await
    .unwrap_err();
    assert!(error.message.contains("已保存的权限配置与请求不一致"));
    assert!(wire(&bin)
        .await
        .iter()
        .all(|frame| frame["method"] != "turn/interrupt"));

    fs::write(bin.join("permission-restart"), "").await.unwrap();
    while updates.try_recv().is_ok() {}
    assert_eq!(
        dispatch(
            &state,
            "session.restartWithPermissions",
            Some(json!({
                "sessionId": session.id,
                "expectedTurnId": "continued-turn",
                "mode": "auto-accept-edits",
            })),
        )
        .await
        .unwrap(),
        json!({"ok": true})
    );

    // The continuation starts a new native turn without the old prompt and
    // surfaces the next approval instead of auto-approving it.
    let restarted = wait_for_approval_id(&mut updates, &session.id, "approval-2").await;
    assert_eq!(restarted.id, "approval-2");
    let resumed = state.store.get_session(&session.id).await.unwrap().unwrap();
    assert_eq!(resumed.native_session_id, session.native_session_id);
    assert_eq!(resumed.turn_id.as_deref(), Some("permission-restart-turn"));
    assert_eq!(resumed.status, SessionStatus::WaitingApproval);
    assert!(resumed.pending_approval.is_some());

    // The interrupted approval is no longer live: acting on it writes nothing.
    let frames_before_old = wire(&bin).await;
    assert_eq!(
        dispatch(
            &state,
            "session.approve",
            Some(json!({
                "sessionId": session.id,
                "approvalId": "approval-1",
                "decision": "accept",
            })),
        )
        .await
        .unwrap(),
        json!({"ok": true})
    );
    assert_eq!(wire(&bin).await.len(), frames_before_old.len());

    let frames = wire(&bin).await;
    let interrupts: Vec<_> = frames
        .iter()
        .filter(|frame| frame["method"] == "turn/interrupt")
        .collect();
    assert_eq!(interrupts.len(), 1);
    assert_eq!(interrupts[0]["params"]["threadId"], "original-thread");
    assert_eq!(interrupts[0]["params"]["turnId"], "continued-turn");
    let starts: Vec<_> = frames
        .iter()
        .filter(|frame| frame["method"] == "turn/start")
        .collect();
    assert_eq!(starts.len(), 2);
    assert_eq!(starts[0]["params"]["threadId"], "original-thread");
    assert_eq!(starts[0]["params"]["approvalPolicy"], "on-request");
    assert!(starts[0]["params"].get("permissions").is_none());
    assert_eq!(starts[0]["params"]["input"][0]["text"], "first request");
    assert_eq!(starts[1]["params"]["threadId"], "original-thread");
    assert_eq!(starts[1]["params"]["input"], json!([]));
    assert_eq!(starts[1]["params"]["approvalPolicy"], "on-request");
    assert_eq!(starts[1]["params"]["permissions"], ":workspace");
    assert_eq!(starts[1]["params"]["approvalsReviewer"], "user");
    assert!(!starts[1]["params"].to_string().contains("first request"));
    assert!(frames.iter().all(|frame| {
        !(frame["id"] == "approval-2" && frame.get("result").is_some())
    }));

    dispatch(
        &state,
        "session.approve",
        Some(json!({
            "sessionId": session.id,
            "approvalId": "approval-2",
            "decision": "accept",
        })),
    )
    .await
    .unwrap();
    let completed = wait_for_input(&mut updates, &session.id).await;
    assert_eq!(completed.status, SessionStatus::WaitingInput);
    assert!(completed.pending_approval.is_none());

    let history = state.store.list_events(&session.id, None).await.unwrap();
    let prompts: Vec<_> = history
        .iter()
        .filter(|event| event.kind == SessionEventKind::UserMessage)
        .map(|event| event.text.as_deref())
        .collect();
    assert_eq!(prompts, [Some("original user request"), Some("first request")]);
    assert!(history.iter().any(|event| {
        event.kind == SessionEventKind::TurnCompleted
            && event.status.as_deref() == Some("interrupted")
            && event
                .data
                .as_ref()
                .is_some_and(|data| data["turn"]["id"] == "continued-turn")
    }));

    consumer.abort();
    let _ = consumer.await;
    cleanup(state).await;
}

#[tokio::test]
async fn restart_with_permissions_is_a_no_op_when_the_turn_already_uses_the_saved_preset() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut updates = state.broadcast_tx.subscribe();
    let session = waiting_codex_approval_with_preset(
        &state,
        &mut updates,
        Some(CodexPermissionPreset::AutoAcceptEdits),
    )
    .await;
    let bin = state.home.join("bin");
    let before = wire(&bin).await;

    assert_eq!(
        dispatch(
            &state,
            "session.restartWithPermissions",
            Some(json!({
                "sessionId": session.id,
                "expectedTurnId": "continued-turn",
                "mode": "auto-accept-edits",
            })),
        )
        .await
        .unwrap(),
        json!({"ok": true})
    );

    let after = wire(&bin).await;
    assert_eq!(after.len(), before.len());
    assert!(after.iter().all(|frame| frame["method"] != "turn/interrupt"));
    let saved = state.store.get_session(&session.id).await.unwrap().unwrap();
    assert_eq!(saved.status, SessionStatus::WaitingApproval);
    assert_eq!(saved.turn_id.as_deref(), Some("continued-turn"));
    assert_eq!(
        saved
            .pending_approval
            .as_ref()
            .map(|pending| pending.id.as_str()),
        Some("approval-1")
    );

    consumer.abort();
    let _ = consumer.await;
    cleanup(state).await;
}

#[tokio::test]
async fn restart_with_permissions_rejects_finished_switched_shared_and_invalid_sessions() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut updates = state.broadcast_tx.subscribe();
    let session = waiting_codex_approval(&state, &mut updates).await;
    let bin = state.home.join("bin");
    let mut base = session.clone();
    base.codex_options = Some(restart_options(&session, CodexPermissionPreset::AutoAcceptEdits));
    let restart = |id: String, turn: &str, mode: &str| {
        let turn = turn.to_owned();
        let mode = mode.to_owned();
        dispatch(
            &state,
            "session.restartWithPermissions",
            Some(json!({"sessionId": id, "expectedTurnId": turn, "mode": mode})),
        )
    };
    let clone = |id: String, edit: &dyn Fn(&mut Session)| {
        let mut value = base.clone();
        value.id = id;
        edit(&mut value);
        value
    };

    let mut missing = clone(new_id(), &|_| {});
    missing.codex_options = None;
    state.store.save_session(&missing).await.unwrap();
    let error = restart(missing.id.clone(), "continued-turn", "auto-accept-edits")
        .await
        .unwrap_err();
    assert!(error.message.contains("尚未保存新的权限配置"));

    let mut stale = clone(new_id(), &|_| {});
    stale.codex_options = Some(restart_options(&session, CodexPermissionPreset::AskForApproval));
    state.store.save_session(&stale).await.unwrap();
    let error = restart(stale.id.clone(), "continued-turn", "auto-accept-edits")
        .await
        .unwrap_err();
    assert!(error.message.contains("已保存的权限配置与请求不一致"));

    let mut policy = clone(new_id(), &|_| {});
    policy.codex_options = Some(CodexTurnOptions {
        permission_preset: Some(CodexPermissionPreset::AutoAcceptEdits),
        permission_mode: Some("never".into()),
        ..Default::default()
    });
    state.store.save_session(&policy).await.unwrap();
    let error = restart(policy.id.clone(), "continued-turn", "auto-accept-edits")
        .await
        .unwrap_err();
    assert!(error.message.contains("已保存的权限策略与请求不一致"));

    let switched = clone(new_id(), &|session| {
        session.turn_id = Some("other-turn".into());
    });
    state.store.save_session(&switched).await.unwrap();
    let error = restart(switched.id.clone(), "continued-turn", "auto-accept-edits")
        .await
        .unwrap_err();
    assert_eq!(error.message, "目标回合已结束或已切换");

    let finished = clone(new_id(), &|session| {
        session.status = SessionStatus::WaitingInput;
        session.turn_id = None;
    });
    state.store.save_session(&finished).await.unwrap();
    let error = restart(finished.id.clone(), "continued-turn", "auto-accept-edits")
        .await
        .unwrap_err();
    assert_eq!(error.message, "当前会话没有可重启的活跃回合");

    let completed = clone(new_id(), &|session| {
        session.status = SessionStatus::Completed;
    });
    state.store.save_session(&completed).await.unwrap();
    let error = restart(completed.id.clone(), "continued-turn", "auto-accept-edits")
        .await
        .unwrap_err();
    assert_eq!(error.message, "当前会话没有可重启的活跃回合");

    let archived = clone(new_id(), &|session| {
        session.status = SessionStatus::Archived;
    });
    state.store.save_session(&archived).await.unwrap();
    let error = restart(archived.id.clone(), "continued-turn", "auto-accept-edits")
        .await
        .unwrap_err();
    assert_eq!(error.message, "会话已归档");

    let shared = clone(format!("{}-space-worker", new_id()), &|_| {});
    state.store.save_session(&shared).await.unwrap();
    let error = restart(shared.id.clone(), "continued-turn", "auto-accept-edits")
        .await
        .unwrap_err();
    assert_eq!(error.message, "共享 Codex 会话不支持切换权限");

    let dsh = clone(new_id(), &|session| {
        session.runtime = RuntimeKind::Dsh;
    });
    state.store.save_session(&dsh).await.unwrap();
    let error = restart(dsh.id.clone(), "continued-turn", "auto-accept-edits")
        .await
        .unwrap_err();
    assert!(error.message.contains("只有 Codex 会话支持"));

    let detached = clone(new_id(), &|session| {
        session.native_session_id = None;
    });
    state.store.save_session(&detached).await.unwrap();
    let error = restart(detached.id.clone(), "continued-turn", "auto-accept-edits")
        .await
        .unwrap_err();
    assert!(error.message.contains("没有可恢复的原生会话"));

    // None of the rejected calls reached the runtime.
    assert!(wire(&bin)
        .await
        .iter()
        .all(|frame| frame["method"] != "turn/interrupt"));
    let saved = state.store.get_session(&session.id).await.unwrap().unwrap();
    assert_eq!(saved.status, SessionStatus::WaitingApproval);
    assert_eq!(saved.turn_id.as_deref(), Some("continued-turn"));

    consumer.abort();
    let _ = consumer.await;
    cleanup(state).await;
}

#[tokio::test]
async fn restart_with_permissions_does_not_continue_a_turn_that_completed_instead_of_interrupting() {
    let (state, events) = fixture_with_events().await;
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut updates = state.broadcast_tx.subscribe();
    let session = waiting_codex_approval(&state, &mut updates).await;
    let bin = state.home.join("bin");
    fs::write(bin.join("complete-instead-of-interrupt"), "")
        .await
        .unwrap();
    let mut saved = session.clone();
    saved.codex_options = Some(restart_options(&session, CodexPermissionPreset::AutoAcceptEdits));
    state.store.save_session(&saved).await.unwrap();

    let error = dispatch(
        &state,
        "session.restartWithPermissions",
        Some(json!({
            "sessionId": session.id,
            "expectedTurnId": "continued-turn",
            "mode": "auto-accept-edits",
        })),
    )
    .await
    .unwrap_err();
    assert_eq!(error.message, "当前回合已结束，未执行重启");

    let finished = state.store.get_session(&session.id).await.unwrap().unwrap();
    assert_eq!(finished.status, SessionStatus::WaitingInput);
    assert_eq!(finished.native_session_id, session.native_session_id);
    let frames = wire(&bin).await;
    assert_eq!(
        frames
            .iter()
            .filter(|frame| frame["method"] == "turn/interrupt")
            .count(),
        1
    );
    assert_eq!(
        frames
            .iter()
            .filter(|frame| frame["method"] == "turn/start")
            .count(),
        1
    );

    consumer.abort();
    let _ = consumer.await;
    cleanup(state).await;
}
