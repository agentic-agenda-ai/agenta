const assert = require("node:assert/strict");
const {
  existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync,
} = require("node:fs");
const { tmpdir } = require("node:os");
const { dirname, join, resolve } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { app, BrowserWindow } = require("electron");

const profile = mkdtempSync(join(tmpdir(), "agenta-memory-workspace-"));
app.setPath("userData", profile);
app.on("window-all-closed", () => {});

function installFixture() {
  const at = "2026-12-04T08:00:00Z";
  const agent = { id: "agent-1", name: "Executor", runtime: "fake", model: "fake-smart", inheritGlobalMemory: true };
  const workspaceAlpha = { id: "ws-alpha", name: "Alpha repo", path: "/fixture/alpha", kind: "repo" };
  const workspaceBeta = { id: "ws-beta", name: "Beta repo", path: "/fixture/beta", kind: "repo" };
  const projectAlpha = { id: "alpha", name: "Alpha project", workspaceId: "ws-alpha", archived: false, isDefault: false };
  const projectBeta = { id: "beta", name: "Beta project", workspaceId: "ws-beta", archived: false, isDefault: false };
  const todo = {
    id: "todo-alpha", projectId: "alpha", title: "Alpha task", status: "in_progress",
    description: "", doneWhen: "", priority: "medium", quadrant: "not_urgent_important",
    progress: 0, temporaryWorkspace: false, tags: [], workspaceIds: ["ws-alpha"],
    plan: [], pullRequests: [], createdAt: at, updatedAt: at,
  };
  const session = {
    id: "session-alpha", todoId: todo.id, title: "Alpha session", status: "waiting_input",
    runtime: "fake", model: "fake-smart", effort: "medium", agentId: agent.id,
    workspaceId: "ws-alpha", createdAt: at, updatedAt: at, unread: false,
    eventCount: 1, defaultApprovalReviewer: "user",
  };
  const memories = [
    {
      id: "t-always", scope: "todo", scopeId: todo.id, title: "Todo 规则", mode: "always",
      filePath: "/fixture/memory/todos/todo-alpha/t-always.md", content: "先跑定向测试",
      createdAt: "2026-12-01T02:00:00Z", updatedAt: "2026-12-01T02:00:00Z",
    },
    {
      id: "t-ref", scope: "todo", scopeId: todo.id, title: "Todo 资料", mode: "on_demand",
      filePath: "/fixture/memory/todos/todo-alpha/very-long-project-name-for-narrow-layout/another-long-segment/t-ref.md",
      content: "原正文",
      createdAt: "2026-12-01T01:00:00Z", updatedAt: "2026-12-01T01:30:00Z",
    },
    {
      id: "p-always", scope: "project", scopeId: "alpha", title: "项目规则", mode: "always",
      filePath: "/fixture/memory/projects/alpha/p-always.md", content: "合 main 后重启 App",
      createdAt: "2026-12-01T01:00:00Z", updatedAt: "2026-12-01T03:00:00Z",
    },
    {
      id: "p-ref", scope: "project", scopeId: "alpha", title: "项目资料", mode: "on_demand",
      filePath: "/fixture/memory/projects/alpha/p-ref.md", content: "## 项目资料\n- HDFS 路径",
      createdAt: "2026-12-01T01:00:00Z", updatedAt: "2026-12-01T04:00:00Z",
    },
    {
      id: "b-ref", scope: "project", scopeId: "beta", title: "Beta 资料", mode: "on_demand",
      filePath: "/fixture/memory/projects/beta/b-ref.md", content: "Beta content",
      createdAt: "2026-12-01T01:00:00Z", updatedAt: "2026-12-01T05:00:00Z",
    },
    {
      id: "g-always", scope: "global", scopeId: "global", title: "全局规则", mode: "always",
      filePath: "/fixture/memory/global/g-always.md", content: "使用中文汇报",
      createdAt: "2026-12-01T01:00:00Z", updatedAt: "2026-12-01T01:00:00Z",
    },
    {
      id: "g-big", scope: "global", scopeId: "global", title: "全局大规则", mode: "always",
      filePath: "/fixture/memory/global/g-big.md", content: "大".repeat(3900),
      createdAt: "2026-12-01T01:00:00Z", updatedAt: "2026-12-01T00:30:00Z",
    },
  ];
  const snapshot = {
    settings: { onboarded: true, theme: "dark", inputCommands: [] },
    agents: [agent],
    groups: [{ id: "group-1", name: "QA group", emoji: "🧪", leadAgentId: agent.id, allowedWorkspaceIds: [], rules: ["旧组规"] }],
    memberships: [],
    workspaces: [workspaceAlpha, workspaceBeta], projects: [projectAlpha, projectBeta],
    todos: [todo], sessions: [session], inbox: [], routines: [], memories,
    memoryLegacyCount: 2, pendingActions: [], runtimes: [], machines: [], sources: [],
    appVersion: "test", home: "/fixture",
  };
  const fixture = window.memoryFixture = {
    calls: [],
    opened: [],
    confirm: true,
    snapshot,
    syncStatus: { synced: false, omittedIds: ["g-always"] },
    repoRules: {
      alpha: {
        files: ["/fixture/alpha/AGENTS.md", "/fixture/alpha/CLAUDE.md"],
        workspacePath: "/fixture/alpha",
      },
      beta: { files: [], workspacePath: "/fixture/beta" },
    },
    files: {
      "/fixture/alpha/AGENTS.md": "# Alpha 共享规则\n\n- 禁止自写自审",
      "/fixture/alpha/CLAUDE.md": "# Claude 规则",
      "/fixture/memory/projects/alpha/p-ref.md": "## 项目资料\n- HDFS 路径",
    },
  };
  window.confirm = () => fixture.confirm;
  window.agenta = {
    getPort: async () => 4719,
    getToken: async () => "",
    openLocalFile: async (path, action) => {
      fixture.opened.push({ path, action });
    },
    openPath: async (path, reveal) => {
      fixture.opened.push({ path, action: reveal ? "reveal" : "default" });
    },
  };
  const emptyReceipt = (seq) => ({
    id: "empty-" + seq, sessionId: "session-alpha", seq, kind: "notice",
    title: "已同步会话上下文", text: "已同步 0 条常驻规则、0 条参考资料索引",
    createdAt: at,
    data: {
      memoryContext: {
        count: 0, rulesCount: 0, indexCount: 0,
        scopes: { todo: 0, project: 0, global: 0 }, items: [],
      },
    },
  });
  const eventsBySession = {
    "session-alpha": [
      emptyReceipt(1),
      {
        id: "e1", sessionId: "session-alpha", seq: 2, kind: "notice",
        title: "已自动带入记忆",
        text: "首轮已自动带入 3 条记忆（小组共享 1 · Agent 个人 1 · 全局公共 1）",
        createdAt: at,
        data: {
          memoryContext: {
            count: 3,
            scopes: { todo: 0, group: 1, agent: 1, global: 1 },
            items: [
              { id: "legacy-group", scope: "group", headline: "旧小组记忆", preview: "旧小组记忆内容" },
              { id: "legacy-agent", scope: "agent", headline: "旧个人记忆", preview: "旧个人记忆内容" },
              { id: "legacy-global", scope: "global", headline: "旧全局记忆", preview: "旧全局记忆内容" },
            ],
          },
        },
      },
      {
        id: "e2", sessionId: "session-alpha", seq: 3, kind: "notice",
        title: "已自动带入记忆", text: "已自动带入 2 条记忆",
        createdAt: at,
        data: {
          memoryContext: {
            count: 2,
            scopes: { todo: 1, project: 1, global: 0 },
            items: [
              { id: "t-always", scope: "todo", scopeId: "todo-alpha", title: "Todo 规则", mode: "always", preview: "先跑定向测试" },
              { id: "p-ref", scope: "project", scopeId: "alpha", title: "项目资料", mode: "on_demand", preview: "项目资料" },
            ],
          },
        },
      },
      emptyReceipt(4),
      emptyReceipt(5),
      { id: "e4", sessionId: "session-alpha", seq: 6, kind: "assistant_message", text: "已读取记忆。", createdAt: at, data: null },
    ],
  };

  window.WebSocket = class {
    static CONNECTING = 0;
    static OPEN = 1;
    readyState = 0;

    constructor() {
      fixture.socket = this;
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
      const fail = (message) => emit({ jsonrpc: "2.0", id, error: { code: -32000, message } });
      fixture.calls.push({ method, params });
      switch (method) {
        case "app.bootstrap": return reply(snapshot);
        case "memory.status":
          if (fixture.syncError) return emit({ jsonrpc: "2.0", id,
            error: { code: fixture.syncError, message: "fixture status unavailable" } });
          return reply(fixture.syncStatus);
        case "project.repoRules":
          return reply(fixture.repoRules[params.projectId] ?? { files: [], workspacePath: null });
        case "file.preview": {
          const memory = snapshot.memories.find((entry) => entry.filePath === params.path);
          const content = fixture.files[params.path] ?? memory?.content;
          if (content == null) return fail("无法预览文件");
          return reply({ content, truncated: false });
        }
        case "memory.add": {
          const content = params.content ?? "";
          const memory = {
            ...params,
            id: `new-memory-${snapshot.memories.length + 1}`,
            scopeId: params.scope === "global" ? "global" : params.scopeId,
            title: typeof params.title === "string" && params.title.trim()
              ? params.title.trim()
              : content.trim().split(/\r?\n/)[0].slice(0, 80) || "未命名记忆",
            mode: params.mode ?? "on_demand",
            filePath: `/fixture/memory/${params.scope}/${params.scopeId}/new-${snapshot.memories.length + 1}.md`,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          };
          snapshot.memories.push(memory);
          emit({ type: "memoryUpserted", memory });
          return reply(memory);
        }
        case "memory.update": {
          const index = snapshot.memories.findIndex((entry) => entry.id === params.id);
          if (index < 0) return fail("记忆不存在");
          const current = snapshot.memories[index];
          const scope = params.scope ?? current.scope;
          const scopeId = scope === "global" ? "global" : (params.scopeId ?? current.scopeId);
          const content = params.content ?? current.content;
          const updated = {
            ...current,
            scope,
            scopeId,
            title: typeof params.title === "string" && params.title.trim()
              ? params.title.trim()
              : (current.title ?? content.trim().split(/\r?\n/)[0].slice(0, 80)) || "未命名记忆",
            mode: params.mode ?? current.mode ?? "on_demand",
            content,
            filePath: current.filePath ?? `/fixture/memory/${scope}/${scopeId}/${current.id}.md`,
            updatedAt: new Date().toISOString(),
          };
          snapshot.memories[index] = updated;
          emit({ type: "memoryUpserted", memory: updated });
          return reply(updated);
        }
        case "memory.delete": {
          snapshot.memories = snapshot.memories.filter((entry) => entry.id !== params.id);
          emit({ type: "memoryRemoved", id: params.id });
          return reply({ deleted: true });
        }
        case "agent.update": {
          const target = snapshot.agents.find((entry) => entry.id === params.agentId);
          if (!target) return fail("Agent 不存在");
          if (typeof params.inheritGlobalMemory === "boolean") {
            target.inheritGlobalMemory = params.inheritGlobalMemory;
          }
          emit({ type: "bootstrap", bootstrap: { ...snapshot, agents: snapshot.agents.map((entry) => ({ ...entry })) } });
          return reply({ ...target });
        }
        case "session.events": {
          const target = snapshot.sessions.find((entry) => entry.id === params.sessionId);
          return reply({ session: target, events: eventsBySession[params.sessionId] ?? [] });
        }
        case "session.queue": return reply({ messages: [], sendingId: null, paused: false, error: null });
        case "space.list":
        case "spaceWorker.list":
        case "runtime.codexCommands":
        case "runtime.conversationSkills":
        case "todo.listCopies":
        case "delivery.due":
        case "approval.listForTodo":
        case "runtime.update.status":
          return reply([]);
        case "runtime.conversationCatalog": return reply({ commands: [], models: [], skills: [] });
        case "app.storageStats": return reply({ sizeBytes: 0, reclaimableBytes: 0, busy: false });
        default: return reply([]);
      }
    }
  };
  fixture.emitBootstrap = () => {
    fixture.socket?.onmessage?.({ data: JSON.stringify({ type: "bootstrap", bootstrap: snapshot }) });
  };
  fixture.externalEditMemory = (id, patch) => {
    const target = snapshot.memories.find((entry) => entry.id === id);
    if (target) Object.assign(target, patch);
  };
  fixture.externalAddRepoRule = (projectId, file) => {
    const rules = fixture.repoRules[projectId];
    if (rules && !rules.files.includes(file)) rules.files.push(file);
  };
  fixture.emitEvent = (event) => {
    fixture.socket?.onmessage?.({ data: JSON.stringify(event) });
  };
  fixture.externalEditGroupRules = () => {
    snapshot.groups[0] = { ...snapshot.groups[0], rules: ["旧组规", "新组规"] };
  };
  fixture.externalEditAlwaysBody = () => {
    const memory = snapshot.memories.find((entry) => entry.id === "g-big");
    if (memory) memory.content = "改".repeat(3900);
  };
  fixture.touchSession = () => {
    const session = { ...snapshot.sessions[0], updatedAt: new Date().toISOString() };
    snapshot.sessions[0] = session;
    fixture.emitEvent({ type: "sessionUpserted", session });
  };
  fixture.addSibling = () => {
    const session = { ...snapshot.sessions[0], id: "session-sibling", title: "Newer session",
      createdAt: "2031-01-01T00:00:00Z" };
    snapshot.sessions.push(session);
    fixture.emitEvent({type: "sessionUpserted", session});
  };
  fixture.emitStreamingEvent = () => {
    fixture.emitEvent({
      type: "sessionEvent",
      event: {
        id: "stream-delta", sessionId: "session-alpha", seq: 10, kind: "assistant_delta",
        text: "stream", createdAt: new Date().toISOString(), data: { itemId: "stream" },
      },
    });
  };
  fixture.emitMemoryContextNotice = (seq = 11) => {
    fixture.emitEvent({
      type: "sessionEvent",
      event: {
        id: "live-memory-notice-" + seq, sessionId: "session-alpha", seq, kind: "notice",
        title: "已自动带入记忆", text: "已自动带入 1 条记忆",
        createdAt: new Date().toISOString(),
        data: {
          memoryContext: {
            count: 1, scopes: { todo: 1, project: 0, global: 0 },
            items: [{ id: "t-always", scope: "todo", scopeId: "todo-alpha", title: "Todo 规则", mode: "always", preview: "先跑定向测试" }],
          },
        },
      },
    });
  };
  fixture.emitAgentUpserted = () => {
    fixture.emitEvent({ type: "agentUpserted", agent: { ...snapshot.agents[0] } });
  };
}

async function run() {
  app.dock?.hide();
  process.env.NODE_ENV = "production";
  const { createServer } = await import("vite");
  const vite = await createServer({
    root: resolve(__dirname, ".."), logLevel: "error",
    server: { host: "127.0.0.1", port: 0, hmr: false, ws: false, watch: null },
  });
  let win;
  try {
    await vite.listen();
    const url = vite.resolvedUrls.local[0];
    const preload = join(profile, "fixture.cjs");
    writeFileSync(preload, `(${installFixture})()`);
    win = new BrowserWindow({
      show: false, width: 1280, height: 850,
      webPreferences: { preload, contextIsolation: false, backgroundThrottling: false },
    });
    win.webContents.session.webRequest.onBeforeRequest(({ url: requestUrl }, respond) => {
      respond({ cancel: /^(https?|wss?):/.test(requestUrl) && !requestUrl.startsWith(url) });
    });
    await win.loadURL(url);

    const page = (fn, ...args) => win.webContents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`);
    const until = async (fn, ...args) => {
      for (let attempt = 0; attempt < 300; attempt += 1) {
        if (await page(fn, ...args)) return;
        await delay(20);
      }
      assert.fail(`Timed out: ${fn}\n${await page(() => document.body.innerText)}`);
    };
    const find = async (selector, label, click = false) => {
      for (let attempt = 0; attempt < 300; attempt += 1) {
        if (await page((selector, label, click) => {
          const element = [...document.querySelectorAll(selector)].find((node) =>
            node.getClientRects().length && (!label || node.textContent.trim().includes(label)));
          if (!element) return false;
          if (click) element.click();
          return true;
        }, selector, label ?? null, click)) return;
        await delay(20);
      }
      assert.fail(`Missing ${selector} ${label ?? ""}\n${await page(() => document.body.innerText)}`);
    };
    const click = (selector, label) => find(selector, label, true);
    const shows = async (selector, needle) => {
      for (let attempt = 0; attempt < 300; attempt += 1) {
        if (await page((selector, needle) => (document.querySelector(selector)?.textContent ?? "").includes(needle),
          selector, needle)) return;
        await delay(20);
      }
      assert.fail(`Missing ${needle} in ${selector}\n${await page(() => document.body.innerText)}`);
    };
    const setField = async (selector, value) => page((selector, value) => {
      const input = document.querySelector(selector);
      if (!input) throw new Error(`Missing field ${selector}`);
      const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype
        : input instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value").set.call(input, value);
      input.dispatchEvent(new Event(input instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
    }, selector, value);
    const calls = (method) => page((method) => window.memoryFixture.calls.filter((call) => call.method === method), method);
    const opened = () => page(() => window.memoryFixture.opened);
    const errors = [];
    win.webContents.on("console-message", (_event, level, message) => {
      if (level >= 2 && !message.includes("Download the React DevTools")) errors.push(message);
    });

    await click(".side-settings");
    await click(".settings-nav-item", "记忆");
    await shows("h1", "记忆");
    await until(() => Boolean(document.querySelector(".memory-workspace-split .memory-tree-pane")));

    // Three-layer sidebar, legacy read-only notice and project repo rules card.
    assert.deepEqual(await page(() => [...document.querySelectorAll(".memory-tree-pane .memory-tree-item")]
      .map((item) => item.querySelector(".memory-tree-label")?.textContent)), [
      "全部记忆", "全局公共", "Alpha project", "Beta project", "Todo 记忆",
    ]);
    await shows("[data-memory-legacy-count='2']", "旧版记忆已归档（2 条，只读）");
    await shows("[data-memory-legacy-count='2']", "/fixture/memory/_legacy");

    await click(".memory-tree-item", "Alpha project");
    await shows("[data-repo-rules='alpha']", "仓库原生规则");
    await shows("[data-repo-rules='alpha']", "运行时原生加载，无需重复配置");
    await shows("[data-repo-rule-file='/fixture/alpha/AGENTS.md']", "AGENTS.md");
    await shows("[data-repo-rule-file='/fixture/alpha/CLAUDE.md']", "CLAUDE.md");
    assert.deepEqual((await calls("project.repoRules")).map((call) => call.params),
      [{ projectId: "alpha" }]);
    const projectMetrics = await page(() => {
      const header = document.querySelector(".memory-project-header");
      const card = document.querySelector(".repo-rules-card");
      const row = document.querySelector(".repo-rule-row");
      const actions = row?.querySelector(".memory-file-actions");
      const split = document.querySelector(".memory-workspace-split");
      const rowRect = row?.getBoundingClientRect();
      const actionsRect = actions?.getBoundingClientRect();
      return {
        headerOverflow: header ? header.scrollWidth - header.clientWidth : 999,
        cardOverflow: card ? card.scrollWidth - card.clientWidth : 999,
        splitOverflow: split ? split.scrollWidth - split.clientWidth : 999,
        rowOverflow: row ? row.scrollWidth - row.clientWidth : 999,
        actionsInside: Boolean(rowRect && actionsRect && actionsRect.right <= rowRect.right + 1
          && actionsRect.left >= rowRect.left - 1 && actionsRect.top >= rowRect.top - 1
          && actionsRect.bottom <= rowRect.bottom + 1),
        ruleLabelVisible: Boolean(row?.querySelector(".repo-rule-main")?.getClientRects().length),
      };
    });
    assert.ok(projectMetrics.headerOverflow <= 1 && projectMetrics.cardOverflow <= 1
      && projectMetrics.splitOverflow <= 1 && projectMetrics.rowOverflow <= 1, JSON.stringify(projectMetrics));
    assert.equal(projectMetrics.actionsInside, true);
    assert.equal(projectMetrics.ruleLabelVisible, true);
    for (const width of [900, 420]) {
      win.setContentSize(width, 780);
      await until((expected) => window.innerWidth === expected, width);
      const narrowProject = await page(() => {
        const header = document.querySelector(".memory-project-header");
        const split = document.querySelector(".memory-workspace-split");
        const row = document.querySelector(".repo-rule-row");
        return {
          headerOverflow: header ? header.scrollWidth - header.clientWidth : 999,
          splitOverflow: split ? split.scrollWidth - split.clientWidth : 999,
          rowOverflow: row ? row.scrollWidth - row.clientWidth : 999,
        };
      });
      assert.ok(narrowProject.headerOverflow <= 1 && narrowProject.splitOverflow <= 1
        && narrowProject.rowOverflow <= 1, JSON.stringify({ width, ...narrowProject }));
    }
    win.setContentSize(1280, 850);
    await until(() => window.innerWidth === 1280);

    await click('[data-repo-rule-file="/fixture/alpha/AGENTS.md"] button[aria-label="预览文件"]');
    await until(() => Boolean(document.querySelector('[data-memory-file-preview="/fixture/alpha/AGENTS.md"]')));
    await shows('[data-memory-file-preview="/fixture/alpha/AGENTS.md"]', "Alpha 共享规则");
    await shows('[data-memory-file-preview="/fixture/alpha/AGENTS.md"]', "禁止自写自审");
    await click('[role="dialog"] .modal-foot button', "在 Finder 中显示");
    await until((path) => window.memoryFixture.opened.some((entry) => entry.path === path && entry.action === "reveal"),
      "/fixture/alpha/AGENTS.md");
    await click('[role="dialog"] .modal-head button', "×");
    await until(() => !document.querySelector('[role="dialog"]'));
    await click('[data-repo-rule-file="/fixture/alpha/CLAUDE.md"] button[aria-label="打开文件"]');
    await until((path) => window.memoryFixture.opened.some((entry) => entry.path === path && entry.action === "default"),
      "/fixture/alpha/CLAUDE.md");

    await click(".memory-tree-item", "Beta project");
    await shows("[data-repo-rules='beta']", "未检测到 AGENTS.md");
    await shows(".memory-project-workspace", "/fixture/beta");

    // Project memories: mode badges, title, disk path preview/reveal and creation.
    await click(".memory-tree-item", "Alpha project");
    await shows('.memory-list-item[data-memory-id="p-ref"]', "项目资料");
    await shows('.memory-list-item[data-memory-id="p-ref"] .memory-mode-pill', "参考资料");
    await shows('.memory-list-item[data-memory-id="p-always"] .memory-mode-pill', "常驻规则");
    await click(".memory-list-item", "项目资料");
    await until(() => document.querySelector(".memory-editor-meta .memory-title-input")?.value === "项目资料");
    await shows(".memory-editor-path", "/fixture/memory/projects/alpha/p-ref.md");
    await click(".memory-editor-path button[aria-label='预览文件']");
    await until(() => Boolean(document.querySelector('[data-memory-file-preview="/fixture/memory/projects/alpha/p-ref.md"]')));
    await shows('[data-memory-file-preview="/fixture/memory/projects/alpha/p-ref.md"]', "HDFS 路径");
    await click('[role="dialog"] .modal-head button', "×");
    await until(() => !document.querySelector('[role="dialog"]'));
    await click(".memory-editor-path button[aria-label='在 Finder 中显示']");
    await until((path) => window.memoryFixture.opened.some((entry) => entry.path === path && entry.action === "reveal"),
      "/fixture/memory/projects/alpha/p-ref.md");

    await click(".memory-list-add-btn", "新建");
    await setField(".memory-editor-meta .memory-title-input", "新项目规则");
    await click(".memory-editor-pane .memory-rule-tab", "常驻规则");
    await click(".memory-editor-pane .memory-mode-tab", "源码");
    await setField(".memory-editor-pane .memory-source-textarea", "规".repeat(600));
    await shows("#memory-editor-rule-warning", "500");
    await setField(".memory-editor-pane .memory-source-textarea", "规则正文");
    await until(() => !document.querySelector("#memory-editor-rule-warning"));
    await click(".memory-pane-footer button", "记下");
    await shows(".memory-list-pane", "新项目规则");
    const addCalls = await calls("memory.add");
    assert.deepEqual(addCalls.at(-1).params, {
      scope: "project", scopeId: "alpha", title: "新项目规则", mode: "always", content: "规则正文",
    });

    // External edits refresh on focus: memory content and repository rule detection.
    await page(() => {
      const fixture = window.memoryFixture;
      fixture.externalEditMemory("p-ref", { title: "项目资料（外部修改）" });
      fixture.externalAddRepoRule("alpha", "/fixture/alpha/AGENTS.override.md");
      fixture.bootstrapCallsBefore = fixture.calls.filter((call) => call.method === "app.bootstrap").length;
    });
    await page(() => { window.dispatchEvent(new Event("focus")); });
    await until((before) => window.memoryFixture.calls.filter((call) => call.method === "app.bootstrap").length > before,
      await page(() => window.memoryFixture.bootstrapCallsBefore));
    await shows(".memory-list-pane", "项目资料（外部修改）");
    await shows("[data-repo-rules='alpha']", "AGENTS.override.md");
    assert.equal((await calls("project.repoRules")).filter((call) => call.params.projectId === "alpha").length >= 2, true);

    // Editing a Todo memory from the memory center must keep its original Todo scope.
    await click(".memory-tree-item", "Todo 记忆");
    await shows('.memory-list-item[data-memory-id="t-ref"]', "Todo 资料");
    await click('.memory-list-item[data-memory-id="t-ref"]');
    await until(() => document.querySelector(".memory-editor-meta .memory-title-input")?.value === "Todo 资料");
    assert.equal(await page(() => document.querySelector(".memory-edit-scope select")?.value), "todo:todo-alpha");
    await click(".memory-editor-pane .memory-mode-tab", "源码");
    await setField(".memory-editor-pane .memory-source-textarea", "更新后的 Todo 正文");
    await click(".memory-pane-footer button", "保存");
    await until(() => window.memoryFixture.calls.filter((call) => call.method === "memory.update").length === 1);
    let updateCalls = await calls("memory.update");
    assert.deepEqual(updateCalls[0].params, {
      id: "t-ref", title: "Todo 资料", mode: "on_demand", content: "更新后的 Todo 正文",
    });
    assert.equal("scope" in updateCalls[0].params || "scopeId" in updateCalls[0].params, false);
    assert.deepEqual(await page(() => {
      const memory = window.memoryFixture.snapshot.memories.find((entry) => entry.id === "t-ref");
      return { scope: memory?.scope, scopeId: memory?.scopeId, content: memory?.content, mode: memory?.mode };
    }), { scope: "todo", scopeId: "todo-alpha", content: "更新后的 Todo 正文", mode: "on_demand" });

    // Switching only the rule mode also keeps the Todo scope.
    await click(".memory-editor-pane .memory-rule-tab", "常驻规则");
    await click(".memory-pane-footer button", "保存");
    await until(() => window.memoryFixture.calls.filter((call) => call.method === "memory.update").length === 2);
    updateCalls = await calls("memory.update");
    assert.equal(updateCalls[1].params.id, "t-ref");
    assert.equal(updateCalls[1].params.mode, "always");
    assert.equal("scope" in updateCalls[1].params || "scopeId" in updateCalls[1].params, false);
    assert.deepEqual(await page(() => {
      const memory = window.memoryFixture.snapshot.memories.find((entry) => entry.id === "t-ref");
      return { scope: memory?.scope, scopeId: memory?.scopeId, mode: memory?.mode };
    }), { scope: "todo", scopeId: "todo-alpha", mode: "always" });

    await click(".settings-back", "返回");

    // Todo memory: sync status badge, omitted warning, budget warning, project/global inheritance and composer.
    await click(".side-item", "全部 Todo");
    await click(".todo-row", "Alpha task");
    // The same footer that used to display “已同步至当前会话” must only show exceptions.
    const warning = ".composer-footer-bar .memory-sync-warning";
    const checkBudget = async () => {
      await shows(warning, "1 条记忆超出预算，未带入");
      assert.ok(await page(() => {
        const footer = document.querySelector(".composer-footer-bar");
        const box = footer.getBoundingClientRect();
        const rect = footer.querySelector(".memory-sync-warning").getBoundingClientRect();
        return rect.height > 0 && rect.left >= box.left - 1 && rect.right <= box.right + 1
          && rect.bottom <= box.bottom + 1 && !footer.querySelector(".memory-sync-badge");
      }));
    };
    const updateSync = (synced, omittedIds, error) => page((synced, omittedIds, error) => {
      const f = window.memoryFixture;
      f.syncStatus = { synced, omittedIds };
      f.syncError = error;
      f.emitAgentUpserted();
    }, synced, omittedIds, error);
    const checkQuiet = async () => {
      await until(() => document.querySelector(".composer-footer-bar")
        && !document.querySelector(".composer-footer-bar .memory-sync-warning"));
      assert.equal(await page(() => document.querySelector(".composer-footer-bar .memory-sync-badge")), null);
    };
    await checkBudget();
    await updateSync(true, []);
    await checkQuiet();
    await updateSync(true, ["g-always"]);
    await checkBudget();
    await updateSync(false, []);
    await checkQuiet();
    await updateSync(false, [], -32000);
    await shows(warning, "无法获取记忆同步状态");
    await page(() => { window.memoryFixture.syncError = null; });
    await click(warning, "重试");
    await checkQuiet();
    await updateSync(false, ["g-always"]);
    await checkBudget();
    await updateSync(false, [], -32601);
    await checkQuiet();
    await updateSync(false, ["g-always"]);
    await checkBudget();
    const statusAfterComposer = (await calls("memory.status")).length;
    assert.ok(statusAfterComposer > 0);
    await click(".todo-detail-nav .tab", "记忆");
    await until(() => Boolean(document.querySelector(".memory-section-header .memory-sync-badge")));
    await shows(".memory-sync-badge", "将在下一轮发送时同步");
    await shows(".memory-sync-badge", "1 条超出预算未注入");
    const statusCalls = await calls("memory.status");
    assert.equal(statusCalls.length, statusAfterComposer, "tab switch reuses cached session sync status");
    assert.equal(statusCalls.every((call) => call.params?.sessionId === "session-alpha"), true);
    await shows("[data-memory-budget-warning]", "超出单会话 4000 字符预算");
    await shows(".memory-inherited-section", "项目 · Alpha project");
    await shows(".memory-inherited-section", "全局公共");
    await until(() => [...document.querySelectorAll(".memory-inherited-section .memory-compact-row")]
      .some((el) => el.textContent.includes("全局规则")));
    await until(() => [...document.querySelectorAll(".memory-inherited-section .memory-omitted-badge")]
      .some((el) => el.textContent.includes("未注入")));
    const todoMetrics = await page(() => {
      const header = document.querySelector(".memory-section-header");
      const badge = document.querySelector(".memory-section-header .memory-sync-badge");
      const notice = document.querySelector("[data-memory-budget-warning]");
      const cards = [...document.querySelectorAll(".memory-inherited-section .memory-compact-row")];
      const headerRect = header?.getBoundingClientRect();
      const badgeRect = badge?.getBoundingClientRect();
      return {
        badgeVisible: Boolean(badge?.getClientRects().length),
        badgeInsideHeader: Boolean(headerRect && badgeRect && badgeRect.right <= headerRect.right + 1
          && badgeRect.top >= headerRect.top - 1 && badgeRect.bottom <= headerRect.bottom + 1),
        noticeOverflow: notice ? notice.scrollWidth - notice.clientWidth : 999,
        cardsOverflow: cards.some((card) => card.scrollWidth - card.clientWidth > 1),
        badgeColor: badge ? getComputedStyle(badge).color : "",
      };
    });
    assert.equal(todoMetrics.badgeVisible, true);
    assert.equal(todoMetrics.badgeInsideHeader, true);
    assert.ok(todoMetrics.noticeOverflow <= 1 && !todoMetrics.cardsOverflow, JSON.stringify(todoMetrics));
    assert.notEqual(todoMetrics.badgeColor, "");
    assert.equal(await page(() => [...document.querySelectorAll(".memory-scope-tabs .choice-pill")]
      .some((entry) => entry.textContent.includes("Agent 个人") || entry.textContent.includes("小组共享"))), false);

    // Narrow window: sync badge and the long memory path must stay inside their containers.
    win.setContentSize(420, 780);
    await until(() => window.innerWidth === 420);
    await delay(80);
    const narrowTodo = await page(() => {
      const header = document.querySelector(".memory-section-header");
      const badge = document.querySelector(".memory-section-header .memory-sync-badge");
      const pathActions = [...document.querySelectorAll(".memory-file-actions")]
        .find((element) => element.dataset.memoryFilePath?.includes("very-long-project-name-for-narrow-layout"));
      const card = pathActions?.closest(".memory-row.memory-card");
      const pathButton = pathActions?.querySelector(".memory-file-path-button");
      const pathText = pathActions?.querySelector(".memory-file-path-text");
      const headerRect = header?.getBoundingClientRect();
      const badgeRect = badge?.getBoundingClientRect();
      const cardRect = card?.getBoundingClientRect();
      const pathRect = pathButton?.getBoundingClientRect();
      const actionRects = [...(pathActions?.querySelectorAll("button") ?? [])].map((button) => button.getBoundingClientRect());
      return {
        pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
        headerOverflow: header ? header.scrollWidth - header.clientWidth : 999,
        cardOverflow: card ? card.scrollWidth - card.clientWidth : 999,
        badgeVisible: Boolean(badge?.getClientRects().length),
        badgeInsideHeader: Boolean(headerRect && badgeRect
          && badgeRect.left >= headerRect.left - 1 && badgeRect.right <= headerRect.right + 1
          && badgeRect.top >= headerRect.top - 1 && badgeRect.bottom <= headerRect.bottom + 1
          && badgeRect.right <= window.innerWidth + 1),
        pathVisible: Boolean(pathText?.getClientRects().length),
        pathEllipsis: pathText ? getComputedStyle(pathText).textOverflow === "ellipsis"
          && getComputedStyle(pathText).overflow === "hidden" : false,
        pathTruncated: Boolean(pathText && pathText.scrollWidth > pathText.clientWidth),
        pathInsideCard: Boolean(cardRect && pathRect
          && pathRect.left >= cardRect.left - 1 && pathRect.right <= cardRect.right + 1),
        actionsInsideCard: Boolean(cardRect && actionRects.length > 0 && actionRects.every((rect) =>
          rect.left >= cardRect.left - 1 && rect.right <= cardRect.right + 1
          && rect.top >= cardRect.top - 1 && rect.bottom <= cardRect.bottom + 1)),
        pathTooltip: pathButton?.getAttribute("data-tooltip") ?? "",
      };
    });
    assert.ok(narrowTodo.pageOverflow <= 1 && narrowTodo.headerOverflow <= 1
      && narrowTodo.cardOverflow <= 1, JSON.stringify(narrowTodo));
    assert.equal(narrowTodo.badgeVisible, true);
    assert.equal(narrowTodo.badgeInsideHeader, true);
    assert.equal(narrowTodo.pathVisible, true);
    assert.equal(narrowTodo.pathEllipsis, true);
    assert.equal(narrowTodo.pathTruncated, true);
    assert.equal(narrowTodo.pathInsideCard, true);
    assert.equal(narrowTodo.actionsInsideCard, true);
    assert.ok(narrowTodo.pathTooltip.includes("very-long-project-name-for-narrow-layout"));

    const screenshotPath = resolve(__dirname, "../../.probe/memory/ui.png");
    mkdirSync(dirname(screenshotPath), { recursive: true });
    await win.webContents.executeJavaScript(
      "new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))",
    );
    const screenshot = await win.webContents.capturePage();
    writeFileSync(screenshotPath, screenshot.toPNG());
    assert.ok(existsSync(screenshotPath) && statSync(screenshotPath).size > 1000,
      `Expected memory UI screenshot at ${screenshotPath}`);
    win.setContentSize(1280, 850);
    await until(() => window.innerWidth === 1280);
    await click(".memory-section-header button", "记一条");
    await until(() => Boolean(document.querySelector(".memory-composer")));
    assert.deepEqual(await page(() => [...document.querySelectorAll(".memory-composer .memory-scope-tabs .choice-pill")]
      .map((entry) => entry.textContent)), ["本 Todo", "项目 · Alpha project", "全局公共"]);
    await setField(".memory-composer .memory-title-input", "Todo 新笔记");
    await click(".memory-composer .memory-rule-tab", "常驻规则");
    await click(".memory-composer .memory-mode-tab", "源码");
    await setField(".memory-composer .memory-source-textarea", "常".repeat(600));
    await shows("#todo-memory-length", "500");
    await click(".memory-composer .memory-rule-tab", "参考资料");
    await setField(".memory-composer .memory-source-textarea", "阶段笔记");
    const statusBeforeAdd = (await calls("memory.status")).length;
    await click(".memory-composer button", "记下");
    await until(() => !document.querySelector(".memory-composer"));
    await until((before) => window.memoryFixture.calls
      .filter((call) => call.method === "memory.status").length > before, statusBeforeAdd);
    const todoAdd = (await calls("memory.add")).at(-1);
    assert.equal(todoAdd.params.title, "Todo 新笔记");
    assert.equal(todoAdd.params.mode, "on_demand");
    assert.equal(todoAdd.params.scope, "todo");

    // Ordinary session updatedAt and streaming events must not trigger memory.status.
    const statusBeforeStreaming = (await calls("memory.status")).length;
    await page(() => {
      const fixture = window.memoryFixture;
      fixture.syncStatus = { synced: true, omittedIds: [] };
      fixture.addSibling();
      fixture.touchSession();
      fixture.emitStreamingEvent();
    });
    await delay(150);
    assert.equal((await calls("memory.status")).length, statusBeforeStreaming,
      "streaming/session updatedAt must not refetch memory.status");
    assert.equal(await page(() =>
      document.querySelector(".memory-section-header .memory-sync-badge")?.dataset.synced), "false");

    // A memoryContext Notice refreshes the badge once.
    await page(() => window.memoryFixture.emitMemoryContextNotice());
    await until(() => {
      const badge = document.querySelector(".memory-section-header .memory-sync-badge");
      return badge?.dataset.synced === "true" && badge.textContent.includes("已同步至当前会话")
        && badge.dataset.omittedCount === "0";
    });
    await until(() => !document.querySelector(".memory-inherited-section .memory-omitted-badge"));
    const statusAfterNotice = (await calls("memory.status")).length;
    assert.equal(statusAfterNotice, statusBeforeStreaming + 1);
    assert.equal((await calls("memory.status")).at(-1).params.sessionId, "session-alpha",
      "a newer sibling must not take over the selected session's memory badge");

    // A rewind, runtime handoff or same-model agent switch clears the saved cursor.
    for (const [i, data] of [
      { historyRewind: { afterSeq: 9, beforeSeq: 11 } },
      { modelHandoff: { from: "previous", to: "next" } },
      { memorySyncReset: true },
    ].entries()) {
      await page(({i, data}) => {
        const fixture = window.memoryFixture;
        fixture.syncStatus = { synced: false, omittedIds: [] };
        fixture.emitEvent({ type: "sessionEvent", event: {
          id: "reset-" + i, sessionId: "session-alpha", seq: 12 + i * 2, kind: "notice",
          createdAt: new Date().toISOString(), data,
        } });
      }, { i, data });
      await until(() => document.querySelector(".memory-section-header .memory-sync-badge")?.dataset.synced === "false");
      await page((i) => {
        const fixture = window.memoryFixture;
        fixture.syncStatus = { synced: true, omittedIds: [] };
        fixture.emitMemoryContextNotice(13 + i * 2);
      }, i);
      await until(() => document.querySelector(".memory-section-header .memory-sync-badge")?.dataset.synced === "true");
    }
    const statusAfterReset = (await calls("memory.status")).length;
    assert.equal(statusAfterReset, statusAfterNotice + 6);

    // Agent/inherit and snapshot changes also refresh exactly once.
    await page(() => window.memoryFixture.emitAgentUpserted());
    await until((before) => window.memoryFixture.calls
      .filter((call) => call.method === "memory.status").length > before, statusAfterReset);
    await delay(30);
    const statusAfterAgent = (await calls("memory.status")).length;
    assert.equal(statusAfterAgent, statusAfterReset + 1);

    // Group rule updates arrive as a bootstrap snapshot and refresh the badge.
    await page(() => {
      const fixture = window.memoryFixture;
      fixture.syncStatus = { synced: false, omittedIds: [] };
      fixture.externalEditGroupRules();
      fixture.emitBootstrap();
    });
    await until((before) => window.memoryFixture.calls
      .filter((call) => call.method === "memory.status").length > before, statusAfterAgent);
    await until(() => document.querySelector(".memory-section-header .memory-sync-badge")
      ?.dataset.synced === "false");
    const statusAfterGroup = (await calls("memory.status")).length;
    assert.equal(statusAfterGroup, statusAfterAgent + 1);

    // External always-rule body edits with unchanged YAML timestamps refresh on focus.
    const alwaysBefore = await page(() => {
      const memory = window.memoryFixture.snapshot.memories.find((entry) => entry.id === "g-big");
      return { updatedAt: memory.updatedAt, content: memory.content };
    });
    await page(() => {
      const fixture = window.memoryFixture;
      fixture.externalEditAlwaysBody();
      fixture.syncStatus = { synced: true, omittedIds: [] };
    });
    const alwaysAfter = await page(() => {
      const memory = window.memoryFixture.snapshot.memories.find((entry) => entry.id === "g-big");
      return { updatedAt: memory.updatedAt, content: memory.content };
    });
    assert.equal(alwaysAfter.updatedAt, alwaysBefore.updatedAt);
    assert.notEqual(alwaysAfter.content, alwaysBefore.content);
    await page(() => { window.dispatchEvent(new Event("focus")); });
    await until((before) => window.memoryFixture.calls
      .filter((call) => call.method === "memory.status").length > before, statusAfterGroup);
    await until(() => document.querySelector(".memory-section-header .memory-sync-badge")
      ?.dataset.synced === "true");
    const statusAfterExternalBody = (await calls("memory.status")).length;
    assert.equal(statusAfterExternalBody, statusAfterGroup + 1);

    // Old history remains visible in the conversation transcript alongside new mode/title items and a cleared snapshot.
    await click(".todo-detail-nav .tab", "对话");
    await until(() => document.querySelectorAll(".memory-context-strip").length >= 4);
    const showsAny = (selector, needle) => until((selector, needle) =>
      [...document.querySelectorAll(selector)].some((el) => el.textContent.includes(needle)), selector, needle);
    await click(".memory-context-strip summary", "已自动带入 3 条记忆");
    await showsAny(".memory-context-strip", "旧小组记忆");
    await showsAny(".memory-context-strip", "旧个人记忆");
    await showsAny(".memory-context-strip", "Agent 个人");
    await showsAny(".memory-context-strip", "小组共享");
    await click(".memory-context-strip summary", "已自动带入 2 条记忆");
    await showsAny(".memory-context-strip", "Todo 规则");
    await showsAny(".memory-context-strip .memory-context-mode", "常驻规则");
    await showsAny(".memory-context-strip .memory-context-mode", "参考资料");
    await shows('.memory-context-strip[data-memory-count="0"]', "本轮起不再带入此前的记忆");
    assert.equal(await page(() => document.querySelector(".memory-context-strip")?.dataset.memoryCount), "3");
    assert.equal(await page(() => document.querySelector('details[data-memory-count="0"]')), null);
    assert.equal(await page(() => document.body.innerText.includes("已自动带入 0 条记忆")), false);
    assert.equal(await page(() => [...document.querySelectorAll(".memory-context-strip")]
      .filter((strip) => strip.dataset.memoryCount === "0").length), 1);

    // A disconnected, unmounted tab cannot invalidate its own cached result.
    await click(".todo-detail-nav .tab", "概览");
    await until(() => !document.querySelector(".composer-footer-bar, .memory-section-header"));
    const bootstraps = (await calls("app.bootstrap")).length;
    await page(() => {
      const f = window.memoryFixture;
      f.socket.close();
      f.socket.onclose();
      f.syncStatus = { synced: false, omittedIds: ["g-always"] };
    });
    await until((before) => window.memoryFixture.calls
      .filter((call) => call.method === "app.bootstrap").length > before, bootstraps);
    await click(".todo-detail-nav .tab", "对话");
    await checkBudget();

    assert.deepEqual(errors, []);
    console.log("PASS: three-layer memory workspace, repo rules, file preview/reveal, sync status, budget warnings, legacy history and focus refresh");
  } finally {
    win?.destroy();
    await vite.close();
  }
}

function runTest() {
  app.whenReady().then(() => run()).then(() => exit(0), (error) => {
    console.error(error);
    exit(1);
  });
}

function exit(code) {
  try {
    rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  } catch {
    // Electron may still hold a userData lock on macOS; app.exit below ends it.
  }
  app.exit(code);
}

module.exports = run;
if (resolve(process.argv[1]) === __filename) runTest();
