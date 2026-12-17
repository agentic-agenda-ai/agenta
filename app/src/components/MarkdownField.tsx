import { useEffect, useImperativeHandle, useRef, type CSSProperties, type Ref } from "react";
import {
  ConversationPrompt,
  type ComposerKeyDownEvent,
  type ConversationPromptHandle,
} from "./ConversationPrompt";
import "./MarkdownField.css";

export type MarkdownFieldProps = {
  value: string;
  onChange: (value: string) => void;
  "aria-label": string;
  id?: string;
  "aria-describedby"?: string;
  placeholder?: string;
  readOnly?: boolean;
  disabled?: boolean;
  autoFocus?: boolean;
  rows?: number;
  className?: string;
  ref?: Ref<ConversationPromptHandle>;
  onKeyDown?: (event: ComposerKeyDownEvent) => void;
  onCompositionStart?: () => void;
  onCompositionEnd?: () => void;
};

export function MarkdownField({
  value,
  onChange,
  "aria-label": ariaLabel,
  id,
  "aria-describedby": describedBy,
  placeholder,
  readOnly,
  disabled,
  autoFocus,
  rows,
  className,
  ref,
  onKeyDown,
  onCompositionStart,
  onCompositionEnd,
}: MarkdownFieldProps) {
  const prompt = useRef<ConversationPromptHandle | null>(null);

  useImperativeHandle(ref, () => ({
    focus: (options) => prompt.current?.focus(options),
    setSelectionRange: (start, end) => prompt.current?.setSelectionRange(start, end),
    getElement: () => prompt.current?.getElement() ?? null,
  }), []);

  useEffect(() => {
    if (!autoFocus || disabled) return;
    const frame = requestAnimationFrame(() => prompt.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [autoFocus, disabled]);

  useEffect(() => {
    if (!id) return;
    const focusFromLabel = (event: MouseEvent) => {
      if (disabled || !(event.target instanceof Element)) return;
      if (event.target.closest("label")?.htmlFor === id) prompt.current?.focus();
    };
    document.addEventListener("click", focusFromLabel);
    return () => document.removeEventListener("click", focusFromLabel);
  }, [disabled, id]);

  const fieldClass = ["markdown-field", className].filter(Boolean).join(" ");
  const style = rows ? ({ "--markdown-field-rows": rows } as CSSProperties) : undefined;
  const focusPadding = (event: React.MouseEvent<HTMLDivElement>) => {
    if (disabled || event.target !== event.currentTarget) return;
    event.preventDefault();
    prompt.current?.focus();
  };

  return (
    <div className={fieldClass} style={style} data-readonly={readOnly ? "true" : undefined}
      data-disabled={disabled ? "true" : undefined} onMouseDown={focusPadding}>
      <ConversationPrompt
        ref={prompt}
        value={value}
        composerInput={false}
        formMode
        disabled={disabled}
        readOnly={readOnly}
        id={id}
        placeholder={placeholder}
        onValueChange={(next) => onChange(next)}
        onKeyDown={onKeyDown}
        onCompositionStart={onCompositionStart}
        onCompositionEnd={onCompositionEnd}
        aria-label={ariaLabel}
        aria-describedby={describedBy}
      />
    </div>
  );
}
