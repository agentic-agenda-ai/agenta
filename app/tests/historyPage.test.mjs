import assert from "node:assert/strict";
import test from "node:test";
import { historyRequest, mergeEvents, readOlder, visibleConversationEvents } from "../src/lib/historyPage.ts";
import { hideTodos } from "../src/lib/workSnapshot.ts";

const events = (...seqs) => seqs.map(seq => ({ seq }));

test("cold history is bounded but reconnect backfills every event after the cursor", () => {
  assert.deepEqual(historyRequest("s"), { sessionId: "s", afterSeq: 0, pageSize: 400 });
  assert.deepEqual(historyRequest("s", 0), { sessionId: "s", afterSeq: 0 });
  assert.deepEqual(historyRequest("s", 31), { sessionId: "s", afterSeq: 31 });
});

test("overlapping socket events survive prepend and reconnect exactly once", () => {
  const initial = mergeEvents(events(9, 10), events(7, 8, 9));
  const prior = mergeEvents(initial, events(5, 6));
  assert.deepEqual(mergeEvents(prior, events(9, 10, 11)), events(5, 6, 7, 8, 9, 10, 11));
});

test("read one variable-sized page or reach an older target without gaps", async () => {
  const read = async ({ beforeSeq }) => ({ 10: events(8, 9), 8: events(7), 7: events(5, 6) })[beforeSeq];
  assert.deepEqual(await readOlder("s", 10, undefined, read), { start: 8, events: events(8, 9) });
  assert.deepEqual(await readOlder("s", 10, 6, read), { start: 5, events: events(5, 6, 7, 8, 9) });
  assert.deepEqual(await readOlder("s", 5, 1, async () => []), { start: 1, events: [] });
  await assert.rejects(readOlder("s", 10, 1, async () => events(10)), /cursor/);
});

test("pending removal hides only owned data and rollback reveals concurrent edits", () => {
  const snapshot = {
    todos: [{ id: "a" }, { id: "b" }],
    memories: [{ scope: "todo", scopeId: "a" }, { scope: "agent", scopeId: "a" }],
    routines: [{ todoId: "a" }, { todoId: "b" }],
  };
  assert.deepEqual(hideTodos(snapshot, new Set(["a"])), {
    todos: [{ id: "b" }], memories: [{ scope: "agent", scopeId: "a" }], routines: [{ todoId: "b" }],
  });
  snapshot.todos[0].title = "newer";
  const restored = hideTodos(snapshot, new Set());
  assert.equal(restored.todos[0].title, "newer");
  assert.equal(restored.memories.length, 2);
});

test("turn paging crosses tool-only pages and ignores system messages and rewound prompts", async () => {
  const prompt = (seq, data) => ({ seq, kind: "user_message", data });
  const cut = seq => ({ seq, kind: "notice", data: { historyRewind: { afterSeq: seq - 2, beforeSeq: seq - 1 } } });
  const pages = {
    12: [prompt(10, { autoResume: true }), prompt(11)],
    10: events(8, 9),
    8: [prompt(6, { delegationFollowup: true }), prompt(7, { scheduledFollowup: true })],
    6: [prompt(4), cut(5)],
    4: [prompt(2, { attachments: [{ name: "only.png" }] }), ...events(3)],
  };
  const cursors = [];
  const page = await readOlder("s", 12, "turn", async ({ beforeSeq }) => {
    cursors.push(beforeSeq);
    return pages[beforeSeq];
  }, [cut(12)]);
  assert.deepEqual(cursors, [12, 10, 8, 6, 4]);
  assert.equal(page.start, 2);
  assert.deepEqual(visibleConversationEvents([...page.events, cut(12)]).map(e => e.seq), [2, 3, 6, 7, 8, 9, 10]);
  assert.deepEqual(page.events.map(e => e.seq), [2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
});

test("turn paging terminates on sparse history without a visible user message", async () => {
  const result = await readOlder("s", 10, "turn", async ({ beforeSeq }) => beforeSeq === 10 ? events(4, 9) : []);
  assert.deepEqual(result, { start: 1, events: events(4, 9) });
});
