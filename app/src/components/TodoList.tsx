import { t } from "../lib/i18n";
import type { Bootstrap, Todo } from "../protocol";
import {
  dueLabel,
  dateTime,
  priorityLabel,
  sourceClass,
  sourceLabel,
  todoStatusLabel,
} from "../lib/format";
import { summarizeTodoTitle, todoStages } from "../lib/todos";
import { todoAttention, todoStepLabel, type TodoNextStep } from "../lib/todoLifecycle";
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
  nextSteps,
  needsMeView,
  selectedTodoId,
  onSelect,
}: {
  bootstrap: Bootstrap;
  todos: Todo[];
  nextSteps: ReadonlyMap<string, TodoNextStep>;
  needsMeView: boolean;
  selectedTodoId: string | null;
  onSelect: (todo: Todo) => void;
}) {
  const sorted = todos.slice().sort((a, b) => {
    const priorityDelta = priorityOrder[a.priority] - priorityOrder[b.priority];
    if (priorityDelta !== 0) return priorityDelta;
    if (needsMeView) {
      const dueA = a.dueAt ? Date.parse(a.dueAt) : Infinity;
      const dueB = b.dueAt ? Date.parse(b.dueAt) : Infinity;
      if (dueA !== dueB) return dueA - dueB;
    }
    return b.updatedAt.localeCompare(a.updatedAt);
  });

  const attentionKinds = ["approval", "review", "attention"] as const;
  const groups = (needsMeView ? attentionKinds.map((kind) => ({
    id: kind,
    label: t(todoStepLabel[kind]),
    items: sorted.filter((todo) => todoAttention(nextSteps.get(todo.id)) === kind),
  })) : todoStages.map((status) => ({
    id: status,
    label: t(todoStatusLabel[status]),
    items: sorted.filter((todo) => todo.status === status),
  }))).filter((group) => group.items.length > 0);

  if (groups.length === 0) {
    return <div className="list-scroll"><EmptyState icon="🗂" title={t("没有匹配的 Todo")} /></div>;
  }

  return (
    <div className="list-scroll todo-rows">
      {groups.map((group) => (
        <div key={group.id}>
          <div className="list-group-title">{group.label}</div>
          {group.items.map((todo) => {
            const title = summarizeTodoTitle(todo.title);
            const step = nextSteps.get(todo.id);
            const decision = todoAttention(step);
            const nextLine = step?.kind === "approval" || step?.kind === "review"
              ? needsMeView ? step.title : t("{0} · {1}", t(todoStepLabel[step.kind]), step.title)
              : step?.kind === "attention" ? step.reason ?? t(todoStepLabel.attention)
              : step?.kind === "followup" ? t("下次跟进 · {0}", dateTime(step.at, step.timezone))
              : step?.kind === "continue" || step?.kind === "running" ? t(todoStepLabel[step.kind])
              : undefined;
            const groupInfo = bootstrap.groups.find((entry) => entry.id === todo.groupId);
            const lead = bootstrap.agents.find((agent) => agent.id === groupInfo?.leadAgentId);
            const assignee = bootstrap.agents.find(
              (agent) => agent.id === todo.assigneeAgentId,
            );
            return (
              <button
                key={todo.id}
                type="button"
                className={`todo-row${selectedTodoId === todo.id ? " selected" : ""}`}
                aria-current={selectedTodoId === todo.id || undefined}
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
                {nextLine ? (
                  <span className={decision ? "need-line" : "todo-next-line"}>{nextLine}</span>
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
