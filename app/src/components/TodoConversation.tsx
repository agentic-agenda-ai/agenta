import { useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type Ref } from "react";
import { t } from "../lib/i18n";
import type { AcpOptionSelection, Agent, CodexTurnOptions, RuntimeKind, Session, SessionEvent, UploadAttachment } from "../protocol";
import { dateTime, runtimeLabel, sessionStatusLabel } from "../lib/format";
import { useApp } from "../state";
import { SessionConversation, type SessionConversationProps } from "./SessionConversation";
import { ConversationFiles, ConversationFilesDialog } from "./ConversationFiles";
import { ComposerPalette, type ComposerPaletteItem } from "./ComposerPalette";
import { reasoningName, useCodexComposer } from "./useCodexComposer";
import { useAcpConversation } from "./useAcpConversation";
import { ConversationPrompt } from "./ConversationPrompt";
import { ConversationContextStrip } from "./ConversationContextStrip";
import { useConversationDraft } from "../lib/conversation-drafts";
import { appendConversationContext, conversationContextKey, type ConversationContextRef } from "../lib/conversation-context";
import { externalConversationUrl } from "../lib/conversation-links";
import { openMessage } from "./ConversationSearch";
import { ConversationQueuePanel, useConversationQueue } from "./ConversationQueuePanel";
import { ConversationInteraction } from "./ConversationInteraction";
import "./ConversationComposer.css";

export function canStopConversation(session: Session | undefined) {
  return session?.status === "starting" || session?.status === "running" || session?.status === "waiting_approval";
}

export function TodoConversationStatus({ session, events, connected, submitting, stopping }: {
  session: Session | undefined;
  events: SessionEvent[] | undefined;
  connected: boolean;
  submitting: boolean;
  stopping: boolean;
}) {
  const status = session?.pendingApproval ? "waiting_approval" : session?.status;
  const question = activeQuestion(events, session);
  const lastTurn = status === "waiting_input"
    ? events?.reduce<SessionEvent | undefined>((last, event) => {
      if (event.kind === "turn_started" || event.kind === "user_message") return undefined;
      return event.kind === "turn_completed" || event.kind === "error" ? event : last;
    }, undefined)
    : undefined;
  let label: string | undefined;
  let tone = "idle";
  if (!connected) {
    label = "未连接";
    tone = "attention";
  } else if (stopping) {
    label = "正在停止…";
    tone = "active";
  } else if (status === "waiting_approval") {
    label = "等待你的审批";
    tone = "attention";
  } else if (question) {
    label = "等待你的回答";
    tone = "attention";
  } else if (status === "running") {
    label = "Agent 正在运行…";
    tone = "active";
  } else if (status === "starting" || submitting) {
    label = status === "starting" || !session ? "正在启动 Agent…" : "发送中";
    tone = "active";
  } else if (status === "failed" || lastTurn?.kind === "error" || lastTurn?.status === "failed") {
    label = "执行失败";
    tone = "error";
  } else if (status === "interrupted" || lastTurn?.status === "interrupted") {
    label = "已停止";
  } else if (status === "completed" || lastTurn?.status === "completed" || lastTurn?.status === "end_turn") {
    label = "本轮已完成";
  } else if (status) {
    label = sessionStatusLabel[status];
  }
  return (
    <div className="todo-conversation-status" data-tone={tone} role="status">
      {label ? <><span className="todo-status-dot" aria-hidden="true" />{t(label)}</> : null}
    </div>
  );
}

type ComposerCommand = { name: string; description: string; inputHint?: string };
type ComposerModelChoice = { id: string; name: string; description?: string; provider?: string; codexFast?: boolean };

type ComposerMetadata = {
  model?: string | null;
  modelProvider?: string | null;
  effort?: string | null;
  images?: boolean | null;
  embeddedContext?: boolean | null;
  reviewRootVerified?: boolean | null;
  serviceTier?: string | null;
  commands?: ComposerCommand[];
  modelChoices?: ComposerModelChoice[];
  modelChoiceId?: string | null;
  permissionMode?: string | null;
  permissionModes?: string[];
  contextUsage?: { usedTokens?: number; contextWindowTokens?: number };
  rateLimits?: Array<{ limitId?: string; limitName?: string; primary?: UsageWindow; secondary?: UsageWindow }>;
  runtimeLimit?: { kind: string; willRetry?: boolean };
};

type UsageWindow = { usedPercent?: number; resetsAt?: number; windowDurationMins?: number };

function activeQuestion(events: SessionEvent[] | undefined, session: Session | undefined): SessionEvent | undefined {
  if (!session || !canStopConversation(session) || !events) return;
  const resolved = new Set<string>();
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event.kind === "turn_completed") break;
    const requestId = asRecord(event.data)?.requestId;
    if (typeof requestId !== "string") continue;
    if (event.kind === "question_resolved") resolved.add(requestId);
    if (event.kind === "question_requested" && !resolved.has(requestId)) return event;
  }
}

type ConversationIdentityProps = {
  session?: Session;
  draftAgent?: Agent;
  events?: SessionEvent[];
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function readComposerMetadata(events: SessionEvent[] | undefined, sessionId: string | undefined): ComposerMetadata {
  const metadata: ComposerMetadata = {};
  if (!sessionId || !events) return metadata;

  const updates = events
    .filter((event) => event.sessionId === sessionId && event.kind === "status")
    .sort((left, right) => left.seq - right.seq);
  for (const event of updates) {
    const update = asRecord(asRecord(event.data)?.composer);
    if (!update) continue;
    for (const key of ["model", "modelProvider", "effort", "serviceTier", "permissionMode"] as const) {
      const value = update[key];
      if (typeof value === "string" || value === null) metadata[key] = value;
    }
    for (const key of ["images", "embeddedContext", "reviewRootVerified"] as const) {
      const value = update[key];
      if (typeof value === "boolean" || value === null) metadata[key] = value;
    }
    if (Array.isArray(update.commands)) {
      metadata.commands = update.commands.flatMap((value) => {
        const command = asRecord(value);
        if (typeof command?.name !== "string" || !/^[^/\s]+$/.test(command.name) ||
            typeof command.description !== "string") return [];
        return [{
          name: command.name,
          description: command.description,
          inputHint: typeof command.inputHint === "string" ? command.inputHint : undefined,
        }];
      });
    } else if (update.commands === null) {
      metadata.commands = [];
    }
    if (Array.isArray(update.modelChoices)) {
      metadata.modelChoices = update.modelChoices.flatMap((value) => {
        const choice = asRecord(value);
        if (typeof choice?.id !== "string" || typeof choice.name !== "string") return [];
        return [{ id: choice.id, name: choice.name,
          provider: typeof choice.provider === "string" ? choice.provider : undefined,
          description: typeof choice.description === "string" ? choice.description : undefined }];
      });
    }
    if (typeof update.modelChoiceId === "string" || update.modelChoiceId === null) {
      metadata.modelChoiceId = update.modelChoiceId;
    }
    if (Array.isArray(update.permissionModes)) {
      metadata.permissionModes = update.permissionModes.filter((mode): mode is string => typeof mode === "string");
    }
    if ("contextUsage" in update) metadata.contextUsage = asRecord(update.contextUsage) as ComposerMetadata["contextUsage"];
    if ("runtimeLimit" in update) metadata.runtimeLimit = asRecord(update.runtimeLimit) as ComposerMetadata["runtimeLimit"];
    if (Array.isArray(update.rateLimits)) metadata.rateLimits = update.rateLimits.filter(asRecord) as ComposerMetadata["rateLimits"];
  }
  return metadata;
}

function decodeModel(runtime: RuntimeKind | undefined, id: string): { model: string; provider?: string } {
  if (runtime === "dsh" && id.startsWith("[")) {
    try {
      const pair: unknown = JSON.parse(id);
      if (Array.isArray(pair) && pair.length === 2 && typeof pair[0] === "string" && typeof pair[1] === "string") {
        return { model: pair[1], provider: pair[0] || undefined };
      }
    } catch {
      // Keep the reported identifier if it isn't a provider/model pair.
    }
  }
  return { model: id };
}

function modelProviderLabel(provider?: string) {
  if (provider === "deepseek-account") return t("DeepSeek 账号");
  if (provider === "aicolate") return "Aicolate";
  return provider;
}

const aicolateModelLabels = new Map([
  ["deepseek-ai/deepseek-v41-flash-1017-online", "DeepSeek-V4.1-Flash"],
  ["private/kimi-k3.1-pro", "Kimi K3.1 Pro"],
]);

function modelDisplayName(model: string, name: string, provider?: string) {
  return (provider === "aicolate" ? aicolateModelLabels.get(model) : undefined) ?? name;
}

function modelPaletteItems(
  choices: ComposerModelChoice[],
  runtime: RuntimeKind | undefined,
  activeId: string | undefined,
  disabled: boolean,
): ComposerPaletteItem[] {
  const groups = new Map<string | undefined, ComposerPaletteItem[]>();
  for (const choice of choices) {
    const { model, provider } = decodeModel(runtime, choice.id);
    const name = choice.name || model;
    const title = modelDisplayName(model, name, provider);
    const section = modelProviderLabel(choice.provider ?? provider);
    const item: ComposerPaletteItem = {
      id: choice.id,
      title,
      section,
      description: title !== name ? t("目录名 {0}", name) : undefined,
      tooltip: choice.description?.trim(),
      detail: choice.codexFast ? t("支持快速模式") : undefined,
      checked: choice.id === activeId,
      disabled,
    };
    const group = groups.get(section);
    if (group) group.push(item);
    else groups.set(section, [item]);
  }
  return Array.from(groups.values()).flat();
}

function useConversationDetails({ session, draftAgent, events }: ConversationIdentityProps) {
  const { bootstrap } = useApp();
  const sessionId = session?.id;
  const metadata = useMemo(() => readComposerMetadata(events, sessionId), [events, sessionId]);
  const configured = session ?? draftAgent;
  const runtime = configured?.runtime;
  const info = bootstrap?.runtimes.find((entry) => entry.kind === runtime);
  const modelId = metadata.model?.trim() || configured?.model.trim() || "";
  const decoded = decodeModel(runtime, modelId);
  const provider = metadata.modelProvider?.trim() || decoded.provider;
  const catalogModel = info?.models.find((model) => model.id === modelId) ?? info?.models.find((model) => {
    const candidate = decodeModel(runtime, model.id);
    return candidate.model === decoded.model && (!candidate.provider || candidate.provider === provider);
  });
  const acp = runtime === "dsh" || runtime === "antigravity";
  const effort = metadata.effort === undefined && (!session || !acp) && catalogModel?.efforts.length !== 0
    ? configured?.effort : metadata.effort?.trim();
  const name = catalogModel?.name || decoded.model;
  const model = runtime === "dsh" ? modelDisplayName(decoded.model, name, provider) : name;
  const identity = { runtime, model, provider, effort };
  return { identity, metadata, modelId, images: metadata.images ?? info?.capabilities.images, models: info?.models ?? [] };
}

function ConversationIdentityLabel({ runtime, model, provider, effort }: ReturnType<typeof useConversationDetails>["identity"]) {
  if (!runtime) return null;
  const effortName = effort && reasoningName(effort);
  const providerName = modelProviderLabel(provider) ?? t(runtime === "fake" ? "本地模拟" : "提供方未报告");
  const details = [runtimeLabel[runtime], model, providerName, effortName].filter(Boolean).join(" · ");
  const description = [
    `${t("运行时")} ${runtimeLabel[runtime]}`,
    model && `${t("模型")} ${model}`,
    `${t("模型提供方")} ${providerName}`,
    effortName && `${t("思考强度")} ${effortName}`,
  ].filter(Boolean).join(" · ");
  return <span className="conversation-identity" title={description}>{details}</span>;
}

export function ConversationIdentity(props: ConversationIdentityProps) {
  const { identity } = useConversationDetails(props);
  return <ConversationIdentityLabel {...identity} />;
}

const maxFiles = 4;
const maxFileBytes = 4 * 1024 * 1024;
const maxTotalBytes = 8 * 1024 * 1024;
const commandPrefix = /^\s*\/([^/\s]*)$/;
const inlineTrigger = /(?:^|\s)([@#$])((?!\s)[^@#$\n]*|)$/;

function readAttachment(file: File): Promise<UploadAttachment> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    const fail = () => reject(new Error(t("无法读取附件「{0}」。", file.name)));
    reader.onerror = fail;
    reader.onabort = fail;
    reader.onload = () => {
      const url = reader.result;
      const comma = typeof url === "string" ? url.indexOf(",") : -1;
      if (typeof url !== "string" || comma < 0 || !url.slice(0, comma).endsWith(";base64")) {
        fail();
        return;
      }
      resolve({ name: file.name, mimeType: file.type || "application/octet-stream", data: url.slice(comma + 1) });
    };
    try {
      reader.readAsDataURL(file);
    } catch {
      fail();
    }
  });
}

export type ComposerSendInput = {
  text: string;
  attachments: UploadAttachment[];
  codexOptions?: CodexTurnOptions;
  keepDraft?: boolean;
  expectedTurnId?: string;
  queue?: boolean;
  modelOverride?: string;
  acpOptions?: AcpOptionSelection[];
};

export type ComposerDraftPatch = {
  text?: string;
  files?: File[];
  reference?: ConversationContextRef;
};

type ConversationComposerProps = ConversationIdentityProps & {
  connected: boolean;
  submitting: boolean;
  stopping: boolean;
  draftKey: string;
  draftPatch?: ComposerDraftPatch;
  onDraftPatchApplied?: (patch: ComposerDraftPatch) => void;
  focusOnMount?: boolean;
  todoId?: string;
  groupId?: string;
  onSend: (input: ComposerSendInput) => Promise<boolean>;
  onStop: (session: Session) => void;
  inputRef?: Ref<HTMLTextAreaElement>;
  canSubmit?: boolean;
  workspaceIsGit?: boolean;
  reviewWorkspaceId?: string;
  onUseTemporary?: () => void;
};

type PalettePanel = "commands" | "context" | "modes" | "models" | "reasoning" | "review" | "branches" | "status"
  | "mentions" | "prs" | "skills" | "nativeOptions" | "nativeValues" | "permissions";

export function ConversationComposer(props: ConversationComposerProps) {
  return <SessionComposer key={props.draftKey} {...props} />;
}

function SessionComposer(props: ConversationComposerProps) {
  const { session, draftAgent, events, connected, submitting, stopping, draftKey, draftPatch, onDraftPatchApplied, todoId, groupId,
    onSend, onStop, inputRef, canSubmit = true, workspaceIsGit = false, reviewWorkspaceId, onUseTemporary,
    focusOnMount = true } = props;
  const { rpc, bootstrap, toast } = useApp();
  const { draft, setDraft, clearDraft, ready: draftReady, error: draftError } = useConversationDraft(draftKey);
  const stash = useConversationDraft(`${draftKey}:stash`);
  const { text } = draft;
  const onText = (value: string) => setDraft({ text: value });
  const { queue, request: queueRequest } = useConversationQueue(session?.id, connected);
  const { identity, metadata, modelId, images, models } = useConversationDetails(props);
  const question = activeQuestion(events, session);
  const codex = identity.runtime === "codex";
  const acp = identity.runtime === "dsh" || identity.runtime === "antigravity";
  const codexSetup = useCodexComposer(session, draftAgent, models, reviewWorkspaceId);
  const acpSetup = useAcpConversation(session, draftAgent, events, reviewWorkspaceId, todoId, groupId, connected);
  const { options: settings } = codexSetup;
  const selectedModel = models.find((model) => model.id === (settings.model ?? modelId));
  const selectedEffort = settings.reasoningEffort ?? identity.effort;
  const selectedFast = settings.fast ?? (metadata.serviceTier === "priority" || metadata.serviceTier === "fast");
  const [acpActive, setAcpActive] = useState<boolean>();
  const [fileReferenceOpen, setFileReferenceOpen] = useState(false);
  const [codexCatalog, setCodexCatalog] = useState<ComposerCommand[]>();
  const [attachmentError, setAttachmentError] = useState("");
  const [cursor, setCursor] = useState(text.length);
  const [skillList, setSkillList] = useState<Array<{ name: string; description?: string }>>([]);
  const [pullRequests, setPullRequests] = useState<Array<{ number: number; title: string; url: string }>>([]);
  const [activeNativeOption, setActiveNativeOption] = useState<string>();
  const lastDraftPatch = useRef<ComposerDraftPatch | undefined>(undefined);
  const [sending, setSending] = useState(false);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const [panel, setPanel] = useState<PalettePanel | null>(null);
  const [parentPanel, setParentPanel] = useState<PalettePanel>();
  const [filterSlash, setFilterSlash] = useState(false);
  const [filter, setFilter] = useState("");
  const [branches, setBranches] = useState<string[]>();
  const [activeCommand, setActiveCommand] = useState(0);
  const [historyIndex, setHistoryIndex] = useState<number>();
  const textarea = useRef<HTMLTextAreaElement>(null);
  const paletteSearch = useRef<HTMLInputElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const mounted = useRef(false);
  const sendingNow = useRef(false);
  const composing = useRef(false);
  const commandsId = useId();
  const inputHintId = useId();
  const attachmentHelpId = useId();
  const trigger = inlineTrigger.exec(text.slice(0, cursor));
  const triggerPanel = trigger && (trigger[1] === "@" ? "mentions" : trigger[1] === "#" ? "prs" : "skills");
  const searchablePanel = panel === "models" || panel === "reasoning" || panel === "branches" ||
    ((panel === "mentions" || panel === "prs" || panel === "skills") && triggerPanel !== panel) ||
    (panel === "commands" && !filterSlash);
  const pending = { files: draft.files, error: attachmentError };

  useImperativeHandle(inputRef, () => textarea.current!, []);
  useEffect(() => { if (draftReady && focusOnMount) textarea.current?.focus(); }, [draftReady, focusOnMount]);

  useEffect(() => {
    if (!draftPatch || !draftReady || !stash.ready || lastDraftPatch.current === draftPatch) return;
    lastDraftPatch.current = draftPatch;
    if (draftPatch.reference) addReference(draftPatch.reference);
    else {
      if (hasConversationDraft(draft) && !hasConversationDraft(stash.draft)) stash.setDraft(draft);
      setDraft({ text: draftPatch.text ?? "", files: draftPatch.files ?? [], context: [] });
    }
    onDraftPatchApplied?.(draftPatch);
    requestAnimationFrame(() => textarea.current?.focus());
  }, [draftPatch, draftReady, stash.ready, onDraftPatchApplied, setDraft]);

  const allowedPaths = bootstrap?.groups.find((group) =>
    group.id === (session?.groupId ?? groupId ?? bootstrap.settings.defaultGroupId))?.allowedWorkspaceIds;
  const allowedWorkspaceId = session?.workspaceId ?? reviewWorkspaceId;
  const contextSessions = (bootstrap?.sessions ?? []).filter((candidate) =>
    candidate.id !== session?.id && candidate.status !== "archived");

  useEffect(() => {
    if (panel !== "skills" || !connected || !(session?.agentId ?? draftAgent?.id)) return;
    let active = true;
    void rpc<typeof skillList>("runtime.conversationSkills", {
      agentId: session?.agentId ?? draftAgent?.id,
      sessionId: session?.id,
      todoId, groupId,
      workspaceId: allowedWorkspaceId,
      temporaryWorkspace: !allowedWorkspaceId,
    }).then((value) => { if (active) setSkillList(value); }).catch(() => {});
    return () => { active = false; };
  }, [panel, connected, session?.id, session?.agentId, draftAgent?.id, todoId, groupId, allowedWorkspaceId, rpc]);

  useEffect(() => {
    if (panel !== "prs" || !allowedWorkspaceId || !connected) return;
    let active = true;
    void rpc<typeof pullRequests>("workspace.conversationPullRequests", { workspaceId: allowedWorkspaceId })
      .then((value) => { if (active) setPullRequests(value); }).catch(() => {});
    return () => { active = false; };
  }, [panel, allowedWorkspaceId, connected, rpc]);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useLayoutEffect(() => {
    paletteSearch.current?.focus();
  }, [panel]);
  useEffect(() => {
    if (!codex || metadata.commands || !connected) return;
    let current = true;
    void rpc<ComposerCommand[]>("runtime.codexCommands").then((commands) => {
      if (current) setCodexCatalog(commands);
    }).catch(() => {});
    return () => { current = false; };
  }, [codex, connected, metadata.commands, rpc]);
  useEffect(() => {
    if (panel !== "branches") return;
    const scope = session ? { sessionId: session.id } : { workspaceId: reviewWorkspaceId };
    let current = true;
    setBranches(undefined);
    void rpc<string[]>("runtime.codexReviewBranches", scope).then((result) => {
      if (current) setBranches(result);
    }).catch(() => { if (current) setBranches([]); });
    return () => { current = false; };
  }, [panel, session?.id, reviewWorkspaceId, rpc]);
  const hasAcpCatalog = Boolean(metadata.modelChoices?.length || metadata.commands?.length);
  useEffect(() => {
    setAcpActive(undefined);
    if (!acp || !session || !connected || !hasAcpCatalog) return;
    let current = true;
    void rpc<boolean>("session.runtimeActive", { sessionId: session.id })
      .then((active) => { if (current) setAcpActive(active); })
      .catch(() => { if (current) setAcpActive(false); });
    return () => { current = false; };
  }, [acp, connected, hasAcpCatalog, rpc, session?.id, session?.status]);

  const nativeCommands = metadata.commands ?? (codex ? codexCatalog ?? [] : acpSetup.catalog?.commands ?? []);
  const runtimeBusy = canStopConversation(session) || Boolean(session?.pendingApproval);
  const busy = submitting || sending || codexSetup.saving || acpSetup.pending;
  const activeModelId = codex ? settings.model ?? modelId
    : session ? metadata.modelChoiceId ?? session.model
    : acpSetup.model ?? draftAgent?.model;
  // A detection probe can see a different catalog from a specific ACP Agent.
  const modelChoices: ComposerModelChoice[] = codex ? models
    : session ? metadata.modelChoices ?? [] : acpSetup.catalog?.modelChoices ?? [];
  const canChooseModel = modelChoices.some((model) => model.id !== activeModelId);
  const modeName = t(settings.planMode ? "计划模式" : "默认模式");
  const canReferenceFile = Boolean(session?.worktreePath && window.agenta?.listSessionFiles);
  const providerName = identity.runtime ? runtimeLabel[identity.runtime] : undefined;
  const providerCommandsPending = acp && metadata.commands === undefined
    && !acpSetup.catalog?.commands;
  const offline = connected ? undefined : t("连接恢复后可用");
  const waitForTurn = session?.pendingApproval ? t("处理审批后可用")
    : runtimeBusy ? t("当前回合结束后可用") : undefined;
  const acpUnavailable = acp && session && acpActive !== true
    ? t(acpActive === undefined ? "正在检查运行时…" : "继续对话后可用")
    : undefined;
  const modelDisabled = offline ?? (acp ? waitForTurn ?? acpUnavailable : undefined);
  const modelItems = modelPaletteItems(modelChoices, identity.runtime, activeModelId,
    busy || Boolean(modelDisabled));
  const activeModelName = modelItems.find((item) => item.checked)?.title ?? identity.model;
  const activeProviderLabel = modelProviderLabel(identity.provider);
  const effortName = selectedEffort ? reasoningName(selectedEffort) : undefined;
  const permissions = metadata.permissionModes ?? [];
  const permissionName = (mode: string) => t(mode === "on-request" ? "按需审批" : mode === "never" ? "不弹审批" : mode);
  const number = new Intl.NumberFormat();
  const context = metadata.contextUsage;
  const contextText = typeof context?.usedTokens === "number" ? (context.contextWindowTokens
    ? `${number.format(context.usedTokens)} / ${number.format(context.contextWindowTokens)}`
    : number.format(context.usedTokens)) : undefined;
  const limits = (metadata.rateLimits ?? []).flatMap((limit) => [limit.primary, limit.secondary]
    .flatMap((window) => typeof window?.usedPercent === "number" ? [{
      ...window, name: limit.limitName ?? limit.limitId ?? providerName,
    }] : []));
  const resetAt = limits.reduce((time, limit) => (limit.usedPercent ?? 0) >= 100 && limit.resetsAt
    ? Math.max(time, limit.resetsAt * 1000) : time, 0);
  const [quotaClock, setQuotaClock] = useState(() => Date.now());
  useEffect(() => {
    if (!metadata.runtimeLimit || resetAt <= quotaClock) return;
    const timer = window.setTimeout(() => setQuotaClock(Date.now()), Math.min(Math.max(resetAt - Date.now(), 0) + 20, 2_147_483_647));
    return () => window.clearTimeout(timer);
  }, [metadata.runtimeLimit?.kind, resetAt, quotaClock]);
  const modelSearchLabel = t("搜索模型或提供方");
  const steerTurnId = codex && session?.status === "running" && !session.pendingApproval && !stopping
    ? session.turnId ?? undefined
    : undefined;
  const reviewAllowed = metadata.reviewRootVerified ?? workspaceIsGit;
  const mentionOptions = [
    ...contextSessions.slice(0, 100).map((entry) => ({
      id: `thread:${entry.id}`, title: entry.title, description: t("对话"), icon: "chat" as const,
    })),
    ...(bootstrap?.workspaces ?? []).filter((workspace) => !allowedPaths?.length || allowedPaths.includes(workspace.id))
      .map((workspace) => ({ id: `project:${workspace.id}`, title: workspace.name, description: workspace.path, icon: "attachment" as const })),
  ];
  const skillSeen = new Map(skillList.map((skill) => [skill.name, skill.description]));
  for (const command of nativeCommands) {
    if (command.name.startsWith("$")) skillSeen.set(command.name.slice(1), command.description);
  }
  const nativeOptions = acpSetup.nativeOptions.filter((option) => option.category !== "model" && option.choices.length > 0);
  const chosenOption = nativeOptions.find((option) => option.id === activeNativeOption);
  const selectOptionValue = (configId: string, currentValue: string | undefined) =>
    acpSetup.choices.find((choice) => choice.configId === configId)?.value ?? currentValue;
  const nativeItems: ComposerPaletteItem[] = nativeCommands
    .filter((command) => !command.name.startsWith("$"))
    .map((command) => {
      const section = providerName;
      if (codex && command.name === "review") return {
        id: "review", title: t("代码审查"), command: "/review", icon: "review", submenu: true,
        section, description: t("审查未提交改动或与基准分支比较"),
        disabled: !reviewAllowed || runtimeBusy || busy || !connected,
        disabledReason: !reviewAllowed ? t("需要 Git 工作区") : offline ?? waitForTurn,
      };
      if (codex && command.name === "compact") return {
        id: "compact", title: t("压缩上下文"), command: "/compact", icon: "compact",
        section, description: t(command.description), disabled: !session || runtimeBusy || busy || !connected,
        disabledReason: !session ? t("有对话内容后可用") : offline ?? waitForTurn,
      };
      return {
        id: `provider:${command.name}`, title: `/${command.name}`, section, description: t(command.description),
        detail: command.inputHint, icon: "command", disabled: runtimeBusy || busy || !connected || Boolean(acpUnavailable),
        disabledReason: offline ?? waitForTurn ?? acpUnavailable,
      };
    });
  const contextItems: ComposerPaletteItem[] = [
    { id: "attach", title: t("添加文件…"), description: t("从本机选择文件并作为附件发送"), icon: "attachment", disabled: busy },
    { id: "reference", title: t("引用会话文件"), description: t("把会话目录中的文件路径加入草稿"), icon: "attachment",
      disabled: !canReferenceFile || busy, disabledReason: canReferenceFile ? undefined : t("会话目录就绪后可用") },
    { id: "mentions", title: t("引用对话或工作区"), icon: "chat", submenu: true },
    { id: "prs", title: t("引用 Pull Request"), icon: "review", submenu: true, disabled: !allowedWorkspaceId },
    { id: "skills", title: t("查找技能"), icon: "command", submenu: true },
  ];
  const appActions: ComposerPaletteItem[] = [
    { id: "context", title: t("添加上下文"), icon: "attachment", submenu: true, disabled: busy },
    { id: "stashDraft", title: t("暂存草稿"), icon: "status", disabled: busy || !stash.ready || !hasConversationDraft(draft) },
    ...(hasConversationDraft(stash.draft) ? [{
      id: "restoreDraft", title: t("取回暂存草稿"), icon: "status" as const, disabled: busy || !stash.ready,
    }] : []),
    ...(onUseTemporary ? [{
      id: "chat", title: t("临时对话"), command: "/chat", description: t("使用独立临时目录"),
      icon: "chat" as const, checked: !reviewWorkspaceId, disabled: busy,
    }] : []),
    ...(canChooseModel ? [{
      id: "model", title: t("模型"), command: "/model", icon: "model" as const,
      detail: activeModelName, submenu: true, disabled: busy || Boolean(modelDisabled),
      disabledReason: modelDisabled,
    }] : []),
    ...(codex ? [{
      id: "plan", title: t("对话模式"), command: "/plan", icon: "plan" as const,
      detail: modeName, submenu: true, disabled: busy || !connected, disabledReason: offline,
    }] : []),
    ...(codex && selectedModel?.efforts.length ? [{
      id: "reasoning", title: t("思考强度"), command: "/reasoning", icon: "reasoning" as const,
      detail: selectedEffort ? reasoningName(selectedEffort) : undefined,
      submenu: true, disabled: busy || !connected, disabledReason: offline,
    }] : []),
    ...(nativeOptions.length ? [{
      id: "nativeOptions", title: t("运行时选项"), icon: "plan" as const, submenu: true,
      disabled: Boolean(modelDisabled) || busy, disabledReason: modelDisabled,
    }] : []),
    ...(permissions.length > 1 && session ? [{
      id: "permissions", title: t("审批方式"), icon: "status" as const, submenu: true,
      disabled: runtimeBusy || busy || !connected, disabledReason: offline ?? waitForTurn,
    }] : []),
    { id: "status", title: t("会话信息"), command: "/status", icon: "status", submenu: true },
  ];
  const rootItems: ComposerPaletteItem[] = [
    ...appActions.map((item) => ({
      ...item, section: "Agenta",
      command: nativeCommands.some((command) => `/${command.name}` === item.command) ? undefined : item.command,
    })),
    ...(codex && (selectedModel?.codexFast || selectedFast) ? [{
      id: "fast", title: t("快速模式"), command: "/fast", icon: "fast" as const, section: providerName,
      description: t(selectedFast ? "恢复标准速度" : "下一轮使用快速服务档"),
      checked: selectedFast, disabled: busy || !connected, disabledReason: offline,
    }] : []),
    ...nativeItems,
  ];
  const panels: Record<PalettePanel, { title: string; items: ComposerPaletteItem[] }> = {
    commands: { title: t("对话操作"), items: rootItems },
    context: { title: t("添加上下文"), items: contextItems },
    modes: { title: t("对话模式"), items: [
      { id: "default", title: t("默认模式"), description: t("按当前 Agent 权限对话和执行"), checked: !settings.planMode, disabled: busy || !connected, icon: "chat" },
      { id: "planMode", title: t("计划模式"), description: t("先讨论方案和生成计划"), checked: Boolean(settings.planMode), disabled: busy || !connected, icon: "plan" },
    ] },
    models: { title: t("选择模型"), items: [
      ...modelItems,
      ...(allowedWorkspaceId && activeModelId && (codex || acp) ? [{
        id: "saveProjectModel", title: t("设为此工作区默认"), icon: "model" as const,
        disabled: busy || Boolean(modelDisabled),
      }] : []),
    ] },
    reasoning: { title: t("思考强度"), items: (selectedModel?.efforts ?? []).map((effort) => ({
      id: effort, title: reasoningName(effort), icon: "reasoning", checked: selectedEffort === effort, disabled: busy,
    })) },
    review: { title: t("代码审查"), items: [
      { id: "changes", title: t("审查未提交改动"), icon: "review", disabled: runtimeBusy || busy },
      { id: "compare", title: t("与基准分支比较"), icon: "review", submenu: true, disabled: runtimeBusy || busy },
    ] },
    branches: { title: t("与基准分支比较"), items: (branches ?? []).map((branch) => ({
      id: branch, title: branch, icon: "review", disabled: runtimeBusy || busy,
    })) },
    status: { title: t("会话信息"), items: [
      { id: "runtime", title: t("运行时"), detail: providerName, disabled: true },
      { id: "activeModel", title: t("模型"), detail: session ? identity.model : activeModelName, disabled: true },
      ...(codex && session && modelId && activeModelId !== modelId ? [{
        id: "nextModel", title: t("下轮模型"), detail: activeModelName, disabled: true,
      }] : []),
      { id: "effort", title: t("思考强度"), detail: effortName, disabled: true },
      { id: "provider", title: t("模型提供方"), detail: activeProviderLabel ?? t("提供方未报告"), disabled: true },
      { id: "state", title: t("状态"), detail: session ? t(sessionStatusLabel[session.status]) : t("新对话"), disabled: true },
      ...(contextText ? [{ id: "usage", title: t("上下文用量"), detail: contextText, disabled: true }] : []),
      ...limits.map((limit, index) => ({
        id: `limit:${index}`, title: limit.name ?? t("运行时用量"),
        detail: [`${limit.usedPercent}%`, limit.windowDurationMins ? t("{0} 分钟窗口", limit.windowDurationMins) : undefined,
          limit.resetsAt ? t("{0} 重置", dateTime(new Date(limit.resetsAt * 1000).toISOString())) : undefined].filter(Boolean).join(" · "),
        disabled: true,
      })),
    ] },
    permissions: { title: t("审批方式"), items: permissions.map((mode) => ({
      id: mode, title: permissionName(mode), icon: "status", checked: metadata.permissionMode === mode,
      description: t(mode === "never" ? "在现有 Agent 权限内运行，超出范围的动作仍会被拒绝。" : "需要授权时在对话里确认。"),
    })) },
    mentions: { title: t("引用对话或工作区"), items: mentionOptions },
    prs: { title: t("引用 Pull Request"), items: pullRequests.map((pr) => ({
      id: String(pr.number), title: `#${pr.number} ${pr.title}`, description: pr.url, icon: "review",
    })) },
    skills: { title: t("查找技能"), items: [...skillSeen].map(([name, description]) => ({
      id: name, title: `$${name}`, description, icon: "command",
    })) },
    nativeOptions: { title: t("运行时选项"), items: nativeOptions.map((option) => ({
      id: option.id, title: option.name, description: option.description, icon: "plan", submenu: true,
      detail: option.choices.find((choice) => choice.value === selectOptionValue(option.id, option.currentValue))?.name,
    })) },
    nativeValues: { title: chosenOption?.name ?? t("运行时选项"), items: (chosenOption?.choices ?? []).map((choice) => ({
      id: choice.value, title: choice.name, description: choice.description, icon: "plan",
      checked: chosenOption && selectOptionValue(chosenOption.id, chosenOption.currentValue) === choice.value,
    })) },
  };
  const menu = panel ? panels[panel] : null;
  const query = panel === "commands" && filterSlash ? commandPrefix.exec(text)?.[1] ?? ""
    : panel === triggerPanel ? trigger?.[2] ?? "" : filter;
  const needle = query.toLowerCase();
  const options = (menu?.items ?? []).filter((item) =>
    [item.id, item.title, item.description, item.command, item.section, item.tooltip]
      .some((part) => part?.toLowerCase().includes(needle)));
  const optionIndex = Math.min(activeCommand, options.length - 1);
  const optionId = optionIndex >= 0 ? `${commandsId}-option-${optionIndex}` : undefined;
  const inputHint = !panel && metadata.commands?.find((command) =>
    text.trimStart().startsWith(`/${command.name} `))?.inputHint;
  const attachmentHelp = [
    t("最多 4 个文件，每个 4 MiB，总计 8 MiB。"),
    images && t("当前运行时支持图片输入。"),
    metadata.embeddedContext ? t("文件内容可作为会话上下文提供。") : t("文件可作为引用提供。"),
  ].filter(Boolean).join(" ");
  const typed = text.trim();
  const hasDraft = Boolean(typed || pending.files.length || draft.context.length);
  const codexAction = /^(?:\/compact|\/review)(?:\s|$)/.test(typed);
  const draftCompact = !session && codex && /^\/compact(?:\s|$)/.test(typed);
  const queueNext = Boolean(session) && (runtimeBusy || Boolean(queue.sendingId));
  const canSend = canSubmit && draftReady && hasDraft && typed !== "/" && !draftCompact && connected && !busy && !stopping;
  const sendLabel = t(queueNext ? "发送到下一轮" : "发送消息");
  const messagePlaceholder = runtimeBusy ? "消息可排到下一轮…"
    : session ? "发消息…" : "告诉 Agent 你想怎么做…";

  function addFiles(files: File[]) {
    if (!draftReady || submitting || sendingNow.current || files.length === 0) return false;
    const next = [...draft.files];
    let total = next.reduce((bytes, file) => bytes + file.size, 0);
    const errors = new Set<string>();
    for (const file of files) {
      if (next.length >= maxFiles) {
        errors.add(t("最多可添加 4 个附件。"));
        break;
      }
      if (file.size > maxFileBytes) errors.add(t("附件「{0}」超过 4 MiB。", file.name));
      else if (total + file.size > maxTotalBytes) errors.add(t("附件总计不能超过 8 MiB。"));
      else { total += file.size; next.push(file); }
    }
    setAttachmentError([...errors].join(" "));
    if (next.length === draft.files.length) return false;
    setDraft({ files: next });
    return true;
  }

  function addReference(reference: ConversationContextRef) {
    const key = conversationContextKey(reference);
    setDraft((current) => ({
      context: current.context.some((entry) => conversationContextKey(entry) === key)
        ? current.context : [...current.context, reference],
    }));
  }

  function openReference(reference: ConversationContextRef) {
    if (reference.kind === "thread" || reference.kind === "quote") {
      const seq = reference.kind === "quote" ? Number(reference.eventId) : undefined;
      openMessage({ sessionId: reference.sessionId, seq: seq || undefined });
    } else if ((reference.kind === "path" || reference.kind === "review") && reference.sessionId) {
      void window.agenta?.openSessionFile(reference.sessionId, reference.path).catch(() => toast(t("文件不可用"), "error"));
    } else if (reference.kind === "project" && reference.path) {
      void window.agenta?.openPath(reference.path).catch(() => toast(t("文件不可用"), "error"));
    } else if (reference.kind === "pr") {
      const href = externalConversationUrl(reference.url);
      if (href && window.agenta) void window.agenta.openExternal(href).catch(() => {});
      else if (href) window.open(href, "_blank", "noopener,noreferrer");
    }
  }

  async function transmit(value: string, direct = false, steer = false) {
    if (busy || sendingNow.current || !connected || !canSubmit || (direct ? runtimeBusy : !canSend)) return;
    if (direct && !session && (pending.files.length || draft.context.length || (typed && !commandPrefix.test(text)))) {
      setAttachmentError(t("请先发送或清空当前草稿，再运行指令。"));
      setPanel(null);
      return;
    }
    sendingNow.current = true;
    setSending(true);
    setPanel(null);
    setAttachmentError("");
    let reading = !direct && pending.files.length > 0;
    try {
      const attachments = reading ? await Promise.all(pending.files.map(readAttachment)) : [];
      reading = false;
      const codexOptions = !session && codex && Object.keys(settings).length ? settings : undefined;
      let payload = direct ? value : appendConversationContext(value, draft.context);
      for (const reference of direct ? [] : draft.context) {
        if (reference.kind !== "thread") continue;
        const excerpt = await rpc<{ title: string; messages: Array<{ role: string; text: string }> }>(
          "session.contextExcerpt", { sessionId: reference.sessionId },
        );
        payload += "\n\nReferenced conversation excerpt\n" + JSON.stringify(excerpt);
      }
      if (mounted.current && await onSend({
        text: payload, attachments, codexOptions, keepDraft: direct,
        queue: !direct && queueNext && !steer,
        expectedTurnId: steer && !codexAction ? steerTurnId : undefined,
        modelOverride: !session && acp && acpSetup.model && acpSetup.model !== acpSetup.catalog?.configuredModelChoiceId
          ? acpSetup.model : undefined,
        acpOptions: !session && acp && acpSetup.choices.length ? acpSetup.choices : undefined,
      })) {
        if (!direct) clearDraft(draft);
        else if (commandPrefix.test(text) || typed === value) onText("");
        if (mounted.current) setHistoryIndex(undefined);
      }
    } catch (error) {
      if (mounted.current) {
        const message = reading && error instanceof Error ? error.message : t("消息发送失败，请重试。");
        setAttachmentError(message);
      }
    } finally {
      sendingNow.current = false;
      if (mounted.current) setSending(false);
    }
  }

  function openPanel(next: PalettePanel, parent?: PalettePanel) {
    setPanel(next);
    setParentPanel(parent);
    if (next === "commands") setFilterSlash(false);
    const current = next === "models" || next === "reasoning" || next === "modes"
      ? panels[next].items.findIndex((item) => item.checked)
      : 0;
    setActiveCommand(Math.max(0, current));
    setFilter("");
    textarea.current?.focus();
  }

  function goBack() {
    if (parentPanel) openPanel(parentPanel, parentPanel === "review" ? "commands" : undefined);
    else closePanel();
  }

  function clearSlash() {
    if (commandPrefix.test(text.trim())) onText("");
  }

  function closePanel() {
    textarea.current?.focus();
    setPanel(null);
  }

  async function chooseModel(modelId: string) {
    if (modelId === activeModelId) return;
    if (codex) {
      codexSetup.chooseModel(modelId);
    } else if (acp) await acpSetup.chooseModel(modelId);
  }

  function chooseItem(item: ComposerPaletteItem, from: PalettePanel = panel ?? "commands") {
    if (item.disabled) return;
    if (from === "context") {
      if (item.id === "mentions" || item.id === "prs" || item.id === "skills") {
        clearSlash();
        openPanel(item.id, "context");
        return;
      }
      clearSlash();
      closePanel();
      if (item.id === "attach") fileInput.current?.click();
      else if (canReferenceFile) setFileReferenceOpen(true);
      return;
    }
    if (from === "mentions" || from === "prs" || from === "skills") {
      const matched = from === triggerPanel && trigger
        ? cursor - trigger[1].length - trigger[2].length : cursor;
      const before = text.slice(0, matched);
      const after = text.slice(cursor);
      if (from === "mentions") {
        const workspace = bootstrap?.workspaces.find((entry) => item.id === `project:${entry.id}`);
        const thread = contextSessions.find((entry) => item.id === `thread:${entry.id}`);
        if (workspace) addReference({ kind: "project", workspaceId: workspace.id, label: workspace.name, path: workspace.path });
        if (thread) addReference({ kind: "thread", sessionId: thread.id, label: thread.title });
        if (from === triggerPanel) onText(before + after);
      } else if (from === "prs") {
        const pr = pullRequests.find((entry) => String(entry.number) === item.id);
        if (pr) addReference({ kind: "pr", url: pr.url, label: `#${pr.number} ${pr.title}` });
        if (from === triggerPanel) onText(before + after);
      } else if (from === triggerPanel && trigger) {
        const inserted = before + `$${item.id} `;
        onText(inserted + after);
        requestAnimationFrame(() => textarea.current?.setSelectionRange(inserted.length, inserted.length));
      } else {
        onText([text.trimEnd(), `$${item.id} `].filter(Boolean).join(" "));
      }
      closePanel();
      return;
    }
    if (from === "nativeOptions") {
      setActiveNativeOption(item.id);
      openPanel("nativeValues", "nativeOptions");
      return;
    }
    if (from === "nativeValues" && chosenOption) {
      void acpSetup.chooseOption(chosenOption.id, item.id);
      closePanel();
      return;
    }
    if (from === "permissions" && session) {
      void rpc("session.configurePermissions", { sessionId: session.id, mode: item.id }).catch(() => {});
      closePanel();
      return;
    }
    if (from === "modes") {
      void codexSetup.update({ ...settings, planMode: item.id === "planMode" });
      clearSlash();
      closePanel();
      return;
    }
    if (from === "review") {
      if (item.id === "compare") openPanel("branches", "review");
      else void transmit("/review", true);
      return;
    }
    if (from === "branches") {
      textarea.current?.focus();
      void transmit(`/review ${item.id}`, true);
      return;
    }
    if (from === "models" || from === "reasoning") {
      if (item.id === "saveProjectModel" && activeModelId) {
        if (codex) codexSetup.saveProjectDefault(activeModelId);
        else acpSetup.saveProjectDefault(activeModelId);
        toast(t("已保存工作区默认模型"), "success");
      } else if (from === "models") void chooseModel(item.id);
      else void codexSetup.update({ ...settings, model: selectedModel?.id, reasoningEffort: item.id });
      clearSlash();
      closePanel();
      return;
    }
    switch (item.id) {
      case "context": return openPanel("context", "commands");
      case "nativeOptions": return openPanel("nativeOptions", "commands");
      case "permissions": return openPanel("permissions", "commands");
      case "stashDraft":
      case "restoreDraft": {
        const saved = stash.draft;
        stash.setDraft(draft);
        setDraft(saved);
        if (item.id === "stashDraft") toast(t("草稿已暂存"), "success");
        return closePanel();
      }
      case "model": return openPanel("models", "commands");
      case "reasoning": return openPanel("reasoning", "commands");
      case "review": return openPanel("review", "commands");
      case "status": return openPanel("status", "commands");
      case "plan": return openPanel("modes", "commands");
      case "compact": void transmit("/compact", true); return;
      case "fast": void codexSetup.update({ ...settings, model: selectedModel?.id, fast: !selectedFast }); break;
      case "chat": onUseTemporary?.(); break;
      default: {
        const command = nativeCommands.find((entry) => `provider:${entry.name}` === item.id);
        if (!command) return;
        if (command.inputHint) {
          onText(`/${command.name} `);
          closePanel();
        } else {
          void transmit(`/${command.name}`, true);
        }
        return;
      }
    }
    clearSlash();
    closePanel();
  }

  function send(steer = false) {
    if (!canSend) return;
    const local = rootItems.find((item) => item.command === typed ||
      (item.id.startsWith("provider:") && item.title === typed));
    if (local && !steer && !(local.disabled && queueNext && (local.id.startsWith("provider:") || local.id === "compact" || local.id === "review"))) {
      chooseItem(local, "commands");
    } else {
      void transmit(typed, false, steer && Boolean(steerTurnId) && !codexAction);
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement | HTMLInputElement>) {
    if (composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) {
      if (event.key === "Escape") event.stopPropagation();
      return;
    }
    if (panel) {
      if (event.key === "Escape" || (panel !== "commands" && !filter && event.key === "ArrowLeft")) {
        event.preventDefault();
        event.stopPropagation();
        goBack();
        return;
      }
      if (event.key === "Tab") setPanel(null);
      if (options.length && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey &&
          (event.key === "ArrowDown" || event.key === "ArrowUp")) {
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        setActiveCommand((optionIndex + step + options.length) % options.length);
        return;
      }
      if ((event.key === "Enter" && !event.shiftKey) ||
          (event.key === "ArrowRight" && options[optionIndex]?.submenu)) {
        event.preventDefault();
        if (!event.repeat && options[optionIndex]) chooseItem(options[optionIndex]);
        return;
      }
    }
    if (!panel && event.currentTarget === textarea.current &&
        (event.key === "ArrowUp" || event.key === "ArrowDown") &&
        (historyIndex !== undefined || (!text && event.key === "ArrowUp")) &&
        !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      const prompts = (events ?? []).flatMap((entry) =>
        entry.kind === "user_message" && entry.text?.trim() ? [entry.text] : []);
      if (prompts.length) {
        event.preventDefault();
        const step = event.key === "ArrowUp" ? -1 : 1;
        const next = Math.min(prompts.length, Math.max(0, (historyIndex ?? prompts.length) + step));
        onText(prompts[next] ?? "");
        setHistoryIndex(next < prompts.length ? next : undefined);
        return;
      }
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      if (!event.repeat) send(event.metaKey || event.ctrlKey);
    }
  }

  return (
    <>
    {session && question ? (
      <ConversationInteraction data={question.data} disabled={!connected || stopping}
        onAnswer={(requestId, answers) => rpc("session.answerQuestion", { sessionId: session.id, requestId, answers })}
        onCancel={() => rpc("session.interrupt", { sessionId: session.id })} />
    ) : null}
    {session && metadata.runtimeLimit ? (
      <div className="conversation-limit" role="status">
        <span>{t(metadata.runtimeLimit.kind === "context" ? "上下文已满" : metadata.runtimeLimit.willRetry
          ? "达到用量限制，运行时正在重试" : "达到运行时用量限制")}
          {resetAt > quotaClock ? ` · ${t("{0} 重置", dateTime(new Date(resetAt).toISOString()))}` : ""}
        </span>
        {!runtimeBusy && !metadata.runtimeLimit.willRetry && resetAt <= quotaClock ? (
          <button type="button" className="ghost-button" disabled={!connected || busy}
            onClick={() => void transmit(metadata.runtimeLimit?.kind === "context" ? "/compact" : "Continue from where you paused.", true)}>
            {t(metadata.runtimeLimit.kind === "context" ? "压缩上下文" : "继续执行")}
          </button>
        ) : null}
      </div>
    ) : null}
    {session ? <ConversationQueuePanel session={session} queue={queue} request={queueRequest} online={connected} /> : null}
    <div
      className="compose todo-composer"
      data-dragging-files={draggingFiles || undefined}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setPanel(null);
      }}
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = busy ? "none" : "copy";
        setDraggingFiles(!busy);
      }}
      onDragLeave={(event) => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
          setDraggingFiles(false);
        }
      }}
      onDrop={(event) => {
        if (!event.dataTransfer.files.length && !event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        setDraggingFiles(false);
        addFiles(Array.from(event.dataTransfer.files));
      }}
    >
      {menu ? (
        <ComposerPalette id={commandsId} title={menu.title} variant={panel === "models" ? "models" : undefined}
          items={options} activeIndex={optionIndex} onSelect={chooseItem} onHover={setActiveCommand}
          onBack={parentPanel ? goBack : undefined}
          search={searchablePanel ? (
            <input ref={paletteSearch} className="composer-palette__search" value={filter}
              aria-label={panel === "models" ? modelSearchLabel : t("筛选选项")}
              placeholder={panel === "models" ? modelSearchLabel : t("筛选选项")}
              role="combobox" aria-autocomplete="list" aria-expanded={true}
              aria-controls={commandsId} aria-activedescendant={optionId}
              onChange={(event) => { setFilter(event.currentTarget.value); setActiveCommand(0); }}
              onCompositionStart={() => { composing.current = true; }}
              onCompositionEnd={() => { composing.current = false; }}
              onKeyDown={onKeyDown} />
          ) : undefined}
          emptyLabel={panel === "branches" && !branches ? t("正在读取分支…")
            : panel === "models" ? t("没有匹配的模型")
            : panel === "commands" ? t("没有匹配的操作")
            : panel === "skills" ? t("没有匹配的技能")
            : panel === "prs" ? t("没有可引用的 Pull Request")
            : undefined}
          note={panel === "commands" && providerCommandsPending
            ? t(!session && !acpSetup.catalog ? "正在查询运行时能力…"
              : session?.nativeSessionId ? "当前运行时尚未上报扩展操作" : "当前可使用 Agenta 操作，扩展操作由运行时提供。")
            : undefined} />
      ) : null}
      <ConversationContextStrip context={draft.context} disabled={busy} onOpen={openReference}
        onRemove={(reference) => setDraft((current) => ({
          context: current.context.filter((entry) => conversationContextKey(entry) !== conversationContextKey(reference)),
        }))} />
      {pending.files.length ? (
        <ul className="composer-attachments" aria-label={t("待发送附件")}>
          {pending.files.map((file, index) => (
            <li key={`${index}-${file.name}`}>
              <DraftImagePreview file={file} />
              <span title={file.name}>{file.name}</span>
              <button type="button" className="composer-icon-button" disabled={busy}
                title={t("移除 {0}", file.name)} aria-label={t("移除 {0}", file.name)}
                onClick={() => {
                  textarea.current?.focus();
                  setAttachmentError("");
                  setDraft((current) => ({ files: current.files.filter((_, fileIndex) => index !== fileIndex) }));
                }}>
                <span aria-hidden="true">×</span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <ConversationPrompt
        ref={textarea}
        value={text}
        disabled={!draftReady}
        editingDisabled={Boolean(panel) || busy}
        onPasteFile={(file) => addFiles([file])}
        onSelect={(event) => setCursor(event.currentTarget.selectionStart)}
        onChange={(event) => {
          const value = event.currentTarget.value;
          const cursor = event.currentTarget.selectionStart;
          setCursor(cursor);
          onText(value);
          setHistoryIndex(undefined);
          setActiveCommand(0);
          setFilter("");
          setParentPanel(undefined);
          const slash = commandPrefix.test(value);
          const inline = inlineTrigger.exec(value.slice(0, cursor))?.[1];
          setFilterSlash(slash);
          setPanel(slash ? "commands" : inline === "@" ? "mentions" : inline === "#" && allowedWorkspaceId
            ? "prs" : inline === "$" ? "skills" : null);
        }}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={() => { composing.current = false; }}
        onKeyDown={onKeyDown}
        onPaste={(event) => {
          const isImage = (file: File) => file.type.startsWith("image/");
          const files = Array.from(event.clipboardData.files).filter(isImage);
          const pasted = files.length ? files : Array.from(event.clipboardData.items)
            .map((item) => item.getAsFile()).filter((file): file is File => Boolean(file && isImage(file)));
          if (!pasted.length || busy) return;
          if (addFiles(pasted)) event.preventDefault();
        }}
        placeholder={t(messagePlaceholder)}
        aria-label={t("发送消息")}
        aria-autocomplete="list"
        aria-controls={menu && !searchablePanel ? commandsId : undefined}
        aria-activedescendant={searchablePanel ? undefined : optionId}
        aria-describedby={inputHint ? inputHintId : undefined}
        rows={2}
      />
      {inputHint ? <p className="composer-input-hint" id={inputHintId}>{inputHint}</p> : null}
      {pending.error ? <p className="composer-attachment-error" role="alert">{pending.error}</p> : null}
      {draftError ? <p className="composer-attachment-error" role="status">{t("此设备暂时无法保存对话草稿。")}</p> : null}
      <div className="todo-composer-toolbar">
        <input ref={fileInput} type="file" multiple hidden onChange={(event) => {
          addFiles(Array.from(event.currentTarget.files ?? []));
          event.currentTarget.value = "";
        }} />
        <span id={attachmentHelpId} hidden>{attachmentHelp}</span>
        <button type="button" className="composer-icon-button" title={t("添加上下文")}
          aria-label={t("添加上下文")} aria-describedby={attachmentHelpId} disabled={busy}
          aria-expanded={panel === "context"} aria-controls={panel === "context" ? commandsId : undefined}
          onClick={() => panel === "context" ? closePanel() : openPanel("context")}>
          <span aria-hidden="true">+</span>
        </button>
        <button type="button" className="composer-icon-button" title={t("对话操作")} aria-label={t("对话操作")}
          aria-expanded={panel === "commands"} aria-controls={panel === "commands" ? commandsId : undefined}
          onClick={() => {
            if (panel === "commands") setPanel(null);
            else openPanel("commands");
          }}>
          <span aria-hidden="true">⋯</span>
        </button>
        {providerName ? (
          <button type="button" className="composer-setting composer-runtime" onClick={() => openPanel("status")}
            title={t("会话信息")} aria-expanded={panel === "status"}>
            {[providerName, activeProviderLabel].filter(Boolean).join(" · ")}
          </button>
        ) : null}
        <TodoConversationStatus {...{ session, events, connected, stopping }} submitting={submitting || sending} />
        {codex || activeModelName ? (
            <div className="composer-settings">
              {session && permissions.length > 1 ? (
                <button type="button" className="composer-setting" disabled={busy || runtimeBusy || !connected}
                  onClick={() => panel === "permissions" ? closePanel() : openPanel("permissions")}
                  aria-label={t("审批方式")} aria-expanded={panel === "permissions"}>
                  {permissionName(metadata.permissionMode ?? "on-request")}
                </button>
              ) : null}
              {acp && nativeOptions.length ? (
                <button type="button" className="composer-setting" disabled={busy || Boolean(modelDisabled)}
                  onClick={() => panel === "nativeOptions" ? closePanel() : openPanel("nativeOptions")}
                  aria-expanded={panel === "nativeOptions"}>{t("运行时选项")}</button>
              ) : null}
              {codex ? (
                <button type="button" className={`composer-setting${settings.planMode ? " composer-setting-active" : ""}`}
                  disabled={busy || !connected} onClick={() => panel === "modes" ? closePanel() : openPanel("modes")}
                  aria-haspopup="listbox" aria-expanded={panel === "modes"} aria-label={t("对话模式") + " " + modeName}>
                  {modeName}
                  <span className="composer-setting-chevron" aria-hidden="true" />
                </button>
              ) : null}
              {canChooseModel ? (
                <button type="button" className="composer-setting" disabled={busy || Boolean(modelDisabled)}
                  title={modelDisabled} onClick={() => panel === "models" ? closePanel() : openPanel("models")}
                  aria-haspopup="listbox" aria-expanded={panel === "models"}
                  aria-controls={panel === "models" ? commandsId : undefined} aria-label={t("模型") + " " + activeModelName}>
                  {selectedFast ? <span aria-hidden="true">ϟ</span> : null}
                  <span title={activeModelName}>{activeModelName}</span>
                  <span className="composer-setting-chevron" aria-hidden="true" />
                </button>
              ) : (
                <span className="composer-setting" title={t(acp && !session
                  ? "启动前显示 Agent 配置的模型" : "此会话没有提供模型切换")}>
                  <span title={activeModelName}>{activeModelName}</span>
                </span>
              )}
              {codex && effortName && selectedModel?.efforts.length ? (
                <button type="button" className="composer-setting composer-reasoning" disabled={busy || !connected}
                  onClick={() => panel === "reasoning" ? setPanel(null) : openPanel("reasoning")}
                  aria-haspopup="listbox" aria-expanded={panel === "reasoning"}
                  aria-label={t("思考强度 {0}", effortName)}>
                  {effortName}
                  <span className="composer-setting-chevron" aria-hidden="true" />
                </button>
              ) : effortName ? <span className="composer-setting composer-reasoning">{t("思考强度 {0}", effortName)}</span> : null}
            </div>
        ) : null}
        <div className="composer-send-actions">
          {steerTurnId && canSend && !codexAction ? (
            <button type="button" className="ghost-button composer-steer" onClick={() => send(true)}
              title={t("追加到当前回合 · ⌘↵")}>{t("追加到当前回合")}</button>
          ) : null}
          {session && runtimeBusy ? (
            <button type="button" className={hasDraft ? "ghost-button todo-stop composer-stop" : "send-button todo-stop composer-stop"}
              title={t("停止执行")} aria-label={t("停止执行")}
              disabled={stopping || !connected} onClick={() => onStop(session)}>
              <span aria-hidden="true" />
            </button>
          ) : null}
          {!runtimeBusy || hasDraft ? (
            <button type="button" className="send-button" title={sendLabel} aria-label={sendLabel}
              disabled={!canSend} onClick={() => send()}>
              <span aria-hidden="true">↑</span>
            </button>
          ) : null}
        </div>
      </div>
      {fileReferenceOpen && session ? (
        <ConversationFilesDialog session={session} close={() => setFileReferenceOpen(false)}
          onReference={(path) => {
            setFileReferenceOpen(false);
            setHistoryIndex(undefined);
            addReference({ kind: "path", path, sessionId: session.id });
          }} />
      ) : null}
    </div>
    </>
  );
}

function hasConversationDraft(draft: { text: string; files: readonly unknown[]; context: readonly unknown[] }) {
  return Boolean(draft.text.trim() || draft.files.length || draft.context.length);
}

function DraftImagePreview({ file }: { file: File }) {
  const [src, setSrc] = useState<string>();
  useEffect(() => {
    if (!["image/png", "image/jpeg", "image/webp", "image/gif"].includes(file.type)) return;
    const url = URL.createObjectURL(file);
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);
  if (!src) return null;
  return (
    <details className="draft-image-preview">
      <summary title={t("查看附件 {0}", file.name)} aria-label={t("查看附件 {0}", file.name)}>
        <img src={src} alt="" />
      </summary>
      <img className="draft-image-expanded" src={src} alt={file.name} />
    </details>
  );
}

export function ConversationApproval({ session, busy, onApprove }: {
  session: Session;
  busy?: boolean;
  onApprove: (session: Session, approvalId: string, decision: string) => void;
}) {
  const pending = session.pendingApproval;
  if (!pending) return null;
  return (
    <div className="approval-card">
      <h3>⚠ {pending.title}</h3>
      <div className="todo-approval-detail">
        <p>{pending.detail}</p>
        {pending.command ? <code>{pending.command}</code> : null}
      </div>
      <div className="approval-actions">
        {pending.options.map((option) => (
          <button key={option.id} type="button" disabled={busy}
            className={option.tone === "primary" ? "primary" : option.tone === "danger" ? "danger" : ""}
            onClick={() => onApprove(session, pending.id, option.id)}>
            {option.label}
          </button>
        ))}
      </div>
    </div>
  );
}

export function TodoConversationControls({
  agents,
  sessions,
  current,
  busy,
  onViewHistory,
  onNewSession,
  onArchive,
  onPromoteWorkspace,
}: {
  agents: Agent[];
  sessions: Session[];
  current: Session | undefined;
  busy: boolean;
  onViewHistory: (id: string) => void;
  onNewSession: () => void;
  onArchive: (session: Session) => void;
  onPromoteWorkspace?: (session: Session) => void;
}) {
  const historyId = useId();
  const actionsId = useId();
  const historyMenu = useRef<HTMLDivElement>(null);
  const actionsMenu = useRef<HTMLDivElement>(null);
  const history = [...sessions]
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
    .map((session, index) => ({ session, number: index + 1 }))
    .filter(({ session }) => session.id !== current?.id)
    .reverse();

  if (!current && history.length === 0) return null;

  return (
    <div className="todo-conversation-controls">
      {history.length > 0 ? (
        <>
          <button type="button" className="ghost-button" popoverTarget={historyId} title={t("查看对话历史")}>
            {t("历史")}
          </button>
          <div ref={historyMenu} id={historyId} popover="auto" role="group" aria-label={t("对话历史")}
            className="choice-popover todo-conversation-popover todo-conversation-history">
            {history.map(({ session, number }) => {
              const agent = agents.find((entry) => entry.id === session.agentId);
              return (
                <button key={session.id} type="button" onClick={() => {
                  historyMenu.current?.hidePopover();
                  onViewHistory(session.id);
                }}>
                  <span>{t("第 {0} 次 · {1}", number, dateTime(session.createdAt))}</span>
                  <span className="history-row-meta">
                    {agent?.name ?? runtimeLabel[session.runtime]} · {t(sessionStatusLabel[session.status])}
                  </span>
                </button>
              );
            })}
          </div>
        </>
      ) : null}
      {current ? (
        <>
          <ConversationFiles key={current.id} session={current} />
          <button type="button" className="ghost-button todo-conversation-more" popoverTarget={actionsId}
            aria-label={t("对话选项")} title={t("对话选项")}>
            ⋯
          </button>
          <div ref={actionsMenu} id={actionsId} popover="auto" role="group" aria-label={t("对话选项")}
            className="choice-popover todo-conversation-popover">
            <button type="button" disabled={busy} onClick={() => {
              actionsMenu.current?.hidePopover();
              onNewSession();
            }}>{t("新开对话")}</button>
            {onPromoteWorkspace ? (
              <button type="button" onClick={() => {
                actionsMenu.current?.hidePopover();
                onPromoteWorkspace(current);
              }} disabled={busy || canStopConversation(current) || Boolean(current.pendingApproval)}>{t("转为项目…")}</button>
            ) : null}
            <button type="button" onClick={() => {
              actionsMenu.current?.hidePopover();
              void navigator.clipboard.writeText(current.id);
            }}>{t("复制会话 ID")}</button>
            {!canStopConversation(current) && !current.pendingApproval ? (
              <button type="button" disabled={busy} onClick={() => {
                actionsMenu.current?.hidePopover();
                onArchive(current);
              }}>{t("归档会话")}</button>
            ) : null}
          </div>
        </>
      ) : null}
    </div>
  );
}

export function TodoConversation({
  session,
  events,
  pendingApprovalId,
  emptyTitle,
  ...actions
}: {
  session: Session | undefined;
  events: SessionEvent[] | undefined;
  pendingApprovalId: string | undefined;
  emptyTitle: string;
} & Pick<SessionConversationProps, "onEditMessage" | "onForkMessage" | "onQuote" | "targetSeq" | "targetRequest">) {
  const conversationEvents = useMemo(() => {
    if (!pendingApprovalId) return events;
    // The actionable request is already shown above the composer.
    return events?.filter((event) =>
      event.kind !== "approval_requested" ||
      (event.data as { id?: string } | null)?.id !== pendingApprovalId,
    );
  }, [events, pendingApprovalId]);
  if (!session) {
    return (
      <div className="todo-empty-conversation"><h2>{emptyTitle}</h2></div>
    );
  }

  return (
    <SessionConversation
      sessionId={session.id}
      events={conversationEvents}
      hasFiles={Boolean(session.worktreePath)}
      {...actions}
    />
  );
}
