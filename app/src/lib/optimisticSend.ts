import { useSyncExternalStore } from "react";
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
};

type CreateOptimisticInput = {
  text: string;
  attachments: OptimisticAttachment[];
  afterSeq: number;
  createdAt?: string;
};

const EMPTY_LIST: readonly OptimisticMessage[] = [];
const messagesBySession = new Map<string, readonly OptimisticMessage[]>();
const listenersBySession = new Map<string, Set<() => void>>();
let nextLocalId = 0;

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
  if (!optimistic.length) return false;
  if (!events?.length) return true;
  return matchedOptimisticIds(optimistic, events).size < optimistic.length;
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
