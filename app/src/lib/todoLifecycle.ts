import type { PendingAction, Routine, Session, Todo } from "../protocol";

export type TodoNextStep =
  | { kind: "approval"; title: string; sessionId?: string; actionId?: string }
  | { kind: "review"; title: string; actionId: string }
  | { kind: "attention"; reason: string | null; actionId?: string; sessionId?: string }
  | { kind: "running"; sessionId: string; label?: string; actionId?: string }
  | { kind: "prerequisite"; id: string; title?: string }
  | { kind: "followup"; at: string; timezone: string; prompt: string }
  | { kind: "unread"; sessionId: string }
  | { kind: "continue"; sessionId?: string; label?: string };

export type TodoAttention = "approval" | "review" | "attention";

export const todoStepLabel: Record<Exclude<TodoNextStep["kind"], "followup">, string> = {
  approval: "待审批",
  review: "待验收",
  attention: "待处理",
  running: "Agent 执行中",
  prerequisite: "前置 Todo",
  unread: "有新回复",
  continue: "等待下一步",
};

export function isChiefReviewActive(action: PendingAction): boolean {
  const status = action.chiefReview?.status;
  return action.action.kind === "todoComplete"
    && action.status === "pending"
    && (status === "pending" || status === "running");
}

// The row, the first decision card and the collaboration graph must agree.
function decisionOrder(action: PendingAction) {
  if (action.action.kind === "askUser") return 1;
  if (action.action.kind !== "todoComplete") return 0;
  return isChiefReviewActive(action) ? 3 : 2;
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
  const followups = new Map<string, Routine & { nextRunAt: string }>();
  const running = new Map<string, Session>();
  const unread = new Map<string, Session>();
  const latest = new Map<string, Session>();
  const recovery = new Map<string, Session>();
  for (const action of actions) {
    if (!action.todoId || action.status !== "pending") continue;
    const previous = requests.get(action.todoId);
    if (!previous || compareTodoRequests(action, previous) < 0) requests.set(action.todoId, action);
  }
  for (const routine of routines) {
    if (!routine.todoId || !routine.enabled || !routine.nextRunAt || !Number.isFinite(Date.parse(routine.nextRunAt))) continue;
    const previous = followups.get(routine.todoId);
    if (!previous || Date.parse(routine.nextRunAt) < Date.parse(previous.nextRunAt)) {
      followups.set(routine.todoId, { ...routine, nextRunAt: routine.nextRunAt });
    }
  }
  for (const session of sessions) {
    if (!session.todoId || session.status === "archived") continue;
    keepLatest(latest, session.todoId, session);
    const todo = byId.get(session.todoId);
    if (todo?.status === "needs_me" && matchesRecoverySession(todo.needsMeReason, session)) {
      keepLatest(recovery, todo.id, session);
    }
    if (session.status === "starting" || session.status === "running") {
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
    if (runtime?.pendingApproval) {
      steps.set(todo.id, { kind: "approval", title: runtime.pendingApproval.title, sessionId: runtime.id });
    } else if (todo.status === "done" || todo.status === "archived") {
      continue;
    } else if (request && !isChiefReviewActive(request)) {
      if (request.action.kind === "askUser") {
        steps.set(todo.id, { kind: "attention", reason: request.detail?.trim() || request.title, actionId: request.id });
      } else {
        const kind = request.action.kind === "todoComplete" ? "review" : "approval";
        steps.set(todo.id, { kind, title: request.title, actionId: request.id });
      }
    } else if (todo.status === "needs_me" || todo.status === "blocked") {
      const target = recovery.get(todo.id) ?? executing;
      steps.set(todo.id, { kind: "attention", reason: todo.needsMeReason, ...(target ? { sessionId: target.id } : {}) });
    } else if (request) {
      steps.set(todo.id, {
        kind: "running",
        actionId: request.id,
        sessionId: request.sessionId,
        label: request.chiefReview?.status === "pending" ? "等待总管初审" : "总管初审中",
      });
    } else if (executing) {
      const label = runningLabel?.(executing) ?? (executing.status === "starting" ? "正在启动 Agent…" : undefined);
      steps.set(todo.id, { kind: "running", sessionId: executing.id, ...(label ? { label } : {}) });
    } else if (prerequisite) {
      // A scheduled wake-up cannot start another turn until the prerequisite is complete.
      steps.set(todo.id, { kind: "prerequisite", id: prerequisite, title: byId.get(prerequisite)?.title });
    } else if (scheduled) {
      steps.set(todo.id, { kind: "followup", at: scheduled.nextRunAt, timezone: scheduled.timezone, prompt: scheduled.prompt });
    } else if (unreadSession) {
      steps.set(todo.id, { kind: "unread", sessionId: unreadSession.id });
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
