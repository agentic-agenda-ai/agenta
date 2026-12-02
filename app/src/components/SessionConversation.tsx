import { t } from "../lib/i18n";
import { useMemo, useState, type Ref, type UIEventHandler } from "react";
import type { SessionEvent } from "../protocol";
import { clockTime } from "../lib/format";
import { interfaceLanguage } from "../lib/preferences";
import { buildTimeline, type TimelineEntry } from "../lib/timeline";
import { useApp } from "../state";
import { Markdown } from "./Markdown";
import "./session-transcript.css";

type SessionConversationProps = {
  sessionId: string;
  events: SessionEvent[] | undefined;
  logRef?: Ref<HTMLDivElement>;
  onScroll?: UIEventHandler<HTMLDivElement>;
  hasFiles?: boolean;
};

const emptyEvents: SessionEvent[] = [];

export function SessionConversation(props: SessionConversationProps) {
  return <ConversationLog key={props.sessionId} {...props} />;
}

function ConversationLog({ sessionId, events, logRef, onScroll, hasFiles }: SessionConversationProps) {
  const [showExecution, setShowExecution] = useState(false);
  const { toast } = useApp();
  const language = interfaceLanguage();
  const timeline = useMemo(
    () => buildTimeline(events ?? emptyEvents, showExecution ? "execution" : "conversation"),
    [events, showExecution, language],
  );
  const openFile = hasFiles && window.agenta?.openSessionFile
    ? (path: string) => {
        void window.agenta?.openSessionFile(sessionId, path).catch(() => toast(t("文件不可用"), "error"));
      }
    : undefined;

  return (
    <div className="session-conversation">
      <div className="session-conversation-toolbar">
        <button
          type="button"
          className="ghost-button"
          aria-expanded={showExecution}
          onClick={() => setShowExecution((current) => !current)}
        >
          {t("执行记录")}<span aria-hidden="true">{showExecution ? " ▾" : " ▸"}</span>
        </button>
      </div>
      <div className="event-log" ref={logRef} onScroll={onScroll}>
        {timeline.map((entry, index) => <TimelineRow key={index} entry={entry} onOpenFile={openFile} />)}
        {timeline.length === 0 ? (
          <div className="event dim">
            {!events ? t("正在读取会话…") : showExecution ? t("还没有执行记录。") : t("还没有对话。")}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function TimelineRow({ entry, onOpenFile }: { entry: TimelineEntry; onOpenFile?: (path: string) => void }) {
  switch (entry.kind) {
    case "tool": {
      const output = entry.output.length > 1400
        ? `${entry.output.slice(0, 1400)}\n…`
        : entry.output;
      return (
        <div className="tool-event">
          <span className="tool-name">{entry.name}</span> {entry.title}
          {output ? (
            <>
              {"\n"}
              <span className={entry.status === "completed" ? "ok" : "warn"}>{output}</span>
            </>
          ) : null}
        </div>
      );
    }
    case "file":
      return (
        <div className="tool-event">
          {entry.changes.map((change) => (
            <div key={change.path}>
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
      );
    case "plan":
      return (
        <div className="tool-event">
          <span className="tool-name">plan</span>
          {"\n"}
          {entry.steps.map((step) => `${step.status === "completed" ? "✓" : "○"} ${step.title}`).join("\n")}
        </div>
      );
    case "proposedPlan":
      return (
        <div className="event assistant">
          <span className="event-time">{clockTime(entry.at)}</span>
          <section className="conversation-proposed-plan" aria-label={t("建议计划")}>
            <div className="conversation-plan-label">{t("建议计划")}</div>
            <Markdown text={entry.text} onOpenFile={onOpenFile} />
          </section>
        </div>
      );
    case "approval":
      return (
        <div className="event notice">
          <span className="event-time">{clockTime(entry.at)}</span>
          {entry.request.title}
          {entry.request.detail ? <div>{entry.request.detail}</div> : null}
        </div>
      );
    case "user":
      return (
        <div className="event user">
          <span className="event-time">{clockTime(entry.at)}</span>
          {entry.text ? <span className="user-message">{entry.text}</span> : null}
          {entry.attachments.length ? (
            <div className="transcript-attachments" aria-label={t("附件")}>
              {entry.attachments.map((name, index) => <span className="chip dim" key={index}>{name}</span>)}
            </div>
          ) : null}
        </div>
      );
    default:
      return (
        <div className={`event ${entry.kind === "status" ? "dim" : entry.kind}`}>
          <span className="event-time">{clockTime(entry.at)}</span>
          {entry.kind === "assistant" ? <Markdown text={entry.text} onOpenFile={onOpenFile} /> : entry.text}
        </div>
      );
  }
}
