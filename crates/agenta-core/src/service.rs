use agenta_protocol::{
    Agent, AgentPermissions, Bootstrap, CompleteOnboardingParams, CreateTodoParams, Effort, Group,
    InboxActionParams, InboxItem, InboxStatus, Machine, MatchKind, Membership, MembershipRole,
    PlanStep, Priority, Quadrant, ReportProgressParams, RouterRole, RouterRule, RuntimeInfo,
    RuntimeKind, Session, SessionCheckoutMode, SessionEvent, SessionEventKind, SessionStatus,
    SessionTurnOutcome, SourceKind, SourceRef, StepStatus, Todo, TodoProgressReport, TodoStatus,
    TriageAction, TriageSuggestion, UpdateTodoParams, Workspace, WorkspaceKind,
};
use anyhow::{anyhow, ensure, Context, Result};
use chrono::{DateTime, Duration, Utc};
use sqlx::SqliteConnection;
use std::collections::HashSet;
use std::path::Path;
use std::process::Stdio;

use crate::{projects, store::{CreateRequest, Store}};

pub const APP_VERSION: &str = env!("CARGO_PKG_VERSION");

pub fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

pub fn default_agent(
    runtime: RuntimeKind,
    model: impl Into<String>,
    effort: Effort,
    name: impl Into<String>,
) -> Agent {
    let name = name.into();
    let timestamp = Utc::now();
    Agent {
        archived: false,
        id: new_id(),
        avatar: name.chars().next().unwrap_or('助').to_string(),
        name,
        title: "总管 · 默认助手".to_string(),
        description: "你的事件驱动总管：负责对话与默认兜底、收件箱路由、交付前初审。".to_string(),
        color: "#0a84ff".to_string(),
        runtime,
        model: model.into(),
        effort,
        reasoning_effort: Some(effort.as_str().to_string()),
        approval_reviewer: Default::default(),
        codex_account_id: None,
        default_permission_mode: None,
        antigravity_permission_mode: None,
        dsh_permission_mode: None,
        system_prompt: "你是 Agenta 的默认助手（也是用户的个人总管）。你负责和用户对话、澄清目标、把模糊的想法变成可执行的 Todo，并在用户把 Todo 交给你之后动手完成；同时也会在后台承担收件箱路由、交付前初审。回答简洁、具体，优先给出下一步。".to_string(),
        skills: Vec::new(),
        skill_isolation: false,
        inherit_global_memory: true,
        permissions: AgentPermissions::default(),
        bot: None,
        created_at: timestamp,
        updated_at: timestamp,
    }
}

pub fn default_group(lead_agent_id: &str) -> Group {
    let timestamp = Utc::now();
    Group {
        archived: false,
        id: new_id(),
        name: "默认组".to_string(),
        emoji: "⚡".to_string(),
        color: "#0a84ff".to_string(),
        description: "只有助手一个人的小组，适合日常杂活。".to_string(),
        lead_agent_id: lead_agent_id.to_string(),
        granted_skills: Vec::new(),
        allowed_workspace_ids: Vec::new(),
        restrict_workspaces: false,
        permissions: Default::default(),
        rules: vec!["默认由组长自己完成；需要时再拆给成员。".to_string()],
        created_at: timestamp,
        updated_at: timestamp,
    }
}

pub fn default_membership(agent_id: &str, group_id: &str) -> Membership {
    Membership {
        id: new_id(),
        agent_id: agent_id.to_string(),
        group_id: group_id.to_string(),
        role: MembershipRole::Lead,
        duty: "组长：拆解、执行、验收".to_string(),
        extra_skills: Vec::new(),
    }
}

pub async fn complete_onboarding(
    store: &Store,
    params: &CompleteOnboardingParams,
    home: &str,
) -> Result<Bootstrap> {
    let workspace = if let Some(dir) = params
        .working_dir
        .as_deref()
        .filter(|dir| !dir.trim().is_empty())
    {
        Some(workspace_from_path(dir, store).await?)
    } else {
        None
    };

    let mut settings = store.settings(home).await?;
    if store.count("agent").await? > 0 {
        if !settings.onboarded {
            if let Some(agent) = store.active_agents().await?.first() {
                settings
                    .default_agent_id
                    .get_or_insert_with(|| agent.id.clone());
                settings
                    .router_agent_id
                    .get_or_insert_with(|| agent.id.clone());
            }
            if let Some(group) = store.active_groups().await?.first() {
                settings
                    .default_group_id
                    .get_or_insert_with(|| group.id.clone());
            }
            settings.onboarded = true;
            settings.chief_review = true;
            store.save_settings(&settings).await?;
        }
        return snapshot(store, &[], &[], home).await;
    }

    let mut agent = default_agent(
        params.runtime,
        params.model.clone(),
        params.effort,
        params
            .agent_name
            .clone()
            .unwrap_or_else(|| "助手".to_string()),
    );
    if let Some(level) = params.reasoning_effort.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        agent.reasoning_effort = Some(level.to_owned());
    }
    let group = default_group(&agent.id);
    let membership = default_membership(&agent.id, &group.id);
    let mut router = RouterRole {
        agent_id: agent.id.clone(),
        rules: Vec::new(),
    };
    router.rules.push(RouterRule {
        id: new_id(),
        name: "默认交给默认组".to_string(),
        enabled: true,
        priority: 100,
        match_kind: MatchKind::Keyword,
        match_value: "*".to_string(),
        group_id: group.id.clone(),
    });

    store.save_agent(&agent).await?;
    store.save_group(&group).await?;
    store.save_membership(&membership).await?;
    store.save_router(&router).await?;

    settings.onboarded = true;
    settings.chief_review = true;
    settings.default_agent_id = Some(agent.id.clone());
    settings.default_group_id = Some(group.id.clone());
    settings.router_agent_id = Some(agent.id.clone());

    if let Some(workspace) = workspace {
        let workspace = store.register_workspace(&workspace).await?;
        settings.default_workspace_id = Some(workspace.id.clone());
    }
    store.save_settings(&settings).await?;

    snapshot(store, &[], &[], home).await
}

pub async fn snapshot(
    store: &Store,
    runtimes: &[RuntimeInfo],
    machines: &[Machine],
    home: &str,
) -> Result<Bootstrap> {
    Ok(Bootstrap {
        asset_token: None,
        codex_accounts: store.list_codex_accounts().await?,
        settings: store.settings(home).await?,
        agents: store.list_agents().await?,
        groups: store.list_groups().await?,
        memberships: store.list_memberships().await?,
        router: store.router().await?,
        workspaces: store.list_workspaces().await?,
        projects: store.list_projects().await?,
        todos: store.list_todos().await?,
        sessions: store.list_sessions().await?,
        inbox: store.list_inbox().await?,
        routines: crate::routines::list(store).await?,
        memories: crate::memory::all(store).await?,
        memory_legacy_count: crate::memory::legacy_count(store).await? as u32,
        pending_actions: crate::actions::list(store).await?,
        runtimes: runtimes.to_vec(),
        machines: machines.to_vec(),
        sources: Vec::new(),
        app_version: APP_VERSION.to_string(),
        home: home.to_string(),
    })
}

pub async fn workspace_from_path(path: &str, store: &Store) -> Result<Workspace> {
    let path = Path::new(path);
    if !path.exists() {
        return Err(anyhow!("目录不存在：{}", path.display()));
    }
    let canonical = path
        .canonicalize()
        .with_context(|| format!("无法解析目录 {}", path.display()))?;
    let canonical_str = canonical.to_string_lossy().to_string();
    if let Some(existing) = store.find_workspace_by_path(&canonical_str).await? {
        return Ok(existing);
    }
    let name = canonical
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_else(|| "workspace".to_string());
    let is_repo = git_output(&canonical_str, &["rev-parse", "--is-inside-work-tree"])
        .await
        .map(|value| value.trim() == "true")
        .unwrap_or(false);
    Ok(inspect_workspace(canonical_str, name, is_repo).await)
}

pub async fn workspace_for_scratch(path: String, name: String) -> Workspace {
    // A Git repository above the scratch directory is outside the project.
    let has_git = tokio::fs::symlink_metadata(Path::new(&path).join(".git"))
        .await
        .is_ok_and(|metadata| metadata.is_dir() || metadata.is_file());
    if has_git
        && git_output(&path, &["rev-parse", "--show-toplevel"])
            .await
            .is_some_and(|root| Path::new(&root) == Path::new(&path))
    {
        inspect_workspace(path, name, true).await
    } else {
        directory_workspace(path, name)
    }
}

async fn inspect_workspace(path: String, name: String, is_repo: bool) -> Workspace {
    let mut workspace = directory_workspace(path, name);
    if is_repo {
        workspace.kind = WorkspaceKind::Repo;
    }
    workspace.git_remote = git_output(&workspace.path, &["remote", "get-url", "origin"]).await;
    workspace.default_branch =
        git_output(&workspace.path, &["symbolic-ref", "--short", "HEAD"]).await;
    workspace
}

fn directory_workspace(path: String, name: String) -> Workspace {
    Workspace {
        id: new_id(),
        name,
        path,
        kind: WorkspaceKind::Directory,
        git_remote: None,
        default_branch: None,
        default_group_id: None,
        created_at: Utc::now(),
    }
}

async fn git_output(cwd: &str, args: &[&str]) -> Option<String> {
    let output = tokio::process::Command::new("git")
        .args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .output()
        .await
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let value = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if value.is_empty() {
        None
    } else {
        Some(value)
    }
}

fn normalize_base_branch(branch: Option<String>) -> Result<Option<String>> {
    let Some(raw) = branch else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.starts_with('-') {
        return Err(anyhow!("无效的基线分支：{trimmed}"));
    }
    Ok(Some(trimmed.to_string()))
}

fn set_todo_workspace(
    todo: &mut Todo,
    workspace_ids: Option<Vec<String>>,
    temporary_workspace: Option<bool>,
) -> Result<()> {
    if let Some(ids) = workspace_ids {
        todo.workspace_ids = ids;
        if !todo.workspace_ids.is_empty() {
            todo.temporary_workspace = false;
        }
    }
    if let Some(temporary) = temporary_workspace {
        todo.temporary_workspace = temporary;
    }
    if todo.temporary_workspace && !todo.workspace_ids.is_empty() {
        return Err(anyhow!("临时工作区不能同时关联项目目录"));
    }
    Ok(())
}

pub async fn create_todo(store: &Store, params: CreateTodoParams) -> Result<Todo> {
    create_todo_once(store, params, None)
        .await?
        .context("未能创建 Todo")
}

/// The receipt, project resolution and Todo share one commit. A retry that
/// already has a receipt reads the existing Todo through the normal replay path.
pub async fn create_todo_once(
    store: &Store,
    params: CreateTodoParams,
    request: Option<&CreateRequest>,
) -> Result<Option<Todo>> {
    let settings = store.settings("").await?;
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    let reserved_id = if let Some(request) = request {
        let id = new_id();
        if !Store::reserve_creation(&mut tx, "todo", request, &id).await? {
            tx.commit().await?;
            return Ok(None);
        }
        Some(id)
    } else {
        None
    };
    let explicit_project_id = params.project_id.clone();
    let workspace_id = params.workspace_ids.as_deref().and_then(|ids| ids.first());
    let project = if let Some(id) = &explicit_project_id {
        projects::require_active_on(&mut tx, id).await?
    } else {
        projects::legacy_project_on(&mut tx, workspace_id.map(String::as_str)).await?
    };
    let (default_group_id, default_agent_id) = if project.default_agent_id.is_some() {
        (None, project.default_agent_id.as_deref())
    } else {
        (
            project.default_group_id.as_deref().or(settings.default_group_id.as_deref()),
            settings.default_agent_id.as_deref(),
        )
    };
    let mut todo = build_todo(params, default_group_id, default_agent_id)?;
    for (kind, id) in [("agent", &todo.assignee_agent_id), ("group", &todo.group_id)] {
        if let Some(id) = id {
            let archived: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM entities WHERE kind=? AND id=? AND json_extract(data,'$.archived')=1)")
                .bind(kind).bind(id).fetch_one(&mut *tx).await?;
            ensure!(!archived, "已归档的 Agent 或小组不可分配新任务");
        }
    }
    todo.project_id = Some(project.id);
    if let Some(id) = reserved_id {
        todo.id = id;
    }
    if explicit_project_id.is_some() && !todo.temporary_workspace {
        let workspace_id = todo.workspace_ids.first().or(project.workspace_id.as_ref());
        let group_id = todo.group_id.as_ref().or_else(|| {
            if todo.assignee_is_explicit { None } else { project.default_group_id.as_ref() }
        });
        if let Some((workspace_id, group_id)) = workspace_id.zip(group_id) {
            let group: Group = Store::get_on(&mut *tx, "group", group_id)
                .await?
                .context("小组不存在")?;
            if !group.allows_workspace(workspace_id)
                && matches!(todo.status, TodoStatus::Ready | TodoStatus::Unscheduled)
            {
                todo.status = TodoStatus::Unscheduled;
                todo.needs_me_reason = Some("小组无权访问此工作区".into());
            }
        }
    }
    validate_prerequisites(&mut tx, &todo, &[]).await?;
    Store::save_todo_on(&mut tx, &todo).await?;
    tx.commit().await?;
    Ok(Some(todo))
}

pub fn priority_to_quadrant(priority: Priority) -> Quadrant {
    match priority {
        Priority::Urgent => Quadrant::UrgentImportant,
        Priority::High => Quadrant::NotUrgentImportant,
        Priority::Medium => Quadrant::UrgentNotImportant,
        Priority::Low => Quadrant::NotUrgentNotImportant,
    }
}

pub fn quadrant_to_priority(quadrant: Quadrant) -> Priority {
    match quadrant {
        Quadrant::UrgentImportant => Priority::Urgent,
        Quadrant::NotUrgentImportant => Priority::High,
        Quadrant::UrgentNotImportant => Priority::Medium,
        Quadrant::NotUrgentNotImportant => Priority::Low,
    }
}

pub fn build_todo(
    params: CreateTodoParams,
    default_group_id: Option<&str>,
    default_agent_id: Option<&str>,
) -> Result<Todo> {
    let title = params.title.trim();
    if title.is_empty() {
        return Err(anyhow!("Todo 标题不能为空"));
    }
    let mut todo = Todo::new(title);
    todo.project_id = params.project_id;
    todo.description = params.description.unwrap_or_default();
    todo.done_when = params.done_when.unwrap_or_default();
    todo.status = params.status.unwrap_or(TodoStatus::Ready);
    let priority = params
        .priority
        .unwrap_or_else(|| params.quadrant.map(quadrant_to_priority).unwrap_or_default());
    todo.priority = priority;
    todo.quadrant = priority_to_quadrant(priority);
    todo.due_at = params.due_at;
    todo.planned_start_at = params.planned_start_at;
    todo.prerequisite_ids = params.prerequisite_ids.unwrap_or_default();
    todo.group_id = params.group_id.or_else(|| {
        if todo.status == TodoStatus::Unscheduled || params.assignee_agent_id.is_some() {
            None
        } else {
            default_group_id.map(str::to_owned)
        }
    });
    todo.assignee_is_explicit = params.assignee_agent_id.is_some();
    todo.assignee_agent_id = params.assignee_agent_id.or_else(|| {
        if todo.group_id.is_none() && todo.status != TodoStatus::Unscheduled {
            default_agent_id.map(str::to_owned)
        } else {
            None
        }
    });
    set_todo_workspace(&mut todo, params.workspace_ids, params.temporary_workspace)?;
    todo.checkout_mode = if todo.temporary_workspace {
        None
    } else {
        params.checkout_mode
    };
    todo.base_branch = if todo.temporary_workspace
        || todo.checkout_mode == Some(SessionCheckoutMode::Local)
    {
        None
    } else {
        normalize_base_branch(params.base_branch)?
    };
    todo.source = params.source;
    todo.tags = params.tags.unwrap_or_default();
    todo.parent_id = params.parent_id;
    if todo.status == TodoStatus::NeedsMe && todo.needs_me_reason.is_none() {
        todo.needs_me_reason = Some("等你处理".to_string());
    }
    Ok(todo)
}

pub const RESTART_NEEDS_ME_REASON: &str = "后台服务已重启，会话已中断，发消息可继续";
pub const LEGACY_RESTART_NEEDS_ME_REASON: &str = "agentad 重启，会话已中断，需要继续";
pub const SESSION_FAILED_REASON: &str = "会话失败，需要处理";

// Older daemons emitted waiting_input on a strict startup failure, leaving the
// Todo with a restart reason. Require the exact timeout and the same context.
async fn legacy_restart_timeout(
    store: &Store,
    session: &Session,
) -> Result<Option<Option<String>>> {
    let Some(native_id) = session
        .native_session_id
        .as_deref()
        .filter(|id| !id.trim().is_empty())
    else {
        return Ok(None);
    };
    let Some(todo_id) = session.todo_id.as_deref() else {
        return Ok(None);
    };
    let Some(todo) = store.get_todo(todo_id).await? else {
        return Ok(None);
    };
    if todo.status != TodoStatus::NeedsMe
        || !matches!(
            todo.needs_me_reason.as_deref(),
            Some(RESTART_NEEDS_ME_REASON | LEGACY_RESTART_NEEDS_ME_REASON)
        )
    {
        return Ok(None);
    }
    let restart = sqlx::query_scalar::<_, Option<String>>(
        "SELECT json_extract(restart.data, '$.data.turnId') FROM session_events AS restart
         WHERE restart.session_id = ? AND restart.seq = (
            SELECT MAX(seq) FROM session_events WHERE session_id = restart.session_id
              AND json_extract(data, '$.kind') = 'notice'
              AND json_extract(data, '$.data.interruption') = 'daemonRestart'
         ) AND json_extract(restart.data, '$.data.previousTurnOutcome') IS NULL
           AND COALESCE(json_extract(restart.data, '$.data.wasWaitingApproval'), 0) = 0
           AND EXISTS (SELECT 1 FROM session_events AS later
             WHERE later.session_id = restart.session_id AND later.seq > restart.seq
               AND json_extract(later.data, '$.kind') = 'error'
               AND json_extract(later.data, '$.text') = '运行时出错：恢复原会话超时，消息尚未发送')
           AND NOT EXISTS (SELECT 1 FROM session_events AS later
             WHERE later.session_id = restart.session_id AND later.seq > restart.seq AND (
                json_extract(later.data, '$.kind') IN ('user_message', 'turn_started', 'turn_completed')
                OR json_extract(later.data, '$.data.historyRewind') IS NOT NULL
                OR json_extract(later.data, '$.data.nativeSessionId') <> ?
            ))",
    )
    .bind(&session.id)
    .bind(native_id)
    .fetch_optional(store.pool())
    .await?;
    Ok(restart)
}

/// Project the same provider receipt during live delivery and restart recovery.
/// An ACP prompt can end successfully while its question still awaits an answer.
#[derive(Clone, Copy)]
pub enum TurnEnd {
    Superseded,
    WaitingQuestion,
    Finished(SessionTurnOutcome),
    Other,
}

impl TurnEnd {
    pub fn classify(status: Option<&str>, superseded: bool, waiting_question: bool) -> Self {
        if superseded {
            return Self::Superseded;
        }
        match status.and_then(SessionTurnOutcome::from_turn_status) {
            Some(SessionTurnOutcome::Completed) | None if waiting_question => Self::WaitingQuestion,
            Some(outcome) => Self::Finished(outcome),
            None => Self::Other,
        }
    }

    pub fn apply(self, session: &mut Session) {
        crate::session_decider::SessionDecider::finish(session, self);
    }
}

async fn persisted_turn_end_on(
    conn: &mut SqliteConnection,
    session_id: &str,
    turn_id: Option<&str>,
) -> Result<Option<(i64, TurnEnd)>> {
    let Some(turn_id) = turn_id else {
        return Ok(None);
    };
    // Older ACP clients reused request numbers after reattaching. A queued prompt
    // can persist its running status before its first TurnStarted acknowledgement.
    let end = sqlx::query_as::<_, (i64, Option<String>, bool, bool)>(
        "WITH latest AS (
             SELECT seq, data FROM session_events WHERE session_id = ?
               AND COALESCE(json_extract(data, '$.data.turn.id'), json_extract(data, '$.data.turnId')) = ?
               AND (json_extract(data, '$.kind') IN ('turn_started', 'turn_completed')
                    OR (json_extract(data, '$.kind') = 'status' AND json_extract(data, '$.status') = 'running'))
             ORDER BY seq DESC LIMIT 1
         )
         SELECT seq, json_extract(data, '$.status'),
                COALESCE(json_extract(data, '$.data.superseded'), 0),
                COALESCE(json_extract(data, '$.data.waitingQuestion'), 0)
         FROM latest WHERE json_extract(data, '$.kind') = 'turn_completed'",
    )
    .bind(session_id)
    .bind(turn_id)
    .fetch_optional(conn)
    .await?;
    Ok(end.map(|(seq, status, superseded, waiting)| {
        (
            seq,
            TurnEnd::classify(status.as_deref(), superseded, waiting),
        )
    }))
}

// Only Codex identifies a delivered final answer independently of turn completion.
// Inspect the tail first: any subsequent work (including tools without turn IDs)
// invalidates the answer. Composer snapshots such as token usage are passive.
async fn persisted_final_answer_on(
    conn: &mut SqliteConnection,
    session: &Session,
    turn_id: Option<&str>,
) -> Result<Option<i64>> {
    let Some(turn_id) = turn_id.filter(|id| !id.trim().is_empty()) else {
        return Ok(None);
    };
    let candidate = sqlx::query_as::<_, (i64, String)>(
        "WITH latest AS (
            SELECT seq, data FROM session_events WHERE session_id = ?1
              AND NOT (json_extract(data, '$.kind') = 'status'
                       AND json_extract(data, '$.status') IS NULL
                       AND json_extract(data, '$.data.composer') IS NOT NULL)
              AND NOT (json_extract(data, '$.kind') = 'notice'
                       AND (json_extract(data, '$.data.groupContextSync') IS NOT NULL
                            OR COALESCE(json_extract(data, '$.data.watchdog'), '') = 'stalled_turn'))
              AND NOT (json_extract(data, '$.kind') IN ('turn_completed', 'assistant_message')
                       AND COALESCE(json_extract(data, '$.data.turn.id'), json_extract(data, '$.data.turnId'), ?2) <> ?2)
            ORDER BY seq DESC LIMIT 1
         )
         SELECT seq, json_extract(data, '$.text') FROM latest
         WHERE json_extract(data, '$.kind') = 'assistant_message'
           AND json_type(data, '$.text') = 'text'
           AND json_extract(data, '$.data.phase') = 'final_answer'
           AND COALESCE(json_extract(data, '$.data.delivery'), '') <> 'async'
           AND json_extract(data, '$.data.turnId') = ?2
           AND (json_extract(data, '$.data.threadId') IS NULL
                OR json_extract(data, '$.data.threadId') = ?3)",
    )
    .bind(&session.id)
    .bind(turn_id)
    .bind(&session.native_session_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some((seq, text)) = candidate else {
        return Ok(None);
    };
    if text.trim().is_empty()
        || unblocked_turn_attempt_count_on(conn, &session.id, turn_id, seq)
            .await?
            .is_none()
    {
        return Ok(None);
    }
    Ok(Some(seq))
}

async fn starting_codex_turn_on(
    conn: &mut SqliteConnection,
    session: &Session,
) -> Result<Option<String>> {
    if let Some(native_id) = session.native_session_id.as_deref() {
        // Codex emits the native turn start before the Running snapshot is persisted.
        let turn = sqlx::query_scalar(
            "SELECT json_extract(data, '$.data.turn.id') FROM session_events
             WHERE session_id = ?1 AND seq = (SELECT MAX(seq) FROM session_events
               WHERE session_id = ?1 AND (
                 json_extract(data, '$.kind') IN ('turn_started', 'turn_completed', 'user_message')
                 OR json_extract(data, '$.data.interruption') = 'daemonRestart'
                 OR json_extract(data, '$.data.restartRecovery.phase') IS NOT NULL
                 OR json_extract(data, '$.data.networkRecovery.phase') IS NOT NULL
               ))
               AND json_extract(data, '$.kind') = 'turn_started'
               AND json_extract(data, '$.data.threadId') = ?2
               AND json_type(data, '$.data.turn.id') = 'text'",
        )
        .bind(&session.id)
        .bind(native_id)
        .fetch_optional(&mut *conn)
        .await?;
        if turn.is_some() {
            return Ok(turn);
        }
    }
    continuing_restart_turn_on(conn, &session.id).await
}

async fn continuing_restart_turn_on(
    conn: &mut SqliteConnection,
    session_id: &str,
) -> Result<Option<String>> {
    // Admission records the attempt and Starting together, before it has a new turn ID.
    Ok(sqlx::query_scalar(
        "SELECT json_extract(restart.data, '$.data.turnId')
         FROM session_events AS attempt JOIN session_events AS restart
           ON restart.session_id = attempt.session_id
           AND restart.seq = json_extract(attempt.data, '$.data.restartRecovery.restartSeq')
         WHERE attempt.session_id = ? AND restart.seq < attempt.seq
           AND json_extract(attempt.data, '$.kind') = 'notice'
           AND json_extract(attempt.data, '$.data.restartRecovery.phase') = 'continuing'
           AND json_extract(restart.data, '$.kind') = 'notice'
           AND json_extract(restart.data, '$.data.interruption') = 'daemonRestart'
           AND COALESCE(json_extract(restart.data, '$.data.wasWaitingApproval'), 0) = 0
           AND COALESCE(json_extract(restart.data, '$.data.previousTurnOutcome'), 'unknown') = 'unknown'
           AND json_type(restart.data, '$.data.turnId') = 'text'
           AND trim(json_extract(restart.data, '$.data.turnId')) <> ''
           AND NOT EXISTS (SELECT 1 FROM session_events AS later
               WHERE later.session_id = attempt.session_id AND later.seq > attempt.seq AND (
                   json_extract(later.data, '$.kind') IN ('user_message', 'turn_started', 'turn_completed')
                   OR (json_extract(later.data, '$.kind') = 'status'
                       AND json_extract(later.data, '$.data.turnId') IS NOT NULL)
                   OR json_extract(later.data, '$.data.interruption') = 'daemonRestart'
                   OR json_extract(later.data, '$.data.restartRecovery.phase') IS NOT NULL
                   OR json_extract(later.data, '$.data.networkRecovery.phase') IS NOT NULL
                   OR json_extract(later.data, '$.data.reason') = 'manualResume'
               ))
         ORDER BY attempt.seq DESC LIMIT 1",
    )
    .bind(session_id)
    .fetch_optional(conn)
    .await?)
}

/// Reconcile snapshots left mid-flight and keep the original provider context.
pub async fn recover_active_sessions(store: &Store) -> Result<usize> {
    // Only a live bridge in this daemon can receive a same-turn MCP reply.
    sqlx::query("UPDATE pending_actions SET question_wait_until=NULL WHERE question_wait_until IS NOT NULL")
        .execute(store.pool())
        .await?;
    let sessions = store.list_sessions().await?;
    let mut recovered = 0usize;
    for mut session in sessions {
        let active = matches!(
            session.status,
            SessionStatus::Starting | SessionStatus::Running | SessionStatus::WaitingApproval
        );
        let mut turn_id = if active {
            session.turn_id.clone()
        } else {
            if session.status != SessionStatus::WaitingInput
                || session.pending_approval.is_some()
                || session.turn_id.is_some()
            {
                continue;
            }
            let Some(turn_id) = legacy_restart_timeout(store, &session).await? else {
                continue;
            };
            turn_id
        };
        let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
        let lost_approval = session.pending_approval.take();
        let expired = crate::session_recovery::expire_on(
            &mut tx,
            &mut session,
            lost_approval.as_ref().map(|a| a.id.as_str()),
        )
        .await?;
        let was_waiting_for_approval = session.status == SessionStatus::WaitingApproval
            || lost_approval.is_some()
            || !expired.is_empty();
        if session.status == SessionStatus::Starting && turn_id.is_none() {
            let caps = session.runtime.capabilities();
            turn_id = if caps.mid_turn_steer {
                starting_codex_turn_on(&mut tx, &session).await?
            } else if caps.resume {
                continuing_restart_turn_on(&mut tx, &session.id).await?
            } else {
                None
            };
        }
        let end = persisted_turn_end_on(&mut tx, &session.id, turn_id.as_deref()).await?;
        let answer_seq = if end.is_none()
            && active
            && !was_waiting_for_approval
            && session
                .runtime
                .capabilities()
                .supports_async_midturn_messages
        {
            persisted_final_answer_on(&mut tx, &session, turn_id.as_deref()).await?
        } else {
            None
        };
        use crate::session_decider::{SessionCommand, SessionDecider};
        SessionDecider::apply(
            &mut session,
            SessionCommand::Recover {
                receipt: end.map(|(_, receipt)| receipt),
                final_answer: answer_seq.is_some(),
            },
        )?;
        let outcome = match end.map(|(_, receipt)| receipt) {
            Some(TurnEnd::Finished(SessionTurnOutcome::Completed)) => "completed",
            Some(TurnEnd::Finished(SessionTurnOutcome::Failed)) => "failed",
            Some(TurnEnd::Finished(SessionTurnOutcome::Interrupted) | TurnEnd::Superseded) => "interrupted",
            Some(TurnEnd::WaitingQuestion) => "waiting_question",
            Some(TurnEnd::Other) => "ended",
            None if answer_seq.is_some() => "answered",
            None => "unknown",
        };
        let mut event = SessionEvent::new(&session.id, 0, SessionEventKind::Notice);
        event.text = Some(
            match outcome {
                "unknown" => {
                    "Agenta 后台服务已重启，上一轮没有记录到结束结果。可在原会话中检查进展后继续。"
                }
                "waiting_question" => "上轮仍在等待你的回答。",
                "answered" => "上轮已输出最终回复，未收到结束回执。可直接发新消息。",
                _ => "Agenta 后台服务已重启，上一轮的结束结果已保留。",
            }
            .to_string(),
        );
        event.data = Some(serde_json::json!({
            "turnId": turn_id,
            "interruption": "daemonRestart",
            "wasWaitingApproval": was_waiting_for_approval,
            "previousTurnOutcome": outcome,
            "previousTurnEndSeq": end.map(|(seq, _)| seq),
            "previousFinalAnswerSeq": answer_seq,
        }));
        Store::save_session_with_event_on(&mut tx, &mut session, &mut event).await?;
        if let Some(todo_id) = session
            .todo_id
            .as_deref()
            .filter(|_| was_waiting_for_approval || matches!(outcome, "unknown" | "failed"))
        {
            if let Some(mut todo) = Store::get_todo_on(&mut *tx, todo_id).await? {
                if todo.status.is_open() && todo.status != TodoStatus::Blocked {
                    let recompute = if todo.status == TodoStatus::NeedsMe {
                        todo.needs_me_reason.as_deref().is_some_and(|reason| {
                            is_recovery_hold_reason(reason, lost_approval.as_deref())
                        })
                    } else {
                        matches!(outcome, "unknown" | "failed")
                    };
                    if recompute {
                        let reason = recovery_todo_reason_on(&mut tx, todo_id, outcome).await?;
                        if reason.is_some() || todo.status == TodoStatus::NeedsMe {
                            let status = if reason.is_some() {
                                TodoStatus::NeedsMe
                            } else {
                                TodoStatus::InProgress
                            };
                            if todo.status != status || todo.needs_me_reason != reason {
                                todo.status = status;
                                todo.needs_me_reason = reason;
                                todo.updated_at = Utc::now();
                                Store::save_todo_on(&mut tx, &todo).await?;
                            }
                        }
                    }
                }
            }
        }
        tx.commit().await?;
        recovered += 1;
    }
    Ok(recovered)
}

const WAITING_APPROVAL_REASON: &str = "等待审批";

fn is_recovery_hold_reason(
    reason: &str,
    lost_approval: Option<&agenta_protocol::ApprovalRequest>,
) -> bool {
    reason == WAITING_APPROVAL_REASON
        || crate::native_questions::is_waiting_question_reason(Some(reason))
        || reason.starts_with(crate::actions::QUESTION_REASON)
        || reason.starts_with(crate::actions::APPROVAL_REASON)
        || reason == SESSION_FAILED_REASON
        || matches!(
            reason,
            RESTART_NEEDS_ME_REASON | LEGACY_RESTART_NEEDS_ME_REASON
        )
        || lost_approval.is_some_and(|approval| approval.title.as_str() == reason)
}

/// Recompute a Todo's NeedsMe hold from surviving questions, approvals,
/// failures and restart interruptions after process-bound interactions expire.
async fn recovery_todo_reason_on(
    conn: &mut SqliteConnection,
    todo_id: &str,
    outcome: &str,
) -> Result<Option<String>> {
    let sessions = todo_sessions_on(&mut *conn, todo_id).await?;
    let pending = crate::actions::next_pending_reason_on(&mut *conn, todo_id).await?;
    if let Some(reason) = pending
        .as_deref()
        .filter(|reason| reason.starts_with(crate::actions::QUESTION_REASON))
    {
        return Ok(Some(reason.to_string()));
    }
    if let Some(reason) =
        crate::session_recovery::surviving_question_reason_on(&mut *conn, &sessions).await?
    {
        return Ok(Some(reason));
    }
    if let Some(reason) = pending {
        return Ok(Some(reason));
    }
    for session in &sessions {
        if let Some(approval) = &session.pending_approval {
            return Ok(Some(approval.title.clone()));
        }
        if session.status == SessionStatus::WaitingApproval {
            return Ok(Some(WAITING_APPROVAL_REASON.to_string()));
        }
    }
    if outcome == "failed"
        || sessions
            .iter()
            .any(|session| session.status == SessionStatus::Failed)
    {
        return Ok(Some(SESSION_FAILED_REASON.to_string()));
    }
    let interrupted = outcome == "unknown" || restart_interrupted_on(&mut *conn, &sessions).await?;
    if interrupted
        && !crate::actions::has_queued_question_reply_on(&mut *conn, todo_id, None).await?
    {
        return Ok(Some(RESTART_NEEDS_ME_REASON.to_string()));
    }
    Ok(None)
}

async fn todo_sessions_on(conn: &mut SqliteConnection, todo_id: &str) -> Result<Vec<Session>> {
    let rows: Vec<String> = sqlx::query_scalar(
        "SELECT data FROM entities WHERE kind='session' AND json_extract(data,'$.todoId')=?
         ORDER BY updated_at DESC, id",
    )
    .bind(todo_id)
    .fetch_all(&mut *conn)
    .await?;
    let mut sessions = Vec::with_capacity(rows.len());
    for row in rows {
        let session: Session = serde_json::from_str(&row)?;
        if session.status == SessionStatus::Archived
            || session
                .assignment
                .as_deref()
                .is_some_and(|work| work.is_closed())
        {
            continue;
        }
        sessions.push(session);
    }
    Ok(sessions)
}

async fn restart_interrupted_on(conn: &mut SqliteConnection, sessions: &[Session]) -> Result<bool> {
    for session in sessions {
        if !matches!(
            session.status,
            SessionStatus::Starting | SessionStatus::Interrupted
        ) {
            continue;
        }
        let row: Option<String> = sqlx::query_scalar(
            "SELECT data FROM session_events WHERE session_id=? ORDER BY seq DESC LIMIT 1",
        )
        .bind(&session.id)
        .fetch_optional(&mut *conn)
        .await?;
        let Some(row) = row else { continue };
        let event: SessionEvent = serde_json::from_str(&row)?;
        let Some(data) = event.data.as_ref() else {
            continue;
        };
        if (data["interruption"] == "daemonRestart"
            && data["previousTurnOutcome"].as_str().unwrap_or("unknown") == "unknown")
            || matches!(
                data["restartRecovery"]["phase"].as_str(),
                Some("restoring" | "restored" | "continuing" | "continuationFailed" | "failed")
            )
        {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Only the latest restart marker can authorize an automatic native attach.
pub async fn restart_candidate_seq(store: &Store, session: &Session) -> Result<Option<i64>> {
    if session.status != SessionStatus::Interrupted
        || !allows_native_recovery(store, session).await?
    {
        return Ok(None);
    }
    let seq = sqlx::query_scalar(
        "SELECT seq FROM session_events AS restart WHERE session_id = ?
           AND seq = (
               SELECT MAX(seq) FROM session_events
               WHERE session_id = restart.session_id
                 AND NOT (
                     json_extract(data, '$.kind') = 'notice'
                     AND json_extract(data, '$.data.groupContextSync') IS NOT NULL
                 )
           )
           AND json_extract(data, '$.kind') = 'notice'
           AND json_extract(data, '$.data.interruption') = 'daemonRestart'
           AND COALESCE(json_extract(data, '$.data.wasWaitingApproval'), 0) = 0
           AND COALESCE(json_extract(data, '$.data.previousTurnOutcome'), 'unknown') = 'unknown'",
    )
    .bind(&session.id)
    .fetch_optional(store.pool())
    .await?;
    Ok(seq)
}

// Record the exact authorization chosen in the desktop UI. A queued
// follow-up cannot mint this grant or carry it to a different assignee.
fn selected_scope(session: &Session, todo: &Todo) -> Result<String> {
    Ok(serde_json::to_string(&(
        &todo.id, &todo.assignee_agent_id, &session.agent_id, &session.group_id,
        &session.membership_id, &session.workspace_id,
    ))?)
}

pub async fn record_session_choice(store: &Store, session: &Session, todo: &Todo) -> Result<()> {
    if session.assignment.is_none() && session.todo_id.as_ref() == Some(&todo.id)
        && session.group_id == todo.group_id && todo.assignee_is_explicit
        && todo.assignee_agent_id.is_some() && todo.assignee_agent_id.as_ref() != Some(&session.agent_id)
    {
        let key = format!("session-choice:{}", session.id);
        let value = selected_scope(session, todo)?;
        if store.kv_get(&key).await?.as_ref() != Some(&value) {
            store.kv_set(&key, &value).await?;
        }
    }
    Ok(())
}

/// Recheck the current Todo and group before delivering background work.
/// A member acts on a lead's assignment, but keeps their own membership and
/// workspace grants. Reassignment must never redirect a queued reply.
pub async fn session_scope_block(
    store: &Store,
    session: &Session,
    todo: &Todo,
) -> Result<Option<&'static str>> {
    check_session_scope(store, session, todo, false, true).await
}

/// A project can receive a reply from its assigned Agent's scratch conversation.
/// That grants neither workspace access nor permission to resume background work.
pub async fn reply_scope_block(
    store: &Store,
    session: &Session,
    todo: &Todo,
) -> Result<Option<&'static str>> {
    let scratch = session.assignment.is_none() && session.workspace_id.is_none()
        && todo.assignee_agent_id.as_ref() == Some(&session.agent_id);
    check_session_scope(store, session, todo, scratch, false).await
}

async fn check_session_scope(
    store: &Store,
    session: &Session,
    todo: &Todo,
    scratch_reply: bool,
    allow_choice: bool,
) -> Result<Option<&'static str>> {
    if store.get_agent(&session.agent_id).await?.is_some_and(|a| a.archived) {
        return Ok(Some("会话 Agent 已归档，请先切换 Agent"));
    }
    let owner = if let Some(work) = &session.assignment {
        if work.cancelled_at.is_some() {
            return Ok(Some("这份分工已取消，仅可查看记录"));
        }
        if work.is_closed() || !todo.status.is_open() {
            return Ok(Some("这份分工已采纳、已取消或 Todo 已结束，无法再推进"));
        }
        if session.membership_id.is_none() || session.group_id.is_none() {
            return Ok(Some("会话成员授权已移除"));
        }
        &work.source_agent_id
    } else {
        &session.agent_id
    };
    let alternate = todo.assignee_is_explicit && todo.assignee_agent_id.as_ref() != Some(owner);
    if session.todo_id.as_ref() != Some(&todo.id)
        || session.group_id != todo.group_id
        || (alternate && (!allow_choice || session.assignment.is_some()
            || store.kv_get(&format!("session-choice:{}", session.id)).await?
                != Some(selected_scope(session, todo)?)))
        || (!scratch_reply && !todo.workspace_ids.is_empty()
            && !session
                .workspace_id
                .as_ref()
                .is_some_and(|id| todo.workspace_ids.contains(id)))
        || (todo.temporary_workspace && session.workspace_id.is_some())
    {
        return Ok(Some("当前会话的任务授权已变更"));
    }
    if let Some(group_id) = &session.group_id {
        let Some(group) = store.active_group(group_id).await? else {
            return Ok(Some("会话小组已归档或移除"));
        };
        if alternate && session.membership_id.is_none() && group.lead_agent_id != *owner {
            return Ok(Some("会话成员授权已移除"));
        }
        if session.assignment.is_some() && group.lead_agent_id != *owner {
            return Ok(Some("原组长已变更，请由新组长重新分工"));
        }
        if session
            .workspace_id
            .as_ref()
            .is_some_and(|id| !group.allows_workspace(id))
        {
            return Ok(Some("小组无权访问会话工作区"));
        }
        if let Some(membership_id) = &session.membership_id {
            if !store.list_memberships().await?.iter().any(|member| {
                member.id == *membership_id
                    && member.agent_id == session.agent_id
                    && member.group_id == *group_id
            }) {
                return Ok(Some("会话成员授权已移除"));
            }
        }
    }
    Ok(None)
}

pub use crate::session_decider::{can_deliver_followup, FollowupDeliveryKind};

pub async fn allows_native_recovery(store: &Store, session: &Session) -> Result<bool> {
    let caps = session.runtime.capabilities();
    if !caps.resume
        || !matches!(
            session.status,
            SessionStatus::Failed | SessionStatus::Interrupted
        )
        || session.turn_id.is_some()
        || can_deliver_followup(session, &caps, FollowupDeliveryKind::RestartFollowup, false)
            .is_err()
    {
        return Ok(false);
    }
    if let Some(todo_id) = session.todo_id.as_deref() {
        let Some(todo) = store.get_todo(todo_id).await? else {
            return Ok(false);
        };
        if !todo.status.is_open()
            || todo.status == TodoStatus::Blocked
            || session_scope_block(store, session, &todo).await?.is_some()
            || todo_dependency_block(store, &todo).await?.is_some()
            || crate::actions::has_queued_question_reply_on(store.pool(), todo_id, Some(&session.id))
                .await?
        {
            return Ok(false);
        }
    }
    Ok(true)
}

/// Check whether the validated restart candidate can continue its interrupted native turn.
pub async fn restart_can_auto_continue(
    store: &Store,
    session: &Session,
    restart_seq: i64,
) -> Result<bool> {
    if !session.runtime.capabilities().resume {
        return Ok(false);
    }
    let Some(restart) = store.get_session_event(&session.id, restart_seq).await? else {
        return Ok(false);
    };
    restart_turn_is_unblocked(store, session, &restart).await
}

/// A committed timer can send its next message after a daemon restart, even
/// if the runtime can only reattach the interrupted conversation.
pub async fn restart_can_receive_followup(store: &Store, session: &Session) -> Result<bool> {
    if session.status != SessionStatus::Interrupted || session.pending_approval.is_some() {
        return Ok(false);
    }
    let data = sqlx::query_scalar::<_, String>(
        "SELECT data FROM session_events WHERE session_id = ? AND (
            json_extract(data, '$.kind') IN ('user_message', 'turn_started', 'turn_completed',
                                            'approval_requested', 'question_requested')
            OR json_extract(data, '$.data.interruption') = 'daemonRestart'
            OR json_extract(data, '$.data.restartRecovery.phase') IS NOT NULL
            OR json_extract(data, '$.data.stopRequested') = 1
            OR json_extract(data, '$.data.interruptRequested') = 1
        ) ORDER BY seq DESC LIMIT 1",
    )
    .bind(&session.id)
    .fetch_optional(store.pool())
    .await?;
    let Some(data) = data else { return Ok(false) };
    let latest: SessionEvent = serde_json::from_str(&data)?;
    let recovery = latest.data.as_ref().map(|data| &data["restartRecovery"]);
    let restart = if let Some(recovery) = recovery.filter(|value| value["phase"] == "restored") {
        let Some(seq) = recovery["restartSeq"].as_i64() else { return Ok(false) };
        store.get_session_event(&session.id, seq).await?
    } else {
        Some(latest)
    };
    let Some(restart) = restart else { return Ok(false) };
    restart_turn_is_unblocked(store, session, &restart).await
}

async fn restart_turn_is_unblocked(
    store: &Store,
    session: &Session,
    restart: &SessionEvent,
) -> Result<bool> {
    let Some(data) = restart.data.as_ref() else {
        return Ok(false);
    };
    if session.pending_approval.is_some()
        || data["interruption"] != "daemonRestart"
        || data["previousTurnOutcome"].as_str().unwrap_or("unknown") != "unknown"
        || data["wasWaitingApproval"] == true
    {
        return Ok(false);
    }
    let Some(turn_id) = data["turnId"].as_str().filter(|id| !id.trim().is_empty()) else {
        return Ok(false);
    };

    Ok(next_continuation_attempt(store, &session.id, turn_id, restart.seq).await?.is_some())
}

/// The caller supplies the sequence of the interruption itself. Keep the preceding
/// evidence, including unresolved requests without turn IDs, scoped to that turn.
pub async fn next_continuation_attempt(
    store: &Store,
    session_id: &str,
    turn_id: &str,
    before_seq: i64,
) -> Result<Option<i64>> {
    let mut conn = store.pool().acquire().await?;
    let attempts =
        unblocked_turn_attempt_count_on(&mut conn, session_id, turn_id, before_seq).await?;
    Ok(attempts.filter(|count| *count < 3).map(|count| count + 1))
}

async fn unblocked_turn_attempt_count_on(
    conn: &mut SqliteConnection,
    session_id: &str,
    turn_id: &str,
    before_seq: i64,
) -> Result<Option<i64>> {
    // Match each completion to the turn active when it arrived. A late completion
    // from an older turn must not reset the budget, even on a later retry.
    let attempts = sqlx::query_scalar::<_, i64>(
        "WITH events AS (
            SELECT seq, json_extract(data, '$.kind') AS kind,
                   json_extract(data, '$.status') AS status,
                   json_extract(data, '$.data.outcome') AS resolution_outcome,
                   COALESCE(json_extract(data,'$.data.blocking'),1) AS blocking,
                   COALESCE(json_extract(data, '$.data.turn.id'), json_extract(data, '$.data.turnId')) AS turn_id,
                   CAST(COALESCE(json_extract(data, '$.data.requestId'), json_extract(data, '$.data.approvalId'),
                                 json_extract(data, '$.data.id')) AS TEXT) AS request_id,
                   json_extract(data, '$.data.interruptRequested') AS stopping,
                   json_extract(data, '$.data.stopRequested') AS stop_requested,
                   COALESCE(json_extract(data, '$.data.autoResume'), 0) AS auto_resume,
                   COALESCE(json_extract(data, '$.data.superseded'), 0) AS superseded,
                   COALESCE(json_extract(data, '$.data.restartRecovery.phase'),
                            json_extract(data, '$.data.networkRecovery.phase')) AS phase
            FROM session_events WHERE session_id = ?1 AND seq < ?2 AND (
                kind IN ('turn_started', 'turn_completed', 'user_message', 'approval_requested',
                         'approval_resolved', 'question_requested', 'question_resolved')
                OR stopping IS NOT NULL OR (kind = 'notice' AND (phase = 'continuing' OR stop_requested = 1))
            )
        ), turn_events AS (
            SELECT * FROM events WHERE turn_id = ?3 OR seq > COALESCE(
                (SELECT MAX(seq) FROM events WHERE kind = 'turn_started' AND turn_id = ?3),
                (SELECT MAX(seq) FROM events WHERE kind = 'turn_completed' AND turn_id <> ?3), 0
            )
        ), turn_history AS (
            SELECT seq, kind, turn_id, status, superseded,
                   MAX(seq) FILTER (WHERE kind = 'turn_started') OVER (ORDER BY seq) AS start_seq
            FROM events WHERE kind IN ('turn_started', 'turn_completed')
        ), budget_resets AS (
            SELECT seq FROM events WHERE kind = 'user_message' AND auto_resume = 0
            UNION ALL
            SELECT finished.seq FROM turn_history AS finished
            LEFT JOIN events AS started ON started.seq = finished.start_seq
            WHERE finished.kind = 'turn_completed' AND finished.superseded = 0
              AND COALESCE(finished.status, '') <> 'failed'
              AND (finished.turn_id IS NULL OR started.turn_id IS NULL OR finished.turn_id = started.turn_id)
        )
        SELECT (SELECT COUNT(*) FROM events WHERE kind = 'notice' AND phase = 'continuing'
                  AND seq > COALESCE((SELECT MAX(seq) FROM budget_resets), 0))
        -- todoComplete is a non-blocking review card; keep blocking only pending questions/approvals.
        WHERE NOT EXISTS (SELECT 1 FROM pending_actions WHERE session_id = ?1 AND status = 'pending'
                AND COALESCE(json_extract(action, '$.kind'), '') <> 'todoComplete')
            AND NOT EXISTS (SELECT 1 FROM turn_events WHERE
                  (kind = 'turn_completed' AND (turn_id = ?3 OR turn_id IS NULL))
                  OR (kind = 'turn_started' AND turn_id <> ?3)
                  OR (kind = 'notice' AND turn_id = ?3 AND stop_requested = 1))
            AND COALESCE((SELECT stopping FROM turn_events WHERE stopping IS NOT NULL
                  AND (turn_id = ?3 OR turn_id IS NULL) ORDER BY seq DESC LIMIT 1), 0) = 0
            AND NOT EXISTS (SELECT 1 FROM turn_events AS request
                  WHERE (request.kind = 'approval_requested' OR (request.kind = 'question_requested' AND request.blocking))
                    AND (request.turn_id = ?3 OR request.turn_id IS NULL)
                    AND NOT EXISTS (SELECT 1 FROM turn_events AS resolution
                        WHERE resolution.seq > request.seq
                          AND (resolution.turn_id = ?3 OR resolution.turn_id IS NULL)
                          AND ((request.kind = 'approval_requested' AND resolution.kind = 'approval_resolved'
                                   AND (resolution.request_id = request.request_id OR resolution.request_id IS NULL))
                               OR (request.kind = 'question_requested' AND resolution.kind = 'question_resolved'
                                   AND resolution.resolution_outcome = 'answered'
                                   AND resolution.request_id = request.request_id))))",
    )
    .bind(session_id)
    .bind(before_seq)
    .bind(turn_id)
    .fetch_optional(conn)
    .await?;
    Ok(attempts)
}

pub async fn auto_resumable_restart_sessions(store: &Store) -> Result<Vec<(Session, i64)>> {
    let sessions = store.list_sessions().await?;
    let mut resumable = Vec::new();
    for session in sessions {
        let Some(seq) = restart_candidate_seq(store, &session).await? else {
            continue;
        };
        let crashed_on_auto_resume = sqlx::query_scalar::<_, bool>(
            "SELECT COALESCE((SELECT json_extract(data, '$.data.autoResume')
             FROM session_events WHERE session_id = ? AND seq < ? AND json_extract(data, '$.kind')
               IN ('user_message', 'assistant_message', 'tool_completed', 'turn_completed')
             ORDER BY seq DESC LIMIT 1), 0)",
        )
        .bind(&session.id)
        .bind(seq)
        .fetch_one(store.pool())
        .await?;
        if !crashed_on_auto_resume {
            resumable.push((session, seq));
        }
    }
    Ok(resumable)
}

const PROMOTED_TITLE_LIMIT: usize = 40;

fn promoted_title_summary(text: &str) -> Option<String> {
    let line = text
        .split(['\r', '\n'])
        .map(str::trim)
        .find(|line| !line.is_empty())?;
    let chars: Vec<char> = line.chars().collect();
    if chars.len() <= PROMOTED_TITLE_LIMIT {
        return Some(line.to_string());
    }
    let head: String = chars[..PROMOTED_TITLE_LIMIT - 1].iter().collect();
    Some(format!("{}…", head.trim_end()))
}

/// Read only the latest user message so long transcripts with large tool
/// outputs are never loaded while promoting.
async fn promoted_session_last_user_message(
    store: &Store,
    session_id: &str,
) -> Result<(bool, Option<String>)> {
    let latest = sqlx::query_scalar::<_, Option<String>>(
        "SELECT json_extract(data, '$.text') FROM session_events
         WHERE session_id = ?1 AND json_extract(data, '$.kind') = 'user_message'
         ORDER BY seq DESC LIMIT 1",
    )
    .bind(session_id)
    .fetch_optional(store.pool())
    .await?;
    let has_user_message = latest.is_some();
    let last_user_message = latest
        .flatten()
        .map(|text| text.trim().to_string())
        .filter(|text| !text.is_empty());
    Ok((has_user_message, last_user_message))
}

fn promoted_session_description(
    original_title: &str,
    title: &str,
    last_user_message: Option<&str>,
) -> String {
    let mut description = String::from("由未归档会话升级。");
    let title_compressed = !original_title.is_empty() && original_title != title;
    // A compressed title is usually derived from the only user message.
    // Keep one copy when both carry the same text.
    let title_repeated = title_compressed
        && last_user_message.is_some_and(|text| text == original_title);
    if title_compressed && !title_repeated {
        description.push_str("\n\n原始标题：\n");
        description.push_str(original_title);
    }
    if let Some(text) = last_user_message {
        description.push_str("\n\n最后一条用户消息：\n");
        description.push_str(text);
    }
    description
}

pub async fn promote_session(store: &Store, session_id: &str) -> Result<Todo> {
    let mut session = store
        .get_session(session_id)
        .await?
        .ok_or_else(|| anyhow!("会话不存在：{session_id}"))?;
    if session.status == SessionStatus::Archived {
        return Err(anyhow!("已归档的会话不能升级成 Todo"));
    }
    if let Some(todo_id) = session.todo_id.as_deref() {
        if let Some(todo) = store.get_todo(todo_id).await? {
            return Ok(todo);
        }
    }

    let (has_user_message, last_user_message) =
        promoted_session_last_user_message(store, session_id).await?;
    let original_title = session.title.trim();
    let title = promoted_title_summary(original_title)
        .or_else(|| last_user_message.as_deref().and_then(promoted_title_summary))
        .unwrap_or_else(|| "从会话升级的 Todo".to_string());
    let description = promoted_session_description(
        original_title,
        &title,
        last_user_message.as_deref(),
    );
    let status = match session.status {
        SessionStatus::Starting
        | SessionStatus::Running
        | SessionStatus::WaitingApproval
        | SessionStatus::Completed => TodoStatus::InProgress,
        SessionStatus::WaitingInput
            if has_user_message
                || session.last_turn_outcome == Some(SessionTurnOutcome::Completed) =>
        {
            TodoStatus::InProgress
        }
        _ => TodoStatus::Ready,
    };

    let (checkout_mode, base_branch) = if session.branch.is_some() {
        (Some(SessionCheckoutMode::Worktree), session.base_branch.clone())
    } else if let Some(workspace_id) = session.workspace_id.as_deref() {
        if store
            .get_workspace(workspace_id)
            .await?
            .is_some_and(|workspace| workspace.kind == WorkspaceKind::Repo)
        {
            (Some(SessionCheckoutMode::Local), None)
        } else {
            (None, None)
        }
    } else {
        (None, None)
    };

    let todo = create_todo(
        store,
        CreateTodoParams {
            request_id: None,
            title,
            description: Some(description),
            done_when: None,
            status: Some(status),
            priority: Some(Priority::Medium),
            quadrant: Some(priority_to_quadrant(Priority::Medium)),
            due_at: None,
            group_id: session.group_id.clone(),
            assignee_agent_id: Some(session.agent_id.clone()),
            workspace_ids: session.workspace_id.clone().map(|id| vec![id]),
            temporary_workspace: Some(session.workspace_id.is_none()),
            checkout_mode,
            base_branch,
            source: None,
            tags: Some(vec!["会话升级".to_string()]),
            parent_id: None,
            ..Default::default()
        },
    )
    .await?;

    session.todo_id = Some(todo.id.clone());
    session.sidebar = None;
    session.updated_at = Utc::now();
    store.save_session(&session).await?;
    Ok(todo)
}

pub async fn report_progress(
    store: &Store,
    params: ReportProgressParams,
    now: DateTime<Utc>,
) -> Result<(Todo, Option<agenta_protocol::ServerEvent>)> {
    let summary = params.summary.trim();
    ensure!(
        (0..=100).contains(&params.percent),
        "进度必须在 0 到 100 之间"
    );
    ensure!(
        !summary.is_empty() && summary.chars().count() <= 500,
        "进展说明须为 1 到 500 个字符"
    );
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    let mut session: Session = Store::get_on(&mut *tx, "session", &params.session_id)
        .await?
        .context("会话不存在")?;
    let todo_id = session
        .todo_id
        .as_deref()
        .context("这段会话没有关联 Todo")?;
    let mut todo = Store::get_todo_on(&mut *tx, todo_id)
        .await?
        .context("Todo 已删除")?;
    ensure!(todo.status.is_open(), "Todo 已完成或归档");
    let slot = match session.assignment.as_mut() {
        Some(work) => {
            ensure!(work.is_open(), "这份分工已采纳或取消");
            &mut work.progress
        }
        None => &mut todo.progress_report,
    };
    if slot.as_ref().is_some_and(|report| {
        report.session_id == session.id
            && report.percent == params.percent
            && report.summary == summary
    }) {
        tx.commit().await?;
        return Ok((todo, None));
    }
    *slot = Some(TodoProgressReport {
        percent: params.percent,
        summary: summary.to_owned(),
        session_id: session.id.clone(),
        agent_id: session.agent_id.clone(),
        reported_at: now,
    });
    let update = if session.assignment.is_some() {
        session.updated_at = now;
        Store::put_on(&mut *tx, "session", &session.id, &session).await?;
        agenta_protocol::ServerEvent::SessionUpserted { session }
    } else {
        Store::save_todo_on(&mut tx, &todo).await?;
        agenta_protocol::ServerEvent::TodoUpserted { todo: todo.clone() }
    };
    tx.commit().await?;
    Ok((todo, Some(update)))
}

/// Reopen only the completion that predates the user's message. A new
/// acceptance can race a slow send, so recheck inside the write transaction.
pub async fn reopen_after_input(store: &Store, id: &str, submitted: DateTime<Utc>) -> Result<Option<Todo>> {
    let done = |todo: &Todo| {
        todo.status == TodoStatus::Done && todo.completed_at.unwrap_or(todo.updated_at) < submitted
    };
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    let Some(mut todo) = Store::get_todo_on(&mut *tx, id).await?.filter(done) else {
        return Ok(None);
    };
    let completed = todo.completed_at.unwrap_or(todo.updated_at);
    apply_todo_update(&mut todo, UpdateTodoParams {
        id: id.to_owned(),
        status: Some(TodoStatus::InProgress),
        progress: Some(0),
        clear_needs_me: Some(true),
        ..Default::default()
    })?;
    // A timer queued before acceptance would have been skipped on a closed
    // Todo. Reopening must not make that stale occurrence runnable again.
    sqlx::query(
        "UPDATE event_queue SET state='done', finished_at=?, wait_reason=NULL
         WHERE target=? AND kind='start' AND state='ready' AND dispatched_at IS NULL
           AND queued_at<=? AND (key GLOB 'routine:*' OR key GLOB 'retry:routine:*')
           AND json_extract(payload,'$.followup')=1",
    )
    .bind(Utc::now().timestamp_millis())
    .bind(format!("todo:{id}"))
    .bind(completed.timestamp_millis())
    .execute(&mut *tx)
    .await?;
    Store::save_todo_on(&mut tx, &todo).await?;
    tx.commit().await?;
    Ok(Some(todo))
}

pub async fn update_todo(store: &Store, params: UpdateTodoParams) -> Result<Todo> {
    // Serialize the graph read and write so two updates cannot introduce a cycle.
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    let mut todo = Store::get_todo_on(&mut *tx, &params.id)
        .await?
        .ok_or_else(|| anyhow!("Todo 不存在：{}", params.id))?;
    if let Some(id) = &params.project_id {
        if todo.project_id.as_ref() != Some(id) {
            projects::require_active_on(&mut tx, id).await?;
            todo.project_id = Some(id.clone());
        }
    }
    let original = todo.prerequisite_ids.clone();
    apply_todo_update(&mut todo, params)?;
    if original != todo.prerequisite_ids {
        validate_prerequisites(&mut tx, &todo, &original).await?;
    }
    Store::save_todo_on(&mut tx, &todo).await?;
    tx.commit().await?;
    Ok(todo)
}

pub(crate) async fn validate_prerequisites(
    conn: &mut SqliteConnection,
    todo: &Todo,
    original: &[String],
) -> Result<()> {
    let mut seen = HashSet::new();
    for id in &todo.prerequisite_ids {
        if !seen.insert(id) {
            return Err(anyhow!("前置 Todo 重复：{id}"));
        }
        if id == &todo.id {
            return Err(anyhow!("Todo 不能依赖自身"));
        }
        // Existing references may point at deleted Todos. Keep them editable
        // while rejecting newly supplied invalid IDs.
        if !original.contains(id) && Store::get_todo_on(&mut *conn, id).await?.is_none() {
            return Err(anyhow!("前置 Todo 不存在：{id}"));
        }
    }
    let mut visited = HashSet::new();
    let mut pending = todo.prerequisite_ids.clone();
    while let Some(id) = pending.pop() {
        if id == todo.id {
            return Err(anyhow!("前置 Todo 不能形成循环依赖"));
        }
        if visited.insert(id.clone()) {
            if let Some(prerequisite) = Store::get_todo_on(&mut *conn, &id).await? {
                pending.extend(prerequisite.prerequisite_ids);
            }
        }
    }
    Ok(())
}

pub async fn todo_dependency_block(store: &Store, todo: &Todo) -> Result<Option<String>> {
    for id in &todo.prerequisite_ids {
        match store.get_todo(id).await? {
            Some(prerequisite) if prerequisite.status == TodoStatus::Done => {}
            Some(prerequisite) => {
                return Ok(Some(format!("等待前置 Todo 完成：{}", prerequisite.title)));
            }
            None => return Ok(Some(format!("前置 Todo 不可用，无法确认已完成：{id}"))),
        }
    }
    Ok(None)
}

pub(crate) fn apply_todo_update(todo: &mut Todo, params: UpdateTodoParams) -> Result<()> {
    if let Some(title) = params.title {
        if !title.trim().is_empty() {
            todo.title = title;
        }
    }
    if let Some(description) = params.description {
        todo.description = description;
    }
    if let Some(done_when) = params.done_when.filter(|value| *value != todo.done_when) {
        todo.done_when = done_when;
        todo.done_when_revision = Some(crate::new_id());
    }
    if let Some(status) = params.status {
        if status == TodoStatus::Done {
            if todo.status != TodoStatus::Done {
                todo.completion_unread = true;
                todo.completed_at = Some(Utc::now());
            } else {
                todo.completed_at.get_or_insert_with(Utc::now);
            }
            todo.progress = 100;
            todo.needs_me_reason = None;
        } else {
            todo.completion_unread = false;
            if status == TodoStatus::Archived {
                todo.needs_me_reason = None;
            }
            if todo.completed_at.is_some() {
                todo.completed_at = None;
                if todo.progress == 100 {
                    todo.progress = 0;
                }
            }
        }
        todo.status = status;
    }
    match (params.priority, params.quadrant) {
        (Some(priority), _) => {
            todo.priority = priority;
            todo.quadrant = priority_to_quadrant(priority);
        }
        (None, Some(quadrant)) => {
            todo.quadrant = quadrant;
            todo.priority = quadrant_to_priority(quadrant);
        }
        (None, None) => {}
    }
    if params.clear_due_at.unwrap_or(false) {
        todo.due_at = None;
    } else if let Some(due_at) = params.due_at {
        todo.due_at = Some(due_at);
    }
    if params.clear_planned_start_at.unwrap_or(false) {
        todo.planned_start_at = None;
    } else if let Some(planned_start_at) = params.planned_start_at {
        todo.planned_start_at = Some(planned_start_at);
    }
    if let Some(prerequisite_ids) = params.prerequisite_ids {
        todo.prerequisite_ids = prerequisite_ids;
    }
    if params.clear_group.unwrap_or(false) {
        todo.group_id = None;
    } else if let Some(group_id) = params.group_id {
        todo.group_id = Some(group_id);
    }
    if params.clear_assignee.unwrap_or(false) {
        todo.assignee_agent_id = None;
        todo.assignee_is_explicit = false;
    } else if let Some(agent_id) = params.assignee_agent_id {
        // The editor can resend the existing value when changing other fields.
        if todo.assignee_agent_id.as_ref() != Some(&agent_id) {
            todo.assignee_is_explicit = true;
        }
        todo.assignee_agent_id = Some(agent_id);
    }
    let prev_primary_workspace = todo.workspace_ids.first().cloned();
    set_todo_workspace(todo, params.workspace_ids, params.temporary_workspace)?;
    let primary_workspace_changed = prev_primary_workspace != todo.workspace_ids.first().cloned();
    if let Some(mode) = params.checkout_mode {
        todo.checkout_mode = Some(mode);
    }
    if params.clear_base_branch.unwrap_or(false) {
        todo.base_branch = None;
    } else if let Some(branch) = params.base_branch {
        todo.base_branch = normalize_base_branch(Some(branch))?;
    } else if primary_workspace_changed {
        todo.base_branch = None;
    }
    if todo.temporary_workspace {
        todo.checkout_mode = None;
        todo.base_branch = None;
    } else if todo.checkout_mode == Some(SessionCheckoutMode::Local) {
        todo.base_branch = None;
    }
    if params.clear_needs_me.unwrap_or(false) {
        todo.needs_me_reason = None;
        if todo.status == TodoStatus::NeedsMe {
            todo.status = TodoStatus::InProgress;
        }
    } else if let Some(reason) = params.needs_me_reason {
        todo.needs_me_reason = Some(reason);
    }
    if let Some(progress) = params.progress {
        todo.progress = progress.clamp(0, 100);
    }
    if let Some(plan) = params.plan {
        todo.plan_session_id = None;
        todo.plan = plan;
        let total = todo.plan.len() as f32;
        let done = todo
            .plan
            .iter()
            .filter(|step| step.status == StepStatus::Done)
            .count() as f32;
        if total > 0.0 {
            todo.progress = ((done / total) * 100.0).round() as i32;
        }
    }
    if let Some(tags) = params.tags {
        todo.tags = tags;
    }
    todo.updated_at = Utc::now();
    Ok(())
}

pub fn triage(
    text: &str,
    groups: &[Group],
    workspaces: &[Workspace],
    default_group_id: Option<&str>,
) -> TriageSuggestion {
    let lower = text.to_lowercase();
    let rules: &[(&[&str], &str)] = &[
        (
            &[
                "推理", "tpot", "吞吐", "性能", "压测", "gpu", "算子", "kv cache",
            ],
            "推理优化",
        ),
        (
            &[
                "网关", "接口", "代码", "修复", "bug", "pr", "review", "部署",
            ],
            "工程",
        ),
        (
            &["告警", "on-call", "oncall", "故障", "日志", "排查"],
            "on-call",
        ),
        (&["文档", "周报", "回复", "调研", "总结"], "文档"),
    ];
    let mut matched_group = None;
    for (keywords, group_hint) in rules {
        if keywords.iter().any(|keyword| lower.contains(keyword)) {
            matched_group = groups.iter().find(|group| {
                group
                    .name
                    .to_lowercase()
                    .contains(&group_hint.to_lowercase())
                    || group.name.contains(group_hint)
            });
            if matched_group.is_some() {
                break;
            }
        }
    }
    let group_id = matched_group
        .map(|group| group.id.clone())
        .or_else(|| default_group_id.map(ToString::to_string));
    let workspace_hint = workspaces
        .iter()
        .find(|workspace| lower.contains(&workspace.name.to_lowercase()))
        .map(|workspace| format!("，建议在 {} 里做", workspace.name))
        .unwrap_or_default();
    let reason = match matched_group {
        Some(group) => format!("命中「{}」的关键词{}", group.name, workspace_hint),
        None => "没有命中规则，先交给默认组".to_string(),
    };
    let priority = if lower.contains("紧急") || lower.contains("今天") {
        Priority::High
    } else {
        Priority::Medium
    };
    TriageSuggestion {
        action: TriageAction::Todo,
        priority,
        quadrant: priority_to_quadrant(priority),
        group_id,
        agent_id: None,
        reply_draft: None,
        reason,
    }
}

pub async fn apply_inbox_action(store: &Store, params: InboxActionParams) -> Result<InboxItem> {
    // Read after acquiring the writer lock so a tick or a second conversion
    // cannot act on the same stale copy of the inbox item.
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    let mut item: InboxItem = Store::get_on(&mut *tx, "inbox", &params.id)
        .await?
        .ok_or_else(|| anyhow!("收件箱条目不存在：{}", params.id))?;
    item.archived |= item.status == InboxStatus::Archived;
    let awaiting_triage = matches!(
        item.status,
        InboxStatus::Unread | InboxStatus::Read | InboxStatus::Snoozed
    );
    match params.action.as_str() {
        "read" | "unread" => {
            if !awaiting_triage {
                return Ok(item);
            }
            item.status = if params.action == "read" {
                InboxStatus::Read
            } else {
                InboxStatus::Unread
            };
        }
        "unsnooze" => {
            if item.status != InboxStatus::Snoozed || item.archived {
                return Ok(item);
            }
            item.status = InboxStatus::Unread;
        }
        "archive" => {
            item.archived = true;
            if item.status == InboxStatus::Snoozed {
                item.status = InboxStatus::Read;
            }
        }
        "restore" => {
            // Older clients could archive a snoozed item with its timer unset.
            if item.archived && item.status == InboxStatus::Snoozed {
                item.status = InboxStatus::Read;
            }
            item.archived = false;
            if item.status == InboxStatus::Archived {
                item.status = if item.todo_id.is_some() {
                    InboxStatus::Converted
                } else {
                    InboxStatus::Read
                };
            }
        }
        "todo" if item.status == InboxStatus::Snoozed && item.todo_id.is_some() => {
            item.status = InboxStatus::Converted;
        }
        "todo" => {
            if item.todo_id.is_some() || item.status == InboxStatus::Converted {
                return Ok(item);
            }
            let mut todo = Todo::new(item.title.clone());
            todo.description = item.body.clone();
            todo.source = Some(item.source.clone());
            let priority = params
                .priority
                .unwrap_or_else(|| params.quadrant.map(quadrant_to_priority).unwrap_or(Priority::Medium));
            todo.priority = priority;
            todo.quadrant = priority_to_quadrant(priority);
            todo.group_id = params.group_id.or_else(|| {
                item.suggestion
                    .as_ref()
                    .and_then(|suggestion| suggestion.group_id.clone())
            });
            todo.workspace_ids = item.workspace_id.clone().into_iter().collect();
            todo.status = TodoStatus::Ready;
            Store::save_todo_on(&mut tx, &todo).await?;
            item.status = InboxStatus::Converted;
            item.todo_id = Some(todo.id);
        }
        "reply" => {
            item.status = InboxStatus::Replied;
        }
        "snooze" => {
            if item.archived || !awaiting_triage {
                return Ok(item);
            }
            item.snooze_until = Some(
                params
                    .snooze_until
                    .or(item.snooze_until)
                    .unwrap_or_else(|| Utc::now() + Duration::hours(1)),
            );
            item.status = InboxStatus::Snoozed;
        }
        other => return Err(anyhow!("未知的收件箱动作：{other}")),
    }
    if item.status != InboxStatus::Snoozed {
        item.snooze_until = None;
    }
    Store::save_inbox_on(&mut tx, &item).await?;
    tx.commit().await?;
    Ok(item)
}

pub async fn seed_demo(store: &Store) -> Result<()> {
    if store.count("todo").await? > 0 {
        return Ok(());
    }
    let settings = store.settings("").await?;
    let default_group = settings.default_group_id.clone();
    let default_agent = settings.default_agent_id.clone();
    let now = Utc::now();

    let mut tpot = Todo::new("Qwen3-235B 在 H20 上 TPOT 降 15%");
    tpot.description =
        "调研上游相关 PR，回移 FP8 KV cache 补丁并调整 chunked prefill，在 PPE 上做 A/B 压测。"
            .to_string();
    tpot.done_when =
        "PPE 压测 TPOT ≤ 42ms（基线 49ms），吞吐不下降；结论与数据写入飞书文档并回复原话题。"
            .to_string();
    tpot.status = TodoStatus::NeedsMe;
    tpot.priority = Priority::High;
    tpot.quadrant = Quadrant::NotUrgentImportant;
    tpot.group_id = default_group.clone();
    tpot.assignee_agent_id = default_agent.clone();
    tpot.source = Some(SourceRef {
        kind: SourceKind::Lark,
        label: "飞书 · 推理优化群 · 张三 @我".to_string(),
        url: None,
        external_id: Some("demo-lark-1".to_string()),
        detail: Some("张三：H20 上 TPOT 能不能再压一压？".to_string()),
    });
    tpot.tags = vec!["推理优化".to_string(), "mixinfer".to_string()];
    tpot.progress = 60;
    tpot.plan = vec![
        PlanStep {
            id: new_id(),
            title: "调研上游相关 PR / Issue".to_string(),
            status: StepStatus::Done,
            agent_id: default_agent.clone(),
            detail: Some("找到 3 个可回移 PR".to_string()),
            started_at: Some(now - Duration::minutes(42)),
            completed_at: Some(now - Duration::minutes(30)),
        },
        PlanStep {
            id: new_id(),
            title: "基线压测".to_string(),
            status: StepStatus::Done,
            agent_id: default_agent.clone(),
            detail: Some("TPOT 49.2ms / 吞吐 1830 tok/s".to_string()),
            started_at: Some(now - Duration::minutes(30)),
            completed_at: Some(now - Duration::minutes(4)),
        },
        PlanStep {
            id: new_id(),
            title: "回移 FP8 KV cache 补丁并调 chunked prefill".to_string(),
            status: StepStatus::Running,
            agent_id: default_agent.clone(),
            detail: Some("单测 41/43".to_string()),
            started_at: Some(now - Duration::minutes(18)),
            completed_at: None,
        },
        PlanStep {
            id: new_id(),
            title: "部署到 PPE 做 A/B".to_string(),
            status: StepStatus::Blocked,
            agent_id: default_agent.clone(),
            detail: Some("需要你批准：会占用 1 个 PPE 实例约 40 分钟".to_string()),
            started_at: None,
            completed_at: None,
        },
    ];
    tpot.needs_me_reason = Some("待批准：部署到 PPE 做 A/B".to_string());
    tpot.due_at = Some(now + Duration::days(4));
    store.save_todo(&tpot).await?;

    let mut gateway = Todo::new("修复网关把 429 误判成 5xx");
    gateway.description = "429 被统一错误处理吞掉，导致上游限流时客户端收到 500。".to_string();
    gateway.done_when = "补上 429 透传与单测，CI 通过。".to_string();
    gateway.status = TodoStatus::Ready;
    gateway.priority = Priority::Urgent;
    gateway.quadrant = Quadrant::UrgentImportant;
    gateway.group_id = default_group.clone();
    gateway.assignee_agent_id = default_agent.clone();
    gateway.source = Some(SourceRef {
        kind: SourceKind::Github,
        label: "GitHub #812".to_string(),
        url: Some("https://github.com/example/maas-cli/issues/812".to_string()),
        external_id: Some("812".to_string()),
        detail: None,
    });
    gateway.tags = vec!["MaaS 工程".to_string()];
    store.save_todo(&gateway).await?;

    let mut weekly = Todo::new("本周推理优化周报");
    weekly.status = TodoStatus::Unscheduled;
    weekly.priority = Priority::Low;
    weekly.quadrant = Quadrant::NotUrgentNotImportant;
    weekly.source = Some(SourceRef {
        kind: SourceKind::Schedule,
        label: "每周五 17:00".to_string(),
        url: None,
        external_id: None,
        detail: None,
    });
    store.save_todo(&weekly).await?;

    let mut inbox = InboxItem {
        id: new_id(),
        source: SourceRef {
            kind: SourceKind::Lark,
            label: "飞书 · 他人 @我".to_string(),
            url: None,
            external_id: Some("demo-inbox-1".to_string()),
            detail: None,
        },
        title: "回复 @王五：LiteLLM 路由超时怎么配".to_string(),
        body: "王五：我们这边 LiteLLM 到上游偶尔 30s 超时，你之前说的 retry 配置能贴一下吗？"
            .to_string(),
        sender: Some("王五".to_string()),
        received_at: now - Duration::minutes(24),
        status: InboxStatus::Unread,
        snooze_until: None,
        archived: false,
        suggestion: Some(TriageSuggestion {
            action: TriageAction::Reply,
            priority: Priority::Medium,
            quadrant: Quadrant::UrgentNotImportant,
            group_id: default_group.clone(),
            agent_id: default_agent.clone(),
            reply_draft: Some("可以，我整理一下 timeout / retry 的推荐配置发你。".to_string()),
            reason: "他人 @我，建议先回复；需要的话再转成 Todo".to_string(),
        }),
        todo_id: None,
        workspace_id: None,
    };
    store.save_inbox(&inbox).await?;

    inbox = InboxItem {
        id: new_id(),
        source: SourceRef {
            kind: SourceKind::Github,
            label: "GitHub · review requested".to_string(),
            url: Some("https://github.com/example/mixinfer/pull/4412".to_string()),
            external_id: Some("4412".to_string()),
            detail: None,
        },
        title: "Review PR #4412：FP8 KV cache".to_string(),
        body: "张三请你 review：这个 PR 把 KV cache 改成 FP8，附了 H20 上的精度对比。".to_string(),
        sender: Some("张三".to_string()),
        received_at: now - Duration::hours(2),
        status: InboxStatus::Unread,
        snooze_until: None,
        archived: false,
        suggestion: Some(TriageSuggestion {
            action: TriageAction::Todo,
            priority: Priority::High,
            quadrant: Quadrant::NotUrgentImportant,
            group_id: default_group.clone(),
            agent_id: default_agent.clone(),
            reply_draft: None,
            reason: "review 请求，建议转成 Todo 并安排时间".to_string(),
        }),
        todo_id: None,
        workspace_id: None,
    };
    store.save_inbox(&inbox).await?;

    Ok(())
}

pub async fn ensure_demo_agents(store: &Store) -> Result<()> {
    // Reserved for M3: templates create agents/groups from available runtimes.
    let _ = store;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Store;
    use agenta_protocol::{Effort, RuntimeKind};
    use serde_json::{json, Value};

    fn temp_dir(label: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!("agenta-{label}-{}", new_id()))
    }

    #[tokio::test]
    async fn onboarding_rejects_missing_directory_without_partial_state() {
        let dir = temp_dir("onboarding-invalid");
        let store = Store::open(&dir.join("agenta.db")).await.unwrap();
        let params = CompleteOnboardingParams {
            reasoning_effort: None,
            runtime: RuntimeKind::Fake,
            model: "fake-smart".to_string(),
            effort: Effort::Medium,
            working_dir: Some(dir.join("missing").to_string_lossy().to_string()),
            agent_name: Some("测试助手".to_string()),
        };
        let result = complete_onboarding(&store, &params, &dir.to_string_lossy()).await;
        assert!(result.is_err());
        assert_eq!(store.count("agent").await.unwrap(), 0);
        assert_eq!(store.count("group").await.unwrap(), 0);
        assert!(
            !store
                .settings(&dir.to_string_lossy())
                .await
                .unwrap()
                .onboarded
        );
        let _ = tokio::fs::remove_dir_all(&dir).await;
    }

    fn promotable_session(id: &str, status: SessionStatus, title: &str) -> Session {
        let mut session = recovery_session(id, "", status);
        session.todo_id = None;
        session.title = title.to_string();
        session.group_id = Some("group-1".to_string());
        session.event_count = 0;
        session
    }

    #[tokio::test]
    async fn promotes_a_standalone_session_into_a_todo() {
        let dir = temp_dir("promote-session");
        let store = Store::open(&dir.join("agenta.db")).await.unwrap();
        let session = promotable_session("promote-session", SessionStatus::WaitingInput, "独立会话");
        store.save_session(&session).await.unwrap();
        let mut event = SessionEvent::new(&session.id, 1, SessionEventKind::UserMessage)
            .text("帮我把这个会话变成 Todo");
        store.append_event(&mut event).await.unwrap();

        let todo = promote_session(&store, &session.id).await.unwrap();
        assert_eq!(todo.title, "独立会话");
        assert_eq!(todo.status, TodoStatus::InProgress);
        assert!(todo.description.contains("帮我把这个会话变成 Todo"));
        assert_eq!(todo.assignee_agent_id.as_deref(), Some("agent-1"));
        assert_eq!(todo.group_id.as_deref(), Some("group-1"));
        assert!(todo.tags.contains(&"会话升级".to_string()));

        let mut updated = store.get_session(&session.id).await.unwrap().unwrap();
        assert_eq!(updated.todo_id.as_deref(), Some(todo.id.as_str()));
        let again = promote_session(&store, &session.id).await.unwrap();
        assert_eq!(again.id, todo.id);
        updated.status = SessionStatus::Completed;
        store.save_session(&updated).await.unwrap();
        let repeated = promote_session(&store, &session.id).await.unwrap();
        assert_eq!(repeated.id, todo.id);
        assert_eq!(repeated.status, todo.status);

        let archived = promotable_session("promote-archived", SessionStatus::Archived, "归档");
        store.save_session(&archived).await.unwrap();
        assert!(promote_session(&store, &archived.id)
            .await
            .unwrap_err()
            .to_string()
            .contains("已归档"));
        assert_eq!(store.list_todos().await.unwrap().len(), 1);
        let _ = tokio::fs::remove_dir_all(&dir).await;
    }

    #[tokio::test]
    async fn promoting_sessions_picks_status_from_activity_and_user_input() {
        let dir = temp_dir("promote-status");
        let store = Store::open(&dir.join("agenta.db")).await.unwrap();
        let cases = [
            ("starting", SessionStatus::Starting, None, false, TodoStatus::InProgress),
            ("running", SessionStatus::Running, None, false, TodoStatus::InProgress),
            ("approval", SessionStatus::WaitingApproval, None, false, TodoStatus::InProgress),
            ("completed", SessionStatus::Completed, None, false, TodoStatus::InProgress),
            ("blank", SessionStatus::WaitingInput, None, false, TodoStatus::Ready),
            ("input", SessionStatus::WaitingInput, Some("已经开始对话"), false, TodoStatus::InProgress),
            ("outcome", SessionStatus::WaitingInput, None, true, TodoStatus::InProgress),
            ("failed", SessionStatus::Failed, Some("已经开始对话"), false, TodoStatus::Ready),
            ("interrupted", SessionStatus::Interrupted, Some("已经开始对话"), false, TodoStatus::Ready),
        ];
        for (id, status, message, completed, expected) in cases {
            let mut session = promotable_session(id, status, "状态会话");
            session.last_turn_outcome = completed.then_some(SessionTurnOutcome::Completed);
            store.save_session(&session).await.unwrap();
            if let Some(message) = message {
                let mut event = SessionEvent::new(&session.id, 0, SessionEventKind::UserMessage)
                    .text(message);
                store.append_event(&mut event).await.unwrap();
            } else if id == "blank" {
                let mut greeting = SessionEvent::new(&session.id, 0, SessionEventKind::AssistantMessage)
                    .text("你好");
                store.append_event(&mut greeting).await.unwrap();
            }
            let todo = promote_session(&store, &session.id).await.unwrap();
            assert_eq!(todo.status, expected, "{id}");
        }
        let _ = tokio::fs::remove_dir_all(&dir).await;
    }

    #[tokio::test]
    async fn promoting_titles_use_single_line_summaries_and_keep_full_context() {
        let dir = temp_dir("promote-titles");
        let store = Store::open(&dir.join("agenta.db")).await.unwrap();
        let long_title = "长".repeat(60);
        let long_message = "字".repeat(60);
        let long_summary = format!("{}…", "长".repeat(39));
        let message_summary = format!("{}…", "字".repeat(39));
        let cases = [
            ("long", long_title.as_str(), "继续处理任务", long_summary.clone(), true),
            ("same", long_title.as_str(), long_title.as_str(), long_summary, false),
            ("multiline", "第一行标题\n第二行标题", "继续处理任务", "第一行标题".to_string(), true),
            ("blank", "  ", long_message.as_str(), message_summary, false),
        ];
        for (id, title, message, expected_title, expect_original) in cases {
            let session = promotable_session(id, SessionStatus::WaitingInput, title);
            store.save_session(&session).await.unwrap();
            let mut event = SessionEvent::new(&session.id, 0, SessionEventKind::UserMessage)
                .text(message);
            store.append_event(&mut event).await.unwrap();

            let todo = promote_session(&store, &session.id).await.unwrap();
            assert_eq!(todo.title, expected_title, "{id}");
            assert!(todo.title.chars().count() <= 40, "{id}");
            assert!(!todo.title.contains('\n'), "{id}");
            assert!(todo.description.contains(message), "{id}");
            assert_eq!(todo.description.matches(message).count(), 1, "{id}");
            assert!(todo.description.contains("最后一条用户消息："), "{id}");
            assert_eq!(todo.description.contains("原始标题"), expect_original, "{id}");
            if expect_original {
                let original = title.trim();
                assert!(todo.description.contains(original), "{id}");
                assert_eq!(todo.description.matches(original).count(), 1, "{id}");
            }
        }
        let _ = tokio::fs::remove_dir_all(&dir).await;
    }

    #[tokio::test]
    async fn promoting_reads_only_the_latest_user_message() {
        let dir = temp_dir("promote-latest");
        let store = Store::open(&dir.join("agenta.db")).await.unwrap();
        let session = promotable_session("latest", SessionStatus::WaitingInput, "历史会话");
        store.save_session(&session).await.unwrap();
        for mut event in [
            SessionEvent::new(&session.id, 0, SessionEventKind::UserMessage).text("第一条消息"),
            SessionEvent::new(&session.id, 0, SessionEventKind::ToolOutputDelta)
                .text("x".repeat(200_000)),
            SessionEvent::new(&session.id, 0, SessionEventKind::UserMessage).text("最后一条消息"),
        ] {
            store.append_event(&mut event).await.unwrap();
        }
        let todo = promote_session(&store, &session.id).await.unwrap();
        assert!(todo.description.contains("最后一条消息"));
        assert!(!todo.description.contains("第一条消息"));

        let attached = promotable_session("attached", SessionStatus::WaitingInput, "附件会话");
        store.save_session(&attached).await.unwrap();
        let mut text = SessionEvent::new(&attached.id, 0, SessionEventKind::UserMessage)
            .text("第一条消息");
        store.append_event(&mut text).await.unwrap();
        let mut attachment = SessionEvent::new(&attached.id, 0, SessionEventKind::UserMessage);
        attachment.data = Some(json!({"attachments": [{"name": "a.png"}]}));
        store.append_event(&mut attachment).await.unwrap();
        let todo = promote_session(&store, &attached.id).await.unwrap();
        assert_eq!(todo.status, TodoStatus::InProgress);
        assert!(!todo.description.contains("第一条消息"));
        let _ = tokio::fs::remove_dir_all(&dir).await;
    }

    #[tokio::test]
    async fn converting_inbox_item_keeps_workspace_binding() {
        let dir = temp_dir("inbox-workspace");
        let store = Store::open(&dir.join("agenta.db")).await.unwrap();
        let item = InboxItem {
            id: "inbox-1".to_string(),
            source: SourceRef {
                kind: SourceKind::Github,
                label: "GitHub · acme/agenta".to_string(),
                url: None,
                external_id: Some("issue-1".to_string()),
                detail: None,
            },
            title: "Fix 429".to_string(),
            body: "details".to_string(),
            sender: None,
            received_at: Utc::now(),
            status: InboxStatus::Unread,
            snooze_until: None,
            archived: false,
            suggestion: None,
            todo_id: None,
            workspace_id: Some("workspace-1".to_string()),
        };
        store.save_inbox(&item).await.unwrap();
        let converted = apply_inbox_action(
            &store,
            InboxActionParams {
                id: item.id,
                action: "todo".to_string(),
                group_id: None,
                priority: None,
                quadrant: None,
                reply: None,
                snooze_until: None,
            },
        )
        .await
        .unwrap();
        let todo = store
            .get_todo(converted.todo_id.as_deref().unwrap())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(todo.workspace_ids, vec!["workspace-1"]);
        let _ = tokio::fs::remove_dir_all(&dir).await;
    }

    #[tokio::test]
    async fn reopening_a_done_todo_resets_progress() {
        let dir = temp_dir("reopen-todo");
        let store = Store::open(&dir.join("agenta.db")).await.unwrap();
        let mut todo = Todo::new("完成后再打开");
        todo.status = TodoStatus::Done;
        todo.progress = 100;
        todo.completed_at = Some(Utc::now());
        store.save_todo(&todo).await.unwrap();
        let updated = update_todo(
            &store,
            UpdateTodoParams {
                id: todo.id,
                status: Some(TodoStatus::InProgress),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(updated.progress, 0);
        assert!(updated.completed_at.is_none());
        let _ = tokio::fs::remove_dir_all(&dir).await;
    }

    #[tokio::test]
    async fn todo_completion_read_acknowledges_only_the_viewed_completion() {
        let dir = temp_dir("todo-completion-read");
        let path = dir.join("agenta.db");
        let store = Store::open(&path).await.unwrap();
        let todo = Todo::new("交付报告");
        store.save_todo(&todo).await.unwrap();
        let change_status = |status| UpdateTodoParams {
            id: todo.id.clone(),
            status: Some(status),
            ..Default::default()
        };

        let completed = update_todo(&store, change_status(TodoStatus::Done)).await.unwrap();
        assert!(completed.completion_unread);
        let first_completion = completed.completed_at.unwrap();
        store.pool().close().await;

        let store = Store::open(&path).await.unwrap();
        assert!(store.get_todo(&todo.id).await.unwrap().unwrap().completion_unread);
        let read = store.mark_todo_completion_read(&todo.id, first_completion).await.unwrap().unwrap();
        assert!(!read.completion_unread);
        assert_eq!(read.updated_at, completed.updated_at);

        let unchanged = update_todo(&store, change_status(TodoStatus::Done)).await.unwrap();
        assert_eq!(unchanged.completed_at, Some(first_completion));
        assert!(!unchanged.completion_unread);
        let reopened = update_todo(&store, change_status(TodoStatus::Ready)).await.unwrap();
        assert!(reopened.completed_at.is_none());
        assert!(!reopened.completion_unread);
        let completed_again = update_todo(&store, change_status(TodoStatus::Done)).await.unwrap();
        assert_ne!(completed_again.completed_at, Some(first_completion));
        assert!(store.mark_todo_completion_read(&todo.id, first_completion).await.unwrap().is_none());
        assert!(store.get_todo(&todo.id).await.unwrap().unwrap().completion_unread);

        store.pool().close().await;
        let _ = tokio::fs::remove_dir_all(&dir).await;
    }

    fn recovery_session(id: &str, todo_id: &str, status: SessionStatus) -> Session {
        let now = Utc::now();
        Session {
            native_artifact_origins: None,
            agent_name_snapshot: None,
            agent_color_snapshot: None,
            group_name_snapshot: None,
            id: id.to_string(),
            todo_id: Some(todo_id.to_string()),
            agent_id: "agent-1".to_string(),
            group_id: None,
            membership_id: None,
            workspace_id: None,
            worktree_path: None,
            branch: None,
            base_branch: None,
            runtime: RuntimeKind::Codex,
            model: "gpt-test".to_string(),
            effort: Effort::Medium,
            reasoning_effort: None,
            codex_options: None,
            acp_options: None,
            status,
            title: id.to_string(),
            native_session_id: Some(format!("native-{id}")),
            turn_id: None,
            pending_approval: None,
            unread: false,
            pending_async_question_ids: None,
            event_count: 2,
            created_at: now,
            updated_at: now,
            last_event_at: None,
            last_turn_at: None,
            last_turn_outcome: None,
            sidebar: None,
            codex_account_id: None,
            assignment: None,
            assignment_history: Vec::new(),
            default_approval_reviewer: Default::default(),
        }
    }

    #[tokio::test]
    async fn queued_turn_preserves_notice_persisted_during_runtime_setup() {
        use crate::session_decider::{SessionCommand, SessionDecider};
        use agenta_protocol::{SessionEvent, SessionEventKind};
        let dir = temp_dir("turn-setup-notice");
        let store = Store::open(&dir.join("agenta.db")).await.unwrap();
        let mut current = recovery_session("one", "todo", SessionStatus::WaitingInput);
        store.save_session(&current).await.unwrap();
        let mut queued = current.clone();
        let mut notice = SessionEvent::new("one", 0, SessionEventKind::Notice);
        store
            .save_session_with_event(&mut current, &mut notice)
            .await
            .unwrap();
        let effect = SessionDecider::admit(
            &mut queued,
            SessionCommand::StartOrSendTurn {
                at: Utc::now(),
                automatic: true,
            },
        )
        .unwrap();
        store
            .commit_turn(&mut queued, &effect, None, false, None)
            .await
            .unwrap();
        let saved = store.get_session("one").await.unwrap().unwrap();
        for session in [&queued, &saved] {
            assert_eq!(session.event_count, current.event_count);
            assert_eq!(session.last_event_at, Some(notice.created_at));
        }
    }

    #[tokio::test]
    async fn turn_intent_is_atomic_exclusive_and_cancel_safe() {
        use crate::session_decider::{SessionCommand, SessionDecider};
        use crate::session_outbox::Admission;
        let dir = temp_dir("turn-intents");
        let store = Store::open(&dir.join("agenta.db")).await.unwrap();
        let mut s = recovery_session("one", "todo", SessionStatus::WaitingInput);
        store.save_session(&s).await.unwrap();
        let effect = SessionDecider::admit(
            &mut s,
            SessionCommand::StartOrSendTurn {
                at: Utc::now(),
                automatic: false,
            },
        )
        .unwrap();
        sqlx::query(
            "CREATE TRIGGER reject_turn BEFORE INSERT ON event_queue
                     BEGIN SELECT RAISE(ABORT,'rejected'); END",
        )
        .execute(store.pool())
        .await
        .unwrap();
        assert!(store
            .commit_turn(&mut s, &effect, None, false, None)
            .await
            .is_err());
        assert_eq!(
            store.get_session("one").await.unwrap().unwrap().status,
            SessionStatus::WaitingInput
        );
        sqlx::query("DROP TRIGGER reject_turn")
            .execute(store.pool())
            .await
            .unwrap();
        let Admission::Committed(lease, _) = store
            .commit_turn(&mut s, &effect, None, false, None)
            .await
            .unwrap()
        else {
            panic!("first send should own the turn")
        };
        assert!(store
            .commit_turn(&mut s, &effect, None, false, None)
            .await
            .is_err());
        SessionDecider::apply(&mut s, SessionCommand::InterruptTurn).unwrap();
        store.save_session(&s).await.unwrap();
        let next = SessionDecider::admit(
            &mut s,
            SessionCommand::StartOrSendTurn {
                at: Utc::now(),
                automatic: false,
            },
        )
        .unwrap();
        let Admission::Committed(new_lease, _) = store
            .commit_turn(&mut s, &next, None, false, None)
            .await
            .unwrap()
        else {
            panic!("new send should own the turn")
        };
        assert!(store.consume_turn(lease).await.is_err());
        store.consume_turn(new_lease).await.unwrap();
    }

    #[test]
    fn delivery_matrix_is_scoped_to_the_original_session() {
        use crate::session_decider::{FollowupDeliveryKind::*, SessionCommand, SessionDecider};
        use SessionStatus::*;
        for runtime in [
            RuntimeKind::Codex,
            RuntimeKind::Dsh,
            RuntimeKind::Antigravity,
            RuntimeKind::Fake,
        ] {
            let caps = runtime.capabilities();
            for status in [
                WaitingInput,
                Starting,
                Running,
                WaitingApproval,
                Failed,
                Interrupted,
                Completed,
                Archived,
            ] {
                let mut s = recovery_session("s", "todo", status);
                s.runtime = runtime;
                for kind in [
                    UserResponse,
                    RestartFollowup,
                    ScheduledTimer,
                    MemberReply,
                    Background,
                ] {
                    for native in [false, true] {
                        s.native_session_id = native.then(|| "thread".into());
                        for live in [false, true] {
                            let eligible = match kind {
                                UserResponse | RestartFollowup => {
                                    matches!(status, WaitingInput | Failed | Interrupted)
                                }
                                ScheduledTimer => matches!(status, WaitingInput | Interrupted),
                                _ => status == WaitingInput,
                            };
                            let result = can_deliver_followup(&s, &caps, kind, live);
                            assert_eq!(
                                result.is_ok(),
                                eligible && (live || native || !caps.requires_native_session_id),
                                "{runtime:?}/{status:?}/{kind:?}"
                            );
                        }
                    }
                }
                let cmd = || SessionCommand::StartOrSendTurn {
                    at: Utc::now(),
                    automatic: false,
                };
                let accepted = SessionDecider::apply(&mut s, cmd()).is_ok();
                assert_eq!(
                    accepted,
                    matches!(status, WaitingInput | Failed | Interrupted | Completed)
                );
                if accepted {
                    assert!(SessionDecider::apply(&mut s, cmd()).is_err());
                }
                SessionDecider::apply(&mut s, SessionCommand::DetachOnTodoDelete(Utc::now()))
                    .unwrap();
                assert_eq!(s.status, Archived);
                assert!(s.todo_id.is_none());
            }
        }
        let s = recovery_session("s", "todo", Failed);
        let mut caps = s.runtime.capabilities();
        caps.resume_from_failed = false;
        assert!(can_deliver_followup(&s, &caps, UserResponse, false).is_err());
        assert!(can_deliver_followup(&s, &caps, UserResponse, true).is_ok());
    }

    #[tokio::test]
    async fn restart_expires_only_unresolved_native_interactions_once() {
        let dir = temp_dir("native-expiry");
        let store = Store::open(&dir.join("agenta.db")).await.unwrap();
        let mut s = recovery_session("s", "todo", SessionStatus::WaitingApproval);
        s.turn_id = Some("turn".into());
        for (kind, data) in [
            (
                SessionEventKind::ApprovalRequested,
                serde_json::json!({"id":"a"}),
            ),
            (
                SessionEventKind::QuestionRequested,
                serde_json::json!({"requestId":"q"}),
            ),
            (
                SessionEventKind::QuestionRequested,
                serde_json::json!({"requestId":"answered"}),
            ),
            (
                SessionEventKind::QuestionResolved,
                serde_json::json!({"requestId":"answered"}),
            ),
            (
                SessionEventKind::QuestionRequested,
                serde_json::json!({"requestId":"keep","delivery":"prompt"}),
            ),
        ] {
            let mut event = SessionEvent::new("s", 0, kind).data(data);
            store
                .save_session_with_event(&mut s, &mut event)
                .await
                .unwrap();
        }
        assert_eq!(recover_active_sessions(&store).await.unwrap(), 1);
        assert_eq!(recover_active_sessions(&store).await.unwrap(), 0);
        let expired: Vec<_> = store
            .list_events("s", None)
            .await
            .unwrap()
            .into_iter()
            .filter_map(|e| e.data)
            .filter(|d| d["interaction"]["outcome"] == "expired")
            .map(|d| d["interaction"]["id"].clone())
            .collect();
        assert_eq!(expired, vec!["q", "a"]);
        store.pool().close().await;
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn restart_recomputes_stale_rpc_question_hold_on_todo() {
        for (index, (title, stale_reason)) in [
            (None, "等待你的回答"),
            (Some("Choose layout?"), "待回答：Choose layout?"),
        ]
        .into_iter()
        .enumerate()
        {
            let dir = temp_dir(&format!("restart-rpc-question-{index}"));
            let store = Store::open(&dir.join("agenta.db")).await.unwrap();
            let mut todo = Todo::new("RPC question");
            todo.status = TodoStatus::NeedsMe;
            todo.needs_me_reason = Some(stale_reason.to_string());
            store.save_todo(&todo).await.unwrap();
            let id = format!("rpc-{index}");
            let mut session = recovery_session(&id, &todo.id, SessionStatus::Running);
            session.turn_id = Some("turn".into());
            store.save_session(&session).await.unwrap();
            let mut start = SessionEvent::new(&id, 0, SessionEventKind::TurnStarted);
            start.data = Some(json!({"turn": {"id": "turn"}}));
            store.append_event(&mut start).await.unwrap();
            let mut question = SessionEvent::new(&id, 0, SessionEventKind::QuestionRequested)
                .data(json!({
                    "requestId": "rpc-q",
                    "blocking": true,
                    "delivery": "rpc",
                    "questions": [{"id": "q1", "question": "Choose layout?"}],
                }));
            if let Some(title) = title {
                question.title = Some(title.to_string());
            }
            store.append_event(&mut question).await.unwrap();

            assert_eq!(recover_active_sessions(&store).await.unwrap(), 1);
            let events = store.list_events(&id, None).await.unwrap();
            assert_eq!(
                events
                    .iter()
                    .filter(|event| {
                        event.kind == SessionEventKind::QuestionResolved
                            && event.data.as_ref().is_some_and(|data| {
                                data["requestId"] == "rpc-q" && data["outcome"] == "expired"
                            })
                    })
                    .count(),
                1,
                "{stale_reason}"
            );
            let saved = store.get_todo(&todo.id).await.unwrap().unwrap();
            assert_eq!(saved.status, TodoStatus::NeedsMe, "{stale_reason}");
            assert_eq!(
                saved.needs_me_reason.as_deref(),
                Some(RESTART_NEEDS_ME_REASON),
                "{stale_reason}"
            );
            let _ = tokio::fs::remove_dir_all(&dir).await;
        }
    }

    #[tokio::test]
    async fn restart_rpc_expiry_keeps_durable_async_questions_and_prompt_holds() {
        for (index, (delivery, blocking, title, expected_reason)) in [
            ("steer_or_message", false, "Async color?", "待回答：Async color?"),
            ("prompt", true, "Prompt layout?", "待回答：Prompt layout?"),
        ]
        .into_iter()
        .enumerate()
        {
            let dir = temp_dir(&format!("restart-rpc-durable-{index}"));
            let store = Store::open(&dir.join("agenta.db")).await.unwrap();
            let mut todo = Todo::new("RPC and durable question");
            todo.status = TodoStatus::NeedsMe;
            todo.needs_me_reason = Some("待回答：Stale RPC?".into());
            store.save_todo(&todo).await.unwrap();
            let id = format!("durable-{index}");
            let mut session = recovery_session(&id, &todo.id, SessionStatus::Running);
            session.turn_id = Some("turn".into());
            store.save_session(&session).await.unwrap();
            let mut start = SessionEvent::new(&id, 0, SessionEventKind::TurnStarted);
            start.data = Some(json!({"turn": {"id": "turn"}}));
            store.append_event(&mut start).await.unwrap();
            let mut rpc = SessionEvent::new(&id, 0, SessionEventKind::QuestionRequested)
                .data(json!({
                    "requestId": "rpc-q",
                    "blocking": true,
                    "delivery": "rpc",
                    "questions": [{"id": "q1", "question": "Stale RPC?"}],
                }));
            rpc.title = Some("Stale RPC?".into());
            store.append_event(&mut rpc).await.unwrap();
            let mut durable = SessionEvent::new(&id, 0, SessionEventKind::QuestionRequested)
                .title(title)
                .data(json!({
                    "requestId": "durable-q",
                    "blocking": blocking,
                    "delivery": delivery,
                    "questions": [{"id": "q1", "question": title}],
                }));
            store.append_event(&mut durable).await.unwrap();

            assert_eq!(recover_active_sessions(&store).await.unwrap(), 1);
            let events = store.list_events(&id, None).await.unwrap();
            let resolved = |request_id: &str| {
                events
                    .iter()
                    .filter(|event| {
                        event.kind == SessionEventKind::QuestionResolved
                            && event
                                .data
                                .as_ref()
                                .is_some_and(|data| data["requestId"] == request_id)
                    })
                    .count()
            };
            assert_eq!(resolved("rpc-q"), 1, "{delivery}");
            assert_eq!(resolved("durable-q"), 0, "{delivery}");
            let saved = store.get_todo(&todo.id).await.unwrap().unwrap();
            assert_eq!(saved.status, TodoStatus::NeedsMe, "{delivery}");
            assert_eq!(
                saved.needs_me_reason.as_deref(),
                Some(expected_reason),
                "{delivery}"
            );
            let _ = tokio::fs::remove_dir_all(&dir).await;
        }
    }

    #[tokio::test]
    async fn recovers_only_mid_flight_sessions_and_keeps_native_ids() {
        let dir = temp_dir("recover-sessions");
        let store = Store::open(&dir.join("agenta.db")).await.unwrap();
        let mut todo = Todo::new("恢复中的 Todo");
        todo.id = "todo-1".to_string();
        todo.status = TodoStatus::InProgress;
        store.save_todo(&todo).await.unwrap();
        let mut active = recovery_session("active", &todo.id, SessionStatus::Running);
        active.turn_id = Some("active-turn".to_string());
        store.save_session(&active).await.unwrap();
        store
            .save_session(&recovery_session(
                "idle",
                &todo.id,
                SessionStatus::WaitingInput,
            ))
            .await
            .unwrap();

        assert_eq!(recover_active_sessions(&store).await.unwrap(), 1);

        let active = store.get_session("active").await.unwrap().unwrap();
        assert_eq!(active.status, SessionStatus::Interrupted);
        assert!(active.unread);
        assert_eq!(active.native_session_id.as_deref(), Some("native-active"));
        assert!(active.turn_id.is_none());
        assert_eq!(active.event_count, 3);
        let events = store.list_events("active", None).await.unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].kind, SessionEventKind::Notice);
        assert_eq!(events[0].data.as_ref().unwrap()["turnId"], "active-turn");
        assert_eq!(
            events[0].data.as_ref().unwrap()["interruption"],
            "daemonRestart"
        );
        assert!(events[0]
            .text
            .as_deref()
            .unwrap()
            .contains("后台服务已重启"));
        assert_eq!(
            events[0].data.as_ref().unwrap()["previousTurnOutcome"],
            "unknown"
        );
        assert!(!events[0].text.as_deref().unwrap().contains("agentad"));
        let todo = store.get_todo("todo-1").await.unwrap().unwrap();
        assert_eq!(todo.status, TodoStatus::NeedsMe);
        assert_eq!(
            todo.needs_me_reason.as_deref(),
            Some(RESTART_NEEDS_ME_REASON)
        );

        let idle = store.get_session("idle").await.unwrap().unwrap();
        assert_eq!(idle.status, SessionStatus::WaitingInput);
        assert!(!idle.unread);
        assert_eq!(idle.event_count, 2);
        assert!(store.list_events("idle", None).await.unwrap().is_empty());
        let _ = tokio::fs::remove_dir_all(&dir).await;
    }

    #[tokio::test]
    async fn restart_keeps_delegation_assignment_and_durable_handoff() {
        let dir = temp_dir("restart-delegation");
        let store = Store::open(&dir.join("agenta.db")).await.unwrap();
        let mut todo = Todo::new("查验发布结果");
        todo.parent_id = Some("parent".into());
        todo.assignee_agent_id = Some("agent-1".into());
        todo.assignee_is_explicit = true;
        todo.status = TodoStatus::NeedsMe;
        todo.needs_me_reason = Some("等待审批".into());
        store.save_todo(&todo).await.unwrap();
        for (id, status) in [
            ("working", SessionStatus::WaitingApproval),
            ("asking", SessionStatus::WaitingInput),
        ] {
            store
                .save_session(&recovery_session(id, &todo.id, status))
                .await
                .unwrap();
        }
        let (question, _) = crate::actions::request(
            &store,
            "asking",
            Some(&todo.id),
            "确认范围",
            "是否包含灰度环境？",
            &agenta_protocol::ApprovalAction::AskUser,
            Utc::now(),
        )
        .await
        .unwrap();
        assert_eq!(recover_active_sessions(&store).await.unwrap(), 1);
        let saved = store.get_todo(&todo.id).await.unwrap().unwrap();
        assert!(saved.assignee_is_explicit);
        assert_eq!(saved.assignee_agent_id, todo.assignee_agent_id);
        assert_eq!(saved.status, TodoStatus::NeedsMe);
        assert_eq!(
            saved.needs_me_reason,
            Some(crate::actions::pending_reason(&question))
        );
        assert_eq!(recover_active_sessions(&store).await.unwrap(), 0);
        let _ = tokio::fs::remove_dir_all(&dir).await;
    }

    #[tokio::test]
    async fn restart_requires_a_final_answer_at_the_tail_of_the_active_codex_turn() {
        use SessionEventKind::*;
        let dir = temp_dir("restart-answered");
        let store = Store::open(&dir.join("agenta.db")).await.unwrap();
        for (case, later) in [
            ("usage", Some(Status)),
            ("sync", Some(Notice)),
            ("late", Some(AssistantMessage)),
            ("command", Some(ToolStarted)),
            ("tool", Some(ToolCompleted)),
            ("edit", Some(FileChange)),
            ("edit-start", Some(Status)),
            ("error", Some(Error)),
            ("steer", Some(UserMessage)),
            ("stream", Some(AssistantDelta)),
            ("next", Some(TurnStarted)),
            ("failed", Some(TurnCompleted)),
            ("cancelled", Some(TurnCompleted)),
            ("commentary", None),
            ("partial_answer", None),
            ("missing", None),
            ("empty", None),
            ("other-turn", None),
            ("other-thread", None),
            ("async", None),
            ("approval", None),
            ("question", None),
            ("stop", None),
            ("antigravity", None),
            ("dsh", None),
            ("starting", None),
        ] {
            let mut todo = Todo::new("Review");
            todo.status = TodoStatus::InProgress;
            store.save_todo(&todo).await.unwrap();
            let mut session = recovery_session(case, &todo.id, SessionStatus::Running);
            session.turn_id = Some("turn".into());
            match case {
                "starting" => {
                    session.status = SessionStatus::Starting;
                    session.turn_id = None;
                }
                "approval" => session.status = SessionStatus::WaitingApproval,
                "antigravity" => session.runtime = RuntimeKind::Antigravity,
                "dsh" => session.runtime = RuntimeKind::Dsh,
                _ => {}
            }
            store.save_session(&session).await.unwrap();
            let mut start = SessionEvent::new(case, 0, TurnStarted);
            start.data =
                Some(json!({"turn": {"id": "turn"}, "threadId": session.native_session_id}));
            store.append_event(&mut start).await.unwrap();
            if matches!(case, "question" | "stop") {
                let mut block = SessionEvent::new(
                    case,
                    0,
                    if case == "stop" {
                        Notice
                    } else {
                        QuestionRequested
                    },
                );
                block.data = Some(
                    json!({"turnId": "turn", "requestId": "q", "stopRequested": case == "stop"}),
                );
                store.append_event(&mut block).await.unwrap();
            }
            let mut answer = SessionEvent::new(case, 0, AssistantMessage)
                .text(if case == "empty" { "  \n " } else { "Done" });
            let mut data = json!({"turnId": "turn", "phase": "final_answer", "threadId": session.native_session_id});
            match case {
                "partial_answer" | "commentary" => data["phase"] = json!(case),
                "missing" => data = json!({"itemId": "old"}),
                "async" => data["delivery"] = json!("async"),
                "other-turn" => data["turnId"] = json!("earlier"),
                "other-thread" => data["threadId"] = json!("child"),
                _ => {}
            }
            answer.data = Some(data);
            store.append_event(&mut answer).await.unwrap();
            if let Some(kind) = later {
                let mut event = SessionEvent::new(case, 0, kind);
                event.data = Some(match case {
                    "usage" => json!({"composer": {"contextUsage": {}}}),
                    "sync" => json!({"groupContextSync": {"groupId": "group"}}),
                    "late" => json!({"turnId": "older", "phase": "commentary"}),
                    "edit-start" => json!({"itemStarted": "fileChange"}),
                    "failed" | "cancelled" => {
                        event.status = Some(case.into());
                        json!({"turn": {"id": "turn"}})
                    }
                    _ => json!({}),
                });
                store.append_event(&mut event).await.unwrap();
            }
            assert_eq!(recover_active_sessions(&store).await.unwrap(), 1);
            let saved = store.get_session(case).await.unwrap().unwrap();
            let expected = match case {
                "usage" | "starting" | "sync" | "late" => SessionStatus::WaitingInput,
                "failed" => SessionStatus::Failed,
                _ => SessionStatus::Interrupted,
            };
            assert_eq!(saved.status, expected, "{case}");
            if expected == SessionStatus::WaitingInput {
                assert!(restart_candidate_seq(&store, &saved)
                    .await
                    .unwrap()
                    .is_none());
                assert_eq!(
                    store.get_todo(&todo.id).await.unwrap().unwrap().status,
                    TodoStatus::InProgress
                );
            }
        }
        let _ = tokio::fs::remove_dir_all(&dir).await;
    }

    #[tokio::test]
    async fn restart_reconciles_only_a_terminal_event_for_the_saved_turn() {
        let dir = temp_dir("restart-terminal-turn");
        let store = Store::open(&dir.join("agenta.db")).await.unwrap();
        for (id, matching_turn) in [("confirmed", true), ("different", false)] {
            let mut todo = Todo::new("Unfinished Todo");
            todo.status = TodoStatus::InProgress;
            store.save_todo(&todo).await.unwrap();
            let mut session = recovery_session(id, &todo.id, SessionStatus::Running);
            session.turn_id = Some("active-turn".into());
            store.save_session(&session).await.unwrap();

            // Simulate the provider event committing before the session snapshot.
            let mut end = SessionEvent::new(id, 0, SessionEventKind::TurnCompleted);
            end.status = Some("end_turn".into());
            let end_id = if matching_turn {
                "active-turn"
            } else {
                "previous-turn"
            };
            end.data = Some(serde_json::json!({"turn": {"id": end_id}}));
            store.append_event(&mut end).await.unwrap();
            let mut output = SessionEvent::new(id, 0, SessionEventKind::AssistantMessage)
                .text("All work complete");
            store.append_event(&mut output).await.unwrap();
        }
        assert_eq!(recover_active_sessions(&store).await.unwrap(), 2);
        let complete = store.get_session("confirmed").await.unwrap().unwrap();
        assert_eq!(complete.status, SessionStatus::WaitingInput);
        let todo = store
            .get_todo(complete.todo_id.as_deref().unwrap())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(todo.status, TodoStatus::InProgress);
        let notice = store
            .get_session_event("confirmed", 3)
            .await
            .unwrap()
            .unwrap();
        let data = notice.data.unwrap();
        assert_eq!(data["previousTurnOutcome"], "completed");
        assert_eq!(data["previousTurnEndSeq"], 1);
        let notice = store
            .get_session_event("different", 3)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(notice.data.unwrap()["previousTurnOutcome"], "unknown");
        let candidates = auto_resumable_restart_sessions(&store).await.unwrap();
        assert_eq!(candidates.len(), 1);
        assert_eq!(candidates[0].0.id, "different");
        let _ = tokio::fs::remove_dir_all(&dir).await;
    }

    #[tokio::test]
    async fn restart_ignores_an_earlier_completion_for_a_reused_acp_turn_id() {
        let dir = temp_dir("restart-acp-turn");
        let store = Store::open(&dir.join("agenta.db")).await.unwrap();
        for (id, runtime) in [
            ("started", RuntimeKind::Dsh),
            ("queued", RuntimeKind::Antigravity),
            ("finished", RuntimeKind::Dsh),
            ("question", RuntimeKind::Antigravity),
        ] {
            let mut session = recovery_session(id, "", SessionStatus::Running);
            session.todo_id = None;
            session.runtime = runtime;
            session.turn_id = Some("acp-3".into());
            store.save_session(&session).await.unwrap();
            let mut end = SessionEvent::new(id, 0, SessionEventKind::TurnCompleted)
                .data(json!({"turn": {"id": "acp-3"}}));
            end.status = Some("end_turn".into());
            store.append_event(&mut end).await.unwrap();
            let mut start = if id == "queued" {
                let mut running = SessionEvent::new(id, 0, SessionEventKind::Status)
                    .data(json!({"turnId": "acp-3"}));
                running.status = Some("running".into());
                running
            } else {
                SessionEvent::new(id, 0, SessionEventKind::TurnStarted)
                    .data(json!({"turn": {"id": "acp-3"}}))
            };
            store.append_event(&mut start).await.unwrap();
            if id == "question" {
                let mut waiting = SessionEvent::new(id, 0, SessionEventKind::TurnCompleted)
                    .data(json!({"turn": {"id": "acp-3"}, "waitingQuestion": true}))
                    .status("end_turn");
                store.append_event(&mut waiting).await.unwrap();
            }
            if id == "finished" {
                let mut failure = SessionEvent::new(id, 0, SessionEventKind::TurnCompleted)
                    .data(json!({"turn": {"id": "acp-3"}}));
                failure.status = Some("failed".into());
                store.append_event(&mut failure).await.unwrap();
            }
        }
        assert_eq!(recover_active_sessions(&store).await.unwrap(), 4);
        let waiting = store.get_session("question").await.unwrap().unwrap();
        assert_eq!(waiting.status, SessionStatus::WaitingInput);
        assert!(waiting.last_turn_outcome.is_none() && waiting.unread);
        let notice = store
            .get_session_event("question", 4)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            notice.data.unwrap()["previousTurnOutcome"],
            "waiting_question"
        );
        let finished = store.get_session("finished").await.unwrap().unwrap();
        assert_eq!(finished.status, SessionStatus::Failed);
        assert_eq!(finished.last_turn_outcome, Some(SessionTurnOutcome::Failed));
        for id in ["started", "queued"] {
            let saved = store.get_session(id).await.unwrap().unwrap();
            assert_eq!(saved.status, SessionStatus::Interrupted);
            assert_eq!(saved.last_turn_outcome, None);
            let notice = store.get_session_event(id, 3).await.unwrap().unwrap();
            let data = notice.data.unwrap();
            assert_eq!(data["previousTurnOutcome"], "unknown");
            assert!(data["previousTurnEndSeq"].is_null());
        }
        let _ = tokio::fs::remove_dir_all(&dir).await;
    }

    async fn save_running_codex(store: &Store, id: &str) -> Session {
        let mut session = recovery_session(id, "", SessionStatus::Running);
        session.todo_id = None;
        session.turn_id = Some("active-turn".into());
        store.save_session(&session).await.unwrap();
        append_recovery_event(
            store,
            id,
            SessionEventKind::TurnStarted,
            json!({"turn": {"id": "active-turn"}}),
        )
        .await;
        session
    }

    async fn append_recovery_event(store: &Store, id: &str, kind: SessionEventKind, data: Value) {
        let mut event = SessionEvent::new(id, 0, kind).data(data);
        store.append_event(&mut event).await.unwrap();
    }

    #[tokio::test]
    async fn restart_continuation_respects_the_exact_turn_and_user_stop() {
        use SessionEventKind::{Error, Notice, TurnCompleted, TurnStarted};

        let dir = temp_dir("restart-continue-turn");
        let store = Store::open(&dir.join("agenta.db")).await.unwrap();
        let cases = [
            ("unfinished", vec![], true),
            (
                "settled",
                vec![(TurnCompleted, json!({"turnId": "active-turn"}))],
                false,
            ),
            (
                "previous-turn-settled",
                vec![(TurnCompleted, json!({"turnId": "older"}))],
                true,
            ),
            (
                "new-turn-started",
                vec![(TurnStarted, json!({"turnId": "newer"}))],
                false,
            ),
            (
                "stop-requested",
                vec![(
                    Notice,
                    json!({"turnId": "active-turn", "interruptRequested": true}),
                )],
                false,
            ),
            (
                "previous-turn-stop",
                vec![(Notice, json!({"turnId": "older", "stopRequested": true}))],
                true,
            ),
            (
                "provider-rejected-stop",
                vec![
                    (
                        Notice,
                        json!({"turnId": "active-turn", "interruptRequested": true}),
                    ),
                    (
                        Error,
                        json!({"turnId": "active-turn", "interruptRequested": false}),
                    ),
                ],
                true,
            ),
            (
                "explicit-stop-outlives-provider-rejection",
                vec![
                    (
                        Notice,
                        json!({"turnId": "active-turn", "stopRequested": true}),
                    ),
                    (
                        Error,
                        json!({"turnId": "active-turn", "interruptRequested": false}),
                    ),
                ],
                false,
            ),
        ];
        for (id, events, expected) in cases {
            save_running_codex(&store, id).await;
            for (kind, data) in events {
                append_recovery_event(&store, id, kind, data).await;
            }
            assert_eq!(recover_active_sessions(&store).await.unwrap(), 1);
            let session = store.get_session(id).await.unwrap().unwrap();
            if id == "settled" {
                assert!(restart_candidate_seq(&store, &session)
                    .await
                    .unwrap()
                    .is_none());
                continue;
            }
            let seq = restart_candidate_seq(&store, &session)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(
                restart_can_auto_continue(&store, &session, seq)
                    .await
                    .unwrap(),
                expected,
                "{id}"
            );
        }
        let _ = tokio::fs::remove_dir_all(&dir).await;
    }

    #[tokio::test]
    async fn restart_continuation_waits_for_unresolved_interactions() {
        use SessionEventKind::{
            ApprovalRequested, ApprovalResolved, QuestionRequested, QuestionResolved,
        };

        let dir = temp_dir("restart-continue-interactions");
        let store = Store::open(&dir.join("agenta.db")).await.unwrap();
        let question =
            json!({"turnId": "active-turn", "requestId": "q", "questions": [{"secret": true}]});
        let approval = json!({"id": "a"});
        let cases = [
            ("secret", vec![(QuestionRequested, question.clone())], false),
            (
                "cancelled-on-disconnect",
                vec![
                    (QuestionRequested, question.clone()),
                    (QuestionResolved, json!({"requestId": "q", "outcome": "cancelled"})),
                ],
                false,
            ),
            (
                "unrelated-answer",
                vec![
                    (QuestionRequested, question.clone()),
                    (QuestionResolved, json!({"requestId": "other"})),
                ],
                false,
            ),
            (
                "answered",
                vec![
                    (QuestionRequested, question),
                    (
                        QuestionResolved,
                        json!({"requestId": "q", "outcome": "answered"}),
                    ),
                ],
                true,
            ),
            (
                "approval",
                vec![(ApprovalRequested, approval.clone())],
                false,
            ),
            (
                "approved",
                vec![
                    (ApprovalRequested, approval),
                    (ApprovalResolved, json!({"approvalId": "a"})),
                ],
                true,
            ),
            ("app-ask-user", vec![], false),
            ("app-ask-user-answered", vec![], false),
            ("app-todo-complete", vec![], true),
        ];
        for (id, events, expected) in cases {
            let mut session = save_running_codex(&store, id).await;
            for (kind, data) in events {
                append_recovery_event(&store, id, kind, data).await;
            }
            if id.starts_with("app-ask-user") || id == "app-todo-complete" {
                let todo = Todo::new(if id == "app-todo-complete" {
                    "Review submitted delivery"
                } else {
                    "Choose an option"
                });
                store.save_todo(&todo).await.unwrap();
                session.todo_id = Some(todo.id.clone());
                store.save_session(&session).await.unwrap();
                let (title, detail, kind) = if id == "app-todo-complete" {
                    (
                        "Submit completion",
                        "Model download verified",
                        agenta_protocol::ApprovalAction::TodoComplete,
                    )
                } else {
                    (
                        "Ask user",
                        "Which option should I use?",
                        agenta_protocol::ApprovalAction::AskUser,
                    )
                };
                let (action, _) = crate::actions::request(
                    &store,
                    id,
                    Some(&todo.id),
                    title,
                    detail,
                    &kind,
                    Utc::now(),
                )
                .await
                .unwrap();
                if id == "app-ask-user-answered" {
                    crate::actions::resolve(
                        &store,
                        agenta_protocol::ResolveActionParams {
                            id: action.id,
                            decision: "answer".to_owned(),
                            feedback: Some("Use the first option".to_owned()),
                            review_version: None,
                        },
                        Utc::now(),
                    )
                    .await
                    .unwrap();
                }
            }
            assert_eq!(recover_active_sessions(&store).await.unwrap(), 1);
            let session = store.get_session(id).await.unwrap().unwrap();
            let candidate = restart_candidate_seq(&store, &session).await.unwrap();
            // Recovery expires abandoned process-bound RPCs before deciding
            // whether a restart turn is safe. Never auto-answer one.
            if matches!(id, "secret" | "unrelated-answer" | "approval") {
                assert_eq!(candidate, None, "{id}");
                continue;
            }
            if id == "app-ask-user-answered" {
                assert_eq!(candidate, None, "the scheduler owns the queued answer");
                continue;
            }
            assert_eq!(
                restart_can_auto_continue(&store, &session, candidate.unwrap())
                    .await
                    .unwrap(),
                expected,
                "{id}"
            );
        }

        let mut session = save_running_codex(&store, "snapshot-approval").await;
        session.pending_approval = Some(Box::new(agenta_protocol::ApprovalRequest {
            id: "approval".into(),
            session_id: session.id.clone(),
            kind: agenta_protocol::ApprovalKind::Command,
            title: "Approve command".into(),
            detail: String::new(),
            command: None,
            cwd: None,
            options: Vec::new(),
            elicitation: None,
            created_at: Utc::now(),
        }));
        store.save_session(&session).await.unwrap();
        assert_eq!(recover_active_sessions(&store).await.unwrap(), 1);
        let session = store.get_session(&session.id).await.unwrap().unwrap();
        assert!(session.pending_approval.is_none());
        assert!(restart_candidate_seq(&store, &session)
            .await
            .unwrap()
            .is_none());
        let events = store.list_events(&session.id, None).await.unwrap();
        assert_eq!(
            events.last().unwrap().data.as_ref().unwrap()["wasWaitingApproval"],
            true
        );
        let _ = tokio::fs::remove_dir_all(&dir).await;
    }

    async fn start_test_continuation(store: &Store, session: &mut Session, restart_seq: i64) {
        session.status = SessionStatus::Starting;
        session.turn_id = None;
        let mut attempt = SessionEvent::new(&session.id, 0, SessionEventKind::Notice).data(json!({
            "restartRecovery": {"phase": "continuing", "restartSeq": restart_seq}
        }));
        store
            .save_session_with_event(session, &mut attempt)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn restart_and_network_recovery_count_failed_continuations_together() {
        use SessionEventKind::{Notice, TurnCompleted, TurnStarted, UserMessage};
        let dir = temp_dir("network-continuation-limit");
        let store = Store::open(&dir.join("agenta.db")).await.unwrap();
        let id = "stream";
        save_running_codex(&store, id).await;
        append_recovery_event(&store, id, UserMessage, json!({})).await;
        for attempt in 1..=4 {
            let turn = format!("stream-{attempt}");
            append_recovery_event(&store, id, TurnStarted, json!({"turn": {"id": turn}})).await;
            let mut failed = SessionEvent::new(id, 0, TurnCompleted).status("failed");
            failed.data = Some(json!({"turn": {"id": turn, "status":"failed"}}));
            store.append_event(&mut failed).await.unwrap();
            assert_eq!(
                next_continuation_attempt(&store, id, &turn, failed.seq).await.unwrap(),
                (attempt <= 3).then_some(attempt)
            );
            if attempt <= 3 {
                let field = if attempt == 2 { "restartRecovery" } else { "networkRecovery" };
                append_recovery_event(&store, id, Notice, json!({(field): {"phase":"continuing"}})).await;
            }
        }
        append_recovery_event(&store, id, UserMessage, json!({})).await;
        append_recovery_event(&store, id, TurnStarted, json!({"turnId": "new-task"})).await;
        assert_eq!(next_continuation_attempt(&store, id, "new-task", i64::MAX).await.unwrap(), Some(1));
        let _ = tokio::fs::remove_dir_all(&dir).await;
    }

    #[tokio::test]
    async fn late_completions_do_not_reset_the_network_continuation_budget() {
        use SessionEventKind::{Notice, TurnCompleted, TurnStarted};

        let dir = temp_dir("network-late-completion");
        let store = Store::open(&dir.join("agenta.db")).await.unwrap();
        let id = "stream";
        save_running_codex(&store, id).await;
        let completion = |turn: &str, status: &str| {
            SessionEvent::new(id, 0, TurnCompleted)
                .status(status)
                .data(json!({"turn": {"id": turn, "status": status}}))
        };
        store
            .append_event(&mut completion("active-turn", "failed"))
            .await
            .unwrap();

        for (turn, late, expected) in [
            ("retry-1", Some("active-turn"), Some(2)),
            ("retry-2", None, Some(3)),
            ("retry-3", Some("retry-1"), None),
        ] {
            append_recovery_event(
                &store,
                id,
                Notice,
                json!({"networkRecovery": {"phase": "continuing"}}),
            )
            .await;
            append_recovery_event(&store, id, TurnStarted, json!({"turnId": turn})).await;
            if let Some(older) = late {
                store
                    .append_event(&mut completion(older, "completed"))
                    .await
                    .unwrap();
            }
            let failed_seq = store
                .append_event(&mut completion(turn, "failed"))
                .await
                .unwrap();
            assert_eq!(
                next_continuation_attempt(&store, id, turn, failed_seq)
                    .await
                    .unwrap(),
                expected,
                "{turn}"
            );
        }
        let _ = tokio::fs::remove_dir_all(&dir).await;
    }

    #[tokio::test]
    async fn restart_continuation_retries_a_crash_before_turn_start_up_to_three_times() {
        use SessionEventKind::{Notice, TurnCompleted, TurnStarted, UserMessage};

        let dir = temp_dir("restart-continue-limit");
        let db = dir.join("agenta.db");
        let mut store = Store::open(&db).await.unwrap();
        for (id, reset) in [("new-input", UserMessage), ("settled-turn", TurnCompleted)] {
            save_running_codex(&store, id).await;
            for attempts in 0..=3 {
                assert_eq!(recover_active_sessions(&store).await.unwrap(), 1);
                let mut session = store.get_session(id).await.unwrap().unwrap();
                let seq = restart_candidate_seq(&store, &session)
                    .await
                    .unwrap()
                    .unwrap();
                let anchor = store.get_session_event(id, seq).await.unwrap().unwrap();
                assert_eq!(anchor.data.unwrap()["turnId"], "active-turn");
                assert_eq!(
                    restart_can_auto_continue(&store, &session, seq)
                        .await
                        .unwrap(),
                    attempts < 3
                );
                if attempts < 3 {
                    start_test_continuation(&store, &mut session, seq).await;
                    if attempts == 1 {
                        append_recovery_event(&store, id, Notice, json!({"autoResume": true, "reason": "daemonRestart", "restartSeq": seq})).await;
                    }
                    store = Store::open(&db).await.unwrap();
                }
            }

            append_recovery_event(&store, id, reset, json!({"turnId": "active-turn"})).await;
            let mut session = store.get_session(id).await.unwrap().unwrap();
            session.status = SessionStatus::Running;
            session.turn_id = Some("fresh-turn".into());
            store.save_session(&session).await.unwrap();
            append_recovery_event(&store, id, TurnStarted, json!({"turnId": "fresh-turn"})).await;
            assert_eq!(recover_active_sessions(&store).await.unwrap(), 1);
            let session = store.get_session(id).await.unwrap().unwrap();
            let seq = restart_candidate_seq(&store, &session)
                .await
                .unwrap()
                .unwrap();
            assert!(restart_can_auto_continue(&store, &session, seq)
                .await
                .unwrap());
        }
        let _ = tokio::fs::remove_dir_all(&dir).await;
    }

    #[tokio::test]
    async fn restart_prefers_a_durable_native_start_over_an_older_continuation() {
        use SessionEventKind::{Notice, TurnCompleted, TurnStarted, UserMessage};

        let dir = temp_dir("restart-continue-stale-attempt");
        let store = Store::open(&dir.join("agenta.db")).await.unwrap();
        let cases = [
            ("new-input", UserMessage, json!({}), None),
            (
                "turn-ended",
                TurnCompleted,
                json!({"turnId": "active-turn"}),
                None,
            ),
            (
                "unverified-turn",
                TurnStarted,
                json!({"turnId": "fresh-turn"}),
                None,
            ),
            (
                "observed-turn",
                TurnStarted,
                json!({"threadId": "native-observed-turn", "turn": {"id": "fresh-turn"}}),
                Some("fresh-turn"),
            ),
            (
                "attach-only",
                Notice,
                json!({"restartRecovery": {"phase": "restoring"}}),
                None,
            ),
        ];
        for (id, kind, data, expected_turn) in cases {
            save_running_codex(&store, id).await;
            assert_eq!(recover_active_sessions(&store).await.unwrap(), 1);
            let mut session = store.get_session(id).await.unwrap().unwrap();
            let seq = restart_candidate_seq(&store, &session)
                .await
                .unwrap()
                .unwrap();
            start_test_continuation(&store, &mut session, seq).await;
            append_recovery_event(&store, id, kind, data).await;

            assert_eq!(recover_active_sessions(&store).await.unwrap(), 1);
            let session = store.get_session(id).await.unwrap().unwrap();
            let seq = restart_candidate_seq(&store, &session)
                .await
                .unwrap()
                .unwrap();
            let anchor = store.get_session_event(id, seq).await.unwrap().unwrap();
            assert_eq!(anchor.data.unwrap()["turnId"].as_str(), expected_turn);
            assert_eq!(
                restart_can_auto_continue(&store, &session, seq)
                    .await
                    .unwrap(),
                expected_turn.is_some()
            );
        }
        let _ = tokio::fs::remove_dir_all(&dir).await;
    }

    #[tokio::test]
    async fn legacy_waiting_input_with_restart_timeout_recovers_only_unchanged_contexts() {
        let dir = temp_dir("legacy-restart-timeout");
        let store = Store::open(&dir.join("agenta.db")).await.unwrap();
        for id in [
            "timeout",
            "continued",
            "switched",
            "manual-attention",
            "no-timeout",
        ] {
            let mut todo = Todo::new("Old restart");
            todo.status = TodoStatus::NeedsMe;
            todo.needs_me_reason = Some(
                if id == "manual-attention" {
                    "review manually"
                } else {
                    RESTART_NEEDS_ME_REASON
                }
                .into(),
            );
            store.save_todo(&todo).await.unwrap();
            let session = recovery_session(id, &todo.id, SessionStatus::WaitingInput);
            store.save_session(&session).await.unwrap();
            let mut restart = SessionEvent::new(id, 0, SessionEventKind::Notice);
            restart.data =
                Some(serde_json::json!({"interruption": "daemonRestart", "turnId": "old-turn"}));
            store.append_event(&mut restart).await.unwrap();
            if id != "no-timeout" {
                let mut error = SessionEvent::new(id, 0, SessionEventKind::Error)
                    .text("运行时出错：恢复原会话超时，消息尚未发送");
                store.append_event(&mut error).await.unwrap();
            }
            let mut idle = SessionEvent::new(id, 0, SessionEventKind::Status);
            idle.status = Some("waiting_input".into());
            store.append_event(&mut idle).await.unwrap();
            if id == "continued" {
                let mut prompt = SessionEvent::new(id, 0, SessionEventKind::UserMessage);
                store.append_event(&mut prompt).await.unwrap();
            } else if id == "switched" {
                let mut notice = SessionEvent::new(id, 0, SessionEventKind::Status);
                notice.data = Some(serde_json::json!({"nativeSessionId": "older-native-id"}));
                store.append_event(&mut notice).await.unwrap();
            }
        }

        assert_eq!(recover_active_sessions(&store).await.unwrap(), 1);
        assert_eq!(recover_active_sessions(&store).await.unwrap(), 0);
        let candidates = auto_resumable_restart_sessions(&store).await.unwrap();
        assert_eq!(candidates.len(), 1);
        let (session, seq) = &candidates[0];
        assert_eq!(session.id, "timeout");
        assert_eq!(session.native_session_id.as_deref(), Some("native-timeout"));
        let marker = store
            .get_session_event(&session.id, *seq)
            .await
            .unwrap()
            .unwrap();
        let data = marker.data.unwrap();
        assert_eq!(data["turnId"], "old-turn");
        assert_eq!(data["previousTurnOutcome"], "unknown");
        let _ = tokio::fs::remove_dir_all(&dir).await;
    }

    #[tokio::test]
    async fn acp_restart_continuation_respects_guards_and_starting_recovery() {
        let dir = temp_dir("acp-restart-continue");
        let store = Store::open(&dir.join("agenta.db")).await.unwrap();
        for (id, runtime, stopped, with_turn) in [
            ("ag-active", RuntimeKind::Antigravity, false, true),
            ("dsh-active", RuntimeKind::Dsh, false, true),
            ("ag-stopped", RuntimeKind::Antigravity, true, true),
            ("ag-no-turn", RuntimeKind::Antigravity, false, false),
        ] {
            let mut session = recovery_session(id, "", SessionStatus::Running);
            session.todo_id = None;
            session.runtime = runtime;
            session.turn_id = with_turn.then(|| "acp-turn-1".into());
            store.save_session(&session).await.unwrap();
            if with_turn {
                append_recovery_event(
                    &store,
                    id,
                    SessionEventKind::TurnStarted,
                    json!({"turn": {"id": "acp-turn-1"}}),
                )
                .await;
            }
            if stopped {
                append_recovery_event(
                    &store,
                    id,
                    SessionEventKind::Notice,
                    json!({"turnId": "acp-turn-1", "stopRequested": true}),
                )
                .await;
            }
            assert_eq!(recover_active_sessions(&store).await.unwrap(), 1);
            let recovered = store.get_session(id).await.unwrap().unwrap();
            let seq = restart_candidate_seq(&store, &recovered).await.unwrap().unwrap();
            let can_continue = restart_can_auto_continue(&store, &recovered, seq)
                .await
                .unwrap();
            assert_eq!(can_continue, with_turn && !stopped, "{id}");
        }

        // Crashing while `Starting` (before the new ACP turn begins) keeps the original turn ID
        // and enforces the 3-attempt continuation limit across Antigravity/DSH restarts.
        let id = "ag-retry-budget";
        let mut session = recovery_session(id, "", SessionStatus::Running);
        session.todo_id = None;
        session.runtime = RuntimeKind::Antigravity;
        session.turn_id = Some("acp-turn-1".into());
        store.save_session(&session).await.unwrap();
        append_recovery_event(
            &store,
            id,
            SessionEventKind::TurnStarted,
            json!({"turn": {"id": "acp-turn-1"}}),
        )
        .await;
        for attempt in 1..=4 {
            assert_eq!(recover_active_sessions(&store).await.unwrap(), 1);
            let mut recovered = store.get_session(id).await.unwrap().unwrap();
            let seq = restart_candidate_seq(&store, &recovered).await.unwrap().unwrap();
            assert_eq!(
                store.get_session_event(id, seq).await.unwrap().unwrap().data.unwrap()["turnId"],
                "acp-turn-1",
                "attempt {attempt}"
            );
            let allowed = restart_can_auto_continue(&store, &recovered, seq).await.unwrap();
            assert_eq!(allowed, attempt <= 3, "attempt {attempt}");
            if attempt <= 3 {
                recovered.status = SessionStatus::Starting;
                recovered.turn_id = None;
                store.save_session(&recovered).await.unwrap();
                start_test_continuation(&store, &mut recovered, seq).await;
            }
        }
        let _ = tokio::fs::remove_dir_all(&dir).await;
    }

    #[tokio::test]
    async fn onboarding_creates_default_agent_group_and_router() {
        let dir = temp_dir("onboarding-ok");
        let store = Store::open(&dir.join("agenta.db")).await.unwrap();
        let params = CompleteOnboardingParams {
            reasoning_effort: None,
            runtime: RuntimeKind::Fake,
            model: "fake-smart".to_string(),
            effort: Effort::Low,
            working_dir: Some(dir.to_string_lossy().to_string()),
            agent_name: Some("小研".to_string()),
        };
        let bootstrap = complete_onboarding(&store, &params, &dir.to_string_lossy())
            .await
            .unwrap();
        assert!(bootstrap.settings.onboarded);
        assert_eq!(bootstrap.agents.len(), 1);
        assert_eq!(bootstrap.agents[0].name, "小研");
        assert_eq!(bootstrap.groups.len(), 1);
        assert_eq!(bootstrap.memberships.len(), 1);
        assert_eq!(bootstrap.workspaces.len(), 1);
        assert_eq!(bootstrap.router.as_ref().unwrap().rules.len(), 1);
        let _ = tokio::fs::remove_dir_all(&dir).await;
    }

    #[test]
    fn triage_prefers_keyword_group_and_marks_urgent() {
        let mut inference = Group {
            archived: false,
            id: "g-inference".to_string(),
            name: "推理优化".to_string(),
            emoji: "⚡".to_string(),
            color: "#0a84ff".to_string(),
            description: String::new(),
            lead_agent_id: "a1".to_string(),
            granted_skills: Vec::new(),
            allowed_workspace_ids: Vec::new(),
            restrict_workspaces: false,
            permissions: Default::default(),
            rules: Vec::new(),
            created_at: Utc::now(),
            updated_at: Utc::now(),
        };
        let engineering = Group {
            id: "g-engineering".to_string(),
            name: "工程".to_string(),
            emoji: "🛠".to_string(),
            ..inference.clone()
        };
        inference.name = "推理优化".to_string();
        let groups = vec![inference, engineering];
        let suggestion = triage(
            "紧急：H20 上 TPOT 压测，帮我看看 KV cache",
            &groups,
            &[],
            Some("g-engineering"),
        );
        assert_eq!(suggestion.group_id.as_deref(), Some("g-inference"));
        assert_eq!(suggestion.priority, Priority::High);
        assert_eq!(suggestion.quadrant, Quadrant::NotUrgentImportant);
        assert!(suggestion.reason.contains("推理优化"));
    }

    #[tokio::test]
    async fn priority_and_quadrant_stay_one_to_one() {
        let dir = temp_dir("priority-quadrant");
        let store = Store::open(&dir.join("agenta.db")).await.unwrap();

        let created = build_todo(
            CreateTodoParams {
                title: "Sync priority and quadrant".to_string(),
                priority: Some(Priority::Urgent),
                quadrant: Some(Quadrant::NotUrgentNotImportant),
                ..Default::default()
            },
            None,
            None,
        )
        .unwrap();
        assert_eq!(created.priority, Priority::Urgent);
        assert_eq!(created.quadrant, Quadrant::UrgentImportant);
        store.save_todo(&created).await.unwrap();

        let from_quadrant = update_todo(
            &store,
            UpdateTodoParams {
                id: created.id.clone(),
                quadrant: Some(Quadrant::NotUrgentNotImportant),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(from_quadrant.priority, Priority::Low);
        assert_eq!(from_quadrant.quadrant, Quadrant::NotUrgentNotImportant);

        let from_priority = update_todo(
            &store,
            UpdateTodoParams {
                id: created.id,
                priority: Some(Priority::Medium),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(from_priority.priority, Priority::Medium);
        assert_eq!(from_priority.quadrant, Quadrant::UrgentNotImportant);

        let _ = tokio::fs::remove_dir_all(&dir).await;
    }
}
