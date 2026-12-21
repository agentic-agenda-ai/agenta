import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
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
    resolveId: (id) => id === "./preferences" || id === "../../lib/preferences" ? "\0transcript-test-language" : undefined,
    load: (id) => id === "\0transcript-test-language"
      ? 'export const interfaceLanguage = () => globalThis.__agentaTestLanguage ?? "zh-CN"'
      : undefined,
  }],
});
const [{
  buildTimeline, compactInlineActivity, findMessageAnchor, formatWorkElapsed, formatWorkSummary, groupTurnWork,
  messageTimeMarkers, sessionWorkProgress, summarizeActions, summarizeWorkEntries,
}, {
  findSessionMemoryContext, formatMemoryScopeSummary, selectSessionInjectedMemories,
}, { WorkLogGroupState, WorkLogToolOutput, WorkLogToolRow }] = await Promise.all([
  vite.ssrLoadModule("/src/lib/timeline.ts"),
  vite.ssrLoadModule("/src/lib/memoryContext.ts"),
  vite.ssrLoadModule("/src/components/chat/WorkLog.tsx"),
]).finally(() => vite.close());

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

  for (const view of ["conversation", "inline", "execution"]) {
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

test("mid-turn async assistant messages are never treated as final answers", () => {
  const commentary = event(3, "assistant_message", {
    text: "Still checking...",
    data: { itemId: "async", turnId: "t1", phase: "commentary", delivery: "async", midTurnAsync: true },
  });
  const events = [
    event(1, "user_message", { text: "Check" }),
    event(2, "turn_started", { data: { turn: { id: "t1" } } }),
    commentary,
    event(4, "turn_completed", { status: "completed", data: { turn: { id: "t1" } } }),
  ];
  for (const view of ["conversation", "inline", "execution"]) {
    const assistant = buildTimeline(events, view).find((row) => row.kind === "assistant");
    assert.ok(assistant, view);
    assert.equal(assistant.text, "Still checking...");
    assert.equal(assistant.finalSeq, undefined);
    assert.equal(assistant.midTurnAsync, true);
  }
  const withFinal = [
    ...events.slice(0, 3),
    event(4, "assistant_message", { text: "Done.", data: { itemId: "final", turnId: "t1", phase: "final_answer" } }),
    event(5, "turn_completed", { status: "completed", data: { turn: { id: "t1" } } }),
  ];
  const timeline = buildTimeline(withFinal, "conversation");
  assert.deepEqual(
    timeline.filter((row) => row.kind === "assistant").map((row) => [row.text, row.finalSeq]),
    [["Still checking...", undefined], ["Done.", 4]],
  );
});

test("an undelivered question answer notice keeps its answer visible", () => {
  const events = [
    event(1, "notice", {
      text: "问题答复未送达。原会话已中断或失败",
      data: {
        undeliveredQuestionAnswer: {
          actionId: "action-1",
          question: "要发布吗？",
          answer: "先不发布",
          error: "原会话已中断或失败",
        },
      },
    }),
  ];
  const inline = buildTimeline(events, "inline");
  assert.equal(inline.length, 1);
  assert.equal(inline[0].kind, "notice");
  assert.equal(inline[0].noticeTone, "warning");
  assert.deepEqual(inline[0].undeliveredQuestionAnswer, {
    actionId: "action-1",
    question: "要发布吗？",
    answer: "先不发布",
    error: "原会话已中断或失败",
  });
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

test("inline activity separates ACP commentary from the response and preserves message links", () => {
  const working = [
    event(1, "user_message", { text: "Run the tests" }),
    event(2, "turn_started"),
    event(3, "assistant_delta", { text: "I'll run the tests.\n", data: { messageId: null } }),
    event(4, "tool_started", { tool: "bash", title: "npm test", data: { itemId: "test" } }),
    event(5, "tool_completed", { data: { itemId: "test", exitCode: 0 }, text: "Passed" }),
    event(6, "assistant_delta", { text: "All tests", data: { messageId: null } }),
    event(7, "assistant_delta", { text: " passed.", data: { messageId: null } }),
  ];
  const replay = [
    ...working,
    event(8, "assistant_message", { text: "I'll run the tests.\nAll tests passed." }),
    event(9, "turn_completed", { status: "end_turn" }),
    event(10, "status", { status: "waiting_input" }),
  ];

  for (const events of [working, replay]) {
    const timeline = buildTimeline(events, "inline");
    assert.deepEqual(timeline.map(({ seq, kind }) => [seq, kind]), [
      [1, "user"], [3, "assistant"], [4, "tool"], [6, "assistant"],
    ]);
    assert.deepEqual(timeline.filter(({ kind }) => kind === "assistant").map(({ text }) => text), [
      "I'll run the tests.\n", "All tests passed.",
    ]);
    assert.equal(findMessageAnchor(timeline, 7), 6);
  }
  const inline = buildTimeline(replay, "inline");
  assert.equal(findMessageAnchor(inline, 8), 6);
  assert.equal(inline[1].finalSeq, undefined);
  assert.equal(inline[3].finalSeq, 8);
  assert.equal(findMessageAnchor(buildTimeline(replay, "conversation"), 8), 3);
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
  for (const view of ["conversation", "inline", "execution"]) {
    assert.deepEqual(buildTimeline(replay, view).map(({ seq, status, output }) => [seq, status, output]), [
      [1, "failed", "progress"],
      [2, "completed", "done"],
    ]);
  }
  assert.ok(buildTimeline(running, "conversation", "interrupted").every((row) => row.status === "interrupted"));
});

test("Antigravity history recovers native commands, working directories and failure output", () => {
  const replay = [
    event(1, "tool_started", { tool: "bash", title: "Run command", data: {
      itemId: "native", rawInput: { CommandLine: "npm test", WorkingDirectory: "/tmp/project" },
    } }),
    event(2, "tool_completed", { tool: "tool", status: "completed", data: {
      itemId: "native", rawOutput: { exit_code: 2, output: "A test failed" },
    } }),
  ];
  for (const view of ["conversation", "inline", "execution"]) {
    const [tool] = buildTimeline(replay, view);
    assert.equal(tool.title, "npm test");
    assert.equal(tool.command, "npm test");
    assert.equal(tool.cwd, "/tmp/project");
    assert.equal(tool.exitCode, 2);
    assert.equal(tool.status, "failed");
    assert.equal(tool.output, "A test failed");
  }
});

test("ACP output snapshots replace prior progress while text deltas append", () => {
  const [tool] = buildTimeline([
    event(1, "tool_started", { tool: "bash", data: { itemId: "native" } }),
    event(2, "tool_output_delta", { text: "first", data: { itemId: "native", outputSnapshot: true, command: "npm test" } }),
    event(3, "tool_output_delta", { text: "first\nsecond", data: { itemId: "native", outputSnapshot: true } }),
    event(4, "tool_output_delta", { text: "\nthird", data: { itemId: "native" } }),
    event(5, "tool_completed", { data: { itemId: "native", exitCode: 0 } }),
  ], "inline");
  assert.equal(tool.title, "npm test");
  assert.equal(tool.output, "first\nsecond\nthird");
});

test("inline tool rows keep command details, raw output and related file changes together", () => {
  const longOutput = "build output\n".repeat(180);
  const changes = [{ path: "src/report.ts", additions: 3, deletions: 1 }];
  const events = [
    event(1, "tool_started", { tool: "bash", title: "npm test", data: { itemId: "test" } }),
    event(2, "tool_output_delta", { text: longOutput, data: { itemId: "test" } }),
    event(3, "tool_completed", { status: "completed", data: { itemId: "test", exitCode: 2 } }),
    event(4, "tool_started", { tool: "edit", title: "Edit report", data: { itemId: "edit" } }),
    event(5, "tool_completed", { text: changes[0].path, data: { itemId: "edit" } }),
    event(6, "file_change", { data: { itemId: "edit", changes } }),
    event(7, "tool_completed", { tool: "web_search", title: "联网搜索", data: { query: "TypeScript narrowing" } }),
    event(8, "tool_output_delta", { text: "Patch could not be applied", data: { itemId: "patch" } }),
    event(9, "file_change", { status: "failed", data: { itemId: "patch", changes: [] } }),
  ];
  const inline = buildTimeline(events, "inline");
  assert.deepEqual(inline.map(({ seq, kind }) => [seq, kind]), [
    [1, "tool"], [4, "tool"], [7, "tool"], [9, "file"],
  ]);
  assert.equal(inline[0].status, "failed");
  assert.equal(inline[0].title, "npm test");
  assert.equal(inline[0].exitCode, 2);
  assert.equal(inline[0].output, longOutput);
  assert.deepEqual(inline[1].changes, changes);
  assert.equal(inline[2].title, "TypeScript narrowing");
  assert.equal(inline[3].status, "failed");
  assert.equal(inline[3].output, "Patch could not be applied");
  assert.deepEqual(buildTimeline(events, "conversation").map(({ seq }) => seq), [1, 4, 6, 7]);
  assert.deepEqual(buildTimeline(events, "execution").map(({ seq }) => seq), [1, 4, 6, 7, 9]);
});

test("inline tool results keep one row for repeated completion reports", () => {
  const result = { content: [{ type: "text", text: "File contents" }] };
  const completed = { tool: "files/read", title: "read", status: "completed", data: { itemId: "read", result } };
  const [tool, ...duplicates] = buildTimeline([
    event(1, "tool_started", { tool: "files/read", title: "read", data: { itemId: "read" } }),
    event(2, "tool_completed", completed),
    event(3, "tool_completed", completed),
  ], "inline");
  assert.equal(duplicates.length, 0);
  assert.equal(tool.seq, 1);
  assert.equal(tool.status, "completed");
  assert.equal(tool.output, "File contents");
});

test("tool outcomes distinguish declined, stopped, failed, and successful calls", () => {
  const reports = [
    { status: "declined", data: { exitCode: 0 } },
    { status: "stopped", data: { exitCode: 130 } },
    { status: "failed", data: { exitCode: 0 } },
    { status: "completed", data: { exitCode: 0 }, text: "logs.txt: Error: command not found" },
    { status: "completed", data: { result: { status: "failed", taskId: "child" } } },
  ];
  const events = reports.map((report, index) => event(index + 1, "tool_completed", report));
  for (const view of ["conversation", "inline", "execution"]) {
    assert.deepEqual(buildTimeline(events, view).map(({ status }) => status), [
      "declined", "interrupted", "failed", "completed", "completed",
    ]);
  }
});

test("structured MCP errors display readable diagnostics and survive sparse completion updates", () => {
  const [tool, structured] = buildTimeline([
    event(1, "tool_started", { tool: "files/read", data: { itemId: "read", arguments: { path: "missing.ts" } } }),
    event(2, "tool_completed", { tool: "files/read", status: "completed", data: {
      itemId: "read", result: { isError: true, content: [
        { type: "text", text: "Missing file" }, { type: "text", text: "missing.ts" },
      ] },
    } }),
    event(3, "tool_completed", { status: "completed", data: { itemId: "read" } }),
    event(4, "tool_completed", { data: { result: {
      content: [{ type: "text", text: "Found" }], structuredContent: { count: 1 },
    } } }),
  ], "inline");
  assert.equal(tool.status, "failed");
  assert.equal(tool.output, "Missing file\nmissing.ts");
  assert.deepEqual(tool.input, { path: "missing.ts" });
  assert.deepEqual(JSON.parse(structured.output).structuredContent, { count: 1 });
});

test("a declined tool remains visible after a successful turn closes", () => {
  const events = [
    event(1, "turn_started"),
    event(2, "tool_completed", { tool: "bash", title: "Publish", status: "declined" }),
    event(3, "assistant_message", { text: "I skipped publishing." }),
    event(4, "turn_completed", { status: "completed", createdAt: "2026-12-01T08:00:03Z" }),
  ];
  const rows = compactInlineActivity(buildTimeline(events, "inline"), events);
  assert.deepEqual(rows.map(({ kind }) => kind), ["finishedWork", "actions", "assistant"]);
  assert.deepEqual(rows[0].entries, []);
  assert.equal(rows[1].entries[0].status, "declined");
});

test("tool duration prefers recorded milliseconds, including zero, over event spacing", () => {
  const events = [
    event(1, "tool_started", { tool: "bash", data: { itemId: "compile" } }),
    event(2, "tool_completed", { createdAt: "2026-12-01T08:00:08Z", data: { itemId: "compile", durationMs: 480 } }),
    event(3, "tool_completed", { data: { itemId: "instant", durationMs: 0 } }),
    event(4, "tool_completed", { data: { itemId: "invalid", durationMs: -50 } }),
  ];
  for (const view of ["conversation", "inline", "execution"]) {
    assert.deepEqual(buildTimeline(events, view).map(({ durationMs }) => durationMs), [480, 0, undefined]);
  }
});

test("legacy command completions match a unique provider title when the command is absent", () => {
  const events = [
    event(1, "tool_started", { tool: "bash", title: "Run tests", data: { command: "npm test" } }),
    event(2, "tool_completed", { tool: "bash", title: "Run tests", text: "Passed", data: { durationMs: 900, exitCode: 0 } }),
  ];
  for (const view of ["conversation", "inline", "execution"]) {
    const rows = buildTimeline(events, view);
    assert.deepEqual(rows.map(({ seq, title, status, output, durationMs }) => [seq, title, status, output, durationMs]), [
      [1, "npm test", "completed", "Passed", 900],
    ]);
  }
});

test("duration fallback uses the matching start and first completion and skips unknown durations", () => {
  const events = [
    event(1, "tool_started", { data: { itemId: "first" } }),
    event(2, "tool_started", { createdAt: "2026-12-01T08:00:01Z", data: { itemId: "second" } }),
    event(3, "tool_completed", { createdAt: "2026-12-01T08:00:02Z", data: { itemId: "second" } }),
    event(4, "tool_completed", { createdAt: "2026-12-01T08:00:03Z", data: { itemId: "first" } }),
    event(5, "tool_completed", { createdAt: "2026-12-01T08:00:04Z", data: { itemId: "first" } }),
    event(6, "tool_started", { createdAt: "invalid", data: { itemId: "unknown" } }),
    event(7, "tool_completed", { data: { itemId: "unknown" } }),
    event(8, "tool_started", { data: { itemId: "interrupted" } }),
    event(9, "turn_completed", { status: "interrupted" }),
  ];
  const view = (list) => buildTimeline(list, "inline").filter(({ kind }) => kind === "tool");
  assert.deepEqual(view(events).map(({ durationMs }) => durationMs), [3_000, 1_000, undefined, undefined]);
  const laterReport = event(10, "tool_completed", { data: { itemId: "first", durationMs: 2_870 } });
  assert.equal(view([...events, laterReport])[0].durationMs, 2_870);
});

test("output snapshots received before a tool row replace earlier progress and survive an empty final output", () => {
  const [tool] = buildTimeline([
    event(1, "tool_output_delta", { text: "first", data: { itemId: "test", outputSnapshot: true } }),
    event(2, "tool_output_delta", { text: "first\nsecond", data: { itemId: "test", outputSnapshot: true } }),
    event(3, "tool_started", { tool: "bash", data: { itemId: "test" } }),
    event(4, "tool_completed", { data: { itemId: "test", rawOutput: { output: "", exitCode: 0 } } }),
  ], "inline");
  assert.equal(tool.output, "first\nsecond");
});

test("compact groups keep their first row through streaming and count distinct completed work", () => {
  const events = [
    event(1, "turn_started", { data: { turn: { id: "current" } } }),
    event(2, "tool_started", { tool: "bash", title: "npm test", data: { itemId: "test" } }),
    event(3, "tool_output_delta", { text: "running test\n", data: { itemId: "test" } }),
    event(4, "turn_completed", { data: { turn: { id: "older" } }, status: "failed" }),
    event(5, "tool_output_delta", { text: "still running", data: { itemId: "test" } }),
    event(6, "file_change", { data: { changes: [{ path: "a.ts" }, { path: "b.ts" }] } }),
    event(7, "file_change", { data: { changes: [{ path: "a.ts" }] } }),
    event(8, "tool_completed", { tool: "web_search", data: { itemId: "search" }, status: "failed" }),
    event(9, "assistant_delta", { text: "Checking the result", data: { itemId: "assistant" } }),
    event(10, "tool_completed", { data: { itemId: "test", exitCode: 0 } }),
    event(11, "tool_started", { tool: "bash", title: "Confirm", data: { itemId: "confirm" } }),
    event(12, "approval_requested", { data: { id: "approval", title: "Allow command?" } }),
    event(13, "tool_completed", { tool: "read", title: "Read notes" }),
    event(14, "question_requested", { data: { requestId: "question" } }),
    event(15, "tool_completed", { tool: "bash", title: "Wait" }),
    event(16, "error", { text: "Workspace unavailable" }),
    event(17, "tool_completed", { tool: "bash", title: "Try again" }),
    event(18, "turn_completed", { status: "interrupted", data: { turn: { id: "current" } } }),
    event(19, "tool_completed", { tool: "other", title: "Cleanup" }),
  ];
  const project = (list) => compactInlineActivity(buildTimeline(list, "inline"), list);

  const [initial] = project(events.slice(0, 3));
  const [expandedGroup] = project(events.slice(0, 8));
  assert.equal(initial.seq, 2);
  assert.equal(expandedGroup.seq, initial.seq);
  const { currentTool, lastSearch, ...counts } = summarizeActions(expandedGroup.entries);
  assert.deepEqual(counts, {
    commands: 1, files: 2, searches: 1, approvals: 0, other: 0, states: new Set(["running", "completed", "failed"]),
  });
  assert.equal(currentTool?.title, "npm test");
  assert.equal(lastSearch?.status, "failed");
  assert.equal(expandedGroup.entries[0].output, "running test\nstill running");

  const replay = project(events);
  assert.deepEqual(replay.map(({ kind, seq }) => [kind, seq]), [
    ["actions", 2], ["assistant", 9], ["actions", 11], ["actions", 15],
    ["error", 16], ["actions", 17], ["notice", 18], ["actions", 19],
  ]);
  assert.deepEqual(replay[0].entries.map(({ seq }) => seq), [2, 6, 7, 8]);
  assert.equal(replay[0].entries[0].status, "completed");
  assert.equal(summarizeActions(replay[0].entries).currentTool, undefined);
  assert.deepEqual(replay[2].entries.map(({ seq }) => seq), [11, 13]);
  assert.equal(summarizeActions(replay[2].entries).files, 0);
  assert.equal(summarizeActions(replay[2].entries).other, 1);
  assert.equal(summarizeActions([{ ...replay[2].entries[1], changes: [{ path: "actual-change.ts" }] }]).files, 1);
  assert.equal(replay[2].entries[0].status, "interrupted");
  assert.equal(replay[6].text, "已打断");
  assert.equal(replay[6].turnInterrupted, true);
  assert.ok(buildTimeline(events, "conversation").some((row) => row.kind === "tool" && row.seq === 2));
});

test("work summaries count known read paths once and count a multi-file change as one action", () => {
  const rows = buildTimeline([
    event(1, "tool_completed", { tool: "files/read", data: { arguments: { path: "a.ts" } } }),
    event(2, "tool_completed", { tool: "filesystem/read_file", data: { rawInput: { file_path: "a.ts" } } }),
    event(3, "tool_completed", { tool: "read", data: { locations: [{ path: "b.ts" }, { path: "c.ts" }] } }),
    event(4, "tool_completed", { tool: "read", title: "Older read" }),
    event(5, "file_change", { data: { changes: [{ path: "a.ts" }, { path: "b.ts" }, { path: "c.ts" }] } }),
  ], "inline");
  const summary = summarizeWorkEntries(rows);
  assert.equal(summary.reads, 4);
  assert.equal(summary.files, 3);
  assert.equal(summary.totalTools, 5);
  assert.equal(summarizeWorkEntries(rows.slice(-1)).totalTools, 1);
});

test("rollups keep successful work counts separate from unfinished calls and proposed edits", () => {
  const rows = buildTimeline([
    event(1, "tool_completed", { tool: "exec", status: "completed" }),
    event(2, "tool_started", { tool: "exec", title: "Still running" }),
    event(3, "tool_completed", { tool: "read", status: "declined", data: { arguments: { path: "private.ts" } } }),
    event(4, "file_change", { status: "failed", data: { changes: [{ path: "unapplied.ts" }] } }),
  ], "inline");
  const summary = summarizeWorkEntries(rows);
  assert.equal(summary.reads, 0);
  assert.equal(summary.files, 0);
  assert.equal(summary.commands, 1);
  assert.equal(summary.incompleteTools, 3);
  assert.equal(formatWorkSummary(summary), "已运行 1 条命令，工具调用 3 次");
  assert.equal(summarizeActions(rows).commands, 2);
  assert.equal(summarizeActions(rows).files, 0);
});

test("the web search summary retains completed counts while a second search is running", () => {
  const rows = buildTimeline([
    event(1, "tool_completed", { tool: "web_search", data: { query: "Earlier query" } }),
    event(2, "tool_started", { tool: "web_search", data: { query: "Current query" } }),
  ], "inline");
  const summary = summarizeWorkEntries(rows);
  assert.equal(summary.webSearches, 1);
  assert.equal(summary.activeSearch?.title, "Current query");
  assert.equal(formatWorkSummary(summary), "联网搜索 1 次，正在联网搜索…");
});

test("work log exposes outcomes on static rows and offers native details for recorded tool input", () => {
  const row = (entry) => renderToStaticMarkup(createElement(WorkLogToolRow, {
    entry, label: "Tool", subject: entry.title, renderChanges: () => null,
  }));
  const [failure, input, locations] = buildTimeline([
    event(1, "tool_completed", { tool: "bash", status: "failed", data: { exitCode: 2, durationMs: 480 }, text: " \n " }),
    event(2, "tool_completed", { tool: "files/read", data: { arguments: { path: "src/file.ts" } } }),
    event(3, "tool_completed", { tool: "read", data: { locations: [{ path: "src/file.ts" }] } }),
  ], "inline");
  assert.match(row(failure), /data-state="failed">失败 · 退出码 2 · 480\s*毫秒/);
  assert.doesNotMatch(row(failure), /<details|<summary|<button/);
  assert.match(row(input), /<details[^>]*><summary>/);
  assert.match(row(input), /data-state="completed">已完成</);
  assert.match(row(locations), /<details[^>]*><summary>/);
});

test("stopping a turn leaves the current outcome to the composer and preserves individual failures", () => {
  const stopped = [
    event(1, "turn_started", { data: { turn: { id: "first" } } }),
    event(2, "tool_completed", { tool: "bash", status: "failed", text: "Check failed", data: { exitCode: 2 } }),
    event(3, "assistant_message", { text: "Checking another path" }),
    event(4, "tool_started", { tool: "read", data: { itemId: "pending" } }),
    event(5, "notice", { text: "已提交停止请求。", data: { turnId: "first", stopRequested: true } }),
    event(6, "notice", { text: "正在停止当前回合", data: { turnId: "first", interruptRequested: true } }),
    event(7, "turn_completed", { status: "interrupted", data: { turn: { id: "first" } } }),
    event(8, "status", { status: "interrupted" }),
  ];
  const project = (events, status) =>
    groupTurnWork(compactInlineActivity(buildTimeline(events, "inline", status), events, status));
  const state = (summary) => renderToStaticMarkup(createElement(WorkLogGroupState, summary));
  const rows = project(stopped, "interrupted");
  assert.deepEqual(rows.map(row => row.kind), ["turnWork"]);
  assert.equal(state(rows[0].summary), "");
  const [first, , last] = rows[0].entries;
  for (const group of [first, last]) {
    assert.equal(state({ ...summarizeActions(group.entries), turnInterrupted: group.turnInterrupted }), "");
  }
  assert.equal(first.entries[0].output, "Check failed");
  assert.match(renderToStaticMarkup(createElement(WorkLogToolRow, {
    entry: first.entries[0], label: "命令执行", renderChanges: () => null,
  })), /失败 · 退出码 2/);
  assert.equal(last.entries[0].status, "interrupted");
  assert.equal(buildTimeline(stopped, "inline", "interrupted", false).at(-1).text, "已停止");
  assert.ok(buildTimeline(stopped, "execution").some(row => row.seq === 5));

  const resumed = project([
    ...stopped,
    event(9, "user_message", { text: "Continue" }),
    event(10, "turn_started", { data: { turn: { id: "next" } } }),
    event(11, "tool_completed", { tool: "bash", status: "failed", data: { exitCode: 1 } }),
    event(12, "turn_completed", { status: "failed", data: { turn: { error: { message: "Permission denied" } } } }),
    event(13, "status", { status: "failed" }),
  ], "failed");
  assert.deepEqual(resumed.map(row => row.kind), ["turnWork", "notice", "user", "actions", "error"]);
  assert.equal(resumed[1].text, "已停止");
  assert.equal(state(resumed[0].summary), "");
  assert.match(state({ ...summarizeActions(resumed[3].entries), turnInterrupted: resumed[3].turnInterrupted }), /工具调用失败/);
  assert.equal(resumed[4].text, "Permission denied");
});

test("only the current generic outcome is hidden and stop intent is scoped to its turn", () => {
  const history = [
    event(1, "turn_started", { data: { turn: { id: "first" } } }),
    event(2, "notice", { data: { turnId: "stale", stopRequested: true } }),
    event(3, "turn_completed", { status: "cancelled" }),
    event(4, "status", { status: "interrupted" }),
    event(5, "notice", { text: "已打断当前重试回合。" }),
    event(6, "turn_started"),
    event(7, "notice", { text: "已请求打断当前回合。" }),
    event(8, "turn_completed", { status: "interrupted" }),
    event(9, "notice", { text: "已打断当前回合。" }),
    event(10, "status", { status: "waiting_input" }),
  ];
  const labels = (events, status) => buildTimeline(events, "inline", status).map(row => row.text);
  assert.deepEqual(labels(history, "waiting_input"), ["已打断"]);
  assert.deepEqual(labels(history, "archived"), ["已打断", "已停止"]);
  const failed = [...history, event(11, "turn_started"), event(12, "turn_completed", { status: "failed" })];
  assert.deepEqual(labels(failed, "failed"), ["已打断", "已停止"]);
  assert.deepEqual(labels([...failed, event(13, "turn_started")], "running"), ["已打断", "已停止", "回合失败"]);
});

test("a scheduled network retry replaces only its own failure, including the trailing status echo", () => {
  const scheduled = [
    event(1, "turn_started", { data: { turn: { id: "lost" } } }),
    event(2, "error", { text: "Workspace is read-only" }),
    event(3, "tool_started", { tool: "bash", title: "Check" }),
    event(4, "error", { text: "Stream closed", data: { turnId: "lost", modelConnectionLost: true, willRetry: false } }),
    event(5, "turn_completed", { status: "failed", data: { turn: { id: "lost", error: { message: "Disconnected" } } } }),
    event(6, "notice", { text: "模型连接中断，稍后自动续跑。", data: {
      networkRecovery: { phase: "scheduled", turnId: "lost", sourceSeq: 5, attempt: 1, retryAt: "2026-12-01T08:00:05Z" },
    } }),
    event(7, "status", { status: "failed" }),
  ];
  const feedback = (events, status) => buildTimeline(events, "inline", status)
    .filter(row => row.kind === "error" || row.kind === "notice").map(row => row.text);
  assert.deepEqual(feedback(scheduled, "failed"), ["Workspace is read-only"]);
  const [, group] = compactInlineActivity(buildTimeline(scheduled, "inline", "failed"), scheduled, "failed");
  assert.equal(group.turnInterrupted, true);
  assert.equal(group.entries[0].status, "interrupted");
  const continuing = [...scheduled, event(8, "notice", { text: "正在自动续跑原会话…", data: {
    networkRecovery: { phase: "continuing", turnId: "lost", scheduledSeq: 6 },
  } })];
  assert.deepEqual(feedback(continuing, "starting"), ["Workspace is read-only"]);
  const resumed = [
    ...continuing,
    event(9, "notice", { text: "已自动继续原会话。", data: {
      autoResume: true, reason: "networkDisconnect", networkRecovery: { phase: "resumed", turnId: "lost", scheduledSeq: 6 },
    } }),
    event(10, "turn_started", { data: { turn: { id: "new" } } }),
    event(11, "turn_completed", { status: "failed", data: { turn: { id: "new", error: { message: "Quota exceeded" } } } }),
  ];
  assert.deepEqual(feedback(resumed, "failed"), ["Workspace is read-only", "已自动继续原会话。", "Quota exceeded"]);
  const audit = buildTimeline(resumed, "execution");
  for (const seq of [4, 5, 6, 7, 8, 9]) assert.ok(audit.some(row => row.seq === seq));

  const cancelled = [...scheduled, event(8, "notice", { text: "已取消自动续跑。", data: {
    turnId: "lost", stopRequested: true, networkRecovery: { phase: "cancelled", attempt: 1 },
  } })];
  assert.deepEqual(feedback(cancelled, "failed"), ["Workspace is read-only"]);
  assert.deepEqual(feedback([...cancelled, event(9, "turn_started")], "running"), ["Workspace is read-only", "已取消自动续跑。"]);
});

test("a rescheduled attempt supersedes its own error but the final failure detail remains readable", () => {
  const retry = (seq, phase, fields = {}) => event(seq, "notice", { data: {
    networkRecovery: { phase, turnId: "original", ...fields },
  } });
  const history = [
    event(1, "turn_started", { data: { turnId: "original" } }),
    event(2, "status", { status: "failed", text: "Network is unreachable" }),
    retry(3, "scheduled", { sourceSeq: 2 }),
    retry(4, "continuing", { scheduledSeq: 3 }),
    retry(5, "continuationFailed", { scheduledSeq: 3, error: "Timed out" }),
    retry(6, "scheduled", { sourceSeq: 2, attempt: 2 }),
  ];
  assert.deepEqual(buildTimeline(history, "inline", "failed"), []);
  const failed = buildTimeline([...history, retry(7, "continuing", { scheduledSeq: 6 }),
    retry(8, "continuationFailed", { scheduledSeq: 6, error: "Timed out" })], "inline", "failed");
  assert.deepEqual(failed.map(row => [row.kind, row.seq]), [["error", 8]]);
  assert.match(failed[0].text, /Timed out/);
  for (const stale of [retry(3, "scheduled", { turnId: "older" }), retry(3, "scheduled", { sourceSeq: 1 })]) {
    assert.deepEqual(buildTimeline([...history.slice(0, 2), stale], "inline", "failed").map(row => row.text),
      ["Network is unreachable"]);
  }
});

test("long tool output keeps a bounded readable head or tail and connects the full-output control", () => {
  const output = (text, tail = false) => renderToStaticMarkup(createElement(WorkLogToolOutput, { text, tail }));
  const text = ["BEGIN", ...Array.from({ length: 30 }, (_, i) => `Line ${i}`), "Failure: <END>"].join("\n");
  const head = output(text);
  assert.match(head, /BEGIN/);
  assert.doesNotMatch(head, /Failure/);
  const tail = output(text, true);
  assert.match(tail, /Failure: &lt;END&gt;/);
  assert.doesNotMatch(tail, /BEGIN/);
  assert.match(tail, /<pre id="([^"]+)"[^>]+tabindex="0"[^>]*>[\s\S]*<button[^>]+aria-expanded="false" aria-controls="\1"[^>]*>查看完整输出/);
  const split = output(`${"a".repeat(1_399)}🌿 keep`);
  assert.doesNotMatch(split, /[\uD800-\uDFFF]/);
  assert.match(output("Short output"), /完整工具输出[^>]*>Short output/);
  assert.doesNotMatch(output("Short output"), /<button/);
});

test("web search shows its live and completed query in one group and counts older completion-only events", () => {
  const started = event(1, "tool_started", { tool: "web_search", title: "联网搜索", data: { itemId: "search" } });
  const done = event(2, "tool_completed", { tool: "web_search", title: "联网搜索", data: {
    itemId: "search", query: "Official release notes",
  } });
  const older = event(3, "tool_completed", { tool: "web_search", title: "联网搜索", data: {
    itemId: "other-search", query: "Project changelog",
  } });
  const project = (events) => compactInlineActivity(buildTimeline(events, "inline"), events);

  const [live] = project([started]);
  assert.equal(summarizeActions(live.entries).currentTool?.name, "web_search");
  const [completed] = project([started, done]);
  assert.equal(completed.seq, live.seq);
  assert.equal(completed.entries.length, 1);
  assert.equal(summarizeActions(completed.entries).lastSearch?.title, "Official release notes");
  const [history] = project([started, done, older]);
  const { searches, other, currentTool, lastSearch } = summarizeActions(history.entries);
  assert.equal(searches, 2);
  assert.equal(other, 0);
  assert.equal(currentTool, undefined);
  assert.equal(lastSearch?.title, "Project changelog");
});

test("only explicit reasons stream, replace their drafts on completion, and update one slot per span", () => {
  const marked = (itemId, summaryIndex, turnId = "turn") => ({ isSummary: true, itemId, summaryIndex, turnId });
  const events = [
    event(1, "turn_started", { data: { turn: { id: "turn" } } }),
    event(2, "reasoning_delta", { text: "Private delta", data: { itemId: "private" } }),
    event(3, "reasoning", { text: "Unmarked ACP aggregate", data: { itemId: "private" } }),
    event(4, "reasoning_delta", { text: "Second part", data: marked("one", 1) }),
    event(5, "reasoning_delta", { text: "First", data: marked("one", 0) }),
    event(6, "reasoning_delta", { text: " part", data: marked("one", 0) }),
    event(7, "tool_started", { tool: "bash", data: { itemId: "tool" } }),
    event(8, "reasoning", { text: "Less provisional summary", data: marked("one") }),
    event(9, "reasoning_delta", { text: "Late delta", data: marked("one", 0) }),
    event(10, "reasoning_delta", { text: "Next thought", data: marked("two", 0) }),
    event(11, "reasoning", { text: "Late duplicate completion", data: marked("one") }),
    event(12, "assistant_delta", { text: "Visible reply", data: { itemId: "answer" } }),
    event(13, "reasoning", { text: "Final second summary", data: marked("two") }),
    event(14, "reasoning", { text: "Obsolete turn summary", data: marked("stale", 0, "stale-turn") }),
    event(15, "reasoning", { text: "Summary after the reply", data: marked("three") }),
  ];
  const project = (list) => compactInlineActivity(buildTimeline(list, "inline"), list);
  assert.deepEqual(project(events.slice(0, 3)), []);
  assert.deepEqual(buildTimeline(events.slice(0, 3), "execution").map(({ seq }) => seq), [1]);
  const [live] = project(events.slice(0, 6));
  assert.equal(live.text, "First part\nSecond part");
  assert.equal(live.status, "running");
  const [finished] = project(events.slice(0, 9));
  assert.equal(finished.text, "Less provisional summary");
  assert.equal(finished.status, "completed");
  assert.deepEqual(project(events).map(({ kind, seq, text }) => [kind, seq, text]), [
    ["reasoning", 4, "Final second summary"],
    ["actions", 7, undefined],
    ["assistant", 12, "Visible reply"],
    ["reasoning", 15, "Summary after the reply"],
  ]);
});

test("public ACP thoughts stream per block and keep their position between tools and replies", () => {
  const source = (itemId) => ({ source: "agent_thought_chunk", itemId });
  const events = [
    event(1, "user_message", { text: "Run the checks" }),
    event(2, "turn_started", { data: { turnId: "current" } }),
    event(3, "assistant_delta", { text: "Let me check.\n" }),
    event(4, "reasoning_delta", { text: "\n", data: source("first") }),
    event(5, "reasoning_delta", { text: "**Checking**", data: source("first") }),
    event(6, "reasoning_delta", { text: "\n\nLooking for tests.", data: source("first") }),
    event(7, "reasoning", { data: source("first") }),
    event(8, "assistant_delta", { text: "Found the tests.\n" }),
    event(9, "reasoning_delta", { text: "Preparing tools.", data: source("second") }),
    event(10, "reasoning", { data: source("second") }),
    event(11, "tool_started", { title: "Read test config", data: { itemId: "read" } }),
    event(12, "tool_started", { title: "Run tests", tool: "bash", data: { itemId: "test" } }),
    event(13, "reasoning_delta", { text: "Reviewing", data: source("third") }),
    event(14, "reasoning", { data: source("second") }),
    event(15, "tool_completed", { text: "Passed", data: { itemId: "test" } }),
    event(16, "turn_completed", { data: { turnId: "stale" } }),
    event(17, "reasoning_delta", { text: " the result.", data: source("third") }),
    event(18, "reasoning", { data: source("third") }),
    event(19, "assistant_delta", { text: "Done." }),
    event(20, "assistant_message", { text: "Let me check.\nFound the tests.\nDone." }),
    event(21, "turn_completed", { status: "end_turn" }),
  ];
  const project = (list) => compactInlineActivity(buildTimeline(list, "inline"), list);
  const thoughts = (list) => project(list).filter(({ kind }) => kind === "reasoning");
  assert.deepEqual(thoughts(events.slice(0, 4)), []);
  assert.deepEqual(thoughts(events.slice(0, 6)).map(({ seq, text, status }) => [seq, text, status]), [
    [4, "\n**Checking**\n\nLooking for tests.", "running"],
  ]);
  assert.deepEqual(thoughts(events.slice(0, 17)).map(({ seq, text, status }) => [seq, text, status]), [
    [4, "\n**Checking**\n\nLooking for tests.", "completed"],
    [9, "Preparing tools.", "completed"],
    [13, "Reviewing the result.", "running"],
  ]);
  const replay = project(events);
  assert.deepEqual(replay.map(({ kind, seq, text }) => [kind, seq, text]), [
    ["user", 1, "Run the checks"],
    ["assistant", 3, "Let me check.\n"],
    ["reasoning", 4, "\n**Checking**\n\nLooking for tests."],
    ["assistant", 8, "Found the tests.\n"],
    ["reasoning", 9, "Preparing tools."],
    ["actions", 11, undefined],
    ["reasoning", 13, "Reviewing the result."],
    ["assistant", 19, "Done."],
  ]);
  assert.deepEqual(replay[5].entries.map(({ seq }) => seq), [11, 12]);
  assert.equal(replay[5].entries[1].output, "Passed");
  assert.equal(replay[7].finalSeq, 20);
  assert.ok(thoughts(events).every(({ status }) => status === "completed"));
});

test("terminal events and a current idle snapshot settle an unfinished thought", () => {
  const start = event(1, "turn_started");
  const data = { source: "agent_thought_chunk", itemId: "thought" };
  const delta = event(2, "reasoning_delta", { data, text: "Already visible." });
  const project = (events, status) => compactInlineActivity(buildTimeline(events, "inline", status), events, status);
  assert.equal(project([start, delta], "running")[0].status, "running");
  assert.equal(project([start, delta], "archived")[0].status, "completed");
  for (const boundary of [
    event(3, "turn_completed", { status: "cancelled" }),
    event(3, "status", { status: "failed" }),
    event(3, "notice", { data: { interruption: "daemonRestart" } }),
  ]) {
    const rows = project([start, delta, boundary, event(4, "reasoning_delta", { data, text: " Late delta." })]);
    assert.deepEqual(rows.filter(({ kind }) => kind === "reasoning").map(({ seq, text, status }) => [seq, text, status]), [
      [2, "Already visible.", "completed"],
    ]);
  }
});

test("a streamed thought keeps its original position when a notice precedes its first visible text", () => {
  const data = { source: "agent_thought_chunk", itemId: "thought" };
  const prefix = [
    event(1, "reasoning_delta", { data, text: "\n" }),
    event(2, "notice", { text: "Background update" }),
  ];
  const project = (events) => compactInlineActivity(buildTimeline(events, "inline"), events);
  assert.deepEqual(project(prefix).map(({ seq }) => seq), [2]);
  assert.deepEqual(project([...prefix, event(3, "reasoning_delta", { data, text: "Thought" })]).map(({ seq }) => seq), [1, 2]);
});

test("work elapsed prefers the actual turn start, survives streaming, and ends before the matching snapshot", () => {
  const date = (seconds) => new Date(Date.UTC(2026, 11, 1, 8, 0, seconds)).toISOString();
  const snapshot = {
    status: "waiting_input", pendingApproval: null, eventCount: 3, updatedAt: date(4),
  };
  const history = [
    event(1, "user_message", { createdAt: date(1), text: "Earlier prompt" }),
    event(2, "assistant_message", { createdAt: date(2), text: "Earlier reply" }),
    event(3, "turn_completed", { createdAt: date(3), status: "completed" }),
  ];
  const pending = Date.parse(date(10));
  const prompt = event(4, "user_message", { createdAt: date(11), text: "Next prompt" });
  const start = event(5, "turn_started", { createdAt: date(12), data: { turn: { id: "turn" } } });
  assert.equal(sessionWorkProgress(history, snapshot), undefined);
  assert.deepEqual(sessionWorkProgress([], undefined, pending), { startedAt: pending, beforeSeq: undefined });
  assert.deepEqual(sessionWorkProgress(history, snapshot, pending), { startedAt: pending, beforeSeq: undefined });
  assert.deepEqual(sessionWorkProgress([...history, prompt], snapshot, pending), { startedAt: pending, beforeSeq: 5 });
  const live = { startedAt: Date.parse(start.createdAt), beforeSeq: 5 };
  const working = [...history, prompt, start];
  assert.deepEqual(sessionWorkProgress(working, snapshot, pending), live);
  const streaming = [
    ...working,
    event(6, "assistant_delta", { createdAt: date(13), text: "Working" }),
    event(7, "user_message", { createdAt: date(14), text: "Steering" }),
    event(8, "turn_completed", { createdAt: date(15), data: { turn: { id: "older" } } }),
  ];
  const running = { ...snapshot, status: "running", eventCount: 8 };
  assert.deepEqual(sessionWorkProgress(streaming, running), live);
  assert.equal(sessionWorkProgress([...streaming, event(9, "approval_requested")], running), undefined);
  const reviewed = [...streaming, event(9, "approval_requested"), event(10, "approval_resolved")];
  assert.deepEqual(sessionWorkProgress(reviewed, running), live);
  const end = event(11, "turn_completed", { createdAt: date(16), data: { turn: { id: "turn" } } });
  assert.equal(sessionWorkProgress([...reviewed, end], running, pending), undefined);
  assert.equal(formatWorkElapsed(pending, pending + 253_000), "4 分 13 秒");
  assert.equal(formatWorkElapsed(pending, pending + 6_787_000), "1 小时 53 分 7 秒");
  assert.equal(formatWorkElapsed(pending, pending - 300), "0 秒");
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
  const inline = compactInlineActivity(buildTimeline(saved, "inline"), saved);
  assert.deepEqual(inline.map(({ kind, seq }) => [kind, seq]), [["plan", 1], ["actions", 4], ["notice", 6]]);
  assert.equal(summarizeActions(inline[1].entries).approvals, 2);
  assert.equal(inline[1].entries[0].title, "Command");
  assert.equal(inline[2].text, "已拒绝");
  const execution = buildTimeline(saved, "execution");
  assert.deepEqual(execution.map(({ seq }) => seq), [1, 2, 3, 4, 5, 6]);
  assert.equal(execution[2].request.detail, "command details");
  for (const timeline of [compact, execution]) {
    assert.deepEqual(timeline.filter((row) => row.kind === "notice").map(({ text }) => text), [
      "已批准本次会话", "已批准本次会话", "已拒绝",
    ]);
  }
});

test("only the last message in each consecutive minute shows its time across activity and date changes", () => {
  const replay = [
    event(1, "user_message", { text: "Start", createdAt: "2026-12-01T08:00:11Z" }),
    event(2, "assistant_message", { text: "Working", createdAt: "2026-12-01T08:00:23Z" }),
    event(3, "approval_resolved", { status: "approved_for_session", createdAt: "2026-12-01T08:00:32Z" }),
    event(4, "assistant_message", { text: "Finished", createdAt: "2026-12-01T08:00:54Z" }),
    event(5, "user_message", { text: "Another minute", createdAt: "2026-12-01T08:01:01Z" }),
    event(6, "user_message", { text: "Same wall clock on another date", createdAt: "2026-12-02T08:01:01Z" }),
  ];
  assert.deepEqual(messageTimeMarkers(buildTimeline(replay, "inline")), new Set([4, 5, 6]));
});

test("completed work folds routine progress and approval receipts without swallowing a failure or the answer", () => {
  const history = [
    event(1, "user_message", { text: "Check this" }),
    event(2, "turn_started", { data: { turnId: "current" } }),
    event(3, "user_message", { text: "Include the second check" }),
    event(4, "assistant_message", { text: "I'll check." }),
    event(5, "tool_started", { tool: "bash", title: "Run the check", data: { itemId: "check" } }),
    event(6, "approval_requested", { data: { id: "check", title: "Run the check" } }),
    event(7, "approval_resolved", { data: { approvalId: "check", decision: "acceptForSession" } }),
    event(8, "tool_completed", { tool: "bash", data: { itemId: "check" } }),
    event(9, "assistant_message", { text: "Checked once." }),
    event(10, "turn_completed", { status: "completed", data: { turnId: "wrong" }, createdAt: "2026-12-01T08:00:12Z" }),
    event(11, "tool_completed", { tool: "bash", title: "Second check", status: "failed" }),
    event(12, "assistant_message", { text: "The second check failed." }),
  ];
  const project = (events) => compactInlineActivity(buildTimeline(events, "inline"), events);
  const running = project(history);
  assert.equal(running.some((row) => row.kind === "finishedWork"), false);
  assert.deepEqual(running[3].entries.map(({ seq }) => seq), [5, 7]);
  const settled = project([...history, event(13, "turn_completed", {
    status: "completed", data: { turnId: "current" }, createdAt: "2026-12-01T08:00:25Z",
  })]);
  assert.deepEqual(settled.map(({ kind, seq }) => [kind, seq]), [
    ["user", 1], ["user", 3], ["finishedWork", 2], ["actions", 11], ["assistant", 12],
  ]);
  assert.equal(settled[2].elapsed, "25 秒");
  assert.deepEqual(settled[2].entries.map(({ seq }) => seq), [4, 5, 9]);
  assert.equal(settled[3].entries[0].status, "failed");
  assert.equal(findMessageAnchor(buildTimeline(history, "inline"), 4), 4);
});

test("inline plans keep native progress in place and clear their live step when the turn ends", () => {
  const start = event(1, "turn_started");
  const plan = event(2, "plan", { data: { plan: [
    { step: "Inspect", status: "completed" },
    { step: "Verify", status: "inProgress" },
  ] } });
  const updated = event(3, "plan", { data: { steps: [{ title: "Verify", status: "in_progress" }] } });
  const [live] = buildTimeline([start, plan, updated], "inline");
  assert.equal(live.seq, 2);
  assert.deepEqual(live.steps, [{ title: "Verify", status: "in_progress" }]);
  assert.equal(live.inactive, undefined);
  assert.equal(buildTimeline([start, plan, updated, event(4, "turn_completed")], "inline")[0].inactive, true);
  assert.equal(buildTimeline([start, plan, updated], "inline", "failed")[0].inactive, true);
  assert.equal(buildTimeline([start, plan, updated], "conversation", "failed")[0].inactive, undefined);
  assert.deepEqual(buildTimeline([start, plan, event(4, "plan", { data: { plan: [] } })], "inline"), []);
});

test("inline history keeps useful failure details without replaying lifecycle and retry events", () => {
  const saved = [
    event(1, "status", { status: "running" }),
    event(2, "turn_started"),
    event(3, "error", { text: "Lost connection", data: { willRetry: true } }),
    event(4, "error", { text: "Workspace unavailable", data: { willRetry: false } }),
    event(5, "turn_completed", { status: "failed", data: { turn: { error: { message: "Workspace unavailable" } } } }),
    event(6, "status", { status: "failed" }),
    event(7, "turn_started"),
    event(8, "turn_completed", { status: "failed", data: { turn: { error: { message: "Permission denied" } } } }),
    event(9, "status", { status: "failed" }),
    event(10, "turn_started"),
    event(11, "turn_completed", { status: "failed" }),
    event(12, "status", { status: "failed" }),
    event(13, "turn_started"),
    event(14, "notice", { text: "Stopped by user request", data: { interruptRequested: true } }),
    event(15, "notice", { text: "Daemon restarted", data: { interruption: "daemonRestart" } }),
  ];
  assert.deepEqual(buildTimeline(saved, "inline").map(({ seq, kind, text }) => [seq, kind, text]), [
    [4, "error", "Workspace unavailable"],
    [8, "error", "Permission denied"],
    [11, "error", "回合失败"],
    [15, "notice", "Daemon restarted"],
  ]);
  assert.deepEqual(buildTimeline(saved, "conversation").map(({ seq }) => seq), [3, 4]);
  assert.ok(buildTimeline(saved, "execution").some(({ seq }) => seq === 3));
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

test("attachment previews support 8 MiB raster images including GIF and reject oversized files", () => {
  const png = decodeTranscriptAttachment({ name: "../art.png", mimeType: "IMAGE/PNG", dataBase64: "iVBORw0KGgo=" });
  assert.equal(png.name, ".._art.png");
  assert.equal(attachmentPreviewType(png.mimeType, png.bytes), "image/png");
  assert.equal(canPreviewAttachment("legacy.JPG"), true);
  assert.equal(canPreviewAttachment("anim.gif"), true);
  assert.equal(canPreviewAttachment("anim.webp", "IMAGE/WEBP"), true);
  assert.equal(canPreviewAttachment("spoof.png", "text/html"), false);
  const gif87 = new Uint8Array([71, 73, 70, 56, 55, 97, 1, 0]);
  const gif89 = new Uint8Array([71, 73, 70, 56, 57, 97, 1, 0]);
  assert.equal(attachmentPreviewType("image/gif", gif87), "image/gif");
  assert.equal(attachmentPreviewType("image/gif", gif89), "image/gif");
  const spoof = decodeTranscriptAttachment({ name: "spoof.png", mimeType: "image/png", dataBase64: btoa("<html>") });
  assert.equal(attachmentPreviewType(spoof.mimeType, spoof.bytes), undefined);
  assert.equal(attachmentPreviewType("image/svg+xml", png.bytes), undefined);
  const largeRetina = new Uint8Array(2 * 1024 * 1024);
  largeRetina.set(png.bytes);
  assert.equal(attachmentPreviewType("image/png", largeRetina), "image/png");
  const oversized = new Uint8Array(8 * 1024 * 1024 + 1);
  oversized.set(png.bytes);
  assert.equal(attachmentPreviewType("image/png", oversized), undefined);
  assert.throws(() => decodeTranscriptAttachment({ name: "invalid.txt", mimeType: "text/plain", dataBase64: "Zg?=" }));
  assert.throws(() => decodeTranscriptAttachment({ name: "invalid.txt", mimeType: "text/plain", dataBase64: "Zh==" }));
});

test("auto-kickoff prompt notice renders visibly before folded work across inline and conversation views", () => {
  const saved = [
    event(1, "notice", { title: "自动开工指令", text: "这是 Todo\n\n完成标准：ok", data: { kickoffPrompt: true } }),
    event(2, "turn_started"),
    event(3, "assistant_message", { text: "收到，开始排查。", createdAt: "2026-12-01T08:00:05Z" }),
    event(4, "turn_completed", { status: "completed", createdAt: "2026-12-01T08:00:05Z" }),
  ];
  const inline = compactInlineActivity(buildTimeline(saved, "inline", "waiting_input"), saved, "waiting_input");
  assert.equal(inline[0].kind, "notice");
  assert.equal(inline[0].kickoff, true);
  assert.equal(inline[0].text, "这是 Todo\n\n完成标准：ok");
  const conv = buildTimeline(saved, "conversation", "waiting_input");
  assert.equal(conv[0].kind, "notice");
  assert.equal(conv[0].kickoff, true);
});

test("memoryContext notice stays visible above chat for new and legacy items", () => {
  const memoryNotice = event(1, "notice", {
    title: "已自动带入记忆",
    text: "首轮已自动带入 2 条记忆（本 Todo 1 · 项目 1）",
    data: {
      memoryContext: {
        count: 2,
        scopes: { todo: 1, project: 1, global: 0 },
        items: [
          { id: "m1", scope: "project", scopeId: "p1", title: "项目规则", mode: "always", preview: "合 main 后重启 App" },
          { id: "m2", scope: "todo", scopeId: "t1", title: "阶段笔记", mode: "on_demand", preview: "阶段笔记" },
        ],
      },
    },
  });
  const saved = [
    memoryNotice,
    event(2, "user_message", { text: "开始吧" }),
    event(3, "turn_started"),
    event(4, "tool_started", { tool: "bash", title: "ls" }),
    event(5, "tool_completed", { tool: "bash", title: "ls", status: "completed" }),
    event(6, "assistant_message", { text: "已读取记忆。", createdAt: "2026-12-01T08:00:05Z" }),
    event(7, "turn_completed", { status: "completed", createdAt: "2026-12-01T08:00:05Z" }),
  ];
  const inline = groupTurnWork(compactInlineActivity(buildTimeline(saved, "inline", "waiting_input"), saved, "waiting_input"));
  assert.equal(inline[0].kind, "notice");
  assert.equal(inline[0].memoryContext.count, 2);
  assert.equal(inline[0].memoryContext.items[0].title, "项目规则");
  assert.equal(inline[0].memoryContext.items[0].headline, "项目规则");
  assert.equal(inline[0].memoryContext.items[0].scopeId, "p1");
  assert.equal(inline[0].memoryContext.items[0].mode, "always");
  assert.equal(inline[1].kind, "user");
  const conv = buildTimeline(saved, "conversation", "waiting_input");
  assert.equal(conv[0].kind, "notice");
  assert.equal(conv[0].memoryContext.count, 2);
  assert.equal(findSessionMemoryContext(saved).items[1].mode, "on_demand");

  const legacy = event(1, "notice", {
    text: "首轮已自动带入 2 条记忆（小组共享 1 · Agent 个人 1）",
    data: {
      memoryContext: {
        count: 2,
        scopes: { todo: 0, group: 1, agent: 1, global: 0 },
        items: [
          { id: "g1", scope: "group", headline: "组规", preview: "组规" },
          { id: "a1", scope: "agent", headline: "个人偏好", preview: "## 个人偏好\n用中文汇报" },
        ],
      },
    },
  });
  const legacyContext = findSessionMemoryContext([legacy]);
  assert.equal(legacyContext.count, 2);
  assert.equal(legacyContext.items[0].title, "组规");
  assert.equal(legacyContext.items[0].headline, "组规");
  assert.equal(legacyContext.items[1].scope, "agent");
  assert.equal(legacyContext.items[1].mode, undefined);
  assert.equal(formatMemoryScopeSummary(legacyContext.scopes), "小组共享 1 · Agent 个人 1");

  const cleared = event(2, "notice", {
    title: "已同步会话上下文",
    text: "已同步 0 条常驻规则、0 条参考资料索引",
    data: { memoryContext: { count: 0, scopes: { todo: 0, project: 0, global: 0 }, items: [] } },
  });
  assert.equal(findSessionMemoryContext([memoryNotice, cleared]).count, 0);
  for (const view of ["inline", "conversation", "execution"]) {
    assert.deepEqual(buildTimeline([cleared], view, "waiting_input"), []);
  }
  const repeated = { ...cleared, id: "again", seq: 3 };
  const clearedTimeline = buildTimeline([memoryNotice, cleared, repeated], "conversation", "waiting_input");
  assert.equal(clearedTimeline.length, 2);
  const clearedNotice = clearedTimeline.find((entry) => entry.kind === "notice" && entry.memoryContext?.count === 0);
  assert.ok(clearedNotice);
  assert.deepEqual(clearedNotice.memoryContext.items, []);
});

test("selectSessionInjectedMemories mirrors backend scope priority, modes and inherit switch", () => {
  const memories = [
    { id: "g1", scope: "global", scopeId: "global", title: "全局规则", mode: "always", content: "# 开发机\n10.0.0.8", createdAt: "2026-12-01T06:00:00Z", updatedAt: "2026-12-01T06:00:00Z" },
    { id: "p1", scope: "project", scopeId: "proj-1", title: "项目规则", mode: "always", content: "合 main 后重启", createdAt: "2026-12-01T07:00:00Z", updatedAt: "2026-12-01T08:00:00Z" },
    { id: "p2", scope: "project", scopeId: "proj-1", title: "项目资料", mode: "on_demand", content: "参考资料正文", createdAt: "2026-12-01T07:00:00Z", updatedAt: "2026-12-01T12:00:00Z" },
    { id: "t1", scope: "todo", scopeId: "todo-1", title: "Todo 规则", mode: "always", content: "先跑测试", createdAt: "2026-12-01T09:00:00Z", updatedAt: "2026-12-01T10:00:00Z" },
    { id: "t2", scope: "todo", scopeId: "todo-1", title: "Todo 笔记", mode: "on_demand", content: "阶段记录", createdAt: "2026-12-01T09:00:00Z", updatedAt: "2026-12-01T11:00:00Z" },
    { id: "other", scope: "project", scopeId: "proj-2", title: "别的项目", mode: "always", content: "无关", createdAt: "2026-12-01T13:00:00Z", updatedAt: "2026-12-01T13:00:00Z" },
  ];
  const inherited = selectSessionInjectedMemories(memories, {
    todoId: "todo-1",
    projectId: "proj-1",
    agent: { id: "agent-1", inheritGlobalMemory: true },
  });
  assert.equal(inherited.count, 5);
  assert.deepEqual(inherited.scopes, { todo: 2, project: 2, global: 1 });
  assert.deepEqual(inherited.items.map((item) => item.id), ["t1", "t2", "p1", "p2", "g1"]);
  assert.equal(inherited.items[0].mode, "always");
  assert.equal(formatMemoryScopeSummary(inherited.scopes), "本 Todo 2 · 项目 2 · 全局公共 1");

  const optedOut = selectSessionInjectedMemories(memories, {
    todoId: "todo-1",
    projectId: "proj-1",
    includeGlobal: false,
  });
  assert.equal(optedOut.count, 4);
  assert.deepEqual(optedOut.scopes, { todo: 2, project: 2, global: 0 });

  const standalone = selectSessionInjectedMemories(memories, {
    projectId: "proj-1",
    agent: { id: "agent-1", inheritGlobalMemory: false },
  });
  assert.deepEqual(standalone.items.map((item) => item.id), ["p1", "p2"]);
});

test("questionAnswer metadata and legacy prompt wakeups extract clean Q&A pairs", () => {
  const saved = [
    event(1, "user_message", { text: "Normal user message" }),
    event(2, "user_message", {
      text: "用户已回答你在这段会话提出的问题（q-1）。\n\n问题\nChoose env?\n\n答复\nCanary first",
      data: {
        questionAnswer: {
          actionId: "q-1",
          question: "Choose env?",
          answer: "Canary first",
        },
      },
    }),
    event(3, "user_message", {
      text: "用户已回答你在这段会话提出的问题（q-legacy）。\n\n问题\n第一行问题\n第二行问题\n\n答复\n采用方案 B",
    }),
  ];
  const entries = buildTimeline(saved, "inline", "waiting_input");
  assert.equal(entries[0].questionAnswer, undefined);
  assert.deepEqual(entries[1].questionAnswer, {
    actionId: "q-1",
    question: "Choose env?",
    answer: "Canary first",
  });
  assert.deepEqual(entries[2].questionAnswer, {
    actionId: "q-legacy",
    question: "第一行问题\n第二行问题",
    answer: "采用方案 B",
  });
});

test("groupTurnWork collapses interleaved multi-step reasoning and tools into one T3-style turn rollup", () => {
  const events = [
    event(1, "user_message", { text: "Diagnose the deployment" }),
    event(2, "turn_started", { data: { turn: { id: "diag" } } }),
    event(3, "plan", { data: { plan: [
      { step: "Inspect pods", status: "completed" },
      { step: "Inspect container logs", status: "inProgress" },
    ] } }),
  ];
  let seq = 4;
  for (let round = 0; round < 15; round++) {
    events.push(event(seq++, "reasoning_delta", {
      text: `Step ${round + 1} analysis`,
      data: { source: "agent_thought_chunk", itemId: `thought-${round}`, turnId: "diag" },
    }));
    events.push(event(seq++, "reasoning", {
      data: { source: "agent_thought_chunk", itemId: `thought-${round}`, turnId: "diag" },
    }));
    const toolName = round % 3 === 0 ? "read" : round % 3 === 1 ? "bash" : "tool";
    events.push(event(seq++, "tool_started", {
      tool: toolName,
      title: `step-${round}`,
      data: { itemId: `tool-${round}` },
    }));
    events.push(event(seq++, "tool_completed", {
      tool: toolName,
      title: `step-${round}`,
      status: round === 14 ? "running" : "completed",
      data: { itemId: `tool-${round}`, ...(toolName === "bash" ? { exitCode: 0 } : {}) },
    }));
  }
  // Last tool is still running in a live turn.
  events[events.length - 1] = event(seq - 1, "tool_output_delta", {
    text: "tailing logs...",
    data: { itemId: "tool-14" },
  });

  const compact = compactInlineActivity(buildTimeline(events, "inline"), events);
  // Baseline before groupTurnWork: user + plan + 15 * (reasoning + actions) = 32 rows (31 process rows).
  assert.equal(compact.length, 32);

  const grouped = groupTurnWork(compact, 2);
  assert.equal(grouped.length, 2);
  assert.equal(grouped[0].kind, "user");
  assert.equal(grouped[1].kind, "turnWork");
  assert.equal(grouped[1].live, true);
  assert.equal(grouped[1].entries.length, 31);
  assert.equal(grouped[1].summary.reads, 5);
  assert.equal(grouped[1].summary.commands, 5);
  assert.equal(grouped[1].summary.other, 4);
  assert.equal(grouped[1].summary.incompleteTools, 1);
  assert.equal(grouped[1].summary.thoughts, 15);
  assert.equal(grouped[1].latest.plan?.steps[1].title, "Inspect container logs");
  assert.equal(grouped[1].latest.reasoning?.text, "Step 15 analysis");
  assert.equal(grouped[1].latest.action?.title, "step-14");
  assert.equal(
    formatWorkSummary(grouped[1].summary),
    "已读取 5 个文件，已运行 5 条命令，工具调用 5 次",
  );

  // Streaming trailing reply stays outside turnWork; earlier intermediate commentary stays inside.
  const withReply = [
    ...events.slice(0, -1),
    event(seq - 1, "tool_completed", { tool: "tool", title: "step-14", status: "completed", data: { itemId: "tool-14" } }),
    event(seq++, "assistant_delta", { text: "Final findings ready.", data: { itemId: "reply" } }),
  ];
  const withReplyCompact = compactInlineActivity(buildTimeline(withReply, "inline"), withReply);
  const withReplyGrouped = groupTurnWork(withReplyCompact, 2);
  assert.deepEqual(withReplyGrouped.map((row) => row.kind), ["user", "turnWork", "assistant"]);
  assert.equal(withReplyGrouped[1].hasTrailingAssistant, true);

  // When interrupted (no active turn progress), multi-row work collapses into one closed rollup.
  const interruptedCompact = compactInlineActivity(buildTimeline(withReply.slice(0, -1), "inline", "interrupted"), withReply.slice(0, -1), "interrupted");
  const interruptedGrouped = groupTurnWork(interruptedCompact);
  assert.deepEqual(interruptedGrouped.map((row) => row.kind), ["user", "turnWork"]);
  assert.equal(interruptedGrouped[1].live, false);

  // Prior turn's final assistant reply (< activeBeforeSeq) must stay outside the new live turn.
  const crossTurnRows = [
    { kind: "assistant", seq: 10, at: "2026-12-01T08:00:00Z", text: "Prior turn reply", sourceSeqs: [10], finalSeq: 10 },
    { kind: "reasoning", seq: 20, at: "2026-12-01T08:00:05Z", text: "New turn thought", status: "running" },
  ];
  const crossTurnGrouped = groupTurnWork(crossTurnRows, 20);
  assert.deepEqual(crossTurnGrouped.map((row) => [row.kind, row.seq]), [
    ["assistant", 10],
    ["turnWork", 20],
  ]);
});

test("work summaries use localized tool counts for calls without a more specific category", () => {
  const entries = [];
  for (let i = 0; i < 47; i++) {
    entries.push({ kind: "tool", name: i % 2 === 0 ? "read" : "files/read", title: `f-${i}`, output: "", status: "completed", seq: i + 1, at: "2026-12-01T08:00:00Z" });
  }
  for (let i = 0; i < 16; i++) {
    entries.push({ kind: "tool", name: "bash", title: `cmd-${i}`, output: "", status: "completed", seq: 100 + i, at: "2026-12-01T08:00:00Z" });
  }
  entries.push({ kind: "tool", name: "tool", title: "mcp", output: "", status: "completed", seq: 200, at: "2026-12-01T08:00:00Z" });
  const summary = summarizeWorkEntries(entries);
  assert.equal(summary.reads, 47);
  assert.equal(summary.commands, 16);
  assert.equal(summary.other, 1);
  assert.equal(formatWorkSummary(summary), "已读取 47 个文件，已运行 16 条命令，工具调用 1 次");
  globalThis.__agentaTestLanguage = "en";
  try {
    assert.equal(formatWorkSummary(summary, true), "Files read · 47, Commands run · 16, and Tool calls · 1");
  } finally {
    globalThis.__agentaTestLanguage = "zh-CN";
  }
});

test("legacy resume notices are hidden in inline view and legacy restart copy is normalized", () => {
  const history = [
    event(1, "notice", {
      text: "agentad 已重启，这个会话被中断；发送新消息会恢复原生会话，不会重放之前的任务。",
      data: { interruption: "daemonRestart", turnId: "t1" },
    }),
    event(2, "notice", { text: "已恢复 Antigravity ACP 会话，发消息继续。" }),
    event(3, "notice", { text: "已恢复 Codex 会话，发消息继续。" }),
    event(4, "notice", { text: "Daemon restarted", data: { interruption: "daemonRestart" } }),
  ];
  const inline = compactInlineActivity(buildTimeline(history, "inline", "interrupted"), history, "interrupted");
  assert.equal(inline.length, 2);
  assert.equal(
    inline[0].text,
    "Agenta 后台服务已重启，上轮执行已中断。",
  );
  assert.equal(inline[0].text.includes("agentad"), false);
  assert.equal(inline[1].text, "Daemon restarted");

  // Full audit execution view preserves all original events.
  const execution = buildTimeline(history, "execution", "interrupted");
  assert.equal(execution.length, 4);

  // Confirm en locale dictionary carries the matching translations.
  const en = JSON.parse(readFileSync(new URL("../src/lib/messages.en.json", import.meta.url), "utf8"));
  assert.ok(en["已读取 {0} 个文件"]);
  assert.ok(en["Agenta 后台服务已重启，上轮执行已中断。"]);
});

test("member delivery callbacks are labeled, without posing as the user", () => {
  const timeline = buildTimeline([
    event(1, "user_message", { text: "Review it" }),
    event(2, "user_message", { text: "internal team prompt", data: { delegationFollowup: true } }),
  ], "inline", "waiting_input");
  assert.deepEqual(timeline.filter(row => row.kind === "user").map(row => row.text), ["Review it"]);
  assert.ok(timeline.some(row => row.kind === "notice" && row.text.includes("已通知组长")));
});

test("autoResume user_message events render as compact notices rather than user chat bubbles", () => {
  const history = [
    event(1, "user_message", { text: "Real user prompt" }),
    event(2, "notice", { text: "Daemon restarted", data: { interruption: "daemonRestart" } }),
    event(3, "user_message", { text: "internal resume prompt", data: { autoResume: true, reason: "daemonRestart" } }),
    event(4, "user_message", { text: "manual resume prompt", data: { autoResume: true, reason: "manualResume" } }),
  ];
  const timeline = buildTimeline(history, "inline", "waiting_input");
  assert.equal(timeline.filter((row) => row.kind === "user").length, 1);
  assert.equal(timeline.filter((row) => row.kind === "user")[0].text, "Real user prompt");
  const notices = timeline.filter((row) => row.kind === "notice").map((row) => row.text);
  assert.ok(notices.includes("后台服务重启后已自动恢复原会话继续执行"));
  assert.ok(notices.includes("已从中断处继续原会话"));
});

test("restart notices distinguish a recorded completion, an unknown outcome, and a reattached conversation", () => {
  const notices = buildTimeline([
    event(1, "notice", {
      text: "Recorded completion before restart",
      data: { interruption: "daemonRestart", previousTurnOutcome: "completed" },
    }),
    event(2, "notice", {
      text: "Restarted before the turn ended",
      data: { interruption: "daemonRestart", previousTurnOutcome: "unknown" },
    }),
    event(3, "notice", {
      text: "原会话已恢复，可以继续对话。",
      data: { restartRecovery: { phase: "restored", restartSeq: 2 } },
    }),
  ], "inline", "interrupted");
  assert.deepEqual(notices.map(row => row.text), [
    "Agenta 后台服务已重启，上轮执行已完成。",
    "Agenta 后台服务已重启，上轮执行没有结束记录。",
    "已自动接回原会话，等待你继续。",
  ]);
});

test("a delivered final answer without a receipt stays readable with an informational notice", () => {
  const rows = buildTimeline([
    event(1, "turn_started", { data: { turn: { id: "t" } } }),
    event(2, "assistant_message", { text: "Answer", data: { itemId: "a", phase: "final_answer", turnId: "t" } }),
    event(3, "notice", {
      text: "Restarted", data: { interruption: "daemonRestart", previousTurnOutcome: "answered", previousFinalAnswerSeq: 2 },
    }),
  ], "inline", "waiting_input");
  assert.deepEqual(rows.map(row => [row.kind, row.text, row.noticeTone]), [
    ["assistant", "Answer", undefined],
    ["notice", "上轮已输出最终回复，未收到结束回执。可直接发新消息。", "info"],
  ]);
});

test("automatic continuation is reported after acknowledgement", () => {
  const restart = event(1, "notice", {
    text: "Restarted before the turn ended",
    data: { interruption: "daemonRestart", previousTurnOutcome: "unknown" },
  });
  const continuing = event(2, "notice", {
    text: "正在自动续跑原会话…",
    data: { restartRecovery: { phase: "continuing", restartSeq: 1 } },
  });
  const started = buildTimeline([restart, continuing], "inline", "starting");
  assert.deepEqual(started.filter(row => row.kind === "notice").map(row => row.text), [
    "Agenta 后台服务已重启，上轮执行没有结束记录。",
  ]);

  const acknowledged = event(3, "notice", {
    text: "已自动继续原会话。",
    data: { autoResume: true, reason: "daemonRestart", restartSeq: 1 },
  });
  const running = buildTimeline([restart, continuing, acknowledged], "inline", "running");
  assert.deepEqual(running.filter(row => row.kind === "notice").map(row => row.text), [
    "Agenta 后台服务已重启，上轮执行没有结束记录。",
    "已自动继续原会话。",
  ]);
  assert.ok(!running.some(row => row.kind === "user"));
});

test("scheduledFollowup user_message events render as compact notices instead of user messages", () => {
  const history = [
    event(1, "user_message", { text: "Deploy the service" }),
    event(2, "user_message", {
      text: "Check bytebuild status and verify image digest.",
      data: { scheduledFollowup: true, routineId: "routine-1" },
    }),
  ];
  const rows = buildTimeline(history, "inline", "waiting_input");
  const users = rows.filter((row) => row.kind === "user");
  const notices = rows.filter((row) => row.kind === "notice");
  assert.deepEqual(users.map((u) => u.text), ["Deploy the service"]);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].text, "定时跟进已触发");
  assert.equal(notices[0].detail, "Check bytebuild status and verify image digest.");
  assert.equal(notices[0].scheduledFollowup, true);
});

test("substantive assistant explanation before ask_question or question_requested stays outside turnWork and finishedWork", () => {
  const project = (events, status = "waiting_input") =>
    groupTurnWork(compactInlineActivity(buildTimeline(events, "inline", status), events, status));

  // 1. Historical Antigravity Run ask_question sequence (tool_started without tool_completed).
  const historicalNative = [
    event(1, "user_message", { text: "Give me two memory UI options", createdAt: "2026-12-14T10:00:00Z" }),
    event(2, "turn_started", { createdAt: "2026-12-14T10:00:00Z", data: { turn: { id: "t1" } } }),
    event(3, "tool_started", { tool: "read", title: "MemoriesView.tsx", data: { itemId: "r1" }, createdAt: "2026-12-14T10:00:01Z" }),
    event(4, "tool_completed", { tool: "read", title: "MemoriesView.tsx", data: { itemId: "r1" }, createdAt: "2026-12-14T10:00:02Z" }),
    event(5, "assistant_delta", { text: "方案 1 与方案 2 对比如下：", data: { messageId: null }, createdAt: "2026-12-14T10:00:03Z" }),
    event(6, "tool_started", {
      tool: "tool",
      title: "Run ask_question",
      data: { itemId: "call_1", rawInput: { questions: [{ question: "选哪个方案？", options: ["方案 1", "方案 2"] }] } },
      createdAt: "2026-12-14T10:00:04Z",
    }),
    event(7, "assistant_delta", { text: "- [1] 方案 1\n- [2] 方案 2", data: { messageId: null }, createdAt: "2026-12-14T10:00:05Z" }),
    event(8, "assistant_message", { text: "方案 1 与方案 2 对比如下：\n- [1] 方案 1\n- [2] 方案 2", createdAt: "2026-12-14T10:00:06Z" }),
    event(9, "turn_completed", { status: "end_turn", createdAt: "2026-12-14T10:00:07Z", data: { turn: { id: "t1" } } }),
  ];
  const historicalRows = project(historicalNative, "waiting_input");
  assert.deepEqual(historicalRows.map((row) => row.kind), ["user", "finishedWork", "assistant", "actions", "assistant"]);
  assert.equal(historicalRows[2].text, "方案 1 与方案 2 对比如下：");
  assert.equal(historicalRows[3].entries[0].status, "completed");

  // 2. agenta/ask_user tool call in an active turn.
  const mcpAsk = [
    event(1, "user_message", { text: "Continue" }),
    event(2, "turn_started", { data: { turn: { id: "t2" } } }),
    event(3, "tool_completed", { tool: "read", title: "config.ts", data: { itemId: "r2" } }),
    event(4, "assistant_delta", { text: "确认了两个配置差异，需要你拍板。", data: { messageId: "m1" } }),
    event(5, "tool_started", { tool: "agenta/ask_user", title: "向用户提问", data: { itemId: "ask1" } }),
    event(6, "tool_completed", { tool: "agenta/ask_user", title: "向用户提问", status: "completed", data: { itemId: "ask1" } }),
  ];
  const mcpRows = project(mcpAsk, "running");
  assert.deepEqual(mcpRows.map((row) => [row.kind, row.seq]), [["user", 1], ["actions", 3], ["assistant", 4], ["actions", 5]]);

  // 3. New Antigravity question_requested path (tool row suppressed).
  const normalizedNative = [
    event(1, "user_message", { text: "Give me options", createdAt: "2026-12-14T10:00:00Z" }),
    event(2, "turn_started", { createdAt: "2026-12-14T10:00:00Z", data: { turn: { id: "t3" } } }),
    event(3, "tool_started", { tool: "read", title: "MemoriesView.tsx", data: { itemId: "r3" }, createdAt: "2026-12-14T10:00:01Z" }),
    event(4, "tool_completed", { tool: "read", title: "MemoriesView.tsx", data: { itemId: "r3" }, createdAt: "2026-12-14T10:00:02Z" }),
    event(5, "assistant_message", { text: "这里是完整方案对比。", createdAt: "2026-12-14T10:00:03Z" }),
    event(6, "question_requested", { data: { requestId: "q1", delivery: "prompt", blocking: true }, createdAt: "2026-12-14T10:00:04Z" }),
    event(7, "assistant_delta", { text: "请选择方案", data: { messageId: null }, createdAt: "2026-12-14T10:00:05Z" }),
    event(8, "assistant_message", { text: "请选择方案", createdAt: "2026-12-14T10:00:06Z" }),
    event(9, "turn_completed", { status: "end_turn", createdAt: "2026-12-14T10:00:07Z", data: { turn: { id: "t3" }, waitingQuestion: true } }),
  ];
  const normalizedRows = project(normalizedNative, "waiting_input");
  assert.deepEqual(normalizedRows.map((row) => row.kind), ["user", "finishedWork", "assistant", "assistant"]);
  assert.equal(normalizedRows[2].text, "这里是完整方案对比。");
});

test("inline notice entries distinguish warning, success, and info noticeTone", () => {
  const events = [
    event(1, "user_message", { text: "Check restart" }),
    event(2, "notice", {
      text: "Restarted before end",
      data: { interruption: "daemonRestart", previousTurnOutcome: "unknown" },
    }),
    event(3, "notice", {
      text: "Completed before restart",
      data: { interruption: "daemonRestart", previousTurnOutcome: "completed" },
    }),
    event(4, "notice", {
      text: "已自动继续原会话。",
      data: { autoResume: true, reason: "daemonRestart", restartSeq: 2 },
    }),
    event(5, "user_message", {
      text: "Continue in ACP",
      data: { autoResume: true, reason: "daemonRestart" },
    }),
    event(6, "notice", { text: "已在原 ACP 会话中请求继续运行。" }),
    event(7, "approval_resolved", {
      status: "cancel",
      data: { approvalId: "ap-1", decision: "cancel" },
    }),
    event(8, "notice", {
      text: "Restarted", data: { interruption: "daemonRestart", previousTurnOutcome: "waiting_question" },
    }),
    event(9, "notice", {
      text: "已取消自动续跑。",
      data: { networkRecovery: { phase: "cancelled" } },
    }),
  ];

  const notices = buildTimeline(events, "inline", "waiting_input").filter((row) => row.kind === "notice");
  assert.deepEqual(
    notices.map((row) => [row.text, row.noticeTone]),
    [
      ["Agenta 后台服务已重启，上轮执行没有结束记录。", "warning"],
      ["Agenta 后台服务已重启，上轮执行已完成。", "info"],
      ["已自动继续原会话。", "success"],
      ["后台服务重启后已自动恢复原会话继续执行", "success"],
      ["已在原 ACP 会话中请求继续运行。", "success"],
      ["已取消审批", "warning"],
      ["上轮仍在等待你的回答。", "info"],
    ],
  );
  const offlineNotices = buildTimeline(events, "inline", "waiting_input", false).filter((row) => row.kind === "notice");
  assert.deepEqual(offlineNotices.at(-1)?.text, "已取消自动续跑。");
  assert.deepEqual(offlineNotices.at(-1)?.noticeTone, "warning");
});

test("unclosed assistant_delta truncated by daemonRestart or turn interruption is marked interrupted and isolated", () => {
  const restartEvents = [
    event(1, "user_message", { text: "Upgrade now" }),
    event(2, "turn_started", { data: { turn: { id: "t1" } } }),
    event(3, "assistant_delta", { text: "改动说明：在 `agent_tools_hint" }),
    event(4, "notice", {
      text: "Restarted mid-stream",
      data: { interruption: "daemonRestart", previousTurnOutcome: "unknown", turnId: "t1" },
    }),
    event(5, "turn_started", { data: { turn: { id: "t2" } } }),
    event(6, "assistant_delta", { text: "重启后已确认完成。" }),
    event(7, "assistant_message", { text: "重启后已确认完成。" }),
    event(8, "turn_completed", { status: "completed", data: { turn: { id: "t2" } } }),
  ];

  const timeline = buildTimeline(restartEvents, "inline", "waiting_input");
  const assistants = timeline.filter((row) => row.kind === "assistant");
  assert.equal(assistants.length, 2);
  assert.equal(assistants[0].text, "改动说明：在 `agent_tools_hint");
  assert.equal(assistants[0].interrupted, true);
  assert.equal(assistants[1].text, "重启后已确认完成。");
  assert.equal(assistants[1].interrupted, undefined);

  const stoppedTimeline = buildTimeline([
    event(1, "user_message", { text: "Stop mid-stream" }),
    event(2, "turn_started", { data: { turn: { id: "t3" } } }),
    event(3, "assistant_delta", { text: "Partial reply before stop" }),
    event(4, "turn_completed", { status: "interrupted", data: { turn: { id: "t3" } } }),
  ], "inline", "interrupted");
  const stoppedAssistant = stoppedTimeline.find((row) => row.kind === "assistant");
  assert.equal(stoppedAssistant?.interrupted, true);

  const completedBeforeRestart = buildTimeline([
    event(1, "user_message", { text: "Done before restart" }),
    event(2, "turn_started", { data: { turn: { id: "t4" } } }),
    event(3, "assistant_delta", { text: "All done." }),
    event(4, "notice", {
      text: "Completed before restart",
      data: { interruption: "daemonRestart", previousTurnOutcome: "completed", turnId: "t4" },
    }),
  ], "inline", "waiting_input");
  assert.equal(completedBeforeRestart.find((row) => row.kind === "assistant")?.interrupted, undefined);
});
