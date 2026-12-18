import assert from "node:assert/strict";
import { test } from "node:test";
import {
  findPendingQuestion,
  isPromptDeliveredQuestion,
  isTextOnlyQuestion,
  shouldQueueFollowup,
  steerableTurnId,
} from "../src/components/conversation-composer-state.ts";
import { runtimeCapabilities } from "../src/lib/runtimeCapabilities.ts";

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

test("Codex can steer a running turn after recovery, but cannot steer while starting", () => {
  const codex = { ...session, runtime: "codex", status: "running" };
  assert.equal(steerableTurnId({ ...codex, status: "starting" }, [], false), undefined);
  assert.equal(steerableTurnId({ ...codex, status: "interrupted" }, [], false), undefined);
  assert.equal(steerableTurnId({ ...codex, turnId: null }, [], false), undefined);
  assert.equal(steerableTurnId({ ...codex, pendingApproval: { id: "approval" } }, [], false), undefined);
  assert.equal(steerableTurnId(codex, [], true), undefined);
  assert.equal(steerableTurnId(codex, [], false), session.turnId);
  assert.equal(steerableTurnId({ ...codex, runtime: "antigravity", turnId: null }, [], false), "acp-interrupt");
});

test("Codex steer follows the session turn and ignores completion from another turn", () => {
  const codex = { ...session, runtime: "codex", status: "running", eventCount: 3 };
  const started = (id, seq) => ({ ...completed(id), kind: "turn_started", seq });
  const current = started(codex.turnId, 2);
  const finished = { ...completed(codex.turnId), seq: 4 };
  assert.equal(steerableTurnId(codex, [current, completed("older")], false), codex.turnId);
  assert.equal(steerableTurnId(codex, [current, finished], false), undefined);
  assert.equal(steerableTurnId(codex, [current, started("next", 5)], false), undefined);
  assert.equal(steerableTurnId({ ...codex, turnId: "next", eventCount: 6 }, [finished, started("next", 5)], false), "next");
});

test("steering follows runtime capabilities instead of runtime names", () => {
  const running = { ...session, runtime: "codex", status: "running", turnId: "turn-1" };
  assert.equal(steerableTurnId(running, [], false, { ...runtimeCapabilities("codex"), midTurnSteer: false }), undefined);
  const antigravity = { ...running, runtime: "antigravity" };
  assert.equal(steerableTurnId(antigravity, [], false, runtimeCapabilities("antigravity")), "acp-interrupt");
  assert.equal(steerableTurnId(antigravity, [], false, { ...runtimeCapabilities("antigravity"), midTurnSteer: true }), "turn-1");
});

test("expired interaction resolutions clear native questions", () => {
  const asked = {
    sessionId: session.id,
    kind: "question_requested",
    data: {
      requestId: "q1",
      turnId: session.turnId,
      interaction: { id: "q1", durability: "ephemeral_rpc", state: "opened" },
    },
  };
  assert.equal(findPendingQuestion([asked], session), asked);
  const expired = {
    sessionId: session.id,
    kind: "question_resolved",
    data: {
      requestId: "q1",
      outcome: "expired",
      interaction: { id: "q1", durability: "ephemeral_rpc", state: "resolved", outcome: "expired" },
    },
  };
  assert.equal(findPendingQuestion([asked, expired], session), undefined);
  const unrelated = { ...expired, kind: "approval_resolved" };
  assert.equal(findPendingQuestion([asked, unrelated], session), asked);

  // The resolution may be attached to any existing event and reference the
  // interaction id rather than the provider request id.
  const askedWithInteraction = {
    sessionId: session.id,
    kind: "question_requested",
    data: {
      requestId: "provider-2",
      turnId: session.turnId,
      interaction: { id: "interaction-2", durability: "ephemeral_rpc", state: "opened" },
    },
  };
  const resolvedElsewhere = {
    sessionId: session.id,
    kind: "status",
    status: "failed",
    data: { interaction: { id: "interaction-2", durability: "ephemeral_rpc", state: "resolved", outcome: "expired" } },
  };
  assert.equal(findPendingQuestion([askedWithInteraction, resolvedElsewhere], session), undefined);
  assert.equal(findPendingQuestion([askedWithInteraction, { ...resolvedElsewhere, sessionId: "other" }], session), askedWithInteraction);
});

test("a daemon restart expires native questions without an explicit resolution event", () => {
  const asked = {
    sessionId: session.id,
    kind: "question_requested",
    data: { requestId: "q-before-restart", turnId: session.turnId },
  };
  const restart = { sessionId: session.id, kind: "notice", data: { interruption: "daemonRestart" } };
  assert.equal(findPendingQuestion([asked, restart], session), undefined);
  const askedAfter = {
    sessionId: session.id,
    kind: "question_requested",
    data: { requestId: "q-after-restart", turnId: session.turnId },
  };
  assert.equal(findPendingQuestion([asked, restart, askedAfter], session), askedAfter);
  const promptQuestion = {
    sessionId: session.id,
    kind: "question_requested",
    data: { requestId: "prompt-q", turnId: session.turnId, delivery: "prompt", blocking: true },
  };
  assert.equal(findPendingQuestion([promptQuestion, restart], { id: session.id, turnId: null }), promptQuestion);
});

test("prompt-delivered ACP questions survive waitingQuestion turn_completed and clear on resolution or new turn", () => {
  const idle = { id: session.id, turnId: null };
  const promptQuestion = {
    sessionId: session.id,
    kind: "question_requested",
    data: {
      requestId: "call_ask",
      turnId: "acp-1",
      blocking: true,
      delivery: "prompt",
      textOnly: true,
    },
  };
  const waitingDone = {
    sessionId: session.id,
    kind: "turn_completed",
    status: "end_turn",
    data: { turn: { id: "acp-1" }, waitingQuestion: true },
  };
  const mediaRejectedDone = {
    sessionId: session.id,
    kind: "turn_completed",
    status: "end_turn",
    data: { turn: { id: "acp-2" }, waitingQuestion: true, mediaRejected: true },
  };
  const baseEvents = [promptQuestion, waitingDone];
  assert.equal(findPendingQuestion(baseEvents, idle), promptQuestion);
  assert.equal(isPromptDeliveredQuestion(promptQuestion), true);
  assert.equal(isTextOnlyQuestion(promptQuestion), true);

  // Provider media-rejection on a second turn preserves the underlying prompt question.
  assert.equal(
    findPendingQuestion([
      ...baseEvents,
      { sessionId: session.id, kind: "turn_started", data: { turn: { id: "acp-2" } } },
      mediaRejectedDone,
    ], idle),
    promptQuestion,
  );

  // Resolved or clean new turn clears it.
  assert.equal(
    findPendingQuestion([...baseEvents, { sessionId: session.id, kind: "question_resolved", data: { requestId: "call_ask" } }], idle),
    undefined,
  );
  assert.equal(
    findPendingQuestion([...baseEvents, { sessionId: session.id, kind: "turn_started", data: { turn: { id: "acp-3" } } }], idle),
    undefined,
  );
  assert.equal(
    findPendingQuestion([...baseEvents, completed("acp-3")], idle),
    undefined,
  );
});
