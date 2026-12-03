import type { Session, Todo, TodoStatus } from "../protocol";
import type { TodoFilters } from "../types";
import { todoDueByEndOfDay } from "./todoLifecycle";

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

export function filterTodos(todos: Todo[], filters: TodoFilters, search: string): Todo[] {
  const query = search.trim().toLowerCase();
  return todos.filter((todo) =>
    (!filters.status || todo.status === filters.status) &&
    (!filters.due || todoDueByEndOfDay(todo)) &&
    matchesWorkspace(todo, filters.workspaceId) &&
    (!filters.groupId || todo.groupId === filters.groupId) &&
    (!filters.tag || todo.tags.includes(filters.tag)) &&
    (!query || todo.title.toLowerCase().includes(query) ||
      todo.description.toLowerCase().includes(query) ||
      todo.tags.some((tag) => tag.toLowerCase().includes(query)))
  );
}
