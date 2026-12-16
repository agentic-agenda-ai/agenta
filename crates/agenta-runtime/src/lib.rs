pub mod acp;
pub mod auth;
mod acp_skills;
mod antigravity_skills;
pub mod codex;
pub mod detect;
pub mod elicitation;
pub mod fake;
mod lifecycle;
pub mod manager;
pub mod runtime_env;
mod subscription_quotas;

pub use antigravity_skills::artifact_root as antigravity_artifact_root;
pub use detect::detect_runtimes;
pub use lifecycle::{RuntimeEvent, RuntimeEvents};
pub use manager::{
    agent_tools_hint, status_event, status_name, ContextEntry, ContextNotes, McpBridge,
    RuntimeCommand, RuntimeContext, RuntimeManager,
};

pub mod skill_catalog;
