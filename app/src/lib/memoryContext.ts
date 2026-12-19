import type { Agent, Memory, MemoryScope, SessionEvent } from "../protocol";

export type MemoryContextItem = {
  id: string;
  scope: MemoryScope;
  headline: string;
  preview: string;
};

export type MemoryContextScopes = Record<MemoryScope, number>;

export type MemoryContextInfo = {
  count: number;
  scopes: MemoryContextScopes;
  items: MemoryContextItem[];
};

const CONTEXT_PER_SCOPE = 8;
const CONTEXT_MAX_CHARS = 8000;
const SCOPE_ORDER: readonly MemoryScope[] = ["todo", "group", "agent", "global"];

export const memoryScopeLabels: Record<MemoryScope, string> = {
  todo: "本 Todo",
  group: "小组共享",
  agent: "Agent 个人",
  global: "全局公共",
};

function truncateChars(content: string, maxChars: number): string {
  const trimmed = content.trim();
  const chars = Array.from(trimmed);
  if (chars.length <= maxChars) return trimmed;
  return `${chars.slice(0, maxChars).join("").trimEnd()}…`;
}

function extractHeadline(content: string): string {
  const first = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean) ?? "";
  let cleaned = first.replace(/^[#>\s]+/, "");
  if (cleaned.startsWith("- ") || cleaned.startsWith("* ") || cleaned.startsWith("+ ")) {
    cleaned = cleaned.slice(2);
  }
  const headline = truncateChars(cleaned.trim(), 80);
  return headline || "未命名记忆";
}

function extractPreview(content: string): string {
  return truncateChars(content, 280);
}

function formatContextEntry(content: string): string {
  if (!content) return "";
  // Match Rust str::lines, including CRLF and a final line terminator.
  const lines = content.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  let out = `- ${lines[0]}\n`;
  for (let i = 1; i < lines.length; i++) {
    out += lines[i] === "" ? "\n" : `  ${lines[i]}\n`;
  }
  return out;
}

export function formatMemoryScopeSummary(
  scopes: Partial<MemoryContextScopes>,
  translate: (text: string, ...args: Array<string | number>) => string = (text) => text,
): string {
  return SCOPE_ORDER
    .filter((scope) => (scopes[scope] ?? 0) > 0)
    .map((scope) => `${translate(memoryScopeLabels[scope])} ${scopes[scope]}`)
    .join(" · ");
}

export function selectSessionInjectedMemories(
  memories: readonly Memory[],
  options: {
    todoId?: string;
    groupId?: string | null;
    agent?: Pick<Agent, "id" | "inheritGlobalMemory">;
  },
): MemoryContextInfo {
  const scopes: MemoryContextScopes = { todo: 0, group: 0, agent: 0, global: 0 };
  const items: MemoryContextItem[] = [];
  let remaining = CONTEXT_MAX_CHARS;
  const targetByScope: Record<MemoryScope, string | undefined> = {
    todo: options.todoId || undefined,
    group: options.groupId || undefined,
    agent: options.agent?.id || undefined,
    global: options.agent && options.agent.inheritGlobalMemory !== false ? "global" : undefined,
  };

  for (const scope of SCOPE_ORDER) {
    if (!remaining) break;
    const scopeId = targetByScope[scope];
    if (!scopeId) continue;
    const entries = memories
      .filter((entry) => entry.scope === scope && entry.scopeId === scopeId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, CONTEXT_PER_SCOPE);
    for (const entry of entries) {
      const formatted = formatContextEntry(entry.content);
      if (!formatted) continue;
      // Count Unicode scalars just like memory::context_with_items.
      const chars = Array.from(formatted).length;
      if (chars > remaining) continue;
      remaining -= chars;
      scopes[scope] += 1;
      items.push({
        id: entry.id,
        scope,
        headline: extractHeadline(entry.content),
        preview: extractPreview(entry.content),
      });
      if (!remaining) break;
    }
  }

  return { count: items.length, scopes, items };
}

function isMemoryScope(value: unknown): value is MemoryScope {
  return value === "todo" || value === "group" || value === "agent" || value === "global";
}

export function parseMemoryContext(raw: unknown): MemoryContextInfo | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  const rawItems = Array.isArray(record.items) ? record.items : [];
  const items: MemoryContextItem[] = [];
  for (const entry of rawItems) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as Record<string, unknown>;
    if (!isMemoryScope(item.scope)) continue;
    const headline = typeof item.headline === "string" && item.headline.trim()
      ? item.headline.trim()
      : "未命名记忆";
    const preview = typeof item.preview === "string" ? item.preview.trim() : headline;
    items.push({
      id: typeof item.id === "string" && item.id ? item.id : `${item.scope}:${items.length}`,
      scope: item.scope,
      headline,
      preview: preview || headline,
    });
  }
  const scopes: MemoryContextScopes = { todo: 0, group: 0, agent: 0, global: 0 };
  const rawScopes = record.scopes && typeof record.scopes === "object"
    ? (record.scopes as Record<string, unknown>)
    : undefined;
  if (rawScopes) {
    for (const scope of SCOPE_ORDER) {
      const value = rawScopes[scope];
      scopes[scope] = typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
    }
  } else {
    for (const item of items) {
      scopes[item.scope] += 1;
    }
  }
  const rawCount = typeof record.count === "number" && Number.isFinite(record.count) && record.count > 0
    ? record.count
    : items.length;
  const count = items.length > 0 ? items.length : rawCount;
  if (count <= 0) return undefined;
  return { count, scopes, items };
}

export function findSessionMemoryContext(events: readonly SessionEvent[] | undefined): MemoryContextInfo | undefined {
  if (!events?.length) return undefined;
  for (const event of events) {
    if (event.kind !== "notice" || !event.data || typeof event.data !== "object") continue;
    const parsed = parseMemoryContext((event.data as Record<string, unknown>).memoryContext);
    if (parsed) return parsed;
  }
  return undefined;
}
