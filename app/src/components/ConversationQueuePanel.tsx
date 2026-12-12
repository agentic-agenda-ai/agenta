import { ArrowUpIcon, ChevronRightIcon, Clock3Icon, CopyIcon, ImageIcon, PaperclipIcon, PencilIcon, PlayIcon, XIcon } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from "react";
import { copyTextWithFeedback } from "../lib/clipboard";
import { t } from "../lib/i18n";
import { usePreferences } from "../lib/preferences";
import { matchesShortcut } from "../lib/shortcuts";
import type { ConversationQueue, QueuedConversationMessage, Session } from "../protocol";
import { useApp } from "../state";
import { ComposerBanner } from "./chat/ComposerBanner";
import { Button } from "./t3-ui/button";
import "./ConversationFeatures.css";
import "./ConversationQueuePanel.css";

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
  recoverEdit,
}: {
  session: Session;
  queue: ConversationQueue;
  request: (method: string, values?: Record<string, unknown>) => Promise<ConversationQueue | undefined>;
  online: boolean;
  steerTurnId?: string;
  stopping: boolean;
  recoverEdit: (text: string) => boolean;
}) {
  const { toast } = useApp();
  const { shortcuts: { editQueued, sendQueued } } = usePreferences();
  const [editing, setEditing] = useState<{ id: string; text: string; original: string }>();
  const [recovered, setRecovered] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [sendError, setSendError] = useState<string>();
  const queueRoot = useRef<HTMLDivElement>(null);
  const editInput = useRef<HTMLTextAreaElement>(null);
  const requestInFlight = useRef(false);
  const busy = ["starting", "running", "waiting_approval"].includes(session.status);
  const canSendNow = !stopping && !session.pendingApproval && (!busy || Boolean(steerTurnId));
  const error = sendError || queue.error;

  const apply = useCallback(async (method: string, params?: Record<string, unknown>) => {
    if (!online || requestInFlight.current) return;
    requestInFlight.current = true;
    setSaving(true);
    setSendError(undefined);
    try {
      const result = await request(method, params);
      if (method === "session.queueEdit" && result) setEditing(undefined);
    } catch (error) {
      if (method === "session.queueSendNow" && session.runtime === "codex" && error instanceof Error) {
        setSendError(error.message);
      }
    } finally {
      requestInFlight.current = false;
      setSaving(false);
    }
  }, [online, request, session.runtime]);

  const sendNow = useCallback((entry: QueuedConversationMessage) => {
    if (!canSendNow || queue.sendingId || isOptimistic(entry)) return;
    void apply("session.queueSendNow", {
      id: entry.id,
      ...(session.runtime === "codex" ? { expectedTurnId: steerTurnId ?? null } : {}),
    });
  }, [apply, canSendNow, queue.sendingId, session.runtime, steerTurnId]);

  const beginEdit = useCallback((entry: QueuedConversationMessage) => {
    if (editing && editing.text !== editing.original) {
      editInput.current?.focus();
      toast(t("请先保存或取消当前编辑。"), "info");
      return;
    }
    setEditing({ id: entry.id, text: entry.text, original: entry.text });
  }, [editing, toast]);

  // Preserve a dirty text edit if the queue advances while it is open.
  // T3 Code: packages/client-runtime/src/queuedRunEdit.ts (MIT, docs/licenses/t3code.txt).
  useEffect(() => {
    if (!editing || saving || queue.messages.some(({ id }) => id === editing.id)) return;
    setEditing(undefined);
    if (editing.text.trim() && editing.text !== editing.original && !recoverEdit(editing.text)) {
      setRecovered(editing.text);
    }
  }, [editing, queue.messages, recoverEdit, saving]);

  useEffect(() => {
    if (!queue.messages.length || !online || saving || editing) return;
    const workspace = queueRoot.current?.closest(".conversation-workspace");
    if (!workspace) return;
    function onKeyDown(event: Event) {
      if (!(event instanceof KeyboardEvent) || event.defaultPrevented || event.repeat ||
          event.isComposing || event.keyCode === 229) return;
      const target = event.target instanceof Element ? event.target : null;
      if (!target || target.closest("[role=dialog], [role=menu], .conversation-reader-page")) return;
      if (matchesShortcut(event, sendQueued)) {
        if (!canSendNow || queue.sendingId || target.closest("input, textarea, select")) return;
        const first = queue.messages.find((entry) => !isOptimistic(entry));
        if (!first) return;
        event.preventDefault();
        event.stopPropagation();
        sendNow(first);
      } else if (matchesShortcut(event, editQueued)) {
        if (!isAtComposerStart(target) || workspace?.querySelector(".composer-palette:popover-open")) return;
        const latest = [...queue.messages].reverse().find((entry) => entry.id !== queue.sendingId && !isOptimistic(entry));
        if (!latest) return;
        event.preventDefault();
        event.stopPropagation();
        beginEdit(latest);
      }
    }
    workspace.addEventListener("keydown", onKeyDown, true);
    return () => workspace.removeEventListener("keydown", onKeyDown, true);
  }, [beginEdit, canSendNow, editing, editQueued, online, queue.messages, queue.sendingId, saving, sendNow, sendQueued]);

  if (!queue.messages.length && !recovered) return null;

  return (
    <ComposerBanner.Attachment>
      <ComposerBanner.Root
        ref={queueRoot}
        density="comfortable"
        className="conversation-queue"
        role="region"
        aria-label={t("消息队列")}
      >
        {queue.messages.length ? <ComposerBanner.Row>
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
        </ComposerBanner.Row> : null}
        {error ? (
          <p className="conversation-queue-error mt-1 ps-7 text-xs text-error-foreground" role="status">
            {t(error)}
          </p>
        ) : null}
        {recovered ? (
          <div className="conversation-queue-recovered">
            <span role="status">{t("排队消息已开始发送，编辑内容已保留。")}</span>
            <pre>{recovered}</pre>
            <ComposerBanner.Actions>
              <Button size="xs" variant="ghost" onClick={() => void copyTextWithFeedback(recovered, toast)}>
                <CopyIcon className="size-3" />{t("复制")}
              </Button>
              <Button size="xs" variant="ghost" onClick={() => setRecovered(undefined)}>{t("关闭")}</Button>
            </ComposerBanner.Actions>
          </div>
        ) : null}
        <ul className="mt-1.5 space-y-1 ps-7">
          {queue.messages.map((entry) => {
            const sending = entry.id === queue.sendingId || isOptimistic(entry);
            return (
              <li key={entry.id}>
                {editing?.id === entry.id ? (
                  <div className="conversation-queue-edit space-y-2 rounded-lg border border-border bg-background/70 p-2">
                    <textarea
                      ref={editInput}
                      className="textarea w-full resize-none rounded-md border border-input bg-background px-2.5 py-1.5 text-sm text-foreground outline-none focus:border-ring"
                      aria-label={t("编辑排队消息")}
                      autoFocus
                      rows={3}
                      value={editing.text}
                      disabled={saving || sending}
                      onChange={(event) => setEditing({ ...editing, text: event.target.value })}
                      onKeyDown={(event) => {
                        if (event.nativeEvent.isComposing || event.keyCode === 229 || saving) return;
                        if (event.key === "Escape") {
                          event.preventDefault();
                          event.stopPropagation();
                          setEditing(undefined);
                        } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !sending &&
                            editing.text !== editing.original &&
                            (editing.text.trim() || entry.attachmentNames.length)) {
                          event.preventDefault();
                          event.stopPropagation();
                          void apply("session.queueEdit", { id: entry.id, text: editing.text });
                        }
                      }}
                    />
                    {entry.attachmentNames.length ? (
                      <span className="dim block text-xs text-muted-foreground">
                        {entry.attachmentNames.join(" · ")}
                      </span>
                    ) : null}
                    <div className="conversation-feature-actions flex justify-end gap-1.5">
                      <Button size="xs" variant="ghost" disabled={saving} onClick={() => setEditing(undefined)}>
                        {t("取消")}
                      </Button>
                      <Button
                        size="xs"
                        className="primary-button"
                        disabled={
                          !online ||
                          saving ||
                          sending ||
                          editing.text === editing.original ||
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
                  <QueueMessageRow entry={entry}>
                    {sending ? (
                      <small className="text-xs text-muted-foreground">{t("发送中")}</small>
                    ) : (
                      <div className="conversation-feature-actions flex shrink-0 items-center gap-1">
                        {canSendNow ? (
                          <Button
                            size="xs"
                            variant="ghost"
                            disabled={!online || saving || Boolean(queue.sendingId)}
                            onClick={() => sendNow(entry)}
                          >
                            <ArrowUpIcon className="size-3" />
                            <span>{t("立即发送")}</span>
                          </Button>
                        ) : null}
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={!online || saving}
                          onClick={() => beginEdit(entry)}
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
                  </QueueMessageRow>
                )}
              </li>
            );
          })}
        </ul>
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}

function QueueMessageRow({ entry, children }: { entry: QueuedConversationMessage; children: ReactNode }) {
  const { toast } = useApp();
  const [expanded, setExpanded] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const detailsId = useId();
  const { text, attachmentNames } = entry;
  const copyLabel = text ? t("复制消息全文") : t("复制附件名");
  const content = (
    <>
      {text ? (
        <span
          className="conversation-queue-preview min-w-0 text-xs text-foreground"
          title={expanded ? undefined : attachmentNames.length ? `${text}\n(${attachmentNames.join(", ")})` : text}
        >
          {text}
        </span>
      ) : null}
      {attachmentNames.length ? (
        <span className="conversation-queue-attachments" aria-label={t("附件")}>
          {attachmentNames.map((name, index) => {
            const Icon = /\.(png|jpe?g|gif|webp)$/i.test(name) ? ImageIcon : PaperclipIcon;
            return (
              <span className="conversation-queue-attachment" key={`${index}-${name}`} title={expanded ? undefined : name}>
                <Icon className="size-3 shrink-0" aria-hidden="true" />
                <span className="conversation-queue-attachment-name">{name}</span>
              </span>
            );
          })}
        </span>
      ) : null}
    </>
  );

  return (
    <div
      className="conversation-queue-row flex flex-wrap items-center justify-between gap-x-2 gap-y-1 rounded-md px-1.5 py-1 hover:bg-accent/50"
      onKeyDown={(event) => {
        if (!expanded || event.key !== "Escape" || event.defaultPrevented ||
            event.nativeEvent.isComposing || event.keyCode === 229) return;
        event.preventDefault();
        event.stopPropagation();
        setExpanded(false);
        toggle.current?.focus();
      }}
    >
      <div className="conversation-queue-summary flex items-center gap-1.5">
        <button
          ref={toggle}
          type="button"
          className="flex min-h-6 min-w-0 items-center gap-1.5 rounded p-0 text-start text-xs focus-visible:outline-2 focus-visible:outline-ring"
          aria-expanded={expanded}
          aria-controls={detailsId}
          onClick={() => setExpanded((value) => !value)}
        >
          <ChevronRightIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
          {expanded ? t("收起详情") : content}
        </button>
        {expanded ? (
          <Button size="xs" variant="ghost" aria-label={copyLabel} data-tooltip={copyLabel}
            onClick={() => void copyTextWithFeedback(text || attachmentNames.join("\n"), toast)}>
            <CopyIcon className="size-3" />{t("复制")}
          </Button>
        ) : null}
      </div>
      {children}
      <div className="conversation-queue-details" id={detailsId} hidden={!expanded}>
        {expanded ? content : null}
      </div>
    </div>
  );
}

function isOptimistic(entry: QueuedConversationMessage) {
  return entry.id.startsWith("opt-queue-");
}

function isAtComposerStart(target: Element) {
  const composer = target.closest("[data-composer-input]");
  const selection = target.ownerDocument.getSelection();
  if (!composer || !selection?.isCollapsed || !selection.anchorNode || !composer.contains(selection.anchorNode)) return false;
  const beforeCaret = target.ownerDocument.createRange();
  beforeCaret.selectNodeContents(composer);
  beforeCaret.setEnd(selection.anchorNode, selection.anchorOffset);
  return !beforeCaret.toString() && !beforeCaret.cloneContents().querySelector("br, img, [contenteditable=false]");
}
