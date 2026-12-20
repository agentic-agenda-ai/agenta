import assert from "node:assert/strict";
import { test } from "node:test";
import { acpModeAllowedByPermissions, isElevatedMode } from "../src/lib/permissionModes.ts";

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
  ]) {
    assert.equal(isElevatedMode(value), true, value);
  }
  for (const value of ["default", "plan", "acceptEdits", "accept-edits", "workspace-write", "auto", undefined]) {
    assert.equal(isElevatedMode(value), false, String(value));
  }
});
