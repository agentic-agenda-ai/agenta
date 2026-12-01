import { useState } from "react";
import type { InboxItem, InboxStatus } from "../protocol";
import { useApp } from "../state";
import { relativeTime, sourceClass, sourceLabel } from "../lib/format";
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

export function InboxView() {
  const { bootstrap, rpc, refresh, toast } = useApp();
  const [filter, setFilter] = useState<"open" | "all">("open");
  const [replyFor, setReplyFor] = useState<InboxItem | null>(null);
  const [reply, setReply] = useState("");

  const items = (bootstrap?.inbox ?? [])
    .filter((item) =>
      filter === "open"
        ? !["archived", "converted", "replied"].includes(item.status)
        : true,
    )
    .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));

  async function act(item: InboxItem, action: string, extra?: { reply?: string }) {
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
          ? "已转成 Todo"
          : action === "reply"
            ? "已回复"
            : action === "archive"
              ? "已归档"
              : action === "snooze"
                ? "已稍后"
                : "已标记已读",
        "success",
      );
    } catch {
      // handled by rpc
    }
  }

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <h1>收件箱</h1>
          <p>飞书、GitHub、定时任务推过来的东西先落这里，规则先分拣，你确认后再进 Todo。</p>
        </div>
        <div className="spacer" />
        <ChoiceSelect
          className="inbox-choice"
          aria-label="收件箱筛选"
          value={filter}
          options={[
            { value: "open", label: "待处理" },
            { value: "all", label: "全部" },
          ]}
          onChange={setFilter}
        />
      </div>
      <div className="page-body">
        {items.length === 0 ? (
          <EmptyState icon="📥" title="收件箱是空的">
            接上飞书或 GitHub 后，新消息会先出现在这里；也可以先用「快速录入」记一条。
          </EmptyState>
        ) : (
          items.map((item) => (
            <div className="inbox-item" key={item.id}>
              <div style={{ width: 54, flex: "none" }}>
                <span className={`source-chip ${sourceClass(item.source)}`}>
                  {sourceLabel(item.source).split(" · ")[0]}
                </span>
                <div style={{ color: "#7d7d84", fontSize: 10.5, marginTop: 5 }}>
                  {relativeTime(item.receivedAt)}
                </div>
              </div>
              <div className="body">
                <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                  <span style={{ color: "#8a8a90", fontSize: 11 }}>
                    {item.sender ?? item.source.label ?? "未知来源"}
                  </span>
                  <span className="chip dim">{statusLabel[item.status]}</span>
                  {item.suggestion ? (
                    <span className="chip blue">建议：{item.suggestion.reason}</span>
                  ) : null}
                  {item.todoId && item.status !== "converted" ? (
                    <span className="chip dim">已关联 Todo</span>
                  ) : null}
                </div>
                <div className="title">{item.title}</div>
                <div className="preview">{item.body}</div>
              </div>
              <div className="actions" role="group" aria-label={item.title + "的操作"}>
                <div className="inbox-secondary-actions">
                  {item.status !== "replied" && item.source.kind === "lark" ? (
                    <button
                      onClick={() => {
                        setReplyFor(item);
                        setReply(item.suggestion?.replyDraft ?? "");
                      }}
                    >
                      回复…
                    </button>
                  ) : null}
                  {item.status === "unread" ? (
                    <button onClick={() => void act(item, "read")}>标记已读</button>
                  ) : null}
                  <button onClick={() => void act(item, "snooze")}>稍后</button>
                  <button onClick={() => void act(item, "archive")}>归档</button>
                </div>
                {item.status !== "converted" ? (
                  <button className="primary" onClick={() => void act(item, "todo")}>
                    转为 Todo
                  </button>
                ) : null}
              </div>
            </div>
          ))
        )}
      </div>

      {replyFor ? (
        <div className="modal-backdrop" onMouseDown={() => setReplyFor(null)}>
          <div className="modal" style={{ width: 520 }} onMouseDown={(event) => event.stopPropagation()}>
            <div className="modal-head">
              <h2>回复 · {replyFor.title}</h2>
              <button className="close" onClick={() => setReplyFor(null)}>
                ✕
              </button>
            </div>
            <div className="modal-body">
              <div className="field-label">回复内容</div>
              <textarea
                className="textarea"
                style={{ minHeight: 120 }}
                value={reply}
                onChange={(event) => setReply(event.target.value)}
                placeholder="写回复…"
              />
              <div style={{ color: "#8a8a90", fontSize: 11, lineHeight: 1.6 }}>
                飞书来源会通过绑定的 lark-cli Bot 真正回复到原消息；其他来源只记录回复动作。
              </div>
            </div>
            <div className="modal-foot">
              <button className="ghost-button" onClick={() => setReplyFor(null)}>
                取消
              </button>
              <button
                className="primary-button"
                onClick={async () => {
                  await act(replyFor, "reply", { reply });
                  setReplyFor(null);
                }}
              >
                记录回复
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
