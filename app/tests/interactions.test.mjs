import assert from "node:assert/strict";
import { test } from "node:test";
import {
  interactionStatusInEvents,
  isInteractionExpired,
  isInteractionResolved,
  readInteraction,
} from "../src/lib/interactions.ts";

test("interaction markers validate ids, durability and state", () => {
  assert.deepEqual(readInteraction({
    interaction: { id: "req-1", durability: "ephemeral_rpc", state: "opened" },
  }), { id: "req-1", durability: "ephemeral_rpc", state: "opened" });
  assert.deepEqual(readInteraction({
    interaction: { id: "req-2", durability: "durable", state: "resolved", outcome: "expired" },
  }), { id: "req-2", durability: "durable", state: "resolved", outcome: "expired" });
  assert.equal(readInteraction({ interaction: { id: "", state: "opened" } }), undefined);
  assert.equal(readInteraction({ interaction: { id: "req", state: "pending" } }), undefined);
  assert.equal(readInteraction(null), undefined);
  assert.equal(readInteraction({ state: "opened" }), undefined);
});

test("latest interaction state tracks native approvals and questions", () => {
  const events = [
    { sessionId: "s", seq: 1, kind: "question_requested", data: { requestId: "q1", interaction: { id: "q1", durability: "ephemeral_rpc", state: "opened" } } },
    { sessionId: "s", seq: 2, kind: "approval_requested", data: { id: "a1", interaction: { id: "a1", durability: "ephemeral_rpc", state: "opened" } } },
    { sessionId: "s", seq: 3, kind: "question_resolved", data: { requestId: "q1", outcome: "expired", interaction: { id: "q1", durability: "ephemeral_rpc", state: "resolved", outcome: "expired" } } },
    { sessionId: "s", seq: 4, kind: "approval_resolved", data: { approvalId: "a1", decision: "expired", interaction: { id: "a1", durability: "ephemeral_rpc", state: "resolved", outcome: "expired" } } },
  ];
  assert.deepEqual(interactionStatusInEvents(events, "s", "q1"), { state: "resolved", outcome: "expired" });
  assert.equal(isInteractionResolved(events, "s", "q1"), true);
  assert.equal(isInteractionExpired(events, "s", "q1"), true);
  assert.equal(isInteractionExpired(events, "s", "a1"), true);
  assert.equal(isInteractionResolved(events, "s", "missing"), false);
  assert.equal(isInteractionResolved(events, "other", "q1"), false);
});

test("a resolved interaction can be signalled on any existing event", () => {
  const events = [
    { sessionId: "s", seq: 1, kind: "question_requested", data: { requestId: "native-q", interaction: { id: "i-1", durability: "ephemeral_rpc", state: "opened" } } },
    { sessionId: "s", seq: 2, kind: "status", status: "failed", data: { interaction: { id: "i-1", durability: "ephemeral_rpc", state: "resolved", outcome: "expired" } } },
  ];
  assert.deepEqual(interactionStatusInEvents(events, "s", "i-1"), { state: "resolved", outcome: "expired" });
  assert.equal(isInteractionResolved(events, "s", "i-1"), true);
  assert.equal(isInteractionResolved(events, "s", "native-q"), false);
});

test("a resolved question does not dismiss a same-numbered command approval", () => {
  const events = [
    { sessionId: "s", kind: "approval_requested", data: { id: "1" } },
    { sessionId: "s", kind: "question_resolved", data: { requestId: "1", outcome: "expired" } },
  ];
  assert.equal(isInteractionResolved(events, "s", "1", "approval"), false);
  assert.equal(isInteractionResolved(events, "s", "1", "question"), true);
});
