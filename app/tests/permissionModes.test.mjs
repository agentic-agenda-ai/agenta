import assert from "node:assert/strict";
import { test } from "node:test";
import {
  effectiveDefaultPermissionMode,
  isElevatedMode,
  isProviderUnrestrictedMode,
  permissionChoiceElevated,
  permissionSwitchScope,
} from "../src/lib/permissionModes.ts";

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

test("provider unrestricted modes suppress the reserved native-full-access synthesis", () => {
  for (const value of ["full-access", "danger-full-access", "turbo", "bypassPermissions", "bypass-permissions", "always-proceed"]) {
    assert.equal(isProviderUnrestrictedMode(value), true, value);
  }
  assert.equal(isProviderUnrestrictedMode("native-full-access"), false);
  for (const value of ["default", "accept-edits", "auto", "plan", "workspace-write", undefined]) {
    assert.equal(isProviderUnrestrictedMode(value), false, String(value));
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
