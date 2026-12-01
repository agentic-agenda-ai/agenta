import type { ReactNode } from "react";
import type { Bootstrap } from "../protocol";
import type { TodoShortcut, View } from "../types";

type NavIcon = "inbox" | "attention" | "tasks" | "folder" | "team";

function SideLink({
  label, icon, active, count, onClick,
}: {
  label: string;
  icon: NavIcon;
  active: boolean;
  count?: number;
  onClick: () => void;
}) {
  return (
    <button
      className={active ? "side-item active" : "side-item"}
      aria-current={active ? "page" : undefined}
      title={label}
      onClick={onClick}
    >
      <span className="side-icon" data-icon={icon} aria-hidden="true" />
      <span className="side-label">{label}</span>
      {count ? <span className="side-count">{count}</span> : null}
    </button>
  );
}

export function Sidebar({
  bootstrap, view, scope, pins, inboxCount, needsMeCount, connected,
  settingsMenu, onView, onShortcut, onPin, onManage, onOpenSettings,
}: {
  bootstrap: Bootstrap;
  view: View;
  scope: TodoShortcut | null;
  pins: TodoShortcut[];
  inboxCount: number;
  needsMeCount: number;
  connected: boolean;
  settingsMenu?: ReactNode;
  onView: (view: View) => void;
  onShortcut: (shortcut: TodoShortcut) => void;
  onPin: (shortcut: TodoShortcut) => void;
  onManage: (kind: TodoShortcut["kind"]) => void;
  onOpenSettings: () => void;
}) {
  const sections = [
    { kind: "workspace", label: "工作区", icon: "folder", entries: bootstrap.workspaces },
    { kind: "group", label: "小组", icon: "team", entries: bootstrap.groups },
  ] as const;

  return (
    <aside className="sidebar">
      {settingsMenu ?? <nav className="side-nav" aria-label="主导航">
        <div className="side-links">
          <SideLink label="收件箱" icon="inbox" active={view === "inbox"} count={inboxCount}
            onClick={() => onView("inbox")} />
          <SideLink label="需要我" icon="attention" active={view === "needs_me"} count={needsMeCount}
            onClick={() => onView("needs_me")} />
          <SideLink label="全部 Todo" icon="tasks" active={view === "all" && !scope}
            onClick={() => onView("all")} />
        </div>
        {sections.map(({ kind, label, icon, entries }) => {
          const fixed = new Set(pins.filter((pin) => pin.kind === kind).map((pin) => pin.id));
          const ordered = [...entries].sort((a, b) => Number(fixed.has(b.id)) - Number(fixed.has(a.id)));
          return (
            <section className="side-collection" key={kind} aria-label={label}>
              <header className="side-section">
                <span>{label}</span>
                <button className="side-manage" aria-label={"管理" + label} onClick={() => onManage(kind)}>
                  管理
                </button>
              </header>
              <div className="side-links">
                {ordered.map((entry) => {
                  const pinned = fixed.has(entry.id);
                  const pinLabel = pinned ? "取消置顶 " + entry.name : "置顶 " + entry.name;
                  return (
                    <div className="side-entry" key={entry.id}>
                      <SideLink
                        label={entry.name}
                        icon={icon}
                        active={view === "all" && scope?.kind === kind && scope.id === entry.id}
                        onClick={() => onShortcut({ kind, id: entry.id })}
                      />
                      <button
                        className="side-pin"
                        aria-label={pinLabel}
                        aria-pressed={pinned}
                        title={pinLabel}
                        onClick={() => onPin({ kind, id: entry.id })}
                      >
                        {pinned ? "★" : "☆"}
                      </button>
                    </div>
                  );
                })}
              </div>
            </section>
          );
        })}
      </nav>}
      <div className="side-foot">
        <div className="side-machines">
          {bootstrap.machines.map((machine) => {
            const online = machine.isLocal ? connected : machine.status === "online";
            const status = `${machine.name} · ${online ? "在线" : "离线"}`;
            return (
              <div className="machine-row" key={machine.id} title={status}>
                <span className={online ? "dot" : "dot offline"} aria-hidden="true" />
                <span className="side-label">{online ? machine.name : status}</span>
              </div>
            );
          })}
        </div>
        {!settingsMenu ? (
          <button className="side-settings" onClick={() => onOpenSettings()}>
            <span className="side-icon" data-icon="settings" aria-hidden="true" />
            设置
          </button>
        ) : null}
      </div>
    </aside>
  );
}
