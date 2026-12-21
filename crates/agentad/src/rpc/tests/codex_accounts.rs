use super::*;
use std::os::unix::fs::PermissionsExt;
use tokio::fs;

async fn profile(state: &AppState, name: &str) -> CodexAccount {
    let dir = state.home.join(name);
    fs::create_dir(&dir).await.unwrap();
    fs::write(dir.join("auth.json"), "fixture-login-do-not-serialize")
        .await
        .unwrap();
    let result = dispatch(
        state,
        "codexAccount.add",
        Some(json!({"home":dir,"name":name})),
    )
    .await
    .unwrap();
    serde_json::from_value(result).unwrap()
}

#[tokio::test]
async fn named_profiles_are_scoped_to_agents_and_pinned_across_session_recovery() {
    let state = fixture().await;
    let cli = state.home.join("codex");
    fs::write(&cli, r#"#!/bin/sh
case "$*" in
  *--version*) echo test; exit 0 ;;
  *"login status"*) test \
    -f "$CODEX_HOME/auth.json"
    exit $? ;;
esac
while IFS= read -r frame; do
  case "$frame" in
    *'"method":"initialize"'*) echo '{"id":1,"result":{}}' ;;
    *'"method":"model/list"'*) echo '{"id":2,"result":{"data":[{"model":"'"${CODEX_HOME##*/}"'-model","isDefault":true}]}}' ;;
  esac
done
"#).await.unwrap();
    fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o700))
        .await
        .unwrap();
    let mut settings = AppSettings::default();
    settings.runtime_env.insert(
        "codex".into(),
        [("PATH".into(), state.home.display().to_string())].into(),
    );
    state.store.save_settings(&settings).await.unwrap();

    let work = profile(&state, "work").await;
    let personal = profile(&state, "personal").await;
    assert!(state.account_home(RuntimeKind::Claude, &work.id).await.is_err());
    assert_eq!(work.runtime.models[0].id, "work-model");
    assert_eq!(personal.runtime.models[0].id, "personal-model");
    let snapshot = state.bootstrap().await.unwrap();
    assert_eq!(snapshot.codex_accounts.len(), 2);
    assert!(!serde_json::to_string(&snapshot)
        .unwrap()
        .contains("fixture-login-do-not-serialize"));
    assert!(dispatch(
        &state,
        "codexAccount.add",
        Some(json!({"name":"duplicate","home":work.home}))
    )
    .await
    .is_err());
    let saved = dispatch(
        &state,
        "agent.create",
        Some(json!({
            "runtime":"codex", "model":"work-model", "name":"Work", "codexAccountId": work.id
        })),
    )
    .await
    .unwrap();
    assert_eq!(saved["codexAccountId"], work.id);
    assert!(launch(
        &state,
        json!({
            "agentId":saved["id"],"temporaryWorkspace":true, "modelOverride":"personal-model",
        })
    )
    .await
    .is_err());
    // Provision without a real model call, then recover the saved profile as Codex.
    let mut session = launch(
        &state,
        json!({
            "agentId":saved["id"],"temporaryWorkspace":true,"runtimeOverride":"fake",
        }),
    )
    .await
    .unwrap();
    assert_eq!(session.codex_account_id.as_deref(), Some(work.id.as_str()));
    state
        .runtime_manager
        .stop_for_history(&session.id)
        .await
        .unwrap();
    session.runtime = RuntimeKind::Codex;
    session.model = "work-model".into();
    session.status = SessionStatus::WaitingInput;
    state.store.save_session(&session).await.unwrap();
    dispatch(
        &state,
        "agent.update",
        Some(json!({
            "agentId":saved["id"],"model":"personal-model","codexAccountId":personal.id
        })),
    )
    .await
    .unwrap();
    let ctx = runtime_recovery_context(&state, &session).await.unwrap();
    assert_eq!(ctx.codex_source_home, Path::new(&work.home));
    assert_eq!(ctx.agent.codex_account_id, Some(work.id.clone()));
    let next_agent = dispatch(
        &state,
        "agent.create",
        Some(json!({
            "runtime":"codex", "model":"personal-model", "name":"Reviewer", "codexAccountId": personal.id
        })),
    ).await.unwrap();
    session.codex_options = Some(CodexTurnOptions {
        permission_preset: Some(CodexPermissionPreset::FullAccess),
        permission_mode: Some("never".into()),
        fast: Some(true),
        ..Default::default()
    });
    state.store.save_session(&session).await.unwrap();
    assert!(state
        .store
        .set_session_approval_reviewer(&session.id, ApprovalReviewer::AutoReview)
        .await
        .unwrap());
    let switch = |model: &str| {
        dispatch(
            &state,
            "session.configureTarget",
            Some(json!({
                "sessionId": session.id, "agentId":next_agent["id"], "model":model
            })),
        )
    };
    assert!(
        switch("work-model").await.is_err(),
        "must reject the old account's model"
    );
    assert!(dispatch(
        &state,
        "codexAccount.remove",
        Some(json!({"accountId":work.id}))
    )
    .await
    .is_err());
    fs::remove_file(Path::new(&work.home).join("auth.json"))
        .await
        .unwrap();
    assert!(runtime_recovery_context(&state, &session).await.is_err());
    let switched: Session =
        serde_json::from_value(switch("personal-model").await.unwrap()).unwrap();
    assert_eq!(
        switched.codex_account_id.as_deref(),
        Some(personal.id.as_str())
    );
    assert_eq!(switched.event_count, session.event_count + 2);
    let next_ctx = runtime_recovery_context(&state, &switched).await.unwrap();
    assert_eq!(next_ctx.codex_source_home, Path::new(&personal.home));
    assert_eq!(next_ctx.approval_reviewer, ApprovalReviewer::User);
    let options = switched.codex_options.unwrap();
    assert_eq!(options.permission_mode.as_deref(), Some("on-request"));
    assert_eq!(options.permission_preset, None);
    assert_eq!(options.fast, Some(false));
    let cleared = dispatch(
        &state,
        "agent.update",
        Some(json!({
            "agentId":saved["id"],"codexAccountId":""
        })),
    )
    .await
    .unwrap();
    assert!(cleared.get("codexAccountId").is_none());
    let spare = profile(&state, "spare").await;
    dispatch(
        &state,
        "codexAccount.remove",
        Some(json!({"accountId":spare.id})),
    )
    .await
    .unwrap();
    assert!(Path::new(&spare.home).join("auth.json").is_file());
    cleanup(state).await;
}

#[tokio::test]
async fn runtime_auth_uses_selected_binary_and_scoped_cloud_environment() {
    let state = fixture().await;
    let bin = state.home.join("antigravity");
    fs::write(&bin, r#"#!/bin/sh
case "$*" in
  "login --status") echo 'Signed in as fixture@example.test'; exit 0 ;;
esac
while IFS= read -r frame; do
    id=${frame#*'"id":'}
    id=${id%%,*}
    case "$frame" in
        *'"method":"initialize"'*) result='{"authMethods":[{"id":"agent-platform"},{"id":"oauth-business"}],"agentCapabilities":{"loadSession":true,"sessionCapabilities":{"resume":{}},"auth":{"logout":{}}}}' ;;
        *'"method":"authenticate"'*'"methodId":"oauth-business"'*)
            echo 'https://accounts.google.com/o/oauth2/auth?fixture=1' >&2
            continue ;;
        *'"method":"authenticate"'*'"methodId":"agent-platform"'*)
            test "$GOOGLE_CLOUD_PROJECT" = "sample-project" || exit 5
            test "$GOOGLE_CLOUD_LOCATION" = "global" || exit 6
            result='{}' ;;
        *'"method":"session/new"'*) result='{"sessionId":"test"}' ;;
        *) exit 0 ;;
    esac
    echo "{\"id\":$id,\"result\":$result}"
done
"#).await.unwrap();
    fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o700))
        .await
        .unwrap();
    let patch = |path: Value| Some(json!({"runtimeConfig":{"antigravity":{"binaryPath":path}}}));
    assert!(
        dispatch(&state, "settings.update", patch(json!("relative")))
            .await
            .is_err()
    );
    dispatch(&state, "settings.update", patch(json!(bin)))
        .await
        .unwrap();
    let status = async |phase: RuntimeAuthPhase| {
        tokio::time::timeout(std::time::Duration::from_secs(30), async {
            loop {
                let auth = state
                    .runtime_auth
                    .status(Some(RuntimeKind::Antigravity))
                    .await;
                if let Some(auth) = auth.first() {
                    assert_ne!(auth.phase, RuntimeAuthPhase::Failed, "{:?}", auth.error);
                    if auth.phase == phase {
                        break auth.clone();
                    }
                }
                tokio::time::sleep(std::time::Duration::from_millis(25)).await;
            }
        })
        .await
        .unwrap()
    };
    dispatch(
        &state,
        "runtime.auth.login",
        Some(json!({"runtime":"antigravity","methodId":"oauth-business"})),
    )
    .await
    .unwrap();
    let waiting = status(RuntimeAuthPhase::AwaitingBrowser).await;
    assert_eq!(waiting.method_id.as_deref(), Some("oauth-business"));
    dispatch(
        &state,
        "runtime.auth.cancel",
        Some(json!({"runtime":"antigravity"})),
    )
    .await
    .unwrap();
    assert!(status(RuntimeAuthPhase::Cancelled).await.auth_url.is_none());
    dispatch(
        &state,
        "runtime.auth.login",
        Some(json!({"runtime":"antigravity","methodId":"agent-platform",
        "gcpProject":"sample-project","gcpLocation":"global"})),
    )
    .await
    .unwrap();
    status(RuntimeAuthPhase::Succeeded).await;
    let snapshot = state.bootstrap().await.unwrap();
    let info = snapshot
        .runtimes
        .iter()
        .find(|r| r.kind == RuntimeKind::Antigravity)
        .unwrap();
    assert_eq!(info.account_label.as_deref(), Some("fixture@example.test"));
    assert_eq!(
        snapshot.settings.runtime_config["antigravity"]
            .gcp_location
            .as_deref(),
        Some("global")
    );
    dispatch(&state, "settings.update", patch(Value::Null))
        .await
        .unwrap();
    assert!(
        state.bootstrap().await.unwrap().settings.runtime_config["antigravity"]
            .binary_path
            .is_none()
    );
}
