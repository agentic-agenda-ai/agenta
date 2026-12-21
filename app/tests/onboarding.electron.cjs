const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { app, BrowserWindow, session } = require("electron");

const profile = mkdtempSync(join(tmpdir(), "agenta-onboarding-"));
app.setPath("userData", profile);
app.on("window-all-closed", () => {});

const runtimeMeta = {
  codex: { name: "Codex", model: "gpt-5-codex" },
  antigravity: { name: "Antigravity", model: "gemini-pro" },
  claude: { name: "Claude Code", model: "sonnet" },
  dsh: { name: "DSH", model: "deepseek-v4.1-flash" },
};

function runtimeInfo(kind, available) {
  const meta = runtimeMeta[kind];
  return {
    accountLabel: null,
    checkedAt: "2026-12-15T00:00:00Z",
    modelSource: kind === "codex" && available ? "live" : null,
    kind,
    name: meta.name,
    available,
    loggedIn: available,
    authStatus: kind === "antigravity" ? (available ? "authenticated" : "unverified") : null,
    adapterReady: available,
    path: available ? "/fixture/" + kind : null,
    version: available ? "1.0.0" : null,
    detail: available ? "fixture ready" : "fixture unavailable",
    models: available ? [{
      id: meta.model,
      name: meta.name + " Model",
      description: "",
      isDefault: true,
      efforts: ["low", "medium", "high"],
      defaultEffort: null,
      codexFast: false,
    }] : [],
    capabilities: {
      streaming: true,
      approvals: true,
      interrupt: true,
      resume: false,
      plan: false,
      mcp: false,
      images: false,
    },
  };
}

function agentFixture(runtime = "codex", model = "gpt-5-codex") {
  const at = "2026-12-15T00:00:00Z";
  return {
    id: "assistant",
    name: "助手",
    title: "总管 · 默认助手",
    description: "",
    avatar: "",
    color: "#0a84ff",
    codexAccountId: null,
    runtime,
    model,
    effort: "medium",
    reasoningEffort: "medium",
    approvalReviewer: "user",
    systemPrompt: "",
    skills: [],
    skillIsolation: false,
    inheritGlobalMemory: true,
    permissions: {
      canWrite: true,
      canNetwork: true,
      canRunCommands: true,
      allowedMachines: ["local"],
    },
    bot: null,
    createdAt: at,
    updatedAt: at,
  };
}

function groupFixture() {
  const at = "2026-12-15T00:00:00Z";
  return {
    id: "default-group",
    name: "默认组",
    emoji: "⚡",
    color: "#0a84ff",
    description: "",
    leadAgentId: "assistant",
    grantedSkills: [],
    allowedWorkspaceIds: [],
    restrictWorkspaces: false,
    permissions: {
      canWrite: true,
      canNetwork: true,
      canRunCommands: true,
      allowedMachines: ["local"],
    },
    rules: [],
    createdAt: at,
    updatedAt: at,
  };
}

function baseSnapshot(onboarded, runtimes) {
  const at = "2026-12-15T00:00:00Z";
  return {
    codexAccounts: [],
    settings: {
      onboarded,
      defaultAgentId: onboarded ? "assistant" : null,
      defaultGroupId: onboarded ? "default-group" : null,
      routerAgentId: onboarded ? "assistant" : null,
      defaultWorkspaceId: null,
      inputCommands: [],
      quietHours: null,
      weeklyReview: true,
      chiefReview: false,
      runtimeConfig: {},
      runtimeEnv: {},
      theme: "dark",
      captureShortcut: "",
      agentaHome: "/fixture",
      createdAt: at,
    },
    agents: onboarded ? [agentFixture()] : [],
    groups: onboarded ? [groupFixture()] : [],
    memberships: [],
    router: null,
    workspaces: [],
    projects: [],
    todos: [],
    sessions: [],
    inbox: [],
    routines: [],
    memories: [],
    pendingActions: [],
    runtimes,
    machines: [],
    sources: [],
    appVersion: "test",
    home: "/fixture",
  };
}

function installFixture(scenario) {
  const snapshot = scenario === "main"
    ? baseSnapshot(true, ["codex", "antigravity", "dsh", "claude"].map((kind) => runtimeInfo(kind, true)))
    : baseSnapshot(false, ["codex", "antigravity", "dsh", "claude"].map((kind) => runtimeInfo(kind, false)));
  if (scenario !== "main") {
    snapshot.settings.runtimeEnv = { codex: { NO_PROXY: "localhost" } };
  }
  const fixture = { calls: [], snapshot, sockets: [] };
  fixture.setRuntime = (kind, patch) => {
    snapshot.runtimes = snapshot.runtimes.map((runtime) =>
      runtime.kind === kind ? { ...runtime, ...patch } : runtime);
    return snapshot.runtimes.find((runtime) => runtime.kind === kind);
  };
  fixture.emit = (event) => {
    for (const socket of fixture.sockets) socket.onmessage?.({ data: JSON.stringify(event) });
  };
  window.onboardingFixture = fixture;
  window.WebSocket = class {
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = 0;

    constructor() {
      fixture.sockets.push(this);
      queueMicrotask(() => {
        this.readyState = 1;
        this.onopen?.();
      });
    }

    close() { this.readyState = 3; }

    send(message) {
      const { id, method, params } = JSON.parse(message);
      const emit = (value) => this.onmessage?.({ data: JSON.stringify(value) });
      const reply = (result) => emit({ jsonrpc: "2.0", id, result });
      fixture.calls.push({ method, params });
      if (fixture.handle?.(method, params, reply)) return;
      switch (method) {
        case "app.bootstrap":
          return reply(snapshot);
        case "app.detectRuntimes":
          return reply(snapshot.runtimes);
        case "app.completeOnboarding":
          snapshot.settings.onboarded = true;
          snapshot.settings.defaultAgentId = "assistant";
          snapshot.settings.defaultGroupId = "default-group";
          snapshot.settings.routerAgentId = "assistant";
          snapshot.agents = [agentFixture(params.runtime, params.model)];
          snapshot.groups = [groupFixture()];
          return reply(snapshot);
        case "runtime.auth.status":
          return reply([]);
        case "runtime.auth.login":
          return reply({
            runtime: params.runtime,
            phase: "awaiting_browser",
            methodId: params.methodId,
            updatedAt: "2026-12-15T00:00:00Z",
          });
        case "settings.update": {
          if (params.clearQuietHours || params.quietHours) {
            if (fixture.rejectQuietHours) {
              fixture.rejectQuietHours = false;
              return emit({ jsonrpc: "2.0", id, error: { code: -32000, message: "Save failed" } });
            }
            snapshot.settings.quietHours = params.clearQuietHours ? null : params.quietHours;
          }
          if (params.runtimeEnv) {
            for (const [runtime, vars] of Object.entries(params.runtimeEnv)) {
              if (!vars || Object.keys(vars).length === 0) delete snapshot.settings.runtimeEnv[runtime];
              else snapshot.settings.runtimeEnv[runtime] = vars;
            }
          }
          if (params.runtimeConfig) {
            for (const [runtime, config] of Object.entries(params.runtimeConfig)) {
              snapshot.settings.runtimeConfig[runtime] = {
                ...(snapshot.settings.runtimeConfig[runtime] ?? {}),
                ...config,
              };
            }
          }
          fixture.emit({ type: "settingsUpdated", settings: snapshot.settings });
          return reply(snapshot.settings);
        }
        default:
          return reply([]);
      }
    }
  };
}

async function run(check) {
  await app.whenReady();
  app.dock?.hide();
  const { createServer } = await import("vite");
  const vite = await createServer({
    root: resolve(__dirname, ".."),
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0, hmr: false, ws: false, watch: null },
  });
  const windows = [];
  try {
    await vite.listen();
    const url = vite.resolvedUrls.local[0];
    session.defaultSession.webRequest.onBeforeRequest(({ url: requestUrl }, respond) => {
      respond({ cancel: /^(https?|wss?):/.test(requestUrl) && !requestUrl.startsWith(url) });
    });

    const open = async (scenario) => {
      const preload = join(profile, "fixture-" + scenario + ".cjs");
      writeFileSync(preload, [
        "const runtimeMeta = " + JSON.stringify(runtimeMeta) + ";",
        "const runtimeInfo = " + runtimeInfo.toString() + ";",
        "const agentFixture = " + agentFixture.toString() + ";",
        "const groupFixture = " + groupFixture.toString() + ";",
        "const baseSnapshot = " + baseSnapshot.toString() + ";",
        "(" + installFixture.toString() + ")(" + JSON.stringify(scenario) + ");",
      ].join("\n"));
      const win = new BrowserWindow({
        show: false,
        width: 1280,
        height: 850,
        webPreferences: { preload, contextIsolation: false, backgroundThrottling: false },
      });
      windows.push(win);
      await win.loadURL(url);
      return win;
    };

    const page = (win, fn, ...args) =>
      win.webContents.executeJavaScript("(" + fn + ")(..." + JSON.stringify(args) + ")");
    const waitFor = async (check, label) => {
      for (let attempt = 0; attempt < 250; attempt += 1) {
        if (await check()) return;
        await delay(20);
      }
      assert.fail("Timed out waiting for " + label);
    };
    const find = async (win, selector, label, click = false) => {
      if (process.env.AGENTA_TEST_TRACE) console.log(selector, label);
      for (let attempt = 0; attempt < 250; attempt += 1) {
        if (await page(win, (selector, label, click) => {
          const element = [...document.querySelectorAll(selector)].find((node) =>
            node.getClientRects().length && (!label || node.textContent.trim().includes(label)));
          if (!element) return false;
          if (click) element.click();
          return true;
        }, selector, label ?? null, click)) return;
        await delay(20);
      }
      assert.fail("Missing " + selector + " " + (label ?? "") + "\n" +
        await page(win, () => document.body.innerText));
    };
    const click = (win, selector, label) => find(win, selector, label, true);
    const runtimeOptions = (win) => page(win, () => {
      const select = document.querySelector('select[aria-labelledby="onboarding-runtime-label"]');
      return select ? [...select.options].map((option) => ({
        value: option.value,
        text: option.textContent.trim(),
        disabled: option.disabled,
      })) : null;
    });
    const selectRuntime = (win, kind) => page(win, (kind) => {
      const select = document.querySelector('select[aria-labelledby="onboarding-runtime-label"]');
      if (!select) throw new Error("missing runtime select");
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(select, kind);
      select.dispatchEvent(new Event("change", { bubbles: true }));
    }, kind);
    const fill = (win, selector, value) => page(win, (selector, value) => {
      const element = document.querySelector(selector);
      if (!element) throw new Error("missing " + selector);
      const proto = element instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value").set.call(element, value);
      element.dispatchEvent(new Event("input", { bubbles: true }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
    }, selector, value);
    const calls = (win, method) => page(win, (method) => window.onboardingFixture.calls
      .filter((entry) => entry.method === method).map((entry) => entry.params), method);

    if (check) {
      const win = await open("main");
      await find(win, ".side-settings");
      await check({ win, page, click, fill, find, calls, waitFor });
      return;
    }

    // A fresh install with only unavailable real runtimes can still switch
    // between all real runtimes, view install guidance, path and proxy setup,
    // and trigger detection without being locked out by disabled options.
    const onboarding = await open("onboarding");
    await find(onboarding, ".onboarding-sheet", "未检测到可用的本机运行时");
    const initialText = await page(onboarding, () => document.body.innerText);
    assert.equal(initialText.includes("Fake"), false, initialText);
    const initialOptions = await runtimeOptions(onboarding);
    assert.deepEqual(initialOptions.map((option) => option.value), ["codex", "antigravity", "dsh", "claude"]);
    assert.equal(initialOptions.every((option) => !option.disabled), true, JSON.stringify(initialOptions));
    assert.equal(initialOptions.every((option) => option.text.includes("未安装")), true, JSON.stringify(initialOptions));
    await find(onboarding, ".onboarding-runtime-header .ghost-button", "重新检测");
    await find(onboarding, ".onboarding-setup-card", "npm i -g @openai/codex");

    await click(onboarding, ".onboarding-setup-card summary", "可执行文件路径");
    await find(onboarding, '.onboarding-setup-card input[aria-label="可执行文件路径"]');
    await click(onboarding, ".onboarding-setup-card summary", "代理设置");
    await find(onboarding, '.onboarding-setup-card input[aria-label="HTTPS_PROXY"]');
    await fill(onboarding, '.onboarding-setup-card input[aria-label="HTTPS_PROXY"]', "http://127.0.0.1:7890");
    await click(onboarding, ".onboarding-proxy-save");
    await waitFor(async () => (await calls(onboarding, "settings.update")).length === 1, "proxy settings.update");
    const settingsParams = (await calls(onboarding, "settings.update"))[0];
    assert.deepEqual(settingsParams.runtimeEnv, {
      codex: { NO_PROXY: "localhost", HTTPS_PROXY: "http://127.0.0.1:7890" },
    });
    assert.equal(settingsParams.defaultAgentId, null);
    assert.equal(settingsParams.theme, null);
    await find(onboarding, ".onboarding-setup-card summary", "已配置");

    await selectRuntime(onboarding, "antigravity");
    await find(onboarding, ".onboarding-setup-card", "Antigravity CLI");
    assert.equal((await page(onboarding, () => document.body.innerText)).includes("npm i -g @openai/codex"), false);
    await selectRuntime(onboarding, "claude");
    await find(onboarding, ".onboarding-setup-card", "@agentclientprotocol/claude-agent-acp");
    await find(onboarding, ".onboarding-setup-card", "Claude Code API");
    assert.equal(await page(onboarding, () => document.querySelector(".onboarding-foot .primary-button").disabled), true);
    await selectRuntime(onboarding, "dsh");
    await find(onboarding, ".onboarding-setup-card", "dsh CLI");
    await selectRuntime(onboarding, "codex");
    await find(onboarding, ".onboarding-setup-card", "npm i -g @openai/codex");

    const detectBefore = (await calls(onboarding, "app.detectRuntimes")).length;
    await click(onboarding, ".onboarding-runtime-header .ghost-button", "重新检测");
    await waitFor(async () => (await calls(onboarding, "app.detectRuntimes")).length === detectBefore + 1,
      "runtime re-detection");
    await waitFor(async () => page(onboarding, () => {
      const button = document.querySelector(".onboarding-runtime-header .ghost-button");
      return Boolean(button && !button.disabled);
    }), "runtime re-detection to finish");

    // Codex becomes installed but not signed in. The setup card must expose the
    // in-place ChatGPT / API key login instead of sending the user elsewhere.
    await page(onboarding, () => {
      window.onboardingFixture.setRuntime("codex", {
        available: true,
        adapterReady: true,
        loggedIn: false,
        path: "/fixture/codex",
        version: "1.0.0",
        detail: "fixture login required",
        authStatus: null,
        models: [],
      });
      window.onboardingFixture.emit({
        type: "runtimes",
        runtimes: window.onboardingFixture.snapshot.runtimes,
      });
    });
    await find(onboarding, ".onboarding-setup-card", "登录方式");
    assert.equal((await page(onboarding, () => document.body.innerText)).includes("npm i -g @openai/codex"), false);
    const loginMethods = await page(onboarding, () => {
      const select = document.querySelector('select[aria-label="登录方式"]');
      return select ? [...select.options].map((option) => option.value) : null;
    });
    assert.deepEqual(loginMethods, ["chatgpt", "apiKey"]);

    await page(onboarding, () => {
      const select = document.querySelector('select[aria-label="登录方式"]');
      if (!select) throw new Error("missing auth method select");
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(select, "apiKey");
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await find(onboarding, 'input[aria-label="API 密钥"]');
    await fill(onboarding, 'input[aria-label="API 密钥"]', "sk-test-123");
    await click(onboarding, ".onboarding-setup-card button", "保存并验证");
    await waitFor(async () => (await calls(onboarding, "runtime.auth.login")).length === 1, "runtime.auth.login");
    const loginParams = (await calls(onboarding, "runtime.auth.login"))[0];
    assert.equal(loginParams.runtime, "codex");
    assert.equal(loginParams.methodId, "apiKey");
    assert.equal(loginParams.apiKey, "sk-test-123");

    // A successful auth event refreshes the runtime catalog, auto-selects the
    // default model, and collapses the setup card.
    await page(onboarding, () => {
      window.onboardingFixture.setRuntime("codex", {
        available: true,
        adapterReady: true,
        loggedIn: true,
        authStatus: null,
        detail: "fixture ready",
        models: [{
          id: "gpt-5-codex",
          name: "Codex Model",
          description: "",
          isDefault: true,
          efforts: ["low", "medium", "high"],
          defaultEffort: null,
          codexFast: false,
        }],
      });
      window.onboardingFixture.emit({
        type: "runtimeAuthUpdated",
        auth: {
          runtime: "codex",
          phase: "succeeded",
          methodId: "apiKey",
          updatedAt: "2026-12-15T00:00:00Z",
        },
      });
    });
    await waitFor(async () => page(onboarding, () => !document.querySelector(".onboarding-setup-card")),
      "setup card hidden after login");
    await find(onboarding, ".onboarding-body .catalog-trigger", "Codex Model");
    await waitFor(async () => page(onboarding, () => {
      const button = document.querySelector(".onboarding-foot .primary-button");
      return Boolean(button && !button.disabled);
    }), "onboarding submit after login");
    await click(onboarding, ".onboarding-foot .primary-button", "开始使用");
    await waitFor(async () => (await calls(onboarding, "app.completeOnboarding")).length === 1,
      "app.completeOnboarding");
    const completed = (await calls(onboarding, "app.completeOnboarding"))[0];
    assert.equal(completed.runtime, "codex");
    assert.equal(completed.model, "gpt-5-codex");
    assert.equal(completed.effort, "medium");
    await find(onboarding, ".side-settings");
    onboarding.destroy();

    // Settings and the new-Agent form list only real runtimes when the backend
    // does not return Fake.
    const main = await open("main");
    await find(main, ".side-settings");
    await click(main, ".side-settings");
    await click(main, ".settings-nav-item", "通用");
    const quiet = 'section[aria-labelledby="general-quiet-title"]';
    const toggle = quiet + ' input[type="checkbox"]';
    const times = quiet + ' input[type="time"]';
    const buttons = quiet + " button";
    const quietState = () => page(main, (times) => ({
      saved: window.onboardingFixture.snapshot.settings.quietHours,
      inputs: [...document.querySelectorAll(times)].map((input) => input.value),
    }), times);
    await find(main, toggle);
    // Storage help mentions local data. Only the retired panel and actions are forbidden.
    assert.deepEqual(await page(main, () => [...document.querySelectorAll(
      "h1, h2, h3, h4, summary, button, [role=heading], [role=button]",
    )].map((element) => element.textContent.trim()).filter((label) =>
      /^(本地数据|载入演示数据|重置本地数据)/.test(label))), []);
    assert.deepEqual(await quietState(), { saved: null, inputs: [] });
    await click(main, toggle);
    await find(main, times + ":enabled");
    await find(main, quiet, "次日");
    const overnight = { start: "22:00", end: "08:00" };
    assert.deepEqual(await quietState(), { saved: overnight, inputs: ["22:00", "08:00"] });
    assert.equal(await page(main, (buttons) => document.querySelectorAll(buttons).length, buttons), 0);
    await fill(main, times, "08:00");
    await find(main, buttons + ":disabled", "保存");
    await find(main, quiet + " [role=alert]", "不能相同");
    await fill(main, times, "");
    await find(main, buttons + ":disabled", "保存");
    await fill(main, times, "07:00");
    await click(main, buttons, "取消");
    assert.deepEqual(await quietState(), { saved: overnight, inputs: ["22:00", "08:00"] });
    await fill(main, times, "07:00");
    assert.doesNotMatch(await page(main, (q) => document.querySelector(q).innerText, quiet), /次日/);
    await page(main, () => { window.onboardingFixture.rejectQuietHours = true; });
    await click(main, buttons, "保存");
    await find(main, buttons + ":enabled", "保存");
    assert.deepEqual(await quietState(), { saved: overnight, inputs: ["07:00", "08:00"] });
    await click(main, buttons, "保存");
    await find(main, toggle + ":enabled");
    const daytime = { start: "07:00", end: "08:00" };
    assert.deepEqual(await quietState(), { saved: daytime, inputs: ["07:00", "08:00"] });
    await page(main, () => { window.onboardingFixture.rejectQuietHours = true; });
    await click(main, toggle);
    await find(main, toggle + ":checked:enabled");
    assert.deepEqual(await quietState(), { saved: daytime, inputs: ["07:00", "08:00"] });
    await click(main, toggle);
    await find(main, toggle + ":not(:checked):enabled");
    assert.deepEqual(await quietState(), { saved: null, inputs: [] });
    await click(main, toggle);
    await find(main, times + ":enabled");
    assert.deepEqual(await quietState(), { saved: daytime, inputs: ["07:00", "08:00"] });
    assert.deepEqual((await calls(main, "settings.update")).map((params) =>
      params.clearQuietHours ? null : params.quietHours), [overnight, daytime, daytime, null, null, daytime]);
    console.log("General settings: compact quiet hours, validation, save, cancel and rollback passed");
    await click(main, ".settings-nav-item", "运行时与账号");
    await find(main, ".settings-heading h1", "运行时与账号");
    const runtimeList = await page(main, () => document.querySelector(".settings-entity-list")?.innerText ?? "");
    assert.equal(runtimeList.includes("Fake"), false, runtimeList);
    for (const label of ["Codex", "Antigravity", "DSH", "Claude Code"]) {
      assert.ok(runtimeList.includes(label), runtimeList);
    }

    await click(main, ".settings-nav-item", "Agent 库");
    await find(main, ".settings-heading h1", "Agent 库");
    await click(main, ".settings-heading .primary-button", "新建 Agent");
    await find(main, ".modal h2", "新建 Agent");
    const agentRuntimes = await page(main, () => {
      const select = document.querySelector('select[aria-labelledby="agent-runtime-label"]');
      return select ? [...select.options].map((option) => ({
        value: option.value,
        text: option.textContent.trim(),
        disabled: option.disabled,
      })) : null;
    });
    assert.ok(agentRuntimes, "missing Agent runtime select");
    assert.deepEqual(agentRuntimes.map((option) => option.value), ["codex", "antigravity", "dsh", "claude"]);
    assert.equal(agentRuntimes.some((option) => option.value === "fake" || option.text.includes("Fake")), false);
    main.destroy();

    // No usable runtime must never trap a new user on the welcome screen.
    const skip = await open("skip");
    await find(skip, ".onboarding-sheet", "未检测到可用的本机运行时");
    const skipButton = await page(skip, () => {
      const button = document.querySelector(".onboarding-foot-actions .ghost-button");
      return button ? { text: button.textContent.trim(), disabled: button.disabled } : null;
    });
    assert.ok(skipButton, "missing configure-later button");
    assert.equal(skipButton.text.includes("稍后配置，先进入应用"), true, skipButton.text);
    assert.equal(skipButton.disabled, false);
    assert.equal(await page(skip, () => document.querySelector(".onboarding-foot .primary-button").disabled), true);
    await click(skip, ".onboarding-foot-actions .ghost-button", "稍后配置，先进入应用");
    await waitFor(async () => (await calls(skip, "app.completeOnboarding")).length === 1,
      "configure-later onboarding");
    const skipped = (await calls(skip, "app.completeOnboarding"))[0];
    assert.equal(skipped.runtime, "codex");
    assert.equal(skipped.model, "");
    assert.equal(skipped.effort, "medium");
    await find(skip, ".side-settings");
    const skipText = await page(skip, () => document.body.innerText);
    assert.ok(skipText.includes("已进入 Agenta，可随时在「设置 → 运行时与账号」完成安装和登录。"), skipText);
    skip.destroy();

    console.log("onboarding electron test passed");
  } finally {
    for (const win of windows) win.destroy();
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

module.exports = run;
if (resolve(process.argv[1]) === __filename) run().catch((error) => {
  console.error(error);
  app.exit(1);
});

