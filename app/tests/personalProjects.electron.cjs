const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { app, BrowserWindow } = require("electron");

const profile = mkdtempSync(join(tmpdir(), "agenta-personal-projects-"));
app.setPath("userData", profile);

function installFixture() {
  const at = "2026-12-04T08:00:00Z";
  const now = new Date();
  const dayAt = (offset) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset, 12).toISOString();
  const workspace = { id: "repo", name: "Agenta repo", path: "/fixture/agenta", kind: "repo", defaultGroupId: "maintenance" };
  const groups = [
    { id: "release", name: "开发小组", allowedWorkspaceIds: ["repo"] },
    { id: "maintenance", name: "巡检小组", allowedWorkspaceIds: ["repo"] },
  ];
  const projects = [{ id: "personal", name: "个人待办", isDefault: true, archived: false }];
  const todos = [{
    id: "attention-personal", projectId: "personal", title: "个人待处理事项", status: "needs_me",
    needsMeReason: "核对记录", description: "", doneWhen: "", priority: "medium", quadrant: "not_urgent_important",
    tags: [], workspaceIds: [], plan: [], pullRequests: [], createdAt: at, updatedAt: at, dueAt: dayAt(0),
  }];
  const space = { id: "team", name: "客户端团队", role: "owner" };
  const invitedSpace = { id: "12345678-1234-1234-1234-123456789abc", name: "受邀空间" };
  const invitedProject = { id: "12345678-1234-1234-1234-123456789abd", name: "受邀发布", agentIds: [], reviewPolicy: "assignee" };
  const hostedSpaces = [space];
  const snapshot = {
    settings: { onboarded: true, theme: "dark", inputCommands: [
      { trigger: "/do", aliases: [], action: "start" },
      { trigger: "/todo", aliases: [], action: "todo" },
      { trigger: "/inbox", aliases: [], action: "inbox" },
    ], defaultWorkspaceId: "repo" },
    groups, workspaces: [workspace, { id: "isolated", name: "受限目录", path: "/fixture/isolated", kind: "repo" }], projects, todos,
    agents: [], memberships: [], inbox: [], routines: [], memories: [], runtimes: [],
    machines: [], sources: [], sessions: [], pendingActions: [], appVersion: "test", home: "/fixture",
  };
  const calls = [];
  const copies = [];
  const opened = [];
  const sharedTodos = [
    { id: "shared-todo", projectId: "shared", title: "团队公共事项" },
    { id: "feishu-todo", projectId: "feishu", title: "接入消息来源" },
    { id: "mine", projectId: "feishu", title: "负责人验收", status: "in_review",
      assigneeId: "member", submittedBy: "member", submittedReviewPolicy: "assignee" },
    { id: "theirs", projectId: "feishu", title: "他人的负责人验收", status: "in_review",
      assigneeId: "partner", submittedBy: "member", submittedReviewPolicy: "assignee" },
    { id: "two-person", projectId: "feishu", title: "同伴双人验收", status: "in_review",
      submittedBy: "partner-agent", submittedReviewPolicy: "two_person" },
    { id: "own-submission", projectId: "feishu", title: "自己的双人验收", status: "in_review",
      submittedBy: "member", submittedReviewPolicy: "two_person" },
    { id: "inactive-submission", projectId: "feishu", title: "已失效的提交者", status: "in_review",
      submittedBy: "inactive", submittedReviewPolicy: "two_person" },
    { id: "agenda-today", projectId: "feishu", title: "今天跟进接入", assigneeId: "member", status: "in_progress" },
    { id: "agenda-future", projectId: "shared", title: "明天跟进客户", assigneeId: "member" },
    { id: "agenda-waiting", projectId: "shared", title: "昨日跟进仍在等待", assigneeId: "member" },
    { id: "agenda-undated", projectId: "feishu", title: "撤销跟进的事项", assigneeId: "member" },
    { id: "agenda-archived", projectId: "archived", title: "归档项目里的本人事项", assigneeId: "member" },
    { id: "review-archived", projectId: "archived", title: "归档项目待验收", status: "in_review",
      assigneeId: "member", submittedBy: "member", submittedReviewPolicy: "assignee" },
    { id: "agenda-done", projectId: "feishu", title: "已完成的本人事项", assigneeId: "member", status: "done" },
    { id: "agenda-other", projectId: "feishu", title: "同事今天跟进", assigneeId: "partner" },
    { id: "agenda-orphan", projectId: "missing", title: "缺少项目的本人事项", assigneeId: "member" },
  ].map((todo) => ({ description: "", doneWhen: "", status: "open", version: 1, updatedAt: at, ...todo }));
  const followups = [
    ["agenda-today", "feishu", 0, "scheduled"],
    ["agenda-future", "shared", 1, "scheduled"],
    ["agenda-waiting", "shared", -1, "waiting"],
    ["agenda-undated", "feishu", 0, "cancelled"],
    ["agenda-other", "feishu", 0, "scheduled"],
  ].map(([todoId, projectId, day, status]) => ({ id: "follow-" + todoId, todoId, projectId, at: dayAt(day), status }));
  const runs = [{ id: "pending-run", todoId: "feishu-todo", agentId: "own-agent",
    status: "running", awaitingStart: true, updatedAt: at, todoVersion: 1 }];
  const worker = { id: "worker", agentId: "own-agent", status: "online", source: "http://localhost/spaces/team",
    run: { runId: "pending-run", title: "确认项目运行", status: "pending" } };
  window.agenta = {
    openExternal: async (url) => { opened.push(url); },
    onOpenView: (callback) => {
      window.projectFixture.openView = callback;
      return () => {};
    },
    closeCapture: () => {},
    notifyCreated: () => {},
    openSharedTodo: (target) => { window.projectFixture.sharedTarget = target; },
  };
  window.projectFixture = { calls, snapshot, opened, sharedTodos };

  window.WebSocket = class {
    static CONNECTING = 0;
    static OPEN = 1;
    readyState = 0;

    constructor() {
      window.projectFixture.goOffline = () => {
        window.projectFixture.offline = true;
        this.close();
        this.onclose?.();
      };
      queueMicrotask(() => {
        if (window.projectFixture.offline) return;
        this.readyState = 1;
        this.onopen?.();
      });
    }

    close() { this.readyState = 3; }

    send(message) {
      const { id, method, params } = JSON.parse(message);
      const emit = (value) => this.onmessage?.({ data: JSON.stringify(value) });
      const reply = (result) => emit({ jsonrpc: "2.0", id, result });
      const reject = (message) => emit({ jsonrpc: "2.0", id, error: { code: -32000, message } });
      const fixture = window.projectFixture;
      fixture.refreshBootstrap = () => emit({ type: "bootstrap", bootstrap: snapshot });
      calls.push({ method, params });
      switch (method) {
        case "app.bootstrap": return reply(snapshot);
        case "project.list": return reply(projects);
        case "delivery.due":
        case "approval.listForTodo": return reply([]);
        case "space.list":
          if (fixture.spaceListFails) return reject("List unavailable");
          return reply(fixture.noSpaces ? [] : hostedSpaces);
        case "space.join": {
          const url = new URL(params.inviteUrl);
          if (url.protocol !== "https:" || url.pathname !== `/spaces/${invitedSpace.id}`) {
            return emit({ jsonrpc: "2.0", id, error: { message: "请输入有效的协作空间成员邀请链接。" } });
          }
          hostedSpaces.push(invitedSpace);
          return reply({ space: invitedSpace, projectId: invitedProject.id });
        }
        case "space.get":
          if (params.spaceId === invitedSpace.id) {
            return reply({
              ...invitedSpace, role: "member", actorId: "member", groups: [], runs: [], followups: [],
              agents: [], members: [{ id: "member", name: "我", active: true }],
              todos: [{ id: "joined-todo", projectId: invitedProject.id, title: "邀请项目事项", status: "open", version: 1 }],
              projects: [{ id: "other", name: "默认项目", agentIds: [], reviewPolicy: "assignee" }, invitedProject],
              defaultProjectId: "other",
            });
          }
          if (fixture.spaceDenied) {
            return emit({ jsonrpc: "2.0", id, error: { code: -32000, message: "Access denied" } });
          }
          return reply({
            ...space, actorId: "member", groups: [], runs, followups,
            members: [
              { id: "member", name: "我", active: !window.projectFixture.actorInactive },
              { id: "partner", name: "同事", active: true },
              { id: "inactive", name: "已移除成员", active: false },
            ],
            agents: [{ id: "partner-agent", name: "同事的 Agent", memberId: "partner", active: true }],
            todos: sharedTodos,
            projects: (fixture.emptyProjects ? [] : [{ id: "shared", name: "共享待办" },
              { id: "feishu", name: "飞书接入", archived: fixture.feishuArchived },
              { id: "archived", name: "已归档项目", archived: true }])
              .map((project) => ({ ...project, agentIds: [], reviewPolicy: "assignee" })),
            defaultProjectId: "shared",
          });
        case "spaceWorker.list": return reply([worker]);
        case "todo.listCopies":
          if (fixture.copyListFails && params.todoId === "todo-2") {
            fixture.copyListFails = false;
            return reject("Copy list unavailable");
          }
          return reply(copies.filter((copy) => copy.todoId === params.todoId));
        case "todo.publishCopy": {
          const { spaceId, projectId, todoId, fields } = params;
          const copy = { todoId, spaceId, projectId, spaceName: space.name,
            projectName: "飞书接入", sharedTodoId: "published-copy", pendingFields: null };
          sharedTodos.push({ ...fields, projectId, id: copy.sharedTodoId, status: "open", version: 1, updatedAt: at });
          copies.push(copy);
          return fixture.publishReplyLost ? reject("Publish reply lost") : reply(copy);
        }
        case "space.todoCreate": {
          if (fixture.rejectArchive) {
            fixture.feishuArchived = true;
            return reject("项目已归档");
          }
          if (fixture.holdShared) {
            fixture.rejectSharedReply = () => reject("Shared reply lost");
            return;
          }
          const todo = { ...params, id: "shared-captured", status: "open", version: 1 };
          sharedTodos.push(todo);
          return reply(todo);
        }
        case "router.suggest": return reply({
          groupId: params.workspaceId === "repo" ? "maintenance" : null,
          priority: params.text === "紧急同文" ? "high" : "medium", quadrant: "not_urgent_important",
          reason: params.workspaceId === "repo" ? "按工作区的默认小组分配" : "没有可用的小组",
        });
        case "project.create": {
          const project = { id: "project-" + projects.length, ...params, archived: false, isDefault: false };
          projects.push(project);
          return reply(project);
        }
        case "project.update": {
          const project = projects.find((entry) => entry.id === params.id);
          Object.assign(project, params);
          return reply(project);
        }
        case "todo.create": {
          const existing = todos.find((todo) => todo.requestId && todo.requestId === params.requestId);
          if (existing) return reply(existing);
          const todo = { ...params, id: "todo-" + todos.length, tags: [], plan: [], pullRequests: [],
            createdAt: at, updatedAt: at, progress: 0 };
          todos.push(todo);
          emit({ type: "todoUpserted", todo });
          return reply(todo);
        }
        case "session.create":
          if (fixture.failSession) return reject("Start reply lost");
          return reply({ id: "created-session", status: "waiting_input" });
        case "todo.update": {
          const todo = todos.find((entry) => entry.id === params.id);
          for (const [field, value] of Object.entries(params)) {
            if (value !== null) todo[field] = value;
          }
          emit({ type: "todoUpserted", todo });
          return reply(todo);
        }
        default: return reply(null);
      }
    }
  };
}

async function run() {
  app.dock?.hide();
  const { build } = await import("vite");
  const root = resolve(__dirname, "..");
  const outDir = join(profile, "renderer");
  await build({ root, configFile: join(root, "vite.config.ts"), build: { outDir }, logLevel: "error" });
  const preload = join(profile, "fixture.cjs");
  writeFileSync(preload, `(${installFixture})()`);
  const window = new BrowserWindow({ show: false, width: 1280, height: 850,
    webPreferences: { preload, contextIsolation: false, backgroundThrottling: false } });
  window.webContents.session.webRequest.onBeforeRequest(({ url }, respond) => {
    respond({ cancel: /^(https?|wss?):/.test(url) });
  });
  let activeWindow = window;
  const page = (fn, ...args) => activeWindow.webContents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`);
  const find = (selector, label, click) => page((selector, label, click) => new Promise((resolve, reject) => {
    const observer = new MutationObserver(check);
    const timer = setTimeout(() => {
      observer.disconnect();
      reject(new Error(`Missing ${selector} ${label}\n${document.body.innerText}`));
    }, 6000);
    function check() {
      const element = [...document.querySelectorAll(selector)].find((entry) =>
        entry.getClientRects().length && !entry.matches(":disabled") &&
        (!label || entry.textContent.includes(label) || entry.getAttribute("aria-label") === label));
      if (!element) return;
      observer.disconnect();
      clearTimeout(timer);
      if (click) element.click();
      resolve(true);
    }
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
    check();
  }), selector, label, click);
  const click = (selector, label) => find(selector, label, true);
  const input = async (selector, value) => {
    await find(selector);
    await page((selector, value) => {
      const element = document.querySelector(selector);
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value").set.call(element, value);
      element.dispatchEvent(new Event("input", { bubbles: true }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
    }, selector, value);
  };
  const field = (selector) => page((selector) => document.querySelector(selector)?.value, selector);
  const calls = (method) => page((method) => window.projectFixture.calls.filter((entry) => entry.method === method)
    .map((entry) => entry.params), method);
  const project = (label) => click(".side-item", label);
  const listTitle = (label) => find(".list-title-line h2", label);
  const listText = () => page(() => [...document.querySelectorAll(".todo-row")].map((row) => row.innerText).join("\n"));
  const dialog = "[role=dialog]";
  const disabled = (selector) => page((selector) => document.querySelector(selector)?.disabled, selector);
  const key = (selector, init) => page((selector, init) => {
    document.querySelector(selector).dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
  }, selector, init);

  async function newProject(name) {
    await click(".side-manage", "新建个人项目");
    await input("#personal-project-name", name);
    await click(`${dialog} button[type=submit]`, "创建项目");
    await listTitle(name);
  }

  async function configure(groupId) {
    await click(".list-context-link", "项目设置");
    await input("#personal-project-directory", "repo");
    await input("#personal-project-group", groupId);
    await click(`${dialog} button[type=submit]`, "保存");
    await find(".app-main:not([inert])");
  }

  async function newTodo(projectName, title, expectedDirectory, expectedGroup) {
    await click(".list-create-action", "新建 Todo");
    await find(".capture-project", projectName);
    assert.equal(await field("#capture-workspace"), expectedDirectory);
    assert.equal(await field("#capture-target"), expectedGroup);
    await input(".capture-input textarea", title);
    await click(`${dialog} button.primary-button`, "创建 Todo");
    await find(".todo-row", title);
  }

  try {
    await window.loadFile(join(outDir, "index.html"), { query: { port: "1" } });
    await find(".space-attention .todo-row", "负责人验收");
    await find(".space-attention .todo-row", "确认项目运行");
    const attention = await page(() => [...document.querySelectorAll(".space-attention .todo-title")].map((entry) => entry.textContent));
    assert.deepEqual(attention, ["负责人验收", "同伴双人验收", "确认项目运行"]);
    await page(() => {
      window.projectFixture.sharedTodos.find((todo) => todo.id === "mine").title = "Hub 已更新验收";
    });
    await find(".space-attention .todo-row", "Hub 已更新验收");
    await page(() => {
      window.projectFixture.sharedTodos.find((todo) => todo.id === "mine").title = "负责人验收";
    });
    assert.equal(await page(() => document.querySelector('.side-item[aria-label="需要我 · 1"] .side-count')?.textContent), "1");
    await input(".agenda-list-search input", "无匹配任务");
    assert.doesNotMatch(await listText(), /个人待处理事项/);
    await find(".space-attention .todo-row", "确认项目运行");
    await click(".space-attention .todo-row", "确认项目运行");
    await find(".side-space-projects .side-item[aria-current=page]", "飞书接入");
    if (process.env.AGENTA_TEST_PROJECT_SPACES === "1") {
      await find(".space-list .todo-row[aria-current=true]", "接入消息来源");
    }
    await newProject("Agenta 发版");
    // No directory or group is required for a project or its first Todo.
    assert.deepEqual((await calls("project.create"))[0], { name: "Agenta 发版" });
    await newTodo("Agenta 发版", "发版准备", "__temporary_workspace__", "");
    await configure("release");
    await newTodo("Agenta 发版", "补 SSH 断线测试", "repo", "release");

    await newProject("Agenta 日常维护");
    await configure("maintenance");
    await newTodo("Agenta 日常维护", "巡检后台队列", "repo", "maintenance");
    assert.doesNotMatch(await listText(), /补 SSH/);
    await input(".agenda-list-search input", "巡检");

    await project("Agenta 发版");
    await listTitle("Agenta 发版");
    assert.equal(await field(".agenda-list-search input"), "");
    await find(".todo-heading", "补 SSH 断线测试");
    assert.doesNotMatch(await listText(), /巡检/);
    await click(".todo-heading-actions button", "编辑");
    await find("#edit-todo-project");
    assert.equal(await field("#edit-todo-project"), "project-1");
    await input("[aria-labelledby=edit-todo-group-label]", "maintenance");
    await click(`${dialog} button.primary-button`, "保存");
    await find(".app-main:not([inert])");
    assert.equal((await calls("todo.update")).at(-1).groupId, "maintenance");
    await input('.todo-filters [aria-label="小组"]', "maintenance");

    await project("Agenta 日常维护");
    await listTitle("Agenta 日常维护");
    assert.equal(await field(".agenda-list-search input"), "巡检");
    await find(".todo-heading", "巡检后台队列");
    assert.equal(await field('.todo-filters [aria-label="小组"]'), "");
    await project("Agenta 发版");
    await find(".todo-heading", "补 SSH 断线测试");
    assert.equal(await field('.todo-filters [aria-label="小组"]'), "maintenance");

    const invitePath = "/spaces/12345678-1234-1234-1234-123456789abc";
    const invalid = `http://example.test${invitePath}#demo-secret`;
    await click(".side-manage", "加入空间");
    await input("#join-space-invite", invalid);
    await click(`${dialog} button[type=submit]`, "加入");
    await find(`${dialog} [role=alert]`, "请输入有效的协作空间成员邀请链接");
    assert.equal(await field("#join-space-invite"), invalid);
    const link = `https://example.test${invitePath}?project=12345678-1234-1234-1234-123456789abd#demo-secret`;
    await input("#join-space-invite", link);
    await click(`${dialog} button[type=submit]`, "加入");
    await find(".app-main:not([inert])");
    await find(".side-space-projects .side-item[aria-current=page]", "受邀发布");
    await find(".todo-row", "邀请项目事项");
    assert.equal((await calls("space.join")).at(-1).inviteUrl, link);
    assert.deepEqual(await page(() => window.projectFixture.opened), []);
    assert.doesNotMatch(await page(() => JSON.stringify([Object.values(localStorage), Object.values(sessionStorage)])), /demo-secret/);

    await project("Agenta 发版");
    await listTitle("Agenta 发版");
    // Only the selected fields appear in the preview and request.
    await click(".todo-main .todo-row", "补 SSH 断线测试");
    await find(".todo-heading", "补 SSH 断线测试");
    await click(".todo-prerequisites button", "发布副本");
    await input("#publish-copy-space", "team");
    await input("#publish-copy-project", "feishu");
    await find(".capture-sharing-note", "客户端团队");
    assert.equal(await page(() =>
      Boolean(document.querySelector('#publish-copy-project option[value="archived"]'))), false);
    await input("#publish-copy-title", "共享版 SSH 回归");
    await click(`${dialog} label`, "包含完成标准");
    await input(`${dialog} textarea[aria-label="完成标准"]`, "共享验收");
    await input("#publish-copy-links", "https://user:secret@example.test/review");
    await find("#publish-copy-link-error", "不能含登录凭证");
    assert.equal(await disabled(`${dialog} button[type=submit]`), true);
    await input("#publish-copy-links", Array.from({ length: 21 }, (_, index) => "https://example.test/" + index).join("\n"));
    await find("#publish-copy-link-error", "最多可分享 20 条");
    assert.equal(await disabled(`${dialog} button[type=submit]`), true);
    await input("#publish-copy-links", "https://example.test/review");
    await click(".capture-copy-preview summary", "预览共享内容");
    await find(".capture-copy-preview strong", "共享版 SSH 回归");
    assert.match(await page(() => document.querySelector(".capture-copy-preview").innerText), /共享验收[\s\S]*https:\/\/example\.test\/review/);
    assert.doesNotMatch(await page(() => document.querySelector(".capture-copy-preview").innerText), /补 SSH 断线测试/);
    await find(`${dialog} .capture-sharing-note`, "原 Todo · 补 SSH 断线测试");
    assert.deepEqual(await calls("todo.publishCopy"), []);
    await page(() => { window.projectFixture.publishReplyLost = true; });
    await click(`${dialog} button[type=submit]`, "确认发布");
    await find(".todo-heading", "补 SSH 断线测试");
    assert.deepEqual(await calls("todo.publishCopy"), [{
      todoId: "todo-2", spaceId: "team", projectId: "feishu",
      fields: { title: "共享版 SSH 回归", description: "", doneWhen: "共享验收",
        evidenceLinks: ["https://example.test/review"] },
    }]);
    await click(".todo-prerequisites button", "打开共享副本");
    await find(".space-list .todo-row[aria-current=true]", "共享版 SSH 回归");
    await page(() => { window.projectFixture.copyListFails = true; });
    await project("Agenta 发版");
    await find(".todo-heading", "补 SSH 断线测试");
    await click(".todo-prerequisites button", "重试加载共享副本");
    await find(".todo-prerequisites button", "打开共享副本");
    assert.equal((await calls("todo.publishCopy")).length, 1);

    await project("客户端团队");
    await find(".side-space-projects .side-item", "飞书接入");
    await click(".side-space-projects .side-item", "飞书接入");
    await find(".side-space-projects .side-item[aria-current=page]", "飞书接入");
    // The standalone shell test also runs before the collaborating branch is merged.
    if (process.env.AGENTA_TEST_PROJECT_SPACES === "1") {
      await find(".space-heading h1", "客户端团队 / 飞书接入");
      await click(".space-list .todo-row", "接入消息来源");
      await click(".side-space-projects .side-item", "共享待办");
      await find(".space-heading h1", "客户端团队 / 共享待办");
      await click(".space-list .todo-row", "团队公共事项");
      await click(".side-space-projects .side-item", "飞书接入");
      await find(".space-list .todo-row[aria-current=true]", "接入消息来源");
    }
    await click("button", "个人快速录入");
    await find(".capture-project", "个人待办");
    await input(".capture-input textarea", "个人快录任务");
    await click(`${dialog} button.primary-button`, "只创建");
    await listTitle("个人待办");
    await find(".todo-row", "个人快录任务");

    const created = await calls("todo.create");
    assert.deepEqual(created.map(({ projectId, workspaceIds, groupId }) => ({ projectId, workspaceIds, groupId })), [
      { projectId: "project-1", workspaceIds: [], groupId: null },
      { projectId: "project-1", workspaceIds: ["repo"], groupId: "release" },
      { projectId: "project-2", workspaceIds: ["repo"], groupId: "maintenance" },
      { projectId: "personal", workspaceIds: [], groupId: null },
    ]);
    const captureWindow = new BrowserWindow({ show: false, width: 780, height: 370,
      webPreferences: { preload, contextIsolation: false, backgroundThrottling: false } });
    try {
      activeWindow = captureWindow;
      await captureWindow.loadFile(join(outDir, "index.html"), { query: { port: "1", capture: "1" } });
      await find(".capture-project", "个人待办");
      assert.deepEqual(await calls("space.list"), []);
      const body = ".capture-input textarea";
      const sharedSubmit = ".capture-footer button[type=submit]";
      const personalSubmit = ".capture-footer button.primary-button";
      const targetSelector = "#capture-target";
      const spaceSelector = "#capture-shared-space";
      const projectSelector = "#capture-shared-project";
      const workspaceSelector = "#capture-workspace";
      const due = "input[type=date]";
      const start = "input[type=datetime-local]";
      const setting = (key, value) => page((key, value) => { window.projectFixture[key] = value; }, key, value);
      const openShared = () => click(".capture-actions button", "选择共享项目");
      const chooseShared = async () => {
        await input(spaceSelector, "team");
        await input(projectSelector, "feishu");
        await find(".capture-sharing-note", "客户端团队");
      };
      const captureSelection = () => page((body) => {
        const input = document.querySelector(body);
        return [document.activeElement === input, input.selectionStart, input.selectionEnd];
      }, body);
      const setSelection = (start, end) => page((body, start, end) => {
        const input = document.querySelector(body);
        input.focus();
        input.setSelectionRange(start, end);
        input.dispatchEvent(new Event("select", { bubbles: true }));
      }, body, start, end);

      await input(body, "/do：");
      await find(".capture-error", "请在指令后输入内容");
      assert.equal(await disabled(personalSubmit), true);
      await input(body, "/do 需要授权才能开工");
      await input(workspaceSelector, "isolated");
      await find(".capture-error", "没有可在当前目录开工的小组");
      assert.equal(await disabled(personalSubmit), true);
      await input(workspaceSelector, "__temporary_workspace__");
      await input(body, "/do 紧急同文");
      await find(".capture-field", "高");
      await input(body, "/todo 紧急同文");
      assert.match(await page(() => document.querySelector(".capture-field").innerText), /中/);

      await input(body, "共享快录任务");
      await input(due, "2026-12-05");
      await input(start, "2026-12-05T19:00");
      await find(".capture-error", "计划开始时间必须早于或等于截止时间");
      assert.equal(await disabled(personalSubmit), true);
      await click("button[aria-label='清除计划开始时间']");
      assert.equal(await field(start), "");
      await input(start, "2026-12-05T16:00");
      await input(body, "");
      await input(body, "共享快录任务");
      assert.equal(await field(due), "");
      assert.equal(await field(start), "");
      await key(body, { key: "Enter", keyCode: 229 });
      await key(body, { key: "Escape", keyCode: 229 });
      assert.deepEqual(await calls("todo.create"), []);
      assert.equal(await field(body), "共享快录任务");

      await setSelection(1, 3);
      await setting("spaceListFails", true);
      await openShared();
      await find(".capture-sharing-note", "加载协作空间失败");
      assert.deepEqual(await captureSelection(), [true, 1, 3]);
      await setting("spaceListFails", false);
      await setting("spaceDenied", true);
      await click(".capture-target-status button", "重试");
      await input(spaceSelector, "team");
      await find(".capture-sharing-note", "加载共享项目失败");
      assert.equal(await disabled(sharedSubmit), true);
      await setting("spaceDenied", false);
      await click(".capture-target-status button", "重试");
      await input(projectSelector, "feishu");
      await find(".capture-sharing-note", "客户端团队");
      await key(body, { key: "Escape", keyCode: 229 });
      assert.equal(await field(projectSelector), "feishu");
      await click(".capture-footer button", "返回个人快录");
      await find(".capture-project", "个人待办");
      assert.deepEqual(await captureSelection(), [true, 1, 3]);
      await openShared();
      await find(".capture-sharing-note", "客户端团队");
      assert.equal(await field(projectSelector), "feishu");
      await key(body, { key: "Enter", ctrlKey: true, keyCode: 229 });
      assert.deepEqual(await calls("space.todoCreate"), []);

      // Start the existing successful shared capture scenario without a preselected target.
      await input(spaceSelector, "");
      assert.equal(await disabled(sharedSubmit), true);
      await chooseShared();
      assert.equal(await page(() =>
        Boolean(document.querySelector('#capture-shared-project option[value="archived"]'))), false);
      await find(".capture-sharing-note", "客户端团队");
      await input("#capture-shared-criteria", "收到消息");
      await click(".capture-footer button[type=submit]", "保存到共享项目");
      await find(".capture-project", "个人待办");
      assert.deepEqual(await calls("space.todoCreate"), [
        { spaceId: "team", projectId: "feishu", title: "共享快录任务", description: "共享快录任务", doneWhen: "收到消息" },
      ]);
      assert.deepEqual(await calls("todo.create"), []);
      assert.deepEqual(await calls("session.create"), []);
      const target = await page(() => window.projectFixture.sharedTarget);
      assert.deepEqual(target, {
        spaceId: "team", projectId: "feishu", todoId: "shared-captured", spaceName: "客户端团队", projectName: "飞书接入",
      });
      activeWindow = window;
      await page((target) => {
        window.projectFixture.sharedTodos.push({ id: target.todoId, projectId: target.projectId,
          title: "共享快录任务", description: "", doneWhen: "", status: "open", version: 1 });
        window.projectFixture.openView({ ...target, view: "spaces" });
      }, target);
      await find(".toast.success", "客户端团队 / 飞书接入");
      await find(".side-space-projects .side-item[aria-current=page]", "飞书接入");
      if (process.env.AGENTA_TEST_PROJECT_SPACES === "1") {
        await find(".space-list .todo-row[aria-current=true]", "共享快录任务");
      }

      activeWindow = captureWindow;
      await page(() => {
        sessionStorage.setItem('agenta.capture-draft.["standalone","",null]', JSON.stringify({
          text: "恢复待录入", workspaceChoice: "deleted-workspace", groupChoice: "deleted-group",
          plannedStart: "bad-start",
        }));
      });
      await captureWindow.webContents.reload();
      await find(".capture-error", "当前工作区不可用");
      await page(() => {
        window.projectFixture.snapshot.projects[0].workspaceId = "deleted-default";
        window.projectFixture.snapshot.projects[0].defaultGroupId = "release";
        window.projectFixture.refreshBootstrap();
      });
      await click(".capture-error button", "恢复默认执行目录");
      await find(".capture-error", "上次选择的小组已不可用");
      await input(targetSelector, "automatic");
      await find(".capture-error", "项目默认目录已不可用");
      assert.equal(await field(workspaceSelector), "__temporary_workspace__");
      assert.equal(await field(targetSelector), "release");
      await find(".capture-error", "请更正或清除无效的日期");
      await click("button[aria-label='清除计划开始时间']");
      await input(workspaceSelector, "repo");
      assert.equal(await field(targetSelector), "release");
      await page(() => {
        window.projectFixture.snapshot.projects[0].defaultGroupId = "deleted-default-group";
        window.projectFixture.refreshBootstrap();
      });
      assert.equal(await field(targetSelector), "maintenance");
      await page(() => {
        window.projectFixture.snapshot.projects[0].defaultGroupId = "release";
        window.projectFixture.refreshBootstrap();
      });
      await input(targetSelector, "maintenance");
      await input(body, "/do 保留显式小组并开工");
      await setting("failSession", true);
      await click(personalSubmit, "创建并开始");
      await find(".capture-confirmation [role=alert]", "Todo 已创建，开工结果未确认");
      assert.equal(await page(() => [...document.querySelectorAll(".capture-confirmation button")]
        .some((button) => button.innerText.includes("编辑"))), false);
      assert.equal((await calls("todo.create"))[0].groupId, "maintenance");
      await setting("failSession", false);
      await click(".capture-confirmation button", "重试提交");
      await find(".toast.success", "已创建并开始");
      assert.equal(await field(body), "");
      assert.deepEqual((await calls("todo.create"))[0], (await calls("todo.create"))[1]);
      assert.deepEqual((await calls("session.create"))[0], (await calls("session.create"))[1]);

      await input(body, "共享失败保留草稿");
      await setting("noSpaces", true);
      await openShared();
      await find(".capture-sharing-note", "还没有协作空间");
      await click(".capture-footer button", "返回个人快录");
      await setting("noSpaces", false);
      await setting("emptyProjects", true);
      await openShared();
      await input(spaceSelector, "team");
      await find(".capture-sharing-note", "此空间没有可用的共享项目");
      await click(".capture-footer button", "返回个人快录");
      await setting("emptyProjects", false);
      await openShared();
      await chooseShared();
      await setting("rejectArchive", true);
      await click(sharedSubmit, "保存到共享项目");
      await find(".capture-sharing-note", "所选项目已归档");
      await find(".capture-body [role=alert]", "项目已归档");
      assert.equal(await disabled(sharedSubmit), true);
      assert.equal(await field(body), "共享失败保留草稿");
      await setting("rejectArchive", false);
      await input(projectSelector, "shared");
      await setting("holdShared", true);
      await key(body, { key: "Enter", ctrlKey: true });
      assert.equal(await disabled(sharedSubmit), true);
      assert.equal(await page(() => JSON.parse(sessionStorage.getItem('agenta.capture-draft.["standalone","",null]')).unconfirmed), true);
      await key(body, { key: "Enter", ctrlKey: true });
      assert.equal((await calls("space.todoCreate")).length, 2);
      await page(() => window.projectFixture.rejectSharedReply());
      await find(".capture-confirmation [role=alert]", "客户端团队 / 共享待办");
      await captureWindow.webContents.reload();
      await find(".capture-confirmation [role=alert]", "客户端团队 / 共享待办");
      assert.equal(await field(body), "共享失败保留草稿");
      assert.equal(await disabled(personalSubmit), true);
      await click(".capture-confirmation button", "确认未保存，允许重试");
      await find(".capture-sharing-note", "客户端团队");
      assert.equal(await field(projectSelector), "shared");
      assert.deepEqual(await calls("space.todoCreate"), []);
    } finally {
      activeWindow = window;
      captureWindow.destroy();
    }
    const agenda = ".space-agenda";
    const todayLink = '.side-item[title="今日"]';
    const upcomingLink = '.side-item[title="接下来"]';
    const agendaTitles = () => page(() => [...document.querySelectorAll(".space-agenda .todo-title")].map((row) => row.textContent));
    await click(todayLink);
    await find(".todo-row", "个人待处理事项");
    await find(`${agenda} summary`, "我负责的协作 Todo");
    const reads = (await calls("space.get")).length;
    assert.deepEqual(await agendaTitles(), []);
    assert.equal(await page(() => document.querySelector(".list-count").textContent), "1 项");
    await click(`${agenda} summary`);
    await find(`${agenda} [aria-label="已安排跟进"] .todo-row`, "今天跟进接入");
    await find(`${agenda} [aria-label="已安排跟进"] .todo-row`, "昨日跟进仍在等待");
    await find(`${agenda} [aria-label="未安排跟进"] .todo-row`, "撤销跟进的事项");
    assert.deepEqual((await agendaTitles()).sort(), ["今天跟进接入", "撤销跟进的事项", "昨日跟进仍在等待", "负责人验收"].sort());
    assert.deepEqual((await calls("space.get")).slice(reads).map(({ spaceId }) => spaceId).sort(),
      ["12345678-1234-1234-1234-123456789abc", "team"]);
    assert.equal(await page(() => document.querySelector(".list-count").textContent), "1 项");

    await click(upcomingLink);
    await listTitle("接下来");
    assert.deepEqual(await agendaTitles(), []);
    await page(() => { window.projectFixture.spaceDenied = true; });
    await click(`${agenda} summary`);
    await find(`${agenda} button`, "加载失败，重试");
    assert.deepEqual(await agendaTitles(), []);
    await page(() => { window.projectFixture.spaceDenied = false; window.projectFixture.actorInactive = true; });
    await click(`${agenda} button`, "加载失败，重试");
    await find(`${agenda} [role=status]`, "此视图没有我负责的协作 Todo");
    await click(`${agenda}[open] summary`);
    await find(`${agenda}:not([open]) summary`);
    await page(() => { window.projectFixture.actorInactive = false; });
    await click(`${agenda} summary`);
    await find(`${agenda} [aria-label="已安排跟进"] .todo-row`, "明天跟进客户");
    assert.deepEqual((await agendaTitles()).sort(), ["明天跟进客户", "撤销跟进的事项", "负责人验收"].sort());
    await click(`${agenda} .todo-row`, "明天跟进客户");
    await find(".space-list .todo-row[aria-current=true]", "明天跟进客户");
    await find(".space-heading h1", "客户端团队 / 共享待办");

    await page(() => window.projectFixture.goOffline());
    await click(todayLink);
    await find(".todo-row", "个人待处理事项");
    const offlineReads = (await calls("space.get")).length;
    await click(`${agenda} summary`);
    await find(`${agenda} [role=status]`, "连接恢复后可用");
    assert.equal((await calls("space.get")).length, offlineReads);
    assert.deepEqual(await agendaTitles(), []);

    console.log("Personal projects, collaboration invites, shared capture, copy publishing and Today/Upcoming passed");
  } finally {
    window.destroy();
  }
}

app.whenReady().then(run).then(
  () => { rmSync(profile, { recursive: true, force: true }); app.exit(0); },
  (error) => { console.error(error); rmSync(profile, { recursive: true, force: true }); app.exit(1); },
);
