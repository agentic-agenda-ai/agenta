interface ObservedAnimation {
  element: HTMLElement | SVGElement;
  intersecting: boolean;
}

const SYNCED_ANIMATION_NAMES = new Set(["agenta-spin", "spin", "agenta-pulse"]);

const animations = new Map<Element, ObservedAnimation>();
let observer: IntersectionObserver | null = null;
let reducedMotion: MediaQueryList | null = null;
let syncedInstalled = false;

function isSyncedCssAnimation(animation: Animation): boolean {
  const name = (animation as { animationName?: unknown }).animationName;
  return typeof name === "string" && SYNCED_ANIMATION_NAMES.has(name);
}

function syncAnimations(list: readonly Animation[]) {
  for (const animation of list) {
    if (
      isSyncedCssAnimation(animation) &&
      animation.playState === "running" &&
      animation.startTime !== 0
    ) {
      animation.startTime = 0;
    }
  }
}

/**
 * Lock synced CSS spinner/pulse animations on an element (including its
 * rotating pseudo-element or child rings) to the shared document timeline
 * origin (`startTime = 0`) so concurrent indicators never drift.
 */
export function syncElementAnimations(element: Element | null): void {
  if (!element || typeof element.getAnimations !== "function") return;
  syncAnimations(element.getAnimations({ subtree: true }));
}

function syncDocumentAnimations(): void {
  if (typeof document === "undefined" || typeof document.getAnimations !== "function") return;
  syncAnimations(document.getAnimations());
}

/**
 * Install document-wide phase synchronization for newly started and resumed
 * spinner/pulse CSS animations. Safe to call repeatedly.
 */
export function installSyncedAnimations(): void {
  if (typeof document === "undefined" || syncedInstalled) return;
  syncedInstalled = true;
  document.addEventListener(
    "animationstart",
    (event) => {
      if (SYNCED_ANIMATION_NAMES.has(event.animationName) && event.target instanceof Element) {
        syncElementAnimations(event.target);
      }
    },
    true,
  );
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") syncDocumentAnimations();
  });
}

function updateAnimation(animation: ObservedAnimation) {
  const running =
    animation.intersecting && document.visibilityState === "visible" && !reducedMotion?.matches;
  animation.element.style.setProperty("--visible-animation-state", running ? "running" : "paused");
  animation.element.style.setProperty(
    "--visible-animation-will-change",
    running ? "transform" : "auto",
  );
  if (running) syncElementAnimations(animation.element);
}

function updateAnimations() {
  for (const animation of animations.values()) updateAnimation(animation);
}

export function observeVisibleAnimation(element: HTMLElement | SVGElement | null) {
  if (element === null) return;
  element.style.setProperty("--visible-animation-state", "paused");
  element.style.setProperty("--visible-animation-will-change", "auto");
  if (typeof IntersectionObserver === "undefined") return;

  if (observer === null) {
    reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    reducedMotion.addEventListener("change", updateAnimations);
    document.addEventListener("visibilitychange", updateAnimations);
    observer = new IntersectionObserver((entries, source) => {
      if (source !== observer) return;
      for (const entry of entries) {
        const animation = animations.get(entry.target);
        if (!animation) continue;
        animation.intersecting = entry.isIntersecting;
        updateAnimation(animation);
      }
    });
  }

  const animation = { element, intersecting: false };
  animations.set(element, animation);
  observer.observe(element);

  return () => {
    if (animations.get(element) !== animation) return;
    animations.delete(element);
    observer?.unobserve(element);
    element.style.setProperty("--visible-animation-state", "paused");
    element.style.setProperty("--visible-animation-will-change", "auto");
    if (animations.size === 0) {
      observer?.disconnect();
      observer = null;
      reducedMotion?.removeEventListener("change", updateAnimations);
      reducedMotion = null;
      document.removeEventListener("visibilitychange", updateAnimations);
    }
  };
}
