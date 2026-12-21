import { t } from "../lib/i18n";
import { Fragment, type AriaAttributes, type ReactNode } from "react";

type ControlProps = Pick<AriaAttributes, "aria-label" | "aria-labelledby" | "aria-describedby"> & {
  className?: string;
  disabled?: boolean;
  id?: string;
};

export type ChoiceOption<Value extends string> = {
  value: Value;
  label: string;
  summary?: string;
  detail?: string;
  icon?: ReactNode;
  section?: string;
  dividerBefore?: boolean;
  disabled?: boolean;
};

export type ChoiceAction = {
  id: string;
  label: string;
  icon?: ReactNode;
  disabled?: boolean;
  onSelect: () => void;
};

const CHOICE_ACTION_PREFIX = "__choice_action__:";

type OptionGroup<Value extends string> =
  | { kind: "single"; option: ChoiceOption<Value> }
  | { kind: "section"; section: string; items: ChoiceOption<Value>[] };

export function ChoiceSelect<Value extends string>({
  value,
  options,
  actions,
  onChange,
  emptyLabel,
  className = "",
  disabled,
  ...props
}: ControlProps & {
  value: Value;
  options: readonly ChoiceOption<Value>[];
  actions?: readonly ChoiceAction[];
  onChange: (value: Value) => void;
  emptyLabel?: string;
}) {
  const visibleActions = actions ?? [];
  const selected = options.find((option) => option.value === value)
    ?? options.find((option) => !option.disabled);
  const hasSelectedOption = options.some((option) => option.value === value);
  const label = (selected?.value === "" ? emptyLabel : undefined)
    ?? selected?.label ?? t("暂无可选项");
  const hasInteractiveChoices = options.length > 0 || visibleActions.some((action) => !action.disabled);

  const renderOption = (option: ChoiceOption<Value>) => (
    <option key={option.value} value={option.value} disabled={option.disabled} data-tooltip={option.detail} data-tooltip-overflow="">
      <span className="choice-option-row">
        {option.icon ? <span className="choice-option-icon" aria-hidden="true">{option.icon}</span> : null}
        {option.detail ? (
          <span className="choice-option-content">
            <span className="choice-option-label">{option.label}</span>
            <span className="choice-option-detail" data-tooltip-text="" dir="ltr">{option.detail}</span>
          </span>
        ) : (
          <span className="choice-option-label">{option.label}</span>
        )}
      </span>
    </option>
  );

  const groupedOptions: OptionGroup<Value>[] = [];
  for (const option of options) {
    if (option.section) {
      const last = groupedOptions.at(-1);
      if (last?.kind === "section" && last.section === option.section) {
        last.items.push(option);
      } else {
        groupedOptions.push({ kind: "section", section: option.section, items: [option] });
      }
    } else {
      groupedOptions.push({ kind: "single", option });
    }
  }

  return (
    <select
      {...props}
      className={`choice-select ${className}`.trim()}
      data-tooltip={emptyLabel === undefined ? undefined : label}
      value={value}
      disabled={disabled || !hasInteractiveChoices}
      onChange={(event) => {
        const next = event.currentTarget.value;
        if (next.startsWith(CHOICE_ACTION_PREFIX)) {
          const actionId = next.slice(CHOICE_ACTION_PREFIX.length);
          event.currentTarget.value = value;
          visibleActions.find((entry) => entry.id === actionId)?.onSelect();
          return;
        }
        onChange(next as Value);
      }}
    >
      <button type="button">
        {selected?.icon ? <span className="choice-option-icon" aria-hidden="true">{selected.icon}</span> : null}
        <span className="choice-summary">{selected?.summary ?? label}</span>
      </button>
      {!hasSelectedOption ? <option value={value} hidden>{label}</option> : null}
      {visibleActions.map((action) => (
        <option
          key={`action:${action.id}`}
          value={`${CHOICE_ACTION_PREFIX}${action.id}`}
          data-action="true"
          disabled={action.disabled}
        >
          <span className="choice-option-row choice-option-action">
            {action.icon ? <span className="choice-option-icon" aria-hidden="true">{action.icon}</span> : null}
            <span className="choice-option-label">{action.label}</span>
          </span>
        </option>
      ))}
      {visibleActions.length > 0 && options.length > 0 ? <hr className="choice-divider" /> : null}
      {groupedOptions.map((entry, index) => entry.kind === "section" ? (
        <optgroup key={`section:${index}:${entry.section}`} label={entry.section}>
          {entry.items.map(renderOption)}
        </optgroup>
      ) : (
        entry.option.dividerBefore ? (
          <Fragment key={`wrap:${entry.option.value}`}>
            <hr className="choice-divider" />
            {renderOption(entry.option)}
          </Fragment>
        ) : renderOption(entry.option)
      ))}
    </select>
  );
}

export function ToggleSwitch({
  checked,
  onChange,
  className = "",
  ...props
}: ControlProps & {
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <input
      {...props}
      className={`toggle-switch ${className}`.trim()}
      type="checkbox"
      role="switch"
      checked={checked}
      onChange={(event) => onChange(event.currentTarget.checked)}
    />
  );
}
