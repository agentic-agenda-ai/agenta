const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { build } = require("esbuild");
const { app, BrowserWindow } = require("electron");

const profile = mkdtempSync(join(tmpdir(), "agenta-space-flows-"));
app.setPath("userData", join(profile, "electron"));
app.on("window-all-closed", () => {});

// Render the real components with controlled RPC replies so races, stale data,
// and partial failures can be exercised without a live account or clock.
async function buildFixture() {
  await build({
    bundle: true,
    jsx: "automatic",
    outfile: join(profile, "fixture.js"),
    stdin: {
      loader: "tsx",
      resolveDir: resolve(__dirname, "../src"),
      contents: `
        import { act } from "react";
        import { createRoot } from "react-dom/client";
        import { SpaceAttention } from "./components/SpaceAttention";
        import { SpaceAgenda } from "./components/SpaceAgenda";
        import { ConnectSpaceAgentButton, SpaceLocalRun } from "./components/SpaceLocalAgent";
        import { SpaceWorkerSettings } from "./components/SpaceWorkerSettings";
        import { SpacesView } from "./components/SpacesView";
        import "./styles.css";

        window.IS_REACT_ACT_ENVIRONMENT = true;
        window.agenta = {};
        const agent = { id: "agent", name: "Local Agent", permissions: { allowedMachines: ["local"] } };
        const listeners = new Set();
        const deferred = new Map();
        const state = { mode: "attention", connection: "online", ids: ["a", "b"],
          snapshots: {}, workers: [], errors: {}, hold: [], calls: [], nav: [], toasts: [],
          bootstrap: { agents: [agent], workspaces: [{ id: "repo", name: "Repo", path: "/fixture/repo" }],
            sessions: [{ id: "session", status: "completed" }] } };
        const rpc = async (method, params) => {
          state.calls.push({ method, params });
          const key = params?.spaceId && method === "space.get" ? method + ":" + params.spaceId : method;
          const value = structuredClone(method === "space.get" ? state.snapshots[params.spaceId] :
            method === "spaceWorker.list" ? state.workers : method === "space.agentInvite" ?
              { url: "https://fixture.test/spaces/a/agent-accept?project=project-a#fixture-token" } : { ok: true });
          if (state.hold.includes(key)) await new Promise(resolve => deferred.set(key, resolve));
          if (state.errors[key]) throw new Error("Fixture RPC error");
          return value;
        };
        const onEvent = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
        const toast = (message) => state.toasts.push(message);
        window.testApp = () => ({ connection: state.connection, rpc, onEvent, toast, bootstrap: state.bootstrap });
        const root = createRoot(document.getElementById("root"));
        const openTodo = (...args) => state.nav.push(["todo", ...args]);
        const openWorker = (id) => state.nav.push(["worker", id]);
        const openSession = (...args) => state.nav.push(["session", ...args]);
        const selectBoardTodo = (_, todoId) => { state.todoId = todoId; render(); };
        function render() {
          const spaces = state.ids.map(id => ({ id, name: id }));
          root.render(state.mode === "attention" ? <SpaceAttention spaces={spaces} onOpenTodo={openTodo} onOpenWorker={openWorker}/> :
            state.mode === "agenda" ? <SpaceAgenda spaces={spaces} now={new Date(2026,11,5,12)} upcoming={state.upcoming}
              spaceListStatus="ready" onReloadSpaces={() => {}} onOpenTodo={openTodo}/> :
            state.mode === "connect" ? <ConnectSpaceAgentButton spaceId="a" projectId="project-a" projectName="Project A"/> :
            state.mode === "local" ? <SpaceLocalRun key={state.runId} runId={state.runId} spaceId="a"
              disabled={state.disabled} onOpenSession={openSession}/> :
            state.mode === "board" ? <SpacesView key={state.boardKey} summary={{ id: "a", name: "Space A" }} listStatus="ready"
              todoId={state.todoId} projectId={state.projectId ?? undefined} onSelectTodo={selectBoardTodo}
              onManagementChange={() => {}} onSpaceSnapshot={() => {}} onDraftChange={() => {}}
              onOpenSession={openSession} resultDraftForRun={() => ({ read: () => undefined, write: () => {} })}/> :
            <SpaceWorkerSettings agent={agent} onOpenSession={openSession}/>);
        }
        window.fixture = {
          state, act, click(label) {
            const elements = [...document.querySelectorAll("button, summary")];
            const button = elements.find(item => item.textContent.trim() === label && !item.disabled);
            if (!button) throw new Error("Button unavailable: " + label + "\\n" + document.body.innerText);
            button.click();
          },
          set(selector, value) {
            const node = document.querySelector(selector);
            Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), "value").set.call(node, value);
            node.dispatchEvent(new Event(node.matches("select") ? "change" : "input", { bubbles: true }));
          },
          async update(props, event) {
            await act(() => {
              Object.assign(state, props);
              render();
              if (event) for (const fn of listeners) fn({ type: "spaceWorkerChanged" });
            });
          },
          async release(key) { await act(() => { const resolve = deferred.get(key); deferred.delete(key); resolve(); }); },
        };
      `,
    },
    plugins: [{
      name: "fixture-state",
      setup(builder) {
        builder.onResolve({ filter: /^(\.\.\/)+state$/ }, () => ({ path: "state", namespace: "fixture" }));
        builder.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({ contents: "export const useApp = () => window.testApp();" }));
      },
    }],
    define: { "import.meta.env": "{}" },
  });
  writeFileSync(join(profile, "index.html"),
    '<meta charset="utf-8"><link rel="stylesheet" href="./fixture.css"><main id="root"></main><script src="./fixture.js"></script>');
}

const snapshot = (id, overrides = {}) => ({
  id, name: "Space " + id, actorId: "me", defaultProjectId: "project-" + id,
  projects: [{ id: "project-" + id, name: "Project " + id, archived: false }],
  members: [{ id: "me", active: true }], agents: [], todos: [], runs: [], followups: [],
  ...overrides,
});
const review = (id, title) => ({ id, title, status: "in_review", assigneeId: "me", submittedBy: "worker", submittedReviewPolicy: "assignee" });
const worker = (id, status, runStatus, runId = "r1") => ({
  id, status, agentId: "agent", source: "https://fixture.test/spaces/a", projectId: "project-a",
  runtime: "fake", workspacePath: null, run: {
    runId, status: runStatus, title: "Worker " + runId, sessionId: "session", summary: "Session summary",
  },
});

async function run() {
  app.dock?.hide();
  await buildFixture();
  const window = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } });
  await window.loadFile(join(profile, "index.html"));
  const page = (fn, ...args) => window.webContents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`);
  const update = (props, event = false) => page((data, changed) => fixture.update(data, changed), props, event);
  const release = (key) => page((key) => fixture.release(key), key);
  const click = (label) => page((label) => fixture.act(() => { fixture.click(label); }), label);
  const set = (selector, value) => page((selector, value) => fixture.act(() => { fixture.set(selector, value); }), selector, value);
  const content = () => page(() => document.body.innerText);
  const calls = (method) => page((method) => fixture.state.calls.filter(call => call.method === method), method);
  const destination = () => page(() => fixture.state.nav.at(-1));
  const pass = (id, name) => console.log(`PASS ${id} ${name}`);

  const a = snapshot("a", { todos: [review("review-a", "Review A")], runs: [] });
  const b = snapshot("b", { todos: [review("review-b", "Review B")] });
  await update({ connection: "offline", snapshots: { a, b } });
  assert.match(await content(), /连接恢复后可用/);
  assert.equal((await calls("spaceWorker.list")).length, 0);
  pass("FLOW-01", "offline Attention shows reconnect status without RPC");

  await update({ connection: "online", hold: ["space.get:a", "spaceWorker.list"], workers: [] });
  assert.match(await content(), /正在加载/);
  pass("FLOW-02", "Attention shows initial loading while RPCs are pending");

  await update({ hold: ["space.get:a"], workers: [worker("one", "online", "pending")] }, true);
  await release("spaceWorker.list");
  assert.match(await content(), /等你确认开工/);
  assert.match(await content(), /正在加载/);
  assert.equal((await calls("spaceWorker.list")).length, 2);
  pass("FLOW-05", "worker event queued during a Worker read appears while Hub read is still pending");

  await update({ errors: { "space.get:a": true }, hold: [] });
  await release("space.get:a");
  assert.match(await content(), /Review B/);
  assert.match(await content(), /加载失败，重试/);
  await update({ errors: {} });
  await click("加载失败，重试");
  assert.match(await content(), /Review A/);
  assert.doesNotMatch(await content(), /加载失败，重试/);
  pass("FLOW-03", "partial failure keeps successful review rows and retry recovers failed rows");

  await update({ ids: ["b"], hold: ["space.get:b"] });
  assert.doesNotMatch(await content(), /Review A/);
  await update({ hold: [] });
  await release("space.get:b");
  assert.match(await content(), /Review B/);
  pass("FLOW-04", "scope change removes old rows before the new Hub request resolves");

  await update({ workers: [worker("one", "online", "pending"), worker("two", "online", "ready")] }, true);
  assert.equal(await page(() => document.querySelectorAll(".space-attention .todo-row").length), 2);
  assert.match(await content(), /等你确认结果/);
  assert.doesNotMatch(await content(), /等你确认开工/);
  pass("FLOW-06", "one row per Worker run, with the result-ready action taking priority");

  const linked = snapshot("a", { todos: [review("review-a", "Review A")],
    runs: [{ id: "r1", todoId: "review-a" }, { id: "new-run", todoId: "review-a" }] });
  await update({ ids: ["a"], snapshots: { a: linked }, workers: [worker("one", "online", "ready")] }, true);
  const openRun = () => page(() => fixture.act(() => {
    [...document.querySelectorAll(".space-attention button")].find(button => button.textContent.includes("Worker r1")).click();
  }));
  await openRun();
  assert.deepEqual(await destination(), ["worker", "agent"]);
  await update({ snapshots: { a: { ...linked, runs: linked.runs.slice(0, 1) } } });
  await page(() => fixture.act(() => { window.dispatchEvent(new Event("focus")); }));
  await openRun();
  assert.deepEqual(await destination(), ["todo", "a", "project-a", "review-a"]);
  pass("FLOW-07", "historical run opens Agent settings and current run opens the matching project Todo");

  const stamp = (day, hour) => new Date(2026, 11, day, hour).toISOString();
  const agendaTodo = (id) => ({ id, title: id, assigneeId: "me", status: "open" });
  const followup = (todoId, at) => ({ todoId, at, projectId: "project-a", status: "waiting" });
  const agenda = snapshot("a", { todos: ["Late today", "Later today", "Unscheduled fixture", "Both dates"].map(agendaTodo),
    followups: [followup("Late today", stamp(5, 9)), followup("Later today", stamp(5, 14)),
      followup("Both dates", stamp(4, 9)), followup("Both dates", stamp(6, 9))] });
  await update({ mode: "agenda", snapshots: { a: agenda } });
  await click("我负责的协作 Todo");
  // Dispatch toggle explicitly; native details toggle is otherwise queued as a browser task.
  await page(() => fixture.act(() => document.querySelector("details").dispatchEvent(new Event("toggle"))));
  const group = (name) => page((name) => document.querySelector(`section[aria-label="${name}"]`)?.innerText, name);
  assert.match(await group("已过期的跟进"), /Late today/);
  assert.match(await group("已安排跟进"), /Later today/);
  pass("FLOW-08", "elapsed same-day follow-up is overdue while a later one stays scheduled");
  assert.match(await group("未安排跟进"), /Unscheduled fixture/);
  await update({ upcoming: true });
  assert.doesNotMatch(await content(), /Unscheduled fixture/);
  pass("FLOW-09", "unscheduled Todo stays in Today only");
  assert.match(await group("已安排跟进"), /Both dates/);
  assert.doesNotMatch(await content(), /Late today/);
  pass("FLOW-10", "Upcoming selects a future follow-up even when the same Todo has an overdue one");

  await update({ mode: "connect", workers: [] });
  await click("添加我的 Agent");
  await set(".modal select:first-of-type", "agent");
  assert.equal(await page(() => document.querySelector(".modal select:nth-of-type(2)").value), "scratch");
  assert.equal((await calls("spaceWorker.connect")).length, 0);
  await click("授权给项目");
  assert.equal((await calls("spaceWorker.connect")).at(-1).params.workspaceId, null);
  pass("FLOW-11", "project connect defaults to scratch and sends explicit null only on confirmation");

  await update({ mode: "settings" });
  await set("input[type=password]", "http://fixture.test/spaces/a/agent-accept#fixture-token");
  assert.match(await content(), /请输入完整的 Agent 邀请链接/);
  assert.equal(await page(() => document.querySelector("button[type=submit]").disabled), true);
  pass("FLOW-12", "non-loopback HTTP invitation is rejected before submission");
  await set("input[type=password]", "https://fixture.test/spaces/a/agent-accept?project=project-a#fixture-token");
  assert.match(await content(), /此邀请只授权项目 project-a/);
  assert.doesNotMatch(await content(), /fixture-token/);
  pass("FLOW-13", "pasted invitation shows project scope without showing its bearer");
  await set(".space-worker-fields select", "repo");
  await click("接入协作空间");
  assert.equal((await calls("spaceWorker.connect")).at(-1).params.workspaceId, "repo");
  assert.match(await page(() => fixture.state.toasts.at(-1)), /\/fixture\/repo/);
  pass("FLOW-14", "changing the selected directory sends its ID and acknowledges its path");

  await update({ workers: [worker("one", "online", "ready")], mode: "local", runId: "r1" });
  await set("textarea", "Draft from Todo");
  await update({ mode: "settings" });
  assert.equal(await page(() => document.querySelector("textarea").value), "Draft from Todo");
  await set("textarea", "Draft edited in settings");
  await update({ mode: "local" });
  assert.equal(await page(() => document.querySelector("textarea").value), "Draft edited in settings");
  pass("FLOW-15", "result draft follows the same run between Todo and Agent settings in both directions");

  await page(() => { window.confirm = () => false; });
  await click("使用会话摘要");
  assert.equal(await page(() => document.querySelector("textarea").value), "Draft edited in settings");
  await page(() => { window.confirm = () => true; });
  await click("使用会话摘要");
  assert.equal(await page(() => document.querySelector("textarea").value), "Session summary");
  pass("FLOW-16", "replacing a written result with the summary requires consent");

  await update({ disabled: true });
  await click("打开本机会话");
  assert.deepEqual(await destination(), ["session", "session"]);
  assert.equal(await page(() => [...document.querySelectorAll("button")].find(button => button.textContent === "确认回传结果").disabled), true);
  pass("FLOW-17", "local session history opens while shared Todo writes are locked");
  await update({ disabled: false, workers: [worker("one", "revoked", "ready")] }, true);
  assert.match(await content(), /共享已撤销/);
  assert.doesNotMatch(await content(), /确认回传结果|使用会话摘要/);
  assert.equal(await page(() => document.querySelector("textarea").readOnly), true);
  assert.equal((await calls("spaceWorker.publish")).length, 0);
  await update({ workers: [worker("one", "disconnected", "pending")] }, true);
  assert.doesNotMatch(await content(), /确认在本机开工|拒绝任务/);
  pass("FLOW-18", "lost credentials hide action buttons and retain a read-only unsent draft");

  await update({ workers: [worker("one", "online", "pending", "r2")], runId: "r2" });
  await click("拒绝任务");
  assert.match(await content(), /已确认，正在同步任务状态/);
  assert.deepEqual((await calls("spaceWorker.respond")).map(call => call.params), [
    { connectionId: "one", runId: "r2", accept: false },
  ]);
  assert.equal(await page(() => [...document.querySelectorAll("button")].find(button => button.textContent === "确认在本机开工").disabled), true);
  pass("FLOW-19", "accepted rejection displays syncing feedback and locks duplicate or contradictory responses");

  const updatedAt = new Date(2026, 11, 5).toISOString();
  const sharedTodo = (id, title, assigneeId, overrides = {}) => ({
    id, title, assigneeId, projectId: "project-a", status: "in_progress", version: 5,
    description: "Shared context", doneWhen: "Verified", updatedAt, updatedBy: "me", ...overrides,
  });
  const sharedRun = (id, todoId, status, todoVersion, overrides = {}) => ({
    id, todoId, status, todoVersion, agentId: "registered-agent", dispatchedBy: "dispatcher", updatedAt, ...overrides,
  });
  const project = { id: "project-a", name: "Project A", reviewPolicy: "assignee", archived: false, agentIds: ["registered-agent", "followup-agent"] };
  const members = [
    { id: "me", name: "Todo Owner", role: "owner", active: true },
    { id: "member", name: "Child Owner", role: "member", active: true },
    { id: "agent-owner", name: "Agent Owner", role: "member", active: true },
    { id: "dispatcher", name: "Dispatch Member", role: "member", active: true },
  ];
  const agents = [
    { id: "registered-agent", name: "Remote Agent", memberId: "agent-owner", active: true, online: true, runtime: "fake" },
    { id: "followup-agent", name: "Follow-up Agent", memberId: "me", active: true, online: true, runtime: "fake" },
  ];
  const board = snapshot("a", {
    role: "owner", projects: [project, { ...project, id: "project-b", name: "Project B", agentIds: [] }], members, agents, groups: [],
    todos: [
      sharedTodo("root", "Release parent", "me"),
      sharedTodo("child", "Release child", "member", { parentId: "root" }),
      sharedTodo("same-owner", "Same owner child", "me", { parentId: "root" }),
      sharedTodo("other", "Other project child", "member", { projectId: "project-b", parentId: "root" }),
    ],
    runs: [
      sharedRun("first-result", "root", "in_review", 2, { result: "Public summary" }),
      sharedRun("failed", "root", "failed", 3),
      sharedRun("second-result", "root", "in_review", 4, { result: "Updated summary" }),
      sharedRun("waiting", "root", "running", 5, { awaitingStart: true }),
      sharedRun("obsolete", "child", "running", 4, { agentId: "followup-agent" }),
      sharedRun("other-run", "other", "running", 5, { dispatchedBy: "agent-owner" }),
    ],
  });
  const graph = ".space-relationship-view .collaboration-graph";
  const inspector = `${graph} .collaboration-inspector`;
  const node = (id) => `${graph} .collaboration-participant[data-node-id="${id}"]`;
  const edge = (kind, source, target) =>
    `${graph} button[data-kind="${kind}"][data-edge-source="${source}"][data-edge-target="${target}"]`;
  const task = (id) => `${inspector} .collaboration-task[data-task-id="${id}"]`;
  const activity = (id) => `${inspector} .collaboration-activity[data-activity-id="${id}"]`;
  const selectedTab = '.space-detail-tabs [aria-pressed="true"]';
  const rootDispatch = edge("dispatch", "member:dispatcher", "agent:registered-agent");
  const childDispatch = edge("dispatch", "member:dispatcher", "agent:followup-agent");
  const textAt = (selector) => page((selector) => document.querySelector(selector)?.innerText, selector);
  const clickAt = (selector) => page((selector) => fixture.act(() => {
    const button = document.querySelector(selector);
    if (!button || button.disabled || !button.getClientRects().length) throw new Error(`Button unavailable: ${selector}`);
    button.click();
  }), selector);
  async function until(check, ...args) {
    for (let attempt = 0; attempt < 150; attempt++) {
      if (await page(check, ...args)) return;
      await delay(20);
    }
    assert.fail(`Timed out waiting for ${check} ${JSON.stringify(args)}\n${await content()}`);
  }
  const waitFor = (selector) => until((selector) => Boolean(document.querySelector(selector)), selector);
  const openRelationships = async () => {
    await waitFor(".space-detail-tabs button");
    await page(() => fixture.act(() => {
      [...document.querySelectorAll(".space-detail-tabs button")].find((tab) => tab.textContent.trim() === "协作关系").click();
    }));
    assert.equal(await textAt(selectedTab), "协作关系");
    assert.equal(await page(() => document.querySelector(".space-detail-overview").hidden), true);
    await waitFor(`${graph} .react-flow`);
  };
  const inspect = async (selector) => {
    await waitFor(selector);
    await clickAt(selector);
    await waitFor(`${selector}[aria-pressed="true"]`);
    await waitFor(inspector);
  };
  const expectRunFocus = async (id) => {
    await until((id) => document.activeElement.id === `space-run-${id}` && document.activeElement.getClientRects().length > 0, id);
    assert.equal(await textAt(selectedTab), "概览");
  };
  const relations = () => page((graph) => [...document.querySelectorAll(`${graph} button[data-edge-source]`)]
    .map(({ dataset }) => `${dataset.kind} ${dataset.edgeSource} → ${dataset.edgeTarget}`).sort(), graph);
  const activityIds = (selector) => page((selector) => [...document.querySelectorAll(`${selector} [data-activity-id]`)]
    .map(({ dataset }) => dataset.activityId), selector);

  await update({ mode: "board", todoId: "root", projectId: "project-a", snapshots: { a: board },
    workers: [worker("one", "online", "ready", "waiting")], nav: [] });
  await waitFor(selectedTab);
  assert.equal(await textAt(selectedTab), "概览");
  assert.equal(await textAt(graph), undefined);
  assert.match(await textAt("#space-run-first-result"), /Public summary/);
  await openRelationships();
  await waitFor(childDispatch);
  assert.deepEqual(await relations(), [
    "assignment todo:child → member:member",
    "assignment todo:root → member:me",
    "assignment todo:same-owner → member:me",
    "dispatch member:dispatcher → agent:followup-agent",
    "dispatch member:dispatcher → agent:registered-agent",
  ]);
  assert.match(await textAt(`${node("todo:root")}[data-kind="task"]`), /Release parent/);
  assert.match(await textAt(`${node("member:me")}[data-kind="member"]`), /Todo Owner.*负责人/s);
  assert.match(await textAt(node("member:member")), /Child Owner.*负责人/s);
  assert.match(await textAt(node("member:dispatcher")), /Dispatch Member/);
  assert.match(await textAt(`${node("agent:registered-agent")}[data-kind="agent"]`), /Remote Agent.*由 Agent Owner 提供/s);
  assert.equal(await textAt(node("todo:other")), undefined);
  assert.equal(await textAt(node("member:agent-owner")), undefined);

  await inspect(edge("assignment", "todo:same-owner", "member:me"));
  assert.match(await textAt(task("same-owner")), /Same owner child/);
  assert.deepEqual(await activityIds(task("same-owner")), []);
  await inspect(rootDispatch);
  assert.match(await textAt(`${inspector} h3`), /Dispatch Member → Remote Agent.*派工/);
  assert.deepEqual(await activityIds(task("root")), ["waiting", "second-result", "failed", "first-result"]);
  assert.match(await textAt(activity("waiting")), /Remote Agent · 由 Agent Owner 提供.*待接单/s);
  assert.match(await textAt(activity("second-result")), /已提交验收/);
  assert.match(await textAt(activity("failed")), /执行失败/);
  assert.equal(await textAt(`${task("root")} .collaboration-meta`), "Agent 交付 2 轮");
  await inspect(childDispatch);
  assert.match(await textAt(activity("obsolete")), /Follow-up Agent · 由 Todo Owner 提供.*旧版本执行/s);
  assert.equal(await textAt(`${task("child")} .collaboration-status`), "进行中");
  assert.equal(await textAt(`${task("child")} .collaboration-meta`), undefined);
  assert.deepEqual(await activityIds(task("child")), ["obsolete"]);
  assert.equal(await page((graphSelector, selector) => {
    const graph = document.querySelector(graphSelector);
    graph.style.width = "240px";
    const child = document.querySelector(selector);
    const fits = graph.scrollWidth === graph.clientWidth &&
      child.getBoundingClientRect().right <= graph.getBoundingClientRect().right;
    graph.style.removeProperty("width");
    return fits;
  }, graph, activity("obsolete")), true);
  await inspect(node("todo:root"));
  assert.equal(await textAt(`${task("root")} .collaboration-status`), "待接单");
  assert.deepEqual(await activityIds(task("root")), ["waiting"]);
  assert.match(await page((selector) => document.querySelector(selector).getAttribute("aria-label"), activity("waiting")), /查看执行记录/);
  pass("FLOW-20", "the collaboration tab shows project-scoped assignments and grouped dispatches with current and historical runs");

  const cdp = window.webContents.debugger;
  cdp.attach("1.3");
  try {
    await page((selector) => document.querySelector(selector).focus(), `${inspector} .collaboration-close`);
    const tab = { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 };
    await cdp.sendCommand("Input.dispatchKeyEvent", { ...tab, type: "rawKeyDown" });
    await cdp.sendCommand("Input.dispatchKeyEvent", { ...tab, type: "keyUp" });
    await until((selector) => document.activeElement.matches(`${selector}:focus-visible`), activity("waiting"));
    const enter = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 };
    await cdp.sendCommand("Input.dispatchKeyEvent", { ...enter, type: "keyDown", text: "\r", unmodifiedText: "\r" });
    await cdp.sendCommand("Input.dispatchKeyEvent", { ...enter, type: "keyUp" });
  } finally {
    cdp.detach();
  }
  await expectRunFocus("waiting");
  assert.equal(await textAt(graph), undefined);
  await click("打开本机会话");
  assert.deepEqual(await destination(), ["session", "session", { spaceId: "a", todoId: "root", projectId: "project-a" }]);
  const revised = { ...board, todos: board.todos.map((todo) => todo.id === "root" ? { ...todo, version: 6 } : todo) };
  await update({ snapshots: { a: revised }, workers: [], nav: [] });
  await click("刷新");
  const titleInput = '.space-detail-overview input[name="title"]';
  await waitFor(titleInput);
  await set(titleInput, "Unpublished draft");
  await update({ snapshots: { a: { ...revised, todos: revised.todos.map((todo) => todo.id === "root"
    ? { ...todo, title: "Updated release parent", version: 7 } : todo) } } });
  await click("刷新");
  assert.match(await textAt(".space-note[role=alert]"), /Todo 已更新，当前草稿仍保留/);
  assert.equal(await page((selector) => document.querySelector(selector).matches(":disabled"), titleInput), true);
  await openRelationships();
  assert.match(await textAt(node("todo:root")), /Updated release parent/);
  await inspect(childDispatch);
  await page(() => {
    window.confirm = (message) => { fixture.state.confirmation = message; return false; };
  });
  await clickAt(activity("obsolete"));
  assert.equal(await page(() => fixture.state.todoId), "root");
  assert.equal(await page(() => fixture.state.confirmation), "放弃当前 Todo 草稿？");
  assert.equal(await textAt(selectedTab), "协作关系");
  assert.equal(await page((selector) => document.querySelector(selector).value, titleInput), "Unpublished draft");
  await page(() => { window.confirm = () => true; });
  await update({ hold: ["space.get:a"] });
  await clickAt(activity("obsolete"));
  await expectRunFocus("obsolete");
  assert.equal(await textAt(".space-todo-heading h2"), "Release child");
  await update({ hold: [] });
  await release("space.get:a");
  await expectRunFocus("obsolete");
  assert.equal(await textAt(".space-note[role=alert]"), undefined);
  assert.deepEqual(await page(() => fixture.state.nav), []);
  pass("FLOW-21", "keyboard navigation focuses the current run, and child run links preserve or discard a stale draft on confirmation");

  await click("上级 Todo · Updated release parent");
  assert.equal(await textAt(".space-todo-heading h2"), "Updated release parent");
  await openRelationships();
  await inspect(node("todo:child"));
  await clickAt(`${task("child")} button.collaboration-task-title`);
  await until(() => document.activeElement.matches(".space-todo-heading h2") && document.activeElement.textContent === "Release child");
  assert.equal(await textAt(".space-todo-heading h2"), "Release child");
  await openRelationships();
  await click("新建子 Todo");
  assert.equal(await textAt(".space-detail h2"), "新建子 Todo");
  assert.match(await textAt(".space-detail"), /上级 Todo · Release child/);
  const archived = {
    ...board, projects: [{ ...project, archived: true }],
    todos: board.todos.map((todo) => todo.assigneeId === "me" ? { ...todo, assigneeId: undefined, status: "done", version: 7 } : todo),
    runs: board.runs.filter((run) => run.id !== "waiting"),
  };
  await update({ boardKey: "archived", todoId: "root", snapshots: { a: archived } });
  await waitFor(selectedTab);
  assert.match(await textAt(".space-todo-heading"), /负责人：未指派/);
  await openRelationships();
  await waitFor(rootDispatch);
  assert.deepEqual(await relations(), [
    "assignment todo:child → member:member",
    "dispatch member:dispatcher → agent:followup-agent",
    "dispatch member:dispatcher → agent:registered-agent",
  ]);
  assert.match(await textAt(node("todo:same-owner")), /Same owner child/);
  assert.doesNotMatch(await textAt(graph), /新建子 Todo/);
  await inspect(node("todo:root"));
  assert.match(await textAt(activity("second-result")), /已提交验收/);
  assert.deepEqual(await activityIds(task("root")), ["second-result"]);
  await clickAt(activity("second-result"));
  await expectRunFocus("second-result");
  assert.match(await textAt("#space-run-second-result"), /Updated summary/);
  assert.doesNotMatch(await textAt(".space-detail"), /新建子 Todo/);
  pass("FLOW-22", "parent and child navigation work across tabs, and archived projects keep run history accessible and creation unavailable");

  const legacy = {
    id: "a", name: "Legacy space", role: "owner", actorId: "me", members, agents, groups: [],
    todos: [sharedTodo("legacy", "Legacy work", "me", { projectId: undefined })],
    runs: [sharedRun("legacy-run", "legacy", "running", 5, { dispatchedBy: undefined })],
  };
  await update({ boardKey: "legacy", todoId: "legacy", projectId: null, snapshots: { a: legacy } });
  await openRelationships();
  await waitFor(edge("assignment", "todo:legacy", "member:me"));
  assert.deepEqual(await relations(), ["assignment todo:legacy → member:me"]);
  assert.match(await textAt(node("todo:legacy")), /Legacy work/);
  assert.match(await textAt(node("member:me")), /Todo Owner.*负责人/s);
  assert.doesNotMatch(await textAt(graph), /新建子 Todo|Agent 交付/);
  await inspect(node("agent:registered-agent"));
  assert.equal(await textAt(`${task("legacy")} .collaboration-status`), "运行中");
  await clickAt(activity("legacy-run"));
  await expectRunFocus("legacy-run");
  pass("FLOW-23", "legacy snapshots show the executor without project metadata or a recorded dispatcher");
}

app.whenReady().then(run).then(() => {
  for (const win of BrowserWindow.getAllWindows()) win.destroy();
  rmSync(profile, { recursive: true, force: true });
  app.exit(0);
}, (error) => {
  console.error(error);
  for (const win of BrowserWindow.getAllWindows()) win.destroy();
  rmSync(profile, { recursive: true, force: true });
  app.exit(1);
});
