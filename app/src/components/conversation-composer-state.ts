import type { ConversationQueue, Session, SessionEvent } from "../protocol";

export function shouldQueueFollowup(runtimeBusy: boolean, queue: ConversationQueue | undefined, status?: Session["status"]) {
  if (!runtimeBusy && status === "interrupted" && queue?.paused && !queue.sendingId) return false;
  return runtimeBusy || Boolean(queue?.sendingId || queue?.messages.length);
}

export function steerableTurnId(session: Session | undefined, events: readonly SessionEvent[] = [], stopping: boolean) {
  if (stopping || session?.status !== "running" || session.pendingApproval) return undefined;
  if (session.runtime === "antigravity" || session.runtime === "dsh") return "acp-interrupt";
  if (session.runtime !== "codex" || !session.turnId) return undefined;
  // A completion can reach the transcript before the corresponding session update.
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event.sessionId !== session.id || (event.kind !== "turn_completed" && event.kind !== "turn_started")) continue;
    const id = (event.data as { turn?: { id?: unknown } } | null)?.turn?.id;
    if (id === session.turnId) return event.kind === "turn_started" ? session.turnId : undefined;
    if (event.kind === "turn_started" && event.seq > session.eventCount && typeof id === "string") return undefined;
  }
  return session.turnId;
}

export function findPendingQuestion(events: readonly SessionEvent[], session: Pick<Session, "id" | "turnId">) {
  const resolved = new Set<string>();
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event.sessionId !== session.id) continue;
    const data = event.data as { requestId?: unknown; turnId?: unknown; turn?: { id?: unknown } } | null;
    if (event.kind === "turn_completed") {
      const completedTurnId = data?.turn?.id;
      if (!session.turnId || typeof completedTurnId !== "string" || completedTurnId === session.turnId) break;
    } else if (typeof data?.requestId === "string") {
      if (event.kind === "question_resolved") resolved.add(data.requestId);
      if (event.kind === "question_requested" && !resolved.has(data.requestId) &&
          (!session.turnId || typeof data.turnId !== "string" || data.turnId === session.turnId)) return event;
    }
  }
}

export function isBlockingQuestion(event: SessionEvent): boolean {
  return (event.data as { blocking?: boolean } | null)?.blocking !== false;
}
