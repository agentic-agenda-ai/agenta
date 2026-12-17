import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";

type Anchor = { seq: number; offset: number };

// The scroll handler reads cached offsets. Only layout changes need a DOM pass.
function currentAnchor(anchors: Anchor[], line: number) {
  let low = 0;
  let high = anchors.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (anchors[mid].offset <= line + 0.5) low = mid + 1;
    else high = mid;
  }
  return anchors[Math.max(0, low - 1)]?.seq;
}

export function useActiveTurn({
  turns, scrollRef, contentRef, latestToken, onJump,
}: {
  turns: readonly { seq: number }[];
  scrollRef: RefObject<HTMLElement | null>;
  contentRef: RefObject<HTMLElement | null>;
  latestToken: number;
  onJump: (log: HTMLElement) => void;
}) {
  const lastSeq = turns.at(-1)?.seq;
  const seqKey = turns.map((turn) => turn.seq).join(",");
  const [activeSeq, setActiveSeq] = useState(lastSeq);
  const pinned = useRef<{ seq: number; top: number } | null>(null);
  const highlight = useRef<Animation | undefined>(undefined);

  useLayoutEffect(() => {
    pinned.current = null;
  }, [latestToken]);

  useLayoutEffect(() => {
    const log = scrollRef.current;
    if (!log) return;
    let anchors: Anchor[] = [];
    const sync = () => {
      // Several short turns can share the same clamped scroll position.
      if (pinned.current && Math.abs(log.scrollTop - pinned.current.top) <= 1) return;
      pinned.current = null;
      const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
      const line = log.scrollTop + Math.min(160, Math.max(32, log.clientHeight * 0.25));
      setActiveSeq(atEnd ? lastSeq : currentAnchor(anchors, line) ?? lastSeq);
    };
    const measure = () => {
      if (!log.clientHeight) return;
      const origin = log.getBoundingClientRect().top - log.scrollTop;
      anchors = [];
      for (const row of log.querySelectorAll<HTMLElement>("article.event.user[data-message-seq]")) {
        const rect = row.getBoundingClientRect();
        if (rect.height) anchors.push({ seq: Number(row.dataset.messageSeq), offset: rect.top - origin });
      }
      const pin = pinned.current;
      if (pin && !anchors.some((anchor) => anchor.seq === pin.seq)) pinned.current = null;
      sync();
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(log);
    if (contentRef.current) observer.observe(contentRef.current);
    log.addEventListener("scroll", sync, { passive: true });
    return () => {
      observer.disconnect();
      log.removeEventListener("scroll", sync);
    };
  }, [scrollRef, contentRef, seqKey, lastSeq, latestToken]);

  useLayoutEffect(() => () => highlight.current?.cancel(), []);
  const jumpToTurn = useCallback((seq: number) => {
    const log = scrollRef.current;
    const row = log?.querySelector<HTMLElement>(`article.event.user[data-message-seq="${seq}"]`);
    if (!log?.clientHeight || !row?.getClientRects().length) return;
    log.scrollTop += row.getBoundingClientRect().top - log.getBoundingClientRect().top - 10;
    pinned.current = { seq, top: log.scrollTop };
    setActiveSeq(seq);
    onJump(log);
    highlight.current?.cancel();
    const ring = "0 0 0 3px color-mix(in srgb, var(--accent) 42%, transparent)";
    highlight.current = row.animate(
      [{ boxShadow: ring }, { boxShadow: ring, offset: 0.35 }, { boxShadow: "0 0 0 0 transparent" }],
      { duration: matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 1100, easing: "ease-out" },
    );
  }, [onJump, scrollRef]);

  return { activeSeq, jumpToTurn };
}
