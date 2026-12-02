mod attachments;
mod conversation_changes;
mod conversation_checkpoints;
mod conversation_history;
mod conversation_interaction;
mod conversation_provider;
mod conversation_queue;
mod conversation_references;
mod events;
mod feishu;
mod rpc;
mod sources;
mod state;
mod ws;

use anyhow::{Context, Result};
use state::AppState;
use tracing_subscriber::EnvFilter;

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::try_from_default_env().unwrap_or_else(|_| {
            "agentad=info,agenta_core=info,agenta_runtime=info,tower_http=warn".into()
        }))
        .with_target(false)
        .init();

    let mut host = std::env::var("AGENTA_HOST").unwrap_or_else(|_| "127.0.0.1".to_string());
    let mut port: u16 = std::env::var("AGENTA_PORT")
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(4719);
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--port" => {
                port = args
                    .next()
                    .context("--port 需要一个端口号")?
                    .parse()
                    .context("端口号格式不正确")?;
            }
            "--host" => {
                host = args.next().context("--host 需要一个地址")?;
            }
            "--home" => {
                let home = args.next().context("--home 需要一个目录")?;
                std::env::set_var("AGENTA_HOME", home);
            }
            "--version" | "-V" => {
                println!("agentad {}", env!("CARGO_PKG_VERSION"));
                return Ok(());
            }
            "--help" | "-h" => {
                println!("agentad [--host 127.0.0.1] [--port 4719] [--home ~/.agenta]");
                return Ok(());
            }
            other => {
                eprintln!("未知参数：{other}");
                std::process::exit(2);
            }
        }
    }

    let state = AppState::new().await?;
    let app = ws::router(state.clone());
    let listener = tokio::net::TcpListener::bind((host.as_str(), port))
        .await
        .with_context(|| format!("无法监听 {host}:{port}"))?;
    let address = listener.local_addr()?;
    println!("agentad listening on http://{address}");
    println!(
        "AGENTAD_READY {{\"host\":\"{}\",\"port\":{}}}",
        address.ip(),
        address.port()
    );
    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await?;
    state.lark_setup.stop().await;
    state.runtime_manager.stop_all().await;
    if let Some(manager) = state.source_manager.lock().await.take() {
        manager.shutdown().await;
    }
    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        tokio::signal::ctrl_c()
            .await
            .expect("failed to install Ctrl+C handler");
    };
    #[cfg(unix)]
    let terminate = async {
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .expect("failed to install signal handler")
            .recv()
            .await;
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
}
