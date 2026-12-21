//! Package managers receive only the runtime's transport environment, never its model credentials.
use crate::{
    rpc::{conflict, internal, invalid_params},
    state::AppState,
};
use agenta_protocol::{
    RpcError, RuntimeCheckUpdateParams, RuntimeInfo, RuntimeInstallSource as Source, RuntimeKind,
    RuntimeSettings, RuntimeUpdateCapability as Capability, RuntimeUpdateCheck,
    RuntimeUpdateParams, RuntimeUpdatePhase as Phase, RuntimeUpdateState, ServerEvent,
};
use agenta_runtime::{detect, runtime_env, runtime_install as install};
use anyhow::{ensure, Context, Result};
use chrono::Utc;
use std::{collections::BTreeMap, path::Path, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::Command,
    sync::{watch, Mutex},
    time::timeout,
};

type Env = BTreeMap<String, String>;

#[derive(Default)]
pub struct Updates {
    jobs: Mutex<BTreeMap<RuntimeKind, Job>>,
    checks: Mutex<BTreeMap<RuntimeKind, (Env, RuntimeUpdateCheck)>>,
}

struct Job {
    state: RuntimeUpdateState,
    cancel: Option<watch::Sender<bool>>,
}

impl Updates {
    pub async fn status(&self, kind: Option<RuntimeKind>) -> Vec<RuntimeUpdateState> {
        self.jobs
            .lock()
            .await
            .values()
            .filter(|job| kind.is_none_or(|k| k == job.state.runtime))
            .map(|job| job.state.clone())
            .collect()
    }

    pub async fn cancel(&self, kind: RuntimeKind) -> Result<RuntimeUpdateState, RpcError> {
        let jobs = self.jobs.lock().await;
        let job = jobs.get(&kind).ok_or_else(|| conflict("没有更新任务"))?;
        let tx = job
            .cancel
            .as_ref()
            .ok_or_else(|| conflict("更新已结束或正在提交"))?;
        tx.send(true).map_err(|_| conflict("更新已结束"))?;
        Ok(job.state.clone())
    }
}

struct Target {
    info: RuntimeInfo,
    cfg: RuntimeSettings,
    source: Source,
    capability: Capability,
    env: Env,
}

impl Target {
    async fn load(app: &AppState, info: RuntimeInfo) -> Result<Self, RpcError> {
        let kind = info.kind;
        let settings = app
            .store
            .settings(&app.home.to_string_lossy())
            .await
            .map_err(internal)?;
        let cfg = settings
            .runtime_config
            .get(kind.as_str())
            .cloned()
            .unwrap_or_default();
        if !info.enabled || cfg.enabled == Some(false) {
            return Err(conflict("运行时已停用"));
        }
        let (source, capability) = install::classify(&app.home, kind, info.path.as_deref(), &cfg);
        let vars = settings
            .runtime_env
            .get(kind.as_str())
            .cloned()
            .unwrap_or_default();
        let env = runtime_env::resolve_runtime_env(kind, &vars)
            .vars
            .into_iter()
            .filter(|(key, _)| {
                matches!(
                    key.to_ascii_uppercase().as_str(),
                    "PATH"
                        | "HTTP_PROXY"
                        | "HTTPS_PROXY"
                        | "ALL_PROXY"
                        | "NO_PROXY"
                        | "NODE_EXTRA_CA_CERTS"
                )
            })
            .collect();
        Ok(Self {
            info,
            cfg,
            source,
            capability,
            env,
        })
    }

    fn command(&self, program: &str) -> Command {
        let mut cmd = Command::new(program);
        cmd.env_clear();
        for name in [
            "HOME",
            "USER",
            "PATH",
            "LANG",
            "TMPDIR",
            "SHELL",
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "ALL_PROXY",
            "NO_PROXY",
            "http_proxy",
            "https_proxy",
            "all_proxy",
            "no_proxy",
        ] {
            if let Some(value) = std::env::var_os(name) {
                cmd.env(name, value);
            }
        }
        cmd.envs(&self.env).stdin(Stdio::null()).kill_on_drop(true);
        cmd
    }

    fn scrub(&self, text: &str) -> String {
        runtime_env::redact_diagnostic(text, &self.env, &self.cfg)
    }

    async fn latest(&self) -> Result<String> {
        let package = install::package(self.info.kind).context("请通过来源应用更新")?;
        let output = timeout(
            Duration::from_secs(10),
            self.command("npm")
                .args(["view", package, "version", "--json", "--fetch-retries=0"])
                .output(),
        )
        .await
        .context("检查更新超时")?
        .context("无法启动 npm，请检查 Node.js 和 PATH")?;
        ensure!(
            output.status.success(),
            "npm: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        let version: String = serde_json::from_slice(&output.stdout)?;
        ensure!(install::valid_version(&version), "版本号无效");
        Ok(version)
    }

    async fn check(&self, updates: &Updates, force: bool) -> RuntimeUpdateCheck {
        let kind = self.info.kind;
        if !force {
            if let Some((env, result)) = updates.checks.lock().await.get(&kind) {
                if *env == self.env
                    && result.install_source == self.source
                    && result.current_version == self.info.version
                    && Utc::now() - result.checked_at < chrono::Duration::minutes(30)
                {
                    return result.clone();
                }
            }
        }
        let mut result = RuntimeUpdateCheck {
            runtime: kind,
            current_version: self.info.version.clone(),
            latest_version: None,
            update_available: false,
            install_source: self.source,
            update_capability: self.capability,
            checked_at: Utc::now(),
            command: None,
            error: None,
            hint: match self.capability {
                Capability::Manual => Some("请手动更新，Agenta 不会覆盖此路径".into()),
                Capability::AppExternal => Some("请通过来源应用更新".into()),
                _ => None,
            },
        };
        if install::package(kind).is_some() && self.capability != Capability::AppExternal {
            match self.latest().await {
                Ok(version) => {
                    result.update_available =
                        self.info.available && newer(&version, self.info.version.as_deref());
                    result.latest_version = Some(version);
                }
                Err(error) => result.error = Some(self.scrub(&format!("{error:#}"))),
            }
        }
        if self.capability == Capability::PackageManager {
            let action = if self.info.available {
                "update"
            } else {
                "install"
            };
            if let Ok((cmd, args)) = install::install_command(
                kind,
                self.source,
                action,
                result.latest_version.as_deref().unwrap_or("0.0.0"),
                None,
            ) {
                let hint = format!("{} {}", cmd, args.join(" "));
                result.command = Some(if result.latest_version.is_some() {
                    hint
                } else {
                    hint.replace("@0.0.0", "@latest")
                });
            }
        }
        if result.error.is_none() {
            updates
                .checks
                .lock()
                .await
                .insert(kind, (self.env.clone(), result.clone()));
        }
        result
    }
}

fn matches_version(output: &str, version: &str) -> bool {
    output
        .split_whitespace()
        .any(|v| v.trim_start_matches('v') == version)
}

// CLI version strings often include the executable name, e.g. "codex-cli 0.99.0".
fn newer(latest: &str, current: Option<&str>) -> bool {
    let Some(current) = current.and_then(|s| {
        s.split_whitespace()
            .map(|v| v.trim_start_matches('v'))
            .find(|v| install::valid_version(v))
    }) else {
        return false;
    };
    install::compare_versions(latest, current).is_gt()
}

pub async fn check(
    app: &AppState,
    params: RuntimeCheckUpdateParams,
) -> Result<Vec<RuntimeUpdateCheck>, RpcError> {
    let infos = app.runtimes.read().await.clone();
    let checks = infos
        .into_iter()
        .filter(|i| i.enabled && params.runtime.is_none_or(|kind| kind == i.kind))
        .map(|info| async move {
            let target = Target::load(app, info).await?;
            Ok(target.check(&app.runtime_updates, params.force).await)
        });
    futures::future::try_join_all(checks).await
}

pub async fn start(
    app: &AppState,
    params: RuntimeUpdateParams,
) -> Result<RuntimeUpdateState, RpcError> {
    let kind = params.runtime;
    let info = app
        .runtimes
        .read()
        .await
        .iter()
        .find(|i| i.kind == kind)
        .cloned()
        .ok_or_else(|| invalid_params("未知运行时"))?;
    let target = Target::load(app, info).await?;
    if !matches!(
        target.capability,
        Capability::AutoManaged | Capability::PackageManager
    ) || install::package(kind).is_none()
    {
        return Err(invalid_params("此来源不支持自动更新"));
    }
    if params.action
        != if target.info.available {
            "update"
        } else {
            "install"
        }
        || params
            .target_version
            .as_ref()
            .is_some_and(|v| !install::valid_version(v))
    {
        return Err(invalid_params("操作或目标版本无效，请重新检测"));
    }
    let state = RuntimeUpdateState {
        runtime: kind,
        phase: Phase::Checking,
        action: Some(params.action.clone()),
        target_version: params.target_version.clone(),
        logs: vec![],
        error: None,
        updated_at: Utc::now(),
    };
    let (tx, rx) = watch::channel(false);
    let mut jobs = app.runtime_updates.jobs.lock().await;
    if jobs.get(&kind).is_some_and(|job| {
        matches!(
            job.state.phase,
            Phase::Checking | Phase::Updating | Phase::Verifying
        )
    }) {
        return Err(conflict("该运行时正在更新"));
    }
    jobs.insert(
        kind,
        Job {
            state: state.clone(),
            cancel: Some(tx),
        },
    );
    app.broadcast(ServerEvent::RuntimeUpdateUpdated {
        state: state.clone(),
    });
    drop(jobs);
    let app = app.clone();
    tokio::spawn(async move { run(&app, &target, params, rx).await });
    Ok(state)
}

async fn publish(app: &AppState, kind: RuntimeKind, change: impl FnOnce(&mut RuntimeUpdateState)) {
    let mut jobs = app.runtime_updates.jobs.lock().await;
    let job = jobs.get_mut(&kind).unwrap();
    change(&mut job.state);
    job.state.updated_at = Utc::now();
    if matches!(
        job.state.phase,
        Phase::Succeeded | Phase::Cancelled | Phase::Failed
    ) {
        job.cancel = None;
    }
    app.broadcast(ServerEvent::RuntimeUpdateUpdated {
        state: job.state.clone(),
    });
}

async fn run_package_manager(
    app: &AppState,
    target: &Target,
    program: &str,
    args: Vec<String>,
) -> Result<()> {
    let kind = target.info.kind;
    let mut child = target
        .command(program)
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .with_context(|| format!("无法启动 {program}"))?;
    let mut out = BufReader::new(child.stdout.take().unwrap()).lines();
    let mut err = BufReader::new(child.stderr.take().unwrap()).lines();
    let (mut stdout, mut stderr) = (true, true);
    while stdout || stderr {
        let line = tokio::select! {
            line = out.next_line(), if stdout => {let line=line?;stdout=line.is_some();line}
            line = err.next_line(), if stderr => {let line=line?;stderr=line.is_some();line}
        };
        if let Some(line) = line {
            let safe = target.scrub(&line);
            publish(app, kind, |state| {
                if state.logs.len() >= 200 {
                    state.logs.remove(0);
                }
                state.logs.push(safe);
            })
            .await;
        }
    }
    let status = child.wait().await?;
    ensure!(status.success(), "{program} {status}");
    Ok(())
}

async fn prepare_npm(target: &Target) -> Result<install::NpmUpdate> {
    let out = timeout(
        Duration::from_secs(10),
        target.command("npm").args(["prefix", "-g"]).output(),
    )
    .await
    .context("读取 npm 全局目录超时")??;
    ensure!(
        out.status.success(),
        "无法读取 npm 全局目录：{}",
        String::from_utf8_lossy(&out.stderr)
    );
    install::NpmUpdate::prepare(
        Path::new(std::str::from_utf8(&out.stdout)?.trim()),
        target.info.path.as_deref(),
        &target.env,
    )
}

async fn verify_npm_candidate(
    app: &AppState,
    target: &Target,
    update: &install::NpmUpdate,
    version: &str,
) -> Result<()> {
    let entry = update.candidate(version)?;
    let path = entry.to_str().context("无效的安装路径")?;
    let actual = match detect::probe_version(target.command(path)).await {
        Ok(actual) => actual,
        Err(err) => {
            let Some((name, args)) = update.repair(version, &err)? else {
                return Err(err);
            };
            publish(app, target.info.kind, |state| {
                if state.logs.len() >= 200 {
                    state.logs.remove(0);
                }
                state.logs.push(format!("缺少平台依赖 {name}，正在补装"));
            })
            .await;
            run_package_manager(app, target, "npm", args)
                .await
                .with_context(|| format!("补装 {name} 失败"))?;
            update.attach_dependency(&name)?;
            detect::probe_version(target.command(path)).await?
        }
    };
    ensure!(
        matches_version(&actual, version),
        "候选版本不匹配：预期 {version}，实际 {actual}"
    );
    Ok(())
}

async fn execute(
    app: &AppState,
    target: &Target,
    params: &RuntimeUpdateParams,
    staging: Option<&Path>,
) -> Result<(String, Option<RuntimeInfo>, Option<install::NpmUpdate>)> {
    let kind = params.runtime;
    let version = match &params.target_version {
        Some(v) => v.clone(),
        None => target.latest().await?,
    };
    let npm = if target.source == Source::NpmGlobal && install::NpmUpdate::supported(kind) {
        Some(prepare_npm(target).await?)
    } else {
        None
    };
    let prefix = npm.as_ref().map(install::NpmUpdate::stage).or(staging);
    let (program, args) =
        install::install_command(kind, target.source, &params.action, &version, prefix)?;
    if let Some(dir) = staging {
        install::ensure_safe_managed_layout(&app.home)?;
        tokio::fs::create_dir(dir).await?;
    }
    publish(app, kind, |state| {
        state.phase = Phase::Updating;
        state.target_version = Some(version.clone());
    })
    .await;
    run_package_manager(app, target, &program, args).await?;
    if let Some(update) = &npm {
        verify_npm_candidate(app, target, update, &version)
            .await
            .context("新版本验证失败，未替换原安装")?;
    }
    publish(app, kind, |state| state.phase = Phase::Verifying).await;
    if let Some(dir) = staging {
        install::validate_claude_install(dir, &version)?;
        // Probe the actual candidate (including session/new) before the only
        // commit point. A fail here cannot strand an unusable active.json.
        let existing = dir.parent().unwrap().join("versions").join(&version);
        let candidate = if existing.exists() {
            install::validate_claude_install(&existing, &version)?;
            existing.as_path()
        } else {
            dir
        };
        let mut env = app.runtime_env_for(kind).await;
        env.insert(
            runtime_env::BINARY_OVERRIDE.into(),
            candidate
                .join("node_modules/.bin/claude-agent-acp")
                .to_string_lossy()
                .into_owned(),
        );
        let mut probe = detect::detect_one(&app.home, kind, &env, &target.cfg, None).await;
        ensure!(
            probe.available && probe.adapter_ready,
            "{}",
            probe.diagnostic_error.as_ref().unwrap_or(&probe.detail)
        );
        // An adapter awaiting authentication may not advertise an agent version.
        ensure!(
            probe
                .version
                .as_deref()
                .is_none_or(|v| matches_version(v, &version)),
            "适配器版本与安装包不匹配"
        );
        probe.version = Some(version.clone());
        return Ok((version, Some(probe), None));
    }
    Ok((version, None, npm))
}

async fn verify_installed(app: &AppState, kind: RuntimeKind, version: &str) -> Result<()> {
    let info = app
        .detect_one(kind, None)
        .await
        .map_err(|e| anyhow::anyhow!(e.message))?;
    let path = info.path.as_deref().unwrap_or("未找到可执行文件");
    ensure!(
        info.available && info.adapter_ready,
        "更新后运行时不可用（{path}）：{}",
        info.diagnostic_error.as_ref().unwrap_or(&info.detail)
    );
    let actual = info.version.context("更新后未检测到版本号")?;
    ensure!(
        matches_version(&actual, version),
        "更新后版本不匹配：预期 {version}，实际 {actual}（{path}）"
    );
    Ok(())
}

async fn run(
    app: &AppState,
    target: &Target,
    params: RuntimeUpdateParams,
    mut cancel: watch::Receiver<bool>,
) {
    let kind = params.runtime;
    let staging = (target.source == Source::Managed).then(|| {
        app.home
            .join("tools/claude-acp")
            .join(format!("staging-{}", uuid::Uuid::new_v4()))
    });
    let outcome = tokio::select! {
        biased;
        _ = cancel.changed() => None,
        result = timeout(Duration::from_secs(600),execute(app,target,&params,staging.as_deref())) => Some(result.context("更新超时").and_then(|r|r)),
    };
    // Serialize the last cancellation check with closing the cancellation window.
    let cancelled = {
        let mut jobs = app.runtime_updates.jobs.lock().await;
        jobs.get_mut(&kind).unwrap().cancel = None;
        *cancel.borrow()
    };
    let result = match outcome {
        Some(result) if !cancelled => Some(
            async {
                let (version, probe, npm) = result?;
                app.runtime_updates.checks.lock().await.remove(&kind);
                if let (Some(dir), Some(mut info)) = (&staging, probe) {
                    let settings = app.store.settings(&app.home.to_string_lossy()).await?;
                    ensure!(
                        settings
                            .runtime_config
                            .get(kind.as_str())
                            .cloned()
                            .unwrap_or_default()
                            == target.cfg,
                        "更新期间运行时配置已变更"
                    );
                    let mut preserve = false;
                    for session in app
                        .store
                        .list_sessions()
                        .await?
                        .iter()
                        .filter(|s| s.runtime == kind)
                    {
                        if app.runtime_manager.is_running(&session.id).await {
                            preserve = true;
                            break;
                        }
                    }
                    let mut runtimes = app.runtimes.write().await;
                    let current = runtimes
                        .iter_mut()
                        .find(|i| i.kind == kind)
                        .context("运行时已移除")?;
                    install::activate_claude_preserving(&app.home, dir, &version, preserve)?;
                    info.path = Some(
                        install::managed_claude(&app.home)
                            .context("激活后无法找到适配器")?
                            .to_string_lossy()
                            .into_owned(),
                    );
                    *current = info;
                    app.broadcast(ServerEvent::Runtimes {
                        runtimes: runtimes.clone(),
                    });
                } else if let Some(mut update) = npm {
                    let fresh = Target::load(app, target.info.clone())
                        .await
                        .map_err(|e| anyhow::anyhow!(e.message))?;
                    ensure!(
                        fresh.cfg == target.cfg
                            && fresh.env == target.env
                            && fresh.source == target.source,
                        "更新期间运行时配置已变更"
                    );
                    update.activate()?;
                    let check = verify_installed(app, kind, &version).await;
                    update.finish(check.is_ok()).with_context(|| {
                        format!("安装回滚失败，保留目录 {}", update.stage().display())
                    })?;
                    if let Err(err) = check {
                        let _ = app.detect_one(kind, None).await;
                        return Err(err.context("更新验证失败，已恢复更新前状态"));
                    }
                } else {
                    verify_installed(app, kind, &version).await?;
                }
                Ok::<_, anyhow::Error>(())
            }
            .await,
        ),
        _ => None,
    };
    if let Some(dir) = staging {
        let _ = tokio::fs::remove_dir_all(dir).await;
    }
    publish(app, kind, |state| match result {
        None => state.phase = Phase::Cancelled,
        Some(Ok(())) => state.phase = Phase::Succeeded,
        Some(Err(error)) => {
            state.phase = Phase::Failed;
            state.error = Some(target.scrub(&format!("{error:#}")));
        }
    })
    .await;
}
