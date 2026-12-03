import { t } from "../lib/i18n";
import { useId, useLayoutEffect, useRef, useState } from "react";
import type { InboxItem, InboxStatus, Todo } from "../protocol";
import { useApp } from "../state";
import { dateTime, relativeTime, sourceClass, sourceKindLabel, sourceLabel } from "../lib/format";
import { hasConvertedTodo, inboxPreview, inboxSection } from "../lib/inbox";
import { futureInstant, inOneHour, localDateTimeInput } from "../lib/schedule";
import { ScheduleTimeField } from "./ScheduleTimeField";
import { SearchField } from "./SearchField";
import { EmptyState, Modal } from "./ui";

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
  { id: "messages", label: "消息列表", empty: "收件箱是空的" },
  { id: "pending", label: "待处理", empty: "没有待处理的消息" },
  { id: "snoozed", label: "稍后", empty: "没有稍后提醒的消息" },
  { id: "processed", label: "已处理", empty: "没有已处理的消息" },
  { id: "archive", label: "归档", empty: "没有归档的消息" },
] as const;

type InboxFilter = (typeof filters)[number]["id"];
type InboxAction = "read" | "unread" | "archive" | "restore" | "snooze" | "unsnooze" | "todo" | "reply";

const actionAppearance: Record<InboxAction, { label: string; glyph: string }> = {
  read: { label: "标记已读", glyph: "✓" },
  unread: { label: "标记未读", glyph: "" },
  archive: { label: "归档", glyph: "↓" },
  restore: { label: "移回收件箱", glyph: "↑" },
  snooze: { label: "稍后提醒", glyph: "" },
  unsnooze: { label: "恢复为未读", glyph: "" },
  todo: { label: "转为 Todo", glyph: "+" },
  reply: { label: "回复", glyph: "" },
};

const actionFeedback: Record<InboxAction, string> = {
  read: "已标记已读",
  unread: "已标记未读",
  archive: "已归档",
  restore: "已移回收件箱",
  snooze: "已稍后",
  unsnooze: "已标记未读",
  todo: "已转成 Todo",
  reply: "已回复",
};

function InboxActions({
  item,
  onAction,
  busy,
  compact = false,
}: {
  item: InboxItem;
  onAction: (item: InboxItem, action: InboxAction) => void;
  busy: boolean;
  compact?: boolean;
}) {
  const section = inboxSection(item);
  const actions: InboxAction[] = [];
  if (item.status !== "replied" && item.source.kind === "lark") actions.push("reply");
  if (item.status === "unread") actions.push("read");
  if (item.status === "read") actions.push("unread");
  if (section === "pending" || section === "snoozed") actions.push("snooze");
  if (section === "snoozed") actions.push("unsnooze");
  actions.push(section === "archive" ? "restore" : "archive");
  if (!item.todoId && item.status !== "converted") actions.push("todo");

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
            aria-label={compact ? t(label) : undefined}
            data-tooltip={compact ? t(label) : undefined}
            disabled={busy}
            onClick={() => onAction(item, action)}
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

function SnoozeDialog({ item, busy, onClose, onSave }: {
  item: InboxItem;
  busy: boolean;
  onClose: () => void;
  onSave: (snoozeUntil: string) => void;
}) {
  const { toast } = useApp();
  const [time, setTime] = useState(() => item.snoozeUntil && Date.parse(item.snoozeUntil) > Date.now()
    ? localDateTimeInput(new Date(item.snoozeUntil)) : inOneHour());
  const valid = Boolean(futureInstant(time));
  const formId = useId();
  return (
    <Modal title={t("稍后提醒")} width={400} onClose={() => { if (!busy) onClose(); }}
      footer={<>
        <button type="button" className="ghost-button" disabled={busy} onClick={onClose}>{t("取消")}</button>
        <button type="submit" form={formId} className="primary-button" disabled={busy || !valid}>
          {t(busy ? "保存中…" : "设置提醒")}
        </button>
      </>}>
      <div className="settings-detail-text">{item.title}</div>
      <form id={formId} onSubmit={(event) => {
        event.preventDefault();
        if (busy) return;
        const instant = futureInstant(time);
        if (instant) onSave(instant);
        else toast(t("请选择未来有效的本地时间。"), "warning");
      }}>
        <ScheduleTimeField label={t("提醒时间")} value={time} onChange={setTime}
          invalid={!valid} disabled={busy} autoFocus />
      </form>
    </Modal>
  );
}

export function InboxView({ onOpenTodo }: { onOpenTodo: (todo: Todo) => void }) {
  const { bootstrap, rpc, refresh, toast } = useApp();
  const [filter, setFilter] = useState<InboxFilter>("messages");
  const [search, setSearch] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [snoozeFor, setSnoozeFor] = useState<InboxItem | null>(null);
  const [busyIds, setBusyIds] = useState(() => new Set<string>());
  const [replyFor, setReplyFor] = useState<InboxItem | null>(null);
  const [reply, setReply] = useState("");
  const listRef = useRef<HTMLDivElement>(null);
  const listHeadingRef = useRef<HTMLHeadingElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const returnPosition = useRef<{ id: string; scrollTop: number } | null>(null);

  const inbox = (bootstrap?.inbox ?? []).map(localizeReminder);
  const selected = inbox.find((item) => item.id === selectedId);
  const emptyTitle = filters.find((entry) => entry.id === filter)?.empty ?? "收件箱是空的";
  const linkedTodo = selected?.todoId
    ? bootstrap?.todos.find((todo) => todo.id === selected.todoId && todo.status !== "archived")
    : undefined;
  const counts = { pending: 0, processed: 0, snoozed: 0, archive: 0 };
  const query = search.trim().toLocaleLowerCase();
  const items: InboxItem[] = [];
  for (const item of inbox) {
    const section = inboxSection(item);
    counts[section] += 1;
    if (filter === "messages" ? section === "archive" : section !== filter) continue;
    if (query && ![item.title, item.body, item.sender, sourceLabel(item.source)].some(
      (value) => value?.toLocaleLowerCase().includes(query)
    )) continue;
    items.push(item);
  }
  items.sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));

  useLayoutEffect(() => {
    if (selected?.id) {
      backRef.current?.focus();
      return;
    }
    const position = returnPosition.current;
    const list = listRef.current;
    if (position && list) {
      const row = list.querySelector<HTMLButtonElement>(`[data-message-id="${CSS.escape(position.id)}"]`);
      (row ?? listHeadingRef.current)?.focus({ preventScroll: true });
      list.scrollTop = position.scrollTop;
      returnPosition.current = null;
    }
  }, [selected?.id]);

  function openMessage(item: InboxItem) {
    returnPosition.current = { id: item.id, scrollTop: listRef.current?.scrollTop ?? 0 };
    setSelectedId(item.id);
    if (item.status === "unread") void act(item, "read", { quiet: true });
  }

  function handleAction(item: InboxItem, action: InboxAction) {
    if (action === "snooze") setSnoozeFor(item);
    else if (action === "reply") {
      setReplyFor(item);
      setReply(item.suggestion?.replyDraft ?? "");
    } else void act(item, action);
  }

  async function act(item: InboxItem, action: InboxAction, extra?: { reply?: string; snoozeUntil?: string; quiet?: boolean }) {
    if (busyIds.has(item.id)) return false;
    setBusyIds((current) => new Set(current).add(item.id));
    try {
      await rpc("inbox.act", {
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
      if (!extra?.quiet) toast(t(actionFeedback[action]), "success");
      if (action === "todo") {
        // inboxUpserted carries the link. Fetch the newly converted Todo for navigation.
        await refresh().catch(() => toast(t("Todo 已创建，暂时无法刷新列表。"), "warning"));
      }
      return true;
    } catch {
      // handled by rpc
      return false;
    } finally {
      setBusyIds((current) => {
        const next = new Set(current);
        next.delete(item.id);
        return next;
      });
    }
  }

  return (
    <div className="page">
      {selected ? (
        <>
          <div className="page-header inbox-detail-toolbar">
            <button type="button" className="inbox-back" ref={backRef} onClick={() => setSelectedId(null)}>
              <span aria-hidden="true">←</span> {" " + t("返回收件箱")}
            </button>
            <InboxActions item={selected} onAction={handleAction} busy={busyIds.has(selected.id)} />
          </div>
          <div className="page-body">
            <article className="inbox-detail" aria-labelledby="inbox-subject">
              <h1 id="inbox-subject">{selected.title}</h1>
              <div className="inbox-detail-meta">
                <span className={`source-chip inbox-source ${sourceClass(selected.source)}`}>
                  {sourceLabel(selected.source)}
                </span>
                {selected.sender ? <strong>{selected.sender}</strong> : null}
                <span className="chip dim">
                  {selected.status === "snoozed" && selected.snoozeUntil
                    ? t("稍后至 {0}", dateTime(selected.snoozeUntil)) : t(statusLabel[selected.status])}
                </span>
                {selected.archived && selected.status !== "archived" ? (
                  <span className="chip dim">{t("已归档")}</span>
                ) : null}
                {linkedTodo ? (
                  <button type="button" className="inbox-back" onClick={() => onOpenTodo(linkedTodo)}>
                    {t("查看 Todo")}
                  </button>
                ) : selected.todoId && selected.status !== "converted" ? (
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
                <h1 ref={listHeadingRef} tabIndex={-1}>{t("收件箱")}</h1>
              </div>
            </div>
            <div className="list-toolbar">
              <SearchField
                className="list-search inbox-search"
                label={t("搜索消息")}
                value={search}
                onChange={(value) => {
                  setSearch(value);
                  if (listRef.current) listRef.current.scrollTop = 0;
                }}
              >
                <span className="list-search-icon" aria-hidden="true" />
              </SearchField>
            </div>
            <div className="inbox-filters" role="group" aria-label={t("收件箱筛选")}>
              {filters.map(({ id, label }) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={id === filter}
                  onClick={() => {
                    setFilter(id);
                    if (listRef.current) listRef.current.scrollTop = 0;
                  }}
                >
                  {t(label)}
                  {id !== "messages" ? <span className="inbox-filter-count">{counts[id]}</span> : null}
                </button>
              ))}
            </div>
          </header>
          <div className="page-body inbox-list" ref={listRef}>
            {items.length === 0 ? (
              <EmptyState icon="📥" title={t(query ? "没有匹配的消息" : emptyTitle)}>
                {!query && filter === "messages" && inbox.length === 0
                  ? t("接上飞书或 GitHub 后，新消息会先出现在这里；也可以先用「快速录入」记一条。")
                  : null}
              </EmptyState>
            ) : items.map((item) => {
              const unread = item.status === "unread";
              const platform = t(sourceKindLabel[item.source.kind]);
              const sender = item.sender?.trim();
              const preview = inboxPreview(item);
              const snoozeUntil = item.status === "snoozed" ? item.snoozeUntil : null;
              const outcome = snoozeUntil ? "稍后至"
                : item.status === "replied" || item.status === "snoozed" ? statusLabel[item.status]
                : hasConvertedTodo(item) ? statusLabel.converted : item.todoId ? "Todo 提醒" : null;
              const shownTime = snoozeUntil || item.receivedAt;
              return (
                <div className={`inbox-item${unread ? " unread" : ""}`} key={item.id}>
                  <button
                    type="button"
                    className="inbox-message-trigger"
                    data-message-id={item.id}
                    aria-label={[unread ? t("未读") : null, platform, sender, item.title, outcome && t(outcome), snoozeUntil && dateTime(snoozeUntil)].filter(Boolean).join(" · ")}
                    onClick={() => openMessage(item)}
                  >
                    <span className="inbox-origin">
                      <span className={`source-chip inbox-source ${sourceClass(item.source)}`} title={sourceLabel(item.source)}>
                        {platform}
                      </span>
                      {sender ? <span className="inbox-sender" title={sender}>{sender}</span> : null}
                    </span>
                    <span className="inbox-summary">
                      <span className="inbox-subject">{item.title}</span>
                      {preview ? <span className="inbox-preview"> — {preview}</span> : null}
                    </span>
                    <span className={`inbox-row-meta${snoozeUntil ? " snooze-time" : ""}`}>
                      <span className="inbox-outcome">{outcome && t(outcome)}</span>
                      <time className="inbox-row-time" dateTime={shownTime} title={dateTime(shownTime)}>
                        {snoozeUntil ? dateTime(snoozeUntil) : relativeTime(item.receivedAt)}
                      </time>
                    </span>
                  </button>
                  <div className="inbox-row-end">
                    <InboxActions item={item} onAction={handleAction} busy={busyIds.has(item.id)} compact />
                  </div>
                </div>
              );
            })}
          </div>
        </>
      )}

      {snoozeFor ? (
        <SnoozeDialog item={snoozeFor} busy={busyIds.has(snoozeFor.id)} onClose={() => setSnoozeFor(null)}
          onSave={async (snoozeUntil) => {
            if (await act(snoozeFor, "snooze", { snoozeUntil })) setSnoozeFor(null);
          }} />
      ) : null}
      {replyFor ? (
        <Modal
          title={`${t("回复 ·")} ${replyFor.title}`}
          width={520}
          onClose={() => setReplyFor(null)}
          footer={
            <>
              <button className="ghost-button" onClick={() => setReplyFor(null)}>
                {t("取消")}
              </button>
              <button
                className="primary-button"
                disabled={busyIds.has(replyFor.id)}
                onClick={async () => {
                  if (await act(replyFor, "reply", { reply })) setReplyFor(null);
                }}
              >
                {t("记录回复")}
              </button>
            </>
          }
        >
          <div className="field-label">{t("回复内容")}</div>
          <textarea
            className="textarea"
            style={{ minHeight: 120 }}
            value={reply}
            onChange={(event) => setReply(event.target.value)}
            placeholder={t("写回复…")}
          />
          <div style={{ color: "var(--muted)", fontSize: "0.88rem", lineHeight: 1.6 }}>
            {t("飞书来源会通过绑定的 lark-cli Bot 真正回复到原消息；其他来源只记录回复动作。")}
          </div>
        </Modal>
      ) : null}
    </div>
  );
}
