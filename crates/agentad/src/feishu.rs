use agenta_protocol::{
    Agent, LarkProfile, LarkSetup, LarkSetupPhase, LarkSetupStatus, ServerEvent,
};
use anyhow::{anyhow, bail, Context, Result};
use axum::http::Uri;
use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::Deserialize;
use serde_json::Value;
use std::future::{pending, Future};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::{broadcast, watch, Mutex};
use tokio::task::JoinHandle;
use uuid::Uuid;

const CLI_TIMEOUT: Duration = Duration::from_secs(10);
const LINK_TIMEOUT: Duration = Duration::from_secs(35);
const SETUP_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const OWNER_SCOPE: &str = "contact:user.base:readonly";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CliProfile {
    name: String,
    app_id: String,
    brand: String,
    user: Option<String>,
    token_status: Option<String>,
}

pub async fn profiles(cli: &Path) -> Result<Vec<LarkProfile>> {
    let output = tokio::time::timeout(CLI_TIMEOUT, command(cli).args(["profile", "list"]).output())
        .await
        .context("读取本机飞书 Bot 超时")?
        .context("无法启动飞书 CLI")?;
    if !output.status.success() {
        bail!("无法读取本机飞书 Bot。请更新飞书 CLI 或添加一个 Bot。");
    }
    let rows: Vec<CliProfile> =
        serde_json::from_slice(&output.stdout).context("飞书 CLI 返回了无法识别的 Bot 列表")?;
    Ok(rows
        .into_iter()
        .filter(|row| !row.name.trim().is_empty() && !row.app_id.trim().is_empty())
        .map(|row| {
            let authorized = row.user.as_deref().is_some_and(|user| !user.is_empty())
                && matches!(
                    row.token_status.as_deref(),
                    Some("valid" | "refreshable" | "ready") | None
                );
            LarkProfile {
                name: row.name,
                app_id: row.app_id,
                brand: row.brand,
                user: row.user,
                authorized,
                bound_agent_id: None,
                bound_agent_name: None,
            }
        })
        .collect())
}

pub fn bound_agent<'a>(
    profiles: &[LarkProfile],
    agents: &'a [Agent],
    profile: &str,
    exclude: &str,
) -> Option<&'a Agent> {
    let canonical = |name: &str| {
        profiles
            .iter()
            .find(|entry| entry.name == name)
            .or_else(|| profiles.iter().find(|entry| entry.app_id == name))
            .map(|entry| (entry.brand.as_str(), entry.app_id.as_str()))
    };
    let app = canonical(profile);
    agents.iter().find(|agent| {
        agent.id != exclude
            && agent.bot.as_ref().is_some_and(|bot| {
                let bound = bot.lark_profile.trim();
                bound == profile || app.is_some_and(|identity| canonical(bound) == Some(identity))
            })
    })
}

#[derive(Default)]
pub struct SetupManager {
    job: Mutex<Option<SetupJob>>,
}

struct SetupJob {
    id: String,
    progress: watch::Receiver<LarkSetup>,
    task: JoinHandle<()>,
}

struct SetupProgress {
    state: watch::Sender<LarkSetup>,
    events: broadcast::Sender<ServerEvent>,
}

impl SetupProgress {
    fn update(&self, apply: impl FnOnce(&mut LarkSetup)) {
        self.state.send_modify(apply);
        // Only the modal following this job needs to retrieve its device-flow URL.
        let id = self.state.borrow().id.clone();
        let _ = self.events.send(ServerEvent::LarkSetupChanged { id });
    }
}

impl Drop for SetupJob {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl SetupManager {
    pub async fn start(
        &self,
        cli: PathBuf,
        existing: Option<String>,
        events: broadcast::Sender<ServerEvent>,
    ) -> Result<LarkSetup> {
        let mut job = self.job.lock().await;
        if job.as_ref().is_some_and(|current| {
            matches!(
                current.progress.borrow().status,
                LarkSetupStatus::Starting | LarkSetupStatus::Waiting
            )
        }) {
            bail!("已有一个飞书授权流程在进行中");
        }
        let id = Uuid::new_v4();
        let create = existing.is_none();
        let profile = existing.unwrap_or_else(|| format!("agenta-{}", id.simple()));
        let id = id.to_string();
        let initial = LarkSetup {
            id: id.clone(),
            profile,
            phase: if create {
                LarkSetupPhase::ConfiguringBot
            } else {
                LarkSetupPhase::AuthorizingAccount
            },
            status: LarkSetupStatus::Starting,
            url: None,
            qr_code: None,
            error: None,
        };
        let (sender, progress) = watch::channel(initial.clone());
        let updates = SetupProgress {
            state: sender,
            events,
        };
        let name = initial.profile.clone();
        let task = tokio::spawn(async move {
            let error =
                match tokio::time::timeout(SETUP_TIMEOUT, setup_bot(&cli, &name, create, &updates))
                    .await
                {
                    Ok(result) => result.err().map(|error| error.to_string()),
                    Err(_) => Some("飞书授权已超时，请重新发起。".to_string()),
                };
            updates.update(|state| {
                state.status = if error.is_some() {
                    LarkSetupStatus::Failed
                } else {
                    LarkSetupStatus::Complete
                };
                state.url = None;
                state.qr_code = None;
                state.error = error;
            });
        });
        *job = Some(SetupJob { id, progress, task });
        Ok(initial)
    }

    pub async fn status(&self, id: &str) -> Option<LarkSetup> {
        let job = self.job.lock().await;
        job.as_ref()
            .filter(|job| job.id == id)
            .map(|job| job.progress.borrow().clone())
    }

    pub async fn cancel(&self, id: &str) {
        let mut job = self.job.lock().await;
        if job.as_ref().is_some_and(|job| job.id == id) {
            job.take();
        }
    }

    pub async fn stop(&self) {
        self.job.lock().await.take();
    }
}

fn command(cli: &Path) -> Command {
    let mut command = Command::new(cli);
    command
        .env("LARKSUITE_CLI_NO_UPDATE_NOTIFIER", "1")
        .env("LARKSUITE_CLI_NO_SKILLS_NOTIFIER", "1")
        .stdin(Stdio::null())
        .kill_on_drop(true);
    command
}

async fn authorize(
    cli: &Path,
    profile: &str,
    create: bool,
    progress: &SetupProgress,
) -> Result<()> {
    let mut command = command(cli);
    if create {
        // A named profile appends a new configuration, preserving existing Bots.
        command.args(["config", "init", "--new", "--name", profile]);
    } else {
        command.args([
            "--profile",
            profile,
            "auth",
            "login",
            "--json",
            "--scope",
            OWNER_SCOPE,
        ]);
    }
    let mut child = command
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .context("无法启动飞书授权")?;
    let mut stdout = BufReader::new(child.stdout.take().context("无法读取飞书授权响应")?).lines();
    let mut stderr = BufReader::new(child.stderr.take().context("无法读取飞书授权响应")?).lines();
    let mut stdout_open = true;
    let mut stderr_open = true;
    let mut link_published = false;
    let mut qr: Pin<Box<dyn Future<Output = Result<String>> + Send>> = Box::pin(pending());
    let link_deadline = tokio::time::sleep(LINK_TIMEOUT);
    tokio::pin!(link_deadline);
    while stdout_open || stderr_open {
        let line = tokio::select! {
            _ = &mut link_deadline, if !link_published => {
                bail!("飞书没有及时返回授权链接，请重试。");
            }
            line = stdout.next_line(), if stdout_open => {
                let line = line.context("无法读取飞书授权响应")?;
                stdout_open = line.is_some();
                line
            }
            line = stderr.next_line(), if stderr_open => {
                let line = line.context("无法读取飞书授权响应")?;
                stderr_open = line.is_some();
                line
            }
            result = &mut qr => {
                qr = Box::pin(pending());
                if let Ok(code) = result {
                    progress.update(|state| state.qr_code = Some(code));
                }
                continue;
            }
        };
        let Some(url) = line
            .as_deref()
            .filter(|_| !link_published)
            .and_then(authorization_url)
        else {
            continue;
        };
        link_published = true;
        progress.update(|state| {
            state.status = LarkSetupStatus::Waiting;
            state.url = Some(url.clone());
        });
        qr = Box::pin(async move { create_qr(cli, &url).await });
    }
    if !child
        .wait()
        .await
        .context("无法确认飞书授权结果")?
        .success()
    {
        bail!(
            "{}失败，请确认飞书页面中的权限或审批状态后重试。",
            if create {
                "飞书 Bot 配置"
            } else {
                "接收账号授权"
            }
        );
    }
    if !link_published
        && (create
            || agenta_source::lark::whoami_open_id(cli, profile)
                .await
                .is_none())
    {
        bail!("飞书没有返回授权链接，请重试。");
    }
    Ok(())
}

async fn setup_bot(
    cli: &Path,
    profile: &str,
    create: bool,
    progress: &SetupProgress,
) -> Result<()> {
    if create {
        authorize(cli, profile, true, progress).await?;
        progress.update(|state| {
            state.phase = LarkSetupPhase::AuthorizingAccount;
            state.status = LarkSetupStatus::Starting;
            state.url = None;
            state.qr_code = None;
        });
    }
    authorize(cli, profile, false, progress).await
}

fn authorization_url(line: &str) -> Option<String> {
    let line = line.trim();
    let candidate = if line.starts_with("https://") {
        line.to_string()
    } else {
        let value: Value = serde_json::from_str(line).ok()?;
        value
            .get("verification_uri_complete")
            .or_else(|| value.get("verification_url"))
            .and_then(Value::as_str)?
            .to_string()
    };
    let uri: Uri = candidate.parse().ok()?;
    let host = uri.host()?.to_ascii_lowercase();
    let authority = uri.authority()?.as_str();
    (uri.scheme_str() == Some("https")
        && !authority.contains('@')
        && uri.port_u16().is_none_or(|port| port == 443)
        && matches!(
            host.as_str(),
            "accounts.feishu.cn"
                | "open.feishu.cn"
                | "applink.feishu.cn"
                | "accounts.larksuite.com"
                | "open.larksuite.com"
                | "applink.larksuite.com"
        ))
    .then_some(candidate)
}

async fn create_qr(cli: &Path, url: &str) -> Result<String> {
    struct Scratch(PathBuf);
    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    let path = std::env::temp_dir().join(format!("agenta-feishu-{}", Uuid::new_v4()));
    let mut dir = std::fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        dir.mode(0o700);
    }
    dir.create(&path)?;
    let scratch = Scratch(path);
    let code = tokio::time::timeout(
        CLI_TIMEOUT,
        command(cli)
            .current_dir(&scratch.0)
            .args(["auth", "qrcode", url, "--output", "authorize.png"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status(),
    )
    .await??;
    if !code.success() {
        return Err(anyhow!("无法生成飞书授权二维码"));
    }
    let png = tokio::fs::read(scratch.0.join("authorize.png")).await?;
    if !png.starts_with(b"\x89PNG\r\n\x1a\n") || png.len() > 1024 * 1024 {
        bail!("无效的飞书授权二维码");
    }
    Ok(format!("data:image/png;base64,{}", STANDARD.encode(png)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn authorization_links_preserve_the_cli_url_and_require_a_platform_host() {
        let url = "https://accounts.feishu.cn/oauth/verify?flow=%2B&code=a+b";
        let line = format!("  {url}  ");
        assert_eq!(authorization_url(&line).as_deref(), Some(url));
        let event = serde_json::json!({"verification_uri_complete": url});
        assert_eq!(authorization_url(&event.to_string()).as_deref(), Some(url));
        for unrelated in [
            "http://accounts.feishu.cn/verify",
            "https://accounts.feishu.cn.example.test/verify",
            "https://accounts.feishu.cn:8443/verify",
            "https://someone@accounts.feishu.cn/verify",
        ] {
            assert_eq!(authorization_url(unrelated), None);
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn new_bot_flows_into_account_authorization_and_notifies_each_step() {
        use std::os::unix::fs::PermissionsExt;

        struct Fixture(PathBuf);
        impl Drop for Fixture {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let fixture =
            Fixture(std::env::temp_dir().join(format!("agenta-setup-test-{}", Uuid::new_v4())));
        std::fs::create_dir(&fixture.0).unwrap();
        let cli = fixture.0.join("lark-cli");
        std::fs::write(
            &cli,
            r#"#!/bin/sh
dir=$(dirname "$0")
await_confirmation() {
  for attempt in $(seq 1 100); do
    [ -f "$dir/$1" ] && return 0
    sleep 0.05
  done
  return 1
}
if [ "$1 $2 $3 $4" = 'config init --new --name' ]; then
  printf '%s\n' "$5" > "$dir/profile"
  printf '%s\n' 'https://accounts.feishu.cn/test-setup'
  await_confirmation configured
elif [ "$1" = --profile ] && [ "$2" = "$(cat "$dir/profile")" ] &&
     [ "$3 $4 $5 $6 $7" = 'auth login --json --scope contact:user.base:readonly' ]; then
  printf '%s\n' '{"verification_url":"https://accounts.feishu.cn/test-consent"}'
  await_confirmation authorized
else
  exit 1
fi
"#,
        )
        .unwrap();
        std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o700)).unwrap();

        let manager = SetupManager::default();
        let (events, mut notifications) = broadcast::channel(16);
        let setup = manager.start(cli, None, events).await.unwrap();
        assert_eq!(setup.phase, LarkSetupPhase::ConfiguringBot);

        for (phase, path, confirmation) in [
            (LarkSetupPhase::ConfiguringBot, "test-setup", "configured"),
            (
                LarkSetupPhase::AuthorizingAccount,
                "test-consent",
                "authorized",
            ),
        ] {
            loop {
                let change = tokio::time::timeout(Duration::from_secs(4), notifications.recv())
                    .await
                    .unwrap()
                    .unwrap();
                assert!(matches!(change, ServerEvent::LarkSetupChanged { id } if id == setup.id));
                let snapshot = manager.status(&setup.id).await.unwrap();
                assert_eq!(snapshot.profile, setup.profile);
                if snapshot.phase == phase && snapshot.status == LarkSetupStatus::Waiting {
                    assert_eq!(
                        snapshot.url,
                        Some(format!("https://accounts.feishu.cn/{path}"))
                    );
                    break;
                }
            }
            std::fs::write(fixture.0.join(confirmation), "").unwrap();
        }

        let change = tokio::time::timeout(Duration::from_secs(4), notifications.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(matches!(change, ServerEvent::LarkSetupChanged { id } if id == setup.id));
        let final_status = manager.status(&setup.id).await.unwrap();
        assert_eq!(final_status.status, LarkSetupStatus::Complete);
        assert_eq!(final_status.url, None);
    }
}
