const { isArtifactFrameNavigation, registerArtifactResources } = require("./artifact-frame.cjs");
const {
  app,
  BrowserWindow,
  globalShortcut,
  ipcMain,
  dialog,
  shell,
  Menu,
  Tray,
  Notification,
  nativeImage,
  nativeTheme,
  session,
} = require("electron");
const { randomUUID } = require("node:crypto");
const os = require("os");
const path = require("path");
const fs = require("fs");
const http = require("http");
const { fileURLToPath } = require("url");
const { execFile, spawn } = require("child_process");
const english = require("../src/lib/messages.en.json");
const captureShortcuts = require("./capture-shortcuts.json");
const { authenticatedHealth, createEnvironment, sshTarget } = require("./ssh-environment.cjs");
const { resolveShellEnv } = require("./shell-env.cjs");
const {
  actionAllowed,
  decideLocalOpenAction,
  resolveAllowedApp,
  resolveChosenApp,
  resolveLocalFileTarget,
  requiresReveal,
} = require("./local-file.cjs");

const appRoot = path.join(__dirname, "..");
const isDev = Boolean(process.env.AGENTA_DEV_URL);
const devUrl = process.env.AGENTA_DEV_URL || "";
const DEFAULT_PORT = Number(process.env.AGENTA_PORT || 4719);
const environment = createEnvironment(undefined, () => {
  for (const window of [mainWindow, captureWindow]) {
    if (window && !window.isDestroyed() && window.webContents.session === environment.remote?.session) {
      window.webContents.send("agenta:environment-changed", environment.status);
    }
  }
});

let mainWindow = null;
let captureWindow = null;
let agentad = null;
let restartTimer;
let restartAttempts = 0;
let agentPort = DEFAULT_PORT;
let agentHome = process.env.AGENTA_HOME || "";
let quitting = false;
let replacingWindows = false;
let tray = null;
let openViewReady = false;
let pendingOpenTarget = null;
let lastBadges = { needsMe: 0, inbox: 0, running: 0, approvals: [] };
let interfaceLanguage = "zh-CN";
let captureShortcut = captureShortcuts[0];

function fromWindow(event, window) {
  return window && event.sender === window.webContents && event.senderFrame === event.sender.mainFrame;
}

function fromAppWindow(event) {
  return fromWindow(event, mainWindow) || fromWindow(event, captureWindow);
}

function text(message, count) {
  const label = interfaceLanguage === "en" ? english[message] ?? message : message;
  return count === undefined ? label : label.replace("{0}", String(count));
}

function backgroundColor() {
  return nativeTheme.shouldUseDarkColors ? "#232326" : "#f7f8fb";
}

const BRAND_DIR = path.join(appRoot, "assets", "brand");
// trayTemplate@2x.png next to it is picked up automatically on Retina displays.
const TRAY_ICON = path.join(BRAND_DIR, "trayTemplate.png");
const DOCK_ICON = path.join(BRAND_DIR, "icon.png");

app.setName("Agenta");
if (process.env.AGENTA_USER_DATA) {
  app.setPath("userData", process.env.AGENTA_USER_DATA);
}
const gotSingleInstanceLock = app.isPackaged ? app.requestSingleInstanceLock() : true;
if (!gotSingleInstanceLock) {
  app.quit();
} else if (app.isPackaged) {
  app.on("second-instance", () => {
    showMain();
  });
}
if (app.isPackaged) app.setAsDefaultProtocolClient("agenta");

app.on("open-url", (event, url) => {
  const target = /^agenta:\/\/(?:session|conversation|message|chat)\/([a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})(?:(?:\?seq=|\/)(\d+))?\/?$/i.exec(url);
  if (!target) return;
  const seq = target[2] ? Number(target[2]) : undefined;
  if (seq !== undefined && (!Number.isSafeInteger(seq) || seq <= 0)) return;
  event.preventDefault();
  pendingOpenTarget = { view: "sessions", sessionId: target[1].toLowerCase(), seq };
  if (mainWindow) openTarget(pendingOpenTarget);
});

function agentadPath() {
  const packaged = app.isPackaged ? [path.join(process.resourcesPath || "", "agentad")] : [];
  const dev = [
    path.join(appRoot, "..", "target", "debug", "agentad"),
    path.join(appRoot, "..", "target", "release", "agentad"),
  ];
  const candidates = [
    process.env.AGENTA_AGENTAD_BIN,
    ...packaged,
    ...dev,
    ...(!app.isPackaged ? [path.join(process.resourcesPath || "", "agentad")] : []),
  ].filter(Boolean);
  return candidates.find((candidate) => fs.existsSync(candidate));
}

function health(port) {
  return new Promise((resolve) => {
    const request = http.get(
      { host: "127.0.0.1", port, path: "/health", timeout: 800 },
      (response) => {
        let body = "";
        response.on("data", (chunk) => (body += chunk));
        response.on("end", () => {
          try {
            resolve(response.statusCode === 200 ? JSON.parse(body) : null);
          } catch {
            resolve(null);
          }
        });
      },
    );
    request.on("error", () => resolve(null));
    request.on("timeout", () => {
      request.destroy();
      resolve(null);
    });
  });
}

async function waitForHealth(child, timeoutMs = 25000) {
  const started = Date.now();
  while (agentad === child && !quitting && Date.now() - started < timeoutMs) {
    // The daemon may select a different port and publish it in AGENTAD_READY.
    const result = agentPort ? await health(agentPort) : null;
    if (result?.ok && agentad === child) return result;
    await new Promise((resolve) => setTimeout(resolve, 350));
  }
  return null;
}

function resolveAgentHome() {
  return agentHome || process.env.AGENTA_HOME || path.join(app.getPath("home"), ".agenta");
}

function readAuthToken() {
  try {
    return fs.readFileSync(path.join(resolveAgentHome(), "auth.token"), "utf8").trim();
  } catch {
    return "";
  }
}

function scheduleDaemonRestart() {
  if (quitting || restartTimer || agentad) return;
  const delay = [1000, 3000, 8000][restartAttempts++];
  if (delay === undefined) {
    dialog.showErrorBox(text("后台服务无法恢复"), text("已尝试重启 3 次。请重新打开 Agenta，草稿仍保存在本机。"));
    return;
  }
  restartTimer = setTimeout(() => {
    restartTimer = undefined;
    if (quitting || agentad) return;
    startAgentad(true).catch((error) => {
      console.error("Could not restart agentad", error);
      scheduleDaemonRestart();
    });
  }, delay);
}

async function startAgentad(recovering = false) {
  const home = resolveAgentHome();
  agentHome = home;
  const existing = DEFAULT_PORT ? await health(DEFAULT_PORT) : null;
  if (quitting) return false;
  if (existing?.ok) {
    agentPort = DEFAULT_PORT;
    return true;
  }

  const binary = agentadPath();
  if (!binary) {
    dialog.showErrorBox(
      "找不到 agentad",
      "请先在项目根目录运行 `cargo build -p agentad`，或设置 AGENTA_AGENTAD_BIN 指向 agentad 二进制。",
    );
    if (!recovering) app.quit();
    return false;
  }

  const shellEnv = await resolveShellEnv();
  if (quitting) return false;
  if (shellEnv.PATH) {
    process.env.PATH = shellEnv.PATH;
  }
  const env = {
    ...shellEnv,
    AGENTA_HOME: home,
    AGENTA_PORT: String(DEFAULT_PORT),
    RUST_LOG: process.env.RUST_LOG || "agentad=info,agenta_runtime=info",
  };
  let logTail = "";
  agentPort = DEFAULT_PORT;
  const child = spawn(binary, [], { env, stdio: ["ignore", "pipe", "pipe"] });
  agentad = child;
  let healthySince;
  child.stdout.on("data", (chunk) => {
    if (agentad !== child) return;
    const text = chunk.toString();
    logTail = (logTail + text).slice(-4000);
    const match = text.match(/AGENTAD_READY\s+(\{.*\})/);
    if (match) {
      try {
        const info = JSON.parse(match[1]);
        if (info.port) agentPort = info.port;
      } catch {
        // ignore malformed ready line
      }
    }
    process.stdout.write(`[agentad] ${text}`);
  });
  child.stderr.on("data", (chunk) => {
    const text = chunk.toString();
    logTail = (logTail + text).slice(-4000);
    process.stderr.write(`[agentad] ${text}`);
  });
  function disconnected(reason) {
    if (agentad !== child) return;
    agentad = null;
    if (quitting) return;
    console.error("agentad disconnected", reason);
    if (healthySince && Date.now() - healthySince >= 60000) restartAttempts = 0;
    // Only supervise a daemon launched by this app. The Rust daemon owns
    // turn recovery and rotates its token. The renderer keeps its drafts.
    if (healthySince || recovering) scheduleDaemonRestart();
  }
  child.once("exit", (code, signal) => disconnected(signal || code));
  child.once("error", disconnected);

  const result = await waitForHealth(child, 30000);
  if (quitting) return false;
  if (!result) {
    if (recovering) {
      if (agentad === child) child.kill("SIGTERM");
      return false;
    }
    dialog.showErrorBox(
      "agentad 启动失败",
      `没有在 30 秒内连上 127.0.0.1:${agentPort}。\n\n${logTail}`,
    );
    app.quit();
    return false;
  }
  healthySince = Date.now();
  return true;
}

function rendererUrl(query = "") {
  if (isDev) {
    return `${devUrl}${query}`;
  }
  return null;
}

function loadRenderer(window, query = "") {
  if (isDev) {
    return window.loadURL(rendererUrl(query));
  }
  return window.loadFile(path.join(appRoot, "dist", "index.html"), {
    query: query ? Object.fromEntries(new URLSearchParams(query.slice(1))) : undefined,
  });
}

function rendererPreferences() {
  const remote = environment.remote;
  return {
    preload: path.join(__dirname, "preload.cjs"),
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: false,
    ...(remote && {
      session: remote.session,
      additionalArguments: [`--agenta-remote-id=${remote.id}`],
      devTools: false,
    }),
  };
}

function activeDaemonPort() {
  return environment.remote ? environment.remote.tunnel?.port : agentPort;
}

function protectNavigation(window) {
  registerArtifactResources(window.webContents.session, activeDaemonPort);
  // Only the parent may mount a signed local report. Prevent script-driven
  // frame navigation, including meta refreshes to the daemon or external sites.
  window.webContents.on("will-frame-navigate", (event) => {
    if (event.isMainFrame || event.url === "about:srcdoc") return;
    if (isArtifactFrameNavigation(event, activeDaemonPort(), window.webContents.mainFrame)) return;
    event.preventDefault();
  });
  window.webContents.on("will-navigate", (event, url) => {
    if (isDev && new URL(url).origin === new URL(devUrl).origin) return;
    if (!isDev && url.startsWith("file:") &&
        fileURLToPath(url) === path.join(appRoot, "dist", "index.html")) return;
    event.preventDefault();
  });
}

function createMainWindow(bounds) {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 860,
    minHeight: 680,
    show: false,
    backgroundColor: backgroundColor(),
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 16, y: 14 },
    ...bounds,
    webPreferences: rendererPreferences(),
  });
  require("./tab-shortcuts.cjs")(mainWindow.webContents);
  mainWindow.once("ready-to-show", () => mainWindow.show());
  mainWindow.on("closed", () => {
    mainWindow = null;
    openViewReady = false;
    pendingOpenTarget = null;
  });
  mainWindow.webContents.on("did-start-navigation", (event) => {
    if (event.isMainFrame && !event.isSameDocument) openViewReady = false;
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("http://") || url.startsWith("https://")) {
      shell.openExternal(url);
    }
    return { action: "deny" };
  });
  protectNavigation(mainWindow);
  loadRenderer(mainWindow);
}

function showMain() {
  if (!mainWindow) createMainWindow();
  if (!mainWindow) return;
  mainWindow.show();
  mainWindow.focus();
}

function openTarget(target) {
  showMain();
  if (!openViewReady) {
    // The main renderer subscribes after its daemon bootstrap.
    pendingOpenTarget = target;
    return;
  }
  pendingOpenTarget = null;
  mainWindow.webContents.send("agenta:open-view", target);
}

function trayMenu() {
  return Menu.buildFromTemplate([
    { label: text("打开 Agenta"), click: showMain },
    { label: text("快速录入"), accelerator: captureShortcut || undefined, click: toggleCapture },
    { type: "separator" },
    {
      label: `${text("需要我")} · ${lastBadges.needsMe}`,
      enabled: lastBadges.needsMe > 0,
      click: () => openTarget({ view: "needs_me" }),
    },
    {
      label: `${text("收件箱")} · ${lastBadges.inbox}`,
      enabled: lastBadges.inbox > 0,
      click: () => openTarget({ view: "inbox" }),
    },
    {
      label: `${text("运行中")} · ${lastBadges.running}`,
      enabled: lastBadges.running > 0,
      click: () => openTarget({ view: "sessions", sessionMode: "running" }),
    },
    { type: "separator" },
    { label: text("退出 Agenta"), role: "quit" },
  ]);
}

function createTray() {
  if (tray) return;
  const icon = nativeImage.createFromPath(TRAY_ICON);
  if (process.platform === "darwin") icon.setTemplateImage(true);
  tray = new Tray(icon);
  tray.setToolTip("Agenta");
  tray.on("click", showMain);
  tray.on("right-click", () => tray?.popUpContextMenu(trayMenu()));
}

function updateTray(badges) {
  lastBadges = badges;
  if (!tray) return;
  if (process.platform === "darwin") {
    tray.setTitle(badges.needsMe > 0 ? String(badges.needsMe) : "");
  }
  const parts = [];
  if (badges.needsMe > 0) parts.push(text("{0} 件需要你", badges.needsMe));
  if (badges.inbox > 0) parts.push(text("{0} 条收件箱", badges.inbox));
  if (badges.running > 0) parts.push(text("{0} 个会话运行中", badges.running));
  tray.setToolTip(parts.length ? `Agenta · ${parts.join(" · ")}` : "Agenta");
  if (process.platform === "darwin" && app.dock) {
    app.dock.setBadge(badges.needsMe > 0 ? String(badges.needsMe) : "");
  }
}

function showNotification(payload) {
  if (!Notification.isSupported() || mainWindow?.isFocused()) return;
  const title = String(payload?.title || "Agenta");
  const body = String(payload?.body || "");
  const notification = new Notification({ title, body });
  const target = payload?.target;
  const source = environment.remote;
  if (target && typeof target === "object") {
    notification.on("click", () => {
      if (source === environment.remote) openTarget(target);
    });
  }
  notification.show();
}

function createCaptureWindow() {
  captureWindow = new BrowserWindow({
    width: 780,
    height: environment.remote ? 406 : 370,
    minWidth: 500,
    minHeight: 340,
    show: false,
    frame: false,
    resizable: true,
    movable: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    backgroundColor: backgroundColor(),
    webPreferences: rendererPreferences(),
  });
  protectNavigation(captureWindow);
  captureWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  captureWindow.on("blur", () => {
    if (captureWindow && !captureWindow.webContents.isDevToolsOpened()) {
      captureWindow.hide();
    }
  });
  captureWindow.on("closed", () => {
    captureWindow = null;
  });
  loadRenderer(captureWindow, "?capture=1");
}

function toggleCapture() {
  if (!captureWindow) createCaptureWindow();
  if (!captureWindow) return;
  if (captureWindow.isVisible()) {
    captureWindow.hide();
    return;
  }
  captureWindow.center();
  captureWindow.show();
  captureWindow.focus();
  captureWindow.webContents.send("agenta:capture-focus");
}

function buildMenu() {
  const template = [
    ...(process.platform === "darwin"
      ? [
          {
            label: "Agenta",
            submenu: [
              { role: "about" },
              { type: "separator" },
              { role: "hide" },
              { role: "hideOthers" },
              { role: "unhide" },
              { type: "separator" },
              { role: "quit" },
            ],
          },
        ]
      : []),
    {
      label: text("编辑"),
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" },
      ],
    },
    {
      label: text("视图"),
      submenu: [
        { role: "reload" },
        { role: "toggleDevTools" },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    {
      label: text("窗口"),
      submenu: [
        { role: "minimize" },
        { role: "zoom" },
        { type: "separator" },
        {
          label: text("快速录入"),
          accelerator: captureShortcut || undefined,
          click: toggleCapture,
        },
        { role: "front" },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function captureShortcutPath() {
  return path.join(app.getPath("userData"), "capture-shortcut.json");
}

function registerCaptureShortcut(shortcut) {
  try {
    return globalShortcut.register(shortcut, toggleCapture);
  } catch (error) {
    console.warn("Unable to register quick capture shortcut:", error.message);
    return false;
  }
}

function loadCaptureShortcut() {
  try {
    const saved = JSON.parse(fs.readFileSync(captureShortcutPath(), "utf8"));
    if (captureShortcuts.includes(saved)) captureShortcut = saved;
  } catch (error) {
    if (error.code !== "ENOENT") console.warn("Unable to read quick capture shortcut:", error.message);
  }
  if (captureShortcut && !registerCaptureShortcut(captureShortcut)) {
    console.warn(`Quick capture shortcut is unavailable: ${captureShortcut}`);
  }
}

ipcMain.handle("agenta:get-capture-shortcut", (event) => {
  if (!fromWindow(event, mainWindow)) return null;
  return { shortcut: captureShortcut, registered: Boolean(captureShortcut && globalShortcut.isRegistered(captureShortcut)) };
});
ipcMain.handle("agenta:set-capture-shortcut", (event, next) => {
  if (!fromWindow(event, mainWindow) || !captureShortcuts.includes(next)) return "unavailable";
  if (next === captureShortcut) {
    return !next || globalShortcut.isRegistered(next) || registerCaptureShortcut(next) ? null : "unavailable";
  }
  // Keep the current shortcut until the new binding is registered and saved.
  if (next && !registerCaptureShortcut(next)) return "unavailable";
  const file = captureShortcutPath();
  try {
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(next), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  } catch (error) {
    if (next) globalShortcut.unregister(next);
    console.warn("Unable to save quick capture shortcut:", error.message);
    return "saveFailed";
  }
  if (captureShortcut) globalShortcut.unregister(captureShortcut);
  captureShortcut = next;
  buildMenu();
  return null;
});

function currentEnvironmentWindow(event) {
  return fromAppWindow(event) && event.sender.session === (environment.remote?.session ?? session.defaultSession);
}

function flushDrafts(window) {
  if (!window || window.isDestroyed()) return Promise.reject(new Error("draftSaveFailed"));
  const contents = window.webContents;
  const requestId = randomUUID();
  return new Promise((resolve, reject) => {
    function finish(ok) {
      clearTimeout(timer);
      ipcMain.removeListener("agenta:drafts-flushed", acknowledge);
      if (ok) resolve();
      else reject(new Error("draftSaveFailed"));
    }
    function acknowledge(event, id, ok) {
      if (fromWindow(event, window) && id === requestId) finish(ok === true);
    }
    const timer = setTimeout(() => finish(false), 5000);
    ipcMain.on("agenta:drafts-flushed", acknowledge);
    contents.send("agenta:flush-drafts", requestId);
  });
}

ipcMain.handle("agenta:port", (event) => {
  if (!currentEnvironmentWindow(event)) return null;
  return activeDaemonPort() ?? null;
});
ipcMain.handle("agenta:token", (event) => currentEnvironmentWindow(event) && !environment.remote ? readAuthToken() : "");
ipcMain.handle("agenta:environment", (event) => currentEnvironmentWindow(event) ? environment.status : null);
ipcMain.handle("agenta:retry-environment", (event) => {
  if (currentEnvironmentWindow(event)) environment.retry();
});

ipcMain.handle("agenta:switch-environment", async (event, target) => {
  if (!fromWindow(event, mainWindow)) return "sshFailed";
  const previous = environment.remote;
  const sourceWindow = mainWindow;
  try {
    const selected = await environment.switchTo(target === null ? null : sshTarget(target?.host, target?.port), async (candidate) => {
      if (!candidate) {
        const ready = await authenticatedHealth(agentPort, readAuthToken()).catch(() => false);
        if (!ready) throw new Error("localHealthFailed");
      } else {
        const isolated = session.fromPartition(`persist:agenta-ssh-${candidate.id}`);
        await isolated.setProxy({ mode: "direct" });
        candidate.session = isolated;
      }
      await flushDrafts(sourceWindow);
    });
    if (selected && selected === previous) return null;

    // A renderer and its forms are bound to their environment for their lifetime.
    const bounds = mainWindow?.getBounds();
    replacingWindows = true;
    try {
      captureWindow?.destroy();
      mainWindow?.destroy();
      previous?.session.webRequest.onBeforeSendHeaders(null);
      pendingOpenTarget = null;
      openViewReady = false;
      updateTray({ needsMe: 0, inbox: 0, running: 0, approvals: [] });
      if (selected) {
        selected.session.webRequest.onBeforeSendHeaders({ urls: ["ws://127.0.0.1/*"] }, (details, callback) => {
          const tunnel = selected.tunnel;
          const allowed = () => environment.remote === selected && selected.tunnel === tunnel && tunnel?.alive() &&
            details.url === `ws://127.0.0.1:${tunnel.port}/ws` && details.resourceType === "webSocket" &&
            details.webContentsId !== undefined &&
            (details.webContentsId === mainWindow?.webContents.id || details.webContentsId === captureWindow?.webContents.id);
          if (!allowed()) return callback({ cancel: true });
          environment.authenticate(selected, tunnel).then(
            (token) => callback(allowed()
              ? { requestHeaders: { ...details.requestHeaders, Authorization: `Bearer ${token}` } }
              : { cancel: true }),
            () => callback({ cancel: true }),
          );
        });
      }
      createMainWindow(bounds);
    } finally {
      replacingWindows = false;
    }
    return null;
  } catch (error) {
    return ["invalidHost", "invalidPort", "sshFailed", "healthFailed", "environmentIdMissing", "environmentMismatch",
      "localHealthFailed", "switchBusy", "draftSaveFailed"].includes(error.message) ? error.message : "sshFailed";
  }
});
ipcMain.on("agenta:interface-preferences", (event, theme, language) => {
  if (event.sender !== mainWindow?.webContents && event.sender !== captureWindow?.webContents) return;
  if (["system", "light", "dark"].includes(theme) && theme !== nativeTheme.themeSource) {
    nativeTheme.themeSource = theme;
  }
  if (["zh-CN", "en"].includes(language) && language !== interfaceLanguage) {
    interfaceLanguage = language;
    buildMenu();
    updateTray(lastBadges);
  }
});
ipcMain.handle("agenta:is-capture", (event) => {
  return BrowserWindow.fromWebContents(event.sender) === captureWindow;
});
ipcMain.on("agenta:close-capture", () => {
  if (captureWindow) captureWindow.hide();
});
ipcMain.on("agenta:open-standalone-sessions", (_event, sessionId) => {
  captureWindow?.hide();
  openTarget({
    view: "sessions",
    sessionId: typeof sessionId === "string" ? sessionId : undefined,
    sessionMode: "standalone",
  });
});
ipcMain.on("agenta:open-view-ready", (event) => {
  if (event.sender !== mainWindow?.webContents) return;
  openViewReady = true;
  if (pendingOpenTarget) {
    mainWindow.webContents.send("agenta:open-view", pendingOpenTarget);
    pendingOpenTarget = null;
  }
});
ipcMain.on("agenta:toggle-capture", () => {
  toggleCapture();
});
ipcMain.handle("agenta:capture-visible", () => Boolean(captureWindow?.isVisible()));
ipcMain.on("agenta:open-shared-todo", (event, target) => {
  if (event.sender !== captureWindow?.webContents || !target) return;
  const { spaceId, projectId, todoId, spaceName, projectName } = target;
  if (![spaceId, projectId, todoId, spaceName, projectName].every((value) => typeof value === "string" && value)) return;
  captureWindow.hide();
  openTarget({ view: "spaces", spaceId, projectId, todoId, spaceName, projectName });
});
ipcMain.on("agenta:todo-created", (_event, todoId) => {
  if (mainWindow) {
    mainWindow.webContents.send("agenta:todo-created", todoId);
    mainWindow.show();
    mainWindow.focus();
  }
  if (captureWindow) captureWindow.hide();
});
ipcMain.on("agenta:focus-main", (event) => {
  if (event.sender !== mainWindow?.webContents && event.sender !== captureWindow?.webContents) return;
  if (process.platform === "darwin") app.focus({ steal: true });
  showMain();
});
ipcMain.on("agenta:notify", (event, payload) => {
  if (event.sender !== mainWindow?.webContents) return;
  showNotification(payload);
});
ipcMain.on("agenta:update-badges", (_event, badges) => {
  if (!badges || typeof badges !== "object") return;
  const safe = {
    needsMe: Math.max(0, Number(badges.needsMe) || 0),
    inbox: Math.max(0, Number(badges.inbox) || 0),
    running: Math.max(0, Number(badges.running) || 0),
    approvals: Array.isArray(badges.approvals)
      ? badges.approvals
          .filter((approval) => approval && typeof approval.id === "string")
          .slice(0, 12)
          .map((approval) => ({
            id: approval.id,
            sessionId: String(approval.sessionId || ""),
            title: String(approval.title || ""),
          }))
      : [],
  };
  // Notifications are produced by the renderer through the daemon's outbox,
  // which applies quiet hours and keeps a record; this only updates the tray
  // and dock badge.
  updateTray(safe);
});
ipcMain.handle("agenta:open-external", async (_event, url) => {
  if (typeof url === "string" && /^https?:\/\//.test(url)) {
    await shell.openExternal(url);
  }
});
ipcMain.handle("agenta:open-path", async (event, target, reveal) => {
  if (fromAppWindow(event) && !environment.remote && typeof target === "string" && target) {
    if (reveal === true) return shell.showItemInFolder(target);
    await shell.openPath(target);
  }
});
async function localFileRpc(method, params) {
  const response = await fetch(`http://127.0.0.1:${agentPort}/rpc`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${readAuthToken()}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(text("文件不可用"));
  const { error, result } = await response.json();
  if (error || result === undefined) throw new Error(text("文件不可用"));
  return result;
}

async function resolveSessionFile(sessionId, requestedPath) {
  if (typeof sessionId !== "string" || typeof requestedPath !== "string") {
    throw new Error(text("文件不可用"));
  }
  const sessions = await localFileRpc("session.list", { includeArchived: true });
  const workspace = sessions?.find((session) => session.id === sessionId)?.worktreePath;
  return resolveWorkspaceFile(workspace, requestedPath);
}

async function resolveWorkspaceFile(workspace, requestedPath) {
  if (!workspace) throw new Error(text("文件不可用"));

  const root = await fs.promises.realpath(workspace);
  const input = requestedPath.startsWith("file:") ? fileURLToPath(requestedPath) : requestedPath;
  const candidate = path.resolve(workspace, input);
  const target = await fs.promises.realpath(candidate).catch((error) => {
    if (error.code === "ENOENT" && /:\d+$/.test(candidate)) {
      return fs.promises.realpath(candidate.replace(/:\d+$/, ""));
    }
    throw error;
  });
  const relative = path.relative(root, target);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(text("文件不在当前对话的工作目录内"));
  }
  return target;
}

ipcMain.handle("agenta:list-session-files", async (event, sessionId, directory) => {
  if (!fromAppWindow(event) || environment.remote) throw new Error(text("文件不可用"));
  const target = await resolveSessionFile(sessionId, directory);
  const entries = await fs.promises.readdir(target, { withFileTypes: true });
  return entries
    .filter((entry) => entry.name !== ".git" && (entry.isDirectory() || entry.isFile()))
    .map((entry) => ({ name: entry.name, directory: entry.isDirectory() }));
});

ipcMain.handle("agenta:open-local-file", async (event, requestedPath, action, appPath) => {
  const isLocalWindow = () => currentEnvironmentWindow(event) && !environment.remote;
  if (!isLocalWindow() || !actionAllowed(action)) throw new Error(text("文件不可用"));
  const resolved = await resolveLocalFileTarget(requestedPath, action);
  if (!resolved || !isLocalWindow()) throw new Error(text("文件不可用"));
  const { target, stat } = resolved;
  let application = null;
  if (action === "app") {
    application = await resolveAllowedApp(appPath, openAppSearchRoots());
    if (!isLocalWindow() || !application) throw new Error(text("文件不可用"));
  }
  // An application under /Applications isn't necessarily a source editor.
  const verifiedEditor = application !== null &&
    OPEN_APP_CANDIDATES.some(({ bundle }) => bundle === path.basename(application)) &&
    (await detectOpenApps()).some((editor) => editor.path === application);
  if (!isLocalWindow()) throw new Error(text("文件不可用"));
  if (decideLocalOpenAction(target, stat, action, verifiedEditor) === "reveal") {
    shell.showItemInFolder(target);
    return;
  }
  if (action === "default") {
    if (await shell.openPath(target)) throw new Error(text("文件不可用"));
    return;
  }
  if (process.platform !== "darwin") throw new Error(text("文件不可用"));
  if (action === "choose") {
    const window = BrowserWindow.fromWebContents(event.sender);
    const { canceled, filePaths: [picked] } = await dialog.showOpenDialog(window, {
      title: text("选择打开文件的应用"),
      defaultPath: "/Applications",
      filters: [{ name: "macOS", extensions: ["app"] }],
      properties: ["openFile"],
    });
    if (canceled || !picked) return;
    if (!isLocalWindow()) throw new Error(text("文件不可用"));
    application = await resolveChosenApp(picked);
    if (!application) throw new Error(text("文件不可用"));
  }
  // The file or window may have changed while the native chooser was open.
  const verified = await resolveLocalFileTarget(requestedPath, action);
  if (!isLocalWindow() || !verified || verified.target !== target ||
      verified.stat.dev !== stat.dev || verified.stat.ino !== stat.ino) {
    throw new Error(text("文件不可用"));
  }
  if (decideLocalOpenAction(verified.target, verified.stat, action, verifiedEditor) === "reveal") {
    shell.showItemInFolder(verified.target);
    return;
  }
  await new Promise((resolve, reject) => {
    execFile("/usr/bin/open", ["-a", application, verified.target], (error) => {
      if (error) reject(new Error(text("文件不可用")));
      else resolve();
    });
  });
});

ipcMain.handle("agenta:open-workspace-file", async (event, workspaceId, requestedPath) => {
  if (!currentEnvironmentWindow(event) || environment.remote || typeof workspaceId !== "string" ||
      typeof requestedPath !== "string") throw new Error(text("文件不可用"));
  const workspaces = await localFileRpc("workspace.list", {});
  const root = workspaces?.find((workspace) => workspace.id === workspaceId)?.path;
  return openWorkspaceFile(event, await resolveWorkspaceFile(root, requestedPath));
});

ipcMain.handle("agenta:open-session-file", async (event, sessionId, requestedPath) => {
  if (!currentEnvironmentWindow(event) || environment.remote) throw new Error(text("文件不可用"));
  return openWorkspaceFile(event, await resolveSessionFile(sessionId, requestedPath));
});

async function openWorkspaceFile(event, target) {
  const stat = await fs.promises.stat(target);
  if (!currentEnvironmentWindow(event) || environment.remote) throw new Error(text("文件不可用"));
  if (!stat.isDirectory() && !stat.isFile()) throw new Error(text("文件不可用"));
  if (requiresReveal(target, stat)) {
    shell.showItemInFolder(target);
    return;
  }
  if (await shell.openPath(target)) throw new Error(text("文件不可用"));
}

const OPEN_APP_CANDIDATES = [
  { id: "cursor", name: "Cursor", bundle: "Cursor.app" },
  { id: "vscode", name: "VS Code", bundle: "Visual Studio Code.app" },
  { id: "trae", name: "Trae", bundle: "Trae.app" },
  { id: "trae-cn", name: "Trae CN", bundle: "Trae CN.app" },
  { id: "windsurf", name: "Windsurf", bundle: "Windsurf.app" },
  { id: "zed", name: "Zed", bundle: "Zed.app" },
  { id: "antigravity", name: "Antigravity", bundle: "Antigravity.app" },
  { id: "xcode", name: "Xcode", bundle: "Xcode.app" },
  { id: "sublime", name: "Sublime Text", bundle: "Sublime Text.app" },
  { id: "notepadnext", name: "Notepadnext", bundle: "Notepadnext.app" },
  { id: "pycharm", name: "PyCharm", bundle: "PyCharm.app" },
  { id: "webstorm", name: "WebStorm", bundle: "WebStorm.app" },
  { id: "idea", name: "IntelliJ IDEA", bundle: "IntelliJ IDEA.app" },
  { id: "goland", name: "GoLand", bundle: "GoLand.app" },
  { id: "rustrover", name: "RustRover", bundle: "RustRover.app" },
  { id: "textedit", name: "TextEdit", bundle: "TextEdit.app" },
];
let cachedOpenApps = null;
let cachedOpenAppsAt = 0;

function openAppSearchRoots() {
  return [
    path.join(os.homedir(), "Applications"),
    "/Applications",
    "/System/Applications",
  ];
}

async function detectOpenApps() {
  if (process.platform !== "darwin") return [];
  const now = Date.now();
  if (cachedOpenApps && now - cachedOpenAppsAt < 30_000) return cachedOpenApps;
  const roots = openAppSearchRoots();
  const seen = new Set();
  const apps = [];
  for (const candidate of OPEN_APP_CANDIDATES) {
    for (const root of roots) {
      const candidatePath = path.join(root, candidate.bundle);
      try {
        const real = await fs.promises.realpath(candidatePath);
        if (seen.has(real)) break;
        const stat = await fs.promises.lstat(real);
        if (stat.isDirectory()) {
          seen.add(real);
          apps.push({ id: candidate.id, name: candidate.name, path: real });
          break;
        }
      } catch {
        // Candidate is not installed at this location.
      }
    }
  }
  cachedOpenApps = apps;
  cachedOpenAppsAt = now;
  return apps;
}

ipcMain.handle("agenta:list-open-apps", async (event) => {
  if (!fromAppWindow(event) || environment.remote) return [];
  return detectOpenApps();
});

ipcMain.handle("agenta:open-session-artifact", async (event, sessionId, source, requestedPath, action, appPath) => {
  const isLocalWindow = () => currentEnvironmentWindow(event) && !environment.remote;
  if (!isLocalWindow() || typeof sessionId !== "string" || typeof requestedPath !== "string" ||
      !["workspace", "antigravity"].includes(source) || !["default", "choose", "reveal", "app", "browser"].includes(action)) {
    throw new Error(text("文件不可用"));
  }
  async function resolveArtifact() {
    const target = await localFileRpc("session.artifactLocation", { sessionId, source, path: requestedPath });
    if (typeof target !== "string" || !path.isAbsolute(target) || await fs.promises.realpath(target) !== target) {
      throw new Error(text("文件不可用"));
    }
    const stat = await fs.promises.lstat(target);
    if (!isLocalWindow() || !stat.isFile()) throw new Error(text("文件不可用"));
    return { target, stat };
  }

  const { target, stat } = await resolveArtifact();
  if (action === "browser" && (!/\.html?$/i.test(target) || requiresReveal(target, stat))) {
    throw new Error(text("文件不可用"));
  }
  if (action === "reveal" || requiresReveal(target, stat)) {
    shell.showItemInFolder(target);
    return;
  }
  if (action === "default") {
    if (await shell.openPath(target)) throw new Error(text("文件不可用"));
    return;
  }

  if (process.platform !== "darwin") throw new Error(text("文件不可用"));
  let application = null;
  if (action === "browser") {
    // A .html file may be associated with an editor. Use the system's
    // HTTPS handler without accepting an app or URL from the renderer.
    const browser = await app.getApplicationInfoForProtocol("https://");
    if (!path.isAbsolute(browser.path) || !/\.app$/i.test(browser.path)) {
      throw new Error(text("文件不可用"));
    }
    application = browser.path;
  } else if (action === "app") {
    if (typeof appPath !== "string" || !path.isAbsolute(appPath) || !/\.app$/i.test(appPath)) {
      throw new Error(text("文件不可用"));
    }
    const realApp = await fs.promises.realpath(appPath).catch(() => null);
    const appStat = realApp ? await fs.promises.lstat(realApp).catch(() => null) : null;
    if (!realApp || !appStat?.isDirectory() || !/\.app$/i.test(realApp)) {
      throw new Error(text("文件不可用"));
    }
    const allowedRoots = (await Promise.all(
      openAppSearchRoots().map((root) => fs.promises.realpath(root).catch(() => null)),
    )).filter(Boolean);
    if (!allowedRoots.some((root) => realApp.startsWith(root + path.sep))) {
      throw new Error(text("文件不可用"));
    }
    application = realApp;
  } else {
    const window = BrowserWindow.fromWebContents(event.sender);
    const { canceled, filePaths: [picked] } = await dialog.showOpenDialog(window, {
      title: text("选择打开文件的应用"),
      defaultPath: "/Applications",
      filters: [{ name: "macOS", extensions: ["app"] }],
      properties: ["openFile"],
    });
    if (canceled || !picked) return;
    if (!isLocalWindow() || !path.isAbsolute(picked) || !/\.app$/i.test(picked)) {
      throw new Error(text("文件不可用"));
    }
    application = picked;
  }
  // The session or file may have changed while the native chooser was open.
  const verified = await resolveArtifact();
  if (verified.target !== target) throw new Error(text("文件不可用"));
  if (requiresReveal(target, verified.stat)) {
    shell.showItemInFolder(target);
    return;
  }
  await new Promise((resolve, reject) => {
    execFile("/usr/bin/open", ["-a", application, target], (error) => {
      if (error) reject(new Error(text("文件不可用")));
      else resolve();
    });
  });
});
ipcMain.handle("agenta:inspect-local-path", async (event, target) => {
  if (!fromAppWindow(event) || environment.remote || typeof target !== "string" || !target.trim()) return null;
  try {
    const stat = await fs.promises.stat(target);
    return {
      exists: true,
      isDirectory: stat.isDirectory(),
      isFile: stat.isFile(),
      name: path.basename(target),
      path: target,
    };
  } catch {
    return null;
  }
});
ipcMain.handle("agenta:pick-directory", async (event) => {
  if (!fromAppWindow(event) || environment.remote) return null;
  const result = await dialog.showOpenDialog(mainWindow || captureWindow, {
    properties: ["openDirectory", "createDirectory"],
    title: text("选择默认工作目录"),
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths[0];
});
ipcMain.handle("agenta:pick-file", async (event) => {
  if (!fromAppWindow(event) || environment.remote) return null;
  const result = await dialog.showOpenDialog(mainWindow || captureWindow, {
    properties: ["openFile", "showHiddenFiles"],
    title: text("选择可执行文件"),
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths[0];
});

app.whenReady().then(async () => {
  if (!gotSingleInstanceLock) return;
  // A packaged build takes its icon from AppIcon.icns; unpackaged runs would show Electron's.
  if (process.platform === "darwin" && app.dock && !app.isPackaged) app.dock.setIcon(DOCK_ICON);
  nativeTheme.on("updated", () => {
    mainWindow?.setBackgroundColor(backgroundColor());
    captureWindow?.setBackgroundColor(backgroundColor());
  });
  loadCaptureShortcut();
  buildMenu();
  if (!await startAgentad()) return;
  createMainWindow();
  createTray();
  app.on("activate", showMain);
});

process.on("SIGTERM", () => {
  if (quitting) return;
  quitting = true;
  app.quit();
});

app.on("before-quit", (event) => {
  if (quitting || environment.remote || lastBadges.running === 0) return;
  const choice = dialog.showMessageBoxSync({
    type: "warning",
    buttons: [text("取消"), text("退出 Agenta")],
    defaultId: 0,
    cancelId: 0,
    message: text("还有 {0} 个会话在运行", lastBadges.running),
    detail: text("只关闭窗口可以让任务在后台继续。退出后，下次启动会尝试续跑未完成的 Codex 回合。主动停止、等待审批或回答的回合不会自动执行。"),
  });
  if (choice === 0) event.preventDefault();
});

app.on("will-quit", () => {
  quitting = true;
  clearTimeout(restartTimer);
  environment.close();
  globalShortcut.unregisterAll();
  if (tray) {
    tray.destroy();
    tray = null;
  }
  if (agentad) {
    agentad.kill("SIGTERM");
    agentad = null;
  }
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin" && !replacingWindows) app.quit();
});
