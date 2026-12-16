const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { app, BrowserWindow } = require("electron");

const profile = mkdtempSync(join(tmpdir(), "agenta-queue-"));
app.setPath("userData", profile);

const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const renderer = `
  import { createRoot } from "react-dom/client";
  import { ConversationQueuePanel } from "./components/ConversationQueuePanel";
  import "./styles.css";
  import "./theme.css";
  import "./styles/t3-chat.css";

  const PNG_1X1 = ${JSON.stringify(PNG_1X1)};
  const root = createRoot(document.getElementById("root"));
  const fixture = window.fixture = {
    calls: [], rpcCalls: [], copies: [], toasts: [], nextStorageKey: 2, messages: [], render,
    async rpc(method, params) {
      fixture.rpcCalls.push({ method, params });
      if (method === "session.queueAttachment") {
        const entry = fixture.messages.find((item) => item.id === params.id);
        const att = entry?.attachments?.find((item) => item.index === params.index);
        return {
          name: att?.name ?? "image.png",
          mimeType: att?.mimeType || "image/png",
          dataBase64: PNG_1X1,
        };
      }
      throw new Error("Unexpected rpc: " + method);
    },
  };
  Object.defineProperty(navigator, "clipboard", { value: {
    async writeText(text) {
      if (fixture.rejectCopy) throw new Error("Clipboard unavailable");
      fixture.copies.push(text);
    },
  } });

  function render(messages, online = true) {
    fixture.messages = messages;
    const queue = { messages, paused: true, error: null, sendingId: null };
    async function request(method, params) {
      fixture.calls.push({ method, params });
      if (fixture.rejectEdit) throw new Error("Save failed");
      if (method === "session.queueEdit") {
        const updated = messages.map((entry) => {
          if (entry.id !== params.id) return entry;
          if (!("keepAttachmentIndices" in params) && !("addAttachments" in params)) {
            return { ...entry, text: params.text };
          }
          const currentAttachments = entry.attachments ?? entry.attachmentNames.map((name, index) => ({
            index,
            name,
            mimeType: name.endsWith(".png") ? "image/png" : "text/plain",
          }));
          const kept = (params.keepAttachmentIndices ?? currentAttachments.map((item) => item.index))
            .map((idx) => currentAttachments.find((item) => item.index === idx))
            .filter(Boolean);
          const added = (params.addAttachments ?? []).map((item) => ({
            name: item.name,
            mimeType: item.mimeType || "application/octet-stream",
            storageKey: "k" + (fixture.nextStorageKey++),
          }));
          const nextAttachments = [...kept, ...added].map((item, index) => ({
            ...item,
            index,
            storageKey: item.storageKey ?? ("k" + (fixture.nextStorageKey++)),
          }));
          return {
            ...entry,
            text: params.text,
            attachmentNames: nextAttachments.map((item) => item.name),
            attachments: nextAttachments,
          };
        });
        render(updated, online);
        return { ...queue, messages: updated };
      }
      return queue;
    }
    root.render(<div className="conversation-workspace t3-chat-scope">
      <ConversationQueuePanel session={{ id: "queue-session", runtime: "fake", status: "waiting_input" }}
        queue={queue} request={request} online={online} stopping={false} recoverEdit={() => false} />
      <div contentEditable data-composer-input="true" aria-label="发送消息" />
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
          return `export const useApp = () => ({
            toast: (...args) => window.fixture.toasts.push(args),
            rpc: (method, params) => window.fixture.rpc(method, params),
          });`;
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
    const queueEditor = '[aria-label="编辑排队消息"]';
    const waitForCondition = async (fn, ...args) => {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (await page(fn, ...args)) return;
        await new Promise((done) => setTimeout(done, 20));
      }
      assert.fail("Timed out waiting for queue condition");
    };
    const waitForEditorValue = (text, selector = queueEditor) => waitForCondition(
      (selector, text) => document.querySelector(selector)?.getAttribute("data-markdown-value") === text,
      selector,
      text,
    );
    const replaceEditorText = async (text, selector = queueEditor) => {
      await page(async (selector, text) => {
        const input = document.querySelector(selector);
        input.focus();
        const range = document.createRange();
        range.selectNodeContents(input);
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        document.dispatchEvent(new Event("selectionchange"));
        await new Promise((done) => setTimeout(done, 10));
        if (input.getAttribute("data-markdown-value")) {
          input.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true }));
          if (!text && input.getAttribute("data-markdown-value")) {
            document.execCommand("delete", false);
          }
        }
        if (text) {
          document.execCommand("insertText", false, text);
        }
      }, selector, text);
      await waitForEditorValue(text, selector);
    };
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
    await waitForCondition((selector) => document.activeElement?.matches(selector), queueEditor);
    assert.equal(await page((selector) => document.querySelector(selector)?.getAttribute("data-markdown-value"), queueEditor), last.text);
    assert.deepEqual(await page((selector) => ({
      editable: document.querySelector(selector)?.isContentEditable === true,
      composerMarkers: document.querySelectorAll("[data-composer-input]").length,
      queueComposerMarkers: document.querySelectorAll(".conversation-queue-edit [data-composer-input]").length,
    }), queueEditor), { editable: true, composerMarkers: 1, queueComposerMarkers: 0 });
    const draft = "Keep this unsaved edit of B";
    await replaceEditorText(draft);
    const tryEditFirst = () => click("li:first-child .conversation-feature-actions button", "编辑");
    await tryEditFirst();
    await waitForCondition((selector) => document.activeElement?.matches(selector), queueEditor);
    assert.equal(await page((selector) => document.activeElement.getAttribute("data-markdown-value"), queueEditor), draft);
    assert.deepEqual(await page(() => window.fixture.toasts.at(-1)), ["请先保存或取消当前编辑。", "info"]);
    assert.deepEqual(await page(() => window.fixture.calls), []);
    await page(() => { window.fixture.rejectEdit = true; });
    await click(".conversation-queue-edit button", "保存");
    await tryEditFirst();
    await waitForCondition((selector) => document.activeElement?.matches(selector), queueEditor);
    assert.equal(await page((selector) => document.activeElement.getAttribute("data-markdown-value"), queueEditor), draft);
    await page(() => { window.fixture.rejectEdit = false; });
    await click(".conversation-queue-edit button", "保存");
    const edit = { method: "session.queueEdit", params: { id: last.id, text: draft } };
    assert.deepEqual(await page(() => window.fixture.calls), [edit, edit]);
    await waitForCondition((selector) => !document.querySelector(selector), queueEditor);
    await tryEditFirst();
    await waitForCondition((selector) => document.activeElement?.matches(selector), queueEditor);
    await waitForEditorValue(first.text);
    await click(".conversation-queue-edit button", "取消");
    await waitForCondition((selector) => !document.querySelector(selector), queueEditor);

    // Escape still cancels a dirty queue edit without saving.
    await tryEditFirst();
    await waitForCondition((selector) => document.activeElement?.matches(selector), queueEditor);
    await replaceEditorText("Discard with Escape");
    const callsBeforeEscape = await page(() => window.fixture.calls.length);
    await page((selector) => {
      document.querySelector(selector).dispatchEvent(new KeyboardEvent("keydown", {
        key: "Escape", bubbles: true, cancelable: true,
      }));
    }, queueEditor);
    await waitForCondition((selector) => !document.querySelector(selector), queueEditor);
    assert.equal(await page(() => window.fixture.calls.length), callsBeforeEscape);

    await page((names) => window.fixture.render([{ id: "files", text: "", attachmentNames: names }], false), first.attachmentNames);
    await click(toggle);
    await click(copy);
    assert.equal(await page(() => window.fixture.copies.at(-1)), first.attachmentNames.join("\n"));
    await page(() => { window.fixture.rejectCopy = true; });
    await click(copy);
    assert.deepEqual(await page(() => window.fixture.toasts.at(-1)), ["复制失败", "error"]);
    assert.deepEqual(await page(() => window.fixture.calls), [edit, edit]);

    // Queue image thumbnail previews, lightbox, and attachment editing
    const rich = {
      id: "rich",
      text: "Check attached image",
      attachmentNames: ["notes.txt", "图.png"],
      attachments: [
        { index: 0, name: "notes.txt", mimeType: "text/plain", storageKey: "k0" },
        { index: 1, name: "图.png", mimeType: "image/png", storageKey: "k1" },
      ],
    };
    await page(() => {
      window.fixture.calls.length = 0;
      window.fixture.rpcCalls.length = 0;
    });
    await page((entry) => window.fixture.render([entry], true), rich);
    await waitForCondition(() => {
      const img = document.querySelector(".conversation-queue-thumb img");
      return Boolean(img && img.complete && img.naturalWidth > 0);
    });
    assert.equal(await page((selector) => !!document.querySelector(selector), copy), false);
    assert.equal(await page(() => window.fixture.rpcCalls.some((c) => c.method === "session.queueAttachment")), true);

    await click(".conversation-queue-thumb");
    await waitForCondition(() => {
      const img = document.querySelector('.conversation-queue-lightbox[role="dialog"] img');
      return Boolean(img && img.complete && img.naturalWidth > 0);
    });
    await click('.conversation-queue-lightbox[role="dialog"] button', "关闭");
    assert.equal(await page(() => Boolean(document.querySelector('.conversation-queue-lightbox[role="dialog"]'))), false);

    await click(toggle);
    await waitForCondition(() => {
      const img = document.querySelector(".conversation-queue-detail-image img");
      return Boolean(img && img.complete && img.naturalWidth > 0);
    });
    const detailCheck = await page((selector) => {
      const button = document.querySelector(selector);
      const body = document.getElementById(button.getAttribute("aria-controls"));
      const names = [...body.querySelectorAll(".conversation-queue-attachment-name")];
      const fits = [document.querySelector(".conversation-queue"), ...names].every(
        (node) => node.clientWidth > 0 && node.scrollWidth <= node.clientWidth + 1,
      );
      return [names.map((node) => node.textContent), fits];
    }, toggle);
    assert.deepEqual(detailCheck, [["notes.txt", "图.png"], true]);
    await click(toggle);

    await click("li:first-child .conversation-feature-actions button", "编辑");
    await waitForEditorValue("Check attached image");
    assert.equal(await page(() => document.querySelectorAll(".conversation-queue-edit-card").length), 2);
    await click('.conversation-queue-edit button[aria-label="移除 notes.txt"]');
    assert.equal(await page(() => document.querySelectorAll(".conversation-queue-edit-card").length), 1);

    await page((pngBase64) => {
      const binary = atob(pngBase64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
      const file = new File([bytes], "added.png", { type: "image/png" });
      const input = document.querySelector('.conversation-queue-edit input[type="file"]');
      const dt = new DataTransfer();
      dt.items.add(file);
      input.files = dt.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
    }, PNG_1X1);
    await waitForCondition(() => document.querySelectorAll(".conversation-queue-edit-card.is-image img").length === 2);

    await click(".conversation-queue-edit button", "保存");
    const editCalls = await page(() => window.fixture.calls.filter((call) => call.method === "session.queueEdit"));
    assert.equal(editCalls.length, 1);
    assert.equal(editCalls[0].params.text, "Check attached image");
    assert.deepEqual(editCalls[0].params.keepAttachmentIndices, [1]);
    assert.equal(editCalls[0].params.addAttachments?.length, 1);
    assert.equal(editCalls[0].params.addAttachments?.[0]?.name, "added.png");
    assert.equal(editCalls[0].params.addAttachments?.[0]?.mimeType, "image/png");
    assert.equal(editCalls[0].params.addAttachments?.[0]?.data, PNG_1X1);

    await waitForCondition(() => {
      const thumbs = [...document.querySelectorAll(".conversation-queue-thumb img")];
      return thumbs.length === 2 && thumbs.every((img) => img.complete && img.naturalWidth > 0);
    });

    // Markdown queued messages render formatted while editing and still save as Markdown.
    const markdownEntry = {
      id: "markdown",
      text: "1. **粗体**\n2. 有序列表与 `行内代码` 说明",
      attachmentNames: [],
    };
    const editedMarkdown = "1. **粗体**\n2. 有序列表与 `行内代码` 说明（已修改）";
    await page(() => { window.fixture.calls.length = 0; });
    await page((entry) => window.fixture.render([entry], true), markdownEntry);
    await waitForCondition(() => Boolean(document.querySelector(".conversation-queue-row")));
    await click("li:first-child .conversation-feature-actions button", "编辑");
    await waitForEditorValue(markdownEntry.text);
    const renderedMarkdown = await page((selector) => {
      const editor = document.querySelector(selector);
      const root = editor?.closest(".conversation-queue-edit");
      const ol = root?.querySelector("ol");
      const strong = root?.querySelector("strong");
      const code = root?.querySelector("code");
      const items = ol ? [...ol.children].filter((node) => node.tagName === "LI") : [];
      return {
        editable: editor?.isContentEditable === true,
        markdown: editor?.getAttribute("data-markdown-value"),
        composerMarkers: document.querySelectorAll("[data-composer-input]").length,
        queueComposerMarkers: document.querySelectorAll(".conversation-queue-edit [data-composer-input]").length,
        orderedItems: items.length,
        listStyle: ol ? getComputedStyle(ol).listStyleType : null,
        listPadding: ol ? parseFloat(getComputedStyle(ol).paddingLeft) : 0,
        strongText: strong?.textContent ?? null,
        strongWeight: strong ? getComputedStyle(strong).fontWeight : null,
        codeText: code?.textContent ?? null,
        codeFont: code ? getComputedStyle(code).fontFamily : "",
        rawText: root?.textContent ?? "",
        items: items.map((item) => item.textContent.trim()),
      };
    }, queueEditor);
    assert.equal(renderedMarkdown.editable, true);
    assert.equal(renderedMarkdown.markdown, markdownEntry.text);
    assert.equal(renderedMarkdown.composerMarkers, 1);
    assert.equal(renderedMarkdown.queueComposerMarkers, 0);
    assert.equal(renderedMarkdown.orderedItems, 2);
    assert.equal(renderedMarkdown.listStyle, "decimal");
    assert.ok(renderedMarkdown.listPadding > 0, "ordered list keeps visible indentation");
    assert.equal(renderedMarkdown.strongText, "粗体");
    assert.ok(renderedMarkdown.strongWeight === "bold" || Number(renderedMarkdown.strongWeight) >= 600,
      "bold text renders with a bold font weight");
    assert.equal(renderedMarkdown.codeText, "行内代码");
    assert.match(renderedMarkdown.codeFont, /mono|Menlo|Consolas/i);
    assert.equal(renderedMarkdown.rawText.includes("**"), false);
    assert.equal(renderedMarkdown.rawText.includes("`"), false);
    assert.deepEqual(renderedMarkdown.items, ["粗体", "有序列表与 行内代码 说明"]);

    await page(async (selector, suffix) => {
      const root = document.querySelector(selector)?.closest(".conversation-queue-edit");
      const items = root?.querySelectorAll("ol > li");
      const lastItem = items?.[items.length - 1];
      if (!lastItem) throw new Error("Missing ordered list item");
      const walker = document.createTreeWalker(lastItem, NodeFilter.SHOW_TEXT);
      let lastText = null;
      for (let node = walker.nextNode(); node; node = walker.nextNode()) lastText = node;
      if (!lastText) throw new Error("Missing trailing text node");
      const range = document.createRange();
      range.setStart(lastText, lastText.nodeValue.length);
      range.collapse(true);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
      await new Promise((done) => setTimeout(done, 10));
      document.execCommand("insertText", false, suffix);
    }, queueEditor, "（已修改）");
    await waitForEditorValue(editedMarkdown);
    assert.deepEqual(await page((selector) => {
      const root = document.querySelector(selector)?.closest(".conversation-queue-edit");
      return {
        strong: root?.querySelector("strong")?.textContent ?? null,
        code: root?.querySelector("code")?.textContent ?? null,
        items: [...(root?.querySelectorAll("ol > li") ?? [])].map((item) => item.textContent.trim()),
      };
    }, queueEditor), {
      strong: "粗体",
      code: "行内代码",
      items: ["粗体", "有序列表与 行内代码 说明（已修改）"],
    });
    await click(".conversation-queue-edit button", "保存");
    await waitForCondition((selector) => !document.querySelector(selector), queueEditor);
    assert.deepEqual(await page(() => window.fixture.calls), [
      { method: "session.queueEdit", params: { id: markdownEntry.id, text: editedMarkdown } },
    ]);
    await waitForCondition((text) => document.querySelector(".conversation-queue-preview")?.textContent === text,
      editedMarkdown);
    await click("li:first-child .conversation-feature-actions button", "编辑");
    await waitForEditorValue(editedMarkdown);
    assert.deepEqual(await page((selector) => {
      const root = document.querySelector(selector)?.closest(".conversation-queue-edit");
      return {
        strong: root?.querySelector("strong")?.textContent ?? null,
        code: root?.querySelector("code")?.textContent ?? null,
        items: root?.querySelectorAll("ol > li").length ?? 0,
      };
    }, queueEditor), { strong: "粗体", code: "行内代码", items: 2 });
    await click(".conversation-queue-edit button", "取消");
    console.log("PASS queue preview, image thumbnails, lightbox, attachment editing, markdown editing, and retry");
  } finally {
    win.destroy();
  }
}

app.whenReady().then(run).then(
  () => { rmSync(profile, { recursive: true, force: true }); app.exit(0); },
  (error) => { console.error(error); rmSync(profile, { recursive: true, force: true }); app.exit(1); },
);
