import type { Session, Todo } from "../protocol";
import { useApp } from "../state";
import { relativeTime, runtimeLabel, sessionStatusLabel } from "../lib/format";
import { Avatar, EmptyState } from "./ui";

export function SessionsView({
  onOpenTodo,
}: {
  onOpenTodo: (todoId: string, sessionId: string) => void;
}) {
  const { bootstrap, rpc, refresh, toast } = useApp();
  const sessions = (bootstrap?.sessions ?? [])
    .filter((session) => session.status !== "archived")
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  async function promote(session: Session) {
    try {
      const todo = await rpc<Todo>("session.promote", { sessionId: session.id });
      await refresh();
      toast("已升级成 Todo", "success");
      onOpenTodo(todo.id, session.id);
    } catch {
      // handled by rpc
    }
  }

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <h1>未归档会话</h1>
          <p>所有跑过或正在跑的会话。归档后从列表消失，但事件和 worktree 还在。</p>
        </div>
        <div className="spacer" />
        <span className="chip dim">{sessions.length} 个会话</span>
      </div>
      <div className="page-body">
        {sessions.length === 0 ? (
          <EmptyState icon="💬" title="还没有会话">
            从 Todo 详情里点「开始处理」，或按 Alt+Space 说一句「帮我做…」。
          </EmptyState>
        ) : (
          <div className="card" style={{ padding: 0, overflow: "hidden" }}>
            <table className="table">
              <thead>
                <tr>
                  <th style={{ paddingLeft: 16 }}>状态</th>
                  <th>会话 / Todo</th>
                  <th>Agent</th>
                  <th>运行时</th>
                  <th>事件</th>
                  <th>更新</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {sessions.map((session) => {
                  const todo = bootstrap?.todos.find((entry) => entry.id === session.todoId);
                  const agent = bootstrap?.agents.find((entry) => entry.id === session.agentId);
                  return (
                    <tr key={session.id}>
                      <td style={{ paddingLeft: 16 }}>
                        <span
                          className={`chip ${
                            session.status === "running"
                              ? "blue"
                              : session.status === "waiting_approval" || session.status === "waiting_input"
                                ? "orange"
                                : session.status === "completed"
                                  ? "green"
                                  : "dim"
                          }`}
                        >
                          {sessionStatusLabel[session.status]}
                        </span>
                      </td>
                      <td>
                        <div style={{ fontWeight: 600 }}>{session.title || "未命名会话"}</div>
                        <div style={{ color: "#8a8a90", fontSize: 11 }}>{todo?.title ?? "独立会话"}</div>
                      </td>
                      <td>
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                          <Avatar name={agent?.name ?? "?"} color={agent?.color} />
                          {agent?.name ?? "—"}
                        </span>
                      </td>
                      <td>
                        {runtimeLabel[session.runtime]} · {session.model}
                      </td>
                      <td>{session.eventCount}</td>
                      <td style={{ color: "#8a8a90" }}>{relativeTime(session.updatedAt)}</td>
                      <td>
                        {session.todoId ? (
                          <button
                            className="ghost-button"
                            onClick={() => onOpenTodo(session.todoId!, session.id)}
                          >
                            打开
                          </button>
                        ) : (
                          <button className="ghost-button" onClick={() => void promote(session)}>
                            升级成 Todo
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

export type { Session };
