import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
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

export function useConversationActions(
  session: Session | undefined,
  events: SessionEvent[] | undefined,
  editable: boolean,
  onForkedConversation?: (session: Session) => void,
) {
  const { rpc, connection, toast } = useApp();
  const [patch, setPatch] = useState<{ sessionId: string; draft: ComposerDraftPatch }>();
  const [edit, setEdit] = useState<SessionConversationMessage>();
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const label = useId();
  const activeSession = useRef(session?.id);
  useLayoutEffect(() => {
    activeSession.current = session?.id;
    return () => {
      activeSession.current = undefined;
    };
  }, [session?.id]);
  const visible = useMemo(() => visibleConversationEvents(events), [events]);
  const usable = session && session.status !== "archived" && connection === "online";
  const idle = usable && !["starting", "running", "waiting_approval"].includes(session.status);
  const editTarget = edit?.sessionId === session?.id ? edit : undefined;
  const key = conversationDraftKey("session", session?.id);
  const draft = useConversationDraft(key);
  const stash = useConversationDraft(`${key}:stash`);
  const draftFull = hasConversationDraft(draft.draft) && hasConversationDraft(stash.draft);
  const original = visible?.find(
    (entry) => entry.seq === editTarget?.seq && entry.kind === "user_message",
  );
  const canRewind = Boolean(idle && editable && original && draft.ready && stash.ready && !draftFull);
  const restoreAvailable = Boolean(
    session?.branch &&
      (original?.data as { checkpointTurnId?: string } | undefined)?.checkpointTurnId,
  );

  function addReference(reference: ConversationContextRef) {
    if (session) setPatch({ sessionId: session.id, draft: { reference } });
  }

  async function fork(target: SessionConversationMessage) {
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
  }

  async function rewind(restoreFiles: boolean) {
    if (!editTarget || !canRewind || lock.current || (restoreFiles && !restoreAvailable)) return;
    lock.current = true;
    setBusy(true);
    try {
      const result = await rpc<{
        session: Session;
        text: string;
        attachments: UploadAttachment[];
        unavailableAttachments?: string[];
      }>("session.rewind", { sessionId: editTarget.sessionId, seq: editTarget.seq, restoreFiles });
      setPatch({
        sessionId: result.session.id,
        draft: { text: result.text, files: result.attachments.map(makeFile) },
      });
      setEdit((current) => (current === editTarget ? undefined : current));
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

  return {
    visible,
    draftPatch: session && patch?.sessionId === session.id ? patch.draft : undefined,
    consumePatch: (applied: ComposerDraftPatch) =>
      setPatch((current) => (current?.draft === applied ? undefined : current)),
    addReference,
    timeline: {
      onEditMessage: idle && editable ? setEdit : undefined,
      onForkMessage: usable && onForkedConversation ? fork : undefined,
      onQuote:
        usable && editable
          ? (text: string, seq: number) =>
              addReference({
                kind: "quote",
                text,
                sessionId: session.id,
                eventId: String(seq),
                label: session.title,
              })
          : undefined,
    },
    dialog: editTarget ? (
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open && !busy) setEdit(undefined);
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
              onClick={() => setEdit(undefined)}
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
    ) : null,
  };
}
