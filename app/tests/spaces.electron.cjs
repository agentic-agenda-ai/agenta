const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { mkdtempSync, readFileSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { createInterface } = require("node:readline");
const { app, BrowserWindow, ipcMain } = require("electron");
const { fillMarkdown } = require("./markdownField.cjs");

const root = resolve(__dirname, "../..");
const profile = mkdtempSync(join(tmpdir(), "agenta-spaces-"));
const home = join(profile, "daemon");
app.setPath("userData", join(profile, "electron"));
app.commandLine.appendSwitch("lang", "zh-CN");
app.on("window-all-closed", () => {});

let daemon, origin, port, token;
const daemonLog = [];
const windows = [];
const page = (window, fn, ...args) => window.webContents.executeJavaScript(
  `(${fn})(...${JSON.stringify(args)})`,
);

async function start() {
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => !/^(AGENTA_|LARK_|FEISHU_|CODEX_)/i.test(name)));
  Object.assign(env, {
    AGENTA_HOME: home, AGENTA_HOST: "127.0.0.1", AGENTA_PORT: String(port ?? 0),
    RUST_LOG: "agentad=info,agenta_core=info,agenta_runtime=info",
  });
  daemon = spawn(process.env.AGENTA_AGENTAD_BIN || join(root, "target/debug/agentad"), { env });
  const lines = createInterface({ input: daemon.stdout });
  const record = (line) => {
    daemonLog.push(line);
    if (daemonLog.length > 80) daemonLog.shift();
  };
  createInterface({ input: daemon.stderr }).on("line", record);
  lines.on("line", record);
  const ready = await new Promise((resolve, reject) => {
    daemon.once("error", reject);
    daemon.once("exit", (code, signal) => reject(new Error(`Space Hub exited before ready (${code ?? signal})`)));
    lines.on("line", (line) => {
      if (line.startsWith("AGENTAD_READY ")) resolve(JSON.parse(line.slice("AGENTAD_READY ".length)));
    });
  });
  ({ port } = ready);
  token = readFileSync(join(home, "auth.token"), "utf8").trim();
  origin = `http://127.0.0.1:${port}`;
}

const request = (path, credential, body) => fetch(origin + path, {
  method: "POST",
  headers: { Authorization: "Bearer " + credential, "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

async function rpc(method, params = {}) {
  const payload = await (await request("/rpc", token, { id: 1, jsonrpc: "2.0", method, params })).json();
  assert.ifError(payload.error?.message);
  return payload.result;
}

function windowFor(partition, preload) {
  const window = new BrowserWindow({
    show: false, width: 1400, height: 900,
    webPreferences: { partition, preload, contextIsolation: true, sandbox: false, backgroundThrottling: false },
  });
  window.webContents.on("console-message", ({ level, message }) => {
    if (level === "error") console.error("Renderer:", message);
  });
  windows.push(window);
  return window;
}

async function find(window, selector, text = "", action) {
  await page(window, (selector, text, action) => new Promise((resolve, reject) => {
    const observer = new MutationObserver(check);
    const timeout = setTimeout(() => {
      observer.disconnect();
      reject(new Error(`Missing ${selector} ${text}\n${document.body.innerText}`));
    }, 12000);
    function check() {
      const element = Array.from(document.querySelectorAll(selector)).find((entry) =>
        (entry.getClientRects().length || entry.matches("option:checked")) && entry.textContent.includes(text) && (!action || !entry.matches(":disabled")));
      if (!element) return;
      observer.disconnect();
      clearTimeout(timeout);
      if (action === "click") element.click();
      resolve();
    }
    observer.observe(document.body, { subtree: true, attributes: true, childList: true, characterData: true });
    check();
  }), selector, text, action);
}
const click = (window, selector, label = "") => find(window, selector, label, "click");

async function input(window, selector, value) {
  await find(window, selector, "", "input");
  const isMarkdown = await page(window, (selector, value) => {
    const element = document.querySelector(selector);
    if (element.hasAttribute("data-markdown-value")) return true;
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value").set.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
    return false;
  }, selector, value);
  if (isMarkdown) await page(window, fillMarkdown, selector, value);
}

async function clipboardFixture(window) {
  await page(window, () => {
    let copied = "";
    Object.defineProperty(navigator, "clipboard", { value: {
      async writeText(text) { copied = text; },
      async readText() { return copied; },
    } });
  });
}

// Keep the real Hub for writes. Perturb only matching renderer reads.
async function boardReplies(window) {
  await page(window, () => {
    const send = WebSocket.prototype.send;
    const changes = new WeakMap();
    WebSocket.prototype.send = function (body) {
      const { method, id } = JSON.parse(body);
      if (window.teamSpaceReply && method === "space.get") {
        if (!changes.has(this)) {
          const edits = new Map();
          const receive = this.onmessage;
          this.onmessage = (event) => {
            const reply = JSON.parse(event.data);
            const change = edits.get(reply.id);
            if (!change) return receive.call(this, event);
            edits.delete(reply.id);
            if (reply.result) change(reply);
            return receive.call(this, new MessageEvent("message", { data: JSON.stringify(reply) }));
          };
          changes.set(this, edits);
        }
        changes.get(this).set(id, window.teamSpaceReply);
      }
      return send.call(this, body);
    };
  });
}

async function run() {
  app.dock?.hide();
  ipcMain.handle("agenta:port", () => port);
  ipcMain.handle("agenta:token", () => token);
  await start();
  assert.deepEqual(await rpc("space.list"), []);
  const onboarding = await rpc("app.completeOnboarding", { runtime: "fake", model: "fake-smart", effort: "medium", agentName: "Fake" });
  const personal = await rpc("todo.create", { title: "Personal fixture", doneWhen: "Ordinary criteria", status: "ready" });
  const personalSession = await rpc("session.create", { todoId: personal.id, initialPrompt: "Do the fixture task" });

  const owner = windowFor("owner", join(root, "app/electron/preload.cjs"));
  const guest = windowFor("guest");
  const isolated = windowFor("isolated");
  await owner.loadFile(join(root, "app/dist/index.html"));
  await clipboardFixture(owner);
  await boardReplies(owner);
  await find(owner, '[data-connection="online"]');
  const ownerButton = (text) => click(owner, ".spaces-view button", text);
  const ownerTodo = (text) => click(owner, ".space-list .todo-row", text);
  const manage = () => ownerButton("管理空间");
  const ownerTodos = () => click(owner, ".space-header button", "返回 Todo");
  const spaceToggle = (name) => `button.side-space-toggle[data-tooltip="${name}"]`;
  const spaceProjects = (name) => `.side-space:has(${spaceToggle(name)}) .side-space-projects .side-item`;
  const spaceActions = '.side-collection[aria-busy=false] .space-sidebar-actions button[aria-haspopup=menu]';
  async function spaceAction(label) {
    await click(owner, spaceActions);
    await click(owner, ".space-sidebar-actions [role=menuitem]", label);
  }
  const defaultProjectName = ({ projects, defaultProjectId }) =>
    defaultProjectId ? projects.find(({ id }) => id === defaultProjectId).name : "共享待办";
  const openDefaultProject = (snapshot) => click(owner, spaceProjects(snapshot.name), defaultProjectName(snapshot));
  const search = ".space-list input[type=search]";
  const stage = ".space-list-filters select";
  const rowTitles = () => page(owner, () => [...document.querySelectorAll(".space-list .todo-title")].map((row) => row.textContent));
  const focused = (selector) => page(owner, (selector) => document.activeElement.matches(selector), selector);
  const checked = (id) => console.log(`TEAM-${id} passed`);
  const assertScope = async (name, absent) => {
    await find(owner, ".spaces-view h1", name);
    await find(owner, ".space-list");
    assert.ok(!(await page(owner, () => document.querySelector(".space-list").textContent)).includes(absent));
  };
  async function createSpace(name) {
    await spaceAction("新建空间");
    await input(owner, "input[aria-label='空间名称']", name);
    await click(owner, ".modal button[type=submit]", "创建空间");
    await find(owner, ".spaces-view h1", name);
    await find(owner, `${spaceToggle(name)}[aria-expanded=true]:not([aria-current])`, name);
    await find(owner, ".space-list");
    const spaces = await rpc("space.list");
    return spaces.find((space) => space.name === name);
  }
  async function ownerCreateTodo(title) {
    await ownerButton("新建 Todo");
    await input(owner, "input[name=title]", title);
    await input(owner, '[data-markdown-input][aria-label="完成标准"]', "Run the check");
    await ownerButton("创建 Todo");
    await find(owner, ".space-detail h2", title);
  }

  async function twoPerson(snapshot) {
    if (!snapshot.defaultProjectId) return;
    await rpc("space.projectUpdate", {
      spaceId: snapshot.id, projectId: snapshot.defaultProjectId, reviewPolicy: "two_person",
    });
    await ownerButton("刷新");
  }

  async function legacyDispatchGroup(name) {
    await ownerButton("管理小组");
    await input(owner, "input[aria-label='小组名称']", name);
    await ownerButton("新建小组");
    await find(owner, ".space-group strong", name);
    await click(owner, ".space-group input[type=checkbox]");
    await ownerButton("保存小组成员");
    await find(owner, ".space-refresh", "刷新", "input");
    await ownerTodos();
  }

  await page(owner, () => {
    window.teamSpaceReply = ({ result }) => { delete result.projects; delete result.defaultProjectId; };
  });
  const space = await createSpace("Design");
  await find(owner, `${spaceProjects(space.name)}[aria-current=page]`, "共享待办");
  const design = await rpc("space.get", { spaceId: space.id });
  const hasProjects = Boolean(design.defaultProjectId);
  if (process.env.AGENTA_REQUIRE_SPACE_PROJECTS) assert.ok(hasProjects, "Run against the project-enabled daemon");
  if (hasProjects) {
    assert.equal(await page(owner, () => document.querySelector(".space-header select")), null);
    await ownerButton("新建 Todo");
    await input(owner, ".space-detail input[name=title]", "First draft in the empty project");
    await page(owner, () => { delete window.teamSpaceReply; });
    await ownerButton("刷新");
    await find(owner, ".space-header select");
    assert.equal(await page(owner, () => document.querySelector(".space-detail input[name=title]")?.value),
      "First draft in the empty project");
    checked("19");
    await page(owner, () => { window.confirm = () => true; });
    await click(owner, ".space-detail button", "取消");
  }
  if (process.env.AGENTA_TEAM_EMPTY_PROJECT_ONLY) return;
  await twoPerson(design);
  await ownerCreateTodo("Shared fixture");
  await ownerCreateTodo("Companion fixture");
  assert.equal(await focused(".space-todo-heading h2"), true);
  await input(owner, search, "  COMPANION ");
  assert.deepEqual(await rowTitles(), ["Companion fixture"]);
  await input(owner, search, "run the check");
  assert.deepEqual((await rowTitles()).sort(), ["Companion fixture", "Shared fixture"]);
  await input(owner, search, "nothing matches");
  await find(owner, ".space-list .space-note", "没有符合筛选条件的 Todo");
  await input(owner, search, "");
  checked("02");
  await input(owner, stage, "done");
  assert.deepEqual(await rowTitles(), []);
  await input(owner, stage, "open");
  assert.deepEqual((await rowTitles()).sort(), ["Companion fixture", "Shared fixture"]);
  await ownerButton("全部 Todo");
  checked("03");
  await ownerButton("新建 Todo");
  assert.equal(await focused(".space-detail input[name=title]"), true);
  checked("05");
  await input(owner, ".space-detail input[name=title]", "  ");
  await ownerButton("创建 Todo");
  assert.equal(await page(owner, () => document.querySelector(".space-detail input[name=title]").validity.customError), true);
  assert.equal((await rpc("space.get", { spaceId: space.id })).todos.length, 2);
  checked("06");
  await input(owner, ".space-detail input[name=title]", "Park this new Todo");
  await manage();
  await ownerTodos();
  assert.equal(await page(owner, () => document.querySelector(".space-detail input[name=title]").value), "Park this new Todo");
  await page(owner, () => { window.confirm = () => true; });
  await click(owner, ".space-detail button", "取消");
  await ownerTodo("Companion fixture");
  await input(owner, ".space-detail input[name=title]", "Discard this edit");
  await click(owner, ".space-detail button", "放弃修改");
  assert.equal(await page(owner, () => document.querySelector(".space-detail input[name=title]").value), "Companion fixture");
  checked("07");
  await input(owner, ".space-detail input[name=title]", "Keep after conflict");
  const conflictTodo = (await rpc("space.get", { spaceId: space.id })).todos.find((todo) => todo.title === "Companion fixture");
  await rpc("space.todoUpdate", { spaceId: space.id, todoId: conflictTodo.id, version: conflictTodo.version, description: "Changed remotely" });
  await click(owner, ".space-todo-actions button", "保存");
  await find(owner, ".space-note[role=alert]", "Todo 已更新，当前草稿仍保留");
  assert.equal(await page(owner, () => document.querySelector(".space-detail input[name=title]").value), "Keep after conflict");
  await ownerButton("放弃草稿并刷新");
  await find(owner, '.space-detail [data-markdown-input][aria-label="描述"]', "Changed remotely");
  checked("08");
  const other = await createSpace("Other");
  const otherSnapshot = await rpc("space.get", { spaceId: other.id });
  const otherProjects = spaceProjects(other.name);
  const otherToggle = spaceToggle(other.name);
  const currentTodo = ".space-list .todo-row[aria-current=true]";
  await find(owner, `${otherProjects}[aria-current=page]`, defaultProjectName(otherSnapshot));
  await twoPerson(otherSnapshot);
  await ownerCreateTodo("Other space fixture");
  await assertScope("Other", "Shared fixture");

  await click(owner, otherToggle);
  await find(owner, `${otherToggle}[aria-expanded=false]:not([aria-current])`);
  assert.equal(await page(owner, (selector) => [...document.querySelectorAll(selector)]
    .some((row) => row.getClientRects().length), otherProjects), false);
  await find(owner, spaceProjects(design.name), defaultProjectName(design));
  await find(owner, currentTodo, "Other space fixture");
  await click(owner, otherToggle);
  await find(owner, `${otherToggle}[aria-expanded=true]:not([aria-current])`);
  await find(owner, `${otherProjects}[aria-current=page]`, defaultProjectName(otherSnapshot));
  await find(owner, currentTodo, "Other space fixture");

  const designManage = '.side-space button.side-space-manage[aria-label="Design · 成员与设置"]';
  await find(owner, designManage);
  assert.equal(await page(owner, (selector) => {
    const button = document.querySelector(selector);
    button.focus();
    return document.activeElement === button && button.tabIndex === 0;
  }, designManage), true);
  await click(owner, designManage);
  await find(owner, ".space-heading h1", "Design");
  await find(owner, ".space-heading .settings-row-meta", "成员与设置");
  await find(owner, '.space-management [data-section="members"] h2', "成员");
  await find(owner, ".space-header button", "返回 Todo");
  await openDefaultProject(design);
  await assertScope("Design", "Other space fixture");
  await find(owner, `${spaceProjects(design.name)}[aria-current=page]`, defaultProjectName(design));
  await openDefaultProject(otherSnapshot);
  await ownerTodo("Other space fixture");
  await assertScope("Other", "Shared fixture");
  const personalEntry = await page(owner, () => document.querySelector('.side-item[data-tooltip="个人待办"]') ? "个人待办" : "临时工作区");
  await click(owner, `.side-item[data-tooltip="${personalEntry}"]`);
  await find(owner, ".todo-main .todo-row", "Personal fixture");
  assert.equal(await page(owner, () => document.querySelector(".spaces-view")), null);
  await openDefaultProject(design);
  await assertScope("Design", "Personal fixture");
  await find(owner, ".titlebar-capture", "个人快速录入");
  await spaceAction("加入空间");
  await find(owner, "#join-space-invite");
  await input(owner, "#join-space-invite", "    ");
  await click(owner, ".modal button[form='join-space-form']", "加入");
  await find(owner, "#join-space-error", "请输入有效");
  assert.equal(await focused("#join-space-invite"), true);
  assert.equal(await page(owner, () => document.querySelector("#join-space-invite").getAttribute("aria-invalid")), "true");
  checked("13");
  await input(owner, "#join-space-invite", "not an invitation");
  await click(owner, ".modal button[aria-pressed=false]", "显示邀请链接");
  assert.equal(await page(owner, () => document.querySelector("#join-space-invite").type), "text");
  await click(owner, ".modal button[aria-pressed=true]", "显示邀请链接");
  assert.equal(await page(owner, () => document.querySelector("#join-space-invite").type), "password");
  checked("14");
  await click(owner, ".modal button[form='join-space-form']", "加入");
  await find(owner, "#join-space-error", "请输入有效");
  assert.equal(await focused("#join-space-invite"), true);
  assert.equal(await page(owner, () => document.querySelector("#join-space-invite").value), "not an invitation");
  checked("15");
  await click(owner, ".modal button", "取消");
  await ownerTodo("Shared fixture");
  await find(owner, ".space-dispatch", hasProjects ? "可先自己推进" : "接入团队 Agent 后即可派工");
  await click(owner, ".space-dispatch button", hasProjects ? "执行成员" : "接入 Agent");
  await find(owner, '.space-management [data-section="agents"]', hasProjects ? "添加我的 Agent" : "接入我的 Agent");
  await find(owner, '.space-management [data-section="agents"]', "复制 Agent 接入邀请");
  await ownerTodos();
  await manage();
  await input(owner, "input[aria-label='成员显示名']", "Alex");
  await page(owner, () => {
    const write = navigator.clipboard.writeText;
    navigator.clipboard.writeText = async () => {
      navigator.clipboard.writeText = write;
      throw new Error("Clipboard access denied for this attempt");
    };
    window.teamSpaceReply = (reply) => {
      delete reply.result;
      reply.error = { code: -32000, message: "无法连接协作空间服务器" };
    };
  });
  await ownerButton("邀请并复制链接");
  await find(owner, ".toast", "复制失败");
  await ownerButton("再次复制上次邀请");
  await find(owner, ".toast", "邀请链接已复制");
  await page(owner, () => { delete window.teamSpaceReply; });
  await find(owner, ".space-management [role=status]", "此邀请仅在当前设备有效");
  const invitation = new URL(await page(owner, () => navigator.clipboard.readText()));
  checked("12");
  assert.equal(invitation.origin, origin);
  assert.equal(invitation.pathname, "/spaces/" + space.id);
  assert.equal(invitation.searchParams.get("project"), design.defaultProjectId ?? null);
  await ownerTodos();
  await ownerTodo("Shared fixture");

  await isolated.loadURL(origin + invitation.pathname);
  await find(isolated, "#error", "邀请或访问凭证已失效");
  await guest.loadURL(invitation.href);
  await find(guest, "#invitation", "加入整个协作空间");
  assert.equal(await page(guest, () => location.hash), "");
  await click(guest, "#join");
  await find(guest, "#identity", "Alex · 成员");
  await find(guest, "#todos button", "Companion fixture");
  const credential = await page(guest, () => localStorage.getItem("agenta:space:member:" + location.pathname));
  assert.ok(credential && credential !== token);
  assert.equal((await request(invitation.pathname + "/join", invitation.hash.slice(1), {})).status, 401);
  assert.equal((await request("/spaces/" + other.id + "/rpc", credential, { method: "space.get" })).status, 401);
  assert.equal((await request("/rpc", credential, { id: 1, jsonrpc: "2.0", method: "todo.list" })).status, 401);
  const guestText = await page(guest, () => document.body.innerText);
  for (const absent of ["Personal fixture", "Other space fixture", invitation.hash.slice(1), credential, token]) {
    assert.ok(!guestText.includes(absent), "Guest exposed data outside its workbench");
  }
  await guest.loadURL(origin + invitation.pathname);
  await find(guest, "#identity", "Alex · 成员");

  const joinedSpace = await rpc("space.get", { spaceId: space.id });
  const invitedMember = joinedSpace.members.find((member) => member.name === "Alex");
  if (hasProjects) {
    // Seed the assignee for the cross-renderer draft and review scenario.
    const todo = joinedSpace.todos.find(({ title }) => title === "Shared fixture");
    await rpc("space.todoUpdate", { spaceId: space.id, todoId: todo.id, version: todo.version, assigneeId: invitedMember.id });
    await ownerButton("刷新");
  } else {
    await ownerButton("刷新");
    await find(owner, ".space-detail select[name=assignee]", "Alex", "input");
    await input(owner, ".space-detail select[name=assignee]", invitedMember.id);
    await click(owner, ".space-todo-actions button", "保存");
  }
  await find(owner, ".space-todo-heading .settings-row-meta", "Alex");
  await click(guest, "#refresh");

  await input(owner, ".space-detail input[name=title]", "Unsaved owner draft");
  await manage();
  await ownerTodos();
  assert.equal(await page(owner, () => document.querySelector(".space-detail input[name=title]").value), "Unsaved owner draft");
  await page(owner, () => { window.confirm = () => false; });
  await openDefaultProject(otherSnapshot);
  await assertScope("Design", "Other space fixture");

  await click(guest, "#todos button", "Shared fixture");
  const edited = "Shared fixture <img src=x onerror=alert(1)>";
  await input(guest, "#todo-form input[name=title]", edited);
  await click(guest, "#start");
  await find(guest, "#todo-status", "进行中");
  assert.equal(await page(guest, () => document.querySelectorAll("#todos img, #detail img").length), 0);
  await find(owner, ".todo-inline-error", "Todo 已更新，当前草稿仍保留");
  assert.equal(await page(owner, () => document.querySelector(".space-detail input[name=title]").value), "Unsaved owner draft");
  const conflict = await page(owner, () => ({
    boards: document.querySelectorAll(".spaces-view .space-board").length,
    actions: [...document.querySelectorAll(".space-detail .space-todo-actions button")].map((button) => ({
      value: button.value,
      disabled: button.disabled,
    })),
  }));
  assert.deepEqual(conflict, {
    boards: 1,
    actions: [
      { value: "", disabled: true },
      { value: "in_progress", disabled: true },
    ],
  });
  await ownerButton("放弃草稿并刷新");
  await find(owner, ".space-detail h2", edited);
  await input(guest, "#todo-form textarea[name=result]", "First result");
  await click(guest, "#submit-review");
  await find(guest, "#own-submission", "等待其他成员验收");
  await find(owner, ".space-list-top button", "待验收 · 1");
  await ownerButton("待验收 · 1");
  await find(owner, ".space-detail", "First result");
  await input(owner, '.space-detail [data-markdown-input][aria-label="验收意见"]', "Add the receipt");
  await ownerButton("刷新");
  assert.equal(await page(owner, () => document.querySelector(
    '.space-detail [data-markdown-input][aria-label="验收意见"]')?.getAttribute("data-markdown-value")), "Add the receipt");
  await ownerButton("要求修改");
  await click(guest, "#refresh");
  await find(guest, "#previous-feedback", "Add the receipt");

  await input(owner, '.space-detail [data-markdown-input][aria-label="描述"]', "Updated description");
  await ownerButton("提交验收");
  await find(owner, ".space-detail", "等待其他成员验收");
  await click(guest, "#refresh");
  await find(guest, "#description", "Updated description");
  await click(guest, "#approve");
  await find(guest, "#todo-status", "已完成");
  await find(owner, ".space-detail .chip", "已完成");
  await ownerButton("全部 Todo");
  const ownerState = () => rpc("space.get", { spaceId: space.id });
  assert.equal((await ownerState()).todos.find((todo) => todo.title === edited).status, "done");
  console.log("PASS: both renderers edit and review the same Todo, with stale-version and space isolation checks");

  await click(guest, "#new");
  await input(guest, "#todo-form input[name=title]", "Agent work");
  await input(guest, "#todo-form textarea[name=doneWhen]", "Return the result");
  await click(guest, "#save");
  await find(guest, "#todo-title", "Agent work");
  await clipboardFixture(guest);
  await click(guest, "#agent-invite");
  await find(guest, "#notice", "链接已复制");
  const agentInvite = new URL(await page(guest, () => navigator.clipboard.readText()));
  assert.equal(agentInvite.pathname, invitation.pathname + "/agent-accept");
  assert.equal(agentInvite.searchParams.get("project"), design.defaultProjectId ?? null);
  const registration = await request(agentInvite.pathname, agentInvite.hash.slice(1), { name: "Alex Agent", runtime: "fake", projectId: design.defaultProjectId });
  assert.equal(registration.status, 200);
  const worker = await registration.json();
  const workerCall = async (body) => {
    const response = await request(invitation.pathname + "/worker", worker.credential, body);
    assert.equal(response.status, 200);
    return (await response.json()).result;
  };
  assert.equal((await request(invitation.pathname + "/rpc", worker.credential, { method: "space.get" })).status, 401);
  await manage();
  await ownerButton("刷新");
  await find(owner, ".space-row", "Alex Agent");
  await find(owner, ".space-row", "离线");
  await workerCall({ operation: "heartbeat" });
  await ownerButton("刷新");
  await find(owner, ".space-row", "在线");
  await ownerTodos();
  await ownerTodo("Agent work");
  if (hasProjects) {
    assert.equal(await page(owner, () => document.querySelector('.space-dispatch select[aria-label="小组"]')), null);
  } else {
    await find(owner, ".space-dispatch", "创建小组");
    await legacyDispatchGroup("Design team");
  }
  await ownerTodo("Agent work");
  await find(owner, '.space-dispatch select[aria-label="Agent"] option:checked', "Alex Agent");
  assert.equal((await ownerState()).runs.length, 0);
  await ownerButton("指派执行");
  await find(owner, ".space-detail .space-row", "排队中");
  const claim = await workerCall({ operation: "claim", projectId: worker.projectId });
  assert.equal(claim.title, "Agent work");
  await workerCall({ operation: "result", runId: claim.runId, leaseId: claim.leaseId, status: "in_review", result: "Agent evidence" });
  await find(owner, ".space-list-top button", "待验收 · 1");
  await ownerButton("待验收 · 1");
  await find(owner, ".space-detail", "Agent evidence");
  await ownerButton("验收并完成");
  await find(owner, ".space-detail .chip", "已完成");
  console.log("PASS: guest Agent invite, online/offline, explicit desktop dispatch, worker result, and owner acceptance");

  await click(guest, "#refresh");
  await click(guest, "#new");
  await input(guest, "#todo-form input[name=title]", "Review from departing member");
  await input(guest, "#todo-form textarea[name=doneWhen]", "Review the handoff");
  await click(guest, "#save");
  await find(guest, "#todo-title", "Review from departing member");
  await click(guest, "#start");
  await click(guest, "#submit-review");
  await find(guest, "#own-submission", "等待其他成员验收");
  await manage();
  await page(owner, () => { window.confirm = () => true; });
  await click(owner, "button[aria-label='撤销 Alex 的访问权限']");
  await find(owner, ".space-row", "成员 · 已撤销");
  await click(guest, "#refresh");
  await find(guest, "#error", "邀请或访问凭证已失效");
  assert.equal(await page(guest, () => localStorage.getItem("agenta:space:member:" + location.pathname)), null);
  await ownerTodos();
  await ownerButton("全部 Todo");
  await ownerTodo("Review from departing member");
  await find(owner, ".space-detail [role=status]", "提交者的成员权限已失效");
  assert.equal(await page(owner, () => [...document.querySelectorAll(".space-detail button")]
    .some((button) => button.textContent === "验收并完成")), false);
  checked("16");

  const revoked = "协作空间成员权限已失效，请向空间所有者索取新邀请。";
  await page(owner, (message) => {
    window.teamSpaceReply = (reply) => {
      delete reply.result;
      reply.error = { code: -32000, message };
    };
  }, revoked);
  await ownerButton("刷新");
  await find(owner, ".space-note[role=alert]", revoked);
  assert.equal(await page(owner, () => document.querySelector(".space-board").hidden), true);
  await page(owner, () => { delete window.teamSpaceReply; });
  await ownerButton("刷新");
  await find(owner, ".space-detail h2", "Review from departing member");
  checked("10");
  await ownerTodo("Agent work");

  await rpc("approval.request", {
    sessionId: personalSession.id, title: "Ordinary review", detail: "Ordinary evidence", action: { kind: "todoComplete" },
  });
  await click(owner, ".side-item", "全部 Todo");
  await click(owner, ".todo-main .todo-row", "Personal fixture");
  await click(owner, ".todo-detail-nav .tab", "概览");
  assert.equal(await page(owner, () => document.querySelector(".todo-sharing")), null);
  await click(owner, ".todo-approvals button", "验收完成");
  await find(owner, ".toast", "已标记完成");
  assert.equal((await rpc("todo.list")).find((todo) => todo.id === personal.id).status, "done");
  console.log("PASS: member revocation clears browser access and regular personal Todo acceptance still works");

  await openDefaultProject(otherSnapshot);
  await ownerTodo("Other space fixture");
  await input(owner, ".space-detail input[name=title]", "Draft across reconnect");
  await stop();
  await find(owner, ".space-sidebar-status", "连接恢复后可用");
  const previousToken = token;
  await start();
  assert.notEqual(token, previousToken);
  await find(owner, spaceActions, "", "input");
  await assertScope("Other", "Shared fixture");
  assert.equal(await page(owner, () => document.querySelector(".space-detail input[name=title]").value), "Draft across reconnect");
  await spaceAction("刷新空间列表");
  await find(owner, spaceActions, "", "input");
  await openDefaultProject(design);
  await openDefaultProject(otherSnapshot);
  await ownerTodo("Other space fixture");

  const reviewerInvite = await rpc("space.invite", { spaceId: other.id, name: "Reviewer" });
  await guest.loadURL(reviewerInvite.url);
  await click(guest, "#join");
  await click(guest, "#todos button", "Other space fixture");
  async function assertRunStage(stage) {
    await find(owner, ".space-detail .space-row", stage);
    await click(guest, "#refresh");
    await find(guest, "#runs li", stage);
  }

  await click(owner, ".space-dispatch button", hasProjects ? "执行成员" : "接入 Agent");
  await ownerButton(hasProjects ? "添加我的 Agent" : "接入我的 Agent");
  await find(owner, ".modal h2", hasProjects ? "添加我的 Agent" : "接入我的 Agent");
  await input(owner, ".modal select:first-of-type", onboarding.agents[0].id);
  await input(owner, ".modal select:nth-of-type(2)", "scratch");
  await click(owner, ".modal button", hasProjects ? "授权给项目" : "接入协作空间");
  await find(owner, '.space-management [data-section="agents"] .space-row', "Fake");
  assert.ok(!(await ownerState()).agents.some((agent) => agent.active && agent.name === "Fake"));
  await ownerTodos();
  if (!hasProjects) await legacyDispatchGroup("Local team");
  await find(owner, '.space-dispatch select[aria-label="Agent"] option:checked', "Fake");
  await ownerButton("指派执行");
  await find(owner, ".space-detail .space-group button", "确认在本机开工", "input");
  await assertRunStage("待接单");
  await ownerButton("拒绝任务");
  await assertRunStage("执行失败");
  await ownerButton("指派执行");
  await assertRunStage("待接单");
  await ownerButton("确认在本机开工");
  await assertRunStage("运行中");
  console.log("PASS: local reconnect preserves the draft; desktop and member page agree on pending acceptance, rejection, and runtime start");

  await find(owner, ".space-worker-fields button", "确认回传结果");
  const { run: localRun } = (await rpc("spaceWorker.list")).find((share) => share.run?.sessionId);
  const history = await rpc("session.events", { sessionId: localRun.sessionId });
  assert.equal(history.session.runtime, "fake");
  assert.ok(history.events.some(({ kind, status }) => kind === "turn_completed" && status === "completed"));
  const resultField = ".space-worker-fields textarea";
  const resultDraft = "Result from the original Todo";
  await ownerButton("使用会话摘要");
  await input(owner, resultField, resultDraft);
  await ownerButton("打开本机会话");
  await find(owner, ".detail-header h1", "Other space fixture");
  const returnButton = ".detail-header button";
  await find(owner, returnButton, "返回协作 Todo");
  await stop();
  await find(owner, returnButton + ":disabled", "返回协作 Todo");
  await start();
  await click(owner, returnButton, "返回协作 Todo");
  await assertScope("Other", "Shared fixture");
  await find(owner, ".space-list .todo-row[aria-current]", "Other space fixture");
  await find(owner, resultField, "", "input");
  assert.equal(await page(owner, (selector) => document.querySelector(selector).value, resultField), resultDraft);
  await ownerButton("确认回传结果");
  await find(owner, ".space-detail .space-text", resultDraft);

  const sharedTodo = (await rpc("space.get", { spaceId: other.id })).todos
    .find(({ title }) => title === "Other space fixture");
  assert.equal(sharedTodo.result, resultDraft);

  await openDefaultProject(design);
  await find(owner, ".space-list .todo-row[aria-current]", "Agent work");
  await ownerTodo("Companion fixture");
  await openDefaultProject(otherSnapshot);
  await find(owner, ".space-list .todo-row[aria-current]", "Other space fixture");
  await openDefaultProject(design);
  await find(owner, ".space-list .todo-row[aria-current]", "Companion fixture");

  if (hasProjects) {
    await openDefaultProject(otherSnapshot);
    await find(owner, ".space-list .todo-row", "Other space fixture");
    await ownerButton("新建项目");
    assert.equal(await focused(".space-create-project input"), true);
    checked("18");
    await input(owner, "input[aria-label='项目名称']", "Release");
    await page(owner, () => {
      window.teamSpaceReply = (reply) => {
        delete reply.result;
        reply.error = { code: -32000, message: "无法连接协作空间服务器" };
      };
    });
    await ownerButton("创建项目");
    await find(owner, ".spaces-view h1", "Other / Release");
    await find(owner, ".space-note[role=alert]", "无法连接协作空间服务器");
    assert.equal(await page(owner, () => document.querySelector(".space-create-project")), null);
    await page(owner, () => { delete window.teamSpaceReply; });
    await ownerButton("刷新");
    await find(owner, ".space-list .space-note", "还没有 Todo");
    assert.equal((await rpc("space.get", { spaceId: other.id })).projects.filter((project) => project.name === "Release").length, 1);
    checked("11");
    const second = (await rpc("space.get", { spaceId: other.id })).projects.find((project) => project.name === "Release");
    assert.equal(second.reviewPolicy, "assignee");
    assert.deepEqual(second.agentIds, []);
    assert.ok(!(await page(owner, () => document.querySelector(".space-list").textContent)).includes("Other space fixture"));

    await ownerCreateTodo("Release work");
    await ownerButton("新建 Todo");
    await input(owner, ".space-detail input[name=title]", "Unsubmitted in Release");
    await page(owner, () => { window.confirm = () => false; });
    await input(owner, ".space-header select", otherSnapshot.defaultProjectId);
    assert.equal(await page(owner, () => document.querySelector(".space-detail input[name=title]").value), "Unsubmitted in Release");
    assert.equal(await page(owner, () => document.querySelector(".space-header select").value), second.id);
    await page(owner, () => { window.confirm = () => true; });
    await click(owner, ".space-detail button", "取消");
    // The shell controls project bookmarks. A fallback shell can still browse
    // projects with the board switcher and scope its selected Todo by project.
    await page(owner, () => { window.confirm = () => false; });
    await input(owner, ".space-detail input[name=title]", "Keep this project draft");
    await input(owner, '.space-header select', otherSnapshot.defaultProjectId);
    await find(owner, ".space-detail h2", "Release work");
    assert.equal(await page(owner, () => document.querySelector(".space-detail input[name=title]").value), "Keep this project draft");
    await page(owner, () => { window.confirm = () => true; });
    await input(owner, '.space-header select', otherSnapshot.defaultProjectId);
    await find(owner, ".space-list .todo-row", "Other space fixture");
    assert.equal(await focused(".space-heading h1"), true);
    assert.equal(await page(owner, () => document.querySelector(".space-header select").labels[0].textContent.startsWith("切换项目")), true);
    checked("01");
    assert.ok(!(await page(owner, () => document.querySelector(".space-list").textContent)).includes("Release work"));
    await input(owner, '.space-header select', second.id);
    await ownerTodo("Release work");
    assert.equal(await page(owner, () => document.querySelector(".space-dispatch select")), null);

    await click(owner, ".space-dispatch button", "执行成员");
    assert.ok(!(await page(owner, () => document.querySelector('[data-section="agents"]').textContent)).includes("Fake"));
    await ownerButton("添加我的 Agent");
    await input(owner, ".modal select:first-of-type", onboarding.agents[0].id);
    await input(owner, ".modal select:nth-of-type(2)", "scratch");
    await click(owner, ".modal button", "授权给项目");
    await find(owner, '[data-section="agents"] .space-row', "Fake");
    const releaseShares = await rpc("spaceWorker.list");
    assert.ok(releaseShares.some((share) => share.projectId === second.id && share.agentId === onboarding.agents[0].id));
    assert.ok(releaseShares.some((share) => share.projectId === otherSnapshot.defaultProjectId &&
      share.agentId === onboarding.agents[0].id));

    await ownerTodos();
    await ownerTodo("Release work");
    await find(owner, '.space-dispatch select[aria-label="Agent"] option:checked', "Fake");
    if (Array.isArray((await rpc("space.get", { spaceId: other.id })).followups)) {
      const followup = ".space-followups";
      await click(owner, followup + " summary", "定时跟进");
      const date = new Date(Date.now() + 60 * 60 * 1000);
      const localDate = new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
      await input(owner, followup + " input[name=at]", localDate);
      await input(owner, followup + " textarea[name=note]", "Check the release");
      await ownerButton("添加定时跟进");
      await find(owner, followup + " .space-row", "Check the release");
      const next = (await rpc("space.get", { spaceId: other.id })).followups.at(-1);
      assert.equal(next.status, "scheduled");
      const target = await rpc("space.get", { spaceId: other.id });
      assert.ok(second.id === target.todos.find((todo) => todo.id === next.todoId)?.projectId);
      await input(owner, ".space-detail input[name=title]", "Preserve my Todo draft");
      assert.equal(await page(owner, (selector) => document.querySelector(selector).disabled, followup + " button"), true);
      await ownerButton("保存");
      await find(owner, ".space-detail h2", "Preserve my Todo draft");
      await input(owner, ".space-detail input[name=title]", "Release work");
      await ownerButton("保存");
      await find(owner, ".space-detail h2", "Release work");
      await ownerButton("取消跟进");
      await find(owner, followup + " .space-row", "已取消");
      console.log("PASS: a shared Todo can schedule and cancel its project-scoped follow-up without replacing the Todo draft");
    } else {
      assert.equal(await page(owner, () => document.querySelector(".space-followups")), null);
    }
    await ownerButton("指派执行");
    await ownerButton("确认在本机开工");
    await find(owner, ".space-worker-fields button", "确认回传结果");
    await input(owner, resultField, "Release evidence");
    await ownerButton("确认回传结果");
    await find(owner, ".space-detail .space-todo-heading .chip", "待验收");
    await find(owner, ".space-detail .space-text", "Release evidence");
    const published = (await rpc("space.get", { spaceId: other.id })).todos.find((todo) => todo.title === "Release work");
    assert.equal(published.status, "in_review");
    assert.equal(published.submittedReviewPolicy, "assignee");
    const changePolicy = async (policy) => {
      await ownerButton("项目设置");
      await input(owner, '[data-section="project"] select', policy);
      await ownerButton("保存项目设置");
      await find(owner, ".space-refresh", "刷新", "input");
      await ownerTodos();
    };
    await changePolicy("two_person");
    const afterPolicyChange = await rpc("space.get", { spaceId: other.id });
    assert.equal(afterPolicyChange.projects.find((project) => project.id === second.id).reviewPolicy, "two_person");
    const frozen = afterPolicyChange.todos.find((todo) => todo.id === published.id);
    assert.equal(frozen.status, "in_review");
    assert.equal(frozen.submittedReviewPolicy, "assignee");
    await input(owner, '.space-detail [data-markdown-input][aria-label="验收意见"]', "Verify again");
    await ownerButton("要求修改");
    await find(owner, ".space-detail", "Verify again");
    await changePolicy("assignee");
    await ownerButton("指派执行");
    await ownerButton("确认在本机开工");
    await find(owner, ".space-worker-fields button", "确认回传结果");
    await input(owner, resultField, "Updated release evidence");
    await ownerButton("确认回传结果");
    await find(owner, ".space-detail .space-todo-heading .chip", "待验收");
    await find(owner, ".space-detail .space-text", "Updated release evidence");
    await ownerButton("验收并完成");
    await find(owner, ".space-detail .chip", "已完成");

    if (typeof second.archived === "boolean") {
      await ownerButton("新建子 Todo");
      await find(owner, ".space-detail", "上级 Todo · Release work");
      await input(owner, ".space-detail input[name=title]", "Release child");
      await input(owner, '[data-markdown-input][aria-label="完成标准"]', "Check the child independently");
      await ownerButton("创建 Todo");
      await find(owner, ".space-detail h2", "Release child");
      const snapshot = await rpc("space.get", { spaceId: other.id });
      const parent = snapshot.todos.find((todo) => todo.title === "Release work");
      const child = snapshot.todos.find((todo) => todo.title === "Release child");
      assert.equal(child.parentId, parent.id);
      assert.equal(child.projectId, second.id);
      await ownerButton("指派执行");
      await find(owner, ".space-detail .space-row", "待接单");
      await ownerButton("撤回派工");
      await find(owner, ".space-detail .space-row", "执行失败");
      assert.equal((await rpc("space.get", { spaceId: other.id })).todos.find((todo) => todo.id === parent.id).status, "done");
      await input(owner, search, "Release child");
      await input(owner, stage, "open");
      await ownerButton("上级 Todo");
      await find(owner, ".space-detail h2", "Release work");
      assert.equal(await focused(".space-todo-heading h2"), true);
      assert.equal(await page(owner, () => document.querySelector(".space-list .todo-row[aria-current] strong").textContent), "Release work");
      checked("04");
      await click(owner, ".space-detail-tabs button", "协作关系");
      const childNode = `.collaboration-graph .collaboration-participant[data-node-id="todo:${child.id}"]`;
      await find(owner, childNode);
      await click(owner, childNode);
      await find(owner, ".collaboration-inspector");
      await click(owner, ".collaboration-inspector button.collaboration-task-title", "Release child");
      await find(owner, ".space-detail h2", "Release child");
    }

    await manage();
    await input(owner, "input[aria-label='成员显示名']", "Release member");
    await ownerButton("邀请并复制链接");
    await find(owner, ".toast", "邀请链接已复制");
    const secondInvite = new URL(await page(owner, () => navigator.clipboard.readText()));
    assert.equal(secondInvite.searchParams.get("project"), second.id);
    await guest.loadURL(secondInvite.href);
    await click(guest, "#join");
    await find(guest, "#title", "Other / Release");
    await find(guest, "#todos button", "Release work");
    assert.ok(!(await page(guest, () => document.querySelector("#todos").textContent)).includes("Other space fixture"));
    assert.equal(await page(guest, () => location.hash + location.search), "");
    await click(guest, "#new");
    await input(guest, "#todo-form input[name=title]", "Release manual");
    await input(guest, "#todo-form textarea[name=doneWhen]", "Record the check");
    await click(guest, "#save");
    await find(guest, "#todo-title", "Release manual");
    await click(guest, "#start");
    await input(guest, "#todo-form textarea[name=result]", "Manual evidence");
    await click(guest, "#finish");
    await find(guest, "#todo-status", "已完成");
    await input(guest, "#project", otherSnapshot.defaultProjectId);
    await find(guest, "#todos button", "Other space fixture");
    assert.ok(!(await page(guest, () => document.querySelector("#todos").textContent)).includes("Release work"));
    const finalSpace = await rpc("space.get", { spaceId: other.id });
    assert.ok(finalSpace.todos.some((todo) => todo.title === "Release manual" && todo.projectId === second.id && todo.status === "done"));
    assert.equal(finalSpace.groups.length, 0);
    if (typeof second.archived === "boolean") {
      await ownerTodos();
      await ownerButton("刷新");
      await ownerTodo("Release manual");
      await ownerButton("重开 Todo");
      await find(owner, ".space-todo-heading .chip", "待开始");
      const reopened = (await rpc("space.get", { spaceId: other.id })).todos.find((todo) => todo.title === "Release manual");
      assert.equal(reopened.status, "open");
      assert.equal(reopened.result, undefined);
      checked("17");
      await ownerButton("新建 Todo");
      await input(owner, ".space-detail input[name=title]", "Unsaved across archive");
      await rpc("space.projectUpdate", { spaceId: other.id, projectId: second.id, archived: true });
      await ownerButton("刷新");
      await find(owner, ".space-detail [role=status]", "项目已归档");
      assert.equal(await page(owner, () => document.querySelector(".space-detail input[name=title]").value), "Unsaved across archive");
      assert.equal(await page(owner, () => document.querySelector(".space-detail input[name=title]").matches(":disabled")), true);
      await ownerButton("项目设置");
      await ownerButton("恢复项目");
      await find(owner, '[data-section="project"] button', "归档项目", "input");
      await ownerTodos();
      await find(owner, ".space-detail input[name=title]", "", "input");
      assert.equal(await page(owner, () => document.querySelector(".space-detail input[name=title]").value), "Unsaved across archive");
      await click(owner, ".space-detail button", "取消");
      checked("09");
      await ownerButton("项目设置");
      await ownerButton("归档项目");
      await find(owner, ".space-header .space-heading", "已归档");
      await ownerTodos();
      await find(owner, ".space-list .todo-row", "Release child");
      assert.equal(await page(owner, () => [...document.querySelectorAll(".space-header button")].some((button) =>
        button.textContent === "新建 Todo")), false);
      await input(owner, ".space-header select", otherSnapshot.defaultProjectId);
      assert.equal(await page(owner, (id) => [...document.querySelector(".space-header select").options]
        .some((option) => option.value === id), second.id), false);
      await ownerButton("已归档项目");
      await input(owner, ".space-header select", second.id);
      await find(owner, ".space-list .todo-row", "Release child");

      await click(guest, "#refresh");
      await click(guest, "#project-history");
      await input(guest, "#project", second.id);
      await find(guest, "#title", "已归档");
      await click(guest, "#todos button", "Release child");
      await click(guest, "#parent-todo", "Release work");
      await click(guest, "#child-todos button", "Release child");
      assert.equal(await page(guest, () => document.querySelector("#new-child").hidden), true);

      await ownerButton("项目设置");
      await ownerButton("恢复项目");
      await find(owner, '[data-section="project"] button', "归档项目", "input");
      await ownerTodos();
      await find(owner, ".space-header button", "新建 Todo", "input");
      console.log("PASS: child Todo keeps its project and dispatches independently; archived history preserves parent/child navigation and can be restored");
    }
    console.log("PASS: second project isolates Todos and Agent grants, supports no-group redispatch and review, and opens the invited project for manual delivery");
  }

  const personalChat = await rpc("session.create", {
    title: "Personal chat fixture", agentId: onboarding.agents[0].id, initialPrompt: "Ordinary local chat",
  });
  owner.webContents.send("agenta:open-view", { view: "sessions", sessionId: personalChat.id });
  await find(owner, ".standalone-session-heading h1", "Personal chat fixture");
  assert.ok(await page(owner, () => [...document.querySelectorAll(".detail-pane button")]
    .every((button) => button.textContent !== "返回协作 Todo")));
  console.log("PASS: return to the original Todo keeps the result draft across reconnect and publishes it there; space selections and personal chats stay separate");
}

async function stop() {
  if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
    const exited = once(daemon, "exit");
    daemon.kill("SIGTERM");
    await exited;
  }
}

async function finish(code) {
  for (const window of windows) window.destroy();
  await stop();
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  app.exit(code);
}

app.whenReady().then(run).then(() => finish(0), (error) => {
  console.error(error);
  console.error(daemonLog.join("\n"));
  return finish(1);
});
