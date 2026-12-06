/*
 * Menu item grouping and state variants adapted from T3 Code
 * https://github.com/pingdotgg/t3code/blob/main/apps/web/src/components/threadActionMenu.logic.ts
 *
 * MIT License
 *
 * Copyright (c) 2026 T3 Tools Inc.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { t } from "../lib/i18n";
import { summarizeTodoTitle } from "../lib/todos";
import type { Session, SessionEvent, SessionSidebarAction } from "../protocol";
import { canPromoteDirectory } from "./ConversationFiles";
import { parseMessageLink } from "./ConversationSearch";
import { findPendingQuestion } from "./conversation-composer-state";
import { canStopConversation } from "./TodoConversation";
import { Modal } from "./ui";

export function isIndependentSession(session: Session) {
  return !session.todoId && !session.id.endsWith("-space-worker");
}

export function sessionTurnActive(session: Session) {
  return canStopConversation(session) || Boolean(session.turnId || session.pendingApproval);
}

export type ConversationBucket = "active" | "pinned" | "snoozed" | "settled";

export function sessionSnoozedUntil(session: Session) {
  return Date.parse(session.sidebar?.snoozedUntil ?? "");
}

export function conversationBucket(session: Session, now: number): ConversationBucket {
  if (!isIndependentSession(session) || session.status === "archived") return "active";
  if (sessionSnoozedUntil(session) > now) return "snoozed";
  if (session.sidebar?.settled) return "settled";
  return session.sidebar?.pinned ? "pinned" : "active";
}

export type SessionRowAction =
  | "project" | "todo" | "copy" | "archive" | "restore" | "delete"
  | SessionSidebarAction["type"];
export type SessionActionPrompt = Extract<SessionRowAction, "project" | "rename" | "archive" | "delete">;

export type SessionMenuAnchor = { sessionId: string; origin: HTMLButtonElement; left: number; top: number };

type ReferenceAction = "copy-link" | "copy-id" | "copy-path" | "copy-branch";
type MenuLeaf = { label: string; disabled?: boolean; separatorBefore?: boolean } & (
  | { id: SessionRowAction }
  | { id: ReferenceAction; value: string }
);
type Submenu = { id: "copy-reference" | "snooze"; label: string; children: MenuLeaf[]; disabled?: boolean; separatorBefore?: boolean };
type MenuItem = MenuLeaf | Submenu;

function buildSessionMenuItems(session: Session, {
  disabled, home, workspacePath, awaitingInput, now,
}: {
  disabled: boolean; home?: string; workspacePath?: string; awaitingInput: boolean; now: number;
}): MenuItem[] {
  const archived = session.status === "archived";
  const busy = sessionTurnActive(session);
  const bucket = conversationBucket(session, now);
  const path = session.worktreePath || workspacePath;
  const link = `agenta://session/${encodeURIComponent(session.id)}`;
  const copyReferences: Submenu = {
    id: "copy-reference",
    label: "复制",
    separatorBefore: true,
    children: [
      ...(path ? [{ id: "copy-path" as const, label: "路径", value: path }] : []),
      ...(session.branch ? [{ id: "copy-branch" as const, label: "分支", value: session.branch }] : []),
      ...(parseMessageLink(link) ? [{ id: "copy-link" as const, label: "会话链接", value: link }] : []),
      { id: "copy-id", label: "会话 ID", value: session.id },
    ],
  };
  const deleteItem: MenuLeaf = { id: "delete", label: "删除会话…", disabled: disabled || busy, separatorBefore: archived };
  if (archived) return [
    { id: "restore", label: "恢复会话", disabled },
    copyReferences,
    { id: "copy", label: "复制会话", disabled },
    deleteItem,
  ];

  return [
    session.sidebar?.pinned
      ? { id: "unpin", label: "取消置顶", disabled }
      : { id: "pin", label: "置顶", disabled },
    bucket === "settled"
      ? { id: "unsettle", label: "取消收尾", disabled }
      : { id: "settle", label: "收尾会话", disabled: disabled || busy || awaitingInput },
    bucket === "snoozed"
      ? { id: "unsnooze", label: "唤醒会话", disabled }
      : {
        id: "snooze",
        label: "暂缓",
        disabled: disabled || awaitingInput,
        children: [
          { id: "snoozeHour", label: "1 小时" },
          { id: "snoozeDay", label: "1 天" },
        ],
      },
    { id: "rename", label: "重命名会话…", disabled, separatorBefore: true },
    { id: "project", label: "转为项目…", disabled: disabled || (!session.workspaceId && !canPromoteDirectory(session, home)) },
    { id: "todo", label: "转为 Todo", disabled },
    copyReferences,
    { id: "copy", label: "复制会话", disabled },
    { id: "archive", label: "归档会话", disabled, separatorBefore: true },
    deleteItem,
  ];
}

function enabledItems(menu: HTMLElement) {
  return [...menu.querySelectorAll<HTMLButtonElement>(":scope > button:not(:disabled)")];
}

function placeMenu(menu: HTMLElement, left: number, top: number) {
  const { width, height } = menu.getBoundingClientRect();
  const gap = 6;
  menu.style.left = `${Math.max(gap, Math.min(left, innerWidth - width - gap))}px`;
  menu.style.top = `${Math.max(gap, Math.min(top, innerHeight - height - gap))}px`;
}

export function StandaloneSessionMenu({ session, anchor, disabled, home, workspacePath, events, now, onClose, onSelect, onCopy }: {
  session: Session;
  anchor: SessionMenuAnchor;
  home?: string;
  workspacePath?: string;
  events?: SessionEvent[];
  now: number;
  disabled: boolean;
  onClose: () => void;
  onSelect: (action: SessionRowAction) => void;
  onCopy: (value: string) => void;
}) {
  const popover = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const submenu = useRef<HTMLDivElement>(null);
  const submenuId = useId();
  const [open, setOpen] = useState<{ id: Submenu["id"]; focus: boolean }>();
  const awaitingInput = session.status === "waiting_approval" || Boolean(session.pendingApproval) ||
    (sessionTurnActive(session) && !!events && !!findPendingQuestion(events, session));
  const options = buildSessionMenuItems(session, { disabled, home, workspacePath, awaitingInput, now });
  const activeSubmenu = options.find((item): item is Submenu => "children" in item && item.id === open?.id && !item.disabled);

  useLayoutEffect(() => {
    const panel = menu.current;
    if (!popover.current || !panel) return;
    if (!popover.current.matches(":popover-open")) popover.current.showPopover();
    placeMenu(panel, anchor.left, anchor.top);
    (enabledItems(panel)[0] ?? panel).focus({ preventScroll: true });
  }, [anchor]);

  const activeSubmenuId = activeSubmenu?.id;
  useLayoutEffect(() => {
    const panel = submenu.current;
    const trigger = activeSubmenuId && menu.current?.querySelector(`[data-item="${activeSubmenuId}"]`);
    if (!panel || !trigger) return;
    const rect = trigger.getBoundingClientRect();
    const width = panel.getBoundingClientRect().width;
    placeMenu(panel, rect.right + width + 6 <= innerWidth ? rect.right : rect.left - width, rect.top);
    if (open?.focus) enabledItems(panel)[0]?.focus({ preventScroll: true });
  }, [activeSubmenuId, anchor, open]);

  function close() {
    anchor.origin.focus({ preventScroll: true });
    onClose();
  }

  function handleKeys(event: KeyboardEvent<HTMLDivElement>, inSubmenu: boolean) {
    if (event.key === "Tab") {
      close();
      return;
    }
    if (event.key === "Escape" || (event.key === "ArrowLeft" && inSubmenu)) {
      event.preventDefault();
      event.stopPropagation();
      if (activeSubmenu) {
        if (inSubmenu) menu.current?.querySelector<HTMLButtonElement>(`[data-item="${activeSubmenu.id}"]`)?.focus();
        setOpen(undefined);
      } else close();
      return;
    }
    if (event.key === "ArrowRight" && !inSubmenu) {
      const id = (document.activeElement as HTMLElement | null)?.dataset.item;
      const item = options.find((item) => item.id === id);
      if (item && "children" in item && !item.disabled) {
        event.preventDefault();
        setOpen({ id: item.id, focus: true });
      }
      return;
    }
    if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const items = enabledItems(event.currentTarget);
    if (!items.length) return;
    const current = items.findIndex((item) => item === document.activeElement);
    const index = event.key === "Home" || (current < 0 && event.key === "ArrowDown") ? 0
      : event.key === "End" || current < 0 ? items.length - 1
      : (current + (event.key === "ArrowUp" ? -1 : 1) + items.length) % items.length;
    items[index].focus();
  }

  function renderItem(item: MenuItem, inSubmenu = false) {
    const branch = "children" in item;
    return (
      <button key={item.id} type="button" role="menuitem" tabIndex={-1} data-item={item.id}
        aria-haspopup={branch ? "menu" : undefined}
        aria-expanded={branch ? activeSubmenuId === item.id : undefined}
        aria-controls={branch && activeSubmenuId === item.id ? submenuId : undefined}
        data-separator={item.separatorBefore ? "" : undefined}
        data-destructive={item.id === "delete" ? "" : undefined}
        disabled={item.disabled}
        onPointerEnter={inSubmenu ? undefined : () => setOpen((current) =>
          branch && !item.disabled ? (current?.id === item.id ? current : { id: item.id, focus: false }) : undefined)}
        onFocus={inSubmenu ? undefined : () => setOpen((current) => current?.id === item.id ? current : undefined)}
        onClick={() => {
          if (branch) {
            setOpen({ id: item.id, focus: true });
          } else {
            close();
            if ("value" in item) onCopy(item.value);
            else onSelect(item.id);
          }
        }}>
        <span>{t(item.label)}</span>
        {branch ? <span className="conversation-menu-chevron" aria-hidden="true" /> : null}
      </button>
    );
  }

  return (
    <div ref={popover} className="conversation-row-menu" popover="auto"
      onToggle={(event) => { if (event.newState === "closed") onClose(); }}>
      <div ref={menu} className="side-context-menu" tabIndex={-1} role="menu" aria-label={t("会话操作")}
        onKeyDown={(event) => handleKeys(event, false)}>
        {options.map((item) => renderItem(item))}
      </div>
      {activeSubmenu ? (
        <div ref={submenu} className="side-context-menu" id={submenuId} role="menu" aria-label={t(activeSubmenu.label)}
          onKeyDown={(event) => handleKeys(event, true)}>
          {activeSubmenu.children.map((item) => renderItem(item, true))}
        </div>
      ) : null}
    </div>
  );
}

export function StandaloneSessionDialog({ session, kind, origin, onClose, onConfirm }: {
  session: Session;
  kind: SessionActionPrompt;
  origin: HTMLButtonElement;
  onClose: () => void;
  onConfirm: (name?: string) => Promise<boolean>;
}) {
  const formId = useId();
  const [name, setName] = useState(kind === "project" ? summarizeTodoTitle(session.title) : session.title);
  const needsName = kind === "project" || kind === "rename";
  const cleanName = name.trim();
  const nameTooLong = needsName && Array.from(cleanName).length > 120;
  const validName = !needsName || (cleanName.length > 0 && !nameTooLong);
  const [saving, setSaving] = useState(false);
  const lock = useRef(false);
  const returnFocus = useRef(origin);
  const close = () => { if (!lock.current) onClose(); };
  const title = t({
    project: "转为项目", rename: "重命名会话", archive: "归档会话", delete: "删除会话",
  }[kind]);

  async function confirm() {
    if (lock.current || !validName) return;
    lock.current = true;
    setSaving(true);
    try {
      if (await onConfirm(needsName ? cleanName : undefined)) onClose();
    } finally {
      lock.current = false;
      setSaving(false);
    }
  }

  return (
    <Modal title={title} onClose={close} width={460} returnFocus={returnFocus}
      initialFocus={needsName ? "input" : "[data-cancel]"} footer={
      <>
        <button type="button" className="ghost-button" data-cancel disabled={saving} onClick={close}>{t("取消")}</button>
        <button type="submit" form={formId} className="primary-button" disabled={saving || !validName}>
          {saving ? t("处理中…") : kind === "project" ? t("添加项目") : kind === "rename" ? t("保存") : title}
        </button>
      </>
    }>
      <form id={formId} className="conversation-project-form" onSubmit={(event) => {
        event.preventDefault();
        void confirm();
      }}>
        {needsName ? (
          <>
            <label>
              <span className="field-label">{t(kind === "project" ? "项目名称" : "会话名称")}</span>
              <input className="input" value={name} onChange={(event) => setName(event.currentTarget.value)}
                maxLength={kind === "project" ? 120 : 240} aria-invalid={nameTooLong || undefined} disabled={saving} />
            </label>
            {nameTooLong ? <p role="status">{t("会话名称不能为空或超过 120 个字符")}</p> : null}
            {kind === "project" ? <p>{t("在个人空间创建项目，并使用这段会话的执行目录。")}</p> : null}
          </>
        ) : (
          <p>{kind === "archive" ? t("归档「{0}」会停止当前回合。你可以在会话归档中恢复。", session.title)
            : t("永久删除「{0}」的对话记录？执行目录中的文件会保留。", session.title)}</p>
        )}
      </form>
    </Modal>
  );
}
