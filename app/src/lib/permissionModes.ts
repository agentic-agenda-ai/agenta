import type { AgentPermissions, ModeSwitchScope, RuntimeKind } from "../protocol";
// @ts-expect-error This module is loaded directly by Node tests, which require the .ts extension.
import { acceptEditsRequiresCommands } from "./runtimeRegistry.ts";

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

// Mirrors the runtime's permission intersection for ACP modes that auto-approve.
// Legacy form compatibility only: conversations consume each native choice's
// switchScope/elevated metadata instead of cropping modes by these switches.
export function acpModeAllowedByPermissions(
  value: string,
  permissions: AgentPermissions | undefined,
  runtime?: RuntimeKind,
): boolean {
  const normalized = value.replace(/[^a-z0-9]/gi, "").toLowerCase();
  if (!permissions) return true;
  const all = permissions.canWrite === true
    && permissions.canRunCommands === true
    && permissions.canNetwork === true;
  switch (normalized) {
    case "acceptedits":
    case "autoacceptedits":
      return permissions.canWrite === true
        && (!acceptEditsRequiresCommands(runtime) || permissions.canRunCommands === true);
    case "workspacewrite":
      return permissions.canWrite === true;
    case "auto":
    case "approveforme":
    case "fullaccess":
    case "dangerfullaccess":
    case "nativefullaccess":
    case "dangerouslyskippermissions":
    case "bypasspermissions":
      return all;
    default:
      return true;
  }
}
