import assert from "node:assert/strict";
import { test } from "node:test";
import { todayTodos, upcomingTodos } from "../src/lib/todoAgenda.ts";
import {
  conversationSessionFollowups, isChiefReviewActive, isChiefReviewQueued, isChiefReviewRunning,
  todoAttention, todoDueByEndOfDay, todoNextSteps, todoSessionFollowupDetails, todoSessionFollowups, todoStepLabel,
} from "../src/lib/todoLifecycle.ts";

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
  assert.equal(
    step(completedTodo, [{ ...session, lastTurnOutcome: "completed", lastEventAt: "2026-12-05T08:00:00Z" }]),
    undefined,
  );
  assert.deepEqual(
    step(completedTodo, [{ ...session, status: "interrupted", lastTurnOutcome: "interrupted", lastEventAt: "2026-12-05T08:00:00Z" }]),
    { kind: "interrupted", sessionId: session.id },
  );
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
  assert.deepEqual(runningStep, {
    kind: "running", actionId: chiefPending.id, sessionId: session.id, label: "总管初审中",
  });
  const queued = { ...chiefPending, chiefReview: { ...chiefPending.chiefReview, status: "pending" } };
  const queuedStep = step(todo, [session], new Map(), [queued]);
  assert.equal(todoAttention(queuedStep), undefined);
  assert.deepEqual(queuedStep, {
    kind: "running", actionId: queued.id, sessionId: session.id, label: "等待总管初审", queued: true,
  });

  const chiefPassed = {
    ...chiefPending,
    chiefReview: { ...chiefPending.chiefReview, status: "passed", summary: "OK" },
  };
  const reviewStep = step(todo, [session], new Map(), [chiefPassed]);
  assert.equal(todoAttention(reviewStep), "review");
});

test("queued chief review waits without spinning or masking real execution, while manual acceptance stays first", () => {
  const chiefReview = {
    status: "pending", agentId: "a0", agentName: "助手", round: 1, maxRounds: 2,
    summary: "", checks: [], updatedAt: date,
  };
  const queued = { ...review, id: "cr-queued", chiefReview };
  const running = { ...queued, id: "cr-running", chiefReview: { ...chiefReview, status: "running" } };
  const passed = { ...queued, id: "cr-passed", chiefReview: { ...chiefReview, status: "passed", summary: "OK" } };

  assert.equal(isChiefReviewQueued(queued), true);
  assert.equal(isChiefReviewRunning(queued), false);
  assert.equal(isChiefReviewActive(queued), true);
  assert.equal(isChiefReviewQueued(running), false);
  assert.equal(isChiefReviewRunning(running), true);
  assert.equal(isChiefReviewActive(running), true);
  assert.equal(isChiefReviewActive(passed), false);
  assert.equal(isChiefReviewActive({ ...queued, status: "approved" }), false);

  // pending -> running -> manual review
  assert.equal(step(todo, [session], new Map(), [queued]).queued, true);
  assert.equal(step(todo, [session], new Map(), [running]).label, "总管初审中");
  const manual = step(todo, [session], new Map(), [passed]);
  assert.equal(manual.kind, "review");
  assert.equal(todoAttention(manual), "review");

  // A real running session must not be hidden by a queued review.
  const executing = { ...session, id: "s-running", status: "running", updatedAt: "2026-12-04T09:00:00Z" };
  assert.deepEqual(todoNextSteps([todo], [session, executing], new Map(), [queued], [], () => "模型正在重连…").get(todo.id), {
    kind: "running", sessionId: executing.id, label: "模型正在重连…",
  });
  assert.deepEqual(step(todo, [session, executing], new Map(), [queued]), {
    kind: "running", sessionId: executing.id,
  });

  // Old manual acceptance wins over a queued review, even when the review is older.
  const manualReview = { ...review, id: "manual-old", createdAt: "2026-12-04T10:00:00Z" };
  const olderQueued = { ...queued, createdAt: date };
  const chosen = step(todo, [session, executing], new Map(), [olderQueued, manualReview]);
  assert.equal(chosen.kind, "review");
  assert.equal(chosen.actionId, manualReview.id);
  assert.equal(chosen.runningSessionId, executing.id);

  // An actually running chief review takes precedence over a queued one for the same Todo.
  const olderQueuedReview = { ...queued, id: "queued-old", createdAt: date };
  const runningReview = { ...running, id: "running-new", createdAt: "2026-12-04T10:00:00Z" };
  const active = step(todo, [session], new Map(), [olderQueuedReview, runningReview]);
  assert.equal(active.kind, "running");
  assert.equal(active.actionId, runningReview.id);
  assert.equal(active.label, "总管初审中");
  assert.equal(active.queued, undefined);

  // Completed Todos keep re-conversation behavior and ignore queued reviews.
  assert.deepEqual(step(completedTodo, [executing], new Map(), [queued]), {
    kind: "running", sessionId: executing.id,
  });
  assert.equal(step(completedTodo, [session], new Map(), [queued]), undefined);
});

test("a question links to the oldest answer card, after permissions but before acceptance", () => {
  const question = { ...review, action: { kind: "askUser" }, id: "ask", detail: "Which release?" };
  const later = { ...question, id: "later", createdAt: "2026-12-04T10:00:00Z" };
  const approval = { ...later, id: "send", action: { kind: "githubComment" } };
  const requests = [review, later, question];
  assert.deepEqual(step(todo, [], new Map(), requests), {
    kind: "attention", reason: question.detail, actionId: question.id,
  });
  assert.equal(step(todo, [], new Map(), [...requests, approval]).actionId, approval.id);
  assert.equal(step(todo, [], new Map(), [{ ...question, detail: " " }]).reason, question.title);
});

test("an unmet prerequisite supersedes a timer but never hides running work or a decision", () => {
  const waiting = { ...todo, prerequisiteIds: ["base", "missing"] };
  const base = { ...todo, id: "base", title: "Validate build", status: "ready" };
  const next = (item) => todoNextSteps([waiting, item], [], new Map(), [], [reminder]).get(todo.id);
  assert.deepEqual(next(base), { kind: "prerequisite", id: base.id, title: base.title });
  assert.equal(todoAttention(next(base)), undefined);
  assert.equal(next({ ...base, status: "done" }).id, "missing");
  assert.equal(step(waiting, [{ ...session, status: "running" }]).kind, "running");
  assert.equal(step(waiting, [], new Map(), [review]).kind, "review");
  assert.equal(step({ ...waiting, status: "done" }), undefined);
  assert.equal(todoNextSteps([{ ...waiting, prerequisiteIds: [base.id] }, { ...base, status: "done" }],
    [], new Map(), [], [reminder]).get(todo.id).kind, "followup");
});

test("idle and unread rows target the relevant conversation and ignore archived sessions and malformed timers", () => {
  const latest = { ...session, id: "s2", updatedAt: "2026-12-04T10:00:00Z" };
  const archived = { ...session, id: "s3", status: "archived", updatedAt: "2026-12-04T11:00:00Z" };
  const idle = step(todo, [latest, session, archived], new Map(), [], [{ ...reminder, nextRunAt: "bad" }]);
  assert.equal(idle.kind, "continue");
  assert.equal(idle.sessionId, latest.id);
  assert.equal(step(todo, [latest, { ...session, unread: true }]).sessionId, session.id);
  for (const [status, label] of [["failed", "执行失败"], ["interrupted", "已打断"]]) {
    const result = step(todo, [{ ...latest, status }]);
    assert.deepEqual(result, { kind: status, sessionId: latest.id });
    assert.equal(todoStepLabel[result.kind], label);
  }
  assert.equal(step(todo, [{ ...latest, status: "starting" }]).label, "正在启动 Agent…");
});

test("restart, failure and stalled work target the affected session even when another session is newer", () => {
  const idle = { ...session, id: "idle", updatedAt: "2026-12-04T10:00:00Z" };
  const attention = (needsMeReason, status) => step({ ...todo, status: "needs_me", needsMeReason },
    [idle, { ...session, status }]).sessionId;
  assert.equal(attention("后台服务已重启，会话已中断，发消息可继续", "interrupted"), session.id);
  assert.equal(attention("agentad 重启，会话已中断，需要继续", "failed"), session.id);
  assert.equal(attention("会话失败，需要处理", "failed"), session.id);
  assert.equal(attention("Check progress", "running"), session.id);
  assert.equal(attention("Check progress", "failed"), undefined);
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

test("todoSessionFollowupDetails exposes id, prompt, nextRunAt, cadence, and canCancel flag", () => {
  const bound = { ...reminder, id: "r-bound", originSessionId: session.id, prompt: "Check build", cadence: "once" };
  const boundMap = todoSessionFollowupDetails(todo, [session], [bound]);
  assert.deepEqual(boundMap.get(session.id), {
    id: "r-bound",
    nextRunAt: date,
    prompt: "Check build",
    cadence: "once",
    canCancel: true,
  });

  const unbound = { ...reminder, id: "r-unbound", prompt: "Check primary", cadence: "daily" };
  const unboundMap = todoSessionFollowupDetails(todo, [session], [unbound]);
  assert.deepEqual(unboundMap.get(session.id), {
    id: "r-unbound",
    nextRunAt: date,
    prompt: "Check primary",
    cadence: "daily",
    canCancel: false,
  });
});

test("todoNextSteps preserves concurrent runningSessionId on approval, review, and attention steps without counting approval-blocked runs", () => {
  const running = { ...session, id: "s-running", status: "running", updatedAt: "2026-12-04T09:00:00Z" };
  assert.deepEqual(step(todo, [session, running], new Map(), [review]), {
    kind: "review",
    title: "Delivery",
    actionId: review.id,
    runningSessionId: running.id,
  });

  const ask = { ...review, id: "q1", title: "Confirm", detail: "Ship it?", action: { kind: "askUser" } };
  assert.deepEqual(step(todo, [session, running], new Map(), [ask]), {
    kind: "attention",
    reason: "Ship it?",
    actionId: ask.id,
    runningSessionId: running.id,
  });

  const approve = { ...review, id: "a1", title: "Send reply", action: { kind: "larkReply" } };
  assert.deepEqual(step(todo, [session, running], new Map(), [approve]), {
    kind: "approval",
    title: "Send reply",
    actionId: approve.id,
    runningSessionId: running.id,
  });

  const runtimeBlocked = { ...session, id: "s-blocked", status: "running", pendingApproval: { title: "Allow cmd" } };
  assert.deepEqual(step(todo, [runtimeBlocked], new Map([[todo.id, runtimeBlocked]])), {
    kind: "approval",
    title: "Allow cmd",
    sessionId: runtimeBlocked.id,
  });
  assert.deepEqual(step(todo, [runtimeBlocked, running], new Map([[todo.id, runtimeBlocked]])), {
    kind: "approval",
    title: "Allow cmd",
    sessionId: runtimeBlocked.id,
    runningSessionId: running.id,
  });

  const needsMe = { ...todo, status: "needs_me", needsMeReason: "Review needed" };
  assert.deepEqual(step(needsMe, [session, running]), {
    kind: "attention",
    reason: "Review needed",
    sessionId: running.id,
    runningSessionId: running.id,
  });
});

test("conversationSessionFollowups aggregates Todo-linked and standalone origin followups", () => {
  const soloSession = { id: "solo", todoId: null, status: "waiting_input", updatedAt: date };
  const interruptedSolo = { id: "solo-int", todoId: null, status: "interrupted", updatedAt: date };
  const completedSolo = { id: "solo-done", todoId: null, status: "completed", updatedAt: date };
  const runningSolo = { id: "solo-run", todoId: null, status: "running", updatedAt: date };
  const archivedTodo = { id: "archived-todo", status: "archived", needsMeReason: null };
  const archivedSession = { id: "archived-session", todoId: archivedTodo.id, status: "waiting_input", updatedAt: date };
  const memberSession = {
    id: "member", todoId: todo.id, status: "waiting_input", updatedAt: date,
    assignment: { acceptedAt: date },
  };
  const laterSolo = {
    id: "f-later", originSessionId: soloSession.id, enabled: true, cadence: "once",
    nextRunAt: "2026-12-04T12:00:00Z", prompt: "Later check",
  };
  const earlierSolo = {
    id: "f-earlier", originSessionId: soloSession.id, enabled: true, cadence: "once",
    nextRunAt: "2026-12-04T10:00:00Z", prompt: "Earlier check",
  };
  const map = conversationSessionFollowups(
    [todo, archivedTodo],
    [session, memberSession, archivedSession, soloSession, interruptedSolo, completedSolo, runningSolo],
    [
      { ...reminder, id: "f-todo" },
      { ...reminder, id: "f-arch", todoId: archivedTodo.id, originSessionId: archivedSession.id },
      laterSolo,
      earlierSolo,
      { ...earlierSolo, id: "f-int", originSessionId: interruptedSolo.id, nextRunAt: "2026-12-04T11:00:00Z" },
      { ...earlierSolo, id: "f-done", originSessionId: completedSolo.id },
      { ...earlierSolo, id: "f-run", originSessionId: runningSolo.id },
      { ...earlierSolo, id: "f-off", enabled: false, originSessionId: soloSession.id, nextRunAt: "2026-12-04T09:00:00Z" },
    ],
  );
  assert.deepEqual([...map.keys()].sort(), ["s1", "solo", "solo-int"]);
  assert.equal(map.get("s1")?.id, "f-todo");
  assert.equal(map.get("solo")?.id, "f-earlier");
  assert.equal(map.get("solo")?.canCancel, true);
  assert.equal(map.get("solo-int")?.id, "f-int");
});

test("cancelled assignments stay out of Todo steps and follow-ups", () => {
  const lead = { ...session, id: "lead", status: "waiting_input", unread: false };
  const cancelled = {
    ...session, id: "cancelled", status: "failed", unread: true,
    assignment: {
      sourceSessionId: lead.id, sourceAgentId: "lead-agent", title: "Cancelled",
      prompt: "Check", progress: null, acceptedAt: null, note: null,
      cancelledAt: date, cancelReason: "不再需要",
    },
  };
  assert.deepEqual(step(todo, [lead, cancelled]), step(todo, [lead]));
  assert.deepEqual(step(todo, [cancelled]), step(todo));
  const needsMe = { ...todo, status: "needs_me", needsMeReason: "后台服务已重启，会话已中断，发消息可继续" };
  assert.deepEqual(step(needsMe, [{ ...cancelled, status: "interrupted" }]),
    { kind: "attention", reason: needsMe.needsMeReason });
  const nextRunAt = "2026-12-18T09:20:00Z";
  const bound = { ...reminder, originSessionId: cancelled.id, nextRunAt };
  assert.deepEqual(step(todo, [lead, cancelled], new Map(), [], [bound]), step(todo, [lead]));
  assert.equal(todoSessionFollowupDetails(todo, [lead, cancelled], [bound]).size, 0);
  assert.deepEqual([...todoSessionFollowups(todo, [lead, cancelled], [bound]).keys()], []);
  const unbound = { ...reminder, nextRunAt };
  assert.deepEqual([...todoSessionFollowups(todo, [lead, cancelled], [unbound]).keys()], [lead.id]);
});
