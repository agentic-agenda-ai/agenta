import { parser, RuleType, type MarkdownToJSX } from "markdown-to-jsx/react";

type MarkdownParserOptions = Parameters<typeof parser>[1];

const bareUrlStop =
  /[\s\u0000-\u001f\u007f<>`"]|(?=[　-〿︐-﹯＀-￯،؛؟۔\u2014\u2018-\u201f\u2026\u00ab\u00bb\u2039\u203a])[\p{P}\p{S}]/u;
const trailingAsciiPunct = ",.!?:*_~'\"";
const markdownToJsxTrailingPunct = ",!?)~*]_.:\u003a";
const asciiPunctuation = /^[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/;
const tableDelimiterRow = /^\|?[ \t]*:?-{1,}:?[ \t]*(?:\|[ \t]*:?-{1,}:?[ \t]*)*\|?[ \t]*$/;
const angleAutolink =
  /^<(?:[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*|[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)>/;
const linkLabelEscapables = /[\\`*_{}[\]~=|<>&#]/g;
const refDefLinePattern = /^[ \t]{0,3}(?:>[ \t]?)*\[(?!\^)(?:[^\]\\]|\\.)+\]:(.*)$/;
const listMarkerPattern = /^([ \t]*)([-*+]|\d{1,9}[.)])([ \t]+|$)/;

interface SourceLine {
  start: number;
  contentEnd: number;
  nextStart: number;
  quoteDepth: number;
  indent: number;
  afterQuoteStart: number;
  isBlank: boolean;
}

function barePrefix(source: string, index: number): { len: number; isWww: boolean } | undefined {
  const ch = source.charCodeAt(index);
  if (ch === 104) {
    if (source.startsWith("https://", index)) return { len: 8, isWww: false };
    if (source.startsWith("http://", index)) return { len: 7, isWww: false };
  } else if (ch === 102 && source.startsWith("ftp://", index)) {
    return { len: 6, isWww: false };
  } else if (ch === 119 && source.startsWith("www.", index)) {
    return { len: 4, isWww: true };
  }
}

function hasInvalidAuthority(raw: string, prefixLen: number, end: number, isWww: boolean): boolean {
  const authStart = isWww ? 0 : prefixLen;
  let authEnd = end;
  for (let i = authStart; i < end; i++) {
    const ch = raw[i];
    if (ch === "/" || ch === "?" || ch === "#") {
      authEnd = i;
      break;
    }
  }
  const authority = raw.slice(authStart, authEnd);
  if (!authority) return true;
  if (isWww) {
    const firstDot = authority.indexOf(".", 4);
    if (firstDot <= 4 || authority.endsWith(".")) return true;
  }
  return authority.split(".").slice(-2).some((label) => label.includes("_"));
}

/**
 * Computes the end offset of a bare URL (`https://`, `http://`, `ftp://`, or `www.`)
 * stopping before whitespace, backticks, quotes, and CJK/fullwidth punctuation while
 * preserving valid IRIs and balanced parentheses/brackets.
 */
export function bareUrlEnd(raw: string): number {
  const prefix = barePrefix(raw, 0);
  if (!prefix) return 0;
  const { len: prefixLen, isWww } = prefix;

  const rest = raw.slice(prefixLen);
  const stopMatch = bareUrlStop.exec(rest);
  const cut = stopMatch ? prefixLen + stopMatch.index : raw.length;

  let parens = 0;
  let brackets = 0;
  for (let i = prefixLen; i < cut; i++) {
    const ch = raw[i];
    if (ch === "(") parens++;
    else if (ch === ")") parens--;
    else if (ch === "[") brackets++;
    else if (ch === "]") brackets--;
  }

  let end = cut;
  while (end > prefixLen) {
    const ch = raw[end - 1];
    if (ch === ")" && parens < 0) {
      parens++;
      end--;
    } else if (ch === "]" && brackets < 0) {
      brackets++;
      end--;
    } else if (ch === ";") {
      const entity = /&[A-Za-z0-9]+;$/.exec(raw.slice(prefixLen, end));
      end = entity ? prefixLen + entity.index : end - 1;
    } else if (trailingAsciiPunct.includes(ch)) {
      end--;
    } else {
      break;
    }
  }

  if (end <= prefixLen || hasInvalidAuthority(raw, prefixLen, end, isWww)) return 0;
  return end;
}

function hasMarkdownToJsxDomainUnderscore(raw: string, start: number, end: number, limit: number): boolean {
  let lastDot = -1;
  let lastUnderscore = -1;
  let resultAtLimit = -1;
  for (let i = start; i < end; i++) {
    if (i === limit) resultAtLimit = lastUnderscore;
    const code = raw.charCodeAt(i);
    if (code === 46) {
      if (lastUnderscore < lastDot) lastUnderscore = -1;
      lastDot = i;
    } else if (code === 95) {
      lastUnderscore = i;
    }
  }
  const underscorePos = limit >= end ? lastUnderscore : resultAtLimit;
  return underscorePos >= start;
}

function isAsciiAlnum(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

/**
 * Mirrors `markdown-to-jsx`'s bare autolink scanner so we only rewrite URLs
 * where `markdown-to-jsx` would consume more characters than `bareUrlEnd`.
 */
function markdownToJsxBareUrlEnd(raw: string): number {
  const prefix = barePrefix(raw, 0);
  if (!prefix) return 0;
  const { len: prefixLen, isWww } = prefix;

  let parenDelta = 0;
  let bracketDelta = 0;
  let lastDot = -1;
  let firstSlash = -1;
  let lastSlash = -1;
  let spanEnd = prefixLen;

  while (spanEnd < raw.length) {
    const code = raw.charCodeAt(spanEnd);
    if (code === 32 || code === 9 || code === 10 || code === 13 || code === 60 || code === 62) break;
    if (code === 92 && spanEnd + 1 < raw.length && raw.charCodeAt(spanEnd + 1) === 93) break;
    if (code === 40) parenDelta--;
    else if (code === 41) parenDelta++;
    else if (code === 91) bracketDelta--;
    else if (code === 93) bracketDelta++;
    else if (code === 46) lastDot = spanEnd;
    else if (code === 47) {
      if (firstSlash < 0) firstSlash = spanEnd;
      lastSlash = spanEnd;
    }
    spanEnd++;
  }

  if (isWww && lastDot < prefixLen) return 0;
  if (lastSlash >= prefixLen && hasMarkdownToJsxDomainUnderscore(raw, prefixLen, firstSlash, firstSlash)) {
    return 0;
  }

  const trimmedParens: number[] = [];
  const trimmedBrackets: number[] = [];
  let trimmedEnd = spanEnd;
  while (trimmedEnd > prefixLen) {
    const ch = raw[trimmedEnd - 1];
    if (markdownToJsxTrailingPunct.includes(ch)) {
      if (ch === ")") trimmedParens.push(trimmedEnd - 1);
      else if (ch === "]") trimmedBrackets.push(trimmedEnd - 1);
      trimmedEnd--;
    } else if (ch === ";") {
      let entityStart = trimmedEnd - 2;
      while (entityStart > 0 && isAsciiAlnum(raw.charCodeAt(entityStart))) entityStart--;
      trimmedEnd = entityStart >= 0 && raw.charCodeAt(entityStart) === 38 ? entityStart : trimmedEnd - 1;
    } else {
      break;
    }
  }

  const excessParens = parenDelta > 0 ? parenDelta : 0;
  const excessBrackets = bracketDelta > 0 ? bracketDelta : 0;
  const parenRestore = excessParens < trimmedParens.length ? trimmedParens[excessParens] : -1;
  const bracketRestore = excessBrackets < trimmedBrackets.length ? trimmedBrackets[excessBrackets] : -1;
  const restoreAt = Math.max(parenRestore, bracketRestore);
  const linkEnd = restoreAt >= 0 ? restoreAt + 1 : trimmedEnd;

  if (lastSlash < prefixLen) {
    if (linkEnd <= prefixLen) return 0;
    const effectiveLimit = parenRestore > bracketRestore
      ? findDomainUnderscoreAtDelimiter(raw, prefixLen, spanEnd, trimmedEnd, 41, trimmedParens.length - 1 - excessParens)
      : bracketRestore >= 0
        ? findDomainUnderscoreAtDelimiter(raw, prefixLen, spanEnd, trimmedEnd, 93, trimmedBrackets.length - 1 - excessBrackets)
        : hasMarkdownToJsxDomainUnderscore(raw, prefixLen, spanEnd, trimmedEnd);
    if (effectiveLimit) return 0;
  }

  return linkEnd;
}

function findDomainUnderscoreAtDelimiter(
  raw: string,
  start: number,
  end: number,
  limit: number,
  delimiterCode: number,
  delimiterIdx: number,
): boolean {
  const underscores: number[] = [];
  let lastDot = -1;
  let lastUnderscore = -1;
  for (let i = start; i < end; i++) {
    const code = raw.charCodeAt(i);
    if (code === 46) {
      if (lastUnderscore < lastDot) lastUnderscore = -1;
      lastDot = i;
    } else if (code === 95) {
      lastUnderscore = i;
    } else if (code === delimiterCode && i >= limit) {
      underscores.push(lastUnderscore);
    }
  }
  const pos = underscores[delimiterIdx] ?? -1;
  return pos >= start;
}

function isOvergreedyBareLinkNode(node: MarkdownToJSX.LinkNode): boolean {
  if (node.title !== undefined || typeof node.target !== "string" || node.children.length !== 1) {
    return false;
  }
  const child = node.children[0];
  if (child.type !== RuleType.text) return false;
  const raw = child.text;
  const matchesTarget =
    ((raw.startsWith("https://") || raw.startsWith("http://") || raw.startsWith("ftp://")) && node.target === raw) ||
    (raw.startsWith("www.") && node.target === `http://${raw}`);
  return matchesTarget && bareUrlEnd(raw) < raw.length;
}

function hasOvergreedyBareAutolink(nodes: readonly MarkdownToJSX.ASTNode[]): boolean {
  for (const node of nodes) {
    if (node.type === RuleType.link) {
      if (isOvergreedyBareLinkNode(node) || hasOvergreedyBareAutolink(node.children)) return true;
    } else if (node.type === RuleType.orderedList || node.type === RuleType.unorderedList) {
      for (const item of node.items) {
        if (hasOvergreedyBareAutolink(item)) return true;
      }
    } else if (node.type === RuleType.table) {
      for (const row of [node.header, ...node.cells]) {
        for (const cell of row) {
          if (hasOvergreedyBareAutolink(cell)) return true;
        }
      }
    } else if ("children" in node && Array.isArray(node.children)) {
      if (hasOvergreedyBareAutolink(node.children)) return true;
    }
  }
  return false;
}

function measureIndent(text: string, start: number, end: number): { cols: number; pos: number } {
  let cols = 0;
  let pos = start;
  while (pos < end) {
    const ch = text.charCodeAt(pos);
    if (ch === 32) {
      cols++;
      pos++;
    } else if (ch === 9) {
      cols += 4 - (cols % 4);
      pos++;
    } else {
      break;
    }
  }
  return { cols, pos };
}

function parseLinePrefixes(source: string, start: number, contentEnd: number): Omit<SourceLine, "start" | "contentEnd" | "nextStart"> {
  let pos = start;
  let quoteDepth = 0;
  while (pos < contentEnd) {
    const { cols, pos: nonSpace } = measureIndent(source, pos, contentEnd);
    if (cols <= 3 && nonSpace < contentEnd && source.charCodeAt(nonSpace) === 62) {
      quoteDepth++;
      pos = nonSpace + 1;
      if (pos < contentEnd && (source.charCodeAt(pos) === 32 || source.charCodeAt(pos) === 9)) pos++;
    } else {
      break;
    }
  }
  const afterQuoteStart = pos;
  const { cols: indent, pos: firstNonSpace } = measureIndent(source, afterQuoteStart, contentEnd);
  return {
    quoteDepth,
    indent,
    afterQuoteStart,
    isBlank: firstNonSpace >= contentEnd,
  };
}

function splitLines(source: string): SourceLine[] {
  const lines: SourceLine[] = [];
  let start = 0;
  while (start < source.length) {
    let contentEnd = start;
    while (contentEnd < source.length) {
      const code = source.charCodeAt(contentEnd);
      if (code === 10 || code === 13) break;
      contentEnd++;
    }
    let nextStart = contentEnd;
    if (nextStart < source.length) {
      if (source.charCodeAt(nextStart) === 13 && source.charCodeAt(nextStart + 1) === 10) nextStart += 2;
      else nextStart += 1;
    }
    lines.push({
      start,
      contentEnd,
      nextStart,
      ...parseLinePrefixes(source, start, contentEnd),
    });
    start = nextStart;
  }
  return lines;
}

function parseFenceOpener(text: string): { char: "`" | "~"; len: number } | undefined {
  if (text.length < 3) return;
  const ch = text[0];
  if (ch !== "`" && ch !== "~") return;
  let len = 0;
  while (len < text.length && text[len] === ch) len++;
  if (len < 3) return;
  const info = text.slice(len);
  if (ch === "`" && info.includes("`")) return;
  return { char: ch, len };
}

function isFenceCloser(text: string, char: "`" | "~", minLen: number): boolean {
  let len = 0;
  while (len < text.length && text[len] === char) len++;
  if (len < minLen) return false;
  for (let i = len; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch !== 32 && ch !== 9) return false;
  }
  return true;
}

function classifyLines(source: string) {
  const lines = splitLines(source);
  const count = lines.length;
  const isCodeLine = new Array<boolean>(count).fill(false);
  const isRefDefLine = new Array<boolean>(count).fill(false);
  const isTableLine = new Array<boolean>(count).fill(false);

  let fence: { char: "`" | "~"; len: number; quoteDepth: number } | null = null;
  let afterBlankOrStart = true;
  let inIndentedCode = false;
  let listContentIndent = 0;

  for (let idx = 0; idx < count; idx++) {
    const line = lines[idx];
    const lineText = source.slice(line.start, line.contentEnd);
    const body = source.slice(line.afterQuoteStart, line.contentEnd);

    if (fence) {
      if (line.quoteDepth >= fence.quoteDepth) {
        const fenceBody = source.slice(line.afterQuoteStart, line.contentEnd);
        const { cols, pos } = measureIndent(fenceBody, 0, fenceBody.length);
        if (cols <= listContentIndent + 3 && isFenceCloser(fenceBody.slice(pos), fence.char, fence.len)) {
          isCodeLine[idx] = true;
          fence = null;
          afterBlankOrStart = false;
          continue;
        }
        isCodeLine[idx] = true;
        continue;
      }
      fence = null;
      listContentIndent = 0;
    }

    if (line.isBlank) {
      afterBlankOrStart = true;
      continue;
    }

    if (afterBlankOrStart && line.indent < listContentIndent) {
      const markerCheck = listMarkerPattern.exec(body);
      if (!markerCheck) listContentIndent = 0;
    }

    if (line.indent >= listContentIndent + 4 && (afterBlankOrStart || inIndentedCode)) {
      isCodeLine[idx] = true;
      inIndentedCode = true;
      afterBlankOrStart = false;
      continue;
    }
    inIndentedCode = false;

    const { pos: trimmedStart } = measureIndent(body, 0, body.length);
    const trimmed = body.slice(trimmedStart);
    if (line.indent < listContentIndent + 4) {
      const opener = parseFenceOpener(trimmed);
      if (opener) {
        isCodeLine[idx] = true;
        fence = { ...opener, quoteDepth: line.quoteDepth };
        afterBlankOrStart = false;
        continue;
      }
    }

    const marker = line.indent < listContentIndent + 4 ? listMarkerPattern.exec(body) : null;
    if (marker) {
      const markerTokenEnd = marker[1].length + marker[2].length;
      const markerEndCol = line.indent + marker[2].length;
      let afterSpacesCol = markerEndCol;
      for (let i = 0; i < marker[3].length; i++) {
        afterSpacesCol += marker[3].charCodeAt(i) === 9 ? 4 - (afterSpacesCol % 4) : 1;
      }
      const spaceCols = afterSpacesCol - markerEndCol;
      const contentStep = spaceCols === 0 || spaceCols >= 5 ? 1 : spaceCols;
      listContentIndent = markerEndCol + contentStep;
      const itemBodyStart = markerTokenEnd + (spaceCols >= 5 ? 1 : marker[3].length);
      const itemBody = body.slice(itemBodyStart);
      const itemTrimmed = itemBody.trimStart();
      const itemOpener = parseFenceOpener(itemTrimmed);
      if (itemOpener && itemBody.length - itemTrimmed.length < 4) {
        isCodeLine[idx] = true;
        fence = { ...itemOpener, quoteDepth: line.quoteDepth };
        afterBlankOrStart = false;
        continue;
      }
    }

    const refMatch = refDefLinePattern.exec(lineText);
    if (refMatch) {
      isRefDefLine[idx] = true;
      if (refMatch[1].trim() === "" && idx + 1 < count && !lines[idx + 1].isBlank) {
        isRefDefLine[idx + 1] = true;
        idx++;
      }
      afterBlankOrStart = false;
      continue;
    }

    afterBlankOrStart = false;
  }

  for (let idx = 1; idx < count; idx++) {
    if (isCodeLine[idx] || isRefDefLine[idx] || lines[idx].isBlank) continue;
    const body = source.slice(lines[idx].afterQuoteStart, lines[idx].contentEnd);
    if (!body.includes("|") || !tableDelimiterRow.test(body)) continue;
    const prev = idx - 1;
    if (isCodeLine[prev] || isRefDefLine[prev] || lines[prev].isBlank) continue;
    const prevBody = source.slice(lines[prev].afterQuoteStart, lines[prev].contentEnd);
    if (!prevBody.includes("|")) continue;
    isTableLine[prev] = true;
    isTableLine[idx] = true;
    for (let row = idx + 1; row < count; row++) {
      if (isCodeLine[row] || isRefDefLine[row] || lines[row].isBlank) break;
      const rowBody = source.slice(lines[row].afterQuoteStart, lines[row].contentEnd);
      if (!rowBody.includes("|")) break;
      isTableLine[row] = true;
    }
  }

  return { lines, isCodeLine, isRefDefLine, isTableLine };
}

function normalizeRefLabel(label: string): string {
  return label.replace(/\s+/g, " ").trim().replace(/\u1E9E/g, "ss").toLowerCase();
}

function findLineIndex(lines: readonly SourceLine[], offset: number): number {
  let lo = 0;
  let hi = lines.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const line = lines[mid];
    if (offset < line.start) hi = mid - 1;
    else if (offset >= line.nextStart) lo = mid + 1;
    else return mid;
  }
  return Math.max(0, lines.length - 1);
}

function findParagraphEnd(
  lines: readonly SourceLine[],
  isCodeLine: readonly boolean[],
  isRefDefLine: readonly boolean[],
  startLineIdx: number,
  totalLength: number,
): number {
  for (let idx = startLineIdx; idx < lines.length; idx++) {
    if (lines[idx].isBlank || isCodeLine[idx] || isRefDefLine[idx]) {
      return lines[idx].start;
    }
  }
  return totalLength;
}

function findClosingBackticks(source: string, start: number, ticks: number, limit: number): number {
  let pos = start;
  while (pos < limit) {
    if (source.charCodeAt(pos) === 96) {
      let run = 0;
      while (pos + run < limit && source.charCodeAt(pos + run) === 96) run++;
      if (run === ticks) return pos + run;
      pos += run;
    } else {
      pos++;
    }
  }
  return -1;
}

function skipInlineWhitespace(source: string, pos: number, limit: number): number {
  let p = pos;
  let sawNewline = false;
  while (p < limit) {
    const code = source.charCodeAt(p);
    if (code === 32 || code === 9) {
      p++;
    } else if (!sawNewline && (code === 10 || code === 13)) {
      sawNewline = true;
      p += code === 13 && source.charCodeAt(p + 1) === 10 ? 2 : 1;
    } else {
      break;
    }
  }
  return p;
}

function scanLinkTitle(source: string, start: number, limit: number): number {
  const open = source[start];
  const close = open === "(" ? ")" : open;
  let pos = start + 1;
  while (pos < limit) {
    const ch = source[pos];
    if (ch === "\\" && pos + 1 < limit && asciiPunctuation.test(source[pos + 1])) {
      pos += 2;
      continue;
    }
    if (ch === close) return pos + 1;
    if (open === "(" && ch === "(") return -1;
    pos++;
  }
  return -1;
}

function scanInlineLinkTail(source: string, openParen: number, limit: number): number {
  let pos = skipInlineWhitespace(source, openParen + 1, limit);
  if (pos >= limit) return -1;

  let hadDestination = false;
  if (source[pos] === "<") {
    pos++;
    while (pos < limit) {
      const ch = source[pos];
      if (ch === "\r" || ch === "\n" || ch === "<") return -1;
      if (ch === "\\" && pos + 1 < limit && asciiPunctuation.test(source[pos + 1])) {
        pos += 2;
        continue;
      }
      if (ch === ">") {
        pos++;
        hadDestination = true;
        break;
      }
      pos++;
    }
    if (!hadDestination) return -1;
  } else {
    const destStart = pos;
    let parenDepth = 0;
    while (pos < limit) {
      const code = source.charCodeAt(pos);
      if (code === 92 && pos + 1 < limit && asciiPunctuation.test(source[pos + 1])) {
        pos += 2;
        continue;
      }
      if (code <= 32 || code === 127) break;
      if (code === 40) {
        parenDepth++;
        if (parenDepth > 32) return -1;
      } else if (code === 41) {
        if (parenDepth === 0) break;
        parenDepth--;
      }
      pos++;
    }
    if (parenDepth !== 0) return -1;
    hadDestination = pos > destStart;
  }

  const afterDest = skipInlineWhitespace(source, pos, limit);
  if (afterDest < limit && source[afterDest] === ")") return afterDest + 1;
  if (!hadDestination || afterDest === pos || afterDest >= limit) return -1;

  const opener = source[afterDest];
  if (opener !== '"' && opener !== "'" && opener !== "(") return -1;
  const afterTitle = scanLinkTitle(source, afterDest, limit);
  if (afterTitle < 0) return -1;

  const endParen = skipInlineWhitespace(source, afterTitle, limit);
  return endParen < limit && source[endParen] === ")" ? endParen + 1 : -1;
}

function matchExplicitLinkOrImage(
  source: string,
  start: number,
  limit: number,
  refs?: Record<string, { target: string; title: string | undefined }>,
): number {
  const bracketStart = source[start] === "!" ? start + 1 : start;
  if (source[bracketStart] !== "[") return -1;

  let depth = 1;
  let pos = bracketStart + 1;
  let closeBracket = -1;
  while (pos < limit) {
    const ch = source[pos];
    if (ch === "\\" && pos + 1 < limit && asciiPunctuation.test(source[pos + 1])) {
      pos += 2;
      continue;
    }
    if (ch === "`") {
      let ticks = 0;
      while (pos + ticks < limit && source.charCodeAt(pos + ticks) === 96) ticks++;
      const closed = findClosingBackticks(source, pos + ticks, ticks, limit);
      pos = closed > 0 ? closed : pos + ticks;
      continue;
    }
    if (ch === "<") {
      const autolink = angleAutolink.exec(source.slice(pos, limit));
      if (autolink) {
        pos += autolink[0].length;
        continue;
      }
    }
    if (ch === "[") {
      depth++;
      if (depth > 32) return -1;
    } else if (ch === "]") {
      depth--;
      if (depth === 0) {
        closeBracket = pos;
        break;
      }
    }
    pos++;
  }
  if (closeBracket < 0) return -1;

  const nextPos = closeBracket + 1;
  if (nextPos < limit && source[nextPos] === "(") {
    const inlineEnd = scanInlineLinkTail(source, nextPos, limit);
    if (inlineEnd > 0) return inlineEnd;
  }

  if (nextPos < limit && source[nextPos] === "[") {
    let refEnd = nextPos + 1;
    while (refEnd < limit) {
      const ch = source[refEnd];
      if (ch === "\\" && refEnd + 1 < limit && asciiPunctuation.test(source[refEnd + 1])) {
        refEnd += 2;
        continue;
      }
      if (ch === "[") break;
      if (ch === "]") {
        const rawRef = source.slice(nextPos + 1, refEnd);
        const key = normalizeRefLabel(rawRef.trim() ? rawRef : source.slice(bracketStart + 1, closeBracket));
        if (key && !key.startsWith("^") && refs && Object.prototype.hasOwnProperty.call(refs, key)) {
          return refEnd + 1;
        }
        break;
      }
      refEnd++;
    }
  }

  const shortcutKey = normalizeRefLabel(source.slice(bracketStart + 1, closeBracket));
  if (shortcutKey && !shortcutKey.startsWith("^") && refs && Object.prototype.hasOwnProperty.call(refs, shortcutKey)) {
    return closeBracket + 1;
  }
  return -1;
}

function scanBareSpanEnd(source: string, start: number, lineEnd: number, tableLine: boolean): number {
  let pos = start;
  while (pos < lineEnd) {
    const code = source.charCodeAt(pos);
    if (code === 32 || code === 9 || code === 10 || code === 13 || code === 60 || code === 62) break;
    if (code === 92 && pos + 1 < lineEnd && source.charCodeAt(pos + 1) === 93) break;
    if (tableLine && code === 124 && trailingBackslashes(source.slice(start, pos)) % 2 === 0) break;
    pos++;
  }
  return pos;
}

function trailingBackslashes(text: string): number {
  let count = 0;
  for (let i = text.length - 1; i >= 0 && text.charCodeAt(i) === 92; i--) count++;
  return count;
}

function escapeLinkLabel(label: string): string {
  return label.replace(linkLabelEscapables, "\\$&");
}

function escapeBrokenBareTrigger(prefix: string): string {
  return prefix === "www." ? "www\\." : `${prefix.slice(0, -3)}\\://`;
}

/**
 * Wraps over-greedy bare URLs in standard Markdown link syntax (`<url>` or `[escaped](<http://url>)`)
 * outside code blocks, inline code spans, explicit links, and reference definitions.
 */
export function delimitBareUrls(
  source: string,
  refs?: Record<string, { target: string; title: string | undefined }>,
  streaming = false,
): string {
  const { lines, isCodeLine, isRefDefLine, isTableLine } = classifyLines(source);
  if (!lines.length) return source;

  let out = "";
  let pos = 0;
  while (pos < source.length) {
    const lineIdx = findLineIndex(lines, pos);
    const line = lines[lineIdx];

    if (isCodeLine[lineIdx] || isRefDefLine[lineIdx] || line.isBlank) {
      out += source.slice(pos, line.nextStart);
      pos = line.nextStart;
      continue;
    }

    const ch = source[pos];
    if (ch === "\\" && pos + 1 < line.contentEnd && asciiPunctuation.test(source[pos + 1])) {
      out += source.slice(pos, pos + 2);
      pos += 2;
      continue;
    }

    if (ch === "`") {
      let ticks = 0;
      while (pos + ticks < line.contentEnd && source.charCodeAt(pos + ticks) === 96) ticks++;
      const paragraphEnd = findParagraphEnd(lines, isCodeLine, isRefDefLine, lineIdx, source.length);
      const closed = findClosingBackticks(source, pos + ticks, ticks, paragraphEnd);
      if (closed > 0) {
        out += source.slice(pos, closed);
        pos = closed;
      } else if (streaming && paragraphEnd === source.length) {
        out += source.slice(pos);
        break;
      } else {
        out += source.slice(pos, pos + ticks);
        pos += ticks;
      }
      continue;
    }

    if (ch === "<") {
      const autolink = angleAutolink.exec(source.slice(pos, line.contentEnd));
      if (autolink) {
        out += autolink[0];
        pos += autolink[0].length;
        continue;
      }
    }

    if (ch === "[" || (ch === "!" && source[pos + 1] === "[")) {
      const paragraphEnd = findParagraphEnd(lines, isCodeLine, isRefDefLine, lineIdx, source.length);
      const linkEnd = matchExplicitLinkOrImage(source, pos, paragraphEnd, refs);
      if (linkEnd > 0) {
        out += source.slice(pos, linkEnd);
        pos = linkEnd;
        continue;
      }
    }

    const prefix = barePrefix(source, pos);
    if (prefix && (pos === 0 || source[pos - 1] !== "<")) {
      const spanEnd = scanBareSpanEnd(source, pos, line.contentEnd, isTableLine[lineIdx]);
      const rawSpan = source.slice(pos, spanEnd);
      const cleanEnd = bareUrlEnd(rawSpan);
      const aoEnd = markdownToJsxBareUrlEnd(rawSpan);

      if (aoEnd === 0 || cleanEnd >= aoEnd) {
        const step = Math.max(cleanEnd, prefix.len);
        out += source.slice(pos, pos + step);
        pos += step;
        continue;
      }

      if (cleanEnd === 0) {
        out += escapeBrokenBareTrigger(rawSpan.slice(0, prefix.len));
        pos += prefix.len;
        continue;
      }

      const url = rawSpan.slice(0, cleanEnd);
      if (trailingBackslashes(out) % 2 === 1) out += "\\";
      if (prefix.isWww) {
        if (out.endsWith("!") && trailingBackslashes(out.slice(0, -1)) % 2 === 0) {
          out = `${out.slice(0, -1)}\\!`;
        }
        out += `[${escapeLinkLabel(url)}](<http://${url}>)`;
      } else {
        out += `<${url}>`;
      }
      pos += cleanEnd;
      continue;
    }

    out += ch;
    pos++;
  }

  return out;
}

export function parseConversationMarkdown(
  source: string,
  options?: MarkdownParserOptions,
): MarkdownToJSX.ASTNode[] {
  const ast = parser(source, options);
  if (options?.disableAutoLink || !hasOvergreedyBareAutolink(ast)) return ast;
  const refs = ast[0]?.type === RuleType.refCollection ? ast[0].refs : undefined;
  const rewritten = delimitBareUrls(source, refs, Boolean(options?.optimizeForStreaming));
  return rewritten === source ? ast : parser(rewritten, options);
}
