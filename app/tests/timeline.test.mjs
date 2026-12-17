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
      ? 'export const interfaceLanguage = () => "zh-CN"'
      : undefined,
  }],
});
const { buildTimeline } = await vite.ssrLoadModule("/src/lib/timeline.ts").finally(() => vite.close());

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
