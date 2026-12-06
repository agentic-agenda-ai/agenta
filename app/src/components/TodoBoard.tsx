import { useState, type ReactNode } from "react";
import { t } from "../lib/i18n";
import type { Quadrant, Todo, TodoStatus } from "../protocol";
import { dateTime, dueLabel, priorityLabel, quadrantLabel, sourceClass, sourceLabel, todoStatusLabel } from "../lib/format";
import { todoAttention, todoStepLabel, type TodoNextStep } from "../lib/todoLifecycle";
import { summarizeTodoTitle, todoStages } from "../lib/todos";
import { useApp } from "../state";
import { ChoiceSelect } from "./ChoiceControls";
import { navigateRows, TodoTagChips } from "./TodoList";
import { EmptyState } from "./ui";

const quadrantOrder: Quadrant[] = [
  "urgent_important",
  "not_urgent_important",
  "urgent_not_important",
  "not_urgent_not_important",
];

const boardStatuses: TodoStatus[] = [...todoStages, "archived"];

type BoardPatch = { status?: TodoStatus; quadrant?: Quadrant };

function Card({
  todo,
  layout,
  nextStep,
  closureBlock,
  selected,
  onSelect,
  onUpdate,
}: {
  todo: Todo;
  layout: "quadrant" | "board";
  nextStep?: TodoNextStep;
  closureBlock?: string;
  selected: boolean;
  onSelect: (todo: Todo) => void;
  onUpdate: (todo: Todo, patch: BoardPatch) => Promise<void>;
}) {
  const [saving, setSaving] = useState(false);
  const title = summarizeTodoTitle(todo.title);
  const decision = todoAttention(nextStep);
  const nextLabel = nextStep?.kind === "followup"
    ? t("下次跟进 · {0}", dateTime(nextStep.at, nextStep.timezone))
    : nextStep?.kind === "running" ? t(nextStep.label ?? todoStepLabel.running)
    : nextStep ? t(todoStepLabel[nextStep.kind]) : undefined;
  const closeHint = layout === "board" && closureBlock ? t(closureBlock) : undefined;

  async function update(patch: BoardPatch) {
    if (saving) return;
    setSaving(true);
    try {
      await onUpdate(todo, patch);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="board-card">
      <button className={`todo-row${selected ? " selected" : ""}`} type="button" data-todo-id={todo.id}
        aria-current={selected || undefined} onClick={() => onSelect(todo)}>
        <div className="board-card-heading">
          <span className={`source-chip ${sourceClass(todo.source)}`}>
            {sourceLabel(todo.source).split(" · ")[0]}
          </span>
          <span className="todo-title" title={title}>{title}</span>
        </div>
        <div className="todo-meta">
          <span className={`chip ${todo.priority === "urgent" || todo.priority === "high" ? "orange" : "dim"}`}>
            {t(priorityLabel[todo.priority])}
          </span>
          <TodoTagChips tags={todo.tags} limit={1} />
          {todo.dueAt ? <span title={dateTime(todo.dueAt)}>{dueLabel(todo.dueAt)}</span> : null}
        </div>
        {nextLabel ? <span className={decision ? "need-line" : "todo-next-line"}>{nextLabel}</span> : null}
      </button>
      <div className="board-edit" title={closeHint}>
        {layout === "board" ? (
          <ChoiceSelect
            aria-label={t("{0}的阶段", title)}
            value={todo.status}
            options={boardStatuses.map((value) => ({
              value, label: t(todoStatusLabel[value]),
              disabled: Boolean(closureBlock && (value === "done" || value === "archived") && todo.status !== value),
            }))}
            disabled={saving}
            onChange={(status) => void update({ status })}
          />
        ) : (
          <ChoiceSelect
            aria-label={t("{0}的象限", title)}
            value={todo.quadrant}
            options={quadrantOrder.map((value) => ({ value, label: t(quadrantLabel[value]) }))}
            disabled={saving}
            onChange={(quadrant) => void update({ quadrant })}
          />
        )}
      </div>
    </div>
  );
}

export function TodoBoard({
  todos,
  layout,
  nextSteps,
  closureBlocks,
  selectedTodoId,
  empty,
  onSelect,
}: {
  todos: Todo[];
  layout: "quadrant" | "board";
  nextSteps: ReadonlyMap<string, TodoNextStep>;
  closureBlocks: ReadonlyMap<string, string>;
  selectedTodoId: string | null;
  empty?: ReactNode;
  onSelect: (todo: Todo) => void;
}) {
  const { rpc } = useApp();

  async function update(todo: Todo, patch: BoardPatch) {
    try {
      await rpc("todo.update", { id: todo.id, ...patch });
    } catch {
      // handled by rpc
    }
  }

  function card(todo: Todo) {
    return <Card key={todo.id} todo={todo} layout={layout} nextStep={nextSteps.get(todo.id)} closureBlock={closureBlocks.get(todo.id)}
      selected={selectedTodoId === todo.id} onSelect={onSelect} onUpdate={update} />;
  }

  if (todos.length === 0) {
    return <div className="list-scroll">{empty ?? <EmptyState icon="tasks" title={t("没有匹配的 Todo")} />}</div>;
  }

  if (layout === "quadrant") {
    return (
      <div className="list-scroll" onKeyDown={navigateRows}>
        {quadrantOrder.map((quadrant) => {
          const items = todos.filter((todo) => todo.quadrant === quadrant);
          return (
            <div key={quadrant} style={{ padding: "6px 10px 10px" }}>
              <div className="list-group-title" style={{ padding: "6px 4px" }}>
                {t(quadrantLabel[quadrant])} · {items.length}
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {items.map(card)}
                {items.length === 0 ? (
                  <div style={{ color: "var(--dim)", fontSize: "0.88rem", padding: "4px 6px" }}>{t("空")}</div>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
    );
  }

  return (
    <div className="list-scroll agenda-board-scroll" onKeyDown={navigateRows}>
      <div className="agenda-board-lanes">
        {boardStatuses.map((status) => {
          const items = todos.filter((todo) => todo.status === status);
          if (items.length === 0) return null;
          return (
            <div key={status} className="agenda-board-lane">
              <div className="list-group-title" style={{ padding: "6px 4px" }}>
                {t(todoStatusLabel[status])} · {items.length}
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {items.map(card)}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
