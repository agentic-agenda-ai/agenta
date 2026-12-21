// Behavior adapted from T3 Code (MIT, docs/licenses/t3code.txt) at 4b2f05abc3b7ba6f5d3e291af7f7707ff2dfe73a.
// apps/web/src/components/ChatMarkdown.tsx, chat/MarkdownCodeBlock*.ts*, and hooks/useCopyToClipboard.ts.
import { DocumentSession, MarkdownImage, type MarkdownDocumentContext } from "./MarkdownImage";
export type { MarkdownDocumentContext } from "./MarkdownImage";
import { createContext, createElement } from "react";
import { jsx, jsxs } from "react/jsx-runtime";
import { toJsxRuntime } from "hast-util-to-jsx-runtime";
import type { Element, RootContent } from "hast";
import { toString as plain } from "hast-util-to-string";
import { visit } from "unist-util-visit";
import { compileDocument, type DocumentRender, type MarkdownBlock } from "../lib/markdown-document";
import "katex/dist/katex.min.css";
import { CheckIcon, CopyIcon, WrapTextIcon } from "lucide-react";
import { Fragment, lazy, memo, Suspense, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { conversationFileTarget, externalConversationUrl, inlineCodeConversationUrl, proseConversationFiles, type KnownArtifactMatcher } from "../lib/conversation-links";

import { t } from "../lib/i18n";
import { interfaceLanguage } from "../lib/preferences";
import { skillMentionRanges } from "../lib/skillMentions";
import { ConversationSkillLink, type SkillLinks } from "./ConversationSkillLink";
import "./markdown.css";

const HighlightedCode = lazy(() => import("./MarkdownCodeTokens"));
const Mermaid = lazy(() => import("./MarkdownMermaid"));
type OpenFile = (path: string) => void;

export const KnownArtifactsContext = createContext<KnownArtifactMatcher | undefined>(undefined);

async function copyToClipboard(value: string) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    // A browser preview can refuse access to the async clipboard.
  }

  const active = document.activeElement;
  const selection = window.getSelection();
  const anchor = selection?.anchorNode;
  const focus = selection?.focusNode;
  const anchorOffset = selection?.anchorOffset ?? 0;
  const focusOffset = selection?.focusOffset ?? 0;
  const input = document.createElement("textarea");
  input.value = value;
  input.readOnly = true;
  input.tabIndex = -1;
  input.setAttribute("aria-hidden", "true");
  input.className = "md-clipboard-fallback";
  input.addEventListener("copy", (event) => {
    if (!event.clipboardData) return;
    event.clipboardData.setData("text/plain", value);
    event.preventDefault();
  });
  document.body.append(input);
  try {
    input.focus({ preventScroll: true });
    input.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    input.remove();
    if (active instanceof HTMLElement) active.focus({ preventScroll: true });
    if (anchor?.isConnected && focus?.isConnected) {
      selection?.setBaseAndExtent(anchor, anchorOffset, focus, focusOffset);
    }
  }
}

export function CopyButton({ value, label, caption }: { value: string; label: string; caption?: string }) {
  const [feedback, setFeedback] = useState<{ value: string; copied: boolean }>();
  const request = useRef(0);
  const reset = useRef<number | undefined>(undefined);
  useEffect(() => () => {
    request.current++;
    window.clearTimeout(reset.current);
  }, []);

  async function copy() {
    const current = ++request.current;
    window.clearTimeout(reset.current);
    setFeedback(undefined);
    const copied = await copyToClipboard(value);
    if (current !== request.current) return;
    setFeedback({ value, copied });
    reset.current = window.setTimeout(() => setFeedback(undefined), 1200);
  }

  const result = feedback?.value === value ? t(feedback.copied ? "已复制" : "复制失败") : undefined;
  return (
    <>
      <button type="button" onClick={() => void copy()} aria-label={label} data-tooltip={label}>
        {result && feedback?.copied
          ? <CheckIcon className="size-3" aria-hidden="true" />
          : <CopyIcon className="size-3" aria-hidden="true" />}
        <span>{result ?? caption ?? t("复制")}</span>
      </button>
      <span className="sr-only" role="status">{result}</span>
    </>
  );
}

function FileLink({ target, open, children }: { target: string; open: OpenFile; children: ReactNode }) {
  // Chromium lays out buttons as atomic inline blocks even with display:inline,
  // which breaks ordered-list wrapping around long paths.
  return <span role="button" tabIndex={0} className="conversation-file-link chat-markdown-file-link"
    data-tooltip={target} onClick={() => open(target)}
    onKeyDown={(event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      open(target);
    }}>{children}</span>;
}

function fenceInfo(raw: string) {
  const [, fence, language, meta = ""] = /^(`{3,}|~{3,})[ \t]*([^\s]*)([^\r\n]*)/.exec(raw) ?? [];
  const last = raw.trimEnd().split(/\r?\n/).at(-1)?.replace(/^[\s>]+/, "") ?? "";
  const closed = !fence || (last.length >= fence.length && last.split("").every(c => c === fence[0]) && /[\r\n]/.test(raw));
  const attr = /(?:^|\s)(?:title|file(?:name)?)=(?:"([^"]+)"|'([^']+)'|([^\s"']+))/i.exec(meta);
  const title = attr?.[1] ?? attr?.[2] ?? attr?.[3] ??
    meta.split(/\s+/).find((token) => /^[\w@./-]+\.[A-Za-z0-9]+$/.test(token));
  return { language, title, closed };
}

const CodeBlock = memo(function CodeBlock({
  code, language, title, pending, onOpenFile, english,
}: {
  code: string;
  language?: string;
  title?: string;
  pending: boolean;
  onOpenFile?: OpenFile;
  english: boolean;
}) {
  const [wrapped, setWrapped] = useState(false);
  const file = title && onOpenFile && !pending ? conversationFileTarget(title, true) : undefined;
  const wrapLabel = english ? "Wrap lines" : "代码换行";
  return (
    <div className="md-code chat-markdown-codeblock" data-language={language || undefined}
      data-code-streaming={pending ? "" : undefined} data-wrapped={wrapped ? "" : undefined}>
      <header className="md-code-head chat-markdown-codeblock-header">
        <span className="md-code-caption" dir="auto" data-thread-find-ignore={title ? undefined : "true"}>
          {file && onOpenFile ? <FileLink target={file} open={onOpenFile}>{title}</FileLink>
            : title || language || (english ? "Code" : "代码")}
        </span>
        <div className="md-actions" data-thread-find-ignore="true">
          <button type="button" aria-label={wrapLabel} data-tooltip={wrapLabel} aria-pressed={wrapped}
            onClick={() => setWrapped((value) => !value)}>
            <WrapTextIcon className="size-3" aria-hidden="true" />
          </button>
          <CopyButton value={code} label={english ? "Copy code" : "复制代码"} />
        </div>
      </header>
      <pre dir="ltr">
        <code>
          {!pending && language && code.length <= 50_000 ? (
            <Suspense fallback={code}>
              <HighlightedCode code={code} language={language} />
            </Suspense>
          ) : (
            code
          )}
        </code>
      </pre>
    </div>
  );
});

const alertLabels: Partial<Record<string, readonly [string, string]>> = {
  NOTE: ["Note", "说明"],
  TIP: ["Tip", "提示"],
  IMPORTANT: ["Important", "重要"],
  WARNING: ["Warning", "警告"],
  CAUTION: ["Caution", "注意"],
};

// GitHub-style fragments from chat/markdownFragments.ts preserve non-Latin headings.
function headingSlug(text: string) {
  return text.trim().toLowerCase()
    .replace(/[^\p{Alphabetic}\p{M}\p{Nd}\p{Pc}\p{Join_Control} -]/gu, "")
    .replace(/ /g, "-").normalize("NFC");
}

function fragmentSlug(fragment: string) {
  try {
    return decodeURIComponent(fragment).normalize("NFC");
  } catch {
    return fragment;
  }
}

function FragmentLink({ id, target, children, label }: {
  id?: string;
  target: string;
  children: ReactNode;
  label?: string;
}) {
  return (
    <a id={id} href={`#${encodeURIComponent(target)}`} aria-label={label}
      onAuxClick={(event) => event.preventDefault()}
      onClick={(event) => {
        event.preventDefault();
        const destination = document.getElementById(target);
        destination?.scrollIntoView({ block: "nearest" });
        destination?.focus({ preventScroll: true });
      }}>
      {children}
    </a>
  );
}

type BlockContent = (node: Element) => ReactNode;

function renderMarkdown(
  blocks: MarkdownBlock[], scope: string, doc: MarkdownDocumentContext,
  stream?: string, skillLinks?: SkillLinks, renderBlockContent?: BlockContent,
) {
  const onOpenFile = doc.onOpenFile;
  function linkedFile(target: string | undefined, label: ReactNode) {
    if (!target) return label;
    // conversationFileTarget keeps file URLs encoded for the desktop bridge.
    // The skill catalog indexes native paths, without optional source positions.
    const file = target.replace(/:\d+(?::\d+)?$/, "");
    const name = skillLinks?.byPath.get(file.startsWith("file://") ? decodeURIComponent(file.slice(7)) : file);
    if (name && skillLinks) return <ConversationSkillLink links={skillLinks} name={name}>{label}</ConversationSkillLink>;
    return onOpenFile ? <FileLink target={target} open={onOpenFile}>{label}</FileLink> : label;
  }
  const english = interfaceLanguage() === "en";
  const headings = new Map<Element, string>();
  const slugs = new Set<string>();
  const headingId = (slug: string) => `${scope}-heading-${slug}`;
  const refs = new Map<string, string>();
  const counts = new Map<string, number>();
  for (const { node } of blocks) {
    visit(node, "element", el => {
      if (/^h[1-6]$/.test(el.tagName)) {
        const base = headingSlug(plain(el));
        let slug = base, i = 0;
        while (slugs.has(slug)) slug = base + "-" + ++i;
        slugs.add(slug);
        headings.set(el, headingId(slug));
      }
      if (el.properties.dataFootnoteRef != null) {
        const target = String(el.properties.href).slice(1);
        const id = scope + "-note-" + plain(el);
        const count = (counts.get(id) ?? 0) + 1;
        counts.set(id, count);
        refs.set(target, id);
        refs.set(String(el.properties.id), id + "-ref-" + count);
      }
    });
  }

  function render(node: RootContent, key: number, source: MarkdownBlock["original"], linked = false): ReactNode {
    if (node.type === "text") {
      const value = node.value;
      if ((!onOpenFile && !skillLinks) || linked) return value;
      const files = onOpenFile || (skillLinks?.byPath.size && value.includes("SKILL.md"))
        ? proseConversationFiles(value) : [];
      const skills = skillLinks ? skillMentionRanges(value, skillLinks.names) : [];
      if (!files.length && !skills.length) return value;
      const tokens = [...files, ...skills.map(({ name, from, to }) => ({
        index: from, label: value.slice(from, to), name,
      }))].sort((a, b) => a.index - b.index);
      let offset = 0;
      const parts: ReactNode[] = [];
      for (const token of tokens) {
        const { index, label } = token;
        if (index < offset) continue;
        // A streamed word can still grow into a different path or line number.
        if (index + label.length === value.length && stream?.endsWith(label)) continue;
        parts.push(value.slice(offset, index),
          "target" in token ? <Fragment key={index}>{linkedFile(token.target, label)}</Fragment>
            : <ConversationSkillLink key={index} name={token.name} links={skillLinks!} />);
        offset = index + label.length;
      }
      return <Fragment key={key}>{parts}{value.slice(offset)}</Fragment>;
    }
    if (node.type !== "element") return null;
    const { tagName: tag, properties: props } = node;
    const raw = source.get(node) ?? "";
    if (renderBlockContent && !linked && (tag === "p" || (tag === "li" && !props.id))) {
      const content = renderBlockContent(node);
      if (content != null) return createElement(tag, { key, dir: "auto" }, content);
    }
    const children = () => node.children.map((child, i) => render(child, i, source, linked || tag === "a"));
    if (headings.has(node)) return createElement(tag, { key, id: headings.get(node), dir: "auto", tabIndex: -1 }, children());
    switch (tag) {
      case "pre": {
        const { language, title, closed } = fenceInfo(raw);
        const code = plain(node).replace(/\n$/, "");
        const pending = !!stream && !closed && stream.trimEnd().endsWith(raw.trimEnd());
        const fallback = <CodeBlock key={key} {...{ code, language, title, pending, onOpenFile, english }} />;
        return language === "mermaid" && !pending
          ? <Suspense key={key} fallback={fallback}><Mermaid code={code} fallback={fallback} /></Suspense> : fallback;
      }
      case "code": {
        const value = plain(node);
        const code = <code dir="ltr">{value}</code>;
        const href = !linked && inlineCodeConversationUrl(value);
        if (href) return <a key={key} href={href} target="_blank" rel="noreferrer noopener" className="md-inline-code-link">{code}</a>;
        if (linked) return <Fragment key={key}>{code}</Fragment>;
        const target = doc.knownArtifacts?.matches(value) ?? conversationFileTarget(value);
        return <Fragment key={key}>{linkedFile(target, code)}</Fragment>;
      }
      case "img": return <MarkdownImage key={key} doc={doc} linked={linked}
        src={String(props.src ?? "")} alt={String(props.alt ?? "")} title={props.title?.toString()}
        width={Number(props.width) || undefined} height={Number(props.height) || undefined} />;
      case "a": {
        const target = String(props.href ?? "");
        const slug = target.startsWith("#") ? fragmentSlug(target.slice(1)) : "";
        const note = refs.get(slug);
        if (note && props.dataFootnoteRef != null) return <FragmentLink key={key} id={refs.get(String(props.id))}
          target={note} label={english ? "Footnote " + plain(node) : "脚注 " + plain(node)}>{plain(node)}</FragmentLink>;
        if (note && props.dataFootnoteBackref != null) {
          const n = note.split("-").at(-1);
          return <span key={key} className="md-backlinks" data-thread-find-ignore="true"><FragmentLink
            target={note} label={english ? "Back to reference " + n : "返回引用 " + n}>↩</FragmentLink></span>;
        }
        if (slug && slugs.has(slug)) return <FragmentLink key={key} target={headingId(slug)}>{children()}</FragmentLink>;
        const href = externalConversationUrl(target);
        if (href) return <a key={key} data-tooltip={props.title?.toString()} href={href} target="_blank" rel="noreferrer noopener">{children()}</a>;
        return <Fragment key={key}>{linkedFile(conversationFileTarget(target, true), children())}</Fragment>;
      }
      case "section": return <section key={key} className="md-footnotes" aria-label={english ? "Footnotes" : "脚注"}>
        {node.children.map((child, i) => child.type === "element" && child.tagName === "ol" && render(child, i, source))}
      </section>;
      case "sup": return <sup key={key} className="md-note-ref" data-thread-find-ignore="true">{children()}</sup>;
      case "li": {
        const id = refs.get(String(props.id));
        if (!id) return <li key={key}>{children()}</li>;
        // Move the backlinks out of the last paragraph so search/copy sees only the note.
        const backlinks: Element[] = [];
        const content = node.children.map((child, i) => {
          if (child.type !== "element" || child.tagName !== "p") return render(child, i, source);
          const index = child.children.findIndex(c => c.type === "element" && c.properties.dataFootnoteBackref != null);
          if (index < 0) return render(child, i, source);
          const body = child.children.slice(0, index);
          const last = body.at(-1);
          if (last?.type === "text") body[body.length-1] = {...last, value: last.value.trimEnd()};
          for (const c of child.children.slice(index)) if (c.type === "element") backlinks.push(c);
          return render({...child, children: body}, i, source);
        });
        return <li key={key} id={id} tabIndex={-1}>{content}{backlinks.map((a, i) => render(a, i, source))}</li>;
      }
      case "input": return <input key={key} className="md-task" type="checkbox" checked={!!props.checked} disabled data-thread-find-ignore="true"/>;
      case "blockquote": {
        const p = node.children.find(c => c.type === "element" && c.tagName === "p");
        const first = p?.type === "element" && p.children[0];
        const marker = first && first.type === "text" && /^\[!([A-Z]+)\](?:\n|$)/.exec(first.value);
        if (!marker || !first || first.type !== "text" || !p || p.type !== "element") return <blockquote key={key} dir="auto">{children()}</blockquote>;
        const label = alertLabels[marker[1]];
        const body = render({...node, tagName: "div", children: node.children.map(c => c === p
          ? {...p, children: [{...first, value: first.value.slice(marker[0].length)}, ...p.children.slice(1)]} : c)}, 0, source);
        return label ? <aside key={key} className="md-alert" role="note" data-alert={marker[1].toLowerCase()} dir="auto">
          <header data-thread-find-ignore="true">{label[english ? 0 : 1]}</header>{body}</aside>
          : <blockquote key={key}><p>{marker[0].trim()}</p>{body}</blockquote>;
      }
      case "table":
        return <div key={key} className="md-table chat-markdown-table-container">
          <div className="md-table-scroll" dir="auto"><table>{children()}</table></div>
          <div className="md-actions md-table-actions" data-thread-find-ignore="true">
            <CopyButton value={copyTable(node, raw)} label={english ? "Copy table as Markdown" : "复制表格为 Markdown"} caption="Markdown" />
          </div>
        </div>;
      case "th": case "td": return createElement(tag, {key, scope: tag === "th" ? "col" : undefined, align: props.align}, children());
      case "details": return <details key={key} open={!!props.open}>{children()}</details>;
      case "br": case "hr": return createElement(tag, {key});
      case "ol": return <ol key={key} start={Number(props.start) || undefined} dir="auto">{children()}</ol>;
      case "span": // Only trusted KaTeX output can introduce spans after sanitizing.
        return <Fragment key={key}>{toJsxRuntime(node, { jsx, jsxs, Fragment })}</Fragment>;
      default: return createElement(tag, { key, dir: ["ul", "p"].includes(tag) ? "auto" : undefined }, children());
    }
  }
  return blocks.map(({ node, original }, i) => render(node, i, original));
}

function copyTable(table: Element, raw: string) {
  const start = table.position?.start.offset ?? 0;
  const edits: [number, number, string][] = [];
  visit(table, "element", el => {
    if (el.tagName !== "a" || !el.position) return;
    const a = el.position.start.offset! - start, b = el.position.end.offset! - start;
    const text = plain(el);
    if (raw.slice(a, b) === text && text === el.properties.href) edits.push([a,b,`[${text}](${text})`]);
  });
  for (const [a,b,md] of edits.reverse()) raw = raw.slice(0,a) + md + raw.slice(b);
  return raw;
}

export const Markdown = memo(function Markdown({
  text,
  documentContext,
  onOpenFile,
  skillLinks,
  renderBlockContent,
  streaming,
}: {
  text: string;
  documentContext?: MarkdownDocumentContext;
  onOpenFile?: OpenFile;
  skillLinks?: SkillLinks;
  renderBlockContent?: BlockContent;
  streaming?: boolean;
}) {
  const scope = useId();
  const sessionId = useContext(DocumentSession);
  const inheritedKnownArtifacts = useContext(KnownArtifactsContext);
  const doc = useMemo<MarkdownDocumentContext>(() => {
    const base: MarkdownDocumentContext = { mode: "chat", sessionId, onOpenFile, ...documentContext };
    // Documents previewed from a basePath resolve relative links against their
    // own directory; only chat messages use the session artifact index.
    if (base.documentPath || base.mode !== "chat") return base;
    return { ...base, knownArtifacts: base.knownArtifacts ?? inheritedKnownArtifacts };
  }, [documentContext, inheritedKnownArtifacts, sessionId, onOpenFile]);
  const previous = useRef<DocumentRender | undefined>(undefined);
  // A pair of $skill mentions must not turn the intervening prose into math.
  // Escape only known mentions, preserving literal code and the saved source.
  const source = useMemo(() => {
    if (!skillLinks || !text.includes("$")) return text;
    const ranges = skillMentionRanges(text, skillLinks.names);
    if (!ranges.length) return text;
    let start = 0;
    const chunks = ranges.map(({ from }) => {
      const prefix = text.slice(start, from);
      start = from;
      return prefix + "\\";
    });
    return chunks.join("") + text.slice(start);
  }, [text, skillLinks]);
  const result = useMemo(() => compileDocument(source, !!streaming, streaming ? previous.current : undefined), [source, streaming]);
  useEffect(() => { previous.current = streaming ? result : undefined; }, [streaming, result]);
  const rendered = useMemo(() => renderMarkdown(result.blocks, scope, doc, streaming ? text : undefined, skillLinks, renderBlockContent),
    [result, scope, doc, streaming, text, skillLinks, renderBlockContent]);
  return <div className="md chat-markdown" data-streaming={streaming ? "" : undefined}>{rendered}</div>;
});
