import type { Bootstrap } from "../protocol";
import type { TodoFilters as Filters, TodoShortcut } from "../types";
import { todoStatusLabel } from "../lib/format";
import { todoStages } from "../lib/todos";

export function TodoFilters({
  bootstrap,
  filters,
  pins,
  onChange,
  onPin,
}: {
  bootstrap: Bootstrap;
  filters: Filters;
  pins: TodoShortcut[];
  onChange: (filters: Filters) => void;
  onPin: (shortcut: TodoShortcut) => void;
}) {
  const tags = [...new Set(bootstrap.todos.flatMap((todo) => todo.tags).filter(Boolean))].sort();
  const scopes = [
    { kind: "workspace", field: "workspaceId", label: "工作区", entries: bootstrap.workspaces },
    { kind: "group", field: "groupId", label: "小组", entries: bootstrap.groups },
  ] as const;

  return (
    <div className="todo-filters">
      <select
        className="select"
        aria-label="阶段"
        value={filters.status}
        onChange={(event) => onChange({ ...filters, status: event.target.value as Filters["status"] })}
      >
        <option value="">全部阶段</option>
        {todoStages.map((status) => <option key={status} value={status}>{todoStatusLabel[status]}</option>)}
      </select>
      <label className="todo-today">
        <input
          type="checkbox"
          checked={filters.today}
          onChange={(event) => onChange({ ...filters, today: event.target.checked })}
        />
        今天到期
      </label>
      {scopes.map(({ kind, field, label, entries }) => {
        const id = filters[field];
        const pinned = pins.some((pin) => pin.kind === kind && pin.id === id);
        const pinLabel = pinned ? `取消固定${label}` : `固定${label}到侧栏`;
        return (
          <div className="todo-scope-filter" key={kind}>
            <select
              className="select"
              aria-label={label}
              value={id}
              onChange={(event) => onChange({ ...filters, [field]: event.target.value })}
            >
              <option value="">所有{label}</option>
              {entries.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
            </select>
            {id ? (
              <button
                className="ghost-button pin-button"
                type="button"
                aria-label={pinLabel}
                aria-pressed={pinned}
                title={pinLabel}
                onClick={() => onPin({ kind, id })}
              >
                {pinned ? "★" : "☆"}
              </button>
            ) : null}
          </div>
        );
      })}
      {tags.length > 0 ? (
        <select
          className="select"
          aria-label="标签"
          value={filters.tag}
          onChange={(event) => onChange({ ...filters, tag: event.target.value })}
        >
          <option value="">所有标签</option>
          {tags.map((tag) => <option key={tag} value={tag}>{tag}</option>)}
        </select>
      ) : null}
    </div>
  );
}
