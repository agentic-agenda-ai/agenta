import {
  Archive, ArchiveRestore, ArrowLeft, CalendarClock, CalendarDays, Check, ChevronDown, CircleAlert,
  CircleCheck, CircleDashed, CirclePlay, ClipboardCheck, ClipboardList, Clock3, Copy, Ellipsis,
  FileText, Flag, GitCompare, History, Layers, Link2, ListChecks, MessageCircle, MessageCircleQuestion, Network,
  NotebookText, Pencil, Play, RotateCcw, ShieldCheck, Square, Trash2, X,
} from "lucide-react";
import { projectName, todoProject } from "../lib/personalProjects";
import { useAddWorkspace } from "../lib/useAddWorkspace";
import { TodoCopyActions } from "./TodoCopyActions";
import { t } from "../lib/i18n";
import { activeAgents, agentNameForId, agentOptionLabel, groupNameForId, groupOptionLabel, latestSessionAgentSnapshot, latestSessionGroupSnapshot, sessionAgentName, sessionAgentState } from "../lib/entityLifecycle";
import { useCallback, useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type KeyboardEvent, type SetStateAction } from "react";
import type {
  Priority,
  PendingAction,
  RenameSessionParams,
  ResolveActionParams,
  RuntimeKind,
  Session,
  SessionCheckoutMode,
  SessionDiff,
  SessionFinishParams,
  SessionFinishResult,
  Todo,
  TodoStatus,
  UpdateTodoParams,
  Workspace,
} from "../protocol";
import { useApp } from "../state";
import {
  clockTime,
  dateTime,
  followupLabel,
  formatNeedsMeReason,
  groupAllowsWorkspace,
  priorityLabel,
  quadrantLabel,
  runtimeLabel,
  sessionStatusLabel,
  sourceLabel,
  todoStatusLabel,
} from "../lib/format";
import { localDateTimeInput } from "../lib/schedule";
import { needsQuestionHistory, runtimeCapabilities } from "../lib/runtimeCapabilities";
import { readUndeliveredQuestionAnswers } from "../lib/undeliveredAnswers";
import { draftDoneWhen, isAutoDoneWhen, priorityToQuadrant, summarizeTodoTitle } from "../lib/todos";
import { copyTextWithFeedback } from "../lib/clipboard";
import { todoHandoffMarkdown } from "../lib/todoHandoff";
import {
  compareTodoRequests, isChiefReviewActive, isRestartAttention, isTurnOutcome, sessionTurnOutcome,
  todoDependentIds, todoSessionFollowupDetails, type TodoNextStep,
} from "../lib/todoLifecycle";
import { reviewTeamProgress, todoDeleteConfirmation, todoStepInfo } from "../lib/todoPresentation";
import { TodoStageIcon, TodoStepIcon, TodoTurnResult } from "./TodoList";
import { useAutoMarkSessionRead, useAutoMarkTodoCompletionRead } from "../lib/notifications";
import {
  compareDraftIds,
  conversationTabKey,
  readActiveDraftId,
  readClosedSessionTabs,
  readOpenedMemberTabs,
  writeActiveDraftId,
  writeClosedSessionTabs,
  writeOpenedMemberTabs,
  type ConversationTab,
} from "../lib/conversation-tabs";
import { latestRestartRecoveryPhase } from "../lib/conversationRecovery";
import { ConversationArtifactWorkspace, useConversationTabs } from "./ConversationArtifacts";
import { SessionAgentContinuation } from "./SessionAgentContinuation";
import { PendingQuestionBanner } from "./ConversationInteraction";
import { ConversationOverview } from "./ConversationOverview";
import { Markdown } from "./Markdown";
import { MarkdownField } from "./MarkdownField";
import { sessionTurnActive } from "./StandaloneSessionActions";
import { canStopConversation, ConversationApproval, ConversationComposer, ConversationIdentity, TodoConversation, type ComposerSendInput, type DraftConversationTarget } from "./TodoConversation";
import { findPendingQuestions, getQuestionDelivery, isActionableBlockingQuestion } from "./conversation-composer-state";
import type { ConversationPromptHandle } from "./ConversationPrompt";
import type { DraftCheckoutChoice } from "./chat/ComposerCheckoutMenu";
import { CheckoutModeField } from "./CheckoutModeField";
import { canPromoteDirectory, PromoteConversationDialog } from "./ConversationFiles";
import { DraftHero, DraftMemoryHint } from "./chat/DraftHero";
import { selectSessionInjectedMemories } from "../lib/memoryContext";
import { Avatar, EmptyState, Modal } from "./ui";
import { AgentFormModal } from "./AgentsView";
import { AddAgentIcon, AddDirectoryIcon, AddGroupIcon, AgentBadge, GroupBadge, UnsetIcon, WorkspaceBadge } from "./choiceIcons";
import { ChoiceSelect } from "./ChoiceControls";
import { GroupFormModal } from "./GroupsView";
import { MultiChoicePicker } from "./MultiChoicePicker";
import {
  conversationDraftKey,
  parseConversationDraftKey,
  setConversationDraft,
  useDraftIndexReady,
  useDraftKeys,
} from "../lib/conversation-drafts";
import { useConversationActions } from "./useConversationActions";
import type { MessageTarget } from "./ConversationSearch";
import { SessionChangesPanel, reviewReference } from "./SessionChangesPanel";
import { RoutinesView } from "./RoutinesView";
import { TodoBackgroundRuns } from "./TodoBackgroundRuns";
import { TodoMemory } from "./TodoMemory";
import { TodoApprovals, todoActionCardId } from "./TodoApprovals";
import { TodoTeam } from "./TodoTeam";
import { assignmentOrigin, delegationOrigin, isAssignmentClosed } from "../lib/teamTasks";
import { TodoDelegations } from "./TodoDelegations";
import { TodoPullRequests, todoPullRequestUrl } from "./TodoPullRequests";
import { externalConversationUrl } from "../lib/conversation-links";
import "./todo-detail.css";

type Tab = "overview" | "relationships" | "plan" | "sessions" | "diff" | "followups" | "memory";
type EvidenceLocation = { sessionId: string; tab: "overview" | "memory" | "followups"; focusId: string };

const statusOptions: TodoStatus[] = [
  "unscheduled",
  "ready",
  "in_progress",
  "needs_me",
  "blocked",
  "done",
  "archived",
];

const priorityOptions: Priority[] = ["low", "medium", "high", "urgent"];

type StoredTodoDraftSettings = {
  agents?: Record<string, string>;
  overrides?: Record<string, DraftConversationTarget>;
  checkouts?: Record<string, DraftCheckoutChoice>;
};

const todoDraftSettingsPrefix = "agenta:todo-draft-settings:v1:";

function readTodoDraftSettings(todoId: string): StoredTodoDraftSettings {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(`${todoDraftSettingsPrefix}${todoId}`) ?? "null");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const stored = parsed as StoredTodoDraftSettings;
    const record = <T,>(value: unknown): Record<string, T> | undefined =>
      value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, T> : undefined;
    return {
      agents: record<string>(stored.agents),
      overrides: record<DraftConversationTarget>(stored.overrides),
      checkouts: record<DraftCheckoutChoice>(stored.checkouts),
    };
  } catch {
    return {};
  }
}

function writeTodoDraftSettings(todoId: string, settings: StoredTodoDraftSettings): void {
  try {
    const hasEntries = Object.values(settings).some((entries) => entries && Object.keys(entries).length > 0);
    if (!hasEntries) {
      localStorage.removeItem(`${todoDraftSettingsPrefix}${todoId}`);
      return;
    }
    localStorage.setItem(`${todoDraftSettingsPrefix}${todoId}`, JSON.stringify(settings));
  } catch {
    // Draft settings are a convenience; storage failures must not block composing.
  }
}

function omitKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record;
  const { [key]: _, ...rest } = record;
  return rest;
}

function pickKeys<T>(record: Record<string, T>, keys: ReadonlySet<string>): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([key]) => keys.has(key)));
}

function openingTab(
  todo: Todo,
  nextStep: TodoNextStep | undefined,
  sessionId: string | null,
  hasActiveSession = false,
  hasUnreadSession = false,
): Tab {
  if (sessionId) return "sessions";
  if (nextStep?.kind === "approval" && nextStep.sessionId) return "sessions";
  if (todo.status === "done" && !todo.completionUnread && hasUnreadSession) return "sessions";
  if (todo.status === "done" || todo.status === "archived" || nextStep?.kind === "prerequisite" ||
      (nextStep && "actionId" in nextStep && nextStep.actionId)) return "overview";
  if (nextStep?.kind === "followup") return "followups";
  if (!hasActiveSession || (todo.status === "blocked" && nextStep?.kind === "attention")) return "overview";
  if (!nextStep && (todo.status === "unscheduled" || todo.status === "ready")) return "overview";
  return "sessions";
}

function focusEvidence(id: string) {
  requestAnimationFrame(() => {
    const target = document.getElementById(id);
    if (!target) return;
    const history = target.closest("details");
    if (history) history.open = true;
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: "nearest" });
  });
}

function navigateButtons(event: KeyboardEvent<HTMLDivElement>, vertical = false) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:enabled"));
  const index = buttons.indexOf(event.target as HTMLButtonElement);
  if (!buttons.length) return;
  let next: number;
  switch (event.key) {
    case "Home": next = 0; break;
    case "End": next = buttons.length - 1; break;
    case vertical ? "ArrowUp" : "ArrowLeft": next = index <= 0 ? buttons.length - 1 : index - 1; break;
    case vertical ? "ArrowDown" : "ArrowRight": next = (index + 1) % buttons.length; break;
    default: return;
  }
  event.preventDefault();
  buttons[next].focus();
}

function planIcon(status: string) {
  if (status === "done") return { className: "done", Icon: Check };
  if (status === "running") return { className: "running", Icon: CirclePlay };
  if (status === "blocked" || status === "failed") return { className: "waiting", Icon: CircleAlert };
  return { className: "", Icon: CircleDashed };
}

export function TodoDetail({
  todo,
  requestedTab,
  nextStep,
  selectedSessionId,
  setSelectedSessionId,
  conversationRequest,
  followNextStep,
  onApprove,
  onResolveAction,
  onSessionProject,
  messageTarget,
  onForkedConversation,
  onOpenTodo,
  onOpenSharedCopy,
  onManageMemories,
}: {
  todo: Todo;
  requestedTab?: "overview" | "followups";
  nextStep?: TodoNextStep;
  selectedSessionId: string | null;
  setSelectedSessionId: Dispatch<SetStateAction<string | null>>;
  conversationRequest: number;
  followNextStep: boolean;
  onApprove: (
    session: Session,
    approvalId: string,
    decision: string,
    content?: Record<string, unknown>,
  ) => void | Promise<void | boolean>;
  onResolveAction: (action: PendingAction, params: ResolveActionParams) => Promise<PendingAction>;
  onSessionProject?: (workspace: Workspace, sessionId: string) => void;
  messageTarget?: MessageTarget & { request: number };
  onForkedConversation?: (session: Session) => void;
  onOpenTodo?: (todo: Todo, sessionId?: string) => void;
  onOpenSharedCopy?: (spaceId: string, projectId: string, todoId: string) => void;
  onManageMemories?: () => void;
}) {
  const { bootstrap, connection, rpc, refresh, loadEvents, eventsBySession, toast } = useApp();
  const [tab, setTab] = useState<Tab>(() =>
    requestedTab ?? openingTab(
      todo,
      nextStep,
      selectedSessionId,
      (bootstrap?.sessions ?? []).some((entry) => entry.todoId === todo.id && entry.status !== "archived"),
      (bootstrap?.sessions ?? []).some((entry) => entry.todoId === todo.id && entry.status !== "archived" && entry.unread),
    ));
  const [recentSessions, setRecentSessions] = useState<Session[]>([]);
  const [deletedSessionIds, setDeletedSessionIds] = useState<string[]>([]);
  const draftKeys = useDraftKeys();
  const draftIndexReady = useDraftIndexReady();
  const [initialDraftSettings] = useState(() => readTodoDraftSettings(todo.id));
  const [draftAgents, setDraftAgents] = useState<Record<string, string>>(() => initialDraftSettings.agents ?? {});
  const [draftTargets, setDraftTargets] = useState<Record<string, { runtime?: RuntimeKind; modelId?: string }>>({});
  const [draftOverrides, setDraftOverrides] = useState<Record<string, DraftConversationTarget>>(
    () => initialDraftSettings.overrides ?? {},
  );
  const [draftCheckouts, setDraftCheckouts] = useState<Record<string, DraftCheckoutChoice>>(
    () => initialDraftSettings.checkouts ?? {},
  );
  const [draftRestoreSettled, setDraftRestoreSettled] = useState(false);
  const [rememberedDraftId] = useState(() => readActiveDraftId(todo.id));
  const [historySessionId, setHistorySessionId] = useState<string | null>(null);
  const [evidence, setEvidence] = useState<EvidenceLocation>();
  const [transcriptError, setTranscriptError] = useState<string>();
  const [transcriptRetry, retryTranscript] = useState(0);
  const [creating, setCreating] = useState(false);
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [projectSession, setProjectSession] = useState<Session>();
  const [loadedDiff, setDiff] = useState<SessionDiff | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [diffNonce, setDiffNonce] = useState(0);
  const [confirmMerge, setConfirmMerge] = useState<"local" | "remote" | null>(null);
  const [finishing, setFinishing] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [worktreeError, setWorktreeError] = useState<string>();
  const [finishResult, setFinishResult] = useState<SessionFinishResult | null>(null);
  const [updating, setUpdating] = useState(false);
  const [updateError, setUpdateError] = useState<string>();
  const [actionInFlight, setActionInFlight] = useState(false);
  const [resumingSessionId, setResumingSessionId] = useState<string>();
  const editButton = useRef<HTMLButtonElement>(null);
  const detailBody = useRef<HTMLDivElement>(null);
  const moreId = useId();
  const moreButton = useRef<HTMLButtonElement>(null);
  const composeRef = useRef<ConversationPromptHandle>(null);
  const returnFromHistory = useRef<HTMLButtonElement>(null);
  const focusBackButtonRef = useRef(false);
  const updatingTodo = useRef(false);
  const mounted = useRef(false);
  const title = summarizeTodoTitle(todo.title);
  const fullTitle = todo.title.trim();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [titleClipped, setTitleClipped] = useState(false);
  const showFullTitle = (title !== fullTitle || titleClipped) && !todo.description.includes(fullTitle);
  useLayoutEffect(() => {
    const heading = headingRef.current;
    if (!heading || tab !== "overview") return;
    const measure = () => setTitleClipped(heading.scrollWidth > heading.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(heading);
    return () => observer.disconnect();
  }, [tab, fullTitle]);

  const sessions = useMemo(() => {
    const byId = new Map<string, Session>();
    for (const entry of bootstrap?.sessions ?? []) {
      if (entry.todoId === todo.id && !deletedSessionIds.includes(entry.id)) {
        byId.set(entry.id, entry);
      }
    }
    for (const entry of recentSessions) {
      if (entry.todoId !== todo.id || deletedSessionIds.includes(entry.id)) continue;
      const existing = byId.get(entry.id);
      if (!existing || entry.updatedAt > existing.updatedAt) byId.set(entry.id, entry);
    }
    return [...byId.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }, [bootstrap?.sessions, deletedSessionIds, recentSessions, todo.id]);
  const sessionFollowupDetails = useMemo(
    () => todoSessionFollowupDetails(todo, sessions, bootstrap?.routines ?? []),
    [todo, sessions, bootstrap?.routines],
  );
  const sessionFollowups = useMemo(
    () => new Map([...sessionFollowupDetails.entries()].map(([id, detail]) => [id, detail.nextRunAt])),
    [sessionFollowupDetails],
  );
  const allAgents = bootstrap?.agents ?? [];
  const allGroups = bootstrap?.groups ?? [];
  const progress = todo.progressReport;
  const progressAgent = progress && allAgents.find((agent) => agent.id === progress.agentId);
  const progressSession = progress && sessions.find((session) => session.id === progress.sessionId);
  const progressAgentName = progress
    ? (progressAgent ? agentOptionLabel(progressAgent)
      : progressSession ? sessionAgentName(progressSession, allAgents)
        : agentNameForId(progress.agentId, allAgents, latestSessionAgentSnapshot(progress.agentId, sessions).name))
    : undefined;
  const currentSessions = useMemo(
    () => sessions.filter((session) => session.status !== "archived"),
    [sessions],
  );
  const questionHistoryTurns = useRef(new Map<string, string | null>());
  const sortedActiveSessions = useMemo(
    () => [...currentSessions].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)),
    [currentSessions],
  );
  const sortedAllSessions = useMemo(
    () => [...sessions].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)),
    [sessions],
  );
  const archivedSessions = useMemo(
    () => sortedAllSessions.filter((session) => session.status === "archived"),
    [sortedAllSessions],
  );
  const todoDraftIds = useMemo(() => {
    const ids = new Set<string>();
    for (const key of draftKeys) {
      const parsed = parseConversationDraftKey(key);
      if (parsed?.scope === "todo" && parsed.todoId === todo.id) ids.add(parsed.draftId ?? "draft-1");
    }
    return [...ids].sort(compareDraftIds);
  }, [draftKeys, todo.id]);
  const todoDraftKeyFor = useCallback(
    (draftId: string): string => {
      const scoped = conversationDraftKey("todo", `${todo.id}:${draftId}`);
      if (draftId !== "draft-1") return scoped;
      const legacy = conversationDraftKey("todo", todo.id);
      if (draftKeys.has(scoped)) return scoped;
      if (draftKeys.has(legacy)) return legacy;
      return sortedActiveSessions.length === 0 ? legacy : scoped;
    },
    [draftKeys, sortedActiveSessions.length, todo.id],
  );
  const settleDraftRestore = useCallback(() => {
    setDraftRestoreSettled(true);
  }, []);
  const forgetRememberedDraft = useCallback(() => writeActiveDraftId(todo.id, undefined), [todo.id]);
  const archived = todo.status === "archived";
  const closed = archived || todo.status === "done";
  const online = connection === "online";
  const prerequisites = (todo.prerequisiteIds ?? []).map((id) => ({
    id, task: bootstrap?.todos.find((entry) => entry.id === id),
  }));
  const blocker = prerequisites.find(({ task }) => task?.status !== "done");
  const startBlock = blocker?.task
    ? t("等待前置 Todo 完成：{0}", summarizeTodoTitle(blocker.task.title))
    : blocker ? t("前置 Todo 不可用，无法确认已完成") : undefined;
  const todoRequests = (bootstrap?.pendingActions ?? []).filter((action) => action.todoId === todo.id);
  const pendingRequests = todoRequests.filter((action) => action.status === "pending").sort(compareTodoRequests);
  const showingReview = !closed && pendingRequests.some((action) => action.action.kind === "todoComplete");
  const teamProgress = showingReview && reviewTeamProgress(todo, currentSessions);
  const stoppableSessions = currentSessions.filter((session) =>
    canStopConversation(session) && !isAssignmentClosed(session.assignment));
  const running = stoppableSessions.length > 0;
  // A session has at most one pending request. Different runtimes can reuse an approval ID.
  const runtimeApprovals = currentSessions.filter((session) =>
    session.pendingApproval && !isAssignmentClosed(session.assignment));
  const runtimeApproval = runtimeApprovals[0];
  const restartAttention = isRestartAttention(todo.needsMeReason);
  const stageAction = nextStep && "actionId" in nextStep
    ? pendingRequests.find((action) => action.id === nextStep.actionId) : undefined;
  const stageSessionId = stageAction?.sessionId ?? (nextStep && "sessionId" in nextStep ? nextStep.sessionId : undefined);
  const stageSession = sessions.find((session) => session.id === stageSessionId);
  const attentionSession = nextStep?.kind === "attention" && stageSession?.status !== "archived" &&
    !isAssignmentClosed(stageSession?.assignment) ? stageSession : undefined;
  const attentionSessionIds = useMemo(() => {
    const ids = new Set<string>();
    const closedSessionIds = new Set(currentSessions
      .filter((session) => isAssignmentClosed(session.assignment))
      .map((session) => session.id));
    for (const action of pendingRequests) {
      if (action.action.kind === "askUser" && action.sessionId && !closedSessionIds.has(action.sessionId)) {
        ids.add(action.sessionId);
      }
    }
    for (const session of currentSessions) {
      if (isAssignmentClosed(session.assignment)) continue;
      const events = eventsBySession[session.id];
      if (!events) continue;
      const questions = findPendingQuestions(events, session);
      if (questions.some((question) =>
        isActionableBlockingQuestion(question, session) || getQuestionDelivery(question) === "steer_or_message")) {
        ids.add(session.id);
      }
    }
    return ids;
  }, [currentSessions, eventsBySession, pendingRequests]);
  const questionSession = currentSessions.find((session) => attentionSessionIds.has(session.id));
  const unreadSessions = currentSessions.filter((session) => session.unread && !isAssignmentClosed(session.assignment));
  const runningBlock = running ? t("当前回合结束后可用") : undefined;
  const approvalBlock = runtimeApproval || pendingRequests.some((action) => action.action.kind !== "todoComplete")
    ? t("处理审批后可用") : runningBlock;
  const closureBlock = pendingRequests.length > 0 || runtimeApproval
    ? t("请先处理待审批或待验收的请求。") : runningBlock;
  const activeSession = currentSessions.find((session) => session.id === selectedSessionId) ??
    runtimeApproval ??
    attentionSession ??
    questionSession ??
    (currentSessions.some((s) => s.assignment)
      ? sortedActiveSessions.find((s) => !s.assignment && s.agentId === allGroups.find((g) => g.id === todo.groupId)?.leadAgentId)
      : undefined) ??
    stoppableSessions[0] ??
    (closed ? unreadSessions[0] : undefined) ??
    (stageSession?.status !== "archived" ? stageSession : undefined) ??
    unreadSessions[0] ?? sortedActiveSessions[0];
  const activeSessionId = activeSession?.id;
  const historySession = sessions.find((session) =>
    session.status === "archived" && session.id === (historySessionId ?? selectedSessionId));
  const evidenceSession = evidence && bootstrap?.sessions.find((session) => session.id === evidence.sessionId);
  const initialTabSessionId = archived ? sortedAllSessions[0]?.id : (selectedSessionId ?? activeSessionId);
  const sessionTabs = useConversationTabs(initialTabSessionId, { memoryKey: todo.id });
  const [closedSessionIds, setClosedSessionIds] = useState<ReadonlySet<string>>(
    () => readClosedSessionTabs(todo.id),
  );
  const [openedMemberIds, setOpenedMemberIds] = useState<ReadonlySet<string>>(
    () => readOpenedMemberTabs(todo.id),
  );
  const leadIds = useMemo(() => new Set(currentSessions.flatMap((session) => {
    const lead = assignmentOrigin(session, currentSessions);
    return lead ? [lead.id] : [];
  })), [currentSessions]);
  const restoredUtilityApplied = useRef(false);
  const [utilityRestoreSettled, setUtilityRestoreSettled] = useState(false);
  const explicitSessionTarget = Boolean(
    selectedSessionId
    || (messageTarget?.sessionId && sessions.some((session) => session.id === messageTarget.sessionId)),
  );
  const pendingInteraction = Boolean(
    runtimeApproval
    || questionSession
    || pendingRequests.some((action) => action.action.kind !== "todoComplete")
    || (attentionSession && ["等待回答：", "待回答："].some((prefix) => todo.needsMeReason?.trim().startsWith(prefix))),
  );
  const canRestoreUtilityPreview = !explicitSessionTarget && !pendingInteraction;
  const activeTab = sessionTabs.active;
  const activeDraftId = !archived && activeTab?.kind === "draft" ? activeTab.draftId : undefined;
  const activeTabSession = activeTab && activeTab.kind !== "draft"
    ? sessions.find((entry) => entry.id === activeTab.sessionId)
    : undefined;
  const currentConversation = activeDraftId
    ? undefined
    : (tab === "sessions" ? activeTabSession ?? activeSession : activeSession);
  const displayedSession = evidenceSession ?? historySession ?? currentConversation ?? (archived ? sortedAllSessions[0] : undefined);
  const displayedSessionId = displayedSession?.id;
  // An automatic attention tab can disappear on read. An explicitly opened tab stays until closed.
  const collapsedSessionIds = useMemo(() => {
    const ids = new Set<string>();
    for (const session of sessions) {
      if (session.id === displayedSessionId || openedMemberIds.has(session.id) || !assignmentOrigin(session, sessions)) continue;
      if (session.pendingApproval || session.status === "waiting_approval" || attentionSessionIds.has(session.id)) continue;
      if (draftKeys.has(conversationDraftKey("session", session.id))) continue;
      if (!isAssignmentClosed(session.assignment)) {
        const outcome = sessionTurnOutcome(session);
        if (outcome === "failed" || outcome === "interrupted" || session.unread) continue;
      }
      ids.add(session.id);
    }
    return ids;
  }, [attentionSessionIds, displayedSessionId, draftKeys, openedMemberIds, sessions]);
  const sessionPendingQuestions = useMemo(
    () =>
      displayedSession && !isAssignmentClosed(displayedSession.assignment)
        ? pendingRequests.filter(
            (action) => action.action.kind === "askUser" && action.sessionId === displayedSession.id,
          )
        : [],
    [displayedSession, pendingRequests],
  );
  const otherPendingRequests = useMemo(() => {
    return pendingRequests.filter(
      (action) => !isChiefReviewActive(action) &&
        !(action.action.kind === "askUser" && action.sessionId === displayedSession?.id),
    );
  }, [displayedSession, pendingRequests]);
  const otherQuestionSession = useMemo(() => {
    const first = otherPendingRequests[0];
    if (!first || first.action.kind !== "askUser") return undefined;
    return currentSessions.find((session) => session.id === first.sessionId);
  }, [currentSessions, otherPendingRequests]);
  const readOnly = Boolean(archived || evidenceSession || historySession);
  const displayedAssignment = displayedSession?.assignment;
  const displayedAssignmentClosed = isAssignmentClosed(displayedAssignment);
  // Read-only evidence keeps its own previews, without remounting the page
  // that owns the return focus, approval draft or background run list.
  const reviewSession = tab === "sessions" ? evidenceSession ?? historySession : undefined;
  const reviewTabs = useConversationTabs(reviewSession?.id);
  useLayoutEffect(() => reviewTabs.reset(), [reviewSession?.id, reviewTabs.reset]);
  const diff = loadedDiff?.sessionId === displayedSessionId ? loadedDiff : null;
  const openChanges = displayedSession?.worktreePath
    ? () => {
        if (tab === "sessions" && !reviewSession) sessionTabs.open({ kind: "changes", sessionId: displayedSession.id });
        else setTab("diff");
      }
    : undefined;
  const draftAgentChoice = activeDraftId ? (draftAgents[activeDraftId] ?? "") : "";
  const composerKey = currentConversation
    ? conversationDraftKey("session", currentConversation.id)
    : activeDraftId
      ? todoDraftKeyFor(activeDraftId)
      : conversationDraftKey("todo", todo.id);
  const actions = useConversationActions(displayedSession, displayedSessionId ? eventsBySession[displayedSessionId] : undefined,
    !readOnly && !displayedAssignmentClosed, readOnly ? undefined : onForkedConversation);
  const events = actions.visible;
  const group = allGroups.find((entry) => entry.id === todo.groupId);
  const delegationParent = bootstrap?.todos.find((entry) => entry.id === todo.parentId);
  const assignee = allAgents.find((entry) => entry.id === todo.assigneeAgentId);
  const lead = allAgents.find((entry) => entry.id === group?.leadAgentId);
  const groupLabel = group
    ? groupOptionLabel(group)
    : groupNameForId(todo.groupId, allGroups, todo.groupId ? latestSessionGroupSnapshot(todo.groupId, sessions) : undefined);
  const assigneeLabel = todo.assigneeAgentId
    ? (assignee ? agentOptionLabel(assignee)
      : agentNameForId(todo.assigneeAgentId, allAgents, latestSessionAgentSnapshot(todo.assigneeAgentId, sessions).name))
    : undefined;
  const leadLabel = group?.leadAgentId
    ? (lead ? agentOptionLabel(lead)
      : agentNameForId(group.leadAgentId, allAgents, latestSessionAgentSnapshot(group.leadAgentId, sessions).name))
    : undefined;
  const groupMemberIds = useMemo(() => {
    if (!group) return null;
    const ids = new Set<string>([group.leadAgentId]);
    for (const entry of bootstrap?.memberships ?? []) {
      if (entry.groupId === group.id) ids.add(entry.agentId);
    }
    if (todo.assigneeAgentId) ids.add(todo.assigneeAgentId);
    return ids;
  }, [bootstrap?.memberships, group, todo.assigneeAgentId]);
  const composerAgents = useMemo(() => {
    const all = activeAgents(bootstrap?.agents ?? []);
    if (!groupMemberIds || !group) return all;
    return all
      .filter((agent) => groupMemberIds.has(agent.id))
      .sort((a, b) => Number(b.id === group.leadAgentId) - Number(a.id === group.leadAgentId));
  }, [bootstrap?.agents, group, groupMemberIds]);
  const draftAgent = (draftAgentChoice ? composerAgents.find((entry) => entry.id === draftAgentChoice) : undefined)
    ?? (assignee && !assignee.archived ? assignee : undefined)
    ?? (lead && !lead.archived ? lead : undefined)
    ?? composerAgents[0]
    ?? activeAgents(bootstrap?.agents ?? []).find((entry) => entry.id === bootstrap?.settings.defaultAgentId);
  const draftTargetSlot = activeDraftId ?? "todo";
  const updateDraftTarget = useCallback(
    (target: { runtime?: RuntimeKind; modelId?: string }) => {
      setDraftTargets((prev) => {
        const existing = prev[draftTargetSlot];
        if (existing?.runtime === target.runtime && existing?.modelId === target.modelId) return prev;
        return { ...prev, [draftTargetSlot]: target };
      });
    },
    [draftTargetSlot],
  );
  const updateDraftOverride = useCallback(
    (target: DraftConversationTarget | undefined) => {
      setDraftOverrides((prev) => {
        if (!target) return omitKey(prev, draftTargetSlot);
        const existing = prev[draftTargetSlot];
        if (existing?.runtime === target.runtime && existing?.modelId === target.modelId &&
            existing?.effort === target.effort && existing?.fast === target.fast) return prev;
        return { ...prev, [draftTargetSlot]: target };
      });
    },
    [draftTargetSlot],
  );
  const draftMemories = useMemo(
    () => (archived || displayedSession
      ? undefined
      : selectSessionInjectedMemories(bootstrap?.memories ?? [], {
          todoId: todo.id,
          projectId: todo.projectId ?? undefined,
          agent: draftAgent,
        })),
    [archived, bootstrap?.memories, displayedSession, draftAgent, todo.id, todo.projectId],
  );
  const heroRuntime = draftOverrides[draftTargetSlot]?.runtime ?? draftTargets[draftTargetSlot]?.runtime ?? draftAgent?.runtime;
  const todoProjectItem = bootstrap?.projects ? todoProject(todo, bootstrap.projects) : undefined;
  // Draft commands and checkout must resolve the same primary workspace.
  const workspaces = todo.workspaceIds.flatMap((id) =>
    bootstrap?.workspaces.find((workspace) => workspace.id === id) ?? []);
  const activeWorkspaceId = displayedSession
    ? displayedSession.workspaceId ?? undefined
    : workspaces[0]?.id ?? (!todo.temporaryWorkspace ? todoProjectItem?.workspaceId ?? undefined : undefined);
  const activeWorkspace = bootstrap?.workspaces.find((workspace) => workspace.id === activeWorkspaceId);
  const temporaryWorkspace = todo.temporaryWorkspace;
  const primaryTodoWorkspace = workspaces[0]
    ?? (!temporaryWorkspace && todoProjectItem?.workspaceId
      ? bootstrap?.workspaces.find((entry) => entry.id === todoProjectItem.workspaceId)
      : undefined);
  const resolvedDefaultCheckoutMode: SessionCheckoutMode =
    todo.checkoutMode
    ?? todoProjectItem?.defaultCheckoutMode
    ?? bootstrap?.settings.defaultTodoCheckoutMode
    ?? "worktree";
  const defaultDraftCheckout: DraftCheckoutChoice = {
    mode: resolvedDefaultCheckoutMode,
    ...(resolvedDefaultCheckoutMode === "worktree" && todo.baseBranch?.trim()
      ? { baseBranch: todo.baseBranch.trim() }
      : {}),
  };
  const activeDraftCheckout = draftCheckouts[draftTargetSlot] ?? defaultDraftCheckout;
  const memoryCount = (bootstrap?.memories ?? []).filter(
    (memory) => memory.scope === "todo" && memory.scopeId === todo.id,
  ).length;
  const pending = readOnly || displayedAssignmentClosed ? undefined : displayedSession?.pendingApproval;
  const visibleApproval = tab === "sessions" && activeTab?.kind === "session" && pending ? displayedSession : undefined;
  const formattedNeedsMeReason = restartAttention
    ? t("Agenta 重启时，上轮执行中断")
    : formatNeedsMeReason(todo.needsMeReason, bootstrap?.pendingActions, todo.id);
  const selectedOutcome = tab === "sessions" && displayedSession && !displayedSession.assignment?.cancelledAt
    ? sessionTurnOutcome(displayedSession) : undefined;
  const todoOutcome = isTurnOutcome(nextStep?.kind) ? nextStep.kind : undefined;
  const headerOutcome = archived ? undefined :
    selectedOutcome && (!nextStep || todoOutcome || nextStep.kind === "continue" || nextStep.kind === "unread")
      ? selectedOutcome : todoOutcome;
  const stepInfo = nextStep && todoStepInfo(nextStep, todo.id, bootstrap?.pendingActions);
  const stepChipShown = !headerOutcome && !archived && Boolean(nextStep && stepInfo) &&
    nextStep?.kind !== "prerequisite" && !(nextStep?.kind === "attention" && !nextStep.actionId);
  // Ordinary running/completed turns stay quiet on every tab, matching the conversation view.
  const hideHeaderStep = nextStep?.kind === "running" && !nextStep.label;
  const hideHeaderOutcome = headerOutcome === "completed";
  const visibleHeaderOutcome = hideHeaderOutcome ? undefined : headerOutcome;
  const visibleHeaderStepChip = stepChipShown && !hideHeaderStep;
  const runningSessionId = nextStep && "runningSessionId" in nextStep ? nextStep.runningSessionId : undefined;
  const runningConversation = (runningSessionId
    ? sortedActiveSessions.find((session) => session.id === runningSessionId)
    : undefined) ?? sortedActiveSessions.find(
    (session) => !session.pendingApproval && (session.status === "starting" || session.status === "running"),
  );
  const hideDetailStage =
    (visibleHeaderStepChip && (todo.status === "needs_me" || todo.status === "in_progress"))
    || (todo.status === "in_progress" && (hideHeaderStep || hideHeaderOutcome));
  const reviewer = nextStep?.kind === "running" ? stageAction?.chiefReview : undefined;
  const executorId = reviewer?.agentId ?? visibleApproval?.agentId ?? stageSession?.agentId;
  const executor = allAgents.find((agent) => agent.id === executorId);
  const executorLabel = executorId
    ? (executor ? agentOptionLabel(executor)
      : stageSession?.agentId === executorId ? sessionAgentName(stageSession, allAgents)
        : displayedSession?.agentId === executorId ? sessionAgentName(displayedSession, allAgents)
          : agentNameForId(executorId, allAgents, latestSessionAgentSnapshot(executorId, sessions).name))
    : undefined;
  const owner = executor ?? assignee ?? lead;
  const ownerColor = owner?.color ?? (displayedSession
    ? sessionAgentState(displayedSession, allAgents).color
    : executorId ? latestSessionAgentSnapshot(executorId, sessions).color : undefined);
  const canStart = !closed && todo.status !== "blocked" && !activeSession && !closureBlock && !startBlock;
  const changesBusy = Boolean(finishing || cleaning || sending || canStopConversation(displayedSession) ||
    displayedSession?.pendingApproval);
  const canChangeWorktree = online && !readOnly && !changesBusy && !diffLoading;
  const draftPriorityBlocked = Boolean(
    requestedTab ||
    selectedSessionId ||
    (messageTarget?.sessionId && sessions.some((session) => session.id === messageTarget.sessionId)) ||
    runtimeApproval ||
    attentionSession ||
    questionSession ||
    pendingRequests.length ||
    running ||
    runningConversation ||
    nextStep?.kind === "approval" ||
    nextStep?.kind === "attention" ||
    nextStep?.kind === "running" ||
    (followNextStep && nextStep && nextStep.kind !== "continue"),
  );

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (!draftIndexReady) return;
    const content = new Set(todoDraftIds);
    writeTodoDraftSettings(todo.id, {
      agents: pickKeys(draftAgents, content),
      overrides: pickKeys(draftOverrides, content),
      checkouts: pickKeys(draftCheckouts, content),
    });
  }, [draftAgents, draftCheckouts, draftIndexReady, draftOverrides, todo.id, todoDraftIds]);

  useAutoMarkSessionRead(
    displayedSession,
    utilityRestoreSettled && online && tab === "sessions" && !evidenceSession && !historySession
      && activeTab?.kind === "session",
    rpc,
    detailBody,
  );
  useAutoMarkTodoCompletionRead(todo, online && tab === "overview", rpc, detailBody);

  useLayoutEffect(() => {
    if (evidenceSession || historySession) return;
    if (archived) {
      sessionTabs.syncSessions(
        sortedAllSessions.map((entry) => entry.id),
        { ensureOneDraft: false, closedSessionIds, collapsedSessionIds },
      );
      setUtilityRestoreSettled(true);
      return;
    }
    sessionTabs.syncSessions(
      sortedActiveSessions.map((entry) => entry.id),
      {
        ensureOneDraft: !startBlock,
        initialDraftId: "draft-1",
        initialDraftTitle: t("新会话"),
        closedSessionIds,
        collapsedSessionIds,
        ...(draftIndexReady ? { draftIds: todoDraftIds } : {}),
      },
    );
    if (!restoredUtilityApplied.current) {
      restoredUtilityApplied.current = true;
      const cached = sessionTabs.rememberedUtilityTabs;
      if (cached?.tabs.length) {
        const validSessionIds = new Set(sortedActiveSessions.map((entry) => entry.id));
        const tabs = cached.tabs.filter((tab) =>
          validSessionIds.has(tab.sessionId) && !closedSessionIds.has(tab.sessionId));
        sessionTabs.restoreUtilityTabs(
          { tabs, activeKey: canRestoreUtilityPreview ? cached.activeKey : undefined },
          canRestoreUtilityPreview,
        );
      }
    }
    setUtilityRestoreSettled(true);
  }, [
    activeDraftId,
    archived,
    canRestoreUtilityPreview,
    closedSessionIds,
    collapsedSessionIds,
    draftIndexReady,
    evidenceSession,
    historySession,
    sessionTabs.rememberedUtilityTabs,
    sessionTabs.restoreUtilityTabs,
    sessionTabs.syncSessions,
    sortedActiveSessions,
    sortedAllSessions,
    startBlock,
    todoDraftIds,
  ]);

  useLayoutEffect(() => {
    if (draftRestoreSettled) return;
    if (archived || evidenceSession || historySession) {
      setDraftRestoreSettled(true);
      return;
    }
    if (!draftIndexReady) return;
    const draftId = rememberedDraftId;
    const canRestoreDraft = Boolean(draftId && todoDraftIds.includes(draftId) && !draftPriorityBlocked);
    const activeDraft = sessionTabs.active?.kind === "draft" ? sessionTabs.active.draftId : undefined;
    if (canRestoreDraft && activeDraft !== draftId) {
      sessionTabs.open({ kind: "draft", draftId: draftId! });
      return;
    }
    setDraftRestoreSettled(true);
  }, [
    activeDraftId,
    archived,
    draftIndexReady,
    draftPriorityBlocked,
    draftRestoreSettled,
    evidenceSession,
    historySession,
    rememberedDraftId,
    sessionTabs.active?.kind,
    sessionTabs.open,
    todoDraftIds,
  ]);

  useEffect(() => {
    if (!draftIndexReady || !activeDraftId) return;
    if (todoDraftIds.includes(activeDraftId)) {
      writeActiveDraftId(todo.id, activeDraftId);
    } else if (readActiveDraftId(todo.id) === activeDraftId) {
      writeActiveDraftId(todo.id, undefined);
    }
  }, [activeDraftId, draftIndexReady, todo.id, todoDraftIds]);

  useEffect(() => {
    writeClosedSessionTabs(todo.id, closedSessionIds);
  }, [closedSessionIds, todo.id]);

  useEffect(() => {
    writeOpenedMemberTabs(todo.id, openedMemberIds);
  }, [openedMemberIds, todo.id]);

  const reopenSessionIds = useMemo(() => {
    const ids = new Set(leadIds);
    for (const session of currentSessions) {
      if (session.status === "archived") continue;
      if (session.pendingApproval || session.status === "starting" || session.status === "running" ||
          session.unread || attentionSessionIds.has(session.id)) ids.add(session.id);
    }
    return ids;
  }, [attentionSessionIds, currentSessions, leadIds]);

  useEffect(() => {
    if (!reopenSessionIds.size) return;
    setClosedSessionIds((previous) => {
      let changed = false;
      const next = new Set(previous);
      for (const id of reopenSessionIds) if (next.delete(id)) changed = true;
      return changed ? next : previous;
    });
  }, [reopenSessionIds]);

  useEffect(() => {
    if (!selectedSessionId) return;
    setClosedSessionIds((previous) => {
      if (!previous.has(selectedSessionId)) return previous;
      const next = new Set(previous);
      next.delete(selectedSessionId);
      return next;
    });
  }, [selectedSessionId]);

  useEffect(() => {
    if (draftRestoreSettled && tab === "sessions" && !readOnly && activeSessionId && !selectedSessionId &&
        !activeDraftId && !sending && !creating) {
      setSelectedSessionId(activeSessionId);
    }
  }, [activeDraftId, activeSessionId, creating, draftRestoreSettled, readOnly, selectedSessionId, sending, tab, setSelectedSessionId]);

  useEffect(() => {
    setTranscriptError(undefined);
    if (!displayedSessionId || (tab !== "sessions" && tab !== "diff") || !online) return;
    let cancelled = false;
    void loadEvents(displayedSessionId).catch((error: unknown) => {
      if (!cancelled) setTranscriptError(error instanceof Error ? t(error.message) : t("读取会话失败"));
    });
    return () => { cancelled = true; };
  }, [online, displayedSessionId, loadEvents, tab, transcriptRetry]);

  useEffect(() => {
    // An async-capable session stays eligible even while idle. On entering
    // a new turn, catch up on missed RPC questions for that session only.
    const previous = questionHistoryTurns.current;
    const next = new Map<string, string | null>();
    questionHistoryTurns.current = next;
    if (!online || (tab !== "sessions" && tab !== "relationships")) return;
    for (const session of currentSessions) {
      if (isAssignmentClosed(session.assignment) || session.groupId !== todo.groupId || session.pendingApproval) continue;
      const caps = runtimeCapabilities(
        session.runtime, bootstrap?.runtimes, bootstrap?.codexAccounts, session.codexAccountId,
      );
      const active = session.status === "starting" || session.status === "running";
      if (!needsQuestionHistory(caps, session.status)) continue;
      const turn = active ? session.turnId ?? "" : null;
      next.set(session.id, turn);
      if (!previous.has(session.id) || (active && previous.get(session.id) !== turn)) {
        void loadEvents(session.id, { quiet: true, catchUp: previous.has(session.id) }).catch(() => {});
      }
    }
  }, [online, tab, currentSessions, todo.groupId, bootstrap?.runtimes, bootstrap?.codexAccounts, loadEvents]);

  const resetForSelection = useEffectEvent(() => {
    setHistorySessionId(null);
    setEvidence(undefined);
    // The same request counter also opens explicit session links. Only a Todo row
    // re-selection should follow a new decision instead of the remembered session.
    if (!requestedTab && followNextStep && nextStep && nextStep.kind !== "continue") {
      openNextStep();
      return;
    }
    setTab(requestedTab ?? openingTab(todo, nextStep, selectedSessionId, sortedActiveSessions.length > 0, unreadSessions.length > 0));
    if (selectedSessionId) {
      settleDraftRestore();
      forgetRememberedDraft();
      reopenSessionTab(selectedSessionId, !followNextStep && !requestedTab);
      sessionTabs.open({ kind: "session", sessionId: selectedSessionId });
    }
  });
  useEffect(() => {
    resetForSelection();
  }, [conversationRequest, todo.id]);

  useEffect(() => {
    if ((evidenceSession || historySession) && tab === "sessions" && focusBackButtonRef.current) {
      focusBackButtonRef.current = false;
      returnFromHistory.current?.focus({ preventScroll: true });
    }
  }, [evidenceSession?.id, historySession?.id, tab]);

  useEffect(() => {
    if (tab !== "diff" || !displayedSessionId || !displayedSession?.worktreePath || !online) return;
    let cancelled = false;
    setDiffLoading(true);
    setDiffError(null);
    void rpc<SessionDiff>("session.diff", { sessionId: displayedSessionId })
      .then((result) => {
        if (!cancelled) setDiff(result);
      })
      .catch((error: unknown) => {
        if (!cancelled) setDiffError(error instanceof Error ? error.message : t("读取变更失败"));
      })
      .finally(() => {
        if (!cancelled) setDiffLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [tab, displayedSessionId, displayedSession?.worktreePath, online, diffNonce, rpc]);

  useEffect(() => {
    setConfirmMerge(null);
    setWorktreeError(undefined);
  }, [displayedSessionId]);

  function showCurrentConversation(sessionId?: string, focus = false, explicit = true) {
    settleDraftRestore();
    if (sessionId) {
      forgetRememberedDraft();
      setSelectedSessionId(sessionId);
      reopenSessionTab(sessionId, explicit);
      sessionTabs.open({ kind: "session", sessionId });
    } else {
      if (selectedSessionId === historySession?.id) setSelectedSessionId(activeSessionId ?? null);
      if (activeSessionId) {
        forgetRememberedDraft();
        sessionTabs.open({ kind: "session", sessionId: activeSessionId });
      } else {
        setSelectedSessionId(null);
        const draftTab = sessionTabs.tabs.find((entry) => entry.kind === "draft");
        if (draftTab) sessionTabs.open(draftTab);
        else if (!archived && !startBlock) sessionTabs.openNewDraft(t("新会话"));
      }
    }
    setHistorySessionId(null);
    setEvidence(undefined);
    setTab("sessions");
    if (focus) requestAnimationFrame(() => composeRef.current?.focus());
  }

  function forgetOpenedMember(sessionId: string) {
    setOpenedMemberIds((previous) => {
      if (!previous.has(sessionId)) return previous;
      const next = new Set(previous);
      next.delete(sessionId);
      return next;
    });
  }

  function reopenSessionTab(sessionId: string, explicit = false) {
    if (explicit && sessions.some((entry) => entry.id === sessionId && entry.assignment)) {
      setOpenedMemberIds((previous) => previous.has(sessionId) ? previous : new Set(previous).add(sessionId));
    }
    setClosedSessionIds((previous) => {
      if (!previous.has(sessionId)) return previous;
      const next = new Set(previous);
      next.delete(sessionId);
      return next;
    });
  }

  function openEvidence(session: Session, from: EvidenceLocation["tab"], focusId: string) {
    focusBackButtonRef.current = Boolean(document.activeElement?.matches(":focus-visible"));
    reopenSessionTab(session.id);
    setEvidence({ sessionId: session.id, tab: from, focusId });
    setTab("sessions");
  }

  function backFromEvidence() {
    if (!evidence) return;
    setTab(evidence.tab);
    setEvidence(undefined);
    focusEvidence(evidence.focusId);
  }

  function clearDraftSelections(draftId: string) {
    setDraftAgents((prev) => omitKey(prev, draftId));
    setDraftTargets((prev) => omitKey(prev, draftId));
    setDraftOverrides((prev) => omitKey(prev, draftId));
    setDraftCheckouts((prev) => omitKey(prev, draftId));
  }

  function handleNewDraft() {
    if (archived || startBlock || readOnly) return;
    settleDraftRestore();
    const isEmptyDraft = (tab: ConversationTab): tab is Extract<ConversationTab, { kind: "draft" }> =>
      tab.kind === "draft" && draftIndexReady && !todoDraftIds.includes(tab.draftId);
    const active = sessionTabs.active;
    const emptyDraft = draftIndexReady ? sessionTabs.tabs.find(isEmptyDraft) : undefined;
    if (!(active?.kind === "draft" && isEmptyDraft(active))) {
      if (emptyDraft) {
        sessionTabs.open(emptyDraft);
        clearDraftSelections(emptyDraft.draftId);
      } else {
        const draftId = sessionTabs.openNewDraft(t("新会话"));
        clearDraftSelections(draftId);
      }
    }
    setHistorySessionId(null);
    setEvidence(undefined);
    setSelectedSessionId(null);
    setTab("sessions");
    requestAnimationFrame(() => composeRef.current?.focus());
  }

  function selectConversation(session: Session, focus = true) {
    forgetRememberedDraft();
    if (session.status === "archived") {
      setEvidence(undefined);
      setHistorySessionId(session.id);
      setTab("sessions");
    } else {
      showCurrentConversation(session.id, focus);
    }
  }

  function openNextStep() {
    if (stageTab === "sessions") {
      showCurrentConversation(targetSessionId, nextStep?.kind === "continue" || nextStep?.kind === "interrupted" || nextStep?.kind === "failed", false);
    } else {
      setTab(stageTab);
      if (stageAction) focusEvidence(todoActionCardId(stageAction.id));
    }
  }

  async function startTodo() {
    if (!canStart || startBlock || !draftAgent || creating || sending || actionInFlight || updatingTodo.current || !online) return;
    const submittingDraftId = activeDraftId;
    const repoCheckout = activeWorkspace?.kind === "repo" && !temporaryWorkspace ? activeDraftCheckout : undefined;
    const resolvedBaseBranch = repoCheckout && repoCheckout.mode === "worktree"
      ? (repoCheckout.baseBranch
        ?? (todo.baseBranch?.trim() ? (activeWorkspace?.defaultBranch?.trim() || undefined) : undefined))
      : undefined;
    setCreating(true);
    try {
      const chosenDraftAgent = activeAgents(bootstrap?.agents ?? []).find((entry) => entry.id === draftAgentChoice);
      const activeAssigneeId = assignee && !assignee.archived ? todo.assigneeAgentId ?? undefined : undefined;
      const session = await rpc<Session>("session.create", {
        todoId: todo.id,
        agentId: chosenDraftAgent?.id ?? activeAssigneeId ?? draftAgent?.id,
        temporaryWorkspace,
        ...(repoCheckout && repoCheckout.mode !== resolvedDefaultCheckoutMode
          ? { checkoutMode: repoCheckout.mode }
          : {}),
        ...(resolvedBaseBranch ? { baseBranch: resolvedBaseBranch } : {}),
      });
      if (mounted.current) {
        setRecentSessions((prev) => [...prev.filter((entry) => entry.id !== session.id), session]);
        if (submittingDraftId) {
          sessionTabs.promoteDraft(submittingDraftId, session.id);
        }
        showCurrentConversation(session.id, true);
      }
      toast(t("会话已创建"), "success");
      await refresh();
    } catch {
      // handled by rpc
    } finally {
      setCreating(false);
    }
  }

  async function send(input: ComposerSendInput) {
    const { attachments } = input;
    const value = input.text.trim();
    const session = displayedSession;
    if ((!value && !attachments.length && !input.startFromTodo) || (input.startFromTodo && session)
        || startBlock || sending || creating || readOnly || actionInFlight || updatingTodo.current || !online
        || (session !== undefined && isAssignmentClosed(session.assignment))
        || (session !== undefined && sessionAgentState(session, allAgents).needsReplacement)) return false;
    const submittingDraftId = !session ? activeDraftId : undefined;
    const submittingAgentChoice = submittingDraftId ? draftAgents[submittingDraftId] : draftAgentChoice;
    if (!session) setSending(true);
    try {
      if (!session) {
        const titleForNewSession =
          !input.startFromTodo && value && sortedActiveSessions.length > 0
            ? summarizeTodoTitle(value)
            : undefined;
        const created = await rpc<Session>("session.create", {
          todoId: todo.id,
          title: titleForNewSession,
          agentId: input.agentId ?? (submittingAgentChoice || undefined),
          temporaryWorkspace,
          initialPrompt: input.startFromTodo ? undefined : value,
          attachments,
          runtimeOverride: input.runtimeOverride,
          codexOptions: input.codexOptions,
          modelOverride: input.modelOverride,
          effortOverride: input.effortOverride,
          acpOptions: input.acpOptions,
          ...(input.checkoutMode ? { checkoutMode: input.checkoutMode } : {}),
          ...(input.baseBranch ? { baseBranch: input.baseBranch } : {}),
        }, { quiet: true });
        if (mounted.current) {
          setRecentSessions((prev) => [...prev.filter((entry) => entry.id !== created.id), created]);
          if (submittingDraftId) {
            sessionTabs.promoteDraft(submittingDraftId, created.id);
          }
          setSelectedSessionId(created.id);
        }
        void refresh().catch(() => {});
        return true;
      }
      if (input.queue) {
        const queue = await rpc<import("../protocol").ConversationQueue>("session.queueAdd", {
          sessionId: session.id, text: value, attachments, expectedTurnId: input.expectedTurnId,
        }, { quiet: true });
        void refresh().catch(() => {});
        return { ok: true as const, queue };
      }
      const midTurnSteer = runtimeCapabilities(
        session.runtime, bootstrap?.runtimes, bootstrap?.codexAccounts, session.codexAccountId,
      ).midTurnSteer && Boolean(input.expectedTurnId);
      const delivery = await rpc<{ queue?: import("../protocol").ConversationQueue }>(
        input.expectedTurnId ? "session.steer" : "session.send",
        { sessionId: session.id, text: value, attachments, expectedTurnId: input.expectedTurnId,
          ...(midTurnSteer ? { queueIfUnavailable: true } : {}) },
        { quiet: true },
      );
      if (delivery?.queue) {
        void refresh().catch(() => {});
        return { ok: true as const, queue: delivery.queue };
      }
      void refresh().catch(() => {});
      return true;
    } catch (error) {
      return { ok: false as const, error: error instanceof Error ? error.message : undefined };
    } finally {
      if (!session) setSending(false);
    }
  }

  async function interrupt(session: Session) {
    if (stopping === session.id) return;
    setStopping(session.id);
    try {
      await rpc("session.interrupt", { sessionId: session.id });
      await refresh();
    } catch {
      // handled by rpc
    } finally {
      setStopping((current) => current === session.id ? null : current);
    }
  }

  async function renameSession(session: Session, nextTitle: string) {
    if (readOnly || !online || archived || session.status === "archived") return;
    try {
      const updated = await rpc<Session>("session.rename", {
        sessionId: session.id,
        title: nextTitle,
      } satisfies RenameSessionParams);
      setRecentSessions((prev) => [...prev.filter((entry) => entry.id !== updated.id), updated]);
      toast(t("已重命名会话"), "success");
      await refresh().catch(() => {});
    } catch {
      // handled by rpc
    }
  }

  async function archiveSession(session: Session) {
    if (readOnly || !online || archived || session.status === "archived" || sessionTurnActive(session)) return;
    try {
      const updated = await rpc<Session>("session.archive", { sessionId: session.id });
      setRecentSessions((prev) => [...prev.filter((entry) => entry.id !== updated.id), updated]);
      setSelectedSessionId((current) => (current === session.id ? null : current));
      forgetOpenedMember(session.id);
      toast(t("会话已归档"), "success");
      await refresh().catch(() => {});
    } catch {
      // handled by rpc
    }
  }

  async function restoreSession(session: Session) {
    if (!online || archived || session.status !== "archived") return;
    try {
      const restored = await rpc<Session>("session.restore", { sessionId: session.id });
      setRecentSessions((prev) => [...prev.filter((entry) => entry.id !== restored.id), restored]);
      setHistorySessionId((current) => (current === restored.id ? null : current));
      setEvidence(undefined);
      showCurrentConversation(restored.id, true);
      toast(t("会话已恢复"), "success");
      await refresh().catch(() => {});
    } catch {
      // handled by rpc
    }
  }

  function handleSessionSwitched(next: Session) {
    setRecentSessions((prev) => [...prev.filter((entry) => entry.id !== next.id), next]);
    setHistorySessionId((current) => current === next.id ? null : current);
    setEvidence(undefined);
    showCurrentConversation(next.id, true);
  }

  async function deleteSession(session: Session) {
    if (!online || sessionTurnActive(session)) return;
    const label = session.title.trim() || t("未命名会话");
    if (!window.confirm(t("永久删除会话「{0}」？对话记录将一并移除，且无法恢复。", label))) return;
    try {
      await rpc("session.delete", { sessionId: session.id });
      forgetOpenedMember(session.id);
      setDeletedSessionIds((prev) => (prev.includes(session.id) ? prev : [...prev, session.id]));
      setRecentSessions((prev) => prev.filter((entry) => entry.id !== session.id));
      sessionTabs.close(conversationTabKey({ kind: "session", sessionId: session.id }));
      setHistorySessionId((current) => (current === session.id ? null : current));
      setSelectedSessionId((current) => (current === session.id ? null : current));
      if (evidence?.sessionId === session.id) setEvidence(undefined);
      toast(t("会话已删除"), "success");
    } catch {
      // handled by rpc
    }
  }

  async function updateStatus(status: "done" | "ready" | "archived") {
    if (!online || updatingTodo.current || actionInFlight || creating || sending ||
        (status !== "ready" && (closureBlock || archived)) || status === todo.status) return;
    updatingTodo.current = true;
    setUpdating(true);
    setUpdateError(undefined);
    try {
      const restored = status === "archived"
        ? await rpc<Todo>("todo.update", { id: todo.id, status })
        : await rpc<Todo>("todo.complete", { id: todo.id, done: status === "done" });
      toast(t(status === "done" ? "已标记完成" : status === "archived" ? "已归档" :
        archived ? "已恢复为待开始" : "已重新打开"), "success");
      if (archived) onOpenTodo?.(restored);
    } catch (error) {
      setUpdateError(error instanceof Error ? t(error.message) : t("更新 Todo 状态失败"));
    } finally {
      updatingTodo.current = false;
      setUpdating(false);
    }
  }

  async function dismissAttention() {
    if (!online || updatingTodo.current || actionInFlight || creating || sending ||
        todo.status !== "needs_me") return;
    updatingTodo.current = true;
    setUpdating(true);
    setUpdateError(undefined);
    try {
      await rpc<Todo>("todo.update", { id: todo.id, status: "in_progress", clearNeedsMe: true });
      toast(t(restartAttention ? "已清除提醒" : "已恢复为进行中"), "success");
    } catch (error) {
      setUpdateError(error instanceof Error ? t(error.message) : t("更新 Todo 状态失败"));
    } finally {
      updatingTodo.current = false;
      setUpdating(false);
    }
  }

  async function resumeInterruptedSession(session: Session) {
    if (!online || actionInFlight || creating || sending || updatingTodo.current || isAssignmentClosed(session.assignment)) return;
    setActionInFlight(true);
    setResumingSessionId(session.id);
    setUpdateError(undefined);
    try {
      const undelivered = readUndeliveredQuestionAnswers(eventsBySession[session.id], session.id).length > 0;
      if (undelivered) {
        await rpc("session.send", { sessionId: session.id, text: "Continue from where you paused." }, { quiet: true });
      } else {
        await rpc("session.resume", { sessionId: session.id }, { quiet: true });
      }
      await refresh().catch(() => {});
    } catch (error) {
      setUpdateError(error instanceof Error ? t(error.message) : t("恢复原会话失败"));
    } finally {
      setResumingSessionId(undefined);
      setActionInFlight(false);
    }
  }

  async function resolveAction(action: PendingAction, params: ResolveActionParams) {
    if (updatingTodo.current || creating || sending) throw new Error(t("处理中…"));
    setActionInFlight(true);
    try {
      return await onResolveAction(action, params);
    } finally {
      setActionInFlight(false);
    }
  }

  async function answerSessionQuestion(action: PendingAction, answer: string): Promise<boolean> {
    const result = await resolveAction(action, {
      id: action.id,
      decision: "answer",
      feedback: answer,
    });
    if (result.status === "failed") {
      toast(result.result ? t(result.result) : t("执行失败"), "error");
      return false;
    }
    toast(t("答复已保存"), "success");
    return true;
  }

  async function merge() {
    if (!displayedSessionId || !canChangeWorktree || !diff?.hasChanges) return;
    setFinishing(true);
    setWorktreeError(undefined);
    try {
      const result = await rpc<SessionFinishResult>("session.finish", {
        sessionId: displayedSessionId, localOnly: confirmMerge === "local",
      } satisfies SessionFinishParams);
      setConfirmMerge(null);
      setFinishResult(result);
      toast(
        result.message,
        result.mode === "manual" ? "warning" : result.merged || result.mode === "pr" ? "success" : "info",
      );
      setDiffNonce((value) => value + 1);
      await refresh().catch(() => {});
    } catch (error) {
      setWorktreeError(error instanceof Error ? t(error.message) : t("更新工作区失败"));
    } finally {
      setFinishing(false);
    }
  }

  async function cleanup() {
    if (!displayedSessionId || !canChangeWorktree || !diff || diff.hasChanges) return;
    setCleaning(true);
    setWorktreeError(undefined);
    try {
      await rpc("session.cleanup", { sessionId: displayedSessionId });
      setDiffNonce((value) => value + 1);
      await refresh().catch(() => {});
      toast(t("已清理 worktree"), "success");
    } catch (error) {
      setWorktreeError(error instanceof Error ? t(error.message) : t("更新工作区失败"));
    } finally {
      setCleaning(false);
    }
  }

  async function deleteTodo() {
    if (!online || detailBusy || running || updatingTodo.current) return;
    if (!window.confirm(todoDeleteConfirmation(title))) return;
    updatingTodo.current = true;
    setUpdating(true);
    setUpdateError(undefined);
    try {
      await rpc("todo.delete", { id: todo.id });
      toast(t("Todo 已删除"), "success");
    } catch (error) {
      setUpdateError(error instanceof Error ? t(error.message) : t("删除 Todo 失败"));
    } finally {
      updatingTodo.current = false;
      setUpdating(false);
    }
  }

  function copyHandoff() {
    const lastSession = stageSession ?? currentSessions[0] ?? sessions[0];
    const handoffOwner = executorLabel
      ?? (lastSession?.agentId ? sessionAgentName(lastSession, allAgents) : undefined)
      ?? progressAgentName ?? assigneeLabel ?? leadLabel;
    const pullRequests = todo.pullRequests?.filter((link) => todoPullRequestUrl(link.url, link));
    return copyTextWithFeedback(todoHandoffMarkdown({ ...todo, pullRequests }, {
      owner: reviewer?.agentName || handoffOwner,
      group: groupLabel,
      nextStep,
      prerequisite: startBlock,
    }), toast, "已复制交接摘要");
  }

  function openLink(value: string) {
    const url = externalConversationUrl(value);
    if (!url) return;
    if (window.agenta?.openExternal) {
      void window.agenta.openExternal(url).catch(() => toast(t("打开链接失败"), "error"));
    } else {
      window.open(url, "_blank", "noopener,noreferrer");
    }
  }

  const detailBusy = updating || actionInFlight || creating || sending;
  const showCompletedFollowupLink = todo.status === "done" && tab === "overview" && nextStep?.kind === "followup";
  const stageTab = showCompletedFollowupLink ? "followups" : openingTab(todo, nextStep, null, sortedActiveSessions.length > 0);
  const showAttentionBanner = !closed && todo.status === "needs_me" && !runtimeApproval && !pendingRequests.length;
  function attentionBanner(session: Session | undefined, overview: boolean) {
    const resuming = session && (resumingSessionId === session.id ||
      (restartAttention && session.status === "starting"));
    const phase = session && restartAttention ? latestRestartRecoveryPhase(eventsBySession[session.id]) : undefined;
    const hasUndeliveredAnswers = Boolean(session &&
      readUndeliveredQuestionAnswers(eventsBySession[session.id], session.id).length > 0);
    const reason = resuming
      ? t(phase === "continuing" && resumingSessionId !== session.id ? "正在自动续跑原会话…" : "正在恢复原会话…")
      : phase === "restored" ? t("原会话已恢复，上轮执行仍待确认")
      : phase === "continuationFailed" ? t("自动续跑失败，可以手动继续。")
      : phase === "failed" ? t("原会话恢复失败，上轮执行仍待确认")
      : formattedNeedsMeReason || t("需要你处理");
    return (
      <div className="todo-attention-banner" role="status">
        <div className="todo-attention-banner-main">
          <CircleAlert size={16} aria-hidden="true" />
          <span>{reason}</span>
        </div>
        <div className="todo-attention-banner-actions">
          {session?.nativeSessionId && !isAssignmentClosed(session.assignment) &&
            (session.status === "interrupted" || session.status === "failed") ? (
            <button type="button" className="primary-button" disabled={!online || detailBusy || !!startBlock}
              data-tooltip={startBlock} onClick={() => void resumeInterruptedSession(session)}>
              <Play size={13} aria-hidden="true" />{t(hasUndeliveredAnswers ? "带未送达答复继续"
                : phase === "restored" ? "继续执行上轮" : "恢复原会话")}
            </button>
          ) : null}
          {session && overview ? (
            <button type="button" className="ghost-button" onClick={() => showCurrentConversation(session.id, true)}>
              <MessageCircle size={14} aria-hidden="true" />{t("进入对话")}
            </button>
          ) : session && canStopConversation(session) ? (
            <button type="button" className="ghost-button" disabled={!online || stopping === session.id}
              onClick={() => void interrupt(session)}>
              <Square size={12} aria-hidden="true" />{t(stopping === session.id ? "正在停止…" : "停止当前回合")}
            </button>
          ) : null}
          <button type="button" className="ghost-button todo-quiet" disabled={!online || detailBusy || Boolean(resuming)}
            onClick={() => void dismissAttention()}>
            <Check size={14} aria-hidden="true" />{t(restartAttention ? "清除提醒" : "恢复进行中")}
          </button>
        </div>
      </div>
    );
  }
  // Only the header cycles. Reopening the Todo still follows its original next step.
  const approvalIndex = visibleApproval ? runtimeApprovals.findIndex((entry) => entry.id === visibleApproval.id) : -1;
  const inputCount = runtimeApprovals.filter((entry) => entry.pendingApproval?.kind === "user_input").length;
  const approvalTarget = currentSessions.length > 1 && nextStep?.kind === "approval" && nextStep.sessionId
    ? runtimeApprovals[approvalIndex + 1] ?? runtimeApproval : undefined;
  const targetSessionId = stageTab !== "sessions" ? undefined
    : nextStep?.kind === "continue" ? activeSessionId : stageSessionId ?? activeSessionId;
  const stageVisible = approvalTarget ? visibleApproval?.id === approvalTarget.id
    : tab === stageTab && (!targetSessionId || (!readOnly && displayedSessionId === targetSessionId));
  const decisionInSession = tab === "sessions" && !readOnly && stageAction && !isChiefReviewActive(stageAction);
  const hideOrdinaryStageLink = tab !== "sessions" && !closed && (
    (nextStep?.kind === "review" && !reviewer) || hideHeaderStep || hideHeaderOutcome
  );
  const showStageLink = (nextStep || todo.status === "done") && !stageVisible && !decisionInSession &&
    !hideOrdinaryStageLink && !(evidence && tab === "sessions") &&
    !(nextStep?.kind === "continue" && (!targetSessionId || tab === "sessions")) &&
    !(showAttentionBanner && tab === "overview");
  const startFromOverview = canStart && tab === "overview" &&
    (!nextStep || nextStep.kind === "attention" || nextStep.kind === "continue");
  const continueFromOverview = !closed && activeSession && !startBlock && tab === "overview" && !nextStep;
  const editPrimary = tab === "overview" && !stageAction && !runtimeApproval &&
    (nextStep?.kind === "prerequisite" && (!blocker?.task || !onOpenTodo) || todo.status === "blocked");
  function stageLink() {
    if (nextStep?.kind === "approval") {
      if ((approvalTarget ?? runtimeApproval)?.pendingApproval?.kind === "user_input")
        return { label: "回答问题", Icon: MessageCircleQuestion };
      return { label: visibleApproval ? "下一项审批" : "查看审批", Icon: ShieldCheck };
    }
    if (showCompletedFollowupLink) return { label: "查看跟进", Icon: CalendarClock };
    if (closed) return { label: "查看完成记录", Icon: History };
    if (nextStep?.kind === "review" || reviewer) return { label: "查看交付", Icon: ClipboardCheck };
    if (nextStep?.kind === "followup") return { label: "查看跟进", Icon: CalendarClock };
    if (nextStep?.kind === "attention" && nextStep.actionId) return { label: "回答问题", Icon: MessageCircleQuestion };
    if (nextStep?.kind === "attention" || nextStep?.kind === "prerequisite") return { label: "查看处理原因", Icon: CircleAlert };
    if (nextStep?.kind === "running" || nextStep?.kind === "unread" || nextStep?.kind === "completed") return { label: "查看对话", Icon: MessageCircle };
    return { label: "继续这段对话", Icon: MessageCircle };
  }
  const { label: stageLinkLabel, Icon: StageLinkIcon } = stageLink();
  const ownerName = reviewer?.agentName || executorLabel || assigneeLabel || leadLabel;
  const startHint = !online ? t("连接恢复后可用") : !draftAgent ? t("没有可用的 Agent") : undefined;
  const assignmentBlock = displayedAssignment?.acceptedAt
    ? t("这份分工已采纳，请回到组长会话继续")
    : displayedAssignment?.cancelledAt
      ? t("这份分工已取消，会话只读保留，请回到组长会话重新分派")
      : undefined;

  const tabChangesPanel = displayedSession?.worktreePath ? (
    <SessionChangesPanel
      session={displayedSession}
      events={events}
      preferReportedBase={Boolean(displayedSession.branch)}
      onFeedback={readOnly ? undefined : (feedback) => {
        actions.addReference(reviewReference(displayedSession.id, feedback));
        sessionTabs.open({ kind: "session", sessionId: displayedSession.id });
      }}
    />
  ) : undefined;

  const sessionAgentLabel = (entry: Session) => sessionAgentName(entry, allAgents);

  function approvalRequester(entry: Session) {
    if (currentSessions.length < 2) return undefined;
    const role = entry.assignment ? t("成员") : group && entry.agentId === group.leadAgentId ? t("组长") : undefined;
    const name = [role, sessionAgentLabel(entry)].filter(Boolean).join(" ");
    const task = entry.assignment?.title.trim() || entry.title.trim();
    return task && runtimeApprovals.some((other) => other.id !== entry.id && other.agentId === entry.agentId)
      ? `${name} · ${task}` : name;
  }
  const targetRequester = approvalTarget && approvalRequester(approvalTarget);

  const sessionManagement = !reviewSession
    ? {
        archivedSessions: archived ? undefined : archivedSessions,
        attentionSessionIds,
        agentName: sessionAgentLabel,
        defaultTitle: todo.title,
        canRename: (entry: Session) => online && !archived && !readOnly && entry.status !== "archived",
        onRename: renameSession,
        canArchive: (entry: Session) =>
          online && !archived && !detailBusy && entry.status !== "archived" && !sessionTurnActive(entry),
        onArchive: archiveSession,
        canRestore: (entry: Session) =>
          online && !archived && !detailBusy && entry.status === "archived",
        onRestore: restoreSession,
        canDelete: (entry: Session) => online && !detailBusy && !sessionTurnActive(entry),
        onDelete: deleteSession,
        canPromote: (entry: Session) =>
          Boolean(
            online &&
            !archived &&
            !readOnly &&
            !detailBusy &&
            onSessionProject &&
            entry.status !== "archived" &&
            !sessionTurnActive(entry) &&
            canPromoteDirectory(entry, bootstrap?.home),
          ),
        onPromote: (entry: Session) => setProjectSession(entry),
        onCopyId: (entry: Session) => void copyTextWithFeedback(entry.id, toast, "已复制"),
        onOpenArchived: (entry: Session) => selectConversation(entry),
      }
    : undefined;

  // Layer 3 of the header: the compact team controls share the session tab strip.
  const inlineTeam = !readOnly && displayedSession && group ? (
    <TodoTeam key={`${displayedSession.id}-inline`} todo={todo} sessions={currentSessions} current={displayedSession}
      actions={todoRequests} followups={sessionFollowups} assignmentEvents={eventsBySession}
      onOpen={showCurrentConversation}
      onAction={(id) => { setTab("overview"); focusEvidence(todoActionCardId(id)); }}
      onReference={actions.addReference} compact />
  ) : null;

  return (
    <ConversationArtifactWorkspace
      session={tab === "sessions" ? displayedSession : undefined}
      navigation={
        !reviewSession
          ? {
              todoId: todo.id,
              headingOnly: tab !== "sessions",
              sessions: archived ? sortedAllSessions : sortedActiveSessions,
              sessionFollowups,
              tabs: sessionTabs,
              changes: tabChangesPanel,
              onNewDraft: !archived && !startBlock && !readOnly ? handleNewDraft : undefined,
              canCloseTab: (tab) => {
                if (tab.kind === "session" && leadIds.has(tab.sessionId)) return false;
                if (tab.kind === "draft" && (!draftIndexReady || todoDraftIds.includes(tab.draftId))) return false;
                return sessionTabs.tabs.length > 1;
              },
              onOpenTab: (entry) => {
                setTab("sessions");
                setHistorySessionId(null);
                setEvidence(undefined);
                settleDraftRestore();
                if (entry.kind === "draft") {
                  setSelectedSessionId(null);
                  return;
                }
                // A Todo-wide result may belong to a previously closed member. Allow
                // its preview through tab reconciliation without expanding the member.
                if (entry.kind === "artifact" || entry.kind === "file") reopenSessionTab(entry.sessionId);
                if (entry.kind !== "session") return;
                forgetRememberedDraft();
                reopenSessionTab(entry.sessionId, true);
                setSelectedSessionId(entry.sessionId);
              },
              onCloseTab: (entry) => {
                if (entry.kind === "session") {
                  forgetOpenedMember(entry.sessionId);
                  setClosedSessionIds((previous) => new Set(previous).add(entry.sessionId));
                  if (entry.sessionId === selectedSessionId) {
                    // Closing the active tab must move selection with the strip, otherwise the
                    // stale selectedSessionId reopens the closed session on the next sync.
                    const closedKey = conversationTabKey(entry);
                    const closedIdx = sessionTabs.tabs.findIndex((tab) => conversationTabKey(tab) === closedKey);
                    const remaining = sessionTabs.tabs.filter((_, index) => index !== closedIdx);
                    const adjacent = closedIdx < 0 ? undefined : remaining[closedIdx] ?? remaining[closedIdx - 1];
                    setSelectedSessionId(adjacent?.kind === "session" ? adjacent.sessionId : null);
                  }
                }
              },
              tabStripRight: inlineTeam,
              sessionManagement,
            }
          : { sessions: [reviewSession], tabs: reviewTabs }
      }
      heading={(workspaceControls) => (
        <div className="todo-detail-heading-stack">
          <div className="detail-header todo-detail-header">
        <div className="todo-heading-row">
          <div className="todo-heading-lead">
          <h1 ref={headingRef} className="todo-heading" data-tooltip={fullTitle} data-tooltip-overflow={title === fullTitle ? "" : undefined}>{title}</h1>
        <div className="detail-meta todo-detail-meta">
          {/* "需要我 + 待验收" or "进行中 + 执行中" say the same thing twice; the step chip is the more specific one. */}
          {hideDetailStage ? null : (
            <span className={todo.status === "done" ? "todo-detail-stage chip green" : "todo-detail-stage"} data-stage={todo.status}>
              <TodoStageIcon status={todo.status} />{t(todoStatusLabel[todo.status])}
            </span>
          )}
          {visibleHeaderOutcome ? <TodoTurnResult outcome={visibleHeaderOutcome} chip /> : visibleHeaderStepChip && nextStep && stepInfo ? (
            <span className={`todo-detail-step${nextStep.kind === "running" ? " chip-running" : nextStep.kind === "followup" ? " chip-followup" : ""}`}
              data-step={nextStep.kind} data-due={stepInfo.due} data-tooltip={nextStep.kind === "followup"
                ? [stepInfo.label, stepInfo.hint].filter(Boolean).join(" · ") : visibleApproval?.pendingApproval?.title ?? stepInfo.hint}>
              <TodoStepIcon step={nextStep} />
              {nextStep.kind === "followup"
                ? (stepInfo.due ? t("已到期") + " · " : "") + followupLabel(nextStep.at)
                : nextStep.kind === "approval" && inputCount > 0
                  ? [t("{0} 项待回答", inputCount), runtimeApprovals.length > inputCount &&
                    t("{0} 项待审批", runtimeApprovals.length - inputCount)].filter(Boolean).join(" · ")
                : approvalTarget ? t("{0} 项待审批", runtimeApprovals.length) : stepInfo.label}
            </span>
          ) : null}
          {ownerName ? (
            <span className="todo-detail-fact todo-detail-owner"
              data-tooltip={executor || reviewer ? ownerName : t("默认 · {0}", ownerName)}>
              <span aria-hidden="true"><Avatar name={ownerName} color={ownerColor} /></span>
              <span>{ownerName}</span>
            </span>
          ) : null}
          {groupLabel ? (
            <span className="todo-detail-fact todo-detail-group" data-tooltip={groupLabel} data-tooltip-overflow="">
              <span>{group?.emoji ? `${group.emoji} ` : ""}{groupLabel}</span>
            </span>
          ) : null}
          {/* Medium is the default priority; only a deviation is worth a chip. */}
          {todo.priority !== "medium" ? (
            <span className="todo-detail-fact todo-detail-priority" data-priority={todo.priority}>
              <Flag size={12} aria-hidden="true" />{t("{0}优先级", t(priorityLabel[todo.priority]))}
            </span>
          ) : null}
          {teamProgress ? (
            <button type="button" className="todo-detail-fact todo-detail-team todo-reported-progress-summary"
              data-tooltip={t("查看分工")} onClick={() => setTab("relationships")}>
              <Network size={13} aria-hidden="true" />{teamProgress}
            </button>
          ) : null}
          {todo.plannedStartAt && !closed ? (
            <span className="todo-detail-fact"><CalendarDays size={13} aria-hidden="true" />{t("计划开始")} {dateTime(todo.plannedStartAt)}</span>
          ) : null}
          {todo.dueAt && !closed ? (
            <span className="todo-detail-fact todo-detail-due" data-overdue={Date.parse(todo.dueAt) < Date.now()}>
              <Clock3 size={13} aria-hidden="true" />{t("截止")} {dateTime(todo.dueAt)}
            </span>
          ) : null}
          {closed && todo.completedAt ? <span className="todo-detail-fact">{t("完成时间")} {dateTime(todo.completedAt)}</span> : null}
          </div>
          </div>
          <div className="todo-heading-actions">
            {archived ? (
              <>
                <button type="button" className="primary-button" disabled={!online || detailBusy}
                  aria-describedby="todo-restore-hint" onClick={() => void updateStatus("ready")}>
                  <ArchiveRestore size={15} aria-hidden="true" />{t(updating ? "处理中…" : "恢复 Todo")}
                </button>
                {workspaceControls}
              </>
            ) : (
              <>
                {editPrimary ? (
                  <button type="button" className="todo-detail-edit primary-button"
                    ref={editButton} aria-label={t("编辑")} data-tooltip={t("编辑 Todo")} onClick={() => setEditing(true)}>
                    <Pencil size={14} strokeWidth={1.7} aria-hidden="true" /><span>{t("编辑")}</span>
                  </button>
                ) : null}
                {startFromOverview ? (
                  <button type="button" className="primary-button" disabled={detailBusy || !!startHint}
                    aria-describedby={startHint ? "todo-start-hint" : undefined}
                    onClick={() => void startTodo()}>
                    <Play size={14} aria-hidden="true" />{t(creating ? "处理中…" : "开始处理")}
                  </button>
                ) : continueFromOverview || showStageLink ? (
                  <button type="button" className={closed || tab === "overview" ? "primary-button" : "ghost-button todo-stage-link"}
                    data-tooltip={approvalTarget?.pendingApproval ? `${targetRequester} · ${approvalTarget.pendingApproval.title}` : stepInfo?.hint}
                    onClick={continueFromOverview ? () => showCurrentConversation(activeSession.id, true)
                      : approvalTarget ? () => showCurrentConversation(approvalTarget.id) : openNextStep}>
                    <StageLinkIcon size={15} aria-hidden="true" />{t(stageLinkLabel)}
                    {targetRequester ? <span className="max-w-[min(14rem,40cqi)] truncate">· {targetRequester}</span> : null}
                  </button>
                ) : null}
                {workspaceControls || !editPrimary ? (
                  <div className="todo-heading-icon-tools">
                    {workspaceControls}
                    {!editPrimary ? (
                      <button type="button" className="todo-detail-edit header-icon-tool"
                        ref={editButton} aria-label={t("编辑")} data-tooltip={t("编辑 Todo")} onClick={() => setEditing(true)}>
                        <Pencil size={16} strokeWidth={1.6} aria-hidden="true" />
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </>
            )}
          </div>
        </div>
        {delegationParent && onOpenTodo ? (
          <button type="button" className="ghost-button todo-parent-link todo-quiet" onClick={() => onOpenTodo(delegationParent, delegationOrigin(todo, delegationParent, bootstrap?.sessions ?? [])?.id)}>
            <ArrowLeft size={14} aria-hidden="true" /><span>{t("上级 Todo")} · {summarizeTodoTitle(delegationParent.title)}</span>
          </button>
        ) : null}
        {startFromOverview && startHint ? <p id="todo-start-hint" className="todo-action-hint">{startHint}</p> : null}
        {archived ? (
          <p id="todo-restore-hint" className="todo-action-hint">
            {t("归档前的状态没有保存。恢复后进入待开始，进度重置为 0%。")}
            {!online ? ` ${t("连接恢复后可用")}` : ""}
          </p>
        ) : null}
        {updateError ? <p className="todo-inline-error" role="alert">{updateError}</p> : null}
      </div>

      <div className="todo-detail-nav">
        <div className="tabs" role="group" aria-label={t("Todo 详情")} onKeyDown={(event) => navigateButtons(event)}>
          {([
            ["sessions", "对话", MessageCircle, ""],
            ["overview", "概览", FileText, ""],
            ["relationships", "协作关系", Network, ""],
            ["plan", "计划", ListChecks, todo.plan.length || ""],
            ["diff", "变更", GitCompare, diff?.hasChanges ? "·" : ""],
            ["followups", "定时跟进", CalendarClock, ""],
            ["memory", "记忆", NotebookText, memoryCount || ""],
          ] as const).map(([key, label, Icon, count]) => (
            <button key={key} type="button" className={`tab${tab === key ? " active" : ""}`}
              aria-description={key === "sessions" && unreadSessions.length ? t("{0} 段会话有新结果", unreadSessions.length) : undefined}
              aria-pressed={tab === key} tabIndex={tab === key ? 0 : -1}
              onClick={() => {
                if (key === "sessions" && tab === key && (evidence || historySession)) showCurrentConversation();
                else if (evidence?.tab === key) backFromEvidence();
                else setTab(key);
              }}>
              <Icon size={14} aria-hidden="true" />{t(label)}
              {key === "sessions" && unreadSessions.length > 0 ? <span className="todo-tab-unread-dot" aria-hidden="true" /> : null}
              {count ? <span className="todo-tab-count">{count}</span> : null}
            </button>
          ))}
        </div>
        {tab === "sessions" && (evidenceSession || historySession) ? (
          <div className="todo-session-toolbar todo-evidence-toolbar">
            {!evidenceSession && sessions.length > 1 ? (
              <ChoiceSelect aria-label={t("会话")} value={displayedSessionId ?? ""}
                options={sessions.map((session) => ({
                  value: session.id,
                  label: `${session.title.trim() || t("未命名会话")} · ${t(sessionStatusLabel[session.status])}`,
                }))} onChange={(sessionId) => {
                const session = sessions.find((entry) => entry.id === sessionId);
                if (session) selectConversation(session);
              }} />
            ) : null}
            {displayedSession ? <ConversationOverview key={displayedSession.id} session={displayedSession}
              onOpenChanges={openChanges} actions={[]} /> : null}
          </div>
        ) : null}
      </div>
    </div>
      )}>
      <div ref={detailBody} className={tab === "sessions" ? "detail-body todo-session-body todo-workflow-body" : "detail-body todo-workflow-body"}>
        <TodoApprovals
          todo={todo}
          visible={tab === "overview"}
          sessions={sessions}
          actions={todoRequests}
          acceptBlock={approvalBlock}
          mutationsPaused={updating || creating || sending}
          onOpenSession={(session, focusId) => openEvidence(session, "overview", focusId)}
          onJumpToSession={(session) => showCurrentConversation(session.id, true)}
          onOpenLink={openLink}
          onResolve={resolveAction}
        />
        {tab === "sessions" ? (
          <>
            {!readOnly && displayedSession && group ? (
              <TodoTeam key={displayedSession.id} todo={todo} sessions={currentSessions} current={displayedSession}
                actions={todoRequests} followups={sessionFollowups} assignmentEvents={eventsBySession} onOpen={showCurrentConversation}
                onAction={(id) => { setTab("overview"); focusEvidence(todoActionCardId(id)); }}
                onReference={actions.addReference} />
            ) : null}
            {!readOnly && showAttentionBanner && !displayedAssignmentClosed && (!attentionSession || attentionSession.id === displayedSessionId)
              ? attentionBanner(displayedSession, false) : null}
            {!readOnly && otherPendingRequests.length > 0 ? (
              <div className="todo-sessions-pending-banner" role="status">
                <span>
                  {otherQuestionSession
                    ? t(
                        "其他会话「{0}」有待回答问题：{1}",
                        otherQuestionSession.title.trim() || t("未命名会话"),
                        formatNeedsMeReason(`等待回答：${otherPendingRequests[0].id}`, otherPendingRequests, todo.id),
                      )
                    : t(
                        "有 {0} 项待你确认：{1}",
                        String(otherPendingRequests.length),
                        otherPendingRequests[0].action.kind === "askUser"
                          ? formatNeedsMeReason(`等待回答：${otherPendingRequests[0].id}`, otherPendingRequests, todo.id)
                          : otherPendingRequests[0].title,
                      )}
                </span>
                <button
                  type="button"
                  className="ghost-button"
                  onClick={() => {
                    if (otherQuestionSession) {
                      showCurrentConversation(otherQuestionSession.id, true);
                    } else {
                      setTab("overview");
                      focusEvidence(todoActionCardId(otherPendingRequests[0].id));
                    }
                  }}
                >
                  {t(otherQuestionSession ? "切到该会话回答" : "查看审批与验收")}
                </button>
              </div>
            ) : null}
            {!readOnly && displayedAssignment?.cancelledAt ? (
              <div className="todo-assignment-cancelled" role="status">
                <div className="todo-assignment-cancelled-main">
                  <strong>{t(displayedAssignment.takenOverByLead ? "分工已取消 · 组长已接管" : "分工已取消")}</strong>
                  <span>{t("此会话只读保留，不能再发送消息或恢复执行。")}</span>
                </div>
                <div className="todo-assignment-cancelled-detail">
                  {displayedAssignment.cancelReason ? <p>{t("取消原因：{0}", displayedAssignment.cancelReason)}</p> : null}
                  <time dateTime={displayedAssignment.cancelledAt}>{dateTime(displayedAssignment.cancelledAt)}</time>
                </div>
              </div>
            ) : null}
            {readOnly && displayedSession ? (
              <div className="todo-history-banner">
                <div className="todo-history-banner-main">
                  <button
                    ref={returnFromHistory}
                    type="button"
                    className="todo-history-back"
                    onClick={() => {
                      if (evidence) backFromEvidence();
                      else if (archived || !activeSession) setTab("overview");
                      else showCurrentConversation(undefined, true);
                    }}
                  >
                    <ArrowLeft size={14} aria-hidden="true" />
                    <span>
                      {t(evidence ? evidence.tab === "memory" ? "返回记忆"
                        : evidence.tab === "followups" ? "返回后台运行" : "返回审批与验收"
                        : archived || !activeSession ? "返回概览" : "返回当前对话")}
                    </span>
                  </button>
                  <span className="todo-history-divider" aria-hidden="true" />
                  <span className="todo-history-title" data-tooltip={displayedSession.title || t("未命名会话")} data-tooltip-overflow="">
                    {displayedSession.title || t("未命名会话")}
                  </span>
                  <span className="todo-history-badge" data-status={displayedSession.status}>
                    {t(sessionStatusLabel[displayedSession.status])}
                    {displayedSession.status === "archived" ? ` · ${dateTime(displayedSession.createdAt)}` : ""}
                  </span>
                  {evidenceSession ? (
                    <span className="todo-history-badge readonly">{t("只读回看")}</span>
                  ) : null}
                </div>
                <div className="todo-history-banner-end">
                  <ConversationIdentity session={displayedSession} events={events} />
                  {evidenceSession && !archived && displayedSession.status !== "archived" && displayedSession.todoId === todo.id ? (
                    <button
                      type="button"
                      className="todo-history-continue"
                      onClick={() => showCurrentConversation(displayedSession.id, true)}
                    >
                      {t("进入继续对话")}
                    </button>
                  ) : null}
                  {historySession && !archived ? (
                    <div className="todo-history-banner-actions">
                      <button
                        type="button"
                        className="ghost-button"
                        disabled={!online || detailBusy}
                        onClick={() => void restoreSession(displayedSession)}
                      >
                        {t("恢复会话")}
                      </button>
                      <button
                        type="button"
                        className="settings-entity-delete"
                        disabled={!online || detailBusy}
                        onClick={() => void deleteSession(displayedSession)}
                      >
                        {t("删除会话")}
                      </button>
                    </div>
                  ) : null}
                </div>
              </div>
            ) : null}
            {historySession && !archived && displayedSession
              && sessionAgentState(displayedSession, allAgents).needsReplacement ? (
              <SessionAgentContinuation session={displayedSession} onSwitched={handleSessionSwitched} />
            ) : null}
            {transcriptError ? (
              <div className="todo-action-source">
                <p className="todo-inline-error" role="alert">{transcriptError}</p>
                <button type="button" className="ghost-button" disabled={!online} onClick={() => retryTranscript((value) => value + 1)}>
                  {t("重试")}
                </button>
              </div>
            ) : !online && displayedSession && !events ? (
              <p className="todo-action-hint" role="status">{t("连接恢复后可用")}</p>
            ) : null}
            <TodoConversation
              session={displayedSession}
              events={events}
              pendingApprovalId={pending?.id}
              emptyTitle={archived ? t("还没有会话") : activeDraftId ? t("新对话") : t("开始对话")}
              emptyContent={!archived ? (
                <DraftHero
                  compact
                  title={activeDraftId ? t("新会话") : t("开始对话")}
                  workspaceLabel={activeWorkspace?.name ?? t("临时工作区")}
                  subtitle={
                    draftAgent && heroRuntime
                      ? draftAgent.name === runtimeLabel[heroRuntime]
                        ? draftAgent.name
                        : `${draftAgent.name} · ${runtimeLabel[heroRuntime]}`
                      : draftAgent?.name
                  }
                >
                  <DraftMemoryHint memoryContext={draftMemories} />
                </DraftHero>
              ) : undefined}
              targetSeq={messageTarget?.sessionId === displayedSessionId ? messageTarget?.seq : undefined}
              targetRequest={messageTarget?.sessionId === displayedSessionId ? messageTarget?.request : undefined}
              {...actions.timeline}
            />
          </>
        ) : null}

        {tab === "sessions" && pending && displayedSession ? (
          <ConversationApproval session={displayedSession} events={events} requester={approvalRequester(displayedSession)}
            busy={!online || detailBusy} onApprove={onApprove} />
        ) : null}

        {tab === "followups" || evidence?.tab === "followups" ? (
          <div hidden={tab !== "followups"}>
            {archived ? (
              <fieldset disabled className="todo-archived-followups">
                <RoutinesView todo={todo} />
              </fieldset>
            ) : <RoutinesView todo={todo} />}
            <TodoBackgroundRuns key={todo.id} todoId={todo.id} sessions={sessions}
              onOpenSession={(session, focusId) => openEvidence(session, "followups", focusId)} />
          </div>
        ) : null}
        {tab === "memory" ? (
          <TodoMemory
            todo={todo}
            session={displayedSession?.status === "archived" ? undefined : displayedSession}
            onOpenSession={(session, focusId) => openEvidence(session, "memory", focusId)}
            onManageMemories={onManageMemories}
          />
        ) : null}

        {tab === "relationships" ? (
          <TodoDelegations todo={todo} sessions={sessions} onOpenTodo={onOpenTodo}
            onOpenConversation={(session) => selectConversation(session, false)} />
        ) : null}

        {tab === "overview" ? (
          <>
            {showAttentionBanner ? attentionBanner(
              attentionSession ?? (activeSession && !isAssignmentClosed(activeSession.assignment) ? activeSession : undefined), true) : null}
            {todo.status === "blocked" && !stageAction && formattedNeedsMeReason ? (
              <div className="todo-attention-banner" role="status">
                <div className="todo-attention-banner-main">
                  <CircleAlert size={16} aria-hidden="true" />{formattedNeedsMeReason}
                </div>
              </div>
            ) : null}
            {prerequisites.length > 0 ? (
              <section className="todo-prerequisites">
                <h3><Link2 size={14} aria-hidden="true" />{t("前置 Todo")}</h3>
                {startBlock && !closed ? <p className="todo-action-hint" role="status">{startBlock}</p> : null}
                <div>
                  {prerequisites.map(({ id, task }) => task ? (
                    <button type="button" key={id} disabled={!onOpenTodo}
                      className={nextStep?.kind === "prerequisite" && id === nextStep.id && onOpenTodo ? "primary-button" : "ghost-button"}
                      onClick={() => onOpenTodo?.(task)} data-tooltip={task.title} data-tooltip-overflow="">
                      <TodoStageIcon status={task.status} />
                      <span>{summarizeTodoTitle(task.title)} · {t(todoStatusLabel[task.status])}</span>
                    </button>
                  ) : !closed && blocker?.id === id ? null : (
                    <span className="chip orange" key={id} data-tooltip={id}>{t("前置 Todo 不可用")}</span>
                  ))}
                </div>
              </section>
            ) : null}
            <div className="card todo-overview-content">
              {showFullTitle ? (
                <section className="todo-full-title">
                  <h3>{t("完整标题")}</h3>
                  <div className="todo-field-content">{fullTitle}</div>
                </section>
              ) : null}
              {todo.doneWhen && !showingReview ? (
                <section>
                  <h3><ListChecks size={15} aria-hidden="true" />{t("完成标准")}</h3>
                  <div className="todo-field-content todo-field-markdown">
                    <Markdown text={todo.doneWhen} />
                  </div>
                </section>
              ) : null}
              {/* An empty description is not worth a section; "编辑" is one click away. */}
              {todo.description ? (
                <section>
                  <h3><FileText size={14} aria-hidden="true" />{t("描述")}</h3>
                  <div className="todo-field-content todo-field-markdown">
                    <Markdown text={todo.description} />
                  </div>
                </section>
              ) : null}
              {progress ? (
                <section className="todo-progress-section">
                  <h3>{t(teamProgress ? "上次汇报" : "最近进展")} · {progress.percent}%
                    <span className="settings-row-meta">{progressAgentName ?? t("Agent")} · {dateTime(progress.reportedAt)}</span>
                  </h3>
                  <div className="todo-field-content">{progress.summary}</div>
                  {progressSession ? (
                    <button type="button" className="ghost-button todo-quiet" onClick={() => selectConversation(progressSession)}>
                      <MessageCircle size={14} aria-hidden="true" />{t("查看汇报会话")}
                    </button>
                  ) : null}
                </section>
              ) : null}
            </div>
            <TodoPullRequests todo={todo} onOpenLink={openLink} />
            <details className="todo-properties">
              <summary>
                <Layers size={14} aria-hidden="true" />{t("属性")}
                <span>
                  {workspaces.length
                    ? `${workspaces.map((workspace) => workspace.name).join("、")}${
                        primaryTodoWorkspace?.kind === "repo" && !temporaryWorkspace
                          ? resolvedDefaultCheckoutMode === "local"
                            ? ` · ${t("本地目录")}`
                            : todo.baseBranch
                              ? ` · ${todo.baseBranch}`
                              : ""
                          : ""
                      }`
                    : t("临时工作区")}
                </span>
                <ChevronDown size={14} aria-hidden="true" />
              </summary>
              <div className="kv">
                <span className="k">{t("状态")}</span>
                <span>{t(todoStatusLabel[todo.status])}
                  {(todo.status === "needs_me" || todo.status === "blocked") && formattedNeedsMeReason
                    ? ` · ${formattedNeedsMeReason}` : ""}</span>
                {todo.completedAt ? (
                  <>
                    <span className="k">{t("完成时间")}</span>
                    <span>{dateTime(todo.completedAt)}</span>
                  </>
                ) : null}
                {closed && todo.plannedStartAt ? <><span className="k">{t("计划开始")}</span><span>{dateTime(todo.plannedStartAt)}</span></> : null}
                {closed && todo.dueAt ? <><span className="k">{t("截止")}</span><span>{dateTime(todo.dueAt)}</span></> : null}
                <span className="k">{t("优先级")}</span>
                <span>{t(priorityLabel[todo.priority])} · {t(quadrantLabel[priorityToQuadrant(todo.priority)])}</span>
                <span className="k">{t("小组")}</span>
                <span>{groupLabel ? `${group?.emoji ? `${group.emoji} ` : ""}${groupLabel}` : t("未分配")}</span>
                <span className="k">{t("Todo 默认 Agent")}</span>
                <span>
                  {assigneeLabel
                    ? group && todo.assigneeAgentId !== group.leadAgentId
                      ? t("{0}（指定成员，未启用组长派工）", assigneeLabel)
                      : assigneeLabel
                    : leadLabel
                      ? t("{0}（组长）", leadLabel)
                      : t("启动时使用默认 Agent")}
                </span>
                <span className="k">{t("工作区")}</span>
                <span>{workspaces.length > 0 ? workspaces.map((workspace) => workspace.name).join("、") : t("临时工作区")}</span>
                {primaryTodoWorkspace?.kind === "repo" && !temporaryWorkspace ? (
                  <>
                    <span className="k">{t("工作目录模式")}</span>
                    <span>
                      {resolvedDefaultCheckoutMode === "local"
                        ? t("本地目录")
                        : todo.baseBranch
                          ? t("独立分支 · {0}", todo.baseBranch)
                          : t("独立分支")}
                    </span>
                  </>
                ) : null}
                <span className="k">{t("来源")}</span>
                <span>{sourceLabel(todo.source)}</span>
                {todo.tags.length > 0 ? (
                  <>
                    <span className="k">{t("标签")}</span>
                    <span>
                      {todo.tags.map((tag) => (
                        <span className="chip dim" key={tag} style={{ marginRight: 4 }}>{tag}</span>
                      ))}
                    </span>
                  </>
                ) : null}
                <span className="k">{t("创建时间")}</span>
                <span>{dateTime(todo.createdAt)}</span>
              </div>
            </details>
            <footer className="todo-overview-footer">
              <div className="todo-overview-tools">
                <button type="button" className="ghost-button todo-quiet" onClick={() => void copyHandoff()}>
                  <Copy size={14} aria-hidden="true" />{t("复制交接摘要")}
                </button>
                {onOpenSharedCopy ? <TodoCopyActions todo={todo} onOpen={onOpenSharedCopy} /> : null}
              </div>
              <div className="todo-overview-lifecycle">
                <div className="todo-workflow-actions">
                  {!archived ? (
                    <button type="button" className="ghost-button" disabled={!online || detailBusy || (!closed && Boolean(closureBlock))}
                      aria-describedby={!online || (!closed && closureBlock) ? "todo-close-hint" : undefined}
                      onClick={() => void updateStatus(closed ? "ready" : "done")}>
                      {closed ? <RotateCcw size={14} aria-hidden="true" /> : <CircleCheck size={14} aria-hidden="true" />}
                      {t(closed ? "重新打开" : "标记完成")}
                    </button>
                  ) : null}
                  <button type="button" className="ghost-button todo-quiet todo-more" ref={moreButton}
                    popoverTarget={moreId} aria-label={t("更多操作")} data-tooltip={t("更多操作")}>
                    <Ellipsis size={17} aria-hidden="true" />
                  </button>
                  <div id={moreId} role="group" aria-label={t("更多操作")} popover="auto" tabIndex={-1}
                    className="choice-popover todo-more-actions"
                    onToggle={(event) => {
                      if (event.newState === "open") event.currentTarget.focus({ preventScroll: true });
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Escape") {
                        event.preventDefault();
                        event.stopPropagation();
                        event.currentTarget.hidePopover();
                        moreButton.current?.focus({ preventScroll: true });
                      } else navigateButtons(event, true);
                    }}
                    onClick={(event) => {
                      if ((event.target as Element).closest("button")) {
                        event.currentTarget.hidePopover();
                        moreButton.current?.focus({ preventScroll: true });
                      }
                    }}>
                    {!archived ? (
                      <button type="button" disabled={!online || detailBusy || Boolean(closureBlock)}
                        aria-describedby={!online || closureBlock ? "todo-close-hint" : undefined}
                        onClick={() => void updateStatus("archived")}>
                        <Archive size={14} aria-hidden="true" />{t("归档")}
                      </button>
                    ) : null}
                    <button type="button" className="todo-delete" disabled={!online || detailBusy || running}
                      onClick={() => void deleteTodo()}>
                      <Trash2 size={14} aria-hidden="true" />{t("删除 Todo")}
                    </button>
                  </div>
                </div>
                {!online || (!archived && closureBlock) || runningBlock ? (
                  // The pending request cards sit right above; keep the reason for assistive tech only.
                  <p id="todo-close-hint" className={online && !archived && pendingRequests.length > 0
                    ? "todo-action-hint sr-only" : "todo-action-hint"}>
                    {!online ? t("连接恢复后可用") : (!archived && closureBlock) || runningBlock}
                  </p>
                ) : null}
              </div>
            </footer>
          </>
        ) : null}

        {tab === "plan" ? (
          <>
            {todo.plan.length === 0 ? (
              <EmptyState
                icon="tasks"
                title={t("还没有计划")}
                action={!closed && !startBlock ? (
                  <button
                    className="primary-button"
                    onClick={() => {
                      const prompt = t("先帮我拆一下计划，按步骤列出，不要直接改代码。");
                      setConversationDraft(composerKey, (current) => ({ text: [current.text.trimEnd(), prompt].filter(Boolean).join("\n\n") }));
                      showCurrentConversation(undefined, true);
                    }}
                  >
                    <ClipboardList size={15} aria-hidden="true" />{t("让 Agent 拆计划")}
                  </button>
                ) : undefined}
              >
                {closed ? null : startBlock ?? t("开一个会话，让 Agent 先只读分析、拆出可验证的步骤。")}
              </EmptyState>
            ) : (
              todo.plan.map((step) => {
                const icon = planIcon(step.status);
                return (
                  <div
                    className={`plan-step${step.status === "blocked" || step.status === "failed" ? " attention" : ""}`}
                    key={step.id}
                  >
                    <span className={`step-icon ${icon.className}`}><icon.Icon size={14} aria-hidden="true" /></span>
                    <div className="step-main">
                      <b>{step.title}</b>
                      {step.detail ? <div className="step-sub">{step.detail}</div> : null}
                      <div className="step-sub">
                        <span>{step.status === "done" ? t("完成") : step.status === "running" ? t("进行中") : step.status === "blocked" ? t("阻塞") : step.status === "failed" ? t("失败") : t("待开始")}</span>
                        {step.agentId ? (
                          <span>
                            · {agentNameForId(step.agentId, allAgents, latestSessionAgentSnapshot(step.agentId, sessions).name) ?? step.agentId}
                          </span>
                        ) : null}
                      </div>
                    </div>
                    {step.completedAt ? (
                      <span className="step-time">{clockTime(step.completedAt)}</span>
                    ) : null}
                  </div>
                );
              })
            )}
          </>
        ) : null}

        {tab === "diff" ? (
          <>
            {displayedSession?.worktreePath ? (
              <SessionChangesPanel taskBase={diff?.baseBranch ?? undefined} preferTaskBase={Boolean(diff?.clean && diff.aheadCommits > 0)} session={displayedSession} events={events} onFeedback={readOnly ? undefined : (feedback) => {
                actions.addReference(reviewReference(displayedSession.id, feedback));
                showCurrentConversation(displayedSession.id, true);
              }} />
            ) : null}
            {!displayedSession ? (
              <EmptyState icon="conversation" title={t("还没有会话")}>
                {archived ? null : t("先开一个会话，Agent 的改动会出现在这里。")}
              </EmptyState>
            ) : !displayedSession.worktreePath ? (
              <EmptyState icon="folder" title={t("这个会话没有独立工作目录")}>
                {t("临时目录或非 git 工作区不支持 diff 合并。")}
              </EmptyState>
            ) : !online && !diff ? (
              <p role="status" className="todo-action-hint">{t("连接恢复后可用")}</p>
            ) : diffLoading && online ? (
              <div className="card" style={{ color: "var(--muted)" }}>{t("读取变更…")}</div>
            ) : diffError ? (
              <div className="card todo-action-source">
                <p className="todo-inline-error" role="alert">{diffError}</p>
                <button type="button" className="ghost-button" disabled={!online} onClick={() => setDiffNonce((value) => value + 1)}>
                  {t("重试")}
                </button>
              </div>
            ) : diff ? (() => {
              const isManagedWorktree =
                displayedSession?.branch !== null &&
                Boolean((displayedSession?.branch ?? diff.branch)?.startsWith("agenta/"));
              return (
                <>
                  <div className="card">
                    <h3>{t("工作区")}</h3>
                    <div className="kv">
                      <span className="k">{t("分支")}</span>
                      <span>
                        {isManagedWorktree
                          ? (diff.branch ?? "—")
                          : (diff.branch ? t("{0}（本地目录）", diff.branch) : t("本地目录"))}
                      </span>
                      <span className="k">{t("基线")}</span>
                      <span>{diff.baseBranch ?? "—"}</span>
                      <span className="k">{t("远端")}</span>
                      <span data-tooltip={diff.remote ?? undefined}>
                        {diff.remote
                          ? `${diff.github ? "GitHub" : t("其他远端")} · ${diff.ghAvailable ? t("gh 已安装") : t("gh 未安装")}`
                          : t("本地仓库")}
                      </span>
                      <span className="k">{t("状态")}</span>
                      <span>
                        {diff.aheadCommits > 0
                          ? t("领先基线 {0} 个提交", diff.aheadCommits)
                          : t("与基线一致")}
                        {diff.clean ? "" : t("，有未提交变更")}
                      </span>
                    </div>
                    <div className="step-sub" data-tooltip={diff.path} data-tooltip-overflow="" style={{ marginTop: 8 }}>
                      {diff.path}
                    </div>
                  </div>
                  {worktreeError && !confirmMerge ? <p className="todo-inline-error" role="alert">{worktreeError}</p> : null}
                  {!isManagedWorktree ? (
                    <p className="todo-action-hint">{t("当前会话直接在本地主目录中修改，无需合并或清理 worktree。")}</p>
                  ) : null}
                  {!readOnly && isManagedWorktree && (changesBusy || !online) ? (
                    <p id="todo-worktree-hint" className="todo-action-hint">
                      {t(!online ? "连接恢复后可用" : finishing || cleaning ? "处理中…" : "当前回合结束后可用")}
                    </p>
                  ) : null}
                  <div className="todo-workflow-actions">
                    {!readOnly && isManagedWorktree ? (
                      <button type="button" className="primary-button" disabled={!diff.hasChanges || !canChangeWorktree}
                        aria-describedby={changesBusy || !online ? "todo-worktree-hint" : undefined}
                        onClick={() => {
                          setWorktreeError(undefined);
                          setConfirmMerge(diff.github ? "remote" : "local");
                        }}>
                        {finishing ? t("处理中…") : diff.github ? t(diff.ghAvailable ? "创建 PR" : "推送分支")
                          : t("合并到 {0}", diff.baseBranch ?? "主分支")}
                      </button>
                    ) : null}
                    {!readOnly && isManagedWorktree && diff.github && (
                      <button type="button" className="ghost-button" disabled={!diff.hasChanges || !canChangeWorktree}
                        onClick={() => { setWorktreeError(undefined); setConfirmMerge("local"); }}>
                        {t("仅本地合并到 {0}", diff.baseBranch ?? t("主分支"))}
                      </button>
                    )}
                    <button type="button" className="ghost-button" disabled={!online || finishing || cleaning}
                      onClick={() => setDiffNonce((value) => value + 1)}>{t("刷新")}</button>
                    {!readOnly && isManagedWorktree ? (
                      <button type="button" className="ghost-button" disabled={diff.hasChanges || !canChangeWorktree}
                        data-tooltip={diff.hasChanges ? t("先合并或清空改动，避免丢失工作") : t("删除 worktree 和已合并的 agenta 分支")}
                        aria-describedby={changesBusy || !online ? "todo-worktree-hint" : undefined}
                        onClick={() => void cleanup()}>{t(cleaning ? "清理中…" : "清理 worktree")}</button>
                    ) : null}
                  </div>
                </>
              );
            })() : null}
          </>
        ) : null}
        {tab === "sessions" && !readOnly ? (
          <>
          {displayedSession && sessionAgentState(displayedSession, allAgents).needsReplacement ? (
            <SessionAgentContinuation session={displayedSession} onSwitched={handleSessionSwitched} />
          ) : null}
          <ConversationComposer
            key={activeDraftId ?? displayedSessionId ?? "todo"}
            session={displayedSession} draftAgent={draftAgent} availableAgents={composerAgents}
            preferAgentPreset={composerAgents.some((entry) => entry.id === draftAgentChoice)}
            onSelectDraftAgent={(agentId) => {
              if (!activeDraftId) return;
              setDraftAgents((prev) => ({ ...prev, [activeDraftId]: agentId }));
              setDraftTargets((prev) => omitKey(prev, activeDraftId));
              setDraftOverrides((prev) => omitKey(prev, activeDraftId));
            }}
            onDraftTargetChange={updateDraftTarget}
            onDraftOverrideChange={updateDraftOverride}
            draftTarget={activeDraftId ? draftOverrides[activeDraftId] : undefined}
            events={events} connected={online}
            followup={displayedSession && sessionFollowupDetails.get(displayedSession.id)}
            followupAt={displayedSession && sessionFollowups.get(displayedSession.id)}
            submitting={detailBusy} stopping={displayedSession !== undefined && stopping === displayedSession.id}
            draftKey={composerKey}
            draftPatch={actions.draftPatch} onDraftPatchApplied={actions.consumePatch}
            focusOnMount={messageTarget?.sessionId !== displayedSessionId || messageTarget?.seq === undefined}
            onSend={send}
            submitBlock={assignmentBlock ?? (displayedSession
              && sessionAgentState(displayedSession, allAgents).needsReplacement
              ? t("请先选择其他 Agent 继续此对话") : undefined) ?? startBlock}
            todoId={todo.id} groupId={todo.groupId ?? undefined} projectId={todo.projectId ?? undefined}
            onStop={(session) => void interrupt(session)} inputRef={composeRef}
            workspaceIsGit={activeWorkspace?.kind === "repo" && (Boolean(displayedSession) || !temporaryWorkspace)}
            workspaceName={activeWorkspace?.name}
            workspaceDefaultBranch={activeWorkspace?.defaultBranch}
            defaultCheckoutMode={resolvedDefaultCheckoutMode}
            defaultBaseBranch={todo.baseBranch}
            checkoutChoice={activeDraftCheckout}
            onCheckoutChoiceChange={(next) =>
              setDraftCheckouts((prev) => ({ ...prev, [draftTargetSlot]: next }))
            }
            reviewWorkspaceId={activeWorkspaceId}
            onOpenChanges={openChanges}
            bannerSlot={
              !readOnly && sessionPendingQuestions.length > 0 ? (
                <PendingQuestionBanner
                  questions={sessionPendingQuestions}
                  disabled={!online || detailBusy}
                  onAnswer={answerSessionQuestion}
                />
              ) : undefined
            }
          />
          </>
        ) : null}
      </div>
      {!readOnly ? actions.dialog : null}

      {projectSession && onSessionProject && !archived ? (
        <PromoteConversationDialog session={projectSession} onClose={() => setProjectSession(undefined)}
          onProject={onSessionProject} />
      ) : null}

      {confirmMerge && diff && !readOnly ? (
        <Modal
          title={
            confirmMerge === "remote"
              ? diff.ghAvailable
                ? t("创建 GitHub PR")
                : t("推送分支")
              : t("仅本地合并到 {0}", diff.baseBranch ?? "主分支")
          }
          onClose={() => setConfirmMerge(null)}
          footer={
            <>
              <button className="ghost-button" onClick={() => setConfirmMerge(null)}>
                {t("取消")}
              </button>
              <button className="primary-button" disabled={!canChangeWorktree || !diff.hasChanges} onClick={() => void merge()}>
                {finishing
                  ? t("处理中…")
                  : confirmMerge === "remote"
                    ? diff.ghAvailable
                      ? t("确认创建")
                      : t("确认推送")
                    : t("确认合并")}
              </button>
            </>
          }
        >
          <div style={{ lineHeight: 1.65 }}>
            {worktreeError ? <p className="todo-inline-error" role="alert">{worktreeError}</p> : null}
            {confirmMerge === "remote" ? (
              <>
                {t("会把会话 worktree 里的改动提交到") + " "} <code>{diff.branch}</code>{t("，推送到")}{" "}
                <code>origin</code>
                {diff.ghAvailable
                  ? t("，然后用 gh 创建 PR。")
                  : t("。当前没有安装 gh，推送后会给出 compare 链接，由你手动创建 PR。")}
                {t("不会直接改动") + " "} <code>{diff.baseBranch ?? t("主分支")}</code>。
              </>
            ) : (
              <>
                {t("会把会话 worktree 里的改动提交到") + " "} <code>{diff.branch}</code>{t("，再合并到")}{" "}
                <code>{diff.baseBranch}</code>{t("。主仓库必须干净且停在基线分支。")}
              </>
            )}
          </div>
        </Modal>
      ) : null}

      {finishResult ? (
        <Modal
          title={
            finishResult.mode === "pr"
              ? t("PR 已创建")
              : finishResult.mode === "manual"
                ? t("分支已处理")
                : t("合并完成")
          }
          onClose={() => setFinishResult(null)}
          footer={
            <>
              {finishResult.prUrl ? (
                <button
                  className="primary-button"
                  onClick={() => openLink(finishResult.prUrl!)}
                >
                  {t("打开链接")}
                </button>
              ) : null}
              <button className="ghost-button" onClick={() => setFinishResult(null)}>
                {t("关闭")}
              </button>
            </>
          }
        >
          <div style={{ lineHeight: 1.65 }}>
            <p>{finishResult.message}</p>
            {finishResult.prUrl ? (
              <div className="card">
                <div className="step-sub">{t("PR / Compare 链接")}</div>
                <a
                  href={finishResult.prUrl}
                  onClick={(event) => {
                    event.preventDefault();
                    if (finishResult.prUrl) openLink(finishResult.prUrl);
                  }}
                >
                  {finishResult.prUrl}
                </a>
              </div>
            ) : null}
            <div className="kv" style={{ marginTop: 10 }}>
              <span className="k">{t("分支")}</span>
              <span>{finishResult.branch ?? "—"}</span>
              <span className="k">{t("基线")}</span>
              <span>{finishResult.baseBranch ?? "—"}</span>
              <span className="k">{t("已推送")}</span>
              <span>{finishResult.pushed ? t("是") : t("否")}</span>
            </div>
          </div>
        </Modal>
      ) : null}

      {editing && !archived ? (
        <EditTodoModal
          key={todo.id}
          todo={todo}
          hasSessions={sessions.length > 0}
          closureBlock={closureBlock}
          returnFocus={editButton}
          busy={detailBusy}
          onClose={() => setEditing(false)}
          onSaved={async () => {
            setEditing(false);
            await refresh().catch(() => {});
          }}
        />
      ) : null}
    </ConversationArtifactWorkspace>
  );
}

export function EditTodoModal({
  todo,
  hasSessions,
  closureBlock,
  returnFocus,
  busy,
  onClose,
  onSaved,
}: {
  todo: Todo;
  hasSessions: boolean;
  closureBlock?: string;
  returnFocus: React.RefObject<HTMLButtonElement | null>;
  busy: boolean;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const { rpc, bootstrap, connection, refresh, toast } = useApp();
  const { canAddDirectory, addingDirectory, addWorkspace, mergeWorkspaces } = useAddWorkspace();
  const [creatingEntity, setCreatingEntity] = useState<"group" | "agent" | null>(null);
  const [original] = useState(todo);
  const projects = bootstrap?.projects;
  const [originalProjectId] = useState(() => projects ? todoProject(original, projects)?.id ?? "" : "");
  const [projectId, setProjectId] = useState(originalProjectId);
  const [title, setTitle] = useState(original.title);
  const [description, setDescription] = useState(original.description);
  const [doneWhen, setDoneWhen] = useState(original.doneWhen);
  const [autoDoneWhen, setAutoDoneWhen] = useState(() =>
    isAutoDoneWhen(original.doneWhen, original.title, original.description),
  );
  const [criteriaBase, setCriteriaBase] = useState(original);
  const [status, setStatus] = useState<TodoStatus>(original.status);
  const [priority, setPriority] = useState<Priority>(original.priority);
  const [tagsText, setTagsText] = useState((original.tags ?? []).join(", "));
  const originalDueAt = original.dueAt ? localDateTimeInput(new Date(original.dueAt)) : "";
  const originalPlannedStart = original.plannedStartAt ? localDateTimeInput(new Date(original.plannedStartAt)) : "";
  const [plannedStart, setPlannedStart] = useState(originalPlannedStart);
  const [originalPrerequisites] = useState(() => original.prerequisiteIds ?? []);
  const [prerequisiteIds, setPrerequisiteIds] = useState(originalPrerequisites);
  const [dueAt, setDueAt] = useState(originalDueAt);
  const [groupId, setGroupId] = useState(original.groupId ?? "");
  const [assigneeId, setAssigneeId] = useState(original.assigneeAgentId ?? "");
  const [workspaceIds, setWorkspaceIds] = useState(original.workspaceIds);
  const [checkoutModeChoice, setCheckoutModeChoice] = useState<SessionCheckoutMode | null>(
    original.checkoutMode ?? null,
  );
  const [baseBranch, setBaseBranch] = useState<string | null>(original.baseBranch ?? null);
  const [saving, setSaving] = useState(false);
  const savingRequest = useRef(false);
  const [saveError, setSaveError] = useState<string>();
  const todos = bootstrap?.todos ?? [];
  const dependents = todoDependentIds(original.id, todos);
  const prerequisitesChanged = prerequisiteIds.length !== originalPrerequisites.length ||
    prerequisiteIds.some((id) => !originalPrerequisites.includes(id));

  const groups = bootstrap?.groups ?? [];
  const activeGroupOptions = groups.filter((entry) => !entry.archived);
  const group = groups.find((entry) => entry.id === groupId);
  const compatibleGroupIds = new Set(
    groups
      .filter((entry) => workspaceIds.every((id) => groupAllowsWorkspace(entry, id)))
      .map((entry) => entry.id),
  );
  const groupMemberIds = new Set(
    group
      ? [
          group.leadAgentId,
          ...(bootstrap?.memberships ?? [])
            .filter((entry) => entry.groupId === group.id)
            .map((entry) => entry.agentId),
        ]
      : [],
  );
  const agents = [...(bootstrap?.agents ?? [])].sort((a, b) => {
    if (!group) return 0;
    const rank = (id: string) => (id === group.leadAgentId ? 2 : groupMemberIds.has(id) ? 1 : 0);
    return rank(b.id) - rank(a.id);
  });
  const activeAgentOptions = agents.filter((entry) => !entry.archived);
  const editGroupLead = group ? agents.find((entry) => entry.id === group.leadAgentId) : undefined;
  const editGroupLeadLabel = editGroupLead
    ? agentOptionLabel(editGroupLead)
    : group ? agentNameForId(group.leadAgentId, agents) : undefined;
  const selectedAssignee = assigneeId ? agents.find((entry) => entry.id === assigneeId) : undefined;
  const selectedAssigneeLabel = selectedAssignee
    ? agentOptionLabel(selectedAssignee)
    : assigneeId ? agentNameForId(assigneeId, agents) : undefined;
  const nonLeadAssignee = Boolean(group && assigneeId && assigneeId !== group.leadAgentId);
  const workspaces = mergeWorkspaces(bootstrap?.workspaces ?? []);
  const selectedProject = projects?.find((entry) => entry.id === projectId);
  const workspaceIdsChanged =
    workspaceIds.length !== original.workspaceIds.length ||
    workspaceIds.some((id) => !original.workspaceIds.includes(id));
  const isTemporary = workspaceIdsChanged ? workspaceIds.length === 0 : original.temporaryWorkspace;
  const primaryWorkspaceId =
    workspaceIds[0] ?? (!isTemporary ? selectedProject?.workspaceId ?? undefined : undefined);
  const primaryWorkspace = primaryWorkspaceId
    ? workspaces.find((entry) => entry.id === primaryWorkspaceId)
    : undefined;
  const isGitWorkspace = !isTemporary && primaryWorkspace?.kind === "repo";
  const inheritedCheckoutMode: SessionCheckoutMode =
    selectedProject?.defaultCheckoutMode
    ?? bootstrap?.settings.defaultTodoCheckoutMode
    ?? "worktree";
  const effectiveCheckoutMode: SessionCheckoutMode = checkoutModeChoice ?? inheritedCheckoutMode;
  const effectiveBaseBranch =
    isGitWorkspace && effectiveCheckoutMode === "worktree"
      ? (baseBranch?.trim() || null)
      : null;
  const workspaceOptions = workspaces.map((workspace) => ({
    value: workspace.id,
    label: workspace.name,
    description: workspace.path,
    icon: <WorkspaceBadge name={workspace.name} />,
    disabled: Boolean(group && !groupAllowsWorkspace(group, workspace.id)),
  }));

  const parsedTags = Array.from(
    new Set(tagsText.split(/[,，]/).map((tag) => tag.trim()).filter(Boolean)),
  );
  const tagsChanged = JSON.stringify(parsedTags) !== JSON.stringify(original.tags ?? []);
  const invalidDates = Boolean(
    plannedStart && dueAt && Date.parse(plannedStart) > Date.parse(dueAt),
  );
  const groupChanged = groupId !== (original.groupId ?? "");
  const assigneeChanged = assigneeId !== (original.assigneeAgentId ?? "");
  const workspaceConflict = group && !compatibleGroupIds.has(group.id);
  const invalidAssignment = workspaceConflict && (groupChanged || workspaceIdsChanged);
  const invalidStatus = Boolean(closureBlock && status !== original.status && (status === "done" || status === "archived"));
  const suggestedDoneWhen = title.trim()
    ? draftDoneWhen([title.trim(), description.trim()].filter(Boolean).join("\n\n"), title.trim())
    : "";
  const criteriaChanged = doneWhen !== criteriaBase.doneWhen;
  const criteriaConflict = criteriaChanged && (todo.doneWhen !== criteriaBase.doneWhen ||
    (todo.doneWhenRevision ?? null) !== (criteriaBase.doneWhenRevision ?? null));
  const normalizedOriginalBase = original.baseBranch?.trim() || null;
  const checkoutModeChanged =
    isGitWorkspace && checkoutModeChoice !== (original.checkoutMode ?? null);
  const baseBranchChanged =
    isGitWorkspace && effectiveBaseBranch !== normalizedOriginalBase;
  const dirty = title !== original.title || description !== original.description || criteriaChanged ||
    status !== original.status || priority !== original.priority ||
    tagsChanged || projectId !== originalProjectId ||
    plannedStart !== originalPlannedStart || dueAt !== originalDueAt || prerequisitesChanged ||
    groupChanged || assigneeChanged || workspaceIdsChanged || checkoutModeChanged || baseBranchChanged;
  const saveDisabled = saving || busy || connection !== "online" || invalidStatus || invalidAssignment ||
    invalidDates || criteriaConflict || !title.trim();

  function close() {
    if (savingRequest.current || (dirty && !window.confirm(t("放弃当前 Todo 草稿？")))) return;
    onClose();
  }

  function updateWorkspaceIds(next: string[]) {
    if ((next[0] ?? "") !== (workspaceIds[0] ?? "")) {
      setBaseBranch(null);
    }
    setWorkspaceIds(next);
  }

  function changeGroup(nextGroupId: string) {
    if (nextGroupId && !compatibleGroupIds.has(nextGroupId)) return;
    if (nextGroupId === groupId) return;
    const nextGroup = groups.find((entry) => entry.id === nextGroupId);
    const isMember = bootstrap?.memberships.some(
      (membership) => membership.groupId === nextGroupId && membership.agentId === assigneeId,
    );
    if (nextGroup && assigneeId && nextGroup.leadAgentId !== assigneeId && !isMember) {
      const name = selectedAssigneeLabel ?? t("当前 Agent 不可用");
      if (!window.confirm(t("切换小组会清除默认 Agent「{0}」。继续？", name))) return;
      setAssigneeId("");
    }
    setGroupId(nextGroupId);
  }

  async function save() {
    if (saveDisabled || savingRequest.current) return;
    savingRequest.current = true;
    setSaving(true);
    setSaveError(undefined);
    try {
      const nextCheckoutMode = isGitWorkspace && checkoutModeChanged ? checkoutModeChoice : null;
      const clearBaseBranch = isGitWorkspace && baseBranchChanged && effectiveBaseBranch === null;
      const nextBaseBranch = isGitWorkspace && baseBranchChanged && effectiveBaseBranch !== null
        ? effectiveBaseBranch
        : null;
      const params: UpdateTodoParams = {
        id: original.id,
        ...(projectId && projectId !== originalProjectId ? { projectId } : {}),
        title: title !== original.title ? title.trim() : null,
        description: description !== original.description ? description : null,
        doneWhen: criteriaChanged ? doneWhen : null,
        status: status !== original.status ? status : null,
        priority: priority !== original.priority ? priority : null,
        quadrant: priority !== original.priority ? priorityToQuadrant(priority) : null,
        dueAt: dueAt && dueAt !== originalDueAt ? new Date(dueAt).toISOString() : null,
        clearDueAt: !dueAt && dueAt !== originalDueAt,
        plannedStartAt: plannedStart && plannedStart !== originalPlannedStart ? new Date(plannedStart).toISOString() : null,
        clearPlannedStartAt: !plannedStart && plannedStart !== originalPlannedStart,
        prerequisiteIds: prerequisitesChanged ? prerequisiteIds : null,
        groupId: groupChanged ? groupId || null : null,
        clearGroup: groupChanged && !groupId,
        assigneeAgentId: assigneeChanged ? assigneeId || null : null,
        clearAssignee: assigneeChanged && !assigneeId,
        workspaceIds: workspaceIdsChanged
          ? [
              ...original.workspaceIds.filter((id) => workspaceIds.includes(id)),
              ...workspaceIds.filter((id) => !original.workspaceIds.includes(id)),
            ]
          : null,
        temporaryWorkspace: workspaceIdsChanged ? workspaceIds.length === 0 : null,
        ...(nextCheckoutMode ? { checkoutMode: nextCheckoutMode } : {}),
        ...(nextBaseBranch ? { baseBranch: nextBaseBranch } : {}),
        ...(clearBaseBranch ? { clearBaseBranch: true } : {}),
        needsMeReason: null,
        clearNeedsMe: null,
        progress: null,
        plan: null,
        tags: tagsChanged ? parsedTags : null,
      };
      await rpc("todo.update", params);
      await onSaved();
    } catch (error) {
      setSaveError(error instanceof Error ? t(error.message) : t("保存失败"));
    } finally {
      savingRequest.current = false;
      setSaving(false);
    }
  }

  return (
    <>
      <Modal
        title={t("编辑 Todo")}
        width={660}
        initialFocus="#edit-todo-title"
        returnFocus={returnFocus}
        onClose={close}
        footer={
          <>
            <button className="ghost-button" disabled={saving} onClick={close}>
              {t("取消")}
            </button>
            <button className="primary-button" disabled={saveDisabled} onClick={() => void save()}>
              {saving ? t("保存中…") : t("保存")}
            </button>
          </>
        }
      >
      {saveError ? <p className="todo-inline-error" role="alert">{saveError}</p> : null}
      {connection !== "online" ? <p className="todo-action-hint" role="status">{t("连接恢复后可用")}</p> : null}
      <fieldset disabled={saving} style={{ border: 0, margin: 0, padding: 0, minWidth: 0, display: "flex", flexDirection: "column", gap: 12 }}>
        {projects?.length && projectId ? (
          <div>
            <label htmlFor="edit-todo-project" className="field-label">{t("所属项目")}</label>
            <ChoiceSelect id="edit-todo-project" value={projectId}
              options={projects.filter((project) => !project.archived || project.id === originalProjectId)
                .map((project) => {
                  const title = projectName(project, t("个人待办"));
                  return {
                    value: project.id,
                    label: title,
                    icon: project.workspaceId ? <WorkspaceBadge name={title} /> : <UnsetIcon />,
                  };
                })}
              onChange={setProjectId} />
          </div>
        ) : null}
        <div>
          <label className="field-label" htmlFor="edit-todo-title">{t("标题")}</label>
          <input id="edit-todo-title" className="text-input" required value={title}
            aria-invalid={!title.trim()} aria-describedby={!title.trim() ? "edit-todo-title-error" : undefined}
            onChange={(event) => {
              const nextTitle = event.target.value;
              setTitle(nextTitle);
              if (autoDoneWhen && nextTitle.trim()) {
                const content = [nextTitle.trim(), description.trim()].filter(Boolean).join("\n\n");
                setDoneWhen(draftDoneWhen(content, nextTitle.trim()));
              }
            }} />
          {!title.trim() ? <p id="edit-todo-title-error" className="todo-inline-error">{t("Todo 标题不能为空")}</p> : null}
        </div>
        <div>
          <label className="field-label" htmlFor="edit-todo-description">{t("描述")}</label>
          <MarkdownField
            id="edit-todo-description"
            className="textarea"
            aria-label={t("描述")}
            value={description}
            disabled={saving}
            onChange={(nextDescription) => {
              setDescription(nextDescription);
              if (autoDoneWhen && title.trim()) {
                const content = [title.trim(), nextDescription.trim()].filter(Boolean).join("\n\n");
                setDoneWhen(draftDoneWhen(content, title.trim()));
              }
            }}
          />
        </div>
        <div>
          <div className="todo-edit-criteria-header">
            <label className="field-label" htmlFor="edit-todo-criteria">{t("完成标准")}</label>
            {suggestedDoneWhen ? (
              autoDoneWhen && doneWhen.trim() === suggestedDoneWhen ? (
                <span className="todo-edit-criteria-hint">{t("自动跟随标题")}</span>
              ) : doneWhen.trim() !== suggestedDoneWhen ? (
                <button
                  type="button"
                  className="todo-edit-criteria-action"
                  onClick={() => {
                    setDoneWhen(suggestedDoneWhen);
                    setAutoDoneWhen(true);
                  }}
                >
                  {t("按标题同步")}
                </button>
              ) : null
            ) : null}
          </div>
          <MarkdownField
            id="edit-todo-criteria"
            className="textarea"
            aria-label={t("完成标准")}
            value={doneWhen}
            disabled={saving}
            onChange={(nextDoneWhen) => {
              setDoneWhen(nextDoneWhen);
              setAutoDoneWhen(false);
            }}
          />
          {criteriaConflict ? (
            <>
              <p className="todo-inline-error" role="alert">{t("完成标准已更新。请核对当前版本后再保存。")}</p>
              <div className="todo-field-content todo-field-markdown">
                <span className="todo-field-markdown-label">{t("当前完成标准")}</span>
                {todo.doneWhen.trim()
                  ? <Markdown text={todo.doneWhen} />
                  : <span>{t("未填写完成标准")}</span>}
              </div>
              <button type="button" className="ghost-button" onClick={() => setCriteriaBase(todo)}>
                {t("核对后保留我的完成标准")}
              </button>
              <button type="button" className="ghost-button" onClick={() => {
                setCriteriaBase(todo);
                setDoneWhen(todo.doneWhen);
                setAutoDoneWhen(isAutoDoneWhen(todo.doneWhen, title, description));
              }}>{t("使用当前完成标准")}</button>
            </>
          ) : null}
        </div>
        <div className="form-row-2">
          <div>
            <label className="field-label" htmlFor="edit-todo-status">{t("状态")}</label>
            <ChoiceSelect
              id="edit-todo-status"
              value={status}
              options={statusOptions.map((value) => ({
                value, label: t(todoStatusLabel[value]),
                disabled: Boolean(closureBlock && value !== original.status && (value === "done" || value === "archived")),
              }))}
              onChange={setStatus}
            />
            {closureBlock ? <p className="todo-action-hint">{closureBlock}</p> : null}
          </div>
          <div>
            <label className="field-label" htmlFor="edit-todo-priority">{t("优先级")}</label>
            <ChoiceSelect
              id="edit-todo-priority"
              value={priority}
              options={priorityOptions.map((value) => ({ value, label: t(priorityLabel[value]) }))}
              onChange={setPriority}
            />
          </div>
        </div>
        <div>
          <label className="field-label" htmlFor="edit-todo-tags">{t("标签（逗号分隔）")}</label>
          <input
            id="edit-todo-tags"
            className="text-input"
            value={tagsText}
            onChange={(event) => setTagsText(event.target.value)}
            placeholder={t("例如：前端, 紧急修复")}
          />
        </div>
        <div className="form-row-2">
          <div>
            <label className="field-label" htmlFor="edit-todo-planned">{t("计划开始")}</label>
            <div className="todo-date-control">
              <input className="text-input" id="edit-todo-planned" type="datetime-local"
                value={plannedStart} onChange={(event) => setPlannedStart(event.target.value)} />
              {plannedStart ? (
                <button
                  type="button"
                  className="ghost-button todo-date-clear"
                  aria-label={t("清空")}
                  data-tooltip={t("清空")}
                  onClick={() => setPlannedStart("")}
                >
                  <X size={14} aria-hidden="true" />
                </button>
              ) : null}
            </div>
          </div>
          <div>
            <label className="field-label" htmlFor="edit-todo-due">{t("截止时间")}</label>
            <div className="todo-date-control">
              <input
                className="text-input"
                id="edit-todo-due"
                type="datetime-local"
                value={dueAt}
                onChange={(event) => setDueAt(event.target.value)}
              />
              {dueAt ? (
                <button
                  type="button"
                  className="ghost-button todo-date-clear"
                  aria-label={t("清空")}
                  data-tooltip={t("清空")}
                  onClick={() => setDueAt("")}
                >
                  <X size={14} aria-hidden="true" />
                </button>
              ) : null}
            </div>
          </div>
        </div>
        {invalidDates ? <p className="todo-inline-error" role="alert">{t("计划开始时间必须早于或等于截止时间。")}</p> : null}
        <div className="form-row-2">
          <div>
            <div className="field-label" id="edit-todo-group-label">{t("小组")}</div>
            <ChoiceSelect
              aria-labelledby="edit-todo-group-label"
              value={groupId}
              actions={[{
                id: "create-group",
                label: t("新建小组…"),
                icon: <AddGroupIcon />,
                disabled: saving || connection !== "online",
                onSelect: () => setCreatingEntity("group"),
              }]}
              options={[
                { value: "", label: t("未分配"), icon: <UnsetIcon /> },
                ...(groupId && (!group || group.archived)
                  ? [{
                      value: groupId,
                      label: group ? groupOptionLabel(group) : t("当前小组不可用"),
                      disabled: true,
                    }]
                  : []),
                ...activeGroupOptions.map((entry) => ({
                  value: entry.id,
                  label: entry.name,
                  icon: <GroupBadge emoji={entry.emoji} />,
                  disabled: !compatibleGroupIds.has(entry.id),
                })),
              ]}
              onChange={changeGroup}
            />
          </div>
          <div>
            <div className="field-label" id="edit-todo-assignee-label">{group ? t("组内执行 Agent（可选）") : t("单个 Agent")}</div>
            <ChoiceSelect
              aria-labelledby="edit-todo-assignee-label"
              value={assigneeId}
              actions={[{
                id: "create-agent",
                label: t("新建 Agent…"),
                icon: <AddAgentIcon />,
                disabled: saving || connection !== "online",
                onSelect: () => setCreatingEntity("agent"),
              }]}
              options={[
                {
                  value: "",
                  label: group
                    ? editGroupLeadLabel
                      ? t("由组长决定（{0}）", editGroupLeadLabel)
                      : t("由组长决定")
                    : t("未指定"),
                  icon: <UnsetIcon />,
                },
                ...(assigneeId && (!selectedAssignee || selectedAssignee.archived)
                  ? [{
                      value: assigneeId,
                      label: selectedAssignee ? agentOptionLabel(selectedAssignee) : t("当前 Agent 不可用"),
                      disabled: true,
                    }]
                  : []),
                ...activeAgentOptions.map((agent) => {
                  const roleLabel = group
                    ? agent.id === group.leadAgentId
                      ? t("组长")
                      : groupMemberIds.has(agent.id)
                        ? t("成员")
                        : t("非组内成员")
                    : undefined;
                  return {
                    value: agent.id,
                    label: group ? agent.name : ([agent.name, agent.title].filter(Boolean).join(" · ") || agent.name),
                    ...(group ? { detail: [roleLabel, agent.title].filter(Boolean).join(" · ") } : {}),
                    icon: <AgentBadge name={agent.name} color={agent.color} />,
                  };
                }),
              ]}
              onChange={setAssigneeId}
            />
          </div>
        </div>
        {nonLeadAssignee ? (
          <div className="todo-edit-team-warning" role="status">
            <span>
              {t("已指定非组长 Agent「{0}」：仅允许该 Agent 直接执行，组长会话无法委派成员分工，且已有组长主会话将受限。", selectedAssigneeLabel ?? assigneeId)}
            </span>
            <button type="button" className="ghost-button" onClick={() => setAssigneeId("")}>
              {t("改由组长接手")}
            </button>
          </div>
        ) : (
          <p className="settings-row-meta">
            {group
              ? t("已指定小组「{0}」：开工默认由组长接手，也可在右侧指定由组内哪个 Agent 执行，并遵循小组规则与权限。", groupOptionLabel(group))
              : assigneeId
                ? t("将直接由该单个 Agent 独立执行，不受小组规则或工作区限制。")
                : t("当前未分配具体小组或 Agent，创建/开工时将按所属项目默认配置处理。")}
          </p>
        )}
        <div>
          <div className="field-label" id="edit-todo-workspaces">{t(projects ? "执行目录（可多选）" : "工作区（可多选）")}</div>
          <MultiChoicePicker
            variant="tags"
            labelId="edit-todo-workspaces"
            addLabel={t("选择工作区")}
            searchLabel={t("搜索工作区")}
            emptyLabel={t("临时工作区")}
            values={workspaceIds}
            options={workspaceOptions}
            actions={canAddDirectory ? [{
              id: "add-directory",
              label: t(projects ? "添加执行目录…" : "添加工作区…"),
              icon: <AddDirectoryIcon />,
              disabled: saving || connection !== "online" || addingDirectory,
              onSelect: () => void addWorkspace((workspace) =>
                updateWorkspaceIds(workspaceIds.includes(workspace.id) ? workspaceIds : [...workspaceIds, workspace.id])),
            }] : undefined}
            onChange={updateWorkspaceIds}
            disabled={saving}
          />
          {workspaceConflict ? (
            <div className="step-sub">{t("当前小组的权限未覆盖全部已选工作区。")}</div>
          ) : null}
        </div>
        {isGitWorkspace && primaryWorkspace ? (
          <CheckoutModeField
            workspace={primaryWorkspace}
            mode={effectiveCheckoutMode}
            baseBranch={effectiveBaseBranch}
            disabled={saving}
            online={connection === "online"}
            idPrefix="edit-todo"
            hint={hasSessions ? t("修改仅影响之后新建的会话，不改变已有会话的工作目录。") : undefined}
            onChange={({ mode: nextMode, baseBranch: nextBase }) => {
              setCheckoutModeChoice(nextMode);
              setBaseBranch(nextBase);
            }}
          />
        ) : null}
        <div>
          <div className="field-label" id="edit-todo-prerequisites">{t("前置 Todo")}</div>
          <MultiChoicePicker
            variant="tags"
            labelId="edit-todo-prerequisites"
            addLabel={t("添加前置 Todo")}
            searchLabel={t("搜索前置 Todo")}
            unavailableLabel={t("前置 Todo 不可用")}
            values={prerequisiteIds}
            options={todos.filter((task) => prerequisiteIds.includes(task.id) ||
              (task.id !== original.id && task.status !== "archived")
            ).map((task) => ({
              value: task.id,
              label: summarizeTodoTitle(task.title),
              description: dependents.has(task.id) ? t("选择后会形成循环依赖") : t(todoStatusLabel[task.status]),
              disabled: dependents.has(task.id),
            }))}
            onChange={setPrerequisiteIds}
            disabled={saving}
          />
        </div>
      </fieldset>
      </Modal>
      {creatingEntity === "group" ? (
        <GroupFormModal
          onClose={() => setCreatingEntity(null)}
          onSaved={async (created) => {
            await refresh();
            if (workspaceIds.every((id) => groupAllowsWorkspace(created, id))) setGroupId(created.id);
            setCreatingEntity(null);
            toast(t("小组已创建"), "success");
          }}
        />
      ) : creatingEntity === "agent" ? (
        <AgentFormModal
          onClose={() => setCreatingEntity(null)}
          onSaved={async (created) => {
            await refresh();
            setAssigneeId(created.id);
            setCreatingEntity(null);
            toast(t("Agent 已创建"), "success");
          }}
        />
      ) : null}
    </>
  );
}
