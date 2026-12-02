import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import {
  attachmentPreviewType, canPreviewAttachment, decodeTranscriptAttachment,
} from "../src/lib/transcriptAttachment.ts";

const vite = await createServer({
  root: fileURLToPath(new URL("../", import.meta.url)),
  appType: "custom",
  configFile: false,
  optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true, ws: false, watch: null },
  plugins: [{
    name: "transcript-test-language",
    enforce: "pre",
    resolveId: (id) => id === "./preferences" ? "\0transcript-test-language" : undefined,
    load: (id) => id === "\0transcript-test-language"
      ? 'export const interfaceLanguage = () => "zh-CN"'
      : undefined,
  }],
});
const { buildTimeline, findMessageAnchor } = await vite.ssrLoadModule("/src/lib/timeline.ts").finally(() => vite.close());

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

test("streamed messages keep their first sequence through interleaving, replay, and final text", () => {
  const prefix = [
    event(1, "user_message", { text: "Start" }),
    event(2, "turn_started"),
    event(3, "assistant_delta", { text: "First", data: { itemId: "one" } }),
    event(4, "tool_started", { tool: "bash", title: "test" }),
    event(5, "assistant_delta", { text: "Second", data: { itemId: "two" } }),
  ];
  const replay = [
    ...prefix,
    event(6, "user_message", { text: "Steer" }),
    event(7, "assistant_delta", { text: " draft", data: { itemId: "one" } }),
    event(8, "assistant_message", { text: "First final.", data: { itemId: "one" } }),
    event(9, "assistant_message", { text: "Second final." }),
    event(10, "turn_completed"),
    event(11, "assistant_delta", { text: "Third" }),
    event(12, "assistant_message", { text: "Third final." }),
    event(13, "plan", { text: "Proposed plan" }),
  ];

  for (const view of ["conversation", "execution"]) {
    const live = buildTimeline(prefix, view);
    assert.equal(findMessageAnchor(live, 3), 3);
    assert.equal(findMessageAnchor(live, 8), undefined);
    const saved = buildTimeline(replay, view);
    assert.deepEqual(saved.filter((row) => row.kind === "assistant").map((row) => row.finalSeq), [8, 9, 12]);
    assert.deepEqual(saved.filter((row) => row.kind === "assistant").map(({ seq, text }) => [seq, text]), [
      [3, "First final."],
      [5, "Second final."],
      [11, "Third final."],
    ]);
    for (const seq of [3, 7, 8]) assert.equal(findMessageAnchor(saved, seq), 3);
    assert.equal(findMessageAnchor(saved, 9), 5);
    assert.equal(findMessageAnchor(saved, 12), 11);
    assert.equal(findMessageAnchor(saved, 13), 13);
    assert.equal(findMessageAnchor(saved, 4), undefined);
  }
});

test("a fake-runtime final message without an item ID still resolves to the streamed message", () => {
  const timeline = buildTimeline([
    event(1, "assistant_delta", { text: "Working", data: { itemId: "fake" } }),
    event(2, "assistant_message", { text: "Working on it." }),
  ], "conversation");
  assert.equal(timeline.length, 1);
  assert.equal(timeline[0].text, "Working on it.");
  assert.equal(findMessageAnchor(timeline, 2), 1);
});

test("parallel tool milestones update in place and keep streamed output across completion", () => {
  const running = [
    event(1, "tool_started", { tool: "bash", title: "first", data: { itemId: "first" } }),
    event(2, "tool_started", { tool: "bash", title: "second", data: { itemId: "second" } }),
    event(3, "tool_output_delta", { text: "progress", data: { itemId: "first" } }),
  ];
  assert.deepEqual(buildTimeline(running, "conversation").map(({ seq, status, output }) => [seq, status, output]), [
    [1, "running", "progress"],
    [2, "running", ""],
  ]);
  const replay = [
    ...running,
    event(4, "tool_completed", { data: { itemId: "first", exitCode: 1 }, status: "completed" }),
    event(5, "tool_completed", { data: { itemId: "second" }, text: "done" }),
  ];
  for (const view of ["conversation", "execution"]) {
    assert.deepEqual(buildTimeline(replay, view).map(({ seq, status, output }) => [seq, status, output]), [
      [1, "failed", "progress"],
      [2, "completed", "done"],
    ]);
  }
  assert.ok(buildTimeline(running, "conversation", "interrupted").every((row) => row.status === "interrupted"));
});

test("compact plan updates reuse a row while execution mode retains each update and approval detail", () => {
  const saved = [
    event(1, "plan", { data: { steps: [{ title: "Test", status: "in_progress" }] } }),
    event(2, "plan", { data: { plan: [{ step: "Test", status: "completed" }] } }),
    event(3, "approval_requested", { data: { id: "approval", title: "Command", detail: "command details" } }),
    event(4, "approval_resolved", { data: { approvalId: "approval", decision: "acceptForSession" } }),
    event(5, "approval_resolved", { status: "approved_for_session" }),
    event(6, "approval_resolved", { status: "decline" }),
  ];
  const compact = buildTimeline(saved, "conversation");
  assert.deepEqual(compact.map(({ seq }) => seq), [1, 4, 5, 6]);
  assert.equal(compact[0].steps[0].status, "completed");
  const execution = buildTimeline(saved, "execution");
  assert.deepEqual(execution.map(({ seq }) => seq), [1, 2, 3, 4, 5, 6]);
  assert.equal(execution[2].request.detail, "command details");
  for (const timeline of [compact, execution]) {
    assert.deepEqual(timeline.filter((row) => row.kind === "notice").map(({ text }) => text), [
      "已批准本次会话", "已批准本次会话", "已拒绝",
    ]);
  }
});

test("attachment metadata preserves its RPC index when replay skips malformed slots", () => {
  const [message] = buildTimeline([
    event(3, "user_message", { data: { attachments: [null, { name: "image.png", mimeType: "image/png" }, { name: "note.txt" }] } }),
  ], "conversation");
  assert.deepEqual(message.attachments, [
    { index: 1, name: "image.png", mimeType: "image/png" },
    { index: 2, name: "note.txt", mimeType: undefined },
  ]);
});

test("attachment previews require a bounded raster image and downloads require valid base64", () => {
  const png = decodeTranscriptAttachment({ name: "../art.png", mimeType: "IMAGE/PNG", dataBase64: "iVBORw0KGgo=" });
  assert.equal(png.name, ".._art.png");
  assert.equal(attachmentPreviewType(png.mimeType, png.bytes), "image/png");
  assert.equal(canPreviewAttachment("legacy.JPG"), true);
  assert.equal(canPreviewAttachment("spoof.png", "text/html"), false);
  const spoof = decodeTranscriptAttachment({ name: "spoof.png", mimeType: "image/png", dataBase64: btoa("<html>") });
  assert.equal(attachmentPreviewType(spoof.mimeType, spoof.bytes), undefined);
  assert.equal(attachmentPreviewType("image/svg+xml", png.bytes), undefined);
  const oversized = new Uint8Array(1024 * 1024 + 1);
  oversized.set(png.bytes);
  assert.equal(attachmentPreviewType("image/png", oversized), undefined);
  assert.throws(() => decodeTranscriptAttachment({ name: "invalid.txt", mimeType: "text/plain", dataBase64: "Zg?=" }));
  assert.throws(() => decodeTranscriptAttachment({ name: "invalid.txt", mimeType: "text/plain", dataBase64: "Zh==" }));
});
