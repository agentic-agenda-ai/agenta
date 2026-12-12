const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const net = require("node:net");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { app, BrowserWindow } = require("electron");

const root = fs.mkdtempSync(join(tmpdir(), "agenta-ssh-reconnect-"));
const binary = join(__dirname, "../../target/debug/agentad");
app.setPath("userData", join(root, "electron"));
delete process.env.AGENTA_DEV_URL;

const daemons = new Set();
const transports = new Map();
const hosts = new Map();
const shells = new Set();
const ssh = require("../electron/ssh-environment.cjs");
const readFixtureToken = `while IFS= read -r request; do
  /usr/bin/head -c 33 "$AGENTA_TEST_TOKEN_FILE" 2>/dev/null
  printf '\\n'
done`;

// Substitute the OpenSSH process and its loopback forward. Production Electron
// IPC, webRequest auth, preload, renderer, IndexedDB and agentad stay in the test.
const createEnvironment = ssh.createEnvironment;
ssh.createEnvironment = (_connect, publish) => createEnvironment((target, signal) => {
  const login = hosts.get(target.host);
  assert.ok(login, "fixture never opens an external SSH connection");
  if (login.disconnected) throw new Error("sshFailed");
  let child;
  return ssh.connectSsh(target, signal, {
    spawnSsh() {
      child = spawn("/bin/sh", ["-c", readFixtureToken], {
        env: { AGENTA_TEST_TOKEN_FILE: login.tokenFile },
        stdio: ["pipe", "pipe", "ignore"],
      });
      shells.add(child);
      child.once("close", () => shells.delete(child));
      transports.set(target.host, child);
      return child;
    },
    async forward(args) {
      const [, port, , destination] = args[args.indexOf("-L") + 1].split(":");
      const sockets = new Set();
      const listener = net.createServer((incoming) => {
        const outgoing = net.connect(Number(destination), "127.0.0.1");
        for (const [socket, peer] of [[incoming, outgoing], [outgoing, incoming]]) {
          sockets.add(socket);
          socket.on("error", () => socket.destroy());
          socket.once("close", () => { sockets.delete(socket); peer.destroy(); });
          socket.pipe(peer);
        }
      });
      child.once("close", () => {
        listener.close();
        for (const socket of sockets) socket.destroy();
      });
      listener.listen(Number(port), "127.0.0.1");
      await once(listener, "listening");
    },
  });
}, publish, [800, 1600, 3200]);

async function startDaemon(name, port = 0) {
  const data = join(root, name);
  const tokenFile = join(data, "auth.token");
  const child = spawn(binary, ["--home", data, "--port", String(port)], {
    env: {
      PATH: "/usr/bin:/bin",
      CODEX_HOME: join(data, "codex"),
      AGENTA_DSH_HOME: join(data, "dsh"),
      AGENTA_CODEX_BIN: "/usr/bin/false", AGENTA_DSH_BIN: "/usr/bin/false",
      AGENTA_ANTIGRAVITY_ACP_CMD: "/usr/bin/false",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  daemons.add(child);
  const exited = once(child, "exit").finally(() => daemons.delete(child));
  child.stderr.pipe(process.stderr);
  const ready = new Promise((resolve) => {
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
      const match = output.match(/AGENTAD_READY (\{[^\n]+\})/);
      if (match) resolve(JSON.parse(match[1]).port);
    });
  });
  const actualPort = await Promise.race([ready, exited.then((result) => { throw new Error(`agentad exited ${result}`); })]);
  const token = fs.readFileSync(tokenFile, "utf8").trim();
  const rpc = async (method, params = {}) => {
    const response = await fetch(`http://127.0.0.1:${actualPort}/rpc`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const result = await response.json();
    assert.ok(!result.error, `${method}: ${result.error?.message}`);
    return result.result;
  };
  return {
    data, tokenFile, token, port: actualPort, rpc,
    async stop() { child.kill("SIGKILL"); await exited; },
  };
}

function page(window, fn, ...args) {
  return window.webContents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`);
}

function waitFor(window, description, expression) {
  return page(window, (source, label) => new Promise((resolve, reject) => {
    const check = new Function(`return (${source})`);
    const observer = new MutationObserver(test);
    const timeout = setTimeout(() => {
      observer.disconnect();
      reject(new Error(`Timed out waiting for ${label}: ${document.body.innerText.slice(-1800)}`));
    }, 15000);
    function test() {
      if (!check()) return;
      clearTimeout(timeout);
      observer.disconnect();
      resolve(true);
    }
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
    test();
  }), expression, description);
}

const online = 'document.querySelector(".environment-bar")?.dataset.connection === "online"';
const editor = 'document.querySelector("[data-composer-input=true]")';
// The timeline collapses intermediate narration. Verify both the unique
// conversation title and its visible final response after each reconnect.
const historyVisible = 'document.body.innerText.includes("A history marker") && document.body.innerText.includes("补丁已经在 worktree")';
const draft = "A private unsent draft";
const attachment = "private-a.png";
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR3EAAAAASUVORK5CYII=";
const queueText = "queue updated while disconnected";

async function assertSingleToolbar(window, remote) {
  await waitFor(window, "main window toolbar", 'document.querySelector(".titlebar-capture")');
  assert.deepEqual(await page(window, () => {
    const toolbar = document.querySelector(".environment-bar");
    const content = document.querySelector(".app-main");
    return {
      captureInToolbar: Boolean(toolbar.querySelector(".titlebar-capture")),
      contentBelowToolbar: toolbar.getBoundingClientRect().bottom === content.getBoundingClientRect().top,
      statusInToolbar: Boolean(toolbar.querySelector(".environment-status")),
      actionsAtRight: Math.abs(toolbar.getBoundingClientRect().right -
        toolbar.querySelector(".environment-actions").getBoundingClientRect().right - 14) < 1,
    };
  }), { captureInToolbar: true, contentBelowToolbar: true, statusInToolbar: remote, actionsAtRight: true });
}

async function nextWindow(action) {
  const created = once(app, "browser-window-created");
  await action();
  const [, window] = await created;
  if (window.webContents.isLoading()) await once(window.webContents, "did-finish-load");
  return window;
}

async function switchRemote(window, daemon, host) {
  return nextWindow(() => page(window, (destination, port) => {
    const byText = (selector, value) => [...document.querySelectorAll(selector)]
      .find((node) => node.textContent.trim() === value);
    byText(".environment-bar button", "连接设置").click();
    requestAnimationFrame(() => {
      const form = document.querySelector(".environment-form");
      for (const [input, value] of [[form.elements[0], destination], [form.elements[1], port]]) {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, String(value));
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }
      form.requestSubmit();
    });
  }, host, daemon.port));
}

async function onboard(daemon, name) {
  return daemon.rpc("app.completeOnboarding", { runtime: "fake", model: "fake-smart", effort: "medium", agentName: name });
}

async function seedConversation(daemon) {
  const { agents } = await onboard(daemon, "Fixture A");
  const socket = new WebSocket(`ws://127.0.0.1:${daemon.port}/ws?token=${daemon.token}`);
  const pending = new Promise((resolve, reject) => {
    socket.addEventListener("error", reject, { once: true });
    socket.addEventListener("message", ({ data }) => {
      const notice = JSON.parse(data);
      if (notice.type === "sessionEvent" && notice.event.kind === "approval_requested") resolve();
    });
  });
  try {
    await once(socket, "open");
    const todo = await daemon.rpc("todo.create", {
      title: "A history marker", status: "ready", assigneeAgentId: agents[0].id,
    });
    const session = await daemon.rpc("session.create", { todoId: todo.id, agentId: agents[0].id });
    await pending;
    const { messages } = await daemon.rpc("session.queueAdd", { sessionId: session.id, text: "initial queue" });
    return { session, queued: messages[0] };
  } finally {
    socket.close();
  }
}

async function assertIsolated(window) {
  await waitFor(window, "online", online);
  assert.deepEqual(await page(window, async (text, name) => {
    const view = JSON.parse(localStorage.getItem("agenta.remote-view") ?? "null");
    return {
      session: view?.conversation ?? view?.linkedSessionId ?? view?.sessionId ?? null,
      drafts: (await indexedDB.databases()).some(({ name }) => name === "agenta-conversation-drafts"),
      history: document.body.innerText.includes("A history marker"),
      draft: document.body.innerText.includes(text) ||
        [...document.querySelectorAll("[data-composer-input]")].some((el) => el.dataset.markdownValue === text),
      attachment: [...document.images].some((img) => img.alt === name),
    };
  }, draft, attachment), { session: null, drafts: false, history: false, draft: false, attachment: false });
}

async function assertStoredDraft(window, sessionId) {
  assert.deepEqual(await page(window, async (id) => {
    const read = (request) => new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const db = await read(indexedDB.open("agenta-conversation-drafts"));
    try {
      const store = db.transaction("drafts").objectStore("drafts");
      const key = JSON.stringify(["session", id]);
      const [content, files] = await Promise.all(["content", "files"].map((section) => read(store.get([key, section]))));
      return { text: content?.text, files: files?.map(({ name, bytes }) => [name, [...new Uint8Array(bytes)]]) };
    } finally {
      db.close();
    }
  }, sessionId), { text: draft, files: [[attachment, [...Buffer.from(png, "base64")]]] });
}

async function scenario() {
  const local = await startDaemon("local");
  let a = await startDaemon("a");
  const b = await startDaemon("b");
  hosts.set("fixture-a", { tokenFile: a.tokenFile });
  hosts.set("fixture-b", { tokenFile: b.tokenFile });
  const { session, queued } = await seedConversation(a);
  await onboard(local, "Fixture local");
  await onboard(b, "Fixture B");
  const identity = (await a.rpc("app.health")).environmentId;
  const baseline = (await a.rpc("session.events", { sessionId: session.id })).events
    .filter((event) => event.kind === "user_message").length;

  process.env.AGENTA_HOME = local.data;
  process.env.AGENTA_PORT = String(local.port);
  const localWindow = await nextWindow(() => require("../electron/main.cjs"));
  await waitFor(localWindow, "local connection settings", online);
  await assertSingleToolbar(localWindow, false);
  let window = await switchRemote(localWindow, a, "fixture-a");
  await waitFor(window, "A online", online);
  await assertSingleToolbar(window, true);
  assert.equal(await page(window, () => window.agenta.remoteId), identity);
  await page(window, (id) => window.agenta.openStandaloneSessions(id), session.id);
  await waitFor(window, "existing A conversation", `${editor} && ${editor}.isContentEditable && ${historyVisible}`);
  await page(window, (text, name, base64) => {
    const input = document.querySelector("[data-composer-input=true]");
    input.focus();
    document.execCommand("insertText", false, text);
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([Uint8Array.from(atob(base64), (byte) => byte.charCodeAt(0))],
      name, { type: "image/png" }));
    input.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, clipboardData }));
  }, draft, attachment, png);
  const draftVisible = `${editor}?.getAttribute("data-markdown-value") === ${JSON.stringify(draft)} &&
    ${editor}.textContent === ${JSON.stringify(draft)} && document.querySelector('.composer-attachments img[alt="${attachment}"]')`;
  await waitFor(window, "text and image draft", draftVisible);

  hosts.get("fixture-a").disconnected = true;
  const firstTunnel = transports.get("fixture-a");
  firstTunnel.kill();
  await waitFor(window, "SSH backoff with send disabled",
    `document.querySelector(".environment-status")?.textContent.includes("SSH 重连将在") &&
      document.querySelector(".composer-send-actions .send-button:not(.todo-stop)")?.disabled && ${draftVisible}`);
  await a.rpc("session.queueEdit", { sessionId: session.id, id: queued.id, text: queueText });
  await page(window, () => {
    document.querySelector("[data-composer-input=true]").dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  });
  hosts.get("fixture-a").disconnected = false;
  await waitFor(window, "automatic SSH recovery and queue catch-up",
    `${online} && ${draftVisible} && document.body.innerText.includes(${JSON.stringify(queueText)})`);
  assert.notEqual(transports.get("fixture-a"), firstTunnel);
  console.log("PASS SSH drop → backoff and sends disabled → same renderer, text, attachment and refreshed queue");

  const oldToken = a.token;
  const port = a.port;
  await a.stop();
  a = await startDaemon("a", port);
  assert.notEqual(a.token, oldToken);
  assert.equal((await a.rpc("app.health")).environmentId, identity);
  await waitFor(window, "daemon restart replay and paused queue",
    `${online} && ${draftVisible} && document.body.innerText.includes("会话已中断") &&
       document.body.innerText.includes("恢复队列") && ${historyVisible}`);
  const after = await a.rpc("session.events", { sessionId: session.id });
  assert.equal(after.session.status, "interrupted");
  assert.ok(after.events.some((event) => event.kind === "assistant_message" && event.text?.includes("收到：A history marker")));
  assert.equal(after.events.filter((event) => event.kind === "user_message").length, baseline);
  const queue = await a.rpc("session.queue", { sessionId: session.id });
  assert.deepEqual(queue.messages.map(({ id, text }) => [id, text]), [[queued.id, queueText]]);
  assert.equal(queue.paused, true);
  console.log("PASS daemon restart rotates token, preserves environment ID, replays history and pauses queue without resubmission");

  await assertStoredDraft(window, session.id);
  const loaded = once(window.webContents, "did-finish-load");
  window.reload();
  await loaded;
  await waitFor(window, "same A view after reload", `${online} && ${draftVisible} && ${historyVisible}`);
  await assertStoredDraft(window, session.id);
  const capture = await nextWindow(() => page(window, () => document.querySelector(".environment-bar .titlebar-capture").click()));
  await waitFor(capture, "capture in A partition", online);
  assert.equal(capture.webContents.session, window.webContents.session);
  assert.equal(await page(capture, () => window.agenta.remoteId), identity);
  assert.equal(await page(capture, () => document.body.innerText.includes("A history marker")), false);

  window = await switchRemote(window, b, "fixture-b");
  await assertIsolated(window);
  assert.notEqual(await page(window, () => window.agenta.remoteId), identity);
  window = await nextWindow(() => page(window, () => {
    [...document.querySelectorAll(".environment-bar button")]
      .find((button) => button.textContent.trim() === "返回本机").click();
  }));
  await assertIsolated(window);
  assert.equal(await page(window, () => window.agenta.remoteId ?? null), null);

  window = await switchRemote(window, a, "fixture-a");
  await waitFor(window, "A view, history and draft after switching back",
    `${online} && ${draftVisible} && ${historyVisible}`);
  await assertStoredDraft(window, session.id);
  console.log("PASS reload, capture window, A → B → local → A with isolated view, draft text and attachment bytes");

  await a.stop();
  const wrong = await startDaemon("wrong", port);
  hosts.get("fixture-a").tokenFile = wrong.tokenFile;
  transports.get("fixture-a").kill();
  await waitFor(window, "environment mismatch reported without switching",
    `document.querySelector(".environment-status")?.textContent.includes("环境标识已变化") && ${draftVisible}`);
  assert.equal(await page(window, () => window.agenta.remoteId), identity);
  await wrong.stop();
  a = await startDaemon("a", port);
  hosts.get("fixture-a").tokenFile = a.tokenFile;
  await page(window, () => [...document.querySelectorAll(".environment-bar button")]
    .find((button) => button.textContent.trim() === "立即重试").click());
  await waitFor(window, "one-click retry returns to A", `${online} && ${draftVisible}`);
  console.log("PASS wrong environment rejected; one-click retry reconnects only to A");
}

let finishing = false;
const deadline = setTimeout(() => {
  console.error("SSH fixture deadline exceeded");
  void finish(1);
}, 90000);
scenario().then(() => finish(0), (error) => { console.error(error); return finish(1); });

async function finish(code) {
  if (finishing) return;
  finishing = true;
  clearTimeout(deadline);
  for (const window of BrowserWindow.getAllWindows()) window.destroy();
  const exits = [...shells, ...daemons].map((child) => {
    const exited = once(child, "close");
    child.kill("SIGKILL");
    return exited;
  });
  await Promise.all(exits);
  fs.rmSync(root, { recursive: true, force: true });
  app.exit(code);
}
