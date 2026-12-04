//! Sends what the outbox recorded.
//!
//! The worker runs on the scheduler loop, outside the session lock: a network
//! call must not hold up the timer. Success or failure is written back to the
//! delivery row and to the approval that asked for it.

use crate::AppState;
use agenta_core::outbox;
use agenta_protocol::{Delivery, DeliveryDestination, DeliveryState};
use anyhow::{anyhow, Result};
use chrono::{DateTime, Utc};
use serde_json::Value;

/// One tick sends at most this many messages, so a burst cannot starve the
/// timer or the queue worker.
const MAX_PER_TICK: usize = 8;

pub async fn tick(state: &AppState, now: DateTime<Utc>) -> Result<()> {
    for delivery in outbox::recover(&state.store, now).await? {
        tracing::warn!(id = %delivery.id, "投递结果未知，已停止重试");
        settle(state, &delivery, None).await;
    }
    for _ in 0..MAX_PER_TICK {
        let mut claimed = None;
        for destination in [DeliveryDestination::Lark, DeliveryDestination::Github] {
            claimed = outbox::claim(&state.store, destination, now).await?;
            if claimed.is_some() {
                break;
            }
        }
        let Some(delivery) = claimed else {
            break;
        };
        if let Err(error) = run(state, &delivery).await {
            tracing::warn!(%error, id = %delivery.id, "投递失败");
        }
    }
    Ok(())
}

async fn run(state: &AppState, delivery: &Delivery) -> Result<()> {
    match send(state, delivery).await {
        Ok(result) => {
            outbox::mark_sent(&state.store, &delivery.id, &result).await?;
            settle(state, delivery, Some(result)).await;
        }
        Err(error) => {
            let message = error.to_string();
            let stored = outbox::fail(&state.store, &delivery.id, &message, Utc::now()).await?;
            // Only a permanent failure is reported to the Agent; a retry would
            // otherwise produce one message per attempt.
            if stored.state == DeliveryState::Failed {
                settle(state, &stored, None).await;
            }
        }
    }
    Ok(())
}

async fn send(state: &AppState, delivery: &Delivery) -> Result<String> {
    match delivery.kind.as_str() {
        "lark_topic_reply" => {
            let cli = crate::state::find_lark_cli().ok_or_else(|| anyhow!("没有找到 lark-cli"))?;
            send_topic_reply(state, delivery, &cli).await
        }
        "lark_reply" => {
            let profile = text(&delivery.payload, "profile")?;
            let message_id = text(&delivery.payload, "messageId")?;
            let body = text(&delivery.payload, "text")?;
            let reply_in_thread = delivery.payload["replyInThread"].as_bool().unwrap_or_default();
            let cli = crate::state::find_lark_cli().ok_or_else(|| anyhow!("没有找到 lark-cli"))?;
            agenta_source::lark::reply(&cli, &profile, &message_id, &body, reply_in_thread).await?;
            Ok("已回复飞书消息".to_string())
        }
        "github_comment" => {
            let repo = text(&delivery.payload, "repo")?;
            let number = delivery
                .payload
                .get("number")
                .and_then(Value::as_u64)
                .ok_or_else(|| anyhow!("投递内容缺少 number"))?;
            let body = text(&delivery.payload, "body")?;
            agenta_source::github::comment(&repo, number, &body).await?;
            Ok(format!("已在 {repo}#{number} 留言"))
        }
        other => Err(anyhow!("未知的投递类型 {other}")),
    }
}

pub(crate) async fn send_topic_reply(
    state: &AppState,
    delivery: &Delivery,
    cli: &std::path::Path,
) -> Result<String> {
    let _binding = state.lark_bindings.lock().await;
    let (profile, message_id) =
        crate::sources::lark_topics::reply_target(&state.store, &delivery.payload).await?;
    let body = text(&delivery.payload, "text")?;
    // One API call to the original message. A missing target must never
    // downgrade to a group-stream reply. Retries use the same Feishu key.
    tokio::time::timeout(
        std::time::Duration::from_secs(15),
        agenta_source::lark::reply_message(cli, &profile, &message_id, &body, true, Some(&delivery.id)),
    )
    .await??;
    Ok("已回复飞书话题".into())
}

fn text(payload: &Value, key: &str) -> Result<String> {
    payload
        .get(key)
        .and_then(Value::as_str)
        .map(ToString::to_string)
        .ok_or_else(|| anyhow!("投递内容缺少 {key}"))
}

/// The approval that produced this delivery learns the outcome here.
async fn settle(state: &AppState, delivery: &Delivery, sent: Option<String>) {
    let Some(action_id) = delivery.payload.get("actionId").and_then(Value::as_str) else {
        return;
    };
    let Ok(Some(action)) = agenta_core::actions::get(&state.store, action_id).await else {
        return;
    };
    let (result, failed) = match sent {
        Some(result) => (result, false),
        None => (
            format!(
                "执行失败：{}",
                delivery
                    .last_error
                    .clone()
                    .unwrap_or_else(|| "投递失败".to_string())
            ),
            true,
        ),
    };
    if let Err(error) = crate::agent_tools::settle_action(state, action, &result, failed).await {
        tracing::warn!(message = %error.message, "投递结果未能写回批准");
    }
}
