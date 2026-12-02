import { useId, useRef, useState, type ComponentPropsWithRef, type KeyboardEvent } from "react";
import { continueMarkdownLine, indentMarkdownSelection, type PromptEdit } from "../lib/markdown-editing";
import { interfaceLanguage } from "../lib/preferences";
import { Markdown } from "./Markdown";
import "./conversation-prompt.css";

export type ConversationPromptProps = Omit<ComponentPropsWithRef<"textarea">, "value" | "defaultValue" | "children"> & {
  value: string;
  editingDisabled?: boolean;
  /** Return false to allow the original paste when the attachment is declined. */
  onPasteFile?: (file: File) => boolean | void;
};

function applyEdit(textarea: HTMLTextAreaElement, edit: PromptEdit) {
  const { selectionDirection, ownerDocument, value } = textarea;
  textarea.setSelectionRange(edit.from, edit.to);
  // Chromium's editing command participates in the textarea's native undo stack and sends an input event.
  const handled = ownerDocument.activeElement === textarea &&
    ownerDocument.execCommand?.(edit.insert ? "insertText" : "delete", false, edit.insert);
  if (!handled && textarea.value === value) {
    textarea.setRangeText(edit.insert, edit.from, edit.to);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  }
  textarea.setSelectionRange(edit.start, edit.end, selectionDirection);
}

export function ConversationPrompt({
  value, editingDisabled, onPasteFile, onKeyDown, onCompositionStart, onCompositionEnd, onPaste,
  "aria-describedby": describedBy, ...props
}: ConversationPromptProps) {
  const composing = useRef(false);
  const leaveWithTab = useRef(false);
  const plainPaste = useRef(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const previewId = useId();
  const shortcutsId = useId();
  const english = interfaceLanguage() === "en";
  const previewLabel = english ? "Markdown preview" : "Markdown 预览";
  const canEdit = !editingDisabled && !props.disabled && !props.readOnly;

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === "v") {
      plainPaste.current = true;
      window.setTimeout(() => { plainPaste.current = false; }, 750);
    }
    onKeyDown?.(event);
    if (!canEdit || event.defaultPrevented || composing.current || event.nativeEvent.isComposing ||
        event.nativeEvent.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey) return;

    const movingFocus = leaveWithTab.current;
    leaveWithTab.current = event.key === "Escape";
    if (event.key !== "Enter" && (event.key !== "Tab" || movingFocus)) return;

    const textarea = event.currentTarget;
    const selection = { text: textarea.value, start: textarea.selectionStart, end: textarea.selectionEnd };
    const edit = event.key === "Enter" ? continueMarkdownLine(selection) : indentMarkdownSelection(selection, event.shiftKey);
    if (edit) {
      event.preventDefault();
      applyEdit(textarea, edit);
    }
  }

  return (
    <div className="conversation-prompt">
      <textarea
        {...props}
        value={value}
        aria-describedby={canEdit ? [describedBy, shortcutsId].filter(Boolean).join(" ") : describedBy}
        onKeyDown={handleKeyDown}
        onCompositionStart={(event) => { composing.current = true; onCompositionStart?.(event); }}
        onCompositionEnd={(event) => { composing.current = false; onCompositionEnd?.(event); }}
        onPaste={(event) => {
          onPaste?.(event);
          const pasteInline = plainPaste.current;
          plainPaste.current = false;
          if (event.defaultPrevented || !canEdit || composing.current || !onPasteFile || pasteInline) return;
          const text = event.clipboardData.getData("text/plain");
          if (text.trim() && new Blob([text]).size >= 32 * 1024) {
            const file = new File([text], "pasted-text.txt", { type: "text/plain" });
            if (onPasteFile(file) !== false) event.preventDefault();
          }
        }}
      />
      <span id={shortcutsId} className="conversation-prompt-shortcuts">
        {english ? "Tab indents lists, code, and selections. Press Escape then Tab to move focus."
          : "Tab 可缩进列表、代码和选中的文本。先按 Esc 再按 Tab 可移动焦点。"}
      </span>
      {value.trim() ? (
        <>
          <button type="button" className="conversation-prompt-preview-toggle" aria-expanded={previewOpen}
            aria-controls={previewId} onMouseDown={(event) => {
              const active = event.currentTarget.ownerDocument.activeElement;
              if (active?.tagName === "TEXTAREA" && active.parentElement === event.currentTarget.parentElement) {
                event.preventDefault();
              }
            }} onClick={() => setPreviewOpen((visible) => !visible)}>{previewLabel}</button>
          <div id={previewId} className="conversation-prompt-preview" hidden={!previewOpen}>
            {previewOpen ? <Markdown text={value} /> : null}
          </div>
        </>
      ) : null}
    </div>
  );
}
