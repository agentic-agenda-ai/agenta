import type { AgentPermissions, GroupPermissions, ModeSwitchScope, Session } from "../protocol";
import { t } from "./i18n";
import { permissionChoiceElevated } from "./permissionModes";

export { acpModeAllowedByPermissions, isElevatedMode } from "./permissionModes";

// Launch-time Antigravity flag reported by the catalog. It is never a per-session
// hot switch; idle sessions toggle it by reconnecting the original native
// conversation, and new conversations can launch with it directly.
export const NATIVE_FULL_ACCESS = "native-full-access";

// DSH pins a native sandbox preset at session creation. It is reported as a
// mode-shaped catalog option but never switches on an existing conversation.
export const DSH_LAUNCH_PERMISSION = "dsh-launch-permission";
export const DSH_LAUNCH_PRESETS = ["read-only", "workspace-write", "danger-full-access"] as const;

export type NativeModeChoice = {
  value: string;
  name?: string | null;
  description?: string | null;
  disabled?: boolean;
  switchScope?: ModeSwitchScope;
  elevated?: boolean;
};

export function isDshLaunchPreset(value: string | undefined): boolean {
  return Boolean(value && (DSH_LAUNCH_PRESETS as readonly string[]).includes(value));
}

export function isDshLaunchPermissionOption(option: { id: string; category?: string }): boolean {
  return option.category === "mode" && option.id === DSH_LAUNCH_PERMISSION;
}

export function dshLaunchPermissionLockedReason(recorded: boolean): string {
  return recorded
    ? t("如需更改权限，请新建会话。")
    : t("权限未记录，仅新会话可设置启动权限。");
}

const KNOWN_MODE_LABELS: Record<string, string> = {
  default: "需审批",
  "ask-for-approval": "需审批",
  "accept-edits": "自动接受编辑",
  "auto-accept-edits": "自动接受编辑",
  acceptEdits: "自动接受编辑",
  auto: "自动",
  "approve-for-me": "自动",
  "full-access": "完全访问",
  [NATIVE_FULL_ACCESS]: "完全访问",
  bypassPermissions: "完全访问",
  "bypass-permissions": "完全访问",
  "dangerously-skip-permissions": "完全访问",
  "workspace-write": "工作区访问",
  "danger-full-access": "完全访问",
  plan: "计划模式",
  "read-only": "只读模式",
};

export function nativeModeLabel(choice: NativeModeChoice): string {
  const value = choice.value?.trim() ?? "";
  const name = choice.name?.trim();
  // Preserve provider wording for the reserved launch flag (e.g. Turbo) so
  // future runtime renames stay visible; fall back to the common label.
  if (value === NATIVE_FULL_ACCESS) return name ? t(name) : t("完全访问");
  const known = KNOWN_MODE_LABELS[value];
  if (known) return t(known);
  if (name) return t(name);
  return value ? t(value) : "";
}

export function nativeModeDescription(
  choice: NativeModeChoice,
  options: { existingSession?: boolean } = {},
): string {
  const description = choice.description?.trim();
  if (description) return t(description);
  if (choice.value === NATIVE_FULL_ACCESS) {
    return options.existingSession
      ? t("跳过权限确认运行。")
      : t("以跳过权限确认的参数启动。");
  }
  switch (choice.value) {
    case "default":
    case "ask-for-approval":
      return t("执行命令和修改文件前询问。");
    case "accept-edits":
    case "auto-accept-edits":
    case "acceptEdits":
      return t("自动批准编辑，其他操作前询问。");
    case "auto":
    case "approve-for-me":
      return t("支持此模式的提供方会自动批准常规操作，其他提供方仍会询问。");
    case "full-access":
    case "danger-full-access":
    case "bypassPermissions":
    case "bypass-permissions":
    case "dangerously-skip-permissions":
      return t("允许执行命令和编辑，无需确认。");
    case "workspace-write":
      return t("可在工作区内读写文件，超出范围时询问。");
    case "plan":
      return t("先制定计划，不直接执行。");
    case "read-only":
      return t("在只读沙箱中运行。");
    default:
      return permissionChoiceElevated(choice)
        ? t("高风险模式：将跳过权限确认或关闭沙箱，请仅在可信任务中使用。")
        : "";
  }
}

// Both the footer and the slash menu use the same gate for reconnect-time changes.
export function nativeReconnectBlockedReason(
  session: Pick<Session, "id" | "status" | "nativeSessionId" | "pendingApproval"> | undefined,
  hasPendingQuestion: boolean,
  _modeSelectorReady?: boolean,
): string | undefined {
  if (!session) return undefined;
  if (session.pendingApproval || hasPendingQuestion || session.status === "waiting_approval") {
    return t("请先处理当前审批或提问");
  }
  // Dormant sessions can persist the target mode and adopt the launch flag on
  // their next wake-up, so a missing live selector must not block switching.
  if (session.status === "starting" || session.status === "running") return t("等待当前回合完成后可重连切换");
  if (session.id.endsWith("-space-worker")) return t("共享会话不能重连原会话");
  if (!session.nativeSessionId?.trim()) return t("原会话缺少可恢复的运行时标识");
  if (!["waiting_input", "interrupted", "failed"].includes(session.status)) return t("会话状态不支持重连原会话");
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
