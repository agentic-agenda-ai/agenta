const { app, BrowserWindow, globalShortcut, ipcMain, dialog, shell, Menu } = require("electron");
const path = require("path");
const fs = require("fs");
const http = require("http");
const { spawn } = require("child_process");

const appRoot = path.join(__dirname, "..");
const isDev = Boolean(process.env.AGENTA_DEV_URL);
const devUrl = process.env.AGENTA_DEV_URL || "";
const DEFAULT_PORT = Number(process.env.AGENTA_PORT || 4719);

let mainWindow = null;
let captureWindow = null;
let agentad = null;
let agentPort = DEFAULT_PORT;
let quitting = false;

app.setName("Agenta");

function agentadPath() {
  const candidates = [
    process.env.AGENTA_AGENTAD_BIN,
    path.join(appRoot, "..", "target", "debug", "agentad"),
    path.join(appRoot, "..", "target", "release", "agentad"),
    path.join(process.resourcesPath || "", "agentad"),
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

async function waitForHealth(port, timeoutMs = 25000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const result = await health(port);
    if (result?.ok) return result;
    await new Promise((resolve) => setTimeout(resolve, 350));
  }
  return null;
}

async function startAgentad() {
  const existing = await health(DEFAULT_PORT);
  if (existing?.ok) {
    agentPort = DEFAULT_PORT;
    return;
  }

  const binary = agentadPath();
  if (!binary) {
    dialog.showErrorBox(
      "找不到 agentad",
      "请先在项目根目录运行 `cargo build -p agentad`，或设置 AGENTA_AGENTAD_BIN 指向 agentad 二进制。",
    );
    app.quit();
    return;
  }

  const home =
    process.env.AGENTA_HOME || path.join(app.getPath("home"), ".agenta");
  const env = {
    ...process.env,
    AGENTA_HOME: home,
    AGENTA_PORT: String(DEFAULT_PORT),
    RUST_LOG: process.env.RUST_LOG || "agentad=info,agenta_runtime=info",
  };
  let logTail = "";
  agentad = spawn(binary, [], { env, stdio: ["ignore", "pipe", "pipe"] });
  agentad.stdout.on("data", (chunk) => {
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
  agentad.stderr.on("data", (chunk) => {
    const text = chunk.toString();
    logTail = (logTail + text).slice(-4000);
    process.stderr.write(`[agentad] ${text}`);
  });
  agentad.on("exit", (code) => {
    if (!quitting) {
      console.error(`agentad exited with code ${code}`);
    }
    agentad = null;
  });

  const result = await waitForHealth(agentPort, 30000);
  if (!result) {
    dialog.showErrorBox(
      "agentad 启动失败",
      `没有在 30 秒内连上 127.0.0.1:${agentPort}。\n\n${logTail}`,
    );
    app.quit();
  }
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

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1180,
    minHeight: 760,
    show: false,
    backgroundColor: "#232326",
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 16, y: 16 },
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  mainWindow.once("ready-to-show", () => mainWindow.show());
  mainWindow.on("closed", () => {
    mainWindow = null;
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("http://") || url.startsWith("https://")) {
      shell.openExternal(url);
    }
    return { action: "deny" };
  });
  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (isDev && url.startsWith(devUrl)) return;
    if (!isDev && url.startsWith("file://")) return;
    event.preventDefault();
  });
  loadRenderer(mainWindow);
}

function createCaptureWindow() {
  captureWindow = new BrowserWindow({
    width: 780,
    height: 620,
    show: false,
    frame: false,
    resizable: false,
    movable: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    backgroundColor: "#26262a",
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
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
      label: "编辑",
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
      label: "视图",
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
      label: "窗口",
      submenu: [
        { role: "minimize" },
        { role: "zoom" },
        { type: "separator" },
        {
          label: "快速录入",
          accelerator: "Alt+Space",
          click: toggleCapture,
        },
        { role: "front" },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

ipcMain.handle("agenta:port", () => agentPort);
ipcMain.handle("agenta:is-capture", (event) => {
  return BrowserWindow.fromWebContents(event.sender) === captureWindow;
});
ipcMain.on("agenta:close-capture", () => {
  if (captureWindow) captureWindow.hide();
});
ipcMain.on("agenta:toggle-capture", () => {
  toggleCapture();
});
ipcMain.handle("agenta:capture-visible", () => Boolean(captureWindow?.isVisible()));
ipcMain.on("agenta:todo-created", (_event, todoId) => {
  if (mainWindow) {
    mainWindow.webContents.send("agenta:todo-created", todoId);
    mainWindow.show();
    mainWindow.focus();
  }
  if (captureWindow) captureWindow.hide();
});
ipcMain.on("agenta:focus-main", () => {
  if (mainWindow) {
    mainWindow.show();
    mainWindow.focus();
  }
});
ipcMain.handle("agenta:open-external", async (_event, url) => {
  if (typeof url === "string" && /^https?:\/\//.test(url)) {
    await shell.openExternal(url);
  }
});
ipcMain.handle("agenta:open-path", async (_event, target) => {
  if (typeof target === "string" && target) {
    await shell.openPath(target);
  }
});
ipcMain.handle("agenta:pick-directory", async () => {
  const result = await dialog.showOpenDialog(mainWindow || captureWindow, {
    properties: ["openDirectory", "createDirectory"],
    title: "选择默认工作目录",
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths[0];
});

app.whenReady().then(async () => {
  buildMenu();
  await startAgentad();
  createMainWindow();
  const registered = globalShortcut.register("Alt+Space", toggleCapture);
  if (!registered) {
    console.warn("Alt+Space 已被其他应用占用");
  }
  app.on("activate", () => {
    if (mainWindow) mainWindow.show();
    else createMainWindow();
  });
});

app.on("will-quit", () => {
  quitting = true;
  globalShortcut.unregisterAll();
  if (agentad) {
    agentad.kill("SIGTERM");
    agentad = null;
  }
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
