import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { clockTime, dateTime } from "../../lib/format";
import { t } from "../../lib/i18n";
import type { ConversationTurn } from "../../lib/conversationTurns";
import "./TurnNavigator.css";

export type TurnNavigatorProps = {
  turns: readonly ConversationTurn[];
  activeSeq: number | undefined;
  onJump: (seq: number) => void;
};

function parseTurnTime(at: string): number | undefined {
  if (!at) return undefined;
  const time = Date.parse(at);
  return Number.isNaN(time) ? undefined : time;
}

function turnTime(at: string): string {
  return parseTurnTime(at) === undefined ? at : clockTime(at);
}

function fullTurnTime(at: string): string {
  return parseTurnTime(at) === undefined ? at : dateTime(at);
}

export function TurnNavigator({ turns, activeSeq, onJump }: TurnNavigatorProps) {
  const count = turns.length;
  const activeIndex = turns.findIndex((turn) => turn.seq === activeSeq);
  const [focusedSeq, setFocusedSeq] = useState<number>();
  const [previewSeq, setPreviewSeq] = useState<number>();
  const rootRef = useRef<HTMLElement>(null);
  const railRef = useRef<HTMLDivElement>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const buttonsRef = useRef<Array<HTMLButtonElement | null>>([]);
  const pointerDownRef = useRef(false);
  const pointerInsideRef = useRef(false);
  const previewId = useId();

  const focusedIndex = turns.findIndex((turn) => turn.seq === focusedSeq);
  const previewIndex = turns.findIndex((turn) => turn.seq === previewSeq);
  const previewTurn = previewIndex >= 0 ? turns[previewIndex] : undefined;
  const tabStopIndex = focusedIndex >= 0 ? focusedIndex : activeIndex >= 0 ? activeIndex : 0;

  useEffect(() => {
    const clearPointerDown = () => {
      pointerDownRef.current = false;
    };
    window.addEventListener("pointerup", clearPointerDown);
    window.addEventListener("pointercancel", clearPointerDown);
    return () => {
      window.removeEventListener("pointerup", clearPointerDown);
      window.removeEventListener("pointercancel", clearPointerDown);
    };
  }, []);

  useEffect(() => {
    if (focusedSeq !== undefined && focusedIndex < 0) setFocusedSeq(undefined);
    if (previewSeq !== undefined && previewIndex < 0) setPreviewSeq(undefined);
  }, [focusedIndex, focusedSeq, previewIndex, previewSeq]);

  const revealTurn = useCallback((index: number) => {
    const rail = railRef.current;
    const button = buttonsRef.current[index];
    if (!rail || !button) return;
    const railRect = rail.getBoundingClientRect();
    const buttonRect = button.getBoundingClientRect();
    if (!railRect.height) return;
    const padding = 4;
    if (buttonRect.top < railRect.top + padding) {
      rail.scrollTop -= railRect.top + padding - buttonRect.top;
    } else if (buttonRect.bottom > railRect.bottom - padding) {
      rail.scrollTop += buttonRect.bottom - (railRect.bottom - padding);
    }
  }, []);

  const positionPreview = useCallback(() => {
    const root = rootRef.current;
    const preview = previewRef.current;
    if (!root || !preview || previewIndex < 0) return;
    const button = buttonsRef.current[previewIndex];
    const session = root.closest<HTMLElement>(".session-conversation") ?? root.parentElement;
    if (!button || !session) return;

    const rootRect = root.getBoundingClientRect();
    const sessionRect = session.getBoundingClientRect();
    const buttonRect = button.getBoundingClientRect();
    if (!rootRect.height || !sessionRect.width) {
      preview.style.removeProperty("--turn-preview-top");
      preview.style.removeProperty("--turn-preview-shift");
      preview.style.removeProperty("--turn-preview-width");
      return;
    }

    const margin = 8;
    const availableWidth = Math.max(0, sessionRect.right - rootRect.right - margin);
    if (availableWidth > 0) {
      preview.style.setProperty("--turn-preview-width", `${Math.min(300, availableWidth)}px`);
    } else {
      preview.style.removeProperty("--turn-preview-width");
    }
    const previewRect = preview.getBoundingClientRect();
    if (!previewRect.height) {
      preview.style.removeProperty("--turn-preview-top");
      preview.style.removeProperty("--turn-preview-shift");
      return;
    }

    const minTop = sessionRect.top + margin;
    const maxTop = Math.max(minTop, sessionRect.bottom - margin - previewRect.height);
    const desiredTop = buttonRect.top + buttonRect.height / 2 - previewRect.height / 2;
    const top = Math.min(Math.max(desiredTop, minTop), maxTop);

    preview.style.setProperty("--turn-preview-top", `${top - rootRect.top}px`);
    preview.style.setProperty("--turn-preview-shift", "0px");
  }, [previewIndex]);

  useLayoutEffect(() => {
    if (previewIndex < 0) return;
    positionPreview();
    const root = rootRef.current;
    const preview = previewRef.current;
    const session = root?.closest<HTMLElement>(".session-conversation") ?? root?.parentElement;
    if (!root || !preview || !session || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(positionPreview);
    observer.observe(session);
    observer.observe(preview);
    return () => observer.disconnect();
  }, [positionPreview, previewIndex, previewTurn?.prompt, previewTurn?.reply]);

  useLayoutEffect(() => {
    if (activeIndex < 0) return;
    if (pointerInsideRef.current || rootRef.current?.contains(document.activeElement)) return;
    revealTurn(activeIndex);
  }, [activeIndex, count, revealTurn]);

  function focusTurn(index: number) {
    const turn = turns[index];
    const button = buttonsRef.current[index];
    if (!turn || !button) return;
    button.focus({ preventScroll: true });
    revealTurn(index);
    setFocusedSeq(turn.seq);
    setPreviewSeq(turn.seq);
  }

  function handleKeyDown(event: ReactKeyboardEvent<HTMLElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape" && previewTurn) {
      event.preventDefault();
      event.stopPropagation();
      setPreviewSeq(undefined);
      return;
    }

    const target = event.target instanceof HTMLButtonElement ? event.target : null;
    const seq = target?.dataset.turnSeq;
    if (seq === undefined) return;
    const index = turns.findIndex((turn) => String(turn.seq) === seq);
    if (index < 0 || event.metaKey || event.ctrlKey || event.altKey) return;

    let nextIndex: number | undefined;
    if (event.key === "ArrowUp") nextIndex = Math.max(0, index - 1);
    else if (event.key === "ArrowDown") nextIndex = Math.min(count - 1, index + 1);
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = count - 1;
    else if (event.key === "Enter") {
      if (event.shiftKey) return;
      event.preventDefault();
      event.stopPropagation();
      setPreviewSeq(undefined);
      onJump(turns[index].seq);
      return;
    }

    if (nextIndex === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    focusTurn(nextIndex);
  }

  if (!count) return null;

  return (
    <nav
      ref={rootRef}
      className="turn-navigator"
      aria-label={t("对话轮次")}
      onKeyDown={handleKeyDown}
      onMouseEnter={() => { pointerInsideRef.current = true; }}
      onMouseLeave={(event) => {
        if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
        pointerInsideRef.current = false;
        setPreviewSeq(undefined);
      }}
      onBlur={(event) => {
        if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
        setFocusedSeq(undefined);
        setPreviewSeq(undefined);
      }}
      onWheel={(event) => { event.stopPropagation(); }}
    >
      <div
        ref={railRef}
        className="turn-navigator-rail"
        onScroll={positionPreview}
      >
        {turns.map((turn, index) => {
          const isActive = turn.seq === activeSeq;
          const isPreviewed = index === previewIndex;
          const distance = previewIndex >= 0 ? Math.abs(previewIndex - index) : Number.POSITIVE_INFINITY;
          return (
            <button
              key={turn.seq}
              ref={(node) => { buttonsRef.current[index] = node; }}
              type="button"
              className={`turn-navigator-turn${isPreviewed ? " is-previewed" : ""}`}
              data-turn-seq={turn.seq}
              data-adjacent={distance === 1 ? "1" : distance === 2 ? "2" : undefined}
              aria-current={isActive ? "true" : undefined}
              aria-label={t("第 {0} / {1} 轮", index + 1, count)}
              aria-describedby={isPreviewed ? previewId : undefined}
              tabIndex={index === tabStopIndex ? 0 : -1}
              onPointerDown={() => { pointerDownRef.current = true; }}
              onPointerUp={() => { pointerDownRef.current = false; }}
              onMouseEnter={() => { setPreviewSeq(turn.seq); }}
              onFocus={() => {
                setFocusedSeq(turn.seq);
                if (!pointerDownRef.current) setPreviewSeq(turn.seq);
              }}
              onClick={() => {
                pointerDownRef.current = false;
                setPreviewSeq(undefined);
                onJump(turn.seq);
              }}
            >
              <span className="turn-navigator-line" aria-hidden="true" />
            </button>
          );
        })}
      </div>
      {previewTurn ? (
        <div
          ref={previewRef}
          id={previewId}
          className="turn-navigator-preview"
          role="tooltip"
        >
          <div className="turn-navigator-preview-head">
            <span className="turn-navigator-preview-index">
              {t("第 {0} / {1} 轮", previewIndex + 1, count)}
            </span>
            {previewTurn.at ? (
              <time
                className="turn-navigator-preview-time"
                dateTime={previewTurn.at}
                data-tooltip={fullTurnTime(previewTurn.at)}
              >
                {turnTime(previewTurn.at)}
              </time>
            ) : null}
          </div>
          <p className="turn-navigator-prompt" dir="auto">{previewTurn.prompt}</p>
          {previewTurn.reply.trim() ? (
            <p className="turn-navigator-reply" dir="auto">{previewTurn.reply}</p>
          ) : null}
        </div>
      ) : null}
    </nav>
  );
}
