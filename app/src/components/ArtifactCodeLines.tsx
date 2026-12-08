import { common, createLowlight } from "lowlight";
import { memo, useLayoutEffect, useMemo, useRef, type RefObject } from "react";
import { splitHastIntoLines, type HastNode, type HighlightSpan } from "../lib/codeLanguage";

const highlighter = createLowlight(common);
const MAX_HIGHLIGHT_CHARS = 200_000;

function renderSpans(spans: readonly HighlightSpan[]) {
  if (spans.length === 0) return "\u00a0";
  return spans.map((span, index) =>
    span.classes?.length ? (
      <span key={index} className={span.classes.join(" ")}>
        {span.text}
      </span>
    ) : (
      span.text
    ),
  );
}

export default memo(function ArtifactCodeLines({
  content,
  grammar,
  line,
  active,
  highlightedRef,
}: {
  content: string;
  grammar?: string;
  line?: number;
  active: boolean;
  highlightedRef: RefObject<HTMLElement | null>;
}) {
  const lastScrolled = useRef<{ target: HTMLElement; line: number } | null>(null);

  useLayoutEffect(() => {
    const target = highlightedRef.current;
    const scroll = target?.closest(".conversation-artifact-content");
    if (
      !active ||
      !line ||
      !target ||
      !scroll ||
      (lastScrolled.current?.target === target && lastScrolled.current.line === line)
    ) {
      return;
    }
    lastScrolled.current = { target, line };
    scroll.scrollTop +=
      target.getBoundingClientRect().top -
      scroll.getBoundingClientRect().top -
      scroll.clientHeight / 3;
  }, [active, line, content, grammar, highlightedRef]);

  const lines = useMemo<HighlightSpan[][]>(() => {
    const normalized = grammar?.toLowerCase();
    if (
      normalized &&
      content.length <= MAX_HIGHLIGHT_CHARS &&
      highlighter.registered(normalized)
    ) {
      const root = highlighter.highlight(normalized, content);
      return splitHastIntoLines(root.children as HastNode[]);
    }
    return content.split("\n").map((text) => (text ? [{ text }] : []));
  }, [content, grammar]);

  return (
    <div className="artifact-code" data-language={grammar || undefined}>
      {lines.map((spans, index) => {
        const lineNo = index + 1;
        const isTarget = line === lineNo;
        const body = renderSpans(spans);
        return (
          <div
            className={`artifact-code-line${isTarget ? " is-highlighted" : ""}`}
            key={lineNo}
          >
            <span className="artifact-code-gutter" aria-hidden="true">
              {lineNo}
            </span>
            <span className="artifact-code-text">
              {isTarget ? <mark ref={highlightedRef}>{body}</mark> : body}
            </span>
          </div>
        );
      })}
    </div>
  );
});
