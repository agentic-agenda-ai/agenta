import assert from "node:assert/strict";
import test from "node:test";
import {
  ALWAYS_RULES_HEADER_CHARS,
  MEMORY_ALWAYS_SESSION_BUDGET,
  MEMORY_INDEX_HEADER_CHARS,
  MEMORY_INDEX_LINE_RESERVE,
  MEMORY_INDEX_MAX_CHARS,
  MEMORY_INDEX_MAX_LINES,
  MEMORY_INDEX_SUMMARY_CHARGE,
  MEMORY_SYNC_PREFIX_RESERVE_CHARS,
  computeMemoryBudget,
  findSessionMemoryContext,
  formatMemoryIndexLine,
  formatMemoryScopeSummary,
  memoryAlwaysCharCount,
  normalizeMemoryMode,
  parseMemoryContext,
  planMemoryInjection,
  projectForStandaloneWorkspace,
  withMemoryDraft,
} from "../src/lib/memoryContext.ts";

const memory = (overrides) => ({
  id: "m",
  scope: "global",
  scopeId: "global",
  title: "Title",
  mode: "on_demand",
  filePath: "/home/user/.agenta/memory/global/m--1.md",
  content: "Body",
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-01T00:00:00Z",
  ...overrides,
});

test("always rules keep Todo > Project > Global and newest first within the shared budget", () => {
  const entries = [
    memory({ id: "g1", scope: "global", title: "Global", mode: "always", content: "g".repeat(1000), updatedAt: "2026-12-01T05:00:00Z" }),
    memory({ id: "p2", scope: "project", scopeId: "p1", title: "Project old", mode: "always", content: "p".repeat(1000), updatedAt: "2026-12-01T03:00:00Z" }),
    memory({ id: "t2", scope: "todo", scopeId: "t1", title: "Todo old", mode: "always", content: "t".repeat(1000), updatedAt: "2026-12-01T01:00:00Z" }),
    memory({ id: "p1", scope: "project", scopeId: "p1", title: "Project new", mode: "always", content: "p".repeat(1000), updatedAt: "2026-12-01T04:00:00Z" }),
    memory({ id: "t1", scope: "todo", scopeId: "t1", title: "Todo new", mode: "always", content: "t".repeat(1000), updatedAt: "2026-12-01T02:00:00Z" }),
  ];
  const options = { todoId: "t1", projectId: "p1", includeGlobal: true };
  const plan = planMemoryInjection(entries, options);
  assert.deepEqual(plan.context.items.map((item) => item.id), ["t1", "t2", "p1"]);
  assert.deepEqual(plan.alwaysOmittedIds, ["p2", "g1"]);
  assert.deepEqual(plan.omittedIds, ["p2", "g1"]);
  assert.ok(plan.alwaysChars > 4000, "rendered rules include the header text");
  const budget = computeMemoryBudget(entries, options);
  assert.equal(budget.alwaysOverBudget, true);
  assert.deepEqual(budget.alwaysOmittedIds, ["p2", "g1"]);
  assert.deepEqual(budget.overSoftLimit.map((entry) => entry.id).sort(), ["g1", "p1", "p2", "t1", "t2"]);
});

test("on-demand index orders by creation time so body edits do not reorder or evict neighbours", () => {
  const entries = [
    memory({ id: "a", scope: "project", scopeId: "p1", mode: "on_demand", createdAt: "2026-12-01T01:00:00Z", updatedAt: "2026-12-01T09:00:00Z" }),
    memory({ id: "b", scope: "project", scopeId: "p1", mode: "on_demand", createdAt: "2026-12-01T02:00:00Z", updatedAt: "2026-12-01T02:00:00Z" }),
  ];
  const plan = planMemoryInjection(entries, { projectId: "p1", includeGlobal: false });
  assert.deepEqual(plan.context.items.map((item) => item.id), ["b", "a"]);
  assert.equal(plan.context.items[0].mode, "on_demand");
  assert.equal(plan.context.items[0].preview, "Title");
});

test("always rules reserve the header and 24-char incremental prefix", () => {
  const options = { includeGlobal: true };
  const targetLine = MEMORY_ALWAYS_SESSION_BUDGET
    - ALWAYS_RULES_HEADER_CHARS
    - MEMORY_SYNC_PREFIX_RESERVE_CHARS;
  const fixed = Array.from("[global] T\n\n").length;
  const contentChars = targetLine - fixed;
  const fitting = memory({
    id: "fit", scope: "global", title: "T", mode: "always",
    content: "x".repeat(contentChars),
  });
  assert.equal(Array.from(`[global] T\n${"x".repeat(contentChars)}\n`).length, targetLine);
  const accepted = planMemoryInjection([fitting], options);
  assert.equal(accepted.context.count, 1);
  assert.equal(accepted.alwaysChars, MEMORY_ALWAYS_SESSION_BUDGET);
  assert.deepEqual(accepted.alwaysOmittedIds, []);

  const overflowing = { ...fitting, id: "over", content: "x".repeat(contentChars + 1) };
  const rejected = planMemoryInjection([overflowing], options);
  assert.equal(rejected.context.count, 0);
  assert.deepEqual(rejected.alwaysOmittedIds, ["over"]);
  assert.equal(computeMemoryBudget([overflowing], options).alwaysOverBudget, true);
});

test("reference index reserves 24 chars, two lines and charges 48 chars per summary", () => {
  assert.equal(MEMORY_SYNC_PREFIX_RESERVE_CHARS, 24);
  assert.equal(MEMORY_INDEX_LINE_RESERVE, 2);
  assert.equal(MEMORY_INDEX_SUMMARY_CHARGE, 48);
  const options = { includeGlobal: true };
  const targetLine = MEMORY_INDEX_MAX_CHARS
    - MEMORY_INDEX_HEADER_CHARS
    - MEMORY_SYNC_PREFIX_RESERVE_CHARS
    - MEMORY_INDEX_SUMMARY_CHARGE;
  const base = memory({
    id: "ref", scope: "global", title: "T", mode: "on_demand",
    filePath: "", content: "short",
  });
  const pathChars = targetLine - Array.from(formatMemoryIndexLine(base)).length;
  const fitting = { ...base, filePath: "p".repeat(pathChars) };
  assert.equal(Array.from(formatMemoryIndexLine(fitting)).length, targetLine);
  const accepted = planMemoryInjection([fitting], options);
  assert.equal(accepted.context.count, 1);
  assert.deepEqual(accepted.indexOmittedIds, []);
  assert.equal(accepted.indexChars, MEMORY_INDEX_MAX_CHARS);
  assert.equal(accepted.indexLines, MEMORY_INDEX_LINE_RESERVE + 1);

  const overflowing = { ...fitting, filePath: "p".repeat(pathChars + 1) };
  const rejected = planMemoryInjection([overflowing], options);
  assert.equal(rejected.context.count, 0);
  assert.deepEqual(rejected.indexOmittedIds, ["ref"]);
  assert.equal(computeMemoryBudget([overflowing], options).indexOverBudget, true);

  // Summary length/content must not change the fixed 48-character accounting.
  const short = planMemoryInjection([{ ...fitting, content: "short" }], options);
  const long = planMemoryInjection([{ ...fitting, content: "长".repeat(5000) }], options);
  assert.equal(short.indexChars, long.indexChars);
  assert.equal(short.context.count, long.context.count);
});

test("reference index enforces the shared character budget with uniform entries", () => {
  const entries = Array.from({ length: 200 }, (_, index) => memory({
    id: `m${String(index).padStart(3, "0")}`,
    scope: "todo",
    scopeId: "todo-1",
    mode: "on_demand",
    title: "T",
    filePath: "",
    createdAt: new Date(Date.UTC(2026, 11, 1, 0, index)).toISOString(),
    updatedAt: new Date(Date.UTC(2026, 11, 1, 0, index)).toISOString(),
  }));
  const options = { todoId: "todo-1", includeGlobal: false };
  const charge = Array.from(formatMemoryIndexLine(entries[0])).length + MEMORY_INDEX_SUMMARY_CHARGE;
  const available = MEMORY_INDEX_MAX_CHARS
    - MEMORY_INDEX_HEADER_CHARS
    - MEMORY_SYNC_PREFIX_RESERVE_CHARS;
  const expectedAccepted = Math.min(
    MEMORY_INDEX_MAX_LINES - MEMORY_INDEX_LINE_RESERVE,
    Math.floor(available / charge),
  );
  const plan = planMemoryInjection(entries, options);
  assert.equal(plan.context.count, expectedAccepted);
  assert.equal(plan.indexLines, MEMORY_INDEX_LINE_RESERVE + entries.length);
  assert.equal(plan.indexOmittedIds.length, entries.length - expectedAccepted);
  assert.equal(
    plan.indexOmittedIds[0],
    `m${String(entries.length - 1 - expectedAccepted).padStart(3, "0")}`,
  );
  assert.equal(plan.omittedIds.length, entries.length - expectedAccepted);
  assert.equal(computeMemoryBudget(entries, options).indexOverBudget, true);
});

test("on-demand index rejects a single entry over the 6000 character budget", () => {
  const huge = memory({
    id: "huge",
    scope: "global",
    mode: "on_demand",
    filePath: "/tmp/" + "x".repeat(6100) + ".md",
  });
  const plan = planMemoryInjection([huge], { includeGlobal: true });
  assert.equal(plan.context.count, 0);
  assert.deepEqual(plan.omittedIds, ["huge"]);
  assert.equal(computeMemoryBudget([huge], { includeGlobal: true }).indexOverBudget, true);
});

test("budget warnings and drafts stay live without saving", () => {
  const base = [
    memory({ id: "long", scope: "project", scopeId: "p1", mode: "always", content: "x".repeat(600), updatedAt: "2026-12-01T02:00:00Z" }),
    memory({ id: "other", scope: "global", mode: "always", content: "y".repeat(400), updatedAt: "2026-12-01T01:00:00Z" }),
  ];
  const options = { projectId: "p1", includeGlobal: true };
  const before = computeMemoryBudget(base, options);
  assert.deepEqual(before.overSoftLimit.map((entry) => entry.id), ["long"]);
  assert.equal(before.alwaysOverBudget, false);

  const draft = withMemoryDraft(base, {
    scope: "project",
    scopeId: "p1",
    title: "Draft",
    mode: "always",
    content: "z".repeat(3000),
  });
  const after = computeMemoryBudget(draft, options);
  assert.equal(after.alwaysOverBudget, true);
  assert.equal(after.alwaysOmittedIds.length > 0, true);

  const edited = withMemoryDraft(base, {
    id: "other",
    scope: "global",
    scopeId: "global",
    title: "Global",
    mode: "on_demand",
    content: "short",
  });
  assert.equal(computeMemoryBudget(edited, options).alwaysOverBudget, false);
  assert.equal(normalizeMemoryMode(undefined), "on_demand");
  assert.equal(normalizeMemoryMode("always"), "always");
  assert.equal(memoryAlwaysCharCount("  abc  "), 3);
});

test("standalone project resolution requires one non-archived workspace match", () => {
  const project = (id, workspaceId, archived = false) => ({
    id, name: id, workspaceId, archived, isDefault: false,
  });
  const projects = [
    project("one", "ws-1"),
    project("archived-same", "ws-1", true),
    project("dup-a", "ws-2"),
    project("dup-b", "ws-2"),
    project("archived-only", "ws-3", true),
  ];
  assert.equal(projectForStandaloneWorkspace(projects, "ws-1")?.id, "one");
  assert.equal(projectForStandaloneWorkspace(projects, "ws-2"), undefined);
  assert.equal(projectForStandaloneWorkspace(projects, "ws-3"), undefined);
  assert.equal(projectForStandaloneWorkspace(projects, "missing"), undefined);
  assert.equal(projectForStandaloneWorkspace(projects, null), undefined);
  assert.equal(projectForStandaloneWorkspace(null, "ws-1"), undefined);
});

test("memory context parser keeps new fields and legacy transcript entries readable", () => {
  const parsed = parseMemoryContext({
    count: 2,
    scopes: { todo: 1, project: 1, global: 0 },
    items: [
      { id: "p", scope: "project", scopeId: "p1", title: "Project rule", mode: "always", preview: "body" },
      { id: "t", scope: "todo", scopeId: "t1", headline: "Legacy item", preview: "old preview" },
    ],
  });
  assert.equal(parsed.items[0].title, "Project rule");
  assert.equal(parsed.items[0].scopeId, "p1");
  assert.equal(parsed.items[0].mode, "always");
  assert.equal(parsed.items[1].headline, "Legacy item");
  assert.equal(parsed.items[1].title, "Legacy item");
  assert.equal(parsed.items[1].mode, undefined);
  assert.equal(formatMemoryScopeSummary(parsed.scopes), "本 Todo 1 · 项目 1");

  const legacy = parseMemoryContext({
    count: 1,
    scopes: { todo: 0, group: 1, agent: 0, global: 0 },
    items: [{ id: "g", scope: "group", headline: "旧小组记忆", preview: "旧小组记忆" }],
  });
  assert.equal(legacy.items[0].scope, "group");
  assert.equal(legacy.items[0].title, "旧小组记忆");
  assert.equal(formatMemoryScopeSummary(legacy.scopes), "小组共享 1");
});

test("standalone session selection includes only the uniquely matched project and global memories", () => {
  const projects = [{ id: "p1", name: "Alpha", workspaceId: "ws-1", archived: false, isDefault: false }];
  const project = projectForStandaloneWorkspace(projects, "ws-1");
  const entries = [
    memory({ id: "p1-m", scope: "project", scopeId: project.id, title: "Project", mode: "always" }),
    memory({ id: "p2-m", scope: "project", scopeId: "p2", title: "Other", mode: "always" }),
    memory({ id: "g", scope: "global", title: "Global", mode: "on_demand" }),
  ];
  const selected = planMemoryInjection(entries, { projectId: project.id }).context;
  assert.deepEqual(selected.items.map((item) => item.id), ["p1-m", "g"]);
});

test("zero memory snapshots stay visible and the latest snapshot wins", () => {
  const cleared = parseMemoryContext({
    count: 0,
    scopes: { todo: 0, project: 0, global: 0 },
    items: [],
  });
  assert.deepEqual(cleared, {
    count: 0,
    scopes: { todo: 0, project: 0, global: 0 },
    items: [],
  });
  assert.equal(parseMemoryContext({}), undefined);

  const filled = {
    id: "n1", sessionId: "s", seq: 1, kind: "notice", data: {
      memoryContext: {
        count: 1,
        scopes: { todo: 1, project: 0, global: 0 },
        items: [{ id: "m1", scope: "todo", scopeId: "t1", title: "Rule", mode: "always", preview: "Rule" }],
      },
    },
  };
  const empty = {
    id: "n2", sessionId: "s", seq: 2, kind: "notice", data: {
      memoryContext: { count: 0, scopes: { todo: 0, project: 0, global: 0 }, items: [] },
    },
  };
  assert.equal(findSessionMemoryContext([filled, empty]).count, 0);
  assert.equal(findSessionMemoryContext([empty, filled]).count, 0);
  assert.equal(findSessionMemoryContext([filled]).items[0].title, "Rule");
  assert.equal(findSessionMemoryContext([{ ...empty, data: { memoryContext: {} } }]), undefined);
});
