import assert from "node:assert/strict";
import { test } from "node:test";
import {
  normalizeRuntimeVersion,
  runtimeBroken,
  runtimeDetectedAfter,
  runtimeUpdateAction,
  runtimeUpdateNeedsSessionConfirm,
  runtimeUpdateView,
  runtimeVersionsMatch,
} from "../src/components/runtimeUpdateModel.ts";

const npmPath = "/opt/homebrew/lib/node_modules/@agentclientprotocol/claude-agent-acp/node_modules/.bin/claude-agent-acp";

function runtime(overrides = {}) {
  return {
    kind: "claude",
    name: "Claude Code",
    enabled: true,
    available: true,
    loggedIn: true,
    adapterReady: true,
    path: npmPath,
    version: "1.2.3",
    detail: "Claude Code ACP 已就绪，登录状态已验证。",
    models: [],
    capabilities: {},
    installSource: "npm_global",
    updateCapability: "package_manager",
    checkedAt: "2026-12-21T00:02:00Z",
    ...overrides,
  };
}

function check(overrides = {}) {
  return {
    runtime: "claude",
    currentVersion: "1.2.3",
    latestVersion: "1.2.3",
    updateAvailable: false,
    installSource: "npm_global",
    updateCapability: "package_manager",
    checkedAt: "2026-12-21T00:01:00Z",
    command: "npm install -g --no-audit --no-fund @agentclientprotocol/claude-agent-acp@1.2.3",
    ...overrides,
  };
}

function updateState(overrides = {}) {
  return {
    runtime: "claude",
    phase: "failed",
    action: "install",
    targetVersion: "1.2.3",
    logs: ["npm warn deprecated", "probe failed"],
    error: "Claude Code ACP 探测失败",
    updatedAt: "2026-12-21T00:01:30Z",
    ...overrides,
  };
}

test("a detected path with available=false is a broken package-manager install that repairs with install", () => {
  const reason = "Codex CLI 检测失败：Error: Missing optional dependency @openai/codex-darwin-arm64. Reinstall Codex";
  const broken = {
    kind: "codex",
    name: "Codex",
    available: false,
    adapterReady: false,
    loggedIn: false,
    path: "/opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js",
    version: null,
    detail: reason,
    diagnosticError: reason,
    models: [],
    capabilities: {},
    installSource: "npm_global",
    updateCapability: "package_manager",
  };
  const view = runtimeUpdateView(broken, check({
    runtime: "codex",
    currentVersion: null,
    latestVersion: "0.179.0",
    updateAvailable: false,
    command: "npm install -g --no-audit --no-fund @openai/codex@0.179.0",
  }));

  assert.equal(runtimeBroken(broken), true);
  assert.equal(view.usable, false);
  assert.equal(view.broken, true);
  assert.equal(view.needsRepair, true);
  assert.equal(view.canRepair, true);
  assert.equal(view.repairAction, "install");
  assert.equal(runtimeUpdateAction(broken), "install");
  assert.equal(view.updateAvailable, false);
  assert.equal(view.upToDate, false);
  assert.equal(view.staleFailure, false);
  assert.equal(runtimeUpdateNeedsSessionConfirm(broken), true);
});

test("active-session confirmation applies to updates and repairs, not fresh installs", () => {
  const healthy = runtime();
  assert.equal(runtimeUpdateNeedsSessionConfirm(healthy), true);
  assert.equal(runtimeUpdateNeedsSessionConfirm(runtime({ available: false, adapterReady: false, path: npmPath })), true);
  assert.equal(runtimeUpdateNeedsSessionConfirm(runtime({ available: false, adapterReady: false, path: null })), false);
});

test("adapter-not-ready with an existing path repairs with update to match the daemon action contract", () => {
  const broken = runtime({
    available: true,
    adapterReady: false,
    version: null,
    path: npmPath,
  });
  const view = runtimeUpdateView(broken, check({ currentVersion: null, updateAvailable: false }));

  assert.equal(view.needsRepair, true);
  assert.equal(view.canRepair, true);
  assert.equal(view.repairAction, "update");
  assert.equal(runtimeUpdateAction(broken), "update");
  assert.equal(view.updateAvailable, false);
});

test("a missing runtime without a path is installable, not broken", () => {
  const missing = runtime({
    available: false,
    adapterReady: false,
    version: null,
    path: null,
    detail: "未找到 claude-agent-acp。",
  });
  const view = runtimeUpdateView(missing, check({ currentVersion: null }));

  assert.equal(runtimeBroken(missing), false);
  assert.equal(view.needsRepair, false);
  assert.equal(view.canRepair, false);
  assert.equal(view.repairAction, null);
  assert.equal(view.updateAvailable, false);
});

test("uninstalled PATH/app-external runtimes keep their install guidance", () => {
  const missing = runtime({
    kind: "dsh",
    name: "DSH",
    available: false,
    adapterReady: false,
    version: null,
    path: null,
    installSource: "path",
    updateCapability: "app_external",
  });
  const view = runtimeUpdateView(missing);
  assert.equal(view.manualProtected, false);
  assert.equal(view.needsRepair, false);
  assert.equal(view.updateAvailable, false);

  const invalidCustom = runtime({
    available: false,
    adapterReady: false,
    version: null,
    path: null,
    installSource: "custom",
    updateCapability: "manual",
  });
  const customView = runtimeUpdateView(invalidCustom);
  assert.equal(customView.manualProtected, true);
  assert.equal(customView.canRepair, false);
});

test("manual sources are protected even for a broken install or a stale package-manager check", () => {
  const manual = runtime({
    available: false,
    adapterReady: false,
    version: null,
    installSource: "custom",
    updateCapability: "manual",
  });
  const view = runtimeUpdateView(manual, check({
    currentVersion: null,
    updateAvailable: false,
    installSource: "custom",
    updateCapability: "manual",
    hint: "请手动更新，Agenta 不会覆盖此路径",
    command: null,
  }));

  assert.equal(view.manualProtected, true);
  assert.equal(view.needsRepair, true);
  assert.equal(view.canRepair, false);
  assert.equal(view.repairAction, null);

  const stale = runtimeUpdateView(manual, check({
    currentVersion: null,
    latestVersion: "1.2.4",
    updateAvailable: true,
    installSource: "npm_global",
    updateCapability: "package_manager",
  }));
  assert.equal(stale.canRepair, false);
  assert.equal(stale.repairAction, null);
  assert.equal(stale.updateAvailable, false);

  const pathManual = runtime({
    version: "1.1.0",
    installSource: "path",
    updateCapability: "manual",
  });
  const manualUpdate = runtimeUpdateView(pathManual, check({
    currentVersion: "1.1.0",
    latestVersion: "1.2.3",
    updateAvailable: true,
    installSource: "path",
    updateCapability: "manual",
  }));
  assert.equal(manualUpdate.updateAvailable, false);
  assert.equal(manualUpdate.upToDate, false);
  assert.equal(manualUpdate.canRepair, false);
});

test("matching the target version alone does not hide an old failure or error", () => {
  const same = runtime({
    version: "1.2.3",
    checkedAt: "2026-12-21T00:01:00Z",
  });
  const view = runtimeUpdateView(
    same,
    check({
      currentVersion: "1.2.3",
      latestVersion: "1.2.3",
      updateAvailable: false,
      error: "npm view failed",
      checkedAt: "2026-12-21T00:01:10Z",
    }),
    updateState({
      phase: "failed",
      targetVersion: "1.2.3",
      error: "probe failed",
      updatedAt: "2026-12-21T00:01:05Z",
    }),
  );

  assert.equal(runtimeDetectedAfter(same, "2026-12-21T00:01:05Z"), false);
  assert.equal(view.staleFailure, false);
  assert.equal(view.showProgress, true);
  assert.equal(view.checkError, "npm view failed");
  assert.equal(view.updateAvailable, false);
  assert.equal(view.upToDate, true);
});

test("a later re-detection is required even when versions match", () => {
  const same = runtime({
    version: "1.2.3",
    checkedAt: "2026-12-21T00:01:05Z",
  });
  const view = runtimeUpdateView(
    same,
    check({
      currentVersion: null,
      latestVersion: "1.2.3",
      updateAvailable: true,
      error: "npm view failed",
      checkedAt: "2026-12-21T00:01:06Z",
    }),
    updateState({
      phase: "failed",
      targetVersion: "1.2.3",
      error: "probe failed",
      updatedAt: "2026-12-21T00:01:05Z",
    }),
  );

  // Equal timestamps are not a later re-detection.
  assert.equal(runtimeDetectedAfter(same, "2026-12-21T00:01:05Z"), false);
  assert.equal(view.staleFailure, false);
  assert.equal(view.showProgress, true);
  assert.equal(view.checkError, "npm view failed");
});

test("re-detecting the target version clears stale failure, check error and update prompt", () => {
  const repaired = runtime({ available: true, adapterReady: true, version: "v1.2.3" });
  const view = runtimeUpdateView(
    repaired,
    check({
      currentVersion: null,
      latestVersion: "1.2.3",
      updateAvailable: true,
      error: "stale registry failure",
    }),
    updateState({ phase: "failed", targetVersion: "1.2.3", error: "probe failed" }),
  );

  assert.equal(view.usable, true);
  assert.equal(view.staleFailure, true);
  assert.equal(view.showProgress, false);
  assert.equal(view.checkError, null);
  assert.equal(view.updateAvailable, false);
  assert.equal(view.upToDate, true);
});

test("re-detecting the target version also clears a stale failure when check reported no update", () => {
  const repaired = runtime({ version: "codex-cli 1.2.3" });
  const view = runtimeUpdateView(
    repaired,
    check({
      currentVersion: null,
      latestVersion: "1.2.3",
      updateAvailable: false,
    }),
    updateState({ phase: "failed", targetVersion: "1.2.3" }),
  );

  assert.equal(view.staleFailure, true);
  assert.equal(view.showProgress, false);
  assert.equal(view.updateAvailable, false);
  assert.equal(view.upToDate, true);
});

test("a failed update stays visible while the old version is still installed", () => {
  const old = runtime({ version: "1.1.0" });
  const view = runtimeUpdateView(
    old,
    check({ currentVersion: "1.1.0", latestVersion: "1.2.3", updateAvailable: true }),
    updateState({ phase: "failed", targetVersion: "1.2.3", error: "rollback" }),
  );

  assert.equal(view.staleFailure, false);
  assert.equal(view.showProgress, true);
  assert.equal(view.updateAvailable, true);
  assert.equal(view.upToDate, false);
  assert.equal(view.canRepair, false);
});

test("healthy package-manager runtimes surface updates and up-to-date without repair actions", () => {
  const old = runtime({ version: "1.1.0" });
  const update = runtimeUpdateView(
    old,
    check({ currentVersion: "1.1.0", latestVersion: "1.2.3", updateAvailable: true }),
  );
  assert.equal(update.updateAvailable, true);
  assert.equal(update.upToDate, false);
  assert.equal(update.canRepair, false);
  assert.equal(update.repairAction, null);

  const latest = runtime({ version: "1.2.3" });
  const current = runtimeUpdateView(
    latest,
    check({ currentVersion: "1.2.3", latestVersion: "1.2.3", updateAvailable: false }),
  );
  assert.equal(current.updateAvailable, false);
  assert.equal(current.upToDate, true);
  assert.equal(current.showProgress, false);
});

test("successful progress is kept and version normalization matches CLI prefixes", () => {
  const latest = runtime({ version: "1.2.3" });
  const view = runtimeUpdateView(
    latest,
    check({ currentVersion: "1.2.3", latestVersion: "1.2.3", updateAvailable: false }),
    updateState({ phase: "succeeded", logs: ["done"], error: null }),
  );
  assert.equal(view.staleFailure, false);
  assert.equal(view.showProgress, true);
  assert.equal(normalizeRuntimeVersion("codex-cli v1.2.3"), "1.2.3");
  assert.equal(runtimeVersionsMatch("codex-cli 1.2.3", "v1.2.3"), true);
  assert.equal(runtimeVersionsMatch(null, "1.2.3"), false);
});
