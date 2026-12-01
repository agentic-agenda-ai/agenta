import type { Quadrant, Todo } from "../protocol";
import { priorityLabel, quadrantLabel, sourceClass, sourceLabel, todoStatusLabel } from "../lib/format";
import { todoStages } from "../lib/todos";
import { EmptyState } from "./ui";

const quadrantOrder: Quadrant[] = [
  "urgent_important",
  "not_urgent_important",
  "urgent_not_important",
  "not_urgent_not_important",
];

function Card({ todo, onSelect }: { todo: Todo; onSelect: (todo: Todo) => void }) {
  return (
    <button
      className="todo-row"
      style={{ width: "100%", margin: 0, background: "#2a2a2e" }}
      onClick={() => onSelect(todo)}
    >
      <div className="todo-title">
        <span className={`source-chip ${sourceClass(todo.source)}`}>
          {sourceLabel(todo.source).split(" · ")[0]}
        </span>
        <span>{todo.title}</span>
      </div>
      <div className="todo-meta">
        <span className={`chip ${todo.priority === "urgent" || todo.priority === "high" ? "orange" : "dim"}`}>
          {priorityLabel[todo.priority]}
        </span>
        {todo.tags.slice(0, 1).map((tag) => (
          <span className="chip" key={tag}>
            {tag}
          </span>
        ))}
      </div>
    </button>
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
  if (todos.length === 0) {
    return <div className="list-scroll"><EmptyState icon="🗂" title="没有匹配的 Todo" /></div>;
  }

  if (layout === "quadrant") {
    return (
      <div className="list-scroll">
        {quadrantOrder.map((quadrant) => {
          const items = todos.filter((todo) => todo.quadrant === quadrant);
          return (
            <div key={quadrant} style={{ padding: "6px 10px 10px" }}>
              <div className="list-group-title" style={{ padding: "6px 4px" }}>
                {quadrantLabel[quadrant]} · {items.length}
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {items.map((todo) => (
                  <Card key={todo.id} todo={todo} onSelect={onSelect} />
                ))}
                {items.length === 0 ? (
                  <div style={{ color: "#6f6f76", fontSize: 11, padding: "4px 6px" }}>空</div>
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
                {todoStatusLabel[status]} · {items.length}
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {items.map((todo) => (
                  <Card key={todo.id} todo={todo} onSelect={onSelect} />
                ))}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
