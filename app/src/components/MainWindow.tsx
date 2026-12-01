import { t } from "../lib/i18n";
import { useEffect, useMemo, useRef, useState } from "react";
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
import { AppearanceSettings } from "./InterfaceSettings";
import { SessionsView } from "./SessionsView";
import { QuickCapture } from "./QuickCapture";
import { ChoiceSelect } from "./ChoiceControls";

const settingsTabs = [
  { id: "general", label: "通用", icon: "settings" },
  { id: "appearance", label: "外观", icon: "appearance" },
  { id: "agents", label: "Agent 库", icon: "agent" },
  { id: "groups", label: "小组", icon: "team" },
  { id: "workspaces", label: "工作区", icon: "folder" },
  { id: "routing", label: "路由规则", icon: "routing" },
  { id: "sources", label: "来源", icon: "inbox" },
] as const;

const todoLayouts = [
  { value: "list", label: "列表" },
  { value: "quadrant", label: "四象限" },
  { value: "board", label: "看板" },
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
  const viewBeforeSettings = useRef<View>("needs_me");
  const [layout, setLayout] = useState<Layout>("list");
  const [selectedScope, setSelectedScope] = useState<TodoShortcut | null>(null);
  const [filters, setFilters] = useState(emptyTodoFilters);
  const [filtersOpen, setFiltersOpen] = useState(false);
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
  const workspaceScope = selectedScope?.kind === "workspace"
    ? bootstrap?.workspaces.find((workspace) => workspace.id === selectedScope.id)
    : undefined;
  const groupScope = selectedScope?.kind === "group"
    ? bootstrap?.groups.find((group) => group.id === selectedScope.id)
    : undefined;
  const scope = workspaceScope || groupScope ? selectedScope : null;
  const scopedFilters = {
    ...filters,
    workspaceId: workspaceScope?.id ?? filters.workspaceId,
    groupId: groupScope?.id ?? filters.groupId,
  };
  const activeFilterCount = Object.values(filters).filter(Boolean).length;
  const todoView = view === "all" || view === "needs_me";
  const todos = todoView ? filterTodos(view === "needs_me" ? needsMeTodos : allTodos, scopedFilters, search) : [];
  const retainedTodo = view === "needs_me" && retainedApprovalTodo?.id === selectedTodoId
    ? allTodos.find((todo) => todo.id === selectedTodoId)
    : undefined;
  const selectedTodo = todos.find((todo) => todo.id === selectedTodoId)
    ?? (retainedTodo ? filterTodos([retainedTodo], scopedFilters, search)[0] : undefined);
  const todoSessions = selectedTodo ? (bootstrap?.sessions ?? []).filter(
    (session) => session.todoId === selectedTodo.id && session.status !== "archived",
  ) : [];
  const selectedSession = selectedSessionId
    ? todoSessions.find((session) => session.id === selectedSessionId)
    : todoSessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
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
      setSelectedScope(null);
      setFilters(emptyTodoFilters);
      setFiltersOpen(false);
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
      setSelectedScope(null);
      setFilters(emptyTodoFilters);
      setFiltersOpen(false);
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

  const defaultGroup = bootstrap.groups.find((group) => group.id === workspaceScope?.defaultGroupId);
  const todoTitle = view === "needs_me" ? t("需要我") : workspaceScope?.name ?? groupScope?.name ?? t("全部 Todo");

  function navigate(next: View) {
    setRetainedApprovalTodo(null);
    setView(next);
    setSelectedScope(null);
    setFilters(emptyTodoFilters);
    setFiltersOpen(false);
    setSearch("");
    setSelectedSessionId(null);
  }

  function openScope(shortcut: TodoShortcut) {
    navigate("all");
    setSelectedScope(shortcut);
    const scopedTodos = allTodos.filter((todo) => shortcut.kind === "workspace"
      ? todo.workspaceIds.includes(shortcut.id)
      : todo.groupId === shortcut.id);
    setSelectedTodoId((current) => {
      if (scopedTodos.some((todo) => todo.id === current)) return current;
      return (scopedTodos.find((todo) => todo.status !== "done") ?? scopedTodos[0])?.id ?? null;
    });
  }

  function openSettings(tab?: typeof settingsTab) {
    if (view !== "settings") viewBeforeSettings.current = view;
    if (tab) setSettingsTab(tab);
    setView("settings");
  }

  function manageScope(kind: TodoShortcut["kind"]) {
    openSettings(kind === "workspace" ? "workspaces" : "groups");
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
    if (!todoView ||
        (workspaceScope && !todo.workspaceIds.includes(workspaceScope.id)) ||
        (groupScope && todo.groupId !== groupScope.id)) {
      setSelectedScope(null);
    }
    setFilters(emptyTodoFilters);
    setFiltersOpen(false);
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
    if (!window.confirm(t("归档这个会话？归档后从列表隐藏，但事件和 worktree 会保留。"))) {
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
      <div className="titlebar" inert={captureMode === "todo"}>
        <span className="brand">Agenta</span>
        <div className="titlebar-spacer" />
        {view !== "settings" ? (
          <>
            <button className="titlebar-capture" onClick={openCapture}>
              {t("快速录入") + " "} <kbd>⌥ Space</kbd>
            </button>
            {!todoView ? (
              <button className="primary-button" onClick={() => setCaptureMode("todo")}>{t("新建 Todo")}</button>
            ) : null}
          </>
        ) : null}
      </div>

      <div className="app-main" inert={captureMode === "todo"}>
        <Sidebar
          bootstrap={bootstrap}
          view={view}
          scope={scope}
          pins={pins}
          inboxCount={inboxCount}
          needsMeCount={needsMeTodos.length}
          connected={connection === "online"}
          onView={navigate}
          onShortcut={openScope}
          onPin={togglePin}
          onManage={manageScope}
          onOpenSettings={openSettings}
          settingsMenu={view === "settings" ? (
            <nav className="side-nav settings-nav" aria-label={t("设置分类")}>
              <button className="settings-back" onClick={() => setView(viewBeforeSettings.current)}>
                <span aria-hidden="true">←</span>
                {t("返回")}
              </button>
              <div className="settings-nav-heading">{t("设置")}</div>
              {settingsTabs.map((tab) => (
                <button
                  key={tab.id}
                  className="settings-nav-item"
                  aria-current={settingsTab === tab.id ? "page" : undefined}
                  onClick={() => setSettingsTab(tab.id)}
                >
                  <span className="side-icon" data-icon={tab.icon} aria-hidden="true" />
                  <span>{t(tab.label)}</span>
                </button>
              ))}
            </nav>
          ) : undefined}
        />

        {view === "inbox" ? <InboxView /> : null}
        {view === "settings" ? (
          settingsTab === "agents" ? <AgentsView />
            : settingsTab === "groups" ? <GroupsView />
            : settingsTab === "appearance" ? <AppearanceSettings />
            : <SettingsView key={settingsTab} section={settingsTab} />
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
              <header className="todo-list-top">
                <div className="list-header">
                  <div>
                    <h2 title={todoTitle}>{todoTitle}</h2>
                    <div className="list-context">
                      <span>{t("{0} 项", todos.length)}</span>
                      {workspaceScope ? (
                        <button className="list-context-link" onClick={() => manageScope("workspace")}>
                          {defaultGroup ? t("默认小组 · ") + defaultGroup.name : t("设置默认小组")}
                        </button>
                      ) : null}
                    </div>
                  </div>
                  <button className="primary-button" onClick={() => setCaptureMode("todo")}>{t("＋ 新建 Todo")}</button>
                </div>
                <div className="todo-toolbar">
                  <div className="search">
                    <span aria-hidden="true">⌕</span>
                    <input
                      value={search}
                      onChange={(event) => {
                        setRetainedApprovalTodo(null);
                        setSearch(event.target.value);
                      }}
                      placeholder={t("搜索 Todo")}
                      aria-label={t("搜索 Todo")}
                    />
                  </div>
                  <button
                    className="ghost-button todo-filter-toggle"
                    aria-expanded={filtersOpen}
                    aria-controls={filtersOpen ? "todo-filters" : undefined}
                    onClick={() => setFiltersOpen((open) => !open)}
                  >
                    {t("筛选")}{activeFilterCount > 0 ? " · " + activeFilterCount : ""}
                  </button>
                  <ChoiceSelect
                    className="layout-choice"
                    aria-label={t("Todo 视图")}
                    value={layout}
                    options={todoLayouts.map((option) => ({ ...option, label: t(option.label) }))}
                    onChange={setLayout}
                  />
                </div>
                {filtersOpen ? (
                  <TodoFilters
                    bootstrap={bootstrap}
                    filters={filters}
                    scope={scope}
                    activeCount={activeFilterCount}
                    onChange={(next) => {
                      setRetainedApprovalTodo(null);
                      setFilters(next);
                    }}
                  />
                ) : null}
              </header>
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
                {todoSessions.length > 0 ? (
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
                ) : null}
              </>
            ) : (
              <div className="detail-pane">
                <div className="empty-state todo-detail-placeholder">
                  <span className="side-icon" data-icon="tasks" aria-hidden="true" />
                  <h3>{t("选择一条 Todo")}</h3>
                </div>
              </div>
            )}
          </>
        ) : null}
      </div>

      {captureMode ? (
        <div className="modal-backdrop" onMouseDown={() => setCaptureMode(null)}>
          <div
            className={captureMode === "todo" ? "capture-dialog todo-create-dialog" : "capture-dialog"}
            role={captureMode === "todo" ? "dialog" : undefined}
            aria-modal={captureMode === "todo" ? true : undefined}
            aria-labelledby={captureMode === "todo" ? "todo-create-title" : undefined}
            onKeyDown={(event) => {
              if (captureMode === "todo" && event.key === "Escape" && !event.defaultPrevented && !event.nativeEvent.isComposing) {
                setCaptureMode(null);
              }
            }}
            onMouseDown={(event) => event.stopPropagation()}
          >
            <QuickCapture
              mode={captureMode}
              workspaceId={captureMode === "todo" && todoView ? scopedFilters.workspaceId : undefined}
              groupId={captureMode === "todo" && todoView && !workspaceScope ? scopedFilters.groupId || undefined : undefined}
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
