import type { ConversationQueue, QuestionDelivery, RuntimeCapabilities, Session, SessionEvent } from "../protocol";
// @ts-expect-error This module is loaded directly by Node tests, which require the .ts extension.
import { automaticMessage, visibleConversationEvents } from "../lib/historyPage.ts";
// @ts-expect-error This module is loaded directly by Node tests, which require the .ts extension.
import { carriesQuestionAnswer, durableResolvedQuestionIds, readQuestionAnswerActionIds, readQuestionBlocking, readQuestionDelivery, readQuestionDismissible, readQuestionDurable, readQuestionRequestId, readQuestionTextOnly, replacedByNativeForm } from "../lib/question-request.ts";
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

type QuestionTurnBoundary = {
  kind: "turn_started" | "turn_completed";
  turnId?: string;
  waitingQuestion: boolean;
};

function questionMatchesSessionTurn(
  data: QuestionEventData,
  session: Pick<Session, "id" | "turnId">,
  boundaries: readonly QuestionTurnBoundary[],
) {
  if (!session.turnId) return true;
  if (typeof data?.turnId !== "string") return false;
  if (data.turnId === session.turnId) return true;
  // A matching explicit TurnStarted proves this RPC belongs to the recorded
  // turn even when the session snapshot has already moved on.
  return boundaries.some((boundary) => boundary.kind === "turn_started" && boundary.turnId === data.turnId);
}

// Mirrors agenta-core native_questions::project turn retention rules.
function survivesTurnBoundaries(
  data: QuestionEventData,
  delivery: QuestionDelivery,
  blocking: boolean,
  boundaries: readonly QuestionTurnBoundary[],
) {
  const questionTurnId = typeof data?.turnId === "string" ? data.turnId : undefined;
  const asynchronous = !blocking && delivery === "steer_or_message";
  for (const boundary of boundaries) {
    const sameTurn = boundary.turnId !== undefined && questionTurnId !== undefined
      ? boundary.turnId === questionTurnId
      : undefined;
    if (boundary.kind === "turn_started") {
      if (delivery !== "rpc" || sameTurn === true) continue;
      return false;
    }
    if (sameTurn === false
      || asynchronous
      || (delivery === "prompt" && boundary.waitingQuestion)) continue;
    return false;
  }
  return true;
}

export function findPendingQuestions(
  events: readonly SessionEvent[],
  session: Pick<Session, "id" | "turnId">,
): SessionEvent[] {
  events = visibleConversationEvents(events, session.id);
  const pending: SessionEvent[] = [];
  const resolved = new Set<string>();
  const durableResolved = durableResolvedQuestionIds(events, session.id);
  const seen = new Set<string>();
  const turnBoundaries: QuestionTurnBoundary[] = [];
  let expiredByRestart = false;
  let laterOrdinaryUserMessage = false;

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
    if (event.kind === "turn_started" || event.kind === "turn_completed") {
      const nestedTurnId = data?.turn?.id;
      const rawTurnId = typeof nestedTurnId === "string" ? nestedTurnId : data?.turnId;
      turnBoundaries.push({
        kind: event.kind,
        ...(typeof rawTurnId === "string" ? { turnId: rawTurnId } : {}),
        waitingQuestion: data?.waitingQuestion === true,
      });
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
    const blocking = readQuestionBlocking(event.data);
    if (delivery === "steer_or_message") {
      if (laterOrdinaryUserMessage) continue;
      // Durable across turn boundaries, daemon restarts, and later turns.
    } else if (delivery === "prompt") {
      if (replacedByNativeForm(event, events[index + 1])
        || !survivesTurnBoundaries(data, delivery, blocking, turnBoundaries)) continue;
    } else {
      if (!questionMatchesSessionTurn(data, session, turnBoundaries)
        || !survivesTurnBoundaries(data, delivery, blocking, turnBoundaries)
        || expiredByRestart) continue;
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

// A prompt can be answered in a resumed turn. An RPC requires its original live process.
export function isActionableBlockingQuestion(event: SessionEvent, session: Session): boolean {
  if (!isBlockingQuestion(event) || session.assignment?.cancelledAt || session.assignment?.acceptedAt) return false;
  if (isPromptDeliveredQuestion(event) && session.pendingApproval?.kind === "elicitation") return false;
  return session.status === "starting" || session.status === "running" || session.status === "waiting_approval"
    || ((session.status === "waiting_input" || session.status === "interrupted") && isPromptDeliveredQuestion(event));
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
