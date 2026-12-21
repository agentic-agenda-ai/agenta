import { t } from "../lib/i18n";
import { runtimeStatusLabel } from "../lib/format";
import { runtimeBroken } from "./runtimeUpdateModel";
import type {
  RuntimeInfo,
  RuntimeInstallSource,
  RuntimeUpdateCapability,
  RuntimeUpdatePhase,
  UpdateSettingsParams,
} from "../protocol";

export const INSTALL_SOURCE_LABELS: Record<RuntimeInstallSource, string> = {
  managed: "Agenta 托管",
  npm_global: "npm 全局",
  homebrew: "Homebrew",
  app_bundle: "应用内置",
  t3_managed: "T3 托管",
  path: "PATH",
  custom: "自定义路径",
};

export const UPDATE_CAPABILITY_LABELS: Record<RuntimeUpdateCapability, string> = {
  auto_managed: "Agenta 托管更新",
  package_manager: "包管理器",
  app_external: "外部安装",
  manual: "手动更新",
};

export const UPDATE_PHASE_LABELS: Record<RuntimeUpdatePhase, string> = {
  idle: "空闲",
  checking: "检查中",
  updating: "更新中",
  verifying: "校验中",
  succeeded: "已完成",
  failed: "失败",
  cancelled: "已取消",
};

export function formatVersion(version: string | null | undefined): string | undefined {
  const cleaned = version?.replace(/^codex-cli\s+/, "").trim();
  if (!cleaned) return undefined;
  return cleaned.startsWith("v") ? cleaned : `v${cleaned}`;
}

export function runtimeEnabled(runtime: RuntimeInfo): boolean {
  return runtime.enabled !== false;
}

export function runtimeReady(runtime: RuntimeInfo): boolean {
  return runtime.available && runtime.adapterReady && (runtime.loggedIn || runtime.kind === "fake");
}

export function runtimeDisplayStatus(
  runtime: RuntimeInfo,
  enabledOverride?: boolean,
): { label: string; tone: "ok" | "warn" | "off" } {
  const enabled = enabledOverride === undefined ? runtimeEnabled(runtime) : enabledOverride;
  if (!enabled) return { label: "已停用", tone: "off" };
  if (runtimeBroken(runtime)) return { label: "已损坏", tone: "warn" };
  const tone: "ok" | "warn" | "off" = !runtime.available
    ? "off"
    : runtimeReady(runtime) ? "ok" : "warn";
  return { label: runtimeStatusLabel(runtime), tone };
}

export function installSourceText(source: RuntimeInstallSource | null | undefined): string | undefined {
  if (!source) return undefined;
  return t(INSTALL_SOURCE_LABELS[source] ?? source);
}

export function updateCapabilityText(capability: RuntimeUpdateCapability | null | undefined, source?: RuntimeInstallSource | null): string | undefined {
  if (!capability) return undefined;
  if (capability === "auto_managed" && source && source !== "managed") return t("可由 Agenta 托管");
  return t(UPDATE_CAPABILITY_LABELS[capability] ?? capability);
}

export function updatePhaseText(phase: RuntimeUpdatePhase | string | null | undefined): string {
  if (!phase) return "";
  return t(UPDATE_PHASE_LABELS[phase as RuntimeUpdatePhase] ?? phase);
}

const URL_CREDENTIALS = /([a-z][a-z0-9+.-]*:\/\/)[^/\s?#]*@/gi;
const SECRET_TOKENS = /(?:\bsk-[A-Za-z0-9_-]{4,}|\bAIza[A-Za-z0-9_-]{4,}|\bBearer\s+[A-Za-z0-9._~+/=-]+)/gi;
const SECRET_FIELDS = /((?:token|password|secret|api[_-]?key|_auth)\s*[:=]\s*)[^\s,;]+/gi;

// Daemon redacts at the boundary; keep a second pass here so diagnostics,
// update logs and cached errors never leak credentials through the UI.
export function redactSensitiveText(input: string | null | undefined): string {
  if (!input) return "";
  return input
    .replace(URL_CREDENTIALS, "$1***@")
    .replace(SECRET_TOKENS, (match) => {
      if (/^Bearer/i.test(match)) return "Bearer ***";
      if (/^sk-/i.test(match)) return "sk-***";
      return "AIza***";
    })
    .replace(SECRET_FIELDS, "$1***");
}

const SENSITIVE_ENV_KEY = /(KEY|TOKEN|SECRET|PASSWORD|AUTH)/i;

export function isSensitiveEnvKey(key: string, explicitKeys: readonly string[] = []): boolean {
  const trimmed = key.trim();
  if (!trimmed) return false;
  if (SENSITIVE_ENV_KEY.test(trimmed)) return true;
  const upper = trimmed.toUpperCase();
  return explicitKeys.some((entry) => entry.trim().toUpperCase() === upper);
}

export { mergeCustomModels } from "../lib/model-favorites";

export function settingsParams(extra: Partial<UpdateSettingsParams>): UpdateSettingsParams {
  return {
    defaultAgentId: null,
    defaultGroupId: null,
    routerAgentId: null,
    defaultWorkspaceId: null,
    clearDefaultWorkspace: null,
    theme: null,
    captureShortcut: null,
    weeklyReview: null,
    chiefReview: null,
    ...extra,
  };
}

export function directoryOf(target: string): string | undefined {
  const trimmed = target.trim();
  if (!trimmed) return undefined;
  const index = trimmed.lastIndexOf("/");
  if (index < 0) return undefined;
  return index === 0 ? "/" : trimmed.slice(0, index);
}

export function appBundleOf(target: string | null | undefined): string | undefined {
  if (!target) return undefined;
  const match = /^(.*?\.app)(?:\/|$)/.exec(target.trim());
  return match ? match[1] : undefined;
}

// Agenta's home is normally ~/.agenta; DSH keeps credentials in ~/.dsh.
export function dshConfigDir(agentaHome: string | null | undefined): string | null {
  if (!agentaHome) return null;
  const match = /^(.*?)\/?\.agenta\/?$/.exec(agentaHome.trim());
  if (!match) return null;
  return `${match[1] || ""}/.dsh`;
}

export function proxySummary(
  env: Record<string, string | undefined> | undefined,
  sensitiveKeys: readonly string[] = [],
): string {
  const entries = Object.entries(env ?? {})
    .filter(([key, value]) => typeof value === "string" && value !== "" && /^(https?|all|no)_proxy$/i.test(key))
    .sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return t("未配置代理");
  return entries
    .map(([key, value]) => isSensitiveEnvKey(key, sensitiveKeys)
      ? `${key}=***`
      : `${key}=${redactSensitiveText(value)}`)
    .join(" · ");
}

export function envDiagnosticSummary(
  env: Record<string, string | undefined> | undefined,
  sensitiveKeys: readonly string[] = [],
): string {
  const entries = Object.entries(env ?? {})
    .filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1] !== "")
    .sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return t("未配置");
  return entries
    .map(([key, value]) => `${key}=${isSensitiveEnvKey(key, sensitiveKeys) ? "***" : redactSensitiveText(value)}`)
    .join("\n");
}
