pub mod adapter;
pub mod acp;
pub mod auth;
mod acp_skills;
mod antigravity_skills;
pub mod codex;
pub mod detect;
pub mod elicitation;
pub mod fake;
pub mod ingestion;
mod lifecycle;
pub mod manager;
pub mod protocol_drift;
pub mod runtime_env;
pub mod runtime_install;
mod subscription_quotas;

pub use antigravity_skills::artifact_root as antigravity_artifact_root;
pub use detect::detect_runtimes;
pub use lifecycle::{RuntimeEvent, RuntimeEvents};
pub use manager::{
    status_event, status_name, ContextEntry, ContextNotes, McpBridge,
    RuntimeCommand, RuntimeContext, RuntimeManager,
};

pub mod skill_catalog;

/// Include the prompt so delayed answers remain unambiguous across turns.
pub fn format_question_answers(
    prompts: &[(String, String)],
    answers: &std::collections::BTreeMap<String, Vec<String>>,
) -> Option<String> {
    if prompts.is_empty() || prompts.len() != answers.len() {
        return None;
    }
    let mut parts = Vec::new();
    for (i, (id, prompt)) in prompts.iter().enumerate() {
        let values = answers.get(id)?;
        if values.is_empty() || values.iter().any(|s| s.trim().is_empty()) {
            return None;
        }
        let answer = values
            .iter()
            .map(|s| s.trim())
            .collect::<Vec<_>>()
            .join("、");
        if prompts.len() == 1 {
            let title: String = prompt.chars().take(120).collect();
            parts.push(format!("关于「{title}」：{answer}"));
        } else {
            parts.push(format!("{}. {prompt}\n答：{answer}", i + 1));
        }
    }
    Some(parts.join("\n\n"))
}
