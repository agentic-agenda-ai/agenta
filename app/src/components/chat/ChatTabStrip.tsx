import {
  FileTextIcon,
  GitCompareArrowsIcon,
  MessageSquareIcon,
  PlusIcon,
  XIcon,
} from "lucide-react";
import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { conversationTabKey, type ConversationTab } from "../../lib/conversation-tabs";
import { sessionStatusLabel } from "../../lib/format";
import { t } from "../../lib/i18n";
import { cn } from "../../lib/cn";
import type { Session } from "../../protocol";

interface ChatTabStripProps {
  stripRef: RefObject<HTMLDivElement | null>;
  tabs: readonly ConversationTab[];
  activeKey?: string;
  initialSessionId?: string;
  sessions: readonly Session[];
  defaultSessionTitle?: string;
  attentionSessionIds?: ReadonlySet<string>;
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
  canCloseTab?: (tab: ConversationTab) => boolean;
  onNewDraft?: () => void;
  newDraftLabel?: string;
  rightSlot?: ReactNode;
}

export function ChatTabStrip({
  stripRef,
  tabs,
  activeKey,
  initialSessionId,
  sessions,
  defaultSessionTitle,
  attentionSessionIds,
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
  const [localRenamingId, setLocalRenamingId] = useState<string | null>(null);
  const committedRef = useRef(false);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const activeRenamingId = renamingSessionId !== undefined ? renamingSessionId : localRenamingId;

  useEffect(() => {
    if (!activeRenamingId) return;
    const frame = requestAnimationFrame(() => {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, [activeRenamingId]);

  if (!tabs.length && !onNewDraft && !rightSlot) return null;

  const hasDraftTabs = tabs.some((tab) => tab.kind === "draft");

  const labelFor = (tab: ConversationTab) => {
    if (tab.kind === "artifact") return tab.artifact.title;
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
    if (!onRenameSession || (canRenameSession && !canRenameSession(entry))) return;
    committedRef.current = false;
    if (onStartRenameSession) onStartRenameSession(entry);
    else setLocalRenamingId(entry.id);
  };

  const endRename = () => {
    if (onCancelRenameSession) onCancelRenameSession();
    else setLocalRenamingId(null);
  };

  const commitRename = (entry: Session, raw: string) => {
    endRename();
    const trimmed = raw.trim();
    if (!trimmed || trimmed === entry.title.trim()) return;
    void onRenameSession?.(entry, trimmed);
  };

  return (
    <div
      ref={stripRef}
      className="conversation-workspace-tabs conversation-navigator-tabs"
      role="group"
      aria-label={t("会话视图")}
    >
      {tabs.map((tab) => {
        const key = conversationTabKey(tab);
        const selected = key === activeKey;
        const label = labelFor(tab);
        const primary = tab.kind === "session" && tab.sessionId === initialSessionId;
        const closable = canCloseTab
          ? canCloseTab(tab)
          : tab.kind === "draft"
            ? tabs.length > 1
            : !primary;
        const tabSession =
          tab.kind === "session" ? sessions.find((entry) => entry.id === tab.sessionId) : undefined;
        const hasPendingQuestion = Boolean(tabSession && attentionSessionIds?.has(tabSession.id));
        const status = tabSession?.pendingApproval ? "waiting_approval" : tabSession?.status;
        const sessionState =
          status === "waiting_approval"
            ? "waiting_approval"
            : hasPendingQuestion
              ? "waiting_question"
              : status === "starting" || status === "running"
                ? "running"
                : status === "archived"
                  ? "archived"
                  : tabSession?.unread
                    ? "unread"
                    : undefined;
        const indicatorText = hasPendingQuestion && status !== "waiting_approval"
          ? t("待回答")
          : status && (status === "waiting_approval" || status === "starting" || status === "running" || status === "archived")
            ? t(sessionStatusLabel[status])
            : tabSession?.unread
              ? t("有新回复")
              : undefined;
        const tabTitle = indicatorText ? `${label} · ${indicatorText}` : label;
        const renaming = Boolean(tabSession && activeRenamingId === tabSession.id);
        const editable = Boolean(tabSession && onRenameSession && (!canRenameSession || canRenameSession(tabSession)));

        return (
          <div
            className="conversation-reader-tab"
            key={key}
            data-active={selected ? "" : undefined}
            data-tab-kind={tab.kind}
            data-session-id={tabSession?.id}
            data-session-state={sessionState}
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
                autoFocus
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
                  if (event.key === "Enter") {
                    event.preventDefault();
                    committedRef.current = true;
                    commitRename(tabSession, event.currentTarget.value);
                  } else if (event.key === "Escape") {
                    event.preventDefault();
                    committedRef.current = true;
                    endRename();
                  }
                }}
              />
            ) : (
              <button
                type="button"
                title={tabTitle}
                aria-pressed={selected}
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
                onKeyDown={
                  tabSession && (editable || onSessionContextMenu)
                    ? (event) => {
                        if (editable && event.key === "F2") {
                          event.preventDefault();
                          beginRename(tabSession);
                        } else if (
                          onSessionContextMenu &&
                          ((event.key === "F10" && event.shiftKey) || event.key === "ContextMenu")
                        ) {
                          event.preventDefault();
                          onSessionContextMenu(tabSession, event);
                        }
                      }
                    : undefined
                }
              >
                {sessionState === "running" ? (
                  <span className="running-spinner conversation-tab-spinner" aria-hidden="true" />
                ) : sessionState === "waiting_approval" || sessionState === "waiting_question" ? (
                  <span className="conversation-tab-attention-dot" aria-hidden="true" />
                ) : sessionState === "unread" ? (
                  <span className="conversation-tab-unread-dot" aria-hidden="true" />
                ) : tab.kind === "artifact" || tab.kind === "artifacts" ? (
                  <FileTextIcon className="conversation-tab-icon" aria-hidden="true" />
                ) : tab.kind === "changes" ? (
                  <GitCompareArrowsIcon className="conversation-tab-icon" aria-hidden="true" />
                ) : (
                  <MessageSquareIcon className="conversation-tab-icon" aria-hidden="true" />
                )}
                <span className="conversation-tab-label">{label}</span>
              </button>
            )}
            {closable && !renaming ? (
              <button
                type="button"
                className="conversation-tab-close"
                aria-label={t("关闭标签 {0}", label)}
                onClick={() => {
                  onClose(key);
                  requestAnimationFrame(() =>
                    stripRef.current?.querySelector<HTMLButtonElement>("[aria-pressed=true]")?.focus(),
                  );
                }}
              >
                <XIcon className="size-3" aria-hidden="true" />
              </button>
            ) : null}
          </div>
        );
      })}
      {onNewDraft ? (
        <button
          type="button"
          className={cn(
            "todo-new-session conversation-new-draft-tab inline-flex shrink-0 items-center gap-1 rounded-md border border-dashed border-border px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:border-foreground/25 hover:bg-accent hover:text-foreground",
          )}
          onClick={onNewDraft}
          title={newDraftLabel ?? t("新会话")}
        >
          <PlusIcon className="size-3.5" aria-hidden="true" />
          <span>{newDraftLabel ?? t("新会话")}</span>
        </button>
      ) : null}
      {rightSlot ? <div className="ms-auto flex shrink-0 items-center gap-1">{rightSlot}</div> : null}
    </div>
  );
}
