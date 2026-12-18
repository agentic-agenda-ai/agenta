import type { ConversationQueue, RuntimeCapabilities, Session, SessionEvent } from "../protocol";
// @ts-expect-error This module is loaded directly by Node tests, which require the .ts extension.
import { runtimeCapabilities, usesAcpConfigOptions } from "../lib/runtimeCapabilities.ts";
// @ts-expect-error This module is loaded directly by Node tests, which require the .ts extension.
import { readInteraction } from "../lib/interactions.ts";

export function shouldQueueFollowup(runtimeBusy: boolean, queue: ConversationQueue | undefined, status?: Session["status"]) {
  if (!runtimeBusy && status === "interrupted" && queue?.paused && !queue.sendingId) return false;
  return runtimeBusy || Boolean(queue?.sendingId || queue?.messages.length);
}

export function steerableTurnId(
  session: Session | undefined,
  events: readonly SessionEvent[] = [],
  stopping: boolean,
  capabilities?: RuntimeCapabilities,
) {
  if (stopping || session?.status !== "running" || session.pendingApproval) return undefined;
  const caps = capabilities ?? runtimeCapabilities(session.runtime);
  if (caps.midTurnSteer) {
    if (!session.turnId) return undefined;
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
  if (caps.interrupt && usesAcpConfigOptions(caps)) return "acp-interrupt";
  return undefined;
}

export function findPendingQuestion(events: readonly SessionEvent[], session: Pick<Session, "id" | "turnId">) {
  const resolved = new Set<string>();
  const skippedMediaTurns = new Set<string>();
  let crossedWaitingCompletion = false;
  let expiredByRestart = false;
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event.sessionId !== session.id) continue;
    const data = event.data as {
      requestId?: unknown;
      turnId?: unknown;
      delivery?: unknown;
      waitingQuestion?: unknown;
      mediaRejected?: unknown;
      interruption?: unknown;
      turn?: { id?: unknown };
    } | null;
    const interaction = readInteraction(event.data);
    if (event.kind.startsWith("approval_")) continue;
    if (interaction?.state === "resolved") resolved.add(interaction.id);
    // Native questions are bound to the runtime process. A daemon restart
    // closes every older ephemeral question even if an older daemon omitted
    // the explicit InteractionResolved event.
    if (event.kind === "notice" && data?.interruption === "daemonRestart") {
      expiredByRestart = true;
      continue;
    }
    if (event.kind === "turn_started") {
      const startedTurnId = data?.turn?.id ?? data?.turnId;
      if (typeof startedTurnId === "string" && skippedMediaTurns.has(startedTurnId)) continue;
      if (!session.turnId || typeof startedTurnId !== "string" || startedTurnId === session.turnId) break;
    } else if (event.kind === "turn_completed") {
      const completedTurnId = data?.turn?.id;
      if (!session.turnId && data?.waitingQuestion === true && data?.mediaRejected === true) {
        if (typeof completedTurnId === "string") skippedMediaTurns.add(completedTurnId);
        continue;
      }
      if (!session.turnId || typeof completedTurnId !== "string" || completedTurnId === session.turnId) {
        if (!session.turnId && data?.waitingQuestion === true && !crossedWaitingCompletion) {
          crossedWaitingCompletion = true;
          continue;
        }
        break;
      }
    } else if (typeof data?.requestId === "string" || interaction?.id) {
      const requestId = typeof data?.requestId === "string" ? data.requestId : interaction!.id;
      if (event.kind === "question_resolved") {
        resolved.add(requestId);
        if (interaction?.id) resolved.add(interaction.id);
      }
      if (
        event.kind === "question_requested"
        && !(expiredByRestart && !isPromptDeliveredQuestion(event) && interaction?.durability !== "durable")
        && !resolved.has(requestId)
        && !(interaction?.id && resolved.has(interaction.id))
        && interaction?.state !== "resolved"
      ) {
        if (crossedWaitingCompletion) {
          if (isPromptDeliveredQuestion(event)) return event;
          continue;
        }
        if (!session.turnId || typeof data?.turnId !== "string" || data?.turnId === session.turnId) return event;
      }
    }
  }
}

export function isBlockingQuestion(event: SessionEvent): boolean {
  return (event.data as { blocking?: boolean } | null)?.blocking !== false;
}

export function isPromptDeliveredQuestion(event: SessionEvent): boolean {
  return (event.data as { delivery?: unknown } | null)?.delivery === "prompt";
}

export function isTextOnlyQuestion(event: SessionEvent): boolean {
  const data = event.data as { delivery?: unknown; textOnly?: unknown } | null;
  return data?.textOnly === true || data?.delivery === "prompt";
}
