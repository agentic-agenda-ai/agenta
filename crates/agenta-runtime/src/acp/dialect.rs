//! Vendor dialect contract for ACP runtimes.

use crate::manager::{ContextNotes, RuntimeContext};
use crate::RuntimeEvents;
use agenta_protocol::{
    AcpOptionSelection, AgentPermissions, RuntimeAuthStatus, RuntimeCapabilities, RuntimeKind,
};
use anyhow::{anyhow, Result};
use async_trait::async_trait;
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::path::Path;
use std::time::Duration;
use tokio::sync::mpsc;

use super::auth::is_authentication_required;
use super::driver::{
    configure_saved_mode_default, AcpCapabilities, AcpClient, AcpComposerState, AcpLaunch,
    ProbeConnection,
};
use super::permissions;

#[derive(Debug, Clone, Default)]
pub(super) struct DialectSession {
    /// Whether a saved native session must be resumed in place.
    pub resume_required: bool,
    /// Composer data to persist with the new native session id (e.g. DSH preset).
    pub permission_override: Option<Value>,
}

#[derive(Debug, Clone)]
pub(super) struct CatalogLaunch {
    pub launch: AcpLaunch,
    pub native: bool,
}

#[derive(Debug, Clone)]
pub(super) struct AcpQuestionCall {
    pub tool_call_id: String,
    pub questions: Vec<Value>,
    pub prompts: Vec<(String, String)>,
}

/// Provider-specific behavior layered on top of the generic ACP driver.
///
/// The driver owns JSON-RPC transport, session lifecycle, approvals, and event
/// emission. A dialect owns launch discovery, vendor permission modes, login
/// detection, skill injection, and provider-specific update normalization.
#[async_trait]
pub(super) trait AcpDialect: Send + Sync {
    fn runtime(&self) -> RuntimeKind;

    fn display_name(&self) -> &'static str;

    /// Attach provider extensions consistently on new, load, resume and catalog requests.
    fn session_meta(&self, _ctx: &RuntimeContext) -> Option<Value> {
        None
    }

    fn edits_require_commands(&self) -> bool {
        false
    }

    fn capabilities(&self) -> RuntimeCapabilities {
        self.runtime().capabilities()
    }

    async fn detect(
        &self,
        home: &Path,
        configured: &BTreeMap<String, String>,
    ) -> agenta_protocol::RuntimeInfo;

    fn launch_notice(&self, _ctx: &RuntimeContext) -> Option<&'static str> {
        None
    }

    /// Build the launch descriptor for a new session.
    async fn launch_spec(&self, ctx: &RuntimeContext) -> Result<AcpLaunch>;

    /// Prepare dialect-owned launch artifacts (skills, launch permission
    /// patches) before the process starts.
    async fn prepare_session(
        &self,
        _ctx: &mut RuntimeContext,
        _launch: &mut AcpLaunch,
        _session_dir: &Path,
    ) -> Result<DialectSession> {
        Ok(DialectSession::default())
    }

    /// Render context blocks for the ACP prompt envelope.
    fn inject_context(&self, notes: Option<&ContextNotes>, preview: &str) -> String {
        super::context::render(notes, preview)
    }

    /// Normalize a provider tool call update into Agenta's tool name.
    fn normalize_tool_call(&self, kind: &str, update: &Value) -> String {
        super::tools::tool_name(kind, update)
    }

    /// Extra permission selector contributed by the dialect (e.g. DSH launch preset).
    async fn permission_options(
        &self,
        _launch: &AcpLaunch,
        _ctx: &RuntimeContext,
        _composer: &AcpComposerState,
    ) -> Option<Value> {
        None
    }

    /// Filter provider config options before they are exposed in a session.
    fn normalize_config_options(&self, options: Vec<Value>) -> Vec<Value> {
        options
    }

    fn reports_auth_status(&self) -> bool {
        false
    }

    async fn detect_auth(
        &self,
        connection: &mut ProbeConnection,
        init: &Value,
        deadline: tokio::time::Instant,
    ) -> Result<Option<RuntimeAuthStatus>> {
        if !self.reports_auth_status() {
            return Ok(None);
        }
        let mut auth_status = Some(RuntimeAuthStatus::Unverified);
        if init
            .pointer("/agentCapabilities/auth/status")
            .is_some_and(Value::is_object)
        {
            let status_deadline =
                deadline.min(tokio::time::Instant::now() + Duration::from_secs(2));
            let result = tokio::time::timeout_at(
                status_deadline,
                connection.request(4, "auth/status", json!({})),
            )
            .await;
            if let Ok(result) = result {
                match result {
                    Ok((status, _)) if status["state"] == "unauthenticated" => {
                        return Err(anyhow!("Authentication required"));
                    }
                    Ok((status, _)) if status["state"] == "authenticated" => {
                        auth_status = Some(RuntimeAuthStatus::Authenticated);
                    }
                    Err(error) if is_authentication_required(&error) => return Err(error),
                    _ => {}
                }
            }
        }
        Ok(auth_status)
    }

    /// Validate initialize capabilities after an ACP probe.
    fn validate_probe(&self, _native: bool, _capabilities: &AcpCapabilities) -> Result<()> {
        Ok(())
    }

    /// Whether the launch descriptor runs with the provider's full-access flag.
    fn native_full_access(&self, _launch: &AcpLaunch) -> bool {
        false
    }

    /// Antigravity can write OAuth URLs to stderr outside the ACP stream.
    fn logs_stderr(&self) -> bool {
        true
    }

    /// Client-reserved mode value that the provider must never report.
    fn reserved_mode_value(&self) -> Option<&'static str> {
        None
    }

    /// Whether a mode value is reserved for the client and must not be sent
    /// through ordinary ACP configuration updates.
    fn is_reserved_mode_value(&self, value: &str) -> bool {
        self.reserved_mode_value() == Some(value)
            || value == permissions::RESERVED_NATIVE_FULL_ACCESS
    }

    fn strip_reserved_mode(&self, option: &mut Value) {
        permissions::strip_reserved_mode_value(
            option,
            self.reserved_mode_value()
                .unwrap_or(permissions::RESERVED_NATIVE_FULL_ACCESS),
        );
    }

    /// Whether composer updates should expose the reported permission mode.
    fn reports_permission_mode(&self) -> bool {
        true
    }

    /// Add dialect-specific permission state to a composer update.
    fn decorate_composer_permissions(
        &self,
        _data: &mut Map<String, Value>,
        _composer_data: &Map<String, Value>,
        _native_full_access: bool,
    ) {
    }

    /// Whether a requested config option may legitimately be absent at startup.
    fn option_may_be_absent(&self, _config_id: &str) -> bool {
        false
    }

    /// Whether a failed saved-mode selection is the legacy Antigravity
    /// `full-access` value rather than a generic fallback.
    fn permission_fallback_text(
        &self,
        _saved: bool,
        _requested: &str,
        _effective: Option<&str>,
        _reason: &str,
        _confirmed: bool,
        _state: &str,
    ) -> Option<String> {
        None
    }

    /// Extra data key emitted with permission fallback notices.
    fn permission_fallback_data_key(&self) -> Option<&'static str> {
        None
    }

    /// Parse a provider-qualified model value into `(provider, model)`.
    fn model_identity(&self, _value: &str) -> Option<(String, String)> {
        None
    }

    /// Whether tool output updates should emit an `outputSnapshot` marker.
    fn output_snapshot(&self) -> bool {
        false
    }

    /// Whether an assistant text chunk must be buffered until turn end.
    fn buffered_warning_chunk(&self, _text: &str) -> bool {
        false
    }

    /// Error text when a buffered warning turns a normal end_turn into a failure.
    fn network_warning_message(&self) -> Option<&'static str> {
        None
    }

    /// Whether the accumulated assistant text indicates a model-load failure.
    fn model_unavailable(&self, _text: &str) -> bool {
        false
    }

    /// Error text for a model-load failure discovered at end_turn.
    fn model_unavailable_message(&self) -> Option<&'static str> {
        None
    }

    /// Extract a plan from a provider-specific tool call update.
    fn plan_from_update(&self, _update: &Value) -> Option<Vec<Value>> {
        None
    }

    /// Intercept a provider tool call that represents a blocking question.
    fn question_tool_call(&self, _update: &Value) -> Option<AcpQuestionCall> {
        None
    }

    /// Whether a question tool call is a placeholder that must not surface as
    /// an ordinary tool event.
    fn is_question_placeholder(&self, _update: &Value) -> bool {
        false
    }

    /// Whether a saved selection requires resuming the original native session.
    fn requires_native_resume(&self, options: &[AcpOptionSelection]) -> bool {
        options.iter().any(|selection| {
            selection.config_id == permissions::MODE_CONFIG_ID
                && self.is_reserved_mode_value(&selection.value)
        })
    }

    /// Apply the Agent default permission mode for a brand-new session.
    async fn configure_initial_mode(
        &self,
        _client: &mut AcpClient,
        _msg_rx: &mut mpsc::UnboundedReceiver<Value>,
        _tx: &RuntimeEvents,
        _ctx: &RuntimeContext,
    ) -> Result<()> {
        Ok(())
    }

    /// Apply a saved permission mode selection.
    async fn configure_saved_mode(
        &self,
        client: &mut AcpClient,
        msg_rx: &mut mpsc::UnboundedReceiver<Value>,
        selection: &AcpOptionSelection,
        tx: &RuntimeEvents,
        ctx: &RuntimeContext,
    ) -> Result<()> {
        configure_saved_mode_default(client, msg_rx, selection, tx, ctx).await
    }

    /// Prepare a disposable launch for catalog discovery.
    async fn prepare_catalog(
        &self,
        ctx: &RuntimeContext,
        probe_dir: &Path,
    ) -> Result<CatalogLaunch>;

    /// Whether the catalog may offer the native full-access launch mode.
    async fn offers_native_full_access(
        &self,
        _prepared: &CatalogLaunch,
        _ctx: &RuntimeContext,
    ) -> bool {
        false
    }

    /// Bound provider mode choices and append dialect-specific modes.
    fn catalog_mode_choices(
        &self,
        data: &mut Map<String, Value>,
        permissions: &AgentPermissions,
        _offer_native_full_access: bool,
    ) {
        permissions::bound_mode_choices(
            self.runtime(),
            data,
            permissions,
            &[permissions::RESERVED_NATIVE_FULL_ACCESS],
        );
    }

    /// Optional catalog detail override.
    fn catalog_detail(
        &self,
        _ctx: &RuntimeContext,
        _prepared: &CatalogLaunch,
        _commands_missing: bool,
    ) -> Option<String> {
        None
    }
}
