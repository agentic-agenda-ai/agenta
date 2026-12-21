import {
  ArrowUpIcon,
  ChevronRightIcon,
  Clock3Icon,
  CopyIcon,
  ImageIcon,
  ImagePlusIcon,
  PaperclipIcon,
  PencilIcon,
  PlayIcon,
  XIcon,
} from "lucide-react";
import { type DragEvent, type ReactNode, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import {
  formatAttachmentBytes,
  isPreviewableImageFile,
  mergeAttachmentFiles,
  readUploadAttachment,
} from "../lib/attachments";
import { copyTextWithFeedback } from "../lib/clipboard";
import { t } from "../lib/i18n";
import { usePreferences } from "../lib/preferences";
import { runtimeCapabilities } from "../lib/runtimeCapabilities";
import { matchesShortcut } from "../lib/shortcuts";
import { attachmentPreviewType, canPreviewAttachment, decodeTranscriptAttachment } from "../lib/transcriptAttachment";
import type { ConversationQueue, QueuedAttachment, QueuedConversationMessage, Session } from "../protocol";
import { useApp } from "../state";
import { ComposerBanner } from "./chat/ComposerBanner";
import { ConversationPrompt, type ConversationPromptHandle } from "./ConversationPrompt";
import { Button } from "./t3-ui/button";
import { ModalBackdrop } from "./ui";
import "./ConversationFeatures.css";
import "./ConversationQueuePanel.css";

const EMPTY_QUEUE: ConversationQueue = { messages: [], paused: false, sendingId: null, error: null };
const MAX_CACHED_UNREFERENCED = 32;
const MAX_DECODED_PIXELS = 25_000_000;

type CachedQueueAttachment = {
  url?: string;
  size: number;
  notImage?: boolean;
  refs: number;
};

type LightboxPreview = {
  name: string;
  size?: number;
  src?: string;
  file?: File;
};

type EditingQueueItem = {
  id: string;
  text: string;
  originalText: string;
  keptAttachments: QueuedAttachment[];
  originalAttachmentCount: number;
  addedFiles: File[];
};

const queuePreviewCache = new Map<string, CachedQueueAttachment>();
const queueInflightLoads = new Map<string, Promise<CachedQueueAttachment>>();

function retainQueuePreview(key: string): CachedQueueAttachment | undefined {
  const entry = queuePreviewCache.get(key);
  if (!entry) return undefined;
  entry.refs += 1;
  queuePreviewCache.delete(key);
  queuePreviewCache.set(key, entry);
  return entry;
}

function storeQueuePreview(key: string, data: Omit<CachedQueueAttachment, "refs">): CachedQueueAttachment {
  const existing = queuePreviewCache.get(key);
  if (existing) {
    if (existing.url && existing.url !== data.url) URL.revokeObjectURL(existing.url);
    existing.url = data.url;
    existing.size = data.size;
    existing.notImage = data.notImage;
    existing.refs += 1;
    queuePreviewCache.delete(key);
    queuePreviewCache.set(key, existing);
    return existing;
  }
  const created: CachedQueueAttachment = { ...data, refs: 1 };
  queuePreviewCache.set(key, created);
  return created;
}

function releaseQueuePreview(key: string) {
  const entry = queuePreviewCache.get(key);
  if (!entry) return;
  entry.refs = Math.max(0, entry.refs - 1);
  if (entry.refs > 0) return;
  let unreferenced = 0;
  for (const candidate of queuePreviewCache.values()) {
    if (candidate.refs === 0) unreferenced += 1;
  }
  if (unreferenced <= MAX_CACHED_UNREFERENCED) return;
  for (const [candidateKey, candidate] of queuePreviewCache.entries()) {
    if (candidate.refs > 0) continue;
    queuePreviewCache.delete(candidateKey);
    if (candidate.url) URL.revokeObjectURL(candidate.url);
    unreferenced -= 1;
    if (unreferenced <= MAX_CACHED_UNREFERENCED) break;
  }
}

async function decodeQueueImageUrl(mimeType: string, bytes: Uint8Array<ArrayBuffer>): Promise<string | undefined> {
  const type = attachmentPreviewType(mimeType, bytes);
  if (!type) return;
  const url = URL.createObjectURL(new Blob([bytes], { type }));
  const image = new Image();
  image.src = url;
  const decoded = await image.decode().then(() => true, () => false);
  if (decoded && image.naturalWidth * image.naturalHeight <= MAX_DECODED_PIXELS) return url;
  URL.revokeObjectURL(url);
}

function queueAttachmentCacheKey(sessionId: string, entryId: string, attachment: QueuedAttachment) {
  return `${sessionId}:q:${entryId}:${attachment.storageKey ?? ""}:${attachment.index}`;
}

function normalizeEntryAttachments(entry: QueuedConversationMessage): QueuedAttachment[] {
  if (entry.attachments?.length) return entry.attachments;
  return entry.attachmentNames.map((name, index) => ({
    index,
    name,
    mimeType: "",
  }));
}

function isQueueEditingDirty(editing: EditingQueueItem) {
  return (
    editing.text !== editing.originalText ||
    editing.addedFiles.length > 0 ||
    editing.keptAttachments.length !== editing.originalAttachmentCount
  );
}

function hasQueueEditingContent(editing: EditingQueueItem) {
  return Boolean(editing.text.trim() || editing.keptAttachments.length || editing.addedFiles.length);
}

function useQueuedAttachmentPreview(
  sessionId: string,
  entryId: string,
  attachment: QueuedAttachment,
  enabled: boolean,
) {
  const app = useApp() as Partial<ReturnType<typeof useApp>>;
  const rpc = app.rpc;
  const cacheKey = queueAttachmentCacheKey(sessionId, entryId, attachment);
  const [preview, setPreview] = useState<{ url?: string; size?: number; notImage: boolean }>(() => {
    const cached = queuePreviewCache.get(cacheKey);
    return cached
      ? { url: cached.url, size: cached.size, notImage: Boolean(cached.notImage) }
      : { notImage: false };
  });
  const imageCandidate = !preview.notImage && canPreviewAttachment(attachment.name, attachment.mimeType);

  useEffect(() => {
    let active = true;
    let retained = false;
    const cached = retainQueuePreview(cacheKey);
    if (cached) {
      retained = true;
      setPreview({ url: cached.url, size: cached.size, notImage: Boolean(cached.notImage) });
    } else {
      setPreview({ notImage: false });
    }

    if (cached || !enabled || typeof rpc !== "function" || !canPreviewAttachment(attachment.name, attachment.mimeType)) {
      return () => {
        active = false;
        if (retained) releaseQueuePreview(cacheKey);
      };
    }

    let pending = queueInflightLoads.get(cacheKey);
    if (!pending) {
      pending = (async () => {
        const response = await rpc(
          "session.queueAttachment",
          { sessionId, id: entryId, index: attachment.index },
          { quiet: true },
        );
        const file = decodeTranscriptAttachment(response);
        const url = await decodeQueueImageUrl(file.mimeType, file.bytes);
        const stored = storeQueuePreview(cacheKey, {
          url,
          size: file.bytes.byteLength,
          notImage: !url,
        });
        stored.refs = 0;
        return stored;
      })();
      queueInflightLoads.set(cacheKey, pending);
      void pending.finally(() => {
        if (queueInflightLoads.get(cacheKey) === pending) queueInflightLoads.delete(cacheKey);
      });
    }

    void pending
      .then((entry) => {
        if (!active) return;
        if (!retained) {
          retained = true;
          retainQueuePreview(cacheKey);
        }
        setPreview({ url: entry.url, size: entry.size, notImage: Boolean(entry.notImage) });
      })
      .catch(() => {
        // Offline or missing preview falls back to generic attachment chip cleanly.
      });

    return () => {
      active = false;
      if (retained) releaseQueuePreview(cacheKey);
    };
  }, [attachment.index, attachment.mimeType, attachment.name, cacheKey, enabled, entryId, rpc, sessionId]);

  return { ...preview, imageCandidate };
}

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
  const { bootstrap, toast } = useApp();
  const { shortcuts: { editQueued, sendQueued } } = usePreferences();
  const midTurnSteer = runtimeCapabilities(
    session.runtime, bootstrap?.runtimes, bootstrap?.codexAccounts, session.codexAccountId,
  ).midTurnSteer;
  const [editing, setEditing] = useState<EditingQueueItem>();
  const [editError, setEditError] = useState("");
  const [draggingFiles, setDraggingFiles] = useState(false);
  const [lightbox, setLightbox] = useState<LightboxPreview>();
  const [recovered, setRecovered] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [sendError, setSendError] = useState<string>();
  const queueRoot = useRef<HTMLDivElement>(null);
  const editInput = useRef<ConversationPromptHandle>(null);
  const editFileInput = useRef<HTMLInputElement>(null);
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
      if (method === "session.queueEdit" && result) {
        setEditing(undefined);
        setEditError("");
      }
    } catch (error) {
      if (method === "session.queueSendNow" && midTurnSteer && error instanceof Error) {
        setSendError(error.message);
      }
    } finally {
      requestInFlight.current = false;
      setSaving(false);
    }
  }, [midTurnSteer, online, request]);

  const saveEdit = useCallback(async (draft: EditingQueueItem) => {
    if (
      !online ||
      requestInFlight.current ||
      queue.sendingId === draft.id ||
      !queue.messages.some(({ id }) => id === draft.id) ||
      !isQueueEditingDirty(draft) ||
      !hasQueueEditingContent(draft)
    ) return;
    const attachmentsChanged =
      draft.addedFiles.length > 0 || draft.keptAttachments.length !== draft.originalAttachmentCount;
    if (!attachmentsChanged) {
      await apply("session.queueEdit", { id: draft.id, text: draft.text });
      return;
    }
    requestInFlight.current = true;
    setSaving(true);
    setEditError("");
    setSendError(undefined);
    try {
      const addAttachments = await Promise.all(
        draft.addedFiles.map((file) => readUploadAttachment(file, t("无法读取附件「{0}」。", file.name))),
      );
      const result = await request("session.queueEdit", {
        id: draft.id,
        text: draft.text,
        keepAttachmentIndices: draft.keptAttachments.map((file) => file.index),
        addAttachments,
      });
      if (result) {
        setEditing(undefined);
        setEditError("");
      }
    } catch (error) {
      if (error instanceof Error && error.message) setEditError(error.message);
    } finally {
      requestInFlight.current = false;
      setSaving(false);
    }
  }, [apply, online, queue.messages, queue.sendingId, request]);

  const sendNow = useCallback((entry: QueuedConversationMessage) => {
    if (!canSendNow || queue.sendingId || isOptimistic(entry)) return;
    void apply("session.queueSendNow", {
      id: entry.id,
      ...(midTurnSteer ? { expectedTurnId: steerTurnId ?? null } : {}),
    });
  }, [apply, canSendNow, midTurnSteer, queue.sendingId, steerTurnId]);

  const beginEdit = useCallback((entry: QueuedConversationMessage) => {
    if (editing && isQueueEditingDirty(editing)) {
      editInput.current?.focus();
      toast(t("请先保存或取消当前编辑。"), "info");
      return;
    }
    const attachments = normalizeEntryAttachments(entry);
    setEditError("");
    setDraggingFiles(false);
    setEditing({
      id: entry.id,
      text: entry.text,
      originalText: entry.text,
      keptAttachments: attachments,
      originalAttachmentCount: attachments.length,
      addedFiles: [],
    });
  }, [editing, toast]);

  const editingId = editing?.id;
  useLayoutEffect(() => {
    if (!editingId) return;
    editInput.current?.focus();
  }, [editingId]);

  const addEditFiles = useCallback((files: File[]) => {
    if (!files.length) return;
    setEditing((current) => {
      if (!current) return current;
      const existingBytes = current.keptAttachments.reduce((total, attachment) => {
        const cached = queuePreviewCache.get(queueAttachmentCacheKey(session.id, current.id, attachment));
        return total + (cached?.size ?? 0);
      }, 0);
      const { files: nextFiles, error: mergeError } = mergeAttachmentFiles(
        current.keptAttachments.length,
        existingBytes,
        current.addedFiles,
        files,
        {
          tooMany: t("最多可添加 12 个附件。"),
          fileTooLarge: (name) => t("附件「{0}」超过 8 MiB。", name),
          totalTooLarge: t("附件总计不能超过 20 MiB。"),
        },
      );
      setEditError(mergeError ?? "");
      if (nextFiles.length === current.addedFiles.length) return current;
      return { ...current, addedFiles: nextFiles };
    });
  }, [session.id]);

  // Preserve a dirty text edit if the queue advances while it is open.
  // T3 Code: packages/client-runtime/src/queuedRunEdit.ts (MIT, docs/licenses/t3code.txt).
  useEffect(() => {
    if (!editing || saving || queue.messages.some(({ id }) => id === editing.id)) return;
    setEditing(undefined);
    setEditError("");
    if (editing.text.trim() && isQueueEditingDirty(editing) && !recoverEdit(editing.text)) {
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
            const isEditing = editing?.id === entry.id;
            const dirty = isEditing && isQueueEditingDirty(editing);
            const hasContent = isEditing && hasQueueEditingContent(editing);
            return (
              <li key={entry.id}>
                {isEditing ? (
                  <div
                    className={`conversation-queue-edit space-y-2 rounded-lg border border-border bg-background/70 p-2${draggingFiles ? " is-dragging" : ""}`}
                    data-dragging-files={draggingFiles || undefined}
                    onDragEnter={(event: DragEvent<HTMLDivElement>) => {
                      if (!event.dataTransfer?.types?.includes("Files")) return;
                      event.preventDefault();
                      event.stopPropagation();
                      setDraggingFiles(true);
                    }}
                    onDragOver={(event: DragEvent<HTMLDivElement>) => {
                      if (!event.dataTransfer?.types?.includes("Files")) return;
                      event.preventDefault();
                      event.stopPropagation();
                      setDraggingFiles(true);
                    }}
                    onDragLeave={(event: DragEvent<HTMLDivElement>) => {
                      if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
                      setDraggingFiles(false);
                    }}
                    onDropCapture={(event: DragEvent<HTMLDivElement>) => {
                      if (!event.dataTransfer?.files?.length) return;
                      event.preventDefault();
                      event.stopPropagation();
                      setDraggingFiles(false);
                      if (!saving && !sending) addEditFiles(Array.from(event.dataTransfer.files));
                    }}
                  >
                    <input
                      ref={editFileInput}
                      type="file"
                      multiple
                      hidden
                      aria-label={t("添加图片或文件")}
                      onChange={(event) => {
                        const files = Array.from(event.currentTarget.files ?? []);
                        event.currentTarget.value = "";
                        addEditFiles(files);
                        editInput.current?.focus();
                      }}
                    />
                    <div className="conversation-queue-edit-input">
                      <ConversationPrompt
                        ref={editInput}
                        value={editing.text}
                        composerInput={false}
                        disabled={saving || sending}
                        previewOpen={false}
                        enterInsertsLine
                        keyboardHelp=""
                        aria-label={t("编辑排队消息")}
                        onValueChange={(value) =>
                          setEditing((current) => (current ? { ...current, text: value } : current))
                        }
                        onPaste={(event) => {
                          if (saving || sending) return;
                          const files: File[] = [];
                          for (const item of Array.from(event.clipboardData?.items ?? [])) {
                            if (item.kind === "file") {
                              const file = item.getAsFile();
                              if (file) files.push(file);
                            }
                          }
                          if (!files.length && event.clipboardData?.files?.length) {
                            files.push(...Array.from(event.clipboardData.files));
                          }
                          if (files.length) {
                            event.preventDefault();
                            addEditFiles(files);
                          }
                        }}
                        onKeyDown={(event) => {
                          if (
                            event.nativeEvent?.isComposing ||
                            event.isComposing ||
                            event.keyCode === 229 ||
                            saving ||
                            sending
                          ) return;
                          if (event.key === "Escape") {
                            event.preventDefault();
                            event.stopPropagation();
                            setEditing(undefined);
                            setEditError("");
                          } else if (
                            event.key === "Enter" &&
                            (event.metaKey || event.ctrlKey) &&
                            !event.altKey &&
                            !event.shiftKey &&
                            dirty &&
                            hasContent
                          ) {
                            event.preventDefault();
                            event.stopPropagation();
                            void saveEdit(editing);
                          }
                        }}
                      />
                    </div>
                    {editing.keptAttachments.length || editing.addedFiles.length ? (
                      <ul className="conversation-queue-edit-attachments" aria-label={t("附件")}>
                        {editing.keptAttachments.map((attachment) => (
                          <QueuedEditableAttachment
                            key={`kept-${attachment.storageKey ?? ""}-${attachment.index}`}
                            sessionId={session.id}
                            entryId={entry.id}
                            attachment={attachment}
                            enabled={online && !isOptimistic(entry)}
                            disabled={saving || sending}
                            onPreview={(preview) => setLightbox(preview)}
                            onRemove={() =>
                              setEditing((current) =>
                                current
                                  ? {
                                      ...current,
                                      keptAttachments: current.keptAttachments.filter(
                                        (item) => item.index !== attachment.index,
                                      ),
                                    }
                                  : current,
                              )
                            }
                          />
                        ))}
                        {editing.addedFiles.map((file, fileIdx) => (
                          <AddedQueueAttachment
                            key={`added-${fileIdx}-${file.name}-${file.size}`}
                            file={file}
                            disabled={saving || sending}
                            onPreview={() => setLightbox({ name: file.name, size: file.size, file })}
                            onRemove={() =>
                              setEditing((current) =>
                                current
                                  ? {
                                      ...current,
                                      addedFiles: current.addedFiles.filter((_, idx) => idx !== fileIdx),
                                    }
                                  : current,
                              )
                            }
                          />
                        ))}
                      </ul>
                    ) : null}
                    {editError ? (
                      <p className="conversation-queue-edit-error text-xs text-error-foreground" role="status">
                        {editError}
                      </p>
                    ) : null}
                    <div className="conversation-queue-edit-bar">
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={saving || sending}
                        onClick={() => editFileInput.current?.click()}
                      >
                        <ImagePlusIcon className="size-3" />
                        <span>{t("添加图片或文件")}</span>
                      </Button>
                      <div className="conversation-feature-actions flex justify-end gap-1.5">
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={saving}
                          onClick={() => {
                            setEditing(undefined);
                            setEditError("");
                          }}
                        >
                          {t("取消")}
                        </Button>
                        <Button
                          size="xs"
                          className="primary-button"
                          disabled={!online || saving || sending || !dirty || !hasContent}
                          onClick={() => void saveEdit(editing)}
                        >
                          {t("保存")}
                        </Button>
                      </div>
                    </div>
                  </div>
                ) : (
                  <QueueMessageRow
                    sessionId={session.id}
                    entry={entry}
                    online={online}
                    onPreview={(preview) => setLightbox(preview)}
                  >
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
      {lightbox ? (
        <QueueImageLightbox preview={lightbox} onClose={() => setLightbox(undefined)} />
      ) : null}
    </ComposerBanner.Attachment>
  );
}

function QueuedSummaryMedia({
  sessionId,
  entryId,
  attachment,
  enabled,
  onPreview,
}: {
  sessionId: string;
  entryId: string;
  attachment: QueuedAttachment;
  enabled: boolean;
  onPreview: (preview: LightboxPreview) => void;
}) {
  const { url, size, imageCandidate } = useQueuedAttachmentPreview(sessionId, entryId, attachment, enabled);
  if (!imageCandidate) return null;
  if (url) {
    return (
      <button
        type="button"
        className="conversation-queue-thumb"
        aria-label={t("查看队列图片 {0}", attachment.name)}
        data-tooltip={attachment.name}
        onClick={(event) => {
          event.stopPropagation();
          onPreview({ name: attachment.name, size, src: url });
        }}
      >
        <img src={url} alt={attachment.name} />
      </button>
    );
  }
  return (
    <span className="conversation-queue-attachment" data-tooltip={attachment.name} data-tooltip-overflow="">
      <ImageIcon className="size-3 shrink-0" aria-hidden="true" />
      <span className="conversation-queue-attachment-name" data-tooltip-text="">{attachment.name}</span>
    </span>
  );
}

function QueuedDetailAttachment({
  sessionId,
  entryId,
  attachment,
  enabled,
  onPreview,
}: {
  sessionId: string;
  entryId: string;
  attachment: QueuedAttachment;
  enabled: boolean;
  onPreview: (preview: LightboxPreview) => void;
}) {
  const { url, size, imageCandidate } = useQueuedAttachmentPreview(sessionId, entryId, attachment, enabled);
  if (imageCandidate && url) {
    return (
      <button
        type="button"
        className="conversation-queue-detail-image"
        aria-label={t("查看队列图片 {0}", attachment.name)}
        data-tooltip={attachment.name} data-tooltip-overflow=""
        onClick={() => onPreview({ name: attachment.name, size, src: url })}
      >
        <img src={url} alt={attachment.name} />
        <span className="conversation-queue-attachment-name" data-tooltip-text="">{attachment.name}</span>
      </button>
    );
  }
  const Icon = imageCandidate ? ImageIcon : PaperclipIcon;
  return (
    <span className="conversation-queue-attachment" data-tooltip={attachment.name} data-tooltip-overflow="">
      <Icon className="size-3 shrink-0" aria-hidden="true" />
      <span className="conversation-queue-attachment-name" data-tooltip-text="">{attachment.name}</span>
    </span>
  );
}

function QueuedEditableAttachment({
  sessionId,
  entryId,
  attachment,
  enabled,
  disabled,
  onPreview,
  onRemove,
}: {
  sessionId: string;
  entryId: string;
  attachment: QueuedAttachment;
  enabled: boolean;
  disabled: boolean;
  onPreview: (preview: LightboxPreview) => void;
  onRemove: () => void;
}) {
  const { url, size, imageCandidate } = useQueuedAttachmentPreview(sessionId, entryId, attachment, enabled);
  if (imageCandidate && url) {
    return (
      <li className="conversation-queue-edit-card is-image">
        <button
          type="button"
          className="conversation-queue-edit-thumb"
          aria-label={t("查看队列图片 {0}", attachment.name)}
          data-tooltip={attachment.name}
          onClick={() => onPreview({ name: attachment.name, size, src: url })}
        >
          <img src={url} alt={attachment.name} />
        </button>
        <button
          type="button"
          className="conversation-queue-edit-remove"
          disabled={disabled}
          aria-label={t("移除 {0}", attachment.name)}
          data-tooltip={t("移除 {0}", attachment.name)}
          onClick={onRemove}
        >
          <span aria-hidden="true">×</span>
        </button>
      </li>
    );
  }
  const Icon = imageCandidate ? ImageIcon : PaperclipIcon;
  return (
    <li className="conversation-queue-edit-card">
      <Icon className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span className="conversation-queue-attachment-name" data-tooltip={attachment.name} data-tooltip-overflow="">{attachment.name}</span>
      <button
        type="button"
        className="conversation-queue-edit-file-remove"
        disabled={disabled}
        aria-label={t("移除 {0}", attachment.name)}
        data-tooltip={t("移除 {0}", attachment.name)}
        onClick={onRemove}
      >
        <span aria-hidden="true">×</span>
      </button>
    </li>
  );
}

function AddedQueueAttachment({
  file,
  disabled,
  onPreview,
  onRemove,
}: {
  file: File;
  disabled: boolean;
  onPreview: () => void;
  onRemove: () => void;
}) {
  const [src, setSrc] = useState<string>();
  const isImage = isPreviewableImageFile(file);
  useEffect(() => {
    if (!isImage) return;
    const url = URL.createObjectURL(file);
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [file, isImage]);

  if (isImage && src) {
    return (
      <li className="conversation-queue-edit-card is-image">
        <button
          type="button"
          className="conversation-queue-edit-thumb"
          aria-label={t("查看队列图片 {0}", file.name)}
          data-tooltip={file.name}
          onClick={onPreview}
        >
          <img src={src} alt={file.name} />
        </button>
        <button
          type="button"
          className="conversation-queue-edit-remove"
          disabled={disabled}
          aria-label={t("移除 {0}", file.name)}
          data-tooltip={t("移除 {0}", file.name)}
          onClick={onRemove}
        >
          <span aria-hidden="true">×</span>
        </button>
      </li>
    );
  }

  return (
    <li className="conversation-queue-edit-card">
      <PaperclipIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span className="conversation-queue-attachment-name" data-tooltip={file.name} data-tooltip-overflow="">{file.name}</span>
      <span className="text-[11px] text-muted-foreground">{formatAttachmentBytes(file.size)}</span>
      <button
        type="button"
        className="conversation-queue-edit-file-remove"
        disabled={disabled}
        aria-label={t("移除 {0}", file.name)}
        data-tooltip={t("移除 {0}", file.name)}
        onClick={onRemove}
      >
        <span aria-hidden="true">×</span>
      </button>
    </li>
  );
}

function QueueImageLightbox({ preview, onClose }: { preview: LightboxPreview; onClose: () => void }) {
  const [fileSrc, setFileSrc] = useState<string>();
  useEffect(() => {
    if (!preview.file) {
      setFileSrc(undefined);
      return;
    }
    const url = URL.createObjectURL(preview.file);
    setFileSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [preview.file]);

  const src = preview.src ?? fileSrc;
  return (
    <ModalBackdrop onClose={onClose} initialFocus="button">
      <div className="t3-portal composer-image-lightbox conversation-queue-lightbox" role="dialog" aria-modal="true"
        aria-label={preview.name} tabIndex={-1}>
        <header>
          <span className="composer-image-lightbox-title" data-tooltip={preview.name} data-tooltip-overflow="">
            {preview.name}
            {preview.size !== undefined ? <small>{formatAttachmentBytes(preview.size)}</small> : null}
          </span>
          <button type="button" className="ghost-button" onClick={onClose}>{t("关闭")}</button>
        </header>
        {src ? <img src={src} alt={preview.name} /> : null}
      </div>
    </ModalBackdrop>
  );
}

function QueueMessageRow({
  sessionId,
  entry,
  online,
  onPreview,
  children,
}: {
  sessionId: string;
  entry: QueuedConversationMessage;
  online: boolean;
  onPreview: (preview: LightboxPreview) => void;
  children: ReactNode;
}) {
  const { toast } = useApp();
  const [expanded, setExpanded] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const detailsId = useId();
  const { text } = entry;
  const attachments = normalizeEntryAttachments(entry);
  const attachmentNames = attachments.map((item) => item.name);
  const imageAttachments = attachments.filter((item) => canPreviewAttachment(item.name, item.mimeType));
  const fileAttachments = attachments.filter((item) => !canPreviewAttachment(item.name, item.mimeType));
  const copyLabel = text ? t("复制消息全文") : t("复制附件名");
  const canFetchPreview = online && !isOptimistic(entry);

  const summaryContent = (
    <>
      {text ? (
        <span
          className="conversation-queue-preview min-w-0 text-xs text-foreground"
          data-tooltip={attachmentNames.length ? `${text}\n(${attachmentNames.join(", ")})` : text}
        >
          {text}
        </span>
      ) : null}
      {fileAttachments.length ? (
        <span className="conversation-queue-attachments" aria-label={t("附件")}>
          {fileAttachments.map((attachment) => (
            <span className="conversation-queue-attachment" key={`${attachment.index}-${attachment.name}`} data-tooltip={attachment.name} data-tooltip-overflow="">
              <PaperclipIcon className="size-3 shrink-0" aria-hidden="true" />
              <span className="conversation-queue-attachment-name" data-tooltip-text="">{attachment.name}</span>
            </span>
          ))}
        </span>
      ) : null}
      {!text && !fileAttachments.length && imageAttachments.length ? (
        <span className="conversation-queue-preview min-w-0 text-xs text-muted-foreground">
          {t("{0} 个附件", imageAttachments.length)}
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
          {expanded ? t("收起详情") : summaryContent}
        </button>
        {expanded ? (
          <Button size="xs" variant="ghost" aria-label={copyLabel} data-tooltip={copyLabel}
            onClick={() => void copyTextWithFeedback(text || attachmentNames.join("\n"), toast)}>
            <CopyIcon className="size-3" />{t("复制")}
          </Button>
        ) : null}
      </div>
      {!expanded && imageAttachments.length ? (
        <div className="conversation-queue-row-media" aria-label={t("附件")}>
          {imageAttachments.map((attachment) => (
            <QueuedSummaryMedia
              key={`${attachment.storageKey ?? ""}-${attachment.index}-${attachment.name}`}
              sessionId={sessionId}
              entryId={entry.id}
              attachment={attachment}
              enabled={canFetchPreview}
              onPreview={onPreview}
            />
          ))}
        </div>
      ) : null}
      {children}
      <div className="conversation-queue-details" id={detailsId} hidden={!expanded}>
        {expanded ? (
          <>
            {text ? <span className="conversation-queue-preview min-w-0 text-xs text-foreground">{text}</span> : null}
            {attachments.length ? (
              <span className="conversation-queue-attachments" aria-label={t("附件")}>
                {attachments.map((attachment) => (
                  <QueuedDetailAttachment
                    key={`${attachment.storageKey ?? ""}-${attachment.index}-${attachment.name}`}
                    sessionId={sessionId}
                    entryId={entry.id}
                    attachment={attachment}
                    enabled={canFetchPreview}
                    onPreview={onPreview}
                  />
                ))}
              </span>
            ) : null}
          </>
        ) : null}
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
