import { t } from "../lib/i18n";
import type { AriaAttributes } from "react";

type ControlProps = Pick<AriaAttributes, "aria-label" | "aria-labelledby" | "aria-describedby"> & {
  className?: string;
  disabled?: boolean;
  id?: string;
};

type ChoiceOption<Value extends string> = {
  value: Value;
  label: string;
  summary?: string;
  detail?: string;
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
        <span className="choice-summary">{selected?.summary ?? label}</span>
      </button>
      {options.length === 0 ? <option value={value}>{t("暂无可选项")}</option> : null}
      {options.map((option) => (
        <option key={option.value} value={option.value} disabled={option.disabled} title={option.detail}>
          {option.detail ? (
            <span className="choice-option-content">
              <span>{option.label}</span>
              <span className="choice-option-detail" dir="ltr">{option.detail}</span>
            </span>
          ) : option.label}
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
