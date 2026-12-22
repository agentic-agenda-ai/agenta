import type { SessionEvent } from "../protocol";
// @ts-expect-error Node tests load this module directly.
import { visibleConversationEvents } from "./historyPage.ts";

export type UndeliveredQuestionAnswer = {
  actionId: string;
  question: string;
  answer: string;
  error: string;
  seq: number;
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

// A failed delivery is recorded as a visible Notice. The compensating user
// message carries the same actionId once the backend has safely reattached it.
export function readUndeliveredQuestionAnswers(
  events: readonly SessionEvent[] | undefined,
  sessionId?: string,
): UndeliveredQuestionAnswer[] {
  if (!events?.length) return [];
  events = visibleConversationEvents(events, sessionId);
  const consumed = new Set<string>();
  const latest = new Map<string, UndeliveredQuestionAnswer>();
  // Scan backwards so a compensating user message only consumes the earlier
  // notices it actually followed, and the first notice seen per actionId wins.
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (sessionId && event.sessionId !== sessionId) continue;
    if (event.kind === "user_message") {
      const data = asRecord(event.data);
      if (!data) continue;
      const single = asRecord(data.questionAnswer)?.actionId;
      if (typeof single === "string" && single.trim()) consumed.add(single.trim());
      if (Array.isArray(data.questionAnswers)) {
        for (const entry of data.questionAnswers) {
          const actionId = asRecord(entry)?.actionId;
          if (typeof actionId === "string" && actionId.trim()) consumed.add(actionId.trim());
        }
      }
      continue;
    }
    if (event.kind !== "notice") continue;
    const data = asRecord(event.data);
    const raw = asRecord(data?.undeliveredQuestionAnswer);
    if (!raw) continue;
    const actionId = typeof raw.actionId === "string" ? raw.actionId.trim() : "";
    const answer = typeof raw.answer === "string" ? raw.answer : "";
    if (!actionId || !answer.trim() || consumed.has(actionId) || latest.has(actionId)) continue;
    latest.set(actionId, {
      actionId,
      question: typeof raw.question === "string" ? raw.question : "",
      answer,
      error: typeof raw.error === "string" ? raw.error : "",
      seq: event.seq,
    });
  }
  return [...latest.values()].sort((left, right) => left.seq - right.seq);
}

export function hasUndeliveredQuestionAnswers(
  events: readonly SessionEvent[] | undefined,
  sessionId?: string,
): boolean {
  return readUndeliveredQuestionAnswers(events, sessionId).length > 0;
}
