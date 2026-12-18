import type { AgentPermissions, GroupPermissions, Session } from "../protocol";
import { t } from "./i18n";

// Launch-time Antigravity flag reported by the catalog. It is never a per-session
// hot switch and never an Agent default; idle sessions toggle it by reconnecting
// the original native conversation.
export const NATIVE_FULL_ACCESS = "native-full-access";

// DSH pins a native sandbox preset at session creation. It is reported as a
// mode-shaped catalog option but never switches on an existing conversation.
export const DSH_LAUNCH_PERMISSION = "dsh-launch-permission";
export const DSH_LAUNCH_PRESETS = ["read-only", "workspace-write", "danger-full-access"] as const;

export type NativeModeChoice = {
  value: string;
  name?: string;
  description?: string;
  disabled?: boolean;
};

export const DSH_LAUNCH_PERMISSION_CHOICES: ReadonlyArray<NativeModeChoice & { name: string }> = [
  { value: "read-only", name: "只读" },
  { value: "workspace-write", name: "工作区访问" },
  { value: "danger-full-access", name: "完全访问" },
];

export function isDshLaunchPreset(value: string | undefined): boolean {
  return Boolean(value && (DSH_LAUNCH_PRESETS as readonly string[]).includes(value));
}

export function isDshLaunchPermissionOption(option: { id: string; category?: string }): boolean {
  return option.category === "mode" && option.id === DSH_LAUNCH_PERMISSION;
}

export function mergeDshLaunchChoices(
  choices: readonly NativeModeChoice[] | undefined,
): Array<{ value: string; name: string; description?: string; disabled?: boolean }> {
  const merged = new Map<string, { value: string; name: string; description?: string; disabled?: boolean }>();
  for (const choice of choices ?? []) {
    merged.set(choice.value, { ...choice, name: choice.name?.trim() || choice.value });
  }
  for (const preset of DSH_LAUNCH_PERMISSION_CHOICES) {
    if (!merged.has(preset.value)) merged.set(preset.value, { ...preset });
  }
  return [...merged.values()];
}

export function dshLaunchPermissionLockedReason(recorded: boolean): string {
  return recorded
    ? t("启动权限在创建会话时确定，已有会话不能切换；仅新会话可设置。")
    : t("权限未记录，仅新会话可设置启动权限。");
}

const KNOWN_MODE_LABELS: Record<string, string> = {
  default: "需审批",
  "ask-for-approval": "需审批",
  "accept-edits": "自动接受编辑",
  "auto-accept-edits": "自动接受编辑",
  auto: "自动",
  "approve-for-me": "自动",
  "full-access": "完全访问",
  [NATIVE_FULL_ACCESS]: "完全访问",
  "workspace-write": "工作区访问",
  "danger-full-access": "完全访问",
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
      ? t("跳过权限确认运行。")
      : t("以跳过权限确认的参数启动。");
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
    case "danger-full-access":
      return t("允许执行命令和编辑，无需确认。");
    case "workspace-write":
      return t("允许修改当前工作区文件，执行其他操作前询问。");
    case "plan":
      return t("先制定计划，不直接执行。");
    case "read-only":
      return t("使用只读沙箱，禁止请求额外权限。");
    default:
      return "";
  }
}

export function isElevatedMode(value: string | undefined): boolean {
  return value === "full-access" || value === "danger-full-access" || value === NATIVE_FULL_ACCESS;
}

// Both the footer and the slash menu use the same gate for launch-time changes.
export function nativeReconnectBlockedReason(
  session: Pick<Session, "id" | "status" | "nativeSessionId" | "pendingApproval"> | undefined,
  hasPendingQuestion: boolean,
  modeSelectorReady: boolean,
): string | undefined {
  if (!session) return undefined;
  if (session.pendingApproval || hasPendingQuestion || session.status === "waiting_approval") {
    return t("请先处理当前审批或提问");
  }
  if (session.status === "starting" || session.status === "running") return t("请先结束回合");
  if (session.id.endsWith("-space-worker")) return t("共享会话不能重连原会话");
  if (!session.nativeSessionId?.trim()) return t("原会话缺少可恢复的运行时标识");
  if (!["waiting_input", "interrupted", "failed"].includes(session.status)) return t("会话状态不支持重连原会话");
  if (!modeSelectorReady) return t("权限模式选择器尚未就绪");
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
