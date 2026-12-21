import type { Element } from "hast";
import { toString as plain } from "hast-util-to-string";
import { memo } from "react";
import { t } from "../lib/i18n";
import { CopyButton, Markdown } from "./Markdown";

// Only decorate complete lines in plain paragraphs and tight list items.
// GFM can turn the user@host part of an SSH command into an email link.
function renderResourceLines(node: Element, source: string) {
  if (!node.children.every(child => child.type === "text" ||
    (child.type === "element" && child.tagName === "a" &&
      child.properties.href === "mailto:" + plain(child)))) return null;

  const raw = source.slice(node.position?.start.offset, node.position?.end.offset);
  const lines = plain(node).split("\n");
  const rows = lines.map((line, index) => {
    const value = line.trim();
    if (/^[\p{L}\p{N} _-]{1,24}[:：]$/u.test(value)) {
      return <span key={index} className="memory-section-label">{value}</span>;
    }
    const resource = /^(?:([\p{L}\p{N} _.-]{1,24}[:：])\s*)?(ssh[ \t]+\S.*|hdfs:\/\/\S+)$/u.exec(value);
    // Never copy a command that Markdown decoded or otherwise rewrote.
    if (!resource || !raw.includes(value)) return null;
    const [, label, target] = resource;
    return (
      <span key={index} className="memory-resource">
        {label && <span className="memory-resource-label">{label}</span>}
        <code dir="ltr">{target}</code>
        <span className="md-actions">
          <CopyButton value={target} label={t(target.startsWith("hdfs://") ? "复制路径" : "复制命令")} />
        </span>
      </span>
    );
  });
  return rows.includes(null) ? null : rows;
}

export const MemoryMarkdown = memo(function MemoryMarkdown({ text }: { text: string }) {
  return (
    <div className="memory-markdown">
      <Markdown text={text} renderBlockContent={node => renderResourceLines(node, text)} />
    </div>
  );
});
