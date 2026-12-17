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

type SessionTimeFields = Pick<Session, "createdAt" | "updatedAt" | "lastTurnAt"> & {
  lastEventAt?: string | null;
};

function parseSessionTime(value: string | null | undefined): { text: string; time: number } | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (!text) return undefined;
  const time = Date.parse(text);
  return Number.isFinite(time) ? { text, time } : undefined;
}

function firstSessionTime(session: SessionTimeFields) {
  return parseSessionTime(session.lastTurnAt)
    ?? parseSessionTime(session.lastEventAt)
    ?? parseSessionTime(session.updatedAt)
    ?? parseSessionTime(session.createdAt);
}

export function sessionSortTime(session: SessionTimeFields): number {
  return firstSessionTime(session)?.time ?? 0;
}

export function sessionDisplayTime(session: SessionTimeFields): string | undefined {
  return firstSessionTime(session)?.text;
}

export function compareSessionsByRecency(
  a: SessionTimeFields & Pick<Session, "id">,
  b: SessionTimeFields & Pick<Session, "id">,
): number {
  const timeDiff = sessionSortTime(b) - sessionSortTime(a);
  if (timeDiff !== 0) return timeDiff;
  const createdDiff = (parseSessionTime(b.createdAt)?.time ?? 0) - (parseSessionTime(a.createdAt)?.time ?? 0);
  if (createdDiff !== 0) return createdDiff;
  return a.id.localeCompare(b.id);
}

export type ConversationRowStatus =
  | { kind: "approval"; label: "待审批"; hint?: string }
  | { kind: "attention"; label: "待回答"; hint?: string }
  | { kind: "running"; label: string; disconnected?: boolean }
  | { kind: "followup"; at: string; prompt?: string; due: boolean }
  | { kind: "failed" | "interrupted" }
  | { kind: "unread"; label: "有新回复" };

export function conversationRowStatus(
  session: Pick<Session, "id" | "status" | "turnId" | "pendingApproval" | "unread" | "lastTurnOutcome">,
  options: {
    events?: readonly SessionEvent[];
    connected: boolean;
    hasPendingQuestion?: boolean;
    pendingQuestionHint?: string;
    followup?: { nextRunAt: string; prompt?: string } | null;
    now?: number;
  },
): ConversationRowStatus | undefined {
  const { status, pendingApproval } = session;
  if (status === "archived") return undefined;
  if (pendingApproval || status === "waiting_approval") {
    return { kind: "approval", label: "待审批", ...(pendingApproval?.title ? { hint: pendingApproval.title } : {}) };
  }
  if (options.hasPendingQuestion) {
    return { kind: "attention", label: "待回答", ...(options.pendingQuestionHint ? { hint: options.pendingQuestionHint } : {}) };
  }
  if (status === "starting" || status === "running") {
    const label = conversationRunningLabel(session as Session, options.events, options.connected)
      ?? (status === "starting" ? "启动中" : "运行中");
    return { kind: "running", label, ...(!options.connected ? { disconnected: true } : {}) };
  }
  if (options.followup) {
    const due = Date.parse(options.followup.nextRunAt) <= (options.now ?? Date.now());
    return {
      kind: "followup",
      at: options.followup.nextRunAt,
      ...(options.followup.prompt ? { prompt: options.followup.prompt } : {}),
      due,
    };
  }
  const outcome = status === "failed" || status === "interrupted"
    ? status
    : status === "waiting_input" ? session.lastTurnOutcome ?? undefined : undefined;
  if (outcome === "failed" || outcome === "interrupted") {
    return { kind: outcome };
  }
  if (session.unread) {
    return { kind: "unread", label: "有新回复" };
  }
  return undefined;
}
