const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { app, BrowserWindow } = require("electron");

const profile = mkdtempSync(join(tmpdir(), "agenta-todo-agenda-"));
app.setPath("userData", profile);

function installFixture() {
  const now = new Date();
  const day = (offset, hour = 0) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset, hour).toISOString();
  const todo = (id, title, fields) => ({
    id, title, projectId: "personal", status: "ready", priority: "medium", quadrant: "urgent_important",
    description: "", doneWhen: "", progress: 0, temporaryWorkspace: true,
    tags: [], workspaceIds: [], plan: [], pullRequests: [], createdAt: day(-1), updatedAt: day(-1),
    ...fields,
  });
  const todos = [
    todo("alpha", "发布 ＳＤＫ", { priority: "urgent", tags: ["移动端", "审核", "候选"],
      plan: [{ id: "step", title: "收集签名回执", status: "pending" }], plannedStartAt: day(0) }),
    todo("beta", "Beta", { tags: ["即将删除"], dueAt: day(0) }),
    todo("follow", "Follow-up fixture", { status: "in_progress", dueAt: day(1, 19) }),
    todo("tomorrow", "Midnight deadline", { dueAt: day(1) }),
    todo("paused", "Paused follow-up"),
    todo("completed", "Completed fixture", { projectId: "history", status: "done", dueAt: day(0) }),
    todo("archived", "Historic fixture", { projectId: "history", status: "archived", dueAt: day(1) }),
  ];
  const projects = [
    { id: "personal", name: "个人待办", isDefault: true, archived: false },
    { id: "empty", name: "空项目", archived: false },
    { id: "history", name: "历史项目", archived: true },
  ];
  const routines = ["follow", "paused", "completed", "archived"].map((todoId) => ({
    id: todoId, todoId, enabled: todoId !== "paused", nextRunAt: day(1), timezone: "UTC",
  }));
  const calls = [];
  window.agendaFixture = { calls, deadline: day(1, 19) };
  window.WebSocket = class {
    static CONNECTING = 0;
    static OPEN = 1;
    readyState = 0;

    constructor() {
      queueMicrotask(() => {
        this.readyState = 1;
        this.onopen?.();
      });
    }

    close() { this.readyState = 3; }

    send(message) {
      const { id, method } = JSON.parse(message);
      calls.push(method);
      const emit = (value) => this.onmessage?.({ data: JSON.stringify(value) });
      const reply = (result) => emit({ jsonrpc: "2.0", id, result });
      switch (method) {
        case "app.bootstrap":
          window.agendaFixture.addTodo = (id, title, fields) => {
            const item = todo(id, title, fields);
            todos.push(item);
            emit({ type: "todoUpserted", todo: item });
          };
          window.agendaFixture.removeTag = () => {
            const beta = todos.find((item) => item.id === "beta");
            beta.tags = [];
            emit({ type: "todoUpserted", todo: beta });
          };
          return reply({
            settings: { onboarded: true, theme: "dark", inputCommands: [] },
            appVersion: "test", home: "/fixture", projects, todos, routines,
            groups: [], workspaces: [], agents: [], memberships: [], inbox: [], memories: [],
            runtimes: [], machines: [], sources: [], sessions: [], pendingActions: [],
          });
        case "project.list": return reply(projects);
        default: return reply([]);
      }
    }
  };
}

async function run() {
  app.dock?.hide();
  const { build } = await import("vite");
  const root = resolve(__dirname, "..");
  const outDir = join(profile, "renderer");
  await build({ root, configFile: join(root, "vite.config.ts"), build: { outDir }, logLevel: "error" });
  const preload = join(profile, "fixture.cjs");
  writeFileSync(preload, `(${installFixture})()`);
  const window = new BrowserWindow({ show: false, width: 1200, height: 780,
    webPreferences: { preload, contextIsolation: false, backgroundThrottling: false } });
  window.webContents.session.webRequest.onBeforeRequest(({ url }, respond) => {
    respond({ cancel: /^(https?|wss?):/.test(url) });
  });
  const errors = [];
  window.webContents.on("console-message", ({ level, message }) => {
    if (level === "error") errors.push(message);
  });
  const page = (fn, ...args) => window.webContents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`);
  const settled = () => page(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  const click = async (selector) => {
    await page((selector) => document.querySelector(selector).click(), selector);
    await settled();
  };
  const focus = (selector) => page((selector) => document.querySelector(selector).focus(), selector);
  const press = async (key, options = {}) => {
    await page((key, options) => document.activeElement.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options })), key, options);
    await settled();
  };
  const find = async (value) => {
    await page((value) => {
      const input = document.querySelector(".agenda-list-search input");
      input.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }, value);
    await settled();
  };
  const ids = () => page(() => [...document.querySelectorAll(".list-pane button.todo-row[data-todo-id]")]
    .map((row) => row.dataset.todoId));
  const row = (id) => `.list-pane button[data-todo-id="${id}"]`;
  const selected = () => page(() => document.activeElement.dataset.todoId);
  const choose = async (label, value) => {
    await page((label, value) => {
      const select = document.querySelector(`.todo-filters select[aria-label="${label}"]`);
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    }, label, value);
    await settled();
  };
  const view = (icon) => click(`.side-item:has([data-icon="${icon}"])`);
  const layout = (label) => `.todo-layout-switch button[aria-label="${label}"]`;

  try {
    await window.loadFile(join(outDir, "index.html"), { query: { port: "1" } });
    await page(() => new Promise((resolve, reject) => {
      const ready = () => document.querySelector('.side-item [data-icon="tasks"]');
      if (ready()) return resolve();
      const observer = new MutationObserver(() => {
        if (!ready()) return;
        clearTimeout(timeout);
        observer.disconnect();
        resolve();
      });
      const timeout = setTimeout(() => {
        observer.disconnect();
        reject(new Error("Agenda did not mount"));
      }, 5000);
      observer.observe(document.body, { childList: true, subtree: true });
    }));
    await view("tasks");
    assert.deepEqual(await ids(), ["alpha", "beta", "tomorrow", "paused", "follow", "completed"]);
    await click(".todo-today");
    const clippedFilters = await page(() => {
      const group = document.querySelector(".todo-filters");
      const bounds = group.getBoundingClientRect();
      return [...group.querySelectorAll(":scope > :is(select, button)")].filter((control) => {
        const rect = control.getBoundingClientRect();
        return rect.left < bounds.left - 1 || rect.right > bounds.right + 1;
      }).map((control) => control.getAttribute("aria-label"));
    });
    assert.deepEqual(clippedFilters, [], "Every filter, sort and reset control is visible in the list pane");
    await click(".todo-filter-clear");
    assert.equal(await page(() => document.activeElement.matches('.todo-filters select[aria-label="阶段"]')), true);
    await find("发布、sdk；移动端");
    assert.deepEqual(await ids(), ["alpha"], "PLAN-01");
    await find("发布 签名回执");
    assert.deepEqual(await ids(), ["alpha"], "PLAN-02");

    await page(() => document.activeElement.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })));
    await press("Escape");
    assert.equal(await page(() => document.activeElement.value), "发布 签名回执", "PLAN-03");
    await page(() => document.activeElement.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })));
    await press("ArrowDown");
    assert.equal(await selected(), "alpha", "PLAN-04");
    await press("ArrowUp");
    assert.equal(await page(() => document.activeElement.matches(".agenda-list-search input")), true);
    await press("Escape");
    assert.equal(await page(() => document.activeElement.value), "", "PLAN-03");
    await find("Beta");
    await click(".agenda-list-search .search-clear");
    assert.equal(await page(() => document.activeElement.matches(".agenda-list-search input")), true);

    await focus(layout("列表"));
    await press("End");
    assert.equal(await page(() => document.activeElement.getAttribute("aria-label")), "看板", "PLAN-07");
    assert.equal(await page(() => document.activeElement.getAttribute("aria-pressed")), "true", "PLAN-07");
    await focus(row("alpha"));
    await press("ArrowDown");
    assert.equal(await selected(), "beta", "PLAN-05");
    await press("End");
    assert.equal(await selected(), "paused", "PLAN-05");
    await press("ArrowRight");
    assert.equal(await selected(), "follow", "PLAN-06");
    await press("ArrowLeft");
    assert.equal(await selected(), "alpha", "PLAN-06");
    window.setContentSize(500, 780);
    await settled();
    await press("ArrowRight");
    await press("ArrowRight");
    assert.equal(await selected(), "completed", "PLAN-06 narrow window");
    const bounds = await page(() => {
      const pane = document.querySelector(".agenda-board-scroll").getBoundingClientRect();
      const card = document.activeElement.getBoundingClientRect();
      return { left: card.left - pane.left, right: pane.right - card.right };
    });
    assert(bounds.left >= -1 && bounds.right >= -1, `PLAN-06 narrow window scrolls to the focused lane: ${JSON.stringify(bounds)}`);
    window.setContentSize(1200, 780);
    await settled();
    assert.equal(await page(() => document.querySelector('[data-todo-id="alpha"] .chip[title*="候选"]').textContent.trim()),
      "+2", "PLAN-13");
    await focus(".board-edit select");
    await press("ArrowDown");
    assert.equal(await page(() => document.activeElement.matches(".board-edit select")), true);

    await choose("标签", "即将删除");
    assert.deepEqual(await ids(), ["beta"]);
    assert.equal(await page(() => document.querySelector(".todo-filter-results").textContent), "个人 Todo：1 条", "PLAN-09");
    await page(() => window.agendaFixture.removeTag());
    await settled();
    assert.deepEqual(await ids(), []);
    assert.equal(await page(() => document.querySelector('.todo-filters select[aria-label="标签"]').value),
      "即将删除", "PLAN-08");
    assert.equal(await page(() => document.querySelector(".todo-filter-results").textContent), "个人 Todo：0 条", "PLAN-09");
    await choose("标签", "");
    assert.equal((await ids()).length, 6);

    await click('.side-item[title="今日"]');
    assert.deepEqual(await ids(), ["beta", "alpha"]);
    assert.equal(await page(() => document.querySelector('[data-todo-id="alpha"]').parentElement
      .querySelector(".list-group-title").textContent), "错过计划开始 · 1", "PLAN-10");
    await click('.side-item[title="接下来"]');
    assert.deepEqual(await ids(), ["follow", "tomorrow"]);
    assert.equal(await page(() => {
      const deadline = new Date(window.agendaFixture.deadline).toLocaleString("zh-CN", { dateStyle: "medium", timeStyle: "short" });
      const meta = document.querySelector('[data-todo-id="follow"] .todo-meta').innerText;
      return meta.includes("下次跟进") && meta.includes(`截止 ${deadline}`);
    }), true, "PLAN-11");

    await click(".side-archived-projects summary");
    await click(".side-archived-projects .side-item");
    assert.deepEqual(await ids(), ["completed", "archived"], "PLAN-12 board");
    await click(layout("列表"));
    assert.deepEqual(await ids(), ["completed", "archived"], "PLAN-12 list");
    await choose("阶段", "archived");
    assert.deepEqual(await ids(), ["archived"], "PLAN-14");

    await view("tasks");
    await find("、；，。");
    assert.equal((await ids()).length, 6);
    await click('.side-item[title="已归档 Todo"]');
    assert.deepEqual(await ids(), ["archived"]);
    await find("does not exist");
    assert.equal(await page(() => document.querySelector(".list-scroll .empty-state").innerText.includes("没有匹配的 Todo")), true);
    await click('.side-item[aria-label="空项目"]');
    await find("、；，。");
    assert.equal(await page(() => document.querySelector(".list-scroll .empty-state").innerText.includes("还没有 Todo")),
      true, "PLAN-15");
    await view("tasks");
    await page(() => {
      const { addTodo } = window.agendaFixture;
      addTodo("wait", "First validate the build", { prerequisiteIds: ["alpha"] });
      addTodo("block", "Blocked request", { status: "blocked", needsMeReason: "Missing signing key" });
      addTodo("long", "超长标题".repeat(96), { status: "needs_me", priority: "high",
        tags: ["A".repeat(100), "B".repeat(80), "C"], needsMeReason: "等待回答：22c7bc09-8650-48ff-a7cb-e15985dc41c5" });
    });
    await settled();
    window.setContentSize(420, 720);
    await settled();
    for (const label of ["列表", "四象限", "看板"]) {
      await click(layout(label));
      const item = (id, child) => page((id, child) =>
        document.querySelector(`button[data-todo-id="${id}"] ${child}`)?.innerText, id, child);
      assert.equal(await item("wait", ".todo-item-next"), "等待前置 Todo 完成：发布 ＳＤＫ");
      assert.equal(await item("block", ".todo-item-next"), "Missing signing key");
      assert.equal(await item("long", ".todo-item-next"), "等待回答");
      assert.equal(await page(() => [...document.querySelectorAll(".todo-row.todo-item")].every((row) =>
        row.scrollWidth <= row.clientWidth + 1 && row.querySelector(".todo-title").getBoundingClientRect().height <=
          parseFloat(getComputedStyle(row.querySelector(".todo-title")).lineHeight) * 2 + 1)), true, label);
      if (label === "四象限") assert.equal(await item("block", ".todo-item-stage"), "阻塞");
    }
    await click('.side-item:has([data-icon="attention"])');
    assert.deepEqual(await ids(), ["long", "block"], "ordinary prerequisite waits stay out of Needs Me");
    assert.equal(await page(() => window.agendaFixture.calls.some((method) => /^(todo|session)\.(update|create|send)/.test(method))), false);
    assert.deepEqual(errors, []);
    console.log("PASS: Todo agenda search, keyboard, filters, dates, archive and tags");
  } finally {
    window.destroy();
  }
}

app.whenReady().then(run).then(() => exit(0), (error) => {
  console.error(error);
  exit(1);
});

function exit(code) {
  rmSync(profile, { recursive: true, force: true });
  app.exit(code);
}
