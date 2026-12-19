const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { app, BrowserWindow } = require("electron");

const profile = mkdtempSync(join(tmpdir(), "agenta-conversation-navigation-"));
app.setPath("userData", profile);

async function run() {
  app.dock?.hide();
  const { build } = await import("vite");
  const root = resolve(__dirname, "..");
  const outDir = join(profile, "renderer");
  await build({
    root, logLevel: "error", build: { outDir },
    plugins: [{
      name: "conversation-navigation-fixture",
      transformIndexHtml: {
        order: "pre",
        handler: (html) => html.replace("/src/main.tsx", "/tests/conversationNavigation.fixture.tsx"),
      },
    }],
  });
  const win = new BrowserWindow({ show: false, width: 1024, height: 720, webPreferences: { backgroundThrottling: false } });
  const errors = [];
  win.webContents.on("console-message", ({ level, message }) => {
    if (level === "error") errors.push(message);
  });

  try {
    await win.loadFile(join(outDir, "index.html"));
    const page = (fn, ...args) => win.webContents.executeJavaScript("(" + fn + ")(..." + JSON.stringify(args) + ")");
    const until = async (fn, ...args) => {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (await page(fn, ...args)) return;
        await delay(15);
      }
      assert.fail("Expected " + fn + " " + JSON.stringify(args) + "\n" + errors.join("\n"));
    };
    const check = async (name, verify) => {
      await verify();
      console.log("PASS " + name);
    };
    const focus = (selector) => page((selector) => document.querySelector(selector).focus(), selector);
    const focused = (selector) => until((selector) => document.activeElement.matches(selector), selector);
    const click = (selector) => page((selector) => document.querySelector(selector).click(), selector);
    const text = (selector) => page((selector) => document.querySelector(selector)?.textContent.trim() ?? null, selector);
    const shows = (selector, value) => until((selector, value) =>
      document.querySelector(selector)?.textContent.includes(value), selector, value);
    const absent = (selector) => until((selector) => !document.querySelector(selector), selector);
    const key = (name, modifiers = {}) => page((name, modifiers) => !document.activeElement.dispatchEvent(
      new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...modifiers })), name, modifiers);
    const fill = (selector, value) => page((selector, value) => {
      const input = document.querySelector(selector);
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }, selector, value);
    const frame = () => page(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    const dialog = ".conversation-search-dialog";
    const input = dialog + " [role=combobox]";
    const option = dialog + " [role=option]";
    const status = dialog + " [role=status]";
    const chosen = option + '[aria-selected="true"]';
    const strip = ".conversation-navigator-tabs";
    const list = strip + " [role=tablist]";
    const tab = list + " [role=tab]";
    const active = tab + '[aria-selected="true"]';
    const draft = list + ' [data-tab-kind="draft"]';
    const changes = list + ' [data-tab-kind="changes"]';
    const rename = ".conversation-tab-rename-input";
    const open = async () => {
      await focus("#search-trigger");
      await click("#search-trigger");
      await focused(input);
    };
    const openTarget = () => page(() => window.navigationFixture.opened.at(-1));
    const optionTitles = () => page((selector) => [...document.querySelectorAll(selector + " strong")]
      .map((entry) => entry.textContent), option);
    const read = async (value, occurrence = 0) => {
      await until((value, occurrence) =>
        window.navigationFixture.reads.filter((entry) => entry.query === value).length > occurrence, value, occurrence);
      return (hits) => page((value, occurrence, hits) => {
        const request = window.navigationFixture.reads.filter((entry) => entry.query === value)[occurrence];
        if (hits === null) request.fail();
        else request.reply(hits);
      }, value, occurrence, hits);
    };
    const hit = (sessionId, seq, excerpt) => ({ sessionId, seq, title: "Stale server title", excerpt });
    const ids = await page(() => window.navigationFixture.ids);
    const first = list + ' [data-session-id="' + ids.first + '"] [role=tab]';
    const second = list + ' [data-session-id="' + ids.second + '"] [role=tab]';
    await shows("#connection", "online");

    await check("quick switch puts pinned sessions above recent ones and focuses the search field", async () => {
      await open();
      assert.deepEqual(await optionTitles(), ["Roadmap", "Planning roadmap", "Roadmap handoff", "Roadmap handoff"]);
      await shows(chosen + " strong", "Roadmap");
      assert.equal(await text(dialog + ' [role=group][aria-label="已置顶"]'), "已置顶Roadmap临时工作区");
    });

    await check("quoted title results appear and rank immediately, with highlights and scope context", async () => {
      const results = dialog + " [role=listbox]";
      await page((selector) => document.querySelector(selector).style.maxHeight = "48px", results);
      await key("ArrowUp");
      await until((selector) => document.querySelector(selector).scrollTop > 0, results);
      await fill(input, '"rOaDmAp"');
      await shows(status, "正在搜索");
      assert.equal(await page((selector) => document.querySelector(selector).scrollTop, results), 0);
      await page((selector) => document.querySelector(selector).style.removeProperty("max-height"), results);
      assert.deepEqual(await optionTitles(), ["Roadmap", "Roadmap handoff", "Roadmap handoff", "Planning roadmap"]);
      await shows(option + " mark", "Roadmap");
      await shows(dialog + ' [aria-label="匹配的对话"]', "Planning workspace · Launch checklist");
      await shows(dialog + ' [aria-label="匹配的对话"]', "Lab workspace");
    });

    await check("a highlighted result keeps its identity when an earlier conversation disappears", async () => {
      await key("ArrowDown");
      await shows(chosen, "Launch checklist");
      const before = await page((selector) => document.querySelector(selector).getAttribute("aria-activedescendant"), input);
      await page((id) => window.navigationFixture.exclude(id), ids.pinned);
      await until((selector) => document.querySelectorAll(selector).length === 3, option);
      assert.equal(await page((selector) => document.querySelector(selector).getAttribute("aria-activedescendant"), input), before);
    });

    await check("message results keep distinct anchors and exclude stale and out-of-scope hits", async () => {
      const reply = await read("rOaDmAp");
      await reply([
        hit(ids.archived, 1, "archive leak"),
        hit(ids.pinned, 1, "excluded leak"),
        hit("removed", 1, "unknown leak"),
        hit(ids.second, null, ""),
        hit(ids.second, 7, "First roadmap match"),
        hit(ids.second, 7, "duplicate result"),
        hit(ids.second, 9, "Second ROADMAP match"),
      ]);
      const group = dialog + ' [aria-label="匹配的消息"]';
      await shows(group, "Second ROADMAP match");
      assert.deepEqual(await page((group) => [...document.querySelectorAll(group + " mark")].map((node) => node.textContent), group),
        ["Roadmap", "roadmap", "Roadmap", "ROADMAP"]);
      assert.equal(await page((group) => document.querySelectorAll(group + " [role=option]").length, group), 2);
      await shows(chosen, "Launch checklist");
      await key("ArrowUp");
      await shows(chosen, "Second ROADMAP match");
      await key("Enter");
      await absent(dialog);
      assert.deepEqual(await openTarget(), { sessionId: ids.second, seq: 9 });
      await focused("#search-trigger");
      await page(() => window.navigationFixture.exclude(undefined));
    });

    await check("old responses stay hidden after replacing and re-entering a query", async () => {
      await open();
      await fill(input, "initial query");
      const old = await read("initial query");
      await fill(input, "replacement query");
      const replacement = await read("replacement query");
      await fill(input, "initial query");
      const current = await read("initial query", 1);
      await replacement([hit(ids.first, 5, "old replacement")]);
      await old([hit(ids.first, 4, "old original")]);
      await frame();
      await absent(option);
      await shows(status, "正在搜索");
      await current([hit(ids.first, 6, "current original")]);
      await shows(chosen, "current original");
    });

    await check("request failure keeps local titles and offers an inline retry without a toast", async () => {
      await fill(input, "handoff");
      const firstAttempt = await read("handoff");
      await firstAttempt(null);
      await shows(status, "消息搜索失败");
      assert.deepEqual(await optionTitles(), ["Roadmap handoff", "Roadmap handoff"]);
      assert.equal(await text("#toasts"), "0");
      await click(dialog + " .conversation-search-feedback-row button");
      await focused(input);
      const retry = await read("handoff", 1);
      await retry([hit(ids.second, 10, "Recovered handoff search")]);
      await shows(dialog, "Recovered handoff search");
    });

    await check("clear and Escape restore recent results, then dismiss and return focus", async () => {
      await click(".conversation-search-clear");
      await focused(input);
      await shows(chosen + " strong", "Roadmap");
      await fill(input, '""');
      await shows(status, "没有匹配的对话");
      assert.equal(await page((selector) => document.querySelector(selector).getAttribute("aria-expanded"), input), "false");
      await focus(".conversation-search-clear");
      assert.equal(await key("Escape"), true);
      await focused(input);
      await shows(chosen + " strong", "Roadmap");
      await key("Escape", { repeat: true });
      await focused(input);
      await key("Escape");
      await absent(dialog);
      await focused("#search-trigger");
    });

    await check("copied IDs and links resolve locally, with explicit feedback for invalid or archived links", async () => {
      await open();
      await fill(input, ids.second.toUpperCase());
      await shows(chosen, "Roadmap handoff");
      assert.deepEqual(await optionTitles(), ["Roadmap handoff"]);
      await key("Enter");
      await absent(dialog);
      assert.deepEqual(await openTarget(), { sessionId: ids.second, seq: undefined });

      await open();
      await fill(input, "agenta://session/" + ids.first + "?seq=0");
      await shows(status, "无效的会话或消息链接");
      await delay(220);
      await fill(input, "agenta://session/" + ids.archived);
      await shows(status, "找不到这段对话");
      await absent(option);
      await fill(input, "agenta://chat/" + ids.first.toUpperCase() + "#message-27");
      await shows(chosen, "Planning roadmap");
      await click(chosen);
      await absent(dialog);
      assert.deepEqual(await openTarget(), { sessionId: ids.first, seq: 27 });
      assert.equal(await page(() => window.navigationFixture.reads.some(({ query }) => query.startsWith("agenta://"))), false);
    });

    await check("IME composition pauses searches and protects Enter from opening a result", async () => {
      await open();
      await page(() => document.activeElement.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })));
      await fill(input, "planning");
      await shows(chosen, "Planning roadmap");
      assert.equal(await key("Enter"), false);
      assert.equal(await key("Escape"), false);
      await focused(input);
      await delay(220);
      assert.equal(await page(() => window.navigationFixture.reads.some(({ query }) => query === "planning")), false);
      await page(() => document.activeElement.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })));
      const reply = await read("planning");
      await reply([]);
      await key("Escape");
      await key("Escape");
      await absent(dialog);
    });

    await check("cached title search remains usable offline", async () => {
      await page(() => window.navigationFixture.disconnect());
      await shows("#connection", "offline");
      await open();
      await fill(input, "planning roadmap");
      await shows(status, "连接恢复后可搜索消息");
      await shows(chosen, "Planning roadmap");
      await key("Enter");
      await absent(dialog);
      assert.deepEqual(await openTarget(), { sessionId: ids.first, seq: undefined });
      await shows("#connection", "online");
    });

    await check("a scope change invalidates the same in-flight phrase in the shared search hook", async () => {
      await page(() => window.navigationFixture.setProbe({ query: '"same phrase"', scope: "workspace:A" }));
      const firstScope = await read("same phrase");
      await page(() => window.navigationFixture.setProbe({ query: '"same phrase"', scope: "workspace:B" }));
      const secondScope = await read("same phrase", 1);
      await firstScope([hit(ids.first, 1, "Old workspace")]);
      await frame();
      assert.equal(await text("#probe"), "pending");
      await secondScope([hit(ids.second, 2, "Current workspace")]);
      await shows("#probe", "Current workspace");
    });

    const cdp = win.webContents.debugger;
    cdp.attach("1.3");
    const nativeKey = async (key, code, windowsVirtualKeyCode, text) => {
      const params = { key, code, windowsVirtualKeyCode };
      await cdp.sendCommand("Input.dispatchKeyEvent", text === undefined
        ? { ...params, type: "rawKeyDown" }
        : { ...params, type: "keyDown", text, unmodifiedText: text });
      await cdp.sendCommand("Input.dispatchKeyEvent", { ...params, type: "keyUp" });
    };

    await check("Status and close share the trailing slot without moving the title", async () => {
      await focus(draft + " [role=tab]");
      await frame();
      const measure = () => page((selector) => {
        const row = document.querySelector(selector);
        const box = (child) => row.querySelector(child).getBoundingClientRect();
        const label = box(".conversation-tab-label");
        const icon = box(".conversation-tab-trailing");
        const close = box(".conversation-tab-close");
        return {
          x: close.left + close.width / 2, y: close.top + close.height / 2,
          labelX: label.left, width: label.width,
          trailing: icon.left > label.right && Math.abs(icon.left - close.left) < 1,
        };
      }, draft);
      const before = await measure();
      assert.equal(before.trailing, true);
      await cdp.sendCommand("Input.dispatchMouseEvent", { type: "mouseMoved", x: before.x, y: before.y });
      await frame();
      assert.equal(await page((selector) => document.querySelector(selector).matches(":hover"), draft + " .conversation-tab-close"), true);
      assert.deepEqual(await measure(), before);
      await cdp.sendCommand("Input.dispatchMouseEvent", { type: "mouseMoved", x: 0, y: 0 });
    });

    await check("Tab enters the selected tab and leaves the strip without visiting every tab or close button", async () => {
      assert.equal(await page((selector) => document.querySelectorAll(selector + '[tabindex="0"]').length, tab), 1);
      await focus("#search-trigger");
      await nativeKey("Tab", "Tab", 9);
      await focused(first);
      await key("ArrowRight");
      await focused(draft + " [role=tab]");
      await nativeKey("Tab", "Tab", 9);
      await focused(".conversation-new-draft-tab");
      assert.equal(await page((selector) => document.querySelector(selector).tabIndex, first), 0);
    });

    await check("arrow navigation wraps, reveals overflow, and respects RTL while Home and End reach the ends", async () => {
      await focus(first);
      await key("ArrowLeft");
      await focused(changes + " [role=tab]");
      assert.ok(await page((selector) => document.querySelector(selector).scrollLeft > 0, list));
      await key("Home");
      await focused(first);
      await key("End");
      await focused(changes + " [role=tab]");
      await page((selector) => document.querySelector(selector).dir = "rtl", list);
      await key("Home");
      await key("ArrowRight");
      await focused(changes + " [role=tab]");
      await page((selector) => document.querySelector(selector).removeAttribute("dir"), list);
      await shows(active, "Planning roadmap");
    });

    await check("overflowing tabs scroll inside the list while new-session and right-slot actions stay pinned", async () => {
      await focus(first);
      await key("End");
      await focused(changes + " [role=tab]");
      const layout = await page((strip, list, draft, tools) => {
        const stripElement = document.querySelector(strip);
        const listElement = document.querySelector(list);
        const right = document.querySelector(".conversation-tab-strip-right");
        const stripRect = stripElement.getBoundingClientRect();
        const listRect = listElement.getBoundingClientRect();
        const draftRect = document.querySelector(draft).getBoundingClientRect();
        const toolsRect = document.querySelector(tools).getBoundingClientRect();
        return {
          stripOverflow: getComputedStyle(stripElement).overflowX,
          stripScroll: stripElement.scrollLeft,
          listOverflow: getComputedStyle(listElement).overflowX,
          listScrolled: listElement.scrollLeft > 0,
          listOverflowing: listElement.scrollWidth > listElement.clientWidth,
          listInsideStrip: listRect.left >= stripRect.left && listRect.right <= stripRect.right + 0.5,
          draftAfterList: draftRect.left >= listRect.right,
          draftVisible: draftRect.left >= stripRect.left && draftRect.right <= stripRect.right + 0.5,
          toolsVisible: toolsRect.left >= stripRect.left && toolsRect.right <= stripRect.right + 0.5,
          draftBeforeTools: draftRect.right <= toolsRect.left,
          dividerWidth: getComputedStyle(right).borderInlineStartWidth,
          dividerPadding: getComputedStyle(right).paddingInlineStart,
        };
      }, strip, list, ".conversation-new-draft-tab", "#tab-tools");
      assert.deepEqual(layout, {
        stripOverflow: "hidden",
        stripScroll: 0,
        listOverflow: "auto",
        listScrolled: true,
        listOverflowing: true,
        listInsideStrip: true,
        draftAfterList: true,
        draftVisible: true,
        toolsVisible: true,
        draftBeforeTools: true,
        dividerWidth: "1px",
        dividerPadding: "8px",
      });
    });

    await check("focus is independent of selection until native Enter or Space activates once", async () => {
      await focus(first);
      await key("ArrowRight");
      await focused(draft + " [role=tab]");
      await shows(active, "Planning roadmap");
      await nativeKey("Enter", "Enter", 13, "\r");
      await shows(active, "Unsent release notes");
      await key("End");
      await nativeKey(" ", "Space", 32, " ");
      await shows(active, "变更");
      assert.equal(await page(() => window.navigationFixture.selected.length), 2);
    });

    await check("protected session tabs and modified or composing keys keep their normal behavior", async () => {
      await focus(first);
      assert.equal(await key("Delete"), false);
      assert.equal(await key("ArrowRight", { ctrlKey: true }), false);
      assert.equal(await key("ArrowRight", { isComposing: true }), false);
      await focused(first);
      await shows(first, "Planning roadmap");
      assert.equal(await page((selector) => document.querySelector(selector).getAttribute("aria-keyshortcuts").includes("Delete"), first), false);
      await shows(active, "变更");
    });

    await check("keyboard close selects the left neighbor of the last active tab and preserves selection on background close", async () => {
      await focus(changes + " [role=tab]");
      assert.equal(await key("Delete"), true);
      await absent(changes);
      await focused(second);
      await shows(active, "Roadmap handoff");
      await focus(draft + " [role=tab]");
      assert.equal(await key("Backspace"), true);
      await absent(draft);
      await focused(second);
      await shows(active, "Roadmap handoff");
    });

    await check("middle-click closes a utility or draft tab without stealing focus from outside the strip", async () => {
      await page(() => window.navigationFixture.resetTabs(false));
      await shows(draft, "Unsent release notes");
      await focus("#outside");
      await page((selector) => document.querySelector(selector).dispatchEvent(
        new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true })), draft + " [role=tab]");
      await absent(draft);
      await focused("#outside");
      await shows(active, "Planning roadmap");
    });

    await check("controlled rename returns focus on Enter or Escape and a later blur still commits exactly once", async () => {
      await focus(second);
      await key("F2");
      await focused(rename);
      await fill(rename, "   Renamed handoff  ");
      assert.equal(await key("Enter", { isComposing: true }), false);
      await focused(rename);
      await key("Enter");
      await focused(second);
      await shows(second, "Renamed handoff");
      await key("F2");
      await focused(rename);
      await fill(rename, "Canceled rename");
      await key("Escape");
      await focused(second);
      await page((id) => window.navigationFixture.setRename(id), ids.second);
      await focused(rename);
      await fill(rename, "Blurred rename");
      await focus("#outside");
      await shows(second, "Blurred rename");
      assert.deepEqual(await page(() => window.navigationFixture.renamed), [
        { id: ids.second, title: "Renamed handoff" },
        { id: ids.second, title: "Blurred rename" },
      ]);
      await focused("#outside");
    });

    await check("losing rename permission discards the edit and preserves keyboard context actions", async () => {
      await focus(second);
      await key("F2");
      await focused(rename);
      await fill(rename, "Permission removed");
      await page(() => window.navigationFixture.setWritable(false));
      await until((selector) => !document.querySelector(selector).getAttribute("aria-keyshortcuts").includes("F2"), second);
      await focused(second);
      await shows(second, "Blurred rename");
      assert.equal(await key("F2"), false);
      await absent(rename);
      assert.equal(await key("F10", { shiftKey: true }), true);
      assert.equal(await key("ContextMenu"), true);
      assert.deepEqual(await page(() => window.navigationFixture.menus), [ids.second, ids.second]);
    });

    await check("closing the last closable tab returns focus to the new draft action", async () => {
      await page(() => window.navigationFixture.resetTabs(true));
      await shows(active, "Unsent release notes");
      await focus(draft + " .conversation-tab-close");
      await click(draft + " .conversation-tab-close");
      await absent(list);
      await focused(".conversation-new-draft-tab");
      await click(".conversation-new-draft-tab");
      await shows(active, "Unsent release notes");
    });

    assert.deepEqual(await page(() => window.navigationFixture.unexpected), []);
    assert.deepEqual(errors, []);
    cdp.detach();
  } finally {
    win.destroy();
  }
}

app.whenReady().then(run).then(
  () => { rmSync(profile, { recursive: true, force: true }); app.exit(0); },
  (error) => { console.error(error); rmSync(profile, { recursive: true, force: true }); app.exit(1); },
);
