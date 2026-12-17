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

// Accumulate pages outside React so a deep link doesn't rebuild the timeline per page.
export async function readOlder(
  sessionId: string, beforeSeq: number, target: number | undefined,
  read: (params: SessionEventsParams) => Promise<SessionEvent[]>,
) {
  const pages: SessionEvent[][] = [];
  while (beforeSeq > 1) {
    const events = await read({ sessionId, afterSeq: 0, beforeSeq, pageSize: 1000 });
    if (!events.length) {
      beforeSeq = 1;
      break;
    }
    if (events.at(-1)!.seq >= beforeSeq) throw new Error("Invalid history cursor");
    pages.push(events);
    beforeSeq = events[0].seq;
    if (target === undefined || beforeSeq <= target) break;
  }
  return { start: beforeSeq, events: pages.reverse().flat() };
}
