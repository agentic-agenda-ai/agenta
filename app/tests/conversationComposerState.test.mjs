import assert from "node:assert/strict";
import { test } from "node:test";
import {
  findPendingQuestion,
  findPendingQuestions,
  getQuestionDelivery,
  isActionableBlockingQuestion,
  isDismissibleQuestion,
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

test("prompt-delivered ACP questions survive turn boundaries until resolved or completed on their own turn", () => {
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

  // Non-RPC questions survive another turn starting or completing.
  assert.equal(
    findPendingQuestion([...baseEvents, { sessionId: session.id, kind: "turn_started", data: { turn: { id: "acp-3" } } }], idle),
    promptQuestion,
  );
  assert.equal(
    findPendingQuestion([...baseEvents, completed("acp-3")], idle),
    promptQuestion,
  );

  // Resolved or completed on its own turn clears it.
  assert.equal(
    findPendingQuestion([...baseEvents, { sessionId: session.id, kind: "question_resolved", data: { requestId: "call_ask" } }], idle),
    undefined,
  );
  assert.equal(
    findPendingQuestion([...baseEvents, completed("acp-1")], idle),
    undefined,
  );
  assert.equal(
    findPendingQuestion([...baseEvents, { sessionId: session.id, kind: "turn_completed", data: { turn: {} } }], idle),
    undefined,
  );
});

const asyncQuestion = (requestId, seq, data = {}) => ({
  id: requestId,
  sessionId: session.id,
  seq,
  kind: "question_requested",
  data: {
    requestId,
    turnId: session.turnId,
    blocking: false,
    delivery: "steer_or_message",
    allowDismiss: true,
    interaction: { id: requestId, durability: "durable", state: "opened" },
    ...data,
  },
});
const idleSession = { id: session.id, turnId: null };

test("durable async questions stay pending in order across turn boundaries and restarts", () => {
  const first = asyncQuestion("async-1", 1);
  const second = asyncQuestion("async-2", 2);
  const turnEnd = { sessionId: session.id, seq: 3, kind: "turn_completed", data: { turn: { id: session.turnId } } };
  const nextStart = { sessionId: session.id, seq: 4, kind: "turn_started", data: { turn: { id: "next-turn" } } };
  const restart = { sessionId: session.id, seq: 5, kind: "notice", data: { interruption: "daemonRestart" } };
  assert.deepEqual(findPendingQuestions([first, second], session), [first, second]);
  assert.deepEqual(findPendingQuestions([first, second, turnEnd], idleSession), [first, second]);
  assert.deepEqual(findPendingQuestions([first, second, turnEnd, nextStart], idleSession), [first, second]);
  assert.deepEqual(findPendingQuestions([first, second, restart], idleSession), [first, second]);

  const rpc = {
    id: "rpc",
    sessionId: session.id,
    seq: 6,
    kind: "question_requested",
    data: { requestId: "rpc", turnId: session.turnId, blocking: true, interaction: { id: "rpc", durability: "ephemeral_rpc", state: "opened" } },
  };
  assert.deepEqual(findPendingQuestions([rpc, turnEnd], session), []);
  assert.deepEqual(findPendingQuestions([rpc, restart], { id: session.id, turnId: session.turnId }), []);
  const prompt = {
    id: "prompt",
    sessionId: session.id,
    seq: 7,
    kind: "question_requested",
    data: { requestId: "prompt", turnId: "acp-1", blocking: true, delivery: "prompt", textOnly: true },
  };
  const waitingEnd = { sessionId: session.id, seq: 8, kind: "turn_completed", data: { turn: { id: "acp-1" }, waitingQuestion: true } };
  assert.deepEqual(findPendingQuestions([prompt, waitingEnd], idleSession), [prompt]);
  const interrupted = { ...idleSession, status: "interrupted" };
  assert.equal(isActionableBlockingQuestion(prompt, interrupted), true);
  assert.equal(isActionableBlockingQuestion({ ...prompt, data: { ...prompt.data, delivery: "rpc" } }, interrupted), false);
  const cut = { sessionId: session.id, seq: 9, kind: "notice", data: { historyRewind: { afterSeq: 6, beforeSeq: 8 } } };
  assert.deepEqual(findPendingQuestions([prompt, waitingEnd, cut], interrupted), []);
  assert.deepEqual(findPendingQuestions([prompt, waitingEnd, { ...cut, sessionId: "other" }], interrupted), [prompt]);
  assert.deepEqual(findPendingQuestions([prompt, waitingEnd, nextStart], idleSession), [prompt]);
});

test("targeted answer metadata resolves one question and non-ordinary messages never close async questions", () => {
  const first = asyncQuestion("q1", 1);
  const second = asyncQuestion("q2", 2);
  const automatic = [
    { sessionId: session.id, seq: 3, kind: "user_message", text: "Scheduled", data: { scheduledFollowup: true } },
    { sessionId: session.id, seq: 4, kind: "user_message", text: "Member replied", data: { delegationFollowup: true } },
    { sessionId: session.id, seq: 5, kind: "user_message", text: "Continue", data: { autoResume: true } },
  ];
  assert.deepEqual(findPendingQuestions([first, second, ...automatic], idleSession), [first, second]);

  const targetedFirst = {
    sessionId: session.id, seq: 6, kind: "user_message", text: "First answer",
    data: { questionAnswer: { actionId: "q1", question: "Q1", answer: "A1" } },
  };
  assert.deepEqual(findPendingQuestions([first, second, targetedFirst], idleSession), [second]);

  const targetedSecond = {
    sessionId: session.id, seq: 7, kind: "user_message", text: "Second answer",
    data: { questionAnswers: [{ actionId: "q2", question: "Q2", answer: "A2" }] },
  };
  assert.deepEqual(findPendingQuestions([first, second, targetedFirst, targetedSecond], idleSession), []);
  assert.deepEqual(findPendingQuestions([first, second, targetedSecond], idleSession), [first]);

  const ordinary = { sessionId: session.id, seq: 8, kind: "user_message", text: "I typed a reply below." };
  assert.deepEqual(findPendingQuestions([first, second, ordinary], idleSession), []);
  assert.deepEqual(findPendingQuestions([second, ordinary], idleSession), []);
  // A question asked after the ordinary reply is not retroactively superseded.
  const later = asyncQuestion("q3", 9);
  assert.deepEqual(findPendingQuestions([first, second, ordinary, later], idleSession), [later]);
});

test("pending questions prefer blocking entries and expose delivery helpers", () => {
  const asyncQuestionEvent = asyncQuestion("async", 1);
  const blockingPrompt = {
    id: "blocking",
    sessionId: session.id,
    seq: 2,
    kind: "question_requested",
    data: { requestId: "blocking", turnId: "soon", blocking: true, delivery: "prompt" },
  };
  assert.deepEqual(findPendingQuestions([asyncQuestionEvent, blockingPrompt], idleSession), [asyncQuestionEvent, blockingPrompt]);
  assert.equal(findPendingQuestion([asyncQuestionEvent, blockingPrompt], idleSession), blockingPrompt);
  assert.equal(findPendingQuestion([asyncQuestionEvent], idleSession), asyncQuestionEvent);
  assert.equal(getQuestionDelivery(asyncQuestionEvent), "steer_or_message");
  assert.equal(getQuestionDelivery(blockingPrompt), "prompt");
  assert.equal(getQuestionDelivery({ data: {} }), "rpc");
  assert.equal(isTextOnlyQuestion({ data: { delivery: "prompt", textOnly: false } }), false);
  assert.equal(isTextOnlyQuestion({ data: { delivery: "prompt" } }), true);
  assert.equal(isTextOnlyQuestion({ data: { delivery: "steer_or_message", textOnly: true } }), true);
  assert.equal(isDismissibleQuestion(asyncQuestionEvent), true);
  assert.equal(isDismissibleQuestion(asyncQuestion("closed", 3, { allowDismiss: false })), false);
  assert.equal(isDismissibleQuestion(blockingPrompt), false);
});

test("delayed delivery of an older queued message leaves newer questions open", () => {
  const request = asyncQuestion("new", 1);
  const replay = { sessionId: session.id, seq: 2, kind: "user_message", data: { queueId: "old" } };
  assert.deepEqual(findPendingQuestions([request, replay], idleSession), [request]);
});

test("resolved durable question ids stay closed on replay while reusable rpc ids reopen", () => {
  const durableRequested = {
    id: "durable-1",
    sessionId: session.id,
    seq: 1,
    kind: "question_requested",
    data: {
      requestId: "durable-1",
      blocking: false,
      delivery: "steer_or_message",
      interaction: { id: "durable-1", durability: "durable", state: "opened" },
    },
  };
  const durableResolved = {
    id: "durable-2",
    sessionId: session.id,
    seq: 2,
    kind: "question_resolved",
    data: {
      requestId: "durable-1",
      outcome: "answered",
      delivery: "steer_or_message",
      interaction: { id: "durable-1", durability: "durable", state: "resolved", outcome: "answered" },
    },
  };
  const durableReplay = { ...durableRequested, seq: 3 };
  assert.deepEqual(findPendingQuestions([durableRequested, durableResolved, durableReplay], idleSession), []);
  assert.deepEqual(findPendingQuestions([durableResolved, durableReplay], idleSession), [],
    "a replay whose original request is on an older page still stays closed");
  const ordinary = { sessionId: session.id, seq: 2, kind: "user_message", text: "I replied below." };
  assert.deepEqual(findPendingQuestions([durableRequested, ordinary, durableReplay], idleSession), [],
    "a superseded durable question replay stays closed");
  const targeted = {
    sessionId: session.id,
    seq: 2,
    kind: "user_message",
    text: "Answer",
    data: { questionAnswer: { actionId: "durable-1", question: "Q", answer: "A" } },
  };
  assert.deepEqual(findPendingQuestions([durableRequested, targeted, durableReplay], idleSession), [],
    "an answered durable question replay stays closed");

  const rpcRequested = {
    id: "rpc-1",
    sessionId: session.id,
    seq: 1,
    kind: "question_requested",
    data: {
      requestId: "rpc-reuse",
      turnId: "turn-a",
      blocking: true,
      interaction: { id: "rpc-reuse", durability: "ephemeral_rpc", state: "opened" },
    },
  };
  const rpcResolved = {
    id: "rpc-2",
    sessionId: session.id,
    seq: 2,
    kind: "question_resolved",
    data: {
      requestId: "rpc-reuse",
      outcome: "answered",
      interaction: { id: "rpc-reuse", durability: "ephemeral_rpc", state: "resolved", outcome: "answered" },
    },
  };
  const rpcReused = {
    ...rpcRequested,
    seq: 3,
    data: { ...rpcRequested.data, turnId: "turn-b" },
  };
  assert.deepEqual(
    findPendingQuestions([rpcRequested, rpcResolved, rpcReused], { id: session.id, turnId: "turn-b" }),
    [rpcReused],
  );
  const durableAfterRpc = {
    ...rpcRequested,
    seq: 3,
    data: {
      requestId: "rpc-reuse",
      blocking: false,
      delivery: "steer_or_message",
      interaction: { id: "rpc-reuse", durability: "durable", state: "opened" },
    },
  };
  assert.deepEqual(findPendingQuestions([rpcRequested, rpcResolved, durableAfterRpc], idleSession),
    [durableAfterRpc],
    "an earlier rpc resolution does not close a later durable question that reuses the id");
});

test("same-turn turn_started preserves an active rpc while an unrelated completion cannot expire it", () => {
  const runSession = { id: session.id, turnId: "B" };
  const rpcB = {
    id: "rpc-b",
    sessionId: session.id,
    seq: 1,
    kind: "question_requested",
    data: {
      requestId: "rpc-b",
      turnId: "B",
      blocking: true,
      interaction: { id: "rpc-b", durability: "ephemeral_rpc", state: "opened" },
    },
  };
  const startedB = { sessionId: session.id, seq: 2, kind: "turn_started", data: { turn: { id: "B" } } };
  const completedA = { sessionId: session.id, seq: 3, kind: "turn_completed", data: { turn: { id: "A" } } };
  assert.deepEqual(findPendingQuestions([rpcB, startedB, completedA], runSession), [rpcB]);
  assert.deepEqual(findPendingQuestions([rpcB, startedB, completedA], { id: session.id, turnId: null }), [rpcB]);
  assert.deepEqual(findPendingQuestions([rpcB, startedB, completedA], { id: session.id, turnId: "A" }), [rpcB]);

  // Fallback turnId fields and same-turn completion still match the backend.
  const startedFallback = { sessionId: session.id, seq: 2, kind: "turn_started", data: { turnId: "B" } };
  const completedFallback = { sessionId: session.id, seq: 3, kind: "turn_completed", data: { turnId: "A" } };
  assert.deepEqual(findPendingQuestions([rpcB, startedFallback, completedFallback], runSession), [rpcB]);
  assert.deepEqual(
    findPendingQuestions([rpcB, startedB, completedA, { ...completedA, seq: 4, data: { turn: { id: "B" } } }], runSession),
    [],
  );
  assert.deepEqual(
    findPendingQuestions([rpcB, startedB, { ...startedB, seq: 4, data: { turn: { id: "C" } } }], runSession),
    [],
  );
});

test("native elicitation replaces only the paired legacy prompt, including after approval", () => {
  const legacy = { ...requested("legacy", session.turnId), seq: 1186 };
  Object.assign(legacy.data, {
    delivery: "prompt", blocking: true, questions: [{ id: "region", question: "Where?" }],
  });
  const approval = {
    sessionId: session.id, seq: 1187, kind: "approval_requested",
    data: { kind: "elicitation", elicitation: { mode: "form", fields: [
      { name: "question_0", label: "Preferred location" }, { name: "custom", label: "Other" },
    ] } },
  };
  const waiting = { ...session, status: "waiting_approval", pendingApproval: approval.data };
  assert.equal(isActionableBlockingQuestion(legacy, waiting), false);
  assert.equal(isActionableBlockingQuestion(requested("rpc", session.turnId), waiting), true);
  assert.equal(isActionableBlockingQuestion(legacy, { ...waiting, pendingApproval: { kind: "command" } }), true);
  const resolved = { ...approval, seq: 1188, kind: "approval_resolved" };
  assert.deepEqual(findPendingQuestions([legacy, approval, resolved], session), []);
  for (const other of [
    { ...approval, seq: 1190 },
    { ...approval, sessionId: "another" },
    { ...approval, data: { ...approval.data, elicitation: { mode: "url" } } },
  ]) assert.deepEqual(findPendingQuestions([legacy, other], session), [legacy]);
});
