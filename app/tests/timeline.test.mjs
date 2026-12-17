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
  buildTimeline, formatCommandRunningElapsed, longRunningCommandLabel, oldestRunningCommand,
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
