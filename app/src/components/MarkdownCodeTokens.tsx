import { common, createLowlight } from "lowlight";
import { memo, type ReactNode } from "react";

const highlighter = createLowlight(common);
type CodeToken = ReturnType<typeof highlighter.highlight>["children"][number];

function renderToken(token: CodeToken, index: number): ReactNode {
  if (token.type === "text") return token.value;
  if (token.type !== "element") return null;
  const classes = token.properties.className;
  return <span key={index} className={Array.isArray(classes) ? classes.join(" ") : undefined}>
    {token.children.map(renderToken)}
  </span>;
}

export default memo(function MarkdownCodeTokens({ code, language }: { code: string; language: string }) {
  const grammar = language.toLowerCase();
  if (!highlighter.registered(grammar)) return code;
  return highlighter.highlight(grammar, code).children.map(renderToken);
});
