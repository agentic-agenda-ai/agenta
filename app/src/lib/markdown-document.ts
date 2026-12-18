import type { Root as MarkdownRoot } from "mdast";
import type { Root, Element } from "hast";
import { visit } from "unist-util-visit";
import { unified } from "unified";
import remarkRehype from "remark-rehype";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import rehypeKatex from "rehype-katex";
import { parseConversationMarkdown } from "./conversation-markdown";

const pipeline = unified()
  .use(remarkRehype, { allowDangerousHtml: true, clobberPrefix: "" })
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

function render(root: MarkdownRoot, source: string): MarkdownBlock[] {
  const tree = pipeline.runSync(root);
  // Retain only copyable source ranges, never one full transcript per streamed block.
  const original = new WeakMap<Element, string>();
  visit(tree, "element", el => {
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
  // Only the last top-level node may grow. Keep lists, quotes and fences
  // intact, including blank lines inside them.
  for (const child of root.children) {
    if (child === root.children.at(-1)) {
      const offset = child.position?.start.offset ?? 0;
      resumeAt = start + source.slice(0, offset).lastIndexOf("\n") + 1;
      closed = blocks.length;
    }
    blocks.push(...render({ type: "root", children: [child] }, source));
  }
  return { text, blocks, resumeAt, closed };
}
