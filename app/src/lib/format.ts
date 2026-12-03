import { t } from "./i18n";
import { interfaceLanguage } from "./preferences";
import type {
  Agent,
  ApprovalReviewer,
  Effort,
  Priority,
  Quadrant,
  RuntimeKind,
  SessionStatus,
  SourceRef,
  TodoStatus,
} from "../protocol";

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
  auto_review: "Codex 自动审查",
};

export const runtimeLabel: Record<RuntimeKind, string> = {
  codex: "Codex",
  dsh: "DSH",
  antigravity: "Antigravity",
  fake: "Fake",
};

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

export function truncate(value: string, length: number): string {
  if (value.length <= length) return value;
  return `${value.slice(0, length)}…`;
}

export function isToday(value: string | null): boolean {
  if (!value) return false;
  const date = new Date(value);
  const now = new Date();
  return (
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  );
}
