const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { app, BrowserWindow } = require("electron");

const profile = mkdtempSync(join(tmpdir(), "agenta-background-limits-"));
app.setPath("userData", profile);
app.on("window-all-closed", () => {});

function installFixture() {
  const at = new Date().toISOString();
  const snapshot = {
    settings: { onboarded: true, theme: "dark" },
    todos: [{ id: "todo", title: "待核对", description: "", doneWhen: "", status: "needs_me",
      needsMeReason: "核对记录", priority: "medium", quadrant: "not_urgent_important",
      tags: [], workspaceIds: [], prerequisiteIds: [], pullRequests: [], plan: [], createdAt: at, updatedAt: at }],
    agents: [], groups: [], memberships: [], workspaces: [], sessions: [], inbox: [], routines: [],
    memories: [], pendingActions: [], runtimes: [], machines: [], sources: [], appVersion: "test", home: "/fixture",
  };
  const fixture = { writes: [], rejectSave: false };
  window.limitsFixture = fixture;
  window.WebSocket = class {
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = 0;

    constructor() {
      queueMicrotask(() => { this.readyState = 1; this.onopen?.(); });
    }

    close() { this.readyState = 3; }

    send(message) {
      const { id, method, params } = JSON.parse(message);
      const emit = (value) => this.onmessage?.({ data: JSON.stringify(value) });
      const reply = (result) => emit({ jsonrpc: "2.0", id, result });
      switch (method) {
        case "app.bootstrap": return reply(snapshot);
        case "background.inspect": return reply({ paused: false, runs: [] });
        case "settings.update":
          fixture.writes.push(params);
          if (fixture.rejectSave) {
            return emit({ jsonrpc: "2.0", id, error: { code: -32000, message: "保存暂不可用" } });
          }
          snapshot.settings.backgroundLimits = params.backgroundLimits;
          emit({ type: "settingsUpdated", settings: snapshot.settings });
          return reply(snapshot.settings);
        default: return reply([]);
      }
    }
  };
}

async function run() {
  app.dock?.hide();
  const { createServer } = await import("vite");
  const vite = await createServer({ root: resolve(__dirname, ".."), logLevel: "error",
    server: { host: "127.0.0.1", port: 0, hmr: false, ws: false, watch: null } });
  let win;
  try {
    await vite.listen();
    const url = vite.resolvedUrls.local[0];
    const preload = join(profile, "fixture.cjs");
    writeFileSync(preload, `(${installFixture})()`);
    win = new BrowserWindow({ show: false, width: 1280, height: 850,
      webPreferences: { preload, contextIsolation: false, backgroundThrottling: false } });
    win.webContents.session.webRequest.onBeforeRequest(({ url: requestUrl }, respond) => {
      respond({ cancel: /^(https?|wss?):/.test(requestUrl) && !requestUrl.startsWith(url) });
    });
    await win.loadURL(url);

    const page = (fn, ...args) => win.webContents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`);
    const find = async (selector, label, click = false) => {
      for (let attempt = 0; attempt < 250; attempt += 1) {
        if (await page((selector, label, click) => {
          const element = [...document.querySelectorAll(selector)].find((node) =>
            node.getClientRects().length && (!label || node.textContent.trim() === label));
          if (!element) return false;
          if (click) element.click();
          return true;
        }, selector, label ?? null, click)) return;
        await delay(20);
      }
      assert.fail(`Missing ${selector} ${label ?? ""}\n${await page(() => document.body.innerText)}`);
    };
    const click = (selector, label) => find(selector, label, true);
    const read = (selector, property) => page((selector, property) =>
      document.querySelector(selector)?.[property] ?? null, selector, property);
    const fill = (selector, value) => page((selector, value) => {
      const input = document.querySelector(selector);
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }, selector, value);
    const writes = () => page(() => window.limitsFixture.writes);
    const master = "#background-limits-enabled";
    const sessions = "#background-limits-sessions";
    const timers = "#background-limits-timers";
    const quota = "#background-limits-window-enabled";
    const hours = "#background-limits-hours";
    const total = "#background-limits-total";
    const perTodo = "#background-limits-per-todo";
    const saveButton = ".background-limit-settings button[type=submit]";
    const save = async (expected) => {
      await click(`${saveButton}:enabled`);
      await find(`${saveButton}:disabled`, "保存");
      assert.deepEqual((await writes()).at(-1), { backgroundLimits: expected });
    };

    await click(".todo-row");
    await click(".tab", "定时跟进");
    await find('section[aria-label="定时跟进"] h2');
    assert.equal(await read(master, "checked"), null);

    await click(".side-settings");
    await click(".settings-nav-item", "定时任务");
    await find(".settings-heading h1", "定时任务");
    assert.equal(await read(master, "checked"), null);
    await click(".settings-nav-item", "后台限流");
    await find(".settings-heading h1", "后台限流");
    assert.equal(await read(master, "checked"), false);
    assert.equal(await read(sessions, "value"), null);
    await click(master);
    assert.equal(await read(sessions, "value"), "3");
    assert.equal(await read(timers, "value"), "");
    assert.equal(await read(quota, "checked"), false);
    await save({ enabled: true, maxConcurrentSessions: 3, maxConcurrentTimers: null, launchWindow: null });

    await fill(sessions, "");
    await click(quota);
    const checkControls = async () => {
      const controls = await page((ids) => ids.map((id) => {
        const control = document.querySelector(id);
        const bounds = control.getBoundingClientRect();
        const card = control.closest(".settings-panel").getBoundingClientRect();
        return { width: bounds.width, right: card.right - bounds.right };
      }), [master, sessions, timers, quota, hours, total, perTodo]);
      assert.ok(controls.every(({ width, right }) => width < 125 && right > 0 && right < 24),
        `Controls stay compact and align to the card's right edge: ${JSON.stringify(controls)}`);
    };
    await checkControls();
    win.setSize(680, 800);
    await delay(100);
    await checkControls();
    win.setSize(1280, 850);
    assert.deepEqual(await Promise.all([hours, total, perTodo].map((id) => read(id, "value"))), ["24", "48", "6"]);
    assert.deepEqual(await Promise.all([hours, total].map((id) => read(id, "max"))), ["65535", "4294967295"]);
    for (const invalid of ["", "65536"]) {
      await fill(hours, invalid);
      await click(saveButton);
      assert.equal((await writes()).length, 1);
    }
    await fill(hours, "65535");
    await fill(total, "");
    for (const invalid of ["0", "1.5", "4294967296"]) {
      await fill(perTodo, invalid);
      await click(saveButton);
      assert.equal((await writes()).length, 1);
    }
    await fill(perTodo, "4294967295");
    await page(() => { window.limitsFixture.rejectSave = true; });
    await click(saveButton);
    await find(".toast.error", "保存暂不可用");
    assert.equal(await read(perTodo, "value"), "4294967295");
    await page(() => { window.limitsFixture.rejectSave = false; });
    const rolling = { enabled: true, maxConcurrentSessions: null, maxConcurrentTimers: null,
      launchWindow: { hours: 65535, maxTotal: null, maxPerTodo: 4294967295 } };
    await save(rolling);

    await fill(perTodo, "0");
    await fill(timers, "4");
    await click(master);
    assert.equal(await read(hours, "value"), null);
    await save({ ...rolling, enabled: false, maxConcurrentTimers: 4 });
    await click(".settings-nav-item", "通用");
    await click(".settings-nav-item", "后台限流");
    await click(master);
    assert.equal(await read(sessions, "value"), "");
    assert.equal(await read(timers, "value"), "4");
    assert.equal(await read(quota, "checked"), true);
    assert.deepEqual(await Promise.all([hours, total, perTodo].map((id) => read(id, "value"))), ["65535", "", "4294967295"]);
    await click(quota);
    await save({ enabled: true, maxConcurrentSessions: null, maxConcurrentTimers: 4, launchWindow: null });

    console.log("Background limits settings passed");
  } finally {
    win?.destroy();
    await vite.close();
  }
}

function finish(code) {
  try {
    rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  } catch (error) {
    console.error(error);
    code = 1;
  }
  app.exit(code);
}

app.whenReady().then(run).then(
  () => finish(0),
  (error) => { console.error(error); finish(1); },
);
