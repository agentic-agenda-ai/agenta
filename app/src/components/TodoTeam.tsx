import { ArrowLeft, ArrowUp, ArrowUpRight, Check, ChevronRight, Plus, Quote, UserRoundPlus, UsersRound, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { dateTime, relativeTime } from "../lib/format";
import { t } from "../lib/i18n";
import { agentNameForId, agentOptionLabel, latestSessionAgentSnapshot, sessionAgentState } from "../lib/entityLifecycle";
import { approvalLabel, executionLabel, shortIdentity } from "../lib/teamRuntime";
import { assignmentOrigin, canDelegate, isAssignmentOpen, teamAssignments, type WorkState } from "../lib/teamTasks";
import type { ConversationContextRef } from "../lib/conversation-context";
import type { Agent, Delegation, PendingAction, Session, SessionEvent, Todo } from "../protocol";
import { useApp } from "../state";
import { Avatar, ModalBackdrop, ResizableDialog } from "./ui";
import { MarkdownField } from "./MarkdownField";
import { useConversationWorkspace } from "./ConversationArtifacts";
import { SessionConversation } from "./SessionConversation";
import { visibleConversationEvents } from "../lib/historyPage";
import "./TodoTeam.css";

type Props = {
  todo: Todo;
  sessions: Session[];
  current: Session;
  actions: PendingAction[];
  followups: ReadonlyMap<string, string>;
  assignmentEvents?: Readonly<Record<string, readonly SessionEvent[]>>;
  onOpen: (id: string, focus?: boolean) => void;
  onAction: (id: string) => void;
  onReference: (ref: ConversationContextRef) => void;
  compact?: boolean;
};

const labels: Record<WorkState, string> = {
  question: "待回答", approval: "待审批", running: "执行中", failed: "失败",
  interrupted: "已中断", replied: "已回复", idle: "等待输入", adopted: "已采纳", cancelled: "已取消",
};

function assignmentFailureDetail(events: readonly SessionEvent[] | undefined, sessionId: string) {
  if (!events?.length) return undefined;
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event.sessionId !== sessionId) continue;
    if (event.kind === "user_message") break;
    const data = event.data as { willRetry?: boolean; turn?: { error?: { message?: string } } } | null;
    if (event.kind === "error" && data?.willRetry !== true && event.text?.trim()) return event.text.trim();
    if (event.kind === "turn_completed") {
      const message = data?.turn?.error?.message?.trim();
      if (message) return message;
      if (event.status === "failed" && event.text?.trim()) return event.text.trim();
    }
  }
  return undefined;
}

export function TodoTeam({ todo, sessions, current, actions, followups, assignmentEvents, onOpen, onAction, onReference, compact = false }: Props) {
  const { openFile } = useConversationWorkspace();
  const { bootstrap, connection, loadEvents, eventsBySession, rpc, refresh, toast } = useApp();
  const group = bootstrap?.groups.find((g) => g.id === todo.groupId);
  const agents = bootstrap?.agents ?? [];
  const agent = (id: string) => agents.find((a) => a.id === id);
  const origin = assignmentOrigin(current, sessions);
  const members = (bootstrap?.memberships ?? []).filter((m) => {
    if (!group || m.groupId !== group.id || m.agentId === group.leadAgentId) return false;
    const candidate = agent(m.agentId);
    return Boolean(candidate && !candidate.archived);
  });
  const tasks = useMemo(() => teamAssignments(todo, sessions, actions, followups, assignmentEvents),
    [todo, sessions, actions, followups, assignmentEvents]);
  const isLead = canDelegate(todo, group, current);
  const canAssign = isLead && members.length > 0 && todo.status !== "blocked";
  const pinnedNonLead = Boolean(
    group &&
      !current.assignment &&
      !todo.parentId &&
      members.length > 0 &&
      todo.status !== "done" &&
      todo.status !== "archived" &&
      todo.status !== "blocked" &&
      todo.assigneeAgentId &&
      todo.assigneeAgentId !== group.leadAgentId,
  );
  const [panel, setPanel] = useState<"list" | "new">();
  const [selection, setSelection] = useState<string>();
  const [member, setMember] = useState("");
  const [guidance, setGuidance] = useState<Record<string, string>>({});
  const [title, setTitle] = useState("");
  const [prompt, setPrompt] = useState("");
  const [freshSession, setFreshSession] = useState(false);
  const [cancellingId, setCancellingId] = useState<string>();
  const [cancelReason, setCancelReason] = useState("");
  const [cancelTakenOver, setCancelTakenOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const [, setActivityClock] = useState(Date.now);
  const trigger = useRef<HTMLButtonElement>(null);
  const online = connection === "online";
  const active = tasks.find((task) => task.session.id === selection) ?? tasks[0];
  const previewId = panel === "list" ? active?.session.id : undefined;
  const raw = previewId ? eventsBySession[previewId] : undefined;
  const events = useMemo(() => visibleConversationEvents(raw), [raw]);
  const failureDetail = useMemo(
    () => active?.state === "failed" ? assignmentFailureDetail(events, active.session.id) : undefined,
    [active?.session.id, active?.state, events],
  );
  const latest = useMemo(() => {
    if (!events) return;
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i];
      if (e.kind === "assistant_message" && e.text?.trim()
        && (e.data as { midTurnAsync?: unknown } | null)?.midTurnAsync !== true) return e;
      if (e.kind === "user_message") break;
    }
  }, [events]);
  const selectedMember = members.find((m) => m.agentId === member) ?? members[0];
  const promptLength = Array.from(prompt).length;
  const promptOverLimit = promptLength > 8000;
  const hasActivity = tasks.some(({ lastActivityAt }) => lastActivityAt !== undefined);
  useEffect(() => {
    if (!panel || !hasActivity) return;
    const timer = window.setInterval(() => setActivityClock(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, [panel, hasActivity]);
  useEffect(() => {
    if (!online || !previewId) return;
    let disposed = false;
    setLoadError(undefined);
    void loadEvents(previewId).catch(() => { if (!disposed) setLoadError(previewId); });
    return () => { disposed = true; };
  }, [loadEvents, previewId, online, attempt]);
  useEffect(() => {
    if (!cancellingId) return;
    if (tasks.some((task) => task.session.id === cancellingId && isAssignmentOpen(task.work))) return;
    setCancellingId(undefined);
    setCancelReason("");
    setCancelTakenOver(false);
  }, [cancellingId, tasks]);

  const inline = Boolean(tasks.length || canAssign);
  const bannerOnly = pinnedNonLead && !canAssign;
  // The compact copy lives in the session tab strip; the plain copy only keeps the pinned banner.
  if (compact ? !inline || bannerOnly : !bannerOnly) return null;
  if (!tasks.length && !canAssign && !pinnedNonLead) return null;
  const questions = tasks.filter((task) => task.state === "question").length;
  const permissions = tasks.filter((task) => task.state === "approval").length;
  const blocked = tasks.filter((task) => task.state === "failed" || task.state === "interrupted").length;
  const attentionCount = questions + permissions + blocked;
  const running = tasks.filter((task) => task.state === "running").length;
  const accepted = tasks.filter((task) => task.state === "adopted").length;
  const cancelled = tasks.filter((task) => task.state === "cancelled").length;
  const scheduled = tasks.filter((task) => task.followupAt).length;
  const replied = tasks.filter((task) => task.state === "replied" && !task.followupAt).length;
  const summary = [
    questions && t("{0} 项待回答", questions), permissions && t("{0} 项待审批", permissions),
    blocked && t("{0} 项需处理", blocked), running && t("{0} 项执行中", running),
    scheduled && t("{0} 项等待定时跟进", scheduled),
    replied && t("{0} 项已回复", replied), accepted && t("{0} 项已采纳", accepted),
    cancelled && t("{0} 项已取消", cancelled),
  ].filter(Boolean).join(" · ");
  const close = () => {
    if (busy) return;
    setPanel(undefined);
    setError("");
    setCancellingId(undefined);
    setCancelReason("");
    setCancelTakenOver(false);
  };
  const open = (mode: "list" | "new") => {
    setSelection(current.assignment ? current.id : tasks[0]?.session.id);
    setPanel(mode);
    if (mode === "new") setFreshSession(false);
    setError("");
    setCancellingId(undefined);
    setCancelReason("");
    setCancelTakenOver(false);
  };
  const jump = () => {
    close();
    if (isAssignmentOpen(active.work) && !active.nativeQuestion && active.request && active.request.action.kind !== "askUser" && !active.session.pendingApproval) {
      onAction(active.request.id);
    } else {
      onOpen(active.session.id, true);
    }
  };
  const quote = (text: string, seq: number) => {
    if (!isLead || busy) return;
    onReference({ kind: "quote", sessionId: active.session.id, eventId: String(seq), text, label: active.work.title });
    close();
    onOpen(current.id, true);
  };
  const instruction = previewId ? guidance[previewId] ?? "" : "";
  async function steer() {
    const message = instruction.trim();
    if (!isLead || !online || busy || !previewId || !active || !isAssignmentOpen(active.work) || !message) return;
    setBusy(true);
    setError("");
    try {
      const result = await rpc<Delegation>("delegation.steer", {
        sessionId: current.id, assignmentId: previewId, message,
        ...(active.state === "failed" ? { resumeFailed: true } : {}),
      }, { quiet: true });
      setGuidance((prev) => ({ ...prev, [previewId]: "" }));
      if (result.steerStatus === "paused") {
        setError(active.state === "interrupted"
          ? t("会话已中断，补充说明已保存。请在原会话中手动恢复。")
          : active.state === "failed"
            ? t("重试未启动：成员仍在等待审批或回答。请先处理后再重试。")
            : t("补充说明已保存，队列暂停中。请打开成员会话继续发送。"));
      } else {
        toast(result.steerStatus === "sending" ? t("正在发送补充说明") : t("补充说明已排队"));
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  async function retry(session: Session, state: WorkState) {
    if (busy || !isLead || !isAssignmentOpen(session.assignment)) return;
    if (state === "interrupted") {
      // Interrupted sessions must go through the original conversation's manual
      // resume entry; never auto-start them from the team panel.
      setPanel(undefined);
      setError("");
      setCancellingId(undefined);
      onOpen(session.id, true);
      return;
    }
    if (!online || state !== "failed") return;
    const message = (guidance[session.id] ?? "").trim() || t("请重试并继续完成当前分工。");
    setBusy(true);
    setError("");
    try {
      const result = await rpc<Delegation>("delegation.steer", {
        sessionId: current.id, assignmentId: session.id, message, resumeFailed: true,
      }, { quiet: true });
      if (result.steerStatus === "paused") {
        setError(t("重试未启动：成员仍在等待审批或回答。请先处理后再重试。"));
      } else {
        setGuidance((prev) => ({ ...prev, [session.id]: "" }));
        toast(result.steerStatus === "sending" ? t("正在恢复成员会话") : t("重试指令已排队"));
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  function startCancel(sessionId: string) {
    setSelection(sessionId);
    setPanel("list");
    setCancellingId(sessionId);
    setCancelReason("");
    setCancelTakenOver(false);
    setError("");
  }
  async function cancelAssignment(sessionId: string, rawReason: string, takenOver: boolean) {
    const reason = rawReason.trim();
    if (busy || !isLead || !online || !reason || Array.from(reason).length > 500) return;
    setBusy(true);
    setError("");
    try {
      await rpc<Delegation>("delegation.cancel", {
        sessionId: current.id, assignmentId: sessionId, reason, takenOver,
      }, { quiet: true });
      setCancellingId(undefined);
      setCancelReason("");
      setCancelTakenOver(false);
      setGuidance((prev) => ({ ...prev, [sessionId]: "" }));
      toast(t(takenOver ? "已取消分工，由组长接管" : "已取消分工"), "success");
      void refresh().catch(() => setError(t("已提交，等待重新连接后同步")));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  async function submit(mode: "create" | "accept") {
    if (busy || !online || !isLead) return;
    if (mode === "create" && (!title.trim() || !prompt.trim() || promptOverLimit)) return;
    if (mode === "accept" && (!active || !isAssignmentOpen(active.work))) return;
    setBusy(true);
    setError("");
    try {
      const result = await rpc<Delegation>("delegation." + mode, mode === "create"
        ? {
            sessionId: current.id, agent: selectedMember.agentId, title: title.trim(), prompt: prompt.trim(),
            ...(freshSession ? { freshSession: true } : {}),
          }
        : { sessionId: current.id, assignmentId: active.session.id }, { quiet: true });
      if (mode === "create") {
        setTitle("");
        setPrompt("");
        setFreshSession(false);
      }
      setSelection(result.sessionId ?? undefined);
      setPanel("list");
      // A missed push should not make a successful dispatch look retryable.
      void refresh().catch(() => setError(t("已提交，等待重新连接后同步")));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  async function handoverToLead() {
    if (busy || !online || !pinnedNonLead) return;
    setBusy(true);
    setError("");
    try {
      await rpc("todo.update", { id: todo.id, clearAssignee: true }, { quiet: true });
      await refresh().catch(() => {});
      toast(t("已切换为由组长接手"), "success");
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), "error");
    } finally {
      setBusy(false);
    }
  }
  const name = (a?: Agent, session?: Session) => a
    ? agentOptionLabel(a)
    : session ? sessionAgentState(session, agents).label : t("已移除的成员");
  const agentColor = (a?: Agent, session?: Session) => a?.color
    ?? (session ? sessionAgentState(session, agents).color : undefined);
  const pinnedAgent = pinnedNonLead && todo.assigneeAgentId ? agent(todo.assigneeAgentId) : undefined;
  const pinnedAgentName = pinnedAgent
    ? agentOptionLabel(pinnedAgent)
    : todo.assigneeAgentId
      ? agentNameForId(todo.assigneeAgentId, agents, latestSessionAgentSnapshot(todo.assigneeAgentId, sessions).name)
        ?? t("已移除的成员")
      : t("已移除的成员");
  const pinnedNoticeText = pinnedNonLead
    ? current.agentId === group?.leadAgentId
      ? t("Todo 默认由「{0}」执行，当前组长会话暂不可委派", pinnedAgentName)
      : t("Todo 指定由「{0}」直接执行，未启用组长派工", pinnedAgentName)
    : "";
  const leader = origin ?? (isLead ? current : sessions.find((s) => !s.assignment && s.agentId === group?.leadAgentId &&
    s.todoId === todo.id && s.groupId === todo.groupId && s.status !== "archived"));
  const taskIds = tasks.map(({ session }) => session.id);
  const runtime = (entry: Agent | Session) => executionLabel(entry, bootstrap?.runtimes);
  const contributor = active && agent(active.session.agentId);
  const contributorName = active ? name(contributor, active.session) : undefined;
  const decision = active?.state === "approval" || active?.state === "question";
  const ready = active?.state === "replied" && active.session.lastTurnOutcome === "completed" && !active.followupAt;
  const assignmentHistory = active?.session.assignmentHistory ?? [];
  const historyCancelled = assignmentHistory.filter((assignment) => !assignment.acceptedAt && assignment.cancelledAt).length;
  return (
    <div className={compact ? "todo-team is-inline" : "todo-team"}>
      {current.assignment && leader ? <button className="team-back" type="button" onClick={() => onOpen(leader.id)}>
        <ArrowLeft size={14} />{compact ? t("组长") : t("回到组长会话")}
      </button> : null}
      {inline ? (
        <button type="button" ref={trigger} className="team-trigger" aria-haspopup="dialog"
          data-tooltip={compact ? summary || t("查看分工") : undefined}
          onClick={() => open(tasks.length ? "list" : "new")}>
          {tasks.length ? <>
            <UsersRound size={compact ? 14 : 15} />
            <strong>{t("{0} 份分工", tasks.length)}</strong>
            {compact ? (
              attentionCount > 0
                ? <span className="team-counts is-compact" data-alert="true">{attentionCount}</span>
                : null
            ) : (
              <span className="team-counts" data-alert={attentionCount > 0} data-tooltip={summary}>{summary}</span>
            )}
            {compact ? null : <ChevronRight size={13} />}
          </> : <><UserRoundPlus size={compact ? 14 : 15} />{t("分派给成员")}</>}
        </button>
      ) : null}
      {pinnedNonLead && !canAssign && !compact ? (
        <>
          <span className="team-pinned-notice" data-tooltip={pinnedNoticeText}>
            <UsersRound size={14} aria-hidden="true" />
            <span>{pinnedNoticeText}</span>
          </span>
          <button
            type="button"
            className="team-handover-lead"
            disabled={!online || busy}
            onClick={() => void handoverToLead()}
          >
            {t("改由组长接手")}
          </button>
        </>
      ) : null}
      {tasks.length && canAssign ? (compact
        ? <button type="button" className="team-add" aria-label={t("分派")} data-tooltip={t("分派给成员")}
            onClick={() => open("new")}><Plus size={14} /></button>
        : <button type="button" className="team-add" onClick={() => open("new")}>
            <Plus size={14} />{t("分派")}
          </button>) : null}
      {panel ? (
        <ModalBackdrop onClose={close} returnFocus={trigger} initialFocus={panel === "new" ? ".team-form select" : ".team-entry[aria-pressed=true]"}>
          <ResizableDialog className="modal team-dialog" width={920} role="dialog" aria-modal="true" aria-label={t("小组协作")}>
            <div className="modal-head">
              <UsersRound size={17} /><h2>{t("小组协作")}</h2><span data-tooltip={todo.title} data-tooltip-overflow="">{todo.title}</span>
              {leader ? <small className="team-lead" data-tooltip={runtime(leader)} data-tooltip-overflow="">
                {t("组长")} {name(agent(leader.agentId), leader)} · {runtime(leader)}
              </small> : null}
              <button type="button" className="close" aria-label={t("关闭")} onClick={close} disabled={busy}><X size={16} /></button>
            </div>
            <div className="team-layout">
              <aside aria-label={t("成员分工")}>
                {canAssign ? <button type="button" className="team-create" aria-pressed={panel === "new"}
                  disabled={busy} onClick={() => open("new")}><UserRoundPlus size={15} />{t("分派给成员")}</button> : null}
                {tasks.map(({ session, work, state, request, lastActivityAt, followupAt, nativeQuestion }) => {
                  const a = agent(session.agentId);
                  const absolute = lastActivityAt && dateTime(lastActivityAt);
                  const activity = lastActivityAt ? t("最近活动 · {0}", relativeTime(lastActivityAt)) : t("暂无活动记录");
                  const progress = work.progress;
                  const open = isAssignmentOpen(work);
                  const detail = work.cancelledAt
                    ? work.cancelReason?.trim() || t("已取消")
                    : session.pendingApproval?.title ?? (nativeQuestion ? undefined : request?.title);
                  const stateLabel = followupAt ? t("等待定时跟进")
                    : state === "approval" ? approvalLabel(session)
                    : state === "replied" && session.lastTurnOutcome === "completed" ? t("已回复 · 待采纳")
                    : t(labels[state]);
                  return <div key={session.id} className="team-entry-wrap" data-session-id={session.id} data-state={state}>
                    <button type="button" className="team-entry" disabled={busy}
                      data-session-id={session.id}
                      data-tooltip={absolute && t("最近活动 · {0}", absolute)}
                      aria-pressed={previewId === session.id}
                      onClick={() => {
                        setPanel("list"); setSelection(session.id); setError("");
                        setCancellingId(undefined); setCancelReason(""); setCancelTakenOver(false);
                      }}>
                      <Avatar name={name(a, session)} color={agentColor(a, session)} />
                      <span className="team-person" data-tooltip={name(a, session)} data-tooltip-overflow="">{name(a, session)}</span>
                      <span className="team-state" data-state={followupAt ? "followup" : state}>
                        {stateLabel}
                      </span>
                      <small className="team-runtime" data-tooltip={runtime(session)} data-tooltip-overflow="">{runtime(session)}</small>
                      <strong data-tooltip={work.title} data-tooltip-overflow="">{work.title}</strong>
                      <small className="team-progress">
                        <span className="team-percent">{progress ? t("已上报 {0}%", progress.percent) : t("未上报进展")}</span>
                        {progress?.summary ? <span data-tooltip={progress.summary} data-tooltip-overflow="">{progress.summary}</span> : null}
                      </small>
                      <small className="team-activity">
                        {lastActivityAt && absolute ? <time dateTime={lastActivityAt}>
                          {activity}<span className="sr-only">{t("（本地时间 {0}）", absolute)}</span>
                        </time> : activity}
                        <code data-tooltip={session.id}>#{shortIdentity(session.id, taskIds)}</code>
                      </small>
                      {followupAt ? <time className="team-followup" dateTime={followupAt}>{t("下次跟进 · {0}", dateTime(followupAt))}</time> : null}
                      {detail && detail !== progress?.summary ? <small data-tooltip={detail} data-tooltip-overflow="">{detail}</small> : null}
                    </button>
                    {isLead && open && (state === "failed" || state === "interrupted") ? (
                      <div className="team-entry-actions">
                        <button type="button" className="team-entry-retry"
                          disabled={busy || (state === "failed" && !online)}
                          data-tooltip={state === "interrupted" ? t("打开原会话，由你手动恢复") : t("发送重试指令并恢复成员会话")}
                          aria-description={state === "interrupted" ? t("已中断的会话不会自动恢复，将打开原会话供你手动继续。") : undefined}
                          onClick={() => void retry(session, state)}>
                          {t("重试")}
                        </button>
                        <button type="button" className="team-entry-cancel" disabled={busy || !online}
                          onClick={() => startCancel(session.id)}>
                          {t("取消分工")}
                        </button>
                      </div>
                    ) : null}
                  </div>;
                })}
              </aside>
              <section className="team-right">
                {panel === "new" && canAssign ? (
                  <form className="team-form" onSubmit={(e) => { e.preventDefault(); void submit("create"); }}>
                    <h3>{t("新分工")}</h3>
                    <p>{t("成员在这条 Todo 下独立执行，结果交给组长汇总。")}</p>
                    <label>{t("成员")}
                      <select value={selectedMember.agentId} onChange={(e) => setMember(e.target.value)} disabled={busy}>
                        {members.map((m) => {
                          const target = agent(m.agentId)!;
                          const peers = members.filter((entry) => agent(entry.agentId)?.name === target.name);
                          return <option value={m.agentId} key={m.id}>
                            {[name(target), m.duty, runtime(target), peers.length > 1 &&
                              "#" + shortIdentity(target.id, peers.map((entry) => entry.agentId))].filter(Boolean).join(" · ")}
                          </option>;
                        })}
                      </select>
                    </label>
                    <label>{t("分工标题")}<input value={title} disabled={busy} onChange={(e) => setTitle(e.target.value)}
                      required maxLength={200} placeholder={t("例如，核对回归测试结果")} /></label>
                    <div className="team-field">
                      <label htmlFor="team-assignment-prompt">{t("执行说明")}</label>
                      <MarkdownField
                        id="team-assignment-prompt"
                        className="textarea"
                        rows={6}
                        aria-label={t("执行说明")}
                        aria-describedby={promptOverLimit ? "team-assignment-prompt-count" : undefined}
                        value={prompt}
                        disabled={busy}
                        placeholder={t("说明范围、预期结果和需要反馈的证据")}
                        onChange={setPrompt}
                      />
                      {promptOverLimit ? (
                        <span id="team-assignment-prompt-count" className="team-field-count">
                          {t("{0}/{1} 字", promptLength, 8000)}
                        </span>
                      ) : null}
                    </div>
                    <label className="team-fresh-session">
                      <input type="checkbox" checked={freshSession} disabled={busy}
                        onChange={(e) => setFreshSession(e.target.checked)} />
                      <span>{t("新开独立会话（默认复用该成员空闲已采纳会话）")}</span>
                    </label>
                    <div className="team-form-foot">
                      <span>{bootstrap?.workspaces.find((w) => w.id === current.workspaceId)?.name ?? t("临时目录")}</span>
                      <button className="primary-button" disabled={!online || busy || !title.trim() || !prompt.trim() || promptOverLimit}>
                        {busy ? t("分派中…") : t("分派并启动")}
                      </button>
                    </div>
                  </form>
                ) : active ? <>
                  <div className="team-task-head">
                    <strong>{active.work.title}</strong>
                    <span data-tooltip={runtime(active.session)} data-tooltip-overflow="">{[contributorName, runtime(active.session), active.session.branch].filter(Boolean).join(" · ")}</span>
                    <span className="team-identity" data-tooltip={active.session.id}>{t("分工 ID")} · {active.session.id}</span>
                    {active.state === "failed" ? (
                      <p className="team-task-notice" data-kind="failed" role="status">
                        {failureDetail ? t("失败摘要 · {0}", failureDetail) : t("上一轮执行失败，可重试或取消分工。")}
                      </p>
                    ) : active.state === "interrupted" ? (
                      <p className="team-task-notice" data-kind="interrupted" role="status">
                        {t("已中断，不会自动恢复。请打开原会话手动继续，或取消分工。")}
                      </p>
                    ) : null}
                    {active.work.cancelledAt ? (
                      <div className="team-cancel-receipt" role="status">
                        <strong>{t(active.work.takenOverByLead ? "分工已取消 · 组长已接管" : "分工已取消")}</strong>
                        <time dateTime={active.work.cancelledAt}>{dateTime(active.work.cancelledAt)}</time>
                        {active.work.cancelReason ? <p>{t("取消原因：{0}", active.work.cancelReason)}</p> : null}
                        {active.work.supersededBySessionId ? <small>{t("已由新分工替代")}</small> : null}
                      </div>
                    ) : null}
                    {active.work.note || active.work.progress?.summary ? (
                      <details key={active.session.id} className="team-receipt">
                        <summary>{active.work.note ? t("采纳说明") : t("成员进展")}</summary>
                        <p>{active.work.note ?? active.work.progress?.summary}</p>
                      </details>
                    ) : null}
                    {assignmentHistory.length ? (
                      <details key={`${active.session.id}-history`} className="team-receipt team-history">
                        <summary>{historyCancelled > 0
                          ? t("历史分工（{0} 轮已采纳 · {1} 轮已取消）", assignmentHistory.length - historyCancelled, historyCancelled)
                          : t("历史分工（{0} 轮已采纳）", assignmentHistory.length)}</summary>
                        <ol>
                          {assignmentHistory.map((assignment, index) => {
                            const cancelledAt = assignment.acceptedAt ? undefined : assignment.cancelledAt;
                            return (
                              <li key={`${assignment.sourceSessionId}-${index}`} data-state={assignment.acceptedAt ? "adopted" : cancelledAt ? "cancelled" : undefined}>
                                <strong>{assignment.title}</strong>
                                {assignment.acceptedAt ? <time dateTime={assignment.acceptedAt}>{dateTime(assignment.acceptedAt)}</time> : null}
                                {cancelledAt ? (
                                  <>
                                    <span className="team-history-state">{t(assignment.takenOverByLead ? "组长已接管" : "已取消")}</span>
                                    <time dateTime={cancelledAt}>{dateTime(cancelledAt)}</time>
                                  </>
                                ) : null}
                                {cancelledAt && assignment.cancelReason ? <p>{t("取消原因：{0}", assignment.cancelReason)}</p> : null}
                                {assignment.note ? <p>{assignment.note}</p> : null}
                              </li>
                            );
                          })}
                        </ol>
                      </details>
                    ) : null}
                  </div>
                  {previewId === loadError ? <button type="button" className="ghost-button" onClick={() => setAttempt(attempt + 1)}>
                    {t("加载失败，点击重试")}</button> : null}
                  <SessionConversation preview sessionId={active.session.id} session={active.session} events={events}
                    openPreviewFile={openFile && !busy ? (path, base, _owner, external) => {
                      close();
                      openFile(path, base, active.session.id, external);
                    } : undefined}
                    onQuote={isLead ? quote : undefined} />
                  {isLead && !decision && previewId && isAssignmentOpen(active.work) &&
                    cancellingId !== active.session.id && active.session.status !== "completed" ?
                    <form className="team-guidance" onSubmit={(e) => { e.preventDefault(); void steer(); }}>
                      <input aria-label={t("补充说明")} placeholder={t("给 {0} 补充说明…", contributorName ?? t("已移除的成员"))}
                        value={instruction} disabled={busy} maxLength={8000}
                        onChange={(e) => setGuidance({ ...guidance, [previewId]: e.target.value })} />
                      <button type="submit" aria-label={t("发送补充说明")} disabled={!online || busy || !instruction.trim()}>
                        <ArrowUp size={15} />
                      </button>
                    </form> : null}
                  {isLead && cancellingId === active.session.id && isAssignmentOpen(active.work) ? (
                    <form className="team-cancel" aria-label={t("取消分工")}
                      onSubmit={(e) => { e.preventDefault(); void cancelAssignment(active.session.id, cancelReason, cancelTakenOver); }}>
                      <div className="team-cancel-head">
                        <strong>{t("取消分工")}</strong>
                        <span>{t("取消后成员会话只读保留，历史消息仍可查看。")}</span>
                      </div>
                      <div className="team-cancel-presets">
                        <button type="button" className="ghost-button" disabled={!online || busy}
                          onClick={() => void cancelAssignment(active.session.id, t("不再需要"), false)}>
                          {t("不再需要")}
                        </button>
                        <button type="button" className="ghost-button" disabled={!online || busy}
                          onClick={() => void cancelAssignment(active.session.id, t("已由组长接管"), true)}>
                          {t("已接管")}
                        </button>
                      </div>
                      <label className="team-cancel-reason">
                        <span>{t("取消原因")}</span>
                        <input value={cancelReason} disabled={busy} maxLength={500}
                          placeholder={t("填写简短原因（1–500 字）")}
                          onChange={(e) => setCancelReason(e.target.value)} />
                        {cancelReason ? <small>{Array.from(cancelReason).length}/500</small> : null}
                      </label>
                      <label className="team-cancel-takeover">
                        <input type="checkbox" checked={cancelTakenOver} disabled={busy}
                          onChange={(e) => setCancelTakenOver(e.target.checked)} />
                        <span>{t("由组长接管这项工作")}</span>
                      </label>
                      <div className="team-cancel-actions">
                        <button type="button" className="ghost-button" disabled={busy}
                          onClick={() => { setCancellingId(undefined); setCancelReason(""); setCancelTakenOver(false); setError(""); }}>
                          {t("返回")}
                        </button>
                        <button type="submit" className="ghost-button danger"
                          disabled={!online || busy || !cancelReason.trim() || Array.from(cancelReason.trim()).length > 500}>
                          {t("确认取消")}
                        </button>
                      </div>
                    </form>
                  ) : null}
                  <footer className="team-toolbar">
                    <button type="button" className="ghost-button" disabled={busy} onClick={jump}>
                      <ArrowUpRight size={15} />{decision ? t("前往处理") : t("打开会话")}
                    </button>
                    {isLead && isAssignmentOpen(active.work) && cancellingId !== active.session.id ?
                      <button type="button" className="ghost-button" disabled={!online || busy}
                        onClick={() => startCancel(active.session.id)}>
                        {t("取消分工")}
                      </button> : null}
                    {isLead && latest?.text && active.session.status !== "running" && active.session.status !== "starting"
                      ? <button type="button" className="ghost-button team-quote" disabled={busy}
                        onClick={() => quote(latest.text!, latest.seq)}><Quote size={14} />{t("引用到组长会话")}</button> : null}
                    {isLead && ready ? <button type="button" className="primary-button team-accept"
                      data-tooltip={t("将成员结论记入共享 Todo，整体任务仍需单独验收")}
                      disabled={!online || busy || !!instruction.trim()} onClick={() => void submit("accept")}>
                      <Check size={14} />{t("采纳结果")}</button> : null}
                  </footer>
                </> : null}
                {error || !online ? <div role="alert">{error || t("当前离线，重新连接后可操作")}</div> : null}
              </section>
            </div>
          </ResizableDialog>
        </ModalBackdrop>
      ) : null}
    </div>
  );
}
