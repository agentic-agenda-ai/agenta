const assert = require("node:assert/strict");
const cp = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { app, BrowserWindow, dialog, shell } = require("electron");

// Run the real supervisor, preload, renderer and daemon in a private profile.
// A random port also verifies that a reconnect reads the endpoint again.
const root = fs.mkdtempSync(join(tmpdir(), "agenta-daemon-recovery-"));
const home = join(root, "data");
const binary = process.env.AGENTA_AGENTAD_BIN || join(__dirname, "../../target/debug/agentad");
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
const opens = [];
const spawn = cp.spawn;
cp.spawn = (file, args, options) => {
  const child = spawn(file, args, options);
  if (file === binary && options.env.AGENTA_HOME === home) children.push(child);
  return child;
};
const execFile = cp.execFile;
cp.execFile = (file, args, options, callback) => {
  if (file === "/usr/bin/open") {
    opens.push(["app", args[args.indexOf("-a") + 1], args.at(-1)]);
    const done = typeof options === "function" ? options : callback;
    done?.(null);
    return;
  }
  return execFile(file, args, options, callback);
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
  const workspace = join(root, "workspace");
  const skillDir = join(workspace, ".agents", "skills", "restart-skill");
  fs.mkdirSync(skillDir, { recursive: true });
  const skillFile = join(skillDir, "SKILL.md");
  fs.writeFileSync(skillFile, "# Fixture skill");
  const skillPath = fs.realpathSync(skillFile);
  const skillDirReal = fs.realpathSync(skillDir);
  const notesFile = join(workspace, "notes.md");
  fs.writeFileSync(notesFile, "Test");
  const notesPath = fs.realpathSync(notesFile);
  const outsideFile = join(root, "outside.md");
  fs.writeFileSync(outsideFile, "Outside workspace");
  const outsidePath = fs.realpathSync(outsideFile);
  const scriptFile = join(workspace, "verify_dataset.py");
  fs.writeFileSync(scriptFile, "print('hi')\n");
  fs.chmodSync(scriptFile, 0o755);
  const scriptPath = fs.realpathSync(scriptFile);
  const htmlFile = join(workspace, "interactive.html");
  fs.writeFileSync(htmlFile, "<script>alert(1)</script>");
  const htmlPath = fs.realpathSync(htmlFile);
  const fixtureAppDir = join(root, "Applications", "Fixture.app");
  fs.mkdirSync(join(fixtureAppDir, "Contents"), { recursive: true });
  const fixtureApp = fs.realpathSync(fixtureAppDir);
  const editorDir = join(root, "Applications", "Cursor.app");
  fs.mkdirSync(join(editorDir, "Contents"), { recursive: true });
  const editor = fs.realpathSync(editorDir);
  const outsideAppDir = join(root, "Outside.app");
  fs.mkdirSync(join(outsideAppDir, "Contents"), { recursive: true });
  const outsideApp = fs.realpathSync(outsideAppDir);
  const { agents, workspaces } = await rpc("app.completeOnboarding", {
    runtime: "fake", model: "fake-smart", effort: "medium", agentName: "Restart fixture", workingDir: workspace,
  });
  const loaded = once(win.webContents, "did-finish-load");
  win.webContents.reload();
  await loaded;
  await until("initial connection", online);
  const scope = { workspaceId: workspaces[0].id, agentId: agents[0].id };
  const skill = { ...scope, name: "restart-skill" };
  shell.openPath = async (file) => { opens.push(["open", file]); return ""; };
  shell.showItemInFolder = (file) => { opens.push(["reveal", file]); };
  let chooserCalls = 0;
  dialog.showOpenDialog = async () => {
    chooserCalls += 1;
    return { canceled: false, filePaths: [fixtureApp] };
  };
  const openLocal = (target, action, appPath) => page(
    `window.agenta.openLocalFile(${JSON.stringify(target)}, ${JSON.stringify(action)}` +
    `${appPath === undefined ? "" : `, ${JSON.stringify(appPath)}`})`,
  );
  const workspaceFile = (path) => page(`window.agenta.openWorkspaceFile(${JSON.stringify(scope.workspaceId)}, ${JSON.stringify(path)})`);
  assert.equal(await page("typeof window.agenta.openSkill"), "undefined");
  assert.equal(await page("typeof window.agenta.openLocalFile"), "function");
  assert.equal((await rpc("runtime.conversationSkill", skill)).content, "# Fixture skill");

  await openLocal(skillPath, "default");
  await workspaceFile("notes.md");
  await assert.rejects(workspaceFile("../outside.md"));
  await openLocal(outsidePath, "default");
  await assert.rejects(openLocal("notes.md", "default"));
  await assert.rejects(openLocal(notesPath, "browser"));
  await assert.rejects(openLocal(workspace, "default"));
  await openLocal(skillDirReal, "reveal");
  await openLocal(scriptPath, "default");
  await openLocal(htmlPath, "default");
  await openLocal(scriptPath, "app", fixtureApp);
  await openLocal(scriptPath, "app", editor);
  await openLocal(htmlPath, "app", editor);
  await assert.rejects(openLocal(scriptPath, "app", outsideApp));
  await assert.rejects(openLocal(notesPath, "app", outsideApp));
  await openLocal(notesPath, "app", fixtureApp);
  await openLocal(notesPath, "choose");
  await openLocal(htmlPath, "choose");
  assert.equal(chooserCalls, 1);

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
  await openLocal(skillPath, "reveal");
  fs.renameSync(skillPath, join(skillDir, "removed.md"));
  await assert.rejects(openLocal(skillPath, "default"));
  assert.deepEqual(opens, [
    ["open", skillPath],
    ["open", notesPath],
    ["open", outsidePath],
    ["reveal", skillDirReal],
    ["reveal", scriptPath],
    ["reveal", htmlPath],
    ["reveal", scriptPath],
    ["app", editor, scriptPath],
    ["app", editor, htmlPath],
    ["app", fixtureApp, notesPath],
    ["app", fixtureApp, notesPath],
    ["reveal", htmlPath],
    ["reveal", skillPath],
  ]);
  console.log("CONVERSATION-FILE-AND-LOCAL-IPC passed");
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
