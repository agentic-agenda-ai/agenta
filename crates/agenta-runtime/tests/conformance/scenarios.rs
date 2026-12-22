use super::harness::*;
use agenta_core::service::{can_deliver_followup, FollowupDeliveryKind};
use agenta_protocol::{
    AccountIsolationMode, ApprovalReviewer, ContextInjectionMode, ModelCatalogMode,
    PermissionPreset, PermissionSwitchMode, QuestionProtocol, RuntimeKind, SessionEvent,
    SessionEventKind, SessionStatus,
};
use std::collections::BTreeMap;
use std::time::Duration;

fn acp_runtimes() -> impl Iterator<Item = RuntimeKind> {
    RuntimeKind::ALL
        .into_iter()
        .filter(|kind| kind.capabilities().acp_options())
}

fn resolution_outcome(events: &[SessionEvent], id: &str) -> Option<String> {
    events.iter().rev().find_map(|event| match event.kind {
        SessionEventKind::ApprovalResolved
            if event_data(event)["approvalId"].as_str() == Some(id) =>
        {
            event_data(event)["decision"]
                .as_str()
                .or_else(|| event_data(event)["outcome"].as_str())
                .map(str::to_owned)
        }
        SessionEventKind::QuestionResolved
            if event_data(event)["requestId"].as_str() == Some(id) =>
        {
            event_data(event)["outcome"].as_str().map(str::to_owned)
        }
        _ => None,
    })
}

fn assert_followup_matrix(kind: RuntimeKind) {
    let caps = kind.capabilities();
    let waiting = session(kind, SessionStatus::WaitingInput, None);
    let waiting_native = session(kind, SessionStatus::WaitingInput, Some("native-1"));
    let failed_native = session(kind, SessionStatus::Failed, Some("native-1"));
    let failed_lost = session(kind, SessionStatus::Failed, None);
    let interrupted_native = session(kind, SessionStatus::Interrupted, Some("native-1"));
    let interrupted_lost = session(kind, SessionStatus::Interrupted, None);

    for delivery in [
        FollowupDeliveryKind::UserResponse,
        FollowupDeliveryKind::RestartFollowup,
        FollowupDeliveryKind::ScheduledTimer,
        FollowupDeliveryKind::MemberReply,
    ] {
        assert!(
            can_deliver_followup(&waiting_native, &caps, delivery, true).is_ok(),
            "{kind:?}: WaitingInput must accept live {delivery:?}"
        );
    }
    assert_eq!(
        can_deliver_followup(&waiting, &caps, FollowupDeliveryKind::UserResponse, false).is_ok(),
        !caps.requires_native_session_id,
        "{kind:?}: WaitingInput offline must require a native id only when declared"
    );
    assert!(
        can_deliver_followup(
            &failed_lost,
            &caps,
            FollowupDeliveryKind::UserResponse,
            true
        )
        .is_ok(),
        "{kind:?}: live Failed session must accept a user answer"
    );
    assert!(
        can_deliver_followup(
            &failed_native,
            &caps,
            FollowupDeliveryKind::RestartFollowup,
            true
        )
        .is_ok(),
        "{kind:?}: live Failed session must accept restart followup"
    );
    assert!(
        can_deliver_followup(
            &failed_native,
            &caps,
            FollowupDeliveryKind::MemberReply,
            true
        )
        .is_err(),
        "{kind:?}: Failed session must not accept member replies"
    );
    assert_eq!(
        can_deliver_followup(
            &failed_lost,
            &caps,
            FollowupDeliveryKind::UserResponse,
            false
        )
        .is_ok(),
        caps.resume_from_failed && !caps.requires_native_session_id,
        "{kind:?}: offline Failed answer without native id"
    );
    assert_eq!(
        can_deliver_followup(
            &failed_native,
            &caps,
            FollowupDeliveryKind::UserResponse,
            false
        )
        .is_ok(),
        caps.resume_from_failed,
        "{kind:?}: offline Failed answer with native id"
    );
    for delivery in [
        FollowupDeliveryKind::UserResponse,
        FollowupDeliveryKind::RestartFollowup,
        FollowupDeliveryKind::ScheduledTimer,
    ] {
        assert!(
            can_deliver_followup(&interrupted_native, &caps, delivery, false).is_ok(),
            "{kind:?}: Interrupted offline {delivery:?}"
        );
        assert_eq!(
            can_deliver_followup(&interrupted_lost, &caps, delivery, false).is_ok(),
            !caps.requires_native_session_id,
            "{kind:?}: Interrupted offline without native id {delivery:?}"
        );
    }
    assert!(
        can_deliver_followup(
            &interrupted_native,
            &caps,
            FollowupDeliveryKind::MemberReply,
            false
        )
        .is_err(),
        "{kind:?}: Interrupted session must not accept member replies"
    );
}

#[test]
fn scenario_00_capability_matrix_matches_contract() {
    let fake = RuntimeKind::Fake.capabilities();
    assert_eq!(fake.context_injection, ContextInjectionMode::PromptEnvelope);
    assert!(!fake.mid_turn_steer);
    assert_eq!(fake.question_protocol, QuestionProtocol::None);
    assert!(fake.resume_from_failed);
    assert!(!fake.requires_native_session_id);
    assert!(!fake.supports_async_midturn_messages);
    assert_eq!(fake.account_isolation, AccountIsolationMode::None);
    assert_eq!(fake.model_catalog_source, ModelCatalogMode::Static);
    assert_eq!(fake.permission_preset, PermissionPreset::None);

    let codex = RuntimeKind::Codex.capabilities();
    assert_eq!(
        codex.context_injection,
        ContextInjectionMode::NativeAdditionalContext
    );
    assert!(codex.mid_turn_steer);
    assert_eq!(codex.permission_switch, PermissionSwitchMode::HotReload);
    assert_eq!(codex.question_protocol, QuestionProtocol::NativeBlockingRpc);
    assert!(codex.resume_from_failed);
    assert!(codex.requires_native_session_id);
    assert!(codex.supports_async_midturn_messages);
    assert_eq!(
        codex.account_isolation,
        AccountIsolationMode::HomeDirOverride
    );
    assert_eq!(codex.model_catalog_source, ModelCatalogMode::RuntimeRpc);
    assert_eq!(codex.permission_preset, PermissionPreset::None);

    let antigravity = RuntimeKind::Antigravity.capabilities();
    assert_eq!(
        antigravity.context_injection,
        ContextInjectionMode::PromptEnvelope
    );
    assert_eq!(
        antigravity.permission_switch,
        PermissionSwitchMode::ReconnectSameSession
    );
    assert_eq!(
        antigravity.question_protocol,
        QuestionProtocol::ToolCallIntercept
    );
    assert!(antigravity.resume_from_failed);
    assert!(antigravity.requires_native_session_id);
    assert_eq!(antigravity.account_isolation, AccountIsolationMode::None);
    assert_eq!(
        antigravity.model_catalog_source,
        ModelCatalogMode::AcpConfigOptions
    );
    assert_eq!(antigravity.permission_preset, PermissionPreset::Antigravity);

    let dsh = RuntimeKind::Dsh.capabilities();
    assert_eq!(dsh.context_injection, ContextInjectionMode::PromptEnvelope);
    assert_eq!(dsh.permission_switch, PermissionSwitchMode::LaunchOnly);
    assert_eq!(dsh.question_protocol, QuestionProtocol::None);
    assert!(dsh.resume_from_failed);
    assert!(dsh.requires_native_session_id);
    assert_eq!(dsh.account_isolation, AccountIsolationMode::None);
    assert_eq!(dsh.model_catalog_source, ModelCatalogMode::AcpConfigOptions);
    assert_eq!(dsh.permission_preset, PermissionPreset::Dsh);

    let claude = RuntimeKind::Claude.capabilities();
    assert_eq!(
        claude.context_injection,
        ContextInjectionMode::PromptEnvelope
    );
    assert_eq!(claude.permission_switch, PermissionSwitchMode::HotReload);
    assert_eq!(claude.permission_preset, PermissionPreset::None);
    assert_eq!(claude.question_protocol, QuestionProtocol::None);
    assert!(claude.resume_from_failed);
    assert!(claude.requires_native_session_id);
    assert!(!claude.mid_turn_steer);
    assert!(!claude.supports_async_midturn_messages);
    assert_eq!(claude.account_isolation, AccountIsolationMode::None);
    assert_eq!(
        claude.model_catalog_source,
        ModelCatalogMode::AcpConfigOptions
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn scenario_01_context_isolation_matrix() {
    for kind in RuntimeKind::ALL {
        let harness = Harness::new(kind, "normal");
        let id = format!("s1-{}", kind.as_str());
        let (manager, mut events) = harness.manager();
        let mut ctx = harness.context(&id);
        ctx.agent.system_prompt = "SYSTEM_PROMPT_LAYER".to_string();
        ctx.context_notes = Some(harness.context_notes());
        ctx.kickoff = Some("KICKOFF_TASK_BODY".into());
        manager.start(ctx).await.unwrap();

        if kind == RuntimeKind::Fake {
            let request = events.wait_kind(SessionEventKind::ApprovalRequested).await;
            events.wait_status("waiting_approval").await;
            manager
                .approve(
                    &id,
                    event_data(&request)["id"].as_str().unwrap().into(),
                    "decline".into(),
                    None,
                )
                .await
                .unwrap();
            events.wait_status("waiting_input").await;
            assert!(events
                .seen
                .iter()
                .any(|e| e.kind == SessionEventKind::Notice
                    && e.text
                        .as_deref()
                        .is_some_and(|text| text.contains("KICKOFF_TASK_BODY"))));
        } else {
            events.wait_turn_completed().await;
        }
        assert!(
            events.seen.iter().all(|event| {
                event
                    .text
                    .as_deref()
                    .is_none_or(|text| !text.contains("SECRET_MEMORY_MARKER"))
            }),
            "{kind:?}: hidden memory leaked into visible events"
        );

        if kind != RuntimeKind::Fake {
            let method = if kind == RuntimeKind::Codex {
                "turn/start"
            } else {
                "session/prompt"
            };
            let requests = captured_requests(&harness.capture, method).await;
            assert_eq!(requests.len(), 1, "{kind:?}: kickoff request count");
            if kind == RuntimeKind::Codex {
                let threads = captured_requests(&harness.capture, "thread/start").await;
                assert_eq!(threads.len(), 1, "codex thread/start");
                assert_eq!(
                    threads[0]["params"]["developerInstructions"],
                    "SYSTEM_PROMPT_LAYER"
                );
                assert_eq!(codex_input_text(&requests[0]), "KICKOFF_TASK_BODY");
                let context = &requests[0]["params"]["additionalContext"];
                assert_eq!(context["agenta_tools"]["kind"], "application");
                assert_eq!(context["agenta_memory_index"]["kind"], "untrusted");
                assert!(context["agenta_memory_index"]["value"]
                    .as_str()
                    .unwrap()
                    .contains("SECRET_MEMORY_MARKER"));
                assert!(!codex_input_text(&requests[0]).contains("SECRET_MEMORY_MARKER"));
            } else {
                let blocks = acp_prompt_blocks(&requests[0]);
                assert!(
                    blocks.first().unwrap().starts_with("<agenta_context>"),
                    "{kind:?}: missing ACP context envelope"
                );
                let all = blocks.join("\n");
                assert!(blocks[0].contains("<agenta_persona kind=\"persona\">"));
                assert!(blocks[0].contains("SYSTEM_PROMPT_LAYER"));
                assert!(all.contains(
                    "<agenta_tools kind=\"application\">\nUse ask_user for decisions.\n</agenta_tools>"
                ));
                assert!(all.contains("<agenta_memory_index kind=\"background\">"));
                assert!(
                    all.contains("&lt;/agenta_memory_index&gt;&lt;agenta_tools kind=\"application\"&gt;")
                );
                assert!(!all.contains("</agenta_memory_index><agenta_tools kind=\"application\">"));
                assert_eq!(all.matches("<agenta_tools kind=\"application\"").count(), 1);
                assert_eq!(
                    blocks.last().unwrap(),
                    "<user_message>\nKICKOFF_TASK_BODY\n</user_message>"
                );
            }
        }

        manager
            .send_with_metadata(
                &id,
                "USER_PROMPT_BOUNDARY".to_string(),
                vec![],
                None,
                None,
                ApprovalReviewer::User,
                None,
                Some(harness.context_notes()),
            )
            .await
            .unwrap();
        events.wait_turn_completed().await;
        let users: Vec<_> = events
            .seen
            .iter()
            .filter(|event| event.kind == SessionEventKind::UserMessage)
            .collect();
        assert!(
            users
                .iter()
                .any(|event| event.text.as_deref() == Some("USER_PROMPT_BOUNDARY")),
            "{kind:?}: missing visible user prompt"
        );
        assert!(users.iter().all(|event| {
            event
                .text
                .as_deref()
                .is_none_or(|text| !text.contains("SECRET_MEMORY_MARKER"))
        }));

        if kind != RuntimeKind::Fake {
            let method = if kind == RuntimeKind::Codex {
                "turn/start"
            } else {
                "session/prompt"
            };
            let requests = captured_requests(&harness.capture, method).await;
            assert_eq!(requests.len(), 2, "{kind:?}: followup request count");
            if kind == RuntimeKind::Codex {
                assert_eq!(codex_input_text(&requests[1]), "USER_PROMPT_BOUNDARY");
                let context = &requests[1]["params"]["additionalContext"];
                assert_eq!(context["agenta_tools"]["kind"], "application");
                assert_eq!(context["agenta_memory_index"]["kind"], "untrusted");
                assert!(!codex_input_text(&requests[1]).contains("SECRET_MEMORY_MARKER"));
            } else {
                let blocks = acp_prompt_blocks(&requests[1]);
                let all = blocks.join("\n");
                assert!(
                    !all.contains("SYSTEM_PROMPT_LAYER"),
                    "do not repeat persona on followup"
                );
                assert!(all.contains("<agenta_tools kind=\"application\">"));
                assert!(all.contains("<agenta_memory_index kind=\"background\">"));
                assert_eq!(all.matches("<agenta_tools kind=\"application\"").count(), 1);
                assert_eq!(
                    blocks.last().unwrap(),
                    "<user_message>\nUSER_PROMPT_BOUNDARY\n</user_message>"
                );
            }
        }
        manager.stop(&id).await.unwrap();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn scenario_02_recovery_matrix_and_failed_answer_delivery() {
    for kind in RuntimeKind::ALL {
        assert_followup_matrix(kind);
    }

    // Codex: Failed -> user answer on the live runtime, then DaemonRestart attach.
    {
        let harness = Harness::new(RuntimeKind::Codex, "failed_once");
        let id = "s2-codex-live";
        let (manager, mut events) = harness.manager();
        let mut ctx = harness.context(id);
        ctx.initial_prompt = Some("first turn".to_string());
        manager.start(ctx).await.unwrap();
        events.wait_status("failed").await;
        let failed = session(
            RuntimeKind::Codex,
            SessionStatus::Failed,
            Some("codex-thread-1"),
        );
        assert!(can_deliver_followup(
            &failed,
            &RuntimeKind::Codex.capabilities(),
            FollowupDeliveryKind::UserResponse,
            true
        )
        .is_ok());
        manager
            .send_with_metadata(
                id,
                "ANSWER_FROM_USER".to_string(),
                vec![],
                None,
                None,
                ApprovalReviewer::User,
                Some(question_answer("q1", "Prod or canary?", "Canary")),
                None,
            )
            .await
            .unwrap();
        let completed = events.wait_turn_completed().await;
        assert_eq!(completed.status.as_deref(), Some("completed"));
        let user = events
            .seen
            .iter()
            .rev()
            .find(|event| event.kind == SessionEventKind::UserMessage)
            .expect("answer user message");
        assert_eq!(event_data(user)["questionAnswer"]["answer"], "Canary");
        let turns = captured_requests(&harness.capture, "turn/start").await;
        assert_eq!(turns.len(), 2);
        assert_eq!(codex_input_text(&turns[1]), "ANSWER_FROM_USER");
        manager.stop(id).await.unwrap();
    }
    {
        let harness = Harness::new(RuntimeKind::Codex, "normal");
        let id = "s2-codex-restart";
        let (manager, mut events) = harness.manager();
        let mut ctx = harness.context(id);
        ctx.send_initial_prompt = false;
        ctx.resume_session_id = Some("codex-thread-1".to_string());
        let readiness = manager.start_for_restart(ctx).await.unwrap();
        tokio::time::timeout(WAIT, readiness.wait())
            .await
            .unwrap()
            .unwrap();
        assert!(manager.idle_restart_attachment(id).await);
        let interrupted = session(
            RuntimeKind::Codex,
            SessionStatus::Interrupted,
            Some("codex-thread-1"),
        );
        assert!(can_deliver_followup(
            &interrupted,
            &RuntimeKind::Codex.capabilities(),
            FollowupDeliveryKind::RestartFollowup,
            false
        )
        .is_ok());
        manager
            .send(
                id,
                "CONTINUE_AFTER_RESTART".to_string(),
                vec![],
                None,
                None,
                ApprovalReviewer::User,
            )
            .await
            .unwrap();
        events.wait_turn_completed().await;
        assert_eq!(
            captured_requests(&harness.capture, "thread/resume")
                .await
                .len(),
            1
        );
        let turns = captured_requests(&harness.capture, "turn/start").await;
        assert_eq!(turns.len(), 1);
        assert_eq!(codex_input_text(&turns[0]), "CONTINUE_AFTER_RESTART");
        manager.stop(id).await.unwrap();
    }

    // ACP runtimes: same Failed answer and DaemonRestart resume flows.
    for kind in acp_runtimes() {
        let harness = Harness::new(kind, "failed_once");
        let id = format!("s2-{}-live", kind.as_str());
        let (manager, mut events) = harness.manager();
        let mut ctx = harness.context(&id);
        ctx.initial_prompt = Some("first turn".to_string());
        let mut notes = harness.context_notes();
        notes.receipt = Some(serde_json::json!({"memoryContext":{"rulesHash":"A"}}));
        ctx.context_notes = Some(notes);
        manager.start(ctx).await.unwrap();
        events.wait_status("failed").await;
        let receipts = |events: &[SessionEvent]| events.iter().filter(|e| e.data.as_ref().is_some_and(|d| d.get("memoryContext").is_some())).count();
        assert_eq!(receipts(&events.seen),0);
        let failed = session(kind, SessionStatus::Failed, Some("native-acp-1"));
        assert!(can_deliver_followup(
            &failed,
            &kind.capabilities(),
            FollowupDeliveryKind::UserResponse,
            true
        )
        .is_ok());
        manager
            .send_with_metadata(
                &id,
                "ANSWER_FROM_USER".to_string(),
                vec![],
                None,
                None,
                ApprovalReviewer::User,
                Some(question_answer("q1", "Prod or canary?", "Canary")),
                None,
            )
            .await
            .unwrap();
        events.wait_turn_completed().await;
        assert_eq!(receipts(&events.seen),1);
        let user = events
            .seen
            .iter()
            .rev()
            .find(|event| event.kind == SessionEventKind::UserMessage)
            .expect("answer user message");
        assert_eq!(event_data(user)["questionAnswer"]["answer"], "Canary");
        let prompts = captured_requests(&harness.capture, "session/prompt").await;
        assert_eq!(prompts.len(), 2);
        assert!(acp_prompt_blocks(&prompts[1])
            .iter()
            .any(|block| block.contains("ANSWER_FROM_USER")));
        manager.stop(&id).await.unwrap();

        let harness = Harness::new(kind, "normal");
        let id = format!("s2-{}-restart", kind.as_str());
        let (manager, mut events) = harness.manager();
        let mut ctx = harness.context(&id);
        ctx.send_initial_prompt = false;
        ctx.resume_session_id = Some("native-acp-1".to_string());
        let readiness = manager.start_for_restart(ctx).await.unwrap();
        tokio::time::timeout(WAIT, readiness.wait())
            .await
            .unwrap()
            .unwrap();
        assert!(manager.idle_restart_attachment(&id).await);
        let interrupted = session(kind, SessionStatus::Interrupted, Some("native-acp-1"));
        assert!(can_deliver_followup(
            &interrupted,
            &kind.capabilities(),
            FollowupDeliveryKind::RestartFollowup,
            false
        )
        .is_ok());
        manager
            .send(
                &id,
                "CONTINUE_AFTER_RESTART".to_string(),
                vec![],
                None,
                None,
                ApprovalReviewer::User,
            )
            .await
            .unwrap();
        events.wait_turn_completed().await;
        assert_eq!(
            captured_requests(&harness.capture, "session/load")
                .await
                .len(),
            1
        );
        let prompts = captured_requests(&harness.capture, "session/prompt").await;
        assert_eq!(prompts.len(), 1);
        assert!(acp_prompt_blocks(&prompts[0])
            .iter()
            .any(|block| block.contains("CONTINUE_AFTER_RESTART")));
        manager.stop(&id).await.unwrap();
    }

    // Fake has no native resume; live delivery must still preserve the answer metadata.
    {
        let harness = Harness::new(RuntimeKind::Fake, "normal");
        let id = "s2-fake";
        let (manager, mut events) = harness.manager();
        let mut ctx = harness.context(id);
        ctx.initial_prompt = Some("first turn".to_string());
        manager.start(ctx).await.unwrap();
        events.wait_turn_completed().await;
        let failed = session(RuntimeKind::Fake, SessionStatus::Failed, None);
        assert!(can_deliver_followup(
            &failed,
            &RuntimeKind::Fake.capabilities(),
            FollowupDeliveryKind::UserResponse,
            false
        )
        .is_ok());
        manager
            .send_with_metadata(
                id,
                "ANSWER_FROM_USER".to_string(),
                vec![],
                None,
                None,
                ApprovalReviewer::User,
                Some(question_answer("q1", "Prod or canary?", "Canary")),
                None,
            )
            .await
            .unwrap();
        events.wait_turn_completed().await;
        let user = events
            .seen
            .iter()
            .rev()
            .find(|event| event.kind == SessionEventKind::UserMessage)
            .expect("answer user message");
        assert_eq!(event_data(user)["questionAnswer"]["answer"], "Canary");
        manager.stop(id).await.unwrap();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn scenario_03_undelivered_answer_gate_and_metadata() {
    for kind in RuntimeKind::ALL {
        let caps = kind.capabilities();
        let lost = session(kind, SessionStatus::Failed, None);
        let recovered = session(kind, SessionStatus::Failed, Some("native-1"));
        assert_eq!(
            can_deliver_followup(&lost, &caps, FollowupDeliveryKind::UserResponse, false).is_err(),
            caps.requires_native_session_id,
            "{kind:?}: lost native id gate"
        );
        assert!(
            can_deliver_followup(&recovered, &caps, FollowupDeliveryKind::UserResponse, false)
                .is_ok(),
            "{kind:?}: recoverable failed session"
        );

        let harness = Harness::new(kind, "normal");
        let id = format!("s3-{}", kind.as_str());
        let (manager, mut events) = harness.manager();
        let mut ctx = harness.context(&id);
        ctx.send_initial_prompt = false;
        ctx.resume_session_id = None;
        let err = manager.start_with_resume(ctx, true).await.unwrap_err();
        assert!(
            format!("{err:#}").contains("严格恢复"),
            "{kind:?}: strict resume without native id should be rejected at entry: {err:#}"
        );
        assert!(events.drain().is_empty());

        let harness = Harness::new(kind, "normal");
        let (manager, mut events) = harness.manager();
        let mut ctx = harness.context(&id);
        ctx.send_initial_prompt = false;
        manager.start(ctx).await.unwrap();
        events.wait_status("waiting_input").await;
        manager.stop(&id).await.unwrap();
        events.drain();
        let err = manager
            .send_with_metadata(
                &id,
                "UNDELIVERED_ANSWER".to_string(),
                vec![],
                None,
                None,
                ApprovalReviewer::User,
                Some(question_answer("q1", "Prod?", "Canary")),
                None,
            )
            .await
            .unwrap_err();
        assert!(
            format!("{err:#}").contains("会话"),
            "{kind:?}: stopped runtime must reject followups: {err:#}"
        );
        assert!(events
            .drain()
            .iter()
            .all(|event| event.kind != SessionEventKind::UserMessage));

        let harness = Harness::new(kind, "normal");
        let (manager, mut events) = harness.manager();
        let mut ctx = harness.context(&id);
        ctx.initial_prompt = Some("first".to_string());
        manager.start(ctx).await.unwrap();
        events.wait_turn_completed().await;
        manager
            .send_with_metadata(
                &id,
                "ANSWER_WITH_METADATA".to_string(),
                vec![],
                None,
                None,
                ApprovalReviewer::User,
                Some(question_answer("q1", "Prod?", "Canary")),
                None,
            )
            .await
            .unwrap();
        events.wait_turn_completed().await;
        let user = events
            .seen
            .iter()
            .rev()
            .find(|event| event.kind == SessionEventKind::UserMessage)
            .expect("answer metadata event");
        assert_eq!(event_data(user)["questionAnswer"]["actionId"], "q1");
        assert_eq!(event_data(user)["questionAnswer"]["answer"], "Canary");
        manager.stop(&id).await.unwrap();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn scenario_04_interaction_lifecycle() {
    // Codex RPC crash and interrupt expiry.
    {
        let harness = Harness::new(RuntimeKind::Codex, "question_crash");
        let id = "s4-codex-question-crash";
        let (manager, mut events) = harness.manager();
        let mut ctx = harness.context(id);
        ctx.initial_prompt = Some("ask".to_string());
        manager.start(ctx).await.unwrap();
        let requested = events.wait_kind(SessionEventKind::QuestionRequested).await;
        let request_id = event_data(&requested)["requestId"]
            .as_str()
            .unwrap()
            .to_string();
        events.wait_status("failed").await;
        events.drain();
        assert_all_interactions_resolved(&events.seen, "codex question crash");
        let outcome = resolution_outcome(&events.seen, &request_id);
        assert!(
            matches!(outcome.as_deref(), Some("cancelled" | "expired")),
            "codex crash question outcome: {outcome:?}"
        );
        tokio::time::timeout(WAIT, manager.wait_for_exit(id))
            .await
            .expect("driver channel still open after crash");
        assert!(!manager.is_running(id).await);
        manager.stop(id).await.unwrap();
    }
    {
        let harness = Harness::new(RuntimeKind::Codex, "approval");
        let id = "s4-codex-approval";
        let (manager, mut events) = harness.manager();
        let mut ctx = harness.context(id);
        ctx.initial_prompt = Some("run".to_string());
        manager.start(ctx).await.unwrap();
        let requested = events.wait_kind(SessionEventKind::ApprovalRequested).await;
        let approval_id = event_data(&requested)["id"].as_str().unwrap().to_string();
        manager.interrupt(id, None).await.unwrap();
        events.wait_status("interrupted").await;
        events.drain();
        assert_all_interactions_resolved(&events.seen, "codex approval interrupt");
        let outcome = resolution_outcome(&events.seen, &approval_id);
        assert!(
            matches!(outcome.as_deref(), Some("cancelled" | "expired")),
            "codex interrupt approval outcome: {outcome:?}"
        );
        manager.stop(id).await.unwrap();
    }

    // Antigravity ask_question crash/interrupt expiry.
    {
        let harness = Harness::new(RuntimeKind::Antigravity, "question_crash");
        let id = "s4-antigravity-question-crash";
        let (manager, mut events) = harness.manager();
        let mut ctx = harness.context(id);
        ctx.initial_prompt = Some("ask".to_string());
        manager.start(ctx).await.unwrap();
        // A crash is not a successful end_turn. Never promote a deferred
        // fallback to a question that no live runtime can answer.
        events.wait_status("failed").await;
        events.drain();
        assert!(events.seen.iter().all(|event| !matches!(
            event.kind,
            SessionEventKind::QuestionRequested | SessionEventKind::ApprovalRequested
        )));
        assert_all_interactions_resolved(&events.seen, "antigravity question crash");
        manager.stop(id).await.unwrap();
    }
    {
        let harness = Harness::new(RuntimeKind::Antigravity, "approval");
        let id = "s4-antigravity-approval-interrupt";
        let (manager, mut events) = harness.manager();
        let mut ctx = harness.context(id);
        ctx.initial_prompt = Some("run".to_string());
        manager.start(ctx).await.unwrap();
        events.wait_kind(SessionEventKind::ApprovalRequested).await;
        manager.interrupt(id, None).await.unwrap();
        events.wait_status("interrupted").await;
        events.drain();
        assert_all_interactions_resolved(&events.seen, "antigravity approval interrupt");
        manager.stop(id).await.unwrap();
    }

    // ACP approval round-trip, interrupt and crash expiry.
    for kind in acp_runtimes() {
        {
            let harness = Harness::new(kind, "approval");
            let id = format!("s4-{}-approval", kind.as_str());
            let (manager, mut events) = harness.manager();
            let mut ctx = harness.context(&id);
            ctx.initial_prompt = Some("run".to_string());
            manager.start(ctx).await.unwrap();
            let requested = events.wait_kind(SessionEventKind::ApprovalRequested).await;
            let approval_id = event_data(&requested)["id"].as_str().unwrap().to_string();
            manager
                .approve(&id, approval_id.clone(), "allow".to_string(), None)
                .await
                .unwrap();
            let resolved = events.wait_kind(SessionEventKind::ApprovalResolved).await;
            assert_eq!(
                event_data(&resolved)["approvalId"].as_str(),
                Some(approval_id.as_str())
            );
            events.wait_turn_completed().await;
            let lines = captured_lines(&harness.capture).await;
            assert!(lines.iter().any(|value| {
                value["id"] == "700"
                    && value["result"]["outcome"]["outcome"] == "selected"
                    && value["result"]["outcome"]["optionId"] == "allow"
            }));
            assert_all_interactions_resolved(&events.seen, &format!("{kind:?} approval answered"));
            manager.stop(&id).await.unwrap();
        }
        {
            let harness = Harness::new(kind, "approval");
            let id = format!("s4-{}-approval-cancel", kind.as_str());
            let (manager, mut events) = harness.manager();
            let mut ctx = harness.context(&id);
            ctx.initial_prompt = Some("run".to_string());
            manager.start(ctx).await.unwrap();
            let requested = events.wait_kind(SessionEventKind::ApprovalRequested).await;
            let approval_id = event_data(&requested)["id"].as_str().unwrap().to_string();
            manager.interrupt(&id, None).await.unwrap();
            let completed = events.wait_turn_completed().await;
            assert_eq!(completed.status.as_deref(), Some("cancelled"), "{kind:?}");
            events.wait_status("interrupted").await;
            events.drain();
            assert_all_interactions_resolved(&events.seen, &format!("{kind:?} approval interrupt"));
            let outcome = resolution_outcome(&events.seen, &approval_id);
            assert!(
                matches!(outcome.as_deref(), Some("cancelled" | "expired")),
                "{kind:?} interrupt approval outcome: {outcome:?}"
            );
            manager.stop(&id).await.unwrap();
        }
        {
            let harness = Harness::new(kind, "approval_crash");
            let id = format!("s4-{}-approval-crash", kind.as_str());
            let (manager, mut events) = harness.manager();
            let mut ctx = harness.context(&id);
            ctx.initial_prompt = Some("run".to_string());
            manager.start(ctx).await.unwrap();
            let requested = events.wait_kind(SessionEventKind::ApprovalRequested).await;
            let approval_id = event_data(&requested)["id"].as_str().unwrap().to_string();
            events.wait_status("failed").await;
            events.drain();
            assert_all_interactions_resolved(&events.seen, &format!("{kind:?} approval crash"));
            let outcome = resolution_outcome(&events.seen, &approval_id);
            assert!(matches!(outcome.as_deref(), Some("cancelled" | "expired")));
            manager.stop(&id).await.unwrap();
        }
    }

    // Fake and ACP runtimes without question interception have no native
    // question channel and must not leave interactions open.
    for kind in std::iter::once(RuntimeKind::Fake).chain(
        acp_runtimes()
            .filter(|kind| !kind.capabilities().native_blocking_question),
    ) {
        let harness = Harness::new(kind, "normal");
        let id = format!("s4-{}-no-question", kind.as_str());
        let (manager, mut events) = harness.manager();
        let mut ctx = harness.context(&id);
        ctx.send_initial_prompt = false;
        manager.start(ctx).await.unwrap();
        events.wait_status("waiting_input").await;
        assert_eq!(
            kind.capabilities().question_protocol,
            QuestionProtocol::None
        );
        assert!(manager
            .answer_question(&id, "missing".to_string(), BTreeMap::new())
            .await
            .is_err());
        manager.stop(&id).await.unwrap();
        events.drain();
        assert!(events.seen.iter().all(|event| !matches!(
            event.kind,
            SessionEventKind::QuestionRequested | SessionEventKind::ApprovalRequested
        )));
        assert_all_interactions_resolved(&events.seen, &format!("{kind:?} no question"));
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn scenario_05_permission_switch_matrix() {
    // Codex HotReload: live approvalPolicy update and entry validation.
    {
        let harness = Harness::new(RuntimeKind::Codex, "normal");
        let id = "s5-codex";
        let (manager, mut events) = harness.manager();
        let mut ctx = harness.context(id);
        ctx.send_initial_prompt = false;
        manager.start(ctx).await.unwrap();
        events.wait_status("waiting_input").await;
        events
            .wait_for("codex permission modes", |event| {
                event
                    .data
                    .as_ref()
                    .and_then(|data| data.pointer("/composer/permissionModes"))
                    .is_some()
            })
            .await;
        assert_eq!(
            RuntimeKind::Codex.capabilities().permission_switch,
            PermissionSwitchMode::HotReload
        );
        manager
            .configure_permissions(id, "never".to_string())
            .await
            .unwrap();
        let updates = captured_requests(&harness.capture, "thread/settings/update").await;
        assert_eq!(updates.len(), 1);
        assert_eq!(updates[0]["params"]["approvalPolicy"], "never");
        let err = manager
            .configure_permissions(id, "not-a-mode".to_string())
            .await
            .unwrap_err();
        assert!(format!("{err:#}").contains("不支持"), "{err:#}");
        assert_eq!(
            captured_requests(&harness.capture, "thread/settings/update")
                .await
                .len(),
            1
        );
        manager.stop(id).await.unwrap();
    }

    // Antigravity ReconnectSameSession: staged reconnect commits only after the
    // same native session and target mode are confirmed.
    {
        let harness = Harness::new(RuntimeKind::Antigravity, "mode_switch");
        let id = "s5-antigravity";
        let (manager, _events) = harness.manager();
        let mut ctx = harness.context(id);
        ctx.send_initial_prompt = false;
        ctx.resume_session_id = Some("native-acp-1".to_string());
        ctx = Harness::with_mode(ctx, "accept-edits");
        let mut switch = manager
            .start_permission_switch(ctx, "accept-edits".to_string())
            .await
            .unwrap();
        tokio::time::timeout(WAIT, switch.wait())
            .await
            .unwrap()
            .unwrap();
        switch.commit().unwrap();
        assert!(manager.is_ready(id).await);
        assert_eq!(
            captured_requests(&harness.capture, "session/load")
                .await
                .len(),
            1
        );
        let updates = captured_requests(&harness.capture, "session/set_config_option").await;
        assert!(updates.iter().any(|value| {
            value["params"]["configId"] == "mode" && value["params"]["value"] == "accept-edits"
        }));
        manager.stop(id).await.unwrap();

        let harness = Harness::new(RuntimeKind::Antigravity, "mode_switch");
        let (manager, _events) = harness.manager();
        let mut ctx = harness.context("s5-antigravity-no-native");
        ctx.send_initial_prompt = false;
        let err = manager
            .start_permission_switch(ctx, "accept-edits".to_string())
            .await
            .err()
            .expect("switch without native thread");
        assert!(format!("{err:#}").contains("原生 ID"), "{err:#}");
    }

    // DSH: a pinned launch preset cannot be changed, but a reported ACP mode is live.
    {
        let harness = Harness::new(RuntimeKind::Dsh, "dsh_launch");
        let id = "s5-dsh";
        let (manager, mut events) = harness.manager();
        let mut ctx = harness.context(id);
        ctx.send_initial_prompt = false;
        ctx = Harness::with_dsh_launch_mode(ctx, "workspace-write");
        manager.start(ctx).await.unwrap();
        events.wait_status("waiting_input").await;
        let args = tokio::fs::read_to_string(&harness.args_file)
            .await
            .unwrap_or_default();
        assert!(
            args.lines().any(|line| line.contains("--patch")),
            "DSH launch should pin the preset with --patch: {args}"
        );
        let env = tokio::fs::read_to_string(&harness.env_file)
            .await
            .unwrap_or_default();
        assert!(
            env.lines()
                .any(|line| line == "DSH_PERMISSION_MODE=workspace-write"),
            "DSH launch environment missing preset: {env}"
        );
        assert_eq!(
            RuntimeKind::Dsh.capabilities().permission_switch,
            PermissionSwitchMode::LaunchOnly
        );
        assert!(
            manager
                .configure_acp_option(id, agenta_runtime::acp::DSH_LAUNCH_PERMISSION.into(), "read-only".into())
                .await
                .is_err(),
            "Launch preset must stay pinned"
        );
        assert!(
            captured_requests(&harness.capture, "session/set_config_option")
                .await
                .is_empty(),
            "LaunchOnly rejection must happen before reaching the runtime"
        );
        assert!(manager
            .configure_permissions(id, "accept-edits".to_string())
            .await
            .is_err());
        manager.configure_acp_option(id, "mode".into(), "accept-edits".into()).await.unwrap();
        assert_eq!(captured_requests(&harness.capture, "session/set_config_option").await.len(), 1);
        manager.stop(id).await.unwrap();
    }

    // Claude HotReload: the ACP mode config option changes live without a
    // reconnect and rejects values the runtime did not offer.
    {
        let harness = Harness::new(RuntimeKind::Claude, "normal");
        let id = "s5-claude";
        let (manager, mut events) = harness.manager();
        let mut ctx = harness.context(id);
        ctx.send_initial_prompt = false;
        manager.start(ctx).await.unwrap();
        events.wait_status("waiting_input").await;
        assert_eq!(
            RuntimeKind::Claude.capabilities().permission_switch,
            PermissionSwitchMode::HotReload
        );
        assert_eq!(
            RuntimeKind::Claude.capabilities().permission_preset,
            PermissionPreset::None
        );
        let confirmed = manager
            .configure_acp_option(id, "mode".to_string(), "accept-edits".to_string())
            .await
            .unwrap();
        assert!(confirmed.selections.iter().any(|selection| {
            selection.config_id == "mode" && selection.value == "accept-edits"
        }));
        let updates = captured_requests(&harness.capture, "session/set_config_option").await;
        assert_eq!(updates.len(), 1);
        assert_eq!(updates[0]["params"]["configId"], "mode");
        assert_eq!(updates[0]["params"]["value"], "accept-edits");
        let err = manager
            .configure_acp_option(id, "mode".to_string(), "not-a-mode".to_string())
            .await
            .unwrap_err();
        assert!(format!("{err:#}").contains("没有提供所选配置值"), "{err:#}");
        assert_eq!(
            captured_requests(&harness.capture, "session/set_config_option")
                .await
                .len(),
            1
        );
        manager.stop(id).await.unwrap();
    }

    // Fake has no native permission channel; rejecting keeps the session usable.
    {
        let harness = Harness::new(RuntimeKind::Fake, "normal");
        let id = "s5-fake";
        let (manager, mut events) = harness.manager();
        let mut ctx = harness.context(id);
        ctx.send_initial_prompt = false;
        manager.start(ctx).await.unwrap();
        events.wait_status("waiting_input").await;
        assert!(manager
            .configure_permissions(id, "never".to_string())
            .await
            .is_err());
        manager
            .send(
                id,
                "still usable".to_string(),
                vec![],
                None,
                None,
                ApprovalReviewer::User,
            )
            .await
            .unwrap();
        events.wait_turn_completed().await;
        manager.stop(id).await.unwrap();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn scenario_06_steer_queue_and_concurrency_lock() {
    // Codex supports direct mid-turn steer without starting a second turn.
    {
        let harness = Harness::new(RuntimeKind::Codex, "steer_hold");
        let id = "s6-codex";
        let (manager, mut events) = harness.manager();
        let mut ctx = harness.context(id);
        ctx.initial_prompt = Some("hold turn".to_string());
        manager.start(ctx).await.unwrap();
        let running = events
            .wait_for("codex running turn", |event| {
                is_status(event, "running") && event_data(event)["turnId"].is_string()
            })
            .await;
        let turn_id = event_data(&running)["turnId"].as_str().unwrap().to_string();
        assert!(manager.reserve_send(id).await.is_err());
        assert!(manager
            .send(
                id,
                "second prompt".to_string(),
                vec![],
                None,
                None,
                ApprovalReviewer::User,
            )
            .await
            .is_err());
        let steered = manager
            .steer(id, turn_id.clone(), "STEER_NOW".to_string(), vec![], None)
            .await
            .unwrap();
        assert_eq!(steered["turnId"].as_str(), Some(turn_id.as_str()));
        events
            .wait_for("steer user message", |event| {
                event.kind == SessionEventKind::UserMessage
                    && event.text.as_deref() == Some("STEER_NOW")
            })
            .await;
        events.wait_turn_completed().await;
        assert_eq!(
            captured_requests(&harness.capture, "turn/start")
                .await
                .len(),
            1,
            "steer must not start a concurrent turn"
        );
        let steers = captured_requests(&harness.capture, "turn/steer").await;
        assert_eq!(steers.len(), 1);
        assert_eq!(steers[0]["params"]["expectedTurnId"], turn_id.as_str());
        assert_eq!(codex_input_text(&steers[0]), "STEER_NOW");
        manager.stop(id).await.unwrap();
    }

    // ACP runtimes do not advertise mid-turn steer; a busy session rejects a
    // concurrent send and the daemon queue delivers messages in order.
    for kind in acp_runtimes() {
        let harness = Harness::new(kind, "hang_prompt");
        let id = format!("s6-{}", kind.as_str());
        let (manager, mut events) = harness.manager();
        let mut ctx = harness.context(&id);
        ctx.initial_prompt = Some("hold turn".to_string());
        manager.start(ctx).await.unwrap();
        events
            .wait_for("acp running turn", |event| {
                is_status(event, "running") && event_data(event)["turnId"].is_string()
            })
            .await;
        assert!(!kind.capabilities().mid_turn_steer);
        assert!(manager.reserve_send(&id).await.is_err());
        assert!(manager
            .send(
                &id,
                "second prompt".to_string(),
                vec![],
                None,
                None,
                ApprovalReviewer::User,
            )
            .await
            .is_err());
        tokio::fs::write(&harness.finish_file, b"go").await.unwrap();
        events.wait_turn_completed().await;
        manager
            .send(
                &id,
                "second prompt".to_string(),
                vec![],
                None,
                None,
                ApprovalReviewer::User,
            )
            .await
            .unwrap();
        events.wait_turn_completed().await;
        let prompts = captured_requests(&harness.capture, "session/prompt").await;
        assert_eq!(prompts.len(), 2, "{kind:?}: sequential prompts");
        assert!(acp_prompt_blocks(&prompts[0])
            .iter()
            .any(|block| block.contains("hold turn")));
        assert!(acp_prompt_blocks(&prompts[1])
            .iter()
            .any(|block| block.contains("second prompt")));
        manager.stop(&id).await.unwrap();
    }

    // Fake rejects steer and processes sequential sends in order.
    {
        let harness = Harness::new(RuntimeKind::Fake, "normal");
        let id = "s6-fake";
        let (manager, mut events) = harness.manager();
        let mut ctx = harness.context(id);
        ctx.initial_prompt = Some("first".to_string());
        manager.start(ctx).await.unwrap();
        events.wait_turn_completed().await;
        assert!(!RuntimeKind::Fake.capabilities().mid_turn_steer);
        assert!(manager
            .steer(id, "turn-1".to_string(), "STEER".to_string(), vec![], None,)
            .await
            .is_err());
        manager
            .send(
                id,
                "second".to_string(),
                vec![],
                None,
                None,
                ApprovalReviewer::User,
            )
            .await
            .unwrap();
        events.wait_turn_completed().await;
        let users: Vec<_> = events
            .seen
            .iter()
            .filter(|event| event.kind == SessionEventKind::UserMessage)
            .map(|event| event.text.clone().unwrap_or_default())
            .collect();
        assert_eq!(users, vec!["first".to_string(), "second".to_string()]);
        manager.stop(id).await.unwrap();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn scenario_07_long_output_and_late_events() {
    // Codex long output is bounded by the real event store, and late turn-1
    // completions do not clear the active turn-2 state.
    {
        let harness = Harness::new(RuntimeKind::Codex, "long_output");
        let id = "s7-codex-long";
        let (manager, mut events) = harness.manager();
        let mut ctx = harness.context(id);
        ctx.initial_prompt = Some("big".to_string());
        manager.start(ctx).await.unwrap();
        events.wait_turn_completed().await;
        let tool = events
            .seen
            .iter()
            .find(|event| event.kind == SessionEventKind::ToolCompleted)
            .expect("codex tool completed");
        assert!(tool.text.as_deref().unwrap_or("").len() > 64 * 1024);
        let mut row = session(
            RuntimeKind::Codex,
            SessionStatus::WaitingInput,
            Some("codex-thread-1"),
        );
        row.id = id.to_string();
        let stored = persist_and_read_back(&harness.root, &row, &events.seen).await;
        let stored_tool = stored
            .iter()
            .find(|event| event.kind == SessionEventKind::ToolCompleted)
            .expect("stored tool");
        assert!(stored_tool.text.as_deref().unwrap_or("").len() <= 64 * 1024);
        manager.stop(id).await.unwrap();

        let harness = Harness::new(RuntimeKind::Codex, "late_event");
        let id = "s7-codex-late";
        let (manager, mut events) = harness.manager();
        let mut ctx = harness.context(id);
        ctx.initial_prompt = Some("first".to_string());
        manager.start(ctx).await.unwrap();
        events.wait_turn_completed().await;
        manager
            .send(
                id,
                "second".to_string(),
                vec![],
                None,
                None,
                ApprovalReviewer::User,
            )
            .await
            .unwrap();
        events
            .wait_for("codex turn 2 started", |event| {
                event.kind == SessionEventKind::TurnStarted
                    && event
                        .data
                        .as_ref()
                        .and_then(|data| data.pointer("/turn/id"))
                        .and_then(|value| value.as_str())
                        == Some("turn-2")
            })
            .await;
        let anchor = manager.interruptible_turn(id).await;
        assert!(anchor.is_some(), "turn 2 should be interruptible");
        events
            .wait_for("late turn 1 completion", |event| {
                event.kind == SessionEventKind::TurnCompleted
                    && event
                        .data
                        .as_ref()
                        .and_then(|data| data.pointer("/turn/id"))
                        .and_then(|value| value.as_str())
                        == Some("turn-1")
            })
            .await;
        assert!(!events
            .seen
            .iter()
            .any(|event| event.text.as_deref() == Some("LATE_TURN_ONE")));
        assert_eq!(
            manager.interruptible_turn(id).await,
            anchor,
            "late completion must not clear the active turn"
        );
        assert!(
            manager.reserve_send(id).await.is_err(),
            "late completion must not admit a concurrent send"
        );
        tokio::fs::write(&harness.finish_file, b"go").await.unwrap();
        events
            .wait_for("turn 2 completed", |event| {
                event.kind == SessionEventKind::TurnCompleted
                    && event
                        .data
                        .as_ref()
                        .and_then(|data| data.pointer("/turn/id"))
                        .and_then(|value| value.as_str())
                        == Some("turn-2")
            })
            .await;
        assert!(manager.interruptible_turn(id).await.is_none());
        manager.stop(id).await.unwrap();
    }

    for kind in acp_runtimes() {
        let harness = Harness::new(kind, "long_output");
        let id = format!("s7-{}-long", kind.as_str());
        let (manager, mut events) = harness.manager();
        let mut ctx = harness.context(&id);
        ctx.initial_prompt = Some("big".to_string());
        manager.start(ctx).await.unwrap();
        events.wait_turn_completed().await;
        let tool = events
            .seen
            .iter()
            .find(|event| event.kind == SessionEventKind::ToolCompleted)
            .expect("acp tool completed");
        assert!(tool.text.as_deref().unwrap_or("").len() > 64 * 1024);
        let mut row = session(kind, SessionStatus::WaitingInput, Some("native-acp-1"));
        row.id = id.clone();
        let stored = persist_and_read_back(&harness.root, &row, &events.seen).await;
        let stored_tool = stored
            .iter()
            .find(|event| event.kind == SessionEventKind::ToolCompleted)
            .expect("stored tool");
        assert!(
            stored_tool.text.as_deref().unwrap_or("").len() <= 64 * 1024,
            "{kind:?}: tool text not bounded"
        );
        let raw_len = event_data(stored_tool)
            .get("rawOutput")
            .and_then(|value| value.as_str())
            .map(str::len)
            .unwrap_or(0);
        assert!(
            raw_len <= 64 * 1024,
            "{kind:?}: rawOutput not bounded: {raw_len}"
        );
        manager.stop(&id).await.unwrap();

        let harness = Harness::new(kind, "late_foreign");
        let id = format!("s7-{}-late", kind.as_str());
        let (manager, mut events) = harness.manager();
        let mut ctx = harness.context(&id);
        ctx.initial_prompt = Some("first".to_string());
        manager.start(ctx).await.unwrap();
        events.wait_turn_completed().await;
        manager
            .send(
                &id,
                "second".to_string(),
                vec![],
                None,
                None,
                ApprovalReviewer::User,
            )
            .await
            .unwrap();
        events
            .wait_for("acp turn 2 started", |event| {
                event.kind == SessionEventKind::TurnStarted
            })
            .await;
        assert!(manager.reserve_send(&id).await.is_err());
        tokio::fs::write(&harness.finish_file, b"go").await.unwrap();
        events.wait_turn_completed().await;
        events.drain();
        assert!(
            events.seen.iter().all(|event| {
                event
                    .text
                    .as_deref()
                    .is_none_or(|text| !text.contains("LATE_FOREIGN"))
            }),
            "{kind:?}: foreign session event leaked"
        );
        assert!(events.seen.iter().any(|event| {
            event.kind == SessionEventKind::AssistantMessage
                && event.text.as_deref() == Some("ok-2")
        }));
        manager.stop(&id).await.unwrap();
    }

    // Fake has no wire injection hook; verify sequential isolation and storage bounds.
    {
        let harness = Harness::new(RuntimeKind::Fake, "normal");
        let id = "s7-fake";
        let (manager, mut events) = harness.manager();
        let mut ctx = harness.context(id);
        ctx.initial_prompt = Some("first".to_string());
        manager.start(ctx).await.unwrap();
        events.wait_turn_completed().await;
        manager
            .send(
                id,
                "second".to_string(),
                vec![],
                None,
                None,
                ApprovalReviewer::User,
            )
            .await
            .unwrap();
        events.wait_turn_completed().await;
        events.drain();
        assert!(events.seen.iter().all(|event| event.session_id == id));
        assert!(events.seen.iter().all(|event| {
            event
                .text
                .as_deref()
                .is_none_or(|text| !text.contains("LATE"))
        }));
        let mut row = session(RuntimeKind::Fake, SessionStatus::WaitingInput, None);
        row.id = id.to_string();
        let stored = persist_and_read_back(&harness.root, &row, &events.seen).await;
        for event in stored.iter().filter(|event| {
            matches!(
                event.kind,
                SessionEventKind::ToolCompleted | SessionEventKind::ToolOutputDelta
            )
        }) {
            assert!(event.text.as_deref().unwrap_or("").len() <= 64 * 1024);
        }
        manager.stop(id).await.unwrap();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn scenario_08_lifecycle_cleanup_and_startup_cancel() {
    for kind in RuntimeKind::ALL
        .into_iter()
        .filter(|kind| *kind != RuntimeKind::Fake)
    {
        // Cancelling an unready Starting session reaps its process immediately.
        let harness = Harness::new(kind, "hang_init");
        let id = format!("s8-{}-cancel", kind.as_str());
        let (manager, _events) = harness.manager();
        let mut ctx = harness.context(&id);
        ctx.initial_prompt = Some("start".to_string());
        manager.start(ctx).await.unwrap();
        let pid = read_pid(&harness.pid_file).await;
        assert!(manager.is_running(&id).await, "{kind:?}");
        assert!(!manager.is_ready(&id).await, "{kind:?}");
        manager.stop(&id).await.unwrap();
        assert!(!manager.is_running(&id).await, "{kind:?}");
        assert!(!manager.live_session_ids().await.contains(&id), "{kind:?}");
        assert!(
            wait_pid_gone(pid).await,
            "{kind:?}: cancelled startup left a runtime process behind"
        );

        // A one-shot turn that never becomes ready times out and reaps the process.
        let harness = Harness::new(kind, "hang_init");
        let id = format!("s8-{}-timeout", kind.as_str());
        let (manager, _events) = harness.manager();
        let mut ctx = harness.context(&id);
        ctx.initial_prompt = Some("review".to_string());
        let result = manager.run_oneshot(ctx, Duration::from_millis(1000)).await;
        assert!(
            result.is_err(),
            "{kind:?}: unready one-shot should time out"
        );
        let pid = read_pid(&harness.pid_file).await;
        assert!(
            wait_pid_gone(pid).await,
            "{kind:?}: timed-out one-shot left a runtime process behind"
        );

        // Stopping an idle WaitingInput session is clean and fabricates no interrupt.
        let harness = Harness::new(kind, "normal");
        let id = format!("s8-{}-idle", kind.as_str());
        let (manager, mut events) = harness.manager();
        let mut ctx = harness.context(&id);
        ctx.send_initial_prompt = false;
        manager.start(ctx).await.unwrap();
        events.wait_status("waiting_input").await;
        manager.stop(&id).await.unwrap();
        events.drain();
        assert!(!manager.is_running(&id).await);
        assert!(events
            .seen
            .iter()
            .all(|event| !is_status(event, "interrupted")));
    }

    // Fake has no runtime process; one-shot works and stop is clean.
    {
        let harness = Harness::new(RuntimeKind::Fake, "normal");
        let id = "s8-fake";
        let (manager, mut events) = harness.manager();
        let mut ctx = harness.context(id);
        ctx.initial_prompt = Some("review".to_string());
        let reply = manager
            .run_oneshot(ctx, Duration::from_secs(2))
            .await
            .unwrap();
        assert!(!reply.trim().is_empty());
        let mut ctx = harness.context(id);
        ctx.send_initial_prompt = false;
        manager.start(ctx).await.unwrap();
        events.wait_status("waiting_input").await;
        manager.stop(id).await.unwrap();
        events.drain();
        assert!(!manager.is_running(id).await);
        assert!(events
            .seen
            .iter()
            .all(|event| !is_status(event, "interrupted")));
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn scenario_09_acp_streaming_and_interrupt() {
    for kind in acp_runtimes() {
        // Streamed chunks surface before turn completion and the final
        // assistant message joins the same turn.
        let harness = Harness::new(kind, "stream_hold");
        let id = format!("s9-{}-stream", kind.as_str());
        let (manager, mut events) = harness.manager();
        let mut ctx = harness.context(&id);
        ctx.initial_prompt = Some("stream it".to_string());
        manager.start(ctx).await.unwrap();
        let delta = events
            .wait_for("acp streamed delta", |event| {
                event.kind == SessionEventKind::AssistantDelta
                    && event.text.as_deref() == Some("part-one")
            })
            .await;
        assert_eq!(delta.session_id, id);
        assert!(
            events
                .seen
                .iter()
                .all(|event| event.kind != SessionEventKind::TurnCompleted),
            "{kind:?}: streamed delta must arrive before the turn completes"
        );
        assert!(
            manager.interruptible_turn(&id).await.is_some(),
            "{kind:?}: streamed turn should be interruptible"
        );
        tokio::fs::write(&harness.finish_file, b"go").await.unwrap();
        let completed = events.wait_turn_completed().await;
        assert_eq!(
            completed.status.as_deref(),
            Some("end_turn"),
            "{kind:?}: ACP end_turn maps to the native stop reason"
        );
        events.wait_status("waiting_input").await;
        let assistant = events
            .seen
            .iter()
            .find(|event| event.kind == SessionEventKind::AssistantMessage)
            .expect("acp assistant message");
        assert_eq!(
            assistant.text.as_deref(),
            Some("part-one-part-two"),
            "{kind:?}: streamed chunks must accumulate into one assistant message"
        );
        manager.stop(&id).await.unwrap();

        // Interrupt a held turn: session/cancel resolves the prompt as
        // cancelled, expires pending state, and the session accepts a follow-up.
        let harness = Harness::new(kind, "cancel_hold");
        let id = format!("s9-{}-interrupt", kind.as_str());
        let (manager, mut events) = harness.manager();
        let mut ctx = harness.context(&id);
        ctx.initial_prompt = Some("interrupt me".to_string());
        manager.start(ctx).await.unwrap();
        events
            .wait_for("acp running turn", |event| {
                is_status(event, "running") && event_data(event)["turnId"].is_string()
            })
            .await;
        events
            .wait_for("acp held delta", |event| {
                event.kind == SessionEventKind::AssistantDelta
                    && event.text.as_deref() == Some("streaming")
            })
            .await;
        let anchor = manager
            .interruptible_turn(&id)
            .await
            .expect("held ACP turn should be interruptible");
        manager.interrupt(&id, Some(anchor)).await.unwrap();
        let cancelled = events.wait_turn_completed().await;
        assert_eq!(cancelled.status.as_deref(), Some("cancelled"), "{kind:?}");
        events.wait_status("interrupted").await;
        assert!(manager.interruptible_turn(&id).await.is_none(), "{kind:?}");
        let cancels = captured_requests(&harness.capture, "session/cancel").await;
        assert_eq!(
            cancels.len(),
            1,
            "{kind:?}: interrupt must send session/cancel"
        );
        assert_eq!(cancels[0]["params"]["sessionId"], "native-acp-1");
        manager
            .send(
                &id,
                "after interrupt".to_string(),
                vec![],
                None,
                None,
                ApprovalReviewer::User,
            )
            .await
            .unwrap();
        let follow_up = events.wait_turn_completed().await;
        assert_eq!(
            follow_up.status.as_deref(),
            Some("end_turn"),
            "{kind:?}: follow-up after interrupt must end with end_turn"
        );
        events.wait_status("waiting_input").await;
        let prompts = captured_requests(&harness.capture, "session/prompt").await;
        assert_eq!(prompts.len(), 2, "{kind:?}: follow-up after interrupt");
        assert!(acp_prompt_blocks(&prompts[1])
            .iter()
            .any(|block| block.contains("after interrupt")));
        assert!(events.seen.iter().any(|event| {
            event.kind == SessionEventKind::AssistantMessage
                && event.text.as_deref() == Some("ok-2")
        }));
        manager.stop(&id).await.unwrap();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn scenario_10_claude_launch_contract() {
    let harness = Harness::new(RuntimeKind::Claude, "normal");
    let id = "s10-claude-launch";
    let (manager, mut events) = harness.manager();
    let mut ctx = harness.context(id);
    let source = harness.home.join("configured");
    std::fs::create_dir_all(source.join("skills/allowed")).unwrap();
    std::fs::write(source.join("skills/allowed/SKILL.md"), "approved").unwrap();
    ctx.runtime_env
        .insert("CLAUDE_CONFIG_DIR".into(), source.display().to_string());
    ctx.agent.skills = vec!["allowed".into()];
    ctx.agent.skill_isolation = true;
    ctx.agent.permissions.can_run_commands = false;
    ctx.initial_prompt = Some("launch contract".to_string());
    manager.start(ctx).await.unwrap();
    events.wait_turn_completed().await;
    events.wait_status("waiting_input").await;

    let args = tokio::fs::read_to_string(&harness.args_file)
        .await
        .unwrap_or_default();
    assert!(
        args.lines().any(|line| {
            line.split_whitespace()
                .any(|arg| arg == "--hide-claude-auth")
        }),
        "Claude ACP launch must hide interactive auth: {args}"
    );
    let env = tokio::fs::read_to_string(&harness.env_file)
        .await
        .unwrap_or_default();
    assert!(
        env.lines()
            .any(|line| line == "CLAUDE_AGENT_ACP_PROTOCOL=v1"),
        "Claude ACP must stay on ACP v1: {env}"
    );
    let requests = captured_requests(&harness.capture, "session/new").await;
    let options = &requests[0]["params"]["_meta"]["claudeCode"]["options"];
    assert_eq!(options["settingSources"], serde_json::json!(["user"]));
    assert_eq!(options["strictMcpConfig"], true);
    assert!(options.get("allowDangerouslySkipPermissions").is_none());
    let config_dir = env
        .lines()
        .find_map(|line| line.strip_prefix("CLAUDE_CONFIG_DIR="))
        .expect("Claude config dir must be recorded");
    assert!(
        std::path::Path::new(config_dir).starts_with(&harness.home),
        "isolated Claude config must stay under Agenta home: {config_dir}"
    );
    assert_eq!(
        std::fs::read_to_string(std::path::Path::new(config_dir).join("skills/allowed/SKILL.md"))
            .unwrap(),
        "approved"
    );
    assert!(
        config_dir.contains(id),
        "isolated Claude config must belong to the session: {config_dir}"
    );
    let prompts = captured_requests(&harness.capture, "session/prompt").await;
    assert_eq!(prompts.len(), 1);
    assert!(acp_prompt_blocks(&prompts[0])
        .iter()
        .any(|block| block.contains("launch contract")));
    manager.stop(id).await.unwrap();
}

#[test]
fn interaction_capabilities_are_independent() {
    use RuntimeKind::*;
    for (runtime, expected) in [
        (Codex, [true, true, false, true, true]),
        (Antigravity, [true, false, true, true, false]),
        (Claude, [true, false, false, true, false]),
        (Dsh, [false, false, false, true, false]),
        (Fake, [false; 5]),
    ] {
        let c = runtime.capabilities();
        assert_eq!([c.native_blocking_question, c.native_async_question, c.native_schedule,
            c.supports_elicitation, c.supports_long_mcp_tool_timeout], expected, "{runtime:?}");
    }
}


#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn scenario_11_native_question_and_elicitation_matrix() {
    {
        let harness = Harness::new(RuntimeKind::Codex, "question");
        let id = "s11-codex-question";
        let (manager, mut events) = harness.manager();
        let mut ctx = harness.context(id);
        ctx.initial_prompt = Some("ask".to_string());
        manager.start(ctx).await.unwrap();
        let requested = events.wait_kind(SessionEventKind::QuestionRequested).await;
        assert_eq!(event_data(&requested)["delivery"], "rpc");
        let request_id = event_data(&requested)["requestId"]
            .as_str()
            .unwrap()
            .to_string();
        let mut answers = BTreeMap::new();
        answers.insert("q1".to_string(), vec!["Canary".to_string()]);
        manager
            .answer_question(id, request_id.clone(), answers)
            .await
            .unwrap();
        let resolved = events.wait_kind(SessionEventKind::QuestionResolved).await;
        assert_eq!(
            event_data(&resolved)["requestId"].as_str(),
            Some(request_id.as_str())
        );
        assert_eq!(event_data(&resolved)["outcome"], "answered");
        assert_eq!(event_data(&resolved)["answer"], "Canary");
        events.wait_turn_completed().await;
        let lines = captured_lines(&harness.capture).await;
        assert!(lines.iter().any(|value| {
            value["id"] == "q-1" && value["result"]["answers"]["q1"]["answers"][0] == "Canary"
        }));
        assert_all_interactions_resolved(&events.seen, "codex question answered");
        manager.stop(id).await.unwrap();
    }
    {
        let harness = Harness::new(RuntimeKind::Antigravity, "antigravity_question");
        let id = "s11-antigravity-question";
        let (manager, mut events) = harness.manager();
        let mut ctx = harness.context(id);
        ctx.initial_prompt = Some("ask".to_string());
        manager.start(ctx).await.unwrap();
        let requested = events.wait_kind(SessionEventKind::QuestionRequested).await;
        assert_eq!(event_data(&requested)["delivery"], "prompt");
        let request_id = event_data(&requested)["requestId"]
            .as_str()
            .unwrap()
            .to_string();
        // This question is answered with a new prompt. Its tool update
        // precedes the response to the original session/prompt.
        let question_turn = events.wait_turn_completed().await;
        assert_eq!(event_data(&question_turn)["waitingQuestion"], true);
        assert_eq!(question_turn.status.as_deref(), Some("end_turn"));
        let mut answers = BTreeMap::new();
        answers.insert("q1".to_string(), vec!["Option 1".to_string()]);
        manager
            .answer_question(id, request_id.clone(), answers)
            .await
            .unwrap();
        let resolved = events.wait_kind(SessionEventKind::QuestionResolved).await;
        assert_eq!(
            event_data(&resolved)["requestId"].as_str(),
            Some(request_id.as_str())
        );
        assert_eq!(event_data(&resolved)["outcome"], "answered");
        events.wait_turn_completed().await;
        let prompts = captured_requests(&harness.capture, "session/prompt").await;
        assert_eq!(prompts.len(), 2);
        assert!(acp_prompt_blocks(&prompts[1])
            .iter()
            .any(|block| block.contains("Option 1")));
        assert_all_interactions_resolved(&events.seen, "antigravity question answered");
        manager.stop(id).await.unwrap();
    }
    // Agentad's rpc::tests::resume::native_questions exercises the policy
    // above this adapter (free reply, dismiss, steer races and next turn).
    let harness = Harness::new(RuntimeKind::Codex, "async");
    let id = "s11-async";
    let (manager, mut events) = harness.manager();
    let mut ctx = harness.context(id);
    ctx.initial_prompt = Some("ask".into());
    manager.start(ctx).await.unwrap();
    let question = events.wait_kind(SessionEventKind::QuestionRequested).await;
    assert_eq!(event_data(&question)["blocking"], false);
    assert_eq!(event_data(&question)["delivery"], "steer_or_message");
    assert_eq!(event_data(&question)["requestId"], "f");
    manager
        .steer(id, "turn-1".into(), "one".into(), vec![], None)
        .await
        .unwrap();
    events.wait_turn_completed().await;
    events.wait_status("waiting_input").await;
    manager
        .send(
            id,
            "follow up".into(),
            vec![],
            None,
            None,
            ApprovalReviewer::User,
        )
        .await
        .unwrap();
    events.wait_turn_completed().await;
    manager.stop(id).await.unwrap();

    let profile = agenta_runtime::manager::McpToolProfile::for_session(
        false,
        true,
        RuntimeKind::Dsh.capabilities(),
    );
    assert!(!profile.native_blocking_question && !profile.native_async_question);
    assert!(profile.shows_tool("ask_user"));
    exercise_form(RuntimeKind::Claude, false).await;
}

async fn exercise_form(kind: RuntimeKind, skip: bool) {
    let harness = Harness::new(kind, if skip { "drift" } else { "form" });
    let id = format!("form-{}-{skip}", kind.as_str());
    let (manager, mut events) = harness.manager();
    let mut ctx = harness.context(&id);
    ctx.initial_prompt = Some("ask".into());
    manager.start(ctx).await.unwrap();
    let content =
        serde_json::json!({"question_0":"one","question_1":["two"],"question_1_custom":"Other!"});
    let decision = if skip { "decline" } else { "accept" };
    let supported = kind.capabilities().supports_elicitation;
    if supported {
        let event = events.wait_kind(SessionEventKind::ApprovalRequested).await;
        let data = event_data(&event);
        assert_eq!(data["kind"], "elicitation");
        assert!(data["elicitation"].to_string().contains("First choice"));
        manager
            .approve(
                &id,
                "700".into(),
                decision.into(),
                (!skip).then_some(content.clone()),
            )
            .await
            .unwrap();
    }
    events.wait_turn_completed().await;
    let lines = captured_lines(&harness.capture).await;
    let init = lines
        .iter()
        .find(|line| line["method"] == "initialize")
        .unwrap();
    let advertised = &init["params"]["clientCapabilities"]["elicitation"];

    let response = lines.iter().find(|line| line["id"] == "700").unwrap();
    if supported {
        assert!(advertised["form"].is_object() && advertised["url"].is_object());
        assert_eq!(response["result"]["action"], decision);
        if !skip {
            assert_eq!(response["result"]["content"], content);
        }
    } else {
        assert!(advertised.is_null());
        assert_eq!(response["error"]["code"], -32601);
        assert!(!events
            .seen
            .iter()
            .any(|e| e.kind == SessionEventKind::ApprovalRequested));
    }
    if skip {
        assert!(lines
            .iter()
            .any(|line| line["id"] == "future" && line["error"]["code"] == -32601));
    }
    manager.stop(&id).await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn scenario_12_handshake_conservation_and_drift_radar() {
    use agenta_protocol::ProtocolDriftCategory::*;
    use agenta_runtime::protocol_drift::{clear, snapshot};
    for kind in acp_runtimes() {
        // A distinct symbol namespace avoids interference with other tests.
        clear(kind);
        exercise_form(kind, true).await;
        let records = snapshot(kind);
        let hits = records
            .iter()
            .filter(|r| r.symbol == "acp.sessionUpdate.futureStatus")
            .collect::<Vec<_>>();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].category, UnhandledSessionUpdate);
        assert_eq!(hits[0].count, 5);
        assert!(records
            .iter()
            .any(|r| r.category == UnsupportedServerRequest
                && r.symbol == "acp.serverRequest.future/request"));
        assert!(!records
            .iter()
            .any(|r| r.symbol.contains("session_info_update")));
    }
    let kind = RuntimeKind::Codex;
    clear(kind);
    let harness = Harness::new(kind, "drift");
    let (manager, mut events) = harness.manager();
    let mut ctx = harness.context("s12");
    ctx.initial_prompt = Some("exercise".into());
    manager.start(ctx).await.unwrap();
    events.wait_turn_completed().await;
    assert!(events
        .seen
        .iter()
        .any(|e| e.kind == SessionEventKind::AssistantMessage
            && e.text.as_deref() == Some("Still responding")));
    assert!(!events
        .seen
        .iter()
        .any(|e| e.kind == SessionEventKind::Error));
    let records = snapshot(kind);
    for (category, symbol, count) in [
        (UnknownItemField, "codex.item.agentMessage.quickActions", 5),
        (UnknownItemType, "codex.item.futureWidget", 1),
        (
            UnhandledNotification,
            "codex.notification.future/notification",
            1,
        ),
        (
            UnsupportedServerRequest,
            "codex.serverRequest.future/request",
            1,
        ),
    ] {
        let record = records.iter().find(|r| r.symbol == symbol).unwrap();
        assert_eq!((record.category, record.count), (category, count));
    }
    assert!(!records
        .iter()
        .any(|r| ["memoryCitation", "moderation", "unused", "mirror"]
            .iter()
            .any(|s| r.symbol.contains(s))));
    clear(kind);
    assert!(snapshot(kind).is_empty());
    manager.stop("s12").await.unwrap();
}
