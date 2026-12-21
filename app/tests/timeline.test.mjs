import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const vite = await createServer({
  root: fileURLToPath(new URL("../", import.meta.url)),
  appType: "custom",
  configFile: false,
  optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true, ws: false, watch: null },
  plugins: [{
    name: "timeline-test-language",
    enforce: "pre",
    resolveId: (id) => id === "./preferences" || id === "../../lib/preferences" ? "\0timeline-test-language" : undefined,
    load: (id) => id === "\0timeline-test-language"
      ? 'export const interfaceLanguage = () => globalThis.__agentaTestLanguage ?? "zh-CN"'
      : undefined,
  }],
});
const {
  buildTimeline, compactInlineActivity, formatCommandRunningElapsed, longRunningCommandLabel, oldestRunningCommand,
} = await vite.ssrLoadModule("/src/lib/timeline.ts").finally(() => vite.close());

const event = (seq, kind, fields = {}) => ({
  id: `event-${seq}`,
  sessionId: "session",
  createdAt: "2026-12-01T08:00:00Z",
  seq,
  kind,
  text: null,
  title: null,
  tool: null,
  status: null,
  data: null,
  ...fields,
});

test("approval receipts follow native option tone instead of opaque option ids", () => {
  const timeline = buildTimeline([
    event(1, "approval_requested", {
      data: {
        id: "opaque-reject",
        title: "Opaque rejection",
        options: [{ id: "accept", label: "拒绝", tone: "danger" }],
      },
    }),
    event(2, "approval_resolved", { data: { approvalId: "opaque-reject", decision: "accept" } }),
    event(3, "approval_requested", {
      data: {
        id: "opaque-allow",
        title: "Opaque approval",
        options: [{ id: "decline", label: "允许", tone: "primary" }],
      },
    }),
    event(4, "approval_resolved", { data: { approvalId: "opaque-allow", decision: "decline" } }),
    event(5, "approval_requested", {
      data: {
        id: "opaque-unknown",
        title: "Ambiguous label",
        options: [{ id: "accept", label: "Do not approve", tone: "default" }],
      },
    }),
    event(6, "approval_resolved", { data: { approvalId: "opaque-unknown", decision: "accept" } }),
  ], "inline");

  assert.deepEqual(timeline.map((entry) => [entry.kind, entry.text]), [
    ["notice", "已拒绝"],
    ["approvalReceipt", "已批准"],
    ["notice", "Do not approve"],
  ]);
  assert.equal(timeline[0].noticeTone, "warning");
  assert.equal(timeline[2].noticeTone, "warning");
});

const STALLED = "会话长时间没有新进展，请检查运行状态";

test("watchdog reminders recover only after real progress, not status metadata", () => {
  for (const notice of [
    { kind: "notice", text: STALLED, data: { watchdog: "stalled_turn" } },
    { kind: "notice", text: STALLED },
  ]) {
    const metadataOnly = buildTimeline([
      event(1, notice.kind, notice),
      event(2, "turn_started"),
      event(3, "status", { status: "running" }),
      event(4, "turn_completed", { status: "completed" }),
      event(5, "status", { status: "waiting_input" }),
    ], "inline", "waiting_input");
    assert.equal(metadataOnly.length, 1);
    assert.equal(metadataOnly[0].kind, "notice");
    assert.equal(metadataOnly[0].watchdog, "active");
    assert.equal(metadataOnly[0].noticeTone, "warning");
    assert.equal(metadataOnly[0].text, STALLED);

    const recovered = buildTimeline([
      event(1, notice.kind, notice),
      event(2, "status", { status: "running" }),
      event(3, "assistant_message", { text: "继续处理" }),
    ], "inline", "running");
    assert.equal(recovered[0].watchdog, "recovered");
    assert.equal(recovered[0].noticeTone, "success");

    const execution = buildTimeline([
      event(1, notice.kind, notice),
      event(2, "tool_started", { tool: "bash", data: { itemId: "cmd", command: "make" } }),
    ], "execution", "running");
    assert.equal(execution.find((entry) => entry.watchdog)?.watchdog, "recovered");
  }
});

test("watchdog reminders ignore empty or synthetic metadata and recover on substantive events", () => {
  const empty = buildTimeline([
    event(1, "notice", { text: STALLED }),
    event(2, "assistant_delta", { text: "  " }),
    event(3, "reasoning_delta", { text: "" }),
    event(4, "tool_output_delta", { text: "" }),
    event(5, "file_change", { data: { changes: [] } }),
    event(6, "plan", { data: { steps: [] } }),
    event(7, "user_message", { text: "resume", data: { autoResume: true } }),
    event(8, "user_message", { text: "member replied", data: { delegationFollowup: true } }),
    event(9, "user_message", { text: "补充说明" }),
    event(10, "tool_completed", { tool: "bash", status: "interrupted", data: { itemId: "cmd", exitCode: 1 } }),
    event(11, "tool_completed", { tool: "bash", status: "declined", data: { itemId: "cmd" } }),
  ], "inline", "running");
  assert.equal(empty.find((entry) => entry.watchdog)?.watchdog, "active");

  const progressEvents = [
    event(2, "assistant_delta", { text: "开始" }),
    event(2, "reasoning_delta", { text: "思考" }),
    event(2, "tool_started", { tool: "bash", data: { itemId: "cmd", command: "make" } }),
    event(2, "tool_output_delta", { text: "compiling" }),
    event(2, "tool_completed", { tool: "bash", status: "failed", data: { itemId: "cmd", exitCode: 1 } }),
    event(2, "file_change", { data: { changes: [{ path: "a.ts" }] } }),
    event(2, "plan", { data: { steps: [{ title: "Verify", status: "inProgress" }] } }),
  ];
  for (const progress of progressEvents) {
    const timeline = buildTimeline([event(1, "notice", { text: STALLED }), progress], "inline", "running");
    assert.equal(timeline.find((entry) => entry.watchdog)?.watchdog, "recovered", progress.kind);
  }
});

test("user supplements and auto-resume wait for real progress, and turn boundaries stop recovery", () => {
  const pending = buildTimeline([
    event(1, "turn_started"),
    event(2, "notice", { text: STALLED, data: { watchdog: "stalled_turn" } }),
    event(3, "user_message", { text: "补充说明" }),
    event(4, "user_message", { text: "resume", data: { autoResume: true } }),
    event(5, "status", { status: "running" }),
  ], "inline", "running");
  assert.equal(pending.find((entry) => entry.watchdog)?.watchdog, "active");

  const sameTurn = buildTimeline([
    event(1, "turn_started"),
    event(2, "notice", { text: STALLED, data: { watchdog: "stalled_turn" } }),
    event(3, "user_message", { text: "补充说明" }),
    event(4, "assistant_message", { text: "收到补充，继续处理" }),
  ], "inline", "running");
  assert.equal(sameTurn.find((entry) => entry.watchdog)?.watchdog, "recovered");

  for (const ending of [
    event(4, "turn_completed", { status: "failed" }),
    event(4, "turn_completed", { status: "interrupted" }),
    event(4, "status", { status: "failed" }),
    event(4, "status", { status: "interrupted" }),
    event(4, "turn_completed", { status: "completed" }),
  ]) {
    const nextTurn = buildTimeline([
      event(1, "turn_started"),
      event(2, "notice", { text: STALLED, data: { watchdog: "stalled_turn" } }),
      event(3, "user_message", { text: "补充说明" }),
      ending,
      event(5, "turn_started"),
      event(6, "assistant_message", { text: "下一轮输出" }),
      event(7, "tool_output_delta", { text: "output" }),
    ], "inline", "running");
    assert.equal(nextTurn.find((entry) => entry.watchdog)?.watchdog, "active",
      `${ending.kind}:${ending.status}`);
  }

  const withoutCompletion = buildTimeline([
    event(1, "notice", { text: STALLED, data: { watchdog: "stalled_turn" } }),
    event(2, "user_message", { text: "补充说明" }),
    event(3, "turn_started"),
    event(4, "assistant_message", { text: "下一轮输出" }),
  ], "inline", "running");
  assert.equal(withoutCompletion.find((entry) => entry.watchdog)?.watchdog, "active");
});

test("historical watchdog notices recover on a real command result without hiding failure", () => {
  const failed = buildTimeline([
    event(1, "turn_started"),
    event(2, "tool_started", { tool: "bash", data: { itemId: "build", command: "make test" } }),
    event(3, "notice", { text: STALLED }),
    event(4, "tool_completed", { tool: "bash", status: "failed", data: { itemId: "build", exitCode: 2 } }),
    event(5, "turn_completed", { status: "failed" }),
  ], "inline", "failed");
  const notice = failed.find((entry) => entry.watchdog);
  assert.equal(notice?.kind, "notice");
  assert.equal(notice?.watchdog, "recovered");
  assert.equal(notice?.noticeTone, "success");
  const tool = failed.find((entry) => entry.kind === "tool");
  assert.equal(tool?.status, "failed");
  assert.equal(tool?.exitCode, 2);
  assert.equal(failed.some((entry) => entry.kind === "error" && entry.text === "回合失败"), false);

  const statusOnlyFailure = buildTimeline([
    event(1, "notice", { text: STALLED, data: { watchdog: "stalled_turn" } }),
    event(2, "status", { status: "failed" }),
  ], "inline", "failed");
  assert.equal(statusOnlyFailure.length, 1);
  assert.equal(statusOnlyFailure[0].kind, "notice");
  assert.equal(statusOnlyFailure[0].watchdog, "active");

  const completed = buildTimeline([
    event(1, "tool_started", { tool: "bash", data: { itemId: "build", command: "make test" } }),
    event(2, "notice", { text: STALLED }),
    event(3, "tool_completed", { tool: "bash", data: { itemId: "build", exitCode: 0 } }),
    event(4, "assistant_message", { text: "完成" }),
    event(5, "turn_completed", { status: "completed" }),
  ], "inline", "waiting_input");
  assert.equal(completed.find((entry) => entry.watchdog)?.watchdog, "recovered");
  assert.equal(completed.some((entry) => entry.kind === "error" || (entry.kind === "tool" && entry.status === "failed")), false);
});

test("long-running command durations format actual elapsed time", () => {
  const startedAt = Date.parse("2026-12-01T08:00:00Z");
  assert.equal(formatCommandRunningElapsed(startedAt, startedAt + 30 * 60_000), "命令已运行 30 分钟");
  assert.equal(formatCommandRunningElapsed(startedAt, startedAt + 35 * 60_000 + 59_000), "命令已运行 35 分钟");
  assert.equal(formatCommandRunningElapsed(startedAt, startedAt + 90 * 60_000), "命令已运行 1 小时 30 分钟");
  assert.equal(formatCommandRunningElapsed(startedAt, startedAt + 120 * 60_000), "命令已运行 2 小时");

  const running = {
    kind: "tool", name: "bash", title: "sleep 3600", output: "", status: "running",
    seq: 1, at: new Date(startedAt).toISOString(),
  };
  assert.equal(longRunningCommandLabel(running, startedAt + 29 * 60_000), undefined);
  assert.equal(longRunningCommandLabel(running, startedAt + 30 * 60_000), "命令已运行 30 分钟");
  assert.equal(longRunningCommandLabel({ ...running, status: "completed" }, startedAt + 60 * 60_000), undefined);

  const newer = { ...running, seq: 2, at: new Date(startedAt + 20 * 60_000).toISOString() };
  const older = { ...running, seq: 1 };
  const group = { kind: "actions", seq: 1, at: older.at, entries: [newer, older] };
  assert.equal(oldestRunningCommand([group]), older);
  assert.equal(oldestRunningCommand([{ ...group, entries: [{ ...newer, name: "read" }] }]), undefined);
});

test("async question_requested replaces the streaming draft for the same item and records answers", () => {
  const timeline = buildTimeline([
    event(1, "assistant_delta", { text: "Which target?", data: { itemId: "call_async" } }),
    event(2, "question_requested", {
      text: "Which target?",
      data: {
        requestId: "call_async",
        itemId: "call_async",
        turnId: "turn-1",
        blocking: false,
        delivery: "steer_or_message",
        textOnly: false,
        allowDismiss: true,
        questions: [{
          id: "q1",
          header: "Target",
          question: "Which target should I use?",
          options: [{ label: "Local", description: "Local workspace" }, { label: "Remote", description: "" }],
          allowCustom: true,
          multiSelect: false,
          secret: false,
        }],
      },
    }),
    event(3, "question_resolved", {
      data: { requestId: "call_async", outcome: "answered", deliveryUsed: "steer", answer: "Local" },
    }),
  ], "inline", "waiting_input");
  assert.deepEqual(timeline.map((entry) => entry.kind), ["question"]);
  const question = timeline[0];
  assert.equal(question.requestId, "call_async");
  assert.equal(question.itemId, "call_async");
  assert.equal(question.delivery, "steer_or_message");
  assert.equal(question.blocking, false);
  assert.equal(question.allowDismiss, true);
  assert.equal(question.questions[0].prompt, "Which target should I use?");
  assert.equal(question.questions[0].header, "Target");
  assert.deepEqual(question.questions[0].options.map((option) => [option.label, option.description]),
    [["Local", "Local workspace"], ["Remote", ""]]);
  assert.equal(question.status, "answered");
  assert.equal(question.answer, "Local");
});

test("timeline question cards converge on resolved, dismissed, superseded, and targeted answers", () => {
  const request = (id, seq) => event(seq, "question_requested", {
    data: {
      requestId: id,
      turnId: "turn-1",
      blocking: false,
      delivery: "steer_or_message",
      allowDismiss: true,
      questions: [{ id: "q", header: "", question: `Question ${id}?`, options: [{ label: "Option" }] }],
    },
  });
  const base = [request("q1", 1), request("q2", 2)];

  const automatic = buildTimeline([
    ...base,
    event(3, "user_message", { text: "Scheduled", data: { scheduledFollowup: true } }),
    event(4, "user_message", { text: "Member replied", data: { delegationFollowup: true } }),
  ], "conversation", "running");
  assert.deepEqual(automatic.filter((entry) => entry.kind === "question").map((entry) => [entry.requestId, entry.status]),
    [["q1", "pending"], ["q2", "pending"]]);

  const targeted = buildTimeline([
    ...base,
    event(3, "user_message", {
      text: "Local",
      data: { questionAnswer: { actionId: "q1", question: "Question q1?", answer: "Local" } },
    }),
  ], "conversation", "running");
  assert.deepEqual(targeted.filter((entry) => entry.kind === "question")
    .map((entry) => [entry.requestId, entry.status, entry.answer]),
  [["q1", "answered", "Local"], ["q2", "pending", undefined]]);

  const replied = buildTimeline([
    ...base,
    event(3, "user_message", { text: "I replied in the composer." }),
  ], "conversation", "running");
  assert.deepEqual(replied.filter((entry) => entry.kind === "question").map((entry) => [entry.requestId, entry.status]),
    [["q1", "superseded"], ["q2", "superseded"]]);

  const dismissed = buildTimeline([
    request("q3", 1),
    event(2, "question_resolved", { data: { requestId: "q3", outcome: "dismissed" } }),
  ], "inline", "waiting_input");
  assert.equal(dismissed[0].status, "dismissed");

  const legacyResolution = buildTimeline([
    request("q4", 1),
    event(2, "question_resolved", { data: { requestId: "q4", outcome: "answered", answers: { q: ["Option"] } } }),
  ], "inline", "waiting_input");
  assert.equal(legacyResolution[0].status, "answered");
  assert.equal(legacyResolution[0].answer, "Option");
});

test("timeline keeps async questions across turn completion but closes rpc and settled prompts", () => {
  const timeline = buildTimeline([
    event(1, "question_requested", {
      data: {
        requestId: "rpc",
        turnId: "t1",
        blocking: true,
        questions: [{ id: "q", question: "RPC question?" }],
      },
    }),
    event(2, "question_requested", {
      data: {
        requestId: "prompt",
        turnId: "t1",
        blocking: true,
        delivery: "prompt",
        questions: [{ id: "q", question: "Prompt question?" }],
      },
    }),
    event(3, "question_requested", {
      data: {
        requestId: "async",
        turnId: "t1",
        blocking: false,
        delivery: "steer_or_message",
        questions: [{ id: "q", question: "Async question?" }],
      },
    }),
    event(4, "turn_completed", { status: "completed", data: { turn: { id: "t1" } } }),
  ], "conversation", "waiting_input");
  assert.deepEqual(timeline.filter((entry) => entry.kind === "question").map((entry) => [entry.requestId, entry.status]),
    [["rpc", "ended"], ["prompt", "ended"], ["async", "pending"]]);

  const waitingPrompt = buildTimeline([
    event(1, "question_requested", {
      data: {
        requestId: "prompt-waiting",
        turnId: "t1",
        blocking: true,
        delivery: "prompt",
        questions: [{ id: "q", question: "Waiting prompt?" }],
      },
    }),
    event(2, "turn_completed", {
      status: "end_turn",
      data: { turn: { id: "t1" }, waitingQuestion: true },
    }),
  ], "conversation", "waiting_input");
  assert.equal(waitingPrompt[0].kind, "question");
  assert.equal(waitingPrompt[0].status, "pending");
});

test("inline compact keeps async question cards visible outside folded work", () => {
  const events = [
    event(1, "user_message", { text: "Do work" }),
    event(2, "turn_started", { data: { turn: { id: "t1" } } }),
    event(3, "assistant_delta", { text: "Question draft", data: { itemId: "call_1" } }),
    event(4, "question_requested", {
      data: {
        requestId: "call_1", itemId: "call_1", turnId: "t1", blocking: false,
        delivery: "steer_or_message", allowDismiss: true,
        questions: [{ id: "q", question: "Which?", options: [{ label: "A" }] }],
      },
    }),
    event(5, "tool_started", { tool: "bash", data: { itemId: "cmd", command: "make" } }),
    event(6, "tool_completed", { tool: "bash", data: { itemId: "cmd", exitCode: 0 } }),
    event(7, "turn_completed", { status: "completed", data: { turn: { id: "t1" } } }),
  ];
  const timeline = buildTimeline(events, "inline", "waiting_input");
  const compact = compactInlineActivity(timeline, events, "waiting_input");
  assert.equal(compact.some((entry) => entry.kind === "assistant"), false);
  const question = compact.find((entry) => entry.kind === "question");
  assert.equal(question?.requestId, "call_1");
  assert.equal(question?.status, "pending");
});

test("timeline ignores replayed resolved durable questions but allows a reused rpc id", () => {
  const durableRequest = event(1, "question_requested", {
    data: {
      requestId: "durable", blocking: false, delivery: "steer_or_message",
      interaction: { id: "durable", durability: "durable", state: "opened" },
      questions: [{ id: "q", question: "Durable question?" }],
    },
  });
  const durableResolved = event(2, "question_resolved", {
    data: {
      requestId: "durable", outcome: "answered", delivery: "steer_or_message", answer: "Yes",
      interaction: { id: "durable", durability: "durable", state: "resolved", outcome: "answered" },
    },
  });
  const durableReplay = event(3, "question_requested", {
    data: {
      requestId: "durable", blocking: false, delivery: "steer_or_message",
      interaction: { id: "durable", durability: "durable", state: "opened" },
      questions: [{ id: "q", question: "Replayed durable question?" }],
    },
  });
  const durableTimeline = buildTimeline([durableRequest, durableResolved, durableReplay], "conversation", "waiting_input");
  const durableEntries = durableTimeline.filter((entry) => entry.kind === "question");
  assert.equal(durableEntries.length, 1);
  assert.equal(durableEntries[0].status, "answered");
  assert.equal(durableEntries[0].answer, "Yes");

  const partialReplay = buildTimeline([
    event(2, "question_resolved", {
      data: {
        requestId: "durable", outcome: "answered", delivery: "steer_or_message",
        interaction: { id: "durable", durability: "durable", state: "resolved", outcome: "answered" },
      },
    }),
    event(3, "question_requested", {
      data: {
        requestId: "durable", blocking: false, delivery: "steer_or_message",
        questions: [{ id: "q", question: "Replayed from an older page?" }],
      },
    }),
  ], "conversation", "waiting_input");
  assert.equal(partialReplay.filter((entry) => entry.kind === "question").length, 0);

  const rpcRequest = (seq, question) => event(seq, "question_requested", {
    data: {
      requestId: "rpc", blocking: true, delivery: "rpc", turnId: "turn-1",
      interaction: { id: "rpc", durability: "ephemeral_rpc", state: "opened" },
      questions: [{ id: "q", question }],
    },
  });
  const rpcResolve = (seq, outcome = "answered") => event(seq, "question_resolved", {
    data: {
      requestId: "rpc", outcome, delivery: "rpc",
      interaction: { id: "rpc", durability: "ephemeral_rpc", state: "resolved", outcome },
    },
  });
  const rpcTimeline = buildTimeline([
    rpcRequest(1, "First RPC?"),
    rpcResolve(2),
    rpcRequest(3, "Reused RPC?"),
  ], "conversation", "running");
  const rpcEntries = rpcTimeline.filter((entry) => entry.kind === "question");
  assert.deepEqual(rpcEntries.map((entry) => [entry.requestId, entry.status, entry.questions[0].prompt]),
    [["rpc", "answered", "First RPC?"], ["rpc", "pending", "Reused RPC?"]]);

  const secondRpcTimeline = buildTimeline([
    rpcRequest(1, "First RPC?"),
    rpcResolve(2),
    rpcRequest(3, "Reused RPC?"),
    rpcResolve(4),
  ], "conversation", "waiting_input");
  assert.deepEqual(secondRpcTimeline.filter((entry) => entry.kind === "question").map((entry) => entry.status),
    ["answered", "answered"]);
});

test("timeline turn boundaries match backend turn ids for rpc, prompt, and async questions", () => {
  const question = (requestId, turnId, delivery = "rpc", blocking = delivery === "rpc") => event(1, "question_requested", {
    data: {
      requestId, turnId, blocking,
      ...(delivery === "rpc" ? {} : { delivery }),
      questions: [{ id: "q", question: `${requestId}?` }],
    },
  });
  const statusOf = (timeline, requestId) =>
    timeline.find((entry) => entry.kind === "question" && entry.requestId === requestId)?.status;

  const rpc = question("rpc", "B");
  const startedB = event(2, "turn_started", { data: { turn: { id: "B" } } });
  const completedA = event(3, "turn_completed", { status: "completed", data: { turn: { id: "A" } } });
  assert.equal(statusOf(buildTimeline([rpc, startedB, completedA], "conversation", "running"), "rpc"), "pending");
  assert.equal(statusOf(buildTimeline([
    rpc, startedB, completedA,
    event(4, "turn_completed", { status: "completed", data: { turn: { id: "B" } } }),
  ], "conversation", "waiting_input"), "rpc"), "ended");
  assert.equal(statusOf(buildTimeline([
    rpc, event(2, "turn_started", { data: { turn: { id: "C" } } }),
  ], "conversation", "running"), "rpc"), "ended");
  assert.equal(statusOf(buildTimeline([
    rpc,
    event(2, "turn_started", { data: { turnId: "B" } }),
    event(3, "turn_completed", { status: "completed", data: { turnId: "A" } }),
  ], "conversation", "running"), "rpc"), "pending");

  const prompt = question("prompt", "B", "prompt", true);
  assert.equal(statusOf(buildTimeline([
    prompt,
    event(2, "turn_started", { data: { turn: { id: "C" } } }),
    event(3, "turn_completed", { status: "completed", data: { turn: { id: "C" } } }),
  ], "conversation", "waiting_input"), "prompt"), "pending");
  assert.equal(statusOf(buildTimeline([
    prompt, event(2, "turn_completed", { status: "completed", data: { turn: { id: "B" } } }),
  ], "conversation", "waiting_input"), "prompt"), "ended");
  assert.equal(statusOf(buildTimeline([
    prompt, event(2, "turn_completed", { status: "end_turn", data: { turn: { id: "B" }, waitingQuestion: true } }),
  ], "conversation", "waiting_input"), "prompt"), "pending");

  const asyncQuestion = question("async", "B", "steer_or_message", false);
  assert.equal(statusOf(buildTimeline([
    asyncQuestion,
    event(2, "turn_started", { data: { turn: { id: "C" } } }),
    event(3, "turn_completed", { status: "completed", data: { turn: { id: "B" } } }),
  ], "conversation", "waiting_input"), "async"), "pending");
});
