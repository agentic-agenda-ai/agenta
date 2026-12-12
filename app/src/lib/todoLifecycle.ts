import type { PendingAction, Routine, Session, SessionTurnOutcome, Todo } from "../protocol";

type ScheduledRoutine = Routine & { nextRunAt: string };
type FollowupTodo = Pick<Todo, "id" | "status" | "completedAt">;

export type TodoNextStep =
  | { kind: "approval"; title: string; sessionId?: string; actionId?: string }
  | { kind: "review"; title: string; actionId: string }
  | { kind: "attention"; reason: string | null; actionId?: string }
  | { kind: "running"; sessionId: string; label?: string }
  | { kind: "followup"; at: string; timezone: string; prompt: string }
  | { kind: "unread"; sessionId: string }
  | { kind: SessionTurnOutcome; sessionId: string }
  | { kind: "continue" };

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
  unread: "有新回复",
  continue: "等待下一步",
  ...turnOutcomeLabel,
};

export function isChiefReviewActive(action: PendingAction): boolean {
  const status = action.chiefReview?.status;
  return action.action.kind === "todoComplete"
    && action.status === "pending"
    && (status === "pending" || status === "running");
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
  return routine.enabled && Boolean(routine.nextRunAt) && matchesTodoFollowupTarget(todo, routine);
}

export function todoSessionFollowups(
  todo: FollowupTodo,
  sessions: readonly Session[],
  routines: readonly Routine[],
): Map<string, string> {
  const followups = new Map<string, string>();
  if (todo.status === "archived") return followups;

  const candidates = sessions.filter((session) =>
    session.todoId === todo.id && session.status !== "archived" && session.status !== "completed");
  const sessionsById = new Map(candidates.map((session) => [session.id, session]));
  // For an unbound timer the scheduler selects a session at dispatch time.
  const onlyCandidate = candidates.length === 1 ? candidates[0] : undefined;
  for (const routine of routines) {
    if (!isScheduledTodoFollowup(todo, routine)) continue;
    const target = routine.originSessionId ? sessionsById.get(routine.originSessionId) : onlyCandidate;
    if (!target || target.pendingApproval) continue;
    if (target.status !== "waiting_input" && !(routine.originSessionId && target.status === "interrupted")) continue;
    const previous = followups.get(target.id);
    if (!previous || Date.parse(routine.nextRunAt) < Date.parse(previous)) {
      followups.set(target.id, routine.nextRunAt);
    }
  }
  return followups;
}

function runningTodoStep(session: Session, label?: string): TodoNextStep {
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
  const approvals = new Map<string, PendingAction>();
  const reviews = new Map<string, PendingAction>();
  const chiefReviews = new Map<string, PendingAction>();
  const questions = new Map<string, PendingAction>();
  const followups = new Map<string, ScheduledRoutine>();
  const running = new Map<string, Session>();
  const unread = new Map<string, Session>();
  const primary = new Map<string, Session>();
  const todosById = new Map(todos.map((todo) => [todo.id, todo]));
  for (const action of actions) {
    if (!action.todoId || action.status !== "pending") continue;
    if (isChiefReviewActive(action)) {
      const previous = chiefReviews.get(action.todoId);
      if (!previous || Date.parse(action.createdAt) < Date.parse(previous.createdAt)) {
        chiefReviews.set(action.todoId, action);
      }
      continue;
    }
    const target = action.action.kind === "askUser" ? questions : action.action.kind === "todoComplete" ? reviews : approvals;
    const previous = target.get(action.todoId);
    if (!previous || Date.parse(action.createdAt) < Date.parse(previous.createdAt)) {
      target.set(action.todoId, action);
    }
  }
  for (const routine of routines) {
    const todo = routine.todoId ? todosById.get(routine.todoId) : undefined;
    if (!todo || !isScheduledTodoFollowup(todo, routine)) continue;
    const previous = followups.get(todo.id);
    if (!previous || Date.parse(routine.nextRunAt) < Date.parse(previous.nextRunAt)) {
      followups.set(todo.id, routine);
    }
  }
  for (const session of sessions) {
    if (!session.todoId || session.status === "archived") continue;
    const first = primary.get(session.todoId);
    // Match the Todo's default conversation. A result in a side conversation
    // shouldn't hide an interruption in the main one.
    if (!first || session.createdAt < first.createdAt ||
      (session.createdAt === first.createdAt && session.id.localeCompare(first.id) < 0)) {
      primary.set(session.todoId, session);
    }
    if (session.status === "starting" || session.status === "running") {
      const previous = running.get(session.todoId);
      if (!previous || Date.parse(session.updatedAt) > Date.parse(previous.updatedAt)) {
        running.set(session.todoId, session);
      }
    } else if (session.unread && (session.status === "waiting_input" || session.status === "completed")) {
      const previous = unread.get(session.todoId);
      if (!previous || Date.parse(session.updatedAt) > Date.parse(previous.updatedAt)) {
        unread.set(session.todoId, session);
      }
    }
  }

  const steps = new Map<string, TodoNextStep>();
  for (const todo of todos) {
    const runtime = runtimeApprovals.get(todo.id);
    const approval = approvals.get(todo.id);
    const review = reviews.get(todo.id);
    const chiefReview = chiefReviews.get(todo.id);
    const question = questions.get(todo.id);
    const executing = running.get(todo.id);
    const scheduled = followups.get(todo.id);
    const unreadSession = unread.get(todo.id);
    const mainSession = primary.get(todo.id);
    const outcome = mainSession && sessionTurnOutcome(mainSession);
    const outcomeStep = mainSession && outcome ? { kind: outcome, sessionId: mainSession.id } : undefined;
    if (runtime?.pendingApproval) {
      steps.set(todo.id, { kind: "approval", title: runtime.pendingApproval.title, sessionId: runtime.id });
    } else if (todo.status === "archived") {
      continue;
    } else if (todo.status === "done") {
      // Conversation activity can continue after the delivery was accepted.
      if (executing) steps.set(todo.id, runningTodoStep(executing, runningLabel?.(executing)));
      else if (scheduled) steps.set(todo.id, followupTodoStep(scheduled));
      else if (outcomeStep && mainSession?.lastEventAt &&
        Date.parse(mainSession.lastEventAt) > Date.parse(todo.completedAt ?? todo.updatedAt)) {
        steps.set(todo.id, outcomeStep);
      }
    } else if (approval) {
      steps.set(todo.id, { kind: "approval", title: approval.title, actionId: approval.id });
    } else if (question) {
      steps.set(todo.id, { kind: "attention", reason: question.detail, actionId: question.id });
    } else if (review) {
      steps.set(todo.id, { kind: "review", title: review.title, actionId: review.id });
    } else if (todo.status === "needs_me" || todo.status === "blocked") {
      steps.set(todo.id, { kind: "attention", reason: todo.needsMeReason });
    } else if (chiefReview) {
      const reviewerName = chiefReview.chiefReview?.agentName || "总管";
      steps.set(todo.id, {
        kind: "running",
        sessionId: chiefReview.sessionId,
        label: `${reviewerName}初审中`,
      });
    } else if (executing) {
      steps.set(todo.id, runningTodoStep(executing, runningLabel?.(executing)));
    } else if (scheduled) {
      steps.set(todo.id, followupTodoStep(scheduled));
    } else if (outcomeStep && outcome !== "completed") {
      steps.set(todo.id, outcomeStep);
    } else if (unreadSession) {
      steps.set(todo.id, { kind: "unread", sessionId: unreadSession.id });
    } else if (outcomeStep) {
      steps.set(todo.id, outcomeStep);
    } else if (todo.status === "in_progress") {
      steps.set(todo.id, { kind: "continue" });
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
