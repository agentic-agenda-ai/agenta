const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { app, BrowserWindow } = require("electron");

const profile = mkdtempSync(join(tmpdir(), "agenta-capture-routing-"));
app.setPath("userData", profile);

function installFixture() {
  const snapshot = {
    settings: { onboarded: true, inputCommands: [
      { trigger: "/do", aliases: ["帮我做"], action: "start" },
      { trigger: "/todo", aliases: ["记一下"], action: "todo" },
    ] },
    router: { rules: [{ name: "测试", enabled: true, groupId: "match", matchKind: "keyword", matchValue: "检查" }] },
    projects: [{ id: "personal", name: "个人", isDefault: true, defaultGroupId: "fallback" }],
    groups: ["fallback", "match", "manual"].map((id) => ({ id, name: id, allowedWorkspaceIds: [] })),
    agents: [{ id: "solo", name: "Solo", runtime: "fake" }],
    workspaces: [{ id: "repo", name: "目录", path: "/fixture/repo", kind: "repo" }],
    todos: [], memberships: [], sessions: [], pendingActions: [], inbox: [], routines: [],
    memories: [], runtimes: [], machines: [], sources: [], appVersion: "test", home: "/fixture",
  };
  const fixture = window.fixture = { todos: [], sessions: [], lookups: [] };
  window.agenta = { closeCapture() {}, notifyCreated() {} };
  window.WebSocket = class {
    static CONNECTING = 0;
    static OPEN = 1;
    readyState = 0;
    constructor() {
      queueMicrotask(() => {
        this.readyState = 1;
        this.onopen?.();
        fixture.disconnect = () => { this.close(); this.onclose?.(); };
      });
    }
    close() { this.readyState = 3; }
    send(message) {
      const { id, method, params } = JSON.parse(message);
      const emit = (data) => this.onmessage?.({ data: JSON.stringify(data) });
      const reply = (result) => emit({ jsonrpc: "2.0", id, result });
      fixture.removeDefault = () => {
        snapshot.projects[0].defaultGroupId = null;
        emit({ type: "bootstrap", bootstrap: snapshot });
      };
      if (method === "app.bootstrap") return reply(snapshot);
      if (method === "router.suggest") {
        fixture.lookups.push({ ...params, finish(groupId) {
          if (groupId === "error") return emit({ jsonrpc: "2.0", id, error: { code: -32000, message: "offline" } });
          reply({ groupId, priority: "high", quadrant: "not_urgent_important",
            reason: groupId ? "命中路由规则「测试」" : "没有可用的小组" });
        } });
        return;
      }
      if (method === "workspace.branches") {
        return reply({
          current: "main",
          defaultBranch: "main",
          branches: ["main", "feature/release"],
        });
      }
      if (method === "todo.create") {
        fixture.todos.push(params);
        return reply({ id: "todo-" + fixture.todos.length, ...params });
      }
      if (method === "session.create") {
        fixture.sessions.push(params);
        return reply({ id: "session-" + fixture.sessions.length, status: "waiting_input" });
      }
      return reply(null);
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
  writeFileSync(preload, "(" + installFixture + ")()");
  const win = new BrowserWindow({ show: false, webPreferences: { preload, contextIsolation: false, backgroundThrottling: false } });
  win.webContents.session.webRequest.onBeforeRequest(({ url }, respond) => respond({ cancel: /^(https?|wss?):/.test(url) }));
  const page = (fn, ...args) => win.webContents.executeJavaScript("(" + fn + ")(..." + JSON.stringify(args) + ")");
  const wait = async (fn, ...args) => {
    const end = Date.now() + 5000;
    while (!await page(fn, ...args)) {
      if (Date.now() > end) throw new Error("Timed out waiting for " + fn);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const input = (value, selector = ".capture-input textarea") => page((value, selector) => {
    const el = document.querySelector(selector);
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value").set.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }, value, selector);
  const enter = (ctrlKey = false) => page((ctrlKey) => {
    document.querySelector(".capture-input textarea").dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", ctrlKey, bubbles: true, cancelable: true }));
  }, ctrlKey);
  const lookup = (text) => wait((text) => window.fixture.lookups.some((q) => q.text === text), text);
  const finish = (text, result, index = 0) => page((text, result, index) => {
    window.fixture.lookups.filter((q) => q.text === text)[index].finish(result);
  }, text, result, index);
  const records = () => page(() => ({ todos: window.fixture.todos, sessions: window.fixture.sessions }));
  const submitted = (count) => wait((count) => window.fixture.sessions.length === count &&
    !document.querySelector(".capture-input textarea").value, count);
  try {
    await win.loadFile(join(outDir, "index.html"), { query: { port: "1", capture: "1" } });
    await wait(() => !!document.querySelector(".capture-input textarea"));

    await input("/do 检查构建");
    await enter();
    await enter();
    await lookup("检查构建");
    assert.deepEqual(await records(), { todos: [], sessions: [] });
    await finish("检查构建", "match");
    await submitted(1);
    const first = await records();
    assert.equal(first.todos[0].groupId, "match");
    assert.equal(first.todos[0].priority, "high");
    assert.equal(first.todos[0].quadrant, "not_urgent_important");
    assert.equal(first.sessions[0].requestId, first.todos[0].requestId);

    await input("正常默认路径");
    await lookup("正常默认路径");
    await enter(true);
    await enter();
    await finish("正常默认路径", null);
    await submitted(2);
    assert.equal((await records()).todos[1].groupId, "fallback");
    assert.equal(await page(() => window.fixture.lookups.length), 2, "reuse an in-flight preview");

    await input("/do 网络异常");
    await enter();
    await lookup("网络异常");
    await finish("网络异常", "error");
    await wait(() => !!document.querySelector(".toast.error"));
    assert.equal((await records()).todos.length, 2);
    assert.equal(await page(() => document.querySelector(".capture-input textarea").value), "/do 网络异常");
    await enter();
    await wait(() => window.fixture.lookups.filter((q) => q.text === "网络异常").length === 2);
    await finish("网络异常", "match", 1);
    await submitted(3);

    await input("/do 旧文本");
    await enter();
    await lookup("旧文本");
    await input("/do 新文本");
    await finish("旧文本", "match");
    await lookup("新文本");
    await enter();
    await input("repo", "#capture-workspace");
    await finish("新文本", "match");
    await wait(() => window.fixture.lookups.some((q) => q.text === "新文本" && q.workspaceId === "repo"));
    assert.equal((await records()).todos.length, 3, "changes cancel the original start");

    await enter();
    await input("manual", "#capture-target");
    await finish("新文本", "match", 1);
    await wait(() => !document.querySelector(".capture-actions .primary-button").disabled);
    assert.equal((await records()).todos.length, 3);
    await enter();
    await submitted(4);
    assert.equal((await records()).todos[3].groupId, "manual");

    await input("agent:solo", "#capture-target");
    await input("/do 指定个人");
    await enter();
    await submitted(5);
    assert.equal((await records()).todos[4].assigneeAgentId, "solo");

    await input("/do 断线");
    await enter();
    await lookup("断线");
    await page(() => window.fixture.disconnect());
    await wait(() => window.fixture.lookups.filter((q) => q.text === "断线").length === 2);
    await finish("断线", "match", 1);
    await wait(() => document.querySelector("#capture-target").value === "match");
    assert.equal((await records()).todos.length, 5, "reconnect may refresh the preview but cannot start a task");
    await enter();
    await submitted(6);

    await input("/todo 只记录");
    await enter();
    await wait(() => window.fixture.todos.length === 7);
    assert.equal((await records()).sessions.length, 6);

    await input("/do 已失效的分派");
    await enter();
    await lookup("已失效的分派");
    await finish("已失效的分派", "removed");
    await wait(() => !document.querySelector(".capture-actions .primary-button").disabled);
    assert.equal((await records()).todos.length, 7, "an unavailable target must not silently fall back");

    await page(() => window.fixture.removeDefault());
    await wait(() => document.querySelector("#capture-target").value === "");
    await input("/do 检查发布");
    await enter();
    await lookup("检查发布");
    await finish("检查发布", "match");
    await submitted(7);
    assert.equal((await records()).todos[7].groupId, "match", "a routing rule can be the only available target");

    // Verify checkout mode & base branch selection in QuickCapture for a Git repo workspace.
    await input("repo", "#capture-workspace");
    await wait(() => Boolean(document.querySelector('[data-todo-checkout-mode="worktree"]')));
    await page(() => { document.querySelector('[data-checkout-option="local"]').click(); });
    await wait(() => Boolean(document.querySelector('[data-todo-checkout-mode="local"]')));
    await input("/todo 直接本地目录执行");
    await enter();
    await wait(() => window.fixture.todos.length === 9);
    assert.equal((await records()).todos[8].checkoutMode, "local");
    assert.equal((await records()).todos[8].baseBranch, undefined);

    await input("repo", "#capture-workspace");
    await wait(() => Boolean(document.querySelector('[data-checkout-option="worktree"]')));
    await page(() => {
      document.querySelector('[data-checkout-option="worktree"]').click();
    });
    await wait(() => Boolean(document.querySelector('[data-todo-checkout-mode="worktree"]')));
    await wait(() => Boolean(document.querySelector("#capture-base-branch option[value='feature/release']")));
    await input("feature/release", "#capture-base-branch");
    await input("/todo 指定发布基线分支");
    await enter();
    await wait(() => window.fixture.todos.length === 10);
    assert.equal((await records()).todos[9].checkoutMode, "worktree");
    assert.equal((await records()).todos[9].baseBranch, "feature/release");

    console.log("Quick capture routing passed");
  } finally {
    win.destroy();
  }
}

app.whenReady().then(run).then(
  () => { rmSync(profile, { recursive: true, force: true }); app.exit(0); },
  (error) => { console.error(error); rmSync(profile, { recursive: true, force: true }); app.exit(1); },
);
