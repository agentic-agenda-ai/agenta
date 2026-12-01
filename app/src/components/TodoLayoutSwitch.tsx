import { useEffect, useId, useRef, useState } from "react";
import { t } from "../lib/i18n";
import type { Layout } from "../types";

const todoLayouts = [
  { value: "list", label: "列表", hint: "按阶段分组，逐条查看 Todo。" },
  { value: "quadrant", label: "四象限", hint: "按重要和紧急程度归类。" },
  { value: "board", label: "看板", hint: "按阶段分列，查看 Todo 的进度。" },
] as const;

export function TodoLayoutSwitch({ layout, onChange }: { layout: Layout; onChange: (layout: Layout) => void }) {
  const id = useId();
  const group = useRef<HTMLDivElement>(null);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    function dismiss(event: KeyboardEvent) {
      if (event.key === "Escape" && group.current?.matches(":hover, :focus-within")) setDismissed(true);
    }
    window.addEventListener("keydown", dismiss);
    return () => window.removeEventListener("keydown", dismiss);
  }, []);

  return (
    <div ref={group} className="todo-layout-switch" role="group" aria-label={t("Todo 视图")} data-hint-dismissed={dismissed}>
      {todoLayouts.map(({ value, label, hint }) => {
        const hintId = `${id}-${value}`;
        return (
          <span key={value} className="todo-layout-option">
            <button
              type="button"
              aria-label={t(label)}
              aria-describedby={hintId}
              aria-pressed={layout === value}
              onPointerEnter={() => setDismissed(false)}
              onFocus={() => setDismissed(false)}
              onClick={() => {
                setDismissed(true);
                onChange(value);
              }}
            >
              <span className="todo-layout-icon" data-layout={value} aria-hidden="true" />
            </button>
            <span className="todo-layout-tooltip" id={hintId} role="tooltip">
              <strong aria-hidden="true">{t(label)}</strong>
              <span>{t(hint)}</span>
            </span>
          </span>
        );
      })}
    </div>
  );
}
