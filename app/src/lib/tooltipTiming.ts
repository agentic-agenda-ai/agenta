export const COLD_OPEN_DELAY_MS = 220;
export const WARM_OPEN_DELAY_MS = 0;
export const HIDE_GRACE_MS = 100;
export const WARM_WINDOW_MS = 400;

// Only closing a visible tooltip starts a warm window. Passing over a cold
// anchor without revealing it must not accelerate the next one.
export function tooltipTiming() {
  let open = false;
  let closedAt = -Infinity;
  return {
    enter(now: number, keyboard = false) {
      const instant = keyboard || open || now - closedAt <= WARM_WINDOW_MS;
      return { instant, delay: instant ? WARM_OPEN_DELAY_MS : COLD_OPEN_DELAY_MS };
    },
    reveal() {
      open = true;
    },
    leave() {
      return open ? HIDE_GRACE_MS : 0;
    },
    close(now: number, resetWarm = false) {
      if (resetWarm) closedAt = -Infinity;
      else if (open) closedAt = now;
      open = false;
    },
  };
}
