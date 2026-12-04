use super::*;
use agenta_core::service;
use agenta_node::WorktreeManager;
use agenta_protocol::{Effort, RuntimeKind};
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
        auth_token: "test-token".into(),
        codex_source_home: home.join("codex-source"),
        runtimes: Default::default(),
        machines: Vec::new(),
        runtime_manager: RuntimeManager::new(runtime_tx, home.join("runtimes/codex")),
        worktrees: WorktreeManager::new(&home),
        session_updates: Default::default(),
        space_worker_updates: Default::default(),
        acp_model_updates: Default::default(),
        broadcast_tx: broadcast::channel(16).0,
        sources: Default::default(),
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
        id: new_id(),
        todo_id: Some(new_id()),
        agent_id: agent.id,
        group_id: Some(group.id),
        membership_id: Some(membership.id),
        workspace_id: Some(workspace.id),
        worktree_path: Some(workspace.path),
        branch: None,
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
        event_count: 0,
        created_at: now,
        updated_at: now,
        last_event_at: None,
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
    let root_prompt = attached_prompt(&state, &source.id, "Retained prompt").await;
    let root_reply = append(&state, &source.id, AssistantMessage, "Retained answer").await;
    let edited_prompt = attached_prompt(&state, &source.id, "Edit this").await;
    let superseded = append(&state, &source.id, AssistantMessage, "Superseded answer").await;
    let result = rewind(&state, &source.id, edited_prompt.seq, false)
        .await
        .unwrap();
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
