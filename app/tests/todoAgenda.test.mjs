import assert from "node:assert/strict";
import { test } from "node:test";
import { matchesTodoSearch, sortTodos, todayTodos, todoSearchTerms, upcomingTodos } from "../src/lib/todoAgenda.ts";

const now = new Date(2026, 11, 4, 13);
const early = new Date(2026, 11, 4, 9).toISOString();
const later = new Date(2026, 11, 4, 16).toISOString();
const tomorrow = new Date(2026, 11, 5).toISOString();
const todo = (id, fields = {}) => ({
  id, status: "ready", title: id, description: "", doneWhen: "", needsMeReason: null,
  tags: [], source: null, priority: "medium", dueAt: null, updatedAt: later,
  ...fields,
});

test("Today shows elapsed exact deadlines, upcoming deadlines, and follow-ups separately", () => {
  const todos = [todo("overdue", { dueAt: early }), todo("today", { dueAt: later }),
    todo("followup"), todo("paused"), todo("future", { dueAt: tomorrow }),
    todo("done", { status: "done", dueAt: early }), todo("archive", { status: "archived", dueAt: early })];
  const expected = [
    ["overdue", { bucket: "overdue", at: Date.parse(early) }],
    ["today", { bucket: "today", at: Date.parse(later) }],
    ["followup", { bucket: "followup", at: Date.parse(early) }],
  ];
  assert.deepEqual([...todayTodos(todos, [
    { todoId: "followup", enabled: true, nextRunAt: later },
    { todoId: "followup", enabled: true, nextRunAt: early },
    { todoId: "paused", enabled: false, nextRunAt: later },
    { todoId: "done", enabled: true, nextRunAt: later },
    { todoId: "today", enabled: true, nextRunAt: later },
  ], now)], expected);
});

test("sorting by deadline keeps timestamp order ahead of urgency and missing dates", () => {
  const todos = [todo("new", { priority: "urgent", updatedAt: tomorrow }), todo("later", { dueAt: later }),
    todo("early", { dueAt: early, priority: "low", updatedAt: early })];
  assert.deepEqual(sortTodos(todos, "due").map(({ id }) => id), ["early", "later", "new"]);
  assert.deepEqual(sortTodos(todos, "priority").map(({ id }) => id), ["new", "later", "early"]);
  assert.deepEqual(todos.map(({ id }) => id), ["new", "later", "early"]);
});

test("search matches terms across completion criteria, sources, blockers, and tags", () => {
  const item = todo("分析ＡＢＣ", { doneWhen: "验证　截图", needsMeReason: "等回执", tags: ["发布"],
    source: { label: "GitHub", url: "https://example.test/pull/8" } });
  assert(matchesTodoSearch(item, todoSearchTerms("ABC  截图 GitHub 发布 等回执")));
  assert(matchesTodoSearch(item, todoSearchTerms("pull/8 验证")));
  assert(!matchesTodoSearch(item, todoSearchTerms("截图 结果不存在")));
});

test("All Todos search finds the ID copied from a group receipt", () => {
  const item = todo("88a5a784-b16d-4fb1-ad54-ea4b9c1e7301", { title: "记录一个问题" });
  assert(matchesTodoSearch(item, todoSearchTerms(item.id)));
});

test("PLAN-01 Chinese separators work with full-width words and preserve PR syntax", () => {
  const item = todo("发布 ＳＤＫ", { tags: ["移动端"], source: { url: "https://example.test/pull/8#checks" } });
  assert(matchesTodoSearch(item, todoSearchTerms("发布、sdk；移动端，pull/8#checks。")));
  assert(!matchesTodoSearch(item, todoSearchTerms("发布、桌面端")));
  assert.deepEqual(todoSearchTerms("、；，。　"), []);
});

test("PLAN-02 search finds a plan step across existing terms", () => {
  const item = todo("发布客户端", { plan: [{ title: "收集签名回执" }] });
  assert(matchesTodoSearch(item, todoSearchTerms("客户端 签名回执")));
  assert(!matchesTodoSearch(item, todoSearchTerms("客户端 审计回执")));
});

test("Today includes planned starts on the local day without treating them as deadlines", () => {
  const entries = todayTodos([
    todo("start", { plannedStartAt: later, dueAt: tomorrow }),
    todo("future", { plannedStartAt: tomorrow }),
    todo("previous", { status: "in_progress", plannedStartAt: new Date(2026, 11, 3).toISOString() }),
    todo("complete", { status: "done", plannedStartAt: early }),
    todo("both", { plannedStartAt: later, dueAt: later }),
  ], [], now);
  assert.deepEqual([...entries], [
    ["start", { bucket: "planned", at: Date.parse(later) }],
    ["both", { bucket: "today", at: Date.parse(later) }],
  ]);
});

test("PLAN-10 a start missed earlier today differs from one due now or already running", () => {
  const at = now.getTime();
  assert.deepEqual([...todayTodos([
    todo("elapsed", { plannedStartAt: early }),
    todo("exact", { plannedStartAt: now.toISOString() }),
    todo("started", { status: "in_progress", plannedStartAt: early }),
    todo("deadline", { plannedStartAt: early, dueAt: now.toISOString() }),
  ], [], now)], [
    ["elapsed", { bucket: "missed_start", at: Date.parse(early) }],
    ["exact", { bucket: "planned", at }],
    ["started", { bucket: "planned", at: Date.parse(early) }],
    ["deadline", { bucket: "overdue", at, missedStart: true }],
  ]);
});

test("Today carries forward missed starts for Todos still waiting to begin", () => {
  const yesterday = new Date(2026, 11, 3, 9).toISOString();
  const missed = Date.parse(yesterday);
  const todos = [
    todo("ready", { plannedStartAt: yesterday }),
    todo("unscheduled", { status: "unscheduled", plannedStartAt: yesterday }),
    ...["in_progress", "blocked", "needs_me", "done", "archived"].map((status) =>
      todo(status, { status, plannedStartAt: yesterday })),
  ];
  const expected = [
    ["ready", { bucket: "missed_start", at: missed }],
    ["unscheduled", { bucket: "missed_start", at: missed }],
  ];
  assert.deepEqual([...todayTodos(todos, [], now)], expected);
  assert.deepEqual([...todayTodos(todos, [], new Date(2026, 11, 7, 13))], expected);
});

test("Today shows a missed start once, with deadline and follow-up buckets taking priority", () => {
  const yesterday = new Date(2026, 11, 3, 9).toISOString();
  const entries = todayTodos([
    todo("overdue", { plannedStartAt: yesterday, dueAt: early }),
    todo("due", { plannedStartAt: yesterday, dueAt: later }),
    todo("followup", { plannedStartAt: yesterday, dueAt: tomorrow }),
  ], [
    { todoId: "overdue", enabled: true, nextRunAt: later },
    { todoId: "due", enabled: true, nextRunAt: early },
    { todoId: "followup", enabled: true, nextRunAt: early },
    { todoId: "followup", enabled: true, nextRunAt: later },
  ], now);
  assert.deepEqual([...entries], [
    ["overdue", { bucket: "overdue", at: Date.parse(early), missedStart: true }],
    ["due", { bucket: "today", at: Date.parse(later), missedStart: true }],
    ["followup", { bucket: "followup", at: Date.parse(early), missedStart: true }],
  ]);
});

test("Upcoming starts at the next local day and uses the first future event per open Todo", () => {
  const laterTomorrow = new Date(2026, 11, 5, 14).toISOString();
  const entries = upcomingTodos([
    todo("planned", { plannedStartAt: tomorrow, dueAt: laterTomorrow }),
    todo("deadline", { plannedStartAt: early, dueAt: tomorrow }),
    todo("followup", { dueAt: early }),
    todo("today", { plannedStartAt: later }),
    todo("archived", { status: "archived", plannedStartAt: tomorrow }),
  ], [
    { todoId: "planned", enabled: true, nextRunAt: laterTomorrow },
    { todoId: "followup", enabled: true, nextRunAt: tomorrow },
    { todoId: "today", enabled: false, nextRunAt: tomorrow },
  ], now);
  assert.deepEqual([...entries], [
    ["planned", { bucket: "planned", at: Date.parse(tomorrow) }],
    ["deadline", { bucket: "today", at: Date.parse(tomorrow) }],
    ["followup", { bucket: "followup", at: Date.parse(tomorrow) }],
  ]);
});
