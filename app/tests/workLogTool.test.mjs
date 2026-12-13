import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

const stubs = {
  preferences: 'export const interfaceLanguage = () => "zh-CN"',
  state: 'export const useApp = () => ({ connection: "online" })',
  ConversationArtifacts: "export const useConversationWorkspace = () => ({ inlineActivity: true })",
  optimisticSend: `
    export * from "/src/lib/optimisticSend.ts";
    export const useOptimisticMessages = (id) => id === "pending" ? [{
      id: "local", sessionId: id, text: "Local only", attachments: [], status: "failed",
      draftKey: "draft", draftSnapshot: {}, afterSeq: 5, createdAt: "2026-12-01T00:00:00Z",
    }] : [];
  `,
};
const vite = await createServer({
  root: fileURLToPath(new URL("../", import.meta.url)),
  appType: "custom",
  configFile: false,
  optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true, ws: false, watch: null },
  plugins: [{
    name: "work-log-test",
    enforce: "pre",
    resolveId(id) {
      const stub = id.split("/").at(-1);
      if (stub in stubs) return "\0" + stub;
    },
    load: (id) => id.startsWith("\0") ? stubs[id.slice(1)] : undefined,
  }],
});
const [{ SessionConversation }, { WorkLogToolContext, WorkLogToolInput, WorkLogToolOutput }] = await Promise.all([
  vite.ssrLoadModule("/src/components/SessionConversation.tsx"),
  vite.ssrLoadModule("/src/components/chat/WorkLog.tsx"),
]).finally(() => vite.close());

const transcript = (events, status, props = {}) => renderToStaticMarkup(createElement(SessionConversation, {
  sessionId: props.sessionId ?? "member",
  session: { id: props.sessionId ?? "member", status, eventCount: events.length },
  events: events.map((event, index) => ({
    sessionId: props.sessionId ?? "member", createdAt: new Date(Date.now() - 20_000 + index * 1000).toISOString(),
    seq: index + 1, ...event,
  })),
  ...props,
}));

test("current tool has a live elapsed time and parallel work retains a visible count", () => {
  const html = transcript([
    { kind: "turn_started" },
    { kind: "tool_started", tool: "read", data: { itemId: "first" } },
    { kind: "tool_started", tool: "bash", data: { itemId: "second", command: "verify" } },
  ], "running");
  assert.match(html, /2 项正在执行/);
  assert.match(html, /transcript-live-status[\s\S]*?verify[\s\S]*?运行中 · \d+ 秒/);
  assert.doesNotMatch(html, /已运行|退出码/);
});

test("a collapsed trace exposes failed, declined and interrupted calls without claiming the whole turn failed", () => {
  const html = transcript([
    { kind: "turn_started" },
    { kind: "tool_completed", tool: "bash", title: "first failure", data: { exitCode: 1 } },
    { kind: "tool_completed", tool: "bash", title: "check inputs", data: { exitCode: 7, durationMs: 440 }, text: "log" },
    { kind: "tool_completed", tool: "read", status: "declined", data: { locations: [{ path: "fixture.md" }] } },
    { kind: "tool_started", tool: "bash", data: { itemId: "pending", command: "build" } },
    { kind: "turn_completed", status: "interrupted" },
  ], "interrupted");
  assert.match(html, /另有 1 项异常/);
  assert.doesNotMatch(html, /first failure|回合失败|运行中|transcript-action-group/);
  assert.match(html, /check inputs[\s\S]*?失败 · 退出码 7 · 440\s*毫秒/);
  assert.match(html, /fixture.md[\s\S]*?已拒绝/);
  assert.match(html, /build[\s\S]*?已打断/);
});

test("single calls open directly and do not invent an elapsed time for a result-only event", () => {
  const html = transcript([
    { kind: "tool_completed", tool: "bash", text: "unavailable", data: { command: "check", exitCode: 2 } },
  ], "waiting_input");
  assert.match(html, /<details[^>]+work-tool[^>]*><summary>/);
  assert.match(html, /失败 · 退出码 2</);
  assert.doesNotMatch(html, /transcript-(action-group|turn-rollup)|毫秒| 秒/);
});

test("bounded output and command blocks offer separate named copy actions", () => {
  const html = renderToStaticMarkup(createElement(WorkLogToolContext, { value: { copy() {}, active: false } },
    createElement(WorkLogToolInput, { text: "check", command: true }),
    createElement(WorkLogToolOutput, { text: "begin" + "x".repeat(1600) + "<end>", tail: true }),
  ));
  assert.match(html, /aria-label="复制命令"/);
  assert.match(html, /aria-label="复制完整输出"/);
  assert.match(html, /&lt;end&gt;/);
  assert.doesNotMatch(html, /begin/);
});

test("member preview keeps quotes and persisted failures but no composer or edit controls", () => {
  const events = [
    { kind: "user_message", text: "Review" },
    { kind: "assistant_message", text: "Result" },
    { kind: "error", text: "Unsent draft", data: { phase: "before_send" } },
    { kind: "turn_completed", status: "failed" },
  ];
  const props = { sessionId: "pending", pendingSendAt: Date.now(), onEditMessage() {}, onForkMessage() {}, onQuote() {} };
  const normal = transcript(events, "failed", props);
  assert.match(normal, /Local only/);
  assert.match(normal, /放回输入框/);
  const html = transcript(events, "failed", { ...props, preview: true });
  assert.match(html, /preview-session-pending-message-1/);
  assert.match(html, /引用消息/);
  assert.match(html, /回合失败/);
  assert.doesNotMatch(html, /Local only|Unsent draft|放回输入框|重试|编辑消息|从此消息分叉|transcript-working/);
});
