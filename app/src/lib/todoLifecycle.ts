import type { PendingAction, Routine, Session, Todo } from "../protocol";

export type TodoNextStep =
  | { kind: "approval"; title: string; sessionId?: string; actionId?: string }
  | { kind: "review"; title: string; actionId: string }
  | { kind: "attention"; reason: string | null; actionId?: string }
  | { kind: "running"; sessionId: string; label?: string }
  | { kind: "followup"; at: string; timezone: string; prompt: string }
  | { kind: "unread"; sessionId: string }
  | { kind: "continue" };

export type TodoAttention = "approval" | "review" | "attention";

export const todoStepLabel: Record<Exclude<TodoNextStep["kind"], "followup">, string> = {
  approval: "待审批",
  review: "待验收",
  attention: "待处理",
  running: "Agent 执行中",
  unread: "有新回复",
  continue: "等待下一步",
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
  const followups = new Map<string, Routine & { nextRunAt: string }>();
  const running = new Map<string, Session>();
  const unread = new Map<string, Session>();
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
    if (!routine.todoId || !routine.enabled || !routine.nextRunAt) continue;
    const previous = followups.get(routine.todoId);
    if (!previous || Date.parse(routine.nextRunAt) < Date.parse(previous.nextRunAt)) {
      followups.set(routine.todoId, { ...routine, nextRunAt: routine.nextRunAt });
    }
  }
  for (const session of sessions) {
    if (!session.todoId) continue;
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
    if (runtime?.pendingApproval) {
      steps.set(todo.id, { kind: "approval", title: runtime.pendingApproval.title, sessionId: runtime.id });
    } else if (todo.status === "done" || todo.status === "archived") {
      continue;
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
      const label = runningLabel?.(executing);
      steps.set(todo.id, { kind: "running", sessionId: executing.id, ...(label ? { label } : {}) });
    } else if (scheduled) {
      steps.set(todo.id, { kind: "followup", at: scheduled.nextRunAt, timezone: scheduled.timezone, prompt: scheduled.prompt });
    } else if (unreadSession) {
      steps.set(todo.id, { kind: "unread", sessionId: unreadSession.id });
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
