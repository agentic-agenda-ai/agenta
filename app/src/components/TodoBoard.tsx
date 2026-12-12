import { ClockIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { t } from "../lib/i18n";
import type { Quadrant, Todo, TodoStatus } from "../protocol";
import { dateTime, dueLabel, followupLabel, priorityLabel, quadrantLabel, sourceClass, sourceLabel, todoStatusLabel } from "../lib/format";
import { isTurnOutcome, todoAttention, todoStepLabel, type TodoNextStep, type TodoUnreadResult } from "../lib/todoLifecycle";
import { summarizeTodoTitle, todoStages } from "../lib/todos";
import { useApp } from "../state";
import { ChoiceSelect } from "./ChoiceControls";
import { navigateRows, TodoNewResult, TodoTagChips, TodoTurnResult } from "./TodoList";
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
  result,
  closureBlock,
  selected,
  onSelect,
  onUpdate,
}: {
  todo: Todo;
  layout: "quadrant" | "board";
  nextStep?: TodoNextStep;
  result?: TodoUnreadResult;
  closureBlock?: string;
  selected: boolean;
  onSelect: (todo: Todo) => void;
  onUpdate: (todo: Todo, patch: BoardPatch) => Promise<void>;
}) {
  const [saving, setSaving] = useState(false);
  const title = summarizeTodoTitle(todo.title);
  const decision = todoAttention(nextStep);
  const running = nextStep?.kind === "running";
  const nextLabel = nextStep?.kind === "followup"
    ? followupLabel(nextStep.at)
    : running ? t(nextStep.label ?? todoStepLabel.running)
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
      <button className={`todo-row${selected ? " selected" : ""}${running ? " is-running" : ""}${nextStep?.kind === "unread" || result ? " is-unread" : ""}`} type="button" data-todo-id={todo.id}
        aria-current={selected || undefined} onClick={() => onSelect(todo)}>
        <span className="todo-title" title={title}>{title}</span>
        <div className="todo-meta">
          <span className={`source-chip ${sourceClass(todo.source)}`}>
            {sourceLabel(todo.source).split(" · ")[0]}
          </span>
          <span className={`chip ${todo.priority === "urgent" || todo.priority === "high" ? "orange" : "dim"}`}>
            {t(priorityLabel[todo.priority])}
          </span>
          {result && (result !== "reply" || nextStep?.kind !== "unread") ? <TodoNewResult kind={result} /> : null}
          <TodoTagChips tags={todo.tags} limit={1} />
          {todo.dueAt ? <span title={dateTime(todo.dueAt)}>{dueLabel(todo.dueAt)}</span> : null}
        </div>
        {isTurnOutcome(nextStep?.kind) ? <TodoTurnResult outcome={nextStep.kind} /> : nextLabel ? (
          <span className={decision ? "need-line" : running ? "todo-running-line" : nextStep?.kind === "followup" ? "todo-followup-line" :
            nextStep?.kind === "unread" ? "todo-unread-line" : "todo-next-line"}>
            {running ? <span className="running-spinner" aria-hidden="true" /> : null}
            {nextStep?.kind === "followup" ? <ClockIcon className="followup-clock" aria-hidden="true" /> : null}
            {nextLabel}
          </span>
        ) : null}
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
  unreadTodoResults,
  closureBlocks,
  selectedTodoId,
  empty,
  onSelect,
}: {
  todos: Todo[];
  layout: "quadrant" | "board";
  nextSteps: ReadonlyMap<string, TodoNextStep>;
  unreadTodoResults: ReadonlyMap<string, TodoUnreadResult>;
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
      result={unreadTodoResults.get(todo.id)} selected={selectedTodoId === todo.id} onSelect={onSelect} onUpdate={update} />;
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
            <div key={quadrant} className="agenda-quadrant">
              <div className="list-group-title">
                {t(quadrantLabel[quadrant])} · {items.length}
              </div>
              <div className="agenda-stage-cards">
                {items.map(card)}
                {items.length === 0 ? (
                  <div className="agenda-quadrant-empty">{t("空")}</div>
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
              <div className="list-group-title">
                {t(todoStatusLabel[status])} · {items.length}
              </div>
              <div className="agenda-stage-cards">
                {items.map(card)}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
