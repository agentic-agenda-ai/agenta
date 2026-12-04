const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { app, BrowserWindow } = require("electron");

const profile = mkdtempSync(join(tmpdir(), "agenta-todo-detail-test-"));
app.setPath("userData", profile);

function installFixture() {
  const at = "2026-12-04T08:00:00Z";
  const todo = (id, title, status) => ({
    id, title, status, description: "Fixture description", doneWhen: "Verify the checks",
    priority: "medium", quadrant: "not_urgent_important", progress: 0, temporaryWorkspace: true,
    tags: [], workspaceIds: [], plan: [], pullRequests: [], createdAt: at, updatedAt: at,
  });
  const session = (id, todoId, title, status) => ({
    id, todoId, title, status, runtime: "fake", model: "fake-smart", effort: "medium",
    createdAt: at, updatedAt: at, unread: false, eventCount: 1, defaultApprovalReviewer: "user",
  });
  const reviewTodo = todo("review", "Review fixture", "needs_me");
  const archived = todo("archive", "Archived fixture", "archived");
  archived.doneWhen = "";
  const completed = todo("completed", "Completed fixture", "done");
  const followupTodo = todo("today", "Today follow-up fixture", "in_progress");
  followupTodo.source = {
    kind: "lark", label: "Private Feishu fixture",
    url: "https://applink.feishu.cn/client/message/open?message_id=om_fixture#access%5Ftoken=fixture-hidden",
  };
  const lead = todo("lead", "Delegation fixture", "in_progress");
  const members = [
    ["no-session", "No session yet"],
    ["running", "DSH review", "running"],
    ["approval", "Runtime approval", "waiting_approval"],
    ["failed", "Failed review", "failed"],
    ["interrupted", "Interrupted review", "interrupted"],
    ["review-ready", "Submitted review", "waiting_input"],
    ["accepted", "Accepted review", "waiting_input", "done"],
  ];
  const childTodos = members.map(([id, title, , status]) => ({
    ...todo(id, title, status ?? "in_progress"), parentId: lead.id,
  }));
  const childSessions = members.flatMap(([id, title, status]) =>
    status ? [session(`session-${id}`, id, `${title} transcript`, status)] : []);
  const running = childSessions.find((entry) => entry.id === "session-running");
  running.runtime = "dsh";
  childSessions.push(
    { ...session("older-running", "running", "Older session", "failed"), createdAt: "2026-12-04T07:00:00Z" },
    { ...session("archived-running", "running", "Archived session", "archived"), createdAt: "2026-12-04T09:00:00Z" },
  );
  const origin = session("origin", "review", "Submitting conversation", "archived");
  origin.agentId = "executor";
  origin.worktreePath = "/fixture/private-review-worktree";
  reviewTodo.assigneeAgentId = "default-agent";
  reviewTodo.groupId = "engineering";
  reviewTodo.progressReport = {
    percent: 80, summary: "Checks passed", agentId: origin.agentId, sessionId: origin.id, reportedAt: at,
  };
  reviewTodo.source = {
    kind: "lark", label: "Feishu fixture", url: "https://applink.feishu.cn/client/message/open?message_id=om_fixture",
  };
  reviewTodo.pullRequests = [
    { repo: "example/repo", number: 42, state: "open", review: "none", url: "https://github.com/example/repo/pull/42#discussion_r123" },
    { repo: "example/repo", number: 43, state: "open", review: "none", url: "file:///fixture/private-pr" },
    { repo: "example/repo", number: 44, state: "open", review: "none", url: "https://github.com/example/repo/pull/44?access_token=fixture-secret" },
    { repo: "example/repo", number: 45, state: "open", review: "none", url: "https://fixture:private@github.com/example/repo/pull/45" },
    { repo: "example/repo", number: 46, state: "open", review: "none", url: "https://github.com/example/repo/pull/46#access_token=fixture-secret" },
    { repo: "example/repo", number: 47, state: "open", review: "none", url: "https://@github.com/example/repo/pull/47" },
  ];
  const archivedSession = session("archived-session", "archive", "Archived Todo transcript", "waiting_input");
  archivedSession.worktreePath = "/fixture/worktree";
  const submission = {
    id: "submission", todoId: reviewTodo.id, sessionId: origin.id, title: "Review the result",
    detail: "Delivered the test evidence", action: { kind: "todoComplete" }, status: "pending", createdAt: at,
  };
  const childSubmission = { ...submission, id: "child-submission", todoId: "review-ready",
    sessionId: "session-review-ready" };
  const scheduledAt = new Date().toISOString();
  const routine = {
    id: "followup", todoId: followupTodo.id, title: "Check fixture", prompt: "Keep the result",
    timezone: "UTC", cadence: "once", firstRunAt: scheduledAt, nextRunAt: scheduledAt, enabled: true,
    createdAt: at, updatedAt: at,
  };
  const snapshot = {
    settings: { onboarded: true, theme: "dark", inputCommands: [] },
    agents: [
      { id: origin.agentId, name: "Actual executor", runtime: "fake" },
      { id: reviewTodo.assigneeAgentId, name: "Default executor", runtime: "fake" },
    ],
    groups: [{ id: reviewTodo.groupId, name: "Engineering", emoji: "⚙️" }],
    memberships: [], workspaces: [], inbox: [], routines: [routine], memories: [], runtimes: [], machines: [], sources: [],
    todos: [reviewTodo, archived, completed, followupTodo, lead, ...childTodos],
    sessions: [origin, archivedSession, ...childSessions], pendingActions: [submission, childSubmission],
    appVersion: "test", home: "/fixture",
  };
  const fixture = { calls: [], error: "", clipboard: "", clipboardBlocked: false, scheduledAt };
  window.todoDetailFixture = fixture;
  Object.defineProperty(navigator, "clipboard", { value: {
    async writeText(text) {
      if (fixture.clipboardBlocked) throw new Error("Clipboard unavailable");
      fixture.clipboard = text;
    },
  } });

  // Exercise the app's normal RPC client without connecting to a daemon.
  window.WebSocket = class {
    static CONNECTING = 0;
    static OPEN = 1;
    readyState = 0;

    constructor() {
      fixture.interruptDsh = () => {
        Object.assign(running, { status: "interrupted", updatedAt: "2026-12-04T09:00:00Z" });
        this.onmessage?.({ data: JSON.stringify({ type: "sessionUpserted", session: running }) });
      };
      queueMicrotask(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        this.onopen?.();
      });
    }

    close() { this.readyState = 3; }

    send(message) {
      const { id, method, params } = JSON.parse(message);
      const emit = (value) => this.onmessage?.({ data: JSON.stringify(value) });
      const reply = (result) => emit({ jsonrpc: "2.0", id, result });
      const fail = (message) => emit({ jsonrpc: "2.0", id, error: { message } });
      fixture.calls.push({ method, params });
      switch (method) {
        case "app.bootstrap": return reply(snapshot);
        case "delivery.due": return reply([]);
        case "approval.listForTodo": return reply(params.todoId === reviewTodo.id ? [submission] : []);
        case "background.inspect": return reply({ todoId: params.todoId, paused: false, runs: [] });
        case "session.changeSources": return reply({ git: true, baseBranch: "main", branches: ["main", "agenta/other"], commits: [], turns: [] });
        case "session.changes": return reply({ diff: params.source.kind === "base" ? "diff --git a/receipt.txt b/receipt.txt\n--- a/receipt.txt\n+++ b/receipt.txt\n@@ -0,0 +1 @@\n+Accepted receipt" : "", stat: params.source.kind === "base" ? "receipt.txt | 1 +" : "" });
        case "session.diff": return reply({ sessionId: archivedSession.id, path: archivedSession.worktreePath,
          branch: "agenta/fixture", baseBranch: "main", remote: "git@github.com:example/repo.git",
          github: true, ghAvailable: false, clean: true, hasChanges: true, aheadCommits: 1 });
        case "session.finish": return reply({ mode: "merge", merged: true, pushed: false, message: "已合并到 main" });
        case "session.queue": return reply({ messages: [], sendingId: null, paused: false, error: null });
        case "session.events": {
          const session = snapshot.sessions.find((entry) => entry.id === params.sessionId);
          return reply({ session, events: [{
            id: session.id, sessionId: session.id, seq: 1, kind: "assistant_message",
            text: session.title, createdAt: at, data: null,
          }] });
        }
        case "approval.resolve":
          if (fixture.error) {
            const message = fixture.error;
            fixture.error = "";
            return fail(message);
          }
          submission.status = "rejected";
          submission.result = params.feedback;
          submission.resolvedAt = "2026-12-04T09:00:00Z";
          reviewTodo.status = "in_progress";
          reviewTodo.updatedAt = submission.resolvedAt;
          emit({ type: "todoUpserted", todo: reviewTodo });
          emit({ type: "pendingActionUpserted", action: submission });
          return reply(submission);
        case "todo.complete":
          archived.status = "ready";
          archived.updatedAt = "2026-12-04T09:00:00Z";
          emit({ type: "todoUpserted", todo: archived });
          return reply(archived);
        case "routine.setEnabled":
          routine.enabled = params.enabled;
          routine.nextRunAt = params.enabled ? scheduledAt : null;
          routine.updatedAt = new Date().toISOString();
          emit({ type: "routineUpserted", routine });
          return reply(routine);
        default: return fail("Unexpected fixture RPC " + method);
      }
    }
  };
}

async function run() {
  app.dock?.hide();
  const { build } = await import("vite");
  const outDir = join(profile, "renderer");
  const root = resolve(__dirname, "..");
  await build({ root, configFile: join(root, "vite.config.ts"), build: { outDir }, logLevel: "error" });
  const preload = join(profile, "fixture.cjs");
  writeFileSync(preload, `(${installFixture})()`);
  const window = new BrowserWindow({ show: false, width: 1200, height: 780,
    webPreferences: { preload, contextIsolation: false, backgroundThrottling: false } });
  window.webContents.session.webRequest.onBeforeRequest(({ url }, respond) => {
    respond({ cancel: /^(https?|wss?):/.test(url) });
  });
  const errors = [];
  window.webContents.on("console-message", ({ level, message }) => {
    if (level === "error") errors.push(message);
  });
  try {
    await window.loadFile(join(outDir, "index.html"), { query: { port: "1" } });
    const page = (fn, ...args) => window.webContents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`);
    async function until(fn, ...args) {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (await page(fn, ...args)) return;
        await delay(20);
      }
      assert.fail(`Could not find expected renderer state ${JSON.stringify(args)}\n` +
        [await page(() => document.body.innerText), ...errors].join("\n"));
    }
    const click = (selector, label) => until((selector, label) => {
      const button = Array.from(document.querySelectorAll(selector)).find((entry) =>
        entry.getClientRects().length && !entry.matches(":disabled") && entry.textContent.includes(label));
      if (!button) return false;
      button.click();
      return true;
    }, selector, label);
    const shows = (selector, label) => until((selector, label) =>
      document.querySelector(selector)?.innerText.includes(label), selector, label);
    const tab = (label) => click(".todo-detail-nav .tab", label);
    const action = "#todo-action-submission";
    const field = "#feedback-submission";
    const feedback = "Include the check output.";

    await click(".todo-row", "Review fixture");
    await shows(".todo-detail-nav [aria-pressed=true]", "概览");
    await shows(action, "Verify the checks");
    await click(".todo-heading-actions button", "复制交接摘要");
    await shows(".toast.success", "已复制交接摘要");
    const copied = await page(() => window.todoDetailFixture.clipboard);
    assert.equal(copied, [
      "# Review fixture",
      "- **状态** — 需要我\n- **负责人** — Actual executor\n- **小组** — Engineering",
      "## 最近进展\n\n80% · Checks passed",
      "## 下一步\n\n待验收\n\nReview the result",
      "## 完成标准\n\nVerify the checks",
      "## 外部链接\n\n- [飞书](<https://applink.feishu.cn/client/message/open?message_id=om_fixture>)\n" +
        "- [PR #42](<https://github.com/example/repo/pull/42#discussion_r123>)",
    ].join("\n\n"));
    await until(() => [...document.querySelectorAll(".todo-workflow-actions button")]
      .some((button) => button.textContent === "标记完成" && button.disabled));
    await click(`${action} button`, "退回修改");
    await page((selector, feedback) => {
      const input = document.querySelector(selector);
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(input, feedback);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }, field, feedback);
    await click(`${action} button`, "查看提交会话");
    await shows(".todo-workflow-body", "Submitting conversation");
    await click(".todo-history-banner button", "返回审批与验收");
    await until((selector, feedback) => document.querySelector(selector)?.value === feedback, field, feedback);
    await page(() => { window.todoDetailFixture.error = "Decision unavailable"; });
    await click(`${action} button`, "退回给 Agent");
    await shows(`${action} [role=alert]`, "Decision unavailable");
    await until((selector, feedback) => document.querySelector(selector)?.value === feedback, field, feedback);
    await click(`${action} button`, "退回给 Agent");
    await until(() => {
      const history = document.querySelector("details.approval-history");
      if (!history) return false;
      if (!history.open) history.querySelector("summary").click();
      return history.open;
    });
    await shows(action, feedback);
    await click(".todo-heading-actions button", "复制交接摘要");
    await until(() => window.todoDetailFixture.clipboard.includes("进行中")
      && !window.todoDetailFixture.clipboard.includes("待验收"));

    await click(".side-item", "已归档 Todo");
    await click(".todo-row", "Archived fixture");
    await shows("#todo-restore-hint", "恢复后进入待开始");
    await click(".todo-heading-actions button", "复制交接摘要");
    const archivedCopy = "# Archived fixture\n\n- **状态** — 已归档";
    await until((expected) => window.todoDetailFixture.clipboard === expected, archivedCopy);
    await page(() => { window.todoDetailFixture.clipboardBlocked = true; });
    await click(".todo-heading-actions button", "复制交接摘要");
    await until(() => [...document.querySelectorAll(".toast.error")].some((notice) => notice.textContent.includes("复制失败")));
    assert.equal(await page(() => window.todoDetailFixture.clipboard), archivedCopy);
    await tab("对话");
    await shows(".todo-workflow-body", "Archived Todo transcript");
    assert.equal(await page(() => Boolean(document.querySelector(".todo-detail-edit, .todo-new-session, .todo-session-body textarea"))), false);
    await click(".todo-heading-actions button", "恢复 Todo");
    await shows(".todo-detail-meta", "待开始");
    await tab("变更");
    await shows(".conversation-changes", "Accepted receipt");
    await page(() => {
      const select = document.querySelector(".conversation-changes-controls select");
      if (select.value !== "base:main" || [...select.options].some(o => o.value === "base:agenta/other")) throw Error("Unexpected branch choices");
      select.value = "uncommitted";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click(".conversation-changes-controls button", "刷新");
    await shows(".conversation-changes-message", "没有变更");
    await click(".conversation-changes-controls button", "本任务分支差异");
    await shows(".conversation-changes", "Accepted receipt");
    await click(".todo-workflow-actions button", "仅本地合并到 main");
    await click(".modal button", "确认合并");
    await until(() => window.todoDetailFixture.calls.some((call) => call.method === "session.finish"));
    assert.deepEqual(await page(() => window.todoDetailFixture.calls.find((call) => call.method === "session.finish").params),
      { sessionId: "archived-session", localOnly: true });
    await click(".modal button", "关闭");
    await page(() => { window.todoDetailFixture.clipboardBlocked = false; });
    await click(".side-item", "全部 Todo");
    await click(".todo-row", "Completed fixture");
    await click(".todo-heading-actions button", "复制交接摘要");
    await until(() => window.todoDetailFixture.clipboard ===
      "# Completed fixture\n\n- **状态** — 已完成\n\n## 完成标准\n\nVerify the checks");
    await click(".side-item", "今日");
    await click(".todo-row", "Today follow-up fixture");
    await tab("概览");
    await click(".todo-heading-actions button", "复制交接摘要");
    await until(() => window.todoDetailFixture.clipboard.startsWith("# Today follow-up fixture"));
    const { clipboard: followupCopy, scheduledAt } = await page(() => ({
      clipboard: window.todoDetailFixture.clipboard,
      scheduledAt: window.todoDetailFixture.scheduledAt,
    }));
    const followupTime = new Date(scheduledAt).toLocaleString("zh-CN", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });
    assert.equal(followupCopy, [
      "# Today follow-up fixture",
      "- **状态** — 进行中",
      `## 下一步\n\n下次跟进 · ${followupTime}`,
      "## 完成标准\n\nVerify the checks",
    ].join("\n\n"));
    await tab("定时跟进");
    await click(".detail-pane summary", "Check fixture");
    await click(".detail-pane details[open] button", "暂停任务");
    await shows(".list-pane", "今天没有安排、到期或跟进事项");
    await shows(".detail-pane h1", "Today follow-up fixture");
    await shows(".detail-pane details[open]", "Keep the result");

    await click(".side-item", "全部");
    await click(".todo-row", "Delegation fixture");
    await tab("概览");
    await shows(".todo-delegations", "1/7 已完成");
    const delegation = (title, ...labels) => until((title, labels) =>
      [...document.querySelectorAll(".delegation-row")].some((row) =>
        row.querySelector(".delegation-title")?.textContent === title &&
        labels.every((label) => row.innerText.includes(label))), title, labels);
    await delegation("No session yet", "暂无可用会话");
    await delegation("DSH review", "进行中", "会话 · 运行中");
    await delegation("Runtime approval", "会话 · 等你批准");
    await delegation("Failed review", "会话 · 失败");
    await delegation("Interrupted review", "会话 · 已打断");
    await delegation("Submitted review", "会话 · 等你输入", "待验收");
    await delegation("Accepted review", "已完成", "会话 · 等你输入");
    await page(() => window.todoDetailFixture.interruptDsh());
    await delegation("DSH review", "会话 · 已打断");
    await click(".delegation-row", "DSH review");
    await shows(".detail-pane h1", "DSH review");
    const calls = await page(() => window.todoDetailFixture.calls);
    assert.deepEqual(calls.filter(({ method }) => method === "todo.complete"), [
      { method: "todo.complete", params: { id: "archive", done: false } },
    ]);
    assert.equal(calls.some(({ method }) => method === "session.create" || method === "session.send"), false);
    assert.deepEqual(errors, []);
    console.log("PASS: Todo handoff, detail workflows, and delegation session states");
  } finally {
    window.destroy();
  }
}

app.whenReady().then(run).then(() => exit(0), (error) => {
  console.error(error);
  exit(1);
});

function exit(code) {
  rmSync(profile, { recursive: true, force: true });
  app.exit(code);
}
