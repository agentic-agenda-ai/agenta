import { t } from "../lib/i18n";
import type { Layout } from "../types";

const todoLayouts = [
  { value: "list", label: "列表", hint: "按阶段分组，逐条查看 Todo。" },
  { value: "quadrant", label: "四象限", hint: "按重要和紧急程度归类。" },
  { value: "board", label: "看板", hint: "按阶段分列，查看 Todo 的进度。" },
] as const;

export function TodoLayoutSwitch({ layout, onChange }: { layout: Layout; onChange: (layout: Layout) => void }) {
  return (
    <div className="todo-layout-switch" role="group" aria-label={t("Todo 视图")}>
      {todoLayouts.map(({ value, label, hint }) => (
        <button
          key={value}
          type="button"
          aria-label={t(label)}
          aria-description={t(hint)}
          aria-pressed={layout === value}
          data-tooltip={t(label)}
          data-tooltip-detail={t(hint)}
          onClick={() => onChange(value)}
        >
          <span className="todo-layout-icon" data-layout={value} aria-hidden="true" />
        </button>
      ))}
    </div>
  );
}
