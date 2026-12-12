const assert = require("node:assert/strict");
const cp = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { app, BrowserWindow, dialog } = require("electron");

// Run the real supervisor, preload, renderer and daemon in a private profile.
// A random port also verifies that a reconnect reads the endpoint again.
const root = fs.mkdtempSync(join(tmpdir(), "agenta-daemon-recovery-"));
const home = join(root, "data");
const binary = join(__dirname, "../../target/debug/agentad");
Object.assign(process.env, {
  HOME: root, AGENTA_HOME: home, AGENTA_USER_DATA: join(root, "profile"),
  AGENTA_HOST: "127.0.0.1", AGENTA_PORT: "0", AGENTA_AGENTAD_BIN: binary,
  AGENTA_SKIP_SHELL_ENV: "1", CODEX_HOME: join(root, "codex"),
  AGENTA_CODEX_BIN: "/usr/bin/false", AGENTA_DSH_BIN: "/usr/bin/false",
  AGENTA_ANTIGRAVITY_ACP_CMD: "/usr/bin/false",
});
delete process.env.AGENTA_DEV_URL;
app.setPath("userData", process.env.AGENTA_USER_DATA);
const children = [];
const spawn = cp.spawn;
cp.spawn = (file, args, options) => {
  const child = spawn(file, args, options);
  if (file === binary && options.env.AGENTA_HOME === home) children.push(child);
  return child;
};
dialog.showErrorBox = (title, message) => {
  console.error(title, message);
  void finish(1);
};

async function until(label, check) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await delay(100);
  }
  throw new Error("Timed out waiting for " + label);
}

async function scenario() {
  const opened = once(app, "browser-window-created");
  require("../electron/main.cjs");
  const [, win] = await opened;
  if (win.webContents.isLoading()) await once(win.webContents, "did-finish-load");
  const page = (expression) => win.webContents.executeJavaScript(expression);
  const online = () => page('document.querySelector(".environment-bar")?.dataset.connection === "online"');
  const token = () => fs.readFileSync(join(home, "auth.token"), "utf8").trim();
  const rpc = async (method, params = {}) => {
    const port = await page("window.agenta.getPort()");
    const response = await fetch("http://127.0.0.1:" + port + "/rpc", {
      method: "POST",
      headers: { Authorization: "Bearer " + token(), "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const { result, error } = await response.json();
    assert.ok(!error, error?.message);
    return result;
  };
  assert.equal(children.length, 1);
  const initial = token();
  const { agents } = await rpc("app.completeOnboarding", {
    runtime: "fake", model: "fake-smart", effort: "medium", agentName: "Restart fixture",
  });
  const loaded = once(win.webContents, "did-finish-load");
  win.webContents.reload();
  await loaded;
  await until("initial connection", online);
  await page('window.fixtureDraft = "keep this text"');
  const exited = once(children[0], "exit");
  children[0].kill("SIGTERM");
  await exited;
  await until("restarted process", () => children.length >= 2);
  await until("new authenticated socket", async () => token() !== initial && await online());
  assert.equal(await page("window.fixtureDraft"), "keep this text");
  const snapshot = await rpc("app.bootstrap");
  assert.ok(snapshot.agents.some((agent) => agent.id === agents[0].id));
  assert.equal(children.length, 2);
  console.log("DAEMON-RESTART-REAUTH passed");
}

let finishing = false;
const deadline = setTimeout(() => {
  console.error("Daemon recovery deadline exceeded");
  void finish(1);
}, 60000);
async function finish(code) {
  if (finishing) return;
  finishing = true;
  clearTimeout(deadline);
  for (const win of BrowserWindow.getAllWindows()) win.destroy();
  const exits = children.filter((child) => child.exitCode == null && child.signalCode == null).map((child) => {
    const exit = once(child, "exit");
    child.kill("SIGTERM");
    return exit;
  });
  await Promise.all(exits);
  fs.rmSync(root, { recursive: true, force: true });
  app.exit(code);
}
scenario().then(() => finish(0), (error) => {
  console.error(error);
  return finish(1);
});
