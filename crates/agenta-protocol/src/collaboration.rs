use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum TodoReviewState {
    WaitingForSubmission,
    WaitingForReviewer,
    Approved,
    ChangesRequested,
    Returned,
    Completed,
}

#[derive(Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TodoSharedReview {
    pub state: TodoReviewState,
    pub version: Option<String>,
    pub criteria: Option<String>,
    pub evidence: Option<String>,
    pub reviewer_id: Option<String>,
    pub feedback: Option<String>,
}

#[derive(Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TodoShare {
    pub id: String,
    pub title: String,
    pub goal: String,
    pub reviewer: bool,
    pub accepted: bool,
    pub active: bool,
    pub expires_at: chrono::DateTime<chrono::Utc>,
    pub review: Option<TodoSharedReview>,
}

#[derive(Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TodoShareStatus {
    pub review_required: bool,
    pub latest_action_id: Option<String>,
    pub share: Option<TodoShare>,
}

#[derive(Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TodoInvite {
    pub url: String,
    pub status: TodoShareStatus,
}

#[derive(Debug, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TodoInviteParams {
    pub todo_id: String,
    pub title: String,
    pub goal: String,
    pub reviewer: bool,
    pub days: u8,
    pub criteria_revision: Option<String>,
}

#[derive(Debug, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PublishTodoReviewParams {
    pub todo_id: String,
    pub share_id: String,
    pub latest_action_id: Option<String>,
    pub previous_version: Option<String>,
    pub criteria_revision: Option<String>,
    pub evidence: String,
}
