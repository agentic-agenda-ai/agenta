use super::*;
use crate::acp::dialects::antigravity as ag;

fn provider() -> AcpLaunch {
    AcpLaunch {
        unset_env: &[],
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
interleaved_pending = set()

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

def send_elicitation(elicitation, rid=920):
    params = {'sessionId': 'native', 'message': elicitation.get('message', 'Need input')}
    for key in ('mode', 'url', 'toolCallId', 'serverName', 'requestedSchema'):
        if key in elicitation:
            params[key] = elicitation[key]
    send({'id': rid, 'method': 'elicitation/create', 'params': params})

for line in sys.stdin:
    request = json.loads(line)
    method = request.get('method')
    request_id = request.get('id')
    if method == 'initialize':
        if fixture.get('assert_elicitation_capability'):
            capabilities = request.get('params', {}).get('clientCapabilities', {})
            assert capabilities.get('elicitation') == {'form': {}, 'url': {}}, capabilities
        result = {'protocolVersion': 1, 'agentCapabilities': {'sessionCapabilities': {'resume': {}}}}
    elif method in ['session/new', 'session/resume']:
        if fixture.get('early_usage'):
            update({'sessionUpdate': 'usage_update', 'used': 1, 'size': 1000})
            send({'method': 'session/update', 'params': {'sessionId': 'foreign',
                  'update': {'sessionUpdate': 'usage_update', 'used': 2, 'size': 2000}}})
        if fixture.get('require_resume'):
            assert method == 'session/resume', method
        if fixture.get('require_resume_mcp'):
            assert request['params'].get('sessionId') == 'native', request
            assert request['params'].get('mcpServers'), request
        result = {'sessionId': fixture.get('resume_session_id', 'native'),
                  'configOptions': options()}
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
        if 'ask_question' in fixture:
            ask = fixture['ask_question']
            question_tool_id = ask.get('toolCallId', 'call_ask_1')
            questions = ask.get('questions', [
                {'id': 'q1', 'header': 'Region', 'question': 'Which region?',
                 'options': [{'label': 'Staging', 'description': 'Staging cluster.'},
                             {'label': 'Production', 'description': 'Production cluster.'}],
                 'is_multi_select': False, 'allow_custom': True},
                {'id': 'q2', 'header': 'Checks', 'question': 'Which checks?',
                 'options': [{'label': 'Unit tests', 'description': 'Run unit tests.'},
                             {'label': 'Lint', 'description': 'Run formatting and lint checks.'}],
                 'is_multi_select': True, 'allow_custom': True},
                {'id': 'q3', 'header': 'Notes', 'question': 'Any release notes?',
                 'options': ['No notes', 'Write notes'],
                 'is_multi_select': False, 'allow_custom': True},
            ])
            update({'sessionUpdate': 'tool_call', 'toolCallId': question_tool_id,
                    'title': 'Run ask_question', 'kind': 'other', 'status': 'in_progress',
                    'rawInput': {'questions': questions}})
            if ask.get('duplicate_update'):
                update({'sessionUpdate': 'tool_call_update', 'toolCallId': question_tool_id,
                        'title': 'Run ask_question', 'status': 'in_progress'})
            if ask.get('tool_update_status'):
                update({'sessionUpdate': 'tool_call_update', 'toolCallId': question_tool_id,
                        'status': ask['tool_update_status']})
            if not fixture.get('elicitation') or fixture.get('ask_question_end_turn'):
                send({'id': prompt_id, 'result': {'stopReason': 'end_turn'}})
                if fixture.get('elicitation'):
                    send_elicitation(fixture['elicitation'])
                continue
        if fixture.get('interleaved'):
            for rid, call_id, command, options in [
                (900, 'call_a', 'printf a', [
                    {'optionId': 'native-allow-a', 'kind': 'allow_once', 'name': 'Allow once'},
                    {'optionId': 'native-always-a', 'kind': 'allow_always', 'name': 'Allow always'},
                    {'optionId': 'native-reject-a', 'kind': 'reject_once', 'name': 'Reject'}]),
                (901, 'call_b', 'printf b', [
                    {'optionId': 'native-always-b', 'kind': 'allow_always', 'name': 'Allow always'},
                    {'optionId': 'native-reject-b', 'kind': 'reject_once', 'name': 'Reject'}]),
                (902, 'call_c', 'printf c', [
                    {'optionId': 'native-allow-c', 'kind': 'allow_once', 'name': 'Allow once'},
                    {'optionId': 'native-reject-c', 'kind': 'reject_once', 'name': 'Reject'}]),
            ]:
                update({'sessionUpdate': 'tool_call', 'toolCallId': call_id,
                        'title': 'Run command', 'kind': 'execute', 'status': 'pending',
                        'rawInput': {'CommandLine': command}})
                send({'id': rid, 'method': 'session/request_permission', 'params': {
                    'sessionId': 'native', 'toolCall': {'toolCallId': call_id, 'kind': 'execute'},
                    'options': options}})
                interleaved_pending.add(rid)
            send({'id': 920, 'method': 'elicitation/create', 'params': {
                'sessionId': 'native', 'message': 'Name this run?',
                'requestedSchema': {'type': 'object',
                    'properties': {'name': {'type': 'string', 'minLength': 2}},
                    'required': ['name']}}})
            interleaved_pending.add(920)
            update({'sessionUpdate': 'usage_update', 'used': 1, 'size': 1000})
            continue
        if 'assistant_chunks' in fixture:
            for chunk in fixture['assistant_chunks']:
                update({'sessionUpdate': 'agent_message_chunk',
                        'content': {'type': 'text', 'text': chunk}})
            send({'id': prompt_id, 'result': {'stopReason': fixture.get('stop_reason', 'end_turn')}})
            continue
        if fixture.get('elicitation'):
            send_elicitation(fixture['elicitation'])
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
                'title': fixture.get('tool_title', 'Run command'), 'kind': 'execute', 'status': 'pending',
                'rawInput': {'CommandLine': fixture.get('command', 'printf ok'),
                             'WorkingDirectory': '/tmp/project'}})
        permission_options = (
            [{'optionId': 'always', 'kind': 'allow_always', 'name': 'Allow always'}]
            if fixture.get('always_only') else
            [{'optionId': 'yes', 'kind': 'allow_once', 'name': 'Allow'},
             {'optionId': 'no', 'kind': 'reject_once', 'name': 'Reject'}])
        send({'id': 900, 'method': 'session/request_permission', 'params': {
            'sessionId': 'native', 'toolCall': {'toolCallId': tool_id},
            'options': permission_options}})
        continue
    elif method == 'session/cancel':
        send({'id': prompt_id, 'result': {'stopReason': fixture.get('cancel_stop', 'cancelled')}})
        continue
    elif method == 'session/close':
        break
    elif request_id in interleaved_pending:
        interleaved_pending.remove(request_id)
        expected = {
            900: {'outcome': {'outcome': 'selected', 'optionId': 'native-allow-a'}},
            901: {'outcome': {'outcome': 'selected', 'optionId': 'native-reject-b'}},
            902: {'outcome': {'outcome': 'selected', 'optionId': 'native-allow-c'}},
            920: {'action': 'accept', 'content': {'name': 'Ada'}},
        }[request_id]
        assert request['result'] == expected, request
        if not interleaved_pending:
            send({'id': prompt_id, 'result': {'stopReason': 'end_turn'}})
        continue
    elif request_id == 920:
        expected = fixture['elicitation'].get('expect', {})
        assert request['result'].get('action') == expected.get('action', 'accept'), request['result']
        if 'content' in expected:
            assert request['result'].get('content') == expected['content'], request['result']
        if expected.get('no_content'):
            assert 'content' not in request['result'], request['result']
        if fixture.get('late_question_update'):
            ask = fixture.get('ask_question', {})
            question_tool_id = ask.get('toolCallId', 'call_ask_1')
            update({'sessionUpdate': 'tool_call_update', 'toolCallId': question_tool_id,
                    'status': 'completed'})
            update({'sessionUpdate': 'tool_call_update', 'toolCallId': question_tool_id,
                    'title': 'Run ask_question', 'status': 'in_progress'})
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
        if fixture.get('always_only'):
            assert request['result']['outcome']['optionId'] == 'always', request
        else:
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
    ctx.initial_permission_mode = Some(mode.as_str().into());
    ctx.initial_prompt = Some("Run the command".into());
    ctx
}

fn startup_provider(fixture: Value) -> AcpLaunch {
    let mut launch = provider();
    launch.args.push(fixture.to_string());
    launch
}

// Answers pending requests as the user so setup/mode tests can finish.
// Dedicated tests assert that the runtime itself never auto-approves.
fn fixture_allow_decision(event: &SessionEvent) -> String {
    let options = event.data.as_ref().unwrap()["options"]
        .as_array()
        .unwrap();
    for preferred in ["yes", "once"] {
        if options.iter().any(|option| option["id"] == preferred) {
            return preferred.to_string();
        }
    }
    options
        .iter()
        .find(|option| option["tone"] == "primary")
        .or_else(|| options.first())
        .and_then(|option| option["id"].as_str())
        .unwrap()
        .to_string()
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
                let decision = fixture_allow_decision(&event);
                commands
                    .send(RuntimeCommand::Approve {
                        approval_id: event.data.as_ref().unwrap()["id"].as_str().unwrap().into(),
                        decision,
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

fn composer_mode<'a>(events: &'a [SessionEvent]) -> Option<(&'a str, &'a str)> {
    events.iter().rev().find_map(|event| {
        let options = event
            .data
            .as_ref()?
            .get("composer")?
            .get("options")?
            .as_array()?;
        let mode = options.iter().find(|option| option["category"] == "mode")?;
        Some((mode["id"].as_str()?, mode["currentValue"].as_str()?))
    })
}

fn fallback(events: &[SessionEvent]) -> Option<&Value> {
    events
        .iter()
        .filter(|event| event.kind == SessionEventKind::Notice)
        .find_map(|event| event.data.as_ref()?.get("antigravityPermissionFallback"))
}

fn acp_fallback(events: &[SessionEvent]) -> Option<&Value> {
    events
        .iter()
        .filter(|event| event.kind == SessionEventKind::Notice)
        .find_map(|event| event.data.as_ref()?.get("acpPermissionFallback"))
}

fn automatic_approvals(events: &[SessionEvent]) -> usize {
    events
        .iter()
        .filter(|event| {
            event.kind == SessionEventKind::ApprovalResolved
                && event.data.as_ref().and_then(|data| data["automatic"].as_bool()) == Some(true)
        })
        .count()
}

fn ask_question_tool_rows(events: &[SessionEvent], tool_call_id: &str) -> usize {
    events
        .iter()
        .filter(|event| {
            matches!(
                event.kind,
                SessionEventKind::ToolStarted | SessionEventKind::ToolCompleted
            ) && (event.title.as_deref() == Some("Run ask_question")
                || event
                    .data
                    .as_ref()
                    .and_then(|data| data["itemId"].as_str())
                    == Some(tool_call_id))
        })
        .count()
}

fn permission_notice(events: &[SessionEvent]) -> bool {
    events.iter().any(|event| {
        event.kind == SessionEventKind::Notice
            && event.text.as_deref().is_some_and(|text| {
                text.contains("权限") || text.contains("full-access") || text.contains("default")
            })
    })
}

struct RunningSession {
    commands: mpsc::Sender<RuntimeCommand>,
    events: crate::lifecycle::TestEvents,
    task: tokio::task::JoinHandle<Result<()>>,
    history: Vec<SessionEvent>,
}

async fn start_session(ctx: RuntimeContext, fixture: Value) -> Result<RunningSession> {
    Ok(start_provider(ctx, startup_provider(fixture)))
}

fn start_provider(ctx: RuntimeContext, launch: AcpLaunch) -> RunningSession {
    let (commands, receiver) = mpsc::channel(8);
    let (events, received) = crate::lifecycle::test_channel();
    let task = tokio::spawn(run(ctx, receiver, events, launch));
    RunningSession {
        commands,
        events: received,
        task,
        history: Vec::new(),
    }
}

async fn next_event(session: &mut RunningSession) -> Result<SessionEvent> {
    let event = tokio::time::timeout(Duration::from_secs(5), session.events.recv())
        .await
        .map_err(|_| anyhow::anyhow!("等待 ACP 事件超时"))?
        .ok_or_else(|| anyhow::anyhow!("ACP 事件通道已关闭"))?;
    session.history.push(event.clone());
    Ok(event)
}

async fn await_approval(session: &mut RunningSession) -> Result<SessionEvent> {
    loop {
        let event = next_event(session).await?;
        if event.kind == SessionEventKind::ApprovalRequested {
            return Ok(event);
        }
    }
}

async fn prompt_until_approval(ctx: RuntimeContext, fixture: Value) -> Result<RunningSession> {
    let mut session = start_session(ctx, fixture).await?;
    await_approval(&mut session).await?;
    Ok(session)
}

async fn approve_request(
    commands: &mpsc::Sender<RuntimeCommand>,
    event: &SessionEvent,
    decision: &str,
    content: Option<Value>,
) -> Result<()> {
    let approval_id = event.data.as_ref().unwrap()["id"].as_str().unwrap();
    commands
        .send(RuntimeCommand::Approve {
            approval_id: approval_id.into(),
            decision: decision.into(),
            content,
            reply: None,
        })
        .await?;
    Ok(())
}

fn drain_available(session: &mut RunningSession) {
    while let Ok(event) = session.events.try_recv() {
        session.history.push(event);
    }
}

async fn collect_until_done(session: &mut RunningSession) -> Result<()> {
    let mut completed = session
        .history
        .iter()
        .any(|event| event.kind == SessionEventKind::TurnCompleted);
    loop {
        let event = next_event(session).await?;
        completed |= event.kind == SessionEventKind::TurnCompleted;
        if completed
            && event.kind == SessionEventKind::Status
            && matches!(
                event.status.as_deref(),
                Some("waiting_input" | "failed" | "interrupted")
            )
        {
            return Ok(());
        }
    }
}

async fn stop_session(session: RunningSession) -> Result<()> {
    let _ = session.commands.send(RuntimeCommand::Stop).await;
    let joined = tokio::time::timeout(Duration::from_secs(5), session.task)
        .await
        .map_err(|_| anyhow::anyhow!("ACP 会话停止超时"))?;
    joined??;
    Ok(())
}

async fn wait_for_waiting_input(session: &mut RunningSession) -> Result<()> {
    loop {
        let event = next_event(session).await?;
        if event.kind == SessionEventKind::Status
            && event.status.as_deref() == Some("waiting_input")
        {
            return Ok(());
        }
    }
}

async fn send_prompt(session: &mut RunningSession, text: &str) -> Result<()> {
    session
        .commands
        .send(RuntimeCommand::Send {
            text: text.into(),
            attachments: Vec::new(),
            codex_options: None,
            queue_id: None,
            approval_reviewer: Default::default(),
            event_data: None,
            context_notes: None,
        })
        .await?;
    Ok(())
}

fn native_antigravity_fixture(
    dir: &std::path::Path,
    name: &str,
    advertises_flag: bool,
    marker: &std::path::Path,
) -> Result<PathBuf> {
    std::fs::create_dir_all(dir)?;
    let path = dir.join(name);
    let help = if advertises_flag {
        "  --dangerously-skip-permissions    Auto-approve all tool permission requests"
    } else {
        "  --other-flag    No"
    };
    std::fs::write(
        &path,
        format!(
            "#!/bin/sh\nif [ \"$1\" = \"acp\" ] && [ \"$2\" = \"--help\" ]; then\n  echo 'Usage: antigravity acp'\n  echo '{help}'\n  exit 0\nfi\ntouch '{}'\nexit 1\n",
            marker.display()
        ),
    )?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755))?;
    }
    Ok(path)
}

#[tokio::test]
async fn setup_usage_is_buffered_only_for_the_returned_native_session() -> Result<()> {
    let events = first_prompt_events(
        preset_context(AntigravityPermissionMode::AcceptEdits),
        json!({"early_usage": true, "assistant_chunks": ["ok"]}),
    )
    .await?;
    let usage: Vec<_> = events
        .iter()
        .filter_map(|event| event.data.as_ref()?.pointer("/composer/contextUsage"))
        .collect();
    assert_eq!(
        usage,
        vec![&json!({"usedTokens": 1, "contextWindowTokens": 1000})]
    );
    Ok(())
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
        composer_mode(&events),
        Some(("permissions", "accept-edits"))
    );
    assert!(fallback(&events).is_none());
    assert_eq!(automatic_approvals(&events), 0);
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
    assert_eq!(composer_mode(&events), Some(("permissions", "plan")));
    assert!(fallback(&events).is_none());
    assert_eq!(automatic_approvals(&events), 0);
    Ok(())
}

#[tokio::test]
async fn agent_native_modes_ignore_legacy_switches_and_preserve_unknown_ids() -> Result<()> {
    for (runtime, mode) in [
        (RuntimeKind::Antigravity, "turbo"),
        (RuntimeKind::Antigravity, "plan"),
        (RuntimeKind::Claude, "bypassPermissions"),
        (RuntimeKind::Claude, "future-mode"),
        (RuntimeKind::Dsh, "full-access"),
    ] {
        let mut ctx = preset_context(AntigravityPermissionMode::Default);
        ctx.agent.runtime = runtime;
        ctx.initial_permission_mode = Some(mode.into());
        ctx.agent.permissions.can_write = false;
        ctx.agent.permissions.can_run_commands = false;
        ctx.agent.permissions.can_network = false;
        let events = first_prompt_events(ctx, json!({
            "mode_id":"tool-mode", "mode":"default", "modes":["default", mode],
            "expected_config":[["tool-mode", mode]]
        })).await?;
        assert_eq!(composer_mode(&events), Some(("tool-mode", mode)));
        assert!(acp_fallback(&events).is_none());
        assert_eq!(automatic_approvals(&events), 0);
    }
    Ok(())
}

#[tokio::test]
async fn native_full_access_applies_when_offered_and_keeps_approvals_manual() -> Result<()> {
    let mut ctx = preset_context(AntigravityPermissionMode::FullAccess);
    ctx.agent.permissions.can_network = true;
    let events = first_prompt_events(
        ctx,
        json!({
            "modes": ["default", "accept-edits", "auto", "plan", "full-access"],
            "expected_config": [["mode", "full-access"]],
        }),
    )
    .await?;
    assert_eq!(composer_mode(&events), Some(("mode", "full-access")));
    assert!(fallback(&events).is_none());
    assert!(events
        .iter()
        .any(|event| event.kind == SessionEventKind::ApprovalRequested));
    assert_eq!(automatic_approvals(&events), 0);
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
            composer_mode(&events),
            effective.map(|mode| ("mode", mode))
        );
        assert_eq!(
            fallback(&events).unwrap()["effectiveMode"],
            json!(effective)
        );
        assert_eq!(automatic_approvals(&events), 0);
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
async fn rejected_default_notifies_once_without_overwriting_provider_mode() -> Result<()> {
    let ctx = preset_context(AntigravityPermissionMode::AcceptEdits);
    let events = first_prompt_events(ctx, json!({
        "mode":"auto", "reject_modes":["accept-edits", "default"]
    })).await?;
    assert_eq!(fallback(&events).unwrap()["effectiveMode"], "auto");
    assert_eq!(events.iter().filter(|event| fallback(std::slice::from_ref(*event)).is_some()).count(), 1);
    Ok(())
}

#[tokio::test]
async fn restored_native_full_access_applies_before_prompt_and_preserves_sparse_tool_details() -> Result<()> {
    let mut ctx = composer_context(std::env::temp_dir());
    ctx.agent.permissions.can_network = true;
    ctx.initial_prompt = Some("Run the command".into());
    ctx.acp_options = vec![AcpOptionSelection {
        config_id: "mode".into(),
        value: "full-access".into(),
    }];
    let events = first_prompt_events(
        ctx,
        json!({
            "modes": ["default", "accept-edits", "auto", "plan", "full-access"],
            "expected_config": [["mode", "full-access"]],
        }),
    )
    .await?;
    assert_eq!(composer_mode(&events), Some(("mode", "full-access")));
    assert!(fallback(&events).is_none());
    assert!(events
        .iter()
        .any(|event| event.kind == SessionEventKind::ApprovalRequested));
    assert_eq!(automatic_approvals(&events), 0);
    let tool = events
        .iter()
        .find(|event| event.kind == SessionEventKind::ToolCompleted)
        .unwrap();
    assert_eq!(tool.title.as_deref(), Some("printf ok"));
    assert_eq!(tool.tool.as_deref(), Some("bash"));
    assert_eq!(tool.text.as_deref(), Some("ok"));
    assert_eq!(tool.data.as_ref().unwrap()["cwd"], "/tmp/project");
    assert_eq!(tool.data.as_ref().unwrap()["exitCode"], 0);
    let plan = events
        .iter()
        .find(|event| event.kind == SessionEventKind::Plan)
        .unwrap();
    assert_eq!(
        plan.data.as_ref().unwrap()["steps"][0]["status"],
        "completed"
    );
    Ok(())
}

#[tokio::test]
async fn saved_full_access_falls_back_when_provider_does_not_offer_it() -> Result<()> {
    for (fixture, expected_mode, expected_state) in [
        (
            json!({
                "mode": "accept-edits",
                "modes": ["default", "accept-edits", "auto", "plan"],
                "expected_config": [],
            }),
            "accept-edits",
            "当前模式为 accept-edits",
        ),
        (
            json!({
                "mode": "plan",
                "modes": ["plan"],
                "expected_config": [],
            }),
            "plan",
            "当前模式为 plan",
        ),
    ] {
        let mut ctx = composer_context(std::env::temp_dir());
        ctx.agent.permissions.can_network = true;
        ctx.initial_prompt = Some("Run the command".into());
        ctx.acp_options = vec![AcpOptionSelection {
            config_id: "mode".into(),
            value: "full-access".into(),
        }];
        let events = first_prompt_events(ctx, fixture).await?;
        assert_eq!(composer_mode(&events), Some(("mode", expected_mode)));
        let notices: Vec<_> = events
            .iter()
            .filter(|event| {
                event.kind == SessionEventKind::Notice
                    && event
                        .data
                        .as_ref()
                        .and_then(|data| data.get("acpPermissionFallback"))
                        .is_some()
            })
            .collect();
        assert_eq!(notices.len(), 1, "{expected_mode}");
        let fallback = fallback(&events).expect("saved mode fallback");
        assert_eq!(fallback["requestedMode"], "full-access");
        assert_eq!(fallback["effectiveMode"], expected_mode);
        assert_eq!(fallback["reason"], "unavailable");
        assert_eq!(fallback["runtime"], "antigravity");
        assert_eq!(fallback["configId"], "mode");
        assert_eq!(fallback["saved"], true);
        assert_eq!(fallback["confirmed"], true);
        let text = notices[0].text.as_deref().unwrap();
        assert!(text.contains(expected_state), "{text}");
        assert!(text.contains("旧版完全访问模式"), "{text}");
        assert!(!text.contains("新建会话"), "{text}");
        assert!(text.contains("会话空闲时"), "{text}");
        assert!(text.contains("重连原会话"), "{text}");
        assert!(text.contains("显式选择"), "{text}");
        assert!(text.contains("不会自动提权"), "{text}");
        assert!(events
            .iter()
            .any(|event| event.kind == SessionEventKind::ApprovalRequested));
        assert_eq!(automatic_approvals(&events), 0);
    }
    Ok(())
}

#[tokio::test]
async fn repeated_saved_full_access_fallbacks_only_notify_once() -> Result<()> {
    let mut ctx = composer_context(std::env::temp_dir());
    ctx.agent.permissions.can_network = true;
    ctx.initial_prompt = Some("Run the command".into());
    ctx.acp_options = vec![
        AcpOptionSelection {
            config_id: "mode".into(),
            value: "full-access".into(),
        },
        AcpOptionSelection {
            config_id: "mode".into(),
            value: "full-access".into(),
        },
    ];
    let events = first_prompt_events(
        ctx,
        json!({
            "mode": "accept-edits",
            "modes": ["default", "accept-edits", "auto", "plan"],
            "expected_config": [],
        }),
    )
    .await?;
    assert_eq!(composer_mode(&events), Some(("mode", "accept-edits")));
    let notices = events
        .iter()
        .filter(|event| {
            event.kind == SessionEventKind::Notice
                && event
                    .data
                    .as_ref()
                    .and_then(|data| data.get("acpPermissionFallback"))
                    .is_some()
        })
        .count();
    assert_eq!(notices, 1);
    assert_eq!(automatic_approvals(&events), 0);
    Ok(())
}

#[tokio::test]
async fn provider_offered_full_access_is_not_treated_as_legacy() -> Result<()> {
    let mut ctx = composer_context(std::env::temp_dir());
    ctx.agent.permissions.can_network = false;
    ctx.initial_prompt = Some("Run the command".into());
    ctx.acp_options = vec![AcpOptionSelection {
        config_id: "mode".into(),
        value: "full-access".into(),
    }];
    let events = first_prompt_events(
        ctx,
        json!({
            "mode": "accept-edits",
            "modes": ["default", "accept-edits", "auto", "plan", "full-access"],
            "expected_config": [["mode", "full-access"]],
        }),
    )
    .await?;
    assert_eq!(composer_mode(&events), Some(("mode", "full-access")));
    assert!(fallback(&events).is_none());
    assert_eq!(automatic_approvals(&events), 0);
    Ok(())
}

#[tokio::test]
async fn persisted_safe_mode_loads_without_repeating_the_fallback_notice() -> Result<()> {
    for (mode, modes) in [
        ("default", json!(["default", "accept-edits", "auto", "plan"])),
        ("plan", json!(["plan"])),
    ] {
        let mut ctx = composer_context(std::env::temp_dir());
        ctx.agent.permissions.can_network = true;
        ctx.initial_prompt = Some("Run the command".into());
        ctx.acp_options = vec![AcpOptionSelection {
            config_id: "mode".into(),
            value: mode.into(),
        }];
        let events = first_prompt_events(
            ctx,
            json!({
                "mode": mode,
                "modes": modes,
                "expected_config": [["mode", mode]],
            }),
        )
        .await?;
        assert_eq!(composer_mode(&events), Some(("mode", mode)));
        assert!(fallback(&events).is_none());
        assert_eq!(automatic_approvals(&events), 0);
    }
    Ok(())
}

#[tokio::test]
async fn antigravity_launch_access_supported_checks_native_entry_help_and_permissions() -> Result<()>
{
    let root = std::env::temp_dir().join(format!("agenta-launch-access-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root)?;
    let marker = root.join("unexpected-invocation");
    let native = native_antigravity_fixture(&root, "antigravity", true, &marker)?;
    let bridge =
        native_antigravity_fixture(&root.join("bridge"), "antigravity-acp", true, &marker)?;
    let no_flag = native_antigravity_fixture(&root.join("no-flag"), "antigravity", false, &marker)?;

    let mut ctx = composer_context(root.clone());
    ctx.agent.runtime = RuntimeKind::Antigravity;
    ctx.agent.permissions = all_permissions();
    ctx.runtime_env.insert(
        crate::runtime_env::BINARY_OVERRIDE.into(),
        native.to_string_lossy().into_owned(),
    );
    assert!(antigravity_launch_access_supported(&ctx).await);
    assert!(
        !marker.exists(),
        "capability check must only run acp --help"
    );
    assert!(
        !root.join("runtimes").exists(),
        "capability check must not prepare session directories"
    );

    // Resume contexts reuse the same native launch capability.
    ctx.resume_session_id = Some("native".into());
    ctx.acp_options = vec![AcpOptionSelection {
        config_id: "mode".into(),
        value: ag::NATIVE_FULL_ACCESS.into(),
    }];
    let mut launch = AcpLaunch {
        unset_env: &[],
        program: native.to_string_lossy().into_owned(),
        args: vec!["acp".into()],
        env: Vec::new(),
        label: "Antigravity ACP".into(),
    };
    assert!(apply_antigravity_native_full_access(&mut launch, true, true, &ctx).await);
    assert!(launch
        .args
        .iter()
        .any(|arg| arg == ag::NATIVE_FULL_ACCESS_FLAG));
    assert!(!marker.exists());

    ctx.runtime_env.insert(
        crate::runtime_env::BINARY_OVERRIDE.into(),
        bridge.to_string_lossy().into_owned(),
    );
    assert!(!antigravity_launch_access_supported(&ctx).await);
    assert!(!marker.exists(), "bridge must never be executed");

    ctx.runtime_env.insert(
        crate::runtime_env::BINARY_OVERRIDE.into(),
        no_flag.to_string_lossy().into_owned(),
    );
    assert!(!antigravity_launch_access_supported(&ctx).await);

    ctx.runtime_env.insert(
        crate::runtime_env::BINARY_OVERRIDE.into(),
        native.to_string_lossy().into_owned(),
    );
    ctx.agent.permissions.can_network = false;
    assert!(antigravity_launch_access_supported(&ctx).await);
    let agy = native_antigravity_fixture(&root, "agy", true, &marker)?;
    let alias = root.join("local-acp");
    std::os::unix::fs::symlink(&agy, &alias)?;
    for path in [&agy, &alias] {
        ctx.runtime_env.insert(crate::runtime_env::BINARY_OVERRIDE.into(), path.display().to_string());
        assert!(antigravity_launch_access_supported(&ctx).await);
    }

    ctx.agent.permissions = all_permissions();
    ctx.agent.runtime = RuntimeKind::Dsh;
    assert!(!antigravity_launch_access_supported(&ctx).await);

    let _ = std::fs::remove_dir_all(root);
    Ok(())
}

fn reconnect_context(mode: &str) -> RuntimeContext {
    let mut ctx = composer_context(std::env::temp_dir());
    ctx.agent.permissions = all_permissions();
    ctx.resume_session_id = Some("native".into());
    ctx.send_initial_prompt = false;
    ctx.acp_options = vec![AcpOptionSelection {
        config_id: "mode".into(),
        value: mode.into(),
    }];
    ctx
}

#[tokio::test]
async fn resumed_session_keeps_mcp_reports_effective_mode_and_forwards_approvals() -> Result<()> {
    for mode in [ag::NATIVE_FULL_ACCESS, "default"] {
        let mut ctx = reconnect_context(mode);
        ctx.mcp = Some(crate::manager::McpBridge {
            member: false,
            has_todo: true,
            command: "fixture".into(),
            port: 0,
        });
        let full = mode == ag::NATIVE_FULL_ACCESS;
        let mut launch = startup_provider(json!({
            "modes": ["default", "accept-edits", "auto", "plan", "full-access"],
            "mode": "full-access",
            "require_resume": true,
            "require_resume_mcp": true,
            "expected_config": if full { json!([]) } else { json!([["mode", "default"]]) },
        }));
        if full {
            launch
                .args
                .push(ag::NATIVE_FULL_ACCESS_FLAG.into());
        }
        let mut session = start_provider(ctx, launch);
        wait_for_waiting_input(&mut session).await?;
        assert_eq!(composer_mode(&session.history), Some(("mode", mode)));
        assert!(fallback(&session.history).is_none());
        assert!(!session.history.iter().any(|event| {
            event
                .text
                .as_deref()
                .is_some_and(|text| text.contains("新建会话"))
        }));

        // The provider can still request a decision, even with the launch flag.
        send_prompt(&mut session, "Run the command").await?;
        let approval = await_approval(&mut session).await?;
        let decision = fixture_allow_decision(&approval);
        approve_request(&session.commands, &approval, &decision, None).await?;
        collect_until_done(&mut session).await?;
        assert_eq!(automatic_approvals(&session.history), 0);
        assert_eq!(
            turn_completed(&session.history).status.as_deref(),
            Some("end_turn")
        );
        stop_session(session).await?;
    }
    Ok(())
}

#[tokio::test]
async fn waking_with_an_unconfirmed_downgrade_never_becomes_ready() -> Result<()> {
    for (id, modes) in [
        ("mode", json!(["full-access", "plan"])),
        ("mode", json!(["full-access"])),
        ("tool-mode", json!(["full-access", "plan"])),
    ] {
        let mut ctx = reconnect_context("plan");
        ctx.acp_options[0].config_id = id.into();
        let launch = startup_provider(json!({
            "mode": "full-access", "modes": modes, "reject_modes": ["plan"],
            "require_resume": true,
        }));
        let (_commands, receiver) = mpsc::channel(4);
        let (events, mut received) = crate::lifecycle::test_channel();
        let error = tokio::time::timeout(Duration::from_secs(5), run(ctx, receiver, events, launch))
            .await?
            .unwrap_err();
        while let Ok(event) = received.try_recv() {
            assert_ne!(event.status.as_deref(), Some("waiting_input"));
            assert!(event.data.as_ref().and_then(|v| v.pointer("/composer/permissionMode")).is_none());
        }
        assert!(format!("{error:#}").contains("权限模式，消息尚未发送"), "{error:#}");
    }
    Ok(())
}

#[tokio::test]
async fn resumed_native_full_access_rejects_a_replacement_session() -> Result<()> {
    let ctx = reconnect_context(ag::NATIVE_FULL_ACCESS);
    let mut launch = startup_provider(json!({
        "modes": ["default", "full-access"],
        "require_resume": true,
        "resume_session_id": "replacement",
    }));
    launch
        .args
        .push(ag::NATIVE_FULL_ACCESS_FLAG.into());
    let (_commands, receiver) = mpsc::channel(4);
    let (events, _received) = crate::lifecycle::test_channel();
    let error = tokio::time::timeout(Duration::from_secs(5), run(ctx, receiver, events, launch))
        .await?
        .unwrap_err();
    assert!(format!("{error:#}").contains("不同的会话"), "{error:#}");
    Ok(())
}

#[tokio::test]
async fn native_full_access_runtime_switch_points_to_idle_reconnect() -> Result<()> {
    let full = ag::NATIVE_FULL_ACCESS;
    for (current, target) in [("default", full), (full, "default")] {
        let mut launch = startup_provider(json!({"modes": ["default", "full-access"]}));
        if current == full {
            launch
                .args
                .push(ag::NATIVE_FULL_ACCESS_FLAG.into());
        }
        let mut session = start_provider(reconnect_context(current), launch);
        wait_for_waiting_input(&mut session).await?;
        let (reply, confirmed) = tokio::sync::oneshot::channel();
        session
            .commands
            .send(RuntimeCommand::ConfigureAcpOption {
                config_id: "mode".into(),
                value: target.into(),
                reply,
            })
            .await?;
        let error = confirmed.await?.unwrap_err().to_string();
        assert!(
            error.contains("会话空闲") && error.contains("重连原会话"),
            "{error}"
        );
        stop_session(session).await?;
    }
    Ok(())
}

#[tokio::test]
async fn command_approval_title_is_shortened_only_when_it_duplicates_the_command() -> Result<()> {
    for (command, tool_title, expected_title) in [
        ("printf ok", "printf ok", "需要批准：执行命令"),
        ("printf ok", "Run command", "需要批准：Run command"),
        ("echo 'a b' && pwd", "echo 'a b' && pwd", "需要批准：执行命令"),
    ] {
        let mut ctx = composer_context(std::env::temp_dir());
        ctx.initial_prompt = Some("Run the command".into());
        let events = first_prompt_events(
            ctx,
            json!({
                "command": command,
                "tool_title": tool_title,
                "modes": ["default", "accept-edits"],
            }),
        )
        .await?;
        let approval = events
            .iter()
            .find(|event| event.kind == SessionEventKind::ApprovalRequested)
            .expect("command approval");
        assert_eq!(approval.title.as_deref(), Some(expected_title));
        let data = approval.data.as_ref().unwrap();
        assert_eq!(data["title"], expected_title);
        assert_eq!(data["kind"], "command");
        assert_eq!(data["command"], command);
        let options: Vec<_> = data["options"]
            .as_array()
            .unwrap()
            .iter()
            .map(|option| {
                (
                    option["id"].as_str().unwrap(),
                    option["label"].as_str().unwrap(),
                )
            })
            .collect();
        assert_eq!(options, [("yes", "Allow"), ("no", "Reject")]);
        assert_eq!(automatic_approvals(&events), 0);
    }
    Ok(())
}

#[tokio::test]
async fn mcp_tool_approvals_are_manual_without_fabricated_read_grant() -> Result<()> {
    let mut ctx = composer_context(std::env::temp_dir());
    ctx.initial_prompt = Some("Check assignments".into());
    ctx.mcp = Some(crate::manager::McpBridge {
        member: false,
        has_todo: true,
        command: "fixture".into(),
        port: 0,
    });
    let events = first_prompt_events(ctx, json!({"mcp": true})).await?;
    let requested: Vec<_> = events
        .iter()
        .filter(|event| event.kind == SessionEventKind::ApprovalRequested)
        .collect();
    assert_eq!(requested.len(), 3);
    assert_eq!(
        requested
            .iter()
            .map(|event| event.data.as_ref().unwrap()["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["910", "911", "912"]
    );
    for event in requested {
        let ids: Vec<_> = event.data.as_ref().unwrap()["options"]
            .as_array()
            .unwrap()
            .iter()
            .map(|option| option["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids, ["always", "once"]);
    }
    assert_eq!(
        events
            .iter()
            .filter(|event| event.kind == SessionEventKind::ApprovalResolved)
            .count(),
        3
    );
    assert_eq!(automatic_approvals(&events), 0);
    assert_eq!(turn_completed(&events).status.as_deref(), Some("end_turn"));
    Ok(())
}

#[tokio::test]
async fn generic_accept_does_not_select_allow_always() -> Result<()> {
    let mut ctx = composer_context(std::env::temp_dir());
    ctx.initial_prompt = Some("Run the command".into());
    let mut session = prompt_until_approval(ctx, json!({"always_only": true})).await?;
    let approval = session.history.last().unwrap().clone();
    let ids: Vec<_> = approval.data.as_ref().unwrap()["options"]
        .as_array()
        .unwrap()
        .iter()
        .map(|option| option["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, ["always"]);
    let (reply, acknowledgement) = tokio::sync::oneshot::channel();
    session
        .commands
        .send(RuntimeCommand::Approve {
            approval_id: approval.data.as_ref().unwrap()["id"].as_str().unwrap().into(),
            decision: "accept".into(),
            content: None,
            reply: Some(reply),
        })
        .await?;
    assert!(acknowledgement.await?.is_err());
    drain_available(&mut session);
    assert!(!session
        .history
        .iter()
        .any(|event| event.kind == SessionEventKind::ApprovalResolved));
    approve_request(&session.commands, &approval, "always", None).await?;
    collect_until_done(&mut session).await?;
    assert_eq!(automatic_approvals(&session.history), 0);
    assert_eq!(
        turn_completed(&session.history).status.as_deref(),
        Some("end_turn")
    );
    stop_session(session).await
}

#[tokio::test]
async fn native_full_access_switch_keeps_pending_approval_manual() -> Result<()> {
    let mut ctx = composer_context(std::env::temp_dir());
    ctx.initial_prompt = Some("Run command".into());
    ctx.agent.permissions.can_network = true;
    let mut session = prompt_until_approval(
        ctx,
        json!({"modes": ["default", "accept-edits", "auto", "plan", "full-access"]}),
    )
    .await?;
    let approval = session.history.last().unwrap().clone();
    let (reply, confirmed) = tokio::sync::oneshot::channel();
    session
        .commands
        .send(RuntimeCommand::ConfigureAcpOption {
            config_id: "mode".into(),
            value: "full-access".into(),
            reply,
        })
        .await?;
    let confirmation = confirmed.await??;
    assert!(confirmation
        .selections
        .iter()
        .any(|selection| selection.config_id == "mode" && selection.value == "full-access"));
    drain_available(&mut session);
    assert_eq!(composer_mode(&session.history), Some(("mode", "full-access")));
    assert!(!session
        .history
        .iter()
        .any(|event| event.kind == SessionEventKind::ApprovalResolved));
    approve_request(&session.commands, &approval, "yes", None).await?;
    collect_until_done(&mut session).await?;
    let resolved: Vec<_> = session
        .history
        .iter()
        .filter(|event| event.kind == SessionEventKind::ApprovalResolved)
        .collect();
    assert_eq!(resolved.len(), 1);
    assert_eq!(resolved[0].data.as_ref().unwrap()["decision"], "yes");
    assert_eq!(automatic_approvals(&session.history), 0);
    assert_eq!(
        turn_completed(&session.history).status.as_deref(),
        Some("end_turn")
    );
    stop_session(session).await
}

#[tokio::test]
async fn permission_modes_change_while_a_tool_is_waiting_for_approval() -> Result<()> {
    let mut ctx = composer_context(std::env::temp_dir());
    ctx.agent.permissions.can_network = true;
    ctx.initial_prompt = Some("Run the command".into());
    let mut session = prompt_until_approval(ctx, json!({})).await?;
    let approval = session.history.last().unwrap().clone();
    for (value, expected) in [
        ("unsupported", None),
        ("full-access", None),
        ("auto", Some("auto")),
        ("accept-edits", Some("accept-edits")),
    ] {
        let (reply, acknowledgement) = tokio::sync::oneshot::channel();
        session
            .commands
            .send(RuntimeCommand::ConfigureAcpOption {
                config_id: "mode".into(),
                value: value.into(),
                reply,
            })
            .await?;
        let result = acknowledgement.await?;
        match expected {
            Some(mode) => {
                let confirmation = result?;
                assert!(confirmation
                    .selections
                    .iter()
                    .any(|selection| selection.config_id == "mode" && selection.value == mode));
            }
            None => assert!(result.is_err(), "{value} must not be offered"),
        }
        drain_available(&mut session);
        assert_eq!(automatic_approvals(&session.history), 0);
        assert!(!session
            .history
            .iter()
            .any(|event| event.kind == SessionEventKind::ApprovalResolved));
    }
    assert_eq!(
        composer_mode(&session.history),
        Some(("mode", "accept-edits"))
    );
    approve_request(&session.commands, &approval, "yes", None).await?;
    collect_until_done(&mut session).await?;
    let resolved: Vec<_> = session
        .history
        .iter()
        .filter(|event| event.kind == SessionEventKind::ApprovalResolved)
        .collect();
    assert_eq!(resolved.len(), 1);
    assert_eq!(resolved[0].data.as_ref().unwrap()["decision"], "yes");
    assert_eq!(automatic_approvals(&session.history), 0);
    assert_eq!(
        turn_completed(&session.history).status.as_deref(),
        Some("end_turn")
    );
    stop_session(session).await
}

#[tokio::test]
async fn native_mode_switch_does_not_resolve_pending_requests() -> Result<()> {
    let mut ctx = composer_context(std::env::temp_dir());
    ctx.initial_prompt = Some("Run the command".into());
    let mut session = prompt_until_approval(
        ctx,
        json!({"modes": ["default", "accept-edits", "auto", "full-access"]}),
    )
    .await?;
    let approval = session.history.last().unwrap().clone();
    for (value, allowed) in [
        ("accept-edits", true),
        ("auto", true),
        ("full-access", true),
    ] {
        let (reply, acknowledgement) = tokio::sync::oneshot::channel();
        session
            .commands
            .send(RuntimeCommand::ConfigureAcpOption {
                config_id: "mode".into(),
                value: value.into(),
                reply,
            })
            .await?;
        let result = acknowledgement.await?;
        assert_eq!(
            result.is_ok(),
            allowed,
            "{value} permission intersection: {result:?}"
        );
        drain_available(&mut session);
        assert!(!session
            .history
            .iter()
            .any(|event| event.kind == SessionEventKind::ApprovalResolved));
    }
    approve_request(&session.commands, &approval, "yes", None).await?;
    collect_until_done(&mut session).await?;
    assert_eq!(automatic_approvals(&session.history), 0);
    assert_eq!(
        turn_completed(&session.history).status.as_deref(),
        Some("end_turn")
    );
    stop_session(session).await
}

#[tokio::test]
async fn native_full_access_keeps_user_input_interactive() -> Result<()> {
    let mut ctx = preset_context(AntigravityPermissionMode::FullAccess);
    ctx.agent.permissions.can_network = true;
    ctx.initial_prompt = Some("Ask a question".into());
    let mut session = prompt_until_approval(
        ctx,
        json!({
            "modes": ["default", "accept-edits", "auto", "plan", "full-access"],
            "expected_config": [["mode", "full-access"]],
        }),
    )
    .await?;
    let approval = session.history.last().unwrap();
    assert_eq!(approval.data.as_ref().unwrap()["kind"], "user_input");
    assert_eq!(
        composer_mode(&session.history),
        Some(("mode", "full-access"))
    );
    assert_eq!(automatic_approvals(&session.history), 0);
    let decision = fixture_allow_decision(approval);
    approve_request(&session.commands, approval, &decision, None).await?;
    collect_until_done(&mut session).await?;
    assert_eq!(automatic_approvals(&session.history), 0);
    assert_eq!(
        turn_completed(&session.history).status.as_deref(),
        Some("end_turn")
    );
    stop_session(session).await
}

#[tokio::test]
async fn dsh_native_modes_switch_without_auto_approving_pending_request() -> Result<()> {
    let mut ctx = composer_context(std::env::temp_dir());
    ctx.agent.runtime = RuntimeKind::Dsh;
    ctx.initial_prompt = Some("Run the command".into());
    let mut session =
        prompt_until_approval(ctx, json!({"modes": [], "expected_config": []})).await?;
    let approval = session.history.last().unwrap().clone();
    assert!(session.history.iter().all(|event| event
        .data
        .as_ref()
        .and_then(|data| data.pointer("/composer/permissionMode"))
        .is_none()));
    for value in ["auto", "full-access"] {
        let (reply, acknowledgement) = tokio::sync::oneshot::channel();
        session
            .commands
            .send(RuntimeCommand::ConfigureAcpOption {
                config_id: "mode".into(),
                value: value.into(),
                reply,
            })
            .await?;
        assert!(
            acknowledgement.await?.is_err(),
            "{value} must not be invented"
        );
    }
    drain_available(&mut session);
    assert!(!session
        .history
        .iter()
        .any(|event| event.kind == SessionEventKind::ApprovalResolved));
    approve_request(&session.commands, &approval, "yes", None).await?;
    collect_until_done(&mut session).await?;
    assert_eq!(automatic_approvals(&session.history), 0);
    assert_eq!(
        turn_completed(&session.history).status.as_deref(),
        Some("end_turn")
    );
    stop_session(session).await?;

    let mut ctx = composer_context(std::env::temp_dir());
    ctx.agent.runtime = RuntimeKind::Dsh;
    ctx.agent.permissions.can_network = true;
    ctx.initial_prompt = Some("Run the command".into());
    let mut session = prompt_until_approval(
        ctx,
        json!({"modes": ["default", "accept-edits", "full-access"]}),
    )
    .await?;
    let approval = session.history.last().unwrap().clone();
    for value in ["accept-edits", "full-access"] {
        let (reply, acknowledgement) = tokio::sync::oneshot::channel();
        session
            .commands
            .send(RuntimeCommand::ConfigureAcpOption {
                config_id: "mode".into(),
                value: value.into(),
                reply,
            })
            .await?;
        let confirmation = acknowledgement.await??;
        assert!(confirmation
            .selections
            .iter()
            .any(|selection| selection.config_id == "mode" && selection.value == value));
        drain_available(&mut session);
        assert!(!session
            .history
            .iter()
            .any(|event| event.kind == SessionEventKind::ApprovalResolved));
    }
    assert_eq!(
        composer_mode(&session.history),
        Some(("mode", "full-access"))
    );
    approve_request(&session.commands, &approval, "yes", None).await?;
    collect_until_done(&mut session).await?;
    let resolved: Vec<_> = session
        .history
        .iter()
        .filter(|event| event.kind == SessionEventKind::ApprovalResolved)
        .collect();
    assert_eq!(resolved.len(), 1);
    assert_eq!(resolved[0].data.as_ref().unwrap()["decision"], "yes");
    assert_eq!(automatic_approvals(&session.history), 0);
    assert_eq!(
        turn_completed(&session.history).status.as_deref(),
        Some("end_turn")
    );
    stop_session(session).await
}

#[tokio::test]
async fn dsh_initial_permission_mode_uses_native_selector_and_falls_back() -> Result<()> {
    let mut allowed_ctx = composer_context(std::env::temp_dir());
    allowed_ctx.agent.runtime = RuntimeKind::Dsh;
    allowed_ctx.agent.permissions.can_network = true;
    allowed_ctx.agent.dsh_permission_mode = Some(DshPermissionMode::FullAccess);
    allowed_ctx.initial_permission_mode = Some(DshPermissionMode::FullAccess.as_str().into());
    allowed_ctx.initial_prompt = Some("Run the command".into());
    let allowed_events = first_prompt_events(
        allowed_ctx,
        json!({
            "modes": ["default", "accept-edits", "full-access"],
            "expected_config": [["mode", "full-access"]],
        }),
    )
    .await?;
    assert_eq!(
        composer_mode(&allowed_events),
        Some(("mode", "full-access"))
    );
    assert!(!permission_notice(&allowed_events));
    assert!(allowed_events
        .iter()
        .any(|event| event.kind == SessionEventKind::ApprovalRequested));
    assert_eq!(automatic_approvals(&allowed_events), 0);
    assert_eq!(
        turn_completed(&allowed_events).status.as_deref(),
        Some("end_turn")
    );

    let mut missing = composer_context(std::env::temp_dir());
    missing.agent.runtime = RuntimeKind::Dsh;
    missing.initial_permission_mode = Some("full-access".into());
    missing.initial_prompt = Some("Run the command".into());
    let events = first_prompt_events(missing, json!({
        "mode":"accept-edits", "modes":["default","accept-edits"], "expected_config":[]
    })).await?;
    assert_eq!(composer_mode(&events), Some(("mode", "accept-edits")));
    let notice = acp_fallback(&events).expect("ACP fallback data");
    assert_eq!(notice["requestedMode"], "full-access");
    assert_eq!(notice["effectiveMode"], "accept-edits");
    assert_eq!(notice["reason"], "unavailable");
    assert_eq!(automatic_approvals(&events), 0);

    let mut ctx = composer_context(std::env::temp_dir());
    ctx.agent.runtime = RuntimeKind::Dsh;
    ctx.agent.permissions.can_network = true;
    ctx.agent.dsh_permission_mode = Some(DshPermissionMode::FullAccess);
    ctx.initial_permission_mode = Some(DshPermissionMode::FullAccess.as_str().into());
    ctx.initial_prompt = Some("Run the command".into());
    let events = first_prompt_events(ctx, json!({"modes": [], "expected_config": []})).await?;
    assert_eq!(composer_mode(&events), None);
    assert!(events.iter().all(|event| event
        .data
        .as_ref()
        .and_then(|data| data.pointer("/composer/permissionMode"))
        .is_none()));
    assert!(permission_notice(&events));
    let notice = acp_fallback(&events).expect("ACP fallback data");
    assert_eq!(notice["requestedMode"], "full-access");
    assert!(notice["effectiveMode"].is_null());
    assert_eq!(notice["reason"], "unavailable");
    assert!(fallback(&events).is_none());
    assert!(events
        .iter()
        .any(|event| event.kind == SessionEventKind::ApprovalRequested));
    assert_eq!(automatic_approvals(&events), 0);
    Ok(())
}

#[tokio::test]
async fn claude_ask_user_question_form_keeps_descriptions_and_question_copy() -> Result<()> {
    let mut ctx = composer_context(std::env::temp_dir());
    ctx.agent.runtime = RuntimeKind::Claude;
    ctx.agent.name = "Claude".into();
    ctx.initial_prompt = Some("Ask me".into());
    let fixture = json!({
        "modes": [],
        "assert_elicitation_capability": true,
        "elicitation": {
            "toolCallId": "toolu_ask_123",
            "message": "Please answer the following questions.",
            "requestedSchema": {
                "type": "object",
                "properties": {
                    "question_0": {
                        "type": "string",
                        "title": "Environment",
                        "description": "Which environment should I target?",
                        "oneOf": [
                            {
                                "const": "Staging",
                                "title": "Staging",
                                "description": "Deploy to the staging cluster first."
                            },
                            {
                                "const": "Production",
                                "title": "Production",
                                "description": "Deploy directly to production."
                            }
                        ]
                    },
                    "question_0_custom": {
                        "type": "string",
                        "title": "Other",
                        "description": "Type your own answer, or add a note to the option you chose above (optional)."
                    },
                    "question_1": {
                        "type": "array",
                        "title": "Checks",
                        "description": "Which checks should I run?",
                        "items": {
                            "anyOf": [
                                {
                                    "const": "Unit tests",
                                    "title": "Unit tests",
                                    "description": "Run the unit test suite."
                                },
                                {
                                    "const": "Lint",
                                    "title": "Lint",
                                    "description": "Run formatting and lint checks."
                                }
                            ]
                        }
                    },
                    "question_1_custom": {
                        "type": "string",
                        "title": "Other",
                        "description": "Type your own answer to add to your selection above (optional)."
                    }
                }
            },
            "expect": {
                "action": "accept",
                "content": {"question_0": "Staging"}
            }
        }
    });
    let mut session = start_session(ctx, fixture).await?;
    let requested = await_approval(&mut session).await?;
    let data = requested.data.as_ref().unwrap();
    assert_eq!(data["kind"], "elicitation");
    assert_eq!(data["title"], "Claude 向你提问");
    let option_ids: Vec<_> = data["options"]
        .as_array()
        .unwrap()
        .iter()
        .map(|option| option["id"].as_str().unwrap())
        .collect();
    assert_eq!(option_ids, ["accept", "decline", "cancel"]);
    let option_labels: Vec<_> = data["options"]
        .as_array()
        .unwrap()
        .iter()
        .map(|option| option["label"].as_str().unwrap())
        .collect();
    assert_eq!(option_labels, ["提交回答", "跳过", "取消"]);
    assert_eq!(data["elicitation"]["mode"], "form");
    let fields = data["elicitation"]["fields"].as_array().unwrap();
    let field = |name: &str| {
        fields
            .iter()
            .find(|field| field["name"] == name)
            .unwrap_or_else(|| panic!("missing field {name}"))
    };
    assert_eq!(field("question_0")["required"], json!(false));
    assert_eq!(
        field("question_0")["options"][0]["description"],
        "Deploy to the staging cluster first."
    );
    assert_eq!(
        field("question_0")["options"][1]["description"],
        "Deploy directly to production."
    );
    assert_eq!(field("question_1")["kind"], "multi_select");
    assert_eq!(
        field("question_1")["options"][1]["description"],
        "Run formatting and lint checks."
    );
    assert_eq!(field("question_0_custom")["label"], "Other");
    assert!(field("question_0_custom")["description"]
        .as_str()
        .unwrap()
        .contains("optional"));

    // Empty untouched fields are dropped before the response reaches Claude.
    approve_request(
        &session.commands,
        &requested,
        "accept",
        Some(json!({
            "question_0": "Staging",
            "question_0_custom": "",
            "question_1": [],
            "question_1_custom": "   "
        })),
    )
    .await?;
    collect_until_done(&mut session).await?;
    stop_session(session).await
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
async fn antigravity_elicitation_deduplicates_ask_question_tool_call() -> Result<()> {
    let mut ctx = composer_context(std::env::temp_dir());
    ctx.initial_prompt = Some("Ask me".into());
    let fixture = json!({
        "modes": [],
        "assert_elicitation_capability": true,
        "ask_question": {"duplicate_update": true},
        "late_question_update": true,
        "elicitation": {
            "toolCallId": "call_ask_1",
            "message": "Please answer the following questions.",
            "requestedSchema": {
                "type": "object",
                "properties": {
                    "question_0": {
                        "type": "string",
                        "title": "Region",
                        "description": "Which region should I target?",
                        "oneOf": [
                            {
                                "const": "Staging",
                                "title": "Staging",
                                "description": "Staging cluster."
                            },
                            {
                                "const": "Production",
                                "title": "Production",
                                "description": "Production cluster."
                            }
                        ]
                    },
                    "question_1": {
                        "type": "array",
                        "title": "Checks",
                        "description": "Which checks should I run?",
                        "items": {
                            "type": "string",
                            "anyOf": [
                                {
                                    "const": "Unit tests",
                                    "title": "Unit tests",
                                    "description": "Run unit tests."
                                },
                                {
                                    "const": "Lint",
                                    "title": "Lint",
                                    "description": "Run lint."
                                }
                            ]
                        }
                    },
                    "question_2": {
                        "type": "string",
                        "title": "Notes",
                        "description": "Any release notes?"
                    }
                }
            },
            "expect": {
                "action": "accept",
                "content": {}
            }
        }
    });
    let events = first_prompt_events(ctx, fixture).await?;
    let approval = events
        .iter()
        .find(|event| event.kind == SessionEventKind::ApprovalRequested)
        .unwrap();
    let data = approval.data.as_ref().unwrap();
    assert_eq!(data["kind"], "elicitation");
    assert_eq!(data["title"], "Agent 向你提问");
    assert_eq!(data["elicitation"]["mode"], "form");
    assert_eq!(data["elicitation"]["fields"].as_array().unwrap().len(), 3);

    assert_eq!(
        events
            .iter()
            .filter(|event| event.kind == SessionEventKind::ApprovalRequested)
            .count(),
        1
    );
    assert!(!events
        .iter()
        .any(|event| event.kind == SessionEventKind::QuestionRequested));
    assert_eq!(ask_question_tool_rows(&events, "call_ask_1"), 0);
    Ok(())
}

#[tokio::test]
async fn antigravity_ask_question_falls_back_at_end_turn() -> Result<()> {
    for tool_update_status in [None, Some("completed")] {
        let mut ctx = composer_context(std::env::temp_dir());
        ctx.initial_prompt = Some("Ask me".into());
        let ask = match tool_update_status {
            Some(status) => json!({"tool_update_status": status}),
            None => json!({}),
        };
        let events = first_prompt_events(
            ctx,
            json!({"modes": [], "ask_question": ask}),
        )
        .await?;
        let requested: Vec<_> = events
            .iter()
            .filter(|event| event.kind == SessionEventKind::QuestionRequested)
            .collect();
        assert_eq!(
            requested.len(),
            1,
            "tool_update_status={tool_update_status:?}"
        );
        let data = requested[0].data.as_ref().unwrap();
        assert_eq!(data["delivery"], "prompt");
        assert_eq!(data["blocking"], json!(true));
        assert_eq!(data["textOnly"], json!(true));
        assert_eq!(data["requestId"], json!("call_ask_1"));
        assert_eq!(data["questions"].as_array().unwrap().len(), 3);
        assert_eq!(requested[0].title.as_deref(), Some("Which region?"));
        let requested_idx = events
            .iter()
            .position(|event| event.kind == SessionEventKind::QuestionRequested)
            .unwrap();
        let completed_idx = events
            .iter()
            .position(|event| event.kind == SessionEventKind::TurnCompleted)
            .unwrap();
        assert!(requested_idx < completed_idx);
        let completed = turn_completed(&events);
        assert_eq!(completed.status.as_deref(), Some("end_turn"));
        assert_eq!(
            completed.data.as_ref().unwrap()["waitingQuestion"],
            json!(true)
        );
        assert_eq!(ask_question_tool_rows(&events, "call_ask_1"), 0);
    }
    Ok(())
}

#[tokio::test]
async fn antigravity_elicitation_supersedes_pending_question() -> Result<()> {
    let mut ctx = composer_context(std::env::temp_dir());
    ctx.initial_prompt = Some("Ask me".into());
    let fixture = json!({
        "modes": [],
        "ask_question": {},
        "ask_question_end_turn": true,
        "elicitation": {
            "toolCallId": "call_ask_1",
            "message": "Please answer the following questions.",
            "requestedSchema": {
                "type": "object",
                "properties": {
                    "question_0": {
                        "type": "string",
                        "title": "Region",
                        "oneOf": [
                            {"const": "Staging", "title": "Staging"},
                            {"const": "Production", "title": "Production"}
                        ]
                    }
                }
            },
            "expect": {"action": "accept"}
        }
    });
    let mut session = start_session(ctx, fixture).await?;
    let approval = await_approval(&mut session).await?;
    assert_eq!(approval.data.as_ref().unwrap()["kind"], "elicitation");

    let resolved: Vec<_> = session
        .history
        .iter()
        .filter(|event| event.kind == SessionEventKind::QuestionResolved)
        .collect();
    assert_eq!(resolved.len(), 1);
    assert_eq!(
        resolved[0].data.as_ref().unwrap()["requestId"],
        json!("call_ask_1")
    );
    assert_eq!(
        resolved[0].data.as_ref().unwrap()["outcome"],
        json!("superseded_by_elicitation")
    );
    let question_idx = session
        .history
        .iter()
        .position(|event| event.kind == SessionEventKind::QuestionRequested)
        .expect("fallback question");
    let resolved_idx = session
        .history
        .iter()
        .position(|event| event.kind == SessionEventKind::QuestionResolved)
        .unwrap();
    assert!(question_idx < resolved_idx);
    assert_eq!(
        turn_completed(&session.history)
            .data
            .as_ref()
            .unwrap()["waitingQuestion"],
        json!(true)
    );
    assert_eq!(
        session
            .history
            .iter()
            .filter(|event| event.kind == SessionEventKind::QuestionRequested)
            .count(),
        1
    );

    approve_request(&session.commands, &approval, "accept", None).await?;
    stop_session(session).await
}

#[tokio::test]
async fn dsh_native_full_access_never_auto_approves_elicitation() -> Result<()> {
    let mut ctx = composer_context(std::env::temp_dir());
    ctx.agent.runtime = RuntimeKind::Dsh;
    ctx.agent.permissions.can_network = true;
    ctx.agent.dsh_permission_mode = Some(DshPermissionMode::FullAccess);
    ctx.initial_permission_mode = Some(DshPermissionMode::FullAccess.as_str().into());
    ctx.initial_prompt = Some("Run the command".into());
    let events = first_prompt_events(
        ctx,
        json!({
            "modes": ["default", "full-access"],
            "expected_config": [["mode", "full-access"]],
            "elicitation": {
                "requestedSchema": {"type": "object", "properties": {}},
                "expect": {"action": "accept"}
            }
        }),
    )
    .await?;
    assert_eq!(
        composer_mode(&events),
        Some(("mode", "full-access"))
    );
    assert!(events.iter().any(|event| {
        event.kind == SessionEventKind::ApprovalRequested
            && event
                .data
                .as_ref()
                .is_some_and(|data| data["kind"] == "elicitation")
    }));
    assert_eq!(automatic_approvals(&events), 0);
    assert_eq!(turn_completed(&events).status.as_deref(), Some("end_turn"));
    Ok(())
}

#[tokio::test]
async fn interleaved_approvals_preserve_native_option_ids_and_order() -> Result<()> {
    let mut ctx = composer_context(std::env::temp_dir());
    ctx.initial_prompt = Some("Run interleaved".into());
    let mut session = prompt_until_approval(ctx, json!({"interleaved": true})).await?;
    let first_approval = session.history.last().unwrap().clone();
    loop {
        let event = next_event(&mut session).await?;
        if event
            .data
            .as_ref()
            .and_then(|data| data.pointer("/composer/contextUsage"))
            .is_some()
        {
            break;
        }
    }
    for (expected_id, expected_options, decision, content) in [
        (
            "900",
            vec!["native-allow-a", "native-always-a", "native-reject-a"],
            "native-allow-a",
            None,
        ),
        (
            "901",
            vec!["native-always-b", "native-reject-b"],
            "native-reject-b",
            None,
        ),
        (
            "902",
            vec!["native-allow-c", "native-reject-c"],
            "native-allow-c",
            None,
        ),
        ("920", vec![], "accept", Some(json!({"name": "Ada"}))),
    ] {
        let approval = if expected_id == "900" {
            first_approval.clone()
        } else {
            await_approval(&mut session).await?
        };
        let data = approval.data.as_ref().unwrap();
        assert_eq!(data["id"], expected_id);
        if expected_id == "920" {
            assert_eq!(data["kind"], "elicitation");
            assert_eq!(data["elicitation"]["mode"], "form");
        } else {
            assert_eq!(data["kind"], "command");
            let ids: Vec<_> = data["options"]
                .as_array()
                .unwrap()
                .iter()
                .map(|option| option["id"].as_str().unwrap())
                .collect();
            assert_eq!(ids, expected_options);
        }
        approve_request(&session.commands, &approval, decision, content).await?;
    }
    collect_until_done(&mut session).await?;
    let requested: Vec<_> = session
        .history
        .iter()
        .filter(|event| event.kind == SessionEventKind::ApprovalRequested)
        .map(|event| event.data.as_ref().unwrap()["id"].as_str().unwrap())
        .collect();
    assert_eq!(requested, ["900", "901", "902", "920"]);
    let resolved: Vec<_> = session
        .history
        .iter()
        .filter(|event| event.kind == SessionEventKind::ApprovalResolved)
        .collect();
    assert_eq!(resolved.len(), 4);
    assert_eq!(
        resolved
            .iter()
            .map(|event| event.data.as_ref().unwrap()["decision"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["native-allow-a", "native-reject-b", "native-allow-c", "accept"]
    );
    assert_eq!(
        resolved
            .iter()
            .map(|event| event.data.as_ref().unwrap()["remaining"].as_u64().unwrap())
            .collect::<Vec<_>>(),
        [3, 2, 1, 0]
    );
    assert_eq!(automatic_approvals(&session.history), 0);
    assert_eq!(
        turn_completed(&session.history).status.as_deref(),
        Some("end_turn")
    );
    stop_session(session).await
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
                let decision = fixture_allow_decision(&event);
                commands
                    .send(RuntimeCommand::Approve {
                        approval_id: event.data.as_ref().unwrap()["id"].as_str().unwrap().into(),
                        decision,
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
