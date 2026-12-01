import type { Bootstrap, Quadrant, Todo, TodoStatus } from "../protocol";
import { useApp } from "../state";
import { priorityLabel, quadrantLabel, sourceClass, sourceLabel, todoStatusLabel } from "../lib/format";
import { EmptyState } from "./ui";

const quadrantOrder: Quadrant[] = [
  "urgent_important",
  "not_urgent_important",
  "urgent_not_important",
  "not_urgent_not_important",
];

const boardColumns: Array<{ status: TodoStatus; label: string }> = [
  { status: "needs_me", label: "需要我" },
  { status: "in_progress", label: "进行中" },
  { status: "ready", label: "就绪" },
  { status: "done", label: "已完成" },
];

function matches(todo: Todo, search: string): boolean {
  const query = search.trim().toLowerCase();
  if (!query) return true;
  return (
    todo.title.toLowerCase().includes(query) ||
    todo.description.toLowerCase().includes(query) ||
    todo.tags.some((tag) => tag.toLowerCase().includes(query))
  );
}

const statusOptions: TodoStatus[] = [
  "unscheduled",
  "ready",
  "in_progress",
  "needs_me",
  "blocked",
  "done",
  "archived",
];

function Card({
  todo,
  onSelect,
  onUpdate,
  layout,
}: {
  todo: Todo;
  onSelect: (todo: Todo) => void;
  onUpdate: (todo: Todo, patch: { status?: TodoStatus; quadrant?: Quadrant }) => void;
  layout: "quadrant" | "board";
}) {
  return (
    <div
      className="todo-row"
      role="button"
      tabIndex={0}
      style={{ width: "100%", margin: 0, background: "#2a2a2e", cursor: "pointer" }}
      onClick={() => onSelect(todo)}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") onSelect(todo);
      }}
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
      <div className="board-edit" onClick={(event) => event.stopPropagation()}>
        {layout === "board" ? (
          <select
            className="capture-select"
            value={todo.status}
            onChange={(event) => onUpdate(todo, { status: event.target.value as TodoStatus })}
          >
            {statusOptions.map((status) => (
              <option key={status} value={status}>
                {todoStatusLabel[status]}
              </option>
            ))}
          </select>
        ) : (
          <select
            className="capture-select"
            value={todo.quadrant}
            onChange={(event) => onUpdate(todo, { quadrant: event.target.value as Quadrant })}
          >
            {quadrantOrder.map((quadrant) => (
              <option key={quadrant} value={quadrant}>
                {quadrantLabel[quadrant]}
              </option>
            ))}
          </select>
        )}
      </div>
    </div>
  );
}

export function TodoBoard({
  bootstrap,
  layout,
  search,
  onSelect,
}: {
  bootstrap: Bootstrap;
  layout: "quadrant" | "board";
  search: string;
  onSelect: (todo: Todo) => void;
}) {
  const { rpc, refresh } = useApp();
  const open = bootstrap.todos.filter(
    (todo) => todo.status !== "archived" && matches(todo, search),
  );
  async function update(todo: Todo, patch: { status?: TodoStatus; quadrant?: Quadrant }) {
    try {
      await rpc("todo.update", { id: todo.id, ...patch });
      await refresh();
    } catch {
      // handled by rpc
    }
  }

  if (layout === "quadrant") {
    return (
      <section className="list-pane">
        <div className="list-header">
          <h2>四象限</h2>
          <span>{open.length} 项</span>
        </div>
        <div className="list-scroll">
          {open.length === 0 ? (
            <EmptyState icon="🗂" title="没有 Todo" />
          ) : (
            quadrantOrder.map((quadrant) => {
              const items = open.filter((todo) => todo.quadrant === quadrant);
              return (
                <div key={quadrant} style={{ padding: "6px 10px 10px" }}>
                  <div className="list-group-title" style={{ padding: "6px 4px" }}>
                    {quadrantLabel[quadrant]} · {items.length}
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    {items.map((todo) => (
                      <Card
                        key={todo.id}
                        todo={todo}
                        onSelect={onSelect}
                        onUpdate={update}
                        layout="quadrant"
                      />
                    ))}
                    {items.length === 0 ? (
                      <div style={{ color: "#6f6f76", fontSize: 11, padding: "4px 6px" }}>空</div>
                    ) : null}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </section>
    );
  }

  return (
    <section className="list-pane" style={{ width: 560 }}>
      <div className="list-header">
        <h2>看板</h2>
        <span>{open.length} 项</span>
      </div>
      <div className="list-scroll" style={{ padding: "4px 10px 20px" }}>
        <div style={{ display: "flex", gap: 10, alignItems: "flex-start", minWidth: 520 }}>
          {boardColumns.map((column) => {
            const items = open.filter((todo) => todo.status === column.status);
            return (
              <div key={column.status} style={{ flex: 1, minWidth: 120 }}>
                <div className="list-group-title" style={{ padding: "6px 4px" }}>
                  {column.label} · {items.length}
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  {items.map((todo) => (
                    <Card
                      key={todo.id}
                      todo={todo}
                      onSelect={onSelect}
                      onUpdate={update}
                      layout="board"
                    />
                  ))}
                  {items.length === 0 ? (
                    <div style={{ color: "#6f6f76", fontSize: 11, padding: "4px 6px" }}>空</div>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}
