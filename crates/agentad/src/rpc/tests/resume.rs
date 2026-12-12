use super::*;
use std::os::unix::fs::PermissionsExt;
use tokio::{fs, time::Duration};

const CODEX: &str = r#"#!/bin/sh
fixture_dir=${0%/*}
while IFS= read -r frame; do
    printf '%s\n' "$frame" >> "$fixture_dir/wire.ndjson"
    id=${frame#*'"id":'}
    id=${id%%,*}
    case "$frame" in
        *'"method":"thread/resume"'*)
            native_id=original-thread
            if [ -f "$fixture_dir/wrong-thread" ]; then native_id=other-thread; fi
            if [ -f "$fixture_dir/model-resume-warning" ]; then
                printf '%s\n' '{"method":"warning","params":{"threadId":"original-thread","message":"This session was recorded with model `test-codex` but is resuming with `next-model`. Consider switching back to `test-codex` as it may affect Codex performance."}}'
            fi
            printf '{"id":%s,"result":{"thread":{"id":"%s","status":{"type":"idle"}}}}\n' "$id" "$native_id"
            ;;
        *'"method":"thread/start"'*)
            if [ ! -f "$fixture_dir/allow-thread-start" ]; then exit 1; fi
            printf '{"id":%s,"result":{"thread":{"id":"original-thread","status":{"type":"idle"}}}}\n' "$id"
            ;;
        *'"method":"turn/start"'*)
            if [ -f "$fixture_dir/reject-turn" ]; then
                printf '{"id":%s,"error":{"code":-32000,"message":"continuation refused"}}\n' "$id"
            else
                printf '%s\n' '{"method":"turn/started","params":{"threadId":"original-thread","turn":{"id":"continued-turn","status":"inProgress"}}}'
                printf '{"id":%s,"result":{"turn":{"id":"continued-turn","status":"inProgress"}}}\n' "$id"
                printf '%s\n' '{"id":"approval-1","method":"item/commandExecution/requestApproval","params":{"threadId":"original-thread","turnId":"continued-turn","command":"echo ready"}}'
            fi
            ;;
        *'"id":"approval-1"'*'"decision":"accept"'*)
            printf '%s\n' '{"method":"turn/completed","params":{"threadId":"original-thread","turn":{"id":"continued-turn","status":"completed"}}}'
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
            kind: RuntimeKind::Codex,
            name: "Test Codex".into(),
            available: true,
            logged_in: true,
            auth_status: None,
            adapter_ready: true,
            path: None,
            version: None,
            detail: String::new(),
            models: ["test-codex", "next-model"]
                .into_iter()
                .map(|id| agenta_protocol::ModelInfo {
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
            if let ServerEvent::SessionUpserted { session } = updates.recv().await.unwrap() {
                if session.id == session_id && session.status == SessionStatus::WaitingApproval {
                    break session.pending_approval.unwrap();
                }
            }
        }
    })
    .await
    .expect("the continued Codex turn should request approval")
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
            "messages": [{"id": "held", "text": "held queue message", "attachmentNames": []}],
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
