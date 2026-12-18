import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

const stubs = {
  preferences: 'export const interfaceLanguage = () => globalThis.__agentaTestLanguage ?? "zh-CN"',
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
const [
  { SessionConversation },
  { WorkLogGroupState, WorkLogToolContext, WorkLogToolInput, WorkLogToolOutcome, WorkLogToolOutput },
  { buildTimeline },
] = await Promise.all([
  vite.ssrLoadModule("/src/components/SessionConversation.tsx"),
  vite.ssrLoadModule("/src/components/chat/WorkLog.tsx"),
  vite.ssrLoadModule("/src/lib/timeline.ts"),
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

const start = (title, args, itemId = title) => ({
  kind: "tool_started", tool: "agenta/" + title, title, status: "running", data: { itemId, arguments: args },
});
const done = (title, text, itemId = title, result = {}) => ({
  kind: "tool_completed", tool: "agenta/" + title, title, text: title, status: "completed",
  data: { itemId, result: { content: [{ type: "text", text }], ...result } },
});
const assignment = "b0000000-1111-2222-3333-444444444444";
const header = "- [未采纳] 核验回归用例 · Agenta 质量 · assignment_id=" + assignment;
const receipt = "已为 Agenta 质量 创建分工。用 check_delegations 查看进展，核实结果后用 accept_delegation 采纳。\n" +
  header + "\n  会话：running";

const acpCall = (name, args, itemId = name) => ({
  kind: "tool_started", tool: "bash", title: "MCP Tool " + name, status: "running",
  data: {
    itemId, kind: "execute", command: null, cwd: null, locations: null,
    rawInput: { Arguments: args, ServerName: "agenta", ToolName: name },
  },
});
const acpText = (text) => ({ type: "content", content: { type: "text", text } });
const acpDone = (call, text) => ({
  ...call, kind: "tool_completed", status: "completed", text,
  data: { ...call.data, exitCode: null, rawOutput: text, content: [acpText(text)] },
});
const dshDone = (name, args, text, normalized = false) => ({
  kind: "tool_completed", tool: normalized ? "agenta/" + name : "tool", title: "mcp__agenta__" + name,
  status: "completed", text, data: { itemId: "call_" + name, kind: "other", rawInput: args, rawOutput: null },
});

test("Antigravity MCP history and normalized events use the same Agenta arguments and headings", () => {
  const args = { agent: "Agenta 质量", title: "核验回归用例", prompt: "成员私有指令", workspace_id: "private-id" };
  for (const normalized of [false, true]) {
    const context = acpCall("get_todo_context", {}, "call_1");
    const begin = acpCall("delegate", args, "call_2");
    if (normalized) {
      context.tool = "agenta/get_todo_context";
      begin.tool = "agenta/delegate";
    }
    const body = JSON.stringify({ todo: { title: "私有上下文" } });
    const [read] = buildTimeline([context, acpDone(context, body)], "inline");
    assert.equal(read.name, "agenta/get_todo_context");
    assert.equal(read.agenta.label, "读取 Todo 上下文");
    assert.deepEqual(read.input, {});
    assert.equal(read.title, "");
    assert.equal(read.output, body);
    assert.doesNotMatch(transcript([context, acpDone(context, body)], "waiting_input"), /私有上下文|MCP Tool/);

    const live = transcript([{ kind: "turn_started" }, begin], "running");
    assert.match(live, /委派[\s\S]*Agenta 质量 · 核验回归用例[\s\S]*运行中/);
    assert.doesNotMatch(live, /命令|MCP Tool|private-id|成员私有指令|已创建分工/);
    const end = acpDone(begin, receipt);
    for (const view of ["inline", "conversation", "execution"]) {
      const [tool, ...extra] = buildTimeline([begin, end], view);
      assert.equal(extra.length, 0);
      assert.equal(tool.name, "agenta/delegate");
      assert.deepEqual(tool.input, args);
      assert.equal(tool.output, receipt);
      assert.equal(tool.agenta.outcome, "created");
    }
    const html = transcript([
      { kind: "turn_started" }, begin, end,
      { kind: "assistant_message", text: "小结" }, { kind: "turn_completed", status: "completed" },
    ], "waiting_input");
    assert.match(html, /委派 · Agenta 质量 · 核验回归用例 · 已创建分工/);
    assert.doesNotMatch(html, /命令|工具调用|MCP Tool|delegate|assignment_id|private-id|成员私有指令/);
  }
});

test("DSH titles identify known Agenta calls with direct arguments and text-only results", () => {
  const search = { limit: 10, query: "私有检索词", scope: "todo" };
  for (const normalized of [false, true]) {
    const result = dshDone("recall", search, "私有记忆", normalized);
    const begin = { ...result, kind: "tool_started", status: "running", text: null };
    const live = transcript([{ kind: "turn_started" }, begin], "running");
    assert.match(live, /检索记忆[\s\S]*运行中/);
    assert.doesNotMatch(live, /mcp__|私有检索词/);
    const events = [
      begin, result,
      dshDone("get_todo_context", {}, "私有上下文", normalized),
      dshDone("check_delegations", {}, header, normalized),
      dshDone("steer_delegation", { assignment_id: assignment, message: "私有指令" },
        "给 Agenta 质量 的补充说明已排队，尚未发送。", normalized),
    ];
    const [recall, context, check, steer] = buildTimeline(events, "inline");
    assert.equal(recall.name, "agenta/recall");
    assert.deepEqual(recall.input, search);
    assert.equal(recall.output, "私有记忆");
    assert.deepEqual(context.input, {});
    assert.equal(context.output, "私有上下文");
    assert.equal(check.title, "Agenta 质量 · 核验回归用例");
    assert.equal(steer.agenta.outcome, "queued");
    const html = transcript(events, "waiting_input");
    assert.match(html, /检索记忆[\s\S]*读取 Todo 上下文[\s\S]*检查分工[\s\S]*指导成员[\s\S]*已排队/);
    assert.doesNotMatch(html, /mcp__|私有|assignment_id|b0000000|已送达|已完成/);
  }
});

test("late ACP metadata updates only its own row and keeps a parallel shell command intact", () => {
  const call = acpCall("report_progress", { percent: 42, summary: "私有进展" });
  const initial = { ...call, data: { ...call.data, rawInput: null } };
  const shell = { kind: "tool_started", tool: "bash", data: { itemId: "shell", command: "pwd" } };
  const [report, command] = buildTimeline([
    initial, shell, acpDone(call, "已记录本会话的进展（42%）。"),
  ], "inline");
  assert.equal(report.name, "agenta/report_progress");
  assert.equal(report.title, "42%");
  assert.equal(report.agenta.label, "汇报进度");
  assert.equal(command.name, "bash");
  assert.equal(command.title, "pwd");
  assert.equal(command.status, "running");
});

test("ACP metadata variants recover arguments and structured receipts on the matching call", () => {
  const message = JSON.stringify({ assignment_id: assignment, message: "私有指令" });
  const guidance = {
    kind: "tool_started", tool: "tool", status: "running", title: "MCP Tool steer_delegation",
    data: { itemId: "guide", rawInput: { serverName: "agenta", toolName: "steer_delegation", arguments: message } },
  };
  const check = {
    kind: "tool_completed", tool: "tool", status: "completed", text: "",
    data: {
      itemId: "check", rawInput: { server_name: "agenta", tool_name: "check_delegations", arguments: {} },
      rawOutput: { _meta: { private: "internal" } }, content: [acpText(header), acpText("  会话：failed")],
    },
  };
  const [list, pending] = buildTimeline([check, guidance], "inline");
  assert.equal(list.output, header + "\n  会话：failed");
  assert.equal(pending.title, "Agenta 质量 · 核验回归用例");
  assert.equal(pending.input, message);

  const queued = "给 Agenta 质量 的补充说明已排队，尚未发送。";
  const [guide] = buildTimeline([guidance, {
    kind: "tool_completed", tool: "tool", status: "completed",
    data: { itemId: "guide", rawOutput: { content: [{ type: "text", text: queued }], _meta: { private: "internal" } } },
  }], "inline");
  assert.equal(guide.output, queued);
  assert.equal(guide.agenta.outcome, "queued");
  assert.equal(guide.input, message);
});

test("only a final, successful ACP receipt can confirm a delegation action", () => {
  const start = acpCall("accept_delegation", { assignment_id: assignment, note: "私有说明" });
  const accepted = "已采纳分工「私有引文」。";
  const end = acpDone(start, accepted);
  const partial = { kind: "tool_output_delta", data: { itemId: start.data.itemId, outputSnapshot: true }, text: accepted };
  for (const event of [
    { ...end, status: "failed" },
    { ...end, data: { ...end.data, rawOutput: { is_error: true } } },
    { ...end, data: { ...end.data, rawOutput: { result: { isError: true, content: [{ type: "text", text: accepted }] } } } },
    { ...end, data: { ...end.data, rawOutput: { error: accepted } } },
  ]) {
    const [tool] = buildTimeline([start, partial, event], "inline");
    assert.equal(tool.status, "failed");
    assert.equal(tool.agenta.outcome, undefined);
    assert.equal(tool.title, "");
  }
  for (const event of [
    acpDone(start, ""),
    acpDone(start, "结果未知"),
    { ...end, status: "unknown" },
    { ...end, text: "", data: { itemId: start.data.itemId, rawOutput: { result: accepted, _meta: { note: accepted } } } },
  ]) {
    const [tool] = buildTimeline([start, partial, event], "inline");
    assert.equal(tool.agenta.outcome, undefined);
    assert.equal(tool.title, "");
    const html = transcript([start, partial, event], "waiting_input");
    assert.match(html, /采纳结果/);
    assert.doesNotMatch(html, /已采纳|已验收|已完成|私有|b0000000/);
  }
  const [confirmed] = buildTimeline([start, partial, end, acpDone(start, "")], "inline");
  assert.equal(confirmed.agenta.outcome, "accepted");
  assert.equal(confirmed.output, accepted);
});

test("only explicit Agenta metadata can reclassify generic ACP calls", () => {
  const call = acpCall("delegate", { agent: "甲", title: "一" });
  const dsh = dshDone("delegate", { agent: "甲", title: "一" }, receipt);
  for (const event of [
    { ...call, data: { ...call.data, rawInput: { ...call.data.rawInput, ServerName: "other" } } },
    { ...call, data: { ...call.data, rawInput: { ToolName: "delegate", Arguments: {} } } },
    { ...call, tool: "other/delegate" },
    { ...call, tool: "tool", data: { ...call.data, kind: "read" } },
    { ...call, tool: "tool", title: "Run delegate", data: { rawInput: { agent: "甲", title: "一" } } },
    { ...call, data: { ...call.data, command: "echo delegate" } },
    acpCall("delegate_extra", {}),
    { ...dsh, tool: "other/delegate" },
    { ...dsh, title: "mcp__other__delegate" },
    { ...dsh, title: "Run mcp__agenta__delegate" },
    { ...dsh, title: "mcp__agenta__delegate extra" },
    { ...dsh, title: "mcp__agenta__unknown" },
    { ...dsh, data: { rawInput: { ServerName: "other", ToolName: "delegate" } } },
    { ...dsh, data: { rawInput: { server_name: "other" } } },
  ]) {
    const [tool] = buildTimeline([event], "inline");
    assert.equal(tool.name, event.tool);
    assert.equal(tool.agenta, undefined);
  }
});

test("Agenta delegation keeps the actual arguments and receipt behind a short live and replay heading", () => {
  const args = { agent: "Agenta 质量", title: "核验回归用例", prompt: "仅供成员阅读".repeat(300), workspace_id: "private-id" };
  const begin = start("delegate", args);
  const end = done("delegate", receipt, "delegate", { structuredContent: null, _meta: { private: "internal" } });
  const live = transcript([{ kind: "turn_started" }, begin], "running");
  assert.match(live, /委派[\s\S]*Agenta 质量 · 核验回归用例[\s\S]*运行中/);
  assert.doesNotMatch(live, /已创建分工|仅供成员阅读|private-id|delegate/);
  const html = transcript([begin, end], "waiting_input");
  assert.match(html, /<details[^>]+work-tool[\s\S]*委派[\s\S]*Agenta 质量 · 核验回归用例[\s\S]*已创建分工/);
  assert.doesNotMatch(html, /delegate|assignment_id|b0000000|仅供成员阅读|private-id|internal|已完成/);

  for (const view of ["inline", "conversation", "execution"]) {
    const [tool] = buildTimeline([begin, end], view);
    assert.deepEqual(tool.input, args);
    assert.equal(tool.output, receipt);
    if (view !== "inline") {
      assert.match(renderToStaticMarkup(createElement(WorkLogToolOutcome, { entry: tool })), /委派 · 已创建分工/);
    }
  }
  const [tool] = buildTimeline([begin, end, { ...end, data: { itemId: "delegate" } }], "inline");
  assert.equal(tool.output, receipt);
  const details = renderToStaticMarkup(createElement(WorkLogToolContext, { value: { copy() {}, active: false } },
    createElement(WorkLogToolInput, { text: JSON.stringify(tool.input, null, 2) }),
    createElement(WorkLogToolOutput, { text: tool.output }),
  ));
  assert.match(details, /复制工具输入[\s\S]*已为 Agenta 质量 创建分工[\s\S]*复制完整输出/);
  assert.ok(details.includes(args.prompt));
  assert.doesNotMatch(details, /internal|structuredContent/);
});

test("checks use the returned assignments and never treat member text or session failure as the tool outcome", () => {
  const check = done("check_delegations", header + "\n  会话：failed\n  最近结论：给 其他成员 的补充说明已排队，尚未发送。");
  const html = transcript([start("check_delegations", {}), check], "waiting_input");
  assert.match(html, /检查分工[\s\S]*Agenta 质量 · 核验回归用例/);
  assert.doesNotMatch(html, /failed|失败|assignment_id|b0000000|已排队|其他成员|check_delegations/);
  const second = "- [进行中 42%] 核实设计 · 设计员 · Todo ID: old-id";
  const [list, pending] = buildTimeline([
    start("check_delegations", {}), done("check_delegations", header + "\n" + second),
    { kind: "turn_completed" }, { kind: "turn_started" },
    start("accept_delegation", { todo_id: "old-id", note: "私有说明" }),
  ], "inline");
  assert.deepEqual(list.input, {});
  assert.equal(list.title, "2 项分工");
  assert.equal(pending.title, "设计员 · 核实设计");
  assert.equal(pending.status, "running");
  assert.match(transcript([done("check_delegations", "当前 Todo 还没有成员分工。")], "waiting_input"), /暂无分工/);
});

test("settled checks collapse history to an accurate count without exposing the receipt", () => {
  const receipt = "当前没有未结案分工（另有 66 项已采纳、4 项组长接管；如需回看历史请传 scope=\"recent\"，或指定 assignment_id 查看单条详情）。";
  const [tool] = buildTimeline([done("check_delegations", receipt)], "inline");
  assert.equal(tool.agenta.label, "检查分工");
  assert.equal(tool.agenta.outcome, "settled");
  assert.equal(tool.title, "70 项历史已结案");
  const html = transcript([done("check_delegations", receipt)], "waiting_input");
  assert.match(html, /检查分工[\s\S]*70 项历史已结案[\s\S]*无未结案分工/);
  assert.doesNotMatch(html, /70 项分工|66 项|4 项|组长接管|scope|recent|assignment_id|如需回看/);

  const mixed = "当前没有未结案分工（另有 66 项已采纳、2 项已取消、4 项组长接管、1 项旧版已结案；如需回看历史请传 scope=\"recent\"，或指定 assignment_id 查看单条详情）。";
  const [all] = buildTimeline([done("check_delegations", mixed)], "inline");
  assert.equal(all.title, "73 项历史已结案");
  const [bare] = buildTimeline([done("check_delegations", "当前没有未结案分工。")], "inline");
  assert.equal(bare.agenta.outcome, "settled");
  assert.equal(bare.title, "");
});

test("single-line closed history rows stay addressable without leaking timestamps or reasons", () => {
  const closed = [
    "- [已采纳] 核验回归用例 · Agenta 质量 · assignment_id=" + assignment + " · 2026-12-17 15:22",
    "- [已取消] 清理临时脚本 · 设计员 · assignment_id=closed-cancelled · 2026-12-16 09:05 · 原因：模型持续满载",
    "- [组长接管] 接管检查 · 测试员 · assignment_id=closed-taken · 2026-12-15 08:00（含此前 2 轮历史）",
    "- [已取消] 调试 token=private · agent-123 · assignment_id=private-id · 2026-12-14 07:00 · 原因：/Users/private",
  ].join("\n");
  const [check, accepted, cancelled, taken, hidden] = buildTimeline([
    done("check_delegations", closed),
    { kind: "turn_completed" }, { kind: "turn_started" },
    start("accept_delegation", { assignment_id: assignment }, "accept-first"),
    start("cancel_delegation", { assignment_id: "closed-cancelled" }, "cancel-first"),
    start("cancel_delegation", { assignment_id: "closed-taken" }, "cancel-second"),
    start("accept_delegation", { assignment_id: "private-id" }, "accept-private"),
  ], "inline");
  assert.equal(check.title, "4 项分工");
  assert.equal(check.agenta.outcome, undefined);
  assert.equal(accepted.title, "Agenta 质量 · 核验回归用例");
  assert.equal(cancelled.title, "设计员 · 清理临时脚本");
  assert.equal(taken.title, "测试员 · 接管检查");
  assert.equal(hidden.title, "");
  const html = transcript([done("check_delegations", closed)], "waiting_input");
  assert.match(html, /检查分工[\s\S]*4 项分工/);
  assert.doesNotMatch(html, /2026-12-1|原因|模型持续满载|含此前|assignment_id|closed-cancelled|closed-taken|private|token=|b0000000/);

  const [single] = buildTimeline([done("check_delegations", closed.split("\n")[0])], "inline");
  assert.equal(single.title, "Agenta 质量 · 核验回归用例");
});

test("legacy 70-row delegation lists keep their original count and id mapping", () => {
  const legacy = Array.from({ length: 70 }, (_, index) =>
    `- [已采纳] 历史任务 ${index + 1} · 成员 ${index + 1} · assignment_id=legacy-${index + 1}`).join("\n");
  const [check] = buildTimeline([done("check_delegations", legacy)], "inline");
  assert.equal(check.agenta.outcome, undefined);
  assert.equal(check.title, "70 项分工");
  const html = transcript([done("check_delegations", legacy)], "waiting_input");
  assert.match(html, /检查分工[\s\S]*70 项分工/);
  assert.doesNotMatch(html, /历史任务|assignment_id|legacy-1|无未结案分工/);
  const [, follow] = buildTimeline([
    done("check_delegations", legacy),
    start("accept_delegation", { assignment_id: "legacy-70" }),
  ], "inline");
  assert.equal(follow.title, "成员 70 · 历史任务 70");
  const history = "- [已采纳] 复核发布 · Agenta 质量（含此前 2 轮历史分工） · assignment_id=legacy-history";
  const [, followHistory] = buildTimeline([
    done("check_delegations", history),
    start("accept_delegation", { assignment_id: "legacy-history" }),
  ], "inline");
  assert.ok(followHistory.title.endsWith(" · 复核发布"));
});

test("open lists with hidden closed history count only the visible assignments", () => {
  const receipt = header + "\n  会话：running\n" +
    "- [未采纳] 核实设计 · 设计员 · assignment_id=open-second\n  会话：waiting_input\n" +
    "另有 66 项已采纳、4 项组长接管 未展开（传 scope=\"recent\" 查看最近历史，或指定 assignment_id 查单条详情）。";
  const [tool] = buildTimeline([done("check_delegations", receipt)], "inline");
  assert.equal(tool.title, "2 项分工");
  assert.equal(tool.agenta.outcome, undefined);
  const html = transcript([done("check_delegations", receipt)], "waiting_input");
  assert.match(html, /检查分工[\s\S]*2 项分工/);
  assert.doesNotMatch(html, /70 项|66 项|组长接管|未展开|scope|assignment_id/);

  const [single] = buildTimeline([done("check_delegations", header + "\n  会话：running\n" +
    "另有 66 项已采纳、4 项组长接管 未展开（传 scope=\"recent\" 查看最近历史，或指定 assignment_id 查单条详情）。")], "inline");
  assert.equal(single.title, "Agenta 质量 · 核验回归用例");
});

test("settled assignment outcome and history count have English translations", () => {
  const en = JSON.parse(readFileSync(new URL("../src/lib/messages.en.json", import.meta.url), "utf8"));
  for (const key of ["无未结案分工", "{0} 项历史已结案"]) {
    assert.ok(en[key], `missing English translation for ${key}`);
  }
  globalThis.__agentaTestLanguage = "en";
  try {
    const settled = "当前没有未结案分工（另有 66 项已采纳、4 项组长接管；如需回看历史请传 scope=\"recent\"，或指定 assignment_id 查看单条详情）。";
    const html = transcript([done("check_delegations", settled)], "waiting_input");
    assert.match(html, /Check assignments[\s\S]*70 closed in history[\s\S]*No open assignments/);
    assert.doesNotMatch(html, /无未结案分工|项历史已结案|70 项分工|assignment_id/);
  } finally {
    delete globalThis.__agentaTestLanguage;
  }
});

test("guidance reflects each bridge receipt without implying delivery or exposing the instructions", () => {
  const begin = start("steer_delegation", { assignment_id: assignment, message: "私有说明，已排队" });
  for (const [reply, state] of [
    ["给 Agenta 质量 的补充说明已排队，尚未发送。", "已排队"],
    ["Agenta 质量 的消息队列已暂停。补充说明已保留，尚未发送。", "队列已暂停"],
    ["正在向 Agenta 质量 发送补充说明，尚未确认送达。", "发送中"],
    ["已提交给 Agenta 质量 的补充说明，无法确认发送状态。请查看成员会话，无需重复提交。", "发送状态未确认"],
  ]) {
    const html = transcript([{ kind: "turn_started" }, begin, done("steer_delegation", reply)], "running");
    assert.match(html, /指导成员[\s\S]*Agenta 质量/);
    assert.ok(html.includes(state));
    assert.doesNotMatch(html, /已发送|已送达|已完成|私有说明|b0000000|steer_delegation/);
  }
  const sparse = transcript([begin, done("steer_delegation", "")], "waiting_input");
  assert.doesNotMatch(sparse, /已排队|暂停|已发送|私有说明|b0000000|steer_delegation/);
});

test("paused guidance and failed MCP calls stay visible after the turn ends", () => {
  const html = transcript([
    { kind: "turn_started" },
    done("steer_delegation", "小查 的消息队列已暂停。补充说明已保留，尚未发送。"),
    done("accept_delegation", "已采纳分工「错误中的引文」。", "error", { isError: true }),
    { kind: "assistant_message", text: "稍后重试" },
    { kind: "turn_completed", status: "completed" },
  ], "waiting_input");
  assert.match(html, /data-state="paused">队列已暂停/);
  assert.match(html, /采纳结果[\s\S]*data-state="failed">失败/);
  assert.doesNotMatch(html, /已采纳|错误中的引文|回合失败|已完成/);
});

test("a completed turn summarizes real Agenta actions without double-counting ordinary tools", () => {
  const accepted = done("accept_delegation", "已采纳分工「核验回归用例」。主 Todo 仍需组长汇总验证后单独提交验收。");
  const single = transcript([start("accept_delegation", { assignment_id: assignment, note: "私有说明" }), accepted], "waiting_input");
  assert.match(single, /采纳结果[\s\S]*核验回归用例[\s\S]*已采纳/);
  assert.doesNotMatch(single, /主 Todo|私有说明|b0000000|已完成/);
  const html = transcript([
    { kind: "turn_started" },
    done("delegate", receipt), done("check_delegations", header),
    done("steer_delegation", "给 Agenta 质量 的补充说明已排队，尚未发送。"), accepted,
    { kind: "tool_completed", tool: "other/delegate", text: "ordinary" },
    { kind: "assistant_message", text: "小结" }, { kind: "turn_completed", status: "completed" },
  ], "waiting_input");
  assert.match(html, /transcript-finished-work[\s\S]*委派.*检查分工.*指导成员.*已排队.*采纳结果.*工具调用 1 次/);
  assert.doesNotMatch(html, /assignment_id|b0000000|delegate/);
});

test("parallel delegations use the right item and only resolve targets from this transcript", () => {
  const first = { agent: assignment, title: "核验回归用例", prompt: "长指令" };
  const second = { agent: "设计员", title: "核实设计" };
  const guidance = start("steer_delegation", { assignment_id: assignment, message: "私有说明" });
  const tools = buildTimeline([
    start("delegate", first, "a"), start("delegate", JSON.stringify(second), "b"),
    done("delegate", "已为 设计员 创建分工。\n- [未采纳] 核实设计 · 设计员 · assignment_id=other", "b"),
    done("delegate", receipt, "a"), guidance,
  ], "inline");
  assert.deepEqual(tools.map((item) => item.title), ["Agenta 质量 · 核验回归用例", "设计员 · 核实设计", "Agenta 质量 · 核验回归用例"]);
  assert.deepEqual(tools[0].input, first);
  assert.equal(tools[1].input, JSON.stringify(second));
  assert.equal(tools[0].output, receipt);
  assert.equal(tools[2].status, "running");
  assert.equal(buildTimeline([guidance], "inline")[0].title, "");
});

test("only short public fields reach Agenta headings and tooltips, including on a failed call", () => {
  const title = "核验" + "🧪".repeat(100) + "不显示末尾\n不显示后续指令";
  const html = transcript([
    start("delegate", { agent: assignment, title, prompt: "私有提示" }),
    { ...done("delegate", "已为 不可信内容 创建分工。"), status: "failed" },
  ], "waiting_input");
  assert.match(html, /委派[\s\S]*核验🧪{34}…[\s\S]*失败/u);
  assert.doesNotMatch(html, /b0000000|不显示|不可信内容|私有提示|已创建分工|�/);
  const sensitive = transcript([
    start("delegate", { agent: "agent-123", title: "调试 token=private", prompt: "内部任务" }),
    done("delegate", "调用失败", "delegate", { is_error: true }),
  ], "waiting_input");
  assert.match(sensitive, /委派[\s\S]*失败/);
  assert.doesNotMatch(sensitive, /agent-123|private|内部任务|delegate/);
});

test("other session tools keep private bodies in details and unrelated MCP servers keep their original text", () => {
  const [report, approval, question, foreign] = buildTimeline([
    start("report_progress", { percent: 40, summary: "私有说明" }),
    start("request_approval", { title: "回归报告", detail: "私有说明", action: { kind: "todoComplete" } }),
    start("ask_user", { question: "私有提问" }),
    { ...done("delegate", "other receipt", "foreign"), tool: "other/delegate", text: "original text" },
  ], "inline");
  assert.equal(report.title, "40%");
  assert.equal(approval.title, "回归报告");
  assert.equal(approval.agenta.label, "提交验收");
  assert.equal(question.title, "");
  assert.equal(foreign.agenta, undefined);
  assert.equal(foreign.title, "delegate");
  assert.equal(foreign.output, "original text");
});

test("current tool has a live elapsed time and parallel work retains a visible count", () => {
  const html = transcript([
    { kind: "turn_started" },
    { kind: "tool_started", tool: "read", data: { itemId: "first" } },
    { kind: "tool_started", tool: "bash", data: { itemId: "second", command: "verify" } },
  ], "running");
  assert.match(html, /2 项正在执行/);
  assert.match(html, /transcript-live-status[\s\S]*?verify[\s\S]*?运行中 · \d+ 秒/);
  assert.doesNotMatch(html, /已运行|退出码/);
  assert.doesNotMatch(html, /transcript-group-states/);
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

const NOW = Date.parse("2026-12-17T12:00:00Z");
const ago = (minutes) => new Date(NOW - minutes * 60_000).toISOString();

function atTime(now, render) {
  const original = Date.now;
  Date.now = () => now;
  try {
    return render();
  } finally {
    Date.now = original;
  }
}

function renderAt(now, events, status, props = {}) {
  return atTime(now, () => transcript(events, status, props));
}

test("a long-running command shows actual running time and updates with the clock", () => {
  const events = [
    { kind: "user_message", text: "Run build", createdAt: ago(36) },
    { kind: "turn_started", createdAt: ago(36) },
    { kind: "tool_started", tool: "bash", data: { itemId: "build", command: "make build" }, createdAt: ago(35) },
  ];
  const html = renderAt(NOW, events, "running");
  assert.match(html, /命令已运行 35 分钟/);
  assert.doesNotMatch(html, /运行中 · 35 分/);
  assert.equal((html.match(/命令已运行 35 分钟/g) ?? []).length, 1);

  const later = renderAt(NOW + 5 * 60_000, events, "running");
  assert.match(later, /命令已运行 40 分钟/);

  const fresh = renderAt(NOW, [
    { ...events[0], createdAt: ago(31) },
    { ...events[1], createdAt: ago(31) },
    { ...events[2], createdAt: ago(29) },
  ], "running");
  assert.match(fresh, /运行中 · 29 分 0 秒/);
  assert.doesNotMatch(fresh, /命令已运行/);
});

test("parallel commands keep each duration visible and surface the longest when folded", () => {
  const events = [
    { kind: "user_message", text: "Run checks", createdAt: ago(41) },
    { kind: "turn_started", createdAt: ago(41) },
    { kind: "tool_started", tool: "bash", data: { itemId: "old", command: "old-command" }, createdAt: ago(35) },
    { kind: "tool_started", tool: "bash", data: { itemId: "new", command: "new-command" }, createdAt: ago(2) },
  ];
  const html = renderAt(NOW, events, "running");
  assert.match(html, /2 项正在执行/);
  assert.match(html, /命令已运行 35 分钟/);
  assert.match(html, /transcript-live-status[\s\S]*?new-command[\s\S]*?运行中 · 2 分 0 秒/);
  assert.doesNotMatch(html, /old-command/);

  const both = events.map((event, index) => index === 3 ? { ...event, createdAt: ago(32) } : event);
  const bothHtml = renderAt(NOW, both, "running");
  assert.match(bothHtml, /命令已运行 35 分钟/);
  assert.match(bothHtml, /transcript-live-status[\s\S]*?new-command[\s\S]*?命令已运行 32 分钟/);
});

test("folded action groups keep long-running command time and real failures together", () => {
  const running = renderToStaticMarkup(createElement(WorkLogGroupState, {
    states: new Set(["running"]), showRunning: true, runningCommand: "命令已运行 35 分钟",
  }));
  assert.match(running, /命令已运行 35 分钟/);
  assert.doesNotMatch(running, /运行中/);

  const failed = renderToStaticMarkup(createElement(WorkLogGroupState, {
    states: new Set(["failed", "running"]), showRunning: true, runningCommand: "命令已运行 35 分钟",
  }));
  assert.match(failed, /工具调用失败/);
  assert.match(failed, /命令已运行 35 分钟/);
});

test("terminal command outcomes replace the running duration and keep real failures", () => {
  const base = [
    { kind: "user_message", text: "Run", createdAt: ago(41) },
    { kind: "turn_started", createdAt: ago(40) },
    { kind: "tool_started", tool: "bash", data: { itemId: "build", command: "make test" }, createdAt: ago(35) },
  ];
  const failed = renderAt(NOW, [
    ...base,
    { kind: "tool_completed", tool: "bash", status: "failed", data: { itemId: "build", exitCode: 2, durationMs: 35 * 60_000 }, createdAt: new Date(NOW).toISOString() },
    { kind: "turn_completed", status: "failed", createdAt: new Date(NOW).toISOString() },
  ], "failed");
  assert.match(failed, /失败 · 退出码 2 · 35 分 0 秒/);
  assert.doesNotMatch(failed, /命令已运行|回合失败/);

  const completed = renderAt(NOW, [
    { kind: "user_message", text: "Run", createdAt: ago(41) },
    { kind: "tool_started", tool: "bash", data: { itemId: "build", command: "make test" }, createdAt: ago(35) },
    { kind: "tool_completed", tool: "bash", data: { itemId: "build", exitCode: 0, durationMs: 35 * 60_000 }, createdAt: new Date(NOW).toISOString() },
    { kind: "assistant_message", text: "Done", createdAt: new Date(NOW).toISOString() },
  ], "waiting_input");
  assert.match(completed, /已完成 · 35 分 0 秒/);
  assert.doesNotMatch(completed, /命令已运行|失败|回合失败/);

  const interrupted = renderAt(NOW, [
    ...base,
    { kind: "turn_completed", status: "interrupted", createdAt: new Date(NOW).toISOString() },
  ], "interrupted");
  assert.match(interrupted, /已打断/);
  assert.doesNotMatch(interrupted, /命令已运行/);
});

test("historical watchdog notices render recovered only after real progress and keep command failures", () => {
  const events = [
    { kind: "user_message", text: "Run", createdAt: ago(41) },
    { kind: "turn_started", createdAt: ago(40) },
    { kind: "tool_started", tool: "bash", data: { itemId: "build", command: "make test" }, createdAt: ago(35) },
    { kind: "notice", text: "会话长时间没有新进展，请检查运行状态", createdAt: ago(30) },
    { kind: "tool_completed", tool: "bash", status: "failed", data: { itemId: "build", exitCode: 2, durationMs: 35 * 60_000 }, createdAt: new Date(NOW).toISOString() },
    { kind: "turn_completed", status: "failed", createdAt: new Date(NOW).toISOString() },
  ];
  const html = renderAt(NOW, events, "failed");
  assert.match(html, /会话长时间没有新进展，请检查运行状态/);
  assert.match(html, /data-state="completed">已恢复/);
  assert.match(html, /失败 · 退出码 2 · 35 分 0 秒/);
  assert.doesNotMatch(html, /回合失败/);

  const statusOnly = renderAt(NOW, [
    { kind: "notice", text: "会话长时间没有新进展，请检查运行状态", createdAt: ago(31) },
    { kind: "status", status: "running", createdAt: ago(30) },
    { kind: "status", status: "waiting_input", createdAt: new Date(NOW).toISOString() },
  ], "waiting_input");
  assert.match(statusOnly, /会话长时间没有新进展，请检查运行状态/);
  assert.doesNotMatch(statusOnly, /已恢复/);
});

test("long-running command and watchdog messages have English translations", () => {
  const en = JSON.parse(readFileSync(new URL("../src/lib/messages.en.json", import.meta.url), "utf8"));
  for (const key of [
    "会话长时间没有新进展，请检查运行状态",
    "已恢复",
    "命令已运行 {0} 分钟",
    "命令已运行 {0} 小时 {1} 分钟",
    "命令已运行 {0} 小时",
  ]) {
    assert.ok(en[key], `missing English translation for ${key}`);
  }

  globalThis.__agentaTestLanguage = "en";
  try {
    const html = renderAt(NOW, [
      { kind: "user_message", text: "Run", createdAt: ago(41) },
      { kind: "turn_started", createdAt: ago(40) },
      { kind: "tool_started", tool: "bash", data: { itemId: "build", command: "make test" }, createdAt: ago(35) },
      { kind: "notice", text: "会话长时间没有新进展，请检查运行状态", createdAt: ago(30) },
      { kind: "tool_output_delta", text: "still building", data: { itemId: "build" }, createdAt: new Date(NOW).toISOString() },
    ], "running");
    assert.match(html, /No progress for a while\. Check the run status\./);
    assert.match(html, /Recovered/);
    assert.match(html, /Command running · 35 min/);
  } finally {
    delete globalThis.__agentaTestLanguage;
  }
});

test("user supplements and failed or interrupted turns do not recover old watchdog notices", () => {
  const pending = renderAt(NOW, [
    { kind: "user_message", text: "Run", createdAt: ago(41) },
    { kind: "turn_started", createdAt: ago(40) },
    { kind: "tool_started", tool: "bash", data: { itemId: "build", command: "make test" }, createdAt: ago(35) },
    { kind: "notice", text: "会话长时间没有新进展，请检查运行状态", createdAt: ago(30) },
    { kind: "user_message", text: "补充说明", createdAt: new Date(NOW).toISOString() },
  ], "running");
  assert.match(pending, /会话长时间没有新进展，请检查运行状态/);
  assert.doesNotMatch(pending, /已恢复/);

  for (const ending of [
    { kind: "turn_completed", status: "failed" },
    { kind: "turn_completed", status: "interrupted" },
  ]) {
    const html = renderAt(NOW, [
      { kind: "turn_started", createdAt: ago(40) },
      { kind: "notice", text: "会话长时间没有新进展，请检查运行状态", createdAt: ago(35) },
      { kind: "user_message", text: "补充说明", createdAt: ago(30) },
      { ...ending, createdAt: ago(29) },
      { kind: "turn_started", createdAt: ago(5) },
      { kind: "assistant_message", text: "下一轮完成", createdAt: new Date(NOW).toISOString() },
    ], "waiting_input");
    assert.match(html, /会话长时间没有新进展，请检查运行状态/);
    assert.doesNotMatch(html, /已恢复/, `${ending.kind}:${ending.status}`);
  }
});

test("historical running tools under 30 minutes keep their original display", () => {
  const [fresh] = buildTimeline([
    { kind: "tool_started", tool: "bash", data: { itemId: "cmd", command: "sleep 600" }, createdAt: ago(10) },
  ], "inline");
  const inactive = atTime(NOW, () => renderToStaticMarkup(createElement(WorkLogToolOutcome, { entry: fresh })));
  assert.match(inactive, />运行中</);
  assert.doesNotMatch(inactive, /分|秒|命令已运行/);

  const active = atTime(NOW, () => renderToStaticMarkup(createElement(WorkLogToolContext,
    { value: { copy() {}, active: true } },
    createElement(WorkLogToolOutcome, { entry: fresh }),
  )));
  assert.match(active, /运行中 · 10 分 0 秒/);
  assert.doesNotMatch(active, /命令已运行/);

  const [old] = buildTimeline([
    { kind: "tool_started", tool: "bash", data: { itemId: "old", command: "sleep 3600" }, createdAt: ago(35) },
  ], "inline");
  const oldInactive = atTime(NOW, () => renderToStaticMarkup(createElement(WorkLogToolOutcome, { entry: old })));
  assert.match(oldInactive, />运行中</);
  assert.doesNotMatch(oldInactive, /命令已运行/);

  const oldActive = atTime(NOW, () => renderToStaticMarkup(createElement(WorkLogToolContext,
    { value: { copy() {}, active: true } },
    createElement(WorkLogToolOutcome, { entry: old }),
  )));
  assert.match(oldActive, /命令已运行 35 分钟/);
});

test("cancellation, takeover and failed retry receipts map to explicit outcomes", () => {
  const cancelledText = "已取消分工「核验回归用例」。该分工已结案，不再阻塞主 Todo 验收；请核实其余分工后再汇总提交验收。";
  const [cancelTool] = buildTimeline([
    start("cancel_delegation", { assignment_id: assignment, reason: "不再需要", taken_over: false }),
    done("cancel_delegation", cancelledText, "cancel_delegation"),
  ], "inline");
  assert.equal(cancelTool.name, "agenta/cancel_delegation");
  assert.equal(cancelTool.agenta.label, "取消分工");
  assert.equal(cancelTool.agenta.outcome, "cancelled");
  assert.equal(cancelTool.title, "核验回归用例");

  const takeoverText = "已接管分工「核验回归用例」，由组长继续完成。该分工已结案，不再阻塞主 Todo 验收。";
  const [takeoverTool] = buildTimeline([
    start("cancel_delegation", { assignment_id: assignment, reason: "模型持续满载", taken_over: true }),
    done("cancel_delegation", takeoverText, "cancel_delegation"),
  ], "inline");
  assert.equal(takeoverTool.agenta.label, "接管分工");
  assert.equal(takeoverTool.agenta.outcome, "takenOver");
  assert.equal(takeoverTool.title, "核验回归用例");

  const interruptedText = "Agenta 质量 的会话已中断，队列保持暂停，补充说明尚未发送。请用户手动恢复，或改用 cancel_delegation / delegate(replaces_assignment_id=...)；无需重复提交。";
  const retry = start("steer_delegation", { assignment_id: assignment, message: "请重试", resume_failed: true });
  const [paused] = buildTimeline([retry, done("steer_delegation", interruptedText, "steer_delegation")], "inline");
  assert.equal(paused.agenta.label, "重试成员");
  assert.equal(paused.agenta.outcome, "paused");
  const pausedHtml = transcript([{ kind: "turn_started" }, retry, done("steer_delegation", interruptedText, "steer_delegation")], "waiting_input");
  assert.match(pausedHtml, /重试成员[\s\S]*队列已暂停/);
  assert.doesNotMatch(pausedHtml, /已送达|已发送|请重试|steer_delegation/);

  const list = "- [已取消] 核验回归用例 · Agenta 质量 · assignment_id=" + assignment +
    "\n- [组长接管] 接管检查 · 设计员 · assignment_id=other";
  const [check] = buildTimeline([done("check_delegations", list)], "inline");
  assert.equal(check.title, "2 项分工");
  const [, follow] = buildTimeline([
    done("check_delegations", list),
    start("accept_delegation", { assignment_id: assignment, note: "说明" }),
  ], "inline");
  assert.equal(follow.title, "Agenta 质量 · 核验回归用例");

  const [dsh] = buildTimeline([
    dshDone("cancel_delegation", { assignment_id: assignment, reason: "不再需要" }, cancelledText, true),
  ], "inline");
  assert.equal(dsh.name, "agenta/cancel_delegation");
  assert.equal(dsh.agenta.outcome, "cancelled");
});
