import type { AgentPermissions, RuntimeKind } from "../protocol";
// @ts-expect-error This module is loaded directly by Node tests, which require the .ts extension.
import { acceptEditsRequiresCommands } from "./runtimeRegistry.ts";

export function isElevatedMode(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.replace(/[^a-z0-9]/gi, "").toLowerCase();
  return normalized === "fullaccess"
    || normalized === "dangerfullaccess"
    || normalized === "nativefullaccess"
    || normalized === "bypasspermissions"
    || normalized === "dangerouslyskippermissions";
}

// Mirrors the runtime's permission intersection for ACP modes that auto-approve.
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
