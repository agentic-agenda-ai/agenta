const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { app, BrowserWindow } = require("electron");

const profile = mkdtempSync(join(tmpdir(), "agenta-todo-agenda-"));
app.setPath("userData", profile);

function installFixture() {
  const now = new Date();
  const day = (offset, hour = 0) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset, hour).toISOString();
  const groupId = "agenda-group";
  const todo = (id, title, fields) => ({
    id, title, projectId: "personal", status: "ready", priority: "medium", quadrant: "urgent_important",
    description: "", doneWhen: "", progress: 0, temporaryWorkspace: true,
    tags: [], workspaceIds: [], plan: [], pullRequests: [], createdAt: day(-1), updatedAt: day(-1),
    ...fields,
  });
  const todos = [
    todo("alpha", "发布 ＳＤＫ", { priority: "urgent", assigneeAgentId: "agenda-agent", tags: ["移动端", "审核", "候选"],
      plan: [{ id: "step", title: "收集签名回执", status: "pending" }], plannedStartAt: day(0) }),
    todo("beta", "Beta", { groupId, tags: ["即将删除"], dueAt: day(0) }),
    todo("follow", "Follow-up fixture", { groupId, status: "in_progress", dueAt: day(1, 19) }),
    todo("tomorrow", "Midnight deadline", { dueAt: day(1) }),
    todo("paused", "Paused follow-up"),
    todo("completed", "Completed fixture", { projectId: "history", status: "done", dueAt: day(0) }),
    todo("archived", "Historic fixture", { projectId: "history", status: "archived", dueAt: day(1) }),
  ];
  const projects = [
    { id: "personal", name: "个人待办", isDefault: true, archived: false },
    { id: "empty", name: "空项目", archived: false },
    { id: "history", name: "历史项目", archived: true },
  ];
  const agent = {
    id: "agenda-agent", name: "Fixture agent", title: "", description: "", avatar: "", color: "#6783ca",
    runtime: "fake", model: "fake-smart", effort: "medium", approvalReviewer: "user", systemPrompt: "",
    skills: [], skillIsolation: false, bot: null, createdAt: day(-2), updatedAt: day(-2),
    permissions: { canWrite: false, canNetwork: false, canRunCommands: false, allowedMachines: [] },
  };
  const group = {
    id: groupId, name: "Agenda group", leadAgentId: agent.id, emoji: "", color: agent.color, description: "",
    grantedSkills: [], allowedWorkspaceIds: [], restrictWorkspaces: false, rules: [],
    permissions: { canWrite: false, canNetwork: false, canRunCommands: false },
    createdAt: day(-2), updatedAt: day(-2),
  };
  const session = (id, todoId, title, at) => ({
    id, todoId, title, agentId: agent.id, runtime: agent.runtime, model: agent.model, effort: agent.effort,
    groupId: null, membershipId: null, workspaceId: null, worktreePath: null, branch: null,
    status: "waiting_input", nativeSessionId: null, turnId: null, pendingApproval: null,
    unread: false, eventCount: 0, createdAt: at, updatedAt: at, lastEventAt: null, defaultApprovalReviewer: "user",
  });
  const origin = session("follow-origin", "follow", "Scheduled follow-up session", day(-2));
  const attentionSession = session("paused-question", "paused", "Follow-up question", day(-1));
  const sessions = [
    origin, session("follow-other", "follow", "Other session", day(-1)),
    { ...session("beta-unread", "beta", "Unread reply", day(-1)), unread: true },
    attentionSession,
    session("agenda-standalone", null, "Independent reply", day(-1)),
  ];
  const pendingActions = [{
    id: "paused-question-action", todoId: attentionSession.todoId, sessionId: attentionSession.id,
    title: "Agent 提问", detail: "确认跟进范围", status: "pending", action: { kind: "askUser" },
    autoAuthorized: false, createdAt: day(-1),
  }];
  let routines = ["follow", "paused", "completed", "archived"].map((todoId) => ({
    id: todoId, todoId, enabled: todoId !== "paused", nextRunAt: day(1), timezone: "UTC",
    title: "Check fixture", prompt: "Check progress", cadence: "once", firstRunAt: day(1),
    groupId: null, workspaceId: null, lastRunAt: null, lastTodoId: null, lastError: null,
    originSessionId: todoId === "follow" ? origin.id : null,
  }));
  const followup = routines.find((routine) => routine.todoId === "follow");
  const calls = [];
  const readCalls = [];
  const runtime = {
    kind: "antigravity", name: "Antigravity", available: true, adapterReady: true,
    version: "1.5.27", detail: "Fixture ACP", authStatus: "authenticated", loggedIn: true,
    models: [{ id: "gemini-pro", name: "Gemini Pro", efforts: [], isDefault: true }],
  };
  const quotaRequests = [];
  const quotaReplies = new Map();
  window.agendaFixture = { calls, readCalls, todoCalls: [], quotaRequests, deadline: day(1, 19), followup,
    finishQuota: (runtime) => quotaReplies.get(runtime)?.() };
  window.WebSocket = class {
    static CONNECTING = 0;
    static OPEN = 1;
    readyState = 0;

    constructor() {
      queueMicrotask(() => {
        this.readyState = 1;
        this.onopen?.();
      });
    }

    close() { this.readyState = 3; }

    send(message) {
      const { id, method, params } = JSON.parse(message);
      calls.push(method);
      const emit = (value) => this.onmessage?.({ data: JSON.stringify(value) });
      const reply = (result) => emit({ jsonrpc: "2.0", id, result });
      const invalidParams = (message) => emit({ jsonrpc: "2.0", id, error: { code: -32602, message } });
      switch (method) {
        case "app.bootstrap":
          window.agendaFixture.setAntigravityAuth = (authStatus) => {
            runtime.authStatus = authStatus;
            runtime.loggedIn = authStatus === "authenticated";
            emit({ type: "runtimes", runtimes: [runtime] });
          };
          window.agendaFixture.toast = (level, message) => emit({ type: "toast", level, message });
          window.agendaFixture.addTodo = (id, title, fields) => {
            const item = todo(id, title, fields);
            todos.push(item);
            emit({ type: "todoUpserted", todo: item });
          };
          window.agendaFixture.addSession = (id, todoId, title, status = "waiting_input") => {
            const entry = { ...session(id, todoId, title, new Date().toISOString()), status };
            sessions.push(entry);
            emit({ type: "sessionUpserted", session: entry });
          };
          window.agendaFixture.addPendingAction = (action) => {
            const index = pendingActions.findIndex((item) => item.id === action.id);
            if (index >= 0) pendingActions[index] = action;
            else pendingActions.push(action);
            emit({ type: "pendingActionUpserted", action });
          };
          window.agendaFixture.setChiefReview = (actionId, status) => {
            const index = pendingActions.findIndex((item) => item.id === actionId);
            if (index < 0) throw new Error(`Missing pending action ${actionId}`);
            const action = { ...pendingActions[index],
              chiefReview: { ...pendingActions[index].chiefReview, status, updatedAt: new Date().toISOString() } };
            pendingActions[index] = action;
            emit({ type: "pendingActionUpserted", action });
          };
          window.agendaFixture.removeTag = () => {
            const beta = todos.find((item) => item.id === "beta");
            beta.tags = [];
            emit({ type: "todoUpserted", todo: beta });
          };
          window.agendaFixture.setSessionStatus = (sessionId, status, lastTurnOutcome = null, pendingApproval = null) => {
            const entry = sessions.find((item) => item.id === sessionId);
            Object.assign(entry, { status, lastTurnOutcome, pendingApproval,
              turnId: status === "running" || pendingApproval ? "fixture-turn" : null, updatedAt: new Date().toISOString() });
            emit({ type: "sessionUpserted", session: entry });
          };
          window.agendaFixture.notifyReply = (sessionId) => {
            emit({ type: "sessionEvent", event: {
              id: "reply-" + sessionId, sessionId, seq: 1, kind: "turn_completed",
              status: "completed", createdAt: new Date().toISOString(),
            } });
            window.agendaFixture.setSessionUnread(sessionId, true);
          };
          window.agendaFixture.setSessionUnread = (sessionId, unread) => {
            const entry = sessions.find((item) => item.id === sessionId);
            Object.assign(entry, { unread, updatedAt: new Date().toISOString() });
            emit({ type: "sessionUpserted", session: entry });
          };
          window.agendaFixture.addUnreadConversations = (count) => {
            for (let index = 0; index < count; index++) {
              const entry = { ...session(`unread-${index}`, null, "Unread fixture", day(-1)), unread: true };
              sessions.push(entry);
              emit({ type: "sessionUpserted", session: entry });
            }
          };
          window.agendaFixture.completeBeta = () => {
            const beta = todos.find((item) => item.id === "beta");
            const completedAt = new Date().toISOString();
            Object.assign(beta, { status: "done", completedAt, completionUnread: true, progress: 100, updatedAt: completedAt });
            emit({ type: "todoUpserted", todo: beta });
            return completedAt;
          };
          window.agendaFixture.addBetaDelegation = () => {
            const child = todo("beta-delegation", "Beta delegated work", { groupId, parentId: "beta", status: "in_progress" });
            const reply = { ...session("beta-delegation-reply", child.id, "Delegated reply", day(-1)), unread: true };
            todos.push(child);
            sessions.push(reply);
            emit({ type: "todoUpserted", todo: child });
            emit({ type: "sessionUpserted", session: reply });
          };
          window.agendaFixture.addCompletedTodo = () => {
            const completed = todo("continued", "Completed Todo to continue", {
              status: "done", completedAt: day(-1), dueAt: day(0),
            });
            const previous = session("continued-session", completed.id, "Previous conversation", day(-2));
            todos.push(completed);
            sessions.push(previous);
            emit({ type: "todoUpserted", todo: completed });
            emit({ type: "sessionUpserted", session: previous });
          };
          window.agendaFixture.setContinuedStage = (status) => {
            const item = todos.find(entry => entry.id === "continued");
            const updatedAt = new Date().toISOString();
            Object.assign(item, { status, updatedAt, progress: status === "done" ? 100 : 0,
              completedAt: status === "done" ? day(-1) : null, completionUnread: false });
            emit({ type: "todoUpserted", todo: item });
          };
          window.agendaFixture.addContinuedFollowup = () => {
            const routine = {
              ...followup, id: "continued-followup", title: "Check completed delivery",
              todoId: "continued", originSessionId: "continued-session", scheduledWhileCompletedAt: now.toISOString(),
            };
            routines = [...routines, routine];
            emit({ type: "routineUpserted", routine });
          };
          window.agendaFixture.pauseContinuedFollowup = () => {
            const routine = routines.find((entry) => entry.id === "continued-followup");
            Object.assign(routine, { enabled: false, nextRunAt: null });
            emit({ type: "routineUpserted", routine });
          };
          window.agendaFixture.removeFollowup = () => {
            routines = routines.filter((routine) => routine.id !== followup.id);
            emit({ type: "routineRemoved", id: followup.id });
          };
          window.agendaFixture.addFollowup = () => {
            routines = [...routines, followup];
            emit({ type: "routineUpserted", routine: followup });
          };
          return reply({
            settings: { onboarded: true, theme: "dark", inputCommands: [] },
            appVersion: "test", home: "/fixture", projects, todos, routines,
            groups: [group], workspaces: [], agents: [agent], memberships: [], inbox: [], memories: [],
            runtimes: [runtime], machines: [], sources: [], sessions, pendingActions,
          });
        case "project.list": return reply(projects);
        case "runtime.subscriptionQuotas": {
          const { runtime } = params ?? {};
          if (runtime !== "codex" && runtime !== "antigravity") return invalidParams("Expected one quota provider");
          quotaRequests.push(runtime);
          const quota = runtime === "codex"
            ? { runtime, status: "available", stale: false, updatedAt: day(0, 9), limits: [
              { id: "codex:primary", label: "Codex · 5h", remainingPercent: 37.5, resetAt: window.agendaFixture.deadline },
            ] }
            : { runtime, status: "available", stale: false, updatedAt: day(0, 9), limits: [
              { id: "Gemini Pro:five_hour", label: "Gemini Pro · Five Hour Limit Remaining", remainingPercent: 85,
                resetAt: window.agendaFixture.deadline },
              { id: "Gemini Pro:weekly", label: "Gemini Pro · Weekly Limit Remaining", remaining: 12, limit: 50, unit: "requests" },
              { id: "Claude and GPT:five_hour", label: "Claude and GPT · Five Hour Limit Remaining", remainingPercent: 100 },
              { id: "Claude and GPT:weekly", label: "Claude and GPT · Weekly Limit Remaining", remainingPercent: 47 },
            ] };
          quotaReplies.set(runtime, () => reply([quota]));
          return;
        }
        case "todo.markCompletionRead": {
          readCalls.push({ method, params });
          const entry = todos.find((item) => item.id === params?.id);
          if (entry?.status !== "done" || !entry.completionUnread || entry.completedAt !== params.completedAt) {
            return invalidParams("Expected the unread completion and its timestamp");
          }
          entry.completionUnread = false;
          emit({ type: "todoUpserted", todo: entry });
          return reply({ ok: true });
        }
        case "session.markRead": {
          readCalls.push({ method, params });
          const entry = sessions.find((item) => item.id === params?.sessionId);
          if (!entry) return invalidParams("Expected a fixture session");
          entry.unread = false;
          emit({ type: "sessionUpserted", session: entry });
          return reply({ ok: true });
        }
        case "todo.delete": {
          window.agendaFixture.failDeletion = () => invalidParams("Fixture deletion rejected");
          return;
        }
        case "todo.update": {
          window.agendaFixture.todoCalls.push({ method, params });
          const entry = todos.find((item) => item.id === params?.id);
          entry.status = params.status;
          entry.updatedAt = new Date().toISOString();
          emit({ type: "todoUpserted", todo: entry });
          return reply(entry);
        }
        case "todo.complete": {
          window.agendaFixture.todoCalls.push({ method, params });
          const entry = todos.find((item) => item.id === params?.id);
          Object.assign(entry, { status: "ready", progress: 0, completedAt: null, updatedAt: new Date().toISOString() });
          emit({ type: "todoUpserted", todo: entry });
          return reply(entry);
        }
        case "session.events": return reply({ session: sessions.find((item) => item.id === params.sessionId), events: [] });
        case "session.queue": return reply({ messages: [], paused: false, sendingId: null, error: null });
        case "background.inspect": return reply({ todoId: params.todoId, paused: false, runs: [] });
        default: return reply([]);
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
  const window = new BrowserWindow({ show: false, width: 1200, height: 780,
    webPreferences: { preload, contextIsolation: false, backgroundThrottling: false } });
  window.webContents.session.webRequest.onBeforeRequest(({ url }, respond) => {
    respond({ cancel: /^(https?|wss?):/.test(url) });
  });
  const errors = [];
  window.webContents.on("console-message", ({ level, message }) => {
    if (level === "error") errors.push(message);
  });
  const page = async (fn, ...args) => {
    try {
      return await window.webContents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`);
    } catch (cause) {
      throw new Error(`Agenda renderer failed at ${String(fn).slice(0, 120)} with ${JSON.stringify(args)}`, { cause });
    }
  };
  const settled = () => page(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  const textOf = (selector) => page((selector) => document.querySelector(selector)?.textContent.trim() ?? "", selector);
  const exists = (selector) => page((selector) => document.querySelector(selector) !== null, selector);
  const waitFor = (selector) => page((selector) => new Promise((resolve, reject) => {
    if (document.querySelector(selector)) return resolve();
    const observer = new MutationObserver(() => {
      if (!document.querySelector(selector)) return;
      clearTimeout(timeout);
      observer.disconnect();
      resolve();
    });
    const timeout = setTimeout(() => {
      observer.disconnect();
      reject(new Error(`Missing ${selector}`));
    }, 5000);
    observer.observe(document.body, { childList: true, subtree: true, attributes: true });
  }), selector);
  const click = async (selector) => {
    await page((selector) => document.querySelector(selector).click(), selector);
    await settled();
  };
  const focus = (selector) => page((selector) => document.querySelector(selector).focus(), selector);
  const press = async (key, options = {}) => {
    await page((key, options) => document.activeElement.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options })), key, options);
    await settled();
  };
  const find = async (value) => {
    await page((value) => {
      const input = document.querySelector(".agenda-list-search input");
      input.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }, value);
    await settled();
  };
  const ids = () => page(() => [...document.querySelectorAll(".list-pane button.todo-row[data-todo-id]")]
    .map((row) => row.dataset.todoId));
  const row = (id) => `.list-pane button[data-todo-id="${id}"]`;
  const selected = () => page(() => document.activeElement.dataset.todoId);
  const choose = async (label, value) => {
    await page((label, value) => {
      const select = document.querySelector(`.todo-filters select[aria-label="${label}"]`);
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    }, label, value);
    await settled();
  };
  const view = (icon) => click(`.side-item:has([data-icon="${icon}"])`);
  const layout = (label) => `.todo-layout-switch button[aria-label="${label}"]`;
  const activityTrigger = 'button[data-activity-trigger]';
  const activityItems = (kind) => `[data-activity-panel="${kind}"] [data-activity-item]`;
  const activityCounts = () => page(() => {
    const button = document.querySelector("button[data-activity-trigger]");
    if (!button) return { results: 0, running: 0, followup: 0 };
    return {
      results: Number(button.dataset.activityResults ?? 0),
      running: Number(button.dataset.activityRunning ?? 0),
      followup: Number(button.dataset.activityFollowup ?? 0),
    };
  });
  const sidebarSignals = (label) => page((label) => {
    const row = [...document.querySelectorAll(".side-nav .side-item")]
      .find((item) => item.getAttribute("aria-label") === label);
    return [...(row?.querySelectorAll("[data-sidebar-signal]") ?? [])]
      .filter((signal) => signal.checkVisibility())
      .map((signal) => signal.dataset.sidebarSignal).sort();
  }, label);
  const sidebarGeometry = () => page(() => {
    const rect = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { l: r.left, r: r.right, t: r.top, b: r.bottom, w: r.width, h: r.height, cx: r.left + r.width / 2 };
    };
    const hit = (a, b) => Boolean(a && b && a.l < b.r && a.r > b.l && a.t < b.b && a.b > b.t);
    const readRow = (label) => {
      const row = [...document.querySelectorAll(".side-nav .side-item")]
        .find((item) => item.querySelector(".side-label")?.textContent.trim() === label || item.getAttribute("aria-label") === label);
      if (!row) return null;
      const query = (selector) => row.querySelector(selector);
      const spinner = query(".running-spinner");
      const running = query(".side-signal-running");
      const digit = query(".side-signal-count");
      const dot = query('[data-sidebar-signal="results"]');
      const contentRight = row.getBoundingClientRect().right - parseFloat(getComputedStyle(row).paddingRight);
      const boxes = { spinner: rect(spinner), digit: rect(digit), dot: rect(dot), running: rect(running) };
      const pseudo = spinner ? getComputedStyle(spinner, "::before") : null;
      const anim = spinner?.getAnimations({ subtree: true }).find((entry) => entry.animationName === "agenta-spin");
      return {
        contentRight, slotCenter: contentRight - 10, signals: rect(query(".side-signals")),
        running: running ? { ...boxes.running, numbered: running.dataset.numbered ?? null } : null,
        spinner: spinner ? { ...boxes.spinner, outer: getComputedStyle(spinner).transform, pseudo: pseudo.transform, state: anim?.playState ?? null, start: anim?.startTime ?? null } : null,
        digit: digit ? { ...boxes.digit, text: digit.textContent.trim() } : null,
        dot: boxes.dot, followup: rect(query('[data-sidebar-signal="followup"]')),
        overlap: { dotSpinner: hit(boxes.dot, boxes.spinner), dotDigit: hit(boxes.dot, boxes.digit), spinnerDigit: hit(boxes.spinner, boxes.digit) },
      };
    };
    const nav = document.querySelector(".side-nav");
    return {
      dialog: readRow("对话"), personal: readRow("个人待办"),
      rail: rect(document.querySelector(".side-primary .side-count")),
      sidebarWidth: document.querySelector(".sidebar")?.getBoundingClientRect().width ?? null,
      actions: [...document.querySelectorAll(".side-nav .side-section .side-icon-button")].map((el) => rect(el).cx),
      navOverflow: nav ? nav.scrollWidth - nav.clientWidth : null,
    };
  });
  const expectResults = async (count, message) => assert.equal((await activityCounts()).results, count, message);
  // Status indicators live on the right-edge rail (mirroring the sidebar),
  // so unread and needs-me dots align flush on the exact same right axis.
  const assertStatusAlignment = async (container) => {
    const measured = [];
    for (const [id, indicator] of [["beta", ".todo-unread-line"], ["paused", ".need-line"]]) {
      const status = await page((selector, indicator) => {
        const todoRow = document.querySelector(selector);
        const status = todoRow?.querySelector(indicator);
        if (!status?.textContent.trim()) throw new Error(`Missing ${indicator} text in ${selector}`);
        if (todoRow.querySelector(".source-chip.src-manual")) throw new Error(`Manual source chip still shown in ${selector}`);
        const dot = getComputedStyle(status, "::before");
        const dotWidth = parseFloat(dot.width);
        if (dot.content === "none" || !(dotWidth > 0)) throw new Error(`Missing ${indicator} dot in ${selector}`);
        const textBox = (status.querySelector(".todo-item-status-text") ?? status).getBoundingClientRect();
        const box = status.getBoundingClientRect();
        const rowRight = todoRow.getBoundingClientRect().right;
        const paddingRight = parseFloat(getComputedStyle(status).paddingRight);
        return {
          dotFromRight: Math.round((rowRight - (box.right - paddingRight - dotWidth / 2)) * 10) / 10,
          labelToDot: Math.round((box.right - paddingRight - dotWidth - textBox.right) * 10) / 10,
        };
      }, `${container} button.todo-row[data-todo-id="${id}"]`, indicator);
      measured.push(status);
    }
    assert.deepEqual(measured[1], measured[0], `Unread and needs-me dots align on the right rail in ${container}`);
  };

  const loadAgenda = async () => {
    await window.loadFile(join(outDir, "index.html"), { query: { port: "1" } });
    await waitFor('.side-item [data-icon="tasks"]');
  };
  const groupSection = '.side-nav section[aria-label="小组"]';
  const agentSection = '.side-nav section[aria-label="Agent"]';
  const sideLink = (label) => `.side-item[aria-label="${label}"]`;
  const groupLink = sideLink("Agenda group");
  const agentLink = sideLink("Fixture agent");
  const allTodoLink = sideLink("全部 Todo");
  const assigneeFilter = '.todo-filters select[aria-label="执行者"]';
  const groupsSwitch = '#settings-show-sidebar-groups[role="switch"]';
  const agentsSwitch = '#settings-show-sidebar-agents[role="switch"]';
  const openAppearance = async () => {
    await click(".side-settings");
    await click('.settings-nav-item:has([data-icon="appearance"])');
  };

  try {
    await loadAgenda();
    await settled();

    const quotaTrigger = ".side-foot > .subscription-quota-trigger";
    const quotaPopup = ".subscription-quota-popup";
    const codexQuota = `${quotaPopup} section[aria-label="Codex"]`;
    const antigravityQuota = `${quotaPopup} section[aria-label="Antigravity"]`;
    const initialQuotaRequests = () => page(() => [...window.agendaFixture.quotaRequests].sort());
    await page(() => new Promise((resolve, reject) => {
      const started = performance.now();
      const poll = () => {
        if (window.agendaFixture.quotaRequests.length === 2) return resolve();
        if (performance.now() - started > 5000) return reject(new Error("Quota warm-up did not start"));
        setTimeout(poll, 15);
      };
      poll();
    }));
    assert.deepEqual(await initialQuotaRequests(), ["antigravity", "codex"]);
    assert.equal(await exists(quotaPopup), false, "Background quota warm-up leaves the popup closed");
    await page(() => window.agendaFixture.finishQuota("codex"));

    const quotaCdp = window.webContents.debugger;
    quotaCdp.attach("1.3");
    const beforeHover = await page((selector) => document.querySelector(selector).getBoundingClientRect().toJSON(), quotaTrigger);
    const point = { x: Math.floor(beforeHover.x + beforeHover.width / 2), y: Math.floor(beforeHover.y + beforeHover.height / 2) };
    await quotaCdp.sendCommand("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
    await waitFor(`${codexQuota} progress[value="37.5"]`);
    await settled();
    assert.ok(await exists(`${quotaTrigger}:hover[aria-expanded="true"]`), "Mouse hover opens the quota popup");
    assert.equal(await exists(`${antigravityQuota} progress`), false, "Antigravity can still be loading when Codex has rendered");
    assert.match(await textOf(codexQuota), /37.5%/);
    const resetAt = await page(() => window.agendaFixture.deadline);
    assert.ok(await exists(`${codexQuota} time[datetime="${resetAt}"]`));

    await page(() => window.agendaFixture.finishQuota("antigravity"));
    await waitFor(`${antigravityQuota} progress[value="24"]`);
    await settled();
    assert.equal(await page((selector) => document.querySelectorAll(`${selector} progress`).length, antigravityQuota), 4);
    assert.match(await textOf(antigravityQuota), /12\s*\/\s*50/);
    assert.deepEqual(await initialQuotaRequests(), ["antigravity", "codex"], "Hover reuses each provider's warm-up");

    const { footer, trigger, popup } = await page((triggerSelector, popupSelector) => {
      const button = document.querySelector(triggerSelector);
      return {
        footer: button.parentElement.getBoundingClientRect().toJSON(),
        trigger: button.getBoundingClientRect().toJSON(),
        popup: document.querySelector(popupSelector).getBoundingClientRect().toJSON(),
      };
    }, quotaTrigger, quotaPopup);
    assert.deepEqual(trigger, beforeHover, "The quota trigger stays in place while the popup is open");
    assert.ok(footer.right - trigger.right >= 0 && footer.right - trigger.right < 8
      && Math.abs(footer.bottom - trigger.bottom) < 1, "The quota trigger sits at the footer's bottom right");
    assert.ok(popup.bottom <= trigger.top && popup.left <= point.x && point.x <= popup.right,
      "The quota popup anchors above the footer trigger");
    await quotaCdp.sendCommand("Input.dispatchMouseEvent", { type: "mouseMoved", x: 600, y: 400 });
    await waitFor(`${quotaTrigger}[aria-expanded="false"]`);
    await quotaCdp.sendCommand("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
    await waitFor(`${antigravityQuota} progress[value="24"]`);
    assert.deepEqual(await initialQuotaRequests(), ["antigravity", "codex"], "Reopening shows the cached readings");
    await quotaCdp.sendCommand("Input.dispatchMouseEvent", { type: "mouseMoved", x: 600, y: 400 });
    await waitFor(`${quotaTrigger}[aria-expanded="false"]`);
    quotaCdp.detach();

    await click(".side-settings");
    await click('.settings-nav-item:has([data-icon="runtime"])');
    const authBadge = ".settings-entity-heading .settings-status";
    assert.equal(await textOf(authBadge), "已登录");
    await page(() => window.agendaFixture.setAntigravityAuth("authentication_required"));
    await settled();
    assert.equal(await textOf(authBadge), "未登录");
    assert.equal(await exists(".runtime-model-row"), false);
    await page(() => window.agendaFixture.setAntigravityAuth("unverified"));
    await settled();
    assert.equal(await textOf(authBadge), "登录状态未确认");
    await page(() => window.agendaFixture.setAntigravityAuth("authenticated"));
    await settled();
    assert.equal(await textOf(authBadge), "已登录");
    await waitFor(".runtime-model-row");
    await click(".settings-back");

    assert.equal(await exists(groupSection), false, "Groups are hidden by default");
    assert.equal(await exists(agentSection), false, "Agents are hidden by default");
    await view("tasks");
    assert.equal(await textOf(`${assigneeFilter} .choice-summary`), "执行者");
    await choose("执行者", "agenda-group");
    assert.deepEqual(await ids(), ["beta", "follow"], "The executor filter lists groups while their shortcuts are hidden");
    await choose("执行者", "");

    await openAppearance();
    assert.equal(await textOf('label[for="settings-show-sidebar-groups"]'), "显示小组");
    assert.equal(await textOf('label[for="settings-show-sidebar-agents"]'), "显示 Agent");
    assert.equal(await exists(`${agentsSwitch}:checked`), false);
    const switchSpacing = await page((groupsSwitch, agentsSwitch) => [groupsSwitch, agentsSwitch].map((id) => {
      const toggle = document.querySelector(id);
      const panel = toggle.closest(".settings-panel");
      return panel.getBoundingClientRect().right - toggle.getBoundingClientRect().right;
    }), groupsSwitch, agentsSwitch);
    assert.ok(switchSpacing.every((spacing) => spacing > 0 && spacing < 24), "Visibility switches align to the far right");
    assert.equal(await exists(`${groupsSwitch}:checked`), false);
    await click('.settings-nav-item:has([data-icon="team"])');
    assert.equal(await textOf(".settings-entity-detail h2"), "Agenda group", "Group management is available in Settings");
    await click('.settings-nav-item:has([data-icon="appearance"])');
    await click(groupsSwitch);
    await click(".settings-back");
    assert.equal(await exists(groupLink), true, "Enabling the switch shows group shortcuts");
    await loadAgenda();
    assert.equal(await exists(groupLink), true, "The enabled preference survives a renderer reload");

    await click(groupLink);
    assert.deepEqual(await ids(), ["beta", "follow"]);
    await openAppearance();
    assert.equal(await exists(`${groupsSwitch}:checked`), true);
    await click(groupsSwitch);
    await click(".settings-back");
    assert.equal(await exists(groupSection), false);
    assert.equal(await exists(`${allTodoLink}[aria-current="page"]`), true);
    assert.equal(await page((selector) => document.querySelector(selector)?.value, assigneeFilter), "agenda-group");
    assert.deepEqual(await ids(), ["beta", "follow"], "Hiding an open group preserves it as an editable filter");
    await click(".todo-filter-clear");
    await loadAgenda();
    assert.equal(await exists(groupSection), false, "The disabled preference survives a renderer reload");
    await openAppearance();
    await click(agentsSwitch);
    await click(".settings-back");
    assert.equal(await exists(groupSection), false, "Agent visibility is independent from groups");
    await loadAgenda();
    assert.equal(await exists(agentLink), true, "Agent visibility survives a renderer reload");
    await click(agentLink);
    assert.equal(await exists(`${agentLink}[aria-current="page"]`), true);
    assert.deepEqual(await ids(), ["alpha"]);
    await openAppearance();
    await click(agentsSwitch);
    await click(groupsSwitch);
    await click(".settings-back");
    assert.equal(await exists(agentSection), false);
    assert.equal(await page((selector) => document.querySelector(selector)?.value, assigneeFilter), "agent:agenda-agent");
    assert.deepEqual(await ids(), ["alpha"], "Hiding the active Agent shortcut preserves its filter");
    await click(".todo-filter-clear");

    await view("tasks");
    assert.deepEqual(await ids(), ["alpha", "beta", "tomorrow", "paused", "follow", "completed"]);
    await assertStatusAlignment(".todo-rows");
    await click(".todo-today");
    const clippedFilters = await page(() => {
      const group = document.querySelector(".todo-filters");
      const bounds = group.getBoundingClientRect();
      return [...group.querySelectorAll(":scope > :is(select, button)")].filter((control) => {
        const rect = control.getBoundingClientRect();
        return rect.left < bounds.left - 1 || rect.right > bounds.right + 1;
      }).map((control) => control.getAttribute("aria-label"));
    });
    assert.deepEqual(clippedFilters, [], "Every filter, sort and reset control is visible in the list pane");
    await click(".todo-filter-clear");
    assert.equal(await page(() => document.activeElement.matches('.todo-filters select[aria-label="阶段"]')), true);
    await find("发布、sdk；移动端");
    assert.deepEqual(await ids(), ["alpha"], "PLAN-01");
    await find("发布 签名回执");
    assert.deepEqual(await ids(), ["alpha"], "PLAN-02");

    await page(() => document.activeElement.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })));
    await press("Escape");
    assert.equal(await page(() => document.activeElement.value), "发布 签名回执", "PLAN-03");
    await page(() => document.activeElement.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })));
    await press("ArrowDown");
    assert.equal(await selected(), "alpha", "PLAN-04");
    await press("ArrowUp");
    assert.equal(await page(() => document.activeElement.matches(".agenda-list-search input")), true);
    await press("Escape");
    assert.equal(await page(() => document.activeElement.value), "", "PLAN-03");
    await find("Beta");
    await click(".agenda-list-search .search-clear");
    assert.equal(await page(() => document.activeElement.matches(".agenda-list-search input")), true);

    await click(layout("四象限"));
    await assertStatusAlignment(".agenda-quadrant");
    assert.equal(await page(() => {
      const firstQuadrant = document.querySelectorAll(".agenda-quadrant")[0];
      const alphaCard = document.querySelector('.agenda-quadrant button[data-todo-id="alpha"]');
      return Boolean(firstQuadrant && alphaCard && firstQuadrant.contains(alphaCard));
    }), true, "Urgent todo renders in first quadrant (紧急重要)");
    await focus(layout("列表"));
    await press("End");
    assert.equal(await page(() => document.activeElement.getAttribute("aria-label")), "看板", "PLAN-07");
    assert.equal(await page(() => document.activeElement.getAttribute("aria-pressed")), "true", "PLAN-07");
    await assertStatusAlignment(".agenda-board-lanes");
    await focus(row("alpha"));
    await press("ArrowDown");
    assert.equal(await selected(), "beta", "PLAN-05");
    await press("End");
    assert.equal(await selected(), "paused", "PLAN-05");
    await press("ArrowRight");
    assert.equal(await selected(), "follow", "PLAN-06");
    await press("ArrowLeft");
    assert.equal(await selected(), "alpha", "PLAN-06");
    window.setContentSize(500, 780);
    await settled();
    await press("ArrowRight");
    await press("ArrowRight");
    assert.equal(await selected(), "completed", "PLAN-06 narrow window");
    const bounds = await page(() => {
      const pane = document.querySelector(".agenda-board-scroll").getBoundingClientRect();
      const card = document.activeElement.getBoundingClientRect();
      return { left: card.left - pane.left, right: pane.right - card.right };
    });
    assert(bounds.left >= -1 && bounds.right >= -1, `PLAN-06 narrow window scrolls to the focused lane: ${JSON.stringify(bounds)}`);
    window.setContentSize(1200, 780);
    await settled();
    assert.equal(await page(() => document.querySelector('[data-todo-id="alpha"] .chip[data-tooltip*="候选"]').textContent.trim()),
      "+2", "PLAN-13");
    await focus(".board-edit select");
    await press("ArrowDown");
    assert.equal(await page(() => document.activeElement.matches(".board-edit select")), true);

    await choose("标签", "即将删除");
    assert.deepEqual(await ids(), ["beta"]);
    assert.equal(await page(() => document.querySelector(".todo-filter-results").textContent), "个人 Todo：1 条", "PLAN-09");
    await page(() => window.agendaFixture.removeTag());
    await settled();
    assert.deepEqual(await ids(), []);
    assert.equal(await page(() => document.querySelector('.todo-filters select[aria-label="标签"]').value),
      "即将删除", "PLAN-08");
    assert.equal(await page(() => document.querySelector(".todo-filter-results").textContent), "个人 Todo：0 条", "PLAN-09");
    await choose("标签", "");
    assert.equal((await ids()).length, 6);

    await click('.side-item[data-tooltip="今日"]');
    assert.deepEqual(await ids(), ["beta", "alpha"]);
    assert.equal(await page(() => document.querySelector('[data-todo-id="alpha"]').closest('[role="group"]:has(.list-group-title)')
      .querySelector(".list-group-title").textContent), "错过计划开始 · 1", "PLAN-10");
    await click('.side-item[data-tooltip="接下来"]');
    assert.deepEqual(await ids(), ["follow", "tomorrow"]);
    assert.equal(await page(() => {
      const deadline = new Date(window.agendaFixture.deadline).toLocaleString("zh-CN", { dateStyle: "medium", timeStyle: "short" });
      const meta = document.querySelector('[data-todo-id="follow"] .todo-meta').innerText;
      return meta.includes("下次跟进") && meta.includes(`截止 ${deadline}`);
    }), true, "PLAN-11");

    await click(".side-archived-projects summary");
    await click(".side-archived-projects .side-item");
    assert.deepEqual(await ids(), ["completed", "archived"], "PLAN-12 board");
    await click(layout("列表"));
    assert.deepEqual(await ids(), ["completed", "archived"], "PLAN-12 list");
    await choose("阶段", "archived");
    assert.deepEqual(await ids(), ["archived"], "PLAN-14");

    await view("tasks");
    await find("、；，。");
    assert.equal((await ids()).length, 6);
    await click('.side-item[data-tooltip="已归档 Todo"]');
    assert.deepEqual(await ids(), ["archived"]);
    await find("does not exist");
    assert.equal(await page(() => document.querySelector(".list-scroll .empty-state").innerText.includes("没有匹配的 Todo")), true);
    await click('.side-item[aria-label="空项目"]');
    await find("、；，。");
    assert.equal(await page(() => document.querySelector(".list-scroll .empty-state").innerText.includes("还没有 Todo")),
      true, "PLAN-15");

    await view("tasks");
    await click(layout("列表"));
    const followupLine = `${row("follow")} .todo-followup-line`;
    const originTab = '.conversation-reader-tab[data-session-id="follow-origin"]';
    const otherTab = '.conversation-reader-tab[data-session-id="follow-other"]';
    const waitingFollowup = '[data-session-state="waiting_followup"]';
    const composerStatus = ".todo-conversation-status";
    const scheduledStatus = `${composerStatus}[data-tone="followup"]`;
    assert.match(await textOf(followupLine), /等待定时跟进/);
    await page(() => window.agendaFixture.setSessionUnread("beta-unread", false));
    await settled();
    assert.deepEqual(await activityCounts(), { results: 0, running: 0, followup: 1 },
      "Only the eligible enabled follow-up counts");
    assert.equal(await page(() => document.querySelectorAll(".environment-bar button[data-activity-trigger]").length), 1,
      "Title bar collapses activity into a single quiet trigger button");
    assert.equal(await exists(".environment-activity"), false, "Center title bar stays empty");
    assert.equal(await textOf(activityTrigger), "1", "Single icon trigger displays compact count only");
    assert.deepEqual(await sidebarSignals("全部 Todo"), [], "Scheduled work stays visible in the title bar");
    await click(row("follow"));
    await page(() => [...document.querySelectorAll(".todo-detail-nav button.tab")]
      .find((button) => button.textContent.trim() === "对话").click());
    await settled();
    await click(`${originTab} [role="tab"]`);
    assert.equal(await exists(`${originTab}[data-active]${waitingFollowup}`), true, "The scheduled origin tab is selected");
    const scheduledTime = await page(() => {
      const { nextRunAt } = window.agendaFixture.followup;
      return new Date(nextRunAt).toLocaleString("zh-CN", { dateStyle: "medium", timeStyle: "short" });
    });
    const composerText = await textOf(scheduledStatus);
    assert.match(composerText, /等待定时跟进/);
    assert(composerText.includes(scheduledTime), `Expected the composer to show ${scheduledTime}, got ${composerText}`);
    assert((await textOf(followupLine)).includes(scheduledTime), "The Todo and its conversation show the same local time");

    await click(`${otherTab} [role="tab"]`);
    assert.equal(await exists(`${otherTab}[data-active]:not(${waitingFollowup})`), true, "The other session has no scheduled state");
    assert.equal(await exists(scheduledStatus), false);

    await click(`${originTab} [role="tab"]`);
    await page(() => window.agendaFixture.setSessionStatus("follow-origin", "running"));
    await settled();
    assert.equal(await exists(`${originTab}[data-active][data-session-state="running"]`), true);
    assert.equal(await exists(composerStatus), false, "Running Todo conversation keeps the routine status quiet");
    assert.equal(await exists(".composer-footer-right"), false, "Running Todo conversation renders no empty status placeholder");
    assert.equal(await page(() => {
      const stop = document.querySelector(".composer-send-actions .composer-stop");
      return Boolean(stop && stop.getClientRects().length && !stop.disabled);
    }), true, "The stop button remains visible while the Todo conversation runs");
    assert.equal(await exists(followupLine), false, "Actual execution takes precedence in the Todo list");
    assert.deepEqual(await activityCounts(), { results: 0, running: 1, followup: 1 },
      "The same Todo counts as running and scheduled while its turn is active");
    assert.equal(await textOf(activityTrigger), "1",
      "Top-right trigger counts asynchronous alerts (results + followup) only and excludes running turns");
    assert.deepEqual(await page(() => {
      const trigger = document.querySelector("button[data-activity-trigger]");
      return {
        primary: trigger?.dataset.activityPrimary ?? null,
        hasTitlebarSpinner: Boolean(document.querySelector(".environment-bar .running-spinner")),
      };
    }), { primary: "followup", hasTitlebarSpinner: false });

    await page(() => {
      window.agendaFixture.removeFollowup();
    });
    await settled();
    assert.equal(await exists(activityTrigger), false,
      "Title bar hides the trigger when only running work remains and no results or follow-ups are pending");

    await page(() => {
      window.agendaFixture.setSessionStatus("follow-origin", "waiting_input");
    });
    await settled();
    assert.equal(await exists(`${originTab}[data-active]:not(${waitingFollowup})`), true, "The origin tab clears its scheduled state");
    assert.equal(await exists(composerStatus), false, "The idle Todo composer renders no routine status");
    assert.equal(await exists(".composer-footer-right"), false, "The idle Todo composer renders no empty status placeholder");
    for (const selector of [followupLine, scheduledStatus]) {
      assert.equal(await exists(selector), false, `${selector} clears after routineRemoved`);
    }
    assert.deepEqual(await activityCounts(), { results: 0, running: 0, followup: 0 },
      "Activity clears when the turn ends and the follow-up is removed");
    assert.equal(await exists(activityTrigger), false, "Title bar hides the trigger when no activity remains");

    await page(() => window.agendaFixture.setSessionStatus("follow-origin", "waiting_input", "completed"));
    await settled();
    assert.equal(await textOf(`${row("follow")} .todo-turn-result[data-outcome="completed"]`), "本轮已完成");
    assert.equal(await exists(".todo-detail-meta .todo-turn-result"), false);
    assert.equal(await exists(composerStatus), false, "A completed turn does not repeat in the Todo composer");
    assert.equal(await exists(".composer-footer-right"), false, "A completed turn leaves no status placeholder");
    await page(() => window.agendaFixture.setSessionStatus("follow-origin", "interrupted"));
    await settled();
    assert.equal(await textOf(`${row("follow")} .todo-turn-result[data-outcome="interrupted"]`), "已打断");
    assert.equal(await textOf(".todo-detail-meta .todo-turn-result"), "已打断");
    assert.equal(await exists(`${originTab}[data-session-state="interrupted"]`), true);
    assert.match(await textOf(composerStatus), /会话已中断/);
    await page(() => window.agendaFixture.setSessionStatus("follow-origin", "waiting_input"));

    await page(() => window.agendaFixture.addFollowup());
    await settled();
    assert.equal(await exists(`${originTab}[data-active]${waitingFollowup}`), true);
    assert.equal(await textOf(scheduledStatus), composerText, "Scheduling a follow-up updates an already open conversation");
    await page(() => window.agendaFixture.setSessionStatus("follow-origin", "interrupted"));
    await settled();
    assert.match(await textOf(composerStatus), /会话已中断/);
    assert((await textOf(`${composerStatus} .chip-followup`)).includes(scheduledTime),
      "A persisted timer remains visible when its originating session is interrupted");

    await page(() => window.agendaFixture.addCompletedTodo());
    await settled();
    await click(row("continued"));
    await page(() => [...document.querySelectorAll(".todo-detail-nav button.tab")]
      .find((button) => button.textContent.trim() === "对话").click());
    await settled();
    const completedTodoActivity = async () => ({
      ...await page((selector) => {
        const todoRow = document.querySelector(selector);
        const tab = document.querySelector('.conversation-reader-tab[data-session-id="continued-session"][data-active]');
        return {
          phase: todoRow?.closest('[role="group"]:has(.list-group-title)')?.querySelector(".list-group-title")?.textContent.split(" · ")[0],
          sessionState: tab?.getAttribute("data-session-state"),
          rowRunning: Boolean(todoRow?.querySelector(".todo-running-line")),
          rowFollowup: Boolean(todoRow?.querySelector(".todo-followup-line")),
          detailRunning: Boolean(document.querySelector(".todo-detail-meta .chip-running")),
          detailFollowup: Boolean(document.querySelector(".todo-detail-meta .chip-followup")),
        };
      }, row("continued")),
      counts: await activityCounts(),
    });
    const idle = {
      phase: "已完成", sessionState: null, rowRunning: false, rowFollowup: false,
      detailRunning: false, detailFollowup: false, counts: { results: 0, running: 0, followup: 1 },
    };
    assert.deepEqual(await completedTodoActivity(), idle, "The completed Todo starts with an idle conversation");

    const active = {
      ...idle, sessionState: "running", rowRunning: true, detailRunning: false,
      counts: { results: 0, running: 1, followup: 1 },
    };
    const scheduled = {
      ...idle, sessionState: "waiting_followup", rowFollowup: true, detailFollowup: true,
      counts: { results: 0, running: 0, followup: 2 },
    };
    const activity = {};
    for (const status of ["starting", "running", "waiting_input"]) {
      await page((status) => {
        window.agendaFixture.setSessionStatus("continued-session", status);
        if (status === "running") window.agendaFixture.addContinuedFollowup();
      }, status);
      await settled();
      activity[status] = await completedTodoActivity();
    }
    assert.deepEqual(activity, {
      starting: { ...active, detailRunning: true },
      running: { ...active, counts: { ...active.counts, followup: 2 } },
      waiting_input: scheduled,
    },
      "A completed Todo shows its scheduled follow-up after the active turn ends");
    assert.equal(await textOf(scheduledStatus), composerText);

    // A new user request reopens the Todo without moving the reader or losing the timer.
    await page(() => window.agendaFixture.setContinuedStage("in_progress"));
    await settled();
    const reopened = await completedTodoActivity();
    assert.equal(reopened.phase, "进行中");
    assert.equal(reopened.sessionState, "waiting_followup");
    assert.equal(reopened.rowFollowup, true);
    assert.equal(await exists('.todo-detail-stage[data-stage="done"]'), false);
    await page(() => window.agendaFixture.setContinuedStage("done"));
    await settled();
    const detailAction = ".todo-heading-actions .primary-button";
    assert.equal(await textOf(detailAction), "查看完成记录");
    await click(detailAction);
    assert.match(await textOf(".todo-detail-meta .chip.green"), /已完成/);
    assert.equal(await textOf(detailAction), "查看跟进");
    await click(detailAction);
    const followupsPanel = 'section[aria-label="定时跟进"]';
    assert.equal(await textOf(`${followupsPanel} .settings-status`), "已启用");
    assert.equal(await exists(`${followupsPanel} .routine-row-warning`), false);

    await click('.side-item[data-tooltip="接下来"]');
    assert((await ids()).includes("continued"));
    const continuedMeta = await textOf(`${row("continued")} .todo-meta`);
    assert.match(continuedMeta, /下次跟进/);
    assert.doesNotMatch(continuedMeta, /截止/);
    await page(() => window.agendaFixture.pauseContinuedFollowup());
    await settled();
    assert.equal(await exists(row("continued")), false, "Pausing the completed Todo follow-up removes it from Upcoming");
    assert.equal((await activityCounts()).followup, 1, "Pausing the completed Todo follow-up clears its activity");

    const sidebarLabel = ".side-nav .side-item .side-label";
    const clickText = async (selector, label) => {
      await page((selector, label) => {
        const target = [...document.querySelectorAll(selector)].find((node) => node.textContent.trim() === label);
        if (!target) throw new Error(`Missing ${label} in ${selector}`);
        target.click();
      }, selector, label);
      await settled();
    };
    const readCalls = () => page(() => window.agendaFixture.readCalls);
    const activityRows = async (kind) => {
      const selector = activityItems(kind);
      await waitFor(selector);
      return page((selector) => [...document.querySelectorAll(selector)].map((row) => row.textContent.trim()), selector);
    };
    const standaloneRow = '[data-conversation-session="agenda-standalone"]';

    await clickText(sidebarLabel, "空项目");
    // Exercise renderer focus independently of whichever desktop app is active.
    await page(() => {
      Object.defineProperties(document, {
        hidden: { value: false },
        hasFocus: { value: () => true },
      });
    });
    await expectResults(0, "Historical completions have no unread result");

    const completedAt = await page(() => window.agendaFixture.completeBeta());
    await settled();
    await expectResults(1, "A new completion appears globally from an unrelated project");
    assert.deepEqual(await sidebarSignals("个人待办"), ["followup", "results"], "The project shows both unread result and scheduled follow-up markers");
    assert.deepEqual(await sidebarSignals("空项目"), [], "The unrelated project has no marker");

    await view("inbox");
    await page(() => {
      window.agendaFixture.notifyReply("beta-unread");
      window.agendaFixture.addBetaDelegation();
      window.agendaFixture.setSessionStatus("follow-origin", "running");
      window.agendaFixture.setSessionStatus("follow-other", "running");
      window.agendaFixture.setSessionStatus("agenda-standalone", "waiting_approval", null, {
        id: "agenda-approval", sessionId: "agenda-standalone", kind: "other",
        title: "Confirm agenda approval", detail: "", command: null, cwd: null,
        options: [], createdAt: new Date().toISOString(),
      });
    });
    await settled();
    const hint = activityTrigger + " .work-activity-reply";
    assert.match(await textOf(hint), /Beta.*有新回复/, "Todo replies appear beside the bell");
    assert.doesNotMatch(await textOf(".toasts"), /已有新回复/);
    await expectResults(1, "Completion, reply, and delegation share one result for the Todo anchor");
    await view("attention");
    assert.ok(await exists(`.list-pane ${standaloneRow}`), "The active approval appears in Needs Me");
    assert.equal((await activityCounts()).running, 1, "Two running sessions share one Todo anchor and the approval adds no run");

    await view("inbox");
    await page(() => {
      window.agendaFixture.notifyReply("agenda-standalone");
      window.agendaFixture.setSessionStatus("agenda-standalone", "running");
    });
    await settled();
    assert.deepEqual(await activityCounts(), { results: 2, running: 2, followup: 1 },
      "The title bar combines Todo anchors and independent conversations");
    assert.equal(await page(() => document.querySelectorAll(".environment-actions button[data-activity-trigger]").length), 1,
      "All active categories collapse into one right-aligned icon trigger");
    assert.match(await textOf(hint), /Independent reply.*有新回复/, "Only the latest reply is previewed");
    const bellX = () => page(() => document.querySelector(".work-activity-icon-wrap").getBoundingClientRect().left);
    const beforeOpen = await bellX();
    await click(hint);
    assert.equal(await exists(hint), false, "Opening the activity list clears the preview");
    assert.equal(await bellX(), beforeOpen, "The bell stays in place when the preview disappears");
    const openSections = await page(() => [...document.querySelectorAll("[data-activity-panel][class='work-activity-section']")]
      .map((section) => section.dataset.activityPanel).sort());
    assert.deepEqual(openSections, ["followup", "results", "running"], "All three activity sections render inside the unified popup");
    await page(() => {
      window.agendaFixture.toast("success", "操作成功");
      window.agendaFixture.toast("error", "会话仍在处理消息，请稍后重试");
    });
    await waitFor(".toast.error");
    const placement = await page(() => {
      const rect = (selector) => document.querySelector(selector).getBoundingClientRect();
      const stack = rect(".toasts");
      const popup = rect('[data-activity-panel="all"]');
      const bell = rect(".work-activity-trigger");
      const right = Math.min(popup.right, stack.right);
      const left = Math.max(popup.left, stack.left);
      const hit = document.elementFromPoint((left + right) / 2, stack.top + 18);
      return {
        gap: stack.top - rect(".environment-bar").bottom,
        aligned: [...document.querySelectorAll(".toast")].every(el => Math.abs(innerWidth - el.getBoundingClientRect().right - 14) < 2),
        bell: !!document.elementFromPoint(bell.left + bell.width / 2, bell.top + bell.height / 2)?.closest(".work-activity-trigger"),
        menu: right > left && !!hit?.closest('[data-activity-panel="all"]'),
      };
    });
    assert.ok(placement.gap >= 6 && placement.gap <= 16 && placement.aligned && placement.bell && placement.menu,
      "Toasts align below the top right of the titlebar and keep the bell and notification menu clickable");
    await click(activityTrigger);
    await click(".toast.error");
    assert.equal(await exists(".toast.error"), false, "Clicking a toast dismisses it");
    await click(".toast.success");
    window.setContentSize(400, 480);
    await settled();
    await page(() => {
      window.agendaFixture.toast("warning", "长文本提示".repeat(300));
      window.agendaFixture.toast("error", "long-path/".repeat(300));
    });
    await waitFor(".toast.error");
    assert.ok(await page(() => [...document.querySelectorAll(".toast")].every(toast => {
      const box = toast.getBoundingClientRect();
      return box.top >= 40 && box.left >= 0 && box.right <= innerWidth - 8 && box.bottom <= innerHeight - 8 &&
        toast.scrollHeight > toast.clientHeight && toast.scrollWidth <= toast.clientWidth + 1;
    })), "Stacked long toasts wrap and scroll inside the narrow viewport");
    await click(".toast.error");
    await click(".toast.warning");
    window.setContentSize(1200, 780);
    await settled();
    assert.deepEqual(await sidebarSignals("全部 Todo"), [], "全部 Todo omits duplicate sidebar markers");
    for (const label of ["个人待办", "Agenda group", "对话"]) {
      assert.deepEqual(await sidebarSignals(label), ["results", "running"], `${label} shows both independent markers`);
      assert.match(await page((selector) => document.querySelector(selector).getAttribute("aria-description"), sideLink(label)),
        /有新结果.*执行中|执行中.*有新结果/, `${label} exposes both statuses to assistive technology`);
    }

    const sidebarSpinnerSync = await page(() => new Promise((resolve) => requestAnimationFrame(() => {
      const spinners = [...document.querySelectorAll(".side-nav .running-spinner")]
        .filter((el) => el.checkVisibility());
      resolve({
        titlebarSpinners: document.querySelectorAll(".environment-bar .running-spinner").length,
        spinners: spinners.map((el) => {
          const animation = el.getAnimations({ subtree: true }).find((entry) => entry.animationName === "agenta-spin");
          const rect = el.getBoundingClientRect();
          return {
            inSidebar: Boolean(el.closest(".side-nav")),
            startTime: animation?.startTime ?? null,
            playState: animation?.playState ?? null,
            transform: getComputedStyle(el, "::before").transform,
            outerTransform: getComputedStyle(el).transform,
            width: rect.width,
            height: rect.height,
          };
        }),
      });
    })));
    assert.equal(sidebarSpinnerSync.titlebarSpinners, 0, "Titlebar shows no duplicate running spinner");
    assert.ok(
      sidebarSpinnerSync.spinners.filter((entry) => entry.inSidebar).length >= 3,
      "All visible staggered sidebar spinners are present",
    );
    assert.ok(
      sidebarSpinnerSync.spinners.every((entry) => entry.playState === "running" && entry.startTime === 0 && entry.transform !== "none"),
      `Every sidebar spinner locks to timeline startTime=0: ${JSON.stringify(sidebarSpinnerSync)}`,
    );
    assert.ok(
      sidebarSpinnerSync.spinners.every((entry) => entry.outerTransform === "none" && Math.abs(entry.width - 12) <= 1 && Math.abs(entry.height - 12) <= 1),
      `Sidebar spinner outer box stays 12px while its ring rotates: ${JSON.stringify(sidebarSpinnerSync)}`,
    );
    assert.equal(
      new Set(sidebarSpinnerSync.spinners.map((entry) => entry.transform)).size,
      1,
      `Staggered sidebar spinners share the exact same rotation angle: ${JSON.stringify(sidebarSpinnerSync)}`,
    );

    const cdp = window.webContents.debugger;
    cdp.attach("1.3");
    await click(activityTrigger);
    for (const [kind, todoTitle] of [["results", "Beta"], ["running", "Follow-up fixture"]]) {
      const rows = await activityRows(kind);
      assert.equal(rows.length, 2, `${kind} shows one row for each counted item`);
      assert.ok(rows.some((text) => text.includes(todoTitle)), `${kind} includes ${todoTitle}`);
      assert.ok(rows.some((text) => text.includes("Independent reply")), `${kind} includes the independent conversation`);
    }
    assert.ok(await exists(`${sideLink("收件箱")}[aria-current="page"]`), "Viewing the activity list keeps the current page open");
    await click(activityTrigger);

    const enter = async () => {
      const key = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 };
      await cdp.sendCommand("Input.dispatchKeyEvent", { ...key, type: "keyDown", text: "\r", unmodifiedText: "\r" });
      await cdp.sendCommand("Input.dispatchKeyEvent", { ...key, type: "keyUp" });
      await settled();
    };
    await focus(activityTrigger);
    await enter();
    const followupRows = await activityRows("followup");
    assert.equal(followupRows.length, 1, "Enter opens the unified activity popup including follow-up");
    assert.match(followupRows[0], /Follow-up fixture/);
    await waitFor('[data-activity-panel="all"] [data-activity-item]:focus');
    await click(activityItems("followup"));
    assert.equal(await textOf("h1.todo-heading"), "Follow-up fixture", "Activating the follow-up row opens its Todo");
    assert.equal(await exists(followupsPanel), true, "The scheduled tab opens even while another turn is running");
    await view("inbox");

    for (const label of ["个人待办", "Agenda group"]) {
      const entry = `.side-entry:has(> .side-item[aria-label="${label}"])`;
      const button = `${entry} > .side-item`;
      const child = `${button} .side-label`;
      const menu = `${entry} > .side-context-menu[popover]:popover-open`;
      const pin = `${menu} [role=menuitem]`;
      const point = await page((selector) => {
        const { x, y, width, height } = document.querySelector(selector).getBoundingClientRect();
        return { x: Math.floor(x + width / 2), y: Math.floor(y + height / 2) };
      }, child);
      await cdp.sendCommand("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
      await settled();
      assert.ok(await exists(`${button}:hover`), `${label} is hovered`);
      assert.equal(await exists(`${entry} .side-more`), false, `${label} has no separate menu button`);

      await page((selector, { x, y }) => {
        document.querySelector(selector).dispatchEvent(new MouseEvent("contextmenu", {
          bubbles: true, cancelable: true, button: 2, clientX: x, clientY: y,
        }));
      }, child, point);
      await settled();
      assert.equal(await textOf(pin), "置顶", `${label} opens its right-click menu`);
      await click(pin);
      assert.equal(await exists(menu), false, `${label} menu closes after pinning`);

      await focus(button);
      await press("F10", { shiftKey: true });
      assert.equal(await textOf(`${pin}:focus`), "取消置顶", `${label} Shift+F10 opens and focuses the menu after pinning`);
      await press("Escape");
      assert.equal(await exists(menu), false, `${label} menu closes on Escape`);
      assert.ok(await exists(`${button}:focus`), `${label} regains focus on Escape`);

      await press("F10", { shiftKey: true });
      await click(pin);
      await press("F10", { shiftKey: true });
      assert.equal(await textOf(pin), "置顶", `${label} can be unpinned from the menu`);
      await press("Escape");
    }

    cdp.detach();

    await page(() => {
      window.agendaFixture.setSessionStatus("follow-origin", "waiting_input");
      window.agendaFixture.setSessionStatus("follow-other", "waiting_input");
      window.agendaFixture.setSessionStatus("agenda-standalone", "waiting_input");
    });
    await settled();
    assert.deepEqual(await sidebarSignals("个人待办"), ["followup", "results"], "Completing a turn restores the scheduled follow-up marker alongside unread results");
    for (const label of ["个人待办", "Agenda group", "全部 Todo", "对话"]) {
      await clickText(sidebarLabel, label);
      await expectResults(2, `Browsing ${label} preserves the global unread count`);
    }
    assert.deepEqual(await readCalls(), [], "Scope navigation does not acknowledge any result");

    const detailTab = ".todo-detail-nav button.tab";
    await click(activityTrigger);
    await click(`${activityItems("results")}[data-activity-item="todo:beta"]`);
    assert.equal(await textOf(`${detailTab}[aria-pressed="true"]`), "概览", "A completion opens its delivery overview");
    const completionRead = { method: "todo.markCompletionRead", params: { id: "beta", completedAt } };
    assert.deepEqual(await readCalls(), [completionRead], "Overview acknowledges the exact completion");
    await expectResults(2, "The Todo stays unread after viewing its completion");

    assert.deepEqual(await page(() => {
      const betaRow = document.querySelector('.list-pane button[data-todo-id="beta"]');
      const headingUnread = betaRow?.querySelector(".todo-item-heading > .todo-unread-line");
      const metaBlueChip = betaRow?.querySelector(".todo-meta .chip.blue");
      const sessionsTab = [...document.querySelectorAll(".todo-detail-nav button.tab")]
        .find((button) => button.textContent.trim() === "对话");
      const iconRect = sessionsTab?.querySelector("svg")?.getBoundingClientRect();
      const dotRect = sessionsTab?.querySelector(".todo-tab-unread-dot")?.getBoundingClientRect();
      const oldDot = sessionsTab?.querySelector(".conversation-tab-unread-dot");
      const trigger = document.querySelector("button[data-activity-trigger]");
      return {
        hasHeadingUnread: Boolean(headingUnread?.textContent.trim()),
        hasMetaBlueChip: Boolean(metaBlueChip),
        dotAfterIcon: Boolean(iconRect && dotRect && dotRect.left >= iconRect.right),
        hasOldDot: Boolean(oldDot),
        triggerPrimary: trigger?.dataset.activityPrimary,
        hasTriggerSvg: Boolean(trigger?.querySelector("svg")),
        hasTriggerPip: Boolean(trigger?.querySelector(".work-activity-pip")),
        triggerBg: trigger ? getComputedStyle(trigger).backgroundColor : null,
      };
    }), {
      hasHeadingUnread: true,
      hasMetaBlueChip: false,
      dotAfterIcon: true,
      hasOldDot: false,
      triggerPrimary: "results",
      hasTriggerSvg: true,
      hasTriggerPip: true,
      triggerBg: "rgba(0, 0, 0, 0)",
    }, "Done Todo unread result stays on right rail, sessions tab dot follows label, and results trigger is transparent with bell + pip");

    await clickText(detailTab, "对话");
    const linkedRead = { method: "session.markRead", params: { sessionId: "beta-unread" } };
    assert.deepEqual(await readCalls(), [completionRead, linkedRead], "The Todo conversation acknowledges its own session");
    await expectResults(2, "The delegated reply keeps its Todo anchor unread");
    await page(() => window.agendaFixture.setSessionUnread("beta-delegation-reply", false));
    await settled();
    await expectResults(1, "Clearing the last unread reply leaves the independent result");
    assert.deepEqual(await sidebarSignals("个人待办"), ["followup"], "Clearing results leaves the active scheduled follow-up marker on the project");
    assert.deepEqual(await sidebarSignals("对话"), ["results"], "The independent result remains visible in the sidebar");
    const readAttentionBadge = () => page(() => {
      const cs = getComputedStyle(document.querySelector('.side-item:has([data-icon="attention"]) .side-count'));
      return { background: cs.backgroundColor, color: cs.color };
    });
    await page(() => { document.documentElement.dataset.colorScheme = "light"; });
    await settled();
    const lightBadge = await readAttentionBadge();
    await page(() => { document.documentElement.dataset.colorScheme = "dark"; });
    await settled();
    const darkBadge = await readAttentionBadge();
    assert.ok(darkBadge.background !== "rgba(0, 0, 0, 0)" && lightBadge.background !== "rgba(0, 0, 0, 0)",
      `Needs Me badge has a tinted background in both themes (${JSON.stringify({ darkBadge, lightBadge })})`);
    assert.notEqual(darkBadge.background, lightBadge.background, "Needs Me badge background adapts between dark and light themes");
    assert.notEqual(darkBadge.color, lightBadge.color, "Needs Me badge text color adapts between dark and light themes");

    const axis = await sidebarGeometry();
    const axisDrift = {
      dot: Math.abs(axis.dialog.dot.cx - axis.dialog.slotCenter),
      clock: Math.abs(axis.personal.followup.cx - axis.personal.slotCenter),
      actions: Math.max(...axis.actions.map((cx) => Math.abs(cx - axis.dialog.dot.cx))),
      countRight: Math.abs(axis.rail.r - axis.dialog.contentRight),
    };
    assert.ok(axis.actions.length > 0 && Object.values(axisDrift).every((drift) => drift <= 0.5),
      `Single sidebar indicators center on the 20px trailing slot axis and count pills align right (${JSON.stringify(axisDrift)})`);

    await page(() => window.agendaFixture.setSessionStatus("agenda-standalone", "failed"));
    await settled();
    await click(activityTrigger);
    const [standaloneResult] = await activityRows("results");
    assert.match(standaloneResult, /Independent reply/);
    assert.match(standaloneResult, /执行失败/, "New results distinguish failed turns from replies");
    await click(activityItems("results"));
    assert.equal(await textOf("h1.todo-heading"), "Independent reply", "Clicking the result row opens its conversation");
    const standaloneRead = { method: "session.markRead", params: { sessionId: "agenda-standalone" } };
    assert.deepEqual(await readCalls(), [completionRead, linkedRead, standaloneRead], "The independent conversation acknowledges its own session");
    await expectResults(0, "Reading the independent conversation clears its activity");
    assert.deepEqual(await sidebarSignals("对话"), [], "Reading the independent result clears its marker");

    window.setContentSize(500, 780);
    await settled();
    await click(".agenda-narrow-back button");
    await page(() => window.agendaFixture.setSessionUnread("agenda-standalone", true));
    await settled();
    assert.deepEqual(await readCalls(), [completionRead, linkedRead, standaloneRead], "A conversation hidden behind the list stays unread");
    await expectResults(1, "The title bar shows unread activity from a hidden conversation in a narrow window");
    await click(standaloneRow);
    await expectResults(0, "Reopening the now-visible conversation clears its activity");

    window.setContentSize(500, 380);
    await page(() => {
      document.documentElement.dataset.font = "mono";
      document.documentElement.dataset.textSize = "large";
      window.agendaFixture.addUnreadConversations(100);
    });
    await settled();
    const displayedCount = await page((selector) => document.querySelector(selector).innerText.trim(), activityTrigger);
    assert.match(displayedCount, /^99\+$/, "The title bar displays 99+ for a three-digit count");
    assert.ok(await exists(`${activityTrigger}[data-activity-results="100"]`), "The results attribute retains the exact total");
    assert.ok(await page((selector) => Number(document.querySelector(selector)?.dataset.activityTotal) >= 100, activityTrigger),
      "The total attribute includes all active items");
    const clippedActivity = await page(() => [...document.querySelectorAll(".environment-bar button[data-activity-trigger]")]
      .filter((button) => {
        const bar = button.closest(".environment-bar").getBoundingClientRect();
        const box = button.getBoundingClientRect();
        return box.width === 0 || box.height === 0 || box.left < bar.left || box.right > bar.right || box.bottom > bar.bottom;
      }).map((button) => button.dataset.activityTotal));
    assert.deepEqual(clippedActivity, [], "The activity button fits in the title bar at 500px");
    assert.equal(await page(() => {
      const nav = document.querySelector(".side-nav");
      return nav.scrollWidth - nav.clientWidth;
    }), 0, "The compact sidebar does not scroll horizontally");

    await view("tasks");
    await page(() => {
      const { addTodo } = window.agendaFixture;
      addTodo("wait", "First validate the build", { prerequisiteIds: ["alpha"] });
      addTodo("block", "Blocked request", { status: "blocked", needsMeReason: "Missing signing key" });
      addTodo("long", "超长标题".repeat(96), { status: "needs_me", priority: "high",
        tags: ["A".repeat(100), "B".repeat(80), "C"], needsMeReason: "等待回答：22c7bc09-8650-48ff-a7cb-e15985dc41c5" });
    });
    await settled();
    window.setContentSize(420, 720);
    await settled();
    for (const label of ["列表", "四象限", "看板"]) {
      await click(layout(label));
      const item = (id, child) => page((id, child) =>
        document.querySelector(`button[data-todo-id="${id}"] ${child}`)?.innerText, id, child);
      const itemTitle = (id, child) => page((id, child) =>
        document.querySelector(`button[data-todo-id="${id}"] ${child}`)?.getAttribute("data-tooltip") ?? "", id, child);
      assert.equal(await item("wait", ".todo-item-next"), "前置 Todo");
      assert.match(await itemTitle("wait", ".todo-item-next"), /等待前置 Todo 完成：发布 ＳＤＫ/);
      assert.equal(await item("block", ".todo-item-next"), "待处理");
      assert.match(await itemTitle("block", ".todo-item-next"), /Missing signing key/);
      assert.equal(await item("long", ".todo-item-next"), "待处理");
      assert.match(await itemTitle("long", ".todo-item-next"), /等待回答/);
      assert.equal(await page(() => [...document.querySelectorAll(".todo-row.todo-item")].every((row) => {
        const title = row.querySelector(".todo-title");
        const style = getComputedStyle(title);
        const lineHeight = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.4;
        const subline = row.querySelector(".todo-item-subline");
        const subStyle = subline ? getComputedStyle(subline) : null;
        const subLineHeight = subStyle ? (parseFloat(subStyle.lineHeight) || parseFloat(subStyle.fontSize) * 1.4) : 0;
        return row.scrollWidth <= row.clientWidth + 1 &&
          style.whiteSpace === "nowrap" &&
          style.textOverflow === "ellipsis" &&
          title.getBoundingClientRect().height <= lineHeight + 2 &&
          (!subline || !subline.checkVisibility() || subline.getBoundingClientRect().height <= subLineHeight + 6);
      })), true, label);
      if (label === "四象限") assert.equal(await item("block", ".todo-item-stage"), "阻塞");
    }
    await click('.side-item:has([data-icon="attention"])');
    assert.deepEqual(await ids(), ["long", "block", "paused"], "Needs Me includes the pending question and excludes ordinary prerequisite waits");
    assert.equal(await textOf(`${row("paused")} .todo-item-heading .need-line`), "待回答");
    assert.match(await page((selector) => document.querySelector(selector)?.getAttribute("data-tooltip") ?? "", `${row("paused")} .need-line`), /确认跟进范围/);
    assert.equal(await page(() => [...document.querySelectorAll(".list-pane .todo-row.todo-item")].every((row) => {
      const subline = row.querySelector(".todo-item-subline");
      const subStyle = subline ? getComputedStyle(subline) : null;
      const subLineHeight = subStyle ? (parseFloat(subStyle.lineHeight) || parseFloat(subStyle.fontSize) * 1.4) : 0;
      return !row.querySelector(".todo-item-subline .todo-item-next") &&
        !row.querySelector(".todo-meta .todo-new-result") &&
        (!subline || !subline.checkVisibility() || subline.getBoundingClientRect().height <= subLineHeight + 6);
    })), true, "Needs Me rows stay strictly 2 lines with concise status on Line 1 right");
    assert.equal(await page(() => window.agendaFixture.calls.some((method) => /^(todo|session)\.(update|create|send)/.test(method))), false);

    // Wide layout: draggable vertical column splitters persist widths, support keyboard/double-click reset, and keep titles single-line
    window.setContentSize(1280, 800);
    await view("tasks");
    await click(layout("列表"));
    await settled();
    await waitFor(".pane-resizer-list");
    await settled();
    assert.equal(await page(() => Boolean(document.querySelector(".pane-resizer-sidebar")?.checkVisibility() &&
      document.querySelector(".pane-resizer-list")?.checkVisibility())), true);

    const setRunningPair = (status) => page((value) => {
      for (const id of ["unread-0", "unread-1"]) window.agendaFixture.setSessionStatus(id, value);
    }, status);
    const spinnerFrames = () => page(() => new Promise((resolve) => {
      const frames = [];
      const tick = () => {
        frames.push([...document.querySelectorAll(".side-nav .running-spinner")].filter((el) => el.checkVisibility()).map((el) => {
          const box = el.getBoundingClientRect();
          const anim = el.getAnimations({ subtree: true }).find((entry) => entry.animationName === "agenta-spin");
          return {
            size: [box.width, box.height], outer: getComputedStyle(el).transform,
            pseudo: getComputedStyle(el, "::before").transform, state: anim?.playState ?? null, start: anim?.startTime ?? null,
          };
        }));
        frames.length < 8 ? requestAnimationFrame(tick) : resolve(frames);
      };
      requestAnimationFrame(tick);
    }));
    const expectSpinner = (row, label) => {
      assert.ok(row?.spinner, `${label}: spinner is rendered`);
      assert.ok(Math.abs(row.spinner.w - 12) <= 1 && Math.abs(row.spinner.h - 12) <= 1,
        `${label}: spinner outer box stays 12px (${JSON.stringify(row.spinner)})`);
      assert.equal(row.spinner.outer, "none", `${label}: outer spinner box is not transformed`);
      assert.equal(row.spinner.state, "running", `${label}: ring animation runs normally`);
    };

    await page(() => window.agendaFixture.setSessionStatus("unread-0", "running"));
    await settled();
    const single = (await sidebarGeometry()).dialog;
    expectSpinner(single, "Single running with unread");
    assert.equal(single.running.numbered, null, "One running session is not numbered");
    assert.equal(single.digit, null, "Single running row shows no count digit");
    assert.ok(single.dot && !single.overlap.dotSpinner, "Unread dot stays visible beside the single spinner without overlapping");
    assert.ok(single.dot.r <= single.running.l - 4,
      `Unread dot keeps a clean gap left of the spinner (${JSON.stringify({ dot: single.dot, running: single.running })})`);
    assert.ok(Math.abs(single.running.cx - single.slotCenter) <= 0.5,
      `Single spinner centers on the 20px trailing slot axis (${JSON.stringify(single)})`);

    await setRunningPair("running");
    await settled();
    const pairState = await sidebarGeometry();
    const pair = pairState.dialog;
    expectSpinner(pair, "Multiple running with unread");
    assert.equal(pair.running.numbered, "true", "Multiple running sessions render the numbered pill");
    assert.equal(pair.digit.text, "2");
    assert.ok(pair.digit.l >= pair.spinner.r,
      `Running digit sits right of the spinner (${JSON.stringify({ spinner: pair.spinner, digit: pair.digit })})`);
    assert.deepEqual(pair.overlap, { dotSpinner: false, dotDigit: false, spinnerDigit: false },
      "Spinner, running digit and unread dot bounding boxes never intersect");
    assert.ok(pair.dot.r <= pair.running.l - 4, "Unread dot stays left of the numbered running pill");
    assert.ok(Math.abs(pair.running.r - pairState.rail.r) <= 0.5, "Numbered running pill right edge aligns with the count pill slot");
    assert.ok(Math.abs(pair.running.h - pairState.rail.h) <= 0.5, "Numbered running pill height matches the count pill");

    const sample = (await spinnerFrames()).flat();
    assert.ok(sample.length > 0 && sample.every((entry) => Math.abs(entry.size[0] - 12) <= 1 && Math.abs(entry.size[1] - 12) <= 1 &&
      entry.outer === "none" && entry.state === "running" && entry.start === 0),
      `Running spinner outer box stays 12px during normal animation (${JSON.stringify(sample.slice(0, 2))})`);
    assert.ok(new Set(sample.map((entry) => entry.pseudo)).size > 1,
      "Running spinner pseudo-element rotates during normal animation");

    const motionCdp = window.webContents.debugger;
    motionCdp.attach("1.3");
    await motionCdp.sendCommand("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    await settled();
    const reduced = await page(() => {
      const spinner = document.querySelector(".side-nav .running-spinner");
      return [
        matchMedia("(prefers-reduced-motion: reduce)").matches,
        getComputedStyle(spinner, "::before").transform,
        spinner.getAnimations({ subtree: true }).filter((entry) => entry.animationName === "agenta-spin").length,
      ];
    });
    assert.deepEqual(reduced, [true, "none", 0], "Reduced motion stops the rotating ring");
    await motionCdp.sendCommand("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "no-preference" }] });
    await settled();
    motionCdp.detach();

    window.setContentSize(500, 780);
    await settled();
    const rail = await sidebarGeometry();
    expectSpinner(rail.dialog, "Rail running");
    assert.equal(rail.dialog.running.numbered, null, "Rail omits the numbered pill");
    assert.equal(rail.dialog.digit, null, "Rail shows only the spinner without a digit");
    assert.ok(Math.abs(rail.sidebarWidth - 52) <= 1, "Compact sidebar stays 52px wide");
    assert.ok(Math.abs(rail.dialog.signals.w - 12) <= 1, "Rail signal column stays 12px wide");
    assert.equal(rail.navOverflow, 0, "Rail signals do not cause horizontal overflow");
    window.setContentSize(1280, 800);
    await settled();

    await setRunningPair("waiting_input");
    await settled();

    const beforeSidebar = await page(() => document.querySelector(".sidebar").getBoundingClientRect().width);
    const beforeList = await page(() => document.querySelector(".list-pane").getBoundingClientRect().width);

    await page(() => {
      const handle = document.querySelector(".pane-resizer-sidebar");
      const rect = handle.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      const y = rect.top + 80;
      handle.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerId: 1, clientX: x, clientY: y }));
      window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, cancelable: true, pointerId: 1, clientX: x + 48, clientY: y }));
      window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, pointerId: 1, clientX: x + 48, clientY: y }));
    });
    await settled();
    const afterSidebarDrag = await page(() => document.querySelector(".sidebar").getBoundingClientRect().width);
    assert.equal(Math.round(afterSidebarDrag), Math.round(beforeSidebar + 48));

    await page(() => {
      const handle = document.querySelector(".pane-resizer-list");
      const rect = handle.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      const y = rect.top + 80;
      handle.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerId: 2, clientX: x, clientY: y }));
      window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, cancelable: true, pointerId: 2, clientX: x + 60, clientY: y }));
      window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, pointerId: 2, clientX: x + 60, clientY: y }));
    });
    await settled();
    const afterListDrag = await page(() => document.querySelector(".list-pane").getBoundingClientRect().width);
    assert.equal(Math.round(afterListDrag), Math.round(beforeList + 60));

    await page(() => {
      const handle = document.querySelector(".pane-resizer-list");
      handle.focus();
      handle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    });
    await settled();
    const afterListKey = await page(() => document.querySelector(".list-pane").getBoundingClientRect().width);
    assert.equal(Math.round(afterListKey), Math.round(beforeList + 76));

    const storedWidths = await page(() => JSON.parse(localStorage.getItem("agenta.pane-widths") || "{}"));
    assert.equal(storedWidths.sidebar, Math.round(beforeSidebar + 48));
    assert.equal(storedWidths.list, Math.round(beforeList + 76));

    assert.equal(await page(() => {
      const title = document.querySelector('button[data-todo-id="long"] .todo-title');
      const style = getComputedStyle(title);
      const lineHeight = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.4;
      return style.whiteSpace === "nowrap" && style.textOverflow === "ellipsis" &&
        title.getBoundingClientRect().height <= lineHeight + 2;
    }), true, "Long title stays single-line with ellipsis after resizing columns");

    await page(() => {
      document.querySelector(".pane-resizer-sidebar").dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      document.querySelector(".pane-resizer-list").dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    await settled();
    assert.equal(Math.round(await page(() => document.querySelector(".sidebar").getBoundingClientRect().width)), Math.round(beforeSidebar));
    assert.equal(Math.round(await page(() => document.querySelector(".list-pane").getBoundingClientRect().width)), Math.round(beforeList));
    assert.equal(await page(() => localStorage.getItem("agenta.pane-widths")), null);

    const priorityMetric = () => page(() => {
      const alphaRow = document.querySelector('.list-pane button[data-todo-id="alpha"]');
      const rowRect = alphaRow.getBoundingClientRect();
      const metaEnd = alphaRow.querySelector(".todo-meta .todo-meta-end");
      const priority = metaEnd?.querySelector(".todo-item-priority");
      const time = metaEnd?.querySelector(".todo-item-time");
      const rect = priority?.getBoundingClientRect();
      const timeRect = time?.getBoundingClientRect();
      return {
        inHeading: Boolean(alphaRow.querySelector(".todo-item-heading .todo-item-priority")),
        inMetaEnd: Boolean(priority),
        hasRunningOnHeading: Boolean(alphaRow.querySelector(".todo-item-heading .todo-running-line")),
        iconOnly: priority?.textContent.trim() === "",
        title: priority?.getAttribute("data-tooltip") ?? null,
        beforeTime: Boolean(rect && timeRect) && rect.right <= timeRect.left,
        left: rect ? Math.round((rect.left - rowRect.left) * 10) / 10 : null,
        top: rect ? Math.round((rect.top - rowRect.top) * 10) / 10 : null,
        timeRightGap: timeRect ? Math.round((rowRect.right - timeRect.right) * 10) / 10 : null,
      };
    });
    const idlePriority = await priorityMetric();
    assert.equal(idlePriority.inHeading, false, "Urgent priority renders inside .todo-meta when idle");
    assert.equal(idlePriority.inMetaEnd, true, "Urgent priority renders inside .todo-meta-end");
    assert.equal(idlePriority.iconOnly, true, "Urgent priority renders as a pure icon");
    assert.match(idlePriority.title ?? "", /紧急/, "Urgent priority exposes its label through the tooltip");
    assert.equal(idlePriority.beforeTime, true, "Urgent priority sits left of the relative time");
    assert.equal(idlePriority.hasRunningOnHeading, false);
    assert.ok(Number.isFinite(idlePriority.timeRightGap) && idlePriority.timeRightGap <= 18,
      `Relative time aligns to the right edge when idle (gap=${idlePriority.timeRightGap})`);
    await page(() => {
      window.agendaFixture.addSession("alpha-run", "alpha", "Alpha run", "running");
    });
    await settled();
    const runningPriority = await priorityMetric();
    assert.equal(runningPriority.inHeading, false);
    assert.equal(runningPriority.inMetaEnd, true);
    assert.equal(runningPriority.iconOnly, true);
    assert.match(runningPriority.title ?? "", /紧急/);
    assert.equal(runningPriority.beforeTime, true, "Urgent priority still sits left of the relative time while running");
    assert.equal(runningPriority.hasRunningOnHeading, true, "Running indicator renders on Line 1 right");
    assert.deepEqual(await page(() => {
      const indicator = document.querySelector('.list-pane button[data-todo-id="alpha"] .todo-item-heading .todo-running-line');
      return {
        hasSpinner: Boolean(indicator?.querySelector(".running-spinner")),
        text: indicator?.textContent?.trim() ?? null,
        title: indicator?.getAttribute("data-tooltip") ?? null,
      };
    }), { hasSpinner: true, text: "Agent 执行中", title: "Agent 执行中" });
    assert.ok(Number.isFinite(runningPriority.timeRightGap) && runningPriority.timeRightGap <= 18,
      `Relative time stays aligned to the right edge when running (gap=${runningPriority.timeRightGap})`);
    assert.ok(
      Number.isFinite(runningPriority.top) && Number.isFinite(idlePriority.top) &&
        Math.abs(runningPriority.top - idlePriority.top) <= 0.5,
      `Priority icon keeps its vertical position when transitioning idle -> running (idle=${JSON.stringify(idlePriority)}, running=${JSON.stringify(runningPriority)})`,
    );

    await page(() => {
      window.agendaFixture.addPendingAction({
        id: "alpha-review",
        todoId: "alpha",
        sessionId: "alpha-session",
        title: "Accept Alpha",
        action: { kind: "todoComplete" },
        status: "pending",
        createdAt: new Date().toISOString(),
      });
    });
    await settled();
    assert.deepEqual(await page(() => {
      const indicator = document.querySelector('.list-pane button[data-todo-id="alpha"] .todo-item-heading .need-line[data-step="review"][data-concurrent-running]');
      const before = indicator ? getComputedStyle(indicator, "::before") : null;
      return {
        text: indicator?.textContent?.trim() ?? null,
        hasSpinner: Boolean(indicator?.querySelector(".running-spinner")),
        beforeContent: before?.content ?? null,
      };
    }), { text: "待验收 · 执行中", hasSpinner: true, beforeContent: "none" },
    "Dual-state review + concurrent running Todo displays 待验收 · 执行中 with right-aligned spinner and suppresses the static dot");

    await page(() => {
      window.agendaFixture.addTodo("empty-draft", "Draft fixture", { projectId: "empty" });
    });
    await settled();
    await click(row("empty-draft"));
    await page(() => [...document.querySelectorAll(".todo-detail-nav button.tab")]
      .find((button) => button.textContent.trim() === "对话").click());
    await waitFor('.todo-session-body [data-composer-input="true"]');
    await page(async (text) => {
      const input = document.querySelector('.todo-session-body [data-composer-input="true"]');
      input.focus();
      const range = document.createRange();
      range.selectNodeContents(input);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
      await new Promise((r) => setTimeout(r, 10));
      if (input.getAttribute("data-markdown-value")) {
        document.execCommand("delete", false);
      }
      if (text) document.execCommand("insertText", false, text);
    }, "Draft sidebar note");
    await waitFor('.side-nav .side-item[aria-label="空项目"] [data-sidebar-signal="draft"]');
    assert.deepEqual(await sidebarSignals("空项目"), ["draft"], "Personal project row surfaces draft signal");
    assert.deepEqual(await sidebarSignals("全部 Todo"), [], "全部 Todo keeps omitting duplicate sidebar markers");

    // Draft + unread results stay visible while a queued chief review moves
    // pending -> running -> passed without counting as running until running.
    const runningBeforeQueue = (await activityCounts()).running;
    await page(() => {
      const now = new Date().toISOString();
      const { addTodo, addSession, addPendingAction } = window.agendaFixture;
      addTodo("queued-chief", "Queued chief review", { projectId: "empty", status: "in_progress" });
      addSession("queued-chief-session", "queued-chief", "Queued chief delivery", "waiting_input");
      addPendingAction({
        id: "queued-chief-action", todoId: "queued-chief", sessionId: "queued-chief-session",
        title: "Queued chief delivery", action: { kind: "todoComplete" }, status: "pending",
        autoAuthorized: false, createdAt: now,
        chiefReview: { status: "pending", agentId: "agenda-agent", agentName: "Fixture agent",
          round: 1, maxRounds: 2, summary: "", checks: [], updatedAt: now },
      });
    });
    await settled();
    await page(() => window.agendaFixture.setSessionUnread("queued-chief-session", true));
    await settled();
    const queuedRow = () => page((selector) => {
      const status = document.querySelector(`${selector} .todo-item-heading .todo-item-next`);
      return { text: status?.textContent?.trim() ?? null, spinner: Boolean(status?.querySelector(".running-spinner")) };
    }, row("queued-chief"));
    assert.deepEqual(await sidebarSignals("空项目"), ["draft", "results"],
      "Queued chief review does not count as running while draft and unread results remain");
    assert.equal((await activityCounts()).running, runningBeforeQueue);
    assert.deepEqual(await queuedRow(), { text: "等待总管初审", spinner: false },
      "Queued chief review shows its waiting text without a spinner");
    await page(() => window.agendaFixture.setChiefReview("queued-chief-action", "running"));
    await settled();
    assert.deepEqual(await sidebarSignals("空项目"), ["results", "running"],
      "Running chief review adds the project running signal");
    assert.equal((await activityCounts()).running, runningBeforeQueue + 1,
      "Only an actually running chief review increments running activity");
    assert.deepEqual(await queuedRow(), { text: "总管初审中", spinner: true });
    await page(() => window.agendaFixture.setChiefReview("queued-chief-action", "passed"));
    await settled();
    assert.deepEqual(await sidebarSignals("空项目"), ["draft", "results"],
      "Finishing chief review clears the running signal and restores draft + unread markers");
    assert.equal((await activityCounts()).running, runningBeforeQueue,
      "Finishing chief review decrements running activity");
    assert.deepEqual(await queuedRow(), { text: "待验收", spinner: false });
    await page(() => window.agendaFixture.setSessionUnread("queued-chief-session", false));
    await settled();
    assert.deepEqual(await sidebarSignals("空项目"), ["draft"]);

    await view("tasks");
    await click(row("empty-draft"));
    await page(() => [...document.querySelectorAll(".todo-detail-nav button.tab")]
      .find((button) => button.textContent.trim() === "对话").click());
    await waitFor('.todo-session-body [data-composer-input="true"][data-markdown-value*="Draft sidebar note"]');
    await page(async () => {
      const input = document.querySelector('.todo-session-body [data-composer-input="true"]');
      input.focus();
      const range = document.createRange();
      range.selectNodeContents(input);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
      await new Promise((r) => setTimeout(r, 10));
      document.execCommand("delete", false);
    });
    await settled();
    assert.deepEqual(await sidebarSignals("空项目"), [], "Clearing draft clears sidebar draft signal");

    // Todo rows expose quick actions and a right-click / Shift+F10 menu.
    await loadAgenda();
    await settled();
    await view("tasks");
    await click(layout("列表"));
    await click(row("alpha"));
    await waitFor(`${row("alpha")}.selected`);

    const todoWrap = (id) => `.list-pane .todo-row-wrap:has(> button.todo-row.todo-item[data-todo-id="${id}"])`;
    const todoMenu = '.todo-row-menu[role="menu"]';
    const hoverCdp = window.webContents.debugger;
    hoverCdp.attach("1.3");
    const hoverTodoRow = async (id) => {
      const point = await page((selector) => {
        const button = document.querySelector(selector);
        button.scrollIntoView({ block: "center" });
        const { x, y, width, height } = button.getBoundingClientRect();
        return { x: Math.floor(x + width / 2), y: Math.floor(y + height / 2) };
      }, row(id));
      await hoverCdp.sendCommand("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
      await settled();
    };
    const openTodoMenu = async (id, keyboard = false) => {
      await focus(row(id));
      if (keyboard) {
        await press("F10", { shiftKey: true });
      } else {
        await page((selector) => {
          const button = document.querySelector(selector);
          const rect = button.getBoundingClientRect();
          button.dispatchEvent(new MouseEvent("contextmenu", {
            bubbles: true, cancelable: true, button: 2,
            clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2,
          }));
        }, row(id));
        await settled();
      }
      await waitFor(todoMenu);
    };
    const selectedAlpha = () => exists(`${row("alpha")}.selected`);
    const todoCalls = () => page(() => window.agendaFixture.todoCalls);

    await hoverTodoRow("tomorrow");
    assert.deepEqual(await page((wrap, id) => {
      const wrapper = document.querySelector(wrap);
      const button = wrapper?.querySelector(`:scope > button.todo-row.todo-item[data-todo-id="${id}"]`);
      const actions = wrapper?.querySelector(":scope > .todo-row-actions");
      return {
        wrapped: Boolean(button && actions),
        visible: actions ? getComputedStyle(actions).pointerEvents === "auto" : false,
        actionNames: [...(actions?.querySelectorAll(".todo-row-action") ?? [])].map((action) => action.dataset.action).sort(),
      };
    }, todoWrap("tomorrow"), "tomorrow"), { wrapped: true, visible: true, actionNames: ["archive", "edit"] },
      "Hovering a non-selected Todo row reveals its edit and archive quick actions");

    await click(`${todoWrap("tomorrow")} .todo-row-action[data-action="edit"]`);
    await waitFor("#edit-todo-title");
    assert.equal(await page(() => document.querySelector("#edit-todo-title").value), "Midnight deadline",
      "Quick edit targets the hovered non-selected Todo");
    assert.equal(await selectedAlpha(), true, "Quick edit keeps the selected Todo unchanged");
    await press("Escape");
    assert.equal(await exists(".modal"), false, "Escape closes the Todo edit modal");

    await openTodoMenu("tomorrow");
    assert.deepEqual(await page((menu) => [...document.querySelectorAll(`${menu} button[data-item]`)].map((item) => item.dataset.item),
      todoMenu), ["edit", "complete", "archive", "delete"], "Right-click opens the Todo row menu");
    await press("Escape");
    assert.equal(await exists(todoMenu), false, "Escape closes the Todo row menu");
    assert.equal(await exists(`${row("tomorrow")}:focus`), true, "Escape returns focus to the Todo row");

    await page(() => {
      window.agendaFixture.deleteConfirmations = [];
      window.confirm = (message) => {
        window.agendaFixture.deleteConfirmations.push(message);
        return true;
      };
    });
    await openTodoMenu("tomorrow");
    await click(`${todoMenu} button[data-item="delete"]`);
    await settled();
    assert.equal(
      await page(() => window.agendaFixture.deleteConfirmations.at(-1)),
      "删除 Todo「Midnight deadline」？关联的定时跟进和记忆也会清理，会话将归档并保留历史。",
    );
    assert.equal(await exists(row("tomorrow")), false, "Hide the Todo before the delete RPC resolves");
    await page(() => { window.agendaFixture.failDeletion(); delete window.confirm; });
    await waitFor(row("tomorrow"));
    assert.equal(await selectedAlpha(), true, "A failed deletion leaves the selected Todo unchanged");

    await openTodoMenu("tomorrow", true);
    await click(`${todoMenu} button[data-item="edit"]`);
    await waitFor("#edit-todo-title");
    assert.equal(await page(() => document.querySelector("#edit-todo-title").value), "Midnight deadline",
      "Shift+F10 menu edit targets the focused non-selected Todo");
    await press("Escape");
    assert.equal(await exists(".modal"), false, "Escape closes the menu edit modal");

    await hoverTodoRow("tomorrow");
    await click(`${todoWrap("tomorrow")} .todo-row-action[data-action="archive"]`);
    assert.equal(await exists(row("tomorrow")), false, "Quick archive removes the hovered Todo");
    assert.deepEqual((await todoCalls()).at(-1), { method: "todo.update", params: { id: "tomorrow", status: "archived" } },
      "Quick archive targets the hovered non-selected Todo");
    assert.equal(await selectedAlpha(), true, "Archiving another Todo keeps the selected Todo unchanged");

    await click('.side-item[data-tooltip="已归档 Todo"]');
    await waitFor(`${todoWrap("tomorrow")} .todo-row-action[data-action="restore"]`);
    await hoverTodoRow("tomorrow");
    await click(`${todoWrap("tomorrow")} .todo-row-action[data-action="restore"]`);
    assert.equal(await exists(row("tomorrow")), false, "Quick restore removes the Todo from the archive list");
    assert.deepEqual((await todoCalls()).at(-1), { method: "todo.complete", params: { id: "tomorrow", done: false } },
      "Quick restore targets the archived Todo");
    await click(allTodoLink);
    await waitFor(row("tomorrow"));

    await page(() => window.agendaFixture.setSessionStatus("follow-origin", "running"));
    await settled();
    for (const [id, reason] of [["follow", /当前回合结束后可用/], ["paused", /请先处理待审批或待验收的请求/]]) {
      await hoverTodoRow(id);
      const archive = await page((wrap) => {
        const action = document.querySelector(`${wrap} .todo-row-action[data-action="archive"]`);
        return {
          disabled: Boolean(action?.disabled),
          reason: [action?.getAttribute("aria-description"), action?.getAttribute("data-tooltip")].filter(Boolean).join(" "),
        };
      }, todoWrap(id));
      assert.equal(archive.disabled, true, `${id} Todo disables its archive quick action`);
      assert.match(archive.reason, reason, `${id} Todo exposes its archive block reason`);
      await openTodoMenu(id, true);
      assert.equal(await page((menu) => document.querySelector(`${menu} button[data-item="archive"]`)?.disabled, todoMenu), true,
        `${id} Todo disables the archive menu item`);
      await press("Escape");
      assert.equal(await exists(todoMenu), false);
    }
    assert.deepEqual((await todoCalls()).map((call) => call.params.id), ["tomorrow", "tomorrow"],
      "Blocked archive actions send no Todo mutations");
    hoverCdp.detach();

    assert.deepEqual(errors, []);
    console.log("PASS: Todo agenda search, keyboard, filters, dates, archive, tags, status alignment, scheduled follow-ups, completed Todo continuations, sidebar preferences, title bar activity, context menus and subscription quota hover");
  } finally {
    window.destroy();
  }
}

app.whenReady().then(run).then(() => exit(0), (error) => {
  console.error(error);
  exit(1);
});

function exit(code) {
  rmSync(profile, { recursive: true, force: true });
  app.exit(code);
}
