export type ComposerMark =
  | { type: "bold" }
  | { type: "italic" }
  | { type: "code" }
  | { type: "strike" };

export type ComposerInlineNode =
  | { type: "text"; text: string; marks?: ComposerMark[] }
  | { type: "hardBreak" };

export type ComposerBlockNode =
  | { type: "paragraph"; content?: ComposerInlineNode[] }
  | { type: "heading"; attrs: { level: 1 | 2 | 3 | 4 | 5 | 6 }; content?: ComposerInlineNode[] }
  | { type: "codeBlock"; attrs?: { language?: string; fence?: string; closingFence?: string }; content?: Array<{ type: "text"; text: string }> }
  | { type: "blockquote"; content: ComposerBlockNode[] }
  | { type: "bulletList"; attrs?: { marker: string }; content: ComposerListItemNode[] }
  | { type: "orderedList"; attrs?: { start?: number; marker?: string; width?: number }; content: ComposerListItemNode[] };

export type ComposerListItemNode = {
  type: "listItem";
  content: ComposerBlockNode[];
};

export type ComposerDoc = {
  type: "doc";
  content: ComposerBlockNode[];
};

export interface PmLikeNode {
  type: { name: string };
  text?: string;
  isText?: boolean;
  nodeSize: number;
  attrs?: Record<string, unknown>;
  marks?: ReadonlyArray<{ type: { name: string } }>;
  childCount: number;
  child(index: number): PmLikeNode;
  forEach?(fn: (node: PmLikeNode, offset: number, index: number) => void): void;
}

const LIST_LINE = /^([ \t]*)([-+*]|\d{1,9}[.)])[ \t](.*)$/;
const BLOCKQUOTE_LINE = /^>(?: ?(.*))$/;
const HEADING_LINE = /^(#{1,6})(?:[ \t]+(.*)|[ \t]*)$/;
const MAX_ORDERED_MARKER = 999_999_999;

function matchHeadingLine(line: string): { level: 1 | 2 | 3 | 4 | 5 | 6; rest: string } | null {
  const match = HEADING_LINE.exec(line);
  if (!match) return null;
  return {
    level: match[1].length as 1 | 2 | 3 | 4 | 5 | 6,
    rest: (match[2] ?? "").replace(/[ \t]+#+[ \t]*$/, "").trimEnd(),
  };
}

function expandIndent(raw: string): number {
  let width = 0;
  for (const ch of raw) {
    width += ch === "\t" ? 4 : 1;
  }
  return width;
}

// Adapted from T3 Code composer-rich-text-doc.ts, 797fc4471c1c (MIT notice in markdown-editing.ts).
export function parseOpeningFence(line: string): { fence: string; language: string } | null {
  const match = /^(`{3,}|~{3,})([^\r\n]*)$/.exec(line);
  if (!match || (match[1].startsWith("`") && match[2].includes("`"))) return null;
  return { fence: match[1], language: match[2].trimEnd() };
}

function closingFenceRun(line: string): string | undefined {
  return /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)?.[1];
}

export function isClosingFence(line: string, fence: string): boolean {
  const run = closingFenceRun(line);
  return Boolean(run && run[0] === fence[0] && run.length >= fence.length);
}

export function orderedListMarker(start: number, index: number, width: number): string {
  return String(Math.min(Math.max(0, start + index), MAX_ORDERED_MARKER)).padStart(Math.min(9, width), "0");
}

function mergeMarks(existing: ComposerMark[], added: ComposerMark): ComposerMark[] {
  if (existing.some((m) => m.type === added.type)) return existing;
  return [...existing, added];
}

function pushText(out: ComposerInlineNode[], text: string, marks: ComposerMark[]) {
  if (!text) return;
  const last = out.at(-1);
  const sameMarks =
    last?.type === "text" &&
    (last.marks?.length ?? 0) === marks.length &&
    marks.every((m, idx) => last.marks?.[idx]?.type === m.type);
  if (sameMarks && last?.type === "text") {
    last.text += text;
    return;
  }
  out.push(marks.length ? { type: "text", text, marks } : { type: "text", text });
}

export function parseInlineMarkdown(text: string, activeMarks: ComposerMark[] = []): ComposerInlineNode[] {
  if (!text) return [];
  const out: ComposerInlineNode[] = [];
  let i = 0;
  let plainStart = 0;

  const flushPlain = (end: number) => {
    if (end > plainStart) {
      pushText(out, text.slice(plainStart, end), activeMarks);
    }
  };

  const hasCode = activeMarks.some((m) => m.type === "code");

  while (i < text.length) {
    if (!hasCode && text[i] === "`") {
      const close = text.indexOf("`", i + 1);
      if (close > i + 1) {
        flushPlain(i);
        pushText(out, text.slice(i + 1, close), mergeMarks(activeMarks, { type: "code" }));
        i = close + 1;
        plainStart = i;
        continue;
      }
    }

    if (!hasCode && text[i] === "*" && text[i + 1] === "*") {
      const close = findClosingDelimiter(text, i + 2, "**");
      if (close > i + 2) {
        flushPlain(i);
        const inner = text.slice(i + 2, close);
        out.push(...parseInlineMarkdown(inner, mergeMarks(activeMarks, { type: "bold" })));
        i = close + 2;
        plainStart = i;
        continue;
      }
    }

    if (!hasCode && text[i] === "~" && text[i + 1] === "~") {
      const close = findClosingDelimiter(text, i + 2, "~~");
      if (close > i + 2) {
        flushPlain(i);
        const inner = text.slice(i + 2, close);
        out.push(...parseInlineMarkdown(inner, mergeMarks(activeMarks, { type: "strike" })));
        i = close + 2;
        plainStart = i;
        continue;
      }
    }

    if (!hasCode && text[i] === "*" && text[i + 1] !== "*") {
      const prev = i > 0 ? text[i - 1] : "";
      const next = text[i + 1] ?? "";
      // Avoid matching mid-word multiplication or spacing like "a * b" or "foo*bar".
      if ((!prev || /\s|[(\[{'"“‘]/.test(prev)) && next && !/\s/.test(next)) {
        const close = findSingleStarClose(text, i + 1);
        if (close > i + 1) {
          flushPlain(i);
          const inner = text.slice(i + 1, close);
          out.push(...parseInlineMarkdown(inner, mergeMarks(activeMarks, { type: "italic" })));
          i = close + 1;
          plainStart = i;
          continue;
        }
      }
    }

    i += 1;
  }

  flushPlain(text.length);
  return out;
}

function findClosingDelimiter(text: string, from: number, delim: string): number {
  let idx = from;
  while (idx < text.length) {
    const found = text.indexOf(delim, idx);
    if (found < 0) return -1;
    if (found > from && !/\s/.test(text[found - 1]) && !/\s/.test(text[from])) {
      return found;
    }
    idx = found + delim.length;
  }
  return -1;
}

function findSingleStarClose(text: string, from: number): number {
  for (let i = from; i < text.length; i += 1) {
    if (text[i] === "*" && text[i + 1] !== "*" && text[i - 1] !== "*" && !/\s/.test(text[i - 1])) {
      const after = text[i + 1];
      if (!after || /[\s.,!?;:)\]}>'"”’]/.test(after)) {
        return i;
      }
    }
  }
  return -1;
}

function paragraphFromLine(line: string): ComposerBlockNode {
  const inline = parseInlineMarkdown(line);
  return inline.length ? { type: "paragraph", content: inline } : { type: "paragraph" };
}

type ListMatch = {
  kind: "orderedList" | "bulletList";
  indent: number;
  marker: string;
  start?: number;
  width?: number;
  rest: string;
};

function matchListLine(line: string): ListMatch | null {
  const match = LIST_LINE.exec(line);
  if (!match) return null;
  const [, leading, prefix, rest] = match;
  const indent = expandIndent(leading);
  if (prefix.length === 1) return { kind: "bulletList", indent, marker: prefix, rest };
  const digits = prefix.slice(0, -1);
  return {
    kind: "orderedList",
    indent,
    marker: prefix.slice(-1),
    start: Number(digits),
    width: digits.startsWith("0") ? digits.length : 0,
    rest,
  };
}

function stripIndent(line: string, width: number): string {
  let removed = 0;
  let offset = 0;
  while (removed < width) {
    removed += line[offset] === "\t" ? 4 : 1;
    offset += 1;
  }
  return " ".repeat(removed - width) + line.slice(offset);
}

function parseListBlock(lines: string[], startIndex: number, headings = false): {
  node: Extract<ComposerBlockNode, { type: "orderedList" | "bulletList" }>;
  nextIndex: number;
} {
  const first = matchListLine(lines[startIndex])!;
  const items: ComposerListItemNode[] = [];
  let i = startIndex;

  while (i < lines.length) {
    const match = matchListLine(lines[i]);
    if (!match || match.marker !== first.marker || match.indent !== first.indent) break;

    const itemContent: ComposerBlockNode[] = [paragraphFromLine(match.rest)];
    i += 1;

    const continuationStart = i;
    // Older drafts used four spaces even after ordered markers wider than that.
    const markerWidth = match.kind === "orderedList" ? Math.max(String(match.start).length, match.width ?? 0) + 2 : 2;
    let continuationIndent = first.indent + Math.max(4, markerWidth);
    while (i < lines.length) {
      const lineIndent = expandIndent(/^[ \t]*/.exec(lines[i])![0]);
      if (lineIndent <= first.indent) break;
      if (lineIndent < first.indent + Math.min(4, markerWidth) && !matchListLine(lines[i])) break;
      continuationIndent = Math.min(continuationIndent, lineIndent);
      i += 1;
    }
    if (i > continuationStart) {
      itemContent.push(...parseBlocks(lines.slice(continuationStart, i).map((line) => stripIndent(line, continuationIndent)), headings));
    }

    items.push({ type: "listItem", content: itemContent });
  }

  const node: Extract<ComposerBlockNode, { type: "orderedList" | "bulletList" }> =
    first.kind === "orderedList"
      ? {
          type: "orderedList",
          attrs: { start: first.start, marker: first.marker, width: first.width },
          content: items,
        }
      : { type: "bulletList", attrs: { marker: first.marker }, content: items };

  return { node, nextIndex: i };
}

function parseBlocks(lines: string[], headings = false): ComposerBlockNode[] {
  const blocks: ComposerBlockNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    const opening = parseOpeningFence(line);
    if (opening) {
      let close = i + 1;
      while (close < lines.length && !isClosingFence(lines[close], opening.fence)) close += 1;
      if (close < lines.length) {
        const body = lines.slice(i + 1, close).join("\n");
        blocks.push({
          type: "codeBlock",
          attrs: { ...opening, closingFence: lines[close] },
          ...(body ? { content: [{ type: "text", text: body }] } : {}),
        });
        i = close + 1;
        continue;
      }
    }

    if (headings) {
      const heading = matchHeadingLine(line);
      if (heading) {
        const inline = parseInlineMarkdown(heading.rest);
        blocks.push({
          type: "heading",
          attrs: { level: heading.level },
          ...(inline.length ? { content: inline } : {}),
        });
        i += 1;
        continue;
      }
    }

    if (BLOCKQUOTE_LINE.test(line)) {
      const quoted: string[] = [];
      while (i < lines.length) {
        const q = BLOCKQUOTE_LINE.exec(lines[i]);
        if (!q) break;
        quoted.push(q[1] ?? "");
        i += 1;
      }
      blocks.push({ type: "blockquote", content: parseBlocks(quoted, headings) });
      continue;
    }

    if (matchListLine(line)) {
      const list = parseListBlock(lines, i, headings);
      blocks.push(list.node);
      i = list.nextIndex;
      continue;
    }

    // The first blank line before prose terminates the wrapper in Markdown.
    if (line === "" && lines[i - 1] !== "" && hasProseBoundary(blocks.at(-1)?.type)) {
      let next = i + 1;
      while (lines[next] === "") next += 1;
      const prose = lines[next];
      if (
        prose &&
        !matchListLine(prose) &&
        !BLOCKQUOTE_LINE.test(prose) &&
        !parseOpeningFence(prose) &&
        !(headings && matchHeadingLine(prose))
      ) {
        i += 1;
        continue;
      }
    }
    blocks.push(paragraphFromLine(line));
    i += 1;
  }

  return blocks.length ? blocks : [{ type: "paragraph" }];
}

export function markdownToDoc(markdown: string, blocks = true, marks = true, headings = false): ComposerDoc {
  if (!markdown) {
    return { type: "doc", content: [{ type: "paragraph" }] };
  }
  const normalized = markdown.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const content: ComposerBlockNode[] = blocks ? parseBlocks(lines, headings) : lines.map((line) =>
    marks ? paragraphFromLine(line) : { type: "paragraph", ...(line ? { content: [{ type: "text", text: line }] } : {}) },
  );
  return { type: "doc", content };
}

function hasProseBoundary(type: string | undefined): boolean {
  return type === "bulletList" || type === "orderedList" || type === "blockquote";
}

function nodeChildren(node: PmLikeNode): PmLikeNode[] {
  const result: PmLikeNode[] = [];
  for (let i = 0; i < node.childCount; i += 1) {
    result.push(node.child(i));
  }
  return result;
}

function wrapDelimiterForMark(typeName: string): string {
  switch (typeName) {
    case "bold":
      return "**";
    case "italic":
      return "*";
    case "code":
      return "`";
    case "strike":
      return "~~";
    default:
      return "";
  }
}

type Anchor = { pm: number; md: number };

function textAnchors(text: string, pm: number, md: number, anchors: Anchor[]) {
  anchors.push({ pm, md });
  for (let newline = text.indexOf("\n"); newline >= 0; newline = text.indexOf("\n", newline + 1)) {
    anchors.push({ pm: pm + newline, md: md + newline });
    anchors.push({ pm: pm + newline + 1, md: md + newline + 1 });
  }
  anchors.push({ pm: pm + text.length, md: md + text.length });
}

function serializeInlineWithOffsets(
  parent: PmLikeNode,
  contentStartPm: number,
  mdStart: number,
  anchors: Anchor[],
): string {
  let out = "";
  let pmPos = contentStartPm;
  const children = nodeChildren(parent);

  for (const child of children) {
    if (child.type.name === "hardBreak") {
      anchors.push({ pm: pmPos, md: mdStart + out.length });
      out += "\n";
      pmPos += child.nodeSize;
      anchors.push({ pm: pmPos, md: mdStart + out.length });
      continue;
    }
    if (child.isText || child.type.name === "text") {
      const text = child.text ?? "";
      const delimiters = (child.marks ?? []).map((m) => wrapDelimiterForMark(m.type.name)).filter(Boolean);
      const prefix = delimiters.join("");
      const suffix = [...delimiters].reverse().join("");
      out += prefix;
      textAnchors(text, pmPos, mdStart + out.length, anchors);
      out += text;
      pmPos += text.length;
      out += suffix;
      continue;
    }
    pmPos += child.nodeSize;
  }

  if (children.length === 0) {
    anchors.push({ pm: contentStartPm, md: mdStart });
  }
  return out;
}

function codeFences(node: PmLikeNode, text: string) {
  const stored = node.attrs?.fence;
  const fence = typeof stored === "string" && /^(?:`{3,}|~{3,})$/.test(stored) ? stored : "```";
  let safeLength = fence.length;
  for (const line of text.split("\n")) {
    const run = closingFenceRun(line);
    if (run?.[0] === fence[0]) safeLength = Math.max(safeLength, run.length + 1);
  }
  // A fence-looking line pasted as code must stay inside when the draft is restored.
  const open = fence[0].repeat(safeLength);
  const closingFence = node.attrs?.closingFence;
  const close = typeof closingFence === "string" && isClosingFence(closingFence, open) ? closingFence : open;
  return { open, close };
}

function mapOffset(anchors: Anchor[], axis: keyof Anchor, target: keyof Anchor, offset: number): number {
  if (!anchors.length) return target === "pm" ? 1 : 0;
  let low = 0;
  let high = anchors.length - 1;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (anchors[mid][axis] < offset) low = mid + 1;
    else high = mid;
  }
  const next = anchors[low];
  const prev = anchors[low - 1];
  if (prev && offset < next[axis] && next[axis] - prev[axis] === next[target] - prev[target]) {
    return prev[target] + offset - prev[axis];
  }
  // A generated prefix has no editable positions. Place the caret at the line's content.
  return next[target];
}

export function serializeDocWithOffsets(doc: PmLikeNode): {
  markdown: string;
  pmToMd: (pmPos: number) => number;
  mdToPm: (mdOffset: number) => number;
} {
  let md = "";
  const anchors: Anchor[] = [];

  const appendBlock = (node: PmLikeNode, nodePmStart: number) => {
    const typeName = node.type.name;
    const innerStart = nodePmStart + 1;

    if (typeName === "paragraph") {
      anchors.push({ pm: innerStart, md: md.length });
      md += serializeInlineWithOffsets(node, innerStart, md.length, anchors);
      anchors.push({ pm: nodePmStart + node.nodeSize - 1, md: md.length });
      return;
    }

    if (typeName === "heading") {
      const rawLevel = typeof node.attrs?.level === "number" ? node.attrs.level : 1;
      const level = Math.max(1, Math.min(6, Math.round(rawLevel)));
      const prefix = `${"#".repeat(level)} `;
      md += prefix;
      anchors.push({ pm: innerStart, md: md.length });
      md += serializeInlineWithOffsets(node, innerStart, md.length, anchors);
      anchors.push({ pm: nodePmStart + node.nodeSize - 1, md: md.length });
      return;
    }

    if (typeName === "codeBlock") {
      const lang = typeof node.attrs?.language === "string" ? node.attrs.language.trimEnd() : "";
      const text = nodeChildren(node).map((c) => c.text ?? "").join("");
      const { open, close } = codeFences(node, text);
      md += open + lang + "\n";
      textAnchors(text, innerStart, md.length, anchors);
      md += text;
      // The newline before the close belongs to the fence, including when the body ends in LF.
      md += (text ? "\n" : "") + close;
      return;
    }

    if (typeName === "blockquote") {
      appendPrefixed(() => appendBlocks(node, innerStart), "> ", "> ", true);
      return;
    }

    if (typeName === "bulletList" || typeName === "orderedList") {
      const ordered = typeName === "orderedList";
      const start = typeof node.attrs?.start === "number" ? node.attrs.start : 1;
      const width = typeof node.attrs?.width === "number" ? node.attrs.width : 0;
      const delimiter = typeof node.attrs?.marker === "string" ? node.attrs.marker : ordered ? "." : "-";
      const items = nodeChildren(node);
      let itemPm = innerStart;

      for (let idx = 0; idx < items.length; idx += 1) {
        if (idx > 0) md += "\n";
        const item = items[idx];
        const marker = ordered ? `${orderedListMarker(start, idx, width)}${delimiter} ` : `${delimiter} `;
        const indent = " ".repeat(Math.max(4, marker.length));
        const itemInnerStart = itemPm + 1;
        const itemChildren = nodeChildren(item);
        let childPm = itemInnerStart;

        for (let c = 0; c < itemChildren.length; c += 1) {
          const child = itemChildren[c];
          if (c > 0) md += "\n";
          appendPrefixed(() => appendBlock(child, childPm), c === 0 ? marker : indent, indent);
          childPm += child.nodeSize;
        }

        itemPm += item.nodeSize;
      }
      return;
    }

    anchors.push({ pm: innerStart, md: md.length });
    md += serializeInlineWithOffsets(node, innerStart, md.length, anchors);
  };

  function appendPrefixed(write: () => void, first: string, next: string, trimEmpty = false) {
    const start = md.length;
    let anchor = anchors.length;
    write();
    let lineEnd = start - 1;
    let added = 0;
    const lines = md.slice(start).split("\n").map((line, index) => {
      const prefix = index === 0 ? first : next;
      const actual = trimEmpty && !line ? prefix.trimEnd() : prefix;
      added += actual.length;
      lineEnd += line.length + 1;
      while (anchor < anchors.length && anchors[anchor].md <= lineEnd) {
        anchors[anchor].md += added;
        anchor += 1;
      }
      return actual + line;
    });
    md = md.slice(0, start) + lines.join("\n");
  }

  function appendBlocks(parent: PmLikeNode, startPm: number) {
    let pm = startPm;
    const blocks = nodeChildren(parent);
    for (let i = 0; i < blocks.length; i += 1) {
      if (i > 0) md += "\n";
      if (hasProseBoundary(blocks[i - 1]?.type.name) && blocks[i].type.name === "paragraph") {
        // Blank-looking trailing input should still serialize as a single line after the wrapper.
        let next = i;
        while (blocks[next]?.type.name === "paragraph" && blocks[next].childCount === 0) next += 1;
        if (blocks[next]?.type.name === "paragraph") md += "\n";
      }
      appendBlock(blocks[i], pm);
      pm += blocks[i].nodeSize;
    }
  }

  appendBlocks(doc, 0);
  return {
    markdown: md,
    pmToMd: (pos) => mapOffset(anchors, "pm", "md", pos),
    mdToPm: (offset) => mapOffset(anchors, "md", "pm", offset),
  };
}

// Adapted from T3 Code composer-rich-text-doc.ts: map offsets past inserted block separators.
export function serializedMarkdownOffset(source: string, serialized: string, offset: number): number {
  if (source === serialized) return offset;
  const normalized = source.replace(/\r\n?/g, "\n");
  const target = source.slice(0, offset).replace(/\r\n?/g, "\n").length;
  let sourceIndex = 0;
  let mapped = target;
  for (let index = 0; index < serialized.length; index += 1) {
    if (normalized[sourceIndex] === serialized[index]) {
      if (sourceIndex === target) mapped = index;
      sourceIndex += 1;
    } else if (serialized[index] !== "\n") {
      return target;
    }
  }
  return sourceIndex === normalized.length && target === normalized.length ? serialized.length : mapped;
}

function jsonToPmLike(node: ComposerDoc | ComposerBlockNode | ComposerListItemNode | ComposerInlineNode): PmLikeNode {
  if (node.type === "text") {
    const len = node.text.length;
    return {
      type: { name: "text" },
      text: node.text,
      isText: true,
      nodeSize: len,
      marks: (node.marks ?? []).map((m) => ({ type: { name: m.type } })),
      childCount: 0,
      child: () => {
        throw new Error("text has no children");
      },
    };
  }
  if (node.type === "hardBreak") {
    return {
      type: { name: "hardBreak" },
      nodeSize: 1,
      childCount: 0,
      child: () => {
        throw new Error("hardBreak has no children");
      },
    };
  }
  const rawChildren = "content" in node && Array.isArray(node.content) ? node.content.map(jsonToPmLike) : [];
  const innerSize = rawChildren.reduce((sum, c) => sum + c.nodeSize, 0);
  const nodeSize = node.type === "doc" ? innerSize : innerSize + 2;
  return {
    type: { name: node.type },
    attrs: "attrs" in node ? (node.attrs as Record<string, unknown>) : undefined,
    nodeSize,
    childCount: rawChildren.length,
    child: (idx: number) => rawChildren[idx],
  };
}

export function docToMarkdown(doc: ComposerDoc | PmLikeNode): string {
  const pmLike = "nodeSize" in doc ? doc : jsonToPmLike(doc);
  return serializeDocWithOffsets(pmLike).markdown;
}
