import { ArrowLeft, ArrowUp, ArrowUpRight, Check, ChevronRight, Plus, Quote, UserRoundPlus, UsersRound, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { dateTime, relativeTime } from "../lib/format";
import { t } from "../lib/i18n";
import { approvalLabel, executionLabel, shortIdentity } from "../lib/teamRuntime";
import { assignmentOrigin, canDelegate, teamAssignments, type WorkState } from "../lib/teamTasks";
import type { ConversationContextRef } from "../lib/conversation-context";
import type { Agent, Delegation, PendingAction, Session, SessionEvent, Todo } from "../protocol";
import { useApp } from "../state";
import { Avatar, ModalBackdrop, ResizableDialog } from "./ui";
import { MarkdownField } from "./MarkdownField";
import { SessionConversation } from "./SessionConversation";
import { visibleConversationEvents } from "./useConversationActions";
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
  interrupted: "已中断", replied: "已回复", idle: "等待输入", adopted: "已采纳",
};

export function TodoTeam({ todo, sessions, current, actions, followups, assignmentEvents, onOpen, onAction, onReference, compact = false }: Props) {
  const { bootstrap, connection, loadEvents, eventsBySession, rpc, refresh, toast } = useApp();
  const group = bootstrap?.groups.find((g) => g.id === todo.groupId);
  const agents = bootstrap?.agents ?? [];
  const agent = (id: string) => agents.find((a) => a.id === id);
  const origin = assignmentOrigin(current, sessions);
  const members = (bootstrap?.memberships ?? []).filter((m) => group && m.groupId === group.id &&
    m.agentId !== group.leadAgentId && agent(m.agentId));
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
  const scheduled = tasks.filter((task) => task.followupAt).length;
  const replied = tasks.filter((task) => task.state === "replied" && !task.followupAt).length;
  const summary = [
    questions && t("{0} 项待回答", questions), permissions && t("{0} 项待审批", permissions),
    blocked && t("{0} 项需处理", blocked), running && t("{0} 项执行中", running),
    scheduled && t("{0} 项等待定时跟进", scheduled),
    replied && t("{0} 项已回复", replied), accepted && t("{0} 项已采纳", accepted),
  ].filter(Boolean).join(" · ");
  const close = () => { if (!busy) { setPanel(undefined); setError(""); } };
  const open = (mode: "list" | "new") => {
    setSelection(current.assignment ? current.id : tasks[0]?.session.id);
    setPanel(mode);
    if (mode === "new") setFreshSession(false);
    setError("");
  };
  const jump = () => {
    close();
    if (!active.nativeQuestion && active.request && active.request.action.kind !== "askUser" && !active.session.pendingApproval) {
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
    if (!isLead || !online || busy || !previewId || !message) return;
    setBusy(true);
    setError("");
    try {
      const result = await rpc<Delegation>("delegation.steer", {
        sessionId: current.id, assignmentId: previewId, message,
      }, { quiet: true });
      setGuidance((prev) => ({ ...prev, [previewId]: "" }));
      if (result.steerStatus === "paused") {
        setError(t("补充说明已保存，队列暂停中。请打开成员会话继续发送。"));
      } else {
        toast(result.steerStatus === "sending" ? t("正在发送补充说明") : t("补充说明已排队"));
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  async function submit(mode: "create" | "accept") {
    if (busy || !online || !isLead) return;
    if (mode === "create" && (!title.trim() || !prompt.trim() || promptOverLimit)) return;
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
  const name = (a?: Agent) => a?.name ?? t("已移除的成员");
  const pinnedAgent = pinnedNonLead && todo.assigneeAgentId ? agent(todo.assigneeAgentId) : undefined;
  const pinnedNoticeText = pinnedNonLead
    ? current.agentId === group?.leadAgentId
      ? t("Todo 默认由「{0}」执行，当前组长会话暂不可委派", name(pinnedAgent))
      : t("Todo 指定由「{0}」直接执行，未启用组长派工", name(pinnedAgent))
    : "";
  const leader = origin ?? (isLead ? current : sessions.find((s) => !s.assignment && s.agentId === group?.leadAgentId &&
    s.todoId === todo.id && s.groupId === todo.groupId && s.status !== "archived"));
  const taskIds = tasks.map(({ session }) => session.id);
  const runtime = (entry: Agent | Session) => executionLabel(entry, bootstrap?.runtimes);
  const contributor = active && agent(active.session.agentId);
  const decision = active?.state === "approval" || active?.state === "question";
  const ready = active?.state === "replied" && active.session.lastTurnOutcome === "completed" && !active.followupAt;
  const assignmentHistory = active?.session.assignmentHistory ?? [];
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
              <span className="team-counts" data-alert={attentionCount > 0} title={summary}>{summary}</span>
            )}
            {compact ? null : <ChevronRight size={13} />}
          </> : <><UserRoundPlus size={compact ? 14 : 15} />{t("分派给成员")}</>}
        </button>
      ) : null}
      {pinnedNonLead && !canAssign && !compact ? (
        <>
          <span className="team-pinned-notice" title={pinnedNoticeText}>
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
              <UsersRound size={17} /><h2>{t("小组协作")}</h2><span title={todo.title}>{todo.title}</span>
              {leader ? <small className="team-lead" title={runtime(leader)}>
                {t("组长")} {name(agent(leader.agentId))} · {runtime(leader)}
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
                  const detail = session.pendingApproval?.title ?? (nativeQuestion ? undefined : request?.title);
                  const stateLabel = followupAt ? t("等待定时跟进")
                    : state === "approval" ? approvalLabel(session)
                    : state === "replied" && session.lastTurnOutcome === "completed" ? t("已回复 · 待采纳")
                    : t(labels[state]);
                  return <button type="button" key={session.id} className="team-entry" disabled={busy}
                    data-session-id={session.id}
                    data-tooltip={absolute && t("最近活动 · {0}", absolute)}
                    aria-pressed={previewId === session.id} onClick={() => { setPanel("list"); setSelection(session.id); setError(""); }}>
                    <Avatar name={name(a)} color={a?.color} />
                    <span className="team-person" title={name(a)}>{name(a)}</span>
                    <span className="team-state" data-state={followupAt ? "followup" : state}>
                      {stateLabel}
                    </span>
                    <small className="team-runtime" title={runtime(session)}>{runtime(session)}</small>
                    <strong title={work.title}>{work.title}</strong>
                    <small className="team-progress">
                      <span className="team-percent">{progress ? t("已上报 {0}%", progress.percent) : t("未上报进展")}</span>
                      {progress?.summary ? <span title={progress.summary}>{progress.summary}</span> : null}
                    </small>
                    <small className="team-activity">
                      {lastActivityAt && absolute ? <time dateTime={lastActivityAt}>
                        {activity}<span className="sr-only">{t("（本地时间 {0}）", absolute)}</span>
                      </time> : activity}
                      <code title={session.id}>#{shortIdentity(session.id, taskIds)}</code>
                    </small>
                    {followupAt ? <time className="team-followup" dateTime={followupAt}>{t("下次跟进 · {0}", dateTime(followupAt))}</time> : null}
                    {detail && detail !== progress?.summary ? <small title={detail}>{detail}</small> : null}
                  </button>;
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
                    <span title={runtime(active.session)}>{[name(contributor), runtime(active.session), active.session.branch].filter(Boolean).join(" · ")}</span>
                    <span className="team-identity" title={active.session.id}>{t("分工 ID")} · {active.session.id}</span>
                    {active.work.note || active.work.progress?.summary ? (
                      <details key={active.session.id} className="team-receipt">
                        <summary>{active.work.note ? t("采纳说明") : t("成员进展")}</summary>
                        <p>{active.work.note ?? active.work.progress?.summary}</p>
                      </details>
                    ) : null}
                    {assignmentHistory.length ? (
                      <details key={`${active.session.id}-history`} className="team-receipt team-history">
                        <summary>{t("历史分工（{0} 轮已采纳）", assignmentHistory.length)}</summary>
                        <ol>
                          {assignmentHistory.map((assignment, index) => (
                            <li key={`${assignment.sourceSessionId}-${index}`}>
                              <strong>{assignment.title}</strong>
                              {assignment.acceptedAt ? <time dateTime={assignment.acceptedAt}>{dateTime(assignment.acceptedAt)}</time> : null}
                              {assignment.note ? <p>{assignment.note}</p> : null}
                            </li>
                          ))}
                        </ol>
                      </details>
                    ) : null}
                  </div>
                  {previewId === loadError ? <button type="button" className="ghost-button" onClick={() => setAttempt(attempt + 1)}>
                    {t("加载失败，点击重试")}</button> : null}
                  <SessionConversation preview sessionId={active.session.id} session={active.session} events={events}
                    onQuote={isLead ? quote : undefined} />
                  {isLead && !decision && previewId && !active.work.acceptedAt && active.session.status !== "completed" ?
                    <form className="team-guidance" onSubmit={(e) => { e.preventDefault(); void steer(); }}>
                      <input aria-label={t("补充说明")} placeholder={t("给 {0} 补充说明…", name(contributor))}
                        value={instruction} disabled={busy} maxLength={8000}
                        onChange={(e) => setGuidance({ ...guidance, [previewId]: e.target.value })} />
                      <button type="submit" aria-label={t("发送补充说明")} disabled={!online || busy || !instruction.trim()}>
                        <ArrowUp size={15} />
                      </button>
                    </form> : null}
                  <footer className="team-toolbar">
                    <button type="button" className="ghost-button" disabled={busy} onClick={jump}>
                      <ArrowUpRight size={15} />{decision ? t("前往处理") : t("打开会话")}
                    </button>
                    {isLead && latest?.text && active.session.status !== "running" && active.session.status !== "starting"
                      ? <button type="button" className="ghost-button team-quote" disabled={busy}
                        onClick={() => quote(latest.text!, latest.seq)}><Quote size={14} />{t("引用到组长会话")}</button> : null}
                    {isLead && ready ? <button type="button" className="primary-button team-accept"
                      title={t("将成员结论记入共享 Todo，整体任务仍需单独验收")}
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
