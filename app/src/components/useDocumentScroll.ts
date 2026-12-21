import { useLayoutEffect, useRef } from "react";
import type { MarkdownDocumentContext } from "./MarkdownImage";

type ReadingPosition = {
  top: number;
  left: number;
  anchor?: { index: number; tag: string; row?: number; offset: number };
  horizontal: Map<number, number[]>;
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
    // Approval dialogs scroll the outer modal, not the inner document.
    if (!enabled || !view || view.closest(".modal-body")) return;
    const saved = positions.get(key);
    const horizontal = new Map(saved?.horizontal);
    const body = () => view.querySelector(":scope > :is(.md, .artifact-code)");
    const resize = new ResizeObserver(restore);
    let applied: { top: number; left: number } | undefined;
    function stop() {
      applied = undefined;
      resize.disconnect();
    }
    const save = (event?: Event) => {
      // Hidden tabs and loading placeholders must not overwrite the last visible position.
      if (!view.clientHeight) return;
      const content = body();
      if (markdown && !content?.matches(".md")) return;
      const target = event?.target;
      if (markdown && content && target instanceof Element && target !== view && target.matches(innerSelector)) {
        // Scope offsets by block. Mermaid can replace an earlier temporary code
        // block, changing the number of horizontal scrollers in the document.
        const block = target.closest(".md > *");
        if (!block) return;
        const index = Array.prototype.indexOf.call(content.children, block);
        const offsets = Array.from(block.querySelectorAll(innerSelector), el => el.scrollLeft);
        if (applied && offsets.every((left, i) => left === horizontal.get(index)?.[i])) return;
        if (offsets.some(Boolean)) horizontal.set(index, offsets);
        else horizontal.delete(index);
      } else if (applied && view.scrollTop === applied.top && view.scrollLeft === applied.left) {
        // A short, partially rendered document may clamp a restore to zero.
        // Keep the intended position even if we leave before it finishes loading.
        return;
      }
      stop();
      positions.delete(key);
      positions.set(key, {
        top: view.scrollTop, left: view.scrollLeft, horizontal,
        anchor: view.scrollTop > 0 && content ? readAnchor(content, view.getBoundingClientRect().top) : undefined,
      });
      if (positions.size > 100) positions.delete(positions.keys().next().value!);
    };

    // Images, diagrams and lazy syntax highlighting can change layout after the first paint.
    // Keep the original row at its viewport offset only until the reader takes control.
    function restore() {
      if (!saved || !view?.clientHeight) return;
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
      applied = { top: view.scrollTop, left: view.scrollLeft };
      for (const [index, offsets] of horizontal) {
        content?.children[index]?.querySelectorAll(innerSelector).forEach((element, i) => {
          if (offsets[i]) element.scrollLeft = offsets[i];
        });
      }
    }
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
      resize.disconnect();
      for (const name of inputs) view.removeEventListener(name, stop);
      view.removeEventListener("scroll", save, true);
      save();
    };
  }, [enabled, key, markdown]);
  return ref;
}
