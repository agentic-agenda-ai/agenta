const assert = require("node:assert/strict");
const run = require("./onboarding.electron.cjs");

run(async ({ win, page, click, fill, find, calls, waitFor }) => {
  const press = (css, label) => click(win, css, label);
  const see = (css, label) => find(win, css, label);
  const enter = async (css, value) => { await see(css + ":enabled"); await fill(win, css, value); };
  const read = (fn, ...args) => page(win, fn, ...args);
  await read(() => {
    const f = window.onboardingFixture;
    window.agenta = { ...window.agenta, openPath: (...args) => { f.opened = args; } };
    f.snapshot.settings.runtimeEnv.claude = { API_TOKEN: "demo", MY_VAR: "private" };
    f.snapshot.settings.runtimeConfig.claude = { sensitiveEnvKeys: ["MY_VAR"] };
    f.setRuntime("claude", { enabled: true, installSource: "managed", updateCapability: "auto_managed" });
    f.emit({ type: "bootstrap", bootstrap: f.snapshot });
    f.progress = (phase) => {
      const state = { runtime: "claude", phase, updatedAt: new Date().toISOString(),
        logs: ["fixture progress"], error: phase === "failed" ? "fixture rollback" : null };
      if (phase === "succeeded") {
        f.setRuntime("claude", { version: "2.0.0" });
        f.emit({ type: "runtimes", runtimes: f.snapshot.runtimes });
      }
      f.emit({ type: "runtimeUpdateUpdated", state });
      return state;
    };
    f.handle = (method, params, reply) => {
      const info = f.snapshot.runtimes.find((entry) => entry.kind === "claude");
      const cfg = f.snapshot.settings.runtimeConfig.claude;
      if (method === "runtime.checkUpdate") {
        reply([{ runtime: "claude", currentVersion: info.version, latestVersion: "2.0.0",
          updateAvailable: info.version !== "2.0.0", checkedAt: new Date().toISOString(),
          installSource: "managed", updateCapability: "auto_managed" }]);
      } else if (method === "runtime.detectOne") {
        const custom = (cfg.customModels ?? []).map((entry) => ({...entry, custom: true, efforts: []}));
        const updated = f.setRuntime("claude", { enabled: cfg.enabled !== false,
          models: [...info.models.filter((m) => !m.custom), ...custom] });
        f.emit({ type: "runtimes", runtimes: f.snapshot.runtimes });
        reply(updated);
      } else if (method === "runtime.update") reply(f.progress("updating"));
      else if (method === "runtime.update.cancel") reply(f.progress("cancelled"));
      else return false;
      return true;
    };
    window.confirm = () => { f.confirmed = true; return false; };
  });
  await press(".side-settings");
  await press(".settings-nav-item", "运行时与账号");
  await press(".settings-entity-row", "Claude Code");
  await see(".runtime-source-tag", "Agenta 托管");
  await press('.runtime-path-line [aria-label="在 Finder 中显示"]');
  assert.deepEqual(await read(() => window.onboardingFixture.opened), ["/fixture/claude", true]);
  await press(".runtime-heading-actions button", "重新检测");
  await waitFor(async () => (await calls(win, "runtime.detectOne")).length === 1, "targeted probe");
  assert.equal(await read(() => document.querySelectorAll(".runtime-env-value input[type=password]").length), 2);
  await press(".runtime-env-eye");
  await enter(".runtime-env-value input", "dirty");
  await see(".runtime-env-editor button:enabled", "保存并重新检测");
  await press(".settings-entity-row", "Codex");
  assert.ok(await read(() => window.onboardingFixture.confirmed));
  await see(".settings-entity-heading h2", "Claude Code");
  await read(() => { window.confirm = () => true; });
  await press(".settings-entity-row", "Codex");
  await press(".settings-entity-row", "Claude Code");
  await see(".settings-entity-heading h2", "Claude Code");
  assert.equal(await read(() => document.querySelectorAll(".runtime-custom-models").length), 1);
  await press(".runtime-custom-models button:enabled", "添加自定义模型");
  await enter('.runtime-custom-model-row input[aria-label="模型 ID"]', "org/test");
  await enter('.runtime-custom-model-row input[aria-label="显示名（可选）"]', "Custom fixture");
  await press(".runtime-custom-models button:enabled", "保存自定义模型");
  await see(".runtime-model-row", "Custom fixture");
  await press('[aria-label="移除自定义模型"]');
  await press(".runtime-custom-models button:enabled", "保存自定义模型");
  await waitFor(async () => read(() => !document.querySelector(".runtime-model-custom")), "model removal");
  await press(".runtime-update-check", "检查更新");
  const update = () => press(".runtime-update-actions button:enabled", "更新到 v2.0.0");
  await update();
  await see(".runtime-update-logs", "fixture progress");
  await press(".runtime-update-progress button", "取消");
  await see('[data-phase="cancelled"]');
  await update();
  await read(() => window.onboardingFixture.progress("failed"));
  await see(".runtime-update-error", "fixture rollback");
  await see(".runtime-version-grid", "v1.0.0");
  await update();
  await read(() => window.onboardingFixture.progress("succeeded"));
  await see('[data-phase="succeeded"]');
  await see(".runtime-metric:first-child", "v2.0.0");
  await read(() => {
    const select = document.querySelector('select[aria-label="登录方式"]');
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(select, "api-key");
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await enter('input[aria-label="ANTHROPIC_BASE_URL"]', "https://gateway.invalid");
  await enter('input[aria-label="CLAUDE_CONFIG_DIR"]', "/tmp/fixture");
  await enter('input[aria-label="API 密钥"]', "fixture-only");
  const beforeLogin = await calls(win, "settings.update");
  await press(".runtime-access-row button:enabled", "保存并验证");
  await waitFor(async () => (await calls(win, "runtime.auth.login")).length === 1, "atomic login");
  const [login] = await calls(win, "runtime.auth.login");
  assert.equal(login.anthropicBaseUrl, "https://gateway.invalid");
  assert.equal(login.configDir, "/tmp/fixture");
  assert.equal(login.apiKey, "fixture-only");
  assert.deepEqual(await calls(win, "settings.update"), beforeLogin);
  assert.equal(await read(() => document.querySelector('input[aria-label="API 密钥"]').value), "");
  await press(".runtime-enable-toggle input");
  await see(".runtime-heading-actions", "已停用");
  assert.deepEqual(await calls(win, "app.detectRuntimes"), []);
  assert.ok((await calls(win, "runtime.detectOne")).every(({ runtime }) => runtime === "claude"));
  await press(".settings-nav-item", "Agent 库");
  await press(".settings-heading .primary-button", "新建 Agent");
  await see('select[aria-labelledby="agent-runtime-label"]');
  assert.ok(await read(() => !document.querySelector('select[aria-labelledby=agent-runtime-label] option[value=claude]')));
  console.log("PASS targeted detection, update lifecycle, custom models, secrets, dirty guard and disabled picker");
}).catch((error) => { console.error(error); require("electron").app.exit(1); });
