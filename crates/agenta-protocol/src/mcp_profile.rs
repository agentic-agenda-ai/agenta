//! Private launch contract shared by the daemon's runtime adapters and stdio bridge.
//! This environment payload never goes to the UI or into the database.
use crate::RuntimeCapabilities;
use serde::{Deserialize, Serialize};

pub const PROFILE_ENV: &str = "AGENTA_MCP_PROFILE";
pub const SESSION_MEMBER_ENV: &str = "AGENTA_SESSION_MEMBER";

pub const TODO_TOOLS: [&str; 12] = [
    "report_progress", // Legacy call, never advertised.
    "get_todo_context",
    "ask_user",
    "schedule_followup",
    "cancel_followup",
    "request_approval",
    "delegate",
    "check_delegations",
    "steer_delegation",
    "accept_delegation",
    "cancel_delegation",
    "link_pull_request",
];
pub const LEADER_TOOLS: [&str; 5] = [
    "delegate",
    "check_delegations",
    "steer_delegation",
    "accept_delegation",
    "cancel_delegation",
];

/// Static capability profile handed to `agenta-mcp` once at process start.
/// Tool visibility and descriptions must only depend on these fields so one
/// session never changes its prompt-cached `tools/list` surface mid-run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct McpToolProfile {
    pub member: bool,
    pub has_todo: bool,
    pub native_async_question: bool,
    pub native_blocking_question: bool,
    pub native_schedule: bool,
    pub supports_long_mcp_tool_timeout: bool,
}

impl McpToolProfile {
    pub fn for_session(member: bool, has_todo: bool, capabilities: RuntimeCapabilities) -> Self {
        Self {
            member,
            has_todo,
            native_async_question: capabilities.native_async_question,
            native_blocking_question: capabilities.native_blocking_question,
            native_schedule: capabilities.native_schedule,
            supports_long_mcp_tool_timeout: capabilities.supports_long_mcp_tool_timeout,
        }
    }

    pub fn resolve(raw: Option<&str>, legacy_member: bool) -> Self {
        // Only a missing profile means a legacy daemon. A malformed profile
        // must never broaden visibility to include Todo or leader tools.
        let mut profile = match raw {
            None => Self::todo(legacy_member),
            Some(value) => serde_json::from_str(value).unwrap_or_else(|_| Self::standalone(true)),
        };
        profile.member |= legacy_member;
        profile
    }

    pub fn todo(member: bool) -> Self {
        Self {
            member,
            has_todo: true,
            ..Self::default()
        }
    }

    pub fn standalone(member: bool) -> Self {
        Self {
            member,
            ..Self::default()
        }
    }

    pub fn await_timeout_seconds(&self) -> u64 {
        if self.supports_long_mcp_tool_timeout {
            120
        } else {
            45
        }
    }

    pub fn shows_tool(&self, name: &str) -> bool {
        if !self.has_todo && TODO_TOOLS.contains(&name) {
            return false;
        }
        if self.member && LEADER_TOOLS.contains(&name) {
            return false;
        }
        true
    }
}
