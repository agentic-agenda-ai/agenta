import {
  useCallback, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState,
  type ReactNode, type Ref, type UIEventHandler,
} from "react";
import type { SessionEvent } from "../protocol";
import { copyTextWithFeedback } from "../lib/clipboard";
import { clockTime } from "../lib/format";
import { t } from "../lib/i18n";
import { interfaceLanguage } from "../lib/preferences";
import { buildTimeline, findMessageAnchor, isTimelineMessage, type TimelineEntry, type TimelineMessage } from "../lib/timeline";
import { useApp } from "../state";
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
  events: SessionEvent[] | undefined;
  logRef?: Ref<HTMLDivElement>;
  onScroll?: UIEventHandler<HTMLDivElement>;
  hasFiles?: boolean;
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

function ConversationLog({
  sessionId, events, logRef, onScroll, hasFiles, onEditMessage, onForkMessage, onQuote, targetSeq, targetRequest,
}: SessionConversationProps) {
  const { showExecution, showMessages } = useConversationWorkspace();
  const [showJump, setShowJump] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const rowsRef = useRef<HTMLDivElement>(null);
  const followLatest = useRef(true);
  const { bootstrap, toast } = useApp();
  const language = interfaceLanguage();
  const sessionStatus = bootstrap?.sessions.find((session) => session.id === sessionId)?.status;
  const timeline = useMemo(
    () => buildTimeline(events ?? emptyEvents, showExecution ? "execution" : "conversation", sessionStatus),
    [events, showExecution, language, sessionStatus],
  );
  const anchorSeq = targetSeq === undefined ? undefined : findMessageAnchor(timeline, targetSeq);
  const openFile = hasFiles && window.agenta?.openSessionFile
    ? (path: string) => {
        void window.agenta?.openSessionFile(sessionId, path).catch(() => toast(t("文件不可用"), "error"));
      }
    : undefined;

  useImperativeHandle(logRef, () => scrollRef.current!, []);

  const syncLatest = useCallback(() => {
    const log = scrollRef.current;
    if (!log) return;
    if (followLatest.current) log.scrollTop = log.scrollHeight;
    setShowJump(!isNearLatest(log));
  }, []);

  useLayoutEffect(syncLatest, [syncLatest, timeline]);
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

  return (
    <div className="session-conversation">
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
          {timeline.map((entry) => isTimelineMessage(entry) ? (
            <MessageRow
              key={entry.seq}
              entry={entry}
              sessionId={sessionId}
              isTarget={entry.seq === anchorSeq}
              onOpenFile={openFile}
              onEditMessage={onEditMessage}
              onForkMessage={onForkMessage}
              onQuote={onQuote}
            />
          ) : <TimelineRow key={entry.seq} entry={entry} execution={showExecution} onOpenFile={openFile} />)}
          {timeline.length === 0 ? (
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
  entry, sessionId, isTarget, onOpenFile, onEditMessage, onForkMessage, onQuote,
}: MessageActions & {
  entry: TimelineMessage;
  sessionId: string;
  isTarget: boolean;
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
      <div className="transcript-message-head">
        <span className="event-time">{clockTime(entry.at)}</span>
        <div className="transcript-actions" role="group" aria-label={t("消息操作")}>
          {copyText ? (
            <MessageAction glyph="⧉" label={t("复制消息全文")} onClick={() => void copyTextWithFeedback(copyText, toast)} />
          ) : null}
          <MessageAction
            glyph="↗"
            label={t("复制消息链接")}
            onClick={() => void copyTextWithFeedback(`agenta://session/${encodedSessionId}?seq=${entry.seq}`, toast, "已复制消息链接")}
          />
          {onQuote && copyText ? <MessageAction glyph="❞" label={t("引用消息")} onClick={quote} preserveSelection /> : null}
          {onEditMessage && role === "user" ? (
            <MessageAction glyph="✎" label={t("编辑消息")} onClick={() => onEditMessage(message)} />
          ) : null}
          {onForkMessage && forkSeq !== undefined ? (
            <MessageAction glyph="⑂" label={t("从此消息分叉")}
              onClick={() => onForkMessage({ ...message, seq: forkSeq })} />
          ) : null}
        </div>
      </div>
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
    </article>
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

function Milestone({ label, state, execution, children }: {
  label: string;
  state?: ReactNode;
  execution: boolean;
  children: ReactNode;
}) {
  if (execution) return children;
  return (
    <details className="transcript-milestone">
      <summary><span className="transcript-milestone-label">{label}</span>{state}</summary>
      {children}
    </details>
  );
}

function ActivityRow({ entry, execution, onOpenFile }: {
  entry: ActivityEntry;
  execution: boolean;
  onOpenFile?: OpenFile;
}) {
  switch (entry.kind) {
    case "tool":
      return <ToolActivity entry={entry} execution={execution} />;
    case "file":
      return (
        <Milestone label={t("文件变更（{0}）", entry.changes.length)} execution={execution}>
          <div className="tool-event">
            {entry.changes.map((change, index) => (
              <div key={index}>
                <span className="tool-name">edit</span>{" "}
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
        </Milestone>
      );
    case "plan": {
      const completed = entry.steps.filter((step) => step.status === "completed").length;
      return (
        <Milestone label={t("执行计划")} state={<span>{completed}/{entry.steps.length}</span>} execution={execution}>
          <div className="tool-event">
            <span className="tool-name">plan</span>
            {"\n"}
            {entry.steps.map((step) => {
              const mark = step.status === "completed" ? "✓" : /^in_?progress$/i.test(step.status) ? "◐" : "○";
              return `${mark} ${step.title}`;
            }).join("\n")}
          </div>
        </Milestone>
      );
    }
  }
}

function ToolActivity({ entry, execution }: { entry: Extract<ActivityEntry, { kind: "tool" }>; execution: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const truncated = entry.output.length > 1400;
  const output = !truncated || expanded ? entry.output
    : execution ? `${entry.output.slice(0, 1400)}\n…` : `…\n${entry.output.slice(-1400)}`;
  const state = (
    <span className="transcript-milestone-state" data-state={entry.status}>
      {t(toolStatusLabels[entry.status])}
    </span>
  );
  return (
    <Milestone label={t(toolLabels.get(entry.name) ?? entry.name)} state={state} execution={execution}>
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

function TimelineRow({ entry, execution, onOpenFile }: {
  entry: Exclude<TimelineEntry, TimelineMessage>;
  execution: boolean;
  onOpenFile?: OpenFile;
}) {
  if (entry.kind === "tool" || entry.kind === "file" || entry.kind === "plan") {
    return <ActivityRow entry={entry} execution={execution} onOpenFile={onOpenFile} />;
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
  return (
    <div className={`event ${entry.kind === "status" ? "dim" : entry.kind}`}>
      <span className="event-time">{clockTime(entry.at)}</span>
      {entry.text}
    </div>
  );
}
