import { useMemo } from "react";
import type { Agent, Bootstrap, Session, SessionEvent, Todo } from "../protocol";
import { buildTimeline } from "../lib/timeline";
import {
  clockTime,
  effortLabel,
  runtimeLabel,
  sessionStatusLabel,
} from "../lib/format";
import { Avatar, EmptyState } from "./ui";
import { Markdown } from "./Markdown";

function agentFor(agents: Agent[], session: Session | undefined): Agent | undefined {
  return agents.find((agent) => agent.id === session?.agentId);
}

export function SessionInspector({
  bootstrap,
  todo,
  session,
  events,
  onSelectSession,
  onApprove,
  onInterrupt,
  onComposeFocus,
  onNewSession,
  onArchive,
}: {
  bootstrap: Bootstrap;
  todo: Todo;
  session: Session | undefined;
  events: SessionEvent[];
  onSelectSession: (session: Session) => void;
  onApprove: (session: Session, approvalId: string, decision: string) => void;
  onInterrupt: (session: Session) => void;
  onComposeFocus: () => void;
  onNewSession: () => void;
  onArchive: (session: Session) => void;
}) {
  const sessions = bootstrap.sessions
    .filter((entry) => entry.todoId === todo.id && entry.status !== "archived")
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const agent = agentFor(bootstrap.agents, session);
  const timeline = useMemo(() => buildTimeline(events), [events]);

  return (
    <aside className="inspector">
      <div className="inspector-header">
        <div className="title">
          {agent ? (
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <Avatar name={agent.name} color={agent.color} />
              {agent.name}
            </span>
          ) : (
            "会话"
          )}
        </div>
        <div className="sub">
          {session
            ? `${runtimeLabel[session.runtime]} · ${session.model} · ${effortLabel[session.effort]} · ${sessionStatusLabel[session.status]}`
            : "还没有会话"}
        </div>
        {session?.worktreePath ? (
          <div className="sub" title={session.worktreePath}>
            {session.branch ? `${session.branch} · ` : ""}
            {session.worktreePath}
          </div>
        ) : null}
      </div>

      <div className="session-tabs">
        {sessions.map((entry) => {
          const entryAgent = agentFor(bootstrap.agents, entry);
          return (
            <button
              key={entry.id}
              className={`session-tab${entry.id === session?.id ? " active" : ""}`}
              onClick={() => onSelectSession(entry)}
              title={entry.title}
            >
              <Avatar name={entryAgent?.name ?? "A"} color={entryAgent?.color} />
              {sessionStatusLabel[entry.status]}
            </button>
          );
        })}
        <button className="session-tab" onClick={onNewSession} title="新会话">
          ＋
        </button>
      </div>

      <div className="event-log">
        {!session ? (
          <EmptyState
            icon="💬"
            title="还没有会话"
            action={
              <button className="primary-button" onClick={onNewSession}>
                开始会话
              </button>
            }
          >
            开一个会话，让 Agent 在这个 Todo 的 worktree 里干活。
          </EmptyState>
        ) : timeline.length === 0 ? (
          <div className="event dim">还没有事件。发第一条消息吧。</div>
        ) : (
          timeline.map((entry, index) => {
            if (entry.kind === "user") {
              return (
                <div className="event user" key={index}>
                  <span className="event-time">{clockTime(entry.at)}</span>
                  {entry.text}
                </div>
              );
            }
            if (entry.kind === "assistant") {
              return (
                <div className="event assistant" key={index}>
                  <span className="event-time">{clockTime(entry.at)}</span>
                  <Markdown text={entry.text} />
                </div>
              );
            }
            if (entry.kind === "tool") {
              const output = entry.output.length > 1400
                ? `${entry.output.slice(0, 1400)}\n…`
                : entry.output;
              return (
                <div className="tool-event" key={index}>
                  <span className="tool-name">{entry.name}</span> {entry.title}
                  {output ? (
                    <>
                      {"\n"}
                      <span className={entry.status === "completed" ? "ok" : "warn"}>
                        {output}
                      </span>
                    </>
                  ) : null}
                </div>
              );
            }
            if (entry.kind === "file") {
              return (
                <div className="tool-event" key={index}>
                  {entry.changes.map((change) => (
                    <div key={change.path}>
                      <span className="tool-name">edit</span> {change.path}{" "}
                      {change.additions ? <span className="ok">+{change.additions}</span> : null}{" "}
                      {change.deletions ? <span className="err">−{change.deletions}</span> : null}
                    </div>
                  ))}
                </div>
              );
            }
            if (entry.kind === "plan") {
              return (
                <div className="tool-event" key={index}>
                  <span className="tool-name">plan</span>
                  {"\n"}
                  {entry.steps.map((step) => `${step.status === "completed" ? "✓" : "○"} ${step.title}`).join("\n")}
                </div>
              );
            }
            if (entry.kind === "approval") {
              return (
                <div className="approval-card" key={index}>
                  <h3>{entry.request.title}</h3>
                  <p>{entry.request.detail}</p>
                  <div className="approval-actions">
                    {entry.request.options.map((option) => (
                      <button
                        key={option.id}
                        className={option.tone === "primary" ? "primary" : option.tone === "danger" ? "danger" : ""}
                        onClick={() => onApprove(session, entry.request.id, option.id)}
                      >
                        {option.label}
                      </button>
                    ))}
                  </div>
                </div>
              );
            }
            if (entry.kind === "error") {
              return (
                <div className="event error" key={index}>
                  <span className="event-time">{clockTime(entry.at)}</span>
                  {entry.text}
                </div>
              );
            }
            if (entry.kind === "notice") {
              return (
                <div className="event notice" key={index}>
                  <span className="event-time">{clockTime(entry.at)}</span>
                  {entry.text}
                </div>
              );
            }
            return (
              <div className="event dim" key={index}>
                <span className="event-time">{clockTime(entry.at)}</span>
                {entry.text}
              </div>
            );
          })
        )}
      </div>

      <div className="inspector-actions">
        <button onClick={onComposeFocus}>插话</button>
        <button onClick={() => session && onInterrupt(session)} disabled={!session}>
          打断
        </button>
        <button
          disabled={!session?.worktreePath}
          onClick={() => {
            if (session?.worktreePath) void window.agenta?.openPath(session.worktreePath);
          }}
        >
          打开 worktree
        </button>
        <button
          disabled={!session}
          onClick={() => {
            if (session) void navigator.clipboard.writeText(session.id);
          }}
        >
          复制会话 ID
        </button>
        <button
          disabled={!session}
          onClick={() => {
            if (session) onArchive(session);
          }}
        >
          归档会话
        </button>
      </div>
    </aside>
  );
}
