import { useRef, type ReactNode, type RefObject } from "react";
import { t } from "../lib/i18n";

export function SearchField({
  className, inputClassName, inputRef, label, value, onChange, children,
}: {
  className?: string;
  inputClassName?: string;
  inputRef?: RefObject<HTMLInputElement | null>;
  label: string;
  value: string;
  onChange: (value: string) => void;
  children?: ReactNode;
}) {
  const ownInput = useRef<HTMLInputElement>(null);
  const input = inputRef ?? ownInput;
  const clearLabel = t("清除搜索");
  return (
    <div className={className ? `search-field ${className}` : "search-field"}>
      {children}
      <input
        ref={input}
        type="search"
        className={inputClassName}
        aria-label={label}
        placeholder={label}
        value={value}
        onChange={(event) => onChange(event.currentTarget.value)}
      />
      {value ? (
        <button
          type="button"
          className="search-clear"
          aria-label={clearLabel}
          data-tooltip={clearLabel}
          onClick={() => {
            onChange("");
            input.current?.focus();
          }}
        >
          <span aria-hidden="true">×</span>
        </button>
      ) : null}
    </div>
  );
}
