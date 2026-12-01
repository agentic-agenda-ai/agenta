import { useEffect, useMemo, useRef, useState } from "react";
import type {
  ApprovalRequest,
  Priority,
  Session,
  SessionDiff,
  SessionFinishResult,
  Todo,
  TodoStatus,
  UpdateTodoParams,
} from "../protocol";
import { useApp } from "../state";
import {
  clockTime,
  dueLabel,
  effortLabel,
  priorityLabel,
  quadrantLabel,
  runtimeLabel,
  sessionStatusLabel,
  sourceLabel,
  todoStatusLabel,
} from "../lib/format";
import { Avatar, EmptyState, Modal } from "./ui";
import { CheckboxChoices, ChoiceSelect } from "./ChoiceControls";
import { DiffView } from "./DiffView";

type Tab = "overview" | "plan" | "sessions" | "diff";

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
  selectedSessionId,
  onSelectSession,
  onSessionCreated,
  onApprove,
}: {
  todo: Todo;
  selectedSessionId: string | null;
  onSelectSession: (session: Session) => void;
  onSessionCreated: (session: Session) => void;
  onApprove: (session: Session, approvalId: string, decision: string) => void;
}) {
  const { bootstrap, rpc, refresh, eventsBySession, toast } = useApp();
  const [tab, setTab] = useState<Tab>("overview");
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [editing, setEditing] = useState(false);
  const [diff, setDiff] = useState<SessionDiff | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [diffNonce, setDiffNonce] = useState(0);
  const [confirmMerge, setConfirmMerge] = useState(false);
  const [finishing, setFinishing] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [finishResult, setFinishResult] = useState<SessionFinishResult | null>(null);
  const composeRef = useRef<HTMLTextAreaElement | null>(null);

  const sessions = useMemo(
    () =>
      bootstrap?.sessions
        .filter((session) => session.todoId === todo.id && session.status !== "archived")
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)) ?? [],
    [bootstrap?.sessions, todo.id],
  );
  const activeSession =
    sessions.find((session) => session.id === selectedSessionId) ?? sessions[0];
  const events = activeSession ? eventsBySession[activeSession.id] ?? [] : [];
  const group = bootstrap?.groups.find((entry) => entry.id === todo.groupId);
  const assignee = bootstrap?.agents.find((entry) => entry.id === todo.assigneeAgentId);
  const workspaces =
    bootstrap?.workspaces.filter((workspace) => todo.workspaceIds.includes(workspace.id)) ?? [];
  const pending: ApprovalRequest | null =
    activeSession?.pendingApproval ??
    sessions.find((session) => session.pendingApproval)?.pendingApproval ??
    null;
  const pendingSession =
    sessions.find((session) => session.pendingApproval?.id === pending?.id) ?? activeSession;

  useEffect(() => {
    if (activeSession && !selectedSessionId) onSelectSession(activeSession);
  }, [activeSession, onSelectSession, selectedSessionId]);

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
        if (!cancelled) setDiffError(error instanceof Error ? error.message : "读取变更失败");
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

  async function startSession() {
    try {
      const session = await rpc<Session>("session.create", { todoId: todo.id });
      onSessionCreated(session);
      setTab("sessions");
      toast("会话已创建", "success");
    } catch {
      // handled by rpc
    }
  }

  async function send() {
    const value = text.trim();
    if (!value || sending) return;
    setSending(true);
    try {
      const session = activeSession;
      if (!session) {
        const created = await rpc<Session>("session.create", {
          todoId: todo.id,
          initialPrompt: value,
        });
        onSessionCreated(created);
      } else {
        await rpc("session.send", { sessionId: session.id, text: value });
      }
      setText("");
      setTab("sessions");
      await refresh();
    } catch {
      // handled by rpc
    } finally {
      setSending(false);
    }
  }

  async function interrupt() {
    if (!activeSession) return;
    try {
      await rpc("session.interrupt", { sessionId: activeSession.id });
      await refresh();
    } catch {
      // handled by rpc
    }
  }

  async function setDone(done: boolean) {
    try {
      await rpc("todo.complete", { id: todo.id, done });
      await refresh();
      toast(done ? "已标记完成" : "已重新打开", "success");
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
      toast("已归档", "success");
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

  function onComposeKey(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void send();
    }
  }

  return (
    <div className="detail-pane">
      <div className="detail-header">
        <div style={{ display: "flex", alignItems: "flex-start", gap: 10 }}>
          <h1 style={{ flex: 1 }}>{todo.title}</h1>
          <button className="ghost-button" onClick={() => setEditing(true)}>
            编辑
          </button>
        </div>
        <div className="detail-meta">
          <span className={`chip ${todo.status === "needs_me" ? "orange" : todo.status === "done" ? "green" : "blue"}`}>
            {todoStatusLabel[todo.status]}
          </span>
          <span className="chip">{priorityLabel[todo.priority]}</span>
          <span className="chip dim">{quadrantLabel[todo.quadrant]}</span>
          {group ? (
            <span className="chip dim">
              {group.emoji} {group.name}
            </span>
          ) : null}
          {assignee ? (
            <span className="chip dim">
              <Avatar name={assignee.name} color={assignee.color} /> {assignee.name}
            </span>
          ) : null}
          {todo.dueAt ? <span className="chip orange">截止 {dueLabel(todo.dueAt)}</span> : null}
          {workspaces.map((workspace) => (
            <span className="chip dim" key={workspace.id}>
              ⌥ {workspace.name}
            </span>
          ))}
          <span className="chip dim">{sourceLabel(todo.source)}</span>
        </div>
        {todo.doneWhen ? (
          <div className="done-box">
            <b>完成标准</b>
            {todo.doneWhen}
          </div>
        ) : null}
      </div>

      <div className="tabs">
        <button className={`tab${tab === "overview" ? " active" : ""}`} onClick={() => setTab("overview")}>
          概览
        </button>
        <button className={`tab${tab === "plan" ? " active" : ""}`} onClick={() => setTab("plan")}>
          计划 {todo.plan.length > 0 ? `· ${todo.plan.length}` : ""}
        </button>
        <button className={`tab${tab === "sessions" ? " active" : ""}`} onClick={() => setTab("sessions")}>
          会话 {sessions.length > 0 ? `· ${sessions.length}` : ""}
        </button>
        <button className={`tab${tab === "diff" ? " active" : ""}`} onClick={() => setTab("diff")}>
          变更 {diff?.hasChanges ? "·" : ""}
        </button>
      </div>

      <div className="detail-body">
        {pending ? (
          <div className="approval-card">
            <h3>⚠ {pending.title}</h3>
            <p>{pending.detail}</p>
            {pending.command ? <code>{pending.command}</code> : null}
            <div className="approval-actions">
              {pending.options.map((option) => (
                <button
                  key={option.id}
                  className={option.tone === "primary" ? "primary" : option.tone === "danger" ? "danger" : ""}
                  onClick={() => {
                    if (pendingSession) onApprove(pendingSession, pending.id, option.id);
                  }}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </div>
        ) : null}

        {tab === "overview" ? (
          <>
            <div className="card">
              <h3>描述</h3>
              <div style={{ whiteSpace: "pre-wrap", lineHeight: 1.65 }}>
                {todo.description || "还没有描述。点右上角「编辑」补上背景和约束。"}
              </div>
            </div>
            <div className="card">
              <h3>属性</h3>
              <div className="kv">
                <span className="k">状态</span>
                <span>{todoStatusLabel[todo.status]}</span>
                <span className="k">优先级</span>
                <span>{priorityLabel[todo.priority]}</span>
                <span className="k">象限</span>
                <span>{quadrantLabel[todo.quadrant]}</span>
                <span className="k">小组</span>
                <span>{group ? `${group.emoji} ${group.name}` : "未分配"}</span>
                <span className="k">执行 Agent</span>
                <span>{assignee ? assignee.name : "由组长决定"}</span>
                <span className="k">工作区</span>
                <span>{workspaces.length > 0 ? workspaces.map((workspace) => workspace.name).join("、") : "临时目录"}</span>
                <span className="k">来源</span>
                <span>{sourceLabel(todo.source)}</span>
                <span className="k">创建时间</span>
                <span>{new Date(todo.createdAt).toLocaleString("zh-CN")}</span>
              </div>
            </div>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <button className="primary-button" onClick={() => void startSession()}>
                {sessions.length > 0 ? "新开一个会话" : "开始处理"}
              </button>
              <button className="ghost-button" onClick={() => void setDone(todo.status !== "done")}>
                {todo.status === "done" ? "重新打开" : "标记完成"}
              </button>
              <button className="ghost-button" onClick={() => setTab("plan")}>
                查看计划
              </button>
              <button className="ghost-button danger" onClick={() => void archive()}>
                归档
              </button>
            </div>
          </>
        ) : null}

        {tab === "plan" ? (
          <>
            {todo.plan.length === 0 ? (
              <EmptyState
                icon="🧭"
                title="还没有计划"
                action={
                  <button
                    className="primary-button"
                    onClick={() => {
                      setText("先帮我拆一下计划，按步骤列出，不要直接改代码。");
                      setTab("sessions");
                      composeRef.current?.focus();
                    }}
                  >
                    让 Agent 拆计划
                  </button>
                }
              >
                开一个会话，让 Agent 先只读分析、拆出可验证的步骤。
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
                        <span>{step.status === "done" ? "完成" : step.status === "running" ? "进行中" : step.status === "blocked" ? "阻塞" : step.status === "failed" ? "失败" : "待开始"}</span>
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

        {tab === "sessions" ? (
          <>
            {sessions.length === 0 ? (
              <EmptyState
                icon="💬"
                title="还没有会话"
                action={
                  <button className="primary-button" onClick={() => void startSession()}>
                    开始会话
                  </button>
                }
              >
                会话会绑定这个 Todo 的 worktree，右侧能看到工具调用和审批。
              </EmptyState>
            ) : (
              sessions.map((session) => {
                const agent = bootstrap?.agents.find((entry) => entry.id === session.agentId);
                return (
                  <button
                    key={session.id}
                    className="plan-step"
                    style={{
                      textAlign: "left",
                      borderColor:
                        session.id === activeSession?.id ? "rgba(10,132,255,0.5)" : undefined,
                    }}
                    onClick={() => onSelectSession(session)}
                  >
                    <span className={`step-icon ${session.status === "running" ? "running" : session.status === "waiting_approval" ? "waiting" : session.status === "completed" ? "done" : ""}`}>
                      {session.status === "running" ? "●" : session.status === "waiting_approval" ? "!" : session.status === "completed" ? "✓" : "○"}
                    </span>
                    <div className="step-main">
                      <b>
                        {agent ? `${agent.name} · ` : ""}
                        {session.title || "未命名会话"}
                      </b>
                      <div className="step-sub">
                        <span>{runtimeLabel[session.runtime]}</span>
                        <span>· {session.model}</span>
                        <span>· {effortLabel[session.effort]}</span>
                        <span>· {sessionStatusLabel[session.status]}</span>
                        <span>· {session.eventCount} 条事件</span>
                      </div>
                      {session.worktreePath ? (
                        <div className="step-sub" title={session.worktreePath}>
                          {session.branch} · {session.worktreePath}
                        </div>
                      ) : null}
                    </div>
                    <span className="step-time">{clockTime(session.updatedAt)}</span>
                  </button>
                );
              })
            )}
            {activeSession ? (
              <div className="card">
                <h3>最近事件</h3>
                <div style={{ display: "flex", flexDirection: "column", gap: 5, maxHeight: 260, overflowY: "auto" }}>
                  {events.slice(-8).map((event) => (
                    <div key={event.id} style={{ color: "#b9b9be", fontSize: 11.5, whiteSpace: "pre-wrap" }}>
                      <span style={{ color: "#6f6f76", marginRight: 6 }}>{clockTime(event.createdAt)}</span>
                      {event.kind === "assistant_delta"
                        ? event.text
                        : event.text || event.title || event.kind}
                    </div>
                  ))}
                  {events.length === 0 ? <div style={{ color: "#8a8a90" }}>还没有事件。</div> : null}
                </div>
                <div style={{ display: "flex", gap: 6, marginTop: 10 }}>
                  <button className="ghost-button" onClick={() => void interrupt()}>
                    打断
                  </button>
                  <button
                    className="ghost-button"
                    disabled={!activeSession?.worktreePath}
                    onClick={() => {
                      if (activeSession?.worktreePath) {
                        void window.agenta?.openPath(activeSession.worktreePath);
                      }
                    }}
                  >
                    打开 worktree
                  </button>
                </div>
              </div>
            ) : null}
          </>
        ) : null}

        {tab === "diff" ? (
          <>
            {!activeSession ? (
              <EmptyState icon="🌿" title="还没有会话">
                先开一个会话，Agent 的改动会出现在这里。
              </EmptyState>
            ) : !activeSession.worktreePath ? (
              <EmptyState icon="📁" title="这个会话没有独立工作目录">
                临时目录或非 git 工作区不支持 diff 合并。
              </EmptyState>
            ) : diffLoading ? (
              <div className="card" style={{ color: "#9a9aa0" }}>读取变更…</div>
            ) : diffError ? (
              <div className="card" style={{ color: "var(--red)" }}>{diffError}</div>
            ) : diff ? (
              <>
                <div className="card">
                  <h3>工作区</h3>
                  <div className="kv">
                    <span className="k">分支</span>
                    <span>{diff.branch ?? "—"}</span>
                    <span className="k">基线</span>
                    <span>{diff.baseBranch ?? "—"}</span>
                    <span className="k">远端</span>
                    <span title={diff.remote ?? undefined}>
                      {diff.remote
                        ? `${diff.github ? "GitHub" : "其他远端"} · ${diff.ghAvailable ? "gh 已安装" : "gh 未安装"}`
                        : "本地仓库"}
                    </span>
                    <span className="k">状态</span>
                    <span>
                      {diff.aheadCommits > 0
                        ? `领先基线 ${diff.aheadCommits} 个提交`
                        : "与基线一致"}
                      {diff.clean ? "" : "，有未提交变更"}
                    </span>
                  </div>
                  <div className="step-sub" title={diff.path} style={{ marginTop: 8 }}>
                    {diff.path}
                  </div>
                </div>
                <div className="card">
                  <h3>变更统计</h3>
                  <pre className="diff-stat">{diff.stat.trim() || "没有变更"}</pre>
                </div>
                {diff.diff.trim() ? (
                  <div className="card">
                    <h3>Diff</h3>
                    <DiffView diff={diff.diff} />
                  </div>
                ) : null}
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  <button
                    className="primary-button"
                    disabled={!diff.hasChanges || finishing}
                    onClick={() => setConfirmMerge(true)}
                  >
                    {finishing
                      ? diff.github
                        ? "处理中…"
                        : "合并中…"
                      : diff.github
                        ? diff.ghAvailable
                          ? "创建 PR"
                          : "推送分支"
                        : `合并到 ${diff.baseBranch ?? "主分支"}`}
                  </button>
                  <button className="ghost-button" onClick={() => setDiffNonce((value) => value + 1)}>
                    刷新
                  </button>
                  <button
                    className="ghost-button"
                    disabled={diff.hasChanges || cleaning}
                    title={diff.hasChanges ? "先合并或清空改动，避免丢失工作" : "删除 worktree 和已合并的 agenta 分支"}
                    onClick={() => {
                      if (!activeSession) return;
                      setCleaning(true);
                      void rpc("session.cleanup", { sessionId: activeSession.id })
                        .then(async () => {
                          await refresh();
                          toast("已清理 worktree");
                        })
                        .finally(() => setCleaning(false));
                    }}
                  >
                    {cleaning ? "清理中…" : "清理 worktree"}
                  </button>
                </div>
              </>
            ) : null}
          </>
        ) : null}
      </div>

      <div className="compose">
        <textarea
          ref={composeRef}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={onComposeKey}
          placeholder={activeSession ? "插话或补充要求…（Enter 发送，Shift+Enter 换行）" : "说点什么，会自动开一个会话…"}
          rows={1}
        />
        <span className="send-hint">⌘↩</span>
        <button className="send-button" disabled={!text.trim() || sending} onClick={() => void send()}>
          {sending ? "发送中" : "发送"}
        </button>
      </div>

      {confirmMerge && diff ? (
        <Modal
          title={
            diff.github
              ? diff.ghAvailable
                ? "创建 GitHub PR"
                : "推送分支"
              : `合并到 ${diff.baseBranch ?? "主分支"}`
          }
          onClose={() => setConfirmMerge(false)}
          footer={
            <>
              <button className="ghost-button" onClick={() => setConfirmMerge(false)}>
                取消
              </button>
              <button className="primary-button" disabled={finishing} onClick={() => void merge()}>
                {finishing
                  ? "处理中…"
                  : diff.github
                    ? diff.ghAvailable
                      ? "确认创建"
                      : "确认推送"
                    : "确认合并"}
              </button>
            </>
          }
        >
          <div style={{ lineHeight: 1.65 }}>
            {diff.github ? (
              <>
                会把会话 worktree 里的改动提交到 <code>{diff.branch}</code>，推送到{" "}
                <code>origin</code>
                {diff.ghAvailable
                  ? "，然后用 gh 创建 PR。"
                  : "。当前没有安装 gh，推送后会给出 compare 链接，由你手动创建 PR。"}
                不会直接改动 <code>{diff.baseBranch ?? "主分支"}</code>。
              </>
            ) : (
              <>
                会把会话 worktree 里的改动提交到 <code>{diff.branch}</code>，再合并到{" "}
                <code>{diff.baseBranch}</code>。主仓库必须干净且停在基线分支。
              </>
            )}
          </div>
        </Modal>
      ) : null}

      {finishResult ? (
        <Modal
          title={
            finishResult.mode === "pr"
              ? "PR 已创建"
              : finishResult.mode === "manual"
                ? "分支已处理"
                : "合并完成"
          }
          onClose={() => setFinishResult(null)}
          footer={
            <>
              {finishResult.prUrl ? (
                <button
                  className="primary-button"
                  onClick={() => openLink(finishResult.prUrl!)}
                >
                  打开链接
                </button>
              ) : null}
              <button className="ghost-button" onClick={() => setFinishResult(null)}>
                关闭
              </button>
            </>
          }
        >
          <div style={{ lineHeight: 1.65 }}>
            <p>{finishResult.message}</p>
            {finishResult.prUrl ? (
              <div className="card">
                <div className="step-sub">PR / Compare 链接</div>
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
              <span className="k">分支</span>
              <span>{finishResult.branch ?? "—"}</span>
              <span className="k">基线</span>
              <span>{finishResult.baseBranch ?? "—"}</span>
              <span className="k">已推送</span>
              <span>{finishResult.pushed ? "是" : "否"}</span>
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
    </div>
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
  const workspaceOptions = new Map(original.workspaceIds.map((id) => [id, id]));
  for (const workspace of bootstrap?.workspaces ?? []) {
    workspaceOptions.set(workspace.id, workspace.name);
  }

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

  function toggleWorkspace(id: string) {
    setWorkspaceIds((current) =>
      current.includes(id) ? current.filter((entry) => entry !== id) : [...current, id],
    );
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
      title="编辑 Todo"
      onClose={onClose}
      footer={
        <>
          <button className="ghost-button" onClick={onClose}>
            取消
          </button>
          <button className="primary-button" disabled={saving || invalidAssignment} onClick={() => void save()}>
            {saving ? "保存中…" : "保存"}
          </button>
        </>
      }
    >
      <div>
        <div className="field-label">标题</div>
        <input className="text-input" value={title} onChange={(event) => setTitle(event.target.value)} />
      </div>
      <div>
        <div className="field-label">描述</div>
        <textarea className="textarea" value={description} onChange={(event) => setDescription(event.target.value)} />
      </div>
      <div>
        <div className="field-label">完成标准</div>
        <textarea className="textarea" value={doneWhen} onChange={(event) => setDoneWhen(event.target.value)} />
      </div>
      <div className="row-2">
        <div>
          <label className="field-label" htmlFor="edit-todo-status">状态</label>
          <ChoiceSelect
            id="edit-todo-status"
            value={status}
            options={statusOptions.map((value) => ({ value, label: todoStatusLabel[value] }))}
            onChange={setStatus}
          />
        </div>
        <div>
          <label className="field-label" htmlFor="edit-todo-priority">优先级</label>
          <ChoiceSelect
            id="edit-todo-priority"
            value={priority}
            options={priorityOptions.map((value) => ({ value, label: priorityLabel[value] }))}
            onChange={setPriority}
          />
        </div>
      </div>
      <div className="row-2">
        <div>
          <label className="field-label" htmlFor="edit-todo-due">截止时间</label>
          <input
            className="text-input"
            id="edit-todo-due"
            type="datetime-local"
            value={dueAt}
            onChange={(event) => setDueAt(event.target.value)}
          />
        </div>
        <div>
          <div className="field-label" id="edit-todo-group-label">小组</div>
          <ChoiceSelect
            aria-labelledby="edit-todo-group-label"
            value={groupId}
            options={[
              { value: "", label: "未分配" },
              ...(groupId && !group ? [{ value: groupId, label: "当前小组不可用", disabled: true }] : []),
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
        <div className="field-label" id="edit-todo-assignee-label">执行 Agent</div>
        <ChoiceSelect
          aria-labelledby="edit-todo-assignee-label"
          value={assigneeId}
          options={[
            { value: "", label: group ? "由组长决定" : "未指定" },
            ...(assigneeId && !agents.some((agent) => agent.id === assigneeId)
              ? [{ value: assigneeId, label: "当前 Agent 不可用", disabled: true }]
              : []),
            ...agents.map((agent) => ({ value: agent.id, label: `${agent.name} · ${agent.title}` })),
          ]}
          onChange={setAssigneeId}
        />
      </div>
      <div>
        <div className="field-label" id="edit-todo-workspaces">工作区（可多选）</div>
        <CheckboxChoices
          labelId="edit-todo-workspaces"
          values={workspaceIds}
          options={Array.from(workspaceOptions, ([value, label]) => ({
            value,
            label,
            disabled: Boolean(group?.allowedWorkspaceIds.length &&
              !group.allowedWorkspaceIds.includes(value) && !workspaceIds.includes(value)),
          }))}
          onToggle={toggleWorkspace}
        />
        {workspaceConflict ? (
          <div className="step-sub">当前小组的权限未覆盖全部已选工作区。</div>
        ) : workspaceIds.length === 0 ? (
          <div className="step-sub">使用默认工作目录。</div>
        ) : null}
      </div>
    </Modal>
  );
}
