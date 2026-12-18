import { htmlPreviewUrl } from "../lib/html-preview";
import { AssetEndpoint, MarkdownImage } from "./MarkdownImage";
import {
  createContext,
  lazy,
  Suspense,
  useContext,
  useCallback,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
} from "react";
import {
  AppWindowIcon,
  ArchiveIcon,
  ArrowLeftIcon,
  CheckIcon,
  ChevronDownIcon,
  ClockIcon,
  Code2Icon,
  CopyIcon,
  ExternalLinkIcon,
  EyeIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  GitCompareArrowsIcon,
  MessageSquareIcon,
  PaperclipIcon,
  PencilIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  SearchIcon,
  Trash2Icon,
} from "lucide-react";
import { detectCodeLanguage } from "../lib/codeLanguage";
import { copyTextWithFeedback } from "../lib/clipboard";
import { cn } from "../lib/cn";
import { interfaceLanguage, usePreferences } from "../lib/preferences";
import { matchesShortcut, shortcutAria, shortcutLabel } from "../lib/shortcuts";
import { workspaceArtifactReferences } from "../lib/conversation-artifacts";
import { assignmentOrigin } from "../lib/teamTasks";
import {
  closeConversationTab,
  conversationTabKey,
  isConversationUtilityTab,
  isHtmlArtifact,
  mergeUtilityTabs,
  nextDraftId,
  openConversationTab,
  promoteDraftTab,
  readWindowConversationUtilityTabs,
  syncSessionTabs,
  writeWindowConversationUtilityTabs,
  type CachedConversationUtilityTabs,
  type ConversationTab,
  type ConversationTabsState,
} from "../lib/conversation-tabs";
import { relativeTime, runtimeLabel } from "../lib/format";
import { syncElementAnimations } from "../lib/visibleAnimation";
import { t } from "../lib/i18n";
import { ArtifactFileIcon } from "./ArtifactFileIcon";
import type {
  ConversationArtifact,
  ConversationArtifactPreview,
  ListSessionArtifactsParams,
  ReadSessionArtifactParams,
  ResolveSessionFileParams,
  Session,
} from "../protocol";
import { runtimeCapabilities, usesReconnectPermissionSwitch } from "../lib/runtimeCapabilities";
import { useApp } from "../state";
import { ChatTabStrip, sessionNavigationIndicator } from "./chat/ChatTabStrip";
import { ThreadFindBar } from "./chat/ThreadFindBar";
import { Markdown } from "./Markdown";
import { ConversationFilesDialog } from "./ConversationFiles";
import { visibleConversationEvents } from "./useConversationActions";
import "./conversation-artifacts.css";

// Kept on the workspace API; ChatTabStrip imports the module directly to avoid a cycle.
export { ArtifactFileIcon };

export function artifactKey({ source, path }: ConversationArtifact) {
  return `${source}:${path}`;
}

function assignmentSignals(
  assignments: readonly Session[],
  sessionFollowups?: ReadonlyMap<string, string>,
  attentionSessionIds?: ReadonlySet<string>,
) {
  const counts = { running: 0, question: 0, approval: 0, attention: 0 };
  for (const entry of assignments) {
    const indicator = sessionNavigationIndicator(
      entry,
      sessionFollowups?.get(entry.id),
      attentionSessionIds?.has(entry.id),
    );
    if (!indicator) continue;
    if (indicator.state === "running") counts.running += 1;
    else if (indicator.state === "waiting_question") counts.question += 1;
    else if (indicator.state === "waiting_approval") counts.approval += 1;
    else if (indicator.state === "failed" || indicator.state === "interrupted") counts.attention += 1;
  }
  return [
    counts.running ? { state: "running", label: t("{0} 项执行中", counts.running) } : undefined,
    counts.question ? { state: "waiting_question", label: t("{0} 项待回答", counts.question) } : undefined,
    counts.approval ? { state: "waiting_approval", label: t("{0} 项待审批", counts.approval) } : undefined,
    counts.attention ? { state: "failed", label: t("{0} 项需处理", counts.attention) } : undefined,
  ].filter((signal): signal is { state: string; label: string } => Boolean(signal));
}

type ArtifactIndex = {
  sessionId: string;
  artifacts?: ConversationArtifact[];
  failed?: boolean;
};

function useConversationArtifacts(session: Session | undefined, open: boolean) {
  const { bootstrap, connection, eventsBySession, rpc } = useApp();
  const [index, setIndex] = useState<ArtifactIndex>();
  const [retry, setRetry] = useState(0);
  const sessionId = session?.id;
  const runtime = session?.runtime;
  const worktree = session?.worktreePath;
  const nativeId = session?.nativeSessionId;
  const providerSessionFiles = usesReconnectPermissionSwitch(
    runtimeCapabilities(runtime, bootstrap?.runtimes, bootstrap?.codexAccounts, session?.codexAccountId),
  );
  const available = Boolean(worktree || (providerSessionFiles && nativeId));
  const events = sessionId ? eventsBySession[sessionId] : undefined;
  const readWorkspaceFiles = useEffectEvent(() =>
    workspaceArtifactReferences(visibleConversationEvents(events) ?? []),
  );

  let revision = 0;
  for (let i = (events?.length ?? 0) - 1; events && i >= 0; i -= 1) {
    const event = events[i];
    if (
      event.kind === "assistant_message" ||
      event.kind === "file_change" ||
      event.kind === "turn_completed" ||
      (event.kind === "tool_completed" && providerSessionFiles) ||
      (event.kind === "notice" && (event.data as { historyRewind?: unknown } | null)?.historyRewind)
    ) {
      revision = event.seq;
      break;
    }
  }

  useEffect(() => {
    if (!open || !sessionId || !available || connection !== "online") return;
    let active = true;
    const timer = window.setTimeout(() => {
      const params: ListSessionArtifactsParams = {
        sessionId,
        workspaceFiles: worktree ? readWorkspaceFiles() : [],
      };
      void rpc<ConversationArtifact[]>("session.artifacts", params, { quiet: true })
        .then((result) => {
          if (active) setIndex({ sessionId, artifacts: result });
        })
        .catch(() => {
          if (active) {
            setIndex((current) => ({
              sessionId,
              artifacts: current?.sessionId === sessionId ? current.artifacts : undefined,
              failed: true,
            }));
          }
        });
    }, 150);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [available, connection, nativeId, open, revision, rpc, sessionId, retry, worktree]);

  const current = index?.sessionId === sessionId ? index : undefined;
  const status = current?.failed
    ? "无法读取产物列表"
    : current?.artifacts || !available
      ? "这段对话还没有产物。"
      : connection === "online"
        ? "正在读取文件…"
        : "当前不可用";
  return {
    artifacts: available ? (current?.artifacts ?? []) : [],
    status: t(status),
    retry: current?.failed && connection === "online" ? () => setRetry((value) => value + 1) : undefined,
  };
}

function useCopyArtifactPath() {
  const { connection, rpc, toast } = useApp();
  return useCallback(
    async (artifact: ConversationArtifact, sessionId: string) => {
      if (connection === "online") {
        try {
          const resolved = await rpc<string>(
            "session.artifactLocation",
            { sessionId, source: artifact.source, path: artifact.path },
            { quiet: true },
          );
          if (resolved) {
            await copyTextWithFeedback(resolved, toast, "已复制路径");
            return true;
          }
        } catch {
          toast(t("文件不可用"), "error");
          return false;
        }
      }
      await copyTextWithFeedback(artifact.path, toast, "已复制路径");
      return true;
    },
    [connection, rpc, toast],
  );
}

type ConversationWorkspace = {
  artifacts: ConversationArtifact[];
  status: string;
  activeArtifact?: string;
  onOverviewToggle: (open: boolean) => void;
  openArtifact: (artifact: ConversationArtifact) => void;
  openFile?: (path: string) => void;
  openFind?: () => void;
  finding?: boolean;
  inlineActivity: boolean;
  showExecution: boolean;
  showMessages: () => void;
  toggleExecution: () => void;
};

const ConversationWorkspaceContext = createContext<ConversationWorkspace | null>(null);

export function useConversationWorkspace() {
  const workspace = useContext(ConversationWorkspaceContext);
  if (!workspace) throw new Error("Conversation needs a workspace");
  return workspace;
}

export function useOpenConversationFile(
  session: Session | undefined,
  activeTab: string | undefined,
  openArtifact: (artifact: ConversationArtifact) => void,
) {
  const { bootstrap, rpc, toast } = useApp();
  const requests = useRef<{ latestPath?: string; pending: Set<string> }>({ pending: new Set() });
  const failureToastUntil = useRef(new Map<string, number>());
  const sessionId = session?.id;
  useLayoutEffect(() => () => {
    requests.current = { pending: new Set() };
  }, [activeTab, sessionId]);
  const openFile = useCallback(
    async (path: string, base?: ConversationArtifact) => {
      if (!sessionId) return;
      const scope = requests.current;
      scope.latestPath = path;
      if (scope.pending.has(path)) return;
      scope.pending.add(path);
      const params: ResolveSessionFileParams = { sessionId, path,
        ...(base && { basePath: base.path, baseSource: base.source }) };
      try {
        const artifact = await rpc<ConversationArtifact>("session.resolveFile", params, {
          quiet: true,
        });
        if (requests.current === scope && scope.latestPath === path) openArtifact(artifact);
      } catch (error) {
        if (requests.current !== scope || scope.latestPath !== path) return;
        const file = JSON.stringify([sessionId, path]);
        const now = performance.now();
        for (const [key, expires] of failureToastUntil.current) {
          if (expires <= now) failureToastUntil.current.delete(key);
        }
        if (failureToastUntil.current.has(file)) return;
        // Match the app's error toast lifetime.
        failureToastUntil.current.set(file, now + 7000);

        const outsideScope = "链接指向会话目录外的文件。请让 Agent 把文件保存到当前会话目录，再发送链接。";
        const message = error instanceof Error && error.message === outsideScope
          ? {
              "zh-CN": outsideScope,
              en: "This file is outside the conversation directory. Ask the agent to save it there and resend the link.",
            }
          : {
              "zh-CN": "无法打开文件。请确认文件在当前会话目录中，连接正常后重试。",
              en: "Couldn't open the file. Check the conversation directory and your connection, then try again.",
            };
        toast(message[interfaceLanguage()], "error");
      } finally {
        scope.pending.delete(path);
      }
    },
    [openArtifact, rpc, sessionId, toast],
  );
  const providerSessionFiles = usesReconnectPermissionSwitch(
    runtimeCapabilities(session?.runtime, bootstrap?.runtimes, bootstrap?.codexAccounts, session?.codexAccountId),
  );
  return session?.worktreePath || (providerSessionFiles && session?.nativeSessionId)
    ? openFile
    : undefined;
}

type ArtifactReaderState = {
  sessionId: string;
  tabs: ConversationArtifact[];
  active?: string;
};

type WorkspaceProps = {
  session?: Session;
  heading: ReactNode | ((controls: ReactNode) => ReactNode);
  children: ReactNode;
};

export function useConversationTabs(initialSessionId?: string, options?: { memoryKey?: string }) {
  const memoryKey = options?.memoryKey;
  const rememberedUtilityTabs = useMemo(
    () => (memoryKey ? readWindowConversationUtilityTabs(memoryKey) : undefined),
    [memoryKey],
  );
  const initial = useMemo<ConversationTabsState>(
    () =>
      initialSessionId
        ? openConversationTab({ tabs: [] }, { kind: "session", sessionId: initialSessionId })
        : { tabs: [] },
    [initialSessionId],
  );
  const [saved, setSaved] = useState<ConversationTabsState>();
  const knownDraftIds = useRef(new Set<string>());
  const state = saved ?? initial;
  const latestTabs = useRef(state.tabs);
  latestTabs.current = state.tabs;
  const utilityCacheHydrated = useRef(false);
  useLayoutEffect(() => {
    if (!memoryKey) return;
    const utilityTabs = state.tabs.filter(isConversationUtilityTab);
    if (utilityTabs.length) utilityCacheHydrated.current = true;
    if (!utilityCacheHydrated.current && rememberedUtilityTabs?.tabs.length) return;
    const activeKey = state.activeKey && utilityTabs.some((tab) => conversationTabKey(tab) === state.activeKey)
      ? state.activeKey
      : undefined;
    writeWindowConversationUtilityTabs(memoryKey, utilityTabs, activeKey);
  }, [memoryKey, rememberedUtilityTabs, state]);
  const open = useCallback(
    (tab: ConversationTab) => {
      if (tab.kind === "draft") knownDraftIds.current.add(tab.draftId);
      setSaved((previous) => openConversationTab(previous ?? initial, tab));
    },
    [initial],
  );
  const close = useCallback(
    (key: string) => setSaved((previous) => closeConversationTab(previous ?? initial, key)),
    [initial],
  );
  const syncSessions = useCallback(
    (
      sessionIds: string[],
      options?: {
        ensureOneDraft?: boolean;
        initialDraftId?: string;
        initialDraftTitle?: string;
        closedSessionIds?: ReadonlySet<string>;
        draftIds?: readonly string[];
        collapsedSessionIds?: ReadonlySet<string>;
      },
    ) => {
      for (const draftId of options?.draftIds ?? []) knownDraftIds.current.add(draftId);
      setSaved((previous) => syncSessionTabs(previous ?? initial, sessionIds, options));
    },
    [initial],
  );
  const promoteDraft = useCallback(
    (draftId: string, sessionId: string) => {
      setSaved((previous) => promoteDraftTab(previous ?? initial, draftId, sessionId));
    },
    [initial],
  );
  const openNewDraft = useCallback(
    (title?: string) => {
      const existing = new Set(knownDraftIds.current);
      for (const tab of latestTabs.current) {
        if (tab.kind === "draft") existing.add(tab.draftId);
      }
      const draftId = nextDraftId(existing);
      knownDraftIds.current.add(draftId);
      const tab: ConversationTab = {
        kind: "draft",
        draftId,
        title: title ?? t("新会话"),
      };
      setSaved((previous) => openConversationTab(previous ?? initial, tab));
      return draftId;
    },
    [initial],
  );
  const reset = useCallback(() => setSaved(undefined), []);
  const restoreUtilityTabs = useCallback(
    (cached: CachedConversationUtilityTabs | undefined, activate = false) => {
      utilityCacheHydrated.current = true;
      if (!cached?.tabs.length) {
        if (memoryKey) writeWindowConversationUtilityTabs(memoryKey, [], undefined);
        return;
      }
      setSaved((previous) => mergeUtilityTabs(previous ?? initial, cached, activate));
    },
    [initial, memoryKey],
  );

  const active =
    state.tabs.find((tab) => conversationTabKey(tab) === state.activeKey) ?? state.tabs[0];

  return {
    ...state,
    initialSessionId,
    rememberedUtilityTabs,
    open,
    close,
    syncSessions,
    restoreUtilityTabs,
    promoteDraft,
    openNewDraft,
    reset,
    active,
  };
}

export interface ConversationSessionManagement {
  archivedSessions?: readonly Session[];
  attentionSessionIds?: ReadonlySet<string>;
  agentName?: (session: Session) => string | undefined;
  defaultTitle?: string;
  canRename?: (session: Session) => boolean;
  onRename?: (session: Session, title: string) => Promise<void> | void;
  canArchive?: (session: Session) => boolean;
  onArchive?: (session: Session) => Promise<void> | void;
  canRestore?: (session: Session) => boolean;
  onRestore?: (session: Session) => Promise<void> | void;
  canDelete?: (session: Session) => boolean;
  onDelete?: (session: Session) => Promise<void> | void;
  canPromote?: (session: Session) => boolean;
  onPromote?: (session: Session) => void;
  onCopyId?: (session: Session) => void;
  onOpenArchived?: (session: Session) => void;
}

export type WorkspaceNavigation = {
  todoId?: string;
  sessions: readonly Session[];
  sessionFollowups?: ReadonlyMap<string, string>;
  tabs: ReturnType<typeof useConversationTabs>;
  changes?: ReactNode;
  onNewDraft?: () => void;
  newDraftLabel?: string;
  canCloseTab?: (tab: ConversationTab) => boolean;
  showOverviewInHeading?: boolean;
  headingTrailing?: ReactNode;
  tabStripRight?: ReactNode;
  onOpenTab?: (tab: ConversationTab) => void;
  onCloseTab?: (tab: ConversationTab) => void;
  sessionManagement?: ConversationSessionManagement;
};

type SessionTabMenuAnchor = {
  sessionId: string;
  left: number;
  top: number;
  origin: HTMLElement;
};

function placeFloatingMenu(menu: HTMLElement, left: number, top: number) {
  const { width, height } = menu.getBoundingClientRect();
  const gap = 6;
  menu.style.left = `${Math.max(gap, Math.min(left, innerWidth - width - gap))}px`;
  menu.style.top = `${Math.max(gap, Math.min(top, innerHeight - height - gap))}px`;
}

function SessionTabContextMenu({
  session,
  anchor,
  management,
  onClose,
  onStartInlineRename,
}: {
  session: Session;
  anchor: SessionTabMenuAnchor;
  management: ConversationSessionManagement;
  onClose: (restoreFocus?: boolean) => void;
  onStartInlineRename: (session: Session) => void;
}) {
  const popover = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const panel = menu.current;
    if (!popover.current || !panel) return;
    if (!popover.current.matches(":popover-open")) popover.current.showPopover();
    placeFloatingMenu(panel, anchor.left, anchor.top);
    const first = panel.querySelector<HTMLButtonElement>("button:not(:disabled)");
    (first ?? panel).focus({ preventScroll: true });
  }, [anchor]);

  const close = (restoreFocus = false) => {
    if (popover.current?.matches(":popover-open")) popover.current.hidePopover();
    if (restoreFocus) anchor.origin.focus({ preventScroll: true });
    onClose(restoreFocus);
  };

  const handleKeys = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Tab") {
      close(false);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close(true);
      return;
    }
    if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>(":scope > button:not(:disabled)")];
    if (!items.length) return;
    const current = items.findIndex((item) => item === document.activeElement);
    const next =
      event.key === "Home" || (current < 0 && event.key === "ArrowDown")
        ? 0
        : event.key === "End" || current < 0
          ? items.length - 1
          : (current + (event.key === "ArrowUp" ? -1 : 1) + items.length) % items.length;
    items[next].focus();
  };

  const archived = session.status === "archived";
  const items: Array<{
    id: string;
    label: string;
    disabled?: boolean;
    destructive?: boolean;
    separatorBefore?: boolean;
    onSelect: () => void;
  }> = [];

  if (archived) {
    if (management.onRestore) {
      items.push({
        id: "restore",
        label: t("恢复会话"),
        disabled: !management.canRestore?.(session),
        onSelect: () => {
          close(false);
          void management.onRestore?.(session);
        },
      });
    }
    if (management.onCopyId) {
      items.push({
        id: "copy-id",
        label: t("复制会话 ID"),
        onSelect: () => {
          close(true);
          management.onCopyId?.(session);
        },
      });
    }
    if (management.onDelete) {
      items.push({
        id: "delete",
        label: t("删除会话…"),
        destructive: true,
        separatorBefore: items.length > 0,
        disabled: !management.canDelete?.(session),
        onSelect: () => {
          close(false);
          void management.onDelete?.(session);
        },
      });
    }
  } else {
    if (management.onRename) {
      items.push({
        id: "rename",
        label: t("重命名"),
        disabled: !management.canRename?.(session),
        onSelect: () => {
          close(false);
          onStartInlineRename(session);
        },
      });
    }
    if (management.onPromote && management.canPromote?.(session)) {
      items.push({
        id: "project",
        label: t("转为项目…"),
        onSelect: () => {
          close(false);
          management.onPromote?.(session);
        },
      });
    }
    if (management.onCopyId) {
      items.push({
        id: "copy-id",
        label: t("复制会话 ID"),
        onSelect: () => {
          close(true);
          management.onCopyId?.(session);
        },
      });
    }
    if (management.onArchive) {
      items.push({
        id: "archive",
        label: t("归档会话"),
        separatorBefore: items.length > 0,
        disabled: !management.canArchive?.(session),
        onSelect: () => {
          close(false);
          void management.onArchive?.(session);
        },
      });
    }
    if (management.onDelete) {
      items.push({
        id: "delete",
        label: t("删除会话…"),
        destructive: true,
        separatorBefore: !management.onArchive && items.length > 0,
        disabled: !management.canDelete?.(session),
        onSelect: () => {
          close(false);
          void management.onDelete?.(session);
        },
      });
    }
  }

  return (
    <div
      ref={popover}
      className="conversation-tab-context-menu"
      popover="auto"
      onToggle={(event) => {
        if (event.newState === "closed") onClose(false);
      }}
    >
      <div
        ref={menu}
        className="side-context-menu"
        tabIndex={-1}
        role="menu"
        aria-label={t("会话操作")}
        onKeyDown={handleKeys}
      >
        {items.map((item) => (
          <button
            key={item.id}
            type="button"
            role="menuitem"
            tabIndex={-1}
            data-item={item.id}
            data-separator={item.separatorBefore ? "" : undefined}
            data-destructive={item.destructive ? "" : undefined}
            disabled={item.disabled}
            onClick={item.onSelect}
          >
            <span>{item.label}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

export function ConversationArtifactWorkspace({
  navigation,
  ...props
}: WorkspaceProps & { navigation?: WorkspaceNavigation }) {
  return navigation ? (
    <TabbedConversationWorkspace {...props} navigation={navigation} />
  ) : (
    <LegacyConversationWorkspace {...props} />
  );
}

function TabbedConversationWorkspace({
  session,
  navigation,
  heading,
  children,
}: WorkspaceProps & { navigation: WorkspaceNavigation }) {
  const {
    todoId,
    sessions,
    sessionFollowups,
    tabs,
    changes,
    onNewDraft,
    newDraftLabel,
    canCloseTab,
    showOverviewInHeading = true,
    headingTrailing,
    tabStripRight,
    onOpenTab,
    onCloseTab,
    sessionManagement,
  } = navigation;
  const singleSessionMode = !sessionManagement && sessions.length <= 1 && !onNewDraft;
  const showTabStrip = !singleSessionMode || Boolean(tabStripRight) || tabs.tabs.length > 1;
  const { shortcuts } = usePreferences();
  const copyArtifactPath = useCopyArtifactPath();
  const rootRef = useRef<HTMLDivElement>(null);
  const overview = useRef<HTMLDivElement>(null);
  const strip = useRef<HTMLDivElement>(null);
  const overviewId = useId();
  const [overviewOpen, setOverviewOpen] = useState(false);
  const [executionSession, setExecutionSession] = useState<string>();
  const [findOpen, setFindOpen] = useState(false);
  const [findFocusId, setFindFocusId] = useState(0);
  const [tabMenu, setTabMenu] = useState<SessionTabMenuAnchor | null>(null);
  const [renamingTabSessionId, setRenamingTabSessionId] = useState<string | null>(null);
  const [popoverRenamingId, setPopoverRenamingId] = useState<string | null>(null);
  const [expandedAssignmentGroups, setExpandedAssignmentGroups] = useState<ReadonlySet<string>>(() => new Set());
  const popoverRenameCommittedRef = useRef(false);
  const popoverRenameInputRef = useRef<HTMLInputElement>(null);
  const previousOriginRef = useRef<string | undefined>(undefined);
  const scrolledMemberRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (!popoverRenamingId) return;
    const frame = requestAnimationFrame(() => {
      popoverRenameInputRef.current?.focus();
      popoverRenameInputRef.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, [popoverRenamingId]);

  const active = tabs.active;
  const reading = Boolean(active && active.kind !== "session" && active.kind !== "draft");
  const activeSessionId = active && active.kind !== "draft" ? active.sessionId : undefined;
  const owner =
    sessions.find((entry) => entry.id === activeSessionId) ??
    (active?.kind === "draft" ? undefined : session);
  const groupAssignments = Boolean(todoId && sessionManagement);
  const assignmentGroups = useMemo(() => {
    if (!groupAssignments) return sessions.map((entry) => ({ session: entry, assignments: [] as Session[] }));
    const childrenByParent = new Map<string, Session[]>();
    const childIds = new Set<string>();
    for (const entry of sessions) {
      const parent = assignmentOrigin(entry, sessions);
      if (!parent || parent.id === entry.id) continue;
      childIds.add(entry.id);
      const existing = childrenByParent.get(parent.id);
      if (existing) existing.push(entry);
      else childrenByParent.set(parent.id, [entry]);
    }
    return sessions
      .filter((entry) => !childIds.has(entry.id))
      .map((entry) => ({ session: entry, assignments: childrenByParent.get(entry.id) ?? [] }));
  }, [groupAssignments, sessions]);
  const activeOriginId = useMemo(() => {
    if (!groupAssignments || !owner?.assignment) return undefined;
    return assignmentOrigin(owner, sessions)?.id;
  }, [groupAssignments, owner, sessions]);

  useLayoutEffect(() => {
    if (previousOriginRef.current === activeOriginId) return;
    previousOriginRef.current = activeOriginId;
    setExpandedAssignmentGroups(activeOriginId ? new Set([activeOriginId]) : new Set());
  }, [activeOriginId]);

  useEffect(() => {
    if (!overviewOpen) {
      scrolledMemberRef.current = undefined;
      return;
    }
    if (!owner?.assignment || !activeOriginId || !expandedAssignmentGroups.has(activeOriginId)) {
      scrolledMemberRef.current = undefined;
      return;
    }
    if (scrolledMemberRef.current === owner.id) return;
    const row = overview.current?.querySelector<HTMLElement>(`[data-session-id="${CSS.escape(owner.id)}"]`);
    if (!row) return;
    scrolledMemberRef.current = owner.id;
    row.scrollIntoView({ block: "nearest" });
  }, [activeOriginId, expandedAssignmentGroups, overviewOpen, owner?.assignment, owner?.id]);

  const { artifacts, status, retry } = useConversationArtifacts(
    owner,
    overviewOpen || active?.kind === "artifact" || active?.kind === "artifacts",
  );
  const ownerId = owner?.id;
  const openTab = tabs.open;
  const closeTab = useCallback(
    (key: string) => {
      const tab = tabs.tabs.find((entry) => conversationTabKey(entry) === key);
      const activeKey = tabs.activeKey ?? (tabs.tabs[0] ? conversationTabKey(tabs.tabs[0]) : undefined);
      const wasActive = activeKey === key;
      tabs.close(key);
      if (tab && wasActive && todoId && tab.kind !== "session" && tab.kind !== "draft") {
        const sourceId = tab.sessionId;
        const sourcePresent = sessions.some((entry) => entry.id === sourceId) ||
          tabs.tabs.some((entry) => entry.kind === "session" && entry.sessionId === sourceId);
        if (sourcePresent) {
          const sourceTab: ConversationTab = { kind: "session", sessionId: sourceId };
          openTab(sourceTab);
          onOpenTab?.(sourceTab);
        }
      }
      if (tab) onCloseTab?.(tab);
    },
    [onCloseTab, onOpenTab, openTab, sessions, tabs.activeKey, tabs.close, tabs.tabs, todoId],
  );
  const selectTab = useCallback(
    (tab: ConversationTab) => {
      openTab(tab);
      onOpenTab?.(tab);
    },
    [onOpenTab, openTab],
  );
  const returnToChat = reading && activeSessionId && todoId ? (
    <button
      type="button"
      className="conversation-return-to-chat"
      aria-label={t("返回对话")}
      title={t("返回对话")}
      onClick={() => selectTab({ kind: "session", sessionId: activeSessionId })}
    >
      <ArrowLeftIcon size={14} strokeWidth={1.7} aria-hidden="true" />
      <span>{t("返回对话")}</span>
    </button>
  ) : null;

  const showMessages = useCallback(() => {
    const targetId = ownerId ?? session?.id;
    if (targetId) openTab({ kind: "session", sessionId: targetId });
  }, [openTab, ownerId, session?.id]);

  const openFind = useCallback(() => {
    showMessages();
    setExecutionSession(undefined);
    setFindOpen(true);
    setFindFocusId((value) => value + 1);
  }, [showMessages]);

  useLayoutEffect(() => {
    const bar = strip.current;
    if (!bar) return;
    const scroller = bar.querySelector<HTMLElement>(".conversation-tablist") ?? bar;
    const scrollSelected = () => {
      const selected = scroller.querySelector<HTMLElement>(".conversation-reader-tab[data-active]");
      if (!selected) return;
      const viewport = scroller.getBoundingClientRect();
      const item = selected.getBoundingClientRect();
      if (item.left < viewport.left) scroller.scrollLeft += item.left - viewport.left;
      else if (item.right > viewport.right) scroller.scrollLeft += item.right - viewport.right;
    };
    scrollSelected();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(scrollSelected);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [showTabStrip, tabs.activeKey, tabs.tabs.length]);

  function selectFromOverview(tab: ConversationTab) {
    selectTab(tab);
    overview.current?.hidePopover();
  }

  const openArtifact = useCallback(
    (artifact: ConversationArtifact) => {
      if (ownerId) openTab({ kind: "artifact", sessionId: ownerId, artifact });
    },
    [openTab, ownerId],
  );
  const openFile = useOpenConversationFile(owner, tabs.activeKey, openArtifact);

  const handleWorkspaceKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!event.defaultPrevented && !event.nativeEvent.isComposing && event.keyCode !== 229 &&
        matchesShortcut(event, shortcuts.find)) {
      event.preventDefault();
      event.stopPropagation();
      openFind();
    }
  };

  const archivedSessions = sessionManagement?.archivedSessions ?? [];
  const hasNavigator = Boolean(owner || sessions.length > 0 || archivedSessions.length > 0);
  const menuSession = tabMenu
    ? [...sessions, ...archivedSessions].find((entry) => entry.id === tabMenu.sessionId)
    : undefined;

  const startPopoverRename = (entry: Session) => {
    popoverRenameCommittedRef.current = false;
    setPopoverRenamingId(entry.id);
  };

  const commitPopoverRename = (entry: Session, raw: string) => {
    setPopoverRenamingId(null);
    const trimmed = raw.trim();
    if (!trimmed || trimmed === entry.title.trim()) return;
    void sessionManagement?.onRename?.(entry, trimmed);
  };

  const handleSessionTabContextMenu = (
    entry: Session,
    event: ReactMouseEvent<HTMLElement> | ReactKeyboardEvent<HTMLElement>,
  ) => {
    if (!sessionManagement) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const hasPoint = "clientX" in event && (event.clientX !== 0 || event.clientY !== 0);
    const left = hasPoint ? event.clientX : rect.left;
    const top = hasPoint ? event.clientY : rect.bottom + 4;
    const origin = event.currentTarget.querySelector<HTMLElement>("button") ?? event.currentTarget;
    setTabMenu({ sessionId: entry.id, left, top, origin });
  };

  const renderStatusIcon = (indicator: ReturnType<typeof sessionNavigationIndicator>) => {
    const state = indicator?.state;
    if (state === "running") {
      return <span ref={syncElementAnimations} className="running-spinner conversation-nav-spinner" aria-hidden="true" />;
    }
    if (state === "waiting_approval" || state === "waiting_question") {
      return <span className="conversation-tab-attention-dot conversation-nav-dot" aria-hidden="true" />;
    }
    if (state === "waiting_followup") {
      return <ClockIcon className="followup-clock" aria-hidden="true" />;
    }
    if (state === "unread") {
      return <span className="conversation-tab-unread-dot conversation-nav-dot" aria-hidden="true" />;
    }
    const OutcomeIcon = indicator?.outcomeIcon;
    if (OutcomeIcon) return <OutcomeIcon className="conversation-turn-outcome-icon" aria-hidden="true" />;
    return (
      <MessageSquareIcon
        className="conversation-nav-icon"
        size={14}
        strokeWidth={1.65}
        aria-hidden="true"
      />
    );
  };

  const renderSessionRow = (
    entry: Session,
    options?: { indented?: boolean; activeOrigin?: boolean },
  ) => {
    const indicator = sessionNavigationIndicator(
      entry,
      sessionFollowups?.get(entry.id),
      sessionManagement?.attentionSessionIds?.has(entry.id),
    );
    const label = entry.title || t("未命名会话");
    const title = indicator ? `${label} · ${indicator.label}` : label;
    const management = sessionManagement;
    if (!management) {
      return (
        <button
          type="button"
          key={entry.id}
          title={title}
          aria-label={indicator ? title : undefined}
          aria-current={entry.id === owner?.id ? "true" : undefined}
          data-session-state={indicator?.state}
          onClick={() => selectFromOverview({ kind: "session", sessionId: entry.id })}
        >
          {renderStatusIcon(indicator)}
          <span>{label}</span>
        </button>
      );
    }
    const editingRow = popoverRenamingId === entry.id;
    const agentLabel = management.agentName?.(entry) ?? runtimeLabel[entry.runtime];
    const metaText = [agentLabel, indicator?.label ?? relativeTime(entry.updatedAt)]
      .filter(Boolean)
      .join(" · ");
    return (
      <div
        key={entry.id}
        className={cn("conversation-nav-session-row", options?.indented && "is-assignment")}
        data-session-id={entry.id}
        data-active={entry.id === owner?.id ? "" : undefined}
        data-session-state={indicator?.state}
        data-assignment={options?.indented ? "" : undefined}
        data-active-origin={options?.activeOrigin ? "" : undefined}
      >
        {editingRow ? (
          <div className="conversation-nav-rename-wrap">
            <input
              ref={popoverRenameInputRef}
              autoFocus
              dir="auto"
              aria-label={t("重命名会话")}
              className="conversation-nav-rename-input"
              defaultValue={entry.title}
              maxLength={120}
              onBlur={(event) => {
                if (popoverRenameCommittedRef.current) return;
                commitPopoverRename(entry, event.currentTarget.value);
              }}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                if (event.key === "Enter") {
                  event.preventDefault();
                  event.stopPropagation();
                  popoverRenameCommittedRef.current = true;
                  commitPopoverRename(entry, event.currentTarget.value);
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  popoverRenameCommittedRef.current = true;
                  setPopoverRenamingId(null);
                }
              }}
            />
          </div>
        ) : (
          <>
            <button
              type="button"
              className="conversation-nav-session-main"
              title={title}
              aria-current={entry.id === owner?.id ? "true" : undefined}
              onClick={() => selectFromOverview({ kind: "session", sessionId: entry.id })}
            >
              {renderStatusIcon(indicator)}
              <span className="conversation-nav-session-info">
                <span className="conversation-nav-session-title">{label}</span>
                <span className="conversation-nav-session-meta">{metaText}</span>
              </span>
            </button>
            <div
              className="conversation-nav-session-actions"
              role="group"
              aria-label={t("会话操作")}
            >
              {management.onRename && management.canRename?.(entry) ? (
                <button
                  type="button"
                  className="conversation-nav-action-btn"
                  data-action="rename"
                  aria-label={t("重命名会话")}
                  title={t("重命名会话")}
                  onClick={() => startPopoverRename(entry)}
                >
                  <PencilIcon className="size-3.5" aria-hidden="true" />
                </button>
              ) : null}
              {management.onCopyId ? (
                <button
                  type="button"
                  className="conversation-nav-action-btn"
                  data-action="copy-id"
                  aria-label={t("复制会话 ID")}
                  title={t("复制会话 ID")}
                  onClick={() => management.onCopyId?.(entry)}
                >
                  <CopyIcon className="size-3.5" aria-hidden="true" />
                </button>
              ) : null}
              {management.onPromote && management.canPromote?.(entry) ? (
                <button
                  type="button"
                  className="conversation-nav-action-btn"
                  data-action="project"
                  aria-label={t("转为项目…")}
                  title={t("转为项目…")}
                  onClick={() => {
                    overview.current?.hidePopover();
                    management.onPromote?.(entry);
                  }}
                >
                  <FolderPlusIcon className="size-3.5" aria-hidden="true" />
                </button>
              ) : null}
              {management.onArchive ? (
                <button
                  type="button"
                  className="conversation-nav-action-btn"
                  data-action="archive"
                  aria-label={t("归档会话")}
                  title={t("归档会话")}
                  disabled={!management.canArchive?.(entry)}
                  onClick={() => {
                    overview.current?.hidePopover();
                    void management.onArchive?.(entry);
                  }}
                >
                  <ArchiveIcon className="size-3.5" aria-hidden="true" />
                </button>
              ) : null}
              {management.onDelete ? (
                <button
                  type="button"
                  className="conversation-nav-action-btn is-destructive"
                  data-action="delete"
                  aria-label={t("删除会话")}
                  title={t("删除会话")}
                  disabled={!management.canDelete?.(entry)}
                  onClick={() => {
                    overview.current?.hidePopover();
                    void management.onDelete?.(entry);
                  }}
                >
                  <Trash2Icon className="size-3.5" aria-hidden="true" />
                </button>
              ) : null}
            </div>
          </>
        )}
      </div>
    );
  };

  const controls = hasNavigator ? (
    <div className="conversation-header-tools">
      {owner ? (
        <button
          type="button"
          className="header-icon-tool"
          aria-label={t("在会话中查找")}
          aria-keyshortcuts={shortcutAria(shortcuts.find)}
          data-tooltip={t("在会话中查找")}
          data-tooltip-detail={shortcuts.find ? shortcutLabel(shortcuts.find) : undefined}
          onClick={openFind}
        >
          <SearchIcon size={16} strokeWidth={1.6} aria-hidden="true" />
        </button>
      ) : null}
      <button
        type="button"
        className="conversation-navigator-trigger header-icon-tool"
        popoverTarget={overviewId}
        aria-haspopup="dialog"
        aria-expanded={overviewOpen}
        aria-label={t("会话概览")}
        data-icon-name="paperclip"
        data-tooltip={singleSessionMode ? t("产物") : t("会话与产物")}
        data-tooltip-detail={artifacts.length > 0 ? t("{0} 个产物", artifacts.length) : undefined}
      >
        <PaperclipIcon size={16} strokeWidth={1.6} aria-hidden="true" />
      </button>
      <div
        ref={overview}
        id={overviewId}
        role="dialog"
        aria-label={t("会话概览")}
        className="conversation-navigator"
        popover="auto"
        onToggle={(event) => {
          const next = event.newState === "open";
          setOverviewOpen(next);
          if (next) {
            if (activeOriginId) {
              setExpandedAssignmentGroups((previous) =>
                previous.has(activeOriginId) ? previous : new Set(previous).add(activeOriginId),
              );
            }
          } else {
            setPopoverRenamingId(null);
          }
        }}
      >
        <section>
          <h3>
            {t("会话")}
            {assignmentGroups.length > 1 || (sessionManagement && assignmentGroups.length > 0) ? (
              <span>{assignmentGroups.length}</span>
            ) : null}
          </h3>
          {sessions.length === 0 ? (
            <p className="conversation-nav-empty">{t("暂无进行中的会话")}</p>
          ) : null}
          {assignmentGroups.map((group, groupIndex) => {
            const isActiveOrigin = Boolean(activeOriginId && activeOriginId === group.session.id);
            if (!group.assignments.length) {
              return renderSessionRow(group.session, { activeOrigin: isActiveOrigin });
            }
            const expanded = expandedAssignmentGroups.has(group.session.id);
            const childrenId = `${overviewId}-assignments-${groupIndex}`;
            const signals = assignmentSignals(
              group.assignments,
              sessionFollowups,
              sessionManagement?.attentionSessionIds,
            );
            return (
              <div
                key={group.session.id}
                className="conversation-nav-assignment-group"
                data-parent-session-id={group.session.id}
                data-active-origin={isActiveOrigin ? "" : undefined}
              >
                {renderSessionRow(group.session, { activeOrigin: isActiveOrigin })}
                <button
                  type="button"
                  className="conversation-nav-assignments-toggle"
                  aria-expanded={expanded}
                  aria-controls={expanded ? childrenId : undefined}
                  onClick={() => setExpandedAssignmentGroups((previous) => {
                    const next = new Set(previous);
                    if (next.has(group.session.id)) next.delete(group.session.id);
                    else next.add(group.session.id);
                    return next;
                  })}
                >
                  <ChevronDownIcon
                    className={cn("conversation-nav-assignments-chevron", expanded && "is-expanded")}
                    size={13}
                    aria-hidden="true"
                  />
                  <span>{t("{0} 份分工", group.assignments.length)}</span>
                  {isActiveOrigin ? (
                    <span className="conversation-nav-origin-tag">{t("当前来源")}</span>
                  ) : null}
                  {!expanded && signals.length ? (
                    <span className="conversation-nav-assignment-signals">
                      {signals.map((signal) => (
                        <span
                          key={signal.state}
                          className="conversation-nav-assignment-signal"
                          data-state={signal.state}
                        >
                          {signal.label}
                        </span>
                      ))}
                    </span>
                  ) : null}
                </button>
                {expanded ? (
                  <div id={childrenId} className="conversation-nav-assignments">
                    {group.assignments.map((child) => renderSessionRow(child, { indented: true }))}
                  </div>
                ) : null}
              </div>
            );
          })}
        </section>
        {archivedSessions.length > 0 && sessionManagement ? (
          <section className="conversation-nav-archived">
            <h3>
              {t("已归档会话")}
              <span>{archivedSessions.length}</span>
            </h3>
            {archivedSessions.map((entry) => {
              const agentLabel = sessionManagement.agentName?.(entry) ?? runtimeLabel[entry.runtime];
              const metaText = [agentLabel, relativeTime(entry.createdAt)]
                .filter(Boolean)
                .join(" · ");
              return (
                <div
                  key={entry.id}
                  className="conversation-nav-session-row is-archived"
                  data-session-id={entry.id}
                >
                  <button
                    type="button"
                    className="conversation-nav-session-main"
                    title={entry.title}
                    onClick={() => {
                      overview.current?.hidePopover();
                      sessionManagement.onOpenArchived?.(entry);
                    }}
                  >
                    <MessageSquareIcon
                      className="conversation-nav-icon"
                      size={14}
                      strokeWidth={1.65}
                      aria-hidden="true"
                    />
                    <span className="conversation-nav-session-info">
                      <span className="conversation-nav-session-title">
                        {entry.title || t("未命名会话")}
                      </span>
                      <span className="conversation-nav-session-meta">{metaText}</span>
                    </span>
                  </button>
                  <div
                    className="conversation-nav-session-actions"
                    role="group"
                    aria-label={t("已归档会话操作")}
                  >
                    {sessionManagement.onRestore ? (
                      <button
                        type="button"
                        className="conversation-nav-action-btn"
                        data-action="restore"
                        aria-label={t("恢复会话")}
                        title={t("恢复会话")}
                        disabled={!sessionManagement.canRestore?.(entry)}
                        onClick={() => {
                          overview.current?.hidePopover();
                          void sessionManagement.onRestore?.(entry);
                        }}
                      >
                        <RotateCcwIcon className="size-3.5" aria-hidden="true" />
                      </button>
                    ) : null}
                    {sessionManagement.onCopyId ? (
                      <button
                        type="button"
                        className="conversation-nav-action-btn"
                        data-action="copy-id"
                        aria-label={t("复制会话 ID")}
                        title={t("复制会话 ID")}
                        onClick={() => sessionManagement.onCopyId?.(entry)}
                      >
                        <CopyIcon className="size-3.5" aria-hidden="true" />
                      </button>
                    ) : null}
                    {sessionManagement.onDelete ? (
                      <button
                        type="button"
                        className="conversation-nav-action-btn is-destructive"
                        data-action="delete"
                        aria-label={t("删除会话")}
                        title={t("删除会话")}
                        disabled={!sessionManagement.canDelete?.(entry)}
                        onClick={() => {
                          overview.current?.hidePopover();
                          void sessionManagement.onDelete?.(entry);
                        }}
                      >
                        <Trash2Icon className="size-3.5" aria-hidden="true" />
                      </button>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </section>
        ) : null}
        {owner ? (
          <section>
            <h3>
              {t("产物")}
              {artifacts.length ? <span>{artifacts.length}</span> : null}
            </h3>
            {artifacts.slice(0, 4).map((artifact) => (
              <div key={artifactKey(artifact)} className="conversation-nav-artifact-row">
                <button
                  type="button"
                  className="conversation-nav-artifact-main"
                  title={artifact.path}
                  onClick={() =>
                    selectFromOverview({ kind: "artifact", sessionId: owner.id, artifact })
                  }
                >
                  <ArtifactFileIcon
                    artifact={artifact}
                    className="conversation-nav-icon"
                    size={15}
                  />
                  <span>{artifact.title}</span>
                </button>
                <button
                  type="button"
                  className="conversation-nav-action-btn"
                  data-action="copy-path"
                  aria-label={t("复制路径")}
                  title={t("复制路径")}
                  onClick={() => void copyArtifactPath(artifact, owner.id)}
                >
                  <CopyIcon className="size-3.5" aria-hidden="true" />
                </button>
              </div>
            ))}
            <button
              type="button"
              onClick={() => selectFromOverview({ kind: "artifacts", sessionId: owner.id })}
            >
              <FolderOpenIcon
                className="conversation-nav-icon"
                size={15}
                strokeWidth={1.65}
                aria-hidden="true"
              />
              <span>{t("查看全部产物")}</span>
            </button>
          </section>
        ) : null}
        {owner && changes ? (
          <section>
            <button
              type="button"
              onClick={() => selectFromOverview({ kind: "changes", sessionId: owner.id })}
            >
              <GitCompareArrowsIcon
                className="conversation-nav-icon"
                size={15}
                strokeWidth={1.65}
                aria-hidden="true"
              />
              <span>{t("变更")}</span>
            </button>
          </section>
        ) : null}
      </div>
    </div>
  ) : null;

  const inlineHeadingControls = typeof heading === "function";
  const renderedHeading = inlineHeadingControls ? heading(controls) : heading;
  const renderControlsInHeadingColumn = !inlineHeadingControls && showOverviewInHeading;
  const defaultRightSlot = inlineHeadingControls || showOverviewInHeading
    ? tabStripRight
    : controls || tabStripRight
      ? (
          <>
            {controls}
            {tabStripRight}
          </>
        )
      : undefined;
  const rightSlot = returnToChat
    ? (
        <>
          {returnToChat}
          {defaultRightSlot}
        </>
      )
    : defaultRightSlot;

  return (
    <div
      ref={rootRef}
      className="detail-pane conversation-workspace t3-chat-scope relative"
      data-reading={reading ? "" : undefined}
      onKeyDown={handleWorkspaceKeyDown}
    >
      <ConversationWorkspaceContext.Provider
        value={{
          artifacts,
          status,
          openArtifact,
          openFile,
          openFind,
          finding: findOpen && !reading,
          showMessages,
          inlineActivity: true,
          activeArtifact: active?.kind === "artifact" ? artifactKey(active.artifact) : undefined,
          onOverviewToggle: setOverviewOpen,
          showExecution: Boolean(ownerId && executionSession === ownerId),
          toggleExecution: () => {
            if (!ownerId) return;
            setExecutionSession((previous) => (previous === ownerId ? undefined : ownerId));
            openTab({ kind: "session", sessionId: ownerId });
          },
        }}
      >
        {renderedHeading || (renderControlsInHeadingColumn && (controls || headingTrailing)) ? (
          <div
            className="conversation-workspace-heading conversation-workspace-heading--tabbed"
            data-heading-full={inlineHeadingControls || !showOverviewInHeading ? "" : undefined}
          >
            {renderedHeading}
            {renderControlsInHeadingColumn && (controls || headingTrailing) ? (
              <div className="conversation-heading-actions">
                {controls}
                {headingTrailing}
              </div>
            ) : null}
          </div>
        ) : null}
        {showTabStrip ? (
          <ChatTabStrip
            stripRef={strip}
            tabs={tabs.tabs}
            activeKey={tabs.activeKey}
            initialSessionId={tabs.initialSessionId}
            todoId={navigation.todoId ?? session?.todoId ?? undefined}
            sessions={sessions}
            sessionFollowups={sessionFollowups}
            defaultSessionTitle={sessionManagement?.defaultTitle}
            attentionSessionIds={sessionManagement?.attentionSessionIds}
            renamingSessionId={sessionManagement?.onRename ? renamingTabSessionId : undefined}
            canRenameSession={sessionManagement?.canRename}
            onStartRenameSession={(entry) => setRenamingTabSessionId(entry.id)}
            onCancelRenameSession={() => setRenamingTabSessionId(null)}
            onRenameSession={sessionManagement?.onRename}
            onSessionContextMenu={sessionManagement ? handleSessionTabContextMenu : undefined}
            onSelect={selectTab}
            onClose={closeTab}
            canCloseTab={canCloseTab}
            onNewDraft={onNewDraft}
            newDraftLabel={newDraftLabel}
            rightSlot={rightSlot}
          />
        ) : null}
        {children}
        {active?.kind === "artifacts" && owner ? (
          <ConversationArtifactIndex
            session={owner}
            artifacts={artifacts}
            status={status}
            retry={retry}
            onOpen={openArtifact}
            onOpenFile={openFile}
          />
        ) : null}
        {changes && tabs.tabs.some((tab) => tab.kind === "changes" && tab.sessionId === owner?.id) ? (
          <section
            className="conversation-workspace-page conversation-workspace-changes"
            aria-label={t("变更")}
            hidden={active?.kind !== "changes"}
            key={owner?.id}
          >
            {changes}
          </section>
        ) : null}
      </ConversationWorkspaceContext.Provider>
      {tabs.tabs.some((tab) => tab.kind === "artifact") ? (
        <section
          className="conversation-artifact-reader"
          hidden={active?.kind !== "artifact"}
          aria-label={t("产物预览")}
        >
          {tabs.tabs.map((tab) => {
            if (tab.kind !== "artifact") return null;
            const key = conversationTabKey(tab);
            const latest =
              tab.sessionId === owner?.id &&
              artifacts.find((artifact) => artifactKey(artifact) === artifactKey(tab.artifact));
            const artifact = latest
              ? { ...latest, line: tab.artifact.line, column: tab.artifact.column }
              : tab.artifact;
            return (
              <div key={key} className="conversation-reader-page" hidden={key !== tabs.activeKey}>
                <ArtifactPreview
                  key={artifact.updatedAt}
                  artifact={artifact}
                  onOpenFile={openFile}
                  sessionId={tab.sessionId}
                  active={key === tabs.activeKey}
                />
              </div>
            );
          })}
        </section>
      ) : null}
      <ThreadFindBar
        open={findOpen && !reading}
        containerRef={rootRef}
        focusRequestId={findFocusId}
        scopeKey={ownerId}
        onClose={() => setFindOpen(false)}
      />
      {tabMenu && menuSession && sessionManagement ? (
        <SessionTabContextMenu
          session={menuSession}
          anchor={tabMenu}
          management={sessionManagement}
          onClose={() => setTabMenu(null)}
          onStartInlineRename={(entry) => {
            openTab({ kind: "session", sessionId: entry.id });
            onOpenTab?.({ kind: "session", sessionId: entry.id });
            setRenamingTabSessionId(entry.id);
          }}
        />
      ) : null}
    </div>
  );
}

function LegacyConversationWorkspace({ session, heading, children }: WorkspaceProps) {
  const { shortcuts } = usePreferences();
  const rootRef = useRef<HTMLDivElement>(null);
  const sessionId = session?.id;
  const [overviewSession, setOverviewSession] = useState<string>();
  const [reader, setReader] = useState<ArtifactReaderState>();
  const [executionSession, setExecutionSession] = useState<string>();
  const [findOpen, setFindOpen] = useState(false);
  const [findFocusId, setFindFocusId] = useState(0);
  const current = reader?.sessionId === sessionId ? reader : undefined;
  const activeArtifact = current?.active;
  const reading = Boolean(activeArtifact);
  const renderedHeading = typeof heading === "function" ? heading(null) : heading;
  const { artifacts, status, retry } = useConversationArtifacts(
    session,
    Boolean(activeArtifact || (sessionId && overviewSession === sessionId)),
  );

  const openArtifact = useCallback(
    (artifact: ConversationArtifact) => {
      if (!sessionId) return;
      const active = artifactKey(artifact);
      setReader((previous) => {
        const tabs = previous?.sessionId === sessionId ? previous.tabs : [];
        const index = tabs.findIndex((item) => artifactKey(item) === active);
        return {
          sessionId,
          active,
          tabs:
            index < 0
              ? [...tabs, artifact]
              : artifact.line == null && !isHtmlArtifact(artifact)
                ? tabs
                : tabs.map((item, offset) => (offset === index ? artifact : item)),
        };
      });
    },
    [sessionId],
  );
  const openFile = useOpenConversationFile(session, activeArtifact, openArtifact);

  function updateReader(update: (state: ArtifactReaderState) => ArtifactReaderState | undefined) {
    setReader((previous) =>
      previous && previous.sessionId === sessionId ? update(previous) : previous,
    );
  }

  const showMessages = useCallback(() => {
    setReader((previous) =>
      previous && previous.sessionId === sessionId && previous.active
        ? { ...previous, active: undefined }
        : previous,
    );
  }, [sessionId]);

  function closeTab(key: string) {
    updateReader((state) => {
      const index = state.tabs.findIndex((item) => artifactKey(item) === key);
      if (index < 0) return state;
      const tabs = state.tabs.filter((item) => artifactKey(item) !== key);
      if (!tabs.length) return undefined;
      const active =
        state.active === key ? artifactKey(tabs[Math.min(index, tabs.length - 1)]) : state.active;
      return { ...state, tabs, active };
    });
  }

  const openFind = useCallback(() => {
    showMessages();
    setExecutionSession(undefined);
    setFindOpen(true);
    setFindFocusId((value) => value + 1);
  }, [showMessages]);

  return (
    <div
      ref={rootRef}
      className="detail-pane conversation-workspace t3-chat-scope relative"
      data-reading={reading ? "" : undefined}
      onKeyDown={(event) => {
        if (!event.defaultPrevented && !event.nativeEvent.isComposing && event.keyCode !== 229 &&
            matchesShortcut(event, shortcuts.find)) {
          event.preventDefault();
          event.stopPropagation();
          openFind();
        }
      }}
    >
      <ConversationWorkspaceContext.Provider
        value={{
          artifacts,
          status,
          openArtifact,
          openFile,
          openFind,
          finding: findOpen && !reading,
          activeArtifact,
          showMessages,
          inlineActivity: false,
          onOverviewToggle: (open) =>
            setOverviewSession((previous) =>
              open ? sessionId : previous === sessionId ? undefined : previous,
            ),
          showExecution: Boolean(sessionId && executionSession === sessionId),
          toggleExecution: () => {
            setExecutionSession((previous) => (previous === sessionId ? undefined : sessionId));
            updateReader((state) => (state.active ? { ...state, active: undefined } : state));
          },
        }}
      >
        <div className="conversation-workspace-heading">{renderedHeading}</div>
        {current ? (
          <div className="conversation-workspace-tabs" role="group" aria-label={t("会话视图")}>
            <button
              type="button"
              className="ghost-button conversation-message-tab"
              aria-pressed={!reading}
              title={t("返回对话")}
              onClick={showMessages}
            >
              {t("对话消息")}
            </button>
            <div className="conversation-reader-tabs" role="group" aria-label={t("已打开的产物")}>
              {current?.tabs.map((artifact) => {
                const key = artifactKey(artifact);
                return (
                  <div
                    className="conversation-reader-tab"
                    key={key}
                    data-active={key === activeArtifact ? "" : undefined}
                  >
                    <button
                      type="button"
                      title={artifact.title}
                      aria-pressed={key === activeArtifact}
                      onClick={() => updateReader((state) => ({ ...state, active: key }))}
                    >
                      {artifact.title}
                    </button>
                    <button
                      type="button"
                      aria-label={t("关闭产物 {0}", artifact.title)}
                      onClick={() => closeTab(key)}
                    >
                      ×
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        ) : null}
        {children}
      </ConversationWorkspaceContext.Provider>
      {current && sessionId ? (
        <section
          className="conversation-artifact-reader"
          hidden={!activeArtifact}
          aria-label={t("产物预览")}
        >
          {current.tabs.map((stored) => {
            const key = artifactKey(stored);
            const latest = artifacts.find((item) => artifactKey(item) === key);
            const artifact = latest
              ? { ...latest, line: stored.line, column: stored.column }
              : stored;
            return (
              <div key={key} className="conversation-reader-page" hidden={key !== activeArtifact}>
                <ArtifactPreview
                  key={artifact.updatedAt}
                  artifact={artifact}
                  onOpenFile={openFile}
                  sessionId={sessionId}
                  active={key === activeArtifact}
                />
              </div>
            );
          })}
        </section>
      ) : null}
      <ThreadFindBar
        open={findOpen && !reading}
        containerRef={rootRef}
        focusRequestId={findFocusId}
        scopeKey={sessionId}
        onClose={() => setFindOpen(false)}
      />
    </div>
  );
}

function ConversationArtifactIndex({
  session,
  artifacts,
  status,
  retry,
  onOpen,
  onOpenFile,
}: {
  session: Session;
  artifacts: ConversationArtifact[];
  status: string;
  retry?: () => void;
  onOpen: (artifact: ConversationArtifact) => void;
  onOpenFile?: (path: string) => void;
}) {
  const [filesOpen, setFilesOpen] = useState(false);
  const copyArtifactPath = useCopyArtifactPath();
  const canBrowse = session.worktreePath && !window.agenta?.remoteId && window.agenta?.listSessionFiles;
  return (
    <section
      className="conversation-workspace-page conversation-artifact-index"
      aria-label={t("产物")}
    >
      {canBrowse ? (
        <button type="button" className="ghost-button" onClick={() => setFilesOpen(true)}>
          {t("浏览工作区文件")}
        </button>
      ) : null}
      {artifacts.length ? (
        <ul>
          {artifacts.map((artifact) => (
            <li key={artifactKey(artifact)}>
              <button type="button" onClick={() => onOpen(artifact)}>
                <ArtifactFileIcon artifact={artifact} className="conversation-nav-icon" size={16} />
                <span>
                  <strong>{artifact.title}</strong>
                  <small>{artifact.path}</small>
                </span>
              </button>
              <button
                type="button"
                className="conversation-artifact-index-copy"
                aria-label={t("复制路径")}
                title={t("复制路径")}
                onClick={() => void copyArtifactPath(artifact, session.id)}
              >
                <CopyIcon className="size-3.5" aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p role="status">{status}</p>
      )}
      {retry ? (
        <button type="button" className="ghost-button" onClick={retry}>
          {t("重试")}
        </button>
      ) : null}
      {filesOpen ? (
        <ConversationFilesDialog
          session={session}
          close={() => setFilesOpen(false)}
          onOpenFile={onOpenFile}
        />
      ) : null}
    </section>
  );
}

const ArtifactCodeLines = lazy(() => import("./ArtifactCodeLines"));
const PREFERRED_OPEN_APP_KEY = "agenta:preferred-open-app";

// This policy must precede all artifact markup. Inline scripts support
// self-contained reports without granting the frame access to Agenta's origin.
const HTML_PREVIEW_PREFIX = `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; base-uri 'none'; form-action 'none'">
<meta name="referrer" content="no-referrer">`;

function HtmlArtifactFrame({ content, title, visible, sessionId, path }: {
  content: string; title: string; visible: boolean; sessionId: string; path?: string;
}) {
  const endpoint = useContext(AssetEndpoint);
  const [url, setUrl] = useState<string>();
  // Restored background tabs and source links must not run scripts on mount.
  // Once visited, keep the document alive so switching views preserves inputs.
  const [started, setStarted] = useState(visible);
  useEffect(() => {
    if (visible) setStarted(true);
  }, [visible]);
  useEffect(() => {
    if (!started || !endpoint || !path) return;
    let alive = true;
    void htmlPreviewUrl(endpoint, sessionId, path).then(
      src => { if (alive) setUrl(src); }, () => { if (alive) setUrl(""); },
    );
    return () => { alive = false; };
  }, [started, endpoint, sessionId, path]);
  if (!started || (path && url === undefined)) return null;
  if (path && !url) return <p role="status">{t("无法预览产物")}</p>;
  return (
    <iframe
      className="conversation-artifact-html"
      title={title}
      hidden={!visible}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      allow="camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'"
      src={path ? url : undefined}
      srcDoc={path ? undefined : HTML_PREVIEW_PREFIX + content}
    />
  );
}

export function ArtifactPreview({
  artifact,
  onOpenFile,
  sessionId,
  active,
}: {
  artifact: ConversationArtifact;
  onOpenFile?: (path: string, base: ConversationArtifact) => void;
  sessionId: string;
  active: boolean;
}) {
  const { rpc, connection } = useApp();
  const copyArtifactPath = useCopyArtifactPath();
  const [preview, setPreview] = useState<ConversationArtifactPreview>();
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  const [copied, setCopied] = useState(false);
  const [pathCopied, setPathCopied] = useState(false);
  const copyTimer = useRef<number | undefined>(undefined);
  const pathCopyTimer = useRef<number | undefined>(undefined);
  const { format, path, source, line, column } = artifact;
  const endpoint = useContext(AssetEndpoint);
  const streamedImage = format === "image" && Boolean(endpoint);
  const documentContext = useMemo(() => ({
    mode: "artifact" as const, sessionId, source, documentPath: path,
    onOpenFile: onOpenFile ? (target: string) => onOpenFile(target, artifact) : undefined,
  }), [sessionId, source, path, artifact, onOpenFile]);
  const html = isHtmlArtifact(artifact);
  const [sourceView, setSourceView] = useState(Boolean(line));
  useLayoutEffect(() => setSourceView(Boolean(line)), [path, line, column]);
  const framePath = html && endpoint && source === "workspace" ? path : undefined;
  const sourceOnly = !framePath && !!preview?.truncated;
  const showPage = html && !sourceView && !sourceOnly;
  const location = line ? [path, line, column].filter((part) => part != null).join(":") : path;
  const codeLanguage = format === "image" ? undefined : detectCodeLanguage(path);
  const lineCount =
    format !== "image" && preview?.content ? preview.content.split("\n").length : undefined;

  useEffect(() => () => {
    window.clearTimeout(copyTimer.current);
    window.clearTimeout(pathCopyTimer.current);
  }, []);

  useEffect(() => {
    if (streamedImage || format === "file" || connection !== "online" || preview) return;
    let active = true;
    setError(false);
    const params: ReadSessionArtifactParams = { sessionId, path, source };
    void rpc<ConversationArtifactPreview>("session.artifactPreview", params, { quiet: true })
      .then((result) => {
        if (active) setPreview(result);
      })
      .catch(() => {
        if (active) setError(true);
      });
    return () => {
      active = false;
    };
  }, [connection, format, path, preview, retry, rpc, sessionId, source, streamedImage]);

  async function copyContent() {
    if (!preview?.content) return;
    try {
      await navigator.clipboard.writeText(preview.content);
      window.clearTimeout(copyTimer.current);
      setCopied(true);
      copyTimer.current = window.setTimeout(() => setCopied(false), 1200);
    } catch {
      setCopied(false);
    }
  }

  async function copyPath() {
    if (!(await copyArtifactPath(artifact, sessionId))) return;
    window.clearTimeout(pathCopyTimer.current);
    setPathCopied(true);
    pathCopyTimer.current = window.setTimeout(() => setPathCopied(false), 1200);
  }

  return (
    <article className="conversation-artifact-preview" data-html={html || undefined} aria-label={artifact.title}>
      <header>
        <div className="conversation-artifact-meta">
          <button
            type="button"
            className={cn("conversation-artifact-path-button", pathCopied && "is-copied")}
            aria-label={t("复制路径")}
            data-tooltip={t("复制路径")}
            title={location}
            onClick={() => void copyPath()}
          >
            <span className="conversation-artifact-path-text">{location}</span>
            {pathCopied ? (
              <CheckIcon className="size-3.5 shrink-0" aria-hidden="true" />
            ) : (
              <CopyIcon className="size-3.5 shrink-0" aria-hidden="true" />
            )}
          </button>
          {codeLanguage && !html ? (
            <span className="conversation-artifact-lang">{codeLanguage.label}</span>
          ) : null}
          {lineCount && !showPage ? (
            <span className="conversation-artifact-lines">{t("{0} 行", lineCount)}</span>
          ) : null}
        </div>
        <div className="conversation-artifact-actions">
          {html && preview ? (
            <>
              <div className="artifact-view-switch" role="group" aria-label={t("HTML 视图")}>
                <button type="button" aria-label={t("预览")} aria-pressed={showPage} disabled={sourceOnly}
                  title={framePath ? t("隔离预览可加载同目录资源") : t("隔离预览仅加载内嵌资源")} onClick={() => setSourceView(false)}>
                  <EyeIcon aria-hidden="true" className="size-3.5" />{t("预览")}
                </button>
                <button type="button" aria-label={t("源码")} aria-pressed={!showPage} onClick={() => setSourceView(true)}>
                  <Code2Icon aria-hidden="true" className="size-3.5" />{t("源码")}
                </button>
              </div>
              <button type="button" className="ghost-button artifact-html-refresh" aria-label={t("刷新")}
                data-tooltip={t("刷新")} disabled={connection !== "online"} onClick={() => setPreview(undefined)}>
                <RefreshCwIcon aria-hidden="true" className="size-3.5" />
              </button>
            </>
          ) : null}
          {format !== "image" && preview?.content ? (
            <button
              type="button"
              className="ghost-button conversation-artifact-copy"
              aria-label={html ? t("复制源码") : t("复制文件内容")}
              data-tooltip={html ? t("复制源码") : t("复制文件内容")}
              onClick={() => void copyContent()}
            >
              {copied ? (
                <CheckIcon className="size-3.5" aria-hidden="true" />
              ) : (
                <CopyIcon className="size-3.5" aria-hidden="true" />
              )}
              {!html && <span>{copied ? t("已复制") : t("复制")}</span>}
            </button>
          ) : null}
          <ArtifactOpenOptions artifact={artifact} sessionId={sessionId} />
        </div>
      </header>
      {format === "file" ? (
        <p className="conversation-artifact-unavailable">{t("此文件格式暂无应用内预览。")}</p>
      ) : (
        <div
          className="conversation-artifact-content"
          aria-busy={!streamedImage && !preview && !error && connection === "online"}
        >
          {html && preview && !sourceOnly ? (
            <HtmlArtifactFrame key={JSON.stringify([sessionId, framePath, endpoint?.port])} path={framePath} sessionId={sessionId} content={preview.content} title={artifact.title} visible={active && showPage} />
          ) : null}
          {html && !showPage && preview?.truncated ? (
            <p role="status">{t("HTML 文件过大，仅显示部分源码。")}</p>
          ) : null}
          {streamedImage ? (
            <MarkdownImage standalone doc={{ mode: "artifact", sessionId, source }} src={path} alt={artifact.title} />
          ) : preview ? (
            <>
              {showPage ? null : format === "image" ? (
                /^data:image\/(png|jpeg|gif|webp);base64,/.test(preview.content) ? (
                  <img
                    className="conversation-artifact-image"
                    alt={artifact.title}
                    src={preview.content}
                  />
                ) : (
                  <p role="status">{t("无法预览产物")}</p>
                )
              ) : format === "markdown" && !line ? (
                <Markdown text={preview.content} documentContext={documentContext} />
              ) : (
                <ArtifactSource
                  content={preview.content}
                  grammar={codeLanguage?.grammar}
                  line={line ?? undefined}
                  active={active}
                />
              )}
              {preview.truncated && !html ? <p role="status">{t("预览仅显示文件开头。")}</p> : null}
            </>
          ) : (
            <>
              <p role="status">
                {t(connection !== "online" ? "连接恢复后可用" : error ? "无法预览产物" : "正在读取文件…")}
              </p>
              {error && connection === "online" ? (
                <button
                  type="button"
                  className="ghost-button"
                  onClick={() => setRetry((value) => value + 1)}
                >
                  {t("重试")}
                </button>
              ) : null}
            </>
          )}
        </div>
      )}
    </article>
  );
}

function PlainArtifactSource({
  content,
  line,
  highlightedRef,
}: {
  content: string;
  line?: number;
  highlightedRef: RefObject<HTMLElement | null>;
}) {
  const selection = useMemo(() => {
    if (!line) return;
    let start = 0;
    for (let cursor = 1; cursor < line; cursor += 1) {
      const next = content.indexOf("\n", start);
      if (next < 0) return;
      start = next + 1;
    }
    const end = content.indexOf("\n", start);
    return { start, end: end < 0 ? content.length : end };
  }, [content, line]);

  return (
    <pre>
      {selection ? (
        <>
          {content.slice(0, selection.start)}
          <mark ref={highlightedRef}>{content.slice(selection.start, selection.end) || " "}</mark>
          {content.slice(selection.end)}
        </>
      ) : (
        content
      )}
    </pre>
  );
}

function ArtifactSource({
  content,
  grammar,
  line,
  active,
}: {
  content: string;
  grammar?: string;
  line?: number;
  active: boolean;
}) {
  const highlighted = useRef<HTMLElement>(null);
  const lastLine = useRef<number | undefined>(undefined);

  useLayoutEffect(() => {
    const target = highlighted.current;
    const scroll = target?.closest(".conversation-artifact-content");
    if (!active || !target || !scroll || lastLine.current === line) return;
    lastLine.current = line;
    scroll.scrollTop +=
      target.getBoundingClientRect().top -
      scroll.getBoundingClientRect().top -
      scroll.clientHeight / 3;
  }, [active, line, content, grammar]);

  return (
    <Suspense fallback={<PlainArtifactSource content={content} line={line} highlightedRef={highlighted} />}>
      <ArtifactCodeLines
        content={content}
        grammar={grammar}
        line={line}
        active={active}
        highlightedRef={highlighted}
      />
    </Suspense>
  );
}

type OpenAppEntry = { id: string; name: string; path: string };

const openArtifactOptions = [
  { action: "default", label: "使用默认应用打开" },
  { action: "copy-path", label: "复制文件路径" },
  { action: "reveal", label: "在 Finder 中显示" },
  { action: "choose", label: "选择其他应用…" },
] as const;

function readPreferredAppPath() {
  try {
    return localStorage.getItem(PREFERRED_OPEN_APP_KEY) ?? undefined;
  } catch {
    return undefined;
  }
}

function savePreferredAppPath(appPath: string) {
  try {
    localStorage.setItem(PREFERRED_OPEN_APP_KEY, appPath);
  } catch {
    // Ignore storage unavailability in sandboxed browsers.
  }
}

function ArtifactOpenOptions({
  artifact,
  sessionId,
}: {
  artifact: ConversationArtifact;
  sessionId: string;
}) {
  const { toast } = useApp();
  const copyArtifactPath = useCopyArtifactPath();
  const id = useId();
  const popover = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [apps, setApps] = useState<OpenAppEntry[]>([]);
  const [preferredPath, setPreferredPath] = useState<string | undefined>(readPreferredAppPath);
  const bridge = window.agenta;

  useEffect(() => {
    if (!bridge?.listOpenApps || bridge.remoteId) return;
    let active = true;
    void bridge.listOpenApps().then((list) => {
      if (active && Array.isArray(list)) setApps(list);
    }).catch(() => {});
    return () => {
      active = false;
    };
  }, [bridge]);

  if (!bridge?.openSessionArtifact || bridge.remoteId) return null;

  const preferredApp = apps.find((app) => app.path === preferredPath) ?? apps[0];
  const browser = isHtmlArtifact(artifact);

  async function runOpen(action: "default" | "choose" | "reveal" | "app" | "browser", appPath?: string) {
    popover.current?.hidePopover();
    setLaunching(true);
    try {
      if (action === "app" && appPath) {
        savePreferredAppPath(appPath);
        setPreferredPath(appPath);
        await bridge?.openSessionArtifact?.(sessionId, artifact.source, artifact.path, "app", appPath);
      } else {
        await bridge?.openSessionArtifact?.(sessionId, artifact.source, artifact.path, action);
      }
    } catch {
      toast(t("文件不可用"), "error");
    } finally {
      setLaunching(false);
    }
  }

  return (
    <>
      {browser || preferredApp ? (
        <div className="conversation-artifact-open-group">
          <button
            type="button"
            className="conversation-artifact-open-primary"
            disabled={launching}
            aria-label={browser ? t("在浏览器中打开") : undefined}
            data-tooltip={browser ? t("在浏览器中打开") : t("使用 {0} 打开", preferredApp.name)}
            onClick={() => void (browser ? runOpen("browser") : runOpen("app", preferredApp.path))}
          >
            {browser ? <ExternalLinkIcon className="size-3.5 shrink-0" aria-hidden="true" />
              : <Code2Icon className="size-3.5 shrink-0" aria-hidden="true" />}
            <span>{browser ? t("在浏览器中打开") : preferredApp.name}</span>
          </button>
          <button
            type="button"
            className="conversation-artifact-open is-split"
            popoverTarget={id}
            aria-haspopup="dialog"
            aria-expanded={open}
            aria-controls={id}
            aria-label={t("打开方式")}
            data-tooltip={t("打开方式")}
            disabled={launching}
          >
            <ChevronDownIcon className="size-3.5" aria-hidden="true" />
          </button>
        </div>
      ) : (
        <button
          type="button"
          className="ghost-button conversation-artifact-open"
          popoverTarget={id}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={id}
          disabled={launching}
        >
          <ExternalLinkIcon className="size-3.5 shrink-0" aria-hidden="true" />
          <span>{t("打开方式")}</span>
          <ChevronDownIcon className="size-3.5 shrink-0" aria-hidden="true" />
        </button>
      )}
      <div
        id={id}
        ref={popover}
        className="conversation-artifact-open-options"
        popover="auto"
        role="dialog"
        aria-label={t("打开方式")}
        onToggle={(event) => setOpen(event.newState === "open")}
      >
        {apps.length > 0 ? (
          <>
            <div className="conversation-artifact-open-section">{t("本机编辑器")}</div>
            {apps.map((app) => {
              const chosen = preferredApp?.path === app.path;
              return (
                <button
                  type="button"
                  key={app.path}
                  data-preferred={chosen ? "" : undefined}
                  onClick={() => void runOpen("app", app.path)}
                >
                  <Code2Icon className="size-3.5 shrink-0" aria-hidden="true" />
                  <span className="flex-1 truncate">{app.name}</span>
                  {chosen ? <CheckIcon className="size-3.5 shrink-0 text-primary" aria-hidden="true" /> : null}
                </button>
              );
            })}
            <div className="conversation-artifact-open-divider" role="separator" />
          </>
        ) : null}
        {openArtifactOptions.map(({ action, label }) => {
          if (action === "copy-path") {
            return (
              <button
                type="button"
                key={action}
                onClick={() => {
                  popover.current?.hidePopover();
                  void copyArtifactPath(artifact, sessionId);
                }}
              >
                <CopyIcon className="size-3.5 shrink-0" aria-hidden="true" />
                <span>{t(label)}</span>
              </button>
            );
          }
          const Icon =
            action === "reveal"
              ? FolderOpenIcon
              : action === "choose"
                ? AppWindowIcon
                : ExternalLinkIcon;
          return (
            <button
              type="button"
              key={action}
              onClick={() => void runOpen(action)}
            >
              <Icon className="size-3.5 shrink-0" aria-hidden="true" />
              <span>{t(label)}</span>
            </button>
          );
        })}
      </div>
    </>
  );
}
