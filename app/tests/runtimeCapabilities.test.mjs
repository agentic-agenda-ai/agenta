import assert from "node:assert/strict";
import { test } from "node:test";
import {
  legacyRuntimeCapabilities,
  needsQuestionHistory,
  normalizeBootstrapCapabilities,
  normalizeRuntimeCapabilities,
  normalizeRuntimeInfo,
  runtimeCapabilities,
  supportsAccountIsolation,
  usesAcpConfigOptions,
  usesLaunchOnlyPermissionSwitch,
  usesNativeBlockingQuestions,
  usesNativeTurnOptions,
  usesReconnectPermissionSwitch,
} from "../src/lib/runtimeCapabilities.ts";

test("legacy runtime capabilities mirror the provider contract", () => {
  const codex = legacyRuntimeCapabilities("codex");
  assert.equal(codex.contextInjection, "native_additional_context");
  assert.equal(codex.midTurnSteer, true);
  assert.equal(codex.permissionSwitch, "hot_reload");
  assert.equal(codex.questionProtocol, "native_blocking_rpc");
  assert.equal(codex.resumeFromFailed, true);
  assert.equal(codex.requiresNativeSessionId, true);
  assert.equal(codex.supportsAsyncMidturnMessages, true);
  assert.equal(codex.accountIsolation, "home_dir_override");
  assert.equal(codex.modelCatalogSource, "runtime_rpc");
  assert.equal(codex.permissionPreset, "none");

  const antigravity = legacyRuntimeCapabilities("antigravity");
  assert.equal(antigravity.contextInjection, "prompt_envelope");
  assert.equal(antigravity.permissionSwitch, "reconnect_same_session");
  assert.equal(antigravity.permissionPreset, "antigravity");
  assert.equal(antigravity.questionProtocol, "tool_call_intercept");
  assert.equal(antigravity.modelCatalogSource, "acp_config_options");
  assert.equal(antigravity.resumeFromFailed, true);
  assert.equal(antigravity.requiresNativeSessionId, true);
  assert.equal(antigravity.midTurnSteer, false);

  const dsh = legacyRuntimeCapabilities("dsh");
  assert.equal(dsh.permissionSwitch, "launch_only");
  assert.equal(dsh.permissionPreset, "dsh");
  assert.equal(dsh.questionProtocol, "none");
  assert.equal(dsh.modelCatalogSource, "acp_config_options");

  const claude = legacyRuntimeCapabilities("claude");
  assert.equal(claude.permissionSwitch, "hot_reload");
  assert.equal(claude.permissionPreset, "none");
  assert.equal(claude.questionProtocol, "none");
  assert.equal(claude.modelCatalogSource, "acp_config_options");

  const fake = legacyRuntimeCapabilities("fake");
  assert.equal(fake.mcp, false);
  assert.equal(fake.resumeFromFailed, true);
  assert.equal(fake.modelCatalogSource, "static");
  assert.equal(fake.permissionPreset, "none");
});

test("legacy bootstrap capabilities fill missing fields without overriding daemon reports", () => {
  const oldCodex = {
    kind: "codex",
    capabilities: { streaming: true, approvals: true, interrupt: true, resume: true, plan: true, mcp: true, images: true },
  };
  assert.equal(runtimeCapabilities("codex", [oldCodex]).midTurnSteer, true);
  assert.equal(runtimeCapabilities("codex", [oldCodex]).questionProtocol, "native_blocking_rpc");

  const modern = {
    kind: "codex",
    capabilities: {
      streaming: true, approvals: true, interrupt: true, resume: true, plan: true, mcp: true, images: false,
      contextInjection: "native_additional_context", midTurnSteer: false, permissionSwitch: "hot_reload",
      questionProtocol: "none", resumeFromFailed: false, requiresNativeSessionId: true,
      supportsAsyncMidturnMessages: true, accountIsolation: "home_dir_override", modelCatalogSource: "runtime_rpc",
    },
  };
  const normalized = normalizeRuntimeCapabilities("codex", modern.capabilities);
  assert.equal(normalized.midTurnSteer, false);
  assert.equal(normalized.questionProtocol, "none");
  assert.equal(normalized.resumeFromFailed, false);
  assert.equal(normalized.images, false);
  assert.equal(normalized.requiresNativeSessionId, true);
  assert.equal(normalizeRuntimeCapabilities("codex", { images: true, midTurnSteer: false }).images, true);
  assert.equal(normalizeRuntimeCapabilities("codex", { images: true, midTurnSteer: false }).midTurnSteer, false);
  assert.equal(normalizeRuntimeCapabilities("codex", { permissionSwitch: "bogus" }).permissionSwitch, "hot_reload");
});

test("account-scoped capabilities use the selected account runtime", () => {
  const defaultCodex = { kind: "codex", name: "Default", capabilities: { midTurnSteer: true, modelCatalogSource: "runtime_rpc" } };
  const workCodex = { kind: "codex", name: "Work", capabilities: { midTurnSteer: false, modelCatalogSource: "runtime_rpc" } };
  const accounts = [{ id: "work", name: "Work", runtime: workCodex }];
  assert.equal(runtimeCapabilities("codex", [defaultCodex], accounts, "work").midTurnSteer, false);
  assert.equal(runtimeCapabilities("codex", [defaultCodex], accounts, "missing").midTurnSteer, true);
  assert.equal(runtimeCapabilities("codex", [defaultCodex], accounts).midTurnSteer, true);
});

test("bootstrap normalization fills runtime and account capabilities once", () => {
  const runtimes = [
    { kind: "antigravity", name: "Antigravity", capabilities: { images: true } },
    { kind: "dsh", name: "DSH", capabilities: {} },
  ];
  const accounts = [{ id: "work", name: "Work", runtime: { kind: "codex", name: "Work", capabilities: {} } }];
  const bootstrap = { runtimes, codexAccounts: accounts, extra: "kept" };
  const normalized = normalizeBootstrapCapabilities(bootstrap);
  assert.equal(normalized.extra, "kept");
  assert.equal(usesReconnectPermissionSwitch(normalized.runtimes[0].capabilities), true);
  assert.equal(normalized.runtimes[0].capabilities.images, true);
  assert.equal(usesLaunchOnlyPermissionSwitch(normalized.runtimes[1].capabilities), true);
  assert.equal(usesNativeTurnOptions(normalized.codexAccounts[0].runtime.capabilities), true);
  assert.equal(supportsAccountIsolation(normalized.codexAccounts[0].runtime.capabilities), true);
  assert.equal(normalizeBootstrapCapabilities(normalized), normalized, "already normalized bootstrap stays stable");
  assert.equal(normalizeRuntimeInfo(normalized.runtimes[0]), normalized.runtimes[0]);
  assert.equal(normalizeBootstrapCapabilities({ runtimes: undefined }).runtimes, undefined);
});

test("capability helpers describe provider behavior without runtime names", () => {
  const acp = normalizeRuntimeCapabilities("antigravity", { images: true });
  assert.equal(usesAcpConfigOptions(acp), true);
  assert.equal(usesNativeTurnOptions(acp), false);
  assert.equal(usesNativeBlockingQuestions(acp), true);
  assert.equal(usesNativeBlockingQuestions(legacyRuntimeCapabilities("codex")), true);
});

test("interaction capabilities are independent from legacy questionProtocol", () => {
  const matrix = {
    codex: [true, true, false, true, true],
    antigravity: [true, false, true, false, true],
    claude: [true, false, false, false, true],
    dsh: [false, false, false, false, true],
    fake: [false, false, false, false, false],
  };
  for (const [runtime, expected] of Object.entries(matrix)) {
    const caps = normalizeRuntimeCapabilities(runtime, { questionProtocol: "none" });
    assert.deepEqual([caps.nativeBlockingQuestion, caps.nativeAsyncQuestion, caps.nativeSchedule,
      caps.supportsLongMcpToolTimeout, caps.supportsElicitation], expected, runtime);
  }
  const caps = normalizeRuntimeCapabilities("codex", { nativeBlockingQuestion: false, nativeSchedule: true });
  assert.equal(usesNativeBlockingQuestions(caps), false);
  assert.equal(caps.nativeSchedule, true);
});

test("idle sessions load potential prompt and async questions regardless of provider", () => {
  const prompt = legacyRuntimeCapabilities("antigravity");
  const rpc = { ...legacyRuntimeCapabilities("codex"), nativeAsyncQuestion: false };
  for (const status of ["waiting_input", "interrupted"]) {
    assert.equal(needsQuestionHistory(prompt, status), true);
    assert.equal(needsQuestionHistory(legacyRuntimeCapabilities("dsh"), status), false);
    assert.equal(needsQuestionHistory(legacyRuntimeCapabilities("codex"), status), true);
  }
  assert.equal(needsQuestionHistory(rpc, "running"), true);
  assert.equal(needsQuestionHistory(prompt, "failed"), false);
});
