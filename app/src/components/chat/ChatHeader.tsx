import { ChevronDownIcon, SearchIcon } from "lucide-react";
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

interface ChatHeaderProps {
  title: string;
  workspaceLabel?: string;
  canRename?: boolean;
  onRename?: (title: string) => Promise<void> | void;
  onFindInThread?: () => void;
  showFindButton?: boolean;
  menuActions?: ChatHeaderMenuAction[];
  rightSlot?: ReactNode;
  className?: string;
  standaloneHeading?: boolean;
}

export function ChatHeader({
  title,
  workspaceLabel,
  canRename = false,
  onRename,
  onFindInThread,
  showFindButton = true,
  menuActions = [],
  rightSlot,
  className,
  standaloneHeading = false,
}: ChatHeaderProps) {
  const workspace = useConversationWorkspace();
  const { shortcuts: { find } } = usePreferences();
  const handleFindInThread = onFindInThread ?? workspace?.openFind;
  const [renamingValue, setRenamingValue] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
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
    setMenuOpen(false);
    startRename();
  };

  const hasMenu = canRename || Boolean(handleFindInThread) || menuActions.length > 0;

  return (
    <header
      className={cn(
        standaloneHeading ? "standalone-session-heading" : "detail-header",
        "group/chat-header flex min-w-0 items-center justify-between gap-3 bg-transparent",
        className,
      )}
    >
      <div className="flex min-w-0 flex-1 items-center gap-1.5" onDoubleClick={handleDoubleClick}>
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
            {hasMenu ? (
              <Menu open={menuOpen} onOpenChange={setMenuOpen}>
                <MenuTrigger
                  render={
                    <button
                      type="button"
                      aria-label={t("会话操作菜单")}
                      className={cn(
                        "inline-flex size-6 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-opacity hover:bg-accent hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring",
                        menuOpen
                          ? "opacity-100 bg-accent text-foreground"
                          : "opacity-0 group-hover/chat-header:opacity-100",
                      )}
                    />
                  }
                >
                  <ChevronDownIcon className="size-3.5" aria-hidden="true" />
                </MenuTrigger>
                <MenuPopup align="start" sideOffset={6}>
                  {canRename && onRename ? (
                    <MenuItem onClick={startRename}>{t("重命名")}</MenuItem>
                  ) : null}
                  {handleFindInThread ? (
                    <MenuItem onClick={handleFindInThread}>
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
            ) : null}
            {workspaceLabel ? (
              <span
                className="hidden sm:inline-flex min-w-0 items-center gap-1.5 text-xs leading-6 text-muted-foreground truncate"
                title={workspaceLabel}
              >
                <span aria-hidden="true" className="text-muted-foreground/50">/</span>
                <span className="truncate">{workspaceLabel}</span>
              </span>
            ) : null}
          </>
        )}
      </div>

      {(showFindButton && handleFindInThread) || rightSlot ? (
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
          {rightSlot}
        </div>
      ) : null}
    </header>
  );
}
