import { useCallback, useSyncExternalStore } from "react";
import type { RuntimeKind } from "../protocol";
import type { ConversationDraft } from "./conversation-drafts";

type LocalSendFailure = {
  afterSeq: number;
  detail?: string;
  runtime?: RuntimeKind;
  summary?: string;
};

type Snapshot = {
  clearedThrough: number;
  localFailure?: LocalSendFailure;
  deferredDrafts: readonly ConversationDraft[];
};

const empty: Snapshot = { clearedThrough: 0, deferredDrafts: [] };
const snapshots = new Map<string, Snapshot>();
const listeners = new Map<string, Set<() => void>>();

function getSnapshot(key: string) {
  return snapshots.get(key) ?? empty;
}

function update(key: string, changes: Partial<Snapshot>) {
  snapshots.set(key, { ...getSnapshot(key), ...changes });
  listeners.get(key)?.forEach((listener) => listener());
}

export function reportSendFailure(key: string, localFailure: LocalSendFailure) {
  update(key, { localFailure });
}

export function clearSendFailure(key: string, throughSeq?: number) {
  const snapshot = getSnapshot(key);
  const clearedThrough = Math.max(snapshot.clearedThrough, throughSeq ?? 0);
  if (snapshot.localFailure || clearedThrough !== snapshot.clearedThrough) {
    update(key, { clearedThrough, localFailure: undefined });
  }
}

export function deferUnsentDraft(key: string, draft: ConversationDraft) {
  update(key, { deferredDrafts: [...getSnapshot(key).deferredDrafts, draft] });
}

export function removeDeferredDraft(key: string) {
  update(key, { deferredDrafts: getSnapshot(key).deferredDrafts.slice(1) });
}

export function useSendFailure(key: string) {
  const subscribe = useCallback((listener: () => void) => {
    const set = listeners.get(key) ?? new Set<() => void>();
    set.add(listener);
    listeners.set(key, set);
    return () => {
      set.delete(listener);
      if (!set.size) listeners.delete(key);
    };
  }, [key]);
  return useSyncExternalStore(subscribe, () => getSnapshot(key), () => empty);
}
