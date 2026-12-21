import { CircleCheckIcon, Clock3Icon, TriangleAlertIcon } from "lucide-react";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import type { MemorySyncStatus } from "../protocol";
import { t } from "../lib/i18n";
import { useApp } from "../state";

type MemorySyncEntry = {
  status?: MemorySyncStatus;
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
  const finish = (status: MemorySyncStatus | undefined) => {
    if (entry.requestId !== requestId) return;
    entry.inflight = false;
    entry.status = status;
    entry.appliedRevision = revision;
    emit(entry);
    const desired = entry.desiredRevision;
    if (desired !== undefined && desired > revision) {
      startRequest(entry, sessionId, rpc, desired);
    }
  };
  void rpc<MemorySyncStatus>("memory.status", { sessionId }, { quiet: true })
    .then((status) => finish(status))
    .catch(() => {
      // Older daemons do not implement memory.status; keep the badge hidden
      // and avoid retrying until an explicit invalidation or newer revision.
      finish(undefined);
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
export function useMemorySyncStatus(sessionId: string | undefined): MemorySyncStatus | undefined {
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

function MemorySyncBadgeView({
  status,
  className,
}: {
  status?: MemorySyncStatus;
  className?: string;
}) {
  if (!status) return null;
  const omittedCount = status.omittedIds?.length ?? 0;
  return (
    <span
      className={`memory-sync-badge${className ? ` ${className}` : ""}`}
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

function MemorySyncBadgeFetched({
  sessionId,
  className,
}: {
  sessionId?: string;
  className?: string;
}) {
  const status = useMemorySyncStatus(sessionId);
  return <MemorySyncBadgeView status={status} className={className} />;
}

export function MemorySyncBadge({
  sessionId,
  status,
  className,
}: {
  sessionId?: string;
  /** Pass null to suppress fetching when the caller already owns the hook. */
  status?: MemorySyncStatus | null;
  className?: string;
}) {
  if (status !== undefined) {
    return <MemorySyncBadgeView status={status ?? undefined} className={className} />;
  }
  return <MemorySyncBadgeFetched sessionId={sessionId} className={className} />;
}
