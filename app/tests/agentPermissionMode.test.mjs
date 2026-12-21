import assert from "node:assert/strict";
import { test } from "node:test";
import {
  agentPermissionModeOptions,
  defaultPermissionModeChange,
  modeChoicesFromCatalog,
  resolvePermissionModeChoice,
} from "../src/components/agentPermissionMode.ts";

const modeChoices = [
  { value: "default", name: "需审批", switchScope: "hot", elevated: false, disabled: false },
  { value: "native-full-access", name: "完全访问", switchScope: "reconnect_idle", elevated: true, disabled: false },
  { value: "turbo", name: "极速", switchScope: "hot", elevated: false, disabled: false },
  { value: "team-sandbox", name: null, switchScope: "launch_only", elevated: false, disabled: true },
];

test("catalog mode choices pass through without an Agenta allowlist", () => {
  const catalog = {
    options: [
      { id: "model", category: "model", choices: [{ value: "model-only" }] },
      { id: "mode", category: "mode", choices: [
        ...modeChoices,
        { value: "   ", name: "blank" },
        { value: "future-provider-mode", name: null },
      ] },
    ],
  };
  assert.deepEqual(modeChoicesFromCatalog(catalog).map((choice) => choice.value), [
    "default",
    "native-full-access",
    "turbo",
    "team-sandbox",
    "future-provider-mode",
  ]);
  assert.deepEqual(modeChoicesFromCatalog(undefined), []);
  assert.deepEqual(modeChoicesFromCatalog({ options: [] }), []);
  assert.deepEqual(modeChoicesFromCatalog({ options: [{ category: "mode" }] }), []);
});

test("select options keep reported modes in order and append saved history", () => {
  const options = agentPermissionModeOptions(modeChoices, undefined);
  assert.deepEqual(options.map((option) => option.value), [
    "default",
    "native-full-access",
    "turbo",
    "team-sandbox",
  ]);
  assert.deepEqual(options.map((option) => option.elevated), [false, true, false, false]);
  assert.deepEqual(options.map((option) => option.disabled), [false, false, false, true]);
  assert.equal(options.every((option) => !option.historical), true);

  const historical = agentPermissionModeOptions(modeChoices, " legacy-mode ");
  assert.equal(historical.at(-1).value, "legacy-mode");
  assert.equal(historical.at(-1).historical, true);
  assert.equal(historical.at(-1).elevated, false);
  assert.equal(historical.at(-1).disabled, false);

  const elevatedHistory = agentPermissionModeOptions(
    modeChoices,
    "legacy-full",
    (value) => value === "legacy-full",
  );
  assert.equal(elevatedHistory.at(-1).elevated, true);

  for (const catalog of [undefined, []]) {
    assert.deepEqual(agentPermissionModeOptions(catalog, undefined), []);
    assert.deepEqual(agentPermissionModeOptions(catalog, "native-full-access", () => true), [
      { value: "native-full-access", historical: true, elevated: true, disabled: false },
    ]);
  }
});

test("history display resolves matching choices and flags unreported modes", () => {
  const matched = resolvePermissionModeChoice(" native-full-access ", modeChoices);
  assert.equal(matched.mode, "native-full-access");
  assert.equal(matched.choice?.elevated, true);
  assert.equal(matched.unsupported, false);

  const missing = resolvePermissionModeChoice("legacy-auto", modeChoices);
  assert.equal(missing.mode, "legacy-auto");
  assert.equal(missing.choice, undefined);
  assert.equal(missing.unsupported, true);

  assert.equal(resolvePermissionModeChoice(undefined, modeChoices).unsupported, false);
  assert.equal(resolvePermissionModeChoice("  ", modeChoices).mode, undefined);
  assert.equal(resolvePermissionModeChoice("default", []).unsupported, false);
});

test("save payload distinguishes omitted, selected and explicitly cleared defaults", () => {
  const base = {
    isCreate: false,
    initialMode: "auto",
    initialRuntime: "antigravity",
    runtime: "antigravity",
    selectedMode: "auto",
    dirty: false,
  };
  assert.deepEqual(defaultPermissionModeChange(base), { include: false });
  assert.deepEqual(defaultPermissionModeChange({ ...base, selectedMode: "native-full-access", dirty: true }), {
    include: true,
    value: "native-full-access",
  });
  assert.deepEqual(defaultPermissionModeChange({ ...base, selectedMode: undefined, dirty: true }), {
    include: true,
    value: null,
  });
  assert.deepEqual(defaultPermissionModeChange({ ...base, selectedMode: "", dirty: true }), {
    include: true,
    value: null,
  });
  assert.deepEqual(defaultPermissionModeChange({ ...base, initialMode: undefined, selectedMode: undefined, dirty: true }), {
    include: true,
    value: null,
  });
  // Switching runtime resets the selector, so the previous runtime's default is cleared.
  assert.deepEqual(defaultPermissionModeChange({ ...base, selectedMode: undefined, runtime: "codex", dirty: false }), {
    include: true,
    value: null,
  });
  assert.deepEqual(defaultPermissionModeChange({
    ...base, selectedMode: "full-access", runtime: "codex", initialRuntime: "antigravity", dirty: true,
  }), {
    include: true,
    value: "full-access",
  });
  // New agents only send an explicit choice.
  const createBase = {
    isCreate: true,
    initialMode: undefined,
    initialRuntime: "codex",
    runtime: "codex",
    selectedMode: undefined,
    dirty: false,
  };
  assert.deepEqual(defaultPermissionModeChange(createBase), { include: false });
  assert.deepEqual(defaultPermissionModeChange({ ...createBase, runtime: "claude", dirty: true }), { include: false });
  assert.deepEqual(defaultPermissionModeChange({ ...createBase, selectedMode: "full-access", dirty: true }), {
    include: true,
    value: "full-access",
  });
});
