use super::*;
use std::os::unix::fs::PermissionsExt;
use tokio::time::{timeout, Duration};

async fn call(app: &AppState, method: &str, params: Value) -> Value {
    dispatch(app, method, Some(params)).await.unwrap()
}

#[tokio::test]
async fn runtime_update_only_probes_requested_runtime_preserving_catalog_and_settings() {
    let app = fixture().await;
    let shell = app.home.join("probe");
    std::fs::write(&shell, "#!/bin/sh\necho marker >> \"$0.log\"\nexit 1\n").unwrap();
    std::fs::set_permissions(&shell, std::fs::Permissions::from_mode(0o755)).unwrap();
    call(
        &app,
        "settings.update",
        json!({"runtimeConfig":{
            "codex":{"binaryPath":shell},"claude":{"binaryPath":shell,"enabled":false},
            "dsh":{"binaryPath":shell},"antigravity":{"binaryPath":shell}
        }}),
    )
    .await;
    let info = call(&app, "runtime.detectOne", json!({"runtime":"claude"})).await;
    assert_eq!(info["enabled"], false);
    assert!(!shell.with_extension("log").exists());
    call(&app,"settings.update",json!({"runtimeConfig":{"claude":{"enabled":true,"customModels":[{"id":"company/model"}]}}})).await;
    let info = call(&app, "runtime.detectOne", json!({"runtime":"claude"})).await;
    assert_eq!(info["installSource"], "custom");
    assert!(info["diagnosticError"]
        .as_str()
        .is_some_and(|s| !s.is_empty()));
    assert_eq!(info["models"][0]["custom"], true);
    assert_eq!(
        std::fs::read_to_string(shell.with_extension("log"))
            .unwrap()
            .lines()
            .count(),
        1
    );
    assert!(dispatch(
        &app,
        "runtime.update",
        Some(json!({"runtime":"claude","action":"update"}))
    )
    .await
    .is_err());
    let mut rt: RuntimeInfo = serde_json::from_value(info).unwrap();
    rt.models[0].custom = false;
    rt.models[0].codex_fast = true;
    let cfg: RuntimeSettings = serde_json::from_value(
        json!({"customModels":[{"id":"company/model","name":"x"},{"id":"additional"}]}),
    )
    .unwrap();
    agenta_runtime::detect::merge_custom_models(&mut rt, &cfg);
    assert!(rt.models[0].codex_fast && !rt.models[0].custom && rt.models[1].custom);
    agenta_runtime::detect::merge_custom_models(&mut rt, &RuntimeSettings::default());
    assert_eq!(rt.models.len(), 1);
    cleanup(app).await;
}

async fn mock_npm(app: &AppState, script: &str) {
    let path = app.home.join("npm");
    std::fs::write(
        &path,
        format!("#!/bin/sh\n[ \"$HTTPS_PROXY\" = 'http://user:pass@proxy' ] || exit 7\n{script}\n"),
    )
    .unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    call(
        app,
        "settings.update",
        json!({"runtimeEnv":{"claude":{"PATH":app.home,"HTTPS_PROXY":"http://user:pass@proxy"}}}),
    )
    .await;
    let mut info = agenta_runtime::detect::detect_one(
        &app.home,
        RuntimeKind::Claude,
        &Default::default(),
        &RuntimeSettings {
            enabled: Some(false),
            ..Default::default()
        },
        None,
    )
    .await;
    info.enabled = true;
    *app.runtimes.write().await = vec![info];
}

async fn phase(
    rx: &mut broadcast::Receiver<ServerEvent>,
    wanted: RuntimeUpdatePhase,
) -> RuntimeUpdateState {
    timeout(Duration::from_secs(10), async {
        loop {
            if let ServerEvent::RuntimeUpdateUpdated { state } = rx.recv().await.unwrap() {
                if state.phase == wanted {
                    return state;
                }
            }
        }
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn runtime_update_respects_proxy_cache_cancel_and_exclusive_job() {
    let mut app = fixture().await;
    app.broadcast_tx = broadcast::channel(512).0;
    mock_npm(
        &app,
        r#"if [ "$1" = view ]; then echo hit >> "$0.log"; echo '"1.2.3"'; exit 0; fi
exec /usr/bin/tail -f /dev/null"#,
    )
    .await;
    for force in [false, false, true] {
        let result = call(
            &app,
            "runtime.checkUpdate",
            json!({"runtime":"claude","force":force}),
        )
        .await;
        assert_eq!(result[0]["latestVersion"], "1.2.3", "{result}");
    }
    assert_eq!(
        std::fs::read_to_string(app.home.join("npm.log"))
            .unwrap()
            .lines()
            .count(),
        2
    );
    let mut rx = app.broadcast_tx.subscribe();
    let p = json!({"runtime":"claude","action":"install","targetVersion":"1.2.3"});
    call(&app, "runtime.update", p.clone()).await;
    phase(&mut rx, RuntimeUpdatePhase::Updating).await;
    assert!(dispatch(&app, "runtime.update", Some(p)).await.is_err());
    call(&app, "runtime.update.cancel", json!({"runtime":"claude"})).await;
    phase(&mut rx, RuntimeUpdatePhase::Cancelled).await;
    assert_eq!(
        call(&app, "runtime.update.status", json!({})).await[0]["phase"],
        "cancelled"
    );
    assert_eq!(
        std::fs::read_dir(app.home.join("tools/claude-acp"))
            .unwrap()
            .filter(|e| e
                .as_ref()
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with("staging-"))
            .count(),
        0
    );
    cleanup(app).await;
}

#[tokio::test]
async fn runtime_update_bounds_logs_scrubs_secrets_and_keeps_active_on_failure() {
    let mut app = fixture().await;
    app.broadcast_tx = broadcast::channel(512).0;
    mock_npm(
        &app,
        r#"i=0; while [ $i -lt 202 ]; do echo "$i"; i=$((i+1)); done
echo "sk-sessionsecret AIzaexample Bearer othersecret $HTTPS_PROXY"
exit 1"#,
    )
    .await;
    let active = app.home.join("tools/claude-acp/active.json");
    std::fs::create_dir_all(active.parent().unwrap()).unwrap();
    std::fs::write(&active, "original").unwrap();
    let mut rx = app.broadcast_tx.subscribe();
    call(
        &app,
        "runtime.update",
        json!({"runtime":"claude","action":"install","targetVersion":"1.2.3"}),
    )
    .await;
    let result = phase(&mut rx, RuntimeUpdatePhase::Failed).await;
    assert_eq!(result.logs.len(), 200);
    let logs = result.logs.join(" ");
    for secret in ["sessionsecret", "AIzaexample", "othersecret", "user:pass"] {
        assert!(!logs.contains(secret));
    }
    assert_eq!(std::fs::read_to_string(active).unwrap(), "original");
    cleanup(app).await;
}

#[tokio::test]
async fn runtime_update_managed_probe_precedes_activation() {
    let mut app = fixture().await;
    app.broadcast_tx = broadcast::channel(512).0;
    let mut rx = app.broadcast_tx.subscribe();
    let active = app.home.join("tools/claude-acp/active.json");
    for success in [false, true] {
        mock_npm(&app,&format!(r#"set -eu
[ -z "${{ANTHROPIC_API_KEY:-}}" ] || exit 8
root="$5/node_modules"
/bin/mkdir -p "$root/.bin" "$root/@agentclientprotocol/claude-agent-acp"
echo '{{"name":"@agentclientprotocol/claude-agent-acp","version":"1.2.3"}}' > "$root/@agentclientprotocol/claude-agent-acp/package.json"
/bin/cat > "$root/.bin/claude-agent-acp" <<'ADAPTER'
#!/bin/sh
read -r line
echo '{{"jsonrpc":"2.0","id":1,"result":{{"protocolVersion":1,"agentCapabilities":{{}},"agentInfo":{{"version":"1.2.3"}}}}}}'
read -r line
{response}
ADAPTER
/bin/chmod +x "$root/.bin/claude-agent-acp""#,response=if success {r#"echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"fixture"}}'"#} else {"exit 2"})).await;
        call(
            &app,
            "runtime.update",
            json!({"runtime":"claude","action":"install","targetVersion":"1.2.3"}),
        )
        .await;
        let result = phase(
            &mut rx,
            if success {
                RuntimeUpdatePhase::Succeeded
            } else {
                RuntimeUpdatePhase::Failed
            },
        )
        .await;
        assert_eq!(active.exists(), success, "{result:?}");
    }
    assert_eq!(
        app.runtimes.read().await[0].version.as_deref(),
        Some("1.2.3")
    );
    cleanup(app).await;
}
