use super::*;
use crate::ContextNotes;

fn provider() -> AcpLaunch {
    let script = r#"
import json, os, sys, xml.etree.ElementTree as ET

def send(**fields):
    print(json.dumps(fields), flush=True)

def fail(prompt, message):
    send(id=prompt, error={"code": -32603, "message": message})

def reply(text):
    send(method="session/update", params={"sessionId": "native", "update": {
        "sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": text}}})

expected_retry = None
receipt_attempts = {}
pending = False
for line in sys.stdin:
    request = json.loads(line)
    method, rid = request.get("method"), request.get("id")
    if method == "initialize":
        send(id=rid, result={"protocolVersion": 1, "agentCapabilities": {"loadSession": True}})
    elif method in ("session/new", "session/load"):
        send(id=rid, result={"sessionId": "native"})
    elif method == "session/close":
        break
    elif method == "session/cancel":
        assert pending
        fail(prompt, "connection reset")
    elif rid == 900:
        assert request["result"]["outcome"] == {"outcome": "cancelled"}
        pending = False
    elif method == "session/prompt":
        assert not pending
        params = request["params"]
        text = params["prompt"][0]["text"]
        if expected_retry is not None:
            assert params == expected_retry
            expected_retry = None
        elif "ACK_AFTER_WARNING" in text:
            prompt = params["prompt"][1]["text"]
            if "network-warning" in prompt:
                reply("⚠ There was a network issue connecting to the server, please try again.")
            elif "model-warning" in prompt:
                reply("⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M537: model not found")
            else:
                assert "resend" in prompt
                reply("ok")
            send(id=rid, result={"stopReason":"end_turn"})
            continue
        elif text.startswith("<agenta_context>"):
            assert len(params["prompt"]) == 2
            root = ET.fromstring(text)
            assert [(e.tag, e.get("kind"), e.text.strip()) for e in root] == [
                ("agenta_group", "group", "Group rules"),
                ("agenta_history", "background", "Saved history")]
            assert params["prompt"][1] == {"type": "text", "text": "<user_message>\nretry\n</user_message>"}
            expected_retry = params
            fail(rid, "503 Service Unavailable")
            continue
        elif text == "partial":
            reply("partial output")
            fail(rid, "connection reset")
            continue
        elif text == "eof":
            os.close(1)
            continue
        elif text == "exhaust":
            fail(rid, "503 Service Unavailable")
            continue
        elif text.startswith("receipt-"):
            attempt = receipt_attempts.get(text, 0) + 1
            receipt_attempts[text] = attempt
            if text == "receipt-exhaust" or attempt == 1:
                fail(rid, "503 Service Unavailable")
            elif text == "receipt-retry-activity":
                reply("recovered")
                send(id=rid, result={"stopReason": "end_turn"})
            elif text == "receipt-retry-result":
                send(id=rid, result={"stopReason": "end_turn"})
            else:
                raise AssertionError(text)
            continue
        elif text == "reject":
            fail(rid, "invalid params")
            continue
        elif text in ("interrupt", "orphan"):
            pending, prompt = True, rid
            send(id=900, method="session/request_permission", params={
                "sessionId": "native", "toolCall": {"toolCallId": "step", "kind": "execute"},
                "options": [{"optionId": "yes", "kind": "allow_once", "name": "Allow"}]})
            if text == "orphan":
                fail(rid, "invalid params")
            continue
        elif text == "limit":
            send(id=rid, result={"stopReason": "max_tokens"})
            continue
        else:
            assert text == "next" or "接着中断处继续" in text
        reply("ok")
        send(id=rid, result={"stopReason": "end_turn"})
    else:
        raise AssertionError(method)
"#;
    AcpLaunch {
        unset_env: &[],
        program: "python3".into(),
        args: vec![
            "-I".into(),
            "-S".into(),
            "-u".into(),
            "-c".into(),
            script.into(),
        ],
        env: vec![],
        label: "ACP turn fixture".into(),
    }
}

async fn exercise(mut ctx: RuntimeContext, prompts: &[&str]) -> Result<Vec<Vec<SessionEvent>>> {
    ctx.send_initial_prompt = false;
    let (commands, rx) = mpsc::channel(4);
    let (sink, mut events) = crate::lifecycle::test_channel();
    let task = tokio::spawn(run(ctx, rx, sink.clone(), provider()));
    tokio::time::timeout(Duration::from_secs(5), async {
        while events.recv().await.unwrap().status.as_deref() != Some("waiting_input") {}
        let mut turns = Vec::new();
        for &text in prompts {
            assert!(sink.reserve_send());
            commands
                .send(RuntimeCommand::Send {
                    text: text.into(),
                    attachments: vec![],
                    codex_options: None,
                    queue_id: None,
                    approval_reviewer: Default::default(),
                    event_data: None,
                    context_notes: None,
                })
                .await?;
            let mut turn = Vec::new();
            loop {
                let event = events.recv().await.unwrap();
                if event.kind == SessionEventKind::ApprovalRequested && text == "interrupt" {
                    commands
                        .send(RuntimeCommand::Interrupt {
                            expected_anchor: None,
                        })
                        .await?;
                }
                let done = event.kind == SessionEventKind::Status
                    && matches!(
                        event.status.as_deref(),
                        Some("waiting_input" | "failed" | "interrupted")
                    );
                turn.push(event);
                if done {
                    break;
                }
            }
            turns.push(turn);
        }
        commands.send(RuntimeCommand::Stop).await?;
        task.await??;
        Ok(turns)
    })
    .await?
}

fn check_turn<'a>(events: &'a [SessionEvent], text: &str, outcome: &str, status: &str) -> &'a str {
    use SessionEventKind::*;
    let only = |kind| {
        let mut found = events.iter().filter(|event| event.kind == kind);
        let event = found.next().unwrap();
        assert!(found.next().is_none(), "duplicate {kind:?}");
        event
    };
    assert_eq!(only(UserMessage).text.as_deref(), Some(text));
    let id = only(TurnStarted).data.as_ref().unwrap()["turn"]["id"]
        .as_str()
        .unwrap();
    let done = only(TurnCompleted);
    assert_eq!(done.data.as_ref().unwrap()["turn"]["id"], id);
    assert_eq!(done.status.as_deref(), Some(outcome));
    assert_eq!(events.last().unwrap().status.as_deref(), Some(status));
    for event in events {
        if event.kind == Error || event.status.as_deref() == Some("running") {
            assert_eq!(event.data.as_ref().unwrap()["turnId"], id);
        }
    }
    id
}

#[tokio::test]
async fn retry_keeps_enriched_payload_and_turn_id_until_native_reattach() -> Result<()> {
    for runtime in [RuntimeKind::Dsh, RuntimeKind::Antigravity] {
        let mut ctx = composer_context(std::env::temp_dir());
        ctx.agent.runtime = runtime;
        let mut notes = ContextNotes::default();
        notes.push_untrusted("agenta_group", "Group rules");
        ctx.context_notes = Some(notes);
        ctx.history_context = Some("Saved history".into());
        let initial = exercise(ctx.clone(), &["retry", "next"]).await?;
        let id = check_turn(&initial[0], "retry", "end_turn", "waiting_input");
        assert!(initial[0].iter().any(|e| e.kind == SessionEventKind::Error));
        assert_ne!(
            id,
            check_turn(&initial[1], "next", "end_turn", "waiting_input")
        );

        ctx.resume_session_id = Some("native".into());
        // Daemon found matching receipts, so attach without a fresh delta.
        ctx.context_notes = None;
        let loaded = exercise(ctx, &["partial"]).await?;
        assert_ne!(
            id,
            check_turn(&loaded[0], "partial", "end_turn", "waiting_input")
        );
    }
    Ok(())
}

#[tokio::test]
async fn rejected_exhausted_and_truncated_prompts_are_terminal_failures() -> Result<()> {
    let ctx = composer_context(std::env::temp_dir());
    let turns = exercise(ctx, &["reject", "exhaust", "limit"]).await?;
    for (events, text, retries) in [
        (&turns[0], "reject", 0),
        (&turns[1], "exhaust", ACP_MAX_PROMPT_RETRIES),
    ] {
        check_turn(events, text, "failed", "failed");
        let errors: Vec<_> = events
            .iter()
            .filter(|e| e.kind == SessionEventKind::Error)
            .collect();
        assert_eq!(errors.len(), usize::from(retries) + 1);
        for (i, error) in errors.iter().enumerate() {
            assert_eq!(
                error.data.as_ref().unwrap()["willRetry"],
                i < usize::from(retries)
            );
        }
    }
    check_turn(&turns[2], "limit", "failed", "failed");
    let end = turns[2]
        .iter()
        .find(|e| e.kind == SessionEventKind::TurnCompleted)
        .unwrap();
    assert_eq!(end.data.as_ref().unwrap()["stopReason"], "max_tokens");
    Ok(())
}

#[tokio::test]
async fn transient_retry_waits_for_activity_or_success_before_confirming_question_receipt() -> Result<()> {
    let mut ctx = composer_context(std::env::temp_dir());
    ctx.send_initial_prompt = false;
    ctx.context_notes = None;
    ctx.history_context = None;
    let (commands, rx) = mpsc::channel(4);
    let (sink, mut events) = crate::lifecycle::test_channel();
    let task = tokio::spawn(run(ctx, rx, sink.clone(), provider()));

    tokio::time::timeout(Duration::from_secs(5), async {
        while events.recv().await.unwrap().status.as_deref() != Some("waiting_input") {}
        for text in ["receipt-retry-activity", "receipt-retry-result"] {
            let receipt_id = format!("{text}-receipt");
            let mut receipt = sink.expect_delivery(receipt_id.clone());
            assert!(sink.reserve_send());
            commands
                .send(RuntimeCommand::Send {
                    text: text.into(),
                    attachments: vec![],
                    codex_options: None,
                    queue_id: None,
                    approval_reviewer: Default::default(),
                    event_data: Some(json!({
                        "questionAnswer": {
                            "actionId": text,
                            "question": "Color?",
                            "answer": "blue",
                        },
                        "questionReceipt": receipt_id,
                    })),
                    context_notes: None,
                })
                .await?;
            let mut turn = Vec::new();
            loop {
                let event = events.recv().await.unwrap();
                let done = event.kind == SessionEventKind::Status
                    && event.status.as_deref() == Some("waiting_input");
                turn.push(event);
                if done {
                    break;
                }
            }
            let retry_index = turn
                .iter()
                .position(|event| {
                    event.kind == SessionEventKind::Error
                        && event
                            .data
                            .as_ref()
                            .is_some_and(|data| data["willRetry"] == true)
                })
                .expect("transient retry error");
            let users: Vec<_> = turn
                .iter()
                .filter(|event| event.kind == SessionEventKind::UserMessage)
                .collect();
            assert_eq!(users.len(), 1);
            let user_index = turn
                .iter()
                .position(|event| event.kind == SessionEventKind::UserMessage)
                .unwrap();
            assert!(
                user_index > retry_index,
                "receipt must wait for retry activity or success, not retry scheduling"
            );
            let data = users[0].data.as_ref().unwrap();
            assert_eq!(data["questionReceipt"], receipt_id.as_str());
            assert_eq!(data["questionAnswer"]["actionId"], text);
            assert_eq!(receipt.try_recv().unwrap(), Ok(()));
        }
        commands.send(RuntimeCommand::Stop).await?;
        task.await??;
        Ok(())
    })
    .await??;
    Ok(())
}

#[tokio::test]
async fn exhausted_transient_retries_never_confirm_question_receipt() -> Result<()> {
    let mut ctx = composer_context(std::env::temp_dir());
    ctx.send_initial_prompt = false;
    ctx.context_notes = None;
    ctx.history_context = None;
    let (commands, rx) = mpsc::channel(4);
    let (sink, mut events) = crate::lifecycle::test_channel();
    let task = tokio::spawn(run(ctx, rx, sink.clone(), provider()));

    tokio::time::timeout(Duration::from_secs(5), async {
        while events.recv().await.unwrap().status.as_deref() != Some("waiting_input") {}
        let mut receipt = sink.expect_delivery("receipt-exhaust".into());
        assert!(sink.reserve_send());
        commands
            .send(RuntimeCommand::Send {
                text: "receipt-exhaust".into(),
                attachments: vec![],
                codex_options: None,
                queue_id: None,
                approval_reviewer: Default::default(),
                event_data: Some(json!({
                    "questionAnswer": {
                        "actionId": "exhaust-question",
                        "question": "Color?",
                        "answer": "blue",
                    },
                    "questionReceipt": "receipt-exhaust",
                })),
                context_notes: None,
            })
            .await?;
        let mut turn = Vec::new();
        loop {
            let event = events.recv().await.unwrap();
            let done = event.kind == SessionEventKind::Status
                && event.status.as_deref() == Some("waiting_input");
            turn.push(event);
            if done {
                break;
            }
        }
        assert!(!turn.iter().any(|event| matches!(
            event.kind,
            SessionEventKind::UserMessage | SessionEventKind::TurnStarted
        )));
        let errors: Vec<_> = turn
            .iter()
            .filter(|event| event.kind == SessionEventKind::Error)
            .collect();
        assert_eq!(errors.len(), usize::from(ACP_MAX_PROMPT_RETRIES) + 1);
        for (i, error) in errors.iter().enumerate() {
            assert_eq!(
                error.data.as_ref().unwrap()["willRetry"],
                i < usize::from(ACP_MAX_PROMPT_RETRIES)
            );
        }
        if let Ok(result) = receipt.try_recv() {
            assert!(
                result.is_err(),
                "terminal failure must reject the question receipt instead of confirming it"
            );
        }
        commands.send(RuntimeCommand::Stop).await?;
        task.await??;
        Ok(())
    })
    .await??;
    Ok(())
}

#[tokio::test]
async fn terminated_turn_releases_permissions_and_cancel_never_retries() -> Result<()> {
    let ctx = composer_context(std::env::temp_dir());
    let turns = exercise(ctx, &["interrupt", "orphan", "next"]).await?;
    check_turn(&turns[0], "interrupt", "cancelled", "interrupted");
    assert!(!turns[0].iter().any(|e| e.kind == SessionEventKind::Error));
    check_turn(&turns[1], "orphan", "failed", "failed");
    for events in &turns[..2] {
        assert!(events
            .iter()
            .any(|event| event.kind == SessionEventKind::ApprovalResolved
                && event.status.as_deref() == Some("cancelled")));
    }
    check_turn(&turns[2], "next", "end_turn", "waiting_input");
    Ok(())
}

#[tokio::test]
async fn provider_eof_completes_the_active_initial_turn_once() -> Result<()> {
    let mut ctx = composer_context(std::env::temp_dir());
    ctx.initial_prompt = Some("eof".into());
    let (_commands, rx) = mpsc::channel(1);
    let (sink, mut events) = crate::lifecycle::test_channel();
    let result =
        tokio::time::timeout(Duration::from_secs(5), run(ctx, rx, sink, provider())).await?;
    assert!(result.is_err());
    let mut started = None;
    let mut finished = 0;
    while let Some(event) = events.recv().await {
        match event.kind {
            SessionEventKind::TurnStarted => {
                started = Some(event.data.unwrap()["turn"]["id"].clone())
            }
            SessionEventKind::TurnCompleted => {
                assert_eq!(event.status.as_deref(), Some("failed"));
                assert_eq!(Some(&event.data.unwrap()["turn"]["id"]), started.as_ref());
                finished += 1;
            }
            _ => {}
        }
    }
    assert_eq!(finished, 1);
    Ok(())
}

#[tokio::test]
async fn slash_defers_group_update_without_polluting_user_events() -> Result<()> {
    let prompt_log = std::env::temp_dir().join(format!("agenta-acp-send-notes-{}.jsonl", uuid::Uuid::new_v4()));
    let mut launch = AcpLaunch::shell(
        "ACP send context_notes fixture",
        r#"
while IFS= read -r request; do
    id=${request#*'"id":'}
    id=${id%%,*}
    case "$request" in
        *'"method":"initialize"'*)
            printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentCapabilities":{}}}\n' "$id"
            ;;
        *'"method":"session/new"'*)
            printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"native"}}\n' "$id"
            ;;
        *'"method":"session/prompt"'*)
            printf '%s\n' "$request" >> "$AGENTA_PROMPT_LOG"
            printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"native","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Got group update"}}}}\n'
            printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$id"
            ;;
        *'"method":"session/close"'*) exit 0 ;;
        *) exit 1 ;;
    esac
done
"#,
    );
    launch.env.push((
        "AGENTA_PROMPT_LOG".into(),
        prompt_log.to_string_lossy().into_owned(),
    ));
    let mut ctx = composer_context(std::env::temp_dir());
    ctx.send_initial_prompt = false;
    let mut initial = ContextNotes::default();
    initial.push_untrusted("agenta_group", "Outdated team");
    ctx.context_notes = Some(initial);
    let (cmd_tx, cmd_rx) = mpsc::channel(4);
    let (sink, mut events) = crate::lifecycle::test_channel();
    let task = tokio::spawn(run(ctx, cmd_rx, sink.clone(), launch));

    tokio::time::timeout(Duration::from_secs(5), async {
        while events.recv().await.unwrap().status.as_deref() != Some("waiting_input") {}
        assert!(sink.reserve_send());
        let mut notes = ContextNotes::default();
        notes.push_untrusted(
            "agenta_group",
            "  --- 小组更新 ---\n所在小组：agenta开发  ",
        );
        notes.push_application("agenta_tools", "Follow group rules");
        cmd_tx
            .send(RuntimeCommand::Send {
                text: "/review HEAD".into(),
                attachments: vec![],
                codex_options: None,
                queue_id: None,
                approval_reviewer: Default::default(),
                event_data: None,
                context_notes: Some(notes),
            })
            .await?;
        while events.recv().await.unwrap().status.as_deref() != Some("waiting_input") {}
        assert!(sink.reserve_send());
        cmd_tx
            .send(RuntimeCommand::Send {
                text: "Please delegate to Worker".into(),
                attachments: vec![],
                codex_options: None,
                queue_id: None,
                approval_reviewer: Default::default(),
                event_data: None,
                context_notes: None,
            })
            .await?;
        let mut user_event = None;
        let mut assistant_seen = false;
        while let Some(event) = events.recv().await {
            if event.kind == SessionEventKind::UserMessage {
                user_event = Some(event.clone());
            }
            if event.kind == SessionEventKind::AssistantMessage
                && event.text.as_deref() == Some("Got group update")
            {
                assistant_seen = true;
            }
            if assistant_seen && event.status.as_deref() == Some("waiting_input") {
                break;
            }
        }
        assert!(assistant_seen);
        assert_eq!(
            user_event.unwrap().text.as_deref(),
            Some("Please delegate to Worker")
        );
        cmd_tx.send(RuntimeCommand::Stop).await?;
        task.await??;
        Ok::<_, anyhow::Error>(())
    })
    .await??;

    let logged = tokio::fs::read_to_string(&prompt_log).await?;
    let _ = std::fs::remove_file(&prompt_log);
    let requests = logged.lines().map(serde_json::from_str::<Value>).collect::<Result<Vec<_>, _>>()?;
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0]["params"]["prompt"], json!([{"type":"text","text":"/review HEAD"}]));
    let blocks = requests[1]["params"]["prompt"].as_array().unwrap();
    assert_eq!(blocks.len(), 2);
    let background = blocks[0]["text"].as_str().unwrap();
    assert!(!background.contains("Outdated team"));
    assert!(background.contains("--- 小组更新 ---\n所在小组：agenta开发"));
    assert!(background.contains("Follow group rules"));
    assert_eq!(blocks[1]["text"], "<user_message>\nPlease delegate to Worker\n</user_message>");
    Ok(())
}

#[tokio::test]
async fn warning_only_completion_does_not_acknowledge_rules_and_resends_on_retry() -> Result<()> {
    let mut ctx = composer_context(std::env::temp_dir());
    ctx.agent.runtime = RuntimeKind::Antigravity;
    let mut notes = ContextNotes::default();
    notes.push_untrusted("agenta_rules", "ACK_AFTER_WARNING");
    notes.receipt = Some(serde_json::json!({"memoryContext": {"rulesHash": "revision"}}));
    ctx.context_notes = Some(notes);
    let turns = exercise(ctx, &["model-warning", "network-warning", "resend", "next"]).await?;
    for (i, turn) in turns.iter().enumerate() {
        let receipts = turn.iter().filter(|e| e.data.as_ref().is_some_and(|d| d.get("memoryContext").is_some())).count();
        assert_eq!(receipts, usize::from(i == 2));
        assert_eq!(turn.iter().any(|e| e.kind == SessionEventKind::Error), i < 2);
    }
    Ok(())
}
