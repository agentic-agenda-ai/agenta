import { CopyIcon, QuoteIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { copyTextWithFeedback } from "../lib/clipboard";
import { t } from "../lib/i18n";
import { extractCleanSelectionText } from "../lib/katex-copy";
import { useApp } from "../state";

function messageBody(node: Node | null) {
  const el = node instanceof Element ? node : node?.parentElement;
  if (el?.closest("input, textarea, [contenteditable]")) return;
  return el?.closest<HTMLElement>("[data-quotable-message-seq]");
}

function readSelection(log: HTMLElement) {
  const selection = window.getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return;
  const body = messageBody(selection.anchorNode);
  if (!body || body !== messageBody(selection.focusNode) || body.closest(".event-log") !== log) return;
  const range = selection.getRangeAt(0);
  const rect = range.getBoundingClientRect();
  const bounds = log.getBoundingClientRect();
  if (!rect.height || rect.bottom <= bounds.top || rect.top >= bounds.bottom) return;
  const text = extractCleanSelectionText(selection, body);
  if (text.trim()) return { text, seq: Number(body.dataset.quotableMessageSeq), rect };
}

export function MessageSelectionToolbar({ scrollRef, onQuote }: {
  scrollRef: RefObject<HTMLElement | null>;
  onQuote?: (text: string, seq: number) => void;
}) {
  const { toast } = useApp();
  const toolbar = useRef<HTMLDivElement>(null);
  const [selected, setSelected] = useState<ReturnType<typeof readSelection>>();

  useEffect(() => {
    const log = scrollRef.current;
    if (!log) return;
    let frame = 0;
    let dragging = false;
    const hide = () => {
      cancelAnimationFrame(frame);
      setSelected(undefined);
    };
    const update = () => {
      if (dragging) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => setSelected(readSelection(log)));
    };
    const down = (event: MouseEvent) => {
      if (toolbar.current?.contains(event.target as Node)) return;
      dragging = log.contains(event.target as Node);
      hide();
    };
    const up = (event: MouseEvent) => {
      dragging = false;
      if (event.button === 0 && log.contains(event.target as Node)) update();
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") hide();
    };
    const blur = () => {
      dragging = false;
      hide();
    };
    const controller = new AbortController();
    const options = { signal: controller.signal, capture: true };
    document.addEventListener("mousedown", down, options);
    document.addEventListener("mouseup", up, options);
    document.addEventListener("keydown", key, options);
    document.addEventListener("selectionchange", update, options);
    log.addEventListener("keyup", event => { if (event.shiftKey && event.key !== "Escape") update(); }, options);
    log.addEventListener("scroll", hide, options);
    window.addEventListener("resize", hide, options);
    window.addEventListener("blur", blur, options);
    return () => {
      controller.abort();
      cancelAnimationFrame(frame);
    };
  }, [scrollRef]);

  useLayoutEffect(() => {
    const el = toolbar.current;
    if (!selected || !el) return;
    const { rect } = selected;
    const { width, height } = el.getBoundingClientRect();
    const left = rect.left + (rect.width - width) / 2;
    const top = rect.top < height + 16 ? rect.bottom + 8 : rect.top - height - 8;
    el.style.left = Math.max(12, Math.min(innerWidth - width - 12, left)) + "px";
    el.style.top = Math.max(8, Math.min(innerHeight - height - 8, top)) + "px";
  }, [selected, onQuote]);

  if (!selected) return null;
  return createPortal(
    <div ref={toolbar} className="message-selection-toolbar" role="group" aria-label={t("所选文本")}
      onMouseDown={event => event.preventDefault()}>
      {onQuote && <button type="button" onClick={() => {
        onQuote(selected.text, selected.seq);
        window.getSelection()?.removeAllRanges();
        setSelected(undefined);
      }}><QuoteIcon size={14} aria-hidden="true" />{t("引用")}</button>}
      <button type="button" onClick={() => {
        void copyTextWithFeedback(selected.text, toast);
        setSelected(undefined);
      }}><CopyIcon size={14} aria-hidden="true" />{t("复制")}</button>
    </div>,
    document.body,
  );
}
