import type { Todo } from "../protocol";
import { useApp } from "../state";
import { t } from "../lib/i18n";
import { todoStatusLabel } from "../lib/format";

/**
 * A lead splits a Todo into child Todos. They live in the same list, so the
 * parent only needs a compact index plus the way back for a child.
 */
export function TodoDelegations({
  todo,
  onOpenTodo,
}: {
  todo: Todo;
  onOpenTodo?: (todo: Todo) => void;
}) {
  const { bootstrap } = useApp();
  const todos = bootstrap?.todos ?? [];
  const children = todos.filter((item) => item.parentId === todo.id);
  const parent = todo.parentId ? todos.find((item) => item.id === todo.parentId) : undefined;
  const agents = bootstrap?.agents ?? [];

  if (children.length === 0 && !parent) return null;

  const row = (item: Todo, showOwner: boolean) => {
    const assignee = agents.find((agent) => agent.id === item.assigneeAgentId);
    return (
      <button
        type="button"
        className="delegation-row"
        key={item.id}
        onClick={() => onOpenTodo?.(item)}
        disabled={!onOpenTodo}
      >
        <span className={`delegation-status ${item.status}`}>{t(todoStatusLabel[item.status])}</span>
        <span className="delegation-title">{item.title}</span>
        {showOwner ? (
          <span className="delegation-meta">
            {[assignee?.name, item.progress > 0 ? `${item.progress}%` : null]
              .filter(Boolean)
              .join(" · ")}
          </span>
        ) : null}
      </button>
    );
  };

  return (
    <div className="card todo-delegations">
      {parent ? (
        <section>
          <h3>{t("来自委派")}</h3>
          <div className="delegation-list">{row(parent, false)}</div>
        </section>
      ) : null}
      {children.length > 0 ? (
        <section>
          <h3>{t("委派给成员") + ` · ${children.length}`}</h3>
          <div className="delegation-list">{children.map((item) => row(item, true))}</div>
        </section>
      ) : null}
    </div>
  );
}
