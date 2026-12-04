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
  const editable = todo("edit", "Editable fixture", "ready");
  editable.prerequisiteIds = ["missing"];
  editable.dueAt = "2026-12-07T12:34:00Z";
  editable.groupId = "engineering";
  editable.assigneeAgentId = "default-agent";
  editable.doneWhenRevision = "edit-v1";
  const prerequisite = todo("prerequisite", "Completed prerequisite", "done");
  const directDependent = { ...todo("direct", "Direct dependent", "ready"), prerequisiteIds: [editable.id] };
  const indirectDependent = { ...todo("indirect", "Indirect dependent", "ready"), prerequisiteIds: [directDependent.id] };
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
    ["question", "Question for owner"],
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
    { repo: "example/repo", number: 48, state: "open", review: "none", url: "https://github.com/example/repo/pull/49" },
  ];
  const archivedSession = session("archived-session", "archive", "Archived Todo transcript", "waiting_input");
  archivedSession.worktreePath = "/fixture/worktree";
  const backgroundSession = session("followup-origin", followupTodo.id, "Follow-up origin transcript", "waiting_input");
  reviewTodo.doneWhenRevision = "review-v2";
  const evidenceUrl = "https://github.com/example/repo/pull/42#discussion_r123";
  const submission = {
    id: "submission", todoId: reviewTodo.id, sessionId: origin.id, title: "Review the result",
    detail: "Delivered the test evidence",
    completionSnapshot: {
      doneWhen: reviewTodo.doneWhen, doneWhenRevision: "review-v1",
      branch: "agenta/fixture", pullRequests: [evidenceUrl, "file:///fixture/hidden-evidence"],
    },
    action: { kind: "todoComplete" }, status: "pending", createdAt: at,
  };
  const childSubmission = { ...submission, id: "child-submission", todoId: "review-ready",
    sessionId: "session-review-ready",
    completionSnapshot: { ...submission.completionSnapshot, doneWhenRevision: null },
  };
  const closedQuestion = {
    id: "closed-question", todoId: reviewTodo.id, title: "Expired question",
    detail: "Should this be shipped?", action: { kind: "askUser" }, status: "rejected", createdAt: at,
    result: "Todo 已完成，待批准动作已失效",
  };
  const waitingQuestion = {
    ...closedQuestion, id: "waiting-question", todoId: "question", status: "pending", result: null,
  };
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
    groups: [
      { id: reviewTodo.groupId, name: "Engineering", emoji: "⚙️", allowedWorkspaceIds: [] },
      { id: "ops", name: "Operations", emoji: "🔧", leadAgentId: "executor", allowedWorkspaceIds: [] },
    ],
    memberships: [], workspaces: [], inbox: [], routines: [routine], memories: [], runtimes: [], machines: [], sources: [],
    todos: [reviewTodo, editable, directDependent, indirectDependent, prerequisite, archived, completed, followupTodo, lead, ...childTodos],
    sessions: [origin, archivedSession, backgroundSession, ...childSessions],
    pendingActions: [submission, childSubmission, waitingQuestion],
    appVersion: "test", home: "/fixture",
  };
  const run = {
    key: "followup-run", source: "followup", status: "failed", reason: "Fixture failure",
    sessionId: backgroundSession.id, queuedAt: at, canRetry: true,
  };
  let paused = false;
  const fixture = {
    calls: [], error: "", editError: "", historyError: "History read unavailable",
    inspectError: "", backgroundError: "", confirm: false, confirmations: [], clipboard: "",
    clipboardBlocked: false, scheduledAt,
  };
  window.confirm = (message) => {
    fixture.confirmations.push(message);
    return fixture.confirm;
  };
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
      fixture.updateCriteria = () => {
        // Equal text with a new revision can result from a change and revert.
        editable.doneWhenRevision = "edit-v2";
        this.onmessage?.({ data: JSON.stringify({ type: "todoUpserted", todo: editable }) });
      };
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
        case "approval.listForTodo":
          if (params.todoId !== reviewTodo.id) return reply([]);
          if (fixture.historyError) {
            const message = fixture.historyError;
            fixture.historyError = "";
            return fail(message);
          }
          return reply([submission, closedQuestion]);
        case "background.inspect":
          if (fixture.inspectError) return fail(fixture.inspectError);
          return reply({ todoId: params.todoId, paused, runs: [run] });
        case "background.setPaused":
          if (fixture.backgroundError) {
            const message = fixture.backgroundError;
            fixture.backgroundError = "";
            return fail(message);
          }
          paused = params.paused;
          emit({ type: "backgroundChanged", todoId: params.todoId });
          return reply({ paused });
        case "memory.add": {
          const memory = { ...params, id: "new-memory", createdAt: at, updatedAt: at };
          snapshot.memories.push(memory);
          emit({ type: "memoryUpserted", memory });
          return reply(memory);
        }
        case "todo.update":
          if (fixture.editError) {
            const message = fixture.editError;
            fixture.editError = "";
            fixture.releaseEditError = () => fail(message);
            return;
          }
          if (params.id === completed.id && params.status === "archived") {
            completed.status = "archived";
            emit({ type: "todoUpserted", todo: completed });
            return reply(completed);
          }
          if (params.id !== editable.id) return fail("Unexpected Todo update");
          for (const key of ["title", "description", "doneWhen", "status", "groupId", "prerequisiteIds"]) {
            if (params[key] != null) editable[key] = params[key];
          }
          if (params.clearAssignee) editable.assigneeAgentId = null;
          emit({ type: "todoUpserted", todo: editable });
          return reply(editable);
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
          if (params.id === childSubmission.id && params.decision === "approve") {
            const child = childTodos.find(({ id }) => id === childSubmission.todoId);
            child.status = "done";
            child.completedAt = at;
            childSubmission.status = "approved";
            childSubmission.resolvedAt = at;
            emit({ type: "todoUpserted", todo: child });
            emit({ type: "pendingActionUpserted", action: childSubmission });
            return reply(childSubmission);
          }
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
        case "todo.complete": {
          const item = snapshot.todos.find(({ id }) => id === params.id);
          item.status = params.done ? "done" : "ready";
          item.completedAt = params.done ? at : null;
          item.updatedAt = "2026-12-04T09:00:00Z";
          emit({ type: "todoUpserted", todo: item });
          return reply(item);
        }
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
    const setField = (selector, value) => page((selector, value) => {
      const input = document.querySelector(selector);
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value").set.call(input, value);
      input.dispatchEvent(new Event(input instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
    }, selector, value);
    const fieldHas = (selector, value) => until((selector, value) =>
      document.querySelector(selector)?.value === value, selector, value);
    const disabled = (selector, label) => until((selector, label) =>
      [...document.querySelectorAll(selector)].some((entry) =>
        entry.matches(":disabled") && entry.textContent.includes(label)), selector, label);
    const action = "#todo-action-submission";
    const field = "#feedback-submission";
    const feedback = "Include the check output.";

    await click(".todo-row", "Review fixture");
    await shows(".todo-detail-nav [aria-pressed=true]", "概览");
    await shows(action, "Verify the checks");
    await shows(action, "完成标准已变更");
    await disabled(`${action} button`, "验收完成");
    // TASK-009, TASK-010: retry history in place and distinguish a closed question from an answer.
    await shows(".todo-approvals [role=alert]", "History read unavailable");
    await click(".todo-approvals button", "重试");
    await click("details.approval-history summary", "已处理的请求");
    await shows("#todo-action-closed-question .settings-row-meta", "已关闭");
    // TASK-011, TASK-012: valid review evidence opens directly; invalid or mismatched PR links stay inert.
    assert.deepEqual(await page((action) => [...document.querySelectorAll(`${action} .todo-review-evidence a`)]
      .map((link) => link.getAttribute("href")), action), ["https://github.com/example/repo/pull/42#discussion_r123"]);
    await shows(`${action} .todo-review-evidence`, "链接不可用");
    await until(() => document.querySelectorAll(".todo-pull-requests a").length === 1 &&
      document.querySelectorAll(".todo-pull-requests .pr-row").length === 7);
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

    await click(".side-item", "全部 Todo");
    await click(".todo-row", "Editable fixture");
    // TASK-006, TASK-007: show the local deadline including time and default to the Todo overview.
    await shows(".todo-detail-nav [aria-pressed=true]", "概览");
    const deadline = new Date("2026-12-07T12:34:00Z").toLocaleString("zh-CN", { dateStyle: "medium", timeStyle: "short" });
    await shows(".todo-detail-due", deadline);
    await click(".todo-detail-edit", "编辑");

    // TASK-001, TASK-002: reject blank titles and keep dirty drafts until explicitly discarded.
    await until(() => document.activeElement?.id === "edit-todo-title");
    await setField("#edit-todo-title", "   ");
    await shows("#edit-todo-title-error", "Todo 标题不能为空");
    await disabled(".modal-foot button", "保存");
    await click(".modal-foot button", "取消");
    await fieldHas("#edit-todo-title", "   ");
    await until(() => window.todoDetailFixture.confirmations.at(-1) === "放弃当前 Todo 草稿？");
    await page(() => { window.todoDetailFixture.confirm = true; });
    await click(".modal-foot button", "取消");
    await until(() => !document.querySelector(".modal") && document.activeElement?.matches(".todo-detail-edit"));

    await click(".todo-detail-edit", "编辑");
    await setField("#edit-todo-description", "Keep this edited description");
    // TASK-004: detect a criteria revision change even when the saved text is identical.
    await setField("#edit-todo-criteria", "My criteria draft");
    await page(() => window.todoDetailFixture.updateCriteria());
    await shows(".modal [role=alert]", "完成标准已更新");
    await disabled(".modal-foot button", "保存");
    await fieldHas("#edit-todo-criteria", "My criteria draft");
    await click(".modal button", "使用当前完成标准");
    await fieldHas("#edit-todo-criteria", "Verify the checks");
    await fieldHas("#edit-todo-description", "Keep this edited description");

    // TASK-005: block both direct and indirect dependency cycles while allowing a missing reference to be removed.
    await click(".modal button.multi-choice-add", "添加前置 Todo");
    await disabled(".modal .multi-choice-option", "Direct dependent");
    await disabled(".modal .multi-choice-option", "Indirect dependent");
    await click(".modal button.multi-choice-option", "Completed prerequisite");
    await click(".modal button.multi-choice-option", "missing");

    // TASK-008: cancelling incompatible group reassignment preserves both selections.
    const groupSelect = 'select[aria-labelledby="edit-todo-group-label"]';
    const assigneeSelect = 'select[aria-labelledby="edit-todo-assignee-label"]';
    await page(() => { window.todoDetailFixture.confirm = false; });
    await setField(groupSelect, "ops");
    await fieldHas(groupSelect, "engineering");
    await fieldHas(assigneeSelect, "default-agent");
    await page(() => { window.todoDetailFixture.confirm = true; });
    await setField(groupSelect, "ops");
    await fieldHas(assigneeSelect, "");

    // TASK-003: an update error remains in the editor, where a retry saves the same draft.
    await page(() => { window.todoDetailFixture.editError = "Update temporarily unavailable"; });
    await click(".modal-foot button", "保存");
    await disabled(".modal-foot button", "保存中…");
    await page(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      window.todoDetailFixture.releaseEditError();
    });
    await shows(".modal [role=alert]", "Update temporarily unavailable");
    await fieldHas("#edit-todo-description", "Keep this edited description");
    await click(".modal-foot button", "保存");
    await shows(".todo-overview-content", "Keep this edited description");
    await until(() => !document.querySelector(".modal"));
    const editAttempts = await page(() => window.todoDetailFixture.calls.filter(
      (entry) => entry.method === "todo.update" && entry.params.id === "edit",
    ));
    assert.equal(editAttempts.length, 2);
    assert.deepEqual(editAttempts[0], editAttempts[1]);
    assert.deepEqual(editAttempts[1].params.prerequisiteIds, ["prerequisite"]);
    assert.equal(editAttempts[1].params.doneWhen, null);
    assert.equal(editAttempts[1].params.groupId, "ops");
    assert.equal(editAttempts[1].params.clearAssignee, true);

    // TASK-014: a Unicode-scalar overflow preserves the note; exactly 2,000 is accepted whole.
    await tab("记忆");
    const memory = ".memory-composer textarea";
    const maxMemory = "📌".repeat(2000);
    await setField(memory, maxMemory + "!");
    await disabled(".memory-composer button", "记下");
    await shows("#todo-memory-length", "2000");
    await fieldHas(memory, maxMemory + "!");
    await setField(memory, maxMemory);
    await click(".memory-composer button", "记下");
    await shows(".memory-row", maxMemory);
    assert.deepEqual(await page(() => window.todoDetailFixture.calls.filter(({ method }) =>
      method === "memory.add").map(({ params }) => params.content)), [maxMemory]);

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
    await click(".todo-workflow-actions button", "重新打开");
    await shows(".todo-detail-meta", "待开始");
    await click(".todo-workflow-actions button", "标记完成");
    await shows(".todo-detail-meta", "已完成");
    await click(".todo-workflow-actions button", "归档");
    await click(".side-item", "已归档 Todo");
    await click(".todo-row", "Completed fixture");
    await shows(".todo-detail-meta", "已归档");
    await click(".todo-heading-actions button", "恢复 Todo");
    await shows(".todo-detail-meta", "待开始");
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
    // TASK-015, TASK-016, TASK-017: pause failures and stale snapshots are recoverable; origin is read-only with a return path.
    const background = ".todo-background-runs";
    await shows(background, "Fixture failure");
    await page(() => { window.todoDetailFixture.backgroundError = "Pause temporarily unavailable"; });
    await click(`${background} button`, "暂停后台运行");
    await shows(`${background} [role=alert]`, "Pause temporarily unavailable");
    await click(`${background} button`, "暂停后台运行");
    await shows(background, "后台已暂停");
    await page(() => { window.todoDetailFixture.inspectError = "Queue read unavailable"; });
    await click(`${background} button`, "刷新");
    await shows(`${background} [role=alert]`, "Queue read unavailable");
    await disabled(`${background} button`, "继续后台运行");
    await disabled(`${background} button`, "重试");
    await page(() => { window.todoDetailFixture.inspectError = ""; });
    await click(`${background} button`, "刷新");
    await click(`${background} button`, "继续后台运行");
    await click(`${background} button`, "打开原会话");
    await shows(".todo-session-body", "Follow-up origin transcript");
    assert.equal(await page(() => Boolean(document.querySelector(".todo-session-body textarea"))), false);
    await click(".todo-history-banner button", "返回后台运行");
    await until(() => document.activeElement?.id === "background-source-followup-run");
    await click(".detail-pane summary", "Check fixture");
    await click(".detail-pane details[open] button", "暂停任务");
    await shows(".list-pane", "今天没有安排、到期或跟进事项");
    await shows(".detail-pane h1", "Today follow-up fixture");
    await shows(".detail-pane details[open]", "Keep the result");

    await click(".side-item", "全部");
    await click(".todo-row", "Delegation fixture");
    await tab("概览");
    await shows(".todo-delegations", "1/8 已完成");
    const delegation = (title, ...labels) => until((title, labels) =>
      [...document.querySelectorAll(".delegation-row")].some((row) =>
        row.querySelector(".delegation-title")?.textContent === title &&
        labels.every((label) => row.innerText.includes(label))), title, labels);
    await delegation("No session yet", "暂无可用会话");
    // TASK-013: a delegated question is reported as waiting for an answer.
    await delegation("Question for owner", "待回答");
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
    await click(".side-item", "全部 Todo");
    await click(".todo-row", "Submitted review");
    await click("#todo-action-child-submission button", "验收完成");
    await shows(".todo-detail-meta", "已完成");
    await shows(".approval-history", "最近一次验收");
    const calls = await page(() => window.todoDetailFixture.calls);
    assert.deepEqual(calls.filter(({ method, params }) => method === "approval.resolve" &&
      params.id === "child-submission"), [
      { method: "approval.resolve", params: { id: "child-submission", decision: "approve" } },
    ]);
    assert.deepEqual(calls.filter(({ method }) => method === "todo.complete"), [
      { method: "todo.complete", params: { id: "archive", done: false } },
      { method: "todo.complete", params: { id: "completed", done: false } },
      { method: "todo.complete", params: { id: "completed", done: true } },
      { method: "todo.complete", params: { id: "completed", done: false } },
    ]);
    assert.equal(calls.some(({ method }) => method === "session.create" || method === "session.send"), false);
    assert.deepEqual(errors, []);
    console.log("PASS: TASK-001–017 and existing Todo handoff, review, archive, follow-up, and delegation flows");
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
