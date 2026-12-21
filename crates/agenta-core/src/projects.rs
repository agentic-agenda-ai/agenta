use crate::Store;
use agenta_protocol::{Agent, CreateProjectParams, Group, Project, Todo, UpdateProjectParams, Workspace};
use anyhow::{ensure, Context, Result};
use chrono::Utc;
use sqlx::SqliteConnection;

pub const DEFAULT_PROJECT_ID: &str = "personal-todos";

pub(crate) async fn ensure_default_on(conn: &mut SqliteConnection) -> Result<()> {
    let project = Project {
        id: DEFAULT_PROJECT_ID.into(),
        name: "个人待办".into(),
        workspace_id: None,
        default_group_id: None,
        default_agent_id: None,
        default_checkout_mode: None,
        archived: false,
        is_default: true,
    };
    sqlx::query(
        "INSERT OR IGNORE INTO entities (kind, id, data, updated_at) VALUES ('project', ?, ?, ?)",
    )
    .bind(&project.id)
    .bind(serde_json::to_string(&project)?)
    .bind(Utc::now().to_rfc3339())
    .execute(conn)
    .await?;
    Ok(())
}

pub(crate) async fn migrate_on(conn: &mut SqliteConnection) -> Result<()> {
    ensure_default_on(conn).await?;
    // Only directories already present at upgrade receive a project.
    let first_open =
        sqlx::query("INSERT OR IGNORE INTO meta (key, value) VALUES ('personal_projects_v1', '1')")
            .execute(&mut *conn)
            .await?
            .rows_affected()
            == 1;
    if !first_open {
        return Ok(());
    }
    sqlx::query(
        "INSERT INTO entities (kind, id, data, updated_at)
         SELECT 'project', 'workspace:' || id, json_object(
            'id', 'workspace:' || id, 'name', json_extract(data, '$.name'),
            'workspaceId', id, 'defaultGroupId', json_extract(data, '$.defaultGroupId'),
            'archived', json('false'), 'isDefault', json('false')
         ), updated_at FROM entities WHERE kind = 'workspace'",
    )
    .execute(&mut *conn)
    .await?;
    sqlx::query(
        "UPDATE entities AS todo
         SET data = json_set(data, '$.projectId', coalesce((
            SELECT project.id FROM entities AS project
            WHERE project.kind = 'project'
              AND project.id = 'workspace:' || json_extract(todo.data, '$.workspaceIds[0]')
         ), ?))
         WHERE kind = 'todo' AND json_extract(data, '$.projectId') IS NULL",
    )
    .bind(DEFAULT_PROJECT_ID)
    .execute(conn)
    .await?;
    Ok(())
}

pub(crate) async fn legacy_project_on(
    conn: &mut SqliteConnection,
    workspace_id: Option<&str>,
) -> Result<Project> {
    if let Some(id) = workspace_id {
        let project: Option<Project> =
            Store::get_on(&mut *conn, "project", &format!("workspace:{id}")).await?;
        if let Some(project) = project
            .filter(|project| !project.archived && project.workspace_id.as_deref() == Some(id))
        {
            return Ok(project);
        }
    }
    Store::get_on(conn, "project", DEFAULT_PROJECT_ID)
        .await?
        .context("内置个人待办项目不存在")
}

pub(crate) async fn require_active_on(conn: &mut SqliteConnection, id: &str) -> Result<Project> {
    let project: Project = Store::get_on(conn, "project", id)
        .await?
        .context("项目不存在")?;
    ensure!(!project.archived, "项目已归档");
    Ok(project)
}

pub async fn assign_legacy_on(conn: &mut SqliteConnection, todo: &mut Todo) -> Result<()> {
    if todo.project_id.is_none() {
        let project =
            legacy_project_on(conn, todo.workspace_ids.first().map(String::as_str)).await?;
        todo.project_id = Some(project.id);
    }
    Ok(())
}

pub async fn create(store: &Store, params: CreateProjectParams) -> Result<Project> {
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    let project = create_on(&mut tx, crate::new_id(), params).await?;
    tx.commit().await?;
    Ok(project)
}

pub(crate) async fn create_on(
    conn: &mut SqliteConnection,
    id: String,
    params: CreateProjectParams,
) -> Result<Project> {
    let project = Project {
        id,
        name: params.name.trim().into(),
        workspace_id: params.workspace_id.clone(),
        default_group_id: params.default_group_id,
        default_agent_id: params.default_agent_id,
        default_checkout_mode: params.workspace_id.as_ref().and(params.default_checkout_mode),
        archived: false,
        is_default: false,
    };
    validate_on(conn, &project).await?;
    Store::put_on(conn, "project", &project.id, &project).await?;
    Ok(project)
}

pub async fn update(store: &Store, params: UpdateProjectParams) -> Result<Project> {
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    let mut project: Project = Store::get_on(&mut *tx, "project", &params.id)
        .await?
        .context("项目不存在")?;
    if let Some(name) = params.name {
        project.name = name.trim().into();
        ensure!(!project.name.is_empty(), "项目名称不能为空");
    }
    let bindings_changed = params.workspace_id.is_some()
        || params.default_group_id.is_some()
        || params.default_agent_id.is_some();
    if let Some(workspace_id) = params.workspace_id {
        project.workspace_id = workspace_id;
    }
    if let Some(mode) = params.default_checkout_mode {
        project.default_checkout_mode = mode;
    }
    if project.workspace_id.is_none() {
        project.default_checkout_mode = None;
    }
    let setting_group = params.default_group_id.as_ref().is_some_and(Option::is_some);
    let setting_agent = params.default_agent_id.as_ref().is_some_and(Option::is_some);
    if let Some(group_id) = params.default_group_id {
        if setting_group && !setting_agent {
            project.default_agent_id = None;
        }
        project.default_group_id = group_id;
    }
    if let Some(agent_id) = params.default_agent_id {
        if setting_agent && !setting_group {
            project.default_group_id = None;
        }
        project.default_agent_id = agent_id;
    }
    if let Some(archived) = params.archived {
        ensure!(!archived || !project.is_default, "个人待办项目不能归档");
        project.archived = archived;
    }
    if bindings_changed {
        validate_on(&mut tx, &project).await?;
    }
    Store::put_on(&mut *tx, "project", &project.id, &project).await?;
    tx.commit().await?;
    Ok(project)
}

async fn validate_on(conn: &mut SqliteConnection, project: &Project) -> Result<()> {
    ensure!(!project.name.is_empty(), "项目名称不能为空");
    ensure!(
        !(project.default_group_id.is_some() && project.default_agent_id.is_some()),
        "项目默认执行者只能选择小组或单个 Agent"
    );
    if let Some(id) = &project.workspace_id {
        Store::get_on::<Workspace>(&mut *conn, "workspace", id)
            .await?
            .context("工作区不存在")?;
    }
    if let Some(id) = &project.default_group_id {
        let group = Store::get_on::<Group>(&mut *conn, "group", id)
            .await?
            .filter(|g| !g.archived)
            .context("小组不存在")?;
        if let Some(workspace_id) = &project.workspace_id {
            ensure!(group.allows_workspace(workspace_id), "小组无权访问此工作区");
        }
    }
    if let Some(id) = &project.default_agent_id {
        Store::get_on::<Agent>(conn, "agent", id)
            .await?
            .filter(|a| !a.archived)
            .context("Agent 不存在")?;
    }
    Ok(())
}
