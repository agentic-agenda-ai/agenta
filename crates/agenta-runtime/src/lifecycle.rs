use crate::ingestion::{ProviderRuntimeIngestion, INTERACTION_OUTCOME_EXPIRED};
use agenta_protocol::{InteractionRequest, SessionEvent, SessionEventKind};
use serde_json::{Map, Value};
use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use tokio::sync::{mpsc, oneshot, watch};

/// Item id that starts or finishes a tracked command in the current turn.
///
/// Codex and ACP only emit command progress at start/completion, so a long
/// command can legitimately stay silent for more than the watchdog window.
/// A start must name a command tool, which keeps non-command tools out. A
/// completion matches by item id alone because some providers omit the tool
/// name on sparse updates; a leaked item id would suppress reminders until the
/// turn ends.
fn running_command_item_id(event: &SessionEvent) -> Option<&str> {
    let item_id = event
        .data
        .as_ref()
        .and_then(|data| data["itemId"].as_str())
        .filter(|id| !id.is_empty())?;
    match event.kind {
        SessionEventKind::ToolStarted => {
            matches!(event.tool.as_deref(), Some("bash" | "command" | "exec")).then_some(item_id)
        }
        SessionEventKind::ToolCompleted => Some(item_id),
        _ => None,
    }
}

#[derive(Default)]
struct Activity {
    retired: bool,
    interactions_settled: bool,
    preparing: bool,
    emitted: u64,
    applied: u64,
    // Events through this sequence belong to the turn preceding an admitted send.
    before_send: u64,
    queued_send: bool,
    delivery_receipt: Option<(String, oneshot::Sender<Result<(), String>>)>,
    recovering: bool,
    accepts_input: bool,
    approval: bool,
    blocking_questions: HashSet<String>,
    completed_turn: bool,
    // Stable across approval/resume and steer, reset only between turns.
    turn_anchor: Option<String>,
    turn_id: Option<String>,
    // Tracked per turn so interleaved commands clear independently and a
    // command that never reports completion cannot leak into the next turn.
    running_commands: HashSet<String>,
}

fn question_id(event: &SessionEvent) -> &str {
    event.data.as_ref().and_then(|d| d["requestId"].as_str()
        .or_else(|| d["interaction"]["id"].as_str())).unwrap_or_default()
}

impl Activity {
    fn idle(&self) -> bool {
        !self.retired
            && !self.preparing
            && !self.queued_send
            && !self.approval
            && self.blocking_questions.is_empty()
            && self.accepts_input
            && self.applied == self.emitted
    }
}

/// Local delivery envelope. Neither process identity nor admission sequence is
/// part of the persisted or public SessionEvent.
pub struct RuntimeEvent {
    pub event: SessionEvent,
    activity: Arc<Mutex<Activity>>,
    sequence: u64,
    // Interaction expiry must still reach the daemon when the runtime instance
    // retires, otherwise a native approval/question card would stay stuck.
    survives_retire: bool,
}

impl RuntimeEvent {
    pub fn is_retired(&self) -> bool {
        let activity = self.activity.lock().unwrap();
        activity.retired && (!self.survives_retire || activity.interactions_settled)
    }

    pub fn projects_current_turn(&self) -> bool {
        if self.survives_retire {
            return true;
        }
        let activity = self.activity.lock().unwrap();
        (!activity.queued_send && self.sequence > activity.before_send)
            // ACP can acknowledge a queued prompt and begin its replacement
            // in one pass. The receipt still owns the queue item.
            || (self.event.kind == SessionEventKind::UserMessage
                && self.event.data.as_ref().is_some_and(|data| data["queueId"].is_string()))
            || (activity.approval
                && (self.event.kind == SessionEventKind::ApprovalRequested
                    || self.event.status.as_deref() == Some("waiting_approval")))
    }

    pub fn applied(&self) {
        let mut a = self.activity.lock().unwrap();
        if self.sequence == a.applied + 1 {
            a.applied = self.sequence;
        }
    }
}

#[derive(Clone)]
pub(crate) struct RuntimeEventStager {
    inner: Arc<Mutex<StagedEvents>>,
}

struct StagedEvents {
    target: mpsc::UnboundedSender<RuntimeEvent>,
    events: Vec<RuntimeEvent>,
    boundary: Option<usize>,
    committed: bool,
    discarded: bool,
}

impl RuntimeEventStager {
    pub(crate) fn new(target: mpsc::UnboundedSender<RuntimeEvent>) -> Self {
        Self {
            inner: Arc::new(Mutex::new(StagedEvents {
                target,
                events: Vec::new(),
                boundary: None,
                committed: false,
                discarded: false,
            })),
        }
    }

    fn send(&self, event: RuntimeEvent) {
        let mut state = self.inner.lock().unwrap();
        if state.discarded {
            return;
        }
        if state.committed {
            let _ = state.target.send(event);
        } else {
            state.events.push(event);
        }
    }

    fn mark_startup_boundary(&self) {
        let mut state = self.inner.lock().unwrap();
        if state.boundary.is_none() {
            state.boundary = Some(state.events.len());
        }
    }

    fn startup_events(&self) -> Option<Vec<SessionEvent>> {
        let state = self.inner.lock().unwrap();
        let end = state.boundary?;
        Some(
            state.events[..end.min(state.events.len())]
                .iter()
                .map(|delivery| delivery.event.clone())
                .collect(),
        )
    }

    fn commit(&self, activity: &mut Activity) {
        let mut state = self.inner.lock().unwrap();
        if state.committed || state.discarded {
            return;
        }
        state.committed = true;
        let startup_end = state
            .boundary
            .unwrap_or(state.events.len())
            .min(state.events.len());
        suppress_early_startup_modes(&mut state.events, startup_end);
        // Dropping early composer events must not leave sequence gaps because
        // the daemon advances `applied` only for contiguous event numbers.
        let mut sequence = activity.applied;
        for delivery in &mut state.events {
            sequence += 1;
            delivery.sequence = sequence;
        }
        activity.emitted = sequence;
        let target = state.target.clone();
        for delivery in state.events.drain(..) {
            let _ = target.send(delivery);
        }
    }

    fn discard(&self) {
        let mut state = self.inner.lock().unwrap();
        state.discarded = true;
        state.events.clear();
    }
}

fn startup_composer_mode(event: &SessionEvent) -> Option<&str> {
    event
        .data
        .as_ref()?
        .get("composer")?
        .get("permissionMode")?
        .as_str()
        .filter(|mode| !mode.is_empty())
}

/// Startup can report the provider's old mode before the requested one is
/// confirmed. Merge those composer deltas into the final mode event so the
/// daemon never persists or renders a transitional mode.
fn suppress_early_startup_modes(events: &mut Vec<RuntimeEvent>, startup_end: usize) {
    let startup_end = startup_end.min(events.len());
    let Some(last_mode_idx) = (0..startup_end)
        .rev()
        .find(|&idx| startup_composer_mode(&events[idx].event).is_some())
    else {
        return;
    };

    let mut merged = Map::new();
    for idx in 0..=last_mode_idx {
        if let Some(composer) = events[idx]
            .event
            .data
            .as_ref()
            .and_then(|data| data.get("composer"))
            .and_then(Value::as_object)
        {
            for (key, value) in composer {
                merged.insert(key.clone(), value.clone());
            }
        }
    }
    if let Some(data) = events[last_mode_idx]
        .event
        .data
        .as_mut()
        .and_then(Value::as_object_mut)
    {
        data.insert("composer".into(), Value::Object(merged));
    }

    let mut keep = vec![true; events.len()];
    for (idx, keep_event) in keep.iter_mut().enumerate().take(last_mode_idx) {
        let mut removed_composer = false;
        let mut empty_data = false;
        if let Some(data) = events[idx]
            .event
            .data
            .as_mut()
            .and_then(Value::as_object_mut)
        {
            removed_composer = data.remove("composer").is_some();
            empty_data = data.is_empty();
        }
        if !removed_composer || !empty_data {
            continue;
        }
        events[idx].event.data = None;
        let event = &events[idx].event;
        if event.kind == SessionEventKind::Status
            && event.status.is_none()
            && event.title.is_none()
            && event.text.is_none()
            && event.tool.is_none()
        {
            *keep_event = false;
        }
    }
    let mut idx = 0;
    events.retain(|_| {
        let keep_event = keep[idx];
        idx += 1;
        keep_event
    });
}

#[derive(Clone)]
enum EventSink {
    Direct(mpsc::UnboundedSender<RuntimeEvent>),
    Staged(RuntimeEventStager),
}

impl EventSink {
    fn send(&self, event: RuntimeEvent) {
        match self {
            Self::Direct(tx) => {
                let _ = tx.send(event);
            }
            Self::Staged(stager) => stager.send(event),
        }
    }

    fn mark_startup_boundary(&self) {
        if let Self::Staged(stager) = self {
            stager.mark_startup_boundary();
        }
    }

    fn startup_events(&self) -> Option<Vec<SessionEvent>> {
        match self {
            Self::Direct(_) => None,
            Self::Staged(stager) => stager.startup_events(),
        }
    }

    fn commit(&self, activity: &mut Activity) {
        if let Self::Staged(stager) = self {
            stager.commit(activity);
        }
    }

    fn discard(&self) {
        if let Self::Staged(stager) = self {
            stager.discard();
        }
    }
}

#[derive(Clone, Copy)]
enum StartBehavior {
    Standard,
    Restart,
    PermissionSwitch,
}

struct RuntimeEventsConfig {
    recovering: bool,
    require_resume: bool,
    wait_ready: bool,
    behavior: StartBehavior,
}

impl RuntimeEventsConfig {
    fn resume(behavior: StartBehavior) -> Self {
        Self {
            recovering: true,
            require_resume: true,
            wait_ready: true,
            behavior,
        }
    }
}

#[derive(Clone)]
pub struct RuntimeEvents {
    sink: EventSink,
    activity: Arc<Mutex<Activity>>,
    ingestion: ProviderRuntimeIngestion,
    resume: Option<watch::Sender<Option<Result<(), String>>>>,
    ready: Option<watch::Sender<Option<Result<(), String>>>>,
    restart_only: bool,
}

impl RuntimeEvents {
    pub fn new(
        tx: mpsc::UnboundedSender<RuntimeEvent>,
        recovering: bool,
        require_resume: bool,
    ) -> Self {
        Self::new_with_ready(tx, recovering, require_resume, require_resume)
    }

    pub fn new_with_ready(
        tx: mpsc::UnboundedSender<RuntimeEvent>,
        recovering: bool,
        require_resume: bool,
        wait_ready: bool,
    ) -> Self {
        Self::new_with_sink(
            EventSink::Direct(tx),
            RuntimeEventsConfig {
                recovering,
                require_resume,
                wait_ready,
                behavior: StartBehavior::Standard,
            },
        )
    }

    fn new_with_sink(sink: EventSink, config: RuntimeEventsConfig) -> Self {
        Self {
            sink,
            activity: Arc::new(Mutex::new(Activity {
                recovering: config.recovering,
                preparing: matches!(config.behavior, StartBehavior::PermissionSwitch),
                ..Activity::default()
            })),
            ingestion: ProviderRuntimeIngestion::new(),
            resume: config.require_resume.then(|| watch::channel(None).0),
            ready: config.wait_ready.then(|| watch::channel(None).0),
            restart_only: !matches!(config.behavior, StartBehavior::Standard),
        }
    }

    fn resume_with(sink: EventSink, behavior: StartBehavior) -> Self {
        Self::new_with_sink(sink, RuntimeEventsConfig::resume(behavior))
    }

    pub(crate) fn for_restart(tx: mpsc::UnboundedSender<RuntimeEvent>) -> Self {
        Self::resume_with(EventSink::Direct(tx), StartBehavior::Restart)
    }

    pub(crate) fn for_permission_switch(stager: RuntimeEventStager) -> Self {
        Self::resume_with(EventSink::Staged(stager), StartBehavior::PermissionSwitch)
    }

    pub(crate) fn startup_events(&self) -> Option<Vec<SessionEvent>> {
        self.sink.startup_events()
    }

    pub(crate) fn commit_staged(&self) -> bool {
        let mut activity = self.activity.lock().unwrap();
        if activity.retired || activity.approval || !activity.blocking_questions.is_empty() {
            self.sink.discard();
            return false;
        }
        self.sink.commit(&mut activity);
        activity.preparing = false;
        true
    }

    pub(crate) fn same_instance(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.activity, &other.activity)
    }

    pub(crate) fn requires_resume(&self) -> bool {
        self.resume.is_some()
    }

    pub(crate) fn is_ready(&self) -> bool {
        let blocked = {
            let activity = self.activity.lock().unwrap();
            activity.retired || activity.preparing
        };
        if blocked {
            return false;
        }
        match self.resume.as_ref().or(self.ready.as_ref()) {
            Some(tx) => matches!(tx.borrow().as_ref(), Some(Ok(()))),
            None => true,
        }
    }

    pub(crate) fn idle_restart_attachment(&self) -> bool {
        self.restart_only && self.is_ready() && self.activity.lock().unwrap().recovering
    }

    pub(crate) fn confirm_resume(&self, result: Result<(), String>) -> bool {
        // Startup sends are synchronous before this point, so the boundary
        // captures the complete startup event set even if more events follow.
        self.sink.mark_startup_boundary();
        let mut updated = false;
        if let Some(tx) = &self.resume {
            updated |= tx.send_if_modified(|state| {
                if state.is_some() {
                    return false;
                }
                *state = Some(result.clone());
                true
            });
        }
        if let Some(tx) = &self.ready {
            updated |= tx.send_if_modified(|state| {
                if state.is_some() {
                    return false;
                }
                *state = Some(result.clone());
                true
            });
        }
        updated
    }

    pub(crate) async fn wait_for_resume(&self) -> anyhow::Result<()> {
        if let Some(tx) = self.resume.as_ref().or(self.ready.as_ref()) {
            let mut rx = tx.subscribe();
            let result = rx.wait_for(Option::is_some).await?.clone().unwrap();
            result.map_err(anyhow::Error::msg)?;
        }
        Ok(())
    }

    /// Unified provider event entry. Every driver delivers through here so
    /// turn attribution, noise deduplication and native interaction lifecycle
    /// are applied identically before the daemon sees an event.
    pub(crate) fn send(&self, event: SessionEvent) {
        if self.activity.lock().unwrap().retired {
            return;
        }
        for event in self.ingestion.ingest(event) {
            let survives_retire = crate::ingestion::is_expiry_event(&event);
            self.send_one(event, survives_retire);
        }
    }

    fn send_one(&self, event: SessionEvent, survives_retire: bool) {
        let mut a = self.activity.lock().unwrap();
        if a.retired {
            return;
        }
        if event.kind == SessionEventKind::UserMessage
            && a.delivery_receipt.as_ref().is_some_and(|(id, _)| {
                event.data.as_ref().is_some_and(|data| data["questionReceipt"] == *id)
            })
        {
            if let Some((_, reply)) = a.delivery_receipt.take() {
                let _ = reply.send(Ok(()));
            }
        }
        match event.kind {
            SessionEventKind::Status => match event.status.as_deref() {
                Some("waiting_input" | "interrupted" | "failed" | "completed") => {
                    a.accepts_input = true;
                    a.approval = false;
                    a.turn_anchor = None;
                    a.turn_id = None;
                    a.running_commands.clear();
                }
                Some("waiting_approval") => {
                    a.approval = true;
                    a.accepts_input = false;
                }
                Some("running") => {
                    a.accepts_input = false;
                    a.turn_anchor.get_or_insert_with(|| event.id.clone());
                    if let Some(id) = event.data.as_ref().and_then(|data| data["turnId"].as_str()) {
                        a.turn_id = Some(id.to_owned());
                    }
                }
                Some("starting") => {
                    a.accepts_input = false;
                    a.running_commands.clear();
                }
                _ => {}
            },
            SessionEventKind::ApprovalRequested => a.approval = true,
            SessionEventKind::ApprovalResolved => {
                let remaining = event
                    .data
                    .as_ref()
                    .and_then(|data| data["remaining"].as_u64())
                    .unwrap_or(0);
                a.approval = remaining > 0;
            }
            SessionEventKind::QuestionRequested if !event.data.as_ref()
                .is_some_and(|d| d["blocking"] == false) => {
                a.blocking_questions.insert(question_id(&event).to_owned());
            }
            SessionEventKind::QuestionResolved => {
                a.blocking_questions.remove(question_id(&event));
            }
            SessionEventKind::TurnStarted => {
                a.accepts_input = false;
                a.turn_anchor.get_or_insert_with(|| event.id.clone());
                if let Some(id) = event.data.as_ref().and_then(|data| data["turn"]["id"].as_str()) {
                    a.turn_id = Some(id.to_owned());
                }
                a.running_commands.clear();
            }
            SessionEventKind::TurnCompleted => {
                // Codex also forwards late completions for the audit log.
                // Only the active turn may reopen admission or expire its stop target.
                let data = event.data.as_ref();
                let completed = data.and_then(|data| data["turn"]["id"].as_str());
                if a.turn_id.as_deref().zip(completed).is_none_or(|(active, id)| active == id) {
                    a.completed_turn = true;
                    a.turn_anchor = None;
                    // An ACP steer already owns the replacement turn.
                    a.accepts_input = !data.is_some_and(|data| data["superseded"] == true);
                    a.running_commands.clear();
                }
            }
            SessionEventKind::ToolStarted => {
                if let Some(id) = running_command_item_id(&event) {
                    a.running_commands.insert(id.to_owned());
                }
            }
            SessionEventKind::ToolCompleted => {
                if let Some(id) = running_command_item_id(&event) {
                    a.running_commands.remove(id);
                }
            }
            SessionEventKind::Error
                if event
                    .data
                    .as_ref()
                    .is_some_and(|data| data["willRetry"].as_bool() == Some(true)) =>
            {
                // A retried attempt abandons whatever tool was running before it failed.
                a.running_commands.clear();
            }
            _ => {}
        }
        // The daemon publishes the restart phase while there is no user turn.
        // The idle notification still makes the provider available for the next send.
        if self.restart_only
            && event.kind == SessionEventKind::Status
            && matches!(event.status.as_deref(), Some("starting" | "waiting_input"))
            && self
                .resume
                .as_ref()
                .is_some_and(|ready| ready.borrow().is_none())
        {
            return;
        }
        a.emitted += 1;
        self.sink.send(RuntimeEvent {
            event,
            activity: self.activity.clone(),
            sequence: a.emitted,
            survives_retire,
        });
    }

    /// Resolve every open ephemeral RPC interaction as `outcome` (typically
    /// `"expired"`). Managers call this when interrupting or replacing a
    /// runtime so an unanswered native approval/question cannot outlive the
    /// RPC channel that owns it.
    pub fn expire_interactions(&self, outcome: &str) {
        for event in self.ingestion.expire_pending(outcome) {
            self.send_one(event, true);
        }
    }

    /// Snapshot of the native interactions currently open in this runtime.
    pub fn pending_interactions(&self) -> Vec<InteractionRequest> {
        self.ingestion.pending_interactions()
    }

    // The daemon already persisted this durable outcome. Mirror it into the
    // live adapter's dedupe/admission state without emitting a second event.
    pub(crate) fn observe_question_resolution(&self, event: SessionEvent) {
        self.activity.lock().unwrap().blocking_questions.remove(question_id(&event));
        let _ = self.ingestion.ingest(event);
    }

    // Answer cards stay actionable until the adapter confirms this exact
    // user message. Queue and steer commands already have their own receipts.
    pub(crate) fn expect_delivery(&self, id: String) -> oneshot::Receiver<Result<(), String>> {
        let (tx, rx) = oneshot::channel();
        self.activity.lock().unwrap().delivery_receipt = Some((id, tx));
        rx
    }

    // Only the adapter handling this exact send can reject it. A generic
    // Error may belong to an older turn, or precede a successful retry.
    pub(crate) fn reject_delivery(&self, data: Option<&serde_json::Value>, reason: &str) {
        let Some(id) = data.and_then(|d| d["questionReceipt"].as_str()) else {
            return;
        };
        let mut activity = self.activity.lock().unwrap();
        if activity.delivery_receipt.as_ref().is_some_and(|(expected, _)| expected == id) {
            if let Some((_, reply)) = activity.delivery_receipt.take() {
                let _ = reply.send(Err(reason.to_owned()));
            }
        }
    }

    pub(crate) fn reserve_send(&self) -> bool {
        let mut a = self.activity.lock().unwrap();
        if a.retired
            || a.preparing
            || a.approval
            || a.queued_send
            || !(a.recovering || a.accepts_input)
        {
            return false;
        }
        a.queued_send = true;
        a.recovering = false;
        true
    }

    /// Called in the provider loop, after setup and before emitting events for
    /// this command. Late idle notifications from setup/the prior turn retain
    /// their place in history but cannot reopen admission to the new turn.
    pub(crate) fn begin_send(&self) {
        let mut a = self.activity.lock().unwrap();
        a.queued_send = false;
        a.before_send = a.emitted;
        a.accepts_input = false;
        a.turn_anchor = None;
        a.turn_id = None;
        a.running_commands.clear();
    }

    pub(crate) fn reject_send(&self) {
        self.activity.lock().unwrap().queued_send = false;
    }

    /// The provider refused a turn before any work began. Keep the runtime
    /// available for a retry without publishing a new session status.
    pub(crate) fn reject_turn_start(&self) {
        let mut activity = self.activity.lock().unwrap();
        activity.accepts_input = !activity.approval;
    }

    pub(crate) fn settled(&self) -> bool {
        let a = self.activity.lock().unwrap();
        !a.retired && !a.preparing && !a.queued_send && a.applied == a.emitted
    }

    pub(crate) fn idle(&self) -> bool {
        self.activity.lock().unwrap().idle()
    }

    pub(crate) fn completed_turn(&self) -> bool {
        self.activity.lock().unwrap().completed_turn
    }

    pub(crate) fn interruptible_turn(&self) -> Option<String> {
        let a = self.activity.lock().unwrap();
        if a.retired || a.preparing || a.queued_send || a.accepts_input {
            return None;
        }
        a.turn_anchor.clone()
    }

    pub(crate) fn permits_interrupt(&self, expected: Option<&str>) -> bool {
        expected.is_none_or(|anchor| self.interruptible_turn().as_deref() == Some(anchor))
    }

    pub(crate) fn quiet_turn(&self) -> Option<String> {
        let a = self.activity.lock().unwrap();
        if a.retired
            || a.preparing
            || a.queued_send
            || a.accepts_input
            || a.approval
            || !a.blocking_questions.is_empty()
            || !a.running_commands.is_empty()
            || a.applied != a.emitted
        {
            return None;
        }
        a.turn_anchor.clone()
    }

    pub(crate) fn pending_approval(&self) -> bool {
        let a = self.activity.lock().unwrap();
        !a.retired && a.approval
    }

    pub(crate) fn awaits_user_input(&self) -> bool {
        let a = self.activity.lock().unwrap();
        !a.retired && (a.approval || !a.blocking_questions.is_empty())
    }

    /// The actor owns provider state and makes the final decision. If the
    /// watchdog has stopped waiting, leave the process available.
    pub(crate) fn hibernate(&self, reply: oneshot::Sender<()>) -> bool {
        let mut a = self.activity.lock().unwrap();
        if !a.idle() {
            return false;
        }
        if reply.send(()).is_err() {
            return false;
        }
        a.retired = true;
        true
    }

    // A caller that already persisted expiry must also fence any queued
    // resolution. A reused session can have identical native interaction IDs.
    pub(crate) fn retire_after_expiry(&self) {
        self.activity.lock().unwrap().interactions_settled = true;
        self.retire();
    }

    pub(crate) fn retire(&self) {
        if self.activity.lock().unwrap().retired {
            return;
        }
        // Expire native interactions while the sink still accepts events so
        // an exited runtime never leaves a zombie approval or question card.
        self.expire_interactions(INTERACTION_OUTCOME_EXPIRED);
        {
            let mut a = self.activity.lock().unwrap();
            a.retired = true;
            a.delivery_receipt = None;
        }
        self.sink.discard();
        self.confirm_resume(Err("运行时已关闭，消息尚未发送".into()));
    }

    pub(crate) fn retired(&self) -> bool {
        self.activity.lock().unwrap().retired
    }
}

#[cfg(test)]
pub(crate) fn test_channel() -> (RuntimeEvents, TestEvents) {
    let (tx, rx) = mpsc::unbounded_channel();
    (RuntimeEvents::new(tx, false, false), TestEvents(rx))
}

#[cfg(test)]
pub(crate) struct TestEvents(mpsc::UnboundedReceiver<RuntimeEvent>);

#[cfg(test)]
impl TestEvents {
    pub async fn recv(&mut self) -> Option<SessionEvent> {
        let delivery = self.0.recv().await?;
        delivery.applied();
        Some(delivery.event)
    }

    pub fn try_recv(&mut self) -> Result<SessionEvent, mpsc::error::TryRecvError> {
        let delivery = self.0.try_recv()?;
        delivery.applied();
        Ok(delivery.event)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use agenta_protocol::SessionStatus;

    fn send(events: &RuntimeEvents, receiver: &mut TestEvents, event: SessionEvent) {
        events.send(event);
        while receiver.try_recv().is_ok() {}
    }

    fn status(status: SessionStatus) -> SessionEvent {
        crate::status_event("session", status)
    }

    fn plain(kind: SessionEventKind) -> SessionEvent {
        SessionEvent::new("session", 0, kind)
    }

    fn turn(kind: SessionEventKind, turn_id: &str) -> SessionEvent {
        let mut event = plain(kind);
        event.data = Some(serde_json::json!({"turn": {"id": turn_id}}));
        event
    }

    fn tool_event(
        kind: SessionEventKind,
        tool: Option<&str>,
        item_id: Option<&str>,
    ) -> SessionEvent {
        let mut event = plain(kind);
        event.tool = tool.map(str::to_owned);
        let mut data = serde_json::Map::new();
        if let Some(id) = item_id {
            data.insert("itemId".into(), serde_json::json!(id));
        }
        event.data = Some(serde_json::Value::Object(data));
        event
    }

    fn running_turn(events: &RuntimeEvents, receiver: &mut TestEvents, turn_id: &str) -> String {
        send(events, receiver, turn(SessionEventKind::TurnStarted, turn_id));
        let mut running = status(SessionStatus::Running);
        running.data = Some(serde_json::json!({"turnId": turn_id}));
        send(events, receiver, running);
        events.quiet_turn().expect("turn should be quiet")
    }

    #[test]
    fn answer_receipt_requires_the_matching_message_or_a_terminal_error() {
        let (events, mut receiver) = test_channel();
        let mut receipt = events.expect_delivery("current".into());
        let mut unrelated = plain(SessionEventKind::UserMessage);
        unrelated.data = Some(serde_json::json!({"questionReceipt": "older"}));
        send(&events, &mut receiver, unrelated);
        let mut retry = plain(SessionEventKind::Error);
        retry.data = Some(serde_json::json!({"willRetry": true}));
        send(&events, &mut receiver, retry);
        assert!(matches!(
            receipt.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        ));
        let mut rejected = plain(SessionEventKind::Error);
        rejected.text = Some("send failed".into());
        send(&events, &mut receiver, rejected);
        events.reject_delivery(Some(&serde_json::json!({"questionReceipt": "older"})), "stale");
        assert!(matches!(
            receipt.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        ));
        events.reject_delivery(Some(&serde_json::json!({"questionReceipt": "current"})), "send failed");
        assert_eq!(receipt.try_recv().unwrap(), Err("send failed".into()));

        let mut receipt = events.expect_delivery("next".into());
        let mut accepted = plain(SessionEventKind::UserMessage);
        accepted.data = Some(serde_json::json!({"questionReceipt": "next"}));
        send(&events, &mut receiver, accepted);
        assert_eq!(receipt.try_recv().unwrap(), Ok(()));
    }

    #[test]
    fn idle_requires_applied_events_and_no_interaction_or_admitted_send() {
        let (events, mut receiver) = test_channel();
        events.send(status(SessionStatus::WaitingInput));
        assert!(!events.idle());
        receiver.try_recv().unwrap();
        assert!(events.idle());
        assert!(events.reserve_send());
        assert!(!events.idle());
        events.begin_send();
        assert!(!events.idle());
        send(&events, &mut receiver, status(SessionStatus::WaitingInput));
        let mut question = plain(SessionEventKind::QuestionRequested);
        question.data = Some(serde_json::json!({"requestId": "q", "questions": []}));
        send(&events, &mut receiver, question);
        assert!(!events.idle());
        let mut answer = plain(SessionEventKind::QuestionResolved);
        answer.data = Some(serde_json::json!({"requestId": "q", "outcome": "answered"}));
        send(&events, &mut receiver, answer);
        assert!(events.idle());
    }

    #[test]
    fn late_completion_does_not_disable_interrupts_or_admit_another_send() {
        let (events, _receiver) = test_channel();
        let mut running = crate::status_event("session", agenta_protocol::SessionStatus::Running);
        running.data = Some(serde_json::json!({"turnId": "current"}));
        let anchor = running.id.clone();
        events.send(running);
        let mut late = SessionEvent::new("session", 0, SessionEventKind::TurnCompleted);
        late.data = Some(serde_json::json!({"turn": {"id": "previous"}}));
        events.send(late);
        assert!(events.permits_interrupt(Some(&anchor)));
        assert!(!events.reserve_send());

        let mut done = SessionEvent::new("session", 0, SessionEventKind::TurnCompleted);
        done.data = Some(serde_json::json!({"turn": {"id": "current"}}));
        events.send(done);
        assert!(!events.permits_interrupt(Some(&anchor)));
        assert!(events.reserve_send());
    }

    #[test]
    fn queued_receipt_survives_an_acp_steer_before_the_event_pump_catches_up() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let events = RuntimeEvents::new(tx, false, false);
        events.send(crate::manager::queued_user_message_event(
            "session", "queued", &[], Some("queue-id"),
        ));
        let mut done = SessionEvent::new("session", 0, SessionEventKind::TurnCompleted);
        done.data = Some(serde_json::json!({"superseded": true}));
        events.send(done);
        assert!(!events.reserve_send());
        events.begin_send();
        assert!(rx.try_recv().unwrap().projects_current_turn());
        assert!(!rx.try_recv().unwrap().projects_current_turn());
    }

    #[test]
    fn a_turn_scoped_interrupt_expires_at_completion_and_cannot_stop_the_next_turn() {
        let (events, _receiver) = test_channel();
        let current = crate::status_event("session", agenta_protocol::SessionStatus::Running);
        let original = current.id.clone();
        events.send(current);
        assert!(events.permits_interrupt(Some(&original)));

        events.send(SessionEvent::new("session", 0, SessionEventKind::TurnCompleted));
        assert!(!events.permits_interrupt(Some(&original)));
        assert!(events.reserve_send());
        assert!(!events.permits_interrupt(Some(&original)));

        events.begin_send();
        let next = crate::status_event("session", agenta_protocol::SessionStatus::Running);
        assert_ne!(original, next.id);
        let next_id = next.id.clone();
        events.send(next);
        assert!(!events.permits_interrupt(Some(&original)));
        assert!(events.permits_interrupt(Some(&next_id)));
        assert!(events.permits_interrupt(None));
    }

    #[test]
    fn non_command_and_itemless_tools_do_not_suppress_stall() {
        let (events, mut receiver) = test_channel();
        let anchor = running_turn(&events, &mut receiver, "turn-1");

        for name in [
            "read",
            "edit",
            "search",
            "web_search",
            "agenta/delegate",
            "mcp/tool",
            "Codex",
        ] {
            send(
                &events,
                &mut receiver,
                tool_event(SessionEventKind::ToolStarted, Some(name), Some("other")),
            );
            assert_eq!(
                events.quiet_turn(),
                Some(anchor.clone()),
                "{name} must not suppress"
            );
        }

        // Fake/legacy bash without an item id and output deltas cannot be tracked.
        send(
            &events,
            &mut receiver,
            tool_event(SessionEventKind::ToolStarted, Some("bash"), None),
        );
        send(
            &events,
            &mut receiver,
            tool_event(SessionEventKind::ToolStarted, Some("bash"), Some("")),
        );
        send(
            &events,
            &mut receiver,
            tool_event(SessionEventKind::ToolOutputDelta, None, Some("cmd-a")),
        );
        assert_eq!(events.quiet_turn(), Some(anchor));
    }

    #[test]
    fn completion_matches_by_item_id_without_a_tool_name() {
        let (events, mut receiver) = test_channel();
        let anchor = running_turn(&events, &mut receiver, "turn-1");

        send(
            &events,
            &mut receiver,
            tool_event(SessionEventKind::ToolStarted, Some("bash"), Some("cmd-a")),
        );
        send(
            &events,
            &mut receiver,
            tool_event(SessionEventKind::ToolStarted, Some("bash"), Some("cmd-b")),
        );
        assert_eq!(events.quiet_turn(), None);

        // Sparse completions may omit the tool name; the item id still releases it.
        send(
            &events,
            &mut receiver,
            tool_event(SessionEventKind::ToolCompleted, None, Some("cmd-a")),
        );
        assert_eq!(events.quiet_turn(), None);
        send(
            &events,
            &mut receiver,
            tool_event(SessionEventKind::ToolCompleted, Some("tool"), Some("cmd-b")),
        );
        assert_eq!(events.quiet_turn(), Some(anchor));
    }

    #[test]
    fn turn_failures_and_retries_clear_running_commands() {
        let (events, mut receiver) = test_channel();
        let first = running_turn(&events, &mut receiver, "turn-1");
        send(
            &events,
            &mut receiver,
            tool_event(SessionEventKind::ToolStarted, Some("bash"), Some("cmd-a")),
        );
        assert_eq!(events.quiet_turn(), None);

        // A late completion from an older turn must not clear the active turn.
        send(
            &events,
            &mut receiver,
            turn(SessionEventKind::TurnCompleted, "turn-0"),
        );
        assert_eq!(events.quiet_turn(), None);
        assert!(events.permits_interrupt(Some(&first)));

        // A retried attempt drops the tool it abandoned.
        let mut retry = plain(SessionEventKind::Error);
        retry.data = Some(serde_json::json!({"willRetry": true}));
        send(&events, &mut receiver, retry);
        assert_eq!(events.quiet_turn(), Some(first.clone()));

        // Terminal status clears the active command and the next turn starts clean.
        send(
            &events,
            &mut receiver,
            tool_event(SessionEventKind::ToolStarted, Some("bash"), Some("cmd-b")),
        );
        send(&events, &mut receiver, status(SessionStatus::Failed));
        let second = running_turn(&events, &mut receiver, "turn-2");
        assert_ne!(first, second);
        assert_eq!(events.quiet_turn(), Some(second));
    }

    #[test]
    fn approval_and_question_suppression_survives_commands() {
        let (events, mut receiver) = test_channel();
        let anchor = running_turn(&events, &mut receiver, "turn-1");

        send(
            &events,
            &mut receiver,
            tool_event(SessionEventKind::ToolStarted, Some("bash"), Some("cmd-a")),
        );
        send(
            &events,
            &mut receiver,
            plain(SessionEventKind::ApprovalRequested),
        );
        send(
            &events,
            &mut receiver,
            status(SessionStatus::WaitingApproval),
        );
        let mut resolved = plain(SessionEventKind::ApprovalResolved);
        resolved.data = Some(serde_json::json!({"remaining": 0}));
        send(&events, &mut receiver, resolved);
        send(&events, &mut receiver, status(SessionStatus::Running));
        assert_eq!(events.quiet_turn(), None);
        send(
            &events,
            &mut receiver,
            tool_event(SessionEventKind::ToolCompleted, Some("bash"), Some("cmd-a")),
        );
        assert_eq!(events.quiet_turn(), Some(anchor.clone()));

        // A question keeps suppressing even after its command completes.
        send(
            &events,
            &mut receiver,
            tool_event(SessionEventKind::ToolStarted, Some("bash"), Some("cmd-b")),
        );
        send(
            &events,
            &mut receiver,
            plain(SessionEventKind::QuestionRequested),
        );
        send(
            &events,
            &mut receiver,
            tool_event(SessionEventKind::ToolCompleted, Some("bash"), Some("cmd-b")),
        );
        assert_eq!(events.quiet_turn(), None);
        send(
            &events,
            &mut receiver,
            plain(SessionEventKind::QuestionResolved),
        );
        assert_eq!(events.quiet_turn(), Some(anchor));
    }

    #[tokio::test]
    async fn permission_switch_stages_events_until_commit_and_gates_send() {
        let (target_tx, mut target_rx) = mpsc::unbounded_channel();
        let stager = RuntimeEventStager::new(target_tx);
        let events = RuntimeEvents::for_permission_switch(stager.clone());

        assert!(!events.is_ready());
        assert!(!events.settled());
        assert!(!events.reserve_send());
        events.send(status(SessionStatus::Starting));
        events.send(status(SessionStatus::WaitingInput));
        events.send(plain(SessionEventKind::Notice));
        assert!(target_rx.try_recv().is_err());

        events.confirm_resume(Ok(()));
        assert!(!events.is_ready(), "readiness waits for activation");
        let startup = events.startup_events().expect("startup boundary");
        assert_eq!(startup.len(), 1);
        assert_eq!(startup[0].kind, SessionEventKind::Notice);

        events.send(plain(SessionEventKind::Notice));
        assert!(events.commit_staged());
        assert!(events.is_ready());

        let first = target_rx.try_recv().expect("first staged event");
        assert_eq!(first.sequence, 1);
        first.applied();
        assert!(!events.settled());
        let second = target_rx.try_recv().expect("second staged event");
        assert_eq!(second.sequence, 2);
        second.applied();
        assert!(target_rx.try_recv().is_err());
        assert!(events.settled());
        assert!(events.reserve_send());
    }

    #[tokio::test]
    async fn permission_switch_commit_merges_early_composer_and_renumbers_events() {
        let (target_tx, mut target_rx) = mpsc::unbounded_channel();
        let stager = RuntimeEventStager::new(target_tx);
        let events = RuntimeEvents::for_permission_switch(stager);

        let mut early = SessionEvent::new("session", 0, SessionEventKind::Status);
        early.data = Some(serde_json::json!({"composer": {
            "model": "gemini",
            "commands": [{"name": "help", "description": "Help"}],
            "options": [{
                "id": "mode", "category": "mode", "currentValue": "default"
            }],
            "permissionMode": "default",
            "permissionModeConfigId": "mode"
        }}));
        events.send(early);
        events.send(plain(SessionEventKind::Notice));
        let mut final_mode = SessionEvent::new("session", 0, SessionEventKind::Status);
        final_mode.data = Some(serde_json::json!({"composer": {
            "options": [{
                "id": "mode", "category": "mode", "currentValue": "accept-edits"
            }],
            "permissionMode": "accept-edits",
            "permissionModeConfigId": "mode"
        }}));
        events.send(final_mode);
        events.send(crate::manager::native_session_event("session", "native-1"));
        events.confirm_resume(Ok(()));
        assert!(!events.is_ready());

        assert!(events.commit_staged());
        assert!(events.is_ready());

        let first = target_rx.try_recv().expect("notice");
        assert_eq!(first.sequence, 1);
        assert_eq!(first.event.kind, SessionEventKind::Notice);
        first.applied();
        let second = target_rx.try_recv().expect("merged composer");
        assert_eq!(second.sequence, 2);
        let composer = second
            .event
            .data
            .as_ref()
            .and_then(|data| data.get("composer"))
            .unwrap();
        assert_eq!(composer["permissionMode"], "accept-edits");
        assert_eq!(composer["model"], "gemini");
        assert_eq!(composer["commands"][0]["name"], "help");
        assert_eq!(composer["options"][0]["currentValue"], "accept-edits");
        second.applied();
        let third = target_rx.try_recv().expect("native id");
        assert_eq!(third.sequence, 3);
        third.applied();
        assert!(target_rx.try_recv().is_err());
        assert!(events.settled());
    }

    #[test]
    fn retirement_after_persisted_expiry_fences_late_resolution() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let events = RuntimeEvents::new(tx, false, false);
        events.send(SessionEvent::new("s", 0, SessionEventKind::ApprovalRequested)
            .data(serde_json::json!({"id":"approval", "title":"Run"})));
        rx.try_recv().unwrap().applied();
        events.expire_interactions("expired");
        events.retire_after_expiry();
        assert!(rx.try_recv().unwrap().is_retired());
    }

    #[test]
    fn retire_expires_pending_native_interactions() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let events = RuntimeEvents::new(tx, false, false);
        let mut approval = SessionEvent::new("session", 0, SessionEventKind::ApprovalRequested);
        approval.data = Some(serde_json::json!({"id": "a1", "title": "Run"}));
        events.send(approval);
        let opened = rx.try_recv().unwrap();
        assert_eq!(
            opened.event.data.as_ref().unwrap()["interaction"]["state"],
            "opened"
        );
        opened.applied();
        assert_eq!(events.pending_interactions().len(), 1);

        // An ordinary queued event still belongs to the retiring instance.
        events.send(
            SessionEvent::new("session", 0, SessionEventKind::AssistantMessage).text("late"),
        );
        events.retire();
        assert!(events.retired());
        assert!(events.pending_interactions().is_empty());
        assert!(rx.try_recv().unwrap().is_retired());

        let expired = rx.try_recv().unwrap();
        assert!(!expired.is_retired(), "expiry must reach the daemon");
        assert!(expired.projects_current_turn());
        assert_eq!(expired.event.kind, SessionEventKind::ApprovalResolved);
        let data = expired.event.data.as_ref().unwrap();
        assert_eq!(data["approvalId"], "a1");
        assert_eq!(data["remaining"], 0);
        assert_eq!(
            data["interaction"],
            serde_json::json!({
                "id": "a1",
                "durability": "ephemeral_rpc",
                "state": "resolved",
                "outcome": "expired",
            })
        );
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn interrupt_status_expires_open_question_and_releases_waiting_state() {
        let (events, mut receiver) = test_channel();
        running_turn(&events, &mut receiver, "turn-1");
        let mut question = SessionEvent::new("session", 0, SessionEventKind::QuestionRequested);
        question.data = Some(serde_json::json!({"requestId": "q1"}));
        send(&events, &mut receiver, question);
        assert_eq!(events.quiet_turn(), None);
        assert!(events.awaits_user_input());

        events.send(status(SessionStatus::Interrupted));
        let resolved = receiver.try_recv().unwrap();
        assert_eq!(resolved.kind, SessionEventKind::QuestionResolved);
        assert_eq!(
            resolved.data.as_ref().unwrap()["interaction"],
            serde_json::json!({
                "id": "q1",
                "durability": "ephemeral_rpc",
                "state": "resolved",
                "outcome": "expired",
            })
        );
        let interrupted = receiver.try_recv().unwrap();
        assert_eq!(interrupted.kind, SessionEventKind::Status);
        assert_eq!(interrupted.status.as_deref(), Some("interrupted"));
        assert!(!events.awaits_user_input());
        assert_eq!(events.quiet_turn(), None);
        assert!(events.reserve_send());
        assert!(events.pending_interactions().is_empty());
    }

    #[test]
    fn explicit_expire_interactions_resolves_pending_once() {
        let (events, mut receiver) = test_channel();
        let mut question = SessionEvent::new("session", 0, SessionEventKind::QuestionRequested);
        question.data = Some(serde_json::json!({"requestId": "q1"}));
        events.send(question);
        let _ = receiver.try_recv().unwrap();

        events.expire_interactions("expired");
        let resolved = receiver.try_recv().unwrap();
        assert_eq!(resolved.kind, SessionEventKind::QuestionResolved);
        assert_eq!(
            resolved.data.as_ref().unwrap()["interaction"]["outcome"],
            "expired"
        );
        events.expire_interactions("expired");
        assert!(receiver.try_recv().is_err());
    }

    #[test]
    fn late_turn_completion_does_not_expire_current_question() {
        let (events, mut receiver) = test_channel();
        send(
            &events,
            &mut receiver,
            turn(SessionEventKind::TurnStarted, "turn-1"),
        );
        send(
            &events,
            &mut receiver,
            turn(SessionEventKind::TurnStarted, "turn-2"),
        );
        let mut question = SessionEvent::new("session", 0, SessionEventKind::QuestionRequested);
        question.data = Some(serde_json::json!({"requestId": "q2"}));
        send(&events, &mut receiver, question);

        let mut late = turn(SessionEventKind::TurnCompleted, "turn-1");
        late.status = Some("failed".into());
        events.send(late);
        let late = receiver.try_recv().unwrap();
        assert_eq!(late.kind, SessionEventKind::TurnCompleted);
        assert!(receiver.try_recv().is_err());
        assert_eq!(events.pending_interactions().len(), 1);
        assert_eq!(events.pending_interactions()[0].id, "q2");
    }
}
