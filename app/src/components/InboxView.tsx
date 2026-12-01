import { t } from "../lib/i18n";
import { useLayoutEffect, useRef, useState } from "react";
import type { InboxItem, InboxStatus } from "../protocol";
import { useApp } from "../state";
import { dateTime, relativeTime, sourceClass, sourceKindLabel, sourceLabel } from "../lib/format";
import { ChoiceSelect } from "./ChoiceControls";
import { EmptyState } from "./ui";

const statusLabel: Record<InboxStatus, string> = {
  unread: "未读",
  read: "已读",
  converted: "已转 Todo",
  replied: "已回复",
  snoozed: "稍后",
  archived: "已归档",
};

type InboxAction = "read" | "archive" | "snooze" | "todo" | "reply";

function InboxActions({
  item,
  onAction,
  onReply,
}: {
  item: InboxItem;
  onAction: (item: InboxItem, action: InboxAction) => void;
  onReply: (item: InboxItem) => void;
}) {
  return (
    <div className="inbox-actions" role="group" aria-label={item.title + t("的操作")}>
      {item.status !== "replied" && item.source.kind === "lark" ? (
        <button type="button" onClick={() => onReply(item)}>{t("回复")}</button>
      ) : null}
      {item.status === "unread" ? (
        <button type="button" onClick={() => onAction(item, "read")}>{t("标记已读")}</button>
      ) : null}
      {item.status !== "snoozed" ? (
        <button type="button" onClick={() => onAction(item, "snooze")}>{t("稍后")}</button>
      ) : null}
      {item.status !== "archived" ? (
        <button type="button" onClick={() => onAction(item, "archive")}>{t("归档")}</button>
      ) : null}
      {!item.todoId && item.status !== "converted" ? (
        <button type="button" className="primary" onClick={() => onAction(item, "todo")}>
          {t("转为 Todo")}
        </button>
      ) : null}
    </div>
  );
}

export function InboxView() {
  const { bootstrap, rpc, refresh, toast } = useApp();
  const [filter, setFilter] = useState<"open" | "all">("open");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [replyFor, setReplyFor] = useState<InboxItem | null>(null);
  const [reply, setReply] = useState("");
  const listRef = useRef<HTMLDivElement>(null);
  const listHeadingRef = useRef<HTMLHeadingElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const returnPosition = useRef<{ id: string; scrollTop: number } | null>(null);

  const inbox = bootstrap?.inbox ?? [];
  const selected = inbox.find((item) => item.id === selectedId);
  const items = inbox
    .filter((item) =>
      filter === "open"
        ? !["archived", "converted", "replied"].includes(item.status)
        : true,
    )
    .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));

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
  }

  function openReply(item: InboxItem) {
    setReplyFor(item);
    setReply(item.suggestion?.replyDraft ?? "");
  }

  async function act(item: InboxItem, action: InboxAction, extra?: { reply?: string }) {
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
      toast(
        action === "todo"
          ? t("已转成 Todo")
          : action === "reply"
            ? t("已回复")
            : action === "archive"
              ? t("已归档")
              : action === "snooze"
                ? t("已稍后")
                : t("已标记已读"),
        "success",
      );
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
                {selected.todoId && selected.status !== "converted" ? (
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
            <ChoiceSelect
              className="inbox-choice"
              aria-label={t("收件箱筛选")}
              value={filter}
              options={[
                { value: "open", label: t("待处理") },
                { value: "all", label: t("全部") },
              ]}
              onChange={setFilter}
            />
          </div>
          <div className="page-body inbox-list" ref={listRef}>
            {items.length === 0 ? (
              <EmptyState icon="📥" title={t("收件箱是空的")}>
                {t("接上飞书或 GitHub 后，新消息会先出现在这里；也可以先用「快速录入」记一条。")}
              </EmptyState>
            ) : items.map((item) => {
              const unread = item.status === "unread";
              const platform = t(sourceKindLabel[item.source.kind]);
              const sender = item.sender?.trim();
              return (
                <div className={`inbox-item${unread ? " unread" : ""}`} key={item.id}>
                  <button
                    type="button"
                    className="inbox-message-trigger"
                    data-message-id={item.id}
                    aria-label={[unread ? t("未读") : null, platform, sender, item.title].filter(Boolean).join(" · ")}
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
                      {item.body.trim() ? <span className="inbox-preview"> — {item.body}</span> : null}
                    </span>
                    <time className="inbox-row-time" dateTime={item.receivedAt}>{relativeTime(item.receivedAt)}</time>
                  </button>
                  <div className="inbox-row-end">
                    <InboxActions item={item} onAction={act} onReply={openReply} />
                  </div>
                </div>
              );
            })}
          </div>
        </>
      )}

      {replyFor ? (
        <div className="modal-backdrop" onMouseDown={() => setReplyFor(null)}>
          <div className="modal" style={{ width: 520 }} onMouseDown={(event) => event.stopPropagation()}>
            <div className="modal-head">
              <h2>{t("回复 ·") + " "} {replyFor.title}</h2>
              <button className="close" onClick={() => setReplyFor(null)}>
                ✕
              </button>
            </div>
            <div className="modal-body">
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
            </div>
            <div className="modal-foot">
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
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
