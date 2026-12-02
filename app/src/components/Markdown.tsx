import { t } from "../lib/i18n";
import { useState, type ReactNode } from "react";

function inline(text: string, onOpenFile?: (path: string) => void): ReactNode[] {
  return text.split(/(`[^`]+`|\*\*[^*]+\*\*|\[[^\]\n]+\]\([^\)\n]+\))/g).map((part, index) => {
    const link = /^\[([^\]]+)\]\((.*)\)$/.exec(part);
    if (link && onOpenFile) {
      const href = link[2].trim().replace(/^<(.*)>$/, "$1");
      if (href.startsWith("file:///") || (!/^[\w+.-]+:|^\/\//.test(href) && /[/.]/.test(href))) {
        let target = href.replace(/#L\d+(?:-L\d+)?$/, "");
        if (!target.startsWith("file:")) {
          try { target = decodeURIComponent(target); } catch { /* Keep literal filenames. */ }
        }
        return <button key={index} type="button" className="conversation-file-link"
          title={target} onClick={() => onOpenFile(target)}>{link[1]}</button>;
      }
    }
    if (part.startsWith("`") && part.endsWith("`")) {
      const code = part.slice(1, -1);
      if (onOpenFile && /^(?:file:\/\/\/|\.{0,2}\/(?!\/)|[^\s/]+\/[^\s/].*\.)|^[^\s/]+\.(?:md|txt|csv|xlsx|docx|pdf|png|jpe?g|json|html|js|ts|rs)$/i.test(code)) {
        return <button key={index} type="button" className="conversation-file-link"
          title={code} onClick={() => onOpenFile(code)}><code>{code}</code></button>;
      }
      return <code key={index}>{code}</code>;
    }
    if (part.startsWith("**") && part.endsWith("**")) {
      return <strong key={index}>{part.slice(2, -2)}</strong>;
    }
    return part;
  });
}

function CodeBlock({ code, language }: { code: string; language: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="md-code">
      <div className="md-code-head">
        <span>{language || "code"}</span>
        <button
          onClick={() => {
            void navigator.clipboard.writeText(code).then(() => {
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1200);
            });
          }}
        >
          {copied ? t("已复制") : t("复制")}
        </button>
      </div>
      <pre>
        <code>{code}</code>
      </pre>
    </div>
  );
}

/** Small, dependency-free Markdown renderer for assistant messages. */
export function Markdown({ text, onOpenFile }: { text: string; onOpenFile?: (path: string) => void }) {
  const lines = text.split("\n");
  const blocks: ReactNode[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (line.trim() === "") {
      index += 1;
      continue;
    }
    if (line.trimStart().startsWith("```")) {
      const language = line.trim().slice(3).trim();
      const code: string[] = [];
      index += 1;
      while (index < lines.length && !lines[index].trimStart().startsWith("```")) {
        code.push(lines[index]);
        index += 1;
      }
      if (index < lines.length) index += 1;
      blocks.push(<CodeBlock key={blocks.length} code={code.join("\n")} language={language} />);
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      const content = inline(heading[2], onOpenFile);
      blocks.push(
        level === 1 ? (
          <h1 key={blocks.length}>{content}</h1>
        ) : level === 2 ? (
          <h2 key={blocks.length}>{content}</h2>
        ) : (
          <h3 key={blocks.length}>{content}</h3>
        ),
      );
      index += 1;
      continue;
    }
    if (/^\s*[-*]\s+/.test(line)) {
      const items: string[] = [];
      while (index < lines.length && /^\s*[-*]\s+/.test(lines[index])) {
        items.push(lines[index].replace(/^\s*[-*]\s+/, ""));
        index += 1;
      }
      blocks.push(
        <ul key={blocks.length}>
          {items.map((item, itemIndex) => (
            <li key={itemIndex}>{inline(item, onOpenFile)}</li>
          ))}
        </ul>,
      );
      continue;
    }
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (index < lines.length && /^\s*\d+\.\s+/.test(lines[index])) {
        items.push(lines[index].replace(/^\s*\d+\.\s+/, ""));
        index += 1;
      }
      blocks.push(
        <ol key={blocks.length}>
          {items.map((item, itemIndex) => (
            <li key={itemIndex}>{inline(item, onOpenFile)}</li>
          ))}
        </ol>,
      );
      continue;
    }
    const paragraph: string[] = [];
    while (
      index < lines.length &&
      lines[index].trim() !== "" &&
      !lines[index].trimStart().startsWith("```") &&
      !/^(#{1,6})\s+/.test(lines[index]) &&
      !/^\s*[-*]\s+/.test(lines[index]) &&
      !/^\s*\d+\.\s+/.test(lines[index])
    ) {
      paragraph.push(lines[index]);
      index += 1;
    }
    blocks.push(<p key={blocks.length}>{inline(paragraph.join("\n"), onOpenFile)}</p>);
  }
  return <div className="md">{blocks}</div>;
}
