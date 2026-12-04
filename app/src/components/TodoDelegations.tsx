import type { Todo } from "../protocol";
import { useApp } from "../state";
import { t } from "../lib/i18n";
import { sessionStatusLabel, todoStatusLabel } from "../lib/format";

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
  const completed = children.filter((item) => item.status === "done").length;

  if (children.length === 0 && !parent) return null;

  const row = (item: Todo, isChild: boolean) => {
    const assignee = agents.find((agent) => agent.id === item.assigneeAgentId);
    // Match delegation.list's choice of the newest non-archived session.
    const session = isChild ? bootstrap?.sessions
      .filter((entry) => entry.todoId === item.id && entry.status !== "archived")
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0] : undefined;
    const pendingAction = isChild ? bootstrap?.pendingActions?.find(
      (action) => action.todoId === item.id && action.status === "pending",
    ) : undefined;
    const sessionLabel = session
      ? t("会话 · {0}", t(sessionStatusLabel[session.status]))
      : t("暂无可用会话");
    const actionLabel = pendingAction?.action.kind === "todoComplete" ? t("待验收")
      : pendingAction?.action.kind === "askUser" ? t("待回答")
      : pendingAction && session?.status !== "waiting_approval" ? t("待审批") : undefined;
    return (
      <button
        type="button"
        className="delegation-row"
        key={item.id}
        onClick={() => onOpenTodo?.(item)}
        disabled={!onOpenTodo}
      >
        <span className={`delegation-status ${item.status}`}>{t(todoStatusLabel[item.status])}</span>
        <span className="delegation-content">
          <span className="delegation-title" title={item.title}>{item.title}</span>
          {isChild ? (
            <span className="delegation-meta" title={session?.id}>
              {[assignee?.name, item.progress > 0 ? `${item.progress}%` : null, sessionLabel, actionLabel]
                .filter(Boolean)
                .join(" · ")}
            </span>
          ) : null}
        </span>
        {onOpenTodo ? <span className="delegation-arrow" aria-hidden="true">→</span> : null}
      </button>
    );
  };

  return (
    <div className="card todo-delegations">
      {parent ? (
        <section>
          <h3>{t("父 Todo")}</h3>
          <div className="delegation-list">{row(parent, false)}</div>
        </section>
      ) : null}
      {children.length > 0 ? (
        <section>
          <div className="todo-action-source">
            <h3>{t("委派给成员")}</h3>
            <span className="settings-row-meta">{t("{0}/{1} 已完成", completed, children.length)}</span>
          </div>
          <div className="delegation-list">{children.map((item) => row(item, true))}</div>
        </section>
      ) : null}
    </div>
  );
}
