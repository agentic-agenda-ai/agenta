use crate::acp;
use crate::runtime_env::{resolve_runtime_env, ResolvedRuntimeEnv};
use agenta_protocol::{ModelInfo, RuntimeCapabilities, RuntimeInfo, RuntimeKind};
use anyhow::{anyhow, Result};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;

pub async fn detect_runtimes(
    home: &Path,
    runtime_env: &BTreeMap<String, BTreeMap<String, String>>,
) -> Vec<RuntimeInfo> {
    let empty = BTreeMap::new();
    let codex = detect_codex(runtime_env.get("codex").unwrap_or(&empty)).await;
    let dsh = detect_dsh(home, runtime_env.get("dsh").unwrap_or(&empty)).await;
    let antigravity =
        detect_antigravity(home, runtime_env.get("antigravity").unwrap_or(&empty)).await;
    let fake = RuntimeInfo {
        kind: RuntimeKind::Fake,
        name: "Fake Agent".to_string(),
        available: true,
        logged_in: true,
        adapter_ready: true,
        path: None,
        version: Some(env!("CARGO_PKG_VERSION").to_string()),
        detail: "本地脚本运行时，用于开发、测试和演示，不消耗 token。".to_string(),
        models: vec![
            ModelInfo {
                id: "fake-smart".to_string(),
                name: "Fake Smart".to_string(),
                description: "会模拟计划、工具调用和审批的演示模型。".to_string(),
                is_default: true,
                efforts: vec!["low".to_string(), "medium".to_string(), "high".to_string()],
                default_effort: None,
                codex_fast: false,
            },
            ModelInfo {
                id: "fake-fast".to_string(),
                name: "Fake Fast".to_string(),
                description: "更短的演示输出。".to_string(),
                is_default: false,
                efforts: vec!["low".to_string(), "medium".to_string()],
                default_effort: None,
                codex_fast: false,
            },
        ],
        capabilities: RuntimeCapabilities {
            mcp: false,
            ..RuntimeCapabilities::default()
        },
    };
    vec![codex, dsh, antigravity, fake]
}

fn find_binary(name: &str, known: &[&str]) -> Option<PathBuf> {
    if let Ok(path) = std::env::var(format!("AGENTA_{}_BIN", name.to_uppercase())) {
        let path = PathBuf::from(path);
        if path.exists() {
            return Some(path);
        }
    }
    if let Some(paths) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&paths) {
            let candidate = dir.join(name);
            if candidate.exists() {
                return Some(candidate);
            }
        }
    }
    known
        .iter()
        .map(PathBuf::from)
        .find(|candidate| candidate.exists())
}

fn append_proxy_detail(detail: String, resolved: &ResolvedRuntimeEnv) -> String {
    let Some(proxy) = resolved.proxy_display.as_deref() else {
        return detail;
    };
    format!("{detail} 代理 {proxy}。")
}

fn apply_env(command: &mut Command, vars: &[(String, String)]) {
    for (key, value) in vars {
        command.env(key, value);
    }
}

async fn command_version(bin: &PathBuf, args: &[&str]) -> Option<String> {
    let output = tokio::time::timeout(
        Duration::from_secs(8),
        Command::new(bin).args(args).stdin(Stdio::null()).output(),
    )
    .await
    .ok()?
    .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if text.is_empty() {
        None
    } else {
        Some(text.lines().next().unwrap_or_default().to_string())
    }
}

async fn detect_codex(configured: &BTreeMap<String, String>) -> RuntimeInfo {
    let Some(path) = find_binary(
        "codex",
        &["/opt/homebrew/bin/codex", "/usr/local/bin/codex"],
    ) else {
        return RuntimeInfo {
            kind: RuntimeKind::Codex,
            name: "Codex".to_string(),
            available: false,
            logged_in: false,
            adapter_ready: true,
            path: None,
            version: None,
            detail: "没有找到 codex CLI。安装 Codex 后重启 Agenta。".to_string(),
            models: fallback_codex_models(),
            capabilities: RuntimeCapabilities::default(),
        };
    };

    let resolved = resolve_runtime_env(RuntimeKind::Codex, configured);
    let version = command_version(&path, &["--version"]).await;
    let logged_in = check_codex_login(&path, &resolved.vars).await;
    let models = query_codex_models(&path, &resolved.vars)
        .await
        .unwrap_or_else(|error| {
            tracing::warn!(%error, "failed to query codex models");
            fallback_codex_models()
        });
    let detail = if logged_in {
        "已登录，使用 app-server 协议，支持流式输出、审批和打断。".to_string()
    } else {
        "已安装，但还没有登录。先在终端运行 codex login。".to_string()
    };
    RuntimeInfo {
        kind: RuntimeKind::Codex,
        name: "Codex".to_string(),
        available: true,
        logged_in,
        adapter_ready: true,
        path: Some(path.to_string_lossy().to_string()),
        version,
        detail: append_proxy_detail(detail, &resolved),
        models,
        capabilities: RuntimeCapabilities {
            streaming: true,
            approvals: true,
            interrupt: true,
            resume: true,
            plan: true,
            mcp: true,
            images: true,
        },
    }
}

async fn check_codex_login(bin: &PathBuf, env_vars: &[(String, String)]) -> bool {
    let mut command = Command::new(bin);
    apply_env(&mut command, env_vars);
    let output = tokio::time::timeout(
        Duration::from_secs(8),
        command.args(["login", "status"]).stdin(Stdio::null()).output(),
    )
    .await;
    match output {
        Ok(Ok(output)) => {
            let text = format!(
                "{}{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            output.status.success() && text.to_lowercase().contains("logged in")
        }
        _ => false,
    }
}

async fn query_codex_models(bin: &PathBuf, env_vars: &[(String, String)]) -> Result<Vec<ModelInfo>> {
    tokio::time::timeout(Duration::from_secs(12), async {
        let mut command = Command::new(bin);
        apply_env(&mut command, env_vars);
        let mut child = command
            .arg("app-server")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()?;
        let mut stdin = child.stdin.take().ok_or_else(|| anyhow!("no stdin"))?;
        let stdout = child.stdout.take().ok_or_else(|| anyhow!("no stdout"))?;
        let mut lines = BufReader::new(stdout).lines();

        let init = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "clientInfo": {"name": "agenta", "title": "Agenta", "version": env!("CARGO_PKG_VERSION")},
                "capabilities": {"experimentalApi": true, "requestAttestation": false}
            }
        });
        stdin.write_all(init.to_string().as_bytes()).await?;
        stdin.write_all(b"\n").await?;
        stdin.flush().await?;

        loop {
            let Some(line) = lines.next_line().await? else {
                return Err(anyhow!("codex app-server closed"));
            };
            let Ok(value) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if value.get("id").and_then(Value::as_u64) == Some(1) {
                break;
            }
        }

        let request = json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "model/list",
            "params": {"limit": 50}
        });
        stdin.write_all(request.to_string().as_bytes()).await?;
        stdin.write_all(b"\n").await?;
        stdin.flush().await?;

        loop {
            let Some(line) = lines.next_line().await? else {
                return Err(anyhow!("codex app-server closed"));
            };
            let Ok(value) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if value.get("id").and_then(Value::as_u64) != Some(2) {
                continue;
            }
            let _ = child.kill().await;
            if let Some(error) = value.get("error") {
                return Err(anyhow!("model/list failed: {error}"));
            }
            let data = value
                .pointer("/result/data")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let models = data
                .into_iter()
                .filter(|model| !model.get("hidden").and_then(Value::as_bool).unwrap_or(false))
                .map(|model| {
                    let id = model
                        .get("model")
                        .and_then(Value::as_str)
                        .or_else(|| model.get("id").and_then(Value::as_str))
                        .unwrap_or_default()
                        .to_string();
                    let name = model
                        .get("displayName")
                        .and_then(Value::as_str)
                        .unwrap_or(&id)
                        .to_string();
                    let description = model
                        .get("description")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string();
                    let is_default = model
                        .get("isDefault")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    let efforts = model
                        .get("supportedReasoningEfforts")
                        .and_then(Value::as_array)
                        .map(|items| {
                            items
                                .iter()
                                .filter_map(|item| {
                                    item.get("reasoningEffort")
                                        .and_then(Value::as_str)
                                        .map(ToString::to_string)
                                })
                                .collect::<Vec<_>>()
                        })
                        .unwrap_or_default();
                    ModelInfo {
                        id,
                        name,
                        description,
                        is_default,
                        efforts,
                        default_effort: model.get("defaultReasoningEffort").and_then(Value::as_str).map(str::to_owned),
                        codex_fast: model["serviceTiers"].as_array().is_some_and(|tiers| {
                            tiers.iter().any(|tier| matches!(tier["id"].as_str(), Some("priority" | "fast")))
                        }) || model["additionalSpeedTiers"].as_array().is_some_and(|tiers| {
                            tiers.iter().any(|tier| tier.as_str() == Some("fast"))
                        }),
                    }
                })
                .filter(|model| !model.id.is_empty())
                .collect::<Vec<_>>();
            if models.is_empty() {
                return Err(anyhow!("model/list returned no models"));
            }
            return Ok(models);
        }
    })
    .await
    .map_err(|_| anyhow!("查询 Codex 模型超时"))?
}

fn fallback_codex_models() -> Vec<ModelInfo> {
    vec![
        ModelInfo {
            id: "gpt-6.2-sol".to_string(),
            name: "GPT-6.2-Sol".to_string(),
            description: "Codex 默认模型。".to_string(),
            is_default: true,
            efforts: vec!["low".to_string(), "medium".to_string(), "high".to_string()],
            default_effort: None,
            codex_fast: false,
        },
        ModelInfo {
            id: "ferry/ferry-deepseek-v4-1-flash".to_string(),
            name: "Ferry DeepSeek-V4.1-Flash".to_string(),
            description: "快速、便宜的备选模型。".to_string(),
            is_default: false,
            efforts: vec!["low".to_string(), "medium".to_string()],
            default_effort: None,
            codex_fast: false,
        },
    ]
}

async fn detect_dsh(home: &Path, configured: &BTreeMap<String, String>) -> RuntimeInfo {
    let path = acp::dsh_binary();
    let version = match &path {
        Some(path) => command_version(path, &["--version"]).await,
        None => None,
    };
    let credentials = dirs::home_dir()
        .map(|home| home.join(".dsh/.credentials.yaml").exists())
        .unwrap_or(false);
    let fallback = vec![ModelInfo {
        id: "deepseek-v4.1-flash".to_string(),
        name: "DeepSeek-V4.1-Flash".to_string(),
        description: "DSH 默认模型。".to_string(),
        is_default: true,
        efforts: vec!["low".to_string(), "medium".to_string(), "high".to_string()],
        default_effort: None,
        codex_fast: false,
    }];
    let Some(path) = path else {
        return RuntimeInfo {
            kind: RuntimeKind::Dsh,
            name: "DeepSeek Harness".to_string(),
            available: false,
            logged_in: false,
            adapter_ready: false,
            path: None,
            version: None,
            detail: "没有找到 dsh CLI。安装 DeepSeek Harness 后重启 Agenta。".to_string(),
            models: fallback,
            capabilities: RuntimeCapabilities::default(),
        };
    };

    let mut adapter_ready = false;
    let mut logged_in = credentials;
    let mut models = fallback;
    let mut capabilities = RuntimeCapabilities {
        streaming: true,
        approvals: true,
        interrupt: true,
        resume: false,
        plan: false,
        mcp: false,
        images: false,
    };
    let resolved = resolve_runtime_env(RuntimeKind::Dsh, configured);
    let detail = match acp::dsh_descriptor(home, None, configured).await {
        Ok(launch) => match acp::probe(&launch, home, Duration::from_secs(18)).await {
            Ok(probe) => {
                adapter_ready = true;
                logged_in = true;
                if !probe.models.is_empty() {
                    models = probe.models;
                }
                capabilities.resume = probe.resume || probe.load_session;
                capabilities.mcp = probe.mcp;
                capabilities.images = probe.images;
                format!(
                    "已通过 ACP 验证（{} {}），支持流式输出、审批、打断{}。",
                    probe.agent_name,
                    probe.agent_version,
                    if capabilities.resume {
                        "、会话恢复"
                    } else {
                        ""
                    }
                )
            }
            Err(error) => format!("找到 dsh CLI，但 ACP 探测失败：{error:#}"),
        },
        Err(error) => format!("找到 dsh CLI，但无法准备 ACP 运行环境：{error:#}"),
    };
    let detail = append_proxy_detail(detail, &resolved);

    RuntimeInfo {
        kind: RuntimeKind::Dsh,
        name: "DeepSeek Harness".to_string(),
        available: true,
        logged_in,
        adapter_ready,
        path: Some(path.to_string_lossy().to_string()),
        version,
        detail,
        models,
        capabilities,
    }
}

async fn detect_antigravity(home: &Path, configured: &BTreeMap<String, String>) -> RuntimeInfo {
    let path = acp::antigravity_binary();
    let fallback = vec![ModelInfo {
        id: "gemini-pro".to_string(),
        name: "Gemini Pro".to_string(),
        description: "Antigravity 默认模型。".to_string(),
        is_default: true,
        efforts: vec!["low".to_string(), "medium".to_string(), "high".to_string()],
        default_effort: None,
        codex_fast: false,
    }];
    let descriptor = acp::antigravity_descriptor(home, configured).await;
    let resolved = resolve_runtime_env(RuntimeKind::Antigravity, configured);
    let Ok(Some(launch)) = descriptor else {
        let detail = match descriptor {
            Err(error) => append_proxy_detail(
                format!("找到 Antigravity ACP，但无法准备运行环境：{error:#}"),
                &resolved,
            ),
            _ if path.is_some() => "找到 Antigravity App，但它没有暴露 ACP 入口。设置 AGENTA_ANTIGRAVITY_ACP_CMD 指向本地 ACP bridge 后即可接入。".to_string(),
            _ => "没有找到 Antigravity CLI / ACP 入口。".to_string(),
        };
        return RuntimeInfo {
            kind: RuntimeKind::Antigravity,
            name: "Antigravity".to_string(),
            available: path.is_some(),
            logged_in: false,
            adapter_ready: false,
            path: path.as_ref().map(|path| path.to_string_lossy().to_string()),
            version: None,
            detail,
            models: fallback,
            capabilities: RuntimeCapabilities::default(),
        };
    };

    match acp::probe(&launch, home, Duration::from_secs(18)).await {
        Ok(probe) => RuntimeInfo {
            kind: RuntimeKind::Antigravity,
            name: "Antigravity".to_string(),
            available: true,
            logged_in: true,
            adapter_ready: true,
            path: path.as_ref().map(|path| path.to_string_lossy().to_string()),
            version: Some(probe.agent_version.clone()).filter(|version| !version.is_empty()),
            detail: append_proxy_detail(
                format!("已通过 ACP 验证（{}）。", probe.agent_name),
                &resolved,
            ),
            models: if probe.models.is_empty() {
                fallback
            } else {
                probe.models
            },
            capabilities: RuntimeCapabilities {
                streaming: true,
                approvals: true,
                interrupt: true,
                resume: probe.resume || probe.load_session,
                plan: false,
                mcp: probe.mcp,
                images: probe.images,
            },
        },
        Err(error) => RuntimeInfo {
            kind: RuntimeKind::Antigravity,
            name: "Antigravity".to_string(),
            available: true,
            logged_in: false,
            adapter_ready: false,
            path: path.as_ref().map(|path| path.to_string_lossy().to_string()),
            version: None,
            detail: append_proxy_detail(
                format!("找到 ACP 入口，但探测失败：{error:#}"),
                &resolved,
            ),
            models: fallback,
            capabilities: RuntimeCapabilities::default(),
        },
    }
}
