import { ArrowLeft, ArrowUp, ArrowUpRight, Check, ChevronRight, Plus, Quote, UserRoundPlus, UsersRound, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { t } from "../lib/i18n";
import { assignmentOrigin, canDelegate, teamAssignments, type WorkState } from "../lib/teamTasks";
import type { ConversationContextRef } from "../lib/conversation-context";
import type { Agent, Delegation, PendingAction, Session, Todo } from "../protocol";
import { useApp } from "../state";
import { Avatar, ModalBackdrop, ResizableDialog } from "./ui";
import { SessionConversation } from "./SessionConversation";
import { visibleConversationEvents } from "./useConversationActions";
import "./TodoTeam.css";

type Props = {
  todo: Todo;
  sessions: Session[];
  current: Session;
  pending: PendingAction[];
  onOpen: (id: string, focus?: boolean) => void;
  onAction: (id: string) => void;
  onReference: (ref: ConversationContextRef) => void;
};

const labels: Record<WorkState, string> = {
  question: "待回答", approval: "待审批", running: "执行中", failed: "失败",
  interrupted: "已中断", replied: "已回复", idle: "等待输入", adopted: "已采纳",
};

export function TodoTeam({ todo, sessions, current, pending, onOpen, onAction, onReference }: Props) {
  const { bootstrap, connection, loadEvents, eventsBySession, rpc, refresh, toast } = useApp();
  const group = bootstrap?.groups.find((g) => g.id === todo.groupId);
  const agents = bootstrap?.agents ?? [];
  const agent = (id: string) => agents.find((a) => a.id === id);
  const origin = assignmentOrigin(current, sessions);
  const members = (bootstrap?.memberships ?? []).filter((m) => group && m.groupId === group.id &&
    m.agentId !== group.leadAgentId && agent(m.agentId));
  const tasks = useMemo(() => teamAssignments(todo, sessions, pending), [todo, sessions, pending]);
  const isLead = canDelegate(todo, group, current);
  const canAssign = isLead && members.length > 0 && todo.status !== "blocked";
  const [panel, setPanel] = useState<"list" | "new">();
  const [selection, setSelection] = useState<string>();
  const [member, setMember] = useState("");
  const [guidance, setGuidance] = useState<Record<string, string>>({});
  const [title, setTitle] = useState("");
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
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
      if (e.kind === "assistant_message" && e.text?.trim()) return e;
      if (e.kind === "user_message") break;
    }
  }, [events]);
  const selectedMember = members.find((m) => m.agentId === member) ?? members[0];
  useEffect(() => {
    if (!online || !previewId) return;
    let disposed = false;
    setLoadError(undefined);
    void loadEvents(previewId).catch(() => { if (!disposed) setLoadError(previewId); });
    return () => { disposed = true; };
  }, [loadEvents, previewId, online, attempt]);

  if (!tasks.length && !canAssign) return null;
  const urgent = tasks.filter((task) => ["question", "approval", "failed", "interrupted"].includes(task.state));
  const running = tasks.filter((task) => task.state === "running").length;
  const accepted = tasks.filter((task) => task.state === "adopted").length;
  const replied = tasks.filter((task) => task.state === "replied").length;
  const summary = [
    urgent.length && t("{0} 项需处理", urgent.length), running && t("{0} 项执行中", running),
    replied && t("{0} 项已回复", replied), accepted && t("{0} 项已采纳", accepted),
  ].filter(Boolean).join(" · ");
  const close = () => { if (!busy) { setPanel(undefined); setError(""); } };
  const open = (mode: "list" | "new") => {
    setSelection(current.assignment ? current.id : tasks[0]?.session.id);
    setPanel(mode);
    setError("");
  };
  const jump = () => {
    close();
    if (active.request && active.request.action.kind !== "askUser" && !active.session.pendingApproval) {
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
    setBusy(true);
    setError("");
    try {
      const result = await rpc<Delegation>("delegation." + mode, mode === "create"
        ? { sessionId: current.id, agent: selectedMember.agentId, title: title.trim(), prompt: prompt.trim() }
        : { sessionId: current.id, assignmentId: active.session.id }, { quiet: true });
      if (mode === "create") {
        setTitle("");
        setPrompt("");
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
  const leader = origin ?? sessions.find((s) => !s.assignment && s.agentId === group?.leadAgentId &&
    s.groupId === todo.groupId && s.status !== "archived");
  const name = (a?: Agent) => a?.name ?? t("已移除的成员");
  const contributor = active && agent(active.session.agentId);
  const decision = active?.state === "approval" || active?.state === "question";
  const ready = active?.state === "replied" || (active?.state === "idle" && latest);
  return (
    <div className="todo-team">
      {current.assignment && leader ? <button className="team-back" type="button" onClick={() => onOpen(leader.id)}>
        <ArrowLeft size={14} />{t("回到组长会话")}
      </button> : null}
      <button type="button" ref={trigger} className="team-trigger" aria-haspopup="dialog"
        onClick={() => open(tasks.length ? "list" : "new")}>
        {tasks.length ? <>
          <UsersRound size={15} />
          <strong>{t("{0} 份分工", tasks.length)}</strong>
          <span className="team-counts" data-alert={urgent.length > 0}>{summary}</span>
          <ChevronRight size={13} />
        </> : <><UserRoundPlus size={15} />{t("分派给成员")}</>}
      </button>
      {tasks.length && canAssign ? <button type="button" className="team-add" onClick={() => open("new")}>
        <Plus size={14} />{t("分派")}
      </button> : null}
      {panel ? (
        <ModalBackdrop onClose={close} returnFocus={trigger} initialFocus={panel === "new" ? ".team-form select" : ".team-entry[aria-pressed=true]"}>
          <ResizableDialog className="modal team-dialog" width={920} role="dialog" aria-modal="true" aria-label={t("小组协作")}>
            <div className="modal-head">
              <UsersRound size={17} /><h2>{t("小组协作")}</h2><span title={todo.title}>{todo.title}</span>
              <button type="button" className="close" aria-label={t("关闭")} onClick={close} disabled={busy}><X size={16} /></button>
            </div>
            <div className="team-layout">
              <aside aria-label={t("成员分工")}>
                {canAssign ? <button type="button" className="team-create" aria-pressed={panel === "new"}
                  disabled={busy} onClick={() => open("new")}><UserRoundPlus size={15} />{t("分派给成员")}</button> : null}
                {tasks.map(({ session, work, state, request }) => {
                  const a = agent(session.agentId);
                  return <button type="button" key={session.id} className="team-entry" disabled={busy}
                    aria-pressed={previewId === session.id} onClick={() => { setPanel("list"); setSelection(session.id); setError(""); }}>
                    <Avatar name={name(a)} color={a?.color} />
                    <span className="team-person">{name(a)}</span>
                    <span className="team-state" data-state={state}>{t(labels[state])}</span>
                    <strong title={work.title}>{work.title}</strong>
                    <small>{session.pendingApproval?.title ?? request?.title ?? work.note ??
                      (work.progress && work.progress.percent + "% · " + work.progress.summary) ?? work.prompt}</small>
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
                        {members.map((m) => <option value={m.agentId} key={m.id}>
                          {[name(agent(m.agentId)), m.duty, agent(m.agentId)?.runtime].filter(Boolean).join(" · ")}
                        </option>)}
                      </select>
                    </label>
                    <label>{t("分工标题")}<input value={title} disabled={busy} onChange={(e) => setTitle(e.target.value)}
                      required maxLength={200} placeholder={t("例如，核对回归测试结果")} /></label>
                    <label>{t("执行说明")}<textarea rows={6} value={prompt} onChange={(e) => setPrompt(e.target.value)}
                      required maxLength={8000} disabled={busy} placeholder={t("说明范围、预期结果和需要反馈的证据")} /></label>
                    <div className="team-form-foot">
                      <span>{bootstrap?.workspaces.find((w) => w.id === current.workspaceId)?.name ?? t("临时目录")}</span>
                      <button className="primary-button" disabled={!online || busy || !title.trim() || !prompt.trim()}>
                        {busy ? t("分派中…") : t("分派并启动")}
                      </button>
                    </div>
                  </form>
                ) : active ? <>
                  <div className="team-task-head">
                    <strong>{active.work.title}</strong>
                    <span>{[name(contributor), active.session.branch, active.work.note ?? active.work.progress?.summary].filter(Boolean).join(" · ")}</span>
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
