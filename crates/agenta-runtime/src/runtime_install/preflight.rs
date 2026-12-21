//! Activation preflight for managed runtime updates.
//!
//! A staged candidate must complete the same minimal, read-only protocol
//! handshake Agenta uses in production before it may replace the active
//! version. Every probe runs in a private temporary directory with a cleared
//! environment, never inherits user credentials/config, is bounded to 15
//! seconds, and always cleans up its child process tree.

use super::{install_spec, PreflightConfig, PreflightProtocol};
use agenta_protocol::RuntimeKind;
use anyhow::{anyhow, Context, Result};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};

pub const PREFLIGHT_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_HANDSHAKE_BYTES: u64 = 256 * 1024;
const SHUTDOWN_GRACE: Duration = Duration::from_millis(100);
const SHUTDOWN_WAIT: Duration = Duration::from_secs(2);

// Only these variables may cross from the daemon/runtime settings into the
// candidate. Credentials, home directories, AGENTA_* tokens and provider
// keys are always dropped by env_clear + this allowlist.
const SAFE_ENV_KEYS: &[&str] = &[
    "PATH",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TERM",
    "NODE_EXTRA_CA_CERTS",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
];

const ISOLATED_DIRS: &[(&str, &str)] = &[
    ("home", "home"),
    ("cwd", "cwd"),
    ("tmp", "tmp"),
    ("XDG_CONFIG_HOME", "xdg-config"),
    ("XDG_DATA_HOME", "xdg-data"),
    ("XDG_CACHE_HOME", "xdg-cache"),
    ("XDG_STATE_HOME", "xdg-state"),
];

type HandshakeLines =
    tokio::io::Lines<BufReader<tokio::io::Take<tokio::process::ChildStdout>>>;

pub(super) fn codex_setup(root: &Path) -> Result<PreflightConfig> {
    let codex_home = root.join("codex-home");
    ensure_dir(&codex_home)?;
    Ok(PreflightConfig {
        protocol: PreflightProtocol::Codex,
        args: vec!["app-server".into()],
        env: vec![("CODEX_HOME".into(), path_string(&codex_home)?)],
    })
}

pub(super) fn claude_setup(root: &Path) -> Result<PreflightConfig> {
    let config_dir = root.join("claude-config");
    ensure_dir(&config_dir)?;
    Ok(PreflightConfig {
        protocol: PreflightProtocol::Acp,
        args: vec!["--hide-claude-auth".into()],
        env: vec![
            ("CLAUDE_CONFIG_DIR".into(), path_string(&config_dir)?),
            ("CLAUDE_AGENT_ACP_PROTOCOL".into(), "v1".into()),
        ],
    })
}

pub(super) fn dsh_setup(root: &Path) -> Result<PreflightConfig> {
    let dsh_home = root.join("dsh-home");
    for subdir in ["profiles/acp", "sessions", "storages"] {
        ensure_dir(&dsh_home.join(subdir))?;
    }
    Ok(PreflightConfig {
        protocol: PreflightProtocol::Acp,
        args: vec!["--profile".into(), "acp".into()],
        env: vec![("DSH_HOME".into(), path_string(&dsh_home)?)],
    })
}

pub(super) fn antigravity_setup(root: &Path) -> Result<PreflightConfig> {
    let gemini_dir = root.join("gemini");
    for subdir in ["config/skills", "antigravity-cli", "antigravity"] {
        ensure_dir(&gemini_dir.join(subdir))?;
    }
    // Match the fresh production layout without copying user credentials or
    // allowing native migration to pull in state from the real home.
    std::fs::write(gemini_dir.join("config/.migrated"), [])
        .with_context(|| format!("写入探测目录失败：{}", gemini_dir.display()))?;
    Ok(PreflightConfig {
        protocol: PreflightProtocol::Acp,
        args: vec![
            "acp".into(),
            "--gemini-dir".into(),
            path_string(&gemini_dir)?,
        ],
        env: Vec::new(),
    })
}

pub(super) async fn run(
    kind: RuntimeKind,
    binary: &Path,
    env: &BTreeMap<String, String>,
    timeout: Duration,
) -> Result<()> {
    let probe = ProbeDir::create(kind)?;
    preflight_inner(kind, binary, env, &probe.root, timeout).await
}

/// Probe the staged npm entry before deciding whether platform repair is
/// needed. It is candidate code too, so it must not inherit the npm environment.
pub async fn staged_version(
    kind: RuntimeKind,
    binary: &Path,
    env: &BTreeMap<String, String>,
) -> Result<String> {
    let probe = ProbeDir::create(kind)?;
    let (command, _) = isolated_command(kind, binary, env, &probe.root)?;
    crate::detect::probe_version(command).await
}

fn isolated_command(
    kind: RuntimeKind,
    binary: &Path,
    env: &BTreeMap<String, String>,
    root: &Path,
) -> Result<(Command, PreflightConfig)> {
    let spec = install_spec(kind).with_context(|| {
        format!("{} 不支持托管安装激活前校验", kind.display_name())
    })?;
    let setup = spec.preflight.with_context(|| {
        format!("{} 未配置激活前协议握手", kind.display_name())
    })?;
    for (_, dir) in ISOLATED_DIRS {
        ensure_dir(&root.join(dir))?;
    }
    let config = setup(root)?;

    let mut command = Command::new(binary);
    command.current_dir(root.join("cwd"));
    apply_isolated_env(&mut command, env, root, &config.env)?;
    Ok((command, config))
}

async fn preflight_inner(
    kind: RuntimeKind,
    binary: &Path,
    env: &BTreeMap<String, String>,
    root: &Path,
    timeout: Duration,
) -> Result<()> {
    let (mut command, config) = isolated_command(kind, binary, env, root)?;
    command
        .args(&config.args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .env_clear();
    #[cfg(unix)]
    {
        command.process_group(0);
    }
    let protocol = config.protocol;
    let child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            return Err(preflight_error(
                kind,
                protocol,
                anyhow!("启动候选版本失败：{error}"),
            ))
        }
    };
    let mut guard = ChildGuard::new(child);
    let Some(child) = guard.child.as_mut() else {
        return Err(preflight_error(kind, protocol, anyhow!("候选进程状态无效")));
    };
    let stdout = child
        .stdout
        .take()
        .context("候选版本 stdout 不可用")
        .map_err(|error| preflight_error(kind, protocol, error))?;
    let mut stdin = child
        .stdin
        .take()
        .context("候选版本 stdin 不可用")
        .map_err(|error| preflight_error(kind, protocol, error))?;

    let exchange = async {
        match protocol {
            PreflightProtocol::Codex => codex_handshake(&mut stdin, stdout).await,
            PreflightProtocol::Acp => acp_handshake(kind, &mut stdin, stdout).await,
        }
    };
    let outcome = tokio::time::timeout(timeout, exchange).await;
    let timed_out = outcome.is_err();
    drop(stdin);
    guard
        .shutdown(if timed_out { Duration::ZERO } else { SHUTDOWN_GRACE })
        .await;
    let result = match outcome {
        Ok(result) => result,
        Err(_) => Err(anyhow!("握手超时（{}）", format_duration(timeout))),
    };
    result.map_err(|error| preflight_error(kind, protocol, error))
}

fn apply_isolated_env(
    command: &mut Command,
    env: &BTreeMap<String, String>,
    root: &Path,
    setup_env: &[(String, String)],
) -> Result<()> {
    command.env_clear();
    let mut vars = BTreeMap::new();
    for key in SAFE_ENV_KEYS {
        if let Some(value) = env.get(*key).filter(|value| !value.trim().is_empty()) {
            vars.insert((*key).to_string(), value.clone());
        }
    }
    for key in SAFE_ENV_KEYS {
        if vars.contains_key(*key) {
            continue;
        }
        if let Some(value) = std::env::var_os(key)
            .and_then(|value| value.into_string().ok())
            .filter(|value| !value.trim().is_empty())
        {
            vars.insert((*key).to_string(), value);
        }
    }
    for (name, dir) in ISOLATED_DIRS {
        if *name != "home" && *name != "cwd" && *name != "tmp" {
            vars.insert((*name).to_string(), path_string(&root.join(dir))?);
        }
    }
    vars.insert("HOME".into(), path_string(&root.join("home"))?);
    vars.insert("TMPDIR".into(), path_string(&root.join("tmp"))?);
    for (key, value) in setup_env {
        vars.insert(key.clone(), value.clone());
    }
    command.envs(&vars);
    Ok(())
}

async fn codex_handshake(stdin: &mut ChildStdin, stdout: ChildStdout) -> Result<()> {
    let mut lines = BufReader::new(stdout.take(MAX_HANDSHAKE_BYTES)).lines();
    let result = request_initialize(stdin, &mut lines, crate::codex::initialize_params()).await?;
    anyhow::ensure!(result.is_object(), "initialize 返回无效结果");
    write_line(
        stdin,
        &json!({"jsonrpc": "2.0", "method": "initialized", "params": {}}),
    )
    .await
    .context("发送 initialized 通知失败")?;
    Ok(())
}

async fn acp_handshake(
    kind: RuntimeKind,
    stdin: &mut ChildStdin,
    stdout: ChildStdout,
) -> Result<()> {
    // Reuse the exact initialize params production ACP sessions send,
    // including protocolVersion and clientCapabilities.elicitation.
    let params = crate::acp::initialize_params_for(kind);
    let expected = params
        .get("protocolVersion")
        .and_then(Value::as_u64)
        .with_context(|| format!("{} ACP initialize 缺少 protocolVersion", kind.display_name()))?;
    let mut lines = BufReader::new(stdout.take(MAX_HANDSHAKE_BYTES)).lines();
    let result = request_initialize(stdin, &mut lines, params).await?;
    let object = result
        .as_object()
        .with_context(|| "initialize 返回无效结果")?;
    let actual = object
        .get("protocolVersion")
        .with_context(|| "initialize 未返回 protocolVersion")?;
    let actual_version = actual.as_u64().with_context(|| {
        format!(
            "initialize 返回无效的 protocolVersion：{}",
            bounded(&actual.to_string())
        )
    })?;
    anyhow::ensure!(
        actual_version == expected,
        "返回不兼容的 protocolVersion：预期 {expected}，实际 {actual_version}"
    );
    Ok(())
}

async fn request_initialize(
    stdin: &mut ChildStdin,
    lines: &mut HandshakeLines,
    params: Value,
) -> Result<Value> {
    write_line(
        stdin,
        &json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": params,
        }),
    )
    .await
    .context("发送 initialize 请求失败")?;
    while let Some(line) = lines.next_line().await? {
        let Ok(message) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        let Some(object) = message.as_object() else {
            anyhow::bail!("initialize 返回了非对象 JSON 响应");
        };
        if let Some(method) = object.get("method").and_then(Value::as_str) {
            if let Some(id) = object.get("id").cloned() {
                let reply = match method {
                    "session/request_permission" => json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {"outcome": {"outcome": "cancelled"}}
                    }),
                    "elicitation/create" => json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {"action": "cancel"}
                    }),
                    _ => json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "error": {"code": -32601, "message": "Method not found"}
                    }),
                };
                write_line(stdin, &reply).await?;
            }
            continue;
        }
        if object.get("id").and_then(Value::as_u64) != Some(1) {
            anyhow::bail!("initialize 响应 id 不匹配");
        }
        if let Some(error) = object.get("error") {
            let code = error.get("code").and_then(Value::as_i64);
            let message = error
                .get("message")
                .and_then(Value::as_str)
                .filter(|message| !message.trim().is_empty())
                .unwrap_or("未知错误");
            return Err(RpcError {
                method: "initialize".into(),
                code,
                message: bounded(message),
            }
            .into());
        }
        let Some(result) = object.get("result").filter(|value| !value.is_null()) else {
            anyhow::bail!("initialize 缺少有效 result");
        };
        return Ok(result.clone());
    }
    anyhow::bail!("initialize 前候选进程退出")
}

async fn write_line(stdin: &mut ChildStdin, value: &Value) -> Result<()> {
    let mut payload = serde_json::to_vec(value)?;
    payload.push(b'\n');
    stdin.write_all(&payload).await?;
    stdin.flush().await?;
    Ok(())
}

fn preflight_error(kind: RuntimeKind, protocol: PreflightProtocol, error: anyhow::Error) -> anyhow::Error {
    let detail = bounded(&format!("{error:#}"));
    match protocol {
        PreflightProtocol::Codex => anyhow!(
            "Codex 候选版本 app-server 初始化失败，已自动保留原版本：{detail}"
        ),
        PreflightProtocol::Acp => {
            if let Some(rpc) = error.downcast_ref::<RpcError>() {
                let code = rpc
                    .code
                    .map(|code| format!("（code {code}）"))
                    .unwrap_or_default();
                anyhow!(
                    "候选版本 {} 拒绝了 ACP initialize 握手，已自动保留原版本：{}{}",
                    kind.display_name(),
                    code,
                    bounded(&rpc.message)
                )
            } else {
                anyhow!(
                    "候选版本 {} ACP initialize 握手失败，已自动保留原版本：{detail}",
                    kind.display_name()
                )
            }
        }
    }
}

fn format_duration(duration: Duration) -> String {
    if duration.subsec_millis() == 0 && duration.as_secs() > 0 {
        format!("{} 秒", duration.as_secs())
    } else {
        format!("{} 毫秒", duration.as_millis())
    }
}

fn bounded(text: &str) -> String {
    let single_line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if single_line.chars().count() <= 512 {
        return single_line;
    }
    let mut truncated: String = single_line.chars().take(512).collect();
    truncated.push('…');
    truncated
}

fn ensure_dir(path: &Path) -> Result<()> {
    std::fs::create_dir_all(path)
        .with_context(|| format!("创建探测目录失败：{}", path.display()))
}

fn path_string(path: &Path) -> Result<String> {
    path.to_str()
        .map(str::to_owned)
        .with_context(|| format!("探测路径包含非 UTF-8 字符：{}", path.display()))
}

#[derive(Debug)]
struct RpcError {
    method: String,
    code: Option<i64>,
    message: String,
}

impl std::fmt::Display for RpcError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self.code {
            Some(code) => write!(f, "{} 返回协议错误（code {code}）：{}", self.method, self.message),
            None => write!(f, "{} 返回协议错误：{}", self.method, self.message),
        }
    }
}

impl std::error::Error for RpcError {}

struct ProbeDir {
    root: PathBuf,
}

impl ProbeDir {
    fn create(kind: RuntimeKind) -> Result<Self> {
        let root = std::env::temp_dir().join(format!(
            "agenta-preflight-{}-{}",
            kind.as_str(),
            uuid::Uuid::new_v4()
        ));
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder
            .create(&root)
            .with_context(|| format!("创建激活前探测目录失败：{}", root.display()))?;
        Ok(Self { root })
    }
}

impl Drop for ProbeDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

struct ChildGuard {
    child: Option<Child>,
    pid: Option<u32>,
    group_killed: bool,
}

impl ChildGuard {
    fn new(child: Child) -> Self {
        let pid = child.id();
        Self {
            child: Some(child),
            pid,
            group_killed: false,
        }
    }

    fn kill_group(&mut self) {
        #[cfg(unix)]
        if !self.group_killed {
            if let Some(pid) = self.pid {
                sys::kill_group(pid);
            }
            self.group_killed = true;
        }
        #[cfg(not(unix))]
        {
            self.group_killed = true;
        }
    }

    async fn shutdown(&mut self, grace: Duration) {
        // Wait briefly for the direct launcher to exit after stdin is closed,
        // but keep `child` in `self`: cancellation here must still reach Drop
        // with both the child handle and process group intact.
        if !grace.is_zero() {
            if let Some(child) = self.child.as_mut() {
                let _ = tokio::time::timeout(grace, child.wait()).await;
            }
        }
        // The launcher may have exited during grace while background children
        // remain in its process group. Always signal the group before reaping.
        self.kill_group();
        self.reap_child().await;
    }

    async fn reap_child(&mut self) {
        let Some(mut child) = self.child.take() else {
            return;
        };
        let _ = child.start_kill();
        if tokio::time::timeout(SHUTDOWN_WAIT, child.wait()).await.is_err() {
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                handle.spawn(async move {
                    let _ = child.wait().await;
                });
            }
        }
    }
}

impl Drop for ChildGuard {
    fn drop(&mut self) {
        // Even if the direct launcher was already reaped or moved into a
        // cancelled shutdown future, background children can still hold the
        // process group; always signal it before dropping the child handle.
        self.kill_group();
        let Some(mut child) = self.child.take() else {
            return;
        };
        let _ = child.start_kill();
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                let _ = child.wait().await;
            });
        }
    }
}

#[cfg(unix)]
mod sys {
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }

    // SIGKILL is 9 on both macOS and Linux. The child is placed in its own
    // process group with `process_group(0)`, so this also reaps wrappers that
    // spawned grandchildren such as node launchers or shells.
    pub fn kill_group(pid: u32) {
        if pid == 0 || pid > i32::MAX as u32 {
            return;
        }
        unsafe {
            kill(-(pid as i32), 9);
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(label: &str) -> Self {
            let path = std::env::temp_dir()
                .join(format!("agenta-preflight-test-{label}-{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn write_exe(path: &Path, body: &str) {
        fs::write(path, body).unwrap();
        let mut permissions = fs::metadata(path).unwrap().permissions();
        permissions.set_mode(0o755);
        fs::set_permissions(path, permissions).unwrap();
    }

    fn env_value(capture: &str, key: &str) -> Option<String> {
        let prefix = format!("{key}=");
        capture
            .lines()
            .find_map(|line| line.strip_prefix(&prefix).map(str::to_owned))
    }

    fn script(template: &str, replacements: &[(&str, &Path)]) -> String {
        let mut body = template.to_string();
        for (name, path) in replacements {
            body = body.replace(name, &path.to_string_lossy());
        }
        body
    }

    #[test]
    fn preflight_timeout_is_fifteen_seconds() {
        assert_eq!(PREFLIGHT_TIMEOUT, Duration::from_secs(15));
    }

    #[tokio::test]
    async fn codex_preflight_uses_isolated_home_and_production_initialize() -> Result<()> {
        let temp = TempDir::new("codex-ok");
        let bin = temp.path().join("codex");
        let env_file = temp.path().join("env.txt");
        let args_file = temp.path().join("args.txt");
        let init_file = temp.path().join("init.json");
        let initialized_file = temp.path().join("initialized.json");
        let body = r#"#!/bin/sh
/usr/bin/env > "__ENV__"
printf '%s' "$*" > "__ARGS__"
read -r init
printf '%s\n' "$init" > "__INIT__"
printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"userAgent":"codex-cli 0.179.0"}}'
read -r initialized
printf '%s\n' "$initialized" > "__INITIALIZED__"
"#;
        write_exe(
            &bin,
            &script(
                body,
                &[
                    ("__ENV__", env_file.as_path()),
                    ("__ARGS__", args_file.as_path()),
                    ("__INIT__", init_file.as_path()),
                    ("__INITIALIZED__", initialized_file.as_path()),
                ],
            ),
        );
        let mut env = BTreeMap::new();
        env.insert("OPENAI_API_KEY".into(), "sk-should-not-leak".into());
        env.insert("CODEX_API_KEY".into(), "codex-secret".into());
        env.insert("AGENTA_AUTH_TOKEN".into(), "token-secret".into());
        env.insert("HOME".into(), "/real/home".into());
        run(RuntimeKind::Codex, &bin, &env, PREFLIGHT_TIMEOUT).await?;

        assert_eq!(fs::read_to_string(&args_file)?.trim(), "app-server");
        let capture = fs::read_to_string(&env_file)?;
        assert!(!capture.contains("sk-should-not-leak"));
        assert!(!capture.contains("codex-secret"));
        assert!(!capture.contains("token-secret"));
        assert!(!capture.contains("/real/home"));
        let codex_home = env_value(&capture, "CODEX_HOME").expect("CODEX_HOME");
        let home = env_value(&capture, "HOME").expect("HOME");
        assert_ne!(codex_home, format!("{}/.codex", std::env::var("HOME").unwrap_or_default()));
        assert_ne!(home, std::env::var("HOME").unwrap_or_default());
        assert!(!Path::new(&codex_home).exists());
        assert!(!Path::new(&home).exists());

        let init: Value = serde_json::from_str(&fs::read_to_string(&init_file)?)?;
        assert_eq!(init["method"], "initialize");
        assert_eq!(init["params"]["clientInfo"]["name"], "agenta");
        assert_eq!(init["params"]["clientInfo"]["title"], "Agenta");
        assert_eq!(init["params"]["clientInfo"]["version"], env!("CARGO_PKG_VERSION"));
        assert_eq!(init["params"]["capabilities"]["experimentalApi"], true);
        assert_eq!(init["params"]["capabilities"]["requestAttestation"], false);
        let initialized: Value = serde_json::from_str(&fs::read_to_string(&initialized_file)?)?;
        assert_eq!(initialized["method"], "initialized");
        Ok(())
    }

    #[tokio::test]
    async fn acp_preflight_reuses_production_initialize_and_isolates_each_dialect() -> Result<()> {
        let cases = [
            (
                RuntimeKind::Claude,
                "claude",
                "--hide-claude-auth",
                "claude-config",
                "CLAUDE_CONFIG_DIR",
                "ANTHROPIC_API_KEY",
            ),
            (
                RuntimeKind::Dsh,
                "dsh",
                "--profile acp",
                "dsh-home",
                "DSH_HOME",
                "DEEPSEEK_API_KEY",
            ),
            (
                RuntimeKind::Antigravity,
                "antigravity",
                "",
                "gemini",
                "",
                "GEMINI_API_KEY",
            ),
        ];
        for (kind, name, expected_args, config_dir, config_env, secret_key) in cases {
            let temp = TempDir::new(name);
            let bin = temp.path().join(name);
            let env_file = temp.path().join("env.txt");
            let args_file = temp.path().join("args.txt");
            let init_file = temp.path().join("init.json");
            let body = r#"#!/bin/sh
/usr/bin/env > "__ENV__"
printf '%s' "$*" > "__ARGS__"
read -r init
printf '%s\n' "$init" > "__INIT__"
printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{}}}'
"#;
            write_exe(
                &bin,
                &script(
                    body,
                    &[
                        ("__ENV__", env_file.as_path()),
                        ("__ARGS__", args_file.as_path()),
                        ("__INIT__", init_file.as_path()),
                    ],
                ),
            );
            let mut env = BTreeMap::new();
            env.insert(secret_key.into(), "sk-should-not-leak".into());
            env.insert("CLAUDE_CODE_OAUTH_TOKEN".into(), "oauth-secret".into());
            env.insert("ANTHROPIC_AUTH_TOKEN".into(), "auth-secret".into());
            env.insert("HOME".into(), "/real/home".into());
            run(kind, &bin, &env, PREFLIGHT_TIMEOUT).await?;

            let args = fs::read_to_string(&args_file)?;
            match kind {
                RuntimeKind::Claude => assert_eq!(args.trim(), expected_args),
                RuntimeKind::Dsh => assert_eq!(args.trim(), expected_args),
                RuntimeKind::Antigravity => {
                    assert!(args.starts_with("acp --gemini-dir "), "{args}");
                    assert!(args.contains("gemini"));
                }
                _ => unreachable!(),
            }
            let capture = fs::read_to_string(&env_file)?;
            assert!(!capture.contains("sk-should-not-leak"));
            assert!(!capture.contains("oauth-secret"));
            assert!(!capture.contains("auth-secret"));
            assert!(!capture.contains("/real/home"));
            let home = env_value(&capture, "HOME").expect("HOME");
            assert_ne!(home, std::env::var("HOME").unwrap_or_default());
            if !config_env.is_empty() {
                let dir = env_value(&capture, config_env).expect(config_env);
                assert!(dir.contains(config_dir), "{dir}");
                assert!(!Path::new(&dir).exists());
            }
            if kind == RuntimeKind::Claude {
                assert_eq!(env_value(&capture, "CLAUDE_AGENT_ACP_PROTOCOL").as_deref(), Some("v1"));
            }
            if kind == RuntimeKind::Antigravity {
                let dir = args.trim().trim_start_matches("acp --gemini-dir ");
                assert!(!Path::new(dir).exists());
            }
            let init: Value = serde_json::from_str(&fs::read_to_string(&init_file)?)?;
            assert_eq!(init["method"], "initialize");
            assert_eq!(init["params"]["protocolVersion"], 1);
            assert_eq!(
                init["params"]["clientCapabilities"]["elicitation"],
                json!({"form": {}, "url": {}})
            );
            assert_eq!(
                init["params"]["clientCapabilities"]["fs"],
                json!({"readTextFile": false, "writeTextFile": false})
            );
            assert_eq!(init["params"]["clientCapabilities"]["terminal"], false);
            assert_eq!(init["params"]["clientInfo"]["name"], "agenta");
        }
        Ok(())
    }

    #[tokio::test]
    async fn codex_preflight_rejects_invalid_returns_and_cleans_up() {
        let cases: [(&str, &str, &str); 5] = [
            ("exit", "#!/bin/sh\nexit 1\n", "app-server 初始化失败"),
            (
                "rpc-error",
                "#!/bin/sh\nread -r init\nprintf '%s\\n' '{\"jsonrpc\":\"2.0\",\"id\":1,\"error\":{\"code\":-32602,\"message\":\"unsupported capabilities\"}}'\n",
                "unsupported capabilities",
            ),
            (
                "null-result",
                "#!/bin/sh\nread -r init\nprintf '%s\\n' '{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":null}'\n",
                "app-server 初始化失败",
            ),
            (
                "array-result",
                "#!/bin/sh\nread -r init\nprintf '%s\\n' '{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":[]}'\n",
                "无效结果",
            ),
            (
                "wrong-id",
                "#!/bin/sh\nread -r init\nprintf '%s\\n' '{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{}}'\n",
                "id 不匹配",
            ),
        ];
        for (label, body, expected) in cases {
            let temp = TempDir::new(label);
            let bin = temp.path().join("codex");
            let env_file = temp.path().join("env.txt");
            let body = body.replacen(
                "#!/bin/sh\n",
                &format!("#!/bin/sh\n/usr/bin/env > \"{}\"\n", env_file.display()),
                1,
            );
            write_exe(&bin, &body);
            let env = BTreeMap::new();
            let error = run(RuntimeKind::Codex, &bin, &env, PREFLIGHT_TIMEOUT)
                .await
                .unwrap_err();
            let message = format!("{error:#}");
            assert!(message.contains(expected), "{label}: {message}");
            assert!(message.contains("已自动保留原版本"), "{label}: {message}");
            let capture = fs::read_to_string(&env_file).unwrap();
            let home = env_value(&capture, "HOME").expect("HOME");
            assert!(!Path::new(&home).exists(), "{label}: temp home left behind");
        }
    }

    #[tokio::test]
    async fn acp_preflight_rejects_protocol_mismatch_and_client_capabilities_rejection() {
        let cases: [(&str, &str, &str); 4] = [
            (
                "protocol-2",
                "{\"protocolVersion\":2,\"agentCapabilities\":{}}",
                "protocolVersion",
            ),
            (
                "missing-version",
                "{\"agentCapabilities\":{}}",
                "protocolVersion",
            ),
            (
                "invalid-result",
                "null",
                "握手失败",
            ),
            (
                "capabilities-rejected",
                "error",
                "clientCapabilities",
            ),
        ];
        for (label, payload, expected) in cases {
            let temp = TempDir::new(label);
            let bin = temp.path().join("claude-agent-acp");
            let env_file = temp.path().join("env.txt");
            let response = if payload == "error" {
                "{\"jsonrpc\":\"2.0\",\"id\":1,\"error\":{\"code\":-32602,\"message\":\"Unknown clientCapabilities.elicitation field\"}}".to_string()
            } else if payload == "null" {
                "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":null}".to_string()
            } else {
                format!("{{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{payload}}}")
            };
            let body = format!(
                "#!/bin/sh\n/usr/bin/env > \"{}\"\nread -r init\nprintf '%s\\n' '{response}'\n",
                env_file.display()
            );
            write_exe(&bin, &body);
            let env = BTreeMap::new();
            let error = run(RuntimeKind::Claude, &bin, &env, PREFLIGHT_TIMEOUT)
                .await
                .unwrap_err();
            let message = format!("{error:#}");
            assert!(message.contains(expected), "{label}: {message}");
            assert!(message.contains("已自动保留原版本"), "{label}: {message}");
            if payload == "error" {
                assert!(message.contains("拒绝了 ACP initialize 握手"), "{label}: {message}");
            }
        }
    }

    #[tokio::test]
    async fn preflight_timeout_kills_candidate_process_tree_and_cleans_temp() {
        let temp = TempDir::new("timeout");
        let bin = temp.path().join("codex");
        let pid_file = temp.path().join("pid");
        let child_pid_file = temp.path().join("child.pid");
        let home_file = temp.path().join("home.txt");
        let body = r#"#!/bin/sh
echo $$ > "__PID__"
sleep 30 &
echo $! > "__CHILD_PID__"
printf '%s\n' "$HOME" > "__HOME__"
wait
"#;
        write_exe(
            &bin,
            &script(
                body,
                &[
                    ("__PID__", pid_file.as_path()),
                    ("__CHILD_PID__", child_pid_file.as_path()),
                    ("__HOME__", home_file.as_path()),
                ],
            ),
        );
        let env = BTreeMap::new();
        let error = run(
            RuntimeKind::Codex,
            &bin,
            &env,
            Duration::from_millis(500),
        )
        .await
        .unwrap_err();
        let message = format!("{error:#}");
        assert!(message.contains("app-server 初始化失败"), "{message}");
        assert!(message.contains("超时"), "{message}");
        let home = fs::read_to_string(&home_file).unwrap();
        assert!(!Path::new(home.trim()).exists());
        let pid = fs::read_to_string(&pid_file)
            .unwrap()
            .trim()
            .parse::<u32>()
            .unwrap();
        let child_pid = fs::read_to_string(&child_pid_file)
            .unwrap()
            .trim()
            .parse::<u32>()
            .unwrap();
        wait_process_gone(pid).await;
        wait_process_gone(child_pid).await;
    }

    #[tokio::test]
    async fn version_and_preflight_do_not_forward_proxy_environment() -> Result<()> {
        let temp = TempDir::new("no-proxy");
        let bin = temp.path().join("codex");
        let env_file = temp.path().join("env.txt");
        let body = r#"#!/bin/sh
/usr/bin/env > "__ENV__"
if [ "$1" = "--version" ]; then echo codex-cli 0.179.0; exit 0; fi
read -r init
printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{}}'
read -r initialized
"#;
        write_exe(&bin, &script(body, &[("__ENV__", env_file.as_path())]));
        let mut env = BTreeMap::new();
        let proxy_keys = [
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "ALL_PROXY",
            "NO_PROXY",
            "http_proxy",
            "https_proxy",
            "all_proxy",
            "no_proxy",
        ];
        for key in proxy_keys {
            env.insert(
                key.into(),
                "http://user:proxy-secret@proxy.invalid:8080".into(),
            );
        }
        staged_version(RuntimeKind::Codex, &bin, &env).await?;
        let version_env = fs::read_to_string(&env_file)?;
        assert!(!version_env.contains("proxy-secret"));
        assert!(env_value(&version_env, "HOME").unwrap().contains("agenta-preflight-"));
        run(RuntimeKind::Codex, &bin, &env, PREFLIGHT_TIMEOUT).await?;
        let capture = fs::read_to_string(&env_file)?;
        assert!(!capture.contains("proxy-secret"), "{capture}");
        for key in proxy_keys {
            assert!(
                env_value(&capture, key).is_none(),
                "{key} leaked into preflight: {capture}"
            );
        }
        Ok(())
    }

    #[tokio::test]
    async fn preflight_kills_background_children_when_launcher_exits_during_grace() -> Result<()> {
        let temp = TempDir::new("background");
        let bin = temp.path().join("codex");
        let child_pid_file = temp.path().join("child.pid");
        let body = r#"#!/bin/sh
sleep 30 &
echo $! > "__CHILD_PID__"
read -r init
printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{}}'
read -r initialized
exit 0
"#;
        write_exe(
            &bin,
            &script(body, &[("__CHILD_PID__", child_pid_file.as_path())]),
        );
        let env = BTreeMap::new();
        run(RuntimeKind::Codex, &bin, &env, PREFLIGHT_TIMEOUT).await?;
        let child_pid = fs::read_to_string(&child_pid_file)?
            .trim()
            .parse::<u32>()?;
        wait_process_gone(child_pid).await;
        Ok(())
    }

    #[tokio::test]
    async fn cancelled_shutdown_still_kills_background_children() -> Result<()> {
        let temp = TempDir::new("cancel");
        let launcher = temp.path().join("launcher.sh");
        let launcher_pid_file = temp.path().join("launcher.pid");
        let child_pid_file = temp.path().join("child.pid");
        let body = r#"#!/bin/sh
echo $$ > "__LAUNCHER_PID__"
sleep 30 &
echo $! > "__CHILD_PID__"
sleep 30
"#;
        write_exe(
            &launcher,
            &script(
                body,
                &[
                    ("__LAUNCHER_PID__", launcher_pid_file.as_path()),
                    ("__CHILD_PID__", child_pid_file.as_path()),
                ],
            ),
        );
        let mut command = Command::new(&launcher);
        command
            .process_group(0)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        let child = command.spawn()?;
        let mut guard = ChildGuard::new(child);
        let child_pid = wait_pid_file(&child_pid_file).await;
        let launcher_pid = fs::read_to_string(&launcher_pid_file)?
            .trim()
            .parse::<u32>()?;

        // Cancellation during shutdown's grace wait must not lose the group.
        let cancelled = tokio::time::timeout(
            Duration::from_millis(50),
            guard.shutdown(Duration::from_secs(10)),
        )
        .await;
        assert!(cancelled.is_err(), "shutdown should still be waiting");
        drop(guard);

        wait_process_gone(launcher_pid).await;
        wait_process_gone(child_pid).await;
        Ok(())
    }

    async fn wait_pid_file(path: &Path) -> u32 {
        for _ in 0..100 {
            if let Ok(text) = fs::read_to_string(path) {
                if let Ok(pid) = text.trim().parse::<u32>() {
                    return pid;
                }
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("pid file {} was not written", path.display());
    }

    async fn wait_process_gone(pid: u32) {
        for _ in 0..100 {
            if !process_alive(pid) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("process {pid} is still alive after preflight timeout");
    }

    fn process_alive(pid: u32) -> bool {
        std::process::Command::new("/bin/kill")
            .args(["-0", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|status| status.success())
            .unwrap_or(false)
    }
}
