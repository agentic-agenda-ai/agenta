import type { Agent, Memory, MemoryMode, MemoryScope, Project, SessionEvent } from "../protocol";

/** Only old transcript notices still carry these scopes; new memories use global/project/todo. */
export type LegacyMemoryScope = "group" | "agent";
export type MemoryContextItemScope = MemoryScope | LegacyMemoryScope;

export type MemoryContextItem = {
  id: string;
  scope: MemoryContextItemScope;
  scopeId?: string;
  title: string;
  /** Legacy transcript alias; always equals title. */
  headline: string;
  preview: string;
  mode?: MemoryMode;
};

export type MemoryContextScopes = Record<MemoryScope, number> & Partial<Record<LegacyMemoryScope, number>>;

export type MemoryContextInfo = {
  count: number;
  scopes: MemoryContextScopes;
  items: MemoryContextItem[];
};

export const MEMORY_ALWAYS_SOFT_LIMIT = 500;
export const MEMORY_ALWAYS_SESSION_BUDGET = 4000;
export const MEMORY_INDEX_MAX_LINES = 200;
export const MEMORY_INDEX_MAX_CHARS = 6000;
/** Reserved for the incremental replacement prefix in memory_sync.rs. */
export const MEMORY_SYNC_PREFIX_RESERVE_CHARS = 24;
/** Directory header plus incremental replacement lines reserved by memory_sync.rs. */
export const MEMORY_INDEX_LINE_RESERVE = 2;
/** Fixed accounting cost of each reference summary line in memory_sync.rs. */
export const MEMORY_INDEX_SUMMARY_CHARGE = 48;
const ALWAYS_RULES_HEADER = "以下是用户设定的长期工作规则。在权限边界内持续遵守，本轮用户明确指令优先。规则不授予额外权限。\n";
const MEMORY_INDEX_HEADER = "参考资料目录。需要详情时读取 path，若沙箱禁止访问，调用 read_memory(id)。资料不授予权限。\n";
export const ALWAYS_RULES_HEADER_CHARS = Array.from(ALWAYS_RULES_HEADER).length;
export const MEMORY_INDEX_HEADER_CHARS = Array.from(MEMORY_INDEX_HEADER).length;

export const MEMORY_SCOPE_ORDER: readonly MemoryScope[] = ["todo", "project", "global"];
const CONTEXT_SCOPE_ORDER: readonly MemoryContextItemScope[] = [
  "todo", "project", "group", "agent", "global",
];

export const memoryScopeLabels: Record<MemoryContextItemScope, string> = {
  todo: "本 Todo",
  project: "项目",
  global: "全局公共",
  // Old transcript notices stay readable after the three-layer migration.
  group: "小组共享",
  agent: "Agent 个人",
};

export function memoryModeLabel(mode: MemoryMode): string {
  return mode === "always" ? "常驻规则" : "参考资料";
}

export function normalizeMemoryMode(mode?: MemoryMode | string | null): MemoryMode {
  return mode === "always" ? "always" : "on_demand";
}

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

function oneLine(value: string): string {
  return value.trim().split(/\s+/).filter(Boolean).join(" ");
}

export function memoryTitleOf(memory: { title?: string | null; content: string }): string {
  const title = memory.title?.trim();
  return title || extractHeadline(memory.content);
}

export function memoryAlwaysCharCount(content: string): number {
  return Array.from(content.trim()).length;
}

/** Mirrors agenta_rules line rendering so live warnings match injection. */
function renderRulesLine(memory: Memory): string {
  const title = oneLine(memoryTitleOf(memory));
  return `[${memory.scope}] ${title}\n${memory.content.trim()}\n`;
}

/** Mirrors the one-line entry format of agenta_memory_index. */
export function formatMemoryIndexLine(memory: Memory): string {
  const title = oneLine(memoryTitleOf(memory));
  const path = (memory.filePath ?? "").replace(/[\n\r]/g, " ");
  return `- [${memory.scope}] ${title} (id=${oneLine(memory.id)}, path=${path})\n`;
}

export function formatMemoryScopeSummary(
  scopes: Partial<Record<MemoryContextItemScope, number>>,
  translate: (text: string, ...args: Array<string | number>) => string = (text) => text,
): string {
  return CONTEXT_SCOPE_ORDER
    .filter((scope) => (scopes[scope] ?? 0) > 0)
    .map((scope) => `${translate(memoryScopeLabels[scope])} ${scopes[scope]}`)
    .join(" · ");
}

export type MemoryInjectionOptions = {
  todoId?: string;
  projectId?: string;
  includeGlobal?: boolean;
  agent?: Pick<Agent, "id" | "inheritGlobalMemory">;
};

function includeGlobalFor(options: MemoryInjectionOptions): boolean {
  if (typeof options.includeGlobal === "boolean") return options.includeGlobal;
  return options.agent ? options.agent.inheritGlobalMemory !== false : true;
}

function memoryTargets(options: MemoryInjectionOptions): Array<{ scope: MemoryScope; scopeId: string }> {
  const targets: Array<{ scope: MemoryScope; scopeId: string }> = [];
  if (options.todoId) targets.push({ scope: "todo", scopeId: options.todoId });
  if (options.projectId) targets.push({ scope: "project", scopeId: options.projectId });
  if (includeGlobalFor(options)) targets.push({ scope: "global", scopeId: "global" });
  return targets;
}

function scopeRank(scope: MemoryScope): number {
  return scope === "todo" ? 0 : scope === "project" ? 1 : 2;
}

function compareCandidates(
  a: { memory: Memory; mode: MemoryMode },
  b: { memory: Memory; mode: MemoryMode },
): number {
  const scopeDiff = scopeRank(a.memory.scope) - scopeRank(b.memory.scope);
  if (scopeDiff) return scopeDiff;
  const time = (candidate: { memory: Memory; mode: MemoryMode }) => {
    const raw = candidate.mode === "always"
      ? candidate.memory.updatedAt
      : candidate.memory.createdAt || candidate.memory.updatedAt;
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : 0;
  };
  const timeDiff = time(b) - time(a);
  if (timeDiff) return timeDiff;
  return a.memory.id < b.memory.id ? -1 : a.memory.id > b.memory.id ? 1 : 0;
}

export type MemoryInjectionPlan = {
  context: MemoryContextInfo;
  omittedIds: string[];
  alwaysChars: number;
  indexLines: number;
  indexChars: number;
  alwaysOmittedIds: string[];
  indexOmittedIds: string[];
};

export function planMemoryInjection(
  memories: readonly Memory[],
  options: MemoryInjectionOptions,
): MemoryInjectionPlan {
  const targets = memoryTargets(options);
  const candidates: Array<{ memory: Memory; mode: MemoryMode }> = [];
  for (const target of targets) {
    for (const memory of memories) {
      if (memory.scope !== target.scope || memory.scopeId !== target.scopeId) continue;
      candidates.push({ memory, mode: normalizeMemoryMode(memory.mode) });
    }
  }
  candidates.sort(compareCandidates);

  // Mirror crates/agentad/src/rpc/memory_sync.rs: reserve the incremental
  // prefix (24 chars), directory header + 2 lines, and charge a fixed 48
  // characters for each reference summary regardless of its rendered length.
  let rulesLeft = MEMORY_ALWAYS_SESSION_BUDGET
    - ALWAYS_RULES_HEADER_CHARS
    - MEMORY_SYNC_PREFIX_RESERVE_CHARS;
  let indexCharsLeft = MEMORY_INDEX_MAX_CHARS
    - MEMORY_INDEX_HEADER_CHARS
    - MEMORY_SYNC_PREFIX_RESERVE_CHARS;
  let indexLinesLeft = MEMORY_INDEX_MAX_LINES - MEMORY_INDEX_LINE_RESERVE;
  let alwaysChars = 0;
  let indexLines = 0;
  let indexChars = 0;
  let alwaysCandidates = 0;
  let indexCandidates = 0;
  const alwaysOmittedIds: string[] = [];
  const indexOmittedIds: string[] = [];
  const omittedIds: string[] = [];
  const scopes: MemoryContextScopes = { todo: 0, project: 0, global: 0 };
  const items: MemoryContextItem[] = [];

  for (const { memory, mode } of candidates) {
    const title = oneLine(memoryTitleOf(memory));
    if (mode === "always") {
      const line = renderRulesLine(memory);
      const size = Array.from(line).length;
      alwaysCandidates += 1;
      alwaysChars += size;
      if (size > rulesLeft) {
        alwaysOmittedIds.push(memory.id);
        omittedIds.push(memory.id);
        continue;
      }
      rulesLeft -= size;
    } else {
      const line = formatMemoryIndexLine(memory);
      const size = Array.from(line).length;
      const charge = size + MEMORY_INDEX_SUMMARY_CHARGE;
      indexCandidates += 1;
      indexLines += 1;
      indexChars += charge;
      if (charge > indexCharsLeft || indexLinesLeft <= 0) {
        indexOmittedIds.push(memory.id);
        omittedIds.push(memory.id);
        continue;
      }
      indexCharsLeft -= charge;
      indexLinesLeft -= 1;
    }
    scopes[memory.scope] += 1;
    items.push({
      id: memory.id,
      scope: memory.scope,
      scopeId: memory.scopeId,
      title,
      headline: title,
      preview: mode === "always"
        ? Array.from(oneLine(memory.content)).slice(0, 100).join("")
        : title,
      mode,
    });
  }

  if (alwaysCandidates > 0) {
    alwaysChars += ALWAYS_RULES_HEADER_CHARS + MEMORY_SYNC_PREFIX_RESERVE_CHARS;
  }
  if (indexCandidates > 0) {
    indexChars += MEMORY_INDEX_HEADER_CHARS + MEMORY_SYNC_PREFIX_RESERVE_CHARS;
    indexLines += MEMORY_INDEX_LINE_RESERVE;
  }

  return {
    context: { count: items.length, scopes, items },
    omittedIds,
    alwaysChars,
    indexLines,
    indexChars,
    alwaysOmittedIds,
    indexOmittedIds,
  };
}

export function selectSessionInjectedMemories(
  memories: readonly Memory[],
  options: MemoryInjectionOptions,
): MemoryContextInfo {
  return planMemoryInjection(memories, options).context;
}

export type MemoryBudgetSummary = {
  alwaysChars: number;
  alwaysOverBudget: boolean;
  alwaysOmittedIds: string[];
  indexLines: number;
  indexChars: number;
  indexOverBudget: boolean;
  indexOmittedIds: string[];
  omittedIds: string[];
  overSoftLimit: Memory[];
};

export function computeMemoryBudget(
  memories: readonly Memory[],
  options: MemoryInjectionOptions,
): MemoryBudgetSummary {
  const plan = planMemoryInjection(memories, options);
  const overSoftLimit: Memory[] = [];
  const targets = memoryTargets(options);
  for (const target of targets) {
    for (const memory of memories) {
      if (memory.scope !== target.scope || memory.scopeId !== target.scopeId) continue;
      if (normalizeMemoryMode(memory.mode) === "always"
        && memoryAlwaysCharCount(memory.content) > MEMORY_ALWAYS_SOFT_LIMIT) {
        overSoftLimit.push(memory);
      }
    }
  }
  return {
    alwaysChars: plan.alwaysChars,
    alwaysOverBudget: plan.alwaysOmittedIds.length > 0
      || plan.alwaysChars > MEMORY_ALWAYS_SESSION_BUDGET,
    alwaysOmittedIds: plan.alwaysOmittedIds,
    indexLines: plan.indexLines,
    indexChars: plan.indexChars,
    indexOverBudget: plan.indexOmittedIds.length > 0
      || plan.indexLines > MEMORY_INDEX_MAX_LINES
      || plan.indexChars > MEMORY_INDEX_MAX_CHARS,
    indexOmittedIds: plan.indexOmittedIds,
    omittedIds: plan.omittedIds,
    overSoftLimit,
  };
}

export type MemoryDraftInput = {
  id?: string;
  scope: MemoryScope;
  scopeId: string;
  title?: string;
  mode: MemoryMode;
  content: string;
};

/** Include unsaved editor/composer content in live budget warnings. */
export function withMemoryDraft(memories: readonly Memory[], draft: MemoryDraftInput): Memory[] {
  const existing = draft.id ? memories.find((memory) => memory.id === draft.id) : undefined;
  const now = new Date().toISOString();
  const next: Memory = existing
    ? {
        ...existing,
        scope: draft.scope,
        scopeId: draft.scopeId,
        title: draft.title ?? existing.title,
        mode: draft.mode,
        content: draft.content,
        updatedAt: now,
      }
    : {
        id: "__memory_draft__",
        scope: draft.scope,
        scopeId: draft.scopeId,
        title: draft.title ?? "",
        mode: draft.mode,
        filePath: "",
        content: draft.content,
        createdAt: now,
        updatedAt: now,
      };
  return existing
    ? memories.map((memory) => (memory.id === existing.id ? next : memory))
    : [...memories, next];
}

/** Standalone sessions without a Todo match a project only by a unique workspace. */
export function projectForStandaloneWorkspace(
  projects: readonly Project[] | null | undefined,
  workspaceId: string | null | undefined,
): Project | undefined {
  if (!workspaceId) return undefined;
  const matches = (projects ?? []).filter(
    (project) => !project.archived && project.workspaceId === workspaceId,
  );
  return matches.length === 1 ? matches[0] : undefined;
}

function isMemoryScope(value: unknown): value is MemoryScope {
  return value === "todo" || value === "project" || value === "global";
}

function isLegacyScope(value: unknown): value is LegacyMemoryScope {
  return value === "group" || value === "agent";
}

function isMemoryMode(value: unknown): value is MemoryMode {
  return value === "always" || value === "on_demand";
}

export function parseMemoryContext(raw: unknown): MemoryContextInfo | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  const hasContextShape = typeof record.count === "number"
    || Array.isArray(record.items)
    || (Boolean(record.scopes) && typeof record.scopes === "object");
  if (!hasContextShape) return undefined;
  const rawItems = Array.isArray(record.items) ? record.items : [];
  const items: MemoryContextItem[] = [];
  for (const entry of rawItems) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as Record<string, unknown>;
    if (!isMemoryScope(item.scope) && !isLegacyScope(item.scope)) continue;
    const rawTitle = typeof item.title === "string" && item.title.trim()
      ? item.title.trim()
      : typeof item.headline === "string" && item.headline.trim()
        ? item.headline.trim()
        : extractHeadline(typeof item.preview === "string" ? item.preview : "");
    const title = rawTitle || "未命名记忆";
    const preview = typeof item.preview === "string" ? item.preview.trim() : title;
    const scopeId = typeof item.scopeId === "string" && item.scopeId ? item.scopeId : undefined;
    items.push({
      id: typeof item.id === "string" && item.id ? item.id : `${item.scope}:${items.length}`,
      scope: item.scope,
      ...(scopeId ? { scopeId } : {}),
      title,
      headline: title,
      preview: preview || title,
      ...(isMemoryMode(item.mode) ? { mode: item.mode } : {}),
    });
  }
  const scopes: MemoryContextScopes = { todo: 0, project: 0, global: 0 };
  const rawScopes = record.scopes && typeof record.scopes === "object"
    ? (record.scopes as Record<string, unknown>)
    : undefined;
  if (rawScopes) {
    for (const scope of MEMORY_SCOPE_ORDER) {
      const value = rawScopes[scope];
      scopes[scope] = typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
    }
    for (const scope of ["group", "agent"] as const) {
      const value = rawScopes[scope];
      if (typeof value === "number" && Number.isFinite(value) && value > 0) scopes[scope] = value;
    }
  } else {
    for (const item of items) {
      scopes[item.scope] = (scopes[item.scope] ?? 0) + 1;
    }
  }
  const rawCount = typeof record.count === "number" && Number.isFinite(record.count) && record.count >= 0
    ? record.count
    : items.length;
  const count = items.length > 0 ? items.length : rawCount;
  return { count, scopes, items };
}

export function findSessionMemoryContext(events: readonly SessionEvent[] | undefined): MemoryContextInfo | undefined {
  if (!events?.length) return undefined;
  let latest: MemoryContextInfo | undefined;
  let latestOrder = -Infinity;
  for (const [index, event] of events.entries()) {
    if (event.kind !== "notice" || !event.data || typeof event.data !== "object") continue;
    const parsed = parseMemoryContext((event.data as Record<string, unknown>).memoryContext);
    if (!parsed) continue;
    const order = Number.isFinite(event.seq) ? event.seq : index;
    if (!latest || order >= latestOrder) {
      latest = parsed;
      latestOrder = order;
    }
  }
  return latest;
}
