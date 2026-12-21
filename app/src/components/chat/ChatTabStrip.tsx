import { shortcutAria, shortcutLabel } from "../../lib/shortcuts";
import { artifactFileName, artifactKey, artifactLabel, disambiguateArtifactLabels } from "../../lib/conversation-artifacts";
import {
  CircleCheckIcon,
  CircleXIcon,
  ClockIcon,
  FolderOpenIcon,
  GitCompareArrowsIcon,
  MessageSquareIcon,
  PencilIcon,
  PlusIcon,
  TriangleAlertIcon,
  XIcon,
  type LucideIcon,
} from "lucide-react";
import {
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { conversationDraftKey, useDraftKeys } from "../../lib/conversation-drafts";
import {
  conversationTabKey,
  disambiguateExternalFileLabels,
  externalFileTabTitle,
  type ConversationTab,
} from "../../lib/conversation-tabs";
import { followupLabel, sessionStatusLabel } from "../../lib/format";
import { t } from "../../lib/i18n";
import { cn } from "../../lib/cn";
import { syncElementAnimations } from "../../lib/visibleAnimation";
import { sessionTurnOutcome, turnOutcomeLabel } from "../../lib/todoLifecycle";
import type { Session, SessionTurnOutcome } from "../../protocol";
import { ArtifactFileIcon } from "../ArtifactFileIcon";
import "../conversation-navigation.css";

type SessionNavigationIndicator = {
  state:
    | "waiting_approval"
    | "waiting_question"
    | "running"
    | "archived"
    | "cancelled"
    | "waiting_followup"
    | "unread"
    | SessionTurnOutcome;
  label: string;
  outcomeIcon?: LucideIcon;
};

const turnOutcomeIcons: Record<SessionTurnOutcome, LucideIcon> = {
  completed: CircleCheckIcon,
  interrupted: TriangleAlertIcon,
  failed: CircleXIcon,
};

export function sessionNavigationIndicator(
  session: Session,
  followupAt?: string,
  hasPendingQuestion?: boolean,
): SessionNavigationIndicator | undefined {
  const { status, pendingApproval, unread } = session;
  if (status === "archived") return { state: "archived", label: t(sessionStatusLabel.archived) };
  // Cancellation is final for the assignment even though the session keeps its
  // original terminal status for audit.
  if (session.assignment?.cancelledAt) return { state: "cancelled", label: t("已取消") };
  if (pendingApproval || status === "waiting_approval") {
    return { state: "waiting_approval", label: t(sessionStatusLabel.waiting_approval) };
  }
  if (hasPendingQuestion) return { state: "waiting_question", label: t("待回答") };
  if (status === "starting" || status === "running") return { state: "running", label: t(sessionStatusLabel[status]) };
  if (followupAt) return { state: "waiting_followup", label: followupLabel(followupAt) };

  const outcome = sessionTurnOutcome(session);
  if (unread && (!outcome || outcome === "completed")) return { state: "unread", label: t("有新回复") };
  if (outcome) return { state: outcome, label: t(turnOutcomeLabel[outcome]), outcomeIcon: turnOutcomeIcons[outcome] };
}

interface ChatTabStripProps {
  stripRef: RefObject<HTMLDivElement | null>;
  tabs: readonly ConversationTab[];
  activeKey?: string;
  todoId?: string;
  sessions: readonly Session[];
  defaultSessionTitle?: string;
  attentionSessionIds?: ReadonlySet<string>;
  sessionFollowups?: ReadonlyMap<string, string>;
  renamingSessionId?: string | null;
  canRenameSession?: (session: Session) => boolean;
  onStartRenameSession?: (session: Session) => void;
  onCancelRenameSession?: () => void;
  onRenameSession?: (session: Session, title: string) => Promise<void> | void;
  onSessionContextMenu?: (
    session: Session,
    event: ReactMouseEvent<HTMLElement> | ReactKeyboardEvent<HTMLElement>,
  ) => void;
  onSelect: (tab: ConversationTab) => void;
  onClose: (key: string) => void;
  canCloseTab: (tab: ConversationTab) => boolean;
  onNewDraft?: () => void;
  newDraftLabel?: string;
  rightSlot?: ReactNode;
}

export function ChatTabStrip({
  stripRef,
  tabs,
  activeKey,
  todoId,
  sessions,
  defaultSessionTitle,
  attentionSessionIds,
  sessionFollowups,
  renamingSessionId,
  canRenameSession,
  onStartRenameSession,
  onCancelRenameSession,
  onRenameSession,
  onSessionContextMenu,
  onSelect,
  onClose,
  canCloseTab,
  onNewDraft,
  newDraftLabel,
  rightSlot,
}: ChatTabStripProps) {
  const draftKeys = useDraftKeys();
  const [localRenamingId, setLocalRenamingId] = useState<string | null>(null);
  const [focusedKey, setFocusedKey] = useState<string>();
  const committedRef = useRef(false);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const pendingFocus = useRef<{ from: HTMLElement; key?: string } | null>(null);
  const activeRenamingId = renamingSessionId !== undefined ? renamingSessionId : localRenamingId;
  const keys = tabs.map(conversationTabKey);
  const selectedKey = activeKey && keys.includes(activeKey) ? activeKey : keys[0];
  const tabStop = focusedKey && keys.includes(focusedKey) ? focusedKey : selectedKey;
  const canEdit = (session: Session) => Boolean(onRenameSession && (!canRenameSession || canRenameSession(session)));
  const eligibleForRename = !!activeRenamingId && sessions.some((session) => session.id === activeRenamingId && canEdit(session));

  function endRename() {
    if (onCancelRenameSession) onCancelRenameSession();
    else setLocalRenamingId(null);
  }

  function tabButton(key?: string) {
    if (key === undefined) return;
    return stripRef.current?.querySelector<HTMLButtonElement>(`[role="tab"][data-tab-key="${CSS.escape(key)}"]`);
  }

  useLayoutEffect(() => {
    if (!activeRenamingId) return;
    const input = renameInputRef.current;
    if (!input) {
      endRename();
      const key = conversationTabKey({ kind: "session", sessionId: activeRenamingId });
      if (focusedKey === key && document.activeElement === document.body) tabButton(key)?.focus();
      return;
    }
    committedRef.current = false;
    input.focus();
    input.select();
  }, [activeRenamingId, eligibleForRename]);

  useLayoutEffect(() => {
    const request = pendingFocus.current;
    pendingFocus.current = null;
    if (document.activeElement !== document.body) return;
    const removedFocusedTab = focusedKey !== undefined && !keys.includes(focusedKey);
    const removedFocusedControl = request ? !request.from.isConnected : removedFocusedTab;
    if (!removedFocusedControl) return;
    const next = tabButton(request?.key) ?? tabButton(selectedKey) ??
      stripRef.current?.querySelector<HTMLElement>("button:not([tabindex='-1']):not(:disabled)");
    next?.focus();
  });

  if (!tabs.length && !onNewDraft && !rightSlot) return null;

  const hasDraftTabs = tabs.some((tab) => tab.kind === "draft");

  const hints = disambiguateArtifactLabels(tabs.flatMap(tab => tab.kind === "artifact" ? [tab.artifact] : []));
  const fileHints = disambiguateExternalFileLabels(tabs.flatMap(tab => tab.kind === "file" ? [tab.file] : []));
  const labelFor = (tab: ConversationTab) => {
    if (tab.kind === "artifact") return artifactLabel(tab.artifact, hints);
    if (tab.kind === "file") {
      return [externalFileTabTitle(tab.file), fileHints.get(tab.file.path), t("外部文件")]
        .filter(Boolean).join(" · ");
    }
    if (tab.kind === "draft") return tab.title || t("新会话");
    if (tab.kind === "session") {
      const matched = sessions.find((entry) => entry.id === tab.sessionId);
      const customSingleTitle =
        defaultSessionTitle !== undefined &&
        Boolean(matched?.title.trim()) &&
        matched!.title.trim() !== defaultSessionTitle.trim();
      return sessions.length > 1 || hasDraftTabs || customSingleTitle
        ? matched?.title || t("未命名会话")
        : t("会话");
    }
    return t(tab.kind === "changes" ? "变更" : "产物");
  };

  const beginRename = (entry: Session) => {
    if (onStartRenameSession) onStartRenameSession(entry);
    else setLocalRenamingId(entry.id);
  };

  const commitRename = (entry: Session, raw: string) => {
    committedRef.current = true;
    endRename();
    const trimmed = raw.trim();
    if (!canEdit(entry) || !trimmed || trimmed === entry.title.trim()) return;
    void onRenameSession?.(entry, trimmed);
  };

  function closeTab(position: number, row: HTMLElement) {
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && row.contains(focused)) {
      pendingFocus.current = { from: focused, key: keys[position + 1] ?? keys[position - 1] };
    }
    onClose(keys[position]);
  }

  return (
    <div
      ref={stripRef}
      className="conversation-workspace-tabs conversation-navigator-tabs"
    >
      {tabs.length ? (
        <div
          className="conversation-tablist"
          role="tablist"
          aria-label={t("会话视图")}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) setFocusedKey(undefined);
          }}
        >
          {tabs.map((tab, position) => {
            const key = keys[position];
            const selected = key === selectedKey;
            const label = labelFor(tab);
            const hint = tab.kind === "artifact"
              ? hints.get(artifactKey(tab.artifact))
              : tab.kind === "file"
                ? [fileHints.get(tab.file.path), t("外部文件")].filter(Boolean).join(" · ")
                : undefined;
            const closable = canCloseTab(tab);
            const tabSession =
              tab.kind === "session" ? sessions.find((entry) => entry.id === tab.sessionId) : undefined;
            const hasDraft = tab.kind === "session"
              ? draftKeys.has(conversationDraftKey("session", tab.sessionId))
              : tab.kind === "draft" && todoId
                ? draftKeys.has(conversationDraftKey("todo", `${todoId}:${tab.draftId}`))
                  || (tab.draftId === "draft-1" && draftKeys.has(conversationDraftKey("todo", todoId)))
                : false;
            const indicator = tabSession
              ? sessionNavigationIndicator(
                  tabSession,
                  sessionFollowups?.get(tabSession.id),
                  attentionSessionIds?.has(tabSession.id),
                )
              : undefined;
            const sessionState = indicator?.state;
            const OutcomeIcon = indicator?.outcomeIcon;
            const suppressActiveStateIcon = selected && sessionState === "completed";
            const visibleTabState = suppressActiveStateIcon ? undefined : sessionState;
            const VisibleOutcomeIcon = suppressActiveStateIcon ? undefined : OutcomeIcon;
            const tabTitleBase = indicator ? `${label} · ${indicator.label}` : label;
            const tabTitle = hasDraft ? `${tabTitleBase} · ${t("草稿")}` : tabTitleBase;
            const editable = Boolean(tabSession && canEdit(tabSession));
            const renaming = Boolean(editable && tabSession && activeRenamingId === tabSession.id);
            const hasMenu = Boolean(tabSession && onSessionContextMenu);
            const shortcuts = [closable && "Delete Backspace", editable && "F2", hasMenu && "Shift+F10 ContextMenu"]
              .filter(Boolean).join(" ");

            return (
              <div
                className="conversation-reader-tab"
                key={key}
                role="presentation"
                data-active={selected ? "" : undefined}
                data-tab-kind={tab.kind}
                data-session-id={tabSession?.id}
                data-session-state={sessionState}
                data-closable={closable && !renaming ? "" : undefined}
                onFocus={() => setFocusedKey(key)}
                onMouseDown={closable && !renaming ? (event) => {
                  if (event.button === 1) event.preventDefault();
                } : undefined}
                onAuxClick={closable && !renaming ? (event) => {
                  if (event.button !== 1) return;
                  event.preventDefault();
                  closeTab(position, event.currentTarget);
                } : undefined}
                onContextMenu={
                  tabSession && onSessionContextMenu && !renaming
                    ? (event) => {
                        event.preventDefault();
                        onSessionContextMenu(tabSession, event);
                      }
                    : undefined
                }
              >
                {renaming && tabSession ? (
                  <input
                    ref={renameInputRef}
                    dir="auto"
                    aria-label={t("重命名会话")}
                    className="conversation-tab-rename-input"
                    defaultValue={tabSession.title}
                    maxLength={120}
                    onBlur={(event) => {
                      if (committedRef.current) return;
                      commitRename(tabSession, event.currentTarget.value);
                    }}
                    onKeyDown={(event) => {
                      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                      if (event.key !== "Enter" && event.key !== "Escape") return;
                      event.preventDefault();
                      pendingFocus.current = { from: event.currentTarget, key };
                      if (event.key === "Enter") {
                        commitRename(tabSession, event.currentTarget.value);
                      } else {
                        committedRef.current = true;
                        endRename();
                      }
                    }}
                  />
                ) : (
                  <button
                    type="button"
                    role="tab"
                    tabIndex={key === tabStop ? 0 : -1}
                    data-tooltip={tabTitle} data-tooltip-overflow={tabTitle === label ? "" : undefined}
                    aria-selected={selected}
                    aria-haspopup={hasMenu ? "menu" : undefined}
                    aria-keyshortcuts={shortcuts || undefined}
                    data-tab-key={key}
                    data-session-state={sessionState}
                    aria-label={tabTitle}
                    onClick={() => onSelect(tab)}
                    onDoubleClick={
                      editable && tabSession
                        ? (event) => {
                            if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                            event.preventDefault();
                            beginRename(tabSession);
                          }
                        : undefined
                    }
                    onKeyDown={(event) => {
                      if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229 ||
                          event.metaKey || event.ctrlKey || event.altKey) return;
                      if (tabSession && onSessionContextMenu &&
                          (event.key === "F10" ? event.shiftKey : event.key === "ContextMenu" && !event.shiftKey)) {
                        event.preventDefault();
                        onSessionContextMenu(tabSession, event);
                        return;
                      }
                      if (event.shiftKey) return;
                      if (editable && tabSession && event.key === "F2") {
                        event.preventDefault();
                        beginRename(tabSession);
                      } else if (closable && (event.key === "Delete" || event.key === "Backspace")) {
                        event.preventDefault();
                        if (!event.repeat) closeTab(position, event.currentTarget.parentElement!);
                      } else {
                        let next: number;
                        switch (event.key) {
                          case "Home": next = 0; break;
                          case "End": next = tabs.length - 1; break;
                          case "ArrowLeft":
                          case "ArrowRight": {
                            const rtl = getComputedStyle(event.currentTarget).direction === "rtl";
                            const step = (event.key === "ArrowRight") !== rtl ? 1 : -1;
                            next = (position + step + tabs.length) % tabs.length;
                            break;
                          }
                          default: return;
                        }
                        event.preventDefault();
                        tabButton(keys[next])?.focus();
                      }
                    }}
                  >
                    <span className="conversation-tab-label" data-tooltip-text="">{tab.kind === "artifact"
                      ? artifactFileName(tab.artifact)
                      : tab.kind === "file" ? externalFileTabTitle(tab.file) : label}</span>
                    {hint && <small className="artifact-tab-hint">
                      {hint.length <= 24 ? hint : hint.slice(0, 11) + "…" + hint.slice(-12)}
                    </small>}
                    {hasDraft ? (
                      <span className="conversation-tab-draft-badge" data-tooltip={t("有未发送的草稿")} aria-label={t("草稿")}>
                        <PencilIcon className="size-2.5" aria-hidden="true" />
                      </span>
                    ) : null}
                    <span className="conversation-tab-trailing" aria-hidden="true">
                      {visibleTabState === "running" ? (
                        <span ref={syncElementAnimations} className="running-spinner conversation-tab-spinner" />
                      ) : visibleTabState === "waiting_approval" || visibleTabState === "waiting_question" ? (
                        <span className="conversation-tab-attention-dot" />
                      ) : visibleTabState === "waiting_followup" ? (
                        <ClockIcon className="conversation-tab-icon followup-clock" />
                      ) : visibleTabState === "unread" ? (
                        <span className="conversation-tab-unread-dot" />
                      ) : VisibleOutcomeIcon ? (
                        <VisibleOutcomeIcon className="conversation-tab-icon conversation-turn-outcome-icon" />
                      ) : tab.kind === "file" ? (
                        <ArtifactFileIcon artifact={tab.file} className="conversation-tab-icon" size={13} />
                      ) : tab.kind === "artifact" ? (
                        <ArtifactFileIcon artifact={tab.artifact} className="conversation-tab-icon" size={13} />
                      ) : tab.kind === "artifacts" ? (
                        <FolderOpenIcon className="conversation-tab-icon" />
                      ) : tab.kind === "changes" ? (
                        <GitCompareArrowsIcon className="conversation-tab-icon" />
                      ) : (
                        <MessageSquareIcon className="conversation-tab-icon" />
                      )}
                    </span>
                  </button>
                )}
                {closable && !renaming ? (
                  <button
                    type="button"
                    className="conversation-tab-close"
                    tabIndex={-1}
                    aria-label={t("关闭标签 {0}", label)}
                    aria-keyshortcuts={selected ? shortcutAria("Mod+W") : undefined}
                    data-tooltip={t("关闭标签 {0}", label)}
                    data-tooltip-detail={selected ? shortcutLabel("Mod+W") : undefined}
                    onClick={(event) => closeTab(position, event.currentTarget.parentElement!)}
                  >
                    <XIcon className="size-3" aria-hidden="true" />
                  </button>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
      {onNewDraft ? (
        <button
          type="button"
          className={cn(
            "todo-new-session conversation-new-draft-tab inline-flex shrink-0 items-center justify-center rounded-md border border-dashed border-border text-xs font-medium text-muted-foreground transition-colors hover:border-foreground/25 hover:bg-accent hover:text-foreground",
          )}
          onClick={onNewDraft}
          aria-label={newDraftLabel ?? t("新会话")}
          data-tooltip={newDraftLabel ?? t("新会话")}
        >
          <PlusIcon className="size-3.5" aria-hidden="true" />
          <span className="sr-only">{newDraftLabel ?? t("新会话")}</span>
        </button>
      ) : null}
      {rightSlot ? (
        <div
          className={cn(
            "conversation-tab-strip-right",
            (tabs.length > 0 || Boolean(onNewDraft)) && "has-leading-divider",
          )}
        >
          {rightSlot}
        </div>
      ) : null}
    </div>
  );
}
