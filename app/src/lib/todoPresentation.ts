import type { Bootstrap, PendingAction, Session, Todo } from "../protocol";
import { sessionDisplayTime } from "./conversationRecovery";
import { dateTime, formatNeedsMeReason } from "./format";
import { t } from "./i18n";
import { agentNameForId, groupOptionLabel, sessionAgentState, sessionGroupName } from "./entityLifecycle";
import { isRestartAttention, todoStepLabel, type TodoNextStep } from "./todoLifecycle";
import { summarizeTodoTitle } from "./todos";

function followupTime(at: string, timezone: string) {
  try {
    return `${dateTime(at, timezone)} · ${timezone}`;
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return `${dateTime(at, "UTC")} · UTC`;
  }
}

export function todoStepInfo(step: TodoNextStep, todoId?: string, actions?: PendingAction[]) {
  switch (step.kind) {
    case "followup": {
      const time = followupTime(step.at, step.timezone);
      const due = Date.parse(step.at) <= Date.now();
      const label = due ? [t("定时跟进"), t("已到期"), time].join(" · ") : t("下次跟进 · {0}", time);
      return { label, hint: step.prompt, due };
    }
    case "attention":
      return {
        label: t(step.actionId ? "待回答" : todoStepLabel.attention),
        hint: isRestartAttention(step.reason) ? t("Agenta 重启时，上轮执行中断")
          : formatNeedsMeReason(step.reason, actions, todoId),
      };
    case "approval":
    case "review":
      return { label: t(todoStepLabel[step.kind]), hint: step.title };
    case "prerequisite":
      return {
        label: t(todoStepLabel.prerequisite),
        hint: step.title ? t("等待前置 Todo 完成：{0}", summarizeTodoTitle(step.title))
          : t("前置 Todo 不可用，无法确认已完成"),
      };
    case "running":
    case "continue":
      return { label: t(step.label ?? todoStepLabel[step.kind]) };
    case "completed":
    case "interrupted":
    case "failed":
    case "unread":
      return { label: t(todoStepLabel[step.kind]) };
  }
}

export { echoesTodoTitle } from "./todoTitle";

export function todoDeleteConfirmation(title: string) {
  return t("删除 Todo「{0}」？关联的定时跟进和记忆也会清理，会话将归档并保留历史。", summarizeTodoTitle(title));
}

export function reviewTeamCounts(todo: Todo, sessions: readonly Session[]) {
  const members = sessions.filter(s => s.todoId === todo.id && s.groupId === todo.groupId &&
    s.status !== "archived" && s.assignment);
  if (!members.length) return;
  const accepted = members.filter(s => s.assignment?.acceptedAt).length;
  const cancelled = members.filter(s => s.assignment?.cancelledAt && !s.assignment?.acceptedAt).length;
  return { accepted, cancelled, open: members.length - accepted - cancelled, total: members.length };
}

export function assignmentSummary(accepted: number, cancelled: number, total: number) {
  return cancelled > 0
    ? t("{0}/{1} 项分工已采纳 · {2} 项已取消", String(accepted), String(total), String(cancelled))
    : t("{0}/{1} 项分工已采纳", String(accepted), String(total));
}

// The last manual progress report often predates adoption. While reviewing
// a team delivery show its live count, without rewriting the reported percent.
export function reviewTeamProgress(todo: Todo, sessions: readonly Session[]) {
  const counts = reviewTeamCounts(todo, sessions);
  return counts && assignmentSummary(counts.accepted, counts.cancelled, counts.total);
}

// A submitting or executing session can use a different Agent from the Todo default.
export function todoRowContext({ agents, groups, sessions, pendingActions = [] }: Bootstrap) {
  const agentById = new Map(agents.map((agent) => [agent.id, agent]));
  const groupById = new Map(groups.map((group) => [group.id, group]));
  const sessionById = new Map(sessions.map((session) => [session.id, session]));
  const requestById = new Map(pendingActions.map((action) => [action.id, action]));
  // A row's recency should include work done in any live session, not only
  // the Todo record update.
  const asyncQuestions = new Map<string, number>();
  const latestSessionActivityByTodo = new Map<string, { at: string; time: number }>();
  for (const session of sessions) {
    if (!session.todoId || session.status === "archived") continue;
    const count = session.pendingAsyncQuestionIds?.length ?? 0;
    if (count && !session.assignment?.cancelledAt && !session.assignment?.acceptedAt) {
      asyncQuestions.set(session.todoId, (asyncQuestions.get(session.todoId) ?? 0) + count);
    }
    const at = sessionDisplayTime(session);
    if (!at) continue;
    const time = Date.parse(at);
    const previous = latestSessionActivityByTodo.get(session.todoId);
    if (!previous || time > previous.time) latestSessionActivityByTodo.set(session.todoId, { at, time });
  }
  return (todo: Todo, step?: TodoNextStep) => {
    const group = todo.groupId ? groupById.get(todo.groupId) : undefined;
    const request = step && "actionId" in step && step.actionId ? requestById.get(step.actionId) : undefined;
    const sessionId = request?.sessionId ?? (step && "sessionId" in step ? step.sessionId : undefined);
    const session = sessionId ? sessionById.get(sessionId) : undefined;
    const reviewer = step?.kind === "running" ? request?.chiefReview : undefined;
    // In a list row the count only matters while it still blocks acceptance.
    const team = step?.kind === "review" ? reviewTeamCounts(todo, sessions) : undefined;
    const sessionAgent = session ? sessionAgentState(session, agents) : undefined;
    const fallbackAgent = agentById.get(reviewer?.agentId ?? session?.agentId ?? "")
      ?? agentById.get(todo.assigneeAgentId ?? "") ?? agentById.get(group?.leadAgentId ?? "");
    const name = reviewer?.agentName
      || (session ? sessionAgent?.label : undefined)
      || (todo.assigneeAgentId ? agentNameForId(todo.assigneeAgentId, agents) : undefined)
      || (group?.leadAgentId ? agentNameForId(group.leadAgentId, agents) : undefined);
    const groupLabel = todo.groupId
      ? (group ? groupOptionLabel(group)
        : session?.groupId === todo.groupId
          ? sessionGroupName(session, groups) ?? t("已删除的小组")
          : t("已删除的小组"))
      : undefined;
    const latestSessionActivity = latestSessionActivityByTodo.get(todo.id);
    const todoUpdatedAt = Date.parse(todo.updatedAt);
    const activityAt = latestSessionActivity && (!Number.isFinite(todoUpdatedAt) || latestSessionActivity.time > todoUpdatedAt)
      ? latestSessionActivity.at : todo.updatedAt;
    return {
      group,
      groupLabel,
      name,
      color: sessionAgent?.color ?? fallbackAgent?.color,
      requestedAt: request?.createdAt ?? session?.pendingApproval?.createdAt,
      activityAt,
      pendingQuestions: asyncQuestions.get(todo.id) ?? 0,
      teamProgress: team && team.open > 0
        ? assignmentSummary(team.accepted, team.cancelled, team.total) : undefined,
      info: step ? todoStepInfo(step, todo.id, pendingActions) : undefined,
    };
  };
}
