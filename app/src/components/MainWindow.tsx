import { useEffect, useState } from "react";
import type { Session, Todo } from "../protocol";
import { useApp } from "../state";
import type { Layout, View } from "../types";
import { Sidebar } from "./Sidebar";
import { TodoList } from "./TodoList";
import { TodoBoard } from "./TodoBoard";
import { TodoDetail } from "./TodoDetail";
import { SessionInspector } from "./SessionInspector";
import { InboxView } from "./InboxView";
import { AgentsView } from "./AgentsView";
import { GroupsView } from "./GroupsView";
import { SettingsView } from "./SettingsView";
import { SessionsView } from "./SessionsView";
import { QuickCapture } from "./QuickCapture";
import { EmptyState } from "./ui";

function isTodoView(view: View): boolean {
  return ["needs_me", "today", "all", "domain", "workspace", "group"].includes(view.kind);
}

export function MainWindow() {
  const { bootstrap, connection, rpc, refresh, loadEvents, eventsBySession, toast } = useApp();
  const [view, setView] = useState<View>({ kind: "needs_me" });
  const [layout, setLayout] = useState<Layout>("list");
  const [search, setSearch] = useState("");
  const [selectedTodoId, setSelectedTodoId] = useState<string | null>(null);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [capturing, setCapturing] = useState(false);

  const selectedTodo = bootstrap?.todos.find((todo) => todo.id === selectedTodoId) ?? null;
  const selectedSession = selectedSessionId
    ? bootstrap?.sessions.find((session) => session.id === selectedSessionId)
    : bootstrap?.sessions
        .filter((session) => session.todoId === selectedTodo?.id && session.status !== "archived")
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  const localMachine = bootstrap?.machines.find((machine) => machine.isLocal) ?? bootstrap?.machines[0];

  useEffect(() => {
    if (!selectedSession) return;
    if (eventsBySession[selectedSession.id]) return;
    void loadEvents(selectedSession.id);
  }, [selectedSession?.id, eventsBySession, loadEvents]);

  useEffect(() => {
    const off = window.agenta?.onTodoCreated?.((todoId) => {
      setView({ kind: "all" });
      setLayout("list");
      setSelectedTodoId(todoId);
      setSelectedSessionId(null);
    });
    return () => off?.();
  }, []);

  useEffect(() => {
    if (!bootstrap) return;
    const approvals = bootstrap.sessions
      .filter((session) => session.pendingApproval)
      .map((session) => ({
        id: session.pendingApproval!.id,
        sessionId: session.id,
        title: session.pendingApproval!.title,
      }));
    window.agenta?.updateBadges?.({
      needsMe: bootstrap.todos.filter(
        (todo) => todo.status === "needs_me" || todo.status === "blocked",
      ).length,
      inbox: bootstrap.inbox.filter(
        (item) => !["archived", "converted", "replied"].includes(item.status),
      ).length,
      running: bootstrap.sessions.filter((session) =>
        ["starting", "running", "waiting_approval"].includes(session.status),
      ).length,
      approvals,
    });
  }, [bootstrap]);

  useEffect(() => {
    const off = window.agenta?.onOpenView?.((target) => {
      if (target.sessionId) {
        const session = bootstrap?.sessions.find((entry) => entry.id === target.sessionId);
        if (session) {
          setView({ kind: "all" });
          setLayout("list");
          setSelectedTodoId(session.todoId);
          setSelectedSessionId(session.id);
          return;
        }
      }
      setView({ kind: target.view });
    });
    return () => off?.();
  }, [bootstrap]);

  if (!bootstrap) return null;

  function selectTodo(todo: Todo) {
    setSelectedTodoId(todo.id);
    setSelectedSessionId(null);
  }

  function openTodo(todoId: string, sessionId: string) {
    // The caller may have just created the Todo (for example by promoting a
    // standalone session) and this closure can still hold the pre-refresh
    // bootstrap. Do not gate navigation on finding it here.
    setView({ kind: "all" });
    setLayout("list");
    setSelectedTodoId(todoId);
    setSelectedSessionId(sessionId);
  }

  async function approve(session: Session, approvalId: string, decision: string) {
    try {
      await rpc("session.approve", { sessionId: session.id, approvalId, decision });
      await refresh();
    } catch {
      // handled by rpc
    }
  }

  async function interrupt(session: Session) {
    try {
      await rpc("session.interrupt", { sessionId: session.id });
      await refresh();
    } catch {
      // handled by rpc
    }
  }

  async function archive(session: Session) {
    if (!window.confirm("归档这个会话？归档后从列表隐藏，但事件和 worktree 会保留。")) {
      return;
    }
    try {
      await rpc("session.archive", { sessionId: session.id });
      if (selectedSessionId === session.id) setSelectedSessionId(null);
      await refresh();
    } catch {
      // handled by rpc
    }
  }

  async function newSession() {
    if (!selectedTodo) return;
    try {
      const session = await rpc<Session>("session.create", { todoId: selectedTodo.id });
      setSelectedSessionId(session.id);
      await refresh();
    } catch {
      // handled by rpc
    }
  }

  function openCapture() {
    if (window.agenta?.toggleCapture) {
      window.agenta.toggleCapture();
    } else {
      setCapturing(true);
    }
  }

  function composeFocus() {
    document.querySelector<HTMLTextAreaElement>(".compose textarea")?.focus();
  }

  return (
    <div className="app">
      <div className="titlebar">
        <span className="brand">Agenta</span>
        <div className="seg">
          <button className={layout === "list" ? "active" : ""} onClick={() => setLayout("list")}>
            列表
          </button>
          <button className={layout === "quadrant" ? "active" : ""} onClick={() => setLayout("quadrant")}>
            四象限
          </button>
          <button className={layout === "board" ? "active" : ""} onClick={() => setLayout("board")}>
            看板
          </button>
        </div>
        <div className="search">
          <span>⌕</span>
          <input
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="搜索 Todo、会话、Agent…"
          />
        </div>
        <div className="machine-pill" title={connection === "online" ? "agentad 已连接" : "agentad 未连接"}>
          <span className={`dot${connection === "online" ? "" : " offline"}`} />
          {localMachine?.name ?? "本机"}
        </div>
        <button className="ghost-button" onClick={openCapture}>
          ⌥Space 快速录入
        </button>
        <button className="primary-button" onClick={openCapture}>
          ＋ 新 Todo
        </button>
      </div>

      <div className="app-main">
        <Sidebar bootstrap={bootstrap} view={view} onView={setView} />

        {view.kind === "inbox" ? <InboxView /> : null}
        {view.kind === "agents" ? <AgentsView /> : null}
        {view.kind === "groups" ? <GroupsView /> : null}
        {view.kind === "settings" ? <SettingsView /> : null}
        {view.kind === "sessions" ? <SessionsView onOpenTodo={openTodo} /> : null}

        {isTodoView(view) ? (
          <>
            {layout === "list" ? (
              <TodoList
                bootstrap={bootstrap}
                view={view}
                search={search}
                selectedTodoId={selectedTodoId}
                onSelect={selectTodo}
                onNew={() => setCapturing(true)}
              />
            ) : (
              <TodoBoard
                bootstrap={bootstrap}
                layout={layout}
                search={search}
                onSelect={selectTodo}
              />
            )}

            {selectedTodo ? (
              <>
                <TodoDetail
                  todo={selectedTodo}
                  selectedSessionId={selectedSessionId}
                  onSelectSession={(session) => setSelectedSessionId(session.id)}
                  onSessionCreated={(session) => setSelectedSessionId(session.id)}
                />
                <SessionInspector
                  bootstrap={bootstrap}
                  todo={selectedTodo}
                  session={selectedSession}
                  events={selectedSession ? eventsBySession[selectedSession.id] ?? [] : []}
                  onSelectSession={(session) => setSelectedSessionId(session.id)}
                  onApprove={approve}
                  onInterrupt={interrupt}
                  onComposeFocus={composeFocus}
                  onNewSession={() => void newSession()}
                  onArchive={archive}
                />
              </>
            ) : (
              <div className="detail-pane">
                <EmptyState icon="🗂" title="选一个 Todo">
                  左边是队列。也可以按 ⌥Space 记一条，或点右上角「新 Todo」。
                </EmptyState>
              </div>
            )}
          </>
        ) : null}
      </div>

      {capturing ? (
        <div className="modal-backdrop" onMouseDown={() => setCapturing(false)}>
          <div style={{ width: 780 }} onMouseDown={(event) => event.stopPropagation()}>
            <QuickCapture
              onClose={() => setCapturing(false)}
              onCreated={(todo) => {
                setView({ kind: "all" });
                setLayout("list");
                setSelectedTodoId(todo.id);
                setSelectedSessionId(null);
              }}
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}
