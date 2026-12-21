import type {
  CodexAccount,
  ModeSwitchScope,
  RuntimeInfo,
  RuntimeKind,
  RuntimeModeOption,
} from "../protocol";
// @ts-expect-error This module is loaded directly by Node tests, which require the .ts extension.
import { permissionChoiceElevated } from "./permissionModes.ts";
// @ts-expect-error This module is loaded directly by Node tests, which require the .ts extension.
import { normalizeRuntimeCapabilities, usesNativeTurnOptions } from "./runtimeCapabilities.ts";

export type RuntimeModeChoice = {
  value: string;
  name?: string | null;
  description?: string | null;
  switchScope?: ModeSwitchScope;
  elevated: boolean;
  disabled: boolean;
};

// The runtime bootstrap carries the probed mode option for zero-latency first
// paint. Account-isolated runtimes must use the selected account's own runtime
// info and must never borrow the default account's modes.
export function runtimeInfoForPermissionMode(
  runtime: RuntimeKind | undefined,
  runtimes?: readonly RuntimeInfo[],
  accounts?: readonly CodexAccount[],
  accountId?: string | null,
): RuntimeInfo | undefined {
  if (!runtime) return undefined;
  const account = accountId ? accounts?.find((entry) => entry.id === accountId) : undefined;
  if (account) {
    if (account.runtime.kind === runtime) return account.runtime;
    // A cross-runtime draft switched away from Codex uses the target runtime.
    return runtimes?.find((entry) => entry.kind === runtime);
  }
  const info = runtimes?.find((entry) => entry.kind === runtime);
  if (accountId && usesNativeTurnOptions(normalizeRuntimeCapabilities(runtime, info?.capabilities))) {
    return undefined;
  }
  return info;
}

export function permissionModeOptionFromRuntime(
  runtime: RuntimeKind | undefined,
  runtimes?: readonly RuntimeInfo[],
  accounts?: readonly CodexAccount[],
  accountId?: string | null,
): RuntimeModeOption | undefined {
  const option = runtimeInfoForPermissionMode(runtime, runtimes, accounts, accountId)?.permissionModeOption;
  if (!option || typeof option.id !== "string" || !option.id.trim() || !Array.isArray(option.choices)) {
    return undefined;
  }
  return option;
}

export function permissionModeChoicesFromOption(
  option: RuntimeModeOption | null | undefined,
  fallbackScope?: ModeSwitchScope,
): RuntimeModeChoice[] {
  if (!option || !Array.isArray(option.choices)) return [];
  return option.choices.flatMap((choice) => {
    if (typeof choice?.value !== "string" || !choice.value.trim()) return [];
    const rawScope = choice.switchScope;
    const switchScope = rawScope === "hot" || rawScope === "reconnect_idle" || rawScope === "launch_only"
      ? rawScope
      : fallbackScope;
    return [{
      value: choice.value,
      name: typeof choice.name === "string" ? choice.name : undefined,
      description: typeof choice.description === "string" ? choice.description : undefined,
      switchScope,
      elevated: permissionChoiceElevated(choice),
      disabled: false,
    }];
  });
}

export function permissionModeChoicesFromRuntime(
  runtime: RuntimeKind | undefined,
  runtimes?: readonly RuntimeInfo[],
  accounts?: readonly CodexAccount[],
  accountId?: string | null,
  fallbackScope?: ModeSwitchScope,
): RuntimeModeChoice[] {
  return permissionModeChoicesFromOption(
    permissionModeOptionFromRuntime(runtime, runtimes, accounts, accountId),
    fallbackScope,
  );
}
