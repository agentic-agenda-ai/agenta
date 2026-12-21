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
      if (method === "runtime.protocolDiagnostics") {
        reply(info.protocolDiagnostics);
      } else if (method === "runtime.clearProtocolDiagnostics") {
        info.protocolDiagnostics = [];
        reply([]);
      } else if (method === "runtime.checkUpdate") {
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
  assert.equal(await read(() => document.querySelector(".runtime-drift") === null), true);
  await read(() => {
    const f = window.onboardingFixture;
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      writeText: async text => { f.diagnosticCopy = JSON.parse(text); },
    } });
    f.setRuntime("claude", { protocolDiagnostics: [{
      category: "unhandled_session_update", symbol: "acp.sessionUpdate.future",
      count: 5, runtimeVersion: "1.0.0", firstSeenAt: "2026-12-20", lastSeenAt: "2026-12-21",
    }] });
    f.emit({ type: "runtimes", runtimes: f.snapshot.runtimes });
  });
  await press(".runtime-drift summary", "检测到 1 项");
  await see(".runtime-drift li", "5 次");
  assert.ok(await read(() => {
    const row = document.querySelector(".runtime-drift li");
    return row.innerText.includes("acp.sessionUpdate.future") && row.innerText.includes("1.0.0")
      && row.clientHeight > 0 && row.scrollWidth <= row.clientWidth + 1;
  }));
  await press(".runtime-drift button", "复制 JSON");
  await waitFor(() => read(() => window.onboardingFixture.diagnosticCopy?.protocolDiagnostics[0].count === 5), "copy diagnostics");
  await press(".runtime-drift button", "清除本次记录");
  await waitFor(() => read(() => !document.querySelector(".runtime-drift")), "clear diagnostics");
  await read(() => { delete navigator.clipboard; });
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

  // Real bug sample: npm installed @openai/codex, but the platform dependency
  // @openai/codex-darwin-arm64 is missing. Detection finds the CLI path, yet
  // reports available=false/adapterReady=false with the failure reason.
  const codexPath = "/opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js";
  const codexFailure = "Codex CLI 检测失败：Error: Missing optional dependency @openai/codex-darwin-arm64. Reinstall Codex";
  await read((codexPath, codexFailure) => {
    const f = window.onboardingFixture;
    const now = new Date().toISOString();
    f.snapshot.sessions.push({
      id: "running-codex-session",
      todoId: null,
      agentId: "assistant",
      groupId: null,
      membershipId: null,
      workspaceId: null,
      worktreePath: null,
      branch: null,
      baseBranch: null,
      runtime: "codex",
      model: "gpt-5-codex",
      effort: "medium",
      status: "running",
      title: "Running Codex session",
      nativeSessionId: null,
      turnId: "turn-1",
      pendingApproval: null,
      unread: false,
      eventCount: 1,
      createdAt: now,
      updatedAt: now,
      lastEventAt: null,
      defaultApprovalReviewer: "user",
    });
    f.snapshot.codexAccounts = [{
      id: "work",
      name: "工作账号",
      home: "/fixture/work-codex",
      checkedAt: now,
      runtime: {
        kind: "codex",
        name: "Codex",
        enabled: true,
        available: true,
        adapterReady: true,
        loggedIn: true,
        authStatus: null,
        path: codexPath,
        version: "codex-cli 0.178.0",
        detail: "账号缓存已就绪",
        diagnosticError: null,
        installSource: "npm_global",
        updateCapability: "package_manager",
        models: [],
        capabilities: {},
        checkedAt: now,
      },
    }];
    f.confirmAnswer = false;
    f.confirmCount = 0;
    window.confirm = (message) => {
      f.confirmMessage = message;
      f.confirmCount += 1;
      return Boolean(f.confirmAnswer);
    };
    f.setRuntime("codex", {
      enabled: true,
      available: false,
      adapterReady: false,
      loggedIn: false,
      authStatus: null,
      path: codexPath,
      version: null,
      detail: codexFailure,
      diagnosticError: codexFailure,
      installSource: "npm_global",
      updateCapability: "package_manager",
      models: [],
      checkedAt: now,
    });
    f.emit({ type: "bootstrap", bootstrap: f.snapshot });
    f.handle = (method, params, reply) => {
      const info = f.snapshot.runtimes.find((entry) => entry.kind === "codex");
      if (method === "runtime.checkUpdate") {
        reply([{
          runtime: "codex",
          currentVersion: null,
          latestVersion: "0.179.0",
          // A stale pre-failure check still claimed an update was available.
          updateAvailable: true,
          checkedAt: new Date(Date.now() - 60_000).toISOString(),
          installSource: info.installSource,
          updateCapability: info.updateCapability,
          command: info.updateCapability === "package_manager"
            ? "npm install -g --no-audit --no-fund @openai/codex@0.179.0"
            : null,
        }]);
      } else if (method === "runtime.detectOne") {
        if (params.accountId) {
          const account = f.snapshot.codexAccounts.find((entry) => entry.id === params.accountId);
          account.checkedAt = new Date(Date.now() + 2_000).toISOString();
          reply(account.runtime);
        } else {
          const updated = f.setRuntime("codex", {
            enabled: true,
            available: true,
            adapterReady: true,
            loggedIn: true,
            authStatus: null,
            path: codexPath,
            version: "codex-cli 0.179.0",
            detail: "已登录，支持流式输出、审批和打断。",
            diagnosticError: null,
            installSource: "npm_global",
            updateCapability: "package_manager",
            models: [],
            checkedAt: new Date(Date.now() + 2_000).toISOString(),
          });
          f.emit({ type: "runtimes", runtimes: f.snapshot.runtimes });
          reply(updated);
        }
      } else if (method === "runtime.update") {
        f.updateParams = params;
        reply({
          runtime: "codex",
          phase: "checking",
          action: params.action,
          targetVersion: params.targetVersion ?? null,
          logs: [],
          error: null,
          updatedAt: new Date().toISOString(),
        });
      } else return false;
      return true;
    };
  }, codexPath, codexFailure);
  await press(".settings-nav-item", "运行时与账号");
  await press(".settings-entity-row", "Codex");
  await see(".settings-entity-heading h2", "Codex");
  await see(".runtime-update-card", "安装已损坏");
  await see(".runtime-update-card", "Missing optional dependency @openai/codex-darwin-arm64");
  await see(".runtime-update-actions button", "修复安装");
  await see(".runtime-heading-actions .settings-status", "已损坏");
  await see(".settings-entity-row[aria-pressed=true] .settings-status", "已损坏");
  await see(".runtime-source-tag", "npm 全局");
  assert.equal(await read(() => document.querySelector(".runtime-update-card").innerText.includes("有可用更新")), false);
  assert.equal(await read(() => document.querySelectorAll(".runtime-update-badge").length), 0);
  assert.equal(await read(() => document.querySelector(".runtime-update-card").innerText.includes("请先手动安装此运行时")), false);
  assert.equal(await read(() => document.querySelector(".runtime-command-line")), null);
  assert.equal(await read(() => document.querySelector(".runtime-update-card").innerText.includes("npm install -g")), false);

  // Multi-account: the install card follows the global base runtime even when
  // the selected account has a stale healthy probe cached.
  await read(() => {
    const select = document.querySelector(".codex-account-select");
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(select, "work");
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await waitFor(async () => read(() => document.querySelector(".codex-account-select")?.value === "work"), "account selection");
  await see(".runtime-update-card", "安装已损坏");
  await see(".runtime-update-card", "Missing optional dependency @openai/codex-darwin-arm64");
  await see(".runtime-update-actions button", "修复安装");
  await see(".settings-entity-row[aria-pressed=true] .settings-status", "已损坏");
  const brokenLayout = await read(() => {
    const card = document.querySelector(".runtime-update-card");
    const reason = card.querySelector(".runtime-broken-summary .runtime-diagnostic-error");
    const button = [...card.querySelectorAll(".runtime-update-actions button")]
      .find((node) => node.textContent.trim() === "修复安装");
    const cardRect = card.getBoundingClientRect();
    const reasonRect = reason.getBoundingClientRect();
    const buttonRect = button.getBoundingClientRect();
    return {
      cardFits: card.scrollWidth <= card.clientWidth + 1,
      reasonVisible: reasonRect.width > 0 && reasonRect.height > 0 &&
        reasonRect.left >= cardRect.left && reasonRect.right <= cardRect.right + 1,
      buttonVisible: buttonRect.width > 0 && buttonRect.height > 0 &&
        buttonRect.left >= cardRect.left && buttonRect.right <= cardRect.right + 1,
    };
  });
  assert.deepEqual(brokenLayout, { cardFits: true, reasonVisible: true, buttonVisible: true });

  await see(".runtime-update-guard", "1 个会话正在运行");
  const beforeRepair = (await calls(win, "runtime.update")).length;
  await press(".runtime-update-actions button", "修复安装");
  assert.equal(await read(() => window.onboardingFixture.confirmCount), 1);
  assert.ok((await read(() => window.onboardingFixture.confirmMessage)).includes("1 个会话正在运行"));
  assert.equal((await calls(win, "runtime.update")).length, beforeRepair);
  await read(() => { window.onboardingFixture.confirmAnswer = true; });
  await press(".runtime-update-actions button", "修复安装");
  await waitFor(async () => (await calls(win, "runtime.update")).length === beforeRepair + 1, "repair install");
  assert.equal(await read(() => window.onboardingFixture.confirmCount), 2);
  const [repair] = (await calls(win, "runtime.update")).slice(-1);
  assert.deepEqual(repair, { runtime: "codex", action: "install", targetVersion: "0.179.0" });

  await read(() => {
    const f = window.onboardingFixture;
    f.failureAt = new Date().toISOString();
    f.emit({
      type: "runtimeUpdateUpdated",
      state: {
        runtime: "codex",
        phase: "failed",
        action: "install",
        targetVersion: "0.179.0",
        logs: ["npm install succeeded", "codex --version failed"],
        error: "Codex CLI 检测失败：缺少平台依赖",
        updatedAt: f.failureAt,
      },
    });
  });
  await see(".runtime-update-phase", "失败");
  await see(".runtime-update-error", "缺少平台依赖");

  // A cached runtime snapshot that merely matches the target version cannot
  // hide the failure; only a later re-detection can.
  await read(() => {
    const f = window.onboardingFixture;
    f.setRuntime("codex", {
      available: true,
      adapterReady: true,
      loggedIn: true,
      version: "codex-cli 0.179.0",
      detail: "已登录，支持流式输出、审批和打断。",
      diagnosticError: null,
      checkedAt: new Date(Date.parse(f.failureAt) - 1_000).toISOString(),
    });
    f.emit({ type: "runtimes", runtimes: f.snapshot.runtimes });
  });
  await see(".runtime-update-card", "已是最新版本");
  await see(".runtime-update-error", "缺少平台依赖");
  await see(".runtime-update-phase", "失败");

  // Re-detecting the selected account also refreshes the global base runtime.
  // Once that later probe confirms the target version, stale failure and
  // update prompts disappear.
  await read(() => {
    const f = window.onboardingFixture;
    f.failureAt = new Date().toISOString();
    f.emit({
      type: "runtimeUpdateUpdated",
      state: {
        runtime: "codex",
        phase: "failed",
        action: "install",
        targetVersion: "0.179.0",
        logs: ["npm install succeeded", "codex --version failed"],
        error: "Codex CLI 检测失败：缺少平台依赖",
        updatedAt: f.failureAt,
      },
    });
  });
  await see(".runtime-update-error", "缺少平台依赖");
  const beforeRedetect = (await calls(win, "runtime.detectOne")).length;
  await press(".runtime-heading-actions button", "重新检测");
  await waitFor(async () => (await calls(win, "runtime.detectOne")).length >= beforeRedetect + 2, "account and global re-detect");
  const detectCalls = (await calls(win, "runtime.detectOne")).slice(beforeRedetect);
  assert.ok(detectCalls.some(({ runtime, accountId }) => runtime === "codex" && accountId === "work"));
  assert.ok(detectCalls.some(({ runtime, accountId }) => runtime === "codex" && !accountId));
  await see(".runtime-heading-actions .settings-status", "已登录");
  await see(".runtime-update-card", "已是最新版本");
  await see(".runtime-metric:first-child", "v0.179.0");
  assert.equal(await read(() => document.querySelectorAll(".runtime-update-progress").length), 0);
  assert.equal(await read(() => document.querySelector(".runtime-update-card").innerText.includes("缺少平台依赖")), false);
  assert.equal(await read(() => document.querySelector(".runtime-update-card").innerText.includes("有可用更新")), false);
  assert.equal(await read(() => document.querySelectorAll(".runtime-update-badge").length), 0);
  assert.equal(await read(() => document.querySelector(".runtime-update-card").innerText.includes("更新到")), false);
  assert.equal(await read(() => document.querySelector(".runtime-update-card").innerText.includes("修复安装")), false);

  // Manual/custom paths must never be overwritten by an automated repair.
  await read(() => {
    const f = window.onboardingFixture;
    f.emit({
      type: "runtimeUpdateUpdated",
      state: { runtime: "codex", phase: "idle", targetVersion: null, logs: [], error: null, updatedAt: new Date().toISOString() },
    });
    f.setRuntime("codex", {
      available: false,
      adapterReady: false,
      loggedIn: false,
      authStatus: null,
      path: "/Users/fixture/.local/bin/codex",
      version: null,
      detail: "手动安装的 Codex CLI 无法启动",
      diagnosticError: "Error: custom adapter missing native dependency",
      installSource: "custom",
      updateCapability: "manual",
      models: [],
    });
    f.emit({ type: "runtimes", runtimes: f.snapshot.runtimes });
  });
  await see(".runtime-update-card", "安装已损坏");
  await see(".runtime-update-card", "custom adapter missing native dependency");
  await see(".runtime-update-card", "此路径由手动配置，Agenta 不会自动覆盖。请修复原安装，或更换可执行文件路径。");
  assert.equal(await read(() => document.querySelector(".runtime-update-card").innerText.includes("修复安装")), false);
  assert.equal(await read(() => document.querySelector(".runtime-update-card").innerText.includes("更新到")), false);
  assert.equal(await read(() => document.querySelector(".runtime-update-card").innerText.includes("有可用更新")), false);
  assert.equal(await read(() => document.querySelector(".runtime-command-line")), null);
  assert.equal(await read(() => document.querySelectorAll(".runtime-update-badge").length), 0);

  // Even a healthy manual runtime with a stale update flag stays read-only.
  await read(() => {
    const f = window.onboardingFixture;
    f.setRuntime("codex", {
      available: true,
      adapterReady: true,
      loggedIn: true,
      authStatus: null,
      version: "codex-cli 0.178.0",
      detail: "手动安装的 Codex CLI 已就绪",
      diagnosticError: null,
      path: "/Users/fixture/.local/bin/codex",
      installSource: "custom",
      updateCapability: "manual",
    });
    f.emit({ type: "runtimes", runtimes: f.snapshot.runtimes });
  });
  await see(".runtime-update-card", "请手动更新，Agenta 不会覆盖此路径");
  assert.equal(await read(() => document.querySelector(".runtime-update-card").innerText.includes("更新到")), false);
  assert.equal(await read(() => document.querySelector(".runtime-update-card").innerText.includes("有可用更新")), false);
  assert.equal(await read(() => document.querySelectorAll(".runtime-update-badge").length), 0);

  // Old daemon app_external responses stay compatible without pointing users
  // to update the external app.
  await read(() => {
    const f = window.onboardingFixture;
    f.setRuntime("codex", {
      available: true,
      adapterReady: true,
      loggedIn: true,
      authStatus: null,
      version: "codex-cli 0.178.0",
      detail: "应用内置 Codex 已就绪",
      diagnosticError: null,
      path: "/Applications/Codex.app/Contents/MacOS/codex",
      installSource: "app_bundle",
      updateCapability: "app_external",
    });
    f.emit({ type: "runtimes", runtimes: f.snapshot.runtimes });
  });
  await see(".runtime-update-card", "该运行时来自外部安装，当前不会自动更新。");
  assert.equal(await read(() => document.querySelector(".runtime-update-card").innerText.includes("请在对应应用中更新")), false);
  assert.equal(await read(() => document.querySelector(".runtime-update-card").innerText.includes("来源应用")), false);
  assert.equal(await read(() => document.querySelector(".runtime-update-card").innerText.includes("更新到")), false);

  // A new-backend external npm install is adopted through an independent
  // managed copy: same or newer version stays actionable, the original path
  // is untouched and running sessions are confirmed before manage starts.
  await read(() => {
    const f = window.onboardingFixture;
    const now = new Date().toISOString();
    f.confirmAnswer = false;
    f.confirmCount = 0;
    f.confirmMessage = "";
    f.updateParams = null;
    f.emit({
      type: "runtimeUpdateUpdated",
      state: { runtime: "codex", phase: "idle", action: null, targetVersion: null, logs: [], error: null, updatedAt: now },
    });
    f.setRuntime("codex", {
      enabled: true,
      available: true,
      adapterReady: true,
      loggedIn: true,
      authStatus: null,
      path: "/opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js",
      version: "codex-cli 0.178.0",
      detail: "Codex 已就绪",
      diagnosticError: null,
      installSource: "npm_global",
      updateCapability: "auto_managed",
      models: [],
      checkedAt: now,
    });
    f.handle = (method, params, reply) => {
      const kind = params.runtime ?? "codex";
      const info = f.snapshot.runtimes.find((entry) => entry.kind === kind);
      if (method === "runtime.checkUpdate") {
        const current = info.version;
        const latest = kind === "codex" ? "0.179.0" : "1.0.0";
        const normalized = current.replace(/^codex-cli\s+/, "").replace(/^v/, "");
        reply([{
          runtime: kind,
          currentVersion: current,
          latestVersion: latest,
          updateAvailable: normalized !== latest,
          checkedAt: new Date().toISOString(),
          installSource: info.installSource,
          updateCapability: info.updateCapability,
          hint: null,
          command: null,
        }]);
      } else if (method === "runtime.update") {
        f.updateParams = params;
        reply({
          runtime: params.runtime,
          phase: "checking",
          action: params.action,
          targetVersion: params.targetVersion ?? null,
          logs: [],
          error: null,
          updatedAt: new Date().toISOString(),
        });
      } else return false;
      return true;
    };
    f.emit({ type: "runtimes", runtimes: f.snapshot.runtimes });
  });
  await see(".runtime-source-tag", "npm 全局");
  await see(".runtime-manage-hint", "独立安装");
  await see(".runtime-manage-hint", "不改动原安装");
  await see(".runtime-manage-hint", "目标版本 v0.179.0");
  await see(".runtime-update-actions button:enabled", "切换到 Agenta 托管");
  await see(".runtime-update-guard", "1 个会话正在运行");
  await see(".runtime-update-guard", "切换到 Agenta 托管");
  assert.equal(await read(() => document.querySelector(".runtime-update-card").innerText.includes("npm install -g")), false);
  assert.equal(await read(() => document.querySelector(".runtime-update-card").innerText.includes("外部应用")), false);
  assert.equal(await read(() => document.querySelector(".runtime-update-card").innerText.includes("来源应用")), false);
  const manageLayout = await read(() => {
    const card = document.querySelector(".runtime-update-card");
    const hint = card.querySelector(".runtime-manage-hint");
    const button = [...card.querySelectorAll(".runtime-update-actions button")]
      .find((node) => node.textContent.trim() === "切换到 Agenta 托管");
    const cardRect = card.getBoundingClientRect();
    const hintRect = hint.getBoundingClientRect();
    const buttonRect = button.getBoundingClientRect();
    return {
      cardFits: card.scrollWidth <= card.clientWidth + 1,
      hintVisible: hintRect.width > 0 && hintRect.height > 0 &&
        hintRect.left >= cardRect.left && hintRect.right <= cardRect.right + 1,
      buttonVisible: buttonRect.width > 0 && buttonRect.height > 0 &&
        buttonRect.left >= cardRect.left && buttonRect.right <= cardRect.right + 1,
    };
  });
  assert.deepEqual(manageLayout, { cardFits: true, hintVisible: true, buttonVisible: true });

  const beforeManage = (await calls(win, "runtime.update")).length;
  await press(".runtime-update-actions button", "切换到 Agenta 托管");
  assert.equal(await read(() => window.onboardingFixture.confirmCount), 1);
  const manageConfirm = await read(() => window.onboardingFixture.confirmMessage);
  assert.ok(manageConfirm.includes("1 个会话正在运行"));
  assert.ok(manageConfirm.includes("切换到 Agenta 托管"));
  assert.equal((await calls(win, "runtime.update")).length, beforeManage);
  await read(() => { window.onboardingFixture.confirmAnswer = true; });
  await press(".runtime-update-actions button", "切换到 Agenta 托管");
  await waitFor(async () => (await calls(win, "runtime.update")).length === beforeManage + 1, "managed switch");
  assert.equal(await read(() => window.onboardingFixture.confirmCount), 2);
  const [manageCall] = (await calls(win, "runtime.update")).slice(-1);
  assert.deepEqual(manageCall, { runtime: "codex", action: "manage", targetVersion: "0.179.0" });

  await read(() => {
    const f = window.onboardingFixture;
    const now = new Date().toISOString();
    f.setRuntime("codex", {
      enabled: true,
      available: true,
      adapterReady: true,
      loggedIn: true,
      authStatus: null,
      path: "/fixture/agenta/tools/codex/versions/0.179.0/node_modules/.bin/codex",
      version: "codex-cli 0.179.0",
      detail: "Codex 已就绪",
      diagnosticError: null,
      installSource: "managed",
      updateCapability: "auto_managed",
      models: [],
      checkedAt: now,
    });
    f.emit({ type: "runtimes", runtimes: f.snapshot.runtimes });
    f.emit({
      type: "runtimeUpdateUpdated",
      state: {
        runtime: "codex",
        phase: "succeeded",
        action: "manage",
        targetVersion: "0.179.0",
        logs: ["managed install verified"],
        error: null,
        updatedAt: now,
      },
    });
  });
  await see(".runtime-source-tag", "Agenta 托管");
  await waitFor(async () => read(() => {
    const card = document.querySelector(".runtime-update-card");
    return Boolean(card) && !card.innerText.includes("切换到 Agenta 托管") &&
      card.innerText.includes("已是最新版本");
  }), "managed source after switch");
  await see(".runtime-metric:first-child", "v0.179.0");
  assert.equal(await read(() => document.querySelector(".runtime-manage-hint")), null);

  // Same-version t3-managed install is still switchable, and no session
  // confirmation is required when this runtime has no running sessions.
  await read(() => {
    const f = window.onboardingFixture;
    const now = new Date().toISOString();
    f.confirmCount = 0;
    f.updateParams = null;
    f.setRuntime("dsh", {
      enabled: true,
      available: true,
      adapterReady: true,
      loggedIn: true,
      authStatus: null,
      path: "/fixture/.t3/tools/dsh/node_modules/.bin/dsh",
      version: "1.0.0",
      detail: "DSH 已就绪",
      diagnosticError: null,
      installSource: "t3_managed",
      updateCapability: "auto_managed",
      models: [],
      checkedAt: now,
    });
    f.emit({ type: "runtimes", runtimes: f.snapshot.runtimes });
  });
  await press(".settings-entity-row", "DSH");
  await see(".settings-entity-heading h2", "DSH");
  await see(".runtime-source-tag", "T3 托管");
  await see(".runtime-version-grid", "可由 Agenta 托管");
  await press(".runtime-update-check", "检查更新");
  await waitFor(async () => (await calls(win, "runtime.checkUpdate"))
    .some(({ runtime }) => runtime === "dsh"), "dsh check");
  await see(".runtime-manage-hint", "目标版本 v1.0.0");
  await see(".runtime-update-actions button:enabled", "切换到 Agenta 托管");
  assert.equal(await read(() => document.querySelector(".runtime-update-card").innerText.includes("已是最新版本")), false);
  const beforeDshManage = (await calls(win, "runtime.update")).length;
  await press(".runtime-update-actions button", "切换到 Agenta 托管");
  await waitFor(async () => (await calls(win, "runtime.update")).length === beforeDshManage + 1, "same-version manage");
  assert.equal(await read(() => window.onboardingFixture.confirmCount), 0);
  const [dshManage] = (await calls(win, "runtime.update")).slice(-1);
  assert.deepEqual(dshManage, { runtime: "dsh", action: "manage", targetVersion: "1.0.0" });
  console.log("PASS targeted detection, update lifecycle, broken install repair, stale prompt reset, manual protection, managed switch and disabled picker");
}).catch((error) => { console.error(error); require("electron").app.exit(1); });
