import { useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type Ref } from "react";
import { t } from "../lib/i18n";
import type { Agent, CodexTurnOptions, RuntimeKind, Session, SessionEvent, UploadAttachment } from "../protocol";
import { dateTime, runtimeLabel, sessionStatusLabel } from "../lib/format";
import { useApp } from "../state";
import { SessionConversation } from "./SessionConversation";
import { ConversationFiles } from "./ConversationFiles";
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
    ? events?.reduce<SessionEvent | undefined>((last, event) =>
        event.kind === "turn_completed" ? event : last, undefined)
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
  } else if (status === "failed") {
    label = "执行失败";
    tone = "error";
  } else if (status === "interrupted" || lastTurn?.status === "interrupted") {
    label = "已停止";
  } else if (status === "completed" || lastTurn?.status === "completed") {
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

type ComposerMetadata = {
  model?: string | null;
  modelProvider?: string | null;
  effort?: string | null;
  images?: boolean | null;
  embeddedContext?: boolean | null;
  reviewRootVerified?: boolean | null;
  serviceTier?: string | null;
  commands?: ComposerCommand[];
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
  const effort = metadata.effort === undefined && catalogModel?.efforts.length !== 0
    ? configured?.effort : metadata.effort?.trim();
  const identity = { runtime, model: catalogModel?.name || decoded.model, provider, effort };
  return { identity, metadata, modelId, images: metadata.images ?? info?.capabilities.images, models: info?.models ?? [] };
}

function ConversationIdentityLabel({ runtime, model, provider, effort }: ReturnType<typeof useConversationDetails>["identity"]) {
  if (!runtime) return null;
  const effortName = effort && reasoningName(effort);
  const providerName = provider ?? t(runtime === "fake" ? "本地模拟" : "提供方未报告");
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

type PalettePanel = "commands" | "models" | "reasoning" | "review" | "branches" | "status";

export function ConversationComposer(props: ConversationComposerProps) {
  return <SessionComposer key={props.session?.id} {...props} />;
}

function SessionComposer(props: ConversationComposerProps) {
  const { session, draftAgent, events, connected, submitting, stopping, text, onText, onSend, onStop, inputRef,
    canSubmit = true, workspaceIsGit = false, reviewWorkspaceId, onUseTemporary } = props;
  const { rpc } = useApp();
  const { identity, metadata, modelId, images, models } = useConversationDetails(props);
  const codex = identity.runtime === "codex";
  const codexSetup = useCodexComposer(session, draftAgent, models);
  const { options: settings } = codexSetup;
  const selectedModel = models.find((model) => model.id === (settings.model ?? modelId));
  const selectedEffort = settings.reasoningEffort ?? identity.effort;
  const selectedFast = settings.fast ?? (metadata.serviceTier === "priority" || metadata.serviceTier === "fast");
  const [codexCatalog, setCodexCatalog] = useState<ComposerCommand[]>();
  const [pending, setPending] = useState(emptyAttachments);
  const [sending, setSending] = useState(false);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const [panel, setPanel] = useState<PalettePanel | null>(null);
  const [filter, setFilter] = useState("");
  const [branches, setBranches] = useState<string[]>();
  const [activeCommand, setActiveCommand] = useState(0);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const paletteSearch = useRef<HTMLInputElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const mounted = useRef(false);
  const sendingNow = useRef(false);
  const composing = useRef(false);
  const commandsId = useId();
  const inputHintId = useId();
  const attachmentHelpId = useId();
  const searchablePanel = panel === "models" || panel === "reasoning" || panel === "branches";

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

  const nativeCommands = metadata.commands ?? (codex ? codexCatalog ?? [] : []);
  const runtimeBusy = canStopConversation(session) || Boolean(session?.pendingApproval);
  const busy = submitting || sending || codexSetup.saving;
  const steerTurnId = codex && session?.status === "running" && !session.pendingApproval && !stopping
    ? session.turnId ?? undefined
    : undefined;
  const reviewAllowed = metadata.reviewRootVerified ?? workspaceIsGit;
  const nativeItems: ComposerPaletteItem[] = nativeCommands
    .filter((command) => !codex || command.name !== "review" || reviewAllowed)
    .map((command) => {
      if (codex && command.name === "review") return {
        id: "review", title: t("代码审查"), command: "/review", icon: "review", submenu: true,
        description: t("审查未提交改动或与基准分支比较"), disabled: runtimeBusy || busy,
      };
      if (codex && command.name === "compact") return {
        id: "compact", title: t("压缩上下文"), command: "/compact", icon: "compact",
        description: t(session ? command.description : "有对话内容后可用"), disabled: !session || runtimeBusy || busy,
      };
      return {
        id: command.name, title: `/${command.name}`, description: t(command.description),
        detail: command.inputHint, icon: "command", disabled: runtimeBusy || busy,
      };
    });
  const rootItems: ComposerPaletteItem[] = codex ? [
    ...(onUseTemporary ? [{
      id: "chat", title: t("临时对话"), command: "/chat", description: t("使用独立临时目录"),
      icon: "chat" as const, checked: !reviewWorkspaceId, disabled: busy,
    }] : []),
    ...nativeItems.filter((item) => item.id === "review"),
    ...(selectedModel?.codexFast || selectedFast ? [{
      id: "fast", title: t("快速模式"), command: "/fast", icon: "fast" as const,
      description: t(selectedFast ? "恢复标准速度" : "下一轮使用快速服务档"),
      checked: selectedFast, disabled: busy,
    }] : []),
    ...(models.length ? [{
      id: "model", title: t("模型"), command: "/model", icon: "model" as const,
      detail: selectedModel?.name ?? identity.model, submenu: true, disabled: busy,
    }] : []),
    {
      id: "plan", title: t("计划模式"), command: "/plan", icon: "plan",
      description: t(settings.planMode ? "返回普通对话" : "下一轮先制定计划"),
      checked: Boolean(settings.planMode), disabled: busy,
    },
    ...(selectedModel?.efforts.length ? [{
      id: "reasoning", title: t("思考强度"), command: "/reasoning", icon: "reasoning" as const,
      detail: selectedEffort ? reasoningName(selectedEffort) : undefined,
      submenu: true, disabled: busy,
    }] : []),
    { id: "status", title: t("会话信息"), command: "/status", icon: "status", submenu: true },
    ...nativeItems.filter((item) => item.id !== "review"),
  ] : nativeItems;
  const panels: Record<PalettePanel, { title: string; items: ComposerPaletteItem[] }> = {
    commands: { title: t("会话指令"), items: rootItems },
    models: { title: t("模型"), items: models.map((model) => ({
      id: model.id, title: model.name || model.id, description: model.description || undefined,
      detail: model.codexFast ? t("支持快速模式") : undefined,
      icon: "model", checked: model.id === selectedModel?.id, disabled: busy,
    })) },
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
      { id: "runtime", title: t("运行时"), detail: identity.runtime ? runtimeLabel[identity.runtime] : undefined, disabled: true },
      { id: "activeModel", title: t("模型"), detail: session ? identity.model : selectedModel?.name ?? identity.model, disabled: true },
      { id: "effort", title: t("思考强度"), detail: selectedEffort ? reasoningName(selectedEffort) : undefined, disabled: true },
      { id: "provider", title: t("模型提供方"), detail: identity.provider ?? t("提供方未报告"), disabled: true },
      { id: "state", title: t("状态"), detail: session ? t(sessionStatusLabel[session.status]) : t("新对话"), disabled: true },
    ] },
  };
  const menu = panel ? panels[panel] : null;
  const query = panel === "commands" ? commandPrefix.exec(text)?.[1] ?? "" : filter;
  const needle = query.toLowerCase();
  const options = (menu?.items ?? []).filter((item) =>
    [item.id, item.title, item.description, item.command].some((part) => part?.toLowerCase().includes(needle)));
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

  function openPanel(next: PalettePanel) {
    setPanel(next);
    const current = next === "models" || next === "reasoning"
      ? panels[next].items.findIndex((item) => item.checked)
      : 0;
    setActiveCommand(Math.max(0, current));
    setFilter("");
    textarea.current?.focus();
  }

  function goBack() {
    if (panel === "commands") {
      textarea.current?.focus();
      setPanel(null);
    }
    else openPanel(panel === "branches" ? "review" : "commands");
  }

  function clearSlash() {
    if (commandPrefix.test(text.trim())) onText("");
  }

  function chooseItem(item: ComposerPaletteItem, from: PalettePanel = panel ?? "commands") {
    if (item.disabled) return;
    if (from === "review") {
      if (item.id === "compare") openPanel("branches");
      else void transmit("/review", true);
      return;
    }
    if (from === "branches") {
      textarea.current?.focus();
      void transmit(`/review ${item.id}`, true);
      return;
    }
    if (from === "models" || from === "reasoning") {
      if (from === "models") codexSetup.chooseModel(item.id);
      else void codexSetup.update({ ...settings, model: selectedModel?.id, reasoningEffort: item.id });
      clearSlash();
      textarea.current?.focus();
      setPanel(null);
      return;
    }
    if (codex) {
      switch (item.id) {
        case "model": return openPanel("models");
        case "reasoning": return openPanel("reasoning");
        case "review": return openPanel("review");
        case "status": return openPanel("status");
        case "compact": void transmit("/compact", true); return;
        case "plan": void codexSetup.update({ ...settings, planMode: !settings.planMode }); break;
        case "fast": void codexSetup.update({ ...settings, model: selectedModel?.id, fast: !selectedFast }); break;
        case "chat": onUseTemporary?.(); break;
      }
      clearSlash();
      setPanel(null);
      return;
    }
    const command = nativeCommands.find((option) => option.name === item.id);
    if (!command) return;
    if (command.inputHint) {
      onText(`/${command.name} `);
      textarea.current?.focus();
      setPanel(null);
    } else {
      void transmit(`/${command.name}`, true);
    }
  }

  function send() {
    if (!canSend) return;
    const local = codex ? rootItems.find((item) => item.command === typed) : undefined;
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
    if (!panel && event.currentTarget === textarea.current && event.key === "ArrowUp" &&
        !text && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      const previous = events?.reduce<string | undefined>((last, entry) =>
        entry.kind === "user_message" && entry.text?.trim() ? entry.text : last, undefined);
      if (previous) {
        event.preventDefault();
        onText(previous);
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
        <ComposerPalette id={commandsId} title={menu.title}
          items={options} activeIndex={optionIndex} onSelect={chooseItem} onHover={setActiveCommand}
          onBack={panel !== "commands" ? goBack : undefined}
          search={searchablePanel ? (
            <input ref={paletteSearch} className="composer-palette__search" value={filter}
              aria-label={t("筛选选项")} placeholder={t("筛选选项")}
              role="combobox" aria-autocomplete="list" aria-expanded={true}
              aria-controls={commandsId} aria-activedescendant={optionId}
              onChange={(event) => { setFilter(event.currentTarget.value); setActiveCommand(0); }}
              onCompositionStart={() => { composing.current = true; }}
              onCompositionEnd={() => { composing.current = false; }}
              onKeyDown={onKeyDown} />
          ) : undefined}
          emptyLabel={panel === "branches" && !branches ? t("正在读取分支…")
            : panel === "commands" && !rootItems.length ? t(session ? "当前会话没有可用指令。" : "对话开始后，这里会显示运行时提供的指令。")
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
          setActiveCommand(0);
          setFilter("");
          setPanel(commandPrefix.test(value) ? "commands" : null);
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
        <button type="button" className="composer-icon-button" title={attachmentHelp}
          aria-label={t("添加附件")} aria-describedby={attachmentHelpId} disabled={busy}
          onClick={() => fileInput.current?.click()}>
          <span aria-hidden="true">+</span>
        </button>
        <button type="button" className="composer-icon-button" title={t("会话指令")} aria-label={t("会话指令")}
          aria-expanded={panel === "commands"} aria-controls={panel === "commands" ? commandsId : undefined}
          onClick={() => {
            if (panel === "commands") setPanel(null);
            else openPanel("commands");
          }}>
          <span aria-hidden="true">/</span>
        </button>
        {codex ? (
          <>
            <span className="composer-runtime" title={identity.provider ?? t("提供方未报告")}>
              {["Codex", identity.provider].filter(Boolean).join(" · ")}
            </span>
            <TodoConversationStatus {...{ session, events, connected, stopping }} submitting={submitting || sending} />
            <div className="composer-settings">
              {settings.planMode ? (
                <button type="button" className="composer-setting composer-setting-active" disabled={busy}
                  onClick={() => void codexSetup.update({ ...settings, planMode: false })} aria-pressed={true}>
                  {t("计划模式")}
                </button>
              ) : null}
              <button type="button" className="composer-setting" disabled={busy || !models.length}
                onClick={() => panel === "models" ? setPanel(null) : openPanel("models")}
                aria-haspopup="listbox" aria-expanded={panel === "models"}
                aria-label={t("模型") + " " + (selectedModel?.name ?? identity.model)}>
                {selectedFast ? <span aria-hidden="true">ϟ</span> : null}
                <span title={selectedModel?.name ?? identity.model}>{selectedModel?.name ?? identity.model}</span>
                <span className="composer-setting-chevron" aria-hidden="true" />
              </button>
              {selectedEffort && selectedModel?.efforts.length ? (
                <button type="button" className="composer-setting composer-reasoning" disabled={busy}
                  onClick={() => panel === "reasoning" ? setPanel(null) : openPanel("reasoning")}
                  aria-haspopup="listbox" aria-expanded={panel === "reasoning"}
                  aria-label={t("思考强度") + " " + reasoningName(selectedEffort)}>
                  {reasoningName(selectedEffort)}
                  <span className="composer-setting-chevron" aria-hidden="true" />
                </button>
              ) : null}
            </div>
          </>
        ) : (
          <>
            <ConversationIdentityLabel {...identity} />
            <TodoConversationStatus {...{ session, events, connected, stopping }} submitting={busy} />
          </>
        )}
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
