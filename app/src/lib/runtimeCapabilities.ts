import type {
  AccountIsolationMode,
  Bootstrap,
  CodexAccount,
  ContextInjectionMode,
  ModelCatalogMode,
  PermissionSwitchMode,
  QuestionProtocol,
  RuntimeCapabilities,
  RuntimeInfo,
  RuntimeKind,
} from "../protocol";

// Mirrors RuntimeKind::capabilities in agenta-protocol. Older daemons and
// saved bootstrap payloads may omit the newer fields; normalize them once here
// so every component can read capabilities directly.
const DEFAULT_CAPABILITIES: RuntimeCapabilities = {
  streaming: true,
  approvals: true,
  interrupt: true,
  resume: false,
  plan: true,
  mcp: true,
  images: false,
  contextInjection: "prompt_envelope",
  midTurnSteer: false,
  permissionSwitch: "hot_reload",
  questionProtocol: "none",
  resumeFromFailed: false,
  requiresNativeSessionId: false,
  supportsAsyncMidturnMessages: false,
  accountIsolation: "none",
  modelCatalogSource: "static",
};

const ACP_CAPABILITIES: RuntimeCapabilities = {
  ...DEFAULT_CAPABILITIES,
  resume: true,
  plan: false,
  resumeFromFailed: true,
  requiresNativeSessionId: true,
  modelCatalogSource: "acp_config_options",
};

const LEGACY_CAPABILITIES: Record<RuntimeKind, RuntimeCapabilities> = {
  fake: {
    ...DEFAULT_CAPABILITIES,
    mcp: false,
    resumeFromFailed: true,
  },
  codex: {
    ...DEFAULT_CAPABILITIES,
    resume: true,
    images: true,
    contextInjection: "native_additional_context",
    midTurnSteer: true,
    questionProtocol: "native_blocking_rpc",
    resumeFromFailed: true,
    requiresNativeSessionId: true,
    supportsAsyncMidturnMessages: true,
    accountIsolation: "home_dir_override",
    modelCatalogSource: "runtime_rpc",
  },
  antigravity: {
    ...ACP_CAPABILITIES,
    questionProtocol: "tool_call_intercept",
    permissionSwitch: "reconnect_same_session",
  },
  dsh: {
    ...ACP_CAPABILITIES,
    permissionSwitch: "launch_only",
  },
};

const CONTEXT_INJECTION_MODES: readonly ContextInjectionMode[] = ["prompt_envelope", "native_additional_context"];
const PERMISSION_SWITCH_MODES: readonly PermissionSwitchMode[] = ["hot_reload", "reconnect_same_session", "launch_only"];
const QUESTION_PROTOCOLS: readonly QuestionProtocol[] = ["none", "native_blocking_rpc", "tool_call_intercept"];
const ACCOUNT_ISOLATION_MODES: readonly AccountIsolationMode[] = ["none", "home_dir_override"];
const MODEL_CATALOG_MODES: readonly ModelCatalogMode[] = ["static", "runtime_rpc", "acp_config_options"];

function pickBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function pickEnum<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? value as T : fallback;
}

export function legacyRuntimeCapabilities(runtime: RuntimeKind | undefined): RuntimeCapabilities {
  const legacy = runtime && Object.hasOwn(LEGACY_CAPABILITIES, runtime)
    ? LEGACY_CAPABILITIES[runtime] : DEFAULT_CAPABILITIES;
  return { ...legacy };
}

export function normalizeRuntimeCapabilities(runtime: RuntimeKind | undefined, raw: unknown): RuntimeCapabilities {
  const fallback = legacyRuntimeCapabilities(runtime);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fallback;
  const value = raw as Record<string, unknown>;
  return {
    streaming: pickBoolean(value.streaming, fallback.streaming),
    approvals: pickBoolean(value.approvals, fallback.approvals),
    interrupt: pickBoolean(value.interrupt, fallback.interrupt),
    resume: pickBoolean(value.resume, fallback.resume),
    plan: pickBoolean(value.plan, fallback.plan),
    mcp: pickBoolean(value.mcp, fallback.mcp),
    images: pickBoolean(value.images, fallback.images),
    contextInjection: pickEnum(value.contextInjection, CONTEXT_INJECTION_MODES, fallback.contextInjection),
    midTurnSteer: pickBoolean(value.midTurnSteer, fallback.midTurnSteer),
    permissionSwitch: pickEnum(value.permissionSwitch, PERMISSION_SWITCH_MODES, fallback.permissionSwitch),
    questionProtocol: pickEnum(value.questionProtocol, QUESTION_PROTOCOLS, fallback.questionProtocol),
    resumeFromFailed: pickBoolean(value.resumeFromFailed, fallback.resumeFromFailed),
    requiresNativeSessionId: pickBoolean(value.requiresNativeSessionId, fallback.requiresNativeSessionId),
    supportsAsyncMidturnMessages: pickBoolean(value.supportsAsyncMidturnMessages, fallback.supportsAsyncMidturnMessages),
    accountIsolation: pickEnum(value.accountIsolation, ACCOUNT_ISOLATION_MODES, fallback.accountIsolation),
    modelCatalogSource: pickEnum(value.modelCatalogSource, MODEL_CATALOG_MODES, fallback.modelCatalogSource),
  };
}

export function runtimeCapabilities(
  runtime: RuntimeKind | undefined,
  runtimes?: readonly RuntimeInfo[],
  accounts?: readonly CodexAccount[],
  accountId?: string | null,
): RuntimeCapabilities {
  if (!runtime) return legacyRuntimeCapabilities(undefined);
  const account = accountId ? accounts?.find((entry) => entry.id === accountId) : undefined;
  const info = account?.runtime.kind === runtime
    ? account.runtime
    : runtimes?.find((entry) => entry.kind === runtime);
  return normalizeRuntimeCapabilities(runtime, info?.capabilities);
}

function sameCapabilities(current: RuntimeCapabilities, raw: Partial<RuntimeCapabilities> | undefined): boolean {
  if (!raw) return false;
  return (Object.keys(current) as Array<keyof RuntimeCapabilities>)
    .every((key) => current[key] === raw[key]);
}

export function normalizeRuntimeInfo(info: RuntimeInfo): RuntimeInfo {
  const capabilities = normalizeRuntimeCapabilities(info.kind, info.capabilities);
  return sameCapabilities(capabilities, info.capabilities) ? info : { ...info, capabilities };
}

export function normalizeBootstrapCapabilities<T extends Pick<Bootstrap, "runtimes"> & { codexAccounts?: CodexAccount[] }>(bootstrap: T): T {
  const sourceRuntimes = Array.isArray(bootstrap.runtimes) ? bootstrap.runtimes : [];
  const runtimes = sourceRuntimes.map(normalizeRuntimeInfo);
  const runtimesChanged = runtimes.some((entry, index) => entry !== sourceRuntimes[index]);
  const accounts = Array.isArray(bootstrap.codexAccounts) ? bootstrap.codexAccounts : undefined;
  const codexAccounts = accounts?.map((account) => {
    const runtime = normalizeRuntimeInfo(account.runtime);
    return runtime === account.runtime ? account : { ...account, runtime };
  });
  const accountsChanged = Boolean(accounts && codexAccounts?.some((entry, index) => entry !== accounts[index]));
  if (!runtimesChanged && !accountsChanged) return bootstrap;
  return {
    ...bootstrap,
    ...(runtimesChanged ? { runtimes } : {}),
    ...(accountsChanged ? { codexAccounts } : {}),
  };
}

export function usesAcpConfigOptions(capabilities: RuntimeCapabilities): boolean {
  return capabilities.modelCatalogSource === "acp_config_options";
}

// Native app-server runtimes (currently Codex) expose their model catalog over
// runtime RPC and own the turn-options, approval reviewer and preset permission
// flows.
export function usesNativeTurnOptions(capabilities: RuntimeCapabilities): boolean {
  return capabilities.modelCatalogSource === "runtime_rpc";
}

export function supportsAccountIsolation(capabilities: RuntimeCapabilities): boolean {
  return capabilities.accountIsolation === "home_dir_override";
}

export function usesReconnectPermissionSwitch(capabilities: RuntimeCapabilities): boolean {
  return capabilities.permissionSwitch === "reconnect_same_session";
}

export function usesLaunchOnlyPermissionSwitch(capabilities: RuntimeCapabilities): boolean {
  return capabilities.permissionSwitch === "launch_only";
}

export function usesNativeBlockingQuestions(capabilities: RuntimeCapabilities): boolean {
  return capabilities.questionProtocol === "native_blocking_rpc";
}
