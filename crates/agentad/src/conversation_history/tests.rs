use super::*;
use agenta_core::service;
use agenta_node::WorktreeManager;
use agenta_protocol::{Effort, RuntimeKind, Todo, TodoStatus};
use agenta_runtime::RuntimeManager;
use tokio::sync::{broadcast, mpsc};

async fn fixture() -> (AppState, Session) {
    let home = std::env::temp_dir().join(format!("agenta-history-{}", new_id()));
    let store = Store::open(&home.join("agenta.db")).await.unwrap();
    let workspace_path = home.join("source-workspace");
    fs::create_dir(&workspace_path).await.unwrap();
    let workspace = Workspace {
        id: new_id(),
        name: "Workspace".into(),
        path: workspace_path.to_string_lossy().into_owned(),
        kind: WorkspaceKind::Directory,
        git_remote: None,
        default_branch: None,
        default_group_id: None,
        created_at: Utc::now(),
    };
    let agent = service::default_agent(RuntimeKind::Fake, "fake", Effort::Medium, "History");
    let mut group = service::default_group(&agent.id);
    group.allowed_workspace_ids = vec![workspace.id.clone()];
    let membership = service::default_membership(&agent.id, &group.id);
    store.save_agent(&agent).await.unwrap();
    store.save_group(&group).await.unwrap();
    store.save_membership(&membership).await.unwrap();
    store.save_workspace(&workspace).await.unwrap();

    let (runtime_tx, _) = mpsc::unbounded_channel();
    let state = AppState {
        port: 0,
        mcp_bin: None,
        store,
        asset_token: "test-asset".into(),
        auth_token: "test-token".into(),
        codex_source_home: home.join("codex-source"),
        runtimes: Default::default(),
        machines: Vec::new(),
        runtime_manager: RuntimeManager::new(runtime_tx, home.join("runtimes/codex")),
        worktrees: WorktreeManager::new(&home),
        session_updates: Default::default(),
        maintenance: Default::default(),
        space_worker_updates: Default::default(),
        acp_model_updates: Default::default(),
        broadcast_tx: broadcast::channel(16).0,
        sources: Default::default(),
        catalogs: Default::default(),
        runtime_updates: Default::default(),
        runtime_auth: Default::default(),
        lark_setup: Default::default(),
        lark_bindings: Default::default(),
        source_manager: Default::default(),
        source_event_tx: mpsc::unbounded_channel().0,
        source_status_tx: mpsc::unbounded_channel().0,
        started_at: std::time::Instant::now(),
        home,
    };
    let now = Utc::now();
    let session = Session {
        native_artifact_origins: None,
        agent_name_snapshot: None,
        agent_color_snapshot: None,
        group_name_snapshot: None,
        id: new_id(),
        todo_id: Some(new_id()),
        agent_id: agent.id,
        group_id: Some(group.id),
        membership_id: Some(membership.id),
        workspace_id: Some(workspace.id),
        worktree_path: Some(workspace.path),
        branch: None,
        base_branch: None,
        runtime: agent.runtime,
        model: agent.model,
        effort: agent.effort,
        reasoning_effort: None,
        codex_options: None,
        acp_options: None,
        status: SessionStatus::WaitingInput,
        title: "Conversation".into(),
        native_session_id: Some("source-native".into()),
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
    (state, session)
}

async fn cleanup(state: AppState) {
    state.store.pool().close().await;
    fs::remove_dir_all(state.home).await.unwrap();
}

async fn append(state: &AppState, id: &str, kind: SessionEventKind, text: &str) -> SessionEvent {
    let mut event = SessionEvent::new(id, 0, kind).text(text);
    state.store.append_event(&mut event).await.unwrap();
    event
}

async fn attached_prompt(state: &AppState, id: &str, text: &str) -> SessionEvent {
    let file = UploadAttachment {
        name: "example.txt".into(),
        mime_type: "text/plain".into(),
        data: "c291cmNl".into(),
    };
    let staged = attachments::stage(&state.home, id, attachments::decode(vec![file]).unwrap())
        .await
        .unwrap();
    let storage_key = staged[0]
        .path
        .parent()
        .unwrap()
        .file_name()
        .unwrap()
        .to_str()
        .unwrap();
    let mut event = SessionEvent::new(id, 0, SessionEventKind::UserMessage).text(text);
    event.data = Some(json!({
        "attachments": [{"name": "example.txt", "mimeType": "text/plain", "storageKey": storage_key}],
        "queueId": new_id(),
    }));
    state.store.append_event(&mut event).await.unwrap();
    event
}

fn sequences(events: &[&SessionEvent]) -> Vec<i64> {
    events.iter().map(|event| event.seq).collect()
}

fn handoff_payload(context: &str) -> Value {
    serde_json::from_str(context.split_once('\n').unwrap().1).unwrap()
}

#[test]
fn bounded_history_prioritizes_original_and_recent_messages_by_wire_bytes() {
    let budget = 1_024;
    let medium = "x".repeat(330);
    let escaping = "\0\\\"界🧪\n".repeat(36);
    let original = "Original request\n\n  Keep the formatting.\n";
    let messages = [
        (101, "user", original),
        (102, "assistant", medium.as_str()),
        (103, "assistant", escaping.as_str()),
        (104, "assistant", medium.as_str()),
        (105, "user", "Latest request"),
        (106, "assistant", "Latest outcome"),
    ]
    .map(|(seq, role, text)| HistoryMessage {
        seq,
        role,
        text,
        attachments: Vec::new(),
    });

    let oversized = bounded_history(&messages[2..3], 4_096).unwrap().unwrap();
    assert!(oversized.len() < budget);
    assert!(serde_json::to_vec(&oversized).unwrap().len() > budget);
    let all_omitted = bounded_history(&messages[2..3], budget).unwrap().unwrap();
    assert_eq!(handoff_payload(&all_omitted)["messages"], json!([]));
    assert_eq!(
        handoff_payload(&all_omitted)["coverage"]["omittedMessages"],
        1
    );

    let context = bounded_history(&messages, budget).unwrap().unwrap();
    assert!(serde_json::to_vec(&context).unwrap().len() <= budget);
    assert_eq!(
        handoff_payload(&context),
        json!({
            "coverage": {
                "firstMessageSeq": 101,
                "lastMessageSeq": 106,
                "omittedMessages": 2,
                "recentOmittedSeqs": [102, 103],
            },
            "messages": [
                {"seq": 101, "role": "user", "text": original},
                {"seq": 104, "role": "assistant", "text": medium},
                {"seq": 105, "role": "user", "text": "Latest request"},
                {"seq": 106, "role": "assistant", "text": "Latest outcome"},
            ],
        })
    );
}

#[test]
fn bounded_history_lists_only_the_latest_omitted_sequences() {
    let oversized = "x".repeat(HANDOFF_BYTE_CAP);
    let messages: Vec<_> = (975..=1_000)
        .map(|seq| HistoryMessage {
            seq,
            role: "assistant",
            text: &oversized,
            attachments: Vec::new(),
        })
        .collect();
    let context = bounded_history(&messages, HANDOFF_BYTE_CAP)
        .unwrap()
        .unwrap();
    let coverage = &handoff_payload(&context)["coverage"];
    assert_eq!(coverage["omittedMessages"], 26);
    assert_eq!(
        coverage["recentOmittedSeqs"],
        json!((981..=1_000).collect::<Vec<_>>())
    );
}

#[tokio::test]
async fn history_context_uses_only_saved_message_fields_and_skips_native_codex() {
    use SessionEventKind::{
        AssistantDelta, AssistantMessage, Reasoning, ToolCompleted, UserMessage,
    };

    let (state, mut session) = fixture().await;
    session.runtime = RuntimeKind::Codex;
    append(&state, &session.id, UserMessage, " \n").await;
    append(&state, &session.id, AssistantMessage, "  ").await;
    append(&state, &session.id, AssistantDelta, "Streaming fragment").await;
    append(&state, &session.id, Reasoning, "Private reasoning").await;
    append(&state, &session.id, ToolCompleted, "Private tool output").await;
    let mut request = SessionEvent::new(&session.id, 0, UserMessage).data(json!({
        "attachments": [
            {"name": "evidence.txt", "storageKey": "private-key", "path": "/private/raw.txt", "data": "file contents"},
            {"name": "  "},
        ],
        "queueId": "private-queue-id",
    }));
    state.store.append_event(&mut request).await.unwrap();
    let oversized = "\0\\\"界🧪\n".repeat(3_000);
    let omitted = append(&state, &session.id, AssistantMessage, &oversized).await;
    let reply = append(&state, &session.id, AssistantMessage, "Saved outcome").await;

    let mut agent = state
        .store
        .get_agent(&session.agent_id)
        .await
        .unwrap()
        .unwrap();
    agent.system_prompt = "Original Codex instructions".into();
    prepend_history(&state.store, &session, &mut agent)
        .await
        .unwrap();
    assert_eq!(agent.system_prompt, "Original Codex instructions");

    session.native_session_id = None;
    let context = history_context(&state.store, &session)
        .await
        .unwrap()
        .unwrap();
    assert!(serde_json::to_vec(&context).unwrap().len() <= HANDOFF_BYTE_CAP);
    assert_eq!(
        handoff_payload(&context),
        json!({
            "coverage": {
                "firstMessageSeq": request.seq,
                "lastMessageSeq": reply.seq,
                "omittedMessages": 1,
                "recentOmittedSeqs": [omitted.seq],
            },
            "messages": [
                {"seq": request.seq, "role": "user", "text": "", "attachments": ["evidence.txt"]},
                {"seq": reply.seq, "role": "assistant", "text": "Saved outcome"},
            ],
        })
    );
    let saved = state
        .store
        .get_session_event(&session.id, omitted.seq)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(saved.text.as_deref(), Some(oversized.as_str()));
    cleanup(state).await;
}

#[test]
fn visible_history_unions_disjoint_and_overlapping_rewinds() {
    let mut audit: Vec<_> = (1..=12)
        .map(|seq| SessionEvent::new("source", seq, SessionEventKind::UserMessage))
        .collect();
    for (seq, after, before) in [(6, 2, 5), (10, 7, 9)] {
        audit[seq - 1].kind = SessionEventKind::Notice;
        audit[seq - 1].data =
            Some(json!({"historyRewind": {"afterSeq": after, "beforeSeq": before}}));
    }
    assert_eq!(sequences(&visible_events(&audit)), [1, 2, 7, 11, 12]);

    let mut control = SessionEvent::new("source", 13, SessionEventKind::Notice);
    control.data = Some(json!({"historyRewind": {"afterSeq": 1, "beforeSeq": 12}}));
    audit.push(control);
    audit.push(SessionEvent::new(
        "source",
        14,
        SessionEventKind::UserMessage,
    ));
    assert_eq!(sequences(&visible_events(&audit)), [1, 14]);
    assert_eq!(latest_prompt(&audit).unwrap().seq, 14);
}

#[tokio::test]
async fn rewind_and_repeated_forks_keep_audit_and_attachment_lineage() {
    use SessionEventKind::{AssistantMessage, UserMessage};

    let (state, source) = fixture().await;
    let cursor = format!("memory_snapshot:{}",source.id);
    sqlx::query("INSERT INTO meta(key,value) VALUES (?,?)")
        .bind(&cursor).bind("previous-thread").execute(state.store.pool()).await.unwrap();
    let root_prompt = attached_prompt(&state, &source.id, "Retained prompt").await;
    let root_reply = append(&state, &source.id, AssistantMessage, "Retained answer").await;
    let edited_prompt = attached_prompt(&state, &source.id, "Edit this").await;
    let superseded = append(&state, &source.id, AssistantMessage, "Superseded answer").await;
    let result = rewind(&state, &source.id, edited_prompt.seq, false)
        .await
        .unwrap();
    let old: Option<String> = sqlx::query_scalar("SELECT value FROM meta WHERE key=?")
        .bind(&cursor).fetch_optional(state.store.pool()).await.unwrap();
    assert_eq!(old, None);
    assert_eq!(result.text, "Edit this");
    assert_eq!(result.attachments[0].data, "c291cmNl");
    assert!(result.unavailable_attachments.is_empty());
    assert!(result.session.native_session_id.is_none());
    assert_eq!(result.session.worktree_path, source.worktree_path);
    let audit = state.store.list_events(&source.id, None).await.unwrap();
    assert_eq!(audit[2].id, edited_prompt.id);
    assert_eq!(audit[3].id, superseded.id);
    assert_eq!(
        rewind_range(audit.last().unwrap()),
        Some((root_reply.seq, superseded.seq))
    );
    assert_eq!(
        sequences(&visible_events(&audit)),
        [root_prompt.seq, root_reply.seq]
    );
    assert_eq!(
        fork(&state, &source.id, superseded.seq)
            .await
            .unwrap_err()
            .code,
        -32009
    );
    let context = history_context(&state.store, &result.session)
        .await
        .unwrap()
        .unwrap();
    assert!(context.contains("Retained answer"));
    assert!(context.contains("example.txt"));
    assert!(!context.contains("Superseded answer"));
    assert!(!context.contains("Edit this"));

    let replacement = append(&state, &source.id, UserMessage, "Replacement prompt").await;
    let answer = append(&state, &source.id, AssistantMessage, "Replacement answer").await;
    let mut running = result.session;
    running.status = SessionStatus::Running;
    running.native_session_id = Some("new-provider-source".into());
    state.store.save_session(&running).await.unwrap();
    assert_eq!(
        rewind(&state, &source.id, replacement.seq, false)
            .await
            .unwrap_err()
            .code,
        -32009
    );

    let child = fork(&state, &source.id, answer.seq).await.unwrap();
    let grandchild = fork(&state, &child.id, 4).await.unwrap();
    assert!(child.todo_id.is_none());
    assert_eq!(child.workspace_id, source.workspace_id);
    assert_eq!(child.group_id, source.group_id);
    assert_eq!(child.membership_id, source.membership_id);
    assert_eq!(child.status, SessionStatus::WaitingInput);
    assert!(child.native_session_id.is_none());
    assert!(!state.runtime_manager.is_running(&child.id).await);
    assert_ne!(child.worktree_path, source.worktree_path);
    assert_ne!(child.worktree_path, grandchild.worktree_path);
    assert_eq!(
        load_session(&state.store, &source.id)
            .await
            .unwrap()
            .native_session_id,
        running.native_session_id
    );

    let child_events = state.store.list_events(&child.id, None).await.unwrap();
    let grandchild_events = state.store.list_events(&grandchild.id, None).await.unwrap();
    assert_eq!(child_events.len(), 4);
    assert_eq!(grandchild_events.len(), 4);
    assert_ne!(root_prompt.id, child_events[0].id);
    assert_ne!(child_events[0].id, grandchild_events[0].id);
    for (index, event) in grandchild_events.iter().enumerate() {
        assert_eq!(event.session_id, grandchild.id);
        assert_eq!(event.seq, index as i64 + 1);
    }
    let cloned = grandchild_events[0].data.as_ref().unwrap();
    assert_eq!(cloned["attachmentOwner"], source.id);
    assert_eq!(cloned["attachmentSeq"], root_prompt.seq);
    assert!(cloned.get("queueId").is_none());
    let upload = attachments::read_message_file(&state.home, &grandchild_events[0], 0)
        .await
        .unwrap();
    assert_eq!(upload.data, "c291cmNl");
    cleanup(state).await;
}

#[tokio::test]
async fn failed_event_write_rolls_back_the_session_change() {
    let (state, source) = fixture().await;
    let original = append(&state, &source.id, SessionEventKind::UserMessage, "Prompt").await;
    let mut reset = source.clone();
    reset.native_session_id = None;
    let mut marker = original.clone();
    marker.seq += 1;
    assert!(
        save_history(&state.store, &source, original.seq, &reset, &[marker])
            .await
            .is_err()
    );
    assert_eq!(
        load_session(&state.store, &source.id)
            .await
            .unwrap()
            .native_session_id,
        source.native_session_id
    );
    assert_eq!(state.store.event_count(&source.id).await.unwrap(), 1);
    cleanup(state).await;
}

#[tokio::test]
async fn rewind_waits_for_in_flight_queue_delivery_then_pauses_pending_messages() {
    let (state, source) = fixture().await;
    let prompt = append(&state, &source.id, SessionEventKind::UserMessage, "Edit").await;
    let mut queue = json!({
        "entries": [{"id": "queued", "text": "Pending", "attachments": [], "codex_options": null}],
        "paused": false,
        "sending_id": "queued",
        "error": null,
    });
    state
        .store
        .save_conversation_queue(&source.id, &queue)
        .await
        .unwrap();
    let blocked = rewind(&state, &source.id, prompt.seq, false)
        .await
        .unwrap_err();
    assert_eq!(blocked.code, -32009);
    assert_eq!(state.store.event_count(&source.id).await.unwrap(), 1);

    queue["sending_id"] = Value::Null;
    state
        .store
        .save_conversation_queue(&source.id, &queue)
        .await
        .unwrap();
    rewind(&state, &source.id, prompt.seq, false).await.unwrap();
    let pending = conversation_queue::list(&state, &source.id).await.unwrap();
    assert!(pending.paused);
    assert_eq!(pending.messages.len(), 1);
    assert_eq!(pending.messages[0].id, "queued");
    cleanup(state).await;
}

async fn attach_todo(state: &AppState, session: &mut Session) -> Todo {
    let mut todo = Todo::new("History rewind task");
    todo.group_id = session.group_id.clone();
    todo.assignee_agent_id = Some(session.agent_id.clone());
    todo.status = TodoStatus::InProgress;
    state.store.save_todo(&todo).await.unwrap();
    session.todo_id = Some(todo.id.clone());
    session.updated_at = Utc::now();
    state.store.save_session(session).await.unwrap();
    todo
}

async fn running_todo_fixture(turn_id: &str) -> (AppState, Session, Todo) {
    let (state, mut source) = fixture().await;
    let todo = attach_todo(&state, &mut source).await;
    source.status = SessionStatus::Running;
    source.turn_id = Some(turn_id.to_owned());
    state.store.save_session(&source).await.unwrap();
    (state, source, todo)
}

async fn record_interaction_event(
    state: &AppState,
    id: &str,
    kind: SessionEventKind,
    title: Option<&str>,
    status: Option<&str>,
    data: Value,
) -> SessionEvent {
    let _guard = state.session_updates.for_session(id).await;
    let mut event = SessionEvent::new(id, 0, kind);
    event.title = title.map(str::to_owned);
    event.status = status.map(str::to_owned);
    event.data = Some(data);
    crate::events::record_locked(state, &mut event, true)
        .await
        .unwrap();
    event
}

async fn record_question(
    state: &AppState,
    id: &str,
    request_id: &str,
    delivery: &str,
    blocking: bool,
    turn_id: &str,
    title: &str,
) -> SessionEvent {
    record_interaction_event(
        state,
        id,
        SessionEventKind::QuestionRequested,
        Some(title),
        None,
        json!({
            "requestId": request_id,
            "delivery": delivery,
            "blocking": blocking,
            "turnId": turn_id,
            "questions": [{"id": "q1", "question": title}],
        }),
    )
    .await
}

async fn mark_idle(state: &AppState, id: &str) {
    let mut session = state.store.get_session(id).await.unwrap().unwrap();
    session.status = SessionStatus::WaitingInput;
    session.turn_id = None;
    session.pending_approval = None;
    session.updated_at = Utc::now();
    state.store.save_session(&session).await.unwrap();
}

async fn prompt_hold_fixture(
    turn_id: &str,
    request_id: &str,
) -> (AppState, Session, Todo, SessionEvent) {
    let (state, source, todo) = running_todo_fixture(turn_id).await;
    let prompt = append(&state, &source.id, SessionEventKind::UserMessage, "Start").await;
    record_question(
        &state,
        &source.id,
        request_id,
        "prompt",
        true,
        turn_id,
        "Color?",
    )
    .await;
    mark_idle(&state, &source.id).await;
    (state, source, todo, prompt)
}

#[tokio::test]
async fn rewind_releases_native_prompt_question_todo_hold() {
    let (state, source, todo, prompt) = prompt_hold_fixture("prompt-turn", "prompt-1").await;
    let held = state.store.get_todo(&todo.id).await.unwrap().unwrap();
    assert_eq!(held.status, TodoStatus::NeedsMe);
    assert_eq!(held.needs_me_reason.as_deref(), Some("待回答：Color?"));

    let mut updates = state.broadcast_tx.subscribe();
    let result = rewind(&state, &source.id, prompt.seq, false)
        .await
        .unwrap();
    let saved = state.store.get_todo(&todo.id).await.unwrap().unwrap();
    assert_eq!(saved.status, TodoStatus::InProgress);
    assert_eq!(saved.needs_me_reason, None);
    assert!(
        crate::conversation_interaction::questions::pending(&state.store, &result.session.id)
            .await
            .unwrap()
            .is_empty()
    );
    let mut announced = false;
    while let Ok(event) = updates.try_recv() {
        if let ServerEvent::TodoUpserted { todo: upserted } = event {
            assert_eq!(upserted.id, todo.id);
            assert_eq!(upserted.status, TodoStatus::InProgress);
            assert_eq!(upserted.needs_me_reason, None);
            announced = true;
        }
    }
    assert!(announced, "rewind must announce the released Todo");
    cleanup(state).await;
}

#[tokio::test]
async fn rewind_releases_async_question_todo_hold() {
    let (state, source, todo) = running_todo_fixture("async-turn").await;
    let prompt = append(&state, &source.id, SessionEventKind::UserMessage, "Start").await;
    record_question(
        &state,
        &source.id,
        "async-1",
        "steer_or_message",
        false,
        "async-turn",
        "Color?",
    )
    .await;
    assert_eq!(
        state
            .store
            .get_todo(&todo.id)
            .await
            .unwrap()
            .unwrap()
            .status,
        TodoStatus::InProgress
    );
    record_interaction_event(
        &state,
        &source.id,
        SessionEventKind::TurnCompleted,
        None,
        Some("completed"),
        json!({"turn": {"id": "async-turn"}}),
    )
    .await;
    let held = state.store.get_todo(&todo.id).await.unwrap().unwrap();
    assert_eq!(held.status, TodoStatus::NeedsMe);
    assert_eq!(held.needs_me_reason.as_deref(), Some("待回答：Color?"));
    mark_idle(&state, &source.id).await;

    // Removing only the answer should make the original question actionable again.
    let reply = append(&state, &source.id, SessionEventKind::UserMessage, "Blue").await;
    record_interaction_event(
        &state,
        &source.id,
        SessionEventKind::QuestionResolved,
        None,
        None,
        json!({"requestId": "async-1", "outcome": "answered"}),
    )
    .await;
    let answered = state.store.get_todo(&todo.id).await.unwrap().unwrap();
    assert_eq!(answered.status, TodoStatus::InProgress);
    rewind(&state, &source.id, reply.seq, false).await.unwrap();
    let restored = state.store.get_todo(&todo.id).await.unwrap().unwrap();
    assert_eq!(restored.status, TodoStatus::NeedsMe);
    assert_eq!(restored.needs_me_reason, held.needs_me_reason);

    rewind(&state, &source.id, prompt.seq, false)
        .await
        .unwrap();
    let saved = state.store.get_todo(&todo.id).await.unwrap().unwrap();
    assert_eq!(saved.status, TodoStatus::InProgress);
    assert_eq!(saved.needs_me_reason, None);
    cleanup(state).await;
}

#[tokio::test]
async fn rewind_keeps_remaining_questions_and_sibling_approval_holds() {
    let (state, source, todo) = running_todo_fixture("turn-mixed").await;
    let first_prompt = append(&state, &source.id, SessionEventKind::UserMessage, "First").await;
    record_question(
        &state,
        &source.id,
        "keep-1",
        "steer_or_message",
        false,
        "turn-mixed",
        "Keep?",
    )
    .await;
    let second_prompt = append(&state, &source.id, SessionEventKind::UserMessage, "Second").await;
    record_question(
        &state,
        &source.id,
        "stale-1",
        "prompt",
        true,
        "turn-mixed",
        "Stale?",
    )
    .await;
    let held = state.store.get_todo(&todo.id).await.unwrap().unwrap();
    assert_eq!(held.status, TodoStatus::NeedsMe);
    assert_eq!(held.needs_me_reason.as_deref(), Some("待回答：Stale?"));
    mark_idle(&state, &source.id).await;

    rewind(&state, &source.id, second_prompt.seq, false)
        .await
        .unwrap();
    let remaining = state.store.get_todo(&todo.id).await.unwrap().unwrap();
    assert_eq!(remaining.status, TodoStatus::NeedsMe);
    assert_eq!(remaining.needs_me_reason.as_deref(), Some("待回答：Keep?"));

    let mut sibling = state.store.get_session(&source.id).await.unwrap().unwrap();
    sibling.id = new_id();
    sibling.status = SessionStatus::WaitingApproval;
    sibling.turn_id = None;
    sibling.updated_at = Utc::now();
    state.store.save_session(&sibling).await.unwrap();

    rewind(&state, &source.id, first_prompt.seq, false)
        .await
        .unwrap();
    let approved = state.store.get_todo(&todo.id).await.unwrap().unwrap();
    assert_eq!(approved.status, TodoStatus::NeedsMe);
    assert_eq!(approved.needs_me_reason.as_deref(), Some("等待审批"));
    cleanup(state).await;
}

#[tokio::test]
async fn rewind_preserves_non_question_reasons_and_blocked_status() {
    for reason in [
        "等待批准：发布",
        "等待回答：确认参数",
        "会话失败，需要处理",
        "人工验收",
    ] {
        let (state, source, todo, prompt) = prompt_hold_fixture("turn-hold", "hold-1").await;
        let mut held = state.store.get_todo(&todo.id).await.unwrap().unwrap();
        held.status = TodoStatus::NeedsMe;
        held.needs_me_reason = Some(reason.into());
        state.store.save_todo(&held).await.unwrap();

        rewind(&state, &source.id, prompt.seq, false)
            .await
            .unwrap();
        let saved = state.store.get_todo(&todo.id).await.unwrap().unwrap();
        assert_eq!(saved.status, TodoStatus::NeedsMe, "{reason}");
        assert_eq!(saved.needs_me_reason.as_deref(), Some(reason));
        cleanup(state).await;
    }

    let (state, source, todo, prompt) = prompt_hold_fixture("turn-blocked", "blocked-1").await;
    let mut blocked = state.store.get_todo(&todo.id).await.unwrap().unwrap();
    blocked.status = TodoStatus::Blocked;
    blocked.needs_me_reason = Some("待回答：Color?".into());
    state.store.save_todo(&blocked).await.unwrap();

    rewind(&state, &source.id, prompt.seq, false)
        .await
        .unwrap();
    let saved = state.store.get_todo(&todo.id).await.unwrap().unwrap();
    assert_eq!(saved.status, TodoStatus::Blocked);
    assert_eq!(saved.needs_me_reason.as_deref(), Some("待回答：Color?"));
    cleanup(state).await;
}

#[tokio::test]
async fn rewind_cannot_reactivate_closed_assignments() {
    let (state, mut source) = fixture().await;
    let prompt = append(&state, &source.id, SessionEventKind::UserMessage, "Start").await;
    for closed in ["acceptedAt", "cancelledAt"] {
        source.assignment = Some(serde_json::from_value(json!({
            "sourceSessionId": "lead", "sourceAgentId": "lead-agent",
            "title": "Inspect", "prompt": "Start", (closed): Utc::now()
        })).unwrap());
        state.store.save_session(&source).await.unwrap();
        let error = rewind(&state, &source.id, prompt.seq, false).await.unwrap_err();
        assert_eq!(error.message, "这份分工已结案，会话只读");
        assert_eq!(state.store.list_events(&source.id, None).await.unwrap().len(), 1);
    }
    cleanup(state).await;
}
