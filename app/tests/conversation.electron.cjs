const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { app, BrowserWindow } = require("electron");

const profile = mkdtempSync(join(tmpdir(), "agenta-conversation-test-"));
app.setPath("userData", profile);

function installFixture() {
  const at = "2026-12-04T08:00:00Z";
  const project = {
    id: "project", todoId: "todo", workspaceId: "repo", groupId: "team", agentId: "member",
    title: "Project transcript", runtime: "codex", model: "fixture-model", effort: "medium", status: "waiting_input", worktreePath: "/fixture/worktree",
    branch: "agenta/project", createdAt: at, updatedAt: at, eventCount: 3, unread: false,
  };
  const other = { ...project, id: "other", title: "Other transcript", todoId: null, status: "interrupted" };
  const workspace = { id: "repo", kind: "repo", name: "Fixture repository", path: "/fixture/repo" };
  const snapshot = {
    settings: { onboarded: true, defaultAgentId: "outsider", defaultGroupId: "team" },
    agents: [
      { id: "member", name: "Team agent", runtime: "codex", model: "fixture-model", effort: "medium" },
      { id: "outsider", name: "Outside agent", runtime: "fake", model: "fake-smart", effort: "medium" },
    ],
    groups: [{ id: "team", leadAgentId: "member", allowedWorkspaceIds: ["repo"] }],
    memberships: [], workspaces: [workspace], inbox: [], routines: [], memories: [], runtimes: [],
    machines: [], sources: [], todos: [{ id: "todo", status: "in_progress", title: "Original Todo", updatedAt: at }],
    sessions: [project, other], pendingActions: [], appVersion: "test", home: "/fixture",
  };
  const report = {
    source: "workspace", path: "report.md", title: "Fixture report", updatedAt: at, format: "markdown",
    sizeBytes: 42,
  };
  const events = {
    project: [
      { kind: "user_message", text: "First project prompt", data: { checkpointTurnId: "checkpoint" } },
      { kind: "tool_started", tool: "bash", title: "Run fixture", data: { itemId: "tool" } },
      { kind: "tool_completed", tool: "bash", text: "BEGIN" + "x".repeat(1600) + "MIDDLE" + "y".repeat(1600) + "END",
        data: { itemId: "tool" }, status: "completed" },
      { kind: "assistant_message", text: "Finished project response", data: { turnId: "completed-turn" } },
    ].map((event, index) => ({ ...event, id: `event-${index}`, sessionId: "project", seq: index + 1, createdAt: at })),
    other: [{ id: "other-first", sessionId: "other", seq: 1, kind: "user_message", text: "Other prompt", createdAt: at }],
  };
  project.eventCount = events.project.length;
  const sources = { git: true, baseBranch: "main", branches: ["main", "obsolete"], commits: [], turns: [] };
  const diff = {
    diff: "diff --git a/report.md b/report.md\n--- a/report.md\n+++ b/report.md\n@@ -0,0 +1 @@\n+Report diff",
    stat: "report.md | 1 +",
  };
  const fixture = window.fixture = {
    calls: [], delayed: {}, hold: {}, fail: {}, opens: [], inspections: {}, sources, lastSequence: events.project.length,
    queue: { messages: [], paused: false, sendingId: null, error: null },
    fileFailure: false, clipboard: "", clipboardBlocked: false,
  };
  Object.defineProperty(navigator, "clipboard", { value: {
    async writeText(text) {
      if (fixture.clipboardBlocked) throw new Error("Clipboard unavailable");
      fixture.clipboard = text;
    },
  } });
  window.agenta = {
    async listSessionFiles(sessionId, directory) {
      fixture.calls.push({ method: "listSessionFiles", params: { sessionId, directory } });
      if (directory && fixture.fileFailure) {
        fixture.fileFailure = false;
        throw new Error("Folder unavailable");
      }
      return directory ? [{ name: "report.md", directory: false }] : [{ name: "nested", directory: true }];
    },
    async openSessionFile(sessionId, path) {
      fixture.opens.push({ sessionId, path });
      if (path !== "report.md") throw new Error("Outside session");
    },
    getPathForFile: (file) => file.name,
    inspectLocalPath: (path) => new Promise((resolve) => { fixture.inspections[path] = resolve; }),
  };

  window.WebSocket = class {
    static CONNECTING = 0;
    static OPEN = 1;
    readyState = 0;
    constructor() {
      const emit = (event) => this.onmessage?.({ data: JSON.stringify(event) });
      fixture.update = (change) => {
        Object.assign(project, change, { updatedAt: new Date(Date.parse(at) + ++fixture.lastSequence * 1000).toISOString() });
        emit({ type: "sessionUpserted", session: project });
      };
      fixture.event = (kind, data) => {
        const seq = ++fixture.lastSequence;
        const event = { kind, data, sessionId: project.id, id: `event-${seq}`, seq, createdAt: at };
        events.project.push(event);
        emit({ type: "sessionEvent", event });
      };
      queueMicrotask(() => { this.readyState = 1; this.onopen?.(); });
    }
    close() { this.readyState = 3; }
    send(message) {
      const { id, method, params } = JSON.parse(message);
      const emit = (payload) => this.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", id, ...payload }) });
      fixture.calls.push({ method, params });
      if (fixture.fail[method]) {
        fixture.fail[method] -= 1;
        emit({ error: { message: "Fixture request failed" } });
        return;
      }
      const respond = (result) => {
        if (fixture.hold[method]) {
          fixture.hold[method] = false;
          fixture.delayed[method] = () => { delete fixture.delayed[method]; emit({ result }); };
        } else emit({ result });
      };
      switch (method) {
        case "app.bootstrap": return respond(snapshot);
        case "session.events": return respond({
          session: snapshot.sessions.find(({ id }) => id === params.sessionId),
          events: events[params.sessionId].filter(({ seq }) => seq > (params.afterSeq ?? 0)),
        });
        case "session.queue": return respond(fixture.queue);
        case "session.changeSources": return respond(sources);
        case "session.changes": return respond(params.source.kind === "uncommitted" ? { diff: "", stat: "" } : diff);
        case "session.artifacts": return respond([report]);
        case "session.artifactPreview": return respond({ content: "Report contents", truncated: false });
        case "conversation.searchFiles": return respond([]);
        case "runtime.codexCommands": return respond([]);
        case "session.getApprovalReviewer": return respond("user");
        case "session.contextExcerpt": return respond({ title: "Other transcript", messages: [] });
        case "session.queueAdd":
        case "session.send":
        case "session.steer":
        case "session.approve":
        case "session.interrupt": return respond({ ok: true });
        case "session.fork": return respond({ ...project, id: "child" });
        case "session.rewind": return respond({ session: project, text: "Restored earlier prompt", attachments: [] });
        case "session.create": return respond({ ...project, id: "created", todoId: null });
        default: return emit({ error: { message: "Unexpected fixture RPC: " + method } });
      }
    }
  };
}

async function run() {
  app.dock?.hide();
  const { build } = await import("vite");
  const root = resolve(__dirname, "..");
  const outDir = join(profile, "renderer");
  await build({
    root, logLevel: "error", build: { outDir },
    plugins: [{
      name: "conversation-fixture",
      transformIndexHtml: {
        order: "pre",
        handler: (html) => html.replace("/src/main.tsx", "/tests/conversation.fixture.tsx"),
      },
    }],
  });
  const preload = join(profile, "fixture.cjs");
  writeFileSync(preload, `(${installFixture})()`);
  const win = new BrowserWindow({ show: false, width: 1200, height: 780,
    webPreferences: { preload, contextIsolation: false, backgroundThrottling: false } });
  win.webContents.session.webRequest.onBeforeRequest(({ url }, respond) => {
    respond({ cancel: /^(https?|wss?):/.test(url) });
  });
  const errors = [];
  win.webContents.on("console-message", ({ level, message }) => {
    if (level === "error") errors.push(message);
  });

  try {
    await win.loadFile(join(outDir, "index.html"), { query: { port: "1" } });
    const page = (fn, ...args) => win.webContents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`);
    const field = 'textarea[aria-label="发送消息"]';
    async function until(fn, ...args) {
      for (let attempt = 0; attempt < 120; attempt++) {
        if (await page(fn, ...args)) return;
        await delay(15);
      }
      assert.fail(`Expected ${fn} ${JSON.stringify(args)}\n` +
        [await page(() => document.body.innerText), ...errors].join("\n"));
    }
    const click = (selector, label) => until((selector, label) => {
      const button = [...document.querySelectorAll(selector)].find((entry) =>
        entry.getClientRects().length && getComputedStyle(entry).visibility === "visible" &&
        !entry.matches(":disabled") && (label == null || entry.textContent.trim() === label));
      if (!button) return false;
      button.click();
      return true;
    }, selector, label);
    const shows = (selector, text) => until((selector, text) =>
      document.querySelector(selector)?.innerText.includes(text), selector, text);
    const value = (selector, text) => until((selector, text) => document.querySelector(selector)?.value === text, selector, text);
    const fill = (selector, text) => page((selector, text) => {
      const input = document.querySelector(selector);
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value").set.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }, selector, text);
    const openTools = () => click(".conversation-overview-trigger");
    const log = (id) => process.stdout.write(`${id} passed\n`);
    const lastCall = (method) => page((name) => window.fixture.calls.findLast((call) => call.method === name)?.params, method);
    const count = (method) => page((name) => window.fixture.calls.filter((call) => call.method === name).length, method);
    const waitCall = (method) => until((name) => Boolean(window.fixture.delayed[name]), method);
    const release = (method) => page((name) => window.fixture.delayed[name](), method);
    const attemptRewind = () => page(() => {
      const names = ["编辑消息，保留当前文件", "同时恢复到当时的文件"];
      const controls = [...document.querySelectorAll(".conversation-rewind-dialog button")];
      return Object.fromEntries(names.map((name) => {
        const button = controls.find((control) => control.textContent.trim() === name);
        button?.click();
        return [name, button?.disabled ?? "missing"];
      }));
    });

    await shows(".transcript-rows", "First project prompt");
    await click(".detail-header button", "返回原 Todo");
    await shows("#navigation", "todo:todo:project");
    await openTools();
    assert.equal(await page(() => [...document.querySelectorAll(".conversation-overview-options button")]
      .some((button) => button.textContent === "从对话创建 Todo")), false);
    await click(".conversation-overview-trigger");
    log("CONV-01");

    await openTools();
    await click(".conversation-overview-actions button", "变更");
    await shows(".diff-file", "Report diff");
    assert.deepEqual(await lastCall("session.changes"), { sessionId: "project", source: { kind: "base", branch: "main" } });
    log("CONV-02");

    await page(() => { window.fixture.hold["session.changes"] = true; });
    await click(".conversation-changes-controls button", "刷新");
    await waitCall("session.changes");
    await shows(".conversation-changes-message", "读取变更…");
    assert.equal(await page(() => Boolean(document.querySelector(".diff-review-line-number"))), false);
    await release("session.changes");
    await shows(".diff-file", "Report diff");
    log("CONV-03");

    const selectSource = (source) => page((source) => {
      const select = document.querySelector(".conversation-changes-controls select");
      select.value = source;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    }, source);
    await selectSource("base:obsolete");
    await value(".conversation-changes-controls select", "base:obsolete");
    await page(() => { window.fixture.sources.branches = ["main"]; });
    await click(".conversation-changes-controls button", "刷新");
    await value(".conversation-changes-controls select", "base:main");
    log("CONV-04");

    await click(".diff-review-line-number");
    await fill(".diff-review-feedback textarea", "Clarify the result");
    await click(".diff-review-feedback button[type=submit]");
    await click(".conversation-context-source", "代码反馈report.md:1");
    assert.deepEqual(await page(() => window.fixture.opens.at(-1)), { sessionId: "project", path: "report.md" });
    await click(".conversation-context-remove");
    log("CONV-05");

    await openTools();
    await click(".conversation-overview-actions button", "执行记录");
    await shows(".transcript-tool-output", "BEGIN");
    assert.equal(await page(() => document.querySelector(".transcript-tool-output").textContent.includes("MIDDLE")), false);
    await click(".tool-event button", "查看完整输出");
    await shows(".transcript-tool-output", "MIDDLE");
    await shows(".transcript-tool-output", "END");
    assert.equal(await page(() => document.querySelector(".transcript-tool-output").tabIndex), 0);
    log("CONV-06");

    await page(() => { window.fixture.fail["session.artifactPreview"] = 1; });
    await openTools();
    await click(".conversation-overview-recent button", "Fixture report");
    await shows(".conversation-artifact-content", "无法预览产物");
    await click(".conversation-artifact-content button", "重试");
    await shows(".conversation-artifact-content", "Report contents");
    assert.equal(await count("session.artifactPreview"), 2);
    log("CONV-07");

    await click("nav button", "Find prompt");
    await until(() => document.activeElement?.getAttribute("data-message-seq") === "1" &&
      !document.querySelector(".conversation-workspace").hasAttribute("data-reading"));
    log("CONV-08");

    await page(() => { window.fixture.fileFailure = true; });
    await openTools();
    await click(".conversation-overview-actions button", "文件");
    await click(".conversation-file-row", "nested›");
    await shows(".conversation-file-message", "无法读取文件夹");
    await click(".conversation-file-list button", "重试");
    await click(".conversation-file-row", "report.md");
    assert.deepEqual(await lastCall("listSessionFiles"), { sessionId: "project", directory: "nested" });
    log("CONV-09");

    await click(".modal button[aria-label=关闭]");
    await fill(field, "keep me");
    await click('[aria-label="暂存草稿"]');
    await fill(field, "current draft");
    await click('[aria-label="编辑消息"]');
    await shows(".conversation-rewind-dialog", "请先腾出草稿或暂存位置");
    assert.deepEqual(await attemptRewind(), {
      "编辑消息，保留当前文件": true,
      "同时恢复到当时的文件": true,
    });
    assert.equal(await count("session.rewind"), 0);
    await click(".conversation-rewind-dialog button", "取消");
    await value(field, "current draft");
    await shows(".composer-stash-preview", "keep me");
    await click(".composer-stash-actions button", "清空");
    await click('[aria-label="编辑消息"]');
    await click(".conversation-rewind-dialog button", "编辑消息，保留当前文件");
    await value(field, "Restored earlier prompt");
    await shows(".composer-stash-preview", "current draft");
    log("CONV-10");

    await click(".composer-stash-actions button", "清空");
    await click('[aria-label="编辑消息"]');
    const beforeRewind = await count("session.rewind");
    await page(() => window.fixture.update({ status: "running", turnId: "active" }));
    await shows(".conversation-rewind-dialog", "当前无法编辑这条历史消息");
    assert.deepEqual(await attemptRewind(), {
      "编辑消息，保留当前文件": true,
      "同时恢复到当时的文件": true,
    });
    assert.equal(await count("session.rewind"), beforeRewind);
    await click(".conversation-rewind-dialog button", "取消");
    log("CONV-11");

    await click("nav button", "Seed reference");
    await shows(".conversation-context-strip", "Other transcript");
    await page(() => { window.fixture.hold["session.contextExcerpt"] = true; });
    await click(".composer-steer");
    await waitCall("session.contextExcerpt");
    await page(() => window.fixture.update({ status: "running", turnId: "next" }));
    await release("session.contextExcerpt");
    await shows(".composer-attachment-error", "当前回合已变更");
    await value(field, "Restored earlier prompt");
    assert.equal(await count("session.steer"), 0);
    assert.equal(await count("session.send"), 0);
    log("CONV-12");

    await page(() => window.fixture.update({ status: "waiting_input", turnId: null }));
    await until(() => !document.querySelector(".composer-steer") && !document.querySelector(".composer-send-actions .send-button").disabled);
    await page(() => { window.fixture.hold["session.contextExcerpt"] = true; });
    await click(".composer-send-actions .send-button");
    await waitCall("session.contextExcerpt");
    await page(() => window.fixture.update({ status: "running", turnId: "during-send" }));
    await release("session.contextExcerpt");
    await value(field, "");
    assert.match((await lastCall("session.queueAdd")).text, /Restored earlier prompt/);
    assert.equal(await count("session.send"), 0);
    log("CONV-13");

    await page(() => window.fixture.event("question_requested", {
      requestId: "question", turnId: "during-send",
      questions: [{ id: "q", header: "Confirm", question: "Which input?", allowCustom: true,
        secret: true, options: [{ label: "Default" }] }],
    }));
    await click(".conversation-interaction-option", "使用自定义答案");
    await until(() => document.activeElement?.matches(".conversation-interaction-custom[type=password]"));
    log("CONV-14");

    await click(".conversation-interaction-actions button", "停止当前回合");
    await shows(".conversation-interaction-actions [role=status]", "正在停止…");
    assert.equal(await page(() => [...document.querySelectorAll(".conversation-interaction-actions button")]
      .every((button) => button.disabled)), true);
    assert.equal(await count("session.interrupt"), 1);
    log("CONV-15");

    await page(() => {
      window.fixture.update({ status: "waiting_approval", turnId: "approval-turn", pendingApproval: {
        id: "approval", title: "Confirm fixture command", detail: "Fixture permission",
        options: [{ id: "approve", label: "Approve fixture", tone: "primary" }],
      } });
      window.fixture.fail["session.approve"] = 1;
    });
    await click(".approval-actions button", "Approve fixture");
    await shows(".approval-actions [role=alert]", "无法提交审批决定");
    await click(".approval-actions button", "Approve fixture");
    await shows(".approval-actions [role=status]", "等待运行时确认");
    assert.equal(await page(() => document.querySelector(".approval-actions button").disabled), true);
    assert.equal(await count("session.approve"), 2);
    log("CONV-16");

    await page(() => window.fixture.update({ status: "waiting_input", pendingApproval: null, turnId: null }));
    await page(() => {
      for (const name of ["first.txt", "second.txt"]) {
        const dataTransfer = new DataTransfer();
        dataTransfer.items.add(new File([name], name));
        document.querySelector(".todo-composer").dispatchEvent(new DragEvent("drop", {
          bubbles: true, cancelable: true, dataTransfer,
        }));
      }
    });
    await until(() => Object.keys(window.fixture.inspections).length === 2);
    await page(() => window.fixture.inspections["second.txt"](null));
    await shows(".todo-composer", "second.txt");
    await page(() => window.fixture.inspections["first.txt"](null));
    await shows(".todo-composer", "first.txt");
    await shows(".todo-composer", "second.txt");
    log("CONV-17");

    await click("nav button", "draft");
    await click(".composer-agent-trigger");
    assert.equal(await page(() => document.body.innerText.includes("Outside agent")), false);
    await page(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    await fill(field, "Start scoped conversation");
    await click(".composer-send-actions .send-button");
    await shows("#navigation", "started:created");
    assert.equal((await lastCall("session.create")).agentId, "member");
    assert.equal((await lastCall("session.create")).workspaceId, "repo");
    log("CONV-18");
  } finally {
    win.destroy();
  }
}

app.whenReady().then(run).then(() => {
  rmSync(profile, { recursive: true, force: true });
  app.exit(0);
}).catch((error) => {
  console.error(error);
  rmSync(profile, { recursive: true, force: true });
  app.exit(1);
});
