import { Archive, ArchiveRestore, Pencil } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { t } from "../lib/i18n";
import type { Session, Todo } from "../protocol";
import { summarizeTodoTitle } from "../lib/todos";
import { useApp } from "../state";
import { canStopConversation } from "./TodoConversation";
import { EditTodoModal } from "./TodoDetail";

type TodoRowActionId = "edit" | "complete" | "reopen" | "archive" | "restore" | "delete";

type TodoRowAction = {
  id: TodoRowActionId;
  label: string;
  ariaLabel: string;
  tooltip: string;
  icon?: ReactNode;
  disabled: boolean;
  reason?: string;
  destructive?: boolean;
  separatorBefore?: boolean;
};

type TodoRowMenuAnchor = {
  todoId: string;
  origin: HTMLButtonElement;
  left: number;
  top: number;
};

export type TodoRowActionsController = {
  menuId: string;
  menuOpenTodoId: string | null;
  actionsFor: (todo: Todo) => TodoRowAction[];
  openMenu: (todo: Todo, origin: HTMLButtonElement, left: number, top: number) => void;
  select: (todo: Todo, action: TodoRowActionId, origin?: HTMLButtonElement | null) => void;
  overlays: ReactNode;
};

const actionIcons: Partial<Record<TodoRowActionId, ReactNode>> = {
  edit: <Pencil size={13} aria-hidden="true" />,
  archive: <Archive size={13} aria-hidden="true" />,
  restore: <ArchiveRestore size={13} aria-hidden="true" />,
};

export function useTodoRowActions(): TodoRowActionsController {
  const { bootstrap, connection, rpc, refresh, toast } = useApp();
  const [menu, setMenu] = useState<TodoRowMenuAnchor | null>(null);
  const [editing, setEditing] = useState<{ todoId: string } | null>(null);
  const [busyTodoId, setBusyTodoId] = useState<string | null>(null);
  const busy = useRef(false);
  const editReturnFocus = useRef<HTMLButtonElement | null>(null);
  const menuId = useId();

  const todosById = useMemo(
    () => new Map((bootstrap?.todos ?? []).map((todo) => [todo.id, todo])),
    [bootstrap?.todos],
  );
  const sessionsByTodo = useMemo(() => {
    const active = new Map<string, Session[]>();
    const withSessions = new Set<string>();
    for (const session of bootstrap?.sessions ?? []) {
      if (!session.todoId) continue;
      withSessions.add(session.todoId);
      if (session.status === "archived") continue;
      const list = active.get(session.todoId);
      if (list) list.push(session);
      else active.set(session.todoId, [session]);
    }
    return { active, withSessions };
  }, [bootstrap?.sessions]);
  const pendingTodos = useMemo(() => {
    const ids = new Set<string>();
    for (const action of bootstrap?.pendingActions ?? []) {
      if (action.todoId && action.status === "pending") ids.add(action.todoId);
    }
    return ids;
  }, [bootstrap?.pendingActions]);

  function guardFor(todo: Todo) {
    const sessions = sessionsByTodo.active.get(todo.id) ?? [];
    const running = sessions.some(canStopConversation);
    const pending = pendingTodos.has(todo.id) || sessions.some((session) => session.pendingApproval);
    // Match TodoDetail: pending decisions or a live turn block closing, while editing
    // stays available and the modal enforces the same close guard.
    const closeBlock = pending ? t("请先处理待审批或待验收的请求。")
      : running ? t("当前回合结束后可用") : undefined;
    const baseBlock = connection !== "online" ? t("连接恢复后可用")
      : busyTodoId !== null ? t("处理中…") : undefined;
    return {
      baseBlock,
      closeBlock,
      deleteBlock: baseBlock ?? (running ? closeBlock : undefined),
    };
  }

  function actionsFor(todo: Todo): TodoRowAction[] {
    const { baseBlock, closeBlock, deleteBlock } = guardFor(todo);
    const block = baseBlock ?? closeBlock;
    const actions: TodoRowAction[] = [];
    const make = (id: TodoRowActionId, label: string, disabled: boolean, reason?: string, extra?: Partial<TodoRowAction>): TodoRowAction => ({
      id, label, ariaLabel: label, tooltip: label, disabled, reason, ...extra,
    });
    if (todo.status === "archived") {
      actions.push(make("restore", t("恢复 Todo"), Boolean(baseBlock), baseBlock,
        { ariaLabel: t("恢复"), icon: actionIcons.restore }));
    } else {
      actions.push(make("edit", t("编辑"), Boolean(baseBlock), baseBlock,
        { tooltip: t("编辑 Todo"), icon: actionIcons.edit }));
      actions.push(todo.status === "done"
        ? make("reopen", t("重新打开"), Boolean(baseBlock), baseBlock)
        : make("complete", t("标记完成"), Boolean(block), block));
      actions.push(make("archive", t("归档"), Boolean(block), block,
        { tooltip: t("归档 Todo"), icon: actionIcons.archive }));
    }
    actions.push(make("delete", t("删除 Todo"), Boolean(deleteBlock), deleteBlock,
      { destructive: true, separatorBefore: true }));
    return actions;
  }

  async function run(todo: Todo, action: Exclude<TodoRowActionId, "edit">) {
    if (busy.current || connection !== "online") return;
    busy.current = true;
    setBusyTodoId(todo.id);
    try {
      if (action === "archive") {
        await rpc<Todo>("todo.update", { id: todo.id, status: "archived" });
        toast(t("已归档"), "success");
      } else if (action === "delete") {
        await rpc("todo.delete", { id: todo.id });
        toast(t("Todo 已删除"), "success");
        await refresh().catch(() => {});
      } else {
        await rpc<Todo>("todo.complete", { id: todo.id, done: action === "complete" });
        toast(t(action === "complete" ? "已标记完成" : action === "reopen" ? "已重新打开" : "已恢复为待开始"), "success");
      }
    } catch {
      // The shared RPC wrapper already reports the failure.
    } finally {
      busy.current = false;
      setBusyTodoId(null);
    }
  }

  function openMenu(todo: Todo, origin: HTMLButtonElement, left: number, top: number) {
    setMenu({ todoId: todo.id, origin, left, top });
  }

  function select(todo: Todo, action: TodoRowActionId, origin?: HTMLButtonElement | null) {
    const definition = actionsFor(todo).find((item) => item.id === action);
    if (!definition || definition.disabled) return;
    if (action === "edit") {
      setMenu(null);
      editReturnFocus.current = origin ?? null;
      setEditing({ todoId: todo.id });
      return;
    }
    if (action === "delete" && !window.confirm(t("删除 Todo「{0}」？关联的定时跟进和记忆也会清理，会话将转为独立会话。", summarizeTodoTitle(todo.title)))) return;
    setMenu(null);
    void run(todo, action);
  }

  const menuTodo = menu ? todosById.get(menu.todoId) : undefined;
  const editTodo = editing ? todosById.get(editing.todoId) : undefined;
  useEffect(() => {
    if (menu && !menuTodo) setMenu(null);
    if (editing && (!editTodo || editTodo.status === "archived")) setEditing(null);
  }, [editTodo, editing, menu, menuTodo]);

  const overlays = (
    <>
      {menu && menuTodo ? (
        <TodoRowMenu
          id={menuId}
          anchor={menu}
          actions={actionsFor(menuTodo)}
          onClose={() => setMenu(null)}
          onSelect={(action) => select(menuTodo, action, menu.origin)}
        />
      ) : null}
      {editTodo && editing ? (
        <EditTodoModal
          key={editTodo.id}
          todo={editTodo}
          hasSessions={sessionsByTodo.withSessions.has(editTodo.id)}
          closureBlock={guardFor(editTodo).closeBlock}
          returnFocus={editReturnFocus}
          busy={busyTodoId === editTodo.id}
          onClose={() => setEditing(null)}
          onSaved={async () => {
            setEditing(null);
            await refresh().catch(() => {});
          }}
        />
      ) : null}
    </>
  );

  return {
    menuId,
    menuOpenTodoId: menu?.todoId ?? null,
    actionsFor,
    openMenu,
    select,
    overlays,
  };
}

export function TodoRowInlineActions({ todo, actions }: {
  todo: Todo;
  actions: TodoRowActionsController;
}) {
  const all = actions.actionsFor(todo);
  const quickIds: TodoRowActionId[] = todo.status === "archived" ? ["restore"] : ["edit", "archive"];
  return (
    <div className="todo-row-actions" role="group" aria-label={t("Todo 操作")}>
      {quickIds.map((id) => {
        const action = all.find((item) => item.id === id);
        if (!action) return null;
        const tooltip = action.disabled && action.reason ? `${action.tooltip} · ${action.reason}` : action.tooltip;
        return (
          <button
            key={action.id}
            type="button"
            className="todo-row-action"
            data-action={action.id}
            aria-label={action.ariaLabel}
            data-tooltip={tooltip}
            aria-description={action.disabled ? action.reason : undefined}
            title={action.disabled ? action.reason : undefined}
            disabled={action.disabled}
            onClick={(event) => {
              event.stopPropagation();
              actions.select(todo, action.id, event.currentTarget);
            }}
          >
            {action.icon}
          </button>
        );
      })}
    </div>
  );
}

function TodoRowMenu({
  id,
  anchor,
  actions,
  onClose,
  onSelect,
}: {
  id: string;
  anchor: TodoRowMenuAnchor;
  actions: TodoRowAction[];
  onClose: () => void;
  onSelect: (action: TodoRowActionId) => void;
}) {
  const popover = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const menu = popover.current;
    if (!menu) return;
    if (!menu.matches(":popover-open")) menu.showPopover();
    const gap = 6;
    menu.style.maxHeight = `${Math.max(0, innerHeight - gap * 2)}px`;
    menu.style.maxWidth = `${Math.max(0, innerWidth - gap * 2)}px`;
    menu.style.overflow = "auto";
    const { width, height } = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(gap, Math.min(anchor.left, innerWidth - width - gap))}px`;
    menu.style.top = `${Math.max(gap, Math.min(anchor.top, innerHeight - height - gap))}px`;
    const first = menu.querySelector<HTMLButtonElement>(":scope > button:not(:disabled)");
    (first ?? menu).focus({ preventScroll: true });
  }, [anchor]);

  function close(restoreFocus: boolean) {
    const origin = anchor.origin;
    if (popover.current?.matches(":popover-open")) popover.current.hidePopover();
    onClose();
    if (restoreFocus && origin.isConnected) origin.focus({ preventScroll: true });
  }

  function handleKeys(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close(true);
      return;
    }
    if (event.key === "Tab") {
      close(false);
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>(":scope > button:not(:disabled)")];
    if (!buttons.length) return;
    const current = buttons.findIndex((button) => button === document.activeElement);
    const next = event.key === "Home" || (current < 0 && event.key === "ArrowDown") ? 0
      : event.key === "End" || current < 0 ? buttons.length - 1
      : (current + (event.key === "ArrowUp" ? -1 : 1) + buttons.length) % buttons.length;
    buttons[next].focus();
  }

  return (
    <div
      ref={popover}
      id={id}
      className="side-context-menu todo-row-menu"
      popover="auto"
      role="menu"
      aria-label={t("Todo 操作")}
      tabIndex={-1}
      onToggle={(event) => { if (event.newState === "closed") onClose(); }}
      onKeyDown={handleKeys}
    >
      {actions.map((action) => (
        <button
          key={action.id}
          type="button"
          role="menuitem"
          tabIndex={-1}
          data-item={action.id}
          data-separator={action.separatorBefore ? "" : undefined}
          data-destructive={action.destructive ? "" : undefined}
          disabled={action.disabled}
          title={action.disabled ? action.reason : undefined}
          aria-description={action.disabled ? action.reason : undefined}
          data-tooltip={action.disabled ? action.reason : undefined}
          onClick={() => {
            close(true);
            onSelect(action.id);
          }}
        >
          {action.label}
        </button>
      ))}
    </div>
  );
}
