const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { app, BrowserWindow } = require("electron");

const profile = mkdtempSync(join(tmpdir(), "agenta-session-agent-continuation-"));
app.setPath("userData", profile);

async function run() {
  app.dock?.hide();
  process.env.NODE_ENV = "production";
  const { build } = await import("vite");
  const outDir = join(profile, "renderer");
  await build({
    root: resolve(__dirname, ".."),
    logLevel: "error",
    build: { outDir },
    plugins: [{
      name: "session-agent-continuation-fixture",
      transformIndexHtml: {
        order: "pre",
        handler: (html) => html.replace("/src/main.tsx", "/tests/sessionAgentContinuation.fixture.tsx"),
      },
    }],
  });

  const win = new BrowserWindow({
    show: false,
    width: 980,
    height: 760,
    webPreferences: { backgroundThrottling: false },
  });
  const errors = [];
  win.webContents.on("console-message", ({ level, message }) => {
    if (level === "error") errors.push(message);
  });

  try {
    await win.loadFile(join(outDir, "index.html"));
    const page = (fn, ...args) => win.webContents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`);
    const until = async (fn, ...args) => {
      for (let attempt = 0; attempt < 200; attempt += 1) {
        if (await page(fn, ...args)) return;
        await delay(20);
      }
      assert.fail(`Expected ${fn} ${JSON.stringify(args)}\n${await page(() => document.body.innerText)}\n${errors.join("\n")}`);
    };
    const frame = () => page(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    const optionsOf = (selector) => page((selector) => {
      const select = document.querySelector(selector);
      if (!select) return null;
      return [...select.options].map((option) => ({
        value: option.value,
        label: option.textContent.trim(),
        disabled: option.disabled,
      }));
    }, selector);
    const textOf = (selector) => page((selector) => document.querySelector(selector)?.textContent.trim() ?? null, selector);
    const selectOption = (selector, value) => page((selector, value) => {
      const select = document.querySelector(selector);
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    }, selector, value);
    const calls = (method) => page((method) => window.continuationFixture.calls
      .filter((entry) => entry.method === method).map((entry) => entry.params), method);
    const configurationGeometry = () => page(() => {
      const box = document.querySelector(".session-agent-continuation");
      const copy = document.querySelector(".session-agent-continuation-copy");
      const select = document.querySelector(".session-agent-continuation-select");
      if (!box || !copy || !select) return null;
      const boxRect = box.getBoundingClientRect();
      const copyRect = copy.getBoundingClientRect();
      const selectRect = select.getBoundingClientRect();
      const style = getComputedStyle(box);
      return {
        viewport: { width: innerWidth, height: innerHeight },
        box: { left: boxRect.left, right: boxRect.right, top: boxRect.top, bottom: boxRect.bottom,
          width: boxRect.width, height: boxRect.height, scrollWidth: box.scrollWidth, clientWidth: box.clientWidth },
        copy: { left: copyRect.left, right: copyRect.right, top: copyRect.top, bottom: copyRect.bottom },
        select: { left: selectRect.left, right: selectRect.right, top: selectRect.top, bottom: selectRect.bottom,
          width: selectRect.width, height: selectRect.height },
        display: style.display,
        overflowWrap: getComputedStyle(copy).overflowWrap,
      };
    });
    const assertGeometry = async () => {
      await frame();
      const geometry = await configurationGeometry();
      assert.ok(geometry, "continuation container should be laid out");
      assert.ok(geometry.box.left >= 0 && geometry.box.right <= geometry.viewport.width + 1,
        `continuation must stay inside the viewport: ${JSON.stringify(geometry)}`);
      assert.ok(geometry.box.scrollWidth <= geometry.box.clientWidth + 1,
        `continuation must not overflow horizontally: ${JSON.stringify(geometry)}`);
      assert.ok(geometry.select.left >= geometry.box.left - 1 && geometry.select.right <= geometry.box.right + 1,
        `selector must stay inside its container: ${JSON.stringify(geometry)}`);
      assert.ok(geometry.select.top >= geometry.box.top - 1 && geometry.select.bottom <= geometry.box.bottom + 1,
        `selector must stay vertically inside its container: ${JSON.stringify(geometry)}`);
      assert.equal(geometry.display, "flex");
      assert.equal(geometry.overflowWrap, "anywhere");
      const copy = geometry.copy;
      const select = geometry.select;
      const overlaps = !(copy.right <= select.left + 1 || select.right <= copy.left + 1 ||
        copy.bottom <= select.top + 1 || select.bottom <= copy.top + 1);
      assert.equal(overlaps, false, `notice and selector must not overlap: ${JSON.stringify(geometry)}`);
      assert.ok(geometry.box.height >= geometry.select.height, "container height must contain the selector");
    };

    await until(() => document.querySelector("#connection")?.textContent === "online");
    await until(() => Boolean(document.querySelector(".session-agent-continuation")));

    // Archived session whose original Agent was deleted: show fallback notice and only real active agents.
    assert.equal(await textOf(".session-agent-continuation-copy"), "原 Agent 已移除，选择其他 Agent 可继续此对话");
    assert.equal(await page(() => Boolean(document.querySelector(".standalone-archive-message"))), false);
    assert.equal(await page(() => Boolean(document.querySelector('[data-composer-input="true"]'))), false,
      "archived session without a usable Agent must not expose the composer");
    const deletedOptions = await optionsOf(".session-agent-continuation-select");
    const optionValues = deletedOptions.map((option) => option.value);
    const optionLabels = deletedOptions.map((option) => option.label).join(" | ");
    assert.ok(optionValues.includes("primary") && optionValues.includes("alternate"),
      `active Agents must be selectable: ${optionValues}`);
    assert.equal(optionValues.includes("retired"), false, "archived Agents are never selectable");
    assert.equal(optionValues.includes("legacy"), false, "deleted Agents are never fabricated as options");
    assert.match(optionLabels, /Active Agent/);
    assert.match(optionLabels, /Another Agent/);
    assert.doesNotMatch(optionLabels, /Retired Agent/);
    assert.doesNotMatch(optionLabels, /Legacy Agent/);
    await assertGeometry();

    // Narrow layout keeps the selector inside the card and wraps without overlap.
    win.setSize(420, 700);
    await until(() => innerWidth <= 460);
    await assertGeometry();
    assert.ok(await page(() => {
      const copy = document.querySelector(".session-agent-continuation-copy").getBoundingClientRect();
      const select = document.querySelector(".session-agent-continuation-select").getBoundingClientRect();
      return select.top >= copy.bottom - 1;
    }), "narrow layout wraps the selector below the notice");
    win.setSize(980, 760);
    await until(() => innerWidth >= 900);

    // Switching to a real active Agent reuses session.configureTarget and restores the composer.
    await selectOption(".session-agent-continuation-select", "primary");
    await until(() => window.continuationFixture.calls.some((entry) =>
      entry.method === "session.configureTarget" && entry.params.agentId === "primary"));
    assert.deepEqual((await calls("session.configureTarget")).at(-1), {
      sessionId: "archived-deleted",
      agentId: "primary",
      runtime: "fake",
      model: "fake-smart",
    });
    await until(() => !document.querySelector(".session-agent-continuation"));
    await until(() => Boolean(document.querySelector('[data-composer-input="true"]')));
    await until(() => document.querySelector(".composer-agent-trigger")?.textContent.includes("Active Agent"));
    assert.equal(await page(() => Boolean(document.querySelector(".standalone-archive-message"))), false);
    console.log("PASS archived session with deleted Agent selects a real active Agent and restores the composer");

    // Archived original Agent is labelled as archived and is not offered as a replacement.
    await page(() => window.continuationFixture.selectSession("archived-retired"));
    await until(() => document.querySelector(".session-agent-continuation-copy")?.textContent.includes("Retired Agent"));
    assert.equal(await textOf(".session-agent-continuation-copy"),
      "原 Agent「Retired Agent」已归档，选择其他 Agent 可继续此对话");
    const retiredOptions = await optionsOf(".session-agent-continuation-select");
    assert.equal(retiredOptions.some((option) => option.value === "retired" || option.label.includes("Retired Agent")), false);
    assert.equal(await page(() => Boolean(document.querySelector('[data-composer-input="true"]'))), false);
    await selectOption(".session-agent-continuation-select", "alternate");
    await until(() => window.continuationFixture.calls.some((entry) =>
      entry.method === "session.configureTarget" && entry.params.sessionId === "archived-retired"
        && entry.params.agentId === "alternate"));
    await until(() => document.querySelector(".composer-agent-trigger")?.textContent.includes("Another Agent"));
    console.log("PASS archived original Agent is labelled and excluded from replacement options");

    // Active session with a deleted Agent keeps its transcript, shows the snapshot label, and blocks sending until switched.
    await page(() => window.continuationFixture.selectSession("active-missing"));
    await until(() => document.querySelector(".session-agent-continuation-copy")?.textContent.includes("原 Agent 已移除"));
    await until(() => Boolean(document.querySelector('[data-composer-input="true"]')));
    await until(() => document.querySelector(".composer-agent-trigger")?.textContent.includes("Legacy Agent（已删除）"));
    assert.equal(await page(() => document.querySelector('[data-composer-input="true"]').getAttribute("data-placeholder")),
      "请先选择其他 Agent 继续此对话");
    await until(() => document.querySelector('[data-composer-input="true"]')?.getAttribute("aria-disabled") === "false");
    await page(async () => {
      const input = document.querySelector('[data-composer-input="true"]');
      input.focus();
      const range = document.createRange();
      range.selectNodeContents(input);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
      await new Promise((resolve) => setTimeout(resolve, 10));
      document.execCommand("insertText", false, "Draft for the missing Agent");
    });
    await until(() => document.querySelector('[data-composer-input="true"]')?.getAttribute("data-markdown-value") === "Draft for the missing Agent");
    assert.equal(await page(() => document.querySelector(".send-button")?.disabled), true,
      "sending stays blocked while the original Agent is unavailable");
    assert.equal((await calls("session.send")).length, 0);
    await assertGeometry();
    await selectOption(".session-agent-continuation-select", "primary");
    await until(() => !document.querySelector(".session-agent-continuation"));
    await until(() => document.querySelector(".composer-agent-trigger")?.textContent.includes("Active Agent"));
    await until(() => document.querySelector(".send-button")?.disabled === false);
    await page(() => document.querySelector(".send-button").click());
    await until(() => window.continuationFixture.sent.length === 1);
    assert.equal(await page(() => window.continuationFixture.sent[0].sessionId), "active-missing");
    console.log("PASS active session snapshot label, blocked send, and continued send after switching Agent");

    // Selectors outside the excluded views hide archived entries while keeping a disabled archived current value.
    await page(() => window.continuationFixture.setMode("project"));
    await until(() => Boolean(document.querySelector("#personal-project-group")));
    const projectOptions = await optionsOf("#personal-project-group");
    assert.ok(projectOptions.some((option) => option.value === "active-group" && !option.disabled));
    assert.ok(projectOptions.some((option) => option.value === "agent:primary" && !option.disabled));
    assert.equal(projectOptions.some((option) => option.value === "agent:retired"), false);
    assert.equal(projectOptions.some((option) => option.label.includes("Retired Agent")), false);
    const archivedProjectGroup = projectOptions.find((option) => option.value === "archived-group");
    assert.equal(archivedProjectGroup?.label, "Retired Group（已归档）");
    assert.equal(archivedProjectGroup?.disabled, true);
    await until(() => document.querySelector(".personal-project-form")?.textContent.includes("当前小组已归档"));
    await assertSelectorGeometry("#personal-project-group");
    console.log("PASS personal project selector hides archived Agents and labels the archived current group");

    await page(() => window.continuationFixture.setMode("routine"));
    await until(() => Boolean(document.querySelector('select[id$="-executor"]')));
    const executorOptions = await optionsOf('select[id$="-executor"]');
    assert.ok(executorOptions.some((option) => option.value === "group:active-group" && !option.disabled));
    assert.ok(executorOptions.some((option) => option.value === "agent:primary" && !option.disabled));
    assert.equal(executorOptions.some((option) => option.value === "agent:retired"), false);
    assert.equal(executorOptions.some((option) => option.label.includes("Retired Agent")), false);
    const archivedRoutineGroup = executorOptions.find((option) => option.value === "group:archived-group");
    assert.equal(archivedRoutineGroup?.label, "Retired Group（已归档）");
    assert.equal(archivedRoutineGroup?.disabled, true);
    await until(() => document.body.innerText.includes("定时任务的小组已归档"));
    console.log("PASS routine selector hides archived Agents and labels/blocks the archived current group");

    assert.deepEqual(await page(() => window.continuationFixture.unexpected), []);
    assert.deepEqual(errors, []);

    async function assertSelectorGeometry(selector) {
      const geometry = await page((selector) => {
        const select = document.querySelector(selector);
        const dialog = select?.closest('[role="dialog"]')
          ?? document.querySelector('.modal[role="dialog"]');
        if (!select || !dialog) return null;
        const selectRect = select.getBoundingClientRect();
        const dialogRect = dialog.getBoundingClientRect();
        return {
          selectVisible: select.checkVisibility({ visibilityProperty: true }),
          inside: selectRect.left >= dialogRect.left - 1 && selectRect.right <= dialogRect.right + 1 &&
            selectRect.top >= dialogRect.top - 1 && selectRect.bottom <= dialogRect.bottom + 1,
          selectScroll: select.scrollWidth <= select.clientWidth + 1,
          width: selectRect.width,
          height: selectRect.height,
        };
      }, selector);
      assert.ok(geometry, `selector ${selector} should be visible in a real dialog`);
      assert.equal(geometry.selectVisible, true);
      assert.equal(geometry.inside, true, `selector ${selector} must stay inside its dialog: ${JSON.stringify(geometry)}`);
      assert.equal(geometry.selectScroll, true);
      assert.ok(geometry.width > 40 && geometry.height >= 20);
    }
  } finally {
    win.destroy();
  }
}

app.whenReady().then(run).then(
  () => { rmSync(profile, { recursive: true, force: true }); app.exit(0); },
  (error) => { console.error(error); rmSync(profile, { recursive: true, force: true }); app.exit(1); },
);
