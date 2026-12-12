import type { Session, SessionEvent } from "../protocol";

type RecoveryData = {
  turn?: { id?: string };
  turnId?: string | null;
  willRetry?: boolean;
  modelConnectionLost?: boolean;
  interruptRequested?: boolean;
  stopRequested?: boolean;
  interruption?: string;
  restartRecovery?: { phase?: string };
  networkRecovery?: { phase?: string; retryAt?: string; attempt?: number };
  composer?: unknown;
};

export function latestRestartRecoveryPhase(events: readonly SessionEvent[] = []) {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event.kind === "turn_started" || event.kind === "turn_completed") return;
    if (event.kind !== "notice") continue;
    const data = event.data as RecoveryData | null;
    if (data?.restartRecovery?.phase) return data.restartRecovery.phase;
    if (data?.interruption === "daemonRestart") return;
  }
}

export function conversationRecovery(
  session: Pick<Session, "id" | "status" | "turnId">,
  events: readonly SessionEvent[] = [],
) {
  const interrupted = session.status === "interrupted";
  if (session.status === "failed" || interrupted || session.status === "starting") {
    // A terminal status echo can follow the recovery notice. Other events
    // supersede the retry claim, including a manual send or a target switch.
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i];
      if (event.sessionId !== session.id) continue;
      const data = event.data as RecoveryData | null;
      if (event.kind === "status" && (event.status === "failed" || (!event.status && data?.composer))) continue;
      const retry = event.kind === "notice" && data?.networkRecovery;
      if (!retry) break;
      if (retry.phase === "scheduled" && retry.retryAt && Number.isFinite(Date.parse(retry.retryAt))) {
        return { kind: "scheduled", retryAt: retry.retryAt, seq: event.seq, attempt: retry.attempt, detail: undefined } as const;
      }
      if (retry.phase === "cancelled") return { kind: "cancelled", detail: undefined } as const;
      if (retry.phase === "continuing" || retry.phase === "dispatching") {
        return { kind: "continuing", detail: undefined } as const;
      }
      break;
    }
  }
  const active = session.status === "running" || session.status === "waiting_approval";
  if (!active && !interrupted) return;

  let turnId = session.turnId;
  let restart = false;
  let progress = false;
  let completed = false;
  let retry: SessionEvent | undefined;
  let interruptRequested: boolean | undefined;

  // Interrupted snapshots clear turnId. Recover it from the restart notice or
  // latest turn start, and only inspect diagnostics inside that turn.
  let start = events.length - 1;
  for (; start >= 0; start--) {
    const event = events[start];
    if (event.sessionId !== session.id) continue;
    const data = event.data as RecoveryData | null;
    if (interrupted && data?.interruption === "daemonRestart") {
      if (!restart) {
        restart = true;
        turnId = data.turnId ?? null;
      }
    }
    if (event.kind === "turn_started") {
      if (!restart) turnId ??= data?.turn?.id ?? null;
      break;
    }
  }

  if (turnId) {
    for (let index = events.length - 1; index > start; index--) {
      const event = events[index];
      if (event.sessionId !== session.id) continue;
      const data = event.data as RecoveryData | null;
      if (data?.turnId && data.turnId !== turnId) continue;
      if (event.kind === "turn_completed" &&
          (!data?.turn?.id || data.turn.id === turnId)) completed = true;
      if (data?.turnId === turnId) {
        interruptRequested ??= data.interruptRequested ?? data.stopRequested;
        if (event.kind === "error" && typeof data.willRetry === "boolean") retry ??= event;
      }
      if (!retry && (event.kind === "assistant_delta" || event.kind === "assistant_message" ||
          event.kind === "reasoning_delta" || event.kind === "tool_started")) progress = true;
    }
  }

  const detail = retry?.text ?? undefined;
  if (interrupted) {
    return { kind: restart ? "restart" : interruptRequested ? "stopped" : "interrupted", detail } as const;
  }
  if (interruptRequested) return { kind: "stopping", detail } as const;
  const data = retry?.data as RecoveryData | null | undefined;
  if (data?.willRetry && !progress && !completed) {
    return { kind: data.modelConnectionLost ? "reconnecting" : "retrying", detail } as const;
  }
}


export function conversationRunningLabel(session: Session, events: readonly SessionEvent[] | undefined, connected: boolean) {
  if (!connected) return "与 Agenta 后台服务断开";
  switch (conversationRecovery(session, events)?.kind) {
    case "stopping": return "正在停止…";
    case "reconnecting": return "模型正在重连…";
    case "retrying": return "模型请求正在重试…";
  }
}
