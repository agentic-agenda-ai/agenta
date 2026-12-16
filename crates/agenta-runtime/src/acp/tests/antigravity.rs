use super::*;

fn provider() -> AcpLaunch {
    AcpLaunch {
        program: "python3".into(),
        args: vec!["-u".into(), "-c".into(), r#"
import json, sys

fixture = json.loads(sys.argv[1]) if len(sys.argv) > 1 else {}
modes = fixture.get('modes', ['default', 'accept-edits', 'auto', 'plan'])
mode = fixture.get('mode', 'default')
mode_id = fixture.get('mode_id', 'mode')
model = 'fast'
effort = 'medium'
configured = []
prompt_id = None
tool_id = 'command_1'

def send(value):
    print(json.dumps(value), flush=True)

def selector(config_id, category, current, choices):
    return {'id': config_id, 'category': category, 'type': 'select',
            'currentValue': current, 'options': [
                {'value': value, 'name': value} for value in choices]}

def options():
    options = [selector(mode_id, 'mode', mode, modes)] if modes else []
    if fixture.get('model_and_effort'):
        options += [selector('model', 'model', model, ['fast', 'quality']),
                    selector('thinking', 'thought_level', effort, ['medium', 'high'])]
    return options

def update(value):
    send({'method': 'session/update', 'params': {'sessionId': 'native', 'update': value}})

def ask_mcp(rid, action):
    call = {'toolCallId': 'mcp_' + str(rid), 'kind': 'execute', 'title': 'MCP Tool ' + action,
            'rawInput': {'ServerName': 'agenta', 'ToolName': action, 'Arguments': {}}}
    update(dict(call, sessionUpdate='tool_call'))
    send({'id':rid, 'method':'session/request_permission', 'params': {
        'sessionId':'native','toolCall':{'toolCallId':call['toolCallId']},
        'options':[{'kind':'allow_always','optionId':'always'}, {'kind':'allow_once','optionId':'once'}]}})

for line in sys.stdin:
    request = json.loads(line)
    method = request.get('method')
    request_id = request.get('id')
    if method == 'initialize':
        result = {'protocolVersion': 1, 'agentCapabilities': {'sessionCapabilities': {'resume': {}}}}
    elif method in ['session/new', 'session/resume']:
        result = {'sessionId': 'native', 'configOptions': options()}
        if 'reported_mode' in fixture:
            result['currentModeId'] = fixture['reported_mode']
    elif method == 'session/set_config_option':
        config_id, value = request['params']['configId'], request['params']['value']
        configured.append([config_id, value])
        if config_id == 'model':
            model = value
        elif config_id == 'thinking':
            effort = value
        elif config_id == mode_id and value in modes and value not in fixture.get('reject_modes', []):
            mode = value
        else:
            send({'id': request_id, 'error': {'code': -32602, 'message': 'unsupported option'}})
            continue
        result = {'configOptions': options()}
    elif method == 'session/prompt':
        if 'expected_config' in fixture:
            assert configured == fixture['expected_config'], configured
        prompt_id = request_id
        if 'assistant_chunks' in fixture:
            for chunk in fixture['assistant_chunks']:
                update({'sessionUpdate': 'agent_message_chunk',
                        'content': {'type': 'text', 'text': chunk}})
            send({'id': prompt_id, 'result': {'stopReason': fixture.get('stop_reason', 'end_turn')}})
            continue
        if fixture.get('elicitation'):
            elicitation = fixture['elicitation']
            params = {'sessionId': 'native', 'message': elicitation.get('message', 'Need input')}
            if 'mode' in elicitation:
                params['mode'] = elicitation['mode']
            if 'url' in elicitation:
                params['url'] = elicitation['url']
            if 'requestedSchema' in elicitation:
                params['requestedSchema'] = elicitation['requestedSchema']
            send({'id': 920, 'method': 'elicitation/create', 'params': params})
            continue
        if fixture.get('mcp'):
            ask_mcp(910, 'get_todo_context')
            continue
        if any('question' in block.get('text', '') for block in request['params']['prompt']):
            tool_id = 'interaction_1'
        if fixture.get('reply_before_tool'):
            update({'sessionUpdate': 'agent_message_chunk',
                    'content': {'type': 'text', 'text': fixture['reply_before_tool']}})
        update({'sessionUpdate': 'tool_call', 'toolCallId': tool_id,
                'title': 'Run command', 'kind': 'execute', 'status': 'pending',
                'rawInput': {'CommandLine': 'printf ok', 'WorkingDirectory': '/tmp/project'}})
        send({'id': 900, 'method': 'session/request_permission', 'params': {
            'sessionId': 'native', 'toolCall': {'toolCallId': tool_id},
            'options': [{'optionId': 'yes', 'kind': 'allow_once', 'name': 'Allow'},
                        {'optionId': 'no', 'kind': 'reject_once', 'name': 'Reject'}]}})
        continue
    elif method == 'session/cancel':
        send({'id': prompt_id, 'result': {'stopReason': fixture.get('cancel_stop', 'cancelled')}})
        continue
    elif method == 'session/close':
        break
    elif request_id == 920:
        expected = fixture['elicitation'].get('expect', {})
        assert request['result'].get('action') == expected.get('action', 'accept'), request['result']
        if 'content' in expected:
            assert request['result'].get('content') == expected['content'], request['result']
        if expected.get('no_content'):
            assert 'content' not in request['result'], request['result']
        send({'id': prompt_id, 'result': {'stopReason': 'end_turn'}})
        continue
    elif request_id in (910, 911, 912):
        assert request['result']['outcome']['optionId'] == 'once'
        if request_id == 912:
            send({'id': prompt_id, 'result': {'stopReason':'end_turn'}})
        else:
            ask_mcp(request_id + 1, 'check_delegations' if request_id == 910 else 'delegate')
        continue
    elif request_id == 900:
        assert request['result']['outcome']['optionId'] == 'yes'
        update({'sessionUpdate': 'tool_call_update', 'toolCallId': tool_id,
                'status': 'in_progress', 'rawOutput': {'output': 'o'}})
        if fixture.get('tool_failed'):
            update({'sessionUpdate': 'tool_call_update', 'toolCallId': tool_id,
                    'status': 'failed',
                    'rawOutput': {'output': 'command failed: exit code 1', 'exit_code': 1}})
        else:
            update({'sessionUpdate': 'tool_call_update', 'toolCallId': tool_id,
                    'status': 'completed', 'rawOutput': {'output': 'ok', 'exit_code': 0}})
        update({'sessionUpdate': 'tool_call', 'toolCallId': 'plan_1', 'title': 'Run update_steps',
                'kind': 'other', 'rawInput': {'steps': [{'title': 'Verify', 'status': 'done'}]}})
        for chunk in fixture.get('chunks_after_tool', []):
            update({'sessionUpdate': 'agent_message_chunk',
                    'content': {'type': 'text', 'text': chunk}})
        if fixture.get('wait_for_cancel'):
            continue
        send({'id': prompt_id, 'result': {'stopReason': fixture.get('stop_reason', 'end_turn')}})
        continue
    else:
        raise RuntimeError(request)
    send({'id': request_id, 'result': result})
"#.into()],
        env: vec![],
        label: "Antigravity regression fixture".into(),
    }
}

fn preset_context(mode: AntigravityPermissionMode) -> RuntimeContext {
    let mut ctx = composer_context(std::env::temp_dir());
    ctx.agent.antigravity_permission_mode = Some(mode);
    ctx.initial_antigravity_permission_mode = Some(mode);
    ctx.initial_prompt = Some("Run the command".into());
    ctx
}

fn startup_provider(fixture: Value) -> AcpLaunch {
    let mut launch = provider();
    launch.args.push(fixture.to_string());
    launch
}

async fn first_prompt_events(ctx: RuntimeContext, fixture: Value) -> Result<Vec<SessionEvent>> {
    tokio::time::timeout(Duration::from_secs(5), async {
        let (commands, receiver) = mpsc::channel(8);
        let (events, mut received) = crate::lifecycle::test_channel();
        let task = tokio::spawn(run(ctx, receiver, events, startup_provider(fixture)));
        let mut history = Vec::new();
        let mut completed = false;
        while let Some(event) = received.recv().await {
            if event.kind == SessionEventKind::ApprovalRequested {
                commands
                    .send(RuntimeCommand::Approve {
                        approval_id: event.data.as_ref().unwrap()["id"].as_str().unwrap().into(),
                        decision: "accept".into(),
                        content: None,
                        reply: None,
                    })
                    .await?;
            }
            completed |= event.kind == SessionEventKind::TurnCompleted;
            let done = completed
                && event.kind == SessionEventKind::Status
                && matches!(
                    event.status.as_deref(),
                    Some("waiting_input" | "failed" | "interrupted")
                );
            history.push(event);
            if done {
                break;
            }
        }
        let _ = commands.send(RuntimeCommand::Stop).await;
        task.await??;
        assert!(history
            .iter()
            .any(|event| event.kind == SessionEventKind::TurnCompleted));
        Ok(history)
    })
    .await?
}

async fn next_approval(
    received: &mut crate::lifecycle::TestEvents,
) -> SessionEvent {
    loop {
        let event = received.recv().await.unwrap();
        if event.kind == SessionEventKind::ApprovalRequested {
            return event;
        }
    }
}

fn confirmed_mode(events: &[SessionEvent]) -> Option<(&str, &str)> {
    events
        .iter()
        .take_while(|event| event.kind != SessionEventKind::TurnStarted)
        .filter_map(|event| {
            let composer = event.data.as_ref()?.get("composer")?;
            Some((
                composer["permissionModeConfigId"].as_str()?,
                composer["permissionMode"].as_str()?,
            ))
        })
        .last()
}

fn fallback(events: &[SessionEvent]) -> Option<&Value> {
    events
        .iter()
        .filter(|event| event.kind == SessionEventKind::Notice)
        .find_map(|event| event.data.as_ref()?.get("antigravityPermissionFallback"))
}

#[tokio::test]
async fn agent_mode_is_configured_after_model_and_effort_before_the_first_prompt() -> Result<()> {
    let mut ctx = preset_context(AntigravityPermissionMode::AcceptEdits);
    ctx.agent.model = "quality".into();
    ctx.require_acp_model = true;
    ctx.acp_options = vec![AcpOptionSelection {
        config_id: "thinking".into(),
        value: "high".into(),
    }];
    let events = first_prompt_events(
        ctx,
        json!({
            "mode_id": "permissions",
            "model_and_effort": true,
            "expected_config": [
                ["model", "quality"], ["thinking", "high"], ["permissions", "accept-edits"]
            ],
        }),
    )
    .await?;
    assert_eq!(
        confirmed_mode(&events),
        Some(("permissions", "accept-edits"))
    );
    assert!(fallback(&events).is_none());
    Ok(())
}

#[tokio::test]
async fn explicit_mode_overrides_the_agent_preset() -> Result<()> {
    let mut ctx = preset_context(AntigravityPermissionMode::FullAccess);
    ctx.agent.permissions.can_network = true;
    ctx.acp_options = vec![AcpOptionSelection {
        config_id: "permissions".into(),
        value: "plan".into(),
    }];
    let events = first_prompt_events(
        ctx,
        json!({"mode_id": "permissions", "expected_config": [["permissions", "plan"]]}),
    )
    .await?;
    assert_eq!(confirmed_mode(&events), Some(("permissions", "plan")));
    assert!(fallback(&events).is_none());
    Ok(())
}

#[tokio::test]
async fn unavailable_or_restricted_agent_modes_fall_back_to_supervised() -> Result<()> {
    use AntigravityPermissionMode::{AcceptEdits, Auto, FullAccess};
    for (wanted, permissions, modes, reason) in [
        (
            Auto,
            [true, true, true],
            json!(["default", "accept-edits"]),
            "unavailable",
        ),
        (
            AcceptEdits,
            [false, true, true],
            json!(["default", "accept-edits"]),
            "restricted",
        ),
        (
            Auto,
            [true, false, true],
            json!(["default", "accept-edits", "auto"]),
            "restricted",
        ),
        (
            FullAccess,
            [true, true, false],
            json!(["default", "accept-edits"]),
            "restricted",
        ),
    ] {
        let mut ctx = preset_context(wanted);
        let [can_write, can_run_commands, can_network] = permissions;
        ctx.agent.permissions.can_write = can_write;
        ctx.agent.permissions.can_run_commands = can_run_commands;
        ctx.agent.permissions.can_network = can_network;
        let events = first_prompt_events(
            ctx,
            json!({
                "mode": "accept-edits",
                "modes": modes,
                "expected_config": [["mode", "default"]],
            }),
        )
        .await?;
        assert_eq!(confirmed_mode(&events), Some(("mode", "default")));
        assert_eq!(
            fallback(&events),
            Some(&json!({
                "requestedMode": wanted.as_str(),
                "effectiveMode": "default",
                "reason": reason,
            }))
        );
        assert!(events
            .iter()
            .any(|event| event.kind == SessionEventKind::ApprovalRequested));
    }
    Ok(())
}

#[tokio::test]
async fn inherited_full_access_requires_native_default_confirmation() -> Result<()> {
    let mut ctx = preset_context(AntigravityPermissionMode::FullAccess);
    ctx.agent.permissions.can_network = true;
    let events = first_prompt_events(
        ctx,
        json!({"mode": "accept-edits", "expected_config": [["mode", "default"]]}),
    )
    .await?;
    assert_eq!(confirmed_mode(&events), Some(("mode", "full-access")));
    assert!(events
        .iter()
        .all(|event| event.kind != SessionEventKind::ApprovalRequested));
    Ok(())
}

#[tokio::test]
async fn fallback_accepts_plan_or_an_unreported_mode() -> Result<()> {
    for (modes, effective) in [(json!(["plan"]), Some("plan")), (json!([]), None)] {
        let events = first_prompt_events(
            preset_context(AntigravityPermissionMode::Default),
            json!({"mode": "plan", "modes": modes, "expected_config": []}),
        )
        .await?;
        assert_eq!(
            confirmed_mode(&events),
            effective.map(|mode| ("mode", mode))
        );
        assert_eq!(
            fallback(&events).unwrap()["effectiveMode"],
            json!(effective)
        );
        if effective.is_none() {
            assert!(events.iter().all(|event| event
                .data
                .as_ref()
                .and_then(|data| data.pointer("/composer/permissionMode"))
                .is_none()));
        }
    }
    Ok(())
}

#[tokio::test]
async fn agent_preset_blocks_first_prompt_when_supervised_fallback_is_rejected() -> Result<()> {
    for fixture in [
        json!({"mode": "auto", "reject_modes": ["accept-edits", "default"]}),
        json!({"modes": [], "reported_mode": "auto"}),
    ] {
        let ctx = preset_context(AntigravityPermissionMode::AcceptEdits);
        let (_commands, receiver) = mpsc::channel(8);
        let (events, mut received) = crate::lifecycle::test_channel();
        let error = tokio::time::timeout(
            Duration::from_secs(5),
            run(ctx, receiver, events, startup_provider(fixture)),
        )
        .await?
        .unwrap_err();
        assert!(error.to_string().contains("当前模式为 auto，未发送消息"));
        while let Ok(event) = received.try_recv() {
            assert_ne!(event.kind, SessionEventKind::TurnStarted);
        }
    }
    Ok(())
}

#[tokio::test]
async fn full_access_restores_before_the_prompt_and_preserves_sparse_tool_details() -> Result<()> {
    tokio::time::timeout(Duration::from_secs(5), async {
        let mut ctx = composer_context(std::env::temp_dir());
        ctx.initial_prompt = Some("Run the command".into());
        ctx.acp_options = vec![AcpOptionSelection {
            config_id: "mode".into(),
            value: "full-access".into(),
        }];
        let (commands, receiver) = mpsc::channel(8);
        let (events, mut received) = crate::lifecycle::test_channel();
        let task = tokio::spawn(run(ctx, receiver, events, provider()));
        let mut history = Vec::new();
        while let Some(event) = received.recv().await {
            let done = event.kind == SessionEventKind::TurnCompleted;
            history.push(event);
            if done {
                break;
            }
        }
        assert!(history
            .iter()
            .all(|event| event.kind != SessionEventKind::ApprovalRequested));
        assert!(history.iter().any(|event| event
            .data
            .as_ref()
            .is_some_and(|data| data["composer"]["permissionMode"] == "full-access")));
        let tool = history
            .iter()
            .find(|event| event.kind == SessionEventKind::ToolCompleted)
            .unwrap();
        assert_eq!(tool.title.as_deref(), Some("printf ok"));
        assert_eq!(tool.tool.as_deref(), Some("bash"));
        assert_eq!(tool.text.as_deref(), Some("ok"));
        assert_eq!(tool.data.as_ref().unwrap()["cwd"], "/tmp/project");
        assert_eq!(tool.data.as_ref().unwrap()["exitCode"], 0);
        let plan = history
            .iter()
            .find(|event| event.kind == SessionEventKind::Plan)
            .unwrap();
        assert_eq!(
            plan.data.as_ref().unwrap()["steps"][0]["status"],
            "completed"
        );
        commands.send(RuntimeCommand::Stop).await?;
        task.await??;
        Ok::<(), anyhow::Error>(())
    })
    .await?
}

#[tokio::test]
async fn only_approved_todo_reads_are_automatic_and_only_during_one_turn() -> Result<()> {
    tokio::time::timeout(Duration::from_secs(6), async {
        let mut ctx = composer_context(std::env::temp_dir());
        ctx.initial_prompt = Some("Check assignments".into());
        ctx.mcp = Some(crate::manager::McpBridge {
            command: "fixture".into(),
            port: 0,
        });
        let (commands, receiver) = mpsc::channel(8);
        let (sink, mut events) = crate::lifecycle::test_channel();
        let task = tokio::spawn(run(
            ctx,
            receiver,
            sink.clone(),
            startup_provider(json!({"mcp":true})),
        ));
        let mut ids = vec![];
        let mut turns = 0;
        let mut automatic = 0;
        while let Some(event) = events.recv().await {
            match event.kind {
                SessionEventKind::ApprovalRequested => {
                    let request = event.data.unwrap();
                    assert_eq!(request["kind"], "other");
                    let id = request["id"].as_str().unwrap().to_owned();
                    let has_grant = request["options"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|option| option["id"] == agenta_tools::READ_TURN);
                    assert_eq!(has_grant, id != "912");
                    let decision = if ids.is_empty() {
                        agenta_tools::READ_TURN
                    } else {
                        "accept"
                    };
                    ids.push(id.clone());
                    commands
                        .send(RuntimeCommand::Approve {
                            approval_id: id,
                            decision: decision.into(),
                            content: None,
                            reply: None,
                        })
                        .await?;
                }
                SessionEventKind::ApprovalResolved
                    if event.data.unwrap_or_default()["automatic"] == true =>
                {
                    automatic += 1
                }
                SessionEventKind::Status if event.status.as_deref() == Some("waiting_input") => {
                    turns += 1;
                    if turns == 2 {
                        break;
                    }
                    assert!(sink.reserve_send());
                    commands
                        .send(RuntimeCommand::Send {
                            text: "Check again".into(),
                            attachments: vec![],
                            codex_options: None,
                            queue_id: None,
                            approval_reviewer: Default::default(),
                            event_data: None,
                            context_notes: None,
                        })
                        .await?;
                }
                _ => {}
            }
        }
        assert_eq!(ids, ["910", "912", "910", "911", "912"]);
        assert_eq!(automatic, 1);
        commands.send(RuntimeCommand::Stop).await?;
        task.await??;
        Ok::<(), anyhow::Error>(())
    })
    .await?
}

#[tokio::test]
async fn full_access_switch_keeps_restricted_pending_commands_manual() -> Result<()> {
    tokio::time::timeout(Duration::from_secs(5), async {
        let mut ctx = composer_context(std::env::temp_dir());
        ctx.initial_prompt = Some("Run command".into());
        ctx.agent.permissions.can_run_commands = false;
        let (commands, receiver) = mpsc::channel(8);
        let (sink, mut events) = crate::lifecycle::test_channel();
        let task = tokio::spawn(run(ctx, receiver, sink, provider()));
        while events.recv().await.unwrap().kind != SessionEventKind::ApprovalRequested {}
        let (reply, confirmed) = tokio::sync::oneshot::channel();
        commands
            .send(RuntimeCommand::ConfigureAcpOption {
                config_id: "mode".into(),
                value: "full-access".into(),
                reply,
            })
            .await?;
        confirmed.await??;
        commands
            .send(RuntimeCommand::Approve {
                approval_id: "900".into(),
                decision: "yes".into(),
                content: None,
                reply: None,
            })
            .await?;
        loop {
            let event = events.recv().await.unwrap();
            if event.kind == SessionEventKind::ApprovalResolved {
                assert_eq!(event.data.unwrap()["decision"], "yes");
                break;
            }
        }
        commands.send(RuntimeCommand::Stop).await?;
        task.await??;
        Ok::<(), anyhow::Error>(())
    })
    .await?
}

#[tokio::test]
async fn permission_modes_change_while_a_tool_is_waiting_for_approval() -> Result<()> {
    tokio::time::timeout(Duration::from_secs(5), async {
        let mut ctx = composer_context(std::env::temp_dir());
        ctx.initial_prompt = Some("Run the command".into());
        let (commands, receiver) = mpsc::channel(8);
        let (events, mut received) = crate::lifecycle::test_channel();
        let task = tokio::spawn(run(ctx, receiver, events, provider()));
        while let Some(event) = received.recv().await {
            if event.kind == SessionEventKind::ApprovalRequested {
                break;
            }
        }
        for value in ["unsupported", "auto", "full-access"] {
            let (reply, acknowledgement) = tokio::sync::oneshot::channel();
            commands
                .send(RuntimeCommand::ConfigureAcpOption {
                    config_id: "mode".into(),
                    value: value.into(),
                    reply,
                })
                .await?;
            let result = acknowledgement.await?;
            if value == "unsupported" {
                assert!(result.is_err());
            } else {
                assert!(result?
                    .selections
                    .iter()
                    .any(|selection| selection.config_id == "mode" && selection.value == value));
            }
        }
        let mut approved = false;
        while let Some(event) = received.recv().await {
            approved |= event.kind == SessionEventKind::ApprovalResolved;
            if event.kind == SessionEventKind::TurnCompleted {
                break;
            }
        }
        assert!(approved);
        commands.send(RuntimeCommand::Stop).await?;
        task.await??;
        Ok::<(), anyhow::Error>(())
    })
    .await?
}

#[tokio::test]
async fn full_access_keeps_user_input_interactive() -> Result<()> {
    tokio::time::timeout(Duration::from_secs(5), async {
        let mut ctx = composer_context(std::env::temp_dir());
        ctx.initial_prompt = Some("Ask a question".into());
        ctx.acp_options = vec![AcpOptionSelection {
            config_id: "mode".into(),
            value: "full-access".into(),
        }];
        let (commands, receiver) = mpsc::channel(8);
        let (events, mut received) = crate::lifecycle::test_channel();
        let task = tokio::spawn(run(ctx, receiver, events, provider()));
        while let Some(event) = received.recv().await {
            if event.kind == SessionEventKind::ApprovalRequested {
                assert_eq!(event.data.as_ref().unwrap()["kind"], "user_input");
                commands
                    .send(RuntimeCommand::Approve {
                        approval_id: event.data.unwrap()["id"].as_str().unwrap().into(),
                        decision: "accept".into(),
                        content: None,
                        reply: None,
                    })
                    .await?;
                break;
            }
        }
        while let Some(event) = received.recv().await {
            if event.kind == SessionEventKind::TurnCompleted {
                break;
            }
        }
        commands.send(RuntimeCommand::Stop).await?;
        task.await??;
        Ok::<(), anyhow::Error>(())
    })
    .await?
}

#[tokio::test]
async fn dsh_mode_switches_live_and_auto_approves_pending_command() -> Result<()> {
    tokio::time::timeout(Duration::from_secs(5), async {
        let mut ctx = composer_context(std::env::temp_dir());
        ctx.agent.runtime = RuntimeKind::Dsh;
        ctx.initial_prompt = Some("Run the command".into());
        let (commands, receiver) = mpsc::channel(8);
        let (events, mut received) = crate::lifecycle::test_channel();
        let task = tokio::spawn(run(
            ctx,
            receiver,
            events,
            startup_provider(json!({"modes": []})),
        ));
        while let Some(event) = received.recv().await {
            if event.kind == SessionEventKind::ApprovalRequested {
                break;
            }
        }
        let (bad_reply, bad_ack) = tokio::sync::oneshot::channel();
        commands
            .send(RuntimeCommand::ConfigureAcpOption {
                config_id: "mode".into(),
                value: "auto".into(),
                reply: bad_reply,
            })
            .await?;
        assert!(bad_ack.await?.is_err());

        let (reply, acknowledgement) = tokio::sync::oneshot::channel();
        commands
            .send(RuntimeCommand::ConfigureAcpOption {
                config_id: "mode".into(),
                value: "full-access".into(),
                reply,
            })
            .await?;
        let confirmed = acknowledgement.await??;
        assert!(confirmed
            .selections
            .iter()
            .any(|selection| selection.config_id == "mode" && selection.value == "full-access"));

        let mut approved = false;
        while let Some(event) = received.recv().await {
            if event.kind == SessionEventKind::ApprovalResolved {
                approved = event.data.as_ref().is_some_and(|d| d["decision"] == "accept");
            }
            if event.kind == SessionEventKind::TurnCompleted {
                break;
            }
        }
        assert!(approved);
        commands.send(RuntimeCommand::Stop).await?;
        task.await??;
        Ok::<(), anyhow::Error>(())
    })
    .await?
}

#[tokio::test]
async fn dsh_initial_permission_mode_applies_and_respects_restrictions() -> Result<()> {
    let mut allowed_ctx = composer_context(std::env::temp_dir());
    allowed_ctx.agent.runtime = RuntimeKind::Dsh;
    allowed_ctx.agent.permissions.can_network = true;
    allowed_ctx.agent.dsh_permission_mode = Some(DshPermissionMode::FullAccess);
    allowed_ctx.initial_dsh_permission_mode = Some(DshPermissionMode::FullAccess);
    allowed_ctx.initial_prompt = Some("Run the command".into());
    let allowed_events = first_prompt_events(allowed_ctx, json!({"modes": []})).await?;
    assert_eq!(confirmed_mode(&allowed_events), Some(("mode", "full-access")));
    assert!(allowed_events
        .iter()
        .all(|event| event.kind != SessionEventKind::ApprovalRequested));
    assert!(allowed_events
        .iter()
        .any(|event| event.kind == SessionEventKind::ApprovalResolved
            && event.data.as_ref().is_some_and(|d| d["automatic"] == true)));

    let mut restricted_ctx = composer_context(std::env::temp_dir());
    restricted_ctx.agent.runtime = RuntimeKind::Dsh;
    restricted_ctx.agent.permissions.can_network = false;
    restricted_ctx.agent.dsh_permission_mode = Some(DshPermissionMode::FullAccess);
    restricted_ctx.initial_dsh_permission_mode = Some(DshPermissionMode::FullAccess);
    restricted_ctx.initial_prompt = Some("Run the command".into());
    let restricted_events = first_prompt_events(restricted_ctx, json!({"modes": []})).await?;
    assert_eq!(confirmed_mode(&restricted_events), Some(("mode", "default")));
    assert!(restricted_events
        .iter()
        .any(|event| event.kind == SessionEventKind::ApprovalRequested));
    assert!(restricted_events.iter().any(|event| {
        event.kind == SessionEventKind::Notice
            && event
                .text
                .as_deref()
                .is_some_and(|text| text.contains("受 Agent 或小组权限限制"))
    }));
    Ok(())
}

#[tokio::test]
async fn antigravity_elicitation_form_validates_content_before_responding() -> Result<()> {
    tokio::time::timeout(Duration::from_secs(5), async {
        let mut ctx = composer_context(std::env::temp_dir());
        ctx.initial_prompt = Some("Run the command".into());
        let fixture = json!({
            "modes": [],
            "elicitation": {
                "message": "Allow calendar access?",
                "requestedSchema": {
                    "type": "object",
                    "properties": {"name": {"type": "string", "minLength": 2}},
                    "required": ["name"]
                },
                "expect": {"action": "accept", "content": {"name": "Ada"}}
            }
        });
        let (commands, receiver) = mpsc::channel(8);
        let (events, mut received) = crate::lifecycle::test_channel();
        let task = tokio::spawn(run(ctx, receiver, events, startup_provider(fixture)));
        let requested = next_approval(&mut received).await;
        let data = requested.data.unwrap();
        assert_eq!(data["kind"], "elicitation");
        assert_eq!(data["elicitation"]["mode"], "form");
        assert_eq!(data["title"], "Agent 请求填写表单");
        let approval_id = data["id"].as_str().unwrap().to_string();

        let (reply, acknowledgement) = tokio::sync::oneshot::channel();
        commands
            .send(RuntimeCommand::Approve {
                approval_id: approval_id.clone(),
                decision: "accept".into(),
                content: Some(json!({})),
                reply: Some(reply),
            })
            .await?;
        let error = acknowledgement.await?.unwrap_err();
        assert!(error.to_string().contains("缺少必填字段"));

        let (reply, acknowledgement) = tokio::sync::oneshot::channel();
        commands
            .send(RuntimeCommand::Approve {
                approval_id,
                decision: "accept".into(),
                content: Some(json!({"name": "Ada", "extra": 1})),
                reply: Some(reply),
            })
            .await?;
        acknowledgement.await??;
        let mut resolved = false;
        while let Some(event) = received.recv().await {
            if event.kind == SessionEventKind::ApprovalResolved {
                resolved = event.data.as_ref().is_some_and(|data| data["decision"] == "accept");
            }
            if event.kind == SessionEventKind::TurnCompleted {
                break;
            }
        }
        assert!(resolved);
        commands.send(RuntimeCommand::Stop).await?;
        task.await??;
        Ok::<(), anyhow::Error>(())
    })
    .await?
}

#[tokio::test]
async fn antigravity_elicitation_url_accept_omits_content() -> Result<()> {
    tokio::time::timeout(Duration::from_secs(5), async {
        let mut ctx = composer_context(std::env::temp_dir());
        ctx.initial_prompt = Some("Run the command".into());
        let fixture = json!({
            "modes": [],
            "elicitation": {
                "mode": "url",
                "url": "https://example.com/auth?token=secret",
                "expect": {"action": "accept", "no_content": true}
            }
        });
        let (commands, receiver) = mpsc::channel(8);
        let (events, mut received) = crate::lifecycle::test_channel();
        let task = tokio::spawn(run(ctx, receiver, events, startup_provider(fixture)));
        let requested = next_approval(&mut received).await;
        let data = requested.data.unwrap();
        assert_eq!(data["elicitation"]["mode"], "url");
        assert_eq!(data["elicitation"]["url"], "https://example.com/auth?token=secret");
        assert_eq!(data["options"][0]["label"], "已完成授权");
        let (reply, acknowledgement) = tokio::sync::oneshot::channel();
        commands
            .send(RuntimeCommand::Approve {
                approval_id: data["id"].as_str().unwrap().into(),
                decision: "accept".into(),
                content: None,
                reply: Some(reply),
            })
            .await?;
        acknowledgement.await??;
        while let Some(event) = received.recv().await {
            if event.kind == SessionEventKind::TurnCompleted {
                break;
            }
        }
        commands.send(RuntimeCommand::Stop).await?;
        task.await??;
        Ok::<(), anyhow::Error>(())
    })
    .await?
}

#[tokio::test]
async fn antigravity_unsupported_elicitation_only_allows_decline_or_cancel() -> Result<()> {
    tokio::time::timeout(Duration::from_secs(5), async {
        let mut ctx = composer_context(std::env::temp_dir());
        ctx.initial_prompt = Some("Run the command".into());
        let fixture = json!({
            "modes": [],
            "elicitation": {
                "mode": "weird",
                "requestedSchema": {"type": "object", "properties": {}},
                "expect": {"action": "decline"}
            }
        });
        let (commands, receiver) = mpsc::channel(8);
        let (events, mut received) = crate::lifecycle::test_channel();
        let task = tokio::spawn(run(ctx, receiver, events, startup_provider(fixture)));
        let requested = next_approval(&mut received).await;
        let data = requested.data.unwrap();
        assert_eq!(data["elicitation"]["mode"], "unsupported");
        assert!(data["elicitation"]["unsupportedReason"].as_str().unwrap().contains("不支持"));
        assert_eq!(
            data["options"].as_array().unwrap().iter().map(|option| option["id"].as_str().unwrap()).collect::<Vec<_>>(),
            ["decline", "cancel"]
        );
        let (reply, acknowledgement) = tokio::sync::oneshot::channel();
        commands
            .send(RuntimeCommand::Approve {
                approval_id: data["id"].as_str().unwrap().into(),
                decision: "accept".into(),
                content: None,
                reply: Some(reply),
            })
            .await?;
        assert!(acknowledgement.await?.is_err());
        let (reply, acknowledgement) = tokio::sync::oneshot::channel();
        commands
            .send(RuntimeCommand::Approve {
                approval_id: data["id"].as_str().unwrap().into(),
                decision: "decline".into(),
                content: None,
                reply: Some(reply),
            })
            .await?;
        acknowledgement.await??;
        while let Some(event) = received.recv().await {
            if event.kind == SessionEventKind::TurnCompleted {
                break;
            }
        }
        commands.send(RuntimeCommand::Stop).await?;
        task.await??;
        Ok::<(), anyhow::Error>(())
    })
    .await?
}

#[tokio::test]
async fn dsh_full_access_never_auto_approves_elicitation() -> Result<()> {
    tokio::time::timeout(Duration::from_secs(5), async {
        let mut ctx = composer_context(std::env::temp_dir());
        ctx.agent.runtime = RuntimeKind::Dsh;
        ctx.agent.permissions.can_write = true;
        ctx.agent.permissions.can_run_commands = true;
        ctx.agent.dsh_permission_mode = Some(DshPermissionMode::FullAccess);
        ctx.initial_dsh_permission_mode = Some(DshPermissionMode::FullAccess);
        ctx.initial_prompt = Some("Run the command".into());
        let fixture = json!({
            "modes": [],
            "elicitation": {
                "requestedSchema": {"type": "object", "properties": {}},
                "expect": {"action": "accept"}
            }
        });
        let (commands, receiver) = mpsc::channel(8);
        let (events, mut received) = crate::lifecycle::test_channel();
        let task = tokio::spawn(run(ctx, receiver, events, startup_provider(fixture)));
        let requested = next_approval(&mut received).await;
        let data = requested.data.unwrap();
        assert_eq!(data["kind"], "elicitation");
        let (reply, acknowledgement) = tokio::sync::oneshot::channel();
        commands
            .send(RuntimeCommand::Approve {
                approval_id: data["id"].as_str().unwrap().into(),
                decision: "accept".into(),
                content: None,
                reply: Some(reply),
            })
            .await?;
        acknowledgement.await??;
        while let Some(event) = received.recv().await {
            if event.kind == SessionEventKind::TurnCompleted {
                break;
            }
        }
        commands.send(RuntimeCommand::Stop).await?;
        task.await??;
        Ok::<(), anyhow::Error>(())
    })
    .await?
}

fn event_texts<'a>(events: &'a [SessionEvent], kind: SessionEventKind) -> Vec<&'a str> {
    events
        .iter()
        .filter(|event| event.kind == kind)
        .filter_map(|event| event.text.as_deref())
        .collect()
}

fn turn_completed(events: &[SessionEvent]) -> &SessionEvent {
    events
        .iter()
        .find(|event| event.kind == SessionEventKind::TurnCompleted)
        .unwrap()
}

#[tokio::test]
async fn antigravity_network_warning_after_tool_fails_turn_without_duplicate_delta() -> Result<()> {
    let warning = "\n⚠ There was a network issue connecting to the server, please try again.\n";
    let events = first_prompt_events(
        preset_context(AntigravityPermissionMode::Default),
        json!({"reply_before_tool": "检查完成，", "chunks_after_tool": [warning]}),
    )
    .await?;

    let turn_id = events
        .iter()
        .find(|event| event.kind == SessionEventKind::TurnStarted)
        .and_then(|event| event.data.as_ref()?["turn"]["id"].as_str())
        .unwrap();
    assert!(events
        .iter()
        .any(|event| event.kind == SessionEventKind::ToolCompleted));
    assert_eq!(
        event_texts(&events, SessionEventKind::AssistantDelta),
        vec!["检查完成，"]
    );
    assert_eq!(
        event_texts(&events, SessionEventKind::AssistantMessage),
        vec!["检查完成，"]
    );
    let error = events
        .iter()
        .find(|event| event.kind == SessionEventKind::Error)
        .unwrap();
    assert_eq!(
        error.text.as_deref(),
        Some("Antigravity 网络连接异常，本轮回复未完成。")
    );
    let data = error.data.as_ref().unwrap();
    assert_eq!(data["turnId"], json!(turn_id));
    assert_eq!(data["willRetry"], json!(false));
    assert_eq!(data["modelConnectionLost"], json!(true));
    assert_eq!(turn_completed(&events).status.as_deref(), Some("failed"));
    assert_eq!(events.last().unwrap().status.as_deref(), Some("failed"));
    Ok(())
}

#[tokio::test]
async fn antigravity_network_warning_restores_when_not_an_exact_tail() -> Result<()> {
    let warning = "⚠ There was a network issue connecting to the server, please try again.";
    let tail = format!("\n{warning}\n");
    for answer in [
        format!("引用：{warning}"),
        format!("> {warning}"),
        format!("日志里显示：\n{warning}\n现在已经恢复。"),
    ] {
        let mut ctx = composer_context(std::env::temp_dir());
        ctx.initial_prompt = Some("解释".into());
        let events = first_prompt_events(ctx, json!({"assistant_chunks": [&answer]})).await?;
        assert!(
            !events
                .iter()
                .any(|event| event.kind == SessionEventKind::Error),
            "{answer}"
        );
        assert_eq!(
            event_texts(&events, SessionEventKind::AssistantMessage),
            vec![answer.as_str()],
            "{answer}"
        );
        assert_eq!(turn_completed(&events).status.as_deref(), Some("end_turn"));
        assert_eq!(
            events.last().unwrap().status.as_deref(),
            Some("waiting_input")
        );
    }

    let mut ctx = composer_context(std::env::temp_dir());
    ctx.initial_prompt = Some("继续".into());
    let events = first_prompt_events(
        ctx,
        json!({"assistant_chunks": [tail.as_str(), "后续说明。"]}),
    )
    .await?;
    assert!(!events
        .iter()
        .any(|event| event.kind == SessionEventKind::Error));
    assert_eq!(
        event_texts(&events, SessionEventKind::AssistantDelta),
        vec![tail.as_str(), "后续说明。"]
    );
    assert!(event_texts(&events, SessionEventKind::AssistantMessage)
        .iter()
        .any(|text| text.contains(warning) && text.contains("后续说明。")));
    assert_eq!(turn_completed(&events).status.as_deref(), Some("end_turn"));

    let mut ctx = composer_context(std::env::temp_dir());
    ctx.initial_prompt = Some("继续".into());
    let events = first_prompt_events(
        ctx,
        json!({"assistant_chunks": [tail.as_str()], "stop_reason": "max_tokens"}),
    )
    .await?;
    assert!(!events
        .iter()
        .any(|event| event.kind == SessionEventKind::Error));
    assert_eq!(
        event_texts(&events, SessionEventKind::AssistantDelta),
        vec![tail.as_str()]
    );
    let completed = turn_completed(&events);
    assert_eq!(completed.status.as_deref(), Some("failed"));
    assert_eq!(completed.data.as_ref().unwrap()["stopReason"], "max_tokens");
    Ok(())
}

#[tokio::test]
async fn other_acp_and_ordinary_command_failures_are_not_network_errors() -> Result<()> {
    let warning = "\n⚠ There was a network issue connecting to the server, please try again.\n";
    let mut ctx = composer_context(std::env::temp_dir());
    ctx.agent.runtime = RuntimeKind::Dsh;
    ctx.initial_prompt = Some("解释".into());
    let events = first_prompt_events(ctx, json!({"assistant_chunks": [warning]})).await?;
    assert!(!events
        .iter()
        .any(|event| event.kind == SessionEventKind::Error));
    assert_eq!(
        event_texts(&events, SessionEventKind::AssistantDelta),
        vec![warning]
    );
    assert_eq!(turn_completed(&events).status.as_deref(), Some("end_turn"));
    assert_eq!(
        events.last().unwrap().status.as_deref(),
        Some("waiting_input")
    );

    let events = first_prompt_events(
        preset_context(AntigravityPermissionMode::Default),
        json!({"tool_failed": true, "reply_before_tool": "命令执行失败，退出码 1。"}),
    )
    .await?;
    assert!(!events
        .iter()
        .any(|event| event.kind == SessionEventKind::Error));
    assert!(events
        .iter()
        .any(|event| event.kind == SessionEventKind::ToolCompleted
            && event
                .data
                .as_ref()
                .is_some_and(|data| data["exitCode"] == 1)));
    assert_eq!(turn_completed(&events).status.as_deref(), Some("end_turn"));
    assert_eq!(
        events.last().unwrap().status.as_deref(),
        Some("waiting_input")
    );
    Ok(())
}

#[tokio::test]
async fn antigravity_cancel_restores_buffered_warning_without_network_failure() -> Result<()> {
    let warning = "\n⚠ There was a network issue connecting to the server, please try again.\n";
    tokio::time::timeout(Duration::from_secs(5), async {
        let (commands, receiver) = mpsc::channel(8);
        let (events, mut received) = crate::lifecycle::test_channel();
        let task = tokio::spawn(run(
            preset_context(AntigravityPermissionMode::Default),
            receiver,
            events,
            startup_provider(json!({
                "reply_before_tool": "处理中",
                "chunks_after_tool": [warning],
                "wait_for_cancel": true,
            })),
        ));
        let mut history: Vec<SessionEvent> = Vec::new();
        let mut interrupted = false;
        while let Some(event) = received.recv().await {
            if event.kind == SessionEventKind::ApprovalRequested {
                commands
                    .send(RuntimeCommand::Approve {
                        approval_id: event.data.as_ref().unwrap()["id"].as_str().unwrap().into(),
                        decision: "accept".into(),
                        content: None,
                        reply: None,
                    })
                    .await?;
            }
            if !interrupted && event.kind == SessionEventKind::Plan {
                commands
                    .send(RuntimeCommand::Interrupt {
                        expected_anchor: None,
                    })
                    .await?;
                interrupted = true;
            }
            let done = event.kind == SessionEventKind::Status
                && matches!(
                    event.status.as_deref(),
                    Some("waiting_input" | "failed" | "interrupted")
                )
                && history
                    .iter()
                    .any(|event| event.kind == SessionEventKind::TurnCompleted);
            history.push(event);
            if done {
                break;
            }
        }
        assert!(interrupted);
        assert!(!history
            .iter()
            .any(|event| event.kind == SessionEventKind::Error));
        assert!(event_texts(&history, SessionEventKind::AssistantDelta).contains(&warning));
        assert_eq!(
            turn_completed(&history).status.as_deref(),
            Some("cancelled")
        );
        assert_eq!(
            history.last().unwrap().status.as_deref(),
            Some("interrupted")
        );
        let _ = commands.send(RuntimeCommand::Stop).await;
        task.await??;
        Ok::<(), anyhow::Error>(())
    })
    .await?
}
