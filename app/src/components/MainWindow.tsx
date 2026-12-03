import { t } from "../lib/i18n";
import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import type { PendingAction, ResolveActionParams, Session, Todo, Workspace } from "../protocol";
import { useApp } from "../state";
import type { Layout, TodoShortcut, View } from "../types";
import { relativeTime, sessionStatusLabel } from "../lib/format";
import { inboxSection } from "../lib/inbox";
import { useDesktopNotifications } from "../lib/notifications";
import { emptyTodoFilters, filterTodos, matchesWorkspace, pendingApprovalsByTodo, temporaryWorkspaceId } from "../lib/todos";
import { todoAttention, todoNextSteps } from "../lib/todoLifecycle";
import { Sidebar } from "./Sidebar";
import { TodoFilters } from "./TodoFilters";
import { TodoList } from "./TodoList";
import { TodoBoard } from "./TodoBoard";
import { TodoDetail } from "./TodoDetail";
import { InboxView } from "./InboxView";
import { AgentsView } from "./AgentsView";
import { GroupsView } from "./GroupsView";
import { SettingsView } from "./SettingsView";
import { RoutinesView } from "./RoutinesView";
import { AppearanceSettings } from "./InterfaceSettings";
import StandaloneChat from "./StandaloneChat";
import { QuickCapture } from "./QuickCapture";
import { TodoLayoutSwitch } from "./TodoLayoutSwitch";
import { WorkspacesView } from "./WorkspacesView";
import { ComposeIcon, EmptyState, ResizableDialog } from "./ui";
import { ConversationSearch, type MessageTarget } from "./ConversationSearch";

const settingsTabs = [
  { id: "general", label: "通用", icon: "settings" },
  { id: "appearance", label: "外观", icon: "appearance" },
  { id: "agents", label: "Agent 库", icon: "agent" },
  { id: "groups", label: "小组", icon: "team" },
  { id: "workspaces", label: "工作区", icon: "folder" },
  { id: "routines", label: "定时任务", icon: "schedule" },
  { id: "routing", label: "路由规则", icon: "routing" },
  { id: "sources", label: "来源", icon: "inbox" },
] as const;

const pinStorageKey = "agenta.todo-shortcuts";

type WorkspaceTab = "todo" | "sessions";
type ConversationSelection = { draft: number } | {
  sessionId: string;
  scopeId?: string;
  standalone: boolean;
  started?: Session;
} | null;

function isRunning(session: Session): boolean {
  return ["starting", "running", "waiting_approval"].includes(session.status);
}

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

function ConversationList({
  sessions, selectedSessionId, workspaces, onSelect, heading, emptyTitle,
}: {
  sessions: Session[];
  selectedSessionId?: string;
  workspaces?: Workspace[];
  onSelect: (session: Session) => void;
  heading?: string;
  emptyTitle?: string;
}) {
  if (sessions.length === 0) {
    return emptyTitle ? <EmptyState icon="💬" title={emptyTitle} /> : null;
  }

  return (
    <div className="todo-rows">
      {heading ? <div className="list-group-title">{heading}</div> : null}
      {sessions.map((session) => {
        const title = session.title.trim() || t("未命名会话");
        const selected = session.id === selectedSessionId;
        const workspace = workspaces && (session.workspaceId
          ? workspaces.find((entry) => entry.id === session.workspaceId)?.name
          : t("临时工作区"));
        return (
          <button
            type="button"
            className={`todo-row${selected ? " selected" : ""}`}
            key={session.id}
            aria-current={selected || undefined}
            onClick={() => onSelect(session)}
          >
            <span className="todo-title" title={title}>{title}</span>
            <span className="todo-meta">
              <span className={`chip ${session.pendingApproval ? "orange" : "dim"}`}>
                {t(sessionStatusLabel[session.status])}
              </span>
              {session.todoId ? <span className="chip dim">Todo</span> : null}
              {workspace ? <span>{workspace}</span> : null}
              <span>{relativeTime(session.updatedAt)}</span>
            </span>
            {session.pendingApproval ? (
              <span className="need-line">{t("● 待批准：")}{session.pendingApproval.title}</span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

export function MainWindow() {
  const { bootstrap, connection, rpc, refresh, toast } = useApp();
  const [view, setView] = useState<View>("needs_me");
  const viewBeforeSettings = useRef<View>("needs_me");
  const [layout, setLayout] = useState<Layout>("list");
  const [selectedScope, setSelectedScope] = useState<TodoShortcut | null>(null);
  const [filters, setFilters] = useState(emptyTodoFilters);
  const [pins, setPins] = useState(readPins);
  const [search, setSearch] = useState("");
  const [selectedTodoId, setSelectedTodoId] = useState<string | null>(null);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [selectedLinkedSessionId, setSelectedLinkedSessionId] = useState<string | null>(null);
  const [selectedApprovalId, setSelectedApprovalId] = useState<string | null>(null);
  const [conversationSelection, setConversationSelection] = useState<ConversationSelection>(null);
  const draftRequest = useRef(0);
  const [conversationRequest, setConversationRequest] = useState(0);
  const [retainedApprovalTodo, setRetainedApprovalTodo] = useState<{ id: string } | null>(null);
  const [workspaceTab, setWorkspaceTab] = useState<WorkspaceTab>("todo");
  const [sessionMode, setSessionMode] = useState<"standalone" | "running">("standalone");
  const [settingsTab, setSettingsTab] = useState<(typeof settingsTabs)[number]["id"]>("general");
  const [captureMode, setCaptureMode] = useState<"todo" | "capture" | null>(null);
  const [conversationSearch, setConversationSearch] = useState(false);
  const [messageTarget, setMessageTarget] = useState<MessageTarget & { request: number }>();

  const { allTodos, needsMeTodos, nextSteps, activeSessions, standaloneApprovals, inboxCount } = useMemo(() => {
    const activeSessions = (bootstrap?.sessions ?? [])
      .filter((session) => session.status !== "archived")
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const pendingByTodo = pendingApprovalsByTodo(activeSessions);
    const standaloneApprovals = activeSessions.filter((session) => !session.todoId && session.pendingApproval);
    const allTodos = (bootstrap?.todos ?? []).filter((todo) => todo.status !== "archived");
    const nextSteps = todoNextSteps(allTodos, activeSessions, pendingByTodo,
      bootstrap?.pendingActions ?? [], bootstrap?.routines ?? []);
    const needsMeTodos = allTodos.filter((todo) => todoAttention(nextSteps.get(todo.id)));
    const inboxCount = (bootstrap?.inbox ?? []).filter((item) => inboxSection(item) === "pending").length;
    return { allTodos, needsMeTodos, nextSteps, activeSessions, standaloneApprovals, inboxCount };
  }, [bootstrap]);
  const workspaceShortcutId = selectedScope?.kind === "workspace" ? selectedScope.id : undefined;
  const workspaceScope = bootstrap?.workspaces.find((workspace) => workspace.id === workspaceShortcutId);
  const workspaceScopeId = workspaceShortcutId === temporaryWorkspaceId ? temporaryWorkspaceId : workspaceScope?.id;
  const groupScope = selectedScope?.kind === "group"
    ? bootstrap?.groups.find((group) => group.id === selectedScope.id)
    : undefined;
  const scope = workspaceScopeId || groupScope ? selectedScope : null;
  const scopedFilters = {
    ...filters,
    workspaceId: workspaceScopeId ?? filters.workspaceId,
    groupId: groupScope?.id ?? filters.groupId,
  };
  const workspaceView = view === "all" && !!workspaceScopeId;
  const conversationView = view === "sessions" || (workspaceView && workspaceTab === "sessions");
  const todoScopeView = view === "all" || view === "needs_me";
  const todoView = todoScopeView && !conversationView;
  const todos = todoView ? filterTodos(view === "needs_me" ? needsMeTodos : allTodos, scopedFilters, search) : [];
  const selectedApproval = view === "needs_me"
    ? activeSessions.find((session) => session.id === selectedApprovalId)
    : undefined;
  const needsMeCount = needsMeTodos.length + standaloneApprovals.length;
  const retainedTodo = view === "needs_me" && retainedApprovalTodo?.id === selectedTodoId
    ? allTodos.find((todo) => todo.id === selectedTodoId)
    : undefined;
  const selectedTodo = todos.find((todo) => todo.id === selectedTodoId) ?? retainedTodo;
  useEffect(() => {
    try {
      localStorage.setItem(pinStorageKey, JSON.stringify(pins));
    } catch {
      // Pins can still be used in this window when local storage is unavailable.
    }
  }, [pins]);

  const approvals = useMemo(
    () =>
      activeSessions
        .filter((session) => session.pendingApproval)
        .map((session) => ({
          id: session.pendingApproval!.id,
          sessionId: session.id,
          title: session.pendingApproval!.title,
        })),
    [activeSessions],
  );

  useEffect(() => {
    if (!bootstrap) return;
    window.agenta?.updateBadges?.({
      needsMe: needsMeCount,
      inbox: inboxCount,
      running: activeSessions.filter(isRunning).length,
      approvals,
    });
  }, [activeSessions, approvals, bootstrap, inboxCount, needsMeCount]);

  useDesktopNotifications(approvals, rpc);

  const handleTodoCreated = useEffectEvent((todoId: string) => {
    navigate("all");
    focusTodo(todoId, null);
  });
  const handleOpenView = useEffectEvent((target: AgentaOpenTarget) => {
    if (target.sessionId) {
      if (target.seq) {
        showMessage({ sessionId: target.sessionId, seq: target.seq });
        return;
      }
      const session = activeSessions.find((entry) => entry.id === target.sessionId);
      if (session?.todoId) {
        navigate("all");
        focusTodo(session.todoId, session.id);
      } else if (session && target.view === "needs_me") {
        navigate("needs_me");
        setSelectedApprovalId(session.id);
      } else {
        openStandaloneSessions(target.sessionId, target.sessionMode);
      }
    } else if (target.view === "sessions") {
      openStandaloneSessions(undefined, target.sessionMode);
    } else {
      navigate(target.view);
    }
  });
  const handleMessage = useEffectEvent((target: MessageTarget) => showMessage(target));
  useEffect(() => {
    const off = window.agenta?.onTodoCreated?.((todoId) => handleTodoCreated(todoId));
    return () => off?.();
  }, []);
  useEffect(() => {
    const off = window.agenta?.onOpenView?.((target) => handleOpenView(target));
    return () => off?.();
  }, []);
  useEffect(() => {
    const onMessage = (event: Event) => handleMessage((event as CustomEvent<MessageTarget>).detail);
    const onOpenSearch = () => setConversationSearch(true);
    const onSearch = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k" && !event.isComposing) {
        event.preventDefault();
        setConversationSearch(true);
      }
    };
    window.addEventListener("agenta:open-message", onMessage);
    window.addEventListener("agenta:open-search", onOpenSearch);
    window.addEventListener("keydown", onSearch);
    return () => {
      window.removeEventListener("agenta:open-message", onMessage);
      window.removeEventListener("agenta:open-search", onOpenSearch);
      window.removeEventListener("keydown", onSearch);
    };
  }, []);

  if (!bootstrap) return null;

  const defaultGroup = bootstrap.groups.find((group) => group.id === workspaceScope?.defaultGroupId);
  const scopeTitle = workspaceScopeId === temporaryWorkspaceId
    ? t("临时工作区")
    : workspaceScope?.name ?? groupScope?.name;
  const todoTitle = view === "needs_me" ? t("需要我") : scopeTitle ?? t("全部 Todo");
  const runningView = view === "sessions" && sessionMode === "running";
  const conversationTitle = workspaceView ? scopeTitle ?? t("对话")
    : runningView ? t("运行中的会话") : t("最近对话");
  const pendingStandalone = view === "needs_me" ? standaloneApprovals : [];
  const draft = conversationSelection && "draft" in conversationSelection ? conversationSelection : null;
  const sessionSelection = conversationSelection && "sessionId" in conversationSelection ? conversationSelection : null;
  const started = sessionSelection?.started;
  const availableSessions = started && !bootstrap.sessions.some((session) => session.id === started.id)
    ? [started, ...activeSessions] : activeSessions;
  const workspaceId = workspaceView ? workspaceScope?.id : undefined;
  const scopedConversations = conversationView ? availableSessions.filter((session) =>
    (!workspaceView || session.workspaceId === (workspaceId ?? null)) &&
    (!session.todoId || allTodos.some((todo) => todo.id === session.todoId))
  ) : [];
  const conversationRows = runningView ? scopedConversations.filter(isRunning) : scopedConversations;
  // Refreshes can move the selected session out of the list before a promotion
  // callback runs. Keep its detail open in the scope where it was selected.
  const selectedConversation = conversationView && sessionSelection
    ? (sessionSelection.scopeId === workspaceScopeId ? availableSessions : scopedConversations)
      .find((session) => session.id === sessionSelection.sessionId)
    : undefined;
  const linkedTodo = !sessionSelection?.standalone && selectedConversation?.todoId
    ? allTodos.find((todo) => todo.id === selectedConversation.todoId) : undefined;
  const selectedLinkedRow = linkedTodo && conversationRows.find((session) =>
    session.id === selectedLinkedSessionId && session.todoId === linkedTodo.id);
  const detailTodo = conversationView ? linkedTodo : selectedApproval ? undefined : selectedTodo;
  const standaloneSession = selectedApproval ?? (sessionSelection?.standalone || !selectedConversation?.todoId
    ? selectedConversation : undefined);
  const visibleDraft = conversationView && draft;
  const detailKey = standaloneSession?.id ?? (visibleDraft ? `draft-${visibleDraft.draft}` : undefined);

  function navigate(next: View) {
    setRetainedApprovalTodo(null);
    setSelectedApprovalId(null);
    setView(next);
    setSelectedScope(null);
    setWorkspaceTab("todo");
    setFilters(emptyTodoFilters);
    setSearch("");
    setMessageTarget(undefined);
    setSelectedSessionId(null);
    setConversationSelection((current) => current && "draft" in current ? null : current);
    if (next === "sessions") setSessionMode("standalone");
  }

  function openScope(shortcut: TodoShortcut) {
    if (view === "all" && scope?.kind === shortcut.kind && scope.id === shortcut.id) return;
    navigate("all");
    setSelectedScope(shortcut);
    const scopedTodos = allTodos.filter((todo) => shortcut.kind === "workspace"
      ? matchesWorkspace(todo, shortcut.id)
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
    setSelectedApprovalId(null);
    if (selectedTodoId === todo.id) {
      setConversationRequest((current) => current + 1);
    } else {
      setSelectedTodoId(todo.id);
      setSelectedSessionId(null);
    }
  }

  function focusTodo(todoId: string, sessionId: string | null) {
    setLayout("list");
    setSelectedTodoId(todoId);
    setSelectedSessionId(sessionId);
    setConversationRequest((current) => current + 1);
  }

  function openTodoFromConversation(todo: Todo, sessionId: string) {
    const nextScope = workspaceScopeId && matchesWorkspace(todo, workspaceScopeId) ? scope : null;
    navigate("all");
    setSelectedScope(nextScope);
    setConversationSelection({ sessionId, scopeId: nextScope?.id, standalone: false });
    setSelectedLinkedSessionId(sessionId);
    focusTodo(todo.id, sessionId);
  }

  function openCreatedTodo(todo: Todo) {
    setView("all");
    setWorkspaceTab("todo");
    setLayout("list");
    setSearch("");
    if (!todoScopeView ||
        (workspaceScopeId && !matchesWorkspace(todo, workspaceScopeId)) ||
        (groupScope && todo.groupId !== groupScope.id)) {
      setSelectedScope(null);
    }
    setFilters(emptyTodoFilters);
    selectTodo(todo);
  }

  function openStandaloneSessions(sessionId?: string, mode: typeof sessionMode = "standalone") {
    navigate("sessions");
    setSessionMode(mode);
    setConversationSelection(sessionId ? { sessionId, standalone: true } : null);
    setSelectedLinkedSessionId(sessionId ?? null);
    setConversationRequest((current) => current + 1);
  }

  function showMessage(target: MessageTarget) {
    const session = activeSessions.find((entry) => entry.id === target.sessionId);
    if (!session) {
      toast(t("找不到这段对话，可能已归档"), "warning");
      return;
    }
    if (session.todoId && allTodos.some((todo) => todo.id === session.todoId)) {
      navigate("all");
      focusTodo(session.todoId, session.id);
    } else {
      openStandaloneSessions(session.id);
    }
    setMessageTarget((current) => ({ ...target, request: (current?.request ?? 0) + 1 }));
  }

  function openForkedConversation(session: Session) {
    openStandaloneSessions(session.id);
    setConversationSelection({ sessionId: session.id, standalone: true, started: session });
  }

  function openNewConversation(inWorkspace: boolean) {
    if (inWorkspace) setWorkspaceTab("sessions");
    else navigate("sessions");
    draftRequest.current += 1;
    setConversationSelection({ draft: draftRequest.current });
  }

  function selectConversation(session: Session) {
    setMessageTarget(undefined);
    setConversationSelection({ sessionId: session.id, scopeId: workspaceScopeId, standalone: !session.todoId });
    setSelectedLinkedSessionId(session.id);
    setConversationRequest((current) => current + 1);
  }

  function onConversationStarted(session: Session) {
    if (!draft) return;
    const scopeId = workspaceView ? session.workspaceId ?? temporaryWorkspaceId : undefined;
    if (scopeId && scopeId !== workspaceScopeId) {
      setSelectedScope({ kind: "workspace", id: scopeId });
    }
    setConversationSelection((current) => current === draft ? {
      sessionId: session.id, scopeId, standalone: true, started: session,
    } : current);
  }

  function openSessionProject(workspace: Workspace, sessionId: string) {
    navigate("all");
    setSelectedScope({ kind: "workspace", id: workspace.id });
    setWorkspaceTab("sessions");
    const session = activeSessions.find((entry) => entry.id === sessionId);
    setConversationSelection({ sessionId, scopeId: workspace.id, standalone: !session?.todoId });
    setSelectedLinkedSessionId(sessionId);
    setConversationRequest((current) => current + 1);
  }

  function retainTodoForDecision(todoId: string | null) {
    // A decision can remove the selected Todo from Needs Me before its RPC returns.
    const retention = view === "needs_me" && selectedTodo && selectedTodo.id === todoId && !retainedApprovalTodo
      ? { id: selectedTodo.id }
      : null;
    if (retention) setRetainedApprovalTodo(retention);
    return () => setRetainedApprovalTodo((current) => current === retention ? null : current);
  }

  async function approve(session: Session, approvalId: string, decision: string) {
    const revertSelection = retainTodoForDecision(session.todoId);
    try {
      await rpc("session.approve", { sessionId: session.id, approvalId, decision });
    } catch {
      revertSelection();
      return;
    }
    await refresh().catch(() => {});
  }

  async function resolveAction(action: PendingAction, params: ResolveActionParams) {
    const revertSelection = retainTodoForDecision(action.todoId);
    try {
      return await rpc<PendingAction>("approval.resolve", params);
    } catch (error) {
      revertSelection();
      throw error;
    }
  }

  function openCapture() {
    if (window.agenta?.toggleCapture) {
      window.agenta.toggleCapture();
    } else {
      setCaptureMode("capture");
    }
  }

  const todoRows = layout === "list" || view === "needs_me" ? (
    <TodoList
      bootstrap={bootstrap}
      todos={todos}
      nextSteps={nextSteps}
      needsMeView={view === "needs_me"}
      selectedTodoId={selectedApproval ? null : selectedTodoId}
      onSelect={selectTodo}
    />
  ) : (
    <TodoBoard todos={todos} layout={layout} onSelect={selectTodo} />
  );
  const listTitle = conversationView ? conversationTitle : todoTitle;

  return (
    <div className="app">
      <div className="titlebar" inert={captureMode === "todo"}>
        <span className="brand">Agenta</span>
        {view !== "settings" ? (
          <button className="titlebar-capture" type="button" onClick={openCapture}>
            {t("快速录入")} <kbd>⌥ Space</kbd>
          </button>
        ) : null}
      </div>

      <div className={`app-main${todoView || conversationView ? " todo-main" : view === "inbox" ? " inbox-main" : ""}`}
        inert={captureMode === "todo"}>
        <Sidebar
          bootstrap={bootstrap}
          view={view}
          scope={scope}
          pins={pins}
          inboxCount={inboxCount}
          needsMeCount={needsMeCount}
          connected={connection === "online"}
          onView={navigate}
          onNewConversation={() => openNewConversation(false)}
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

        {view === "inbox" ? <InboxView onOpenTodo={openCreatedTodo} /> : null}
        {view === "settings" ? (
          settingsTab === "agents" ? <AgentsView />
            : settingsTab === "groups" ? <GroupsView />
            : settingsTab === "workspaces" ? <WorkspacesView initialWorkspaceId={workspaceScope?.id} />
            : settingsTab === "routines" ? <RoutinesView onOpenTodo={openCreatedTodo} />
            : settingsTab === "appearance" ? <AppearanceSettings />
            : <SettingsView key={settingsTab} section={settingsTab} />
        ) : null}
        {todoView || conversationView ? (
          <>
            <section className={`list-pane${todoView && layout === "board" ? " board-pane" : ""}`}>
              <header className={todoView ? "list-pane-header todo-list-controls" : "list-pane-header"}>
                <div className="list-header">
                  <div className="list-identity">
                    <div className="list-title-line">
                      <h2 title={listTitle}>{listTitle}</h2>
                      <span className="list-count">{t("{0} 项", conversationView ? conversationRows.length
                        : todos.length + pendingStandalone.length)}</span>
                    </div>
                    {workspaceScope ? (
                      <div className="list-context">
                        <button className="list-context-link" onClick={() => manageScope("workspace")}>
                          {defaultGroup ? t("默认小组 · ") + defaultGroup.name : t("设置默认小组")}
                        </button>
                      </div>
                    ) : null}
                  </div>
                  <button className="list-create-action" type="button" aria-haspopup={todoView ? "dialog" : undefined}
                    onClick={() => todoView ? setCaptureMode("todo") : openNewConversation(workspaceView)}>
                    <ComposeIcon />
                    {t(todoView ? "新建 Todo" : "新对话")}
                  </button>
                </div>
                {workspaceView ? (
                  <div className="list-toolbar">
                    <div className="todo-layout-switch workspace-view-switch" role="group" aria-label={t("工作区视图")}>
                      <button type="button" aria-pressed={workspaceTab === "todo"} onClick={() => setWorkspaceTab("todo")}>
                        Todo
                      </button>
                      <button type="button" aria-pressed={workspaceTab === "sessions"} onClick={() => {
                        setWorkspaceTab("sessions");
                        setConversationRequest((current) => current + 1);
                      }}>
                        {t("对话")}
                      </button>
                    </div>
                  </div>
                ) : null}
                {conversationView ? (
                  <div className="list-toolbar">
                    <button
                      type="button"
                      className="list-search conversation-list-search"
                      aria-haspopup="dialog"
                      aria-keyshortcuts="Meta+K Control+K"
                      onClick={() => setConversationSearch(true)}
                    >
                      <span className="list-search-icon" aria-hidden="true" />
                      {t("搜索对话")}
                      <kbd aria-hidden="true">⌘ K</kbd>
                    </button>
                  </div>
                ) : null}
                {todoView ? (
                  <>
                    <div className="list-toolbar todo-search-row">
                      <label className="list-search">
                        <span className="list-search-icon" aria-hidden="true" />
                        <input
                          value={search}
                          onChange={(event) => {
                            setRetainedApprovalTodo(null);
                            setSearch(event.target.value);
                          }}
                          placeholder={t("搜索 Todo")}
                          aria-label={t("搜索 Todo")}
                        />
                      </label>
                      {view === "all" ? <TodoLayoutSwitch layout={layout} onChange={setLayout} /> : null}
                    </div>
                    <TodoFilters
                      bootstrap={bootstrap}
                      filters={filters}
                      scope={scope}
                      onChange={(next) => {
                        setRetainedApprovalTodo(null);
                        setFilters(next);
                      }}
                    />
                  </>
                ) : null}
              </header>
              {conversationView ? (
                <div className="list-scroll">
                  <ConversationList
                    sessions={conversationRows}
                    selectedSessionId={selectedLinkedRow?.id ?? selectedConversation?.id}
                    workspaces={workspaceView ? undefined : bootstrap.workspaces}
                    onSelect={selectConversation}
                    emptyTitle={runningView ? t("没有运行中的会话") : t("还没有对话")}
                  />
                </div>
              ) : view === "needs_me" ? (
                <div className="list-scroll">
                  <ConversationList
                    sessions={pendingStandalone}
                    selectedSessionId={selectedApproval?.id}
                    workspaces={bootstrap.workspaces}
                    onSelect={(session) => setSelectedApprovalId(session.id)}
                    heading={t("待批准的对话")}
                  />
                  {todos.length > 0 || pendingStandalone.length === 0 ? todoRows : null}
                </div>
              ) : todoRows}
            </section>

            {detailTodo ? (
              <TodoDetail
                key={detailTodo.id}
                todo={detailTodo}
                nextStep={nextSteps.get(detailTodo.id)}
                selectedSessionId={linkedTodo ? selectedLinkedSessionId : selectedSessionId}
                setSelectedSessionId={linkedTodo ? setSelectedLinkedSessionId : setSelectedSessionId}
                conversationRequest={conversationRequest}
                onApprove={approve}
                onResolveAction={resolveAction}
                onSessionProject={openSessionProject}
                messageTarget={messageTarget}
                onForkedConversation={openForkedConversation}
                onOpenTodo={(todo) => focusTodo(todo.id, null)}
              />
            ) : detailKey ? (
              <StandaloneChat
                key={detailKey}
                session={standaloneSession}
                workspaceId={visibleDraft ? workspaceId : undefined}
                groupId={visibleDraft ? defaultGroup?.id : undefined}
                onStarted={onConversationStarted}
                onOpenTodo={openTodoFromConversation}
                onProject={openSessionProject}
                messageTarget={messageTarget}
                onForkedConversation={openForkedConversation}
              />
            ) : (
              <div className="detail-pane">
                <div className="empty-state todo-detail-placeholder">
                  <span className="side-icon" data-icon={conversationView ? "conversation" : "tasks"} aria-hidden="true" />
                  <h3>{conversationView ? t("选择一段对话") : t("选择一条 Todo")}</h3>
                </div>
              </div>
            )}
          </>
        ) : null}
      </div>

      {conversationSearch ? (
        <ConversationSearch sessions={activeSessions} close={() => setConversationSearch(false)} open={showMessage} />
      ) : null}
      {captureMode ? (
        <div className="modal-backdrop" onMouseDown={() => setCaptureMode(null)}>
          <ResizableDialog
            className={captureMode === "todo" ? "capture-dialog todo-create-dialog" : "capture-dialog"}
            role={captureMode === "todo" ? "dialog" : undefined}
            aria-modal={captureMode === "todo" ? true : undefined}
            aria-labelledby={captureMode === "todo" ? "todo-create-title" : undefined}
            onKeyDown={(event) => {
              if (captureMode === "todo" && event.key === "Escape" && !event.defaultPrevented && !event.nativeEvent.isComposing) {
                setCaptureMode(null);
              }
            }}
          >
            <QuickCapture
              mode={captureMode}
              workspaceId={captureMode === "todo" && todoScopeView ? scopedFilters.workspaceId : undefined}
              groupId={captureMode === "todo" && todoScopeView && !workspaceScopeId ? scopedFilters.groupId || undefined : undefined}
              onClose={() => setCaptureMode(null)}
              onCreated={openCreatedTodo}
              onOpenSessions={openStandaloneSessions}
            />
          </ResizableDialog>
        </div>
      ) : null}
    </div>
  );
}
