use super::*;
use crate::acp::dialects::dsh as dsh_dialect;
use crate::acp::dialects::dsh::DshDialect;
use crate::acp::driver::{run_inner, RunOptions};

const BASE_PRESETS: &str = r#"      read-only: {sandbox: read-only, approval: ask}
      workspace-write: {sandbox: workspace-write, approval: ask}
      danger-full-access: {sandbox: danger-full-access, approval: never}"#;

fn fixture_with_presets(root: &Path, presets: &str) -> (RuntimeContext, AcpLaunch) {
    let mut ctx = composer_context(root.to_owned());
    ctx.agent.runtime = RuntimeKind::Dsh;
    ctx.agent.permissions.can_network = true;
    ctx.agent.permissions.can_run_commands = true;
    ctx.agent.permissions.can_write = true;
    let mut launch = dsh_command(Path::new("python3"), root);
    let script = r#"
import json, os, sys
if '--dump-config' in sys.argv:
    print(r"""
- id: permission
  name: '@deepseek-ai/dsh-permission-presets'
  config:
    presets:
__PRESETS__
- id: other""")
    sys.exit(0)
native = os.environ.get('DSH_FIXTURE_NATIVE_MODE') == '1'
if native:
    assert '--patch' not in sys.argv, sys.argv
else:
    patch_path = sys.argv[sys.argv.index('--patch') + 1]
    patch = json.load(open(patch_path))[0]
    mode = os.environ['DSH_PERMISSION_MODE']
    assert patch['id'] == 'permission'
    assert patch['config']['defaultPreset'] == mode
    assert mode in patch['config']['presets']
mode_values = ['default', 'accept-edits', 'full-access']
current_mode = 'default'
def mode_options(current):
    return [{
        'id': 'mode', 'category': 'mode', 'type': 'select', 'name': 'Mode',
        'currentValue': current,
        'options': [{'value': value, 'name': value} for value in mode_values],
    }]
for line in sys.stdin:
    request = json.loads(line)
    method = request['method']
    if method == 'initialize':
        result = {'protocolVersion': 1, 'agentCapabilities': {}}
    elif method == 'session/new':
        if native:
            result = {'sessionId': 'fixture-native', 'configOptions': mode_options(current_mode)}
        else:
            result = {'sessionId': 'fixture-' + mode, 'configOptions': []}
    elif method == 'session/set_config_option':
        assert native, method
        assert request['params']['configId'] == 'mode'
        current_mode = request['params']['value']
        result = {'configOptions': mode_options(current_mode)}
    elif method == 'session/close':
        break
    else:
        raise AssertionError(method)
    print(json.dumps({'jsonrpc': '2.0', 'id': request['id'], 'result': result}))
"#
    .replace("__PRESETS__", presets);
    launch.args = vec!["-u".into(), "-c".into(), script];
    (ctx, launch)
}

fn fixture(root: &Path) -> (RuntimeContext, AcpLaunch) {
    fixture_with_presets(root, BASE_PRESETS)
}

fn preset(value: &str) -> AcpOptionSelection {
    AcpOptionSelection {
        config_id: DSH_LAUNCH_PERMISSION.into(),
        value: value.into(),
    }
}

fn native_mode(value: &str) -> AcpOptionSelection {
    AcpOptionSelection {
        config_id: "mode".into(),
        value: value.into(),
    }
}

fn choice<'a>(selector: &'a Value, value: &str) -> &'a Value {
    selector["choices"]
        .as_array()
        .expect("selector choices")
        .iter()
        .find(|choice| choice["value"] == value)
        .unwrap_or_else(|| panic!("missing preset {value}"))
}

#[tokio::test]
async fn dsh_launch_pins_the_selected_preset_without_acp_set_option() -> Result<()> {
    let root = std::env::temp_dir().join(format!("agenta-dsh-{}", uuid::Uuid::new_v4()));
    tokio::fs::create_dir_all(&root).await?;
    let settings = "permission:\n  defaultPreset: danger-full-access\n";
    tokio::fs::write(root.join("settings.yaml"), settings).await?;
    for (selection, default, expected) in [
        (None, "danger-full-access", "danger-full-access"),
        (
            Some("workspace-write"),
            "danger-full-access",
            "workspace-write",
        ),
        (Some("read-only"), "workspace-write", "read-only"),
    ] {
        let (mut ctx, mut launch) = fixture(&root);
        ctx.agent.default_permission_mode = Some(default.into());
        ctx.initial_permission_mode = Some(default.into());
        let selector = dsh_dialect::selector(&launch, &ctx)
            .await
            .expect("DSH preset selector");
        assert_eq!(selector["currentValue"], default);
        assert_eq!(selector["choices"].as_array().unwrap().len(), 3);
        for choice in selector["choices"].as_array().unwrap() {
            assert_eq!(choice["switchScope"].as_str(), Some("launch_only"));
            assert_eq!(
                choice["elevated"].as_bool(),
                Some(choice["value"] == "danger-full-access")
            );
        }
        assert_eq!(
            choice(&selector, "read-only")["name"].as_str(),
            Some("只读")
        );
        assert_eq!(
            choice(&selector, "workspace-write")["name"].as_str(),
            Some("工作区访问")
        );
        assert_eq!(
            choice(&selector, "danger-full-access")["name"].as_str(),
            Some("完全访问")
        );
        assert_eq!(
            choice(&selector, "danger-full-access")["elevated"].as_bool(),
            Some(true)
        );
        ctx.acp_options = selection.map(preset).into_iter().collect();
        let mode = dsh_dialect::prepare(&mut ctx, &mut launch, &root).await?;
        assert_eq!(mode.as_deref(), Some(expected));
        assert!(ctx.acp_options.is_empty());
        assert!(ctx.initial_permission_mode.is_none());
        assert!(launch.args.iter().any(|arg| arg == "--patch"));
        assert!(launch
            .env
            .iter()
            .any(|(key, value)| key == "DSH_PERMISSION_MODE" && value == expected));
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
            ..Default::default()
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
async fn dsh_dynamic_presets_expose_unknown_keys_and_launch_only_metadata() -> Result<()> {
    let root = std::env::temp_dir().join(format!("agenta-dsh-{}", uuid::Uuid::new_v4()));
    tokio::fs::create_dir_all(&root).await?;
    let presets = format!(
        "{BASE_PRESETS}\n      custom-review: {{sandbox: read-only, approval: ask}}\n      lab-unrestricted: {{sandbox: workspace-write, approval: never}}"
    );
    let (mut ctx, launch) = fixture_with_presets(&root, &presets);
    ctx.agent.default_permission_mode = Some("custom-review".into());
    let selector = dsh_dialect::selector(&launch, &ctx)
        .await
        .expect("DSH preset selector");
    assert_eq!(selector["choices"].as_array().unwrap().len(), 5);
    assert_eq!(selector["currentValue"].as_str(), Some("custom-review"));
    let custom = choice(&selector, "custom-review");
    assert_eq!(custom["name"].as_str(), Some("custom-review"));
    assert_eq!(custom["switchScope"].as_str(), Some("launch_only"));
    assert_eq!(custom["elevated"].as_bool(), Some(false));
    assert!(custom.get("description").is_none());
    let lab = choice(&selector, "lab-unrestricted");
    assert_eq!(lab["elevated"].as_bool(), Some(true));
    assert_eq!(
        choice(&selector, "danger-full-access")["elevated"].as_bool(),
        Some(true)
    );

    let (mut ctx, mut launch) = fixture_with_presets(&root, &presets);
    ctx.acp_options = vec![preset("custom-review")];
    let selected = dsh_dialect::prepare(&mut ctx, &mut launch, &root).await?;
    assert_eq!(selected.as_deref(), Some("custom-review"));
    let patch_index = launch
        .args
        .iter()
        .position(|arg| arg == "--patch")
        .expect("missing --patch");
    let patch_path = PathBuf::from(&launch.args[patch_index + 1]);
    let patch: Value = serde_json::from_slice(&tokio::fs::read(&patch_path).await?)?;
    assert_eq!(
        patch[0]["config"]["defaultPreset"].as_str(),
        Some("custom-review")
    );
    assert_eq!(
        patch[0]["config"]["presets"]["custom-review"]["sandbox"].as_str(),
        Some("read-only")
    );
    assert_eq!(
        patch[0]["config"]["presets"]["lab-unrestricted"]["approval"].as_str(),
        Some("never")
    );
    assert!(launch
        .env
        .iter()
        .any(|(key, value)| key == "DSH_PERMISSION_MODE" && value == "custom-review"));
    tokio::fs::remove_dir_all(root).await?;
    Ok(())
}

#[tokio::test]
async fn dsh_requires_actual_profile_presets_without_permission_switches() -> Result<()> {
    let root = std::env::temp_dir().join(format!("agenta-dsh-{}", uuid::Uuid::new_v4()));
    tokio::fs::create_dir_all(&root).await?;
    let (mut ctx, mut launch) = fixture(&root);
    ctx.agent.permissions.can_write = false;
    ctx.agent.permissions.can_run_commands = false;
    ctx.agent.permissions.can_network = false;
    let selector = dsh_dialect::selector(&launch, &ctx)
        .await
        .expect("DSH preset selector");
    assert_eq!(selector["choices"].as_array().unwrap().len(), 3);
    ctx.acp_options = vec![preset("danger-full-access")];
    assert_eq!(
        dsh_dialect::prepare(&mut ctx, &mut launch, &root)
            .await?
            .as_deref(),
        Some("danger-full-access")
    );

    let (mut ctx, mut launch) = fixture(&root);
    ctx.acp_options = vec![preset("full-access")];
    let error = dsh_dialect::prepare(&mut ctx, &mut launch, &root)
        .await
        .unwrap_err()
        .to_string();
    assert!(error.contains("不存在启动权限预设 full-access"), "{error}");

    launch.program = "/bin/false".into();
    ctx.acp_options = vec![preset("workspace-write")];
    assert!(dsh_dialect::prepare(&mut ctx, &mut launch, &root)
        .await
        .is_err());
    tokio::fs::remove_dir_all(root).await?;
    Ok(())
}

#[tokio::test]
async fn dsh_native_mode_skips_static_patch_and_applies_via_acp() -> Result<()> {
    let root = std::env::temp_dir().join(format!("agenta-dsh-{}", uuid::Uuid::new_v4()));
    tokio::fs::create_dir_all(&root).await?;
    let (mut ctx, mut launch) = fixture(&root);
    launch
        .env
        .push(("DSH_FIXTURE_NATIVE_MODE".into(), "1".into()));
    ctx.send_initial_prompt = false;
    ctx.initial_permission_mode = Some("workspace-write".into());
    ctx.acp_options = vec![native_mode("accept-edits")];
    let selected = dsh_dialect::prepare(&mut ctx, &mut launch, &root).await?;
    assert!(selected.is_none());
    assert!(ctx.initial_permission_mode.is_none());
    assert!(!launch.args.iter().any(|arg| arg == "--patch"));
    assert!(!launch
        .env
        .iter()
        .any(|(key, _)| key == "DSH_PERMISSION_MODE"));

    let (commands, receiver) = mpsc::channel(8);
    let (events, mut received) = crate::lifecycle::test_channel();
    let task = tokio::spawn(run_inner(
        ctx,
        receiver,
        events,
        launch,
        std::sync::Arc::new(DshDialect),
        RunOptions::default(),
    ));
    let (native_id, permission_mode) = tokio::time::timeout(Duration::from_secs(5), async {
        let mut native_id = None;
        let mut permission_mode = None;
        while let Some(event) = received.recv().await {
            if let Some(data) = event.data.as_ref() {
                if let Some(id) = data["nativeSessionId"].as_str() {
                    native_id = Some(id.to_owned());
                }
                if let Some(composer) = data.get("composer") {
                    if let Some(mode) = composer["permissionMode"].as_str() {
                        permission_mode = Some(mode.to_owned());
                    }
                }
            }
            if native_id.is_some() && permission_mode.is_some() {
                break;
            }
        }
        (native_id, permission_mode)
    })
    .await?;
    assert_eq!(native_id.as_deref(), Some("fixture-native"));
    assert_eq!(permission_mode.as_deref(), Some("accept-edits"));
    commands.send(RuntimeCommand::Stop).await?;
    task.await??;
    tokio::fs::remove_dir_all(root).await?;
    Ok(())
}

#[tokio::test]
async fn native_selector_wins_a_preset_name_collision() -> Result<()> {
    let root = std::env::temp_dir().join(format!("agenta-hot-{}", uuid::Uuid::new_v4()));
    tokio::fs::create_dir_all(&root).await?;
    let (mut ctx, mut launch) = fixture_with_presets(&root, "      full-access: {approval: never}");
    launch.env.push(("DSH_FIXTURE_NATIVE_MODE".into(), "1".into()));
    ctx.initial_permission_mode = Some("full-access".into());
    assert!(dsh_dialect::prepare(&mut ctx, &mut launch, &root).await?.is_none());
    assert_eq!(ctx.initial_permission_mode.as_deref(), Some("full-access"));
    assert!(!launch.args.iter().any(|v| v == "--patch"));
    tokio::fs::remove_dir_all(root).await?;
    Ok(())
}

#[tokio::test]
async fn dsh_internal_review_uses_read_only_preset() -> Result<()> {
    let root = std::env::temp_dir().join(format!("agenta-dsh-{}", uuid::Uuid::new_v4()));
    tokio::fs::create_dir_all(&root).await?;
    tokio::fs::write(
        root.join("settings.yaml"),
        "permission:\n  defaultPreset: danger-full-access\n",
    )
    .await?;
    let (mut ctx, mut launch) = fixture(&root);
    ctx.internal_review = true;
    let selected = dsh_dialect::prepare(&mut ctx, &mut launch, &root).await?;
    assert_eq!(selected.as_deref(), Some("read-only"));
    let patch_index = launch
        .args
        .iter()
        .position(|arg| arg == "--patch")
        .expect("missing --patch");
    let patch_path = PathBuf::from(&launch.args[patch_index + 1]);
    let patch: Value = serde_json::from_slice(&tokio::fs::read(&patch_path).await?)?;
    assert_eq!(
        patch[0]["config"]["defaultPreset"].as_str(),
        Some("read-only")
    );
    assert!(launch
        .env
        .iter()
        .any(|(key, value)| key == "DSH_PERMISSION_MODE" && value == "read-only"));
    tokio::fs::remove_dir_all(root).await?;
    Ok(())
}

#[tokio::test]
async fn dsh_leaves_native_initial_mode_for_shared_driver() -> Result<()> {
    let root = std::env::temp_dir().join(format!("agenta-dsh-{}", uuid::Uuid::new_v4()));
    tokio::fs::create_dir_all(&root).await?;
    let (mut ctx, mut launch) = fixture(&root);
    ctx.agent.default_permission_mode = Some("accept-edits".into());
    ctx.initial_permission_mode = Some("accept-edits".into());
    let selected = dsh_dialect::prepare(&mut ctx, &mut launch, &root).await?;
    assert!(selected.is_none());
    assert_eq!(ctx.initial_permission_mode.as_deref(), Some("accept-edits"));
    assert!(!launch.args.iter().any(|arg| arg == "--patch"));
    assert!(!launch
        .env
        .iter()
        .any(|(key, _)| key == "DSH_PERMISSION_MODE"));
    tokio::fs::remove_dir_all(root).await?;
    Ok(())
}

#[tokio::test]
async fn dsh_resume_keeps_native_preset_without_legacy_permission_limits() -> Result<()> {
    let root = std::env::temp_dir();
    let (mut ctx, mut launch) = fixture(&root);
    ctx.resume_session_id = Some("existing".into());
    ctx.initial_permission_mode = Some("danger-full-access".into());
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
    assert!(ctx.initial_permission_mode.is_none());

    ctx.agent.permissions.can_write = false;
    ctx.agent.permissions.can_run_commands = false;
    ctx.agent.permissions.can_network = false;
    ctx.acp_options = vec![preset("danger-full-access")];
    assert_eq!(
        dsh_dialect::prepare(&mut ctx, &mut launch, &root)
            .await?
            .as_deref(),
        Some("danger-full-access")
    );
    assert_eq!(launch.env, before);

    ctx.acp_options = vec![preset("full-access")];
    let error = dsh_dialect::prepare(&mut ctx, &mut launch, &root)
        .await
        .unwrap_err()
        .to_string();
    assert!(error.contains("不存在启动权限预设 full-access"), "{error}");

    let (mut ctx, mut launch) = fixture(&root);
    ctx.resume_session_id = Some("existing".into());
    launch.program = "/bin/false".into();
    ctx.acp_options = vec![preset("workspace-write")];
    assert!(dsh_dialect::prepare(&mut ctx, &mut launch, &root)
        .await
        .is_err());
    Ok(())
}

#[tokio::test]
async fn dsh_patch_serialization_prevents_yaml_injection() -> Result<()> {
    let root = std::env::temp_dir().join(format!("agenta-dsh-{}", uuid::Uuid::new_v4()));
    tokio::fs::create_dir_all(&root).await?;
    let injected = "evil\n- id: permission";
    let presets = r#"      read-only: {sandbox: read-only, approval: ask}
      "evil\n- id: permission": {sandbox: read-only, approval: ask}"#;
    let (mut ctx, mut launch) = fixture_with_presets(&root, presets);
    ctx.acp_options = vec![preset(injected)];
    let selected = dsh_dialect::prepare(&mut ctx, &mut launch, &root).await?;
    assert_eq!(selected.as_deref(), Some(injected));
    let patch_index = launch
        .args
        .iter()
        .position(|arg| arg == "--patch")
        .expect("missing --patch");
    let patch_path = PathBuf::from(&launch.args[patch_index + 1]);
    let bytes = tokio::fs::read(&patch_path).await?;
    let patch: Value = serde_json::from_slice(&bytes)?;
    assert_eq!(patch.as_array().map(Vec::len), Some(1));
    assert_eq!(patch[0]["id"].as_str(), Some("permission"));
    assert_eq!(patch[0]["config"]["defaultPreset"].as_str(), Some(injected));
    let patched_presets = patch[0]["config"]["presets"]
        .as_object()
        .expect("presets mapping");
    assert_eq!(patched_presets.len(), 2);
    assert!(patched_presets.contains_key(injected));
    assert!(patched_presets.contains_key("read-only"));
    let yaml: Value = serde_yaml::from_slice(&bytes)?;
    assert_eq!(yaml, patch);
    assert!(launch
        .env
        .iter()
        .any(|(key, value)| key == "DSH_PERMISSION_MODE" && value == injected));
    tokio::fs::remove_dir_all(root).await?;
    Ok(())
}
