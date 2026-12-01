import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Session, Todo } from "../protocol";
import { useApp } from "../state";
import { clockTime, relativeTime, runtimeLabel, sessionStatusLabel } from "../lib/format";
import { buildTimeline, type TimelineEntry } from "../lib/timeline";
import { Avatar, EmptyState } from "./ui";

function isActive(session: Session) {
  return ["starting", "running", "waiting_approval"].includes(session.status);
}

function SessionStatusChip({ session }: { session: Session }) {
  const tone =
    session.status === "waiting_approval" || session.status === "waiting_input"
      ? "orange"
      : isActive(session)
        ? "blue"
        : session.status === "completed"
          ? "green"
          : "dim";
  return <span className={`chip ${tone}`}>{sessionStatusLabel[session.status]}</span>;
}

export function SessionsView({
  mode,
  selectedSessionId,
  onSelectSession,
  onOpenTodo,
}: {
  mode: "standalone" | "running";
  selectedSessionId: string | null;
  onSelectSession: (sessionId: string | null) => void;
  onOpenTodo: (todoId: string, sessionId: string) => void;
}) {
  const { bootstrap, connection, loadEvents, rpc, refresh, toast } = useApp();
  const [saving, setSaving] = useState(false);
  const allSessions = bootstrap?.sessions ?? [];
  const standaloneSessions = allSessions.filter(
    (session) => !session.todoId && session.status !== "archived",
  );
  const selected = standaloneSessions.find((session) => session.id === selectedSessionId);
  const sessions = (mode === "running" ? allSessions.filter(isActive) : standaloneSessions)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  useEffect(() => {
    if (selectedSessionId && connection === "online") {
      void loadEvents(selectedSessionId).catch(() => {
        // handled by rpc
      });
    }
  }, [selectedSessionId, connection, loadEvents]);

  async function createSession() {
    setSaving(true);
    try {
      const session = await rpc<Session>("session.create", {});
      onSelectSession(session.id);
    } catch {
      // handled by rpc
    } finally {
      setSaving(false);
    }
  }

  async function promote(session: Session) {
    setSaving(true);
    try {
      const todo = await rpc<Todo>("session.promote", { sessionId: session.id });
      await refresh();
      toast("已升级成 Todo", "success");
      onOpenTodo(todo.id, session.id);
    } catch {
      // handled by rpc
    } finally {
      setSaving(false);
    }
  }

  function openSession(session: Session) {
    if (session.todoId) onOpenTodo(session.todoId, session.id);
    else onSelectSession(session.id);
  }

  if (selected) {
    return (
      <StandaloneChat
        key={selected.id}
        session={selected}
        onBack={() => onSelectSession(null)}
        onPromote={() => void promote(selected)}
        saving={saving}
      />
    );
  }

  return (
    <div className="page">
      <div className="page-header">
        <h1>{mode === "running" ? "运行中的会话" : "独立会话"}</h1>
        <div className="spacer" />
        <span className="chip dim">{sessions.length} 个会话</span>
        {mode === "standalone" ? (
          <button className="primary-button" disabled={saving} onClick={() => void createSession()}>
            新会话
          </button>
        ) : null}
      </div>
      <div className="page-body">
        {sessions.length === 0 ? (
          <EmptyState icon="💬" title={mode === "running" ? "没有运行中的会话" : "还没有独立会话"}>
            {mode === "standalone" ? "点击「新会话」开始对话。" : null}
          </EmptyState>
        ) : (
          <div className="card" style={{ padding: 0, overflow: "hidden" }}>
            <table className="table">
              <thead>
                <tr>
                  <th style={{ paddingLeft: 16 }}>状态</th>
                  <th>会话</th>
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
                        <SessionStatusChip session={session} />
                      </td>
                      <td>
                        <div style={{ fontWeight: 600 }}>{session.title || "未命名会话"}</div>
                        {mode === "running" ? (
                          <div style={{ color: "var(--muted)", fontSize: 11 }}>
                            {todo?.title ?? "独立会话"}
                          </div>
                        ) : null}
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
                      <td style={{ color: "var(--muted)" }}>{relativeTime(session.updatedAt)}</td>
                      <td>
                        <button className="ghost-button" disabled={saving} onClick={() => openSession(session)}>
                          打开
                        </button>
                        {mode === "standalone" ? (
                          <button
                            className="ghost-button"
                            disabled={saving}
                            onClick={() => void promote(session)}
                          >
                            升级成 Todo
                          </button>
                        ) : null}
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

function StandaloneChat({
  session,
  onBack,
  onPromote,
  saving,
}: {
  session: Session;
  onBack: () => void;
  onPromote: () => void;
  saving: boolean;
}) {
  const { bootstrap, eventsBySession, rpc } = useApp();
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [controlling, setControlling] = useState(false);
  const events = eventsBySession[session.id];
  const timeline = useMemo(() => buildTimeline(events ?? []), [events]);
  const agent = bootstrap?.agents.find((entry) => entry.id === session.agentId);
  const pending = session.pendingApproval;
  const logRef = useRef<HTMLDivElement>(null);
  const followLatest = useRef(true);

  useLayoutEffect(() => {
    const log = logRef.current;
    if (log && followLatest.current) log.scrollTop = log.scrollHeight;
  }, [timeline]);

  async function send() {
    const value = text.trim();
    if (!value || sending) return;
    setSending(true);
    try {
      await rpc("session.send", { sessionId: session.id, text: value });
      followLatest.current = true;
      const log = logRef.current;
      if (log) log.scrollTop = log.scrollHeight;
      setText("");
    } catch {
      // handled by rpc
    } finally {
      setSending(false);
    }
  }

  async function control(
    action: "approve" | "interrupt",
    approval?: { approvalId: string; decision: string },
  ) {
    setControlling(true);
    try {
      await rpc(`session.${action}`, { sessionId: session.id, ...approval });
    } catch {
      // handled by rpc
    } finally {
      setControlling(false);
    }
  }

  return (
    <div className="page">
      <div className="page-header">
        <button className="ghost-button" onClick={onBack}>
          ← 会话列表
        </button>
        <div>
          <h1>{session.title || "未命名会话"}</h1>
          <p>{[agent?.name, runtimeLabel[session.runtime], session.model].filter(Boolean).join(" · ")}</p>
        </div>
        <div className="spacer" />
        <SessionStatusChip session={session} />
        {isActive(session) ? (
          <button className="ghost-button" disabled={controlling} onClick={() => void control("interrupt")}>
            打断
          </button>
        ) : null}
        <button className="ghost-button" disabled={saving} onClick={onPromote}>
          升级成 Todo
        </button>
      </div>
      <div className="page-body" style={{ overflow: "hidden" }}>
        <div
          className="event-log"
          ref={logRef}
          onScroll={(event) => {
            const log = event.currentTarget;
            followLatest.current = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
          }}
        >
          {timeline.length > 0
            ? timeline.map((entry, index) => <SessionTimelineEvent key={index} entry={entry} />)
            : <div className="event dim">{events ? "发第一条消息吧。" : "正在读取会话…"}</div>}
        </div>
        {pending ? (
          <div className="approval-card">
            <h3>⚠ {pending.title}</h3>
            <p>{pending.detail}</p>
            {pending.command ? <code>{pending.command}</code> : null}
            <div className="approval-actions">
              {pending.options.map((option) => (
                <button
                  key={option.id}
                  className={option.tone}
                  disabled={controlling}
                  onClick={() => void control("approve", { approvalId: pending.id, decision: option.id })}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </div>
        ) : null}
        <div className="compose">
          <textarea
            aria-label="消息"
            value={text}
            readOnly={sending}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void send();
              }
            }}
            placeholder="输入消息…（Enter 发送，Shift+Enter 换行）"
            rows={2}
          />
          <button className="send-button" disabled={!text.trim() || sending} onClick={() => void send()}>
            {sending ? "发送中" : "发送"}
          </button>
        </div>
      </div>
    </div>
  );
}

function SessionTimelineEvent({ entry }: { entry: TimelineEntry }) {
  switch (entry.kind) {
    case "tool":
      return (
        <div className="tool-event">
          <span className="tool-name">{entry.name}</span> {entry.title}
          {entry.output ? `\n${entry.output.slice(0, 1400)}${entry.output.length > 1400 ? "\n…" : ""}` : null}
        </div>
      );
    case "file":
      return (
        <div className="tool-event">
          {entry.changes.map((change) => (
            <div key={change.path}>
              <span className="tool-name">edit</span> {change.path}{" "}
              {change.additions ? <span className="ok">+{change.additions}</span> : null}{" "}
              {change.deletions ? <span className="err">−{change.deletions}</span> : null}
            </div>
          ))}
        </div>
      );
    case "plan":
      return (
        <div className="tool-event">
          <span className="tool-name">plan</span>
          {"\n"}
          {entry.steps.map((step) => `${step.status === "completed" ? "✓" : "○"} ${step.title}`).join("\n")}
        </div>
      );
    case "approval":
      return (
        <div className="event notice">
          <span className="event-time">{clockTime(entry.at)}</span>
          {entry.request.title}
        </div>
      );
    default:
      return (
        <div className={`event ${entry.kind === "status" ? "dim" : entry.kind}`} style={{ whiteSpace: "pre-wrap" }}>
          <span className="event-time">{clockTime(entry.at)}</span>
          {entry.text}
        </div>
      );
  }
}

export type { Session };
