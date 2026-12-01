import { t } from "../lib/i18n";
import type { Bootstrap, Session, Todo } from "../protocol";
import {
  dueLabel,
  priorityLabel,
  sourceClass,
  sourceLabel,
  todoStatusLabel,
} from "../lib/format";
import { summarizeTodoTitle, todoStages } from "../lib/todos";
import { Avatar, EmptyState } from "./ui";

const priorityOrder: Record<Todo["priority"], number> = {
  urgent: 0,
  high: 1,
  medium: 2,
  low: 3,
};

export function TodoList({
  bootstrap,
  todos,
  pendingByTodo,
  needsMeView,
  selectedTodoId,
  onSelect,
}: {
  bootstrap: Bootstrap;
  todos: Todo[];
  pendingByTodo: Map<string, Session>;
  needsMeView: boolean;
  selectedTodoId: string | null;
  onSelect: (todo: Todo) => void;
}) {
  const sorted = todos.slice().sort((a, b) => {
    const priorityDelta = priorityOrder[a.priority] - priorityOrder[b.priority];
    if (priorityDelta !== 0) return priorityDelta;
    return b.updatedAt.localeCompare(a.updatedAt);
  });

  const groups = todoStages
    .map((status) => ({
      status,
      label: t(todoStatusLabel[status]),
      items: sorted.filter((todo) => {
        if (needsMeView && pendingByTodo.has(todo.id)) {
          return status === "needs_me";
        }
        return todo.status === status;
      }),
    }))
    .filter((group) => group.items.length > 0);

  if (groups.length === 0) {
    return <div className="list-scroll"><EmptyState icon="🗂" title={t("没有匹配的 Todo")} /></div>;
  }

  return (
    <div className="list-scroll todo-rows">
      {groups.map((group) => (
        <div key={group.status}>
          <div className="list-group-title">{group.label}</div>
          {group.items.map((todo) => {
            const title = summarizeTodoTitle(todo.title);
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
                <span className="todo-title" title={title}>{title}</span>
                <div className="todo-meta">
                  <span
                    className={`source-chip ${sourceClass(todo.source)}`}
                    title={sourceLabel(todo.source)}
                  >
                    {sourceLabel(todo.source).split(" · ")[0]}
                  </span>
                  {groupInfo ? (
                    <span className="chip dim">
                      {groupInfo.name}
                    </span>
                  ) : null}
                  {todo.priority === "high" || todo.priority === "urgent" ? (
                    <span className="chip orange">{t(priorityLabel[todo.priority])}</span>
                  ) : null}
                  {todo.tags.slice(0, 2).map((tag) => (
                    <span className="chip" key={tag}>
                      {tag}
                    </span>
                  ))}
                  {todo.dueAt ? <span>{dueLabel(todo.dueAt)}</span> : null}
                  <span className="avatar-stack" style={{ marginLeft: "auto" }}>
                    {lead ? <Avatar name={lead.name} color={lead.color} /> : null}
                    {assignee && assignee.id !== lead?.id ? (
                      <Avatar name={assignee.name} color={assignee.color} />
                    ) : null}
                  </span>
                </div>
                {pending ? (
                  <div className="need-line">
                    {t("● 待批准：")}{pending.pendingApproval?.title ?? t("需要你的决定")}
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
      ))}
    </div>
  );
}
