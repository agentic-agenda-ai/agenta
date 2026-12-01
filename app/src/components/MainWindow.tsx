import { useEffect, useMemo, useState } from "react";
import type { Session, Todo } from "../protocol";
import { useApp } from "../state";
import type { Layout, TodoShortcut, View } from "../types";
import { emptyTodoFilters, filterTodos, pendingApprovalsByTodo } from "../lib/todos";
import { Sidebar } from "./Sidebar";
import { TodoFilters } from "./TodoFilters";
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
import { ChoiceSelect } from "./ChoiceControls";
import { EmptyState } from "./ui";

const settingsTabs = [
  { id: "general", label: "通用" },
  { id: "agents", label: "Agent 库" },
  { id: "groups", label: "小组" },
  { id: "workspaces", label: "工作区" },
  { id: "routing", label: "路由规则" },
  { id: "sources", label: "来源" },
] as const;

const pinStorageKey = "agenta.todo-shortcuts";

function readPins(): TodoShortcut[] {
  try {
    const data: unknown = JSON.parse(localStorage.getItem(pinStorageKey) ?? "[]");
    return Array.isArray(data) ? data.filter((entry): entry is TodoShortcut =>
      entry && (entry.kind === "workspace" || entry.kind === "group") && typeof entry.id === "string"
    ) : [];
  } catch {
    return [];
  }
}

export function MainWindow() {
  const { bootstrap, connection, rpc, refresh, loadEvents, eventsBySession, toast } = useApp();
  const [view, setView] = useState<View>("needs_me");
  const [layout, setLayout] = useState<Layout>("list");
  const [filters, setFilters] = useState(emptyTodoFilters);
  const [pins, setPins] = useState(readPins);
  const [search, setSearch] = useState("");
  const [selectedTodoId, setSelectedTodoId] = useState<string | null>(null);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [retainedApprovalTodo, setRetainedApprovalTodo] = useState<{ id: string } | null>(null);
  const [sessionMode, setSessionMode] = useState<"standalone" | "running">("standalone");
  const [settingsTab, setSettingsTab] = useState<(typeof settingsTabs)[number]["id"]>("general");
  const [captureMode, setCaptureMode] = useState<"todo" | "capture" | null>(null);

  const { allTodos, needsMeTodos, pendingByTodo, inboxCount } = useMemo(() => {
    const pendingByTodo = pendingApprovalsByTodo(bootstrap?.sessions ?? []);
    const allTodos = (bootstrap?.todos ?? []).filter((todo) => todo.status !== "archived");
    const needsMeTodos = allTodos.filter((todo) =>
      todo.status === "needs_me" || todo.status === "blocked" || pendingByTodo.has(todo.id)
    );
    const inboxCount = (bootstrap?.inbox ?? []).filter(
      (item) => !["archived", "converted", "replied"].includes(item.status),
    ).length;
    return { allTodos, needsMeTodos, pendingByTodo, inboxCount };
  }, [bootstrap]);
  const todoView = view === "all" || view === "needs_me";
  const todos = todoView ? filterTodos(view === "needs_me" ? needsMeTodos : allTodos, filters, search) : [];
  const retainedTodo = view === "needs_me" && retainedApprovalTodo?.id === selectedTodoId
    ? allTodos.find((todo) => todo.id === selectedTodoId)
    : undefined;
  const selectedTodo = todos.find((todo) => todo.id === selectedTodoId)
    ?? (retainedTodo ? filterTodos([retainedTodo], filters, search)[0] : undefined);
  const todoSessions = selectedTodo ? (bootstrap?.sessions ?? []).filter(
    (session) => session.todoId === selectedTodo.id && session.status !== "archived",
  ) : [];
  const selectedSession = selectedSessionId
    ? todoSessions.find((session) => session.id === selectedSessionId)
    : todoSessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  const localMachine = bootstrap?.machines.find((machine) => machine.isLocal) ?? bootstrap?.machines[0];

  useEffect(() => {
    try {
      localStorage.setItem(pinStorageKey, JSON.stringify(pins));
    } catch {
      // Pins can still be used in this window when local storage is unavailable.
    }
  }, [pins]);

  useEffect(() => {
    if (selectedSession && !eventsBySession[selectedSession.id]) {
      void loadEvents(selectedSession.id).catch(() => {});
    }
  }, [selectedSession?.id, eventsBySession, loadEvents]);

  useEffect(() => {
    const off = window.agenta?.onTodoCreated?.((todoId) => {
      setRetainedApprovalTodo(null);
      setView("all");
      setLayout("list");
      setFilters(emptyTodoFilters);
      setSearch("");
      setSelectedTodoId(todoId);
      setSelectedSessionId(null);
    });
    return () => off?.();
  }, []);

  useEffect(() => {
    if (!bootstrap) return;
    const approvals = bootstrap.sessions
      .filter((session) => session.status !== "archived" && session.pendingApproval)
      .map((session) => ({
        id: session.pendingApproval!.id,
        sessionId: session.id,
        title: session.pendingApproval!.title,
      }));
    window.agenta?.updateBadges?.({
      needsMe: needsMeTodos.length,
      inbox: inboxCount,
      running: bootstrap.sessions.filter((session) =>
        ["starting", "running", "waiting_approval"].includes(session.status),
      ).length,
      approvals,
    });
  }, [bootstrap, inboxCount, needsMeTodos.length]);

  useEffect(() => {
    const off = window.agenta?.onOpenView?.((target) => {
      const session = target.sessionId
        ? bootstrap?.sessions.find((entry) => entry.id === target.sessionId)
        : undefined;
      setRetainedApprovalTodo(null);
      setFilters(emptyTodoFilters);
      setSearch("");
      if (session?.todoId) {
        setView("all");
        setLayout("list");
        setSelectedTodoId(session.todoId);
        setSelectedSessionId(session.id);
      } else if (target.view === "sessions" || session) {
        setSessionMode(target.sessionMode ?? "standalone");
        setSelectedSessionId(target.sessionId ?? null);
        setView("sessions");
      } else {
        setView(target.view);
      }
    });
    return () => off?.();
  }, [bootstrap]);

  if (!bootstrap) return null;

  const contextWorkspace = bootstrap.workspaces.find((entry) => entry.id === filters.workspaceId);
  const contextGroup = bootstrap.groups.find((entry) => entry.id === filters.groupId);
  const todoTitle = view === "needs_me" ? "需要我"
    : [contextWorkspace?.name, contextGroup?.name].filter(Boolean).join(" · ") || "全部 Todo";

  function navigate(next: View) {
    setRetainedApprovalTodo(null);
    setView(next);
    setFilters(emptyTodoFilters);
    setSearch("");
    setSelectedSessionId(null);
  }

  function openShortcut(shortcut: TodoShortcut) {
    navigate("all");
    setFilters({
      ...emptyTodoFilters,
      [shortcut.kind === "workspace" ? "workspaceId" : "groupId"]: shortcut.id,
    });
  }

  function togglePin(shortcut: TodoShortcut) {
    setPins((current) => {
      const matches = (pin: TodoShortcut) => pin.kind === shortcut.kind && pin.id === shortcut.id;
      return current.some(matches) ? current.filter((pin) => !matches(pin)) : [...current, shortcut];
    });
  }

  function selectTodo(todo: Todo) {
    setRetainedApprovalTodo(null);
    setSelectedTodoId(todo.id);
    setSelectedSessionId(null);
  }

  function openTodo(todoId: string, sessionId: string) {
    // The caller may have just created the Todo (for example by promoting a
    // standalone session) and this closure can still hold the pre-refresh
    // bootstrap. Do not gate navigation on finding it here.
    navigate("all");
    setLayout("list");
    setSelectedTodoId(todoId);
    setSelectedSessionId(sessionId);
  }

  function openCreatedTodo(todo: Todo) {
    setView("all");
    setLayout("list");
    setSearch("");
    setFilters((current) => ({
      ...emptyTodoFilters,
      workspaceId: todo.workspaceIds.includes(current.workspaceId) ? current.workspaceId : "",
      groupId: todo.groupId === current.groupId ? current.groupId : "",
    }));
    selectTodo(todo);
  }

  function openStandaloneSessions(sessionId?: string) {
    navigate("sessions");
    setSessionMode("standalone");
    setSelectedSessionId(sessionId ?? null);
  }

  async function approve(session: Session, approvalId: string, decision: string) {
    // The updated session can arrive before the approval RPC returns.
    const retention = view === "needs_me" && selectedTodo?.id === session.todoId && !retainedApprovalTodo
      ? { id: selectedTodo.id }
      : null;
    if (retention) setRetainedApprovalTodo(retention);
    try {
      await rpc("session.approve", { sessionId: session.id, approvalId, decision });
    } catch {
      setRetainedApprovalTodo((current) => current === retention ? null : current);
      return;
    }
    await refresh().catch(() => {});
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
      setCaptureMode("capture");
    }
  }

  function composeFocus() {
    document.querySelector<HTMLTextAreaElement>(".compose textarea")?.focus();
  }

  return (
    <div className="app">
      <div className="titlebar">
        <span className="brand">Agenta</span>
        {todoView ? (
          <ChoiceSelect
            className="layout-choice"
            aria-label="Todo 视图"
            value={layout}
            options={[
              { value: "list", label: "列表" },
              { value: "quadrant", label: "四象限" },
              { value: "board", label: "看板" },
            ]}
            onChange={setLayout}
          />
        ) : null}
        {todoView ? <div className="search">
          <span>⌕</span>
          <input
            value={search}
            onChange={(event) => {
              setRetainedApprovalTodo(null);
              setSearch(event.target.value);
            }}
            placeholder="搜索 Todo…"
            aria-label="搜索 Todo"
          />
        </div> : <div className="titlebar-spacer" />}
        <div className="machine-pill" title={connection === "online" ? "agentad 已连接" : "agentad 未连接"}>
          <span className={`dot${connection === "online" ? "" : " offline"}`} />
          {localMachine?.name ?? "本机"}
        </div>
        <button className="ghost-button" onClick={openCapture}>
          ⌥Space 快速录入
        </button>
        <button className="primary-button" onClick={() => setCaptureMode("todo")}>
          ＋ 新 Todo
        </button>
      </div>

      <div className="app-main">
        <Sidebar
          bootstrap={bootstrap}
          view={view}
          filters={filters}
          pins={pins}
          inboxCount={inboxCount}
          needsMeCount={needsMeTodos.length}
          allCount={allTodos.length}
          onView={navigate}
          onShortcut={openShortcut}
        />

        {view === "inbox" ? <InboxView /> : null}
        {view === "settings" ? (
          <div className="settings-shell">
            <nav className="settings-tabs" aria-label="设置">
              {settingsTabs.map((tab) => (
                <button
                  key={tab.id}
                  className={`ghost-button${settingsTab === tab.id ? " active" : ""}`}
                  aria-pressed={settingsTab === tab.id}
                  onClick={() => setSettingsTab(tab.id)}
                >
                  {tab.label}
                </button>
              ))}
            </nav>
            {settingsTab === "agents" ? <AgentsView />
              : settingsTab === "groups" ? <GroupsView />
              : <SettingsView key={settingsTab} section={settingsTab} />}
          </div>
        ) : null}
        {view === "sessions" ? (
          <SessionsView
            mode={sessionMode}
            selectedSessionId={selectedSessionId}
            onSelectSession={setSelectedSessionId}
            onOpenTodo={openTodo}
          />
        ) : null}

        {todoView ? (
          <>
            <section className={`list-pane${layout === "board" ? " board-pane" : ""}`}>
              <div className="list-header">
                <h2>{todoTitle}</h2>
                <span>{todos.length} 项</span>
              </div>
              <TodoFilters
                bootstrap={bootstrap}
                filters={filters}
                pins={pins}
                onChange={(next) => {
                  setRetainedApprovalTodo(null);
                  setFilters(next);
                }}
                onPin={togglePin}
              />
              {layout === "list" ? (
                <TodoList
                  bootstrap={bootstrap}
                  todos={todos}
                  pendingByTodo={pendingByTodo}
                  needsMeView={view === "needs_me"}
                  selectedTodoId={selectedTodoId}
                  onSelect={selectTodo}
                />
              ) : (
                <TodoBoard todos={todos} layout={layout} onSelect={selectTodo} />
              )}
            </section>

            {selectedTodo ? (
              <>
                <TodoDetail
                  key={selectedTodo.id}
                  todo={selectedTodo}
                  selectedSessionId={selectedSessionId}
                  onSelectSession={(session) => setSelectedSessionId(session.id)}
                  onSessionCreated={(session) => setSelectedSessionId(session.id)}
                  onApprove={approve}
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

      {captureMode ? (
        <div className="modal-backdrop" onMouseDown={() => setCaptureMode(null)}>
          <div className="capture-dialog" onMouseDown={(event) => event.stopPropagation()}>
            <QuickCapture
              mode={captureMode}
              workspaceId={captureMode === "todo" ? contextWorkspace?.id : undefined}
              groupId={captureMode === "todo" ? contextGroup?.id : undefined}
              onClose={() => setCaptureMode(null)}
              onCreated={openCreatedTodo}
              onOpenSessions={openStandaloneSessions}
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}
