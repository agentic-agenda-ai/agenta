// Behavior adapted from T3 Code (MIT, docs/licenses/t3code.txt) at 4b2f05abc3b7ba6f5d3e291af7f7707ff2dfe73a.
// apps/web/src/components/ChatMarkdown.tsx, chat/MarkdownCodeBlock*.ts*, and hooks/useCopyToClipboard.ts.
import { DocumentSession, MarkdownImage, type MarkdownDocumentContext } from "./MarkdownImage";
export type { MarkdownDocumentContext } from "./MarkdownImage";
import { astToMarkdown } from "markdown-to-jsx/markdown";
import { astToJSX, parser, RuleType, type MarkdownToJSX } from "markdown-to-jsx/react";
import { CheckIcon, CopyIcon, WrapTextIcon } from "lucide-react";
import { Fragment, lazy, memo, Suspense, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { conversationFileTarget, externalConversationUrl, inlineCodeConversationUrl, proseConversationFiles } from "../lib/conversation-links";
import { parseConversationMarkdown } from "../lib/conversation-markdown";
import { t } from "../lib/i18n";
import { interfaceLanguage } from "../lib/preferences";
import { skillMentionRanges } from "../lib/skillMentions";
import { ConversationSkillLink, type SkillLinks } from "./ConversationSkillLink";
import "./markdown.css";

const HighlightedCode = lazy(() => import("./MarkdownCodeTokens"));
type MarkdownNode = MarkdownToJSX.ASTNode;
type OpenFile = (path: string) => void;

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

function CopyButton({ value, label, caption }: { value: string; label: string; caption?: string }) {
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
      <button type="button" onClick={() => void copy()} aria-label={label} title={label}>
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
    title={target} onClick={() => open(target)}
    onKeyDown={(event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      open(target);
    }}>{children}</span>;
}

function fenceInfo(node: MarkdownToJSX.CodeBlockNode) {
  // markdown-to-jsx exposes the raw info string on fenced nodes at runtime.
  const [language, ...rest] = node.lang?.trim().split(/\s+/) ?? [];
  const rawMeta = "infoString" in node && typeof node.infoString === "string" ? node.infoString : "";
  const meta = [...rest, rawMeta].join(" ").trim();
  const attr = /(?:^|\s)(?:title|file(?:name)?)=(?:"([^"]+)"|'([^']+)'|([^\s"']+))/i.exec(meta);
  const title = attr?.[1] ?? attr?.[2] ?? attr?.[3] ??
    meta.split(/\s+/).find((token) => /^[\w@./-]+\.[A-Za-z0-9]+$/.test(token));
  return { language, title };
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
          <button type="button" aria-label={wrapLabel} title={wrapLabel} aria-pressed={wrapped}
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

const parserOptions = {
  disableParsingRawHTML: true,
  disableFrontmatter: true,
  forceBlock: true,
  slugify: headingSlug,
};

function isDefinition(node: MarkdownNode) {
  return node.type === RuleType.refCollection || node.type === RuleType.ref || node.type === RuleType.footnote;
}

function collectHeadings(nodes: readonly MarkdownNode[], headings: Set<string>) {
  for (const node of nodes) {
    if (node.type === RuleType.heading && node.id) headings.add(node.id);
    else if (node.type === RuleType.blockQuote) collectHeadings(node.children, headings);
    else if (node.type === RuleType.orderedList || node.type === RuleType.unorderedList) {
      for (const item of node.items) collectHeadings(item, headings);
    }
  }
}

function terminalCode(nodes: readonly MarkdownNode[], branch = ""): {
  node: MarkdownToJSX.CodeBlockNode;
  key: string;
} | undefined {
  let index = nodes.length - 1;
  while (index >= 0 && isDefinition(nodes[index])) index--;
  const node = nodes[index];
  const key = `${branch}/${index}`;
  if (node?.type === RuleType.codeBlock) return { node, key };
  if (node?.type === RuleType.blockQuote) return terminalCode(node.children, key);
  if (node?.type === RuleType.orderedList || node?.type === RuleType.unorderedList) {
    return terminalCode(node.items.at(-1) ?? [], `${key}/${node.items.length - 1}`);
  }
}

// Like chat/MarkdownCodeBlock.logic.ts, check what the parser consumed as code, including nested fences.
function unfinishedCode(ast: readonly MarkdownNode[], text: string) {
  const tail = terminalCode(ast);
  if (!tail) return;
  const close = /(^|\r\n?|\n)[ \t>]*(?:\x60{3,}|~{3,})[ \t]*(?:[\r\n][\r\n \t]*)?$/.exec(text);
  if (close) {
    // A real closer adds no code text. Let the parser validate quote and list indentation.
    const before = parser(text.slice(0, close.index + close[1].length), parserOptions);
    const earlier = terminalCode(before);
    if (earlier?.key === tail.key && earlier.node.text === tail.node.text &&
        earlier.node.lang === tail.node.lang) return;
  }
  return tail.node;
}

function renderMarkdown(ast: MarkdownNode[], scope: string, onOpenFile: OpenFile | undefined, doc: MarkdownDocumentContext, stream?: string, skillLinks?: SkillLinks) {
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
  const headings = new Set<string>();
  collectHeadings(ast, headings);
  const pendingCode = stream === undefined ? undefined : unfinishedCode(ast, stream);
  const refs = ast[0]?.type === RuleType.refCollection ? ast[0].refs : undefined;
  const notes = new Map<string, { id: string; number: number; body: string; backlinks: string[] }>();
  const headingId = (slug: string) => `${scope}-heading-${slug}`;
  const options: MarkdownToJSX.Options = {
    ...parserOptions,
    wrapper: null,
    overrides: {
      p: { props: { dir: "auto" } },
      ol: { props: { dir: "auto" } },
      ul: { props: { dir: "auto" } },
      th: { props: { scope: "col" } },
    },
    renderRule(next, node, renderChildren, state) {
      const key = state.key;
      switch (node.type) {
        case RuleType.heading: {
          const Heading = `h${node.level}` as const;
          return <Heading key={key} id={node.id ? headingId(node.id) : undefined} dir="auto" tabIndex={-1}>
            {renderChildren(node.children, state)}
          </Heading>;
        }
        case RuleType.blockQuote: {
          const label = node.alert ? alertLabels[node.alert] : undefined;
          const children = renderChildren(node.children, state);
          return label ? (
            <aside key={key} className="md-alert" role="note" data-alert={node.alert?.toLowerCase()} dir="auto">
              <header data-thread-find-ignore="true">{label[english ? 0 : 1]}</header>
              {children}
            </aside>
          ) : (
            <blockquote key={key} dir="auto">
              {node.alert ? <p>[!{node.alert}]</p> : null}
              {children}
            </blockquote>
          );
        }
        case RuleType.gfmTask:
          return <input key={key} className="md-task" type="checkbox" checked={node.completed}
            disabled data-thread-find-ignore="true" />;
        case RuleType.codeBlock:
          return <CodeBlock key={key} code={node.text} {...fenceInfo(node)} pending={node === pendingCode}
            onOpenFile={onOpenFile} english={english} />;
        case RuleType.codeInline: {
          const code = <code dir="ltr">{node.text}</code>;
          if (state.inAnchor) return <Fragment key={key}>{code}</Fragment>;
          const href = inlineCodeConversationUrl(node.text);
          if (href) {
            return <a key={key} href={href} target="_blank" rel="noreferrer noopener"
              className="md-inline-code-link">{code}</a>;
          }
          const file = (onOpenFile || skillLinks) ? conversationFileTarget(node.text) : undefined;
          return <Fragment key={key}>{linkedFile(file, code)}</Fragment>;
        }
        case RuleType.link: {
          const children = renderChildren(node.children, { ...state, inAnchor: true });
          const target = node.target;
          if (!target || state.inAnchor) return <span key={key}>{children}</span>;
          const href = externalConversationUrl(target);
          if (href) {
            return <a key={key} href={href} target="_blank" rel="noreferrer noopener" title={node.title}>{children}</a>;
          }
          const slug = target.startsWith("#") ? fragmentSlug(target.slice(1)) : undefined;
          if (slug && headings.has(slug)) {
            return <FragmentLink key={key} target={headingId(slug)}>{children}</FragmentLink>;
          }
          const file = (onOpenFile || skillLinks) && conversationFileTarget(target, true);
          return file
            ? <Fragment key={key}>{linkedFile(file, children)}</Fragment>
            : <span key={key}>{children}</span>;
        }
        case RuleType.image:
          return <MarkdownImage key={key} doc={doc} linked={state.inAnchor} src={node.target ?? ""} alt={node.alt ?? ""} title={node.title} />;
        case RuleType.text: {
          if ((!onOpenFile && !skillLinks) || state.inAnchor) return next();
          const files = onOpenFile || (skillLinks?.byPath.size && node.text.includes("SKILL.md"))
            ? proseConversationFiles(node.text) : [];
          const skills = skillLinks ? skillMentionRanges(node.text, skillLinks.names) : [];
          if (!files.length && !skills.length) return next();
          const tokens = [...files, ...skills.map(({ name, from, to }) => ({
            index: from, label: node.text.slice(from, to), name,
          }))].sort((a, b) => a.index - b.index);
          let offset = 0;
          const parts: ReactNode[] = [];
          for (const token of tokens) {
            const { index, label } = token;
            if (index < offset) continue;
            // A streamed word can still grow into a different path or line number.
            if (index + label.length === node.text.length && stream?.endsWith(label)) continue;
            parts.push(node.text.slice(offset, index),
              "target" in token ? <Fragment key={index}>{linkedFile(token.target, label)}</Fragment>
                : <ConversationSkillLink key={index} name={token.name} links={skillLinks!} />);
            offset = index + label.length;
          }
          return <Fragment key={key}>{parts}{node.text.slice(offset)}</Fragment>;
        }
        case RuleType.table:
          return (
            <div key={key} className="md-table chat-markdown-table-container">
              <div className="md-table-scroll" dir="auto">{next()}</div>
              <div className="md-actions md-table-actions" data-thread-find-ignore="true">
                <CopyButton value={astToMarkdown(node)} label={english ? "Copy table as Markdown" : "复制表格为 Markdown"}
                  caption="Markdown" />
              </div>
            </div>
          );
        case RuleType.footnoteReference: {
          const name = `^${node.text.toLowerCase()}`;
          const definition = refs?.[name];
          if (!definition || state.inAnchor) return <Fragment key={key}>[^{node.text}]</Fragment>;
          const number = notes.size + 1;
          const note = notes.get(name) ?? { number, id: `${scope}-note-${number}`, body: definition.target, backlinks: [] };
          notes.set(name, note);
          const id = `${note.id}-ref-${note.backlinks.length + 1}`;
          note.backlinks.push(id);
          return (
            <sup key={key} className="md-note-ref" data-thread-find-ignore="true">
              <FragmentLink id={id} target={note.id} label={english ? `Footnote ${note.number}` : `脚注 ${note.number}`}>
                {note.number}
              </FragmentLink>
            </sup>
          );
        }
        case RuleType.htmlBlock:
        case RuleType.htmlSelfClosing: {
          if (node.tag === "img" && typeof node.attrs?.src === "string") {
            return <MarkdownImage key={key} doc={doc} src={node.attrs.src} alt={String(node.attrs.alt ?? "")}
              width={Number(node.attrs.width) || undefined} height={Number(node.attrs.height) || undefined} linked={state.inAnchor} />;
          }
          return null;
        }
        case RuleType.htmlComment:
          return null;
        default:
          return next();
      }
    },
  };

  // Render definitions separately so the library cannot emit unscoped footnote IDs.
  const body = astToJSX(ast.filter((node) => !isDefinition(node)), options);
  if (!notes.size) {
    // Keep the document children in the same position when a late definition adds a footer.
    return <>{body}{null}</>;
  }

  const linkRefs = Object.fromEntries(Object.entries(refs ?? {}).filter(([name]) => !name.startsWith("^")));
  const definitions = astToMarkdown({ type: RuleType.refCollection, refs: linkRefs });
  const noteBodies = new Map<string, ReactNode>();
  for (const note of notes.values()) {
    const source = note.body.replace(/\n(?: {2,4}|\t)/g, "\n");
    const noteAst = parseConversationMarkdown(`${source}\n\n${definitions}`, {
      ...parserOptions,
      slugify: (text) => `${note.id}-${headingSlug(text)}`,
    });
    noteBodies.set(note.id, astToJSX(noteAst.filter((node) => !isDefinition(node)), options));
  }
  return (
    <>
      {body}
      <section className="md-footnotes" aria-label={english ? "Footnotes" : "脚注"}>
        <ol>
          {[...notes.values()].map((note) => (
            <li key={note.id} id={note.id} tabIndex={-1}>
              {noteBodies.get(note.id)}
              <span className="md-backlinks" data-thread-find-ignore="true">
                {note.backlinks.map((id, backlink) => (
                  <FragmentLink key={id} target={id}
                    label={english ? `Back to reference ${backlink + 1}` : `返回引用 ${backlink + 1}`}>↩</FragmentLink>
                ))}
              </span>
            </li>
          ))}
        </ol>
      </section>
    </>
  );
}

export const Markdown = memo(function Markdown({
  text,
  documentContext,
  onOpenFile,
  skillLinks,
  streaming,
}: {
  text: string;
  documentContext?: MarkdownDocumentContext;
  onOpenFile?: OpenFile;
  skillLinks?: SkillLinks;
  streaming?: boolean;
}) {
  const scope = useId();
  const sessionId = useContext(DocumentSession);
  const doc = useMemo<MarkdownDocumentContext>(() => ({ mode: "chat", sessionId, onOpenFile, ...documentContext }),
    [documentContext, sessionId, onOpenFile]);
  // Keep the full AST so a definition streamed later can resolve earlier references.
  const ast = useMemo(
    () => parseConversationMarkdown(text, { ...parserOptions, disableParsingRawHTML: doc.mode !== "artifact", optimizeForStreaming: streaming }),
    [text, streaming, doc.mode],
  );
  const rendered = useMemo(
    () => renderMarkdown(ast, scope, doc.onOpenFile, doc, streaming ? text : undefined, skillLinks),
    [ast, doc, scope, streaming, text, skillLinks],
  );

  return (
    <div className="md chat-markdown" data-streaming={streaming ? "" : undefined}>
      {rendered}
    </div>
  );
});
