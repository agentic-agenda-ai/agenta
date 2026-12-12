import assert from "node:assert/strict";
import { test } from "node:test";
import { findThreadText } from "../src/lib/thread-find.ts";
import { getConversationScrollPosition, saveConversationScrollPosition } from "../src/lib/conversation-scroll.ts";

test("find preserves UTF-16 offsets through dotted I, Greek sigma and emoji", () => {
  assert.deepEqual(findThreadText("😀İstanbul, istanbul", "istanbul"), [
    { offset: 2, length: 8 }, { offset: 12, length: 8 },
  ]);
  assert.deepEqual(findThreadText("ΟΣ οσ", "οσ"), [{ offset: 0, length: 2 }, { offset: 3, length: 2 }]);
});

test("find accepts keyboard quote variants and matches literal punctuation", () => {
  assert.deepEqual(findThreadText('It’s “done”', `it's "done"`), [{ offset: 0, length: 11 }]);
  assert.deepEqual(findThreadText("value (x.*) [y]\\z", " (x.*) [y]\\z "), [{ offset: 6, length: 11 }]);
});

test("find reports non-overlapping matches and the actual span of whitespace", () => {
  assert.deepEqual(findThreadText("aa aa AAA", "aa"), [0, 3, 6].map((offset) => ({ offset, length: 2 })));
  assert.deepEqual(findThreadText("new\t \nline new line", "new line"), [
    { offset: 0, length: 10 }, { offset: 11, length: 8 },
  ]);
  assert.deepEqual(findThreadText("a b c", " \t\n"), []);
});

test("timeline positions keep view-specific anchors and evict least recently used records", () => {
  for (let i = 0; i < 100; i++) {
    saveConversationScrollPosition(`thread-${i}:inline`, { scrollTop: i, following: false });
  }
  const anchored = { scrollTop: 75, following: false, anchor: { rowId: "msg-9", offset: -4 } };
  saveConversationScrollPosition("thread-0:inline", anchored);
  saveConversationScrollPosition("thread-0:execution", { scrollTop: 0, following: true });
  assert.equal(getConversationScrollPosition("thread-1:inline"), undefined);
  assert.deepEqual(getConversationScrollPosition("thread-0:inline"), anchored);
  assert.equal(getConversationScrollPosition("thread-0:execution")?.following, true);
});
