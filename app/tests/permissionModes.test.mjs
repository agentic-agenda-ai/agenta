import assert from "node:assert/strict";
import { test } from "node:test";
import {
  acpModeAllowedByPermissions,
  effectiveDefaultPermissionMode,
  isElevatedMode,
  permissionChoiceElevated,
  permissionSwitchScope,
} from "../src/lib/permissionModes.ts";

const full = { canWrite: true, canRunCommands: true, canNetwork: true, allowedMachines: [] };
const readOnly = { canWrite: false, canRunCommands: false, canNetwork: false, allowedMachines: [] };
const writeOnly = { ...readOnly, canWrite: true };

test("standard ACP modes respect permission ceilings without runtime names", () => {
  assert.equal(acpModeAllowedByPermissions("acceptEdits", writeOnly), true);
  assert.equal(acpModeAllowedByPermissions("acceptEdits", readOnly), false);
  assert.equal(acpModeAllowedByPermissions("bypassPermissions", full), true);
  assert.equal(acpModeAllowedByPermissions("bypassPermissions", writeOnly), false);
  assert.equal(acpModeAllowedByPermissions("plan", readOnly), true);
  assert.equal(acpModeAllowedByPermissions("default", readOnly), true);
  assert.equal(acpModeAllowedByPermissions("accept-edits", readOnly), false);
});

test("Claude acceptEdits also requires command permission while other runtimes stay unchanged", () => {
  const writeAndCommands = { canWrite: true, canRunCommands: true, canNetwork: false, allowedMachines: [] };
  const commandsOnly = { canWrite: false, canRunCommands: true, canNetwork: false, allowedMachines: [] };
  for (const value of ["acceptEdits", "autoAcceptEdits", "accept-edits", "auto-accept-edits"]) {
    assert.equal(acpModeAllowedByPermissions(value, writeOnly, "claude"), false, value);
    assert.equal(acpModeAllowedByPermissions(value, commandsOnly, "claude"), false, value);
    assert.equal(acpModeAllowedByPermissions(value, writeAndCommands, "claude"), true, value);
    assert.equal(acpModeAllowedByPermissions(value, writeOnly, "antigravity"), true, value);
    assert.equal(acpModeAllowedByPermissions(value, writeOnly, "dsh"), true, value);
    assert.equal(acpModeAllowedByPermissions(value, writeOnly, "codex"), true, value);
  }
  assert.equal(acpModeAllowedByPermissions("workspaceWrite", writeOnly, "claude"), true);
  assert.equal(acpModeAllowedByPermissions("acceptEdits", undefined, "claude"), true);
});

test("elevated mode detection covers provider synonyms", () => {
  for (const value of [
    "full-access",
    "danger-full-access",
    "native-full-access",
    "bypassPermissions",
    "bypass-permissions",
    "dangerously-skip-permissions",
    "turbo",
    "always-proceed",
  ]) {
    assert.equal(isElevatedMode(value), true, value);
  }
  for (const value of ["default", "plan", "acceptEdits", "accept-edits", "workspace-write", "auto", undefined]) {
    assert.equal(isElevatedMode(value), false, String(value));
  }
});

test("native choices carry per-choice switch scope and elevated metadata", () => {
  assert.equal(permissionSwitchScope({ switchScope: "hot" }), "hot");
  assert.equal(permissionSwitchScope({ switchScope: "reconnect_idle" }), "reconnect_idle");
  assert.equal(permissionSwitchScope({ switchScope: "launch_only" }), "launch_only");
  // Older catalogs omit switchScope; callers choose the fallback for their runtime.
  assert.equal(permissionSwitchScope({}, "launch_only"), "launch_only");
  assert.equal(permissionSwitchScope({ switchScope: "unknown" }, "reconnect_idle"), "reconnect_idle");
  assert.equal(permissionSwitchScope(undefined), "hot");

  assert.equal(permissionChoiceElevated({ value: "native-full-access", elevated: true }), true);
  assert.equal(permissionChoiceElevated({ value: "full-access", elevated: false }), false,
    "an explicit runtime flag wins over the legacy name heuristic");
  assert.equal(permissionChoiceElevated({ value: "native-full-access" }), true);
  assert.equal(permissionChoiceElevated({ value: "future-turbo", elevated: true }), true);
  assert.equal(permissionChoiceElevated({ value: "custom" }), false);
});

test("effective default permission mode reads the open field then legacy fallbacks", () => {
  const base = {
    id: "a", name: "A", runtime: "antigravity", approvalReviewer: "user",
    antigravityPermissionMode: "auto", dshPermissionMode: "workspace-write",
  };
  assert.equal(effectiveDefaultPermissionMode({ ...base, defaultPermissionMode: "turbo" }), "turbo");
  assert.equal(effectiveDefaultPermissionMode({ ...base, defaultPermissionMode: "   " }), "auto");
  assert.equal(effectiveDefaultPermissionMode(base), "auto");
  assert.equal(effectiveDefaultPermissionMode({ ...base, runtime: "dsh" }), "workspace-write");
  assert.equal(effectiveDefaultPermissionMode({ ...base, runtime: "codex", approvalReviewer: "auto_review" }), "approve-for-me");
  assert.equal(effectiveDefaultPermissionMode({ ...base, runtime: "codex", approvalReviewer: "user" }), undefined);
  assert.equal(effectiveDefaultPermissionMode({ ...base, runtime: "claude" }), undefined);
  assert.equal(effectiveDefaultPermissionMode({
    ...base, runtime: "codex", approvalReviewer: "auto_review", defaultPermissionMode: "read-only",
  }), "read-only");
});
