// Position retention and bounded cache adapted from T3 Code (MIT).
// https://github.com/pingdotgg/t3code/blob/4b2f05abc3b7ba6f5d3e291af7f7707ff2dfe73a/apps/web/src/components/chat/timelineScrollAnchoring.ts
export type ConversationScrollPosition = {
  scrollTop: number;
  following: boolean;
  anchor?: { rowId: string; offset: number };
};

const positions = new Map<string, ConversationScrollPosition>();

export function getConversationScrollPosition(key: string) {
  return positions.get(key);
}

export function saveConversationScrollPosition(key: string, position: ConversationScrollPosition) {
  positions.delete(key);
  positions.set(key, position);
  if (positions.size > 100) {
    const oldest = positions.keys().next().value;
    if (oldest !== undefined) positions.delete(oldest);
  }
}

export function captureConversationScroll(log: HTMLElement, following: boolean): ConversationScrollPosition {
  const position: ConversationScrollPosition = { scrollTop: log.scrollTop, following };
  if (following) return position;
  const bounds = log.getBoundingClientRect();
  const center = bounds.left + bounds.width / 2;
  // Try a few pixels into the viewport so padding and gaps don't mask a visible row.
  for (const offset of [8, 32, 64]) {
    if (offset >= bounds.height) break;
    const hit = log.ownerDocument.elementFromPoint(center, bounds.top + offset);
    const row = hit?.closest<HTMLElement>("[data-timeline-row-id]");
    if (row?.dataset.timelineRowId && log.contains(row)) {
      position.anchor = { rowId: row.dataset.timelineRowId, offset: row.getBoundingClientRect().top - bounds.top };
      break;
    }
  }
  return position;
}

export function restoreConversationScroll(log: HTMLElement, position: ConversationScrollPosition) {
  if (position.following) {
    log.scrollTop = log.scrollHeight;
    return;
  }
  const anchor = position.anchor;
  const row = anchor && log.querySelector<HTMLElement>(`[data-timeline-row-id="${CSS.escape(anchor.rowId)}"]`);
  if (row?.getClientRects().length && anchor) {
    log.scrollTop += row.getBoundingClientRect().top - log.getBoundingClientRect().top - anchor.offset;
  } else {
    log.scrollTop = position.scrollTop;
  }
}
