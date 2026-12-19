module.exports = function registerTabShortcuts(contents) {
  // Keyboard events inside a sandboxed HTML preview do not bubble to React.
  contents.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown" || input.isComposing || input.alt) return;
    const mod = process.platform === "darwin" ? input.meta && !input.control : input.control && !input.meta;
    if (mod && !input.shift && input.key.toLowerCase() === "w") {
      event.preventDefault();
      if (!input.isAutoRepeat) contents.send("agenta:tab-shortcut", "close");
    } else if (input.control && !input.meta && input.key === "Tab") {
      event.preventDefault();
      contents.send("agenta:tab-shortcut", input.shift ? "previous" : "next");
    }
  });
};
