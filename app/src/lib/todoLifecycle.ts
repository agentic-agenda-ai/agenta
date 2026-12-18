import type { PendingAction, Routine, Session, SessionTurnOutcome, Todo } from "../protocol";

type ScheduledRoutine = Routine & { nextRunAt: string };
type FollowupTodo = Pick<Todo, "id" | "status" | "completedAt">;

function isClosedAssignment(session: Session) {
  return Boolean(session.assignment && (session.assignment.acceptedAt || session.assignment.cancelledAt));
}

export type TodoNextStep =
  | { kind: "approval"; title: string; sessionId?: string; actionId?: string; runningSessionId?: string }
  | { kind: "review"; title: string; actionId: string; runningSessionId?: string }
  | { kind: "attention"; reason: string | null; actionId?: string; sessionId?: string; runningSessionId?: string }
  | { kind: "running"; sessionId: string; label?: string; actionId?: string; queued?: boolean }
  | { kind: "prerequisite"; id: string; title?: string }
  | { kind: "followup"; at: string; timezone: string; prompt: string }
  | { kind: "unread"; sessionId: string }
  | { kind: SessionTurnOutcome; sessionId: string }
  | { kind: "continue"; sessionId?: string; label?: string };

export type TodoAttention = "approval" | "review" | "attention";
export type TodoUnreadResult = "completion" | "reply" | "delegation";

export const turnOutcomeLabel: Record<SessionTurnOutcome, string> = {
  completed: "本轮已完成",
  interrupted: "已打断",
  failed: "执行失败",
};

export function sessionTurnOutcome(session: Session): SessionTurnOutcome | undefined {
  const status = session.status;
  if (status === "completed" || status === "interrupted" || status === "failed") return status;
  if (status === "waiting_input") return session.lastTurnOutcome ?? undefined;
}

export function isTurnOutcome(kind: TodoNextStep["kind"] | undefined): kind is SessionTurnOutcome {
  return kind === "completed" || kind === "interrupted" || kind === "failed";
}

export const todoStepLabel: Record<Exclude<TodoNextStep["kind"], "followup">, string> = {
  approval: "待审批",
  review: "待验收",
  attention: "待处理",
  running: "Agent 执行中",
  prerequisite: "前置 Todo",
  unread: "有新回复",
  continue: "等待下一步",
  ...turnOutcomeLabel,
};

export function isChiefReviewQueued(action: PendingAction): boolean {
  return action.action.kind === "todoComplete"
    && action.status === "pending"
    && action.chiefReview?.status === "pending";
}

export function isChiefReviewRunning(action: PendingAction): boolean {
  return action.action.kind === "todoComplete"
    && action.status === "pending"
    && action.chiefReview?.status === "running";
}

export function isChiefReviewActive(action: PendingAction): boolean {
  return isChiefReviewQueued(action) || isChiefReviewRunning(action);
}

// The row, the first decision card and the collaboration graph must agree.
function decisionOrder(action: PendingAction) {
  if (action.action.kind === "askUser") return 1;
  if (action.action.kind !== "todoComplete") return 0;
  if (isChiefReviewRunning(action)) return 3;
  if (isChiefReviewQueued(action)) return 4;
  return 2;
}

export function compareTodoRequests(a: PendingAction, b: PendingAction) {
  return decisionOrder(a) - decisionOrder(b) || Date.parse(a.createdAt) - Date.parse(b.createdAt)
    || a.id.localeCompare(b.id);
}

export function isRestartAttention(reason: string | null) {
  return reason === "后台服务已重启，会话已中断，发消息可继续" ||
    reason === "agentad 重启，会话已中断，需要继续";
}

function matchesRecoverySession(reason: string | null, session: Session) {
  if (isRestartAttention(reason)) return session.status === "interrupted" || session.status === "failed";
  return reason === "会话失败，需要处理" && session.status === "failed";
}

function keepLatest(index: Map<string, Session>, todoId: string, session: Session) {
  const previous = index.get(todoId);
  if (!previous || Date.parse(session.updatedAt) > Date.parse(previous.updatedAt)) index.set(todoId, session);
}

export function todoAttention(step: TodoNextStep | undefined): TodoAttention | undefined {
  if (step?.kind === "approval" || step?.kind === "review" || step?.kind === "attention") return step.kind;
}

export function todoDueByEndOfDay(todo: Pick<Todo, "status" | "dueAt">, now = new Date()): boolean {
  if (!todo.dueAt || todo.status === "done" || todo.status === "archived") return false;
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  return Date.parse(todo.dueAt) < tomorrow.getTime();
}

export function matchesTodoFollowupTarget(todo: FollowupTodo, routine: Routine): boolean {
  if (routine.todoId !== todo.id || todo.status === "archived") return false;
  if (todo.status !== "done") return true;
  if (routine.cadence !== "once" || !routine.originSessionId) return false;

  const scheduledAt = Date.parse(routine.scheduledWhileCompletedAt ?? "");
  return Number.isFinite(scheduledAt) && (!todo.completedAt || scheduledAt >= Date.parse(todo.completedAt));
}

export function isScheduledTodoFollowup(todo: FollowupTodo, routine: Routine): routine is ScheduledRoutine {
  return routine.enabled && Number.isFinite(Date.parse(routine.nextRunAt ?? "")) && matchesTodoFollowupTarget(todo, routine);
}

export interface ActiveSessionFollowup {
  id: string;
  nextRunAt: string;
  prompt: string;
  cadence: Routine["cadence"];
  canCancel: boolean;
}

export function todoSessionFollowupDetails(
  todo: FollowupTodo,
  sessions: readonly Session[],
  routines: readonly Routine[],
): Map<string, ActiveSessionFollowup> {
  const followups = new Map<string, ActiveSessionFollowup>();
  if (todo.status === "archived") return followups;

  const candidates = sessions.filter((session) =>
    session.todoId === todo.id && !isClosedAssignment(session) && session.status !== "archived" && session.status !== "completed");
  const sessionsById = new Map(candidates.map((session) => [session.id, session]));
  // For an unbound timer the scheduler selects a session at dispatch time.
  const primary = candidates.filter((s) => !s.assignment);
  const onlyCandidate = primary.length === 1 ? primary[0] : undefined;
  for (const routine of routines) {
    if (!isScheduledTodoFollowup(todo, routine)) continue;
    const target = routine.originSessionId ? sessionsById.get(routine.originSessionId) : onlyCandidate;
    if (!target || target.pendingApproval) continue;
    if (target.status !== "waiting_input" && !(routine.originSessionId && target.status === "interrupted")) continue;
    const previous = followups.get(target.id);
    if (!previous || Date.parse(routine.nextRunAt) < Date.parse(previous.nextRunAt)) {
      followups.set(target.id, {
        id: routine.id,
        nextRunAt: routine.nextRunAt,
        prompt: routine.prompt,
        cadence: routine.cadence,
        canCancel: Boolean(routine.originSessionId),
      });
    }
  }
  return followups;
}

function keepEarliestSessionFollowup(
  followups: Map<string, ActiveSessionFollowup>,
  sessionId: string,
  candidate: ActiveSessionFollowup,
) {
  const previous = followups.get(sessionId);
  if (!previous || Date.parse(candidate.nextRunAt) < Date.parse(previous.nextRunAt)) {
    followups.set(sessionId, candidate);
  }
}

export function todoSessionFollowups(
  todo: FollowupTodo,
  sessions: readonly Session[],
  routines: readonly Routine[],
): Map<string, string> {
  const details = todoSessionFollowupDetails(todo, sessions, routines);
  return new Map([...details.entries()].map(([id, detail]) => [id, detail.nextRunAt]));
}

export function conversationSessionFollowups(
  todos: readonly FollowupTodo[],
  sessions: readonly Session[],
  routines: readonly Routine[],
): Map<string, ActiveSessionFollowup> {
  const followups = new Map<string, ActiveSessionFollowup>();
  if (!routines.length) return followups;
  for (const todo of todos) {
    if (todo.status === "archived") continue;
    for (const [sessionId, detail] of todoSessionFollowupDetails(todo, sessions, routines)) {
      keepEarliestSessionFollowup(followups, sessionId, detail);
    }
  }
  const sessionsById = new Map(sessions.map((session) => [session.id, session]));
  for (const routine of routines) {
    if (!routine.enabled || !routine.originSessionId || routine.todoId) continue;
    if (!routine.nextRunAt || !Number.isFinite(Date.parse(routine.nextRunAt))) continue;
    const target = sessionsById.get(routine.originSessionId);
    if (!target || target.pendingApproval || target.status === "archived" || target.status === "completed") continue;
    if (target.status !== "waiting_input" && target.status !== "interrupted") continue;
    keepEarliestSessionFollowup(followups, target.id, {
      id: routine.id,
      nextRunAt: routine.nextRunAt,
      prompt: routine.prompt,
      cadence: routine.cadence,
      canCancel: true,
    });
  }
  return followups;
}

function runningTodoStep(session: Session, label?: string): TodoNextStep {
  if (!label && session.status === "starting") label = "正在启动 Agent…";
  return { kind: "running", sessionId: session.id, ...(label ? { label } : {}) };
}

function followupTodoStep(routine: ScheduledRoutine): TodoNextStep {
  return { kind: "followup", at: routine.nextRunAt, timezone: routine.timezone, prompt: routine.prompt };
}

export function todoNextSteps(
  todos: Todo[],
  sessions: Session[],
  runtimeApprovals: ReadonlyMap<string, Session>,
  actions: PendingAction[],
  routines: Routine[],
  runningLabel?: (session: Session) => string | undefined,
): Map<string, TodoNextStep> {
  const byId = new Map(todos.map((todo) => [todo.id, todo]));
  const requests = new Map<string, PendingAction>();
  const followups = new Map<string, ScheduledRoutine>();
  const running = new Map<string, Session>();
  const unread = new Map<string, Session>();
  const latest = new Map<string, Session>();
  const recovery = new Map<string, Session>();
  const primary = new Map<string, Session>();
  // Closure and its side effects arrive in separate broadcasts.
  const closed = new Set(sessions.filter(isClosedAssignment).map(s => s.id));
  for (const action of actions) {
    if (!action.todoId || action.status !== "pending" || closed.has(action.sessionId)) continue;
    const previous = requests.get(action.todoId);
    if (!previous || compareTodoRequests(action, previous) < 0) requests.set(action.todoId, action);
  }
  for (const routine of routines) {
    const todo = routine.todoId ? byId.get(routine.todoId) : undefined;
    if (!todo || (routine.originSessionId && closed.has(routine.originSessionId)) || !isScheduledTodoFollowup(todo, routine)) continue;
    const previous = followups.get(todo.id);
    if (!previous || Date.parse(routine.nextRunAt) < Date.parse(previous.nextRunAt)) {
      followups.set(todo.id, routine);
    }
  }
  for (const session of sessions) {
    if (!session.todoId || session.status === "archived" || isClosedAssignment(session)) continue;
    const first = primary.get(session.todoId);
    // Match the Todo's default conversation. A result in a side conversation
    // shouldn't hide an interruption in the main one.
    if (!session.assignment && (!first || session.createdAt < first.createdAt ||
      (session.createdAt === first.createdAt && session.id.localeCompare(first.id) < 0))) {
      primary.set(session.todoId, session);
    }
    keepLatest(latest, session.todoId, session);
    const todo = byId.get(session.todoId);
    if (todo?.status === "needs_me" && matchesRecoverySession(todo.needsMeReason, session)) {
      keepLatest(recovery, todo.id, session);
    }
    if (!session.pendingApproval && (session.status === "starting" || session.status === "running")) {
      keepLatest(running, session.todoId, session);
    } else if (session.unread && (session.status === "waiting_input" || session.status === "completed")) {
      keepLatest(unread, session.todoId, session);
    }
  }

  const steps = new Map<string, TodoNextStep>();
  for (const todo of todos) {
    const runtime = runtimeApprovals.get(todo.id);
    const request = requests.get(todo.id);
    const prerequisite = todo.prerequisiteIds?.find((id) => byId.get(id)?.status !== "done");
    const executing = running.get(todo.id);
    const scheduled = followups.get(todo.id);
    const unreadSession = unread.get(todo.id);
    const mainSession = primary.get(todo.id);
    const outcome = mainSession && sessionTurnOutcome(mainSession);
    const outcomeStep = mainSession && outcome ? { kind: outcome, sessionId: mainSession.id } : undefined;
    if (runtime?.pendingApproval && !closed.has(runtime.id)) {
      steps.set(todo.id, {
        kind: "approval",
        title: runtime.pendingApproval.title,
        sessionId: runtime.id,
        ...(executing ? { runningSessionId: executing.id } : {}),
      });
    } else if (todo.status === "archived") {
      continue;
    } else if (todo.status === "done") {
      // Conversation activity can continue after the delivery was accepted,
      // while routine completed turns stay quiet under Done.
      if (executing) steps.set(todo.id, runningTodoStep(executing, runningLabel?.(executing)));
      else if (scheduled) steps.set(todo.id, followupTodoStep(scheduled));
      else if (outcomeStep && outcome !== "completed" && mainSession?.lastEventAt &&
        Date.parse(mainSession.lastEventAt) > Date.parse(todo.completedAt ?? todo.updatedAt)) {
        steps.set(todo.id, outcomeStep);
      }
    } else if (request && !isChiefReviewActive(request)) {
      if (request.action.kind === "askUser") {
        steps.set(todo.id, {
          kind: "attention",
          reason: request.detail?.trim() || request.title,
          actionId: request.id,
          ...(executing ? { runningSessionId: executing.id } : {}),
        });
      } else {
        const kind = request.action.kind === "todoComplete" ? "review" : "approval";
        steps.set(todo.id, {
          kind,
          title: request.title,
          actionId: request.id,
          ...(executing ? { runningSessionId: executing.id } : {}),
        });
      }
    } else if (todo.status === "needs_me" || todo.status === "blocked") {
      const target = recovery.get(todo.id) ?? executing;
      steps.set(todo.id, {
        kind: "attention",
        reason: todo.needsMeReason,
        ...(target ? { sessionId: target.id } : {}),
        ...(executing ? { runningSessionId: executing.id } : {}),
      });
    } else if (request) {
      if (isChiefReviewQueued(request) && executing) {
        // A queued review must not mask a conversation that is actually running.
        steps.set(todo.id, runningTodoStep(executing, runningLabel?.(executing)));
      } else {
        const queued = isChiefReviewQueued(request);
        steps.set(todo.id, {
          kind: "running",
          actionId: request.id,
          sessionId: request.sessionId,
          label: queued ? "等待总管初审" : "总管初审中",
          ...(queued ? { queued: true } : {}),
        });
      }
    } else if (executing) {
      steps.set(todo.id, runningTodoStep(executing, runningLabel?.(executing)));
    } else if (prerequisite) {
      // A scheduled wake-up cannot start another turn until the prerequisite is complete.
      steps.set(todo.id, { kind: "prerequisite", id: prerequisite, title: byId.get(prerequisite)?.title });
    } else if (scheduled) {
      steps.set(todo.id, followupTodoStep(scheduled));
    } else if (outcomeStep && outcome !== "completed") {
      steps.set(todo.id, outcomeStep);
    } else if (unreadSession) {
      steps.set(todo.id, { kind: "unread", sessionId: unreadSession.id });
    } else if (outcomeStep) {
      steps.set(todo.id, outcomeStep);
    } else if (todo.status === "in_progress") {
      const last = latest.get(todo.id);
      const label = !last ? "还没有会话"
        : last.status === "interrupted" ? "会话已中断"
        : last.status === "failed" ? "执行失败"
        : last.status === "waiting_approval" ? "等待你的审批" : undefined;
      steps.set(todo.id, { kind: "continue", sessionId: last?.id, label });
    }
  }
  return steps;
}

/** Todos that already depend on this Todo, directly or indirectly. */
export function todoDependentIds(todoId: string, todos: Pick<Todo, "id" | "prerequisiteIds">[]): Set<string> {
  const dependents = new Map<string, string[]>();
  for (const todo of todos) {
    for (const id of todo.prerequisiteIds ?? []) {
      const children = dependents.get(id) ?? [];
      children.push(todo.id);
      dependents.set(id, children);
    }
  }
  const visited = new Set<string>();
  const queue = [todoId];
  for (const id of queue) {
    if (visited.has(id)) continue;
    visited.add(id);
    for (const child of dependents.get(id) ?? []) queue.push(child);
  }
  return visited;
}
