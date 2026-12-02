import { useEffect, useRef, useState } from "react";
import { t } from "../lib/i18n";
import type { ConversationQueue, Session } from "../protocol";
import { useApp } from "../state";
import "./ConversationFeatures.css";

const emptyQueue: ConversationQueue = { messages: [], paused: false, sendingId: null, error: null };

export function useConversationQueue(sessionId: string | undefined, online: boolean) {
  const { rpc, onEvent } = useApp();
  const [record, setRecord] = useState<{ id: string; queue: ConversationQueue }>();
  const revision = useRef(0);
  const currentId = useRef(sessionId);
  currentId.current = sessionId;

  async function request(method: string, values: Record<string, unknown> = {}) {
    if (!sessionId || !online) return;
    const currentRevision = ++revision.current;
    const queue = await rpc<ConversationQueue>(method, { sessionId, ...values });
    if (currentRevision === revision.current && currentId.current === sessionId) {
      setRecord({ id: sessionId, queue });
    }
    return queue;
  }

  useEffect(() => {
    if (!sessionId || !online) return;
    const load = () => { void request("session.queue").catch(() => {}); };
    const dispose = onEvent((event) => {
      if (event.type === "conversationQueueChanged" && event.sessionId === sessionId) load();
    });
    load();
    return () => { revision.current += 1; dispose(); };
  }, [sessionId, online, onEvent, rpc]);

  return {
    queue: record && record.id === sessionId ? record.queue : emptyQueue,
    request,
  };
}

export function ConversationQueuePanel({ session, queue, request, online }: {
  session: Session;
  queue: ConversationQueue;
  request: (method: string, values?: Record<string, unknown>) => Promise<ConversationQueue | undefined>;
  online: boolean;
}) {
  const [editing, setEditing] = useState<{ id: string; text: string }>();
  const [saving, setSaving] = useState(false);
  const busy = ["starting", "running", "waiting_approval"].includes(session.status);
  const canSendNow = !session.pendingApproval && (!busy ||
    session.runtime === "codex" && session.status === "running" && Boolean(session.turnId));

  async function apply(method: string, params?: Record<string, unknown>) {
    setSaving(true);
    try {
      await request(method, params);
      if (method === "session.queueEdit") setEditing(undefined);
    } catch {
      // The shared RPC client surfaces the error.
    } finally {
      setSaving(false);
    }
  }

  if (!queue.messages.length) return null;
  return (
    <section className="conversation-queue" aria-label={t("消息队列")}>
      <header>
        <span className="conversation-queue-title">{t("消息队列")} <small>{queue.messages.length}</small></span>
        {queue.paused ? (
          <button type="button" className="ghost-button" disabled={!online || saving || Boolean(queue.sendingId)}
            onClick={() => void apply("session.queueResume")}>{t("恢复队列")}</button>
        ) : <small>{t("当前回合结束后依次发送")}</small>}
      </header>
      {queue.error ? <p className="conversation-queue-error" role="status">{t(queue.error)}</p> : null}
      <ul>
        {queue.messages.map((entry) => {
          const sending = entry.id === queue.sendingId;
          return (
            <li key={entry.id}>
              {editing?.id === entry.id ? (
                <div className="conversation-queue-edit">
                  <textarea className="textarea" aria-label={t("编辑排队消息")} autoFocus rows={3} value={editing.text}
                    onChange={(event) => setEditing({ id: entry.id, text: event.target.value })}
                    onKeyDown={(event) => {
                      if (event.key === "Escape" && !event.nativeEvent.isComposing) setEditing(undefined);
                    }} />
                  <span className="dim">{entry.attachmentNames.join(" · ")}</span>
                  <div className="conversation-feature-actions">
                    <button type="button" className="ghost-button" onClick={() => setEditing(undefined)}>{t("取消")}</button>
                    <button type="button" className="primary-button"
                      disabled={!online || saving || sending || (!editing.text.trim() && !entry.attachmentNames.length)}
                      onClick={() => void apply("session.queueEdit", { id: entry.id, text: editing.text })}>{t("保存")}</button>
                  </div>
                </div>
              ) : (
                <div className="conversation-queue-row">
                  <span className="conversation-queue-preview" title={entry.text}>
                    {entry.text || entry.attachmentNames.join(" · ")}
                    {entry.text && entry.attachmentNames.length ? <small> · {entry.attachmentNames.join(" · ")}</small> : null}
                  </span>
                  {sending ? <small>{t("发送中")}</small> : (
                    <div className="conversation-feature-actions">
                      {canSendNow ? (
                        <button type="button" className="ghost-button" disabled={!online || saving || Boolean(queue.sendingId)}
                          onClick={() => void apply("session.queueSendNow", { id: entry.id })}>{t("立即发送")}</button>
                      ) : null}
                      <button type="button" className="ghost-button" disabled={!online || saving}
                        onClick={() => setEditing({ id: entry.id, text: entry.text })}>{t("编辑")}</button>
                      <button type="button" className="ghost-button" disabled={!online || saving}
                        onClick={() => void apply("session.queueRemove", { id: entry.id })}>{t("移除")}</button>
                    </div>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
