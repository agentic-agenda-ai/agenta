import assert from "node:assert/strict";
import { test } from "node:test";
import {
  compareSessionsByRecency, conversationRecovery, conversationRowStatus, conversationRunningLabel,
  latestRestartRecoveryPhase, sessionDisplayTime, sessionSortTime,
} from "../src/lib/conversationRecovery.ts";
import { todoNextSteps } from "../src/lib/todoLifecycle.ts";

const session = { id: "session", todoId: "todo", status: "running", turnId: "active" };
const event = (kind, data, text) => ({ sessionId: session.id, kind, data, text });
const start = event("turn_started", { turn: { id: "active" } });
const retry = event("error", { turnId: "active", willRetry: true, modelConnectionLost: true }, "Reconnecting... 1/5");
const stop = event("notice", { turnId: "active", interruptRequested: true });
const completion = event("turn_completed", { turn: { id: "active" } });
const events = [start, retry];
const interrupted = { ...session, status: "interrupted", turnId: null };

test("the Todo reports model retry only while the daemon is connected", () => {
  const todos = [{ id: "todo", status: "in_progress" }];
  const step = (connected, history) => todoNextSteps(todos, [session], new Map(), [], [],
    (entry) => conversationRunningLabel(entry, history, connected)).get("todo");
  assert.equal(step(true, events).label, "模型正在重连…");
  assert.equal(step(false, events).label, "与 Agenta 后台服务断开");
  assert.equal(step(true, [...events, stop]).label, "正在停止…");
  assert.equal(step(true, [start, event("error", null, retry.text)]).label, undefined);
  const quotaRetry = event("error", { turnId: "active", willRetry: true }, "Rate limit");
  assert.equal(step(true, [start, quotaRetry]).label, "模型请求正在重试…");
});

test("model output clears live reconnect status and a new turn ignores stale errors", () => {
  assert.deepEqual(conversationRecovery(session, events), { kind: "reconnecting", detail: retry.text });
  assert.equal(conversationRecovery(session, [...events, event("assistant_delta")]), undefined);
  assert.equal(conversationRecovery(session, [...events, completion]), undefined);
  const fresh = { ...session, turnId: "fresh" };
  const freshStart = event("turn_started", { turn: { id: "fresh" } });
  assert.equal(conversationRecovery(fresh, [...events, completion, freshStart, retry]), undefined);
});

test("stop waits for the turn outcome and retains that turn's reason after interruption", () => {
  assert.equal(conversationRecovery(session, [...events, stop, completion]).kind, "stopping");
  assert.deepEqual(conversationRecovery(interrupted, [...events, stop, completion]), {
    kind: "stopped", detail: retry.text,
  });
  const refused = event("error", { turnId: "active", interruptRequested: false });
  assert.equal(conversationRecovery(session, [...events, stop, refused]).kind, "reconnecting");
  const restart = event("notice", { interruption: "daemonRestart", turnId: "active" });
  assert.deepEqual(conversationRecovery(interrupted, [...events, stop, restart]), {
    kind: "restart", detail: retry.text,
  });
  const freshStartupRestart = event("notice", { interruption: "daemonRestart", turnId: null });
  assert.deepEqual(conversationRecovery(interrupted, [...events, completion, freshStartupRestart]), {
    kind: "restart", detail: undefined,
  });
});

test("the restart phase comes from the current attach attempt", () => {
  const restart = event("notice", { interruption: "daemonRestart" });
  const restoring = event("notice", { restartRecovery: { phase: "restoring" } });
  const restored = event("notice", { restartRecovery: { phase: "restored" } });
  assert.equal(latestRestartRecoveryPhase([restart, restoring, restored, event("status")]), "restored");
  assert.equal(latestRestartRecoveryPhase([restart, restored, restart]), undefined);
  assert.equal(latestRestartRecoveryPhase([restart, restored, start]), undefined);
});

test("a persisted stop intent is distinct from a network interruption", () => {
  const requested = event("notice", { turnId: "active", stopRequested: true });
  assert.equal(conversationRecovery(interrupted, [start, requested, completion]).kind, "stopped");
  const declined = event("error", { turnId: "active", interruptRequested: false });
  assert.equal(conversationRecovery(interrupted, [start, requested, declined, completion]).kind, "interrupted");
});

test("only the current session's pending network continuation can be cancelled", () => {
  const failed = { ...session, status: "failed", turnId: null };
  const retryAt = "2026-12-12T01:02:03Z";
  const scheduled = { ...event("notice", { networkRecovery: { phase: "scheduled", retryAt, attempt: 1 } }), seq: 8 };
  const history = [start, completion, scheduled, event("status", { composer: { model: "alternate" } }),
    { ...event("status"), status: "failed" }];
  assert.deepEqual(conversationRecovery(failed, history), {
    kind: "scheduled", retryAt, attempt: 1, seq: 8, detail: undefined,
  });
  assert.equal(conversationRecovery(failed, [{ ...scheduled, sessionId: "other" }]), undefined);
  assert.equal(conversationRecovery(failed, [...history, event("user_message")]), undefined);
  assert.equal(conversationRecovery(failed, [...history, event("notice", {
    networkRecovery: { phase: "cancelled" },
  })]).kind, "cancelled");
});

test("conversationRowStatus prioritizes attention, running, followups, failures, and unread state uniformly", () => {
  const base = { id: "s1", status: "waiting_input", turnId: null, pendingApproval: null, unread: false, lastTurnOutcome: null };
  assert.equal(conversationRowStatus({ ...base, status: "archived", unread: true, pendingApproval: { title: "Allow" } },
    { connected: true, hasPendingQuestion: true }), undefined);
  assert.deepEqual(conversationRowStatus({
    ...base,
    status: "running",
    unread: true,
    pendingApproval: { title: "Confirm deploy" },
  }, {
    connected: true,
    hasPendingQuestion: true,
    followup: { nextRunAt: "2026-12-04T09:00:00Z", prompt: "Recheck" },
  }), { kind: "approval", label: "待审批", hint: "Confirm deploy" });
  assert.deepEqual(conversationRowStatus({ ...base, status: "running", unread: true }, {
    connected: true,
    hasPendingQuestion: true,
    pendingQuestionHint: "Ship release?",
    followup: { nextRunAt: "2026-12-04T09:00:00Z", prompt: "Recheck" },
  }), { kind: "attention", label: "待回答", hint: "Ship release?" });
  assert.deepEqual(conversationRowStatus({ ...base, status: "starting" }, { connected: true }), {
    kind: "running", label: "启动中",
  });
  assert.deepEqual(conversationRowStatus({ ...session, unread: true }, {
    events,
    connected: true,
    followup: { nextRunAt: "2026-12-04T09:00:00Z" },
  }), { kind: "running", label: "模型正在重连…" });
  assert.deepEqual(conversationRowStatus({ ...session }, { connected: false }), {
    kind: "running", label: "与 Agenta 后台服务断开", disconnected: true,
  });
  assert.deepEqual(conversationRowStatus({ ...base, status: "interrupted", unread: true }, {
    connected: true,
    followup: { nextRunAt: "2026-12-04T09:00:00Z", prompt: "Poll job" },
    now: Date.parse("2026-12-04T08:00:00Z"),
  }), { kind: "followup", at: "2026-12-04T09:00:00Z", prompt: "Poll job", due: false });
  assert.deepEqual(conversationRowStatus(base, {
    connected: true,
    followup: { nextRunAt: "2026-12-04T09:00:00Z" },
    now: Date.parse("2026-12-04T09:00:00Z"),
  }), { kind: "followup", at: "2026-12-04T09:00:00Z", due: true });
  assert.deepEqual(conversationRowStatus({ ...base, status: "failed", unread: true }, { connected: true }), {
    kind: "failed",
  });
  assert.deepEqual(conversationRowStatus({ ...base, status: "waiting_input", lastTurnOutcome: "interrupted", unread: true }, {
    connected: true,
  }), { kind: "interrupted" });
  assert.deepEqual(conversationRowStatus({ ...base, status: "waiting_input", lastTurnOutcome: "completed", unread: true }, {
    connected: true,
  }), { kind: "unread", label: "有新回复" });
  assert.equal(conversationRowStatus({ ...base, lastTurnOutcome: "completed" }, { connected: true }), undefined);
});

test("compareSessionsByRecency keeps concurrent streaming sessions ordered by lastTurnAt", () => {
  const olderTurnButFresherDelta = {
    id: "s-old",
    createdAt: "2026-12-15T10:00:00Z",
    updatedAt: "2026-12-15T15:00:10.500Z",
    lastTurnAt: "2026-12-15T14:00:00Z",
  };
  const newerTurn = {
    id: "s-new",
    createdAt: "2026-12-15T14:30:00Z",
    updatedAt: "2026-12-15T15:00:05.100Z",
    lastTurnAt: "2026-12-15T14:30:00.250Z",
  };
  assert.deepEqual(
    [olderTurnButFresherDelta, newerTurn].sort(compareSessionsByRecency).map((s) => s.id),
    ["s-new", "s-old"],
  );

  // Handles mixed whole-second and sub-second ISO strings numerically.
  const wholeSecond = {
    id: "s-whole",
    createdAt: "2026-12-15T15:00:00Z",
    updatedAt: "2026-12-15T15:00:00Z",
    lastTurnAt: "2026-12-15T15:00:00Z",
  };
  const subSecond = {
    id: "s-sub",
    createdAt: "2026-12-15T15:00:00Z",
    updatedAt: "2026-12-15T15:00:00Z",
    lastTurnAt: "2026-12-15T15:00:00.123Z",
  };
  assert.ok(sessionSortTime(subSecond) > sessionSortTime(wholeSecond));
  assert.deepEqual(
    [wholeSecond, subSecond].sort(compareSessionsByRecency).map((s) => s.id),
    ["s-sub", "s-whole"],
  );

  // Legacy sessions without lastTurnAt fall back to lastEventAt -> updatedAt -> createdAt -> id.
  const legacyA = { id: "a", createdAt: "2026-12-15T09:00:00Z", updatedAt: "2026-12-15T12:00:00Z", lastTurnAt: null };
  const legacyB = { id: "b", createdAt: "2026-12-15T08:00:00Z", updatedAt: "2026-12-15T13:00:00Z", lastTurnAt: undefined };
  const legacyTieB = { id: "b-tie", createdAt: "2026-12-15T09:00:00Z", updatedAt: "2026-12-15T12:00:00Z", lastTurnAt: null };
  assert.deepEqual(
    [legacyTieB, legacyA, legacyB].sort(compareSessionsByRecency).map((s) => s.id),
    ["b", "a", "b-tie"],
  );
});

test("session time fallback skips invalid timestamps and prefers lastEventAt for legacy sessions", () => {
  const times = {
    created: "2026-12-15T08:00:00Z",
    updated: "2026-12-15T10:00:00Z",
    event: "2026-12-15T11:00:00Z",
    turn: "2026-12-15T12:00:00Z",
  };
  const base = {
    id: "session", createdAt: times.created, updatedAt: times.updated, lastEventAt: times.event,
    lastTurnAt: times.turn,
  };
  assert.equal(sessionDisplayTime(base), times.turn);
  assert.equal(sessionSortTime(base), Date.parse(times.turn));

  // Legacy sessions use their latest event instead of a later metadata-only
  // updatedAt bump, matching what the list displays.
  const legacy = { ...base, lastTurnAt: null, updatedAt: "2026-12-15T15:00:00Z" };
  assert.equal(sessionDisplayTime(legacy), times.event);
  assert.equal(sessionSortTime(legacy), Date.parse(times.event));

  assert.equal(sessionDisplayTime({ ...base, lastTurnAt: "not-a-date" }), times.event);
  assert.equal(sessionDisplayTime({ ...base, lastTurnAt: "", lastEventAt: "invalid" }), times.updated);
  assert.equal(sessionDisplayTime({ ...base, lastTurnAt: undefined, lastEventAt: null, updatedAt: "bad" }), times.created);
  assert.equal(sessionDisplayTime({ createdAt: "bad", updatedAt: "bad", lastEventAt: "bad", lastTurnAt: "bad" }), undefined);
  assert.equal(sessionSortTime({ createdAt: "bad", updatedAt: "bad", lastEventAt: "bad", lastTurnAt: "bad" }), 0);
});

test("legacy sessions sort by lastEventAt before updatedAt and keep stable ties", () => {
  const bumpedLegacy = {
    id: "legacy-bumped",
    createdAt: "2026-12-15T08:00:00Z",
    updatedAt: "2026-12-15T16:00:00Z",
    lastEventAt: "2026-12-15T11:00:00Z",
    lastTurnAt: null,
  };
  const invalidTurnLegacy = {
    id: "invalid-turn",
    createdAt: "2026-12-15T07:00:00Z",
    updatedAt: "2026-12-15T14:00:00Z",
    lastEventAt: "2026-12-15T10:00:00Z",
    lastTurnAt: "not-a-date",
  };
  const newerTurn = {
    id: "newer",
    createdAt: "2026-12-15T12:00:00Z",
    updatedAt: "2026-12-15T12:00:00Z",
    lastEventAt: "2026-12-15T12:00:00Z",
    lastTurnAt: "2026-12-15T12:00:00Z",
  };
  assert.deepEqual(
    [bumpedLegacy, invalidTurnLegacy, newerTurn].sort(compareSessionsByRecency).map((s) => s.id),
    ["newer", "legacy-bumped", "invalid-turn"],
  );

  const tied = [
    { id: "b", createdAt: "2026-12-15T09:00:00Z", updatedAt: "2026-12-15T11:00:00Z", lastEventAt: "2026-12-15T11:00:00Z", lastTurnAt: null },
    { id: "a", createdAt: "2026-12-15T09:00:00Z", updatedAt: "2026-12-15T11:00:00Z", lastEventAt: "2026-12-15T11:00:00Z", lastTurnAt: null },
    { id: "newer-created", createdAt: "2026-12-15T10:00:00Z", updatedAt: "2026-12-15T11:00:00Z", lastEventAt: "2026-12-15T11:00:00Z", lastTurnAt: null },
  ];
  assert.deepEqual(tied.sort(compareSessionsByRecency).map((s) => s.id), ["newer-created", "a", "b"]);
});
