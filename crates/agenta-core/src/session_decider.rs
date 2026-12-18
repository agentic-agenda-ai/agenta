//! Pure session transitions. Callers supply clocks, ownership and live-runtime observations.
use crate::service::TurnEnd;
use agenta_protocol::{
    ApprovalRequest, RuntimeCapabilities, Session, SessionEvent, SessionEventKind, SessionStatus,
    SessionTurnOutcome, Todo,
};
use chrono::{DateTime, Utc};
use serde_json::{json, Value};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FollowupDeliveryKind {
    UserResponse,
    LeadRetry,
    RestartFollowup,
    ScheduledTimer,
    MemberReply,
    Background,
}

pub fn can_deliver_followup(
    session: &Session,
    caps: &RuntimeCapabilities,
    kind: FollowupDeliveryKind,
    live: bool,
) -> Result<(), &'static str> {
    use FollowupDeliveryKind::*;
    if session
        .assignment
        .as_deref()
        .is_some_and(|work| work.is_closed())
    {
        return Err("这份分工已结案");
    }
    if kind == LeadRetry && session.status != SessionStatus::Failed {
        return Err("仅可重试失败分工，已停止的会话须由用户手动恢复");
    }
    if session.pending_approval.is_some() {
        return Err("会话正在等待审批");
    }
    let allowed = match session.status {
        SessionStatus::WaitingInput => true,
        SessionStatus::Interrupted => {
            matches!(kind, UserResponse | RestartFollowup | ScheduledTimer)
        }
        SessionStatus::Failed => {
            matches!(kind, UserResponse | RestartFollowup | LeadRetry)
                && (live || caps.resume_from_failed)
        }
        _ => false,
    };
    if !allowed {
        return Err("原会话已中断或失败");
    }
    if !live
        && caps.requires_native_session_id
        && session
            .native_session_id
            .as_deref()
            .is_none_or(|s| s.trim().is_empty())
    {
        return Err("原会话缺少可恢复的运行时标识");
    }
    Ok(())
}

#[derive(Debug)]
pub struct DomainError(pub &'static str);
impl std::fmt::Display for DomainError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0)
    }
}
impl std::error::Error for DomainError {}

pub struct SessionAggregate<'a> {
    pub session: &'a Session,
    pub todo: Option<&'a Todo>,
}
pub enum SessionCommand<'a> {
    StartOrSendTurn {
        at: DateTime<Utc>,
        automatic: bool,
    },
    ResumeTurn {
        at: DateTime<Utc>,
        automatic: bool,
        live: bool,
    },
    DeliverFollowup {
        kind: FollowupDeliveryKind,
        live: bool,
    },
    ResolveInteraction {
        action_id: &'a str,
        question: &'a str,
        answer: &'a str,
        current_reason: &'a str,
        remaining_reason: Option<String>,
        at: DateTime<Utc>,
    },
    ApplyRuntimeEvent(&'a SessionEvent),
    CancelAssignment,
    InterruptTurn,
    RestoreStatus(SessionStatus),
    Create,
    DetachOnTodoDelete(DateTime<Utc>),
    Archive,
    RestoreIdle,
    LaunchFailed,
    Recover {
        receipt: Option<TurnEnd>,
        final_answer: bool,
    },
}
pub struct SessionEffect {
    pub key: String,
    pub target: String,
    pub payload: Value,
}
pub struct SessionDecision<'a> {
    pub updated_session: Session,
    pub updated_todo: Option<Todo>,
    pub persisted_events: Vec<&'a SessionEvent>,
    pub outbox_effects: Vec<SessionEffect>,
}

fn turn_effect(
    session: &Session,
    previous: Option<SessionStatus>,
    operation: &str,
) -> SessionEffect {
    SessionEffect {
        key: format!(
            "session-turn:{}:{}",
            session.id,
            session.updated_at.to_rfc3339()
        ),
        target: format!("session:{}", session.id),
        payload: json!({"operation":operation,"previous":previous}),
    }
}

pub struct SessionDecider;
impl SessionDecider {
    pub fn admit(
        session: &mut Session,
        cmd: SessionCommand<'_>,
    ) -> Result<SessionEffect, DomainError> {
        let mut result = Self::decide(
            &SessionAggregate {
                session,
                todo: None,
            },
            cmd,
            &session.runtime.capabilities(),
        )?;
        let effect = result
            .outbox_effects
            .pop()
            .ok_or(DomainError("缺少回合意图"))?;
        *session = result.updated_session;
        Ok(effect)
    }

    pub fn apply(session: &mut Session, command: SessionCommand<'_>) -> Result<(), DomainError> {
        let result = Self::decide(
            &SessionAggregate {
                session,
                todo: None,
            },
            command,
            &session.runtime.capabilities(),
        )?;
        *session = result.updated_session;
        Ok(())
    }
    pub fn decide<'a>(
        snapshot: &SessionAggregate<'_>,
        cmd: SessionCommand<'a>,
        caps: &RuntimeCapabilities,
    ) -> Result<SessionDecision<'a>, DomainError> {
        use SessionCommand::*;
        let mut s = snapshot.session.clone();
        let mut updated_todo = None;
        let mut effects = Vec::new();
        let mut events = Vec::new();
        let active = matches!(
            s.status,
            SessionStatus::Starting | SessionStatus::Running | SessionStatus::WaitingApproval
        );
        match cmd {
            Create => {
                s.status = SessionStatus::Starting;
                effects.push(turn_effect(&s, None, "create"));
            }
            RestoreStatus(status) => {
                s.status = status;
            }
            StartOrSendTurn { at, automatic } | ResumeTurn { at, automatic, .. } => {
                if s.status == SessionStatus::Archived {
                    return Err(DomainError("会话已归档"));
                }
                if active || s.pending_approval.is_some() {
                    return Err(DomainError("当前回合还未结束，可以将消息加入队列"));
                }
                if let ResumeTurn { live, .. } = cmd {
                    if !matches!(s.status, SessionStatus::Failed | SessionStatus::Interrupted) {
                        return Err(DomainError("当前会话不在可恢复的中断状态"));
                    }
                    can_deliver_followup(&s, caps, FollowupDeliveryKind::RestartFollowup, live)
                        .map_err(DomainError)?;
                    s.turn_id = None;
                }
                s.status = SessionStatus::Starting;
                s.updated_at = at;
                effects.push(turn_effect(
                    &s,
                    Some(snapshot.session.status),
                    if matches!(cmd, ResumeTurn { .. }) {
                        "resume"
                    } else {
                        "send"
                    },
                ));
                if !automatic {
                    s.last_turn_at = Some(s.last_turn_at.map_or(at, |prev| prev.max(at)));
                }
            }
            DeliverFollowup { kind, live } => {
                can_deliver_followup(&s, caps, kind, live).map_err(DomainError)?
            }
            ResolveInteraction {
                action_id,
                question,
                answer,
                current_reason,
                remaining_reason,
                at,
            } => {
                let todo = snapshot
                    .todo
                    .filter(|t| Some(&t.id) == s.todo_id.as_ref() && t.status.is_open())
                    .ok_or(DomainError("原会话已不可用"))?;
                if matches!(s.status, SessionStatus::Archived | SessionStatus::Completed)
                    || answer.trim().is_empty()
                {
                    return Err(DomainError("无法提交答复"));
                }
                if todo.needs_me_reason.as_deref() == Some(current_reason) {
                    let mut next = todo.clone();
                    next.needs_me_reason = remaining_reason;
                    if next.needs_me_reason.is_none()
                        && next.status == agenta_protocol::TodoStatus::NeedsMe
                    {
                        next.status = agenta_protocol::TodoStatus::InProgress;
                    }
                    next.updated_at = at;
                    updated_todo = Some(next);
                }
                effects.push(SessionEffect {
                    key: format!("question:{action_id}"),
                    target: format!("todo:{}", todo.id),
                    payload: json!({
                        "todoId": todo.id, "sessionId": s.id, "followup": true,
                        "prompt": answer_prompt(action_id, question, answer),
                        "questionAnswer": {"actionId": action_id, "question": question, "answer": answer}
                    }),
                });
            }
            ApplyRuntimeEvent(event) => {
                if event.session_id != s.id {
                    return Err(DomainError("会话事件 ID 不匹配"));
                }
                if s.status != SessionStatus::Archived
                    && !(event.kind == SessionEventKind::TurnCompleted
                        && s.turn_id
                            .as_deref()
                            .zip(
                                event
                                    .data
                                    .as_ref()
                                    .and_then(|d| d.pointer("/turn/id")?.as_str()),
                            )
                            .is_some_and(|(a, b)| a != b))
                {
                    project(&mut s, event);
                    events.push(event);
                }
            }
            DetachOnTodoDelete(_) | Archive => {
                if let DetachOnTodoDelete(at) = cmd {
                    s.todo_id = None;
                    s.assignment = None;
                    s.sidebar = None;
                    if active {
                        s.updated_at = at;
                    }
                }
                s.status = SessionStatus::Archived;
                s.turn_id = None;
                s.pending_approval = None;
            }
            CancelAssignment => {
                if active {
                    s.status = SessionStatus::Interrupted;
                }
                s.pending_approval = None;
                s.turn_id = None;
            }
            InterruptTurn | LaunchFailed | RestoreIdle => {
                s.status = match cmd {
                    InterruptTurn => SessionStatus::Interrupted,
                    LaunchFailed => SessionStatus::Failed,
                    _ => SessionStatus::WaitingInput,
                };
                s.turn_id = None;
                s.pending_approval = None;
            }
            Recover {
                receipt,
                final_answer,
            } => {
                if let Some(end) = receipt {
                    Self::finish(&mut s, end);
                    match end {
                        TurnEnd::Superseded => {
                            s.status = SessionStatus::Interrupted;
                            s.last_turn_outcome = Some(SessionTurnOutcome::Interrupted);
                        }
                        TurnEnd::Other => {
                            s.status = SessionStatus::WaitingInput;
                            s.unread = true;
                        }
                        _ => {}
                    }
                } else {
                    s.pending_approval = None;
                    s.last_turn_outcome = None;
                    s.unread = true;
                    s.turn_id = None;
                    s.status = if final_answer {
                        SessionStatus::WaitingInput
                    } else {
                        SessionStatus::Interrupted
                    };
                }
            }
        }
        Ok(SessionDecision {
            updated_session: s,
            updated_todo,
            persisted_events: events,
            outbox_effects: effects,
        })
    }
    pub(crate) fn finish(session: &mut Session, receipt: TurnEnd) {
        receipt.project(session);
    }
}

pub fn answer_prompt(id: &str, question: &str, answer: &str) -> String {
    format!("用户已回答你在这段会话提出的问题（{id}）。\n\n问题\n{question}\n\n答复\n{answer}")
}

impl TurnEnd {
    pub(crate) fn project(self, session: &mut Session) {
        session.pending_approval = None;
        session.turn_id = None;
        session.last_turn_outcome = match self {
            Self::Finished(outcome) => Some(outcome),
            _ => None,
        };
        session.status = match self {
            Self::Superseded => SessionStatus::Starting,
            Self::WaitingQuestion | Self::Finished(SessionTurnOutcome::Completed) => {
                session.unread = true;
                SessionStatus::WaitingInput
            }
            Self::Finished(SessionTurnOutcome::Failed) => {
                session.unread = true;
                SessionStatus::Failed
            }
            Self::Finished(SessionTurnOutcome::Interrupted) => SessionStatus::Interrupted,
            Self::Other => session.status,
        };
    }
}
fn is_automatic_resume_event(event: &SessionEvent) -> bool {
    event
        .data
        .as_ref()
        .is_some_and(|data| data["autoResume"] == true && data["reason"] != "manualResume")
}

pub fn parse_status(value: &str) -> Option<SessionStatus> {
    match value {
        "starting" => Some(SessionStatus::Starting),
        "running" => Some(SessionStatus::Running),
        "waiting_approval" => Some(SessionStatus::WaitingApproval),
        "waiting_input" => Some(SessionStatus::WaitingInput),
        "completed" => Some(SessionStatus::Completed),
        "failed" => Some(SessionStatus::Failed),
        "interrupted" => Some(SessionStatus::Interrupted),
        "archived" => Some(SessionStatus::Archived),
        _ => None,
    }
}

fn project(session: &mut Session, event: &SessionEvent) {
    let previous_status = session.status;
    match event.kind {
        SessionEventKind::Status => {
            if let Some(turn_id) = event.data.as_ref().and_then(|data| data.get("turnId")) {
                session.turn_id = turn_id.as_str().map(str::to_owned);
            }
            if let Some(status) = event.status.as_deref().and_then(parse_status) {
                if !(previous_status == SessionStatus::Interrupted
                    && status == SessionStatus::WaitingInput
                    && session.turn_id.is_none())
                {
                    session.status = status;
                    if status == SessionStatus::Failed && previous_status != SessionStatus::Failed {
                        session.unread = true;
                    }
                    if !matches!(status, SessionStatus::WaitingApproval) {
                        session.pending_approval = None;
                    }
                    if !matches!(
                        status,
                        SessionStatus::Running | SessionStatus::WaitingApproval
                    ) {
                        session.turn_id = None;
                    }
                }
            }
        }
        SessionEventKind::ApprovalRequested => {
            if let Some(data) = event.data.clone() {
                if let Ok(request) = serde_json::from_value::<ApprovalRequest>(data) {
                    session.pending_approval = Some(Box::new(request));
                }
            }
        }
        SessionEventKind::ApprovalResolved => {
            let resolved_id = event
                .data
                .as_ref()
                .and_then(|data| data.get("approvalId"))
                .and_then(serde_json::Value::as_str);
            let remaining = event
                .data
                .as_ref()
                .and_then(|data| data.get("remaining"))
                .and_then(serde_json::Value::as_u64)
                .unwrap_or(0);
            if session
                .pending_approval
                .as_ref()
                .is_none_or(|pending| resolved_id.is_none_or(|id| pending.id == id))
            {
                if remaining == 0 {
                    session.pending_approval = None;
                    if session.status == SessionStatus::WaitingApproval {
                        session.status = SessionStatus::Running;
                    }
                }
            }
        }
        SessionEventKind::UserMessage => {
            // A background follow-up can start before the previous result is read.
            if !is_automatic_resume_event(event) {
                session.last_turn_at = Some(
                    session
                        .last_turn_at
                        .map_or(event.created_at, |previous| previous.max(event.created_at)),
                );
            }
            session.last_turn_outcome = None;
        }
        SessionEventKind::TurnStarted => {
            session.last_turn_outcome = None;
        }
        SessionEventKind::TurnCompleted => {
            let data = event.data.as_ref();
            crate::service::TurnEnd::classify(
                event.status.as_deref(),
                data.is_some_and(|data| data["superseded"] == true),
                data.is_some_and(|data| data["waitingQuestion"] == true),
            )
            .apply(session);
        }
        SessionEventKind::Error => {
            // Errors can be recoverable; the runtime will emit a status
            // event if the session actually failed.
            if previous_status == SessionStatus::Starting
                && session.turn_id.is_none()
                && session.pending_approval.is_none()
            {
                session.status = SessionStatus::WaitingInput;
            }
        }

        _ => {}
    }
}
