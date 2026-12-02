import { useId, useLayoutEffect, useMemo, useRef, type Ref } from "react";
import { t } from "../lib/i18n";
import type { Agent, Session, SessionEvent } from "../protocol";
import { dateTime, runtimeLabel, sessionStatusLabel } from "../lib/format";
import { SessionConversation } from "./SessionConversation";
import { ConversationFiles } from "./ConversationFiles";

export function canStopConversation(session: Session | undefined) {
  return session?.status === "starting" || session?.status === "running" || session?.status === "waiting_approval";
}

export function TodoConversationStatus({ session, events, connected, submitting, stopping }: {
  session: Session | undefined;
  events: SessionEvent[] | undefined;
  connected: boolean;
  submitting: boolean;
  stopping: boolean;
}) {
  const status = session?.pendingApproval ? "waiting_approval" : session?.status;
  const lastTurn = status === "waiting_input"
    ? events?.reduce<SessionEvent | undefined>((last, event) =>
        event.kind === "turn_completed" ? event : last, undefined)
    : undefined;
  let label: string | undefined;
  let tone = "idle";
  if (!connected) {
    label = "未连接";
    tone = "attention";
  } else if (stopping) {
    label = "正在停止…";
    tone = "active";
  } else if (status === "waiting_approval") {
    label = "等待你的审批";
    tone = "attention";
  } else if (status === "running") {
    label = "Agent 正在运行…";
    tone = "active";
  } else if (status === "starting" || submitting) {
    label = status === "starting" || !session ? "正在启动 Agent…" : "发送中";
    tone = "active";
  } else if (status === "failed") {
    label = "执行失败";
    tone = "error";
  } else if (status === "interrupted" || lastTurn?.status === "interrupted") {
    label = "已停止";
  } else if (status === "completed" || lastTurn?.status === "completed") {
    label = "本轮已完成";
  } else if (status) {
    label = sessionStatusLabel[status];
  }
  return (
    <div className="todo-conversation-status" data-tone={tone} role="status">
      {label ? <><span className="todo-status-dot" aria-hidden="true" />{t(label)}</> : null}
    </div>
  );
}

export function ConversationComposer({
  session, events, connected, submitting, stopping, text, onText, onSend, onStop, inputRef, canSubmit = true,
}: {
  session: Session | undefined;
  events: SessionEvent[] | undefined;
  connected: boolean;
  submitting: boolean;
  stopping: boolean;
  text: string;
  onText: (text: string) => void;
  onSend: () => void;
  onStop: (session: Session) => void;
  inputRef?: Ref<HTMLTextAreaElement>;
  canSubmit?: boolean;
}) {
  const canSend = Boolean(canSubmit && text.trim() && connected && !submitting);
  return (
    <div className="compose todo-composer">
      <textarea
        ref={inputRef}
        value={text}
        onChange={(event) => onText(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          if (event.key === "Enter" && !event.shiftKey) {
            event.preventDefault();
            if (!event.repeat && canSend) onSend();
          }
        }}
        placeholder={session ? t("发消息…") : t("告诉 Agent 你想怎么做…")}
        aria-label={t("发送消息")}
        rows={2}
      />
      <div className="todo-composer-toolbar">
        <TodoConversationStatus {...{ session, events, connected, submitting, stopping }} />
        <button type="button" className="send-button" title={t("发送消息")} aria-label={t("发送消息")}
          disabled={!canSend} onClick={onSend}>
          <span aria-hidden="true">↑</span>
        </button>
        {session && canStopConversation(session) ? (
          <button type="button" className="ghost-button todo-stop" title={t("停止执行")} aria-label={t("停止执行")}
            disabled={stopping || !connected} onClick={() => onStop(session)}>
            <span aria-hidden="true" />
            {t("停止")}
          </button>
        ) : null}
      </div>
    </div>
  );
}

export function ConversationApproval({ session, busy, onApprove }: {
  session: Session;
  busy?: boolean;
  onApprove: (session: Session, approvalId: string, decision: string) => void;
}) {
  const pending = session.pendingApproval;
  if (!pending) return null;
  return (
    <div className="approval-card">
      <h3>⚠ {pending.title}</h3>
      <div className="todo-approval-detail">
        <p>{pending.detail}</p>
        {pending.command ? <code>{pending.command}</code> : null}
      </div>
      <div className="approval-actions">
        {pending.options.map((option) => (
          <button key={option.id} type="button" disabled={busy}
            className={option.tone === "primary" ? "primary" : option.tone === "danger" ? "danger" : ""}
            onClick={() => onApprove(session, pending.id, option.id)}>
            {option.label}
          </button>
        ))}
      </div>
    </div>
  );
}

export function TodoConversationControls({
  agents,
  sessions,
  current,
  busy,
  onViewHistory,
  onNewSession,
  onArchive,
  onPromoteWorkspace,
}: {
  agents: Agent[];
  sessions: Session[];
  current: Session | undefined;
  busy: boolean;
  onViewHistory: (id: string) => void;
  onNewSession: () => void;
  onArchive: (session: Session) => void;
  onPromoteWorkspace?: (session: Session) => void;
}) {
  const historyId = useId();
  const actionsId = useId();
  const historyMenu = useRef<HTMLDivElement>(null);
  const actionsMenu = useRef<HTMLDivElement>(null);
  const history = [...sessions]
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
    .map((session, index) => ({ session, number: index + 1 }))
    .filter(({ session }) => session.id !== current?.id)
    .reverse();

  if (!current && history.length === 0) return null;

  return (
    <div className="todo-conversation-controls">
      {history.length > 0 ? (
        <>
          <button type="button" className="ghost-button" popoverTarget={historyId} title={t("查看对话历史")}>
            {t("历史")}
          </button>
          <div ref={historyMenu} id={historyId} popover="auto" role="group" aria-label={t("对话历史")}
            className="choice-popover todo-conversation-popover todo-conversation-history">
            {history.map(({ session, number }) => {
              const agent = agents.find((entry) => entry.id === session.agentId);
              return (
                <button key={session.id} type="button" onClick={() => {
                  historyMenu.current?.hidePopover();
                  onViewHistory(session.id);
                }}>
                  <span>{t("第 {0} 次 · {1}", number, dateTime(session.createdAt))}</span>
                  <span className="history-row-meta">
                    {agent?.name ?? runtimeLabel[session.runtime]} · {t(sessionStatusLabel[session.status])}
                  </span>
                </button>
              );
            })}
          </div>
        </>
      ) : null}
      {current ? (
        <>
          <ConversationFiles key={current.id} session={current} />
          <button type="button" className="ghost-button todo-conversation-more" popoverTarget={actionsId}
            aria-label={t("对话选项")} title={t("对话选项")}>
            ⋯
          </button>
          <div ref={actionsMenu} id={actionsId} popover="auto" role="group" aria-label={t("对话选项")}
            className="choice-popover todo-conversation-popover">
            <button type="button" disabled={busy} onClick={() => {
              actionsMenu.current?.hidePopover();
              onNewSession();
            }}>{t("新开对话")}</button>
            {onPromoteWorkspace ? (
              <button type="button" onClick={() => {
                actionsMenu.current?.hidePopover();
                onPromoteWorkspace(current);
              }} disabled={busy || canStopConversation(current) || Boolean(current.pendingApproval)}>{t("转为项目…")}</button>
            ) : null}
            <button type="button" onClick={() => {
              actionsMenu.current?.hidePopover();
              void navigator.clipboard.writeText(current.id);
            }}>{t("复制会话 ID")}</button>
            {!canStopConversation(current) && !current.pendingApproval ? (
              <button type="button" disabled={busy} onClick={() => {
                actionsMenu.current?.hidePopover();
                onArchive(current);
              }}>{t("归档会话")}</button>
            ) : null}
          </div>
        </>
      ) : null}
    </div>
  );
}

export function TodoConversation({
  session,
  events,
  pendingApprovalId,
  emptyTitle,
}: {
  session: Session | undefined;
  events: SessionEvent[] | undefined;
  pendingApprovalId: string | undefined;
  emptyTitle: string;
}) {
  const conversationEvents = useMemo(() => {
    if (!pendingApprovalId) return events;
    // The actionable request is already shown above the composer.
    return events?.filter((event) =>
      event.kind !== "approval_requested" ||
      (event.data as { id?: string } | null)?.id !== pendingApprovalId,
    );
  }, [events, pendingApprovalId]);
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
      <div className="todo-empty-conversation"><h2>{emptyTitle}</h2></div>
    );
  }

  return (
    <SessionConversation
      sessionId={session.id}
      events={conversationEvents}
      hasFiles={Boolean(session.worktreePath)}
      logRef={logRef}
      onScroll={(event) => {
        const log = event.currentTarget;
        followLatest.current = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
      }}
    />
  );
}
