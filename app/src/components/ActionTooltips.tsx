import { useEffect, useRef } from "react";

export function ActionTooltips() {
  const bubbleRef = useRef<HTMLDivElement>(null);
  const labelRef = useRef<HTMLElement>(null);
  const detailRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const bubble = bubbleRef.current!;
    const label = labelRef.current!;
    const detail = detailRef.current!;
    let anchor: HTMLButtonElement | null = null;
    let showTimer: number | undefined;
    let hideTimer: number | undefined;
    const observer = new MutationObserver(() => {
      if (anchor && !anchor.isConnected) hide();
    });

    function hide() {
      window.clearTimeout(showTimer);
      window.clearTimeout(hideTimer);
      observer.disconnect();
      anchor = null;
      if (bubble.matches(":popover-open")) bubble.hidePopover();
    }

    function show(button: HTMLButtonElement, delay: number) {
      window.clearTimeout(hideTimer);
      if (anchor === button && (delay || bubble.matches(":popover-open"))) return;
      hide();
      anchor = button;

      function reveal() {
        if (!button.isConnected || !button.dataset.tooltip || (delay && !button.matches(":hover"))) {
          hide();
          return;
        }
        label.textContent = button.dataset.tooltip;
        detail.textContent = button.dataset.tooltipDetail ?? "";
        detail.hidden = !detail.textContent;
        bubble.showPopover();

        const target = button.getBoundingClientRect();
        const { width, height } = bubble.getBoundingClientRect();
        const margin = 8;
        const left = Math.max(margin, Math.min(target.left + (target.width - width) / 2, innerWidth - width - margin));
        const below = target.bottom + 6;
        const top = below + height <= innerHeight - margin ? below : target.top - height - 6;
        bubble.style.left = left + "px";
        bubble.style.top = Math.max(margin, top) + "px";
        observer.observe(document.body, { childList: true, subtree: true });
      }

      if (delay) showTimer = window.setTimeout(reveal, delay);
      else reveal();
    }

    function buttonAt(target: EventTarget | null) {
      return target instanceof Element
        ? target.closest<HTMLButtonElement>('button[data-tooltip]:not([aria-expanded="true"], :disabled)')
        : null;
    }

    function withinAnchorOrTooltip(target: EventTarget | null) {
      return target instanceof Node && (anchor?.contains(target) || bubble.contains(target));
    }

    function pointerIn(event: PointerEvent) {
      if (event.pointerType === "touch") return;
      if (event.target instanceof Node && bubble.contains(event.target)) {
        window.clearTimeout(hideTimer);
        return;
      }
      const button = buttonAt(event.target);
      if (button) show(button, 200);
    }

    function pointerOut(event: PointerEvent) {
      if (!withinAnchorOrTooltip(event.target) || withinAnchorOrTooltip(event.relatedTarget)) return;
      if (bubble.matches(":popover-open")) hideTimer = window.setTimeout(hide, 110);
      else hide();
    }

    const controller = new AbortController();
    const options = { capture: true, signal: controller.signal };
    document.addEventListener("pointerover", pointerIn, options);
    document.addEventListener("pointerout", pointerOut, options);
    document.addEventListener("pointerdown", hide, options);
    document.addEventListener("focusin", (event) => {
      const button = buttonAt(event.target);
      if (button?.matches(":focus-visible")) show(button, 0);
    }, options);
    document.addEventListener("focusout", (event) => {
      if (event.target === anchor) hide();
    }, options);
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" || event.key === "Enter" || event.key === " ") hide();
    }, options);
    document.addEventListener("scroll", (event) => {
      if (bubble.matches(":popover-open") && anchor && event.target instanceof Node && event.target.contains(anchor)) hide();
    }, options);
    window.addEventListener("resize", hide, { signal: controller.signal });
    window.addEventListener("blur", hide, { signal: controller.signal });
    return () => {
      controller.abort();
      hide();
    };
  }, []);

  return (
    <div ref={bubbleRef} className="action-tooltip" popover="manual" aria-hidden="true">
      <strong ref={labelRef} />
      <span ref={detailRef} />
    </div>
  );
}
