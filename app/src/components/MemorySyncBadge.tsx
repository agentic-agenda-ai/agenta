import { CircleCheckIcon, Clock3Icon, TriangleAlertIcon } from "lucide-react";
import { useEffect, useState } from "react";
import type { MemorySyncStatus } from "../protocol";
import { memoryFingerprint } from "../lib/memoryContext";
import { t } from "../lib/i18n";
import { useApp } from "../state";

export function useMemorySyncStatus(sessionId: string | undefined): MemorySyncStatus | undefined {
  const { bootstrap, connection, rpc } = useApp();
  const session = sessionId
    ? bootstrap?.sessions.find((entry) => entry.id === sessionId)
    : undefined;
  const key = [
    memoryFingerprint(bootstrap?.memories ?? []),
    session?.updatedAt ?? "",
    session?.status ?? "",
    session?.turnId ?? "",
    session?.nativeSessionId ?? "",
  ].join("|");
  const [state, setState] = useState<{
    sessionId?: string;
    key: string;
    status?: MemorySyncStatus;
  }>();

  useEffect(() => {
    if (!sessionId || connection !== "online") {
      setState({ sessionId, key, status: undefined });
      return;
    }
    let active = true;
    void rpc<MemorySyncStatus>("memory.status", { sessionId }, { quiet: true })
      .then((status) => {
        if (active) setState({ sessionId, key, status });
      })
      .catch(() => {
        // Older daemons do not implement memory.status; keep the badge hidden.
        if (active) setState({ sessionId, key, status: undefined });
      });
    return () => {
      active = false;
    };
  }, [connection, key, rpc, sessionId]);

  return state && state.sessionId === sessionId ? state.status : undefined;
}

export function MemorySyncBadge({
  sessionId,
  status: providedStatus,
  className,
}: {
  sessionId?: string;
  /** Pass null to suppress fetching when the caller already owns the hook. */
  status?: MemorySyncStatus | null;
  className?: string;
}) {
  const shouldFetch = providedStatus === undefined && Boolean(sessionId);
  const fetched = useMemorySyncStatus(shouldFetch ? sessionId : undefined);
  const status = providedStatus === undefined ? fetched : providedStatus ?? undefined;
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
