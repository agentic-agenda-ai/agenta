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
        if any('question' in block.get('text', '') for block in request['params']['prompt']):
            tool_id = 'interaction_1'
        update({'sessionUpdate': 'tool_call', 'toolCallId': tool_id,
                'title': 'Run command', 'kind': 'execute', 'status': 'pending',
                'rawInput': {'CommandLine': 'printf ok', 'WorkingDirectory': '/tmp/project'}})
        send({'id': 900, 'method': 'session/request_permission', 'params': {
            'sessionId': 'native', 'toolCall': {'toolCallId': tool_id},
            'options': [{'optionId': 'yes', 'kind': 'allow_once', 'name': 'Allow'},
                        {'optionId': 'no', 'kind': 'reject_once', 'name': 'Reject'}]}})
        continue
    elif method == 'session/close':
        break
    elif request_id == 900:
        assert request['result']['outcome']['optionId'] == 'yes'
        update({'sessionUpdate': 'tool_call_update', 'toolCallId': tool_id,
                'status': 'in_progress', 'rawOutput': {'output': 'o'}})
        update({'sessionUpdate': 'tool_call_update', 'toolCallId': tool_id,
                'status': 'completed', 'rawOutput': {'output': 'ok', 'exit_code': 0}})
        update({'sessionUpdate': 'tool_call', 'toolCallId': 'plan_1', 'title': 'Run update_steps',
                'kind': 'other', 'rawInput': {'steps': [{'title': 'Verify', 'status': 'done'}]}})
        send({'id': prompt_id, 'result': {'stopReason': 'end_turn'}})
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
        while let Some(event) = received.recv().await {
            if event.kind == SessionEventKind::ApprovalRequested {
                commands
                    .send(RuntimeCommand::Approve {
                        approval_id: event.data.as_ref().unwrap()["id"].as_str().unwrap().into(),
                        decision: "accept".into(),
                    })
                    .await?;
            }
            let done = event.kind == SessionEventKind::TurnCompleted;
            history.push(event);
            if done {
                break;
            }
        }
        let _ = commands.send(RuntimeCommand::Stop).await;
        task.await??;
        assert_eq!(
            history.last().map(|event| event.kind),
            Some(SessionEventKind::TurnCompleted)
        );
        Ok(history)
    })
    .await?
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
                commands
                    .send(RuntimeCommand::Approve {
                        approval_id: event.data.unwrap()["id"].as_str().unwrap().into(),
                        decision: "accept".into(),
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
