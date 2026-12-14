use crate::{Id, SessionCheckoutMode};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct Project {
    pub id: Id,
    pub name: String,
    #[ts(optional = nullable)]
    pub workspace_id: Option<Id>,
    #[ts(optional = nullable)]
    pub default_group_id: Option<Id>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub default_agent_id: Option<Id>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub default_checkout_mode: Option<SessionCheckoutMode>,
    pub archived: bool,
    pub is_default: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct CreateProjectParams {
    pub name: String,
    #[ts(optional = nullable)]
    pub workspace_id: Option<Id>,
    #[ts(optional = nullable)]
    pub default_group_id: Option<Id>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub default_agent_id: Option<Id>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub default_checkout_mode: Option<SessionCheckoutMode>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct UpdateProjectParams {
    pub id: Id,
    #[ts(optional = nullable)]
    pub name: Option<String>,
    #[serde(
        default,
        deserialize_with = "nullable_patch",
        skip_serializing_if = "Option::is_none"
    )]
    #[ts(as = "Option<Id>", optional = nullable)]
    pub workspace_id: Option<Option<Id>>,
    #[serde(
        default,
        deserialize_with = "nullable_patch",
        skip_serializing_if = "Option::is_none"
    )]
    #[ts(as = "Option<Id>", optional = nullable)]
    pub default_group_id: Option<Option<Id>>,
    #[serde(
        default,
        deserialize_with = "nullable_patch",
        skip_serializing_if = "Option::is_none"
    )]
    #[ts(as = "Option<Id>", optional = nullable)]
    pub default_agent_id: Option<Option<Id>>,
    #[serde(
        default,
        deserialize_with = "nullable_patch",
        skip_serializing_if = "Option::is_none"
    )]
    #[ts(as = "Option<SessionCheckoutMode>", optional = nullable)]
    pub default_checkout_mode: Option<Option<SessionCheckoutMode>>,
    #[ts(optional = nullable)]
    pub archived: Option<bool>,
}

fn nullable_patch<'de, T: Deserialize<'de>, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Option<T>>, D::Error> {
    Option::deserialize(deserializer).map(Some)
}
