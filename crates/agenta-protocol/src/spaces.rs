use crate::{Id, RuntimeKind};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct SpaceSummary {
    pub id: Id,
    pub name: String,
}

#[derive(Debug, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export)]
pub struct JoinSpaceParams {
    pub invite_url: String,
}

#[derive(Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct JoinSpaceResult {
    pub space: SpaceSummary,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project_id: Option<Id>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum SpaceRole {
    Owner,
    Member,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct SpaceMember {
    pub id: Id,
    pub name: String,
    pub role: SpaceRole,
    pub active: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum SpaceTodoStatus {
    Open,
    InProgress,
    InReview,
    Done,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum SpaceReviewPolicy {
    Assignee,
    TwoPerson,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SpaceProject {
    pub id: Id,
    pub name: String,
    pub review_policy: SpaceReviewPolicy,
    #[serde(default)]
    pub archived: bool,
    pub agent_ids: Vec<Id>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SpaceTodo {
    pub id: Id,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project_id: Option<Id>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub parent_id: Option<Id>,
    pub title: String,
    pub description: String,
    pub done_when: String,
    pub status: SpaceTodoStatus,
    pub version: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub assignee_id: Option<Id>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub result: Option<String>,
    pub updated_at: DateTime<Utc>,
    pub updated_by: Id,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub submitted_by: Option<Id>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub submitted_review_policy: Option<SpaceReviewPolicy>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub review: Option<SpaceReview>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum SpaceReviewDecision {
    Approve,
    Changes,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SpaceReview {
    pub actor_id: Id,
    pub version: u32,
    pub decision: SpaceReviewDecision,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub feedback: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SpaceGroup {
    pub id: Id,
    pub name: String,
    pub agent_ids: Vec<Id>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SpaceAgent {
    pub id: Id,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project_id: Option<Id>,
    pub name: String,
    pub member_id: Id,
    pub runtime: RuntimeKind,
    pub active: bool,
    pub online: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum SpaceRunStatus {
    Queued,
    Running,
    InReview,
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SpaceRun {
    pub id: Id,
    pub todo_id: Id,
    pub agent_id: Id,
    pub status: SpaceRunStatus,
    // A claimed run whose Worker has opted in to reporting the local start.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub awaiting_start: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub result: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub group_id: Option<Id>,
    pub dispatched_by: Id,
    pub todo_version: u32,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum SpaceFollowupStatus {
    Scheduled,
    Waiting,
    Dispatched,
    Cancelled,
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SpaceFollowup {
    pub id: Id,
    pub project_id: Id,
    pub todo_id: Id,
    pub agent_id: Id,
    pub at: DateTime<Utc>,
    pub note: String,
    pub status: SpaceFollowupStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub problem: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub run_id: Option<Id>,
}

#[derive(Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SpaceSnapshot {
    pub id: Id,
    pub name: String,
    pub role: SpaceRole,
    pub actor_id: Id,
    pub default_project_id: Id,
    pub projects: Vec<SpaceProject>,
    pub members: Vec<SpaceMember>,
    pub todos: Vec<SpaceTodo>,
    pub groups: Vec<SpaceGroup>,
    pub agents: Vec<SpaceAgent>,
    pub runs: Vec<SpaceRun>,
    pub followups: Vec<SpaceFollowup>,
}

#[derive(Debug, Deserialize)]
#[serde(
    tag = "method",
    content = "params",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum SpaceOperation {
    #[serde(rename = "space.get")]
    Get {},
    #[serde(rename = "space.invite")]
    Invite {
        name: String,
        project_id: Option<Id>,
    },
    #[serde(rename = "space.projectCreate")]
    ProjectCreate { name: String },
    #[serde(rename = "space.projectUpdate")]
    ProjectUpdate {
        project_id: Id,
        name: Option<String>,
        review_policy: Option<SpaceReviewPolicy>,
        archived: Option<bool>,
    },
    #[serde(rename = "space.memberRevoke")]
    MemberRevoke { member_id: Id },
    #[serde(rename = "space.todoCreate")]
    TodoCreate {
        title: String,
        description: String,
        done_when: String,
        project_id: Option<Id>,
        parent_id: Option<Id>,
    },
    #[serde(rename = "space.todoCreateCopy")]
    TodoCreateCopy {
        request_id: Id,
        title: String,
        description: String,
        done_when: String,
        project_id: Id,
    },
    #[serde(rename = "space.todoUpdate")]
    TodoUpdate {
        todo_id: Id,
        version: u32,
        title: Option<String>,
        description: Option<String>,
        done_when: Option<String>,
        status: Option<SpaceTodoStatus>,
        #[serde(default, deserialize_with = "nullable_patch")]
        assignee_id: Option<Option<Id>>,
        result: Option<String>,
    },
    #[serde(rename = "space.todoReview")]
    TodoReview {
        todo_id: Id,
        version: u32,
        decision: SpaceReviewDecision,
        feedback: Option<String>,
    },
    #[serde(rename = "space.groupCreate")]
    GroupCreate { name: String },
    #[serde(rename = "space.groupSetAgents")]
    GroupSetAgents { group_id: Id, agent_ids: Vec<Id> },
    #[serde(rename = "space.agentInvite")]
    AgentInvite { project_id: Option<Id> },
    #[serde(rename = "space.agentRevoke")]
    AgentRevoke { agent_id: Id },
    #[serde(rename = "space.todoScheduleFollowup")]
    TodoScheduleFollowup {
        todo_id: Id,
        version: u32,
        agent_id: Id,
        at: DateTime<Utc>,
        note: String,
    },
    #[serde(rename = "space.todoCancelFollowup")]
    TodoCancelFollowup { todo_id: Id, version: u32 },
    #[serde(rename = "space.todoDispatch")]
    TodoDispatch {
        todo_id: Id,
        version: u32,
        group_id: Option<Id>,
        agent_id: Id,
    },
}

fn nullable_patch<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Option<Id>>, D::Error> {
    Option::deserialize(deserializer).map(Some)
}

#[derive(Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export)]
pub struct SpaceAgentAccept {
    pub name: String,
    pub runtime: RuntimeKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project_id: Option<Id>,
}

#[derive(Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SpaceAgentRegistration {
    pub credential: String,
    pub agent_id: Id,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project_id: Option<Id>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum SpaceWorkerResultStatus {
    InReview,
    Failed,
}

#[derive(Debug, Serialize, Deserialize, TS)]
#[serde(
    tag = "operation",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
#[ts(export)]
pub enum SpaceWorkerOperation {
    Claim {
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        project_id: Option<Id>,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        deferred_start: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        followups: Option<bool>,
    },
    Heartbeat {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        run_id: Option<Id>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        lease_id: Option<Id>,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        started: Option<bool>,
    },
    Result {
        run_id: Id,
        lease_id: Id,
        status: SpaceWorkerResultStatus,
        result: String,
    },
}

#[derive(Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SpaceWorkerClaim {
    pub run_id: Id,
    pub lease_id: Id,
    pub todo_id: Id,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project_id: Option<Id>,
    pub title: String,
    pub description: String,
    pub done_when: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub followup_note: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub resume_run_id: Option<Id>,
}
