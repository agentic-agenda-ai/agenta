const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { app, BrowserWindow } = require("electron");

const profile = mkdtempSync(join(tmpdir(), "agenta-agent-permission-modes-"));
app.setPath("userData", profile);

async function run() {
  app.dock?.hide();
  process.env.NODE_ENV = "production";
  const { build } = await import("vite");
  const root = resolve(__dirname, "..");
  const outDir = join(profile, "renderer");
  await build({
    root,
    logLevel: "error",
    build: { outDir },
    plugins: [{
      name: "agent-permission-modes-fixture",
      transformIndexHtml: {
        order: "pre",
        handler: (html) => html.replace("/src/main.tsx", "/tests/agentPermissionModes.fixture.tsx"),
      },
    }],
  });
  const win = new BrowserWindow({
    show: false,
    width: 1280,
    height: 900,
    webPreferences: { backgroundThrottling: false },
  });
  const errors = [];
  win.webContents.on("console-message", ({ level, message }) => {
    if (level === "error") errors.push(message);
  });

  try {
    await win.loadFile(join(outDir, "index.html"));
    const page = (fn, ...args) => win.webContents.executeJavaScript("(" + fn + ")(..." + JSON.stringify(args) + ")");
    const until = async (fn, ...args) => {
      for (let attempt = 0; attempt < 300; attempt += 1) {
        if (await page(fn, ...args)) return;
        await delay(15);
      }
      assert.fail(`Expected ${fn} ${JSON.stringify(args)}\n${errors.join("\n")}`);
    };
    const find = async (selector, label, click = false) => {
      for (let attempt = 0; attempt < 300; attempt += 1) {
        const found = await page((selector, label, click) => {
          const element = [...document.querySelectorAll(selector)].find((entry) =>
            entry.getClientRects().length && !entry.matches(":disabled") &&
            (!label || entry.textContent.includes(label) || entry.getAttribute("aria-label") === label));
          if (!element) return false;
          if (click) element.click();
          return true;
        }, selector, label, click);
        if (found) return;
        await delay(15);
      }
      assert.fail(`Missing ${selector} ${label}\n${await page(() => document.body.innerText)}`);
    };
    const click = (selector, label) => find(selector, label, true);
    const present = (selector) => page((selector) => Boolean(document.querySelector(selector)), selector);
    const text = (selector) => page((selector) => document.querySelector(selector)?.textContent?.trim() ?? null, selector);
    const bodyText = (selector = "body") => page((selector) => document.querySelector(selector)?.innerText ?? "", selector);
    const calls = (method) => page((method) => window.agentPermissionModesFixture.calls
      .filter((entry) => entry.method === method).map((entry) => entry.params), method);
    const lastCall = async (method) => (await calls(method)).at(-1);
    const modalClosed = () => until(() => !document.querySelector(".modal-backdrop"));
    const waitOption = (selector, value) => until((selector, value) => {
      const select = document.querySelector(selector);
      return Boolean(select && [...select.options].some((option) => option.value === value));
    }, selector, value);
    const waitValue = (selector, value) => until((selector, value) =>
      document.querySelector(selector)?.value === value, selector, value);
    const setField = async (selector, value) => {
      await until((selector) => Boolean(document.querySelector(selector)), selector);
      await page((selector, value) => {
        const element = document.querySelector(selector);
        const proto = element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, "value").set.call(element, value);
        element.dispatchEvent(new Event("input", { bubbles: true }));
        element.dispatchEvent(new Event("change", { bubbles: true }));
      }, selector, value);
    };
    const selectInfo = (selector) => page((selector) => {
      const select = document.querySelector(selector);
      if (!select) return null;
      return {
        value: select.value,
        disabled: select.disabled,
        options: [...select.options].map((option) => ({
          value: option.value,
          label: option.querySelector(".choice-option-label")?.textContent?.trim() || option.textContent?.trim() || "",
          disabled: option.disabled,
        })),
      };
    }, selector);
    const verify = (name) => console.log(`PASS ${name}`);

    await until(() => Boolean(document.querySelector('[data-view="agents"]')));
    await click('[data-view="agents"]');
    await find(".settings-entity-panel");

    // History display for legacy Antigravity mode.
    await find(".settings-entity-heading h2", "Antigravity 历史");
    await until(() => Boolean(document.querySelector('[data-agent-default-mode="auto"]')));
    assert.equal(await text('[data-agent-default-mode="auto"]'), "自动");
    await until(() => window.agentPermissionModesFixture.calls.some((entry) =>
      entry.method === "runtime.conversationCatalog" && entry.params.agentId === "agent-antigravity"));
    assert.equal(await present(".settings-entity-body [data-agent-mode-risk]"), false);
    for (const removed of ["允许写文件", "允许执行命令", "允许访问网络", "默认审批模式", "原生完全访问可在空闲会话底栏切换"]) {
      assert.equal((await bodyText(".settings-entity-body")).includes(removed), false, `Agent details must not show ${removed}`);
    }
    verify("legacy Antigravity default mode history and removed permission switches");

    // Legacy Codex auto-reviewer resolves to approve-for-me and the catalog is requested for Codex too.
    await click('.settings-entity-row[data-agent-id="agent-codex"]');
    await find(".settings-entity-heading h2", "Codex 历史");
    await until(() => Boolean(document.querySelector('[data-agent-default-mode="approve-for-me"]')));
    assert.equal(await text('[data-agent-default-mode="approve-for-me"]'), "自动");
    await until(() => window.agentPermissionModesFixture.calls.some((entry) =>
      entry.method === "runtime.conversationCatalog" && entry.params.agentId === "agent-codex"));
    assert.equal((await bodyText(".settings-entity-body")).includes("命令审批"), false,
      "Codex details must not keep the isolated command approval row");
    verify("legacy Codex reviewer history uses the unified mode catalog");

    // Elevated saved mode shows a risk icon and explanation.
    await click('.settings-entity-row[data-agent-id="agent-claude"]');
    await find(".settings-entity-heading h2", "Claude 高权限");
    await until(() => Boolean(document.querySelector('[data-agent-default-mode="bypassPermissions"]')));
    assert.equal(await text('[data-agent-default-mode="bypassPermissions"]'), "完全访问");
    await until(() => Boolean(document.querySelector('[data-agent-default-mode="bypassPermissions"] svg')));
    await find(".settings-entity-body [data-agent-mode-risk]", "高风险模式");
    verify("elevated saved mode shows risk icon and explanation in details");

    // Unknown DSH preset stays visible with its raw key and launch-only hint.
    await click('.settings-entity-row[data-agent-id="agent-dsh"]');
    await find(".settings-entity-heading h2", "DSH 自定义");
    await until(() => Boolean(document.querySelector('[data-agent-default-mode="team-sandbox"]')));
    assert.equal(await text('[data-agent-default-mode="team-sandbox"]'), "team-sandbox");
    await until(() => document.querySelector(".settings-entity-panel")?.innerText.includes("仅用于新会话和 Todo 自动开工"));
    verify("unknown DSH preset history stays visible with raw key");

    // Edit Antigravity legacy Agent: unified selector includes all catalog modes and saves only defaultPermissionMode.
    await click('.settings-entity-row[data-agent-id="agent-antigravity"]');
    await find(".settings-entity-heading h2", "Antigravity 历史");
    await click(".settings-entity-actions button", "编辑");
    await find('[role="dialog"] h2', "编辑 Agent");
    const antigravitySelect = 'select[aria-labelledby="antigravity-permission-label"]';
    await waitOption(antigravitySelect, "native-full-access");
    const initialAntigravity = await selectInfo(antigravitySelect);
    assert.equal(initialAntigravity.value, "auto");
    assert.deepEqual(initialAntigravity.options.map((option) => option.value), [
      "", "default", "accept-edits", "auto", "native-full-access", "plan",
    ]);
    assert.equal(initialAntigravity.options.some((option) => option.disabled), false,
      "Elevated and native full-access modes stay selectable");
    assert.match(initialAntigravity.options.find((option) => option.value === "native-full-access").label, /完全访问/);
    const modalText = await bodyText('[role="dialog"]');
    for (const removed of ["命令审批方式", "允许写文件", "允许执行命令", "允许访问网络", "原生完全访问可在空闲会话底栏切换"]) {
      assert.equal(modalText.includes(removed), false, `Agent form must not show ${removed}`);
    }
    await setField(antigravitySelect, "native-full-access");
    await waitValue(antigravitySelect, "native-full-access");
    await find('[role="dialog"] [data-agent-mode-risk]', "高风险模式");
    assert.ok(await page(() => Boolean(document.querySelector('[role="dialog"] [data-agent-mode-risk] svg'))),
      "Selected elevated mode renders a risk icon");

    const layout = await page(() => {
      const dialog = document.querySelector('[role="dialog"]');
      const body = dialog.querySelector(".modal-body");
      const risk = dialog.querySelector("[data-agent-mode-risk]");
      const box = (element) => {
        const rect = element.getBoundingClientRect();
        return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height };
      };
      return {
        body: box(body), risk: box(risk),
        bodyOverflow: body.scrollWidth - body.clientWidth,
        riskOverflow: risk.scrollWidth - risk.clientWidth,
      };
    });
    assert.equal(layout.bodyOverflow, 0, "Agent form body has no horizontal overflow");
    assert.equal(layout.riskOverflow, 0, "Risk hint has no horizontal overflow");
    assert.ok(layout.risk.width > 0 && layout.risk.right <= layout.body.right + 1,
      "Risk hint stays inside the Agent form body");

    await click('[role="dialog"] .modal-foot button', "保存");
    await modalClosed();
    const savedElevated = await lastCall("agent.update");
    assert.equal(savedElevated.defaultPermissionMode, "native-full-access");
    assert.equal(Object.hasOwn(savedElevated, "antigravityPermissionMode"), false,
      "Legacy Antigravity field is no longer sent");
    assert.equal(Object.hasOwn(savedElevated, "dshPermissionMode"), false,
      "Legacy DSH field is no longer sent");
    await until(() => Boolean(document.querySelector('[data-agent-default-mode="native-full-access"]')));
    await find(".settings-entity-body [data-agent-mode-risk]", "高风险模式");
    verify("Agent form exposes catalog modes, risk hint and saves defaultPermissionMode only");

    // Clearing the selector sends explicit null.
    await click(".settings-entity-actions button", "编辑");
    await find('[role="dialog"] h2', "编辑 Agent");
    await waitValue(antigravitySelect, "native-full-access");
    await setField(antigravitySelect, "");
    await waitValue(antigravitySelect, "");
    assert.equal(await present('[role="dialog"] [data-agent-mode-risk]'), false);
    await click('[role="dialog"] .modal-foot button', "保存");
    await modalClosed();
    const cleared = await lastCall("agent.update");
    assert.equal(Object.hasOwn(cleared, "defaultPermissionMode"), true, "Explicit clear sends the field");
    assert.equal(cleared.defaultPermissionMode, null, "Explicit clear sends null");
    assert.equal(Object.hasOwn(cleared, "antigravityPermissionMode"), false);
    assert.equal(Object.hasOwn(cleared, "dshPermissionMode"), false);
    await until(() => Boolean(document.querySelector('[data-agent-default-mode=""]')));
    assert.equal(await text('[data-agent-default-mode=""]'), "跟随运行时默认");
    verify("clearing the default mode sends explicit null");

    // Editing without touching the selector omits defaultPermissionMode.
    await click('.settings-entity-row[data-agent-id="agent-dsh"]');
    await find(".settings-entity-heading h2", "DSH 自定义");
    await click(".settings-entity-actions button", "编辑");
    await find('[role="dialog"] h2', "编辑 Agent");
    const dshSelect = 'select[aria-labelledby="dsh-permission-label"]';
    await waitOption(dshSelect, "team-sandbox");
    assert.equal((await selectInfo(dshSelect)).value, "team-sandbox");
    const updateCountBeforeUntouched = (await calls("agent.update")).length;
    await click('[role="dialog"] .modal-foot button', "保存");
    await modalClosed();
    await until((count) => window.agentPermissionModesFixture.calls
      .filter((entry) => entry.method === "agent.update").length > count, updateCountBeforeUntouched);
    const untouched = await lastCall("agent.update");
    assert.equal(Object.hasOwn(untouched, "defaultPermissionMode"), false,
      "Untouched default mode is omitted instead of overwriting history");
    assert.equal(Object.hasOwn(untouched, "antigravityPermissionMode"), false);
    assert.equal(Object.hasOwn(untouched, "dshPermissionMode"), false);
    verify("untouched edit omits defaultPermissionMode");

    // Switching runtime clears the previous runtime's default mode.
    await click('.settings-entity-row[data-agent-id="agent-claude"]');
    await find(".settings-entity-heading h2", "Claude 高权限");
    await click(".settings-entity-actions button", "编辑");
    await find('[role="dialog"] h2', "编辑 Agent");
    const claudeSelect = 'select[aria-labelledby="claude-permission-label"]';
    await waitOption(claudeSelect, "bypassPermissions");
    assert.equal((await selectInfo(claudeSelect)).value, "bypassPermissions");
    const runtimeSelect = 'select[aria-labelledby="agent-runtime-label"]';
    await setField(runtimeSelect, "codex");
    const codexSelect = 'select[aria-labelledby="codex-permission-label"]';
    await waitOption(codexSelect, "full-access");
    await waitValue(codexSelect, "");
    const codexInfo = await selectInfo(codexSelect);
    assert.deepEqual(codexInfo.options.map((option) => option.value), [
      "", "ask-for-approval", "auto-accept-edits", "approve-for-me", "full-access", "read-only",
    ]);
    assert.equal(codexInfo.options.some((option) => option.disabled), false);
    await click('[role="dialog"] .modal-foot button', "保存");
    await modalClosed();
    const switched = await lastCall("agent.update");
    assert.equal(switched.runtime, "codex");
    assert.equal(Object.hasOwn(switched, "defaultPermissionMode"), true);
    assert.equal(switched.defaultPermissionMode, null, "Runtime switch clears the previous mode");
    assert.equal(Object.hasOwn(switched, "antigravityPermissionMode"), false);
    assert.equal(Object.hasOwn(switched, "dshPermissionMode"), false);
    await until(() => document.querySelector(".settings-entity-heading h2")?.textContent.includes("Claude 高权限"));
    await until(() => Boolean(document.querySelector('[data-agent-default-mode=""]')));
    assert.equal(await text('[data-agent-default-mode=""]'), "跟随运行时默认");
    verify("runtime switch clears the default permission mode");

    // Create Agent: catalog is probed through any existing Agent even when no
    // same-runtime Agent exists, so all four runtimes expose their modes.
    await page(() => window.agentPermissionModesFixture.keepOnlyAgents(["agent-antigravity"]));
    await find(".settings-entity-heading h2", "Antigravity 历史");
    assert.deepEqual(
      await page(() => window.agentPermissionModesFixture.snapshot.agents.map((agent) => agent.id)),
      ["agent-antigravity"],
    );
    const catalogCalls = () => calls("runtime.conversationCatalog");
    const catalogCountBeforeCreate = (await catalogCalls()).length;
    await click(".settings-heading .primary-button", "新建 Agent");
    await find('[role="dialog"] h2', "新建 Agent");
    await setField('[role="dialog"] input[id$="-name"]', "新建模式助手");
    const expectCatalogFor = async (
      runtime, previousCount, expectedAgentId = "agent-antigravity",
      expectedOverride = runtime === "antigravity" ? null : runtime,
    ) => {
      await until((previousCount, runtime, expectedAgentId, expectedOverride) => {
        const entries = window.agentPermissionModesFixture.calls
          .filter((entry) => entry.method === "runtime.conversationCatalog");
        const latest = entries.at(-1);
        return entries.length > previousCount && latest?.params.agentId === expectedAgentId
          && latest?.params.runtimeOverride === expectedOverride;
      }, previousCount, runtime, expectedAgentId, expectedOverride);
      const latest = (await catalogCalls()).at(-1);
      assert.equal(latest.agentId, expectedAgentId);
      assert.equal(latest.runtimeOverride, expectedOverride);
    };
    await waitOption(codexSelect, "full-access");
    await expectCatalogFor("codex", catalogCountBeforeCreate);
    const createInfo = await selectInfo(codexSelect);
    assert.equal(createInfo.value, "");
    assert.deepEqual(createInfo.options.map((option) => option.value), [
      "", "ask-for-approval", "auto-accept-edits", "approve-for-me", "full-access", "read-only",
    ]);
    assert.equal(createInfo.options.some((option) => option.disabled), false);
    const createFormControls = await page(() => {
      const dialog = document.querySelector('[role="dialog"]');
      return {
        labels: [...dialog.querySelectorAll(".field-label")].map((element) => element.textContent.trim()),
        switches: [...dialog.querySelectorAll("label.skill-row")].map((element) => element.innerText),
      };
    });
    assert.equal(createFormControls.labels.includes("命令审批方式"), false,
      "Create Agent form must not show the Codex command approval selector");
    assert.equal(createFormControls.switches.some((text) =>
      ["允许写文件", "允许执行命令", "允许访问网络"].some((removed) => text.includes(removed))), false,
    "Create Agent form must not show the three permission switches");
    for (const [runtime, selector, expectedValue] of [
      ["antigravity", antigravitySelect, "native-full-access"],
      ["claude", claudeSelect, "bypassPermissions"],
      ["dsh", dshSelect, "team-sandbox"],
    ]) {
      const before = (await catalogCalls()).length;
      await setField(runtimeSelect, runtime);
      await waitOption(selector, expectedValue);
      await expectCatalogFor(runtime, before);
      const info = await selectInfo(selector);
      assert.equal(info.value, "");
      assert.ok(info.options.some((option) => option.value === expectedValue),
        `${runtime} catalog options are selectable without a same-runtime Agent`);
      assert.equal(info.options.some((option) => option.disabled), false);
    }
    const beforeBackToCodex = (await catalogCalls()).length;
    await setField(runtimeSelect, "codex");
    await waitOption(codexSelect, "full-access");
    await expectCatalogFor("codex", beforeBackToCodex);
    await waitValue(codexSelect, "");
    await setField(codexSelect, "full-access");
    await waitValue(codexSelect, "full-access");
    await find('[role="dialog"] [data-agent-mode-risk]', "高风险模式");
    const createCallsBefore = (await calls("agent.create")).length;
    await click('[role="dialog"] .modal-foot button', "创建");
    await find('[role="dialog"] h2', "加入小组 · 新建模式助手");
    await click('[role="dialog"] .modal-foot button', "稍后");
    await modalClosed();
    await until((count) => window.agentPermissionModesFixture.calls
      .filter((entry) => entry.method === "agent.create").length > count, createCallsBefore);
    const created = await lastCall("agent.create");
    assert.equal(created.name, "新建模式助手");
    assert.equal(created.runtime, "codex");
    assert.equal(created.defaultPermissionMode, "full-access");
    assert.equal(Object.hasOwn(created, "antigravityPermissionMode"), false);
    assert.equal(Object.hasOwn(created, "dshPermissionMode"), false);
    await until(() => document.querySelector(".settings-entity-heading h2")?.textContent.includes("新建模式助手"));
    await until(() => Boolean(document.querySelector('[data-agent-default-mode="full-access"]')));
    await find(".settings-entity-body [data-agent-mode-risk]", "高风险模式");
    verify("create Agent probes catalog and saves selected elevated default mode");

    // A single Codex Agent can still probe Antigravity when no same-runtime Agent exists,
    // including when the configured default Agent has been removed.
    const createdId = await page(() => window.agentPermissionModesFixture.snapshot.agents
      .find((agent) => agent.name === "新建模式助手")?.id);
    assert.ok(createdId, "Created Agent exists in the fixture snapshot");
    await page((id) => window.agentPermissionModesFixture.keepOnlyAgents([id]), createdId);
    await find(".settings-entity-heading h2", "新建模式助手");
    const catalogCountBeforeReverseCreate = (await catalogCalls()).length;
    await click(".settings-heading .primary-button", "新建 Agent");
    await find('[role="dialog"] h2', "新建 Agent");
    await waitOption(codexSelect, "full-access");
    await expectCatalogFor("codex", catalogCountBeforeReverseCreate, createdId, null);
    const beforeReverseAntigravity = (await catalogCalls()).length;
    await setField(runtimeSelect, "antigravity");
    await waitOption(antigravitySelect, "native-full-access");
    await expectCatalogFor("antigravity", beforeReverseAntigravity, createdId, "antigravity");
    const reverseInfo = await selectInfo(antigravitySelect);
    assert.equal(reverseInfo.value, "");
    assert.ok(reverseInfo.options.some((option) => option.value === "native-full-access"));
    assert.equal(reverseInfo.options.some((option) => option.disabled), false);
    await click('[role="dialog"] .modal-foot button', "取消");
    await modalClosed();
    verify("create Agent probes all four runtimes through any existing Agent");

    await page(() => window.agentPermissionModesFixture.restoreAgents());
    await find(".settings-entity-heading h2", "Antigravity 历史");

    // Groups: permission ceiling switches and effective permission display are retired.
    await click('[data-view="groups"]');
    await find(".settings-entity-panel");
    await find(".settings-entity-heading h2", "研发组");
    const groupDetails = await bodyText(".settings-entity-body");
    for (const removed of ["权限上限", "小组权限只收紧不放宽", "实际权限", "允许写文件", "允许执行命令", "允许访问网络", "权限取交集"]) {
      assert.equal(groupDetails.includes(removed), false, `Group details must not show ${removed}`);
    }
    await click(".settings-disclosure summary", "查看实际注入上下文");
    await find(".group-context-preview", "所在小组：研发组");
    assert.equal((await bodyText(".settings-entity-body")).includes("实际权限"), false);
    await click(".settings-entity-actions button", "编辑");
    await find('[role="dialog"] h2', "编辑小组");
    const groupModalText = await bodyText('[role="dialog"]');
    for (const removed of ["权限上限", "允许写文件", "允许执行命令", "允许访问网络"]) {
      assert.equal(groupModalText.includes(removed), false, `Group form must not show ${removed}`);
    }
    const groupLayout = await page(() => {
      const modal = document.querySelector('[role="dialog"]');
      const body = modal.querySelector(".modal-body");
      return {
        modalOverflow: modal.scrollWidth - modal.clientWidth,
        bodyOverflow: body.scrollWidth - body.clientWidth,
      };
    });
    assert.equal(groupLayout.modalOverflow, 0, "Group form modal has no horizontal overflow");
    assert.equal(groupLayout.bodyOverflow, 0, "Group form body has no horizontal overflow");
    await setField("#group-description", "更新后的研发组简介");
    const groupUpdateCountBefore = (await calls("group.update")).length;
    await click('[role="dialog"] .modal-foot button', "保存");
    await modalClosed();
    await until((count) => window.agentPermissionModesFixture.calls
      .filter((entry) => entry.method === "group.update").length > count, groupUpdateCountBefore);
    const groupUpdated = await lastCall("group.update");
    assert.equal(groupUpdated.groupId, "group-dev");
    assert.equal(groupUpdated.description, "更新后的研发组简介");
    verify("group UI retires permission ceiling toggles and displays");

    assert.deepEqual(errors, []);
    assert.deepEqual(await page(() => window.agentPermissionModesFixture.unexpected), []);
    console.log("Agent and group permission mode UI passed");
  } finally {
    win.destroy();
  }
}

function finish(code) {
  try {
    rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  } catch (error) {
    console.error(error);
    code = 1;
  }
  app.exit(code);
}

app.whenReady().then(run).then(
  () => finish(0),
  (error) => { console.error(error); finish(1); },
);
