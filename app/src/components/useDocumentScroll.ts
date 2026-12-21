import { useLayoutEffect, useRef } from "react";
import type { MarkdownDocumentContext } from "./MarkdownImage";

type ReadingPosition = {
  top: number;
  left: number;
  anchor?: { index: number; tag: string; row?: number; offset: number };
  horizontal: Map<number, number>;
};

// Window-local, like conversation-scroll. Never keep file contents or detached nodes.
const positions = new Map<string, ReadingPosition>();
const innerSelector = ".md-table-scroll, .md-code pre";

function firstVisible(items: HTMLCollection, top: number) {
  let lo = 0, hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (items[mid].getBoundingClientRect().bottom <= top) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function rows(block: Element) {
  if (block.matches("ol, ul")) return block.children;
  if (block.matches(".md-table")) return block.querySelector("table")?.rows;
}

function readAnchor(body: Element, top: number): ReadingPosition["anchor"] {
  const index = firstVisible(body.children, top);
  const block = body.children[index];
  if (!block) return;
  const items = rows(block);
  const row = items && firstVisible(items, top);
  const item = row === undefined ? block : items?.[row] ?? block;
  return { index, tag: block.tagName, row, offset: item.getBoundingClientRect().top - top };
}

export function useDocumentScroll(doc: MarkdownDocumentContext, enabled: boolean, markdown: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const key = JSON.stringify([
    window.agenta?.remoteId, doc.mode, doc.sessionId, doc.source, doc.documentPath, markdown,
  ]);

  useLayoutEffect(() => {
    const view = ref.current;
    if (!enabled || !view) return;
    const saved = positions.get(key);
    const horizontal = new Map(saved?.horizontal);
    const body = () => view.querySelector(":scope > :is(.md, .artifact-code)");
    // Index the actual scrollers, since a list or quote can contain several code blocks.
    let inner: NodeListOf<HTMLElement> | undefined;
    const scrollers = () => inner ??= view.querySelectorAll<HTMLElement>(innerSelector);
    const save = (event?: Event) => {
      // Hidden tabs and loading placeholders must not overwrite the last visible position.
      if (!view.clientHeight) return;
      const content = body();
      if (markdown && !content?.matches(".md")) return;
      const target = event?.target;
      if (markdown && target instanceof Element && target !== view && target.matches(innerSelector)) {
        const index = Array.prototype.indexOf.call(scrollers(), target);
        if (index >= 0) {
          if (target.scrollLeft) horizontal.set(index, target.scrollLeft);
          else horizontal.delete(index);
        }
      }
      positions.delete(key);
      positions.set(key, {
        top: view.scrollTop, left: view.scrollLeft, horizontal,
        anchor: view.scrollTop > 0 && content ? readAnchor(content, view.getBoundingClientRect().top) : undefined,
      });
      if (positions.size > 100) positions.delete(positions.keys().next().value!);
    };

    // Images, diagrams and lazy syntax highlighting can change layout after the first paint.
    // Keep the original row at its viewport offset only until the reader takes control.
    const restore = () => {
      if (!saved || !view.clientHeight) return;
      const content = body();
      const anchor = saved.anchor;
      const block = anchor && content?.children[anchor.index];
      if (block && block.tagName === anchor.tag) {
        const item = anchor.row === undefined ? block : rows(block)?.[anchor.row] ?? block;
        view.scrollTop += item.getBoundingClientRect().top - view.getBoundingClientRect().top - anchor.offset;
      } else {
        view.scrollTop = saved.top;
      }
      view.scrollLeft = saved.left;
      for (const [index, left] of horizontal) {
        const scroller = scrollers()[index];
        if (scroller) scroller.scrollLeft = left;
      }
    };
    const resize = new ResizeObserver(restore);
    const stop = () => resize.disconnect();
    const inputs = ["wheel", "pointerdown", "touchstart", "keydown"];
    if (saved) {
      restore();
      resize.observe(view);
      const content = body() ?? view.querySelector(":scope > pre");
      if (content) resize.observe(content);
      for (const name of inputs) view.addEventListener(name, stop, { passive: true });
    }
    view.addEventListener("scroll", save, true);
    return () => {
      stop();
      for (const name of inputs) view.removeEventListener(name, stop);
      view.removeEventListener("scroll", save, true);
      save();
    };
  }, [enabled, key, markdown]);
  return ref;
}
