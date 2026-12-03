import { useId } from "react";
import { t } from "../lib/i18n";
import { deviceTimeZone } from "../lib/schedule";
import "./ScheduleTimeField.css";

export function ScheduleTimeField({ label, value, onChange, invalid, error, hint, disabled, autoFocus }: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  invalid?: boolean;
  error?: string;
  hint?: string;
  disabled: boolean;
  autoFocus?: boolean;
}) {
  const id = useId();
  const description = hint ?? t("本地时区 · {0}", deviceTimeZone());
  const problem = error ?? (invalid ? t("请选择未来有效的本地时间。") : undefined);
  return (
    <div className="schedule-time-field">
      <label className="field-label" htmlFor={id}>{label}</label>
      <input id={id} className="text-input" type="datetime-local" required value={value}
        autoFocus={autoFocus} disabled={disabled} aria-invalid={Boolean(problem)}
        aria-describedby={problem ? `${id}-hint ${id}-error` : `${id}-hint`}
        onChange={(event) => onChange(event.currentTarget.value)} />
      <div className="step-sub" id={`${id}-hint`}>{description}</div>
      {problem ? <div className="step-sub schedule-time-error" id={`${id}-error`} role="alert">{problem}</div> : null}
    </div>
  );
}
