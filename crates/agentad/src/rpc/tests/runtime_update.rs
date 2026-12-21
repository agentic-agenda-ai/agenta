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
echo '{{"jsonrpc":"2.0","id":1,"result":{{"protocolVersion":1,"agentCapabilities":{{}}}}}}'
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
    let redetected = call(&app, "runtime.detectOne", json!({"runtime":"claude"})).await;
    assert_eq!(redetected["version"], "1.2.3");
    cleanup(app).await;
}

// Mirrors npm 11 reporting "changed 2 packages" and exiting 0 after dropping
// the Darwin arm64 optional dependency of @openai/codex@0.179.0.
async fn codex_install_fixture(mode: &str, broken: bool) -> AppState {
    let app = fixture().await;
    let prefix = app.home.canonicalize().unwrap().join("npm global");
    let bin = prefix.join("bin");
    let dir = prefix.join("lib/node_modules/@openai/codex");
    std::fs::create_dir_all(dir.join("bin")).unwrap();
    std::fs::create_dir_all(&bin).unwrap();
    let executable = |path: PathBuf, body: &str| {
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    };
    std::fs::write(
        dir.join("package.json"),
        r#"{"name":"@openai/codex","version":"0.177.3"}"#,
    )
    .unwrap();
    std::os::unix::fs::symlink(dir.join("bin/codex.js"), bin.join("codex")).unwrap();
    executable(
        dir.join("bin/codex.js"),
        if broken {
            "echo 'Error: Missing optional dependency @openai/codex-darwin-arm64. Reinstall Codex' >&2; exit 1"
        } else {
            "echo codex-cli 0.177.3"
        },
    );
    executable(bin.join("npm"), &r#"set -eu
prefix=${0%/bin/npm}
case "$*" in *--ignore-scripts*) ;; *) exit 3;; esac
case "$*" in *" -g "*) exit 4;; esac
stage=$5
[ "$stage" != "$prefix" ] || exit 4
case "$*" in
  *"@openai/codex-darwin-arm64@npm:@openai/codex@0.179.0-darwin-arm64"*)
  [ MODE != offline ] || exit 5
  /bin/mkdir -p "$stage/node_modules/@openai/codex-darwin-arm64"
  exit 0;;
esac
pkg="$stage/node_modules/@openai/codex"
/bin/mkdir -p "$pkg/bin" "$stage/node_modules/.bin"
if [ MODE = mismatch ]; then
  /bin/ln -s "$prefix/bin/codex" "$stage/node_modules/.bin/codex"
else
  /bin/ln -s ../@openai/codex/bin/codex.js "$stage/node_modules/.bin/codex"
fi
echo '{"name":"@openai/codex","version":"0.179.0","optionalDependencies":{"@openai/codex-darwin-arm64":"npm:@openai/codex@0.179.0-darwin-arm64"}}' > "$pkg/package.json"
/bin/cat > "$pkg/bin/codex.js" <<'CLI'
#!/bin/sh
case "$0" in
  */staging-*) [ MODE != wrong ] || { echo codex-cli 0.178.0; exit 0; };;
  *) [ "$1" != --version ] || [ MODE != rollback ] || { echo codex-cli 0.177.3; exit 0; };;
esac
if [ ! -d "${0%/.bin/codex}/@openai/codex-darwin-arm64" ]; then
  echo 'Error: Missing optional dependency @openai/codex-darwin-arm64. Reinstall Codex' >&2
  exit 1
fi
if [ "$1" = app-server ]; then
  [ MODE != handshake ] || exit 1
  read -r init
  if [ MODE = pipe ]; then exec 0<&-; fi
  echo '{"id":1,"result":{}}'
  read -r initialized
  # A failed model list after a successful handshake is not a bad install.
  exit 0
fi
echo codex-cli 0.179.0
CLI
/bin/chmod +x "$pkg/bin/codex.js"
echo 'changed 2 packages in 2s'"#.replace("MODE",mode));
    call(
        &app,
        "settings.update",
        json!({"runtimeEnv":{"codex":{"PATH":bin}}}),
    )
    .await;
    let info = call(&app, "runtime.detectOne", json!({"runtime":"codex"})).await;
    assert_eq!(info["available"], !broken, "{info}");
    assert_eq!(info["installSource"], "npm_global");
    if broken {
        assert_eq!(info["adapterReady"], false);
        assert!(info["diagnosticError"]
            .as_str()
            .unwrap()
            .contains("codex-darwin-arm64"));
    }
    app
}

#[tokio::test]
async fn runtime_update_repairs_missing_platform_package_in_private_prefix() {
    for broken in [false, true] {
        let app = codex_install_fixture("success", broken).await;
        let mut rx = app.broadcast_tx.subscribe();
        let action = "manage";
        let old_path = app.home.join("npm global/bin/codex");
        let old = std::fs::read(&old_path).unwrap();
        assert!(dispatch(
            &app,
            "runtime.update",
            Some(json!({"runtime":"codex","action":"update","targetVersion":"0.179.0"}))
        )
        .await
        .is_err());
        call(
            &app,
            "runtime.update",
            json!({"runtime":"codex","action":action,"targetVersion":"0.179.0"}),
        )
        .await;
        let result = phase(&mut rx, RuntimeUpdatePhase::Succeeded).await;
        assert!(result.logs.join(" ").contains("codex-darwin-arm64"));
        assert_eq!(
            app.runtimes.read().await[0].version.as_deref(),
            Some("codex-cli 0.179.0")
        );
        use agenta_runtime::runtime_install::managed_binary;
        let first = managed_binary(&app.home, RuntimeKind::Codex).unwrap();
        assert!(first
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .join("@openai/codex-darwin-arm64")
            .is_dir());
        let info = call(&app, "runtime.detectOne", json!({"runtime":"codex"})).await;
        assert_eq!(info["path"], json!(first));
        assert_eq!(info["installSource"], "managed");
        call(
            &app,
            "runtime.update",
            json!({"runtime":"codex","action":"update","targetVersion":"0.179.0"}),
        )
        .await;
        phase(&mut rx, RuntimeUpdatePhase::Succeeded).await;
        assert_ne!(
            managed_binary(&app.home, RuntimeKind::Codex).unwrap(),
            first
        );
        assert!(first.is_file());
        assert_eq!(std::fs::read(&old_path).unwrap(), old);
        call(
            &app,
            "settings.update",
            json!({"runtimeConfig":{"codex":{"binaryPath":old_path}}}),
        )
        .await;
        let info = call(&app, "runtime.detectOne", json!({"runtime":"codex"})).await;
        assert_eq!(info["installSource"], "custom");
        assert_eq!(info["path"], json!(old_path));
        cleanup(app).await;
    }
}

#[tokio::test]
async fn runtime_update_keeps_previous_cli_on_path_download_version_and_activation_failures() {
    for (mode, reason) in [
        ("mismatch", "安装目录外"),
        ("offline", "补装"),
        ("wrong", "0.178.0"),
        ("rollback", "0.177.3"),
        ("handshake", "app-server 初始化失败"),
        ("pipe", "app-server 初始化失败"),
    ] {
        let app = codex_install_fixture(mode, false).await;
        let mut rx = app.broadcast_tx.subscribe();
        let bin = app.home.join("npm global/bin/codex");
        let old = std::fs::read(&bin).unwrap();
        call(
            &app,
            "runtime.update",
            json!({"runtime":"codex","action":"manage","targetVersion":"0.179.0"}),
        )
        .await;
        let result = phase(&mut rx, RuntimeUpdatePhase::Failed).await;
        assert!(
            result.error.as_deref().unwrap().contains(reason),
            "{mode}: {result:?}"
        );
        assert_eq!(std::fs::read(&bin).unwrap(), old);
        assert_eq!(
            std::fs::read_dir(app.home.join("npm global/lib/node_modules/@openai"))
                .unwrap()
                .count(),
            1
        );
        assert_eq!(
            app.runtimes.read().await[0].version.as_deref(),
            Some("codex-cli 0.177.3")
        );
        cleanup(app).await;
    }
}

async fn seed_managed_claude_1_0_0(app: &AppState) {
    let root = app.home.join("tools/claude-acp");
    let bin = root.join("versions/1.0.0/node_modules/.bin/claude-agent-acp");
    std::fs::create_dir_all(bin.parent().unwrap()).unwrap();
    std::fs::write(&bin, "#!/bin/sh\nexit 0\n").unwrap();
    std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
    let pkg =
        root.join("versions/1.0.0/node_modules/@agentclientprotocol/claude-agent-acp/package.json");
    std::fs::create_dir_all(pkg.parent().unwrap()).unwrap();
    std::fs::write(
        &pkg,
        r#"{"name":"@agentclientprotocol/claude-agent-acp","version":"1.0.0"}"#,
    )
    .unwrap();
    std::fs::write(
        root.join("active.json"),
        r#"{"version":"1.0.0","directory":"1.0.0"}"#,
    )
    .unwrap();
    let mut info = agenta_runtime::detect::pending_runtime(RuntimeKind::Claude, true);
    info.available = true;
    info.adapter_ready = true;
    info.version = Some("1.0.0".into());
    info.path = Some(bin.to_string_lossy().into_owned());
    info.install_source = Some(agenta_protocol::RuntimeInstallSource::Managed);
    info.update_capability = Some(agenta_protocol::RuntimeUpdateCapability::AutoManaged);
    *app.runtimes.write().await = vec![info];
}

#[tokio::test]
async fn runtime_update_preflight_rejects_incompatible_acp_candidate_and_preserves_active_version() {
    for (label, adapter_body, expected) in [
        (
            "protocol-mismatch",
            r#"read -r line
echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":2,"agentCapabilities":{}}}'
exit 0"#,
            "protocolVersion",
        ),
        (
            "client-capabilities-rejected",
            r#"read -r line
echo '{"jsonrpc":"2.0","id":1,"error":{"code":-32602,"message":"Unknown clientCapabilities.elicitation field"}}'
exit 0"#,
            "clientCapabilities",
        ),
    ] {
        let mut app = fixture().await;
        app.broadcast_tx = broadcast::channel(512).0;
        seed_managed_claude_1_0_0(&app).await;
        let npm = app.home.join("npm");
        let script = format!(
            r#"#!/bin/sh
set -eu
stage="$5"
root="$stage/node_modules"
/bin/mkdir -p "$root/.bin" "$root/@agentclientprotocol/claude-agent-acp"
echo '{{"name":"@agentclientprotocol/claude-agent-acp","version":"1.2.3"}}' > "$root/@agentclientprotocol/claude-agent-acp/package.json"
/bin/cat > "$root/.bin/claude-agent-acp" <<'ADAPTER'
#!/bin/sh
{adapter_body}
ADAPTER
/bin/chmod +x "$root/.bin/claude-agent-acp"
"#
        );
        std::fs::write(&npm, &script).unwrap();
        std::fs::set_permissions(&npm, std::fs::Permissions::from_mode(0o755)).unwrap();
        call(
            &app,
            "settings.update",
            json!({"runtimeEnv":{"claude":{"PATH":app.home}}}),
        )
        .await;
        let mut rx = app.broadcast_tx.subscribe();
        call(
            &app,
            "runtime.update",
            json!({"runtime":"claude","action":"update","targetVersion":"1.2.3"}),
        )
        .await;
        let result = phase(&mut rx, RuntimeUpdatePhase::Failed).await;
        let error = result.error.as_deref().unwrap_or_default();
        assert!(error.contains(expected), "{label}: {result:?}");
        assert!(error.contains("已自动保留原版本"), "{label}: {result:?}");
        let active = app.home.join("tools/claude-acp/active.json");
        assert_eq!(
            std::fs::read_to_string(&active).unwrap(),
            r#"{"version":"1.0.0","directory":"1.0.0"}"#
        );
        let old_bin = app
            .home
            .join("tools/claude-acp/versions/1.0.0/node_modules/.bin/claude-agent-acp");
        assert!(old_bin.is_file());
        let versions = app.home.join("tools/claude-acp/versions");
        let entries: Vec<_> = std::fs::read_dir(&versions)
            .unwrap()
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .collect();
        assert!(entries.iter().any(|entry| entry == "1.0.0"), "{label}: {entries:?}");
        assert!(
            entries.iter().all(|entry| !entry.starts_with("1.2.3")),
            "{label}: {entries:?}"
        );
        assert_eq!(
            app.runtimes
                .read()
                .await
                .iter()
                .find(|info| info.kind == RuntimeKind::Claude)
                .and_then(|info| info.version.as_deref()),
            Some("1.0.0")
        );
        let staging = std::fs::read_dir(app.home.join("tools/claude-acp"))
            .unwrap()
            .flatten()
            .filter(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with("staging-")
            })
            .count();
        assert_eq!(staging, 0);
        cleanup(app).await;
    }
}

#[tokio::test]
async fn runtime_update_preflight_rejects_exiting_codex_candidate_and_preserves_active_version() {
    let mut app = fixture().await;
    app.broadcast_tx = broadcast::channel(512).0;
    let root = app.home.join("tools/codex");
    let old_bin = root.join("versions/0.178.0/node_modules/.bin/codex");
    std::fs::create_dir_all(old_bin.parent().unwrap()).unwrap();
    std::fs::write(
        &old_bin,
        "#!/bin/sh\nif [ \"$1\" = --version ]; then echo codex-cli 0.178.0; exit 0; fi\nexit 0\n",
    )
    .unwrap();
    std::fs::set_permissions(&old_bin, std::fs::Permissions::from_mode(0o755)).unwrap();
    let old_pkg = root.join("versions/0.178.0/node_modules/@openai/codex/package.json");
    std::fs::create_dir_all(old_pkg.parent().unwrap()).unwrap();
    std::fs::write(
        &old_pkg,
        r#"{"name":"@openai/codex","version":"0.178.0"}"#,
    )
    .unwrap();
    std::fs::write(
        root.join("active.json"),
        r#"{"version":"0.178.0","directory":"0.178.0"}"#,
    )
    .unwrap();
    let mut info = agenta_runtime::detect::pending_runtime(RuntimeKind::Codex, true);
    info.available = true;
    info.adapter_ready = true;
    info.version = Some("codex-cli 0.178.0".into());
    info.path = Some(old_bin.to_string_lossy().into_owned());
    info.install_source = Some(agenta_protocol::RuntimeInstallSource::Managed);
    info.update_capability = Some(agenta_protocol::RuntimeUpdateCapability::AutoManaged);
    *app.runtimes.write().await = vec![info];
    let npm = app.home.join("npm");
    std::fs::write(
        &npm,
        r#"#!/bin/sh
set -eu
stage="$5"
root="$stage/node_modules"
/bin/mkdir -p "$root/.bin" "$root/@openai/codex/bin"
echo '{"name":"@openai/codex","version":"0.179.0"}' > "$root/@openai/codex/package.json"
/bin/cat > "$root/@openai/codex/bin/codex.js" <<'CLI'
#!/bin/sh
if [ "$1" = app-server ]; then
  echo 'Error: app-server unsupported' >&2
  exit 1
fi
echo codex-cli 0.179.0
CLI
/bin/chmod +x "$root/@openai/codex/bin/codex.js"
/bin/ln -s ../@openai/codex/bin/codex.js "$root/.bin/codex"
"#,
    )
    .unwrap();
    std::fs::set_permissions(&npm, std::fs::Permissions::from_mode(0o755)).unwrap();
    call(
        &app,
        "settings.update",
        json!({"runtimeEnv":{"codex":{"PATH":app.home}}}),
    )
    .await;
    let mut rx = app.broadcast_tx.subscribe();
    call(
        &app,
        "runtime.update",
        json!({"runtime":"codex","action":"update","targetVersion":"0.179.0"}),
    )
    .await;
    let result = phase(&mut rx, RuntimeUpdatePhase::Failed).await;
    let error = result.error.as_deref().unwrap_or_default();
    assert!(error.contains("app-server 初始化失败"), "{result:?}");
    assert!(error.contains("已自动保留原版本"), "{result:?}");
    assert_eq!(
        std::fs::read_to_string(root.join("active.json")).unwrap(),
        r#"{"version":"0.178.0","directory":"0.178.0"}"#
    );
    assert!(old_bin.is_file());
    let entries: Vec<_> = std::fs::read_dir(root.join("versions"))
        .unwrap()
        .flatten()
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .collect();
    assert!(entries.iter().any(|entry| entry == "0.178.0"), "{entries:?}");
    assert!(
        entries.iter().all(|entry| !entry.starts_with("0.179.0")),
        "{entries:?}"
    );
    assert_eq!(
        app.runtimes
            .read()
            .await
            .iter()
            .find(|info| info.kind == RuntimeKind::Codex)
            .and_then(|info| info.version.as_deref()),
        Some("codex-cli 0.178.0")
    );
    cleanup(app).await;
}
