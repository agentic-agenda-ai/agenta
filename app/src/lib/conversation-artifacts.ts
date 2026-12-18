import type { Nodes } from "mdast";
import type { SessionEvent, WorkspaceArtifactReference } from "../protocol";
import { conversationFileTarget } from "./conversation-links";
import { parseConversationMarkdown } from "./conversation-markdown";
import type { FileChange } from "./timeline";

function collectFileTargets(nodes: readonly Nodes[], add: (path: string) => void) {
  for (const node of nodes) {
    if (node.type === "link" || node.type === "image" || node.type === "inlineCode") {
      const inline = node.type === "inlineCode";
      const path = conversationFileTarget((inline ? node.value : node.url) ?? "", !inline);
      if (!path) continue;
      try {
        const local = /^file:\/\/\//i.test(path) ? decodeURIComponent(new URL(path).pathname) : path;
        add(local.replace(/:\d+(?::\d+)?$/, ""));
      } catch {
        // A malformed file URL has no usable local path.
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
      collectFileTargets(parseConversationMarkdown(event.text).children, add);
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
