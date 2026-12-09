//! Deterministic orchestration helpers.
//!
//! Capture and source delivery use the same saved routing rules, workspace
//! restrictions and fallback suggestions.

use agenta_core::service::triage;
use agenta_protocol::{
    Agent, Group, MatchKind, RouterRole, RouterRule, SourceKind, TriageSuggestion, Workspace,
};
use anyhow::{ensure, Context, Result};
use regex::Regex;

fn rule_source(value: &str) -> Option<SourceKind> {
    serde_json::from_value(value.to_ascii_lowercase().into())
        .ok()
        .or_else(|| {
            [
                SourceKind::Manual,
                SourceKind::Capture,
                SourceKind::Lark,
                SourceKind::Github,
                SourceKind::Schedule,
                SourceKind::Agent,
            ]
            .into_iter()
            .find(|kind| kind.label().eq_ignore_ascii_case(value))
        })
}

fn matches_workspace(workspace: &Workspace, value: &str) -> bool {
    workspace.id == value || workspace.name.eq_ignore_ascii_case(value) || workspace.path == value
}

pub fn validate_rule(
    rule: &mut RouterRule,
    groups: &[Group],
    agents: &[Agent],
    workspaces: &[Workspace],
) -> Result<()> {
    for field in [
        &mut rule.id,
        &mut rule.name,
        &mut rule.match_value,
        &mut rule.group_id,
    ] {
        *field = field.trim().to_owned();
    }
    ensure!(
        !rule.id.is_empty()
            && !rule.name.is_empty()
            && !rule.match_value.is_empty()
            && !rule.group_id.is_empty(),
        "规则 ID、名称、匹配值和目标小组不能为空"
    );
    let group = groups
        .iter()
        .find(|g| g.id == rule.group_id)
        .context("目标小组不存在")?;
    ensure!(
        agents.iter().any(|a| a.id == group.lead_agent_id),
        "目标小组缺少有效的组长"
    );
    match rule.match_kind {
        MatchKind::Keyword => {}
        MatchKind::Regex => {
            Regex::new(&rule.match_value).context("正则表达式无效")?;
        }
        MatchKind::Source => ensure!(rule_source(&rule.match_value).is_some(), "未知来源"),
        MatchKind::Workspace => {
            let mut matches = workspaces
                .iter()
                .filter(|w| matches_workspace(w, &rule.match_value))
                .peekable();
            ensure!(matches.peek().is_some(), "匹配的工作区不存在");
            ensure!(
                matches.any(|w| group.allows_workspace(&w.id)),
                "目标小组无权访问匹配的工作区"
            );
        }
    }
    Ok(())
}

pub struct Router<'a> {
    groups: Vec<Group>,
    workspaces: &'a [Workspace],
    workspace: Option<&'a Workspace>,
    rules: &'a [RouterRule],
    default_group_id: Option<&'a str>,
}

impl<'a> Router<'a> {
    pub fn new(
        mut groups: Vec<Group>,
        agents: &[Agent],
        workspaces: &'a [Workspace],
        workspace_id: Option<&str>,
        role: Option<&'a RouterRole>,
        default_group_id: Option<&'a str>,
    ) -> Self {
        groups.retain(|group| {
            workspace_id.is_none_or(|id| group.allows_workspace(id))
                && agents.iter().any(|agent| agent.id == group.lead_agent_id)
        });
        Self {
            groups,
            workspaces,
            workspace: workspace_id.and_then(|id| workspaces.iter().find(|w| w.id == id)),
            rules: role.map_or(&[], |role| role.rules.as_slice()),
            default_group_id,
        }
    }

    pub fn eligible_group_id(&self, id: Option<&str>) -> Option<String> {
        id.filter(|id| self.groups.iter().any(|group| group.id == *id))
            .map(str::to_owned)
    }

    pub fn suggest(&self, text: &str, source: SourceKind) -> TriageSuggestion {
        let lower = text.to_lowercase();
        let wildcard = |rule: &RouterRule| {
            rule.match_kind == MatchKind::Keyword && rule.match_value.trim() == "*"
        };
        let matched = self
            .rules
            .iter()
            .filter(|rule| {
                let value = rule.match_value.trim();
                if !rule.enabled
                    || value.is_empty()
                    || !self.groups.iter().any(|g| g.id == rule.group_id)
                {
                    return false;
                }
                match rule.match_kind {
                    MatchKind::Keyword => wildcard(rule) || lower.contains(&value.to_lowercase()),
                    MatchKind::Workspace => self
                        .workspace
                        .is_some_and(|workspace| matches_workspace(workspace, value)),
                    MatchKind::Source => rule_source(value) == Some(source),
                    MatchKind::Regex => Regex::new(value).is_ok_and(|regex| regex.is_match(text)),
                }
            })
            .min_by_key(|rule| (wildcard(rule), rule.priority));

        let mut suggestion = triage(text, &self.groups, self.workspaces, None);
        let preferred = self
            .workspace
            .and_then(|w| self.eligible_group_id(w.default_group_id.as_deref()));
        // The onboarding "*" is a fallback. It must not mask the workspace
        // default or the built-in keyword suggestions on existing installs.
        if let Some(rule) = matched.filter(|rule| {
            !wildcard(rule) || (preferred.is_none() && suggestion.group_id.is_none())
        }) {
            suggestion.group_id = Some(rule.group_id.clone());
            suggestion.reason = format!("命中路由规则「{}」", rule.name);
        } else if let Some(id) = preferred {
            suggestion.group_id = Some(id);
            suggestion.reason = "按工作区的默认小组分配".to_string();
        } else if suggestion.group_id.is_none() {
            suggestion.group_id = self.eligible_group_id(self.default_group_id);
            if suggestion.group_id.is_none() {
                suggestion.reason = "没有可用的小组".to_string();
            }
        }
        suggestion
    }
}

#[cfg(test)]
mod router_tests {
    use super::*;
    use agenta_core::service::{default_agent, default_group};
    use agenta_protocol::{Effort, Priority, RuntimeKind, WorkspaceKind};

    fn group(id: &str) -> Group {
        Group {
            id: id.into(),
            name: id.into(),
            ..default_group("lead")
        }
    }

    fn rule(kind: MatchKind, value: &str, priority: i32, group_id: &str) -> RouterRule {
        RouterRule {
            id: value.into(),
            name: value.into(),
            enabled: true,
            priority,
            match_kind: kind,
            match_value: value.into(),
            group_id: group_id.into(),
        }
    }

    #[test]
    fn orders_valid_rules_and_preserves_workspace_and_keyword_fallbacks() {
        let mut agent = default_agent(RuntimeKind::Fake, "fake", Effort::Low, "lead");
        agent.id = "lead".into();
        let agents = [agent];
        let workspaces = [Workspace {
            id: "project".into(),
            name: "Agenta".into(),
            path: "/agenta".into(),
            kind: WorkspaceKind::Repo,
            git_remote: None,
            default_branch: None,
            default_group_id: Some("project-group".into()),
            created_at: chrono::Utc::now(),
        }];
        let mut denied = group("denied");
        denied.allowed_workspace_ids = vec!["other".into()];
        let mut missing_lead = group("no-lead");
        missing_lead.lead_agent_id = "removed".into();
        let groups = vec![
            group("fallback"),
            group("project-group"),
            group("工程"),
            denied,
            missing_lead,
        ];
        let role = RouterRole {
            agent_id: "lead".into(),
            rules: vec![
                rule(MatchKind::Keyword, "*", -100, "fallback"),
                rule(MatchKind::Keyword, "", -1, "fallback"),
                rule(MatchKind::Regex, "(", 0, "fallback"),
                RouterRule {
                    enabled: false,
                    ..rule(MatchKind::Workspace, "project", 0, "fallback")
                },
                rule(MatchKind::Workspace, "project", 0, "missing-group"),
                rule(MatchKind::Workspace, "project", 0, "no-lead"),
                rule(MatchKind::Workspace, "project", 0, "denied"),
                rule(MatchKind::Workspace, "Agenta", 20, "project-group"),
                rule(MatchKind::Source, "GITHUB", 10, "工程"),
                rule(MatchKind::Keyword, "HOTFIX", 5, "fallback"),
                rule(MatchKind::Regex, r"INC-\d+", 1, "project-group"),
                rule(MatchKind::Regex, r"INC-\d+", 1, "fallback"),
            ],
        };
        let router = |workspace, role| {
            Router::new(
                groups.clone(),
                &agents,
                &workspaces,
                workspace,
                role,
                Some("工程"),
            )
        };
        let project = router(Some("project"), Some(&role));
        for (text, source, expected, rule_name) in [
            (
                "紧急 hotfix INC-12",
                SourceKind::Github,
                "project-group",
                r"INC-\d+",
            ),
            ("hotfix", SourceKind::Github, "fallback", "HOTFIX"),
            ("routine", SourceKind::Github, "工程", "GITHUB"),
            ("routine", SourceKind::Lark, "project-group", "Agenta"),
        ] {
            let result = project.suggest(text, source);
            assert_eq!(result.group_id.as_deref(), Some(expected));
            assert!(result.reason.contains(rule_name));
        }
        assert_eq!(
            project.suggest("紧急 INC-12", SourceKind::Github).priority,
            Priority::High
        );

        let wildcard_only = RouterRole {
            agent_id: "lead".into(),
            rules: vec![rule(MatchKind::Keyword, "*", 100, "fallback")],
        };
        let project = router(Some("project"), Some(&wildcard_only));
        assert_eq!(
            project
                .suggest("修复", SourceKind::Capture)
                .group_id
                .as_deref(),
            Some("project-group")
        );
        let unbound = router(None, Some(&wildcard_only));
        assert_eq!(
            unbound
                .suggest("修复", SourceKind::Capture)
                .group_id
                .as_deref(),
            Some("工程")
        );
        assert_eq!(
            unbound
                .suggest("task", SourceKind::Capture)
                .group_id
                .as_deref(),
            Some("fallback")
        );
        assert_eq!(
            router(None, None)
                .suggest("task", SourceKind::Capture)
                .group_id
                .as_deref(),
            Some("工程")
        );
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum WatchdogAction {
    Hibernate,
    NeedsAttention,
}

pub struct Watchdog {
    pub idle_after_secs: u64,
    pub stuck_after_secs: u64,
    pub max_consecutive_failures: u32,
}

impl Default for Watchdog {
    fn default() -> Self {
        Self {
            idle_after_secs: 10 * 60,
            stuck_after_secs: 30 * 60,
            max_consecutive_failures: 3,
        }
    }
}

impl Watchdog {
    /// Background daemon policy: keep interactive runtime processes warm longer
    /// (45 minutes) to avoid frequent cold-start reloads on active chats.
    pub fn daemon() -> Self {
        Self {
            idle_after_secs: 45 * 60,
            ..Self::default()
        }
    }

    pub fn action(
        &self,
        session: &agenta_protocol::Session,
        now: chrono::DateTime<chrono::Utc>,
    ) -> Option<WatchdogAction> {
        use agenta_protocol::{RuntimeKind, SessionStatus};
        if session.pending_approval.is_some() {
            return None;
        }
        let last_activity = session
            .updated_at
            .max(session.last_event_at.unwrap_or(session.created_at));
        let quiet = now
            .signed_duration_since(last_activity)
            .to_std()
            .ok()?
            .as_secs();
        match session.status {
            SessionStatus::WaitingInput
                if quiet >= self.idle_after_secs
                    && session.turn_id.is_none()
                    && (session.runtime == RuntimeKind::Fake
                        || session
                            .native_session_id
                            .as_ref()
                            .is_some_and(|id| !id.trim().is_empty())) =>
            {
                Some(WatchdogAction::Hibernate)
            }
            SessionStatus::Running if quiet >= self.stuck_after_secs => {
                Some(WatchdogAction::NeedsAttention)
            }
            _ => None,
        }
    }
}

#[cfg(test)]
mod watchdog_policy_tests {
    use super::Watchdog;

    #[test]
    fn daemon_policy_extends_idle_hibernate_window_while_keeping_default() {
        assert_eq!(Watchdog::default().idle_after_secs, 10 * 60);
        assert_eq!(Watchdog::daemon().idle_after_secs, 45 * 60);
    }
}
