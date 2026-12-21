//! Agenta wire protocol.
//!
//! This crate is the single source of truth for the JSON-RPC contract between
//! the Electron UI and `agentad`. TypeScript bindings are generated with
//! `ts-rs` into `app/src/protocol`.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;
use std::collections::BTreeMap;
use ts_rs::TS;

pub mod mcp_profile;
mod collaboration;
pub use collaboration::*;
mod projects;
pub use projects::*;
mod spaces;
pub use spaces::*;
mod todo_copies;
pub use todo_copies::*;

pub type Id = String;

fn now() -> DateTime<Utc> {
    Utc::now()
}

// ---------------------------------------------------------------------------
// Runtime
// ---------------------------------------------------------------------------

/// Who decides a Codex approval request: the person, or Codex's own reviewer.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case")]
pub enum ApprovalReviewer {
    #[default]
    User,
    AutoReview,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export, rename_all = "lowercase")]
pub enum RuntimeKind {
    Codex,
    Dsh,
    Antigravity,
    Claude,
    Fake,
}

impl RuntimeKind {
    pub const ALL: [Self; 5] = [
        Self::Codex,
        Self::Dsh,
        Self::Antigravity,
        Self::Claude,
        Self::Fake,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Codex => "codex",
            Self::Dsh => "dsh",
            Self::Antigravity => "antigravity",
            Self::Claude => "claude",
            Self::Fake => "fake",
        }
    }

    pub fn display_name(self) -> &'static str {
        match self {
            Self::Codex => "Codex",
            Self::Dsh => "DeepSeek Harness",
            Self::Antigravity => "Antigravity",
            Self::Claude => "Claude Code",
            Self::Fake => "Fake Agent",
        }
    }
}

impl std::str::FromStr for RuntimeKind {
    type Err = String;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value {
            "codex" => Ok(Self::Codex),
            "dsh" | "deepseek" => Ok(Self::Dsh),
            "antigravity" => Ok(Self::Antigravity),
            "claude" => Ok(Self::Claude),
            "fake" => Ok(Self::Fake),
            other => Err(format!("unknown runtime: {other}")),
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export, rename_all = "lowercase")]
pub enum Effort {
    Low,
    #[default]
    Medium,
    High,
}

impl Effort {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Low => "low",
            Self::Medium => "medium",
            Self::High => "high",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct ModelInfo {
    #[serde(default)]
    #[ts(as = "Option<bool>", optional)]
    pub custom: bool,
    pub id: String,
    pub name: String,
    pub description: String,
    pub is_default: bool,
    pub efforts: Vec<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub default_effort: Option<String>,
    #[serde(default)]
    pub codex_fast: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case")]
pub enum ContextInjectionMode {
    #[default]
    PromptEnvelope, // ACP / Fake：三层 XML/Boundary 注入
    NativeAdditionalContext, // Codex：开发者消息 + user additionalContext
}

/// Provider-specific persisted presets are independent of when modes can change.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case")]
pub enum PermissionPreset {
    #[default]
    None,
    Dsh,
    Antigravity,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case")]
pub enum PermissionSwitchMode {
    #[default]
    HotReload,            // 运行中/空闲热切换（Codex、Antigravity 普通模式）
    ReconnectSameSession, // 原生会话原地重连切换（Antigravity native-full-access）
    LaunchOnly,           // 创建时锁定（DSH 等只读预设运行时）
}

/// How a question is answered. Missing fields in older events imply a blocking RPC.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case")]
pub enum QuestionDelivery {
    #[default]
    Rpc,
    SteerOrMessage,
    Prompt,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case")]
pub enum QuestionProtocol {
    #[default]
    None,
    NativeBlockingRpc, // Codex item/tool/requestUserInput
    ToolCallIntercept, // Antigravity ask_question 工具拦截
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case")]
pub enum AccountIsolationMode {
    #[default]
    None,
    HomeDirOverride, // 支持独立账号目录（Codex）
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case")]
pub enum ModelCatalogMode {
    #[default]
    Static,
    RuntimeRpc,
    AcpConfigOptions,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct RuntimeCapabilities {
    pub streaming: bool,
    pub approvals: bool,
    pub interrupt: bool,
    pub resume: bool,
    pub plan: bool,
    pub mcp: bool,
    pub images: bool,
    #[serde(default)]
    pub context_injection: ContextInjectionMode,
    #[serde(default)]
    pub mid_turn_steer: bool,
    #[serde(default)]
    pub permission_switch: PermissionSwitchMode,
    #[serde(default)]
    pub permission_preset: PermissionPreset,
    #[serde(default)]
    pub native_blocking_question: bool,
    #[serde(default)]
    pub native_async_question: bool,
    #[serde(default)]
    pub native_schedule: bool,
    #[serde(default)]
    pub supports_long_mcp_tool_timeout: bool,
    #[serde(default)]
    pub supports_elicitation: bool,
    // Legacy wire compatibility only. Interaction routing uses the event.
    #[serde(default)]
    pub question_protocol: QuestionProtocol,
    #[serde(default)]
    pub resume_from_failed: bool,
    #[serde(default)]
    pub requires_native_session_id: bool,
    #[serde(default)]
    pub supports_async_midturn_messages: bool,
    #[serde(default)]
    pub account_isolation: AccountIsolationMode,
    #[serde(default)]
    pub model_catalog_source: ModelCatalogMode,
}

impl Default for RuntimeCapabilities {
    fn default() -> Self {
        Self {
            streaming: true,
            approvals: true,
            interrupt: true,
            resume: false,
            plan: true,
            mcp: true,
            images: false,
            context_injection: ContextInjectionMode::PromptEnvelope,
            mid_turn_steer: false,
            permission_switch: PermissionSwitchMode::HotReload,
            permission_preset: PermissionPreset::None,
            native_blocking_question: false,
            native_async_question: false,
            native_schedule: false,
            supports_long_mcp_tool_timeout: false,
            supports_elicitation: false,
            question_protocol: QuestionProtocol::None,
            resume_from_failed: false,
            requires_native_session_id: false,
            supports_async_midturn_messages: false,
            account_isolation: AccountIsolationMode::None,
            model_catalog_source: ModelCatalogMode::Static,
        }
    }
}

impl RuntimeCapabilities {
    pub fn acp_options(self) -> bool {
        self.model_catalog_source == ModelCatalogMode::AcpConfigOptions
    }

    pub fn native_turn_options(self) -> bool {
        self.model_catalog_source == ModelCatalogMode::RuntimeRpc
    }

    pub fn isolated_account(self) -> bool {
        self.account_isolation == AccountIsolationMode::HomeDirOverride
    }
}

impl RuntimeKind {
    /// Stable adapter semantics. Detection overlays capabilities negotiated
    /// with the installed runtime during the handshake.
    pub fn capabilities(self) -> RuntimeCapabilities {
        let acp = RuntimeCapabilities {
            supports_elicitation: true,
            resume: true,
            plan: false,
            resume_from_failed: true,
            requires_native_session_id: true,
            model_catalog_source: ModelCatalogMode::AcpConfigOptions,
            ..Default::default()
        };
        match self {
            Self::Fake => RuntimeCapabilities {
                mcp: false,
                resume_from_failed: true,
                ..Default::default()
            },
            Self::Codex => RuntimeCapabilities {
                resume: true,
                images: true,
                context_injection: ContextInjectionMode::NativeAdditionalContext,
                mid_turn_steer: true,
                native_blocking_question: true,
                native_async_question: true,
                supports_long_mcp_tool_timeout: true,
                supports_elicitation: true,
                question_protocol: QuestionProtocol::NativeBlockingRpc,
                resume_from_failed: true,
                requires_native_session_id: true,
                supports_async_midturn_messages: true,
                account_isolation: AccountIsolationMode::HomeDirOverride,
                model_catalog_source: ModelCatalogMode::RuntimeRpc,
                ..Default::default()
            },
            Self::Claude => RuntimeCapabilities {
                native_blocking_question: true,
                ..acp
            },
            Self::Antigravity => RuntimeCapabilities {
                permission_preset: PermissionPreset::Antigravity,
                native_blocking_question: true,
                native_schedule: true,
                question_protocol: QuestionProtocol::ToolCallIntercept,
                permission_switch: PermissionSwitchMode::ReconnectSameSession,
                ..acp
            },
            Self::Dsh => RuntimeCapabilities {
                permission_preset: PermissionPreset::Dsh,
                permission_switch: PermissionSwitchMode::LaunchOnly,
                ..acp
            },
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case")]
pub enum InteractionDurability {
    /// 绑定当前运行时进程通信通道（原生审批 / 阻塞提问 / 表单 Elicitation）。
    /// 一旦运行时进程退出或守护进程重启，必须立刻关闭为 Expired，防止出现 T3 Code #5454 僵尸弹窗。
    EphemeralRpc,
    /// 持久化跨重启交互（ask_user / todoComplete / 外部写入审批）。
    /// 保存在 pending_actions + event_queue，原会话失败或重启后仍可携带答复恢复。
    Durable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct InteractionRequest {
    pub id: Id,
    pub durability: InteractionDurability,
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub outcome: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct AnsweredQuestionSummary {
    pub action_id: Id,
    pub session_id: Id,
    pub question: String,
    pub answer: String,
    pub resolved_at: Option<DateTime<Utc>>,
    pub delivery_state: String,
}

#[test]
fn legacy_capabilities_decode_without_new_flags() {
    let old: RuntimeCapabilities = serde_json::from_str(
        r#"{"streaming":true,"approvals":true,"interrupt":true,"resume":false,"plan":true,"mcp":true,"images":false}"#,
    ).unwrap();
    assert_eq!(old, RuntimeCapabilities::default());
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct CustomModelConfig {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub name: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case")]
pub enum RuntimeInstallSource {
    Managed,
    NpmGlobal,
    Homebrew,
    AppBundle,
    T3Managed,
    Path,
    Custom,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case")]
pub enum RuntimeUpdateCapability {
    AutoManaged,
    PackageManager,
    AppExternal,
    Manual,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case")]
pub enum RuntimeUpdatePhase {
    Idle,
    Checking,
    Updating,
    Verifying,
    Succeeded,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct RuntimeUpdateCheck {
    pub runtime: RuntimeKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub current_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub latest_version: Option<String>,
    pub update_available: bool,
    pub install_source: RuntimeInstallSource,
    pub update_capability: RuntimeUpdateCapability,
    pub checked_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub hint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct RuntimeUpdateState {
    pub runtime: RuntimeKind,
    pub phase: RuntimeUpdatePhase,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub action: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub target_version: Option<String>,
    #[serde(default)]
    pub logs: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub error: Option<String>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct RuntimeDetectOneParams {
    pub runtime: RuntimeKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub account_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct RuntimeCheckUpdateParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub runtime: Option<RuntimeKind>,
    #[serde(default)]
    #[ts(as = "Option<bool>", optional)]
    pub force: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct RuntimeUpdateParams {
    pub runtime: RuntimeKind,
    pub action: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub target_version: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct RuntimeSettings {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub enabled: Option<bool>,
    #[serde(default)]
    #[ts(as = "Option<Vec<CustomModelConfig>>", optional)]
    pub custom_models: Vec<CustomModelConfig>,
    #[serde(default)]
    #[ts(as = "Option<Vec<String>>", optional)]
    pub sensitive_env_keys: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub anthropic_base_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub config_dir: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub binary_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub auth_method: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub gcp_project: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub gcp_location: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case")]
pub enum RuntimeAuthPhase {
    Idle,
    Starting,
    AwaitingBrowser,
    Verifying,
    Succeeded,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct RuntimeAuthState {
    #[serde(default)]
    #[ts(optional = nullable)]
    pub account_id: Option<String>,
    pub runtime: RuntimeKind,
    pub phase: RuntimeAuthPhase,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub method_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub auth_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub error: Option<String>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case")]
pub enum RuntimeAuthStatus {
    Authenticated,
    AuthenticationRequired,
    Unverified,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct RuntimeModeOption {
    pub id: String,
    pub name: String,
    pub current_value: Option<String>,
    pub choices: Vec<NativePermissionChoice>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case")]
pub enum ProtocolDriftCategory {
    UnknownItemType,
    UnknownItemField,
    UnsupportedServerRequest,
    UnhandledSessionUpdate,
    UnhandledNotification,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct ProtocolDriftRecord {
    pub category: ProtocolDriftCategory,
    pub symbol: String,
    pub runtime_version: Option<String>,
    pub first_seen_at: DateTime<Utc>,
    pub last_seen_at: DateTime<Utc>,
    pub count: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct RuntimeInfo {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(as = "Option<Vec<ProtocolDriftRecord>>", optional)]
    pub protocol_diagnostics: Vec<ProtocolDriftRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub permission_mode_option: Option<RuntimeModeOption>,
    #[serde(default = "default_true")]
    #[ts(as = "Option<bool>", optional)]
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub install_source: Option<RuntimeInstallSource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub update_capability: Option<RuntimeUpdateCapability>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(as = "Option<f64>", optional)]
    pub probe_duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub diagnostic_error: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub account_label: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub checked_at: Option<DateTime<Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub model_source: Option<ModelCatalogSource>,
    pub kind: RuntimeKind,
    pub name: String,
    pub available: bool,
    pub logged_in: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub auth_status: Option<RuntimeAuthStatus>,
    pub adapter_ready: bool,
    pub path: Option<String>,
    pub version: Option<String>,
    pub detail: String,
    pub models: Vec<ModelInfo>,
    pub capabilities: RuntimeCapabilities,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case")]
pub enum SubscriptionQuotaStatus {
    Available,
    Unavailable,
    Unsupported,
    AuthRequired,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct SubscriptionQuotaLimit {
    pub id: String,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub remaining_percent: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub remaining: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub limit: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub unit: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub reset_at: Option<DateTime<Utc>>,
}

/// Account-level limits reported by the runtime on the daemon host.
/// After a transient failure, a stale reading keeps its last successful timestamp.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct RuntimeSubscriptionQuota {
    pub runtime: RuntimeKind,
    pub status: SubscriptionQuotaStatus,
    pub stale: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub updated_at: Option<DateTime<Utc>>,
    pub limits: Vec<SubscriptionQuotaLimit>,
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct RuntimeSubscriptionQuotasParams {
    #[ts(optional)]
    pub runtime: Option<RuntimeKind>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case")]
pub enum ModelCatalogSource {
    Live,
    Cache,
    Unavailable,
}

/// A reference to a signed-in CLI profile. Never serialize credentials.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct CodexAccount {
    pub id: Id,
    pub name: String,
    pub home: String,
    pub runtime: RuntimeInfo,
    pub checked_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct AddCodexAccountParams {
    #[serde(default)]
    #[ts(as = "Option<bool>", optional)]
    pub create_profile: bool,
    pub name: String,
    pub home: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct CodexAccountParams {
    #[ts(optional = nullable)]
    pub account_id: Option<Id>,
}

// ---------------------------------------------------------------------------
// Agents, groups, memberships, routing
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct AgentPermissions {
    pub can_write: bool,
    pub can_network: bool,
    pub can_run_commands: bool,
    pub allowed_machines: Vec<String>,
}

impl Default for AgentPermissions {
    fn default() -> Self {
        Self {
            can_write: true,
            can_network: false,
            can_run_commands: true,
            allowed_machines: vec!["local".to_string()],
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct GroupPermissions {
    pub can_write: bool,
    pub can_network: bool,
    pub can_run_commands: bool,
}

impl Default for GroupPermissions {
    fn default() -> Self {
        Self {
            can_write: true,
            can_network: true,
            can_run_commands: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct GroupMemberInput {
    pub agent_id: Id,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub duty: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub extra_skills: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct UpdateMembershipParams {
    pub membership_id: Id,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub duty: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub extra_skills: Option<Vec<String>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export, rename_all = "lowercase")]
pub enum BotRoute {
    Self_,
    Group,
    Router,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct BotBinding {
    pub lark_profile: String,
    pub route_to: BotRoute,
    pub group_id: Option<Id>,
    /// Only messages from this Feishu user may create Todos or inbox items.
    /// Empty means "not configured yet"; the source drops every message.
    #[serde(default)]
    pub owner_open_id: Option<String>,
    /// Overrides for this Bot. All other commands are inherited from settings.
    #[ts(optional = nullable)]
    pub disabled_command_ids: Option<Vec<Id>>,
    #[ts(optional = nullable)]
    pub group_trigger: Option<LarkGroupTrigger>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct LarkGroupTrigger {
    pub chat_id: String,
    pub bot_open_id: String,
    #[serde(default)]
    pub allow_owner_mention: bool,
    #[serde(default)]
    pub auto_reply_result: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub project: Option<LarkProjectTarget>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct LarkProjectTarget {
    pub project_id: Id,
    #[ts(optional = nullable)]
    pub space_id: Option<Id>,
    #[ts(optional = nullable)]
    pub topic_id: Option<Id>,
    #[ts(optional = nullable)]
    pub agent_id: Option<Id>,
}

#[derive(Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct LarkProjectOption {
    pub project_id: Id,
    pub space_id: Option<Id>,
    pub name: String,
    pub agents: Vec<LarkProjectAgentOption>,
}

#[derive(Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct LarkProjectAgentOption {
    pub id: Id,
    pub name: String,
}

#[cfg(test)]
#[test]
fn lark_group_trigger_is_opt_in_for_existing_bindings() {
    let old = serde_json::json!({"larkProfile": "test", "routeTo": "router", "groupId": null});
    let binding: BotBinding = serde_json::from_value(old.clone()).unwrap();
    assert!(binding.group_trigger.is_none());
    let mut updated = old;
    updated["groupTrigger"] = serde_json::json!({"chatId": "oc_test", "botOpenId": "ou_bot"});
    let binding: BotBinding = serde_json::from_value(updated).unwrap();
    let trigger = binding.group_trigger.unwrap();
    assert!(!trigger.allow_owner_mention);
    assert!(!trigger.auto_reply_result);
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct LarkProfile {
    pub name: String,
    pub app_id: String,
    pub brand: String,
    pub user: Option<String>,
    pub authorized: bool,
    pub bound_agent_id: Option<Id>,
    pub bound_agent_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct LarkProfiles {
    pub available: bool,
    pub profiles: Vec<LarkProfile>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export, rename_all = "lowercase")]
pub enum LarkSetupStatus {
    Starting,
    Waiting,
    Complete,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub enum LarkSetupPhase {
    ConfiguringBot,
    AuthorizingAccount,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct LarkSetup {
    pub id: Id,
    pub profile: String,
    pub phase: LarkSetupPhase,
    pub status: LarkSetupStatus,
    pub url: Option<String>,
    pub qr_code: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct Agent {
    #[serde(default)]
    pub archived: bool,
    pub id: Id,
    pub name: String,
    pub title: String,
    pub description: String,
    pub avatar: String,
    pub color: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub codex_account_id: Option<Id>,
    pub runtime: RuntimeKind,
    pub model: String,
    pub effort: Effort,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub reasoning_effort: Option<String>,
    #[serde(default)]
    pub approval_reviewer: ApprovalReviewer,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub default_permission_mode: Option<String>,
    // Legacy fields are read only as defaults for their original provider.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub antigravity_permission_mode: Option<AntigravityPermissionMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub dsh_permission_mode: Option<DshPermissionMode>,
    pub system_prompt: String,
    pub skills: Vec<String>,
    // Older agents already had an enforced allowlist, including empty lists.
    #[serde(default = "legacy_skill_isolation")]
    pub skill_isolation: bool,
    #[serde(default = "default_inherit_global_memory")]
    pub inherit_global_memory: bool,
    pub permissions: AgentPermissions,
    pub bot: Option<BotBinding>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

impl Agent {
    pub fn effective_default_permission_mode(&self) -> Option<String> {
        if let Some(mode) = self.default_permission_mode.as_deref().map(str::trim).filter(|v| !v.is_empty()) {
            return Some(mode.to_owned());
        }
        match self.runtime {
            RuntimeKind::Antigravity => self.antigravity_permission_mode.map(|mode| mode.as_str().into()),
            RuntimeKind::Dsh => self.dsh_permission_mode.map(|mode| mode.as_str().into()),
            RuntimeKind::Codex if self.approval_reviewer == ApprovalReviewer::AutoReview => Some("approve-for-me".into()),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case")]
pub enum ModeSwitchScope {
    #[default]
    Hot,
    ReconnectIdle,
    LaunchOnly,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct NativePermissionChoice {
    pub value: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub description: Option<String>,
    #[serde(default)]
    pub switch_scope: ModeSwitchScope,
    #[serde(default)]
    pub elevated: bool,
}

fn legacy_skill_isolation() -> bool {
    true
}

fn default_inherit_global_memory() -> bool {
    true
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export, rename_all = "lowercase")]
pub enum MembershipRole {
    Lead,
    Member,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct Membership {
    pub id: Id,
    pub agent_id: Id,
    pub group_id: Id,
    pub role: MembershipRole,
    pub duty: String,
    pub extra_skills: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct Group {
    #[serde(default)]
    pub archived: bool,
    pub id: Id,
    pub name: String,
    pub emoji: String,
    pub color: String,
    pub description: String,
    pub lead_agent_id: Id,
    pub granted_skills: Vec<String>,
    pub allowed_workspace_ids: Vec<Id>,
    #[serde(default)]
    pub restrict_workspaces: bool,
    #[serde(default)]
    pub permissions: GroupPermissions,
    pub rules: Vec<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

impl Group {
    pub fn allows_workspace(&self, id: &str) -> bool {
        (!self.restrict_workspaces && self.allowed_workspace_ids.is_empty())
            || self
                .allowed_workspace_ids
                .iter()
                .any(|allowed| allowed == id)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export, rename_all = "lowercase")]
pub enum MatchKind {
    Keyword,
    Workspace,
    Source,
    Regex,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct RouterRule {
    pub id: Id,
    pub name: String,
    pub enabled: bool,
    pub priority: i32,
    pub match_kind: MatchKind,
    pub match_value: String,
    pub group_id: Id,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct RouterRole {
    pub agent_id: Id,
    pub rules: Vec<RouterRule>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct TriageSuggestion {
    pub action: TriageAction,
    pub priority: Priority,
    pub quadrant: Quadrant,
    pub group_id: Option<Id>,
    pub agent_id: Option<Id>,
    pub reply_draft: Option<String>,
    pub reason: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export, rename_all = "lowercase")]
pub enum TriageAction {
    Todo,
    Read,
    Reply,
    Snooze,
    Merge,
}

// ---------------------------------------------------------------------------
// Workspaces
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export, rename_all = "lowercase")]
pub enum WorkspaceKind {
    Repo,
    Directory,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct Workspace {
    pub id: Id,
    pub name: String,
    pub path: String,
    pub kind: WorkspaceKind,
    pub git_remote: Option<String>,
    pub default_branch: Option<String>,
    #[serde(default)]
    pub default_group_id: Option<Id>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct WorkspaceBranchesResult {
    pub current: Option<String>,
    pub default_branch: Option<String>,
    pub branches: Vec<String>,
}

// ---------------------------------------------------------------------------
// Todos
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case")]
pub enum TodoStatus {
    Unscheduled,
    Ready,
    InProgress,
    NeedsMe,
    Blocked,
    Done,
    Archived,
}

impl TodoStatus {
    pub fn is_open(self) -> bool {
        !matches!(self, Self::Done | Self::Archived)
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export, rename_all = "lowercase")]
pub enum Priority {
    Low,
    #[default]
    Medium,
    High,
    Urgent,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case")]
pub enum Quadrant {
    UrgentImportant,
    #[default]
    NotUrgentImportant,
    UrgentNotImportant,
    NotUrgentNotImportant,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export, rename_all = "lowercase")]
pub enum SourceKind {
    Manual,
    Capture,
    Lark,
    Github,
    Schedule,
    Agent,
}

impl SourceKind {
    pub fn label(self) -> &'static str {
        match self {
            Self::Manual => "手动",
            Self::Capture => "快速录入",
            Self::Lark => "飞书",
            Self::Github => "GitHub",
            Self::Schedule => "定时",
            Self::Agent => "Agent",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct SourceRef {
    pub kind: SourceKind,
    pub label: String,
    pub url: Option<String>,
    pub external_id: Option<String>,
    pub detail: Option<String>,
}

/// A live source adapter (Lark bot, GitHub poller, ...). This is a status
/// snapshot, not configuration: configuration lives on Agent.bot and on
/// Workspace.git_remote.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct SourceInfo {
    pub id: String,
    pub kind: SourceKind,
    pub name: String,
    pub enabled: bool,
    pub running: bool,
    pub detail: String,
    pub last_event_at: Option<DateTime<Utc>>,
    pub event_count: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export, rename_all = "lowercase")]
pub enum StepStatus {
    Pending,
    Running,
    Done,
    Blocked,
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct PlanStep {
    pub id: Id,
    pub title: String,
    pub status: StepStatus,
    pub agent_id: Option<Id>,
    pub detail: Option<String>,
    pub started_at: Option<DateTime<Utc>>,
    pub completed_at: Option<DateTime<Utc>>,
}

/// A pull request carrying this Todo's work. The daemon polls GitHub for the
/// PR's own view of CI and review, so a change can wake the Todo's session.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct PullRequestLink {
    pub repo: String,
    pub number: u64,
    pub url: String,
    pub branch: Option<String>,
    pub state: PullRequestState,
    pub review: PullRequestReview,
    #[serde(default)]
    pub failing_checks: Vec<String>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub enum PullRequestState {
    #[default]
    Open,
    Merged,
    Closed,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub enum PullRequestReview {
    #[default]
    None,
    Required,
    Approved,
    ChangesRequested,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct TodoProgressReport {
    pub percent: i32,
    pub summary: String,
    pub session_id: Id,
    pub agent_id: Id,
    pub reported_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct ReportProgressParams {
    pub session_id: Id,
    pub percent: i32,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct Todo {
    pub id: Id,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub project_id: Option<Id>,
    pub title: String,
    pub description: String,
    pub done_when: String,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub done_when_revision: Option<Id>,
    pub status: TodoStatus,
    pub priority: Priority,
    pub quadrant: Quadrant,
    pub due_at: Option<DateTime<Utc>>,
    pub planned_start_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub prerequisite_ids: Vec<Id>,
    pub group_id: Option<Id>,
    pub assignee_agent_id: Option<Id>,
    #[serde(skip)]
    #[ts(skip)]
    pub assignee_is_explicit: bool,
    pub workspace_ids: Vec<Id>,
    // An explicit choice to launch in scratch even when a default project exists.
    #[serde(default)]
    pub temporary_workspace: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub checkout_mode: Option<SessionCheckoutMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub base_branch: Option<String>,
    pub source: Option<SourceRef>,
    pub tags: Vec<String>,
    pub parent_id: Option<Id>,
    #[serde(default)]
    pub pull_requests: Vec<PullRequestLink>,
    pub needs_me_reason: Option<String>,
    pub progress: i32,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub progress_report: Option<TodoProgressReport>,
    // Session whose plan is reflected in the agenda. Other plans stay local.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub plan_session_id: Option<Id>,
    pub plan: Vec<PlanStep>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub completed_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub completion_unread: bool,
}

impl Todo {
    pub fn new(title: impl Into<String>) -> Self {
        let timestamp = now();
        Self {
            id: uuid::Uuid::new_v4().to_string(),
            project_id: None,
            title: title.into(),
            description: String::new(),
            done_when: String::new(),
            done_when_revision: None,
            status: TodoStatus::Ready,
            priority: Priority::Medium,
            quadrant: Quadrant::NotUrgentImportant,
            due_at: None,
            planned_start_at: None,
            prerequisite_ids: Vec::new(),
            group_id: None,
            assignee_agent_id: None,
            assignee_is_explicit: false,
            workspace_ids: Vec::new(),
            temporary_workspace: false,
            checkout_mode: None,
            base_branch: None,
            source: None,
            tags: Vec::new(),
            parent_id: None,
            pull_requests: Vec::new(),
            needs_me_reason: None,
            progress: 0,
            progress_report: None,
            plan_session_id: None,
            plan: Vec::new(),
            created_at: timestamp,
            updated_at: timestamp,
            completed_at: None,
            completion_unread: false,
        }
    }
}

// ---------------------------------------------------------------------------
// Sessions and events
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case")]
pub enum SessionStatus {
    Starting,
    Running,
    WaitingApproval,
    WaitingInput,
    Completed,
    Failed,
    Interrupted,
    Archived,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case")]
pub enum SessionTurnOutcome {
    Completed,
    Interrupted,
    Failed,
}

impl SessionTurnOutcome {
    pub fn from_turn_status(status: &str) -> Option<Self> {
        match status {
            "completed" | "end_turn" => Some(Self::Completed),
            "interrupted" | "cancelled" => Some(Self::Interrupted),
            "failed" => Some(Self::Failed),
            _ => None,
        }
    }
}

impl SessionStatus {
    pub fn is_active(self) -> bool {
        matches!(
            self,
            Self::Starting | Self::Running | Self::WaitingApproval | Self::WaitingInput
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case")]
pub enum ApprovalKind {
    Command,
    FileChange,
    UserInput,
    Elicitation,
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case")]
pub enum ElicitationMode {
    Form,
    Url,
    Unsupported,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case")]
pub enum ElicitationFieldKind {
    String,
    Number,
    Integer,
    Boolean,
    SingleSelect,
    MultiSelect,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct ElicitationFieldOption {
    pub value: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub description: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct ElicitationField {
    pub name: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub description: Option<String>,
    pub kind: ElicitationFieldKind,
    pub required: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable, type = "unknown")]
    pub default_value: Option<JsonValue>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<ElicitationFieldOption>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub format: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub min_length: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub max_length: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub minimum: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub maximum: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub min_items: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub max_items: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct ApprovalElicitation {
    pub mode: ElicitationMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub server_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub raw_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub fields: Vec<ElicitationField>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub unsupported_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct ApprovalOption {
    pub id: String,
    pub label: String,
    pub tone: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct ApprovalRequest {
    pub id: String,
    pub session_id: Id,
    pub kind: ApprovalKind,
    pub title: String,
    pub detail: String,
    pub command: Option<String>,
    pub cwd: Option<String>,
    pub options: Vec<ApprovalOption>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub elicitation: Option<ApprovalElicitation>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct SessionSidebar {
    pub pinned: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case")]
pub enum SessionCheckoutMode {
    Worktree,
    Local,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct MemberAssignment {
    pub source_session_id: Id,
    pub source_agent_id: Id,
    pub title: String,
    pub prompt: String,
    pub progress: Option<TodoProgressReport>,
    pub accepted_at: Option<DateTime<Utc>>,
    pub note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub notify_lead: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub cancelled_at: Option<DateTime<Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub cancel_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub taken_over_by_lead: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub superseded_by_session_id: Option<Id>,
    // Last persisted event before a reused conversation received this assignment.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable, type = "number | null")]
    pub reply_after_seq: Option<i64>,
}

impl MemberAssignment {
    pub fn is_open(&self) -> bool {
        self.accepted_at.is_none() && self.cancelled_at.is_none()
    }
    pub fn is_closed(&self) -> bool {
        !self.is_open()
    }
}

/// The member session is the durable identity of an assignment. All sessions
/// on a team share the same Todo, while keeping separate runtime state.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct Session {
    pub id: Id,
    pub todo_id: Option<Id>,
    pub agent_id: Id,
    pub group_id: Option<Id>,
    pub membership_id: Option<Id>,
    pub workspace_id: Option<Id>,
    pub worktree_path: Option<String>,
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub base_branch: Option<String>,
    pub runtime: RuntimeKind,
    pub model: String,
    pub effort: Effort,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub reasoning_effort: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub codex_options: Option<CodexTurnOptions>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub acp_options: Option<Vec<AcpOptionSelection>>,
    pub status: SessionStatus,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub sidebar: Option<SessionSidebar>,
    /// Provider-native conversation id. Codex stores a thread id; ACP stores
    /// an ACP session id. Kept generic because both are resumed the same way.
    #[serde(default, alias = "codexThreadId")]
    pub native_session_id: Option<String>,
    pub turn_id: Option<String>,
    pub pending_approval: Option<Box<ApprovalRequest>>,
    pub unread: bool,
    #[ts(type = "number")]
    pub event_count: i64,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub last_event_at: Option<DateTime<Utc>>,
    /// Timestamp of the latest user-initiated turn or session creation.
    /// Unlike `updated_at` / `last_event_at`, streaming deltas and status ticks
    /// do not advance this field so concurrent sessions stay in stable order.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub last_turn_at: Option<DateTime<Utc>>,
    /// Copied from the Agent when the session starts. A later per-session
    /// override lives in the store, not here.
    #[serde(default)]
    pub default_approval_reviewer: ApprovalReviewer,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub last_turn_outcome: Option<SessionTurnOutcome>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub codex_account_id: Option<Id>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub assignment: Option<Box<MemberAssignment>>,
    /// Earlier assignments this member conversation carried before it was
    /// reused for a new one. Kept on the session so a lead can see what the
    /// same native conversation already worked on.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub assignment_history: Vec<MemberAssignment>,
    // Previous provider identities for resolving this session's read-only artifacts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub native_artifact_origins: Option<Vec<(RuntimeKind, Id, String)>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub agent_name_snapshot: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub agent_color_snapshot: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub group_name_snapshot: Option<String>,
    // A small sidebar projection. Full questions and answers stay in the event log.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub pending_async_question_ids: Option<Vec<Id>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case")]
pub enum SessionEventKind {
    Status,
    UserMessage,
    AssistantDelta,
    AssistantMessage,
    ReasoningDelta,
    Reasoning,
    ToolStarted,
    ToolOutputDelta,
    ToolCompleted,
    FileChange,
    Plan,
    ApprovalRequested,
    ApprovalResolved,
    QuestionRequested,
    QuestionResolved,
    TurnStarted,
    TurnCompleted,
    Error,
    Notice,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct SessionEvent {
    pub id: Id,
    pub session_id: Id,
    #[ts(type = "number")]
    pub seq: i64,
    pub kind: SessionEventKind,
    pub title: Option<String>,
    pub text: Option<String>,
    pub tool: Option<String>,
    pub status: Option<String>,
    #[ts(type = "unknown")]
    pub data: Option<JsonValue>,
    pub created_at: DateTime<Utc>,
}

impl SessionEvent {
    pub fn new(session_id: impl Into<String>, seq: i64, kind: SessionEventKind) -> Self {
        Self {
            id: uuid::Uuid::new_v4().to_string(),
            session_id: session_id.into(),
            seq,
            kind,
            title: None,
            text: None,
            tool: None,
            status: None,
            data: None,
            created_at: now(),
        }
    }

    pub fn text(mut self, text: impl Into<String>) -> Self {
        self.text = Some(text.into());
        self
    }

    pub fn title(mut self, title: impl Into<String>) -> Self {
        self.title = Some(title.into());
        self
    }

    pub fn tool(mut self, tool: impl Into<String>) -> Self {
        self.tool = Some(tool.into());
        self
    }

    pub fn status(mut self, status: impl Into<String>) -> Self {
        self.status = Some(status.into());
        self
    }

    pub fn data(mut self, data: JsonValue) -> Self {
        self.data = Some(data);
        self
    }
}

// ---------------------------------------------------------------------------
// Inbox
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case")]
pub enum InboxStatus {
    Unread,
    Read,
    Converted,
    Replied,
    Snoozed,
    Archived,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct InboxItem {
    pub id: Id,
    pub source: SourceRef,
    pub title: String,
    pub body: String,
    pub sender: Option<String>,
    pub received_at: DateTime<Utc>,
    pub status: InboxStatus,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub snooze_until: Option<DateTime<Utc>>,
    #[serde(default)]
    pub archived: bool,
    pub suggestion: Option<TriageSuggestion>,
    pub todo_id: Option<Id>,
    /// Workspace inferred from the source (for example a GitHub repo binding).
    #[serde(default)]
    pub workspace_id: Option<Id>,
}

// ---------------------------------------------------------------------------
// Settings, machines, bootstrap
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export, rename_all = "lowercase")]
pub enum Cadence {
    Once,
    Daily,
    Weekly,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct Routine {
    pub id: Id,
    pub title: String,
    pub prompt: String,
    pub first_run_at: DateTime<Utc>,
    pub timezone: String,
    pub cadence: Cadence,
    pub todo_id: Option<Id>,
    pub group_id: Option<Id>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub agent_id: Option<Id>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub project_id: Option<Id>,
    pub workspace_id: Option<Id>,
    pub enabled: bool,
    pub next_run_at: Option<DateTime<Utc>>,
    pub last_run_at: Option<DateTime<Utc>>,
    pub last_todo_id: Option<Id>,
    pub last_error: Option<String>,
    /// Set when an Agent scheduled this follow-up from its own session. The
    /// session can then replace or cancel only its own pending follow-up.
    #[serde(default)]
    #[ts(optional = nullable)]
    pub origin_session_id: Option<Id>,
    // When a session arranged a follow-up after the user continued a completed Todo.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub scheduled_while_completed_at: Option<DateTime<Utc>>,
}

impl Routine {
    pub fn continues_completed_todo(&self, todo: &Todo) -> bool {
        todo.status == TodoStatus::Done
            && self.todo_id.as_ref() == Some(&todo.id)
            && self.cadence == Cadence::Once
            && self.origin_session_id.is_some()
            && self.scheduled_while_completed_at.is_some_and(|scheduled_at| {
                todo.completed_at.is_none_or(|completed_at| scheduled_at >= completed_at)
            })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct SaveRoutineParams {
    #[ts(optional = nullable)]
    pub id: Option<Id>,
    pub title: String,
    pub prompt: String,
    pub first_run_at: DateTime<Utc>,
    pub timezone: String,
    pub cadence: Cadence,
    #[ts(optional = nullable)]
    pub todo_id: Option<Id>,
    #[ts(optional = nullable)]
    pub group_id: Option<Id>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub agent_id: Option<Id>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub project_id: Option<Id>,
    #[ts(optional = nullable)]
    pub workspace_id: Option<Id>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct SetRoutineEnabledParams {
    pub id: Id,
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct DeleteRoutineParams {
    pub id: Id,
}

#[derive(Debug, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct TodoBackgroundParams {
    pub todo_id: Id,
}

#[derive(Debug, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct SetTodoBackgroundPausedParams {
    pub todo_id: Id,
    pub paused: bool,
}

#[derive(Debug, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct RetryBackgroundRunParams {
    pub todo_id: Id,
    pub key: String,
}

#[derive(Debug, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case")]
pub enum BackgroundRunStatus {
    Queued,
    Delivered,
    Failed,
    Unconfirmed,
    Skipped,
    Cancelled,
}

#[derive(Debug, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case")]
pub enum BackgroundTrigger {
    Routine,
    Followup,
    AgentFollowup,
    Delegation,
    Question,
    Approval,
    PullRequest,
    Weekly,
    Lark,
    Github,
    Other,
}

#[derive(Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct BackgroundRun {
    pub key: String,
    pub source: BackgroundTrigger,
    pub status: BackgroundRunStatus,
    pub reason: Option<String>,
    pub session_id: Option<Id>,
    pub queued_at: Option<DateTime<Utc>>,
    pub dispatched_at: Option<DateTime<Utc>>,
    pub finished_at: Option<DateTime<Utc>>,
    pub retry_of: Option<String>,
    pub can_retry: bool,
}

#[derive(Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct TodoBackground {
    pub paused: bool,
    pub runs: Vec<BackgroundRun>,
}

// ---------------------------------------------------------------------------
// Memory
// ---------------------------------------------------------------------------

/// User-maintained documents. Legacy group and agent files are archived offline.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS, Default)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case")]
pub enum MemoryMode {
    Always,
    #[default]
    OnDemand,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case")]
pub enum MemoryScope {
    Global,
    Todo,
    Project,
}

impl MemoryScope {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Global => "global",
            Self::Todo => "todo",
            Self::Project => "project",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        Some(match value {
            "global" => Self::Global,
            "todo" => Self::Todo,
            "project" => Self::Project,
            _ => return None,
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct Memory {
    pub id: Id,
    pub scope: MemoryScope,
    pub scope_id: Id,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub mode: MemoryMode,
    #[serde(default)]
    pub file_path: String,
    pub content: String,
    // Preserve provenance for migrated entries.
    #[serde(default)]
    #[ts(optional = nullable)]
    pub source_session_id: Option<Id>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct RememberParams {
    pub session_id: Id,
    pub content: String,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub scope: Option<MemoryScope>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct RecallParams {
    pub session_id: Id,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub query: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub scope: Option<MemoryScope>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct ReadMemoryParams {
    pub session_id: Id,
    pub id: Id,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct MemorySyncStatus {
    pub synced: bool,
    pub omitted_ids: Vec<Id>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct RepoRules {
    pub files: Vec<String>,
    pub workspace_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct RepoRulesParams {
    pub project_id: Id,
}

/// A person writing memory from the UI. Agent writes go through
/// `RememberParams`, which is bound to a session.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct AddMemoryParams {
    pub scope: MemoryScope,
    pub scope_id: Id,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub title: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub mode: Option<MemoryMode>,
    pub content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct UpdateMemoryParams {
    pub id: Id,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub title: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub mode: Option<MemoryMode>,
    pub content: String,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub scope: Option<MemoryScope>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub scope_id: Option<Id>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct ListMemoriesParams {
    pub scope: MemoryScope,
    pub scope_id: Id,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct DeleteMemoryParams {
    pub id: Id,
}

// ---------------------------------------------------------------------------
// Agent-scheduled follow-ups and durable approvals
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct ScheduleFollowupParams {
    pub session_id: Id,
    /// Relative delay. The daemon owns the clock so an Agent cannot race it.
    #[serde(default)]
    #[ts(optional = nullable)]
    pub delay_seconds: Option<i64>,
    /// Absolute time, used when the caller already resolved one.
    #[serde(default)]
    #[ts(optional = nullable)]
    pub at: Option<DateTime<Utc>>,
    pub prompt: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct CancelFollowupParams {
    pub session_id: Id,
}

/// A durable request for user input or approval. The daemon keeps it in
/// SQLite so the user can process it after a restart.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub enum ApprovalAction {
    /// A durable question answered through Agenta's UI.
    AskUser,
    TodoComplete,
    LarkReply {
        text: String,
    },
    /// The PR is identified by URL so the Agent can copy what it just saw.
    GithubComment {
        url: String,
        body: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case")]
pub enum PendingActionStatus {
    Pending,
    Approved,
    Rejected,
    Superseded,
    Failed,
}

impl PendingActionStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Approved => "approved",
            Self::Rejected => "rejected",
            Self::Superseded => "superseded",
            Self::Failed => "failed",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        Some(match value {
            "pending" => Self::Pending,
            "approved" => Self::Approved,
            "rejected" => Self::Rejected,
            "superseded" => Self::Superseded,
            "failed" => Self::Failed,
            _ => return None,
        })
    }
}

/// A member contribution as it was recorded when the Todo was submitted.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct AssignmentReceipt {
    pub session_id: Id,
    pub agent_name: String,
    pub title: String,
    pub accepted_at: DateTime<Utc>,
    pub note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub runtime: Option<RuntimeKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub progress: Option<TodoProgressReport>,
}

/// Criteria and references recorded by Agenta when a session requests review.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct TodoCompletionSnapshot {
    pub done_when: String,
    pub done_when_revision: Option<Id>,
    pub workspace_id: Option<Id>,
    pub branch: Option<String>,
    pub turn_id: Option<String>,
    pub pull_requests: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub assignments: Option<Vec<AssignmentReceipt>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case")]
pub enum ChiefReviewStatus {
    Pending,
    Running,
    Passed,
    Rejected,
    Escalated,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct ChiefReviewCheck {
    pub criterion: String,
    pub passed: bool,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub note: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct ChiefReview {
    pub status: ChiefReviewStatus,
    pub agent_id: Id,
    pub agent_name: String,
    pub round: u32,
    pub max_rounds: u32,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub checks: Vec<ChiefReviewCheck>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct PendingAction {
    pub id: Id,
    pub session_id: Id,
    pub todo_id: Option<Id>,
    pub title: String,
    pub detail: String,
    pub action: ApprovalAction,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub completion_snapshot: Option<TodoCompletionSnapshot>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub chief_review: Option<ChiefReview>,
    pub status: PendingActionStatus,
    // While present and in the future, the MCP bridge is waiting for an in-turn answer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub question_wait_until: Option<DateTime<Utc>>,
    #[serde(default)]
    pub auto_authorized: bool,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub result: Option<String>,
    pub created_at: DateTime<Utc>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub resolved_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct RequestApprovalParams {
    pub session_id: Id,
    pub title: String,
    pub detail: String,
    pub action: ApprovalAction,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct ResolveActionParams {
    pub id: Id,
    /// `approve`, `reject`, or `answer` for an AskUser action.
    pub decision: String,
    // Todo rejection feedback or an AskUser answer.
    #[serde(default)]
    #[ts(optional = nullable)]
    pub feedback: Option<String>,
    // The version shown in the owner's acceptance card.
    #[serde(default)]
    #[ts(optional = nullable)]
    pub review_version: Option<Id>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export, rename_all = "camelCase")]
pub struct GetTodoContextParams {
    pub session_id: Id,
}

/// Only the fields a lead needs to select a member for a new assignment.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct GroupMemberDetail {
    pub agent_id: Id,
    pub name: String,
    pub duty: String,
    pub runtime: RuntimeKind,
    pub model: String,
}

/// Only the current task and the session's already-authorized execution address.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct TodoContext {
    pub session_id: Id,
    pub todo_id: Id,
    pub title: String,
    pub description: String,
    pub done_when: String,
    pub status: TodoStatus,
    pub needs_me_reason: Option<String>,
    pub due_at: Option<DateTime<Utc>>,
    pub progress: i32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub progress_report: Option<TodoProgressReport>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub assignment_progress: Option<TodoProgressReport>,
    pub updated_at: DateTime<Utc>,
    pub agent_id: Id,
    pub group_id: Option<Id>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub group_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub group_rules: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub member_duty: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub group_members: Option<Vec<String>>,
    /// Lead-only member defaults in groupMembers order.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub group_member_details: Option<Vec<GroupMemberDetail>>,
    pub workspace_id: Option<Id>,
    pub cwd: Option<String>,
    #[serde(default)]
    pub recent_answered_questions: Vec<AnsweredQuestionSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export, rename_all = "camelCase")]
pub struct AskUserParams {
    pub session_id: Id,
    pub question: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct ListTodoActionsParams {
    pub todo_id: Id,
}

// ---------------------------------------------------------------------------
// Group lead delegation
// ---------------------------------------------------------------------------

/// State of the newly appended instruction when delegation.steer returns.
/// Sending does not imply that the member has received it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case")]
pub enum DelegationSteerStatus {
    Queued,
    Sending,
    Paused,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case")]
pub enum DelegationScope {
    #[default]
    Open,
    Recent,
    All,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct DelegationCounts {
    pub open: u32,
    pub accepted: u32,
    pub cancelled: u32,
    pub taken_over: u32,
    pub legacy_open: u32,
    pub legacy_closed: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct DelegationListResult {
    pub scope: DelegationScope,
    pub items: Vec<Delegation>,
    pub counts: DelegationCounts,
    pub hidden_closed: u32,
    pub has_more_closed: bool,
}

/// A member session on a shared Todo, or a legacy child Todo without assignment metadata.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct Delegation {
    pub todo: Todo,
    pub agent_name: String,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub session_id: Option<Id>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub session_status: Option<SessionStatus>,
    /// The selected session can differ from the member's current defaults.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub session_runtime: Option<RuntimeKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub session_model: Option<String>,
    /// The member's latest conclusion, trimmed for a status check.
    #[serde(default)]
    #[ts(optional = nullable)]
    pub last_message: Option<String>,
    /// More text from the same reply is available via a targeted check.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub next_message_offset: Option<u32>,
    /// A write the member is waiting on the person to approve.
    #[serde(default)]
    #[ts(optional = nullable)]
    pub pending_approval: Option<String>,
    /// The git branch the member's session works on, when it has one.
    #[serde(default)]
    #[ts(optional = nullable)]
    pub branch: Option<String>,
    /// The worktree or working directory the member's session runs in.
    #[serde(default)]
    #[ts(optional = nullable)]
    pub worktree_path: Option<String>,
    // Only present on delegation.steer, never persisted with the Todo.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub steer_status: Option<DelegationSteerStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub assignment: Option<Box<MemberAssignment>>,
    /// Assignments this member conversation already carried before the lead
    /// reused it, oldest first.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub assignment_history: Vec<MemberAssignment>,
    /// True when delegation.create dispatched into an existing idle conversation
    /// instead of opening a new session.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub reused_session: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub last_reply_at: Option<DateTime<Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable, type = "number | null")]
    pub last_reply_seq: Option<i64>,
}

/// Where an outbound message is going. The destination decides which
/// credential the daemon uses; the Agent never holds one.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case")]
pub enum DeliveryDestination {
    Lark,
    Desktop,
    Github,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case")]
pub enum DeliveryState {
    Pending,
    Sending,
    Sent,
    Failed,
}

/// One outbound message. Written before the network call so an approval
/// survives a restart between the decision and the send.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct Delivery {
    pub id: Id,
    pub destination: DeliveryDestination,
    /// The Lark message id, GitHub repo#number, or desktop channel.
    pub target: String,
    pub kind: String,
    #[ts(type = "unknown")]
    pub payload: JsonValue,
    pub idempotency_key: String,
    pub state: DeliveryState,
    pub attempts: u32,
    pub last_error: Option<String>,
    pub result: Option<String>,
    pub created_at: DateTime<Utc>,
    pub sent_at: Option<DateTime<Utc>>,
}

/// A window where notifications are held. `end` may be earlier than `start`,
/// which means the window crosses midnight.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct QuietHours {
    /// "22:00", local time.
    pub start: String,
    /// "08:00", local time.
    pub end: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct EnqueueDeliveryParams {
    pub destination: DeliveryDestination,
    pub kind: String,
    pub target: String,
    #[ts(type = "unknown")]
    pub payload: JsonValue,
    pub idempotency_key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct DeliveryAckParams {
    pub ids: Vec<Id>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct LinkPullRequestParams {
    pub session_id: Id,
    /// A GitHub PR URL. Takes precedence over `repo` and `number`.
    #[serde(default)]
    #[ts(optional = nullable)]
    pub url: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub repo: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub number: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct DelegateParams {
    pub session_id: Id,
    /// Member name or id. The lead may only delegate inside its own group.
    pub agent: String,
    pub title: String,
    pub prompt: String,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub workspace_id: Option<Id>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub notify_lead: Option<bool>,
    /// Force a new member session even when an idle accepted one is reusable.
    #[serde(default)]
    #[ts(optional = nullable)]
    pub fresh_session: Option<bool>,
    /// Reuse this exact member session. Ignored when fresh_session is true.
    #[serde(default)]
    #[ts(optional = nullable)]
    pub target_session_id: Option<Id>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub replaces_assignment_id: Option<Id>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct CheckDelegationsParams {
    pub session_id: Id,
    /// Member session ID or legacy child Todo ID. Omit to list assignments in scope.
    #[serde(default, alias = "todoId")]
    #[ts(optional = nullable)]
    pub assignment_id: Option<Id>,
    /// Unicode character offset in this member's latest reply.
    #[serde(default)]
    #[ts(optional = nullable)]
    pub message_offset: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub scope: Option<DelegationScope>,
    // Maximum closed items in recent or all, never limits open work.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct SteerDelegationParams {
    pub session_id: Id,
    #[serde(alias = "todoId")]
    pub assignment_id: Id,
    pub message: String,
    #[serde(default)]
    pub resume_failed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct CancelDelegationParams {
    pub session_id: Id,
    #[serde(alias = "todoId")]
    pub assignment_id: Id,
    pub reason: String,
    #[serde(default)]
    pub taken_over: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct AcceptDelegationParams {
    pub session_id: Id,
    #[serde(alias = "todoId")]
    pub assignment_id: Id,
    // What the lead verified, kept as a memory on the shared Todo.
    #[serde(default)]
    #[ts(optional = nullable)]
    pub note: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case")]
pub enum InputCommandAction {
    Todo,
    Inbox,
    Start,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct InputCommand {
    pub id: Id,
    pub trigger: String,
    pub aliases: Vec<String>,
    pub action: InputCommandAction,
}

fn default_true() -> bool {
    true
}

fn default_input_commands() -> Vec<InputCommand> {
    [
        ("todo", "/todo", &["记一下"][..], InputCommandAction::Todo),
        ("inbox", "/inbox", &[][..], InputCommandAction::Inbox),
        ("start", "/do", &["帮我做"][..], InputCommandAction::Start),
    ]
    .into_iter()
    .map(|(id, trigger, aliases, action)| InputCommand {
        id: id.into(),
        trigger: trigger.into(),
        aliases: aliases.iter().map(|alias| (*alias).into()).collect(),
        action,
    })
    .collect()
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct BackgroundLimits {
    pub enabled: bool,
    pub max_concurrent_sessions: Option<u32>,
    pub max_concurrent_timers: Option<u32>,
    pub launch_window: Option<BackgroundLaunchWindow>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct BackgroundLaunchWindow {
    pub hours: u16,
    pub max_total: Option<u32>,
    pub max_per_todo: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct AppSettings {
    pub onboarded: bool,
    pub default_agent_id: Option<Id>,
    pub default_group_id: Option<Id>,
    pub router_agent_id: Option<Id>,
    pub default_workspace_id: Option<Id>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub default_todo_checkout_mode: Option<SessionCheckoutMode>,
    #[serde(default = "default_input_commands")]
    pub input_commands: Vec<InputCommand>,
    #[serde(default)]
    pub quiet_hours: Option<QuietHours>,
    /// Kept so older settings JSON still loads. The independent weekly review
    /// no longer runs automatically; use a routine and the weekly template.
    #[serde(default)]
    pub weekly_review: bool,
    /// Pre-review top-level Todo completion requests with the personal Chief of Staff (`default_agent_id`).
    #[serde(default = "default_true")]
    pub chief_review: bool,
    /// Per-runtime environment overrides (e.g. `HTTPS_PROXY`, `NO_PROXY`), keyed by runtime kind (`antigravity`, `codex`, `dsh`).
    #[serde(default)]
    #[ts(as = "Option<BTreeMap<String, RuntimeSettings>>", optional)]
    pub runtime_config: BTreeMap<String, RuntimeSettings>,
    #[serde(default)]
    pub runtime_env: BTreeMap<String, BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub background_limits: Option<BackgroundLimits>,
    pub theme: String,
    pub capture_shortcut: String,
    pub agenta_home: String,
    pub created_at: DateTime<Utc>,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            onboarded: false,
            default_agent_id: None,
            default_group_id: None,
            router_agent_id: None,
            default_workspace_id: None,
            default_todo_checkout_mode: None,
            input_commands: default_input_commands(),
            quiet_hours: None,
            weekly_review: false,
            chief_review: false,
            runtime_config: BTreeMap::new(),
            runtime_env: BTreeMap::new(),
            background_limits: None,
            theme: "dark".to_string(),
            capture_shortcut: "Alt+Space".to_string(),
            agenta_home: String::new(),
            created_at: now(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct Machine {
    pub id: Id,
    pub name: String,
    pub kind: String,
    pub status: String,
    pub detail: String,
    pub is_local: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct StorageStats {
    #[ts(type = "number")]
    pub size_bytes: i64,
    #[ts(type = "number")]
    pub reclaimable_bytes: i64,
    pub busy: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct Bootstrap {
    /// Read-only capability for local previews. Never used as RPC authorization.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub asset_token: Option<String>,
    #[serde(default)]
    #[ts(as = "Option<Vec<CodexAccount>>", optional)]
    pub codex_accounts: Vec<CodexAccount>,
    pub settings: AppSettings,
    pub agents: Vec<Agent>,
    pub groups: Vec<Group>,
    pub memberships: Vec<Membership>,
    pub router: Option<RouterRole>,
    pub workspaces: Vec<Workspace>,
    #[serde(default)]
    #[ts(as = "Option<Vec<Project>>", optional)]
    pub projects: Vec<Project>,
    pub todos: Vec<Todo>,
    pub sessions: Vec<Session>,
    pub inbox: Vec<InboxItem>,
    #[serde(default)]
    pub routines: Vec<Routine>,
    #[serde(default)]
    pub memories: Vec<Memory>,
    #[serde(default)]
    pub memory_legacy_count: u32,
    #[serde(default)]
    pub pending_actions: Vec<PendingAction>,
    pub runtimes: Vec<RuntimeInfo>,
    pub machines: Vec<Machine>,
    #[serde(default)]
    pub sources: Vec<SourceInfo>,
    pub app_version: String,
    pub home: String,
}

// ---------------------------------------------------------------------------
// RPC envelope
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct RpcRequest {
    pub jsonrpc: String,
    #[ts(type = "string | number")]
    pub id: JsonValue,
    pub method: String,
    #[ts(type = "unknown")]
    pub params: Option<JsonValue>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct RpcError {
    #[ts(type = "number")]
    pub code: i64,
    pub message: String,
    #[ts(type = "unknown")]
    pub data: Option<JsonValue>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct RpcResponse {
    pub jsonrpc: String,
    #[ts(type = "string | number")]
    pub id: JsonValue,
    #[ts(type = "unknown")]
    pub result: Option<JsonValue>,
    pub error: Option<RpcError>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub enum ServerEvent {
    Bootstrap { bootstrap: Bootstrap },
    TodoUpserted { todo: Todo },
    TodoRemoved { id: Id },
    SessionUpserted { session: Session },
    SessionRemoved { id: Id },
    SessionEvent { event: SessionEvent },
    ArtifactsChanged {
        #[serde(rename = "sessionId")]
        #[ts(rename = "sessionId")]
        session_id: Id,
    },
    ConversationQueueChanged {
        #[serde(rename = "sessionId")]
        #[ts(rename = "sessionId")]
        session_id: Id,
    },
    InboxUpserted { item: InboxItem },
    RoutineUpserted { routine: Routine },
    RoutineRemoved { id: Id },
    BackgroundChanged {
        #[serde(rename = "todoId")]
        #[ts(rename = "todoId")]
        todo_id: Id,
    },
    MemoryUpserted { memory: Memory },
    MemoryRemoved { id: Id },
    PendingActionUpserted { action: PendingAction },
    AgentUpserted { agent: Agent },
    GroupUpserted { group: Group },
    WorkspaceUpserted { workspace: Workspace },
    RuntimeAuthUpdated { auth: RuntimeAuthState },
    RuntimeUpdateUpdated { state: RuntimeUpdateState },
    Runtimes { runtimes: Vec<RuntimeInfo> },
    Sources { sources: Vec<SourceInfo> },
    LarkSetupChanged { id: Id },
    SpaceWorkerChanged,
    SettingsUpdated { settings: AppSettings },
    Toast { level: String, message: String },
}

// ---------------------------------------------------------------------------
// Params
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case")]
pub enum SpaceWorkerRunStatus {
    Pending,
    Starting,
    Running,
    Ready,
    Sending,
    Published,
    Failed,
    LeaseLost,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct SpaceWorkerRun {
    pub run_id: Id,
    pub title: String,
    pub description: String,
    pub done_when: String,
    pub status: SpaceWorkerRunStatus,
    pub session_id: Option<Id>,
    pub problem: Option<String>,
    pub summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub followup_note: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case")]
pub enum SpaceWorkerConnectionStatus {
    Online,
    Reconnecting,
    Paused,
    Revoked,
    Disconnected,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct SpaceWorkerConnection {
    pub id: Id,
    pub source: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project_id: Option<Id>,
    pub agent_id: Id,
    pub runtime: RuntimeKind,
    pub workspace_path: Option<String>,
    pub status: SpaceWorkerConnectionStatus,
    pub run: Option<SpaceWorkerRun>,
}

#[derive(Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export, rename_all = "camelCase")]
pub struct SpaceWorkerConnectParams {
    pub invite_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project_id: Option<Id>,
    pub agent_id: Id,
    // An explicit null chooses an isolated scratch directory.
    pub workspace_id: Option<Id>,
}

#[derive(Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export, rename_all = "camelCase")]
pub struct SpaceWorkerRespondParams {
    pub connection_id: Id,
    pub run_id: Id,
    pub accept: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub start_fresh: Option<bool>,
}

#[derive(Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export, rename_all = "camelCase")]
pub struct SpaceWorkerPublishParams {
    pub connection_id: Id,
    pub run_id: Id,
    // The exact text reviewed locally, including when copied from the summary.
    pub result: String,
}

#[derive(Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export, rename_all = "camelCase")]
pub struct SpaceWorkerConnectionParams {
    pub connection_id: Id,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct CompleteOnboardingParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub reasoning_effort: Option<String>,
    pub runtime: RuntimeKind,
    pub model: String,
    pub effort: Effort,
    pub working_dir: Option<String>,
    pub agent_name: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct CreateTodoParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub request_id: Option<Id>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub project_id: Option<Id>,
    pub title: String,
    pub description: Option<String>,
    pub done_when: Option<String>,
    pub status: Option<TodoStatus>,
    pub priority: Option<Priority>,
    pub quadrant: Option<Quadrant>,
    pub due_at: Option<DateTime<Utc>>,
    #[ts(optional = nullable)]
    pub planned_start_at: Option<DateTime<Utc>>,
    #[ts(optional = nullable)]
    pub prerequisite_ids: Option<Vec<Id>>,
    pub group_id: Option<Id>,
    pub assignee_agent_id: Option<Id>,
    pub workspace_ids: Option<Vec<Id>>,
    #[ts(optional = nullable)]
    pub temporary_workspace: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub checkout_mode: Option<SessionCheckoutMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub base_branch: Option<String>,
    pub source: Option<SourceRef>,
    pub tags: Option<Vec<String>>,
    pub parent_id: Option<Id>,
}

/// A Todo an Agent opened for itself while working on another one. The group
/// and workspaces are inherited from the session's Todo, so a finding lands
/// where the work happened instead of in an unassigned pile.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct CreateTodoFromSessionParams {
    pub session_id: Id,
    pub title: String,
    pub detail: Option<String>,
    pub due_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct UpdateTodoParams {
    pub id: Id,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub project_id: Option<Id>,
    pub title: Option<String>,
    pub description: Option<String>,
    pub done_when: Option<String>,
    pub status: Option<TodoStatus>,
    pub priority: Option<Priority>,
    pub quadrant: Option<Quadrant>,
    pub due_at: Option<DateTime<Utc>>,
    #[ts(optional = nullable)]
    pub planned_start_at: Option<DateTime<Utc>>,
    #[ts(optional = nullable)]
    pub prerequisite_ids: Option<Vec<Id>>,
    #[ts(optional = nullable)]
    pub clear_planned_start_at: Option<bool>,
    pub clear_due_at: Option<bool>,
    pub group_id: Option<Id>,
    pub clear_group: Option<bool>,
    pub assignee_agent_id: Option<Id>,
    pub clear_assignee: Option<bool>,
    pub workspace_ids: Option<Vec<Id>>,
    #[ts(optional = nullable)]
    pub temporary_workspace: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub checkout_mode: Option<SessionCheckoutMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub base_branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub clear_base_branch: Option<bool>,
    pub needs_me_reason: Option<String>,
    pub clear_needs_me: Option<bool>,
    pub progress: Option<i32>,
    pub plan: Option<Vec<PlanStep>>,
    pub tags: Option<Vec<String>>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct CreateSessionParams {
    pub todo_id: Option<Id>,
    pub agent_id: Option<Id>,
    pub group_id: Option<Id>,
    pub workspace_id: Option<Id>,
    #[ts(optional = nullable)]
    pub temporary_workspace: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub checkout_mode: Option<SessionCheckoutMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub base_branch: Option<String>,
    pub cwd: Option<String>,
    pub title: Option<String>,
    /// First user message. When present it replaces the generated Todo prompt,
    /// so creating a session from the composer starts exactly one turn.
    pub initial_prompt: Option<String>,
    #[ts(optional = nullable)]
    pub attachments: Option<Vec<UploadAttachment>>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub runtime_override: Option<RuntimeKind>,
    #[ts(optional = nullable)]
    pub model_override: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub effort_override: Option<String>,
    #[ts(optional = nullable)]
    pub codex_options: Option<CodexTurnOptions>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub acp_options: Option<Vec<AcpOptionSelection>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub request_id: Option<Id>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct AcpOptionSelection {
    pub config_id: String,
    pub value: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct ConversationCatalogParams {
    #[serde(default)]
    #[ts(optional = nullable)]
    pub include_commands: Option<bool>,
    pub agent_id: Id,
    pub todo_id: Option<Id>,
    pub workspace_id: Option<Id>,
    pub group_id: Option<Id>,
    pub temporary_workspace: Option<bool>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub runtime_override: Option<RuntimeKind>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct ConversationSkillsParams {
    pub agent_id: Id,
    #[ts(optional = nullable)]
    pub session_id: Option<Id>,
    #[ts(optional = nullable)]
    pub todo_id: Option<Id>,
    #[ts(optional = nullable)]
    pub workspace_id: Option<Id>,
    #[ts(optional = nullable)]
    pub group_id: Option<Id>,
    #[ts(optional = nullable)]
    pub temporary_workspace: Option<bool>,
    #[ts(optional = nullable)]
    pub runtime_override: Option<RuntimeKind>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export, rename_all = "camelCase")]
pub struct ConversationSkillParams {
    #[serde(flatten)]
    pub scope: ConversationSkillsParams,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct ConversationSkill {
    pub name: String,
    #[ts(optional = nullable)]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub alias_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct ConversationSkillDetail {
    pub name: String,
    #[ts(optional = nullable)]
    pub description: Option<String>,
    pub path: String,
    pub content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct ConfigureAcpOptionParams {
    pub session_id: Id,
    pub config_id: String,
    pub value: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum AntigravityPermissionMode {
    Default,
    AcceptEdits,
    Auto,
    FullAccess,
}

impl AntigravityPermissionMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Default => "default",
            Self::AcceptEdits => "accept-edits",
            Self::Auto => "auto",
            Self::FullAccess => "full-access",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum DshPermissionMode {
    Default,
    AcceptEdits,
    FullAccess,
    // Native DSH launch presets are distinct from legacy ACP mode ids.
    ReadOnly,
    WorkspaceWrite,
    DangerFullAccess,
}

impl DshPermissionMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Default => "default",
            Self::AcceptEdits => "accept-edits",
            Self::FullAccess => "full-access",
            Self::ReadOnly => "read-only",
            Self::WorkspaceWrite => "workspace-write",
            Self::DangerFullAccess => "danger-full-access",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum CodexPermissionPreset {
    AskForApproval,
    AutoAcceptEdits,
    ApproveForMe,
    FullAccess,
    ReadOnly,
}

impl CodexPermissionPreset {
    pub fn approval_policy(self) -> &'static str {
        match self {
            Self::AskForApproval => "untrusted",
            Self::AutoAcceptEdits | Self::ApproveForMe => "on-request",
            Self::FullAccess | Self::ReadOnly => "never",
        }
    }

    pub fn reviewer(self) -> ApprovalReviewer {
        match self {
            Self::ApproveForMe => ApprovalReviewer::AutoReview,
            Self::AskForApproval | Self::AutoAcceptEdits | Self::FullAccess | Self::ReadOnly => {
                ApprovalReviewer::User
            }
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct CodexTurnOptions {
    #[ts(optional = nullable)]
    pub model: Option<String>,
    #[ts(optional = nullable)]
    pub reasoning_effort: Option<String>,
    #[ts(optional = nullable)]
    pub plan_mode: Option<bool>,
    #[ts(optional = nullable)]
    pub fast: Option<bool>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub permission_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub permission_preset: Option<CodexPermissionPreset>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct ConfigureCodexParams {
    pub session_id: Id,
    pub options: CodexTurnOptions,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct ConfigureSessionTargetParams {
    pub session_id: Id,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub agent_id: Option<Id>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub runtime: Option<RuntimeKind>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub model: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub reasoning_effort: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub clear_reasoning_effort: Option<bool>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub fast: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct SendMessageParams {
    pub session_id: Id,
    pub text: String,
    #[ts(optional = nullable)]
    pub attachments: Option<Vec<UploadAttachment>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct QueuedAttachment {
    pub index: usize,
    pub name: String,
    pub mime_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub storage_key: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct QueuedConversationMessage {
    pub id: Id,
    pub text: String,
    pub attachment_names: Vec<String>,
    #[serde(default)]
    pub attachments: Vec<QueuedAttachment>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct ConversationQueue {
    pub messages: Vec<QueuedConversationMessage>,
    pub paused: bool,
    pub sending_id: Option<Id>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct ConversationSearchHit {
    pub session_id: Id,
    #[ts(type = "number | null")]
    pub seq: Option<i64>,
    pub title: String,
    pub excerpt: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct UploadAttachment {
    pub name: String,
    pub mime_type: String,
    pub data: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct ApproveParams {
    pub session_id: Id,
    pub approval_id: String,
    pub decision: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable, type = "unknown")]
    pub content: Option<JsonValue>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct AddWorkspaceParams {
    pub path: String,
    pub name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct SetWorkspaceDefaultGroupParams {
    pub workspace_id: Id,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    pub group_id: Option<Id>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct CreateAgentParams {
    pub name: String,
    pub title: Option<String>,
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub codex_account_id: Option<Id>,
    pub runtime: RuntimeKind,
    pub model: String,
    pub effort: Option<Effort>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub reasoning_effort: Option<String>,
    pub approval_reviewer: Option<ApprovalReviewer>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub default_permission_mode: Option<String>,
    // Legacy fields are read only as defaults for their original provider.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub antigravity_permission_mode: Option<AntigravityPermissionMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub dsh_permission_mode: Option<DshPermissionMode>,
    pub system_prompt: Option<String>,
    pub skills: Option<Vec<String>>,
    pub skill_isolation: Option<bool>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub inherit_global_memory: Option<bool>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub permissions: Option<AgentPermissions>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub color: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct UpdateAgentParams {
    pub agent_id: Id,
    pub name: Option<String>,
    pub title: Option<String>,
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub codex_account_id: Option<Id>,
    pub runtime: Option<RuntimeKind>,
    pub model: Option<String>,
    pub effort: Option<Effort>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub reasoning_effort: Option<String>,
    pub approval_reviewer: Option<ApprovalReviewer>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub default_permission_mode: Option<String>,
    // Legacy fields are read only as defaults for their original provider.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub antigravity_permission_mode: Option<AntigravityPermissionMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub dsh_permission_mode: Option<DshPermissionMode>,
    pub system_prompt: Option<String>,
    pub skills: Option<Vec<String>>,
    pub skill_isolation: Option<bool>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub inherit_global_memory: Option<bool>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub permissions: Option<AgentPermissions>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub color: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct DeleteAgentParams {
    pub agent_id: Id,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub archive_idle_sessions: Option<bool>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub replacement_lead_by_group: Option<BTreeMap<Id, Id>>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct UpdateGroupParams {
    pub group_id: Id,
    pub name: Option<String>,
    pub emoji: Option<String>,
    pub description: Option<String>,
    pub lead_agent_id: Option<Id>,
    pub member_ids: Option<Vec<Id>>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub members: Option<Vec<GroupMemberInput>>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub lead_duty: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub lead_extra_skills: Option<Vec<String>>,
    pub granted_skills: Option<Vec<String>>,
    pub allowed_workspace_ids: Option<Vec<Id>>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub permissions: Option<GroupPermissions>,
    pub rules: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct AddGroupMemberParams {
    pub group_id: Id,
    pub agent_id: Id,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct DeleteGroupParams {
    pub group_id: Id,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub archive_idle_sessions: Option<bool>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct RemovalImpact {
    pub running_sessions: Vec<Session>,
    pub idle_sessions: Vec<Session>,
    pub active_todos: Vec<Todo>,
    pub leading_groups: Vec<Group>,
    pub member_groups: Vec<Group>,
    pub linked_projects: Vec<Project>,
    pub linked_workspaces: Vec<Workspace>,
    pub linked_routines_count: u32,
    pub linked_bots_count: u32,
    pub memories_count: u32,
    pub has_bot: bool,
    pub has_space_worker: bool,
    pub active_worker: bool,
    pub is_default_group: bool,
    pub is_default_agent: bool,
    pub is_router_agent: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct UpdateAgentBotParams {
    pub agent_id: Id,
    /// `None` clears the binding.
    pub bot: Option<BotBinding>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct CreateGroupParams {
    pub name: String,
    pub emoji: Option<String>,
    pub description: Option<String>,
    pub lead_agent_id: Id,
    pub member_ids: Option<Vec<Id>>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub members: Option<Vec<GroupMemberInput>>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub lead_duty: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub lead_extra_skills: Option<Vec<String>>,
    pub granted_skills: Option<Vec<String>>,
    pub allowed_workspace_ids: Option<Vec<Id>>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub rules: Option<Vec<String>>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub permissions: Option<GroupPermissions>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct InboxActionParams {
    pub id: Id,
    pub action: String,
    pub group_id: Option<Id>,
    pub priority: Option<Priority>,
    pub quadrant: Option<Quadrant>,
    pub reply: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub snooze_until: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct TriageParams {
    pub text: String,
    pub workspace_id: Option<Id>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct SessionEventsParams {
    pub session_id: Id,
    #[ts(type = "number")]
    pub after_seq: Option<i64>,
    /// Exclusive upper bound for reading the preceding history window.
    #[ts(optional, type = "number")]
    pub before_seq: Option<i64>,
    /// Omit for the original complete audit replay.
    #[ts(optional)]
    pub page_size: Option<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case")]
pub enum ArtifactSource {
    Workspace,
    Antigravity,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case")]
pub enum ArtifactFormat {
    Markdown,
    Text,
    File,
    Image,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case")]
pub enum ArtifactRole {
    #[default]
    Referenced,
    Produced,
    Deliverable,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct PinArtifactParams {
    pub session_id: Id,
    pub source: ArtifactSource,
    pub path: String,
    pub pinned: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct ListTodoArtifactsParams {
    pub todo_id: Id,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct ConversationArtifact {
    // Opaque identity of a verified file, shared across sessions with the same root.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub canonical_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub registered_at: Option<DateTime<Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub session_id: Option<Id>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub agent_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub session_title: Option<String>,
    #[serde(default)]
    pub role: ArtifactRole,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default = "default_true")]
    pub exists: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub created_at: Option<DateTime<Utc>>,
    pub source: ArtifactSource,
    pub format: ArtifactFormat,
    pub path: String,
    pub title: String,
    pub updated_at: DateTime<Utc>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub line: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub column: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct WorkspaceArtifactReference {
    pub path: String,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct ListSessionArtifactsParams {
    pub session_id: Id,
    #[ts(optional)]
    pub workspace_files: Option<Vec<WorkspaceArtifactReference>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct ResolveSessionFileParams {
    pub session_id: Id,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub base_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub base_source: Option<ArtifactSource>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct ResolveSessionLinkParams {
    pub session_id: Id,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub base_external_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub base_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub base_source: Option<ArtifactSource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub allow_todo_fallback: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "status", rename_all = "snake_case")]
#[ts(export, tag = "status", rename_all = "snake_case")]
pub enum FileResolutionOutcome {
    Resolved { artifact: ConversationArtifact },
    Ambiguous { candidates: Vec<ConversationArtifact> },
    Directory {
        source: ArtifactSource,
        path: String,
        #[serde(rename = "sessionId")]
        #[ts(rename = "sessionId")]
        session_id: Id,
    },
    NotFound { requested: String },
    OutsideScope { requested: String },
    ExternalFile { file: ExternalFileView },
    ExternalDirectory {
        path: String,
        #[serde(rename = "displayPath")]
        #[ts(rename = "displayPath")]
        display_path: String,
    },
}

/// A user-opened file on the daemon host. Never an artifact or an asset URL.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct ExternalFileView {
    pub path: String,
    pub display_path: String,
    pub title: String,
    pub format: ArtifactFormat,
    pub updated_at: DateTime<Utc>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub line: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub column: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct ReadExternalFileParams {
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct ReadSessionArtifactParams {
    pub session_id: Id,
    pub source: ArtifactSource,
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct ConversationArtifactPreview {
    // UTF-8 text or a raster data URL for image artifacts.
    pub content: String,
    pub truncated: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct ListSessionsParams {
    pub todo_id: Option<Id>,
    pub include_archived: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct DeleteTodoParams {
    pub id: Id,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct SetTodoDoneParams {
    pub id: Id,
    pub done: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct MarkTodoCompletionReadParams {
    pub id: Id,
    pub completed_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct SessionIdParams {
    pub session_id: Id,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct ArchiveSessionParams {
    pub session_id: Id,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub stop_active: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub enum SessionSidebarAction {
    Rename { title: String },
    Pin,
    Unpin,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct UpdateSessionSidebarParams {
    pub session_id: Id,
    pub action: SessionSidebarAction,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct RenameSessionParams {
    pub session_id: Id,
    pub title: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct SetSessionApprovalReviewerParams {
    pub session_id: Id,
    pub reviewer: ApprovalReviewer,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct PromoteSessionWorkspaceParams {
    pub session_id: Id,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct RuntimeAuthStatusParams {
    #[serde(default)]
    #[ts(optional = nullable)]
    pub runtime: Option<RuntimeKind>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct RuntimeAuthLoginParams {
    #[serde(default)]
    #[ts(optional = nullable)]
    pub anthropic_base_url: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub config_dir: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub account_id: Option<String>,
    pub runtime: RuntimeKind,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub method_id: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub switch_account: Option<bool>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub api_key: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub gcp_project: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub gcp_location: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct RuntimeAuthLogoutParams {
    #[serde(default)]
    #[ts(optional = nullable)]
    pub account_id: Option<String>,
    pub runtime: RuntimeKind,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct RuntimeAuthCancelParams {
    #[serde(default)]
    #[ts(optional = nullable)]
    pub account_id: Option<String>,
    pub runtime: RuntimeKind,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct UpdateSettingsParams {
    pub default_agent_id: Option<Id>,
    pub default_group_id: Option<Id>,
    pub router_agent_id: Option<Id>,
    pub default_workspace_id: Option<Id>,
    // When true, clear the default workspace even if an ID is supplied.
    #[ts(optional = nullable)]
    pub clear_default_workspace: Option<bool>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub default_todo_checkout_mode: Option<SessionCheckoutMode>,
    #[ts(optional = nullable)]
    pub input_commands: Option<Vec<InputCommand>>,
    #[ts(optional = nullable)]
    pub quiet_hours: Option<QuietHours>,
    #[ts(optional = nullable)]
    pub clear_quiet_hours: Option<bool>,
    pub weekly_review: Option<bool>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub chief_review: Option<bool>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub runtime_config: Option<BTreeMap<String, RuntimeSettings>>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub runtime_env: Option<BTreeMap<String, BTreeMap<String, String>>>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub background_limits: Option<BackgroundLimits>,
    pub theme: Option<String>,
    pub capture_shortcut: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct CaptureInboxParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub request_id: Option<Id>,
    pub text: String,
    pub workspace_id: Option<Id>,
    pub kind: SourceKind,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct SessionEventsResult {
    // Open interactions preceding the first page. Not part of its paging cursor.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub pending_questions: Option<Vec<SessionEvent>>,
    pub events: Vec<SessionEvent>,
    pub session: Session,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct SessionDiff {
    pub session_id: Id,
    pub path: String,
    pub branch: Option<String>,
    pub base_branch: Option<String>,
    pub remote: Option<String>,
    pub github: bool,
    pub gh_available: bool,
    pub clean: bool,
    /// True when the worktree has uncommitted changes or commits ahead of the
    /// workspace base branch.
    pub has_changes: bool,
    pub ahead_commits: u32,
    pub status: String,
    pub stat: String,
    pub diff: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct SessionFinishParams {
    pub session_id: Id,
    #[ts(optional)]
    pub local_only: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct SessionFinishResult {
    pub merged: bool,
    /// `merge` for a local merge, `pr` when a GitHub PR was created, and
    /// `manual` when the branch was pushed but the user needs to open the
    /// compare URL (for example when `gh` is not installed).
    pub mode: String,
    pub pushed: bool,
    pub commit: Option<String>,
    pub branch: Option<String>,
    pub base_branch: Option<String>,
    pub remote: Option<String>,
    pub pr_url: Option<String>,
    pub pr_number: Option<u64>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct RuntimeModelsParams {
    pub runtime: RuntimeKind,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct OkResult {
    pub ok: bool,
}
