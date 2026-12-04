use crate::Id;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export)]
pub struct TodoCopyFields {
    pub title: String,
    pub description: String,
    pub done_when: String,
    pub evidence_links: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export)]
pub struct PublishTodoCopyParams {
    pub todo_id: Id,
    pub space_id: Id,
    pub project_id: Id,
    pub fields: TodoCopyFields,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TodoCopy {
    pub space_id: Id,
    pub project_id: Id,
    pub space_name: String,
    pub project_name: String,
    pub shared_todo_id: Option<Id>,
    pub pending_fields: Option<TodoCopyFields>,
}
