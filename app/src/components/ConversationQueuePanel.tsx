import { ArrowUpIcon, Clock3Icon, ImageIcon, PaperclipIcon, PencilIcon, PlayIcon, XIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { t } from "../lib/i18n";
import type { ConversationQueue, QueuedConversationMessage, Session } from "../protocol";
import { useApp } from "../state";
import { ComposerBanner } from "./chat/ComposerBanner";
import { Button } from "./t3-ui/button";
import "./ConversationFeatures.css";

const EMPTY_QUEUE: ConversationQueue = { messages: [], paused: false, sendingId: null, error: null };

export function useConversationQueue(sessionId: string | undefined, online: boolean) {
  const { rpc, onEvent } = useApp();
  const [record, setRecord] = useState<{ id: string; queue: ConversationQueue }>();
  const [optimistic, setOptimistic] = useState<Array<{ sessionId: string; entry: QueuedConversationMessage }>>([]);
  const revision = useRef(0);
  const currentId = useRef(sessionId);
  const inflightLoad = useRef<{ id: string; revision: number; promise: Promise<ConversationQueue> } | undefined>(undefined);
  currentId.current = sessionId;

  const applyQueue = useCallback((targetSessionId: string, queue: ConversationQueue) => {
    if (currentId.current === targetSessionId) {
      revision.current += 1;
      setRecord({ id: targetSessionId, queue });
    }
  }, []);

  const addOptimisticEntry = useCallback(
    (targetSessionId: string, entry: QueuedConversationMessage) => {
      setOptimistic((current) => [...current, { sessionId: targetSessionId, entry }]);
    },
    [],
  );

  const removeOptimisticEntry = useCallback((entryId: string) => {
    setOptimistic((current) => current.filter((item) => item.entry.id !== entryId));
  }, []);

  const request = useCallback(async (method: string, values: Record<string, unknown> = {}) => {
    if (!sessionId || !online) return;
    const isQueueLoad = method === "session.queue" && Object.keys(values).length === 0;
    const pending = inflightLoad.current;
    if (isQueueLoad && pending?.id === sessionId && pending.revision === revision.current) {
      return pending.promise;
    }
    const currentRevision = ++revision.current;
    const promise = (async () => {
      const quiet = method === "session.queueSendNow" && "expectedTurnId" in values;
      const queue = await rpc<ConversationQueue>(method, { sessionId, ...values }, { quiet });
      if (currentRevision === revision.current && currentId.current === sessionId) {
        setRecord({ id: sessionId, queue });
      }
      return queue;
    })();
    if (isQueueLoad) {
      const entry = { id: sessionId, revision: currentRevision, promise };
      inflightLoad.current = entry;
      void promise.then(
        () => {
          if (inflightLoad.current === entry) inflightLoad.current = undefined;
        },
        () => {
          if (inflightLoad.current === entry) inflightLoad.current = undefined;
        },
      );
    }
    return promise;
  }, [online, rpc, sessionId]);

  useEffect(() => {
    if (!sessionId || !online) return;
    const load = () => {
      void request("session.queue").catch(() => {});
    };
    const dispose = onEvent((event) => {
      if (event.type === "conversationQueueChanged" && event.sessionId === sessionId) {
        revision.current += 1;
        load();
      }
    });
    load();
    return () => {
      revision.current += 1;
      dispose();
    };
  }, [sessionId, online, onEvent, request]);

  const baseQueue = record && record.id === sessionId ? record.queue : undefined;
  const sessionOptimistic = sessionId
    ? optimistic.filter((item) => item.sessionId === sessionId).map((item) => item.entry)
    : [];
  const queue = sessionOptimistic.length
    ? { ...(baseQueue ?? EMPTY_QUEUE), messages: [...(baseQueue?.messages ?? []), ...sessionOptimistic] }
    : baseQueue;

  return {
    queue,
    request,
    applyQueue,
    addOptimisticEntry,
    removeOptimisticEntry,
  };
}

export function ConversationQueuePanel({
  session,
  queue,
  request,
  online,
  steerTurnId,
  stopping,
}: {
  session: Session;
  queue: ConversationQueue;
  request: (method: string, values?: Record<string, unknown>) => Promise<ConversationQueue | undefined>;
  online: boolean;
  steerTurnId?: string;
  stopping: boolean;
}) {
  const [editing, setEditing] = useState<{ id: string; text: string }>();
  const [saving, setSaving] = useState(false);
  const [sendError, setSendError] = useState<string>();
  const busy = ["starting", "running", "waiting_approval"].includes(session.status);
  const canSendNow = !stopping && !session.pendingApproval && (!busy || Boolean(steerTurnId));
  const error = sendError || queue.error;

  async function apply(method: string, params?: Record<string, unknown>) {
    setSaving(true);
    setSendError(undefined);
    try {
      await request(method, params);
      if (method === "session.queueEdit") setEditing(undefined);
    } catch (error) {
      if (method === "session.queueSendNow" && session.runtime === "codex" && error instanceof Error) {
        setSendError(error.message);
      }
    } finally {
      setSaving(false);
    }
  }

  if (!queue.messages.length) return null;

  return (
    <ComposerBanner.Attachment>
      <ComposerBanner.Root
        density="comfortable"
        className="conversation-queue"
        role="region"
        aria-label={t("消息队列")}
      >
        <ComposerBanner.Row>
          <ComposerBanner.Icon>
            <Clock3Icon className="size-3.5 text-muted-foreground" aria-hidden="true" />
          </ComposerBanner.Icon>
          <ComposerBanner.Content>
            <span className="conversation-queue-title text-xs font-medium text-foreground">
              {t("消息队列")} <small className="text-muted-foreground tabular-nums">{queue.messages.length}</small>
            </span>
            {!queue.paused ? (
              <small className="text-xs text-muted-foreground">{t("当前回合结束后依次发送")}</small>
            ) : null}
          </ComposerBanner.Content>
          {queue.paused ? (
            <ComposerBanner.Actions>
              <Button
                size="xs"
                variant="outline"
                disabled={!online || saving || Boolean(queue.sendingId)}
                onClick={() => void apply("session.queueResume")}
              >
                <PlayIcon className="size-3" />
                <span>{t("恢复队列")}</span>
              </Button>
            </ComposerBanner.Actions>
          ) : null}
        </ComposerBanner.Row>
        {error ? (
          <p className="conversation-queue-error mt-1 ps-7 text-xs text-error-foreground" role="status">
            {t(error)}
          </p>
        ) : null}
        <ul className="mt-1.5 space-y-1 ps-7">
          {queue.messages.map((entry) => {
            const sending = entry.id === queue.sendingId || entry.id.startsWith("opt-queue-");
            return (
              <li key={entry.id}>
                {editing?.id === entry.id ? (
                  <div className="conversation-queue-edit space-y-2 rounded-lg border border-border bg-background/70 p-2">
                    <textarea
                      className="textarea w-full resize-none rounded-md border border-input bg-background px-2.5 py-1.5 text-sm text-foreground outline-none focus:border-ring"
                      aria-label={t("编辑排队消息")}
                      autoFocus
                      rows={3}
                      value={editing.text}
                      onChange={(event) => setEditing({ id: entry.id, text: event.target.value })}
                      onKeyDown={(event) => {
                        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
                          setEditing(undefined);
                        }
                      }}
                    />
                    {entry.attachmentNames.length ? (
                      <span className="dim block text-xs text-muted-foreground">
                        {entry.attachmentNames.join(" · ")}
                      </span>
                    ) : null}
                    <div className="conversation-feature-actions flex justify-end gap-1.5">
                      <Button size="xs" variant="ghost" onClick={() => setEditing(undefined)}>
                        {t("取消")}
                      </Button>
                      <Button
                        size="xs"
                        className="primary-button"
                        disabled={
                          !online ||
                          saving ||
                          sending ||
                          (!editing.text.trim() && !entry.attachmentNames.length)
                        }
                        onClick={() =>
                          void apply("session.queueEdit", { id: entry.id, text: editing.text })
                        }
                      >
                        {t("保存")}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="conversation-queue-row flex items-center justify-between gap-2 rounded-md px-1.5 py-1 hover:bg-accent/50">
                    <div className="flex min-w-0 flex-1 items-center gap-1.5">
                      {entry.text ? (
                        <span
                          className="conversation-queue-preview min-w-0 truncate text-xs text-foreground"
                          title={entry.attachmentNames.length ? `${entry.text}\n(${entry.attachmentNames.join(", ")})` : entry.text}
                        >
                          {entry.text}
                        </span>
                      ) : null}
                      {entry.attachmentNames.length ? (
                        <span className="conversation-queue-attachments" aria-label={t("附件")}>
                          {entry.attachmentNames.map((fileName, fileIndex) => (
                            <span
                              className="conversation-queue-attachment"
                              key={`${fileIndex}-${fileName}`}
                              title={fileName}
                            >
                              {/\.(png|jpe?g|gif|webp)$/i.test(fileName) ? (
                                <ImageIcon className="size-3 shrink-0" aria-hidden="true" />
                              ) : (
                                <PaperclipIcon className="size-3 shrink-0" aria-hidden="true" />
                              )}
                              <span className="conversation-queue-attachment-name">{fileName}</span>
                            </span>
                          ))}
                        </span>
                      ) : null}
                    </div>
                    {sending ? (
                      <small className="text-xs text-muted-foreground">{t("发送中")}</small>
                    ) : (
                      <div className="conversation-feature-actions flex shrink-0 items-center gap-1">
                        {canSendNow ? (
                          <Button
                            size="xs"
                            variant="ghost"
                            disabled={!online || saving || Boolean(queue.sendingId)}
                            onClick={() => void apply("session.queueSendNow", {
                              id: entry.id,
                              ...(session.runtime === "codex" ? { expectedTurnId: steerTurnId ?? null } : {}),
                            })}
                          >
                            <ArrowUpIcon className="size-3" />
                            <span>{t("立即发送")}</span>
                          </Button>
                        ) : null}
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={!online || saving}
                          onClick={() => setEditing({ id: entry.id, text: entry.text })}
                        >
                          <PencilIcon className="size-3" />
                          <span>{t("编辑")}</span>
                        </Button>
                        <Button
                          size="xs"
                          variant="ghost-destructive"
                          disabled={!online || saving}
                          onClick={() => void apply("session.queueRemove", { id: entry.id })}
                        >
                          <XIcon className="size-3" />
                          <span>{t("移除")}</span>
                        </Button>
                      </div>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}
