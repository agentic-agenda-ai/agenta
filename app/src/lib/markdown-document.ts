import type { Root as MarkdownRoot } from "mdast";
import type { Root, Element } from "hast";
import { visit } from "unist-util-visit";
import { unified } from "unified";
import remarkRehype from "remark-rehype";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import rehypeKatex from "rehype-katex";
import { parseConversationMarkdown } from "./conversation-markdown";

const displayMarker = /\$\$|\\\[|\\begin\{/;
const structuralTags = new Set(["ol", "ul", "li", "table", "thead", "tbody", "tr", "blockquote", "section", "details"]);
const inlineTags = new Set(["a", "code", "del", "em", "img", "input", "strong", "sub", "sup"]);

function isInline(node: Element["children"][number] | undefined) {
  return node?.type === "element" && inlineTags.has(node.tagName);
}

function stripLayoutBreaks(el: Element) {
  if (!structuralTags.has(el.tagName)) return;
  // Keep authored separators between inline tags, including task checkbox labels.
  el.children = el.children.filter((child, i, nodes) =>
    child.type !== "text" || /[^\t\n\r ]/.test(child.value) ||
    (isInline(nodes[i - 1]) && isInline(nodes[i + 1])));
}

const pipeline = unified()
  .use(remarkRehype, { allowDangerousHtml: true, clobberPrefix: "" })
  // rehypeRaw merges the separator before a nested list into the preceding text.
  .use(() => (tree: Root) => {
    visit(tree, "element", stripLayoutBreaks);
    // Keep synthetic separators out of the punctuation after a display.
    // rehypeRaw otherwise merges them into its text only on full replay.
    tree.children = tree.children.filter((node, i, nodes) =>
      node.type !== "text" || node.value !== "\n" || node.position ||
      (nodes[i - 1]?.type !== "text" && nodes[i + 1]?.type !== "text"));
  })
  .use(rehypeRaw)
  .use(rehypeSanitize, {
    ...defaultSchema,
    clobberPrefix: "", // The renderer namespaces generated IDs and never copies raw IDs.
    tagNames: "a blockquote br code del details em h1 h2 h3 h4 h5 h6 hr img input li ol p pre section strong sub summary sup table tbody td th thead tr ul".split(" "),
    strip: ["script", "iframe", "object", "embed", "style", "template", "svg", "math", "form"],
    protocols: {
      ...defaultSchema.protocols,
      href: ["http", "https", "file", "sandbox", "mailto"],
      src: ["https", "file", "sandbox"],
    },
    attributes: {
      a: [...(defaultSchema.attributes?.a ?? []), "id", "title"],
      code: [["className", /^language-./, "math-inline", "math-display"]],
      img: ["src", "alt", "title", "width", "height"],
      input: ["checked"], details: ["open"], ol: ["start"], li: ["id"],
      td: ["align"], th: ["align"], section: ["dataFootnotes"],
    },
  })
  .use(rehypeKatex, { trust: false, maxSize: 20, maxExpand: 500, strict: "ignore" })
  .freeze();

export type MarkdownBlock = { node: Root["children"][number]; original: WeakMap<Element, string> };
export type DocumentRender = { text: string; blocks: MarkdownBlock[]; resumeAt: number; closed: number };

export function fenceInfo(raw: string) {
  const [, fence, language, meta = ""] = /^(`{3,}|~{3,})[ \t]*([^\s]*)([^\r\n]*)/.exec(raw) ?? [];
  const last = raw.trimEnd().split(/\r\n?|\n/).at(-1)?.replace(/^[\s>]+/, "") ?? "";
  const closed = !fence || (last.length >= fence.length && last.split("").every(c => c === fence[0]) && /[\r\n]/.test(raw));
  const attr = /(?:^|\s)(?:title|file(?:name)?)=(?:"([^"]+)"|'([^']+)'|([^\s"']+))/i.exec(meta);
  const title = attr?.[1] ?? attr?.[2] ?? attr?.[3] ??
    meta.split(/\s+/).find((token) => /^[\w@./-]+\.[A-Za-z0-9]+$/.test(token));
  return { language, title, closed };
}

function render(root: MarkdownRoot, source: string): MarkdownBlock[] {
  // Markdown accepts an unfinished code fence. Only send a complete math
  // fence to KaTeX, so streaming and interrupted replies keep readable code.
  visit(root, "code", node => {
    if (node.lang === "math" && node.position &&
        !fenceInfo(source.slice(node.position.start.offset, node.position.end.offset)).closed) {
      node.lang = null;
    }
  });
  const tree = pipeline.runSync(root);
  // Retain only copyable source ranges, never one full transcript per streamed block.
  const original = new WeakMap<Element, string>();
  const hasHtml = source.includes("<");
  visit(tree, "element", el => {
    // Raw HTML containers such as <details> only exist after rehypeRaw.
    if (hasHtml) stripLayoutBreaks(el);
    if (el.position && (el.tagName === "pre" || el.tagName === "table")) {
      original.set(el, source.slice(el.position.start.offset, el.position.end.offset));
    }
  });
  return tree.children
    .filter(node => node.type !== "text" || node.value.trim())
    .map(node => ({ node, original }));
}

// A reference definition can retroactively change earlier blocks. Raw HTML
// can span multiple Markdown blocks too. Keep those documents together.
export function compileDocument(text: string, streaming: boolean, previous?: DocumentRender): DocumentRender {
  const global = /(?:^|\n)\s*(?:>\s*)*\[.+?\]:|<\/?[a-z]/i.test(text);
  const resume = !global && previous && text.startsWith(previous.text) ? previous : undefined;
  const start = resume?.resumeAt ?? 0;
  const source = text.slice(start);
  const root = parseConversationMarkdown(source, { optimizeForStreaming: streaming });
  if (global || !streaming) return { text, blocks: render(root, source), closed: 0, resumeAt: 0 };

  const blocks = resume?.blocks.slice(0, resume.closed) ?? [];
  let resumeAt = start;
  let closed = blocks.length;
  // Like T3's markdownStreamBlocks, don't seal across a possible display.
  // Only unresolved markers in prose can still join blocks. Finished math,
  // links and code retain their cached prefix even in a long response.
  let pending: MarkdownRoot["children"][number] | undefined;
  if (displayMarker.test(source)) {
    for (const child of root.children) {
      visit(child, "text", node => {
        if (node.position && displayMarker.test(source.slice(node.position.start.offset, node.position.end.offset))) {
          pending = child;
        }
      });
      if (pending) break;
    }
  }
  const last = root.children.at(-1);
  const previousBlock = root.children.at(-2);
  // Trailing punctuation and a display fence share a line. Reparse both.
  const tail = previousBlock?.type === "math" && previousBlock.position?.end.line === last?.position?.start.line
    ? previousBlock : last;
  for (const child of root.children) {
    if (child === (pending || tail)) {
      const offset = child.position?.start.offset ?? 0;
      const prefix = source.slice(0, offset);
      resumeAt = start + Math.max(prefix.lastIndexOf("\n"), prefix.lastIndexOf("\r")) + 1;
      closed = blocks.length;
    }
    blocks.push(...render({ type: "root", children: [child] }, source));
  }
  return { text, blocks, resumeAt, closed };
}
