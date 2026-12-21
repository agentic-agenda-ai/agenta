use super::*;
use tokio::fs;

async fn temporary_session(state: &AppState) -> Session {
    let (group, _) = team(state, "Standalone", Vec::new()).await;
    launch(
        state,
        json!({"agentId": group.lead_agent_id, "temporaryWorkspace": true}),
    )
    .await
    .unwrap()
}

async fn call<T: DeserializeOwned>(state: &AppState, method: &str, params: Value) -> T {
    serde_json::from_value(dispatch(state, method, Some(params)).await.unwrap()).unwrap()
}

async fn delete_error(state: &AppState, session: &Session, reason: &str) {
    let error = dispatch(
        state,
        "session.delete",
        Some(json!({"sessionId": session.id})),
    )
    .await
    .unwrap_err();
    assert_eq!(error.code, -32009);
    assert!(error.message.contains(reason), "{}", error.message);
    assert!(state
        .store
        .get_session(&session.id)
        .await
        .unwrap()
        .is_some());
}

#[tokio::test]
async fn sidebar_metadata_survives_reload_and_does_not_follow_a_copy_or_conversion() {
    let (state, events) = fixture_with_events().await;
    let event_task = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut updates = state.broadcast_tx.subscribe();
    let session = temporary_session(&state).await;
    wait_for_input(&mut updates, &session.id).await;
    let params = |action| Some(json!({"sessionId": session.id, "action": action}));
    assert!(serde_json::to_value(&session).unwrap().get("sidebar").is_none());

    let (rename, pin) = tokio::join!(
        dispatch(&state, "session.updateSidebar", params(json!({"type": "rename", "title": "  Project notes  "}))),
        dispatch(&state, "session.updateSidebar", params(json!({"type": "pin"}))),
    );
    rename.unwrap();
    pin.unwrap();
    let reopened = Store::open(&state.home.join("agenta.db")).await.unwrap();
    let saved = reopened.get_session(&session.id).await.unwrap().unwrap();
    assert_eq!(saved.title, "Project notes");
    assert!(saved.sidebar.unwrap().pinned);
    assert_eq!(reopened.search_conversations("Project notes").await.unwrap()[0].session_id, session.id);
    drop(reopened);

    for title in [" ".to_string(), "长".repeat(121)] {
        let error = dispatch(&state, "session.updateSidebar", params(json!({"type": "rename", "title": title})))
            .await.unwrap_err();
        assert_eq!(error.code, -32602);
    }
    let copy: Session = call(&state, "session.copy", json!({"sessionId": session.id})).await;
    assert_eq!(copy.title, "Project notes（副本）");
    assert!(copy.sidebar.is_none());

    let unpinned: Session = call(
        &state,
        "session.updateSidebar",
        params(json!({"type": "unpin"})).unwrap(),
    )
    .await;
    assert!(unpinned.sidebar.is_none());

    call::<Session>(&state, "session.updateSidebar", params(json!({"type": "pin"})).unwrap()).await;
    call::<Value>(
        &state,
        "session.send",
        json!({"sessionId": session.id, "text": "Continue the conversation"}),
    )
    .await;
    let continued = wait_for_input(&mut updates, &session.id).await;
    assert!(continued.sidebar.unwrap().pinned);

    let todo: Todo = call(&state, "session.promote", json!({"sessionId": session.id})).await;
    assert_eq!(todo.title, "Project notes");
    let linked = state.store.get_session(&session.id).await.unwrap().unwrap();
    assert!(linked.sidebar.is_none());
    for (method, input) in [
        ("session.updateSidebar", params(json!({"type": "pin"}))),
        ("session.archive", Some(json!({"sessionId": session.id, "stopActive": true}))),
    ] {
        let error = dispatch(&state, method, input).await.unwrap_err();
        assert!(error.message.contains("已关联 Todo"));
    }
    event_task.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn legacy_sidebar_json_loads_with_pin_and_transcript() {
    let mut state = fixture().await;
    let session = temporary_session(&state).await;
    let mut event = SessionEvent::new(&session.id, 0, SessionEventKind::AssistantMessage)
        .text("Saved before the sidebar change");
    state.store.append_event(&mut event).await.unwrap();
    sqlx::query(
        "UPDATE entities SET data = json_set(data, '$.sidebar', json(?))
         WHERE kind = 'session' AND id = ?",
    )
    .bind(
        json!({"pinned": true, "settled": false, "snoozedUntil": "2026-11-30T12:00:00Z"})
            .to_string(),
    )
    .bind(&session.id)
    .execute(state.store.pool())
    .await
    .unwrap();

    state.store.pool().close().await;
    state.store = Store::open(&state.home.join("agenta.db")).await.unwrap();
    let history: Value = call(&state, "session.events", json!({"sessionId": session.id})).await;
    assert_eq!(history["session"]["sidebar"], json!({"pinned": true}));
    assert_eq!(history["events"], json!([event]));
    cleanup(state).await;
}

#[tokio::test]
async fn legacy_session_backfills_missing_last_turn_at_from_last_event_at() {
    let state = fixture().await;
    let now = Utc::now();
    let event_at = now - chrono::Duration::days(2);
    let polluted_updated_at = now - chrono::Duration::hours(1);

    async fn legacy_session(
        state: &AppState,
        last_event_at: Option<chrono::DateTime<Utc>>,
        updated_at: chrono::DateTime<Utc>,
    ) -> Session {
        let session = temporary_session(state).await;
        let mut legacy = state.store.get_session(&session.id).await.unwrap().unwrap();
        legacy.last_turn_at = None;
        legacy.last_event_at = last_event_at;
        legacy.updated_at = updated_at;
        state.store.save_session(&legacy).await.unwrap();
        assert!(state
            .store
            .get_session(&legacy.id)
            .await
            .unwrap()
            .unwrap()
            .last_turn_at
            .is_none());
        legacy
    }

    let renamed_legacy = legacy_session(&state, Some(event_at), polluted_updated_at).await;
    let renamed: Session = call(
        &state,
        "session.updateSidebar",
        json!({
            "sessionId": renamed_legacy.id,
            "action": {"type": "rename", "title": "Legacy rename"},
        }),
    )
    .await;
    assert_eq!(renamed.last_turn_at, Some(event_at));
    assert_eq!(renamed.last_event_at, Some(event_at));
    assert!(renamed.updated_at > polluted_updated_at);

    let pinned_legacy = legacy_session(&state, Some(event_at), polluted_updated_at).await;
    let pinned: Session = call(
        &state,
        "session.updateSidebar",
        json!({"sessionId": pinned_legacy.id, "action": {"type": "pin"}}),
    )
    .await;
    assert_eq!(pinned.last_turn_at, Some(event_at));
    assert_eq!(pinned.last_event_at, Some(event_at));

    let archived_legacy = legacy_session(&state, Some(event_at), polluted_updated_at).await;
    let archived: Session = call(
        &state,
        "session.archive",
        json!({"sessionId": archived_legacy.id}),
    )
    .await;
    assert_eq!(archived.status, SessionStatus::Archived);
    assert_eq!(archived.last_turn_at, Some(event_at));
    assert_eq!(archived.last_event_at, Some(event_at));

    let restored: Session = call(
        &state,
        "session.restore",
        json!({"sessionId": archived_legacy.id}),
    )
    .await;
    assert_eq!(restored.last_turn_at, Some(event_at));

    let without_events = legacy_session(&state, None, polluted_updated_at).await;
    let renamed_other: Session = call(
        &state,
        "session.rename",
        json!({"sessionId": without_events.id, "title": "No event history"}),
    )
    .await;
    assert_eq!(renamed_other.last_turn_at, Some(polluted_updated_at));
    cleanup(state).await;
}

#[tokio::test]
async fn sidebar_rejects_removed_actions() {
    let state = fixture().await;
    let session = temporary_session(&state).await;
    for action in ["settle", "unsettle", "snoozeHour", "snoozeDay", "unsnooze"] {
        let error = dispatch(
            &state,
            "session.updateSidebar",
            Some(json!({"sessionId": session.id, "action": {"type": action}})),
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, -32602, "{action}");
    }
    cleanup(state).await;
}

#[tokio::test]
async fn archiving_a_pinned_running_session_requires_confirmation() {
    let state = fixture().await;
    let mut session = temporary_session(&state).await;
    session.status = SessionStatus::Running;
    session.turn_id = Some("current-turn".into());
    state.store.save_session(&session).await.unwrap();
    let pin = json!({"sessionId": session.id, "action": {"type": "pin"}});
    let pinned: Session = call(&state, "session.updateSidebar", pin.clone()).await;
    assert!(pinned.sidebar.unwrap().pinned);
    assert_eq!(pinned.status, SessionStatus::Running);
    assert_eq!(pinned.turn_id, session.turn_id);

    let error = dispatch(
        &state,
        "session.archive",
        Some(json!({"sessionId": session.id, "stopActive": false})),
    )
    .await
    .unwrap_err();
    assert_eq!(error.code, -32009);
    assert!(state.runtime_manager.is_running(&session.id).await);

    let archived: Session = call(
        &state,
        "session.archive",
        json!({"sessionId": session.id, "stopActive": true}),
    )
    .await;
    assert_eq!(archived.status, SessionStatus::Archived);
    assert!(archived.sidebar.is_none());
    assert!(archived.turn_id.is_none());
    assert!(!state.runtime_manager.is_running(&session.id).await);
    let error = dispatch(&state, "session.updateSidebar", Some(pin))
        .await
        .unwrap_err();
    assert_eq!(error.code, -32009);
    cleanup(state).await;
}

#[tokio::test]
async fn copy_uses_committed_visible_history_and_keeps_attachment_lineage() {
    use SessionEventKind::{AssistantMessage, Notice, UserMessage};

    let state = fixture().await;
    let mut source = temporary_session(&state).await;
    source.status = SessionStatus::Running;
    source.native_session_id = Some("original-thread".into());
    source.turn_id = Some("current-turn".into());
    state.store.save_session(&source).await.unwrap();

    let upload = UploadAttachment {
        name: "example.txt".into(),
        mime_type: "text/plain".into(),
        data: "c291cmNl".into(),
    };
    let staged = attachments::stage(
        &state.home,
        &source.id,
        attachments::decode(vec![upload]).unwrap(),
    )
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
    let mut first = SessionEvent::new(&source.id, 0, UserMessage).text("First prompt");
    first.data = Some(json!({
        "attachments": [{"name": "example.txt", "mimeType": "text/plain", "storageKey": storage_key}],
        "checkpointTurnId": "old-checkpoint",
        "queueId": "old-queue"
    }));
    for mut event in [
        first,
        SessionEvent::new(&source.id, 0, AssistantMessage).text("First reply"),
        SessionEvent::new(&source.id, 0, UserMessage).text("Superseded prompt"),
        SessionEvent::new(&source.id, 0, Notice).data(json!({
            "historyRewind": {"afterSeq": 2, "beforeSeq": 3}
        })),
        SessionEvent::new(&source.id, 0, UserMessage).text("Newest prompt without a reply"),
    ] {
        state.store.append_event(&mut event).await.unwrap();
    }

    let child: Session = call(&state, "session.copy", json!({"sessionId": source.id})).await;
    assert_ne!(child.id, source.id);
    assert_ne!(child.worktree_path, source.worktree_path);
    assert_eq!(child.status, SessionStatus::WaitingInput);
    assert!(child.native_session_id.is_none());
    assert!(child.turn_id.is_none());
    assert!(child.pending_approval.is_none());
    assert!(state.runtime_manager.is_running(&source.id).await);
    assert!(!state.runtime_manager.is_running(&child.id).await);
    assert!(state
        .store
        .conversation_queue::<Value>(&child.id)
        .await
        .unwrap()
        .is_none());

    let copied: SessionEventsResult =
        call(&state, "session.events", json!({"sessionId": child.id})).await;
    assert_eq!(copied.session.event_count, 3);
    assert_eq!(
        copied
            .events
            .iter()
            .map(|event| (event.seq, event.text.as_deref().unwrap()))
            .collect::<Vec<_>>(),
        [
            (1, "First prompt"),
            (2, "First reply"),
            (3, "Newest prompt without a reply")
        ]
    );
    let fields = copied.events[0].data.as_ref().unwrap();
    assert_eq!(fields["attachmentOwner"], source.id);
    assert!(fields.get("checkpointTurnId").is_none());
    assert!(fields.get("queueId").is_none());
    let attachment: Value = call(
        &state,
        "session.attachment",
        json!({"sessionId": child.id, "seq": 1, "index": 0}),
    )
    .await;
    assert_eq!(attachment["dataBase64"], "c291cmNl");

    call::<Session>(&state, "session.archive", json!({"sessionId": source.id})).await;
    delete_error(&state, &source, "其他会话仍引用此会话的附件").await;
    assert!(staged[0].path.is_file());
    cleanup(state).await;
}

#[tokio::test]
async fn delete_releases_a_connected_idle_session_only_after_commit() {
    let (state, events) = fixture_with_events().await;
    let event_task = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut updates = state.broadcast_tx.subscribe();
    let source = temporary_session(&state).await;
    let id = &source.id;
    wait_for_input(&mut updates, id).await;
    sqlx::query(
        "CREATE TRIGGER reject_delete BEFORE DELETE ON session_events
         BEGIN SELECT RAISE(ABORT, 'fixture failure'); END",
    )
    .execute(state.store.pool())
    .await
    .unwrap();
    let params = json!({"sessionId": id});
    let err = dispatch(&state, "session.delete", Some(params.clone()))
        .await
        .unwrap_err();
    assert_eq!(err.code, -32000);
    assert!(state.runtime_manager.is_running(id).await);
    sqlx::query("DROP TRIGGER reject_delete")
        .execute(state.store.pool())
        .await
        .unwrap();

    call::<Value>(&state, "session.send", json!({"sessionId": id, "text": "?"})).await;
    wait_for_input(&mut updates, id).await;
    assert!(state.runtime_manager.is_running(id).await);
    assert!(state.store.event_count(id).await.unwrap() > 0);
    call::<Value>(&state, "session.delete", params).await;
    assert!(!state.runtime_manager.is_running(id).await);
    assert!(state.store.get_session(id).await.unwrap().is_none());
    assert_eq!(state.store.event_count(id).await.unwrap(), 0);
    event_task.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn restore_stays_stopped_and_deletion_preserves_files_and_self_contained_forks() {
    let state = fixture().await;
    let mut source = temporary_session(&state).await;
    source.native_session_id = Some("retained-native-id".into());
    source.status = SessionStatus::WaitingInput;
    state.store.save_session(&source).await.unwrap();
    let work_file = Path::new(source.worktree_path.as_deref().unwrap()).join("keep.txt");
    fs::write(&work_file, b"content").await.unwrap();
    let mut event = SessionEvent::new(&source.id, 0, SessionEventKind::AssistantMessage)
        .text("Retained answer");
    state.store.append_event(&mut event).await.unwrap();
    let child: Session = call(
        &state,
        "session.fork",
        json!({"sessionId": source.id, "seq": event.seq}),
    )
    .await;

    // This fixture has no event consumer. Persisted status alone cannot prove idleness.
    delete_error(&state, &source, "仍在处理消息").await;
    let archived: Session = call(&state, "session.archive", json!({"sessionId": source.id})).await;
    assert_eq!(archived.status, SessionStatus::Archived);
    let active: Vec<Session> = call(&state, "session.list", json!({})).await;
    assert!(active.iter().all(|session| session.id != source.id));

    // Older archives could leave a queue entry marked in flight.
    state.store.save_conversation_queue(&source.id, &json!({
        "entries": [{"id": "queued", "text": "Pending", "attachments": [], "codex_options": null}],
        "paused": false,
        "sending_id": "queued"
    })).await.unwrap();
    let restored: Session = call(&state, "session.restore", json!({"sessionId": source.id})).await;
    assert_eq!(restored.id, source.id);
    assert_eq!(restored.native_session_id, source.native_session_id);
    assert_eq!(restored.status, SessionStatus::WaitingInput);
    assert!(!state.runtime_manager.is_running(&source.id).await);
    let queue: ConversationQueue =
        call(&state, "session.queue", json!({"sessionId": source.id})).await;
    assert!(queue.paused);
    assert!(queue.sending_id.is_none());
    assert_eq!(queue.messages.len(), 1);

    sqlx::query(
        "CREATE TRIGGER reject_event_delete BEFORE DELETE ON session_events
        BEGIN SELECT RAISE(ABORT, 'fixture history failure'); END",
    )
    .execute(state.store.pool())
    .await
    .unwrap();
    let error = dispatch(
        &state,
        "session.delete",
        Some(json!({"sessionId": source.id})),
    )
    .await
    .unwrap_err();
    assert_eq!(error.code, -32000);
    assert!(state.store.get_session(&source.id).await.unwrap().is_some());
    assert!(state
        .store
        .conversation_queue::<Value>(&source.id)
        .await
        .unwrap()
        .is_some());
    assert_eq!(state.store.event_count(&source.id).await.unwrap(), 1);
    sqlx::query("DROP TRIGGER reject_event_delete")
        .execute(state.store.pool())
        .await
        .unwrap();

    let mut updates = state.broadcast_tx.subscribe();
    let deleted: Value = call(&state, "session.delete", json!({"sessionId": source.id})).await;
    assert_eq!(deleted, json!({"ok": true}));
    assert!(matches!(updates.recv().await.unwrap(),
        ServerEvent::SessionRemoved { id } if id == source.id));
    assert!(matches!(updates.try_recv(), Err(broadcast::error::TryRecvError::Empty)));
    let error = dispatch(
        &state,
        "session.events",
        Some(json!({"sessionId": source.id})),
    )
    .await
    .unwrap_err();
    assert_eq!(error.code, -32004);
    assert_eq!(state.store.event_count(&source.id).await.unwrap(), 0);
    assert!(state
        .store
        .conversation_queue::<Value>(&source.id)
        .await
        .unwrap()
        .is_none());
    assert_eq!(fs::read(work_file).await.unwrap(), b"content");
    let kept: SessionEventsResult =
        call(&state, "session.events", json!({"sessionId": child.id})).await;
    assert_eq!(kept.events[0].text.as_deref(), Some("Retained answer"));
    cleanup(state).await;
}

#[tokio::test]
async fn delete_refuses_todo_worker_turn_approval_and_evidence_dependencies() {
    let state = fixture().await;
    let source = temporary_session(&state).await;
    let mut source: Session =
        call(&state, "session.archive", json!({"sessionId": source.id})).await;

    let shared = Session {
        id: format!("{}-space-worker", new_id()),
        ..source.clone()
    };
    state.store.save_session(&shared).await.unwrap();
    delete_error(&state, &shared, "协作空间执行任务").await;
    for method in ["session.copy", "session.restore", "session.promoteProject"] {
        let error = dispatch(
            &state,
            method,
            Some(json!({"sessionId": shared.id, "name": "Project"})),
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, -32009);
        assert!(error.message.contains("协作空间执行任务"));
    }

    source.turn_id = Some("pending-turn".into());
    state.store.save_session(&source).await.unwrap();
    delete_error(&state, &source, "结束当前回合").await;
    source.turn_id = None;
    source.status = SessionStatus::WaitingApproval;
    state.store.save_session(&source).await.unwrap();
    delete_error(&state, &source, "待审批请求").await;

    source.status = SessionStatus::Archived;
    state.store.save_session(&source).await.unwrap();
    let denied = dispatch(
        &state,
        "memory.remember",
        Some(json!({"sessionId": source.id, "scope": "global", "content": "Disallowed agent write"})),
    )
    .await
    .unwrap_err();
    assert!(denied.message.contains("手动维护"), "{}", denied.message);
    let manual: Memory = call(
        &state,
        "memory.add",
        json!({
            "scope": "global",
            "scopeId": "global",
            "title": "Manual note",
            "mode": "on_demand",
            "content": "Manual note",
        }),
    )
    .await;
    assert!(manual.source_session_id.is_none());
    assert_eq!(manual.scope, MemoryScope::Global);
    assert_eq!(manual.title, "Manual note");
    assert_eq!(manual.mode, agenta_protocol::MemoryMode::OnDemand);
    let recalled: Vec<Memory> = call(
        &state,
        "memory.recall",
        json!({"sessionId": source.id, "scope": "global", "query": "Manual"}),
    )
    .await;
    assert_eq!(recalled.len(), 1);
    assert_eq!(recalled[0].id, manual.id);

    let global_mem: Memory = call(
        &state,
        "memory.add",
        json!({
            "scope": "global",
            "scopeId": "ignored",
            "title": "全局路径",
            "mode": "always",
            "content": "## 全局路径\n- `hdfs://sg/shared`",
        }),
    )
    .await;
    assert_eq!(global_mem.scope, MemoryScope::Global);
    assert_eq!(global_mem.scope_id, "global");
    assert_eq!(global_mem.mode, agenta_protocol::MemoryMode::Always);

    let promoted: Memory = call(
        &state,
        "memory.update",
        json!({
            "id": manual.id,
            "title": "全局路径",
            "mode": "always",
            "content": "SG:\n- `hdfs://sg/promoted`\nVA:\n- `hdfs://va/promoted`",
        }),
    )
    .await;
    assert_eq!(promoted.scope, MemoryScope::Global);
    assert_eq!(promoted.scope_id, "global");
    assert_eq!(promoted.title, "全局路径");
    assert_eq!(promoted.mode, agenta_protocol::MemoryMode::Always);
    let global_list = agenta_core::memory::list(&state.store, MemoryScope::Global, "global")
        .await
        .unwrap();
    assert!(global_list.iter().any(|entry| entry.id == manual.id));
    assert!(!global_list
        .iter()
        .any(|entry| entry.content.contains("Manual note")));

    let global_hits: Vec<Memory> = call(
        &state,
        "memory.recall",
        json!({"sessionId": source.id, "scope": "global"}),
    )
    .await;
    assert_eq!(global_hits.len(), 2);

    let updated_agent: Agent = call(
        &state,
        "agent.update",
        json!({"agentId": source.agent_id, "inheritGlobalMemory": false}),
    )
    .await;
    assert!(!updated_agent.inherit_global_memory);
    let gated_hits: Vec<Memory> = call(
        &state,
        "memory.recall",
        json!({"sessionId": source.id, "scope": "global"}),
    )
    .await;
    assert!(gated_hits.is_empty());
    let notes_without_global = crate::rpc::build_session_context_notes(
        &state,
        &source,
        &updated_agent,
        None,
        false,
        false,
    )
    .await
    .unwrap()
    .map(|notes| notes.render())
    .unwrap_or_default();
    assert!(!notes_without_global.contains("hdfs://sg/promoted"));
    assert!(!notes_without_global.contains("hdfs://va/promoted"));

    let reenabled: Agent = call(
        &state,
        "agent.update",
        json!({"agentId": source.agent_id, "inheritGlobalMemory": true}),
    )
    .await;
    let notes_with_global = crate::rpc::build_session_context_notes(
        &state,
        &source,
        &reenabled,
        None,
        false,
        false,
    )
    .await
    .unwrap()
    .unwrap();
    assert!(notes_with_global.entries.iter().any(|entry| {
        !entry.trusted && entry.text.contains("hdfs://sg/promoted")
    }));
    let rendered = notes_with_global.render();
    assert!(rendered.contains("hdfs://sg/promoted"));
    assert!(rendered.contains("hdfs://va/promoted"));

    assert!(agenta_core::memory::delete(&state.store, &global_mem.id)
        .await
        .unwrap());
    assert!(agenta_core::memory::delete(&state.store, &promoted.id)
        .await
        .unwrap());
    let memory = agenta_core::memory::remember(
        &state.store,
        MemoryScope::Global,
        "global",
        "Fixture memory",
        Some(&source.id),
        Utc::now(),
    )
    .await
    .unwrap();
    delete_error(&state, &source, "执行记录引用").await;
    assert!(agenta_core::memory::delete(&state.store, &memory.id)
        .await
        .unwrap());
    agenta_core::actions::request(
        &state.store,
        &source.id,
        None,
        "Fixture approval",
        "Synthetic pending record",
        &ApprovalAction::GithubComment {
            url: "https://example.test".into(),
            body: "Pending".into(),
        },
        Utc::now(),
    )
    .await
    .unwrap();
    delete_error(&state, &source, "待批准动作").await;
    agenta_core::actions::expire_for_session(&state.store, &source.id, "Fixture closed")
        .await
        .unwrap();
    delete_error(&state, &source, "执行记录引用").await;
    cleanup(state).await;
}

#[tokio::test]
async fn promote_project_registers_the_scratch_directory_once() {
    let state = fixture().await;
    let source = temporary_session(&state).await;
    let cwd = Path::new(source.worktree_path.as_deref().unwrap());
    fs::write(cwd.join("draft.txt"), b"draft").await.unwrap();

    // Fail the last write to prove no directory registration can commit alone.
    sqlx::query(
        "CREATE TRIGGER reject_project BEFORE INSERT ON entities WHEN new.kind='project'
        BEGIN SELECT RAISE(ABORT, 'fixture project failure'); END",
    )
    .execute(state.store.pool())
    .await
    .unwrap();
    let params = json!({"sessionId": source.id, "name": "  Scratch project  "});
    assert!(
        dispatch(&state, "session.promoteProject", Some(params.clone()))
            .await
            .is_err()
    );
    assert!(state.store.list_workspaces().await.unwrap().is_empty());
    assert!(state
        .store
        .get_session(&source.id)
        .await
        .unwrap()
        .unwrap()
        .workspace_id
        .is_none());
    sqlx::query("DROP TRIGGER reject_project")
        .execute(state.store.pool())
        .await
        .unwrap();

    let promote = || call::<Project>(&state, "session.promoteProject", params.clone());
    let (project, retry) = tokio::join!(promote(), promote());
    assert_eq!(project.id, retry.id);
    assert_eq!(project.name, "Scratch project");
    assert!(!project.is_default);
    let active: Vec<Project> = call(&state, "project.list", json!({})).await;
    assert_eq!(active.iter().filter(|entry| !entry.is_default).count(), 1);
    let workspaces = state.store.list_workspaces().await.unwrap();
    assert_eq!(workspaces.len(), 1);
    assert_eq!(project.workspace_id.as_ref(), Some(&workspaces[0].id));
    assert_eq!(
        Path::new(&workspaces[0].path),
        fs::canonicalize(cwd).await.unwrap()
    );
    let updated = state.store.get_session(&source.id).await.unwrap().unwrap();
    assert_eq!(updated.workspace_id, project.workspace_id);
    assert_eq!(updated.worktree_path, source.worktree_path);
    call::<Session>(&state, "session.archive", json!({"sessionId": source.id})).await;
    call::<Value>(&state, "session.delete", json!({"sessionId": source.id})).await;
    let kept = state.store.get_project(&project.id).await.unwrap().unwrap();
    assert_eq!(kept.workspace_id, project.workspace_id);
    assert_eq!(fs::read(cwd.join("draft.txt")).await.unwrap(), b"draft");
    cleanup(state).await;
}

#[tokio::test]
async fn promote_project_reuses_the_registered_directory_of_a_personal_session() {
    let state = fixture().await;
    let workspace = workspace(&state, "registered").await;
    let (group, _) = team(&state, "Independent", vec![workspace.id.clone()]).await;
    let session = launch(
        &state,
        json!({"workspaceId": workspace.id, "agentId": group.lead_agent_id}),
    )
    .await
    .unwrap();
    let project: Project = call(
        &state,
        "session.promoteProject",
        json!({"sessionId": session.id, "name": "Registered project"}),
    )
    .await;
    assert_eq!(project.workspace_id.as_ref(), Some(&workspace.id));
    assert_eq!(project.name, "Registered project");
    assert_eq!(state.store.list_workspaces().await.unwrap().len(), 1);
    cleanup(state).await;
}

#[tokio::test]
async fn todo_sessions_support_rename_archive_restore_and_delete() {
    let (state, events) = fixture_with_events().await;
    let event_task = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut updates = state.broadcast_tx.subscribe();
    let (group, _) = team(&state, "TodoSessions", Vec::new()).await;
    let mut todo = service::create_todo(
        &state.store,
        CreateTodoParams {
            title: "Multi session todo".into(),
            group_id: Some(group.id.clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let session = launch(
        &state,
        json!({
            "todoId": todo.id,
            "agentId": group.lead_agent_id,
            "temporaryWorkspace": true,
            "initialPrompt": "Start investigation",
        }),
    )
    .await
    .unwrap();
    wait_for_input(&mut updates, &session.id).await;

    let renamed: Session = call(
        &state,
        "session.rename",
        json!({"sessionId": session.id, "title": "  Root cause trace  "}),
    )
    .await;
    assert_eq!(renamed.title, "Root cause trace");
    for bad_title in ["   ".to_string(), "长".repeat(121)] {
        let error = dispatch(
            &state,
            "session.rename",
            Some(json!({"sessionId": session.id, "title": bad_title})),
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, -32602);
    }

    let archived: Session = call(&state, "session.archive", json!({"sessionId": session.id})).await;
    assert_eq!(archived.status, SessionStatus::Archived);
    let rename_archived_err = dispatch(
        &state,
        "session.rename",
        Some(json!({"sessionId": session.id, "title": "Updated"})),
    )
    .await
    .unwrap_err();
    assert_eq!(rename_archived_err.code, -32009);

    todo.status = TodoStatus::Archived;
    state.store.save_todo(&todo).await.unwrap();
    let restore_err = dispatch(
        &state,
        "session.restore",
        Some(json!({"sessionId": session.id})),
    )
    .await
    .unwrap_err();
    assert_eq!(restore_err.code, -32009);
    assert!(restore_err.message.contains("所属 Todo 已归档"));

    todo.status = TodoStatus::InProgress;
    state.store.save_todo(&todo).await.unwrap();
    let restored: Session = call(&state, "session.restore", json!({"sessionId": session.id})).await;
    assert_eq!(restored.status, SessionStatus::WaitingInput);
    assert_eq!(restored.title, "Root cause trace");

    let shared = Session {
        id: format!("{}-space-worker", new_id()),
        ..restored.clone()
    };
    state.store.save_session(&shared).await.unwrap();
    let shared_rename_err = dispatch(
        &state,
        "session.rename",
        Some(json!({"sessionId": shared.id, "title": "Nope"})),
    )
    .await
    .unwrap_err();
    assert_eq!(shared_rename_err.code, -32009);

    let mut blocked_todo = todo.clone();
    blocked_todo.progress_report = Some(TodoProgressReport {
        percent: 50,
        summary: "Evidence reference".into(),
        agent_id: group.lead_agent_id.clone(),
        session_id: session.id.clone(),
        reported_at: Utc::now(),
    });
    state.store.save_todo(&blocked_todo).await.unwrap();
    delete_error(&state, &restored, "执行记录引用").await;

    todo.progress_report = None;
    state.store.save_todo(&todo).await.unwrap();
    let deleted: Value = call(&state, "session.delete", json!({"sessionId": session.id})).await;
    assert_eq!(deleted, json!({"ok": true}));
    assert!(state.store.get_session(&session.id).await.unwrap().is_none());

    event_task.abort();
    cleanup(state).await;
}

/// The runtime emits the memory snapshot Notice only after it accepts the
/// message, so wait for the persisted event instead of assuming it already
/// exists when `wait_for_input` returns.
async fn wait_for_memory_context_notice(state: &AppState, session_id: &str) -> SessionEvent {
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let events = state.store.list_events(session_id, None).await.unwrap();
            if let Some(notice) = events.into_iter().find(|event| {
                event.kind == SessionEventKind::Notice
                    && event
                        .data
                        .as_ref()
                        .and_then(|data| data.get("memoryContext"))
                        .is_some()
            }) {
                return notice;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("memory context notice persisted")
}

#[tokio::test]
async fn session_start_persists_memory_context_notice_when_injected() {
    let (state, events) = fixture_with_events().await;
    let event_task = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut updates = state.broadcast_tx.subscribe();
    let (_group, lead) = team(&state, "MemoryTest", Vec::new()).await;
    let agent = state.store.get_agent(&lead.agent_id).await.unwrap().unwrap();

    let global_mem: Memory = call(
        &state,
        "memory.add",
        json!({
            "scope": "global",
            "scopeId": "global",
            "title": "开发机地址",
            "mode": "always",
            "content": "## 开发机地址\n10.0.0.8",
        }),
    )
    .await;
    let global_rule: Memory = call(
        &state,
        "memory.add",
        json!({
            "scope": "global",
            "scopeId": "global",
            "title": "汇报偏好",
            "mode": "always",
            "content": "- 汇报结论优先",
        }),
    )
    .await;
    let global_ref: Memory = call(
        &state,
        "memory.add",
        json!({
            "scope": "global",
            "scopeId": "global",
            "title": "部署手册",
            "mode": "on_demand",
            "content": "部署手册完整正文：先跑单测再发布。",
        }),
    )
    .await;

    let session = launch(
        &state,
        json!({
            "agentId": agent.id,
            "temporaryWorkspace": true,
            "initialPrompt": "你好",
        }),
    )
    .await
    .unwrap();
    wait_for_input(&mut updates, &session.id).await;
    let notice = wait_for_memory_context_notice(&state, &session.id).await;
    let recorded = state.store.list_events(&session.id, None).await.unwrap();
    assert!(recorded
        .iter()
        .any(|event| event.kind == SessionEventKind::UserMessage));
    let meta = notice.data.as_ref().unwrap().get("memoryContext").unwrap();
    assert_eq!(meta["count"], 3);
    assert_eq!(meta["rulesCount"], 2);
    assert_eq!(meta["indexCount"], 1);
    assert_eq!(meta["scopes"], json!({"todo": 0, "project": 0, "global": 3}));
    let items = meta["items"].as_array().unwrap();
    assert_eq!(items.len(), 3);
    for (memory, mode, preview) in [
        (&global_mem, "always", "## 开发机地址 10.0.0.8"),
        (&global_rule, "always", "- 汇报结论优先"),
        (&global_ref, "on_demand", "部署手册"),
    ] {
        let entry = items
            .iter()
            .find(|entry| entry["id"].as_str() == Some(memory.id.as_str()))
            .unwrap_or_else(|| panic!("missing memory item {}", memory.id));
        assert_eq!(entry["title"].as_str(), Some(memory.title.as_str()));
        assert_eq!(entry["scope"].as_str(), Some("global"));
        assert_eq!(entry["scopeId"].as_str(), Some("global"));
        assert_eq!(entry["mode"].as_str(), Some(mode));
        assert_eq!(entry["preview"].as_str(), Some(preview));
    }

    let opted_out: Agent = call(
        &state,
        "agent.update",
        json!({"agentId": agent.id, "inheritGlobalMemory": false}),
    )
    .await;
    assert!(!opted_out.inherit_global_memory);
    assert!(agenta_core::memory::delete(&state.store, &global_rule.id).await.unwrap());
    let plain = launch(
        &state,
        json!({
            "agentId": opted_out.id,
            "temporaryWorkspace": true,
            "initialPrompt": "hello",
        }),
    )
    .await
    .unwrap();
    wait_for_input(&mut updates, &plain.id).await;
    let plain_notice = wait_for_memory_context_notice(&state, &plain.id).await;
    let plain_meta = plain_notice
        .data
        .as_ref()
        .unwrap()
        .get("memoryContext")
        .unwrap();
    assert_eq!(plain_meta["count"], 0);
    assert_eq!(plain_meta["rulesCount"], 0);
    assert_eq!(plain_meta["indexCount"], 0);
    assert_eq!(plain_meta["items"], json!([]));
    assert_eq!(plain_meta["scopes"], json!({"todo": 0, "project": 0, "global": 0}));
    let plain_events = state.store.list_events(&plain.id, None).await.unwrap();
    assert!(plain_events
        .iter()
        .any(|event| event.kind == SessionEventKind::UserMessage));
    assert!(!plain_events.iter().any(|event| {
        event
            .text
            .as_deref()
            .is_some_and(|text| text.contains("开发机地址") || text.contains("汇报偏好"))
    }));

    event_task.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn artifact_read_capability_is_not_an_rpc_or_socket_credential() {
    use axum::{
        body::{to_bytes, Body},
        http::{header, Request, StatusCode},
    };
    use tower::ServiceExt;
    let state = fixture().await;
    let session = temporary_session(&state).await;
    let token = state.bootstrap().await.unwrap().asset_token.unwrap();
    assert_ne!(token, state.auth_token);
    let router = crate::ws::router(state.clone());
    let send = |request: Request<Body>| router.clone().oneshot(request);
    let get = |url: &str| Request::get(url).header(header::ORIGIN, "null");
    for request in [
        Request::post("/rpc").header(header::AUTHORIZATION, format!("Bearer {token}")),
        get(&format!("/ws?token={token}")),
        get("/ws").header(header::AUTHORIZATION, format!("Bearer {token}")),
    ] {
        assert_eq!(
            send(request.body(Body::empty()).unwrap())
                .await
                .unwrap()
                .status(),
            StatusCode::UNAUTHORIZED
        );
    }
    let root = PathBuf::from(session.worktree_path.as_ref().unwrap());
    let dir = root.join("docs/diagrams");
    fs::create_dir_all(&dir).await.unwrap();
    fs::write(dir.join("plot.svg"), "<svg><script>alert(1)</script></svg>")
        .await
        .unwrap();
    let url = |file: &str, secret: &str| {
        format!(
            "/artifacts/{}/workspace/{file}?token={secret}&basePath=docs%2FREPORT.md",
            session.id
        )
    };
    for secret in ["", &state.auth_token] {
        let request = get(&url("diagrams/plot.svg", secret))
            .body(Body::empty())
            .unwrap();
        assert_eq!(
            send(request).await.unwrap().status(),
            StatusCode::UNAUTHORIZED
        );
    }
    let asset = url("diagrams/plot.svg", &token);
    let res = send(get(&asset).body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let h = res.headers();
    assert_eq!(h[header::CONTENT_TYPE], "image/svg+xml");
    assert_eq!(
        h[header::CONTENT_SECURITY_POLICY],
        "default-src 'none'; style-src 'unsafe-inline'; sandbox"
    );
    assert_eq!(h[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
    assert_eq!(h[header::ACCESS_CONTROL_ALLOW_ORIGIN], "null");
    assert_eq!(h["cross-origin-resource-policy"], "same-site");
    assert_eq!(h[header::REFERRER_POLICY], "no-referrer");
    assert_eq!(h[header::CACHE_CONTROL], "no-cache");
    let cached = get(&asset)
        .header(header::IF_NONE_MATCH, &h[header::ETAG])
        .body(Body::empty())
        .unwrap();
    assert_eq!(
        send(cached).await.unwrap().status(),
        StatusCode::NOT_MODIFIED
    );
    fs::write(dir.join("plot.svg"), "<svg/>").await.unwrap();
    let changed = send(get(&asset).body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_ne!(changed.headers()[header::ETAG], h[header::ETAG]);

    let outside = state.home.join("outside.png");
    fs::write(&outside, "private").await.unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, dir.join("escape.png")).unwrap();
    fs::write(dir.join("private.json"), "{}").await.unwrap();
    for path in [
        "..%2F..%2Fetc%2Fpasswd",
        "file%3A%2F%2F%2Fetc%2Fpasswd",
        "diagrams/escape.png",
        "diagrams/private.json",
    ] {
        let res = send(get(&url(path, &token)).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert!(
            matches!(res.status(), StatusCode::NOT_FOUND | StatusCode::FORBIDDEN),
            "{path}"
        );
    }
    let large = dir.join("large.png");
    let size = 6 * 1024 * 1024;
    fs::write(&large, vec![7; size]).await.unwrap();
    let request = || {
        get(&url("diagrams/large.png", &token))
            .body(Body::empty())
            .unwrap()
    };
    let res = send(request()).await.unwrap();
    assert_eq!(to_bytes(res.into_body(), size).await.unwrap().len(), size);
    fs::File::create(&large)
        .await
        .unwrap()
        .set_len(20 * 1024 * 1024 + 1)
        .await
        .unwrap();
    assert_eq!(
        send(request()).await.unwrap().status(),
        StatusCode::PAYLOAD_TOO_LARGE
    );
    cleanup(state).await;
}

#[tokio::test]
async fn artifact_frame_grant_cannot_escape_the_document_directory() {
    use axum::{
        body::Body,
        http::{header, Request, StatusCode},
    };
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
    use hmac::{Hmac, Mac};
    use tower::ServiceExt;
    let state = fixture().await;
    let session = temporary_session(&state).await;
    let root = PathBuf::from(session.worktree_path.as_ref().unwrap());
    let dir = root.join("docs");
    fs::create_dir_all(&dir).await.unwrap();
    for name in [
        "data.json",
        "plot.svg",
        "code.js",
        "theme.css",
        "second.html",
        "private.md",
        "../parent.json",
    ] {
        fs::write(dir.join(name), "test").await.unwrap();
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(root.join("parent.json"), dir.join("outside.json")).unwrap();
    fs::write(dir.join("index.html"), vec![32; 700_000])
        .await
        .unwrap();
    let encoded = B64.encode("docs/index.html");
    let base = format!("/artifacts/{}/workspace/.preview/", session.id);
    let mut mac = Hmac::<sha2::Sha256>::new_from_slice(state.asset_token.as_bytes()).unwrap();
    mac.update(format!("{base}{encoded}/").as_bytes());
    let sig = B64.encode(mac.finalize().into_bytes());
    let scope = format!("{base}{sig}/{encoded}/");
    let router = crate::ws::router(state.clone());
    let get = |url: String| {
        router.clone().oneshot(
            Request::get(url)
                .header(header::HOST, "127.0.0.1:4719")
                .body(Body::empty())
                .unwrap(),
        )
    };
    let res = get(format!("{scope}index.html")).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(res.headers()[header::CONTENT_LENGTH], "700000");
    let csp = res.headers()[header::CONTENT_SECURITY_POLICY]
        .to_str()
        .unwrap();
    assert!(csp.contains("sandbox allow-scripts; default-src 'none'"));
    assert!(csp.contains(&format!("connect-src http://127.0.0.1:4719{scope};")));
    assert!(!csp.contains(&state.asset_token) && !csp.contains("allow-same-origin"));
    for name in ["data.json", "plot.svg", "code.js", "theme.css"] {
        let res = get(format!("{scope}{name}")).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        if name.ends_with(".svg") {
            assert!(res.headers()[header::CONTENT_SECURITY_POLICY]
                .to_str()
                .unwrap()
                .ends_with("sandbox"));
        }
    }
    for name in [
        "..%2Fparent.json",
        "outside.json",
        "private.md",
        "second.html",
        "/etc/passwd",
        "missing.json",
    ] {
        assert_eq!(
            get(format!("{scope}{name}")).await.unwrap().status(),
            StatusCode::NOT_FOUND,
            "{name}"
        );
    }
    let other = B64.encode("docs/second.html");
    assert_eq!(
        get(format!("{base}{sig}/{other}/second.html"))
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    cleanup(state).await;
}

#[tokio::test]
async fn session_isolation_allows_delivery_and_delete_while_another_session_is_locked() {
    let (state, events) = fixture_with_events().await;
    // Both launches can queue events before we start the consumer. The first
    // one must not monopolize the entire event stream while its lock is held.
    let first = temporary_session(&state).await;
    let second = temporary_session(&state).await;
    let mut updates = state.broadcast_tx.subscribe();
    let guard = state.session_updates.for_session(&first.id).await;
    let pump = tokio::spawn(crate::events::consume(state.clone(), events));
    wait_for_input(&mut updates, &second.id).await;
    tokio::time::timeout(std::time::Duration::from_secs(2),
        call::<Value>(&state, "session.delete", json!({"sessionId":second.id})))
        .await.expect("unrelated delete blocked");
    assert!(state.store.get_session(&second.id).await.unwrap().is_none());
    drop(guard);
    wait_for_input(&mut updates, &first.id).await;
    pump.abort();
    cleanup(state).await;
}

#[tokio::test]
async fn storage_compaction_rechecks_activity_and_preserves_history() {
    let state = fixture().await;
    let mut session = temporary_session(&state).await;
    state.runtime_manager.stop_all().await;
    session.status = SessionStatus::Running;
    state.store.save_session(&session).await.unwrap();
    let stats: StorageStats = call(&state, "app.storageStats", json!({})).await;
    assert!(stats.size_bytes > 0 && stats.busy);
    let err = dispatch(&state, "app.compactStorage", None).await.unwrap_err();
    assert_eq!(err.code, -32009);
    session.status = SessionStatus::WaitingInput;
    state.store.save_session(&session).await.unwrap();
    let before = state.store.event_count(&session.id).await.unwrap();
    let after: StorageStats = call(&state, "app.compactStorage", json!({})).await;
    assert!(!after.busy);
    assert_eq!(after.reclaimable_bytes, 0);
    assert_eq!(before, state.store.event_count(&session.id).await.unwrap());
    assert_eq!(sqlx::query_scalar::<_, i64>("PRAGMA auto_vacuum")
        .fetch_one(state.store.pool()).await.unwrap(), 2);
    cleanup(state).await;
}

fn replace_markdown_body(text: &str, body: &str) -> String {
    let Some(rest) = text.strip_prefix("---") else {
        return format!("{body}\n");
    };
    let Some(index) = rest.find("\n---") else {
        return format!("{body}\n");
    };
    let frontmatter_end = index + "\n---".len();
    format!("---{}\n\n{body}\n", &rest[..frontmatter_end])
}

#[tokio::test]
async fn read_memory_enforces_scope_and_returns_latest_external_edit() {
    let state = fixture().await;
    let workspace_a = workspace(&state, "memory-a").await;
    let workspace_b = workspace(&state, "memory-b").await;
    let (group, _) = team(
        &state,
        "MemoryScope",
        vec![workspace_a.id.clone(), workspace_b.id.clone()],
    )
    .await;
    let project_a: Project = call(
        &state,
        "project.create",
        json!({
            "name": "Memory A",
            "workspaceId": workspace_a.id,
            "defaultGroupId": group.id,
        }),
    )
    .await;
    let project_b: Project = call(
        &state,
        "project.create",
        json!({
            "name": "Memory B",
            "workspaceId": workspace_b.id,
            "defaultGroupId": group.id,
        }),
    )
    .await;
    let todo_a: Todo = call(
        &state,
        "todo.create",
        json!({"title": "Memory Todo A", "projectId": project_a.id}),
    )
    .await;
    let todo_b: Todo = call(
        &state,
        "todo.create",
        json!({"title": "Memory Todo B", "projectId": project_b.id}),
    )
    .await;
    let session_a = launch(
        &state,
        json!({
            "todoId": todo_a.id,
            "agentId": group.lead_agent_id,
            "temporaryWorkspace": true,
        }),
    )
    .await
    .unwrap();
    let session_b = launch(
        &state,
        json!({
            "todoId": todo_b.id,
            "agentId": group.lead_agent_id,
            "temporaryWorkspace": true,
        }),
    )
    .await
    .unwrap();
    let project_session = launch(
        &state,
        json!({
            "workspaceId": workspace_a.id,
            "agentId": group.lead_agent_id,
        }),
    )
    .await
    .unwrap();

    let project_mem: Memory = call(
        &state,
        "memory.add",
        json!({
            "scope": "project",
            "scopeId": project_a.id,
            "title": "项目 A 手册",
            "mode": "on_demand",
            "content": "PROJECT_A_BODY v1",
        }),
    )
    .await;
    let todo_mem: Memory = call(
        &state,
        "memory.add",
        json!({
            "scope": "todo",
            "scopeId": todo_a.id,
            "title": "Todo A 笔记",
            "mode": "on_demand",
            "content": "TODO_A_BODY v1",
        }),
    )
    .await;
    let global_mem: Memory = call(
        &state,
        "memory.add",
        json!({
            "scope": "global",
            "scopeId": "global",
            "title": "全局资料",
            "mode": "on_demand",
            "content": "GLOBAL_BODY v1",
        }),
    )
    .await;
    let other_project_mem: Memory = call(
        &state,
        "memory.add",
        json!({
            "scope": "project",
            "scopeId": project_b.id,
            "title": "项目 B 手册",
            "mode": "on_demand",
            "content": "PROJECT_B_SECRET",
        }),
    )
    .await;
    let other_todo_mem: Memory = call(
        &state,
        "memory.add",
        json!({
            "scope": "todo",
            "scopeId": todo_b.id,
            "title": "Todo B 笔记",
            "mode": "on_demand",
            "content": "TODO_B_SECRET",
        }),
    )
    .await;

    for (session_id, id) in [
        (&session_a.id, &project_mem.id),
        (&session_a.id, &todo_mem.id),
        (&session_a.id, &global_mem.id),
        (&session_b.id, &other_project_mem.id),
        (&session_b.id, &other_todo_mem.id),
        (&project_session.id, &project_mem.id),
        (&project_session.id, &global_mem.id),
    ] {
        let opened: Memory = call(
            &state,
            "memory.read",
            json!({"sessionId": session_id, "id": id}),
        )
        .await;
        assert_eq!(&opened.id, id);
    }
    for (session_id, id) in [
        (session_a.id.as_str(), other_project_mem.id.as_str()),
        (session_a.id.as_str(), other_todo_mem.id.as_str()),
        (session_a.id.as_str(), "missing-memory"),
        (session_b.id.as_str(), project_mem.id.as_str()),
        (session_b.id.as_str(), todo_mem.id.as_str()),
        (project_session.id.as_str(), todo_mem.id.as_str()),
        (project_session.id.as_str(), other_project_mem.id.as_str()),
    ] {
        let error = dispatch(
            &state,
            "memory.read",
            Some(json!({"sessionId": session_id, "id": id})),
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, -32004, "{session_id} read {id}");
        assert_eq!(error.message, "记忆不存在");
    }
    let blank = dispatch(
        &state,
        "memory.read",
        Some(json!({"sessionId": session_a.id, "id": "   "})),
    )
    .await
    .unwrap_err();
    assert_eq!(blank.code, -32602);

    let path = PathBuf::from(&project_mem.file_path);
    assert!(path.is_file(), "{:?}", project_mem.file_path);
    let original = fs::read_to_string(&path).await.unwrap();
    let updated_body = "PROJECT_A_BODY 外部编辑 v2\n第二行";
    let updated = replace_markdown_body(&original, updated_body);
    let before = fs::metadata(&path).await.unwrap().modified().unwrap();
    for attempt in 0..100 {
        fs::write(&path, &updated).await.unwrap();
        let after = fs::metadata(&path).await.unwrap().modified().unwrap();
        if after != before {
            break;
        }
        assert!(attempt < 99, "could not bump memory file mtime");
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    let refreshed: Memory = call(
        &state,
        "memory.read",
        json!({"sessionId": session_a.id, "id": project_mem.id}),
    )
    .await;
    assert!(
        refreshed.content.contains("PROJECT_A_BODY 外部编辑 v2"),
        "{}",
        refreshed.content
    );
    assert!(!refreshed.content.contains("PROJECT_A_BODY v1"));
    assert_eq!(refreshed.title, "项目 A 手册");
    let hits: Vec<Memory> = call(
        &state,
        "memory.recall",
        json!({
            "sessionId": session_a.id,
            "scope": "project",
            "query": "外部编辑",
        }),
    )
    .await;
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].id, project_mem.id);
    assert!(hits[0].content.contains("外部编辑 v2"));

    let updated: Memory = call(
        &state,
        "memory.update",
        json!({
            "id": project_mem.id,
            "title": "项目 A 规则",
            "mode": "always",
            "content": "PROJECT_A_RULE",
        }),
    )
    .await;
    assert_eq!(updated.title, "项目 A 规则");
    assert_eq!(updated.mode, agenta_protocol::MemoryMode::Always);
    assert_eq!(updated.content, "PROJECT_A_RULE");

    let opted_out: Agent = call(
        &state,
        "agent.update",
        json!({"agentId": group.lead_agent_id, "inheritGlobalMemory": false}),
    )
    .await;
    assert!(!opted_out.inherit_global_memory);
    let denied_global = dispatch(
        &state,
        "memory.read",
        Some(json!({"sessionId": session_a.id, "id": global_mem.id})),
    )
    .await
    .unwrap_err();
    assert_eq!(denied_global.code, -32004);
    let hits: Vec<Memory> = call(
        &state,
        "memory.recall",
        json!({"sessionId": session_a.id, "scope": "global"}),
    )
    .await;
    assert!(hits.is_empty());
    let still_project: Memory = call(
        &state,
        "memory.read",
        json!({"sessionId": session_a.id, "id": project_mem.id}),
    )
    .await;
    assert_eq!(still_project.content, "PROJECT_A_RULE");
    cleanup(state).await;
}

#[tokio::test]
async fn archived_or_missing_agent_cannot_read_global_memory() {
    let state = fixture().await;
    let source = temporary_session(&state).await;
    let global_mem: Memory = call(
        &state,
        "memory.add",
        json!({
            "scope": "global",
            "scopeId": "global",
            "title": "全局资料",
            "mode": "on_demand",
            "content": "GLOBAL_ARCHIVED_SECRET",
        }),
    )
    .await;
    let opened: Memory = call(
        &state,
        "memory.read",
        json!({"sessionId": source.id, "id": global_mem.id}),
    )
    .await;
    assert_eq!(opened.id, global_mem.id);

    let opted_out: Agent = call(
        &state,
        "agent.update",
        json!({"agentId": source.agent_id, "inheritGlobalMemory": false}),
    )
    .await;
    assert!(!opted_out.inherit_global_memory);
    let denied = dispatch(
        &state,
        "memory.read",
        Some(json!({"sessionId": source.id, "id": global_mem.id})),
    )
    .await
    .unwrap_err();
    assert_eq!(denied.code, -32004);

    // Archiving removes the Agent from active_agent; the check must fail closed
    // instead of treating a missing active Agent as allowed.
    let mut archived = state
        .store
        .get_agent(&source.agent_id)
        .await
        .unwrap()
        .unwrap();
    archived.archived = true;
    state.store.save_agent(&archived).await.unwrap();
    assert!(state
        .store
        .active_agent(&source.agent_id)
        .await
        .unwrap()
        .is_none());
    let denied = dispatch(
        &state,
        "memory.read",
        Some(json!({"sessionId": source.id, "id": global_mem.id})),
    )
    .await
    .unwrap_err();
    assert_eq!(denied.code, -32004);
    let recalled: Vec<Memory> = call(
        &state,
        "memory.recall",
        json!({"sessionId": source.id, "scope": "global"}),
    )
    .await;
    assert!(recalled.is_empty());
    let all: Vec<Memory> = call(
        &state,
        "memory.recall",
        json!({"sessionId": source.id}),
    )
    .await;
    assert!(all.is_empty());

    // A session whose Agent row is gone must fail closed too.
    let mut missing = state
        .store
        .get_session(&source.id)
        .await
        .unwrap()
        .unwrap();
    missing.agent_id = "missing-agent".into();
    state.store.save_session(&missing).await.unwrap();
    let denied = dispatch(
        &state,
        "memory.read",
        Some(json!({"sessionId": source.id, "id": global_mem.id})),
    )
    .await
    .unwrap_err();
    assert_eq!(denied.code, -32004);
    let recalled: Vec<Memory> = call(
        &state,
        "memory.recall",
        json!({"sessionId": source.id, "scope": "global"}),
    )
    .await;
    assert!(recalled.is_empty());
    cleanup(state).await;
}

async fn wait_for_mcp_profile(
    state: &AppState,
    session_id: &str,
    has_todo: bool,
) -> agenta_runtime::manager::McpToolProfile {
    tokio::time::timeout(std::time::Duration::from_secs(8), async {
        loop {
            if let Some(Some(profile)) = state.runtime_manager.live_mcp_profile(session_id).await {
                if profile.has_todo == has_todo {
                    return profile;
                }
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("runtime MCP profile should match the session")
}

async fn wait_for_assistant_text(state: &AppState, session_id: &str, needle: &str) {
    tokio::time::timeout(std::time::Duration::from_secs(8), async {
        loop {
            let events = state.store.list_events(session_id, None).await.unwrap();
            if events.iter().any(|event| {
                event.kind == SessionEventKind::AssistantMessage
                    && event.text.as_deref().is_some_and(|text| text.contains(needle))
            }) {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("assistant reply should arrive");
}

async fn wait_for_waiting_input_state(state: &AppState, session_id: &str) {
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let session = state
                .store
                .get_session(session_id)
                .await
                .unwrap()
                .unwrap();
            if session.status == SessionStatus::WaitingInput {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("session should return to waiting_input");
}

async fn wait_for_active_turn(state: &AppState, session_id: &str) {
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let session = state
                .store
                .get_session(session_id)
                .await
                .unwrap()
                .unwrap();
            let events = state.store.list_events(session_id, None).await.unwrap();
            let started = events
                .iter()
                .rposition(|event| event.kind == SessionEventKind::TurnStarted);
            let completed = events
                .iter()
                .rposition(|event| event.kind == SessionEventKind::TurnCompleted);
            if session.status == SessionStatus::Running
                && started.is_some()
                && started > completed
            {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("turn should become active");
}

async fn standalone_with_mcp(state: &AppState) -> Session {
    let (group, _) = team(state, "Standalone", Vec::new()).await;
    launch(
        state,
        json!({"agentId": group.lead_agent_id, "temporaryWorkspace": true}),
    )
    .await
    .unwrap()
}

fn state_with_mcp(mut state: AppState) -> AppState {
    state.mcp_bin = Some(std::path::PathBuf::from("/bin/echo"));
    state
}

#[tokio::test]
async fn promoting_fresh_standalone_session_refreshes_before_first_turn() {
    let (state, events) = fixture_with_events().await;
    let state = state_with_mcp(state);
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut updates = state.broadcast_tx.subscribe();
    let session = standalone_with_mcp(&state).await;
    wait_for_input(&mut updates, &session.id).await;
    let old = wait_for_mcp_profile(&state, &session.id, false).await;
    assert_eq!(
        old,
        agenta_runtime::manager::McpToolProfile::for_session(
            false,
            false,
            RuntimeKind::Fake.capabilities(),
        )
    );

    let _todo: Todo = call(&state, "session.promote", json!({"sessionId": session.id})).await;
    assert_eq!(
        state.runtime_manager.live_mcp_profile(&session.id).await,
        Some(Some(old)),
        "promotion itself must leave the idle runtime untouched"
    );

    dispatch(
        &state,
        "session.send",
        Some(json!({"sessionId": session.id, "text": "first todo turn"})),
    )
    .await
    .unwrap();
    wait_for_assistant_text(&state, &session.id, "first todo turn").await;
    let fresh = wait_for_mcp_profile(&state, &session.id, true).await;
    assert_eq!(
        fresh,
        agenta_runtime::manager::McpToolProfile::for_session(
            false,
            true,
            RuntimeKind::Fake.capabilities(),
        )
    );
    consumer.abort();
    let _ = consumer.await;
    cleanup(state).await;
}

#[tokio::test]
async fn promoting_idle_standalone_session_refreshes_mcp_profile_on_next_turn() {
    let (state, events) = fixture_with_events().await;
    let state = state_with_mcp(state);
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut updates = state.broadcast_tx.subscribe();
    let session = standalone_with_mcp(&state).await;
    wait_for_input(&mut updates, &session.id).await;
    let old = wait_for_mcp_profile(&state, &session.id, false).await;

    dispatch(
        &state,
        "session.send",
        Some(json!({"sessionId": session.id, "text": "standalone turn"})),
    )
    .await
    .unwrap();
    wait_for_assistant_text(&state, &session.id, "standalone turn").await;
    wait_for_waiting_input_state(&state, &session.id).await;
    let mut saved = state.store.get_session(&session.id).await.unwrap().unwrap();
    saved.native_session_id = Some("native-standalone".into());
    state.store.save_session(&saved).await.unwrap();

    let _todo: Todo = call(&state, "session.promote", json!({"sessionId": session.id})).await;
    assert_eq!(
        state.runtime_manager.live_mcp_profile(&session.id).await,
        Some(Some(old)),
        "promotion itself must leave the idle runtime untouched"
    );
    let linked = state.store.get_session(&session.id).await.unwrap().unwrap();
    assert_eq!(
        linked.native_session_id.as_deref(),
        Some("native-standalone"),
        "native resume identity must survive promotion"
    );

    dispatch(
        &state,
        "session.send",
        Some(json!({"sessionId": session.id, "text": "continue in todo"})),
    )
    .await
    .unwrap();
    wait_for_assistant_text(&state, &session.id, "continue in todo").await;
    let fresh = wait_for_mcp_profile(&state, &session.id, true).await;
    assert_eq!(
        fresh,
        agenta_runtime::manager::McpToolProfile::for_session(
            false,
            true,
            RuntimeKind::Fake.capabilities(),
        )
    );
    let history = state.store.list_events(&session.id, None).await.unwrap();
    assert_eq!(
        history
            .iter()
            .filter(|event| event.kind == SessionEventKind::UserMessage)
            .count(),
        2
    );
    assert!(!history.iter().any(|event| {
        (event.kind == SessionEventKind::Status
            && event.status.as_deref() == Some("interrupted"))
            || (event.kind == SessionEventKind::TurnCompleted
                && event.status.as_deref() == Some("interrupted"))
    }));
    consumer.abort();
    let _ = consumer.await;
    cleanup(state).await;
}

#[tokio::test]
async fn promoting_running_standalone_session_waits_for_boundary_and_keeps_queued_message() {
    let (state, events) = fixture_with_events().await;
    let state = state_with_mcp(state);
    let consumer = tokio::spawn(crate::events::consume(state.clone(), events));
    let mut updates = state.broadcast_tx.subscribe();
    let session = standalone_with_mcp(&state).await;
    wait_for_input(&mut updates, &session.id).await;
    let old = wait_for_mcp_profile(&state, &session.id, false).await;

    let long_text = format!("long-{}", "长".repeat(300));
    dispatch(
        &state,
        "session.send",
        Some(json!({"sessionId": session.id, "text": long_text})),
    )
    .await
    .unwrap();
    wait_for_active_turn(&state, &session.id).await;

    let _todo: Todo = call(&state, "session.promote", json!({"sessionId": session.id})).await;
    let during = state.store.get_session(&session.id).await.unwrap().unwrap();
    assert_eq!(
        during.status,
        SessionStatus::Running,
        "promotion must not interrupt the active turn"
    );
    assert_eq!(
        state.runtime_manager.live_mcp_profile(&session.id).await,
        Some(Some(old)),
        "active turn must keep its original runtime until the boundary"
    );

    let queued = dispatch(
        &state,
        "session.queueAdd",
        Some(json!({"sessionId": session.id, "text": "follow up after promote"})),
    )
    .await
    .unwrap();
    assert_eq!(queued["messages"].as_array().unwrap().len(), 1);

    wait_for_assistant_text(&state, &session.id, "follow up after promote").await;
    let fresh = wait_for_mcp_profile(&state, &session.id, true).await;
    assert_eq!(
        fresh,
        agenta_runtime::manager::McpToolProfile::for_session(
            false,
            true,
            RuntimeKind::Fake.capabilities(),
        )
    );
    let history = state.store.list_events(&session.id, None).await.unwrap();
    assert!(history.iter().any(|event| {
        event.kind == SessionEventKind::AssistantMessage
            && event.text.as_deref().is_some_and(|text| text.contains("long-"))
    }));
    assert_eq!(
        history
            .iter()
            .filter(|event| event.kind == SessionEventKind::UserMessage)
            .count(),
        2
    );
    assert!(!history.iter().any(|event| {
        (event.kind == SessionEventKind::Status
            && event.status.as_deref() == Some("interrupted"))
            || (event.kind == SessionEventKind::TurnCompleted
                && event.status.as_deref() == Some("interrupted"))
    }));
    let queue = crate::conversation_queue::list(&state, &session.id)
        .await
        .unwrap();
    assert!(queue.messages.is_empty());
    consumer.abort();
    let _ = consumer.await;
    cleanup(state).await;
}
