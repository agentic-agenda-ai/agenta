import { t } from "../lib/i18n";
import type { Agent, Bootstrap, Session, SessionEvent, Todo } from "../protocol";
import { SessionConversation } from "./SessionConversation";
import {
  effortLabel,
  runtimeLabel,
  sessionStatusLabel,
} from "../lib/format";
import { Avatar, EmptyState } from "./ui";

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
  const pending = session?.pendingApproval;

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
            t("会话")
          )}
        </div>
        <div className="sub">
          {session
            ? `${runtimeLabel[session.runtime]} · ${session.model} · ${t(effortLabel[session.effort])} · ${t(sessionStatusLabel[session.status])}`
            : t("还没有会话")}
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
              {t(sessionStatusLabel[entry.status])}
            </button>
          );
        })}
        <button className="session-tab" onClick={onNewSession} title={t("新会话")}>
          ＋
        </button>
      </div>

      {session ? (
        <>
          <SessionConversation sessionId={session.id} events={events} />
          {pending ? (
            <div className="approval-card">
              <h3>{pending.title}</h3>
              <p>{pending.detail}</p>
              {pending.command ? <code>{pending.command}</code> : null}
              <div className="approval-actions">
                {pending.options.map((option) => (
                  <button
                    key={option.id}
                    className={option.tone === "primary" ? "primary" : option.tone === "danger" ? "danger" : ""}
                    onClick={() => onApprove(session, pending.id, option.id)}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            </div>
          ) : null}
        </>
      ) : (
        <div className="event-log">
          <EmptyState
            icon="💬"
            title={t("还没有会话")}
            action={
              <button className="primary-button" onClick={onNewSession}>
                {t("开始会话")}
              </button>
            }
          >
            {t("开一个会话，让 Agent 在这个 Todo 的 worktree 里干活。")}
          </EmptyState>
        </div>
      )}

      <div className="inspector-actions" role="group" aria-label={t("会话操作")}>
        <button onClick={onComposeFocus}>{t("插话")}</button>
        <button onClick={() => session && onInterrupt(session)} disabled={!session}>
          {t("打断")}
        </button>
        <button
          disabled={!session?.worktreePath}
          title={t("打开工作目录")}
          onClick={() => {
            if (session?.worktreePath) void window.agenta?.openPath(session.worktreePath);
          }}
        >
          {t("工作目录")}
        </button>
        <button
          disabled={!session}
          title={t("复制会话 ID")}
          onClick={() => {
            if (session) void navigator.clipboard.writeText(session.id);
          }}
        >
          {t("复制 ID")}
        </button>
        <button
          disabled={!session}
          title={t("归档会话")}
          onClick={() => {
            if (session) onArchive(session);
          }}
        >
          {t("归档")}
        </button>
      </div>
    </aside>
  );
}
