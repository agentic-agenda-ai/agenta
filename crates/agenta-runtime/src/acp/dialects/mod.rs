//! Concrete ACP vendor dialects.

pub(super) mod antigravity;
pub(super) mod dsh;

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
    match runtime {
        RuntimeKind::Antigravity => Arc::new(AntigravityDialect),
        RuntimeKind::Dsh => Arc::new(DshDialect),
        other => Arc::new(GenericDialect { runtime: other }),
    }
}

/// Resolve a dialect that must actually speak ACP.
pub(super) fn for_acp_runtime(runtime: RuntimeKind) -> Option<Arc<dyn AcpDialect>> {
    match runtime {
        RuntimeKind::Antigravity => Some(Arc::new(AntigravityDialect)),
        RuntimeKind::Dsh => Some(Arc::new(DshDialect)),
        _ => None,
    }
}

/// Infer the dialect for a launch descriptor. Detection and probes label
/// Antigravity entries explicitly; everything else speaks the shared ACP
/// defaults used by DSH.
pub(super) fn for_launch(launch: &AcpLaunch) -> Arc<dyn AcpDialect> {
    if launch.label.starts_with("Antigravity") {
        Arc::new(AntigravityDialect)
    } else {
        Arc::new(DshDialect)
    }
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
