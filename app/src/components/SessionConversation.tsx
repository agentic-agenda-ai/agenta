import {
  useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState,
  type ReactNode, type Ref, type UIEventHandler,
} from "react";
import type { Session, SessionEvent } from "../protocol";
import { copyTextWithFeedback } from "../lib/clipboard";
import { conversationRecovery } from "../lib/conversationRecovery";
import { clockTime } from "../lib/format";
import { t } from "../lib/i18n";
import { interfaceLanguage } from "../lib/preferences";
import {
  buildTimeline, compactInlineActivity, findMessageAnchor, formatWorkElapsed, isTimelineMessage, messageTimeMarkers,
  sessionWorkProgress, summarizeActions, type ActionGroup, type CompactEntry, type FileChange, type TimelineEntry,
  type TimelineMessage, type TimelineView,
} from "../lib/timeline";
import { useApp } from "../state";
import { findPendingQuestion } from "./conversation-composer-state";
import { useConversationWorkspace } from "./ConversationArtifacts";
import { Markdown } from "./Markdown";
import { SessionTranscriptAttachment } from "./SessionTranscriptAttachment";
import "./session-transcript.css";

export type SessionConversationMessage = {
  sessionId: string;
  seq: number;
  text: string;
  role: "user" | "assistant";
  createdAt: string;
};

export type SessionConversationProps = {
  sessionId: string;
  session?: Session;
  events: SessionEvent[] | undefined;
  pendingSendAt?: number;
  workProgressEnabled?: boolean;
  logRef?: Ref<HTMLDivElement>;
  onScroll?: UIEventHandler<HTMLDivElement>;
  onEditMessage?: (message: SessionConversationMessage) => void;
  onForkMessage?: (message: SessionConversationMessage) => void;
  onQuote?: (text: string, seq: number) => void;
  targetSeq?: number;
  targetRequest?: number;
};

type MessageActions = Pick<SessionConversationProps, "onEditMessage" | "onForkMessage" | "onQuote">;
type OpenFile = (path: string) => void;
type ActivityEntry = Extract<TimelineEntry, { kind: "tool" | "file" | "plan" }>;

const emptyEvents: SessionEvent[] = [];
const toolStatusLabels = {
  running: "运行中",
  completed: "已完成",
  failed: "失败",
  interrupted: "已打断",
};
const toolLabels = new Map([
  ["bash", "命令执行"],
  ["web_search", "联网搜索"],
  ["tool", "工具调用"],
]);

function isNearLatest(log: HTMLDivElement) {
  return log.scrollHeight - log.scrollTop - log.clientHeight < 40;
}

export function SessionConversation(props: SessionConversationProps) {
  return <ConversationLog key={props.sessionId} {...props} />;
}

export function SessionWorkProgress({ startedAt }: { startedAt?: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (startedAt === undefined) return;
    let timer: number | undefined;
    function syncClock() {
      window.clearInterval(timer);
      if (document.hidden) return;
      setNow(Date.now());
      timer = window.setInterval(() => setNow(Date.now()), 1000);
    }
    syncClock();
    document.addEventListener("visibilitychange", syncClock);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", syncClock);
    };
  }, [startedAt]);
  return (
    <div className="transcript-working" role="timer">
      <span className="todo-status-dot" aria-hidden="true" />
      {startedAt === undefined ? t("Agent 正在运行…") : t("已工作 {0}", formatWorkElapsed(startedAt, now))}
    </div>
  );
}

function ConversationLog({
  sessionId, session: selectedSession, events, pendingSendAt, workProgressEnabled = true, logRef, onScroll,
  onEditMessage, onForkMessage, onQuote, targetSeq, targetRequest,
}: SessionConversationProps) {
  const { inlineActivity, showExecution, showMessages, openFile } = useConversationWorkspace();
  const view: TimelineView = showExecution ? "execution" : inlineActivity ? "inline" : "conversation";
  const [showJump, setShowJump] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const rowsRef = useRef<HTMLDivElement>(null);
  const followLatest = useRef(true);
  const { bootstrap, connection } = useApp();
  const language = interfaceLanguage();
  const session = selectedSession ?? bootstrap?.sessions.find((entry) => entry.id === sessionId);
  const sessionStatus = view === "inline" && (events?.at(-1)?.seq ?? 0) > (session?.eventCount ?? 0)
    ? undefined : session?.status;
  const timeline = useMemo(
    () => buildTimeline(events ?? emptyEvents, view, sessionStatus),
    [events, view, language, sessionStatus],
  );
  const rows = useMemo(
    () => view === "inline" ? compactInlineActivity(timeline, events ?? emptyEvents, sessionStatus) : timeline,
    [events, timeline, view, sessionStatus],
  );
  const visibleTimes = useMemo(() => view === "inline" ? messageTimeMarkers(timeline) : undefined, [timeline, view]);
  const work = useMemo(() => {
    if (!workProgressEnabled || view !== "inline" || connection !== "online") return;
    const history = events ?? emptyEvents;
    const progress = sessionWorkProgress(history, session, pendingSendAt);
    if (!progress || !session) return progress;
    const question = findPendingQuestion(history, session);
    const waitingForAnswer = question && (progress.beforeSeq === undefined
      ? session.status === "running" : question.seq >= progress.beforeSeq);
    if (waitingForAnswer ||
        conversationRecovery(session, history)?.kind === "stopping") return;
    return progress;
  }, [connection, events, pendingSendAt, session, view, workProgressEnabled]);
  const anchorSeq = targetSeq === undefined ? undefined : findMessageAnchor(timeline, targetSeq);

  useImperativeHandle(logRef, () => scrollRef.current!, []);

  const syncLatest = useCallback(() => {
    const log = scrollRef.current;
    if (!log) return;
    if (followLatest.current) log.scrollTop = log.scrollHeight;
    setShowJump(!isNearLatest(log));
  }, []);

  useLayoutEffect(syncLatest, [syncLatest, rows, work]);
  useLayoutEffect(() => {
    const observer = new ResizeObserver(syncLatest);
    if (scrollRef.current) observer.observe(scrollRef.current);
    if (rowsRef.current) observer.observe(rowsRef.current);
    return () => observer.disconnect();
  }, [syncLatest]);

  useLayoutEffect(() => {
    if (anchorSeq === undefined) return;
    showMessages();
    // Wait for the reader to reveal the transcript before focusing its row.
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      const log = scrollRef.current;
      const row = log?.querySelector<HTMLElement>(`[data-message-seq="${anchorSeq}"]`);
      if (!log || !row) return;
      followLatest.current = false;
      const work = row.closest<HTMLDetailsElement>("details.transcript-finished-work");
      if (work) work.open = true;
      log.scrollTop += row.getBoundingClientRect().top - log.getBoundingClientRect().top - 10;
      row.focus({ preventScroll: true });
      setShowJump(!isNearLatest(log));
    });
    return () => { cancelled = true; };
  }, [anchorSeq, targetSeq, targetRequest, showMessages]);

  function jumpToLatest() {
    followLatest.current = true;
    syncLatest();
    scrollRef.current?.focus({ preventScroll: true });
  }

  function renderRow(entry: CompactEntry): ReactNode {
    if (entry.kind === "finishedWork") {
      const label = t("已工作 {0}", entry.elapsed);
      return (
        <FinishedWorkRow key={entry.seq} label={label} initiallyOpen={!followLatest.current}>
          {entry.entries.map(renderRow)}
        </FinishedWorkRow>
      );
    }
    if (entry.kind === "actions") return <ActionGroupRow key={entry.seq} group={entry} onOpenFile={openFile} />;
    if (entry.kind === "reasoning") {
      const live = entry.status === "running" && Boolean(work);
      const label = t(live ? "思考中…" : "思考过程");
      const headline = entry.text.trimStart().split("\n", 1)[0].replace(/^\*\*(.+)\*\*$/, "$1");
      return (
        <Milestone key={entry.seq} className="transcript-reasoning" label={label} subject={headline} view="inline">
          <Markdown text={entry.text} streaming={live} />
        </Milestone>
      );
    }
    return isTimelineMessage(entry) ? (
      <MessageRow
        key={entry.seq}
        entry={entry}
        sessionId={sessionId}
        isTarget={entry.seq === anchorSeq}
        showTime={visibleTimes?.has(entry.seq) ?? true}
        onOpenFile={openFile}
        onEditMessage={onEditMessage}
        onForkMessage={onForkMessage}
        onQuote={onQuote}
      />
    ) : <TimelineRow key={entry.seq} entry={entry} view={view} onOpenFile={openFile} />;
  }
  const renderedRows = rows.map(renderRow);
  if (work) {
    const beforeSeq = work.beforeSeq ?? Infinity;
    const index = rows.findIndex((row) => row.seq >= beforeSeq);
    renderedRows.splice(index < 0 ? rows.length : index, 0, <SessionWorkProgress key="working" startedAt={work.startedAt} />);
  }

  return (
    <div className="session-conversation" data-inline={view === "inline" ? "" : undefined}>
      <div
        className="event-log"
        ref={scrollRef}
        role="region"
        aria-label={t("会话时间线")}
        tabIndex={0}
        onScroll={(event) => {
          followLatest.current = isNearLatest(event.currentTarget);
          setShowJump(!followLatest.current);
          onScroll?.(event);
        }}
      >
        <div className="transcript-rows" ref={rowsRef}>
          {renderedRows}
          {renderedRows.length === 0 ? (
            <div className="event dim">
              {!events ? t("正在读取会话…") : showExecution ? t("还没有执行记录。") : t("还没有对话。")}
            </div>
          ) : null}
        </div>
      </div>
      {showJump ? (
        <button type="button" className="transcript-jump" onClick={jumpToLatest}>
          <span aria-hidden="true">↓</span> {t("跳转到最新消息")}
        </button>
      ) : null}
    </div>
  );
}

function MessageRow({
  entry, sessionId, isTarget, showTime, onOpenFile, onEditMessage, onForkMessage, onQuote,
}: MessageActions & {
  entry: TimelineMessage;
  sessionId: string;
  isTarget: boolean;
  showTime: boolean;
  onOpenFile?: OpenFile;
}) {
  const { toast } = useApp();
  const body = useRef<HTMLDivElement>(null);
  const role = entry.kind === "user" ? "user" : "assistant";
  const forkSeq = entry.kind === "assistant" ? entry.finalSeq : undefined;
  const encodedSessionId = encodeURIComponent(sessionId);
  const copyText = entry.text || (entry.kind === "user" ? entry.attachments.map((file) => file.name).join("\n") : "");
  const message: SessionConversationMessage = {
    sessionId, seq: entry.seq, text: entry.text, role, createdAt: entry.at,
  };

  function quote() {
    const selection = window.getSelection();
    const selected = selection && body.current?.contains(selection.anchorNode) &&
      body.current.contains(selection.focusNode) ? selection.toString() : "";
    onQuote?.(selected.trim() ? selected : copyText, entry.seq);
  }

  return (
    <article
      className={`event ${role} transcript-message`}
      id={`session-${encodedSessionId}-message-${entry.seq}`}
      data-message-seq={entry.seq}
      data-target={isTarget ? "" : undefined}
      tabIndex={-1}
    >
      {entry.kind === "user" ? (
        <>
          {entry.text ? <div className="user-message" ref={body}>{entry.text}</div> : null}
          {entry.attachments.length ? (
            <div className="transcript-attachments" role="group" aria-label={t("附件")}>
              {entry.attachments.map((attachment) => (
                <SessionTranscriptAttachment key={attachment.index} sessionId={sessionId} seq={entry.seq} attachment={attachment} />
              ))}
            </div>
          ) : null}
        </>
      ) : (
        <div className="transcript-message-body" ref={body}>
          {entry.kind === "proposedPlan" ? (
            <section className="conversation-proposed-plan" aria-label={t("建议计划")}>
              <div className="conversation-plan-label">{t("建议计划")}</div>
              <Markdown text={entry.text} onOpenFile={onOpenFile} />
            </section>
          ) : <Markdown text={entry.text} onOpenFile={onOpenFile} />}
        </div>
      )}
      <footer className="transcript-message-footer">
        {showTime ? <time className="event-time" dateTime={entry.at}>{clockTime(entry.at)}</time> : null}
        <div className="transcript-actions" role="group" aria-label={t("消息操作")}>
          {copyText ? (
            <MessageAction glyph="⧉" label={t("复制消息全文")} onClick={() => void copyTextWithFeedback(copyText, toast)} />
          ) : null}
          {onForkMessage && forkSeq !== undefined ? (
            <MessageAction glyph="⑂" label={t("从此消息分叉")}
              onClick={() => onForkMessage({ ...message, seq: forkSeq })} />
          ) : null}
          {onQuote && copyText ? <MessageAction glyph="❞" label={t("引用消息")} onClick={quote} preserveSelection /> : null}
          {onEditMessage && role === "user" ? (
            <MessageAction glyph="✎" label={t("编辑消息")} onClick={() => onEditMessage(message)} />
          ) : null}
          <MessageAction
            glyph="↗"
            label={t("复制消息链接")}
            onClick={() => void copyTextWithFeedback(`agenta://session/${encodedSessionId}?seq=${entry.seq}`, toast, "已复制消息链接")}
          />
        </div>
      </footer>
    </article>
  );
}

function FinishedWorkRow({ label, initiallyOpen, children }: { label: string; initiallyOpen: boolean; children: ReactNode[] }) {
  const [open, setOpen] = useState(initiallyOpen);
  if (!children.length) return <div className="transcript-finished-work">{label}</div>;
  return (
    <details className="transcript-finished-work" open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{label}</summary>
      <div className="transcript-finished-entries">{children}</div>
    </details>
  );
}

function MessageAction({ glyph, label, onClick, preserveSelection }: {
  glyph: string;
  label: string;
  onClick: () => void;
  preserveSelection?: boolean;
}) {
  return (
    <button
      type="button"
      className="transcript-action"
      aria-label={label}
      data-tooltip={label}
      onClick={onClick}
      onMouseDown={preserveSelection ? (event) => event.preventDefault() : undefined}
    >
      <span aria-hidden="true">{glyph}</span>
    </button>
  );
}

function Milestone({ className, label, subject, state, tone, view, children }: {
  className?: string;
  label: string;
  subject?: string;
  state?: ReactNode;
  tone?: "error" | "notice";
  view: TimelineView;
  children: ReactNode;
}) {
  if (view === "execution") return children;
  const inline = view === "inline";
  const heading = (
    <>
      <span className="transcript-milestone-label" title={inline ? label : undefined}>{label}</span>
      {subject ? <span className="transcript-milestone-subject" title={subject}>{subject}</span> : null}
      {state}
    </>
  );
  if (inline && !children) {
    return <div className="transcript-milestone transcript-milestone-static" data-inline="" data-tone={tone}>{heading}</div>;
  }
  return (
    <details className={className ? `transcript-milestone ${className}` : "transcript-milestone"}
      data-inline={inline ? "" : undefined} data-tone={tone}>
      <summary>{heading}</summary>
      {inline ? <div className="transcript-activity-content">{children}</div> : children}
    </details>
  );
}

function ChangedFiles({ changes, onOpenFile, inline }: { changes: FileChange[]; onOpenFile?: OpenFile; inline?: boolean }) {
  return (
    <div className={inline ? "transcript-activity-files" : "tool-event"}>
      {changes.map((change, index) => (
        <div key={index}>
          {!inline ? <><span className="tool-name">edit</span>{" "}</> : null}
          {onOpenFile ? (
            <button type="button" className="conversation-file-link" onClick={() => onOpenFile(change.path)}>
              {change.path}
            </button>
          ) : change.path}{" "}
          {change.additions ? <span className="ok">+{change.additions}</span> : null}{" "}
          {change.deletions ? <span className="err">−{change.deletions}</span> : null}
        </div>
      ))}
    </div>
  );
}

function ActivityOutput({ text, label = t("完整工具输出") }: { text: string; label?: string }) {
  return <pre className="transcript-tool-output" tabIndex={0} aria-label={label}>{text}</pre>;
}

function isCurrentPlanStep(status: string) {
  return /^in_?progress$/i.test(status);
}

function ActionGroupRow({ group, onOpenFile }: { group: ActionGroup; onOpenFile?: OpenFile }) {
  const { commands, files, searches, approvals, other, states, currentTool, lastSearch } = summarizeActions(group.entries);
  const searching = currentTool?.name === "web_search";
  const searchLabel = searching ? t("正在联网搜索…") : t("联网搜索 {0} 次", searches);
  const completed = states.size === 1 && states.has("completed");
  const featuredTool = currentTool ?? lastSearch;
  const label = [
    searches ? searchLabel : "",
    commands ? t(completed ? "已运行 {0} 条命令" : "命令 {0} 条", commands) : "",
    files ? t("变更 {0} 个文件", files) : "",
    other ? t("工具调用 {0} 次", other) : "",
  ].filter(Boolean).join(" · ");
  return (
    <Milestone className="transcript-action-group" label={label || t("已批准 {0} 项操作", approvals)}
      subject={featuredTool && toolSubject(featuredTool)} view="inline" state={
        <span className="transcript-group-states">
          {!searching && states.has("running") ? <ActivityStatus status="running" /> : null}
          {states.has("failed") ? <ActivityStatus status="failed" /> : null}
          {states.has("interrupted") ? <ActivityStatus status="interrupted" /> : null}
        </span>
      }>
      {group.entries.map((entry) => entry.kind === "approvalReceipt" ? (
        <div className="transcript-approval-receipt" key={entry.seq}>
          {entry.text}{entry.title ? <span>{entry.title}</span> : null}
        </div>
      ) : <ActivityRow key={entry.seq} entry={entry} view="inline" onOpenFile={onOpenFile} />)}
    </Milestone>
  );
}

function ActivityRow({ entry, view, onOpenFile }: {
  entry: ActivityEntry;
  view: TimelineView;
  onOpenFile?: OpenFile;
}) {
  switch (entry.kind) {
    case "tool":
      return <ToolActivity entry={entry} view={view} onOpenFile={onOpenFile} />;
    case "file": {
      const status = entry.status;
      const label = t("文件变更（{0}）", entry.changes.length);
      if (view !== "inline") {
        return <Milestone label={label} view={view}><ChangedFiles changes={entry.changes} onOpenFile={onOpenFile} /></Milestone>;
      }
      return (
        <Milestone label={entry.changes.length ? label : t("变更")} subject={entry.changes[0]?.path} view={view}
          state={status && status !== "completed" ? <ActivityStatus status={status} /> : null}>
          {entry.changes.length || entry.output ? (
            <>
              {entry.changes.length ? <ChangedFiles changes={entry.changes} inline onOpenFile={onOpenFile} /> : null}
              {entry.output ? <ActivityOutput text={entry.output} /> : null}
            </>
          ) : null}
        </Milestone>
      );
    }
    case "plan": {
      const completed = entry.steps.filter((step) => step.status === "completed").length;
      if (view === "inline") {
        const current = entry.inactive ? undefined : entry.steps.find((step) => isCurrentPlanStep(step.status));
        return (
          <Milestone label={t("任务 {0}/{1}", completed, entry.steps.length)} subject={current ? `· ${current.title}` : undefined}
            view={view}>
            <ol className="transcript-activity-plan" role="list">
              {entry.steps.map((step, index) => {
                const status = step.status === "completed" ? "completed"
                  : isCurrentPlanStep(step.status) ? (entry.inactive ? "interrupted" : "running") : "pending";
                return <li key={index}><span>{step.title}</span>
                  {status === "pending" || status === "running" ? (
                    <span className="transcript-milestone-state" data-state={status}>{t(status === "running" ? "进行中" : "待开始")}</span>
                  ) : <ActivityStatus status={status} />}
                </li>;
              })}
            </ol>
          </Milestone>
        );
      }
      return (
        <Milestone label={t("执行计划")} state={<span>{completed}/{entry.steps.length}</span>} view={view}>
          <div className="tool-event">
            <span className="tool-name">plan</span>
            {"\n"}
            {entry.steps.map((step) => {
              const mark = step.status === "completed" ? "✓" : isCurrentPlanStep(step.status) ? "◐" : "○";
              return `${mark} ${step.title}`;
            }).join("\n")}
          </div>
        </Milestone>
      );
    }
  }
}

function ActivityStatus({ status, exitCode }: { status: keyof typeof toolStatusLabels; exitCode?: number }) {
  return (
    <span className="transcript-milestone-state" data-state={status}>
      {t(toolStatusLabels[status])}{status === "failed" && exitCode ? ` · exit ${exitCode}` : null}
    </span>
  );
}

function toolSubject(entry: Extract<ActivityEntry, { kind: "tool" }>) {
  const title = entry.title.trim();
  const label = toolLabels.get(entry.name) ?? entry.name;
  return title && title !== entry.name && t(title) !== t(label) ? title : entry.changes?.[0]?.path;
}

function ToolActivity({ entry, view, onOpenFile }: {
  entry: Extract<ActivityEntry, { kind: "tool" }>;
  view: TimelineView;
  onOpenFile?: OpenFile;
}) {
  const [expanded, setExpanded] = useState(false);
  const label = t(toolLabels.get(entry.name) ?? entry.name);
  if (view === "inline") {
    const changes = entry.changes ?? [];
    const subject = toolSubject(entry);
    // ACP's diff-only output repeats the paths already listed under the tool call.
    const output = changes.length && entry.output.trim() === changes.map(({ path }) => path).join("\n") ? "" : entry.output;
    const fullTitle = subject && (subject.length > 90 || subject.includes("\n")) ? subject : undefined;
    return (
      <Milestone label={label} subject={subject} view={view} state={<ActivityStatus status={entry.status} exitCode={entry.exitCode} />}>
        {changes.length || output || fullTitle ? (
          <>
            {fullTitle ? <pre className="transcript-tool-output">{fullTitle}</pre> : null}
            {changes.length ? <ChangedFiles changes={changes} onOpenFile={onOpenFile} inline /> : null}
            {output ? <ActivityOutput text={output} /> : null}
          </>
        ) : null}
      </Milestone>
    );
  }
  const execution = view === "execution";
  const truncated = entry.output.length > 1400;
  const output = !truncated || expanded ? entry.output
    : execution ? `${entry.output.slice(0, 1400)}\n…` : `…\n${entry.output.slice(-1400)}`;
  const state = <ActivityStatus status={entry.status} />;
  return (
    <Milestone label={label} state={state} view={view}>
      <div className="tool-event">
        <span className="tool-name">{entry.name}</span> {entry.title} {execution ? state : null}
        {output ? <pre className="transcript-tool-output" tabIndex={expanded ? 0 : undefined}
          aria-label={expanded ? t("完整工具输出") : undefined}>{output}</pre> : null}
        {truncated ? <button type="button" className="ghost-button" aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}>{t(expanded ? "收起工具输出" : "查看完整输出")}</button> : null}
      </div>
    </Milestone>
  );
}

function TimelineRow({ entry, view, onOpenFile }: {
  entry: Exclude<TimelineEntry, TimelineMessage>;
  view: TimelineView;
  onOpenFile?: OpenFile;
}) {
  if (entry.kind === "tool" || entry.kind === "file" || entry.kind === "plan") {
    return <ActivityRow entry={entry} view={view} onOpenFile={onOpenFile} />;
  }
  if (entry.kind === "approval") {
    return (
      <div className="event notice">
        <span className="event-time">{clockTime(entry.at)}</span>
        {entry.request.title}
        {entry.request.detail ? <div>{entry.request.detail}</div> : null}
      </div>
    );
  }
  if (view === "inline" && (entry.kind === "error" || entry.kind === "notice")) {
    const text = entry.text.trim();
    const label = text.split("\n", 1)[0];
    return (
      <Milestone label={label} tone={entry.kind} view={view}>
        {text !== label || label.length > 90 ? <ActivityOutput text={text} label={label} /> : null}
      </Milestone>
    );
  }
  return (
    <div className={`event ${entry.kind === "status" ? "dim" : entry.kind}`}>
      <span className="event-time">{clockTime(entry.at)}</span>
      {entry.text}
    </div>
  );
}
