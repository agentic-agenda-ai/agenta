import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { EditorContent, Mark, markInputRule, mergeAttributes, Node as TiptapNode, useEditor, wrappingInputRule } from "@tiptap/react";
import { StarterKit } from "@tiptap/starter-kit";
import {
  BoldIcon,
  Code2Icon,
  Heading2Icon,
  Heading3Icon,
  ListIcon,
  QuoteIcon,
  TerminalIcon,
} from "lucide-react";
import { docToMarkdown, markdownToDoc, orderedListMarker } from "../lib/composerMarkdown";
import { t } from "../lib/i18n";

export type MemoryRichEditorProps = {
  value: string;
  placeholder?: string;
  ariaLabel: string;
  disabled?: boolean;
  invalid?: boolean;
  describedBy?: string;
  minHeight?: number;
  autoFocus?: boolean;
  onChange: (next: string) => void;
  onSave?: () => void;
  onEscape?: () => void;
};

const starInputRegex = /(?:^|\s)(\*(?!\s+\*)((?:[^*]+))\*(?!\s+\*))$/;

// Avoid `_underscore_` italic rules so identifiers and HDFS paths like `byte_mlsys_common` stay verbatim.
const MemoryStarItalic = Mark.create({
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

const MemoryStarterKit = StarterKit.extend({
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

function isEditorEmpty(markdown: string, isActive: (name: string) => boolean): boolean {
  return markdown === ""
    && !isActive("heading")
    && !isActive("orderedList")
    && !isActive("bulletList")
    && !isActive("codeBlock")
    && !isActive("blockquote");
}

export function MemoryRichEditor({
  value,
  placeholder,
  ariaLabel,
  disabled = false,
  invalid = false,
  describedBy,
  minHeight = 140,
  autoFocus = false,
  onChange,
  onSave,
  onEscape,
}: MemoryRichEditorProps) {
  const [mode, setMode] = useState<"rich" | "source">("rich");
  const [, setToolbarTick] = useState(0);
  const composing = useRef(false);
  const mountedRef = useRef(true);
  const lastEmittedRef = useRef<string | null>(null);
  const callbacksRef = useRef({ onChange, onSave, onEscape });
  callbacksRef.current = { onChange, onSave, onEscape };
  const sourceRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const extensions = useMemo(() => [
    MemoryStarterKit.configure({
      heading: { levels: [1, 2, 3] },
      italic: false,
      horizontalRule: false,
      link: false,
      dropcursor: false,
      gapcursor: false,
      trailingNode: false,
      codeBlock: { exitOnTripleEnter: false },
    }),
    MemoryStarItalic,
  ], []);

  const editor = useEditor({
    immediatelyRender: true,
    editable: !disabled && mode === "rich",
    enablePasteRules: false,
    extensions,
    content: markdownToDoc(value, true, true, true),
    editorProps: {
      attributes: {
        role: "textbox",
        "aria-multiline": "true",
        "data-memory-rich-input": "true",
        "data-placeholder": placeholder ?? "",
      },
      handleDOMEvents: {
        compositionstart: () => {
          composing.current = true;
          return false;
        },
        compositionend: () => {
          composing.current = false;
          return false;
        },
        keydown: (view, event) => {
          if (composing.current || view.composing || event.isComposing || event.keyCode === 229) {
            if (event.key === "Enter" || event.key === "Escape") event.stopPropagation();
            return false;
          }
          if ((event.metaKey || event.ctrlKey) && (event.key.toLowerCase() === "s" || event.key === "Enter")) {
            event.preventDefault();
            callbacksRef.current.onSave?.();
            return true;
          }
          if (event.key === "Escape") {
            event.preventDefault();
            callbacksRef.current.onEscape?.();
            return true;
          }
          return false;
        },
      },
    },
    onUpdate: ({ editor: active }) => {
      const markdown = docToMarkdown(active.state.doc);
      lastEmittedRef.current = markdown;
      const dom = active.view.dom as HTMLElement;
      dom.classList.toggle("is-empty", isEditorEmpty(markdown, (name) => active.isActive(name)));
      setToolbarTick((tick) => tick + 1);
      callbacksRef.current.onChange(markdown);
    },
    onSelectionUpdate: () => {
      setToolbarTick((tick) => tick + 1);
    },
  });

  if (lastEmittedRef.current === null) lastEmittedRef.current = value;

  useEffect(() => {
    if (!autoFocus || !editor || editor.isDestroyed || mode !== "rich") return;
    const frame = requestAnimationFrame(() => {
      if (!mountedRef.current || editor.isDestroyed) return;
      (editor.view.dom as HTMLElement).focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [autoFocus, editor]);

  useLayoutEffect(() => {
    if (!editor || editor.isDestroyed) return;
    const canEdit = !disabled && mode === "rich";
    if (editor.isEditable !== canEdit) {
      editor.setEditable(canEdit, false);
    }
    if (value !== lastEmittedRef.current) {
      const current = docToMarkdown(editor.state.doc);
      if (value !== current) {
        lastEmittedRef.current = value;
        editor.commands.setContent(markdownToDoc(value, true, true, true), { emitUpdate: false });
      } else {
        lastEmittedRef.current = value;
      }
    }
    const dom = editor.view.dom as HTMLElement;
    dom.setAttribute("data-placeholder", placeholder ?? "");
    dom.setAttribute("aria-label", ariaLabel);
    dom.setAttribute("aria-disabled", canEdit ? "false" : "true");
    if (invalid) dom.setAttribute("aria-invalid", "true");
    else dom.removeAttribute("aria-invalid");
    if (describedBy) dom.setAttribute("aria-describedby", describedBy);
    else dom.removeAttribute("aria-describedby");
    dom.style.minHeight = `${minHeight}px`;
    dom.classList.toggle("is-empty", isEditorEmpty(value, (name) => editor.isActive(name)));
  }, [ariaLabel, describedBy, disabled, editor, invalid, minHeight, mode, placeholder, value]);

  function switchMode(next: "rich" | "source") {
    if (next === mode) return;
    setMode(next);
    if (next === "source") {
      requestAnimationFrame(() => {
        if (mountedRef.current) sourceRef.current?.focus();
      });
    } else if (editor && !editor.isDestroyed) {
      const current = docToMarkdown(editor.state.doc);
      if (value !== current) {
        lastEmittedRef.current = value;
        editor.commands.setContent(markdownToDoc(value, true, true, true), { emitUpdate: false });
      }
      requestAnimationFrame(() => {
        if (!mountedRef.current || editor.isDestroyed) return;
        (editor.view.dom as HTMLElement).focus();
      });
    }
  }

  const richActive = mode === "rich";
  const formatDisabled = disabled || !richActive || !editor;

  return (
    <div className="memory-rich-editor" data-mode={mode}>
      <div className="memory-rich-toolbar">
        <div className="memory-rich-tools" role="toolbar" aria-label={t("排版格式")}>
          <button
            type="button"
            className="memory-rich-tool"
            data-tooltip={t("二级标题")}
            aria-label={t("二级标题")}
            aria-pressed={richActive && Boolean(editor?.isActive("heading", { level: 2 }))}
            disabled={formatDisabled}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => editor?.chain().focus().toggleHeading({ level: 2 }).run()}
          >
            <Heading2Icon size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="memory-rich-tool"
            data-tooltip={t("三级标题")}
            aria-label={t("三级标题")}
            aria-pressed={richActive && Boolean(editor?.isActive("heading", { level: 3 }))}
            disabled={formatDisabled}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => editor?.chain().focus().toggleHeading({ level: 3 }).run()}
          >
            <Heading3Icon size={14} aria-hidden="true" />
          </button>
          <span className="memory-rich-divider" aria-hidden="true" />
          <button
            type="button"
            className="memory-rich-tool"
            data-tooltip={t("加粗")}
            aria-label={t("加粗")}
            aria-pressed={richActive && Boolean(editor?.isActive("bold"))}
            disabled={formatDisabled}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => editor?.chain().focus().toggleBold().run()}
          >
            <BoldIcon size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="memory-rich-tool"
            data-tooltip={t("行内代码")}
            aria-label={t("行内代码")}
            aria-pressed={richActive && Boolean(editor?.isActive("code"))}
            disabled={formatDisabled}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => editor?.chain().focus().toggleCode().run()}
          >
            <Code2Icon size={14} aria-hidden="true" />
          </button>
          <span className="memory-rich-divider" aria-hidden="true" />
          <button
            type="button"
            className="memory-rich-tool"
            data-tooltip={t("无序列表")}
            aria-label={t("无序列表")}
            aria-pressed={richActive && Boolean(editor?.isActive("bulletList"))}
            disabled={formatDisabled}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => editor?.chain().focus().toggleBulletList().run()}
          >
            <ListIcon size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="memory-rich-tool"
            data-tooltip={t("代码块")}
            aria-label={t("代码块")}
            aria-pressed={richActive && Boolean(editor?.isActive("codeBlock"))}
            disabled={formatDisabled}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => editor?.chain().focus().toggleCodeBlock().run()}
          >
            <TerminalIcon size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="memory-rich-tool"
            data-tooltip={t("引用")}
            aria-label={t("引用")}
            aria-pressed={richActive && Boolean(editor?.isActive("blockquote"))}
            disabled={formatDisabled}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => editor?.chain().focus().toggleBlockquote().run()}
          >
            <QuoteIcon size={14} aria-hidden="true" />
          </button>
        </div>

        <div className="memory-mode-switch" role="tablist" aria-label={t("编辑模式")}>
          <button
            type="button"
            role="tab"
            className="memory-mode-tab"
            aria-selected={mode === "rich"}
            onClick={() => switchMode("rich")}
          >
            {t("富文本")}
          </button>
          <button
            type="button"
            role="tab"
            className="memory-mode-tab"
            aria-selected={mode === "source"}
            onClick={() => switchMode("source")}
          >
            {t("源码")}
          </button>
        </div>
      </div>

      {richActive ? (
        <EditorContent editor={editor} className="memory-rich-content" />
      ) : (
        <textarea
          ref={sourceRef}
          className="memory-source-textarea"
          style={{ minHeight }}
          aria-label={ariaLabel}
          aria-invalid={invalid}
          aria-describedby={describedBy}
          disabled={disabled}
          placeholder={placeholder}
          value={value}
          onChange={(event) => {
            const next = event.currentTarget.value;
            lastEmittedRef.current = next;
            onChange(next);
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if ((event.metaKey || event.ctrlKey) && (event.key.toLowerCase() === "s" || event.key === "Enter")) {
              event.preventDefault();
              onSave?.();
              return;
            }
            if (event.key === "Escape") {
              event.preventDefault();
              onEscape?.();
            }
          }}
        />
      )}
    </div>
  );
}
