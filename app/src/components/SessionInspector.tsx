import { useLayoutEffect, useMemo, useRef } from "react";
import { t } from "../lib/i18n";
import type { Agent, Session, SessionEvent } from "../protocol";
import { effortLabel, runtimeLabel, sessionStatusLabel } from "../lib/format";
import { ChoiceSelect } from "./ChoiceControls";
import { SessionConversation } from "./SessionConversation";
import { Avatar, EmptyState } from "./ui";

export function SessionInspector({
  agents,
  sessions,
  session,
  events,
  busy,
  onSelectSession,
  onInterrupt,
  onNewSession,
  onArchive,
}: {
  agents: Agent[];
  sessions: Session[];
  session: Session | undefined;
  events: SessionEvent[] | undefined;
  busy: boolean;
  onSelectSession: (sessionId: string) => void;
  onInterrupt: (session: Session) => void;
  onNewSession: () => void;
  onArchive: (session: Session) => void;
}) {
  const agent = agents.find((entry) => entry.id === session?.agentId);
  const pendingId = session?.pendingApproval?.id;
  const conversationEvents = useMemo(() => {
    if (!pendingId) return events;
    // The actionable request is already shown in the Todo's approval card.
    return events?.filter((event) =>
      event.kind !== "approval_requested" ||
      (event.data as { id?: string } | null)?.id !== pendingId,
    );
  }, [events, pendingId]);
  const logRef = useRef<HTMLDivElement>(null);
  const followLatest = useRef(true);

  useLayoutEffect(() => {
    followLatest.current = true;
  }, [session?.id]);
  useLayoutEffect(() => {
    const log = logRef.current;
    if (log && followLatest.current) log.scrollTop = log.scrollHeight;
  }, [session?.id, conversationEvents]);

  if (!session) {
    return (
      <EmptyState
        icon="💬"
        title={t("还没有会话")}
        action={
          <button className="primary-button" disabled={busy} onClick={onNewSession}>
            {t("开始会话")}
          </button>
        }
      />
    );
  }

  return (
    <>
      <div className="todo-session-header">
        <div className="todo-session-picker">
          <ChoiceSelect
            aria-label={t("会话")}
            value={session.id}
            options={sessions.map((entry) => ({
              value: entry.id,
              label: `${entry.title || t("未命名会话")} · ${t(sessionStatusLabel[entry.status])}`,
            }))}
            onChange={onSelectSession}
          />
          <button className="ghost-button" disabled={busy} onClick={onNewSession}>
            {t("新会话")}
          </button>
        </div>
        <div className="todo-session-meta">
          {agent ? <><Avatar name={agent.name} color={agent.color} /> {agent.name} · </> : null}
          {runtimeLabel[session.runtime]} · {session.model} · {t(effortLabel[session.effort])}
        </div>
        {session.worktreePath ? (
          <div className="todo-session-meta" title={session.worktreePath}>
            {session.branch ? `${session.branch} · ` : ""}
            {session.worktreePath}
          </div>
        ) : null}
        <div className="inspector-actions" role="group" aria-label={t("会话操作")}>
          <button disabled={!["starting", "running", "waiting_approval"].includes(session.status)} onClick={() => onInterrupt(session)}>
            {t("打断")}
          </button>
          <button
            disabled={!session.worktreePath}
            title={t("打开工作目录")}
            onClick={() => {
              if (session.worktreePath) void window.agenta?.openPath(session.worktreePath);
            }}
          >
            {t("工作目录")}
          </button>
          <button title={t("复制会话 ID")} onClick={() => void navigator.clipboard.writeText(session.id)}>
            {t("复制 ID")}
          </button>
          <button title={t("归档会话")} onClick={() => onArchive(session)}>
            {t("归档")}
          </button>
        </div>
      </div>
      <SessionConversation
        sessionId={session.id}
        events={conversationEvents}
        logRef={logRef}
        onScroll={(event) => {
          const log = event.currentTarget;
          followLatest.current = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
        }}
      />
    </>
  );
}
