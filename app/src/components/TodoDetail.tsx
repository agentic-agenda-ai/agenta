import { t } from "../lib/i18n";
import { useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type {
  Priority,
  PendingAction,
  ResolveActionParams,
  Session,
  SessionDiff,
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
  dueLabel,
  priorityLabel,
  quadrantLabel,
  sourceLabel,
  todoStatusLabel,
} from "../lib/format";
import { summarizeTodoTitle } from "../lib/todos";
import { todoStepLabel, type TodoNextStep } from "../lib/todoLifecycle";
import { ConversationArtifactWorkspace } from "./ConversationArtifacts";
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
import { TodoMemory } from "./TodoMemory";
import { TodoApprovals, todoActionCardId } from "./TodoApprovals";
import { TodoDelegations } from "./TodoDelegations";
import { TodoPullRequests } from "./TodoPullRequests";

type Tab = "overview" | "plan" | "sessions" | "diff" | "followups" | "memory";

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
}) {
  const { bootstrap, connection, rpc, refresh, loadEvents, eventsBySession, toast } = useApp();
  const [tab, setTab] = useState<Tab>("sessions");
  const [newConversation, setNewConversation] = useState<number>();
  const [draftAgentChoice, setDraftAgentChoice] = useState("");
  const [historySessionId, setHistorySessionId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [projectSession, setProjectSession] = useState<Session>();
  const [diff, setDiff] = useState<SessionDiff | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [diffNonce, setDiffNonce] = useState(0);
  const [confirmMerge, setConfirmMerge] = useState(false);
  const [finishing, setFinishing] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [finishResult, setFinishResult] = useState<SessionFinishResult | null>(null);
  const composeRef = useRef<HTMLTextAreaElement>(null);
  const returnFromHistory = useRef<HTMLButtonElement>(null);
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
  const currentSessions = sessions.filter((session) => session.status !== "archived");
  const selectedSessionIsArchived = sessions.some((session) =>
    session.id === selectedSessionId && session.status === "archived");
  const activeSession = currentSessions.find((session) => session.id === selectedSessionId) ??
    currentSessions.find((session) => session.pendingApproval) ??
    currentSessions.find(canStopConversation) ?? currentSessions[0];
  const activeSessionId = activeSession?.id;
  const historySession = tab === "sessions"
    ? sessions.find((session) => session.id === historySessionId && session.id !== activeSessionId)
    : undefined;
  const displayedSession = historySession ?? (newConversation ? undefined : activeSession);
  const displayedSessionId = displayedSession?.id;
  const openChanges = displayedSession?.worktreePath && displayedSessionId === activeSessionId
    ? () => setTab("diff") : undefined;
  const composerKey = displayedSession ? conversationDraftKey("session", displayedSession.id) : conversationDraftKey("todo", todo.id);
  const { setDraft: updateDraft } = useConversationDraft(composerKey);
  const actionSession = displayedSession ?? (tab === "diff" ? activeSession : undefined);
  const actions = useConversationActions(actionSession, actionSession ? eventsBySession[actionSession.id] : undefined,
    !historySession, onForkedConversation);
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
  const pending = displayedSession?.pendingApproval;
  const otherApproval = currentSessions.find((session) => session.id !== displayedSessionId && session.pendingApproval);
  const nextStepText = nextStep?.kind === "followup" ? t("下次跟进 · {0}", dateTime(nextStep.at, nextStep.timezone))
    : nextStep ? t(todoStepLabel[nextStep.kind]) : undefined;
  const nextStepHint = nextStep?.kind === "followup" ? nextStep.prompt
    : nextStep?.kind === "attention" ? nextStep.reason ?? undefined
    : nextStep?.kind === "approval" || nextStep?.kind === "review" ? nextStep.title
    : undefined;

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (selectedSessionIsArchived) {
      setSelectedSessionId(activeSessionId ?? null);
    } else if (activeSessionId && !selectedSessionId && !newConversation && !sending && !creating) {
      setSelectedSessionId(activeSessionId);
    }
  }, [activeSessionId, selectedSessionId, selectedSessionIsArchived, newConversation, sending, creating, setSelectedSessionId]);

  useEffect(() => {
    if (displayedSessionId && tab === "sessions" && connection === "online") {
      void loadEvents(displayedSessionId).catch(() => {});
    }
  }, [connection, displayedSessionId, loadEvents, tab]);

  useEffect(() => {
    setNewConversation(undefined);
    setDraftAgentChoice("");
    setHistorySessionId(null);
    setTab("sessions");
  }, [conversationRequest, todo.id]);

  useEffect(() => {
    if (historySession && tab === "sessions") returnFromHistory.current?.focus();
  }, [historySession?.id, tab]);

  useEffect(() => {
    if (tab !== "diff" || !activeSession) return;
    let cancelled = false;
    setDiffLoading(true);
    setDiffError(null);
    void rpc<SessionDiff>("session.diff", { sessionId: activeSession.id })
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
  }, [tab, activeSession?.id, diffNonce, rpc]);

  useEffect(() => {
    setDiff(null);
    setDiffError(null);
    setConfirmMerge(false);
  }, [activeSession?.id]);

  function showCurrentConversation(sessionId?: string, focus = false) {
    if (sessionId) setSelectedSessionId(sessionId);
    setNewConversation(undefined);
    setDraftAgentChoice("");
    setHistorySessionId(null);
    setTab("sessions");
    if (focus) requestAnimationFrame(() => composeRef.current?.focus());
  }

  function openNewConversation(agentId: string) {
    setNewConversation((previous) => (previous ?? 0) + 1);
    setDraftAgentChoice(agentId);
    setHistorySessionId(null);
  }

  function selectConversation(session: Session, focus = true) {
    if (session.status === "archived") {
      setHistorySessionId(session.id);
      setTab("sessions");
    } else {
      showCurrentConversation(session.id, focus);
    }
  }

  function openNextStep() {
    if (!nextStep) return;
    if (nextStep.kind === "followup") {
      setTab("followups");
    } else if (nextStep.kind === "approval" && nextStep.sessionId) {
      showCurrentConversation(nextStep.sessionId);
    } else if ((nextStep.kind === "approval" || nextStep.kind === "review") && nextStep.actionId) {
      const cardId = todoActionCardId(nextStep.actionId);
      setTab("overview");
      requestAnimationFrame(() => {
        const card = document.getElementById(cardId);
        card?.focus({ preventScroll: true });
        card?.scrollIntoView({ block: "nearest" });
      });
    } else if (nextStep.kind === "running") {
      showCurrentConversation(nextStep.sessionId);
    } else if (nextStep.kind === "attention") {
      setTab("overview");
    } else {
      showCurrentConversation(undefined, nextStep.kind === "continue");
    }
  }

  async function startTodo() {
    if (creating || sending || connection !== "online") return;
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
        || sending || creating || historySession || connection !== "online") return false;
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
    if (!window.confirm(t("归档这段对话？之后仍可在会话列表中查看。"))) return;
    try {
      await rpc("session.archive", { sessionId: session.id });
      await refresh();
    } catch {
      // handled by rpc
    }
  }

  async function setDone(done: boolean) {
    try {
      await rpc("todo.complete", { id: todo.id, done });
      await refresh();
      toast(done ? t("已标记完成") : t("已重新打开"), "success");
    } catch {
      // handled by rpc
    }
  }

  async function archive() {
    try {
      await rpc("todo.update", {
        id: todo.id,
        title: null,
        description: null,
        doneWhen: null,
        status: "archived",
        priority: null,
        quadrant: null,
        dueAt: null,
        clearDueAt: null,
        groupId: null,
        clearGroup: null,
        assigneeAgentId: null,
        clearAssignee: null,
        workspaceIds: null,
        needsMeReason: null,
        clearNeedsMe: null,
        progress: null,
        plan: null,
        tags: null,
      });
      await refresh();
      toast(t("已归档"), "success");
    } catch {
      // handled by rpc
    }
  }

  async function merge() {
    if (!activeSession || finishing) return;
    setFinishing(true);
    try {
      const result = await rpc<SessionFinishResult>("session.finish", {
        sessionId: activeSession.id,
      });
      setConfirmMerge(false);
      setFinishResult(result);
      toast(
        result.message,
        result.mode === "manual" ? "warning" : result.merged || result.mode === "pr" ? "success" : "info",
      );
      setDiffNonce((value) => value + 1);
      await refresh();
    } catch {
      // handled by rpc
    } finally {
      setFinishing(false);
    }
  }

  function openLink(url: string) {
    if (window.agenta?.openExternal) {
      void window.agenta.openExternal(url);
      return;
    }
    window.open(url, "_blank", "noopener,noreferrer");
  }

  return (
    <ConversationArtifactWorkspace session={tab === "sessions" ? displayedSession : undefined} heading={<>
      <div className="detail-header todo-detail-header">
        <div className="todo-heading-row">
          <h1 className="todo-heading" title={title}>{title}</h1>
          <button className="ghost-button todo-detail-edit" onClick={() => setEditing(true)}>
            {t("编辑")}
          </button>
        </div>
        <div className="detail-meta todo-detail-meta">
          {nextStepText && nextStep ? (
            <button type="button" className={`chip todo-next-step ${["approval", "review", "attention"].includes(nextStep.kind) ? "orange" : nextStep.kind === "running" ? "blue" : "dim"}`}
              title={nextStepHint} onClick={openNextStep}>
              {nextStepText}
            </button>
          ) : (
            <span className={`chip ${todo.status === "done" ? "green" : "blue"}`}>{t(todoStatusLabel[todo.status])}</span>
          )}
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
          {todo.dueAt ? <span className="todo-detail-fact todo-detail-due">{t("截止") + " "} {dueLabel(todo.dueAt)}</span> : null}
          {workspaces.map((workspace) => (
            <span className="todo-detail-fact" key={workspace.id}>
              {workspace.name}
            </span>
          ))}
          <span className="todo-detail-fact">{sourceLabel(todo.source)}</span>
        </div>
      </div>

      <div className="todo-detail-nav">
        <div className="tabs" role="group" aria-label={t("Todo 详情")}>
          <button className={`tab${tab === "sessions" ? " active" : ""}`} aria-pressed={tab === "sessions"} onClick={() => {
            setHistorySessionId(null);
            setTab("sessions");
          }}>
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
          <button className={`tab${tab === "followups" ? " active" : ""}`} aria-pressed={tab === "followups"} onClick={() => setTab("followups")}>
            {t("定时跟进")}
          </button>
          <button className={`tab${tab === "memory" ? " active" : ""}`} aria-pressed={tab === "memory"} onClick={() => setTab("memory")}>
            {t("记忆") + " "} {memoryCount > 0 ? `· ${memoryCount}` : ""}
          </button>
        </div>
        {tab === "sessions" ? (
          <TodoConversationControls
            agents={bootstrap?.agents ?? []}
            sessions={sessions}
            current={displayedSession}
            busy={creating || sending}
            onSelectSession={selectConversation}
            onNewSession={openNewConversation}
            onArchive={archiveSession}
            onOpenChanges={openChanges}
            onPromoteWorkspace={onSessionProject && displayedSession && !historySession &&
                canPromoteDirectory(displayedSession, bootstrap?.home) ? setProjectSession : undefined}
          />
        ) : null}
      </div>
    </>}>
      <div className={tab === "sessions" ? "detail-body todo-session-body" : "detail-body"}>
        <TodoApprovals
          todo={todo}
          showHistory={tab === "overview"}
          sessions={sessions}
          onOpenSession={(session) => selectConversation(session, false)}
          onResolve={onResolveAction}
        />
        {tab === "sessions" ? (
          <>
            {historySession ? (
              <div className="todo-history-banner">
                {activeSession ? (
                  <button ref={returnFromHistory} type="button" className="ghost-button" onClick={() => showCurrentConversation(undefined, true)}>
                    {t("返回当前对话")}
                  </button>
                ) : null}
                <span>{t("已归档")} · {dateTime(historySession.createdAt)}</span>
                <ConversationIdentity session={historySession} events={events} />
              </div>
            ) : null}
            <TodoConversation
              session={displayedSession}
              events={events}
              pendingApprovalId={historySession ? undefined : pending?.id}
              emptyTitle={newConversation ? t("新对话") : t("开始对话")}
              targetSeq={messageTarget?.sessionId === displayedSessionId ? messageTarget?.seq : undefined}
              targetRequest={messageTarget?.sessionId === displayedSessionId ? messageTarget?.request : undefined}
              {...actions.timeline}
            />
          </>
        ) : null}

        {!historySession && pending && displayedSession ? (
          <ConversationApproval session={displayedSession} onApprove={onApprove} />
        ) : null}
        {!pending && otherApproval ? (
          <div className="todo-other-approval">
            <span>{t("另一段对话等待审批")}</span>
            <button type="button" className="ghost-button" onClick={() => showCurrentConversation(otherApproval.id)}>
              {t("查看审批")}
            </button>
          </div>
        ) : null}

        {tab === "followups" ? <RoutinesView todo={todo} /> : null}
        {tab === "memory" ? <TodoMemory todo={todo} /> : null}

        {tab === "overview" ? (
          <>
            <div className="card todo-overview-content">
              <section>
                <h3>{t("描述")}</h3>
                <div className="todo-field-content">
                  {todo.description || t("还没有描述。点右上角「编辑」补上背景和约束。")}
                </div>
              </section>
              {todo.doneWhen ? (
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
                <span>{t(todoStatusLabel[todo.status])}{todo.needsMeReason ? ` · ${todo.needsMeReason}` : ""}</span>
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
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              {!activeSession && todo.status !== "done" && todo.status !== "archived" ? (
                <button className="primary-button" disabled={creating || sending || connection !== "online"} onClick={() => void startTodo()}>
                  {t("开始处理")}
                </button>
              ) : null}
              {nextStep?.kind !== "review" && nextStep?.kind !== "running" ? (
                <button className="ghost-button" onClick={() => void setDone(todo.status !== "done")}>
                  {todo.status === "done" ? t("重新打开") : t("标记完成")}
                </button>
              ) : null}
              <button className="ghost-button" onClick={() => setTab("plan")}>
                {t("查看计划")}
              </button>
              <button className="ghost-button danger" onClick={() => void archive()}>
                {t("归档")}
              </button>
            </div>
          </>
        ) : null}

        {tab === "plan" ? (
          <>
            {todo.plan.length === 0 ? (
              <EmptyState
                icon="🧭"
                title={t("还没有计划")}
                action={
                  <button
                    className="primary-button"
                    onClick={() => {
                      const prompt = t("先帮我拆一下计划，按步骤列出，不要直接改代码。");
                      updateDraft((current) => ({ text: [current.text.trimEnd(), prompt].filter(Boolean).join("\n\n") }));
                      setTab("sessions");
                      requestAnimationFrame(() => composeRef.current?.focus());
                    }}
                  >
                    {t("让 Agent 拆计划")}
                  </button>
                }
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
            {activeSession?.worktreePath ? (
              <SessionChangesPanel session={activeSession} events={events} onFeedback={(feedback) => {
                actions.addReference(reviewReference(activeSession.id, feedback));
                showCurrentConversation(activeSession.id, true);
              }} />
            ) : null}
            {!activeSession ? (
              <EmptyState icon="🌿" title={t("还没有会话")}>
                {t("先开一个会话，Agent 的改动会出现在这里。")}
              </EmptyState>
            ) : !activeSession.worktreePath ? (
              <EmptyState icon="📁" title={t("这个会话没有独立工作目录")}>
                {t("临时目录或非 git 工作区不支持 diff 合并。")}
              </EmptyState>
            ) : diffLoading ? (
              <div className="card" style={{ color: "var(--muted)" }}>{t("读取变更…")}</div>
            ) : diffError ? (
              <div className="card" style={{ color: "var(--red)" }}>{diffError}</div>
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
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  <button
                    className="primary-button"
                    disabled={!diff.hasChanges || finishing}
                    onClick={() => setConfirmMerge(true)}
                  >
                    {finishing
                      ? diff.github
                        ? t("处理中…")
                        : t("合并中…")
                      : diff.github
                        ? diff.ghAvailable
                          ? t("创建 PR")
                          : t("推送分支")
                        : t("合并到 {0}", diff.baseBranch ?? "主分支")}
                  </button>
                  <button className="ghost-button" onClick={() => setDiffNonce((value) => value + 1)}>
                    {t("刷新")}
                  </button>
                  <button
                    className="ghost-button"
                    disabled={diff.hasChanges || cleaning}
                    title={diff.hasChanges ? t("先合并或清空改动，避免丢失工作") : t("删除 worktree 和已合并的 agenta 分支")}
                    onClick={() => {
                      if (!activeSession) return;
                      setCleaning(true);
                      void rpc("session.cleanup", { sessionId: activeSession.id })
                        .then(async () => {
                          await refresh();
                          toast(t("已清理 worktree"));
                        })
                        .finally(() => setCleaning(false));
                    }}
                  >
                    {cleaning ? t("清理中…") : t("清理 worktree")}
                  </button>
                </div>
              </>
            ) : null}
          </>
        ) : null}
        {tab === "sessions" && !historySession ? (
          <ConversationComposer
            key={newConversation}
            session={displayedSession} draftAgent={draftAgent} availableAgents={bootstrap?.agents ?? []}
            preferAgentPreset={Boolean(draftAgentChoice)}
            onSelectDraftAgent={setDraftAgentChoice} events={events} connected={connection === "online"}
            submitting={sending || creating} stopping={displayedSession !== undefined && stopping === displayedSession.id}
            draftKey={composerKey}
            draftPatch={actions.draftPatch} onDraftPatchApplied={actions.consumePatch}
            focusOnMount={messageTarget?.sessionId !== displayedSessionId || messageTarget?.seq === undefined}
            onSend={send} todoId={todo.id} groupId={todo.groupId ?? undefined}
            onStop={(session) => void interrupt(session)} inputRef={composeRef}
            workspaceIsGit={activeWorkspace?.kind === "repo"}
            workspaceName={activeWorkspace?.name}
            reviewWorkspaceId={activeWorkspaceId}
            onOpenChanges={openChanges}
          />
        ) : null}
      </div>
      {actions.dialog}

      {projectSession && onSessionProject ? (
        <PromoteConversationDialog session={projectSession} onClose={() => setProjectSession(undefined)}
          onProject={onSessionProject} />
      ) : null}

      {confirmMerge && diff ? (
        <Modal
          title={
            diff.github
              ? diff.ghAvailable
                ? t("创建 GitHub PR")
                : t("推送分支")
              : t("合并到 {0}", diff.baseBranch ?? "主分支")
          }
          onClose={() => setConfirmMerge(false)}
          footer={
            <>
              <button className="ghost-button" onClick={() => setConfirmMerge(false)}>
                {t("取消")}
              </button>
              <button className="primary-button" disabled={finishing} onClick={() => void merge()}>
                {finishing
                  ? t("处理中…")
                  : diff.github
                    ? diff.ghAvailable
                      ? t("确认创建")
                      : t("确认推送")
                    : t("确认合并")}
              </button>
            </>
          }
        >
          <div style={{ lineHeight: 1.65 }}>
            {diff.github ? (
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

      {editing ? (
        <EditTodoModal
          key={todo.id}
          todo={todo}
          onClose={() => setEditing(false)}
          onSaved={async () => {
            setEditing(false);
            await refresh();
          }}
        />
      ) : null}
    </ConversationArtifactWorkspace>
  );
}

function EditTodoModal({
  todo,
  onClose,
  onSaved,
}: {
  todo: Todo;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const { rpc, bootstrap } = useApp();
  const [original] = useState(todo);
  const [title, setTitle] = useState(original.title);
  const [description, setDescription] = useState(original.description);
  const [doneWhen, setDoneWhen] = useState(original.doneWhen);
  const [status, setStatus] = useState<TodoStatus>(original.status);
  const [priority, setPriority] = useState<Priority>(original.priority);
  const originalDate = original.dueAt ? new Date(original.dueAt) : null;
  const originalDueAt = originalDate
    ? new Date(originalDate.getTime() - originalDate.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
    : "";
  const [dueAt, setDueAt] = useState(originalDueAt);
  const [groupId, setGroupId] = useState(original.groupId ?? "");
  const [assigneeId, setAssigneeId] = useState(original.assigneeAgentId ?? "");
  const [workspaceIds, setWorkspaceIds] = useState(original.workspaceIds);
  const [saving, setSaving] = useState(false);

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

  function changeGroup(nextGroupId: string) {
    if (nextGroupId && !compatibleGroupIds.has(nextGroupId)) return;
    setGroupId(nextGroupId);

    const nextGroup = groups.find((entry) => entry.id === nextGroupId);
    if (!nextGroup || !assigneeId || nextGroup.leadAgentId === assigneeId) return;
    const isMember = bootstrap?.memberships.some(
      (membership) => membership.groupId === nextGroup.id && membership.agentId === assigneeId,
    );
    if (!isMember) setAssigneeId("");
  }

  async function save() {
    if (invalidAssignment) return;
    setSaving(true);
    try {
      const params: UpdateTodoParams = {
        id: original.id,
        title: title !== original.title ? title.trim() || null : null,
        description: description !== original.description ? description : null,
        doneWhen: doneWhen !== original.doneWhen ? doneWhen : null,
        status: status !== original.status ? status : null,
        priority: priority !== original.priority ? priority : null,
        quadrant: null,
        dueAt: dueAt && dueAt !== originalDueAt ? new Date(dueAt).toISOString() : null,
        clearDueAt: !dueAt && dueAt !== originalDueAt,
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
    } catch {
      // handled by rpc
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      title={t("编辑 Todo")}
      onClose={onClose}
      footer={
        <>
          <button className="ghost-button" onClick={onClose}>
            {t("取消")}
          </button>
          <button className="primary-button" disabled={saving || invalidAssignment} onClick={() => void save()}>
            {saving ? t("保存中…") : t("保存")}
          </button>
        </>
      }
    >
      <div>
        <div className="field-label">{t("标题")}</div>
        <input className="text-input" value={title} onChange={(event) => setTitle(event.target.value)} />
      </div>
      <div>
        <div className="field-label">{t("描述")}</div>
        <textarea className="textarea" value={description} onChange={(event) => setDescription(event.target.value)} />
      </div>
      <div>
        <div className="field-label">{t("完成标准")}</div>
        <textarea className="textarea" value={doneWhen} onChange={(event) => setDoneWhen(event.target.value)} />
      </div>
      <div className="row-2">
        <div>
          <label className="field-label" htmlFor="edit-todo-status">{t("状态")}</label>
          <ChoiceSelect
            id="edit-todo-status"
            value={status}
            options={statusOptions.map((value) => ({ value, label: t(todoStatusLabel[value]) }))}
            onChange={setStatus}
          />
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
          <label className="field-label" htmlFor="edit-todo-due">{t("截止时间")}</label>
          <input
            className="text-input"
            id="edit-todo-due"
            type="datetime-local"
            value={dueAt}
            onChange={(event) => setDueAt(event.target.value)}
          />
        </div>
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
      <div>
        <div className="field-label" id="edit-todo-workspaces">{t("工作区（可多选）")}</div>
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
    </Modal>
  );
}
