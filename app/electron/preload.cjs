const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("agenta", {
  getPort: () => ipcRenderer.invoke("agenta:port"),
  isCapture: () => ipcRenderer.invoke("agenta:is-capture"),
  closeCapture: () => ipcRenderer.send("agenta:close-capture"),
  toggleCapture: () => ipcRenderer.send("agenta:toggle-capture"),
  isCaptureVisible: () => ipcRenderer.invoke("agenta:capture-visible"),
  notifyCreated: (todoId) => ipcRenderer.send("agenta:todo-created", todoId),
  onTodoCreated: (callback) => {
    const listener = (_event, todoId) => callback(todoId);
    ipcRenderer.on("agenta:todo-created", listener);
    return () => ipcRenderer.removeListener("agenta:todo-created", listener);
  },
  focusMain: () => ipcRenderer.send("agenta:focus-main"),
  openExternal: (url) => ipcRenderer.invoke("agenta:open-external", url),
  openPath: (target) => ipcRenderer.invoke("agenta:open-path", target),
  pickDirectory: () => ipcRenderer.invoke("agenta:pick-directory"),
  onCaptureFocus: (callback) => {
    const listener = () => callback();
    ipcRenderer.on("agenta:capture-focus", listener);
    return () => ipcRenderer.removeListener("agenta:capture-focus", listener);
  },
});
