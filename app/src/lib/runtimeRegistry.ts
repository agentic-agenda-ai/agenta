import type { RuntimeCapabilities, RuntimeKind } from "../protocol";

export type RuntimeRegistration = {
  kind: RuntimeKind;
  label: string;
  order: number;
  installTip?: { message: string; command?: string };
  nativeArtifacts: boolean;
  acceptEditsRequiresCommands: boolean;
  capabilities: RuntimeCapabilities;
};

// Mirrors RuntimeKind::capabilities in agenta-protocol. Older daemons and
// saved bootstrap payloads may omit newer fields; these registrations are the
// single fallback source for labels, ordering and provider capabilities.
const DEFAULT_RUNTIME_CAPABILITIES: RuntimeCapabilities = {
  streaming: true,
  approvals: true,
  interrupt: true,
  resume: false,
  plan: true,
  mcp: true,
  images: false,
  contextInjection: "prompt_envelope",
  midTurnSteer: false,
  permissionSwitch: "hot_reload",
  permissionPreset: "none",
  nativeBlockingQuestion: false,
  nativeAsyncQuestion: false,
  nativeSchedule: false,
  supportsLongMcpToolTimeout: false,
  supportsElicitation: false,
  questionProtocol: "none",
  resumeFromFailed: false,
  requiresNativeSessionId: false,
  supportsAsyncMidturnMessages: false,
  accountIsolation: "none",
  modelCatalogSource: "static",
};

const ACP_RUNTIME_CAPABILITIES: RuntimeCapabilities = {
  ...DEFAULT_RUNTIME_CAPABILITIES,
  supportsElicitation: true,
  resume: true,
  plan: false,
  resumeFromFailed: true,
  requiresNativeSessionId: true,
  modelCatalogSource: "acp_config_options",
};

type RuntimeDefinition = Omit<RuntimeRegistration, "kind">;

const REGISTRATIONS: Record<RuntimeKind, RuntimeDefinition> = {
  codex: {
    installTip: { message: "未安装 Codex CLI。可在终端执行：", command: "npm i -g @openai/codex" },
    label: "Codex",
    order: 0,
    nativeArtifacts: false,
    acceptEditsRequiresCommands: false,
    capabilities: {
      ...DEFAULT_RUNTIME_CAPABILITIES,
      resume: true,
      images: true,
      contextInjection: "native_additional_context",
      midTurnSteer: true,
      nativeBlockingQuestion: true,
      nativeAsyncQuestion: true,
      supportsLongMcpToolTimeout: true,
      supportsElicitation: true,
      questionProtocol: "native_blocking_rpc",
      resumeFromFailed: true,
      requiresNativeSessionId: true,
      supportsAsyncMidturnMessages: true,
      accountIsolation: "home_dir_override",
      modelCatalogSource: "runtime_rpc",
    },
  },
  antigravity: {
    installTip: { message: "未安装 Antigravity CLI。请先安装本机 Antigravity CLI / ACP 入口，或在下方手动指定可执行文件路径。" },
    label: "Antigravity",
    order: 1,
    nativeArtifacts: true,
    acceptEditsRequiresCommands: false,
    capabilities: {
      ...ACP_RUNTIME_CAPABILITIES,
      permissionSwitch: "reconnect_same_session",
      permissionPreset: "antigravity",
      nativeBlockingQuestion: true,
      nativeSchedule: true,
      questionProtocol: "tool_call_intercept",
    },
  },
  dsh: {
    installTip: { message: "未安装 DSH CLI。请先安装并配置本机 dsh CLI，或在下方手动指定可执行文件路径。" },
    label: "DSH",
    order: 2,
    nativeArtifacts: false,
    acceptEditsRequiresCommands: false,
    capabilities: {
      ...ACP_RUNTIME_CAPABILITIES,
      permissionSwitch: "launch_only",
      permissionPreset: "dsh",
    },
  },
  claude: {
    installTip: { message: "安装适配器后，请配置 Claude Code API 凭据并重新检测。", command: "npm i -g @agentclientprotocol/claude-agent-acp@0.118.1" },
    label: "Claude Code",
    order: 3,
    nativeArtifacts: false,
    acceptEditsRequiresCommands: true,
    capabilities: {
      ...ACP_RUNTIME_CAPABILITIES,
      nativeBlockingQuestion: true,
    },
  },
  fake: {
    label: "Fake",
    order: 4,
    nativeArtifacts: false,
    acceptEditsRequiresCommands: false,
    capabilities: {
      ...DEFAULT_RUNTIME_CAPABILITIES,
      mcp: false,
      resumeFromFailed: true,
    },
  },
};

const RUNTIME_KINDS = Object.keys(REGISTRATIONS) as RuntimeKind[];

export const RUNTIME_ORDER: readonly RuntimeKind[] = [...RUNTIME_KINDS].sort(
  (a, b) => REGISTRATIONS[a].order - REGISTRATIONS[b].order,
);

export const runtimeLabel: Record<RuntimeKind, string> = Object.fromEntries(
  RUNTIME_KINDS.map((kind) => [kind, REGISTRATIONS[kind].label]),
) as Record<RuntimeKind, string>;

export function runtimeRegistration(kind: RuntimeKind | undefined): RuntimeRegistration | undefined {
  if (!kind || !Object.hasOwn(REGISTRATIONS, kind)) return undefined;
  return { kind, ...REGISTRATIONS[kind] };
}

export function legacyRuntimeCapabilitiesFor(kind: RuntimeKind | undefined): RuntimeCapabilities {
  const definition = kind && Object.hasOwn(REGISTRATIONS, kind) ? REGISTRATIONS[kind] : undefined;
  return { ...(definition?.capabilities ?? DEFAULT_RUNTIME_CAPABILITIES) };
}

export function hasNativeArtifacts(kind: RuntimeKind | undefined): boolean {
  return Boolean(kind && Object.hasOwn(REGISTRATIONS, kind) && REGISTRATIONS[kind].nativeArtifacts);
}

export function acceptEditsRequiresCommands(kind: RuntimeKind | undefined): boolean {
  return Boolean(kind && Object.hasOwn(REGISTRATIONS, kind) && REGISTRATIONS[kind].acceptEditsRequiresCommands);
}
