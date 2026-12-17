import type { AgentPermissions, GroupPermissions } from "../protocol";
import { t } from "./i18n";

// Startup-only Antigravity flag reported by a new-conversation catalog. It is
// never a per-session hot switch and never an Agent default.
export const NATIVE_FULL_ACCESS = "native-full-access";

export type NativeModeChoice = {
  value: string;
  name?: string;
  description?: string;
  disabled?: boolean;
};

const KNOWN_MODE_LABELS: Record<string, string> = {
  default: "需审批",
  "ask-for-approval": "需审批",
  "accept-edits": "自动接受编辑",
  "auto-accept-edits": "自动接受编辑",
  auto: "自动",
  "approve-for-me": "自动",
  "full-access": "完全访问",
  [NATIVE_FULL_ACCESS]: "完全访问",
  plan: "计划模式",
  "read-only": "只读模式",
};

export function nativeModeLabel(choice: NativeModeChoice): string {
  if (choice.value === NATIVE_FULL_ACCESS) return t("完全访问");
  const known = KNOWN_MODE_LABELS[choice.value];
  if (known) return t(known);
  const name = choice.name?.trim();
  return name ? t(name) : t(choice.value);
}

export function nativeModeDescription(
  choice: NativeModeChoice,
  options: { existingSession?: boolean } = {},
): string {
  if (choice.value === NATIVE_FULL_ACCESS) {
    return options.existingSession
      ? t("使用跳过权限确认的参数启动，需新建会话，不能热切换。")
      : t("需新建会话；启动后不能热切换，也不会从旧设置自动提升。");
  }
  const description = choice.description?.trim();
  if (description) return t(description);
  switch (choice.value) {
    case "default":
    case "ask-for-approval":
      return t("执行命令和修改文件前询问。");
    case "accept-edits":
    case "auto-accept-edits":
      return t("自动批准编辑，其他操作前询问。");
    case "auto":
    case "approve-for-me":
      return t("支持此模式的提供方会自动批准常规操作，其他提供方仍会询问。");
    case "full-access":
      return t("允许执行命令和编辑，无需确认。");
    case "plan":
      return t("先制定计划，不直接执行。");
    case "read-only":
      return t("使用只读沙箱，禁止请求额外权限。");
    default:
      return "";
  }
}

export function isElevatedMode(value: string | undefined): boolean {
  return value === "full-access" || value === NATIVE_FULL_ACCESS;
}

export function effectivePermissions(
  agent: { permissions?: AgentPermissions } | undefined,
  group: { permissions?: GroupPermissions } | undefined,
): AgentPermissions | undefined {
  // Missing permission data stays unknown instead of becoming a permissive
  // ceiling; when the Agent reports permissions, missing fields never grant.
  const agentPermissions = agent?.permissions;
  if (!agentPermissions) return undefined;
  const groupPermissions = group?.permissions;
  return {
    canWrite: agentPermissions.canWrite === true && groupPermissions?.canWrite !== false,
    canRunCommands: agentPermissions.canRunCommands === true && groupPermissions?.canRunCommands !== false,
    canNetwork: agentPermissions.canNetwork === true && groupPermissions?.canNetwork !== false,
    allowedMachines: Array.isArray(agentPermissions.allowedMachines) ? agentPermissions.allowedMachines : [],
  };
}

export function permissionRestrictionSummary(permissions: AgentPermissions | undefined): string | undefined {
  if (!permissions) return undefined;
  const restrictions: string[] = [];
  if (!permissions.canWrite) restrictions.push(t("只读"));
  if (!permissions.canRunCommands) restrictions.push(t("禁止执行命令"));
  if (!permissions.canNetwork) restrictions.push(t("禁止访问网络"));
  return restrictions.length
    ? t("受 Agent 或小组权限限制：{0}", restrictions.join("、"))
    : undefined;
}

// Mirrors the runtime's permission intersection for ACP modes that auto-approve.
export function acpModeAllowedByPermissions(
  value: string,
  permissions: AgentPermissions | undefined,
): boolean {
  const normalized = value.replace(/[^a-z0-9]/gi, "").toLowerCase();
  if (!permissions) return true;
  const all = permissions.canWrite === true
    && permissions.canRunCommands === true
    && permissions.canNetwork === true;
  switch (normalized) {
    case "acceptedits":
    case "autoacceptedits":
      return permissions.canWrite === true;
    case "auto":
    case "approveforme":
    case "fullaccess":
    case "nativefullaccess":
    case "dangerouslyskippermissions":
    case "bypasspermissions":
      return all;
    default:
      return true;
  }
}
