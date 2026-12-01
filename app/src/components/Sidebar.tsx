import type { Bootstrap } from "../protocol";
import type { View } from "../types";
import { viewKey } from "../types";

export function Sidebar({
  bootstrap,
  view,
  onView,
}: {
  bootstrap: Bootstrap;
  view: View;
  onView: (view: View) => void;
}) {
  const activeKey = viewKey(view);
  const unreadInbox = bootstrap.inbox.filter((item) => item.status === "unread").length;
  const needsMe = bootstrap.todos.filter(
    (todo) => todo.status === "needs_me" || todo.status === "blocked",
  ).length;
  const today = bootstrap.todos.filter((todo) => {
    if (todo.status === "done" || todo.status === "archived") return false;
    if (!todo.dueAt) return todo.status === "in_progress";
    const date = new Date(todo.dueAt);
    const now = new Date();
    return (
      date.getFullYear() === now.getFullYear() &&
      date.getMonth() === now.getMonth() &&
      date.getDate() === now.getDate()
    );
  }).length;
  const all = bootstrap.todos.filter(
    (todo) => todo.status !== "done" && todo.status !== "archived",
  ).length;
  const sessions = bootstrap.sessions.filter(
    (session) => session.status !== "archived",
  ).length;
  const domains = Array.from(
    new Set(bootstrap.todos.flatMap((todo) => todo.tags).filter(Boolean)),
  ).slice(0, 6);

  return (
    <aside className="sidebar">
      <button
        className={`side-item${activeKey === "inbox" ? " active" : ""}`}
        onClick={() => onView({ kind: "inbox" })}
      >
        <span className="side-icon">📥</span>
        收件箱
        {unreadInbox > 0 ? <span className="side-count">{unreadInbox}</span> : null}
      </button>
      <button
        className={`side-item${activeKey === "needs_me" ? " active" : ""}`}
        onClick={() => onView({ kind: "needs_me" })}
      >
        <span className="side-icon">🙋</span>
        需要我
        {needsMe > 0 ? <span className="side-badge">{needsMe}</span> : null}
      </button>
      <button
        className={`side-item${activeKey === "today" ? " active" : ""}`}
        onClick={() => onView({ kind: "today" })}
      >
        <span className="side-icon">☀️</span>
        今天
        {today > 0 ? <span className="side-count">{today}</span> : null}
      </button>
      <button
        className={`side-item${activeKey === "all" ? " active" : ""}`}
        onClick={() => onView({ kind: "all" })}
      >
        <span className="side-icon">☰</span>
        全部 Todo
        <span className="side-count">{all}</span>
      </button>
      <button
        className={`side-item${activeKey === "sessions" ? " active" : ""}`}
        onClick={() => onView({ kind: "sessions" })}
      >
        <span className="side-icon">💬</span>
        未归档会话
        <span className="side-count">{sessions}</span>
      </button>

      {domains.length > 0 ? (
        <>
          <div className="side-section">标签</div>
          {domains.map((domain) => (
            <button
              key={domain}
              className={`side-item${activeKey === `domain:${domain}` ? " active" : ""}`}
              onClick={() => onView({ kind: "domain", value: domain })}
            >
              <span className="side-icon">🧩</span>
              {domain}
              <span className="side-count">
                {bootstrap.todos.filter((todo) => todo.tags.includes(domain)).length}
              </span>
            </button>
          ))}
        </>
      ) : null}

      {bootstrap.workspaces.length > 0 ? (
        <>
          <div className="side-section">仓库</div>
          {bootstrap.workspaces.map((workspace) => (
            <button
              key={workspace.id}
              className={`side-item${activeKey === `workspace:${workspace.id}` ? " active" : ""}`}
              onClick={() => onView({ kind: "workspace", value: workspace.id })}
              title={workspace.path}
            >
              <span className="side-icon">⌥</span>
              {workspace.name}
              <span className="side-count">
                {bootstrap.todos.filter((todo) => todo.workspaceIds.includes(workspace.id)).length}
              </span>
            </button>
          ))}
        </>
      ) : null}

      <div className="side-section">小组</div>
      {bootstrap.groups.map((group) => (
        <button
          key={group.id}
          className={`side-item${activeKey === `group:${group.id}` ? " active" : ""}`}
          onClick={() => onView({ kind: "group", value: group.id })}
        >
          <span className="side-icon">{group.emoji}</span>
          {group.name}
        </button>
      ))}
      <button
        className={`side-item${activeKey === "agents" ? " active" : ""}`}
        onClick={() => onView({ kind: "agents" })}
      >
        <span className="side-icon">🤖</span>
        Agent
        <span className="side-count">{bootstrap.agents.length}</span>
      </button>
      <button
        className={`side-item${activeKey === "groups" ? " active" : ""}`}
        onClick={() => onView({ kind: "groups" })}
      >
        <span className="side-icon">👥</span>
        小组与路由
      </button>
      <button
        className={`side-item${activeKey === "settings" ? " active" : ""}`}
        onClick={() => onView({ kind: "settings" })}
      >
        <span className="side-icon">⚙️</span>
        设置
      </button>

      <div className="side-foot">
        {bootstrap.machines.map((machine) => (
          <div className="machine-row" key={machine.id}>
            <span className={`dot${machine.status === "online" ? "" : " offline"}`} />
            {machine.name}
            <span className="machine-detail">
              {machine.isLocal ? "本机" : machine.status}
            </span>
          </div>
        ))}
      </div>
    </aside>
  );
}
