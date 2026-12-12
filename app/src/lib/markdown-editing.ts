import type { Editor } from "@tiptap/react";
import { joinTextblockBackward, joinTextblockForward } from "@tiptap/pm/commands";
import { closeHistory, isHistoryTransaction } from "@tiptap/pm/history";
import type { ResolvedPos, Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Selection as PmSelection, TextSelection, type EditorState, type Transaction } from "@tiptap/pm/state";
import { ReplaceStep } from "@tiptap/pm/transform";
import type { EditorView } from "@tiptap/pm/view";
import { isClosingFence, parseOpeningFence } from "./composerMarkdown";

type Selection = { text: string; start: number; end: number };

export type PromptEdit = {
  from: number;
  to: number;
  insert: string;
  start: number;
  end: number;
};

const indent = "    ";
const listMarker = /^([ \t]*)([-+*]|\d{1,9}[.)])([ \t]+|$)(?:\[([ xX])\]([ \t]+|$))?/;
const orderedListLine = /^([ \t]*)(\d{1,9})([.)])([ \t]+|$)(.*)$/;
const fenceMarker = /^[ \t]*(`{3,}|~{3,})(.*)$/;

function previousOrdinalAtIndent(lines: string[], beforeLineIndex: number, targetIndent: string): number {
  for (let i = beforeLineIndex - 1; i >= 0; i -= 1) {
    const match = orderedListLine.exec(lines[i]);
    if (match) {
      if (match[1] === targetIndent) return Number(match[2]);
      if (match[1].length < targetIndent.length) break;
      continue;
    }
    const generic = listMarker.exec(lines[i]);
    if (generic) {
      if (generic[1].length < targetIndent.length) break;
      continue;
    }
    break;
  }
  return 0;
}

function lineStart(text: string, position: number): number {
  return position > 0 ? text.lastIndexOf("\n", position - 1) + 1 : 0;
}

function lineEnd(text: string, position: number): number {
  const newline = text.indexOf("\n", position);
  return newline < 0 ? text.length : newline;
}

function closesFence(line: string, open: string): boolean {
  const match = fenceMarker.exec(line);
  return Boolean(match && match[1][0] === open[0] && match[1].length >= open.length && !match[2].trim());
}

function openFence(text: string, before: number): string | undefined {
  let open: string | undefined;
  for (const line of text.slice(0, before).split("\n")) {
    if (open) {
      if (closesFence(line, open)) open = undefined;
    } else {
      const match = fenceMarker.exec(line);
      if (match && (match[1][0] === "~" || !match[2].includes("`"))) open = match[1];
    }
  }
  return open;
}

function insertAtSelection({ start, end }: Selection, insert: string): PromptEdit {
  const caret = start + insert.length;
  return { from: start, to: end, insert, start: caret, end: caret };
}

export function continueMarkdownLine(selection: Selection): PromptEdit | undefined {
  const { text, start, end } = selection;
  const first = lineStart(text, start);
  const last = lineEnd(text, start);
  if (end > last) return;

  const line = text.slice(first, last);
  const fence = openFence(text, first);
  if (fence) {
    if (closesFence(line, fence)) return;
    const leading = /^[ \t]*/.exec(text.slice(first, start))![0];
    if (leading) return insertAtSelection(selection, `\n${leading}`);
    return;
  }

  const match = listMarker.exec(line);
  if (!match) return;
  const [prefix, leading, marker, spacing, task, taskSpacing] = match;
  const body = first + prefix.length;
  if (start < body) return;
  if (!(text.slice(body, start) + text.slice(end, last)).trim()) {
    const caret = first + leading.length;
    return { from: first, to: last, insert: leading, start: caret, end: caret };
  }

  const ordinal = /^\d+/.exec(marker)?.[0];
  const nextMarker = ordinal
    ? `${String(Number(ordinal) + 1).padStart(ordinal.length, "0")}${marker.at(-1)}`
    : marker;
  const checkbox = task === undefined ? "" : `[ ]${taskSpacing || " "}`;
  return insertAtSelection(selection, `\n${leading}${nextMarker}${spacing || " "}${checkbox}`);
}

export function indentMarkdownSelection(selection: Selection, deindent: boolean): PromptEdit | undefined {
  const { text, start, end } = selection;
  const first = lineStart(text, start);
  const last = lineEnd(text, end > start && text[end - 1] === "\n" ? end - 1 : end);
  const lines = text.slice(first, last).split("\n");
  if (!deindent && start === end) {
    const line = lines[0];
    const list = listMarker.test(line);
    const fence = openFence(text, first);
    if ((fence && !closesFence(line, fence)) || (!list && /^(?: {4}|\t)/.test(line))) {
      return insertAtSelection(selection, indent);
    }
    // Leave Tab navigation available when the caret is in regular prose.
    if (!list) return;
  }

  const workingLines = text.split("\n");
  const startLineIndex = first > 0 ? text.slice(0, first).split("\n").length - 1 : 0;
  let lineOffset = first;
  let nextStart = start;
  let nextEnd = end;
  const replacement = lines.map((line, relIdx) => {
    const absIdx = startLineIndex + relIdx;
    const remove = deindent ? /^(?:\t| {1,4})/.exec(line)?.[0].length ?? 0 : 0;
    const add = deindent ? "" : indent;
    let updated = add + line.slice(remove);
    const ordered = orderedListLine.exec(updated);
    if (ordered) {
      const targetIndent = ordered[1];
      const nextOrdinal = previousOrdinalAtIndent(workingLines, absIdx, targetIndent) + 1;
      const nextNum = String(nextOrdinal).padStart(ordered[2].length, "0");
      updated = `${targetIndent}${nextNum}${ordered[3]}${ordered[4]}${ordered[5]}`;
      workingLines[absIdx] = updated;
      const delta = updated.length - line.length;
      if (start >= lineOffset) {
        const rel = start - lineOffset;
        nextStart += rel <= remove ? add.length - Math.min(remove, rel) : delta;
      }
      if (end >= lineOffset) {
        const rel = end - lineOffset;
        nextEnd += rel <= remove ? add.length - Math.min(remove, rel) : delta;
      }
      lineOffset += line.length + 1;
      return updated;
    }
    workingLines[absIdx] = updated;
    if (start >= lineOffset) nextStart += add.length - Math.min(remove, start - lineOffset);
    if (end >= lineOffset) nextEnd += add.length - Math.min(remove, end - lineOffset);
    lineOffset += line.length + 1;
    return updated;
  }).join("\n");
  if (replacement === text.slice(first, last)) return;
  return { from: first, to: last, insert: replacement, start: nextStart, end: nextEnd };
}

export function wrapMarkdownSelection(
  selection: Selection,
  prefix: string,
  suffix = prefix,
  placeholder = "",
): PromptEdit {
  const { text, start, end } = selection;
  if (
    start >= prefix.length &&
    text.slice(start - prefix.length, start) === prefix &&
    text.slice(end, end + suffix.length) === suffix
  ) {
    return {
      from: start - prefix.length,
      to: end + suffix.length,
      insert: text.slice(start, end),
      start: start - prefix.length,
      end: end - prefix.length,
    };
  }
  if (
    end - start >= prefix.length + suffix.length &&
    text.slice(start, start + prefix.length) === prefix &&
    text.slice(end - suffix.length, end) === suffix
  ) {
    return {
      from: start,
      to: end,
      insert: text.slice(start + prefix.length, end - suffix.length),
      start,
      end: end - prefix.length - suffix.length,
    };
  }
  if (start === end) {
    const insert = `${prefix}${placeholder}${suffix}`;
    return {
      from: start,
      to: end,
      insert,
      start: start + prefix.length,
      end: start + prefix.length + placeholder.length,
    };
  }
  const selected = text.slice(start, end);
  return {
    from: start,
    to: end,
    insert: `${prefix}${selected}${suffix}`,
    start: start + prefix.length,
    end: start + prefix.length + selected.length,
  };
}

export function wrapMarkdownCodeBlock(selection: Selection): PromptEdit {
  const { text, start, end } = selection;
  const selected = text.slice(start, end);
  const lead = start > 0 && text[start - 1] !== "\n" ? "\n" : "";
  const trail = end < text.length && text[end] !== "\n" ? "\n" : "";
  const open = `${lead}\`\`\`\n`;
  const close = `\n\`\`\`${trail}`;
  const caretStart = start + open.length;
  return {
    from: start,
    to: end,
    insert: `${open}${selected}${close}`,
    start: caretStart,
    end: caretStart + selected.length,
  };
}

/*
 * Portions adapted from T3 Code at 797fc4471c1cffa7e78329e5451d072d374ff737.
 * apps/web/src/composer-code-block.ts, composer-rich-text-doc.ts and composer-undo-grouping.ts
 * Copyright (c) 2026 T3 Tools Inc.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

export const COMPOSER_UNDO_GROUP_DELAY = 1000;
export const COMPOSER_PASTE_META = "composerPaste";
export type ComposerChangeKind = "insert" | "delete" | "other";

export function groupComposerUndo(tr: Transaction, previous: ComposerChangeKind | null): ComposerChangeKind | null {
  if (isHistoryTransaction(tr)) return "other";
  if (!tr.docChanged) return previous;
  const clipboard = ["paste", "cut", "drop"].includes(tr.getMeta("uiEvent")) || tr.getMeta(COMPOSER_PASTE_META);
  const step = tr.steps[0];
  let kind: ComposerChangeKind = "other";
  if (tr.getMeta("composition") != null) kind = "insert";
  else if (!clipboard && tr.steps.length === 1 && step instanceof ReplaceStep) {
    if (step.to === step.from && step.slice.size > 0) kind = "insert";
    else if (step.to > step.from && step.slice.size === 0) kind = "delete";
  }
  if (previous !== null && (kind !== previous || kind === "other")) closeHistory(tr);
  return kind;
}

export function codeBlockSelection(state: EditorState): ResolvedPos | null {
  const { $from, $to } = state.selection;
  return $from.parent.type.name === "codeBlock" && $from.sameParent($to) ? $from : null;
}

function paragraphLines(state: EditorState, lines: string[]): ProseMirrorNode[] {
  const { schema } = state;
  return lines.map((line) => schema.nodes.paragraph.create(null, line ? schema.text(line) : null));
}

export function editCodeBlockOnEnter(view: EditorView): boolean {
  const { state } = view;
  const { selection } = state;
  const $from = codeBlockSelection(state);
  if (!$from) return false;
  const node = $from.parent;
  const text = node.textContent;
  const offset = $from.parentOffset;
  const start = lineStart(text, offset);
  const end = lineEnd(text, offset);
  const line = text.slice(start, end);
  const closing = selection.empty && offset === end && isClosingFence(line, node.attrs.fence);
  const trailing = selection.empty && offset === text.length ? /\n[ \t]*\n[ \t]*$/.exec(text) : null;
  if (closing || trailing) {
    const index = $from.indexAfter(-1);
    const parent = $from.node(-1);
    if (parent.canReplaceWith(index, index, state.schema.nodes.paragraph)) {
      const body = text.slice(0, closing ? Math.max(0, start - 1) : trailing!.index);
      const closed = node.type.create(
        closing ? { ...node.attrs, closingFence: line } : node.attrs,
        body ? state.schema.text(body) : null,
      );
      const rest = closing && end < text.length ? text.slice(end + 1).split("\n") : [];
      const position = $from.before();
      const tr = state.tr.replaceWith(position, $from.after(), [closed, ...paragraphLines(state, ["", ...rest])]);
      tr.setSelection(TextSelection.create(tr.doc, position + closed.nodeSize + 1));
      view.dispatch(tr.scrollIntoView());
      return true;
    }
  }

  // Use only the indentation before the caret, including a caret in leading whitespace.
  const leading = /^[ \t]*/.exec(text.slice(start, offset))![0];
  view.dispatch(state.tr.insertText(`\n${leading}`).scrollIntoView());
  return true;
}

export function convertCodeFenceOnEnter(view: EditorView): boolean {
  const { state } = view;
  const { $from, empty } = state.selection;
  if (!empty || $from.depth !== 1 || $from.parent.type.name !== "paragraph") return false;
  if ($from.parentOffset !== $from.parent.content.size || $from.parent.childCount !== 1) return false;
  if (!$from.parent.firstChild?.isText || $from.parent.firstChild.marks.length) return false;
  const opening = parseOpeningFence($from.parent.textContent);
  if (!opening) return false;
  const start = $from.before();
  const tr = state.tr.replaceWith(start, $from.after(), state.schema.nodes.codeBlock.create(opening));
  tr.setSelection(TextSelection.create(tr.doc, start + 1));
  view.dispatch(tr.scrollIntoView());
  return true;
}

export function unwrapCodeBlockAtStart(view: EditorView): boolean {
  const { state } = view;
  const $from = codeBlockSelection(state);
  if (!$from || !state.selection.empty || $from.parentOffset !== 0) return false;
  const start = $from.before();
  const tr = state.tr.replaceWith(start, $from.after(), paragraphLines(state, $from.parent.textContent.split("\n")));
  tr.setSelection(TextSelection.create(tr.doc, start + 1));
  view.dispatch(tr.scrollIntoView());
  return true;
}

export function indentCodeBlock(view: EditorView, outdent: boolean): boolean {
  const { state } = view;
  const $from = codeBlockSelection(state);
  if (!$from) return false;
  const { selection } = state;
  const indent = "  ";
  if (selection.empty && !outdent) {
    view.dispatch(state.tr.insertText(indent).scrollIntoView());
    return true;
  }

  const text = $from.parent.textContent;
  const from = $from.parentOffset;
  const to = state.selection.$to.parentOffset;
  const start = lineStart(text, from);
  const end = lineEnd(text, Math.max(from, to - 1));
  const tr = state.tr;
  let position = $from.start() + start;
  for (const line of text.slice(start, end).split("\n")) {
    const mapped = tr.mapping.map(position);
    if (outdent) {
      const remove = /^(?: {1,2}|\t)/.exec(line)?.[0].length ?? 0;
      if (remove) tr.delete(mapped, mapped + remove);
    } else if (line) {
      tr.insertText(indent, mapped);
    }
    position += line.length + 1;
  }
  if (tr.docChanged) {
    tr.setSelection(selection.map(tr.doc, tr.mapping));
    view.dispatch(tr.scrollIntoView());
  }
  return true;
}

function inListParagraph($pos: ResolvedPos): boolean {
  return $pos.parent.type.name === "paragraph" && $pos.depth >= 3 && $pos.node(-1).type.name === "listItem";
}

export function inComposerContainer($pos: ResolvedPos): boolean {
  for (let depth = $pos.depth - 1; depth > 0; depth -= 1) {
    const name = $pos.node(depth).type.name;
    if (name === "listItem" || name === "blockquote") return true;
  }
  return false;
}

export function continueComposerList(editor: Editor): boolean {
  const { selection } = editor.state;
  const { $from, $to } = selection;
  if (!inListParagraph($from) || !$from.sameParent($to)) return false;

  const text = $from.parent.textContent;
  const prefix = /^\[[ xX]\](?:[ \t]+|$)/.exec($from.parent.firstChild?.text ?? "")?.[0].length ?? 0;
  const task = prefix > 0 && $from.parentOffset >= prefix;
  if (selection.empty && !text.slice(task ? prefix : 0).trim()) {
    return editor.commands.command(({ commands, tr }) => {
      if (!commands.liftListItem("listItem")) return false;
      const { $from: lifted } = tr.selection;
      if (lifted.parent.content.size > 0) tr.delete(lifted.start(), lifted.end());
      return true;
    });
  }
  if (!editor.can().splitListItem("listItem")) return false;
  return editor.chain().splitListItem("listItem").command(({ tr }) => {
    if (task) tr.insertText("[ ] ");
    return true;
  }).run();
}

export function indentComposerList(editor: Editor): boolean {
  const { $from, $to } = editor.state.selection;
  if (!inListParagraph($from) || !$from.sameParent($to)) return editor.commands.sinkListItem("listItem");
  const list = $from.node(-2);
  const previous = list.maybeChild($from.index(-2) - 1);
  const newList = previous && previous.lastChild?.type !== list.type;
  return editor.commands.command(({ commands, tr }) => {
    if (!commands.sinkListItem("listItem")) return false;
    if (newList) {
      const { $from: nested } = tr.selection;
      tr.setNodeMarkup(nested.before(-2), undefined, {
        ...nested.node(-2).attrs, marker: list.attrs.marker, width: list.attrs.width,
      });
    }
    return true;
  });
}

export function joinComposerListBoundary(view: EditorView, backward: boolean): boolean {
  const { state } = view;
  const { $from, empty } = state.selection;
  if (!empty || !$from.parent.isTextblock || $from.depth === 0) return false;
  if (backward) {
    if ($from.parentOffset !== 0) return false;
    const previous = $from.node(-1).maybeChild($from.index(-1) - 1)?.type.name;
    if (!inListParagraph($from) && previous !== "bulletList" && previous !== "orderedList") return false;
    return joinTextblockBackward(state, view.dispatch);
  }
  if ($from.parentOffset !== $from.parent.content.size) return false;
  const next = PmSelection.findFrom(state.doc.resolve($from.after()), 1, true);
  if (!next) return false;
  if (next.$from.parent.type.name === "codeBlock") return $from.parent.type.name !== "codeBlock";
  return (inListParagraph($from) || inListParagraph(next.$from)) && joinTextblockForward(state, view.dispatch);
}
