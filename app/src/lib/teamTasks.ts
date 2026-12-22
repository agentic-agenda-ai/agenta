import type { Group, MemberAssignment, PendingAction, Session, SessionEvent, Todo } from "../protocol";
import { findPendingQuestion, isActionableBlockingQuestion, isBlockingQuestion } from "../components/conversation-composer-state";
import { runtimeCapabilities, usesNativeBlockingQuestions } from "./runtimeCapabilities";

export type DelegationProvenance = {
  sourceAgentId: string;
  targetAgentId: string;
  sourceSessionId?: string;
  targetSessionId?: string;
  inferred?: true;
};

export function isDelegation(todo: Todo) {
  return Boolean(todo.parentId && todo.source?.kind === "agent" &&
    todo.source.externalId === todo.parentId && todo.source.label.startsWith("委派自"));
}

export function recordedDelegation(child: Todo): DelegationProvenance | undefined {
  if (!isDelegation(child) || !child.source?.detail) return;
  try {
    const { sourceAgentId, sourceSessionId, targetAgentId, targetSessionId } = JSON.parse(child.source.detail);
    if (typeof sourceAgentId !== "string" || !sourceAgentId.trim() ||
        typeof sourceSessionId !== "string" || !sourceSessionId.trim() ||
        typeof targetAgentId !== "string" || !targetAgentId.trim() || sourceAgentId === targetAgentId) return;
    return { sourceAgentId, sourceSessionId, targetAgentId,
      targetSessionId: typeof targetSessionId === "string" && targetSessionId.trim() ? targetSessionId : undefined };
  } catch {
    return;
  }
}

export function delegationOrigin(child: Todo, parent: Todo, sessions: readonly Session[]) {
  const origin = recordedDelegation(child);
  if (!origin || child.parentId !== parent.id || child.groupId !== parent.groupId) return;
  return sessions.find((s) => s.id === origin.sourceSessionId && s.todoId === parent.id &&
    s.groupId === parent.groupId && s.agentId === origin.sourceAgentId && s.status !== "archived");
}

export function canDelegate(todo: Todo, group?: Group, session?: Session): session is Session {
  return Boolean(group && session && !session.assignment && !todo.parentId && todo.groupId === group.id &&
    (!todo.assigneeAgentId || todo.assigneeAgentId === group.leadAgentId) &&
    session.groupId === group.id && session.agentId === group.leadAgentId && session.todoId === todo.id &&
    session.status !== "archived" && session.status !== "completed" && todo.status !== "done" && todo.status !== "archived");
}

export const workStates = ["question", "approval", "failed", "interrupted", "running", "replied", "idle", "adopted", "cancelled"] as const;
export type WorkState = typeof workStates[number];

export function isAssignmentOpen(work?: Pick<MemberAssignment, "acceptedAt" | "cancelledAt"> | null): boolean {
  return Boolean(work && !work.acceptedAt && !work.cancelledAt);
}

export function isAssignmentClosed(work?: Pick<MemberAssignment, "acceptedAt" | "cancelledAt"> | null) {
  return Boolean(work && (work.acceptedAt || work.cancelledAt));
}

function runtimeRequest(session: Session) {
  const request = session.pendingApproval;
  if (request?.sessionId === session.id) return request;
}

function requestPriority(request: PendingAction) {
  if (request.action.kind !== "askUser") return 0;
  return Date.parse(request.questionWaitUntil ?? "") > Date.now() ? 1 : 2;
}

export function assignmentState(session: Session, request?: PendingAction): WorkState {
  if (session.assignment?.acceptedAt) return "adopted";
  // Adoption receipts remain authoritative; a cancelled assignment keeps its
  // terminal state for audit without looking like open work.
  if (session.assignment?.cancelledAt) return "cancelled";
  const runtime = runtimeRequest(session);
  if (runtime) return runtime.kind === "user_input" ? "question" : "approval";
  if (session.status === "waiting_approval") return "approval";
  const running = session.status === "starting" || session.status === "running";
  if (request?.status === "pending" && request.sessionId === session.id && request.todoId === session.todoId) {
    const priority = requestPriority(request);
    if (priority === 0) return "approval";
    // An asynchronous question leaves the current turn free to continue.
    if (!running || priority === 1) return "question";
  }
  if (running) return "running";
  const outcome = session.status === "waiting_input" ? session.lastTurnOutcome : session.status;
  if (outcome === "failed" || outcome === "interrupted") return outcome;
  return outcome === "completed" || session.unread ? "replied" : "idle";
}

function latestTimestamp(...values: (string | null | undefined)[]): string | undefined {
  let latest: string | undefined;
  let millis = -Infinity;
  let fraction = "";
  for (const value of values) {
    if (!value) continue;
    const parts = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):\d{2}:\d{2}(?:\.(\d+))?(?:Z|[+-]\d{2}:\d{2})$/.exec(value);
    const parsed = Date.parse(value);
    if (!parts || !Number.isFinite(parsed) || new Date(`${parts[1]}T00:00:00Z`).toISOString().slice(0, 10) !== parts[1]) continue;
    // Date.parse truncates fractional seconds to milliseconds.
    const remainder = (parts[2] ?? "").slice(3).replace(/0+$/, "");
    if (parsed > millis || (parsed === millis && remainder > fraction)) {
      latest = value;
      millis = parsed;
      fraction = remainder;
    }
  }
  return latest;
}

export function assignmentLastActivityAt(session: Session, actions?: readonly PendingAction[]): string | undefined {
  const work = session.assignment;
  let latest = latestTimestamp(session.lastEventAt, work?.progress?.reportedAt, work?.acceptedAt, work?.cancelledAt,
    runtimeRequest(session)?.createdAt);
  for (const action of actions ?? []) {
    if (action.sessionId !== session.id || action.todoId !== session.todoId) continue;
    latest = latestTimestamp(latest, action.createdAt, action.resolvedAt);
  }
  return latest;
}

function assignmentNativeQuestion(session: Session, events: readonly SessionEvent[]): SessionEvent | undefined {
  if (!usesNativeBlockingQuestions(runtimeCapabilities(session.runtime))) return;
  if (session.status !== "starting" && session.status !== "running") {
    const question = findPendingQuestion(events, session);
    return question && isActionableBlockingQuestion(question, session) ? question : undefined;
  }
  let turnId = session.turnId;
  let first = 0;
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event.sessionId !== session.id || event.kind !== "turn_started") continue;
    const startedTurnId = (event.data as { turn?: { id?: unknown } } | null)?.turn?.id;
    if (typeof startedTurnId === "string") {
      if (turnId && turnId !== startedTurnId) return;
      turnId = startedTurnId;
    }
    // Older requests may lack a turn ID. Honor the observed start even for those requests.
    first = index + 1;
    break;
  }
  // A newer non-blocking request must not hide an earlier blocking request.
  const currentEvents = events.slice(first).filter((event) => event.kind !== "question_requested" || isBlockingQuestion(event));
  return findPendingQuestion(currentEvents, { id: session.id, turnId });
}

export function teamAssignments(
  todo: Todo,
  sessions: readonly Session[],
  actions: readonly PendingAction[],
  followups?: ReadonlyMap<string, string>,
  eventsBySession?: Readonly<Record<string, readonly SessionEvent[]>>,
) {
  const requests = new Map<string, PendingAction>();
  const actionsBySession = new Map<string, PendingAction[]>();
  for (const action of actions) {
    if (action.todoId !== todo.id) continue;
    const sessionActions = actionsBySession.get(action.sessionId);
    if (sessionActions) sessionActions.push(action);
    else actionsBySession.set(action.sessionId, [action]);
    const previous = requests.get(action.sessionId);
    if (action.status === "pending" && (!previous || requestPriority(action) < requestPriority(previous))) {
      requests.set(action.sessionId, action);
    }
  }
  return sessions.flatMap((session) => {
    const work = session.assignment;
    if (!work || session.todoId !== todo.id || session.groupId !== todo.groupId || session.status === "archived") return [];
    const request = requests.get(session.id);
    const currentState = assignmentState(session, request);
    const events = eventsBySession?.[session.id];
    const nativeQuestion = events?.length && isAssignmentOpen(work) && currentState !== "approval" && currentState !== "failed"
      ? assignmentNativeQuestion(session, events) : undefined;
    const state = nativeQuestion ? "question" : currentState;
    const lastActivityAt = assignmentLastActivityAt(session, actionsBySession.get(session.id));
    const followupAt = state === "idle" || state === "replied" ? latestTimestamp(followups?.get(session.id)) : undefined;
    return [{ session, work, state, request, ...(nativeQuestion && { nativeQuestion }),
      ...(lastActivityAt && { lastActivityAt }), ...(followupAt && { followupAt }) }];
  }).sort((a, b) => workStates.indexOf(a.state) - workStates.indexOf(b.state)
    || b.session.createdAt.localeCompare(a.session.createdAt) || a.session.id.localeCompare(b.session.id));
}

export function assignmentOrigin(session: Session | undefined, sessions: readonly Session[]) {
  const work = session?.assignment;
  if (!work || !session?.todoId) return;
  return sessions.find((s) => s.id === work.sourceSessionId && s.agentId === work.sourceAgentId &&
    s.todoId === session.todoId && s.groupId === session.groupId && !s.assignment && s.status !== "archived");
}
