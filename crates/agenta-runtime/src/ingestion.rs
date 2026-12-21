use agenta_protocol::{
    Id, InteractionDurability, InteractionRequest, QuestionDelivery, SessionEvent, SessionEventKind,
};
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex};

/// Key under `SessionEvent.data` carrying the normalized interaction lifecycle.
pub const INTERACTION_DATA_KEY: &str = "interaction";
pub const INTERACTION_STATE_OPENED: &str = "opened";
pub const INTERACTION_STATE_RESOLVED: &str = "resolved";
pub const INTERACTION_OUTCOME_EXPIRED: &str = "expired";

/// Whether an event closes a native interaction as expired. The daemon must
/// deliver these even when the runtime instance is retiring so a native
/// approval or question card can never stay stuck on screen.
pub fn is_expiry_event(event: &SessionEvent) -> bool {
    matches!(
        event.kind,
        SessionEventKind::ApprovalResolved | SessionEventKind::QuestionResolved
    ) && event
        .data
        .as_ref()
        .and_then(|data| data.get(INTERACTION_DATA_KEY))
        .and_then(|interaction| interaction.get("outcome"))
        .and_then(Value::as_str)
        == Some(INTERACTION_OUTCOME_EXPIRED)
}

// A long-running session can emit the same diagnostic warning on many turns.
// Keep a bounded history so one runtime process cannot grow memory forever.
const MAX_SEEN_NOTICES: usize = 512;
const MAX_RESOLVED_INTERACTIONS: usize = 512;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum NativeInteractionKind {
    Approval,
    Question,
}

#[derive(Debug, Clone)]
struct PendingInteraction {
    session_id: Id,
    kind: NativeInteractionKind,
    request: InteractionRequest,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct NoticeKey {
    session_id: Id,
    model: Option<String>,
    signature: String,
}

#[derive(Debug, Default)]
struct IngestionState {
    /// Last model observed for each session, used when a notice has no model.
    session_models: HashMap<Id, String>,
    /// Active turn per session so a late completion from an older turn cannot
    /// expire interactions that belong to the current turn.
    active_turns: HashMap<Id, String>,
    seen_notices: HashSet<NoticeKey>,
    notice_order: VecDeque<NoticeKey>,
    /// Native interactions currently open, in the order they were surfaced.
    pending: Vec<PendingInteraction>,
    /// Already-resolved `(session_id, kind, interaction_id)` pairs. Late or duplicate
    /// provider resolutions are dropped so one interaction cannot decrement
    /// the runtime's pending counters twice.
    resolved: HashSet<(Id, NativeInteractionKind, Id)>,
    resolved_order: VecDeque<(Id, NativeInteractionKind, Id)>,
}

/// Unified provider event ingestion pipeline.
///
/// Every driver emits through `RuntimeEvents`, which delegates here. Keeping
/// the pipeline independent of `RuntimeEvents`' turn-attribution state lets
/// contract tests exercise normalization and expiry directly.
#[derive(Debug, Clone, Default)]
pub struct ProviderRuntimeIngestion {
    state: Arc<Mutex<IngestionState>>,
}

impl ProviderRuntimeIngestion {
    pub fn new() -> Self {
        Self::default()
    }

    /// Ingest one driver event and return the events to publish, in order.
    ///
    /// Returns an empty vector when the event is a duplicate noise notice or
    /// a duplicate interaction resolution. When an event ends the current turn
    /// or the runtime, open ephemeral RPC interactions are resolved as
    /// `expired` before the terminating event is returned.
    pub fn ingest(&self, event: SessionEvent) -> Vec<SessionEvent> {
        let mut state = self.state.lock().unwrap();
        // Keep terminal receipts for audit, but never display text from a
        // superseded turn in the current transcript.
        if matches!(
            event.kind,
            SessionEventKind::AssistantMessage | SessionEventKind::AssistantDelta
        ) && state
            .active_turns
            .get(&event.session_id)
            .zip(event.data.as_ref().and_then(|data| data["turnId"].as_str()))
            .is_some_and(|(active, observed)| active != observed)
        {
            return Vec::new();
        }
        observe_model(&mut state, &event);

        if let Some(key) = notice_key(&state, &event) {
            if !remember_notice(&mut state, key) {
                return Vec::new();
            }
        }

        let mut output = Vec::new();
        if expiry_trigger(&mut state, &event) {
            output.extend(expire_pending_locked(
                &mut state,
                Some(&event.session_id),
                INTERACTION_OUTCOME_EXPIRED,
            ));
        }
        if let Some(event) = normalize_interaction(&mut state, event) {
            output.push(event);
        }
        output
    }

    /// Resolve every open ephemeral RPC interaction with `outcome`.
    pub fn expire_pending(&self, outcome: &str) -> Vec<SessionEvent> {
        let mut state = self.state.lock().unwrap();
        expire_pending_locked(&mut state, None, outcome)
    }

    /// Resolve open ephemeral RPC interactions belonging to one session.
    pub fn expire_pending_for_session(&self, session_id: &str, outcome: &str) -> Vec<SessionEvent> {
        let mut state = self.state.lock().unwrap();
        expire_pending_locked(&mut state, Some(session_id), outcome)
    }

    /// Snapshot of the native interactions that are currently open.
    pub fn pending_interactions(&self) -> Vec<InteractionRequest> {
        self.state
            .lock()
            .unwrap()
            .pending
            .iter()
            .map(|pending| pending.request.clone())
            .collect()
    }

    pub fn pending_count(&self) -> usize {
        self.state.lock().unwrap().pending.len()
    }
}

fn observe_model(state: &mut IngestionState, event: &SessionEvent) {
    let Some(data) = event.data.as_ref().and_then(Value::as_object) else {
        return;
    };
    let model = data
        .get("model")
        .and_then(Value::as_str)
        .or_else(|| {
            data.get("composer")
                .and_then(Value::as_object)
                .and_then(|composer| composer.get("model"))
                .and_then(Value::as_str)
        })
        .map(str::trim)
        .filter(|model| !model.is_empty());
    if let Some(model) = model {
        state
            .session_models
            .insert(event.session_id.clone(), model.to_owned());
    }
}

fn observe_turn(state: &mut IngestionState, event: &SessionEvent) {
    let data = event.data.as_ref();
    let turn_id = || {
        data.and_then(|data| {
            data.pointer("/turn/id")
                .or_else(|| data.get("turnId"))
                .and_then(Value::as_str)
        })
        .map(str::trim)
        .filter(|id| !id.is_empty())
    };
    match event.kind {
        SessionEventKind::TurnStarted => {
            if let Some(id) = turn_id() {
                state
                    .active_turns
                    .insert(event.session_id.clone(), id.to_owned());
            }
        }
        SessionEventKind::Status if event.status.as_deref() == Some("running") => {
            if let Some(id) = turn_id() {
                state
                    .active_turns
                    .insert(event.session_id.clone(), id.to_owned());
            }
        }
        SessionEventKind::TurnCompleted => {
            let completed = turn_id();
            let matches_active = state
                .active_turns
                .get(&event.session_id)
                .map(String::as_str)
                .zip(completed)
                .is_none_or(|(active, completed)| active == completed);
            if matches_active {
                state.active_turns.remove(&event.session_id);
            }
        }
        _ => {}
    }
}

fn expiry_trigger(state: &mut IngestionState, event: &SessionEvent) -> bool {
    observe_turn(state, event);
    match event.kind {
        SessionEventKind::Status => {
            matches!(event.status.as_deref(), Some("interrupted" | "failed"))
        }
        SessionEventKind::TurnCompleted => {
            if !matches!(
                event.status.as_deref(),
                Some("interrupted" | "cancelled" | "failed")
            ) {
                return false;
            }
            // `observe_turn` already removed the active turn when this event
            // belonged to it. If the active turn is still tracked, this was a
            // late completion from an older turn.
            !state.active_turns.contains_key(&event.session_id)
        }
        _ => false,
    }
}

fn notice_key(state: &IngestionState, event: &SessionEvent) -> Option<NoticeKey> {
    if event.kind != SessionEventKind::Notice {
        return None;
    }
    let data = event.data.as_ref().and_then(Value::as_object);
    // A -> B -> A is three real state transitions, even for one model.
    if data.is_some_and(|data| data.contains_key("memoryContext")) {
        return None;
    }
    let explicit_model = data
        .and_then(|data| data.get("model"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|model| !model.is_empty())
        .map(str::to_owned);
    let session_model = state.session_models.get(&event.session_id).cloned();
    let text = event.text.as_deref().unwrap_or_default().trim();

    if let Some(signature) = data
        .and_then(|data| {
            data.get("signature")
                .or_else(|| data.get("noticeSignature"))
        })
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|signature| !signature.is_empty())
    {
        return Some(NoticeKey {
            session_id: event.session_id.clone(),
            model: explicit_model.or(session_model),
            signature: format!("explicit:{signature}"),
        });
    }

    if let Some((tier, model)) = parse_service_tier_warning(text) {
        return Some(NoticeKey {
            session_id: event.session_id.clone(),
            model: Some(model),
            signature: format!("service_tier:{tier}"),
        });
    }
    if let Some(tier) = data.and_then(|data| {
        data.get("serviceTier")
            .or_else(|| data.get("service_tier"))
            .filter(|value| !value.is_null())
    }) {
        return Some(NoticeKey {
            session_id: event.session_id.clone(),
            model: explicit_model.or(session_model),
            signature: format!("service_tier:{}", scalar(tier)),
        });
    }

    if let Some(signature) = diagnostic_signature(data, event.title.as_deref(), text) {
        return Some(NoticeKey {
            session_id: event.session_id.clone(),
            model: explicit_model.or(session_model),
            signature,
        });
    }

    // Notices without text or data carry no identity; never suppress them.
    if text.is_empty() && event.data.is_none() {
        return None;
    }
    let mut signature = String::from("notice:");
    if let Some(title) = event
        .title
        .as_deref()
        .map(str::trim)
        .filter(|title| !title.is_empty())
    {
        signature.push_str(title);
        signature.push('\n');
    }
    signature.push_str(text);
    if let Some(data) = event.data.as_ref().filter(|data| !data.is_null()) {
        signature.push('\n');
        signature.push_str(&serde_json::to_string(data).ok()?);
    }
    Some(NoticeKey {
        session_id: event.session_id.clone(),
        model: explicit_model.or(session_model),
        signature,
    })
}

fn parse_service_tier_warning(text: &str) -> Option<(String, String)> {
    let (tier, rest) = text
        .strip_prefix("Configured service tier ")?
        .split_once(" is not advertised as supported for model ")?;
    let model = rest.split_whitespace().next()?.trim_matches('`');
    Some((tier.trim_matches('`').to_owned(), model.to_owned()))
}

fn scalar(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        other => other.to_string(),
    }
}

fn diagnostic_signature(
    data: Option<&Map<String, Value>>,
    title: Option<&str>,
    text: &str,
) -> Option<String> {
    let data = data?;
    if let Some(fallback) = data
        .get("antigravityPermissionFallback")
        .or_else(|| data.get("acpPermissionFallback"))
        .filter(|value| !value.is_null())
    {
        let mut fields = Map::new();
        for key in [
            "requestedMode",
            "effectiveMode",
            "reason",
            "runtime",
            "configId",
        ] {
            if let Some(value) = fallback.get(key) {
                fields.insert(key.to_owned(), value.clone());
            }
        }
        return Some(format!(
            "permission_fallback:{}",
            serde_json::to_string(&Value::Object(fields)).ok()?
        ));
    }
    for key in ["noticeKey", "code"] {
        if let Some(value) = data.get(key).filter(|value| !value.is_null()) {
            return Some(format!("diagnostic:{key}:{}", scalar(value)));
        }
    }
    for key in ["warning", "diagnostic"] {
        if let Some(value) = data.get(key).filter(|value| !value.is_null()) {
            let detail = if text.is_empty() {
                serde_json::to_string(value).ok()?
            } else {
                text.to_owned()
            };
            return Some(format!("diagnostic:{key}:{detail}"));
        }
    }
    let warning_title = title
        .is_some_and(|title| title.to_lowercase().contains("warning") || title.contains("警告"));
    if warning_title && !text.is_empty() {
        return Some(format!("diagnostic:warning:{text}"));
    }
    None
}

fn remember_notice(state: &mut IngestionState, key: NoticeKey) -> bool {
    if !state.seen_notices.insert(key.clone()) {
        return false;
    }
    state.notice_order.push_back(key);
    while state.notice_order.len() > MAX_SEEN_NOTICES {
        if let Some(expired) = state.notice_order.pop_front() {
            state.seen_notices.remove(&expired);
        }
    }
    true
}

fn normalize_interaction(
    state: &mut IngestionState,
    mut event: SessionEvent,
) -> Option<SessionEvent> {
    let (kind, opening) = match event.kind {
        SessionEventKind::ApprovalRequested => (NativeInteractionKind::Approval, true),
        SessionEventKind::QuestionRequested => (NativeInteractionKind::Question, true),
        SessionEventKind::ApprovalResolved => (NativeInteractionKind::Approval, false),
        SessionEventKind::QuestionResolved => (NativeInteractionKind::Question, false),
        _ => return Some(event),
    };

    let existing = event
        .data
        .as_ref()
        .and_then(Value::as_object)
        .and_then(|data| data.get(INTERACTION_DATA_KEY))
        .and_then(|value| serde_json::from_value::<InteractionRequest>(value.clone()).ok());

    let Some(id) = existing
        .as_ref()
        .map(|request| request.id.clone())
        .or_else(|| interaction_id(&event, kind))
        .filter(|id| !id.trim().is_empty())
    else {
        return Some(event);
    };

    let pending_index = state.pending.iter().position(|pending| {
        pending.session_id == event.session_id && pending.kind == kind && pending.request.id == id
    });
    let delivery = event
        .data
        .as_ref()
        .and_then(|data| data.get("delivery"))
        .and_then(|value| serde_json::from_value::<QuestionDelivery>(value.clone()).ok())
        .unwrap_or_default();
    let durable_question = kind == NativeInteractionKind::Question
        && matches!(
            delivery,
            QuestionDelivery::SteerOrMessage | QuestionDelivery::Prompt
        );
    let durability = existing
        .as_ref()
        .map(|request| request.durability)
        .or_else(|| pending_index.map(|index| state.pending[index].request.durability))
        .unwrap_or_else(|| {
            // ACP prompt replies and Codex async questions re-enter via a
            // normal send, even after reattachment. No process-local JSON-RPC
            // response is required.
            if durable_question {
                InteractionDurability::Durable
            } else {
                InteractionDurability::EphemeralRpc
            }
        });

    if opening {
        if pending_index.is_some() {
            // The same native interaction is already on screen.
            return None;
        }
        if durable_question && is_resolved(state, &event.session_id, kind, &id) {
            // Durable questions use a stable native item/tool id. Replaying
            // that id after resolution must not reopen the same card.
            return None;
        }
        forget_resolved(state, &event.session_id, kind, &id);
        let request = InteractionRequest {
            id: id.clone(),
            durability,
            state: INTERACTION_STATE_OPENED.to_owned(),
            outcome: None,
        };
        attach_interaction(&mut event, &request)?;
        state.pending.push(PendingInteraction {
            session_id: event.session_id.clone(),
            kind,
            request,
        });
        Some(event)
    } else {
        if pending_index.is_none() && is_resolved(state, &event.session_id, kind, &id) {
            // Already resolved, usually by the runtime-exit or interrupt
            // expiry event. Never emit a second resolution for one request.
            return None;
        }
        if let Some(index) = pending_index {
            state.pending.remove(index);
        }
        let outcome = existing
            .as_ref()
            .and_then(|request| request.outcome.clone())
            .or_else(|| resolution_outcome(&event));
        let request = InteractionRequest {
            id: id.clone(),
            durability,
            state: INTERACTION_STATE_RESOLVED.to_owned(),
            outcome,
        };
        attach_interaction(&mut event, &request)?;
        remember_resolved(state, &event.session_id, kind, &id);
        Some(event)
    }
}

fn interaction_id(event: &SessionEvent, kind: NativeInteractionKind) -> Option<Id> {
    let data = event.data.as_ref()?.as_object()?;
    let keys: &[&str] = match (kind, event.kind) {
        (NativeInteractionKind::Approval, SessionEventKind::ApprovalRequested) => {
            &["id", "approvalId"]
        }
        (NativeInteractionKind::Approval, _) => &["approvalId", "id"],
        (NativeInteractionKind::Question, _) => &["requestId", "id"],
    };
    keys.iter().find_map(|key| {
        data.get(*key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_owned)
    })
}

fn resolution_outcome(event: &SessionEvent) -> Option<String> {
    let data = event.data.as_ref().and_then(Value::as_object);
    let keys: &[&str] = match event.kind {
        SessionEventKind::ApprovalResolved => &["decision", "outcome"],
        _ => &["outcome", "decision"],
    };
    keys.iter()
        .find_map(|key| data.and_then(|data| data.get(*key)).and_then(Value::as_str))
        .or(event.status.as_deref())
        .map(str::trim)
        .filter(|outcome| !outcome.is_empty())
        .map(str::to_owned)
}

fn attach_interaction(event: &mut SessionEvent, request: &InteractionRequest) -> Option<()> {
    let value = serde_json::to_value(request).ok()?;
    let mut data = match event.data.take() {
        Some(Value::Object(data)) => data,
        Some(other) => {
            let mut data = Map::new();
            data.insert("payload".to_owned(), other);
            data
        }
        None => Map::new(),
    };
    data.insert(INTERACTION_DATA_KEY.to_owned(), value);
    event.data = Some(Value::Object(data));
    Some(())
}

fn expire_pending_locked(
    state: &mut IngestionState,
    session_id: Option<&str>,
    outcome: &str,
) -> Vec<SessionEvent> {
    let outcome = outcome.trim();
    let outcome = if outcome.is_empty() {
        INTERACTION_OUTCOME_EXPIRED
    } else {
        outcome
    };
    let pending_interactions = std::mem::take(&mut state.pending);
    let mut remaining = Vec::with_capacity(pending_interactions.len());
    let mut expired = Vec::new();
    for pending in pending_interactions {
        let matches_session = session_id.is_none_or(|id| pending.session_id == id);
        if !matches_session || pending.request.durability != InteractionDurability::EphemeralRpc {
            remaining.push(pending);
            continue;
        }
        let request = InteractionRequest {
            id: pending.request.id.clone(),
            durability: pending.request.durability,
            state: INTERACTION_STATE_RESOLVED.to_owned(),
            outcome: Some(outcome.to_owned()),
        };
        let mut event = match pending.kind {
            NativeInteractionKind::Approval => {
                let mut event =
                    SessionEvent::new(&pending.session_id, 0, SessionEventKind::ApprovalResolved);
                event.title = Some("审批结果".to_owned());
                event.status = Some(outcome.to_owned());
                event.data = Some(serde_json::json!({
                    "approvalId": pending.request.id,
                    "decision": outcome,
                    "remaining": 0,
                }));
                event
            }
            NativeInteractionKind::Question => {
                let mut event =
                    SessionEvent::new(&pending.session_id, 0, SessionEventKind::QuestionResolved);
                event.data = Some(serde_json::json!({
                    "requestId": pending.request.id,
                    "outcome": outcome,
                }));
                event
            }
        };
        let _ = attach_interaction(&mut event, &request);
        remember_resolved(
            state,
            &pending.session_id,
            pending.kind,
            &pending.request.id,
        );
        expired.push(event);
    }
    state.pending = remaining;
    expired
}

fn remember_resolved(
    state: &mut IngestionState,
    session_id: &Id,
    kind: NativeInteractionKind,
    id: &Id,
) {
    let key = (session_id.clone(), kind, id.clone());
    if !state.resolved.insert(key.clone()) {
        return;
    }
    state.resolved_order.push_back(key);
    while state.resolved_order.len() > MAX_RESOLVED_INTERACTIONS {
        if let Some(expired) = state.resolved_order.pop_front() {
            state.resolved.remove(&expired);
        }
    }
}

fn is_resolved(
    state: &IngestionState,
    session_id: &Id,
    kind: NativeInteractionKind,
    id: &Id,
) -> bool {
    state
        .resolved
        .contains(&(session_id.clone(), kind, id.clone()))
}

fn forget_resolved(
    state: &mut IngestionState,
    session_id: &Id,
    kind: NativeInteractionKind,
    id: &Id,
) {
    let key = (session_id.clone(), kind, id.clone());
    if state.resolved.remove(&key) {
        state.resolved_order.retain(|entry| entry != &key);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn approval_requested(session: &str, id: &str) -> SessionEvent {
        let mut event = SessionEvent::new(session, 0, SessionEventKind::ApprovalRequested);
        event.data = Some(json!({"id": id, "title": "Run command"}));
        event
    }

    fn approval_resolved(session: &str, id: &str, decision: &str) -> SessionEvent {
        let mut event = SessionEvent::new(session, 0, SessionEventKind::ApprovalResolved);
        event.data = Some(json!({
            "approvalId": id,
            "decision": decision,
            "remaining": 0,
        }));
        event
    }

    fn question_requested(session: &str, id: &str) -> SessionEvent {
        let mut event = SessionEvent::new(session, 0, SessionEventKind::QuestionRequested);
        event.data = Some(json!({"requestId": id, "questions": []}));
        event
    }

    fn question_resolved(session: &str, id: &str, outcome: &str) -> SessionEvent {
        let mut event = SessionEvent::new(session, 0, SessionEventKind::QuestionResolved);
        event.data = Some(json!({"requestId": id, "outcome": outcome}));
        event
    }

    fn status(session: &str, status: &str) -> SessionEvent {
        let mut event = SessionEvent::new(session, 0, SessionEventKind::Status);
        event.status = Some(status.to_owned());
        event
    }

    fn turn(
        kind: SessionEventKind,
        session: &str,
        turn_id: &str,
        status: Option<&str>,
    ) -> SessionEvent {
        let mut event = SessionEvent::new(session, 0, kind);
        event.status = status.map(str::to_owned);
        event.data = Some(json!({"turn": {"id": turn_id}}));
        event
    }

    #[test]
    fn native_interactions_carry_opened_and_resolved_markers() {
        let ingestion = ProviderRuntimeIngestion::new();

        let opened = ingestion.ingest(approval_requested("s", "a1"));
        assert_eq!(opened.len(), 1);
        let data = opened[0].data.as_ref().unwrap();
        assert_eq!(data["id"], "a1");
        assert_eq!(data["title"], "Run command");
        assert_eq!(
            data["interaction"],
            json!({"id": "a1", "durability": "ephemeral_rpc", "state": "opened"})
        );
        assert_eq!(ingestion.pending_count(), 1);

        let resolved = ingestion.ingest(approval_resolved("s", "a1", "accept"));
        assert_eq!(resolved.len(), 1);
        let data = resolved[0].data.as_ref().unwrap();
        assert_eq!(data["approvalId"], "a1");
        assert_eq!(
            data["interaction"],
            json!({
                "id": "a1",
                "durability": "ephemeral_rpc",
                "state": "resolved",
                "outcome": "accept",
            })
        );
        assert_eq!(ingestion.pending_count(), 0);

        let opened = ingestion.ingest(question_requested("s", "q1"));
        assert_eq!(
            opened[0].data.as_ref().unwrap()["interaction"],
            json!({"id": "q1", "durability": "ephemeral_rpc", "state": "opened"})
        );
        let resolved = ingestion.ingest(question_resolved("s", "q1", "answered"));
        assert_eq!(
            resolved[0].data.as_ref().unwrap()["interaction"],
            json!({
                "id": "q1",
                "durability": "ephemeral_rpc",
                "state": "resolved",
                "outcome": "answered",
            })
        );
        assert_eq!(ingestion.pending_count(), 0);
    }

    #[test]
    fn interrupt_expires_open_interactions_before_the_terminal_status() {
        let ingestion = ProviderRuntimeIngestion::new();
        ingestion.ingest(approval_requested("s", "a1"));
        ingestion.ingest(question_requested("s", "q1"));

        let events = ingestion.ingest(status("s", "interrupted"));
        assert_eq!(events.len(), 3);
        assert_eq!(events[0].kind, SessionEventKind::ApprovalResolved);
        assert_eq!(events[0].data.as_ref().unwrap()["approvalId"], "a1");
        assert_eq!(events[0].data.as_ref().unwrap()["remaining"], 0);
        assert_eq!(
            events[0].data.as_ref().unwrap()["interaction"],
            json!({
                "id": "a1",
                "durability": "ephemeral_rpc",
                "state": "resolved",
                "outcome": "expired",
            })
        );
        assert_eq!(events[1].kind, SessionEventKind::QuestionResolved);
        assert_eq!(events[1].data.as_ref().unwrap()["requestId"], "q1");
        assert_eq!(
            events[1].data.as_ref().unwrap()["interaction"],
            json!({
                "id": "q1",
                "durability": "ephemeral_rpc",
                "state": "resolved",
                "outcome": "expired",
            })
        );
        assert_eq!(events[2].kind, SessionEventKind::Status);
        assert_eq!(events[2].status.as_deref(), Some("interrupted"));
        assert_eq!(ingestion.pending_count(), 0);

        let repeated = ingestion.ingest(status("s", "interrupted"));
        assert_eq!(repeated.len(), 1);
        assert_eq!(repeated[0].kind, SessionEventKind::Status);
    }

    #[test]
    fn failed_turn_completion_expires_interactions_for_the_active_turn() {
        let ingestion = ProviderRuntimeIngestion::new();
        ingestion.ingest(turn(SessionEventKind::TurnStarted, "s", "turn-1", None));
        ingestion.ingest(question_requested("s", "q1"));

        let events = ingestion.ingest(turn(
            SessionEventKind::TurnCompleted,
            "s",
            "turn-1",
            Some("failed"),
        ));
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].kind, SessionEventKind::QuestionResolved);
        assert_eq!(
            events[0].data.as_ref().unwrap()["interaction"]["outcome"],
            "expired"
        );
        assert_eq!(events[1].kind, SessionEventKind::TurnCompleted);
        assert_eq!(ingestion.pending_count(), 0);
    }

    #[test]
    fn late_turn_completion_does_not_expire_the_current_turn_interactions() {
        let ingestion = ProviderRuntimeIngestion::new();
        ingestion.ingest(turn(SessionEventKind::TurnStarted, "s", "turn-1", None));
        ingestion.ingest(turn(SessionEventKind::TurnStarted, "s", "turn-2", None));
        ingestion.ingest(question_requested("s", "q2"));

        let late = ingestion.ingest(turn(
            SessionEventKind::TurnCompleted,
            "s",
            "turn-1",
            Some("failed"),
        ));
        assert_eq!(late.len(), 1);
        assert_eq!(late[0].kind, SessionEventKind::TurnCompleted);
        assert_eq!(ingestion.pending_count(), 1);
        assert_eq!(
            ingestion.pending_interactions()[0].id,
            "q2",
            "late turn completion must not touch the active question"
        );
    }

    #[test]
    fn duplicate_and_late_resolutions_are_suppressed() {
        let ingestion = ProviderRuntimeIngestion::new();
        ingestion.ingest(question_requested("s", "q1"));
        let expired = ingestion.ingest(status("s", "failed"));
        assert_eq!(expired.len(), 2);

        let late = ingestion.ingest(question_resolved("s", "q1", "cancelled"));
        assert!(late.is_empty());
        assert_eq!(ingestion.pending_count(), 0);

        // Reusing the same provider id for a new interaction must still open.
        assert_eq!(ingestion.ingest(question_requested("s", "q1")).len(), 1);
        assert_eq!(
            ingestion
                .ingest(question_resolved("s", "q1", "answered"))
                .len(),
            1
        );
        assert!(ingestion
            .ingest(question_resolved("s", "q1", "answered"))
            .is_empty());
    }

    #[test]
    fn prompt_and_approval_with_same_provider_id_are_independent() {
        let ingestion = ProviderRuntimeIngestion::new();
        let mut prompt = question_requested("s", "1");
        prompt.data.as_mut().unwrap()["delivery"] = json!("prompt");
        assert_eq!(
            ingestion.ingest(prompt)[0].data.as_ref().unwrap()["interaction"]["durability"],
            "durable"
        );
        assert_eq!(ingestion.ingest(approval_requested("s", "1")).len(), 1);
        let expired = ingestion.expire_pending("expired");
        assert_eq!(expired.len(), 1);
        assert_eq!(expired[0].kind, SessionEventKind::ApprovalResolved);
        assert_eq!(
            ingestion
                .ingest(question_resolved("s", "1", "answered"))
                .len(),
            1
        );
        assert_eq!(ingestion.pending_count(), 0);
    }

    #[test]
    fn durable_interactions_are_marked_but_never_expired() {
        let ingestion = ProviderRuntimeIngestion::new();
        let mut request = approval_requested("s", "d1");
        request.data.as_mut().unwrap()["interaction"] = json!({
            "id": "d1",
            "durability": "durable",
            "state": "opened",
        });
        let opened = ingestion.ingest(request);
        assert_eq!(
            opened[0].data.as_ref().unwrap()["interaction"]["durability"],
            "durable"
        );

        assert!(ingestion.expire_pending("expired").is_empty());
        assert_eq!(ingestion.pending_count(), 1);
        assert_eq!(ingestion.ingest(status("s", "interrupted")).len(), 1);
        assert_eq!(ingestion.pending_count(), 1);

        let mut resolved = approval_resolved("s", "d1", "accept");
        resolved.data.as_mut().unwrap()["interaction"] = json!({
            "id": "d1",
            "durability": "durable",
            "state": "opened",
        });
        let resolved = ingestion.ingest(resolved);
        assert_eq!(
            resolved[0].data.as_ref().unwrap()["interaction"],
            json!({
                "id": "d1",
                "durability": "durable",
                "state": "resolved",
                "outcome": "accept",
            })
        );
        assert_eq!(ingestion.pending_count(), 0);
    }

    #[test]
    fn repeated_memory_receipts_are_not_noise() {
        let ingestion = ProviderRuntimeIngestion::new();
        for hash in ["A","B","A"] {
            let mut event = SessionEvent::new("s", 0, SessionEventKind::Notice);
            event.data = Some(json!({"memoryContext":{"rulesHash":hash}}));
            assert_eq!(ingestion.ingest(event).len(),1);
        }
    }

    #[test]
    fn notices_deduplicate_by_session_model_and_signature() {
        let ingestion = ProviderRuntimeIngestion::new();
        let tier_warning = |session: &str, model: &str| {
            SessionEvent::new(session, 0, SessionEventKind::Notice).text(format!(
                "Configured service tier `priority` is not advertised as supported for model `{model}` and will be omitted"
            ))
        };

        assert_eq!(ingestion.ingest(tier_warning("a", "m")).len(), 1);
        assert!(ingestion.ingest(tier_warning("a", "m")).is_empty());
        assert_eq!(ingestion.ingest(tier_warning("a", "other")).len(), 1);
        assert_eq!(ingestion.ingest(tier_warning("b", "m")).len(), 1);

        let composer = |model: &str| {
            let mut event = status("c", "running");
            event.data = Some(json!({"composer": {"model": model}}));
            event
        };
        ingestion.ingest(composer("m1"));
        let explicit = || {
            let mut event = SessionEvent::new("c", 0, SessionEventKind::Notice)
                .text("Configured service tier warning");
            event.data = Some(json!({"signature": "tier-warning"}));
            event
        };
        assert_eq!(ingestion.ingest(explicit()).len(), 1);
        assert!(ingestion.ingest(explicit()).is_empty());
        ingestion.ingest(composer("m2"));
        assert_eq!(ingestion.ingest(explicit()).len(), 1);
        assert!(ingestion.ingest(explicit()).is_empty());

        let fallback = |requested: &str| {
            let mut event = SessionEvent::new("c", 0, SessionEventKind::Notice)
                .text(format!("fallback from {requested}"));
            event.data = Some(json!({"acpPermissionFallback": {
                "requestedMode": requested,
                "effectiveMode": "default",
                "reason": "unavailable",
                "runtime": "antigravity",
            }}));
            event
        };
        assert_eq!(ingestion.ingest(fallback("full-access")).len(), 1);
        assert!(ingestion.ingest(fallback("full-access")).is_empty());
        assert_eq!(ingestion.ingest(fallback("plan")).len(), 1);

        let plain = |text: &str| SessionEvent::new("c", 0, SessionEventKind::Notice).text(text);
        assert_eq!(ingestion.ingest(plain("provider warning")).len(), 1);
        assert!(ingestion.ingest(plain("provider warning")).is_empty());
        assert_eq!(ingestion.ingest(plain("another warning")).len(), 1);

        // Notices with no identity are never suppressed.
        let empty = || SessionEvent::new("c", 0, SessionEventKind::Notice);
        assert_eq!(ingestion.ingest(empty()).len(), 1);
        assert_eq!(ingestion.ingest(empty()).len(), 1);
    }

    #[test]
    fn non_notice_events_are_not_deduplicated() {
        let ingestion = ProviderRuntimeIngestion::new();
        let message = || SessionEvent::new("s", 0, SessionEventKind::AssistantMessage).text("same");
        assert_eq!(ingestion.ingest(message()).len(), 1);
        assert_eq!(ingestion.ingest(message()).len(), 1);
    }

    #[test]
    fn resolution_without_a_tracked_open_is_marked_and_emitted_once() {
        let ingestion = ProviderRuntimeIngestion::new();
        let resolved = ingestion.ingest(question_resolved("s", "q9", "answered"));
        assert_eq!(resolved.len(), 1);
        assert_eq!(
            resolved[0].data.as_ref().unwrap()["interaction"],
            json!({
                "id": "q9",
                "durability": "ephemeral_rpc",
                "state": "resolved",
                "outcome": "answered",
            })
        );
        assert!(ingestion
            .ingest(question_resolved("s", "q9", "answered"))
            .is_empty());
    }

    fn async_question_requested(session: &str, id: &str) -> SessionEvent {
        let mut event = SessionEvent::new(session, 0, SessionEventKind::QuestionRequested);
        event.title = Some("你说的 Claude 想配置到哪里？".to_owned());
        event.text = Some("你说的 Claude 想配置到哪里？".to_owned());
        event.data = Some(json!({
            "requestId": id,
            "itemId": id,
            "turnId": "01a29668-e3c3-70f2-851b-e4f10ecf63f4",
            "threadId": "01a29668-e339-77a1-a352-51c7e1ce06ac",
            "blocking": false,
            "delivery": "steer_or_message",
            "textOnly": false,
            "allowDismiss": true,
            "questions": [{
                "id": "q1",
                "header": "",
                "question": "你说的 Claude 想配置到哪里？",
                "options": [
                    {"label": "只配置 Claude Code（终端）", "description": ""},
                    {"label": "Claude Code 和 Claude 桌面版都配置", "description": ""}
                ],
                "allowCustom": true,
                "multiSelect": false,
                "secret": false
            }]
        }));
        event
    }

    #[test]
    fn steer_or_message_questions_are_durable_and_idempotent() {
        let ingestion = ProviderRuntimeIngestion::new();
        let opened = ingestion.ingest(async_question_requested("s", "call_1"));
        assert_eq!(opened.len(), 1);
        assert_eq!(opened[0].kind, SessionEventKind::QuestionRequested);
        assert_eq!(
            opened[0].data.as_ref().unwrap()["interaction"],
            json!({"id": "call_1", "durability": "durable", "state": "opened"})
        );
        assert_eq!(ingestion.pending_count(), 1);

        // Replaying the same item id while it is open keeps one card.
        assert!(ingestion
            .ingest(async_question_requested("s", "call_1"))
            .is_empty());
        assert_eq!(ingestion.pending_count(), 1);

        // A completed turn keeps an async question open for a later reply.
        let completed = ingestion.ingest(turn(
            SessionEventKind::TurnCompleted,
            "s",
            "01a29668-e3c3-70f2-851b-e4f10ecf63f4",
            Some("completed"),
        ));
        assert_eq!(completed.len(), 1);
        assert_eq!(completed[0].kind, SessionEventKind::TurnCompleted);
        assert_eq!(ingestion.pending_count(), 1);

        // Runtime interruption and explicit expiry never close durable questions.
        let interrupted = ingestion.ingest(status("s", "interrupted"));
        assert_eq!(interrupted.len(), 1);
        assert_eq!(interrupted[0].kind, SessionEventKind::Status);
        assert!(ingestion.expire_pending("expired").is_empty());
        assert_eq!(ingestion.pending_count(), 1);

        let resolved = ingestion.ingest(question_resolved("s", "call_1", "answered"));
        assert_eq!(resolved.len(), 1);
        assert_eq!(
            resolved[0].data.as_ref().unwrap()["interaction"],
            json!({
                "id": "call_1",
                "durability": "durable",
                "state": "resolved",
                "outcome": "answered",
            })
        );
        assert_eq!(ingestion.pending_count(), 0);

        // A duplicate resolution or replayed item id cannot resurrect the card.
        assert!(ingestion
            .ingest(question_resolved("s", "call_1", "answered"))
            .is_empty());
        assert!(ingestion
            .ingest(async_question_requested("s", "call_1"))
            .is_empty());
        assert_eq!(ingestion.pending_count(), 0);
    }

    #[test]
    fn multiple_steer_or_message_questions_stay_open_independently() {
        let ingestion = ProviderRuntimeIngestion::new();
        assert_eq!(
            ingestion
                .ingest(async_question_requested("s", "call_1"))
                .len(),
            1
        );
        assert_eq!(
            ingestion
                .ingest(async_question_requested("s", "call_2"))
                .len(),
            1
        );
        assert_eq!(ingestion.pending_count(), 2);

        let dismissed = ingestion.ingest(question_resolved("s", "call_2", "dismissed"));
        assert_eq!(dismissed.len(), 1);
        assert_eq!(
            dismissed[0].data.as_ref().unwrap()["interaction"]["outcome"],
            "dismissed"
        );
        assert_eq!(ingestion.pending_count(), 1);
        assert_eq!(ingestion.pending_interactions()[0].id, "call_1");
    }

    #[test]
    fn rpc_and_legacy_questions_remain_ephemeral() {
        let ingestion = ProviderRuntimeIngestion::new();
        let mut explicit_rpc = question_requested("s", "rpc-1");
        explicit_rpc.data.as_mut().unwrap()["delivery"] = json!("rpc");
        let opened = ingestion.ingest(explicit_rpc);
        assert_eq!(
            opened[0].data.as_ref().unwrap()["interaction"]["durability"],
            "ephemeral_rpc"
        );
        let expired = ingestion.ingest(status("s", "interrupted"));
        assert_eq!(expired.len(), 2);
        assert_eq!(expired[0].kind, SessionEventKind::QuestionResolved);
        assert_eq!(expired[0].data.as_ref().unwrap()["requestId"], "rpc-1");
        assert_eq!(ingestion.pending_count(), 0);

        // Older events without delivery still default to a blocking RPC.
        let legacy = ingestion.ingest(question_requested("s", "legacy-1"));
        assert_eq!(
            legacy[0].data.as_ref().unwrap()["interaction"]["durability"],
            "ephemeral_rpc"
        );
        assert_eq!(ingestion.pending_count(), 1);
    }

    #[test]
    fn durable_question_replay_after_resolution_is_ignored() {
        let ingestion = ProviderRuntimeIngestion::new();
        let mut prompt = question_requested("s", "call_ask_1");
        prompt.data.as_mut().unwrap()["delivery"] = json!("prompt");
        assert_eq!(ingestion.ingest(prompt.clone()).len(), 1);
        assert!(ingestion.ingest(prompt.clone()).is_empty());
        assert_eq!(
            ingestion
                .ingest(question_resolved("s", "call_ask_1", "answered"))
                .len(),
            1
        );
        assert!(ingestion.ingest(prompt).is_empty());
        assert_eq!(ingestion.pending_count(), 0);
    }
}
