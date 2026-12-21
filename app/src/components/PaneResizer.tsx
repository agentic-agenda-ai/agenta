import { useEffect, useRef, useState } from "react";
import { t } from "../lib/i18n";

export type PaneResizerProps = {
  label: string;
  value: number;
  min: number;
  max: number;
  direction?: 1 | -1;
  className?: string;
  measure?: () => number | undefined;
  onResize: (nextWidth: number) => void;
  onReset: () => void;
};

/**
 * Accessible vertical column splitter that updates adjacent pane widths via
 * pointer dragging, arrow keys, or double-click / Enter reset.
 */
export function PaneResizer({
  label,
  value,
  min,
  max,
  direction = 1,
  className,
  measure,
  onResize,
  onReset,
}: PaneResizerProps) {
  const [dragging, setDragging] = useState(false);
  const cleanupRef = useRef<(() => void) | null>(null);
  const latest = useRef({ value, direction, measure, onResize });
  latest.current = { value, direction, measure, onResize };

  useEffect(() => {
    return () => {
      cleanupRef.current?.();
    };
  }, []);

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={Math.round(value)}
      data-tooltip={t("拖动或用方向键调整宽度，双击恢复默认")}
      tabIndex={0}
      className={className ? `pane-resizer ${className}` : "pane-resizer"}
      data-dragging={dragging ? "true" : undefined}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        cleanupRef.current?.();

        const target = event.currentTarget;
        const pointerId = event.pointerId;
        const measured = latest.current.measure?.();
        const startWidth = typeof measured === "number" && Number.isFinite(measured) ? measured : latest.current.value;
        const startX = event.clientX;
        const dir = latest.current.direction;

        setDragging(true);
        document.body.dataset.paneResizing = "col";
        try {
          target.setPointerCapture(pointerId);
        } catch {
          // Synthetic headless pointer events may not map to an active device pointer.
        }

        const onPointerMove = (moveEvent: PointerEvent) => {
          if (moveEvent.pointerId !== pointerId) return;
          const next = startWidth + dir * (moveEvent.clientX - startX);
          latest.current.onResize(next);
        };

        const stopDrag = (endEvent?: PointerEvent) => {
          if (endEvent && endEvent.pointerId !== pointerId) return;
          cleanupRef.current?.();
        };

        const finish = () => {
          window.removeEventListener("pointermove", onPointerMove);
          window.removeEventListener("pointerup", stopDrag);
          window.removeEventListener("pointercancel", stopDrag);
          try {
            if (target.hasPointerCapture?.(pointerId)) {
              target.releasePointerCapture(pointerId);
            }
          } catch {
            // Ignore capture release errors on detached elements.
          }
          delete document.body.dataset.paneResizing;
          setDragging(false);
          cleanupRef.current = null;
        };

        cleanupRef.current = finish;
        window.addEventListener("pointermove", onPointerMove);
        window.addEventListener("pointerup", stopDrag);
        window.addEventListener("pointercancel", stopDrag);
      }}
      onDoubleClick={() => onReset()}
      onKeyDown={(event) => {
        if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
          event.preventDefault();
          const step = event.shiftKey ? 40 : 16;
          const delta = (event.key === "ArrowRight" ? 1 : -1) * direction * step;
          const current = measure?.();
          const base = typeof current === "number" && Number.isFinite(current) ? current : value;
          onResize(base + delta);
        } else if (event.key === "Enter" || event.key === " " || event.key === "Home") {
          event.preventDefault();
          onReset();
        }
      }}
    />
  );
}
