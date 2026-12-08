import assert from "node:assert/strict";
import test from "node:test";
import {
  addOptimisticMessage,
  clearOptimisticMessages,
  getOptimisticMessages,
  hasUnmatchedOptimisticMessages,
  matchedOptimisticIds,
  reconcileOptimisticMessages,
  removeOptimisticMessage,
  updateOptimisticMessageText,
} from "../src/lib/optimisticSend.ts";

function userEvent(seq, text, attachments = []) {
  return {
    id: `ev-${seq}`,
    sessionId: "sess-1",
    seq,
    kind: "user_message",
    text,
    data: attachments.length ? { attachments } : null,
    createdAt: "2026-12-08T10:00:00Z",
  };
}

test("optimistic send lifecycle matches persisted user_message 1-to-1 and supports text updates", () => {
  clearOptimisticMessages("sess-1");
  const id1 = addOptimisticMessage("sess-1", {
    text: "ping",
    attachments: [{ name: "a.png", mimeType: "image/png" }],
    afterSeq: 10,
  });
  const id2 = addOptimisticMessage("sess-1", {
    text: "ping",
    attachments: [{ name: "b.png", mimeType: "image/png" }],
    afterSeq: 10,
  });
  assert.equal(getOptimisticMessages("sess-1").length, 2);

  // One matching event reconciles exactly one optimistic entry.
  reconcileOptimisticMessages("sess-1", [
    userEvent(10, "ping", [{ name: "old.png", mimeType: "image/png" }]),
    userEvent(11, "ping", [{ name: "a.png", mimeType: "image/png" }]),
  ]);
  assert.deepEqual(
    getOptimisticMessages("sess-1").map((entry) => entry.id),
    [id2],
  );

  updateOptimisticMessageText("sess-1", id2, "ping with excerpt");
  assert.equal(getOptimisticMessages("sess-1")[0].text, "ping with excerpt");

  // Wrong attachment count or earlier seq does not match.
  assert.equal(
    matchedOptimisticIds(getOptimisticMessages("sess-1"), [
      userEvent(12, "ping with excerpt", []),
    ]).size,
    0,
  );

  reconcileOptimisticMessages("sess-1", [
    userEvent(12, "ping with excerpt", [{ name: "b.png", mimeType: "image/png" }]),
  ]);
  assert.equal(getOptimisticMessages("sess-1").length, 0);

  const id3 = addOptimisticMessage("sess-1", {
    text: "will fail",
    attachments: [],
    afterSeq: 12,
  });
  removeOptimisticMessage("sess-1", id3);
  assert.equal(getOptimisticMessages("sess-1").length, 0);
});

test("hasUnmatchedOptimisticMessages flips immediately on add and clears on match or rollback", () => {
  clearOptimisticMessages("sess-2");
  assert.equal(hasUnmatchedOptimisticMessages(getOptimisticMessages("sess-2"), undefined), false);

  const id = addOptimisticMessage("sess-2", {
    text: "hello world",
    attachments: [],
    afterSeq: 4,
  });
  assert.equal(hasUnmatchedOptimisticMessages(getOptimisticMessages("sess-2"), undefined), true);
  assert.equal(
    hasUnmatchedOptimisticMessages(getOptimisticMessages("sess-2"), [userEvent(4, "earlier")]),
    true,
  );
  assert.equal(
    hasUnmatchedOptimisticMessages(getOptimisticMessages("sess-2"), [userEvent(5, "hello world")]),
    false,
  );

  removeOptimisticMessage("sess-2", id);
  assert.equal(hasUnmatchedOptimisticMessages(getOptimisticMessages("sess-2"), []), false);
});
