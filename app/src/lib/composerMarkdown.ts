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
  | { type: "codeBlock"; attrs?: { language?: string | null }; content?: Array<{ type: "text"; text: string }> }
  | { type: "blockquote"; content: ComposerBlockNode[] }
  | { type: "bulletList"; content: ComposerListItemNode[] }
  | { type: "orderedList"; attrs?: { start?: number }; content: ComposerListItemNode[] };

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

const ORDERED_LINE = /^([ \t]*)(\d{1,9})[.)] (.*)$/;
const BULLET_LINE = /^([ \t]*)([-+*]) (.*)$/;
const FENCE_LINE = /^([ \t]*)(`{3,}|~{3,})(.*)$/;
const BLOCKQUOTE_LINE = /^>(?: ?(.*))$/;

function expandIndent(raw: string): number {
  let width = 0;
  for (const ch of raw) {
    width += ch === "\t" ? 4 : 1;
  }
  return width;
}

function closingFenceIndex(lines: string[], startIndex: number, fence: string): number {
  const ch = fence[0];
  const minLen = fence.length;
  for (let i = startIndex + 1; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (trimmed.length >= minLen && [...trimmed].every((c) => c === ch)) {
      return i;
    }
  }
  return -1;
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
  start?: number;
  rest: string;
};

function matchListLine(line: string): ListMatch | null {
  const ordered = ORDERED_LINE.exec(line);
  if (ordered) {
    return {
      kind: "orderedList",
      indent: expandIndent(ordered[1]),
      start: Number(ordered[2]),
      rest: ordered[3],
    };
  }
  const bullet = BULLET_LINE.exec(line);
  if (bullet) {
    return {
      kind: "bulletList",
      indent: expandIndent(bullet[1]),
      rest: bullet[3],
    };
  }
  return null;
}

function parseListBlock(lines: string[], startIndex: number): {
  node: Extract<ComposerBlockNode, { type: "orderedList" | "bulletList" }>;
  nextIndex: number;
} {
  const first = matchListLine(lines[startIndex])!;
  const items: ComposerListItemNode[] = [];
  let i = startIndex;

  while (i < lines.length) {
    const match = matchListLine(lines[i]);
    if (!match || match.kind !== first.kind || match.indent !== first.indent) break;

    const itemContent: ComposerBlockNode[] = [paragraphFromLine(match.rest)];
    i += 1;

    while (i < lines.length) {
      const nestedMatch = matchListLine(lines[i]);
      if (nestedMatch) {
        if (nestedMatch.indent > first.indent) {
          const child = parseListBlock(lines, i);
          itemContent.push(child.node);
          i = child.nextIndex;
          continue;
        }
        break;
      }

      if (!lines[i].trim()) break;
      const lineIndent = expandIndent(/^([ \t]*)/.exec(lines[i])?.[1] ?? "");
      if (lineIndent >= first.indent + 2 && !FENCE_LINE.test(lines[i])) {
        itemContent.push(paragraphFromLine(lines[i].slice(Math.min(lines[i].length, first.indent + 4))));
        i += 1;
        continue;
      }
      break;
    }

    items.push({ type: "listItem", content: itemContent });
  }

  const node: Extract<ComposerBlockNode, { type: "orderedList" | "bulletList" }> =
    first.kind === "orderedList"
      ? {
          type: "orderedList",
          ...(first.start !== undefined && first.start !== 1 ? { attrs: { start: first.start } } : { attrs: { start: 1 } }),
          content: items,
        }
      : { type: "bulletList", content: items };

  return { node, nextIndex: i };
}

function parseBlocks(lines: string[]): ComposerBlockNode[] {
  const blocks: ComposerBlockNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    const fence = FENCE_LINE.exec(line);
    if (fence && !fence[1]) {
      const close = closingFenceIndex(lines, i, fence[2]);
      if (close > i) {
        const language = fence[3].trim();
        const body = lines.slice(i + 1, close).join("\n");
        blocks.push({
          type: "codeBlock",
          ...(language ? { attrs: { language } } : {}),
          ...(body ? { content: [{ type: "text", text: body }] } : {}),
        });
        i = close + 1;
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
      blocks.push({ type: "blockquote", content: parseBlocks(quoted) });
      continue;
    }

    if (matchListLine(line)) {
      const list = parseListBlock(lines, i);
      blocks.push(list.node);
      i = list.nextIndex;
      continue;
    }

    blocks.push(paragraphFromLine(line));
    i += 1;
  }

  return blocks.length ? blocks : [{ type: "paragraph" }];
}

export function markdownToDoc(markdown: string): ComposerDoc {
  if (!markdown) {
    return { type: "doc", content: [{ type: "paragraph" }] };
  }
  const normalized = markdown.replace(/\r\n?/g, "\n");
  return {
    type: "doc",
    content: parseBlocks(normalized.split("\n")),
  };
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
      anchors.push({ pm: pmPos, md: mdStart + out.length });
      out += text;
      pmPos += text.length;
      anchors.push({ pm: pmPos, md: mdStart + out.length });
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

export function serializeDocWithOffsets(doc: PmLikeNode): {
  markdown: string;
  pmToMd: (pmPos: number) => number;
  mdToPm: (mdOffset: number) => number;
} {
  let md = "";
  const anchors: Anchor[] = [{ pm: 0, md: 0 }];

  const appendBlock = (node: PmLikeNode, nodePmStart: number, listIndent = "") => {
    const typeName = node.type.name;
    const innerStart = nodePmStart + 1;

    if (typeName === "paragraph") {
      anchors.push({ pm: innerStart, md: md.length });
      md += serializeInlineWithOffsets(node, innerStart, md.length, anchors);
      anchors.push({ pm: nodePmStart + node.nodeSize - 1, md: md.length });
      return;
    }

    if (typeName === "codeBlock") {
      const lang = typeof node.attrs?.language === "string" ? node.attrs.language.trim() : "";
      md += "```" + lang + "\n";
      anchors.push({ pm: innerStart, md: md.length });
      const text = nodeChildren(node).map((c) => c.text ?? "").join("");
      md += text;
      anchors.push({ pm: nodePmStart + node.nodeSize - 1, md: md.length });
      if (text && !text.endsWith("\n")) md += "\n";
      md += "```";
      anchors.push({ pm: nodePmStart + node.nodeSize, md: md.length });
      return;
    }

    if (typeName === "blockquote") {
      const innerLines: string[] = [];
      let childPm = innerStart;
      const blocks = nodeChildren(node);
      for (let i = 0; i < blocks.length; i += 1) {
        const sub = serializeStandaloneBlock(blocks[i], childPm, "");
        for (const a of sub.anchors) {
          anchors.push({ pm: a.pm, md: md.length + 2 + a.md });
        }
        innerLines.push(
          sub.text
            .split("\n")
            .map((line) => (line ? `> ${line}` : ">"))
            .join("\n"),
        );
        childPm += blocks[i].nodeSize;
      }
      md += innerLines.join("\n");
      return;
    }

    if (typeName === "bulletList" || typeName === "orderedList") {
      const start = typeName === "orderedList" && typeof node.attrs?.start === "number" ? node.attrs.start : 1;
      const items = nodeChildren(node);
      let itemPm = innerStart;

      for (let idx = 0; idx < items.length; idx += 1) {
        if (idx > 0) md += "\n";
        const item = items[idx];
        const marker = typeName === "orderedList" ? `${start + idx}. ` : "- ";
        const itemInnerStart = itemPm + 1;
        const itemChildren = nodeChildren(item);
        let childPm = itemInnerStart;

        for (let c = 0; c < itemChildren.length; c += 1) {
          const child = itemChildren[c];
          if (c === 0) {
            md += `${listIndent}${marker}`;
            appendBlock(child, childPm, listIndent);
          } else {
            md += "\n";
            if (child.type.name === "bulletList" || child.type.name === "orderedList") {
              appendBlock(child, childPm, `${listIndent}    `);
            } else {
              md += `${listIndent}    `;
              appendBlock(child, childPm, `${listIndent}    `);
            }
          }
          childPm += child.nodeSize;
        }

        itemPm += item.nodeSize;
      }
      return;
    }

    anchors.push({ pm: innerStart, md: md.length });
    md += serializeInlineWithOffsets(node, innerStart, md.length, anchors);
  };

  const serializeStandaloneBlock = (node: PmLikeNode, startPm: number, indent: string) => {
    const localAnchors: Anchor[] = [];
    const savedMd = md;
    const savedAnchorsLen = anchors.length;
    md = "";
    appendBlock(node, startPm, indent);
    const text = md;
    localAnchors.push(...anchors.slice(savedAnchorsLen));
    anchors.length = savedAnchorsLen;
    md = savedMd;
    return { text, anchors: localAnchors };
  };

  const topBlocks = nodeChildren(doc);
  let blockPm = 0;
  for (let i = 0; i < topBlocks.length; i += 1) {
    if (i > 0) md += "\n";
    appendBlock(topBlocks[i], blockPm, "");
    blockPm += topBlocks[i].nodeSize;
  }
  anchors.push({ pm: doc.nodeSize, md: md.length });

  const sorted = [...anchors].sort((a, b) => a.pm - b.pm || a.md - b.md);

  const pmToMd = (pmPos: number): number => {
    if (pmPos <= 0) return 0;
    for (let i = 1; i < sorted.length; i += 1) {
      const prev = sorted[i - 1];
      const curr = sorted[i];
      if (pmPos <= curr.pm) {
        const pmSpan = curr.pm - prev.pm;
        const mdSpan = curr.md - prev.md;
        if (pmSpan > 0 && pmSpan === mdSpan) {
          return prev.md + (pmPos - prev.pm);
        }
        return pmPos === curr.pm ? curr.md : prev.md;
      }
    }
    return md.length;
  };

  const mdToPm = (mdOffset: number): number => {
    if (mdOffset <= 0) return sorted[1]?.pm ?? 1;
    if (mdOffset >= md.length) {
      let endAnchor: Anchor | undefined;
      for (let i = sorted.length - 1; i >= 0; i -= 1) {
        if (sorted[i].md === md.length && sorted[i].pm < doc.nodeSize) {
          endAnchor = sorted[i];
          break;
        }
      }
      return endAnchor ? endAnchor.pm : Math.max(1, doc.nodeSize - 1);
    }
    for (let i = 1; i < sorted.length; i += 1) {
      const prev = sorted[i - 1];
      const curr = sorted[i];
      if (mdOffset <= curr.md) {
        const pmSpan = curr.pm - prev.pm;
        const mdSpan = curr.md - prev.md;
        if (mdSpan > 0 && pmSpan === mdSpan) {
          return prev.pm + (mdOffset - prev.md);
        }
        return curr.pm;
      }
    }
    return Math.max(1, doc.nodeSize - 1);
  };

  return { markdown: md, pmToMd, mdToPm };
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
