//! The weekly review runs automatically when enabled in settings.
//!
//! Every Monday morning the daemon writes down what actually moved in the last
//! week and opens a conversation about it. The facts are computed here, not by
//! the Agent, so the review starts from numbers instead of impressions.

use crate::AppState;
use agenta_core::{automation, memory, outbox, routines, service, Store};
use agenta_protocol::{
    CreateTodoParams, DeliveryState, PullRequestState, Routine, SourceKind, SourceRef, Todo,
    TodoStatus,
};
use anyhow::Result;
use chrono::{DateTime, Datelike, Duration, Local, NaiveDate, TimeZone, Utc};
use serde_json::json;

/// The review fires on Monday at this local hour.
const HOUR: u32 = 9;
const MARKER: &str = "weekly.last";

/// Runs at most once per ISO week. Returns the Todo it created, if any.
pub async fn tick(state: &AppState, now: DateTime<Utc>) -> Result<Option<Todo>> {
    let local = now.with_timezone(&Local);
    let monday = local.date_naive() - Duration::days(local.weekday().num_days_from_monday() as i64);
    let due = Local
        .from_local_datetime(&monday.and_hms_opt(HOUR, 0, 0).unwrap())
        .single()
        .map(|at| at.with_timezone(&Utc))
        .unwrap_or_else(|| now - Duration::days(7));
    // A laptop asleep on Monday morning still gets its review when it wakes:
    // the marker, not the weekday, decides whether this week has run.
    if now < due {
        return Ok(None);
    }
    let settings = state.store.settings(&state.home.to_string_lossy()).await?;
    // A fresh install has no group or Agent to review with.
    if !settings.onboarded || !settings.weekly_review {
        return Ok(None);
    }
    let week = week_key(local.date_naive());
    let since = due;
    let facts = facts(&state.store, since, now).await?;
    let title = format!(
        "周回顾 · {}月{}日–{}月{}日",
        monday.month(),
        monday.day(),
        (monday + Duration::days(6)).month(),
        (monday + Duration::days(6)).day()
    );
    let prompt = prompt(&facts);

    let mut tx = state.store.pool().begin_with("BEGIN IMMEDIATE").await?;
    // Re-check inside the transaction: two ticks racing must not both create a
    // review for the same week.
    let last: Option<String> = sqlx::query_scalar("SELECT value FROM kv WHERE key=?")
        .bind(MARKER)
        .fetch_optional(&mut *tx)
        .await?;
    if last.as_deref() == Some(week.as_str()) {
        tx.rollback().await?;
        return Ok(None);
    }
    let mut todo = service::build_todo(
        CreateTodoParams {
            title: title.clone(),
            description: Some(prompt.clone()),
            group_id: settings.default_group_id.clone(),
            source: Some(SourceRef {
                kind: SourceKind::Schedule,
                label: "周回顾".to_string(),
                url: None,
                external_id: Some(week.clone()),
                detail: None,
            }),
            ..Default::default()
        },
        settings.default_group_id.as_deref(),
        settings.default_agent_id.as_deref(),
    )?;
    agenta_core::projects::assign_legacy_on(&mut tx, &mut todo).await?;
    Store::save_todo_on(&mut tx, &todo).await?;
    automation::enqueue_on(
        &mut tx,
        &format!("weekly:{week}"),
        &format!("todo:{}", todo.id),
        "start",
        &json!({"todoId": todo.id, "prompt": prompt, "followup": false}),
    )
    .await?;
    sqlx::query(
        "INSERT INTO kv(key,value,updated_at) VALUES(?,?,?)          ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
    )
    .bind(MARKER)
    .bind(&week)
    .bind(now.to_rfc3339())
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Some(todo))
}

/// `2026-W49`, so a restart or a clock change cannot re-run the same week.
fn week_key(date: NaiveDate) -> String {
    let week = date.iso_week();
    format!("{}-W{:02}", week.year(), week.week())
}

/// Everything the review is allowed to claim, gathered from the store.
pub(crate) async fn facts(
    store: &Store,
    since: DateTime<Utc>,
    now: DateTime<Utc>,
) -> Result<String> {
    let todos = store.list_todos().await?;
    let mut lines = Vec::new();

    let done: Vec<&Todo> = todos
        .iter()
        .filter(|todo| todo.status == TodoStatus::Done && todo.updated_at >= since)
        .collect();
    if !done.is_empty() {
        let titles: Vec<&str> = done.iter().take(6).map(|todo| todo.title.as_str()).collect();
        let more = if done.len() > titles.len() {
            format!(" 等 {} 个", done.len())
        } else {
            String::new()
        };
        lines.push(format!(
            "完成 {} 个 Todo：{}{more}",
            done.len(),
            titles.join("、")
        ));
    }

    let needs_me = todos
        .iter()
        .filter(|todo| todo.status == TodoStatus::NeedsMe)
        .count();
    let blocked = todos
        .iter()
        .filter(|todo| todo.status == TodoStatus::Blocked)
        .count();
    if needs_me > 0 || blocked > 0 {
        lines.push(format!("现在有 {needs_me} 件需要你、{blocked} 个阻塞"));
    }

    let merged: Vec<String> = todos
        .iter()
        .flat_map(|todo| todo.pull_requests.iter())
        .filter(|pr| pr.state == PullRequestState::Merged && pr.updated_at >= since)
        .map(|pr| format!("{}#{}", pr.repo, pr.number))
        .collect();
    if !merged.is_empty() {
        lines.push(format!("合并了 {} 个 PR：{}", merged.len(), merged.join("、")));
    }

    let deliveries = outbox::list(store, 200).await?;
    let sent = deliveries
        .iter()
        .filter(|delivery| delivery.created_at >= since && delivery.state == DeliveryState::Sent)
        .count();
    let failed = deliveries
        .iter()
        .filter(|delivery| delivery.created_at >= since && delivery.state == DeliveryState::Failed)
        .count();
    if sent > 0 || failed > 0 {
        lines.push(format!("外发 {sent} 条，失败 {failed} 条"));
    }

    let all_routines: Vec<Routine> = routines::list(store).await?;
    let broken: Vec<&Routine> = all_routines
        .iter()
        .filter(|routine| routine.last_error.is_some())
        .collect();
    if !broken.is_empty() {
        let names: Vec<String> = broken
            .iter()
            .take(3)
            .map(|routine| {
                format!(
                    "{}（{}）",
                    routine.title,
                    routine.last_error.as_deref().unwrap_or("未知错误")
                )
            })
            .collect();
        lines.push(format!("{} 个定时任务在报错：{}", broken.len(), names.join("；")));
    }

    let fresh: Vec<String> = memory::all(store)
        .await?
        .iter()
        .filter(|entry| entry.created_at >= since)
        .map(|entry| entry.content.clone())
        .collect();
    if !fresh.is_empty() {
        let sample: Vec<String> = fresh.iter().take(3).cloned().collect();
        lines.push(format!(
            "新增 {} 条记忆：{}",
            fresh.len(),
            sample.join("；")
        ));
    }

    if lines.is_empty() {
        lines.push("这一周没有记录到完成、外发或阻塞，可能大部分时间没有在用。".to_string());
    }
    let _ = now;
    Ok(lines.join("\n"))
}

fn prompt(facts: &str) -> String {
    format!(
        "这是一次自动的周回顾，不是用户发起的。过去一周的事实：\n{facts}\n\n\
         请：\n\
         1. 用 3–5 条写清这一周真正推进了什么、卡在哪里，不要罗列所有 Todo；\n\
         2. 指出下周最该先做的一件事，并说明理由；如果它值得单独推进，用 create_todo 记下来；\n\
         3. 把结论写进这个 Todo 的进展，并在汇报中列出值得用户手动记入记忆的复用经验；\n\
         4. 需要用户决定的地方，把 Todo 标成需要我，或调用 request_approval。\n\
         不要为了凑数编造事实；没有记录就说没有。"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_week_key_is_stable_within_a_week() {
        let monday = NaiveDate::from_ymd_opt(2026, 12, 7).unwrap();
        let sunday = NaiveDate::from_ymd_opt(2026, 12, 13).unwrap();
        assert_eq!(week_key(monday), week_key(sunday));
        assert_ne!(
            week_key(monday),
            week_key(NaiveDate::from_ymd_opt(2026, 12, 14).unwrap())
        );
    }
}
