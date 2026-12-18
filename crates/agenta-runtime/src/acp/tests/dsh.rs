use super::*;
use crate::acp::dialects::dsh as dsh_dialect;
use crate::acp::dialects::dsh::DshDialect;
use crate::acp::driver::{run_inner, RunOptions};

fn fixture(root: &Path) -> (RuntimeContext, AcpLaunch) {
    let mut ctx = composer_context(root.to_owned());
    ctx.agent.runtime = RuntimeKind::Dsh;
    ctx.agent.permissions.can_network = true;
    ctx.agent.permissions.can_run_commands = true;
    ctx.agent.permissions.can_write = true;
    let mut launch = dsh_command(Path::new("python3"), root);
    launch.args = vec![
        "-u".into(),
        "-c".into(),
        r#"
import json, os, sys
if '--dump-config' in sys.argv:
    print("""
- id: permission
  name: '@deepseek-ai/dsh-permission-presets'
  config:
    presets:
      read-only: {sandbox: read-only, approval: ask}
      workspace-write: {sandbox: workspace-write, approval: ask}
      danger-full-access: {sandbox: danger-full-access, approval: never}
- id: other""")
    sys.exit(0)
patch = json.load(open(sys.argv[sys.argv.index('--patch')+1]))[0]
mode = os.environ['DSH_PERMISSION_MODE']
assert patch['config']['defaultPreset'] == mode
assert patch['config']['presets'][mode]['sandbox'] == mode
for line in sys.stdin:
    request = json.loads(line)
    if request['method'] == 'initialize':
        result = {'protocolVersion':1,'agentCapabilities':{}}
    elif request['method'] == 'session/new':
        result = {'sessionId': 'fixture-' + mode, 'configOptions': []}
    else:
        raise AssertionError(request['method'])
    print(json.dumps({'jsonrpc':'2.0','id':request['id'],'result':result}))
"#
        .into(),
    ];
    (ctx, launch)
}

fn preset(value: &str) -> AcpOptionSelection {
    AcpOptionSelection {
        config_id: DSH_LAUNCH_PERMISSION.into(),
        value: value.into(),
    }
}

#[tokio::test]
async fn dsh_launch_pins_the_selected_preset_without_acp_set_option() -> Result<()> {
    let root = std::env::temp_dir().join(format!("agenta-dsh-{}", uuid::Uuid::new_v4()));
    tokio::fs::create_dir_all(&root).await?;
    let settings = "permission:\n  defaultPreset: danger-full-access\n";
    tokio::fs::write(root.join("settings.yaml"), settings).await?;
    for (selection, default, expected) in [
        (
            None,
            DshPermissionMode::DangerFullAccess,
            "danger-full-access",
        ),
        (
            Some("workspace-write"),
            DshPermissionMode::DangerFullAccess,
            "workspace-write",
        ),
        (
            Some("read-only"),
            DshPermissionMode::WorkspaceWrite,
            "read-only",
        ),
    ] {
        let (mut ctx, mut launch) = fixture(&root);
        ctx.initial_dsh_permission_mode = Some(default);
        ctx.agent.dsh_permission_mode = Some(default);
        let selector = dsh_dialect::selector(&launch, &ctx).await;
        assert_eq!(selector["currentValue"], default.as_str());
        assert_eq!(selector["choices"].as_array().unwrap().len(), 3);
        ctx.acp_options = selection.map(preset).into_iter().collect();
        let mode = dsh_dialect::prepare(&mut ctx, &mut launch, &root).await?;
        assert_eq!(mode.as_deref(), Some(expected));
        assert!(ctx.acp_options.is_empty());
        let (commands, receiver) = mpsc::channel(8);
        let (events, mut received) = crate::lifecycle::test_channel();
        let options = RunOptions {
            resume_required: mode.is_some() && ctx.resume_session_id.is_some(),
            permission_override: mode.map(|value| {
                json!({
                    "permissionModeConfigId": DSH_LAUNCH_PERMISSION,
                    "permissionMode": value,
                })
            }),
        };
        let task = tokio::spawn(run_inner(
            ctx,
            receiver,
            events,
            launch,
            std::sync::Arc::new(DshDialect),
            options,
        ));
        let data = tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(event) = received.recv().await {
                if let Some(data) = event.data.filter(|d| d["nativeSessionId"].is_string()) {
                    return data;
                }
            }
            panic!("DSH failed before session/new")
        })
        .await?;
        assert_eq!(data["nativeSessionId"], format!("fixture-{expected}"));
        assert_eq!(
            data["composer"]["permissionModeConfigId"],
            DSH_LAUNCH_PERMISSION
        );
        assert_eq!(data["composer"]["permissionMode"], expected);
        commands.send(RuntimeCommand::Stop).await?;
        task.await??;
    }
    assert_eq!(
        tokio::fs::read_to_string(root.join("settings.yaml")).await?,
        settings
    );
    tokio::fs::remove_dir_all(root).await?;
    Ok(())
}

#[tokio::test]
async fn dsh_resume_keeps_native_preset_and_rechecks_limits() -> Result<()> {
    let root = std::env::temp_dir();
    let (mut ctx, mut launch) = fixture(&root);
    ctx.resume_session_id = Some("existing".into());
    ctx.initial_dsh_permission_mode = Some(DshPermissionMode::DangerFullAccess);
    ctx.acp_options = vec![preset("read-only")];
    let before = launch.env.clone();
    assert_eq!(
        dsh_dialect::prepare(&mut ctx, &mut launch, &root)
            .await?
            .as_deref(),
        Some("read-only")
    );
    assert_eq!(launch.env, before);
    assert!(!launch.args.iter().any(|arg| arg == "--patch"));
    ctx.agent.permissions.can_network = false;
    ctx.acp_options = vec![preset("danger-full-access")];
    assert!(dsh_dialect::prepare(&mut ctx, &mut launch, &root)
        .await
        .is_err());
    ctx.resume_session_id = None;
    launch.program = "/bin/false".into();
    ctx.acp_options = vec![preset("workspace-write")];
    assert!(dsh_dialect::prepare(&mut ctx, &mut launch, &root)
        .await
        .is_err());
    Ok(())
}
