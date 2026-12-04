use crate::{new_id, Store};
use agenta_protocol::{PublishTodoCopyParams, TodoCopy};
use anyhow::{ensure, Context, Result};
use serde::{Deserialize, Serialize};

const KIND: &str = "personal_todo_copy";

#[derive(Serialize, Deserialize)]
pub struct CopyRecord {
    pub key: String,
    pub source_id: String,
    pub target: TodoCopy,
}

fn id(todo: &str, space: &str, project: &str) -> String {
    format!("{todo}/{space}/{project}")
}

pub async fn list(store: &Store, todo_id: &str) -> Result<Vec<TodoCopy>> {
    let copies: Vec<String> = sqlx::query_scalar(
        "SELECT data FROM entities WHERE kind = ? AND json_extract(data, '$.source_id') = ?
         ORDER BY updated_at DESC",
    )
    .bind(KIND)
    .bind(todo_id)
    .fetch_all(store.pool())
    .await?;
    copies
        .iter()
        .map(|data| Ok(serde_json::from_str::<CopyRecord>(data)?.target))
        .collect()
}

/// Keep the preview and request key before contacting the Hub. Retrying after
/// a timeout or restart sends precisely what the user already approved.
pub async fn reserve(
    store: &Store,
    params: PublishTodoCopyParams,
    space_name: String,
    project_name: String,
) -> Result<CopyRecord> {
    let id = id(&params.todo_id, &params.space_id, &params.project_id);
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    Store::get_todo_on(&mut *tx, &params.todo_id)
        .await?
        .context("原 Todo 不存在")?;
    let record = match Store::get_on::<CopyRecord>(&mut *tx, KIND, &id).await? {
        Some(record) => {
            ensure!(
                record
                    .target
                    .pending_fields
                    .as_ref()
                    .is_none_or(|fields| fields == &params.fields),
                "请按已确认的预览重试发布"
            );
            record
        }
        None => {
            let record = CopyRecord {
                key: new_id(),
                source_id: params.todo_id,
                target: TodoCopy {
                    space_id: params.space_id,
                    project_id: params.project_id,
                    space_name,
                    project_name,
                    shared_todo_id: None,
                    pending_fields: Some(params.fields),
                },
            };
            Store::put_on(&mut *tx, KIND, &id, &record).await?;
            record
        }
    };
    tx.commit().await?;
    Ok(record)
}

pub async fn finish(store: &Store, record: &CopyRecord, shared_id: &str) -> Result<TodoCopy> {
    let id = id(
        &record.source_id,
        &record.target.space_id,
        &record.target.project_id,
    );
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    let mut current: CopyRecord = Store::get_on(&mut *tx, KIND, &id)
        .await?
        .context("发布记录不存在")?;
    ensure!(current.key == record.key, "发布记录已变更");
    ensure!(
        current
            .target
            .shared_todo_id
            .as_deref()
            .is_none_or(|id| id == shared_id),
        "共享副本与发布记录不一致"
    );
    current.target.shared_todo_id = Some(shared_id.into());
    current.target.pending_fields = None;
    Store::put_on(&mut *tx, KIND, &id, &current).await?;
    tx.commit().await?;
    Ok(current.target)
}
