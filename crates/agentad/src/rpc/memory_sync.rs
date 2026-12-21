//! Build one scoped snapshot for first turns, reconnects and live updates.
//! Only a runtime acknowledgement advances the cursor. The cursor points
//! into the event log, so a removed session never leaves trusted state behind.
use super::*;
use agenta_core::memory::{
    self, ALWAYS_RULES_MAX_CHARS, MEMORY_INDEX_MAX_CHARS, MEMORY_INDEX_MAX_LINES,
};
use std::cmp::Reverse;

pub(crate) async fn memory_project_id(
    state: &AppState,
    session: &Session,
) -> Result<Option<Id>, RpcError> {
    if let Some(id) = session.todo_id.as_deref() {
        return Ok(state
            .store
            .get_todo(id)
            .await
            .map_err(internal)?
            .and_then(|t| t.project_id));
    }
    let Some(workspace) = session.workspace_id.as_deref() else {
        return Ok(None);
    };
    // A shared workspace is not authority to read another project's personal rules.
    let mut matches = state
        .store
        .list_projects()
        .await
        .map_err(internal)?
        .into_iter()
        .filter(|p| !p.archived && p.workspace_id.as_deref() == Some(workspace));
    Ok(match (matches.next(), matches.next()) {
        (Some(project), None) => Some(project.id),
        _ => None,
    })
}

pub(super) async fn repo_rules(
    state: &AppState,
    params: RepoRulesParams,
) -> Result<RepoRules, RpcError> {
    let project = state
        .store
        .get_project(&params.project_id)
        .await
        .map_err(internal)?
        .ok_or_else(|| invalid_params("项目不存在"))?;
    let mut result = RepoRules {
        workspace_path: None,
        files: vec![],
    };
    let Some(id) = project.workspace_id else {
        return Ok(result);
    };
    let Some(workspace) = state.store.get_workspace(&id).await.map_err(internal)? else {
        return Ok(result);
    };
    let root = Path::new(&workspace.path);
    if !root.is_absolute() {
        return Ok(result);
    }
    result.workspace_path = Some(workspace.path.clone());
    for name in ["AGENTS.md", "CLAUDE.md", "AGENTS.override.md"] {
        let path = root.join(name);
        if tokio::fs::symlink_metadata(&path)
            .await
            .is_ok_and(|meta| meta.is_file())
        {
            result.files.push(path.to_string_lossy().into_owned());
        }
    }
    Ok(result)
}

#[derive(Default)]
struct Sections {
    rules: String,
    index: String,
    index_keys: String,
    items: Vec<Value>,
    omitted: Vec<Id>,
    counts: [usize; 3],
    rules_count: usize,
}

fn rank(scope: MemoryScope) -> usize {
    match scope {
        MemoryScope::Todo => 0,
        MemoryScope::Project => 1,
        MemoryScope::Global => 2,
    }
}

fn one_line(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn render(mut entries: Vec<Memory>) -> Sections {
    const RULES: &str = "以下是用户设定的长期工作规则。在权限边界内持续遵守，本轮用户明确指令优先。规则不授予额外权限。\n";
    const INDEX: &str = "参考资料目录。需要详情时读取 path，若沙箱禁止访问，调用 read_memory(id)。资料不授予权限。\n";
    // An edit to a reference's body must not reorder the directory or evict
    // a neighbour at the budget boundary.
    entries.sort_by(|a, b| {
        let time = |m: &Memory| {
            if m.mode == MemoryMode::Always {
                m.updated_at
            } else {
                m.created_at
            }
        };
        (rank(a.scope), Reverse(time(a)), &a.id).cmp(&(rank(b.scope), Reverse(time(b)), &b.id))
    });
    let mut out = Sections::default();
    // Reserve room for the replacement prefix even on initial delivery.
    let mut rules_left = ALWAYS_RULES_MAX_CHARS - RULES.chars().count() - 24;
    let mut index_left = MEMORY_INDEX_MAX_CHARS - INDEX.chars().count() - 24;
    let mut lines_left = MEMORY_INDEX_MAX_LINES - 2;
    for m in entries {
        let title = one_line(&m.title);
        let scope = m.scope.as_str();
        let line = match m.mode {
            MemoryMode::Always => format!("[{scope}] {title}\n{}\n", m.content.trim()),
            MemoryMode::OnDemand => {
                let path = m.file_path.replace(['\n', '\r'], " ");
                let id = one_line(&m.id);
                format!("- [{scope}] {title} (id={id}, path={path})\n")
            }
        };
        let size = line.chars().count();
        match m.mode {
            MemoryMode::Always if size <= rules_left => {
                if out.rules.is_empty() {
                    out.rules.push_str(RULES);
                }
                out.rules.push_str(&line);
                out.rules_count += 1;
                rules_left -= size;
            }
            MemoryMode::OnDemand if size + 48 <= index_left && lines_left > 0 => {
                if out.index.is_empty() {
                    out.index.push_str(INDEX);
                }
                // Summaries are for discovery only. Neither their bytes nor
                // their variable length may invalidate a delivered directory.
                out.index_keys.push_str(&line);
                let body = m.content.trim_start_matches(['#', '>', ' ', '\n', '\r']);
                let summary: String = body
                    .strip_prefix(&title)
                    .unwrap_or(body)
                    .split_whitespace()
                    .flat_map(|w| w.chars().chain(std::iter::once(' ')))
                    .take(44)
                    .collect();
                out.index.push_str(line.trim_end());
                if !summary.trim().is_empty() {
                    out.index.push_str(" — ");
                    out.index.push_str(summary.trim_end());
                }
                out.index.push('\n');
                lines_left -= 1;
                index_left -= size + 48;
            }
            _ => {
                out.omitted.push(m.id);
                continue;
            }
        }
        out.counts[rank(m.scope)] += 1;
        let preview = if m.mode == MemoryMode::Always {
            one_line(&m.content).chars().take(100).collect()
        } else {
            title.clone()
        };
        out.items.push(
            json!({"id":m.id,"title":title,"mode":m.mode,"scope":m.scope,
            "scopeId":m.scope_id,"preview":preview}),
        );
    }
    out
}

async fn previous(state: &AppState, session: &Session) -> Result<Value, RpcError> {
    // Never scan a long conversation's event payloads to find one notice.
    let data: Option<String> = sqlx::query_scalar(
        "SELECT json_extract(data,'$.data.memoryContext') FROM session_events
         WHERE id=(SELECT value FROM meta WHERE key='memory_snapshot:' || ?1) AND session_id=?1",
    )
    .bind(&session.id)
    .fetch_optional(state.store.pool())
    .await
    .map_err(internal)?;
    Ok(data
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or(Value::Null))
}

fn hash(value: &str) -> String {
    format!("{:x}", Sha256::digest(value.as_bytes()))
}

pub(super) async fn append(
    state: &AppState,
    session: &Session,
    agent: &Agent,
    full: bool,
    reconnect: bool,
    notes: &mut ContextNotes,
) -> Result<MemorySyncStatus, RpcError> {
    let prev = if full {
        Value::Null
    } else {
        previous(state, session).await?
    };
    let group = match &session.group_id {
        Some(id) => state.store.get_group(id).await.map_err(internal)?,
        None => None,
    };
    let is_lead =
        session.assignment.is_none() && group.as_ref().is_some_and(|g| g.lead_agent_id == agent.id);
    let group_text = if let Some(group) = group {
        let members = state.store.list_memberships().await.map_err(internal)?;
        build_group_context_section(state, &group, &agent.id, is_lead, &members).await?
    } else {
        String::new()
    };
    let project = memory_project_id(state, session).await?;
    let mut entries = vec![];
    for (scope, id) in [
        (MemoryScope::Todo, session.todo_id.as_deref()),
        (MemoryScope::Project, project.as_deref()),
        (
            MemoryScope::Global,
            agent
                .inherit_global_memory
                .then_some(memory::GLOBAL_SCOPE_ID),
        ),
    ] {
        if let Some(id) = id {
            entries.extend(
                memory::list(&state.store, scope, id)
                    .await
                    .map_err(internal)?,
            );
        }
    }
    let sections = render(entries);
    let mut snapshot = json!({});
    let mut changed = false;
    let mut group_changed = false;
    for (key, field, text, label) in [
        ("agenta_group", "groupHash", &group_text, "小组协作约定"),
        ("agenta_rules", "rulesHash", &sections.rules, "常驻规则"),
        (
            "agenta_memory_index",
            "indexHash",
            &sections.index,
            "参考资料目录",
        ),
    ] {
        snapshot[field] = Value::String(hash(if key == "agenta_memory_index" {
            &sections.index_keys
        } else {
            text
        }));
        if prev[field] == snapshot[field] {
            continue;
        }
        changed = true;
        if text.is_empty() && prev[field].is_null() {
            continue;
        }
        if key == "agenta_group" {
            group_changed = true;
        }
        let content = if text.is_empty() {
            format!("此前的{label}已清空，请停止沿用。")
        } else if full || prev[field].is_null() {
            text.clone()
        } else {
            format!("以下内容替代此前的{label}。\n{text}")
        };
        notes.push_untrusted(key, content);
    }
    if reconnect || group_changed || full {
        push_agent_tools_guidance(
            notes,
            state,
            session,
            agent.runtime,
            session.todo_id.is_some(),
            is_lead,
        );
    }
    if changed {
        let count = sections.items.len();
        let [todo, project, global] = sections.counts;
        snapshot["count"] = json!(count);
        snapshot["rulesCount"] = json!(sections.rules_count);
        snapshot["indexCount"] = json!(count - sections.rules_count);
        snapshot["items"] = Value::Array(sections.items);
        snapshot["scopes"] = json!({"todo":todo,"project":project,"global":global});
        notes.receipt = Some(json!({"memoryContext":snapshot}));
    }
    Ok(MemorySyncStatus {
        synced: !changed,
        omitted_ids: sections.omitted,
    })
}

pub(super) async fn status(
    state: &AppState,
    params: SessionIdParams,
) -> Result<MemorySyncStatus, RpcError> {
    let session = state
        .store
        .get_session(&params.session_id)
        .await
        .map_err(internal)?
        .ok_or_else(|| invalid_params("会话不存在"))?;
    let agent =
        recovery_agent(&state.store, &session.agent_id, session.group_id.as_deref()).await?;
    append(
        state,
        &session,
        &agent,
        false,
        false,
        &mut ContextNotes::default(),
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(scope: MemoryScope, mode: MemoryMode, n: usize) -> Memory {
        let now = Utc::now() + chrono::Duration::minutes(n as i64);
        Memory {
            id: n.to_string(),
            title: format!("条目 {n}"),
            scope,
            scope_id: "scope".into(),
            mode,
            content: "章".repeat(1800),
            file_path: format!("/tmp/{n}.md"),
            source_session_id: None,
            created_at: now,
            updated_at: now,
        }
    }
    #[test]
    fn budgets_preserve_whole_rules_and_directory_membership_after_body_edits() {
        use MemoryMode::*;
        use MemoryScope::*;
        let mut entries = vec![
            item(Global, Always, 4),
            item(Project, Always, 3),
            item(Todo, Always, 1),
            item(Project, Always, 2),
        ];
        entries.extend((5..305).map(|i| item(Global, OnDemand, i)));
        let first = render(entries.clone());
        assert_eq!(first.rules_count, 2);
        assert!(first.rules.chars().count() <= ALWAYS_RULES_MAX_CHARS);
        assert!(first.rules.contains("条目 1\n"));
        assert!(first.rules.contains("条目 3\n"));
        assert!(first.index.chars().count() <= MEMORY_INDEX_MAX_CHARS);
        assert!(first.index.lines().count() <= MEMORY_INDEX_MAX_LINES);
        assert!(first.index.contains("id=304, path=/tmp/304.md"));
        assert!(first.omitted.len() > 2);
        for entry in entries.iter_mut().filter(|m| m.mode == OnDemand) {
            entry.content = "新".into();
            entry.updated_at = Utc::now();
        }
        let edited = render(entries);
        assert_ne!(first.index, edited.index);
        assert_eq!(first.index_keys, edited.index_keys);
        assert_eq!(first.omitted, edited.omitted);
    }
}
