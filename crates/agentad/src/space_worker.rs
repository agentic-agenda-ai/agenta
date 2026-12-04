mod followup;
#[cfg(test)]
mod tests;
mod transport;

use crate::{rpc, state::AppState};
use agenta_protocol::{
    Agent, CreateSessionParams, RpcError, RuntimeKind, ServerEvent, SessionEvent, SessionEventKind,
    SessionStatus, SpaceWorkerConnectParams, SpaceWorkerConnection, SpaceWorkerConnectionParams,
    SpaceWorkerConnectionStatus as ConnectionStatus, SpaceWorkerPublishParams,
    SpaceWorkerRespondParams, SpaceWorkerRun, SpaceWorkerRunStatus as RunStatus, Workspace,
    WorkspaceKind,
};
use anyhow::{bail, Context, Result};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    io::{ErrorKind, Write},
    os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::sync::watch;
use transport::Error as HubError;
use url::Url;
use uuid::Uuid;

const MAX_FAILURES: u32 = 5;
const MAX_RESULT: usize = 4000;
const SHARED_SESSION_SUFFIX: &str = "-space-worker";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Accepted {
    credential: String,
    agent_id: String,
    project_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Claim {
    run_id: String,
    lease_id: String,
    title: String,
    description: String,
    done_when: String,
    todo_id: Option<String>,
    followup_note: Option<String>,
    resume_run_id: Option<String>,
    project_id: Option<String>,
}

#[derive(Deserialize)]
struct Reply<T> {
    result: T,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Scope {
    id: String,
    path: String,
    kind: WorkspaceKind,
}

#[derive(Serialize, Deserialize)]
struct Outcome {
    status: String,
    result: String,
}

#[derive(Serialize, Deserialize)]
struct Assignment {
    view: SpaceWorkerRun,
    lease_id: String,
    outcome: Option<Outcome>,
    #[serde(default)]
    report_start: bool,
    #[serde(default)]
    todo_id: Option<String>,
    #[serde(default)]
    resume_run_id: Option<String>,
    #[serde(default)]
    after_seq: Option<i64>,
}

impl Assignment {
    fn active(&self) -> bool {
        matches!(
            self.view.status,
            RunStatus::Pending
                | RunStatus::Starting
                | RunStatus::Running
                | RunStatus::Ready
                | RunStatus::Sending
        )
    }

    fn reject(&mut self, reason: &str) {
        self.view.status = RunStatus::Sending;
        self.view.problem = Some(reason.into());
        self.outcome = Some(Outcome {
            status: "failed".into(),
            result: reason.into(),
        });
    }
}

#[derive(Serialize, Deserialize)]
struct Connection {
    id: String,
    source: String,
    #[serde(default)]
    project_id: Option<String>,
    agent_id: String,
    remote_agent_id: String,
    runtime: RuntimeKind,
    scope: Option<Scope>,
    credential: Option<String>,
    status: ConnectionStatus,
    failures: u32,
    retry_at: Option<DateTime<Utc>>,
    seen: HashSet<String>,
    #[serde(default)]
    published: HashMap<String, followup::Published>,
    run: Option<Assignment>,
}

impl Connection {
    fn view(&self) -> SpaceWorkerConnection {
        SpaceWorkerConnection {
            id: self.id.clone(),
            source: self.source.clone(),
            project_id: self.project_id.clone(),
            agent_id: self.agent_id.clone(),
            runtime: self.runtime,
            workspace_path: self.scope.as_ref().map(|scope| scope.path.clone()),
            status: self.status,
            run: self.run.as_ref().map(|run| run.view.clone()),
        }
    }

    fn active(&self) -> Option<&Assignment> {
        self.run.as_ref().filter(|run| run.active())
    }

    fn active_mut(&mut self) -> Option<&mut Assignment> {
        self.run.as_mut().filter(|run| run.active())
    }

    async fn request<T: serde::de::DeserializeOwned>(
        &self,
        body: Value,
    ) -> std::result::Result<T, HubError> {
        let source = Url::parse(&self.source).map_err(|_| HubError::InvalidReply)?;
        let token = self.credential.as_deref().ok_or(HubError::Authorization)?;
        transport::post(&source, "worker", token, &body).await
    }

    async fn renew(&self, run: &Assignment, started: bool) -> std::result::Result<(), HubError> {
        let mut body =
            json!({"operation": "heartbeat", "runId": run.view.run_id, "leaseId": run.lease_id});
        if started {
            body["started"] = json!(true);
        }
        let _: Reply<Value> = self.request(body).await?;
        Ok(())
    }
}

pub(crate) fn is_shared_session(id: &str) -> bool {
    id.ends_with(SHARED_SESSION_SUFFIX)
}

fn path(state: &AppState) -> PathBuf {
    state.home.join("space-worker")
}

fn load(state: &AppState) -> Result<Vec<Connection>> {
    let directory = path(state);
    match std::fs::symlink_metadata(&directory) {
        Ok(metadata) if metadata.is_dir() && metadata.permissions().mode() & 0o077 == 0 => {}
        Ok(_) => bail!("协作空间凭证目录权限无效"),
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error.into()),
    }
    let file = directory.join("connections.json");
    match std::fs::symlink_metadata(&file) {
        Ok(metadata) if metadata.is_file() && metadata.permissions().mode() & 0o077 == 0 => {}
        Ok(_) => bail!("协作空间凭证文件权限无效"),
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error.into()),
    }
    let data = std::fs::read(file)?;
    serde_json::from_slice(&data).map_err(|_| anyhow::anyhow!("协作空间连接记录无法读取"))
}

fn save(state: &AppState, connections: &[Connection]) -> Result<()> {
    let directory = path(state);
    if !directory.exists() {
        std::fs::DirBuilder::new().mode(0o700).create(&directory)?;
    }
    let temporary = directory.join(format!("connections-{}.tmp", Uuid::new_v4()));
    let persist = || -> Result<()> {
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&temporary)?;
        file.write_all(&serde_json::to_vec(connections)?)?;
        file.sync_all()?;
        std::fs::rename(&temporary, directory.join("connections.json"))?;
        std::fs::File::open(&directory)?.sync_all()?;
        Ok(())
    };
    let result = persist();
    if result.is_err() {
        let _ = std::fs::remove_file(temporary);
    }
    result
}

fn changed(state: &AppState) {
    state.broadcast(ServerEvent::SpaceWorkerChanged);
}

pub(crate) fn recover(state: &AppState) -> Result<()> {
    let mut connections = load(state)?;
    let mut dirty = false;
    for peer in &mut connections {
        if peer.status == ConnectionStatus::Online {
            peer.status = ConnectionStatus::Reconnecting;
            dirty = true;
        }
    }
    if dirty {
        save(state, &connections)?;
    }
    Ok(())
}

pub(crate) async fn clear(state: &AppState) -> Result<()> {
    match tokio::fs::remove_dir_all(path(state)).await {
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        result => result?,
    }
    changed(state);
    Ok(())
}

async fn local_agent(state: &AppState, id: &str) -> Result<Agent> {
    state
        .store
        .get_agent(id)
        .await?
        .filter(|agent| {
            agent
                .permissions
                .allowed_machines
                .iter()
                .any(|machine| machine == "local")
        })
        .context("所选 Agent 未授权在本机运行")
}

async fn local_workspace(state: &AppState, id: &str) -> Result<(Workspace, String)> {
    let workspace = state
        .store
        .get_workspace(id)
        .await?
        .context("本地工作区不存在")?;
    if !Path::new(&workspace.path).is_absolute() {
        bail!("本地工作区需要绝对路径");
    }
    let canonical = tokio::fs::canonicalize(&workspace.path)
        .await
        .context("本地工作目录不可用")?;
    if !tokio::fs::metadata(&canonical).await?.is_dir() {
        bail!("本地工作目录不可用");
    }
    let canonical = canonical
        .into_os_string()
        .into_string()
        .map_err(|_| anyhow::anyhow!("本地工作目录不是有效路径"))?;
    Ok((workspace, canonical))
}

async fn check_scope(state: &AppState, connection: &Connection) -> Result<()> {
    let agent = local_agent(state, &connection.agent_id).await?;
    if agent.runtime != connection.runtime {
        bail!("本机 Agent 的运行时已变更，请重新接入");
    }
    if let Some(scope) = &connection.scope {
        let (workspace, canonical) = local_workspace(state, &scope.id).await?;
        if workspace.kind != scope.kind || canonical != scope.path {
            bail!("工作目录已变更，请重新接入");
        }
    }
    Ok(())
}

async fn connect(
    state: &AppState,
    connections: &mut Vec<Connection>,
    params: SpaceWorkerConnectParams,
) -> Result<()> {
    let invite = transport::invite(&params.invite_url)
        .context("请输入可信的 Agent 邀请链接，HTTPS 或本机回环 HTTP")?;
    let project_id = params
        .project_id
        .map(|id| Uuid::parse_str(&id).map(|id| id.to_string()))
        .transpose()
        .context("项目标识无效")?;
    if let (Some(selected), Some(invited)) = (&project_id, &invite.project_id) {
        anyhow::ensure!(selected == invited, "邀请链接与所选项目不一致");
    }
    let project_id = project_id.or(invite.project_id);
    let agent = local_agent(state, &params.agent_id).await?;
    let scope = match params.workspace_id {
        Some(id) => {
            let (workspace, path) = local_workspace(state, &id).await?;
            Some(Scope {
                id,
                path,
                kind: workspace.kind,
            })
        }
        None => None,
    };
    let source = invite.source.as_str();
    let space = source.rsplit('/').next().expect("validated space path");
    if connections.iter().any(|peer| {
        peer.credential.is_some()
            && peer.agent_id == agent.id
            && peer.source.rsplit('/').next() == Some(space)
            && peer.project_id.as_deref().unwrap_or(space) == project_id.as_deref().unwrap_or(space)
    }) {
        bail!("该 Agent 已接入此协作项目");
    }
    let mut registration = json!({"name": agent.name, "runtime": agent.runtime});
    if let Some(id) = &project_id {
        registration["projectId"] = json!(id);
    }
    let accepted: Accepted =
        transport::post(&invite.source, "agent-accept", &invite.token, &registration)
            .await
            .map_err(anyhow::Error::msg)?;
    if !transport::bearer(&accepted.credential)
        || accepted.agent_id.is_empty()
        || accepted.project_id != project_id
    {
        bail!("协作空间服务器 返回了无效凭证");
    }
    let seen = connections
        .iter()
        .filter(|peer| peer.source == source && peer.remote_agent_id == accepted.agent_id)
        .flat_map(|peer| peer.seen.iter().cloned())
        .collect();
    connections.push(Connection {
        id: Uuid::new_v4().to_string(),
        source: source.into(),
        project_id,
        agent_id: agent.id,
        remote_agent_id: accepted.agent_id,
        runtime: agent.runtime,
        scope,
        credential: Some(accepted.credential),
        status: ConnectionStatus::Reconnecting,
        failures: 0,
        retry_at: None,
        seen,
        published: HashMap::new(),
        run: None,
    });
    Ok(())
}

async fn stop_session(state: &AppState, run: &Assignment) -> Result<()> {
    let Some(id) = run.view.session_id.as_ref() else {
        return Ok(());
    };
    let _update = state.session_updates.lock().await;
    let Some(session) = state.store.get_session(id).await? else {
        return Ok(());
    };
    if matches!(
        session.status,
        SessionStatus::Archived | SessionStatus::Completed
    ) && run.after_seq.is_none()
    {
        return Ok(());
    }
    crate::conversation_queue::pause(state, id)
        .await
        .map_err(|error| anyhow::anyhow!(error.message))?;
    state.runtime_manager.stop_for_history(id).await?;
    let mut event = SessionEvent::new(id, 0, SessionEventKind::Status).status("interrupted");
    crate::events::record_locked(state, &mut event, true).await
}

async fn hub_failure(state: &AppState, peer: &mut Connection, error: HubError) -> Result<()> {
    if error == HubError::Authorization
        || (matches!(error, HubError::Stale | HubError::InvalidRequest) && peer.active().is_some())
    {
        if let Some(run) = peer.active_mut() {
            stop_session(state, run).await?;
            run.view.status = RunStatus::LeaseLost;
            run.view.problem = Some(error.to_string());
            run.outcome = None;
        }
        if error == HubError::Authorization {
            peer.status = ConnectionStatus::Revoked;
            peer.credential = None;
        } else {
            peer.status = ConnectionStatus::Reconnecting;
        }
        return Ok(());
    }

    peer.failures += 1;
    peer.retry_at = Some(Utc::now() + chrono::Duration::seconds(2_i64.pow(peer.failures.min(5))));
    peer.status = if peer.failures >= MAX_FAILURES {
        ConnectionStatus::Paused
    } else {
        ConnectionStatus::Reconnecting
    };
    if peer.failures >= 2 {
        if let Some(run) = peer
            .active_mut()
            .filter(|run| matches!(run.view.status, RunStatus::Starting | RunStatus::Running))
        {
            stop_session(state, run).await?;
            run.reject("与协作空间服务器的连接中断，本机会话已停止");
        }
    }
    Ok(())
}

async fn observe_session(state: &AppState, run: &mut Assignment) -> Result<()> {
    if !matches!(
        run.view.status,
        RunStatus::Starting | RunStatus::Running | RunStatus::Ready
    ) {
        return Ok(());
    }
    let _update = state.session_updates.lock().await;
    let id = run.view.session_id.as_deref().context("缺少本机会话 ID")?;
    let Some(session) = state.store.get_session(id).await? else {
        run.reject("本机会话未启动或已移除");
        return Ok(());
    };
    if matches!(
        session.status,
        SessionStatus::Starting | SessionStatus::Running | SessionStatus::WaitingApproval
    ) || session.pending_approval.is_some()
    {
        run.view.status = if session.status == SessionStatus::Starting {
            RunStatus::Starting
        } else {
            RunStatus::Running
        };
        run.view.summary = None;
        return Ok(());
    }

    let events = state.store.list_events(id, run.after_seq).await?;
    if run.after_seq.is_some() {
        return followup::observe_continuation(state, run, &session, &events).await;
    }
    if let Some(turn) = events.iter().rposition(|event| {
        event.kind == SessionEventKind::TurnCompleted
            && matches!(event.status.as_deref(), Some("completed" | "end_turn"))
    }) {
        // Recover a persisted completed turn even if daemon startup interrupted the idle session.
        let last_start = events
            .iter()
            .rposition(|event| event.kind == SessionEventKind::TurnStarted);
        if last_start.is_none_or(|start| start < turn)
            && !matches!(
                session.status,
                SessionStatus::Failed | SessionStatus::Archived
            )
        {
            run.view.status = RunStatus::Ready;
            let start = last_start.map_or(0, |index| index + 1);
            run.view.summary = events[start..turn]
                .iter()
                .rev()
                .find(|event| event.kind == SessionEventKind::AssistantMessage)
                .and_then(|event| event.text.as_ref())
                .map(|text| text.chars().take(MAX_RESULT).collect());
            return Ok(());
        }
    }
    if matches!(
        session.status,
        SessionStatus::Failed
            | SessionStatus::Interrupted
            | SessionStatus::Archived
            | SessionStatus::Completed
    ) || !state.runtime_manager.is_running(id).await
    {
        run.reject("本机会话未正常完成，请在 Agenta 检查会话");
    }
    Ok(())
}

fn connected(peer: &mut Connection) {
    peer.status = ConnectionStatus::Online;
    peer.failures = 0;
    peer.retry_at = None;
}

fn receive_claim(peer: &mut Connection, claim: Claim, report_start: bool) -> Result<()> {
    anyhow::ensure!(
        claim.project_id == peer.project_id,
        "执行任务与本机项目授权不一致"
    );
    if claim.run_id.is_empty()
        || claim.lease_id.is_empty()
        || claim.run_id.len() > 128
        || claim.lease_id.len() > 512
    {
        bail!("协作空间服务器返回无效的执行标识");
    }
    let valid = !claim.title.trim().is_empty()
        && claim.title.chars().count() <= 300
        && claim.description.chars().count() <= 16000
        && claim.done_when.chars().count() <= 8000
        && claim.followup_note.as_ref().is_none_or(|note| {
            report_start
                && !note.trim().is_empty()
                && note.chars().count() <= MAX_RESULT
                && claim.todo_id.as_ref().is_some_and(|id| !id.is_empty())
        });
    let mut run = Assignment {
        view: SpaceWorkerRun {
            run_id: claim.run_id,
            title: claim.title.chars().take(300).collect(),
            description: claim.description.chars().take(16000).collect(),
            done_when: claim.done_when.chars().take(8000).collect(),
            session_id: None,
            status: RunStatus::Pending,
            problem: None,
            summary: None,
            followup_note: claim.followup_note.filter(|_| valid),
        },
        lease_id: claim.lease_id,
        outcome: None,
        report_start,
        todo_id: claim.todo_id,
        resume_run_id: claim.resume_run_id,
        after_seq: None,
    };
    if !peer.seen.insert(run.view.run_id.clone()) {
        run.reject("本机已有该执行记录，请在空间重新指派");
    } else if !valid {
        run.reject("任务标题或正文超出本机可接收范围");
    }
    peer.run = Some(run);
    Ok(())
}

async fn tick_peer(state: &AppState, peer: &mut Connection) -> Result<()> {
    if peer.active().is_some_and(|run| run.outcome.is_none()) {
        if check_scope(state, peer).await.is_err() {
            let run = peer.active_mut().expect("active run");
            stop_session(state, run).await?;
            run.reject("本机 Agent 或执行目录授权已变更，请重新接入");
        }
    }
    if let Some(run) = peer.active_mut() {
        observe_session(state, run).await?;
    }
    if let Some(run) = peer.active().filter(|run| run.outcome.is_some()) {
        let outcome = run.outcome.as_ref().expect("outcome checked");
        let body = json!({
            "operation": "result", "runId": run.view.run_id, "leaseId": run.lease_id,
            "status": outcome.status, "result": outcome.result,
        });
        return match peer.request::<Reply<Value>>(body).await {
            Ok(_) => {
                connected(peer);
                let run = peer.run.as_mut().expect("active run");
                let outcome = run.outcome.take().expect("outcome checked");
                run.view.status = if outcome.status == "in_review" {
                    followup::remember_published(
                        &mut peer.published,
                        &peer.scope,
                        &peer.project_id,
                        &peer.remote_agent_id,
                        run,
                    );
                    RunStatus::Published
                } else {
                    RunStatus::Failed
                };
                Ok(())
            }
            Err(error) => hub_failure(state, peer, error).await,
        };
    }
    if let Some(run) = peer.active() {
        // A fast first turn can reach Ready between polls. In either case the
        // runtime has started, and the same lease can retry an unacknowledged report.
        let started =
            run.report_start && matches!(run.view.status, RunStatus::Running | RunStatus::Ready);
        let mut renewal = peer.renew(run, started).await;
        if started && renewal == Err(HubError::InvalidRequest) {
            // A rolled-back Hub rejects the added field before touching the lease.
            renewal = peer.renew(run, false).await;
        }
        return match renewal {
            Ok(()) => {
                if started {
                    peer.active_mut().expect("active run").report_start = false;
                }
                connected(peer);
                Ok(())
            }
            Err(error) => hub_failure(state, peer, error).await,
        };
    }

    if let Err(error) = check_scope(state, peer).await {
        peer.status = ConnectionStatus::Paused;
        tracing::warn!(%error, "shared Agent scope unavailable");
        return Ok(());
    }
    let capability = match peer
        .request::<Reply<Value>>(json!({"operation": "heartbeat"}))
        .await
    {
        Ok(reply) => reply.result,
        Err(error) => return hub_failure(state, peer, error).await,
    };
    let mut deferred_start = capability["deferredStart"] == true;
    let mut body = json!({"operation": "claim"});
    if let Some(id) = &peer.project_id {
        body["projectId"] = json!(id);
    }
    if deferred_start {
        body["deferredStart"] = json!(true);
        if capability["followups"] == true {
            body["followups"] = json!(true);
        }
    }
    let mut reply = peer.request::<Reply<Option<Claim>>>(body.clone()).await;
    if deferred_start && matches!(reply, Err(HubError::InvalidRequest)) {
        // JSON rejection is pre-mutation. A lost or invalid reply might have granted a lease.
        deferred_start = false;
        let fields = body.as_object_mut().expect("claim object");
        fields.remove("deferredStart");
        fields.remove("followups");
        reply = peer.request(body).await;
    }
    match reply {
        Ok(reply) => {
            if let Some(claim) = reply.result {
                if receive_claim(peer, claim, deferred_start).is_err() {
                    return hub_failure(state, peer, HubError::InvalidReply).await;
                }
            }
            connected(peer);
            Ok(())
        }
        Err(error) => hub_failure(state, peer, error).await,
    }
}

pub(crate) async fn run(state: AppState, mut stop: watch::Receiver<bool>) {
    let mut interval = tokio::time::interval(Duration::from_secs(4));
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        tokio::select! {
            biased;
            _ = stop.changed() => break,
            _ = interval.tick() => {
                if let Err(error) = tick(&state).await {
                    tracing::warn!(%error, "space worker update failed");
                }
            }
        }
    }
}

async fn tick(state: &AppState) -> Result<()> {
    let ids = load(state)?
        .into_iter()
        .map(|peer| peer.id)
        .collect::<Vec<_>>();
    for id in ids {
        let _updates = state.space_worker_updates.lock().await;
        let mut connections = load(state)?;
        let Some(peer) = connections.iter_mut().find(|peer| peer.id == id) else {
            continue;
        };
        if peer.credential.is_none()
            || peer.status == ConnectionStatus::Paused
            || peer.retry_at.is_some_and(|retry_at| retry_at > Utc::now())
        {
            continue;
        }
        let before = serde_json::to_vec(&peer)?;
        if let Err(error) = tick_peer(state, peer).await {
            tracing::warn!(%error, "space worker peer update failed");
        }
        if before != serde_json::to_vec(&peer)? {
            save(state, &connections)?;
            changed(state);
        }
    }
    Ok(())
}

fn rpc_params<T: serde::de::DeserializeOwned>(params: Option<Value>) -> Result<T, RpcError> {
    rpc::parse(params).map_err(|_| rpc::invalid_params("协作空间 Agent 请求参数无效"))
}

fn find_peer<'a>(
    connections: &'a mut [Connection],
    id: &str,
) -> Result<&'a mut Connection, RpcError> {
    connections
        .iter_mut()
        .find(|peer| peer.id == id)
        .ok_or_else(|| rpc::not_found("协作空间连接不存在"))
}

fn expected(peer: &Connection, id: &str, status: RunStatus) -> Result<(), RpcError> {
    if peer
        .active()
        .is_none_or(|run| run.view.run_id != id || run.view.status != status)
        || peer.credential.is_none()
    {
        return Err(rpc::conflict("任务状态已更新，请刷新后再试"));
    }
    Ok(())
}

pub(crate) async fn dispatch(
    state: &AppState,
    method: &str,
    params: Option<Value>,
) -> Result<Value, RpcError> {
    if method == "spaceWorker.list" {
        return rpc::to_value(
            load(state)
                .map_err(rpc::internal)?
                .iter()
                .map(Connection::view)
                .collect::<Vec<_>>(),
        );
    }
    let state = state.clone();
    let method = method.to_owned();
    // A renderer closing its request must not cancel invite redemption or local session creation.
    tokio::spawn(async move { mutate(&state, &method, params).await })
        .await
        .map_err(rpc::internal)?
}

async fn mutate(state: &AppState, method: &str, params: Option<Value>) -> Result<Value, RpcError> {
    let _updates = state.space_worker_updates.lock().await;
    let mut connections = load(state).map_err(rpc::internal)?;
    match method {
        "spaceWorker.connect" => {
            if params
                .as_ref()
                .and_then(|value| value.get("workspaceId"))
                .is_none()
            {
                return Err(rpc::invalid_params("请选择本地工作区或临时目录"));
            }
            connect(state, &mut connections, rpc_params(params)?)
                .await
                .map_err(rpc::invalid_params)?;
        }
        "spaceWorker.disconnect" => {
            let params: SpaceWorkerConnectionParams = rpc_params(params)?;
            let peer = find_peer(&mut connections, &params.connection_id)?;
            if let Some(run) = peer.active_mut() {
                stop_session(state, run).await.map_err(rpc::internal)?;
                run.view.status = RunStatus::LeaseLost;
                run.view.problem =
                    Some("已停止共享，协作空间服务器将在租约到期后将 Agent 标为离线".into());
                run.outcome = None;
            }
            peer.credential = None;
            peer.status = ConnectionStatus::Disconnected;
        }
        "spaceWorker.resume" => {
            let params: SpaceWorkerConnectionParams = rpc_params(params)?;
            let peer = find_peer(&mut connections, &params.connection_id)?;
            if peer.status != ConnectionStatus::Paused || peer.credential.is_none() {
                return Err(rpc::conflict("此连接不可重试"));
            }
            if peer.active().is_none() {
                check_scope(state, peer)
                    .await
                    .map_err(rpc::invalid_params)?;
            }
            connected(peer);
            peer.status = ConnectionStatus::Reconnecting;
        }
        "spaceWorker.respond" => {
            let params: SpaceWorkerRespondParams = rpc_params(params)?;
            if params.accept {
                return start(state, &mut connections, params).await;
            }
            let peer = find_peer(&mut connections, &params.connection_id)?;
            expected(peer, &params.run_id, RunStatus::Pending)?;
            peer.active_mut()
                .expect("pending run")
                .reject("成员在本机拒绝了任务");
        }
        "spaceWorker.publish" => {
            let params: SpaceWorkerPublishParams = rpc_params(params)?;
            let result = params.result.trim();
            if result.is_empty() || result.chars().count() > MAX_RESULT {
                return Err(rpc::invalid_params("请输入 1 到 4000 字的结果"));
            }
            let peer = find_peer(&mut connections, &params.connection_id)?;
            expected(peer, &params.run_id, RunStatus::Ready)?;
            if peer.status == ConnectionStatus::Paused {
                return Err(rpc::conflict("请先恢复与协作空间服务器的连接"));
            }
            let run = peer.active_mut().expect("reviewable run");
            observe_session(state, run).await.map_err(rpc::internal)?;
            if run.view.followup_note.is_some() && run.report_start {
                return Err(rpc::conflict("请等待服务器确认本轮跟进已开始"));
            }
            if run.view.status != RunStatus::Ready {
                return Err(rpc::conflict("本机会话状态已更新，请刷新后再试"));
            }
            run.outcome = Some(Outcome {
                status: "in_review".into(),
                result: result.into(),
            });
            run.view.status = RunStatus::Sending;
        }
        _ => return Err(rpc::not_found("未知协作空间 Agent 操作")),
    }
    save(state, &connections).map_err(rpc::internal)?;
    changed(state);
    Ok(json!({"ok": true}))
}

async fn start(
    state: &AppState,
    connections: &mut [Connection],
    params: SpaceWorkerRespondParams,
) -> Result<Value, RpcError> {
    let peer = find_peer(connections, &params.connection_id)?;
    expected(peer, &params.run_id, RunStatus::Pending)?;
    if peer.status != ConnectionStatus::Online {
        return Err(rpc::conflict("请等待协作空间服务器在线后再开始"));
    }
    let local_agent_id = peer.agent_id.clone();
    if connections.iter().any(|other| {
        other.id != params.connection_id
            && other.agent_id == local_agent_id
            && other
                .active()
                .is_some_and(|run| run.view.session_id.is_some())
    }) {
        return Err(rpc::conflict("该 Agent 已在处理另一条协作空间任务"));
    }
    let peer = find_peer(connections, &params.connection_id)?;
    if let Err(error) = peer.renew(peer.active().expect("pending run"), false).await {
        hub_failure(state, peer, error)
            .await
            .map_err(rpc::internal)?;
        save(state, connections).map_err(rpc::internal)?;
        changed(state);
        return Err(rpc::conflict(error));
    }
    let _session_update = state.session_updates.lock().await;
    check_scope(state, peer)
        .await
        .map_err(rpc::invalid_params)?;
    let workspace_id = peer.scope.as_ref().map(|scope| scope.id.clone());
    let prior = followup::original_session(state, peer, params.start_fresh == Some(true)).await?;
    let run = peer.active_mut().expect("pending run");
    let session_id = prior
        .as_ref()
        .map(|(session, _)| session.id.clone())
        .unwrap_or_else(|| format!("{}{SHARED_SESSION_SUFFIX}", Uuid::new_v4()));
    let task = json!({
        "title": run.view.title,
        "goal": run.view.description,
        "criteria": run.view.done_when,
        "followup": run.view.followup_note,
    });
    let prompt = format!("下面是已由本机用户确认的协作空间任务。请在当前工作目录内按目标与完成标准执行，遵守本机审批，并在回合结束时给出简短结果供成员审阅。\n\n{task}");
    if let Some((session, after_seq)) = prior {
        run.after_seq = Some(after_seq);
        run.view.session_id = Some(session_id.clone());
        run.view.status = RunStatus::Starting;
        let queue_id = followup::message_key(run);
        save(state, connections).map_err(rpc::internal)?;
        changed(state);
        if let Err(error) = followup::continue_session(state, &session, prompt, queue_id).await {
            let peer = find_peer(connections, &params.connection_id)?;
            peer.active_mut()
                .expect("starting run")
                .reject("原会话续跑未能确认，请检查原会话后重新派工");
            save(state, connections).map_err(rpc::internal)?;
            changed(state);
            return Err(error);
        }
        return Ok(json!({"sessionId": session_id}));
    }
    let create: CreateSessionParams = rpc::parse(Some(json!({
        "agentId": local_agent_id,
        "workspaceId": workspace_id,
        "temporaryWorkspace": workspace_id.is_none(),
        "title": run.view.title,
        "requestId": session_id,
        "initialPrompt": prompt,
    })))?;
    run.view.session_id = Some(session_id.clone());
    run.view.status = RunStatus::Starting;
    save(state, connections).map_err(rpc::internal)?;
    changed(state);

    if let Err(error) = rpc::create_session_locked(state, create, session_id.clone()).await {
        let peer = find_peer(connections, &params.connection_id)?;
        let run = peer.active_mut().expect("starting run");
        if state
            .store
            .get_session(&session_id)
            .await
            .map_err(rpc::internal)?
            .is_none()
        {
            run.view.session_id = None;
        }
        run.reject("本机会话无法启动，请检查所选 Agent 和工作区");
        save(state, connections).map_err(rpc::internal)?;
        changed(state);
        return Err(error);
    }
    Ok(json!({"sessionId": session_id}))
}
