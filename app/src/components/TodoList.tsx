import { t } from "../lib/i18n";
import type { KeyboardEvent, ReactNode } from "react";
import type { Bootstrap, Todo } from "../protocol";
import {
  clockTime,
  dueLabel,
  dateTime,
  priorityLabel,
  sourceClass,
  sourceLabel,
  todoStatusLabel,
} from "../lib/format";
import { summarizeTodoTitle, todoStages } from "../lib/todos";
import { todoAttention, todoStepLabel, type TodoNextStep } from "../lib/todoLifecycle";
import type { TodayBucket, TodayEntry } from "../lib/todoAgenda";
import { Avatar, EmptyState } from "./ui";

const todayTitles: Record<TodayBucket, string> = {
  overdue: "已逾期",
  today: "今日到期",
  followup: "今日跟进",
};

function navigateRows(event: KeyboardEvent<HTMLDivElement>) {
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key) ||
      event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const row = (event.target as HTMLElement).closest<HTMLButtonElement>("button.todo-row");
  if (!row) return;
  const rows = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button.todo-row"));
  const index = rows.indexOf(row);
  if (index === -1) return;
  const next = event.key === "Home" ? 0 : event.key === "End" ? rows.length - 1 :
    Math.max(0, Math.min(rows.length - 1, index + (event.key === "ArrowDown" ? 1 : -1)));
  event.preventDefault();
  rows[next]?.focus();
}

export function TodoList({
  bootstrap,
  todos,
  nextSteps,
  needsMeView,
  archiveView,
  todayBuckets,
  empty,
  selectedTodoId,
  onSelect,
}: {
  bootstrap: Bootstrap;
  todos: Todo[];
  nextSteps: ReadonlyMap<string, TodoNextStep>;
  needsMeView: boolean;
  archiveView: boolean;
  todayBuckets?: ReadonlyMap<string, TodayEntry>;
  empty?: ReactNode;
  selectedTodoId: string | null;
  onSelect: (todo: Todo) => void;
}) {
  const attentionKinds = ["approval", "review", "attention"] as const;
  let groups: { id: string; label: string; items: Todo[] }[];
  if (todayBuckets) {
    groups = (["overdue", "today", "followup"] as const).map((bucket) => ({
      id: bucket, label: t(todayTitles[bucket]),
      items: todos.filter((todo) => todayBuckets.get(todo.id)?.bucket === bucket),
    }));
  } else if (needsMeView) {
    groups = attentionKinds.map((kind) => ({
      id: kind, label: t(todoStepLabel[kind]),
      items: todos.filter((todo) => todoAttention(nextSteps.get(todo.id)) === kind),
    }));
  } else if (archiveView) {
    groups = [{ id: "archived", label: t(todoStatusLabel.archived), items: todos }];
  } else {
    groups = todoStages.map((status) => ({
      id: status, label: t(todoStatusLabel[status]),
      items: todos.filter((todo) => todo.status === status),
    }));
  }
  groups = groups.filter((group) => group.items.length > 0);

  if (groups.length === 0) {
    return <div className="list-scroll">{empty ?? <EmptyState icon="🗂" title={t("没有匹配的 Todo")} />}</div>;
  }

  return (
    <div className="list-scroll todo-rows" onKeyDown={navigateRows}>
      {groups.map((group) => (
        <div key={group.id}>
          <div className="list-group-title">{group.label} · {group.items.length}</div>
          {group.items.map((todo) => {
            const title = summarizeTodoTitle(todo.title);
            const step = nextSteps.get(todo.id);
            const today = todayBuckets?.get(todo.id);
            const decision = todoAttention(step);
            const nextLine = step?.kind === "approval" || step?.kind === "review"
              ? needsMeView ? step.title : t("{0} · {1}", t(todoStepLabel[step.kind]), step.title)
              : step?.kind === "attention" ? step.reason ?? t(todoStepLabel.attention)
              : step?.kind === "followup" && today?.bucket !== "followup" ? t("下次跟进 · {0}", dateTime(step.at, step.timezone))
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
                data-todo-id={todo.id}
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
                  {today && today.bucket !== "overdue" ? <span>{clockTime(new Date(today.at).toISOString())}</span>
                    : todo.dueAt ? <span title={dateTime(todo.dueAt)}>{dueLabel(todo.dueAt)}</span> : null}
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
