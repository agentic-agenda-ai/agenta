const { contextBridge, ipcRenderer, webUtils } = require("electron");
const remotePort = Number(process.argv.find((arg) => arg.startsWith("--agenta-remote-port="))?.split("=")[1]);

contextBridge.exposeInMainWorld("agenta", {
  ...(remotePort && { remotePort }),
  getEnvironment: () => ipcRenderer.invoke("agenta:environment"),
  switchEnvironment: (target) => ipcRenderer.invoke("agenta:switch-environment", target),
  getPort: () => ipcRenderer.invoke("agenta:port"),
  getToken: () => ipcRenderer.invoke("agenta:token"),
  isCapture: () => ipcRenderer.invoke("agenta:is-capture"),
  closeCapture: () => ipcRenderer.send("agenta:close-capture"),
  openStandaloneSessions: (sessionId) => ipcRenderer.send("agenta:open-standalone-sessions", sessionId),
  toggleCapture: () => ipcRenderer.send("agenta:toggle-capture"),
  isCaptureVisible: () => ipcRenderer.invoke("agenta:capture-visible"),
  notifyCreated: (todoId) => ipcRenderer.send("agenta:todo-created", todoId),
  onTodoCreated: (callback) => {
    const listener = (_event, todoId) => callback(todoId);
    ipcRenderer.on("agenta:todo-created", listener);
    return () => ipcRenderer.removeListener("agenta:todo-created", listener);
  },
  focusMain: () => ipcRenderer.send("agenta:focus-main"),
  updateBadges: (badges) => ipcRenderer.send("agenta:update-badges", badges),
  notify: (payload) => ipcRenderer.send("agenta:notify", payload),
  updateInterfacePreferences: (theme, language) => ipcRenderer.send("agenta:interface-preferences", theme, language),
  onOpenView: (callback) => {
    const listener = (_event, target) => callback(target);
    ipcRenderer.on("agenta:open-view", listener);
    ipcRenderer.send("agenta:open-view-ready");
    return () => ipcRenderer.removeListener("agenta:open-view", listener);
  },
  openExternal: (url) => ipcRenderer.invoke("agenta:open-external", url),
  listSessionFiles: (sessionId, directory) => ipcRenderer.invoke("agenta:list-session-files", sessionId, directory),
  openSessionFile: (sessionId, target) => ipcRenderer.invoke("agenta:open-session-file", sessionId, target),
  ...(!remotePort && {
    openPath: (target) => ipcRenderer.invoke("agenta:open-path", target),
    getPathForFile: (file) => (typeof webUtils?.getPathForFile === "function" ? webUtils.getPathForFile(file) : ""),
    inspectLocalPath: (target) => ipcRenderer.invoke("agenta:inspect-local-path", target),
    pickDirectory: () => ipcRenderer.invoke("agenta:pick-directory"),
  }),
  onCaptureFocus: (callback) => {
    const listener = () => callback();
    ipcRenderer.on("agenta:capture-focus", listener);
    return () => ipcRenderer.removeListener("agenta:capture-focus", listener);
  },
});
