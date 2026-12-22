import type {
  AccountIsolationMode,
  Bootstrap,
  CodexAccount,
  ContextInjectionMode,
  ModelCatalogMode,
  PermissionPreset,
  PermissionSwitchMode,
  QuestionProtocol,
  RuntimeCapabilities,
  RuntimeInfo,
  RuntimeKind,
  Session,
} from "../protocol";
// @ts-expect-error This module is loaded directly by Node tests, which require the .ts extension.
import { legacyRuntimeCapabilitiesFor } from "./runtimeRegistry.ts";

// Older daemons and saved bootstrap payloads may omit newer fields; normalize
// them once here so every component can read capabilities directly. The
// fallback values live in the runtime registry next to labels and ordering.
const CONTEXT_INJECTION_MODES: readonly ContextInjectionMode[] = ["prompt_envelope", "native_additional_context"];
const PERMISSION_SWITCH_MODES: readonly PermissionSwitchMode[] = ["hot_reload", "reconnect_same_session", "launch_only"];
const PERMISSION_PRESETS: readonly PermissionPreset[] = ["none", "dsh", "antigravity"];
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
  return legacyRuntimeCapabilitiesFor(runtime);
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
    permissionPreset: pickEnum(value.permissionPreset, PERMISSION_PRESETS, fallback.permissionPreset),
    nativeBlockingQuestion: pickBoolean(value.nativeBlockingQuestion, fallback.nativeBlockingQuestion),
    nativeAsyncQuestion: pickBoolean(value.nativeAsyncQuestion, fallback.nativeAsyncQuestion),
    nativeSchedule: pickBoolean(value.nativeSchedule, fallback.nativeSchedule),
    supportsLongMcpToolTimeout: pickBoolean(value.supportsLongMcpToolTimeout, fallback.supportsLongMcpToolTimeout),
    supportsElicitation: pickBoolean(value.supportsElicitation, fallback.supportsElicitation),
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

// Provider-specific persisted presets are independent of when modes can change.
export function usesDshPermissionPreset(capabilities: RuntimeCapabilities): boolean {
  return capabilities.permissionPreset === "dsh";
}

export function usesAntigravityPermissionPreset(capabilities: RuntimeCapabilities): boolean {
  return capabilities.permissionPreset === "antigravity";
}

export function supportsAgentDefaultPermissionMode(capabilities: RuntimeCapabilities): boolean {
  return usesDshPermissionPreset(capabilities) || usesAntigravityPermissionPreset(capabilities);
}

export function usesNativeBlockingQuestions(capabilities: RuntimeCapabilities): boolean {
  return capabilities.nativeBlockingQuestion;
}

// Delivery is recorded on each question, so a blocking-capable session may
// still have a prompt waiting for input after its native process exits.
export function needsQuestionHistory(caps: RuntimeCapabilities, status: Session["status"]): boolean {
  if (status === "starting" || status === "running") return caps.nativeBlockingQuestion || caps.nativeAsyncQuestion;
  if (status === "failed") return caps.nativeAsyncQuestion;
  if (status !== "waiting_input" && status !== "interrupted") return false;
  return caps.nativeAsyncQuestion || caps.nativeBlockingQuestion;
}
