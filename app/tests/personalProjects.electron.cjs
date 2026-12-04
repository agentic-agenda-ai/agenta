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
    settings: { onboarded: true, theme: "dark", inputCommands: [], defaultWorkspaceId: "repo" },
    groups, workspaces: [workspace], projects, todos,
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
      calls.push({ method, params });
      switch (method) {
        case "app.bootstrap": return reply(snapshot);
        case "project.list": return reply(projects);
        case "delivery.due":
        case "approval.listForTodo": return reply([]);
        case "space.list": return reply(hostedSpaces);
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
          if (window.projectFixture.spaceDenied) {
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
            projects: [{ id: "shared", name: "共享待办" }, { id: "feishu", name: "飞书接入" },
              { id: "archived", name: "已归档项目", archived: true }]
              .map((project) => ({ ...project, agentIds: [], reviewPolicy: "assignee" })),
            defaultProjectId: "shared",
          });
        case "spaceWorker.list": return reply([worker]);
        case "todo.listCopies": return reply(copies.filter((copy) => copy.todoId === params.todoId));
        case "todo.publishCopy": {
          const { spaceId, projectId, todoId, fields } = params;
          const copy = { todoId, spaceId, projectId, spaceName: space.name,
            projectName: "飞书接入", sharedTodoId: "published-copy", pendingFields: null };
          sharedTodos.push({ ...fields, projectId, id: copy.sharedTodoId, status: "open", version: 1, updatedAt: at });
          copies.push(copy);
          return reply(copy);
        }
        case "space.todoCreate": {
          const todo = { ...params, id: "shared-captured", status: "open", version: 1 };
          sharedTodos.push(todo);
          return reply(todo);
        }
        case "router.suggest": return reply({
          groupId: params.workspaceId === "repo" ? "maintenance" : null,
          priority: "medium", quadrant: "not_urgent_important",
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
          const todo = { ...params, id: "todo-" + todos.length, tags: [], plan: [], pullRequests: [],
            createdAt: at, updatedAt: at, progress: 0 };
          todos.push(todo);
          emit({ type: "todoUpserted", todo });
          return reply(todo);
        }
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
    await input("#publish-copy-links", "https://example.test/review");
    assert.deepEqual(await calls("todo.publishCopy"), []);
    await click(`${dialog} button[type=submit]`, "确认发布");
    await find(".todo-heading", "补 SSH 断线测试");
    assert.deepEqual(await calls("todo.publishCopy"), [{
      todoId: "todo-2", spaceId: "team", projectId: "feishu",
      fields: { title: "共享版 SSH 回归", description: "", doneWhen: "共享验收",
        evidenceLinks: ["https://example.test/review"] },
    }]);
    await click(".todo-prerequisites button", "打开共享副本");
    await find(".space-list .todo-row[aria-current=true]", "共享版 SSH 回归");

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
      await input(".capture-input textarea", "共享快录任务");
      await click(".capture-actions button", "选择共享项目");
      await find("#capture-shared-space");
      assert.equal(await page(() => document.querySelector('.capture-footer button[type=submit]').disabled), true);
      await input("#capture-shared-space", "team");
      await input("#capture-shared-project", "feishu");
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
