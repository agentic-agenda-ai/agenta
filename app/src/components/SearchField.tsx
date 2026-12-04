import { useRef, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { t } from "../lib/i18n";

export function SearchField({
  className, inputClassName, inputRef, label, value, onChange, children,
  clearLabel = t("清除搜索"), clearOnEscape = false, keyShortcuts, onInputKeyDown,
}: {
  className?: string;
  inputClassName?: string;
  inputRef?: RefObject<HTMLInputElement | null>;
  label: string;
  value: string;
  onChange: (value: string) => void;
  children?: ReactNode;
  clearLabel?: string;
  clearOnEscape?: boolean;
  keyShortcuts?: string;
  onInputKeyDown?: (event: KeyboardEvent<HTMLInputElement>) => void;
}) {
  const ownInput = useRef<HTMLInputElement>(null);
  const input = inputRef ?? ownInput;
  const composing = useRef(false);

  function clear() {
    onChange("");
    input.current?.focus();
  }

  return (
    <div className={className ? `search-field ${className}` : "search-field"}>
      {children}
      <input
        ref={input}
        type="search"
        className={inputClassName}
        aria-label={label}
        aria-keyshortcuts={keyShortcuts}
        placeholder={label}
        value={value}
        onChange={(event) => onChange(event.currentTarget.value)}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={() => { composing.current = false; }}
        onBlur={() => { composing.current = false; }}
        onKeyDown={(event) => {
          if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (clearOnEscape && event.key === "Escape" && value) {
            event.preventDefault();
            event.stopPropagation();
            clear();
          } else {
            onInputKeyDown?.(event);
          }
        }}
      />
      {value ? (
        <button
          type="button"
          className="search-clear"
          aria-label={clearLabel}
          data-tooltip={clearLabel}
          onClick={clear}
        >
          <span aria-hidden="true">×</span>
        </button>
      ) : null}
    </div>
  );
}
