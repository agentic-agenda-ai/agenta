import assert from "node:assert/strict";
import { test } from "node:test";
import {
  acceptEditsRequiresCommands,
  hasNativeArtifacts,
  legacyRuntimeCapabilitiesFor,
  RUNTIME_ORDER,
  runtimeLabel,
  runtimeRegistration,
} from "../src/lib/runtimeRegistry.ts";
import {
  legacyRuntimeCapabilities,
  normalizeRuntimeCapabilities,
  runtimeCapabilities,
  supportsAccountIsolation,
  supportsAgentDefaultPermissionMode,
  usesAcpConfigOptions,
  usesAntigravityPermissionPreset,
  usesDshPermissionPreset,
  usesLaunchOnlyPermissionSwitch,
  usesNativeBlockingQuestions,
  usesNativeTurnOptions,
  usesReconnectPermissionSwitch,
} from "../src/lib/runtimeCapabilities.ts";

test("runtime registry is the single source for labels, order and fallback capabilities", () => {
  assert.deepEqual(RUNTIME_ORDER, ["codex", "antigravity", "dsh", "claude", "fake"]);
  assert.deepEqual(Object.keys(runtimeLabel).sort(), [...RUNTIME_ORDER].sort());
  assert.equal(runtimeLabel.codex, "Codex");
  assert.equal(runtimeLabel.antigravity, "Antigravity");
  assert.equal(runtimeLabel.dsh, "DSH");
  assert.equal(runtimeLabel.claude, "Claude Code");
  assert.equal(runtimeLabel.fake, "Fake");
  for (const kind of RUNTIME_ORDER) {
    const registration = runtimeRegistration(kind);
    assert.equal(registration?.kind, kind);
    assert.equal(registration?.label, runtimeLabel[kind]);
    assert.deepEqual(legacyRuntimeCapabilitiesFor(kind), legacyRuntimeCapabilities(kind));
  }
  assert.equal(runtimeRegistration("unknown"), undefined);
  assert.equal(runtimeRegistration(undefined), undefined);
});

test("native artifact metadata is independent of permission presets", () => {
  const expected = {
    codex: false,
    antigravity: true,
    dsh: false,
    claude: false,
    fake: false,
  };
  for (const kind of RUNTIME_ORDER) {
    assert.equal(runtimeRegistration(kind)?.nativeArtifacts, expected[kind], kind);
    assert.equal(hasNativeArtifacts(kind), expected[kind], kind);
  }
  assert.equal(hasNativeArtifacts(undefined), false);
  assert.equal(hasNativeArtifacts("unknown"), false);
  // Provider-specific artifact support is registry metadata, not a permission
  // preset or a daemon-reported capability.
  assert.equal(normalizeRuntimeCapabilities("antigravity", { permissionPreset: "none" }).permissionPreset, "none");
  assert.equal(hasNativeArtifacts("antigravity"), true);
});

test("acceptEdits command requirement is runtime metadata", () => {
  const expected = {
    codex: false,
    antigravity: false,
    dsh: false,
    claude: true,
    fake: false,
  };
  for (const kind of RUNTIME_ORDER) {
    assert.equal(runtimeRegistration(kind)?.acceptEditsRequiresCommands, expected[kind], kind);
    assert.equal(acceptEditsRequiresCommands(kind), expected[kind], kind);
  }
  assert.equal(acceptEditsRequiresCommands(undefined), false);
  assert.equal(acceptEditsRequiresCommands("unknown"), false);
});

test("Claude registers standard ACP capabilities without provider permission presets", () => {
  const claude = legacyRuntimeCapabilities("claude");
  assert.deepEqual(claude, {
    streaming: true,
    approvals: true,
    interrupt: true,
    resume: true,
    plan: false,
    mcp: true,
    images: false,
    contextInjection: "prompt_envelope",
    midTurnSteer: false,
    permissionSwitch: "hot_reload",
    permissionPreset: "none",
    nativeBlockingQuestion: true,
    nativeAsyncQuestion: false,
    nativeSchedule: false,
    supportsLongMcpToolTimeout: false,
    supportsElicitation: true,
    questionProtocol: "none",
    resumeFromFailed: true,
    requiresNativeSessionId: true,
    supportsAsyncMidturnMessages: false,
    accountIsolation: "none",
    modelCatalogSource: "acp_config_options",
  });
  assert.equal(usesAcpConfigOptions(claude), true);
  assert.equal(usesNativeTurnOptions(claude), false);
  assert.equal(usesReconnectPermissionSwitch(claude), false);
  assert.equal(usesLaunchOnlyPermissionSwitch(claude), false);
  assert.equal(usesDshPermissionPreset(claude), false);
  assert.equal(usesAntigravityPermissionPreset(claude), false);
  assert.equal(supportsAgentDefaultPermissionMode(claude), false);
  assert.equal(usesNativeBlockingQuestions(claude), true);
  assert.equal(supportsAccountIsolation(claude), false);
});

test("provider permission presets are decoupled from switch timing", () => {
  const antigravity = legacyRuntimeCapabilities("antigravity");
  assert.equal(antigravity.permissionSwitch, "reconnect_same_session");
  assert.equal(antigravity.permissionPreset, "antigravity");
  assert.equal(usesReconnectPermissionSwitch(antigravity), true);
  assert.equal(usesLaunchOnlyPermissionSwitch(antigravity), false);
  assert.equal(usesAntigravityPermissionPreset(antigravity), true);
  assert.equal(usesDshPermissionPreset(antigravity), false);
  assert.equal(supportsAgentDefaultPermissionMode(antigravity), true);

  const dsh = legacyRuntimeCapabilities("dsh");
  assert.equal(dsh.permissionSwitch, "launch_only");
  assert.equal(dsh.permissionPreset, "dsh");
  assert.equal(usesReconnectPermissionSwitch(dsh), false);
  assert.equal(usesLaunchOnlyPermissionSwitch(dsh), true);
  assert.equal(usesDshPermissionPreset(dsh), true);
  assert.equal(usesAntigravityPermissionPreset(dsh), false);
  assert.equal(supportsAgentDefaultPermissionMode(dsh), true);

  const codex = legacyRuntimeCapabilities("codex");
  assert.equal(codex.permissionSwitch, "hot_reload");
  assert.equal(codex.permissionPreset, "none");
  assert.equal(supportsAgentDefaultPermissionMode(codex), false);
});

test("normalization fills new capability fields from the registry without overriding reports", () => {
  const legacyClaude = normalizeRuntimeCapabilities("claude", { images: true });
  assert.equal(legacyClaude.permissionPreset, "none");
  assert.equal(legacyClaude.permissionSwitch, "hot_reload");
  assert.equal(legacyClaude.modelCatalogSource, "acp_config_options");
  assert.equal(legacyClaude.images, true);

  const reported = normalizeRuntimeCapabilities("claude", {
    permissionPreset: "bogus",
    permissionSwitch: "bogus",
    questionProtocol: "bogus",
  });
  assert.equal(reported.permissionPreset, "none");
  assert.equal(reported.permissionSwitch, "hot_reload");
  assert.equal(reported.questionProtocol, "none");

  const antigravity = normalizeRuntimeCapabilities("antigravity", { permissionPreset: "dsh" });
  assert.equal(antigravity.permissionPreset, "dsh");
  assert.equal(usesDshPermissionPreset(antigravity), true);
  assert.equal(usesAntigravityPermissionPreset(antigravity), false);

  const fallback = runtimeCapabilities("claude");
  fallback.permissionPreset = "dsh";
  assert.equal(runtimeCapabilities("claude").permissionPreset, "none");
});
