import type { Bootstrap, Session, Todo, TodoStatus } from "../protocol";
import type { View } from "../types";
import {
  isToday,
  priorityLabel,
  sourceClass,
  sourceLabel,
  todoStatusLabel,
} from "../lib/format";
import { Avatar, EmptyState } from "./ui";

const statusOrder: TodoStatus[] = [
  "needs_me",
  "in_progress",
  "ready",
  "unscheduled",
  "blocked",
  "done",
  "archived",
];

const priorityOrder: Record<Todo["priority"], number> = {
  urgent: 0,
  high: 1,
  medium: 2,
  low: 3,
};

function sessionForTodo(sessions: Session[], todoId: string): Session | undefined {
  return sessions
    .filter((session) => session.todoId === todoId && session.status !== "archived")
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
}

export function TodoList({
  bootstrap,
  view,
  search,
  selectedTodoId,
  onSelect,
  onNew,
}: {
  bootstrap: Bootstrap;
  view: View;
  search: string;
  selectedTodoId: string | null;
  onSelect: (todo: Todo) => void;
  onNew: () => void;
}) {
  const pendingByTodo = new Map<string, Session>();
  for (const session of bootstrap.sessions) {
    if (session.todoId && session.pendingApproval) {
      pendingByTodo.set(session.todoId, session);
    }
  }

  const query = search.trim().toLowerCase();
  let todos = bootstrap.todos.filter((todo) => {
    if (view.kind === "domain") return todo.tags.includes(view.value);
    if (view.kind === "workspace") return todo.workspaceIds.includes(view.value);
    if (view.kind === "group") return todo.groupId === view.value;
    if (view.kind === "all") return todo.status !== "archived";
    if (view.kind === "today") {
      if (todo.status === "done" || todo.status === "archived") return false;
      return isToday(todo.dueAt) || todo.status === "in_progress" || todo.status === "needs_me";
    }
    if (view.kind === "needs_me") {
      return (
        todo.status === "needs_me" ||
        todo.status === "blocked" ||
        pendingByTodo.has(todo.id)
      );
    }
    return todo.status !== "done" && todo.status !== "archived";
  });

  if (query) {
    todos = todos.filter(
      (todo) =>
        todo.title.toLowerCase().includes(query) ||
        todo.description.toLowerCase().includes(query) ||
        todo.tags.some((tag) => tag.toLowerCase().includes(query)),
    );
  }

  todos = todos.slice().sort((a, b) => {
    const statusDelta = statusOrder.indexOf(a.status) - statusOrder.indexOf(b.status);
    if (statusDelta !== 0) return statusDelta;
    const priorityDelta = priorityOrder[a.priority] - priorityOrder[b.priority];
    if (priorityDelta !== 0) return priorityDelta;
    return b.updatedAt.localeCompare(a.updatedAt);
  });

  const groups = statusOrder
    .map((status) => ({
      status,
      label: todoStatusLabel[status],
      items: todos.filter((todo) => {
        if (view.kind === "needs_me" && pendingByTodo.has(todo.id)) {
          return status === "needs_me";
        }
        return todo.status === status;
      }),
    }))
    .filter((group) => group.items.length > 0);

  const title =
    view.kind === "needs_me"
      ? "需要我"
      : view.kind === "today"
        ? "今天"
        : view.kind === "all"
          ? "全部 Todo"
          : view.kind === "domain"
            ? view.value
            : view.kind === "workspace"
              ? bootstrap.workspaces.find((workspace) => workspace.id === view.value)?.name ?? "仓库"
              : view.kind === "group"
                ? bootstrap.groups.find((group) => group.id === view.value)?.name ?? "小组"
                : "Todo";

  return (
    <section className="list-pane">
      <div className="list-header">
        <h2>{title}</h2>
        <span>{todos.length} 项</span>
      </div>
      <div className="list-scroll">
        {groups.length === 0 ? (
          <EmptyState
            icon="🗂"
            title={query ? "没有匹配的 Todo" : "这里还没有 Todo"}
            action={
              !query ? (
                <button className="primary-button" onClick={onNew}>
                  ＋ 新 Todo
                </button>
              ) : null
            }
          >
            {query ? "换个关键词试试。" : "按 Alt+Space 随时记一条，或者点上面的按钮。"}
          </EmptyState>
        ) : (
          groups.map((group) => (
            <div key={group.status}>
              <div className="list-group-title">{group.label}</div>
              {group.items.map((todo) => {
                const session = sessionForTodo(bootstrap.sessions, todo.id);
                const pending = pendingByTodo.get(todo.id);
                const groupInfo = bootstrap.groups.find((entry) => entry.id === todo.groupId);
                const lead = bootstrap.agents.find((agent) => agent.id === groupInfo?.leadAgentId);
                const assignee = bootstrap.agents.find(
                  (agent) => agent.id === todo.assigneeAgentId,
                );
                return (
                  <button
                    key={todo.id}
                    className={`todo-row${selectedTodoId === todo.id ? " selected" : ""}`}
                    onClick={() => onSelect(todo)}
                  >
                    <div className="todo-title">
                      <span
                        className={`source-chip ${sourceClass(todo.source)}`}
                        title={sourceLabel(todo.source)}
                      >
                        {sourceLabel(todo.source).split(" · ")[0]}
                      </span>
                      <span>{todo.title}</span>
                    </div>
                    <div className="todo-meta">
                      {groupInfo ? (
                        <span className="chip dim">
                          {groupInfo.emoji} {groupInfo.name}
                        </span>
                      ) : null}
                      {todo.priority === "high" || todo.priority === "urgent" ? (
                        <span className="chip orange">{priorityLabel[todo.priority]}</span>
                      ) : null}
                      {todo.tags.slice(0, 2).map((tag) => (
                        <span className="chip" key={tag}>
                          {tag}
                        </span>
                      ))}
                      {todo.dueAt ? <span>{new Date(todo.dueAt).toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" })}</span> : null}
                      <span className="avatar-stack" style={{ marginLeft: "auto" }}>
                        {lead ? <Avatar name={lead.name} color={lead.color} /> : null}
                        {assignee && assignee.id !== lead?.id ? (
                          <Avatar name={assignee.name} color={assignee.color} />
                        ) : null}
                      </span>
                    </div>
                    {pending ? (
                      <div className="need-line">
                        ● 待批准：{pending.pendingApproval?.title ?? "需要你的决定"}
                      </div>
                    ) : todo.status === "needs_me" && todo.needsMeReason ? (
                      <div className="need-line">● {todo.needsMeReason}</div>
                    ) : null}
                    {todo.progress > 0 && todo.progress < 100 ? (
                      <div className="progress">
                        <i style={{ width: `${todo.progress}%` }} />
                      </div>
                    ) : null}
                  </button>
                );
              })}
            </div>
          ))
        )}
      </div>
    </section>
  );
}
