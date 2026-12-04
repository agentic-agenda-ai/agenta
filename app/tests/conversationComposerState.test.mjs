import assert from "node:assert/strict";
import { test } from "node:test";
import { findPendingQuestion, shouldQueueFollowup } from "../src/components/conversation-composer-state.ts";

const emptyQueue = { messages: [], paused: false, sendingId: null, error: null };
const queued = { ...emptyQueue, messages: [{ id: "queued", text: "Older prompt", attachmentNames: [] }] };

test("ordinary follow-ups join an existing queue even while the session is idle", () => {
  assert.equal(shouldQueueFollowup(false, emptyQueue), false);
  assert.equal(shouldQueueFollowup(false, { ...emptyQueue, paused: true }), false);
  assert.equal(shouldQueueFollowup(false, queued), true);
  assert.equal(shouldQueueFollowup(false, { ...queued, paused: true }), true);
  assert.equal(shouldQueueFollowup(false, { ...queued, sendingId: "queued" }), true);
  assert.equal(shouldQueueFollowup(true, emptyQueue), true);
  assert.equal(shouldQueueFollowup(true, undefined), true);
});

const session = { id: "session", turnId: "active-turn" };
const requested = (requestId, turnId) => ({ sessionId: session.id, kind: "question_requested", data: { requestId, turnId } });
const completed = (turnId) => ({ sessionId: session.id, kind: "turn_completed", data: { turn: { id: turnId } } });
const previous = requested("old-request", "stopped-turn");
const active = requested("active-request", session.turnId);

test("a new turn ignores unresolved questions left by an interrupted turn", () => {
  assert.equal(findPendingQuestion([previous], session), undefined);
  assert.equal(findPendingQuestion([previous, { ...active, sessionId: "other" }], session), undefined);
});

test("an unrelated completion cannot hide an active question", () => {
  const events = [previous, active, completed("unrelated-turn")];
  const resolved = { sessionId: session.id, kind: "question_resolved", data: { requestId: "active-request" } };
  assert.equal(findPendingQuestion(events, session), active);
  assert.equal(findPendingQuestion([...events, resolved], session), undefined);
  assert.equal(findPendingQuestion([...events, completed(session.turnId)], session), undefined);
});

test("transcripts without turn IDs still use the latest completion as a boundary", () => {
  const legacy = requested("legacy-request");
  const legacySession = { ...session, turnId: null };
  assert.equal(findPendingQuestion([completed("old-turn"), legacy], legacySession), legacy);
  assert.equal(findPendingQuestion([legacy, completed()], legacySession), undefined);
  assert.equal(findPendingQuestion([active, completed()], session), undefined);
});

test("after a stop, a fresh message can continue ahead of the explicitly paused queue", () => {
  const paused = { ...queued, paused: true };
  assert.equal(shouldQueueFollowup(false, paused, "interrupted"), false);
  assert.equal(shouldQueueFollowup(true, paused, "interrupted"), true);
  assert.equal(shouldQueueFollowup(false, { ...paused, sendingId: "queued" }, "interrupted"), true);
  assert.equal(shouldQueueFollowup(false, paused, "waiting_input"), true);
});
