//! Server-owned evidence for one automatic result from a Lark group start.

use crate::Store;
use agenta_protocol::{Agent, BotBinding};
use anyhow::Result;
use serde::Serialize;
use sqlx::SqliteConnection;

#[derive(PartialEq, Eq, Serialize)]
struct Binding<'a> {
    profile: &'a str,
    owner: &'a str,
    chat_id: &'a str,
    bot_open_id: &'a str,
    route: &'a agenta_protocol::BotRoute,
    group_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    project: Option<&'a agenta_protocol::LarkProjectTarget>,
}

impl<'a> Binding<'a> {
    fn enabled(bot: &'a BotBinding) -> Option<Self> {
        let trigger = bot
            .group_trigger
            .as_ref()
            .filter(|trigger| trigger.auto_reply_result)?;
        let owner = bot.owner_open_id.as_deref()?.trim();
        (!owner.is_empty()).then_some(Self {
            profile: bot.lark_profile.trim(),
            owner,
            chat_id: &trigger.chat_id,
            bot_open_id: &trigger.bot_open_id,
            route: &bot.route_to,
            group_id: bot.group_id.as_deref(),
            project: trigger.project.as_ref(),
        })
    }
}

/// Called by ingress only, with the binding that authenticated the group
/// message. Recheck it under the same write lock as the Todo and start event.
pub async fn record_start_on(
    conn: &mut SqliteConnection,
    todo_id: &str,
    bot_agent_id: &str,
    authenticated_bot: &BotBinding,
    message_id: &str,
) -> Result<()> {
    let Some(binding) = Binding::enabled(authenticated_bot) else {
        return Ok(());
    };
    let agent: Option<Agent> = Store::get_on(&mut *conn, "agent", bot_agent_id).await?;
    if agent
        .as_ref()
        .filter(|agent| !agent.archived)
        .and_then(|agent| agent.bot.as_ref())
        .and_then(Binding::enabled)
        .as_ref()
        == Some(&binding)
    {
        sqlx::query(
            "INSERT INTO lark_result_starts(todo_id, bot_agent_id, binding, message_id)
             VALUES(?, ?, ?, ?)",
        )
        .bind(todo_id)
        .bind(bot_agent_id)
        .bind(serde_json::to_string(&binding)?)
        .bind(message_id)
        .execute(conn)
        .await?;
    }
    Ok(())
}

pub(crate) async fn revoke_changed_on(
    conn: &mut SqliteConnection,
    bot_agent_id: &str,
    bot: Option<&BotBinding>,
) -> Result<()> {
    let binding = bot
        .and_then(Binding::enabled)
        .map(|binding| serde_json::to_string(&binding))
        .transpose()?;
    // Revocation survives re-enabling the switch or restoring an old binding.
    sqlx::query(
        "UPDATE lark_result_starts SET revoked=1
         WHERE bot_agent_id=? AND revoked=0 AND binding IS NOT ?",
    )
    .bind(bot_agent_id)
    .bind(binding)
    .execute(conn)
    .await?;
    Ok(())
}

pub(crate) async fn authorized_target_on(
    conn: &mut SqliteConnection,
    todo_id: &str,
) -> Result<Option<(String, String)>> {
    let evidence: Option<(String, String, String)> = sqlx::query_as(
        "SELECT bot_agent_id, binding, message_id FROM lark_result_starts
         WHERE todo_id=? AND revoked=0",
    )
    .bind(todo_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some((agent_id, original_binding, message_id)) = evidence else {
        return Ok(None);
    };
    let agent: Option<Agent> = Store::get_on(conn, "agent", &agent_id).await?;
    let Some(binding) = agent
        .as_ref()
        .filter(|agent| !agent.archived)
        .and_then(|agent| agent.bot.as_ref())
        .and_then(Binding::enabled)
    else {
        return Ok(None);
    };
    Ok((original_binding == serde_json::to_string(&binding)?)
        .then(|| (binding.profile.to_owned(), message_id)))
}
