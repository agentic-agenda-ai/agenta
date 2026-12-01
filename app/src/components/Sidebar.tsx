import type { Bootstrap } from "../protocol";
import type { TodoFilters, TodoShortcut, View } from "../types";

export function Sidebar({
  bootstrap,
  view,
  filters,
  pins,
  inboxCount,
  needsMeCount,
  allCount,
  onView,
  onShortcut,
}: {
  bootstrap: Bootstrap;
  view: View;
  filters: TodoFilters;
  pins: TodoShortcut[];
  inboxCount: number;
  needsMeCount: number;
  allCount: number;
  onView: (view: View) => void;
  onShortcut: (shortcut: TodoShortcut) => void;
}) {
  const shortcuts = pins.flatMap((pin) => {
    const entry = pin.kind === "workspace"
      ? bootstrap.workspaces.find((workspace) => workspace.id === pin.id)
      : bootstrap.groups.find((group) => group.id === pin.id);
    if (!entry) return [];
    const active = view === "all" && (pin.kind === "workspace"
      ? filters.workspaceId === pin.id && !filters.groupId
      : filters.groupId === pin.id && !filters.workspaceId);
    return [{ ...pin, name: entry.name, active }];
  });
  const allActive = view === "all" && !shortcuts.some((shortcut) => shortcut.active);

  return (
    <aside className="sidebar">
      <nav className="side-nav" aria-label="主导航">
        <button
          className={`side-item${view === "inbox" ? " active" : ""}`}
          aria-current={view === "inbox" ? "page" : undefined}
          onClick={() => onView("inbox")}
        >
          <span className="side-icon" aria-hidden="true">📥</span>
          收件箱
          {inboxCount > 0 ? <span className="side-count">{inboxCount}</span> : null}
        </button>

        <div className="side-section">Todo</div>
        <button
          className={`side-item side-child${view === "needs_me" ? " active" : ""}`}
          aria-current={view === "needs_me" ? "page" : undefined}
          onClick={() => onView("needs_me")}
        >
          <span className="side-icon" aria-hidden="true">🙋</span>
          需要我
          {needsMeCount > 0 ? <span className="side-badge">{needsMeCount}</span> : null}
        </button>
        <button
          className={`side-item side-child${allActive ? " active" : ""}`}
          aria-current={allActive ? "page" : undefined}
          onClick={() => onView("all")}
        >
          <span className="side-icon" aria-hidden="true">☰</span>
          全部 Todo
          <span className="side-count">{allCount}</span>
        </button>

        {shortcuts.length > 0 ? <div className="side-section side-child">常用</div> : null}
        {shortcuts.map((shortcut) => (
          <button
            key={`${shortcut.kind}:${shortcut.id}`}
            className={`side-item side-child${shortcut.active ? " active" : ""}`}
            aria-current={shortcut.active ? "page" : undefined}
            title={`${shortcut.kind === "workspace" ? "工作区" : "小组"} · ${shortcut.name}`}
            onClick={() => onShortcut(shortcut)}
          >
            <span className="side-icon" aria-hidden="true">{shortcut.kind === "workspace" ? "⌥" : "👥"}</span>
            <span className="side-label">{shortcut.name}</span>
          </button>
        ))}
      </nav>

      <div className="side-foot">
        <button
          className={`side-item${view === "settings" ? " active" : ""}`}
          aria-current={view === "settings" ? "page" : undefined}
          onClick={() => onView("settings")}
        >
          <span className="side-icon" aria-hidden="true">⚙️</span>
          设置
        </button>
        {bootstrap.machines.map((machine) => (
          <div className="machine-row" key={machine.id}>
            <span className={`dot${machine.status === "online" ? "" : " offline"}`} />
            <span className="side-label">{machine.name}</span>
            <span className="machine-detail">
              {machine.isLocal ? "本机" : machine.status}
            </span>
          </div>
        ))}
      </div>
    </aside>
  );
}
