import { RuleType, type MarkdownToJSX } from "markdown-to-jsx/react";
import type { SessionEvent, WorkspaceArtifactReference } from "../protocol";
import { conversationFileTarget } from "./conversation-links";
import { parseConversationMarkdown } from "./conversation-markdown";
import type { FileChange } from "./timeline";

function collectFileTargets(nodes: readonly MarkdownToJSX.ASTNode[], add: (path: string) => void) {
  for (const node of nodes) {
    if (node.type === RuleType.link || node.type === RuleType.image || node.type === RuleType.codeInline) {
      const inline = node.type === RuleType.codeInline;
      const path = conversationFileTarget((inline ? node.text : node.target) ?? "", !inline);
      if (!path) continue;
      try {
        const local = /^file:\/\/\//i.test(path) ? decodeURIComponent(new URL(path).pathname) : path;
        add(local.replace(/:\d+(?::\d+)?$/, ""));
      } catch {
        // A malformed file URL has no usable local path.
      }
    } else if (node.type === RuleType.orderedList || node.type === RuleType.unorderedList) {
      for (const item of node.items) collectFileTargets(item, add);
    } else if (node.type === RuleType.table) {
      for (const row of [node.header, ...node.cells]) {
        for (const cell of row) collectFileTargets(cell, add);
      }
    } else if ("children" in node && Array.isArray(node.children)) {
      collectFileTargets(node.children, add);
    }
  }
}

export function workspaceArtifactReferences(events: readonly SessionEvent[]): WorkspaceArtifactReference[] {
  const files = new Map<string, WorkspaceArtifactReference>();
  for (const event of events) {
    const add = (path: string) => files.set(path, { path, updatedAt: event.createdAt });
    if (event.kind === "assistant_message" && event.text) {
      collectFileTargets(parseConversationMarkdown(event.text, {
        disableParsingRawHTML: true,
        disableFrontmatter: true,
        forceBlock: true,
      }), add);
    } else if (event.kind === "file_change" && (!event.status || event.status === "completed")) {
      const changes = (event.data as { changes?: FileChange[] } | null)?.changes;
      if (!Array.isArray(changes)) continue;
      for (const change of changes) {
        if (typeof change?.path !== "string") continue;
        const kind = typeof change.kind === "string" ? change.kind
          : (change.kind as { type?: string } | null)?.type;
        if (kind === "delete") files.delete(change.path);
        else add(change.path);
      }
    }
  }
  return Array.from(files.values());
}
