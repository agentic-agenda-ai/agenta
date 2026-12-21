import { t } from "../lib/i18n";
import { useEffect, useId, useLayoutEffect, useRef, useState, type FocusEvent, type KeyboardEvent } from "react";
import type { InboxItem, InboxStatus, Todo } from "../protocol";
import { useApp } from "../state";
import { dateTime, relativeTime, sourceClass, sourceKindLabel, sourceLabel } from "../lib/format";
import {
  compareInboxItems, hasConvertedTodo, inboxPreview, inboxSearchTerms, inboxSection,
  inboxSource, matchesInboxSearch, type InboxFilter, type InboxSource,
} from "../lib/inbox";
import { futureInstant, inOneHour, localDateTimeInput } from "../lib/schedule";
import { ScheduleTimeField } from "./ScheduleTimeField";
import { SearchField } from "./SearchField";
import { EmptyState, Modal } from "./ui";
import "./InboxView.css";

const statusLabel: Record<InboxStatus, string> = {
  unread: "未读",
  read: "已读",
  converted: "已转 Todo",
  replied: "已回复",
  snoozed: "稍后",
  archived: "已归档",
};

function localizeReminder(item: InboxItem): InboxItem {
  const prefix = "Todo 到期 · ";
  if (item.source.kind !== "schedule" || !item.todoId || !item.title.startsWith(prefix)) return item;
  const deadline = /^截止时间为 (.+)。$/.exec(item.body)?.[1];
  return {
    ...item,
    title: t("Todo 到期 · {0}", item.title.slice(prefix.length)),
    body: deadline && Number.isFinite(Date.parse(deadline)) ? t("截止时间为 {0}。", dateTime(deadline)) : item.body,
  };
}

const filters = [
  { id: "messages", label: "全部", empty: "收件箱是空的" },
  { id: "pending", label: "待处理", empty: "没有待处理的消息" },
  { id: "snoozed", label: "稍后", empty: "没有稍后提醒的消息" },
  { id: "processed", label: "已处理", empty: "没有已处理的消息" },
  { id: "archive", label: "归档", empty: "没有归档的消息" },
] as const;

const sourceFilters: Record<InboxSource, string> = {
  all: "全部来源",
  local: "本地通知",
  lark: "飞书",
  github: "GitHub",
  schedule: "任务提醒",
  agent: "Agent",
};

type InboxAction = "read" | "unread" | "archive" | "restore" | "snooze" | "unsnooze" | "todo" | "reply";
type InboxControl = InboxAction | "openTodo";
type ItemFocus = { id: string; index: number; button?: HTMLButtonElement };
type MessageDialog = { kind: "snooze" | "reply"; item: InboxItem };

// Keep unsent drafts in this window when Inbox is unmounted during navigation.
const replyDrafts = new Map<string, string>();

const actionAppearance: Record<InboxControl, { label: string; glyph: string }> = {
  read: { label: "标记已读", glyph: "✓" },
  unread: { label: "标记未读", glyph: "" },
  archive: { label: "归档", glyph: "↓" },
  restore: { label: "移回收件箱", glyph: "↑" },
  snooze: { label: "稍后提醒", glyph: "" },
  unsnooze: { label: "清除稍后提醒", glyph: "×" },
  todo: { label: "转为 Todo", glyph: "+" },
  reply: { label: "回复", glyph: "" },
  openTodo: { label: "查看 Todo", glyph: "↗" },
};

const actionFeedback: Record<Exclude<InboxAction, "archive">, string> = {
  read: "已标记已读",
  unread: "已标记未读",
  restore: "已移回收件箱",
  snooze: "已稍后",
  unsnooze: "已清除稍后提醒，消息已移回待处理",
  todo: "已转成 Todo",
  reply: "已回复",
};

const replacementActions: Partial<Record<string, InboxControl>> = {
  read: "unread",
  unread: "read",
  archive: "restore",
  restore: "archive",
  unsnooze: "snooze",
  todo: "openTodo",
};

function actionApplied(item: InboxItem, action: InboxAction, snoozeUntil?: string): boolean {
  const section = inboxSection(item);
  switch (action) {
    case "archive": return section === "archive";
    case "restore": return section !== "archive";
    case "snooze": return section === "snoozed" && Date.parse(item.snoozeUntil ?? "") === Date.parse(snoozeUntil ?? "");
    case "unsnooze": return item.status === "unread" && section === "pending" && !item.snoozeUntil;
    case "todo": return !!item.todoId;
    case "reply": return item.status === "replied";
    case "read":
    case "unread": return item.status === action;
  }
}

function InboxActions({
  item,
  onAction,
  busy,
  compact = false,
  canOpenTodo = false,
}: {
  item: InboxItem;
  onAction: (item: InboxItem, action: InboxControl, button: HTMLButtonElement) => void;
  busy: boolean;
  compact?: boolean;
  canOpenTodo?: boolean;
}) {
  const section = inboxSection(item);
  const actions: InboxControl[] = [];
  if (item.status !== "replied" && item.source.kind === "lark") actions.push("reply");
  if (item.status === "unread") actions.push("read");
  if (item.status === "read") actions.push("unread");
  if (section === "pending" || section === "snoozed") actions.push("snooze");
  if (section === "snoozed") actions.push("unsnooze");
  actions.push(section === "archive" ? "restore" : "archive");
  if (!item.todoId && item.status !== "converted") actions.push("todo");
  if (compact && canOpenTodo) actions.push("openTodo");

  return (
    <div className="inbox-actions" role="group" aria-label={item.title + t("的操作")}>
      {actions.map((action) => {
        const { glyph } = actionAppearance[action];
        const label = action === "snooze" && section === "snoozed" ? "调整提醒时间" : actionAppearance[action].label;
        return (
          <button
            key={action}
            type="button"
            className={action === "todo" ? "primary" : undefined}
            data-inbox-action={action}
            aria-label={compact ? t(label) : undefined}
            data-tooltip={compact ? t(label) : undefined}
            aria-keyshortcuts={action === "archive" ? "E" : undefined}
            aria-disabled={busy || undefined}
            onClick={(event) => onAction(item, action, event.currentTarget)}
          >
            {compact ? (
              <span className="inbox-action-icon" data-action={action} aria-hidden="true">{glyph}</span>
            ) : t(label)}
          </button>
        );
      })}
    </div>
  );
}

function SnoozeDialog({ item, busy, error, onClose, onSave }: {
  item: InboxItem;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onSave: (snoozeUntil: string) => void;
}) {
  const { toast } = useApp();
  const original = item.snoozeUntil;
  const originalLocal = original ? localDateTimeInput(new Date(original)) : "";
  const [time, setTime] = useState(() => original && Date.parse(original) > Date.now() ? originalLocal : inOneHour());
  const [expiredDeadline, setExpiredDeadline] = useState<number | null>(null);
  const instant = original && time === originalLocal ? original : futureInstant(time);
  const deadline = Date.parse(instant ?? "");
  const valid = deadline !== expiredDeadline && deadline > Date.now();
  useEffect(() => {
    if (!Number.isFinite(deadline)) return;
    let timer: number;
    function checkTime() {
      const remaining = deadline - Date.now();
      if (remaining > 0) timer = window.setTimeout(checkTime, Math.min(remaining, 2_147_483_647));
      else setExpiredDeadline(deadline);
    }
    checkTime();
    return () => window.clearTimeout(timer);
  }, [deadline]);
  const formId = useId();
  const saveButton = useRef<HTMLButtonElement>(null);
  return (
    <Modal title={t(item.status === "snoozed" ? "调整提醒时间" : "稍后提醒")} width={400} onClose={onClose}
      footer={<>
        <button type="button" className="ghost-button" disabled={busy} onClick={onClose}>{t("取消")}</button>
        <button type="submit" form={formId} className="primary-button" ref={saveButton}
          disabled={!valid && !busy} aria-disabled={busy || undefined}>
          {t(busy ? "保存中…" : "设置提醒")}
        </button>
      </>}>
      <div className="settings-detail-text">{item.title}</div>
      <form id={formId} onSubmit={(event) => {
        event.preventDefault();
        if (busy) return;
        if (instant && deadline > Date.now()) {
          saveButton.current?.focus();
          onSave(instant);
        } else {
          toast(t("请选择未来有效的本地时间。"), "warning");
        }
      }}>
        <ScheduleTimeField label={t("提醒时间")} value={time} onChange={setTime}
          invalid={!valid} disabled={busy} autoFocus />
        {error ? <p className="inbox-dialog-error" role="alert">{error}</p> : null}
      </form>
    </Modal>
  );
}

function ReplyDialog({ item, busy, error, onClose, onSend }: {
  item: InboxItem;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onSend: (reply: string) => void;
}) {
  const [draft, setDraft] = useState(() => replyDrafts.get(item.id) ?? item.suggestion?.replyDraft ?? "");
  const formId = useId();
  const inputId = useId();
  return (
    <Modal title={`${t("回复 ·")} ${item.title}`} width={520} onClose={onClose}
      footer={<>
        <button type="button" className="ghost-button" disabled={busy} onClick={onClose}>{t("取消")}</button>
        <button type="submit" form={formId} className="primary-button"
          disabled={!draft.trim()} aria-disabled={busy || undefined}>
          {t(busy ? "发送中" : "发送回复")}
        </button>
      </>}>
      <form id={formId} onSubmit={(event) => {
        event.preventDefault();
        if (!busy && draft.trim()) onSend(draft.trim());
      }}>
        <label className="field-label" htmlFor={inputId}>{t("回复内容")}</label>
        <textarea id={inputId} className="textarea inbox-reply-input" autoFocus readOnly={busy}
          value={draft} placeholder={t("写回复…")} onChange={(event) => {
            const value = event.target.value;
            replyDrafts.set(item.id, value);
            setDraft(value);
          }} />
        <p className="inbox-reply-hint">
          {t("飞书来源会通过绑定的 lark-cli Bot 真正回复到原消息；其他来源只记录回复动作。")}
        </p>
        {error ? <p className="inbox-dialog-error" role="alert">{error}</p> : null}
      </form>
    </Modal>
  );
}

function containDialogTab(event: KeyboardEvent<HTMLDivElement>) {
  if (event.key !== "Tab" || event.defaultPrevented) return;
  const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("button:enabled, input:enabled, textarea:enabled"));
  const first = controls[0];
  const last = controls.at(-1);
  const focused = document.activeElement;
  if (event.shiftKey ? focused === first : focused === last) {
    event.preventDefault();
    (event.shiftKey ? last : first)?.focus();
  }
}

export function InboxView({ onOpenTodo }: { onOpenTodo: (todo: Todo) => void }) {
  const { bootstrap, rpc, toast, onEvent } = useApp();
  const [filter, setFilter] = useState<InboxFilter>("messages");
  const [sourceFilter, setSourceFilter] = useState<InboxSource>("all");
  const [search, setSearch] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [undoId, setUndoId] = useState<string | null>(null);
  const [dialog, setDialog] = useState<MessageDialog | null>(null);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const inFlight = useRef(new Set<string>());
  const [busyIds, setBusyIds] = useState(() => new Set<string>());
  const pageRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const activeFilterRef = useRef<HTMLButtonElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const undoRef = useRef<HTMLButtonElement>(null);
  const returnPosition = useRef<(ItemFocus & { scrollTop: number }) | null>(null);
  const lastItemFocus = useRef<ItemFocus | null>(null);
  const dialogOpener = useRef<ItemFocus | null>(null);

  const inbox = (bootstrap?.inbox ?? []).map(localizeReminder);
  const selected = inbox.find((item) => item.id === selectedId);
  const undoItem = inbox.find((item) =>
    item.id === undoId && (inboxSection(item) === "archive" || busyIds.has(item.id))
  );
  const openTodos = new Map((bootstrap?.todos ?? []).map((todo) => [todo.id, todo]));
  const linkedTodo = selected?.todoId ? openTodos.get(selected.todoId) : undefined;
  const counts = { pending: 0, processed: 0, snoozed: 0, archive: 0 };
  const terms = inboxSearchTerms(search);
  const items: InboxItem[] = [];
  for (const item of inbox) {
    if (sourceFilter !== "all" && inboxSource(item) !== sourceFilter) continue;
    if (terms.length && !matchesInboxSearch(item, terms, sourceLabel(item.source))) continue;
    const section = inboxSection(item);
    counts[section] += 1;
    if (filter === "messages" ? section === "archive" : section !== filter) continue;
    items.push(item);
  }
  items.sort((a, b) => compareInboxItems(a, b, filter));
  const archiveOnly = filter === "messages" && items.length === 0 && counts.archive > 0;
  const emptyTitle = terms.length || sourceFilter !== "all" ? "没有匹配的消息" : archiveOnly ? "没有未归档的消息"
    : filters.find((entry) => entry.id === filter)?.empty ?? "收件箱是空的";

  useEffect(() => onEvent((event) => {
    // The action response and the Inbox broadcast can reach the renderer in either order.
    if (event.type === "inboxUpserted" && inboxSection(event.item) !== "archive") {
      setUndoId((id) => id === event.item.id ? null : id);
    } else if (event.type === "bootstrap") {
      setUndoId((id) => id && event.bootstrap.inbox.some(
        (item) => item.id === id && inboxSection(item) === "archive"
      ) ? id : null);
    }
  }), [onEvent]);

  function messageButtons() {
    return Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>("[data-message-id]") ?? []);
  }

  function restoreItemFocus({ id, index, button }: ItemFocus) {
    if (button?.isConnected) {
      button.focus();
      return;
    }
    const rows = messageButtons();
    const row = rows.find((candidate) => candidate.dataset.messageId === id);
    const replacement = replacementActions[button?.dataset.inboxAction ?? ""];
    const scope = selected ? pageRef.current : row?.closest(".inbox-item");
    const nextAction = replacement && scope?.querySelector<HTMLButtonElement>(`[data-inbox-action="${replacement}"]`);
    const nearby = rows[Math.max(0, Math.min(index, rows.length - 1))];
    const fallback = selected ? backRef.current : row ?? nearby ?? undoRef.current ?? activeFilterRef.current;
    (nextAction || fallback)?.focus();
  }

  useLayoutEffect(() => {
    if (selected) {
      backRef.current?.focus();
      return;
    }
    const position = returnPosition.current;
    const list = listRef.current;
    if (position && list) {
      list.scrollTop = position.scrollTop;
      returnPosition.current = null;
      restoreItemFocus(position);
    }
  }, [selected?.id]);

  useLayoutEffect(() => {
    if (dialog) return;
    const focus = dialogOpener.current ?? lastItemFocus.current;
    if (!focus || inFlight.current.has(focus.id) || (!dialogOpener.current && focus.button?.isConnected)) return;
    dialogOpener.current = null;
    lastItemFocus.current = null;
    // An asynchronous update may finish after the user has moved to a different control.
    if (document.activeElement === document.body) restoreItemFocus(focus);
  });

  function rememberItemFocus(event: FocusEvent<HTMLDivElement>) {
    const button = event.target;
    const id = button.closest<HTMLElement>("[data-inbox-item]")?.dataset.inboxItem;
    lastItemFocus.current = id && button instanceof HTMLButtonElement
      ? { id, index: items.findIndex((item) => item.id === id), button }
      : null;
  }

  function moveBetweenMessages(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
        event.nativeEvent.isComposing || event.keyCode === 229) return;
    const rows = messageButtons();
    const current = rows.indexOf(event.currentTarget);
    let next: number;
    switch (event.key) {
      case "ArrowUp": next = Math.max(0, current - 1); break;
      case "ArrowDown": next = Math.min(rows.length - 1, current + 1); break;
      case "Home": next = 0; break;
      case "End": next = rows.length - 1; break;
      default: return;
    }
    event.preventDefault();
    rows[next]?.focus();
  }

  function openMessage(item: InboxItem) {
    returnPosition.current = {
      id: item.id, index: items.findIndex((entry) => entry.id === item.id),
      scrollTop: listRef.current?.scrollTop ?? 0,
    };
    setSelectedId(item.id);
    if (item.status === "unread") void act(item, "read", { quiet: true }).catch(() => undefined);
  }

  function handleAction(item: InboxItem, action: InboxControl, button: HTMLButtonElement) {
    if (inFlight.current.has(item.id)) return;
    if (action === "openTodo") {
      const todo = item.todoId && openTodos.get(item.todoId);
      if (todo) onOpenTodo(todo);
      return;
    }
    const focus = { id: item.id, index: items.findIndex((entry) => entry.id === item.id), button };
    if (action === "snooze" || action === "reply") {
      dialogOpener.current = focus;
      setDialogError(null);
      setDialog({ kind: action, item });
    } else {
      if (document.activeElement === button) lastItemFocus.current = focus;
      void act(item, action).catch(() => undefined);
    }
  }

  async function act(item: InboxItem, action: InboxAction, extra?: { reply?: string; snoozeUntil?: string; quiet?: boolean }) {
    if (inFlight.current.has(item.id)) return false;
    inFlight.current.add(item.id);
    setBusyIds(new Set(inFlight.current));
    try {
      const result = await rpc<InboxItem>("inbox.act", {
        id: item.id,
        action,
        ...(action === "todo" ? {
          groupId: item.suggestion?.groupId ?? null,
          priority: item.suggestion?.priority ?? null,
          quadrant: item.suggestion?.quadrant ?? null,
        } : {}),
        reply: extra?.reply,
        snoozeUntil: extra?.snoozeUntil,
      });
      if (result?.id !== item.id || !actionApplied(result, action, extra?.snoozeUntil)) {
        const message = t("消息状态已变化，未能确认操作已生效。");
        if (action !== "reply" && action !== "snooze") toast(message, "warning");
        throw new Error(message);
      }
      if (action === "archive") {
        if (item.status === "snoozed") {
          toast(t("已归档，原提醒已清除"), "success");
        } else {
          setUndoId(item.id);
        }
        setSelectedId((id) => id === item.id ? null : id);
      } else {
        if (action === "restore") setUndoId((id) => id === item.id ? null : id);
        if (action === "unread") setSelectedId((id) => id === item.id ? null : id);
        if (!extra?.quiet) toast(t(actionFeedback[action]), "success");
      }
      return true;
    } finally {
      inFlight.current.delete(item.id);
      setBusyIds(new Set(inFlight.current));
    }
  }

  function undoArchive() {
    if (undoItem && inboxSection(undoItem) === "archive") {
      void act(undoItem, "restore").catch(() => undefined);
    }
  }

  function archiveShortcut(event: KeyboardEvent<HTMLDivElement>) {
    const key = event.key.toLowerCase();
    if (key !== "e" && key !== "z") return;
    if (event.defaultPrevented || event.repeat || event.nativeEvent.isComposing || event.keyCode === 229 ||
        event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || dialog ||
        document.querySelector('[aria-modal="true"], dialog:modal')) return;
    const target = event.target;
    if (target instanceof HTMLElement &&
        (target.isContentEditable || target.closest('input, textarea, select, [role="textbox"], .inbox-search'))) return;

    if (key === "z") {
      if (!undoItem) return;
      event.preventDefault();
      undoArchive();
    } else if (target instanceof HTMLElement && pageRef.current?.contains(target)) {
      const scope = target.closest<HTMLElement>(".inbox-item, .inbox-detail-toolbar, .inbox-detail");
      const item = (selected ? [selected] : items).find((entry) => entry.id === scope?.dataset.inboxItem);
      if (!item || inboxSection(item) === "archive") return;
      event.preventDefault();
      void act(item, "archive").catch(() => undefined);
    }
  }

  function closeDialog() {
    if (dialog && !inFlight.current.has(dialog.item.id)) setDialog(null);
  }

  async function submitDialog(extra: { reply?: string; snoozeUntil?: string }) {
    if (!dialog || inFlight.current.has(dialog.item.id)) return;
    setDialogError(null);
    try {
      if (await act(dialog.item, dialog.kind, extra)) {
        if (dialog.kind === "reply") replyDrafts.delete(dialog.item.id);
        setDialog(null);
      }
    } catch (error) {
      setDialogError(t(error instanceof Error ? error.message : String(error)));
    }
  }

  function updateSearch(value: string) {
    setSearch(value);
    if (listRef.current) listRef.current.scrollTop = 0;
  }

  function updateFilter(value: InboxFilter) {
    setFilter(value);
    if (listRef.current) listRef.current.scrollTop = 0;
  }

  const emptyAction = archiveOnly ? (
    <button type="button" className="ghost-button" onClick={() => {
      updateFilter("archive");
      pageRef.current?.querySelector<HTMLButtonElement>('[data-inbox-filter="archive"]')?.focus();
    }}>{t("查看归档")}</button>
  ) : terms.length ? (
    <button type="button" className="ghost-button" onClick={() => {
      updateSearch("");
      searchRef.current?.focus();
    }}>{t("清除搜索")}</button>
  ) : null;

  return (
    <>
      <div className="page inbox-page" ref={pageRef} inert={!!dialog} onFocus={rememberItemFocus}
        onKeyDown={(event) => {
          if (selected && event.key === "Escape" && !event.defaultPrevented && !event.nativeEvent.isComposing &&
              event.keyCode !== 229 && !document.querySelector('[aria-modal="true"], dialog:modal')) {
            event.preventDefault();
            setSelectedId(null);
          }
          archiveShortcut(event);
        }}>
        {selected ? (
          <>
            <div className="page-header inbox-detail-toolbar" data-inbox-item={selected.id}>
              <button type="button" className="inbox-back" ref={backRef} onClick={() => setSelectedId(null)}>
                <span aria-hidden="true">←</span> {" " + t("返回收件箱")}
              </button>
              <InboxActions item={selected} onAction={handleAction} busy={busyIds.has(selected.id)} />
            </div>
            <div className="page-body">
              <article className="inbox-detail" aria-labelledby="inbox-subject" data-inbox-item={selected.id} tabIndex={-1}>
                <h1 id="inbox-subject">{selected.title}</h1>
                <div className="inbox-detail-meta">
                  <span className={`source-chip inbox-source ${sourceClass(selected.source)}`}>
                    {sourceLabel(selected.source)}
                  </span>
                  {selected.sender ? <strong>{selected.sender}</strong> : null}
                  {inboxSection(selected) === "pending" ? <span className="chip dim">{t("待处理")}</span> : null}
                  <span className="chip dim">
                    {selected.status === "snoozed" && selected.snoozeUntil
                      ? t("稍后至 {0}", dateTime(selected.snoozeUntil)) : t(statusLabel[selected.status])}
                  </span>
                  {selected.archived && selected.status !== "archived" ? (
                    <span className="chip dim">{t("已归档")}</span>
                  ) : null}
                  {linkedTodo ? (
                    <button type="button" className="inbox-back" data-inbox-action="openTodo" onClick={() => onOpenTodo(linkedTodo)}>
                      {t("查看 Todo")}
                    </button>
                  ) : selected.todoId ? (
                    <span className="chip dim">{t("已关联 Todo")}</span>
                  ) : null}
                  <time dateTime={selected.receivedAt}>{dateTime(selected.receivedAt)}</time>
                </div>
                {selected.suggestion ? (
                  <p className="inbox-detail-suggestion">{t("分拣建议 ·") + " "} {selected.suggestion.reason}</p>
                ) : null}
                <div className="inbox-detail-body">{selected.body}</div>
              </article>
            </div>
          </>
        ) : (
          <>
            <header className="list-pane-header">
              <div className="list-header">
                <div className="list-title-line">
                  <h1>{t("收件箱")}</h1>
                </div>
              </div>
              <div className="list-toolbar">
                <SearchField
                  className="list-search inbox-search"
                  inputRef={searchRef}
                  label={t("搜索消息")}
                  value={search}
                  onChange={updateSearch}
                >
                  <span className="list-search-icon" aria-hidden="true" />
                </SearchField>
                <select className="inbox-source-filter" aria-label={t("消息来源")} value={sourceFilter}
                  onChange={(event) => {
                    setSourceFilter(event.currentTarget.value as InboxSource);
                    if (listRef.current) listRef.current.scrollTop = 0;
                  }}>
                  {Object.entries(sourceFilters).map(([id, label]) => <option key={id} value={id}>{t(label)}</option>)}
                </select>
              </div>
              <div className="inbox-filters" role="group" aria-label={t("收件箱筛选")}>
                {filters.map(({ id, label }) => (
                  <button
                    key={id}
                    type="button"
                    data-inbox-filter={id}
                    ref={id === filter ? activeFilterRef : undefined}
                    aria-pressed={id === filter}
                    onClick={() => updateFilter(id)}
                  >
                    {t(label)}
                    <span className="inbox-filter-count">
                      {id === "messages" ? counts.pending + counts.snoozed + counts.processed : counts[id]}
                    </span>
                  </button>
                ))}
              </div>
            </header>
            <div className="page-body inbox-list" ref={listRef}>
              {items.length === 0 ? (
                <EmptyState icon="inbox" title={t(emptyTitle)} action={emptyAction}>
                  {!terms.length && sourceFilter === "all" && filter === "messages" && inbox.length === 0
                    ? t("接上飞书或 GitHub 后，新消息会先出现在这里；也可以先用「快速录入」记一条。")
                    : null}
                </EmptyState>
              ) : items.map((item) => {
                const unread = item.status === "unread";
                const section = inboxSection(item);
                const platform = t(sourceKindLabel[item.source.kind]);
                const sender = item.sender?.trim();
                const preview = inboxPreview(item);
                const snoozeUntil = item.status === "snoozed" ? item.snoozeUntil : null;
                const outcome = snoozeUntil ? "稍后至"
                  : item.status === "replied" || item.status === "snoozed" ? statusLabel[item.status]
                  : hasConvertedTodo(item) ? statusLabel.converted : item.todoId ? "Todo 提醒" : statusLabel[item.status];
                const shownTime = snoozeUntil || item.receivedAt;
                const summaryStatus = snoozeUntil ? t("稍后至 {0}", dateTime(snoozeUntil)) : t(outcome);
                const label = [platform, sender, item.title, section === "pending" ? t("待处理") : null,
                  summaryStatus, section === "pending" && item.todoId ? t(statusLabel[item.status]) : null]
                  .filter(Boolean).join(" · ");
                return (
                  <div className={`inbox-item${unread ? " unread" : ""}`} key={item.id} data-inbox-item={item.id}>
                    <button
                      type="button"
                      className="inbox-message-trigger"
                      data-message-id={item.id}
                      aria-label={label}
                      aria-keyshortcuts={section === "archive" ? "ArrowUp ArrowDown Home End" : "ArrowUp ArrowDown Home End E"}
                      onKeyDown={moveBetweenMessages}
                      onClick={() => openMessage(item)}
                    >
                      <span className="inbox-origin">
                        <span className={`source-chip inbox-source ${sourceClass(item.source)}`} data-tooltip={sourceLabel(item.source)}>
                          {platform}
                        </span>
                        {sender ? <span className="inbox-sender" data-tooltip={sender} data-tooltip-overflow="">{sender}</span> : null}
                      </span>
                      <span className="inbox-summary">
                        <span className="inbox-subject">{item.title}</span>
                        {preview ? <span className="inbox-preview"> — {preview}</span> : null}
                      </span>
                      <span className={`inbox-row-meta${snoozeUntil ? " snooze-time" : ""}`}>
                        <span className="inbox-outcome">{t(outcome)}</span>
                        <time className="inbox-row-time" dateTime={shownTime} data-tooltip={dateTime(shownTime)}>
                          {snoozeUntil ? dateTime(snoozeUntil) : relativeTime(item.receivedAt)}
                        </time>
                      </span>
                    </button>
                    <div className="inbox-row-end">
                      <InboxActions item={item} onAction={handleAction} busy={busyIds.has(item.id)} compact
                        canOpenTodo={!!item.todoId && openTodos.has(item.todoId)} />
                    </div>
                  </div>
                );
              })}
            </div>
          </>
        )}
        {undoItem ? (
          <div className="inbox-undo" data-inbox-item={undoItem.id}>
            <span role="status">{t("已归档「{0}」", undoItem.title)}</span>
            <button type="button" className="ghost-button" ref={undoRef}
              aria-keyshortcuts="Z" aria-disabled={busyIds.has(undoItem.id) || undefined} onClick={undoArchive}>
              {t("撤销归档")}
            </button>
          </div>
        ) : null}
      </div>
      {dialog ? (
        <div className="inbox-dialog" onKeyDown={containDialogTab}>
          {dialog.kind === "snooze" ? (
            <SnoozeDialog item={dialog.item} busy={busyIds.has(dialog.item.id)} error={dialogError}
              onClose={closeDialog} onSave={(snoozeUntil) => void submitDialog({ snoozeUntil })} />
          ) : (
            <ReplyDialog item={dialog.item} busy={busyIds.has(dialog.item.id)} error={dialogError}
              onClose={closeDialog} onSend={(reply) => void submitDialog({ reply })} />
          )}
        </div>
      ) : null}
    </>
  );
}
