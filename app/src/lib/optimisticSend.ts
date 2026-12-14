import { useSyncExternalStore } from "react";
import type { ConversationDraft } from "./conversation-drafts";
import type { SessionEvent } from "../protocol";

export type OptimisticAttachment = {
  name: string;
  mimeType: string;
  previewUrl?: string;
};

export type OptimisticMessage = {
  id: string;
  sessionId: string;
  text: string;
  attachments: OptimisticAttachment[];
  createdAt: string;
  afterSeq: number;
  status: "sending" | "failed";
  error?: string;
  draftKey?: string;
  draftSnapshot?: ConversationDraft;
};

type CreateOptimisticInput = {
  text: string;
  attachments: OptimisticAttachment[];
  afterSeq: number;
  createdAt?: string;
  draftKey?: string;
  draftSnapshot?: ConversationDraft;
};

const EMPTY_LIST: readonly OptimisticMessage[] = [];
const messagesBySession = new Map<string, readonly OptimisticMessage[]>();
const listenersBySession = new Map<string, Set<() => void>>();
const retryHandlersBySession = new Map<string, (entry: OptimisticMessage) => void>();
let nextLocalId = 0;

function eventRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

const legacyAcpRestoreFailure = /^(?:运行时出错[：:]\s*)?无法恢复原 ACP 会话，消息尚未发送(?:[：:]|$)/;

export function isAuthenticationRequired(message: string | undefined) {
  return Boolean(message && /\b(?:authentication[ _-]required|not logged in|login required)\b|需要登录|尚未登录|请(?:先|重新)?登录/i.test(message));
}

export function preSendFailure(event: SessionEvent) {
  if (event.kind !== "error") return;
  const data = eventRecord(event.data);
  const detail = event.text?.trim();
  if (data?.phase === "before_send") {
    return { detail, authenticationRequired: data.reason === "authentication_required" };
  }
  if (data?.phase == null && !data?.turnId && !eventRecord(data?.turn)?.id &&
      detail && legacyAcpRestoreFailure.test(detail)) {
    return { detail, authenticationRequired: isAuthenticationRequired(detail) };
  }
}

export function latestSendOutcome(events: readonly SessionEvent[] = []) {
  let latestFailure: (NonNullable<ReturnType<typeof preSendFailure>> & { seq: number }) | undefined;
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event.kind === "user_message") {
      const data = eventRecord(event.data);
      if (!data?.autoResume && !data?.questionAnswer && !data?.delegationFollowup && !data?.scheduledFollowup) {
        return { latestFailure, deliveredSeq: event.seq };
      }
    }
    if (!latestFailure) {
      const failure = preSendFailure(event);
      if (failure) latestFailure = { ...failure, seq: event.seq };
    }
  }
  return { latestFailure, deliveredSeq: 0 };
}

function emit(sessionId: string) {
  const listeners = listenersBySession.get(sessionId);
  if (!listeners) return;
  for (const listener of listeners) listener();
}

function revokeAttachmentUrls(attachments: readonly OptimisticAttachment[]) {
  for (const file of attachments) {
    if (file.previewUrl && typeof URL.revokeObjectURL === "function") {
      try {
        URL.revokeObjectURL(file.previewUrl);
      } catch {
        // Ignore already-revoked or synthetic test URLs.
      }
    }
  }
}

function attachmentCountFromEvent(event: SessionEvent): number {
  const data = event.data as Record<string, unknown> | null | undefined;
  return Array.isArray(data?.attachments) ? data.attachments.length : 0;
}

export function addOptimisticMessage(sessionId: string, input: CreateOptimisticInput): string {
  const id = `optimistic:${++nextLocalId}`;
  const entry: OptimisticMessage = {
    id,
    sessionId,
    text: input.text.trim(),
    attachments: input.attachments,
    createdAt: input.createdAt ?? new Date().toISOString(),
    afterSeq: input.afterSeq,
    status: "sending",
    draftKey: input.draftKey,
    draftSnapshot: input.draftSnapshot,
  };
  const current = messagesBySession.get(sessionId) ?? EMPTY_LIST;
  messagesBySession.set(sessionId, [...current, entry]);
  emit(sessionId);
  return id;
}

export function updateOptimisticMessageText(sessionId: string, id: string, text: string) {
  const current = messagesBySession.get(sessionId);
  if (!current) return;
  const trimmed = text.trim();
  let changed = false;
  const next = current.map((entry) => {
    if (entry.id !== id || entry.text === trimmed) return entry;
    changed = true;
    return { ...entry, text: trimmed };
  });
  if (!changed) return;
  messagesBySession.set(sessionId, next);
  emit(sessionId);
}

export function removeOptimisticMessage(sessionId: string, id: string) {
  const current = messagesBySession.get(sessionId);
  if (!current) return;
  const removed = current.find((entry) => entry.id === id);
  if (!removed) return;
  revokeAttachmentUrls(removed.attachments);
  const next = current.filter((entry) => entry.id !== id);
  if (next.length) messagesBySession.set(sessionId, next);
  else messagesBySession.delete(sessionId);
  emit(sessionId);
}

export function clearOptimisticMessages(sessionId: string) {
  const current = messagesBySession.get(sessionId);
  if (!current) return;
  for (const entry of current) revokeAttachmentUrls(entry.attachments);
  messagesBySession.delete(sessionId);
  emit(sessionId);
}

/**
 * Pure helper returning IDs of optimistic messages that have already been
 * materialized as persisted `user_message` events. Matches 1-to-1 greedily in
 * seq order so repeated identical messages reconcile accurately.
 */
export function matchedOptimisticIds(
  optimistic: readonly OptimisticMessage[],
  events: readonly SessionEvent[],
): Set<string> {
  const matched = new Set<string>();
  if (!optimistic.length || !events.length) return matched;
  const consumedSeqs = new Set<number>();
  for (const pending of optimistic) {
    const hit = events.find(
      (event) =>
        event.kind === "user_message" &&
        event.seq > pending.afterSeq &&
        !consumedSeqs.has(event.seq) &&
        (event.text ?? "").trim() === pending.text &&
        attachmentCountFromEvent(event) === pending.attachments.length,
    );
    if (hit) {
      consumedSeqs.add(hit.seq);
      matched.add(pending.id);
    }
  }
  return matched;
}

export function hasUnmatchedOptimisticMessages(
  optimistic: readonly OptimisticMessage[],
  events: readonly SessionEvent[] | undefined,
): boolean {
  const sending = optimistic.filter((entry) => entry.status === "sending");
  if (!sending.length) return false;
  if (!events?.length) return true;
  return matchedOptimisticIds(sending, events).size < sending.length;
}

export function markOptimisticMessageFailed(sessionId: string, id: string, error?: string) {
  const current = messagesBySession.get(sessionId);
  if (!current) return;
  let changed = false;
  const next = current.map((entry) => {
    if (entry.id !== id) return entry;
    if (entry.status === "failed" && entry.error === error) return entry;
    changed = true;
    return { ...entry, status: "failed" as const, error };
  });
  if (!changed) return;
  messagesBySession.set(sessionId, next);
  emit(sessionId);
}

export function registerOptimisticRetryHandler(
  sessionId: string,
  handler: (entry: OptimisticMessage) => void,
): () => void {
  retryHandlersBySession.set(sessionId, handler);
  return () => {
    if (retryHandlersBySession.get(sessionId) === handler) {
      retryHandlersBySession.delete(sessionId);
    }
  };
}

export function retryOptimisticMessage(sessionId: string, id: string): boolean {
  const entry = messagesBySession.get(sessionId)?.find((item) => item.id === id);
  const handler = retryHandlersBySession.get(sessionId);
  if (!entry || !handler) return false;
  handler(entry);
  return true;
}

export function findAsyncFailedOptimisticMessages(
  optimistic: readonly OptimisticMessage[],
  events: readonly SessionEvent[],
  sessionStatus: string | undefined,
): Array<{ entry: OptimisticMessage; error?: string; beforeSend?: boolean }> {
  const sending = optimistic.filter((entry) => entry.status === "sending");
  if (!sending.length) return [];
  const matched = matchedOptimisticIds(sending, events);
  const idleAfterSend =
    sessionStatus === "failed" ||
    sessionStatus === "interrupted" ||
    sessionStatus === "waiting_input" ||
    sessionStatus === "completed";
  const failed: Array<{ entry: OptimisticMessage; error?: string; beforeSend?: boolean }> = [];
  for (const entry of sending) {
    if (matched.has(entry.id)) continue;
    const later = events.filter((event) => event.seq > entry.afterSeq);
    if (later.some((event) => event.kind === "turn_started")) continue;
    const readinessFailure = later.find((event) => preSendFailure(event));
    if (readinessFailure) {
      failed.push({ entry, beforeSend: true, error: readinessFailure.text ?? undefined });
      continue;
    }
    let laterError: string | undefined;
    let hasFailedStatus = sessionStatus === "failed";
    for (const event of later) {
      if (event.kind === "error") {
        const data = event.data as { willRetry?: boolean } | null | undefined;
        if (data?.willRetry !== true) {
          laterError = event.text?.trim() || laterError || "发送失败";
        }
      } else if (event.kind === "status" && event.status === "failed") {
        hasFailedStatus = true;
      }
    }
    if (hasFailedStatus || (laterError !== undefined && idleAfterSend)) {
      failed.push({ entry, error: laterError });
    }
  }
  return failed;
}

export function reconcileOptimisticMessages(sessionId: string, events: readonly SessionEvent[]) {
  const current = messagesBySession.get(sessionId);
  if (!current?.length || !events.length) return;
  const matched = matchedOptimisticIds(current, events);
  if (!matched.size) return;
  for (const entry of current) {
    if (matched.has(entry.id)) revokeAttachmentUrls(entry.attachments);
  }
  const remaining = current.filter((entry) => !matched.has(entry.id));
  if (remaining.length) messagesBySession.set(sessionId, remaining);
  else messagesBySession.delete(sessionId);
  emit(sessionId);
}

export function getOptimisticMessages(sessionId: string | undefined): readonly OptimisticMessage[] {
  if (!sessionId) return EMPTY_LIST;
  return messagesBySession.get(sessionId) ?? EMPTY_LIST;
}

export function useOptimisticMessages(sessionId: string | undefined): readonly OptimisticMessage[] {
  return useSyncExternalStore(
    (listener) => {
      if (!sessionId) return () => {};
      let set = listenersBySession.get(sessionId);
      if (!set) {
        set = new Set();
        listenersBySession.set(sessionId, set);
      }
      set.add(listener);
      return () => {
        set.delete(listener);
        if (set.size === 0) listenersBySession.delete(sessionId);
      };
    },
    () => getOptimisticMessages(sessionId),
    () => EMPTY_LIST,
  );
}
