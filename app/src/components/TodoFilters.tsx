import type { Bootstrap } from "../protocol";
import type { TodoFilters as Filters, TodoShortcut } from "../types";
import { todoStatusLabel } from "../lib/format";
import { todoStages } from "../lib/todos";
import { ChoiceSelect, ToggleSwitch } from "./ChoiceControls";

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
      <ChoiceSelect
        aria-label="阶段"
        value={filters.status}
        options={[
          { value: "", label: "全部阶段" },
          ...todoStages.map((status) => ({ value: status, label: todoStatusLabel[status] })),
        ]}
        onChange={(status) => onChange({ ...filters, status })}
      />
      <label className="todo-today">
        今天到期
        <ToggleSwitch
          checked={filters.today}
          onChange={(today) => onChange({ ...filters, today })}
        />
      </label>
      {scopes.map(({ kind, field, label, entries }) => {
        const id = filters[field];
        const pinned = pins.some((pin) => pin.kind === kind && pin.id === id);
        const pinLabel = pinned ? `取消固定${label}` : `固定${label}到侧栏`;
        return (
          <div className="todo-scope-filter" key={kind}>
            <ChoiceSelect
              aria-label={label}
              value={id}
              options={[
                { value: "", label: `所有${label}` },
                ...entries.map((entry) => ({ value: entry.id, label: entry.name })),
              ]}
              onChange={(value) => onChange({ ...filters, [field]: value })}
            />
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
        <ChoiceSelect
          aria-label="标签"
          value={filters.tag}
          options={[
            { value: "", label: "所有标签" },
            ...tags.map((tag) => ({ value: tag, label: tag })),
          ]}
          onChange={(tag) => onChange({ ...filters, tag })}
        />
      ) : null}
    </div>
  );
}
