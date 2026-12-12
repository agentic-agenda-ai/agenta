import { common, createLowlight } from "lowlight";
import { memo, type ReactNode } from "react";

const highlighter = createLowlight(common);
type CodeToken = ReturnType<typeof highlighter.highlight>["children"][number];

// T3 Code's MarkdownCodeBlock.logic.ts maps gitignore to ini.
// Pin 4b2f05abc3b7ba6f5d3e291af7f7707ff2dfe73a (MIT, docs/licenses/t3code.txt).
const grammarAliases = new Map([
  ["gitignore", "ini"],
  ["dotenv", "bash"],
  ["shell-session", "shell"],
]);

function renderToken(token: CodeToken, index: number): ReactNode {
  if (token.type === "text") return token.value;
  if (token.type !== "element") return null;
  const classes = token.properties.className;
  return <span key={index} className={Array.isArray(classes) ? classes.join(" ") : undefined}>
    {token.children.map(renderToken)}
  </span>;
}

export default memo(function MarkdownCodeTokens({ code, language }: { code: string; language: string }) {
  const key = language.toLowerCase();
  const grammar = grammarAliases.get(key) ?? key;
  if (/^(?:text|txt|plain|plaintext)$/.test(grammar) || !highlighter.registered(grammar)) return code;
  try {
    return highlighter.highlight(grammar, code).children.map(renderToken);
  } catch {
    // A failed grammar must leave the whole code block readable and copyable.
    return code;
  }
});
