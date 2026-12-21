import type { ConversationQueue, QuestionDelivery, RuntimeCapabilities, Session, SessionEvent } from "../protocol";
// @ts-expect-error This module is loaded directly by Node tests, which require the .ts extension.
import { automaticMessage } from "../lib/historyPage.ts";
// @ts-expect-error This module is loaded directly by Node tests, which require the .ts extension.
import { carriesQuestionAnswer, durableResolvedQuestionIds, readQuestionAnswerActionIds, readQuestionBlocking, readQuestionDelivery, readQuestionDismissible, readQuestionDurable, readQuestionRequestId, readQuestionTextOnly } from "../lib/question-request.ts";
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

type QuestionEventData = {
  requestId?: unknown;
  queueId?: unknown;
  turnId?: unknown;
  waitingQuestion?: unknown;
  mediaRejected?: unknown;
  interruption?: unknown;
  turn?: { id?: unknown };
} | null;

function questionMatchesSessionTurn(data: QuestionEventData, session: Pick<Session, "id" | "turnId">) {
  if (!session.turnId) return true;
  return typeof data?.turnId === "string" && data.turnId === session.turnId;
}

export function findPendingQuestions(
  events: readonly SessionEvent[],
  session: Pick<Session, "id" | "turnId">,
): SessionEvent[] {
  const pending: SessionEvent[] = [];
  const resolved = new Set<string>();
  const durableResolved = durableResolvedQuestionIds(events, session.id);
  const seen = new Set<string>();
  const skippedMediaTurns = new Set<string>();
  let expiredByRestart = false;
  let laterOrdinaryUserMessage = false;
  let rpcBoundary = false;
  let promptBoundary = false;

  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event.sessionId !== session.id) continue;
    if (event.kind.startsWith("approval_")) continue;
    const data = (event.data && typeof event.data === "object" && !Array.isArray(event.data)
      ? event.data
      : null) as QuestionEventData;
    const interaction = readInteraction(event.data);
    // Native questions may resolve through any event that carries the resolved marker.
    if (interaction?.state === "resolved" && interaction.id) resolved.add(interaction.id);

    if (event.kind === "question_resolved") {
      const requestId = typeof data?.requestId === "string" && data.requestId.trim()
        ? data.requestId
        : interaction?.id;
      if (requestId) resolved.add(requestId);
      continue;
    }
    if (event.kind === "user_message") {
      if (carriesQuestionAnswer(event.data)) {
        // Answer metadata targets exactly one request; it must not close sibling questions.
        for (const actionId of readQuestionAnswerActionIds(event.data)) resolved.add(actionId);
      } else if (!data?.queueId && !automaticMessage(event.data)) {
        // Enqueue already superseded questions that existed when the user typed.
        // A later queue replay must not retire questions asked since then.
        laterOrdinaryUserMessage = true;
      }
      continue;
    }
    if (event.kind === "notice" && data?.interruption === "daemonRestart") {
      expiredByRestart = true;
      continue;
    }
    if (event.kind === "turn_started") {
      const startedTurnId = data?.turn?.id ?? data?.turnId;
      if (typeof startedTurnId === "string" && skippedMediaTurns.has(startedTurnId)) continue;
      if (!session.turnId || typeof startedTurnId !== "string" || startedTurnId === session.turnId) {
        rpcBoundary = true;
        promptBoundary = true;
      }
      continue;
    }
    if (event.kind === "turn_completed") {
      const completedTurnId = data?.turn?.id;
      if (!session.turnId && data?.waitingQuestion === true && data?.mediaRejected === true) {
        if (typeof completedTurnId === "string") skippedMediaTurns.add(completedTurnId);
        rpcBoundary = true;
        continue;
      }
      if (!session.turnId || typeof completedTurnId !== "string" || completedTurnId === session.turnId) {
        rpcBoundary = true;
        if (data?.waitingQuestion !== true) promptBoundary = true;
      }
      continue;
    }
    if (event.kind !== "question_requested") continue;

    const requestId = readQuestionRequestId(event.data);
    if (!requestId) continue;
    const interactionId = interaction?.id;
    const identity = interactionId ?? requestId;
    if (seen.has(identity)
      || resolved.has(requestId)
      || (interactionId && resolved.has(interactionId))
      || (readQuestionDurable(event.data)
        && (durableResolved.has(requestId) || Boolean(interactionId && durableResolved.has(interactionId))))
      || interaction?.state === "resolved") continue;
    const delivery = getQuestionDelivery(event);
    if (delivery === "steer_or_message") {
      if (laterOrdinaryUserMessage) continue;
      // Durable across turn boundaries, daemon restarts, and later turns.
    } else if (delivery === "prompt") {
      if (promptBoundary || !questionMatchesSessionTurn(data, session)) continue;
    } else {
      if (rpcBoundary || !questionMatchesSessionTurn(data, session)) continue;
      if (expiredByRestart && interaction?.durability !== "durable") continue;
    }
    seen.add(identity);
    seen.add(requestId);
    pending.push(event);
  }
  return pending.reverse();
}

export function findPendingQuestion(events: readonly SessionEvent[], session: Pick<Session, "id" | "turnId">) {
  const pending = findPendingQuestions(events, session);
  return pending.find(isBlockingQuestion) ?? pending[0];
}

export function getQuestionDelivery(event: SessionEvent): QuestionDelivery {
  return readQuestionDelivery(event.data);
}

export function getQuestionRequestId(event: SessionEvent): string | undefined {
  return readQuestionRequestId(event.data);
}

export function isBlockingQuestion(event: SessionEvent): boolean {
  return readQuestionBlocking(event.data);
}

export function isPromptDeliveredQuestion(event: SessionEvent): boolean {
  return getQuestionDelivery(event) === "prompt";
}

export function isTextOnlyQuestion(event: SessionEvent): boolean {
  return readQuestionTextOnly(event.data);
}

export function isDismissibleQuestion(event: SessionEvent): boolean {
  return readQuestionDismissible(event.data);
}

export type QuestionFocusDetail = {
  sessionId: string;
  requestId: string;
};

const questionFocusEvent = "agenta:focus-question";

export function requestQuestionFocus(sessionId: string, requestId: string) {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<QuestionFocusDetail>(questionFocusEvent, {
    detail: { sessionId, requestId },
  }));
}

export function subscribeQuestionFocus(handler: (detail: QuestionFocusDetail) => void) {
  if (typeof window === "undefined") return () => {};
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<QuestionFocusDetail>).detail;
    if (detail?.sessionId && detail.requestId) handler(detail);
  };
  window.addEventListener(questionFocusEvent, listener);
  return () => window.removeEventListener(questionFocusEvent, listener);
}
