import {
  ChevronDownIcon,
  ClockIcon,
  FolderIcon,
  GitBranchIcon,
  LoaderCircleIcon,
  PlayIcon,
  PlusIcon,
  SquareIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type Ref } from "react";
import { t } from "../lib/i18n";
import { activeAgents, configureAgentTargetParams, sessionAgentName, sessionAgentState } from "../lib/entityLifecycle";
import { usePreferences } from "../lib/preferences";
import { conversationRecovery, latestRestartRecoveryPhase } from "../lib/conversationRecovery";
import { sessionTurnOutcome, type ActiveSessionFollowup } from "../lib/todoLifecycle";
import {
  formatAttachmentBytes,
  isPreviewableImageFile,
  mergeAttachmentFiles,
  readUploadAttachment,
} from "../lib/attachments";
import type { AcpOptionSelection, Agent, ApprovalReviewer, CodexTurnOptions, ConversationQueue, RuntimeKind, Session, SessionCheckoutMode, SessionEvent, UploadAttachment, WorkspaceBranchesResult } from "../protocol";
import {
  addOptimisticMessage,
  findAsyncFailedOptimisticMessages,
  hasUnmatchedOptimisticMessages,
  isAuthenticationRequired,
  latestSendOutcome,
  markOptimisticMessageFailed,
  preSendFailure,
  registerOptimisticRetryHandler,
  removeOptimisticMessage,
  updateOptimisticMessageText,
  useOptimisticMessages,
} from "../lib/optimisticSend";
import { approvalReviewerLabel, dateTime, followupLabel, runtimeLabel, sessionStatusLabel } from "../lib/format";
import {
  DSH_LAUNCH_PERMISSION,
  dshLaunchPermissionLockedReason,
  NATIVE_FULL_ACCESS,
  nativeModeDescription,
  nativeModeLabel,
  type NativeModeChoice,
} from "../lib/antigravityPermissions";
import { permissionChoiceElevated, permissionSwitchScope, type PermissionSwitchScope } from "../lib/permissionModes";
import { findSessionMemoryContext, formatMemoryScopeSummary, selectSessionInjectedMemories } from "../lib/memoryContext";
import { useApp } from "../state";
import {
  runtimeCapabilities,
  usesAcpConfigOptions,
  usesDshPermissionPreset,
  usesNativeTurnOptions,
} from "../lib/runtimeCapabilities";
import { readUndeliveredQuestionAnswers } from "../lib/undeliveredAnswers";
import { isInteractionResolved } from "../lib/interactions";
import { SessionConversation, type SessionConversationProps } from "./SessionConversation";
import { ConversationFilesDialog } from "./ConversationFiles";
import { ModalBackdrop } from "./ui";
import { ConversationOverview, type ConversationToolAction } from "./ConversationOverview";
import { ComposerPalette, type ComposerPaletteItem } from "./ComposerPalette";
import { RefreshCodexButton } from "./ModelControls";
import { ComposerAgentPicker, ComposerModelPicker } from "./ComposerModelPicker";
import { RuntimeIcon } from "./RuntimeIcon";
import { activeTurnPermissionPreset, codexPermissionLabels, isCodexPermissionPreset, reasoningName, useCodexComposer } from "./useCodexComposer";
import { readChoicePreferences, removeChoicePreferences, useAcpConversation, writeChoicePreferences, type NativeOption } from "./useAcpConversation";
import { configuredEffort, decodeModelIdentity, formatModelTitle, normalizeEffort, pickEffortForModel, resolveRuntimeModels, runtimesForAccount } from "../lib/model-favorites";
import { RUNTIME_ORDER } from "../lib/runtimeRegistry";
import { ConversationPrompt, type ComposerKeyDownEvent, type ConversationPromptHandle } from "./ConversationPrompt";
import { inlineComposerTrigger, insertSkill } from "../lib/skillMentions";
import { useConversationSkills } from "./useConversationSkills";
import { useConversationWorkspace } from "./ConversationArtifacts";
import { useSkillInspector } from "./ConversationSkillDialog";
import { composerShortcuts, matchesShortcut, shortcutLabel } from "../lib/shortcuts";
import { ConversationContextStrip } from "./ConversationContextStrip";
import { ConversationMemoryWarning } from "./MemorySyncBadge";
import {
  getConversationDraft,
  restoreUnsentDraft,
  hasConversationDraft,
  setConversationDraft,
  useConversationDraft,
  type ConversationDraft,
} from "../lib/conversation-drafts";
import { appendConversationContext, conversationContextKey, type ConversationContextRef } from "../lib/conversation-context";
import {
  clearSendFailure,
  deferUnsentDraft,
  removeDeferredDraft,
  reportSendFailure,
  useSendFailure,
} from "../lib/conversation-send-failure";
import { externalConversationUrl } from "../lib/conversation-links";
import { openMessage } from "./ConversationSearch";
import { ConversationQueuePanel, useConversationQueue } from "./ConversationQueuePanel";
import { replacedByNativeForm } from "../lib/question-request";
import { ConversationInteraction } from "./ConversationInteraction";
import {
  findPendingQuestions,
  getQuestionDelivery,
  getQuestionRequestId,
  isBlockingQuestion,
  isActionableBlockingQuestion,
  isTextOnlyQuestion,
  shouldQueueFollowup,
  steerableTurnId,
  subscribeQuestionFocus,
} from "./conversation-composer-state";
import { ChoiceSelect } from "./ChoiceControls";
import { ApprovalBanner } from "./chat/ApprovalBanner";
import { ComposerBanner } from "./chat/ComposerBanner";
import { ConversationSendNotice } from "./chat/ConversationSendNotice";
import { ComposerCheckoutMenu, type DraftCheckoutChoice } from "./chat/ComposerCheckoutMenu";
import { ComposerPermissionsMenu, iconForPermissionMode, modeSelectorTitle, type PermissionOptionItem } from "./chat/ComposerPermissions";
import { ComposerSendButton, type ComposerSendAction } from "./chat/ComposerSendButton";
import { ComposerSurface, composerMainSurfaceClassName } from "./chat/ComposerSurface";
import { FastBolt } from "./chat/EffortGlyph";
import { Button } from "./t3-ui/button";
import "./ConversationComposer.css";

export function canStopConversation(session: Session | undefined) {
  return session?.status === "starting" || session?.status === "running" || session?.status === "waiting_approval";
}

function TodoConversationStatus({ session, events, connected, submitting, stopping, resuming, recovery, standalone, followupAt }: {
  session: Session | undefined;
  events: SessionEvent[] | undefined;
  connected: boolean;
  submitting: boolean;
  stopping: boolean;
  resuming: boolean;
  recovery: ReturnType<typeof conversationRecovery>;
  standalone?: boolean;
  followupAt?: string;
}) {
  const { rpc } = useApp();
  const [cancelling, setCancelling] = useState(false);
  const status = session?.pendingApproval ? "waiting_approval" : session?.status;
  const outcome = session && sessionTurnOutcome(session);
  const question = session?.assignment?.cancelledAt ? undefined : activeQuestion(events, session);
  const restartPhase = status === "starting" || status === "interrupted" ? latestRestartRecoveryPhase(events) : undefined;
  const lastTurn = status === "waiting_input" && !outcome
    ? events?.reduce<SessionEvent | undefined>((last, event) => {
      if (event.kind === "turn_started" || event.kind === "user_message") return undefined;
      const data = event.data as { previousTurnOutcome?: string; waitingQuestion?: boolean; willRetry?: boolean } | null;
      if (event.kind === "notice" && (data?.previousTurnOutcome === "answered" || data?.previousTurnOutcome === "waiting_question")) return undefined;
      if (event.kind === "turn_completed" && data?.waitingQuestion) return undefined;
      return event.kind === "turn_completed" || (event.kind === "error" && !data?.willRetry && !preSendFailure(event))
        ? event : last;
    }, undefined)
    : undefined;
  let label: string | undefined;
  let tone = "idle";
  if (!connected) {
    label = "与 Agenta 后台服务断开";
    tone = "attention";
  } else if (stopping) {
    label = "正在停止…";
    tone = "active";
  } else if (session?.assignment?.cancelledAt) {
    label = "已取消";
    tone = "idle";
  } else if (status === "waiting_approval") {
    label = "等待你的审批";
    tone = "attention";
  } else if (question && isBlockingQuestion(question)) {
    label = "等待你的回答";
    tone = "attention";
  } else if (recovery?.kind === "reconnecting" || recovery?.kind === "retrying") {
    label = recovery.kind === "reconnecting" ? "模型正在重连…" : "模型请求正在重试…";
    tone = "attention";
  } else if (status === "running") {
    // The stop button and transcript already show that the agent is running.
    return null;
  } else if (recovery?.kind === "scheduled" && !resuming && !submitting) {
    const time = new Date(recovery.retryAt).toTimeString().slice(0, 8);
    label = t("网络中断，{0} 自动续跑", time);
    tone = "attention";
  } else if (recovery?.kind === "continuing") {
    label = "正在自动续跑原会话…";
    tone = "active";
  } else if (status === "starting" || submitting || resuming) {
    label = resuming || restartPhase === "restoring" ? "正在恢复原会话…"
      : restartPhase === "continuing" ? "正在自动续跑原会话…"
      : status === "starting" || (!standalone && !session) ? "正在启动 Agent…" : "发送中";
    tone = "active";
  } else if (recovery?.kind === "cancelled") {
    label = "已取消自动续跑";
    tone = "idle";
  } else if (outcome === "failed" || lastTurn?.kind === "error" || lastTurn?.status === "failed") {
    label = "执行失败";
    tone = "error";
  } else if (outcome === "interrupted" || lastTurn?.status === "interrupted" || lastTurn?.status === "cancelled") {
    label = restartPhase === "restored" ? "原会话已接回，等待继续"
      : restartPhase === "continuationFailed" ? "自动续跑失败，可以手动继续。"
      : restartPhase === "failed" ? "恢复原会话失败。"
      : recovery?.kind === "restart" ? "后台服务已重启，会话已中断"
      : recovery?.kind === "stopped" ? "已停止" : "会话已中断";
    tone = recovery?.kind === "stopped" ? "idle" : "interrupted";
  } else if (followupAt && status === "waiting_input") {
    tone = "followup";
  } else if (outcome === "completed" || lastTurn?.status === "completed" || lastTurn?.status === "end_turn") {
    return null;
  } else if (standalone && status && status !== "waiting_input") {
    label = sessionStatusLabel[status];
  }
  if (!label && tone !== "followup") return null;
  const statusNode = (
    <div className="todo-conversation-status" data-tone={tone} role="status" data-tooltip={connected ? recovery?.detail : undefined}>
      {tone === "followup" && followupAt ? (
        <><ClockIcon className="followup-clock" aria-hidden="true" />{followupLabel(followupAt)}</>
      ) : label ? <><span className="todo-status-dot" aria-hidden="true" />{t(label)}</> : null}
      {connected && session && recovery?.kind === "scheduled" && tone === "attention" ? (
        <button type="button" className="composer-cancel-retry" disabled={cancelling}
          onClick={async () => {
            setCancelling(true);
            try {
              await rpc("session.interrupt", { sessionId: session.id, expectedRetrySeq: recovery.seq });
            } catch { /* rpc reports the error */ }
            finally { setCancelling(false); }
          }}>{t("取消自动续跑")}</button>
      ) : null}
      {(tone === "interrupted" || recovery?.kind === "stopped") && followupAt ? (
        <span className="chip blue chip-followup">
          <ClockIcon className="followup-clock" aria-hidden="true" />{t("下次跟进 · {0}", dateTime(followupAt))}
        </span>
      ) : null}
    </div>
  );
  return standalone ? statusNode : <div className="composer-footer-right">{statusNode}</div>;
}

type ComposerCommand = { name: string; description: string; inputHint?: string };
const noCommands: ComposerCommand[] = [];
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
  permissionPresets?: string[];
  permissionChoices?: NativeModeChoice[];
  contextUsage?: { usedTokens?: number; contextWindowTokens?: number };
  rateLimits?: Array<{ limitId?: string; limitName?: string; primary?: UsageWindow; secondary?: UsageWindow }>;
  runtimeLimit?: { kind: string; willRetry?: boolean };
};

type UsageWindow = { usedPercent?: number; resetsAt?: number; windowDurationMins?: number };

function isQuestionActionable(event: SessionEvent, session: Session): boolean {
  if (session.assignment?.cancelledAt) return false;
  if (isBlockingQuestion(event)) return isActionableBlockingQuestion(event, session);
  return getQuestionDelivery(event) === "steer_or_message" || canStopConversation(session);
}

function actionableQuestions(events: SessionEvent[] | undefined, session: Session | undefined): SessionEvent[] {
  if (!session || !events) return [];
  return findPendingQuestions(events, session).filter((event) => isQuestionActionable(event, session));
}

function activeQuestion(events: SessionEvent[] | undefined, session: Session | undefined): SessionEvent | undefined {
  const questions = actionableQuestions(events, session);
  return questions.find(isBlockingQuestion) ?? questions[0];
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

  let updates: SessionEvent[] | undefined;
  let lastSeq = -Infinity;
  let sorted = true;
  for (const event of events) {
    if (event.sessionId !== sessionId || event.kind !== "status") continue;
    if (event.seq < lastSeq) sorted = false;
    lastSeq = event.seq;
    (updates ??= []).push(event);
  }
  if (!updates) return metadata;
  if (!sorted) updates.sort((left, right) => left.seq - right.seq);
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
    if ("permissionPresets" in update) {
      metadata.permissionPresets = Array.isArray(update.permissionPresets)
        ? update.permissionPresets.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
        : undefined;
    }
    if ("permissionChoices" in update) {
      metadata.permissionChoices = Array.isArray(update.permissionChoices)
        ? update.permissionChoices.flatMap((value) => {
            const choice = asRecord(value);
            if (typeof choice?.value !== "string" || !choice.value.trim()) return [];
            return [{
              value: choice.value,
              name: typeof choice.name === "string" ? choice.name : undefined,
              description: typeof choice.description === "string" ? choice.description : undefined,
              switchScope: permissionSwitchScope(choice, "hot"),
              elevated: permissionChoiceElevated(choice),
            }];
          })
        : undefined;
    }
    if ("contextUsage" in update) metadata.contextUsage = asRecord(update.contextUsage) as ComposerMetadata["contextUsage"];
    if ("runtimeLimit" in update) metadata.runtimeLimit = asRecord(update.runtimeLimit) as ComposerMetadata["runtimeLimit"];
    if (Array.isArray(update.rateLimits)) metadata.rateLimits = update.rateLimits.filter(asRecord) as ComposerMetadata["rateLimits"];
  }
  return metadata;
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

function useConversationDetails({ session, draftAgent, events }: ConversationIdentityProps) {
  const { bootstrap } = useApp();
  const sessionId = session?.id;
  const metadata = useMemo(() => readComposerMetadata(events, sessionId), [events, sessionId]);
  const configured = session ?? draftAgent;
  const runtime = configured?.runtime;
  const info = runtimesForAccount(bootstrap?.runtimes ?? [], bootstrap?.codexAccounts, configured?.codexAccountId)
    .find((entry) => entry.kind === runtime);
  const modelId = metadata.model?.trim() || configured?.model?.trim() || "";
  const decoded = decodeModelIdentity(runtime, modelId);
  const provider = metadata.modelProvider?.trim() || decoded.provider;
  const catalogModel = info?.models.find((model) => model.id === modelId) ?? info?.models.find((model) => {
    const candidate = decodeModelIdentity(runtime, model.id);
    return candidate.model === decoded.model && (!candidate.provider || candidate.provider === provider);
  });
  const acp = usesAcpConfigOptions(runtimeCapabilities(
    runtime, bootstrap?.runtimes, bootstrap?.codexAccounts, configured?.codexAccountId,
  ));
  const effort = catalogModel?.efforts.length === 0
    ? undefined
    : normalizeEffort(metadata.effort) ?? normalizeEffort(session?.reasoningEffort) ?? (!session || !acp ? configuredEffort(configured) : undefined);
  const name = catalogModel?.name || decoded.model;
  const model = modelDisplayName(decoded.model, name, provider);
  const identity = { runtime, model, provider, effort };
  return { identity, metadata, modelId, images: metadata.images ?? info?.capabilities.images, models: info?.models ?? [] };
}

function ConversationIdentityLabel({ runtime, model, provider, effort }: ReturnType<typeof useConversationDetails>["identity"]) {
  if (!runtime) return null;
  const effortName = effort && reasoningName(effort);
  const providerName = modelProviderLabel(provider) ?? t(runtimeCapabilities(runtime).modelCatalogSource === "static" ? "本地模拟" : "提供方未报告");
  const details = [runtimeLabel[runtime], model, providerName, effortName].filter(Boolean).join(" · ");
  const description = [
    `${t("运行时")} ${runtimeLabel[runtime]}`,
    model && `${t("模型")} ${model}`,
    `${t("模型提供方")} ${providerName}`,
    effortName && `${t("思考强度")} ${effortName}`,
  ].filter(Boolean).join(" · ");
  return <span className="conversation-identity" data-tooltip={description}>{details}</span>;
}

export function ConversationIdentity(props: ConversationIdentityProps) {
  const { identity } = useConversationDetails(props);
  return <ConversationIdentityLabel {...identity} />;
}

const commandPrefix = /^\s*\/([^/\s]*)$/;

type FileSearchHit = { path: string; name: string; dir: string };

function formatCompactTokens(tokens: number) {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(tokens);
}

function ContextRingIcon({ percent }: { percent?: number }) {
  const radius = 6.2;
  const circumference = 2 * Math.PI * radius;
  const ratio = percent === undefined ? 0 : Math.min(100, Math.max(0, percent)) / 100;
  const dashOffset = circumference * (1 - ratio);
  return (
    <svg width="15" height="15" viewBox="0 0 18 18" fill="none" aria-hidden="true" className="composer-context-ring">
      <circle cx="9" cy="9" r={radius} stroke="currentColor" strokeOpacity="0.22" strokeWidth="2.1" />
      {percent !== undefined ? (
        <circle
          cx="9"
          cy="9"
          r={radius}
          stroke="currentColor"
          strokeWidth="2.1"
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={dashOffset}
          transform="rotate(-90 9 9)"
        />
      ) : (
        <circle cx="9" cy="9" r="2.1" fill="currentColor" fillOpacity="0.55" />
      )}
    </svg>
  );
}

function formatFollowupCountdown(nextRunAt: string, nowMs: number): string {
  const targetMs = Date.parse(nextRunAt);
  const diffSecs = Math.ceil((targetMs - nowMs) / 1000);
  if (!Number.isFinite(targetMs) || diffSecs <= 0) return t("等待定时跟进 · 即将唤醒…");
  if (diffSecs < 60) return t("等待定时跟进 · {0} 秒后唤醒", diffSecs);
  if (diffSecs < 3600) {
    const mins = Math.floor(diffSecs / 60);
    const secs = diffSecs % 60;
    return secs > 0
      ? t("等待定时跟进 · {0} 分 {1} 秒后唤醒", mins, secs)
      : t("等待定时跟进 · {0} 分钟后唤醒", mins);
  }
  return t("等待定时跟进 · {0}", dateTime(nextRunAt));
}

function FollowupWaitingBanner({
  followup,
  connected,
  busy,
  onRunNow,
  onCancel,
}: {
  followup: ActiveSessionFollowup;
  connected: boolean;
  busy: boolean;
  onRunNow: () => Promise<void>;
  onCancel: () => Promise<void>;
}) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [acting, setActing] = useState<"run" | "cancel" | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => {
      mounted.current = false;
      window.clearInterval(timer);
    };
  }, [followup.id, followup.nextRunAt]);

  async function trigger(kind: "run" | "cancel", action: () => Promise<void>) {
    if (acting) return;
    setActing(kind);
    try {
      await action();
    } catch {
      // rpc reports the error toast.
    } finally {
      if (mounted.current) setActing(null);
    }
  }

  return (
    <ComposerBanner.Attachment>
      <ComposerBanner.Root
        variant="info"
        density="comfortable"
        className="composer-followup-banner border-0"
        role="status"
      >
        <ComposerBanner.Row>
          <ComposerBanner.Icon>
            <span className="composer-followup-pulse">
              <ClockIcon className="size-3.5" aria-hidden="true" />
            </span>
          </ComposerBanner.Icon>
          <ComposerBanner.Content className="composer-followup-content">
            <span className="composer-followup-title">{formatFollowupCountdown(followup.nextRunAt, nowMs)}</span>
            {followup.prompt?.trim() ? (
              <span className="composer-followup-prompt" data-tooltip={followup.prompt}>
                {followup.prompt.trim().replace(/\s+/g, " ")}
              </span>
            ) : null}
          </ComposerBanner.Content>
          <ComposerBanner.Actions>
            <Button
              size="xs"
              variant="outline"
              disabled={!connected || busy || acting !== null}
              onClick={() => void trigger("run", onRunNow)}
            >
              <PlayIcon className="size-3" />
              <span>{t("立即继续")}</span>
            </Button>
            <Button
              size="xs"
              variant="ghost"
              disabled={!connected || acting !== null}
              onClick={() => void trigger("cancel", onCancel)}
            >
              <XIcon className="size-3" />
              <span>{t("取消等待")}</span>
            </Button>
          </ComposerBanner.Actions>
        </ComposerBanner.Row>
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}

export type ComposerSendInput = {
  text: string;
  attachments: UploadAttachment[];
  startFromTodo?: boolean;
  agentId?: string;
  runtimeOverride?: RuntimeKind;
  codexOptions?: CodexTurnOptions;
  keepDraft?: boolean;
  expectedTurnId?: string;
  queue?: boolean;
  modelOverride?: string;
  effortOverride?: string;
  acpOptions?: AcpOptionSelection[];
  checkoutMode?: SessionCheckoutMode;
  baseBranch?: string;
};

export type ComposerDraftPatch = {
  text?: string;
  files?: File[];
  reference?: ConversationContextRef;
};

export type DraftConversationTarget = {
  runtime?: RuntimeKind;
  modelId?: string;
  effort?: string;
  fast?: boolean;
};

type ConversationComposerProps = ConversationIdentityProps & {
  standalone?: boolean;
  contextControl?: ReactNode;
  availableAgents?: Agent[];
  onSelectDraftAgent?: (agentId: string) => void;
  onDraftTargetChange?: (target: { runtime?: RuntimeKind; modelId?: string }) => void;
  onDraftOverrideChange?: (target: DraftConversationTarget | undefined) => void;
  draftTarget?: DraftConversationTarget;
  preferAgentPreset?: boolean;
  connected: boolean;
  submitting: boolean;
  stopping: boolean;
  draftKey: string;
  draftPatch?: ComposerDraftPatch;
  onDraftPatchApplied?: (patch: ComposerDraftPatch) => void;
  focusOnMount?: boolean;
  todoId?: string;
  groupId?: string;
  projectId?: string;
  onSend: (input: ComposerSendInput) => Promise<boolean | { ok: boolean; queue?: ConversationQueue; error?: string }>;
  onStop: (session: Session) => void;
  inputRef?: Ref<ConversationPromptHandle>;
  canSubmit?: boolean;
  submitBlock?: string;
  workspaceIsGit?: boolean;
  workspaceName?: string;
  workspaceDefaultBranch?: string | null;
  defaultCheckoutMode?: SessionCheckoutMode;
  defaultBaseBranch?: string | null;
  checkoutChoice?: DraftCheckoutChoice;
  onCheckoutChoiceChange?: (choice: DraftCheckoutChoice) => void;
  reviewWorkspaceId?: string;
  onUseTemporary?: () => void;
  onOpenChanges?: () => void;
  bannerSlot?: ReactNode;
  followup?: ActiveSessionFollowup;
  followupAt?: string;
};

type PalettePanel = "commands" | "context" | "review" | "branches" | "status"
  | "mentions" | "prs" | "skills" | "nativeOptions" | "nativeValues" | "permissions" | "reviewer";

export function ConversationComposer(props: ConversationComposerProps) {
  return <SessionComposer key={props.draftKey} {...props} />;
}

function SessionComposer(props: ConversationComposerProps) {
  const { session: rawSession, draftAgent, onSelectDraftAgent, onDraftTargetChange, onDraftOverrideChange, draftTarget, events, connected, submitting, stopping: stopRequested, draftKey, draftPatch, onDraftPatchApplied, todoId, groupId, projectId,
    onSend, onStop, inputRef, canSubmit = true, submitBlock, workspaceIsGit = false, workspaceName, workspaceDefaultBranch, defaultCheckoutMode, defaultBaseBranch, checkoutChoice, onCheckoutChoiceChange, reviewWorkspaceId, onUseTemporary, onOpenChanges, bannerSlot,
    focusOnMount = true, preferAgentPreset = false, standalone = false, contextControl } = props;
  const resolvedDefaultCheckoutMode: SessionCheckoutMode = defaultCheckoutMode ?? (standalone ? "local" : "worktree");
  const normalizedDefaultBaseBranch = defaultBaseBranch?.trim() || undefined;
  const [internalCheckout, setInternalCheckout] = useState<DraftCheckoutChoice>(() => ({
    mode: resolvedDefaultCheckoutMode,
    ...(resolvedDefaultCheckoutMode === "worktree" && normalizedDefaultBaseBranch
      ? { baseBranch: normalizedDefaultBaseBranch }
      : {}),
  }));
  useEffect(() => {
    setInternalCheckout({
      mode: resolvedDefaultCheckoutMode,
      ...(resolvedDefaultCheckoutMode === "worktree" && normalizedDefaultBaseBranch
        ? { baseBranch: normalizedDefaultBaseBranch }
        : {}),
    });
  }, [resolvedDefaultCheckoutMode, normalizedDefaultBaseBranch, reviewWorkspaceId]);
  const effectiveCheckout = checkoutChoice ?? internalCheckout;
  const updateCheckout = (next: DraftCheckoutChoice) => {
    if (onCheckoutChoiceChange) onCheckoutChoiceChange(next);
    else setInternalCheckout(next);
  };
  const { rpc, refresh, bootstrap, toast } = useApp();
  const { draft, setDraft, clearDraft, ready: draftReady, error: draftError } = useConversationDraft(draftKey);
  const stash = useConversationDraft(`${draftKey}:stash`);
  const { text } = draft;
  const onText = (value: string) => setDraft({ text: value });
  const [switchedSession, setSwitchedSession] = useState<Session>();
  const [switchingTarget, setSwitchingTarget] = useState(false);
  const session = rawSession && switchedSession && switchedSession.id === rawSession.id && switchedSession.updatedAt >= rawSession.updatedAt
    ? switchedSession
    : rawSession;
  const availableAgents = activeAgents(props.availableAgents ?? bootstrap?.agents ?? []);
  const sessionAgent = session ? sessionAgentState(session, bootstrap?.agents ?? []) : undefined;
  const effectiveAgent = session ? sessionAgent?.agent : draftAgent;
  const displayAgentName = session ? sessionAgent?.label : effectiveAgent?.name;
  const displayAgentColor = session ? sessionAgent?.color : effectiveAgent?.color;
  const sessionAgentNeedsReplacement = Boolean(session && sessionAgent?.needsReplacement);
  const {
    queue,
    request: queueRequest,
    applyQueue,
    addOptimisticEntry: addOptimisticQueueEntry,
    removeOptimisticEntry: removeOptimisticQueueEntry,
  } = useConversationQueue(session?.id, connected);
  const sessionId = session?.id;
  const optimisticMessages = useOptimisticMessages(sessionId);
  const optimisticBusy = Boolean(session) && hasUnmatchedOptimisticMessages(optimisticMessages, events);
  const runtimeBusy = canStopConversation(session) || Boolean(session?.pendingApproval);
  const displayBusy = runtimeBusy || optimisticBusy;
  const recovery = useMemo(() => session && conversationRecovery(session, events), [session, events]);
  const stopping = displayBusy && (stopRequested || recovery?.kind === "stopping");
  const { identity, metadata, modelId } = useConversationDetails({ session, draftAgent: effectiveAgent, events });
  const [selectedBlockingQuestionId, setSelectedBlockingQuestionId] = useState<string>();
  const [selectedAsyncQuestionId, setSelectedAsyncQuestionId] = useState<string>();
  const [questionFocusToken, setQuestionFocusToken] = useState(0);
  const pendingQuestionFocus = useRef<"blocking" | "async">("async");
  const blockingBannerRef = useRef<HTMLFormElement>(null);
  const asyncBannerRef = useRef<HTMLFormElement>(null);
  const pendingQuestions = useMemo(
    () => actionableQuestions(events, session),
    [events, session],
  );
  const blockingQuestions = useMemo(
    () => pendingQuestions.filter(isBlockingQuestion),
    [pendingQuestions],
  );
  const asyncQuestions = useMemo(
    () => pendingQuestions.filter((event) => !isBlockingQuestion(event)),
    [pendingQuestions],
  );
  const hasBlockingQuestion = blockingQuestions.length > 0;
  const blockingRpcQuestion = useMemo(
    () => blockingQuestions.some((event) => getQuestionDelivery(event) === "rpc"),
    [blockingQuestions],
  );
  const mixedQuestions = hasBlockingQuestion && asyncQuestions.length > 0;
  const selectedBlockingQuestion = useMemo(() => {
    const selected = selectedBlockingQuestionId
      ? blockingQuestions.find((event) => getQuestionRequestId(event) === selectedBlockingQuestionId)
      : undefined;
    return selected ?? blockingQuestions[0];
  }, [blockingQuestions, selectedBlockingQuestionId]);
  const selectedAsyncQuestion = useMemo(() => {
    const selected = selectedAsyncQuestionId
      ? asyncQuestions.find((event) => getQuestionRequestId(event) === selectedAsyncQuestionId)
      : undefined;
    return selected ?? asyncQuestions[0];
  }, [asyncQuestions, selectedAsyncQuestionId]);
  const textOnlyQuestion = pendingQuestions.some(isTextOnlyQuestion);
  const liveQuestionAttention = useRef<{ sessionId: string | undefined; questions: Map<string, boolean> }>({
    sessionId: undefined,
    questions: new Map(),
  });
  liveQuestionAttention.current = {
    sessionId,
    questions: new Map(pendingQuestions.flatMap((event) => {
      const id = getQuestionRequestId(event);
      return id ? [[id, isBlockingQuestion(event)] as const] : [];
    })),
  };
  useEffect(() => subscribeQuestionFocus((detail) => {
    const live = liveQuestionAttention.current;
    if (!live.sessionId || detail.sessionId !== live.sessionId) return;
    const blocking = live.questions.get(detail.requestId);
    if (blocking === undefined) return;
    pendingQuestionFocus.current = blocking ? "blocking" : "async";
    if (blocking) setSelectedBlockingQuestionId(detail.requestId);
    else setSelectedAsyncQuestionId(detail.requestId);
    setQuestionFocusToken((value) => value + 1);
  }), []);
  useEffect(() => {
    if (!questionFocusToken) return;
    const form = pendingQuestionFocus.current === "blocking"
      ? blockingBannerRef.current : asyncBannerRef.current;
    if (!form) return;
    form.scrollIntoView({ block: "nearest" });
    form.focus({ preventScroll: true });
  }, [questionFocusToken]);
  useEffect(() => {
    if (selectedBlockingQuestionId
      && !blockingQuestions.some((event) => getQuestionRequestId(event) === selectedBlockingQuestionId)) {
      setSelectedBlockingQuestionId(undefined);
    }
  }, [blockingQuestions, selectedBlockingQuestionId]);
  useEffect(() => {
    if (selectedAsyncQuestionId
      && !asyncQuestions.some((event) => getQuestionRequestId(event) === selectedAsyncQuestionId)) {
      setSelectedAsyncQuestionId(undefined);
    }
  }, [asyncQuestions, selectedAsyncQuestionId]);
  useEffect(() => {
    setSelectedBlockingQuestionId(undefined);
    setSelectedAsyncQuestionId(undefined);
  }, [sessionId]);
  const undeliveredAnswers = useMemo(
    () => readUndeliveredQuestionAnswers(events, session?.id),
    [events, session?.id],
  );
  const hasUndeliveredAnswers = undeliveredAnswers.length > 0;
  const allowedWorkspaceId = session?.workspaceId ?? reviewWorkspaceId;
  const accountId = (session ?? effectiveAgent)?.codexAccountId;
  const account = bootstrap?.codexAccounts?.find((entry) => entry.id === accountId);
  const scopedRuntimes = useMemo(() => runtimesForAccount(
    bootstrap?.runtimes ?? [], bootstrap?.codexAccounts, accountId,
  ), [bootstrap?.runtimes, bootstrap?.codexAccounts, accountId]);
  const agentKey = accountId ? `${effectiveAgent?.id}:${accountId}` : effectiveAgent?.id;
  const targetDraftKey = standalone
    ? JSON.stringify([draftKey, agentKey, allowedWorkspaceId])
    : `${draftKey}:${agentKey ?? ""}`;
  type DraftTargetOverride = {
    key: string;
    runtime: RuntimeKind;
    modelId: string;
    effort?: string;
    fast?: boolean;
  };
  const [draftOverride, setDraftOverride] = useState<DraftTargetOverride | undefined>(() =>
    !session && draftTarget?.runtime && draftTarget.modelId
      ? {
          key: targetDraftKey,
          runtime: draftTarget.runtime,
          modelId: draftTarget.modelId,
          effort: draftTarget.effort,
          fast: draftTarget.fast,
        }
      : undefined,
  );
  const [workspaceDefaultVersion, setWorkspaceDefaultVersion] = useState(0);
  const workspaceTargetDefaultKey = allowedWorkspaceId && effectiveAgent?.id
    ? `agenta.workspace.targetDefault:${agentKey}:${allowedWorkspaceId}`
    : undefined;
  const rememberedTargetDefault = useMemo(() => {
    if (session || preferAgentPreset || !workspaceTargetDefaultKey) return undefined;
    return readChoicePreferences<{ runtime: RuntimeKind; modelId: string; effort?: string }>(workspaceTargetDefaultKey);
  }, [session, preferAgentPreset, workspaceTargetDefaultKey, workspaceDefaultVersion]);
  const activeDraftTarget = !session
    ? (draftOverride?.key === targetDraftKey
        ? draftOverride
        : rememberedTargetDefault
          ? { key: targetDraftKey, ...rememberedTargetDefault }
          : undefined)
    : undefined;
  const effectiveRuntime = session
    ? session.runtime
    : activeDraftTarget?.runtime ?? draftAgent?.runtime;
  const capabilities = useMemo(
    () => runtimeCapabilities(effectiveRuntime, bootstrap?.runtimes, bootstrap?.codexAccounts, accountId),
    [effectiveRuntime, bootstrap?.runtimes, bootstrap?.codexAccounts, accountId],
  );
  const nativeTurnOptions = usesNativeTurnOptions(capabilities);
  const acp = usesAcpConfigOptions(capabilities);
  const dshPreset = usesDshPermissionPreset(capabilities);
  const sendFailure = useSendFailure(draftKey);
  const { latestFailure, deliveredSeq } = useMemo(() => latestSendOutcome(events), [events]);
  const localFailure = sendFailure.localFailure && sendFailure.localFailure.afterSeq >= deliveredSeq
    ? sendFailure.localFailure : undefined;
  const persistedFailure = latestFailure && latestFailure.seq > sendFailure.clearedThrough &&
    latestFailure.seq > (localFailure?.afterSeq ?? 0) ? latestFailure : undefined;
  const currentFailure = persistedFailure ?? localFailure;
  const deferredDraft = sendFailure.deferredDrafts[0];
  const failureRuntime = (persistedFailure ? undefined : localFailure?.runtime) ?? effectiveRuntime;
  const authRequired = persistedFailure?.authenticationRequired ?? isAuthenticationRequired(currentFailure?.detail);
  const failureMessage = currentFailure && (authRequired
    ? (failureRuntime ? t("请登录 {0} 后重试。", runtimeLabel[failureRuntime]) : t("请登录运行时后重试。"))
    : (persistedFailure ? undefined : localFailure?.summary) ?? t("消息发送失败，请重试。"));
  const rawFailureDetail = currentFailure?.detail?.trim();
  const failureDetail = rawFailureDetail && ![
    "Antigravity 需要登录。",
    "Antigravity 需要登录，消息尚未发送。",
  ].includes(rawFailureDetail) ? t(rawFailureDetail) : undefined;
  const nativeCatalogModels = scopedRuntimes.find((entry) => entry.kind === effectiveRuntime)?.models ?? [];
  const codexSetup = useCodexComposer(session, effectiveAgent, nativeCatalogModels, reviewWorkspaceId, preferAgentPreset, {
    standalone, discover: nativeTurnOptions && connected && session?.status !== "starting" && (!session || events !== undefined), groupId,
    todoId,
    runtime: effectiveRuntime,
    reported: session?.status === "interrupted" || session?.status === "failed" ? undefined : metadata.permissionPresets,
    reportedChoices: session?.status === "interrupted" || session?.status === "failed" ? undefined : metadata.permissionChoices,
    reportedModes: metadata.permissionModes,
    capabilities,
  });
  const acpSetup = useAcpConversation(session, effectiveAgent, events, reviewWorkspaceId, todoId, groupId, connected, preferAgentPreset, effectiveRuntime, hasBlockingQuestion);
  const { options: settings } = codexSetup;
  // The per-session override lives outside the session snapshot, so ask the
  // daemon once per session instead of trusting a stale value.
  const [approvalReviewer, setApprovalReviewer] = useState<ApprovalReviewer | undefined>(undefined);
  useEffect(() => {
    setApprovalReviewer(undefined);
    if (!sessionId || !nativeTurnOptions) return;
    let cancelled = false;
    void rpc<ApprovalReviewer>("session.getApprovalReviewer", { sessionId })
      .then((value) => {
        if (!cancelled) setApprovalReviewer(value);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [sessionId, nativeTurnOptions, session?.agentId]);
  const liveAcpChoices = acp
    ? (session ? metadata.modelChoices : acpSetup.catalog?.modelChoices)
    : undefined;
  const liveAcpModelId = acp
    ? (session ? metadata.modelChoiceId : acpSetup.catalog?.modelChoiceId)
    : undefined;
  const liveAcpEffort = liveAcpModelId
    ? acpSetup.nativeOptions.find((option) => option.category === "thought_level")
    : undefined;
  const hasLiveAcpOptions = Boolean(
    liveAcpModelId && acpSetup.nativeOptions.some((option) => option.category === "model" || option.category === "thought_level"),
  );
  const unifiedModels = useMemo(
    () => resolveRuntimeModels(scopedRuntimes, effectiveRuntime, liveAcpChoices, hasLiveAcpOptions && liveAcpModelId ? {
      modelId: liveAcpModelId,
      efforts: liveAcpEffort?.choices.map((choice) => choice.value) ?? [],
      currentValue: liveAcpEffort?.currentValue,
    } : undefined),
    [scopedRuntimes, effectiveRuntime, liveAcpChoices, hasLiveAcpOptions, liveAcpModelId, liveAcpEffort],
  );
  const fallbackRuntimeModel = useMemo(
    () => unifiedModels.find((entry) => entry.runtime === effectiveRuntime && entry.isDefault)
      ?? unifiedModels.find((entry) => entry.runtime === effectiveRuntime),
    [unifiedModels, effectiveRuntime],
  );
  const activeModelId = session
    ? (nativeTurnOptions ? (settings.model ?? session.model) : session.model)
    : (activeDraftTarget?.modelId
        ?? (nativeTurnOptions ? settings.model : undefined)
        ?? (acp ? acpSetup.model : undefined)
        ?? (draftAgent?.runtime === effectiveRuntime ? draftAgent?.model : fallbackRuntimeModel?.id)
        ?? fallbackRuntimeModel?.id);
  const activeModelEntry = unifiedModels.find(
    (entry) => entry.runtime === effectiveRuntime && entry.id === activeModelId,
  ) ?? unifiedModels.find((entry) => {
    if (entry.runtime !== effectiveRuntime || !activeModelId) return false;
    const decoded = decodeModelIdentity(effectiveRuntime, activeModelId);
    const candidate = decodeModelIdentity(effectiveRuntime, entry.id);
    return candidate.model === decoded.model;
  });
  useEffect(() => {
    if (!session) onDraftTargetChange?.({ runtime: effectiveRuntime, modelId: activeModelId });
  }, [session, effectiveRuntime, activeModelId, onDraftTargetChange]);
  const selectedModel = activeModelEntry;
  const currentAcpEffort = liveAcpModelId === activeModelId ? normalizeEffort(liveAcpEffort?.currentValue) : undefined;
  const rememberedAcpEffort = liveAcpModelId === activeModelId
    ? acpSetup.choices.find((choice) => choice.configId === liveAcpEffort?.id)?.value : undefined;
  const rawPreferredEffort = session
    ? (nativeTurnOptions
        ? normalizeEffort(settings.reasoningEffort) ?? normalizeEffort(session.reasoningEffort) ?? normalizeEffort(metadata.effort) ?? session.effort
        : hasLiveAcpOptions && liveAcpModelId === activeModelId
          ? currentAcpEffort
          : currentAcpEffort ?? normalizeEffort(session.reasoningEffort) ?? normalizeEffort(metadata.effort) ?? session.effort)
    : (activeDraftTarget
        ? activeDraftTarget.effort
        : (nativeTurnOptions ? normalizeEffort(settings.reasoningEffort) : rememberedAcpEffort) ?? configuredEffort(draftAgent));
  const selectedEffort = activeModelEntry
    ? (activeModelEntry.efforts.length === 0
        ? undefined
        : (rawPreferredEffort && activeModelEntry.efforts.includes(rawPreferredEffort)
            ? rawPreferredEffort
            : pickEffortForModel(activeModelEntry, rawPreferredEffort)))
    : normalizeEffort(rawPreferredEffort);
  const supportsFast = nativeTurnOptions && selectedModel?.codexFast === true;
  const selectedFast = supportsFast
    ? (activeDraftTarget?.fast !== undefined
        ? activeDraftTarget.fast
        : settings.fast ?? (metadata.serviceTier === "priority" || metadata.serviceTier === "fast"))
    : false;
  useEffect(() => {
    if (session) return;
    onDraftOverrideChange?.(draftOverride?.key === targetDraftKey ? {
      runtime: draftOverride.runtime,
      modelId: draftOverride.modelId,
      effort: draftOverride.effort,
      fast: draftOverride.fast,
    } : undefined);
  }, [draftOverride, onDraftOverrideChange, session, targetDraftKey]);
  const images = session?.runtime === effectiveRuntime
    ? (metadata.images ?? capabilities.images)
    : capabilities.images;
  const [acpActive, setAcpActive] = useState<boolean>();
  const [fileReferenceOpen, setFileReferenceOpen] = useState(false);
  const [codexCatalog, setCodexCatalog] = useState<ComposerCommand[]>();
  const [attachmentError, setAttachmentError] = useState("");
  const [cursor, setCursor] = useState(text.length);
  const [fileMatches, setFileMatches] = useState<{ queryKey: string; hits: FileSearchHit[] }>();
  const [pullRequests, setPullRequests] = useState<Array<{ number: number; title: string; url: string }>>([]);
  const [activeNativeOption, setActiveNativeOption] = useState<string>();
  const lastDraftPatch = useRef<ComposerDraftPatch | undefined>(undefined);
  const [sending, setSending] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const [draftPreviewImage, setDraftPreviewImage] = useState<File>();
  const [panel, setPanel] = useState<PalettePanel | null>(null);
  const [pickerOpen, setPickerOpen] = useState<"model" | "agent" | null>(null);
  const [parentPanel, setParentPanel] = useState<PalettePanel>();
  const [filterFromInput, setFilterFromInput] = useState(false);
  const [filter, setFilter] = useState("");
  const [branches, setBranches] = useState<string[]>();
  const [activeCommand, setActiveCommand] = useState(0);
  const [historyIndex, setHistoryIndex] = useState<number>();
  const composerShell = useRef<HTMLDivElement>(null);
  const composerBox = useRef<HTMLDivElement>(null);
  const textarea = useRef<ConversationPromptHandle>(null);
  const skillSelection = useRef<{ text: string; cursor: number } | null>(null);
  useLayoutEffect(() => {
    const pending = skillSelection.current;
    if (!pending) return;
    skillSelection.current = null;
    if (pending.text === text) textarea.current?.setSelectionRange(pending.cursor, pending.cursor);
  }, [text, panel]);
  const promptElement = () => textarea.current?.getElement() ?? null;
  const modelTrigger = useRef<HTMLButtonElement>(null);
  const popoverAnchor = useRef<HTMLElement>(null);
  const paletteSearch = useRef<HTMLInputElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const mounted = useRef(false);
  const sendingNow = useRef(false);
  const wasStopping = useRef(stopping);
  const stopClickGuardUntil = useRef(0);
  const composing = useRef(false);
  const permissionSwitchLock = useRef<{ sessionId: string | undefined; token: number } | undefined>(undefined);
  const permissionSwitchSeq = useRef(0);
  const liveSessionIdRef = useRef(sessionId);
  liveSessionIdRef.current = sessionId;
  const commandsId = useId();
  const inputHintId = useId();
  const attachmentHelpId = useId();
  useLayoutEffect(() => {
    // A second click after Stop lands must not activate Resume in the same slot.
    if (wasStopping.current && !stopping) stopClickGuardUntil.current = performance.now() + 500;
    wasStopping.current = stopping;
  }, [stopping]);
  const trigger = inlineComposerTrigger(text.slice(0, cursor));
  const triggerPanel = trigger && (trigger[1] === "@" ? "mentions" : trigger[1] === "#" ? "prs" : "skills");
  const query = !filterFromInput ? filter
    : panel === "commands" ? commandPrefix.exec(text)?.[1] ?? "" : trigger?.[2] ?? "";
  const needle = query.toLowerCase();
  const searchablePanel = panel === "branches" || (!filterFromInput &&
    (panel === "commands" || panel === "mentions" || panel === "prs" || panel === "skills"));
  const fileQueryKey = panel === "mentions" && connected && (sessionId || allowedWorkspaceId)
    ? JSON.stringify([sessionId, allowedWorkspaceId, needle]) : undefined;
  const mentionFiles = fileMatches && fileMatches.queryKey === fileQueryKey ? fileMatches.hits : [];
  const mentionFilesLoading = Boolean(fileQueryKey && fileMatches?.queryKey !== fileQueryKey);
  const pending = { files: draft.files, error: attachmentError };

  useImperativeHandle(inputRef, () => ({
    focus: (options?: FocusOptions) => textarea.current?.focus(options),
    setSelectionRange: (start: number, end: number) => textarea.current?.setSelectionRange(start, end),
    getElement: () => textarea.current?.getElement() ?? null,
  }), []);
  useEffect(() => {
    // Draft hydration can finish after the user has already moved to search.
    if (document.activeElement?.matches('input[type="search"], .conversation-search-dialog input')) return;
    if (draftReady && focusOnMount && !composerShell.current?.contains(document.activeElement)) {
      textarea.current?.focus();
    }
  }, [draftReady, focusOnMount]);

  useEffect(() => {
    if (!draftPatch || !draftReady || !stash.ready || lastDraftPatch.current === draftPatch) return;
    if (!draftPatch.reference && hasConversationDraft(draft) && hasConversationDraft(stash.draft)) return;
    lastDraftPatch.current = draftPatch;
    if (draftPatch.reference) addReference(draftPatch.reference);
    else {
      if (hasConversationDraft(draft) && !hasConversationDraft(stash.draft)) stash.setDraft(draft);
      setDraft({ text: draftPatch.text ?? "", files: draftPatch.files ?? [], context: [] });
    }
    onDraftPatchApplied?.(draftPatch);
    requestAnimationFrame(() => textarea.current?.focus());
  }, [draftPatch, draftReady, draft, stash.ready, stash.draft, onDraftPatchApplied, setDraft]);

  const allowedPaths = bootstrap?.groups.find((group) =>
    group.id === (session?.groupId ?? groupId ?? bootstrap.settings.defaultGroupId))?.allowedWorkspaceIds;
  const contextSessions = (bootstrap?.sessions ?? []).filter((candidate) =>
    candidate.id !== session?.id && candidate.status !== "archived");

  const skillCatalog = useConversationSkills({
    session, agent: effectiveAgent, runtime: standalone ? effectiveRuntime : undefined,
    todoId, groupId, workspaceId: allowedWorkspaceId,
    enabled: connected && (panel === "skills" || panel === "commands" || text.includes("$") || text.includes("SKILL.md")),
  });
  useLayoutEffect(() => {
    if (panel === "skills" && filterFromInput && triggerPanel !== "skills") setPanel(null);
  }, [panel, filterFromInput, triggerPanel]);

  useEffect(() => {
    if (panel !== "prs" || !allowedWorkspaceId || !connected) return;
    let active = true;
    void rpc<typeof pullRequests>("workspace.conversationPullRequests", { workspaceId: allowedWorkspaceId })
      .then((value) => { if (active) setPullRequests(value); }).catch(() => {});
    return () => { active = false; };
  }, [panel, allowedWorkspaceId, connected, rpc]);
  useEffect(() => {
    if (!fileQueryKey) {
      setFileMatches(undefined);
      return;
    }
    let active = true;
    const timer = window.setTimeout(() => {
      void rpc<FileSearchHit[]>("conversation.searchFiles", {
        sessionId: sessionId ?? null,
        workspaceId: allowedWorkspaceId ?? null,
        query: needle,
        limit: 30,
      }).then((hits) => {
        if (active) setFileMatches({ queryKey: fileQueryKey, hits: Array.isArray(hits) ? hits : [] });
      }).catch(() => {
        if (active) setFileMatches({ queryKey: fileQueryKey, hits: [] });
      });
    }, needle ? 80 : 0);
    return () => { active = false; window.clearTimeout(timer); };
  }, [fileQueryKey, needle, sessionId, allowedWorkspaceId, rpc]);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useLayoutEffect(() => {
    paletteSearch.current?.focus({ preventScroll: true });
  }, [panel, searchablePanel]);
  useEffect(() => {
    if (!nativeTurnOptions || metadata.commands || !connected) return;
    let current = true;
    void rpc<ComposerCommand[]>("runtime.codexCommands").then((commands) => {
      if (current) setCodexCatalog(commands);
    }).catch(() => {});
    return () => { current = false; };
  }, [nativeTurnOptions, connected, metadata.commands, rpc]);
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

  const draftAcpCommands = !standalone || acp ? acpSetup.catalog?.commands : undefined;
  const nativeCommands = metadata.commands ?? (nativeTurnOptions ? codexCatalog : draftAcpCommands) ?? noCommands;
  const editingLocked = submitting || switchingTarget || codexSetup.saving || acpSetup.pending ||
    blockingRpcQuestion || Boolean(session?.assignment?.cancelledAt);
  const busy = editingLocked || sending;
  const canChooseModel = unifiedModels.length > 0;
  const canReferenceFile = Boolean(session?.worktreePath && window.agenta?.listSessionFiles);
  const providerName = effectiveRuntime ? runtimeLabel[effectiveRuntime] : undefined;
  const providerCommandsPending = acp && metadata.commands === undefined
    && !acpSetup.catalog?.commands;
  const offline = connected ? undefined : t("连接恢复后可用");
  const waitForTurn = session?.pendingApproval ? t("处理审批后可用")
    : runtimeBusy ? t("当前回合结束后可用") : undefined;
  const acpUnavailable = acp && session && acpActive !== true
    ? t(acpActive === undefined ? "正在检查运行时…" : "继续对话后可用")
    : undefined;
  const modelDisabled = offline ?? (acp ? waitForTurn ?? acpUnavailable : undefined);
  const activeModelName = activeModelEntry?.name
    ?? (activeModelId ? formatModelTitle(effectiveRuntime, activeModelId, identity.model, identity.provider).title : identity.model);
  const activeProviderLabel = activeModelEntry?.provider ? modelProviderLabel(activeModelEntry.provider) : modelProviderLabel(identity.provider);
  const effortName = selectedEffort ? reasoningName(selectedEffort) : undefined;
  const codexPermissionChoices = nativeTurnOptions ? codexSetup.permissionChoices ?? [] : [];
  const checkingCodexPermissions = nativeTurnOptions && connected && Boolean(session?.agentId ?? effectiveAgent?.id)
    && codexSetup.permissionChoices === undefined;
  const pendingPermissionPreset = checkingCodexPermissions ? settings.permissionPreset : undefined;
  const hasCodexNativePermissions = nativeTurnOptions && codexPermissionChoices.length > 0;
  const legacyPermissions = !nativeTurnOptions || standalone || hasCodexNativePermissions || checkingCodexPermissions
    ? []
    : metadata.permissionModes ?? [];
  const activePermissionMode = settings.permissionMode ?? metadata.permissionMode ?? legacyPermissions[0] ?? "";
  const permissionName = (mode: string) => mode
    ? t(mode === "on-request" ? "按需审批" : mode === "never" ? "不弹审批" : mode)
    : "";
  const savedNativePreset = hasCodexNativePermissions && settings.permissionPreset
    && codexPermissionChoices.some((choice) => choice.value === settings.permissionPreset && !choice.disabled)
    ? settings.permissionPreset : undefined;
  const agentDefaultPreset = !session && nativeTurnOptions ? codexSetup.defaultPermissionPreset : undefined;
  const codexPermissionLabel = (value: string | undefined) => {
    if (!value) return undefined;
    const choice = codexPermissionChoices.find((entry) => entry.value === value);
    if (choice) return nativeModeLabel(choice);
    if (isCodexPermissionPreset(value)) return t(codexPermissionLabels[value]);
    return nativeModeLabel({ value });
  };
  const showPermissions = hasCodexNativePermissions || legacyPermissions.length > 1;
  const activeTurnPermission = useMemo(
    () => activeTurnPermissionPreset(session, events, capabilities),
    [events, session?.id, session?.runtime, session?.turnId, capabilities],
  );
  const turnInProgress = Boolean(session && (session.status === "running" || session.status === "waiting_approval"));
  const blockingPermissionInteraction = hasBlockingQuestion
    || Boolean(session?.pendingApproval && session.pendingApproval.kind !== "command" && session.pendingApproval.kind !== "file_change");
  const permissionBlocked = nativeTurnOptions && turnInProgress && blockingPermissionInteraction;
  const canAutoRestart = Boolean(
    nativeTurnOptions && hasCodexNativePermissions && session && turnInProgress && !stopping && !permissionBlocked
    && session.nativeSessionId?.trim() && session.turnId,
  );
  const knownPermissionLabel = hasCodexNativePermissions
    ? savedNativePreset ? codexPermissionLabel(savedNativePreset)
      : pendingPermissionPreset ? codexPermissionLabel(pendingPermissionPreset)
        : agentDefaultPreset ? codexPermissionLabel(agentDefaultPreset)
          : activePermissionMode ? permissionName(activePermissionMode) : undefined
    : pendingPermissionPreset ? codexPermissionLabel(pendingPermissionPreset)
      : activePermissionMode ? permissionName(activePermissionMode) : undefined;
  const basePermissionLabel = knownPermissionLabel
    ?? (checkingCodexPermissions ? t("正在获取权限…") : session ? t("未记录") : t("运行时默认"));
  const sessionInjectedMemories = useMemo(() => findSessionMemoryContext(events), [events]);
  const resolvedDraftProjectId = projectId
    ?? (todoId ? bootstrap?.todos.find((todo) => todo.id === todoId)?.projectId ?? undefined : undefined);
  const draftInjectedMemories = useMemo(
    () => (session
      ? undefined
      : selectSessionInjectedMemories(bootstrap?.memories ?? [], {
          todoId,
          projectId: resolvedDraftProjectId,
          agent: effectiveAgent,
        })),
    [bootstrap?.memories, effectiveAgent, resolvedDraftProjectId, session, todoId],
  );
  const activeMemoryInfo = session ? sessionInjectedMemories : draftInjectedMemories;
  const number = new Intl.NumberFormat();
  const context = metadata.contextUsage;
  const usedTokens = typeof context?.usedTokens === "number" ? context.usedTokens : undefined;
  const windowTokens = typeof context?.contextWindowTokens === "number" && context.contextWindowTokens > 0
    ? context.contextWindowTokens : undefined;
  const contextPct = usedTokens !== undefined && windowTokens !== undefined
    ? Math.min(100, Math.max(0, Math.round((usedTokens / windowTokens) * 100)))
    : undefined;
  const contextTone = contextPct === undefined ? "idle"
    : contextPct >= 90 ? "danger" : contextPct >= 75 ? "warn" : "normal";
  const contextText = usedTokens !== undefined ? (windowTokens
    ? `${number.format(usedTokens)} / ${number.format(windowTokens)}`
    : number.format(usedTokens)) : undefined;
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
  const { runningSendBehavior, composerSendKey, shortcuts } = usePreferences();
  const sendKeys = composerShortcuts[composerSendKey];
  const rawSteerTurnId = useMemo(
    () => steerableTurnId(session, events, stopping, capabilities),
    [session, events, stopping, capabilities],
  );
  const steerTurnId = hasBlockingQuestion ? undefined : rawSteerTurnId;
  const canSteerNative = Boolean(steerTurnId && capabilities.midTurnSteer);
  const canSteerAcp = Boolean(steerTurnId && acp);
  const asyncAnswerQueues = Boolean(session
    && (canStopConversation(session) || session.pendingApproval) && !canSteerNative);
  const liveSendState = useRef({ steerTurnId, runtimeBusy, queue, status: session?.status, stopping });
  useLayoutEffect(() => {
    liveSendState.current = { steerTurnId, runtimeBusy, queue, status: session?.status, stopping };
  }, [steerTurnId, runtimeBusy, queue, session?.status, stopping]);
  const reviewAllowed = metadata.reviewRootVerified ?? workspaceIsGit;
  const mentionOptions: ComposerPaletteItem[] = [
    ...mentionFiles.map((file) => ({
      id: `file:${file.path}`,
      title: file.name,
      description: file.dir || file.path,
      tooltip: file.path,
      section: t("文件"),
      icon: "attachment" as const,
    })),
    ...contextSessions.slice(0, 50).map((entry) => ({
      id: `thread:${entry.id}`,
      title: entry.title,
      description: t("对话"),
      section: t("对话"),
      icon: "chat" as const,
    })),
    ...(bootstrap?.workspaces ?? []).filter((workspace) => !allowedPaths?.length || allowedPaths.includes(workspace.id))
      .map((workspace) => ({
        id: `project:${workspace.id}`,
        title: workspace.name,
        description: workspace.path,
        section: t("工作区"),
        icon: "attachment" as const,
      })),
  ];
  const skillSeen = useMemo(() => {
    const map = new Map(skillCatalog.skills.map((skill) => [skill.name, skill.description ?? undefined]));
    for (const command of nativeCommands) {
      if (command.name.startsWith("$")) map.set(command.name.slice(1), command.description);
    }
    return map;
  }, [skillCatalog.skills, nativeCommands]);
  const skillNames = useMemo(() => [...skillSeen.keys()], [skillSeen]);
  const { links: skillLinks, dialog: skillDialog } = useSkillInspector(skillCatalog, skillSeen, useConversationWorkspace().openFile);
  const skillItems = useMemo<ComposerPaletteItem[]>(() => [...skillSeen].map(([name, description]) => ({
    id: name, title: `$${name}`, description, icon: "skill",
  })), [skillSeen]);
  const nativeOptions = acpSetup.nativeOptions.filter(
    (option) => option.category !== "model" && option.category !== "thought_level" && option.choices.length > 0,
  );
  const chosenOption = nativeOptions.find((option) => option.id === activeNativeOption);
  const acpMode = nativeOptions.find((option) => option.category === "mode");
  const acpModeDisabled = acp ? offline : modelDisabled;
  const selectOptionValue = (configId: string, currentValue: string | undefined) =>
    acpSetup.choices.find((choice) => choice.configId === configId)?.value ?? currentValue ?? "";
  const acpModeTitle = acpMode ? modeSelectorTitle(acpMode.choices) : "";
  const selectedAcpModeValue = acpMode ? selectOptionValue(acpMode.id, acpMode.currentValue) : "";
  const selectedAcpModeChoice = acpMode
    ? acpMode.choices.find((choice) => choice.value === selectedAcpModeValue)
    : undefined;
  const selectedAcpModeLabel = selectedAcpModeChoice
    ? nativeModeLabel(selectedAcpModeChoice)
    : acpMode?.locked && !selectedAcpModeValue ? t("权限未记录") : acpModeTitle;
  const nativeChoiceLabel = (option: { category: string }, choice: NativeModeChoice) =>
    option.category === "mode" ? nativeModeLabel(choice) : t(choice.name?.trim() || choice.value);
  const nativeChoiceDescription = (option: { category: string }, choice: NativeModeChoice) =>
    option.category === "mode"
      ? nativeModeDescription(choice, { existingSession: Boolean(session) })
      : choice.description ? t(choice.description) : undefined;
  const hasAcpModePermission = Boolean(!nativeTurnOptions && acpMode
    && (acpMode.locked || acpMode.choices.length > 0));
  const acpPermissionMode = hasAcpModePermission ? acpMode : undefined;
  const permissionTitle = modeSelectorTitle(
    nativeTurnOptions ? codexPermissionChoices : acpPermissionMode?.choices ?? [],
  );
  const acpOptionDefaultScope = (option: Pick<NativeOption, "id" | "locked">): PermissionSwitchScope =>
    option.locked || (dshPreset && option.id === DSH_LAUNCH_PERMISSION) ? "launch_only" : "hot";
  const acpChoiceScope = (option: Pick<NativeOption, "id" | "locked">, choice: NativeModeChoice): PermissionSwitchScope =>
    permissionSwitchScope(
      choice,
      choice.value === NATIVE_FULL_ACCESS ? "reconnect_idle" : acpOptionDefaultScope(option),
    );
  const acpChoiceLaunchOnlyBlocked = (option: Pick<NativeOption, "id" | "locked" | "currentValue">, choice: NativeModeChoice): boolean => {
    if (!session) return false;
    if (acpChoiceScope(option, choice) !== "launch_only") return false;
    return choice.value !== selectOptionValue(option.id, option.currentValue);
  };
  const acpOptionReconnectBlocked = (option: NativeOption, choiceValue: string): boolean => {
    if (!session || !acpSetup.reconnectBlockedReason) return false;
    const active = selectOptionValue(option.id, option.currentValue);
    if (choiceValue === active) return false;
    const target = option.choices.find((choice) => choice.value === choiceValue) ?? { value: choiceValue };
    const current = option.choices.find((choice) => choice.value === active) ?? { value: active };
    return acpChoiceScope(option, target) === "reconnect_idle"
      || acpChoiceScope(option, current) === "reconnect_idle";
  };
  const acpPermissionLocked = Boolean(acpPermissionMode && (
    acpPermissionMode.locked
    || (session && acpPermissionMode.choices.length > 0
      && acpPermissionMode.choices.every((choice) => acpChoiceScope(acpPermissionMode, choice) === "launch_only"))
  ));
  const acpPermissionLockedReason = acpPermissionMode?.lockedReason
    ?? (dshPreset && acpPermissionMode?.id === DSH_LAUNCH_PERMISSION
      ? dshLaunchPermissionLockedReason(Boolean(selectedAcpModeValue))
      : t("此运行时在创建会话时锁定权限（当前会话不可热切）"));
  const rawBasePermissionValue = hasCodexNativePermissions
    ? savedNativePreset ?? pendingPermissionPreset ?? agentDefaultPreset ?? ""
    : nativeTurnOptions
      ? pendingPermissionPreset ?? activePermissionMode
      : acpPermissionMode
        ? selectedAcpModeValue
        : activePermissionMode;
  // Drafts without an explicit selection follow the runtime default; existing
  // sessions without a native report stay unrecorded.
  const basePermissionValue = rawBasePermissionValue || (session ? "" : "default");
  // A running turn's actual permission wins over the saved next-turn value,
  // so a failed or interrupted switch stays truthful and can be retried.
  const activeTurnKnown = nativeTurnOptions && hasCodexNativePermissions && turnInProgress
    && activeTurnPermission.kind !== "unknown";
  const activePermissionValue = activeTurnKnown
    ? activeTurnPermission.kind === "preset" ? activeTurnPermission.preset : "default"
    : basePermissionValue;
  const acpNativeChoiceDisabledReason = (option: NativeOption, choice: NativeModeChoice) => {
    if (option.category !== "mode") return undefined;
    const active = selectOptionValue(option.id, option.currentValue);
    if (option.locked) {
      return option.lockedReason
        ?? (dshPreset ? dshLaunchPermissionLockedReason(Boolean(active)) : t("如需更改权限，请新建会话。"));
    }
    if (acpChoiceLaunchOnlyBlocked(option, choice)) {
      return t("此运行时在创建会话时锁定权限（当前会话不可热切）");
    }
    if (acpOptionReconnectBlocked(option, choice.value)) return acpSetup.reconnectBlockedReason;
    return undefined;
  };
  const permissionOptions: PermissionOptionItem[] = hasCodexNativePermissions
    ? codexPermissionChoices.map((choice) => {
        const elevated = permissionChoiceElevated(choice);
        return {
          value: choice.value,
          label: nativeModeLabel(choice),
          description: nativeModeDescription(choice, { existingSession: Boolean(session) }),
          icon: iconForPermissionMode(choice.value, elevated),
          elevated,
          disabled: choice.disabled === true,
        };
      })
    : !hasCodexNativePermissions && nativeTurnOptions && legacyPermissions.length > 1
      ? legacyPermissions.map((mode) => ({
          value: mode,
          label: permissionName(mode),
          description: t(
            mode === "never"
              ? "在现有 Agent 权限内运行，超出范围的动作仍会被拒绝。"
              : "需要授权时在对话里确认。",
          ),
          icon: iconForPermissionMode(mode),
        }))
      : acpPermissionMode
        ? acpPermissionMode.choices.map((choice) => {
            const elevated = permissionChoiceElevated(choice);
            const connectBlocked = !acpPermissionLocked && acpOptionReconnectBlocked(acpPermissionMode, choice.value);
            const launchOnlyBlocked = !acpPermissionLocked && acpChoiceLaunchOnlyBlocked(acpPermissionMode, choice);
            const disabled = Boolean(choice.disabled) || connectBlocked || launchOnlyBlocked;
            const description = [
              nativeModeDescription(choice, { existingSession: Boolean(session) }),
              launchOnlyBlocked ? t("此运行时在创建会话时锁定权限（当前会话不可热切）") : "",
              connectBlocked ? acpSetup.reconnectBlockedReason : "",
            ].filter(Boolean).join(" ");
            return {
              value: choice.value,
              label: nativeModeLabel(choice),
              description,
              icon: iconForPermissionMode(choice.value, elevated),
              elevated,
              disabled,
            };
          })
        : [];
  const effectivePermissionTitle = permissionTitle;
  const basePermissionDisplayLabel = !nativeTurnOptions && acpPermissionMode
    ? (() => {
        if (!rawBasePermissionValue) {
          return session ? (acpPermissionLocked ? t("权限未记录") : t("未记录")) : t("运行时默认");
        }
        const selectedChoice = acpPermissionMode.choices.find((choice) => choice.value === rawBasePermissionValue);
        return selectedChoice ? nativeModeLabel(selectedChoice)
          : nativeModeLabel({ value: rawBasePermissionValue });
      })()
    : basePermissionLabel;
  const effectivePermissionLabel = activeTurnKnown
    ? activeTurnPermission.kind === "preset"
      ? codexPermissionLabel(activeTurnPermission.preset) ?? nativeModeLabel({ value: activeTurnPermission.preset })
      : t("默认")
    : basePermissionDisplayLabel;
  const permissionDisabled = busy || !connected || permissionBlocked || (!nativeTurnOptions && Boolean(acpModeDisabled));
  const permissionMenuDisabled = checkingCodexPermissions || (!acpPermissionLocked && permissionDisabled);
  const permissionDisabledTitle = nativeTurnOptions
    ? offline ?? (codexSetup.saving ? t("正在切换权限…") : permissionBlocked ? t("请先处理当前审批或提问") : undefined)
    : offline ?? (acpSetup.pending ? t("正在切换权限…") : undefined);
  const acpPermissionHint = !nativeTurnOptions && acpPermissionMode
    ? (() => {
        if (acpPermissionLocked) return acpPermissionLockedReason;
        const hasReconnect = acpPermissionMode.choices.some((choice) =>
          acpChoiceScope(acpPermissionMode, choice) === "reconnect_idle");
        if (!hasReconnect) return undefined;
        if (!session) return t("新会话将直接以所选模式启动。");
        if (acpSetup.reconnectBlockedReason) return acpSetup.reconnectBlockedReason;
        return t("空闲时切换会自动重连原会话。");
      })()
    : undefined;
  const permissionHint = canAutoRestart ? t("切换权限会中断当前工具并自动继续。") : acpPermissionHint;
  const showPermissionMenu = checkingCodexPermissions || (nativeTurnOptions
    ? permissionOptions.length > 1
    : Boolean(acpPermissionMode && (permissionOptions.length > 0 || acpPermissionLocked)));

  async function handleSelectAcpOption(configId: string, value: string) {
    if (!session) return acpSetup.chooseOption(configId, value);
    if (acpPermissionMode?.id === configId && acpPermissionLocked) return false;
    if (acpSetup.nativeOptions.find((option) => option.id === configId)?.locked) return false;
    if (permissionSwitchLock.current?.sessionId === session.id) return false;
    const token = ++permissionSwitchSeq.current;
    permissionSwitchLock.current = { sessionId: session.id, token };
    try {
      if (targetFlushPromiseRef.current) {
        await targetFlushPromiseRef.current.catch(() => undefined);
        if (!mounted.current || liveSessionIdRef.current !== session.id) return false;
      }
      return await acpSetup.chooseOption(configId, value);
    } finally {
      if (permissionSwitchLock.current?.token === token) permissionSwitchLock.current = undefined;
    }
  }

  async function handleSelectUnifiedPermission(value: string) {
    if (!nativeTurnOptions && acpPermissionLocked) return false;
    const selectedOption = permissionOptions.find((option) => option.value === value);
    if (permissionDisabled || (permissionSwitchLock.current && permissionSwitchLock.current.sessionId === sessionId)
      || !selectedOption) return false;
    if (value === activePermissionValue) return true;
    if (selectedOption.disabled) return false;
    if (!nativeTurnOptions) {
      return acpPermissionMode ? handleSelectAcpOption(acpPermissionMode.id, value) : false;
    }
    const token = ++permissionSwitchSeq.current;
    permissionSwitchLock.current = { sessionId, token };
    const targetSessionId = sessionId;
    try {
      if (session && targetFlushPromiseRef.current) {
        await targetFlushPromiseRef.current.catch(() => undefined);
        if (!mounted.current || liveSessionIdRef.current !== targetSessionId) return false;
      }
      const result = await codexSetup.choosePermission(value, { restartTurn: canAutoRestart });
      if (!mounted.current || liveSessionIdRef.current !== targetSessionId || result.stale) return false;
      if (!result.ok) {
        toast(t(result.error ?? "切换权限失败，请重试。"), "error");
        return false;
      }
      return true;
    } finally {
      if (permissionSwitchLock.current?.token === token) permissionSwitchLock.current = undefined;
    }
  }
  const nativeItems: ComposerPaletteItem[] = nativeCommands
    .filter((command) => !command.name.startsWith("$"))
    .map((command) => {
      const section = providerName;
      if (nativeTurnOptions && command.name === "review") return {
        id: "review", title: t("代码审查"), command: "/review", icon: "review", submenu: true,
        section, description: t("审查未提交改动或与基准分支比较"),
        disabled: !reviewAllowed || runtimeBusy || busy || !connected,
        disabledReason: !reviewAllowed ? t("需要 Git 工作区") : offline ?? waitForTurn,
      };
      if (nativeTurnOptions && command.name === "compact") return {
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
    { id: "mentions", title: t("引用文件、对话或工作区"), icon: "chat", submenu: true },
    { id: "prs", title: t("引用 Pull Request"), icon: "review", submenu: true, disabled: !allowedWorkspaceId },
    { id: "skills", title: t("查找技能"), icon: "command", submenu: true },
  ];
  const hasStash = stash.ready && hasConversationDraft(stash.draft);
  const draftTools: ComposerPaletteItem[] = hasStash ? [{
    id: "restoreDraft", title: t("取回暂存草稿"), disabled: busy || !stash.ready,
  }] : [];
  const appActions: ComposerPaletteItem[] = [
    { id: "context", title: t("添加上下文"), icon: "attachment", submenu: true, disabled: busy },
    ...draftTools,
    ...(onUseTemporary ? [{
      id: "chat", title: t("临时对话"), command: "/chat", description: t("使用独立临时目录"),
      icon: "chat" as const, checked: !reviewWorkspaceId, disabled: busy,
    }] : []),
    ...(canChooseModel ? [{
      id: "model", title: t("模型"), command: "/model", icon: "model" as const,
      detail: [providerName, activeModelName].filter(Boolean).join(" · "), disabled: busy || !connected,
      disabledReason: offline,
    }] : []),
    ...(selectedModel?.efforts.length ? [{
      id: "reasoning", title: t("思考强度"), command: "/reasoning", icon: "reasoning" as const,
      detail: selectedEffort ? reasoningName(selectedEffort) : undefined,
      disabled: busy || !connected, disabledReason: offline,
    }] : []),
    ...(acpMode ? [{
      id: "acpMode", title: acpModeTitle, command: "/mode", icon: "plan" as const, submenu: true,
      detail: selectedAcpModeLabel,
      description: acpPermissionMode?.id === acpMode.id && acpPermissionLocked
        ? acpPermissionLockedReason
        : acpMode.locked ? acpMode.lockedReason : undefined,
      disabled: Boolean(acpModeDisabled) || busy, disabledReason: acpModeDisabled,
    }] : []),
    ...(nativeOptions.some((option) => option !== acpMode) ? [{
      id: "nativeOptions", title: t("运行时选项"), icon: "plan" as const, submenu: true,
      disabled: Boolean(modelDisabled) || busy, disabledReason: modelDisabled,
    }] : []),
    ...(showPermissions ? [{
      id: "permissions", title: permissionTitle, command: hasCodexNativePermissions ? "/permissions" : undefined, icon: "status" as const, submenu: true,
      detail: effectivePermissionLabel,
      description: permissionHint,
      disabled: permissionDisabled,
      disabledReason: permissionDisabledTitle,
    }] : []),
    ...(nativeTurnOptions && session && !hasCodexNativePermissions ? [{
      id: "reviewer", title: t("命令审批"), icon: "status" as const, submenu: true,
      detail: t(approvalReviewerLabel[approvalReviewer ?? session.defaultApprovalReviewer]),
      disabled: runtimeBusy || busy || !connected,
      disabledReason: offline ?? waitForTurn,
    }] : []),
    { id: "status", title: t("会话信息"), command: "/status", icon: "status", submenu: true },
  ];
  const codexClientCommands = ["model", "status", "permissions"];
  const rootItems: ComposerPaletteItem[] = [
    ...appActions.filter((item) => !standalone || item.id === "acpMode" || (nativeTurnOptions && codexClientCommands.includes(item.id))).map((item) => ({
      ...item, section: standalone ? providerName : "Agenta",
      command: nativeCommands.some((command) => `/${command.name}` === item.command) ? undefined : item.command,
    })),
    ...(supportsFast ? [{
      id: "fast", title: t("快速模式"), command: "/fast", icon: "fast" as const, section: providerName,
      description: t(selectedFast ? "恢复标准速度" : "下一轮使用快速服务档"),
      checked: selectedFast, disabled: busy || !connected, disabledReason: offline,
    }] : []),
    ...nativeItems,
    ...(panel === "commands" ? skillItems.map((item) => ({
      ...item, id: `skill:${item.id}`, section: t("技能"),
    })) : []),
  ];
  const panels: Record<PalettePanel, { title: string; items: ComposerPaletteItem[] }> = {
    commands: { title: t(standalone ? "命令" : "对话操作"), items: rootItems },
    context: { title: t("添加上下文"), items: contextItems },
    review: { title: t("代码审查"), items: [
      { id: "changes", title: t("审查未提交改动"), icon: "review", disabled: runtimeBusy || busy },
      { id: "compare", title: t("与基准分支比较"), icon: "review", submenu: true, disabled: runtimeBusy || busy },
    ] },
    branches: { title: t("与基准分支比较"), items: (branches ?? []).map((branch) => ({
      id: branch, title: branch, icon: "review", disabled: runtimeBusy || busy,
    })) },
    status: { title: t("会话信息"), items: [
      ...(displayAgentName ? [{ id: "agent", title: t("承担 Agent"), detail: displayAgentName, disabled: true }] : []),
      { id: "runtime", title: t("运行时"), detail: providerName, disabled: true },
      { id: "activeModel", title: t("模型"), detail: session ? (activeModelName || identity.model) : activeModelName, disabled: true },
      ...(nativeTurnOptions && session && modelId && activeModelId !== modelId ? [{
        id: "nextModel", title: t("下轮模型"), detail: activeModelName, disabled: true,
      }] : []),
      { id: "effort", title: t("思考强度"), detail: effortName, disabled: true },
      ...(effectiveAgent ? [{
        id: "skills",
        title: t("技能隔离"),
        detail: effectiveAgent.skillIsolation
          ? (() => {
              const names = skillSeen.size > 0 ? [...skillSeen.keys()] : effectiveAgent.skills;
              return names.length > 0
                ? t("已开启（{0} 项）：{1}", String(names.length), names.slice(0, 3).join("、") + (names.length > 3 ? "…" : ""))
                : t("已开启（仅系统技能）");
            })()
          : t("未开启（跟随运行时）"),
        disabled: true,
      }] : []),
      { id: "provider", title: t("模型提供方"), detail: activeProviderLabel ?? t("提供方未报告"), disabled: true },
      { id: "state", title: t("状态"), detail: session ? t(sessionStatusLabel[session.status]) : t("新对话"), disabled: true },
      ...(activeMemoryInfo && activeMemoryInfo.count > 0 ? [{
        id: "memories",
        title: t(session ? "已带入记忆" : "将自动带入记忆"),
        detail: (() => {
          const scopeText = formatMemoryScopeSummary(activeMemoryInfo.scopes, t);
          return scopeText
            ? t("{0} 条（{1}）", String(activeMemoryInfo.count), scopeText)
            : t("{0} 条", String(activeMemoryInfo.count));
        })(),
        disabled: true,
      }] : session ? [{
        id: "memories",
        title: t("已带入记忆"),
        detail: t("无"),
        disabled: true,
      }] : []),
      ...(contextText ? [{ id: "usage", title: t("上下文用量"), detail: contextText, disabled: true }] : []),
      ...limits.map((limit, index) => ({
        id: `limit:${index}`, title: limit.name ?? t("运行时用量"),
        detail: [`${limit.usedPercent}%`, limit.windowDurationMins ? t("{0} 分钟窗口", limit.windowDurationMins) : undefined,
          limit.resetsAt ? t("{0} 重置", dateTime(new Date(limit.resetsAt * 1000).toISOString())) : undefined].filter(Boolean).join(" · "),
        disabled: true,
      })),
      ...(nativeTurnOptions && session ? [{
        id: "compact",
        title: t("压缩上下文"),
        command: "/compact",
        icon: "compact" as const,
        description: t("压缩当前对话的上下文"),
        disabled: runtimeBusy || busy || !connected,
        disabledReason: offline ?? waitForTurn,
      }] : []),
    ] },
    reviewer: { title: t("命令审批"), items: (["user", "auto_review"] as const).map((value) => ({
      id: value, title: t(approvalReviewerLabel[value]), icon: "status", checked: (approvalReviewer ?? session?.defaultApprovalReviewer) === value,
      description: t(value === "auto_review" ? "Codex 自己判断，结论会记录在对话里。" : "每次需要授权时都来问你。"),
    })) },
    permissions: { title: permissionTitle, items: permissionOptions.map((option) => ({
      id: option.value, title: option.label, icon: "status", checked: activePermissionValue === option.value,
      description: option.description, disabled: permissionDisabled || option.disabled,
      disabledReason: option.disabled ? option.description : permissionDisabledTitle,
    })) },
    mentions: { title: t("引用文件、对话或工作区"), items: mentionOptions },
    prs: { title: t("引用 Pull Request"), items: pullRequests.map((pr) => ({
      id: String(pr.number), title: `#${pr.number} ${pr.title}`, description: pr.url, icon: "review",
    })) },
    skills: { title: t("查找技能"), items: skillItems },
    nativeOptions: { title: t("运行时选项"), items: nativeOptions.filter((option) => option !== acpMode).map((option) => ({
      id: option.id, title: t(option.name), description: option.description, icon: "plan", submenu: true,
      detail: (() => {
        const choice = option.choices.find((entry) => entry.value === selectOptionValue(option.id, option.currentValue));
        return choice ? nativeChoiceLabel(option, choice) : undefined;
      })(),
    })) },
    nativeValues: { title: chosenOption === acpMode ? acpModeTitle : t(chosenOption?.name ?? "运行时选项"), items: (chosenOption?.choices ?? []).map((choice) => {
      const active = chosenOption ? selectOptionValue(chosenOption.id, chosenOption.currentValue) : undefined;
      const modeOption = chosenOption?.category === "mode" ? chosenOption : undefined;
      const locked = Boolean(chosenOption?.locked)
        || Boolean(session && modeOption && modeOption.choices.length > 0
          && modeOption.choices.every((entry) => acpChoiceScope(modeOption, entry) === "launch_only"));
      const launchOnlyBlocked = Boolean(modeOption && acpChoiceLaunchOnlyBlocked(modeOption, choice));
      const reconnectBlocked = Boolean(!locked && modeOption && acpOptionReconnectBlocked(modeOption, choice.value));
      const disabled = locked || Boolean(choice.disabled) || launchOnlyBlocked || reconnectBlocked;
      const description = chosenOption ? nativeChoiceDescription(chosenOption, choice) : undefined;
      const disabledReason = locked
        ? chosenOption?.lockedReason
          ?? (dshPreset && chosenOption?.id === DSH_LAUNCH_PERMISSION
            ? dshLaunchPermissionLockedReason(Boolean(active))
            : t("此运行时在创建会话时锁定权限（当前会话不可热切）"))
        : chosenOption ? acpNativeChoiceDisabledReason(chosenOption, choice) : undefined;
      return {
        id: choice.value, title: chosenOption ? nativeChoiceLabel(chosenOption, choice) : nativeModeLabel(choice),
        description,
        disabledReason: disabled ? (disabledReason ?? description) : undefined,
        icon: "plan" as const,
        checked: Boolean(chosenOption && active === choice.value),
        disabled,
      };
    }) },
  };
  const menu = panel ? panels[panel] : null;
  const promptWidth = standalone && popoverAnchor.current === promptElement() &&
    (panel === "commands" || panel === "skills");
  const options = (menu?.items ?? []).filter((item) =>
    (panel === "mentions" && item.id.startsWith("file:")) ||
    [item.id, item.title, item.description, item.command, item.section, item.tooltip]
      .some((part) => part?.toLowerCase().includes(needle)));
  const exactCommand = standalone && panel === "commands" && filterFromInput && needle
    ? options.findIndex((item) => (item.command ?? item.title).toLowerCase() === `/${needle}`) : -1;
  if (exactCommand > 0) options.unshift(...options.splice(exactCommand, 1));
  if ((panel === "skills" || panel === "commands") && needle) {
    const rank = (item: ComposerPaletteItem) => {
      const id = (item.icon === "skill" ? item.title.slice(1) : item.command?.slice(1) ?? item.title.replace(/^\//, "")).toLowerCase();
      return id === needle ? 0 : id.startsWith(needle) ? 1 : id.includes(needle) ? 2 : 3;
    };
    options.sort((a, b) => rank(a) - rank(b));
  }
  if ((panel === "skills" || panel === "commands") && connected && skillCatalog.failed && !options.length) {
    options.push({ id: "skills:retry", title: t("重新加载技能"), description: t("技能列表加载失败"), icon: "status" });
  }
  const optionIndex = Math.min(activeCommand, options.length - 1);
  const optionId = optionIndex >= 0 ? `${commandsId}-option-${optionIndex}` : undefined;
  const inputHint = submitBlock ?? (!panel ? metadata.commands?.find((command) =>
    text.trimStart().startsWith(`/${command.name} `))?.inputHint : undefined);
  const attachmentHelp = [
    t("最多 12 个文件，每个 8 MiB，总计 20 MiB。"),
    images && t("当前运行时支持图片输入。"),
    metadata.embeddedContext ? t("文件内容可作为会话上下文提供。") : t("文件可作为引用提供。"),
  ].filter(Boolean).join(" ");
  const typed = text.trim();
  const hasDraft = Boolean(typed || pending.files.length || draft.context.length);
  const stashSummary = hasStash
    ? stash.draft.text.trim().replace(/\s+/g, " ") || [
        stash.draft.files.length ? t("{0} 个附件", stash.draft.files.length) : "",
        stash.draft.context.length ? t("{0} 项引用", stash.draft.context.length) : "",
      ].filter(Boolean).join(" · ")
    : "";
  const draftCompact = !session && nativeTurnOptions && /^\/compact(?:\s|$)/.test(typed);
  const queueNext = Boolean(session) && shouldQueueFollowup(runtimeBusy, queue, session?.status);
  const canCompose = canSubmit && !submitBlock && draftReady && connected && !busy && !stopping && !resuming &&
    !sessionAgentNeedsReplacement;
  const canSend = canCompose && hasDraft && typed !== "/" && !draftCompact;
  const showTodoStart = Boolean(todoId && !session && !hasDraft);
  const canStartTodo = showTodoStart && canCompose;
  const showStop = session && !session.assignment?.cancelledAt && displayBusy && (!hasDraft || stopping);
  // A missing native ID can be the reason delivery failed. An explicit
  // retry sends a new user message and lets the daemon recheck ownership.
  const retryAnswer = hasUndeliveredAnswers && pendingQuestions.length === 0 && (session?.status === "failed"
    || session?.status === "interrupted" || session?.status === "waiting_input");
  const showResume = !session?.assignment?.cancelledAt && !displayBusy && !hasDraft && !session?.pendingApproval &&
    !sessionAgentNeedsReplacement &&
    (retryAnswer || (Boolean(session?.nativeSessionId?.trim()) && (session?.status === "interrupted"
      || (session?.status === "failed" && capabilities.resumeFromFailed))));
  const resumeLabel = t(resuming ? "正在恢复原会话…"
    : hasUndeliveredAnswers ? "带未送达答复继续"
    : recovery?.kind === "scheduled" ? "立即继续" : "继续原会话");
  const commandItem = rootItems.find((item) => item.command === typed ||
    (item.id.startsWith("provider:") && item.title === typed));
  const runCommand = commandItem && !(commandItem.disabled && (runtimeBusy || queue?.sendingId) &&
    (commandItem.id.startsWith("provider:") || commandItem.id === "compact" || commandItem.id === "review"));
  const providerCommand = /^\/([^/\s]+)(?:\s|$)/.exec(typed)?.[1];
  const turnCommand = providerCommand === "compact" || providerCommand === "review"
    || nativeCommands.some((command) => command.name === providerCommand);
  const canChooseSendAction = Boolean(steerTurnId) && !turnCommand && !runCommand;
  const primarySendAction: ComposerSendAction = canChooseSendAction && runningSendBehavior === "immediate"
    ? "steer" : queueNext && !runCommand ? "queue" : "message";
  const alternateSendAction = canChooseSendAction ? (primarySendAction === "steer" ? "queue" : "steer") : undefined;
  const sendLabels = {
    message: t("发送消息"),
    queue: t(queue?.paused ? "加入消息队列" : "发送到下一轮"),
    steer: t(capabilities.midTurnSteer ? "追加到当前回合" : "打断当前回合，立即发送"),
  };
  const queueHint = t("排队下一轮");
  const steerHint = t(canSteerNative ? "追加当前轮" : "打断并立即发送");
  const runningPlaceholder = canSteerNative || canSteerAcp
    ? t("运行中：{0} {1}，{2} {3}…", shortcutLabel(sendKeys.send),
      runningSendBehavior === "immediate" ? steerHint : queueHint, shortcutLabel(sendKeys.alternate),
      runningSendBehavior === "immediate" ? queueHint : steerHint)
    : t("运行中：发消息将排到下一轮…");
  const messagePlaceholder = !connected ? t("连接恢复后可发消息")
    : sessionAgentNeedsReplacement ? t("请先选择其他 Agent 继续此对话")
    : stopping ? t("正在停止…")
    : resuming ? t("正在恢复原会话…")
    : recovery?.kind === "reconnecting" ? t("模型正在重连，发消息将排到下一轮…")
    : recovery?.kind === "retrying" ? t("模型正在重试，发消息将排到下一轮…")
    : blockingRpcQuestion ? t("请先回答上方提问…")
    : displayBusy ? runningPlaceholder
    : textOnlyQuestion ? t("直接输入文字回答上方提问（或点击上方选项提交）…")
    : session?.status === "interrupted" ? t("在此会话发新消息继续…")
    : queueNext ? t("消息可排到下一轮…") : t("发消息…（@ 引用文件或对话，/ 命令，$ 技能）");
  const footerWorkspace = bootstrap?.workspaces.find((entry) => entry.id === allowedWorkspaceId);
  const footerWorkspaceLabel = workspaceName ?? footerWorkspace?.name ?? t("临时工作区");
  const footerWorkspacePath = session?.worktreePath ?? footerWorkspace?.path;
  const canOpenWorkspaceDir = Boolean(
    (session?.worktreePath && window.agenta?.openSessionFile) ||
    (footerWorkspace?.path && window.agenta?.openPath),
  );
  function openWorkspaceDir() {
    if (session?.worktreePath && window.agenta?.openSessionFile) {
      void window.agenta.openSessionFile(session.id, "").catch(() => toast(t("文件不可用"), "error"));
    } else if (footerWorkspace?.path && window.agenta?.openPath) {
      void window.agenta.openPath(footerWorkspace.path).catch(() => toast(t("文件不可用"), "error"));
    }
  }

  const latestFiles = useRef(draft.files);
  useLayoutEffect(() => { latestFiles.current = draft.files; }, [draft.files]);

  function addFiles(files: File[]) {
    if (!mounted.current || !draftReady || editingLocked || files.length === 0) return false;
    if (textOnlyQuestion) {
      setAttachmentError(t("Agent 正在等待你文字回复提问，暂不支持附带图片或文件；请先回复文字或在上方提交选项。"));
      return false;
    }
    const { files: next, error } = mergeAttachmentFiles(0, 0, latestFiles.current, files, {
      tooMany: t("最多可添加 12 个附件。"),
      fileTooLarge: (name) => t("附件「{0}」超过 8 MiB。", name),
      totalTooLarge: t("附件总计不能超过 20 MiB。"),
    });
    setAttachmentError(error ?? "");
    if (next.length === latestFiles.current.length) return false;
    latestFiles.current = next;
    setDraft({ files: next });
    return true;
  }

  const contextMeterLabel = contextPct !== undefined && contextText ? t("上下文用量 {0}", contextText)
    : usedTokens !== undefined ? t("已用 {0} tokens", contextText ?? formatCompactTokens(usedTokens)) : t("会话信息");

  async function handleDroppedFiles(dropped: File[]) {
    if (!dropped.length || editingLocked) return;
    const getPath = window.agenta?.getPathForFile;
    const inspect = window.agenta?.inspectLocalPath;
    if (!getPath || !inspect) {
      addFiles(dropped);
      return;
    }
    const regular: File[] = [];
    for (const file of dropped) {
      const nativePath = getPath(file);
      if (nativePath) {
        const info = await inspect(nativePath).catch(() => null);
        if (!mounted.current) return;
        if (info?.isDirectory) {
          addReference({
            kind: "project",
            workspaceId: info.path,
            label: info.name || info.path,
            path: info.path,
          });
          continue;
        }
      }
      regular.push(file);
    }
    if (regular.length) addFiles(regular);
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
      const bridge = window.agenta;
      if (!bridge?.openSessionFile) {
        toast(t("文件不可用"), "error");
        return;
      }
      // Older saved feedback chips put the line number in both the path and the label.
      const path = reference.kind === "review" && (reference.label === reference.path ||
        reference.label.startsWith(`${reference.path}–`)) ? reference.path.replace(/:\d+$/, "") : reference.path;
      void bridge.openSessionFile(reference.sessionId, path).catch(() => toast(t("文件不可用"), "error"));
    } else if (reference.kind === "path") {
      const workspaceId = reference.workspaceId ?? allowedWorkspaceId;
      if (!workspaceId || !window.agenta?.openWorkspaceFile || window.agenta.remoteId) {
        toast(t("文件不可用"), "error");
        return;
      }
      void window.agenta.openWorkspaceFile(workspaceId, reference.path).catch(() => toast(t("文件不可用"), "error"));
    } else if (reference.kind === "project" && reference.path) {
      void window.agenta?.openPath?.(reference.path).catch(() => toast(t("文件不可用"), "error"));
    } else if (reference.kind === "pr") {
      const href = externalConversationUrl(reference.url);
      if (href && window.agenta) void window.agenta.openExternal(href).catch(() => {});
      else if (href) window.open(href, "_blank", "noopener,noreferrer");
    }
  }

  async function transmit(
    value: string,
    mode: "message" | "command" | "steer" | "queue" | "startTodo" = "message",
    overrideDraft?: ConversationDraft,
    retryMessageId?: string,
  ) {
    const direct = mode === "command";
    const steer = mode === "steer";
    const enqueue = mode === "queue";
    const startFromTodo = mode === "startTodo";
    const sourceDraft = overrideDraft ?? draft;
    const canSendEffective = overrideDraft
      ? Boolean(overrideDraft.text.trim() || overrideDraft.files.length || overrideDraft.context.length) && canCompose
      : canSend;
    if (busy || stopping || sendingNow.current || !connected || !canSubmit || submitBlock) return;
    if (!session && acp && acpSetup.invalidDraftMode) {
      setAttachmentError(t("所选模式已不可用，请重新选择模式后发送。"));
      return;
    }
    if (session && sessionAgentNeedsReplacement) return;
    if (session && permissionSwitchLock.current?.sessionId === session.id) return;
    if (startFromTodo ? !canStartTodo : direct ? runtimeBusy : !canSendEffective) return;
    if (direct && !session && (pending.files.length || draft.context.length || (typed && !commandPrefix.test(text)))) {
      setAttachmentError(t("请先发送或清空当前草稿，再运行指令。"));
      setPanel(null);
      return;
    }
    if (!direct && textOnlyQuestion && sourceDraft.files.length > 0) {
      setAttachmentError(t("Agent 正在等待你文字回复提问，暂不支持附带图片或文件；请先回复文字或在上方提交选项。"));
      setPanel(null);
      return;
    }
    sendingNow.current = true;
    setSending(true);
    setPanel(null);
    setAttachmentError("");
    if (session && retryMessageId) removeOptimisticMessage(session.id, retryMessageId);

    const snapshotDraft: ConversationDraft = {
      text: sourceDraft.text,
      context: [...sourceDraft.context],
      files: [...sourceDraft.files],
    };
    const afterSeq = Math.max(events?.at(-1)?.seq ?? 0, session?.eventCount ?? 0);
    const recordFailure = (detail?: string, summary?: string) => {
      reportSendFailure(draftKey, { afterSeq, detail, summary, runtime: effectiveRuntime });
    };
    const optimisticSessionId = session && !direct && (!steer || acp) && !startFromTodo ? session.id : undefined;
    let optimisticMessageId: string | undefined;
    let optimisticQueueId: string | undefined;
    let clearedOptimistically = false;

    const handleSyncFailure = () => {
      if (optimisticSessionId && optimisticMessageId) {
        removeOptimisticMessage(optimisticSessionId, optimisticMessageId);
        optimisticMessageId = undefined;
      }
      if (optimisticQueueId) {
        removeOptimisticQueueEntry(optimisticQueueId);
        optimisticQueueId = undefined;
      }
      if (!clearedOptimistically && !overrideDraft) return;
      if (!restoreUnsentDraft(draftKey, snapshotDraft)) {
        deferUnsentDraft(draftKey, snapshotDraft);
      }
    };

    const initialPreview = appendConversationContext(value, snapshotDraft.context).trim();
    const initialQueueState = liveSendState.current;
    const optimisticWillQueue = optimisticSessionId && !steer
      ? enqueue || shouldQueueFollowup(initialQueueState.runtimeBusy, initialQueueState.queue, initialQueueState.status)
      : false;
    if (optimisticSessionId) {
      if (!overrideDraft) {
        clearedOptimistically = true;
        setHistoryIndex(undefined);
        clearDraft(snapshotDraft);
      }
      if (optimisticWillQueue) {
        optimisticQueueId = `opt-queue-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        addOptimisticQueueEntry(optimisticSessionId, {
          id: optimisticQueueId,
          text: initialPreview,
          attachmentNames: snapshotDraft.files.map((file) => file.name),
          attachments: snapshotDraft.files.map((file, index) => ({
            index,
            name: file.name,
            mimeType: file.type || "application/octet-stream",
          })),
        });
      } else {
        optimisticMessageId = addOptimisticMessage(optimisticSessionId, {
          text: initialPreview,
          attachments: snapshotDraft.files.map((file) => ({
            name: file.name,
            mimeType: file.type || "application/octet-stream",
            previewUrl:
              (file.type.startsWith("image/") || /\.(png|jpe?g|gif|webp)$/i.test(file.name)) &&
              typeof URL.createObjectURL === "function"
                ? URL.createObjectURL(file)
                : undefined,
          })),
          afterSeq,
          draftKey,
          draftSnapshot: snapshotDraft,
        });
      }
    }

    let reading = !direct && snapshotDraft.files.length > 0;
    try {
      const attachments = reading
        ? await Promise.all(
            snapshotDraft.files.map((file) => readUploadAttachment(file, t("无法读取附件「{0}」。", file.name))),
          )
        : [];
      reading = false;
      const draftFast = supportsFast
        ? (activeDraftTarget?.fast ?? settings.fast ?? undefined)
        : false;
      const codexOptions = !session && nativeTurnOptions && (Object.keys(settings).length || activeDraftTarget)
        ? {
            ...settings,
            planMode: undefined,
            model: activeModelId,
            reasoningEffort: selectedEffort,
            ...(draftFast !== undefined ? { fast: draftFast } : {}),
          }
        : undefined;
      const acpOptions = !session && acp
        ? acpSetup.choices.filter((choice) => !activeDraftTarget || choice.configId !== liveAcpEffort?.id)
        : undefined;
      let payload = direct ? value : appendConversationContext(value, snapshotDraft.context);
      for (const reference of direct ? [] : snapshotDraft.context) {
        if (reference.kind !== "thread") continue;
        const excerpt = await rpc<{ title: string; messages: Array<{ role: string; text: string }> }>(
          "session.contextExcerpt", { sessionId: reference.sessionId }, { quiet: true },
        );
        payload += "\n\nReferenced conversation excerpt\n" + JSON.stringify(excerpt);
      }
      if (optimisticSessionId && optimisticMessageId) {
        updateOptimisticMessageText(optimisticSessionId, optimisticMessageId, payload);
      }
      // A cold composer has not loaded the persisted queue yet.
      const beforeQueue = liveSendState.current;
      const currentQueue = !beforeQueue.queue && session && !direct && !steer && !enqueue && !beforeQueue.runtimeBusy
        ? await queueRequest("session.queue") : undefined;
      if (!mounted.current) {
        handleSyncFailure();
        return;
      }
      const latest = liveSendState.current;
      if (steer && (!steerTurnId || (!capabilities.midTurnSteer && latest.steerTurnId !== steerTurnId))) {
        handleSyncFailure();
        recordFailure(undefined, t("当前回合已变更，消息仍在输入框。"));
        return;
      }
      if (latest.stopping) {
        handleSyncFailure();
        recordFailure(undefined, t("正在停止…"));
        return;
      }
      const willQueue = !direct && !steer && Boolean(session &&
        (enqueue || shouldQueueFollowup(latest.runtimeBusy, latest.queue ?? currentQueue, latest.status)));
      if (optimisticSessionId && willQueue && optimisticMessageId) {
        removeOptimisticMessage(optimisticSessionId, optimisticMessageId);
        optimisticMessageId = undefined;
        if (!optimisticQueueId) {
          optimisticQueueId = `opt-queue-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
          addOptimisticQueueEntry(optimisticSessionId, {
            id: optimisticQueueId,
            text: payload.trim(),
            attachmentNames: snapshotDraft.files.map((file) => file.name),
            attachments: snapshotDraft.files.map((file, index) => ({
              index,
              name: file.name,
              mimeType: file.type || "application/octet-stream",
            })),
          });
        }
      } else if (optimisticSessionId && !willQueue && optimisticQueueId) {
        removeOptimisticQueueEntry(optimisticQueueId);
        optimisticQueueId = undefined;
        if (!optimisticMessageId) {
          optimisticMessageId = addOptimisticMessage(optimisticSessionId, {
            text: payload,
            attachments: snapshotDraft.files.map((file) => ({
              name: file.name,
              mimeType: file.type || "application/octet-stream",
              previewUrl:
                (file.type.startsWith("image/") || /\.(png|jpe?g|gif|webp)$/i.test(file.name)) &&
                typeof URL.createObjectURL === "function"
                  ? URL.createObjectURL(file)
                  : undefined,
            })),
            afterSeq,
            draftKey,
            draftSnapshot: snapshotDraft,
          });
        }
      }
      const result = await onSend({
        text: payload, attachments, codexOptions, startFromTodo, keepDraft: direct,
        agentId: effectiveAgent?.id,
        runtimeOverride: !session && effectiveRuntime && effectiveRuntime !== draftAgent?.runtime ? effectiveRuntime : undefined,
        queue: willQueue,
        expectedTurnId: steer ? steerTurnId : undefined,
        modelOverride: !session && activeModelId && (activeModelId !== draftAgent?.model || effectiveRuntime !== draftAgent?.runtime)
          ? activeModelId
          : (!session && acp && acpSetup.model && acpSetup.model !== acpSetup.catalog?.configuredModelChoiceId
              ? acpSetup.model
              : undefined),
        effortOverride: !session ? selectedEffort : undefined,
        acpOptions: acpOptions?.length ? acpOptions : undefined,
        checkoutMode: !session && workspaceIsGit && reviewWorkspaceId && effectiveCheckout.mode !== resolvedDefaultCheckoutMode
          ? effectiveCheckout.mode
          : undefined,
        baseBranch: !session && workspaceIsGit && reviewWorkspaceId && effectiveCheckout.mode === "worktree"
          ? (effectiveCheckout.baseBranch
            ?? (normalizedDefaultBaseBranch ? (workspaceDefaultBranch?.trim() || undefined) : undefined))
          : undefined,
      });
      const sentOk = typeof result === "boolean" ? result : Boolean(result?.ok);
      if (!sentOk) {
        const sendError = typeof result === "object" && result?.error ? result.error : undefined;
        handleSyncFailure();
        recordFailure(sendError, steer && capabilities.midTurnSteer ? t("消息仍在输入框。") : undefined);
        return;
      }
      const queued = willQueue || (typeof result === "object" && Boolean(result.queue));
      // A queue acknowledgement stores the draft. Delivery clears the persisted failure.
      clearSendFailure(draftKey, queued ? undefined : afterSeq);
      if (optimisticQueueId) {
        removeOptimisticQueueEntry(optimisticQueueId);
        optimisticQueueId = undefined;
      }
      if (
        session &&
        typeof result === "object" &&
        result.queue &&
        Array.isArray(result.queue.messages)
      ) {
        applyQueue(session.id, result.queue);
        if (steer && capabilities.midTurnSteer && mounted.current) {
          toast(t("Codex 目标回合已变更，消息已加入队列。"));
          void queueRequest("session.queue").catch(() => {});
        }
      }
      if (!direct && !clearedOptimistically && !overrideDraft) clearDraft(snapshotDraft);
      else if (direct && (commandPrefix.test(text) || typed === value)) {
        setDraft((current) => current.text === text ? { text: "" } : {});
      }
      if (mounted.current) {
        if (!session) setDraftOverride(undefined);
        if (!overrideDraft) setHistoryIndex(undefined);
      }
    } catch (error) {
      const errorText = error instanceof Error ? error.message : undefined;
      handleSyncFailure();
      recordFailure(errorText, reading ? errorText : undefined);
    } finally {
      sendingNow.current = false;
      if (mounted.current) setSending(false);
    }
  }

  const latestTransmitRef = useRef(transmit);
  latestTransmitRef.current = transmit;

  useEffect(() => {
    if (!sessionId) return;
    return registerOptimisticRetryHandler(sessionId, (entry) => {
      const snapshot = entry.draftSnapshot ?? { text: entry.text, context: [], files: [] };
      void latestTransmitRef.current(snapshot.text, "message", snapshot, entry.id);
    });
  }, [sessionId]);

  useEffect(() => {
    if (sending || !sessionId || !draftReady) return;
    const failed = findAsyncFailedOptimisticMessages(
      optimisticMessages,
      events ?? [],
      session?.status,
    );
    if (!failed.length) return;
    for (const { entry, error, beforeSend } of failed) {
      if (beforeSend && entry.draftSnapshot) {
        if (!restoreUnsentDraft(draftKey, entry.draftSnapshot)) {
          deferUnsentDraft(draftKey, entry.draftSnapshot);
        }
        removeOptimisticMessage(sessionId, entry.id);
        continue;
      }
      if (entry.draftSnapshot && !hasConversationDraft(getConversationDraft(draftKey))) {
        setConversationDraft(draftKey, entry.draftSnapshot);
        removeOptimisticMessage(sessionId, entry.id);
        requestAnimationFrame(() => textarea.current?.focus());
      } else {
        markOptimisticMessageFailed(sessionId, entry.id, error);
      }
    }
  }, [sending, sessionId, draftReady, optimisticMessages, events, session?.status, draftKey, stash.ready]);

  function openPanel(next: PalettePanel, parent?: PalettePanel, anchor = popoverAnchor.current) {
    popoverAnchor.current = anchor ?? promptElement();
    setPickerOpen(null);
    setPanel(next);
    setParentPanel(parent);
    setFilterFromInput(false);
    const current = next === "permissions" || next === "nativeValues"
      ? panels[next].items.findIndex((item) => item.checked)
      : 0;
    setActiveCommand(Math.max(0, current));
    setFilter("");
    textarea.current?.focus({ preventScroll: true });
  }

  function openPicker(next: "model" | "agent", anchor: HTMLElement | null = modelTrigger.current) {
    popoverAnchor.current = anchor ?? promptElement();
    setPanel(null);
    setPickerOpen(next);
  }

  function closePicker() {
    setPickerOpen(null);
    textarea.current?.focus({ preventScroll: true });
  }

  function goBack() {
    if (parentPanel) openPanel(parentPanel, parentPanel === "review" ? "commands" : undefined);
    else closePanel();
  }

  function clearSlash() {
    if (commandPrefix.test(text.trim()) && (!standalone || popoverAnchor.current === promptElement())) {
      setDraft((current) => current.text === text ? { text: "" } : {});
    }
  }

  function closePanel() {
    textarea.current?.focus({ preventScroll: true });
    setPanel(null);
  }

  function inspectSkill() {
    const option = options[optionIndex];
    const input = promptElement();
    if (!input || option?.icon !== "skill") return;
    setPanel(null);
    skillLinks.open(option.title.slice(1), input, () => setPanel(panel));
  }

  function restoreStashedDraft() {
    const saved = stash.draft;
    stash.setDraft(draft);
    setDraft(saved);
  }

  const pendingTargetRef = useRef<{
    runtime: RuntimeKind;
    modelId: string;
    effort?: string;
    fast?: boolean;
  } | null>(null);
  const targetFlushPromiseRef = useRef<Promise<Session | undefined> | null>(null);

  useEffect(() => {
    if (!pickerOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (composerShell.current?.contains(target)) return;
      if (target instanceof Element && target.closest("[data-composer-floating-layer='true']")) return;
      setPickerOpen(null);
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => window.removeEventListener("pointerdown", onPointerDown, true);
  }, [pickerOpen]);

  function flushTargetQueue(): Promise<Session | undefined> {
    if (targetFlushPromiseRef.current) return targetFlushPromiseRef.current;
    if (!session) return Promise.resolve(undefined);
    const sessionId = session.id;
    setSwitchingTarget(true);
    const task = (async () => {
      let latest: Session | undefined;
      try {
        while (pendingTargetRef.current && mounted.current) {
          const nextTarget = pendingTargetRef.current;
          pendingTargetRef.current = null;
          const nextCapabilities = runtimeCapabilities(
            nextTarget.runtime, bootstrap?.runtimes, bootstrap?.codexAccounts, accountId,
          );
          const next = await rpc<Session>("session.configureTarget", {
            sessionId,
            runtime: nextTarget.runtime,
            model: nextTarget.modelId,
            reasoningEffort: nextTarget.effort ?? null,
            clearReasoningEffort: nextTarget.effort === undefined,
            fast: usesNativeTurnOptions(nextCapabilities) ? (nextTarget.fast ?? null) : null,
          });
          latest = next;
          if (mounted.current) setSwitchedSession(next);
        }
        await refresh().catch(() => {});
      } catch {
        // RPC error banner handles feedback.
      } finally {
        targetFlushPromiseRef.current = null;
        if (mounted.current) setSwitchingTarget(false);
      }
      return latest;
    })();
    targetFlushPromiseRef.current = task;
    return task;
  }

  async function handleSelectTarget({ runtime, modelId, effort, fast }: {
    runtime: RuntimeKind;
    modelId: string;
    effort?: string;
    fast?: boolean;
  }) {
    const targetCapabilities = runtimeCapabilities(runtime, bootstrap?.runtimes, bootstrap?.codexAccounts, accountId);
    const targetNativeTurnOptions = usesNativeTurnOptions(targetCapabilities);
    const targetModel = unifiedModels.find((entry) => entry.runtime === runtime && entry.id === modelId);
    const targetSupportsFast = targetNativeTurnOptions && targetModel?.codexFast === true;
    const nextFast = targetNativeTurnOptions
      ? (targetSupportsFast ? (fast ?? settings.fast ?? undefined) : false)
      : undefined;
    if (!session) {
      setDraftOverride({ key: targetDraftKey, runtime, modelId, effort, fast: nextFast });
      if (targetNativeTurnOptions) {
        void codexSetup.update({
          ...settings,
          model: modelId,
          reasoningEffort: effort,
          fast: nextFast,
        });
      } else if (usesAcpConfigOptions(targetCapabilities) && modelId !== acpSetup.model) {
        void acpSetup.chooseModel(modelId);
      }
      return;
    }
    pendingTargetRef.current = { runtime, modelId, effort, fast: nextFast };
    await flushTargetQueue();
  }

  async function handleSelectAgent(targetAgent: Agent) {
    if (targetAgent.archived) return;
    if (!session) {
      onSelectDraftAgent?.(targetAgent.id);
      setDraftOverride(undefined);
      codexSetup.resetDraft();
      acpSetup.resetDraft();
      return;
    }
    if (targetAgent.archived || targetAgent.id === session.agentId || switchingTarget) return;
    setSwitchingTarget(true);
    try {
      const next = await rpc<Session>(
        "session.configureTarget",
        configureAgentTargetParams(session, targetAgent),
      );
      if (mounted.current) setSwitchedSession(next);
      await refresh().catch(() => {});
      toast(t("已切换 Agent 为「{0}」", targetAgent.name), "success");
    } catch {
      // RPC error banner handles feedback.
    } finally {
      if (mounted.current) setSwitchingTarget(false);
    }
  }

  function handleSaveWorkspaceDefault(runtime: RuntimeKind, modelId: string, effort?: string) {
    if (workspaceTargetDefaultKey) {
      writeChoicePreferences(workspaceTargetDefaultKey, { runtime, modelId, effort });
    }
    const targetCapabilities = runtimeCapabilities(runtime, bootstrap?.runtimes, bootstrap?.codexAccounts, accountId);
    if (usesNativeTurnOptions(targetCapabilities)) codexSetup.saveProjectDefault(modelId);
    else if (usesAcpConfigOptions(targetCapabilities)) acpSetup.saveProjectDefault(modelId);
    setWorkspaceDefaultVersion((v) => v + 1);
    toast(t("已保存工作区默认模型"), "success");
  }

  function handleResetWorkspaceDefault() {
    if (!allowedWorkspaceId || !effectiveAgent?.id) return;
    if (workspaceTargetDefaultKey) removeChoicePreferences(workspaceTargetDefaultKey);
    codexSetup.clearProjectDefault();
    acpSetup.clearProjectDefault();
    for (const rt of RUNTIME_ORDER.filter((kind) => usesAcpConfigOptions(
      runtimeCapabilities(kind, bootstrap?.runtimes, bootstrap?.codexAccounts, accountId),
    ))) {
      removeChoicePreferences(`agenta.acp.default:${rt}:${effectiveAgent.id}:${allowedWorkspaceId}`);
    }
    setDraftOverride(undefined);
    setWorkspaceDefaultVersion((v) => v + 1);
    toast(t("已恢复为 Agent 默认模型"), "success");
  }

  function handleSelectReviewer(value: string) {
    if (!session) return;
    void rpc<ApprovalReviewer>("session.setApprovalReviewer", {
      sessionId: session.id,
      reviewer: value,
    })
      .then((saved) => setApprovalReviewer(saved))
      .catch(() => {});
  }

  function chooseItem(item: ComposerPaletteItem, from: PalettePanel = panel ?? "commands") {
    if (item.disabled) return;
    if ((from === "skills" || from === "commands") && item.id === "skills:retry") {
      skillCatalog.retry();
      return;
    }
    if (from === "commands" && item.id.startsWith("skill:")) {
      const slash = filterFromInput && commandPrefix.test(text);
      const next = insertSkill(text, slash ? text.indexOf("/") : cursor, slash ? text.length : cursor, item.id.slice(6));
      skillSelection.current = next;
      onText(next.text);
      setCursor(next.cursor);
      closePanel();
      return;
    }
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
      const replaceTrigger = filterFromInput && from === triggerPanel && trigger;
      const matched = replaceTrigger
        ? cursor - replaceTrigger[1].length - replaceTrigger[2].length : cursor;
      const before = text.slice(0, matched);
      const after = text.slice(cursor);
      if (from === "mentions") {
        if (item.id.startsWith("file:")) {
          addReference({ kind: "path", path: item.id.slice(5), label: item.title, sessionId: session?.id,
            workspaceId: session ? undefined : allowedWorkspaceId });
        } else {
          const workspace = bootstrap?.workspaces.find((entry) => item.id === `project:${entry.id}`);
          const thread = contextSessions.find((entry) => item.id === `thread:${entry.id}`);
          if (workspace) addReference({ kind: "project", workspaceId: workspace.id, label: workspace.name, path: workspace.path });
          if (thread) addReference({ kind: "thread", sessionId: thread.id, label: thread.title });
        }
        if (replaceTrigger) {
          onText(before + after);
          requestAnimationFrame(() => textarea.current?.setSelectionRange(before.length, before.length));
        }
      } else if (from === "prs") {
        const pr = pullRequests.find((entry) => String(entry.number) === item.id);
        if (pr) addReference({ kind: "pr", url: pr.url, label: `#${pr.number} ${pr.title}` });
        if (replaceTrigger) {
          onText(before + after);
          requestAnimationFrame(() => textarea.current?.setSelectionRange(before.length, before.length));
        }
      } else {
        const next = insertSkill(text, matched, cursor, item.id);
        skillSelection.current = next;
        onText(next.text);
        setCursor(next.cursor);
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
    if (from === "permissions") {
      void handleSelectUnifiedPermission(item.id).then((saved) => { if (saved && mounted.current) clearSlash(); });
      closePanel();
      return;
    }
    if (from === "reviewer") {
      handleSelectReviewer(item.id);
      closePanel();
      return;
    }
    if (from === "review") {
      if (item.id === "compare") openPanel("branches", "review");
      else void transmit("/review", "command");
      return;
    }
    if (from === "branches") {
      textarea.current?.focus();
      void transmit(`/review ${item.id}`, "command");
      return;
    }
    switch (item.id) {
      case "context": return openPanel("context", "commands");
      case "acpMode":
        if (acpMode) {
          setActiveNativeOption(acpMode.id);
          openPanel("nativeValues", "commands");
        }
        return;
      case "nativeOptions": return openPanel("nativeOptions", "commands");
      case "permissions": return openPanel("permissions", "commands");
      case "reviewer": return openPanel("reviewer", "commands");
      case "restoreDraft":
        restoreStashedDraft();
        return closePanel();
      case "model":
      case "reasoning":
        clearSlash();
        openPicker("model", modelTrigger.current ?? popoverAnchor.current);
        return;
      case "review": return openPanel("review", "commands");
      case "status": return openPanel("status", "commands");
      case "compact": void transmit("/compact", "command"); return;
      case "fast": {
        if (!supportsFast) break;
        const nextFast = !selectedFast;
        if (!session && activeDraftTarget) {
          setDraftOverride({ ...activeDraftTarget, fast: nextFast });
        }
        void codexSetup.update({ ...settings, model: activeModelId, reasoningEffort: selectedEffort, fast: nextFast });
        break;
      }
      case "chat": onUseTemporary?.(); break;
      default: {
        const command = nativeCommands.find((entry) => `provider:${entry.name}` === item.id);
        if (!command) return;
        if (command.inputHint) {
          onText(`/${command.name} `);
          closePanel();
        } else {
          void transmit(`/${command.name}`, "command");
        }
        return;
      }
    }
    clearSlash();
    closePanel();
  }

  function send(action: ComposerSendAction = primarySendAction) {
    if (!canSend) return;
    if (runCommand) {
      if (standalone) popoverAnchor.current = promptElement();
      chooseItem(commandItem, "commands");
    } else {
      void transmit(typed, action);
    }
  }

  function continueConversation() {
    if (retryAnswer) return transmit("Continue from where you paused.", "command");
    return resumeConversation();
  }

  async function resumeConversation() {
    if (!session || !showResume || !canCompose || sendingNow.current) return;
    sendingNow.current = true;
    setResuming(true);
    setAttachmentError("");
    const afterSeq = Math.max(events?.at(-1)?.seq ?? 0, session.eventCount);
    try {
      await rpc("session.resume", { sessionId: session.id }, { quiet: true });
      clearSendFailure(draftKey, afterSeq);
      void refresh().catch(() => {});
    } catch (error) {
      reportSendFailure(draftKey, {
        afterSeq, runtime: session.runtime, summary: t("恢复原会话失败"),
        detail: error instanceof Error ? error.message : undefined,
      });
    } finally {
      sendingNow.current = false;
      if (mounted.current) setResuming(false);
    }
  }

  function onKeyDown(event: ComposerKeyDownEvent, fromPrompt = false) {
    const isComposing = event.nativeEvent
      ? Boolean(event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)
      : Boolean(event.isComposing || event.keyCode === 229);
    if (composing.current || isComposing) {
      if (event.key === "Escape") event.stopPropagation();
      return;
    }
    const unmodified = !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
    if (panel) {
      if (event.key === "Enter" && event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey
          && options[optionIndex]?.icon === "skill") {
        event.preventDefault();
        if (!event.repeat) inspectSkill();
        return;
      }
      if (event.key === "Escape" || (parentPanel && !filter && unmodified && event.key === "ArrowLeft")) {
        event.preventDefault();
        event.stopPropagation();
        goBack();
        return;
      }
      if (event.key === "Tab" && unmodified && filterFromInput && options[optionIndex] &&
          (panel === "skills" || (panel === "commands" && options[optionIndex].icon === "skill"))) {
        event.preventDefault();
        chooseItem(options[optionIndex]);
        return;
      }
      if (event.key === "Tab") setPanel(null);
      if (options.length && unmodified && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        setActiveCommand((optionIndex + step + options.length) % options.length);
        return;
      }
      const option = options[optionIndex];
      if (unmodified && (event.key === "Enter" || (event.key === "ArrowRight" && option?.submenu))) {
        event.preventDefault();
        if (!event.repeat) {
          if (option) chooseItem(option);
          else if (filterFromInput) closePanel();
        }
        return;
      }
    }
    if (!panel && fromPrompt &&
        (event.key === "ArrowUp" || event.key === "ArrowDown") &&
        (historyIndex !== undefined || (!text && event.key === "ArrowUp")) &&
        unmodified) {
      const prompts = (events ?? []).flatMap((entry) => {
        const meta = entry.data as {
          autoResume?: boolean;
          delegationFollowup?: boolean;
          scheduledFollowup?: boolean;
        } | null;
        return entry.kind === "user_message" &&
          entry.text?.trim() &&
          !meta?.autoResume &&
          !meta?.delegationFollowup &&
          !meta?.scheduledFollowup
          ? [entry.text]
          : [];
      });
      if (prompts.length) {
        event.preventDefault();
        const step = event.key === "ArrowUp" ? -1 : 1;
        const next = Math.min(prompts.length, Math.max(0, (historyIndex ?? prompts.length) + step));
        onText(prompts[next] ?? "");
        setHistoryIndex(next < prompts.length ? next : undefined);
        return;
      }
    }
    const alternateKey = matchesShortcut(event, sendKeys.alternate);
    if (fromPrompt && (matchesShortcut(event, sendKeys.send) || alternateKey)) {
      event.preventDefault();
      if (!event.repeat) {
        if (showResume) void continueConversation();
        else send(alternateKey ? alternateSendAction : undefined);
      }
    }
  }

  return (
    <div
      className={`composer-shell${standalone ? " composer-shell--standalone" : ""}`}
      ref={composerShell}
      onBlur={(event) => {
        const related = event.relatedTarget;
        const insideShell = related instanceof Node && event.currentTarget.contains(related);
        const insideFloating =
          related instanceof Element && Boolean(related.closest("[data-composer-floating-layer='true']"));
        if (!insideShell && !insideFloating) {
          setPanel(null);
          if (related instanceof Node) {
            setPickerOpen(null);
          }
        }
      }}
      onKeyDown={(event) => {
        if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (pickerOpen && event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          closePicker();
          return;
        }
        if (matchesShortcut(event, shortcuts.model)) {
          if (canChooseModel) {
            event.preventDefault();
            if (pickerOpen === "model") closePicker();
            else openPicker("model");
          }
        }
      }}
    >
    {skillDialog}
    {standalone ? (
      <TodoConversationStatus {...{ session, events, connected, stopping, resuming, recovery, standalone }} submitting={submitting || sending} />
    ) : null}
    <div className="chat-composer-lane pb-2 sm:pb-3">
      <ComposerSurface.Shell contextRow>
        <ComposerBanner.Column className="conversation-banners">
          {bannerSlot}
          {session && selectedBlockingQuestion ? (
            <ConversationInteraction
              event={selectedBlockingQuestion}
              pendingEvents={blockingQuestions}
              onSelectQuestion={setSelectedBlockingQuestionId}
              focusRef={blockingBannerRef}
              compact={mixedQuestions}
              canCancel={canStopConversation(session)}
              running={canStopConversation(session)}
              disabledReason={!connected ? "连接恢复后可用" : stopping ? "正在停止…" : undefined}
              onAnswer={(requestId, answers) => rpc("session.answerQuestion", { sessionId: session.id, requestId, answers }, { quiet: true })}
              onDismiss={(requestId) => rpc("session.dismissQuestion", { sessionId: session.id, requestId }, { quiet: true })}
              onCancel={() => rpc("session.interrupt", { sessionId: session.id }, { quiet: true })} />
          ) : null}
          {session && selectedAsyncQuestion ? (
            <ConversationInteraction
              event={selectedAsyncQuestion}
              pendingEvents={asyncQuestions}
              onSelectQuestion={setSelectedAsyncQuestionId}
              focusRef={asyncBannerRef}
              approvalId={session.pendingApproval?.id}
              compact={mixedQuestions}
              canCancel={canStopConversation(session)}
              running={canStopConversation(session)}
              steerable={canSteerNative}
              queues={asyncAnswerQueues}
              disabledReason={!connected ? "连接恢复后可用" : stopping ? "正在停止…" : undefined}
              onAnswer={(requestId, answers) => rpc("session.answerQuestion", { sessionId: session.id, requestId, answers }, { quiet: true })}
              onDismiss={(requestId) => rpc("session.dismissQuestion", { sessionId: session.id, requestId }, { quiet: true })}
              onCancel={() => rpc("session.interrupt", { sessionId: session.id }, { quiet: true })} />
          ) : null}
          {session && !session.assignment?.cancelledAt && metadata.runtimeLimit ? (
            <ComposerBanner.Attachment>
              <ComposerBanner.Root variant="warning" density="comfortable" className="conversation-limit border-0" role="status">
                <span>{t(metadata.runtimeLimit.kind === "context" ? "上下文已满" : metadata.runtimeLimit.willRetry
                  ? "达到用量限制，运行时正在重试" : "达到运行时用量限制")}
                  {resetAt > quotaClock ? ` · ${t("{0} 重置", dateTime(new Date(resetAt).toISOString()))}` : ""}
                </span>
                {!runtimeBusy && !metadata.runtimeLimit.willRetry && resetAt <= quotaClock ? (
                  <button type="button" className="ghost-button" disabled={!connected || busy}
                    onClick={() => void transmit(metadata.runtimeLimit?.kind === "context" ? "/compact" : "Continue from where you paused.", "command")}>
                    {t(metadata.runtimeLimit.kind === "context" ? "压缩上下文"
                      : hasUndeliveredAnswers ? "带未送达答复继续" : "继续执行")}
                  </button>
                ) : null}
              </ComposerBanner.Root>
            </ComposerBanner.Attachment>
          ) : null}
          {session && props.followup && (session.status === "waiting_input" || session.status === "interrupted") &&
            !session.pendingApproval ? (
            <FollowupWaitingBanner
              followup={props.followup}
              connected={connected}
              busy={busy || stopping || resuming}
              onRunNow={async () => {
                await rpc("session.followupRunNow", { sessionId: session.id });
              }}
              onCancel={async () => {
                if (props.followup!.canCancel) {
                  await rpc("session.followupCancel", { sessionId: session.id });
                } else if (props.followup!.cadence === "once") {
                  await rpc("routine.delete", { id: props.followup!.id });
                } else {
                  await rpc("routine.setEnabled", { id: props.followup!.id, enabled: false });
                }
              }}
            />
          ) : null}
          {session && queue ? <ConversationQueuePanel session={session} queue={queue} request={queueRequest}
            online={connected} steerTurnId={steerTurnId}
            stopping={stopping || hasBlockingQuestion || acpSetup.pending}
            recoverEdit={(edit) => {
              if (draftReady && !hasConversationDraft(getConversationDraft(draftKey))) {
                setDraft({ text: edit });
                toast(t("排队消息已开始发送，编辑内容已放回草稿。"), "success");
                return true;
              }
              if (stash.ready && !hasConversationDraft(getConversationDraft(draftKey + ":stash"))) {
                stash.setDraft({ text: edit });
                toast(t("排队消息已开始发送，编辑内容已暂存。"), "success");
                return true;
              }
              return false;
            }} /> : null}
          {draftPatch && !draftPatch.reference && hasStash && hasConversationDraft(draft) ? (
            <ComposerBanner.Attachment>
              <ComposerBanner.Root variant="info" density="comfortable" role="status">
                <p className="m-0 text-xs">{t("请先腾出草稿或暂存位置，再恢复旧消息。")}</p>
              </ComposerBanner.Root>
            </ComposerBanner.Attachment>
          ) : null}
          {hasStash ? (
            <ComposerBanner.Attachment>
              <ComposerBanner.Root density="comfortable" className="composer-stash-banner border-0" role="region" aria-label={t("已暂存草稿")}>
                <span className="composer-stash-badge">{t("已暂存草稿")}</span>
                <span className="composer-stash-preview" data-tooltip={stashSummary}>{stashSummary}</span>
                <div className="composer-stash-actions">
                  <button type="button" className="ghost-button" disabled={busy} onClick={() => {
                    restoreStashedDraft();
                    textarea.current?.focus();
                  }}>{t("取回")}</button>
                  <button type="button" className="ghost-button" disabled={busy} onClick={() => {
                    stash.clearDraft();
                    textarea.current?.focus();
                  }}>{t("清空")}</button>
                </div>
              </ComposerBanner.Root>
            </ComposerBanner.Attachment>
          ) : null}
        </ComposerBanner.Column>
        {failureMessage || deferredDraft ? (
          <ConversationSendNotice
            key={`${persistedFailure?.seq ?? localFailure?.afterSeq ?? ""}:${failureDetail ?? ""}`}
            message={failureMessage}
            detail={failureDetail !== failureMessage ? failureDetail : undefined}
            recoveryDisabled={!draftReady || (hasConversationDraft(draft) && (!stash.ready || hasStash))}
            recover={deferredDraft ? () => {
              if (restoreUnsentDraft(draftKey, deferredDraft)) {
                removeDeferredDraft(draftKey);
                textarea.current?.focus({ preventScroll: true });
              }
            } : undefined}
          />
        ) : null}
        <ComposerSurface.Host>
          <div
            className={composerMainSurfaceClassName("compose todo-composer")}
            ref={composerBox}
      data-dragging-files={draggingFiles || undefined}
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = editingLocked ? "none" : "copy";
        setDraggingFiles(!editingLocked);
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
        const dropped = Array.from(event.dataTransfer.files);
        void handleDroppedFiles(dropped);
      }}
    >
      {draggingFiles ? (
        <div className="composer-drop-overlay" aria-hidden="true">
          <span>{t("松开以添加文件或文件夹到上下文")}</span>
        </div>
      ) : null}
      {pickerOpen === "model" ? (
        <ComposerModelPicker
          key={accountId ?? "default"}
          anchor={popoverAnchor.current}
          models={unifiedModels}
          runtimes={scopedRuntimes}
          accountId={accountId}
          accountName={account?.name}
          refreshControl={<RefreshCodexButton accountId={accountId} disabled={!connected} />}
          activeRuntime={effectiveRuntime}
          activeModelId={activeModelId}
          activeEffort={selectedEffort}
          codexFast={selectedFast}
          isSession={Boolean(session)}
          sessionRuntime={session?.runtime}
          runtimeBusy={runtimeBusy}
          busy={busy}
          connected={connected}
          hasWorkspace={Boolean(allowedWorkspaceId)}
          hasWorkspaceDefault={Boolean(rememberedTargetDefault)}
          agentDefaultLabel={effectiveAgent ? `${runtimeLabel[effectiveAgent.runtime]} · ${effectiveAgent.model}` : undefined}
          effectivePermissions={legacyPermissions}
          activePermissionMode={activePermissionValue}
          permissionName={permissionName}
          permissionTitle={effectivePermissionTitle}
          permissionOptions={permissionOptions}
          permissionSelectedLabel={effectivePermissionLabel}
          permissionDisabled={acpPermissionLocked ? false : permissionDisabled}
          permissionDisabledTitle={permissionDisabledTitle}
          permissionHint={permissionHint}
          permissionLocked={acpPermissionLocked}
          onSelectTarget={(target) => void handleSelectTarget(target)}
          onSaveWorkspaceDefault={allowedWorkspaceId ? handleSaveWorkspaceDefault : undefined}
          onResetWorkspaceDefault={allowedWorkspaceId && rememberedTargetDefault ? handleResetWorkspaceDefault : undefined}
          onSelectPermission={showPermissionMenu ? handleSelectUnifiedPermission : undefined}
          onClose={closePicker}
        />
      ) : null}
      {pickerOpen === "agent" ? (
        <ComposerAgentPicker
          anchor={popoverAnchor.current}
          agents={availableAgents}
          accounts={bootstrap?.codexAccounts}
          activeAccountId={accountId}
          runtimes={bootstrap?.runtimes}
          activeAgentId={effectiveAgent?.id}
          disabled={!connected || busy || (Boolean(session) && runtimeBusy)}
          disabledReason={offline ?? waitForTurn}
          onSelectAgent={(agent) => void handleSelectAgent(agent)}
          onClose={closePicker}
        />
      ) : null}
      {menu ? (
        <ComposerPalette anchor={promptWidth ? composerBox.current : popoverAnchor.current} id={commandsId} title={menu.title}
          promptWidth={promptWidth}
          variant={panel === "permissions" && popoverAnchor.current?.matches(".composer-footer-permission") ? "footer" : undefined}
          items={options} activeIndex={optionIndex} onSelect={chooseItem}
          onInspectSkill={inspectSkill}
          onBack={parentPanel ? goBack : undefined}
          search={searchablePanel ? (
            <input ref={paletteSearch} className="composer-palette__search" value={filter}
              aria-label={t("筛选选项")}
              placeholder={t("筛选选项")}
              role="combobox" aria-autocomplete="list" aria-expanded={true}
              aria-controls={commandsId} aria-activedescendant={optionId}
              onChange={(event) => { setFilter(event.currentTarget.value); setActiveCommand(0); }}
              onCompositionStart={() => { composing.current = true; }}
              onCompositionEnd={() => { composing.current = false; }}
              onKeyDown={onKeyDown} />
          ) : undefined}
          emptyLabel={panel === "branches" && !branches ? t("正在读取分支…")
            : panel === "mentions" ? (mentionFilesLoading ? t("正在搜索文件…") : t("没有匹配的文件或对话"))
            : panel === "commands" ? skillCatalog.loading ? t("正在加载技能…") : t("没有匹配的操作")
            : panel === "skills" ? !connected ? t("连接恢复后可查看技能")
              : skillCatalog.loading ? t("正在加载技能…")
              : !skillSeen.size ? t("此 Agent 暂无可用技能")
              : t("没有匹配的技能")
            : panel === "prs" ? t("没有可引用的 Pull Request")
            : undefined}
          note={panel === "permissions" ? permissionHint
            : panel === "commands" && providerCommandsPending
              ? t(!session && !acpSetup.catalog ? "正在查询运行时能力…"
                : standalone || session?.nativeSessionId ? "当前运行时尚未上报扩展操作" : "当前可使用 Agenta 操作，扩展操作由运行时提供。")
              : undefined} />
      ) : null}
      <ConversationContextStrip context={draft.context} disabled={editingLocked} onOpen={openReference}
        onRemove={(reference) => setDraft((current) => ({
          context: current.context.filter((entry) => conversationContextKey(entry) !== conversationContextKey(reference)),
        }))} />
      {pending.files.length ? (
        <ul className="composer-attachments" aria-label={t("待发送附件")}>
          {pending.files.map((file, index) => (
            <DraftAttachmentCard
              key={`${index}-${file.name}-${file.size}`}
              file={file}
              disabled={editingLocked}
              onPreview={() => setDraftPreviewImage(file)}
              onRemove={() => {
                textarea.current?.focus();
                setAttachmentError("");
                setDraft((current) => ({ files: current.files.filter((_, fileIndex) => index !== fileIndex) }));
              }}
            />
          ))}
        </ul>
      ) : null}
      <ConversationPrompt
        ref={textarea}
        value={text}
        skillNames={skillNames}
        skillLinks={skillLinks}
        disabled={!draftReady || blockingRpcQuestion}
        editingDisabled={Boolean(panel) || editingLocked}
        previewOpen={false}
        onPasteFile={(file) => addFiles([file])}
        onFocus={() => { if (pickerOpen) setPickerOpen(null); }}
        onCursorChange={(nextCursor, inCode) => {
          setCursor(nextCursor);
          if (inCode && filterFromInput) setPanel(null);
        }}
        onValueChange={(value, cursor, anchor, inCode) => {
          if (pickerOpen) setPickerOpen(null);
          popoverAnchor.current = anchor;
          setCursor(cursor);
          onText(value);
          setHistoryIndex(undefined);
          setActiveCommand(0);
          setFilter("");
          setParentPanel(undefined);
          const slash = !inCode && commandPrefix.test(value);
          const inline = inCode ? undefined : inlineComposerTrigger(value.slice(0, cursor))?.[1];
          setFilterFromInput(true);
          setPanel(slash ? "commands" : inline === "@" ? "mentions" : inline === "#" && allowedWorkspaceId
            ? "prs" : inline === "$" ? "skills" : null);
        }}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={() => { composing.current = false; }}
        enterInsertsLine={composerSendKey === "modEnter"}
        keyboardHelp={t("{0} 发送，{1} 换行。Tab 缩进，Shift+Tab 减少缩进。先按 Esc 再按 Tab 可移出输入框。",
          shortcutLabel(sendKeys.send), shortcutLabel(sendKeys.newline))}
        onKeyDown={(event) => onKeyDown(event, true)}
        onPaste={(event) => {
          const isImage = (file: File) =>
            file.type.startsWith("image/") || (!file.type && /\.(png|jpe?g|gif|webp)$/i.test(file.name));
          const files = Array.from(event.clipboardData?.files ?? []).filter(isImage);
          const pasted = files.length ? files : Array.from(event.clipboardData?.items ?? [])
            .map((item) => item.getAsFile()).filter((file): file is File => Boolean(file && isImage(file)));
          if (!pasted.length || editingLocked) return;
          if (addFiles(pasted)) event.preventDefault();
        }}
        placeholder={messagePlaceholder}
        aria-label={t("发送消息")}
        aria-autocomplete="list"
        aria-controls={menu && !searchablePanel ? commandsId : undefined}
        aria-activedescendant={searchablePanel ? undefined : optionId}
        aria-describedby={inputHint ? inputHintId : undefined}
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
        <div className="composer-controls-left">
          <button type="button" className="composer-icon-button"
            data-tooltip={t("添加文件或上下文")} data-tooltip-detail="@ · # · $"
            aria-label={t("添加上下文")} aria-describedby={attachmentHelpId} disabled={editingLocked}
            aria-expanded={panel === "context"} aria-controls={panel === "context" ? commandsId : undefined}
            onClick={(event) => panel === "context" ? closePanel() : openPanel("context", undefined, event.currentTarget)}>
            <PlusIcon className="size-4" aria-hidden="true" />
          </button>
          {displayAgentName && availableAgents.length > 0 ? (
            <button type="button" className="composer-setting composer-agent-trigger"
              disabled={busy || (Boolean(session) && runtimeBusy) || !connected}
              data-tooltip={session && runtimeBusy ? waitForTurn
                : sessionAgentNeedsReplacement ? t("选择其他 Agent 继续") : t("切换 Agent")} data-tooltip-side="top"
              aria-haspopup="dialog" aria-expanded={pickerOpen === "agent"}
              onClick={(event) => pickerOpen === "agent" ? closePicker() : openPicker("agent", event.currentTarget)}>
              <span className="composer-agent-dot" style={{ background: displayAgentColor || "#0a84ff" }} aria-hidden="true" />
              <span data-tooltip={displayAgentName} data-tooltip-overflow="">{displayAgentName}{nativeTurnOptions && account ? ` · ${account.name}` : ""}</span>
              <ChevronDownIcon className="size-3 opacity-60 shrink-0" aria-hidden="true" />
            </button>
          ) : null}
        </div>
        <div className="composer-controls-right">
          {acpMode && !acpPermissionMode ? (
            <button type="button" className="composer-setting" disabled={busy || Boolean(acpModeDisabled)}
              data-tooltip={acpModeTitle}
              data-tooltip-detail={acpModeDisabled}
              aria-haspopup="listbox" aria-expanded={panel === "nativeValues" && chosenOption === acpMode}
              aria-label={acpModeTitle}
              onClick={(event) => {
                if (panel === "nativeValues" && chosenOption === acpMode) closePanel();
                else {
                  setActiveNativeOption(acpMode.id);
                  openPanel("nativeValues", undefined, event.currentTarget);
                }
              }}>
              <span>{selectedAcpModeLabel}</span>
              <ChevronDownIcon className="size-3 opacity-60 shrink-0" aria-hidden="true" />
            </button>
          ) : null}
          {acp && nativeOptions.some((option) => option !== acpMode) ? (
            <button type="button" className="composer-setting" disabled={busy || Boolean(modelDisabled)}
              onClick={(event) => panel === "nativeOptions" ? closePanel() : openPanel("nativeOptions", undefined, event.currentTarget)}
              aria-expanded={panel === "nativeOptions"}>
              <span>{t("运行时选项")}</span>
              <ChevronDownIcon className="size-3 opacity-60 shrink-0" aria-hidden="true" />
            </button>
          ) : null}
          {canChooseModel ? (
            <button ref={modelTrigger} type="button" className="composer-setting composer-model-trigger"
              disabled={submitting || sending || !connected}
              data-tooltip={offline || t("切换模型、思考强度与速度")} data-tooltip-side="top"
              data-tooltip-detail={offline ? undefined : shortcuts.model
                ? t("仅应用于此会话 · {0}", shortcutLabel(shortcuts.model)) : t("仅应用于此会话")}
              onClick={() => pickerOpen === "model" ? closePicker() : openPicker("model")}
              aria-haspopup="dialog" aria-expanded={pickerOpen === "model"}
              aria-label={t("模型") + " " + (activeModelName || t("选择模型"))}>
              <RuntimeIcon runtime={effectiveRuntime} size={15} className="composer-model-trigger-icon" />
              <span className="composer-model-trigger-name" data-tooltip={activeModelName || t("选择模型")} data-tooltip-overflow="">
                {activeModelName || t("选择模型")}
              </span>
              {effortName || (nativeTurnOptions && selectedFast) ? (
                <span className="composer-model-trigger-traits">
                  {effortName ? <span>{effortName}</span> : null}
                  {nativeTurnOptions && selectedFast ? <FastBolt filled /> : null}
                </span>
              ) : null}
            </button>
          ) : activeModelName ? (
            <span className="composer-setting composer-setting-static">
              <RuntimeIcon runtime={effectiveRuntime} size={15} className="composer-model-trigger-icon" />
              <span className="composer-model-trigger-name" data-tooltip={activeModelName} data-tooltip-overflow="">{activeModelName}</span>
            </span>
          ) : null}
          {contextPct !== undefined || usedTokens !== undefined ? (
            <button type="button" className="composer-setting composer-context-meter" data-tone={contextTone}
              aria-expanded={panel === "status"} aria-label={contextMeterLabel}
              data-tooltip={contextMeterLabel}
              data-tooltip-detail={contextText
                ? t("点击查看会话信息与压缩上下文")
                : [providerName, activeProviderLabel].filter(Boolean).join(" · ")}
              onClick={(event) => panel === "status" ? closePanel() : openPanel("status", undefined, event.currentTarget)}>
              <ContextRingIcon percent={contextPct} />
              <span>
                {contextPct !== undefined ? `${contextPct}%`
                  : usedTokens !== undefined ? formatCompactTokens(usedTokens)
                  : providerName}
              </span>
            </button>
          ) : null}
        </div>
        <div className="composer-send-actions" onClickCapture={(event) => {
          if (!showStop && event.detail > 0 && performance.now() < stopClickGuardUntil.current) {
            event.preventDefault();
            event.stopPropagation();
          }
        }}>
          {showTodoStart ? (
            <button type="button" className="primary-button composer-todo-start" disabled={!canStartTodo}
              data-tooltip={submitBlock ?? t("用 Todo 标题、描述和完成标准开始新会话")}
              onClick={() => void transmit("", "startTodo")}>
              {t("按 Todo 开工")}
            </button>
          ) : showStop ? (
            <button type="button" className="composer-stop"
              data-tooltip={t(stopping ? "正在停止…" : "停止执行")} aria-label={t(stopping ? "正在停止…" : "停止执行")}
              aria-busy={stopping || undefined} disabled={stopping || !connected} onClick={() => onStop(session)}>
              <SquareIcon className="size-3 fill-current" aria-hidden="true" />
            </button>
          ) : showResume ? (
            <button type="button" className="composer-resume" aria-label={resumeLabel} data-tooltip={offline ?? resumeLabel}
              aria-busy={resuming || undefined} disabled={!canCompose}
              onClick={() => void continueConversation()}>
              {resuming ? <LoaderCircleIcon className="size-4 animate-spin" aria-hidden="true" />
                : <PlayIcon className="size-4 fill-current" aria-hidden="true" />}
              <span>{t(resuming ? "恢复中" : hasUndeliveredAnswers ? "带未送达答复继续"
                : recovery?.kind === "scheduled" ? "立即继续" : "继续")}</span>
            </button>
          ) : (
            <ComposerSendButton action={primarySendAction} alternate={alternateSendAction} labels={sendLabels} keys={sendKeys}
              disabled={!canSend} onSend={send} />
          )}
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
        </ComposerSurface.Host>
        <ComposerSurface.ContextStrip className="composer-footer-bar">
          <div className="composer-footer-left">
            {standalone ? contextControl : null}
            {canOpenWorkspaceDir && !(standalone && contextControl) ? (
              <button type="button" className="composer-footer-pill"
                data-tooltip={t("在 Finder 中打开目录")} data-tooltip-detail={footerWorkspacePath}
                onClick={openWorkspaceDir}>
                <FolderIcon className="size-3" aria-hidden="true" />
                <span>{footerWorkspaceLabel}</span>
              </button>
            ) : standalone && contextControl ? null : (
              <span className="composer-footer-pill is-static" data-tooltip={footerWorkspacePath ?? footerWorkspaceLabel}>
                <FolderIcon className="size-3" aria-hidden="true" />
                <span>{footerWorkspaceLabel}</span>
              </span>
            )}
            {!session && workspaceIsGit && reviewWorkspaceId ? (
              <ComposerCheckoutMenu
                workspaceId={reviewWorkspaceId}
                defaultBranch={workspaceDefaultBranch}
                inheritBaseBranch={normalizedDefaultBaseBranch}
                value={effectiveCheckout}
                disabled={editingLocked || !connected}
                loadBranches={() => rpc<WorkspaceBranchesResult>("workspace.branches", { workspaceId: reviewWorkspaceId }, { quiet: true })}
                onChange={updateCheckout}
              />
            ) : session?.branch ? (
              <button type="button" className="composer-footer-pill composer-footer-branch"
                disabled={!onOpenChanges}
                data-tooltip={onOpenChanges
                  ? (session.baseBranch ? t("查看代码变更（基于 {0}）", session.baseBranch) : t("查看代码变更"))
                  : session.branch}
                onClick={() => onOpenChanges?.()}>
                <GitBranchIcon className="size-3" aria-hidden="true" />
                <span>{session.branch}</span>
              </button>
            ) : session && !session.branch && workspaceIsGit && session.worktreePath ? (
              <button type="button" className="composer-footer-pill"
                disabled={!onOpenChanges}
                data-tooltip={onOpenChanges ? t("查看代码变更（本地目录）") : t("本地目录")}
                onClick={() => onOpenChanges?.()}>
                <FolderIcon className="size-3" aria-hidden="true" />
                <span>{t("本地目录")}</span>
              </button>
            ) : null}
            {showPermissionMenu ? (
              <ComposerPermissionsMenu
                variant="context"
                title={effectivePermissionTitle}
                value={activePermissionValue}
                selectedLabel={effectivePermissionLabel}
                options={permissionOptions}
                hint={permissionHint}
                locked={acpPermissionLocked}
                disabled={permissionMenuDisabled}
                disabledTitle={checkingCodexPermissions ? t("正在获取权限…") : permissionDisabledTitle}
                onChange={handleSelectUnifiedPermission}
              />
            ) : null}
          </div>
          {session ? <ConversationMemoryWarning sessionId={session.id} /> : null}
          {!standalone ? (
            <TodoConversationStatus {...{ session, events, connected, stopping, resuming, recovery }}
              submitting={submitting || sending || optimisticBusy} followupAt={props.followup?.nextRunAt ?? props.followupAt} />
          ) : null}
        </ComposerSurface.ContextStrip>
      </ComposerSurface.Shell>
    </div>
    {draftPreviewImage ? (
      <DraftImageLightbox file={draftPreviewImage} onClose={() => setDraftPreviewImage(undefined)} />
    ) : null}
    </div>
  );
}

function DraftAttachmentCard({ file, disabled, onPreview, onRemove }: {
  file: File;
  disabled: boolean;
  onPreview: () => void;
  onRemove: () => void;
}) {
  const [src, setSrc] = useState<string>();
  const isImage = isPreviewableImageFile(file);
  useEffect(() => {
    if (!isImage) return;
    const url = URL.createObjectURL(file);
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [file, isImage]);

  if (isImage && src) {
    return (
      <li className="composer-attachment-card is-image">
        <button type="button" className="composer-attachment-thumb"
          data-tooltip={t("查看附件 {0}", file.name)} aria-label={t("查看附件 {0}", file.name)}
          onClick={onPreview}>
          <img src={src} alt={file.name} />
        </button>
        <button type="button" className="composer-attachment-remove" disabled={disabled}
          data-tooltip={t("移除 {0}", file.name)} aria-label={t("移除 {0}", file.name)} onClick={onRemove}>
          <span aria-hidden="true">×</span>
        </button>
      </li>
    );
  }

  return (
    <li className="composer-attachment-card">
      <span className="composer-attachment-kind" aria-hidden="true">📄</span>
      <span className="composer-attachment-name" data-tooltip={file.name} data-tooltip-overflow="">{file.name}</span>
      <span className="composer-attachment-size">{formatAttachmentBytes(file.size)}</span>
      <button type="button" className="composer-icon-button" disabled={disabled}
        data-tooltip={t("移除 {0}", file.name)} aria-label={t("移除 {0}", file.name)} onClick={onRemove}>
        <span aria-hidden="true">×</span>
      </button>
    </li>
  );
}

function DraftImageLightbox({ file, onClose }: { file: File; onClose: () => void }) {
  const [src, setSrc] = useState<string>();

  useEffect(() => {
    const url = URL.createObjectURL(file);
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);

  return (
    <ModalBackdrop onClose={onClose} initialFocus="button">
      <div className="t3-portal composer-image-lightbox" role="dialog" aria-modal="true" aria-label={file.name}
        tabIndex={-1}>
        <header>
          <span className="composer-image-lightbox-title" data-tooltip={file.name} data-tooltip-overflow="">
            {file.name} <small>{formatAttachmentBytes(file.size)}</small>
          </span>
          <button type="button" className="ghost-button" onClick={onClose}>{t("关闭")}</button>
        </header>
        {src ? <img src={src} alt={file.name} /> : null}
      </div>
    </ModalBackdrop>
  );
}

type ConversationApprovalProps = {
  session: Session;
  events?: SessionEvent[];
  requester?: string;
  busy?: boolean;
  onApprove: (
    session: Session,
    approvalId: string,
    decision: string,
    content?: Record<string, unknown>,
  ) => void | Promise<void | boolean>;
};

export function ConversationApproval(props: ConversationApprovalProps) {
  const { session, events } = props;
  const pending = session.pendingApproval;
  if (!pending || isInteractionResolved(events, session.id, pending.id, "approval")) return null;
  return <PendingConversationApproval key={`${session.id}:${pending.id}`} pending={pending} {...props} />;
}

function PendingConversationApproval({ session, pending, requester, busy, onApprove }: ConversationApprovalProps & {
  pending: NonNullable<Session["pendingApproval"]>;
}) {
  const { connection } = useApp();
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [failed, setFailed] = useState(false);
  const [failureMessage, setFailureMessage] = useState<string>();
  const approvalInFlight = useRef(false);
  const disabled = connection !== "online" || submitting || submitted || busy;

  async function decide(decision: string, content?: Record<string, unknown>) {
    if (disabled || approvalInFlight.current) return;
    approvalInFlight.current = true;
    setSubmitting(true);
    setFailed(false);
    setFailureMessage(undefined);
    try {
      // Legacy handlers can handle an RPC error internally and return void.
      if (await onApprove(session, pending.id, decision, content) === true) setSubmitted(true);
    } catch (error) {
      setFailed(true);
      setFailureMessage(error instanceof Error && error.message ? error.message : undefined);
    } finally {
      approvalInFlight.current = false;
      setSubmitting(false);
    }
  }

  return (
    <ApprovalBanner
      pending={pending}
      requester={requester}
      runtime={session.runtime}
      disabled={Boolean(disabled)}
      submitting={submitting}
      submitted={submitted}
      failed={failed}
      errorMessage={failureMessage}
      online={connection === "online"}
      onDecide={(decision, content) => void decide(decision, content)}
    />
  );
}

export function TodoConversationControls({
  agents,
  sessions,
  current,
  busy,
  onSelectSession,
  onNewSession,
  startBlock,
  onArchive,
  onPromoteWorkspace,
  onOpenChanges,
}: {
  agents: Agent[];
  sessions: Session[];
  current: Session | undefined;
  busy: boolean;
  onSelectSession: (session: Session) => void;
  onNewSession: (agentId: string) => void;
  startBlock?: string;
  onArchive: (session: Session) => void;
  onPromoteWorkspace?: (session: Session) => void;
  onOpenChanges?: () => void;
}) {
  const sessionsId = useId();
  const sessionsMenu = useRef<HTMLDivElement>(null);
  const agentName = (session: Session) => sessionAgentName(session, agents);
  const newSessionAgents = activeAgents(agents);
  const orderedSessions = [...sessions].sort((a, b) => Number(a.status === "archived") - Number(b.status === "archived"));
  const toolActions: ConversationToolAction[] = [];
  if (current) {
    const idle = !canStopConversation(current) && !current.pendingApproval;
    if (onPromoteWorkspace) {
      toolActions.push({ label: t("转为项目…"), disabled: busy || !idle, onSelect: () => onPromoteWorkspace(current) });
    }
    toolActions.push({ label: t("复制会话 ID"), onSelect: () => void navigator.clipboard.writeText(current.id) });
    if (current.status !== "archived" && idle) {
      toolActions.push({ label: t("归档会话"), disabled: busy, onSelect: () => onArchive(current) });
    }
  }

  return (
    <div className="todo-session-toolbar" role="group" aria-label={t("Todo 会话")}>
      {orderedSessions.length > 0 ? (
        <>
          <button type="button" className="ghost-button todo-session-trigger" popoverTarget={sessionsId}
            disabled={busy} aria-label={current ? t("切换会话 · {0} · {1} 段", agentName(current), sessions.length)
              : t("切换会话 · {0} 段", sessions.length)}
            data-tooltip={current ? `${agentName(current)} · ${t("{0} 段会话", sessions.length)}` : t("切换会话 · {0} 段", sessions.length)}>
            <span>{current ? agentName(current) : t("会话")}</span>
            <span className="todo-session-count" aria-hidden="true">{sessions.length}</span>
            <ChevronDownIcon className="size-3 opacity-60 shrink-0" aria-hidden="true" />
          </button>
          <div ref={sessionsMenu} id={sessionsId} popover="auto" role="group" aria-label={t("Todo 会话列表")}
            className="choice-popover todo-conversation-popover todo-session-list">
            {orderedSessions.map((session) => (
              <button key={session.id} type="button" aria-current={session.id === current?.id || undefined} onClick={() => {
                sessionsMenu.current?.hidePopover();
                onSelectSession(session);
              }}>
                <span className="todo-session-option">
                  <span>{agentName(session)}</span>
                  <span className="todo-session-state" data-status={session.status}>{t(sessionStatusLabel[session.status])}</span>
                </span>
                <span className="todo-session-time">{runtimeLabel[session.runtime]} · {dateTime(session.createdAt)}</span>
              </button>
            ))}
          </div>
        </>
      ) : null}
      <div className="todo-conversation-controls">
        <ChoiceSelect<string> className="todo-new-session" aria-label={t("新会话")}
          value="" emptyLabel={t("新会话")} disabled={busy || Boolean(startBlock) || newSessionAgents.length === 0}
          options={[
            { value: "", label: t("选择 Agent 预设"), disabled: true },
            ...newSessionAgents.map((agent) => ({ value: agent.id, label: `${agent.name} · ${runtimeLabel[agent.runtime]}` })),
          ]}
          onChange={onNewSession} />
        {current ? <ConversationOverview key={current.id} session={current} onOpenChanges={onOpenChanges} actions={toolActions} /> : null}
      </div>
    </div>
  );
}

export function TodoConversation({
  session,
  events,
  pendingApprovalId,
  emptyTitle,
  emptyContent,
  ...actions
}: {
  session: Session | undefined;
  events: SessionEvent[] | undefined;
  pendingApprovalId: string | undefined;
  emptyTitle: string;
  emptyContent?: ReactNode;
} & Pick<SessionConversationProps, "onEditMessage" | "onForkMessage" | "onQuote" | "targetSeq" | "targetRequest" | "pendingSendAt" | "workProgressEnabled">) {
  const conversationEvents = useMemo(() => {
    if (!pendingApprovalId) return events;
    // The actionable request is already shown above the composer.
    return events?.filter((event, index) => {
      if (event.kind === "question_requested" && replacedByNativeForm(event, events[index + 1])) return false;
      return event.kind !== "approval_requested" ||
        (event.data as { id?: string } | null)?.id !== pendingApprovalId;
    });
  }, [events, pendingApprovalId]);
  if (!session) {
    return emptyContent ? <>{emptyContent}</> : (
      <div className="todo-empty-conversation"><h2>{emptyTitle}</h2></div>
    );
  }

  return (
    <SessionConversation
      sessionId={session.id}
      session={session}
      events={conversationEvents}
      {...actions}
    />
  );
}
