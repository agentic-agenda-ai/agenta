import type { Session, Todo, TodoStatus } from "../protocol";
import type { TodoFilters } from "../types";
import { todoDueByEndOfDay } from "./todoLifecycle";
import { matchesTodoSearch, todoSearchTerms } from "./todoAgenda";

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
