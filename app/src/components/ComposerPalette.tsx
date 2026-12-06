import { Fragment, useLayoutEffect, useRef, type ReactNode } from "react";
import { t } from "../lib/i18n";
import { useComposerPopover } from "./useComposerPopover";
import "./ComposerPalette.css";

export type ComposerPaletteItem = {
  id: string;
  title: string;
  command?: string;
  description?: string;
  tooltip?: string;
  section?: string;
  disabledReason?: string;
  detail?: string;
  icon?: "chat" | "review" | "fast" | "plan" | "model" | "reasoning" | "status" | "compact" | "command" | "attachment";
  submenu?: boolean;
  checked?: boolean;
  disabled?: boolean;
};

const iconSymbols = {
  chat: "",
  review: "✓",
  fast: "",
  plan: "≡",
  model: "◇",
  reasoning: "✧",
  status: "◉",
  compact: "›‹",
  command: ">_",
  attachment: "+",
} satisfies Record<NonNullable<ComposerPaletteItem["icon"]>, string>;

export function ComposerPalette({ anchor, id, title, variant, promptWidth, items, activeIndex, onSelect, onBack, search, emptyLabel, note }: {
  anchor: HTMLElement | null;
  id: string;
  title: string;
  variant?: "models" | "footer";
  promptWidth?: boolean;
  items: ComposerPaletteItem[];
  activeIndex: number;
  onSelect: (item: ComposerPaletteItem) => void;
  onBack?: () => void;
  search?: ReactNode;
  emptyLabel?: string;
  note?: string;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const popover = useComposerPopover(anchor);
  const activeOption = useRef<HTMLButtonElement>(null);
  const activeItemId = items[activeIndex]?.id;
  const titleId = `${id}-title`;
  const emptyId = `${id}-empty`;
  const models = variant === "models";
  const footer = variant === "footer";

  useLayoutEffect(() => {
    const list = listRef.current;
    const option = activeOption.current;
    if (!list || !option) return;

    // Scroll only the options list so the transcript and composer stay in place.
    const viewport = list.getBoundingClientRect();
    const row = option.getBoundingClientRect();
    if (row.top < viewport.top) list.scrollTop += row.top - viewport.top;
    else if (row.bottom > viewport.bottom) list.scrollTop += row.bottom - viewport.bottom;
  }, [id, title, activeIndex, activeItemId]);

  return (
    <div ref={popover} popover="manual"
      className={`composer-popover composer-palette${variant ? ` composer-palette--${variant}` : ""}${promptWidth ? " composer-palette--prompt" : ""}`}>
      <div className={footer ? "composer-palette__hidden" : "composer-palette__header"}>
        {onBack ? (
          <button type="button" className="composer-palette__back" aria-label={t("返回")} title={t("返回")}
            onMouseDown={(event) => event.preventDefault()} onClick={onBack}>
            <span className="composer-palette__chevron" aria-hidden="true" />
          </button>
        ) : null}
        <h2 id={titleId} className="composer-palette__heading" title={title}>{title}</h2>
        {search}
      </div>
      <div key={title} ref={listRef} id={id} className="composer-palette__list" role="listbox"
        aria-labelledby={titleId} aria-describedby={items.length ? undefined : emptyId}>
        {items.map((item, index) => {
          const optionId = `${id}-option-${index}`;
          const active = activeIndex === index;
          const command = item.command === item.title ? undefined : item.command;
          const description = item.disabledReason ?? item.description;
          const descriptionIds = [
            description && `${optionId}-description`,
            item.detail && `${optionId}-detail`,
            item.checked && `${optionId}-current`,
          ].filter(Boolean).join(" ");

          return (
            <Fragment key={item.id}>
              {item.section && item.section !== items[index - 1]?.section ? (
                <div className="composer-palette__section" role="presentation">{item.section}</div>
              ) : null}
            <button ref={active ? activeOption : undefined} type="button" role="option"
              className="composer-palette__option" tabIndex={-1} id={optionId}
              data-active={active || undefined}
              aria-selected={models || footer ? Boolean(item.checked) : active} aria-disabled={item.disabled || undefined}
              aria-haspopup={item.submenu ? "listbox" : undefined}
              aria-labelledby={models && item.section ? undefined : `${optionId}-label`}
              aria-label={models && item.section ? `${item.title} · ${item.section}` : undefined}
              aria-describedby={descriptionIds || undefined}
              onMouseDown={(event) => event.preventDefault()}
              onClick={item.disabled ? undefined : () => onSelect(item)}>
              {item.icon && !footer ? (
                <span className="composer-palette__icon" data-icon={item.icon} aria-hidden="true">
                  {iconSymbols[item.icon]}
                </span>
              ) : null}
              <span className="composer-palette__copy">
                <span id={`${optionId}-label`} className="composer-palette__label">
                  <span className="composer-palette__title" title={item.tooltip || item.title}>{item.title}</span>
                  {command ? <code className="composer-palette__command" title={command}>{command}</code> : null}
                </span>
                {description ? (
                  <span id={`${optionId}-description`} className="composer-palette__description" title={description}>
                    {description}
                  </span>
                ) : null}
              </span>
              {item.detail ? (
                <span id={`${optionId}-detail`} className="composer-palette__detail" title={item.detail}>{item.detail}</span>
              ) : null}
              {item.checked ? (
                <>
                  <span className="composer-palette__check" aria-hidden="true">✓</span>
                  <span id={`${optionId}-current`} className="composer-palette__hidden">{t("已选")}</span>
                </>
              ) : null}
              {item.submenu ? <span className="composer-palette__chevron" aria-hidden="true" /> : null}
            </button>
            </Fragment>
          );
        })}
      </div>
      <p id={emptyId} className="composer-palette__empty" role="status">
        {items.length === 0 ? emptyLabel ?? t("暂无可选项") : null}
      </p>
      {note ? <p className="composer-palette__note">{note}</p> : null}
    </div>
  );
}
