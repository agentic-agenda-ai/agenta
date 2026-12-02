import { useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type Ref } from "react";
import { t } from "../lib/i18n";
import type { Agent, Effort, RuntimeKind, Session, SessionEvent, UploadAttachment } from "../protocol";
import { dateTime, effortLabel, runtimeLabel, sessionStatusLabel } from "../lib/format";
import { useApp } from "../state";
import { SessionConversation } from "./SessionConversation";
import { ConversationFiles } from "./ConversationFiles";
import { DraftModelDialog } from "./DraftModelDialog";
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
  commands?: ComposerCommand[];
};

type ConversationIdentityProps = {
  session?: Session;
  draftAgent?: Agent;
  draftModel?: string;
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
    for (const key of ["model", "modelProvider", "effort"] as const) {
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

function useConversationDetails({ session, draftAgent, draftModel, events }: ConversationIdentityProps) {
  const { bootstrap } = useApp();
  const sessionId = session?.id;
  const metadata = useMemo(() => readComposerMetadata(events, sessionId), [events, sessionId]);
  const configured = session ?? draftAgent;
  const runtime = configured?.runtime;
  const info = bootstrap?.runtimes.find((entry) => entry.kind === runtime);
  const modelId = metadata.model?.trim() || draftModel || configured?.model.trim() || "";
  const decoded = decodeModel(runtime, modelId);
  const provider = metadata.modelProvider?.trim() || decoded.provider;
  const catalogModel = info?.models.find((model) => model.id === modelId) ?? info?.models.find((model) => {
    const candidate = decodeModel(runtime, model.id);
    return candidate.model === decoded.model && (!candidate.provider || candidate.provider === provider);
  });
  let effort = metadata.effort === undefined && catalogModel?.efforts.length !== 0
    ? configured?.effort : metadata.effort?.trim();
  if (!session && draftModel && effort && catalogModel?.efforts.length && !catalogModel.efforts.includes(effort)) {
    effort = ["medium", "low", "high"].find((value) => catalogModel.efforts.includes(value)) ?? effort;
  }
  const identity = { runtime, model: catalogModel?.name || decoded.model, provider, effort };
  return { identity, metadata, images: metadata.images ?? info?.capabilities.images, models: info?.models ?? [] };
}

function ConversationIdentityLabel({ runtime, model, provider, effort }: ReturnType<typeof useConversationDetails>["identity"]) {
  if (!runtime) return null;
  const effortName = effort && Object.hasOwn(effortLabel, effort) ? t(effortLabel[effort as Effort]) : effort;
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

type ConversationComposerProps = ConversationIdentityProps & {
  connected: boolean;
  submitting: boolean;
  stopping: boolean;
  text: string;
  onText: (text: string) => void;
  onSend: (attachments: UploadAttachment[], modelOverride?: string) => Promise<boolean>;
  onStop: (session: Session) => void;
  inputRef?: Ref<HTMLTextAreaElement>;
  canSubmit?: boolean;
  workspaceIsGit?: boolean;
};

export function ConversationComposer(props: ConversationComposerProps) {
  return <SessionComposer key={props.session?.id} {...props} />;
}

function SessionComposer(props: ConversationComposerProps) {
  const { session, draftAgent, events, connected, submitting, stopping, text, onText, onSend, onStop, inputRef,
    canSubmit = true, workspaceIsGit = false } = props;
  const { rpc } = useApp();
  const [modelOverride, setModelOverride] = useState<{ agentId: string; model: string }>();
  const draftModel = !session && modelOverride?.agentId === draftAgent?.id ? modelOverride?.model : undefined;
  const { identity, metadata, images, models } = useConversationDetails({ ...props, draftModel });
  const codex = identity.runtime === "codex";
  const canPickModel = !session && codex && Boolean(draftAgent && models.length);
  const [showModelDialog, setShowModelDialog] = useState(false);
  const [codexCatalog, setCodexCatalog] = useState<ComposerCommand[]>();
  const [pending, setPending] = useState(emptyAttachments);
  const [sending, setSending] = useState(false);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const [commandsOpen, setCommandsOpen] = useState(false);
  const [activeCommand, setActiveCommand] = useState(0);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const activeOption = useRef<HTMLButtonElement>(null);
  const mounted = useRef(false);
  const sendingNow = useRef(false);
  const composing = useRef(false);
  const commandsId = useId();
  const inputHintId = useId();
  const attachmentHelpId = useId();

  useImperativeHandle(inputRef, () => textarea.current!, []);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    if (!codex || metadata.commands || !connected) return;
    let current = true;
    void rpc<ComposerCommand[]>("runtime.codexCommands").then((commands) => {
      if (current) setCodexCatalog(commands);
    }).catch(() => {});
    return () => { current = false; };
  }, [codex, connected, metadata.commands, rpc]);

  const query = commandPrefix.exec(text)?.[1].toLowerCase() ?? "";
  const nativeCommands = metadata.commands ?? (codex ? codexCatalog ?? [] : []);
  const reviewAllowed = metadata.reviewRootVerified ?? workspaceIsGit;
  const availableCommands: ComposerCommand[] = [
    ...(canPickModel ? [{ name: "model", description: "选择这段对话的模型" }] : []),
    ...nativeCommands.filter((command) => !codex || command.name !== "review" || reviewAllowed),
  ];
  const options = commandsOpen ? availableCommands.filter((command) =>
    command.name.toLowerCase().includes(query) || t(command.description).toLowerCase().includes(query)) : [];
  const optionIndex = Math.min(activeCommand, options.length - 1);
  const optionId = optionIndex >= 0 ? `${commandsId}-option-${optionIndex}` : undefined;
  const inputHint = !commandsOpen && metadata.commands?.find((command) =>
    text.trimStart().startsWith(`/${command.name} `))?.inputHint;
  const attachmentHelp = [
    t("最多 4 个文件，每个 4 MiB，总计 8 MiB。"),
    images && t("当前运行时支持图片输入。"),
    metadata.embeddedContext ? t("文件内容可作为会话上下文提供。") : t("文件可作为引用提供。"),
  ].filter(Boolean).join(" ");
  const busy = submitting || sending;
  const typed = text.trim();
  const draftCompact = !session && codex && /^\/compact(?:\s|$)/.test(typed);
  const canSend = Boolean(canSubmit && typed !== "/" && !draftCompact &&
    (typed || pending.files.length) && connected && !busy);

  useLayoutEffect(() => {
    activeOption.current?.scrollIntoView({ block: "nearest" });
  }, [optionId, options[optionIndex]?.name]);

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

  async function send() {
    if (!canSend || sendingNow.current) return;
    if (canPickModel && typed === "/model") {
      openModelDialog();
      return;
    }
    sendingNow.current = true;
    setSending(true);
    setCommandsOpen(false);
    setPending((current) => ({ ...current, error: "" }));
    let reading = pending.files.length > 0;
    try {
      const attachments = reading ? await Promise.all(pending.files.map(readAttachment)) : [];
      reading = false;
      if (mounted.current && await onSend(attachments, draftModel) && mounted.current) setPending(emptyAttachments);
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

  function openModelDialog() {
    if (commandPrefix.test(text.trim())) onText("");
    setCommandsOpen(false);
    setShowModelDialog(true);
  }

  function chooseCommand(command: ComposerCommand) {
    if (!session && codex && command.name === "compact") return;
    if (canPickModel && command.name === "model") {
      openModelDialog();
      return;
    }
    const args = text.trimStart().replace(/^\/[^/\s]*(?:\s+|$)/, "");
    onText(`/${command.name} ${args}`);
    textarea.current?.focus();
    setCommandsOpen(false);
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) {
      if (event.key === "Escape") event.stopPropagation();
      return;
    }
    if (commandsOpen) {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setCommandsOpen(false);
        return;
      }
      if (event.key === "Tab") setCommandsOpen(false);
      if (options.length && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey &&
          (event.key === "ArrowDown" || event.key === "ArrowUp")) {
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        setActiveCommand((optionIndex + step + options.length) % options.length);
        return;
      }
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        if (!event.repeat) {
          if (options[optionIndex]) chooseCommand(options[optionIndex]);
          else setCommandsOpen(false);
        }
        return;
      }
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      if (!event.repeat) void send();
    }
  }

  return (
    <div
      className="compose todo-composer"
      data-dragging-files={draggingFiles || undefined}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setCommandsOpen(false);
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
      {commandsOpen ? (
        <div className="composer-command-picker" id={commandsId}>
          {options.length ? (
            <div role="listbox" id={`${commandsId}-list`} aria-label={t("会话指令")}>
              {options.map((command, index) => (
                <button key={command.name} id={`${commandsId}-option-${index}`} type="button" role="option"
                  ref={index === optionIndex ? activeOption : undefined} aria-selected={index === optionIndex}
                  aria-disabled={!session && codex && command.name === "compact" ? true : undefined}
                  tabIndex={-1} onMouseDown={(event) => event.preventDefault()} onClick={() => chooseCommand(command)}>
                  <span className="composer-command-name">/{command.name}</span>
                  {command.description ? <span>{t(command.description)}</span> : null}
                  {!session && codex && command.name === "compact" ? (
                    <span className="composer-command-hint">{t("有对话内容后可用")}</span>
                  ) : null}
                  {command.inputHint ? <span className="composer-command-hint">{command.inputHint}</span> : null}
                </button>
              ))}
            </div>
          ) : (
            <p role="status">{availableCommands.length ? t("没有匹配的会话指令。")
              : !session ? t("对话开始后，这里会显示运行时提供的指令。") : t("当前会话没有可用指令。")}</p>
          )}
        </div>
      ) : null}
      {showModelDialog && canPickModel && draftAgent ? (
        <DraftModelDialog key={draftAgent.id} current={draftModel ?? draftAgent.model} models={models}
          onClose={() => setShowModelDialog(false)} onSelect={(model) => {
            setModelOverride(model === draftAgent.model ? undefined : { agentId: draftAgent.id, model });
            setShowModelDialog(false);
            requestAnimationFrame(() => textarea.current?.focus());
          }} />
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
          setCommandsOpen(commandPrefix.test(value));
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
        placeholder={session ? t("发消息…") : t("告诉 Agent 你想怎么做…")}
        aria-label={t("发送消息")}
        aria-autocomplete="list"
        aria-controls={optionId ? `${commandsId}-list` : undefined}
        aria-activedescendant={optionId}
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
          aria-expanded={commandsOpen} aria-controls={commandsOpen ? commandsId : undefined}
          onClick={() => {
            textarea.current?.focus();
            setActiveCommand(0);
            setCommandsOpen(!commandsOpen);
          }}>
          <span aria-hidden="true">/</span>
        </button>
        <ConversationIdentityLabel {...identity} />
        <TodoConversationStatus {...{ session, events, connected, stopping }} submitting={busy} />
        <div className="composer-send-actions">
          <button type="button" className="send-button" title={t("发送消息")} aria-label={t("发送消息")}
            disabled={!canSend} onClick={() => void send()}>
            <span aria-hidden="true">↑</span>
          </button>
          {session && canStopConversation(session) ? (
            <button type="button" className="ghost-button todo-stop" title={t("停止执行")} aria-label={t("停止执行")}
              disabled={stopping || !connected} onClick={() => onStop(session)}>
              <span aria-hidden="true" />
              {t("停止")}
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
