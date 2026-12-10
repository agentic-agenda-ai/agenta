const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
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
        const openSession = (id) => state.nav.push(["session", id]);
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
  writeFileSync(join(profile, "index.html"), '<meta charset="utf-8"><main id="root"></main><script src="./fixture.js"></script>');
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
    id, todoId, status, todoVersion, agentId: "registered-agent", dispatchedBy: "me", updatedAt, ...overrides,
  });
  const project = { id: "project-a", name: "Project A", reviewPolicy: "assignee", archived: false, agentIds: ["registered-agent"] };
  const members = [
    { id: "me", name: "Todo Owner", role: "owner", active: true },
    { id: "member", name: "Child Owner", role: "member", active: true },
    { id: "agent-owner", name: "Agent Owner", role: "member", active: true },
  ];
  const agents = [{ id: "registered-agent", name: "Remote Agent", memberId: "agent-owner", active: true, online: true, runtime: "fake" }];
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
      sharedRun("obsolete", "child", "running", 4),
    ],
  });
  const task = (id) => `.collaboration-task[data-task-id="${id}"]`;
  const activity = (id) => `.collaboration-activity[data-activity-id="${id}"]`;
  const textAt = (selector) => page((selector) => document.querySelector(selector)?.innerText, selector);
  const clickAt = (selector) => page((selector) => fixture.act(() => document.querySelector(selector).click()), selector);
  const focusedId = () => page(() => document.activeElement.id);

  await update({ mode: "board", todoId: "root", projectId: "project-a", snapshots: { a: board }, workers: [], nav: [] });
  assert.match(await textAt(".collaboration-graph > .collaboration-participant .collaboration-person"), /Todo Owner.*负责人/s);
  assert.match(await textAt(".collaboration-branches .collaboration-person"), /Child Owner.*负责人/s);
  assert.match(await textAt(`.collaboration-branches ${task("same-owner")}`), /Same owner child/);
  assert.match(await textAt(activity("waiting")), /Remote Agent · 由 Agent Owner 提供.*待接单/s);
  assert.equal(await textAt(`${task("root")} .collaboration-status`), "待接单");
  assert.match(await textAt(activity("obsolete")), /旧版本执行/);
  assert.equal(await textAt(`${task("child")} .collaboration-status`), "进行中");
  assert.equal(await textAt(`${task("root")} .collaboration-meta`), "Agent 交付 2 轮");
  assert.equal(await textAt(`${task("child")} .collaboration-meta`), undefined);
  assert.equal(await textAt(activity("second-result")), undefined);
  assert.equal(await textAt(activity("failed")), undefined);
  assert.match(await textAt("#space-run-first-result"), /Public summary/);
  assert.equal(await textAt(task("other")), undefined);
  pass("FLOW-20", "project graph keeps parent and child cards distinct and shows current runs with all verifiable Agent submissions counted");

  await clickAt(activity("waiting"));
  assert.equal(await focusedId(), "space-run-waiting");
  assert.match(await page((selector) => document.querySelector(selector).getAttribute("aria-label"), activity("waiting")), /查看执行记录/);
  const revised = { ...board, todos: board.todos.map((todo) => todo.id === "root" ? { ...todo, version: 6 } : todo) };
  await update({ snapshots: { a: revised } });
  await click("刷新");
  await page(() => { window.confirm = () => false; });
  await set(".space-detail input[name=title]", "Unpublished draft");
  await clickAt(activity("obsolete"));
  assert.equal(await textAt(".space-todo-heading h2"), "Release parent");
  assert.equal(await page(() => document.querySelector(".space-detail input[name=title]").value), "Unpublished draft");
  await page(() => { window.confirm = () => true; });
  await clickAt(activity("obsolete"));
  assert.equal(await textAt(".space-todo-heading h2"), "Release child");
  assert.equal(await focusedId(), "space-run-obsolete");
  assert.deepEqual(await page(() => fixture.state.nav), []);
  pass("FLOW-21", "run links focus the correct shared execution record after confirming a draft discard");

  await click("上级 Todo · Release parent");
  assert.equal(await textAt(".space-todo-heading h2"), "Release parent");
  await clickAt(`${task("child")} .collaboration-task-title`);
  assert.equal(await textAt(".space-todo-heading h2"), "Release child");
  await click("新建子 Todo");
  assert.equal(await textAt(".space-detail h2"), "新建子 Todo");
  assert.match(await textAt(".space-detail"), /上级 Todo · Release child/);
  const archived = {
    ...board, projects: [{ ...project, archived: true }],
    todos: board.todos.map((todo) => todo.assigneeId === "me" ? { ...todo, assigneeId: undefined, status: "done", version: 7 } : todo),
    runs: board.runs.filter((run) => run.id !== "waiting"),
  };
  await update({ boardKey: "archived", todoId: "root", snapshots: { a: archived } });
  assert.match(await textAt(".collaboration-graph > .collaboration-participant .collaboration-person"), /未指派/);
  assert.match(await textAt(`.collaboration-branches ${task("same-owner")}`), /Same owner child/);
  assert.match(await textAt(activity("second-result")), /已提交验收/);
  assert.equal(await textAt(activity("first-result")), undefined);
  assert.doesNotMatch(await textAt(".collaboration-graph"), /新建子 Todo/);
  pass("FLOW-22", "parent and child navigation remain available and archived projects show the latest record and keep creation disabled");

  const legacy = {
    id: "a", name: "Legacy space", role: "owner", actorId: "me", members, agents, groups: [],
    todos: [sharedTodo("legacy", "Legacy work", "me", { projectId: undefined })],
    runs: [sharedRun("legacy-run", "legacy", "running", 5)],
  };
  await update({ boardKey: "legacy", todoId: "legacy", projectId: null, snapshots: { a: legacy } });
  assert.equal(await textAt(`${task("legacy")} .collaboration-status`), "运行中");
  assert.doesNotMatch(await textAt(".collaboration-graph"), /新建子 Todo|Agent 交付/);
  await clickAt(activity("legacy-run"));
  assert.equal(await focusedId(), "space-run-legacy-run");
  pass("FLOW-23", "legacy snapshots render the collaboration graph without project metadata");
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
