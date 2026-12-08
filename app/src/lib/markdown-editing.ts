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
