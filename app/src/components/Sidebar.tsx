import { t } from "../lib/i18n";
import { activeAgents, activeGroups } from "../lib/entityLifecycle";
import { syncElementAnimations } from "../lib/visibleAnimation";
import { createContext, useContext, useEffect, useId, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from "react";
import { Clock3, Ellipsis, FolderOpen, Pencil, Pin, PinOff, Plus, RefreshCw, SlidersHorizontal, UserPlus, WifiOff } from "lucide-react";
import { temporaryWorkspaceId } from "../lib/todos";
import type { Bootstrap, Project } from "../protocol";
import type { SpaceSummary } from "../protocol/SpaceSummary";
import type { TodoShortcut, View } from "../types";
import { SubscriptionQuotaButton } from "./SubscriptionQuotaButton";
import "./conversation-navigation.css";
import "./main-navigation.css";

type NavIcon = "inbox" | "attention" | "tasks" | "folder" | "team" | "agent" | "conversation" | "schedule" | "today" | "upcoming" | "archive";

export type SidebarRowActivity = {
  results?: boolean;
  running?: boolean;
  followup?: boolean;
  draft?: boolean;
  resultsCount?: number;
  runningCount?: number;
  followupCount?: number;
  draftCount?: number;
};

type SidebarContextMenu = {
  id: string;
  expanded: boolean;
  open: (origin: HTMLButtonElement, x: number, y: number) => void;
};

const RailMode = createContext(false);
const railWidth = window.matchMedia("(max-width: 540px)");
function watchRailWidth(notify: () => void) {
  railWidth.addEventListener("change", notify);
  return () => railWidth.removeEventListener("change", notify);
}

function revealCurrent(item: HTMLButtonElement | null) {
  item?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

function navigateSidebar(event: KeyboardEvent<HTMLElement>) {
  if (event.defaultPrevented || event.nativeEvent.isComposing || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
  const target = event.target as HTMLElement;
  if (!target.matches(".side-item, summary")) return;
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
  // Follow destinations in visual order. Tab still reaches each secondary action.
  const rows = [...event.currentTarget.querySelectorAll<HTMLElement>(".side-item, summary")]
    .filter((row) => row.getClientRects().length);
  const index = rows.indexOf(target);
  const next = event.key === "Home" ? rows[0] : event.key === "End" ? rows.at(-1)
    : rows[index + (event.key === "ArrowDown" ? 1 : -1)];
  event.preventDefault();
  next?.focus();
}

function SideLink({
  label, icon, active, count = 0, activity, description, pinned, contextMenu, onClick,
}: {
  label: string;
  icon: NavIcon;
  active: boolean;
  count?: number;
  activity?: SidebarRowActivity;
  description?: string;
  pinned?: boolean;
  contextMenu?: SidebarContextMenu;
  onClick: () => void;
}) {
  const rail = useContext(RailMode);
  const {
    results, running, followup, draft,
    resultsCount = 0, runningCount = 0, followupCount = 0, draftCount = 0,
  } = activity ?? {};
  const numbered = !rail && running && runningCount > 1;
  const resultsDetail = results
    ? (resultsCount > 1 ? t("{0} 项有新结果", resultsCount) : t("有新结果"))
    : undefined;
  const runningDetail = running
    ? (runningCount > 1 ? t("{0} 项执行中", runningCount) : t("执行中"))
    : undefined;
  const followupDetail = followup
    ? (followupCount > 1 ? t("{0} 项定时跟进", followupCount) : t("等待定时跟进"))
    : undefined;
  const draftDetail = draft
    ? (draftCount > 1 ? t("{0} 项有草稿", draftCount) : t("有未发送的草稿"))
    : undefined;
  const detail = [pinned && t("已置顶"), resultsDetail, runningDetail, followupDetail, draftDetail, description]
    .filter(Boolean).join(" · ");
  return (
    <button
      ref={active ? revealCurrent : undefined}
      className={active ? "side-item active" : "side-item"}
      type="button"
      aria-label={count > 0 ? `${label} · ${count}` : label}
      aria-description={detail || undefined}
      aria-current={active ? "page" : undefined}
      aria-haspopup={contextMenu ? "menu" : undefined}
      aria-controls={contextMenu?.id}
      aria-expanded={contextMenu?.expanded}
      aria-keyshortcuts={contextMenu ? "Shift+F10 ContextMenu" : undefined}
      data-tooltip={label}
      data-tooltip-side={rail ? "right" : undefined}
      data-tooltip-overflow={!rail && !description ? "" : undefined}
      data-tooltip-detail={rail ? detail : description}
      onClick={onClick}
      onContextMenu={contextMenu && ((event) => {
        event.preventDefault();
        contextMenu.open(event.currentTarget, event.clientX, event.clientY);
      })}
      onKeyDown={contextMenu && ((event) => {
        if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
        event.preventDefault();
        const { left, bottom } = event.currentTarget.getBoundingClientRect();
        contextMenu.open(event.currentTarget, left, bottom + 4);
      })}
    >
      <span className="side-icon" data-icon={icon} aria-hidden="true" />
      <span className="side-label" data-tooltip-text="">{label}</span>
      {pinned ? <Pin className="side-pin" size={11} aria-hidden="true" /> : null}
      {count > 0 ? <span className="side-count" aria-hidden="true">{count}</span> : null}
      {results || running || followup || draft ? (
        <span className="side-signals" aria-hidden="true">
          {results ? <span className="side-signal-dot" data-sidebar-signal="results" /> : null}
          {running ? (
            <span className="side-signal-running" data-numbered={numbered || undefined}>
              <span ref={syncElementAnimations} className="running-spinner" data-sidebar-signal="running" />
              {numbered ? (
                <span className="side-signal-count">{runningCount > 99 ? "99+" : runningCount}</span>
              ) : null}
            </span>
          ) : followup ? (
            <Clock3 className="side-signal-followup" size={12} strokeWidth={1.9} data-sidebar-signal="followup" />
          ) : draft ? (
            <Pencil className="side-signal-draft" size={11.5} strokeWidth={1.9} data-sidebar-signal="draft" />
          ) : null}
        </span>
      ) : null}
    </button>
  );
}

type SidebarAction = {
  label: string;
  icon: ReactNode;
  disabled?: boolean;
  onSelect: (trigger: HTMLButtonElement) => void;
};

function SideActions({ label, actions, children }: {
  label: string;
  actions: SidebarAction[];
  children?: (menu: SidebarContextMenu) => ReactNode;
}) {
  const menuId = useId();
  const menu = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [isOpen, setIsOpen] = useState(false);

  function openMenu(origin: HTMLButtonElement, left: number, top: number) {
    const popup = menu.current;
    if (!popup) return;
    trigger.current = origin;
    if (!popup.matches(":popover-open")) popup.showPopover();
    const { width, height } = popup.getBoundingClientRect();
    const gap = 6;
    popup.style.left = Math.max(gap, Math.min(left, innerWidth - width - gap)) + "px";
    popup.style.top = Math.max(gap, Math.min(top, innerHeight - height - gap)) + "px";
    popup.querySelector<HTMLButtonElement>("button:enabled")?.focus({ preventScroll: true });
  }

  function openAtButton(button: HTMLButtonElement) {
    const { right, top, bottom } = button.getBoundingClientRect();
    openMenu(button, right - 22, bottom + 4);
    const popup = menu.current;
    if (popup && bottom + popup.offsetHeight + 10 > innerHeight && top > popup.offsetHeight + 10) {
      popup.style.top = (top - popup.offsetHeight - 4) + "px";
    }
  }

  function closeMenu() {
    menu.current?.hidePopover();
    trigger.current?.focus({ preventScroll: true });
  }

  function handleMenuKeys(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeMenu();
    } else if (event.key === "Tab") {
      closeMenu();
    } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:enabled"));
      const current = items.findIndex((item) => item === document.activeElement);
      const offset = event.key === "ArrowDown" ? 1 : -1;
      const next = event.key === "Home" ? items[0] : event.key === "End" ? items.at(-1)
        : items[(current + offset + items.length) % items.length];
      next?.focus();
    }
  }

  return (
    <div className={children ? "side-entry" : "space-sidebar-actions"}>
      {children ? children({ id: menuId, expanded: isOpen, open: openMenu }) : (
        <button
          type="button"
          className="side-manage side-icon-button"
          popoverTarget={menuId}
          aria-label={label}
          aria-haspopup="menu"
          aria-controls={menuId}
          aria-expanded={isOpen}
          data-tooltip={label}
          data-tooltip-detail={actions.map((action) => action.label).join(" · ")}
          onKeyDown={(event) => {
            if (event.key !== "ArrowDown") return;
            event.preventDefault();
            openAtButton(event.currentTarget);
          }}
          onClick={(event) => {
            event.preventDefault();
            if (menu.current?.matches(":popover-open")) closeMenu();
            else openAtButton(event.currentTarget);
          }}
        >
          <Ellipsis size={16} aria-hidden="true" />
        </button>
      )}
      <div
        ref={menu}
        id={menuId}
        className="side-context-menu"
        popover="auto"
        role="menu"
        aria-label={label}
        onToggle={(event) => setIsOpen(event.newState === "open")}
        onKeyDown={handleMenuKeys}
      >
        {actions.map((action) => (
          <button key={action.label} type="button" role="menuitem" tabIndex={-1} disabled={action.disabled} onClick={() => {
            const origin = trigger.current;
            closeMenu();
            if (origin) action.onSelect(origin);
          }}>
            {action.icon}
            {action.label}
          </button>
        ))}
      </div>
    </div>
  );
}

function SidebarEntry({
  name, icon, active, pinned, activity, workspacePath, onSelect, onPin,
}: {
  name: string;
  icon: "folder" | "team" | "agent";
  active: boolean;
  pinned: boolean;
  activity?: SidebarRowActivity;
  workspacePath?: string;
  onSelect: () => void;
  onPin: () => void;
}) {
  const actions: SidebarAction[] = [{
    label: pinned ? t("取消置顶") : t("置顶"),
    icon: pinned ? <PinOff /> : <Pin />,
    onSelect: onPin,
  }];
  if (workspacePath && window.agenta?.openPath) {
    actions.push({ label: t("在 Finder 中打开"), icon: <FolderOpen />, onSelect: () => void window.agenta?.openPath?.(workspacePath) });
  }
  return (
    <SideActions label={name + t("的更多操作")} actions={actions}>
      {(contextMenu) => (
        <SideLink label={name} icon={icon} active={active} pinned={pinned} activity={activity}
          description={workspacePath} contextMenu={contextMenu} onClick={onSelect} />
      )}
    </SideActions>
  );
}

export function Sidebar({
  bootstrap, view, scope, pins, showSidebarGroups, showSidebarAgents, inboxCount, needsMeCount, todayCount,
  connected, projects, projectLabels, onNewProject, spaces, spaceProjects, activeSpaceId, activeSpaceProjectId, managingSpaceId,
  spaceListStatus, onManageSpace, onSpaceProject, onNewSpace, onJoinSpace, onRefreshSpaces,
  getActivity, settingsMenu, onView, onShortcut, onPin, onManage, onOpenSettings,
}: {
  bootstrap: Bootstrap;
  view: View;
  scope: TodoShortcut | null;
  pins: TodoShortcut[];
  showSidebarGroups: boolean;
  showSidebarAgents: boolean;
  inboxCount: number;
  needsMeCount: number;
  todayCount: number;
  connected: boolean;
  projects?: Project[];
  projectLabels: ReadonlyMap<string, string>;
  onNewProject: (trigger: HTMLButtonElement) => void;
  spaces: SpaceSummary[];
  spaceProjects: Record<string, readonly { id?: string; name: string }[] | null | undefined>;
  activeSpaceId?: string;
  activeSpaceProjectId?: string;
  managingSpaceId?: string;
  spaceListStatus: "loading" | "ready" | "error";
  onManageSpace: (id: string) => void;
  onSpaceProject: (id: string, projectId?: string) => void;
  onNewSpace: (trigger: HTMLButtonElement) => void;
  onJoinSpace: (trigger: HTMLButtonElement) => void;
  onRefreshSpaces: () => void;
  getActivity: (target: TodoShortcut | "all" | "sessions") => SidebarRowActivity | undefined;
  settingsMenu?: ReactNode;
  onView: (view: View) => void;
  onShortcut: (shortcut: TodoShortcut) => void;
  onPin: (shortcut: TodoShortcut) => void;
  onManage: (kind: TodoShortcut["kind"]) => void;
  onOpenSettings: () => void;
}) {
  const [collapsedSpaces, setCollapsedSpaces] = useState<ReadonlySet<string>>(() => new Set());
  const compact = useSyncExternalStore(watchRailWidth, () => railWidth.matches);
  const rail = compact && view !== "spaces" && view !== "inbox" && view !== "settings";
  const spacesNavId = useId();
  useEffect(() => {
    if (!activeSpaceId || activeSpaceId === managingSpaceId) return;
    setCollapsedSpaces((current) => {
      if (!current.has(activeSpaceId)) return current;
      const next = new Set(current);
      next.delete(activeSpaceId);
      return next;
    });
  }, [activeSpaceId, activeSpaceProjectId, managingSpaceId]);

  function toggleSpace(id: string) {
    setCollapsedSpaces((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function spaceRetry(label: string) {
    return (
      <button type="button" className="side-manage" disabled={spaceListStatus === "loading"}
        aria-label={label} data-tooltip={rail ? label : undefined} onClick={onRefreshSpaces}>
        {rail ? <RefreshCw size={14} aria-hidden="true" /> : label}
      </button>
    );
  }

  const spaceNotice = !connected ? t("连接恢复后可用")
    : spaceListStatus === "loading" ? t("正在加载…")
    : spaceListStatus === "error" ? spaceRetry(t("加载失败，重试"))
    : !spaces.length ? t("还没有协作空间") : null;
  const sections = ([
    { kind: "workspace", label: t("工作区"), icon: "folder", entries: bootstrap.workspaces },
    { kind: "group", label: t("小组"), icon: "team", entries: activeGroups(bootstrap.groups) },
    { kind: "agent", label: "Agent", icon: "agent", entries: activeAgents(bootstrap.agents) },
  ] as const).filter(({ kind }) => kind === "workspace" ? !projects : kind === "group" ? showSidebarGroups : showSidebarAgents);
  const showMachines = bootstrap.machines.some((machine) => !machine.isLocal);
  const archivedProjects = projects?.filter((project) => project.archived) ?? [];
  const selectedArchivedId = view === "all" && scope?.kind === "project" &&
    archivedProjects.some((project) => project.id === scope.id) ? scope.id : undefined;

  const navigation = settingsMenu ?? (
    <nav className="side-nav main-navigation" aria-label={t("主导航")} onKeyDown={navigateSidebar}>
      <div className="side-links side-primary">
        <SideLink label={t("对话")} icon="conversation" active={view === "sessions"}
          activity={getActivity("sessions")} onClick={() => onView("sessions")} />
        <SideLink label={t("收件箱")} icon="inbox" active={view === "inbox"} count={inboxCount}
          onClick={() => onView("inbox")} />
        <SideLink label={t("需要我")} icon="attention" active={view === "needs_me"} count={needsMeCount}
          onClick={() => onView("needs_me")} />
        <SideLink label={t("今日")} icon="today" active={view === "today"} count={todayCount}
          onClick={() => onView("today")} />
        <SideLink label={t("接下来")} icon="upcoming" active={view === "upcoming"}
          onClick={() => onView("upcoming")} />
        <SideLink label={t("全部 Todo")} icon="tasks" active={view === "all" && !scope}
          onClick={() => onView("all")} />
        <SideLink label={t("已归档 Todo")} icon="archive" active={view === "archive"}
          onClick={() => onView("archive")} />
      </div>
      <div className="side-scopes">
        {projects ? (
          <section className="side-collection" aria-label={t("个人空间")}>
            <header className="side-section">
              <span>{t("个人空间")}</span>
              <button type="button" className="side-manage side-icon-button" aria-label={t("新建个人项目")}
                data-tooltip={t("新建个人项目")} disabled={!connected}
                onClick={(event) => onNewProject(event.currentTarget)}><span className="ui-icon" data-icon="plus" aria-hidden="true" /></button>
            </header>
            <div className="side-links">
              {[...projects].filter((project) => !project.archived).sort((a, b) =>
                Number(b.isDefault) - Number(a.isDefault) ||
                Number(pins.some((pin) => pin.kind === "project" && pin.id === b.id)) -
                Number(pins.some((pin) => pin.kind === "project" && pin.id === a.id)),
              ).map((project) => (
                <SidebarEntry key={project.id} name={projectLabels.get(project.id) ?? project.name} icon="folder"
                  active={view === "all" && scope?.kind === "project" && scope.id === project.id}
                  pinned={pins.some((pin) => pin.kind === "project" && pin.id === project.id)}
                  activity={getActivity({ kind: "project", id: project.id })}
                  workspacePath={bootstrap.workspaces.find((entry) => entry.id === project.workspaceId)?.path}
                  onSelect={() => onShortcut({ kind: "project", id: project.id })}
                  onPin={() => onPin({ kind: "project", id: project.id })} />
              ))}
              {archivedProjects.length ? (
                <details className="side-archived-projects"
                  open={selectedArchivedId ? true : undefined}>
                  <summary data-tooltip={t("已归档项目")} aria-label={t("已归档项目")}>
                    <span className="side-label">{t("已归档项目")}</span>
                  </summary>
                  {archivedProjects.map((project) => (
                    <SideLink key={project.id} label={projectLabels.get(project.id) ?? project.name} icon="archive"
                      active={view === "all" && scope?.kind === "project" && scope.id === project.id}
                      onClick={() => onShortcut({ kind: "project", id: project.id })} />
                  ))}
                </details>
              ) : null}
            </div>
          </section>
        ) : null}
        {sections.map(({ kind, label, icon, entries }) => {
          const fixed = new Set(pins.filter((pin) => pin.kind === kind).map((pin) => pin.id));
          const ordered = [...entries].sort((a, b) => Number(fixed.has(b.id)) - Number(fixed.has(a.id)));
          return (
            <section key={kind} className="side-collection" aria-label={label}>
              <header className="side-section">
                <span>{label}</span>
                <button type="button" className="side-manage side-icon-button" aria-label={t("管理{0}", label)}
                  data-tooltip={t("管理{0}", label)} onClick={() => onManage(kind)}>
                  <SlidersHorizontal size={14} aria-hidden="true" />
                </button>
              </header>
              <div className="side-links">
                {kind === "workspace" ? (
                  <SideLink label={t("临时工作区")} icon={icon}
                    active={view === "all" && scope?.kind === kind && scope.id === temporaryWorkspaceId}
                    activity={getActivity({ kind, id: temporaryWorkspaceId })}
                    onClick={() => onShortcut({ kind, id: temporaryWorkspaceId })} />
                ) : null}
                {ordered.map((entry) => (
                  <SidebarEntry key={entry.id} name={entry.name} icon={icon}
                    active={view === "all" && scope?.kind === kind && scope.id === entry.id}
                    pinned={fixed.has(entry.id)}
                    activity={getActivity({ kind, id: entry.id })}
                    workspacePath={"path" in entry ? entry.path : undefined}
                    onSelect={() => onShortcut({ kind, id: entry.id })}
                    onPin={() => onPin({ kind, id: entry.id })} />
                ))}
              </div>
            </section>
          );
        })}
        <section className="side-collection" aria-label={t("协作空间")} aria-busy={connected && spaceListStatus === "loading"}>
          <header className="side-section">
            <span>{t("协作空间")}</span>
            {connected ? <SideActions label={t("协作空间") + t("的更多操作")} actions={[
              { label: t("新建空间"), icon: <Plus />, onSelect: onNewSpace },
              { label: t("加入空间"), icon: <UserPlus />, onSelect: onJoinSpace },
              { label: t("刷新空间列表"), icon: <RefreshCw />, disabled: spaceListStatus === "loading", onSelect: onRefreshSpaces },
            ]} /> : null}
          </header>
          <div className="side-links">
            {spaces.map((space) => {
              const expanded = !collapsedSpaces.has(space.id);
              const projectListId = `${spacesNavId}-${space.id}`;
              const entries = spaceProjects[space.id];
              const current = activeSpaceId === space.id && managingSpaceId !== space.id;
              const currentProject = current && entries?.find((project) => project.id === activeSpaceProjectId);
              return (
                <div className="side-space" key={space.id}>
                  <div className="side-space-heading">
                    <button type="button" className="side-item side-space-toggle" aria-label={space.name}
                      data-tooltip={space.name} data-tooltip-overflow={rail ? undefined : ""} data-tooltip-side={rail ? "right" : undefined}
                      data-current={current && (!expanded || !currentProject) ? true : undefined}
                      aria-description={!expanded && currentProject ? currentProject.name : undefined}
                      aria-expanded={expanded} aria-controls={projectListId} onClick={() => toggleSpace(space.id)}>
                      <span className="side-space-chevron" aria-hidden="true" />
                      <span className="side-label" data-tooltip-text="">{space.name}</span>
                    </button>
                    <button type="button" className="side-manage side-space-manage"
                      aria-label={`${space.name} · ${t("成员与设置")}`} data-tooltip={t("成员与设置")}
                      aria-current={managingSpaceId === space.id ? "page" : undefined} onClick={() => onManageSpace(space.id)}>
                      <span className="side-icon" data-icon="settings" aria-hidden="true" />
                    </button>
                  </div>
                  <div id={projectListId} className="side-space-projects" hidden={!expanded}>
                    {entries?.map((project) => (
                      <SideLink key={project.id ?? "default"} label={project.name} icon="folder"
                        active={currentProject === project}
                        onClick={() => onSpaceProject(space.id, project.id)} />
                    ))}
                    {connected && entries === undefined ? (
                      <div className="space-sidebar-status" role="status">{t("正在加载…")}</div>
                    ) : null}
                    {connected && entries === null ? spaceRetry(t("重试加载项目")) : null}
                  </div>
                </div>
              );
            })}
            {spaceNotice ? <div className="space-sidebar-status" role="status">{spaceNotice}</div> : null}
          </div>
        </section>
      </div>
    </nav>
  );

  return (
    <aside className="sidebar">
      <RailMode value={rail}>{navigation}</RailMode>
      {!settingsMenu || !connected || showMachines ? (
        <div className="side-foot">
          {!settingsMenu ? (
            <button className="side-settings" aria-label={t("设置")} data-tooltip={rail ? t("设置") : undefined} onClick={() => onOpenSettings()}>
              <span className="side-icon" data-icon="settings" aria-hidden="true" />
              <span className="side-label">{t("设置")}</span>
            </button>
          ) : null}
          {!connected ? (
            <div className="side-offline" role="status" data-tooltip={t("Agenta 后台服务未连接")} aria-label={t("Agenta 后台服务未连接")}>
              <WifiOff size={14} aria-hidden="true" />
              <span className="side-label">{t("未连接")}</span>
            </div>
          ) : showMachines ? (
            <div className="side-machines">
              {bootstrap.machines.map((machine) => {
                const online = machine.isLocal || machine.status === "online";
                const status = online ? t("在线") : t("离线");
                const description = machine.name + " · " + status;
                const label = online ? machine.name : description;
                return (
                  <div className="machine-row" key={machine.id} data-tooltip={description}>
                    <span className={online ? "dot" : "dot offline"} aria-hidden="true" />
                    <span className="side-label">{label}</span>
                  </div>
                );
              })}
            </div>
          ) : null}
          {!settingsMenu ? <SubscriptionQuotaButton /> : null}
        </div>
      ) : null}
    </aside>
  );
}
