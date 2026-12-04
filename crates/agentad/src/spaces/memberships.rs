use super::{credentials, owner_error};
use crate::{rpc, space_worker::transport, state::AppState};
use agenta_core::spaces;
use agenta_protocol::{JoinSpaceParams, JoinSpaceResult, RpcError, SpaceSummary};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{io::ErrorKind, path::PathBuf};
use url::Url;
use uuid::Uuid;

#[derive(Serialize, Deserialize)]
struct Membership {
    space: SpaceSummary,
    source: String,
    credential: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Redemption {
    credential: String,
    space: Option<SpaceSummary>,
    project_id: Option<Uuid>,
}

#[derive(Deserialize)]
struct MemberReply {
    result: Value,
}

fn path(state: &AppState) -> PathBuf {
    state.home.join("space-members")
}

fn load(state: &AppState) -> Result<Vec<Membership>, RpcError> {
    credentials::load(&path(state)).map_err(|_| rpc::internal("无法读取本机协作空间凭证"))
}

fn save(state: &AppState, memberships: &[Membership]) -> Result<(), RpcError> {
    credentials::save(&path(state), memberships)
        .map_err(|_| rpc::internal("无法保存本机协作空间凭证"))
}

pub(super) async fn list(state: &AppState) -> Result<Vec<SpaceSummary>, RpcError> {
    let mut spaces = spaces::list(&state.store).await.map_err(owner_error)?;
    for membership in load(state)? {
        if !spaces.iter().any(|space| space.id == membership.space.id) {
            spaces.push(membership.space);
        }
    }
    Ok(spaces)
}

// app.reset holds the connection update lock while clearing local credentials.
pub(crate) async fn clear(state: &AppState) -> std::io::Result<()> {
    match tokio::fs::remove_dir_all(path(state)).await {
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

pub(super) async fn join(
    state: &AppState,
    params: JoinSpaceParams,
) -> Result<JoinSpaceResult, RpcError> {
    let (id, invite) = transport::member_invite(&params.invite_url)
        .filter(|(_, invite)| invite.token.len() == 72)
        .ok_or_else(|| rpc::invalid_params("请输入有效的协作空间成员邀请链接。"))?;
    let id = id.to_string();
    let _connections = state.space_worker_updates.lock().await;
    if spaces::is_local(&state.store, &id)
        .await
        .map_err(owner_error)?
    {
        return Err(rpc::conflict("此空间由本机管理，可从侧栏直接打开。"));
    }
    let mut entries = load(state)?;
    let existing = entries.iter().position(|entry| entry.space.id == id);
    if let Some(index) = existing {
        let entry = &entries[index];
        if entry.source != invite.source.as_str() {
            return Err(rpc::conflict("此空间已绑定另一个协作服务器地址。"));
        }
        match entry.request("space.get", json!({})).await {
            Ok(value) => {
                let summary = summary(value, &id, &invite.token)?;
                entries[index].space = summary.clone();
                save(state, &entries)?;
                return Ok(JoinSpaceResult {
                    space: summary,
                    project_id: invite.project_id,
                });
            }
            Err(transport::Error::Authorization) => {} // A new invite can replace a revoked membership.
            Err(error) => return Err(member_error(error)),
        }
    }

    let redeemed: Redemption =
        transport::post_member(&invite.source, "join", &invite.token, &json!({}))
            .await
            .map_err(join_error)?;
    let secret = redeemed.credential;
    if secret.len() != 72 || !transport::bearer(&secret) || secret == invite.token {
        return Err(join_error(transport::Error::InvalidReply));
    }
    let space = redeemed.space.filter(|space| {
        space.id == id
            && !space.name.is_empty()
            && !space.name.contains(&secret)
            && !space.name.contains(&invite.token)
    });
    let has_summary = space.is_some();
    let membership = Membership {
        space: space.unwrap_or_else(|| SpaceSummary {
            id: id.clone(),
            name: "协作空间".into(),
        }),
        source: invite.source.to_string(),
        credential: secret,
    };
    let index = existing.unwrap_or(entries.len());
    if index == entries.len() {
        entries.push(membership);
    } else {
        entries[index] = membership;
    }
    // Older Hubs return only a credential. Save it before the separate read
    // so a connection loss after redemption cannot strand a consumed invite.
    save(state, &entries)?;
    if !has_summary {
        let value = entries[index]
            .request("space.get", json!({}))
            .await
            .map_err(member_error)?;
        entries[index].space = summary(value, &id, &invite.token)?;
        save(state, &entries)?;
    }
    Ok(JoinSpaceResult {
        space: entries[index].space.clone(),
        project_id: redeemed
            .project_id
            .map(|id| id.to_string())
            .or(invite.project_id),
    })
}

fn summary(value: Value, id: &str, invite: &str) -> Result<SpaceSummary, RpcError> {
    serde_json::from_value::<SpaceSummary>(value)
        .ok()
        .filter(|space| space.id == id && !space.name.is_empty() && !space.name.contains(invite))
        .ok_or_else(|| member_error(transport::Error::InvalidReply))
}

impl Membership {
    async fn request(&self, method: &str, params: Value) -> Result<Value, transport::Error> {
        let source = Url::parse(&self.source).map_err(|_| transport::Error::InvalidReply)?;
        let reply: MemberReply = transport::post_member(
            &source,
            "rpc",
            &self.credential,
            &json!({ "method": method, "params": params }),
        )
        .await?;
        // Never pass private membership credentials back even if a server
        // echoes an Authorization header in a successful response.
        if reply.result.to_string().contains(&self.credential) {
            return Err(transport::Error::InvalidReply);
        }
        Ok(reply.result)
    }
}

pub(super) async fn forward(
    state: &AppState,
    id: Uuid,
    method: &str,
    params: Value,
) -> Result<Value, RpcError> {
    let id = id.to_string();
    let membership = load(state)?
        .into_iter()
        .find(|entry| entry.space.id == id)
        .ok_or_else(|| rpc::not_found("协作空间不存在或尚未加入"))?;
    membership
        .request(method, params)
        .await
        .map_err(member_error)
}

fn join_error(error: transport::Error) -> RpcError {
    match error {
        transport::Error::Authorization => {
            rpc::conflict("成员邀请无效、已过期或已使用，请向空间所有者索取新邀请。")
        }
        _ => member_error(error),
    }
}

fn member_error(error: transport::Error) -> RpcError {
    use transport::Error::*;
    match error {
        Authorization => rpc::conflict("协作空间成员权限已失效，请向空间所有者索取新邀请。"),
        Stale | InvalidRequest => {
            rpc::conflict("协作空间服务器拒绝了此操作，请刷新并核对权限或 Todo 版本。")
        }
        Unavailable => rpc::internal("无法连接协作空间服务器"),
        InvalidReply => rpc::internal("协作空间服务器返回了无效响应"),
    }
}
