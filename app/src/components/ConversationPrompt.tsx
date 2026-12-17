import {
  createContext,
  useContext,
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
  mergeAttributes,
  Node as TiptapNode,
  NodeViewContent,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  useEditor,
  wrappingInputRule,
  type Editor,
  type NodeViewProps,
} from "@tiptap/react";
import { Fragment, Slice } from "@tiptap/pm/model";
import { Selection, TextSelection } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { StarterKit } from "@tiptap/starter-kit";
import { composerCodeLanguage, composerCodeLanguages, withCodeLanguage } from "../lib/codeLanguage";
import {
  docToMarkdown,
  markdownToDoc,
  orderedListMarker,
  serializeDocWithOffsets,
  serializedMarkdownOffset,
} from "../lib/composerMarkdown";
import {
  codeBlockSelection,
  COMPOSER_PASTE_META,
  COMPOSER_UNDO_GROUP_DELAY,
  continueComposerList,
  convertCodeFenceOnEnter,
  editCodeBlockOnEnter,
  groupComposerUndo,
  inComposerContainer,
  indentCodeBlock,
  indentComposerList,
  joinComposerListBoundary,
  unwrapCodeBlockAtStart,
  type ComposerChangeKind,
} from "../lib/markdown-editing";
import { interfaceLanguage } from "../lib/preferences";
import { finishSkillComposition, promptSkillTokens, updatePromptSkills } from "./conversation-prompt-skills";
import { Markdown } from "./Markdown";
import type { SkillLinks } from "./ConversationSkillLink";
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
  skillNames?: readonly string[];
  skillLinks?: SkillLinks;
  disabled?: boolean;
  readOnly?: boolean;
  editingDisabled?: boolean;
  /** Mark the editor DOM for global primary-composer selectors. Queue editors opt out. */
  composerInput?: boolean;
  /** DOM id applied to the actual editable node. */
  id?: string;
  /** Shared form-field mode: Markdown headings, plain-text chrome, and Tab leaves the field. */
  formMode?: boolean;
  placeholder?: string;
  enterInsertsLine?: boolean;
  keyboardHelp?: string;
  previewOpen?: boolean;
  onPreviewOpenChange?: (open: boolean) => void;
  onCycleMode?: () => void;
  /** Return false to allow the original paste when the attachment is declined. */
  onPasteFile?: (file: File) => boolean | void;
  onValueChange: (value: string, cursor: number, anchor: HTMLElement | null, inCode: boolean) => void;
  onCursorChange?: (cursor: number, inCode: boolean) => void;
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
const structuredPasteLine = /^(?:[ \t]*(?:\d{1,9}[.)]|[-+*])[ \t]|`{3,}|~{3,}|>)/m;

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
});

const PromptSettings = createContext({ canEdit: true, english: false, showCodeLanguagePicker: true });

function PromptCodeBlock({ node, editor, getPos }: NodeViewProps) {
  const { canEdit, english, showCodeLanguagePicker } = useContext(PromptSettings);
  const info = typeof node.attrs.language === "string" ? node.attrs.language : "";
  const language = composerCodeLanguage(info);
  const unknown = language && !composerCodeLanguages.some(([id]) => id === language);

  return (
    <NodeViewWrapper className={showCodeLanguagePicker ? "conversation-prompt-code" : "conversation-prompt-code is-plain"}>
      {showCodeLanguagePicker ? (
        <div className="conversation-prompt-code-header" contentEditable={false}>
          <select
            aria-label={english ? "Code language" : "代码语言"}
            value={language}
            disabled={!canEdit}
            onChange={(event) => {
              const position = getPos();
              if (!canEdit || typeof position !== "number") return;
              const next = withCodeLanguage(info, event.currentTarget.value);
              const { view, state } = editor;
              const tr = state.tr.setNodeAttribute(position, "language", next);
              tr.setSelection(TextSelection.create(tr.doc, position + 1 + node.content.size));
              view.dispatch(tr.scrollIntoView());
              view.focus();
            }}
          >
            <option value="">{english ? "Plain text" : "纯文本"}</option>
            {unknown ? <option value={language}>{language}</option> : null}
            {composerCodeLanguages.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
        </div>
      ) : null}
      <pre><NodeViewContent<"code"> as="code" /></pre>
    </NodeViewWrapper>
  );
}

const PromptStarterKit = StarterKit.extend({
  addExtensions() {
    return (this.parent?.() ?? []).map((extension) => {
      if (!(extension instanceof TiptapNode)) return extension;
      if (extension.name === "codeBlock") {
        return extension.extend({
          addAttributes() {
            return {
              ...this.parent?.(),
              fence: { default: "```", rendered: false },
              closingFence: { default: null, rendered: false },
            };
          },
          // Enter lets authors finish a full info string before opening the fence.
          addInputRules: () => [],
          // Route the built-in VS Code clipboard format through the same paste transaction.
          addProseMirrorPlugins: () => [],
          addNodeView() {
            return ReactNodeViewRenderer(PromptCodeBlock, {
              contentDOMElementTag: "span",
              stopEvent: ({ event }) => event.target instanceof Element &&
                event.target.closest(".conversation-prompt-code-header") !== null,
            });
          },
        });
      }
      const ordered = extension.name === "orderedList";
      if (!ordered && extension.name !== "bulletList") return extension;
      return extension.extend({
        addAttributes() {
          return {
            ...this.parent?.(),
            marker: {
              default: ordered ? "." : "-",
              parseHTML: (element) => {
                const marker = element.getAttribute("data-marker") ?? "";
                return (ordered ? /^[.)]$/ : /^[-+*]$/).test(marker) ? marker : null;
              },
              renderHTML: ({ marker }) => ({ "data-marker": marker }),
            },
            ...(ordered ? { width: { default: 0, rendered: false } } : {}),
          };
        },
        addInputRules() {
          return [wrappingInputRule({
            type: this.type,
            find: ordered ? /^(\d{1,9})([.)])[ \t]$/ : /^([-+*])[ \t]$/,
            getAttributes: ([, first, delimiter]) => ordered
              ? { start: Number(first), marker: delimiter, width: first.startsWith("0") ? first.length : 0 }
              : { marker: first },
            joinPredicate: ([, first, delimiter], node) => ordered
              ? node.attrs.marker === delimiter && orderedListMarker(node.attrs.start, node.childCount, node.attrs.width) === first
              : node.attrs.marker === first,
          })];
        },
      });
    });
  },
});

const ComposerUndo = Extension.create<Record<string, never>, { previous: ComposerChangeKind | null }>({
  name: "composerUndo",
  addStorage: () => ({ previous: null }),
  dispatchTransaction({ transaction, next }) {
    this.storage.previous = groupComposerUndo(transaction, this.storage.previous);
    next(transaction);
  },
});

function pastedCodeLanguage(clipboard: DataTransfer | null): string | undefined {
  const metadata = clipboard?.getData("vscode-editor-data");
  if (!metadata) return;
  try {
    const mode: unknown = JSON.parse(metadata)?.mode;
    if (typeof mode === "string" && /^[^\s`]+$/.test(mode)) return mode;
  } catch {
    // Some clipboard providers send malformed metadata. The text is still usable.
  }
}

function pasteComposerText(view: EditorView, text: string, literal: boolean, clipboard: DataTransfer | null, headings: boolean): boolean {
  const { state } = view;
  const { selection } = state;
  const { $from } = selection;
  const tr = state.tr.setMeta(COMPOSER_PASTE_META, true);
  const normalized = text.replace(/\r\n?/g, "\n");
  if (codeBlockSelection(state)) {
    view.dispatch(tr.insertText(normalized).scrollIntoView());
    return true;
  }
  const language = literal ? undefined : pastedCodeLanguage(clipboard);
  if (!literal && !language && clipboard?.getData("text/html") && !structuredPasteLine.test(normalized)) return false;

  const nested = inComposerContainer($from);
  let afterContainer = nested && selection.empty && normalized.includes("\n") && $from.parentOffset === $from.parent.content.size;
  for (let depth = 1; afterContainer && depth < $from.depth; depth += 1) {
    afterContainer = $from.indexAfter(depth) === $from.node(depth).childCount;
  }
  const blocks = !literal && (!nested || afterContainer);
  const nodes = language && blocks
    ? [state.schema.nodes.codeBlock.create({ language }, state.schema.text(normalized))]
    : markdownToDoc(normalized, blocks, !literal, headings).content.map((node) => state.schema.nodeFromJSON(node));
  const fragment = Fragment.fromArray(nodes);
  if (afterContainer) {
    // At the end of a wrapper, pasted lines start a fresh block outside it.
    const after = $from.after(1);
    tr.insert(after, fragment);
    tr.setSelection(Selection.near(tr.doc.resolve(after + fragment.size), -1));
  } else {
    const open = (node: typeof nodes[number]) => node.type.name === "paragraph" ? 1 : 0;
    tr.replaceSelection(new Slice(fragment, open(nodes[0]), open(nodes[nodes.length - 1])));
  }
  view.dispatch(tr.scrollIntoView());
  return true;
}

export function ConversationPrompt({
  ref,
  value,
  skillNames,
  skillLinks,
  disabled,
  readOnly,
  editingDisabled,
  composerInput = true,
  id,
  formMode = false,
  placeholder,
  enterInsertsLine = true,
  keyboardHelp,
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
  const plainPasteUntil = useRef(0);
  const lastEmittedRef = useRef<string | null>(null);
  const editorRef = useRef<Editor | null>(null);

  const canEdit = !disabled && !readOnly;
  const shortcutsDisabled = !canEdit || Boolean(editingDisabled);
  const canEditRef = useRef(canEdit);
  const shortcutsDisabledRef = useRef(shortcutsDisabled);
  const formModeRef = useRef(formMode);
  canEditRef.current = canEdit;
  shortcutsDisabledRef.current = shortcutsDisabled;
  formModeRef.current = formMode;

  const callbacksRef = useRef({
    enterInsertsLine,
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
    enterInsertsLine,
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
  const previewControlled = formMode || controlledPreviewOpen !== undefined || onPreviewOpenChange !== undefined;
  const previewOpen = formMode ? false : controlledPreviewOpen ?? uncontrolledPreviewOpen;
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
        !editor.isActive("codeBlock") &&
        !(editor.schema.nodes.heading && editor.isActive("heading"))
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
            return clearSelectedStructuredDoc(editor) || unwrapCodeBlockAtStart(editor.view);
          },
          Delete: ({ editor }) => {
            if (composing.current || shortcutsDisabledRef.current) return false;
            return clearSelectedStructuredDoc(editor) || joinComposerListBoundary(editor.view, false);
          },
          Tab: ({ editor }) => {
            if (composing.current || shortcutsDisabledRef.current) return false;
            if (indentCodeBlock(editor.view, false)) return true;
            if (editor.isActive("listItem")) {
              indentComposerList(editor);
              return true;
            }
            return false;
          },
          "Shift-Tab": ({ editor }) => {
            if (composing.current || shortcutsDisabledRef.current) return false;
            if (indentCodeBlock(editor.view, true)) return true;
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
      PromptStarterKit.configure({
        codeBlock: { exitOnTripleEnter: false },
        heading: formMode ? { levels: [1, 2, 3, 4, 5, 6] } : false,
        horizontalRule: false,
        link: false,
        underline: false,
        italic: false,
        trailingNode: false,
        undoRedo: { newGroupDelay: COMPOSER_UNDO_GROUP_DELAY },
      }),
      StarItalic,
      promptSkillTokens(() => composing.current),
      ComposerUndo,
      ComposerKeymap,
    ];
  }, [formMode]);

  const editor = useEditor({
    immediatelyRender: true,
    editable: canEdit,
    // Clipboard Markdown goes through one parser. Rich HTML still uses the schema's DOM parser.
    enablePasteRules: false,
    extensions,
    content: markdownToDoc(value, true, true, formMode),
    editorProps: {
      attributes: {
        role: "textbox",
        "aria-multiline": "true",
        ...(composerInput ? { "data-composer-input": "true" } : {}),
        ...(id ? { id } : {}),
        ...(formMode ? { "data-markdown-input": "", tabindex: disabled ? "-1" : "0" } : {}),
        "data-markdown-value": value,
        "data-placeholder": placeholder ?? "",
        ...(ariaLabel ? { "aria-label": ariaLabel } : {}),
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
        compositionend: (view) => {
          composing.current = false;
          finishSkillComposition(view);
          callbacksRef.current.onCompositionEnd?.();
          return false;
        },
        keydown: (view, event) => {
          if (composing.current || view.composing || event.isComposing || event.keyCode === 229) {
            if (event.key === "Enter" || event.key === "Escape") event.stopPropagation();
            // Let the input method commit while bypassing composer and editor shortcuts.
            return true;
          }
          if (event.key === "Tab" && formModeRef.current) {
            leaveWithTab.current = false;
            return true;
          }
          if (leaveWithTab.current && event.key === "Tab") {
            leaveWithTab.current = false;
            return true;
          }
          leaveWithTab.current = false;
          return false;
        },
        paste: (view, event) => {
          callbacksRef.current.onPaste?.(event);
          const pasteInline = performance.now() < plainPasteUntil.current;
          plainPasteUntil.current = 0;
          if (event.defaultPrevented || !canEditRef.current || composing.current || view.composing) return event.defaultPrevented;
          const text = event.clipboardData?.getData("text/plain") ?? "";
          if (!pasteInline && callbacksRef.current.onPasteFile && text.trim() && new Blob([text]).size >= 32 * 1024) {
            const file = new File([text], "pasted-text.txt", { type: "text/plain" });
            if (callbacksRef.current.onPasteFile(file) !== false) {
              event.preventDefault();
              return true;
            }
          }
          if (!text || !pasteComposerText(view, text, pasteInline, event.clipboardData, formModeRef.current)) return false;
          event.preventDefault();
          return true;
        },
      },
      handleKeyDown: (view, event) => {
        if (event.isComposing || event.keyCode === 229 || composing.current) return false;
        const activeEditor = editorRef.current;
        const canEditLocally = !shortcutsDisabledRef.current && activeEditor;
        const newline = event.key === "Enter" && !event.metaKey && !event.ctrlKey && !event.altKey &&
          (event.shiftKey || callbacksRef.current.enterInsertsLine);
        if (newline && canEditLocally) {
          if (editCodeBlockOnEnter(view) || convertCodeFenceOnEnter(view) || continueComposerList(activeEditor)) return true;
          const { $from, empty } = view.state.selection;
          if ($from.depth > 1 && $from.node(-1).type.name === "blockquote") {
            if (empty && $from.parent.content.size === 0 && activeEditor.commands.lift("blockquote")) return true;
            return activeEditor.commands.splitBlock();
          }
        }

        callbacksRef.current.onKeyDown?.(event);
        if (event.defaultPrevented) return true;
        if (event.key === "Escape") leaveWithTab.current = true;
        if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "v") {
          plainPasteUntil.current = event.shiftKey ? performance.now() + 750 : 0;
        }
        if (!canEditLocally) return false;
        if (newline && event.shiftKey) return activeEditor.commands.splitBlock();
        if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) {
          if (event.key === "Backspace") return joinComposerListBoundary(view, true);
          if (event.key === "Delete") return joinComposerListBoundary(view, false);
        }
        return false;
      },
    },
    onUpdate: ({ editor: activeEditor }) => {
      const { markdown, pmToMd } = serializeDocWithOffsets(activeEditor.state.doc);
      const mdCursor = pmToMd(activeEditor.state.selection.head);
      lastEmittedRef.current = markdown;
      const dom = activeEditor.view.dom as HTMLElement;
      dom.setAttribute("data-markdown-value", markdown);
      const isEmpty =
        markdown === "" &&
        !activeEditor.isActive("orderedList") &&
        !activeEditor.isActive("bulletList") &&
        !activeEditor.isActive("codeBlock") &&
        !activeEditor.isActive("blockquote") &&
        !(activeEditor.schema.nodes.heading && activeEditor.isActive("heading"));
      dom.classList.toggle("is-empty", isEmpty);
      callbacksRef.current.onValueChange(markdown, mdCursor, dom,
        activeEditor.isActive("codeBlock") || activeEditor.isActive("code"));
    },
    onSelectionUpdate: ({ editor: activeEditor }) => {
      const { pmToMd } = serializeDocWithOffsets(activeEditor.state.doc);
      callbacksRef.current.onCursorChange?.(pmToMd(activeEditor.state.selection.head),
        activeEditor.isActive("codeBlock") || activeEditor.isActive("code"));
    },
  });

  editorRef.current = editor;
  if (lastEmittedRef.current === null) lastEmittedRef.current = value;

  useLayoutEffect(() => {
    if (editor) updatePromptSkills(editor.view, skillNames);
  }, [editor, skillNames]);

  useLayoutEffect(() => {
    if (!editor) return;
    if (editor.isEditable !== canEdit) {
      // Enabling the editor and restoring a draft can share this render.
      // Emitting an update here would save the old, empty document over it.
      editor.setEditable(canEdit, false);
    }
    if (value !== lastEmittedRef.current) {
      const currentMarkdown = docToMarkdown(editor.state.doc);
      if (value !== currentMarkdown) {
        lastEmittedRef.current = value;
        editor.commands.setContent(markdownToDoc(value, true, true, formMode), { emitUpdate: false });
      } else {
        lastEmittedRef.current = value;
      }
    }
    const dom = editor.view.dom as HTMLElement;
    if (composerInput) dom.setAttribute("data-composer-input", "true");
    else dom.removeAttribute("data-composer-input");
    if (id) dom.setAttribute("id", id);
    else dom.removeAttribute("id");
    if (formMode) dom.setAttribute("data-markdown-input", "");
    else dom.removeAttribute("data-markdown-input");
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
    const joinedDescribedBy = canEdit && !formMode
      ? [describedBy, shortcutsId].filter(Boolean).join(" ")
      : describedBy;
    if (joinedDescribedBy) dom.setAttribute("aria-describedby", joinedDescribedBy);
    else dom.removeAttribute("aria-describedby");
    const isEmpty =
      value === "" &&
      !editor.isActive("orderedList") &&
      !editor.isActive("bulletList") &&
      !editor.isActive("codeBlock") &&
      !editor.isActive("blockquote") &&
      !(editor.schema.nodes.heading && editor.isActive("heading"));
    dom.classList.toggle("is-empty", isEmpty);
  }, [
    editor,
    canEdit,
    composerInput,
    id,
    formMode,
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
        const { markdown, mdToPm } = serializeDocWithOffsets(activeEditor.state.doc);
        const source = lastEmittedRef.current ?? markdown;
        const from = mdToPm(serializedMarkdownOffset(source, markdown, start));
        const to = mdToPm(serializedMarkdownOffset(source, markdown, end));
        activeEditor.commands.setTextSelection({ from, to });
        const { view } = activeEditor;
        view.focus();
        // Reveal the selection without moving the conversation timeline.
        const caret = view.coordsAtPos(view.state.selection.head);
        const box = view.dom.getBoundingClientRect();
        if (caret.bottom > box.bottom) view.dom.scrollTop += caret.bottom - box.bottom;
        else if (caret.top < box.top) view.dom.scrollTop += caret.top - box.top;
      },
      getElement: () => (editorRef.current?.view.dom as HTMLElement | undefined) ?? null,
    }),
    [],
  );

  function promptSkill(target: EventTarget) {
    if (!skillLinks || composing.current || !(target instanceof Element)) return;
    const name = target.closest<HTMLElement>(".ProseMirror [data-skill-name]")?.dataset.skillName;
    return name && skillLinks.names.has(name) ? name : undefined;
  }

  return (
    <div className="conversation-prompt"
      onMouseDownCapture={(event) => {
        // Leave the insertion point alone when inspecting a skill. Option-click
        // still places the caret inside its editable text.
        if (!event.altKey && event.button === 0 && promptSkill(event.target)) event.preventDefault();
      }}
      onClick={(event) => {
        const skill = !event.altKey && promptSkill(event.target);
        if (skill && editor) skillLinks?.open(skill, editor.view.dom);
      }}
      onKeyDownCapture={(event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        const skill = promptSkill(event.target);
        if (!skill || !editor || event.nativeEvent.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        skillLinks?.open(skill, editor.view.dom);
      }}>
      <PromptSettings.Provider value={{ canEdit: !shortcutsDisabled, english, showCodeLanguagePicker: !formMode }}>
        <EditorContent editor={editor} />
      </PromptSettings.Provider>
      {!formMode ? (
        <span id={shortcutsId} className="conversation-prompt-shortcuts">
          {keyboardHelp ?? (english
            ? "Shift+Enter inserts a new line. Enter continues lists, quotes, and code. Tab indents and Shift+Tab outdents. Press Escape then Tab to move focus."
            : "Shift+Enter 换行。列表、引用和代码中按 Enter 继续，Tab 缩进，Shift+Tab 减少缩进。先按 Esc 再按 Tab 可移动焦点。")}
        </span>
      ) : null}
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
              <Markdown text={value} skillLinks={skillLinks} />
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
