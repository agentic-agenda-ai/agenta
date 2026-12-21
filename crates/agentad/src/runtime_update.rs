//! Package managers receive only the runtime's transport environment, never its model credentials.
mod native;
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
        if install::native_download(self.info.kind) {
            return Ok(native::latest(self).await?.version);
        }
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
        if self.capability == Capability::AutoManaged {
            match self.latest().await {
                Ok(version) => {
                    result.update_available =
                        self.info.available && newer(&version, self.info.version.as_deref());
                    result.latest_version = Some(version);
                }
                Err(error) => result.error = Some(self.scrub(&format!("{error:#}"))),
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
    if target.capability != Capability::AutoManaged {
        return Err(invalid_params("此来源不支持自动更新"));
    }
    if params.action
        != if target.source != Source::Managed {
            "manage"
        } else if target.info.available {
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

async fn execute(
    app: &AppState,
    target: &Target,
    params: &RuntimeUpdateParams,
    staging: &Path,
) -> Result<(install::Candidate, RuntimeInfo)> {
    let kind = params.runtime;
    let release = if install::native_download(kind) {
        Some(native::latest(target).await?)
    } else {
        None
    };
    let version = match (&release, &params.target_version) {
        (Some(release), requested) => {
            ensure!(
                requested.as_ref().is_none_or(|v| *v == release.version),
                "发布版本已变更，请重新检查更新"
            );
            release.version.clone()
        }
        (_, Some(v)) => v.clone(),
        _ => target.latest().await?,
    };
    publish(app, kind, |state| {
        state.phase = Phase::Updating;
        state.target_version = Some(version.clone());
    })
    .await;
    if let Some(release) = release {
        native::download(target, &release, staging).await?;
    } else {
        run_package_manager(
            app,
            target,
            "npm",
            install::npm_args(kind, &version, staging)?,
        )
        .await?;
        if let Some(entry) = install::platform_check(kind, staging, &version)? {
            let path = entry.to_str().context("无效的安装路径")?;
            match detect::probe_version(target.command(path)).await {
                Ok(actual) => ensure!(
                    matches_version(&actual, &version),
                    "候选版本不匹配：预期 {version}，实际 {actual}"
                ),
                Err(err) => {
                    let Some((name, args)) = install::platform_repair(staging, &version, &err)?
                    else {
                        return Err(err);
                    };
                    publish(app, kind, |state| {
                        if state.logs.len() >= 200 {
                            state.logs.remove(0);
                        }
                        state.logs.push(format!("缺少平台依赖 {name}，正在补装"));
                    })
                    .await;
                    run_package_manager(app, target, "npm", args)
                        .await
                        .with_context(|| format!("补装 {name} 失败"))?;
                }
            }
        }
    }
    publish(app, kind, |state| state.phase = Phase::Verifying).await;
    let candidate = install::Candidate::prepare(&app.home, kind, staging, &version)?;
    let entry = candidate.binary();
    let path = entry.to_str().context("无效的安装路径")?;
    let mut env = app.runtime_env_for(kind).await;
    env.insert(runtime_env::BINARY_OVERRIDE.into(), path.into());
    let mut info = detect::detect_one(&app.home, kind, &env, &target.cfg, None).await;
    ensure!(
        info.path.as_deref() == Some(path) && info.install_source == Some(Source::Managed),
        "检测到的入口与候选版本不符"
    );
    ensure!(
        info.available && info.adapter_ready,
        "新版本验证失败：{}",
        info.diagnostic_error.as_ref().unwrap_or(&info.detail)
    );
    // Some ACP adapters require authentication before reporting their version.
    if info.version.is_none() && install::adapter_manifest_version(kind) {
        info.version = Some(version.clone());
    }
    let actual = info.version.as_deref().context("未检测到候选版本号")?;
    ensure!(
        matches_version(actual, &version),
        "版本不匹配：预期 {version}，实际 {actual}"
    );
    Ok((candidate, info))
}

async fn run(
    app: &AppState,
    target: &Target,
    params: RuntimeUpdateParams,
    mut cancel: watch::Receiver<bool>,
) {
    let kind = params.runtime;
    let staging = match install::create_staging(&app.home, kind) {
        Ok(dir) => dir,
        Err(err) => {
            publish(app, kind, |state| {
                state.phase = Phase::Failed;
                state.error = Some(target.scrub(&format!("{err:#}")));
            })
            .await;
            return;
        }
    };
    let outcome = tokio::select! {
        biased;
        _ = cancel.changed() => None,
        result = timeout(Duration::from_secs(600),execute(app,target,&params,&staging)) => Some(result.context("更新超时").and_then(|r|r)),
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
                let (candidate, info) = result?;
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
                let fresh = Target::load(app, target.info.clone())
                    .await
                    .map_err(|e| anyhow::anyhow!(e.message))?;
                ensure!(
                    fresh.cfg == target.cfg
                        && fresh.env == target.env
                        && fresh.source == target.source,
                    "更新期间运行时配置已变更"
                );
                let mut runtimes = app.runtimes.write().await;
                let current = runtimes
                    .iter_mut()
                    .find(|i| i.kind == kind)
                    .context("运行时已移除")?;
                ensure!(
                    current.enabled && current.path == target.info.path,
                    "更新期间运行时入口已变更"
                );
                candidate.commit(preserve)?;
                *current = info;
                app.broadcast(ServerEvent::Runtimes {
                    runtimes: runtimes.clone(),
                });
                drop(runtimes);
                app.runtime_updates.checks.lock().await.remove(&kind);
                Ok::<_, anyhow::Error>(())
            }
            .await,
        ),
        _ => None,
    };
    let _ = tokio::fs::remove_dir_all(staging).await;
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
