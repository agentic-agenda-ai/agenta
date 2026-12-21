import assert from "node:assert/strict";
import test from "node:test";
import {
  computeMemoryBudget,
  findSessionMemoryContext,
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

test("on-demand index reserves the header line and enforces the 199-entry budget", () => {
  const entries = Array.from({ length: 200 }, (_, index) => memory({
    id: `m${index}`,
    scope: "todo",
    scopeId: "todo-1",
    mode: "on_demand",
    title: "T",
    filePath: "",
    createdAt: new Date(Date.UTC(2026, 11, 1, 0, index)).toISOString(),
    updatedAt: new Date(Date.UTC(2026, 11, 1, 0, index)).toISOString(),
  }));
  const plan = planMemoryInjection(entries, { todoId: "todo-1", includeGlobal: false });
  assert.equal(plan.context.count, 199);
  assert.equal(plan.indexLines, 201);
  assert.deepEqual(plan.indexOmittedIds, ["m0"]);
  assert.ok(plan.indexChars < 6000);
  const budget = computeMemoryBudget(entries, { todoId: "todo-1", includeGlobal: false });
  assert.equal(budget.indexOverBudget, true);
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
