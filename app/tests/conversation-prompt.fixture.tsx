import { createRef, useImperativeHandle, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { Editor } from "@tiptap/react";
import { TextSelection } from "@tiptap/pm/state";
import { ConversationPrompt, type ConversationPromptHandle } from "../src/components/ConversationPrompt";
import "../src/styles.css";

const root = createRoot(document.getElementById("root")!);
const prompt = createRef<ConversationPromptHandle>();
const controls = createRef<{ setValue: (text: string) => void; setSkills: (names: readonly string[]) => void }>();
let id = 0;
let submitted: string[];
let attachments: string[];
let menuKeys: string[];
let cursor: number;
let editorValue: string;

type Options = { menu?: boolean; readOnly?: boolean; declineAttachment?: boolean; skillNames?: readonly string[] };

function Fixture({ initial, menu, readOnly, declineAttachment, skillNames }: { initial: string } & Options) {
  const [value, setValue] = useState(initial);
  const [skills, setSkills] = useState(skillNames);
  useImperativeHandle(controls, () => ({ setValue, setSkills }), []);
  return (
    <ConversationPrompt
      ref={prompt}
      value={value}
      skillNames={skills}
      readOnly={readOnly}
      editingDisabled={menu}
      onValueChange={(text, at) => { editorValue = text; cursor = at; setValue(text); }}
      onCursorChange={(at) => { cursor = at; }}
      onPasteFile={(file) => { attachments.push(file.name); return !declineAttachment; }}
      onKeyDown={(event) => {
        if (event.isComposing || event.keyCode === 229) return;
        if (menu && (event.key === "Escape" || event.key === "Enter")) {
          menuKeys.push(event.key);
          event.preventDefault();
        } else if (event.key === "Enter" && !event.shiftKey && !event.altKey) {
          submitted.push(event.metaKey || event.ctrlKey ? "alternate" : "primary");
          event.preventDefault();
        }
      }}
    />
  );
}

function editor(): Editor {
  return (prompt.current!.getElement() as HTMLElement & { editor: Editor }).editor;
}

function selectRaw(anchor: number, head = anchor) {
  const { state, view } = editor();
  view.dispatch(state.tr.setSelection(TextSelection.create(state.doc, anchor, head)));
  view.focus();
}

Object.assign(window, {
  promptFixture: {
    reset(initial: string, options: Options = {}) {
      submitted = [];
      attachments = [];
      menuKeys = [];
      cursor = 0;
      editorValue = initial;
      flushSync(() => root.render(<Fixture key={++id} initial={initial} {...options} />));
    },
    setSkills: (names: readonly string[]) => flushSync(() => controls.current!.setSkills(names)),
    restore: (text: string) => flushSync(() => controls.current!.setValue(text)),
    tokens: () => Array.from(editor().view.dom.querySelectorAll(".conversation-skill-token"), (node) => node.textContent),
    select: (start: number, end = start) => prompt.current!.setSelectionRange(start, end),
    selectText(text: string, start = 0, end = start) {
      let position: number | undefined;
      editor().state.doc.descendants((node, pos) => {
        if (!node.isText || position !== undefined) return;
        const index = node.text!.indexOf(text);
        if (index >= 0) position = pos + index;
      });
      if (position === undefined) throw new Error(`Missing text: ${text}`);
      selectRaw(position + start, position + end);
    },
    end() {
      const { to } = TextSelection.atEnd(editor().state.doc);
      selectRaw(to);
    },
    key(key: string, modifiers: KeyboardEventInit = {}) {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...modifiers });
      const element = prompt.current!.getElement()!;
      element.dispatchEvent(event);
      element.dispatchEvent(new KeyboardEvent("keyup", { key, bubbles: true }));
      return event.defaultPrevented;
    },
    composition(type: "compositionstart" | "compositionend") {
      prompt.current!.getElement()!.dispatchEvent(new CompositionEvent(type, { bubbles: true }));
    },
    paste(text: string, html = "", vscode = "") {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", text);
      if (html) clipboardData.setData("text/html", html);
      if (vscode) clipboardData.setData("vscode-editor-data", vscode);
      const event = new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true });
      prompt.current!.getElement()!.dispatchEvent(event);
    },
    language(language: string) {
      const select = prompt.current!.getElement()!.querySelector("select")!;
      select.focus();
      select.value = language;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    },
    type: (text: string) => document.execCommand("insertText", false, text),
    backspace: () => document.execCommand("delete"),
    snapshot() {
      const { state, view } = editor();
      const { $head, $anchor } = state.selection;
      const language = view.dom.querySelector("select");
      return {
        value: editorValue, cursor, submitted, attachments, menuKeys,
        blocks: state.doc.toJSON().content,
        context: $head.parent.type.name,
        parentOffset: $head.parentOffset,
        anchorOffset: $anchor.parentOffset,
        language: language?.value,
        languageDisabled: language?.disabled,
        focused: view.hasFocus(),
        scrollTop: view.dom.scrollTop,
      };
    },
  },
});
