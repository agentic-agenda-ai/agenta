import { useId } from "react";
import { t } from "../lib/i18n";

export function ScheduleTimeField({ label, value, onChange, invalid, disabled, autoFocus }: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  invalid: boolean;
  disabled: boolean;
  autoFocus?: boolean;
}) {
  const id = useId();
  return (
    <div>
      <label className="field-label" htmlFor={id}>{label}</label>
      <input id={id} className="text-input" type="datetime-local" required value={value}
        autoFocus={autoFocus} disabled={disabled} aria-invalid={invalid} aria-describedby={`${id}-hint`}
        onChange={(event) => onChange(event.currentTarget.value)} />
      <div className="step-sub" id={`${id}-hint`}>
        {invalid ? t("请选择未来有效的本地时间。") : t("本地时区 · {0}", Intl.DateTimeFormat().resolvedOptions().timeZone)}
      </div>
    </div>
  );
}
