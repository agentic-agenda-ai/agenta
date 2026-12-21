import { useMemo, useState, type ReactNode } from "react";
import { t } from "../lib/i18n";
import type { Priority, Quadrant, Todo, TodoStatus } from "../protocol";
import { quadrantLabel, todoStatusLabel } from "../lib/format";
import type { TodoNextStep, TodoUnreadResult } from "../lib/todoLifecycle";
import { todoRowContext } from "../lib/todoPresentation";
import { priorityToQuadrant, quadrantToPriority, summarizeTodoTitle, todoStages } from "../lib/todos";
import { useApp } from "../state";
import { ChoiceSelect } from "./ChoiceControls";
import { navigateRows, TodoGroupTitle, TodoRow, TodoStageIcon } from "./TodoList";
import { useTodoRowActions, type TodoRowActionsController } from "./TodoRowActions";
import { EmptyState } from "./ui";

const quadrantOrder: Quadrant[] = [
  "urgent_important",
  "not_urgent_important",
  "urgent_not_important",
  "not_urgent_not_important",
];

const boardStatuses: TodoStatus[] = [...todoStages, "archived"];

type BoardPatch = { status?: TodoStatus; priority?: Priority; quadrant?: Quadrant };

function Card({
  todo,
  layout,
  nextStep,
  result,
  hasDraft,
  context,
  closureBlock,
  selected,
  onSelect,
  onUpdate,
  rowActions,
}: {
  todo: Todo;
  layout: "quadrant" | "board";
  nextStep?: TodoNextStep;
  result?: TodoUnreadResult;
  hasDraft?: boolean;
  context: ReturnType<typeof todoRowContext>;
  closureBlock?: string;
  selected: boolean;
  onSelect: (todo: Todo) => void;
  onUpdate: (todo: Todo, patch: BoardPatch) => Promise<void>;
  rowActions: TodoRowActionsController;
}) {
  const [saving, setSaving] = useState(false);
  const title = summarizeTodoTitle(todo.title);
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
      <TodoRow todo={todo} step={nextStep} context={context} result={result} hasDraft={hasDraft} layout={layout}
        selected={selected} onSelect={onSelect} rowActions={rowActions} />
      <div className="board-edit" data-tooltip={closeHint}>
        {layout === "board" ? (
          <ChoiceSelect
            aria-label={t("{0}的阶段", title)}
            value={todo.status}
            options={boardStatuses.map((value) => ({
              value, label: t(todoStatusLabel[value]), icon: <TodoStageIcon status={value} />,
              disabled: Boolean(closureBlock && (value === "done" || value === "archived") && todo.status !== value),
            }))}
            disabled={saving}
            onChange={(status) => void update({ status })}
          />
        ) : (
          <ChoiceSelect
            aria-label={t("{0}的象限", title)}
            value={priorityToQuadrant(todo.priority)}
            options={quadrantOrder.map((value) => ({ value, label: t(quadrantLabel[value]) }))}
            disabled={saving}
            onChange={(quadrant) => void update({ priority: quadrantToPriority(quadrant), quadrant })}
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
  draftTodoIds,
  closureBlocks,
  selectedTodoId,
  empty,
  onSelect,
}: {
  todos: Todo[];
  layout: "quadrant" | "board";
  nextSteps: ReadonlyMap<string, TodoNextStep>;
  unreadTodoResults: ReadonlyMap<string, TodoUnreadResult>;
  draftTodoIds?: ReadonlySet<string>;
  closureBlocks: ReadonlyMap<string, string>;
  selectedTodoId: string | null;
  empty?: ReactNode;
  onSelect: (todo: Todo) => void;
}) {
  const { rpc, bootstrap } = useApp();
  const context = useMemo(() => bootstrap && todoRowContext(bootstrap), [bootstrap]);
  const rowActions = useTodoRowActions();

  async function update(todo: Todo, patch: BoardPatch) {
    try {
      await rpc("todo.update", { id: todo.id, ...patch });
    } catch {
      // handled by rpc
    }
  }

  function card(todo: Todo) {
    return context && <Card key={todo.id} todo={todo} layout={layout} context={context} nextStep={nextSteps.get(todo.id)}
      closureBlock={closureBlocks.get(todo.id)} result={unreadTodoResults.get(todo.id)}
      hasDraft={draftTodoIds?.has(todo.id)}
      selected={selectedTodoId === todo.id} onSelect={onSelect} onUpdate={update} rowActions={rowActions} />;
  }

  if (todos.length === 0) {
    return <>
      <div className="list-scroll todo-list-empty">{empty ?? <EmptyState icon="tasks" title={t("没有匹配的 Todo")} />}</div>
      {rowActions.overlays}
    </>;
  }

  if (layout === "quadrant") {
    return (
      <>
        <div className="list-scroll" onKeyDown={navigateRows}>
          {quadrantOrder.map((quadrant) => {
            const items = todos.filter((todo) => priorityToQuadrant(todo.priority) === quadrant);
            return (
              <div key={quadrant} className="agenda-quadrant">
                <TodoGroupTitle id={quadrant} label={t(quadrantLabel[quadrant])} count={items.length} />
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
        {rowActions.overlays}
      </>
    );
  }

  return (
    <>
      <div className="list-scroll agenda-board-scroll" onKeyDown={navigateRows}>
        <div className="agenda-board-lanes">
          {boardStatuses.map((status) => {
            const items = todos.filter((todo) => todo.status === status);
            if (items.length === 0) return null;
            return (
              <div key={status} className="agenda-board-lane">
                <TodoGroupTitle id={status} label={t(todoStatusLabel[status])} count={items.length} />
                <div className="agenda-stage-cards">
                  {items.map(card)}
                </div>
              </div>
            );
          })}
        </div>
      </div>
      {rowActions.overlays}
    </>
  );
}
