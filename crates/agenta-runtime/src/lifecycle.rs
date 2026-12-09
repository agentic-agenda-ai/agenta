use agenta_protocol::{SessionEvent, SessionEventKind};
use std::sync::{Arc, Mutex};
use tokio::sync::{mpsc, oneshot, watch};

#[derive(Default)]
struct Activity {
    retired: bool,
    emitted: u64,
    applied: u64,
    // Events through this sequence belong to the turn preceding an admitted send.
    before_send: u64,
    queued_send: bool,
    recovering: bool,
    accepts_input: bool,
    approval: bool,
    questions: usize,
    completed_turn: bool,
    // Stable across approval/resume and steer, reset only between turns.
    turn_anchor: Option<String>,
}

/// Local delivery envelope. Neither process identity nor admission sequence is
/// part of the persisted or public SessionEvent.
pub struct RuntimeEvent {
    pub event: SessionEvent,
    activity: Arc<Mutex<Activity>>,
    sequence: u64,
}

impl RuntimeEvent {
    pub fn is_retired(&self) -> bool {
        self.activity.lock().unwrap().retired
    }

    pub fn projects_current_turn(&self) -> bool {
        let activity = self.activity.lock().unwrap();
        (!activity.queued_send && self.sequence > activity.before_send)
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
pub struct RuntimeEvents {
    tx: mpsc::UnboundedSender<RuntimeEvent>,
    activity: Arc<Mutex<Activity>>,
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
        Self {
            tx,
            activity: Arc::new(Mutex::new(Activity {
                recovering,
                ..Activity::default()
            })),
            resume: require_resume.then(|| watch::channel(None).0),
            ready: wait_ready.then(|| watch::channel(None).0),
            restart_only: false,
        }
    }

    pub(crate) fn for_restart(tx: mpsc::UnboundedSender<RuntimeEvent>) -> Self {
        Self {
            restart_only: true,
            ..Self::new(tx, true, true)
        }
    }

    pub(crate) fn requires_resume(&self) -> bool {
        self.resume.is_some()
    }

    pub(crate) fn is_ready(&self) -> bool {
        if self.retired() {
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

    pub(crate) fn send(&self, event: SessionEvent) {
        let mut a = self.activity.lock().unwrap();
        if a.retired {
            return;
        }
        match event.kind {
            SessionEventKind::Status => match event.status.as_deref() {
                Some("waiting_input" | "interrupted" | "failed" | "completed") => {
                    a.accepts_input = true;
                    a.approval = false;
                    a.turn_anchor = None;
                }
                Some("waiting_approval") => {
                    a.approval = true;
                    a.accepts_input = false;
                }
                Some("running") => {
                    a.accepts_input = false;
                    a.turn_anchor.get_or_insert_with(|| event.id.clone());
                }
                Some("starting") => a.accepts_input = false,
                _ => {}
            },
            SessionEventKind::ApprovalRequested => a.approval = true,
            SessionEventKind::ApprovalResolved => a.approval = false,
            SessionEventKind::QuestionRequested => a.questions += 1,
            SessionEventKind::QuestionResolved => a.questions = a.questions.saturating_sub(1),
            SessionEventKind::TurnStarted => {
                a.accepts_input = false;
                a.turn_anchor.get_or_insert_with(|| event.id.clone());
            }
            SessionEventKind::TurnCompleted => {
                a.completed_turn = true;
                a.accepts_input = true;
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
        let _ = self.tx.send(RuntimeEvent {
            event,
            activity: self.activity.clone(),
            sequence: a.emitted,
        });
    }

    pub(crate) fn reserve_send(&self) -> bool {
        let mut a = self.activity.lock().unwrap();
        if a.retired || a.approval || a.queued_send || !(a.recovering || a.accepts_input) {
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
        !a.retired && !a.queued_send && a.applied == a.emitted
    }

    pub(crate) fn completed_turn(&self) -> bool {
        self.activity.lock().unwrap().completed_turn
    }

    pub(crate) fn interruptible_turn(&self) -> Option<String> {
        let a = self.activity.lock().unwrap();
        if a.retired || a.queued_send || a.accepts_input {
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
            || a.queued_send
            || a.accepts_input
            || a.approval
            || a.questions != 0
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
        !a.retired && (a.approval || a.questions != 0)
    }

    /// The actor owns provider state and makes the final decision. If the
    /// watchdog has stopped waiting, leave the process available.
    pub(crate) fn hibernate(&self, reply: oneshot::Sender<()>) -> bool {
        let mut a = self.activity.lock().unwrap();
        if a.retired || a.queued_send || a.approval || !a.accepts_input || a.applied != a.emitted {
            return false;
        }
        if reply.send(()).is_err() {
            return false;
        }
        a.retired = true;
        true
    }

    pub(crate) fn retire(&self) {
        self.activity.lock().unwrap().retired = true;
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
}
