import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { todoNextSteps, todoSessionFollowups } from "../src/lib/todoLifecycle.ts";

const vite = await createServer({
  root: fileURLToPath(new URL("../", import.meta.url)),
  appType: "custom",
  configFile: false,
  optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true, ws: false, watch: null },
  plugins: [{
    name: "team-test-preferences",
    enforce: "pre",
    resolveId: (id) => id === "./preferences" ? "\0test-language" : undefined,
    load: (id) => id === "\0test-language" ? 'export const interfaceLanguage = () => "zh-CN"' : undefined,
  }],
});
const { executionLabel, shortIdentity, approvalLabel } = await vite.ssrLoadModule("/src/lib/teamRuntime.ts");
const {
  assignmentLastActivityAt, assignmentOrigin, assignmentState, canDelegate, isAssignmentClosed,
  isAssignmentOpen, teamAssignments,
} =
  await vite.ssrLoadModule("/src/lib/teamTasks.ts").finally(() => vite.close());

const todo = { id: "goal", status: "in_progress", groupId: "team" };

test("mixed assignments show confirmed models, isolate provider catalogs and disambiguate colliding IDs", () => {
  const catalogs = [{ kind: "codex", models: [{ id: "fast", name: "Codex Fast" }] }];
  assert.equal(executionLabel({ runtime: "codex", model: "fast" }, catalogs), "Codex · Codex Fast");
  assert.equal(executionLabel({ runtime: "antigravity", model: "fast" }, catalogs), "Antigravity · fast");
  assert.equal(executionLabel({ runtime: "antigravity", model: " " }, catalogs), "Antigravity · 模型未上报");
  assert.equal(executionLabel({ runtime: "dsh", model: '["provider","actual-model"]' }), "DSH · actual-model · provider");
  assert.equal(executionLabel({ runtime: "other", model: "model" }), "未知运行时 · model");
  const ids = ["abcdef1-xxx", "abcdef2-xxx", "123456789"];
  assert.deepEqual(ids.map((id) => shortIdentity(id, ids)), ["abcdef1", "abcdef2", "123456"]);
});

test("a member choice, tool permission and command are scoped to the exact session", () => {
  const as = (kind) => ({ id: "a", status: "waiting_approval", pendingApproval: { sessionId: "a", kind } });
  for (const runtime of ["dsh", "antigravity", "codex"]) {
    const question = { ...as("user_input"), runtime };
    assert.equal(assignmentState(question), "question");
    assert.equal(approvalLabel(question), "待回答");
    assert.equal(approvalLabel({ ...question, id: "b" }), "待审批");
    assert.equal(approvalLabel(as("other")), "待工具授权");
    assert.equal(approvalLabel(as("command")), "待命令审批");
    assert.equal(assignmentState({ ...question, pendingApproval: null, status: "running" }), "running");
  }
});
const group = { id: "team", leadAgentId: "leader" };
const primary = { id: "main", agentId: "leader", groupId: "team", todoId: todo.id, status: "waiting_input",
  createdAt: "2026-12-12T09:00:00Z", updatedAt: "2026-12-12T09:10:00Z" };
const member = { ...primary, id: "review", agentId: "tester", lastTurnOutcome: "completed",
  assignment: { title: "Review", sourceSessionId: primary.id, sourceAgentId: primary.agentId } };
const parallel = { ...member, id: "verify", status: "running", assignment: { ...member.assignment, title: "Verify" } };
const accepted = { ...member, id: "baseline", assignment: { ...member.assignment, acceptedAt: primary.updatedAt }, unread: true };

test("one member can own parallel assignments and only its addressed thread needs an answer", () => {
  const question = { sessionId: member.id, todoId: todo.id, status: "pending", action: { kind: "askUser" } };
  const tasks = teamAssignments(todo, [primary, accepted, member, parallel, { ...member, status: "archived" },
    { ...member, todoId: "other" }, { ...member, groupId: "other" }], [question, { ...question, status: "approved" }]);
  assert.deepEqual(tasks.map(({ session, state }) => [session.id, state]),
    [["review", "question"], ["verify", "running"], ["baseline", "adopted"]]);
  assert.equal(assignmentOrigin(member, [primary]), primary);
  assert.equal(assignmentOrigin(member, [{ ...primary, todoId: "other" }]), undefined);
  assert.equal(canDelegate(todo, group, primary), true);
  assert.equal(canDelegate({ ...todo, assigneeAgentId: group.leadAgentId }, group, primary), true);
  assert.equal(canDelegate({ ...todo, assigneeAgentId: "tester" }, group, primary), false);
  assert.equal(canDelegate(todo, group, member), false);
  assert.equal(canDelegate(todo, { ...group, leadAgentId: member.agentId }, member), false);
});

test("an accepted result cannot become the main task or intercept an unbound follow-up", () => {
  const tasks = [accepted, member, { ...primary, status: "interrupted" }];
  const steps = todoNextSteps([todo], tasks, new Map(), [], []);
  assert.equal(steps.get(todo.id).sessionId, primary.id);
  const nextRunAt = "2026-12-18T09:20:00Z";
  const reminder = { enabled: true, todoId: todo.id, nextRunAt, prompt: "Check again", timezone: "Asia/Shanghai" };
  const timers = todoSessionFollowups(todo, [accepted, member, primary], [reminder,
    { ...reminder, originSessionId: accepted.id }]);
  assert.deepEqual([...timers.keys()], [primary.id]);
});

test("parallel assignments retain their own activity, progress and follow-up", () => {
  const progress = { percent: 0, summary: "Queued checks", sessionId: member.id, agentId: member.agentId,
    reportedAt: "2026-12-12T17:02:00.123456+08:00" };
  const review = { ...member, lastEventAt: "2026-12-12T09:02:00.123123Z", assignment: { ...member.assignment, progress } };
  const verify = { ...parallel, lastEventAt: "2026-12-12T09:07:00Z" };
  const scopes = [accepted, review, verify, primary];
  const nextRunAt = "2026-12-18T09:20:00Z";
  const followups = todoSessionFollowups(todo, scopes, [
    { enabled: true, todoId: todo.id, originSessionId: review.id, nextRunAt },
    { enabled: true, todoId: todo.id, nextRunAt: "2026-12-17T09:20:00Z" },
  ]);
  const tasks = new Map(teamAssignments(todo, scopes, [], followups).map((entry) => [entry.session.id, entry]));
  assert.equal(tasks.size, 3);
  assert.equal(tasks.get(review.id).lastActivityAt, progress.reportedAt);
  assert.equal(tasks.get(review.id).work.progress, progress);
  assert.equal(tasks.get(review.id).followupAt, nextRunAt);
  assert.equal(tasks.get(verify.id).lastActivityAt, verify.lastEventAt);
  assert.equal(tasks.get(verify.id).work.progress, undefined);
  assert.equal(tasks.get(verify.id).followupAt, undefined);
  assert.equal(tasks.get(accepted.id).lastActivityAt, accepted.assignment.acceptedAt);
  assert.equal(tasks.get(accepted.id).followupAt, undefined);
});

test("activity only uses valid source timestamps from the same assignment", () => {
  const request = { sessionId: member.id, todoId: todo.id, status: "pending", action: { kind: "githubComment" },
    createdAt: "2026-12-12T09:04:00Z" };
  const prior = { ...request, status: "approved", createdAt: "2026-12-12T09:05:00Z", resolvedAt: "2026-12-12T10:00:00Z" };
  const approval = { sessionId: member.id, kind: "command", createdAt: "2026-12-12T09:03:00Z" };
  const review = { ...member, pendingApproval: approval, lastEventAt: "2026-12-12T09:02:00Z" };
  const verify = { ...parallel, lastEventAt: "2026-02-30T12:00:00Z", pendingApproval: approval,
    assignment: { ...parallel.assignment, progress: { percent: 20, summary: "Checking", reportedAt: "0" } } };
  const actions = [request, prior,
    { ...request, createdAt: "bad date", resolvedAt: "2026-12-32T09:04:00Z" },
    { ...prior, todoId: "other", resolvedAt: "2026-12-12T11:00:00Z" },
    { ...request, sessionId: verify.id, todoId: "other" },
    { ...prior, sessionId: "unknown", resolvedAt: "2026-12-12T11:00:00Z" }];
  const [a, b] = teamAssignments(todo, [review, verify], actions);
  assert.equal(a.session.id, review.id);
  assert.equal(a.state, "approval");
  assert.equal(a.request, request);
  assert.equal(a.lastActivityAt, prior.resolvedAt);
  assert.equal(b.session.id, verify.id);
  assert.equal(b.state, "running");
  assert.equal(b.lastActivityAt, undefined);
  assert.equal(assignmentLastActivityAt(review, actions), prior.resolvedAt);
  assert.equal(assignmentLastActivityAt(verify, actions), undefined);
  assert.equal(assignmentLastActivityAt(review, [request]), request.createdAt);
  assert.equal(assignmentLastActivityAt(verify, [{ ...request, sessionId: verify.id, action: { kind: "askUser" } }]),
    request.createdAt);
  assert.equal(assignmentLastActivityAt(review), approval.createdAt);
  assert.equal(assignmentLastActivityAt({ ...review, pendingApproval: { ...approval, kind: "user_input" } }), approval.createdAt);
  assert.equal(assignmentLastActivityAt(member), undefined);
});

test("state distinguishes permission, input, execution and turn outcomes", () => {
  const question = { sessionId: parallel.id, todoId: todo.id, status: "pending", action: { kind: "askUser" } };
  const approval = { ...question, action: { kind: "larkReply" } };
  const waiting = { ...question, questionWaitUntil: "2099-12-12T09:30:00Z" };
  assert.equal(assignmentState(parallel, question), "running");
  assert.equal(assignmentState(parallel, { ...question, questionWaitUntil: "2000-12-12T09:30:00Z" }), "running");
  assert.equal(assignmentState(parallel, waiting), "question");
  assert.equal(assignmentState(parallel, { ...waiting, status: "approved" }), "running");
  assert.equal(assignmentState(parallel, { ...waiting, todoId: "other" }), "running");
  assert.equal(teamAssignments(todo, [parallel], [question, waiting])[0].request, waiting);
  const [deciding] = teamAssignments(todo, [parallel], [question, approval, waiting]);
  assert.equal(deciding.state, "approval");
  assert.equal(deciding.request, approval);
  assert.equal(assignmentState({ ...parallel, status: "waiting_approval" }), "approval");
  assert.equal(assignmentState({ ...parallel, status: "waiting_approval", pendingApproval: {
    sessionId: parallel.id, kind: "user_input",
  } }, approval), "question");
  assert.equal(assignmentState({ ...parallel, pendingApproval: { sessionId: parallel.id, kind: "command" } }, waiting), "approval");
  assert.equal(assignmentState({ ...parallel, status: "starting", lastTurnOutcome: "failed" }), "running");
  assert.equal(assignmentState({ ...member, status: "failed", unread: true }), "failed");
  assert.equal(assignmentState({ ...member, lastTurnOutcome: "failed", unread: true }), "failed");
  assert.equal(assignmentState({ ...member, lastTurnOutcome: "interrupted", unread: true }), "interrupted");
  assert.equal(assignmentState({ ...member, status: "completed", unread: false }), "replied");
  assert.equal(assignmentState({ ...member, unread: false }), "replied");
  assert.equal(assignmentState({ ...accepted, status: "failed", pendingApproval: {
    sessionId: accepted.id, kind: "command",
  } }), "adopted");
});

test("cancelled assignments stay visible as closed audit records", () => {
  const cancelledAt = "2026-12-12T10:00:00Z";
  const cancelled = {
    ...member, id: "cancelled", status: "failed", unread: true,
    assignment: { ...member.assignment, cancelledAt, cancelReason: "不再需要", takenOverByLead: true },
  };
  assert.equal(assignmentState(cancelled), "cancelled");
  assert.equal(assignmentState({ ...cancelled, status: "interrupted" }), "cancelled");
  assert.equal(assignmentState({ ...cancelled, pendingApproval: { sessionId: cancelled.id, kind: "command" } }), "cancelled");
  assert.equal(assignmentState({ ...cancelled, assignment: {
    ...cancelled.assignment, acceptedAt: primary.updatedAt,
  } }), "adopted");
  assert.equal(isAssignmentOpen(cancelled.assignment), false);
  assert.equal(isAssignmentClosed(cancelled.assignment), true);
  assert.equal(isAssignmentOpen(member.assignment), true);
  assert.equal(isAssignmentClosed(member.assignment), false);
  assert.equal(isAssignmentOpen(undefined), false);
  assert.equal(isAssignmentClosed(undefined), false);
  const tasks = teamAssignments(todo, [member, cancelled, accepted, primary], [], undefined, undefined);
  assert.deepEqual(tasks.map(({ session, state }) => [session.id, state]),
    [["review", "replied"], ["baseline", "adopted"], ["cancelled", "cancelled"]]);
  assert.equal(tasks.find(({ session }) => session.id === cancelled.id).followupAt, undefined);
  assert.equal(assignmentLastActivityAt(cancelled), cancelledAt);
});

test("a supplied follow-up stays on its session and only surfaces when idle or replied", () => {
  const idle = { ...member, id: "idle", lastTurnOutcome: null };
  const failed = { ...member, id: "failed", lastTurnOutcome: "failed" };
  const invalid = { ...member, id: "invalid", lastTurnOutcome: null };
  const question = { sessionId: member.id, todoId: todo.id, status: "pending", action: { kind: "askUser" } };
  const nextRunAt = "2026-12-18T09:20:00Z";
  const sessions = [idle, failed, invalid, member, parallel, accepted];
  const followups = new Map(sessions.map(({ id }) => [id, id === invalid.id ? "bad date" : nextRunAt]));
  const tasks = teamAssignments(todo, sessions, [question], followups);
  assert.deepEqual(tasks.filter(({ followupAt }) => followupAt).map(({ session, state, lastActivityAt, followupAt }) =>
    [session.id, state, lastActivityAt, followupAt]), [[idle.id, "idle", undefined, nextRunAt]]);
});

const active = { ...parallel, runtime: "codex", turnId: "turn-2" };
function event(session, seq, kind, data) {
  return { id: `${session.id}:${seq}`, sessionId: session.id, seq, kind, data, createdAt: primary.updatedAt,
    title: null, text: null, tool: null, status: null };
}

const start = event(active, 2, "turn_started", { turn: { id: active.turnId } });
const nativeQuestion = event(active, 3, "question_requested", { requestId: "question", turnId: active.turnId, blocking: true });

function projectNativeQuestion(events, session = active, actions = []) {
  const [task] = teamAssignments(todo, [session], actions, undefined, { [session.id]: events });
  return [task.state, task.nativeQuestion];
}

test("a resumed member can still answer a prompt, but cannot answer a dead RPC or a rewound question", () => {
  const prompt = { ...nativeQuestion, data: { ...nativeQuestion.data, delivery: "prompt" } };
  const restart = event(active, 4, "notice", { interruption: "daemonRestart" });
  const rewind = event(active, 5, "notice", { historyRewind: { afterSeq: 1, beforeSeq: 4 } });
  for (const status of ["waiting_input", "interrupted"]) {
    const session = { ...active, status, turnId: null };
    assert.deepEqual(projectNativeQuestion([start, prompt, restart], session), ["question", prompt]);
    assert.equal(projectNativeQuestion([start, nativeQuestion, restart], session)[1], undefined);
    assert.equal(projectNativeQuestion([start, prompt, restart, rewind], session)[1], undefined);
  }
});

test("a native blocking question waits until its matching answer or cancellation", () => {
  assert.deepEqual(projectNativeQuestion([start, nativeQuestion]), ["question", nativeQuestion]);
  assert.deepEqual(projectNativeQuestion([start, nativeQuestion], { ...active, status: "starting", turnId: null }),
    ["question", nativeQuestion]);
  assert.deepEqual(projectNativeQuestion([start, nativeQuestion,
    event(active, 4, "question_resolved", { requestId: "other", outcome: "answered" })]), ["question", nativeQuestion]);
  for (const outcome of ["answered", "cancelled"]) {
    assert.deepEqual(projectNativeQuestion([start, nativeQuestion,
      event(active, 4, "question_resolved", { requestId: "question", outcome })]), ["running", undefined]);
  }
});

test("native questions and resolutions stay on their assignment even for the same member", () => {
  const other = { ...member, runtime: "codex", status: "running", turnId: active.turnId };
  const foreignAnswer = event(other, 4, "question_resolved", { requestId: "question", outcome: "answered" });
  const events = { [active.id]: [start, nativeQuestion, foreignAnswer], [other.id]: [nativeQuestion] };
  const tasks = teamAssignments(todo, [active, other], [], undefined, events);
  assert.deepEqual(tasks.map(({ session, state, nativeQuestion }) => [session.id, state, nativeQuestion]),
    [[active.id, "question", nativeQuestion], [other.id, "running", undefined]]);
});

test("non-blocking native questions leave execution and earlier blocking questions visible", () => {
  const asyncQuestion = event(active, 4, "question_requested",
    { requestId: "async", turnId: active.turnId, blocking: false });
  assert.deepEqual(projectNativeQuestion([start, asyncQuestion]), ["running", undefined]);
  assert.deepEqual(projectNativeQuestion([start, nativeQuestion, asyncQuestion]), ["question", nativeQuestion]);
});

test("native questions from an older or completed turn do not block execution", () => {
  const legacyQuestion = event(active, 1, "question_requested", { requestId: "legacy" });
  const oldTurnQuestion = event(active, 3, "question_requested", { requestId: "old", turnId: "turn-1" });
  const completion = event(active, 4, "turn_completed", { turn: { id: active.turnId } });
  assert.deepEqual(projectNativeQuestion([legacyQuestion, start], { ...active, turnId: null }), ["running", undefined]);
  assert.deepEqual(projectNativeQuestion([start, oldTurnQuestion], { ...active, turnId: null }), ["running", undefined]);
  assert.deepEqual(projectNativeQuestion([start, nativeQuestion], { ...active, turnId: "turn-3" }), ["running", undefined]);
  assert.deepEqual(projectNativeQuestion([start, nativeQuestion, completion]), ["running", undefined]);
  assert.deepEqual(projectNativeQuestion([start, nativeQuestion,
    event(active, 4, "turn_completed", { turn: { id: "turn-1" } })]), ["question", nativeQuestion]);
});

test("native question history preserves accepted, approval and inactive outcomes", () => {
  const history = [start, nativeQuestion];
  assert.deepEqual(projectNativeQuestion(history, { ...active, runtime: "fake" }), ["running", undefined]);
  const approval = { sessionId: active.id, todoId: todo.id, status: "pending", action: { kind: "githubComment" } };
  assert.deepEqual(projectNativeQuestion(history, active, [approval]), ["approval", undefined]);
  assert.deepEqual(projectNativeQuestion(history, { ...active, status: "waiting_approval" }), ["approval", undefined]);
  assert.deepEqual(projectNativeQuestion(history, { ...active, assignment: accepted.assignment }), ["adopted", undefined]);
  for (const status of ["failed", "interrupted", "waiting_input", "completed"]) {
    assert.deepEqual(projectNativeQuestion(history, { ...active, status }),
      [status === "waiting_input" || status === "completed" ? "replied" : status, undefined]);
  }
  assert.deepEqual(projectNativeQuestion(history, { ...active, status: "waiting_input", lastTurnOutcome: "failed" }),
    ["failed", undefined]);
});
