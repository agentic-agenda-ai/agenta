const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { app, BrowserWindow } = require("electron");

const profile = mkdtempSync(join(tmpdir(), "agenta-queue-"));
app.setPath("userData", profile);

const renderer = `
  import { createRoot } from "react-dom/client";
  import { ConversationQueuePanel } from "./components/ConversationQueuePanel";
  import "./styles.css";
  import "./theme.css";
  import "./styles/t3-chat.css";

  const root = createRoot(document.getElementById("root"));
  const fixture = window.fixture = { calls: [], copies: [], toasts: [], render };
  Object.defineProperty(navigator, "clipboard", { value: {
    async writeText(text) {
      if (fixture.rejectCopy) throw new Error("Clipboard unavailable");
      fixture.copies.push(text);
    },
  } });

  function render(messages, online = true) {
    const queue = { messages, paused: true, error: null, sendingId: null };
    async function request(method, params) {
      fixture.calls.push({ method, params });
      if (fixture.rejectEdit) throw new Error("Save failed");
      if (method === "session.queueEdit") {
        const updated = messages.map((entry) => entry.id === params.id ? { ...entry, text: params.text } : entry);
        render(updated, online);
        return { ...queue, messages: updated };
      }
      return queue;
    }
    root.render(<div className="conversation-workspace t3-chat-scope">
      <ConversationQueuePanel session={{ runtime: "fake", status: "waiting_input" }}
        queue={queue} request={request} online={online} stopping={false} recoverEdit={() => false} />
      <div contentEditable data-composer-input="" />
    </div>);
  }
`;

async function run() {
  app.dock?.hide();
  const { build } = await import("vite");
  const root = resolve(__dirname, "..");
  const outDir = join(profile, "renderer");
  await build({
    root, logLevel: "error", build: { outDir },
    plugins: [{
      name: "conversation-queue-fixture",
      enforce: "pre",
      load(id) {
        if (id === join(root, "src/main.tsx")) return renderer;
        if (id === join(root, "src/state.tsx")) {
          return "export const useApp = () => ({ toast: (...args) => window.fixture.toasts.push(args) });";
        }
      },
    }],
  });

  const win = new BrowserWindow({ show: false, width: 440, height: 560, webPreferences: { backgroundThrottling: false } });
  try {
    await win.loadFile(join(outDir, "index.html"));
    const page = (fn, ...args) => win.webContents.executeJavaScript(`(async () => {
      const result = await (${fn})(...${JSON.stringify(args)});
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      return result;
    })()`);
    const click = (selector, label) => page((selector, label) => {
      const button = [...document.querySelectorAll(selector)].find((node) => !label || node.textContent.trim() === label);
      button.focus();
      button.click();
    }, selector, label);
    const toggle = "li:first-child .conversation-queue-summary button[aria-expanded]";
    const copy = "li:first-child .conversation-queue-summary button[aria-label]";
    const first = { id: "a", text: "  Start\n\t" + "line".repeat(70) + "\nEnd  ", attachmentNames: ["file".repeat(50) + ".txt", "图.png"] };
    const last = { id: "b", text: "Second", attachmentNames: [] };
    await page((messages) => window.fixture.render(messages), [first, last]);
    assert.equal(await page((selector) => !!document.querySelector(selector), copy), false);
    await click(toggle);
    assert.deepEqual(await page((selector) => {
      const button = document.querySelector(selector);
      const body = document.getElementById(button.getAttribute("aria-controls"));
      const text = body.querySelector(".conversation-queue-preview");
      const files = [...body.querySelectorAll(".conversation-queue-attachment-name")];
      const fits = [text, ...files, document.querySelector(".conversation-queue")].every(
        (node) => node.clientWidth > 0 && node.scrollWidth <= node.clientWidth + 1);
      return [button.getAttribute("aria-expanded"), text.textContent, files.map((file) => file.textContent), fits];
    }, toggle), ["true", first.text, first.attachmentNames, true]);
    await click(copy);
    assert.deepEqual(await page(() => window.fixture.copies), [first.text]);
    assert.deepEqual(await page(() => window.fixture.toasts.at(-1)), ["已复制", "success"]);
    await page(() => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Escape", bubbles: true, cancelable: true,
    })));
    assert.equal(await page((selector) => document.activeElement.matches(selector + '[aria-expanded="false"]'), toggle), true);

    await page(() => {
      const input = document.querySelector("[data-composer-input]");
      input.focus();
      getSelection().collapse(input, 0);
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", altKey: true, bubbles: true, cancelable: true }));
    });
    assert.equal(await page(() => document.activeElement.value), last.text);
    const draft = "Keep this unsaved edit of B";
    await page((value) => {
      const input = document.activeElement;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }, draft);
    const tryEditFirst = () => click("li:first-child .conversation-feature-actions button", "编辑");
    await tryEditFirst();
    assert.equal(await page(() => document.activeElement.value), draft);
    assert.deepEqual(await page(() => window.fixture.toasts.at(-1)), ["请先保存或取消当前编辑。", "info"]);
    assert.deepEqual(await page(() => window.fixture.calls), []);
    await page(() => { window.fixture.rejectEdit = true; });
    await click(".conversation-queue-edit button", "保存");
    await tryEditFirst();
    assert.equal(await page(() => document.activeElement.value), draft);
    await page(() => { window.fixture.rejectEdit = false; });
    await click(".conversation-queue-edit button", "保存");
    const edit = { method: "session.queueEdit", params: { id: last.id, text: draft } };
    assert.deepEqual(await page(() => window.fixture.calls), [edit, edit]);
    await tryEditFirst();
    assert.equal(await page(() => document.activeElement.value), first.text);
    await click(".conversation-queue-edit button", "取消");

    await page((names) => window.fixture.render([{ id: "files", text: "", attachmentNames: names }], false), first.attachmentNames);
    await click(toggle);
    await click(copy);
    assert.equal(await page(() => window.fixture.copies.at(-1)), first.attachmentNames.join("\n"));
    await page(() => { window.fixture.rejectCopy = true; });
    await click(copy);
    assert.deepEqual(await page(() => window.fixture.toasts.at(-1)), ["复制失败", "error"]);
    assert.deepEqual(await page(() => window.fixture.calls), [edit, edit]);
    console.log("PASS queue preview, original text and attachment names, unsaved edits and retry");
  } finally {
    win.destroy();
  }
}

app.whenReady().then(run).then(
  () => { rmSync(profile, { recursive: true, force: true }); app.exit(0); },
  (error) => { console.error(error); rmSync(profile, { recursive: true, force: true }); app.exit(1); },
);
