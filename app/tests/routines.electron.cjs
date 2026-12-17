const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { app, BrowserWindow } = require("electron");
const { fillMarkdown } = require("./markdownField.cjs");

const profile = mkdtempSync(join(tmpdir(), "agenta-routines-"));
app.setPath("userData", profile);
app.on("window-all-closed", () => {});

function installFixture() {
  const at = "2026-12-04T08:00:00Z";
  const agents = [
    { id: "assistant", name: "助手", title: "总管 · 默认助手", color: "#0a84ff", runtime: "fake", model: "fake-smart" },
    { id: "runner", name: "巡检员", title: "成员", color: "#30d158", runtime: "fake", model: "fake-smart" },
  ];
  const groups = [
    { id: "default-group", name: "默认组", emoji: "⚡", leadAgentId: "assistant", allowedWorkspaceIds: [] },
    { id: "restricted", name: "受限组", emoji: "🔒", leadAgentId: "runner", allowedWorkspaceIds: ["other"] },
  ];
  const workspaces = [
    { id: "work", name: "工作目录", path: "/fixture/work", kind: "directory" },
    { id: "other", name: "其他目录", path: "/fixture/other", kind: "directory", defaultGroupId: "default-group" },
  ];
  const projects = [
    { id: "personal-todos", name: "个人待办", isDefault: true, archived: false },
    { id: "work-project", name: "工作项目", workspaceId: "work", defaultAgentId: "runner", archived: false },
    { id: "archived-project", name: "旧项目", workspaceId: "work", archived: true },
  ];
  const routines = [
    {
      id: "missing-agent", title: "失效 Agent 例行", prompt: "检查 Agent 配置",
      firstRunAt: "2027-01-04T01:00:00Z", timezone: "Asia/Shanghai", cadence: "daily",
      todoId: null, groupId: null, agentId: "removed-agent", projectId: null, workspaceId: null,
      enabled: true, nextRunAt: "2027-01-04T01:00:00Z", lastRunAt: null, lastTodoId: null, lastError: null,
    },
    {
      id: "missing-workspace", title: "失效目录例行", prompt: "检查目录配置",
      firstRunAt: "2027-01-04T02:00:00Z", timezone: "Asia/Shanghai", cadence: "daily",
      todoId: null, groupId: null, agentId: null, projectId: null, workspaceId: "removed-workspace",
      enabled: true, nextRunAt: "2027-01-04T02:00:00Z", lastRunAt: null, lastTodoId: null, lastError: null,
    },
    {
      id: "followup-markdown", title: "Markdown 跟进", prompt: "复查 **构建结果**\n\n- 确认失败项",
      firstRunAt: "2027-01-05T01:00:00Z", timezone: "Asia/Shanghai", cadence: "once",
      todoId: "todo-followup", groupId: null, agentId: null, projectId: null, workspaceId: null,
      enabled: false, nextRunAt: null, lastRunAt: null, lastTodoId: null, lastError: "执行失败",
    },
  ];
  const todos = [
    { id: "todo-followup", title: "跟进任务", description: "", doneWhen: "", status: "open", version: 1,
      createdAt: at, updatedAt: at },
  ];
  const snapshot = {
    settings: {
      onboarded: true, theme: "dark", weeklyReview: true,
      defaultAgentId: "assistant", defaultGroupId: "default-group",
    },
    agents, groups, workspaces, projects,
    todos, memberships: [], sessions: [], inbox: [], routines, memories: [],
    pendingActions: [], runtimes: [], machines: [], sources: [],
    appVersion: "test", home: "/fixture",
  };
  const fixture = { calls: [], snapshot };
  window.routinesFixture = fixture;
  window.WebSocket = class {
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = 0;

    constructor() {
      queueMicrotask(() => { this.readyState = 1; this.onopen?.(); });
    }

    close() { this.readyState = 3; }

    send(message) {
      const { id, method, params } = JSON.parse(message);
      const emit = (value) => this.onmessage?.({ data: JSON.stringify(value) });
      const reply = (result) => emit({ jsonrpc: "2.0", id, result });
      fixture.calls.push({ method, params });
      switch (method) {
        case "app.bootstrap": return reply(snapshot);
        case "routine.save": {
          const routine = {
            id: params.id ?? `routine-${snapshot.routines.length + 1}`,
            title: params.title, prompt: params.prompt, firstRunAt: params.firstRunAt,
            timezone: params.timezone, cadence: params.cadence,
            todoId: params.todoId ?? null, groupId: params.groupId ?? null,
            agentId: params.agentId ?? null, projectId: params.projectId ?? null,
            workspaceId: params.workspaceId ?? null, enabled: true, nextRunAt: params.firstRunAt,
            lastRunAt: null, lastTodoId: null, lastError: null,
          };
          snapshot.routines = [...snapshot.routines.filter((entry) => entry.id !== routine.id), routine];
          reply(routine);
          emit({ type: "routineUpserted", routine });
          return;
        }
        case "routine.list": return reply(snapshot.routines);
        default: return reply([]);
      }
    }
  };
}

async function run() {
  app.dock?.hide();
  const { createServer } = await import("vite");
  const vite = await createServer({ root: resolve(__dirname, ".."), logLevel: "error",
    server: { host: "127.0.0.1", port: 0, hmr: false, ws: false, watch: null } });
  let win;
  try {
    await vite.listen();
    const url = vite.resolvedUrls.local[0];
    const preload = join(profile, "fixture.cjs");
    writeFileSync(preload, `(${installFixture})()`);
    win = new BrowserWindow({ show: false, width: 1280, height: 850,
      webPreferences: { preload, contextIsolation: false, backgroundThrottling: false } });
    win.webContents.session.webRequest.onBeforeRequest(({ url: requestUrl }, respond) => {
      respond({ cancel: /^(https?|wss?):/.test(requestUrl) && !requestUrl.startsWith(url) });
    });
    await win.loadURL(url);

    const page = (fn, ...args) => win.webContents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`);
    const find = async (selector, label, click = false) => {
      for (let attempt = 0; attempt < 250; attempt += 1) {
        if (await page((selector, label, click) => {
          const element = [...document.querySelectorAll(selector)].find((node) =>
            node.getClientRects().length && (!label || node.textContent.trim().includes(label)));
          if (!element) return false;
          if (click) element.click();
          return true;
        }, selector, label ?? null, click)) return;
        await delay(20);
      }
      assert.fail(`Missing ${selector} ${label ?? ""}\n${await page(() => document.body.innerText)}`);
    };
    const click = (selector, label) => find(selector, label, true);
    const bodyText = () => page(() => document.body.innerText);
    const control = (label) => page((label) => {
      const field = [...document.querySelectorAll(".routine-form .field-label")]
        .find((node) => node.textContent.trim() === label);
      if (!field) return null;
      const element = field.htmlFor ? document.getElementById(field.htmlFor) : null;
      if (!element) return null;
      return {
        tag: element.tagName,
        value: element.hasAttribute("data-markdown-value") ? element.getAttribute("data-markdown-value") : element.value,
      };
    }, label);
    const fill = async (label, value) => {
      const selector = await page((label, value) => {
        const field = [...document.querySelectorAll(".routine-form .field-label")]
          .find((node) => node.textContent.trim() === label);
        const element = field?.htmlFor ? document.getElementById(field.htmlFor) : null;
        if (!element) throw new Error(`Missing field ${label}`);
        if (element.hasAttribute("data-markdown-value")) return `[id="${element.id}"]`;
        const proto = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, "value").set.call(element, value);
        element.dispatchEvent(new Event("input", { bubbles: true }));
        return null;
      }, label, value);
      if (selector) await page(fillMarkdown, selector, value);
    };
    const select = async (label, value) => {
      await page((label, value) => {
        const field = [...document.querySelectorAll(".routine-form .field-label")]
          .find((node) => node.textContent.trim() === label);
        const element = field?.htmlFor ? document.getElementById(field.htmlFor) : null;
        if (!element) throw new Error(`Missing select ${label}`);
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(element, value);
        element.dispatchEvent(new Event("change", { bubbles: true }));
      }, label, value);
    };
    const option = (label, value) => page((label, value) => {
      const field = [...document.querySelectorAll(".routine-form .field-label")]
        .find((node) => node.textContent.trim() === label);
      const element = field?.htmlFor ? document.getElementById(field.htmlFor) : null;
      const target = element ? [...element.options].find((entry) => entry.value === value) : null;
      return target ? { disabled: target.disabled, text: target.textContent.trim() } : null;
    }, label, value);
    const calls = (method) => page((method) => window.routinesFixture.calls
      .filter((entry) => entry.method === method).map((entry) => entry.params), method);

    // The independent weekly switch is gone from general settings.
    await click(".side-settings");
    await click(".settings-nav-item", "通用");
    await find(".settings-heading h1", "通用");
    await find(".settings-section-title", "默认值");
    const general = await bodyText();
    assert.equal(general.includes("每周回顾"), false, general);
    assert.equal(general.includes("周一早上自动回顾"), false, general);

    await click(".settings-nav-item", "定时任务");
    await find(".settings-heading h1", "定时任务");
    await find(".routine-heading-actions .ghost-button", "周回顾模板");
    await find(".routine-heading-actions .primary-button", "新建例行任务");
    const actionRow = await page(() => {
      const buttons = [...document.querySelectorAll(".routine-heading-actions button")]
        .map((button) => button.getBoundingClientRect());
      return buttons.map((bounds) => ({ top: Math.round(bounds.top), height: Math.round(bounds.height) }));
    });
    assert.equal(actionRow.length, 2);
    assert.equal(actionRow[0].top, actionRow[1].top, JSON.stringify(actionRow));

    // Removed assignees and directories stay visible instead of falling back to defaults.
    const missingAgentRow = await page(() => [...document.querySelectorAll(".routine-row-copy")]
      .find((node) => node.textContent.includes("失效 Agent 例行"))?.innerText ?? "");
    assert.match(missingAgentRow, /执行者 当前 Agent 不可用/);
    assert.equal(missingAgentRow.includes("跟随全局默认"), false);
    const missingWorkspaceRow = await page(() => [...document.querySelectorAll(".routine-row-copy")]
      .find((node) => node.textContent.includes("失效目录例行"))?.innerText ?? "");
    assert.match(missingWorkspaceRow, /执行目录 当前不可用/);
    assert.equal(missingWorkspaceRow.includes("临时目录"), false);

    // The template pre-fills a weekly Monday 09:00 review.
    await click(".routine-heading-actions .ghost-button", "周回顾模板");
    await find(".modal h2", "新建例行任务");
    const width = await page(() => Math.round(document.querySelector(".modal").getBoundingClientRect().width));
    assert.equal(width, 560);
    assert.deepEqual(await control("标题"), { tag: "INPUT", value: "周回顾" });
    assert.equal((await control("重复")).value, "weekly");
    const prompt = await control("执行内容");
    assert.match(prompt.value, /过去 7 天/);
    const first = (await control("首次执行时间")).value;
    assert.match(first, /T09:00$/);
    const firstDate = new Date(`${first}:00`);
    assert.equal(firstDate.getDay(), 1, first);
    assert.ok(firstDate.getTime() > Date.now(), first);
    await click(".modal .ghost-button", "取消");

    // A project, a single Agent and a directory round-trip through routine.save.
    await click(".routine-heading-actions .primary-button", "新建例行任务");
    await find(".modal h2", "新建例行任务");
    assert.equal((await option("所属项目（可选）", "")).text, "默认（个人待办）");
    assert.equal((await option("所属项目（可选）", "personal-todos")).text, "个人待办");
    await fill("标题", "巡检构建");
    const markdownPrompt = "检查 **今天的构建** 并汇报失败项";
    await fill("执行内容", markdownPrompt);
    await select("所属项目（可选）", "work-project");
    assert.equal((await option("执行者（可选）", "")).text, "跟随项目默认（巡检员）");
    await select("执行者（可选）", "agent:runner");
    await select("执行目录（可选）", "work");
    const meta = await page(() => [...document.querySelectorAll(".routine-form .settings-row-meta")]
      .map((node) => node.textContent.trim()).join("\n"));
    assert.match(meta, /当前执行方式：单个 Agent · 巡检员 · 工作目录/);
    await click(".modal .primary-button", "保存");
    await find(".routine-row-copy strong", "巡检构建");
    const saves = await calls("routine.save");
    assert.equal(saves.length, 1);
    const saved = saves[0];
    assert.equal(saved.title, "巡检构建");
    assert.equal(saved.prompt, markdownPrompt);
    assert.equal(saved.groupId, null);
    assert.equal(saved.agentId, "runner");
    assert.equal(saved.projectId, "work-project");
    assert.equal(saved.workspaceId, "work");
    assert.equal(saved.todoId, null);
    const listText = await page(() => [...document.querySelectorAll(".routine-row-copy")]
      .find((node) => node.textContent.includes("巡检构建"))?.innerText ?? "");
    assert.match(listText, /所属项目 工作项目/);
    assert.match(listText, /执行者 单个 Agent · 巡检员/);
    assert.match(listText, /执行目录 工作目录/);
    await click(".settings-disclosure summary", "巡检构建");
    await find(".routine-prompt strong", "今天的构建");
    const renderedPrompt = await page(() => {
      const row = [...document.querySelectorAll(".settings-disclosure")]
        .find((node) => node.querySelector(".routine-row-copy strong")?.textContent === "巡检构建");
      return row?.querySelector(".routine-prompt")?.textContent ?? "";
    });
    assert.match(renderedPrompt, /今天的构建/);
    assert.equal(renderedPrompt.includes("**"), false, renderedPrompt);

    // The read-only follow-up renders Markdown while copying keeps the original source.
    await page(() => {
      let copied = "";
      Object.defineProperty(navigator, "clipboard", { value: {
        async writeText(text) { copied = text; },
        async readText() { return copied; },
      } });
    });
    await click(".settings-disclosure summary", "Markdown 跟进");
    await find(".routine-prompt strong", "构建结果");
    const followupPrompt = await page(() => [...document.querySelectorAll(".routine-prompt")]
      .find((node) => node.textContent.includes("构建结果"))?.textContent ?? "");
    assert.equal(followupPrompt.includes("**"), false, followupPrompt);
    await click(".settings-actions button", "复制复查要求");
    assert.equal(await page(() => navigator.clipboard.readText()), "复查 **构建结果**\n\n- 确认失败项");

    // A group that cannot use the project directory is disabled and reported.
    await click(".routine-heading-actions .primary-button", "新建例行任务");
    await find(".modal h2", "新建例行任务");
    await select("所属项目（可选）", "work-project");
    const restricted = await option("执行者（可选）", "group:restricted");
    assert.equal(restricted.disabled, true);
    await select("执行者（可选）", "group:restricted");
    await find(".routine-form .routine-error", "小组没有此工作区的执行权限");
    assert.equal(await page(() => document.querySelector(".modal .primary-button")?.disabled), true);
    await click(".modal .ghost-button", "取消");

    console.log("routines electron test passed");
  } finally {
    win?.destroy();
    await vite.close();
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        rmSync(profile, { recursive: true, force: true });
        break;
      } catch (error) {
        if (error.code !== "ENOTEMPTY" || attempt === 19) throw error;
        await delay(50);
      }
    }
    app.quit();
  }
}

run().catch((error) => {
  console.error(error);
  app.exit(1);
});
