import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { t } from "../lib/i18n";
import { SearchField } from "./SearchField";

type Option = {
  value: string;
  label: string;
  description?: string | null;
  icon?: ReactNode;
  disabled?: boolean;
};

export type MultiChoiceAction = {
  id: string;
  label: string;
  icon?: ReactNode;
  disabled?: boolean;
  onSelect: () => void;
};

type Props = {
  labelId: string;
  values: readonly string[];
  options: readonly Option[];
  actions?: readonly MultiChoiceAction[];
  onChange: (values: string[]) => void;
  emptyLabel?: string;
  searchLabel: string;
  unavailableLabel?: string;
  disabled?: boolean;
} & (
  | { variant: "columns"; status?: string }
  | { variant: "tags"; addLabel: string }
);

export function MultiChoicePicker({
  labelId, values, options, actions, onChange, emptyLabel, searchLabel,
  unavailableLabel = t("当前不可用"), disabled, ...presentation
}: Props) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const groupRef = useRef<HTMLDivElement>(null);
  const chosenList = useRef<HTMLUListElement>(null);
  const revealAdded = useRef(false);
  const dual = presentation.variant === "columns";
  const chosen = new Set(values);
  const catalog = new Map(options.map((option) => [option.value, option]));
  const labels = new Map<string, number>();
  for (const option of catalog.values()) labels.set(option.label, (labels.get(option.label) ?? 0) + 1);
  const selected = [...chosen].map((value) => catalog.get(value) ?? {
    value, label: value, description: unavailableLabel,
  });
  const available = [...catalog.values()].filter((option) => !chosen.has(option.value));
  const term = query.trim().toLowerCase();
  const results = available.filter((option) =>
    option.label.toLowerCase().includes(term) || option.description?.toLowerCase().includes(term),
  );
  const visibleActions = actions ?? [];
  const status = presentation.variant === "columns" ? presentation.status : undefined;
  const noResults = status ?? t(available.length === 0 ? "没有可添加的选项" : "没有匹配的选项");

  useEffect(() => {
    if (open) searchRef.current?.focus();
  }, [open]);

  useEffect(() => {
    if (revealAdded.current && chosenList.current) {
      chosenList.current.scrollTop = chosenList.current.scrollHeight;
      revealAdded.current = false;
    }
  }, [values]);

  function close() {
    setOpen(false);
    setQuery("");
    triggerRef.current?.focus();
  }

  function move(button: HTMLButtonElement, option: Option, add: boolean) {
    if (document.activeElement === button) {
      const siblings = [...(button.closest("ul")?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [])];
      const index = siblings.indexOf(button);
      const trigger = triggerRef.current?.disabled ? null : triggerRef.current;
      (siblings[index + 1] ?? siblings[index - 1] ?? searchRef.current ?? trigger ?? groupRef.current)?.focus();
    }
    revealAdded.current = dual && add;
    onChange(add ? [...chosen, option.value] : [...chosen].filter((value) => value !== option.value));
  }

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented || event.nativeEvent.isComposing) return;
    if (!dual && open && event.key === "Escape") {
      event.preventDefault();
      close();
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const isSearch = target === searchRef.current;
    const panel = isSearch
      ? document.getElementById(`${id}-available-panel`)
      : (target.closest(`#${id}-available-panel`) ?? target.closest("ul"));
    if (!panel) return;
    const buttons = [...panel.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
    const direction = event.key === "ArrowDown" ? 1 : -1;
    const next = isSearch ? buttons.at(direction === 1 ? 0 : -1)
      : buttons[buttons.indexOf(target as HTMLButtonElement) + direction];
    if (next) {
      event.preventDefault();
      next.focus();
    }
  }

  function optionRow(option: Option, add: boolean) {
    return (
      <li key={option.value}>
        <button
          type="button"
          className="multi-choice-option"
          data-shared-label={(labels.get(option.label) ?? 0) > 1 || undefined}
          disabled={disabled || (add && option.disabled)}
          aria-label={t(add ? "添加 {0}" : "移除 {0}", option.label)}
          aria-description={option.description ?? undefined}
          onClick={(event) => move(event.currentTarget, option, add)}
          data-tooltip={option.description ? `${option.label} · ${option.description}` : option.label}
        >
          <span className="multi-choice-option-main">
            {option.icon ? <span className="choice-option-icon" aria-hidden="true">{option.icon}</span> : null}
            <span className="multi-choice-copy">
              <span>{option.label}</span>
              {option.description ? <small>{option.description}</small> : null}
            </span>
          </span>
          <span className="multi-choice-symbol" aria-hidden="true">{add ? "+" : "×"}</span>
        </button>
      </li>
    );
  }

  const search = (
    <SearchField inputRef={searchRef} className="multi-choice-search" inputClassName="text-input"
      label={searchLabel} value={query} onChange={setQuery} />
  );
  const actionsList = visibleActions.length > 0 && !status ? (
    <>
      <ul className="multi-choice-action-list" id={`${id}-actions`} aria-label={t("快捷操作")}>
        {visibleActions.map((entry) => (
          <li key={entry.id}>
            <button
              type="button"
              className="multi-choice-option multi-choice-action-btn"
              disabled={disabled || entry.disabled}
              onClick={() => entry.onSelect()}
            >
              <span className="multi-choice-option-main">
                {entry.icon ? <span className="choice-option-icon" aria-hidden="true">{entry.icon}</span> : null}
                <span>{entry.label}</span>
              </span>
            </button>
          </li>
        ))}
      </ul>
      {results.length > 0 ? <div className="multi-choice-divider" role="separator" /> : null}
    </>
  ) : null;
  const resultsList = results.length && !status ? (
    <ul className="multi-choice-options" id={`${id}-available`} aria-label={t("可选")}>
      {results.map((option) => optionRow(option, true))}
    </ul>
  ) : <p className="multi-choice-empty" role="status">{noResults}</p>;
  const availablePanel = (
    <div id={`${id}-available-panel`}>
      {actionsList}
      {resultsList}
    </div>
  );

  return (
    <div ref={groupRef} className={dual ? "multi-choice multi-choice-columns" : "multi-choice multi-choice-tags"}
      role="group" tabIndex={-1} aria-labelledby={labelId} onKeyDown={navigate}>
      {presentation.variant === "columns" ? (
        <>
          <div className="multi-choice-column">
            <h4>{t("可选")}</h4>
            {!status ? search : null}
            {availablePanel}
          </div>
          <div className="multi-choice-column">
            <h4 aria-live="polite">{t("已选 {0} 项", selected.length)}</h4>
            {selected.length ? (
              <ul ref={chosenList} className="multi-choice-options" aria-label={t("已选")}>
                {selected.map((option) => optionRow(option, false))}
              </ul>
            ) : <p className="multi-choice-empty">{emptyLabel ?? t("未选择")}</p>}
          </div>
        </>
      ) : (
        <>
          {selected.length ? (
            <ul className="multi-choice-chips" aria-label={t("已选")}>
              {selected.map((option) => optionRow(option, false))}
            </ul>
          ) : null}
          <div className="multi-choice-actions">
            {!selected.length && emptyLabel ? <span>{emptyLabel}</span> : null}
            <button ref={triggerRef} type="button" className="multi-choice-add" aria-expanded={open}
              aria-controls={`${id}-picker`}
              disabled={disabled || (!open && catalog.size === 0 && !visibleActions.some((entry) => !entry.disabled))}
              onClick={() => open ? close() : setOpen(true)}>
              {open ? t("收起选项") : <><span aria-hidden="true">+</span> {presentation.addLabel}</>}
            </button>
          </div>
          <div className="multi-choice-search-panel" id={`${id}-picker`} hidden={!open}>
            {open ? <>{search}{availablePanel}</> : null}
          </div>
        </>
      )}
    </div>
  );
}
