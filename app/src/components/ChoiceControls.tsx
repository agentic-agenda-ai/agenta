import { t } from "../lib/i18n";
import { useId, type AriaAttributes } from "react";

type ControlProps = Pick<AriaAttributes, "aria-label" | "aria-labelledby" | "aria-describedby"> & {
  className?: string;
  disabled?: boolean;
  id?: string;
};

type ChoiceOption<Value extends string> = {
  value: Value;
  label: string;
  disabled?: boolean;
};

export function ChoiceSelect<Value extends string>({
  value,
  options,
  onChange,
  emptyLabel,
  className = "",
  disabled,
  ...props
}: ControlProps & {
  value: Value;
  options: readonly ChoiceOption<Value>[];
  onChange: (value: Value) => void;
  emptyLabel?: string;
}) {
  const selected = options.find((option) => option.value === value)
    ?? options.find((option) => !option.disabled);
  const label = (selected?.value === "" ? emptyLabel : undefined)
    ?? selected?.label ?? t("暂无可选项");
  return (
    <select
      {...props}
      className={`choice-select ${className}`.trim()}
      title={emptyLabel === undefined ? undefined : label}
      value={value}
      disabled={disabled || options.length === 0}
      onChange={(event) => onChange(event.currentTarget.value as Value)}
    >
      <button type="button">
        <span className="choice-summary">{label}</span>
      </button>
      {options.length === 0 ? <option value={value}>{t("暂无可选项")}</option> : null}
      {options.map((option) => (
        <option key={option.value} value={option.value} disabled={option.disabled}>
          {option.label}
        </option>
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

export function CheckboxChoices({
  values,
  options,
  onToggle,
  labelId,
  emptyLabel = t("未选择"),
}: {
  values: readonly string[];
  options: readonly ChoiceOption<string>[];
  onToggle: (value: string) => void;
  labelId: string;
  emptyLabel?: string;
}) {
  const menuId = useId();
  const summaryId = useId();
  const selected = new Set(values);
  const included = options.filter((option) => selected.has(option.value));
  const title = included.map((option) => option.label).join("、");

  return (
    <>
      <button
        className="choice-button"
        type="button"
        aria-labelledby={`${labelId} ${summaryId}`}
        popoverTarget={menuId}
        disabled={options.length === 0}
        title={title || undefined}
      >
        <span id={summaryId} className="choice-summary">{included[0]?.label ?? emptyLabel}</span>
        {included.length > 1 ? <span className="choice-count">+{included.length - 1}</span> : null}
        <span className="choice-chevron" aria-hidden="true" />
      </button>
      <div id={menuId} className="choice-popover" popover="auto" role="group" aria-labelledby={labelId}>
        {options.map((option) => (
          <label className="choice-check" key={option.value}>
            <input
              type="checkbox"
              checked={selected.has(option.value)}
              disabled={option.disabled}
              onChange={() => onToggle(option.value)}
            />
            <span>{option.label}</span>
          </label>
        ))}
      </div>
    </>
  );
}
