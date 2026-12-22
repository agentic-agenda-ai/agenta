const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { app, BrowserWindow } = require("electron");

const profile = mkdtempSync(join(tmpdir(), "agenta-standalone-conversation-"));
app.setPath("userData", profile);

function installFixture() {
  const at = "2026-12-04T08:00:00Z";
  const workspace = { id: "repo", name: "Fixture repository", path: "/fixture/repo", kind: "repo" };
  const agents = [
    { id: "primary", name: "Primary fixture agent" },
    { id: "alternate", name: "Alternate fixture agent" },
  ].map((agent) => ({ ...agent, runtime: "fake", model: "fake-smart", effort: "medium" }));
  const session = {
    id: "standalone", title: "Independent fixture chat", todoId: null, agentId: "primary", workspaceId: workspace.id,
    runtime: "fake", model: "fake-smart", effort: "medium", status: "waiting_input", worktreePath: "/fixture/worktree",
    branch: "agenta/standalone", eventCount: 1, unread: false, createdAt: at, updatedAt: at,
    sidebar: { pinned: false, settled: true, snoozedUntil: null },
  };
  const snapshot = {
    settings: { onboarded: true, defaultAgentId: "primary" },
    agents, workspaces: [workspace], projects: [{ id: "personal", name: "个人待办", isDefault: true, archived: false }],
    sessions: [session], todos: [], groups: [], memberships: [], inbox: [], routines: [], memories: [], runtimes: [],
    machines: [], sources: [], pendingActions: [], appVersion: "test", home: "/fixture",
  };
  const event = { kind: "user_message", text: "Seeded independent prompt", seq: 1, createdAt: at };
  const activity = [];
  const artifact = { source: "workspace", path: "report.md", title: "Fixture report", format: "markdown", updatedAt: at, sizeBytes: 22 };
  const overflowArtifacts = [
    { source: "workspace", path: "fixture-long-artifact-one-with-a-deliberately-verbose-filename.md", title: "Fixture long artifact one with a deliberately verbose title", format: "markdown", updatedAt: at, sizeBytes: 22 },
    { source: "workspace", path: "fixture-long-artifact-two-with-another-deliberately-verbose-filename.md", title: "Fixture long artifact two with another deliberately verbose title", format: "markdown", updatedAt: at, sizeBytes: 22 },
    { source: "workspace", path: "fixture-long-artifact-three-with-a-third-deliberately-verbose-filename.md", title: "Fixture long artifact three with a third deliberately verbose title", format: "markdown", updatedAt: at, sizeBytes: 22 },
    { source: "workspace", path: "fixture-long-artifact-image-with-a-deliberately-verbose-filename.png", title: "Fixture long image artifact with a deliberately verbose title", format: "image", updatedAt: at, sizeBytes: 22 },
    { source: "workspace", path: "fixture-long-artifact-binary-with-a-deliberately-verbose-filename.bin", title: "Fixture long binary artifact with a deliberately verbose title", format: "file", updatedAt: at, sizeBytes: 22 },
  ];
  const htmlContent = [
    "<!doctype html>",
    "<button id=\"fixture-counter\" type=\"button\">Fixture HTML counter 0</button>",
    "<script>",
    "  let count = 0;",
    "  const button = document.getElementById('fixture-counter');",
    "  button.addEventListener('click', () => {",
    "    count += 1;",
    "    button.textContent = 'Fixture HTML counter ' + count;",
    "    parent.postMessage({ type: 'fixture-html-click', count }, '*');",
    "  });",
    "  addEventListener('message', (event) => {",
    "    if (event.data === 'fixture-html-click') button.click();",
    "  });",
    "  let isolated = false;",
    "  try { void parent.document; } catch (error) { isolated = error.name === 'SecurityError'; }",
    "  parent.postMessage({ type: 'fixture-html-ready', isolated, bridge: typeof window.agenta }, '*');",
    "</script>",
  ].join("\n");
  const htmlArtifact = { source: "workspace", path: "interactive.html", title: "Interactive HTML report", format: "text", updatedAt: at, sizeBytes: htmlContent.length };
  const htmArtifact = { source: "workspace", path: "legacy.htm", title: "Legacy HTM report", format: "text", updatedAt: at, sizeBytes: htmlContent.length };
  const businessArtifacts = ["pa3", "pa4", "pa5", "pa6"].map((dir) => ({
    sessionId: "standalone", agentName: `Agent ${dir}`, sessionTitle: "Independent fixture chat",
    source: "workspace", path: `${dir}/business-main.md`, title: `Business main ${dir}`,
    format: "markdown", role: "deliverable", pinned: false, exists: true, updatedAt: at, sizeBytes: 22,
  }));
  const legacyDaemonArtifact = { ...artifact, path: "legacy-daemon.md", title: "Legacy daemon report" };
  const fixture = window.fixture = {
    calls: [], unexpected: [], linkReplies: [], listCalls: [],
    overflowArtifactNames: overflowArtifacts.map((entry) => entry.path.split("/").at(-1)),
  };
  fixture.clipboardWrites = [];
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { async writeText(text) { fixture.clipboardWrites.push(text); } },
  });
  window.agenta = {
    ...window.agenta,
    onTabShortcut(callback) {
      const { ipcRenderer } = require("electron");
      const listener = (_event, command) => callback(command);
      ipcRenderer.on("agenta:tab-shortcut", listener);
      return () => ipcRenderer.removeListener("agenta:tab-shortcut", listener);
    },
    onOpenView(callback) {
      fixture.openTarget = callback;
      return () => { delete fixture.openTarget; };
    },
    async openLocalFile(path, action) {
      fixture.calls.push({ method: "openLocalFile", params: { path, action } });
    },
    async openSessionArtifact(sessionId, source, path, action) {
      fixture.calls.push({ method: "openSessionArtifact", params: { sessionId, source, path, action } });
    },
    async listSessionFiles(sessionId, directory) {
      fixture.listCalls.push({ sessionId, directory });
      return [{ name: "business-main.md", directory: false }];
    },
  };
  const search = fixture.search = {
    id: "7a6a5edd-5cf7-4c88-9aa2-da1601f96619",
    archivedId: "b27f9b2b-e339-4d56-8376-ec67b0b6f7ac",
    pending: [],
    removeOwner() {
      const old = snapshot.sessions.find((s) => s.id === this.archivedId);
      old.agentId = "deleted";
      old.agentNameSnapshot = "Past owner";
      this.publish({ type: "bootstrap", bootstrap: snapshot });
    },
    seed() {
      const idle = { ...session, todoId: null, status: "waiting_input", pendingApproval: null, turnId: null, eventCount: 1 };
      snapshot.sessions.push(
        { ...idle, id: this.id, title: "Searchable fixture chat",
          sidebar: { pinned: false, settled: false, snoozedUntil: new Date(Date.now() + 3_600_000).toISOString() } },
        { ...idle, id: "search-other", title: "Other workspace fixture chat", workspaceId: null },
        { ...idle, id: this.archivedId, title: "Archived fixture chat", status: "archived" },
        { ...idle, id: "search-running", title: "Running fixture chat", status: "running" },
        { ...idle, id: "search-failed", title: "Failed fixture chat", status: "failed" },
        { ...idle, id: "search-question", title: "Question fixture chat", status: "running", turnId: "question-turn" },
        { ...idle, id: "search-approval", title: "Approval fixture chat", status: "running",
          pendingApproval: { id: "fixture-approval", title: "Confirm fixture approval" } },
      );
      // Expose the workspace navigation for the scoped search check.
      delete snapshot.projects;
      this.publish({ type: "bootstrap", bootstrap: snapshot });
      this.question("question_requested", 2);
    },
    question(kind, seq) {
      this.publish({ type: "sessionEvent", event: {
        id: `question-${seq}`, sessionId: "search-question", seq, kind, createdAt: at,
        data: { requestId: "fixture-question", turnId: "question-turn" },
      } });
    },
  };

  window.WebSocket = class {
    static CONNECTING = 0;
    static OPEN = 1;
    readyState = 0;

    constructor() {
      search.publish = (event) => this.onmessage?.({ data: JSON.stringify(event) });
      fixture.pushActivity = (row, patch) => {
        const seq = activity.length + 2;
        const record = { id: `activity-${seq}`, sessionId: session.id, seq, createdAt: new Date().toISOString(), ...row };
        activity.push(record);
        this.onmessage?.({ data: JSON.stringify({ type: "sessionEvent", event: record }) });
        Object.assign(session, patch, { eventCount: seq, updatedAt: new Date().toISOString() });
        this.onmessage?.({ data: JSON.stringify({ type: "sessionUpserted", session }) });
      };
      fixture.updateSession = (change) => {
        Object.assign(session, change, { updatedAt: new Date().toISOString() });
        this.onmessage?.({ data: JSON.stringify({ type: "sessionUpserted", session }) });
      };
      queueMicrotask(() => { this.readyState = 1; this.onopen?.(); });
    }

    close() { this.readyState = 3; }

    send(message) {
      const { id, method, params } = JSON.parse(message);
      const emit = (payload) => this.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", id, ...payload }) });
      const reply = (result) => emit({ result });
      fixture.calls.push({ method, params });
      if (
        method === "delivery.enqueue" &&
        (params.target === "search-approval" ||
          (params.kind === "approval" && params.target === session.id) ||
          (params.kind === "turn_completed" && params.target === session.id))
      ) {
        return reply(null);
      }
      const target = snapshot.sessions.find((entry) => entry.id === params.sessionId);
      switch (method) {
        case "app.bootstrap": return reply(snapshot);
        case "memory.status": return reply({ synced: true, omittedIds: [] });
        case "space.list":
        case "spaceWorker.list":
        case "delivery.due":
        case "runtime.subscriptionQuotas":
        case "runtime.update.status":
        case "runtime.conversationSkills":
        case "approval.listForTodo":
        case "todo.listCopies": return reply([]);
        case "app.storageStats": return reply({ sizeBytes: 0, reclaimableBytes: 0, busy: false });
        case "session.events": {
          const first = target?.eventCount ? [{ ...event, sessionId: target.id, id: `${target.id}-prompt` }] : [];
          const history = target?.id === session.id ? [...first, ...activity] : first;
          return reply({ session: target, events: history.filter((entry) => entry.seq > (params.afterSeq ?? 0)) });
        }
        case "session.queue": return reply({ messages: [], paused: false, sendingId: null, error: null });
        case "session.runtimeActive": return reply(false);
        case "runtime.conversationCatalog": return reply({ status: "unavailable" });
        case "session.approve":
          Object.assign(session, { status: "waiting_input", pendingApproval: null, turnId: null, updatedAt: new Date().toISOString() });
          return reply({ ok: true });
        case "session.search":
          search.pending.push({ query: params.query, reply });
          return;
        case "session.artifacts": return reply([artifact, ...overflowArtifacts, htmlArtifact, htmArtifact]);
        case "session.artifactLocation":
          return reply(params.source === "antigravity"
            ? "/fixture/antigravity/" + params.path
            : "/fixture/worktree/" + params.path);
        case "file.preview":
          return reply({ content: params.path.endsWith(".md")
            ? "![local diagram](fig.png) [source](demo.html) [directory](scripts/)"
            : "<script>window.fixtureExecuted = true</script>", truncated: false });
        case "session.resolveLink": {
          if (params.path === "~/demo.md" || params.path === "demo.html") {
            const title = params.path.split("/").pop();
            return reply({ status: "external_file", file: {
              path: "/Users/demo/" + title, displayPath: "~/" + title, title,
              format: title.endsWith("md") ? "markdown" : "text", updatedAt: at,
            } });
          }
          if (params.path === "scripts/") return reply({ status: "external_directory",
            path: "/Users/demo/scripts", displayPath: "~/scripts" });
          if (params.path === "interactive.html") return reply({ status: "resolved", artifact: htmlArtifact });
          if (params.path === "legacy.htm") return reply({ status: "resolved", artifact: htmArtifact });
          if (params.path === "ambiguous.md") return reply({ status: "ambiguous", candidates: businessArtifacts });
          if (params.path === "results/business-pa8/" || params.path === "results/business-pa8") {
            return reply({ status: "directory", source: "workspace", path: "results/business-pa8", sessionId: "standalone" });
          }
          if (params.path === "legacy-daemon.md") {
            return emit({ error: { code: -32601, message: "Method not found: session.resolveLink" } });
          }
          if (params.path === "broken.md") {
            return emit({ error: { code: -32000, message: "Link resolution failed" } });
          }
          if (params.path === "/tmp/fixture-report.md" || params.path === "missing.md" ||
              params.path === "/tmp/fixture-very-long-directory-name/nested/missing-report.md") {
            fixture.linkReplies.push((outcome) => outcome
              ? reply(outcome)
              : reply({ status: "resolved", artifact: { ...artifact, path: "missing.md", title: "Recovered report" } }));
            return;
          }
          if (params.path === "report.md" || params.path === "report.md:2:3") {
            return reply({ status: "resolved",
              artifact: params.path === "report.md:2:3" ? { ...artifact, line: 2, column: 3 } : artifact });
          }
          return emit({ error: { code: -32000, message: `Unexpected link path: ${params.path}` } });
        }
        case "session.resolveFile":
          if (params.path === "legacy-daemon.md") return reply(legacyDaemonArtifact);
          fixture.unexpected.push(`session.resolveFile:${params.path}`);
          return emit({ error: { code: -32601, message: "Unexpected legacy resolveFile fallback" } });
        case "session.artifactPreview": return reply({
          content: /^(?:pa3|pa4|pa5|pa6)\/business-main\.md$/.test(params.path)
            ? `Business report preview for ${params.path}`
            : /\.html?$/i.test(params.path) ? htmlContent : "Fixture report preview\nSecond line of fixture report" +
              (params.path === "report.md" ? "\n\nLong report paragraph.".repeat(90) : ""),
          truncated: params.path === "legacy.htm" && fixture.partialHtml === true,
        });
        case "session.changeSources": return reply({ git: true, baseBranch: "main", branches: ["main"], commits: [], turns: [] });
        case "session.diff":
        case "session.changes": return reply({
          diff: "diff --git a/report.md b/report.md\n--- a/report.md\n+++ b/report.md\n@@ -0,0 +1 @@\n+Fixture changed line\n",
          stat: "report.md | 1 +",
        });
        case "session.configureTarget":
          Object.assign(target, { agentId: params.agentId, status: "waiting_input", sidebar: null });
          search.publish({ type: "sessionUpserted", session: target });
          return reply(target);
        case "session.archive":
        case "session.restore":
          target.status = method === "session.archive" ? "archived" : "waiting_input";
          delete target.sidebar;
          return reply(target);
        case "session.updateSidebar": {
          const { type, title } = params.action;
          if (type === "rename") target.title = title;
          else if (type === "pin") target.sidebar = { pinned: true };
          else if (type === "unpin") delete target.sidebar;
          else {
            fixture.unexpected.push(`session.updateSidebar ${type}`);
            return emit({ error: { message: "Unexpected sidebar action" } });
          }
          target.updatedAt = new Date().toISOString();
          search.publish({ type: "sessionUpserted", session: target });
          return reply(target);
        }
        case "session.copy": {
          const copy = { ...target, id: "copy", title: `${target.title}（副本）`, sidebar: undefined };
          snapshot.sessions.push(copy);
          return reply(copy);
        }
        case "session.delete":
          if (fixture.deleteBlocked) return emit({ error: { code: -32009, message: "会话仍在处理消息，请稍后重试" } });
          snapshot.sessions = snapshot.sessions.filter((entry) => entry.id !== params.sessionId);
          search.publish({ type: "sessionRemoved", id: params.sessionId });
          return reply({ ok: true });
        case "session.promoteProject": {
          const project = { id: "promoted-project", name: params.name, workspaceId: target.workspaceId, archived: false, isDefault: false };
          snapshot.projects.push(project);
          return reply(project);
        }
        case "session.promote": {
          const todo = {
            id: "promoted-todo", projectId: "personal", title: target.title, status: "in_progress", priority: "medium",
            quadrant: "not_urgent_important", description: "", doneWhen: "", workspaceIds: [workspace.id],
            tags: [], plan: [], pullRequests: [], prerequisiteIds: [], progress: 0, createdAt: at, updatedAt: at,
          };
          target.todoId = todo.id;
          snapshot.todos.push(todo);
          return reply(todo);
        }
        case "session.create":
          fixture.finishCreate = () => {
            const created = { ...session, id: "created", title: params.title, todoId: null, agentId: params.agentId,
              workspaceId: params.workspaceId, eventCount: 0 };
            snapshot.sessions.push(created);
            reply(created);
          };
          return;
        case "session.send": return reply({});
        default:
          fixture.unexpected.push(method);
          return emit({ error: { message: `Unexpected fixture RPC: ${method}` } });
      }
    }
  };
}

async function run() {
  app.dock?.hide();
  // Preserve production React's mount behavior for the fixture's RPC counts.
  process.env.NODE_ENV = "production";
  const { createServer } = await import("vite");
  const vite = await createServer({ root: resolve(__dirname, ".."), logLevel: "error", cacheDir: join(profile, "vite"),
    server: { host: "127.0.0.1", port: 0, hmr: false, ws: false, watch: null } });
  const preload = join(profile, "fixture.cjs");
  writeFileSync(preload, `(${installFixture})()`);
  const win = new BrowserWindow({ show: false, width: 1280, height: 850,
    webPreferences: { preload, contextIsolation: false, backgroundThrottling: false } });
  const errors = [];
  win.webContents.on("console-message", ({ level, message }) => {
    if (level === "error") errors.push(message);
  });

  try {
    await vite.listen();
    const origin = vite.resolvedUrls.local[0];
    win.webContents.session.webRequest.onBeforeRequest(({ url }, respond) => {
      respond({ cancel: /^(https?|wss?):/.test(url) && !url.startsWith(origin) });
    });
    require("../electron/tab-shortcuts.cjs")(win.webContents);
    await win.loadURL(`${origin}?port=1`);
    const page = (fn, ...args) => win.webContents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`);
    async function until(fn, ...args) {
      for (let attempt = 0; attempt < 160; attempt++) {
        if (await page(fn, ...args)) return;
        await delay(25);
      }
      assert.fail(`Expected ${fn} ${JSON.stringify(args)}\n${await page(() => document.body.innerText)}\n${errors.join("\n")}`);
    }
    const click = (selector, label) => until((selector, label) => {
      const button = [...document.querySelectorAll(selector)].find((entry) =>
        entry.checkVisibility({ visibilityProperty: true }) && !entry.matches(":disabled") &&
        (label == null || entry.textContent.includes(label)));
      if (!button) return false;
      button.click();
      return true;
    }, selector, label);
    const shows = (selector, value) => until((selector, value) => [...document.querySelectorAll(selector)].some((entry) =>
      entry.checkVisibility({ visibilityProperty: true }) && entry.textContent.includes(value)), selector, value);
    const absent = (selector) => until((selector) => !document.querySelector(selector), selector);
    const fill = async (selector, text) => {
      await until((selector) => {
        const el = document.querySelector(selector);
        if (!el) return false;
        return el.hasAttribute("data-composer-input")
          ? el.getAttribute("aria-disabled") !== "true"
          : el.matches(":enabled");
      }, selector);
      const isComposer = await page(async (selector, text) => {
        const input = document.querySelector(selector);
        if (input.hasAttribute("data-composer-input")) {
          input.focus();
          const range = document.createRange();
          range.selectNodeContents(input);
          const sel = window.getSelection();
          sel.removeAllRanges();
          sel.addRange(range);
          document.dispatchEvent(new Event("selectionchange"));
          await new Promise((r) => setTimeout(r, 10));
          if (input.getAttribute("data-markdown-value")) {
            input.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true }));
            if (!text && input.getAttribute("data-markdown-value")) {
              document.execCommand("delete", false);
            }
          }
          if (text) {
            document.execCommand("insertText", false, text);
          }
          return true;
        }
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value").set.call(input, text);
        input.dispatchEvent(new Event("input", { bubbles: true }));
        return false;
      }, selector, text);
      if (isComposer) {
        await until((selector, text) =>
          document.querySelector(selector)?.getAttribute("data-markdown-value") === text, selector, text);
      }
    };
    const calls = (method) => page((method) => window.fixture.calls.filter((entry) => entry.method === method)
      .map((entry) => entry.params), method);
    const key = (key, options = {}) => page((key, options) => document.activeElement.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options })), key, options);
    const row = (title) => `.list-pane .todo-row:has(.todo-title[data-tooltip="${title}"])`;
    const chatTitle = "Independent fixture chat";
    const chatRow = row(chatTitle);
    const chatWrap = `.list-pane .conversation-row-wrap:has(.todo-title[data-tooltip="${chatTitle}"])`;
    let hoverCdp;
    const hoverRow = async (selector) => {
      if (!hoverCdp) {
        win.webContents.debugger.attach("1.3");
        hoverCdp = win.webContents.debugger;
      }
      const point = await page((selector) => {
        const { x, y, width, height } = document.querySelector(selector).getBoundingClientRect();
        return { x: Math.round(x + width / 2), y: Math.round(y + height / 2) };
      }, selector);
      await hoverCdp.sendCommand("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
      await until((selector) => document.querySelector(selector)?.matches(":hover"), selector);
    };
    const menu = '.conversation-row-menu:popover-open [role="menuitem"]';
    const menuItem = (action) => `${menu}[data-item="${action}"]`;
    const menuKey = (key) => page((key) => document.activeElement.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })), key);
    const conversationMenuLabels = ["置顶", "重命名会话…",
      "转为项目…", "转为 Todo", "复制", "复制会话", "归档会话", "删除会话…"];
    const openMenu = async (row, keyboard = false) => {
      await until((row) => document.querySelector(row)?.checkVisibility(), row);
      await page((row, keyboard) => {
        const button = document.querySelector(row);
        button.focus();
        const init = { bubbles: true, cancelable: true };
        button.dispatchEvent(keyboard
          ? new KeyboardEvent("keydown", { ...init, key: "F10", shiftKey: true })
          : new MouseEvent("contextmenu", { ...init, button: 2 }));
      }, row, keyboard);
      await until((menu) => Boolean(document.querySelector(menu)), menu);
    };
    const menuLabels = () => page((menu) => [...document.querySelectorAll(`${menu}:enabled`)]
      .map((item) => item.textContent), menu);
    const recent = () => click('.side-nav button[aria-label="对话"]');
    const listMode = '.list-pane h2 select[aria-label="对话列表"]';
    const showsListMode = (value, title) => until((listMode, value, title) => {
      const select = document.querySelector(listMode);
      return select?.checkVisibility() && select.value === value && select.selectedOptions[0]?.label === title;
    }, listMode, value, title);
    const chooseListMode = (value) => page((listMode, value) => {
      const select = document.querySelector(listMode);
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    }, listMode, value);
    const dialog = '.modal[role="dialog"]';
    const pane = ".detail-pane.conversation-workspace";
    const tabs = `${pane} .conversation-workspace-tabs button`;
    const overview = `${pane} .conversation-navigator:popover-open`;
    const field = `${pane} [data-composer-input="true"][aria-label="发送消息"]`;
    const samePane = () => page((pane) => document.querySelector(pane) === window.fixture.pane, pane);

    await recent();
    await showsListMode("standalone", "最近对话");
    await absent(".list-toolbar .conversation-archive-switch");
    await shows(`${chatRow}[data-conversation-bucket="active"]`, chatTitle);
    await openMenu(chatRow);
    assert.deepEqual(await menuLabels(), conversationMenuLabels);
    await page((trigger) => document.querySelector(trigger).focus(), menuItem("copy-reference"));
    await menuKey("ArrowRight");
    await until((item) => document.activeElement.matches(item), menuItem("copy-path"));
    await menuKey("End");
    await until((item) => document.activeElement.matches(item), menuItem("copy-id"));
    await menuKey("ArrowLeft");
    await until((item) => document.activeElement.matches(`${item}[aria-expanded="false"]`), menuItem("copy-reference"));
    await menuKey("ArrowRight");
    await menuKey("ArrowDown");
    await until((item) => document.activeElement.matches(item), menuItem("copy-branch"));
    await click(menuItem("copy-branch"));
    await absent(menu);
    assert.equal(await page((row) => document.activeElement.matches(row), chatRow), true);
    assert.deepEqual(await page(() => window.fixture.clipboardWrites), ["agenta/standalone"]);
    await openMenu(chatRow, true);
    await menuKey("Escape");
    await absent(menu);
    assert.equal(await page((row) => document.activeElement.matches(row), chatRow), true);

    await openMenu(chatRow, true);
    await click(menuItem("rename"));
    await shows(`${dialog} h2`, "重命名会话");
    assert.equal(await page(() => {
      const label = document.querySelector(".conversation-project-form label");
      const input = label.querySelector("input");
      const caption = label.querySelector(".field-label").getBoundingClientRect();
      const field = input.getBoundingClientRect();
      return field.top >= caption.bottom && Math.abs(field.left - caption.left) < 0.5 &&
        Math.abs(field.width - label.getBoundingClientRect().width) < 0.5 && field.height >= 32;
    }), true, "Rename uses a full-width field below the label");
    const renamedTitle = "Renamed independent chat";
    await fill(`${dialog} input`, "  ");
    assert.equal(await page((dialog) => document.querySelector(`${dialog} button[type="submit"]`).disabled, dialog), true);
    await fill(`${dialog} input`, `  ${renamedTitle}  `);
    await click(`${dialog} button[type="submit"]`, "保存");
    await shows(row(renamedTitle), renamedTitle);
    assert.deepEqual((await calls("session.updateSidebar")).at(-1), {
      sessionId: "standalone", action: { type: "rename", title: renamedTitle },
    });
    await openMenu(row(renamedTitle), true);
    await click(menuItem("rename"));
    await fill(`${dialog} input`, chatTitle);
    await click(`${dialog} button[type="submit"]`, "保存");
    await shows(chatRow, chatTitle);

    // Hover actions keep only pin and archive; the full menu stays on right-click and Shift+F10.
    await hoverRow(chatRow);
    await until((wrap) => getComputedStyle(document.querySelector(`${wrap} .conversation-row-actions`)).opacity === "1", chatWrap);
    assert.equal(await page((wrap) => getComputedStyle(document.querySelector(`${wrap} .todo-meta-end > .todo-item-due`)).visibility, chatWrap), "hidden",
      "Hover hides the trailing time so the actions do not overlap it");
    assert.deepEqual(await page((wrap) => [...document.querySelectorAll(`${wrap} .conversation-row-action`)].map((button) => button.dataset.action), chatWrap),
      ["pin", "archive"], "Conversation hover actions keep only pin and archive");
    assert.equal(await page((wrap) => Boolean(document.querySelector(`${wrap} .conversation-row-action[data-action="more"]`)), chatWrap), false,
      "The hover more button is removed");
    await click(`${chatWrap} .conversation-row-action[data-action="pin"]`);
    await shows(`${chatRow}[data-conversation-bucket="pinned"]`, chatTitle);
    assert.deepEqual((await calls("session.updateSidebar")).at(-1), {
      sessionId: "standalone", action: { type: "pin" },
    });
    await hoverRow(`${chatRow}[data-conversation-bucket="pinned"]`);
    assert.deepEqual(await page((wrap) => [...document.querySelectorAll(`${wrap} .conversation-row-action`)].map((button) => button.dataset.action), chatWrap),
      ["unpin", "archive"], "Pinned conversation hover actions keep only unpin and archive");
    await click(`${chatWrap} .conversation-row-action[data-action="unpin"]`);
    await shows(`${chatRow}[data-conversation-bucket="active"]`, chatTitle);
    assert.deepEqual((await calls("session.updateSidebar")).at(-1), {
      sessionId: "standalone", action: { type: "unpin" },
    });
    await openMenu(chatRow);
    assert.deepEqual(await menuLabels(), conversationMenuLabels, "Right-click opens the full conversation menu");
    await menuKey("Escape");
    await absent(menu);
    assert.equal(await page((row) => document.activeElement.matches(row), chatRow), true,
      "Escape closes the context menu and returns focus to the conversation row");
    await openMenu(chatRow, true);
    assert.deepEqual(await menuLabels(), conversationMenuLabels, "Shift+F10 opens the full conversation menu");
    await menuKey("Escape");
    await absent(menu);
    assert.equal(await page((row) => document.activeElement.matches(row), chatRow), true,
      "Escape closes the keyboard-opened menu and returns focus");
    console.log("Hover quick actions pin and unpin; right-click and Shift+F10 open the full conversation menu");

    await openMenu(chatRow, true);
    await click(menuItem("pin"));
    await shows(`${chatRow}[data-conversation-bucket="pinned"]`, chatTitle);
    await until((row) => document.activeElement.matches(row), chatRow);
    await openMenu(chatRow, true);
    await click(menuItem("unpin"));
    await shows(`${chatRow}[data-conversation-bucket="active"]`, chatTitle);
    await until((row) => document.activeElement.matches(row), chatRow);
    assert.deepEqual((await calls("session.updateSidebar")).slice(-2).map(({ action }) => action.type), ["pin", "unpin"]);
    console.log("Keyboard copy submenu, rename validation, and pin/unpin focus passed");
    await click(chatRow);
    await shows(`${pane} .transcript-rows`, "Seeded independent prompt");
    await until(() => window.fixture.calls.some(({ method }) => method === "memory.status"));
    assert.ok(await page((pane) => {
      const bar = document.querySelector(pane + " .composer-footer-bar");
      return bar?.getBoundingClientRect().height > 0
        && !bar.querySelector(".memory-sync-badge, .memory-sync-warning");
    }, pane), "Standalone chat should not show a successful sync badge");
    await click(".environment-actions .titlebar-search");
    await until((field) => document.querySelector(field)?.matches(':not([aria-disabled="true"])'), field);
    await until(() => document.activeElement.matches(".conversation-list-search input"));
    await key("w", { [process.platform === "darwin" ? "metaKey" : "ctrlKey"]: true });
    await absent(pane);
    await click(chatRow);
    await shows(`${pane} .transcript-rows`, "Seeded independent prompt");
    console.log("Closing the standalone detail returns to the list without archiving");
    await absent(`${pane} .conversation-overview-trigger`);
    await absent(`${pane} .conversation-navigator-tabs`);
    assert.equal(await page((pane) => Boolean(document.querySelector(`${pane} button[aria-label="会话操作菜单"]`)), pane), false,
      "Standalone header should not duplicate the session action menu");

    await openMenu(chatRow);
    await click(menuItem("pin"));
    await shows(`${chatRow}[data-conversation-bucket="pinned"]`, chatTitle);
    await shows(`${pane} .standalone-pinned-icon`, "");
    const singleHeader = await page((pane) => {
      const heading = document.querySelector(`${pane} .conversation-workspace-heading`);
      const headerEl = heading.querySelector("header.standalone-session-heading");
      const title = heading.querySelector("h1").getBoundingClientRect();
      const pin = heading.querySelector(".standalone-pinned-icon")?.getBoundingClientRect();
      const tools = [...heading.querySelectorAll(".conversation-heading-actions .header-icon-tool")];
      const findEl = heading.querySelector('button[aria-label="在会话中查找"]');
      const triggerEl = heading.querySelector(".conversation-navigator-trigger");
      const findBtn = findEl.getBoundingClientRect();
      const trigger = triggerEl.getBoundingClientRect();
      const titleMid = (title.top + title.bottom) / 2;
      const centers = [findBtn, trigger].map((rect) => Math.abs((rect.top + rect.bottom) / 2 - titleMid));
      return {
        hasWorkspaceChip: Boolean(heading.querySelector(".standalone-workspace-chip")),
        pinGap: pin ? pin.left - title.right : null,
        pinCenterDelta: pin ? Math.abs((pin.top + pin.bottom) / 2 - titleMid) : null,
        toolCount: tools.length,
        toolLabels: tools.map((entry) => entry.getAttribute("aria-label")),
        triggerText: triggerEl.textContent.trim(),
        triggerTooltip: triggerEl.dataset.tooltip,
        triggerBorder: getComputedStyle(triggerEl).borderTopWidth,
        widths: [findBtn.width, trigger.width],
        heights: [findBtn.height, trigger.height],
        maxCenterDelta: Math.max(...centers),
        ordered: findBtn.right <= trigger.left,
        titleBackground: getComputedStyle(headerEl).backgroundColor,
      };
    }, pane);
    assert.equal(singleHeader.hasWorkspaceChip, false, "Single conversation header should not repeat the workspace label");
    assert.ok(singleHeader.pinGap !== null && singleHeader.pinGap >= 0 && singleHeader.pinGap <= 12,
      `Pinned icon should sit beside title, got gap ${singleHeader.pinGap}`);
    assert.ok(singleHeader.pinCenterDelta !== null && singleHeader.pinCenterDelta <= 1,
      `Expected pinned icon centered with title, got ${singleHeader.pinCenterDelta}`);
    assert.equal(singleHeader.toolCount, 2, "Standalone header should expose only find and overview");
    assert.deepEqual(singleHeader.toolLabels, ["在会话中查找", "会话概览"]);
    assert.equal(singleHeader.triggerText, "");
    assert.equal(singleHeader.triggerTooltip, "产物");
    assert.equal(singleHeader.triggerBorder, "0px");
    assert.deepEqual(singleHeader.widths, [28, 28]);
    assert.deepEqual(singleHeader.heights, [28, 28]);
    assert.ok(singleHeader.maxCenterDelta <= 1, `Expected toolbar centered with title, got ${singleHeader.maxCenterDelta}`);
    assert.equal(singleHeader.ordered, true);
    assert.equal(singleHeader.titleBackground, "rgba(0, 0, 0, 0)");
    await openMenu(chatRow);
    await click(menuItem("unpin"));
    await shows(`${chatRow}[data-conversation-bucket="active"]`, chatTitle);
    await absent(`${pane} .standalone-pinned-icon`);

    const inlineRenamedTitle = "Inline renamed independent chat";
    const startInlineRename = () => page((pane) => {
      document.querySelector(`${pane} .conversation-workspace-heading h1`).dispatchEvent(
        new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
    }, pane);
    const commitInlineRename = () => page((pane) => {
      document.querySelector(`${pane} input[aria-label="会话标题"]`).dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    }, pane);
    await startInlineRename();
    await until((pane) => Boolean(document.querySelector(`${pane} input[aria-label="会话标题"]`)), pane);
    await fill(`${pane} input[aria-label="会话标题"]`, `  ${inlineRenamedTitle}  `);
    await commitInlineRename();
    await shows(`${pane} .conversation-workspace-heading h1`, inlineRenamedTitle);
    await shows(row(inlineRenamedTitle), inlineRenamedTitle);
    assert.deepEqual((await calls("session.updateSidebar")).at(-1), {
      sessionId: "standalone", action: { type: "rename", title: inlineRenamedTitle },
    });
    await startInlineRename();
    await until((pane) => Boolean(document.querySelector(`${pane} input[aria-label="会话标题"]`)), pane);
    await fill(`${pane} input[aria-label="会话标题"]`, chatTitle);
    await commitInlineRename();
    await shows(`${pane} .conversation-workspace-heading h1`, chatTitle);
    await shows(chatRow, chatTitle);
    console.log("Standalone header toolbar, list pin/unpin, and inline rename passed");

    await page(() => {
      const minute = Math.floor(Date.now() / 60_000) * 60_000;
      window.fixture.turnTime = (seconds) => new Date(minute + seconds * 1000).toISOString();
      window.fixture.pushActivity({ kind: "turn_started", createdAt: window.fixture.turnTime(0), data: { turnId: "live" } },
        { status: "running", turnId: "live" });
    });
    await shows(`${pane} .transcript-working`, "已工作");
    await page(() => window.fixture.pushActivity({ kind: "reasoning_delta", text: "**Inspecting report inputs**",
      data: { source: "agent_thought_chunk", itemId: "thought", turnId: "live" } }));
    const thought = `${pane} .transcript-reasoning`;
    await shows(`${thought} > summary`, "思考中…");
    await click(`${thought} > summary`);
    await page(() => window.fixture.pushActivity({ kind: "reasoning_delta", text: "\n\nChecking the second source.",
      data: { source: "agent_thought_chunk", itemId: "thought", turnId: "live" } }));
    await shows(`${thought}[open] .md`, "Checking the second source.");
    await page(() => {
      window.fixture.pushActivity({ kind: "reasoning_delta", text: "Renderer fixture checking its workspace",
        data: { isSummary: true, itemId: "summary", turnId: "live" } });
      window.fixture.pushActivity({ kind: "reasoning_delta", text: "Hidden raw provider text" });
      window.fixture.pushActivity({ kind: "plan", data: { plan: [
        { step: "Inspect files", status: "completed" }, { step: "Verify result", status: "inProgress" },
      ] } });
      window.fixture.pushActivity({ kind: "tool_started", tool: "bash", title: "fixture read", data: { itemId: "first" } });
    });
    await shows(`${pane} .transcript-rows`, "Renderer fixture checking its workspace");
    await shows(`${pane} .transcript-rows`, "任务 1/2");
    await shows(`${pane} .transcript-rows`, "Verify result");
    const rollup = `${pane} .transcript-turn-rollup`;
    await shows(`${rollup} > summary`, "工具调用 1 次");
    assert.equal(await page((rollup) => document.querySelector(`${rollup} > summary`).textContent.includes("已运行"), rollup), false);
    await shows(`${pane} .transcript-live-status`, "fixture read");
    assert.equal(await page((pane) => document.querySelector(`${pane} .transcript-rows`).innerText.includes("Hidden raw provider text"), pane), false);
    await click(`${rollup} > summary`);
    const work = `${rollup} .transcript-action-group`;
    await click(`${work} > summary`);
    await page(() => {
      window.fixture.pushActivity({ kind: "approval_requested", data: { id: "read-approval", title: "Allow fixture read?" } });
      window.fixture.pushActivity({ kind: "approval_resolved", data: { approvalId: "read-approval", decision: "acceptForSession" } });
      window.fixture.pushActivity({ kind: "tool_output_delta", text: "Streaming fixture log", data: { itemId: "first" } });
      window.fixture.pushActivity({ kind: "tool_completed", tool: "bash", title: "fixture read", status: "completed",
        text: "Streaming fixture log", data: { itemId: "first", exitCode: 0 } });
      window.fixture.pushActivity({ kind: "file_change", status: "completed", data: { changes: [{ path: "report.md" }] } });
      window.fixture.pushActivity({ kind: "tool_started", tool: "bash", title: "fixture verify", data: { itemId: "second" } });
    });
    await shows(`${work}[open] > summary`, "fixture verify");
    await shows(`${rollup} > summary`, "已运行 1 条命令");
    await shows(`${pane} .transcript-live-status`, "fixture verify");
    assert.equal(await page((work) => document.querySelectorAll(work).length, work), 1);
    await shows(`${work}[open] .transcript-approval-receipt`, "已批准本次会话");
    await page(() => {
      window.fixture.pushActivity({ kind: "tool_completed", tool: "bash", title: "fixture verify", status: "completed",
        data: { itemId: "second", exitCode: 0 } });
      window.fixture.pushActivity({ kind: "assistant_message", createdAt: window.fixture.turnTime(20),
        text: "I will check the official release notes." });
      window.fixture.pushActivity({ kind: "tool_started", tool: "web_search", title: "联网搜索",
        data: { itemId: "search" } });
    });
    await shows(`${rollup} > summary`, "正在联网搜索…");
    await page(() => {
      window.fixture.pushActivity({ kind: "tool_completed", tool: "web_search", title: "联网搜索", status: "completed",
        data: { itemId: "search", query: "Official release notes" } });
      window.fixture.pushActivity({ kind: "tool_completed", tool: "web_search", title: "联网搜索", status: "completed",
        data: { itemId: "changelog", query: "Project changelog" } });
    });
    await shows(`${rollup} > summary`, "联网搜索 2 次");
    await shows(`${pane} .transcript-live-status`, "Project changelog");
    assert.equal(await page((rollup) => document.querySelector(`${rollup} > summary`).textContent.includes("工具调用"), rollup), false);
    await page(() => {
      window.fixture.pushActivity({ kind: "assistant_message", createdAt: window.fixture.turnTime(52),
        text: "The fixture finished.\n\n把这 $K$ 个 block 拼成长度 $8K$ 的序列（最多 $4096$），一次 **forward 并行送进 Draft 模型**。\n\n" +
          "Long reply body. ".repeat(700) + "\n\n[Generated report](report.md) · [Report line](report.md#L2C3) · " +
          "[Temporary report](/tmp/fixture-report.md) · [Missing report](missing.md) · " +
          "[Ambiguous report](ambiguous.md) · [Business directory](results/business-pa8/) · " +
          "[Legacy daemon report](legacy-daemon.md) · [Broken report](broken.md) · " +
          "[Long missing report](/tmp/fixture-very-long-directory-name/nested/missing-report.md) · " +
          "[Interactive report](interactive.html) · [Legacy report](legacy.htm) · `~/demo.md`" });
      window.fixture.pushActivity({ kind: "turn_completed", status: "completed", createdAt: window.fixture.turnTime(55),
        data: { turnId: "live" } },
        { status: "waiting_input", turnId: null });
    });
    await shows(`${pane} .transcript-rows`, "The fixture finished.");
    await absent(`${pane} .transcript-working`);
    const worked = `${pane} .transcript-finished-work`;
    await shows(`${worked}:not([open]) > summary`, "已工作 55 秒");
    await absent(`${pane} .transcript-rows > .transcript-approval-receipt`);
    await until((worked) => document.querySelector(worked).querySelectorAll(".transcript-message footer time").length === 0, worked);
    const assistant = `${pane} .transcript-message.assistant:last-child`;
    const copyAction = `${assistant} footer button[aria-label="复制消息全文"]`;
    const measureTime = () => page((assistant, pane) => {
      const reply = document.querySelector(assistant);
      const prompt = document.querySelector(`${pane} .transcript-message.user`);
      const footer = reply.querySelector("footer");
      return {
        assistantTime: footer.querySelector("time").getBoundingClientRect().left,
        assistantActions: footer.querySelector(".transcript-actions").getBoundingClientRect().right,
        userTime: prompt.querySelector("footer time").getBoundingClientRect().right,
        userBubble: prompt.querySelector(".user-message").getBoundingClientRect().right,
      };
    }, assistant, pane);
    const beforeFocus = await measureTime();
    assert.ok(beforeFocus.assistantTime > beforeFocus.assistantActions);
    assert.equal(beforeFocus.userTime, beforeFocus.userBubble);
    const footerOpacity = () => page((assistant) => getComputedStyle(document.querySelector(`${assistant} footer`)).opacity, assistant);
    assert.equal(await footerOpacity(), "0");
    await page((copyAction) => document.querySelector(copyAction).focus(), copyAction);
    assert.equal(await footerOpacity(), "1");
    assert.deepEqual(await measureTime(), beforeFocus);
    await click(copyAction);
    assert.match(await page(() => window.fixture.clipboardWrites.at(-1)), /^The fixture finished\./);
    const toolbar = ".message-selection-toolbar";
    const sample = "把这 $K$ 个 block 拼成长度 $8K$ 的序列（最多 $4096$），一次 forward 并行送进 Draft 模型。";
    const selectFormula = async () => {
      await page(async (assistant) => {
        const paragraph = document.querySelector(assistant + " p:has(.katex)");
        paragraph.scrollIntoView({ block: "center" });
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const range = document.createRange();
        range.selectNodeContents(paragraph);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        paragraph.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
      }, assistant);
      await shows(toolbar, "引用");
    };
    await selectFormula();
    const geometry = await page((toolbar, assistant) => {
      const pop = document.querySelector(toolbar).getBoundingClientRect();
      const rect = window.getSelection().getRangeAt(0).getBoundingClientRect();
      return {
        height: pop.height, gap: rect.top - pop.bottom,
        inside: pop.left >= 12 && pop.top >= 8 && pop.right <= innerWidth - 12 && pop.bottom <= innerHeight,
        footerBelow: document.querySelector(assistant + " footer").getBoundingClientRect().top > innerHeight,
      };
    }, toolbar, assistant);
    console.log("Selection toolbar", geometry);
    assert.ok(geometry.inside && geometry.footerBelow && geometry.height === 30 && Math.abs(geometry.gap - 8) <= 1);
    await click(toolbar + " button", "复制");
    await absent(toolbar);
    assert.equal(await page(() => window.fixture.clipboardWrites.at(-1)), sample);
    await selectFormula();
    await key("Escape");
    await absent(toolbar);
    await selectFormula();
    await page(() => { document.querySelector(".session-conversation .event-log").scrollTop += 20; });
    await absent(toolbar);
    await selectFormula();
    await page((toolbar) => {
      const button = document.querySelector(toolbar + " button");
      button.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
      if (window.getSelection().isCollapsed) throw new Error("selection lost before click");
      button.click();
    }, toolbar);
    await absent(toolbar);
    await until((sample, field) =>
      document.querySelector(".conversation-context-source")?.dataset.tooltip === sample &&
      document.activeElement === document.querySelector(field), sample, field);
    await click(".conversation-context-remove");
    await absent(".conversation-context-source");
    await page((assistant) => {
      const range = document.createRange();
      range.setStart(document.querySelector(".transcript-message.user .user-message"), 0);
      range.setEnd(document.querySelector(assistant + " p:has(.katex)"), 1);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }, assistant);
    await absent(toolbar);
    await page(() => window.getSelection().removeAllRanges());
    await click(assistant + ' footer [aria-label="引用消息"]');
    await until(() => document.querySelector(".conversation-context-source")?.dataset.tooltip.startsWith("The fixture finished."));
    await click(".conversation-context-remove");
    await absent(".conversation-context-source");
    console.log("PASS long reply formula copy, selected quote, whole-message quote, focus and dismissal");
    const progressSeq = await page((worked) => Number(document.querySelector(`${worked} .transcript-message`).dataset.messageSeq), worked);
    await page((seq) => window.fixture.openTarget({ view: "sessions", sessionId: "standalone", seq }), progressSeq);
    await shows(`${worked}[open] [data-target]`, "I will check");
    await shows(`${thought} > summary`, "思考过程");
    console.log("Live and completed timing, approval receipts, deep links, and quiet message actions passed");

    // Shared approval geometry and dedup are covered in conversation.electron.cjs;
    // keep the independent session check short.
    const scriptBase = ["python3 - <<'PY'", ...Array.from({ length: 58 }, (_, i) => `print("fixture approval step ${i + 1}")`), "print('APPROVAL-SCRIPT-END')", "PY"].join("\n");
    const standaloneScript = `${scriptBase}\n#${"x".repeat(2484 - scriptBase.length - 2)}`;
    await page((script) => window.fixture.updateSession({
      runtime: "dsh", model: "dsh-fast", status: "waiting_approval", turnId: "standalone-approval",
      pendingApproval: {
        id: "standalone-approval", sessionId: "standalone", kind: "command", title: `需要批准：${script}`,
        detail: "Fixture permission", command: script, cwd: "/fixture",
        options: [{ id: "allow", label: "Allow", tone: "primary" }, { id: "deny", label: "Deny", tone: "danger" }],
        createdAt: "2026-12-04T08:00:00Z",
      },
    }), standaloneScript);
    await shows(`${pane} .approval-card`, "APPROVAL-SCRIPT-END");
    await until(() => window.fixture.calls.some((call) => call.method === "delivery.enqueue" && call.params.kind === "approval"));
    assert.deepEqual(await page(() => window.fixture.calls
      .filter((call) => call.method === "delivery.enqueue" && call.params.kind === "approval")
      .map((call) => [call.params.target, call.params.payload?.approvalId, call.params.idempotencyKey])),
      [["standalone", "standalone-approval", "approval:standalone-approval"]]);
    const standaloneApproval = await page((pane) => {
      const card = document.querySelector(`${pane} .approval-card`);
      const detail = card.querySelector(".todo-approval-detail");
      detail.scrollTop = detail.scrollHeight;
      const button = card.querySelector(".approval-actions button");
      const r = button.getBoundingClientRect();
      return {
        text: detail.innerText,
        atBottom: detail.scrollHeight > detail.clientHeight && detail.scrollTop + detail.clientHeight >= detail.scrollHeight - 1,
        hit: button.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)),
      };
    }, pane);
    assert.equal(standaloneApproval.atBottom, true, "expected standalone approval detail to scroll to bottom");
    assert.ok(standaloneApproval.text.includes("python3 - <<'PY'") && standaloneApproval.text.split("APPROVAL-SCRIPT-END").length - 1 === 1);
    assert.equal(standaloneApproval.hit, true, "expected standalone approval button clickable at its center");
    await click(`${pane} .approval-actions button`, "允许");
    await until(() => window.fixture.calls.some((call) => call.method === "session.approve"));
    assert.deepEqual((await calls("session.approve")).at(-1), { sessionId: "standalone", approvalId: "standalone-approval", decision: "allow" });
    await page(() => window.fixture.updateSession({ runtime: "fake", model: "fake-smart", status: "waiting_input", turnId: null, pendingApproval: null }));
    await absent(`${pane} .approval-card`);
    console.log("Standalone approval scroll, button hit, and option id pass-through passed");

    const draft = "Keep the independent draft through both views";
    await fill(field, draft);
    await page((pane) => { window.fixture.pane = document.querySelector(pane); }, pane);
    const pathCopyCount = () => page(() => window.fixture.clipboardWrites
      .filter((value) => value === "/fixture/worktree/report.md").length);
    const copyArtifactPath = async (selector, label) => {
      const before = await pathCopyCount();
      await click(selector, label);
      await until((before) => window.fixture.clipboardWrites
        .filter((value) => value === "/fixture/worktree/report.md").length > before, before);
      assert.deepEqual((await calls("session.artifactLocation")).at(-1), {
        sessionId: "standalone", source: "workspace", path: "report.md",
      });
    };
    await click(`${pane} .transcript-message .conversation-file-link`, "Generated report");
    await shows(`${pane} .conversation-artifact-content`, "Fixture report preview");
    assert.equal(await page((pane) =>
      document.querySelector(`${pane} .conversation-reader-page:not([hidden]) .conversation-artifact-preview`)
        ?.getAttribute("aria-label"), pane), "report.md",
    "Artifact preview should use the filename as its title");
    assert.deepEqual(await calls("openSessionArtifact"), []);
    assert.equal(await page((pane) =>
      document.querySelector(`${pane} .conversation-artifact-actions button[aria-label="复制路径"]`), pane), null);
    await copyArtifactPath(`${pane} .conversation-artifact-meta button[aria-label="复制路径"]`);
    await click(`${pane} .conversation-artifact-open`, "打开方式");
    await copyArtifactPath(".conversation-artifact-open-options:popover-open button", "复制文件路径");
    assert.equal(await page(() => Boolean(document.querySelector(".conversation-artifact-open-options:popover-open"))), false);
    await click(`${pane} .conversation-artifact-open`, "打开方式");
    await click(".conversation-artifact-open-options:popover-open button", "选择其他应用…");
    assert.deepEqual(await calls("openSessionArtifact"), [{ sessionId: "standalone", source: "workspace", path: "report.md", action: "choose" }]);
    await click(tabs, "会话");
    await click(`${pane} .transcript-message .conversation-file-link`, "Report line");
    await shows(`${pane} .conversation-artifact-content mark`, "Second line of fixture report");
    assert.deepEqual((await calls("session.resolveLink")).map(({ sessionId, path }) => ({ sessionId, path })), [
      { sessionId: "standalone", path: "report.md" }, { sessionId: "standalone", path: "report.md:2:3" },
    ]);
    assert.deepEqual(await calls("session.resolveFile"), []);
    const navigatorIconName = (name) => until((pane, name) =>
      document.querySelector(`${pane} .conversation-navigator-trigger`)?.getAttribute("data-icon-name") === name,
      pane, name);
    await navigatorIconName("paperclip");
    assert.equal(await page((pane) => Boolean(document.querySelector(
      `${pane} .conversation-navigator-trigger svg.lucide-paperclip`)), pane), true);
    await click(`${pane} .conversation-navigator-trigger`);
    await shows(overview, chatTitle);
    await navigatorIconName("paperclip");
    await until((pane) => Boolean(document.querySelector(
      `${pane} .conversation-navigator:popover-open .conversation-nav-artifact-row button[data-tooltip="report.md"] svg[data-artifact-icon="document"]`)), pane);
    assert.equal(await page((pane) => Boolean(document.querySelector(
      `${pane} .conversation-navigator .side-icon[data-icon="tasks"]`)), pane), false);
    assert.deepEqual(await page((overview) => {
      const row = [...document.querySelectorAll(`${overview} .conversation-nav-artifact-row`)]
        .find((entry) => entry.querySelector("strong")?.textContent === "report.md");
      return row ? {
        name: row.querySelector("strong").textContent,
        description: row.querySelector("strong").dataset.tooltip,
      } : null;
    }, overview), { name: "report.md", description: "Fixture report" },
    "Overview should show the artifact filename with the registration title as description");
    await click(`${overview} button`, "report.md");
    await shows(`${tabs}[role="tab"][aria-selected="true"]`, "report.md");
    assert.equal(await page((tabs) =>
      document.querySelector(`${tabs}[role="tab"][aria-selected="true"] .conversation-tab-label`)?.textContent.trim(), tabs),
    "report.md", "Visible artifact tab label should be the filename");
    assert.equal(await page((tabs) => Boolean(document.querySelector(
      `${tabs}[role="tab"][aria-selected="true"] .artifact-tab-hint`)), tabs), false,
    "Unique artifact filenames should not show a distinguishing hint");
    assert.equal(await page((tabs) => Boolean(document.querySelector(
      `${tabs}[aria-label="关闭标签 report.md"]`)), tabs), true,
    "Close tab label should use the artifact filename");
    await shows(`${pane} .conversation-artifact-reader`, "Fixture report preview");
    await navigatorIconName("paperclip");
    await click(`${pane} .conversation-navigator-trigger`);
    await copyArtifactPath(`${overview} .conversation-nav-artifact-row button[data-action="copy-path"][aria-label="复制路径"]`);
    await click(`${pane} .conversation-navigator-trigger`);
    const tabbedHeader = await page((pane) => {
      const heading = document.querySelector(`${pane} .conversation-workspace-heading`);
      const strip = document.querySelector(`${pane} .conversation-navigator-tabs`);
      const title = heading.querySelector("h1").getBoundingClientRect();
      const tab = strip.querySelector(".conversation-reader-tab").getBoundingClientRect();
      return {
        inset: title.left - tab.left,
        sameBackground: getComputedStyle(heading).backgroundColor === getComputedStyle(strip).backgroundColor,
        titleBackground: getComputedStyle(heading.querySelector("header")).backgroundColor,
      };
    }, pane);
    assert.deepEqual(tabbedHeader, { inset: 0, sameBackground: true, titleBackground: "rgba(0, 0, 0, 0)" });
    await click(`${pane} .conversation-navigator-trigger`);
    await click(`${overview} button`, "查看全部产物");
    await shows(`${pane} .conversation-artifact-index`, "report.md");
    assert.deepEqual(await page((pane) => {
      const row = [...document.querySelectorAll(`${pane} .conversation-artifact-index li`)]
        .find((entry) => entry.querySelector("strong")?.textContent === "report.md");
      return row ? {
        name: row.querySelector("strong").textContent,
        description: [...row.querySelectorAll(".artifact-row-text > small")]
          .map((entry) => entry.textContent.trim()).find((text) => text === "Fixture report") ?? null,
        documentIcon: Boolean(row.querySelector('svg[data-artifact-icon="document"]')),
      } : null;
    }, pane), { name: "report.md", description: "Fixture report", documentIcon: true },
    "Artifact index should show the filename title and keep the registration title as description");
    assert.equal(await page((pane) => Boolean(document.querySelector(
      `${pane} .conversation-artifact-index .side-icon[data-icon="tasks"]`)), pane), false);
    await copyArtifactPath(`${pane} .conversation-artifact-index button[aria-label="复制路径"]`);
    assert.equal((await calls("session.artifactLocation")).length, 4);
    await click(`${pane} .conversation-artifact-index li button`, "report.md");
    await shows(`${tabs}[role="tab"][aria-selected="true"]`, "report.md");
    await shows(`${pane} .conversation-artifact-reader`, "Fixture report preview");
    assert.equal(await page((pane) => [...document.querySelectorAll(
      `${pane} .conversation-navigator-tabs .conversation-reader-tab[data-tab-kind="artifact"] .conversation-tab-label`)]
      .filter((label) => label.textContent.trim() === "report.md").length, pane), 1,
    "Reopening the same artifact should keep one tab labeled with its filename");
    assert.equal(await samePane(), true);
    assert.deepEqual(await calls("session.artifactPreview"), [{ sessionId: "standalone", source: "workspace", path: "report.md" }]);
    const overflowNames = await page(() => window.fixture.overflowArtifactNames);
    for (const name of overflowNames) {
      await click(tabs, "产物");
      await shows(`${pane} .conversation-artifact-index`, name);
      await click(`${pane} .conversation-artifact-index li button`, name);
      await shows(`${tabs}[role="tab"][aria-selected="true"]`, name);
      assert.equal(await page((tabs) =>
        document.querySelector(`${tabs}[role="tab"][aria-selected="true"] .conversation-tab-label`)?.textContent.trim(), tabs), name,
      "Long artifact tabs should display their full filename label");
      await until((pane) => Boolean(document.querySelector(
        `${pane} .conversation-artifact-meta button[aria-label="复制路径"]`)), pane);
    }
    const headingLayout = await page((pane, overflowNames) => {
      const paneElement = document.querySelector(pane);
      const paneRect = paneElement.getBoundingClientRect();
      const heading = document.querySelector(`${pane} .conversation-workspace-heading--tabbed`);
      const headingRect = heading.getBoundingClientRect();
      const actions = document.querySelector(`${pane} .conversation-heading-actions`);
      const actionRect = actions.getBoundingClientRect();
      const strip = document.querySelector(`${pane} .conversation-navigator-tabs`);
      const list = document.querySelector(`${pane} .conversation-tablist`);
      const firstChild = heading.firstElementChild.getBoundingClientRect();
      return {
        actionsInsidePane: actionRect.left >= paneRect.left && actionRect.right <= paneRect.right + 0.5,
        actionsFlush: paneRect.right - actionRect.right <= 24,
        actionsInsideHeading: actionRect.right <= headingRect.right + 0.5,
        headingFirstChildInside: firstChild.left >= headingRect.left && firstChild.right <= headingRect.right + 0.5,
        tabCount: list.querySelectorAll('[role="tab"]').length,
        tabOverflow: list.scrollWidth > list.clientWidth,
        longLabelTruncated: [...list.querySelectorAll(".conversation-tab-label")].some((label) =>
          overflowNames.includes(label.textContent.trim()) && label.scrollWidth > label.clientWidth),
        stripOverflow: getComputedStyle(strip).overflowX,
        listOverflow: getComputedStyle(list).overflowX,
        stripInsidePane: strip.getBoundingClientRect().right <= paneRect.right + 0.5,
      };
    }, pane, overflowNames);
    assert.ok(headingLayout.tabCount >= 5);
    assert.equal(headingLayout.tabOverflow, true);
    assert.equal(headingLayout.longLabelTruncated, true,
      "Long artifact filenames should truncate within the tab strip");
    assert.equal(headingLayout.stripOverflow, "hidden");
    assert.equal(headingLayout.listOverflow, "auto");
    assert.equal(headingLayout.actionsInsidePane, true);
    assert.equal(headingLayout.actionsFlush, true);
    assert.equal(headingLayout.actionsInsideHeading, true);
    assert.equal(headingLayout.headingFirstChildInside, true);
    assert.equal(headingLayout.stripInsidePane, true);
    for (const name of overflowNames) {
      await click(`${tabs}[aria-label="关闭标签 ${name}"]`);
    }
    await click(tabs, "report.md");
    await shows(`${tabs}[role="tab"][aria-selected="true"]`, "report.md");
    console.log("Inline artifact path copy and multi-artifact heading pinning passed");
    await click(`${pane} .conversation-navigator-trigger`);
    await click(`${overview} button`, "变更");
    await shows(`${tabs}[role="tab"][aria-selected="true"]`, "变更");
    await shows(`${pane} .conversation-workspace-changes .diff-file`, "report.md");
    await shows(`${pane} .conversation-workspace-changes .diff-file`, "Fixture changed line");
    assert.deepEqual((await calls("session.changes")).at(-1), { sessionId: "standalone", source: { kind: "base", branch: "main" } });
    assert.equal(await samePane(), true);
    await absent(`.modal[role="dialog"], ${overview}`);
    await click(`${tabs}[aria-label="关闭标签 变更"]`);
    await absent(`${tabs}[role="tab"][aria-label="变更"]`);
    await click(tabs, "会话");
    await until((field, draft) => document.querySelector(field)?.getAttribute("data-markdown-value") === draft &&
      document.querySelector(field).checkVisibility({ visibilityProperty: true }), field, draft);
    console.log("Overview opens in-pane artifact and changes tabs, deduplicates them, and preserves the draft");

    const fileLink = `${pane} .transcript-message .conversation-file-link`;
    const fileToast = ".toast.error";
    const outsideScopeFragment = "链接指向会话目录外的文件";
    const unavailable = "未找到文件：missing.md。请确认文件在当前会话目录中。";
    const longMissing = "未找到文件：…/nested/missing-report.md。请确认路径是否正确。";
    const fileToasts = () => page((selector) => [...document.querySelectorAll(selector)].map((toast) => toast.textContent), fileToast);
    const replyLink = (index, outcome) => page((index, outcome) => window.fixture.linkReplies[index](outcome), index, outcome);
    const linkPaths = async () => (await calls("session.resolveLink")).map(({ path }) => path);
    await click(fileLink, "Temporary report");
    await click(fileLink, "Missing report");
    await click(fileLink, "Temporary report");
    assert.deepEqual((await linkPaths()).slice(2), ["/tmp/fixture-report.md", "missing.md"]);
    assert.deepEqual(await calls("session.resolveFile"), []);
    await replyLink(1, { status: "not_found", requested: "missing.md" });
    await replyLink(0, { status: "outside_scope", requested: "/tmp/fixture-report.md" });
    await until((selector, fragment) => [...document.querySelectorAll(selector)]
      .some((toast) => toast.textContent.includes(fragment)), fileToast, outsideScopeFragment);
    const outsideToast = (await fileToasts()).find((text) => text.includes(outsideScopeFragment));
    assert.ok(outsideToast, "outside_scope links should explain the conversation directory scope");
    assert.deepEqual(await fileToasts(), [outsideToast]);

    await click(fileLink, "Temporary report");
    await replyLink(2, { status: "outside_scope", requested: "/tmp/fixture-report.md" });
    await click(fileLink, "Missing report");
    await replyLink(3, { status: "not_found", requested: "missing.md" });
    await shows(fileToast, unavailable);
    assert.deepEqual(await fileToasts(), [outsideToast, unavailable]);

    await click(fileLink, "Missing report");
    await click(tabs, "report.md");
    await replyLink(4);
    await click(tabs, "会话");
    await absent(`${tabs}[role="tab"][aria-label="missing.md"]`);
    await click(fileLink, "Missing report");
    await replyLink(5);
    await shows(`${tabs}[role="tab"][aria-selected="true"]`, "missing.md");
    await shows(`${pane} .conversation-artifact-content`, "Fixture report preview");
    await click(`${tabs}[aria-label="关闭标签 missing.md"]`);
    await click(tabs, "会话");
    await click(`${tabs}[aria-label="关闭标签 report.md"]`);
    await click(`${tabs}[aria-label="关闭标签 产物"]`);
    await absent(`${pane} .conversation-navigator-tabs`);

    await click(fileLink, "Ambiguous report");
    await until(() => {
      const choices = document.querySelector(".artifact-link-choices");
      if (!choices?.checkVisibility({ visibilityProperty: true })) return false;
      const titles = [...choices.querySelectorAll('button[data-tooltip$="/business-main.md"]')].map((button) => button.dataset.tooltip);
      return titles.length === 4 && ["pa3", "pa4", "pa5", "pa6"]
        .every((dir) => titles.includes(`${dir}/business-main.md`));
    });
    assert.equal(await page(() => document.querySelector('.artifact-link-choices button[data-tooltip="pa4/business-main.md"]')?.dataset.tooltip),
      "pa4/business-main.md");
    assert.equal(await page(() => document.querySelector('.artifact-link-choices button[data-tooltip="pa4/business-main.md"]')
      ?.textContent.includes("pa4")), true, "Ambiguous choices should show their distinguishing folder hint");
    await click('.artifact-link-choices button[data-tooltip="pa4/business-main.md"]');
    await shows(`${pane} .conversation-artifact-content`, "Business report preview for pa4/business-main.md");
    assert.equal(await page(() => window.fixture.calls.some((call) => call.method === "session.artifactPreview" &&
      call.params?.sessionId === "standalone" && call.params?.source === "workspace" &&
      call.params?.path === "pa4/business-main.md")), true,
      "Choosing a same-named candidate should open its own preview");
    assert.equal(await page(() => Boolean(document.querySelector(".artifact-link-choices")
      ?.checkVisibility({ visibilityProperty: true }))), false,
      "Choosing a candidate should dismiss the inline choices");
    await click(`${pane} .conversation-navigator-tabs .conversation-reader-tab[data-active] button[aria-label^="关闭标签"]`);
    await absent(`${pane} .conversation-navigator-tabs`);

    await click(fileLink, "Business directory");
    await shows(".conversation-files-location", "results/business-pa8");
    await until(() => window.fixture.listCalls.some((call) =>
      call.sessionId === "standalone" && call.directory === "results/business-pa8"));
    assert.deepEqual(await page(() => window.fixture.listCalls.at(-1)),
      { sessionId: "standalone", directory: "results/business-pa8" });
    await click(`${dialog} .modal-head button`);
    await absent(".conversation-files-location");

    await click(fileLink, "Legacy daemon report");
    await shows(`${pane} .conversation-artifact-content`, "Fixture report preview");
    assert.equal(await page(() => window.fixture.calls.some((call) => call.method === "session.resolveLink" &&
      call.params?.path === "legacy-daemon.md")), true);
    assert.deepEqual((await calls("session.resolveFile")).map(({ sessionId, path }) => ({ sessionId, path })),
      [{ sessionId: "standalone", path: "legacy-daemon.md" }]);
    await click(`${pane} .conversation-navigator-tabs .conversation-reader-tab[data-active] button[aria-label^="关闭标签"]`);
    await absent(`${pane} .conversation-navigator-tabs`);

    const resolveFileCalls = (await calls("session.resolveFile")).length;
    const toastsBeforeBroken = await fileToasts();
    await click(fileLink, "Broken report");
    await until((before) => {
      const current = [...document.querySelectorAll(".toast.error")].map((toast) => toast.textContent);
      return current.some((text) => !before.includes(text));
    }, toastsBeforeBroken);
    assert.equal((await calls("session.resolveFile")).length, resolveFileCalls,
      "Non-32601 resolveLink errors must not fall back to session.resolveFile");
    assert.equal(await page(() => window.fixture.calls.some((call) => call.method === "session.resolveFile" &&
      call.params?.path === "broken.md")), false);
    assert.equal(await page(() => window.fixture.calls.some((call) => call.method === "session.artifactPreview" &&
      call.params?.path === "broken.md")), false);

    await click(fileLink, "Long missing report");
    await replyLink(6, { status: "not_found", requested: "/tmp/fixture-very-long-directory-name/nested/missing-report.md" });
    await shows(fileToast, longMissing);
    assert.ok((await fileToasts()).includes(longMissing));
    console.log("Repeated Markdown file clicks share a lookup, suppress duplicate errors, and can retry successfully");

    const external = `${pane} .conversation-reader-page:not([hidden]) [data-external-file]`;
    const artifactReads = (await calls("session.artifactPreview")).length;
    await page(() => window.fixture.updateSession({ worktreePath: null }));
    await click(fileLink, "~/demo.md");
    await shows(external, "外部文件");
    await shows(external, "打开文件");
    assert.equal(await page(selector => document.querySelector(selector).querySelectorAll("img,iframe").length, external), 0);
    await click(external + " .conversation-file-link", "directory");
    const directoryPanel = '.artifact-link-choices[aria-label="外部目录"]';
    await shows(directoryPanel, "~/scripts");
    await click(directoryPanel + " button", "在 Finder 中显示");
    assert.deepEqual(await calls("openLocalFile"), [{ path: "/Users/demo/scripts", action: "reveal" }]);
    await page(() => { window.agenta.remoteId = "remote"; });
    await click(external + " .conversation-file-link", "source");
    await shows(external, "window.fixtureExecuted");
    assert.deepEqual((await calls("session.resolveLink")).at(-1),
      { path: "demo.html", sessionId: "standalone", baseExternalPath: "/Users/demo/demo.md" });
    assert.deepEqual(await calls("file.preview"), [{ path: "/Users/demo/demo.md" }, { path: "/Users/demo/demo.html" }]);
    assert.equal((await calls("session.artifactPreview")).length, artifactReads);
    assert.equal(await page(selector => !!window.fixtureExecuted ||
      !!document.querySelector(selector).querySelector('iframe,button[aria-label="打开方式"]'), external), false);
    await page(() => {
      delete window.agenta.remoteId;
      window.fixture.updateSession({ worktreePath: "/fixture/worktree" });
    });
    for (const title of ["demo.html", "demo.md"]) {
      await click(`${tabs}[aria-label^="关闭标签 ${title}"]`);
    }
    await absent("[data-external-file]");
    await shows(fileLink, "Interactive report");
    console.log("PASS: no-worktree external Markdown, directory reveal, relative HTML source and remote isolation");
    await page(() => {
      window.fixture.htmlMessages = [];
      window.addEventListener("message", (event) => {
        if (typeof event.data?.type === "string" && event.data.type.startsWith("fixture-html-")) {
          window.fixture.htmlMessages.push(event.data);
        }
      });
    });
    const htmlFrame = `${pane} .conversation-artifact-preview iframe.conversation-artifact-html`;
    const htmlFrameVisible = () => until((selector) => [...document.querySelectorAll(selector)]
      .some((entry) => entry.checkVisibility({ visibilityProperty: true })), htmlFrame);
    const htmlButton = (label) => `${pane} .conversation-artifact-preview button[aria-label="${label}"]`;
    await click(`${pane} .transcript-message .conversation-file-link`, "Interactive report");
    await htmlFrameVisible();
    await shows(`${tabs}[role="tab"][aria-selected="true"]`, "interactive.html");
    assert.equal(await page((selector) => document.querySelector(selector)?.getAttribute("title"), htmlFrame), "interactive.html",
      "HTML preview iframe title should use the artifact filename");
    assert.equal(await page((selector) => document.querySelector(selector)?.getAttribute("sandbox"), htmlFrame), "allow-scripts");
    assert.deepEqual(await page((pane) => {
      const preview = document.querySelector(`${pane} .conversation-artifact-preview`);
      return ["预览", "源码", "在浏览器中打开"].map((label) =>
        preview.querySelectorAll(`button[aria-label="${label}"]`).length);
    }, pane), [1, 1, 1]);
    await until(() => window.fixture.htmlMessages.some((entry) => entry.type === "fixture-html-ready"));
    assert.deepEqual(await page(() => window.fixture.htmlMessages[0]), {
      type: "fixture-html-ready", isolated: true, bridge: "undefined",
    });
    await page((selector) => {
      document.querySelector(selector).contentWindow.postMessage("fixture-html-click", "*");
    }, htmlFrame);
    await until(() => window.fixture.htmlMessages.some((entry) => entry.type === "fixture-html-click" && entry.count === 1));
    await click(htmlButton("源码"));
    await until((selector) => ![...document.querySelectorAll(selector)]
      .some((entry) => entry.checkVisibility({ visibilityProperty: true })), htmlFrame);
    await shows(`${pane} .conversation-artifact-preview`, "Fixture HTML counter");
    await click(htmlButton("预览"));
    await htmlFrameVisible();
    assert.equal(await page((selector) => document.querySelector(selector)?.getAttribute("sandbox"), htmlFrame), "allow-scripts");
    await page((selector) => {
      document.querySelector(selector).contentWindow.postMessage("fixture-html-click", "*");
    }, htmlFrame);
    await until(() => window.fixture.htmlMessages.some((entry) => entry.type === "fixture-html-click" && entry.count === 2));
    await click(htmlButton("在浏览器中打开"));
    await until(() => window.fixture.calls.some((entry) => entry.method === "openSessionArtifact" &&
      entry.params.action === "browser"));
    assert.deepEqual((await calls("openSessionArtifact")).at(-1), {
      sessionId: "standalone", source: "workspace", path: "interactive.html", action: "browser",
    });
    await key("Tab", { ctrlKey: true });
    await until(() => !document.querySelector(".conversation-workspace[data-reading]"));
    await key("Tab", { ctrlKey: true, shiftKey: true });
    await htmlFrameVisible();
    await page((selector) => document.querySelector(selector).focus(), htmlFrame);
    win.webContents.sendInputEvent({ type: "keyDown", keyCode: "W", modifiers: [process.platform === "darwin" ? "meta" : "control"] });
    win.webContents.sendInputEvent({ type: "keyUp", keyCode: "W" });
    await absent(`${pane} .conversation-navigator-tabs`);
    await click(`${pane} .transcript-message .conversation-file-link`, "Legacy report");
    await htmlFrameVisible();
    await shows(`${tabs}[role="tab"][aria-selected="true"]`, "legacy.htm");
    assert.equal(await page((selector) => document.querySelector(selector)?.getAttribute("title"), htmlFrame), "legacy.htm",
      "Legacy HTML preview iframe title should use the artifact filename");
    assert.equal(await page((selector) => document.querySelector(selector)?.getAttribute("sandbox"), htmlFrame), "allow-scripts");
    await page(() => { window.fixture.partialHtml = true; });
    await click(htmlButton("刷新"));
    await shows(`${pane} .conversation-artifact-content`, "仅显示部分源码");
    await absent(htmlFrame);
    await click(`${tabs}[aria-label="关闭标签 legacy.htm"]`);
    await absent(`${pane} .conversation-navigator-tabs`);
    console.log("Standalone HTML artifacts preview in a sandboxed iframe, toggle source/preview, and open in browser");

    await click(`${pane} .transcript-message .conversation-file-link`, "Generated report");
    const reader = `${pane} .conversation-reader-page:not([hidden]) .conversation-artifact-content`;
    await shows(reader, "Long report paragraph");
    const readTop = await page(async (selector) => {
      const view = document.querySelector(selector);
      view.scrollTop = 920;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return view.scrollTop;
    }, reader);
    assert.equal(readTop, 920);
    await click(".list-create-action", "新对话");
    await absent(reader);
    await click(chatRow);
    await shows(reader, "Long report paragraph");
    await until((selector, top) => Math.abs(document.querySelector(selector)?.scrollTop - top) <= 2, reader, readTop);
    await click(".list-create-action", "新对话");
    await absent(reader);
    await page(() => window.fixture.updateSession({
      status: "waiting_approval", turnId: "reader-approval",
      pendingApproval: {
        id: "reader-approval", sessionId: "standalone", kind: "command", title: "Reader approval",
        command: "echo reader-approval", cwd: "/fixture",
        options: [{ id: "deny", label: "Deny", tone: "danger" }], createdAt: "2026-12-04T08:00:00Z",
      },
    }));
    await click(chatRow);
    await shows(`${pane} .approval-card`, "reader-approval");
    await absent(reader);
    await page(() => window.fixture.updateSession({ status: "waiting_input", turnId: null, pendingApproval: null }));
    await click(tabs, "report.md");
    await until((selector, top) => Math.abs(document.querySelector(selector)?.scrollTop - top) <= 2, reader, readTop);
    await click(`${tabs}[aria-label="关闭标签 report.md"]`);
    await click(".list-create-action", "新对话");
    await absent(`${pane} .transcript-message .conversation-file-link`);
    await click(chatRow);
    await shows(`${pane} .transcript-rows`, "Seeded independent prompt");
    await absent(reader);
    console.log("Standalone chat restores the active report at 920px and respects explicit tab close");

    await openMenu(chatRow, true);
    assert.deepEqual(await menuLabels(), conversationMenuLabels);
    await menuKey("Escape");
    await until((menu) => !document.querySelector(menu), menu);
    await hoverRow(chatRow);
    await click(`${chatWrap} .conversation-row-action[data-action="archive"]`);
    await absent(chatRow);
    assert.deepEqual(await calls("session.archive"), [{ sessionId: "standalone", stopActive: false }]);
    await chooseListMode("archived");
    await showsListMode("archived", "已归档会话");
    await click(chatRow);
    await shows(`${pane} .transcript-rows`, "Seeded independent prompt");
    await shows(`${pane} .standalone-archive-message[role="status"]`, "已归档，恢复后可继续对话。");
    await absent(field);
    await chooseListMode("standalone");
    await showsListMode("standalone", "最近对话");
    await absent(chatRow);
    await chooseListMode("archived");
    await showsListMode("archived", "已归档会话");
    await openMenu(chatRow, true);
    assert.deepEqual(await menuLabels(), ["恢复会话", "复制", "复制会话", "删除会话…"]);
    await menuKey("Escape");
    await until((menu) => !document.querySelector(menu), menu);
    await hoverRow(chatRow);
    assert.deepEqual(await page((wrap) => [...document.querySelectorAll(`${wrap} .conversation-row-action`)].map((button) => button.dataset.action), chatWrap),
      ["restore", "delete"], "Archived rows expose restore and delete");
    await click(`${chatWrap} .conversation-row-action[data-action="restore"]`);
    await showsListMode("standalone", "最近对话");
    await shows(`${chatRow}[aria-current="true"]`, chatTitle);
    await until((field) => document.querySelector(field)?.getAttribute("aria-disabled") !== "true", field);
    assert.deepEqual(await calls("session.restore"), [{ sessionId: "standalone" }]);
    hoverCdp.detach();

    const copyTitle = `${chatTitle}（副本）`;
    const copyRow = row(copyTitle);
    await openMenu(chatRow);
    await click(menu, "复制会话");
    await shows(`${copyRow}[aria-current="true"]`, copyTitle);
    assert.deepEqual(await calls("session.copy"), [{ sessionId: "standalone" }]);
    await openMenu(copyRow);
    await click(menu, "删除会话");
    await shows(`${dialog} h2`, "删除会话");
    assert.deepEqual(await calls("session.delete"), []);
    await page(() => { window.fixture.deleteBlocked = true; });
    await click(`${dialog} button[type="submit"]`, "删除会话");
    await shows(".toast.error", "会话仍在处理消息");
    await shows(copyRow, copyTitle);
    await page(() => { window.fixture.deleteBlocked = false; });
    const bootstrapsBeforeDelete = await calls("app.bootstrap");
    await click(`${dialog} button[type="submit"]`, "删除会话");
    await absent(copyRow);
    await shows(".toast.success", "已删除会话");
    assert.deepEqual(await calls("session.delete"), [{ sessionId: "copy" }, { sessionId: "copy" }]);
    assert.equal((await calls("app.bootstrap")).length, bootstrapsBeforeDelete.length,
      "Deleting a conversation relies on sessionRemoved and does not refetch the full snapshot");
    assert.deepEqual(await calls("session.archive"), [{ sessionId: "standalone", stopActive: false }]);

    await openMenu(chatRow);
    await click(menu, "转为项目");
    await fill(`${dialog} input`, "Promoted fixture project");
    await click(`${dialog} button[type="submit"]`, "添加项目");
    await shows('.side-collection[aria-label="个人空间"] button', "Promoted fixture project");
    assert.deepEqual(await calls("session.promoteProject"), [{ sessionId: "standalone", name: "Promoted fixture project" }]);
    await openMenu(chatRow);
    await click(menu, "转为 Todo");
    await shows('.todo-row[data-todo-id="promoted-todo"][aria-current="true"]', chatTitle);
    assert.deepEqual(await calls("session.promote"), [{ sessionId: "standalone" }]);
    console.log("Recent and archived list menus, restore, copy, confirmed deletion, and Todo/Project actions passed");

    await recent();
    await click(".list-create-action", "新对话");
    const directory = `${pane} .composer-footer-bar select[aria-label="执行目录"]`;
    await until((directory) => document.querySelector(directory)?.value === "", directory);
    await page((directory) => {
      const select = document.querySelector(directory);
      select.value = "repo";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    }, directory);
    const title = "Start one independent chat";
    await fill(field, title);
    await click(".composer-agent-trigger", "Primary fixture agent");
    await click('.composer-agent-picker [role="option"]', "Alternate fixture agent");
    await shows(".composer-agent-trigger", "Alternate fixture agent");
    assert.deepEqual(await page((field, directory) => [document.querySelector(field).getAttribute("data-markdown-value"),
      document.querySelector(directory).value], field, directory), [title, "repo"]);

    const prompt = `${title}\n\n- First step`;
    await page((field, prompt) => {
      const editor = document.querySelector(field);
      editor.focus();
      const range = document.createRange();
      range.selectNodeContents(editor);
      window.getSelection().removeAllRanges();
      window.getSelection().addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", prompt);
      editor.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
    }, field, prompt);
    await until((field, prompt) => document.querySelector(field)?.getAttribute("data-markdown-value") === prompt &&
      Boolean(document.querySelector(`${field} li`)), field, prompt);

    const send = `${pane} .send-button`;
    await until((send) => document.querySelector(send)?.matches(":enabled"), send);
    await key("Enter", { isComposing: true });
    assert.deepEqual(await calls("session.create"), []);
    await key("Enter");
    await key("Enter", { repeat: true });
    await until(() => Boolean(window.fixture.finishCreate));
    const [create] = await calls("session.create");
    assert.deepEqual({ agentId: create.agentId, workspaceId: create.workspaceId, temporaryWorkspace: create.temporaryWorkspace,
      todoId: create.todoId, initialPrompt: create.initialPrompt }, {
      agentId: "alternate", workspaceId: "repo", temporaryWorkspace: false, todoId: null, initialPrompt: prompt,
    });
    assert.ok(create.requestId);
    await page(() => window.fixture.finishCreate());
    await shows(`${row(title)}[aria-current="true"]`, title);
    assert.equal((await calls("session.create")).length, 1);
    assert.deepEqual(await calls("session.send"), []);
    assert.deepEqual(await page(() => window.fixture.unexpected), []);
    console.log("New draft directory placement, preserved Agent switch, and single create request passed");

    const chooseShortcut = (id, value) => page((id, value) => {
      const control = document.getElementById(id);
      control.value = value;
      control.dispatchEvent(new Event("change", { bubbles: true }));
    }, id, value);
    await click(".side-settings");
    await click(".settings-nav-item", "快捷键");
    await shows(".settings-heading h1", "快捷键");
    await chooseShortcut("settings-send-shortcut", "modEnter");
    await chooseShortcut("settings-shortcut-search", "Mod+Shift+J");
    await click(".settings-back");
    assert.equal(await page(() => document.querySelector(".titlebar-search")?.getAttribute("aria-keyshortcuts")), "Meta+Shift+J Control+Shift+J");
    await page(() => document.querySelector(".list-create-action").focus());
    await key("k", { metaKey: true });
    assert.ok(await page(() => document.activeElement.matches(".list-create-action")));
    await key("J", { metaKey: true, shiftKey: true });
    await until(() => document.activeElement.matches(".conversation-list-search input"));
    await fill(field, "First line");
    await key("J", { metaKey: true, shiftKey: true });
    await until(() => document.activeElement.matches(".conversation-list-search input"));
    await page((field) => {
      const editor = document.querySelector(field);
      editor.focus();
      const range = document.createRange();
      range.selectNodeContents(editor);
      range.collapse(false);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
    }, field);
    await key("Enter");
    await until((field) => document.querySelector(field)?.querySelectorAll(":scope > p").length === 2, field);
    assert.deepEqual(await calls("session.send"), []);
    await page(() => document.execCommand("insertText", false, "Second line"));
    await until((field) => document.querySelector(field)?.textContent.includes("Second line"), field);
    await key("Enter", { metaKey: true });
    await until(() => window.fixture.calls.some(({ method }) => method === "session.send"));
    const [followUp] = await calls("session.send");
    assert.match(followUp.text, /^First line\n+Second line$/);
    await click(".side-settings");
    await click(".settings-nav-item", "快捷键");
    await chooseShortcut("settings-send-shortcut", "enter");
    await chooseShortcut("settings-shortcut-search", "Mod+K");
    await click(".settings-back");
    console.log("Shortcut settings change live sending, newlines, and search bindings");

    // Deferred replies exercise changes to the query and the active list.
    const searchField = ".conversation-list-search input[type=search]";
    const messageRow = ".list-scroll .todo-row:has(.conversation-search-excerpt)";
    const searchDialog = ".conversation-search-dialog";
    const searchable = row("Searchable fixture chat");
    const archived = row("Archived fixture chat");
    const question = row("Question fixture chat");
    const focusIs = (selector) => until((selector) => document.activeElement.matches(selector), selector);
    async function searchReply(query, index = 0) {
      await until((query, index) => window.fixture.search.pending.filter((request) => request.query === query).length > index,
        query, index);
      return (hits) => page((query, index, hits) => {
        window.fixture.search.pending.filter((request) => request.query === query)[index].reply(hits);
      }, query, index, hits);
    }
    const sessionId = await page(() => {
      window.fixture.search.seed();
      return window.fixture.search.id;
    });
    const archivedId = await page(() => window.fixture.search.archivedId);
    const hit = (sessionId, excerpt, seq = 1) => ({ sessionId, seq, title: "Stored hit title", excerpt });
    const runningRow = row("Running fixture chat");
    const failedRow = row("Failed fixture chat");
    const approvalRow = row("Approval fixture chat");
    await shows(`${searchable}[data-conversation-bucket="active"]`, "Searchable fixture chat");
    await absent(`${searchable} .chip`);
    await absent(`${searchable} .todo-item-heading > :is(.todo-item-next, .todo-turn-result)`);
    await shows(`${runningRow} .todo-item-heading .todo-running-line[data-step="running"]`, "运行中");
    await until((selector) => Boolean(document.querySelector(selector)), `${runningRow} .todo-item-heading .todo-running-line .running-spinner`);
    await shows(`${failedRow} .todo-item-heading .todo-turn-result[data-outcome="failed"]`, "执行失败");
    await shows(`${approvalRow} .todo-item-heading .need-line[data-step="approval"]`, "待审批");
    assert.match(await page((selector) => document.querySelector(selector)?.getAttribute("data-tooltip") ?? "",
      `${approvalRow} .todo-item-heading .need-line[data-step="approval"]`), /Confirm fixture approval/);
    assert.deepEqual(await page((selector) => {
      const btn = document.querySelector(selector);
      return btn ? {
        children: btn.children.length,
        hasSublineNeed: Boolean(btn.querySelector(".todo-item-subline .need-line")),
      } : null;
    }, approvalRow), { children: 2, hasSublineNeed: false }, "Approval conversation row keeps strict 2-line structure");
    await shows(`${question} .todo-item-heading .need-line[data-step="attention"]`, "待回答");
    await openMenu(question, true);
    assert.equal(await page((item) => document.querySelector(item).disabled, menuItem("delete")), true);
    await click(menuItem("archive"));
    await shows(`${dialog} h2`, "归档会话");
    assert.equal((await calls("session.archive")).length, 1);
    await click(`${dialog} button[data-cancel]`);
    await absent(dialog);
    await page(() => window.fixture.search.question("question_resolved", 3));
    await shows(`${question} .todo-item-heading .todo-running-line[data-step="running"]`, "运行中");
    const alignment = await page((titles) => {
      const findRow = (title) => document.querySelector(`.list-pane .todo-row:has(.todo-title[data-tooltip="${title}"])`);
      const owners = titles.slice(0, 4).map((t) => findRow(t)?.querySelector(".todo-item-owner")?.getBoundingClientRect().left ?? null);
      const statusRights = titles.slice(1).map((t) =>
        findRow(t)?.querySelector(".todo-item-heading > :is(.todo-item-next, .todo-turn-result)")?.getBoundingClientRect().right ?? null);
      return { owners, statusRights };
    }, ["Searchable fixture chat", "Running fixture chat", "Failed fixture chat", "Approval fixture chat", "Question fixture chat"]);
    assert.ok(alignment.owners.every((x) => typeof x === "number"), `Missing owner rects: ${JSON.stringify(alignment)}`);
    assert.ok(Math.max(...alignment.owners) - Math.min(...alignment.owners) <= 1,
      `Expected aligned workspace owners across status variants, got ${JSON.stringify(alignment.owners)}`);
    assert.ok(alignment.statusRights.every((x) => typeof x === "number"), `Missing status rects: ${JSON.stringify(alignment)}`);
    assert.ok(Math.max(...alignment.statusRights) - Math.min(...alignment.statusRights) <= 2,
      `Expected right-rail status alignment, got ${JSON.stringify(alignment.statusRights)}`);
    // Interleaved streaming updatedAt bumps must not flip concurrent running session order.
    const turnTimestamps = await page(() => {
      const base = Date.now() + 60_000;
      const iso = (offsetMs) => new Date(base + offsetMs).toISOString();
      const tOld = iso(0);
      const tNew = iso(60_000);
      const tNewStream = iso(90_000);
      const tOldStream1 = iso(120_000);
      const tOldStream2 = iso(150_000);
      const running = {
        id: "search-running", title: "Running fixture chat", todoId: null, agentId: "primary",
        workspaceId: "repo", runtime: "fake", model: "fake-smart", effort: "medium", status: "running",
        worktreePath: "/fixture/worktree", branch: "agenta/standalone", eventCount: 2, unread: false,
        createdAt: tOld, updatedAt: tOld, lastTurnAt: tOld,
      };
      const longRunningTitle = "https://ml.tiktok-row.net/deployment/serviceList/service-long-title-regression-check";
      const newerRunning = {
        ...running, id: "search-running-newer", title: longRunningTitle,
        createdAt: tNew, updatedAt: tNew, lastTurnAt: tNew,
      };
      window.fixture.search.publish({ type: "sessionUpserted", session: running });
      window.fixture.search.publish({ type: "sessionUpserted", session: newerRunning });
      return { tOld, tNew, tNewStream, tOldStream1, tOldStream2 };
    });
    const orderIs = () => page(() => [...document.querySelectorAll(".list-pane [data-conversation-session]")]
      .map((node) => node.getAttribute("data-conversation-session")));
    await until((tOld) => {
      const ids = [...document.querySelectorAll(".list-pane [data-conversation-session]")]
        .map((node) => node.getAttribute("data-conversation-session"));
      const iNew = ids.indexOf("search-running-newer");
      const iOld = ids.indexOf("search-running");
      const renderedOldTurn = document.querySelector('[data-conversation-session="search-running"] time.todo-item-due')?.getAttribute("datetime") === tOld;
      return iNew !== -1 && iOld !== -1 && iNew < iOld && renderedOldTurn;
    }, turnTimestamps.tOld);
    await page((ts) => {
      const olderStream = {
        id: "search-running", title: "Running fixture chat", todoId: null, agentId: "primary",
        workspaceId: "repo", runtime: "fake", model: "fake-smart", effort: "medium", status: "running",
        worktreePath: "/fixture/worktree", branch: "agenta/standalone", eventCount: 4, unread: false,
        createdAt: ts.tOld, updatedAt: ts.tOldStream1, lastTurnAt: ts.tOld,
      };
      const newerStream = {
        ...olderStream, id: "search-running-newer",
        title: "https://ml.tiktok-row.net/deployment/serviceList/service-long-title-regression-check", eventCount: 3,
        createdAt: ts.tNew, updatedAt: ts.tNewStream, lastTurnAt: ts.tNew,
      };
      window.fixture.search.publish({ type: "sessionUpserted", session: olderStream });
      window.fixture.search.publish({ type: "sessionUpserted", session: newerStream });
      window.fixture.search.publish({ type: "sessionUpserted", session: { ...olderStream, eventCount: 5, updatedAt: ts.tOldStream2 } });
    }, turnTimestamps);
    await delay(40);
    const idsAfterStreaming = await orderIs();
    assert.ok(idsAfterStreaming.indexOf("search-running-newer") < idsAfterStreaming.indexOf("search-running"),
      `Expected stable order across interleaved updatedAt bumps, got ${JSON.stringify(idsAfterStreaming)}`);
    assert.equal(
      await page(() => document.querySelector('[data-conversation-session="search-running"] time.todo-item-due')?.getAttribute("datetime")),
      turnTimestamps.tOld,
    );
    // Legacy sessions with an invalid or missing lastTurnAt use lastEventAt
    // before updatedAt, so metadata bumps do not reorder them or change their time.
    await page((ts) => {
      window.fixture.search.publish({ type: "sessionUpserted", session: {
        id: "search-running", title: "Running fixture chat", todoId: null, agentId: "primary",
        workspaceId: "repo", runtime: "fake", model: "fake-smart", effort: "medium", status: "running",
        worktreePath: "/fixture/worktree", branch: "agenta/standalone", eventCount: 6, unread: false,
        createdAt: ts.tOld, updatedAt: ts.tOldStream2, lastEventAt: ts.tOld, lastTurnAt: "not-a-date",
      } });
    }, turnTimestamps);
    await until((ts) => {
      const ids = [...document.querySelectorAll(".list-pane [data-conversation-session]")]
        .map((node) => node.getAttribute("data-conversation-session"));
      const iNew = ids.indexOf("search-running-newer");
      const iOld = ids.indexOf("search-running");
      const renderedEvent = document.querySelector('[data-conversation-session="search-running"] time.todo-item-due')?.getAttribute("datetime") === ts.tOld;
      return iNew !== -1 && iOld !== -1 && iNew < iOld && renderedEvent;
    }, turnTimestamps);
    const idsAfterLegacyFallback = await orderIs();
    assert.ok(idsAfterLegacyFallback.indexOf("search-running-newer") < idsAfterLegacyFallback.indexOf("search-running"),
      `Expected lastEventAt fallback to keep legacy order, got ${JSON.stringify(idsAfterLegacyFallback)}`);
    assert.equal(
      await page(() => document.querySelector('[data-conversation-session="search-running"] time.todo-item-due')?.getAttribute("datetime")),
      turnTimestamps.tOld,
    );
    const longTitleMetrics = await page(() => {
      const rowEl = document.querySelector('[data-conversation-session="search-running-newer"]');
      const titleEl = rowEl?.querySelector(".todo-item-heading .todo-title");
      const statusTextEl = rowEl?.querySelector(".todo-item-heading .todo-running-line .todo-item-status-text");
      if (!titleEl || !statusTextEl) return null;
      return {
        titleScroll: titleEl.scrollWidth,
        titleClient: titleEl.clientWidth,
        statusScroll: statusTextEl.scrollWidth,
        statusClient: statusTextEl.clientWidth,
        statusText: statusTextEl.textContent,
      };
    });
    assert.ok(longTitleMetrics, "Expected metrics for long-title running session");
    assert.equal(longTitleMetrics.statusText, "运行中");
    assert.ok(longTitleMetrics.titleScroll > longTitleMetrics.titleClient,
      `Expected long URL title to truncate, got ${JSON.stringify(longTitleMetrics)}`);
    assert.ok(longTitleMetrics.statusScroll <= longTitleMetrics.statusClient + 1,
      `Expected status label not to truncate beside long title, got ${JSON.stringify(longTitleMetrics)}`);
    await openMenu(searchable, true);
    await click(menuItem("copy-reference"));
    await click(menuItem("copy-link"));
    assert.equal(await page(() => window.fixture.clipboardWrites.at(-1)), `agenta://session/${sessionId}`);

    await key("k", { metaKey: true });
    await focusIs(searchField);
    await absent(searchDialog);
    await fill(searchField, "sEaRcHaBlE");
    await shows(searchable, "Searchable fixture chat");
    await absent(row("Other workspace fixture chat"));
    await key("Enter");
    await shows(`${pane} h1`, "Searchable fixture chat");
    await focusIs(field);
    await key("k", { ctrlKey: true });
    await focusIs(searchField);
    await key("Escape");
    await focusIs(searchField);
    await until((selector) => document.querySelector(selector)?.value === "", searchField);
    await shows(row("Other workspace fixture chat"), "Other workspace fixture chat");

    await fill(searchField, "seeded independent");
    const firstMessageReply = await searchReply("seeded independent");
    await firstMessageReply([
      hit(sessionId, "Seeded independent prompt"),
      hit("standalone", "Linked Todo match"),
      hit(archivedId, "Archived message match"),
      hit("removed", "Removed conversation match"),
      hit("search-other", "", null),
    ]);
    await shows(messageRow, "Seeded independent prompt");
    await shows(".list-count", "1 项");
    await key("ArrowDown");
    await focusIs(messageRow);
    await key("Escape");
    await focusIs(searchField);
    await absent(messageRow);
    await fill(searchField, "seeded independent");
    const secondMessageReply = await searchReply("seeded independent", 1);
    await absent(messageRow);
    await secondMessageReply([hit(sessionId, "Seeded independent prompt")]);
    await shows(messageRow, "Seeded independent prompt");
    await key("Enter");
    const message = `${pane} [data-message-seq="1"]`;
    await focusIs(message);
    await key("k", { metaKey: true });
    await focusIs(searchField);
    await click(messageRow);
    await focusIs(message);

    await key("k", { metaKey: true });
    await focusIs(searchField);
    await fill(searchField, "old search");
    const oldReply = await searchReply("old search");
    await fill(searchField, "new search");
    const newReply = await searchReply("new search");
    await newReply([hit(sessionId, "New query excerpt")]);
    await shows(messageRow, "New query excerpt");
    await oldReply([hit(sessionId, "Old query excerpt")]);
    await delay(30);
    await shows(messageRow, "New query excerpt");
    await click(".conversation-list-search .search-clear");
    await focusIs(searchField);
    await absent(messageRow);

    await fill(searchField, "archived fixture");
    const recentReply = await searchReply("archived fixture");
    await chooseListMode("archived");
    await showsListMode("archived", "已归档会话");
    await shows(archived, "Archived fixture chat");
    await absent(searchable);
    await recentReply([hit(archivedId, "Stale archived message")]);
    await until((selector) => document.querySelector(selector)?.getAttribute("aria-label") === "搜索对话标题", searchField);
    assert.deepEqual((await calls("session.search")).filter(({ query }) => query === "archived fixture"),
      [{ query: "archived fixture" }]);
    await absent(messageRow);
    await page((sessionId) => window.fixture.openTarget({ view: "sessions", sessionId }), archivedId);
    await shows(`${archived}[aria-current="true"]`, "Archived fixture chat");
    await shows(`${pane} .standalone-archive-message`, "已归档，恢复后可继续对话。");
    await absent(field);

    // Changing the owner also moves this row out of the archived list.
    await page(() => window.fixture.search.removeOwner());
    await shows(".session-agent-continuation-copy", "原 Agent 已移除");
    await page(() => {
      const select = document.querySelector(".session-agent-continuation-select");
      select.value = "alternate";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await showsListMode("standalone", "最近对话");
    await shows(`${archived}[aria-current="true"]`, "Archived fixture chat");
    await until((selector) => document.querySelector(selector)?.checkVisibility(), field);
    await absent(".session-agent-continuation");

    await click('.side-collection[aria-label="工作区"] button', "Fixture repository");
    await click(".workspace-view-switch button", "对话");
    await until((selector) => document.querySelector(selector)?.value === "", searchField);
    await fill(searchField, "workspace message");
    const workspaceReply = await searchReply("workspace message");
    await workspaceReply([hit(sessionId, "In this directory"), hit("search-other", "Outside this directory")]);
    await shows(messageRow, "In this directory");
    await shows(".list-count", "1 项");
    await click(messageRow);
    await focusIs(message);
    await shows('.workspace-view-switch button[aria-pressed="true"]', "对话");

    win.setSize(850, 850);
    await until((selector) => innerWidth < 920 && !document.querySelector(selector).checkVisibility(), searchField);
    await key("k", { metaKey: true });
    await focusIs(searchField);
    await absent(searchDialog);
    await click('.side-nav button[aria-label="全部 Todo"]');
    await key("k", { ctrlKey: true });
    await shows(`${searchDialog} label`, "搜索对话");
    await key("Escape");
    await absent(searchDialog);
    assert.deepEqual(await page(() => window.fixture.unexpected), []);
    console.log("Inline title and message search, stale replies, scope, keyboard navigation, and independent row statuses passed");
  } finally {
    win.destroy();
    await vite.close();
  }
}

app.whenReady().then(run).then(
  () => { rmSync(profile, { recursive: true, force: true }); app.exit(0); },
  (error) => { console.error(error); rmSync(profile, { recursive: true, force: true }); app.exit(1); },
);
