import { t } from "../lib/i18n";
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { temporaryWorkspaceId } from "../lib/todos";
import type { Bootstrap, Project } from "../protocol";
import type { SpaceSummary } from "../protocol/SpaceSummary";
import type { TodoShortcut, View } from "../types";
import { SubscriptionQuotaButton } from "./SubscriptionQuotaButton";
import "./conversation-navigation.css";

type NavIcon = "inbox" | "attention" | "tasks" | "folder" | "team" | "agent" | "conversation" | "schedule" | "today" | "upcoming" | "archive";

export type SidebarRowActivity = { results?: boolean; running?: boolean };

function SideLink({
  label, icon, active, count = 0, activity, description, contextMenu, onClick,
}: {
  label: string;
  icon: NavIcon;
  active: boolean;
  count?: number;
  activity?: SidebarRowActivity;
  description?: string;
  contextMenu?: { id: string; expanded: boolean; open: (origin: HTMLButtonElement, x: number, y: number) => void };
  onClick: () => void;
}) {
  const { results, running } = activity ?? {};
  const activityDescription = [results && t("有新结果"), running && t("执行中")].filter(Boolean).join(", ");
  return (
    <button
      className={active ? "side-item active" : "side-item"}
      type="button"
      aria-label={count > 0 ? `${label} · ${count}` : label}
      aria-description={activityDescription || undefined}
      aria-current={active ? "page" : undefined}
      aria-haspopup={contextMenu ? "menu" : undefined}
      aria-controls={contextMenu?.id}
      aria-expanded={contextMenu?.expanded}
      aria-keyshortcuts={contextMenu ? "Shift+F10 ContextMenu" : undefined}
      title={description ? `${label} · ${description}` : label}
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
      <span className="side-label">{label}</span>
      {count > 0 ? <span className="side-count" aria-hidden="true">{count}</span> : null}
      {results || running ? (
        <span className="side-signals" aria-hidden="true">
          {results ? <span data-sidebar-signal="results" /> : null}
          {running ? <span className="running-spinner" data-sidebar-signal="running" /> : null}
        </span>
      ) : null}
    </button>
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
    popup.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true });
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
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const items = Array.from(event.currentTarget.querySelectorAll("button"));
      const current = items.findIndex((item) => item === document.activeElement);
      const offset = event.key === "ArrowDown" ? 1 : -1;
      items[(current + offset + items.length) % items.length]?.focus();
    }
  }

  const label = name + t("的更多操作");
  return (
    <div className="side-entry">
      <SideLink label={name} icon={icon} active={active} activity={activity}
        description={workspacePath} contextMenu={{ id: menuId, expanded: isOpen, open: openMenu }} onClick={onSelect} />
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
        <button type="button" role="menuitem" tabIndex={-1} onClick={() => {
          closeMenu();
          onPin();
        }}>
          {pinned ? t("取消置顶") : t("置顶")}
        </button>
        {workspacePath && window.agenta?.openPath ? (
          <button type="button" role="menuitem" tabIndex={-1} onClick={() => {
            closeMenu();
            void window.agenta?.openPath?.(workspacePath);
          }}>
            {t("在 Finder 中打开")}
          </button>
        ) : null}
      </div>
    </div>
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

  const sections = ([
    { kind: "workspace", label: t("工作区"), icon: "folder", entries: bootstrap.workspaces },
    { kind: "group", label: t("小组"), icon: "team", entries: bootstrap.groups },
    { kind: "agent", label: "Agent", icon: "agent", entries: bootstrap.agents },
  ] as const).filter(({ kind }) => kind === "workspace" ? !projects : kind === "group" ? showSidebarGroups : showSidebarAgents);
  const showMachines = !connected || bootstrap.machines.some((machine) => !machine.isLocal);
  const archivedProjects = projects?.filter((project) => project.archived) ?? [];
  const selectedArchivedId = view === "all" && scope?.kind === "project" &&
    archivedProjects.some((project) => project.id === scope.id) ? scope.id : undefined;

  return (
    <aside className="sidebar">
      {settingsMenu ?? <nav className="side-nav" aria-label={t("主导航")}>
        <div className="side-links">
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
            activity={getActivity("all")} onClick={() => onView("all")} />
          <SideLink label={t("已归档 Todo")} icon="archive" active={view === "archive"}
            onClick={() => onView("archive")} />
        </div>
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
                    <summary>{t("已归档项目")}</summary>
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
        {sections.map((section) => {
          const { kind, label, icon, entries } = section;
          const fixed = new Set(pins.filter((pin) => pin.kind === kind).map((pin) => pin.id));
          const ordered = [...entries].sort((a, b) => Number(fixed.has(b.id)) - Number(fixed.has(a.id)));
          return (
            <section key={kind} className="side-collection" aria-label={label}>
              <header className="side-section">
                <span>{label}</span>
                <button className="side-manage" aria-label={t("管理{0}", label)} onClick={() => onManage(kind)}>
                  {t("管理")}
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
        <section className="side-collection" aria-label={t("协作空间")}>
          <header className="side-section">
            <span>{t("协作空间")}</span>
            <div className="space-sidebar-actions">
              <button type="button" className="side-manage side-icon-button" aria-label={t("刷新空间列表")}
                data-tooltip={t("刷新空间列表")} disabled={!connected || spaceListStatus === "loading"}
                onClick={onRefreshSpaces}><span className="ui-icon" data-icon="refresh" aria-hidden="true" /></button>
              <button type="button" className="side-manage side-icon-button" aria-label={t("加入空间")}
                data-tooltip={t("加入空间")} disabled={!connected}
                onClick={(event) => onJoinSpace(event.currentTarget)}><span className="ui-icon" data-icon="join" aria-hidden="true" /></button>
              <button type="button" className="side-manage side-icon-button" aria-label={t("新建空间")}
                data-tooltip={t("新建空间")} disabled={!connected}
                onClick={(event) => onNewSpace(event.currentTarget)}><span className="ui-icon" data-icon="plus" aria-hidden="true" /></button>
            </div>
          </header>
          <div className="side-links">
            {spaces.map((space) => {
              const expanded = !collapsedSpaces.has(space.id);
              const projectListId = `${spacesNavId}-${space.id}`;
              const entries = spaceProjects[space.id];
              return (
                <div className="side-space" key={space.id}>
                  <div className="side-space-heading">
                    <button type="button" className="side-item side-space-toggle" title={space.name} aria-label={space.name}
                      aria-expanded={expanded} aria-controls={projectListId} onClick={() => toggleSpace(space.id)}>
                      <span className="side-space-chevron" aria-hidden="true" />
                      <span className="side-label">{space.name}</span>
                    </button>
                    <button type="button" className="side-manage side-space-manage"
                      aria-label={`${space.name} · ${t("成员与设置")}`} data-tooltip={t("成员与设置")}
                      aria-current={managingSpaceId === space.id ? "page" : undefined} onClick={() => onManageSpace(space.id)}>
                      <span className="side-icon" data-icon="settings" aria-hidden="true" />
                      <span className="side-space-manage-label">{t("成员与设置")}</span>
                    </button>
                  </div>
                  <div id={projectListId} className="side-space-projects" hidden={!expanded}>
                    {entries?.map((project) => (
                      <SideLink key={project.id ?? "default"} label={project.name} icon="folder"
                        active={managingSpaceId !== space.id && activeSpaceId === space.id && activeSpaceProjectId === project.id}
                        onClick={() => onSpaceProject(space.id, project.id)} />
                    ))}
                    {connected && entries === undefined ? (
                      <div className="space-sidebar-status" role="status">{t("正在加载…")}</div>
                    ) : null}
                    {connected && entries === null ? (
                      <button type="button" className="side-manage" disabled={spaceListStatus === "loading"}
                        onClick={onRefreshSpaces}>{t("重试加载项目")}</button>
                    ) : null}
                  </div>
                </div>
              );
            })}
            {!connected || spaceListStatus !== "ready" ? (
              <div className="space-sidebar-status" role="status">
                {!connected ? t("连接恢复后可用") : spaceListStatus === "loading" ? t("正在加载…") : (
                  <button type="button" className="side-manage" onClick={onRefreshSpaces}>{t("加载失败，重试")}</button>
                )}
              </div>
            ) : null}
          </div>
        </section>
      </nav>}
      {!settingsMenu || showMachines ? (
        <div className="side-foot">
          {!settingsMenu ? (
            <button className="side-settings" onClick={() => onOpenSettings()}>
              <span className="side-icon" data-icon="settings" aria-hidden="true" />
              {t("设置")}
            </button>
          ) : null}
          {showMachines ? (
            <div className="side-machines">
              {bootstrap.machines.map((machine) => {
                const online = machine.isLocal ? connected : machine.status === "online";
                const status = online ? t("在线") : machine.isLocal ? t("未连接") : t("离线");
                const description = machine.name + " · " + status;
                const label = online ? machine.name : machine.isLocal ? status : description;
                return (
                  <div className="machine-row" key={machine.id} title={description}>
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
