import type { SessionEvent, SessionEventsParams } from "../protocol";

export const historyPageSize = 400;

export function historyRequest(sessionId: string, through?: number): SessionEventsParams {
  // A reconnect must bridge the gap from the previous cursor, never skip its middle.
  if (through !== undefined) return { sessionId, afterSeq: through };
  return { sessionId, afterSeq: 0, pageSize: historyPageSize };
}

export function mergeEvents(existing: SessionEvent[], incoming: SessionEvent[]): SessionEvent[] {
  if (!existing.length) return incoming;
  if (!incoming.length) return existing;
  if (existing.at(-1)!.seq < incoming[0].seq) return existing.concat(incoming);
  if (incoming.at(-1)!.seq < existing[0].seq) return incoming.concat(existing);
  // A live event can arrive before either page or while reconnecting.
  const bySeq = new Map(existing.map(event => [event.seq, event]));
  for (const event of incoming) bySeq.set(event.seq, event);
  return Array.from(bySeq.values()).sort((a, b) => a.seq - b.seq);
}

export type HistoryTarget = number | "turn";

type Rewind = { afterSeq: number; beforeSeq: number };

function rewindRange(event: SessionEvent) {
  if (event.kind !== "notice") return;
  const cut = (event.data as { historyRewind?: Rewind } | null)?.historyRewind;
  if (cut && Number.isSafeInteger(cut.afterSeq) && cut.afterSeq >= 0 &&
    Number.isSafeInteger(cut.beforeSeq) && cut.beforeSeq < event.seq && cut.beforeSeq >= cut.afterSeq) {
    return cut;
  }
}

function collectRewinds(events: readonly SessionEvent[], cuts: Rewind[] = [], sessionId?: string) {
  for (const event of events) {
    if (sessionId && event.sessionId !== sessionId) continue;
    const cut = rewindRange(event);
    if (cut) cuts.push(cut);
  }
  return cuts;
}

function isHidden(seq: number, cuts: Rewind[]) {
  return cuts.some(({ afterSeq, beforeSeq }) => seq > afterSeq && seq <= beforeSeq);
}

export function visibleConversationEvents(events: SessionEvent[] | undefined): SessionEvent[] | undefined;
export function visibleConversationEvents(events: readonly SessionEvent[], sessionId?: string): readonly SessionEvent[];
export function visibleConversationEvents(events: readonly SessionEvent[] | undefined, sessionId?: string) {
  if (!events) return;
  const cuts = collectRewinds(events, [], sessionId);
  return cuts.length ? events.filter(event => !rewindRange(event) && !isHidden(event.seq, cuts)) : events;
}

// These events travel as user messages, but the timeline renders them as notices.
export function automaticMessage(data: unknown) {
  const flags = data as Record<string, unknown> | null;
  if (flags?.delegationFollowup === true) return "delegationFollowup";
  if (flags?.scheduledFollowup === true) return "scheduledFollowup";
  if (flags?.autoResume === true) return "autoResume";
}

// Accumulate pages outside React so a deep link doesn't rebuild the timeline per page.
export async function readOlder(
  sessionId: string, beforeSeq: number, target: HistoryTarget | undefined,
  read: (params: SessionEventsParams) => Promise<SessionEvent[]>,
  loaded: readonly SessionEvent[] = [],
) {
  const pages: SessionEvent[][] = [];
  // Rewind markers can be newer than the page containing the withdrawn prompt.
  const cuts = target === "turn" ? collectRewinds(loaded) : [];
  while (beforeSeq > 1) {
    const events = await read({ sessionId, afterSeq: 0, beforeSeq, pageSize: 1000 });
    if (!events.length) {
      beforeSeq = 1;
      break;
    }
    if (events.at(-1)!.seq >= beforeSeq) throw new Error("Invalid history cursor");
    pages.push(events);
    beforeSeq = events[0].seq;
    if (target === "turn") {
      // Pages are byte-limited and may consist entirely of one turn's tool output.
      collectRewinds(events, cuts);
      if (events.some(event => event.kind === "user_message" &&
        !automaticMessage(event.data) && !isHidden(event.seq, cuts))) break;
    } else if (target === undefined || beforeSeq <= target) break;
  }
  return { start: beforeSeq, events: pages.reverse().flat() };
}
