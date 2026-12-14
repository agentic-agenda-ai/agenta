import assert from "node:assert/strict";
import test from "node:test";
import {
  addOptimisticMessage,
  clearOptimisticMessages,
  findAsyncFailedOptimisticMessages,
  getOptimisticMessages,
  hasUnmatchedOptimisticMessages,
  markOptimisticMessageFailed,
  latestSendOutcome,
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

test("failed optimistic entries do not keep busy state and async runtime failures are detected cleanly", () => {
  clearOptimisticMessages("sess-fail");
  const draftSnapshot = {
    text: "retryable prompt",
    context: [],
    files: [],
  };
  const id = addOptimisticMessage("sess-fail", {
    text: "retryable prompt",
    attachments: [],
    afterSeq: 10,
    draftKey: '["session","sess-fail"]',
    draftSnapshot,
  });

  // Retrying transient error (willRetry: true) must NOT trigger async failure recovery.
  assert.deepEqual(
    findAsyncFailedOptimisticMessages(
      getOptimisticMessages("sess-fail"),
      [{ id: "e11", sessionId: "sess-fail", seq: 11, kind: "error", data: { willRetry: true }, text: "503 retry" }],
      "running",
    ),
    [],
  );

  // Terminal non-retrying error + failed status IS detected with extracted error text.
  const failedMatches = findAsyncFailedOptimisticMessages(
    getOptimisticMessages("sess-fail"),
    [
      {
        id: "e12",
        sessionId: "sess-fail",
        seq: 12,
        kind: "error",
        data: null,
        text: "运行时出错：session/load 失败：Authentication required",
      },
      { id: "e13", sessionId: "sess-fail", seq: 13, kind: "status", status: "failed" },
    ],
    "failed",
  );
  assert.equal(failedMatches.length, 1);
  assert.equal(failedMatches[0].entry.id, id);
  assert.equal(failedMatches[0].error, "运行时出错：session/load 失败：Authentication required");

  // Once marked failed, it no longer keeps displayBusy / composer-stop active.
  markOptimisticMessageFailed("sess-fail", id, failedMatches[0].error);
  assert.equal(hasUnmatchedOptimisticMessages(getOptimisticMessages("sess-fail"), []), false);

  const wakeupEvent = {
    id: "ev-wake",
    sessionId: "sess-fail",
    seq: 14,
    kind: "user_message",
    text: "Check CI",
    data: { scheduledFollowup: true, routineId: "r1" },
    createdAt: "2026-12-08T10:01:00Z",
  };
  assert.equal(latestSendOutcome([wakeupEvent]).deliveredSeq, 0);
});
