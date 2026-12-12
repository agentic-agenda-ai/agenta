import {
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Ref,
} from "react";
import {
  EditorContent,
  Extension,
  Mark,
  markInputRule,
  markPasteRule,
  mergeAttributes,
  useEditor,
  wrappingInputRule,
  type Editor,
} from "@tiptap/react";
import { StarterKit } from "@tiptap/starter-kit";
import {
  docToMarkdown,
  markdownToDoc,
  serializeDocWithOffsets,
  type PmLikeNode,
} from "../lib/composerMarkdown";
import { interfaceLanguage } from "../lib/preferences";
import { Markdown } from "./Markdown";
import "./conversation-prompt.css";

export type ComposerKeyDownEvent = {
  key: string;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  repeat: boolean;
  isComposing?: boolean;
  keyCode?: number;
  nativeEvent?: { isComposing?: boolean; keyCode?: number };
  defaultPrevented: boolean;
  preventDefault: () => void;
  stopPropagation: () => void;
  target: EventTarget | null;
  currentTarget: EventTarget | null;
};

export type ConversationPromptHandle = {
  focus: (options?: FocusOptions) => void;
  setSelectionRange: (start: number, end: number) => void;
  getElement: () => HTMLElement | null;
};

export type ConversationPromptProps = {
  ref?: Ref<ConversationPromptHandle>;
  value: string;
  disabled?: boolean;
  readOnly?: boolean;
  editingDisabled?: boolean;
  placeholder?: string;
  previewOpen?: boolean;
  onPreviewOpenChange?: (open: boolean) => void;
  onCycleMode?: () => void;
  /** Return false to allow the original paste when the attachment is declined. */
  onPasteFile?: (file: File) => boolean | void;
  onValueChange: (value: string, cursor: number, anchor: HTMLElement | null) => void;
  onCursorChange?: (cursor: number) => void;
  onFocus?: () => void;
  onCompositionStart?: () => void;
  onCompositionEnd?: () => void;
  onKeyDown?: (event: ComposerKeyDownEvent) => void;
  onPaste?: (event: ClipboardEvent) => void;
  "aria-label"?: string;
  "aria-autocomplete"?: "none" | "inline" | "list" | "both";
  "aria-controls"?: string;
  "aria-activedescendant"?: string;
  "aria-describedby"?: string;
};

const starInputRegex = /(?:^|\s)(\*(?!\s+\*)((?:[^*]+))\*(?!\s+\*))$/;
const starPasteRegex = /(?:^|\s)(\*(?!\s+\*)((?:[^*]+))\*(?!\s+\*))/g;
const structuredPasteLine = /^(?:[ \t]*(?:\d{1,9}[.)]|[-+*]) |[ \t]*```|> )/;

// Avoid `_underscore_` italic rules so code identifiers like `foo_bar_baz` stay verbatim.
const StarItalic = Mark.create({
  name: "italic",
  parseHTML() {
    return [
      { tag: "em" },
      { tag: "i", getAttrs: (node) => (node as HTMLElement).style.fontStyle !== "normal" && null },
      { style: "font-style=normal", clearMark: (mark) => mark.type.name === this.name },
      { style: "font-style=italic" },
    ];
  },
  renderHTML({ HTMLAttributes }) {
    return ["em", mergeAttributes(HTMLAttributes), 0];
  },
  addKeyboardShortcuts() {
    return {
      "Mod-i": () => this.editor.commands.toggleMark(this.name),
      "Mod-I": () => this.editor.commands.toggleMark(this.name),
    };
  },
  addInputRules() {
    return [markInputRule({ find: starInputRegex, type: this.type })];
  },
  addPasteRules() {
    return [markPasteRule({ find: starPasteRegex, type: this.type })];
  },
});

const OrderedListParenRule = Extension.create({
  name: "orderedListParenRule",
  addInputRules() {
    const orderedListType = this.editor.schema.nodes.orderedList;
    if (!orderedListType) return [];
    return [
      wrappingInputRule({
        find: /^(\d+)\)\s$/,
        type: orderedListType,
        getAttributes: (match) => ({ start: +match[1] }),
        joinPredicate: (match, node) =>
          node.childCount + (typeof node.attrs.start === "number" ? node.attrs.start : 1) === +match[1],
      }),
    ];
  },
});

export function ConversationPrompt({
  ref,
  value,
  disabled,
  readOnly,
  editingDisabled,
  placeholder,
  previewOpen: controlledPreviewOpen,
  onPreviewOpenChange,
  onCycleMode,
  onPasteFile,
  onValueChange,
  onCursorChange,
  onFocus,
  onCompositionStart,
  onCompositionEnd,
  onKeyDown,
  onPaste,
  "aria-label": ariaLabel,
  "aria-autocomplete": ariaAutocomplete,
  "aria-controls": ariaControls,
  "aria-activedescendant": ariaActiveDescendant,
  "aria-describedby": describedBy,
}: ConversationPromptProps) {
  const composing = useRef(false);
  const leaveWithTab = useRef(false);
  const plainPaste = useRef(false);
  const lastEmittedRef = useRef<string | null>(null);
  const editorRef = useRef<Editor | null>(null);

  const canEdit = !disabled && !readOnly;
  const shortcutsDisabled = !canEdit || Boolean(editingDisabled);
  const canEditRef = useRef(canEdit);
  const shortcutsDisabledRef = useRef(shortcutsDisabled);
  canEditRef.current = canEdit;
  shortcutsDisabledRef.current = shortcutsDisabled;

  const callbacksRef = useRef({
    onValueChange,
    onCursorChange,
    onFocus,
    onCompositionStart,
    onCompositionEnd,
    onKeyDown,
    onPaste,
    onPasteFile,
    onCycleMode,
  });
  callbacksRef.current = {
    onValueChange,
    onCursorChange,
    onFocus,
    onCompositionStart,
    onCompositionEnd,
    onKeyDown,
    onPaste,
    onPasteFile,
    onCycleMode,
  };

  const [uncontrolledPreviewOpen, setUncontrolledPreviewOpen] = useState(false);
  const previewControlled = controlledPreviewOpen !== undefined || onPreviewOpenChange !== undefined;
  const previewOpen = controlledPreviewOpen ?? uncontrolledPreviewOpen;
  const setPreviewOpen = (next: boolean) => {
    if (onPreviewOpenChange) onPreviewOpenChange(next);
    else setUncontrolledPreviewOpen(next);
  };
  const previewId = useId();
  const shortcutsId = useId();
  const english = interfaceLanguage() === "en";
  const previewLabel = english ? "Markdown preview" : "Markdown 预览";

  const extensions = useMemo(() => {
    const clearSelectedStructuredDoc = (editor: Editor) => {
      const { selection } = editor.state;
      if (selection.empty) return false;
      if (
        !editor.isActive("orderedList") &&
        !editor.isActive("bulletList") &&
        !editor.isActive("blockquote") &&
        !editor.isActive("codeBlock")
      ) {
        return false;
      }
      const { $from, $to } = selection;
      let atStart = $from.parentOffset === 0;
      for (let d = 0; atStart && d < $from.depth; d += 1) {
        if ($from.index(d) !== 0) atStart = false;
      }
      let atEnd = $to.parentOffset === $to.parent.content.size;
      for (let d = 0; atEnd && d < $to.depth; d += 1) {
        if ($to.index(d) !== $to.node(d).childCount - 1) atEnd = false;
      }
      if (!atStart || !atEnd) return false;
      return editor.commands.clearContent(true);
    };

    const ComposerKeymap = Extension.create({
      name: "composerKeymap",
      priority: 1000,
      addKeyboardShortcuts() {
        return {
          Backspace: ({ editor }) => {
            if (composing.current || shortcutsDisabledRef.current) return false;
            return clearSelectedStructuredDoc(editor);
          },
          Delete: ({ editor }) => {
            if (composing.current || shortcutsDisabledRef.current) return false;
            return clearSelectedStructuredDoc(editor);
          },
          "Shift-Enter": ({ editor }) => {
            if (composing.current || shortcutsDisabledRef.current) return false;
            if (editor.isActive("codeBlock")) {
              return editor.commands.insertContent("\n");
            }
            if (editor.isActive("listItem")) {
              const { $from } = editor.state.selection;
              if ($from.parent.type.name === "paragraph" && $from.parent.content.size === 0) {
                return editor.commands.liftListItem("listItem");
              }
              return editor.commands.splitListItem("listItem");
            }
            return editor.commands.splitBlock();
          },
          Tab: ({ editor }) => {
            if (composing.current || shortcutsDisabledRef.current || leaveWithTab.current) {
              return false;
            }
            if (editor.isActive("listItem")) {
              editor.commands.sinkListItem("listItem");
              return true;
            }
            if (editor.isActive("codeBlock")) {
              return editor.commands.insertContent("    ");
            }
            return false;
          },
          "Shift-Tab": ({ editor }) => {
            if (composing.current || shortcutsDisabledRef.current) return false;
            if (editor.isActive("listItem")) {
              return editor.commands.liftListItem("listItem");
            }
            if (callbacksRef.current.onCycleMode) {
              callbacksRef.current.onCycleMode();
              return true;
            }
            return false;
          },
          "Mod-e": ({ editor }) => {
            if (composing.current || shortcutsDisabledRef.current) return false;
            return editor.commands.toggleCode();
          },
          "Mod-E": ({ editor }) => {
            if (composing.current || shortcutsDisabledRef.current) return false;
            return editor.commands.toggleCode();
          },
          "Mod-Shift-k": ({ editor }) => {
            if (composing.current || shortcutsDisabledRef.current) return false;
            return editor.commands.toggleCodeBlock();
          },
          "Mod-Shift-K": ({ editor }) => {
            if (composing.current || shortcutsDisabledRef.current) return false;
            return editor.commands.toggleCodeBlock();
          },
        };
      },
    });

    return [
      StarterKit.configure({
        heading: false,
        horizontalRule: false,
        link: false,
        underline: false,
        italic: false,
        trailingNode: false,
      }),
      StarItalic,
      OrderedListParenRule,
      ComposerKeymap,
    ];
  }, []);

  const editor = useEditor({
    immediatelyRender: true,
    editable: canEdit,
    extensions,
    content: markdownToDoc(value),
    editorProps: {
      attributes: {
        role: "textbox",
        "aria-multiline": "true",
        "data-composer-input": "true",
        "data-markdown-value": value,
        "data-placeholder": placeholder ?? "",
      },
      handleDOMEvents: {
        focus: () => {
          leaveWithTab.current = false;
          callbacksRef.current.onFocus?.();
          return false;
        },
        compositionstart: () => {
          composing.current = true;
          callbacksRef.current.onCompositionStart?.();
          return false;
        },
        compositionend: () => {
          composing.current = false;
          callbacksRef.current.onCompositionEnd?.();
          return false;
        },
        keydown: (_view, event) => {
          if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === "v") {
            plainPaste.current = true;
            window.setTimeout(() => { plainPaste.current = false; }, 750);
          }
          callbacksRef.current.onKeyDown?.(event);
          if (event.key === "Escape") {
            leaveWithTab.current = !event.defaultPrevented;
          } else if (event.key !== "Tab") {
            leaveWithTab.current = false;
          }
          if (event.defaultPrevented) return true;
          return false;
        },
        paste: (_view, event) => {
          callbacksRef.current.onPaste?.(event);
          const pasteInline = plainPaste.current;
          plainPaste.current = false;
          if (event.defaultPrevented || !canEditRef.current || composing.current) return event.defaultPrevented;
          const text = event.clipboardData?.getData("text/plain") ?? "";
          if (!pasteInline && callbacksRef.current.onPasteFile && text.trim() && new Blob([text]).size >= 32 * 1024) {
            const file = new File([text], "pasted-text.txt", { type: "text/plain" });
            if (callbacksRef.current.onPasteFile(file) !== false) {
              event.preventDefault();
              return true;
            }
          }
          if (!pasteInline && text.includes("\n") && structuredPasteLine.test(text)) {
            const parsed = markdownToDoc(text);
            if (editorRef.current?.commands.insertContent(parsed.content)) {
              event.preventDefault();
              return true;
            }
          }
          return false;
        },
      },
    },
    onUpdate: ({ editor: activeEditor }) => {
      const { markdown, pmToMd } = serializeDocWithOffsets(activeEditor.state.doc as unknown as PmLikeNode);
      const mdCursor = pmToMd(activeEditor.state.selection.from);
      lastEmittedRef.current = markdown;
      const dom = activeEditor.view.dom as HTMLElement;
      dom.setAttribute("data-markdown-value", markdown);
      const isEmpty =
        markdown === "" &&
        !activeEditor.isActive("orderedList") &&
        !activeEditor.isActive("bulletList") &&
        !activeEditor.isActive("codeBlock") &&
        !activeEditor.isActive("blockquote");
      dom.classList.toggle("is-empty", isEmpty);
      callbacksRef.current.onValueChange(markdown, mdCursor, dom);
    },
    onSelectionUpdate: ({ editor: activeEditor }) => {
      const { pmToMd } = serializeDocWithOffsets(activeEditor.state.doc as unknown as PmLikeNode);
      callbacksRef.current.onCursorChange?.(pmToMd(activeEditor.state.selection.from));
    },
  });

  editorRef.current = editor;
  if (lastEmittedRef.current === null) lastEmittedRef.current = value;

  useLayoutEffect(() => {
    if (!editor) return;
    if (editor.isEditable !== canEdit) {
      // Enabling the editor and restoring a draft can share this render.
      // Emitting an update here would save the old, empty document over it.
      editor.setEditable(canEdit, false);
    }
    if (value !== lastEmittedRef.current) {
      const currentMarkdown = docToMarkdown(editor.state.doc as unknown as PmLikeNode);
      if (value !== currentMarkdown) {
        lastEmittedRef.current = value;
        editor.commands.setContent(markdownToDoc(value), { emitUpdate: false });
      } else {
        lastEmittedRef.current = value;
      }
    }
    const dom = editor.view.dom as HTMLElement;
    dom.setAttribute("data-composer-input", "true");
    dom.setAttribute("data-markdown-value", value);
    dom.setAttribute("data-placeholder", placeholder ?? "");
    dom.setAttribute("aria-disabled", canEdit ? "false" : "true");
    if (ariaLabel) dom.setAttribute("aria-label", ariaLabel);
    else dom.removeAttribute("aria-label");
    if (ariaAutocomplete) dom.setAttribute("aria-autocomplete", ariaAutocomplete);
    else dom.removeAttribute("aria-autocomplete");
    if (ariaControls) dom.setAttribute("aria-controls", ariaControls);
    else dom.removeAttribute("aria-controls");
    if (ariaActiveDescendant) dom.setAttribute("aria-activedescendant", ariaActiveDescendant);
    else dom.removeAttribute("aria-activedescendant");
    const joinedDescribedBy = canEdit
      ? [describedBy, shortcutsId].filter(Boolean).join(" ")
      : describedBy;
    if (joinedDescribedBy) dom.setAttribute("aria-describedby", joinedDescribedBy);
    else dom.removeAttribute("aria-describedby");
    const isEmpty =
      value === "" &&
      !editor.isActive("orderedList") &&
      !editor.isActive("bulletList") &&
      !editor.isActive("codeBlock") &&
      !editor.isActive("blockquote");
    dom.classList.toggle("is-empty", isEmpty);
  }, [
    editor,
    canEdit,
    value,
    placeholder,
    ariaLabel,
    ariaAutocomplete,
    ariaControls,
    ariaActiveDescendant,
    describedBy,
    shortcutsId,
  ]);

  useImperativeHandle(
    ref,
    () => ({
      focus: (options?: FocusOptions) => {
        const activeEditor = editorRef.current;
        if (!activeEditor) return;
        const dom = activeEditor.view.dom as HTMLElement;
        dom.focus(options);
      },
      setSelectionRange: (start: number, end: number) => {
        const activeEditor = editorRef.current;
        if (!activeEditor) return;
        const { mdToPm } = serializeDocWithOffsets(activeEditor.state.doc as unknown as PmLikeNode);
        const from = mdToPm(start);
        const to = mdToPm(end);
        activeEditor.commands.setTextSelection({ from, to });
        (activeEditor.view.dom as HTMLElement).focus();
      },
      getElement: () => (editorRef.current?.view.dom as HTMLElement | undefined) ?? null,
    }),
    [],
  );

  return (
    <div className="conversation-prompt">
      <EditorContent editor={editor} />
      <span id={shortcutsId} className="conversation-prompt-shortcuts">
        {english
          ? "Shift+Enter inserts a new line. Tab indents lists and code. Press Escape then Tab to move focus."
          : "Shift+Enter 换行，Tab 缩进列表与代码。先按 Esc 再按 Tab 可移动焦点。"}
      </span>
      {value.trim() ? (
        <>
          {!previewControlled ? (
            <button
              type="button"
              className="conversation-prompt-preview-toggle"
              aria-expanded={previewOpen}
              aria-controls={previewId}
              onMouseDown={(event) => {
                const dom = editorRef.current?.view.dom;
                if (dom && event.currentTarget.ownerDocument.activeElement === dom) {
                  event.preventDefault();
                }
              }}
              onClick={() => setPreviewOpen(!previewOpen)}
            >
              {previewLabel}
            </button>
          ) : null}
          {previewOpen ? (
            <div id={previewId} className="conversation-prompt-preview">
              <Markdown text={value} />
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
