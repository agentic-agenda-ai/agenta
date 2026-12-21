const { contextBridge, ipcRenderer, webUtils } = require("electron");
const remoteId = process.argv.find((arg) => arg.startsWith("--agenta-remote-id="))?.split("=")[1];

contextBridge.exposeInMainWorld("agenta", {
  ...(remoteId && { remoteId }),
  onEnvironmentChanged: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on("agenta:environment-changed", listener);
    return () => ipcRenderer.removeListener("agenta:environment-changed", listener);
  },
  retryEnvironment: () => ipcRenderer.invoke("agenta:retry-environment"),
  onFlushDrafts: (flush) => {
    const listener = async (_event, id) => {
      let ok = false;
      try {
        await flush();
        ok = true;
      } catch {
        // The main process leaves the editor open if persistence fails.
      } finally {
        ipcRenderer.send("agenta:drafts-flushed", id, ok);
      }
    };
    ipcRenderer.on("agenta:flush-drafts", listener);
    return () => ipcRenderer.removeListener("agenta:flush-drafts", listener);
  },
  getEnvironment: () => ipcRenderer.invoke("agenta:environment"),
  switchEnvironment: (target) => ipcRenderer.invoke("agenta:switch-environment", target),
  getPort: () => ipcRenderer.invoke("agenta:port"),
  getToken: () => ipcRenderer.invoke("agenta:token"),
  isCapture: () => ipcRenderer.invoke("agenta:is-capture"),
  closeCapture: () => ipcRenderer.send("agenta:close-capture"),
  openStandaloneSessions: (sessionId) => ipcRenderer.send("agenta:open-standalone-sessions", sessionId),
  toggleCapture: () => ipcRenderer.send("agenta:toggle-capture"),
  isCaptureVisible: () => ipcRenderer.invoke("agenta:capture-visible"),
  getCaptureShortcut: () => ipcRenderer.invoke("agenta:get-capture-shortcut"),
  setCaptureShortcut: (shortcut) => ipcRenderer.invoke("agenta:set-capture-shortcut", shortcut),
  openSharedTodo: (target) => ipcRenderer.send("agenta:open-shared-todo", target),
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
  onTabShortcut: (callback) => {
    const listener = (_event, command) => callback(command);
    ipcRenderer.on("agenta:tab-shortcut", listener);
    return () => ipcRenderer.removeListener("agenta:tab-shortcut", listener);
  },
  onOpenView: (callback) => {
    const listener = (_event, target) => callback(target);
    ipcRenderer.on("agenta:open-view", listener);
    ipcRenderer.send("agenta:open-view-ready");
    return () => ipcRenderer.removeListener("agenta:open-view", listener);
  },
  openExternal: (url) => ipcRenderer.invoke("agenta:open-external", url),
  listSessionFiles: (sessionId, directory) => ipcRenderer.invoke("agenta:list-session-files", sessionId, directory),
  openSessionFile: (sessionId, target) => ipcRenderer.invoke("agenta:open-session-file", sessionId, target),
  openWorkspaceFile: (workspaceId, target) => ipcRenderer.invoke("agenta:open-workspace-file", workspaceId, target),
  ...(!remoteId && {
    listOpenApps: () => ipcRenderer.invoke("agenta:list-open-apps"),
    openSessionArtifact: (sessionId, source, path, action, appPath) =>
      appPath !== undefined
        ? ipcRenderer.invoke("agenta:open-session-artifact", sessionId, source, path, action, appPath)
        : ipcRenderer.invoke("agenta:open-session-artifact", sessionId, source, path, action),
    openLocalFile: (requestedPath, action, appPath) =>
      appPath !== undefined
        ? ipcRenderer.invoke("agenta:open-local-file", requestedPath, action, appPath)
        : ipcRenderer.invoke("agenta:open-local-file", requestedPath, action),
    openPath: (target, reveal = false) => ipcRenderer.invoke("agenta:open-path", target, reveal),
    getPathForFile: (file) => (typeof webUtils?.getPathForFile === "function" ? webUtils.getPathForFile(file) : ""),
    inspectLocalPath: (target) => ipcRenderer.invoke("agenta:inspect-local-path", target),
    pickDirectory: () => ipcRenderer.invoke("agenta:pick-directory"),
    pickFile: () => ipcRenderer.invoke("agenta:pick-file"),
  }),
  onCaptureFocus: (callback) => {
    const listener = () => callback();
    ipcRenderer.on("agenta:capture-focus", listener);
    return () => ipcRenderer.removeListener("agenta:capture-focus", listener);
  },
});
