import assert from "node:assert/strict";
import { test } from "node:test";
import {
  permissionModeChoicesFromOption,
  permissionModeChoicesFromRuntime,
  permissionModeOptionFromRuntime,
  runtimeInfoForPermissionMode,
} from "../src/lib/runtimeModeOption.ts";

const modeOption = (id, choices) => ({ id, name: "Mode", currentValue: null, choices });
const choice = (value, extra = {}) => ({
  value,
  name: value,
  description: `${value} description`,
  switchScope: "hot",
  elevated: false,
  ...extra,
});

test("runtime mode options stay scoped to the selected account and runtime", () => {
  const defaultOption = modeOption("permission_preset", [
    choice("ask-for-approval"),
    choice("full-access", { elevated: true }),
  ]);
  const workOption = modeOption("permission_preset", [
    choice("read-only"),
    choice("work-only"),
  ]);
  const defaultCodex = { kind: "codex", name: "Default", permissionModeOption: defaultOption };
  const workCodex = { kind: "codex", name: "Work", permissionModeOption: workOption };
  const antigravity = {
    kind: "antigravity",
    name: "Antigravity",
    permissionModeOption: modeOption("mode", [choice("default"), choice("plan")]),
  };
  const accounts = [{ id: "work", name: "Work", runtime: workCodex }];

  assert.equal(runtimeInfoForPermissionMode("codex", [defaultCodex], accounts), defaultCodex);
  assert.equal(runtimeInfoForPermissionMode("codex", [defaultCodex], accounts, "work"), workCodex);
  assert.equal(runtimeInfoForPermissionMode("codex", [defaultCodex], accounts, "missing"), undefined,
    "an unknown account must not borrow the default account's modes");
  assert.equal(runtimeInfoForPermissionMode("codex", [defaultCodex], [], "work"), undefined,
    "a missing account list must not borrow the default account's modes");
  assert.equal(permissionModeOptionFromRuntime("codex", [defaultCodex], accounts, "work"), workOption);
  assert.equal(permissionModeOptionFromRuntime("codex", [defaultCodex], accounts, "missing"), undefined);

  // A cross-runtime draft keeps the target runtime's own option even when the
  // Agent still carries a Codex account id.
  assert.equal(
    runtimeInfoForPermissionMode("antigravity", [defaultCodex, antigravity], accounts, "work"),
    antigravity,
  );
  assert.equal(runtimeInfoForPermissionMode("antigravity", [antigravity], [], "other"), antigravity);
  assert.deepEqual(
    permissionModeChoicesFromRuntime("antigravity", [defaultCodex, antigravity], accounts, "work")
      .map((entry) => entry.value),
    ["default", "plan"],
  );
});

test("runtime mode choices normalize metadata and ignore malformed options", () => {
  const option = modeOption("mode", [
    choice("default", { name: "Default", description: "Ask first", switchScope: "hot", elevated: false }),
    choice("plan", { switchScope: undefined, elevated: undefined }),
    choice("native-full-access", { switchScope: "reconnect_idle", elevated: true }),
    { value: "   " },
    { value: 7 },
  ]);
  assert.deepEqual(permissionModeChoicesFromOption(option, "launch_only"), [
    { value: "default", name: "Default", description: "Ask first", switchScope: "hot", elevated: false, disabled: false },
    { value: "plan", name: "plan", description: "plan description", switchScope: "launch_only", elevated: false, disabled: false },
    {
      value: "native-full-access", name: "native-full-access", description: "native-full-access description",
      switchScope: "reconnect_idle", elevated: true, disabled: false,
    },
  ]);
  assert.equal(
    permissionModeChoicesFromOption(option)[1].switchScope,
    undefined,
    "without a fallback, missing switch scopes stay unset for runtime-specific defaults",
  );
  assert.deepEqual(permissionModeChoicesFromOption(null), []);
  assert.deepEqual(permissionModeChoicesFromOption({ id: "mode", name: "Mode", choices: null }), []);

  const runtime = { kind: "codex", name: "Codex", permissionModeOption: option };
  assert.equal(runtimeInfoForPermissionMode("codex", [runtime])?.permissionModeOption?.id, "mode");
  assert.equal(
    permissionModeOptionFromRuntime("codex", [{ kind: "codex", name: "Empty", permissionModeOption: { ...option, id: " " } }]),
    undefined,
  );
  assert.equal(
    permissionModeOptionFromRuntime("codex", [{ kind: "codex", name: "None", permissionModeOption: null }]),
    undefined,
  );
});
