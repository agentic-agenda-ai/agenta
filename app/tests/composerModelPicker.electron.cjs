const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { app, BrowserWindow } = require("electron");

const profile = mkdtempSync(join(tmpdir(), "agenta-model-picker-test-"));
app.setPath("userData", profile);

async function run() {
  app.dock?.hide();
  const { build } = await import("vite");
  const outDir = join(profile, "renderer");
  await build({
    root: resolve(__dirname, ".."),
    logLevel: "error",
    build: { outDir },
    plugins: [{
      name: "model-picker-fixture",
      transformIndexHtml: {
        order: "pre",
        handler: (html) => html.replace("/src/main.tsx", "/tests/composerModelPicker.fixture.tsx"),
      },
    }],
  });

  const win = new BrowserWindow({ show: false, width: 760, height: 440,
    webPreferences: { backgroundThrottling: false } });
  const consoleErrors = [];
  win.webContents.on("console-message", ({ level, message }) => {
    if (level === "error") consoleErrors.push(message);
  });
  await win.loadFile(join(outDir, "index.html"));

  const page = (fn, ...args) => win.webContents.executeJavaScript(`(async () => {
    const result = (${fn})(...${JSON.stringify(args)});
    await new Promise(requestAnimationFrame);
    return result;
  })()`);
  const reset = (props = {}) => page((props) => window.modelPickerFixture.reset(props), props);
  const click = (selector) => page((selector) => {
    const button = document.querySelector(selector);
    button.focus();
    button.click();
  }, selector);
  const tab = (name) => click(`[role="tab"][aria-label="${name}"]`);
  const search = (text) => page((text) => {
    const input = document.querySelector(".picker-search-input");
    input.focus();
    input.select();
    document.execCommand("insertText", false, text);
  }, text);
  const key = (key, init) => page((key, init) => {
    const event = new KeyboardEvent("keydown", { key, ...init, bubbles: true, cancelable: true });
    document.activeElement.dispatchEvent(event);
    return event.defaultPrevented;
  }, key, init);
  const mod = process.platform === "darwin" ? { metaKey: true } : { ctrlKey: true };
  const modelClick = (name, selector = "[role=option]") => page((name, selector) => {
    const row = [...document.querySelectorAll(".picker-model-row")]
      .find((row) => row.querySelector(".picker-model-name").textContent === name);
    const button = row.querySelector(selector);
    button.focus();
    button.click();
  }, name, selector);
  const state = () => page(() => {
    const fixture = window.modelPickerFixture;
    return {
      open: Boolean(document.querySelector(".composer-model-picker:popover-open")),
      searchFocused: document.activeElement.matches(".picker-search-input"),
      focusedEffort: document.activeElement.dataset.effortLevel,
      descendant: document.querySelector(".picker-search-input")?.getAttribute("aria-activedescendant"),
      rows: [...document.querySelectorAll(".picker-model-row")].map((row) => ({
        name: row.querySelector(".picker-model-name").textContent,
        id: row.querySelector("[role=option]").id,
        selected: row.querySelector("[role=option]").getAttribute("aria-selected") === "true",
        disabled: row.querySelector("[role=option]").disabled,
        reason: row.querySelector(".picker-model-reason")?.textContent,
        source: row.querySelector(".picker-model-runtime-tag")?.textContent,
        highlighted: row.hasAttribute("data-highlighted"),
      })),
      effortModel: document.querySelector(".picker-effort-model")?.textContent,
      effortStatus: document.querySelector(".picker-effort-list [role=status]")?.textContent,
      levels: [...document.querySelectorAll("[data-effort-level]")].map((button) => button.dataset.effortLevel),
      speeds: [...document.querySelectorAll(".picker-speed-segment")].map((button) => button.disabled),
      saveDisabled: document.querySelector(".picker-footer-action")?.disabled,
      calls: fixture.calls,
      saves: fixture.saves,
      permissions: fixture.permissionCalls,
    };
  });
  const failures = [];
  const check = async (name, exercise) => {
    try {
      await exercise();
      console.log(`PASS ${name}`);
    } catch (error) {
      failures.push(name);
      console.error(`FAIL ${name}\n`, error);
    }
  };

  try {
    await check("global search matches a provider and model alias and Enter picks the exact result", async () => {
      await reset();
      await search("flash AICOLATE  dsh");
      assert.deepEqual((await state()).rows.map(({ source, name }) => [source, name]), [["aicolate", "DeepSeek-V4.1-Flash"]]);
      await search("Nova");
      const before = await state();
      assert.equal(before.rows[0].name, "Nova");
      assert.equal(before.effortModel, "Nova Plus");
      await key("Enter");
      const after = await state();
      assert.deepEqual(after.calls, [{ runtime: "codex", modelId: "nova", effort: "medium", fast: false }]);
      assert.equal(after.focusedEffort, "medium");
      assert.equal(after.open, true);
    });

    await check("missing favorites keep their slot across refresh, edits, and reopening", async () => {
      await page(() => {
        const { dshId, models, reset } = window.modelPickerFixture;
        reset({ models: models.filter((model) => model.runtime !== "dsh") }, [
          { runtime: "dsh", modelId: dshId }, { runtime: "codex", modelId: "nova" },
        ]);
      });
      await tab("常用模型");
      assert.deepEqual((await state()).rows.map(({ name, disabled }) => [name, disabled]), [["DeepSeek-V4.1-Flash", true], ["Nova", false]]);
      assert.equal(await key("1", mod), true);
      assert.deepEqual((await state()).calls, []);
      assert.equal(await key("2", mod), true);
      assert.equal((await state()).calls.at(-1).modelId, "nova");

      await tab("Codex");
      await modelClick("Minimal", ".picker-star-btn");
      await page(() => window.modelPickerFixture.reopen());
      await tab("常用模型");
      assert.deepEqual((await state()).rows.map((row) => row.name), ["DeepSeek-V4.1-Flash", "Nova", "Minimal"]);
      await page(() => window.modelPickerFixture.update({ models: window.modelPickerFixture.models }));
      assert.equal((await state()).rows[0].disabled, false);
      assert.equal(await key("1", mod), true);
      assert.equal((await state()).calls.at(-1).runtime, "dsh");

      await page(() => {
        const { models, update } = window.modelPickerFixture;
        update({ models: models.filter((model) => model.runtime !== "dsh") });
      });
      await modelClick("DeepSeek-V4.1-Flash", ".picker-star-btn");
      assert.deepEqual((await state()).rows.map((row) => row.name), ["Nova", "Minimal"]);
      assert.equal((await state()).searchFocused, true);
    });

    await check("highlight follows runtime and model ID through reorder and recovers after removal", async () => {
      await reset();
      await search("Nova");
      await key("ArrowDown");
      const before = await state();
      assert.equal(before.rows.find((row) => row.highlighted).name, "Nova Gemini");
      assert.equal(before.descendant, before.rows.find((row) => row.highlighted).id);
      await page(() => {
        const { models, update } = window.modelPickerFixture;
        update({ models: [...models].reverse() });
      });
      const reordered = await state();
      assert.equal(reordered.rows.find((row) => row.highlighted).name, "Nova Gemini");
      assert.equal(reordered.descendant, before.descendant);
      await key("Enter");
      assert.equal((await state()).calls.at(-1).runtime, "antigravity");
      await page(() => {
        const { models, update } = window.modelPickerFixture;
        update({ models: models.filter((model) => model.runtime !== "antigravity") });
        document.querySelector(".picker-search-input").focus();
      });
      assert.equal((await state()).rows.find((row) => row.highlighted).name, "Nova");
      await key("ArrowUp");
      assert.equal((await state()).rows.find((row) => row.highlighted).name, "Nova Plus");
    });

    await check("an absent active model stays named and cannot borrow effort, speed, or workspace defaults", async () => {
      await page(() => {
        const { models, reset } = window.modelPickerFixture;
        reset({ models: models.filter((model) => model.id !== "nova-plus"), codexFast: true });
      });
      const missing = await state();
      assert.equal(missing.effortModel, "nova-plus");
      assert.equal(missing.effortStatus, "当前不可用");
      assert.equal(missing.rows.find((row) => row.selected).disabled, true);
      assert.deepEqual(missing.levels, []);
      assert.deepEqual(missing.speeds, []);
      assert.equal(missing.saveDisabled, true);
      await click(".picker-footer-action");
      await search("Nova Gemini");
      const filtered = await state();
      assert.equal(filtered.effortModel, "nova-plus");
      assert.deepEqual(filtered.calls, []);
      assert.deepEqual(filtered.saves, []);

      await page(() => window.modelPickerFixture.update({ models: window.modelPickerFixture.models }));
      const recovered = await state();
      assert.equal(recovered.effortModel, "Nova Plus");
      assert.deepEqual(recovered.levels, ["low", "high"]);
      await click(".picker-footer-action");
      assert.deepEqual((await state()).saves, [["codex", "nova-plus", "high"]]);
    });

    await check("keyboard and pointer respect connection, runtime readiness, and turn restrictions", async () => {
      await reset({ runtimeBusy: true });
      await search("Nova");
      assert.match((await state()).rows.find((row) => row.name === "Nova Gemini").reason, /回合/);
      await key("ArrowDown");
      assert.equal((await state()).rows.find((row) => row.highlighted).name, "Nova Plus");
      await modelClick("Nova Gemini");
      assert.deepEqual((await state()).calls, []);
      await key("Enter");
      assert.equal((await state()).calls.at(-1).runtime, "codex");

      await page(() => {
        const { runtimes, reset } = window.modelPickerFixture;
        reset({ runtimes: runtimes.map((runtime) => runtime.kind === "antigravity" ? { ...runtime, adapterReady: false } : runtime) });
      });
      await search("Gemini");
      assert.equal((await state()).rows[0].reason, "运行时当前不可用");
      assert.equal(await key("Enter"), true);
      await page(() => window.modelPickerFixture.update({ connected: false }));
      await search("Nova Plus");
      assert.equal((await state()).rows[0].reason, "连接恢复后可用");
      await key("Enter");
      assert.deepEqual((await state()).calls, []);

      await reset({ activeRuntime: "antigravity", activeModelId: "nova", sessionRuntime: "antigravity", runtimeBusy: true });
      assert.equal((await state()).rows[0].reason, "当前回合结束后可用");
      await key("Enter");
      assert.deepEqual((await state()).calls, []);
    });

    await check("rail navigation returns to search and IME and modified keys keep their native behavior", async () => {
      await reset();
      await tab("Codex");
      assert.equal((await state()).searchFocused, true);
      assert.equal(await key("ArrowRight", { shiftKey: true }), false);
      assert.equal(await key("ArrowRight"), true);
      assert.equal((await state()).focusedEffort, "high");
      await key("ArrowLeft");
      assert.equal((await state()).searchFocused, true);

      await search("Minimal");
      for (const init of [{ isComposing: true }, { keyCode: 229 }]) {
        assert.equal(await key("Enter", init), false);
        assert.equal(await key("Escape", init), false);
      }
      assert.equal(await key("Enter", { shiftKey: true }), false);
      assert.deepEqual((await state()).calls, []);
      assert.equal((await state()).open, true);
      await key("Enter");
      assert.equal((await state()).calls.at(-1).modelId, "minimal");
      assert.equal((await state()).searchFocused, true);
      assert.equal(await key("ArrowRight"), false);
      assert.equal(await key("Escape"), true);
      assert.equal((await state()).open, false);
    });

    await check("stale fast mode stays hidden without a fast-capable catalog model", async () => {
      const checkedSpeeds = () => page(() => [...document.querySelectorAll(".picker-speed-segment")]
        .map((button) => button.getAttribute("aria-checked") === "true"));

      await reset({ activeModelId: "nova", activeEffort: "medium", codexFast: true });
      assert.deepEqual((await state()).levels, ["medium"]);
      assert.deepEqual((await state()).speeds, []);
      assert.deepEqual((await state()).calls, []);
      await page(() => window.modelPickerFixture.update({ busy: true }));
      assert.deepEqual((await state()).speeds, []);
      assert.deepEqual((await state()).calls, []);
      await page(() => window.modelPickerFixture.update({ busy: false }));
      assert.deepEqual((await state()).speeds, []);
      assert.deepEqual((await state()).calls, []);

      await reset({ activeModelId: "nova-plus", activeEffort: "high", codexFast: true });
      assert.deepEqual((await state()).speeds, [false, false]);
      assert.deepEqual(await checkedSpeeds(), [false, true]);
      await click('.picker-speed-segment:first-child');
      assert.deepEqual((await state()).calls, [{ runtime: "codex", modelId: "nova-plus", effort: "high", fast: false }]);
      assert.deepEqual(await checkedSpeeds(), [true, false]);
      await page(() => window.modelPickerFixture.update({ busy: true }));
      await page(() => window.modelPickerFixture.update({ busy: false }));
      assert.deepEqual(await checkedSpeeds(), [false, true]);
      await reset({ activeModelId: "nova-plus", activeEffort: "high", codexFast: false });
      assert.deepEqual(await checkedSpeeds(), [true, false]);
      await click('.picker-speed-segment:last-child');
      assert.deepEqual((await state()).calls, [{ runtime: "codex", modelId: "nova-plus", effort: "high", fast: true }]);
      assert.deepEqual(await checkedSpeeds(), [false, true]);
    });

    await check("permission controls keep the caller's allowed modes and disabled state", async () => {
      await reset({ runtimeBusy: true, permissionDisabled: false });
      await click("[data-composer-permissions-trigger]");
      const choices = await page(() => [...document.querySelectorAll('[role=menuitemradio]')]
        .map((item) => [item.getAttribute("aria-label"), item.getAttribute("aria-disabled")]));
      assert.deepEqual(choices.map(([label]) => label), ["Ask first", "Read only", "Full access"]);
      assert.equal(choices[2][1], "true");
      await click('[role=menuitemradio][aria-label="Read only"]');
      assert.deepEqual((await state()).permissions, ["read-only"]);
      assert.deepEqual((await state()).calls, []);
      await page(() => window.modelPickerFixture.update({ permissionDisabled: true }));
      assert.equal(await page(() => document.querySelector("[data-composer-permissions-trigger]").disabled), true);
    });

    await check("running permission previews keep the original pointer target", async () => {
      for (const mode of ["", "default", "on-request"]) {
        await reset({ runtimeBusy: true, permissionDisabled: false, activePermissionMode: mode });
        await click("[data-composer-permissions-trigger]");
        const geometry = () => page(async () => {
          const menu = document.querySelector("[data-composer-permissions]");
          await Promise.all(menu.closest("[data-slot=menu-popup]").getAnimations().map((a) => a.finished));
          await new Promise(requestAnimationFrame);
          const target = menu.querySelector('[aria-label="Read only"]');
          const { x, y, width, height } = target.getBoundingClientRect();
          return { x: x + width / 2, y: y + height / 2, height: menu.offsetHeight };
        });
        const before = await geometry();
        await page(() => document.querySelector('[role=menuitemradio][aria-label="Read only"]')
          .dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" })));
        assert.match(await page(() => document.querySelector("[data-permission-preview]").innerText), /Read-only access/);
        assert.deepEqual(await geometry(), before, `preview moved for ${mode || "unrecorded"}`);
        await page(() => document.querySelector('[role=menuitemradio][aria-label="Read only"]').focus());
        await key("ArrowLeft");
        await page(() => {
          // Hidden Electron windows move activeElement without emitting focusin.
          if (!document.hasFocus()) document.activeElement.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
        });
        assert.match(await page(() => document.querySelector("[data-permission-preview]").innerText), /Requires approval/);
        assert.deepEqual(await geometry(), before, "keyboard focus moved the menu");
        assert.deepEqual((await state()).permissions, []);
        await page(({ x, y }) => document.elementFromPoint(x, y).click(), before);
        assert.deepEqual((await state()).permissions, ["read-only"]);
      }
    });

    assert.deepEqual(consoleErrors, [], "renderer console errors");
    assert.deepEqual(failures, [], "model picker scenarios");
    console.log("Composer model picker: 9 scenarios passed");
  } finally {
    win.destroy();
  }
}

app.whenReady().then(run).then(
  () => { rmSync(profile, { recursive: true, force: true }); app.exit(0); },
  (error) => { console.error(error); rmSync(profile, { recursive: true, force: true }); app.exit(1); },
);
