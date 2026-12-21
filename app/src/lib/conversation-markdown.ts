import type { Link, Parent, Root, RootContent, Text } from "mdast";
import type { Extension as FromMarkdownExtension, Handle as FromMarkdownHandle } from "mdast-util-from-markdown";
import type {
  Code,
  Construct,
  Effects,
  Event,
  Extension,
  State,
  Token,
  Tokenizer,
} from "micromark-util-types";
import { unified, type Processor } from "unified";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkParse from "remark-parse";

declare module "micromark-util-types" {
  interface TokenTypeMap {
    texMath: "texMath";
    texMathBlock: "texMathBlock";
    texMathChunk: "texMathChunk";
    literalAutolink: "literalAutolink";
    literalAutolinkHttp: "literalAutolinkHttp";
    literalAutolinkWww: "literalAutolinkWww";
  }
}

export type ConversationMarkdownOptions = {
  optimizeForStreaming?: boolean;
};

const bareUrlStop = /[\s\u0000-\u001f\u007f<>\x60"]|(?=[　-〿︐-﹯＀-￯،؛؟۔\u2014\u2018-\u201f\u2026\u00ab\u00bb\u2039\u203a])[\p{P}\p{S}]/u;
const trailingAsciiPunct = ",.!?:*_~'\"";
const linkifySkip = new Set<RootContent["type"]>(["link", "linkReference", "image", "imageReference"]);
const truncateSkip = new Set<RootContent["type"]>(["inlineCode", "inlineMath", "html", "link", "linkReference"]);

function barePrefix(source: string, index: number): { len: number; isWww: boolean } | undefined {
  const ch = source.charCodeAt(index);
  if (ch === 104 || ch === 72) {
    const prefix = source.slice(index, index + 8).toLowerCase();
    if (prefix.startsWith("https://")) return { len: 8, isWww: false };
    if (prefix.startsWith("http://")) return { len: 7, isWww: false };
  } else if (ch === 102 || ch === 70) {
    if (source.slice(index, index + 6).toLowerCase() === "ftp://") return { len: 6, isWww: false };
  } else if (ch === 119 || ch === 87) {
    if (source.slice(index, index + 4).toLowerCase() === "www.") return { len: 4, isWww: true };
  }
  return undefined;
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

function bareUrlEnd(raw: string): number {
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

function isAsciiAlpha(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiDomainChar(code: number): boolean {
  return isAsciiAlpha(code) || (code >= 48 && code <= 57) || code === 46 || code === 95 || code === 45;
}

function isBareUrlHardStop(code: number): boolean {
  return code < 0 || bareUrlStop.test(String.fromCharCode(code));
}

type LabelToken = Token & { _balanced?: boolean };

function insideUnbalancedLabel(events: readonly Event[]): boolean {
  for (let i = events.length - 1; i >= 0; i--) {
    const token = events[i][1] as LabelToken;
    if ((token.type === "labelLink" || token.type === "labelImage") && !token._balanced) {
      return true;
    }
  }
  return false;
}

const tokenizeBareUrl: Tokenizer = function (effects, ok, nok) {
  const self = this;
  let cleanLength = 0;
  let tokenType: "literalAutolinkHttp" | "literalAutolinkWww" = "literalAutolinkHttp";

  function scan(scanEffects: Effects, scanOk: State, scanNok: State): State {
    let raw = "";
    return scanInside;

    function scanInside(code: Code): State | undefined {
      if (code === null || isBareUrlHardStop(code)) {
        const end = bareUrlEnd(raw);
        if (end > 0) {
          cleanLength = end;
          tokenType = /^www\./i.test(raw) ? "literalAutolinkWww" : "literalAutolinkHttp";
          return scanOk(code);
        }
        return scanNok(code);
      }
      raw += String.fromCharCode(code);
      scanEffects.consume(code);
      return scanInside;
    }
  }

  function start(code: Code): State | undefined {
    if (insideUnbalancedLabel(self.events)) return nok(code);
    return effects.check({ tokenize: scan, partial: true }, afterScan, nok)(code);
  }

  function afterScan(code: Code): State | undefined {
    effects.enter("literalAutolink");
    effects.enter(tokenType);
    return consume;
  }

  function consume(code: Code): State | undefined {
    if (cleanLength > 0) {
      cleanLength--;
      effects.consume(code);
      return consume;
    }
    effects.exit(tokenType);
    effects.exit("literalAutolink");
    return ok(code);
  }

  return start;
};

const protocolAutolink: Construct = {
  name: "agentaProtocolAutolink",
  tokenize: tokenizeBareUrl,
  previous(code) {
    return code === null || !isAsciiAlpha(code);
  },
};

const wwwAutolink: Construct = {
  name: "agentaWwwAutolink",
  tokenize: tokenizeBareUrl,
  previous(code) {
    return code === null || !isAsciiDomainChar(code);
  },
};

function stripGfmAutolinkTransforms(
  extensions: ReadonlyArray<FromMarkdownExtension | FromMarkdownExtension[]>,
): void {
  for (const extension of extensions) {
    if (Array.isArray(extension)) {
      stripGfmAutolinkTransforms(extension);
    } else if (extension.enter && "literalAutolink" in extension.enter) {
      delete extension.transforms;
    }
  }
}

// Match TeX before CommonMark consumes the backslash. Standalone \[ fences
// also need a flow construct so a line like "=" cannot become a heading.
function tokenizeTexMath(block: boolean): Tokenizer {
  return function (effects, ok, nok) {
    const type = block ? "texMathBlock" : "texMath";
    const context = this;
    let token: Token;
    const slash = 92, backtick = 96;
    const leftParen = 40, rightParen = 41, leftBracket = 91, rightBracket = 93;
    let closer: number;
    let content = false;
    return start;

    function start(code: Code) {
      token = effects.enter(type);
      effects.enter("texMathChunk");
      effects.consume(code);
      return open;
    }

    function open(code: Code) {
      if (code !== leftBracket && (block || code !== leftParen)) return nok(code); // \( or \[
      closer = code === leftParen ? rightParen : rightBracket;
      effects.consume(code);
      return block ? afterOpen : body;
    }

    function afterOpen(code: Code): State | undefined {
      if (code === 32 || code === -2 || code === -1) {
        effects.consume(code);
        return afterOpen;
      }
      return code !== null && code < 0 ? body(code) : nok(code);
    }

    function body(code: Code): State | undefined {
      if (code === null || code === backtick) return nok(code);
      // Micromark joins paragraph chunks using one leaf token per line break
      // (CR, LF or CRLF). The TeX value comes from the original slice.
      if (code >= -5 && code <= -3) {
        effects.consume(code);
        effects.exit("texMathChunk");
        effects.enter("texMathChunk");
        return body;
      }
      effects.consume(code);
      if (code === slash) return escaped;
      if (code > 32) content = true;
      return body;
    }

    function escaped(code: Code): State | undefined {
      // An unmatched opener must not swallow the next expression.
      if (code === null || code === leftParen || code === leftBracket) return nok(code);
      if (code < 0) return body(code);
      if (code === closer && !content) return nok(code);
      effects.consume(code);
      if (code === closer) {
        effects.exit("texMathChunk");
        effects.exit(type);
        // Keep escaped log tags such as \[INFO\] literal.
        if (!block && closer === rightBracket && /^\\\[[A-Z]{2,}\\\]$/.test(context.sliceSerialize(token))) {
          return nok;
        }
        return block ? afterClose : ok;
      }
      content = true;
      return body;
    }

    function afterClose(code: Code): State | undefined {
      if (code === null || (code >= -5 && code <= -3)) return ok(code);
      // Keep punctuation after a display fence as prose, outside KaTeX.
      if (code !== 32 && code >= 0 && !"。，；：！？、.,;:!?".includes(String.fromCharCode(code))) return nok(code);
      effects.enter("data");
      effects.consume(code);
      effects.exit("data");
      return afterClose;
    }
  };
}

const enterTexMath: FromMarkdownHandle = function (token) {
  const raw = this.sliceSerialize(token);
  const value = raw.slice(2, -2).trim();
  const style = raw[1] === "[" ? "math-display" : "math-inline";
  this.enter({
    type: token.type === "texMathBlock" ? "math" : "inlineMath", value,
    data: {
      hName: "code",
      hProperties: { className: ["language-math", style] },
      hChildren: [{ type: "text", value }],
    },
  }, token);
};

const texMathNodes: FromMarkdownExtension = {
  enter: { texMath: enterTexMath, texMathBlock: enterTexMath },
  exit: { texMath(token) { this.exit(token); }, texMathBlock(token) { this.exit(token); } },
};

function remarkAgenta(this: Processor): void {
  const data = this.data();
  const micromarkExtensions = data.micromarkExtensions || (data.micromarkExtensions = []);
  const fromMarkdownExtensions = data.fromMarkdownExtensions || (data.fromMarkdownExtensions = []);

  // GFM's protocol/www tokenizer consumes CJK punctuation and backticks, and its
  // mdast transform has no source positions. Keep GFM's other syntax and email
  // autolinks, replacing only the URL scanner and the transform.
  for (const extension of micromarkExtensions) {
    if (!extension.text) continue;
    for (const code of Object.keys(extension.text)) {
      const value = extension.text[code];
      const constructs = Array.isArray(value) ? value : value ? [value] : [];
      const filtered = constructs.filter(
        (construct) => construct.name !== "protocolAutolink" && construct.name !== "wwwAutolink",
      );
      if (filtered.length !== constructs.length) extension.text[code] = filtered;
    }
  }
  stripGfmAutolinkTransforms(fromMarkdownExtensions);

  const extension: Extension = {
    flow: { 92: { name: "texMathBlock", tokenize: tokenizeTexMath(true) } },
    text: {
      70: protocolAutolink,
      72: protocolAutolink,
      102: protocolAutolink,
      104: protocolAutolink,
      87: wwwAutolink,
      92: { name: "texMath", tokenize: tokenizeTexMath(false) },
      119: wwwAutolink,
    },
  };
  micromarkExtensions.push(extension);
  fromMarkdownExtensions.push(texMathNodes);
}

function buildLineStarts(source: string): number[] {
  const starts = [0];
  for (let i = 0; i < source.length; i++) {
    if (source[i] === "\n" || (source[i] === "\r" && source[i + 1] !== "\n")) starts.push(i + 1);
  }
  return starts;
}

function positionAt(offset: number, lineStarts: readonly number[]): { line: number; column: number; offset: number } {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  const lineIndex = Math.max(0, hi);
  return { line: lineIndex + 1, column: offset - lineStarts[lineIndex] + 1, offset };
}

function decodeEntity(entity: string): string {
  const numeric = /^&#(x?)([0-9a-f]+);$/i.exec(entity);
  if (numeric) {
    const cp = parseInt(numeric[2], numeric[1] ? 16 : 10);
    return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
  }
  switch (entity) {
    case "&amp;": return "&";
    case "&lt;": return "<";
    case "&gt;": return ">";
    case "&quot;": return '"';
    case "&apos;": return "'";
    case "&nbsp;": return "\u00a0";
    default: return "";
  }
}

function mapRawToValue(raw: string, value: string): number[] {
  const map = new Array<number>(raw.length + 1);
  let r = 0;
  let v = 0;
  while (r < raw.length) {
    map[r] = v;
    if (v >= value.length) {
      r++;
      continue;
    }
    if (raw[r] === "\\" && r + 1 < raw.length && raw[r + 1] === value[v]) {
      r += 2;
      v++;
      continue;
    }
    if (raw[r] === "\r" && raw[r + 1] === "\n" && value[v] === "\n") {
      r += 2;
      v++;
      continue;
    }
    if (raw[r] === "&") {
      const semi = raw.indexOf(";", r + 1);
      if (semi > r && semi - r <= 32) {
        const entity = raw.slice(r, semi + 1);
        const decoded = decodeEntity(entity);
        if (decoded && value.startsWith(decoded, v)) {
          for (let k = r + 1; k <= semi; k++) map[k] = v;
          r = semi + 1;
          v += decoded.length;
          continue;
        }
        if (value[v] !== "&") {
          for (let k = r + 1; k <= semi; k++) map[k] = v;
          r = semi + 1;
          v++;
          continue;
        }
      }
    }
    if (raw[r] === value[v]) {
      r++;
      v++;
      continue;
    }
    r++;
  }
  map[raw.length] = value.length;
  return map;
}

function previousAllowsUrl(prefix: { isWww: boolean }, code: number | null): boolean {
  if (code === null) return true;
  return prefix.isWww ? !isAsciiDomainChar(code) : !isAsciiAlpha(code);
}

function splitTextNode(node: Text, source: string, lineStarts: readonly number[]): RootContent[] {
  const position = node.position;
  const startOffset = position?.start.offset;
  const endOffset = position?.end.offset;
  if (startOffset === undefined || endOffset === undefined) return [node];
  const raw = source.slice(startOffset, endOffset);
  if (!raw || !/[hHfFwW]/.test(raw)) return [node];

  let map: number[] | undefined;
  const replacement: RootContent[] = [];
  let scanFrom = 0;
  let rawCursor = 0;
  let valueCursor = 0;

  while (scanFrom < raw.length) {
    const ch = raw.charCodeAt(scanFrom);
    if (ch !== 104 && ch !== 72 && ch !== 102 && ch !== 70 && ch !== 119 && ch !== 87) {
      scanFrom++;
      continue;
    }
    const prefix = barePrefix(raw, scanFrom);
    if (!prefix) {
      scanFrom++;
      continue;
    }
    const prevCode = scanFrom > 0
      ? raw.charCodeAt(scanFrom - 1)
      : startOffset > 0
        ? source.charCodeAt(startOffset - 1)
        : null;
    if (!previousAllowsUrl(prefix, prevCode)) {
      scanFrom++;
      continue;
    }
    const endLength = bareUrlEnd(raw.slice(scanFrom));
    if (endLength <= 0) {
      scanFrom++;
      continue;
    }

    map ||= mapRawToValue(raw, node.value);
    const urlEnd = scanFrom + endLength;
    const valueStart = map[scanFrom] ?? valueCursor;
    const valueEnd = map[urlEnd] ?? node.value.length;
    if (scanFrom > rawCursor) {
      const prefixValue = node.value.slice(valueCursor, valueStart);
      if (prefixValue) {
        replacement.push({
          type: "text",
          value: prefixValue,
          position: {
            start: positionAt(startOffset + rawCursor, lineStarts),
            end: positionAt(startOffset + scanFrom, lineStarts),
          },
        });
      }
    }

    const label = raw.slice(scanFrom, urlEnd);
    const linkPosition = {
      start: positionAt(startOffset + scanFrom, lineStarts),
      end: positionAt(startOffset + urlEnd, lineStarts),
    };
    const link: Link = {
      type: "link",
      title: null,
      url: prefix.isWww ? "http://" + label : label,
      children: [{ type: "text", value: label, position: linkPosition }],
      position: linkPosition,
    };
    replacement.push(link);
    rawCursor = urlEnd;
    valueCursor = valueEnd;
    scanFrom = urlEnd;
  }

  if (!replacement.length) return [node];
  if (rawCursor < raw.length) {
    const suffix = node.value.slice(valueCursor);
    if (suffix) {
      replacement.push({
        type: "text",
        value: suffix,
        position: {
          start: positionAt(startOffset + rawCursor, lineStarts),
          end: positionAt(endOffset, lineStarts),
        },
      });
    }
  }
  return replacement;
}

function linkifyTextNodes(parent: Parent, source: string, lineStarts: readonly number[]): void {
  for (let i = 0; i < parent.children.length; i++) {
    const child = parent.children[i];
    if (child.type === "text") {
      const replacement = splitTextNode(child, source, lineStarts);
      if (replacement.length !== 1 || replacement[0] !== child) {
        parent.children.splice(i, 1, ...replacement);
        i += replacement.length - 1;
      }
    } else if (!linkifySkip.has(child.type) && "children" in child) {
      linkifyTextNodes(child, source, lineStarts);
    }
  }
}

function trailingInlineContainer(node: RootContent): Parent | undefined {
  switch (node.type) {
    case "paragraph":
    case "heading":
    case "tableCell":
      return node;
    case "blockquote":
    case "list":
    case "listItem":
    case "footnoteDefinition":
    case "table":
    case "tableRow": {
      const last = node.children.at(-1);
      return last ? trailingInlineContainer(last) : undefined;
    }
    default:
      return undefined;
  }
}

function truncateUnclosedInlineCode(
  node: Parent,
  source: string,
  lineStarts: readonly number[],
): boolean {
  for (let i = 0; i < node.children.length; i++) {
    const child = node.children[i];
    if (truncateSkip.has(child.type)) continue;
    if (child.type === "text") {
      const position = child.position;
      const start = position?.start.offset;
      const end = position?.end.offset;
      if (!position || start === undefined || end === undefined) continue;
      const raw = source.slice(start, end);
      for (let j = 0; j < raw.length; j++) {
        if (raw.charCodeAt(j) !== 96) continue;
        let slashes = 0;
        for (let k = j - 1; k >= 0 && raw.charCodeAt(k) === 92; k--) slashes++;
        if (slashes % 2 === 1) continue;
        const map = mapRawToValue(raw, child.value);
        child.value = child.value.slice(0, map[j] ?? child.value.length);
        position.end = positionAt(start + j, lineStarts);
        if (!child.value) {
          node.children.splice(i, 1);
          i--;
        }
        node.children.splice(i + 1);
        return true;
      }
    } else if ("children" in child && truncateUnclosedInlineCode(child, source, lineStarts)) {
      if (i + 1 < node.children.length) node.children.splice(i + 1);
      if (child.children.length === 0) node.children.splice(i, 1);
      return true;
    }
  }
  return false;
}

function suppressUnclosedInlineCode(root: Root, source: string, lineStarts: readonly number[]): void {
  const lastBlock = root.children.at(-1);
  if (!lastBlock) return;
  const container = trailingInlineContainer(lastBlock);
  if (container) truncateUnclosedInlineCode(container, source, lineStarts);
}

const processor = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkMath)
  .use(remarkAgenta)
  .freeze();

export function parseConversationMarkdown(
  text: string,
  options?: ConversationMarkdownOptions,
): Root {
  const root = processor.parse(text);
  const lineStarts = buildLineStarts(text);
  if (options?.optimizeForStreaming) suppressUnclosedInlineCode(root, text, lineStarts);
  linkifyTextNodes(root, text, lineStarts);
  return root;
}
