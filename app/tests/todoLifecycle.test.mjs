import assert from "node:assert/strict";
import { test } from "node:test";
import { todoAttention, todoDueByEndOfDay, todoNextSteps } from "../src/lib/todoLifecycle.ts";

const date = "2026-12-04T08:00:00Z";
const todo = { id: "todo", status: "in_progress", needsMeReason: null };
const session = { id: "s1", todoId: todo.id, status: "waiting_input", updatedAt: date };
const review = {
  id: "r1", todoId: todo.id, sessionId: session.id, status: "pending", title: "Delivery",
  action: { kind: "todoComplete" }, createdAt: date,
};
const reminder = {
  todoId: todo.id, enabled: true, nextRunAt: date, timezone: "Asia/Shanghai", prompt: "Recheck CI",
};
const step = (item, sessions = [], approvals = new Map(), actions = [], routines = []) =>
  todoNextSteps([item], sessions, approvals, actions, routines).get(item.id);

test("a submitted result enters the review queue even if the Todo still says in progress", () => {
  const next = step(todo, [session], new Map(), [review]);
  assert.equal(todoAttention(next), "review");
  assert.equal(next.actionId, review.id);
  assert.equal(step({ ...todo, status: "done" }, [session], new Map(), [review]), undefined);
});

test("blocking approvals are distinct from acceptance", () => {
  const request = { ...review, id: "send", title: "Send update", action: { kind: "larkReply" } };
  const native = { ...session, pendingApproval: { title: "Write a file" } };
  assert.deepEqual(step(todo, [session], new Map(), [request, review]), {
    kind: "approval", title: "Send update", actionId: "send",
  });
  assert.deepEqual(step(todo, [native], new Map([[todo.id, native]]), [request, review]), {
    kind: "approval", title: "Write a file", sessionId: session.id,
  });
});

test("a parked Todo shows its earliest enabled wakeup, an idle conversation shows next action", () => {
  const routines = [{ ...reminder, nextRunAt: "2026-12-05T08:00:00Z" }, reminder,
    { ...reminder, enabled: false, nextRunAt: "2026-12-03T08:00:00Z" }];
  assert.deepEqual(step(todo, [session], new Map(), [], routines), {
    kind: "followup", at: date, timezone: "Asia/Shanghai", prompt: "Recheck CI",
  });
  assert.equal(step(todo, [session])?.kind, "continue");
  assert.equal(step(todo, [{ ...session, status: "running" }], new Map(), [], routines)?.kind, "running");
  assert.equal(step({ ...todo, status: "blocked", needsMeReason: "Waiting on key" }, [session],
    new Map(), [], routines)?.kind, "attention");
});

test("active chief review stays running without entering needs-me attention until passed or escalated", () => {
  const chiefPending = {
    ...review,
    id: "cr1",
    chiefReview: {
      status: "running",
      agentId: "a0",
      agentName: "助手",
      round: 1,
      maxRounds: 2,
      summary: "",
      checks: [],
      updatedAt: date,
    },
  };
  const runningStep = step(todo, [session], new Map(), [chiefPending]);
  assert.equal(todoAttention(runningStep), undefined);
  assert.deepEqual(runningStep, { kind: "running", sessionId: session.id, label: "助手初审中" });

  const chiefPassed = {
    ...chiefPending,
    chiefReview: { ...chiefPending.chiefReview, status: "passed", summary: "OK" },
  };
  const reviewStep = step(todo, [session], new Map(), [chiefPassed]);
  assert.equal(todoAttention(reviewStep), "review");
});

test("due filter keeps overdue open Todos and uses the local midnight boundary", () => {
  const now = new Date(2026, 11, 4, 9);
  const dueAt = new Date(2026, 11, 4, 23, 59).toISOString();
  const overdue = new Date(2026, 11, 3, 18).toISOString();
  const tomorrow = new Date(2026, 11, 5).toISOString();
  assert.equal(todoDueByEndOfDay({ ...todo, dueAt }, now), true);
  assert.equal(todoDueByEndOfDay({ ...todo, dueAt: overdue }, now), true);
  assert.equal(todoDueByEndOfDay({ ...todo, dueAt: tomorrow }, now), false);
  assert.equal(todoDueByEndOfDay({ ...todo, dueAt, status: "done" }, now), false);
  assert.equal(todoDueByEndOfDay({ ...todo, dueAt: null }, now), false);
});

test("unread idle session surfaces before continue while yielding to running and attention states", () => {
  const unreadSession = { ...session, unread: true };
  assert.deepEqual(step(todo, [unreadSession]), {
    kind: "unread",
    sessionId: session.id,
  });
  // Scheduled wakeup and needs-me attention still take precedence over unread.
  assert.equal(step(todo, [unreadSession], new Map(), [], [reminder])?.kind, "followup");
  assert.equal(step({ ...todo, status: "needs_me", needsMeReason: "Check" }, [unreadSession])?.kind, "attention");
  // Done Todos ignore unread.
  assert.equal(step({ ...todo, status: "done" }, [unreadSession]), undefined);
});
