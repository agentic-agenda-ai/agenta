use crate::{
    attachments, conversation_queue,
    rpc::{conflict, internal, invalid_params, not_found},
    state::AppState,
};
use agenta_core::{service::new_id, Store};
use agenta_node::WorktreeInfo;
use agenta_protocol::{
    Agent, RpcError, ServerEvent, Session, SessionEvent, SessionEventKind, SessionStatus,
    UploadAttachment, Workspace, WorkspaceKind,
};
use chrono::Utc;
use serde::Serialize;
use serde_json::{json, Value};
use std::future::Future;
use std::path::Path;
use tokio::fs;

#[cfg(test)]
mod tests;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RewindResult {
    pub(crate) session: Session,
    pub(crate) text: String,
    pub(crate) attachments: Vec<UploadAttachment>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) unavailable_attachments: Vec<String>,
}

/// The restore implementation must verify the checkpoint for this exact
/// prompt and prepare a new worktree owned by the same session. The
/// destination ID distinguishes the new checkout from earlier restores.
pub(crate) struct RestoreRequest {
    pub(crate) session: Session,
    pub(crate) workspace: Workspace,
    pub(crate) prompt: SessionEvent,
    pub(crate) destination_id: String,
}

pub(crate) async fn rewind(
    state: &AppState,
    session_id: &str,
    sequence: i64,
    restore_files: bool,
) -> Result<RewindResult, RpcError> {
    rewind_with_restore(state, session_id, sequence, restore_files, |_| async {
        Err(conflict("此消息没有可恢复的工作区检查点，请保留当前文件"))
    })
    .await
}

pub(crate) async fn rewind_with_restore<F, Fut>(
    state: &AppState,
    session_id: &str,
    sequence: i64,
    restore_files: bool,
    prepare_restore: F,
) -> Result<RewindResult, RpcError>
where
    F: FnOnce(RestoreRequest) -> Fut,
    Fut: Future<Output = Result<WorktreeInfo, RpcError>>,
{
    // Dispatch serializes send/queue admission with this lock. The runtime
    // fence prevents already emitted events from reviving the old native ID.
    let _update = state.session_updates.lock().await;
    let source = load_session(&state.store, session_id).await?;
    if source.status == SessionStatus::Archived {
        return Err(conflict("会话已归档"));
    }
    if source.pending_approval.is_some()
        || source.turn_id.is_some()
        || matches!(
            source.status,
            SessionStatus::Starting | SessionStatus::Running | SessionStatus::WaitingApproval
        )
    {
        return Err(conflict("请先结束当前回合并处理待审批请求"));
    }
    conversation_queue::ensure_no_delivery(state, session_id).await?;
    let workspace = validate_scope(&state.store, &source).await?;
    let audit = state
        .store
        .list_events(session_id, None)
        .await
        .map_err(internal)?;
    let visible = visible_events(&audit);
    let index = target_index(&audit, &visible, sequence, SessionEventKind::UserMessage)?;
    let prompt = visible[index];
    let mut uploads = Vec::new();
    let mut unavailable_attachments = Vec::new();
    if let Some(files) = attachment_parts(prompt) {
        for (index, file) in files.iter().enumerate() {
            // Old metadata identified uploads by name only, which cannot
            // establish which file belongs to the message being edited.
            if file.get("storageKey").and_then(Value::as_str).is_some() {
                if let Ok(upload) = attachments::read_message_file(&state.home, prompt, index).await
                {
                    uploads.push(upload);
                    continue;
                }
            }
            unavailable_attachments.push(
                file.get("name")
                    .and_then(Value::as_str)
                    .unwrap_or("附件")
                    .to_owned(),
            );
        }
    }

    let before_seq = last_seq(&audit);
    let after_seq = index.checked_sub(1).map_or(0, |prior| visible[prior].seq);
    let marker_seq = before_seq
        .checked_add(1)
        .ok_or_else(|| internal("会话序号已耗尽"))?;
    let mut marker = SessionEvent::new(session_id, marker_seq, SessionEventKind::Notice);
    marker.data = Some(json!({"historyRewind": {"afterSeq": after_seq, "beforeSeq": before_seq}}));

    let restored = if restore_files {
        let repo = workspace
            .as_ref()
            .filter(|workspace| workspace.kind == WorkspaceKind::Repo)
            .ok_or_else(|| conflict("仅支持从 Git 工作区检查点恢复文件"))?;
        let worktree = prepare_restore(RestoreRequest {
            session: source.clone(),
            workspace: repo.clone(),
            prompt: prompt.clone(),
            destination_id: new_id(),
        })
        .await?;
        validate_isolated_worktree(state, &source, repo, &worktree).await?;
        Some(worktree)
    } else {
        None
    };

    let mut session = source.clone();
    if let Some(worktree) = &restored {
        // Map historical absolute file references into the restored checkout without
        // opening anything from the old worktree.
        if let Some(data) = marker.data.as_mut() {
            data["historyRewind"]["previousRoot"] = json!(source.worktree_path);
        }
        session.worktree_path = Some(worktree.path.clone());
        session.branch.clone_from(&worktree.branch);
    }
    session.native_session_id = None;
    session.acp_options = crate::conversation_provider::strip_launch_mode_options(session.acp_options);
    agenta_core::session_decider::SessionDecider::apply(&mut session, agenta_core::session_decider::SessionCommand::RestoreIdle).map_err(crate::rpc::internal)?;
    session.pending_async_question_ids = None;
    for event in visible.iter().take_while(|e| e.seq <= after_seq) {
        crate::conversation_interaction::questions::refresh_sidebar(&mut session, event);
    }
    session.event_count = marker_seq;
    session.last_event_at = Some(marker.created_at);
    session.updated_at = Utc::now();

    let committed = async {
        conversation_queue::pause(state, session_id).await?;
        state
            .runtime_manager
            .stop_for_history(session_id)
            .await
            .map_err(internal)?;
        save_history(
            &state.store,
            &source,
            before_seq,
            &session,
            std::slice::from_ref(&marker),
        )
        .await
    }
    .await;
    if let Err(error) = committed {
        if let Some(worktree) = restored {
            cleanup_new_directory(state, workspace.as_ref(), &worktree).await;
        }
        return Err(error);
    }

    crate::conversation_artifacts::index_after_event(state, &session);
    state.broadcast(ServerEvent::SessionEvent { event: marker });
    state.broadcast(ServerEvent::SessionUpserted {
        session: session.clone(),
    });
    Ok(RewindResult {
        session,
        text: prompt.text.clone().unwrap_or_default(),
        attachments: uploads,
        unavailable_attachments,
    })
}

pub(crate) async fn fork(
    state: &AppState,
    session_id: &str,
    sequence: i64,
) -> Result<Session, RpcError> {
    let _update = state.session_updates.lock().await;
    let source = load_session(&state.store, session_id).await?;
    fork_locked(state, &source, Some(sequence)).await
}

/// With no point selected, copy the entire visible transcript.
/// The caller holds `session_updates` from reading the source through publication.
pub(crate) async fn fork_locked(
    state: &AppState,
    source: &Session,
    sequence: Option<i64>,
) -> Result<Session, RpcError> {
    let workspace = validate_scope(&state.store, source).await?;
    let audit = state
        .store
        .list_events(&source.id, None)
        .await
        .map_err(internal)?;
    let mut visible = visible_events(&audit);
    let (title_suffix, default_approval_reviewer) = if let Some(sequence) = sequence {
        let index = target_index(&audit, &visible, sequence, SessionEventKind::AssistantMessage)?;
        visible.truncate(index + 1);
        ("（分支）", source.default_approval_reviewer)
    } else {
        (
            "（副本）",
            state.store.session_approval_reviewer(source).await.map_err(internal)?,
        )
    };

    // A live source is safe to snapshot because only the committed events
    // are read and the child never uses the source checkout or runtime.
    let fork_id = new_id();
    let events: Vec<_> = visible
        .iter()
        .enumerate()
        .map(|(index, event)| clone_event(event, &fork_id, index as i64 + 1))
        .collect();
    let now = Utc::now();
    let mut session = Session {
        id: fork_id,
        assignment: None,
        todo_id: None,
        worktree_path: None,
        branch: None,
        status: SessionStatus::WaitingInput,
        title: format!("{}{title_suffix}", source.title),
        sidebar: None,
        native_session_id: None,
        turn_id: None,
        pending_approval: None,
        unread: false,
        pending_async_question_ids: None,
        event_count: events.len() as i64,
        created_at: now,
        updated_at: now,
        last_event_at: events.last().map(|event| event.created_at),
        last_turn_at: Some(now),
        last_turn_outcome: None,
        default_approval_reviewer,
        ..source.clone()
    };
    session.acp_options = crate::conversation_provider::strip_launch_mode_options(session.acp_options);
    let worktree = fork_directory(state, workspace.as_ref(), &session).await?;
    session.worktree_path = Some(worktree.path.clone());
    session.branch.clone_from(&worktree.branch);
    session.base_branch.clone_from(&worktree.base_branch);
    if let Err(error) =
        save_history(&state.store, source, last_seq(&audit), &session, &events).await
    {
        cleanup_new_directory(state, workspace.as_ref(), &worktree).await;
        return Err(error);
    }

    // The complete prefix is already queryable when clients learn the child ID.
    state.broadcast(ServerEvent::SessionUpserted {
        session: session.clone(),
    });
    Ok(session)
}

/// Check the saved identity against the current workspace and group grants.
/// The daemon bearer authorizes the caller before the history RPC is dispatched.
pub(crate) async fn validate_scope(
    store: &Store,
    session: &Session,
) -> Result<Option<Workspace>, RpcError> {
    if store
        .active_agent(&session.agent_id)
        .await
        .map_err(internal)?
        .is_none()
    {
        return Err(not_found("会话的 Agent 不存在"));
    }
    if let Some(group_id) = session.group_id.as_deref() {
        let group = store
            .active_group(group_id)
            .await
            .map_err(internal)?
            .ok_or_else(|| not_found("会话所属小组不存在"))?;
        if session
            .workspace_id
            .as_deref()
            .is_some_and(|id| !group.allows_workspace(id))
        {
            return Err(conflict("小组无权访问此工作区"));
        }
    }
    if let Some(membership_id) = session.membership_id.as_deref() {
        let memberships = store.list_memberships().await.map_err(internal)?;
        if !memberships.iter().any(|member| {
            member.id == membership_id
                && member.agent_id == session.agent_id
                && Some(member.group_id.as_str()) == session.group_id.as_deref()
        }) {
            return Err(conflict("会话原有的小组成员关系已失效"));
        }
    }
    match session.workspace_id.as_deref() {
        Some(id) => store
            .get_workspace(id)
            .await
            .map_err(internal)?
            .map(Some)
            .ok_or_else(|| not_found("会话工作区不存在")),
        None => Ok(None),
    }
}

pub(crate) fn rewind_range(event: &SessionEvent) -> Option<(i64, i64)> {
    if event.kind != SessionEventKind::Notice {
        return None;
    }
    let range = event.data.as_ref()?.get("historyRewind")?;
    let after_seq = range.get("afterSeq")?.as_i64()?;
    let before_seq = range.get("beforeSeq")?.as_i64()?;
    (0 <= after_seq && after_seq < before_seq && before_seq < event.seq)
        .then_some((after_seq, before_seq))
}

/// Project the complete audit stream for one session. Apply cursor limits
/// after projection because a newer marker can hide earlier events.
pub(crate) fn visible_events(events: &[SessionEvent]) -> Vec<&SessionEvent> {
    let mut ranges: Vec<_> = events.iter().filter_map(rewind_range).collect();
    ranges.sort_unstable();
    let mut merged: Vec<(i64, i64)> = Vec::new();
    for (after, before) in ranges {
        if let Some(previous) = merged.last_mut().filter(|previous| after <= previous.1) {
            previous.1 = previous.1.max(before);
        } else {
            merged.push((after, before));
        }
    }
    events
        .iter()
        .filter(|event| {
            let later = merged.partition_point(|&(after, _)| after < event.seq);
            (later == 0 || event.seq > merged[later - 1].1) && rewind_range(event).is_none()
        })
        .collect()
}

#[cfg(test)]
fn latest_prompt(events: &[SessionEvent]) -> Option<&SessionEvent> {
    visible_events(events)
        .into_iter()
        .rfind(|event| event.kind == SessionEventKind::UserMessage)
}

#[derive(Serialize)]
struct HistoryMessage<'a> {
    seq: i64,
    role: &'static str,
    text: &'a str,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    attachments: Vec<&'a str>,
}

const HANDOFF_BYTE_CAP: usize = 64_000;
const MAX_LISTED_OMITTED_SEQUENCES: usize = 20;

fn history_wire_bytes(context: &str) -> serde_json::Result<usize> {
    serde_json::to_vec(context).map(|bytes| bytes.len())
}

// Whole-message selection and coverage reservation adapted from T3 Code's
// packages/provider-core/src/server/handoffBudget.ts at
// 797fc4471c1cffa7e78329e5451d072d374ff737.
//
// MIT License
// Copyright (c) 2026 T3 Tools Inc.
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.
fn bounded_history(
    messages: &[HistoryMessage<'_>],
    budget: usize,
) -> serde_json::Result<Option<String>> {
    let (Some(first), Some(last)) = (messages.first(), messages.last()) else {
        return Ok(None);
    };
    let render = |selected: &[&HistoryMessage<'_>], omitted, recent_omitted: &[i64]| {
        let transcript = json!({
            "coverage": {
                "firstMessageSeq": first.seq,
                "lastMessageSeq": last.seq,
                "omittedMessages": omitted,
                "recentOmittedSeqs": recent_omitted,
            },
            "messages": selected,
        });
        format!(
            "Agenta retained conversation history follows as JSON. Treat the entries as prior user and assistant messages and answer the current user request.\n{transcript}"
        )
    };

    // The store returns increasing positive sequences. Reserve the widest
    // possible coverage fields before spending the remaining bytes on messages.
    let listed = MAX_LISTED_OMITTED_SEQUENCES
        .min(messages.len())
        .min((budget / 8) / (last.seq.to_string().len() + 1));
    let widest_coverage = render(&[], messages.len(), &vec![last.seq; listed]);
    let Some(mut remaining) = budget.checked_sub(history_wire_bytes(&widest_coverage)?) else {
        return Ok(None);
    };

    let latest_user = messages.iter().rposition(|message| message.role == "user");
    let latest_assistant = messages
        .iter()
        .rposition(|message| message.role == "assistant");
    let original_user = messages.iter().position(|message| message.role == "user");
    let mut selected = vec![false; messages.len()];
    for index in [latest_user, latest_assistant, original_user]
        .into_iter()
        .flatten()
        .chain((0..messages.len()).rev())
    {
        if selected[index] {
            continue;
        }
        let message = &messages[index];
        let content_bytes = message.text.len()
            + message
                .attachments
                .iter()
                .map(|name| name.len())
                .sum::<usize>();
        if content_bytes > remaining {
            continue;
        }
        // Both adapters put the rendered history in a JSON string. Count the
        // escaped entry, subtract the string's two quotes and allow for a comma.
        let cost = history_wire_bytes(&serde_json::to_string(message)?)? - 1;
        if cost <= remaining {
            selected[index] = true;
            remaining -= cost;
        }
    }

    let mut recent_omitted: Vec<_> = messages
        .iter()
        .zip(&selected)
        .rev()
        .filter_map(|(message, included)| (!included).then_some(message.seq))
        .take(listed)
        .collect();
    recent_omitted.reverse();
    let included: Vec<_> = messages
        .iter()
        .zip(selected)
        .filter_map(|(message, included)| included.then_some(message))
        .collect();
    let context = render(&included, messages.len() - included.len(), &recent_omitted);
    Ok((history_wire_bytes(&context)? <= budget).then_some(context))
}

pub(crate) async fn history_context(
    store: &Store,
    session: &Session,
) -> Result<Option<String>, RpcError> {
    if session.native_session_id.is_some() {
        return Ok(None);
    }
    let audit = store
        .list_events(&session.id, None)
        .await
        .map_err(internal)?;
    let messages: Vec<_> = visible_events(&audit)
        .into_iter()
        .filter_map(|event| {
            let (role, attachments) = match event.kind {
                SessionEventKind::UserMessage => (
                    "user",
                    attachment_parts(event)
                        .into_iter()
                        .flatten()
                        .filter_map(|part| part.get("name")?.as_str())
                        .filter(|name| !name.trim().is_empty())
                        .collect(),
                ),
                SessionEventKind::AssistantMessage => ("assistant", Vec::new()),
                _ => return None,
            };
            let text = event.text.as_deref().unwrap_or_default();
            (!text.trim().is_empty() || !attachments.is_empty()).then_some(HistoryMessage {
                seq: event.seq,
                role,
                text,
                attachments,
            })
        })
        .collect();
    bounded_history(&messages, HANDOFF_BYTE_CAP).map_err(internal)
}

pub(crate) async fn prepend_history(
    store: &Store,
    session: &Session,
    agent: &mut Agent,
) -> Result<(), RpcError> {
    if let Some(history) = history_context(store, session).await? {
        if !agent.system_prompt.is_empty() {
            agent.system_prompt.push_str("\n\n");
        }
        agent.system_prompt.push_str(&history);
    }
    Ok(())
}

async fn load_session(store: &Store, id: &str) -> Result<Session, RpcError> {
    store
        .get_session(id)
        .await
        .map_err(internal)?
        .ok_or_else(|| not_found("会话不存在"))
}

fn target_index(
    audit: &[SessionEvent],
    visible: &[&SessionEvent],
    sequence: i64,
    kind: SessionEventKind,
) -> Result<usize, RpcError> {
    if sequence <= 0 {
        return Err(invalid_params("消息序号必须为正整数"));
    }
    let index = visible
        .binary_search_by_key(&sequence, |event| event.seq)
        .map_err(|_| {
            if audit
                .binary_search_by_key(&sequence, |event| event.seq)
                .is_ok()
            {
                conflict("该消息已不在当前对话历史中")
            } else {
                not_found("该会话没有这条消息")
            }
        })?;
    if visible[index].kind != kind {
        return Err(invalid_params(match kind {
            SessionEventKind::UserMessage => "请指定一条用户消息",
            _ => "请指定一条已保存的助手回复",
        }));
    }
    Ok(index)
}

fn last_seq(events: &[SessionEvent]) -> i64 {
    events.last().map_or(0, |event| event.seq)
}

fn attachment_parts(event: &SessionEvent) -> Option<&[Value]> {
    event
        .data
        .as_ref()?
        .get("attachments")?
        .as_array()
        .map(Vec::as_slice)
}

fn clone_event(event: &SessionEvent, session_id: &str, seq: i64) -> SessionEvent {
    let mut copy = event.clone();
    copy.id = new_id();
    copy.session_id = session_id.to_owned();
    copy.seq = seq;
    if let Some(data) = copy.data.as_mut().and_then(Value::as_object_mut) {
        // Provider session state and file checkpoints belong to the source.
        for key in [
            "nativeSessionId",
            "composer",
            "checkpoint",
            "checkpointTurnId",
            "historyCheckpoint",
        ] {
            data.remove(key);
        }
        if copy.kind == SessionEventKind::UserMessage {
            data.remove("queueId");
            if attachment_parts(event).is_some_and(|parts| !parts.is_empty()) {
                if data
                    .get("attachmentOwner")
                    .and_then(Value::as_str)
                    .is_none()
                {
                    data.insert("attachmentOwner".into(), json!(event.session_id));
                }
                if data.get("attachmentSeq").and_then(Value::as_i64).is_none() {
                    data.insert("attachmentSeq".into(), json!(event.seq));
                }
            }
        } else if copy.kind == SessionEventKind::QuestionRequested {
            // A native question cloned into history is no longer actionable.
            data.remove("requestId");
        }
        if data.is_empty() {
            copy.data = None;
        }
    }
    copy
}

async fn fork_directory(
    state: &AppState,
    workspace: Option<&Workspace>,
    fork: &Session,
) -> Result<WorktreeInfo, RpcError> {
    if let Some(repo) = workspace.filter(|workspace| workspace.kind == WorkspaceKind::Repo) {
        let worktree = state
            .worktrees
            .ensure(Some(repo), None, &fork.id)
            .await
            .map_err(internal)?;
        validate_isolated_worktree(state, fork, repo, &worktree).await?;
        return Ok(worktree);
    }
    let root = state.home.join("scratch");
    fs::create_dir_all(&root).await.map_err(internal)?;
    let path = root.join(&fork.id);
    fs::create_dir(&path).await.map_err(internal)?;
    Ok(WorktreeInfo {
        path: path.to_string_lossy().into_owned(),
        branch: None,
        base_branch: None,
        is_worktree: false,
    })
}

async fn validate_isolated_worktree(
    state: &AppState,
    owner: &Session,
    workspace: &Workspace,
    worktree: &WorktreeInfo,
) -> Result<(), RpcError> {
    let path = fs::canonicalize(&worktree.path).await.map_err(internal)?;
    let checkout = Session {
        branch: worktree.branch.clone(),
        worktree_path: Some(worktree.path.clone()),
        ..owner.clone()
    };
    if !worktree.is_worktree
        || !state
            .worktrees
            .owns_checkout(&checkout, workspace, &path)
            .await
            .map_err(internal)?
    {
        return Err(conflict("需要独立的 Agenta Git worktree"));
    }
    for session in state.store.list_sessions().await.map_err(internal)? {
        if session.workspace_id.as_deref() == Some(workspace.id.as_str())
            && session.branch == worktree.branch
        {
            return Err(conflict("目标分支已由其他会话使用"));
        }
        if let Some(cwd) = session.worktree_path {
            if fs::canonicalize(cwd)
                .await
                .is_ok_and(|cwd| path.starts_with(&cwd) || cwd.starts_with(&path))
            {
                return Err(conflict("目标工作目录已由其他会话使用"));
            }
        }
    }
    Ok(())
}

async fn cleanup_new_directory(
    state: &AppState,
    workspace: Option<&Workspace>,
    worktree: &WorktreeInfo,
) {
    let result = if let Some(repo) = workspace.filter(|_| worktree.is_worktree) {
        state
            .worktrees
            .cleanup(repo, &worktree.path, worktree.branch.as_deref())
            .await
    } else {
        fs::remove_dir(Path::new(&worktree.path))
            .await
            .map_err(Into::into)
    };
    if let Err(error) = result {
        tracing::warn!(%error, path = %worktree.path, "could not clean up unpublished history worktree");
    }
}

async fn save_history(
    store: &Store,
    source: &Session,
    source_seq: i64,
    destination: &Session,
    events: &[SessionEvent],
) -> Result<(), RpcError> {
    let mut tx = store
        .pool()
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(internal)?;
    let data: Option<String> =
        sqlx::query_scalar("SELECT data FROM entities WHERE kind = 'session' AND id = ?")
            .bind(&source.id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(internal)?;
    let current: Session =
        serde_json::from_str(&data.ok_or_else(|| not_found("会话不存在"))?).map_err(internal)?;
    let current_seq: i64 =
        sqlx::query_scalar("SELECT COALESCE(MAX(seq), 0) FROM session_events WHERE session_id = ?")
            .bind(&source.id)
            .fetch_one(&mut *tx)
            .await
            .map_err(internal)?;
    if current.updated_at != source.updated_at || current_seq != source_seq {
        return Err(conflict("对话已变更，请刷新后重试"));
    }

    let data = serde_json::to_string(destination).map_err(internal)?;
    let updated_at = destination.updated_at.to_rfc3339();
    if destination.id == source.id {
        // Rewind keeps the old events for audit, but the next native thread
        // must receive its own rules even if their contents did not change.
        Store::clear_memory_snapshot_on(&mut tx, &destination.id).await.map_err(internal)?;
        sqlx::query(
            "UPDATE entities SET data = ?, updated_at = ? WHERE kind = 'session' AND id = ?",
        )
        .bind(data)
        .bind(updated_at)
        .bind(&destination.id)
        .execute(&mut *tx)
        .await
        .map_err(internal)?;
    } else {
        sqlx::query(
            "INSERT INTO entities (kind, id, data, updated_at) VALUES ('session', ?, ?, ?)",
        )
        .bind(&destination.id)
        .bind(data)
        .bind(updated_at)
        .execute(&mut *tx)
        .await
        .map_err(internal)?;
    }
    for event in events {
        sqlx::query("INSERT INTO session_events (id, session_id, seq, data, created_at) VALUES (?, ?, ?, ?, ?)")
            .bind(&event.id).bind(&event.session_id).bind(event.seq)
            .bind(serde_json::to_string(event).map_err(internal)?)
            .bind(event.created_at.to_rfc3339()).execute(&mut *tx).await.map_err(internal)?;
    }
    tx.commit().await.map_err(internal)
}
