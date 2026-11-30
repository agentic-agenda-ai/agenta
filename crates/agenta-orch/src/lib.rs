//! Deterministic orchestration helpers.
//!
//! The M1 router is rule-first: keyword and workspace hints are enough to fill
//! the "交给谁" field. The model-backed triage step lands in M2; it will use the
//! same `TriageSuggestion` shape, so the UI does not need to change.

use agenta_core::service::triage;
use agenta_protocol::{Group, TriageSuggestion, Workspace};

pub struct Router;

impl Router {
    pub fn suggest(
        text: &str,
        groups: &[Group],
        workspaces: &[Workspace],
        default_group_id: Option<&str>,
    ) -> TriageSuggestion {
        triage(text, groups, workspaces, default_group_id)
    }
}

/// A deterministic watchdog seam. The engine will call this on a timer and
/// wake the group lead only when a session is stuck, over budget, or failed.
pub struct Watchdog {
    pub stuck_after_secs: u64,
    pub max_consecutive_failures: u32,
}

impl Default for Watchdog {
    fn default() -> Self {
        Self {
            stuck_after_secs: 30 * 60,
            max_consecutive_failures: 3,
        }
    }
}
