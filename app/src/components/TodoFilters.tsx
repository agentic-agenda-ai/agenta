import { t } from "../lib/i18n";
import type { Bootstrap } from "../protocol";
import type { TodoFilters as Filters, TodoShortcut } from "../types";
import { todoStatusLabel } from "../lib/format";
import { emptyTodoFilters, todoStages } from "../lib/todos";
import { ChoiceSelect, ToggleSwitch } from "./ChoiceControls";

export function TodoFilters({
  bootstrap,
  filters,
  scope,
  activeCount,
  onChange,
}: {
  bootstrap: Bootstrap;
  filters: Filters;
  scope: TodoShortcut | null;
  activeCount: number;
  onChange: (filters: Filters) => void;
}) {
  const tags = [...new Set(bootstrap.todos.flatMap((todo) => todo.tags).filter(Boolean))].sort();
  const scopes = [
    { kind: "workspace", field: "workspaceId", label: t("工作区"), entries: bootstrap.workspaces },
    { kind: "group", field: "groupId", label: t("小组"), entries: bootstrap.groups },
  ] as const;

  return (
    <div className="todo-filters" id="todo-filters">
      <ChoiceSelect
        aria-label={t("阶段")}
        value={filters.status}
        options={[
          { value: "", label: t("全部阶段") },
          ...todoStages.map((status) => ({ value: status, label: t(todoStatusLabel[status]) })),
        ]}
        onChange={(status) => onChange({ ...filters, status })}
      />
      <label className="todo-today">
        {t("今天到期")}
        <ToggleSwitch checked={filters.today} onChange={(today) => onChange({ ...filters, today })} />
      </label>
      {scopes.filter(({ kind, entries }) => kind !== scope?.kind && entries.length).map(
        ({ kind, field, label, entries }) => (
          <ChoiceSelect
            key={kind}
            aria-label={label}
            value={filters[field]}
            options={[
              { value: "", label: t("所有") + label },
              ...entries.map((entry) => ({ value: entry.id, label: entry.name })),
            ]}
            onChange={(value) => onChange({ ...filters, [field]: value })}
          />
        ),
      )}
      {tags.length > 0 ? (
        <ChoiceSelect
          aria-label={t("标签")}
          value={filters.tag}
          options={[
            { value: "", label: t("所有标签") },
            ...tags.map((tag) => ({ value: tag, label: tag })),
          ]}
          onChange={(tag) => onChange({ ...filters, tag })}
        />
      ) : null}
      {activeCount > 0 ? (
        <button className="side-manage todo-filter-clear" onClick={() => onChange(emptyTodoFilters)}>
          {t("清除筛选")}
        </button>
      ) : null}
    </div>
  );
}
