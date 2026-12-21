import { t } from "./i18n";
import { interfaceLanguage } from "./preferences";
import { runtimeLabel } from "./runtimeRegistry";
import type {
  Agent,
  ApprovalReviewer,
  Effort,
  Group,
  PendingAction,
  Priority,
  Quadrant,
  RuntimeInfo,
  SessionStatus,
  SourceRef,
  TodoStatus,
} from "../protocol";

export { runtimeLabel };

export const todoStatusLabel: Record<TodoStatus, string> = {
  unscheduled: "未安排",
  ready: "待开始",
  in_progress: "进行中",
  needs_me: "需要我",
  blocked: "阻塞",
  done: "已完成",
  archived: "已归档",
};

export const sessionStatusLabel: Record<SessionStatus, string> = {
  starting: "启动中",
  running: "运行中",
  waiting_approval: "等你批准",
  waiting_input: "等你输入",
  completed: "已完成",
  failed: "失败",
  interrupted: "已打断",
  archived: "已归档",
};

export const approvalReviewerLabel: Record<ApprovalReviewer, string> = {
  user: "我来审批",
  auto_review: "Codex 自动放行命令",
};

export function runtimeStatusLabel(runtime: RuntimeInfo): string {
  if (runtime.enabled === false) return "已停用";
  if (!runtime.available) return "未安装";
  if (runtime.authStatus === "authentication_required") return "未登录";
  if (runtime.authStatus === "unverified") return "登录状态未确认";
  if (!runtime.adapterReady) return "待接入";
  if (runtime.kind === "fake") return "可用";
  return runtime.loggedIn ? "已登录" : "未登录";
}

export const effortLabel: Record<Effort, string> = {
  low: "低",
  medium: "中",
  high: "高",
};

export const priorityLabel: Record<Priority, string> = {
  low: "低",
  medium: "中",
  high: "高",
  urgent: "紧急",
};

export const quadrantLabel: Record<Quadrant, string> = {
  urgent_important: "重要 · 紧急",
  not_urgent_important: "重要 · 不紧急",
  urgent_not_important: "紧急 · 不重要",
  not_urgent_not_important: "不重要 · 不紧急",
};

export const sourceKindLabel: Record<SourceRef["kind"], string> = {
  manual: "手动",
  capture: "快速录入",
  lark: "飞书",
  github: "GitHub",
  schedule: "定时",
  agent: "Agent",
};

export function sourceLabel(source: SourceRef | null): string {
  if (!source) return t("手动");
  const kind = sourceKindLabel[source.kind] ?? source.kind;
  const label = t(kind);
  if (!source.label || source.label === kind) return label;
  if (source.label.startsWith(kind)) return label + source.label.slice(kind.length);
  return `${label} · ${source.label}`;
}

export function sourceClass(source: SourceRef | null): string {
  if (!source) return "src-manual";
  switch (source.kind) {
    case "lark":
      return "src-lark";
    case "github":
      return "src-github";
    case "schedule":
      return "src-schedule";
    case "agent":
      return "src-agent";
    case "capture":
      return "src-capture";
    default:
      return "src-manual";
  }
}

export function initials(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "?";
  const first = Array.from(trimmed)[0];
  return first.toUpperCase();
}

export function agentColor(agent: Agent | undefined, fallback = "#0a84ff"): string {
  return agent?.color || fallback;
}

export function relativeTime(value: string | null | undefined): string {
  if (!value) return "";
  const date = new Date(value);
  const now = Date.now();
  const diff = now - date.getTime();
  if (Number.isNaN(diff)) return "";
  const minute = 60_000;
  if (diff < minute) return t("刚刚");
  if (diff < 60 * minute) return t("{0} 分钟前", Math.floor(diff / minute));
  if (diff < 24 * 60 * minute) return t("{0} 小时前", Math.floor(diff / (60 * minute)));
  if (diff < 48 * 60 * minute) return t("昨天");
  if (diff < 7 * 24 * 60 * minute) return t("{0} 天前", Math.floor(diff / (24 * 60 * minute)));
  return date.toLocaleDateString(interfaceLanguage(), { month: "short", day: "numeric" });
}

export function clockTime(value: string | null | undefined): string {
  if (!value) return "";
  return new Date(value).toLocaleTimeString(interfaceLanguage(), {
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function dueLabel(value: string | null): string {
  if (!value) return "";
  const date = new Date(value);
  return date.toLocaleDateString(interfaceLanguage(), { month: "short", day: "numeric" });
}

export function dateTime(value: string, timeZone?: string): string {
  return new Date(value).toLocaleString(interfaceLanguage(), { dateStyle: "medium", timeStyle: "short", timeZone });
}

export function followupLabel(at: string): string {
  return t("等待定时跟进 · {0}", dateTime(at));
}

export function truncate(value: string, length: number): string {
  if (value.length <= length) return value;
  return `${value.slice(0, length)}…`;
}

export function groupIsWorkspaceRestricted(group?: Group | null): boolean {
  return Boolean(group && (group.restrictWorkspaces || group.allowedWorkspaceIds.length > 0));
}

export function groupAllowsWorkspace(group: Group | null | undefined, workspaceId: string): boolean {
  return !group || !groupIsWorkspaceRestricted(group) || group.allowedWorkspaceIds.includes(workspaceId);
}

const EFFORT_LABELS: Record<string, string> = {
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
  ultra: "Ultra",
  persistent: "Persistent",
};

export function formatEffortLabel(effort?: string | null): string {
  const key = effort?.trim().toLowerCase();
  if (!key) return "Medium";
  return EFFORT_LABELS[key] ?? effort!.trim();
}

export function effortBucket(effort?: string | null): Effort {
  const key = effort?.trim().toLowerCase();
  if (key === "low" || key === "minimal" || key === "none") return "low";
  if (key === "high" || key === "xhigh" || key === "max" || key === "ultra" || key === "persistent") return "high";
  return "medium";
}

const QUESTION_PREFIXES = ["等待回答：", "待回答："] as const;
const QUESTION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function formatNeedsMeReason(
  reason: string | null | undefined,
  pendingActions?: PendingAction[],
  todoId?: string,
): string {
  const text = reason?.trim() ?? "";
  if (!text) return "";
  const prefix = QUESTION_PREFIXES.find((candidate) => text.startsWith(candidate));
  if (prefix) {
    const rest = text.slice(prefix.length).trim();
    if (QUESTION_UUID_RE.test(rest)) {
      const matched = pendingActions?.find(
        (action) =>
          action.id === rest
          || (todoId && action.todoId === todoId && action.action.kind === "askUser" && action.status === "pending"),
      );
      const firstLine = matched?.detail
        ?.split(/\r?\n/)
        .map((line) => line.trim())
        .find(Boolean);
      return firstLine ? `${prefix}${truncate(firstLine, 60)}` : t("等待回答");
    }
  }
  return text;
}
