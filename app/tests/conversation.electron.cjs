const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { app, BrowserWindow } = require("electron");

const profile = mkdtempSync(join(tmpdir(), "agenta-conversation-test-"));
app.setPath("userData", profile);

function installFixture() {
  const at = "2026-12-04T08:00:00Z";
  const project = {
    id: "project", todoId: "todo", workspaceId: "repo", groupId: "team", agentId: "member",
    title: "Project transcript", runtime: "codex", model: "fixture-model", effort: "medium", status: "waiting_input", worktreePath: "/fixture/worktree",
    branch: "agenta/project", createdAt: at, updatedAt: at, eventCount: 3, unread: false,
  };
  const other = { ...project, id: "other", title: "Other transcript", todoId: null, status: "interrupted" };
  const workspace = { id: "repo", kind: "repo", name: "Fixture repository", path: "/fixture/repo" };
  const snapshot = {
    settings: { onboarded: true, defaultAgentId: "outsider", defaultGroupId: "team" },
    agents: [
      { id: "member", name: "Team agent", runtime: "codex", model: "fixture-model", effort: "medium",
        permissions: { canWrite: true, canRunCommands: true, canNetwork: true, allowedMachines: ["local"] } },
      { id: "outsider", name: "Outside agent", runtime: "fake", model: "fake-smart", effort: "medium",
        permissions: { canWrite: true, canRunCommands: true, canNetwork: true, allowedMachines: ["local"] } },
      { id: "secondary", name: "Second agent", runtime: "codex", model: "fixture-alt", effort: "low",
        permissions: { canWrite: true, canRunCommands: true, canNetwork: true, allowedMachines: ["local"] } },
      { id: "antigravity-agent", name: "Antigravity developer", runtime: "antigravity", model: "gemini-4-neon", effort: "high",
        permissions: { canWrite: true, canRunCommands: true, canNetwork: true, allowedMachines: ["local"] } },
      { id: "dsh-agent", name: "DSH developer", runtime: "dsh", model: "dsh-fast", effort: "medium",
        title: "DSH engineer", description: "Fixture DSH agent", color: "#30d158",
        approvalReviewer: "user", systemPrompt: "", skills: [], skillIsolation: false,
        inheritGlobalMemory: true, bot: null,
        permissions: { canWrite: true, canRunCommands: true, canNetwork: true, allowedMachines: ["local"] } },
    ],
    groups: [
      { id: "team", leadAgentId: "member", allowedWorkspaceIds: ["repo"],
        permissions: { canWrite: true, canRunCommands: true, canNetwork: true } },
      { id: "antigravity-team", leadAgentId: "antigravity-agent", allowedWorkspaceIds: ["repo"],
        permissions: { canWrite: true, canRunCommands: true, canNetwork: true } },
      { id: "dsh-team", leadAgentId: "dsh-agent", allowedWorkspaceIds: ["repo"],
        permissions: { canWrite: true, canRunCommands: true, canNetwork: true } },
    ],
    memberships: [
      { id: "team-secondary", duty: "", groupId: "team", agentId: "secondary", extraSkills: [] },
      { id: "team-dsh", duty: "", groupId: "team", agentId: "dsh-agent", extraSkills: [] },
    ],
    workspaces: [workspace], inbox: [], routines: [], memories: [],
    runtimes: [{
      kind: "codex", name: "Codex", available: true, adapterReady: true, loggedIn: true, capabilities: { images: true },
      models: [
        { id: "fixture-model", name: "Fixture model", efforts: ["medium"], isDefault: true },
        { id: "fixture-alt", name: "Alternative model", efforts: ["low"] },
        { id: "fixture-extra", name: "Extra model", efforts: ["medium"] },
      ],
    }, {
      kind: "antigravity", name: "Antigravity", available: true, adapterReady: true, loggedIn: true, capabilities: { images: true },
      models: [
        { id: "gemini-4-neon", name: "Gemini 4 Neon", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "high", isDefault: true },
        { id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "high" },
      ],
    }, {
      kind: "dsh", name: "DSH", available: true, adapterReady: true, loggedIn: true, capabilities: { images: true },
      models: [
        { id: "dsh-fast", name: "DeepSeek-V4.1-Flash", efforts: ["max"], defaultEffort: "max", isDefault: true },
      ],
    }],
    machines: [], sources: [], todos: [{ id: "todo", status: "in_progress", title: "Original Todo", updatedAt: at }],
    sessions: [project, other, { ...other, id: "history", status: "waiting_input", title: "Paged history", eventCount: 10 }], pendingActions: [], appVersion: "test", home: "/fixture",
  };
  const report = {
    source: "workspace", path: "report.md", title: "Fixture report", updatedAt: at, format: "markdown",
    sizeBytes: 42,
  };
  const events = {
    history: [
      { kind: "user_message", text: "Original question" },
      { kind: "assistant_message", text: "Original reply" },
      { kind: "user_message", text: "Older question in same page" },
      { kind: "assistant_message", text: "Older response. ".repeat(200) },
      { kind: "user_message", text: "Previous real question" },
      { kind: "tool_started", tool: "bash", data: { itemId: "long" } },
      { kind: "tool_completed", tool: "bash", data: { itemId: "long" }, status: "completed" },
      { kind: "user_message", data: { autoResume: true } },
      { kind: "user_message", text: "Latest question" },
      { kind: "assistant_message", text: "Latest response. ".repeat(300) },
    ].map((event, i) => ({ ...event, id: "history-" + i, sessionId: "history", seq: i + 1, createdAt: at })),
    project: [
      { kind: "user_message", text: "First project prompt", data: { checkpointTurnId: "checkpoint" } },
      { kind: "tool_started", tool: "bash", title: "Run fixture", data: { itemId: "tool" } },
      { kind: "tool_completed", tool: "bash", text: "BEGIN" + "x".repeat(1600) + "MIDDLE" + "y".repeat(1600) + "END",
        data: { itemId: "tool" }, status: "completed" },
      { kind: "assistant_message", text: "Finished project response", data: { turnId: "completed-turn" } },
    ].map((event, index) => ({ ...event, id: `event-${index}`, sessionId: "project", seq: index + 1, createdAt: at })),
    other: [{ id: "other-first", sessionId: "other", seq: 1, kind: "user_message", text: "Other prompt", createdAt: at }],
  };
  project.eventCount = events.project.length;
  const sources = { git: true, baseBranch: "main", branches: ["main", "obsolete"], commits: [], turns: [] };
  const diff = {
    diff: "diff --git a/report.md b/report.md\n--- a/report.md\n+++ b/report.md\n@@ -0,0 +1 @@\n+Report diff",
    stat: "report.md | 1 +",
  };
  const nativeAntigravityModes = [
    { value: "default", name: "Default", description: "Ask before edits and commands, per your permission settings." },
    { value: "accept-edits", name: "Accept edits", description: "Approve file edits in the workspace without asking." },
    { value: "auto", name: "Auto", description: "Approve edits and safe commands; ask before irreversible actions." },
  ];
  const fixture = window.fixture = {
    calls: [], delayed: {}, hold: { "session.events": true }, fail: {}, opens: [], externalOpens: [], inspections: {}, sources,
    snapshot,
    lastSequence: events.project.length,
    queue: { messages: [], paused: false, sendingId: null, error: null },
    fileFailure: false, clipboard: "", clipboardBlocked: false,
    permissionPresets: ["ask-for-approval", "auto-accept-edits", "approve-for-me", "full-access"],
    codexCatalogPermission: false,
    codexPermissionChoices: null,
    acpModeChoices: [...nativeAntigravityModes],
    dshLaunchPermission: null,
    setModelFast(modelId, codexFast) {
      const model = snapshot.runtimes.find((entry) => entry.kind === "codex")?.models.find((entry) => entry.id === modelId);
      if (!model) return;
      if (codexFast === undefined) delete model.codexFast;
      else model.codexFast = codexFast;
    },
  };
  Object.defineProperty(navigator, "clipboard", { value: {
    async writeText(text) {
      if (fixture.clipboardBlocked) throw new Error("Clipboard unavailable");
      fixture.clipboard = text;
    },
  } });
  window.agenta = {
    async listSessionFiles(sessionId, directory) {
      fixture.calls.push({ method: "listSessionFiles", params: { sessionId, directory } });
      if (directory && fixture.fileFailure) {
        fixture.fileFailure = false;
        throw new Error("Folder unavailable");
      }
      return directory ? [{ name: "report.md", directory: false }] : [{ name: "nested", directory: true }];
    },
    async openSessionFile(sessionId, path) {
      fixture.opens.push({ sessionId, path });
      if (path !== "report.md") throw new Error("Outside session");
    },
    async openWorkspaceFile(workspaceId, path) {
      fixture.opens.push({ workspaceId, path });
    },
    async openLocalFile(path, action) {
      fixture.opens.push({ path, action });
    },
    async openExternal(url) {
      fixture.externalOpens.push(url);
    },
    getPathForFile: (file) => file.name,
    inspectLocalPath: (path) => new Promise((resolve) => { fixture.inspections[path] = resolve; }),
  };

  window.WebSocket = class {
    static CONNECTING = 0;
    static OPEN = 1;
    readyState = 0;
    constructor() {
      const emit = (event) => this.onmessage?.({ data: JSON.stringify(event) });
      fixture.publish = (event) => emit(event);
      fixture.update = (change) => {
        Object.assign(project, change, { updatedAt: new Date(Date.parse(at) + ++fixture.lastSequence * 1000).toISOString() });
        emit({ type: "sessionUpserted", session: project });
      };
      fixture.updateAgent = (agentId, changes) => {
        const agent = snapshot.agents.find((entry) => entry.id === agentId);
        if (!agent) return;
        Object.assign(agent, changes);
        emit({ type: "agentUpserted", agent });
      };
      fixture.resyncHistory = () => emit({ type: "toast", message: "事件积压，刷新会话", level: "warning" });
      fixture.event = (kind, data, extra, publish = true, sessionId = project.id) => {
        const seq = ++fixture.lastSequence;
        const event = { kind, data, sessionId, id: `event-${seq}`, seq, createdAt: at, ...extra };
        events[sessionId].push(event);
        if (publish) emit({ type: "sessionEvent", event });
        return event;
      };
      fixture.updateQueue = (queue) => {
        fixture.queue = queue;
        emit({ type: "conversationQueueChanged", sessionId: project.id });
      };
      queueMicrotask(() => { this.readyState = 1; this.onopen?.(); });
    }
    close() { this.readyState = 3; }
    send(message) {
      const { id, method, params } = JSON.parse(message);
      const emit = (payload) => this.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", id, ...payload }) });
      fixture.calls.push({ method, params });
      const settle = (payload) => {
        if (fixture.hold[method]) {
          fixture.hold[method] = false;
          fixture.delayed[method] = () => { delete fixture.delayed[method]; emit(payload); };
        } else emit(payload);
      };
      if (fixture.fail[method]) {
        fixture.fail[method] -= 1;
        settle({ error: { message: "Fixture request failed" } });
        return;
      }
      const respond = (result) => settle({ result });
      switch (method) {
        case "app.bootstrap": return respond(snapshot);
        case "session.events": return respond({
          session: snapshot.sessions.find(({ id }) => id === params.sessionId),
          events: events[params.sessionId]
            .filter(({ seq }) => seq > (params.afterSeq ?? 0) && seq < (params.beforeSeq ?? Infinity))
            // Simulate a byte-limited first page while the socket is reconnecting.
            .slice(params.pageSize && params.sessionId === "history"
              ? (params.beforeSeq === 7 ? -4 : -2)
              : params.pageSize && !params.beforeSeq && params.sessionId === "project" ? -3 : 0),
        });
        case "session.queue": return respond(fixture.queue);
        case "session.queueSendNow": {
          fixture.queue = { ...fixture.queue, messages: fixture.queue.messages.filter(({ id }) => id !== params.id) };
          return respond(fixture.queue);
        }
        case "session.queueEdit": {
          fixture.queue = {
            ...fixture.queue, messages: fixture.queue.messages.map((entry) =>
              entry.id === params.id ? { ...entry, text: params.text } : entry),
          };
          return respond(fixture.queue);
        }
        case "session.changeSources": return respond(sources);
        case "session.changes": return respond(params.source.kind === "uncommitted" ? { diff: "", stat: "" } : diff);
        case "session.artifacts": return respond([report]);
        case "session.resolveLink":
          if (params.path === "scripts/check.py") return respond({ status: "external_file", file: {
            title: "check.py", path: "/skills/fixture-skill/scripts/check.py", displayPath: "~/scripts/check.py",
            format: "text", updatedAt: new Date().toISOString(),
          } });
          return respond({ status:"resolved", artifact:report });
        case "file.preview": return respond({ content: "print(1234)", truncated: false });
        case "session.artifactPreview": return respond({ content: "Report contents", truncated: false });
        case "conversation.searchFiles": return respond(params.query === "draftfile"
          ? [{ name: "draftfile.md", dir: "notes", path: "notes/draftfile.md" }] : []);
        case "runtime.codexCommands": return respond([{ name: "compact", description: "Compact the current context" }]);
        case "runtime.codexPermissionPresets": return respond(params.sessionId === other.id ? [] : fixture.permissionPresets);
        case "runtime.conversationCatalog": {
          if (fixture.catalogUnavailable) return respond({ status: "unavailable", options: [] });
          const requestedAgent = snapshot.agents.find((entry) => entry.id === params.agentId);
          const requestedRuntime = params.runtimeOverride ?? requestedAgent?.runtime;
          if (requestedRuntime === "codex") {
            const presets = fixture.permissionPresets;
            const choices = fixture.codexPermissionChoices ?? presets.map((value) => ({
              value, switchScope: "hot", elevated: value === "full-access",
            }));
            return respond({
              status: "ready",
              modelChoices: (snapshot.runtimes.find((entry) => entry.kind === "codex")?.models ?? [])
                .map((model) => ({ id: model.id, name: model.name })),
              modelChoiceId: "fixture-model",
              commands: [],
              permissionPresets: presets,
              options: [
                { id: "model", category: "model", name: "Model", currentValue: "fixture-model",
                  choices: [{ value: "fixture-model", name: "Fixture model" }] },
                ...(fixture.codexCatalogPermission ? [{
                  id: "permission_preset", category: "mode", name: "权限模式",
                  currentValue: null, choices,
                }] : []),
              ],
            });
          }
          if (requestedRuntime === "dsh") {
            const overrideChangedRuntime = Boolean(params.runtimeOverride && params.runtimeOverride !== requestedAgent?.runtime);
            const agentDefault = overrideChangedRuntime ? undefined
              : (requestedAgent?.defaultPermissionMode ?? requestedAgent?.dshPermissionMode);
            const launch = fixture.dshLaunchPermission;
            const currentValue = ["read-only", "workspace-write", "danger-full-access"].includes(agentDefault)
              ? agentDefault : launch?.currentValue ?? "workspace-write";
            return respond({
              status: "ready",
              modelChoices: [{ id: "dsh-fast", name: "DeepSeek-V4.1-Flash" }],
              modelChoiceId: "dsh-fast",
              commands: [],
              options: [
                { id: "model", category: "model", name: "Model", currentValue: "dsh-fast",
                  choices: [{ value: "dsh-fast", name: "DeepSeek-V4.1-Flash" }] },
                { id: "reasoning_effort", category: "thought_level", name: "Reasoning effort", currentValue: "max",
                  choices: [{ value: "max", name: "Max" }] },
                ...(launch ? [{
                  id: "dsh-launch-permission", category: "mode", name: "权限",
                  currentValue,
                  choices: launch.choices ?? [
                    { value: "read-only", name: "只读", switchScope: "launch_only", elevated: false },
                    { value: "workspace-write", name: "工作区访问", switchScope: "launch_only", elevated: false },
                    { value: "danger-full-access", name: "完全访问", switchScope: "launch_only", elevated: true },
                  ],
                }] : []),
              ],
            });
          }
          return respond({
            status: "ready",
            modelChoices: [
              { id: "gemini-4-neon", name: "Gemini 4 Neon" },
              { id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
            ],
            modelChoiceId: "gemini-4-neon",
            commands: [],
            options: [
              {
                id: "thought_level",
                category: "thought_level",
                name: "Thinking Level",
                currentValue: "high",
                choices: [
                  { value: "low", name: "Low" },
                  { value: "medium", name: "Medium" },
                  { value: "high", name: "High" },
                  { value: "xhigh", name: "Extra" },
                ],
              },
              {
                id: "mode",
                category: "mode",
                name: "Mode",
                currentValue: "default",
                choices: fixture.acpModeChoices,
              },
            ],
          });
        }
        case "runtime.conversationSkills": return respond([
          { name: "fixture-skill", description: "An installed skill", path: "/skills/fixture-skill/SKILL.md",
            aliasPath: "/home/demo/.codex/skills/fixture-skill/SKILL.md" },
          { name: "maas-mixinfer-diagnosis", description: "推理服务日志诊断", path: "/skills/maas-mixinfer-diagnosis/SKILL.md" },
        ]);
        case "runtime.conversationSkill": return respond({
          name: params.name, path: "/skills/" + params.name + "/SKILL.md",
          content: "---\nname: " + params.name + "\n---\n# 日志诊断\n\n按时间范围查找相关日志。\n\n"
            + "## 使用步骤\n\n1. 确认区域和服务名称。\n2. 选择需要检查的时间范围。\n3. 对照请求 ID 检查日志。\n\n"
            + "## 输出\n\n汇总关键时间点，附上对应的日志链接。[验证脚本](scripts/check.py)",
        });
        case "spaceWorker.list": return respond([]);
        case "session.getApprovalReviewer": return respond("user");
        case "session.configurePermissions": {
          const policy = params.mode === "full-access" ? "never" : params.mode === "ask-for-approval" ? "untrusted" : "on-request";
          fixture.update({ codexOptions: { ...project.codexOptions, permissionMode: policy, permissionPreset: params.mode } });
          return respond({ ok: true, session: project });
        }
        case "session.restartWithPermissions": return respond({ ok: true });
        case "session.configureAcpOption": {
          const rest = (project.acpOptions || []).filter((entry) => entry.configId !== params.configId);
          const next = [...rest, { configId: params.configId, value: params.value }];
          fixture.update({ acpOptions: next });
          if (params.configId === "mode") {
            fixture.event("status", { composer: { permissionMode: params.value, permissionModeConfigId: "mode" } });
          }
          return respond(project);
        }
        case "session.configureTarget": {
          fixture.event("status", { composer: {
            permissionMode: "on-request", permissionModes: ["on-request", "never"], permissionPresets: null,
          } });
          fixture.update({
            runtime: params.runtime, model: params.model, reasoningEffort: params.reasoningEffort, codexOptions: null,
          });
          return respond(project);
        }
        case "session.contextExcerpt": return respond({ title: "Other transcript", messages: [] });
        case "session.steer": {
          const message = fixture.steerError;
          fixture.steerError = undefined;
          if (message) return emit({ error: { code: -32009, message } });
          if (fixture.steerQueue) {
            fixture.updateQueue(fixture.steerQueue);
            fixture.steerQueue = undefined;
            return respond({ queue: fixture.queue });
          }
          return respond({ ok: true });
        }
        case "session.send": {
          const failure = fixture.sendFailure;
          fixture.sendFailure = undefined;
          if (failure) {
            if (failure.event) fixture.event("error", failure.event.data, { text: failure.event.text });
            return emit({ error: { code: -32000, message: failure.message } });
          }
          return respond({ ok: true });
        }
        case "session.queueAdd":
        case "session.resume":
        case "session.approve":
        case "session.interrupt": return respond({ ok: true });
        case "session.fork": return respond({ ...project, id: "child" });
        case "session.rewind": return respond({ session: project, text: "Restored earlier prompt", attachments: [] });
        case "session.create": return respond({ ...project, id: "created", todoId: null });
        case "agent.update": {
          const { agentId, ...changes } = params;
          const agent = snapshot.agents.find((entry) => entry.id === agentId);
          Object.assign(agent, changes);
          this.onmessage?.({ data: JSON.stringify({ type: "agentUpserted", agent }) });
          return respond(agent);
        }
        default: return emit({ error: { message: "Unexpected fixture RPC: " + method } });
      }
    }
  };
}

async function run() {
  app.dock?.hide();
  const { build } = await import("vite");
  const root = resolve(__dirname, "..");
  const outDir = join(profile, "renderer");
  await build({
    root, logLevel: "error", build: { outDir },
    plugins: [{
      name: "conversation-fixture",
      transformIndexHtml: {
        order: "pre",
        handler: (html) => html.replace("/src/main.tsx", "/tests/conversation.fixture.tsx"),
      },
    }],
  });
  const preload = join(profile, "fixture.cjs");
  writeFileSync(preload, `(${installFixture})()`);
  const win = new BrowserWindow({ show: false, width: 1200, height: 780,
    webPreferences: { preload, contextIsolation: false, backgroundThrottling: false } });
  win.webContents.session.webRequest.onBeforeRequest(({ url }, respond) => {
    respond({ cancel: /^(https?|wss?):/.test(url) });
  });
  const errors = [];
  win.webContents.on("console-message", ({ level, message }) => {
    if (level === "error") errors.push(message);
  });

  try {
    await win.loadFile(join(outDir, "index.html"), { query: { port: "1" } });
    const page = (fn, ...args) => win.webContents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`);
    const field = '[data-composer-input="true"][aria-label="发送消息"]';
    async function until(fn, ...args) {
      for (let attempt = 0; attempt < 120; attempt++) {
        if (await page(fn, ...args)) return;
        await delay(15);
      }
      assert.fail(`Expected ${fn} ${JSON.stringify(args)}\n` +
        [await page(() => document.body.innerText), ...errors].join("\n"));
    }
    const click = (selector, label) => until((selector, label) => {
      const button = [...document.querySelectorAll(selector)].find((entry) =>
        entry.getClientRects().length && getComputedStyle(entry).visibility === "visible" &&
        !entry.matches(":disabled") && (label == null || entry.textContent.trim() === label));
      if (!button) return false;
      button.click();
      return true;
    }, selector, label);
    const sendWithModifier = () => until(() => {
      const button = document.querySelector(".composer-send-actions .send-button:enabled");
      if (!button) return false;
      button.dispatchEvent(new MouseEvent("click", { metaKey: true, bubbles: true, cancelable: true }));
      return true;
    });
    const shows = (selector, text) => until((selector, text) =>
      document.querySelector(selector)?.innerText.includes(text), selector, text);
    const exists = (selector) => until((selector) => Boolean(document.querySelector(selector)), selector);
    const onlyComposerAction = (selector) => until((selector) => {
      const [button, extraButton] = document.querySelectorAll(".composer-send-actions button");
      return Boolean(button && !extraButton && button.matches(selector) && button.getClientRects().length &&
        getComputedStyle(button).visibility === "visible");
    }, selector);
    const value = (selector, text) => until((selector, text) => {
      const el = document.querySelector(selector);
      if (!el) return false;
      if (el.hasAttribute("data-composer-input") || el.hasAttribute("data-markdown-value") || el.isContentEditable) {
        return el.getAttribute("data-markdown-value") === text;
      }
      return el.value === text;
    }, selector, text);
    const fill = async (selector, text) => {
      const isComposer = await page(async (selector, text) => {
        const input = document.querySelector(selector);
        if (input.hasAttribute("data-composer-input") || input.hasAttribute("data-markdown-value") || input.isContentEditable) {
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
      if (isComposer) await value(selector, text);
    };
    const openTools = () => click(".conversation-overview-trigger");
    const log = (id) => process.stdout.write(`${id} passed\n`);
    const lastCall = (method) => page((name) => window.fixture.calls.findLast((call) => call.method === name)?.params, method);
    const count = (method) => page((name) => window.fixture.calls.filter((call) => call.method === name).length, method);
    const waitCall = (method) => until((name) => Boolean(window.fixture.delayed[name]), method);
    const release = (method) => page((name) => window.fixture.delayed[name](), method);
    const attemptRewind = () => page(() => {
      const names = ["仅编辑消息", "编辑并恢复文件"];
      const controls = [...document.querySelectorAll(".conversation-rewind-dialog button")];
      return Object.fromEntries(names.map((name) => {
        const button = controls.find((control) => control.textContent.trim() === name);
        button?.click();
        return [name, button?.disabled ?? "missing"];
      }));
    });

    await waitCall("session.events");
    assert.equal((await lastCall("session.events")).pageSize, 400);
    const beforeHistoryResync = await count("app.bootstrap");
    await page(() => {
      window.fixture.event("assistant_message", {}, { text: "Recovered across the socket gap" }, false);
      window.fixture.event("assistant_message", {}, { text: "Arrived before the history snapshot" });
      window.fixture.resyncHistory();
    });
    await until((previous) => window.fixture.calls.filter((call) => call.method === "app.bootstrap").length > previous,
      beforeHistoryResync);
    await release("session.events");
    await shows(".transcript-rows", "Recovered across the socket gap");
    assert.equal(await page(() => document.querySelector(".transcript-rows").textContent.includes("First project prompt")), false);
    await click(".transcript-history button");
    await shows(".transcript-rows", "First project prompt");
    assert.equal((await lastCall("session.events")).beforeSeq, 2);
    assert.equal(await page(() => document.querySelector(".transcript-history") === null), true);
    await shows(".transcript-rows", "Arrived before the history snapshot");
    log("CONV-HISTORY-RESYNC");

    const settleUi = () => page(() => new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const fastBoltVisible = () => page(() => Boolean(document.querySelector(".composer-model-trigger-traits svg")));
    const closeModelPicker = async () => {
      await page(() => document.querySelector(".composer-model-picker")?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
      await until(() => !document.querySelector(".composer-model-picker"));
    };
    const paletteFastState = async () => {
      await fill(field, "/");
      await until(() => Boolean(document.querySelector(".composer-palette:popover-open")));
      const state = await page(() => {
        const option = [...document.querySelectorAll(".composer-palette:popover-open .composer-palette__option")]
          .find((entry) => entry.querySelector(".composer-palette__command")?.textContent?.trim() === "/fast");
        return {
          visible: Boolean(option),
          checked: Boolean(option?.querySelector(".composer-palette__check")),
        };
      });
      await fill(field, "");
      await until(() => !document.querySelector(".composer-palette:popover-open"));
      return state;
    };
    const openModelPicker = async () => {
      await click(".composer-model-trigger");
      await until(() => Boolean(document.querySelector(".composer-model-picker:popover-open")));
    };
    const speedSegments = () => page(() => [...document.querySelectorAll(".composer-model-picker .picker-speed-segment")]
      .map((button) => ({ text: button.textContent.trim(), checked: button.getAttribute("aria-checked") === "true" })));
    const setFixtureFastCapability = async (codexFast) => {
      const before = await count("app.bootstrap");
      await page((codexFast) => {
        window.fixture.setModelFast("fixture-model", codexFast);
        window.fixture.resyncHistory();
      }, codexFast);
      await until((previous) => window.fixture.calls.filter((call) => call.method === "app.bootstrap").length > previous,
        before);
      await settleUi();
    };

    // A thread can report priority even when the catalog model has no fast capability.
    await page(() => {
      window.fixture.update({ codexOptions: null });
      window.fixture.event("status", { composer: { model: "fixture-model", serviceTier: "priority" } });
    });
    await settleUi();
    assert.equal(await fastBoltVisible(), false, "unsupported model + priority must not show the fast bolt");
    assert.equal((await paletteFastState()).visible, false, "unsupported model must not offer /fast");
    await openModelPicker();
    assert.deepEqual(await speedSegments(), [], "unsupported model must not show speed controls");
    await closeModelPicker();

    // A stale fast option on an unsupported model must not surface in the UI.
    await page(() => {
      window.fixture.update({ codexOptions: { model: "fixture-model", fast: true } });
      window.fixture.event("status", { composer: { model: "fixture-model", serviceTier: "priority" } });
    });
    await settleUi();
    assert.equal(await fastBoltVisible(), false, "residual fast must not light up an unsupported model");
    assert.equal((await paletteFastState()).visible, false, "residual fast must not expose /fast for an unsupported model");
    await openModelPicker();
    assert.deepEqual(await speedSegments(), [], "residual fast must not expose speed controls for an unsupported model");
    await closeModelPicker();

    // A model absent from the catalog has no capability either.
    await page(() => {
      window.fixture.update({ model: "fixture-missing", codexOptions: null });
      window.fixture.event("status", { composer: { model: "fixture-missing", serviceTier: "priority" } });
    });
    await settleUi();
    assert.equal(await fastBoltVisible(), false, "missing model must not show the fast bolt");
    assert.equal((await paletteFastState()).visible, false, "missing model must not offer /fast");
    await openModelPicker();
    assert.deepEqual(await speedSegments(), [], "missing model must not show speed controls");
    await closeModelPicker();
    await page(() => {
      window.fixture.update({ model: "fixture-model", reasoningEffort: "medium", effort: "medium", codexOptions: null });
      window.fixture.event("status", { composer: { model: "fixture-model", serviceTier: "priority" } });
    });
    await settleUi();

    // Positive case: catalog-supported model + priority keeps the normal fast UI.
    await setFixtureFastCapability(true);
    await page(() => {
      window.fixture.update({ codexOptions: null });
      window.fixture.event("status", { composer: { model: "fixture-model", serviceTier: "priority" } });
    });
    await until(() => Boolean(document.querySelector(".composer-model-trigger-traits svg")));
    const supportedPalette = await paletteFastState();
    assert.equal(supportedPalette.visible, true, "supported model should offer /fast");
    assert.equal(supportedPalette.checked, true, "priority should mark /fast as active");
    await openModelPicker();
    const supportedSpeeds = await speedSegments();
    assert.equal(supportedSpeeds.length, 2, "supported model should show speed controls");
    assert.equal(supportedSpeeds[1].checked, true, "priority should keep fast selected for a supported model");
    assert.equal(supportedSpeeds[0].checked, false);
    const targetCallsBefore = await count("session.configureTarget");
    await click(".picker-model-row [role=option] .picker-model-name", "Alternative model");
    await shows(".composer-model-trigger", "Alternative model");
    await until((previous) => window.fixture.calls.filter((call) => call.method === "session.configureTarget").length > previous,
      targetCallsBefore);
    assert.equal((await lastCall("session.configureTarget")).fast, false,
      "switching to an unsupported model must clear fast");
    assert.equal(await fastBoltVisible(), false, "switched unsupported model must not show the fast bolt");
    assert.deepEqual(await speedSegments(), [], "switched unsupported model must hide speed controls");
    await closeModelPicker();
    await page(() => {
      window.fixture.update({ model: "fixture-model", reasoningEffort: "medium", effort: "medium", codexOptions: null });
      window.fixture.event("status", { composer: { model: "fixture-model", serviceTier: "priority" } });
    });
    await shows(".composer-model-trigger", "Fixture model");
    await until(() => Boolean(document.querySelector(".composer-model-trigger-traits svg")));

    // Draft target switches and sends must also respect catalog capability.
    await click("nav button", "draft");
    await shows(".composer-model-trigger", "Fixture model");
    await openModelPicker();
    assert.equal((await speedSegments()).length, 2, "supported draft model should expose speed controls");
    await click(".picker-speed-segment:last-child");
    await until(() => Boolean(document.querySelector(".composer-model-trigger-traits svg")));
    await click(".picker-model-row [role=option] .picker-model-name", "Alternative model");
    await shows(".composer-model-trigger", "Alternative model");
    await settleUi();
    assert.equal(await fastBoltVisible(), false, "draft switch to an unsupported model must clear fast");
    assert.deepEqual(await speedSegments(), [], "draft switch to an unsupported model must hide speed controls");
    await closeModelPicker();
    await fill(field, "Draft fast check");
    const createsBefore = await count("session.create");
    await click(".composer-send-actions .send-button");
    await until((previous) => window.fixture.calls.filter((call) => call.method === "session.create").length > previous,
      createsBefore);
    const createCall = await lastCall("session.create");
    assert.equal(createCall.codexOptions.fast, false,
      "draft send must not pass fast=true for an unsupported model");
    assert.equal(createCall.codexOptions.model, "fixture-alt");
    await shows("#navigation", "started:created");

    await click("nav button", "project");
    await shows(".composer-model-trigger", "Fixture model");
    await setFixtureFastCapability(undefined);
    await page(() => {
      window.fixture.update({ model: "fixture-model", reasoningEffort: "medium", effort: "medium", codexOptions: null });
      window.fixture.event("status", { composer: { model: "fixture-model", serviceTier: null } });
    });
    await settleUi();
    assert.equal(await fastBoltVisible(), false, "restored fixture should not show the fast bolt");
    log("CONV-FAST-CAPABILITY");

    assert.equal(await page(() => Boolean(document.querySelector('button[aria-label="对话操作"]'))), false);
    await click(".detail-header button", "返回原 Todo");
    await shows("#navigation", "todo:todo:project");
    await openTools();
    assert.equal(await page(() => [...document.querySelectorAll(".conversation-overview-options button")]
      .some((button) => button.textContent === "从对话创建 Todo")), false);
    await click(".conversation-overview-trigger");
    log("CONV-01");

    await openTools();
    await click(".conversation-overview-actions button", "变更");
    await shows(".diff-file", "Report diff");
    assert.deepEqual(await lastCall("session.changes"), { sessionId: "project", source: { kind: "base", branch: "main" } });
    log("CONV-02");

    await page(() => { window.fixture.hold["session.changes"] = true; });
    await click(".conversation-changes-controls button", "刷新");
    await waitCall("session.changes");
    await shows(".conversation-changes-message", "读取变更…");
    assert.equal(await page(() => Boolean(document.querySelector(".diff-review-line-number"))), false);
    await release("session.changes");
    await shows(".diff-file", "Report diff");
    log("CONV-03");

    const openSourcePicker = async () => {
      await click("[data-change-source-trigger]");
      await until(() => Boolean(document.querySelector("[data-change-source-menu]")));
    };
    const sourceKeyIs = (expected) => until(
      (expected) => document.querySelector("[data-change-source-trigger]")?.dataset.sourceKey === expected,
      expected,
    );

    await openSourcePicker();
    await click('[data-change-source-option="base:obsolete"]');
    await sourceKeyIs("base:obsolete");
    await page(() => { window.fixture.sources.branches = ["main"]; });
    await click(".conversation-changes-controls button", "刷新");
    await sourceKeyIs("base:main");

    // Stress-test noisy agenta/* branches and long commit subjects in the custom popover.
    await page(() => {
      window.fixture.sources.branches = [
        ...Array.from({ length: 15 }, (_, index) => `agenta/todo-${String(index + 1).padStart(2, "0")}`),
        "main",
      ];
      window.fixture.sources.commits = Array.from({ length: 30 }, (_, index) => {
        const suffix = String(index + 1).padStart(2, "0");
        return {
          id: `000000${suffix}`.padEnd(40, "0"),
          summary: `feat(changes): long commit message #${suffix} `.padEnd(124, "x"),
        };
      });
    });
    await click(".conversation-changes-controls button", "刷新");
    await until(() => document.querySelectorAll(".diff-file").length === 1);
    const diffRect = await page(() => {
      const rect = document.querySelector(".diff-view")?.getBoundingClientRect();
      return rect ? { width: Math.round(rect.width), height: Math.round(rect.height) } : null;
    });
    await openSourcePicker();
    const pickerMetrics = await page(() => {
      const popup = document.querySelector(".change-source-popover");
      const rect = popup?.getBoundingClientRect();
      const branches = [...document.querySelectorAll('[data-change-source-option^="base:"]')]
        .map((node) => node.getAttribute("data-change-source-option"));
      return {
        width: rect ? Math.round(rect.width) : 0,
        height: rect ? Math.round(rect.height) : 0,
        branches,
      };
    });
    assert.ok(pickerMetrics.width > 0 && pickerMetrics.width <= 460, `Unexpected popover width: ${pickerMetrics.width}`);
    assert.ok(pickerMetrics.height > 0 && pickerMetrics.height <= 520, `Unexpected popover height: ${pickerMetrics.height}`);
    assert.equal(pickerMetrics.branches[0], "base:main");
    assert.equal(pickerMetrics.branches.some((branch) => branch.startsWith("base:agenta/")), false);
    await fill("[data-change-source-search]", "00000025");
    await until(() => document.querySelectorAll("[data-change-source-option]").length === 1);
    await click('[data-change-source-option^="commit:00000025"]');
    await sourceKeyIs(`commit:${"00000025".padEnd(40, "0")}`);
    await openSourcePicker();
    await click('[data-change-source-option="base:main"]');
    await sourceKeyIs("base:main");
    process.stdout.write(`CONV-04 metrics popover=${pickerMetrics.width}x${pickerMetrics.height} diffView=${diffRect?.width}x${diffRect?.height}\n`);
    log("CONV-04");

    await click(".diff-review-line-number");
    await fill(".diff-review-feedback textarea", "Clarify the result");
    await click(".diff-review-feedback button[type=submit]");
    await click(".conversation-context-source", "代码反馈report.md:1");
    assert.deepEqual(await page(() => window.fixture.opens.at(-1)), { sessionId: "project", path: "report.md" });
    await click(".conversation-context-remove");
    log("CONV-05");

    await openTools();
    await click(".conversation-overview-actions button", "执行记录");
    await shows(".transcript-tool-output", "BEGIN");
    assert.equal(await page(() => document.querySelector(".transcript-tool-output").textContent.includes("MIDDLE")), false);
    await click(".tool-event button", "查看完整输出");
    await shows(".transcript-tool-output", "MIDDLE");
    await shows(".transcript-tool-output", "END");
    assert.equal(await page(() => document.querySelector(".transcript-tool-output").tabIndex), 0);
    log("CONV-06");

    await page(() => { window.fixture.fail["session.artifactPreview"] = 1; });
    await openTools();
    assert.equal(await page(() => document.querySelector(".conversation-overview-recent .conversation-file-name")?.textContent?.trim()),
      "report.md", "Overview should show the artifact filename instead of the registration title");
    await click(".conversation-overview-recent button", "report.md");
    await shows(".conversation-artifact-content", "无法预览产物");
    await click(".conversation-artifact-content button", "重试");
    await shows(".conversation-artifact-content", "Report contents");
    assert.equal(await count("session.artifactPreview"), 2);
    log("CONV-07");

    await click("nav button", "Find prompt");
    await until(() => document.activeElement?.getAttribute("data-message-seq") === "1" &&
      !document.querySelector(".conversation-workspace").hasAttribute("data-reading"));
    log("CONV-08");

    await page(() => { window.fixture.fileFailure = true; });
    await openTools();
    await click(".conversation-overview-actions button", "文件");
    await click(".conversation-file-row", "nested›");
    await shows(".conversation-file-message", "无法读取文件夹");
    await click(".conversation-file-list button", "重试");
    await click(".conversation-file-row", "report.md");
    assert.deepEqual(await lastCall("listSessionFiles"), { sessionId: "project", directory: "nested" });
    log("CONV-09");

    await click(".modal button[aria-label=关闭]");
    const setComposerWidth = (width) => page((width) => {
      document.querySelector('[data-slot="composer-shell"]').style.maxWidth = width;
    }, width);
    const visibleComposerMore = () => page(() => [...document.querySelectorAll(
      '.todo-composer-toolbar button:is(.composer-compact-tools, [aria-label="更多输入操作"], [aria-label="对话操作"])',
    )].some((button) => button.checkVisibility({ visibilityProperty: true })));
    const compactTools = 'button.composer-compact-tools[aria-label="更多输入操作"]';
    const composerPalette = ".composer-palette:popover-open";
    const composerOptions = `${composerPalette} [role="option"]`;
    const capture = async (path) => {
      // Hidden windows can hand back the previous compositor frame, so prime one first.
      await win.webContents.capturePage();
      await delay(80);
      writeFileSync(path, (await win.webContents.capturePage()).toPNG());
    };
    await value(field, "");
    await setComposerWidth("480px");
    assert.equal(await visibleComposerMore(), false, "The empty Todo composer should hide more actions at 480px");
    await fill(field, "/");
    await shows(composerPalette, "/model");
    await fill(field, "keep me");
    assert.equal(await visibleComposerMore(), false, "More draft tools remain removed with a draft at 480px");
    assert.equal(await page(() => Boolean(document.querySelector('button[aria-label="Markdown 预览"]'))), false);
    assert.equal(await page(() => Boolean(document.querySelector('button[aria-label="暂存草稿"]'))), false);

    // Rewind dialog layout: compact header, wrapped Markdown preview, and a bounded body.
    const rewindLongText = [
      "REWIND_LAYOUT_ANCHOR **加粗预览**",
      "",
      "路径：/Users/bytedance/.agenta/scratch/2026-12-16/very-long-session-name/with-an-extremely-long-directory-name-that-keeps-going/agenta-elicitation.md",
      "",
      "连续串：" + "abcdefghij".repeat(24),
      "",
      "行内代码：`const veryLongVariableName = \"" + "z".repeat(48) + "\"`",
      "",
      "```ts",
      "const payload = \"" + "x".repeat(220) + "\";",
      "```",
      "",
      ...Array.from({ length: 14 }, (_, index) => `第 ${index + 1} 行说明，用于让预览出现纵向滚动。`),
    ].join("\n");
    const rewindSeq = await page((text) =>
      window.fixture.event("user_message", { checkpointTurnId: "checkpoint" }, { text }).seq, rewindLongText);
    await until((seq) => {
      const message = document.querySelector(`.transcript-message[data-message-seq="${seq}"]`);
      const button = message?.querySelector('[aria-label="编辑消息"]');
      if (!button) return false;
      button.click();
      return true;
    }, rewindSeq);
    await exists(".conversation-rewind-dialog");
    await until(() => {
      const dialog = document.querySelector(".conversation-rewind-dialog");
      return dialog ? Number(getComputedStyle(dialog).opacity) > 0.99 : false;
    });
    await delay(260);
    const rewindLayout = await page(() => {
      const dialog = document.querySelector(".conversation-rewind-dialog");
      const preview = dialog.querySelector(".conversation-rewind-preview");
      const header = dialog.querySelector('[data-slot="dialog-header"]');
      const footer = dialog.querySelector('[data-slot="dialog-footer"]');
      const dialogRect = dialog.getBoundingClientRect();
      return {
        hasBlockquote: Boolean(dialog.querySelector("blockquote")),
        previewMargin: getComputedStyle(preview).margin,
        previewOverflowY: getComputedStyle(preview).overflowY,
        previewClientWidth: preview.clientWidth,
        previewScrollWidth: preview.scrollWidth,
        previewClientHeight: preview.clientHeight,
        previewScrollHeight: preview.scrollHeight,
        headerPaddingTop: getComputedStyle(header).paddingTop,
        dialogWidth: dialogRect.width,
        titleFontSize: getComputedStyle(dialog.querySelector(".conversation-rewind-title")).fontSize,
        descriptionFontSize: getComputedStyle(dialog.querySelector(".conversation-rewind-description")).fontSize,
        previewFontSize: getComputedStyle(preview).fontSize,
        panelPaddingBottom: parseFloat(getComputedStyle(dialog.querySelector(".conversation-rewind-panel")).paddingBottom),
        panelGap: getComputedStyle(dialog.querySelector(".conversation-rewind-panel")).gap,
        titleText: dialog.querySelector(".conversation-rewind-title")?.textContent,
        descriptionText: dialog.querySelector(".conversation-rewind-description")?.textContent,
        hintText: dialog.querySelector(".conversation-rewind-hint")?.textContent ?? null,
        dialogClientWidth: dialog.clientWidth,
        dialogScrollWidth: dialog.scrollWidth,
        dialogLeft: dialogRect.left,
        dialogRight: dialogRect.right,
        strongText: preview.querySelector("strong")?.textContent,
        inlineCode: preview.querySelector(":not(pre) > code")?.textContent,
        hasCodeBlock: Boolean(preview.querySelector("pre code")),
        footerButtons: [...footer.querySelectorAll("button")].map((button) => {
          const rect = button.getBoundingClientRect();
          return { text: button.textContent.trim(), left: rect.left, right: rect.right,
            top: rect.top, bottom: rect.bottom, visible: button.checkVisibility({ visibilityProperty: true }) };
        }),
        viewportWidth: innerWidth,
        viewportHeight: innerHeight,
      };
    });
    assert.equal(rewindLayout.hasBlockquote, false, "The preview should not inherit blockquote indentation");
    assert.equal(rewindLayout.previewMargin, "0px");
    assert.equal(rewindLayout.previewOverflowY, "auto");
    assert.equal(rewindLayout.titleText, "编辑历史消息");
    assert.ok(rewindLayout.descriptionText?.includes("原消息将回到输入框，后续对话会收起。"),
      `Missing the shortened description: ${JSON.stringify(rewindLayout)}`);
    assert.ok(rewindLayout.descriptionText?.includes("当前草稿会暂存。"),
      `A draft should mention stashing: ${JSON.stringify(rewindLayout)}`);
    assert.ok(rewindLayout.dialogWidth >= 600 && rewindLayout.dialogWidth <= 640,
      `Desktop dialog width should be 600-640px: ${JSON.stringify(rewindLayout)}`);
    assert.equal(rewindLayout.titleFontSize, "16px");
    assert.ok(parseFloat(rewindLayout.descriptionFontSize) >= 12,
      `Description font should be at least 12px: ${JSON.stringify(rewindLayout)}`);
    assert.ok(parseFloat(rewindLayout.previewFontSize) >= 13 && parseFloat(rewindLayout.previewFontSize) <= 14,
      `Preview font should be 13-14px: ${JSON.stringify(rewindLayout)}`);
    assert.ok(rewindLayout.panelPaddingBottom >= 12 && rewindLayout.panelPaddingBottom <= 16,
      `Preview bottom spacing should be 12-16px: ${JSON.stringify(rewindLayout)}`);
    assert.equal(rewindLayout.panelGap, "12px");
    assert.equal(rewindLayout.hintText, "仅编辑消息会保留当前文件。");
    assert.deepEqual(rewindLayout.footerButtons.map((button) => button.text),
      ["取消", "编辑并恢复文件", "仅编辑消息"]);
    assert.equal(rewindLayout.strongText, "加粗预览");
    assert.ok(rewindLayout.inlineCode?.includes("const veryLongVariableName"));
    assert.equal(rewindLayout.hasCodeBlock, true);
    assert.ok(rewindLayout.previewScrollHeight > rewindLayout.previewClientHeight,
      `Expected a vertically scrollable preview: ${JSON.stringify(rewindLayout)}`);
    assert.ok(rewindLayout.previewScrollWidth <= rewindLayout.previewClientWidth + 1,
      `Preview overflowed horizontally: ${JSON.stringify(rewindLayout)}`);
    assert.ok(rewindLayout.dialogScrollWidth <= rewindLayout.dialogClientWidth + 1,
      `Dialog overflowed horizontally: ${JSON.stringify(rewindLayout)}`);
    assert.ok(rewindLayout.footerButtons.length >= 2 && rewindLayout.footerButtons.every((button) =>
      button.visible && button.left >= 0 && button.right <= rewindLayout.viewportWidth &&
      button.top >= 0 && button.bottom <= rewindLayout.viewportHeight),
    `Footer buttons were not reachable: ${JSON.stringify(rewindLayout)}`);
    if (process.env.AGENTA_REWIND_SCREENSHOT) {
      await capture(process.env.AGENTA_REWIND_SCREENSHOT);
    }

    win.setContentSize(420, 720);
    await until(() => window.innerWidth <= 420);
    const narrowRewindLayout = await page(() => {
      const dialog = document.querySelector(".conversation-rewind-dialog");
      const preview = dialog.querySelector(".conversation-rewind-preview");
      const footer = dialog.querySelector('[data-slot="dialog-footer"]');
      const rect = dialog.getBoundingClientRect();
      return {
        rect: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom },
        dialogClientWidth: dialog.clientWidth,
        dialogScrollWidth: dialog.scrollWidth,
        previewClientWidth: preview.clientWidth,
        previewScrollWidth: preview.scrollWidth,
        footerButtons: [...footer.querySelectorAll("button")].map((button) => {
          const buttonRect = button.getBoundingClientRect();
          return { text: button.textContent.trim(), left: buttonRect.left, right: buttonRect.right,
            top: buttonRect.top, bottom: buttonRect.bottom,
            visible: button.checkVisibility({ visibilityProperty: true }) };
        }),
        viewportWidth: innerWidth,
        viewportHeight: innerHeight,
      };
    });
    assert.ok(narrowRewindLayout.rect.left >= 0 && narrowRewindLayout.rect.right <= narrowRewindLayout.viewportWidth,
      `Dialog escaped the narrow viewport: ${JSON.stringify(narrowRewindLayout)}`);
    assert.ok(narrowRewindLayout.rect.top >= 0 && narrowRewindLayout.rect.bottom <= narrowRewindLayout.viewportHeight,
      `Dialog exceeded the narrow viewport height: ${JSON.stringify(narrowRewindLayout)}`);
    assert.ok(narrowRewindLayout.dialogScrollWidth <= narrowRewindLayout.dialogClientWidth + 1,
      `Narrow dialog overflowed horizontally: ${JSON.stringify(narrowRewindLayout)}`);
    assert.ok(narrowRewindLayout.previewScrollWidth <= narrowRewindLayout.previewClientWidth + 1,
      `Narrow preview overflowed horizontally: ${JSON.stringify(narrowRewindLayout)}`);
    assert.equal(narrowRewindLayout.footerButtons.length, rewindLayout.footerButtons.length);
    assert.ok(narrowRewindLayout.footerButtons.every((button) =>
      button.visible && button.left >= 0 && button.right <= narrowRewindLayout.viewportWidth &&
      button.top >= 0 && button.bottom <= narrowRewindLayout.viewportHeight),
    `Narrow footer buttons were not reachable: ${JSON.stringify(narrowRewindLayout)}`);
    if (process.env.AGENTA_REWIND_SCREENSHOT_NARROW) {
      await capture(process.env.AGENTA_REWIND_SCREENSHOT_NARROW);
    }
    win.setContentSize(1200, 780);
    await until(() => window.innerWidth >= 1100);
    await click(".conversation-rewind-dialog button", "取消");

    // No-snapshot dialog: one primary action, and the stash sentence only when a draft exists.
    const plainSeq = await page((text) =>
      window.fixture.event("user_message", {}, { text }).seq, "REWIND_PLAIN_ANCHOR 无快照消息");
    await fill(field, "");
    await until((seq) => {
      const message = document.querySelector(`.transcript-message[data-message-seq="${seq}"]`);
      const button = message?.querySelector('[aria-label="编辑消息"]');
      if (!button) return false;
      button.click();
      return true;
    }, plainSeq);
    await until(() => {
      const dialog = document.querySelector(".conversation-rewind-dialog");
      return dialog ? Number(getComputedStyle(dialog).opacity) > 0.99 : false;
    });
    await delay(200);
    const plainLayout = await page(() => {
      const dialog = document.querySelector(".conversation-rewind-dialog");
      return {
        dialogWidth: dialog.getBoundingClientRect().width,
        titleFontSize: getComputedStyle(dialog.querySelector(".conversation-rewind-title")).fontSize,
        descriptionFontSize: getComputedStyle(dialog.querySelector(".conversation-rewind-description")).fontSize,
        title: dialog.querySelector(".conversation-rewind-title")?.textContent,
        description: dialog.querySelector(".conversation-rewind-description")?.textContent,
        hint: dialog.querySelector(".conversation-rewind-hint")?.textContent ?? null,
        buttons: [...dialog.querySelectorAll('[data-slot="dialog-footer"] button')]
          .map((button) => button.textContent.trim()),
      };
    });
    assert.equal(plainLayout.title, "编辑历史消息");
    assert.ok(plainLayout.dialogWidth >= 600 && plainLayout.dialogWidth <= 640,
      `No-snapshot dialog width should be 600-640px: ${JSON.stringify(plainLayout)}`);
    assert.equal(plainLayout.titleFontSize, "16px");
    assert.ok(parseFloat(plainLayout.descriptionFontSize) >= 12,
      `No-snapshot description font should be at least 12px: ${JSON.stringify(plainLayout)}`);
    assert.ok(plainLayout.description?.includes("原消息将回到输入框，后续对话会收起。"));
    assert.equal(plainLayout.description?.includes("当前草稿会暂存。"), false,
      `An empty composer should not mention stashing: ${JSON.stringify(plainLayout)}`);
    assert.equal(plainLayout.hint, null);
    assert.deepEqual(plainLayout.buttons, ["取消", "编辑消息"]);
    if (process.env.AGENTA_REWIND_SCREENSHOT_PLAIN) {
      await capture(process.env.AGENTA_REWIND_SCREENSHOT_PLAIN);
    }
    await click(".conversation-rewind-dialog button", "取消");
    await fill(field, "keep me");

    await click('[aria-label="编辑消息"]');
    await click(".conversation-rewind-dialog button", "仅编辑消息");
    await shows(".composer-stash-preview", "keep me");
    const rewindsBeforeBlocked = await count("session.rewind");
    await fill(field, "current draft");
    await click('[aria-label="编辑消息"]');
    await shows(".conversation-rewind-dialog", "请先腾出草稿或暂存位置");
    assert.deepEqual(await attemptRewind(), {
      "仅编辑消息": true,
      "编辑并恢复文件": true,
    });
    assert.equal(await count("session.rewind"), rewindsBeforeBlocked);
    await click(".conversation-rewind-dialog button", "取消");
    await value(field, "current draft");
    await shows(".composer-stash-preview", "keep me");
    await click(".composer-stash-actions button", "清空");
    await click('[aria-label="编辑消息"]');
    await click(".conversation-rewind-dialog button", "仅编辑消息");
    await value(field, "Restored earlier prompt");
    await shows(".composer-stash-preview", "current draft");
    await setComposerWidth("");
    log("CONV-10");

    await click(".composer-stash-actions button", "清空");
    await click('[aria-label="编辑消息"]');
    const beforeRewind = await count("session.rewind");
    await page(() => window.fixture.update({ status: "running", turnId: "active" }));
    await shows(".conversation-rewind-dialog", "当前无法编辑这条历史消息");
    assert.deepEqual(await attemptRewind(), {
      "仅编辑消息": true,
      "编辑并恢复文件": true,
    });
    assert.equal(await count("session.rewind"), beforeRewind);
    await click(".conversation-rewind-dialog button", "取消");
    log("CONV-11");

    await click("nav button", "Seed reference");
    await shows(".conversation-context-strip", "Other transcript");
    await page(() => { window.fixture.hold["session.contextExcerpt"] = true; });
    await sendWithModifier();
    await waitCall("session.contextExcerpt");
    await page(() => {
      window.fixture.update({ status: "running", turnId: "next" });
      window.fixture.steerQueue = {
        messages: [{ id: "late-reference", text: "Restored earlier prompt", attachmentNames: [] }],
        paused: false, sendingId: null, error: null,
      };
    });
    await release("session.contextExcerpt");
    await value(field, "");
    const lateReference = await lastCall("session.steer");
    assert.equal(lateReference.expectedTurnId, "active");
    assert.equal(lateReference.queueIfUnavailable, true);
    assert.match(lateReference.text, /Restored earlier prompt/);
    await shows(".conversation-queue", "Restored earlier prompt");
    assert.equal(await count("session.steer"), 1);
    assert.equal(await count("session.send"), 0);
    log("CONV-12");

    await page(() => {
      window.fixture.updateQueue({ messages: [], paused: false, sendingId: null, error: null });
      window.fixture.update({ status: "waiting_input", turnId: null });
    });
    await fill(field, "Restored earlier prompt");
    await click("nav button", "Seed reference");
    await shows(".conversation-context-strip", "Other transcript");
    await exists('.composer-send-actions .send-button[data-action="message"]:enabled');
    await page(() => { window.fixture.hold["session.contextExcerpt"] = true; });
    await click(".composer-send-actions .send-button");
    await waitCall("session.contextExcerpt");
    await page(() => window.fixture.update({ status: "running", turnId: "during-send" }));
    await release("session.contextExcerpt");
    await value(field, "");
    assert.match((await lastCall("session.queueAdd")).text, /Restored earlier prompt/);
    assert.equal(await count("session.send"), 0);
    log("CONV-13");

    await page(() => window.fixture.event("question_requested", {
      requestId: "question", turnId: "during-send",
      questions: [{ id: "q", header: "Confirm", question: "Which input?", allowCustom: true,
        secret: true, options: [{ label: "Default" }] }],
    }));
    await click(".conversation-interaction-option", "使用自定义答案");
    await until(() => document.activeElement?.matches(".conversation-interaction-custom[type=password]"));
    log("CONV-14");

    await click(".conversation-interaction-actions button", "停止当前回合");
    await shows(".conversation-interaction-actions [role=status]", "正在停止…");
    assert.equal(await page(() => [...document.querySelectorAll(".conversation-interaction-actions button")]
      .every((button) => button.disabled)), true);
    assert.equal(await count("session.interrupt"), 1);
    await page(() => window.fixture.event("turn_completed", { turnId: "during-send" }, { status: "interrupted" }));
    await until(() => !document.querySelector('form.conversation-interaction[data-question-id="question"]'));
    log("CONV-15");

    const longCommand = Array.from({ length: 40 }, (_, i) => `echo line-${i + 1}-padding-command-text`).join("\n");
    await page((command) => {
      window.fixture.update({ status: "waiting_approval", turnId: "approval-turn", pendingApproval: {
        id: "approval", kind: "command", title: "需要批准：执行命令", detail: "Fixture permission", command,
        options: [
          { id: "approve", label: "Approve fixture", tone: "primary" },
          { id: "reject", label: "Reject fixture", tone: "danger" },
        ],
      } });
      window.fixture.fail["session.approve"] = 1;
    }, longCommand);
    await shows(".approval-card [data-approval-source]", "Codex · 执行命令");
    assert.equal(await page(() => document.querySelector(".approval-card h3")?.textContent?.includes("需要批准")), false);
    const approvalGeometry = await page(() => {
      const box = (el) => {
        const r = el?.getBoundingClientRect();
        return r ? { top: r.top, bottom: r.bottom, height: r.height } : null;
      };
      const detail = document.querySelector(".approval-card .todo-approval-detail");
      detail.scrollTop = detail.scrollHeight;
      return {
        card: box(document.querySelector(".approval-card")),
        composer: box(document.querySelector(".composer-shell")),
        atBottom: detail.scrollHeight > detail.clientHeight && detail.scrollTop + detail.clientHeight >= detail.scrollHeight - 1,
        text: detail.innerText,
        buttons: [...document.querySelectorAll(".approval-actions button")].map((button) => {
          const r = button.getBoundingClientRect();
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return { label: button.textContent?.trim(), rect: box(button), hit: Boolean(hit && (hit === button || button.contains(hit))) };
        }),
      };
    });
    assert.ok(approvalGeometry.atBottom && approvalGeometry.text.includes("echo line-1-padding-command-text") &&
      approvalGeometry.text.includes("echo line-40-padding-command-text"), "expected full Codex command text scrolled to bottom");
    assert.ok(approvalGeometry.buttons.length >= 2);
    for (const button of approvalGeometry.buttons) {
      assert.ok(button.rect.height > 0, `expected visible approval button ${button.label}`);
      assert.ok(button.rect.bottom <= approvalGeometry.card.bottom + 1, `expected ${button.label} inside approval card`);
      assert.ok(button.rect.bottom <= approvalGeometry.composer.top + 1, `expected ${button.label} above composer`);
      assert.equal(button.hit, true, `expected ${button.label} clickable at its center`);
    }
    await click(".approval-actions button", "Approve fixture");
    await shows(".approval-actions [role=alert]", "无法提交审批决定");
    await click(".approval-actions button", "Approve fixture");
    await shows(".approval-actions [role=status]", "等待运行时确认");
    assert.equal(await page(() => document.querySelector(".approval-actions button").disabled), true);
    assert.equal(await count("session.approve"), 2);
    log("CONV-16");

    await page(() => window.fixture.update({ status: "waiting_input", pendingApproval: null, turnId: null }));
    // Antigravity/ACP can send the 2484-character script in both title and command (dedup), or only in the title.
    const scriptBase = ["python3 - <<'PY'", ...Array.from({ length: 58 }, (_, i) => `print("fixture approval step ${i + 1}")`), "print('APPROVAL-SCRIPT-END')", "PY"].join("\n");
    const longScript = `${scriptBase}\n#${"x".repeat(2484 - scriptBase.length - 2)}`;
    assert.equal(longScript.length, 2484);
    for (const [category, command, optionId, optionLabel] of [
      ["dedup", longScript, "allow", "允许"], ["long-title", null, "deny", "拒绝"],
    ]) {
      await page((script, command, options, category) => window.fixture.update({
        runtime: "antigravity", model: "gemini-4-neon", status: "waiting_approval", turnId: `antigravity-${category}`,
        pendingApproval: {
          id: `antigravity-${category}`, sessionId: "project", kind: "command", title: `需要批准：${script}`,
          detail: `Fixture permission ${category}`, command, cwd: "/fixture", options, createdAt: "2026-12-04T08:00:00Z",
        },
      }), longScript, command, [{ id: "allow", label: "Allow", tone: "primary" }, { id: "deny", label: "Deny", tone: "danger" }], category);
      await shows(".approval-card", `Fixture permission ${category}`);
      const approval = await page(() => {
        const card = document.querySelector(".approval-card");
        const detail = card.querySelector(".todo-approval-detail");
        detail.scrollTop = detail.scrollHeight;
        const cardRect = card.getBoundingClientRect();
        const composerTop = document.querySelector(".composer-shell").getBoundingClientRect().top;
        return {
          text: detail.innerText,
          atBottom: detail.scrollHeight > detail.clientHeight && detail.scrollTop + detail.clientHeight >= detail.scrollHeight - 1,
          buttons: [...card.querySelectorAll(".approval-actions button")].map((button) => {
            const r = button.getBoundingClientRect();
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            return r.width > 0 && r.height > 0 && r.top >= cardRect.top - 1 && r.bottom <= Math.min(cardRect.bottom, composerTop) + 1 &&
              Boolean(hit && (hit === button || button.contains(hit)));
          }),
        };
      });
      assert.ok(approval.atBottom && approval.text.includes("python3 - <<'PY'") && approval.text.split("APPROVAL-SCRIPT-END").length === 2, `expected full ${category} script scrolled to bottom`);
      assert.ok(approval.buttons.length === 2 && approval.buttons.every(Boolean), `expected clickable ${category} approval buttons`);
      await click(".approval-actions button", optionLabel);
      await until((approvalId) => window.fixture.calls.some((call) => call.method === "session.approve" && call.params.approvalId === approvalId), `antigravity-${category}`);
      assert.deepEqual(await lastCall("session.approve"), { sessionId: "project", approvalId: `antigravity-${category}`, decision: optionId });
    }
    await page(() => window.fixture.update({ runtime: "codex", model: "fixture-model", status: "waiting_input", turnId: null, pendingApproval: null }));
    log("CONV-APPROVAL-DEDUP-LONG-TITLE");
    await fill(field, "Test instant stop button");
    await until(() => {
      const btn = document.querySelector(".composer-send-actions .send-button");
      return Boolean(btn && !btn.disabled);
    });
    await page(() => {
      window.fixture.hold["session.send"] = true;
      window.fixture.hold["session.interrupt"] = true;
      window.__sendStartAt = performance.now();
      document.querySelector(".composer-send-actions .send-button").click();
    });
    const stopElapsedMs = await page(() => new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error("Timed out waiting for instant .composer-stop")), 1000);
      function check() {
        const stopBtn = document.querySelector(".composer-stop");
        const sendBtn = document.querySelector(".composer-send-actions .send-button");
        const composer = document.querySelector('[data-composer-input="true"][aria-label="发送消息"]');
        if (stopBtn && !stopBtn.disabled && !sendBtn && composer?.getAttribute("data-placeholder") === "运行中：发消息将排到下一轮…") {
          clearTimeout(deadline);
          resolve(Math.round((performance.now() - window.__sendStartAt) * 10) / 10);
          return true;
        }
        return false;
      }
      if (check()) return;
      const observer = new MutationObserver(() => {
        if (check()) observer.disconnect();
      });
      observer.observe(document.body, { subtree: true, childList: true, attributes: true });
    }));
    assert.ok(stopElapsedMs < 250, `Expected instant stop button (< 250ms), got ${stopElapsedMs}ms`);
    await waitCall("session.send");
    // Verify .composer-stop, running placeholder, and optimistic bubble all show BEFORE session.send resolves.
    await shows(".transcript-rows", "Test instant stop button");
    assert.equal(await page(() => Boolean(document.querySelector(".composer-stop") && !document.querySelector(".composer-stop").disabled)), true);
    assert.equal(await page(() => Boolean(document.querySelector(".composer-send-actions .send-button"))), false);
    const interruptCountBefore = await count("session.interrupt");
    await click(".composer-stop");
    await waitCall("session.interrupt");
    assert.equal(await count("session.interrupt"), interruptCountBefore + 1);
    assert.equal(await page((selector) => document.querySelector(selector)?.getAttribute("data-placeholder"), field), "正在停止…");
    await fill(field, "Draft while stopping");
    await onlyComposerAction(".composer-stop:disabled");
    await fill(field, "");
    await release("session.interrupt");
    await release("session.send");
    await page(() => {
      window.fixture.event("user_message", {}, { text: "Test instant stop button" });
      window.fixture.event("turn_completed", { turnId: "opt-stop-turn" }, { status: "interrupted" });
      window.fixture.update({ status: "waiting_input", pendingApproval: null, turnId: null });
    });
    await onlyComposerAction('.send-button[data-action="message"]');

    // Verify failed session.send cleanly rolls back .composer-stop and restores draft.
    await fill(field, "Will fail rollback");
    await until(() => {
      const btn = document.querySelector(".composer-send-actions .send-button");
      return Boolean(btn && !btn.disabled);
    });
    await page(() => { window.fixture.fail["session.send"] = 1; });
    await click(".composer-send-actions .send-button");
    await shows(".composer-send-notice", "消息发送失败，请重试。");
    await value(field, "Will fail rollback");
    assert.equal(await page(() => Boolean(document.querySelector(".composer-stop"))), false);
    await click("nav button", "other");
    await shows(".transcript-rows", "Other prompt");
    assert.equal(await page(() => Boolean(document.querySelector(".composer-send-notice"))), false);
    await click("nav button", "project");
    await shows(".composer-send-notice", "消息发送失败，请重试。");
    await value(field, "Will fail rollback");
    await page(() => {
      window.fixture.fail["session.send"] = 1;
      window.fixture.hold["session.send"] = true;
    });
    await click(".composer-send-actions .send-button");
    await waitCall("session.send");
    await click("nav button", "other");
    await shows(".transcript-rows", "Other prompt");
    await release("session.send");
    assert.equal(await page(() => Boolean(document.querySelector(".composer-send-notice"))), false);
    await click("nav button", "project");
    await shows(".composer-send-notice", "消息发送失败，请重试。");
    await value(field, "Will fail rollback");
    await fill(field, "");
    process.stdout.write(`OPTIMISTIC_STOP_MS=${stopElapsedMs}\n`);
    log("CONV-OPTIMISTIC-STOP");

    await page(() => window.fixture.update({ status: "interrupted", nativeSessionId: "native-project" }));
    await onlyComposerAction(".composer-resume:enabled");
    await fill(field, "New draft after interruption");
    await onlyComposerAction('.send-button[data-action="message"]:enabled');
    await fill(field, "");
    await onlyComposerAction(".composer-resume:enabled");

    const sendsBeforeResume = await count("session.send");
    const resumesBeforeClick = await count("session.resume");
    await page(() => { window.fixture.fail["session.resume"] = 1; });
    await click(".composer-send-actions .composer-resume");
    await until((before) => window.fixture.calls.filter((call) => call.method === "session.resume").length > before,
      resumesBeforeClick);
    assert.equal(await count("session.resume"), resumesBeforeClick + 1);
    assert.deepEqual(await lastCall("session.resume"), { sessionId: "project" });
    assert.equal(await count("session.send"), sendsBeforeResume);

    await onlyComposerAction(".composer-resume:enabled");
    await page(() => { window.fixture.hold["session.resume"] = true; });
    await click(".composer-send-actions .composer-resume");
    await waitCall("session.resume");
    assert.equal(await count("session.resume"), resumesBeforeClick + 2);
    assert.deepEqual(await lastCall("session.resume"), { sessionId: "project" });
    await release("session.resume");
    const scheduledSeq = await page(() => {
      window.fixture.update({ status: "failed" });
      window.fixture.event("notice", {
        networkRecovery: { phase: "scheduled", attempt: 1, retryAt: new Date(Date.now() + 15000).toISOString() },
      });
      return window.fixture.lastSequence;
    });
    await shows(".composer-cancel-retry", "取消自动续跑");
    await click(".composer-cancel-retry");
    await until((seq) => window.fixture.calls.some((call) =>
      call.method === "session.interrupt" && call.params.expectedRetrySeq === seq), scheduledSeq);
    await page(() => window.fixture.event("notice", { networkRecovery: { phase: "cancelled" } }));
    await until(() => !document.querySelector(".composer-cancel-retry"));
    await page(() => window.fixture.update({ status: "waiting_input", nativeSessionId: null }));
    await onlyComposerAction('.send-button[data-action="message"]');
    assert.equal(await count("session.send"), sendsBeforeResume);
    log("CONV-INTERRUPTED-RESUME");

    await page(() => {
      window.fixture.update({ status: "failed", nativeSessionId: null });
      window.fixture.event("notice", { undeliveredQuestionAnswer: {
        actionId: "receipt", question: "选择哪个版本", answer: "71", error: "缺少运行时标识",
      } });
    });
    await shows(".composer-resume", "带未送达答复继续");
    await click(".composer-resume");
    await until((before) => window.fixture.calls.filter(c => c.method === "session.send").length > before,
      sendsBeforeResume);
    assert.equal((await lastCall("session.send")).text, "Continue from where you paused.");
    await page(() => {
      window.fixture.event("user_message", { questionAnswers: [{ actionId: "receipt" }] });
      window.fixture.update({ status: "waiting_input" });
    });
    await onlyComposerAction('.send-button[data-action="message"]');
    log("CONV-RETRY-UNDELIVERED");

    // CONV-RICH-LIST: Codex-style WYSIWYG ordered list indentation and 1./2. sublist renumbering
    await page((selector) => document.querySelector(selector)?.focus(), field);
    await page(() => { document.execCommand("insertText", false, "1. "); });
    await until(() => {
      const ol = document.querySelector(".todo-composer .ProseMirror ol");
      return Boolean(ol && ol.querySelector("li") && parseFloat(getComputedStyle(ol).paddingLeft) > 12);
    });
    await page(() => { document.execCommand("insertText", false, "first"); });
    await page((selector) => {
      document.querySelector(selector).dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true, cancelable: true }));
    }, field);
    await page(() => { document.execCommand("insertText", false, "second"); });
    await page((selector) => {
      document.querySelector(selector).dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true, cancelable: true }));
    }, field);
    await page(() => { document.execCommand("insertText", false, "third"); });
    await page((selector) => {
      document.querySelector(selector).dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true, cancelable: true }));
    }, field);
    await page((selector) => {
      document.querySelector(selector).dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
    }, field);
    await until(() => Boolean(document.querySelector(".todo-composer .ProseMirror ol ol > li")));
    await page(() => { document.execCommand("insertText", false, "sub one"); });
    await page((selector) => {
      document.querySelector(selector).dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true, cancelable: true }));
    }, field);
    await page(() => { document.execCommand("insertText", false, "sub two"); });
    await shows(field, "sub two");
    assert.equal(
      await page((selector) => document.querySelector(selector)?.getAttribute("data-markdown-value"), field),
      "1. first\n2. second\n3. third\n    1. sub one\n    2. sub two",
    );
    await page((selector) => {
      document.querySelector(selector).dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true, cancelable: true }));
    }, field);
    await page((selector) => {
      document.querySelector(selector).dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true }));
    }, field);
    await page(() => { document.execCommand("insertText", false, "fourth"); });
    await shows(field, "fourth");
    assert.equal(
      await page((selector) => document.querySelector(selector)?.getAttribute("data-markdown-value"), field),
      "1. first\n2. second\n3. third\n    1. sub one\n    2. sub two\n4. fourth",
    );
    await fill(field, "");
    await value(field, "");
    log("CONV-RICH-LIST");

    // CONV-ACP-STEER-PREF: Running ACP supports mid-turn immediate send + configurable Enter vs Cmd+Enter
    await page(() => {
      window.fixture.update({ runtime: "antigravity", status: "running", turnId: null, pendingApproval: null });
    });
    await until((selector) =>
      document.querySelector(selector)?.getAttribute("data-placeholder")?.includes("Enter 排队下一轮，⌘↵ 打断并立即发送"),
      field);
    await fill(field, "Queue on default Enter");
    const qBefore1 = await count("session.queueAdd");
    await page((selector) => {
      document.querySelector(selector).dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    }, field);
    await until((n) => window.fixture.calls.filter((c) => c.method === "session.queueAdd").length > n, qBefore1);
    assert.match((await lastCall("session.queueAdd")).text, /Queue on default Enter/);

    await fill(field, "Steer ACP with Cmd+Enter");
    const sBefore1 = await count("session.steer");
    await page((selector) => {
      document.querySelector(selector).dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true, cancelable: true }));
    }, field);
    await until((n) => window.fixture.calls.filter((c) => c.method === "session.steer").length > n, sBefore1);
    assert.equal((await lastCall("session.steer")).expectedTurnId, "acp-interrupt");
    await page(() => {
      window.fixture.event("user_message", {}, { text: "Steer ACP with Cmd+Enter" });
    });

    await page(() => {
      const raw = JSON.parse(localStorage.getItem("agenta.interface-preferences") || "{}");
      localStorage.setItem("agenta.interface-preferences", JSON.stringify({ ...raw, runningSendBehavior: "immediate" }));
      window.dispatchEvent(new StorageEvent("storage", { key: "agenta.interface-preferences" }));
    });
    await until((selector) =>
      document.querySelector(selector)?.getAttribute("data-placeholder")?.includes("Enter 打断并立即发送，⌘↵ 排队下一轮"),
      field);
    await fill(field, "Immediate ACP on Enter");
    const sBefore2 = await count("session.steer");
    await page((selector) => {
      document.querySelector(selector).dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    }, field);
    await until((n) => window.fixture.calls.filter((c) => c.method === "session.steer").length > n, sBefore2);
    await page(() => {
      window.fixture.event("user_message", {}, { text: "Immediate ACP on Enter" });
    });

    await fill(field, "Queue ACP on Cmd+Enter");
    const qBefore2 = await count("session.queueAdd");
    await page((selector) => {
      document.querySelector(selector).dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true, cancelable: true }));
    }, field);
    await until((n) => window.fixture.calls.filter((c) => c.method === "session.queueAdd").length > n, qBefore2);
    assert.match((await lastCall("session.queueAdd")).text, /Queue ACP on Cmd\+Enter/);

    await page(() => {
      localStorage.removeItem("agenta.interface-preferences");
      window.dispatchEvent(new StorageEvent("storage", { key: "agenta.interface-preferences" }));
      window.fixture.update({ runtime: "codex", status: "waiting_input", turnId: null, pendingApproval: null });
    });
    await value(field, "");
    log("CONV-ACP-STEER-PREF");

    const codexSteers = await count("session.steer");
    const recoveryQueues = await count("session.queueAdd");
    await page(() => window.fixture.update({ status: "starting", turnId: "previous-turn" }));
    await until((selector) => document.querySelector(selector)?.getAttribute("data-placeholder")?.includes("排到下一轮"), field);
    await fill(field, "Queue while Codex is restoring");
    await page((selector) => document.querySelector(selector).dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true, cancelable: true }),
    ), field);
    await until((n) => window.fixture.calls.filter((c) => c.method === "session.queueAdd").length === n + 1, recoveryQueues);
    assert.equal(await count("session.steer"), codexSteers);
    await value(field, "");

    const codexSteerError = "未收到立即发送的确认，请检查对话后再发送。";
    await page((message) => {
      window.fixture.update({ status: "running", turnId: "resumed-turn" });
      window.fixture.steerError = message;
    }, codexSteerError);
    await onlyComposerAction(".composer-stop:enabled");
    const stopRight = await page(() => document.querySelector(".composer-send-actions .composer-stop").getBoundingClientRect().right);
    await click("nav button", "Seed reference");
    await shows(".conversation-context-strip", "Other transcript");
    await onlyComposerAction('.send-button[data-action="queue"]:enabled');
    await click(".conversation-context-remove");
    await onlyComposerAction(".composer-stop:enabled");
    await fill(field, "Keep this Codex follow-up");
    await onlyComposerAction('.send-button[data-action="queue"]:enabled');
    const controlLayout = await page(() => {
      const surface = document.querySelector('[data-slot="composer-shell"]');
      const send = document.querySelector(".composer-send-actions .send-button");
      const originalWidth = surface.style.maxWidth;
      const right = send.getBoundingClientRect().right;
      surface.style.maxWidth = "376px";
      const sendBox = send.getBoundingClientRect();
      const shellBox = surface.getBoundingClientRect();
      const toolbar = send.closest(".todo-composer-toolbar");
      const toolbarHeight = toolbar.getBoundingClientRect().height;
      const narrow = sendBox.right <= shellBox.right
        && toolbarHeight <= 36
        && [...toolbar.querySelectorAll(".composer-action-small")].every((button) => !button.getClientRects().length);
      surface.style.maxWidth = originalWidth;
      return { right, narrow, toolbarHeight };
    });
    assert.ok(Math.abs(controlLayout.right - stopRight) < 1, "Send and Stop must share the same right edge");
    assert.equal(controlLayout.narrow, true, `The narrow toolbar should fit in one row, measured ${controlLayout.toolbarHeight}px`);
    await page(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Meta", metaKey: true })));
    await onlyComposerAction('.send-button[data-action="steer"][aria-label="追加到当前回合"]:enabled');
    await page(() => window.dispatchEvent(new KeyboardEvent("keyup", { key: "Meta" })));
    await onlyComposerAction('.send-button[data-action="queue"]:enabled');
    await fill(field, "");
    await onlyComposerAction(".composer-stop:enabled");
    await fill(field, "Keep this Codex follow-up");
    const sendsBeforeSteer = await count("session.send");
    await sendWithModifier();
    await shows(".composer-send-notice", "消息仍在输入框。");
    await click(".composer-send-notice button", "详情");
    await shows(".composer-send-notice pre", codexSteerError);
    await value(field, "Keep this Codex follow-up");
    assert.equal((await lastCall("session.steer")).expectedTurnId, "resumed-turn");
    assert.equal((await lastCall("session.steer")).queueIfUnavailable, true);
    assert.equal(await page((message) => [...document.querySelectorAll('[data-toast="error"]')].some((toast) =>
      toast.textContent.includes(message)), codexSteerError), false);
    assert.equal(await count("session.steer"), codexSteers + 1);
    assert.equal(await count("session.send"), sendsBeforeSteer);
    assert.equal(await count("session.queueAdd"), recoveryQueues + 1);

    await fill(field, "Preserve the expired Codex follow-up in the queue");
    await page(() => {
      window.fixture.steerQueue = {
        messages: [{ id: "expired-steer", text: "Preserve the expired Codex follow-up in the queue", attachmentNames: [] }],
        paused: false, sendingId: null, error: null,
      };
    });
    await sendWithModifier();
    await shows(".conversation-queue", "Preserve the expired Codex follow-up in the queue");
    await value(field, "");
    await fill(field, "Draft after the resumed turn");
    await page(() => window.fixture.event("turn_completed", { turn: { id: "resumed-turn" } }, { status: "completed" }));
    await page(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Meta", metaKey: true })));
    await exists('.composer-send-actions .send-button[data-action="queue"]');
    await page(() => window.dispatchEvent(new KeyboardEvent("keyup", { key: "Meta" })));
    assert.equal(await count("session.steer"), codexSteers + 2);
    assert.equal(await count("session.send"), sendsBeforeSteer);
    assert.equal(await count("session.queueAdd"), recoveryQueues + 1);
    await fill(field, "");
    await page(() => {
      window.fixture.update({ status: "waiting_input", turnId: null });
      window.fixture.updateQueue({ messages: [], paused: false, sendingId: null, error: null });
    });
    await until(() => !document.querySelector(".conversation-queue"));
    await until(() => !document.querySelector(".composer-send-notice"));

    await page(() => window.fixture.update({ status: "running", turnId: "late-steer" }));
    await fill(field, "Delivered before queue refresh");
    const queueReadsBefore = await count("session.queue");
    await page(() => {
      window.fixture.hold["session.steer"] = true;
      window.fixture.hold["session.queue"] = true;
      window.fixture.steerQueue = {
        messages: [{ id: "late-queue", text: "Delivered before queue refresh", attachmentNames: [] }],
        paused: false, sendingId: "late-queue", error: null,
      };
    });
    await sendWithModifier();
    await waitCall("session.steer");
    await waitCall("session.queue");
    await page(() => { window.fixture.queue = { messages: [], paused: false, sendingId: null, error: null }; });
    await release("session.steer");
    await until((previous) => window.fixture.calls.filter((call) => call.method === "session.queue").length >= previous + 2,
      queueReadsBefore);
    await release("session.queue");
    await until(() => !document.querySelector(".conversation-queue"));
    await value(field, "");
    await page(() => window.fixture.update({ status: "waiting_input", turnId: null }));
    log("CONV-CODEX-STEER-RACE");

    // Read the legacy failure from history, then reproduce the same error from both live sources.
    const restoreFailure = '无法恢复原 ACP 会话，消息尚未发送: session/load 失败: {"code":-32000,"message":"Authentication required"}';
    const loginMessage = "请登录 Antigravity 后重试。";
    const sendNotice = ".composer-send-notice";
    await page((message) => {
      window.fixture.update({ todoId: null, runtime: "antigravity", model: "gemini-4-neon", nativeSessionId: "agy-fixture" });
      window.fixture.event("error", null, { text: "运行时出错：" + message }, false);
    }, restoreFailure);
    await click("nav button", "other");
    await shows(".transcript-rows", "Other prompt");
    await click("nav button", "project");
    await shows(sendNotice, loginMessage);

    await fill(field, "?");
    await page((message) => {
      window.fixture.sendFailure = {
        message,
        event: { data: { phase: "before_send", reason: "authentication_required" }, text: "运行时出错：" + message },
      };
    }, restoreFailure);
    const authSendCount = await count("session.send");
    await click(".composer-send-actions .send-button");
    await until((count) => window.fixture.calls.filter(({ method }) => method === "session.send").length === count + 1, authSendCount);
    await value(field, "?");
    await shows(sendNotice, loginMessage);
    assert.deepEqual(await page((notice) => {
      const banner = document.querySelector(notice);
      const transcript = document.querySelector(".transcript-rows");
      return {
        count: document.querySelectorAll(notice).length,
        outsideEditor: !banner.closest(".todo-composer"),
        detailsCollapsed: banner.querySelector("pre").hidden,
        leakedError: transcript.innerText.includes("Authentication required") ||
          Boolean(document.querySelector(".composer-attachment-error")),
        authToast: [...document.querySelectorAll("[data-toast=error]")].some((toast) =>
          toast.innerText.includes("Authentication required")),
        unsentBubble: Boolean(transcript.querySelector(".is-optimistic")) ||
          [...transcript.querySelectorAll(".transcript-message")].some((message) => message.innerText.trim() === "?"),
      };
    }, sendNotice), {
      count: 1, outsideEditor: true, detailsCollapsed: true, leakedError: false, authToast: false, unsentBubble: false,
    });
    await click(`${sendNotice} button`, "详情");
    await shows(`${sendNotice} pre`, "Authentication required");
    await click("nav button", "other");
    await shows(".transcript-rows", "Other prompt");
    assert.equal(await page((notice) => Boolean(document.querySelector(notice)), sendNotice), false);
    await click("nav button", "project");
    await shows(sendNotice, loginMessage);
    await value(field, "?");
    assert.equal(await page((notice) => document.querySelector(`${notice} pre`).hidden, sendNotice), true);

    await page(() => { window.fixture.hold["session.send"] = true; });
    await click(".composer-send-actions .send-button");
    await waitCall("session.send");
    await shows(sendNotice, loginMessage);
    await release("session.send");
    await until((notice) => !document.querySelector(notice), sendNotice);
    await value(field, "");
    await page(() => {
      window.fixture.event("user_message", null, { text: "?" });
      window.fixture.event("turn_started", { turn: { id: "provider-turn" } });
      window.fixture.event("error", { turnId: "provider-turn", reason: "authentication_required" }, {
        text: "Authentication required during the running turn",
      });
      window.fixture.event("turn_completed", { turn: { id: "provider-turn" } }, { status: "failed" });
    });
    await shows(".transcript-rows", "Authentication required during the running turn");
    assert.equal(await page((notice) => Boolean(document.querySelector(notice)), sendNotice), false);
    await page(() => window.fixture.update({ todoId: "todo", runtime: "codex", model: "fixture-model", nativeSessionId: null }));
    log("CONV-ANTIGRAVITY-BEFORE-SEND");

    // CONV-ASYNC-SEND-FAIL: Async post-RPC failure never loses messages (auto-restores or offers retry/restore actions)
    await fill(field, "Lost on async auth fail");
    const sendAsyncBefore1 = await count("session.send");
    await click(".composer-send-actions .send-button");
    await until((n) => window.fixture.calls.filter((c) => c.method === "session.send").length > n, sendAsyncBefore1);
    await shows(".transcript-rows", "Lost on async auth fail");
    await page(() => {
      window.fixture.event("error", null, { text: "运行时出错：session/load 失败：Authentication required" });
      window.fixture.update({ status: "failed", turnId: null });
    });
    await value(field, "Lost on async auth fail");
    await shows(".transcript-rows", "运行时出错：session/load 失败：Authentication required");
    await until(() => !document.querySelector(".transcript-message.is-optimistic"));
    await fill(field, "");
    await value(field, "");
    await page(() => { window.fixture.update({ status: "waiting_input", turnId: null }); });

    await fill(field, "First message failing later");
    const sendAsyncBefore2 = await count("session.send");
    await click(".composer-send-actions .send-button");
    await until((n) => window.fixture.calls.filter((c) => c.method === "session.send").length > n, sendAsyncBefore2);
    await value(field, "");
    await fill(field, "Keep my new draft");
    await page(() => {
      window.fixture.event("error", null, { text: "运行时出错：Authentication required" });
      window.fixture.update({ status: "failed", turnId: null });
    });
    await shows(".transcript-message.is-optimistic.is-failed", "发送失败");
    await shows(".transcript-message.is-optimistic.is-failed .transcript-optimistic-error", "Authentication required");
    assert.equal(await page(() => Boolean(document.querySelector(".composer-stop"))), false);
    await value(field, "Keep my new draft");

    const retrySendBefore = await count("session.send");
    await click(".transcript-message.is-optimistic.is-failed .transcript-optimistic-btn", "重试");
    await until((n) => window.fixture.calls.filter((c) => c.method === "session.send").length > n, retrySendBefore);
    assert.match((await lastCall("session.send")).text, /First message failing later/);
    await value(field, "Keep my new draft");
    await page(() => {
      window.fixture.event("error", null, { text: "运行时出错：Authentication required" });
      window.fixture.update({ status: "failed", turnId: null });
    });
    await shows(".transcript-message.is-optimistic.is-failed", "发送失败");
    await click(".transcript-message.is-optimistic.is-failed .transcript-optimistic-btn", "放回输入框");
    await value(field, "First message failing later");
    await shows(".composer-stash-preview", "Keep my new draft");
    await page(() => { window.fixture.update({ status: "waiting_input", turnId: null }); });
    const retrySendBefore2 = await count("session.send");
    await click(".composer-send-actions .send-button");
    await until((n) => window.fixture.calls.filter((c) => c.method === "session.send").length > n, retrySendBefore2);
    await value(field, "");
    await fill(field, "A third draft");
    await page(() => {
      window.fixture.event("error", null, { text: "运行时出错：Authentication required" });
      window.fixture.update({ status: "failed", turnId: null });
    });
    await shows(".transcript-message.is-optimistic.is-failed", "发送失败");
    await click(".transcript-message.is-optimistic.is-failed .transcript-optimistic-btn", "放回输入框");
    await until(() => [...document.querySelectorAll("[data-toast]")].some((toast) => toast.innerText.includes("请先腾出草稿")));
    await value(field, "A third draft");
    await shows(".composer-stash-preview", "Keep my new draft");
    await shows(".transcript-message.is-optimistic.is-failed", "First message failing later");
    await click(".composer-stash-actions button", "清空");
    await until(() => !document.querySelector(".composer-stash-banner"));
    await click(".transcript-message.is-optimistic.is-failed .transcript-optimistic-btn", "放回输入框");
    await value(field, "First message failing later");
    await shows(".composer-stash-preview", "A third draft");
    await until(() => !document.querySelector(".transcript-message.is-optimistic"));
    await click(".composer-stash-actions button", "清空");
    await until(() => !document.querySelector(".composer-stash-banner"));
    await fill(field, "");
    await value(field, "");
    await page(() => {
      window.fixture.update({ status: "waiting_input", turnId: null, pendingApproval: null });
    });
    log("CONV-ASYNC-SEND-FAIL");

    await page(() => {
      for (const name of ["first.txt", "second.txt"]) {
        const dataTransfer = new DataTransfer();
        dataTransfer.items.add(new File([name], name));
        document.querySelector(".todo-composer").dispatchEvent(new DragEvent("drop", {
          bubbles: true, cancelable: true, dataTransfer,
        }));
      }
    });
    await until(() => Object.keys(window.fixture.inspections).length === 2);
    await page(() => window.fixture.inspections["second.txt"](null));
    await shows(".todo-composer", "second.txt");
    await page(() => window.fixture.inspections["first.txt"](null));
    await shows(".todo-composer", "first.txt");
    await shows(".todo-composer", "second.txt");
    log("CONV-17");

    await click("nav button", "other");
    await shows(".composer-shell--standalone > .todo-conversation-status", "会话已中断");
    await until(() => window.fixture.calls.some((call) =>
      call.method === "runtime.codexPermissionPresets" && call.params.sessionId === "other"));
    await until(() => !document.querySelector(".composer-footer-permission"));
    assert.equal(await page(() => Boolean(document.querySelector(".composer-footer-right .todo-conversation-status"))), false);
    log("COMPOSER-01");

    const approvalProbe = "runtime.codexPermissionPresets";
    const permissionChangesBeforeProbe = await count("session.configurePermissions");
    const permissionSnapshot = () => page(() => {
      const el = document.querySelector(".composer-footer-permission");
      return el ? { disabled: el.disabled, label: el.textContent.trim(), mode: el.getAttribute("data-mode") } : null;
    });
    const permissionLabels = ["按需审批", "自动接受编辑", "自动", "完全访问", "只读模式", "需审批", "不弹审批", "默认"];
    const expectApprovalWhileProbing = async (sessionId) => {
      await waitCall(approvalProbe);
      assert.equal((await lastCall(approvalProbe)).sessionId, sessionId);
      if (sessionId) {
        await shows('.composer-footer-permission[data-mode="on-request"]:disabled', "按需审批");
      } else {
        // A draft with no declared mode must not claim the runtime default
        // before the probe answers.
        await until(() => {
          const el = document.querySelector(".composer-footer-permission");
          return Boolean(el && el.disabled);
        });
        const probing = await permissionSnapshot();
        assert.ok(probing, "Empty draft shows the permission control while probing");
        assert.equal(permissionLabels.includes(probing.label), false,
          `Empty draft must not claim a permission while probing (got ${probing.label})`);
      }
      assert.equal(await count("session.configurePermissions"), permissionChangesBeforeProbe);
      await release(approvalProbe);
      if (sessionId) {
        // The legacy on-request policy stays truthful instead of being guessed
        // as auto-accept-edits once native presets resolve.
        await shows(".composer-footer-permission:not(:disabled)", "按需审批");
      } else {
        await until(() => {
          const el = document.querySelector(".composer-footer-permission");
          return Boolean(el && !el.disabled);
        });
      }
    };
    await page((probe) => {
      window.fixture.update({ runtime: "antigravity", model: "gemini-4-neon", status: "waiting_input", codexOptions: null });
      window.fixture.hold[probe] = true;
    }, approvalProbe);
    await click("nav button", "project");
    await shows(".composer-model-trigger", "Gemini 4 Neon");
    await click(".composer-model-trigger");
    await click('.composer-model-picker [role="tab"][aria-label="Codex"]');
    await click(".picker-model-row [role=option] .picker-model-name", "Fixture model");
    await shows(".composer-model-trigger", "Fixture model");
    await expectApprovalWhileProbing("project");

    await page((probe) => { window.fixture.hold[probe] = true; }, approvalProbe);
    await click("nav button", "draft");
    await expectApprovalWhileProbing(undefined);
    log("COMPOSER-CODEX-APPROVAL-PROBE");

    await click("nav button", "project");
    await shows(".composer-footer-permission", "按需审批");
    const probesBeforeTurn = await count(approvalProbe);
    const configureCount = () => count("session.configurePermissions");
    const restartCount = () => count("session.restartWithPermissions");
    const waitRestart = (total) => until((total) => window.fixture.calls
      .filter((call) => call.method === "session.restartWithPermissions").length >= total, total);
    const showsErrorToast = (text) => until((text) => [...document.querySelectorAll('[data-toast="error"]')]
      .some((toast) => toast.textContent?.includes(text)), text);
    const permissionTurn = (turnId, preset, extra = {}) => page((turnId, preset, extra) => {
      window.fixture.event("turn_started", { turn: { id: turnId }, activePermissionPreset: preset });
      window.fixture.update({
        status: "running", turnId, nativeSessionId: "native-permission", pendingApproval: null,
        codexOptions: { permissionMode: preset === "full-access" ? "never" : "on-request", permissionPreset: preset },
        ...extra,
      });
    }, turnId, preset, extra);

    await permissionTurn("permission-turn", "auto-accept-edits");
    await shows('.composer-footer-permission[data-mode="auto-accept-edits"]:enabled', "自动接受编辑");
    assert.equal(await page(() => document.querySelector(".composer-footer-permission")?.textContent?.trim()),
      "自动接受编辑", "Running turn shows a single permission label");
    assert.equal(await page(() => Boolean(document.querySelector(
      "[data-permission-next], [data-permission-turn-state], [data-permission-restart]"))), false);
    await click(".composer-footer-permission");
    await shows("[data-composer-permissions]", "切换权限会中断当前工具并自动继续。");
    assert.equal(await page(() => {
      const menu = document.querySelector("[data-composer-permissions]");
      return Boolean(menu) && !menu.innerText.includes("下轮") && !menu.innerText.includes("停止本轮") &&
        !menu.querySelector("[data-permission-next], [data-permission-turn-state], [data-permission-restart]");
    }), true);
    const beforeSingle = {
      configure: await configureCount(), restart: await restartCount(),
      send: await count("session.send"), approve: await count("session.approve"), steer: await count("session.steer"),
    };
    await page(() => {
      window.fixture.hold["session.configurePermissions"] = true;
      window.fixture.hold["session.restartWithPermissions"] = true;
    });
    await click('[data-composer-permissions] [role="menuitemradio"][aria-label="完全访问"]');
    await waitCall("session.configurePermissions");
    assert.equal((await lastCall("session.configurePermissions")).mode, "full-access");
    assert.equal(await restartCount(), beforeSingle.restart);
    assert.equal(await page(() => document.querySelector(".composer-footer-permission")?.disabled), true,
      "Footer stays locked while saving permissions");
    await page(() => document.querySelector(".composer-footer-permission")?.click());
    await delay(40);
    assert.equal(await configureCount(), beforeSingle.configure + 1);
    assert.equal(await restartCount(), beforeSingle.restart);
    await release("session.configurePermissions");
    await waitCall("session.restartWithPermissions");
    assert.deepEqual(await lastCall("session.restartWithPermissions"), {
      sessionId: "project", expectedTurnId: "permission-turn", mode: "full-access",
    });
    assert.equal(await page(() => document.querySelector(".composer-footer-permission")?.disabled), true,
      "Footer stays locked through automatic continuation");
    await page(() => document.querySelector(".composer-footer-permission")?.click());
    await delay(40);
    assert.equal(await configureCount(), beforeSingle.configure + 1);
    assert.equal(await restartCount(), beforeSingle.restart + 1);
    await release("session.restartWithPermissions");
    await until(() => Boolean(document.querySelector('.composer-footer-permission[data-mode="auto-accept-edits"]:enabled')));
    assert.equal(await count("session.send"), beforeSingle.send);
    assert.equal(await count("session.approve"), beforeSingle.approve);
    assert.equal(await count("session.steer"), beforeSingle.steer);
    assert.equal(await count(approvalProbe), probesBeforeTurn, "Running should keep the discovered permission choices");
    await permissionTurn("permission-turn-2", "full-access");
    await shows('.composer-footer-permission[data-mode="full-access"]:enabled', "完全访问");

    const sameBefore = { configure: await configureCount(), restart: await restartCount() };
    await click(".composer-footer-permission");
    await click('[data-composer-permissions] [role="menuitemradio"][aria-label="完全访问"]');
    await until(() => !document.querySelector("[data-composer-permissions]"));
    await delay(50);
    assert.equal(await configureCount(), sameBefore.configure, "Selecting the current preset does not save");
    assert.equal(await restartCount(), sameBefore.restart, "Selecting the current preset does not restart");

    const pickerBefore = { configure: await configureCount(), restart: await restartCount() };
    await click(".composer-model-trigger");
    await until(() => Boolean(document.querySelector(".composer-model-picker:popover-open")));
    await click(".composer-model-picker [data-composer-permissions-trigger]:enabled");
    await shows("[data-composer-permissions]", "切换权限会中断当前工具并自动继续。");
    await click('[data-composer-permissions] [role="menuitemradio"][aria-label="自动接受编辑"]');
    await until((n) => window.fixture.calls.filter((call) => call.method === "session.configurePermissions").length >= n,
      pickerBefore.configure + 1);
    await waitRestart(pickerBefore.restart + 1);
    assert.deepEqual(await lastCall("session.restartWithPermissions"), {
      sessionId: "project", expectedTurnId: "permission-turn-2", mode: "auto-accept-edits",
    });
    await until(() => Boolean(document.querySelector(
      '.composer-model-picker [data-composer-permissions-trigger][data-mode="full-access"]:enabled')));
    assert.equal(await page(() => document.querySelector(
      ".composer-model-picker [data-composer-permissions-trigger]")?.textContent?.includes("下轮")), false);
    await page(() => {
      const picker = document.querySelector(".composer-model-picker");
      if (picker) picker.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    await until(() => !document.querySelector(".composer-model-picker"));
    await permissionTurn("permission-turn-3", "auto-accept-edits");
    await shows('.composer-footer-permission[data-mode="auto-accept-edits"]:enabled', "自动接受编辑");

    const slashBefore = { configure: await configureCount(), restart: await restartCount() };
    await page((selector) => document.querySelector(selector)?.focus(), field);
    await fill(field, "/permissions");
    await page(() => document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Enter", bubbles: true, cancelable: true,
    })));
    await shows(".composer-palette:popover-open", "完全访问");
    assert.equal(await page(() => Boolean(document.querySelector(
      ".composer-palette:popover-open .composer-palette__note")?.textContent?.includes("切换权限会中断当前工具并自动继续。"))), true);
    await until(() => {
      const option = [...document.querySelectorAll(".composer-palette:popover-open [role=option]")]
        .find((entry) => entry.textContent.includes("完全访问"));
      if (!option) return false;
      option.click();
      return true;
    });
    await until((n) => window.fixture.calls.filter((call) => call.method === "session.configurePermissions").length >= n,
      slashBefore.configure + 1);
    await waitRestart(slashBefore.restart + 1);
    assert.deepEqual(await lastCall("session.restartWithPermissions"), {
      sessionId: "project", expectedTurnId: "permission-turn-3", mode: "full-access",
    });
    await shows('.composer-footer-permission[data-mode="auto-accept-edits"]:enabled', "自动接受编辑");
    await value(field, "");
    await permissionTurn("permission-turn-4", "full-access");
    await shows('.composer-footer-permission[data-mode="full-access"]:enabled', "完全访问");

    await page(() => { window.fixture.fail["session.configurePermissions"] = 1; });
    const failBefore = {
      configure: await configureCount(), restart: await restartCount(),
    };
    await click(".composer-footer-permission");
    await click('[data-composer-permissions] [role="menuitemradio"][aria-label="自动接受编辑"]');
    await until((n) => window.fixture.calls.filter((call) => call.method === "session.configurePermissions").length >= n,
      failBefore.configure + 1);
    await showsErrorToast("Fixture request failed");
    assert.equal(await restartCount(), failBefore.restart);
    await shows('.composer-footer-permission[data-mode="full-access"]:enabled', "完全访问");

    const retryBefore = {
      configure: await configureCount(), restart: await restartCount(),
    };
    await page(() => { window.fixture.fail["session.restartWithPermissions"] = 1; });
    await click(".composer-footer-permission");
    await click('[data-composer-permissions] [role="menuitemradio"][aria-label="自动接受编辑"]');
    await waitRestart(retryBefore.restart + 1);
    await showsErrorToast("Fixture request failed");
    await shows('.composer-footer-permission[data-mode="full-access"]:enabled', "完全访问");
    assert.equal(await page(() => document.querySelector(".composer-footer-permission")?.textContent?.trim()), "完全访问");
    await click("nav button", "draft");
    await until(() => document.activeElement?.matches('.todo-composer [data-composer-input="true"]'));
    await click("nav button", "project");
    await shows('.composer-footer-permission[data-mode="full-access"]:enabled', "完全访问");
    await click(".composer-footer-permission");
    await click('[data-composer-permissions] [role="menuitemradio"][aria-label="自动接受编辑"]');
    await until((n) => window.fixture.calls.filter((call) => call.method === "session.configurePermissions").length >= n,
      retryBefore.configure + 2);
    await waitRestart(retryBefore.restart + 2);
    assert.deepEqual(await lastCall("session.restartWithPermissions"), {
      sessionId: "project", expectedTurnId: "permission-turn-4", mode: "auto-accept-edits",
    });
    await shows('.composer-footer-permission[data-mode="full-access"]:enabled', "完全访问");

    await permissionTurn("divergent-turn", "ask-for-approval", {
      codexOptions: { permissionMode: "never", permissionPreset: "full-access" },
    });
    await shows('.composer-footer-permission[data-mode="ask-for-approval"]:enabled', "需审批");
    assert.equal(await page(() => document.querySelector(".composer-footer-permission")?.textContent?.trim()), "需审批");
    await click("nav button", "draft");
    await until(() => document.activeElement?.matches('.todo-composer [data-composer-input="true"]'));
    await click("nav button", "project");
    await shows('.composer-footer-permission[data-mode="ask-for-approval"]:enabled', "需审批");
    assert.equal(await page(() => document.querySelector(".composer-footer-permission")?.textContent?.trim()), "需审批");
    const divergentBefore = { configure: await configureCount(), restart: await restartCount() };
    await click(".composer-footer-permission");
    await shows("[data-composer-permissions]", "切换权限会中断当前工具并自动继续。");
    await click('[data-composer-permissions] [role="menuitemradio"][aria-label="完全访问"]');
    await until((n) => window.fixture.calls.filter((call) => call.method === "session.configurePermissions").length >= n,
      divergentBefore.configure + 1);
    await waitRestart(divergentBefore.restart + 1);
    assert.deepEqual(await lastCall("session.restartWithPermissions"), {
      sessionId: "project", expectedTurnId: "divergent-turn", mode: "full-access",
    });

    await permissionTurn("default-turn", null, {
      codexOptions: { permissionMode: "never", permissionPreset: "full-access" },
    });
    await shows('.composer-footer-permission[data-mode="default"]:enabled', "默认");
    assert.equal(await page(() => document.querySelector(".composer-footer-permission")?.textContent?.trim()), "默认");
    await click(".composer-footer-permission");
    await shows("[data-composer-permissions]", "切换权限会中断当前工具并自动继续。");
    assert.equal(await page(() => document.querySelector("[data-permission-preview]")?.textContent?.trim()), "默认");
    assert.equal(await page(() => document.querySelector("[data-permission-preview]")?.textContent?.includes("需审批")), false);
    const defaultBefore = { configure: await configureCount(), restart: await restartCount() };
    await click('[data-composer-permissions] [role="menuitemradio"][aria-label="完全访问"]');
    await until((n) => window.fixture.calls.filter((call) => call.method === "session.configurePermissions").length >= n,
      defaultBefore.configure + 1);
    await waitRestart(defaultBefore.restart + 1);
    assert.deepEqual(await lastCall("session.restartWithPermissions"), {
      sessionId: "project", expectedTurnId: "default-turn", mode: "full-access",
    });

    await page(() => {
      window.fixture.event("turn_started", { turn: { id: "unknown-turn" } });
      window.fixture.update({
        status: "running", turnId: "unknown-turn", nativeSessionId: "native-permission", pendingApproval: null,
        codexOptions: { permissionMode: "never", permissionPreset: "full-access" },
      });
    });
    await shows('.composer-footer-permission[data-mode="full-access"]:enabled', "完全访问");
    const unknownBefore = { configure: await configureCount(), restart: await restartCount() };
    await click(".composer-footer-permission");
    await click('[data-composer-permissions] [role="menuitemradio"][aria-label="完全访问"]');
    await delay(50);
    assert.equal(await configureCount(), unknownBefore.configure);
    assert.equal(await restartCount(), unknownBefore.restart);

    for (const [turnId, kind] of [["approval-command-turn", "command"], ["approval-file-turn", "file_change"]]) {
      await page((turnId, kind) => {
        window.fixture.event("turn_started", { turn: { id: turnId }, activePermissionPreset: "auto-accept-edits" });
        window.fixture.update({
          status: "waiting_approval", turnId, nativeSessionId: "native-permission",
          pendingApproval: {
            id: "pending-" + kind, sessionId: "project", kind,
            title: kind === "command" ? "需要批准：执行命令" : "需要批准：修改文件",
            detail: "Fixture permission", command: kind === "command" ? "echo fixture" : null, cwd: "/fixture",
            options: [{ id: "accept", label: "允许", tone: "primary" }, { id: "decline", label: "拒绝", tone: "danger" }],
            createdAt: "2026-12-04T08:00:00Z",
          },
          codexOptions: { permissionMode: "on-request", permissionPreset: "auto-accept-edits" },
        });
      }, turnId, kind);
      await shows('.composer-footer-permission[data-mode="auto-accept-edits"]:enabled', "自动接受编辑");
      const approvalBefore = {
        configure: await configureCount(), restart: await restartCount(), approve: await count("session.approve"),
      };
      await click(".composer-footer-permission");
      await shows("[data-composer-permissions]", "切换权限会中断当前工具并自动继续。");
      await click('[data-composer-permissions] [role="menuitemradio"][aria-label="完全访问"]');
      await until((n) => window.fixture.calls.filter((call) => call.method === "session.configurePermissions").length >= n,
        approvalBefore.configure + 1);
      await waitRestart(approvalBefore.restart + 1);
      assert.deepEqual(await lastCall("session.restartWithPermissions"), {
        sessionId: "project", expectedTurnId: turnId, mode: "full-access",
      });
      assert.equal(await count("session.approve"), approvalBefore.approve);
    }

    await page(() => {
      window.fixture.event("turn_started", { turn: { id: "question-turn" }, activePermissionPreset: "auto-accept-edits" });
      window.fixture.event("question_requested", {
        requestId: "permission-question", turnId: "question-turn", blocking: true,
        questions: [{ id: "q", header: "Confirm", question: "Which input?", allowCustom: true, options: [{ label: "Default" }] }],
      });
      window.fixture.update({
        status: "running", turnId: "question-turn", nativeSessionId: "native-permission", pendingApproval: null,
        codexOptions: { permissionMode: "on-request", permissionPreset: "auto-accept-edits" },
      });
    });
    await shows(".conversation-interaction", "Which input?");
    await shows('.composer-footer-permission[data-mode="auto-accept-edits"]:disabled', "自动接受编辑");
    const questionBefore = { configure: await configureCount(), restart: await restartCount() };
    await page(() => document.querySelector(".composer-footer-permission")?.click());
    await delay(50);
    assert.equal(await page(() => Boolean(document.querySelector("[data-composer-permissions]"))), false);
    assert.equal(await configureCount(), questionBefore.configure);
    assert.equal(await restartCount(), questionBefore.restart);
    await page(() => window.fixture.event("question_resolved", { requestId: "permission-question" }));
    await shows('.composer-footer-permission[data-mode="auto-accept-edits"]:enabled', "自动接受编辑");

    await page(() => {
      window.fixture.event("turn_started", { turn: { id: "mcp-turn" }, activePermissionPreset: "auto-accept-edits" });
      window.fixture.update({
        status: "waiting_approval", turnId: "mcp-turn", nativeSessionId: "native-permission",
        pendingApproval: {
          id: "mcp-form", sessionId: "project", kind: "elicitation", title: "请求填写表单", detail: "Allow calendar access?",
          command: null, cwd: null,
          options: [{ id: "accept", label: "提交并允许", tone: "primary" }, { id: "decline", label: "拒绝", tone: "danger" }],
          elicitation: { mode: "form", serverName: "calendar", rawMode: "form", url: null, fields: [], unsupportedReason: null },
          createdAt: "2026-12-04T08:00:00Z",
        },
        codexOptions: { permissionMode: "on-request", permissionPreset: "auto-accept-edits" },
      });
    });
    await shows(".approval-card [data-approval-source]", "MCP · calendar");
    await shows('.composer-footer-permission[data-mode="auto-accept-edits"]:disabled', "自动接受编辑");
    const mcpBefore = { configure: await configureCount(), restart: await restartCount() };
    await page(() => document.querySelector(".composer-footer-permission")?.click());
    await delay(50);
    assert.equal(await page(() => Boolean(document.querySelector("[data-composer-permissions]"))), false);
    assert.equal(await configureCount(), mcpBefore.configure);
    assert.equal(await restartCount(), mcpBefore.restart);

    // Codex extra-permission requests keep their native decisions and show the requested scope.
    await page(() => window.fixture.update({
      status: "waiting_approval", turnId: "extra-permission-turn", nativeSessionId: "native-permission",
      pendingApproval: {
        id: "extra-permission", sessionId: "project", kind: "other", title: "需要批准：扩展权限",
        detail: "读取 /fixture/secret.txt；联网", command: null, cwd: "/fixture/cwd-not-an-authorization-scope",
        options: [
          { id: "accept", label: "本轮允许这些权限", tone: "primary" },
          { id: "acceptForSession", label: "本会话允许这些权限", tone: "default" },
          { id: "decline", label: "拒绝", tone: "danger" },
        ],
        createdAt: "2026-12-04T08:00:00Z",
      },
      codexOptions: { permissionMode: "on-request", permissionPreset: "auto-accept-edits" },
    }));
    await shows(".approval-card [data-approval-source]", "Codex · 确认操作");
    await shows(".approval-card .todo-approval-detail", "读取 /fixture/secret.txt");
    await shows(".approval-card .todo-approval-detail", "联网");
    assert.equal(await page(() => document.querySelector(".approval-card")?.innerText.includes("/fixture/cwd-not-an-authorization-scope")), false,
      "the approval card must not present cwd as part of the requested scope");
    assert.equal(await page(() => document.querySelector(".approval-card")?.innerText.includes("工作目录")), false);
    assert.equal(await page(() => document.querySelector(".approval-card h3")?.textContent?.trim()), "扩展权限");
    assert.equal(await page(() => document.querySelector(".approval-card h3")?.textContent?.includes("需要批准")), false);
    await shows(".approval-actions", "本轮允许这些权限");
    await shows(".approval-actions", "本会话允许这些权限");
    await shows(".approval-actions", "拒绝");
    const extraApprovalBefore = await count("session.approve");
    assert.equal(await count("session.approve"), extraApprovalBefore, "the approval card must not decide on its own");
    await click(".approval-actions button", "本会话允许这些权限");
    await until((n) => window.fixture.calls.filter((call) => call.method === "session.approve").length > n, extraApprovalBefore);
    assert.deepEqual(await lastCall("session.approve"), {
      sessionId: "project", approvalId: "extra-permission", decision: "acceptForSession",
    });
    log("CONV-CODEX-EXTRA-PERMISSION");

    await page(() => window.fixture.update({
      status: "waiting_input", turnId: null, pendingApproval: null, codexOptions: null,
    }));
    await click("nav button", "draft");
    log("COMPOSER-CODEX-PERMISSION-INSTANT");

    const press = (key) => page((key) => document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", {
      key, bubbles: true, cancelable: true,
    })), key);
    const promptWidth = () => page(() => {
      const field = document.querySelector(".todo-composer").getBoundingClientRect();
      const list = document.querySelector(".composer-palette:popover-open")?.getBoundingClientRect();
      return Boolean(list && Math.abs(field.width - list.width) < 2 && Math.abs(field.left - list.left) < 2);
    });
    await until(() => document.activeElement?.matches('.todo-composer [data-composer-input="true"]'));
    assert.equal(await page(() => document.querySelectorAll(".composer-agent-trigger").length), 1);
    assert.equal(await page(() => Boolean(document.querySelector('button[aria-label="对话操作"]'))), false);
    assert.equal(await page(() => Boolean(document.querySelector(".composer-footer-left .standalone-directory"))), true);
    await fill(field, "Keep the narrow draft");
    await page(() => { document.querySelector('[data-slot="composer-shell"]').style.maxWidth = "376px"; });
    assert.equal(await page(() => Boolean(document.querySelector('button[aria-label="更多输入操作"]'))), false);
    assert.equal(await page(() => Boolean(document.querySelector('button[aria-label="Markdown 预览"]'))), false);
    assert.equal(await page(() => Boolean(document.querySelector('button[aria-label="暂存草稿"]'))), false);
    await value(field, "Keep the narrow draft");
    await page(() => { document.querySelector('[data-slot="composer-shell"]').style.maxWidth = ""; });
    await fill(field, "");
    const chooseDirectory = (directory) => page((directory) => {
      const select = document.querySelector(".standalone-directory");
      select.value = directory;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    }, directory);
    await until(() => Boolean(document.querySelector(".composer-footer-permission")));
    assert.equal(await page(() => {
      const directory = document.querySelector(".standalone-directory").getBoundingClientRect();
      const permission = document.querySelector(".composer-footer-permission").getBoundingClientRect();
      return Math.abs(directory.top + directory.height / 2 - permission.top - permission.height / 2) < 0.5 &&
        permission.left >= directory.right;
    }), true, "Directory and approval policy share the same footer row");
    await chooseDirectory("");
    await until(() => window.fixture.calls.some(({ method, params }) =>
      method === "runtime.codexPermissionPresets" && params.temporaryWorkspace === true && !params.workspaceId));
    await chooseDirectory("repo");
    await fill(field, "/");
    await shows(".composer-palette:popover-open", "/model");
    assert.equal(await promptWidth(), true);
    await fill(field, "/model");
    await press("Enter");
    await until(() => document.activeElement?.matches(".composer-model-picker input"));
    await click('.composer-model-picker [role="tab"][aria-label="Codex"]');
    await click(".picker-model-row [role=option] .picker-model-name", "Extra model");
    await shows(".composer-model-trigger", "Extra model");
    assert.equal(await page(() => Boolean(document.querySelector(".composer-model-picker:popover-open"))), true);
    await shows("[data-model-picker-effort]", "Extra model");
    await until(() => document.activeElement?.matches('[data-model-picker-effort] [role="radio"]'));
    await click('[data-model-picker-effort] [role="radio"]');
    assert.equal(await page(() => Boolean(document.querySelector(".composer-model-picker:popover-open"))), true);
    await press("Escape");
    await until(() => !document.querySelector(".composer-model-picker:popover-open"));
    await value(field, "");
    await until(() => document.activeElement?.matches('.todo-composer [data-composer-input="true"]'));
    await page(() => { window.fixture.fail["runtime.conversationSkills"] = 1; });
    await fill(field, "Use $fix");
    await shows(".composer-palette:popover-open", "重新加载技能");
    await click(".composer-palette:popover-open [role=option]");
    await value(field, "Use $fix");
    await shows(".composer-palette:popover-open", "$fixture-skill");
    assert.equal(await promptWidth(), true);
    await press("Enter");
    await value(field, "Use $fixture-skill ");
    await shows(field + " .conversation-skill-token", "$fixture-skill");
    await fill(field, "再试一下，优化 $maas");
    await shows(".composer-palette:popover-open", "$maas-mixinfer-diagnosis");
    await press("Enter");
    await value(field, "再试一下，优化 $maas-mixinfer-diagnosis ");
    await page(() => document.execCommand("insertText", false, "这个技能里面查日志的体验"));
    await value(field, "再试一下，优化 $maas-mixinfer-diagnosis 这个技能里面查日志的体验");
    await until(() => !document.querySelector(".composer-palette:popover-open"));
    await shows(field + " .conversation-skill-token", "$maas-mixinfer-diagnosis");
    const sendsBeforeSkill = await count("session.create");
    const skillDialog = ".conversation-skill-dialog";
    const dismissSkill = async () => {
      await press("Escape");
      await until(() => !document.querySelector(".conversation-skill-dialog"));
    };
    const skillPoint = await page((selector) => {
      const rect = document.querySelector(selector).getBoundingClientRect();
      return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
    }, field + " .conversation-skill-token");
    for (const type of ["mouseDown", "mouseUp"]) {
      win.webContents.sendInputEvent({ type, ...skillPoint, button: "left", clickCount: 1 });
    }
    await shows(skillDialog + " h2", "maas-mixinfer-diagnosis");
    await shows(skillDialog + " .md h1", "日志诊断");
    const detailParams = await lastCall("runtime.conversationSkill");
    assert.equal(detailParams.workspaceId, "repo");
    assert.equal(detailParams.name, "maas-mixinfer-diagnosis");
    assert.equal(detailParams.sessionId, undefined);
    assert.equal("path" in detailParams, false);
    await click(skillDialog + " button", "源文件");
    await shows(skillDialog + " pre", "---\nname: maas-mixinfer-diagnosis");
    await click(skillDialog + ' button[aria-label="复制路径"]');
    assert.equal(await page(() => window.fixture.clipboard), "/skills/maas-mixinfer-diagnosis/SKILL.md");
    await click(skillDialog + ' button[aria-label="在 Finder 中显示"]');
    assert.deepEqual(await page(() => window.fixture.opens.at(-1)), { path: "/skills/maas-mixinfer-diagnosis/SKILL.md", action: "reveal" });
    await click(skillDialog + " button", "打开 SKILL.md");
    assert.deepEqual(await page(() => window.fixture.opens.at(-1)), { path: "/skills/maas-mixinfer-diagnosis/SKILL.md", action: "default" });
    await dismissSkill();
    await until(() => document.activeElement?.matches('[data-composer-input="true"]'));
    await page(() => document.execCommand("insertText", false, "。"));
    await value(field, "再试一下，优化 $maas-mixinfer-diagnosis 这个技能里面查日志的体验。");
    await fill(field, "/maas-mix");
    await shows(".composer-palette:popover-open", "$maas-mixinfer-diagnosis");
    await page(() => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Enter", altKey: true, bubbles: true, cancelable: true,
    })));
    await shows(skillDialog + " h2", "maas-mixinfer-diagnosis");
    await dismissSkill();
    await shows(".composer-palette:popover-open", "$maas-mixinfer-diagnosis");
    await value(field, "/maas-mix");
    await press("Tab");
    await value(field, "$maas-mixinfer-diagnosis ");
    assert.equal(await count("session.create"), sendsBeforeSkill);
    await fill(field, "@draftfile");
    await shows(".composer-palette:popover-open", "draftfile.md");
    await press("Enter");
    await click(".conversation-context-source[data-tooltip='notes/draftfile.md']");
    assert.deepEqual(await page(() => window.fixture.opens.at(-1)), { workspaceId: "repo", path: "notes/draftfile.md" });
    await click(".conversation-context-remove");
    log("COMPOSER-SKILL-INSPECT");
    await fill(field, "Use $fixture-skill ");
    log("COMPOSER-02");

    await page(() => {
      const fileInput = document.querySelector('.todo-composer input[type="file"]');
      const data = new DataTransfer();
      data.items.add(new File(["draft attachment"], "draft.txt", { type: "text/plain" }));
      fileInput.files = data.files;
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await shows(".composer-attachments", "draft.txt");
    await click(".composer-agent-trigger");
    await until(() => {
      const button = [...document.querySelectorAll(".composer-agent-picker [role=option]")]
        .find((entry) => entry.textContent.includes("Second agent"));
      if (!button) return false;
      button.click();
      return true;
    });
    await shows(".composer-model-trigger", "Alternative model");
    await value(field, "Use $fixture-skill ");
    await shows(".composer-attachments", "draft.txt");
    await until(() => document.activeElement?.matches('.todo-composer [data-composer-input="true"]'));
    await click(".composer-attachments button[aria-label]");
    log("COMPOSER-03");

    await page(async () => {
      const fileInput = document.querySelector('.todo-composer input[type="file"]');
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      const image = await new Promise((resolve) => canvas.toBlob(resolve));
      const data = new DataTransfer();
      data.items.add(new File([image], "draft.png", { type: "image/png" }));
      fileInput.files = data.files;
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click(".composer-attachment-thumb");
    await until(() => document.activeElement?.matches(".composer-image-lightbox button"));
    assert.notEqual(await page(() => getComputedStyle(document.querySelector(".composer-image-lightbox")).backgroundColor),
      "rgba(0, 0, 0, 0)");
    await press("Escape");
    await until(() => !document.querySelector(".composer-image-lightbox"));
    await click(".composer-attachment-remove");

    await click(".composer-agent-trigger");
    assert.equal(await page(() => document.body.innerText.includes("Outside agent")), false);
    await until(() => {
      const button = [...document.querySelectorAll(".composer-agent-picker [role=option]")]
        .find((entry) => entry.textContent.includes("Team agent"));
      if (!button) return false;
      button.click();
      return true;
    });
    assert.equal(await page(() => Boolean(document.querySelector(".composer-plan-pill"))), false);
    await click(".composer-model-trigger");
    await until(() => Boolean(document.querySelector(".composer-model-picker:popover-open")));
    assert.equal(await page(() => Boolean(document.querySelector(".composer-model-picker")?.innerText.includes("计划模式"))), false);
    assert.equal(await page(() => Boolean(document.querySelector("[data-composer-effort-glyph]"))), false);
    await page(() => {
      window.fixture.acpModeChoices = [
        { value: "default", name: "Default", description: "Ask before edits and commands, per your permission settings." },
        { value: "accept-edits", name: "Accept edits", description: "Approve file edits in the workspace without asking." },
        { value: "auto", name: "Auto", description: "Approve edits and safe commands; ask before irreversible actions." },
      ];
    });
    await click('.composer-model-picker [role="tab"][aria-label="Antigravity"]');
    await click(".picker-model-row [role=option] .picker-model-name", "Gemini 4 Neon");
    await shows("[data-model-picker-effort]", "Extra High");
    assert.equal(await page(() => Boolean(document.querySelector("[data-composer-effort-glyph]"))), false);
    await until(() => Boolean(document.querySelector('.composer-model-picker__footer [data-composer-permissions-trigger]')?.textContent?.includes("需审批")));
    await click('.composer-model-picker__footer [data-composer-permissions-trigger]');
    const antigravityMenu = "[data-composer-permissions]";
    await shows(antigravityMenu, "权限");
    assert.equal(await page((selector) => {
      const menu = document.querySelector(selector);
      const items = [...menu.querySelectorAll('[role="menuitemradio"]')];
      const labels = items.map((item) => item.getAttribute("aria-label"));
      return items.length === 3 &&
        labels.includes("需审批") &&
        labels.includes("自动接受编辑") &&
        labels.includes("自动") &&
        !labels.includes("完全访问") &&
        !labels.includes("计划模式");
    }, antigravityMenu), true);
    await click('[data-composer-permissions] [role="menuitemradio"][aria-label="自动"]');
    await until(() => !document.querySelector("[data-composer-permissions]"));
    await shows('.composer-model-picker__footer [data-composer-permissions-trigger]', "自动");
    await press("Escape");
    await until(() => !document.querySelector(".composer-model-picker:popover-open"));
    await fill(field, "Start Antigravity conversation");
    await click(".composer-send-actions .send-button");
    await shows("#navigation", "started:created");
    {
      const createCall = await lastCall("session.create");
      assert.equal(createCall.runtimeOverride, "antigravity");
      assert.equal(createCall.modelOverride, "gemini-4-neon");
      assert.deepEqual(createCall.acpOptions, [{ configId: "mode", value: "auto" }]);
    }
    log("ANTIGRAVITY-01");

    await click("nav button", "other");
    await click("nav button", "draft");
    await click(".composer-agent-trigger");
    await until(() => {
      const button = [...document.querySelectorAll(".composer-agent-picker [role=option]")]
        .find((entry) => entry.textContent.includes("Team agent"));
      if (!button) return false;
      button.click();
      return true;
    });
    await shows(".composer-model-trigger", "Fixture model");
    // A fresh draft may show no recorded preset or the runtime default, but it
    // must not inherit the previous turn's preset just because the agent
    // changed back to Codex.
    await until(() => {
      const el = document.querySelector(".composer-footer-permission");
      return Boolean(el && !el.disabled);
    });
    assert.notEqual(await page(() => document.querySelector(".composer-footer-permission")?.textContent?.trim()),
      "自动接受编辑");
    await click(".composer-footer-permission");
    const footerMenu = "[data-composer-permissions]";
    await shows(footerMenu, "自动批准编辑，其他操作前询问。");
    assert.equal(await page((selector) => document.querySelector(selector)?.innerText.includes("切换权限会中断当前工具并自动继续。"), footerMenu), false);
    assert.equal(await page((selector) => {
      const menu = document.querySelector(selector);
      const anchor = document.querySelector(".composer-footer-permission");
      const items = [...menu.querySelectorAll('[role="menuitemradio"]')];
      const menuRect = menu.getBoundingClientRect();
      const anchorRect = anchor.getBoundingClientRect();
      return (
        items.length === 4 &&
        (menuRect.bottom <= anchorRect.top + 4 || menuRect.top >= anchorRect.bottom - 4)
      );
    }, footerMenu), true);
    await page(() => {
      const target = document.querySelector('[data-composer-permissions] [role="menuitemradio"][aria-label="完全访问"]');
      target?.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
    });
    await shows(footerMenu, "允许执行命令和编辑，无需确认。");
    await press("Escape");
    await until(() => !document.querySelector("[data-composer-permissions]"));
    await page((selector) => document.querySelector(selector)?.focus(), field);
    await fill(field, "/permissions");
    await press("Enter");
    await shows(".composer-palette:popover-open", "完全访问");
    assert.equal(await page(() => document.querySelectorAll(".composer-palette:popover-open [role=option]").length), 4);
    const draftPermissionBefore = {
      configure: await count("session.configurePermissions"), restart: await count("session.restartWithPermissions"),
    };
    await until(() => {
      const option = [...document.querySelectorAll(".composer-palette:popover-open [role=option]")]
        .find((entry) => entry.textContent.includes("完全访问"));
      if (!option) return false;
      option.click();
      return true;
    });
    await shows(".composer-footer-permission", "完全访问");
    assert.equal(await page(() => document.querySelector(".composer-footer-permission")?.textContent?.trim()), "完全访问");
    assert.equal(await count("session.configurePermissions"), draftPermissionBefore.configure);
    assert.equal(await count("session.restartWithPermissions"), draftPermissionBefore.restart);
    await value(field, "");
    await page(() => { window.fixture.hold["session.create"] = true; });
    await fill(field, "Start scoped conversation");
    await click(".composer-send-actions .send-button");
    await waitCall("session.create");
    await shows(".composer-shell--standalone > .todo-conversation-status", "发送中");
    await release("session.create");
    await shows("#navigation", "started:created");
    assert.equal((await lastCall("session.create")).agentId, "member");
    assert.equal((await lastCall("session.create")).workspaceId, "repo");
    assert.equal((await lastCall("session.create")).codexOptions.permissionPreset, "full-access");
    log("CONV-18");

    await click("nav button", "multi");
    await shows(".conversation-navigator-tabs", "Project transcript");
    await shows(".transcript-rows", "First project prompt");
    const sessionDraft = 'textarea[aria-label="Session draft fixture"]';
    await value(sessionDraft, "");
    await fill(sessionDraft, "first session draft");
    const navigateConversation = () => click(".conversation-navigator-trigger");
    const overviewOptions = ".conversation-navigator:popover-open button";
    const openedTabs = ".conversation-navigator-tabs .conversation-reader-tab button:first-child";
    const activeArtifact = ".conversation-reader-page:not([hidden]) .conversation-artifact-content";
    await navigateConversation();
    await click(overviewOptions, "report.md");
    await shows(activeArtifact, "Report contents");
    assert.equal((await lastCall("session.artifactPreview")).sessionId, "project");
    await navigateConversation();
    await click(overviewOptions, "Other transcript");
    await shows(".transcript-rows", "Other prompt");
    await value(sessionDraft, "");
    await fill(sessionDraft, "second session draft");
    await navigateConversation();
    await click(overviewOptions, "report.md");
    await shows(activeArtifact, "Report contents");
    assert.equal((await lastCall("session.artifactPreview")).sessionId, "other");
    const titles = await page(selector => [...document.querySelectorAll(selector)]
      .map(button => button.dataset.tooltip).filter(title => title.startsWith("report.md")), openedTabs);
    assert.equal(titles.length, 2);
    assert.equal(new Set(titles).size, 2, "Identical report paths must identify their own sessions");
    assert.ok(titles.every(title => title.startsWith("report.md · ")),
      `Duplicate filenames should show a distinguishing session hint, got ${JSON.stringify(titles)}`);
    const visibleArtifacts = await page(selector => [...document.querySelectorAll(selector)]
      .filter(button => button.dataset.tooltip.startsWith("report.md"))
      .map(button => ({
        name: button.querySelector(".conversation-tab-label")?.textContent?.trim(),
        hint: button.querySelector(".artifact-tab-hint")?.textContent?.trim(),
      })), openedTabs);
    assert.deepEqual(visibleArtifacts.map(entry => entry.name), ["report.md", "report.md"],
      "Duplicate artifact tabs should still show the original filename");
    assert.equal(new Set(visibleArtifacts.map(entry => entry.hint)).size, 2,
      "Duplicate artifact tabs should show distinct session hints");
    await click(openedTabs, "Project transcript");
    await shows(".transcript-rows", "First project prompt");
    await value(sessionDraft, "first session draft");
    await click(openedTabs, "Other transcript");
    await value(sessionDraft, "second session draft");
    log("CONV-MULTI");

    await page(() => {
      window.fixture.acpModeChoices = [
        ...window.fixture.acpModeChoices,
        { value: "full-access", name: "Full access", switchScope: "hot", elevated: true },
        { value: "native-full-access", name: "完全访问（Turbo / 跳过确认）", switchScope: "reconnect_idle", elevated: true },
      ];
    });
    await click("nav button", "antigravity-agent");
    await shows(".modal", "默认权限模式");
    {
      const modes = await page(() => {
        const select = document.querySelector('select[aria-labelledby="antigravity-permission-label"]');
        return [...select.options].filter((option) => option.value).map((option) => ({
          value: option.value,
          label: option.textContent?.trim() ?? "",
        }));
      });
      assert.deepEqual(modes.map((mode) => mode.value).sort(), [
        "accept-edits", "auto", "default", "full-access", "native-full-access",
      ]);
      assert.equal(modes.some((mode) => mode.value === "native-full-access" && mode.label.includes("完全访问")), true);
      assert.equal(modes.some((mode) => mode.value === "full-access" && mode.label.includes("完全访问")), true);
      const modalState = await page(() => ({
        text: document.querySelector(".modal")?.innerText ?? "",
        switches: [...document.querySelectorAll(".modal label.skill-row")].map((entry) => entry.innerText),
      }));
      assert.equal(modalState.switches.some((text) => /允许写文件|允许执行命令|允许访问网络/.test(text)), false,
        "Agent form must not show the legacy write/command/network switches");
      for (const removed of ["默认审批模式", "命令审批方式", "原生完全访问可在空闲会话底栏切换"]) {
        assert.equal(modalState.text.includes(removed), false, `Agent form must not show ${removed}`);
      }
    }
    await page(() => {
      const select = document.querySelector('select[aria-labelledby="antigravity-permission-label"]');
      select.value = "auto";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click(".modal-foot button", "保存");
    await shows('.composer-footer-permission[data-mode="auto"]', "自动");
    assert.equal((await lastCall("agent.update")).defaultPermissionMode, "auto");
    assert.equal(Object.hasOwn(await lastCall("agent.update"), "antigravityPermissionMode"), false);
    const createWithMode = async (prompt) => {
      const before = await count("session.create");
      await fill(field, prompt);
      await click(".composer-send-actions .send-button");
      await until((n) => window.fixture.calls.filter((c) => c.method === "session.create").length > n, before);
      const created = await lastCall("session.create");
      assert.equal(created.agentId, "antigravity-agent");
      await until(() => !document.querySelector(".composer-shell--standalone > .todo-conversation-status")?.innerText.includes("发送中"));
      return created.acpOptions?.find((option) => option.configId === "mode")?.value;
    };
    assert.equal(await createWithMode("Use the saved Agent default"), undefined);
    await click(".composer-footer-permission");
    await click('[data-composer-permissions] [role="menuitemradio"][aria-label="自动接受编辑"]');
    await shows('.composer-footer-permission[data-mode="accept-edits"]', "自动接受编辑");
    assert.equal(await createWithMode("Override the mode once"), "accept-edits");
    log("COMPOSER-ANTIGRAVITY-AGENT-DEFAULT");

    // Antigravity's native full-access launch mode is selectable for a new conversation,
    // labelled 完全访问 while the provider's own value stays on the wire.
    const setAcpModeChoices = (choices) => page((value) => { window.fixture.acpModeChoices = value; }, choices);
    const createFromAntigravityDraft = async (prompt) => {
      const before = await count("session.create");
      await fill(field, prompt);
      await click(".composer-send-actions .send-button");
      await until((n) => window.fixture.calls.filter((call) => call.method === "session.create").length > n, before);
      const created = await lastCall("session.create");
      assert.equal(created.agentId, "antigravity-agent");
      await until(() => !document.querySelector(".composer-shell--standalone > .todo-conversation-status")?.innerText.includes("发送中"));
      return created;
    };
    for (const nativeValue of ["native-full-access", "full-access"]) {
      await click("nav button", "project");
      const nativeChoice = nativeValue === "native-full-access"
        ? { value: nativeValue, name: "完全访问", description: "以 --dangerously-skip-permissions 启动，仅限新会话" }
        : { value: nativeValue, name: "Full access", description: "Native full access." };
      await setAcpModeChoices([
        { value: "default", name: "Default", description: "Ask before edits and commands, per your permission settings." },
        { value: "auto", name: "Auto", description: "Approve edits and safe commands; ask before irreversible actions." },
        nativeChoice,
      ]);
      await click("nav button", "antigravity-draft");
      await shows('.composer-footer-permission[data-mode="auto"]:enabled', "自动");
      await click(".composer-footer-permission");
      await until(() => Boolean(document.querySelector('[data-composer-permissions] [role="menuitemradio"][aria-label="完全访问"]')));
      await click('[data-composer-permissions] [role="menuitemradio"][aria-label="完全访问"]');
      await shows(`.composer-footer-permission[data-mode="${nativeValue}"]:enabled`, "完全访问");
      const created = await createFromAntigravityDraft("Use native full access " + nativeValue);
      assert.deepEqual(created.acpOptions, [{ configId: "mode", value: nativeValue }]);
    }
    await setAcpModeChoices([
      { value: "default", name: "Default", description: "Ask before edits and commands, per your permission settings." },
      { value: "accept-edits", name: "Accept edits", description: "Approve file edits in the workspace without asking." },
      { value: "auto", name: "Auto", description: "Approve edits and safe commands; ask before irreversible actions." },
    ]);
    log("ANTIGRAVITY-NATIVE-FULL-ACCESS");

    await click("nav button", "project");
    await page(() => {
      window.fixture.event("assistant_message", { itemId: "thread-find-formatting" }, {
        text: "Search the **rare** phrase.\n\nSearch the _rare_ phrase again.",
      });
      window.fixture.event("plan", {}, {
        text: "# Detailed plan\n\n" + Array.from({ length: 23 }, (_, index) => "- Item " + (index + 1)).join("\n") +
          "\n- Unfold this distant result",
      });
    });
    await shows(".transcript-rows", "Detailed plan");
    await page((selector) => {
      const input = document.querySelector(selector);
      input.focus();
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "f", metaKey: true, bubbles: true, cancelable: true }));
    }, field);
    const findInput = '[data-thread-find-bar] input';
    const findKey = (key, shiftKey = false) => page((selector, key, shiftKey) => {
      document.querySelector(selector).dispatchEvent(new KeyboardEvent("keydown", {
        key, shiftKey, bubbles: true, cancelable: true,
      }));
    }, findInput, key, shiftKey);
    await until((selector) => document.activeElement === document.querySelector(selector), findInput);
    await fill(findInput, "THE RARE PHRASE");
    await until(() => CSS.highlights.get("t3-thread-find")?.size === 2);
    assert.deepEqual(await page(() => [...CSS.highlights.get("t3-thread-find")].map((range) => range.toString())), [
      "the rare phrase", "the rare phrase",
    ]);
    const initialFind = await page(() => document.querySelector('[data-thread-find-bar] [aria-live="polite"]').textContent);
    await findKey("Enter");
    await until((initial) => document.querySelector('[data-thread-find-bar] [aria-live="polite"]').textContent !== initial, initialFind);
    await findKey("Enter", true);
    await until((initial) => document.querySelector('[data-thread-find-bar] [aria-live="polite"]').textContent === initial, initialFind);
    await page(() => window.fixture.event("assistant_message", { itemId: "thread-find-refresh" }, { text: "The rare phrase streamed." }));
    await until(() => CSS.highlights.get("t3-thread-find")?.size === 3);
    assert.equal(await page(() => document.querySelector('[data-thread-find-bar] [aria-live="polite"]').textContent), initialFind);
    await fill(findInput, "unfold this distant result");
    await until(() => !document.querySelector(".conversation-proposed-plan [data-thread-find-fold]"));
    await findKey("Escape");
    await until((selector) => !document.querySelector("[data-thread-find-bar]") &&
      !CSS.highlights.has("t3-thread-find") && document.activeElement === document.querySelector(selector), field);
    log("CONV-THREAD-FIND");

    await page(() => {
      for (let index = 0; index < 30; index++) {
        window.fixture.event("assistant_message", { itemId: "scroll-" + index }, { text: "Scroll sample " + index });
      }
    });
    await until(() => document.querySelector(".transcript-rows").textContent.includes("Scroll sample 29"));
    await page(() => { document.querySelector(".event-log").scrollTop = 180; });
    await exists(".transcript-jump");
    await click("nav button", "other");
    await shows(".transcript-rows", "Other prompt");
    await click("nav button", "project");
    await until(() => Math.abs(document.querySelector(".event-log").scrollTop - 180) < 4);
    log("CONV-TIMELINE-RESTORE");

    await page(() => {
      window.fixture.update({ status: "waiting_input", turnId: null });
      window.fixture.updateQueue({
        messages: [
          { id: "queue-first", text: "Queue first", attachmentNames: [] },
          { id: "queue-latest", text: "Queue latest", attachmentNames: [] },
        ],
        paused: true, error: null, sendingId: null,
      });
    });
    await shows(".conversation-queue", "Queue latest");
    await fill(field, "Rejected queue entry");
    await page(() => {
      window.fixture.fail["session.queueAdd"] = 1;
      window.fixture.hold["session.queueAdd"] = true;
    });
    await click('.composer-send-actions .send-button[data-action="queue"]');
    await waitCall("session.queueAdd");
    await shows(".conversation-queue", "Rejected queue entry");
    await fill(field, "Newer editor draft");
    await release("session.queueAdd");
    await shows(".composer-send-notice", "消息发送失败，请重试。");
    await value(field, "Newer editor draft");
    await shows(".composer-stash-preview", "Rejected queue entry");
    await until(() => !document.querySelector(".conversation-queue").innerText.includes("Rejected queue entry"));
    await click(".composer-stash-actions button", "取回");
    await value(field, "Rejected queue entry");
    await click(".composer-stash-actions button", "清空");
    await shows(".composer-attachments", "second.txt");

    await fill(field, "");
    await page((selector) => {
      const editor = document.querySelector(selector);
      editor.focus();
      editor.dispatchEvent(new KeyboardEvent("keydown", {
        key: "Enter", metaKey: true, shiftKey: true, bubbles: true, cancelable: true,
      }));
    }, field);
    await until(() => window.fixture.calls.some((call) => call.method === "session.queueSendNow" && call.params.id === "queue-first"));
    await until(() => !document.querySelector(".conversation-queue").textContent.includes("Queue first"));

    await page((selector) => {
      const editor = document.querySelector(selector);
      editor.focus();
      getSelection().collapse(editor, 0);
      editor.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", altKey: true, bubbles: true, cancelable: true }));
    }, field);
    const queueEditor = '.conversation-queue [aria-label="编辑排队消息"]';
    await exists(queueEditor);
    await value(queueEditor, "Queue latest");
    assert.deepEqual(await page((selector) => {
      const editor = document.querySelector(selector);
      return {
        editable: editor?.isContentEditable === true,
        contentEditable: editor?.getAttribute("contenteditable"),
        markdown: editor?.getAttribute("data-markdown-value"),
        queueMarker: editor?.hasAttribute("data-composer-input") ?? true,
        composerMarkers: document.querySelectorAll("[data-composer-input]").length,
        mainComposer: Boolean(document.querySelector('[data-composer-input="true"][aria-label="发送消息"]')),
      };
    }, queueEditor), {
      editable: true,
      contentEditable: "true",
      markdown: "Queue latest",
      queueMarker: false,
      composerMarkers: 1,
      mainComposer: true,
    });
    const settleQueueEditor = () => page(() => new Promise((done) =>
      requestAnimationFrame(() => requestAnimationFrame(done))));
    await fill(queueEditor, "Queue edit to save");
    await settleQueueEditor();
    const submitQueueEdit = () => page((selector) => {
      document.querySelector(selector).dispatchEvent(new KeyboardEvent("keydown", {
        key: "Enter", metaKey: true, bubbles: true, cancelable: true,
      }));
    }, queueEditor);
    await page(() => { window.fixture.fail["session.queueEdit"] = 1; });
    const queueEditCount = await count("session.queueEdit");
    await submitQueueEdit();
    await until((count) => window.fixture.calls.filter(({ method }) => method === "session.queueEdit").length === count + 1, queueEditCount);
    await until((selector) => {
      const editor = document.querySelector(selector);
      return Boolean(editor && editor.isContentEditable && editor.getAttribute("aria-disabled") !== "true");
    }, queueEditor);
    await value(queueEditor, "Queue edit to save");
    assert.equal(await page(() => window.fixture.queue.messages[0].text), "Queue latest");
    await submitQueueEdit();
    await shows(".conversation-queue", "Queue edit to save");
    await until((selector) => !document.querySelector(selector), queueEditor);
    await click(".conversation-queue .conversation-queue-row button", "编辑");
    await exists(queueEditor);
    await fill(queueEditor, "Keep this racing edit");
    await settleQueueEditor();
    await page(() => window.fixture.updateQueue({ messages: [], paused: false, error: null, sendingId: null }));
    await shows(".composer-stash-preview", "Keep this racing edit");
    await value(field, "");
    await shows(".composer-attachments", "second.txt");
    log("CONV-QUEUE-KEYBOARD-RECOVERY");
    await page((selector) => {
      const editor = document.querySelector(selector);
      editor.focus();
      const data = new DataTransfer();
      data.setData("text/plain", "~~~sh\necho \n~~~");
      editor.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    }, field);
    await shows(field + " pre code", "echo");
    await page((selector) => {
      const code = document.querySelector(selector + " pre code");
      getSelection().collapse(code.firstChild, code.firstChild.length);
      document.execCommand("insertText", false, "$HOME");
    }, field);
    await shows(field + " pre code", "$HOME");
    assert.equal(await page(() => Boolean(document.querySelector(".composer-palette:popover-open"))), false);
    log("CONV-LITERAL-CODE-TRIGGERS");

    await click("nav button", "multi");
    await shows(".session-conversation[data-inline] .transcript-rows", "First project prompt");
    const skillText = "请用 $maas-mixinfer-diagnosis 继续，并保留 $UNKNOWN";
    await page((text) => window.fixture.event("user_message", {}, { text }), skillText);
    await shows(".user-message .conversation-skill-token", "$maas-mixinfer-diagnosis");
    assert.equal(await page(() => document.querySelector(".user-message .conversation-skill-token")
      .closest(".user-message").textContent), skillText);
    await page(() => { window.fixture.fail["runtime.conversationSkill"] = 1; });
    await click(".user-message .conversation-skill-token");
    await shows(skillDialog, "无法读取技能文件");
    await click(skillDialog + " button", "重试");
    await shows(skillDialog + " .md h1", "日志诊断");
    assert.equal((await lastCall("runtime.conversationSkill")).sessionId, "project");
    await dismissSkill();
    await page(() => window.fixture.event("assistant_message", {}, {
      text: "使用 $maas-mixinfer-diagnosis 或 [技能说明](file:///skills/fixture-skill/SKILL.md#L2)。"
        + "也可查看 [同一技能](/home/demo/.codex/skills/fixture-skill/SKILL.md)。"
        + "保留 `$fixture-skill` 和 $UNKNOWN。\n\n```sh\n$fixture-skill\n```",
    }));
    await until(() => document.querySelectorAll(".transcript-rows .event.assistant .md .conversation-skill-token").length === 3);
    await shows(".user-message .md .conversation-skill-token", "$maas-mixinfer-diagnosis");
    await click(".transcript-rows .event.assistant .md .conversation-skill-token", "同一技能");
    await shows(skillDialog + " h2", "fixture-skill");
    await dismissSkill();
    await click(".transcript-rows .event.assistant .md .conversation-skill-token", "技能说明");
    await shows(skillDialog + " h2", "fixture-skill");
    await click(skillDialog + " .conversation-file-link", "验证脚本");
    await shows("[data-external-file]", "print(1234)");
    assert.deepEqual(await lastCall("session.resolveLink"), {
      sessionId: "project", path: "scripts/check.py", baseExternalPath: "/skills/fixture-skill/SKILL.md",
    });
    assert.deepEqual(await lastCall("file.preview"), { path: "/skills/fixture-skill/scripts/check.py" });
    await click(openedTabs, "Project transcript");
    const markdownUserText = "请按 **加粗** 和 `inline_code` 检查\n第二行保留换行\n\n- 列表项 `report.md`\n- 使用 $maas-mixinfer-diagnosis";
    await page((text) => window.fixture.event("user_message", {}, { text }), markdownUserText);
    await until(() => [...document.querySelectorAll(".user-message .md strong")].some((el) => el.textContent === "加粗"));
    assert.deepEqual(await page(() => {
      const bubble = [...document.querySelectorAll(".user-message")].at(-1);
      return {
        strong: [...bubble.querySelectorAll("strong")].map((el) => el.textContent),
        codes: [...bubble.querySelectorAll("code")].map((el) => el.textContent),
        listItems: bubble.querySelectorAll("ul > li").length,
        hasSkill: Boolean(bubble.querySelector(".conversation-skill-token")),
        rawAsterisks: bubble.textContent.includes("**加粗**"),
        firstParagraph: bubble.querySelector("p")?.textContent ?? "",
      };
    }), {
      strong: ["加粗"],
      codes: ["inline_code", "report.md"],
      listItems: 2,
      hasSkill: true,
      rawAsterisks: false,
      firstParagraph: "请按 加粗 和 inline_code 检查\n第二行保留换行",
    });
    await click(".user-message .md .conversation-file-link", "report.md");
    await shows(activeArtifact, "Report contents");
    assert.deepEqual(await lastCall("session.resolveLink"), { sessionId: "project", path: "report.md" });
    await click(openedTabs, "Project transcript");
    await shows(".transcript-rows", "请按 加粗 和 inline_code 检查");
    log("CONV-SKILL-TRANSCRIPT");
    await page(() => {
      const fixture = window.fixture;
      fixture.event("user_message", {}, { text: "查看分工" }, false);
      fixture.event("tool_completed", {
        itemId: "settled-delegations",
        result: { content: [{ type: "text", text: '当前没有未结案分工（另有 66 项已采纳、4 项组长接管；如需回看历史请传 scope="recent"，或指定 assignment_id 查看单条详情）。' }] },
      }, { tool: "agenta/check_delegations", title: "check_delegations", status: "completed" }, false);
      fixture.resyncHistory();
    });
    await shows(".transcript-rows", "无未结案分工");
    assert.ok(await page(() => {
      const subject = [...document.querySelectorAll(".transcript-milestone-subject")]
        .find(node => node.textContent === "70 项历史已结案");
      return subject?.clientWidth > 0 && subject.scrollWidth <= subject.clientWidth + 1 &&
        !subject.parentElement.innerText.includes("assignment_id");
    }));
    log("CONV-DELEGATIONS-SETTLED");
    const legacyHandoff = "This session was recorded with model `gpt-before` but is resuming with `gpt-after`. "
      + "Consider switching back to `gpt-before` as it may affect Codex performance.";
    const warning = legacyHandoff + " Check the runtime configuration.";
    await page((legacy, warning) => {
      const fixture = window.fixture;
      const save = (kind, data, extra) => fixture.event(kind, data, extra, false);
      const turn = { turnId: "handoff-prior" };
      save("user_message", {}, { text: "Prompt for the previous model" });
      save("turn_started", turn, { createdAt: "2026-12-04T08:01:00Z" });
      save("tool_completed", { itemId: "handoff-command", ...turn }, {
        tool: "bash", title: "Previous model command", status: "completed", createdAt: "2026-12-04T08:01:01Z",
      });
      save("assistant_message", turn, { text: "Reply from the previous model", createdAt: "2026-12-04T08:01:02Z" });
      save("turn_completed", turn, { status: "completed", createdAt: "2026-12-04T08:01:03Z" });
      save("notice", {}, { text: legacy });
      save("notice", {}, { text: legacy });
      save("notice", {}, { text: warning });
      fixture.resyncHistory();
    }, legacyHandoff, warning);
    await shows(".transcript-rows", warning);

    const longModel = "Antigravity · Gemini " + "Extended ".repeat(30).trimEnd();
    await page((legacy, longModel) => {
      const fixture = window.fixture;
      fixture.event("notice", { modelHandoff: { from: "Codex · GPT After", to: longModel } });
      fixture.event("status", { modelHandoff: { from: longModel, to: "Codex · GPT Before" } }, {
        status: "failed", text: "Runtime failure after handoff",
      });
      fixture.event("notice", {}, { text: legacy });
    }, legacyHandoff, longModel);
    await shows(".transcript-rows", "Runtime failure after handoff");
    const labels = [
      "上下文交接 · gpt-before → gpt-after",
      "上下文交接 · Codex · GPT After → " + longModel,
      "上下文交接 · " + longModel + " → Codex · GPT Before",
      "上下文交接 · gpt-before → gpt-after",
    ];
    assert.deepEqual(await page(() => [...document.querySelectorAll("[data-model-handoff]")].map(
      (row) => [row.textContent, row.querySelector("span[data-tooltip]")?.dataset.tooltip],
    )), labels.map((label) => [label, label]));
    assert.deepEqual(await page((prefix) => [...document.querySelectorAll('[data-tone="notice"] .transcript-milestone-label')]
      .map((label) => label.textContent).filter((text) => text.startsWith(prefix)), legacyHandoff), [warning]);
    assert.ok(await page(() => {
      const rows = [...document.querySelectorAll("[data-model-handoff]")];
      const reply = rows[0].previousElementSibling;
      const longLabel = rows[1].querySelector("span[data-tooltip]");
      return reply.textContent.includes("Reply from the previous model") &&
        reply.previousElementSibling.matches("details.transcript-finished-work:not([open])") &&
        rows.every((row) => !row.closest("details") && !row.querySelector("details, button, summary")) &&
        longLabel.scrollWidth > longLabel.clientWidth &&
        getComputedStyle(longLabel).textOverflow === "ellipsis" &&
        getComputedStyle(longLabel).whiteSpace === "nowrap";
    }));
    log("CONV-MODEL-HANDOFF");
    await page(() => {
      const turn = { turnId: "long-work" };
      const send = (kind, extra) => window.fixture.event(kind, turn, extra, false);
      send("user_message", { text: "Review a long run" });
      send("turn_started", { createdAt: "2026-12-04T09:00:00Z" });
      for (let i = 0; i < 24; i++) {
        send("assistant_message", { text: "Progress update " + i, createdAt: "2026-12-04T09:00:01Z" });
        window.fixture.event("tool_completed", { ...turn, itemId: "progress-" + i }, {
          tool: "bash", title: "Check " + i, status: "completed", createdAt: "2026-12-04T09:00:02Z",
        }, false);
      }
      send("assistant_message", { text: "Long work done", createdAt: "2026-12-04T09:00:03Z" });
      send("turn_completed", { status: "completed", createdAt: "2026-12-04T09:00:04Z" });
      window.fixture.resyncHistory();
    });
    await shows(".transcript-rows", "Long work done");
    await page(() => document.querySelector(".transcript-jump")?.click());
    await until(() => !document.querySelector(".transcript-jump"));
    const topBefore = await page(() => {
      const summary = [...document.querySelectorAll("details.transcript-finished-work > summary")].at(-1);
      const top = summary.getBoundingClientRect().top;
      summary.click();
      return top;
    });
    await shows("details.transcript-finished-work[open]", "Progress update 0");
    await exists(".transcript-jump");
    await until((top) => Math.abs(document.querySelector("details.transcript-finished-work[open] > summary")
      .getBoundingClientRect().top - top) < 2, topBefore);
    assert.equal(await page(() => document.querySelectorAll("details.transcript-finished-work[open] .work-tool").length), 24);
    assert.equal(await page(() => document.querySelectorAll("details.transcript-finished-work[open] .transcript-action-group").length), 0);
    await click(".transcript-jump");
    await until(() => !document.querySelector(".transcript-jump"));
    log("CONV-LONG-WORK-READING-POSITION");

    const liveTool = '.transcript-live-status .work-tool:has([data-tooltip="verify validate"])';
    const command = "verify\nvalidate\n";
    const output = "Start of output\n" + "line\n".repeat(70) + "Fixture mismatch <expected>\n";
    await page((command) => {
      const fixture = window.fixture;
      const turnId = "inspect-tools";
      const createdAt = new Date(Date.now() - 6000).toISOString();
      fixture.event("user_message", {}, { text: "Check this fixture", createdAt });
      fixture.event("turn_started", { turnId }, { createdAt });
      fixture.event("tool_started", { itemId: "read-source", turnId }, { tool: "read", title: "Source", createdAt });
      fixture.event("tool_started", { itemId: "verify", turnId, command, cwd: "/fixture" }, { tool: "bash", createdAt });
      fixture.update({ status: "running", turnId, eventCount: fixture.lastSequence });
    }, command);
    await shows(".transcript-turn-work[data-live] > .transcript-turn-rollup > summary", "2 项正在执行");
    await shows(liveTool, "运行中 · ");
    await click(liveTool + " > summary");
    await click(liveTool + ' [aria-label="复制命令"]');
    await until((raw) => window.fixture.clipboard === raw, command);
    await page(() => window.fixture.event("tool_output_delta", { itemId: "verify" }, { text: "Live output" }));
    await shows(liveTool, "Live output");
    await page((text) => window.fixture.event("tool_completed",
      { itemId: "verify", turnId: "inspect-tools", exitCode: 2, durationMs: 560 },
      { tool: "bash", text, status: "failed" }), output);
    await shows('.work-tool-issues .work-tool[open]:has([data-tooltip="verify validate"])', "Fixture mismatch <expected>");
    await page(() => {
      const fixture = window.fixture;
      const turnId = "inspect-tools";
      fixture.event("tool_completed", { itemId: "first-error", turnId, exitCode: 1 },
        { tool: "bash", title: "Earlier check", status: "failed", text: "Other result" });
      fixture.event("turn_completed", { turnId }, { status: "interrupted" });
      fixture.update({ status: "interrupted", turnId: null, eventCount: fixture.lastSequence });
    });
    const issues = '.work-tool-issues:has([data-tooltip="Earlier check"])';
    await shows(issues, "已打断");
    await shows(issues, "另有 1 项异常");
    await click(issues + " .work-tool-issues-toggle");
    const failedTool = issues + ' .work-tool:has([data-tooltip="verify validate"])';
    await shows(failedTool, "失败 · 退出码 2 · 560");
    await click(failedTool + " > summary");
    await shows(failedTool, "Fixture mismatch <expected>");
    assert.equal(await page((selector) => document.querySelector(selector).innerText.includes("Start of output"), failedTool), false);
    await click(failedTool + ' [aria-label="复制完整输出"]');
    await until((raw) => window.fixture.clipboard === raw, output);
    await page(() => { window.fixture.clipboardBlocked = true; });
    await click(failedTool + ' [aria-label="复制命令"]');
    await until(() => [...document.querySelectorAll("[data-toast]")].some((toast) => toast.innerText.includes("复制失败")));
    await page(() => { window.fixture.clipboardBlocked = false; });
    await click(failedTool + " .work-tool-expand");
    await shows(failedTool, "Start of output");
    await click(issues + " .work-tool-issues-toggle");
    const history = '.transcript-turn-work:has([data-tooltip="Earlier check"]) > .transcript-turn-rollup';
    await click(history + " > summary");
    await until(() => !document.querySelector('.work-tool-issues:has([data-tooltip="Earlier check"])'));
    await exists(history + '[open] .work-tool:has([data-tooltip="verify validate"])');
    assert.equal(await page((history) => document.querySelector(history).querySelectorAll(".work-tool").length, history), 3);
    log("CONV-TOOL-LIVE-FAILURE-COPY");

    // CONV-DSH-PERMISSIONS: DSH without a native mode or launch preset support exposes no permission menu.
    await click("nav button", "project");
    const dshOptions = [
      {
        id: "model", category: "model", name: "Model", currentValue: "dsh-fast",
        choices: [{ value: "dsh-fast", name: "DeepSeek-V4.1-Flash" }],
      },
      {
        id: "reasoning_effort", category: "thought_level", name: "Reasoning effort", currentValue: "max",
        choices: [{ value: "max", name: "Max" }],
      },
    ];
    const reportDshOptions = (options) => page((value) => {
      window.fixture.event("status", { composer: { options: value } });
    }, options);
    const dshAcpBefore = await count("session.configureAcpOption");
    await page(() => window.fixture.update({ runtime: "dsh", status: "running", turnId: "dsh-turn", pendingApproval: null }));
    await reportDshOptions(dshOptions);
    await until(() => !document.querySelector(".composer-footer-permission"));
    assert.equal(await page(() => Boolean(document.querySelector("[data-composer-permissions-trigger]"))), false);
    assert.equal(await count("session.configureAcpOption"), dshAcpBefore,
      "a runtime without a native mode must not synthesize a permission change");

    await reportDshOptions([
      ...dshOptions,
      {
        id: "mode", category: "mode", name: "权限", currentValue: "default",
        choices: [{ value: "default", name: "需审批" }, { value: "accept-edits", name: "自动接受编辑" }],
      },
    ]);
    await shows('.composer-footer-permission[data-mode="default"]:enabled', "需审批");
    await click(".composer-footer-permission");
    await click('[data-composer-permissions] [role="menuitemradio"][aria-label="自动接受编辑"]');
    await until((n) => window.fixture.calls.filter((c) => c.method === "session.configureAcpOption").length > n, dshAcpBefore);
    assert.deepEqual(await lastCall("session.configureAcpOption"), {
      sessionId: "project", configId: "mode", value: "accept-edits",
    });
    await shows('.composer-footer-permission[data-mode="accept-edits"]:enabled', "自动接受编辑");
    log("CONV-DSH-PERMISSIONS");

    // CONV-DSH-LAUNCH-DRAFT: native DSH launch presets keep Agent defaults,
    // explicit draft selections and workspace defaults distinct, ignore the
    // retired legacy permission switches, and do not leak across runtimes.
    const originalAgModes = await page(() => window.fixture.acpModeChoices);
    await page(() => {
      window.fixture.dshLaunchPermission = { currentValue: "workspace-write" };
      localStorage.removeItem("agenta.acp.default:dsh:dsh-agent:repo");
      localStorage.removeItem("agenta.acp.default:dsh:member:repo");
      localStorage.removeItem("agenta.workspace.targetDefault:dsh-agent:repo");
      localStorage.removeItem("agenta.workspace.targetDefault:member:repo");
    });
    const openFooterPermissions = async () => {
      await click(".composer-footer-permission");
      await exists("[data-composer-permissions] [role=menuitemradio]");
    };
    const footerPermissionLabels = () => page(() => [...document.querySelectorAll("[data-composer-permissions] [role=menuitemradio]")]
      .map((item) => ({
        label: item.getAttribute("aria-label"),
        disabled: item.getAttribute("aria-disabled") === "true" || item.hasAttribute("data-disabled"),
      })));
    const chooseFooterPermission = async (label) => {
      await openFooterPermissions();
      await until((label) => {
        const item = [...document.querySelectorAll("[data-composer-permissions] [role=menuitemradio]")]
          .find((entry) => entry.getAttribute("aria-label") === label);
        if (!item || item.getAttribute("aria-disabled") === "true" || item.hasAttribute("data-disabled")) return false;
        item.click();
        return true;
      }, label);
      await until(() => !document.querySelector("[data-composer-permissions]"));
    };
    const createDraftSession = async (prompt) => {
      const before = await count("session.create");
      await fill(field, prompt);
      await click(".composer-send-actions .send-button");
      await until((n) => window.fixture.calls.filter((call) => call.method === "session.create").length > n, before);
      const created = await lastCall("session.create");
      await until(() => !document.querySelector(".composer-shell--standalone > .todo-conversation-status")?.innerText.includes("发送中"));
      return created;
    };
    await click("nav button", "dsh-draft");
    await shows('.composer-footer-permission[data-mode="workspace-write"]:enabled', "工作区访问");
    await openFooterPermissions();
    const dshDraftOptions = await footerPermissionLabels();
    assert.deepEqual(dshDraftOptions.map((item) => item.label), ["只读模式", "工作区访问", "完全访问"]);
    assert.equal(dshDraftOptions.some((item) => item.disabled), false);
    await press("Escape");
    await until(() => !document.querySelector("[data-composer-permissions]"));
    const dshDefaultCreate = await createDraftSession("Use the DSH runtime default");
    assert.equal(dshDefaultCreate.agentId, "dsh-agent");
    assert.equal(dshDefaultCreate.runtimeOverride, undefined);
    assert.equal(dshDefaultCreate.acpOptions, undefined,
      "a runtime default must not be written as an explicit session override");
    await chooseFooterPermission("只读模式");
    await shows('.composer-footer-permission[data-mode="read-only"]:enabled', "只读模式");
    const dshReadOnlyCreate = await createDraftSession("Use DSH read only once");
    assert.deepEqual(dshReadOnlyCreate.acpOptions, [{ configId: "dsh-launch-permission", value: "read-only" }]);
    await chooseFooterPermission("完全访问");
    await shows('.composer-footer-permission[data-mode="danger-full-access"]:enabled', "完全访问");
    const dshFullCreate = await createDraftSession("Use DSH full access once");
    assert.deepEqual(dshFullCreate.acpOptions, [{ configId: "dsh-launch-permission", value: "danger-full-access" }]);
    await click(".composer-model-trigger");
    await until(() => Boolean(document.querySelector(".composer-model-picker:popover-open")));
    await click(".composer-model-picker .picker-footer-action", "设为工作区默认");
    await until(() => localStorage.getItem("agenta.acp.default:dsh:dsh-agent:repo") !== null);
    const savedDshDefault = await page(() => JSON.parse(localStorage.getItem("agenta.acp.default:dsh:dsh-agent:repo")));
    assert.equal(JSON.stringify(savedDshDefault).includes("danger-full-access"), true,
      "an explicit high-permission draft can be saved as the workspace default");
    await closeModelPicker();
    await click("nav button", "other");
    await click("nav button", "dsh-draft");
    await shows('.composer-footer-permission[data-mode="danger-full-access"]:enabled', "完全访问");
    await page(() => localStorage.setItem("agenta.acp.default:dsh:dsh-agent:repo", JSON.stringify({
      model: "dsh-fast",
      options: [{ configId: "dsh-launch-permission", value: "danger-full-access" }],
    })));
    await click("nav button", "other");
    await click("nav button", "dsh-draft");
    await shows('.composer-footer-permission[data-mode="danger-full-access"]:enabled', "完全访问");
    const dshInheritedCreate = await createDraftSession("Inherit DSH full access from the workspace default");
    assert.deepEqual(dshInheritedCreate.acpOptions, [{ configId: "dsh-launch-permission", value: "danger-full-access" }],
      "the workspace default keeps the Agent-scoped explicit high-permission selection");
    const granted = { canWrite: true, canRunCommands: true, canNetwork: true, allowedMachines: ["local"] };
    for (const field of ["canWrite", "canRunCommands", "canNetwork"]) {
      await page((permissions) => window.fixture.updateAgent("dsh-agent", { permissions }), { ...granted, [field]: false });
      await settleUi();
      await openFooterPermissions();
      assert.deepEqual((await footerPermissionLabels()).map((item) => item.label), ["只读模式", "工作区访问", "完全访问"]);
      assert.deepEqual((await footerPermissionLabels()).map((item) => item.disabled), [false, false, false],
        "legacy write/command/network switches no longer crop native permission modes");
      await press("Escape");
      await until(() => !document.querySelector("[data-composer-permissions]"));
    }
    await page((permissions) => {
      window.fixture.updateAgent("dsh-agent", { permissions });
      window.fixture.dshLaunchPermission = { currentValue: "read-only", choices: [{ value: "read-only", name: "只读" }] };
    }, granted);
    await click("nav button", "other");
    await click("nav button", "dsh-draft");
    await shows('.composer-footer-permission[data-mode="read-only"]:enabled', "只读模式");
    await openFooterPermissions();
    assert.deepEqual(await footerPermissionLabels(), [{ label: "只读模式", disabled: false }]);
    await press("Escape");
    await until(() => !document.querySelector("[data-composer-permissions]"));
    log("CONV-DSH-LAUNCH-DRAFT");

    // CONV-DSH-LAUNCH-CROSS-RUNTIME: switching a draft to DSH drops another
    // runtime's full-access selection, and switching away from DSH drops its
    // launch selection instead of forwarding it to Codex.
    await page(() => {
      window.fixture.dshLaunchPermission = { currentValue: "read-only" };
      window.fixture.acpModeChoices = [
        { value: "default", name: "Default" },
        { value: "accept-edits", name: "Accept edits" },
        { value: "native-full-access", name: "完全访问" },
      ];
    });
    await click("nav button", "draft");
    await click(".composer-model-trigger");
    await until(() => Boolean(document.querySelector(".composer-model-picker:popover-open")));
    await click('.composer-model-picker [role="tab"][aria-label="Antigravity"]');
    await click(".picker-model-row [role=option] .picker-model-name", "Gemini 4 Neon");
    await until(() => Boolean(document.querySelector('.composer-model-picker__footer [data-composer-permissions-trigger][data-mode="default"]')));
    await click(".composer-model-picker__footer [data-composer-permissions-trigger]");
    await click('[data-composer-permissions] [role="menuitemradio"][aria-label="完全访问"]');
    await until(() => !document.querySelector("[data-composer-permissions]"));
    await until(() => document.querySelector('.composer-model-picker__footer [data-composer-permissions-trigger]')
      ?.getAttribute("data-mode") === "native-full-access");
    await click('.composer-model-picker [role="tab"][aria-label="DSH"]');
    await click(".picker-model-row [role=option] .picker-model-name", "DeepSeek-V4.1-Flash");
    await until(() => Boolean(document.querySelector('.composer-model-picker__footer [data-composer-permissions-trigger][data-mode="read-only"]')));
    await shows('.composer-model-picker__footer [data-composer-permissions-trigger]', "只读模式");
    await click(".composer-model-picker__footer [data-composer-permissions-trigger]");
    const crossRuntimeOptions = await footerPermissionLabels();
    assert.deepEqual(crossRuntimeOptions.map((item) => item.label), ["只读模式", "工作区访问", "完全访问"]);
    assert.equal(crossRuntimeOptions.some((item) => item.label === "完全访问" && item.disabled === false), true);
    await press("Escape");
    await until(() => !document.querySelector("[data-composer-permissions]"));
    await closeModelPicker();
    const dshFromAntigravity = await createDraftSession("Switch from Antigravity to DSH");
    assert.equal(dshFromAntigravity.runtimeOverride, "dsh");
    assert.equal(dshFromAntigravity.acpOptions, undefined,
      "another runtime's full access must not become a DSH launch override");
    assert.equal(JSON.stringify(dshFromAntigravity).includes("native-full-access"), false);
    await click(".composer-model-trigger");
    await until(() => Boolean(document.querySelector(".composer-model-picker:popover-open")));
    await click('.composer-model-picker [role="tab"][aria-label="DSH"]');
    await click(".picker-model-row [role=option] .picker-model-name", "DeepSeek-V4.1-Flash");
    await until(() => Boolean(document.querySelector('.composer-model-picker__footer [data-composer-permissions-trigger][data-mode="read-only"]')));
    await closeModelPicker();
    await chooseFooterPermission("完全访问");
    await shows('.composer-footer-permission[data-mode="danger-full-access"]:enabled', "完全访问");
    await click(".composer-model-trigger");
    await until(() => Boolean(document.querySelector(".composer-model-picker:popover-open")));
    await click('.composer-model-picker [role="tab"][aria-label="Codex"]');
    await click(".picker-model-row [role=option] .picker-model-name", "Fixture model");
    await closeModelPicker();
    const codexFromDsh = await createDraftSession("Switch from DSH to Codex");
    assert.equal(codexFromDsh.runtimeOverride, undefined);
    assert.equal(codexFromDsh.acpOptions, undefined,
      "a DSH launch override must not be forwarded to Codex");
    assert.equal(JSON.stringify(codexFromDsh).includes("danger-full-access"), false);
    await page((modes) => { window.fixture.acpModeChoices = modes; }, originalAgModes);
    log("CONV-DSH-LAUNCH-CROSS-RUNTIME");

    // CONV-DSH-LAUNCH-EXISTING: existing DSH sessions read their recorded launch
    // permission read-only; old sessions show unrecorded, while a real ACP mode
    // keeps dynamic switching.
    await page(() => {
      window.fixture.dshLaunchPermission = { currentValue: "workspace-write" };
      window.fixture.update({
        runtime: "dsh", agentId: "dsh-agent", groupId: "dsh-team", model: "dsh-fast", effort: "medium",
        codexOptions: null, acpOptions: [{ configId: "dsh-launch-permission", value: "workspace-write" }],
        status: "waiting_input", turnId: null, pendingApproval: null, nativeSessionId: "dsh-native",
      });
      window.fixture.event("status", { composer: { options: [
        { id: "model", category: "model", name: "Model", currentValue: "dsh-fast",
          choices: [{ value: "dsh-fast", name: "DeepSeek-V4.1-Flash" }] },
        { id: "reasoning_effort", category: "thought_level", name: "Reasoning effort", currentValue: "max",
          choices: [{ value: "max", name: "Max" }] },
      ] } });
    });
    await click("nav button", "other");
    await click("nav button", "project");
    await shows('.composer-footer-permission[data-mode="workspace-write"][data-locked]:enabled', "工作区访问");
    const existingConfigureBefore = await count("session.configureAcpOption");
    await click(".composer-footer-permission");
    await exists("[data-composer-permissions][data-permission-locked]");
    await shows("[data-composer-permissions]", "如需更改权限，请新建会话。");
    assert.deepEqual(await footerPermissionLabels(), []);
    assert.equal(await count("session.configureAcpOption"), existingConfigureBefore,
      "a locked DSH launch permission must not call session.configureAcpOption");
    await press("Escape");
    await until(() => !document.querySelector("[data-composer-permissions]"));
    await click(".composer-model-trigger");
    await until(() => Boolean(document.querySelector(".composer-model-picker:popover-open")));
    await shows('.composer-model-picker__footer [data-composer-permissions-trigger][data-locked][data-mode="workspace-write"]', "工作区访问");
    await click(".composer-model-picker__footer [data-composer-permissions-trigger]");
    await shows("[data-composer-permissions]", "如需更改权限，请新建会话。");
    await press("Escape");
    await until(() => !document.querySelector("[data-composer-permissions]"));
    await closeModelPicker();
    await page(() => window.fixture.update({ acpOptions: null, nativeSessionId: "dsh-old" }));
    await click("nav button", "other");
    await click("nav button", "project");
    await shows('.composer-footer-permission[data-mode=""][data-locked]:enabled', "权限未记录");
    await click(".composer-footer-permission");
    await shows("[data-composer-permissions]", "权限未记录，仅新会话可设置启动权限。");
    assert.deepEqual(await footerPermissionLabels(), []);
    await press("Escape");
    await until(() => !document.querySelector("[data-composer-permissions]"));
    await page(() => window.fixture.update({ acpOptions: [{ configId: "mode", value: "default" }] }));
    await settleUi();
    await until(() => !document.querySelector(".composer-footer-permission"));
    await page(() => {
      window.fixture.event("status", { composer: { options: [
        { id: "model", category: "model", name: "Model", currentValue: "dsh-fast",
          choices: [{ value: "dsh-fast", name: "DeepSeek-V4.1-Flash" }] },
        { id: "mode", category: "mode", name: "权限", currentValue: "default",
          choices: [{ value: "default", name: "需审批" }, { value: "accept-edits", name: "自动接受编辑" }] },
      ], permissionMode: "default", permissionModeConfigId: "mode" } });
    });
    await shows('.composer-footer-permission[data-mode="default"]:enabled', "需审批");
    assert.equal(await page(() => document.querySelector(".composer-footer-permission")?.hasAttribute("data-locked")), false);
    await click(".composer-footer-permission");
    await click('[data-composer-permissions] [role="menuitemradio"][aria-label="自动接受编辑"]');
    await until((n) => window.fixture.calls.filter((call) => call.method === "session.configureAcpOption").length > n,
      existingConfigureBefore);
    assert.deepEqual(await lastCall("session.configureAcpOption"), {
      sessionId: "project", configId: "mode", value: "accept-edits",
    });
    log("CONV-DSH-LAUNCH-EXISTING");
    await page(() => window.fixture.update({
      runtime: "codex", agentId: "member", groupId: "team", model: "fixture-model", effort: "medium",
      codexOptions: null, acpOptions: null, status: "waiting_input", turnId: null, pendingApproval: null, nativeSessionId: null,
    }));

    // CONV-CODEX-CATALOG-PERMISSIONS: the conversation footer consumes the
    // unified Codex permission_preset catalog (including future presets),
    // previews the Agent default, and lets explicit draft choices win without
    // leaking across Agents.
    await page(() => {
      localStorage.removeItem("agenta.codex.recent:secondary");
      localStorage.removeItem("agenta.codex.default:secondary:repo");
      window.fixture.permissionPresets = ["ask-for-approval", "auto-accept-edits", "approve-for-me", "full-access"];
      window.fixture.codexCatalogPermission = true;
      window.fixture.codexPermissionChoices = [
        { value: "ask-for-approval", name: "Ask", description: "Catalog ask", switchScope: "hot", elevated: false },
        { value: "auto-accept-edits", name: "Accept", description: "Catalog accept", switchScope: "hot", elevated: false },
        { value: "approve-for-me", name: "Auto", description: "Catalog auto", switchScope: "hot", elevated: false },
        { value: "full-access", name: "Full", description: "Catalog full", switchScope: "hot", elevated: true },
        { value: "turbo", name: "Turbo", description: "Catalog future preset", switchScope: "hot", elevated: true },
      ];
      window.fixture.updateAgent("secondary", { defaultPermissionMode: "approve-for-me" });
    });
    // Existing sessions keep the session-scoped legacy RPC (bound account) and
    // must not probe the runtime-wide catalog.
    const catalogBeforeSession = await count("runtime.conversationCatalog");
    const legacyBeforeSession = await count("runtime.codexPermissionPresets");
    await click("nav button", "other");
    await click("nav button", "project");
    await until((n) => window.fixture.calls.slice(n).some((call) =>
      call.method === "runtime.codexPermissionPresets" && call.params.sessionId === "project"), legacyBeforeSession);
    await settleUi();
    assert.equal(await count("runtime.conversationCatalog"), catalogBeforeSession,
      "existing Codex sessions must not probe the runtime-wide catalog");
    const legacyProbeBefore = await count("runtime.codexPermissionPresets");
    await click("nav button", "draft");
    await click(".composer-agent-trigger");
    await until(() => {
      const button = [...document.querySelectorAll(".composer-agent-picker [role=option]")]
        .find((entry) => entry.textContent.includes("Second agent"));
      if (!button) return false;
      button.click();
      return true;
    });
    await shows(".composer-model-trigger", "Alternative model");
    await shows('.composer-footer-permission[data-mode="approve-for-me"]:enabled', "自动");
    assert.equal(await count("runtime.codexPermissionPresets"), legacyProbeBefore,
      "drafts with a permission_preset catalog must not also probe the legacy RPC");
    // The Codex Agent default must not leak when the draft targets another runtime.
    await click(".composer-model-trigger");
    await until(() => Boolean(document.querySelector(".composer-model-picker:popover-open")));
    await click('.composer-model-picker [role="tab"][aria-label="Antigravity"]');
    await click(".picker-model-row [role=option] .picker-model-name", "Gemini 4 Neon");
    await until(() => {
      const trigger = document.querySelector('.composer-model-picker__footer [data-composer-permissions-trigger]');
      return Boolean(trigger && trigger.getAttribute("data-mode") !== "approve-for-me");
    });
    await closeModelPicker();
    await until(() => {
      const el = document.querySelector(".composer-footer-permission");
      return Boolean(el && !el.disabled && el.getAttribute("data-mode") !== "approve-for-me");
    });
    assert.notEqual(await page(() => document.querySelector(".composer-footer-permission")?.textContent?.trim()), "自动",
      "a Codex Agent default must not become the default of another runtime draft");
    await click(".composer-model-trigger");
    await until(() => Boolean(document.querySelector(".composer-model-picker:popover-open")));
    await click('.composer-model-picker [role="tab"][aria-label="Codex"]');
    await click(".picker-model-row [role=option] .picker-model-name", "Fixture model");
    await closeModelPicker();
    await shows('.composer-footer-permission[data-mode="approve-for-me"]:enabled', "自动");
    await click(".composer-footer-permission");
    await exists("[data-composer-permissions] [role=menuitemradio]");
    assert.deepEqual(await page(() => [...document.querySelectorAll("[data-composer-permissions] [role=menuitemradio]")]
      .map((item) => ({
        label: item.getAttribute("aria-label"),
        elevated: item.hasAttribute("data-elevated"),
      }))), [
      { label: "需审批", elevated: false },
      { label: "自动接受编辑", elevated: false },
      { label: "自动", elevated: false },
      { label: "完全访问", elevated: true },
      { label: "Turbo", elevated: true },
    ]);
    await page(() => {
      const target = document.querySelector('[data-composer-permissions] [role="menuitemradio"][aria-label="Turbo"]');
      target?.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
    });
    await shows("[data-composer-permissions]", "Catalog future preset");
    await press("Escape");
    await until(() => !document.querySelector("[data-composer-permissions]"));
    // Following the Agent default sends no explicit override; the daemon applies it.
    await fill(field, "Follow the Codex Agent default");
    const codexDefaultBefore = await count("session.create");
    await click(".composer-send-actions .send-button");
    await until((n) => window.fixture.calls.filter((call) => call.method === "session.create").length > n,
      codexDefaultBefore);
    const codexDefaultCreate = await lastCall("session.create");
    assert.equal(codexDefaultCreate.agentId, "secondary");
    assert.equal(codexDefaultCreate.codexOptions?.permissionPreset, undefined);
    await until(() => !document.querySelector(".composer-shell--standalone > .todo-conversation-status")?.innerText.includes("发送中"));
    await value(field, "");
    // An explicit draft choice overrides the Agent default.
    await click(".composer-footer-permission");
    await click('[data-composer-permissions] [role="menuitemradio"][aria-label="Turbo"]');
    await shows('.composer-footer-permission[data-mode="turbo"]:enabled', "Turbo");
    // Switching Agents must not carry the explicit high-permission draft over.
    await click(".composer-agent-trigger");
    await until(() => {
      const button = [...document.querySelectorAll(".composer-agent-picker [role=option]")]
        .find((entry) => entry.textContent.includes("Team agent"));
      if (!button) return false;
      button.click();
      return true;
    });
    await shows(".composer-model-trigger", "Fixture model");
    await until(() => {
      const el = document.querySelector(".composer-footer-permission");
      return Boolean(el && !el.disabled && el.getAttribute("data-mode") !== "turbo");
    });
    assert.equal(await page(() => document.querySelector(".composer-footer-permission")?.textContent?.trim()),
      "运行时默认");
    await click(".composer-agent-trigger");
    await until(() => {
      const button = [...document.querySelectorAll(".composer-agent-picker [role=option]")]
        .find((entry) => entry.textContent.includes("Second agent"));
      if (!button) return false;
      button.click();
      return true;
    });
    await shows('.composer-footer-permission[data-mode="approve-for-me"]:enabled', "自动");
    await click(".composer-footer-permission");
    await click('[data-composer-permissions] [role="menuitemradio"][aria-label="Turbo"]');
    await shows('.composer-footer-permission[data-mode="turbo"]:enabled', "Turbo");
    await fill(field, "Use the catalog permission preset once");
    const codexExplicitBefore = await count("session.create");
    await click(".composer-send-actions .send-button");
    await until((n) => window.fixture.calls.filter((call) => call.method === "session.create").length > n,
      codexExplicitBefore);
    const codexExplicitCreate = await lastCall("session.create");
    assert.equal(codexExplicitCreate.agentId, "secondary");
    assert.equal(codexExplicitCreate.codexOptions.permissionPreset, "turbo");
    await until(() => !document.querySelector(".composer-shell--standalone > .todo-conversation-status")?.innerText.includes("发送中"));
    // An explicit empty permission_preset choice list is a native answer: no
    // legacy fallback and no permission menu.
    await click("nav button", "agents");
    await page(() => { window.fixture.codexPermissionChoices = []; });
    const catalogBeforeEmpty = await count("runtime.conversationCatalog");
    const legacyBeforeEmpty = await count("runtime.codexPermissionPresets");
    await click("nav button", "draft");
    await until((n) => window.fixture.calls.slice(n).some((call) =>
      call.method === "runtime.conversationCatalog" && call.params.agentId === "member" &&
      call.params.workspaceId === "repo"), catalogBeforeEmpty);
    await settleUi();
    assert.equal(await count("runtime.codexPermissionPresets"), legacyBeforeEmpty,
      "an explicit empty permission_preset catalog must not fall back to the legacy RPC");
    assert.equal(await page(() => Boolean(document.querySelector(".composer-footer-permission"))), false,
      "an empty native permission_preset catalog hides the permission menu");
    await page(() => {
      window.fixture.codexCatalogPermission = false;
      window.fixture.codexPermissionChoices = null;
      window.fixture.updateAgent("secondary", { defaultPermissionMode: undefined });
    });
    log("CONV-CODEX-CATALOG-PERMISSIONS");

    // CONV-DSH-AGENT-DEFAULT: Agent edit exposes the catalog's native presets,
    // details show the saved default and risk note, and new drafts inherit it
    // without sending an explicit session override.
    await page(() => {
      window.fixture.dshLaunchPermission = { currentValue: "workspace-write" };
      window.fixture.updateAgent("dsh-agent", {
        defaultPermissionMode: undefined,
        dshPermissionMode: undefined,
        permissions: { canWrite: true, canRunCommands: true, canNetwork: true, allowedMachines: ["local"] },
      });
    });
    await settleUi();
    await click("nav button", "agents");
    await shows(".settings-heading h1", "Agent 库");
    await shows(".settings-entity-heading", "DSH developer");
    await shows(".settings-data", "默认权限模式");
    await shows(".settings-data", "跟随运行时默认");
    await shows(".settings-entity-panel", "仅用于新会话和 Todo 自动开工。已有会话保留原权限。");
    const dshModeState = () => page(() => {
      const select = document.querySelector('select[aria-labelledby="dsh-permission-label"]');
      return select ? {
        value: select.value,
        options: [...select.options].map((option) => ({
          value: option.value,
          label: option.querySelector(".choice-option-label")?.textContent?.trim() || option.textContent.trim(),
          disabled: option.disabled,
        })),
      } : null;
    });
    await click(".settings-entity-heading button", "编辑");
    await shows(".modal h2", "编辑 Agent");
    await until(() => Boolean(document.querySelector('select[aria-labelledby="dsh-permission-label"]')));
    const initialDshMode = await dshModeState();
    assert.deepEqual(initialDshMode.options.map((option) => option.value), ["", "read-only", "workspace-write", "danger-full-access"]);
    assert.deepEqual(initialDshMode.options.map((option) => option.label), ["跟随运行时默认", "只读模式", "工作区访问", "完全访问"]);
    assert.equal(initialDshMode.value, "");
    assert.equal(initialDshMode.options.some((option) => option.disabled), false);
    const dshModalState = await page(() => ({
      text: document.querySelector(".modal")?.innerText ?? "",
      switches: [...document.querySelectorAll(".modal label.skill-row")].map((entry) => entry.innerText),
    }));
    assert.equal(dshModalState.switches.some((text) => /允许写文件|允许执行命令|允许访问网络/.test(text)), false,
      "Agent form must not show the legacy write/command/network switches");
    for (const removed of ["默认审批模式", "命令审批方式", "原生完全访问可在空闲会话底栏切换"]) {
      assert.equal(dshModalState.text.includes(removed), false, `Agent form must not show ${removed}`);
    }
    await page(() => {
      const select = document.querySelector('select[aria-labelledby="dsh-permission-label"]');
      select.value = "danger-full-access";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await shows(".modal", "高风险模式：将跳过权限确认或关闭沙箱，请仅在可信任务中使用。");
    await click(".modal-foot button", "保存");
    await until(() => !document.querySelector(".modal"));
    assert.equal((await lastCall("agent.update")).defaultPermissionMode, "danger-full-access");
    assert.equal(Object.hasOwn(await lastCall("agent.update"), "dshPermissionMode"), false);
    await until(() => {
      const dt = [...document.querySelectorAll(".settings-data dt")].find((el) => el.textContent.trim() === "默认权限模式");
      return dt?.nextElementSibling?.textContent?.trim() === "完全访问";
    });
    await shows(".settings-entity-panel", "高风险模式：将跳过权限确认或关闭沙箱，请仅在可信任务中使用。");
    await page(() => {
      localStorage.removeItem("agenta.acp.default:dsh:dsh-agent:repo");
      window.fixture.dshLaunchPermission = { currentValue: "workspace-write" };
    });
    await click("nav button", "dsh-draft");
    await shows('.composer-footer-permission[data-mode="danger-full-access"]:enabled', "完全访问");
    const agentDefaultCreate = await createDraftSession("Use the saved DSH Agent default");
    assert.equal(agentDefaultCreate.agentId, "dsh-agent");
    assert.equal(agentDefaultCreate.acpOptions, undefined,
      "the Agent default must not be sent as an explicit session override");
    await page(() => { window.fixture.dshLaunchPermission = null; });
    log("CONV-DSH-AGENT-DEFAULT");

    // CONV-ELICITATION: interactive authorization cards
    await click("nav button", "project");
    const setApproval = (approval) => page((value) => {
      window.fixture.update({ status: "waiting_approval", turnId: "elicitation-turn", pendingApproval: value });
    }, approval);
    const selectValue = (selector, value) => page((selector, value) => {
      const element = document.querySelector(selector);
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(element, value);
      element.dispatchEvent(new Event("change", { bubbles: true }));
    }, selector, value);
    const approvalOptions = [
      { id: "accept", label: "提交并允许", tone: "primary" },
      { id: "decline", label: "拒绝", tone: "danger" },
      { id: "cancel", label: "取消", tone: "default" },
    ];

    await setApproval({
      id: "elicit-simple", sessionId: "project", kind: "elicitation", title: "请求确认",
      detail: "Allow calendar access?", command: null, cwd: null,
      options: [
        { id: "accept", label: "本次允许", tone: "primary" },
        { id: "decline", label: "拒绝", tone: "danger" },
        { id: "cancel", label: "取消", tone: "default" },
      ],
      elicitation: {
        mode: "form", serverName: "calendar", rawMode: "form", url: null, fields: [], unsupportedReason: null,
      },
      createdAt: "2026-12-16T00:00:00Z",
    });
    await shows(".approval-card [data-approval-source]", "MCP · calendar");
    await shows(".approval-card h3", "请求确认");
    await shows(".approval-card .todo-approval-detail", "Allow calendar access?");
    await shows(".approval-actions", "本次允许");
    await shows(".approval-actions", "拒绝");
    await shows(".approval-actions", "取消");
    const simpleApprovals = await count("session.approve");
    await click(".approval-actions button", "本次允许");
    await until((previous) => window.fixture.calls.filter((call) => call.method === "session.approve").length > previous,
      simpleApprovals);
    assert.deepEqual(await lastCall("session.approve"), {
      sessionId: "project", approvalId: "elicit-simple", decision: "accept",
    });

    const elicitationFields = [
      { name: "name", label: "Name", kind: "string", required: true, minLength: 2, maxLength: 5, defaultValue: "Ada", options: [] },
      { name: "email", label: "Email", kind: "string", required: false, format: "email", options: [] },
      { name: "count", label: "Count", kind: "integer", required: true, minimum: 1, maximum: 3, defaultValue: 2, options: [] },
      { name: "enabled", label: "Enabled", kind: "boolean", required: false, defaultValue: true, options: [] },
      { name: "color", label: "Color", kind: "single_select", required: true, options: [
        { value: "blue", label: "Blue" }, { value: "red", label: "Red" },
      ] },
      { name: "tags", label: "Tags", kind: "multi_select", required: true, minItems: 1, maxItems: 2, options: [
        { value: "a", label: "Alpha" }, { value: "b", label: "Beta" },
      ] },
    ];
    await setApproval({
      id: "elicit-form", sessionId: "project", kind: "elicitation", title: "请求填写表单",
      detail: "Allow calendar access?", command: null, cwd: null, options: approvalOptions,
      elicitation: {
        mode: "form", serverName: "calendar", rawMode: "form", url: null,
        fields: elicitationFields, unsupportedReason: null,
      },
      createdAt: "2026-12-16T00:00:00Z",
    });
    await exists('.approval-elicitation-fields input[name="name"]');
    assert.equal(await page(() => document.querySelector('input[name="name"]').value), "Ada");
    assert.equal(await page(() => document.querySelector('input[name="count"]').value), "2");
    assert.equal(await page(() => document.querySelector('input[name="enabled"]').checked), true);
    assert.equal(await page(() => document.querySelector('select[name="color"]').value), "");
    assert.equal(await page(() => document.querySelector('select[name="color"] option').textContent), "请选择…");
    const beforeInvalid = await count("session.approve");
    await fill('input[name="name"]', "");
    await click(".approval-actions button", "提交并允许");
    await shows(".approval-card [role=alert]", "字段 Name 不能为空");
    assert.equal(await count("session.approve"), beforeInvalid);
    await fill('input[name="name"]', "Ada");
    await selectValue('select[name="color"]', "blue");
    await click(".approval-elicitation-fields label", "Alpha");
    await click(".approval-actions button", "提交并允许");
    await until((previous) => window.fixture.calls.filter((call) => call.method === "session.approve").length > previous,
      beforeInvalid);
    assert.deepEqual(await lastCall("session.approve"), {
      sessionId: "project", approvalId: "elicit-form", decision: "accept",
      content: { name: "Ada", count: 2, enabled: true, color: "blue", tags: ["a"] },
    });

    await setApproval({
      id: "elicit-retry", sessionId: "project", kind: "elicitation", title: "重试表单",
      detail: "Retry the calendar form.", command: null, cwd: null, options: approvalOptions,
      elicitation: {
        mode: "form", serverName: "calendar", rawMode: "form", url: null,
        fields: elicitationFields, unsupportedReason: null,
      },
      createdAt: "2026-12-16T00:00:00Z",
    });
    await exists('input[name="name"]');
    await fill('input[name="name"]', "Grace");
    await selectValue('select[name="color"]', "red");
    await click(".approval-elicitation-fields label", "Beta");
    await page(() => { window.fixture.fail["session.approve"] = 1; });
    await click(".approval-actions button", "提交并允许");
    await shows(".approval-actions [role=alert]", "无法提交审批决定");
    await shows(".approval-actions [role=alert]", "Fixture request failed");
    assert.equal(await page(() => document.querySelector('input[name="name"]').value), "Grace");
    assert.equal(await page(() => document.querySelector('select[name="color"]').value), "red");
    assert.equal(await page(() => [...document.querySelectorAll('input[name="tags"]')]
      .filter((input) => input.checked).map((input) => input.value).join(",")), "b");
    assert.equal(await page(() => document.querySelector(".approval-actions button").disabled), false);
    const afterFailure = await count("session.approve");
    await click(".approval-actions button", "提交并允许");
    await until((previous) => window.fixture.calls.filter((call) => call.method === "session.approve").length > previous,
      afterFailure);
    assert.deepEqual(await lastCall("session.approve"), {
      sessionId: "project", approvalId: "elicit-retry", decision: "accept",
      content: { name: "Grace", count: 2, enabled: true, color: "red", tags: ["b"] },
    });

    await setApproval({
      id: "elicit-decline", sessionId: "project", kind: "elicitation", title: "拒绝表单",
      detail: "Decline without filling the form.", command: null, cwd: null, options: approvalOptions,
      elicitation: {
        mode: "form", serverName: "calendar", rawMode: "form", url: null,
        fields: elicitationFields, unsupportedReason: null,
      },
      createdAt: "2026-12-16T00:00:00Z",
    });
    await fill('input[name="name"]', "");
    const beforeDecline = await count("session.approve");
    await click(".approval-actions button", "拒绝");
    await until((previous) => window.fixture.calls.filter((call) => call.method === "session.approve").length > previous,
      beforeDecline);
    assert.deepEqual(await lastCall("session.approve"), {
      sessionId: "project", approvalId: "elicit-decline", decision: "decline",
    });

    const authorizationUrl = "https://example.com/oauth/authorize?token=secret#frag";
    await setApproval({
      id: "elicit-url", sessionId: "project", kind: "elicitation", title: "请求完成授权",
      detail: "Open the authorization page.", command: null, cwd: null,
      options: [
        { id: "accept", label: "已完成授权", tone: "primary" },
        { id: "decline", label: "拒绝", tone: "danger" },
        { id: "cancel", label: "取消", tone: "default" },
      ],
      elicitation: {
        mode: "url", serverName: "calendar", rawMode: "url", url: authorizationUrl,
        fields: [], unsupportedReason: null,
      },
      createdAt: "2026-12-16T00:00:00Z",
    });
    await shows(".approval-card", "example.com/oauth/authorize");
    const urlCardText = await page(() => document.querySelector(".approval-card").innerText);
    assert.equal(urlCardText.includes("token=secret"), false);
    assert.equal(urlCardText.includes("#frag"), false);
    const opensBefore = await page(() => window.fixture.externalOpens.length);
    await click(".approval-card button", "打开授权链接");
    await until((previous) => window.fixture.externalOpens.length > previous, opensBefore);
    assert.equal(await page(() => window.fixture.externalOpens.at(-1)), authorizationUrl);
    const beforeUrlAccept = await count("session.approve");
    await click(".approval-actions button", "已完成授权");
    await until((previous) => window.fixture.calls.filter((call) => call.method === "session.approve").length > previous,
      beforeUrlAccept);
    assert.deepEqual(await lastCall("session.approve"), {
      sessionId: "project", approvalId: "elicit-url", decision: "accept",
    });

    await setApproval({
      id: "elicit-url-decline", sessionId: "project", kind: "elicitation", title: "再次授权",
      detail: "Open the authorization page again.", command: null, cwd: null,
      options: [
        { id: "accept", label: "已完成授权", tone: "primary" },
        { id: "decline", label: "拒绝", tone: "danger" },
        { id: "cancel", label: "取消", tone: "default" },
      ],
      elicitation: {
        mode: "url", serverName: "calendar", rawMode: "url", url: authorizationUrl,
        fields: [], unsupportedReason: null,
      },
      createdAt: "2026-12-16T00:00:00Z",
    });
    const beforeUrlDecline = await count("session.approve");
    await click(".approval-actions button", "拒绝");
    await until((previous) => window.fixture.calls.filter((call) => call.method === "session.approve").length > previous,
      beforeUrlDecline);
    assert.deepEqual(await lastCall("session.approve"), {
      sessionId: "project", approvalId: "elicit-url-decline", decision: "decline",
    });

    const unsupportedReason = "该请求包含不支持的字段：嵌套对象";
    await setApproval({
      id: "elicit-unsupported", sessionId: "project", kind: "elicitation", title: "请求授权",
      detail: unsupportedReason, command: null, cwd: null,
      options: [
        { id: "decline", label: "拒绝", tone: "danger" },
        { id: "cancel", label: "取消", tone: "default" },
      ],
      elicitation: {
        mode: "unsupported", serverName: "calendar", rawMode: "object", url: null,
        fields: [], unsupportedReason,
      },
      createdAt: "2026-12-16T00:00:00Z",
    });
    await shows(".approval-card", unsupportedReason);
    const unsupportedText = await page(() => document.querySelector(".approval-card").innerText);
    assert.equal(unsupportedText.split(unsupportedReason).length - 1, 1);
    assert.equal(await page(() => [...document.querySelectorAll(".approval-actions button")]
      .some((button) => button.textContent.includes("提交并允许") || button.textContent.includes("本次允许"))), false);
    const beforeUnsupported = await count("session.approve");
    await click(".approval-actions button", "拒绝");
    await until((previous) => window.fixture.calls.filter((call) => call.method === "session.approve").length > previous,
      beforeUnsupported);
    assert.deepEqual(await lastCall("session.approve"), {
      sessionId: "project", approvalId: "elicit-unsupported", decision: "decline",
    });

    const questionFormFields = [
      { name: "question_1", label: "Where should this run?", kind: "single_select", required: false, options: [
        { value: "local", label: "Local machine", description: "Run in the local workspace." },
        { value: "remote", label: "Remote devbox", description: "Use the remote build machine." },
      ] },
      { name: "question_1_custom", label: "Other", kind: "string", required: false, options: [] },
      { name: "tags", label: "Checks", kind: "multi_select", required: false, options: [
        { value: "tests", label: "Unit tests", description: "Run unit tests." },
        { value: "lint", label: "Lint", description: "Run the linter." },
      ] },
    ];
    await setApproval({
      id: "elicit-question-form", sessionId: "project", kind: "elicitation", title: "Claude Code 向你提问",
      detail: "Choose how to proceed.", command: null, cwd: null,
      options: [
        { id: "accept", label: "提交回答", tone: "primary" },
        { id: "decline", label: "跳过", tone: "danger" },
        { id: "cancel", label: "取消", tone: "default" },
      ],
      elicitation: {
        mode: "form", serverName: null, rawMode: "form", url: null,
        fields: questionFormFields, unsupportedReason: null,
      },
      createdAt: "2026-12-16T00:00:00Z",
    });
    await shows(".approval-card h3", "Claude Code 向你提问");
    await shows(".approval-actions", "提交回答");
    await shows(".approval-actions", "跳过");
    const descriptions = await page(() => [...document.querySelectorAll(
      ".approval-elicitation-fields .approval-elicitation-option-description"
    )].map((node) => node.innerText.trim()));
    for (const description of ["Run in the local workspace.", "Use the remote build machine.", "Run unit tests."]) {
      assert.ok(descriptions.includes(description), JSON.stringify(descriptions));
    }
    assert.equal(await page(() => Boolean(document.querySelector('.approval-elicitation-fields select[name="question_1"]'))), false,
      "Options with descriptions render as an inline radio group instead of a select");
    await click(".approval-elicitation-fields label", "Remote devbox");
    await click(".approval-elicitation-fields label", "Lint");
    const beforeQuestionAccept = await count("session.approve");
    await click(".approval-actions button", "提交回答");
    await until((previous) => window.fixture.calls.filter((call) => call.method === "session.approve").length > previous,
      beforeQuestionAccept);
    assert.deepEqual(await lastCall("session.approve"), {
      sessionId: "project", approvalId: "elicit-question-form", decision: "accept",
      content: { question_1: "remote", tags: ["lint"] },
    });
    log("CONV-ELICITATION");

    // CONV-ANTIGRAVITY-EXISTING-FULL-ACCESS: the bottom-bar mode menu reconnects an
    // idle existing Antigravity session into and out of native-full-access.
    await click("nav button", "project");
    const existingAgModes = [
      { value: "default", name: "Default" },
      { value: "accept-edits", name: "Accept edits" },
      { value: "auto", name: "Auto" },
    ];
    const existingAgOptions = (mode, modes = existingAgModes) => [
      { id: "thought_level", category: "thought_level", name: "Thinking Level", currentValue: "high",
        choices: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
      { id: "mode", category: "mode", name: "Mode", currentValue: mode, choices: modes },
    ];
    const nativeFullAccessChoice = { value: "native-full-access", name: "完全访问" };
    const setExistingAgSession = (changes, modes = existingAgModes) => page((changes, options) => {
      window.fixture.update({
        runtime: "antigravity", model: "gemini-4-neon", effort: "high", reasoningEffort: "high",
        agentId: "antigravity-agent", groupId: "antigravity-team", codexOptions: null,
        nativeSessionId: "native-ag-existing", status: "waiting_input", turnId: null, pendingApproval: null,
        acpOptions: [{ configId: "mode", value: "default" }], ...changes,
      });
      window.fixture.event("status", { composer: {
        options, permissionMode: "default", permissionModeConfigId: "mode",
      } });
    }, changes, existingAgOptions("default", modes));
    const reportExistingAgMode = (mode, modes = existingAgModes) => page((options, mode) => {
      window.fixture.event("status", { composer: {
        options, permissionMode: mode, permissionModeConfigId: "mode",
      } });
    }, existingAgOptions(mode, modes), mode);
    const mountExistingAgSession = async () => {
      const catalogBefore = await count("runtime.conversationCatalog");
      await click("nav button", "other");
      await click("nav button", "project");
      await exists('.composer-footer-permission[data-mode="default"]:enabled');
      await until((n) => window.fixture.calls.filter((call) => call.method === "runtime.conversationCatalog").length > n,
        catalogBefore);
      await settleUi();
    };
    const permissionUsable = async (label) => {
      const disabled = await page(() => document.querySelector(".composer-footer-permission")?.disabled ?? true);
      if (disabled) return false;
      await click(".composer-footer-permission");
      await exists("[data-composer-permissions] [role=menuitemradio]");
      const usable = await page((label) => {
        const item = [...document.querySelectorAll("[data-composer-permissions] [role=menuitemradio]")]
          .find((entry) => entry.getAttribute("aria-label") === label);
        return Boolean(item && item.getAttribute("aria-disabled") !== "true" && !item.hasAttribute("data-disabled"));
      }, label);
      await press("Escape");
      await until(() => !document.querySelector("[data-composer-permissions]"));
      return usable;
    };
    const choosePermission = async (label, previousConfigure) => {
      await click(".composer-footer-permission");
      await until((label) => {
        const item = [...document.querySelectorAll("[data-composer-permissions] [role=menuitemradio]")]
          .find((entry) => entry.getAttribute("aria-label") === label);
        if (!item || item.getAttribute("aria-disabled") === "true" || item.hasAttribute("data-disabled")) return false;
        item.click();
        return true;
      }, label);
      await until((n) => window.fixture.calls.filter((call) => call.method === "session.configureAcpOption").length > n,
        previousConfigure);
    };

    await setAcpModeChoices([...existingAgModes, nativeFullAccessChoice]);
    await setExistingAgSession({});
    await mountExistingAgSession();
    const existingSwitchBefore = {
      send: await count("session.send"), create: await count("session.create"),
      configure: await count("session.configureAcpOption"),
    };
    assert.equal(await permissionUsable("完全访问"), true,
      "catalog capability enables native-full-access for an idle existing session");
    await page(() => window.fixture.update({ status: "running", turnId: "ag-existing-busy" }));
    await settleUi();
    assert.equal(await permissionUsable("完全访问"), false,
      "a running session cannot reconnect into native-full-access");
    await page(() => window.fixture.update({ status: "waiting_input", turnId: null }));
    await settleUi();
    await choosePermission("完全访问", existingSwitchBefore.configure);
    assert.deepEqual(await lastCall("session.configureAcpOption"), {
      sessionId: "project", configId: "mode", value: "native-full-access",
    });
    await reportExistingAgMode("native-full-access", [...existingAgModes, nativeFullAccessChoice]);
    await shows('.composer-footer-permission[data-mode="native-full-access"]:enabled', "完全访问");
    assert.equal(await count("session.send"), existingSwitchBefore.send);
    assert.equal(await count("session.create"), existingSwitchBefore.create);

    await page(() => window.fixture.update({ status: "running", turnId: "ag-existing-busy-native" }));
    await settleUi();
    assert.equal(await permissionUsable("需审批"), false,
      "a running native-full-access session cannot reconnect to leave it");
    await page(() => window.fixture.update({
      status: "waiting_approval", turnId: "ag-existing-approval",
      pendingApproval: {
        id: "ag-existing-approval", sessionId: "project", kind: "command", title: "需要批准：执行命令",
        detail: "Fixture permission", command: "echo fixture", cwd: "/fixture",
        options: [{ id: "accept", label: "允许", tone: "primary" }, { id: "decline", label: "拒绝", tone: "danger" }],
        createdAt: "2026-12-04T08:00:00Z",
      },
    }));
    await shows(".approval-card", "Fixture permission");
    await settleUi();
    assert.equal(await permissionUsable("需审批"), false,
      "a pending approval blocks reconnecting to leave native-full-access");
    assert.equal(await count("session.configureAcpOption"), existingSwitchBefore.configure + 1);

    await page(() => window.fixture.update({ status: "waiting_input", turnId: null, pendingApproval: null }));
    await settleUi();
    await choosePermission("需审批", existingSwitchBefore.configure + 1);
    assert.deepEqual(await lastCall("session.configureAcpOption"), {
      sessionId: "project", configId: "mode", value: "default",
    });
    assert.equal(await count("session.configureAcpOption"), existingSwitchBefore.configure + 2);
    await reportExistingAgMode("default");
    await shows('.composer-footer-permission[data-mode="default"]:enabled', "需审批");
    assert.equal(await count("session.send"), existingSwitchBefore.send);
    assert.equal(await count("session.create"), existingSwitchBefore.create);

    await setAcpModeChoices(existingAgModes);
    await setExistingAgSession({});
    await mountExistingAgSession();
    assert.equal(await permissionUsable("完全访问"), false,
      "without the catalog mode choice, native-full-access is unavailable");
    await setAcpModeChoices([...existingAgModes, nativeFullAccessChoice]);
    await setExistingAgSession({ status: "failed" });
    await page(() => window.fixture.event("status", { composer: {
      options: [{ id: "thought_level", category: "thought_level", name: "Effort",
        currentValue: "high", choices: [{ value: "high", name: "High" }] }],
    } }));
    await mountExistingAgSession();
    assert.equal(await permissionUsable("完全访问"), true,
      "a dormant session with partial metadata still gets the native catalog");
    await setExistingAgSession({ nativeSessionId: null });
    await mountExistingAgSession();
    assert.equal(await permissionUsable("完全访问"), false,
      "without a native session ID, native-full-access is unavailable");

    await setExistingAgSession({ status: "failed", nativeSessionId: null,
      acpOptions: [{ configId: "mode", value: "native-full-access" }] });
    await reportExistingAgMode("native-full-access", [...existingAgModes, nativeFullAccessChoice]);
    await shows('.composer-footer-permission[data-mode="native-full-access"]:enabled', "完全访问");
    assert.equal(await permissionUsable("需审批"), true,
      "a failed launch can drop native-full-access even before it obtained an id");
    await page(() => {
      window.fixture.update({ acpOptions: null });
      window.fixture.event("status", { composer: { options: [], permissionMode: null } });
    });
    await until(() => !document.querySelector('.composer-footer-permission[data-mode="native-full-access"]'));

    const providerFullAccessModes = [
      ...existingAgModes,
      { value: "full-access", name: "Full access" },
    ];
    await setAcpModeChoices(providerFullAccessModes);
    await setExistingAgSession({ status: "running", turnId: "ag-provider-full-access" }, providerFullAccessModes);
    await mountExistingAgSession();
    const providerSwitchBefore = await count("session.configureAcpOption");
    assert.equal(await permissionUsable("完全访问"), true,
      "the provider's own full-access mode stays available while the session is busy");
    await choosePermission("完全访问", providerSwitchBefore);
    assert.deepEqual(await lastCall("session.configureAcpOption"), {
      sessionId: "project", configId: "mode", value: "full-access",
    });
    assert.equal(await count("session.configureAcpOption"), providerSwitchBefore + 1);
    await reportExistingAgMode("full-access", providerFullAccessModes);
    await shows('.composer-footer-permission[data-mode="full-access"]:enabled', "完全访问");
    assert.equal(await count("session.send"), existingSwitchBefore.send);
    assert.equal(await count("session.create"), existingSwitchBefore.create);

    for (const nativeMode of [
      { value: "turbo", name: "Turbo", switchScope: "hot", elevated: true },
      { value: "bypassPermissions", name: "Bypass permissions", switchScope: "hot", elevated: true },
    ]) {
      const nativeModes = [...existingAgModes, nativeMode];
      await setAcpModeChoices([...nativeModes, nativeFullAccessChoice]);
      await setExistingAgSession({ status: "interrupted", nativeSessionId: "native-ag-dormant" }, nativeModes);
      await mountExistingAgSession();
      await click(".composer-footer-permission");
      await exists("[data-composer-permissions] [role=menuitemradio]");
      const labels = await page(() => [...document.querySelectorAll("[data-composer-permissions] [role=menuitemradio]")]
        .map((item) => item.getAttribute("aria-label")));
      assert.equal(labels.length, 4,
        `native ${nativeMode.value} must not be joined by a synthesized native-full-access choice`);
      if (nativeMode.value === "turbo") assert.equal(labels.includes("Turbo"), true);
      await press("Escape");
      await until(() => !document.querySelector("[data-composer-permissions]"));
      const beforeNative = await count("session.configureAcpOption");
      await choosePermission(nativeMode.value === "turbo" ? "Turbo" : "完全访问", beforeNative);
      assert.deepEqual(await lastCall("session.configureAcpOption"), {
        sessionId: "project", configId: "mode", value: nativeMode.value,
      });
    }
    log("CONV-ANTIGRAVITY-EXISTING-FULL-ACCESS");

    // CONV-TURN-NAVIGATOR: markers map to turns; previews, jumps, reading position and isolation.
    await click("nav button", "other");
    await shows(".transcript-rows", "Other prompt");
    const longPath = "/Users/bytedance/Documents/agenta/app/src/components/chat/fixtures/nested/TurnNavigatorLongPathFixture.tsx";
    const turns = await page((longPath) => ["First", "Second", "Middle", "Long", "Fifth", "Sixth"].map((label, index) => {
      const prompt = index === 3 ? "Inspect the long path " + longPath : label + " turn question";
      const reply = index === 3 ? "Checked the long path " + longPath : label + " turn reply with enough detail to wrap across the transcript.";
      const user = window.fixture.event("user_message", {}, { text: prompt }, true, "other");
      window.fixture.event("assistant_message", { turnId: "turn-nav-" + user.seq }, { text: reply }, true, "other");
      return { seq: user.seq, prompt, reply };
    }), longPath);
    await shows(".transcript-rows", turns.at(-1).reply);
    const waitMapped = (count, excluded) => until((count, excluded) => {
      const buttons = [...document.querySelectorAll(".turn-navigator button[data-turn-seq]")], rows = [...document.querySelectorAll(".transcript-rows .event.user[data-message-seq]")];
      return buttons.length > 0 && buttons.length === rows.length && (count == null || buttons.length === count) &&
        buttons.every((button, index) => button.dataset.turnSeq === rows[index].dataset.messageSeq) &&
        buttons.filter((button) => button.getAttribute("aria-current") === "true").length === 1 &&
        (excluded == null || !buttons.some((button) => button.dataset.turnSeq === String(excluded)));
    }, count, excluded);
    const navState = () => page(() => ({
      top: document.querySelector(".event-log")?.scrollTop ?? -1,
      active: Number(document.querySelector('.turn-navigator button[aria-current="true"]')?.dataset.turnSeq),
      seqs: [...document.querySelectorAll(".turn-navigator button[data-turn-seq]")].map((button) => Number(button.dataset.turnSeq)),
    }));
    const waitActive = (seq) => until((seq) => document.querySelector(`.turn-navigator button[data-turn-seq="${seq}"]`)?.getAttribute("aria-current") === "true", seq);
    await waitMapped(turns.length + 1, null);
    await waitActive(turns.at(-1).seq);
    const previewState = (texts) => until((texts) => {
      const el = document.querySelector(".turn-navigator-preview"), shown = Boolean(el?.getClientRects().length);
      return texts.length ? shown && texts.every((text) => (el.textContent ?? "").includes(text)) : !shown;
    }, texts);
    // Keep keyboard focus inside the hidden fixture without focusing the desktop.
    win.webContents.debugger.attach("1.3");
    await win.webContents.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
    const beforeHover = await navState();
    const hoverSeq = await page((seq) => {
      const button = document.querySelector(`.turn-navigator button[data-turn-seq="${seq}"]`);
      const r = button.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      hit?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      return hit?.closest("[data-turn-seq]")?.dataset.turnSeq;
    }, turns[3].seq);
    assert.equal(hoverSeq, String(turns[3].seq));
    await previewState([turns[3].prompt, turns[3].reply]);
    const afterHover = await navState();
    assert.deepEqual({ top: afterHover.top, active: afterHover.active }, { top: beforeHover.top, active: turns.at(-1).seq }, "hover must not navigate");
    await page(() => document.querySelector(".turn-navigator-turn.is-previewed")
      .dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body })));
    await previewState([]);
    await page((selector) => document.querySelector(selector)?.focus({ preventScroll: true }), `.turn-navigator button[data-turn-seq="${turns[1].seq}"]`);
    await previewState([turns[1].prompt, turns[1].reply]);
    assert.equal((await navState()).top, beforeHover.top, "focus must not jump");
    await page(() => document.activeElement?.blur());
    const clickTurn = (seq) => page((selector) => document.querySelector(selector)?.click(), `.turn-navigator button[data-turn-seq="${seq}"]`);
    const located = (seq) => until((seq) => {
      const log = document.querySelector(".event-log"), row = log?.querySelector(`article.transcript-message[data-message-seq="${seq}"]`);
      const active = document.querySelector('.turn-navigator button[aria-current="true"]');
      if (!log || !row || active?.dataset.turnSeq !== String(seq)) return false;
      const lr = log.getBoundingClientRect(), rr = row.getBoundingClientRect();
      return rr.top >= lr.top - 2 && rr.top <= lr.top + lr.height * 0.55 && rr.bottom > lr.top + 20;
    }, seq);
    await clickTurn(turns[0].seq); await located(turns[0].seq);
    const firstTop = (await navState()).top;
    await clickTurn(turns[2].seq); await located(turns[2].seq);
    const middleTop = (await navState()).top;
    assert.ok(middleTop > firstTop + 40, `middle turn should move down: ${firstTop} -> ${middleTop}`);
    const appended = await page(() => {
      const user = window.fixture.event("user_message", {}, { text: "Appended turn question" }, true, "other");
      window.fixture.event("assistant_message", {}, { text: "Appended turn reply" }, true, "other");
      return user.seq;
    });
    await shows(".transcript-rows", "Appended turn reply");
    await page(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const afterAppend = await navState();
    assert.ok(Math.abs(afterAppend.top - middleTop) <= 2, "appended messages must not steal reading position");
    assert.equal(afterAppend.active, turns[2].seq, "appended turn must not replace the current turn");
    // Simulate a composer growing before the restored scroll event is delivered.
    await page(() => {
      const view = document.querySelector("main");
      document.querySelector(".transcript-jump").click();
      view.style.height = (view.clientHeight - 60) + "px";
    });
    await until(() => { const log = document.querySelector(".event-log");
      return Boolean(log && log.scrollHeight - log.scrollTop - log.clientHeight < 4); });
    await waitActive(appended);
    await page(() => { document.querySelector("main").style.height = "92vh"; });
    await click("nav button", "project");
    await waitMapped(undefined, appended);
    const projectOnlySeq = (await navState()).seqs.at(-1);
    await click("nav button", "other");
    await waitMapped(undefined, projectOnlySeq);
    await waitActive(appended);
    // Long histories scroll within the rail. Navigating the rail itself must not move the log.
    await page(() => {
      for (let i = 1; i <= 40; i++) window.fixture.event("user_message", {}, { text: "More question " + i }, true, "other");
    });
    await shows(".transcript-rows", "More question 40");
    await waitMapped(turns.length + 42, null);
    const last = (await navState()).seqs.at(-1);
    await waitActive(last);
    const bottom = (await navState()).top;
    await page(() => {
      const marker = document.querySelector('.turn-navigator button[aria-current="true"]');
      marker.focus({ preventScroll: true });
      marker.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }));
    });
    await previewState(["Other prompt"]);
    assert.equal((await navState()).top, bottom);
    await page(() => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
    await waitActive((await navState()).seqs[0]);
    assert.ok((await navState()).top < 80);
    win.webContents.debugger.detach();
    log("CONV-TURN-NAVIGATOR");

    await click("nav button", "history");
    await shows(".transcript-rows", "Latest question");
    await page(() => { document.querySelector(".event-log").scrollTop = 0; });
    await settleUi();
    await click(".transcript-history button", "加载上一轮");
    await shows(".transcript-rows", "Previous real question");
    await waitActive(5);
    const previousOffset = () => page(() => {
      const log = document.querySelector(".event-log");
      return log.querySelector('article.event.user[data-message-seq="5"]').getBoundingClientRect().top
        - log.getBoundingClientRect().top;
    });
    await settleUi();
    assert.ok(Math.abs(await previousOffset() - 10) < 2, "Jump to the nearest prompt, not the top of a fetched page");
    assert.deepEqual(await page(() => window.fixture.calls.filter(({method,params}) =>
      method === "session.events" && params.sessionId === "history" && params.beforeSeq
    ).map(({params}) => params.beforeSeq)), [9, 7]);
    await page(() => window.fixture.event("assistant_message", {}, { text: "Live update" }, true, "history"));
    await shows(".transcript-rows", "Live update");
    await settleUi();
    assert.ok(Math.abs(await previousOffset() - 10) < 2, "New replies must not pull the reader back down");
    await click(".transcript-history button", "加载全部轮次");
    await shows(".transcript-rows", "Original question");
    assert.equal(await page(() => document.querySelector(".transcript-history") === null), true);
    log("CONV-PREVIOUS-TURN");

    // CONV-PERMISSION-MODE-SEMANTICS: runtime bootstrap mode options paint the
    // first frame while the catalog request is pending, provider plan modes
    // drive title/icon semantics in both languages, and command-free catalogs
    // are requested for Codex and Agent settings.
    await page(() => {
      window.fixture.acpModeChoices = [
        { value: "default", name: "Default", description: "Ask before edits and commands, per your permission settings.", switchScope: "hot", elevated: false },
        { value: "accept-edits", name: "Accept edits", description: "Approve file edits in the workspace without asking.", switchScope: "hot", elevated: false },
        { value: "auto", name: "Auto", description: "Approve edits and safe commands; ask before irreversible actions.", switchScope: "hot", elevated: false },
        { value: "plan", name: "Plan", description: "Draft a plan before editing.", switchScope: "hot", elevated: false },
        { value: "native-full-access", name: "完全访问（Turbo / 跳过确认）", description: "Start with --dangerously-skip-permissions.", switchScope: "reconnect_idle", elevated: true },
      ];
      window.fixture.codexCatalogPermission = true;
      window.fixture.codexPermissionChoices = [
        { value: "ask-for-approval", name: "需审批", switchScope: "hot", elevated: false },
        { value: "auto-accept-edits", name: "自动接受编辑", switchScope: "hot", elevated: false },
        { value: "approve-for-me", name: "自动", switchScope: "hot", elevated: false },
        { value: "full-access", name: "完全访问", switchScope: "hot", elevated: true },
        { value: "read-only", name: "只读模式", switchScope: "hot", elevated: false },
      ];
      window.fixture.dshLaunchPermission = {
        currentValue: "workspace-write",
        choices: [
          { value: "read-only", name: "只读", switchScope: "launch_only", elevated: false },
          { value: "workspace-write", name: "工作区访问", switchScope: "launch_only", elevated: false },
          { value: "danger-full-access", name: "完全访问", switchScope: "launch_only", elevated: true },
        ],
      };
      const runtimes = window.fixture.snapshot.runtimes;
      runtimes.find((entry) => entry.kind === "antigravity").permissionModeOption = {
        id: "mode", name: "Mode", currentValue: "auto",
        choices: [
          { value: "default", name: "Default", description: "执行命令和修改文件前询问。", switchScope: "hot", elevated: false },
          { value: "auto", name: "Auto", description: "自动批准常规操作。", switchScope: "hot", elevated: false },
          { value: "plan", name: "Plan", description: "先制定计划。", switchScope: "hot", elevated: false },
          { value: "fallback-only", name: "Fallback only", description: "Bootstrap fallback mode.", switchScope: "hot", elevated: false },
          { value: "native-full-access", name: "完全访问", description: "跳过确认运行。", switchScope: "reconnect_idle", elevated: true },
        ],
      };
      runtimes.find((entry) => entry.kind === "codex").permissionModeOption = {
        id: "permission_preset", name: "权限模式", currentValue: null,
        choices: [
          { value: "ask-for-approval", name: "需审批", switchScope: "hot", elevated: false },
          { value: "full-access", name: "完全访问", switchScope: "hot", elevated: true },
          { value: "instant-only", name: "Instant only", switchScope: "hot", elevated: false },
        ],
      };
      runtimes.find((entry) => entry.kind === "dsh").permissionModeOption = {
        id: "dsh-launch-permission", name: "权限", currentValue: "workspace-write",
        choices: [
          { value: "read-only", name: "只读", switchScope: "launch_only", elevated: false },
          { value: "workspace-write", name: "工作区访问", switchScope: "launch_only", elevated: false },
          { value: "danger-full-access", name: "完全访问", switchScope: "launch_only", elevated: true },
        ],
      };
      for (const key of [
        "agenta.acp.default:antigravity:antigravity-agent:repo",
        "agenta.codex.recent:member",
        "agenta.codex.default:member:repo",
      ]) localStorage.removeItem(key);
      for (const agent of window.fixture.snapshot.agents) {
        agent.archived ??= false;
        agent.title ??= "";
        agent.description ??= "";
        agent.avatar ??= "";
        agent.color ??= "#0a84ff";
        agent.codexAccountId ??= null;
        agent.reasoningEffort ??= agent.effort;
        agent.approvalReviewer ??= "user";
        agent.defaultPermissionMode ??= null;
        agent.systemPrompt ??= "";
        agent.skills ??= [];
        agent.skillIsolation ??= false;
        agent.inheritGlobalMemory ??= true;
        agent.bot ??= null;
        agent.createdAt ??= "2026-12-04T08:00:00Z";
        agent.updatedAt ??= "2026-12-04T08:00:00Z";
      }
      window.fixture.publish({ type: "bootstrap", bootstrap: window.fixture.snapshot });
    });
    await settleUi();
    const setLanguage = (language) => page((language) => {
      const raw = JSON.parse(localStorage.getItem("agenta.interface-preferences") || "{}");
      localStorage.setItem("agenta.interface-preferences", JSON.stringify({ ...raw, language }));
      window.dispatchEvent(new StorageEvent("storage", { key: "agenta.interface-preferences" }));
    }, language);
    const measureFirstPermissionFrame = async (navLabel) => {
      await page((navLabel) => {
        window.__instantPermissionFrame = -1;
        const start = performance.now();
        const tick = () => {
          const trigger = document.querySelector(".composer-footer-permission");
          if (trigger && trigger.getClientRects().length > 0 && !trigger.disabled) {
            window.__instantPermissionFrame = performance.now() - start;
            return;
          }
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
        const button = [...document.querySelectorAll("nav button")]
          .find((entry) => entry.textContent.trim() === navLabel);
        if (!button) { window.__instantPermissionFrame = -2; return; }
        button.click();
      }, navLabel);
      await until(() => window.__instantPermissionFrame !== -1);
      return page(() => window.__instantPermissionFrame);
    };
    const permissionsMenuInfo = () => page(() => {
      const menu = document.querySelector("[data-composer-permissions]");
      if (!menu) return null;
      return {
        title: menu.firstElementChild?.textContent?.trim() ?? "",
        items: [...menu.querySelectorAll('[role="menuitemradio"]')].map((item) => ({
          label: item.getAttribute("aria-label"),
          icon: item.querySelector("svg")?.getAttribute("class") ?? "",
        })),
      };
    });
    const triggerInfo = () => page(() => {
      const trigger = document.querySelector(".composer-footer-permission");
      return trigger ? {
        text: trigger.textContent.trim(),
        mode: trigger.getAttribute("data-mode"),
        label: trigger.getAttribute("aria-label"),
        icon: trigger.querySelector("svg")?.getAttribute("class") ?? "",
      } : null;
    });
    const openModeMenu = async () => {
      await click(".composer-footer-permission");
      await exists("[data-composer-permissions]");
      return permissionsMenuInfo();
    };
    const closeModeMenu = async () => {
      await press("Escape");
      await until(() => !document.querySelector("[data-composer-permissions]"));
    };
    const composerInput = '[data-composer-input="true"]';
    const openSlashPanelTitle = async (command) => {
      await page((selector) => document.querySelector(selector)?.focus(), composerInput);
      await fill(composerInput, command);
      await press("Enter");
      await until(() => Boolean(document.querySelector(".composer-palette:popover-open .composer-palette__heading")));
      const title = await page(() =>
        document.querySelector(".composer-palette:popover-open .composer-palette__heading")?.textContent?.trim());
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (await page(() => !document.querySelector(".composer-palette:popover-open"))) break;
        await press("Escape");
        await settleUi();
      }
      await until(() => !document.querySelector(".composer-palette:popover-open"));
      await fill(composerInput, "");
      return title;
    };

    // Antigravity draft: pending catalog must not block the first frame.
    await click("nav button", "files");
    await until(() => !document.querySelector(".composer-footer-permission"));
    await page(() => { window.fixture.hold["runtime.conversationCatalog"] = true; });
    const acpFrameMs = await measureFirstPermissionFrame("antigravity-draft");
    assert.ok(acpFrameMs >= 0 && acpFrameMs < 50,
      `Antigravity permission bar should paint before catalog resolves within 50ms, got ${acpFrameMs}ms`);
    await waitCall("runtime.conversationCatalog");
    const acpCatalogParams = await lastCall("runtime.conversationCatalog");
    assert.equal(acpCatalogParams.agentId, "antigravity-agent");
    assert.equal(acpCatalogParams.includeCommands, undefined, "ACP catalog requests keep commands included by default");
    assert.equal(await page(() => Boolean(window.fixture.delayed["runtime.conversationCatalog"])), true);
    const acpTrigger = await triggerInfo();
    assert.equal(acpTrigger.mode, "auto");
    assert.equal(acpTrigger.text, "自动");
    assert.match(acpTrigger.label, /^模式 /);
    assert.match(acpTrigger.icon, /lucide-shield-check/);
    const acpMenu = await openModeMenu();
    assert.equal(acpMenu.title, "模式");
    assert.deepEqual(acpMenu.items.map((item) => item.label), ["需审批", "自动", "计划模式", "Fallback only", "完全访问"]);
    assert.match(acpMenu.items.find((item) => item.label === "计划模式").icon, /lucide-clipboard-list/,
      "plan mode uses the clipboard list icon");
    assert.match(acpMenu.items.find((item) => item.label === "完全访问").icon, /lucide-shield-off/,
      "native-full-access uses the shield-off icon");
    await page(() => document.querySelector('[data-composer-permissions] [role="menuitemradio"][aria-label="计划模式"]')?.click());
    await until(() => !document.querySelector("[data-composer-permissions]"));
    await shows('.composer-footer-permission[data-mode="plan"]:enabled', "计划模式");
    assert.match((await triggerInfo()).icon, /lucide-clipboard-list/);
    assert.equal(await openSlashPanelTitle("/mode"), "模式");
    await release("runtime.conversationCatalog");
    await until(() => !window.fixture.delayed["runtime.conversationCatalog"]);
    await settleUi();
    const acpAfterRelease = await triggerInfo();
    assert.equal(acpAfterRelease.mode, "plan", "catalog resolution must not overwrite an explicit draft selection");
    assert.equal(acpAfterRelease.text, "计划模式");
    const acpCatalogMenu = await openModeMenu();
    await until(() => ![...document.querySelectorAll('[data-composer-permissions] [role="menuitemradio"]')]
      .some((item) => item.getAttribute("aria-label") === "Fallback only"));
    const acpResolvedMenu = await permissionsMenuInfo();
    assert.equal(acpResolvedMenu.title, "模式");
    assert.equal(acpResolvedMenu.items.some((item) => item.label === "Fallback only"), false,
      "resolved catalog choices replace bootstrap fallback choices");
    assert.deepEqual(acpResolvedMenu.items.map((item) => item.label), ["需审批", "自动接受编辑", "自动", "计划模式", "完全访问（Turbo / 跳过确认）"]);
    await closeModeMenu();
    log("CONV-PERMISSION-ACP-INSTANT");

    // Codex draft: same first-frame path, but Codex keeps permissions wording
    // and must request the catalog without workspace commands.
    await click("nav button", "files");
    await until(() => !document.querySelector(".composer-footer-permission"));
    await page(() => { window.fixture.hold["runtime.conversationCatalog"] = true; });
    const codexFrameMs = await measureFirstPermissionFrame("draft");
    assert.ok(codexFrameMs >= 0 && codexFrameMs < 50,
      `Codex permission bar should paint before catalog resolves within 50ms, got ${codexFrameMs}ms`);
    await waitCall("runtime.conversationCatalog");
    const codexCatalogParams = await lastCall("runtime.conversationCatalog");
    assert.equal(codexCatalogParams.agentId, "member");
    assert.equal(codexCatalogParams.includeCommands, false, "Codex catalog requests skip workspace commands");
    const codexTrigger = await triggerInfo();
    assert.equal(codexTrigger.mode, "default");
    assert.equal(codexTrigger.text, "运行时默认");
    assert.match(codexTrigger.label, /^权限 /);
    const codexMenu = await openModeMenu();
    assert.equal(codexMenu.title, "权限");
    assert.deepEqual(codexMenu.items.map((item) => item.label), ["需审批", "完全访问", "Instant only"]);
    assert.match(codexMenu.items.find((item) => item.label === "完全访问").icon, /lucide-shield-off/);
    await page(() => document.querySelector('[data-composer-permissions] [role="menuitemradio"][aria-label="完全访问"]')?.click());
    await until(() => !document.querySelector("[data-composer-permissions]"));
    await shows('.composer-footer-permission[data-mode="full-access"]:enabled', "完全访问");
    assert.equal(await openSlashPanelTitle("/permissions"), "权限");
    await release("runtime.conversationCatalog");
    await until(() => !window.fixture.delayed["runtime.conversationCatalog"]);
    await settleUi();
    const codexAfterRelease = await triggerInfo();
    assert.equal(codexAfterRelease.mode, "full-access", "catalog resolution must not overwrite the explicit Codex preset");
    assert.equal(codexAfterRelease.text, "完全访问");
    const codexCatalogMenu = await openModeMenu();
    await until(() => ![...document.querySelectorAll('[data-composer-permissions] [role="menuitemradio"]')]
      .some((item) => item.getAttribute("aria-label") === "Instant only"));
    const codexResolvedMenu = await permissionsMenuInfo();
    assert.equal(codexResolvedMenu.title, "权限");
    assert.equal(codexResolvedMenu.items.some((item) => item.label === "Instant only"), false);
    assert.deepEqual(codexResolvedMenu.items.map((item) => item.label), ["需审批", "自动接受编辑", "自动", "完全访问", "只读模式"]);
    await closeModeMenu();
    log("CONV-PERMISSION-CODEX-INSTANT");

    // Agent settings: default-mode label follows plan availability and the
    // fallback option fills the selector before its catalog request resolves.
    await page(() => { window.fixture.hold["runtime.conversationCatalog"] = true; });
    await click("nav button", "agents");
    await until(() => Boolean(document.querySelector(".settings-entity-heading h2")));
    await until(() => [...document.querySelectorAll(".settings-data dt")]
      .some((entry) => entry.textContent.trim() === "默认权限模式"));
    await waitCall("runtime.conversationCatalog");
    const agentCatalogParams = await lastCall("runtime.conversationCatalog");
    assert.equal(agentCatalogParams.agentId, "dsh-agent");
    assert.equal(agentCatalogParams.includeCommands, false, "Agent settings catalog requests skip workspace commands");
    assert.equal(await page(() => Boolean(window.fixture.delayed["runtime.conversationCatalog"])), true);
    await release("runtime.conversationCatalog");
    await until(() => !window.fixture.delayed["runtime.conversationCatalog"]);
    await page(() => document.querySelector('.settings-entity-row[data-agent-id="antigravity-agent"]')?.click());
    await until(() => document.querySelector(".settings-entity-heading h2")?.textContent.includes("Antigravity developer"));
    await until(() => [...document.querySelectorAll(".settings-data dt")]
      .some((entry) => entry.textContent.trim() === "默认模式"));
    assert.equal(await page(() => [...document.querySelectorAll(".settings-data dt")]
      .some((entry) => entry.textContent.trim() === "默认权限模式")), false,
    "Antigravity Agent details use the Mode default label");
    await click(".settings-entity-actions button", "编辑");
    await exists('[role="dialog"]');
    await until(() => document.querySelector('[role="dialog"] [id$="-permission-label"]')?.textContent?.trim() === "默认模式");
    await click('[role="dialog"] .modal-foot button', "取消");
    await until(() => !document.querySelector('[role="dialog"]'));
    await page(() => document.querySelector('.settings-entity-row[data-agent-id="dsh-agent"]')?.click());
    await until(() => document.querySelector(".settings-entity-heading h2")?.textContent.includes("DSH developer"));
    await until(() => [...document.querySelectorAll(".settings-data dt")]
      .some((entry) => entry.textContent.trim() === "默认权限模式"));
    log("CONV-PERMISSION-AGENT-LABELS");

    // English mode/permission wording for conversation and Agent settings.
    await setLanguage("en");
    await click("nav button", "files");
    await until(() => !document.querySelector(".settings-entity-heading"));
    await click("nav button", "agents");
    await until(() => Boolean(document.querySelector(".settings-entity-heading h2")));
    await until(() => [...document.querySelectorAll(".settings-data dt")]
      .some((entry) => entry.textContent.trim() === "Default permission mode"));
    await page(() => document.querySelector('.settings-entity-row[data-agent-id="antigravity-agent"]')?.click());
    await until(() => document.querySelector(".settings-entity-heading h2")?.textContent.includes("Antigravity developer"));
    await until(() => [...document.querySelectorAll(".settings-data dt")]
      .some((entry) => entry.textContent.trim() === "Default mode"));
    await click("nav button", "draft");
    await until(() => document.querySelector(".composer-footer-permission")?.getAttribute("aria-label")?.startsWith("Permissions "));
    const englishCodexMenu = await openModeMenu();
    assert.equal(englishCodexMenu.title, "Permissions");
    await closeModeMenu();
    assert.equal(await openSlashPanelTitle("/permissions"), "Permissions");
    await click("nav button", "antigravity-draft");
    await until(() => document.querySelector(".composer-footer-permission")?.getAttribute("aria-label")?.startsWith("Mode "));
    const englishAcpMenu = await openModeMenu();
    assert.equal(englishAcpMenu.title, "Mode");
    assert.match(englishAcpMenu.items.find((item) => item.label === "Plan mode").icon, /lucide-clipboard-list/);
    assert.match(englishAcpMenu.items.find((item) => item.label.startsWith("Full access")).icon, /lucide-shield-off/);
    await closeModeMenu();
    assert.equal(await openSlashPanelTitle("/mode"), "Mode");
    console.log(`INSTANT-FIRST-FRAME acp=${acpFrameMs.toFixed(1)}ms codex=${codexFrameMs.toFixed(1)}ms`);
    log("CONV-PERMISSION-ENGLISH");

    await click("nav button", "files");
    await until(() => !document.querySelector(".composer-footer-permission"));
    await page(() => {
      window.fixture.hold["runtime.conversationCatalog"] = true;
      window.fixture.catalogUnavailable = true;
      window.fixture.updateAgent("antigravity-agent", { defaultPermissionMode: "native-full-access" });
    });
    await click("nav button", "antigravity-draft");
    await until(() => Boolean(window.fixture.delayed["runtime.conversationCatalog"]));
    await openModeMenu();
    await page(() => document.querySelector('[data-composer-permissions] [role="menuitemradio"][aria-label="Plan mode"]')?.click());
    await until(() => Boolean(document.querySelector('.composer-footer-permission[data-mode="plan"]')));
    await release("runtime.conversationCatalog");
    await settleUi();
    assert.equal((await triggerInfo()).mode, "plan", "a failed probe must preserve an explicit Plan selection");
    const beforePlan = await count("session.create");
    await fill(composerInput, "Keep Plan even if discovery failed");
    await click(".composer-send-actions .send-button");
    await until((n) => window.fixture.calls.filter((call) => call.method === "session.create").length > n, beforePlan);
    assert.ok((await lastCall("session.create")).acpOptions?.some((option) =>
      option.configId === "mode" && option.value === "plan"), "send must carry the selected Plan mode");
    log("CONV-PERMISSION-UNAVAILABLE");
  } finally {
    win.destroy();
  }
}

app.whenReady().then(run).then(() => {
  rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
  app.exit(0);
}).catch((error) => {
  console.error(error);
  rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
  app.exit(1);
});
