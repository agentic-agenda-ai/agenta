const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { app, BrowserWindow } = require("electron");

const profile = mkdtempSync(join(tmpdir(), "agenta-storage-settings-"));
app.setPath("userData", profile);
app.on("window-all-closed", () => {});

function installFixture() {
  const at = new Date().toISOString();
  const snapshot = {
    settings: { onboarded: true, theme: "dark" },
    todos: [], agents: [], groups: [], memberships: [], workspaces: [], sessions: [], inbox: [],
    routines: [], memories: [], pendingActions: [], runtimes: [], machines: [], sources: [],
    appVersion: "test", home: "/fixture",
  };
  const fixture = window.storageFixture = {
    calls: [],
    stats: { sizeBytes: 1024 ** 3, reclaimableBytes: 300 * 1024 * 1024, busy: false },
    failStats: false,
    compactHold: false,
    pendingCompact: null,
    offline: false,
    confirmMessages: [],
  };
  window.WebSocket = class {
    static CONNECTING = 0;
    static OPEN = 1;
    readyState = 0;

    constructor() {
      fixture.socket = this;
      if (fixture.offline) {
        queueMicrotask(() => { this.readyState = 3; this.onclose?.(); });
      } else {
        queueMicrotask(() => { this.readyState = 1; this.onopen?.(); });
      }
    }

    close() { this.readyState = 3; }
    disconnect() { this.readyState = 3; this.onclose?.(); }

    send(message) {
      const { id, method, params } = JSON.parse(message);
      const emit = (value) => this.onmessage?.({ data: JSON.stringify(value) });
      const reply = (result) => emit({ jsonrpc: "2.0", id, result });
      fixture.calls.push({ method, params });
      switch (method) {
        case "app.bootstrap": return reply(snapshot);
        case "app.storageStats":
          if (fixture.failStats) {
            return emit({ jsonrpc: "2.0", id, error: { code: -32601, message: "Storage stats unavailable" } });
          }
          return reply({ ...fixture.stats });
        case "app.compactStorage":
          if (fixture.compactHold) {
            fixture.compactHold = false;
            fixture.pendingCompact = () => reply({ ...fixture.stats });
            return;
          }
          return reply({ ...fixture.stats });
        default: return reply([]);
      }
    }
  };
}

async function run() {
  app.dock?.hide();
  process.env.NODE_ENV = "production";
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
    const until = async (fn, ...args) => {
      for (let attempt = 0; attempt < 250; attempt += 1) {
        if (await page(fn, ...args)) return;
        await delay(20);
      }
      assert.fail(`Timed out: ${fn}
${await page(() => document.body.innerText)}`);
    };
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
    const text = (selector) => page((selector) => document.querySelector(selector)?.textContent.trim() ?? null, selector);
    const read = (selector, property) => page((selector, property) =>
      document.querySelector(selector)?.[property] ?? null, selector, property);
    const calls = (method) => page((method) => window.storageFixture.calls.filter((entry) => entry.method === method), method);
    const compactCalls = () => calls("app.compactStorage");
    const button = "#storage-compact-button";
    const refresh = ".storage-settings .ghost-button";
    const shows = async (selector, needle) => {
      for (let attempt = 0; attempt < 250; attempt += 1) {
        if (await page((selector, needle) => (document.querySelector(selector)?.textContent ?? "").includes(needle),
          selector, needle)) return;
        await delay(20);
      }
      assert.fail(`Missing ${needle} in ${selector}\n${await page(() => document.body.innerText)}`);
    };

    await click(".side-settings");
    await click(".settings-nav-item", "通用");
    await find(".settings-heading h1", "通用");
    await find("#general-storage-title", "数据库存储");
    await shows("#storage-size", "1 GB");
    await shows("#storage-reclaimable", "300 MB");
    assert.equal(await read(button, "disabled"), false);
    assert.equal(await page(() => Boolean(document.querySelector("#storage-notice"))), false);
    assert.deepEqual((await calls("app.storageStats")).map((entry) => entry.params), [{}]);
    assert.deepEqual(await compactCalls(), [], "Opening settings must not compact automatically");
    console.log("PASS database size and reclaimable space load without auto compaction");

    await page(() => { window.storageFixture.stats = { ...window.storageFixture.stats, busy: true }; });
    await click(refresh);
    await shows("#storage-notice", "有正在运行的会话");
    assert.equal(await read(button, "disabled"), true, "Busy database disables compaction");
    await page(() => { window.storageFixture.stats = { ...window.storageFixture.stats, busy: false }; });
    await click(refresh);
    await until(() => !document.querySelector("#storage-notice"));
    await until(() => !document.querySelector("#storage-compact-button").disabled);
    assert.equal(await read(button, "disabled"), false);
    console.log("PASS running sessions disable compaction and refresh restores availability");

    await page(() => { window.storageFixture.failStats = true; });
    await click(refresh);
    await shows("#storage-notice", "数据库体积统计暂不可用");
    await shows("#storage-size", "—");
    assert.equal(await read(button, "disabled"), true, "Unavailable stats disable compaction");
    await page(() => { window.storageFixture.failStats = false; });
    await click(refresh);
    await shows("#storage-size", "1 GB");
    assert.equal(await page(() => Boolean(document.querySelector("#storage-notice"))), false);
    console.log("PASS unavailable storage stats show an offline/unavailable notice");

    await page(() => {
      window.storageFixture.confirmMessages = [];
      window.confirm = (message) => {
        window.storageFixture.confirmMessages.push(message);
        return false;
      };
    });
    await click(button);
    assert.deepEqual(await compactCalls(), [], "Cancelling the warning must not call compactStorage");
    assert.equal((await page(() => window.storageFixture.confirmMessages)).length, 1);
    assert.match((await page(() => window.storageFixture.confirmMessages[0])), /耗时.*确定/);
    await page(() => {
      window.confirm = (message) => {
        window.storageFixture.confirmMessages.push(message);
        return true;
      };
    });
    await page(() => {
      window.storageFixture.stats = { sizeBytes: 200 * 1024 * 1024, reclaimableBytes: 0, busy: false };
      window.storageFixture.compactHold = true;
    });
    await click(button);
    for (let attempt = 0; attempt < 250 && !(await page(() => Boolean(window.storageFixture.pendingCompact))); attempt += 1) {
      await delay(20);
    }
    assert.equal(await page(() => Boolean(window.storageFixture.pendingCompact)), true);
    await shows(button, "正在压缩…");
    assert.equal(await read(button, "disabled"), true);
    assert.deepEqual((await compactCalls()).map((entry) => entry.params), [{}], "Both storage RPCs use empty params");
    assert.equal((await page(() => window.storageFixture.confirmMessages)).length, 2);
    await page(() => {
      const release = window.storageFixture.pendingCompact;
      window.storageFixture.pendingCompact = null;
      release();
    });
    await shows(".toast.success", "数据库已清理并压缩");
    await shows("#storage-size", "200 MB");
    await shows("#storage-reclaimable", "0 B");
    await shows(button, "清理并压缩");
    assert.equal(await read(button, "disabled"), false);
    console.log("PASS compaction asks for confirmation, shows progress, and adopts returned stats");

    const statsCallsBeforeOffline = (await calls("app.storageStats")).length;
    await page(() => {
      window.storageFixture.offline = true;
      window.storageFixture.socket?.disconnect();
    });
    await shows("#storage-notice", "Agenta 后台服务未连接");
    await shows("#storage-size", "—");
    assert.equal(await read(button, "disabled"), true, "Offline database cannot be compacted");
    assert.equal((await calls("app.storageStats")).length, statsCallsBeforeOffline);
    console.log("PASS offline state explains that database storage is unavailable");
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
