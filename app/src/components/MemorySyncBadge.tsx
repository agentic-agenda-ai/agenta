import { CircleCheckIcon, Clock3Icon, TriangleAlertIcon } from "lucide-react";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import type { MemorySyncStatus } from "../protocol";
import { t } from "../lib/i18n";
import { useApp } from "../state";

// Undefined while offline, loading or unsupported. Null means the status
// lookup failed, which does not establish that delivery itself failed.
type SyncResult = MemorySyncStatus | null | undefined;

type MemorySyncEntry = {
  status: SyncResult;
  /** Latest revision whose result (including an unavailable failure) was applied. */
  appliedRevision?: number;
  /** Latest revision requested by any mounted instance. */
  desiredRevision?: number;
  inflight: boolean;
  requestId: number;
  listeners: Set<() => void>;
};

const memorySyncEntries = new Map<string, MemorySyncEntry>();

function entryFor(sessionId: string): MemorySyncEntry {
  let entry = memorySyncEntries.get(sessionId);
  if (!entry) {
    entry = {
      status: undefined,
      inflight: false,
      requestId: 0,
      listeners: new Set(),
    };
    memorySyncEntries.set(sessionId, entry);
  }
  return entry;
}

function emit(entry: MemorySyncEntry) {
  for (const listener of entry.listeners) listener();
}

export function invalidateMemorySyncStatus(sessionId: string): void {
  const entry = memorySyncEntries.get(sessionId);
  if (!entry) return;
  entry.requestId += 1;
  entry.inflight = false;
  entry.desiredRevision = undefined;
  entry.appliedRevision = undefined;
  const changed = entry.status !== undefined;
  entry.status = undefined;
  if (changed) emit(entry);
}

function startRequest(
  entry: MemorySyncEntry,
  sessionId: string,
  rpc: ReturnType<typeof useApp>["rpc"],
  revision: number,
): void {
  const requestId = ++entry.requestId;
  entry.inflight = true;
  const finish = (status: SyncResult) => {
    if (entry.requestId !== requestId) return;
    entry.inflight = false;
    const desired = entry.desiredRevision;
    if (desired !== undefined && desired > revision) {
      startRequest(entry, sessionId, rpc, desired);
      return;
    }
    entry.status = status;
    entry.appliedRevision = revision;
    emit(entry);
  };
  void rpc<MemorySyncStatus>("memory.status", { sessionId }, { quiet: true })
    .then((status) => finish(status))
    .catch((error: unknown) => {
      const unsupported = error && typeof error === "object" && "code" in error && error.code === -32601;
      finish(unsupported ? undefined : null);
    });
}

function requestMemorySyncStatus(
  sessionId: string,
  rpc: ReturnType<typeof useApp>["rpc"],
  revision: number,
): void {
  const entry = entryFor(sessionId);
  entry.desiredRevision = entry.desiredRevision === undefined
    ? revision
    : Math.max(entry.desiredRevision, revision);
  if (entry.inflight) return;
  if (entry.appliedRevision === revision) return;
  startRequest(entry, sessionId, rpc, revision);
}

/**
 * Shared per-session sync status. Revision changes are driven by AppProvider
 * events (memory/group/agent changes, memoryContext notices and snapshots),
 * never by streaming session updates, and multiple badge instances share one
 * request/cache entry per session.
 */
export function useMemorySyncStatus(sessionId: string | undefined): SyncResult {
  const { connection, memorySyncRevision, rpc } = useApp();
  const subscribe = useCallback((listener: () => void) => {
    if (!sessionId) return () => {};
    const entry = entryFor(sessionId);
    entry.listeners.add(listener);
    return () => {
      entry.listeners.delete(listener);
    };
  }, [sessionId]);
  const getSnapshot = useCallback(
    () => (sessionId ? entryFor(sessionId).status : undefined),
    [sessionId],
  );
  const status = useSyncExternalStore(subscribe, getSnapshot, () => undefined);

  useEffect(() => {
    if (!sessionId) return;
    if (connection !== "online") {
      invalidateMemorySyncStatus(sessionId);
      return;
    }
    requestMemorySyncStatus(sessionId, rpc, memorySyncRevision);
  }, [connection, memorySyncRevision, rpc, sessionId]);

  return connection === "online" ? status : undefined;
}

function SyncLookupError({ sessionId }: { sessionId: string }) {
  const { rpc, memorySyncRevision } = useApp();
  return (
    <button type="button" className="memory-sync-warning" onClick={() => {
      invalidateMemorySyncStatus(sessionId);
      requestMemorySyncStatus(sessionId, rpc, memorySyncRevision);
    }}>
      <TriangleAlertIcon size={13} aria-hidden="true" />
      {t("无法获取记忆同步状态，点击重试")}
    </button>
  );
}

// In chat only surface actionable exceptions. Pending changes are normal
// until the next send and the full state belongs on the memory tab.
export function ConversationMemoryWarning({ sessionId }: { sessionId: string }) {
  const status = useMemorySyncStatus(sessionId);
  if (status === null) return <SyncLookupError sessionId={sessionId} />;
  const count = status?.omittedIds?.length;
  if (!count) return null;
  return (
    <span className="memory-sync-warning" role="status">
      <TriangleAlertIcon size={13} aria-hidden="true" />
      {t("{0} 条记忆超出预算，未带入", count)}
    </span>
  );
}

export function MemorySyncBadge({ sessionId, status }: { sessionId: string; status: SyncResult }) {
  if (status === null) return <SyncLookupError sessionId={sessionId} />;
  if (!status) return null;
  const omittedCount = status.omittedIds?.length ?? 0;
  return (
    <span
      className="memory-sync-badge"
      data-memory-sync="true"
      data-synced={status.synced}
      data-omitted-count={omittedCount}
      data-tooltip={omittedCount > 0
        ? t("当前会话有 {0} 条记忆超出预算未注入。", String(omittedCount))
        : undefined}
    >
      {status.synced ? (
        <CircleCheckIcon size={12} aria-hidden="true" />
      ) : (
        <Clock3Icon size={12} aria-hidden="true" />
      )}
      <span>{t(status.synced ? "已同步至当前会话" : "将在下一轮发送时同步")}</span>
      {omittedCount > 0 ? (
        <span className="memory-sync-omitted">
          <TriangleAlertIcon size={11} aria-hidden="true" />
          <span>{t("{0} 条超出预算未注入", String(omittedCount))}</span>
        </span>
      ) : null}
    </span>
  );
}
