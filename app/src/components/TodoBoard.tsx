import { t } from "../lib/i18n";
import type { Quadrant, Todo, TodoStatus } from "../protocol";
import { priorityLabel, quadrantLabel, sourceClass, sourceLabel, todoStatusLabel } from "../lib/format";
import { summarizeTodoTitle, todoStages } from "../lib/todos";
import { useApp } from "../state";
import { ChoiceSelect } from "./ChoiceControls";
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
  onSelect,
  onUpdate,
}: {
  todo: Todo;
  layout: "quadrant" | "board";
  onSelect: (todo: Todo) => void;
  onUpdate: (todo: Todo, patch: BoardPatch) => void;
}) {
  const title = summarizeTodoTitle(todo.title);
  return (
    <div className="board-card">
      <button className="todo-row" type="button" onClick={() => onSelect(todo)}>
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
          {todo.tags.slice(0, 1).map((tag) => (
            <span className="chip" key={tag}>{tag}</span>
          ))}
        </div>
      </button>
      <div className="board-edit">
        {layout === "board" ? (
          <ChoiceSelect
            aria-label={t("{0}的阶段", title)}
            value={todo.status}
            options={boardStatuses.map((value) => ({ value, label: t(todoStatusLabel[value]) }))}
            onChange={(status) => onUpdate(todo, { status })}
          />
        ) : (
          <ChoiceSelect
            aria-label={t("{0}的象限", title)}
            value={todo.quadrant}
            options={quadrantOrder.map((value) => ({ value, label: t(quadrantLabel[value]) }))}
            onChange={(quadrant) => onUpdate(todo, { quadrant })}
          />
        )}
      </div>
    </div>
  );
}

export function TodoBoard({
  todos,
  layout,
  onSelect,
}: {
  todos: Todo[];
  layout: "quadrant" | "board";
  onSelect: (todo: Todo) => void;
}) {
  const { rpc, refresh } = useApp();

  async function update(todo: Todo, patch: BoardPatch) {
    try {
      await rpc("todo.update", { id: todo.id, ...patch });
      await refresh();
    } catch {
      // handled by rpc
    }
  }

  if (todos.length === 0) {
    return <div className="list-scroll"><EmptyState icon="🗂" title={t("没有匹配的 Todo")} /></div>;
  }

  if (layout === "quadrant") {
    return (
      <div className="list-scroll">
        {quadrantOrder.map((quadrant) => {
          const items = todos.filter((todo) => todo.quadrant === quadrant);
          return (
            <div key={quadrant} style={{ padding: "6px 10px 10px" }}>
              <div className="list-group-title" style={{ padding: "6px 4px" }}>
                {t(quadrantLabel[quadrant])} · {items.length}
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {items.map((todo) => (
                  <Card key={todo.id} todo={todo} layout={layout} onSelect={onSelect} onUpdate={update} />
                ))}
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
    <div className="list-scroll" style={{ padding: "4px 10px 20px" }}>
      <div style={{ display: "flex", gap: 10, alignItems: "flex-start" }}>
        {todoStages.map((status) => {
          const items = todos.filter((todo) => todo.status === status);
          if (items.length === 0) return null;
          return (
            <div key={status} style={{ flex: 1, minWidth: 120 }}>
              <div className="list-group-title" style={{ padding: "6px 4px" }}>
                {t(todoStatusLabel[status])} · {items.length}
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {items.map((todo) => (
                  <Card key={todo.id} todo={todo} layout={layout} onSelect={onSelect} onUpdate={update} />
                ))}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
