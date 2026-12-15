use super::*;

fn provider(capabilities: &str, load_result: &str) -> AcpLaunch {
    let mut launch = AcpLaunch::shell(
        "idle ACP fixture",
        r#"
while IFS= read -r request; do
    id=${request#*'"id":'}
    id=${id%%,*}
    case "$request" in
        *'"method":"initialize"'*)
            printf \
                '{"id":%s,"result":{"agentCapabilities":%s}}\n' \
                "$id" \
                "$CAPABILITIES"
            ;;
        *'"method":"session/load"'*)
            printf \
                '{"id":%s,%s}\n' \
                "$id" \
                "$LOAD_RESULT"
            ;;
        *'"method":"session/new"'*)
            printf \
                '{"id":%s,"result":{"sessionId":"fresh"}}\n' \
                "$id"
            ;;
        *'"method":"session/close"'*) exit 0 ;;
        *) exit 1 ;;
    esac
done
"#,
    );
    launch
        .env
        .push(("CAPABILITIES".into(), capabilities.into()));
    launch.env.push(("LOAD_RESULT".into(), load_result.into()));
    launch
}

#[tokio::test]
async fn hibernation_requires_the_live_native_capability_and_matching_id() {
    for (caps, can_hibernate) in [
        (r#"{"sessionCapabilities":{"resume":false}}"#, false),
        (r#"{"loadSession":true}"#, true),
    ] {
        tokio::time::timeout(Duration::from_secs(5), async {
            let ctx = composer_context(std::env::temp_dir());
            let (commands, rx) = mpsc::channel(4);
            let (sink, mut events) = crate::lifecycle::test_channel();
            let task = tokio::spawn(run(ctx, rx, sink, provider(caps, "")));
            while events.recv().await.unwrap().status.as_deref() != Some("waiting_input") {}
            for (id, expected) in [("wrong", false), ("fresh", can_hibernate)] {
                let (reply, ack) = tokio::sync::oneshot::channel();
                commands
                    .send(RuntimeCommand::Hibernate {
                        native_id: Some(id.into()),
                        reply,
                    })
                    .await
                    .unwrap();
                assert_eq!(ack.await.is_ok(), expected);
            }
            if !can_hibernate {
                commands.send(RuntimeCommand::Stop).await.unwrap();
            }
            task.await.unwrap().unwrap();
            if can_hibernate {
                assert!(events.recv().await.is_none());
            }
        })
        .await
        .unwrap();
    }
}

#[tokio::test]
async fn user_stop_emits_interrupted_not_failed() {
    tokio::time::timeout(Duration::from_secs(5), async {
        let ctx = composer_context(std::env::temp_dir());
        let (commands, rx) = mpsc::channel(4);
        let (sink, mut events) = crate::lifecycle::test_channel();
        let task = tokio::spawn(run(ctx, rx, sink, provider("{}", "")));
        while events.recv().await.unwrap().status.as_deref() != Some("waiting_input") {}
        commands.send(RuntimeCommand::Stop).await.unwrap();
        task.await.unwrap().unwrap();

        let mut interrupted = 0;
        let mut failed = 0;
        while let Some(event) = events.recv().await {
            match event.status.as_deref() {
                Some("interrupted") => interrupted += 1,
                Some("failed") => failed += 1,
                _ => {}
            }
        }
        assert_eq!(interrupted, 1);
        assert_eq!(failed, 0);
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn failed_cold_load_never_creates_a_replacement_or_sends_the_prompt() {
    for (caps, response, expected) in [
        ("{}", "", "未声明恢复能力"),
        (
            r#"{"loadSession":true}"#,
            r#""error":{"message":"missing rollout"}"#,
            "missing rollout",
        ),
        (
            r#"{"loadSession":true}"#,
            r#""result":{"sessionId":"different"}"#,
            "不同的会话",
        ),
    ] {
        let mut ctx = composer_context(std::env::temp_dir());
        ctx.send_initial_prompt = false;
        ctx.resume_session_id = Some("original".into());
        ctx.initial_prompt = Some("Never replay".into());
        let (commands, rx) = mpsc::channel(1);
        let (tx, mut events) = mpsc::unbounded_channel();
        let sink = RuntimeEvents::new(tx, true, true);
        commands
            .send(RuntimeCommand::Send {
                text: "follow-up".into(),
                attachments: vec![],
                codex_options: None,
                queue_id: None,
                approval_reviewer: Default::default(),
                event_data: None,
                context_notes: None,
            })
            .await
            .unwrap();
        let error = tokio::time::timeout(
            Duration::from_secs(5),
            run(ctx, rx, sink, provider(caps, response)),
        )
        .await
        .unwrap()
        .unwrap_err();
        assert!(format!("{error:#}").contains(expected), "{error:#}");
        while let Some(delivery) = events.recv().await {
            let event = delivery.event;
            assert!(!matches!(
                event.kind,
                SessionEventKind::UserMessage | SessionEventKind::TurnStarted
            ));
            assert!(event
                .data
                .as_ref()
                .and_then(|data| data.get("nativeSessionId"))
                .is_none());
        }
    }
}

#[tokio::test]
async fn strict_load_confirms_the_original_id_before_admission() {
    tokio::time::timeout(Duration::from_secs(5), async {
        let mut ctx = composer_context(std::env::temp_dir());
        ctx.send_initial_prompt = false;
        ctx.resume_session_id = Some("original".into());
        ctx.initial_prompt = Some("Never replay".into());
        let (commands, rx) = mpsc::channel(1);
        let (tx, mut events) = mpsc::unbounded_channel();
        let sink = RuntimeEvents::new(tx, true, true);
        let task = tokio::spawn(run(
            ctx,
            rx,
            sink.clone(),
            provider(r#"{"loadSession":true}"#, r#""result":{}"#),
        ));
        sink.wait_for_resume().await.unwrap();
        let mut native = None;
        loop {
            let event = events.recv().await.unwrap();
            event.applied();
            assert_ne!(event.event.kind, SessionEventKind::Notice);
            assert!(!matches!(
                event.event.kind,
                SessionEventKind::UserMessage | SessionEventKind::TurnStarted
            ));
            if let Some(id) = event
                .event
                .data
                .as_ref()
                .and_then(|v| v["nativeSessionId"].as_str())
            {
                native = Some(id.to_owned());
            }
            if event.event.status.as_deref() == Some("waiting_input") {
                break;
            }
        }
        assert_eq!(native.as_deref(), Some("original"));
        let (reply, ack) = tokio::sync::oneshot::channel();
        commands
            .send(RuntimeCommand::Hibernate {
                native_id: native,
                reply,
            })
            .await
            .unwrap();
        ack.await.unwrap();
        task.await.unwrap().unwrap();
    })
    .await
    .unwrap();
}
