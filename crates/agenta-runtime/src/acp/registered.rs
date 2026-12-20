//! One registration drives discovery and live dispatch for all ACP dialects.
use super::{dialect::AcpDialect, dialects, driver, is_authentication_required};
use crate::adapter::RuntimeAdapter;
use crate::{RuntimeCommand, RuntimeContext, RuntimeEvents};
use agenta_protocol::{RuntimeInfo, RuntimeKind};
use anyhow::Result;
use async_trait::async_trait;
use std::{collections::BTreeMap, path::Path, sync::Arc};
use tokio::sync::mpsc;

pub(crate) fn adapters() -> impl Iterator<Item = Arc<dyn RuntimeAdapter>> {
    dialects::registered().map(|dialect| Arc::new(AcpAdapter(dialect)) as Arc<dyn RuntimeAdapter>)
}

pub(crate) async fn detect_all(
    home: &Path,
    env: &BTreeMap<String, BTreeMap<String, String>>,
) -> Vec<RuntimeInfo> {
    let mut probes = tokio::task::JoinSet::new();
    for dialect in dialects::registered() {
        let home = home.to_owned();
        let configured = env
            .get(dialect.runtime().as_str())
            .cloned()
            .unwrap_or_default();
        probes.spawn(async move { dialect.detect(&home, &configured).await });
    }
    let mut results = Vec::new();
    while let Some(result) = probes.join_next().await {
        match result {
            Ok(info) => results.push(info),
            Err(error) => tracing::warn!(%error, "ACP probe task failed"),
        }
    }
    results.sort_by_key(|info| info.kind);
    results
}

struct AcpAdapter(Arc<dyn AcpDialect>);

#[async_trait]
impl RuntimeAdapter for AcpAdapter {
    fn kind(&self) -> RuntimeKind {
        self.0.runtime()
    }

    fn is_authentication_error(&self, error: &anyhow::Error) -> bool {
        self.0.reports_auth_status() && is_authentication_required(error)
    }

    async fn run(
        &self,
        ctx: RuntimeContext,
        cmd_rx: mpsc::Receiver<RuntimeCommand>,
        tx: RuntimeEvents,
    ) -> Result<()> {
        let dialect = &self.0;
        let mut launch = dialect.launch_spec(&ctx).await?;
        if let Some(text) = dialect.launch_notice(&ctx) {
            driver::simple_event(
                &tx,
                &ctx.session_id,
                agenta_protocol::SessionEventKind::Notice,
                text,
            );
        }
        let dir = ctx
            .agenta_home
            .join(format!("runtimes/{}-sessions", dialect.runtime().as_str()))
            .join(format!("{}-{}", ctx.session_id, uuid::Uuid::new_v4()));
        let mut ctx = ctx;
        let result = async {
            let session = dialect.prepare_session(&mut ctx, &mut launch, &dir).await?;
            let options = driver::RunOptions {
                resume_required: session.resume_required,
                permission_override: session.permission_override,
            };
            driver::run_inner(ctx, cmd_rx, tx, launch, dialect.clone(), options).await
        }
        .await;
        if let Err(error) = tokio::fs::remove_dir_all(&dir).await {
            if error.kind() != std::io::ErrorKind::NotFound {
                tracing::warn!(path = %dir.display(), %error, "remove ACP session staging");
            }
        }
        result
    }
}
