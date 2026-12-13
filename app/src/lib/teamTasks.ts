import type { Group, PendingAction, Session, Todo } from "../protocol";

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
    session.groupId === group.id && session.agentId === group.leadAgentId && session.todoId === todo.id &&
    session.status !== "archived" && session.status !== "completed" && todo.status !== "done" && todo.status !== "archived");
}

export const workStates = ["question", "approval", "failed", "interrupted", "running", "replied", "idle", "adopted"] as const;
export type WorkState = typeof workStates[number];

export function assignmentState(session: Session, request?: PendingAction): WorkState {
  if (session.assignment?.acceptedAt) return "adopted";
  if (session.pendingApproval || session.status === "waiting_approval") return "approval";
  if (request) return request.action.kind === "askUser" ? "question" : "approval";
  if (session.status === "starting" || session.status === "running") return "running";
  const outcome = session.status === "waiting_input" ? session.lastTurnOutcome : session.status;
  if (outcome === "failed" || outcome === "interrupted") return outcome;
  return outcome === "completed" || session.unread ? "replied" : "idle";
}

export function teamAssignments(todo: Todo, sessions: readonly Session[], pending: readonly PendingAction[]) {
  const requests = new Map(pending.filter((p) => p.todoId === todo.id && p.status === "pending")
    .map((p) => [p.sessionId, p]));
  return sessions.flatMap((session) => {
    const work = session.assignment;
    if (!work || session.todoId !== todo.id || session.groupId !== todo.groupId || session.status === "archived") return [];
    const request = requests.get(session.id);
    const state = assignmentState(session, request);
    return [{ session, work, state, request }];
  }).sort((a, b) => workStates.indexOf(a.state) - workStates.indexOf(b.state)
    || b.session.createdAt.localeCompare(a.session.createdAt) || a.session.id.localeCompare(b.session.id));
}

export function assignmentOrigin(session: Session | undefined, sessions: readonly Session[]) {
  const work = session?.assignment;
  if (!work || !session?.todoId) return;
  return sessions.find((s) => s.id === work.sourceSessionId && s.agentId === work.sourceAgentId &&
    s.todoId === session.todoId && s.groupId === session.groupId && !s.assignment && s.status !== "archived");
}
