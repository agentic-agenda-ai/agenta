//! Concrete ACP vendor dialects.

pub(super) mod antigravity;
pub(super) mod claude;
pub(super) mod dsh;
mod metadata;

use crate::manager::RuntimeContext;
use agenta_protocol::RuntimeKind;
use anyhow::{anyhow, Result};
use async_trait::async_trait;
use std::path::Path;
use std::sync::Arc;

use super::dialect::{AcpDialect, CatalogLaunch};
use super::driver::AcpLaunch;

use antigravity::AntigravityDialect;
use dsh::DshDialect;

/// Resolve the dialect for a runtime kind. Non-ACP runtimes get a
/// transport-only generic dialect so injected ACP test fixtures still work.
pub(super) fn for_runtime(runtime: RuntimeKind) -> Arc<dyn AcpDialect> {
    for_acp_runtime(runtime).unwrap_or_else(|| Arc::new(GenericDialect { runtime }))
}

/// Discovery, probes, catalogs and live dispatch share this list. A process
/// label is diagnostic text only and must never choose a permission policy.
pub(super) fn registered() -> impl Iterator<Item = Arc<dyn AcpDialect>> {
    let dialects: [Arc<dyn AcpDialect>; 3] = [
        Arc::new(DshDialect),
        Arc::new(AntigravityDialect),
        Arc::new(claude::ClaudeDialect),
    ];
    dialects.into_iter()
}

pub(super) fn for_acp_runtime(runtime: RuntimeKind) -> Option<Arc<dyn AcpDialect>> {
    registered().find(|dialect| dialect.runtime() == runtime)
}

pub(super) struct GenericDialect {
    runtime: RuntimeKind,
}

#[async_trait]
impl AcpDialect for GenericDialect {
    fn runtime(&self) -> RuntimeKind {
        self.runtime
    }

    fn display_name(&self) -> &'static str {
        "ACP"
    }

    async fn detect(
        &self,
        _: &Path,
        _: &std::collections::BTreeMap<String, String>,
    ) -> agenta_protocol::RuntimeInfo {
        unreachable!("fixture dialects cannot be registered")
    }

    fn reports_permission_mode(&self) -> bool {
        false
    }

    async fn launch_spec(&self, _ctx: &RuntimeContext) -> Result<AcpLaunch> {
        Err(anyhow!("此运行时不使用 ACP"))
    }

    async fn prepare_catalog(
        &self,
        _ctx: &RuntimeContext,
        _probe_dir: &Path,
    ) -> Result<CatalogLaunch> {
        Err(anyhow!("此运行时不使用 ACP"))
    }
}
