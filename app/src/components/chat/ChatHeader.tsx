import { FolderIcon, MoreHorizontalIcon, PinIcon, SearchIcon } from "lucide-react";
import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { cn } from "../../lib/cn";
import { t } from "../../lib/i18n";
import { usePreferences } from "../../lib/preferences";
import { shortcutAria, shortcutLabel } from "../../lib/shortcuts";
import { useConversationWorkspace } from "../ConversationArtifacts";
import { Button } from "../t3-ui/button";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../t3-ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../t3-ui/tooltip";

export interface ChatHeaderMenuAction {
  id: string;
  label: string;
  destructive?: boolean;
  disabled?: boolean;
  onSelect: () => void;
}

export function ChatHeaderMenu({
  canRename = false,
  onStartRename,
  onFindInThread,
  menuActions = [],
}: {
  canRename?: boolean;
  onStartRename?: () => void;
  onFindInThread?: () => void;
  menuActions?: ChatHeaderMenuAction[];
}) {
  const workspace = useConversationWorkspace();
  const { shortcuts: { find } } = usePreferences();
  const handleFindInThread = onFindInThread ?? workspace?.openFind;
  const suppressFinalFocusRef = useRef(false);
  const hasMenu = canRename || Boolean(handleFindInThread) || menuActions.length > 0;
  if (!hasMenu) return null;

  return (
    <Menu>
      <MenuTrigger
        render={
          <button
            type="button"
            aria-label={t("会话操作菜单")}
            title={t("更多操作")}
            className="standalone-header-tool"
          />
        }
      >
        <MoreHorizontalIcon size={15} strokeWidth={1.8} aria-hidden="true" />
      </MenuTrigger>
      <MenuPopup
        align="end"
        sideOffset={6}
        finalFocus={() => {
          if (suppressFinalFocusRef.current) {
            suppressFinalFocusRef.current = false;
            return false;
          }
          return true;
        }}
      >
        {canRename && onStartRename ? (
          <MenuItem
            onClick={() => {
              suppressFinalFocusRef.current = true;
              onStartRename();
            }}
          >
            {t("重命名")}
          </MenuItem>
        ) : null}
        {handleFindInThread ? (
          <MenuItem
            onClick={() => {
              suppressFinalFocusRef.current = true;
              handleFindInThread();
            }}
          >
            {t("在会话中查找")}
            {find ? <span className="ms-auto ps-4 text-xs text-muted-foreground">{shortcutLabel(find)}</span> : null}
          </MenuItem>
        ) : null}
        {(canRename || handleFindInThread) && menuActions.length > 0 ? <MenuSeparator /> : null}
        {menuActions.map((item) => (
          <MenuItem
            key={item.id}
            disabled={item.disabled}
            variant={item.destructive ? "destructive" : "default"}
            onClick={item.onSelect}
          >
            {item.label}
          </MenuItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}

interface ChatHeaderProps {
  title: string;
  workspaceLabel?: string;
  pinned?: boolean;
  renameRequest?: number;
  canRename?: boolean;
  onRename?: (title: string) => Promise<void> | void;
  onFindInThread?: () => void;
  showFindButton?: boolean;
  showInlineMenu?: boolean;
  menuActions?: ChatHeaderMenuAction[];
  rightSlot?: ReactNode;
  className?: string;
  standaloneHeading?: boolean;
}

export function ChatHeader({
  title,
  workspaceLabel,
  pinned = false,
  renameRequest = 0,
  canRename = false,
  onRename,
  onFindInThread,
  showFindButton = true,
  showInlineMenu = true,
  menuActions = [],
  rightSlot,
  className,
  standaloneHeading = false,
}: ChatHeaderProps) {
  const workspace = useConversationWorkspace();
  const { shortcuts: { find } } = usePreferences();
  const handleFindInThread = onFindInThread ?? workspace?.openFind;
  const [renamingValue, setRenamingValue] = useState<string | null>(null);
  const committedRef = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setRenamingValue(null);
  }, [title]);

  const startRename = () => {
    if (!canRename || !onRename) return;
    committedRef.current = false;
    setRenamingValue(title);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
  };

  const startRenameRef = useRef(startRename);
  startRenameRef.current = startRename;
  useEffect(() => {
    if (!renameRequest) return;
    startRenameRef.current();
  }, [renameRequest]);

  const commitRename = (nextRaw: string) => {
    setRenamingValue(null);
    const trimmed = nextRaw.trim();
    if (!trimmed || trimmed === title) return;
    void onRename?.(trimmed);
  };

  const handleRenameKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter") {
      event.preventDefault();
      committedRef.current = true;
      commitRename(event.currentTarget.value);
    } else if (event.key === "Escape") {
      event.preventDefault();
      committedRef.current = true;
      setRenamingValue(null);
    }
  };

  const handleDoubleClick = (event: ReactMouseEvent) => {
    if (!canRename || !onRename) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if ((event.target as HTMLElement).closest("button")) return;
    startRename();
  };

  const hasMenu = canRename || Boolean(handleFindInThread) || menuActions.length > 0;
  const hasInlineRight = (showFindButton && Boolean(handleFindInThread)) || (showInlineMenu && hasMenu) || Boolean(rightSlot);

  return (
    <header
      className={cn(
        standaloneHeading ? "standalone-session-heading" : "detail-header",
        "group/chat-header flex min-w-0 items-center justify-between gap-3 bg-transparent",
        className,
      )}
    >
      <div className="standalone-header-main flex min-w-0 flex-1 items-center gap-2" onDoubleClick={handleDoubleClick}>
        {renamingValue !== null ? (
          <input
            ref={inputRef}
            autoFocus
            dir="auto"
            aria-label={t("会话标题")}
            className="min-w-0 flex-1 rounded-sm bg-transparent px-1 py-0.5 text-sm leading-6 font-medium text-foreground outline-none ring-1 ring-inset ring-ring/60 focus:ring-ring"
            defaultValue={renamingValue}
            onBlur={(event) => {
              if (committedRef.current) return;
              commitRename(event.currentTarget.value);
            }}
            onKeyDown={handleRenameKeyDown}
          />
        ) : (
          <>
            {/* Keep h1.todo-heading flush at left gutter to preserve alignment with conversation tabs */}
            <h1
              className="todo-heading m-0 min-w-0 truncate text-sm leading-6 font-medium text-foreground"
              title={title}
            >
              {title}
            </h1>
            {pinned ? (
              <PinIcon className="standalone-pinned-icon size-3 shrink-0" aria-label={t("已置顶")} />
            ) : null}
            {workspaceLabel ? (
              <span
                className="standalone-workspace-chip hidden sm:inline-flex shrink-0 items-center gap-1"
                title={workspaceLabel}
              >
                <FolderIcon className="size-3 shrink-0" aria-hidden="true" />
                <span className="truncate">{workspaceLabel}</span>
              </span>
            ) : null}
          </>
        )}
      </div>

      {hasInlineRight ? (
        <div className="flex shrink-0 items-center gap-1">
          {showFindButton && handleFindInThread ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={t("在会话中查找")}
                    aria-keyshortcuts={shortcutAria(find)}
                    onClick={handleFindInThread}
                  />
                }
              >
                <SearchIcon />
              </TooltipTrigger>
              <TooltipPopup side="bottom">
                {find ? t("在会话中查找 ({0})", shortcutLabel(find)) : t("在会话中查找")}
              </TooltipPopup>
            </Tooltip>
          ) : null}
          {showInlineMenu ? (
            <ChatHeaderMenu
              canRename={canRename}
              onStartRename={startRename}
              onFindInThread={handleFindInThread}
              menuActions={menuActions}
            />
          ) : null}
          {rightSlot}
        </div>
      ) : null}
    </header>
  );
}
