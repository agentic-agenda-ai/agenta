import { useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type Ref } from "react";
import { t } from "../lib/i18n";
import type { Agent, CodexTurnOptions, RuntimeKind, Session, SessionEvent, UploadAttachment } from "../protocol";
import { dateTime, runtimeLabel, sessionStatusLabel } from "../lib/format";
import { useApp } from "../state";
import { SessionConversation } from "./SessionConversation";
import { ConversationFiles, ConversationFilesDialog } from "./ConversationFiles";
import { ComposerPalette, type ComposerPaletteItem } from "./ComposerPalette";
import { reasoningName, useCodexComposer } from "./useCodexComposer";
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
type ComposerModelChoice = { id: string; name: string; description?: string; codexFast?: boolean };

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
};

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
    for (const key of ["model", "modelProvider", "effort", "serviceTier"] as const) {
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
          description: typeof choice.description === "string" ? choice.description : undefined }];
      });
    }
    if (typeof update.modelChoiceId === "string" || update.modelChoiceId === null) {
      metadata.modelChoiceId = update.modelChoiceId;
    }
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
    const section = modelProviderLabel(provider);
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
const emptyAttachments = { files: [] as File[], error: "" };
const commandPrefix = /^\s*\/([^/\s]*)$/;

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
};

type ConversationComposerProps = ConversationIdentityProps & {
  connected: boolean;
  submitting: boolean;
  stopping: boolean;
  text: string;
  onText: (text: string) => void;
  onSend: (input: ComposerSendInput) => Promise<boolean>;
  onStop: (session: Session) => void;
  inputRef?: Ref<HTMLTextAreaElement>;
  canSubmit?: boolean;
  workspaceIsGit?: boolean;
  reviewWorkspaceId?: string;
  onUseTemporary?: () => void;
};

type PalettePanel = "commands" | "context" | "modes" | "models" | "reasoning" | "review" | "branches" | "status";

export function ConversationComposer(props: ConversationComposerProps) {
  return <SessionComposer key={props.session?.id} {...props} />;
}

function SessionComposer(props: ConversationComposerProps) {
  const { session, draftAgent, events, connected, submitting, stopping, text, onText, onSend, onStop, inputRef,
    canSubmit = true, workspaceIsGit = false, reviewWorkspaceId, onUseTemporary } = props;
  const { rpc } = useApp();
  const { identity, metadata, modelId, images, models } = useConversationDetails(props);
  const codex = identity.runtime === "codex";
  const acp = identity.runtime === "dsh" || identity.runtime === "antigravity";
  const codexSetup = useCodexComposer(session, draftAgent, models);
  const { options: settings } = codexSetup;
  const selectedModel = models.find((model) => model.id === (settings.model ?? modelId));
  const selectedEffort = settings.reasoningEffort ?? identity.effort;
  const selectedFast = settings.fast ?? (metadata.serviceTier === "priority" || metadata.serviceTier === "fast");
  const [choosingAcpModel, setChoosingAcpModel] = useState(false);
  const [acpActive, setAcpActive] = useState<boolean>();
  const [fileReferenceOpen, setFileReferenceOpen] = useState(false);
  const [codexCatalog, setCodexCatalog] = useState<ComposerCommand[]>();
  const [pending, setPending] = useState(emptyAttachments);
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
  const searchablePanel = panel === "models" || panel === "reasoning" || panel === "branches" ||
    (panel === "commands" && !filterSlash);

  useImperativeHandle(inputRef, () => textarea.current!, []);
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

  const nativeCommands = metadata.commands ?? (codex ? codexCatalog ?? [] : []);
  const runtimeBusy = canStopConversation(session) || Boolean(session?.pendingApproval);
  const busy = submitting || sending || codexSetup.saving || choosingAcpModel;
  const activeModelId = codex ? settings.model ?? modelId
    : session ? metadata.modelChoiceId ?? session.model
    : draftAgent?.model;
  // A detection probe can see a different catalog from a specific ACP Agent.
  const modelChoices: ComposerModelChoice[] = codex ? models : session ? metadata.modelChoices ?? [] : [];
  const canChooseModel = modelChoices.some((model) => model.id !== activeModelId);
  const modeName = t(settings.planMode ? "计划模式" : "默认模式");
  const canReferenceFile = Boolean(session?.worktreePath && window.agenta?.listSessionFiles);
  const providerName = identity.runtime ? runtimeLabel[identity.runtime] : undefined;
  const providerCommandsPending = acp && metadata.commands === undefined;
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
  const modelSearchLabel = t("搜索模型或提供方");
  const steerTurnId = codex && session?.status === "running" && !session.pendingApproval && !stopping
    ? session.turnId ?? undefined
    : undefined;
  const reviewAllowed = metadata.reviewRootVerified ?? workspaceIsGit;
  const nativeItems: ComposerPaletteItem[] = nativeCommands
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
  ];
  const appActions: ComposerPaletteItem[] = [
    { id: "context", title: t("添加上下文"), icon: "attachment", submenu: true, disabled: busy },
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
    models: { title: t("选择模型"), items: modelItems },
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
    ] },
  };
  const menu = panel ? panels[panel] : null;
  const query = panel === "commands" && filterSlash ? commandPrefix.exec(text)?.[1] ?? "" : filter;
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
  const hasDraft = Boolean(typed || pending.files.length);
  const codexAction = /^(?:\/compact|\/review)(?:\s|$)/.test(typed);
  const draftCompact = !session && codex && /^\/compact(?:\s|$)/.test(typed);
  const canSend = canSubmit && hasDraft && typed !== "/" && !draftCompact && connected && !busy && !stopping &&
    (!runtimeBusy || (Boolean(steerTurnId) && !codexAction));
  const sendLabel = t(steerTurnId ? "追加到当前回合" : "发送消息");
  const messagePlaceholder = steerTurnId ? "补充当前回合…"
    : runtimeBusy ? "可以先写草稿…"
    : session ? "发消息…" : "告诉 Agent 你想怎么做…";

  function addFiles(files: File[]) {
    if (submitting || sendingNow.current || files.length === 0) return;
    setPending((current) => {
      const next = [...current.files];
      let total = next.reduce((bytes, file) => bytes + file.size, 0);
      const errors = new Set<string>();
      for (const file of files) {
        if (next.length >= maxFiles) {
          errors.add(t("最多可添加 4 个附件。"));
          break;
        }
        if (file.size > maxFileBytes) {
          errors.add(t("附件「{0}」超过 4 MiB。", file.name));
          continue;
        }
        if (total + file.size > maxTotalBytes) {
          errors.add(t("附件总计不能超过 8 MiB。"));
          continue;
        }
        total += file.size;
        next.push(file);
      }
      return { files: next, error: [...errors].join(" ") };
    });
  }

  async function transmit(value: string, direct = false) {
    if (busy || sendingNow.current || !connected || !canSubmit || (direct ? runtimeBusy : !canSend)) return;
    if (direct && !session && (pending.files.length || (typed && !commandPrefix.test(text)))) {
      setPending((current) => ({ ...current, error: t("请先发送或清空当前草稿，再运行指令。") }));
      setPanel(null);
      return;
    }
    sendingNow.current = true;
    setSending(true);
    setPanel(null);
    setPending((current) => ({ ...current, error: "" }));
    let reading = !direct && pending.files.length > 0;
    try {
      const attachments = reading ? await Promise.all(pending.files.map(readAttachment)) : [];
      reading = false;
      const codexOptions = !session && codex && Object.keys(settings).length ? settings : undefined;
      if (mounted.current && await onSend({
        text: value, attachments, codexOptions, keepDraft: direct,
        expectedTurnId: direct ? undefined : steerTurnId,
      }) && mounted.current) {
        setHistoryIndex(undefined);
        if (!direct) setPending(emptyAttachments);
        else if (commandPrefix.test(text) || typed === value) onText("");
      }
    } catch (error) {
      if (mounted.current) {
        const message = reading && error instanceof Error ? error.message : t("消息发送失败，请重试。");
        setPending((current) => ({ ...current, error: message }));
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
    } else if (session && acp && !choosingAcpModel) {
      setChoosingAcpModel(true);
      try {
        await rpc("session.configureAcpModel", { sessionId: session.id, modelId });
      } catch {
        // The API displays the provider's error.
      } finally {
        if (mounted.current) setChoosingAcpModel(false);
      }
    }
  }

  function chooseItem(item: ComposerPaletteItem, from: PalettePanel = panel ?? "commands") {
    if (item.disabled) return;
    if (from === "context") {
      clearSlash();
      closePanel();
      if (item.id === "attach") fileInput.current?.click();
      else if (canReferenceFile) setFileReferenceOpen(true);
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
      if (from === "models") void chooseModel(item.id);
      else void codexSetup.update({ ...settings, model: selectedModel?.id, reasoningEffort: item.id });
      clearSlash();
      closePanel();
      return;
    }
    switch (item.id) {
      case "context": return openPanel("context", "commands");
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

  function send() {
    if (!canSend) return;
    const local = rootItems.find((item) => item.command === typed ||
      (item.id.startsWith("provider:") && item.title === typed));
    if (local) chooseItem(local, "commands");
    else void transmit(typed);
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
      if (!event.repeat) send();
    }
  }

  return (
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
            : undefined}
          note={panel === "commands" && providerCommandsPending
            ? t(session?.nativeSessionId ? "当前运行时尚未上报扩展操作" : "运行时会在会话启动后提供扩展操作")
            : undefined} />
      ) : null}
      {pending.files.length ? (
        <ul className="composer-attachments" aria-label={t("待发送附件")}>
          {pending.files.map((file, index) => (
            <li key={`${index}-${file.name}`}>
              <span title={file.name}>{file.name}</span>
              <button type="button" className="composer-icon-button" disabled={busy}
                title={t("移除 {0}", file.name)} aria-label={t("移除 {0}", file.name)}
                onClick={() => {
                  textarea.current?.focus();
                  setPending((current) => ({ files: current.files.filter((_, fileIndex) => index !== fileIndex), error: "" }));
                }}>
                <span aria-hidden="true">×</span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <textarea
        ref={textarea}
        value={text}
        onChange={(event) => {
          const value = event.currentTarget.value;
          onText(value);
          setHistoryIndex(undefined);
          setActiveCommand(0);
          setFilter("");
          setParentPanel(undefined);
          const slash = commandPrefix.test(value);
          setFilterSlash(slash);
          setPanel(slash ? "commands" : null);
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
          if (!event.clipboardData.getData("text/plain")) event.preventDefault();
          addFiles(pasted);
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
          {session && runtimeBusy ? (
            <button type="button" className={hasDraft ? "ghost-button todo-stop composer-stop" : "send-button todo-stop composer-stop"}
              title={t("停止执行")} aria-label={t("停止执行")}
              disabled={stopping || !connected} onClick={() => onStop(session)}>
              <span aria-hidden="true" />
            </button>
          ) : null}
          {!runtimeBusy || hasDraft ? (
            <button type="button" className="send-button" title={sendLabel} aria-label={sendLabel}
              disabled={!canSend} onClick={send}>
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
            onText([text.trimEnd(), t("引用文件 {0}", JSON.stringify(path))].filter(Boolean).join("\n"));
          }} />
      ) : null}
    </div>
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
}: {
  session: Session | undefined;
  events: SessionEvent[] | undefined;
  pendingApprovalId: string | undefined;
  emptyTitle: string;
}) {
  const conversationEvents = useMemo(() => {
    if (!pendingApprovalId) return events;
    // The actionable request is already shown above the composer.
    return events?.filter((event) =>
      event.kind !== "approval_requested" ||
      (event.data as { id?: string } | null)?.id !== pendingApprovalId,
    );
  }, [events, pendingApprovalId]);
  const logRef = useRef<HTMLDivElement>(null);
  const followLatest = useRef(true);

  useLayoutEffect(() => {
    followLatest.current = true;
  }, [session?.id]);
  useLayoutEffect(() => {
    const log = logRef.current;
    if (log && followLatest.current) log.scrollTop = log.scrollHeight;
  }, [session?.id, conversationEvents]);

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
      logRef={logRef}
      onScroll={(event) => {
        const log = event.currentTarget;
        followLatest.current = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
      }}
    />
  );
}
