import { useLayoutEffect, useRef } from "react";

export function useComposerPopover(anchor: HTMLElement | null) {
  const ref = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const popover = ref.current;
    if (!popover || !anchor) return;
    // Electron supports the source option for CSS anchor positioning.
    const show = popover.showPopover as (options: { source: HTMLElement }) => void;
    show.call(popover, { source: anchor });
    return () => {
      if (popover.matches(":popover-open")) popover.hidePopover();
    };
  }, [anchor]);

  return ref;
}
