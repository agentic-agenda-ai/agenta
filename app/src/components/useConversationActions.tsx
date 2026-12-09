import { useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { t } from "../lib/i18n";
import type { Session, SessionEvent, UploadAttachment } from "../protocol";
import { useApp } from "../state";
import {
  conversationDraftKey,
  hasConversationDraft,
  useConversationDraft,
} from "../lib/conversation-drafts";
import type { ConversationContextRef } from "../lib/conversation-context";
import type { ComposerDraftPatch } from "./TodoConversation";
import type { SessionConversationMessage } from "./SessionConversation";
import { Button } from "./t3-ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./t3-ui/dialog";
import "./ConversationFeatures.css";

export function visibleConversationEvents(
  events: SessionEvent[] | undefined,
): SessionEvent[] | undefined {
  if (!events) return;
  const cuts = new Map<number, { afterSeq: number; beforeSeq: number }>();
  for (const event of events) {
    const marker =
      event.kind === "notice" &&
      (event.data as { historyRewind?: { afterSeq: number; beforeSeq: number } } | null)
        ?.historyRewind;
    if (
      marker &&
      Number.isSafeInteger(marker.afterSeq) &&
      marker.afterSeq >= 0 &&
      Number.isSafeInteger(marker.beforeSeq) &&
      marker.beforeSeq < event.seq &&
      marker.beforeSeq >= marker.afterSeq
    ) {
      cuts.set(event.seq, marker);
    }
  }
  if (!cuts.size) return events;
  return events.filter(
    (event) =>
      !cuts.has(event.seq) &&
      ![...cuts.values()].some(
        ({ afterSeq, beforeSeq }) => event.seq > afterSeq && event.seq <= beforeSeq,
      ),
  );
}

function makeFile(upload: UploadAttachment): File {
  const bytes = Uint8Array.from(atob(upload.data), (character) => character.charCodeAt(0));
  return new File([bytes], upload.name, { type: upload.mimeType });
}

function RewindMessageDialog({
  session,
  events,
  editTarget,
  idle,
  editable,
  onApplied,
  onClose,
}: {
  session: Session;
  events: SessionEvent[] | undefined;
  editTarget: SessionConversationMessage;
  idle: boolean;
  editable: boolean;
  onApplied: (sessionId: string, draft: ComposerDraftPatch) => void;
  onClose: () => void;
}) {
  const { rpc, toast } = useApp();
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const label = useId();
  const key = conversationDraftKey("session", session.id);
  const draft = useConversationDraft(key);
  const stash = useConversationDraft(`${key}:stash`);
  const draftFull = hasConversationDraft(draft.draft) && hasConversationDraft(stash.draft);
  const original = events?.find(
    (entry) => entry.seq === editTarget.seq && entry.kind === "user_message",
  );
  const canRewind = Boolean(idle && editable && original && draft.ready && stash.ready && !draftFull);
  const restoreAvailable = Boolean(
    session.branch &&
      (original?.data as { checkpointTurnId?: string } | undefined)?.checkpointTurnId,
  );

  async function rewind(restoreFiles: boolean) {
    if (!canRewind || lock.current || (restoreFiles && !restoreAvailable)) return;
    lock.current = true;
    setBusy(true);
    try {
      const result = await rpc<{
        session: Session;
        text: string;
        attachments: UploadAttachment[];
        unavailableAttachments?: string[];
      }>("session.rewind", { sessionId: editTarget.sessionId, seq: editTarget.seq, restoreFiles });
      onApplied(result.session.id, { text: result.text, files: result.attachments.map(makeFile) });
      onClose();
      if (result.unavailableAttachments?.length) {
        toast(t("无法恢复旧附件 {0}", result.unavailableAttachments.join(" · ")), "warning");
      }
    } catch {
      // Keep the dialog and draft available for a retry.
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup
        className="conversation-rewind-dialog"
        aria-labelledby={label}
        showCloseButton={!busy}
      >
        <DialogHeader>
          <DialogTitle id={label}>{t("从这条消息重来")}</DialogTitle>
          <DialogDescription>
            {t("这条消息会回到输入框。后续消息会从当前对话中收起，发送后从这里继续。")}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <blockquote className="rounded-xl border border-border bg-secondary px-3.5 py-2.5 text-sm text-foreground">
            {editTarget.text || t("附件消息")}
          </blockquote>
          {!canRewind ? (
            <p className="text-xs text-warning-foreground" role="status">
              {t(
                draftFull
                  ? "请先腾出草稿或暂存位置，再恢复旧消息。"
                  : "当前无法编辑这条历史消息。",
              )}
            </p>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <Button
            variant="ghost"
            autoFocus
            disabled={busy}
            onClick={onClose}
          >
            {t("取消")}
          </Button>
          {restoreAvailable ? (
            <Button
              variant="outline"
              disabled={busy || !canRewind}
              onClick={() => void rewind(true)}
            >
              {t("同时恢复到当时的文件")}
            </Button>
          ) : null}
          <Button
            variant="default"
            className="primary"
            disabled={busy || !canRewind}
            onClick={() => void rewind(false)}
          >
            {t("编辑消息，保留当前文件")}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export function useConversationActions(
  session: Session | undefined,
  events: SessionEvent[] | undefined,
  editable: boolean,
  onForkedConversation?: (session: Session) => void,
) {
  const { rpc, connection } = useApp();
  const [patch, setPatch] = useState<{ sessionId: string; draft: ComposerDraftPatch }>();
  const [edit, setEdit] = useState<SessionConversationMessage>();
  const lock = useRef(false);
  const sessionId = session?.id;
  const sessionTitle = session?.title;
  const activeSession = useRef(sessionId);
  useLayoutEffect(() => {
    activeSession.current = sessionId;
    return () => {
      activeSession.current = undefined;
    };
  }, [sessionId]);
  const visible = useMemo(() => visibleConversationEvents(events), [events]);
  const usable = Boolean(session && session.status !== "archived" && connection === "online");
  const idle = Boolean(
    usable && session && !["starting", "running", "waiting_approval"].includes(session.status),
  );
  const editTarget = edit?.sessionId === sessionId ? edit : undefined;

  const addReference = useCallback(
    (reference: ConversationContextRef) => {
      if (sessionId) setPatch({ sessionId, draft: { reference } });
    },
    [sessionId],
  );

  const consumePatch = useCallback(
    (applied: ComposerDraftPatch) =>
      setPatch((current) => (current?.draft === applied ? undefined : current)),
    [],
  );

  const fork = useCallback(
    async (target: SessionConversationMessage) => {
      if (lock.current) return;
      lock.current = true;
      try {
        const child = await rpc<Session>("session.fork", {
          sessionId: target.sessionId,
          seq: target.seq,
        });
        if (activeSession.current === target.sessionId) onForkedConversation?.(child);
      } catch {
        // The shared RPC client shows the error.
      } finally {
        lock.current = false;
      }
    },
    [onForkedConversation, rpc],
  );

  const onQuote = useMemo(
    () =>
      usable && editable && sessionId
        ? (text: string, seq: number) =>
            addReference({
              kind: "quote",
              text,
              sessionId,
              eventId: String(seq),
              label: sessionTitle ?? "",
            })
        : undefined,
    [addReference, editable, sessionId, sessionTitle, usable],
  );

  const timeline = useMemo(
    () => ({
      onEditMessage: idle && editable ? setEdit : undefined,
      onForkMessage: usable && onForkedConversation ? fork : undefined,
      onQuote,
    }),
    [editable, fork, idle, onForkedConversation, onQuote, usable],
  );

  return {
    visible,
    draftPatch: sessionId && patch?.sessionId === sessionId ? patch.draft : undefined,
    consumePatch,
    addReference,
    timeline,
    dialog:
      session && editTarget ? (
        <RewindMessageDialog
          session={session}
          events={visible}
          editTarget={editTarget}
          idle={idle}
          editable={editable}
          onApplied={(appliedSessionId, draft) => setPatch({ sessionId: appliedSessionId, draft })}
          onClose={() => setEdit((current) => (current === editTarget ? undefined : current))}
        />
      ) : null,
  };
}
