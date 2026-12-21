import type { ModeSwitchScope } from "../protocol";

// @ts-expect-error This module is loaded directly by Node tests, which require the .ts extension.
export { effectiveDefaultPermissionMode } from "./permissionDefaults.ts";

export type PermissionSwitchScope = ModeSwitchScope;

export function isElevatedMode(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.replace(/[^a-z0-9]/gi, "").toLowerCase();
  return normalized === "fullaccess"
    || normalized === "dangerfullaccess"
    || normalized === "nativefullaccess"
    || normalized === "bypasspermissions"
    || normalized === "dangerouslyskippermissions"
    || normalized === "turbo"
    || normalized === "alwaysproceed";
}

// Native unrestricted modes already offered by a provider. The reserved
// launch-only value must never be synthesized alongside any of them.
export function isProviderUnrestrictedMode(value: string | undefined): boolean {
  return value !== "native-full-access" && isElevatedMode(value);
}

export function permissionSwitchScope(
  choice: { switchScope?: unknown } | undefined,
  fallback: PermissionSwitchScope = "hot",
): PermissionSwitchScope {
  const scope = choice?.switchScope;
  return scope === "hot" || scope === "reconnect_idle" || scope === "launch_only"
    ? scope
    : fallback;
}

export function permissionChoiceElevated(
  choice: { value?: string; elevated?: unknown } | undefined,
): boolean {
  if (!choice) return false;
  if (typeof choice.elevated === "boolean") return choice.elevated;
  return isElevatedMode(choice.value);
}
