import { t } from "../lib/i18n";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  Archive, ChevronLeft, CircleAlert, Clock3, MessageSquare, Pencil, Pin, PinOff, Plus, RotateCcw,
  Search, ShieldCheck, Trash2,
} from "lucide-react";
import {
  BOARD_DETAIL_DEFAULT_WIDTH,
  BOARD_DETAIL_MAX_WIDTH,
  BOARD_DETAIL_MIN_WIDTH,
  LIST_DEFAULT_WIDTH,
  LIST_MAX_WIDTH,
  LIST_MIN_WIDTH,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  clampBoardDetailWidth,
  clampListWidth,
  clampSidebarWidth,
  readPaneWidths,
  writePaneWidths,
  type PaneWidths,
} from "../lib/paneLayout";
import { PaneResizer } from "./PaneResizer";
import type { ArchiveSessionParams, PendingAction, Project, ResolveActionParams, Session, SessionEvent,
  Todo, UpdateSessionSidebarParams, Workspace } from "../protocol";
import { useApp } from "../state";
import type { Layout, TodoFilters as TodoFilterValues, TodoShortcut, View } from "../types";
import { dateTime, followupLabel, relativeTime } from "../lib/format";
import { copyTextWithFeedback } from "../lib/clipboard";
import { inboxSection } from "../lib/inbox";
import { useDesktopNotifications } from "../lib/notifications";
import { usePreferences } from "../lib/preferences";
import { matchesShortcut, shortcutAria, shortcutLabel, type CaptureShortcutState } from "../lib/shortcuts";
import { emptyTodoFilters, filterTodos, matchesAssignee, matchesWorkspace, pendingApprovalsByTodo, temporaryWorkspaceId } from "../lib/todos";
import { collectDraftTargets, useDraftKeys } from "../lib/conversation-drafts";
import { conversationSessionFollowups, isChiefReviewRunning, isScheduledTodoFollowup, sessionTurnOutcome,
  todoAttention, todoNextSteps, turnOutcomeLabel, type ActiveSessionFollowup, type TodoUnreadResult } from "../lib/todoLifecycle";
import {
  compareSessionsByRecency, conversationRowStatus, conversationRunningLabel, sessionDisplayTime,
  type ConversationRowStatus,
} from "../lib/conversationRecovery";
import { syncElementAnimations } from "../lib/visibleAnimation";
import { sortTodos, todayTodos, upcomingTodos, todoSearchTerms, type TodoSort } from "../lib/todoAgenda";
import { Sidebar, type SidebarRowActivity } from "./Sidebar";
import { EnvironmentFrame } from "./EnvironmentFrame";
import { WorkActivity, type WorkActivityItem, type WorkActivityKind } from "./WorkActivity";
import { SpaceAttention } from "./SpaceAttention";
import { SpaceAgenda } from "./SpaceAgenda";
import { TodoFilters } from "./TodoFilters";
import { TodoList, TodoTurnResult } from "./TodoList";
import { TodoBoard } from "./TodoBoard";
import { TodoDetail } from "./TodoDetail";
import { InboxView } from "./InboxView";
import { AgentsView } from "./AgentsView";
import { GroupsView } from "./GroupsView";
import { SettingsView } from "./SettingsView";
import { RuntimesView } from "./RuntimesView";
import { RoutinesView } from "./RoutinesView";
import { MemoriesView } from "./MemoriesView";
import { BackgroundLimitsSettings } from "./BackgroundLimitsSetting";
import { AppearanceSettings } from "./InterfaceSettings";
import { ShortcutsSettings } from "./ShortcutsSettings";
import StandaloneChat from "./StandaloneChat";
import { QuickCapture } from "./QuickCapture";
import { TodoLayoutSwitch } from "./TodoLayoutSwitch";
import { SearchField } from "./SearchField";
import { CreateSpaceDialog, SpacesView, type SpaceManagementSection } from "./SpacesView";
import type { WorkerResultDraft } from "./SpaceWorkerSettings";
import type { SpaceSnapshot } from "../protocol/SpaceSnapshot";
import { projectDisplayNames, todoProject } from "../lib/personalProjects";
import { JoinSpaceDialog } from "./JoinSpaceDialog";
import { PersonalProjectDialog } from "./PersonalProjectDialog";
import type { JoinSpaceResult } from "../protocol/JoinSpaceResult";
import type { SpaceSummary } from "../protocol/SpaceSummary";
import { WorkspacesView } from "./WorkspacesView";
import { ComposeIcon, EmptyState, ModalBackdrop, ResizableDialog, Toasts } from "./ui";
import { ConversationSearch, parseMessageLink, type MessageTarget } from "./ConversationSearch";
import { useConversationMessageSearch } from "./useConversationMessageSearch";
import { findPendingQuestion, isBlockingQuestion, isPromptDeliveredQuestion } from "./conversation-composer-state";
import { ChoiceSelect } from "./ChoiceControls";
import { isIndependentSession, sessionTurnActive, StandaloneSessionDialog, StandaloneSessionMenu,
  type SessionActionPrompt, type SessionMenuAnchor, type SessionRowAction } from "./StandaloneSessionActions";
import "./agenda.css";

const settingsTabs = [
  { id: "general", label: "通用", icon: "settings" },
  { id: "appearance", label: "外观", icon: "appearance" },
  { id: "shortcuts", label: "快捷键", icon: "keyboard" },
  { id: "runtimes", label: "运行时与账号", icon: "runtime" },
  { id: "backgroundLimits", label: "后台限流", icon: "limits" },
  { id: "agents", label: "Agent 库", icon: "agent" },
  { id: "groups", label: "小组", icon: "team" },
  { id: "memories", label: "记忆", icon: "memory" },
  { id: "workspaces", label: "执行目录", icon: "folder" },
  { id: "routines", label: "定时任务", icon: "schedule" },
  { id: "routing", label: "路由规则", icon: "routing" },
  { id: "sources", label: "来源", icon: "inbox" },
] as const;

const pinStorageKey = "agenta.todo-shortcuts";
const layoutStorageKey = "agenta.todo-layout";
const sortStorageKey = "agenta.todo-sort";

type ListBookmark = { filters: TodoFilterValues; search: string; todoId: string | null };
type SpaceTodoLocation = { spaceId: string; projectId?: string; todoId: string };
type SpaceProjectIndex = { projects?: { id: string; name: string; archived?: boolean }[]; defaultProjectId?: string };

function spaceBookmarkKey(spaceId: string, projectId?: string) {
  return JSON.stringify([spaceId, projectId]);
}

type WorkspaceTab = "todo" | "sessions";
type TodoDestinationTab = "overview" | "followups";
type ConversationMode = "standalone" | "running" | "archived";
type ConversationSelection = { draft: number } | {
  sessionId: string;
  scopeId?: string;
  standalone: boolean;
  started?: Session;
} | null;

// Remote windows use a persistent Electron partition keyed by the daemon ID.
const remoteViewKey = "agenta.remote-view";
type RemoteView = {
  view: View;
  spaceId?: string;
  spaceProjectId?: string;
  scope: TodoShortcut | null;
  filters: TodoFilterValues;
  search: string;
  todoId: string | null;
  sessionId: string | null;
  linkedSessionId: string | null;
  approvalId: string | null;
  conversation: Omit<Extract<ConversationSelection, { sessionId: string }>, "started"> | null;
  workspaceTab: WorkspaceTab;
  sessionMode: ConversationMode;
  narrowDetail: boolean;
};

function readRemoteView(): RemoteView | null {
  if (!window.agenta?.remoteId) return null;
  try {
    return JSON.parse(localStorage.getItem(remoteViewKey) ?? "null");
  } catch {
    return null;
  }
}

function isRunning(session: Session): boolean {
  return ["starting", "running", "waiting_approval"].includes(session.status);
}

function readPins(): TodoShortcut[] {
  try {
    const data: unknown = JSON.parse(localStorage.getItem(pinStorageKey) ?? "[]");
    return Array.isArray(data) ? data.filter((entry): entry is TodoShortcut =>
      entry && (entry.kind === "workspace" || entry.kind === "group" || entry.kind === "project" || entry.kind === "agent") &&
        typeof entry.id === "string"
    ) : [];
  } catch {
    return [];
  }
}

function readChoice<T extends string>(key: string, choices: readonly T[], fallback: T): T {
  try {
    return choices.find((choice) => choice === localStorage.getItem(key)) ?? fallback;
  } catch {
    return fallback;
  }
}

function listKey(view: View, scope: TodoShortcut | null) {
  return scope ? `${view}:${scope.kind}:${scope.id}` : view;
}

function todoListAnchor(todo: Todo, todosById: ReadonlyMap<string, Todo>): Todo {
  return (todo.parentId ? todosById.get(todo.parentId) : undefined) ?? todo;
}

function sessionTitle(session: Session) {
  return session.title.trim() || t("未命名会话");
}

function unreadReplyLabel(session?: Session) {
  const outcome = session && sessionTurnOutcome(session);
  return t(outcome === "failed" || outcome === "interrupted" ? turnOutcomeLabel[outcome] : "有新回复");
}

function extractPendingQuestion(session: Session, events: SessionEvent[] | undefined): { active: boolean; hint?: string } {
  const question = events && findPendingQuestion(events, session);
  const active = Boolean(
    question && isBlockingQuestion(question) &&
      (session.status === "starting" || session.status === "running" ||
        (session.status === "waiting_input" && isPromptDeliveredQuestion(question))),
  );
  if (!active || !question) return { active: false };
  const data = question.data as { questions?: Array<{ question?: unknown }>; prompt?: unknown } | null;
  const raw = (typeof data?.questions?.[0]?.question === "string" && data.questions[0].question)
    || (typeof data?.prompt === "string" && data.prompt)
    || question.text
    || undefined;
  return { active: true, hint: raw?.trim() || undefined };
}

function renderConversationStatus(status: ConversationRowStatus | undefined) {
  if (!status) return null;
  switch (status.kind) {
    case "approval":
    case "attention":
      return (
        <span
          className="todo-item-next need-line"
          data-step={status.kind}
          data-tooltip={[t(status.label), status.hint].filter(Boolean).join(" · ")}
        >
          <span className="todo-item-status-text">
            <span className="todo-item-label">{t(status.label)}</span>
          </span>
        </span>
      );
    case "running":
      return (
        <span
          className="todo-item-next todo-running-line"
          data-step="running"
          data-due={status.disconnected ? "true" : undefined}
          data-tooltip={t(status.label)}
        >
          {status.disconnected
            ? <CircleAlert size={13} aria-hidden="true" />
            : <span ref={syncElementAnimations} className="running-spinner" aria-hidden="true" />}
          <span className="todo-item-status-text">
            <span className="todo-item-label">{t(status.label)}</span>
          </span>
        </span>
      );
    case "followup": {
      const text = followupLabel(status.at);
      return (
        <span
          className="todo-item-next todo-followup-line"
          data-step="followup"
          data-due={status.due ? "true" : undefined}
          data-tooltip={[text, status.prompt].filter(Boolean).join(" · ")}
        >
          <Clock3 className="followup-clock" size={14} aria-hidden="true" />
          <span className="todo-item-status-text">
            <span className="todo-item-label">{status.due ? `${t("已到期")} · ${text}` : text}</span>
          </span>
        </span>
      );
    }
    case "failed":
    case "interrupted":
      return <TodoTurnResult outcome={status.kind} />;
    case "unread":
      return (
        <span className="todo-item-next todo-unread-line" data-step="unread" data-tooltip={t(status.label)}>
          <span className="todo-item-status-text">
            <span className="todo-item-label">{t(status.label)}</span>
          </span>
        </span>
      );
  }
}

type ConversationMessageMatch = { session: Session; seq: number; excerpt: string };

const conversationSections = {
  pinned: "已置顶", active: "活跃",
} as const;
type ConversationBucket = keyof typeof conversationSections;

function ConversationList({
  sessions, messages = [], selectedSessionId, selectedMessage, linkSeq, workspaces, draftSessionIds,
  sessionFollowups, onSelect, onSessionMenu, onSessionAction, sessionActionsDisabled = false,
  heading, emptyTitle, groupPinned = false,
}: {
  sessions: Session[];
  messages?: ConversationMessageMatch[];
  selectedSessionId?: string;
  selectedMessage?: MessageTarget;
  linkSeq?: number;
  workspaces?: Workspace[];
  draftSessionIds?: ReadonlySet<string>;
  sessionFollowups?: ReadonlyMap<string, ActiveSessionFollowup>;
  onSelect: (session: Session, seq?: number) => void;
  onSessionMenu?: (anchor: SessionMenuAnchor) => void;
  onSessionAction?: (session: Session, action: SessionRowAction, origin: HTMLButtonElement) => void;
  sessionActionsDisabled?: boolean;
  heading?: string;
  emptyTitle?: string;
  groupPinned?: boolean;
}) {
  const { eventsBySession, connection } = useApp();
  const list = useRef<HTMLDivElement>(null);
  const focusedRow = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const previous = focusedRow.current;
    const id = previous?.dataset.conversationSession;
    if (!id || (document.activeElement !== previous && document.activeElement !== document.body)) return;
    const row = list.current?.querySelector<HTMLButtonElement>(`[data-conversation-session="${CSS.escape(id)}"]`);
    if (row && row !== previous) row.focus({ preventScroll: true });
  }, [groupPinned, sessions]);
  if (!sessions.length && !messages.length) {
    return emptyTitle ? <EmptyState icon="conversation" title={emptyTitle} /> : null;
  }
  const currentMessage = messages.find(({ session, seq }) =>
    session.id === selectedSessionId && session.id === selectedMessage?.sessionId && seq === selectedMessage.seq);
  const sections: Record<ConversationBucket, Session[]> = { pinned: [], active: [] };
  for (const session of sessions) {
    const pinned = groupPinned && isIndependentSession(session) && session.status !== "archived" && session.sidebar?.pinned;
    sections[pinned ? "pinned" : "active"].push(session);
  }

  function renderSessionRow(session: Session, bucket: ConversationBucket) {
    const title = sessionTitle(session);
    const selected = !currentMessage && session.id === selectedSessionId;
    const hasMenu = Boolean(onSessionMenu && isIndependentSession(session));
    const events = eventsBySession[session.id];
    const question = extractPendingQuestion(session, events);
    const status = conversationRowStatus(session, {
      events,
      connected: connection === "online",
      hasPendingQuestion: question.active,
      pendingQuestionHint: question.hint,
      followup: sessionFollowups?.get(session.id),
    });
    const isRowRunning = status?.kind === "running";
    const isRowUnread = Boolean(
      session.unread && session.status !== "archived" &&
        status?.kind !== "approval" && status?.kind !== "attention" && status?.kind !== "running",
    );
    const closed = session.status === "archived";
    const displayTime = sessionDisplayTime(session);
    const workspace = workspaces && (session.workspaceId
      ? workspaces.find((entry) => entry.id === session.workspaceId)?.name
      : t("临时工作区"));
    const pinned = Boolean(session.sidebar?.pinned);
    return (
      <div className="conversation-row-wrap" key={session.id} data-closed={closed ? "" : undefined}>
        <button
          type="button"
          className={`todo-row todo-item conversation-item${selected ? " selected" : ""}${isRowRunning ? " is-running" : ""}${isRowUnread ? " is-unread" : ""}`}
          data-closed={closed ? "" : undefined}
          data-conversation-nav
          data-conversation-bucket={bucket}
          data-conversation-session={session.id}
          aria-current={selected || undefined}
          aria-haspopup={hasMenu ? "menu" : undefined}
          aria-keyshortcuts={hasMenu ? "Shift+F10 ContextMenu" : undefined}
          onContextMenu={hasMenu ? (event) => {
            event.preventDefault();
            focusedRow.current = event.currentTarget;
            onSessionMenu?.({ sessionId: session.id, origin: event.currentTarget, left: event.clientX, top: event.clientY });
          } : undefined}
          onKeyDown={hasMenu ? (event) => {
            if (event.key !== "ContextMenu" && !(event.key === "F10" && event.shiftKey)) return;
            event.preventDefault();
            focusedRow.current = event.currentTarget;
            const { left, bottom } = event.currentTarget.getBoundingClientRect();
            onSessionMenu?.({ sessionId: session.id, origin: event.currentTarget, left, top: bottom });
          } : undefined}
          onFocus={(event) => { focusedRow.current = event.currentTarget; }}
          onClick={() => onSelect(session, linkSeq)}
        >
          <span className="todo-item-heading">
            <span className="todo-title" data-tooltip={title} data-tooltip-overflow="">{title}</span>
            {renderConversationStatus(status)}
          </span>
          <span className="todo-item-subline">
            <span className="todo-meta">
              {workspace ? <span className="todo-item-owner" data-tooltip={workspace} data-tooltip-overflow="">{workspace}</span> : null}
              {session.todoId ? <span className="todo-item-team">{workspace ? "· Todo" : "Todo"}</span> : null}
              <span className="todo-meta-end">
                {draftSessionIds?.has(session.id) ? (
                  <span className="todo-draft-badge" data-tooltip={t("有未发送的草稿")} aria-label={t("有未发送的草稿")}>
                    <Pencil size={12} strokeWidth={1.9} aria-hidden="true" />
                  </span>
                ) : null}
                {displayTime ? (
                  <time className="todo-item-due" dateTime={displayTime} data-tooltip={dateTime(displayTime)}>
                    {relativeTime(displayTime)}
                  </time>
                ) : null}
              </span>
            </span>
          </span>
        </button>
        {hasMenu && onSessionAction ? (
          <div className="conversation-row-actions" role="group" aria-label={t("会话操作")}>
            {closed ? (
              <>
                <button type="button" className="conversation-row-action" data-action="restore"
                  aria-label={t("恢复")} data-tooltip={t("恢复会话")} disabled={sessionActionsDisabled}
                  onClick={(event) => onSessionAction(session, "restore", event.currentTarget)}>
                  <RotateCcw size={13} aria-hidden="true" />
                </button>
                <button type="button" className="conversation-row-action is-destructive" data-action="delete"
                  aria-label={t("删除")} data-tooltip={t("删除会话")} disabled={sessionActionsDisabled}
                  onClick={(event) => onSessionAction(session, "delete", event.currentTarget)}>
                  <Trash2 size={13} aria-hidden="true" />
                </button>
              </>
            ) : (
              <>
                <button type="button" className="conversation-row-action" data-action={pinned ? "unpin" : "pin"}
                  aria-label={t(pinned ? "取消置顶" : "置顶")} data-tooltip={t(pinned ? "取消置顶" : "置顶")}
                  aria-pressed={pinned} disabled={sessionActionsDisabled}
                  onClick={(event) => onSessionAction(session, pinned ? "unpin" : "pin", event.currentTarget)}>
                  {pinned ? <PinOff size={13} aria-hidden="true" /> : <Pin size={13} aria-hidden="true" />}
                </button>
                <button type="button" className="conversation-row-action" data-action="archive"
                  aria-label={t("归档")} data-tooltip={t("归档会话")} disabled={sessionActionsDisabled}
                  onClick={(event) => onSessionAction(session, "archive", event.currentTarget)}>
                  <Archive size={13} aria-hidden="true" />
                </button>
              </>
            )}
          </div>
        ) : null}
      </div>
    );
  }

  function renderBucket(bucket: ConversationBucket) {
    const rows = sections[bucket];
    if (!rows.length) return null;
    return (
      <div key={bucket}>
        {sections.pinned.length > 0 ? (
          <div className="list-group-title todo-group-title" data-stage={bucket}
            data-conversation-section={bucket} role="heading" aria-level={2}>
            {bucket === "pinned"
              ? <Pin size={14} aria-hidden="true" />
              : <MessageSquare size={14} aria-hidden="true" />}
            {t(conversationSections[bucket])}
            <span className="todo-group-count"> · {rows.length}</span>
          </div>
        ) : null}
        {rows.map((session) => renderSessionRow(session, bucket))}
      </div>
    );
  }

  return (
    <div className="todo-rows" ref={list}>
      {heading && sessions.length > 0 ? (
        <div key="headed">
          <div className="list-group-title todo-group-title" data-stage="approval" role="heading" aria-level={2}>
            <ShieldCheck size={14} aria-hidden="true" />
            {heading}
            <span className="todo-group-count"> · {sessions.length}</span>
          </div>
          {[
            ...sections.pinned.map((session) => renderSessionRow(session, "pinned")),
            ...sections.active.map((session) => renderSessionRow(session, "active")),
          ]}
        </div>
      ) : (
        <>
          {renderBucket("pinned")}
          {renderBucket("active")}
        </>
      )}
      {messages.length ? (
        <div key="messages">
          <div className="list-group-title todo-group-title" data-stage="messages" role="heading" aria-level={2}>
            <Search size={14} aria-hidden="true" />
            {t("消息")}
            <span className="todo-group-count"> · {messages.length}</span>
          </div>
          {messages.map((match) => {
            const { session, seq, excerpt } = match;
            const title = sessionTitle(session);
            const selected = match === currentMessage;
            return (
              <button type="button" className={`todo-row todo-item${selected ? " selected" : ""}`}
                key={`${session.id}:${seq}`} data-conversation-nav aria-current={selected || undefined} onClick={() => onSelect(session, seq)}>
                <span className="todo-item-heading">
                  <span className="todo-title" data-tooltip={title} data-tooltip-overflow="">{title}</span>
                </span>
                <span className="conversation-search-excerpt">{excerpt}</span>
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

export function MainWindow() {
  const { bootstrap, connection, eventsBySession, rpc, onEvent, refresh, toast } = useApp();
  const { showSidebarGroups, showSidebarAgents, shortcuts, captureShortcut, language } = usePreferences();
  const draftKeys = useDraftKeys();
  const draftTargets = useMemo(
    () => collectDraftTargets(draftKeys, bootstrap?.sessions ?? []),
    [bootstrap?.sessions, draftKeys],
  );
  const [nativeCapture, setNativeCapture] = useState<CaptureShortcutState | null>(null);
  const captureBinding = nativeCapture?.shortcut ?? captureShortcut;
  useEffect(() => {
    void window.agenta?.getCaptureShortcut?.().then(setNativeCapture).catch(() => {});
  }, []);
  const [savedView] = useState(readRemoteView);
  const [view, setView] = useState<View>(savedView?.view ?? "needs_me");
  const [spaceId, setSpaceId] = useState(savedView?.spaceId);
  const [spaceProjectId, setSpaceProjectId] = useState(savedView?.spaceProjectId);
  const [spaceProjectIndex, setSpaceProjectIndex] = useState<Record<string, SpaceProjectIndex | null>>({});
  const projectIndexReads = useRef(new Map<string, symbol>());
  const [spaceManagement, setSpaceManagement] = useState<SpaceManagementSection>();
  const [projectDialog, setProjectDialog] = useState<"new" | Project | null>(null);
  const projectTrigger = useRef<HTMLButtonElement>(null);
  const [pendingProjects, setPendingProjects] = useState<Project[]>([]);
  const registeredProjects = bootstrap?.projects;
  const awaitingProjects = pendingProjects.filter((project) => !registeredProjects?.some((entry) => entry.id === project.id));
  const projects = awaitingProjects.length ? [...(registeredProjects ?? []), ...awaitingProjects] : registeredProjects;
  const projectLabels = useMemo(() => projectDisplayNames(projects ?? [], t("个人待办")), [projects, language]);
  const [spaces, setSpaces] = useState<SpaceSummary[]>([]);
  const [spaceListStatus, setSpaceListStatus] = useState<"loading" | "ready" | "error">("loading");
  const [spaceListRequest, setSpaceListRequest] = useState(0);
  const [creatingSpace, setCreatingSpace] = useState(false);
  const [joiningSpace, setJoiningSpace] = useState(false);
  const joinSpaceTrigger = useRef<HTMLButtonElement>(null);
  const createSpaceTrigger = useRef<HTMLButtonElement>(null);
  const spaceDraft = useRef(false);
  const [spaceTodoBookmarks, setSpaceTodoBookmarks] = useState<Record<string, string>>({});
  const [sessionSpaceOrigins, setSessionSpaceOrigins] = useState<Record<string, SpaceTodoLocation>>({});
  const spaceResultDrafts = useRef(new Map<string, string>());
  const activeSpace = view === "spaces" && (spaceId
    ? spaces.find((space) => space.id === spaceId)
    : spaces[0]);
  const activeSpaceId = activeSpace ? activeSpace.id : undefined;
  const spaceBookmarkProjectId = spaceProjectId ?? (activeSpaceId
    ? spaceProjectIndex[activeSpaceId]?.defaultProjectId ?? undefined : undefined);
  const spaceTodoId = activeSpaceId
    ? spaceTodoBookmarks[spaceBookmarkKey(activeSpaceId, spaceBookmarkProjectId)] ??
      (!spaceProjectId ? spaceTodoBookmarks[spaceBookmarkKey(activeSpaceId)] : undefined) ?? ""
    : "";
  const viewBeforeSettings = useRef<View>("needs_me");
  const [layout, setLayout] = useState<Layout>(() => readChoice(layoutStorageKey, ["list", "quadrant", "board"], "list"));
  const [sort, setSort] = useState<TodoSort>(() => readChoice(sortStorageKey, ["priority", "due", "recent"], "priority"));
  const [selectedScope, setSelectedScope] = useState<TodoShortcut | null>(savedView?.scope ?? null);
  const [filters, setFilters] = useState(savedView?.filters ?? emptyTodoFilters);
  const [pins, setPins] = useState(readPins);
  const [search, setSearch] = useState(savedView?.search ?? "");
  const searchField = useRef<HTMLInputElement>(null);
  const bookmarks = useRef(new Map<string, ListBookmark>());
  const [agendaNow, setAgendaNow] = useState(() => new Date());
  const [showNarrowDetail, setShowNarrowDetail] = useState(savedView?.narrowDetail ?? false);
  const narrowBack = useRef<HTMLButtonElement>(null);
  const [selectedTodoId, setSelectedTodoId] = useState<string | null>(savedView?.todoId ?? null);
  const [todoDestinationTab, setTodoDestinationTab] = useState<TodoDestinationTab>();
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(savedView?.sessionId ?? null);
  const [selectedLinkedSessionId, setSelectedLinkedSessionId] = useState<string | null>(savedView?.linkedSessionId ?? null);
  const [selectedApprovalId, setSelectedApprovalId] = useState<string | null>(savedView?.approvalId ?? null);
  const [conversationSelection, setConversationSelection] = useState<ConversationSelection>(savedView?.conversation ?? null);
  const draftRequest = useRef(0);
  const [conversationRequest, setConversationRequest] = useState<{ id: number; reselectedTodoId?: string }>({ id: 0 });
  function requestConversation(reselectedTodoId?: string) {
    setConversationRequest(({ id }) => ({ id: id + 1, reselectedTodoId }));
  }
  const [retainedApprovalTodo, setRetainedApprovalTodo] = useState<{ id: string } | null>(null);
  const mainRef = useRef<HTMLDivElement>(null);
  const [paneWidths, setPaneWidths] = useState<PaneWidths>(() => readPaneWidths());
  useEffect(() => {
    writePaneWidths(paneWidths);
  }, [paneWidths]);
  const [workspaceTab, setWorkspaceTab] = useState<WorkspaceTab>(savedView?.workspaceTab ?? "todo");
  const [sessionMode, setSessionMode] = useState<ConversationMode>(savedView?.sessionMode ?? "standalone");
  const [sessionMenu, setSessionMenu] = useState<SessionMenuAnchor>();
  const [sessionPrompt, setSessionPrompt] = useState<{ session: Session; kind: SessionActionPrompt; origin: HTMLButtonElement }>();
  const [sessionActionBusy, setSessionActionBusy] = useState(false);
  const sessionActionLock = useRef(false);
  const conversationNavigation = useRef(0);
  const [settingsWorkspaceId, setSettingsWorkspaceId] = useState<string>();
  const [settingsGroupId, setSettingsGroupId] = useState<string>();
  const [capturedTodoId, setCapturedTodoId] = useState<string | null>(null);
  const [settingsTab, setSettingsTab] = useState<(typeof settingsTabs)[number]["id"]>("general");
  const [workerAgentId, setWorkerAgentId] = useState<string>();
  const [captureMode, setCaptureMode] = useState<"todo" | "capture" | null>(null);
  const captureTrigger = useRef<HTMLElement>(null);
  const [conversationSearch, setConversationSearch] = useState(false);
  const [conversationQuery, setConversationQuery] = useState("");
  const conversationSearchField = useRef<HTMLInputElement>(null);
  const [messageTarget, setMessageTarget] = useState<MessageTarget & { request: number }>();

  useEffect(() => {
    setConversationSelection((current) => current && "sessionId" in current && current.started &&
      bootstrap?.sessions.some((session) => session.id === current.sessionId)
      ? { ...current, started: undefined } : current);
  }, [bootstrap?.sessions, conversationSelection]);

  const rememberSpaceProjects = useCallback((id: string, snapshot: SpaceSnapshot | null) => {
    // A late sidebar read must not replace a newer project create, rename or archive from the board.
    projectIndexReads.current.delete(id);
    const projects = Array.isArray(snapshot?.projects)
      ? snapshot.projects.map(({ id, name, archived }) => ({ id, name, archived })) : undefined;
    const entry = snapshot ? { projects, defaultProjectId: snapshot.defaultProjectId ?? projects?.[0]?.id } : null;
    setSpaceProjectIndex((index) => JSON.stringify(entry) === JSON.stringify(index[id]) ? index : { ...index, [id]: entry });
  }, []);

  useEffect(() => {
    if (connection !== "online" || creatingSpace) return;
    let current = true;
    setSpaceListStatus("loading");
    void rpc<SpaceSummary[]>("space.list").then((result) => {
      if (!current) return;
      setSpaces(result);
      setSpaceListStatus("ready");
      for (const { id } of result) {
        const request = Symbol();
        projectIndexReads.current.set(id, request);
        const remember = (snapshot: SpaceSnapshot | null) => {
          if (current && projectIndexReads.current.get(id) === request) rememberSpaceProjects(id, snapshot);
        };
        void rpc<SpaceSnapshot>("space.get", { spaceId: id }, { quiet: true }).then(remember, () => remember(null));
      }
    }).catch(() => {
      if (current) setSpaceListStatus("error");
    });
    return () => {
      current = false;
      projectIndexReads.current.clear();
    };
  }, [connection, creatingSpace, rememberSpaceProjects, rpc, spaceListRequest]);

  useLayoutEffect(() => {
    if (activeSpace && !spaceId) setSpaceId(activeSpace.id);
    if (!window.agenta?.remoteId || view === "settings") return;
    const selection = conversationSelection && "sessionId" in conversationSelection ? conversationSelection : null;
    const saved: RemoteView = {
      view, spaceId: activeSpaceId ?? spaceId, spaceProjectId, scope: selectedScope, filters, search, todoId: selectedTodoId, sessionId: selectedSessionId,
      linkedSessionId: selectedLinkedSessionId, approvalId: selectedApprovalId, workspaceTab, sessionMode,
      narrowDetail: showNarrowDetail,
      conversation: selection && { sessionId: selection.sessionId, scopeId: selection.scopeId, standalone: selection.standalone },
    };
    try {
      localStorage.setItem(remoteViewKey, JSON.stringify(saved));
    } catch {
      // The current view remains mounted during reconnect.
    }
  }, [view, activeSpace, activeSpaceId, spaceId, spaceProjectId, selectedScope, filters, search, selectedTodoId, selectedSessionId, selectedLinkedSessionId,
    selectedApprovalId, workspaceTab, sessionMode, showNarrowDetail, conversationSelection]);

  const todosById = useMemo(() => new Map(bootstrap?.todos.map((todo) => [todo.id, todo])), [bootstrap?.todos]);
  const { allTodos, mainTodos, archivedTodos } = useMemo(() => {
    const storedTodos = [...todosById.values()];
    const allTodos = storedTodos.filter((todo) => todo.status !== "archived");
    const mainTodos = allTodos.filter((todo) => todoListAnchor(todo, todosById) === todo);
    const archivedTodos = storedTodos.filter((todo) =>
      todo.status === "archived" && todoListAnchor(todo, todosById) === todo);
    return { allTodos, mainTodos, archivedTodos };
  }, [todosById]);
  const activeSessions = useMemo(() => (bootstrap?.sessions ?? [])
    .filter((session) => session.status !== "archived")
    .sort(compareSessionsByRecency), [bootstrap?.sessions]);
  const {
    needsMeTodos,
    nextSteps,
    closureBlocks,
    standaloneApprovals,
    inboxCount,
  } = useMemo(() => {
    const pendingByTodo = pendingApprovalsByTodo(activeSessions);
    const standaloneApprovals = activeSessions.filter((session) => !session.todoId && session.pendingApproval);
    const nextSteps = todoNextSteps(allTodos, activeSessions, pendingByTodo,
      bootstrap?.pendingActions ?? [], bootstrap?.routines ?? [],
      (session) => conversationRunningLabel(session, eventsBySession[session.id], connection === "online"));
    const closureBlocks = new Map<string, string>();
    for (const session of activeSessions) {
      if (session.todoId && isRunning(session)) closureBlocks.set(session.todoId, "当前回合结束后可用");
    }
    for (const todoId of pendingByTodo.keys()) closureBlocks.set(todoId, "请先处理待审批或待验收的请求。");
    for (const action of bootstrap?.pendingActions ?? []) {
      if (action.todoId && action.status === "pending") closureBlocks.set(action.todoId, "请先处理待审批或待验收的请求。");
    }
    const needsMeTodos = allTodos.filter((todo) => todoAttention(nextSteps.get(todo.id)));
    const inboxCount = (bootstrap?.inbox ?? []).filter((item) => inboxSection(item) === "pending").length;
    return { needsMeTodos, nextSteps, closureBlocks, standaloneApprovals, inboxCount };
  }, [activeSessions, allTodos, bootstrap?.pendingActions, bootstrap?.routines, bootstrap?.inbox, eventsBySession, connection]);

  const conversationFollowups = useMemo(
    () => conversationSessionFollowups(bootstrap?.todos ?? [], bootstrap?.sessions ?? [], bootstrap?.routines ?? []),
    [bootstrap?.todos, bootstrap?.sessions, bootstrap?.routines],
  );

  const { activity, baseSidebarActivity, unreadTodoResults } = useMemo(() => {
    const results: WorkActivityItem[] = [];
    const running: WorkActivityItem[] = [];
    const unreadSessions = new Map<string, Session>();
    const runningTodos = new Map<string, WorkActivityItem>();
    const followupTodos = new Map<string, WorkActivityItem>();
    const resultTodos = new Map<string, { kind: TodoUnreadResult; item: WorkActivityItem }>();
    const agents = new Map(bootstrap?.agents.map(({ id, name }) => [id, name]));
    const sessionAgentName = (session: Session) =>
      agents.get(session.agentId) ?? session.agentNameSnapshot ?? t("已删除的 Agent");
    const sessionsById = new Map(activeSessions.map((session) => [session.id, session]));
    const activityTime = (item: WorkActivityItem) => Date.parse(item.time);

    function todoItem(todo: Todo, anchor: Todo, time: string, sessionId?: string, note?: string): WorkActivityItem {
      const project = projects && todoProject(anchor, projects);
      return {
        id: `todo:${anchor.id}`,
        title: anchor.title,
        context: [project ? projectLabels.get(project.id) ?? project.name : "Todo", note,
          anchor.id === todo.id ? undefined : todo.title].filter(Boolean).join(" · "),
        time, todoId: todo.id, sessionId,
      };
    }

    for (const session of activeSessions) {
      const executing = !session.pendingApproval && (session.status === "running" || session.status === "starting");
      if (isIndependentSession(session)) {
        const item: WorkActivityItem = {
          id: `session:${session.id}`,
          title: sessionTitle(session),
          context: [t("对话"), sessionAgentName(session)].filter(Boolean).join(" · "),
          time: session.updatedAt,
          sessionId: session.id,
        };
        if (session.unread) results.push({ ...item, context: `${unreadReplyLabel(session)} · ${item.context}` });
        if (executing) running.push(item);
        continue;
      }
      const todo = session.todoId && todosById.get(session.todoId);
      if (!todo || todo.status === "archived") continue;
      const anchor = todoListAnchor(todo, todosById);
      if (anchor.status === "archived") continue;
      if (session.unread && !unreadSessions.has(todo.id)) unreadSessions.set(todo.id, session);
      if (executing && !runningTodos.has(anchor.id)) {
        runningTodos.set(anchor.id, todoItem(todo, anchor, session.updatedAt, session.id, sessionAgentName(session)));
      }
    }

    for (const todo of allTodos) {
      const anchor = todoListAnchor(todo, todosById);
      if (anchor.status === "archived") continue;
      const session = unreadSessions.get(todo.id);
      const completed = todo.status === "done" && todo.completionUnread;
      if (!session && !completed) continue;
      const kind: TodoUnreadResult = anchor === todo ? completed ? "completion" : "reply" : "delegation";
      const time = completed ? todo.completedAt ?? todo.updatedAt : session?.updatedAt ?? todo.updatedAt;
      const note = kind === "completion" ? t("新完成")
        : kind === "delegation" ? t("委派有新结果") : unreadReplyLabel(session);
      const item = todoItem(todo, anchor, time, session?.id, note);
      const previous = resultTodos.get(anchor.id);
      if (!previous || kind !== "delegation" || (previous.kind === "delegation" && activityTime(item) > activityTime(previous.item))) {
        resultTodos.set(anchor.id, { item, kind });
      }
    }

    for (const action of bootstrap?.pendingActions ?? []) {
      if (!isChiefReviewRunning(action) || !action.todoId) continue;
      const todo = todosById.get(action.todoId);
      if (!todo || todo.status === "archived" || todo.status === "done") continue;
      const anchor = todoListAnchor(todo, todosById);
      if (anchor.status !== "archived" && !runningTodos.has(anchor.id)) {
        runningTodos.set(anchor.id, todoItem(todo, anchor, action.createdAt, action.sessionId, t("总管初审中")));
      }
    }

    for (const routine of bootstrap?.routines ?? []) {
      const todo = routine.todoId && todosById.get(routine.todoId);
      if (!todo || !isScheduledTodoFollowup(todo, routine)) continue;
      const anchor = todoListAnchor(todo, todosById);
      if (anchor.status === "archived") continue;
      const previous = followupTodos.get(anchor.id);
      if (previous && activityTime(previous) <= Date.parse(routine.nextRunAt)) continue;
      const session = routine.originSessionId && sessionsById.get(routine.originSessionId);
      followupTodos.set(anchor.id, todoItem(todo, anchor, routine.nextRunAt,
        session && session.todoId === todo.id ? session.id : undefined));
    }
    const unreadTodoResults = new Map([...resultTodos].map(([id, result]) => [id, result.kind]));
    const recentFirst = (a: WorkActivityItem, b: WorkActivityItem) => activityTime(b) - activityTime(a);
    const activity = {
      results: results.concat([...resultTodos.values()].map(({ item }) => item)).sort(recentFirst),
      running: running.concat([...runningTodos.values()]).sort(recentFirst),
      followup: [...followupTodos.values()].sort((a, b) => activityTime(a) - activityTime(b)),
    };
    const baseSidebarActivity = new Map<string, SidebarRowActivity>();
    for (const kind of ["results", "running", "followup"] as const) {
      const countKey = kind === "results" ? "resultsCount" : kind === "running" ? "runningCount" : "followupCount";
      function mark(key: string) {
        const current = baseSidebarActivity.get(key);
        if (current) {
          current[kind] = true;
          current[countKey] = (current[countKey] ?? 0) + 1;
        } else {
          baseSidebarActivity.set(key, { [kind]: true, [countKey]: 1 });
        }
      }
      for (const item of activity[kind]) {
        if (!item.todoId) {
          mark("sessions");
          continue;
        }
        const todo = todosById.get(item.todoId);
        if (!todo) continue;
        mark("all");
        const anchor = todoListAnchor(todo, todosById);
        const project = projects && todoProject(anchor, projects);
        if (project) mark(listKey("all", { kind: "project", id: project.id }));
        if (anchor.groupId) mark(listKey("all", { kind: "group", id: anchor.groupId }));
        if (anchor.assigneeAgentId) mark(listKey("all", { kind: "agent", id: anchor.assigneeAgentId }));
        for (const id of anchor.workspaceIds.length ? anchor.workspaceIds : [temporaryWorkspaceId]) {
          mark(listKey("all", { kind: "workspace", id }));
        }
      }
    }
    return { activity, baseSidebarActivity, unreadTodoResults };
  }, [activeSessions, allTodos, bootstrap?.agents, bootstrap?.pendingActions, bootstrap?.routines, projects, projectLabels, todosById, language]);

  const sidebarActivity = useMemo(() => {
    const hasDraftTodos = draftTargets.todoIds.size > 0;
    const hasDraftSessions = draftTargets.sessionIds.size > 0;
    if (!hasDraftTodos && !hasDraftSessions && draftTargets.standaloneDraftCount === 0) {
      return baseSidebarActivity;
    }
    const merged = new Map<string, SidebarRowActivity>(
      [...baseSidebarActivity.entries()].map(([key, value]) => [key, { ...value }]),
    );
    function markDraft(key: string, amount = 1) {
      const current = merged.get(key);
      if (current) {
        current.draft = true;
        current.draftCount = (current.draftCount ?? 0) + amount;
      } else {
        merged.set(key, { draft: true, draftCount: amount });
      }
    }
    if (hasDraftTodos) {
      const seenAnchors = new Set<string>();
      for (const todoId of draftTargets.todoIds) {
        const todo = todosById.get(todoId);
        if (!todo || todo.status === "archived") continue;
        const anchor = todoListAnchor(todo, todosById);
        if (anchor.status === "archived" || seenAnchors.has(anchor.id)) continue;
        seenAnchors.add(anchor.id);
        const project = projects && todoProject(anchor, projects);
        if (project) markDraft(listKey("all", { kind: "project", id: project.id }));
        if (anchor.groupId) markDraft(listKey("all", { kind: "group", id: anchor.groupId }));
        if (anchor.assigneeAgentId) markDraft(listKey("all", { kind: "agent", id: anchor.assigneeAgentId }));
        for (const id of anchor.workspaceIds.length ? anchor.workspaceIds : [temporaryWorkspaceId]) {
          markDraft(listKey("all", { kind: "workspace", id }));
        }
      }
    }
    if (hasDraftSessions) {
      for (const session of activeSessions) {
        if (isIndependentSession(session) && draftTargets.sessionIds.has(session.id)) {
          markDraft("sessions");
        }
      }
    }
    if (draftTargets.standaloneDraftCount > 0) {
      markDraft("sessions", draftTargets.standaloneDraftCount);
    }
    return merged;
  }, [activeSessions, baseSidebarActivity, draftTargets, projects, todosById]);
  const workspaceShortcutId = selectedScope?.kind === "workspace" ? selectedScope.id : undefined;
  const workspaceScope = bootstrap?.workspaces.find((workspace) => workspace.id === workspaceShortcutId);
  const workspaceScopeId = workspaceShortcutId === temporaryWorkspaceId ? temporaryWorkspaceId : workspaceScope?.id;
  const groupScope = selectedScope?.kind === "group"
    ? bootstrap?.groups.find((group) => group.id === selectedScope.id)
    : undefined;
  const agentScope = selectedScope?.kind === "agent"
    ? bootstrap?.agents.find((agent) => agent.id === selectedScope.id)
    : undefined;
  const assigneeScope = agentScope ? `agent:${agentScope.id}` : groupScope?.id;
  const projectScope = selectedScope?.kind === "project" ? projects?.find((project) => project.id === selectedScope.id) : undefined;
  const projectWorkspace = bootstrap?.workspaces.find((entry) => entry.id === projectScope?.workspaceId);
  const awaitingProjectScope = awaitingProjects.some((project) => project.id === projectScope?.id);
  const scope = workspaceScopeId || assigneeScope || projectScope ? selectedScope : null;

  useLayoutEffect(() => {
    if (!assigneeScope || (agentScope ? showSidebarAgents : showSidebarGroups)) return;
    setSelectedScope(null);
    setFilters((current) => ({ ...current, groupId: assigneeScope }));
  }, [showSidebarGroups, showSidebarAgents, assigneeScope, agentScope]);

  function matchesScope(todo: Todo, shortcut: TodoShortcut | null): boolean {
    if (!shortcut) return true;
    if (shortcut.kind === "project") return !!projects && todoProject(todo, projects)?.id === shortcut.id;
    if (shortcut.kind === "workspace") return matchesWorkspace(todo, shortcut.id);
    return matchesAssignee(todo.groupId, todo.assigneeAgentId, shortcut.kind === "agent" ? `agent:${shortcut.id}` : shortcut.id);
  }

  function todoDestination(todo?: Todo): TodoShortcut | null {
    const project = projects && todo && todoProject(todo, projects);
    return project ? { kind: "project", id: project.id } : null;
  }
  const scopedFilters = {
    ...filters,
    workspaceId: workspaceScopeId ?? filters.workspaceId,
    groupId: assigneeScope ?? filters.groupId,
  };
  const workspaceView = view === "all" && !!workspaceScopeId;
  const conversationView = view === "sessions" || (workspaceView && workspaceTab === "sessions");
  const runningView = view === "sessions" && sessionMode === "running";
  const recentConversationView = view === "sessions" && sessionMode === "standalone";
  const archivedConversationView = view === "sessions" && sessionMode === "archived";
  const organizeConversations = recentConversationView || (conversationView && workspaceView);
  const conversationQueryText = conversationQuery.trim();
  const conversationLink = parseMessageLink(conversationQueryText);
  // The existing message index excludes archived sessions. The archive still has local title and link matching.
  const messageSearchScope = conversationView && !archivedConversationView && !conversationLink
    ? workspaceView ? `workspace:${workspaceScopeId}` : sessionMode
    : undefined;
  const messageHits = useConversationMessageSearch(conversationQueryText, messageSearchScope);
  const todayView = view === "today";
  const upcomingView = view === "upcoming";
  const agendaView = todayView || upcomingView;
  const archiveView = view === "archive";
  const todoScopeView = view === "all" || view === "needs_me" || agendaView || archiveView;
  const todoView = todoScopeView && !conversationView;
  const todayBuckets = useMemo(() => todayTodos(mainTodos, bootstrap?.routines ?? [], agendaNow),
    [mainTodos, bootstrap?.routines, agendaNow]);
  const agendaBuckets = useMemo(() => upcomingView ? upcomingTodos(mainTodos, bootstrap?.routines ?? [], agendaNow) : todayBuckets,
    [upcomingView, mainTodos, bootstrap?.routines, agendaNow, todayBuckets]);
  const candidates = view === "needs_me" ? needsMeTodos : archiveView ? archivedTodos
    : agendaView ? mainTodos.filter((todo) => agendaBuckets.has(todo.id))
    : projectScope?.archived ? [...mainTodos, ...archivedTodos] : mainTodos;
  const scopedCandidates = candidates.filter((todo) => matchesScope(todo, scope));
  const todos = todoView ? sortTodos(filterTodos(scopedCandidates, scopedFilters, search, agendaNow),
    archiveView ? "recent" : agendaView || view === "needs_me" ? "priority" : sort, view === "needs_me") : [];
  if (agendaView) {
    todos.sort((a, b) => (agendaBuckets.get(a.id)?.at ?? Infinity) - (agendaBuckets.get(b.id)?.at ?? Infinity));
  }
  const selectedApproval = view === "needs_me"
    ? activeSessions.find((session) => !session.todoId && session.id === selectedApprovalId)
    : undefined;
  const needsMeCount = needsMeTodos.length + standaloneApprovals.length;
  const retainedTodo = view === "needs_me" && retainedApprovalTodo?.id === selectedTodoId
    ? allTodos.find((todo) => todo.id === selectedTodoId)
    : undefined;
  // A paused or triggered follow-up can leave Today while its details are open.
  const previousAgendaTodo = agendaView && selectedTodoId && !agendaBuckets.has(selectedTodoId)
    ? allTodos.find((todo) => todo.id === selectedTodoId)
    : undefined;
  // A daemon restart can move a Todo out of its status-based list while its conversation is open.
  const remoteConversationTodo = window.agenta?.remoteId && todoView && selectedSessionId
    ? allTodos.find((todo) => todo.id === selectedTodoId && matchesScope(todo, scope) && activeSessions.some((session) =>
      session.id === selectedSessionId && session.todoId === todo.id))
    : undefined;
  const selectedRecord = selectedTodoId ? todosById.get(selectedTodoId) : undefined;
  const selectedRow = todos.find((todo) => todo.id === selectedTodoId);
  const selectedParentRow = selectedRecord?.parentId
    ? todos.find((todo) => todo.id === selectedRecord.parentId)
    : undefined;
  const selectedTodo = selectedRow ?? (selectedParentRow ? selectedRecord : undefined) ?? retainedTodo ??
    (previousAgendaTodo ? filterTodos([previousAgendaTodo], scopedFilters, search, agendaNow)[0] : undefined) ??
    remoteConversationTodo;
  const selectedRowId = selectedApproval ? null : (selectedRow ?? selectedParentRow)?.id ?? null;
  useEffect(() => {
    try {
      localStorage.setItem(pinStorageKey, JSON.stringify(pins));
    } catch {
      // Pins can still be used in this window when local storage is unavailable.
    }
  }, [pins]);

  useEffect(() => {
    try {
      localStorage.setItem(layoutStorageKey, layout);
      localStorage.setItem(sortStorageKey, sort);
    } catch {
      // View preferences still work for this window.
    }
  }, [layout, sort]);

  useEffect(() => {
    const updateClock = () => setAgendaNow(new Date());
    const timer = window.setInterval(updateClock, 60_000);
    window.addEventListener("focus", updateClock);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", updateClock);
    };
  }, []);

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

  const { reply, dismissReply } = useDesktopNotifications(approvals, rpc, { bootstrap, onEvent });

  const handleTodoCreated = useEffectEvent((todoId: string) => {
    setCapturedTodoId(todoId);
    if (!bootstrap?.todos.some((todo) => todo.id === todoId)) void refresh().catch(() => {});
  });
  const revealCapturedTodo = useEffectEvent((todo: Todo) => {
    setCapturedTodoId(null);
    openTodoLocation(todo.id, null, todo);
  });
  const capturedTodo = bootstrap?.todos.find((todo) => todo.id === capturedTodoId);
  useEffect(() => {
    if (capturedTodo) revealCapturedTodo(capturedTodo);
  }, [capturedTodo]);
  useEffect(() => {
    if (!registeredProjects) return;
    setPendingProjects((current) => {
      const pending = current.filter((project) => !registeredProjects.some((entry) => entry.id === project.id));
      return pending.length === current.length ? current : pending;
    });
  }, [registeredProjects]);
  const handleOpenView = useEffectEvent((target: AgentaOpenTarget) => {
    if (target.view === "spaces") {
      openCapturedSpaceTodo(target);
    } else if (target.sessionId) {
      if (target.seq) {
        showMessage({ sessionId: target.sessionId, seq: target.seq });
        return;
      }
      const session = activeSessions.find((entry) => entry.id === target.sessionId) ??
        bootstrap?.sessions.find((entry) => entry.id === target.sessionId && isIndependentSession(entry));
      if (session?.todoId) {
        openTodoLocation(session.todoId, session.id, bootstrap?.todos.find((todo) => todo.id === session.todoId));
      } else if (session && target.view === "needs_me") {
        if (navigate("needs_me")) setSelectedApprovalId(session.id);
      } else {
        openStandaloneSessions(target.sessionId, session?.status === "archived" ? "archived" : target.sessionMode);
      }
    } else if (target.view === "sessions") {
      openStandaloneSessions(undefined, target.sessionMode);
    } else {
      navigate(target.view);
    }
  });
  const dialogOpen = Boolean(captureMode || creatingSpace || joiningSpace || projectDialog);
  function focusListSearch(input: HTMLInputElement) {
    const focus = () => {
      if (!input.isConnected) return;
      input.focus();
      input.select();
    };
    if (!input.getClientRects().length || conversationSearch) {
      setConversationSearch(false);
      setShowNarrowDetail(false);
      requestAnimationFrame(focus);
    } else {
      focus();
    }
  }
  const focusTodoSearch = useEffectEvent((event: KeyboardEvent) => {
    if (!todoView || dialogOpen || conversationSearch || sessionPrompt || !searchField.current) return;
    event.preventDefault();
    focusListSearch(searchField.current);
  });
  function openConversationSearch() {
    if (dialogOpen || sessionPrompt) return;
    if (!conversationView) {
      setConversationSearch(true);
      return;
    }
    if (!conversationSearchField.current) return;
    setSessionMenu(undefined);
    focusListSearch(conversationSearchField.current);
  }
  const openCaptureShortcut = useEffectEvent((event: KeyboardEvent) => {
    if (window.agenta?.toggleCapture || dialogOpen || view === "settings") return;
    event.preventDefault();
    openCapture();
  });
  const handleMessage = useEffectEvent((target: MessageTarget) => showMessage(target));
  const handleWindowKey = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.repeat) return;
    if (matchesShortcut(event, captureBinding)) {
      openCaptureShortcut(event);
    } else if (matchesShortcut(event, shortcuts.find)) {
      focusTodoSearch(event);
    } else if (matchesShortcut(event, shortcuts.search)) {
      event.preventDefault();
      openConversationSearch();
    }
  });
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
    const onSearch = (event: KeyboardEvent) => handleWindowKey(event);
    window.addEventListener("agenta:open-message", onMessage);
    window.addEventListener("keydown", onSearch);
    return () => {
      window.removeEventListener("agenta:open-message", onMessage);
      window.removeEventListener("keydown", onSearch);
    };
  }, []);

  if (!bootstrap) return null;

  const defaultGroup = bootstrap.groups.find((group) => group.id === workspaceScope?.defaultGroupId);
  const scopeTitle = workspaceScopeId === temporaryWorkspaceId
    ? t("临时工作区")
    : projectScope ? projectLabels.get(projectScope.id) ?? projectScope.name : workspaceScope?.name ?? groupScope?.name ?? agentScope?.name;
  const todoTitle = view === "needs_me" ? t("需要我") : todayView ? t("今日") : upcomingView ? t("接下来") :
    archiveView ? t("已归档 Todo") : scopeTitle ?? t("全部 Todo");
  const conversationTitle = workspaceView ? scopeTitle ?? t("对话")
    : runningView ? t("运行中的会话") : archivedConversationView ? t("已归档会话") : t("最近对话");
  const standaloneSearch = todoSearchTerms(search);
  const pendingStandalone = view === "needs_me" && !filters.status && !filters.tag && !filters.due
    ? standaloneApprovals.filter((session) =>
      (!scopedFilters.workspaceId || (session.workspaceId ?? temporaryWorkspaceId) === scopedFilters.workspaceId) &&
      matchesAssignee(session.groupId, session.agentId, scopedFilters.groupId) &&
      standaloneSearch.every((term) =>
        `${session.title} ${session.pendingApproval?.title ?? ""}`.normalize("NFKC").toLowerCase().includes(term)))
    : [];
  const draft = conversationSelection && "draft" in conversationSelection ? conversationSelection : null;
  const sessionSelection = conversationSelection && "sessionId" in conversationSelection ? conversationSelection : null;
  const started = sessionSelection?.started;
  const archivedConversations = archivedConversationView ? bootstrap.sessions
    .filter((session) => session.status === "archived" && isIndependentSession(session))
    .sort(compareSessionsByRecency) : [];
  const availableSessions = started && !bootstrap.sessions.some((session) => session.id === started.id)
    ? [started, ...activeSessions] : activeSessions;
  const displayedSessions = archivedConversationView ? archivedConversations : availableSessions;
  const workspaceId = workspaceView ? workspaceScope?.id : undefined;
  const scopedConversations = conversationView ? displayedSessions.filter((session) =>
    (!workspaceView || session.workspaceId === (workspaceId ?? null)) &&
    (!session.todoId || allTodos.some((todo) => todo.id === session.todoId))
  ) : [];
  const conversationRows = recentConversationView ? scopedConversations.filter(isIndependentSession)
    : runningView ? scopedConversations.filter(isRunning) : scopedConversations;
  const titleQuery = conversationQueryText.replace(/^"(.*)"$/s, "$1").normalize("NFKC").toLowerCase();
  const visibleConversationRows = !conversationQueryText ? conversationRows : conversationRows.filter((session) =>
    conversationLink ? session.id === conversationLink.sessionId :
      Boolean(titleQuery) && sessionTitle(session).normalize("NFKC").toLowerCase().includes(titleQuery));
  const sessionsById = new Map(messageHits?.length ? conversationRows.map((session) => [session.id, session]) : []);
  const messageMatches = messageHits?.flatMap<ConversationMessageMatch>(({ sessionId, seq, excerpt }) => {
    const session = sessionsById.get(sessionId);
    return session && seq !== null ? [{ session, seq, excerpt }] : [];
  }) ?? [];
  const conversationResultCount = visibleConversationRows.length + messageMatches.length;
  const searchFeedback = !conversationQueryText ? undefined
    : messageSearchScope && connection !== "online" ? t("连接恢复后可搜索消息")
    : messageSearchScope && messageHits === undefined ? t("正在搜索…")
    : messageHits === null ? t("消息搜索失败")
    : conversationResultCount === 0 ? t("没有匹配的对话") : undefined;
  // Refreshes can move the selected session out of the list before a promotion
  // callback runs. Keep its detail open in the scope where it was selected.
  const selectedConversation = conversationView && sessionSelection
    ? (sessionSelection.scopeId === workspaceScopeId ? displayedSessions : scopedConversations)
      .find((session) => session.id === sessionSelection.sessionId)
    : undefined;
  const linkedTodo = !sessionSelection?.standalone && selectedConversation?.todoId
    ? allTodos.find((todo) => todo.id === selectedConversation.todoId) : undefined;
  const selectedLinkedRow = linkedTodo && conversationRows.find((session) =>
    session.id === selectedLinkedSessionId && session.todoId === linkedTodo.id);
  const detailTodo = conversationView ? linkedTodo : selectedApproval ? undefined : selectedTodo;
  const standaloneSession = selectedApproval ?? (sessionSelection?.standalone || !selectedConversation?.todoId
    ? selectedConversation : undefined);
  const spaceOrigin = standaloneSession && sessionSpaceOrigins[standaloneSession.id];
  const visibleDraft = conversationView && draft;
  const detailKey = standaloneSession?.id ?? (visibleDraft ? `draft-${visibleDraft.draft}` : undefined);
  const menuSession = sessionMenu && visibleConversationRows.find((session) =>
    session.id === sessionMenu.sessionId && isIndependentSession(session));

  function canLeaveSpace() {
    return view !== "spaces" || !spaceDraft.current || window.confirm(t("放弃当前 Todo 草稿？"));
  }

  function navigate(next: View) {
    if (!canLeaveSpace()) return false;
    conversationNavigation.current += 1;
    setSessionMenu(undefined);
    if (todoScopeView) {
      bookmarks.current.set(listKey(view, scope), { filters, search, todoId: selectedTodoId });
    }
    setRetainedApprovalTodo(null);
    setSelectedApprovalId(null);
    setTodoDestinationTab(undefined);
    setView(next);
    setSelectedScope(null);
    setWorkspaceTab("todo");
    setFilters(emptyTodoFilters);
    setSearch("");
    if (view !== "sessions" || next !== "sessions") setConversationQuery("");
    setMessageTarget(undefined);
    setSelectedSessionId(null);
    setShowNarrowDetail(false);
    setConversationSelection((current) => current && "draft" in current ? null : current);
    if (next === "sessions") setSessionMode("standalone");
    return true;
  }

  function browse(next: View, destination: TodoShortcut | null = null) {
    const key = listKey(next, destination);
    if (key === listKey(view, scope)) {
      // A second click on the current destination also works as Back in a narrow window.
      if (narrowBack.current?.getClientRects().length) {
        backToList();
        return;
      }
      if (todoScopeView) return;
    }
    if (!navigate(next)) return;
    setSelectedScope(destination);
    const bookmarked = bookmarks.current.get(key);
    setSearch(bookmarked?.search ?? "");
    setFilters(bookmarked?.filters ?? emptyTodoFilters);
    setSelectedTodoId(bookmarked?.todoId ?? null);
    return { bookmarked };
  }

  function openScope(shortcut: TodoShortcut) {
    const result = browse("all", shortcut);
    if (!result || result.bookmarked) return;
    const includeArchived = shortcut.kind === "project" && projects?.some((project) =>
      project.id === shortcut.id && project.archived);
    const scopedTodos = (includeArchived ? [...mainTodos, ...archivedTodos] : mainTodos)
      .filter((todo) => matchesScope(todo, shortcut));
    setSelectedTodoId((current) => {
      if (scopedTodos.some((todo) => todo.id === current)) return current;
      return (scopedTodos.find((todo) => todo.status !== "done" && todo.status !== "archived")
        ?? scopedTodos.find((todo) => todo.status === "done") ?? scopedTodos[0])?.id ?? null;
    });
  }

  function setSpaceDraft(value: boolean) {
    spaceDraft.current = value;
  }

  function selectSpaceTodo(id: string, todoId: string) {
    const key = spaceBookmarkKey(id, spaceBookmarkProjectId);
    setSpaceTodoBookmarks((current) => ({ ...current, [key]: todoId }));
  }

  function openSpace(id: string, projectId?: string, todoId?: string) {
    const targetProject = projectId ?? spaceProjectIndex[id]?.defaultProjectId;
    if (view === "spaces" && activeSpaceId === id && spaceBookmarkProjectId === targetProject && todoId === undefined) {
      setSpaceManagement(undefined);
      return;
    }
    if (!navigate("spaces")) return;
    spaceDraft.current = false;
    setSpaceId(id);
    setSpaceProjectId(projectId);
    setSpaceManagement(undefined);
    if (todoId !== undefined) {
      const key = spaceBookmarkKey(id, targetProject);
      setSpaceTodoBookmarks((current) => ({ ...current, [key]: todoId }));
    }
  }

  function openSpaceManagement(id: string) {
    if (view !== "spaces" || activeSpaceId !== id) {
      if (!navigate("spaces")) return;
      spaceDraft.current = false;
      setSpaceId(id);
      setSpaceProjectId(undefined);
    }
    setSpaceManagement("members");
  }

  function openCapturedSpaceTodo(target: AgentaSharedTodoTarget) {
    setSpaceListRequest((current) => current + 1);
    openSpace(target.spaceId, target.projectId, target.todoId);
    toast(t("已保存到「{0} / {1}」。", target.spaceName, target.projectName), "success");
  }

  function openSpaceSession(id: string, origin: SpaceTodoLocation) {
    if (openStandaloneSessions(id)) {
      setSessionSpaceOrigins((current) => ({
        ...current, [id]: { ...origin, projectId: origin.projectId ?? spaceBookmarkProjectId },
      }));
    }
  }

  function spaceResultDraft(spaceId: string, runId: string): WorkerResultDraft {
    const key = `${spaceId}/${runId}`;
    return {
      read: () => spaceResultDrafts.current.get(key),
      write: (value) => {
        if (value) spaceResultDrafts.current.set(key, value);
        else spaceResultDrafts.current.delete(key);
      },
    };
  }

  function openSettings(tab?: typeof settingsTab, workspaceId?: string, groupId?: string) {
    if (!canLeaveSpace()) return;
    if (view !== "settings") viewBeforeSettings.current = view;
    if (tab) setSettingsTab(tab);
    setSettingsWorkspaceId(workspaceId ?? workspaceScope?.id);
    setSettingsGroupId(groupId);
    setWorkerAgentId(undefined);
    setView("settings");
  }

  function openManagementSession(session: Session) {
    if (session.todoId) {
      const todo = bootstrap?.todos.find((entry) => entry.id === session.todoId);
      if (todo) {
        openTodoLocation(todo.id, session.id, todo);
        return;
      }
    }
    openStandaloneSessions(
      session.id,
      session.status === "archived" && isIndependentSession(session) ? "archived" : "standalone",
    );
  }

  function openAttentionWorker(agentId: string) {
    openSettings("agents");
    setWorkerAgentId(agentId);
  }

  function manageScope(kind: TodoShortcut["kind"]) {
    openSettings(kind === "workspace" ? "workspaces" : kind === "agent" ? "agents" : "groups");
  }

  function togglePin(shortcut: TodoShortcut) {
    setPins((current) => {
      const matches = (pin: TodoShortcut) => pin.kind === shortcut.kind && pin.id === shortcut.id;
      return current.some(matches) ? current.filter((pin) => !matches(pin)) : [...current, shortcut];
    });
  }

  function selectTodo(todo: Todo, sessionId?: string) {
    setRetainedApprovalTodo(null);
    setSelectedApprovalId(null);
    setTodoDestinationTab(undefined);
    if (sessionId) {
      focusTodo(todo.id, sessionId);
      return;
    }
    setShowNarrowDetail(true);
    if (selectedTodoId === todo.id) {
      requestConversation(todo.id);
    } else {
      setSelectedTodoId(todo.id);
      setSelectedSessionId(null);
    }
  }

  function focusTodo(todoId: string, sessionId: string | null, tab?: TodoDestinationTab) {
    setShowNarrowDetail(true);
    setSelectedTodoId(todoId);
    setTodoDestinationTab(tab);
    setSelectedSessionId(sessionId);
    requestConversation();
  }

  function openTodoLocation(todoId: string, sessionId: string | null, todo?: Todo, tab?: TodoDestinationTab) {
    const anchor = todo && todoListAnchor(todo, todosById);
    if (!navigate(anchor?.status === "archived" ? "archive" : "all")) return false;
    if (anchor?.status !== "archived") setSelectedScope(todoDestination(anchor));
    focusTodo(todoId, sessionId, tab);
    return true;
  }

  function openTodoFromConversation(todo: Todo, sessionId: string) {
    const anchor = todoListAnchor(todo, todosById);
    const nextScope = anchor.status === "archived" ? null
      : todoDestination(anchor) ?? (workspaceScopeId && matchesScope(anchor, scope) ? scope : null);
    if (!navigate(anchor.status === "archived" ? "archive" : "all")) return;
    setSelectedScope(nextScope);
    setConversationSelection({ sessionId, scopeId: nextScope?.id, standalone: false });
    setSelectedLinkedSessionId(sessionId);
    focusTodo(todo.id, sessionId);
  }

  function openCreatedTodo(todo: Todo) {
    if (todo.status === "archived") {
      openTodoLocation(todo.id, null, todo);
      return;
    }
    const destination = todoDestination(todo) ?? (todoScopeView && matchesScope(todo, scope) ? scope : null);
    if (view !== "all" || listKey(view, destination) !== listKey(view, scope)) {
      if (!navigate("all")) return;
      setSelectedScope(destination);
    }
    setWorkspaceTab("todo");
    setSearch("");
    setFilters(emptyTodoFilters);
    selectTodo(todo);
  }

  function openStandaloneSessions(sessionId?: string, mode: typeof sessionMode = "standalone") {
    if (!navigate("sessions")) return false;
    setShowNarrowDetail(Boolean(sessionId));
    setSessionMode(mode);
    setConversationSelection(sessionId ? { sessionId, standalone: true } : null);
    setSelectedLinkedSessionId(sessionId ?? null);
    requestConversation();
    return true;
  }

  function openWorkActivity(item: WorkActivityItem, kind: WorkActivityKind) {
    if (item.todoId) {
      const todo = todosById.get(item.todoId);
      if (!todo) return;
      const tab = kind === "followup" ? "followups"
        : kind === "results" && todo.status === "done" && todo.completionUnread ? "overview" : undefined;
      openTodoLocation(todo.id, item.sessionId ?? null, todo, tab);
    } else if (item.sessionId) {
      openStandaloneSessions(item.sessionId);
    }
  }

  function showMessage(target: MessageTarget) {
    const session = bootstrap?.sessions.find((entry) => entry.id === target.sessionId);
    if (!session || (session.status === "archived" && !isIndependentSession(session))) {
      toast(t("找不到这段对话，可能已归档"), "warning");
      return;
    }
    const todo = bootstrap?.todos.find((entry) => entry.id === session.todoId);
    if (todo) {
      if (!openTodoLocation(todo.id, session.id, todo)) return;
    } else if (!openStandaloneSessions(session.id, session.status === "archived" ? "archived" : "standalone")) {
      return;
    }
    setMessageTarget((current) => ({ ...target, request: (current?.request ?? 0) + 1 }));
  }

  function openForkedConversation(session: Session) {
    if (openStandaloneSessions(session.id)) {
      setConversationSelection({ sessionId: session.id, standalone: true, started: session });
    }
  }

  function openNewConversation(inWorkspace: boolean) {
    if (inWorkspace) setWorkspaceTab("sessions");
    else if (!navigate("sessions")) return;
    conversationNavigation.current += 1;
    draftRequest.current += 1;
    setShowNarrowDetail(true);
    setConversationSelection({ draft: draftRequest.current });
  }

  function selectConversation(session: Session, seq?: number) {
    conversationNavigation.current += 1;
    setMessageTarget((current) => seq === undefined ? undefined :
      { sessionId: session.id, seq, request: (current?.request ?? 0) + 1 });
    setShowNarrowDetail(true);
    setConversationSelection({ sessionId: session.id, scopeId: workspaceScopeId, standalone: !session.todoId });
    setSelectedLinkedSessionId(session.id);
    requestConversation();
  }

  async function runSessionAction(session: Session, action: SessionRowAction, name?: string, stopActive = false) {
    if (sessionActionLock.current || connection !== "online") return false;
    sessionActionLock.current = true;
    setSessionActionBusy(true);
    const navigation = conversationNavigation.current;
    const params = { sessionId: session.id };

    function forgetSelection() {
      setConversationSelection((current) => current && "sessionId" in current && current.sessionId === session.id ? null : current);
      setSelectedLinkedSessionId((current) => current === session.id ? null : current);
      if (selectedConversation?.id === session.id) setShowNarrowDetail(false);
    }

    try {
      switch (action) {
        case "project": {
          const project = await rpc<Project>("session.promoteProject", { ...params, name });
          setPendingProjects((current) => [...current.filter((entry) => entry.id !== project.id), project]);
          toast(t("已在个人空间创建项目「{0}」", project.name), "success");
          break;
        }
        case "todo": {
          const todo = await rpc<Todo>("session.promote", params);
          if (navigation === conversationNavigation.current) openTodoFromConversation(todo, session.id);
          toast(t("已升级成 Todo"), "success");
          break;
        }
        case "copy": {
          const copy = await rpc<Session>("session.copy", params);
          if (navigation === conversationNavigation.current) openForkedConversation(copy);
          toast(t("已复制会话"), "success");
          break;
        }
        case "restore": {
          const restored = await rpc<Session>("session.restore", params);
          if (navigation === conversationNavigation.current) openForkedConversation(restored);
          toast(t("已恢复会话"), "success");
          break;
        }
        case "archive":
          await rpc<Session>("session.archive", { ...params, stopActive } satisfies ArchiveSessionParams);
          if (navigation === conversationNavigation.current) forgetSelection();
          toast(t("会话已归档"), "success");
          break;
        case "delete":
          await rpc("session.delete", params);
          if (navigation === conversationNavigation.current) forgetSelection();
          toast(t("已删除会话"), "success");
          return true;
        default: {
          const update = action === "rename" ? { type: action, title: name ?? "" } as const : { type: action };
          await rpc<Session>("session.updateSidebar", { ...params, action: update } satisfies UpdateSessionSidebarParams);
          return true;
        }
      }
      void refresh().catch(() => {});
      return true;
    } catch {
      // The RPC shows the error.
      return false;
    } finally {
      sessionActionLock.current = false;
      setSessionActionBusy(false);
    }
  }

  function selectSessionAction(session: Session, action: SessionRowAction, origin: HTMLButtonElement) {
    if (action === "project" || action === "rename" || action === "delete" ||
      (action === "archive" && sessionTurnActive(session))) {
      setSessionPrompt({ session, kind: action, origin });
    } else {
      void runSessionAction(session, action);
    }
  }

  function onConversationStarted(session: Session) {
    if (!draft) return;
    const scopeId = workspaceView ? session.workspaceId ?? temporaryWorkspaceId : undefined;
    if (scopeId && scopeId !== workspaceScopeId) {
      setSelectedScope({ kind: "workspace", id: scopeId });
      setConversationQuery("");
    }
    setConversationSelection((current) => current === draft ? {
      sessionId: session.id, scopeId, standalone: true, started: session,
    } : current);
  }

  function openSessionProject(workspace: Workspace, sessionId: string) {
    navigate("all");
    setShowNarrowDetail(true);
    setSelectedScope({ kind: "workspace", id: workspace.id });
    setWorkspaceTab("sessions");
    const session = activeSessions.find((entry) => entry.id === sessionId);
    setConversationSelection({ sessionId, scopeId: workspace.id, standalone: !session?.todoId });
    setSelectedLinkedSessionId(sessionId);
    requestConversation();
  }

  function retainTodoForDecision(todoId: string | null) {
    // A decision can remove the selected Todo from Needs Me before its RPC returns.
    const retention = view === "needs_me" && selectedTodo && selectedTodo.id === todoId && !retainedApprovalTodo
      ? { id: selectedTodo.id }
      : null;
    if (retention) setRetainedApprovalTodo(retention);
    return () => setRetainedApprovalTodo((current) => current === retention ? null : current);
  }

  async function approve(
    session: Session,
    approvalId: string,
    decision: string,
    content?: Record<string, unknown>,
  ) {
    const revertSelection = retainTodoForDecision(session.todoId);
    try {
      await rpc("session.approve", {
        sessionId: session.id,
        approvalId,
        decision,
        ...(content !== undefined ? { content } : {}),
      });
    } catch (error) {
      revertSelection();
      throw error;
    }
    await refresh().catch(() => {});
    return true;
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

  function openCapture(origin = document.activeElement) {
    if (window.agenta?.toggleCapture) {
      window.agenta.toggleCapture();
    } else {
      captureTrigger.current = origin instanceof HTMLElement ? origin : null;
      setCaptureMode("capture");
    }
  }

  function openLinkedTodo(todo: Todo, sessionId?: string) {
    const matchesArchive = archiveView === (todo.status === "archived");
    if (todos.some((entry) => entry.id === todo.parentId || (matchesArchive && entry.id === todo.id))) {
      selectTodo(todo, sessionId);
    } else {
      openTodoLocation(todo.id, sessionId ?? null, todo);
    }
  }

  function backToList() {
    setShowNarrowDetail(false);
    requestAnimationFrame(() => {
      const target = document.querySelector<HTMLElement>(
        ".list-pane button[aria-current='true']",
      ) ?? searchField.current ?? conversationSearchField.current;
      target?.focus();
    });
  }

  const detailOpen = Boolean(detailTodo || detailKey);
  const filtered = todoSearchTerms(search).length > 0 || Object.values(filters).some(Boolean);
  const firstTodo = view === "needs_me" && !filtered && bootstrap.todos.length === 0 && bootstrap.inbox.length === 0;
  const empty = <EmptyState icon="tasks" title={t(filtered ? "没有匹配的 Todo" :
    archiveView ? "还没有归档的 Todo" : todayView ? "今天没有安排、到期或跟进事项" :
    upcomingView ? "接下来没有安排、到期或跟进事项" :
      view === "needs_me" && !firstTodo ? "暂时没有需要处理的个人事项" : "还没有 Todo")}
    action={filtered ? <button type="button" className="ghost-button" onClick={() => {
      setFilters(emptyTodoFilters);
      setSearch("");
      setRetainedApprovalTodo(null);
      searchField.current?.focus();
    }}>{t("清除搜索和筛选")}</button> : firstTodo ? (
      <button type="button" className="primary-button" onClick={(event) => openCapture(event.currentTarget)}>{t("记一条待办")}</button>
    ) : undefined} />;

  const todoListProps = {
    bootstrap, nextSteps, unreadTodoResults, draftTodoIds: draftTargets.todoIds,
    needsMeView: view === "needs_me", archiveView,
    agendaBuckets: agendaView ? agendaBuckets : undefined, upcomingView, empty,
    selectedTodoId: selectedRowId, onSelect: selectTodo,
  };
  const todoRows = layout === "list" || view !== "all" ? (
    <TodoList {...todoListProps} todos={todos} />
  ) : (
    <TodoBoard todos={todos} layout={layout} nextSteps={nextSteps} unreadTodoResults={unreadTodoResults}
      draftTodoIds={draftTargets.todoIds} closureBlocks={closureBlocks} selectedTodoId={selectedRowId}
      empty={empty} onSelect={selectTodo} />
  );
  const listTitle = conversationView ? conversationTitle : todoTitle;
  const online = connection === "online";
  const listCount = conversationView ? conversationResultCount : todos.length + pendingStandalone.length;
  const searchButton = (
    <button type="button" className="titlebar-search" onClick={openConversationSearch}
      aria-label={t("搜索对话与消息")} aria-keyshortcuts={shortcutAria(shortcuts.search)}
      data-tooltip={t("搜索对话与消息")} data-tooltip-detail={shortcuts.search ? shortcutLabel(shortcuts.search) : undefined}>
      <Search size={15} strokeWidth={1.85} aria-hidden="true" />
    </button>
  );
  const quickCapture = view !== "settings" ? (
    <button className="titlebar-capture main-capture" type="button" aria-keyshortcuts={shortcutAria(captureBinding)}
      onClick={(event) => openCapture(event.currentTarget)}>
      <Plus size={14} strokeWidth={1.85} aria-hidden="true" />
      {t(view === "spaces" ? "个人快速录入" : "快速录入")}
      {captureBinding ? <kbd aria-hidden="true">{shortcutLabel(captureBinding)}</kbd> : null}
    </button>
  ) : null;
  const workActivity = activity.results.length > 0 || activity.followup.length > 0 ? (
    <WorkActivity
      entries={activity}
      onSelect={openWorkActivity}
      replyLabel={reply && activeSessions.some((s) => s.id === reply.sessionId && s.unread) ? reply.label : undefined}
      onDismissReply={dismissReply}
    />
  ) : null;

  const boardLayoutActive = Boolean(todoView && view === "all" && layout === "board");
  const hasVisibleListPane = Boolean(todoView || conversationView);
  const mainContainerWidth = () => mainRef.current?.getBoundingClientRect().width;
  const measureSidebar = () => mainRef.current?.querySelector<HTMLElement>(":scope > .sidebar")?.getBoundingClientRect().width;
  const measureListPane = () => mainRef.current?.querySelector<HTMLElement>(":scope > .list-pane")?.getBoundingClientRect().width;
  const measureDetailPane = () => mainRef.current?.querySelector<HTMLElement>(":scope > .detail-pane")?.getBoundingClientRect().width;
  const appMainStyle = {
    ...(paneWidths.sidebar !== undefined ? { "--sidebar-user-width": `${paneWidths.sidebar}px` } : {}),
    ...(paneWidths.list !== undefined ? { "--list-pane-user-width": `${paneWidths.list}px` } : {}),
    ...(paneWidths.boardDetail !== undefined ? { "--board-detail-user-width": `${paneWidths.boardDetail}px` } : {}),
  } as CSSProperties;

  return (
    <EnvironmentFrame toolbar={{ inert: dialogOpen, search: searchButton, quickCapture, activity: workActivity }}>
      <div ref={mainRef}
        className={`app-main${todoView || conversationView ? " todo-main" : view === "inbox" ? " inbox-main" : ""}`}
        style={appMainStyle}
        data-board-detail-resized={boardLayoutActive && paneWidths.boardDetail !== undefined ? "" : undefined}
        data-agenda-panel={todoView || conversationView ? showNarrowDetail && detailOpen ? "detail" : "list" : undefined}
        inert={dialogOpen}>
        <Sidebar
          bootstrap={bootstrap}
          view={view}
          scope={scope}
          pins={pins}
          showSidebarGroups={showSidebarGroups}
          showSidebarAgents={showSidebarAgents}
          projects={projects}
          projectLabels={projectLabels}
          onNewProject={(trigger) => {
            if (!canLeaveSpace()) return;
            projectTrigger.current = trigger;
            setProjectDialog("new");
          }}
          spaces={spaces}
          spaceProjects={Object.fromEntries(Object.entries(spaceProjectIndex).map(([id, entry]) =>
            [id, entry && (entry.projects?.filter((project) => !project.archived) ?? [{ name: t("共享待办") }])]))}
          activeSpaceId={activeSpaceId}
          activeSpaceProjectId={spaceBookmarkProjectId}
          managingSpaceId={spaceManagement === "members" ? activeSpaceId : undefined}
          spaceListStatus={spaceListStatus}
          onManageSpace={openSpaceManagement}
          onSpaceProject={openSpace}
          onJoinSpace={(trigger) => {
            if (!canLeaveSpace()) return;
            joinSpaceTrigger.current = trigger;
            setJoiningSpace(true);
          }}
          onNewSpace={(trigger) => {
            if (!canLeaveSpace()) return;
            createSpaceTrigger.current = trigger;
            setCreatingSpace(true);
          }}
          onRefreshSpaces={() => setSpaceListRequest((current) => current + 1)}
          inboxCount={inboxCount}
          needsMeCount={needsMeCount}
          todayCount={todayBuckets.size}
          getActivity={(target) => {
            const row = sidebarActivity.get(typeof target === "string" ? target : listKey("all", target));
            return !online && row?.running
              ? {
                  results: row.results,
                  resultsCount: row.resultsCount,
                  followup: row.followup,
                  followupCount: row.followupCount,
                  draft: row.draft,
                  draftCount: row.draftCount,
                }
              : row;
          }}
          connected={online}
          onView={browse}
          onShortcut={openScope}
          onPin={togglePin}
          onManage={manageScope}
          onOpenSettings={openSettings}
          settingsMenu={view === "settings" ? (
            <nav className="side-nav settings-nav" aria-label={t("设置分类")}>
              <button className="settings-back" onClick={() => {
                setView(viewBeforeSettings.current);
                requestAnimationFrame(() => {
                  const directory = settingsWorkspaceId && projectScope
                    ? document.querySelector<HTMLButtonElement>(".project-directory-link") : null;
                  const origin = directory ?? document.querySelector<HTMLButtonElement>(".side-nav [aria-current='page']")
                    ?? document.querySelector<HTMLButtonElement>(".side-settings");
                  origin?.focus();
                });
              }}>
                <span aria-hidden="true">←</span>
                {t("返回")}
              </button>
              <div className="settings-nav-heading">{t("设置")}</div>
              {settingsTabs.map((tab) => (
                <button
                  key={tab.id}
                  className="settings-nav-item"
                  aria-current={settingsTab === tab.id ? "page" : undefined}
                  onClick={() => {
                    setSettingsGroupId(undefined);
                    setSettingsTab(tab.id);
                  }}
                >
                  <span className="side-icon" data-icon={tab.icon} aria-hidden="true" />
                  <span>{t(tab.label)}</span>
                </button>
              ))}
            </nav>
          ) : undefined}
        />
        <PaneResizer
          className="pane-resizer-sidebar"
          label={t("调整侧边栏宽度")}
          value={paneWidths.sidebar ?? SIDEBAR_DEFAULT_WIDTH}
          min={SIDEBAR_MIN_WIDTH}
          max={SIDEBAR_MAX_WIDTH}
          measure={measureSidebar}
          onResize={(next) => {
            const activeList = hasVisibleListPane && !boardLayoutActive
              ? (measureListPane() ?? paneWidths.list ?? LIST_DEFAULT_WIDTH)
              : 0;
            const clamped = clampSidebarWidth(next, mainContainerWidth(), activeList);
            setPaneWidths((prev) => ({ ...prev, sidebar: clamped }));
          }}
          onReset={() => setPaneWidths((prev) => ({ ...prev, sidebar: undefined }))}
        />

        {view === "inbox" ? <InboxView onOpenTodo={openCreatedTodo} /> : null}
        {view === "spaces" ? <SpacesView key={activeSpaceId ?? spaceId}
          summary={activeSpace || undefined} listStatus={spaceListStatus} spaceId={spaceId}
          projectId={spaceProjectId} onSelectProject={openSpace}
          management={spaceManagement} onManagementChange={setSpaceManagement}
          onSpaceSnapshot={rememberSpaceProjects}
          todoId={spaceTodoId}
          onSelectTodo={selectSpaceTodo}
          resultDraftForRun={spaceResultDraft}
          onDraftChange={setSpaceDraft} onOpenSession={openSpaceSession} /> : null}
        {view === "settings" ? (
          settingsTab === "runtimes" ? <RuntimesView />
            : settingsTab === "agents" ? (
              <AgentsView
                initialWorkerAgentId={workerAgentId}
                onOpenSession={openStandaloneSessions}
                onOpenGroup={(groupId) => openSettings("groups", undefined, groupId)}
                onOpenRemovalSession={openManagementSession}
              />
            )
            : settingsTab === "groups" ? (
              <GroupsView
                initialGroupId={settingsGroupId}
                onOpenRemovalSession={openManagementSession}
              />
            )
            : settingsTab === "memories" ? <MemoriesView onOpenTodo={openCreatedTodo} />
            : settingsTab === "workspaces" ? <WorkspacesView initialWorkspaceId={settingsWorkspaceId} />
            : settingsTab === "routines" ? <RoutinesView onOpenTodo={openCreatedTodo} />
            : settingsTab === "backgroundLimits" ? <BackgroundLimitsSettings />
            : settingsTab === "appearance" ? <AppearanceSettings />
            : settingsTab === "shortcuts" ? <ShortcutsSettings nativeCapture={nativeCapture} onCaptureChange={setNativeCapture} />
            : <SettingsView key={settingsTab} section={settingsTab} />
        ) : null}
        {todoView || conversationView ? (
          <>
            <section className={`list-pane${todoView && view === "all" && layout === "board" ? " board-pane" : ""}`}>
              <header className={todoView ? "list-pane-header todo-list-controls" : "list-pane-header"}>
                <div className="list-header">
                  <div className="list-identity">
                    <div className="list-title-line">
                      {recentConversationView || archivedConversationView ? (
                        <h2 className="conversation-list-mode-heading" data-tooltip={listTitle} data-tooltip-overflow="" aria-label={listTitle}>
                          <ChoiceSelect className="conversation-list-mode" aria-label={t("对话列表")}
                            value={archivedConversationView ? "archived" : "standalone"}
                            options={[
                              { value: "standalone", label: t("最近对话") },
                              { value: "archived", label: t("已归档会话") },
                            ]}
                            onChange={(mode) => openStandaloneSessions(undefined, mode)} />
                        </h2>
                      ) : <h2 data-tooltip={listTitle} data-tooltip-overflow="">{listTitle}</h2>}
                      <span className="list-count">{t("{0} 项", listCount)}</span>
                    </div>
                    {projectScope ? (
                      <div className="list-context project-list-context">
                        <button type="button" className="list-context-link" onClick={(event) => {
                          projectTrigger.current = event.currentTarget;
                          setProjectDialog(projectScope);
                        }}>
                          {t("项目设置")}
                        </button>
                        {projectWorkspace ? (
                          <button type="button" className="list-context-link project-directory-link"
                            aria-label={t("管理执行目录 {0}", projectWorkspace.path)} data-tooltip={projectWorkspace.path}
                            onClick={() => openSettings("workspaces", projectWorkspace.id)}>{projectWorkspace.path}</button>
                        ) : <span className="project-directory-label">
                          {t(projectScope.workspaceId ? "当前工作区不可用" : "未关联执行目录")}
                        </span>}
                      </div>
                    ) : workspaceScope ? (
                      <div className="list-context">
                        <button className="list-context-link" onClick={() => manageScope("workspace")}>
                          {projects ? t("执行目录") : defaultGroup ? t("默认小组 · ") + defaultGroup.name : t("设置默认小组")}
                        </button>
                      </div>
                    ) : null}
                  </div>
                  {!archiveView && !projectScope?.archived ? <button className="list-create-action" type="button"
                    disabled={awaitingProjectScope} aria-haspopup={todoView ? "dialog" : undefined}
                    onClick={(event) => {
                      if (todoView) {
                        captureTrigger.current = event.currentTarget;
                        setCaptureMode("todo");
                      } else openNewConversation(workspaceView);
                    }}>
                    <ComposeIcon />
                    {t(todoView ? "新建 Todo" : "新对话")}
                  </button> : null}
                </div>
                {awaitingProjectScope ? <p className="settings-row-meta" role="status">
                  {t("项目已保存，等待同步。")}{" "}
                  <button type="button" className="list-context-link" disabled={connection !== "online"}
                    onClick={() => void refresh().catch(() => {})}>{t("刷新")}</button>
                </p> : null}
                {workspaceView ? (
                  <div className="list-toolbar">
                    <div className="todo-layout-switch workspace-view-switch" role="group" aria-label={t("工作区视图")}>
                      <button type="button" aria-pressed={workspaceTab === "todo"} onClick={() => setWorkspaceTab("todo")}>
                        Todo
                      </button>
                      <button type="button" aria-pressed={workspaceTab === "sessions"} onClick={() => {
                        setWorkspaceTab("sessions");
                        requestConversation();
                      }}>
                        {t("对话")}
                      </button>
                    </div>
                  </div>
                ) : null}
                {conversationView ? (
                  <div className="list-toolbar">
                    <SearchField className="list-search conversation-list-search" inputRef={conversationSearchField}
                      label={t(archivedConversationView ? "搜索对话标题" : "搜索对话与消息")}
                      value={conversationQuery} clearOnEscape keyShortcuts={[shortcutAria(shortcuts.search), "ArrowDown"].filter(Boolean).join(" ")}
                      onChange={(value) => {
                        setSessionMenu(undefined);
                        setConversationQuery(value);
                      }}
                      onInputKeyDown={(event) => {
                        if (event.key !== "ArrowDown" && event.key !== "Enter") return;
                        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
                        const row = event.currentTarget.closest(".list-pane")
                          ?.querySelector<HTMLButtonElement>(".list-scroll button[data-conversation-nav]:not([hidden])");
                        if (!row) return;
                        event.preventDefault();
                        row.focus();
                        if (event.key === "Enter") row.click();
                      }}>
                      <span className="list-search-icon" aria-hidden="true" />
                      {!conversationQuery && shortcuts.search ? <kbd aria-hidden="true">{shortcutLabel(shortcuts.search)}</kbd> : null}
                    </SearchField>
                  </div>
                ) : null}
                {todoView ? (
                  <>
                    <div className="list-toolbar todo-search-row">
                      <SearchField className="list-search agenda-list-search" inputRef={searchField}
                        label={t("搜索 Todo")} clearLabel={t("清除 Todo 搜索")} value={search}
                        clearOnEscape keyShortcuts={[shortcutAria(shortcuts.find), "ArrowDown"].filter(Boolean).join(" ")}
                        onChange={(value) => {
                          setRetainedApprovalTodo(null);
                          setSearch(value);
                        }}
                        onInputKeyDown={(event) => {
                          if (event.key !== "ArrowDown" || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
                          const row = event.currentTarget.closest(".list-pane")
                            ?.querySelector<HTMLButtonElement>("button.todo-row[data-todo-id]");
                          if (row) {
                            event.preventDefault();
                            row.focus();
                          }
                        }}
                      >
                        <span className="list-search-icon" aria-hidden="true" />
                      </SearchField>
                      {view === "all" ? <TodoLayoutSwitch layout={layout} onChange={setLayout} /> : null}
                    </div>
                    <TodoFilters
                      bootstrap={bootstrap}
                      filters={filters}
                      scope={scope}
                      candidates={scopedCandidates}
                      resultCount={todos.length}
                      showStatus={!archiveView && view !== "needs_me"}
                      showDue={!agendaView && !archiveView}
                      sort={view === "all" ? sort : undefined}
                      onSort={setSort}
                      onChange={(next) => {
                        setRetainedApprovalTodo(null);
                        setFilters(next);
                      }}
                    />
                  </>
                ) : null}
              </header>
              {conversationView ? (
                <div className="list-scroll" onKeyDown={(event) => {
                  if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return;
                  if (event.key === "Escape" && conversationQuery) {
                    event.preventDefault();
                    event.stopPropagation();
                    setConversationQuery("");
                    conversationSearchField.current?.focus();
                    return;
                  }
                  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
                  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
                  const rows = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button[data-conversation-nav]:not([hidden])")];
                  const index = rows.findIndex((row) => row === event.target);
                  if (index < 0) return;
                  const next = event.key === "ArrowDown" ? rows[index + 1] :
                    rows[index - 1] ?? conversationSearchField.current;
                  if (!next) return;
                  event.preventDefault();
                  next.focus();
                }}>
                  <ConversationList
                    sessions={visibleConversationRows}
                    messages={messageMatches}
                    selectedSessionId={selectedLinkedRow?.id ?? selectedConversation?.id}
                    selectedMessage={messageTarget}
                    linkSeq={conversationLink?.seq}
                    workspaces={workspaceView ? undefined : bootstrap.workspaces}
                    draftSessionIds={draftTargets.sessionIds}
                    sessionFollowups={conversationFollowups}
                    onSelect={selectConversation}
                    onSessionMenu={setSessionMenu}
                    onSessionAction={(session, action, origin) => selectSessionAction(session, action, origin)}
                    sessionActionsDisabled={connection !== "online" || sessionActionBusy}
                    groupPinned={organizeConversations && !conversationQueryText}
                    emptyTitle={conversationQueryText ? undefined :
                      t(runningView ? "没有运行中的会话" : archivedConversationView ? "没有已归档的会话" : "还没有对话")}
                  />
                  {searchFeedback ? <p className="conversation-search-feedback" role="status">{searchFeedback}</p> : null}
                </div>
              ) : view === "needs_me" ? (
                <div className="list-scroll">
                  <ConversationList
                    sessions={pendingStandalone}
                    selectedSessionId={selectedApproval?.id}
                    workspaces={bootstrap.workspaces}
                    draftSessionIds={draftTargets.sessionIds}
                    sessionFollowups={conversationFollowups}
                    onSelect={(session) => {
                      setSelectedApprovalId(session.id);
                      setShowNarrowDetail(true);
                    }}
                    heading={t("待批准的对话")}
                  />
                  {todos.length > 0 || pendingStandalone.length === 0 ? todoRows : null}
                  <SpaceAttention spaces={spaces} onOpenTodo={openSpace} onOpenWorker={openAttentionWorker} />
                </div>
              ) : agendaView ? (
                <div className="list-scroll">
                  {spaces.length > 0 || spaceListStatus === "error" ? (
                    <SpaceAgenda key={view} spaces={spaces} spaceListStatus={spaceListStatus} now={agendaNow}
                      upcoming={upcomingView} onOpenTodo={openSpace}
                      onReloadSpaces={() => setSpaceListRequest((current) => current + 1)} />
                  ) : null}
                  {todoRows}
                </div>
              ) : todoRows}
            </section>

            {boardLayoutActive ? (
              detailTodo ? (
                <PaneResizer
                  className="pane-resizer-list"
                  label={t("调整详情面板宽度")}
                  direction={-1}
                  value={paneWidths.boardDetail ?? BOARD_DETAIL_DEFAULT_WIDTH}
                  min={BOARD_DETAIL_MIN_WIDTH}
                  max={BOARD_DETAIL_MAX_WIDTH}
                  measure={measureDetailPane}
                  onResize={(next) => {
                    const sidebarW = measureSidebar() ?? paneWidths.sidebar ?? SIDEBAR_DEFAULT_WIDTH;
                    const clamped = clampBoardDetailWidth(next, mainContainerWidth(), sidebarW);
                    setPaneWidths((prev) => ({ ...prev, boardDetail: clamped }));
                  }}
                  onReset={() => setPaneWidths((prev) => ({ ...prev, boardDetail: undefined }))}
                />
              ) : null
            ) : (
              <PaneResizer
                className="pane-resizer-list"
                label={t("调整列表宽度")}
                value={paneWidths.list ?? LIST_DEFAULT_WIDTH}
                min={LIST_MIN_WIDTH}
                max={LIST_MAX_WIDTH}
                measure={measureListPane}
                onResize={(next) => {
                  const sidebarW = measureSidebar() ?? paneWidths.sidebar ?? SIDEBAR_DEFAULT_WIDTH;
                  const clamped = clampListWidth(next, mainContainerWidth(), sidebarW);
                  setPaneWidths((prev) => ({ ...prev, list: clamped }));
                }}
                onReset={() => setPaneWidths((prev) => ({ ...prev, list: undefined }))}
              />
            )}

            {detailOpen ? <div className="agenda-narrow-back">
              <button type="button" className="navigation-back" ref={narrowBack} onClick={backToList}>
                <ChevronLeft size={15} aria-hidden="true" />{t("返回列表")}
              </button>
              <span data-tooltip={listTitle} data-tooltip-overflow="">{listTitle}</span>
            </div> : null}
            {detailTodo ? (
              <TodoDetail
                key={detailTodo.id}
                todo={detailTodo}
                requestedTab={linkedTodo ? undefined : todoDestinationTab}
                nextStep={nextSteps.get(detailTodo.id)}
                selectedSessionId={linkedTodo ? selectedLinkedSessionId : selectedSessionId}
                setSelectedSessionId={linkedTodo ? setSelectedLinkedSessionId : setSelectedSessionId}
                conversationRequest={conversationRequest.id}
                followNextStep={!linkedTodo && conversationRequest.reselectedTodoId === detailTodo.id}
                onApprove={approve}
                onResolveAction={resolveAction}
                onSessionProject={openSessionProject}
                messageTarget={messageTarget}
                onForkedConversation={openForkedConversation}
                onOpenTodo={openLinkedTodo}
                onOpenSharedCopy={openSpace}
                onManageMemories={() => openSettings("memories")}
              />
            ) : detailKey ? (
              <StandaloneChat
                onContinued={openForkedConversation}
                key={detailKey}
                session={standaloneSession}
                onCloseConversation={conversationView && standaloneSession ? () => {
                  setConversationSelection(null);
                  setMessageTarget(undefined);
                  backToList();
                } : undefined}
                independent={!standaloneSession || (!spaceOrigin && isIndependentSession(standaloneSession))}
                workspaceId={visibleDraft ? workspaceId : undefined}
                groupId={visibleDraft ? defaultGroup?.id : undefined}
                onStarted={onConversationStarted}
                onOpenTodo={openTodoFromConversation}
                onReturnToSpaceTodo={spaceOrigin ? () => openSpace(spaceOrigin.spaceId, spaceOrigin.projectId, spaceOrigin.todoId) : undefined}
                onProject={openSessionProject}
                messageTarget={messageTarget}
                onForkedConversation={openForkedConversation}
                onRenameSession={(target, nextTitle) => runSessionAction(target, "rename", nextTitle)}
              />
            ) : (
              <div className="detail-pane">
                <div className="empty-state todo-detail-placeholder">
                  {listCount > 0 ? <>
                    <span className="side-icon" data-icon={conversationView ? "conversation" : "tasks"} aria-hidden="true" />
                    <h3>{conversationView ? t("选择一段对话") : t("选择一条 Todo")}</h3>
                  </> : (
                    <dl className="navigation-shortcuts">
                      {captureBinding ? <><dt>{t("快速录入")}</dt><dd><kbd>{shortcutLabel(captureBinding)}</kbd></dd></> : null}
                      {!conversationView && shortcuts.find ? <><dt>{t("搜索 Todo")}</dt><dd><kbd>{shortcutLabel(shortcuts.find)}</kbd></dd></> : null}
                      {shortcuts.search ? <><dt>{t("搜索对话")}</dt><dd><kbd>{shortcutLabel(shortcuts.search)}</kbd></dd></> : null}
                    </dl>
                  )}
                </div>
              </div>
            )}
          </>
        ) : null}
      </div>

      {sessionMenu && menuSession ? <StandaloneSessionMenu key={menuSession.id} session={menuSession} anchor={sessionMenu}
        disabled={connection !== "online" || sessionActionBusy} home={bootstrap.home}
        workspacePath={bootstrap.workspaces.find((workspace) => workspace.id === menuSession.workspaceId)?.path}
        onCopy={(value) => void copyTextWithFeedback(value, toast)}
        onClose={() => setSessionMenu(undefined)} onSelect={(action) => selectSessionAction(menuSession, action, sessionMenu.origin)} /> : null}
      {sessionPrompt ? <StandaloneSessionDialog session={sessionPrompt.session} kind={sessionPrompt.kind}
        origin={sessionPrompt.origin}
        onClose={() => setSessionPrompt(undefined)}
        onConfirm={(name) => runSessionAction(sessionPrompt.session, sessionPrompt.kind, name, sessionPrompt.kind === "archive")} /> : null}
      {conversationSearch ? (
        <ConversationSearch sessions={activeSessions} close={() => setConversationSearch(false)} open={showMessage} />
      ) : null}
      {projectDialog ? <PersonalProjectDialog
        project={projectDialog === "new" ? undefined : projects?.find((project) => project.id === projectDialog.id) ?? projectDialog}
        returnFocus={projectTrigger}
        onClose={() => setProjectDialog(null)}
        onSaved={(project) => {
          setProjectDialog(null);
          if (projectDialog === "new") {
            if (!registeredProjects?.some((entry) => entry.id === project.id)) {
              setPendingProjects((current) => [...current, project]);
            }
            spaceDraft.current = false; // Leaving a dirty board was confirmed when opening the dialog.
            openScope({ kind: "project", id: project.id });
            requestAnimationFrame(() => {
              document.querySelector<HTMLButtonElement>(".side-item[aria-current='page']")?.focus();
            });
          }
        }}
      /> : null}
      {joiningSpace ? <JoinSpaceDialog
        returnFocus={joinSpaceTrigger} onClose={() => setJoiningSpace(false)}
        join={(inviteUrl) => rpc<JoinSpaceResult>("space.join", { inviteUrl })}
        onJoined={({ space, projectId }) => {
          spaceDraft.current = false;
          setJoiningSpace(false);
          setSpaces((current) => [...current.filter((entry) => entry.id !== space.id), space]);
          setSpaceListRequest((current) => current + 1);
          openSpace(space.id, projectId);
        }}
      /> : null}
      {creatingSpace ? <CreateSpaceDialog returnFocus={createSpaceTrigger} onClose={() => setCreatingSpace(false)} onCreated={(summary) => {
        createSpaceTrigger.current = null;
        setSpaces((current) => [...current.filter((space) => space.id !== summary.id), summary]);
        setSpaceDraft(false);
        openSpace(summary.id);
        setCreatingSpace(false);
      }} /> : null}
      {captureMode ? (
        <ModalBackdrop onClose={() => setCaptureMode(null)} returnFocus={captureTrigger}>
          <ResizableDialog
            className={captureMode === "todo" ? "capture-dialog todo-create-dialog" : "capture-dialog"}
            role="dialog"
            aria-modal
            aria-label={captureMode === "capture" ? t("快速录入") : undefined}
            aria-labelledby={captureMode === "todo" ? "todo-create-title" : undefined}
          >
            <QuickCapture
              mode={captureMode}
              projectId={captureMode === "todo" ? projectScope?.id : undefined}
              workspaceId={captureMode === "todo" && todoScopeView && !projectScope ? scopedFilters.workspaceId : undefined}
              groupId={captureMode === "todo" && todoScopeView && !workspaceScopeId && !projectScope
                ? scopedFilters.groupId || undefined : undefined}
              onClose={() => setCaptureMode(null)}
              onCreated={openCreatedTodo}
              onOpenSessions={openStandaloneSessions}
              onOpenSharedTodo={openCapturedSpaceTodo}
            />
          </ResizableDialog>
        </ModalBackdrop>
      ) : null}
      <Toasts />
    </EnvironmentFrame>
  );
}
