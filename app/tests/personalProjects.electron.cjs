const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { app, BrowserWindow } = require("electron");
const { fillMarkdown } = require("./markdownField.cjs");

const profile = mkdtempSync(join(tmpdir(), "agenta-personal-projects-"));
app.setPath("userData", profile);

function installFixture() {
  const at = "2026-12-04T08:00:00Z";
  const now = new Date();
  const dayAt = (offset) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset, 12).toISOString();
  const endOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime() - 1;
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
    groups, workspaces: [{ id: "isolated", name: "受限目录", path: "/fixture/isolated", kind: "repo" }, workspace], projects, todos,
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
  ].map(([todoId, projectId, day, status]) => ({ id: "follow-" + todoId, todoId, projectId,
    at: todoId === "agenda-today" ? new Date(endOfToday).toISOString() : dayAt(day), status }));
  const runs = [{ id: "pending-run", todoId: "feishu-todo", agentId: "own-agent",
    status: "running", awaitingStart: true, updatedAt: at, todoVersion: 1 }];
  const worker = { id: "worker", agentId: "own-agent", status: "online", source: "http://localhost/spaces/team",
    run: { runId: "pending-run", title: "确认项目运行", status: "pending" } };
  window.agenta = {
    openExternal: async (url) => { opened.push(url); },
    pickDirectory: () => {
      const fixture = window.projectFixture;
      fixture.pickerCalls = (fixture.pickerCalls ?? 0) + 1;
      return new Promise((resolve) => { fixture.finishPicker = resolve; });
    },
    openPath: async (path) => { opened.push(path); },
    onTodoCreated: (callback) => {
      window.projectFixture.notifyCreated = callback;
      return () => {};
    },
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
      window.projectFixture.publish = () => this.onmessage?.({
        data: JSON.stringify({ type: "bootstrap", bootstrap: snapshot }),
      });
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
        case "app.bootstrap":
          return window.projectFixture.blockBootstrap
            ? emit({ jsonrpc: "2.0", id, error: { code: -32000, message: "Fixture bootstrap unavailable" } })
            : reply(snapshot);
        case "workspace.add": {
          const entryId = snapshot.workspaces.some((item) => item.id === "added")
            ? `added-${snapshot.workspaces.length}`
            : "added";
          const entry = { id: entryId, name: "Added", path: params.path, kind: "directory" };
          snapshot.workspaces.push(entry);
          return reply(entry);
        }
        case "workspace.remove": {
          snapshot.workspaces = snapshot.workspaces.filter((entry) => entry.id !== params.id);
          for (const project of projects) {
            if (project.workspaceId === params.id) delete project.workspaceId;
          }
          return reply(snapshot);
        }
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
    const markdown = await page((selector, value) => {
      const element = document.querySelector(selector);
      if (element.hasAttribute("data-markdown-value")) return true;
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value").set.call(element, value);
      element.dispatchEvent(new Event("input", { bubbles: true }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
      return false;
    }, selector, value);
    if (markdown) await page(fillMarkdown, selector, value);
  };
  const insertText = (selector, value) => page((selector, value) => {
    const element = document.querySelector(selector);
    element.focus();
    document.execCommand("insertText", false, value);
  }, selector, value);
  const field = (selector) => page((selector) => {
    const element = document.querySelector(selector);
    return element?.hasAttribute("data-markdown-value")
      ? element.getAttribute("data-markdown-value")
      : element?.value;
  }, selector);
  const calls = (method) => page((method) => window.projectFixture.calls.filter((entry) => entry.method === method)
    .map((entry) => entry.params), method);
  const project = (label) => click(".side-item", label);
  const teamToggle = 'button.side-space-toggle[data-tooltip="客户端团队"]';
  const teamProjects = `.side-space:has(${teamToggle}) .side-space-projects .side-item`;
  const spaceActions = ".space-sidebar-actions button[aria-haspopup=menu]";
  const spaceAction = ".space-sidebar-actions [role=menuitem]";
  const listTitle = (label) => find(".list-title-line h2", label);
  const listText = () => page(() => [...document.querySelectorAll(".todo-row")].map((row) => row.innerText).join("\n"));
  const dialog = "[role=dialog]";
  const todoTitle = ".todo-create .capture-input textarea";
  const todoPrompt = ".todo-create .capture-initial-prompt [data-markdown-input]";
  const captureCriteria = ".capture-criteria [data-markdown-input]";
  const todoSubmit = ".todo-create .capture-actions .primary-button";
  const key = (selector, init) => page((selector, init) => {
    document.querySelector(selector).dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
  }, selector, init);
  const press = (key) => page((key) => {
    document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  }, key);
  const projectSettings = () => click(".list-context-link", "项目设置");
  const submitProject = (label = "保存") => click(`${dialog} button[type=submit]`, label);
  const modalClosed = () => find(".app-main:not([inert])");
  const disabled = (selector) => page((selector) => document.querySelector(selector)?.disabled, selector);
  const focused = async (selector) => {
    const focus = await page((selector) => new Promise((resolve) => {
      // Focus moves after React commits and the narrow layout reveals its target.
      requestAnimationFrame(() => requestAnimationFrame(() => {
        const element = document.activeElement;
        resolve({ matches: element?.matches(selector), element: element?.tagName,
          name: element?.id || element?.getAttribute("aria-labelledby") || element?.className });
      }));
    }), selector);
    assert.equal(focus.matches, true, `Expected focus on ${selector}, found ${focus.element} ${focus.name}`);
  };
  const verified = (id, name) => console.log(`NAV-${id} ${name}`);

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

  async function newTodo(projectName, title, expectedDirectory, expectedGroup, prompt = "") {
    await click(".list-create-action", "新建 Todo");
    await find(".capture-project", projectName);
    assert.equal(await field("#capture-workspace"), expectedDirectory);
    assert.equal(await field("#capture-target"), expectedGroup);
    assert.equal(await page(() => Boolean(
      document.querySelector('#capture-target option[value="__choice_action__:create-group"]') &&
      document.querySelector('#capture-target option[value="__choice_action__:create-agent"]')
    )), true);
    await input(todoTitle, title);
    if (prompt) await input(todoPrompt, prompt);
    await click(`${dialog} button.primary-button`, "创建 Todo");
    await find(".todo-row", title);
  }

  try {
    await window.loadFile(join(outDir, "index.html"), { query: { port: "1" } });
    await find(`${teamToggle}[aria-expanded=true]:not([aria-current])`, "客户端团队");
    await find(teamProjects, "共享待办");
    await find(teamProjects, "飞书接入");
    await key(".side-primary [aria-current=page]", { key: "ArrowDown" });
    await focused('.side-item[data-tooltip="今日"]:not([aria-current])');
    await press("End");
    await focused(`${teamProjects}:last-child`);
    await press("Home");
    await focused('.side-item[data-tooltip="对话"]');
    const personal = '.side-entry .side-item[aria-label="个人待办"]';
    await key(personal, { key: "F10", shiftKey: true });
    await click(".side-entry [role=menuitem]", "置顶");
    await focused(personal);
    await find(`${personal} .side-pin`);
    await key(personal, { key: "F10", shiftKey: true });
    await click(".side-entry [role=menuitem]", "取消置顶");
    await key(spaceActions, { key: "ArrowDown" });
    await focused(`${spaceAction}:first-child`);
    await press("End");
    await focused(`${spaceAction}:last-child`);
    await press("Escape");
    await focused(spaceActions);
    await click(spaceActions);
    await click(spaceAction, "加入空间");
    await focused("#join-space-invite");
    await click(`${dialog} button`, "取消");
    await focused(spaceActions);
    await page(() => { window.projectFixture.noSpaces = true; });
    await click(spaceActions);
    await click(spaceAction, "刷新空间列表");
    await find(".sidebar [role=status]", "还没有协作空间");
    await page(() => { window.projectFixture.spaceListFails = true; });
    await click(spaceActions);
    await click(spaceAction, "刷新空间列表");
    await find(".sidebar [role=status]", "加载失败，重试");
    await page(() => { window.projectFixture.noSpaces = window.projectFixture.spaceListFails = false; });
    await click(".sidebar [role=status] button", "加载失败，重试");
    await find(teamProjects, "飞书接入");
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
    await find(`${teamProjects}[aria-current=page]`, "飞书接入");
    await click(teamToggle);
    await find(`${teamToggle}[aria-expanded=false][aria-description="飞书接入"]`);
    await key(teamToggle, { key: "End" });
    await focused(teamToggle);
    await click(teamToggle);
    await find(`${teamProjects}[aria-current=page]`, "飞书接入");
    if (process.env.AGENTA_TEST_PROJECT_SPACES === "1") {
      await find(".space-list .todo-row[aria-current=true]", "接入消息来源");
    }
    await newProject("Agenta 发版");
    // No directory or group is required for a project or its first Todo.
    assert.deepEqual((await calls("project.create"))[0], { name: "Agenta 发版" });
    await newTodo("Agenta 发版", "发版准备", "__temporary_workspace__", "");
    await configure("release");
    const createOnlyPrompt = "/do 在这里是要记录的字面内容\n  补齐断线和重连用例。\n";
    await newTodo("Agenta 发版", "补 SSH 断线测试", "repo", "release", createOnlyPrompt);

    await newProject("Agenta 日常维护");
    await configure("maintenance");
    const legacyPrompt = "巡检后台队列\n确认等待中的任务和下次跟进时间。";
    await page((text) => {
      sessionStorage.setItem('agenta.capture-draft.["todo","project","project-2"]', JSON.stringify({ text }));
    }, `/todo ${legacyPrompt}`);
    await click(".list-create-action", "新建 Todo");
    await focused(todoTitle);
    assert.equal(await field(todoTitle), "/todo 巡检后台队列");
    assert.equal(await field(todoPrompt), legacyPrompt);
    await key(todoTitle, { key: "Enter", metaKey: true });
    await find(".todo-row", "巡检后台队列");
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
    const editTodoLayout = await page(() => {
      const projectRect = document.querySelector("#edit-todo-project").getBoundingClientRect();
      const titleInput = document.querySelector("#edit-todo-title");
      const titleRect = titleInput.getBoundingClientRect();
      const desc = document.querySelector("#edit-todo-description");
      return {
        titleBelowProject: titleRect.top >= projectRect.bottom - 1,
        titleWidth: titleRect.width,
        titleColor: getComputedStyle(titleInput).color,
        descColor: getComputedStyle(desc).color,
      };
    });
    assert(editTodoLayout.titleBelowProject, `Edit Todo fields should stack vertically: ${JSON.stringify(editTodoLayout)}`);
    assert(editTodoLayout.titleWidth >= 400, `Edit Todo title input should not be squeezed: ${JSON.stringify(editTodoLayout)}`);
    assert.equal(editTodoLayout.titleColor, editTodoLayout.descColor, "Text input color must not be overridden by Tailwind");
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
    await click(spaceActions);
    await click(spaceAction, "加入空间");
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
    window.setContentSize(640, 380);
    await click(".side-entry .side-item[aria-current=page]");
    await focused(".list-pane .todo-row[aria-current=true]");
    await click(".todo-row", "补 SSH 断线测试");
    await key(".agenda-narrow-back button", { key: "f", metaKey: true });
    await focused(".agenda-list-search input");
    await click(".todo-row", "补 SSH 断线测试");
    await click(".agenda-narrow-back button", "返回列表");
    await click(".list-create-action", "新建 Todo");
    await focused(todoTitle);
    await find(".capture-title-header label", "短标题");
    await find(".capture-initial-prompt label", "初始提示词（可选）");
    await find(".capture-title-count", "0/80 字");
    assert.equal(await page(() => document.querySelector(".capture-options-fields").hidden), true);
    assert.equal(await page((selector) => document.querySelector(selector).getClientRects().length, captureCriteria), 0);
    await click(".capture-options-toggle", "更多选项");
    const captureFits = await page(() => {
      const content = document.querySelector(".capture-content");
      const footer = document.querySelector(".capture-footer").getBoundingClientRect();
      return content.scrollHeight > content.clientHeight && footer.bottom <= innerHeight;
    });
    assert(captureFits, "New Todo keeps its actions visible while expanded options scroll");
    await click(".capture-options-toggle", "更多选项");
    await page(() => document.querySelector(".dialog-resize-handle").focus());
    await key(".dialog-resize-handle", { key: "Tab" });
    await focused(".todo-create .close");
    await key(".todo-create .close", { key: "Escape" });
    await modalClosed();
    await focused(".list-create-action");
    window.setContentSize(1280, 850);
    await click(".list-create-action", "新建 Todo");
    await find("#capture-target");
    await page(() => document.querySelector("#capture-target").focus());
    await input("#capture-target", "__choice_action__:create-group");
    const activeLayer = "body > .modal-backdrop:not([inert])";
    await find(`${activeLayer} .modal h2`, "新建小组");
    const nestedBounds = await page(() => {
      const active = document.querySelector("body > .modal-backdrop:not([inert])");
      const backdrop = active?.getBoundingClientRect();
      const modal = active?.querySelector(".modal")?.getBoundingClientRect();
      return backdrop && modal ? {
        backdrop: { width: backdrop.width, height: backdrop.height },
        modal: { left: modal.left, top: modal.top, right: modal.right, bottom: modal.bottom, width: modal.width, height: modal.height },
        innerWidth,
        innerHeight,
      } : null;
    });
    assert(nestedBounds, "Expected nested GroupFormModal backdrop and dialog");
    assert(nestedBounds.backdrop.width >= nestedBounds.innerWidth - 1 && nestedBounds.backdrop.height >= nestedBounds.innerHeight - 1);
    assert(nestedBounds.modal.width > 0 && nestedBounds.modal.height > 0 &&
      nestedBounds.modal.left >= 0 && nestedBounds.modal.top >= 0 &&
      nestedBounds.modal.right <= nestedBounds.innerWidth && nestedBounds.modal.bottom <= nestedBounds.innerHeight);
    const groupName = 'input[placeholder="推理优化"]';
    const groupLead = 'select[aria-labelledby="group-lead-label"]';
    await input(groupName, "待配置的小组");
    await page((groupLead) => document.querySelector(groupLead).focus(), groupLead);
    const groupScroll = await page(() => {
      const body = document.querySelector(".modal-body");
      body.scrollTop += 25;
      return body.scrollTop;
    });
    await input(groupLead, "__choice_action__:create-agent");
    await find(`${activeLayer} .modal h2`, "新建 Agent");
    await focused(`${activeLayer} input[placeholder="例如：小研"]`);
    const blur = await page(() => matchMedia("(prefers-reduced-transparency: reduce), (forced-colors: active)").matches
      ? "none" : "blur(6px)");
    assert.deepEqual(await page(() => [...document.querySelectorAll("body > .modal-backdrop")].map((layer) => {
      const style = getComputedStyle(layer);
      return [layer.inert, style.visibility, style.backdropFilter];
    })), [[true, "hidden", "none"], [true, "hidden", "none"], [false, "visible", blur]]);
    assert.equal(await page(() => {
      const preview = document.createElement("dialog");
      document.body.append(preview);
      preview.showModal();
      const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      preview.dispatchEvent(event);
      preview.close();
      preview.remove();
      return event.defaultPrevented;
    }), false, "An open native dialog gets first use of Escape");
    await key(`${activeLayer} .close`, { key: "Escape" });
    await find(`${activeLayer} .modal h2`, "新建小组");
    assert.equal(await field(groupName), "待配置的小组");
    await focused(groupLead);
    assert.equal(await page(() => document.querySelector(".modal-body").scrollTop), groupScroll);
    await key(`${activeLayer} .close`, { key: "Escape" });
    await find(`${activeLayer} .todo-create h2`, "新建 Todo");
    await focused("#capture-target");
    await input(todoTitle, "优化响应延迟");
    await click(".capture-options-toggle", "更多选项");
    await find(".capture-criteria-hint", "将使用建议");
    await click(".capture-criteria-action", "留空");
    await find(".capture-criteria-hint", "已留空");
    assert.equal(await page((selector) => document.querySelector(selector).getAttribute("data-placeholder"), captureCriteria), "怎样算做完？");
    await click(".capture-criteria-action", "使用建议");
    await find(".capture-criteria-hint", "将使用建议");
    assert.match(await page((selector) => document.querySelector(selector).getAttribute("data-placeholder"), captureCriteria), /基线对比/);
    await input(todoTitle, "");
    await key(".todo-create .close", { key: "Escape" });
    await modalClosed();
    await click(".todo-copy-actions button", "发布副本");
    await input("#publish-copy-space", "team");
    await input("#publish-copy-project", "feishu");
    await find(".capture-sharing-note", "客户端团队");
    assert.equal(await page(() =>
      Boolean(document.querySelector('#publish-copy-project option[value="archived"]'))), false);
    await input("#publish-copy-title", "共享版 SSH 回归");
    await click(`${dialog} label`, "包含完成标准");
    await input(`${dialog} [aria-label="完成标准"][data-markdown-input]`, "共享验收");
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
    await click(".todo-copy-actions button", "打开共享副本");
    await find(".space-list .todo-row[aria-current=true]", "共享版 SSH 回归");
    await page(() => { window.projectFixture.copyListFails = true; });
    await project("Agenta 发版");
    await find(".todo-heading", "补 SSH 断线测试");
    await click(".todo-copy-actions button", "重试加载共享副本");
    await find(".todo-copy-actions button", "打开共享副本");
    assert.equal((await calls("todo.publishCopy")).length, 1);

    await click(teamProjects, "共享待办");
    await find(`${teamProjects}[aria-current=page]`, "共享待办");
    await click(teamProjects, "飞书接入");
    await find(`${teamProjects}[aria-current=page]`, "飞书接入");
    // The standalone shell test also runs before the collaborating branch is merged.
    if (process.env.AGENTA_TEST_PROJECT_SPACES === "1") {
      await find(".space-heading h1", "客户端团队 / 飞书接入");
      await click(".space-list .todo-row", "接入消息来源");
      await click(teamProjects, "共享待办");
      await find(".space-heading h1", "客户端团队 / 共享待办");
      await click(".space-list .todo-row", "团队公共事项");
      await click(teamProjects, "飞书接入");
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
    assert.deepEqual(created.map(({ description }) => description), ["", createOnlyPrompt, legacyPrompt, "个人快录任务"]);
    assert.deepEqual(await calls("session.create"), []);

    await project("Agenta 发版");
    await click(".list-create-action", "新建 Todo");
    await focused(todoTitle);
    const contextBottoms = await page(() => [".todo-create .capture-project strong", "#capture-workspace", "#capture-target"]
      .map((selector) => document.querySelector(selector).getBoundingClientRect().bottom));
    assert.ok(Math.max(...contextBottoms) - Math.min(...contextBottoms) <= 1, "Project, directory and owner share a row");
    const markdownUrl = `https://example.test/issues/1234567890?query=${"status%3Aopen%26label%3A".repeat(6)}end`;
    const extraPrompt = `${markdownUrl} **重点**`;
    await input(todoPrompt, markdownUrl);
    await insertText(todoPrompt, " **重点**");
    await find(`${todoPrompt} strong`, "重点");
    assert.equal(await field(todoPrompt), extraPrompt);
    assert.equal(await page((selector) => document.querySelector(selector)?.querySelector("strong")?.textContent, todoPrompt), "重点");
    assert.equal(await page((selector, url) => document.querySelector(selector)?.textContent.includes(url), todoPrompt, markdownUrl), true);
    assert.equal(await disabled(todoSubmit), true, "An initial prompt alone does not create a Todo");
    const pasted = `${"🧪".repeat(81)}\n第一段\n末行`;
    await page((selector) => document.querySelector(selector).focus(), todoTitle);
    await window.webContents.insertText(pasted);
    await find(".capture-title-count", "81/80 字");
    await find(".capture-title-validation [role=alert]", "标题须为单行，最多 80 个字符");
    assert.equal(await field(todoTitle), pasted);
    assert.equal(await disabled(todoSubmit), true);
    await input("#capture-target", "maintenance");
    await click(".capture-options-toggle", "更多选项");
    await find(captureCriteria);
    await insertText(captureCriteria, "1. ");
    await insertText(captureCriteria, "同时核对日志");
    await find(`${captureCriteria} ol li`, "同时核对日志");
    await key(captureCriteria, { key: "Enter" });
    await insertText(captureCriteria, "检查退出码");
    await find(`${captureCriteria} ol li`, "检查退出码");
    assert.deepEqual(await page((selector) => {
      const element = document.querySelector(selector);
      return [element.querySelectorAll("ol").length, element.querySelectorAll("li").length];
    }, captureCriteria), [1, 2]);
    assert.equal(await field(captureCriteria), "1. 同时核对日志\n2. 检查退出码");
    await click(".todo-create .capture-footer button", "取消");
    await modalClosed();

    await click(".list-create-action", "新建 Todo");
    assert.equal(await field(todoTitle), pasted);
    assert.equal(await field(todoPrompt), extraPrompt);
    assert.equal(await field("#capture-target"), "maintenance");
    assert.equal(await field(captureCriteria), "1. 同时核对日志\n2. 检查退出码");
    await find(".capture-options-summary", "同时核对日志");
    await click(".capture-title-validation button", "将全文移入初始提示词");
    assert.equal(await field(todoTitle), `${"🧪".repeat(79)}…`);
    assert.equal(await disabled(todoSubmit), false);
    const mergedPrompt = `${pasted}\n\n${extraPrompt}`;
    assert.equal(await field(todoPrompt), mergedPrompt);
    await input(todoTitle, "核对完整的开工指令");
    await key(todoTitle, { key: "Enter", keyCode: 229 });
    await key(todoPrompt, { key: "Enter", metaKey: true, isComposing: true });
    assert.equal(await field(todoPrompt), mergedPrompt, "IME Enter must not change the prompt");
    await key(todoPrompt, { key: "Enter" });
    assert.equal((await calls("todo.create")).length, created.length);
    const submittedPrompt = `${mergedPrompt}\n`;
    assert.equal(await field(todoPrompt), submittedPrompt);
    await click(".todo-create .capture-actions button", "创建并开始");
    await find(".todo-row", "核对完整的开工指令");
    const started = (await calls("todo.create")).at(-1);
    assert.equal(started.title, "核对完整的开工指令");
    assert.equal(started.description, submittedPrompt);
    assert.equal(started.doneWhen, "1. 同时核对日志\n2. 检查退出码");
    assert.equal(started.groupId, "maintenance");
    assert.deepEqual(started.workspaceIds, ["repo"]);
    const startedId = await page((requestId) => window.projectFixture.snapshot.todos
      .find((todo) => todo.requestId === requestId).id, started.requestId);
    assert.deepEqual(await calls("session.create"), [{ todoId: startedId, requestId: started.requestId }]);

    await click(".list-create-action", "新建 Todo");
    await input(todoTitle, "/in");
    await find(".capture-command-menu [role=option]", "/inbox");
    await key(todoTitle, { key: "Tab" });
    assert.equal(await field(todoTitle), "/inbox ");
    await input(todoTitle, "/inbox 留待分拣");
    const inboxPrompt = `${markdownUrl} **分拣**`;
    await input(todoPrompt, markdownUrl);
    await insertText(todoPrompt, " **分拣**");
    await find(`${todoPrompt} strong`, "分拣");
    assert.equal(await field(todoPrompt), inboxPrompt);
    await key(todoTitle, { key: "Enter" });
    await modalClosed();
    const inboxRequests = await calls("inbox.capture");
    assert.equal(inboxRequests.length, 1);
    const [{ requestId, ...captured }] = inboxRequests;
    assert.ok(requestId);
    assert.deepEqual(captured, { text: `留待分拣\n\n${inboxPrompt}`, workspaceId: null, kind: "manual" });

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
      await input("#capture-shared-criteria", "**收到消息**");
      await click(".capture-footer button[type=submit]", "保存到共享项目");
      await find(".capture-project", "个人待办");
      assert.deepEqual(await calls("space.todoCreate"), [
        { spaceId: "team", projectId: "feishu", title: "共享快录任务", description: "共享快录任务", doneWhen: "**收到消息**" },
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
      await find(`${teamProjects}[aria-current=page]`, "飞书接入");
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
    const todayLink = '.side-item[data-tooltip="今日"]';
    const upcomingLink = '.side-item[data-tooltip="接下来"]';
    const agendaTitles = () => page(() => [...document.querySelectorAll(".space-agenda .todo-title")].map((row) => row.textContent));
    await click(todayLink);
    await find(".todo-row", "个人待处理事项");
    await find(`${agenda} summary`, "我负责的协作 Todo");
    const reads = (await calls("space.get")).length;
    assert.deepEqual(await agendaTitles(), []);
    assert.equal(await page(() => document.querySelector(".list-count").textContent), "1 项");
    await click(`${agenda} summary`);
    await find(`${agenda} [aria-label="已安排跟进"] .todo-row`, "今天跟进接入");
    await find(`${agenda} [aria-label="已过期的跟进"] .todo-row`, "昨日跟进仍在等待");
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
    assert.deepEqual(await agendaTitles(), ["明天跟进客户"]);
    await click(`${agenda} .todo-row`, "明天跟进客户");
    await find(".space-list .todo-row[aria-current=true]", "明天跟进客户");
    await find(".space-heading h1", "客户端团队 / 共享待办");

    await project("Agenta 发版");
    await click(".todo-row", "补 SSH 断线测试");
    await find(".todo-row[aria-current=true]", "补 SSH 断线测试");
    await click(".side-manage", "新建个人项目");
    await find("#personal-project-directory-hint", "未关联目录，开工时使用临时目录。");
    assert.equal(await field("#personal-project-directory"), "");
    assert.equal(await page(() => [...document.querySelectorAll("[role=dialog] button")].some((b) => b.textContent.includes("添加执行目录"))), false);
    assert.equal(await page(() => Boolean(document.querySelector('#personal-project-directory option[value="__choice_action__:add-directory"]'))), true);
    assert.equal(await page(() => Boolean(document.querySelector('#personal-project-group option[value="__choice_action__:create-group"]'))), true);
    assert.equal(await page(() => Boolean(document.querySelector('#personal-project-group option[value="__choice_action__:create-agent"]'))), true);
    verified("01", "unbound project explains temporary execution");
    await input("#personal-project-name", "Agenta 发版");
    await input("#personal-project-directory", "repo");
    await input("#personal-project-group", "maintenance");
    await submitProject("创建项目");
    await find(".side-item[aria-current=page]", "Agenta 发版 (2)");
    assert.deepEqual((await calls("project.create")).at(-1), {
      name: "Agenta 发版", workspaceId: "repo", defaultGroupId: "maintenance",
    });
    await newTodo("Agenta 发版", "同目录第二个项目", "repo", "maintenance");
    assert.equal((await calls("todo.create")).at(-1).projectId, "project-3");
    verified("02", "creation saves directory and group before first Todo");
    await project("Agenta 发版 (1)");
    await find(".todo-row", "补 SSH 断线测试");
    assert.doesNotMatch(await listText(), /同目录第二个项目/);
    await project("Agenta 发版 (2)");
    await find(".todo-row", "同目录第二个项目");
    assert.doesNotMatch(await listText(), /补 SSH/);
    verified("03", "same-name projects sharing a directory remain individually identifiable");

    await projectSettings();
    await click(`${dialog} button`, "取消");
    await focused(".project-list-context button:first-child");
    verified("04", "cancelling settings restores focus to the trigger");

    await projectSettings();
    await input("#personal-project-name", "Agenta 发版二组");
    await page(() => {
      const fixture = window.projectFixture;
      fixture.snapshot.projects.find((project) => project.id === "project-3").defaultGroupId = "release";
      fixture.publish();
    });
    await submitProject();
    await listTitle("Agenta 发版二组");
    assert.deepEqual((await calls("project.update")).at(-1), { id: "project-3", name: "Agenta 发版二组" });
    await projectSettings();
    assert.equal(await field("#personal-project-group"), "release");
    verified("05", "rename preserves a concurrently changed binding");

    await input("#personal-project-group", "maintenance");
    await page(() => {
      const fixture = window.projectFixture;
      fixture.snapshot.groups.find((group) => group.id === "maintenance").allowedWorkspaceIds = ["other"];
      fixture.publish();
    });
    await find(`${dialog} [role=status]`, "小组无权访问此工作区");
    assert.equal(await disabled(`${dialog} button[type=submit]`), true);
    await input("#personal-project-group", "");
    await submitProject();
    await modalClosed();
    assert.deepEqual((await calls("project.update")).at(-1), { id: "project-3", defaultGroupId: null });
    verified("06", "an invalid draft binding explains the restriction and can be cleared");

    await newProject("空项目");
    await projectSettings();
    await input("#personal-project-name", "   ");
    await click(`${dialog} button`, "归档项目");
    await find(".side-archived-projects[open] .side-item[aria-current=page]", "空项目");
    assert.deepEqual((await calls("project.update")).at(-1), { id: "project-4", archived: true });
    await projectSettings();
    await click(`${dialog} button`, "恢复项目");
    await find("section[aria-label='个人空间'] .side-links > .side-entry .side-item[aria-current=page]", "空项目");
    await find(".list-create-action", "新建 Todo");
    verified("07", "archiving ignores the blank name draft and an empty project can be restored");

    await page(() => {
      const fixture = window.projectFixture;
      const model = fixture.snapshot.todos[0];
      fixture.snapshot.projects.push({ id: "historical", name: "历史项目", archived: true, isDefault: false });
      fixture.snapshot.todos.push({ ...model, id: "historical-row", title: "已归档旧任务", projectId: "historical", status: "archived" },
        { ...model, id: "done-row", title: "已完成但未归档", projectId: "historical", status: "done" });
      fixture.publish();
    });
    if (!(await page(() => document.querySelector(".side-archived-projects").open))) {
      await click(".side-archived-projects summary");
    }
    await project("历史项目");
    await find(".todo-row[aria-current=true]", "已完成但未归档");
    verified("08", "archived project opens on a non-archived Todo when available");
    await click(".todo-row", "已归档旧任务");
    await find(".todo-heading", "已归档旧任务");
    verified("19", "archived Todo rows are available in their archived project in list view");

    await page(() => { window.projectFixture.blockBootstrap = true; });
    await newProject("待同步项目");
    await find(".list-pane [role=status]", "项目已保存，等待同步。");
    assert.equal(await disabled(".list-create-action"), true);
    const creates = (await calls("project.create")).length;
    await page(() => { window.projectFixture.blockBootstrap = false; });
    await click(".list-pane [role=status] button", "刷新");
    await find(".list-create-action", "新建 Todo");
    assert.equal((await calls("project.create")).length, creates);
    verified("09", "failed refresh keeps the new project selected and retries only the read");

    await page(() => {
      const fixture = window.projectFixture;
      const parent = fixture.snapshot.todos[0];
      fixture.notifyCreated("separate-capture");
      fixture.pendingCapture = { ...parent, id: "separate-capture", title: "系统快录稍后到达", projectId: "project-3", status: "ready",
        prerequisiteIds: ["todo-2"] };
    });
    await page(() => {
      const fixture = window.projectFixture;
      fixture.snapshot.todos.push(fixture.pendingCapture);
      fixture.publish();
    });
    await listTitle("Agenta 发版二组");
    await find(".todo-row[aria-current=true]", "系统快录稍后到达");
    verified("10", "capture event arriving before the Todo resolves to its actual project");
    await click(".todo-prerequisites button", "补 SSH 断线测试");
    await listTitle("Agenta 发版");
    await find(".todo-row[aria-current=true]", "补 SSH 断线测试");
    await project("Agenta 发版二组");
    await find(".todo-row[aria-current=true]", "系统快录稍后到达");
    verified("20", "cross-project prerequisite opens within its own project");

    await page(() => {
      const fixture = window.projectFixture;
      fixture.snapshot.workspaces.unshift(
        { id: "other", name: "Agenta repo", path: "/fixture/other/agenta", kind: "repo" },
      );
      fixture.snapshot.workspaces.push({ id: "last", name: "Last directory", path: "/fixture/last", kind: "directory" });
      fixture.publish();
    });
    await click(".project-directory-link", "/fixture/agenta");
    await find(".settings-entity-row[aria-pressed=true]", "/fixture/agenta");
    await click(".settings-back");
    await listTitle("Agenta 发版二组");
    await focused(".project-directory-link");
    await find(".todo-row[aria-current=true]", "系统快录稍后到达");
    verified("11", "project directory opens the exact settings row and Back restores list and focus");

    await click(".project-directory-link");
    await find(".settings-entity-row", "/fixture/other/agenta");
    await find(".settings-entity-row", "/fixture/agenta");
    verified("12", "directory list distinguishes same-name folders by path");
    await page(() => {
      window.confirm = (message) => {
        window.projectFixture.confirmation = message;
        return window.projectFixture.confirmRemoval ?? false;
      };
    });
    await click(".settings-entity-delete");
    assert.match(await page(() => window.projectFixture.confirmation), /Agenta 发版二组/);
    assert.equal((await calls("workspace.remove")).length, 0);
    verified("13", "directory removal discloses affected projects and respects cancellation");

    await page(() => { window.projectFixture.confirmRemoval = true; });
    await click(".settings-entity-delete");
    await find(".settings-entity-row[aria-pressed=true]", "/fixture/last");
    assert.deepEqual(await calls("workspace.remove"), [{ id: "repo" }]);
    verified("14", "removing a middle directory selects its next neighbor");

    await page(() => {
      const add = document.querySelector(".settings-heading button");
      add.click();
      add.click();
    });
    assert.equal(await page(() => window.projectFixture.pickerCalls), 1);
    await page(() => window.projectFixture.finishPicker("/fixture/new"));
    await find(".settings-entity-row[aria-pressed=true]", "/fixture/new");
    assert.deepEqual(await calls("workspace.add"), [{ path: "/fixture/new", name: null }]);
    verified("15", "repeated Add clicks open one picker and send one directory write");

    await click(".settings-back");
    await click(".side-manage", "新建个人项目");
    await input("#personal-project-directory", "__choice_action__:add-directory");
    await page(() => new Promise((resolve) => {
      const tick = () => {
        if (window.projectFixture.pickerCalls === 2) resolve(true);
        else setTimeout(tick, 10);
      };
      tick();
    }));
    await page(() => window.projectFixture.finishPicker("/fixture/inline-dir"));
    await find("#personal-project-directory-hint", "/fixture/inline-dir");
    assert.ok(await field("#personal-project-directory"));
    await click(`${dialog} button`, "取消");
    await modalClosed();
    window.setSize(850, 800);
    await click('.side-nav button[aria-label="对话"]');
    await click(".list-create-action", "新对话");
    await click(".agenda-narrow-back button", "返回列表");
    await focused(".conversation-list-search input");
    verified("16", "returning from an empty conversation draft focuses conversation search");
    window.setContentSize(500, 720);
    await find('.side-entry .side-item[data-tooltip="个人待办"]');
    await page((selector) => document.querySelector(selector).focus(), spaceActions);
    await click(spaceActions);
    await click(spaceAction, "新建空间");
    await focused('input[aria-label="空间名称"]');
    await press("Escape");
    await focused(spaceActions);
    assert.equal(await page(() => {
      const nav = document.querySelector(".side-scopes");
      return nav.scrollWidth <= nav.clientWidth;
    }), true, "The compact navigation fits without horizontal scrolling");
    window.setSize(1280, 850);
    await project("Agenta 发版二组");
    await projectSettings();
    await input("#personal-project-name", "断线时的草稿");
    await page(() => window.projectFixture.goOffline());
    await find(".side-foot [role=status]", "未连接");
    assert.equal(await page((selector) => !!document.querySelector(selector), spaceActions), false);
    await find(`${dialog} [role=status]`, "连接恢复后可保存项目设置。");
    await input("#personal-project-name", "离线仍可编辑");
    assert.equal(await field("#personal-project-name"), "离线仍可编辑");
    assert.equal(await disabled(`${dialog} button[type=submit]`), true);
    await click(`${dialog} button`, "取消");
    verified("17", "offline project draft remains editable while writes stay disabled");

    const offlineCreates = (await calls("todo.create")).length;
    await click(".list-create-action", "新建 Todo");
    await input(".capture-input textarea", "断线时记录的待办");
    await find(".capture-footer [role=status]", "连接恢复后可用");
    assert.equal(await disabled(".capture-footer .primary-button"), true);
    await key(".capture-input textarea", { key: "Enter" });
    assert.equal((await calls("todo.create")).length, offlineCreates);
    assert.equal(await field(".capture-input textarea"), "断线时记录的待办");
    await click(".capture-footer button", "取消");

    await click(".side-settings");
    await find(".settings-nav-item", "运行时与账号");
    await click(".settings-nav-item", "执行目录");
    await find("[role=status]", "连接恢复后可修改执行目录。");
    assert.equal(await disabled(".settings-heading button"), true);
    assert.equal(await disabled(".settings-entity-delete"), true);
    await find(".settings-entity-row", "/fixture/new");
    await click(".settings-back");
    verified("18", "offline directories remain browsable with mutations disabled");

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
