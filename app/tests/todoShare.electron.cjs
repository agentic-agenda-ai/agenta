const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { mkdtempSync, readFileSync, rmSync } = require("node:fs");
const { get } = require("node:http");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { createInterface } = require("node:readline");
const { DatabaseSync } = require("node:sqlite");
const { app, BrowserWindow, ipcMain } = require("electron");

const profile = mkdtempSync(join(tmpdir(), "agenta-todo-share-"));
const root = resolve(__dirname, "../..");
const home = join(profile, "daemon");
app.setPath("userData", join(profile, "electron"));
app.commandLine.appendSwitch("lang", "zh-CN");
app.on("window-all-closed", () => {});

let daemon;
let port = 0;
let token;
const windows = [];
const ui = (window, fn, ...args) => window.webContents.executeJavaScript(
  `(${fn})(...${JSON.stringify(args)})`,
);

async function startDaemon() {
  const env = { ...process.env, AGENTA_HOME: home, AGENTA_HOST: "127.0.0.1", AGENTA_PORT: String(port) };
  delete env.AGENTA_COLLABORATION_BASE;
  daemon = spawn(process.env.AGENTA_AGENTAD_BIN || join(root, "target/debug/agentad"), { env });
  daemon.stderr.resume();
  const lines = createInterface({ input: daemon.stdout });
  for await (const line of lines) {
    if (line.startsWith("AGENTAD_READY ")) {
      port = JSON.parse(line.slice("AGENTAD_READY ".length)).port;
      token = readFileSync(join(home, "auth.token"), "utf8").trim();
      return;
    }
  }
  throw new Error("Fake-runtime daemon did not start");
}

async function stopDaemon() {
  if (!daemon || daemon.exitCode !== null || daemon.signalCode !== null) return;
  const exit = once(daemon, "exit");
  daemon.kill("SIGTERM");
  await exit;
}

const origin = () => `http://127.0.0.1:${port}`;
const ownerRequest = (method, params, key = token) => fetch(origin() + "/rpc", {
  method: "POST",
  headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
  body: JSON.stringify({ id: 1, jsonrpc: "2.0", method, params }),
});

async function rpc(method, params) {
  const result = await (await ownerRequest(method, params)).json();
  assert.equal(result.error, null, result.error?.message);
  return result.result;
}

async function blocked(method, params, message) {
  const result = await (await ownerRequest(method, params)).json();
  assert.ok(result.error?.message.includes(message), method + " should have been blocked");
}

function scopeRequest(url, suffix, key, body) {
  return fetch(new URL(url).origin + new URL(url).pathname + suffix, {
    method: suffix === "/accept" || body ? "POST" : "GET",
    headers: { Authorization: "Bearer " + key, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
}

function websocketStatus(key) {
  return new Promise((resolve, reject) => {
    const request = get(origin() + "/ws", {
      headers: {
        Authorization: "Bearer " + key,
        Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
      },
    }, (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    request.on("error", reject);
    request.on("upgrade", (response, socket) => {
      socket.destroy();
      resolve(response.statusCode);
    });
  });
}

async function waitFor(window, selector, text = "", options = {}) {
  await ui(window, (selector, text, options) => new Promise((resolve, reject) => {
    const observer = new MutationObserver(check);
    const timeout = setTimeout(() => {
      observer.disconnect();
      const rendered = document.querySelector(".todo-sharing")?.innerText || document.body.innerText;
      reject(new Error("Expected renderer state for " + selector + " " + text + "\n" + rendered));
    }, 8000);
    function check() {
      const element = [...document.querySelectorAll(selector)].find((entry) =>
        entry.getClientRects().length && entry.textContent.includes(text) &&
        (!options.click || !entry.matches(":disabled")) &&
        (!options.disabled || entry.matches(":disabled")));
      if (!element) return;
      observer.disconnect();
      clearTimeout(timeout);
      if (options.click) element.click();
      resolve();
    }
    observer.observe(document.body, { attributes: true, childList: true, characterData: true, subtree: true });
    check();
  }), selector, text, options);
}

const click = (window, selector, text = "") => waitFor(window, selector, text, { click: true });
const share = ".todo-sharing";

async function type(window, selector, value) {
  await waitFor(window, selector);
  await ui(window, (selector, value) => {
    const field = document.querySelector(selector);
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value").set.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  }, selector, value);
}

function windowFor(partition, preload) {
  const window = new BrowserWindow({
    show: false, width: 1400, height: 900,
    webPreferences: { partition, preload, contextIsolation: true, backgroundThrottling: false },
  });
  windows.push(window);
  return window;
}

async function run() {
  app.dock?.hide();
  await startDaemon();
  await rpc("app.completeOnboarding", { runtime: "fake", model: "fake-smart", effort: "medium", agentName: "Fake" });
  const todo = await rpc("todo.create", {
    title: "Review fixture", description: "Private description /Users/private/repository",
    doneWhen: "Verify the test output", status: "unscheduled",
  });
  const other = await rpc("todo.create", { title: "Unrelated private Todo", status: "unscheduled" });

  ipcMain.handle("agenta:port", () => port);
  ipcMain.handle("agenta:token", () => token);
  const owner = windowFor("owner", join(root, "app/electron/preload.cjs"));
  const reviewer = windowFor("persist:reviewer");
  const anonymous = windowFor("anonymous");
  const openOwner = async () => {
    await owner.loadFile(join(root, "app/dist/index.html"));
    await click(owner, ".side-item", "全部 Todo");
    await click(owner, ".todo-row", todo.title);
    await click(owner, ".todo-detail-nav .tab", "概览");
    await click(owner, share + " summary", "共享 Todo");
  };
  await openOwner();
  console.log("Opened the production owner's Todo detail.");
  await click(owner, share + " button", "生成邀请");
  const invitation = async () => {
    await waitFor(owner, share + " input[readonly]");
    return ui(owner, (selector) => document.querySelector(selector).value, share + " input[readonly]");
  };
  const revokedLink = await invitation();
  console.log("Created the first invitation in the owner UI.");
  await ui(owner, () => { window.confirm = () => true; });
  await click(owner, share + " button", "撤销共享");
  await waitFor(owner, share, "上一份共享已失效");
  assert.equal((await scopeRequest(revokedLink, "/accept", new URL(revokedLink).hash.slice(1))).status, 401);

  await type(owner, share + " textarea", "Shared goal");
  await click(owner, share + ' input[type="checkbox"]');
  await click(owner, share + " button", "生成邀请");
  const url = await invitation();
  const link = new URL(url);
  assert.ok(link.hash && !link.search && link.origin === origin());
  const oldInvite = link.hash.slice(1);
  assert.equal((await scopeRequest(url, "/todo", oldInvite)).status, 401);
  const pageResponse = await fetch(url);
  assert.equal(pageResponse.headers.get("referrer-policy"), "no-referrer");
  assert.equal(pageResponse.headers.get("cache-control"), "no-store");
  assert.match(pageResponse.headers.get("content-security-policy"), /frame-ancestors 'none'/);

  const evidence = "Sanitized test summary <script>notExecutable()</script>";
  await type(owner, share + " textarea", evidence);
  await click(owner, share + " button", "发布验收版本");
  await waitFor(owner, share, "等待协作者验收");
  const current = async () => {
    const status = await rpc("todo.shareStatus", { todoId: todo.id });
    return { id: status.latestActionId, reviewVersion: status.share.review.version };
  };
  const first = await current();
  await blocked("todo.complete", { id: todo.id, done: true }, "共同验收");
  await blocked("todo.update", { id: todo.id, status: "done" }, "共同验收");
  await blocked("approval.resolve", { ...first, decision: "approve" }, "协作者同意");

  await reviewer.loadURL(url);
  await waitFor(reviewer, "#invitation");
  assert.equal(await ui(reviewer, () => location.hash), "");
  assert.equal(await ui(reviewer, () => document.querySelector("#todo").hidden), true);
  await click(reviewer, "#accept");
  await waitFor(reviewer, "#goal", "Shared goal");
  await waitFor(reviewer, "#criteria", "Verify the test output");
  await waitFor(reviewer, "#evidence", evidence);
  assert.equal(await ui(reviewer, () => document.querySelectorAll("#evidence script, a").length), 0);
  assert.equal(await ui(reviewer, () => typeof window.agenta), "undefined");
  const credential = await ui(reviewer, () => localStorage.getItem("agenta-share:" + location.pathname));
  assert.ok(credential && credential !== oldInvite && credential !== token);
  const original = await (await scopeRequest(url, "/todo", credential)).json();
  assert.deepEqual(Object.keys(original).sort(), ["completed", "criteria", "goal", "progress", "review", "title"]);
  assert.ok(!JSON.stringify(original).includes("/Users/private/"));
  assert.ok(original.review.reviewerId);
  const otherInvite = await rpc("todo.shareInvite", { todoId: other.id, title: other.title, goal: "", days: 1, reviewer: false });
  assert.equal((await scopeRequest(otherInvite.url, "/todo", credential)).status, 401);
  const readonly = await (await scopeRequest(otherInvite.url, "/accept", new URL(otherInvite.url).hash.slice(1))).json();
  assert.equal((await scopeRequest(url, "/todo", readonly.credential)).status, 401);
  assert.equal((await scopeRequest(otherInvite.url, "/review", readonly.credential,
    { version: first.reviewVersion, decision: "approve" })).status, 401);
  assert.equal((await scopeRequest(url, "/todo", token)).status, 401);
  assert.equal((await ownerRequest("app.bootstrap", {}, credential)).status, 401);
  assert.equal(await websocketStatus(credential), 401);
  assert.equal((await scopeRequest(url, "/accept", oldInvite)).status, 401);
  await anonymous.loadURL(url);
  await click(anonymous, "#accept");
  await waitFor(anonymous, "#error");
  assert.equal(await ui(anonymous, () => document.querySelector("#todo").hidden), true);
  assert.equal((await rpc("todo.complete", { id: other.id, done: true })).status, "done");
  console.log("Owner UI issued and revoked invitations. The collaborator redeemed once with isolated access.");

  await type(reviewer, "#feedback", "Attach the second check");
  await click(reviewer, "#changes");
  await waitFor(reviewer, "#comment", "Attach the second check");
  await waitFor(owner, "#todo-action-" + first.id, "Attach the second check");
  await blocked("approval.resolve", { ...first, decision: "approve" }, "协作者同意");

  await type(owner, share + " textarea", "Second check passed");
  await click(owner, share + " button", "发布验收版本");
  await waitFor(owner, share, "等待协作者验收");
  const second = await current();
  assert.notEqual(second.reviewVersion, first.reviewVersion);
  assert.equal((await scopeRequest(url, "/review", credential,
    { version: first.reviewVersion, decision: "approve" })).status, 409);
  await click(reviewer, "#refresh");
  await waitFor(reviewer, "#evidence", "Second check passed");
  await click(reviewer, "#approve");
  await waitFor(owner, share, "协作者已同意");
  await rpc("todo.update", { id: todo.id, doneWhen: "Verify both checks" });
  await waitFor(owner, share, "等待发布当前验收版本");
  await blocked("approval.resolve", { ...second, decision: "approve" }, "完成标准已变更");
  await click(reviewer, "#refresh");
  const waiting = await ui(reviewer, () => document.documentElement.lang === "en"
    ? "Waiting for the owner to publish" : "等待 owner 发布");
  await waitFor(reviewer, "#decision", waiting);
  assert.equal(await ui(reviewer, () => document.querySelector("#review-form").hidden), true);

  await type(owner, share + " textarea", "Both checks passed");
  await click(owner, share + " button", "发布验收版本");
  await waitFor(owner, share, "等待协作者验收");
  const final = await current();
  await click(reviewer, "#refresh");
  await waitFor(reviewer, "#criteria", "Verify both checks");
  await click(reviewer, "#approve");
  await waitFor(owner, share, "协作者已同意");
  await blocked("todo.complete", { id: todo.id, done: true }, "共同验收");
  await blocked("todo.update", { id: todo.id, status: "done" }, "共同验收");
  await blocked("approval.resolve", { id: final.id, decision: "approve" }, "验收版本已更新");
  await blocked("approval.resolve", { ...final, reviewVersion: second.reviewVersion, decision: "approve" }, "验收版本已更新");

  const originalOwnerToken = token;
  await stopDaemon();
  await startDaemon();
  assert.ok(originalOwnerToken !== token);
  assert.equal((await ownerRequest("app.bootstrap", {}, originalOwnerToken)).status, 401);
  await reviewer.loadURL(link.origin + link.pathname);
  await waitFor(reviewer, "#evidence", "Both checks passed");
  assert.ok(await ui(reviewer, (key) =>
    localStorage.getItem("agenta-share:" + location.pathname) === key, credential));
  const reopened = await (await scopeRequest(url, "/todo", credential)).json();
  assert.equal(reopened.review.reviewerId, original.review.reviewerId);
  await openOwner();
  await waitFor(owner, share, "协作者已同意");
  await click(owner, "#todo-action-" + final.id + " button", "验收完成");
  await waitFor(owner, ".approval-history", "最近一次验收");
  await click(reviewer, "#refresh");
  await waitFor(reviewer, "#decision", "Todo");
  const finished = await (await scopeRequest(url, "/todo", credential)).json();
  assert.equal(finished.completed, true);
  assert.equal(finished.review.state, "completed");
  const db = new DatabaseSync(join(home, "agenta.db"), { readOnly: true });
  try {
    const records = db.prepare("SELECT actor_id,decision FROM todo_review_decisions WHERE publication_id=? ORDER BY rowid").all(final.reviewVersion);
    assert.deepEqual(records.map((row) => [row.actor_id, row.decision]),
      [[original.review.reviewerId, "approve"], ["owner", "approve"]]);
    const stored = db.prepare("SELECT length(invite_hash) AS invitation, length(access_hash) AS access FROM todo_shares WHERE id=?")
      .get(link.pathname.split("/").at(-1));
    assert.equal(stored.invitation, 32);
    assert.equal(stored.access, 32);
  } finally {
    db.close();
  }
  console.log("Stale decisions and direct completion were blocked. Restart preserved the reviewer identity and both decisions.");
}

const deadline = setTimeout(() => {
  console.error("Todo sharing integration test timed out");
  daemon?.kill();
  app.exit(1);
}, 45000);
app.whenReady().then(run).catch((failure) => {
  console.error(failure);
  process.exitCode = 1;
}).finally(async () => {
  clearTimeout(deadline);
  for (const window of windows) window.destroy();
  await stopDaemon();
  rmSync(profile, { recursive: true, force: true });
  app.exit(process.exitCode || 0);
});
