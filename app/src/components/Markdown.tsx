import { astToJSX, parser, RuleType } from "markdown-to-jsx/react";
import { CheckIcon, CopyIcon } from "lucide-react";
import { lazy, memo, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { conversationFileTarget, externalConversationUrl } from "../lib/conversation-links";
import { t } from "../lib/i18n";
import "./markdown.css";

const HighlightedCode = lazy(() => import("./MarkdownCodeTokens"));

function CodeBlock({ code, language }: { code: string; language?: string }) {
  const [copied, setCopied] = useState(false);
  const reset = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(reset.current), []);

  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      window.clearTimeout(reset.current);
      setCopied(true);
      reset.current = window.setTimeout(() => setCopied(false), 1200);
    } catch {
      setCopied(false);
    }
  }

  return (
    <div className="md-code chat-markdown-codeblock" data-language={language || undefined}>
      <div className="md-code-head chat-markdown-codeblock-header">
        <span>{language || "code"}</span>
        <button type="button" onClick={() => void copy()}>
          {copied ? <CheckIcon className="size-3" aria-hidden="true" /> : <CopyIcon className="size-3" aria-hidden="true" />}
          <span>{copied ? t("已复制") : t("复制")}</span>
        </button>
      </div>
      <pre>
        <code>
          {language && code.length <= 50_000 ? (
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
}

function looksLikeInlinePath(text: string): boolean {
  return (
    /^(?:file:\/\/\/|\.{0,2}\/(?!\/)|[^\s/]+\/[^\s/].*\.)/i.test(text) ||
    /^[^\s/]+\.(?:md|txt|csv|xlsx|docx|pdf|png|jpe?g|json|html|css|[cm]?[jt]sx?|py|rs|go|sh|ya?ml|toml)(?=[:#]|$)/i.test(text)
  );
}

export const Markdown = memo(function Markdown({
  text,
  onOpenFile,
  streaming,
}: {
  text: string;
  onOpenFile?: (path: string) => void;
  streaming?: boolean;
}) {
  const ast = useMemo(
    () =>
      parser(text, {
        disableParsingRawHTML: true,
        disableFrontmatter: true,
        forceBlock: true,
        optimizeForStreaming: streaming,
      }),
    [text, streaming],
  );

  const rendered = useMemo(
    () =>
      astToJSX(ast, {
        wrapper: null,
        renderRule(next, node, renderChildren, state) {
          switch (node.type) {
            case RuleType.codeBlock:
              return <CodeBlock key={state.key} code={node.text} language={node.lang} />;
            case RuleType.codeInline: {
              const file =
                onOpenFile && !state.inAnchor && looksLikeInlinePath(node.text)
                  ? conversationFileTarget(node.text)
                  : undefined;
              return file && onOpenFile ? (
                <button
                  key={state.key}
                  type="button"
                  className="conversation-file-link chat-markdown-file-link"
                  title={file}
                  onClick={() => onOpenFile(file)}
                >
                  <code>{node.text}</code>
                </button>
              ) : (
                next()
              );
            }
            case RuleType.link: {
              const children = renderChildren(node.children, { ...state, inAnchor: true });
              const href = node.target && externalConversationUrl(node.target);
              if (href) {
                return (
                  <a
                    key={state.key}
                    href={href}
                    target="_blank"
                    rel="noreferrer noopener"
                    title={node.title}
                  >
                    {children}
                  </a>
                );
              }
              const file = onOpenFile && node.target && conversationFileTarget(node.target, true);
              if (file && onOpenFile) {
                return (
                  <button
                    key={state.key}
                    type="button"
                    className="conversation-file-link chat-markdown-file-link"
                    title={file}
                    onClick={() => onOpenFile(file)}
                  >
                    {children}
                  </button>
                );
              }
              return <span key={state.key}>{children}</span>;
            }
            case RuleType.table:
              return (
                <div key={state.key} className="md-table chat-markdown-table-container">
                  {next()}
                </div>
              );
            case RuleType.image:
              return <span key={state.key}>{node.alt}</span>;
            case RuleType.htmlBlock:
            case RuleType.htmlSelfClosing:
            case RuleType.htmlComment:
              return null;
            default:
              return next();
          }
        },
      }),
    [ast, onOpenFile],
  );

  return (
    <div className="md chat-markdown" data-streaming={streaming ? "" : undefined}>
      {rendered}
    </div>
  );
});
