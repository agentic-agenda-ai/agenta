const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { app, BrowserWindow } = require("electron");

const profile = mkdtempSync(join(tmpdir(), "agenta-inbox-test-"));
app.setPath("userData", profile);

function installFixture(inbox, rejectRefresh) {
  const snapshot = {
    settings: { onboarded: true, theme: "dark", inputCommands: [] },
    agents: [], groups: [], memberships: [], workspaces: [], todos: [], sessions: [],
    inbox, routines: [], memories: [], pendingActions: [], runtimes: [], machines: [],
    sources: [], router: null, appVersion: "test", home: "/fixture",
  };
  const requests = [];
  const pending = [];
  const fixture = { requests, pending, defer: null, snapshot };
  window.inboxFixture = fixture;

  // AppProvider and RpcClient still run normally. This socket has no network transport.
  window.WebSocket = class {
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = 0;

    constructor() {
      queueMicrotask(() => {
        this.readyState = 1;
        this.onopen?.();
      });
    }

    emit(value) {
      this.onmessage?.({ data: JSON.stringify(value) });
    }

    close() {
      this.readyState = 3;
    }

    send(raw) {
      const { id, method, params } = JSON.parse(raw);
      requests.push({ method, params });
      const respond = (result) => this.emit({ jsonrpc: "2.0", id, result });
      const fail = (message) => this.emit({ jsonrpc: "2.0", id, error: { code: -32603, message } });
      if (method === "app.bootstrap") {
        if (rejectRefresh && requests.filter((request) => request.method === method).length > 1) {
          fail("Bootstrap unavailable");
        } else {
          respond(snapshot);
        }
        return;
      }
      if (method !== "inbox.act") {
        fail("Unexpected fixture request " + method);
        return;
      }
      const finish = (error) => {
        if (error) return fail(error);
        const item = snapshot.inbox.find((entry) => entry.id === params.id);
        switch (params.action) {
          case "read": item.status = "read"; break;
          case "unread": item.status = "unread"; break;
          case "archive": {
            item.archived = true;
            if (item.status === "snoozed") item.status = "read";
            item.snoozeUntil = null;
            break;
          }
          case "restore": item.archived = false; break;
          case "snooze": item.status = "snoozed"; item.snoozeUntil = params.snoozeUntil; break;
          case "unsnooze": item.status = "unread"; item.snoozeUntil = null; break;
          case "reply": item.status = "replied"; break;
          case "todo": {
            item.status = "converted";
            item.todoId = "todo-for-" + item.id;
            const todo = {
              id: item.todoId, title: item.title, description: item.body, doneWhen: "",
              status: "ready", priority: "medium", quadrant: "not_urgent_important",
              source: item.source, workspaceIds: [], tags: [], pullRequests: [], plan: [],
              progress: 0, createdAt: item.receivedAt, updatedAt: item.receivedAt,
            };
            snapshot.todos = [todo];
            this.emit({ type: "todoUpserted", todo });
            break;
          }
          default: return fail("Unexpected fixture action " + params.action);
        }
        this.emit({ type: "inboxUpserted", item });
        respond(item);
      };
      if (fixture.defer === params.action) pending.push(finish);
      else queueMicrotask(finish);
    }
  };
}

const row = (id) => `[data-message-id="${id}"]`;
const action = (id, name) =>
  `.inbox-item:has(${row(id)}) button:is([data-inbox-action="${name}"], :has([data-action="${name}"]))`;
const activeFilter = '.inbox-filters button[aria-pressed="true"]';
const dialog = '[role="dialog"]';
const search = '.inbox-search input';
const undo = '.inbox-undo button';
const date = (offset = 0) => new Date(Date.now() + offset).toISOString();
const item = (id, status = "unread", offset = 0, extra = {}) => ({
  id, status, title: "Message " + id, body: "Notes for " + id,
  receivedAt: date(offset), sender: null, archived: false, todoId: null, suggestion: null,
  source: { kind: "manual", label: "Manual", externalId: null, detail: null, url: null },
  ...extra,
});
const lark = (id) => item(id, "read", 0, {
  source: { kind: "lark", label: "Fixture only" },
  suggestion: { replyDraft: "Suggested reply", reason: "Fixture" },
});

async function run() {
  app.dock?.hide();
  const { build } = await import("vite");
  const buildDir = join(profile, "web");
  await build({
    root: resolve(__dirname, ".."),
    build: { outDir: buildDir },
    logLevel: "error",
  });
  const preload = join(profile, "preload.cjs");
  writeFileSync(preload, `
    const options = new URLSearchParams(location.search).get("inboxFixture");
    if (options) (${installFixture})(...JSON.parse(options));
  `);
  const window = new BrowserWindow({
    show: false, width: 1180, height: 760, useContentSize: true,
    webPreferences: { preload, contextIsolation: false, backgroundThrottling: false },
  });
  window.webContents.session.webRequest.onBeforeRequest((request, respond) => {
    respond({ cancel: /^wss?:/.test(request.url) });
  });
  window.webContents.on("console-message", ({ level, message }) => {
    if (level === "error") console.error("Renderer:", message);
  });
  try {
    const cdp = window.webContents.debugger;
    cdp.attach("1.3");
    const page = (fn, ...args) => window.webContents.executeJavaScript(
      `(${fn})(...${JSON.stringify(args)})`,
    );
    const matches = (selector) => page((s) => !!document.querySelector(s), selector);
    const focusIs = (selector) => page((s) => document.activeElement?.matches(s), selector);
    const text = (selector) => page((s) => document.querySelector(s)?.textContent.trim(), selector);
    const until = async (check, reason) => {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (await check()) return;
        await delay(20);
      }
      assert.fail(reason);
    };
    const click = (selector) => page((s) => {
      const button = document.querySelector(s);
      if (!button) throw new Error("Missing control " + s);
      button.focus();
      button.click();
    }, selector);
    const clickText = (selector, label) => page((s, l) => {
      const button = Array.from(document.querySelectorAll(s)).find((node) => node.textContent.trim() === l);
      if (!button) throw new Error("Missing control " + l);
      button.focus();
      button.click();
    }, selector, label);
    const filter = (label) => page((l) => {
      const button = Array.from(document.querySelectorAll(".inbox-filters button"))
        .find((node) => node.firstChild?.textContent === l);
      if (!button) throw new Error("Missing filter " + l);
      button.focus();
      button.click();
    }, label);
    const fill = (selector, value) => page((s, v) => {
      const field = document.querySelector(s);
      const nativeSetter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value").set;
      nativeSetter.call(field, v);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    }, selector, value);
    const key = async (key, modifiers = 0) => {
      const letter = /^[a-z]$/.test(key);
      const keyCode = letter ? key.toUpperCase().charCodeAt(0)
        : { Tab: 9, Enter: 13, Escape: 27, End: 35, Home: 36, ArrowUp: 38, ArrowDown: 40 }[key];
      const params = { key, code: letter ? "Key" + key.toUpperCase() : key, windowsVirtualKeyCode: keyCode, modifiers };
      const input = key === "Enter" ? "\r" : letter && modifiers === 0 ? key : "";
      await cdp.sendCommand("Input.dispatchKeyEvent", input
        ? { ...params, type: "keyDown", text: input, unmodifiedText: input }
        : { ...params, type: "rawKeyDown" });
      await cdp.sendCommand("Input.dispatchKeyEvent", { ...params, type: "keyUp" });
    };
    const load = async (items, rejectRefresh = false) => {
      await window.loadFile(join(buildDir, "index.html"), {
        query: { inboxFixture: JSON.stringify([items, rejectRefresh]) },
      });
      await until(() => matches('.sidebar button[title="收件箱"]'), "Inbox navigation is available")
        .catch(async (error) => {
          const state = await page(() => ({
            text: document.body.innerText.slice(0, 200),
            requests: window.inboxFixture?.requests.map(({ method }) => method),
          }));
          throw new Error(`${error.message} ${JSON.stringify(state)}`);
        });
      await click('.sidebar button[title="收件箱"]');
      await until(() => matches(".inbox-list"), "Inbox list is available");
    };
    const requests = (name) => page((actionName) => window.inboxFixture.requests
      .filter(({ params }) => params.action === actionName).map(({ params }) => params), name);
    const defer = (name) => page((actionName) => { window.inboxFixture.defer = actionName; }, name);
    const finish = (error = null) => page((message) => window.inboxFixture.pending.shift()(message), error);

    const scenarios = [
      ["keyboard archive and undo across the message list", async () => {
        await load([item("first", "read"), item("second", "read", -1000), item("third", "read", -2000)]);
        await page((s) => document.querySelector(s).focus(), row("first"));
        await key("ArrowDown");
        assert.ok(await focusIs(row("second")), "Down selects the second message");
        await key("e");
        await until(() => focusIs(row("third")), "E archives the focused message and advances to the next one");
        assert.ok(!(await matches(row("second"))));
        await key("z");
        await until(() => matches(row("second")), "Z restores the archived message in place");
        assert.ok(await focusIs(row("third")), "Undo keeps the current row focused");
        assert.equal((await requests("restore"))[0].id, "second");
        assert.ok(!(await matches(undo)));
        await key("e");
        await until(() => focusIs(row("second")), "Archiving the last row falls back to the previous row");
      }],
      ["Z undoes an archive made with the existing button", async () => {
        await load([item("first", "read"), item("second", "read", -1000)]);
        await click(action("first", "archive"));
        await until(() => focusIs(row("second")), "Archive advances to the remaining row");
        await key("z");
        await until(() => matches(row("first")), "Z restores a message archived by button");
      }],
      ["detail archive and undo in an empty list", async () => {
        await load([item("only", "replied")]);
        await click(row("only"));
        await until(() => matches(".inbox-detail"), "The message opens");
        await page(() => document.querySelector(".inbox-detail").focus());
        await key("e");
        await until(() => focusIs(undo), "E returns to the empty list and focuses Undo");
        assert.equal(await text(undo), "撤销归档");
        assert.equal(await text(".empty-state h3"), "没有未归档的消息");
        await click(undo);
        await until(() => focusIs(row("only")), "Clicking Undo restores focus to the message");
        assert.equal(await text(".inbox-outcome"), "已回复");
        await key("e");
        await until(() => focusIs(undo), "Undo can be used by keyboard in the empty list");
        await key("z");
        await until(() => focusIs(row("only")), "Z restores the only message and focuses it");
      }],
      ["search, modifiers, IME and dialogs protect the shortcuts", async () => {
        await load([item("first", "read"), lark("second")]);
        await click(action("first", "archive"));
        await until(() => focusIs(row("second")), "The second row remains");
        for (const modifier of [1, 2, 4, 8]) {
          await key("e", modifier);
          await key("z", modifier);
        }
        await page(() => {
          for (const key of ["e", "z"]) {
            document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, isComposing: true }));
          }
        });
        assert.ok(await focusIs(row("second")));
        await page((s) => document.querySelector(s).focus(), search);
        await key("e");
        await key("z");
        assert.equal(await page((s) => document.querySelector(s).value, search), "ez");
        assert.ok(await focusIs(search));
        await key("Tab");
        assert.ok(await focusIs(".inbox-search .search-clear"));
        await key("z");
        await fill(search, "");
        await click(action("second", "reply"));
        const textarea = `${dialog} textarea`;
        await until(() => focusIs(textarea), "Reply focuses the input");
        await page((s) => {
          const input = document.querySelector(s);
          input.setSelectionRange(input.value.length, input.value.length);
        }, textarea);
        await key("e");
        await key("z");
        assert.equal(await page((s) => document.querySelector(s).value, textarea), "Suggested replyez");
        await key("Tab");
        assert.ok(await focusIs(`${dialog} button`));
        await key("e");
        await key("z");
        assert.equal((await requests("archive")).length, 1);
        assert.equal((await requests("restore")).length, 0);
        await key("Escape");
        await key("z");
        await until(() => matches(row("first")), "Leaving the dialog re-enables Z");
      }],
      ["failed archive and undo retain focus and can be retried", async () => {
        await load([item("first", "read"), item("second", "read", -1000)]);
        await click(action("first", "archive"));
        await until(() => focusIs(row("second")), "First archive succeeds");
        await defer("archive");
        await key("e");
        await key("e");
        assert.equal((await requests("archive")).length, 2, "Pending archive cannot submit again");
        await finish("Fixture archive failed");
        assert.ok(await focusIs(row("second")));
        assert.ok(await matches(row("second")));
        assert.match(await text(".inbox-undo"), /Message first/);
        await defer("restore");
        await click(undo);
        await key("z");
        assert.equal((await requests("restore")).length, 1, "Pending undo cannot submit again");
        await finish("Fixture restore failed");
        assert.ok(await focusIs(undo));
        assert.ok(!(await matches(row("first"))));
        await key("z");
        await finish();
        await until(() => focusIs(row("first")), "Undo retry restores the message and its focus");
      }],
      ["undo tracks only the latest ordinary archive", async () => {
        await load([
          item("first", "read"), item("second", "read", -1000),
          item("later", "snoozed", -2000, { snoozeUntil: date(3600_000) }),
        ]);
        await filter("稍后");
        await click(action("later", "archive"));
        await until(() => focusIs(activeFilter), "Archiving a reminder returns focus to its filter");
        assert.ok(!(await matches(undo)));
        await filter("归档");
        await click(action("later", "restore"));
        await until(() => focusIs(activeFilter), "Manual restore remains available");
        await filter("消息列表");
        assert.equal(await text(`.inbox-item:has(${row("later")}) .inbox-outcome`), "已读");
        // Re-snooze the restored message so we can also test preserving a previous undo.
        await click(action("later", "snooze"));
        await clickText(`${dialog} button`, "设置提醒");
        await until(() => text(`.inbox-item:has(${row("later")}) .inbox-outcome`).then((value) => value === "稍后至"),
          "The restored message can be snoozed again");
        await click(action("first", "archive"));
        await until(() => focusIs(row("second")), "Archiving the first row advances");
        await key("e");
        await until(() => focusIs(row("later")), "Archiving the second row advances");
        await key("e");
        await until(() => focusIs(undo), "A reminder archive preserves the previous Undo button");
        assert.match(await text(".inbox-undo"), /Message second/);
        await key("z");
        await until(() => focusIs(row("second")), "Undo restores the latest ordinary archive only");
        assert.ok(!(await matches(row("later"))));
        assert.ok(!(await matches(row("first"))));
        assert.ok(!(await matches(undo)));
      }],
      ["keyboard selection and Back", async () => {
        await load([item("first"), item("second", "read", -1000), item("third", "read", -2000)]);
        await page((s) => document.querySelector(s).focus(), row("first"));
        await key("ArrowDown");
        assert.ok(await focusIs(row("second")), "Down moves to the next message");
        await key("End");
        assert.ok(await focusIs(row("third")), "End moves to the last message");
        await key("Tab");
        assert.ok(await focusIs(action("third", "unread")), "Tab reaches the focused row's actions");
        await key("Tab", 8);
        assert.ok(await focusIs(row("third")), "Shift+Tab returns to the message");
        await key("Enter");
        await until(() => matches(".inbox-detail"), "Enter opens the focused message");
        assert.equal(await text(".inbox-detail h1"), "Message third");
        await key("Escape");
        await until(() => focusIs(row("third")), "Escape restores the message row");
        await key("Home");
        assert.ok(await focusIs(row("first")), "Home moves to the first message");
      }],
      ["read status, pending count and action focus", async () => {
        await load([item("first"), item("second", "read", -1000)]);
        await filter("待处理");
        await click(action("first", "read"));
        await until(() => matches(action("first", "unread")), "Mark as unread replaces Mark as read");
        assert.match(await text(activeFilter), /2$/);
        assert.equal(await text(`.inbox-item:has(${row("first")}) .inbox-outcome`), "已读");
        assert.ok(await focusIs(action("first", "unread")), "Focus follows the replacement action");
        await click(action("first", "archive"));
        await until(() => focusIs(row("second")), "Moving out of the filter focuses the next row");
        await click(action("second", "archive"));
        await until(() => focusIs(undo), "Removing the final row focuses Undo");
        assert.equal(await text(".empty-state h3"), "没有待处理的消息");
      }],
      ["automatic mark-read failure can be retried from details", async () => {
        await load([item("new")]);
        await filter("待处理");
        await defer("read");
        await click(row("new"));
        await until(async () => (await requests("read")).length === 1, "Opening an unread message requests mark read");
        await finish("Fixture read failed");
        assert.match(await text(".inbox-detail-meta"), /待处理.*未读/);
        await click('.inbox-detail-toolbar [data-inbox-action="read"]');
        await until(async () => (await requests("read")).length === 2, "The detail action retries mark read");
        await finish();
        await until(() => focusIs('.inbox-detail-toolbar [data-inbox-action="unread"]'), "Focus follows the read action");
        assert.match(await text(".inbox-detail-meta"), /待处理.*已读/);
        await click(".inbox-detail-toolbar > .inbox-back");
        await until(() => focusIs(row("new")), "The read message is still in To review");
        assert.match(await text(activeFilter), /1$/);
      }],
      ["snooze order and return to review", async () => {
        const hour = 3600_000;
        await load([
          item("later", "snoozed", 0, { snoozeUntil: date(2 * hour) }),
          item("soon", "snoozed", -1000, { snoozeUntil: date(hour) }),
        ]);
        await filter("稍后");
        assert.equal(await page(() => document.querySelector("[data-message-id]").dataset.messageId), "soon");
        await click(action("soon", "unsnooze"));
        await until(() => focusIs(row("later")), "Clearing snooze advances to the next message");
        await filter("待处理");
        assert.ok(await matches(row("soon") + "[aria-label*=未读]"));
        assert.equal((await requests("unsnooze")).length, 1);
      }],
      ["Todo navigation from the processed row without bootstrap", async () => {
        await load([item("convert", "read")], true);
        await filter("待处理");
        await click(action("convert", "todo"));
        await until(async () => (await requests("todo")).length === 1, "Converting submits once");
        await filter("已处理");
        await until(() => matches(action("convert", "openTodo")), "Processed message can open the linked Todo");
        assert.equal(await page(() => window.inboxFixture.requests.filter(({ method }) => method === "app.bootstrap").length), 1);
        await click(action("convert", "openTodo"));
        await until(() => matches('.sidebar button[title="全部 Todo"][aria-current="page"]'), "View Todo navigates to Todos");
        assert.match(await text(".todo-row.selected"), /Message convert/);
      }],
      ["empty archive-only view and filtered search recovery", async () => {
        await load([item("archived", "read", 0, { archived: true })]);
        assert.equal(await text(".empty-state h3"), "没有未归档的消息");
        await clickText(".empty-state button", "查看归档");
        await until(() => focusIs(activeFilter), "The recovery action sets and focuses Archive");
        await fill(search, "no such title");
        await until(() => matches(".empty-state button"), "Search empty state has a clear action");
        assert.match(await text(activeFilter), /0$/);
        await clickText(".empty-state button", "清除搜索");
        await until(() => focusIs(search), "Clear search restores the field");
        assert.ok(await matches(row("archived")));
      }],
      ["reply draft, modal focus, failure and duplicate submission", async () => {
        await load([lark("reply"), lark("other")]);
        await click(action("reply", "reply"));
        const textarea = `${dialog} textarea`;
        const submit = `${dialog} button[type="submit"]`;
        await until(() => focusIs(textarea), "Reply focuses the labelled editor");
        await fill(textarea, "   ");
        assert.equal(await page((s) => document.querySelector(s).disabled, submit), true);
        await fill(textarea, "Kept draft");
        await key("Escape");
        await until(() => focusIs(action("reply", "reply")), "Closing reply returns to its action");
        await click(action("other", "reply"));
        assert.equal(await page((s) => document.querySelector(s).value, textarea), "Suggested reply");
        await key("Escape");
        await click(action("reply", "reply"));
        assert.equal(await page((s) => document.querySelector(s).value, textarea), "Kept draft");
        for (let tab = 0; tab < 12; tab += 1) {
          await key("Tab");
          assert.ok(await focusIs(`${dialog} :focus`), "Tab remains inside reply");
        }
        await defer("reply");
        await page((s) => {
          const button = document.querySelector(s);
          button.focus();
          button.click();
          button.click();
        }, submit);
        await until(async () => (await requests("reply")).length > 0, "Reply RPC was issued");
        await key("Escape");
        assert.ok(await matches(dialog), "Pending reply cannot be dismissed");
        assert.equal((await requests("reply")).length, 1);
        assert.equal(await page((s) => document.querySelector(s).readOnly, textarea), true);
        await finish("Fixture send failed");
        await until(() => matches(`${dialog} [role="alert"]`), "Request error remains next to the draft");
        assert.equal(await text(`${dialog} [role="alert"]`), "Fixture send failed");
        assert.equal(await page((s) => document.querySelector(s).value, textarea), "Kept draft");
        await click(submit);
        await until(async () => (await requests("reply")).length === 2, "Retry sends the saved draft");
        assert.equal((await requests("reply"))[1].reply, "Kept draft");
        await finish();
        await until(() => focusIs(row("reply")), "Successful reply returns to the processed message");
      }],
      ["snooze failure preserves the chosen time", async () => {
        await load([item("snooze", "read")]);
        await filter("待处理");
        await click(action("snooze", "snooze"));
        const input = `${dialog} input[type=datetime-local]`;
        const submit = `${dialog} button[type="submit"]`;
        await until(() => focusIs(input), "Snooze focuses the date field");
        const chosen = await page((s) => document.querySelector(s).value, input);
        await defer("snooze");
        await click(submit);
        await until(async () => (await requests("snooze")).length === 1, "Snooze RPC was issued");
        await finish("Fixture save failed");
        await until(() => matches(`${dialog} [role="alert"]`), "Snooze displays a persistent request error");
        assert.equal(await page((s) => document.querySelector(s).value, input), chosen);
        await click(submit);
        await until(async () => (await requests("snooze")).length === 2, "Retry sends the chosen time");
        await finish();
        await until(() => focusIs(activeFilter), "After moving the last message, focus returns to its filter");
      }],
    ];

    const failures = [];
    for (const [name, scenario] of scenarios) {
      try {
        await scenario();
        console.log("PASS", name);
      } catch (error) {
        console.error("FAIL", name, error.message);
        failures.push(name);
      }
    }
    assert.deepEqual(failures, []);
  } finally {
    window.destroy();
  }
}

app.whenReady().then(run).then(
  () => { rmSync(profile, { recursive: true, force: true }); app.exit(0); },
  (error) => { console.error(error); rmSync(profile, { recursive: true, force: true }); app.exit(1); },
);
