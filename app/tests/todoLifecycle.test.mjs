import assert from "node:assert/strict";
import { test } from "node:test";
import { todayTodos, upcomingTodos } from "../src/lib/todoAgenda.ts";
import { todoAttention, todoDueByEndOfDay, todoNextSteps, todoSessionFollowups } from "../src/lib/todoLifecycle.ts";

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
const completedTodo = { ...todo, status: "done", completedAt: date };
const continuedFollowup = {
  ...reminder, cadence: "once", originSessionId: session.id,
  scheduledWhileCompletedAt: date, nextRunAt: "2026-12-05T08:00:00Z",
};
const step = (item, sessions = [], approvals = new Map(), actions = [], routines = []) =>
  todoNextSteps([item], sessions, approvals, actions, routines).get(item.id);

test("a submitted result enters the review queue even if the Todo still says in progress", () => {
  const next = step(todo, [session], new Map(), [review]);
  assert.equal(todoAttention(next), "review");
  assert.equal(next.actionId, review.id);
  assert.equal(step({ ...todo, status: "done" }, [session], new Map(), [review]), undefined);
});

test("the main conversation's turn outcome stays visible after reading it", () => {
  const main = { ...session, createdAt: date, lastTurnOutcome: "completed" };
  const side = { ...main, id: "side", createdAt: "2026-12-04T10:00:00Z", status: "waiting_input" };
  assert.deepEqual(step(todo, [main]), { kind: "completed", sessionId: main.id });
  assert.deepEqual(step(todo, [{ ...main, unread: true }]), { kind: "unread", sessionId: main.id });
  assert.deepEqual(step(todo, [side, { ...main, status: "interrupted" }]),
    { kind: "interrupted", sessionId: main.id });
  assert.deepEqual(step(todo, [{ ...main, status: "failed" }]), { kind: "failed", sessionId: main.id });
  assert.equal(step(todo, [{ ...main, status: "interrupted" }], new Map(), [], [reminder])?.kind, "followup");
  assert.equal(step(todo, [{ ...main, status: "interrupted" }, { ...side, status: "running" }])?.kind, "running");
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

test("a completed Todo shows a new conversation turn while its workflow stays closed", () => {
  for (const status of ["starting", "running"]) {
    const executing = { ...session, status };
    const steps = todoNextSteps([completedTodo], [executing], new Map(), [review], [continuedFollowup], () => "模型正在重连…");
    assert.deepEqual(steps.get(completedTodo.id), { kind: "running", sessionId: session.id, label: "模型正在重连…" });
  }
  assert.equal(step(completedTodo, [session], new Map(), [review], [reminder]), undefined);
  assert.equal(step({ ...completedTodo, status: "archived" }, [{ ...session, status: "running" }]), undefined);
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

test("each scheduled follow-up is shown on its originating conversation", () => {
  const later = "2026-12-05T08:00:00Z";
  const newer = { ...session, id: "s2", updatedAt: later };
  const third = { ...newer, id: "s3" };
  const scoped = { ...reminder, originSessionId: session.id };
  const routines = [
    { ...scoped, nextRunAt: later },
    scoped,
    { ...reminder, originSessionId: newer.id, nextRunAt: later },
    { ...reminder, originSessionId: third.id, enabled: false },
    { ...reminder, originSessionId: "missing" },
    { ...reminder, todoId: "another-todo", originSessionId: newer.id },
  ];
  assert.deepEqual(todoSessionFollowups(todo, [third, newer, session], routines), new Map([
    [session.id, date],
    [newer.id, later],
  ]));
  assert.deepEqual(todoSessionFollowups(todo, [{ ...session, status: "running" }], [scoped]), new Map());
  assert.deepEqual(todoSessionFollowups(todo, [{ ...session, pendingApproval: {} }], [scoped]), new Map());
  assert.deepEqual(todoSessionFollowups({ ...todo, status: "done" }, [session], [scoped]), new Map());
});

test("a Todo-level timer has a conversation indicator when there is a single eligible session", () => {
  const other = { ...session, id: "s2" };
  assert.deepEqual(todoSessionFollowups(todo, [session, other], [reminder]), new Map());
  assert.deepEqual(todoSessionFollowups(todo, [session, { ...other, status: "completed" }], [reminder]),
    new Map([[session.id, date]]));
});

test("a completed Todo and its origin session show the earliest valid continuation timer", () => {
  const other = { ...session, id: "s2" };
  const routines = [
    { ...reminder, originSessionId: session.id },
    { ...continuedFollowup, nextRunAt: "2026-12-06T08:00:00Z" },
    continuedFollowup,
  ];
  assert.deepEqual(step(completedTodo, [session, other], new Map(), [review], routines), {
    kind: "followup", at: continuedFollowup.nextRunAt, timezone: reminder.timezone, prompt: reminder.prompt,
  });
  assert.deepEqual(todoSessionFollowups(completedTodo, [session, other], routines),
    new Map([[session.id, continuedFollowup.nextRunAt]]));
  assert.equal(step({ ...completedTodo, completedAt: null }, [session], new Map(), [], routines)?.kind, "followup");
  for (const status of ["starting", "running", "completed", "archived"]) {
    assert.deepEqual(todoSessionFollowups(completedTodo, [{ ...session, status }], routines), new Map());
  }
  assert.deepEqual(todoSessionFollowups(completedTodo, [{ ...session, pendingApproval: {} }], routines), new Map());
});

test("completed Todos ignore stale, unbound, and inactive timers", () => {
  const ignored = [
    reminder,
    { ...continuedFollowup, scheduledWhileCompletedAt: null },
    { ...continuedFollowup, scheduledWhileCompletedAt: "invalid" },
    { ...continuedFollowup, scheduledWhileCompletedAt: "2026-12-04T07:59:59Z" },
    { ...continuedFollowup, originSessionId: null },
    { ...continuedFollowup, todoId: "another-todo" },
    { ...continuedFollowup, cadence: "daily" },
    { ...continuedFollowup, enabled: false },
    { ...continuedFollowup, nextRunAt: null },
  ];
  for (const routine of ignored) {
    assert.equal(step(completedTodo, [session], new Map(), [], [routine]), undefined, JSON.stringify(routine));
    assert.deepEqual(todoSessionFollowups(completedTodo, [session], [routine]), new Map(), JSON.stringify(routine));
  }
  const archived = { ...completedTodo, status: "archived" };
  assert.equal(step(archived, [session], new Map(), [], [continuedFollowup]), undefined);
  assert.deepEqual(todoSessionFollowups(archived, [session], [continuedFollowup]), new Map());
});

test("Today and Upcoming show a completed Todo at its follow-up time", () => {
  const now = new Date(2026, 11, 4, 13);
  const today = new Date(2026, 11, 4, 18).toISOString();
  const tomorrow = new Date(2026, 11, 5, 18).toISOString();
  const completed = {
    ...completedTodo,
    dueAt: new Date(2026, 11, 4, 9).toISOString(),
    plannedStartAt: new Date(2026, 11, 5, 9).toISOString(),
  };
  const routines = [
    { ...reminder, nextRunAt: now.toISOString() },
    { ...continuedFollowup, nextRunAt: today },
    { ...continuedFollowup, nextRunAt: tomorrow },
  ];
  assert.deepEqual(todayTodos([completed], routines, now),
    new Map([[todo.id, { bucket: "followup", at: Date.parse(today) }]]));
  const futureDeadline = { ...completed, dueAt: new Date(2026, 11, 5, 12).toISOString() };
  assert.deepEqual(upcomingTodos([futureDeadline], routines, now),
    new Map([[todo.id, { bucket: "followup", at: Date.parse(tomorrow) }]]));
  assert.deepEqual(todayTodos([completed], routines.slice(0, 1), now), new Map());
  assert.deepEqual(upcomingTodos([futureDeadline], [], now), new Map());
  assert.deepEqual(upcomingTodos([{ ...completed, status: "archived" }], routines, now), new Map());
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
