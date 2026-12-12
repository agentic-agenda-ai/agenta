import { Columns3, LayoutGrid, List } from "lucide-react";
import type { KeyboardEvent } from "react";
import { t } from "../lib/i18n";
import type { Layout } from "../types";

const todoLayouts = [
  { value: "list", label: "列表", icon: List, hint: "按阶段分组，逐条查看 Todo。" },
  { value: "quadrant", label: "四象限", icon: LayoutGrid, hint: "按重要和紧急程度归类。" },
  { value: "board", label: "看板", icon: Columns3, hint: "按阶段分列，查看 Todo 的进度。" },
] as const;

export function TodoLayoutSwitch({ layout, onChange }: { layout: Layout; onChange: (layout: Layout) => void }) {
  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const buttons = Array.from(event.currentTarget.querySelectorAll("button"));
    const index = buttons.indexOf(event.target as HTMLButtonElement);
    if (index === -1) return;
    let next: number;
    switch (event.key) {
      case "Home": next = 0; break;
      case "End": next = todoLayouts.length - 1; break;
      case "ArrowLeft": next = (index + todoLayouts.length - 1) % todoLayouts.length; break;
      case "ArrowRight": next = (index + 1) % todoLayouts.length; break;
      default: return;
    }
    event.preventDefault();
    onChange(todoLayouts[next].value);
    buttons[next].focus();
  }

  return (
    <div className="todo-layout-switch" role="group" aria-label={t("Todo 视图")} onKeyDown={navigate}>
      {todoLayouts.map(({ value, label, hint, icon: Icon }) => (
        <button
          key={value}
          type="button"
          tabIndex={layout === value ? 0 : -1}
          aria-label={t(label)}
          aria-description={t(hint)}
          aria-pressed={layout === value}
          data-tooltip={t(label)}
          data-tooltip-detail={t(hint)}
          onClick={() => onChange(value)}
        >
          <Icon size={15} strokeWidth={1.8} aria-hidden="true" />
        </button>
      ))}
    </div>
  );
}
