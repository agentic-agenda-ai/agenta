import { useEffect, useRef } from "react";
import { tooltipTiming } from "../lib/tooltipTiming";

function overflows(el: HTMLElement) {
  return el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1;
}

function anchorAt(target: EventTarget | null): HTMLElement | null {
  // A short label nested in an action should not swallow the action's hint.
  if (!(target instanceof Element)) return null;
  const disabled = target.closest<HTMLElement>(":disabled[data-tooltip]");
  let el = disabled ?? target.closest<HTMLElement>("[data-tooltip]");
  while (el) {
    if (el.matches('[aria-expanded="true"]')) return null;
    if (el.dataset.tooltip?.trim() && (!el.hasAttribute("data-tooltip-overflow") ||
      overflows(el) || Array.from(el.querySelectorAll<HTMLElement>("[data-tooltip-text]")).some(overflows))) {
      return el;
    }
    el = el.parentElement?.closest<HTMLElement>("[data-tooltip]") ?? null;
  }
  return null;
}

function position(bubble: HTMLElement, anchor: HTMLElement) {
  const r = anchor.getBoundingClientRect();
  const w = bubble.offsetWidth;
  const h = bubble.offsetHeight;
  const margin = 8;
  const gap = 6;
  const clamp = (x: number, max: number) => Math.max(margin, Math.min(x, max - margin));
  let x = r.left + (r.width - w) / 2;
  let y = r.top + (r.height - h) / 2;
  const side = anchor.dataset.tooltipSide;
  if (side === "left" || side === "right") {
    const left = r.left - w - gap;
    const right = r.right + gap;
    const fitsRight = right + w <= innerWidth - margin;
    x = (side === "left" ? left >= margin : !fitsRight) ? left : right;
  } else {
    const above = r.top - h - gap;
    const below = r.bottom + gap;
    const fitsBelow = below + h <= innerHeight - margin;
    y = (side === "top" ? above >= margin : !fitsBelow) ? above : below;
  }
  bubble.style.left = clamp(x, innerWidth - w) + "px";
  bubble.style.top = clamp(y, innerHeight - h) + "px";
}

export function ActionTooltips() {
  const bubbleRef = useRef<HTMLDivElement>(null);
  const labelRef = useRef<HTMLElement>(null);
  const detailRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const bubble = bubbleRef.current!;
    const label = labelRef.current!;
    const detail = detailRef.current!;
    const timing = tooltipTiming();
    let anchor: HTMLElement | null = null;
    let activePointerTarget: HTMLElement | null = null;
    let host: Element | null = null;
    let showTimer: number | undefined;
    let hideTimer: number | undefined;
    let stopProbe: (() => void) | undefined;

    function hide(resetWarm = false) {
      window.clearTimeout(showTimer);
      window.clearTimeout(hideTimer);
      stopProbe?.();
      observer.disconnect();
      resize.disconnect();
      timing.close(performance.now(), resetWarm);
      anchor = activePointerTarget = host = null;
      if (bubble.matches(":popover-open")) bubble.hidePopover();
    }

    function paint(el: HTMLElement, instant: boolean) {
      const nextHost = el.closest("[popover], dialog");
      if (host !== nextHost && bubble.matches(":popover-open")) bubble.hidePopover();
      host = nextHost;
      bubble.style.visibility = "hidden";
      bubble.toggleAttribute("data-instant", instant);
      label.textContent = el.dataset.tooltip!;
      detail.textContent = el.dataset.tooltipDetail ?? "";
      detail.hidden = !detail.textContent;
      if (!bubble.matches(":popover-open")) bubble.showPopover();
      position(bubble, el);
      bubble.style.visibility = "";
      timing.reveal();
    }

    // Watch just this control and its immediate parent. ResizeObserver also
    // reports when a whole dialog or row containing the anchor disappears.
    const resize = new ResizeObserver(() => {
      if (anchor && (!anchor.isConnected || !anchor.getClientRects().length)) hide();
    });
    const observer = new MutationObserver(() => {
      if (!anchor) return;
      if (!anchor.isConnected || anchorAt(anchor) !== anchor) hide();
      else if (bubble.matches(":popover-open")) paint(anchor, true);
    });

    function show(el: HTMLElement, keyboard = false) {
      window.clearTimeout(hideTimer);
      if (anchor === el && (!keyboard || bubble.matches(":popover-open"))) return;
      window.clearTimeout(showTimer);
      observer.disconnect();
      resize.disconnect();
      anchor = el;
      const { delay, instant } = timing.enter(performance.now(), keyboard);
      function reveal() {
        if (anchor !== el) return;
        if (!el.isConnected || !el.getClientRects().length || anchorAt(el) !== el ||
          (!keyboard && activePointerTarget !== el)) {
          hide();
          return;
        }
        paint(el, instant);
        resize.observe(el);
        observer.observe(el, { attributeFilter: ["aria-expanded", "data-tooltip", "data-tooltip-detail", "data-tooltip-side"] });
        if (el.parentElement) observer.observe(el.parentElement, { childList: true });
      }
      if (delay) showTimer = window.setTimeout(reveal, delay);
      else reveal();
    }

    function pointAt(el: HTMLElement | null) {
      activePointerTarget = el;
      if (el) show(el);
      else if (anchor) {
        const grace = timing.leave();
        if (!grace) hide();
        else {
          window.clearTimeout(hideTimer);
          hideTimer = window.setTimeout(() => hide(), grace);
        }
      }
    }

    // Some platforms retarget events on disabled controls to their parent.
    // Hit-test only in that container, at most once per animation frame.
    function probe(container: HTMLElement, event: PointerEvent) {
      let frame = 0;
      let latest = event;
      function hitTest() {
        frame = 0;
        const hit = document.elementsFromPoint(latest.clientX, latest.clientY)[0];
        const disabled = hit?.closest<HTMLElement>(":disabled[data-tooltip]");
        if (disabled && container.contains(disabled)) pointAt(anchorAt(disabled));
        else if (activePointerTarget?.matches(":disabled")) pointAt(null);
      }
      function move(e: PointerEvent) {
        if (e.pointerType === "touch") return;
        latest = e;
        if (!frame) frame = requestAnimationFrame(hitTest);
      }
      function leave() {
        stopProbe?.();
        if (activePointerTarget?.matches(":disabled")) pointAt(null);
      }
      stopProbe = () => {
        cancelAnimationFrame(frame);
        container.removeEventListener("pointermove", move);
        container.removeEventListener("pointerleave", leave);
        stopProbe = undefined;
      };
      container.addEventListener("pointermove", move);
      container.addEventListener("pointerleave", leave);
      move(event);
    }

    const controller = new AbortController();
    const options = { capture: true, signal: controller.signal };
    const dismiss = () => hide(true);
    document.addEventListener("pointerover", (event) => {
      if (event.pointerType === "touch") return;
      stopProbe?.();
      const el = anchorAt(event.target);
      if (el) pointAt(el);
      else if (event.target instanceof HTMLElement && event.target !== document.body &&
        event.target.querySelector(":disabled[data-tooltip]")) probe(event.target, event);
    }, options);
    document.addEventListener("pointerout", (event) => {
      if (activePointerTarget && anchorAt(event.relatedTarget) !== activePointerTarget) pointAt(null);
    }, options);
    document.addEventListener("pointerdown", dismiss, options);
    document.addEventListener("focusin", (event) => {
      const el = anchorAt(event.target);
      // A native popover may move focus inside showPopover(). Chromium
      // rejects reentrant opens. Defer until it returns, before the next paint.
      if (!el?.matches(":focus-visible")) return;
      queueMicrotask(() => {
        if (!controller.signal.aborted && el.matches(":focus-visible")) show(el, true);
      });
    }, options);
    document.addEventListener("focusout", (event) => {
      if (event.target === anchor) hide();
    }, options);
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" || event.key === "Enter" || event.key === " ") dismiss();
    }, options);
    document.addEventListener("scroll", (event) => {
      if (anchor && (!anchor.isConnected || (event.target instanceof Node && event.target.contains(anchor)))) dismiss();
    }, options);
    document.addEventListener("beforetoggle", (event) => {
      if (event.target !== bubble && event.newState === "open") dismiss();
    }, options);
    document.addEventListener("toggle", (event) => {
      const el = event.target;
      if (el instanceof Element && el !== bubble && el.matches("[popover], dialog") &&
        (el.matches(":popover-open, dialog[open]") || el.contains(anchor))) dismiss();
    }, options);
    window.addEventListener("resize", dismiss, { signal: controller.signal });
    window.addEventListener("blur", dismiss, { signal: controller.signal });
    return () => {
      controller.abort();
      dismiss();
    };
  }, []);

  return (
    <div ref={bubbleRef} className="action-tooltip" popover="manual" aria-hidden="true">
      <strong ref={labelRef} />
      <span ref={detailRef} />
    </div>
  );
}
