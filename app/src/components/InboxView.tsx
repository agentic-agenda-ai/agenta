import { t } from "../lib/i18n";
import { useLayoutEffect, useRef, useState } from "react";
import type { InboxItem, InboxStatus, Todo } from "../protocol";
import { useApp } from "../state";
import { dateTime, relativeTime, sourceClass, sourceKindLabel, sourceLabel } from "../lib/format";
import { inboxPreview, inboxSection } from "../lib/inbox";
import { EmptyState, Modal } from "./ui";

const statusLabel: Record<InboxStatus, string> = {
  unread: "未读",
  read: "已读",
  converted: "已转 Todo",
  replied: "已回复",
  snoozed: "稍后",
  archived: "已归档",
};

const filters = [
  { id: "messages", label: "消息列表", empty: "收件箱是空的" },
  { id: "pending", label: "待处理", empty: "没有待处理的消息" },
  { id: "processed", label: "已处理", empty: "没有已处理的消息" },
  { id: "archive", label: "归档", empty: "没有归档的消息" },
] as const;

type InboxFilter = (typeof filters)[number]["id"];
type InboxAction = "read" | "unread" | "archive" | "restore" | "snooze" | "todo" | "reply";

const actionAppearance: Record<InboxAction, { label: string; glyph: string }> = {
  read: { label: "标记已读", glyph: "✓" },
  unread: { label: "标记未读", glyph: "" },
  archive: { label: "归档", glyph: "↓" },
  restore: { label: "移回收件箱", glyph: "↑" },
  snooze: { label: "稍后", glyph: "" },
  todo: { label: "转为 Todo", glyph: "+" },
  reply: { label: "回复", glyph: "" },
};

const actionFeedback: Record<InboxAction, string> = {
  read: "已标记已读",
  unread: "已标记未读",
  archive: "已归档",
  restore: "已移回收件箱",
  snooze: "已稍后",
  todo: "已转成 Todo",
  reply: "已回复",
};

function InboxActions({
  item,
  onAction,
  onReply,
  compact = false,
}: {
  item: InboxItem;
  onAction: (item: InboxItem, action: InboxAction) => void;
  onReply: (item: InboxItem) => void;
  compact?: boolean;
}) {
  const section = inboxSection(item);
  const actions: InboxAction[] = [];
  if (item.status !== "replied" && item.source.kind === "lark") actions.push("reply");
  if (item.status === "unread") actions.push("read");
  if (item.status === "read") actions.push("unread");
  if (section === "pending" && item.status !== "snoozed") actions.push("snooze");
  actions.push(section === "archive" ? "restore" : "archive");
  if (!item.todoId && item.status !== "converted") actions.push("todo");

  return (
    <div className="inbox-actions" role="group" aria-label={item.title + t("的操作")}>
      {actions.map((action) => {
        const { label, glyph } = actionAppearance[action];
        return (
          <button
            key={action}
            type="button"
            className={action === "todo" ? "primary" : undefined}
            aria-label={compact ? t(label) : undefined}
            title={compact ? t(label) : undefined}
            onClick={() => action === "reply" ? onReply(item) : onAction(item, action)}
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

export function InboxView({ onOpenTodo }: { onOpenTodo: (todo: Todo) => void }) {
  const { bootstrap, rpc, refresh, toast } = useApp();
  const [filter, setFilter] = useState<InboxFilter>("messages");
  const [search, setSearch] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [replyFor, setReplyFor] = useState<InboxItem | null>(null);
  const [reply, setReply] = useState("");
  const listRef = useRef<HTMLDivElement>(null);
  const listHeadingRef = useRef<HTMLHeadingElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const returnPosition = useRef<{ id: string; scrollTop: number } | null>(null);

  const inbox = bootstrap?.inbox ?? [];
  const selected = inbox.find((item) => item.id === selectedId);
  const emptyTitle = filters.find((entry) => entry.id === filter)?.empty ?? "收件箱是空的";
  const linkedTodo = selected?.todoId
    ? bootstrap?.todos.find((todo) => todo.id === selected.todoId && todo.status !== "archived")
    : undefined;
  const counts = { pending: 0, processed: 0, archive: 0 };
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

  function openReply(item: InboxItem) {
    setReplyFor(item);
    setReply(item.suggestion?.replyDraft ?? "");
  }

  async function act(item: InboxItem, action: InboxAction, extra?: { reply?: string; quiet?: boolean }) {
    try {
      await rpc("inbox.act", {
        id: item.id,
        action,
        groupId: item.suggestion?.groupId ?? null,
        priority: item.suggestion?.priority ?? null,
        quadrant: item.suggestion?.quadrant ?? null,
        reply: extra?.reply ?? null,
      });
      await refresh();
      if (!extra?.quiet) toast(t(actionFeedback[action]), "success");
      return true;
    } catch {
      // handled by rpc
      return false;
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
            <InboxActions item={selected} onAction={act} onReply={openReply} />
          </div>
          <div className="page-body">
            <article className="inbox-detail" aria-labelledby="inbox-subject">
              <h1 id="inbox-subject">{selected.title}</h1>
              <div className="inbox-detail-meta">
                <span className={`source-chip inbox-source ${sourceClass(selected.source)}`}>
                  {sourceLabel(selected.source)}
                </span>
                {selected.sender ? <strong>{selected.sender}</strong> : null}
                <span className="chip dim">{t(statusLabel[selected.status])}</span>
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
          <div className="page-header inbox-list-header">
            <h1 ref={listHeadingRef} tabIndex={-1}>{t("收件箱")}</h1>
            <label className="todo-search inbox-search">
              <span className="todo-search-icon" aria-hidden="true" />
              <input
                type="search"
                aria-label={t("搜索消息")}
                placeholder={t("搜索消息")}
                value={search}
                onChange={(event) => {
                  setSearch(event.target.value);
                  if (listRef.current) listRef.current.scrollTop = 0;
                }}
              />
            </label>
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
              const outcome = item.status === "replied" || item.status === "snoozed"
                ? statusLabel[item.status]
                : item.todoId || item.status === "converted" ? statusLabel.converted : null;
              return (
                <div className={`inbox-item${unread ? " unread" : ""}`} key={item.id}>
                  <button
                    type="button"
                    className="inbox-message-trigger"
                    data-message-id={item.id}
                    aria-label={[unread ? t("未读") : null, platform, sender, item.title, outcome && t(outcome)].filter(Boolean).join(" · ")}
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
                    <span className="inbox-row-meta">
                      <span className="inbox-outcome">{outcome && t(outcome)}</span>
                      <time className="inbox-row-time" dateTime={item.receivedAt} title={dateTime(item.receivedAt)}>
                        {relativeTime(item.receivedAt)}
                      </time>
                    </span>
                  </button>
                  <div className="inbox-row-end">
                    <InboxActions item={item} onAction={act} onReply={openReply} compact />
                  </div>
                </div>
              );
            })}
          </div>
        </>
      )}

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
