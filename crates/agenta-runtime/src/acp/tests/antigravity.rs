use super::*;

fn provider() -> AcpLaunch {
    AcpLaunch {
        program: "python3".into(),
        args: vec!["-u".into(), "-c".into(), r#"
import json, sys

mode = 'default'
prompt_id = None
tool_id = 'command_1'

def send(value):
    print(json.dumps(value), flush=True)

def options():
    return [{'id': 'mode', 'category': 'mode', 'type': 'select',
             'currentValue': mode, 'options': [
                 {'value': value, 'name': value}
                 for value in ['default', 'accept-edits', 'auto', 'plan']]}]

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
    elif method == 'session/set_config_option':
        value = request['params']['value']
        if value not in ['default', 'accept-edits', 'auto', 'plan']:
            send({'id': request_id, 'error': {'code': -32602, 'message': 'unsupported mode'}})
            continue
        mode = value
        result = {'configOptions': options()}
    elif method == 'session/prompt':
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
