import { projectName, todoProject } from "../lib/personalProjects";
import { TodoCopyActions } from "./TodoCopyActions";
import { t } from "../lib/i18n";
import { useEffect, useEffectEvent, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type {
  Priority,
  PendingAction,
  ResolveActionParams,
  Session,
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
  priorityLabel,
  quadrantLabel,
  sessionStatusLabel,
  sourceLabel,
  todoStatusLabel,
} from "../lib/format";
import { localDateTimeInput } from "../lib/schedule";
import { summarizeTodoTitle } from "../lib/todos";
import { copyTextWithFeedback } from "../lib/clipboard";
import { todoHandoffMarkdown } from "../lib/todoHandoff";
import { todoDependentIds, todoStepLabel, type TodoNextStep } from "../lib/todoLifecycle";
import { ConversationArtifactWorkspace } from "./ConversationArtifacts";
import { ConversationOverview } from "./ConversationOverview";
import { canStopConversation, ConversationApproval, ConversationComposer, ConversationIdentity, TodoConversation, TodoConversationControls, type ComposerSendInput } from "./TodoConversation";
import { canPromoteDirectory, PromoteConversationDialog } from "./ConversationFiles";
import { Avatar, EmptyState, Modal } from "./ui";
import { ChoiceSelect } from "./ChoiceControls";
import { MultiChoicePicker } from "./MultiChoicePicker";
import { conversationDraftKey, useConversationDraft } from "../lib/conversation-drafts";
import { useConversationActions } from "./useConversationActions";
import type { MessageTarget } from "./ConversationSearch";
import { SessionChangesPanel, reviewReference } from "./SessionChangesPanel";
import { RoutinesView } from "./RoutinesView";
import { TodoBackgroundRuns } from "./TodoBackgroundRuns";
import { TodoMemory } from "./TodoMemory";
import { TodoApprovals, todoActionCardId } from "./TodoApprovals";
import { TodoDelegations } from "./TodoDelegations";
import { TodoPullRequests, todoPullRequestUrl } from "./TodoPullRequests";
import { externalConversationUrl } from "../lib/conversation-links";
import "./todo-detail.css";

type Tab = "overview" | "plan" | "sessions" | "diff" | "followups" | "memory";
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

function openingTab(todo: Todo, nextStep: TodoNextStep | undefined, sessionId: string | null): Tab {
  if (sessionId) return "sessions";
  if (todo.status === "done" || todo.status === "archived" || nextStep?.kind === "review" ||
      nextStep?.kind === "attention" || (nextStep?.kind === "approval" && nextStep.actionId)) return "overview";
  if (nextStep?.kind === "followup") return "followups";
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

function planIcon(status: string): { className: string; glyph: string } {
  if (status === "done") return { className: "done", glyph: "✓" };
  if (status === "running") return { className: "running", glyph: "●" };
  if (status === "blocked" || status === "failed") return { className: "waiting", glyph: "!" };
  return { className: "", glyph: "○" };
}

export function TodoDetail({
  todo,
  nextStep,
  selectedSessionId,
  setSelectedSessionId,
  conversationRequest,
  onApprove,
  onResolveAction,
  onSessionProject,
  messageTarget,
  onForkedConversation,
  onOpenTodo,
  onOpenSharedCopy,
}: {
  todo: Todo;
  nextStep?: TodoNextStep;
  selectedSessionId: string | null;
  setSelectedSessionId: Dispatch<SetStateAction<string | null>>;
  conversationRequest: number;
  onApprove: (session: Session, approvalId: string, decision: string) => void;
  onResolveAction: (action: PendingAction, params: ResolveActionParams) => Promise<PendingAction>;
  onSessionProject?: (workspace: Workspace, sessionId: string) => void;
  messageTarget?: MessageTarget & { request: number };
  onForkedConversation?: (session: Session) => void;
  onOpenTodo?: (todo: Todo) => void;
  onOpenSharedCopy?: (spaceId: string, projectId: string, todoId: string) => void;
}) {
  const { bootstrap, connection, rpc, refresh, loadEvents, eventsBySession, toast } = useApp();
  const [tab, setTab] = useState<Tab>(() => openingTab(todo, nextStep, selectedSessionId));
  const [newConversation, setNewConversation] = useState<number>();
  const [draftAgentChoice, setDraftAgentChoice] = useState("");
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
  const editButton = useRef<HTMLButtonElement>(null);
  const composeRef = useRef<HTMLTextAreaElement>(null);
  const returnFromHistory = useRef<HTMLButtonElement>(null);
  const updatingTodo = useRef(false);
  const mounted = useRef(false);
  const title = summarizeTodoTitle(todo.title);
  const fullTitle = todo.title.trim();
  const showFullTitle = title !== fullTitle && !todo.description.includes(fullTitle);

  const sessions = useMemo(
    () =>
      bootstrap?.sessions
        .filter((session) => session.todoId === todo.id)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)) ?? [],
    [bootstrap?.sessions, todo.id],
  );
  const progress = todo.progressReport;
  const progressAgent = progress && bootstrap?.agents.find((agent) => agent.id === progress.agentId);
  const progressSession = progress && sessions.find((session) => session.id === progress.sessionId);
  const currentSessions = sessions.filter((session) => session.status !== "archived");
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
  const pendingRequests = todoRequests.filter((action) => action.status === "pending");
  const showingReview = !closed && pendingRequests.some((action) => action.action.kind === "todoComplete");
  const running = currentSessions.some(canStopConversation);
  const runtimeApproval = currentSessions.find((session) => session.pendingApproval);
  const runningBlock = running ? t("当前回合结束后可用") : undefined;
  const approvalBlock = runtimeApproval || pendingRequests.some((action) => action.action.kind !== "todoComplete")
    ? t("处理审批后可用") : runningBlock;
  const closureBlock = pendingRequests.length > 0 || runtimeApproval
    ? t("请先处理待审批或待验收的请求。") : runningBlock;
  const activeSession = currentSessions.find((session) => session.id === selectedSessionId) ??
    runtimeApproval ??
    currentSessions.find(canStopConversation) ?? currentSessions[0];
  const activeSessionId = activeSession?.id;
  const historySession = sessions.find((session) =>
    session.status === "archived" && session.id === (historySessionId ?? selectedSessionId));
  const evidenceSession = evidence && bootstrap?.sessions.find((session) => session.id === evidence.sessionId);
  const currentConversation = newConversation ? undefined : activeSession;
  const displayedSession = evidenceSession ?? historySession ?? currentConversation ?? (archived ? sessions[0] : undefined);
  const displayedSessionId = displayedSession?.id;
  const readOnly = Boolean(archived || evidenceSession || historySession);
  const diff = loadedDiff?.sessionId === displayedSessionId ? loadedDiff : null;
  const openChanges = displayedSession?.worktreePath ? () => setTab("diff") : undefined;
  const composerKey = currentConversation ? conversationDraftKey("session", currentConversation.id) : conversationDraftKey("todo", todo.id);
  const { setDraft: updateDraft } = useConversationDraft(composerKey);
  const actions = useConversationActions(displayedSession, displayedSessionId ? eventsBySession[displayedSessionId] : undefined,
    !readOnly, readOnly ? undefined : onForkedConversation);
  const events = actions.visible;
  const group = bootstrap?.groups.find((entry) => entry.id === todo.groupId);
  const assignee = bootstrap?.agents.find((entry) => entry.id === todo.assigneeAgentId);
  const lead = bootstrap?.agents.find((entry) => entry.id === group?.leadAgentId);
  const draftAgent = (draftAgentChoice ? bootstrap?.agents.find((entry) => entry.id === draftAgentChoice) : undefined)
    ?? assignee
    ?? lead
    ?? bootstrap?.agents.find((entry) => entry.id === bootstrap.settings.defaultAgentId);
  const workspaces =
    bootstrap?.workspaces.filter((workspace) => todo.workspaceIds.includes(workspace.id)) ?? [];
  const activeWorkspaceId = displayedSession ? displayedSession.workspaceId ?? undefined : workspaces[0]?.id;
  const activeWorkspace = bootstrap?.workspaces.find((workspace) => workspace.id === activeWorkspaceId);
  const temporaryWorkspace = todo.workspaceIds.length === 0;
  const memoryCount = (bootstrap?.memories ?? []).filter(
    (memory) => memory.scope === "todo" && memory.scopeId === todo.id,
  ).length;
  const pending = readOnly ? undefined : displayedSession?.pendingApproval;
  const nextStepText = closed ? undefined
    : nextStep?.kind === "followup" ? t("下次跟进 · {0}", dateTime(nextStep.at, nextStep.timezone))
    : nextStep?.kind === "running" ? t(nextStep.label ?? todoStepLabel.running)
    : nextStep ? t(todoStepLabel[nextStep.kind]) : undefined;
  const nextStepHint = nextStep?.kind === "followup" ? nextStep.prompt
    : nextStep?.kind === "attention" ? nextStep.reason ?? undefined
    : nextStep?.kind === "approval" || nextStep?.kind === "review" ? nextStep.title
    : undefined;
  const canStart = !closed && !activeSession && !closureBlock;
  const changesBusy = Boolean(finishing || cleaning || sending || canStopConversation(displayedSession) ||
    displayedSession?.pendingApproval);
  const canChangeWorktree = online && !readOnly && !changesBusy && !diffLoading;

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (tab === "sessions" && !readOnly && activeSessionId && !selectedSessionId && !newConversation && !sending && !creating) {
      setSelectedSessionId(activeSessionId);
    }
  }, [activeSessionId, selectedSessionId, newConversation, sending, creating, readOnly, tab, setSelectedSessionId]);

  useEffect(() => {
    setTranscriptError(undefined);
    if (!displayedSessionId || (tab !== "sessions" && tab !== "diff") || !online) return;
    let cancelled = false;
    void loadEvents(displayedSessionId).catch((error: unknown) => {
      if (!cancelled) setTranscriptError(error instanceof Error ? t(error.message) : t("读取会话失败"));
    });
    return () => { cancelled = true; };
  }, [online, displayedSessionId, loadEvents, tab, transcriptRetry]);

  const resetForSelection = useEffectEvent(() => {
    setNewConversation(undefined);
    setDraftAgentChoice("");
    setHistorySessionId(null);
    setEvidence(undefined);
    setTab(openingTab(todo, nextStep, selectedSessionId));
  });
  useEffect(() => {
    resetForSelection();
  }, [conversationRequest, todo.id]);

  useEffect(() => {
    if ((evidenceSession || historySession) && tab === "sessions") returnFromHistory.current?.focus();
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

  function showCurrentConversation(sessionId?: string, focus = false) {
    if (sessionId) setSelectedSessionId(sessionId);
    else if (selectedSessionId === historySession?.id) setSelectedSessionId(activeSessionId ?? null);
    setNewConversation(undefined);
    setDraftAgentChoice("");
    setHistorySessionId(null);
    setEvidence(undefined);
    setTab("sessions");
    if (focus) requestAnimationFrame(() => composeRef.current?.focus());
  }

  function openEvidence(session: Session, from: EvidenceLocation["tab"], focusId: string) {
    setEvidence({ sessionId: session.id, tab: from, focusId });
    setTab("sessions");
  }

  function backFromEvidence() {
    if (!evidence) return;
    setTab(evidence.tab);
    setEvidence(undefined);
    focusEvidence(evidence.focusId);
  }

  function openNewConversation(agentId: string) {
    if (archived || startBlock) return;
    setNewConversation((previous) => (previous ?? 0) + 1);
    setDraftAgentChoice(agentId);
    setHistorySessionId(null);
    setEvidence(undefined);
    if (selectedSessionId === historySession?.id) setSelectedSessionId(activeSessionId ?? null);
  }

  function selectConversation(session: Session, focus = true) {
    if (session.status === "archived") {
      setEvidence(undefined);
      setHistorySessionId(session.id);
      setTab("sessions");
    } else {
      showCurrentConversation(session.id, focus);
    }
  }

  function openNextStep() {
    if (closed) {
      setTab("overview");
      return;
    }
    if (!nextStep) {
      showCurrentConversation();
      return;
    }
    if (nextStep.kind === "followup") {
      setTab("followups");
    } else if (nextStep.kind === "approval" && nextStep.sessionId) {
      showCurrentConversation(nextStep.sessionId);
    } else if ((nextStep.kind === "approval" || nextStep.kind === "review") && nextStep.actionId) {
      setTab("overview");
      focusEvidence(todoActionCardId(nextStep.actionId));
    } else if (nextStep.kind === "running") {
      showCurrentConversation(nextStep.sessionId);
    } else if (nextStep.kind === "attention") {
      setTab("overview");
      if (nextStep.actionId) focusEvidence(todoActionCardId(nextStep.actionId));
    } else {
      showCurrentConversation(undefined, nextStep.kind === "continue");
    }
  }

  async function startTodo() {
    if (!canStart || startBlock || !draftAgent || creating || sending || actionInFlight || updatingTodo.current || !online) return;
    setCreating(true);
    try {
      const session = await rpc<Session>("session.create", { todoId: todo.id, temporaryWorkspace });
      if (mounted.current) showCurrentConversation(session.id, true);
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
        || startBlock || sending || creating || readOnly || actionInFlight || updatingTodo.current || !online) return false;
    setSending(true);
    try {
      if (!session) {
        const created = await rpc<Session>("session.create", {
          todoId: todo.id,
          agentId: input.agentId ?? (draftAgentChoice || undefined),
          temporaryWorkspace,
          initialPrompt: input.startFromTodo ? undefined : value,
          attachments,
          runtimeOverride: input.runtimeOverride,
          codexOptions: input.codexOptions,
          modelOverride: input.modelOverride,
          effortOverride: input.effortOverride,
          acpOptions: input.acpOptions,
        });
        if (mounted.current) {
          setSelectedSessionId((current) => current === selectedSessionId ? created.id : current);
          setNewConversation(undefined);
          setDraftAgentChoice("");
        }
      } else {
        await rpc(input.queue ? "session.queueAdd" : input.expectedTurnId ? "session.steer" : "session.send", {
          sessionId: session.id, text: value, attachments, expectedTurnId: input.expectedTurnId,
        });
      }
      await refresh().catch(() => {});
      return true;
    } catch {
      // handled by rpc
      return false;
    } finally {
      setSending(false);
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

  async function archiveSession(session: Session) {
    if (readOnly || !online) return;
    if (!window.confirm(t("归档这段对话？之后仍可在会话列表中查看。"))) return;
    try {
      await rpc("session.archive", { sessionId: session.id });
      await refresh();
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

  async function resolveAction(action: PendingAction, params: ResolveActionParams) {
    if (updatingTodo.current || creating || sending) throw new Error(t("处理中…"));
    setActionInFlight(true);
    try {
      return await onResolveAction(action, params);
    } finally {
      setActionInFlight(false);
    }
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
      toast(t("已清理 worktree"), "success");
    } catch (error) {
      setWorktreeError(error instanceof Error ? t(error.message) : t("更新工作区失败"));
    } finally {
      setCleaning(false);
    }
  }

  function copyHandoff() {
    const request = nextStep && "actionId" in nextStep
      ? pendingRequests.find((action) => action.id === nextStep.actionId) : undefined;
    const executorId = nextStep && "sessionId" in nextStep ? nextStep.sessionId : request?.sessionId;
    const executor = sessions.find((session) => session.id === executorId)
      ?? currentSessions[0] ?? sessions[0];
    const owner = bootstrap?.agents.find((agent) => agent.id === executor?.agentId) ?? progressAgent ?? assignee;
    const pullRequests = todo.pullRequests?.filter((link) => todoPullRequestUrl(link.url, link));
    return copyTextWithFeedback(todoHandoffMarkdown({ ...todo, pullRequests }, {
      owner: owner?.name,
      group: group?.name,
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
  const stageTab = openingTab(todo, nextStep, null);
  const stageSessionId = nextStep && "sessionId" in nextStep ? nextStep.sessionId : undefined;
  const showStageLink = nextStep && (tab !== stageTab ||
    (stageSessionId && (readOnly || stageSessionId !== displayedSessionId)));
  const startFromOverview = canStart && tab !== "sessions" &&
    (!nextStep || nextStep.kind === "attention" || nextStep.kind === "continue");
  const continueFromOverview = !closed && activeSession && tab !== "sessions" &&
    (!nextStep || (nextStep.kind === "attention" && tab === "overview"));
  const stageLinkLabel = closed ? t("查看完成记录")
    : nextStep?.kind === "review" ? t("查看交付")
    : nextStep?.kind === "approval" ? t("查看审批")
    : nextStep?.kind === "followup" ? t("查看跟进")
    : nextStep?.kind === "attention" ? t("查看处理原因")
    : nextStep?.kind === "running" ? t("查看对话")
    : t("继续这段对话");

  return (
    <ConversationArtifactWorkspace session={tab === "sessions" ? displayedSession : undefined} heading={<>
      <div className="detail-header todo-detail-header">
        <div className="todo-heading-row">
          <h1 className="todo-heading" title={title}>{title}</h1>
          <div className="todo-heading-actions">
            {tab === "overview" ? (
              <button type="button" className="ghost-button" onClick={() => void copyHandoff()}>
                {t("复制交接摘要")}
              </button>
            ) : null}
            {archived ? (
              <button type="button" className="primary-button" disabled={!online || detailBusy}
                aria-describedby="todo-restore-hint" onClick={() => void updateStatus("ready")}>
                {t(updating ? "处理中…" : "恢复 Todo")}
              </button>
            ) : (
              <>
                {startFromOverview ? (
                  <button type="button" className="primary-button" disabled={!online || detailBusy || !draftAgent || Boolean(startBlock)}
                    title={startBlock ?? (!online ? t("连接恢复后可用") : !draftAgent ? t("没有可用的 Agent") : undefined)}
                    onClick={() => void startTodo()}>{t(creating ? "处理中…" : "开始处理")}</button>
                ) : continueFromOverview ? (
                  <button type="button" className="primary-button" onClick={() => showCurrentConversation(activeSession.id, true)}>
                    {t("继续这段对话")}
                  </button>
                ) : (todo.status === "done" ? tab !== "overview" : showStageLink) && !(evidence && tab === "sessions") ? (
                  <button type="button" className="primary-button" title={nextStepHint} onClick={openNextStep}>{stageLinkLabel}</button>
                ) : null}
                <button type="button" className="ghost-button todo-detail-edit" ref={editButton} onClick={() => setEditing(true)}>
                  {t("编辑")}
                </button>
              </>
            )}
          </div>
        </div>
        <div className="detail-meta todo-detail-meta">
          <span className={`chip ${todo.status === "done" ? "green" : archived ? "dim" : "blue"}`}>
            {t(todoStatusLabel[todo.status])}
          </span>
          {nextStepText && nextStep ? (
            <span className={`chip ${["approval", "review", "attention"].includes(nextStep.kind) ? "orange" :
              nextStep.kind === "running" ? "blue" : "dim"}`} title={nextStepHint}>{nextStepText}</span>
          ) : null}
          <span className="todo-detail-fact">{t("{0}优先级", t(priorityLabel[todo.priority]))}</span>
          <span className="todo-detail-fact">{t(quadrantLabel[todo.quadrant])}</span>
          {group ? (
            <span className="todo-detail-fact">
              {group.emoji} {group.name}
            </span>
          ) : null}
          {assignee ? (
            <span className="todo-detail-fact" title={t("Todo 默认 Agent")}>
              <Avatar name={assignee.name} color={assignee.color} /> {t("默认 · {0}", assignee.name)}
            </span>
          ) : null}
          {todo.plannedStartAt ? <span className="todo-detail-fact">{t("计划开始")} {dateTime(todo.plannedStartAt)}</span> : null}
          {todo.dueAt ? <span className="todo-detail-fact todo-detail-due">{t("截止")} {dateTime(todo.dueAt)}</span> : null}
          {workspaces.map((workspace) => (
            <span className="todo-detail-fact" key={workspace.id}>
              {workspace.name}
            </span>
          ))}
          <span className="todo-detail-fact">{sourceLabel(todo.source)}</span>
        </div>
        {onOpenSharedCopy ? <TodoCopyActions todo={todo} onOpen={onOpenSharedCopy} /> : null}
        {prerequisites.length > 0 ? (
          <div className="todo-prerequisites">
            <span className="field-label">{t("前置 Todo")}</span>
            {prerequisites.map(({ id, task }) => task ? (
              <button type="button" className="ghost-button" key={id} onClick={() => onOpenTodo?.(task)}
                title={task.title}>
                {summarizeTodoTitle(task.title)} · {t(todoStatusLabel[task.status])}
              </button>
            ) : (
              <span className="chip orange" key={id} title={id}>{t("前置 Todo 不可用")}</span>
            ))}
            {startBlock && tab !== "sessions" && !closed
              ? <p className="todo-action-hint" role="status">{startBlock}</p> : null}
          </div>
        ) : null}
        {progress ? (
          <div className="todo-reported-progress">
            <p className="todo-field-content">{t("最近进展 {0}% · {1}", String(progress.percent), progress.summary)}</p>
            <span className="settings-row-meta">{progressAgent?.name ?? t("Agent")} · {dateTime(progress.reportedAt)}</span>
            {progressSession ? (
              <button className="ghost-button" type="button" onClick={() => selectConversation(progressSession)}>
                {t("查看汇报会话")}
              </button>
            ) : null}
          </div>
        ) : null}
        {archived ? (
          <p id="todo-restore-hint" className="todo-action-hint">
            {t("归档前的状态没有保存。恢复后进入待开始，进度重置为 0%。")}
            {!online ? ` ${t("连接恢复后可用")}` : ""}
          </p>
        ) : null}
        {updateError ? <p className="todo-inline-error" role="alert">{updateError}</p> : null}
      </div>

      <div className="todo-detail-nav">
        <div className="tabs" role="group" aria-label={t("Todo 详情")}>
          <button className={`tab${tab === "sessions" ? " active" : ""}`} aria-pressed={tab === "sessions"} onClick={() => setTab("sessions")}>
            {t("对话")}
          </button>
          <button className={`tab${tab === "overview" ? " active" : ""}`} aria-pressed={tab === "overview"} onClick={() => setTab("overview")}>
            {t("概览")}
          </button>
          <button className={`tab${tab === "plan" ? " active" : ""}`} aria-pressed={tab === "plan"} onClick={() => setTab("plan")}>
            {t("计划") + " "} {todo.plan.length > 0 ? `· ${todo.plan.length}` : ""}
          </button>
          <button className={`tab${tab === "diff" ? " active" : ""}`} aria-pressed={tab === "diff"} onClick={() => setTab("diff")}>
            {t("变更") + " "} {diff?.hasChanges ? "·" : ""}
          </button>
          <button className={`tab${tab === "followups" ? " active" : ""}`} aria-pressed={tab === "followups"} onClick={() => {
            if (evidence?.tab === "followups") backFromEvidence();
            else setTab("followups");
          }}>
            {t("定时跟进")}
          </button>
          <button className={`tab${tab === "memory" ? " active" : ""}`} aria-pressed={tab === "memory"} onClick={() => setTab("memory")}>
            {t("记忆") + " "} {memoryCount > 0 ? `· ${memoryCount}` : ""}
          </button>
        </div>
        {tab === "sessions" && readOnly ? (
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
        ) : tab === "sessions" ? (
          <TodoConversationControls
            agents={bootstrap?.agents ?? []}
            sessions={sessions}
            current={displayedSession}
            busy={creating || sending}
            onSelectSession={selectConversation}
            onNewSession={openNewConversation}
            startBlock={startBlock}
            onArchive={archiveSession}
            onOpenChanges={openChanges}
            onPromoteWorkspace={onSessionProject && displayedSession && !readOnly &&
                canPromoteDirectory(displayedSession, bootstrap?.home) ? setProjectSession : undefined}
          />
        ) : null}
      </div>
    </>}>
      <div className={tab === "sessions" ? "detail-body todo-session-body todo-workflow-body" : "detail-body todo-workflow-body"}>
        <TodoApprovals
          todo={todo}
          visible={tab === "overview"}
          sessions={sessions}
          actions={todoRequests}
          acceptBlock={approvalBlock}
          mutationsPaused={updating || creating || sending}
          onOpenSession={(session, focusId) => openEvidence(session, "overview", focusId)}
          onOpenLink={openLink}
          onResolve={resolveAction}
        />
        {tab === "sessions" ? (
          <>
            {readOnly && displayedSession ? (
              <div className="todo-history-banner">
                <button ref={returnFromHistory} type="button" className="ghost-button" onClick={() => {
                  if (evidence) backFromEvidence();
                  else if (archived || !activeSession) setTab("overview");
                  else showCurrentConversation(undefined, true);
                }}>
                  {t(evidence ? evidence.tab === "memory" ? "返回记忆"
                    : evidence.tab === "followups" ? "返回后台运行" : "返回审批与验收"
                    : archived || !activeSession ? "返回概览" : "返回当前对话")}
                </button>
                <span>{displayedSession.title || t("未命名会话")} · {t(sessionStatusLabel[displayedSession.status])}
                  {displayedSession.status === "archived" ? ` · ${dateTime(displayedSession.createdAt)}` : ""}</span>
                <ConversationIdentity session={displayedSession} events={events} />
              </div>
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
              emptyTitle={archived ? t("还没有会话") : newConversation ? t("新对话") : t("开始对话")}
              targetSeq={messageTarget?.sessionId === displayedSessionId ? messageTarget?.seq : undefined}
              targetRequest={messageTarget?.sessionId === displayedSessionId ? messageTarget?.request : undefined}
              {...actions.timeline}
            />
          </>
        ) : null}

        {tab === "sessions" && pending && displayedSession ? (
          <ConversationApproval session={displayedSession} busy={!online || detailBusy} onApprove={onApprove} />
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
          <TodoMemory todo={todo} onOpenSession={(session, focusId) => openEvidence(session, "memory", focusId)} />
        ) : null}

        {tab === "overview" ? (
          <>
            <div className="card todo-overview-content">
              <section>
                <h3>{t("描述")}</h3>
                <div className="todo-field-content">
                  {todo.description || t("还没有描述。点右上角「编辑」补上背景和约束。")}
                </div>
              </section>
              {todo.doneWhen && !showingReview ? (
                <section>
                  <h3>{t("完成标准")}</h3>
                  <div className="todo-field-content">{todo.doneWhen}</div>
                </section>
              ) : null}
              {showFullTitle ? (
                <details className="todo-full-title">
                  <summary>{t("完整标题")}</summary>
                  <div className="todo-field-content">{todo.title}</div>
                </details>
              ) : null}
            </div>
            <div className="card">
              <h3>{t("属性")}</h3>
              <div className="kv">
                <span className="k">{t("状态")}</span>
                <span>{t(todoStatusLabel[todo.status])}
                  {(todo.status === "needs_me" || todo.status === "blocked") && todo.needsMeReason
                    ? ` · ${todo.needsMeReason}` : ""}</span>
                {todo.completedAt ? (
                  <>
                    <span className="k">{t("完成时间")}</span>
                    <span>{dateTime(todo.completedAt)}</span>
                  </>
                ) : null}
                <span className="k">{t("优先级")}</span>
                <span>{t(priorityLabel[todo.priority])}</span>
                <span className="k">{t("象限")}</span>
                <span>{t(quadrantLabel[todo.quadrant])}</span>
                <span className="k">{t("小组")}</span>
                <span>{group ? `${group.emoji} ${group.name}` : t("未分配")}</span>
                <span className="k">{t("Todo 默认 Agent")}</span>
                <span>{assignee?.name ?? lead?.name ?? t("启动时使用默认 Agent")}</span>
                <span className="k">{t("工作区")}</span>
                <span>{workspaces.length > 0 ? workspaces.map((workspace) => workspace.name).join("、") : t("临时工作区")}</span>
                <span className="k">{t("来源")}</span>
                <span>{sourceLabel(todo.source)}</span>
                <span className="k">{t("创建时间")}</span>
                <span>{dateTime(todo.createdAt)}</span>
              </div>
            </div>
            <TodoPullRequests todo={todo} onOpenLink={openLink} />
            <TodoDelegations todo={todo} onOpenTodo={onOpenTodo} />
            {!archived ? (
              <div>
                {!online || closureBlock ? (
                  <p id="todo-close-hint" className="todo-action-hint">{!online ? t("连接恢复后可用") : closureBlock}</p>
                ) : null}
                <div className="todo-workflow-actions">
                  <button type="button" className="ghost-button" disabled={!online || detailBusy || (!closed && Boolean(closureBlock))}
                    aria-describedby={!online || (!closed && closureBlock) ? "todo-close-hint" : undefined}
                    onClick={() => void updateStatus(closed ? "ready" : "done")}>
                    {t(closed ? "重新打开" : "标记完成")}
                  </button>
                  <button type="button" className="ghost-button danger" disabled={!online || detailBusy || Boolean(closureBlock)}
                    aria-describedby={!online || closureBlock ? "todo-close-hint" : undefined}
                    onClick={() => void updateStatus("archived")}>{t("归档")}</button>
                </div>
              </div>
            ) : null}
          </>
        ) : null}

        {tab === "plan" ? (
          <>
            {todo.plan.length === 0 ? (
              <EmptyState
                icon="🧭"
                title={t("还没有计划")}
                action={!archived ? (
                  <button
                    className="primary-button"
                    onClick={() => {
                      const prompt = t("先帮我拆一下计划，按步骤列出，不要直接改代码。");
                      updateDraft((current) => ({ text: [current.text.trimEnd(), prompt].filter(Boolean).join("\n\n") }));
                      showCurrentConversation(undefined, true);
                    }}
                  >
                    {t("让 Agent 拆计划")}
                  </button>
                ) : undefined}
              >
                {t("开一个会话，让 Agent 先只读分析、拆出可验证的步骤。")}
              </EmptyState>
            ) : (
              todo.plan.map((step) => {
                const icon = planIcon(step.status);
                return (
                  <div
                    className={`plan-step${step.status === "blocked" || step.status === "failed" ? " attention" : ""}`}
                    key={step.id}
                  >
                    <span className={`step-icon ${icon.className}`}>{icon.glyph}</span>
                    <div className="step-main">
                      <b>{step.title}</b>
                      {step.detail ? <div className="step-sub">{step.detail}</div> : null}
                      <div className="step-sub">
                        <span>{step.status === "done" ? t("完成") : step.status === "running" ? t("进行中") : step.status === "blocked" ? t("阻塞") : step.status === "failed" ? t("失败") : t("待开始")}</span>
                        {step.agentId ? (
                          <span>
                            · {bootstrap?.agents.find((agent) => agent.id === step.agentId)?.name ?? step.agentId}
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
              <EmptyState icon="🌿" title={t("还没有会话")}>
                {archived ? null : t("先开一个会话，Agent 的改动会出现在这里。")}
              </EmptyState>
            ) : !displayedSession.worktreePath ? (
              <EmptyState icon="📁" title={t("这个会话没有独立工作目录")}>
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
            ) : diff ? (
              <>
                <div className="card">
                  <h3>{t("工作区")}</h3>
                  <div className="kv">
                    <span className="k">{t("分支")}</span>
                    <span>{diff.branch ?? "—"}</span>
                    <span className="k">{t("基线")}</span>
                    <span>{diff.baseBranch ?? "—"}</span>
                    <span className="k">{t("远端")}</span>
                    <span title={diff.remote ?? undefined}>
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
                  <div className="step-sub" title={diff.path} style={{ marginTop: 8 }}>
                    {diff.path}
                  </div>
                </div>
                {worktreeError && !confirmMerge ? <p className="todo-inline-error" role="alert">{worktreeError}</p> : null}
                {!readOnly && (changesBusy || !online) ? (
                  <p id="todo-worktree-hint" className="todo-action-hint">
                    {t(!online ? "连接恢复后可用" : finishing || cleaning ? "处理中…" : "当前回合结束后可用")}
                  </p>
                ) : null}
                <div className="todo-workflow-actions">
                  {!readOnly ? (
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
                  {!readOnly && diff.github && (
                    <button type="button" className="ghost-button" disabled={!diff.hasChanges || !canChangeWorktree}
                      onClick={() => { setWorktreeError(undefined); setConfirmMerge("local"); }}>
                      {t("仅本地合并到 {0}", diff.baseBranch ?? t("主分支"))}
                    </button>
                  )}
                  <button type="button" className="ghost-button" disabled={!online || finishing || cleaning}
                    onClick={() => setDiffNonce((value) => value + 1)}>{t("刷新")}</button>
                  {!readOnly ? (
                    <button type="button" className="ghost-button" disabled={diff.hasChanges || !canChangeWorktree}
                      title={diff.hasChanges ? t("先合并或清空改动，避免丢失工作") : t("删除 worktree 和已合并的 agenta 分支")}
                      aria-describedby={changesBusy || !online ? "todo-worktree-hint" : undefined}
                      onClick={() => void cleanup()}>{t(cleaning ? "清理中…" : "清理 worktree")}</button>
                  ) : null}
                </div>
              </>
            ) : null}
          </>
        ) : null}
        {tab === "sessions" && !readOnly ? (
          <ConversationComposer
            key={newConversation}
            session={displayedSession} draftAgent={draftAgent} availableAgents={bootstrap?.agents ?? []}
            preferAgentPreset={Boolean(draftAgentChoice)}
            onSelectDraftAgent={setDraftAgentChoice} events={events} connected={online}
            submitting={detailBusy} stopping={displayedSession !== undefined && stopping === displayedSession.id}
            draftKey={composerKey}
            draftPatch={actions.draftPatch} onDraftPatchApplied={actions.consumePatch}
            focusOnMount={messageTarget?.sessionId !== displayedSessionId || messageTarget?.seq === undefined}
            onSend={send} submitBlock={startBlock} todoId={todo.id} groupId={todo.groupId ?? undefined}
            onStop={(session) => void interrupt(session)} inputRef={composeRef}
            workspaceIsGit={activeWorkspace?.kind === "repo"}
            workspaceName={activeWorkspace?.name}
            reviewWorkspaceId={activeWorkspaceId}
            onOpenChanges={openChanges}
          />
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

function EditTodoModal({
  todo,
  closureBlock,
  returnFocus,
  busy,
  onClose,
  onSaved,
}: {
  todo: Todo;
  closureBlock?: string;
  returnFocus: React.RefObject<HTMLButtonElement | null>;
  busy: boolean;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const { rpc, bootstrap, connection } = useApp();
  const [original] = useState(todo);
  const projects = bootstrap?.projects;
  const [originalProjectId] = useState(() => projects ? todoProject(original, projects)?.id ?? "" : "");
  const [projectId, setProjectId] = useState(originalProjectId);
  const [title, setTitle] = useState(original.title);
  const [description, setDescription] = useState(original.description);
  const [doneWhen, setDoneWhen] = useState(original.doneWhen);
  const [criteriaBase, setCriteriaBase] = useState(original);
  const [status, setStatus] = useState<TodoStatus>(original.status);
  const [priority, setPriority] = useState<Priority>(original.priority);
  const originalDueAt = original.dueAt ? localDateTimeInput(new Date(original.dueAt)) : "";
  const originalPlannedStart = original.plannedStartAt ? localDateTimeInput(new Date(original.plannedStartAt)) : "";
  const [plannedStart, setPlannedStart] = useState(originalPlannedStart);
  const [originalPrerequisites] = useState(() => original.prerequisiteIds ?? []);
  const [prerequisiteIds, setPrerequisiteIds] = useState(originalPrerequisites);
  const [dueAt, setDueAt] = useState(originalDueAt);
  const [groupId, setGroupId] = useState(original.groupId ?? "");
  const [assigneeId, setAssigneeId] = useState(original.assigneeAgentId ?? "");
  const [workspaceIds, setWorkspaceIds] = useState(original.workspaceIds);
  const [saving, setSaving] = useState(false);
  const savingRequest = useRef(false);
  const [saveError, setSaveError] = useState<string>();
  const todos = bootstrap?.todos ?? [];
  const dependents = todoDependentIds(original.id, todos);
  const prerequisitesChanged = prerequisiteIds.length !== originalPrerequisites.length ||
    prerequisiteIds.some((id) => !originalPrerequisites.includes(id));

  const groups = bootstrap?.groups ?? [];
  const group = groups.find((entry) => entry.id === groupId);
  const compatibleGroupIds = new Set(
    groups
      .filter(
        (entry) => entry.allowedWorkspaceIds.length === 0 ||
          workspaceIds.every((id) => entry.allowedWorkspaceIds.includes(id)),
      )
      .map((entry) => entry.id),
  );
  const agents = bootstrap?.agents ?? [];
  const workspaceOptions = (bootstrap?.workspaces ?? []).map((workspace) => ({
    value: workspace.id,
    label: workspace.name,
    description: workspace.path,
    disabled: Boolean(group?.allowedWorkspaceIds.length && !group.allowedWorkspaceIds.includes(workspace.id)),
  }));

  const groupChanged = groupId !== (original.groupId ?? "");
  const assigneeChanged = assigneeId !== (original.assigneeAgentId ?? "");
  const workspaceIdsChanged =
    workspaceIds.length !== original.workspaceIds.length ||
    workspaceIds.some((id) => !original.workspaceIds.includes(id));
  const workspaceConflict = group && !compatibleGroupIds.has(group.id);
  const invalidAssignment = workspaceConflict && (groupChanged || workspaceIdsChanged);
  const invalidStatus = Boolean(closureBlock && status !== original.status && (status === "done" || status === "archived"));
  const criteriaChanged = doneWhen !== criteriaBase.doneWhen;
  const criteriaConflict = criteriaChanged && (todo.doneWhen !== criteriaBase.doneWhen ||
    (todo.doneWhenRevision ?? null) !== (criteriaBase.doneWhenRevision ?? null));
  const dirty = title !== original.title || description !== original.description || criteriaChanged ||
    status !== original.status || priority !== original.priority || projectId !== originalProjectId ||
    plannedStart !== originalPlannedStart || dueAt !== originalDueAt || prerequisitesChanged ||
    groupChanged || assigneeChanged || workspaceIdsChanged;
  const saveDisabled = saving || busy || connection !== "online" || invalidStatus || invalidAssignment ||
    criteriaConflict || !title.trim();

  function close() {
    if (savingRequest.current || (dirty && !window.confirm(t("放弃当前 Todo 草稿？")))) return;
    onClose();
  }

  function changeGroup(nextGroupId: string) {
    if (nextGroupId && !compatibleGroupIds.has(nextGroupId)) return;
    if (nextGroupId === groupId) return;
    const nextGroup = groups.find((entry) => entry.id === nextGroupId);
    const isMember = bootstrap?.memberships.some(
      (membership) => membership.groupId === nextGroupId && membership.agentId === assigneeId,
    );
    if (nextGroup && assigneeId && nextGroup.leadAgentId !== assigneeId && !isMember) {
      const name = agents.find((agent) => agent.id === assigneeId)?.name ?? t("当前 Agent 不可用");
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
      const params: UpdateTodoParams = {
        id: original.id,
        ...(projectId && projectId !== originalProjectId ? { projectId } : {}),
        title: title !== original.title ? title.trim() : null,
        description: description !== original.description ? description : null,
        doneWhen: criteriaChanged ? doneWhen : null,
        status: status !== original.status ? status : null,
        priority: priority !== original.priority ? priority : null,
        quadrant: null,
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
        needsMeReason: null,
        clearNeedsMe: null,
        progress: null,
        plan: null,
        tags: null,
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
    <Modal
      title={t("编辑 Todo")}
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
      <fieldset disabled={saving} style={{ border: 0, margin: 0, padding: 0, minWidth: 0, display: "grid", gap: 12 }}>
        {projects?.length && projectId ? (
          <div>
            <label htmlFor="edit-todo-project" className="field-label">{t("所属项目")}</label>
            <ChoiceSelect id="edit-todo-project" value={projectId}
              options={projects.filter((project) => !project.archived || project.id === originalProjectId)
                .map((project) => ({ value: project.id, label: projectName(project, t("个人待办")) }))}
              onChange={setProjectId} />
          </div>
        ) : null}
        <div>
          <label className="field-label" htmlFor="edit-todo-title">{t("标题")}</label>
          <input id="edit-todo-title" className="text-input" required value={title}
            aria-invalid={!title.trim()} aria-describedby={!title.trim() ? "edit-todo-title-error" : undefined}
            onChange={(event) => setTitle(event.target.value)} />
          {!title.trim() ? <p id="edit-todo-title-error" className="todo-inline-error">{t("Todo 标题不能为空")}</p> : null}
        </div>
        <div>
          <label className="field-label" htmlFor="edit-todo-description">{t("描述")}</label>
          <textarea id="edit-todo-description" className="textarea" value={description} onChange={(event) => setDescription(event.target.value)} />
        </div>
        <div>
          <label className="field-label" htmlFor="edit-todo-criteria">{t("完成标准")}</label>
          <textarea id="edit-todo-criteria" className="textarea" value={doneWhen} onChange={(event) => setDoneWhen(event.target.value)} />
          {criteriaConflict ? (
            <>
              <p className="todo-inline-error" role="alert">{t("完成标准已更新。请核对当前版本后再保存。")}</p>
              <p className="todo-field-content">{t("当前完成标准")} · {todo.doneWhen.trim() || t("未填写完成标准")}</p>
              <button type="button" className="ghost-button" onClick={() => setCriteriaBase(todo)}>
                {t("核对后保留我的完成标准")}
              </button>
              <button type="button" className="ghost-button" onClick={() => {
                setCriteriaBase(todo);
                setDoneWhen(todo.doneWhen);
              }}>{t("使用当前完成标准")}</button>
            </>
          ) : null}
        </div>
        <div className="row-2">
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
        <div className="row-2">
          <div>
            <label className="field-label" htmlFor="edit-todo-planned">{t("计划开始")}</label>
            <input className="text-input" id="edit-todo-planned" type="datetime-local"
              value={plannedStart} onChange={(event) => setPlannedStart(event.target.value)} />
          </div>
          <div>
            <label className="field-label" htmlFor="edit-todo-due">{t("截止时间")}</label>
            <input
              className="text-input"
              id="edit-todo-due"
              type="datetime-local"
              value={dueAt}
              onChange={(event) => setDueAt(event.target.value)}
            />
          </div>
        </div>
        <div className="row-2">
          <div>
            <div className="field-label" id="edit-todo-group-label">{t("小组")}</div>
            <ChoiceSelect
              aria-labelledby="edit-todo-group-label"
              value={groupId}
              options={[
                { value: "", label: t("未分配") },
                ...(groupId && !group ? [{ value: groupId, label: t("当前小组不可用"), disabled: true }] : []),
                ...groups.map((entry) => ({
                  value: entry.id,
                  label: `${entry.emoji} ${entry.name}`,
                  disabled: !compatibleGroupIds.has(entry.id),
                })),
              ]}
              onChange={changeGroup}
            />
          </div>
          <div>
            <div className="field-label" id="edit-todo-assignee-label">{t("Todo 默认 Agent")}</div>
            <ChoiceSelect
              aria-labelledby="edit-todo-assignee-label"
              value={assigneeId}
              options={[
                { value: "", label: group ? t("由组长决定") : t("未指定") },
                ...(assigneeId && !agents.some((agent) => agent.id === assigneeId)
                  ? [{ value: assigneeId, label: t("当前 Agent 不可用"), disabled: true }]
                  : []),
                ...agents.map((agent) => ({ value: agent.id, label: `${agent.name} · ${agent.title}` })),
              ]}
              onChange={setAssigneeId}
            />
          </div>
        </div>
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
            onChange={setWorkspaceIds}
            disabled={saving}
          />
          {workspaceConflict ? (
            <div className="step-sub">{t("当前小组的权限未覆盖全部已选工作区。")}</div>
          ) : null}
        </div>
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
  );
}
