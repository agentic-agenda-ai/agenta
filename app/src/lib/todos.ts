import type { Priority, Quadrant, Session, Todo, TodoStatus } from "../protocol";
import type { TodoFilters } from "../types";
import { t } from "./i18n";
import { todoDueByEndOfDay } from "./todoLifecycle";
import { matchesTodoSearch, todoSearchTerms } from "./todoAgenda";

export function draftDoneWhen(content: string, title: string): string {
  if (/周报|报告|文档|总结/.test(content)) {
    return t("产出一份可分享的文档，包含结论、关键数据和下一步；发到约定的地方。");
  }
  if (/修复|bug|错误|故障|429|5xx/.test(content)) {
    return t("问题能稳定复现，根因清楚，修复已合入，回归测试通过。");
  }
  if (/压测|性能|优化|tpot|吞吐|延迟|冷启动/.test(content)) {
    return t("给出优化前后的基线对比数据，说明是否达到目标，并记录复现命令。");
  }
  if (/调研|看看|评估|方案/.test(content)) {
    return t("给出 2-3 个可选方案、各自代价和推荐结论；先只读分析，不改线上。");
  }
  return t("完成「{0}」，并给出可验证的结果。", title);
}

const GENERIC_AUTO_DONE_WHEN = [
  /^完成「[^」]+」，并给出可验证的结果。$/,
  /^Complete “[^”]+” and provide verifiable results\.$/,
];

export function isAutoDoneWhen(doneWhen: string, title: string, description = ""): boolean {
  const trimmed = doneWhen.trim();
  if (!trimmed) return true;
  const trimmedTitle = title.trim();
  if (trimmedTitle) {
    const content = [trimmedTitle, description.trim()].filter(Boolean).join("\n\n");
    if (trimmed === draftDoneWhen(content, trimmedTitle)) return true;
  }
  return GENERIC_AUTO_DONE_WHEN.some((pattern) => pattern.test(trimmed));
}

export function priorityToQuadrant(priority: Priority): Quadrant {
  switch (priority) {
    case "urgent":
      return "urgent_important";
    case "high":
      return "not_urgent_important";
    case "medium":
      return "urgent_not_important";
    case "low":
      return "not_urgent_not_important";
  }
}

export function quadrantToPriority(quadrant: Quadrant): Priority {
  switch (quadrant) {
    case "urgent_important":
      return "urgent";
    case "not_urgent_important":
      return "high";
    case "urgent_not_important":
      return "medium";
    case "not_urgent_not_important":
      return "low";
  }
}

export const temporaryWorkspaceId = "__temporary_workspace__";

export const todoStages: TodoStatus[] = [
  "unscheduled",
  "ready",
  "in_progress",
  "needs_me",
  "blocked",
  "done",
];

export const emptyTodoFilters: TodoFilters = {
  workspaceId: "",
  groupId: "",
  status: "",
  due: false,
  tag: "",
};

export function summarizeTodoTitle(text: string): string {
  const firstLine = text.trim().split(/\r\n?|\n/, 1)[0].trim();
  const characters = Array.from(firstLine);
  return characters.length > 80 ? `${characters.slice(0, 79).join("").trimEnd()}…` : firstLine;
}

export function pendingApprovalsByTodo(sessions: Session[]): Map<string, Session> {
  const pending = new Map<string, Session>();
  for (const session of sessions) {
    if (session.todoId && session.status !== "archived" && session.pendingApproval) {
      const current = pending.get(session.todoId);
      if (!current || session.updatedAt > current.updatedAt) {
        pending.set(session.todoId, session);
      }
    }
  }
  return pending;
}

export function matchesWorkspace(todo: Todo, workspaceId: string): boolean {
  if (workspaceId === temporaryWorkspaceId) return todo.workspaceIds.length === 0;
  return !workspaceId || todo.workspaceIds.includes(workspaceId);
}

export function matchesAssignee(groupId: string | null, agentId: string | null, filter: string): boolean {
  if (!filter) return true;
  return filter.startsWith("agent:") ? agentId === filter.slice(6) : groupId === filter;
}

export function filterTodos(todos: Todo[], filters: TodoFilters, search: string, now?: Date): Todo[] {
  const terms = todoSearchTerms(search);
  return todos.filter((todo) =>
    (!filters.status || todo.status === filters.status) &&
    (!filters.due || todoDueByEndOfDay(todo, now)) &&
    matchesWorkspace(todo, filters.workspaceId) &&
    matchesAssignee(todo.groupId, todo.assigneeAgentId, filters.groupId) &&
    (!filters.tag || todo.tags.includes(filters.tag)) &&
    matchesTodoSearch(todo, terms)
  );
}
