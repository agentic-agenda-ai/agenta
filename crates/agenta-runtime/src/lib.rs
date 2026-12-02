pub mod acp;
mod acp_skills;
mod antigravity_skills;
pub mod codex;
pub mod detect;
pub mod fake;
mod lifecycle;
pub mod manager;

pub use detect::detect_runtimes;
pub use lifecycle::{RuntimeEvent, RuntimeEvents};
pub use manager::{status_event, status_name, RuntimeCommand, RuntimeContext, RuntimeManager};

pub mod skill_catalog;
