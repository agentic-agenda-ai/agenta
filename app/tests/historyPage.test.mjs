import assert from "node:assert/strict";
import test from "node:test";
import { historyRequest, mergeEvents, readOlder } from "../src/lib/historyPage.ts";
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
