import assert from "node:assert/strict";
import { test } from "node:test";
import {
  mergeRuntimeUpdateChecks,
  normalizeRuntimeVersion,
  runtimeBroken,
  runtimeDetectedAfter,
  runtimeUpdateAction,
  runtimeUpdateCheckStale,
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

const realKinds = ["codex", "claude", "dsh", "antigravity"];
const adoptableSources = ["npm_global", "homebrew", "t3_managed", "app_bundle"];

test("all four runtimes offer an explicit managed switch for adoptable external installs even at the same version", () => {
  for (const kind of realKinds) {
    for (const installSource of adoptableSources) {
      const external = runtime({ kind, installSource, updateCapability: "auto_managed" });
      const same = runtimeUpdateView(external, check({
        runtime: kind,
        currentVersion: "1.2.3",
        latestVersion: "1.2.3",
        updateAvailable: false,
        installSource,
        updateCapability: "auto_managed",
      }));
      assert.equal(same.manageable, true, `${kind}/${installSource}`);
      assert.equal(same.canManage, true, `${kind}/${installSource}`);
      assert.equal(same.manualProtected, false, `${kind}/${installSource}`);
      assert.equal(same.manageTargetVersion, "1.2.3", `${kind}/${installSource}`);
      assert.equal(same.requestAction, "manage", `${kind}/${installSource}`);
      assert.equal(same.requestTargetVersion, "1.2.3", `${kind}/${installSource}`);
      assert.equal(same.upToDate, true, `${kind}/${installSource}`);
      assert.equal(same.updateAvailable, false, `${kind}/${installSource}`);
      assert.equal(same.canRepair, false, `${kind}/${installSource}`);

      const newer = runtimeUpdateView(external, check({
        runtime: kind,
        currentVersion: "1.2.3",
        latestVersion: "1.3.0",
        updateAvailable: true,
        installSource,
        updateCapability: "auto_managed",
      }));
      assert.equal(newer.requestAction, "manage", `${kind}/${installSource}`);
      assert.equal(newer.manageTargetVersion, "1.3.0", `${kind}/${installSource}`);
      assert.equal(newer.requestTargetVersion, "1.3.0", `${kind}/${installSource}`);
      assert.equal(newer.updateAvailable, true, `${kind}/${installSource}`);
      assert.equal(newer.upToDate, false, `${kind}/${installSource}`);
    }
  }
});

test("a broken external install switches to managed instead of repairing the original", () => {
  const broken = runtime({
    kind: "codex",
    available: false,
    adapterReady: false,
    version: null,
    installSource: "homebrew",
    updateCapability: "auto_managed",
  });
  const view = runtimeUpdateView(broken, check({
    runtime: "codex",
    currentVersion: null,
    latestVersion: "1.3.0",
    updateAvailable: false,
    installSource: "homebrew",
    updateCapability: "auto_managed",
  }));
  assert.equal(view.manageable, true);
  assert.equal(view.canManage, true);
  assert.equal(view.needsRepair, true);
  assert.equal(view.canRepair, true);
  assert.equal(view.repairAction, "manage");
  assert.equal(view.requestAction, "manage");
  assert.equal(view.manageTargetVersion, "1.3.0");
  assert.equal(view.requestTargetVersion, "1.3.0");
});

test("managed and fresh installs keep install and update actions", () => {
  for (const kind of realKinds) {
    const fresh = runtime({
      kind,
      available: false,
      adapterReady: false,
      loggedIn: false,
      path: null,
      version: null,
      installSource: "managed",
      updateCapability: "auto_managed",
    });
    const freshView = runtimeUpdateView(fresh, check({
      runtime: kind,
      currentVersion: null,
      latestVersion: "1.2.3",
      updateAvailable: false,
      installSource: "managed",
      updateCapability: "auto_managed",
    }));
    assert.equal(freshView.manageable, false, kind);
    assert.equal(freshView.canManage, false, kind);
    assert.equal(freshView.canRepair, false, kind);
    assert.equal(freshView.needsRepair, false, kind);
    assert.equal(freshView.requestAction, "install", kind);
    assert.equal(freshView.requestTargetVersion, "1.2.3", kind);

    const managed = runtime({ kind, installSource: "managed", updateCapability: "auto_managed" });
    const currentView = runtimeUpdateView(managed, check({
      runtime: kind,
      currentVersion: "1.2.3",
      latestVersion: "1.2.3",
      updateAvailable: false,
      installSource: "managed",
      updateCapability: "auto_managed",
    }));
    assert.equal(currentView.manageable, false, kind);
    assert.equal(currentView.canManage, false, kind);
    assert.equal(currentView.requestAction, null, kind);
    assert.equal(currentView.upToDate, true, kind);

    const updateView = runtimeUpdateView(managed, check({
      runtime: kind,
      currentVersion: "1.2.3",
      latestVersion: "1.3.0",
      updateAvailable: true,
      installSource: "managed",
      updateCapability: "auto_managed",
    }));
    assert.equal(updateView.manageable, false, kind);
    assert.equal(updateView.requestAction, "update", kind);
    assert.equal(updateView.requestTargetVersion, "1.3.0", kind);
    assert.equal(updateView.updateAvailable, true, kind);
  }

  const brokenManaged = runtime({
    available: false,
    adapterReady: false,
    version: null,
    installSource: "managed",
    updateCapability: "auto_managed",
  });
  const brokenView = runtimeUpdateView(brokenManaged, check({
    currentVersion: null,
    latestVersion: "1.2.3",
    updateAvailable: false,
    installSource: "managed",
    updateCapability: "auto_managed",
  }));
  assert.equal(brokenView.canManage, false);
  assert.equal(brokenView.canRepair, true);
  assert.equal(brokenView.repairAction, "install");
  assert.equal(brokenView.requestAction, "install");
});

test("old package-manager and app-external responses remain compatible without becoming manageable", () => {
  const packageManager = runtime({
    version: "1.1.0",
    installSource: "npm_global",
    updateCapability: "package_manager",
  });
  const packageView = runtimeUpdateView(packageManager, check({
    currentVersion: "1.1.0",
    latestVersion: "1.2.3",
    updateAvailable: true,
    installSource: "npm_global",
    updateCapability: "package_manager",
  }));
  assert.equal(packageView.manageable, false);
  assert.equal(packageView.canManage, false);
  assert.equal(packageView.updatable, true);
  assert.equal(packageView.requestAction, "update");
  assert.equal(packageView.requestTargetVersion, "1.2.3");

  const appExternal = runtime({
    kind: "dsh",
    version: "1.0.0",
    installSource: "t3_managed",
    updateCapability: "app_external",
  });
  const externalView = runtimeUpdateView(appExternal);
  assert.equal(externalView.manageable, false);
  assert.equal(externalView.canManage, false);
  assert.equal(externalView.updatable, false);
  assert.equal(externalView.manualProtected, false);
  assert.equal(externalView.requestAction, null);
});

test("custom and manual paths stay protected even with a managed capability or stale check", () => {
  for (const overrides of [
    { installSource: "custom", updateCapability: "manual" },
    { installSource: "path", updateCapability: "manual" },
    { installSource: "custom", updateCapability: "auto_managed" },
  ]) {
    const protectedRuntime = runtime(overrides);
    const view = runtimeUpdateView(protectedRuntime, check({
      currentVersion: "1.2.3",
      latestVersion: "1.3.0",
      updateAvailable: true,
      installSource: "npm_global",
      updateCapability: "auto_managed",
    }));
    assert.equal(view.manualProtected, true, JSON.stringify(overrides));
    assert.equal(view.canManage, false, JSON.stringify(overrides));
    assert.equal(view.canRepair, false, JSON.stringify(overrides));
    assert.equal(view.updateAvailable, false, JSON.stringify(overrides));
    assert.equal(view.requestAction, null, JSON.stringify(overrides));
  }
});

test("stale check results from a previous source, capability or version are ignored", () => {
  const managed = runtime({
    version: "1.2.3",
    installSource: "managed",
    updateCapability: "auto_managed",
    checkedAt: "2026-12-21T00:03:00Z",
  });
  const oldExternal = check({
    currentVersion: "1.2.3",
    latestVersion: "1.3.0",
    updateAvailable: true,
    installSource: "npm_global",
    updateCapability: "auto_managed",
    error: "old failure",
    checkedAt: "2026-12-21T00:01:00Z",
  });
  assert.equal(runtimeUpdateCheckStale(managed, oldExternal), true);
  const staleView = runtimeUpdateView(managed, oldExternal);
  assert.equal(staleView.staleCheck, true);
  assert.equal(staleView.latestVersion, null);
  assert.equal(staleView.updateAvailable, false);
  assert.equal(staleView.checkError, null);
  assert.equal(staleView.manageable, false);
  assert.equal(staleView.requestAction, null);

  assert.equal(
    runtimeUpdateCheckStale(
      runtime({ installSource: "npm_global", updateCapability: "auto_managed" }),
      check({ installSource: "npm_global", updateCapability: "package_manager" }),
    ),
    true,
  );

  const external = runtime({
    version: "1.6.0",
    installSource: "npm_global",
    updateCapability: "auto_managed",
    checkedAt: "2026-12-21T00:03:00Z",
  });
  const oldVersionCheck = check({
    currentVersion: "1.5.0",
    latestVersion: "2.0.0",
    updateAvailable: true,
    installSource: "npm_global",
    updateCapability: "auto_managed",
    checkedAt: "2026-12-21T00:01:00Z",
  });
  assert.equal(runtimeUpdateCheckStale(external, oldVersionCheck), true);
  const versionView = runtimeUpdateView(external, oldVersionCheck);
  assert.equal(versionView.staleCheck, true);
  assert.equal(versionView.latestVersion, null);
  assert.equal(versionView.updateAvailable, false);
  assert.equal(versionView.requestAction, "manage");
  assert.equal(versionView.manageTargetVersion, "1.6.0");
});

test("manage target falls back to the detected version and can be omitted when unknown", () => {
  const external = runtime({
    version: "codex-cli v1.2.3",
    installSource: "homebrew",
    updateCapability: "auto_managed",
  });
  const view = runtimeUpdateView(external);
  assert.equal(view.requestAction, "manage");
  assert.equal(view.manageTargetVersion, "1.2.3");
  assert.equal(view.requestTargetVersion, "1.2.3");

  const unknown = runtimeUpdateView(runtime({
    version: null,
    installSource: "homebrew",
    updateCapability: "auto_managed",
  }));
  assert.equal(unknown.requestAction, "manage");
  assert.equal(unknown.manageTargetVersion, null);
  assert.equal(unknown.requestTargetVersion, null);

  const devBuild = runtimeUpdateView(runtime({
    version: "dev-build",
    installSource: "homebrew",
    updateCapability: "auto_managed",
  }));
  assert.equal(devBuild.requestAction, "manage");
  assert.equal(devBuild.manageTargetVersion, null);
  assert.equal(devBuild.requestTargetVersion, null);
});

test("background check results never replace a newer snapshot for the same runtime", () => {
  const newer = check({
    runtime: "codex",
    latestVersion: "2.0.0",
    updateCapability: "auto_managed",
    installSource: "npm_global",
    checkedAt: "2026-12-21T00:02:00Z",
  });
  const older = check({
    runtime: "codex",
    latestVersion: "1.0.0",
    updateCapability: "package_manager",
    installSource: "npm_global",
    checkedAt: "2026-12-21T00:01:00Z",
  });
  const current = { codex: newer };
  assert.equal(mergeRuntimeUpdateChecks(current, [older]), current);
  assert.equal(mergeRuntimeUpdateChecks(current, [older]).codex.latestVersion, "2.0.0");
  assert.equal(mergeRuntimeUpdateChecks(current, null), current);

  const refreshed = mergeRuntimeUpdateChecks(current, [{
    ...newer,
    latestVersion: "2.1.0",
    checkedAt: "2026-12-21T00:03:00Z",
  }]);
  assert.equal(refreshed.codex.latestVersion, "2.1.0");
  assert.equal(refreshed.codex.checkedAt, "2026-12-21T00:03:00Z");

  const sameTime = mergeRuntimeUpdateChecks(current, [{ ...newer, latestVersion: "2.2.0" }]);
  assert.equal(sameTime.codex.latestVersion, "2.2.0");

  const withAnother = mergeRuntimeUpdateChecks(current, [older, check({
    runtime: "dsh",
    latestVersion: "3.0.0",
    updateCapability: "auto_managed",
    installSource: "t3_managed",
    checkedAt: "2026-12-21T00:01:00Z",
  })]);
  assert.equal(withAnother.codex.latestVersion, "2.0.0");
  assert.equal(withAnother.dsh.latestVersion, "3.0.0");
});

test("rechecking the unchanged external version cannot hide a failed switch", () => {
  const external = runtime({ installSource: "t3_managed", updateCapability: "auto_managed",
    available: true, adapterReady: true, version: "1.6.0", checkedAt: "2026-01-02T00:00:00Z" });
  const view = runtimeUpdateView(external, null, { action: "manage", phase: "failed",
    targetVersion: "1.6.0", updatedAt: "2026-01-01T00:00:00Z", logs: [], error: "offline" });
  assert.equal(view.showProgress, true);
  assert.equal(view.requestAction, "manage");
});
