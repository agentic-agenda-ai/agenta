export type ConversationContextRef =
  | { kind: "path"; path: string; label?: string; sessionId?: string; workspaceId?: string }
  | { kind: "quote"; text: string; sessionId: string; eventId?: string; label?: string }
  | { kind: "project"; workspaceId: string; label: string; path?: string }
  | { kind: "thread"; sessionId: string; label: string }
  | { kind: "pr"; url: string; label: string }
  | { kind: "review"; sessionId: string; path: string; label: string; text: string };

export function conversationContextKey(ref: ConversationContextRef): string {
  switch (ref.kind) {
    case "path": return JSON.stringify([ref.kind, ref.sessionId, ref.workspaceId, ref.path]);
    case "quote": return JSON.stringify([ref.kind, ref.sessionId, ref.eventId, ref.text]);
    case "project": return JSON.stringify([ref.kind, ref.workspaceId]);
    case "thread": return JSON.stringify([ref.kind, ref.sessionId]);
    case "pr": return JSON.stringify([ref.kind, ref.url]);
    case "review": return JSON.stringify([ref.kind, ref.sessionId, ref.path, ref.text]);
  }
}

export function appendConversationContext(text: string, context: readonly ConversationContextRef[]): string {
  if (!context.length) return text;
  const references = context.map((ref) => {
    switch (ref.kind) {
      case "path": return `- File path — ${ref.path}`;
      case "quote": {
        const quote = ref.text.split("\n").map((line) => `  > ${line}`).join("\n");
        return `- Quote from ${ref.label ?? ref.sessionId}\n${quote}`;
      }
      case "project": return `- Workspace — ${ref.label} (${ref.path ?? ref.workspaceId})`;
      case "thread": return `- Conversation — ${ref.label} (${ref.sessionId})`;
      case "pr": return `- Pull request — ${ref.label} (${ref.url})`;
      case "review": return ref.text;
    }
  });
  return `${text ? `${text}\n\n` : ""}Context\n\n${references.join("\n")}`;
}
