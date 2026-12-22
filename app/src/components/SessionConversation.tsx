import { MessageSelectionToolbar } from "./MessageSelectionToolbar";
import { extractCleanSelectionText } from "../lib/katex-copy";
import { DocumentSession } from "./MarkdownImage";
import {
  ArrowDownIcon,
  ArrowRightLeftIcon,
  BookOpenIcon,
  CheckIcon,
  ChevronRightIcon,
  Clock3Icon,
  CopyIcon,
  GitForkIcon,
  HelpCircleIcon,
  InfoIcon,
  LinkIcon,
  PencilIcon,
  QuoteIcon,
  TriangleAlertIcon,
} from "lucide-react";
import {
  memo,
  use,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type Ref,
  type RefObject,
  type UIEventHandler,
} from "react";
import type { Session, SessionEvent } from "../protocol";
import { copyTextWithFeedback } from "../lib/clipboard";
import { conversationRecovery } from "../lib/conversationRecovery";
import { conversationTurns, type ConversationTurn } from "../lib/conversationTurns";
import type { SkillLinks } from "./ConversationSkillLink";
import { useSkillInspector } from "./ConversationSkillDialog";
import { useConversationSkills } from "./useConversationSkills";
import {
  captureConversationScroll, getConversationScrollPosition, restoreConversationScroll, saveConversationScrollPosition,
} from "../lib/conversation-scroll";
import type { HistoryTarget } from "../lib/historyPage";
import { clockTime } from "../lib/format";
import { t } from "../lib/i18n";
import { formatMemoryScopeSummary, memoryModeLabel, memoryScopeLabels } from "../lib/memoryContext";
import { interfaceLanguage } from "../lib/preferences";
import { restoreUnsentDraft } from "../lib/conversation-drafts";
import {
  matchedOptimisticIds,
  preSendFailure,
  reconcileOptimisticMessages,
  removeOptimisticMessage,
  retryOptimisticMessage,
  useOptimisticMessages,
  type OptimisticMessage,
} from "../lib/optimisticSend";
import {
  buildTimeline,
  compactInlineActivity,
  describeTurnWork,
  findMessageAnchor,
  formatWorkElapsed,
  formatWorkSummary,
  groupTurnWork,
  isTimelineMessage,
  isWorkIssue,
  longRunningCommandLabel,
  messageTimeMarkers,
  oldestRunningCommand,
  sessionWorkProgress,
  summarizeActions,
  summarizeWorkEntries,
  type ActionGroup,
  type CompactEntry,
  type DisplayEntry,
  type FileChange,
  type InlineEntry,
  type QuestionEntry,
  type TimelineEntry,
  type TimelineMessage,
  type TimelineView,
  type TurnWork,
  type WorkAction,
} from "../lib/timeline";
import { useApp } from "../state";
import { findPendingQuestion, isBlockingQuestion, requestQuestionFocus } from "./conversation-composer-state";
import { useConversationWorkspace } from "./ConversationArtifacts";
import { Markdown } from "./Markdown";
import { SessionTranscriptAttachment } from "./SessionTranscriptAttachment";
import { ProposedPlanCard } from "./chat/ProposedPlanCard";
import { TurnNavigator } from "./chat/TurnNavigator";
import { useActiveTurn } from "./chat/useActiveTurn";
import {
  WorkLogGroupState, WorkLogToolContext, WorkLogToolInput, WorkLogToolOutcome, WorkLogToolOutput,
  WorkLogToolRow, toolStatusLabels, workToolIcon,
} from "./chat/WorkLog";
import { useWorkClock } from "./chat/WorkLogToolClock";
import { Spinner } from "./t3-ui/spinner";
import "./session-transcript.css";
import "./chat/WorkLogTool.css";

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
  preview?: boolean;
  openPreviewFile?: ReturnType<typeof useConversationWorkspace>["openFile"];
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
const toolLabels = new Map([
  ["bash", "命令执行"],
  ["command", "命令执行"],
  ["exec", "命令执行"],
  ["read", "读取文件"],
  ["files/read", "读取文件"],
  ["edit", "编辑文件"],
  ["write", "写入文件"],
  ["apply_patch", "修改文件"],
  ["delete", "删除文件"],
  ["move", "移动文件"],
  ["search", "搜索内容"],
  ["grep", "搜索内容"],
  ["glob", "查找文件"],
  ["fetch", "获取网页"],
  ["web_search", "联网搜索"],
  ["think", "思考"],
  ["tool", "工具调用"],
]);

function isNearLatest(log: HTMLDivElement) {
  return log.scrollHeight - log.scrollTop - log.clientHeight < 40;
}

export const SessionConversation = memo(function SessionConversation(props: SessionConversationProps) {
  // A member preview can be nested inside a different session's workspace.
  return <DocumentSession.Provider value={props.sessionId}>
    {props.preview ? <ConversationLog key={props.sessionId} {...props}
      pendingSendAt={undefined} onEditMessage={undefined} onForkMessage={undefined} />
      : <WorkspaceConversation {...props} />}
  </DocumentSession.Provider>;
});

function WorkspaceConversation(props: SessionConversationProps) {
  const workspace = useConversationWorkspace();
  return <ConversationLog key={props.sessionId} {...props} workspace={workspace} />;
}

export function SessionWorkProgress({ startedAt }: { startedAt?: number }) {
  const now = useWorkClock(startedAt);

  return (
    <div className="transcript-working" role="timer">
      <Spinner size="xs" className="text-primary" aria-hidden="true" />
      <span className="todo-status-dot sr-only" aria-hidden="true" />
      <span className="live-tool-shine">
        {startedAt === undefined
          ? t("Agent 正在运行…")
          : t("已工作 {0}", formatWorkElapsed(startedAt, now))}
      </span>
    </div>
  );
}

function entryContainsAnchor(entry: CompactEntry | TurnWork, anchorSeq: number): boolean {
  if (entry.kind === "finishedWork" || entry.kind === "turnWork") {
    return entry.entries.some((inner) => entryContainsAnchor(inner, anchorSeq));
  }
  if (entry.kind === "actions") {
    return entry.entries.some((inner) => inner.seq === anchorSeq);
  }
  if (entry.kind !== "reasoning" && isTimelineMessage(entry)) {
    return (
      entry.seq === anchorSeq ||
      (entry.kind === "assistant" && entry.sourceSeqs.includes(anchorSeq))
    );
  }
  return entry.seq === anchorSeq;
}

function isSearchableWorkMessage(entry: InlineEntry) {
  return entry.kind !== "actions" && entry.kind !== "reasoning" && isTimelineMessage(entry);
}

function collapsedMessageAnchors(entries: readonly InlineEntry[]): ReactNode {
  const seqs: number[] = [];
  for (const item of entries) {
    if (isSearchableWorkMessage(item)) {
      seqs.push(item.seq);
    }
  }
  if (!seqs.length) return null;
  return seqs.map((seq) => (
    <span
      key={`anchor-${seq}`}
      className="transcript-message"
      data-message-seq={seq}
      hidden
      style={{ display: "none" }}
    />
  ));
}

type SessionTurnNavigatorProps = {
  jumpRef: Ref<(seq: number) => void>;
  turns: readonly ConversationTurn[];
  scrollRef: RefObject<HTMLDivElement | null>;
  contentRef: RefObject<HTMLDivElement | null>;
  latestToken: number;
  onJump: (log: HTMLElement) => void;
};

const SessionTurnNavigator = memo(function SessionTurnNavigator(props: SessionTurnNavigatorProps) {
  const { activeSeq, jumpToTurn } = useActiveTurn(props);
  useImperativeHandle(props.jumpRef, () => jumpToTurn, [jumpToTurn]);
  const { turns } = props;
  if (turns.length < 2) return null;
  return <TurnNavigator turns={turns} activeSeq={activeSeq} onJump={jumpToTurn} />;
});

const ConversationLog = memo(function ConversationLog({
  sessionId,
  session: selectedSession,
  preview = false,
  openPreviewFile,
  workspace,
  events,
  pendingSendAt,
  workProgressEnabled = true,
  logRef,
  onScroll,
  onEditMessage,
  onForkMessage,
  onQuote,
  targetSeq,
  targetRequest,
}: SessionConversationProps & { workspace?: ReturnType<typeof useConversationWorkspace> }) {
  const { inlineActivity, showExecution, showMessages, finding } = workspace ?? {};
  const view: TimelineView = showExecution ? "execution" : preview || inlineActivity ? "inline" : "conversation";
  const [showJump, setShowJump] = useState(false);
  const [latestJumpToken, setLatestJumpToken] = useState(0);
  const scrollRef = useRef<HTMLDivElement>(null);
  const rowsRef = useRef<HTMLDivElement>(null);
  const followLatest = useRef(true);
  const followedTop = useRef<number | null>(null);
  // A turn jump pauses follow so streaming appends cannot pull the reader away.
  const pausedScrollTop = useRef<number | null>(null);
  const scrollKey = `${preview ? "preview:" : ""}${sessionId}:${view}`;
  const restoredScrollKey = useRef<string | undefined>(undefined);
  const saveScrollFrame = useRef(0);
  const { bootstrap, connection, toast, historyStart, loadOlder } = useApp();
  const openFile = preview ? openPreviewFile : workspace?.openFile;
  const language = interfaceLanguage();
  const session = selectedSession ?? bootstrap?.sessions.find((entry) => entry.id === sessionId);
  const sessionStatus =
    view === "inline" && (events?.at(-1)?.seq ?? 0) > (session?.eventCount ?? 0)
      ? undefined
      : session?.status;
  // Pre-send failures belong to the composer. The event remains in persisted history.
  const transcriptEvents = useMemo(
    () => events?.filter((event) => !preSendFailure(event)) ?? emptyEvents,
    [events],
  );
  const timeline = useMemo(
    () => buildTimeline(transcriptEvents, view, sessionStatus, !preview && connection === "online"),
    [transcriptEvents, view, language, sessionStatus, connection, preview],
  );
  const turnNavAvailable = !preview && view !== "execution";
  const turns = useMemo(
    () => (turnNavAvailable ? conversationTurns(timeline) : []),
    [timeline, turnNavAvailable],
  );
  const showTurnNav = turnNavAvailable && turns.length >= 2;
  const rows = useMemo(
    () => (view === "inline" ? compactInlineActivity(timeline, transcriptEvents, sessionStatus) : timeline),
    [transcriptEvents, timeline, view, sessionStatus],
  );
  const visibleTimes = useMemo(
    () => (view === "inline" ? messageTimeMarkers(timeline) : undefined),
    [timeline, view],
  );
  const optimisticMessages = useOptimisticMessages(preview ? undefined : sessionId);
  const catalog = useConversationSkills({
    session,
    agent: bootstrap?.agents.find((agent) => agent.id === session?.agentId),
    enabled: Boolean(session && session.status !== "archived") && (
      rows.some((entry) => (entry.kind === "user" || entry.kind === "assistant" || entry.kind === "reasoning")
        && (entry.text.includes("$") || entry.text.includes("SKILL.md")))
      || optimisticMessages.some((entry) => entry.text.includes("$"))
    ),
  });
  const { links: skillLinks, dialog: skillDialog } = useSkillInspector(catalog, undefined, openFile);
  const unmatchedOptimistic = useMemo(() => {
    if (!optimisticMessages.length) return [];
    const matched = matchedOptimisticIds(optimisticMessages, events ?? emptyEvents);
    return matched.size ? optimisticMessages.filter((entry) => !matched.has(entry.id)) : [...optimisticMessages];
  }, [events, optimisticMessages]);
  useEffect(() => {
    if (events?.length && optimisticMessages.length) {
      reconcileOptimisticMessages(sessionId, events);
    }
  }, [events, optimisticMessages.length, sessionId]);
  const effectivePendingSendAt =
    pendingSendAt ??
    (unmatchedOptimistic[0] ? Date.parse(unmatchedOptimistic[0].createdAt) : undefined);
  const work = useMemo(() => {
    if (!workProgressEnabled || view !== "inline" || connection !== "online") return;
    const history = events ?? emptyEvents;
    const progress = sessionWorkProgress(history, session, effectivePendingSendAt);
    if (!progress || !session) return progress;
    const question = findPendingQuestion(history, session);
    const waitingForAnswer =
      question && isBlockingQuestion(question) &&
      (progress.beforeSeq === undefined ? session.status === "running" : question.seq >= progress.beforeSeq);
    const recovery = conversationRecovery(session, history)?.kind;
    if (waitingForAnswer || recovery === "stopping" || recovery === "scheduled" || recovery === "continuing") return;
    return progress;
  }, [connection, effectivePendingSendAt, events, session, view, workProgressEnabled]);
  const displayRows: readonly DisplayEntry[] = useMemo(
    () => (view === "inline" ? groupTurnWork(rows, work?.beforeSeq) : rows),
    [rows, view, work?.beforeSeq],
  );
  const anchorSeq = targetSeq === undefined ? undefined : findMessageAnchor(timeline, targetSeq);
  const hydrated = events !== undefined;

  useImperativeHandle(logRef, () => scrollRef.current!, []);

  const syncLatest = useCallback(() => {
    const log = scrollRef.current;
    if (!log?.clientHeight) return;
    if (restoredScrollKey.current !== scrollKey) {
      if (!hydrated) return;
      const previous = getConversationScrollPosition(scrollKey);
      restoredScrollKey.current = scrollKey;
      pausedScrollTop.current = null;
      followLatest.current = previous?.following ?? true;
      if (previous) {
        restoreConversationScroll(log, previous);
        if (!previous.following) pausedScrollTop.current = log.scrollTop;
      }
    }
    if (followLatest.current) {
      log.scrollTop = log.scrollHeight;
      followedTop.current = log.scrollTop;
    }
    if (pausedScrollTop.current === null) followLatest.current = isNearLatest(log);
    setShowJump(!followLatest.current);
  }, [hydrated, scrollKey]);

  const handleTurnJump = useCallback((log: HTMLElement) => {
    pausedScrollTop.current = log.scrollTop;
    followLatest.current = false;
    setShowJump(true);
    saveConversationScrollPosition(scrollKey, captureConversationScroll(log, false));
  }, [scrollKey]);

  const jumpToPrompt = useRef<((seq: number) => void) | null>(null);
  const firstSeq = historyStart?.[sessionId] ?? 1;
  const [paging, setPaging] = useState(false);
  const prepend = useRef<{
    key: string;
    start: number;
    height: number;
    position: ReturnType<typeof captureConversationScroll>;
  } | null>(null);
  const fetchEarlier = useCallback(async (target?: HistoryTarget) => {
    setPaging(true);
    try {
      await loadOlder(sessionId, firstSeq, target);
    } catch {
      // RPC has already reported the error. Keep the cursor available for retry.
      prepend.current = null;
    } finally {
      setPaging(false);
    }
  }, [loadOlder, sessionId, firstSeq]);

  useEffect(() => {
    if (firstSeq <= 1 || connection !== "online") return;
    if (finding) void fetchEarlier(1);
    else if (targetSeq && targetSeq < firstSeq) void fetchEarlier(targetSeq);
  }, [connection, firstSeq, finding, targetSeq, targetRequest, fetchEarlier]);

  useLayoutEffect(() => {
    const saved = prepend.current;
    const log = scrollRef.current;
    if (!saved) return;
    if (!log || saved.key !== scrollKey || finding) {
      prepend.current = null;
      return;
    }
    if (saved.start === firstSeq) return;
    prepend.current = null;
    if (Math.abs(log.scrollTop - saved.position.scrollTop) > 2) return;
    if (turnNavAvailable) {
      // A single page can contain several prompts. Land on the nearest older one.
      const previous = turns.filter(turn => turn.seq < saved.start).at(-1);
      if (previous && jumpToPrompt.current) {
        jumpToPrompt.current(previous.seq);
        return;
      }
      log.scrollTop = 0;
    } else if (saved.position.anchor) restoreConversationScroll(log, saved.position);
    else log.scrollTop += log.scrollHeight - saved.height;
    handleTurnJump(log);
  }, [firstSeq, scrollKey, finding, turnNavAvailable, turns, handleTurnJump]);

  useLayoutEffect(syncLatest, [syncLatest, displayRows, unmatchedOptimistic, work]);
  useLayoutEffect(() => {
    const observer = new ResizeObserver(syncLatest);
    if (scrollRef.current) observer.observe(scrollRef.current);
    if (rowsRef.current) observer.observe(rowsRef.current);
    return () => observer.disconnect();
  }, [syncLatest]);
  useLayoutEffect(() => {
    const log = scrollRef.current;
    return () => {
      cancelAnimationFrame(saveScrollFrame.current);
      // A tab switch can unmount the log before the browser dispatches scroll.
      if (log?.clientHeight && restoredScrollKey.current === scrollKey) {
        saveConversationScrollPosition(scrollKey, captureConversationScroll(log, pausedScrollTop.current === null && isNearLatest(log)));
      }
    };
  }, [scrollKey]);

  useLayoutEffect(() => {
    if (anchorSeq === undefined) return;
    showMessages?.();
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      const log = scrollRef.current;
      const row = log?.querySelector<HTMLElement>(`[data-message-seq="${anchorSeq}"]`);
      if (!log || !row) return;
      followLatest.current = false;
      const workGroup = row.closest<HTMLDetailsElement>(
        "details.transcript-finished-work, details.transcript-turn-rollup",
      );
      if (workGroup) workGroup.open = true;
      log.scrollTop += row.getBoundingClientRect().top - log.getBoundingClientRect().top - 10;
      row.focus({ preventScroll: true });
      setShowJump(!isNearLatest(log));
    });
    return () => {
      cancelled = true;
    };
  }, [anchorSeq, targetSeq, targetRequest, showMessages]);

  function jumpToLatest() {
    prepend.current = null;
    pausedScrollTop.current = null;
    followLatest.current = true;
    syncLatest();
    setLatestJumpToken((value) => value + 1);
    scrollRef.current?.focus({ preventScroll: true });
  }

  const workActive = Boolean(work);
  const toolContext = useMemo(() => ({
    active: workActive,
    copy: (text: string) => void copyTextWithFeedback(text, toast),
  }), [toast, workActive]);
  const renderRow = useCallback(
    (entry: CompactEntry): ReactNode => {
      if (entry.kind === "finishedWork") {
        const label = t("已工作 {0}", entry.elapsed);
        const summaryText = formatWorkSummary(summarizeWorkEntries(entry.entries), language === "en");
        const forceOpen = anchorSeq !== undefined && entryContainsAnchor(entry, anchorSeq);
        return (
          <FinishedWorkRow
            key={entry.seq}
            label={label}
            summaryText={summaryText}
            entries={entry.entries}
            forceOpen={forceOpen}
            searching={finding}
            renderEntry={renderRow}
          />
        );
      }
      if (entry.kind === "actions") {
        return <ActionRows key={entry.seq} group={entry} onOpenFile={openFile} />;
      }
      if (entry.kind === "modelHandoff") {
        const label = t("上下文交接 · {0} → {1}", entry.from, entry.to);
        return (
          <div
            key={`model-handoff-${entry.seq}`}
            className="transcript-milestone transcript-milestone-static"
            data-model-handoff=""
          >
            <span className="transcript-milestone-icon">
              <ArrowRightLeftIcon className="size-3.5" aria-hidden="true" />
            </span>
            <span className="transcript-milestone-label" data-tooltip={label}>{label}</span>
          </div>
        );
      }
      if (entry.kind === "question") {
        return (
          <QuestionRow
            key={entry.seq}
            entry={entry}
            sessionId={sessionId}
            skillLinks={skillLinks}
            onOpenFile={openFile}
          />
        );
      }
      if (entry.kind === "reasoning") {
        const live = entry.status === "running" && workActive;
        const label = t(live ? "思考中…" : "思考过程");
        const headline = entry.text.trimStart().split("\n", 1)[0].replace(/^\*\*(.+)\*\*$/, "$1");
        return (
          <Milestone
            key={entry.seq}
            className="transcript-reasoning"
            iconName="reasoning"
            label={label}
            subject={headline}
            view="inline"
            live={live}
            renderBody={() => <Markdown skillLinks={skillLinks} text={entry.text} onOpenFile={openFile} streaming={live} />}
          />
        );
      }
      return isTimelineMessage(entry) ? (
        <MessageRow
          key={entry.seq}
          entry={entry}
          skillLinks={skillLinks}
          streaming={entry.kind === "assistant" && entry.finalSeq === undefined && !entry.midTurnAsync && workActive}
          sessionId={sessionId}
          preview={preview}
          isTarget={entry.seq === anchorSeq}
          showTime={visibleTimes?.has(entry.seq) ?? true}
          onOpenFile={openFile}
          onEditMessage={onEditMessage}
          onForkMessage={onForkMessage}
          onQuote={onQuote}
        />
      ) : (
        <TimelineRow key={entry.seq} entry={entry} view={view} onOpenFile={openFile} />
      );
    },
    [anchorSeq, finding, language, onEditMessage, onForkMessage, onQuote, openFile, preview, sessionId, skillLinks, view, visibleTimes, workActive],
  );

  const renderDisplayRow = useCallback(
    (entry: DisplayEntry): ReactNode => {
      if (entry.kind === "turnWork" || entry.kind === "actions") {
        const forceOpen = anchorSeq !== undefined && entryContainsAnchor(entry, anchorSeq);
        return (
          <TurnWorkRow
            key={entry.seq}
            entry={entry.kind === "actions" ? describeTurnWork([entry], false) : entry}
            english={language === "en"}
            forceOpen={forceOpen}
            searching={finding}
            onOpenFile={openFile}
            renderInner={renderRow}
          />
        );
      }
      return renderRow(entry);
    },
    [anchorSeq, finding, language, openFile, renderRow],
  );

  const renderedDisplayRows = useMemo(
    () => displayRows.map(renderDisplayRow),
    [displayRows, renderDisplayRow],
  );
  const renderedRows = [...renderedDisplayRows];
  const hasUnmatchedOptimistic = unmatchedOptimistic.length > 0;
  for (const pendingMessage of unmatchedOptimistic) {
    renderedRows.push(
      <OptimisticMessageRow
        key={pendingMessage.id}
        entry={pendingMessage}
        skillLinks={skillLinks}
        onOpenFile={openFile}
      />,
    );
  }
  if (work) {
    const beforeSeq = work.beforeSeq ?? Infinity;
    const index =
      work.beforeSeq === undefined && hasUnmatchedOptimistic
        ? renderedRows.length
        : displayRows.findIndex((row) => row.seq >= beforeSeq);
    renderedRows.splice(
      index < 0 ? renderedRows.length : index,
      0,
      <SessionWorkProgress key="working" startedAt={work.startedAt} />,
    );
  }

  return (
    <div className={preview ? "session-conversation t3-chat-scope" : "session-conversation"}
      data-inline={view === "inline" ? "" : undefined} data-preview={preview ? "" : undefined}
      data-turn-nav={showTurnNav ? "" : undefined}>
      <div
        className="event-log"
        onClickCapture={(event) => {
          // Expanding work can add several screens. Keep the summary in view
          // until the reader scrolls back to the end or collapses it.
          if (!(event.target instanceof Element)) return;
          const details = event.target.closest("details.transcript-finished-work > summary, details.transcript-milestone > summary, details.memory-context-strip > summary")?.parentElement;
          if (details instanceof HTMLDetailsElement && !details.open) followLatest.current = false;
          if (event.target.closest(".work-tool-expand, .work-tool-issues-toggle")) followLatest.current = false;
        }}
        ref={scrollRef}
        role="region"
        aria-label={t("会话时间线")}
        tabIndex={0}
        onScroll={(event) => {
          const log = event.currentTarget;
          const pausedAt = pausedScrollTop.current;
          if (pausedAt !== null && Math.abs(log.scrollTop - pausedAt) > 1) pausedScrollTop.current = null;
          // The composer can resize before the scroll event from restoring the bottom
          // arrives. Keep following if the scroll position itself hasn't changed.
          const restoredBottom = followLatest.current && followedTop.current === log.scrollTop;
          followLatest.current = pausedScrollTop.current === null && (restoredBottom || isNearLatest(log));
          followedTop.current = followLatest.current ? log.scrollTop : null;
          setShowJump(!followLatest.current);
          cancelAnimationFrame(saveScrollFrame.current);
          if (restoredScrollKey.current === scrollKey && log.clientHeight) {
            saveConversationScrollPosition(scrollKey, { scrollTop: log.scrollTop, following: followLatest.current });
            saveScrollFrame.current = requestAnimationFrame(() => {
              if (log.clientHeight) saveConversationScrollPosition(scrollKey, captureConversationScroll(log, followLatest.current));
            });
          }
          onScroll?.(event);
        }}
      >
        <div className="transcript-rows chat-content-lane" ref={rowsRef}>
          {firstSeq > 1 && (
            <div className="transcript-history" aria-busy={paging}>
              <button type="button" disabled={paging || connection !== "online"} onClick={() => {
                const log = scrollRef.current;
                if (log) {
                  prepend.current = { key: scrollKey, start: firstSeq, height: log.scrollHeight, position: captureConversationScroll(log, false) };
                  handleTurnJump(log);
                }
                void fetchEarlier(turnNavAvailable ? "turn" : undefined);
              }}>{paging ? t("正在读取会话…") : turnNavAvailable ? t("加载上一轮") : t("加载更早的消息")}</button>
              {!paging && <button type="button" disabled={connection !== "online"} onClick={() => void fetchEarlier(1)}>
                {t("加载全部轮次")}
              </button>}
            </div>
          )}
          <WorkLogToolContext value={toolContext}>{renderedRows}</WorkLogToolContext>
          {renderedRows.length === 0 ? (
            <div className="event dim">
              {!events ? t("正在读取会话…") : showExecution ? t("还没有执行记录。") : t("还没有对话。")}
            </div>
          ) : null}
        </div>
      </div>
      {!preview && <MessageSelectionToolbar key={scrollKey} scrollRef={scrollRef} onQuote={onQuote} />}
      {turns.length > 0 ? (
        <SessionTurnNavigator
          key={scrollKey}
          jumpRef={jumpToPrompt}
          turns={turns}
          scrollRef={scrollRef}
          contentRef={rowsRef}
          latestToken={latestJumpToken}
          onJump={handleTurnJump}
        />
      ) : null}
      {skillDialog}
      {showJump ? (
        <button type="button" className="transcript-jump" onClick={jumpToLatest}>
          <ArrowDownIcon className="size-3.5" aria-hidden="true" />
          <span>{t("跳转到最新消息")}</span>
        </button>
      ) : null}
    </div>
  );
});

const MessageRow = memo(function MessageRow({
  entry,
  skillLinks,
  sessionId,
  preview,
  isTarget,
  showTime,
  streaming,
  onOpenFile,
  onEditMessage,
  onForkMessage,
  onQuote,
}: MessageActions & {
  entry: TimelineMessage;
  skillLinks: SkillLinks;
  sessionId: string;
  preview: boolean;
  isTarget: boolean;
  showTime: boolean;
  streaming: boolean;
  onOpenFile?: OpenFile;
}) {
  const { toast } = useApp();
  const body = useRef<HTMLDivElement>(null);
  const role = entry.kind === "user" ? "user" : "assistant";
  const forkSeq = entry.kind === "assistant" ? entry.finalSeq : undefined;
  const encodedSessionId = encodeURIComponent(sessionId);
  const copyText =
    (entry.kind === "user" && entry.questionAnswer?.answer) ||
    entry.text ||
    (entry.kind === "user" ? entry.attachments.map((file) => file.name).join("\n") : "");
  const qa = entry.kind === "user" ? entry.questionAnswer : undefined;
  const message: SessionConversationMessage = {
    sessionId,
    seq: entry.seq,
    text: entry.text,
    role,
    createdAt: entry.at,
  };

  function quote() {
    const selection = window.getSelection();
    const selected = selection && body.current ? extractCleanSelectionText(selection, body.current) : "";
    onQuote?.(selected.trim() ? selected : copyText, entry.seq);
  }

  return (
    <article
      className={`event ${role} transcript-message`}
      id={`${preview ? "preview-" : ""}session-${encodedSessionId}-message-${entry.seq}`}
      data-message-seq={entry.seq}
      data-timeline-row-id={`msg-${entry.seq}`}
      data-target={isTarget ? "" : undefined}
      data-interrupted={entry.kind === "assistant" && entry.interrupted ? "" : undefined}
      tabIndex={-1}
    >
      {entry.kind === "user" ? (
        <>
          {qa ? (
            <div className="qa-answer-card">
              <details className="qa-question-fold">
                <summary>
                  <HelpCircleIcon className="size-3.5" aria-hidden="true" />
                  <span className="qa-question-label">{t("回答了提问")}</span>
                  <ChevronRightIcon className="qa-question-toggle size-3.5" aria-hidden="true" />
                </summary>
                <div className="qa-question-full question-markdown" dir="auto">
                  <Markdown skillLinks={skillLinks} text={qa.question} onOpenFile={onOpenFile} />
                </div>
              </details>
              <div className="qa-answer-body" ref={body} data-quotable-message-seq={entry.seq} data-thread-find-text="true">
                <Markdown skillLinks={skillLinks} text={qa.answer} onOpenFile={onOpenFile} />
              </div>
            </div>
          ) : entry.text ? (
            <div className="user-message" ref={body} data-quotable-message-seq={entry.seq} data-thread-find-text="true">
              <Markdown skillLinks={skillLinks} text={entry.text} onOpenFile={onOpenFile} />
            </div>
          ) : null}
          {entry.attachments.length ? (
            <div className="transcript-attachments" role="group" aria-label={t("附件")}>
              {entry.attachments.map((attachment) => (
                <SessionTranscriptAttachment
                  key={attachment.index}
                  sessionId={sessionId}
                  seq={entry.seq}
                  attachment={attachment}
                />
              ))}
            </div>
          ) : null}
        </>
      ) : (
        <div className="transcript-message-body" ref={body} data-quotable-message-seq={entry.seq} data-thread-find-text="true">
          {entry.kind === "proposedPlan" ? (
            <ProposedPlanCard text={entry.text} onOpenFile={onOpenFile} />
          ) : (
            <Markdown skillLinks={skillLinks} text={entry.text} onOpenFile={onOpenFile} streaming={streaming} />
          )}
        </div>
      )}
      <footer className="transcript-message-footer" data-thread-find-ignore="true">
        {entry.kind === "assistant" && entry.interrupted ? (
          <span className="transcript-interrupted-badge" data-tooltip={t("上轮输出在后台重启或中断时被截断")}>
            {t("输出已中断")}
          </span>
        ) : null}
        {showTime ? (
          <time className="event-time" dateTime={entry.at}>
            {clockTime(entry.at)}
          </time>
        ) : null}
        <div className="transcript-actions" role="group" aria-label={t("消息操作")}>
          {copyText ? (
            <MessageAction
              icon={<CopyIcon className="size-3.5" aria-hidden="true" />}
              label={t("复制消息全文")}
              onClick={() => void copyTextWithFeedback(copyText, toast)}
            />
          ) : null}
          {onForkMessage && forkSeq !== undefined ? (
            <MessageAction
              icon={<GitForkIcon className="size-3.5" aria-hidden="true" />}
              label={t("从此消息分叉")}
              onClick={() => onForkMessage({ ...message, seq: forkSeq })}
            />
          ) : null}
          {onQuote && copyText ? (
            <MessageAction
              icon={<QuoteIcon className="size-3.5" aria-hidden="true" />}
              label={t("引用消息")}
              onClick={quote}
              preserveSelection
            />
          ) : null}
          {onEditMessage && role === "user" && !qa ? (
            <MessageAction
              icon={<PencilIcon className="size-3.5" aria-hidden="true" />}
              label={t("编辑消息")}
              onClick={() => onEditMessage(message)}
            />
          ) : null}
          <MessageAction
            icon={<LinkIcon className="size-3.5" aria-hidden="true" />}
            label={t("复制消息链接")}
            onClick={() =>
              void copyTextWithFeedback(
                `agenta://session/${encodedSessionId}?seq=${entry.seq}`,
                toast,
                "已复制消息链接",
              )
            }
          />
        </div>
      </footer>
    </article>
  );
});

const OptimisticMessageRow = memo(function OptimisticMessageRow({
  entry, skillLinks, onOpenFile,
}: { entry: OptimisticMessage; skillLinks: SkillLinks; onOpenFile?: OpenFile }) {
  const { toast } = useApp();
  const failed = entry.status === "failed";
  return (
    <article
      className={`event user transcript-message user is-optimistic${failed ? " is-failed" : ""}`}
      aria-label={t(failed ? "发送失败" : "发送中…")}
    >
      {entry.text ? (
        <div className="user-message">
          <Markdown skillLinks={skillLinks} text={entry.text} onOpenFile={onOpenFile} />
        </div>
      ) : null}
      {entry.attachments.length ? (
        <div className="transcript-attachments" role="group" aria-label={t("附件")}>
          {entry.attachments.map((attachment, index) => (
            <div
              className={`transcript-attachment${attachment.previewUrl ? " is-image" : ""}`}
              key={`${index}-${attachment.name}`}
            >
              {attachment.previewUrl ? (
                <div className="transcript-attachment-card">
                  <img
                    className="transcript-attachment-card-img"
                    src={attachment.previewUrl}
                    alt={attachment.name}
                  />
                </div>
              ) : (
                <span className="transcript-attachment-name" data-tooltip={attachment.name} data-tooltip-overflow="">
                  {attachment.name}
                </span>
              )}
            </div>
          ))}
        </div>
      ) : null}
      {failed && entry.error ? (
        <div className="transcript-optimistic-error" role="status">
          {entry.error}
        </div>
      ) : null}
      <footer className="transcript-message-footer" aria-hidden={failed ? undefined : true}>
        <span className={`transcript-sending-label${failed ? " is-failed" : ""}`}>
          {t(failed ? "发送失败" : "发送中…")}
        </span>
        {failed ? (
          <div className="transcript-optimistic-actions">
            <button
              type="button"
              className="ghost-button transcript-optimistic-btn"
              onClick={() => void retryOptimisticMessage(entry.sessionId, entry.id)}
            >
              {t("重试")}
            </button>
            {entry.draftKey && entry.draftSnapshot ? (
              <button
                type="button"
                className="ghost-button transcript-optimistic-btn"
                onClick={() => {
                  if (!restoreUnsentDraft(entry.draftKey!, entry.draftSnapshot!, "replace")) {
                    toast(t("请先腾出草稿或暂存位置，再恢复旧消息。"), "error");
                    return;
                  }
                  removeOptimisticMessage(entry.sessionId, entry.id);
                }}
              >
                {t("放回输入框")}
              </button>
            ) : null}
            <button
              type="button"
              className="ghost-button transcript-optimistic-btn"
              onClick={() => removeOptimisticMessage(entry.sessionId, entry.id)}
            >
              {t("移除")}
            </button>
          </div>
        ) : null}
      </footer>
    </article>
  );
});

const FinishedWorkRow = memo(function FinishedWorkRow({
  label,
  summaryText,
  entries,
  forceOpen = false,
  searching = false,
  renderEntry,
}: {
  label: string;
  summaryText: string;
  entries: readonly InlineEntry[];
  forceOpen?: boolean;
  searching?: boolean;
  renderEntry: (entry: InlineEntry) => ReactNode;
}) {
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const [open, setOpen] = useState(forceOpen);
  useLayoutEffect(() => {
    if (forceOpen) {
      if (detailsRef.current && !detailsRef.current.open) {
        detailsRef.current.open = true;
      }
      setOpen(true);
    }
  }, [forceOpen]);

  if (!entries.length) {
    return <div className="transcript-finished-work transcript-finished-work-plain">{label}</div>;
  }
  const expanded = open || forceOpen;
  return (
    <details
      ref={detailsRef}
      className="transcript-finished-work"
      open={forceOpen || undefined}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary aria-label={summaryText ? `${label} · ${summaryText}` : label}>
        <span className="transcript-finished-work-elapsed">{label}</span>
        <span className="transcript-finished-work-summary">
          <span className="transcript-milestone-icon">{workToolIcon("rollup")}</span>
          <span className="transcript-milestone-label">{summaryText || t("查看过程细节")}</span>
          <ChevronRightIcon className="transcript-milestone-chevron size-3.5" aria-hidden="true" />
        </span>
      </summary>
      {expanded || searching ? (
        <div className="transcript-finished-entries">
          {(expanded ? entries : entries.filter(isSearchableWorkMessage)).map(renderEntry)}
        </div>
      ) : (
        collapsedMessageAnchors(entries)
      )}
    </details>
  );
});

const TurnWorkRow = memo(function TurnWorkRow({
  entry,
  english,
  forceOpen = false,
  searching = false,
  onOpenFile,
  renderInner,
}: {
  entry: TurnWork;
  english: boolean;
  forceOpen?: boolean;
  searching?: boolean;
  onOpenFile?: OpenFile;
  renderInner: (item: InlineEntry) => ReactNode;
}) {
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const [rollupOpen, setRollupOpen] = useState(forceOpen);
  useLayoutEffect(() => {
    if (forceOpen) {
      if (detailsRef.current && !detailsRef.current.open) {
        detailsRef.current.open = true;
      }
      setRollupOpen(true);
    }
  }, [forceOpen]);
  const runningCommand = oldestRunningCommand(entry.entries);
  const runningCommandStartedAt = runningCommand ? Date.parse(runningCommand.at) : undefined;

  const summaryText = formatWorkSummary(entry.summary, english);
  const expanded = rollupOpen || forceOpen;
  const stepCount = entry.summary.totalTools + entry.summary.thoughts + entry.summary.approvals;
  const showRollup =
    entry.summary.approvals > 0 || stepCount >= 2 || entry.entries.length >= 2 || Boolean(entry.hasTrailingAssistant);

  const livePlan =
    !expanded && entry.live && entry.latest.plan && (!entry.hasTrailingAssistant || !entry.latest.plan.inactive)
      ? entry.latest.plan
      : undefined;
  const liveReasoning =
    !expanded && entry.live &&
    entry.latest.reasoning &&
    (!entry.hasTrailingAssistant || entry.latest.reasoning.status === "running")
      ? entry.latest.reasoning
      : undefined;
  const featuredAction =
    (entry.live || !showRollup) &&
    entry.latest.action &&
    !isWorkIssue(entry.latest.action) &&
    (!entry.hasTrailingAssistant || entry.latest.action.status === "running")
      ? entry.latest.action
      : undefined;
  const { issues, runningTools } = entry.summary;
  // Keep the current batch visible alongside the live plan, but never nest a single batch.
  const currentBatch = entry.live && featuredAction && entry.entries.length > 1 && !issues.length && runningTools <= 1
    ? entry.entries.find((row) => row.kind === "actions" && row.entries.includes(featuredAction))
    : undefined;
  const pinnedAction = !expanded || currentBatch ? featuredAction : undefined;
  const pinnedIssues = expanded ? [] : issues;
  // Keep a folded long-running command visible unless the pinned row already shows it.
  const needsRollupClock = Boolean(entry.live && runningCommand && !expanded && pinnedAction !== runningCommand);
  const clockNow = useWorkClock(needsRollupClock && Number.isFinite(runningCommandStartedAt)
    ? runningCommandStartedAt : undefined);
  const rollupRunningCommand = needsRollupClock && runningCommand && Number.isFinite(runningCommandStartedAt)
    ? longRunningCommandLabel(runningCommand, clockNow)
    : undefined;
  const showRunningCount = entry.live && runningTools > 1;

  return (
    <div className="transcript-turn-work" data-live={entry.live ? "" : undefined}>
      {showRollup ? (
        <details
          ref={detailsRef}
          className="transcript-milestone transcript-turn-rollup"
          data-inline=""
          open={forceOpen || undefined}
          onToggle={(event) => setRollupOpen(event.currentTarget.open)}
        >
          <summary>
            <span className="transcript-milestone-icon">{workToolIcon("rollup")}</span>
            <span className="transcript-milestone-label" data-tooltip={summaryText}>{summaryText || t("执行过程")}</span>
            {rollupRunningCommand ? (
              <span className="transcript-group-states">
                {showRunningCount ? (
                  <span className="transcript-milestone-state" data-state="running">{t("{0} 项正在执行", runningTools)}</span>
                ) : null}
                <span className="transcript-milestone-state tabular-nums" data-state="running">{rollupRunningCommand}</span>
              </span>
            ) : showRunningCount ? (
              <span className="transcript-milestone-state" data-state="running">{t("{0} 项正在执行", runningTools)}</span>
            ) : null}
            <ChevronRightIcon className="transcript-milestone-chevron size-3.5" aria-hidden="true" />
          </summary>
          {expanded || searching ? (
            <div className="transcript-activity-content transcript-turn-entries">
              {(expanded ? entry.entries : entry.entries.filter(isSearchableWorkMessage)).map((row) =>
                row.kind === "actions" && row === currentBatch
                  ? <ActionGroupRow key={row.seq} group={row} onOpenFile={onOpenFile} />
                  : renderInner(row))}
            </div>
          ) : (
            collapsedMessageAnchors(entry.entries)
          )}
        </details>
      ) : null}
      {livePlan || liveReasoning || pinnedAction || pinnedIssues.length ? (
        <div className={entry.live ? "transcript-live-status" : undefined}>
          {livePlan && renderInner(livePlan)}
          {liveReasoning && renderInner(liveReasoning)}
          {pinnedAction || pinnedIssues.length ? (
            <WorkHighlights issues={pinnedIssues} current={pinnedAction} live={entry.live} onOpenFile={onOpenFile} />
          ) : null}
        </div>
      ) : null}
    </div>
  );
});

function WorkHighlights({ issues, current, live, onOpenFile }: {
  issues: WorkAction[];
  current?: WorkAction;
  live: boolean;
  onOpenFile?: OpenFile;
}) {
  const [all, setAll] = useState(false);
  const id = useId();
  // Keep the last failure visible even when a later tool was stopped or rejected.
  const latest = new Map(issues.map((action) => [action.status, action.seq]));
  const hidden = issues.length - latest.size;
  const visible = issues.filter((action) => all || latest.get(action.status) === action.seq);
  // Keep the same keyed row open when the tool being inspected reports an error.
  if (current) visible.push(current);
  return (
    <div className={issues.length ? "work-tool-issues" : undefined}>
      {hidden > 0 ? (
        <button type="button" className="work-tool-issues-toggle" aria-expanded={all} aria-controls={id}
          onClick={() => setAll(!all)}>
          <ChevronRightIcon aria-hidden="true" size={13} />
          {all ? t("收起其他异常") : t("另有 {0} 项异常", hidden)}
        </button>
      ) : null}
      <div id={id}>
        {visible.map((action) => (
          <ActivityRow key={action.seq} entry={action} view="inline"
            liveStrip={live && action === current} onOpenFile={onOpenFile} />
        ))}
      </div>
    </div>
  );
}

function MessageAction({
  icon,
  label,
  onClick,
  preserveSelection,
}: {
  icon: ReactNode;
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
      {icon}
    </button>
  );
}

function Milestone({
  className,
  icon: iconOverride,
  iconName,
  label,
  subject,
  state,
  tone,
  noticeTone,
  view,
  live = false,
  renderBody,
  children,
}: {
  className?: string;
  icon?: ReactNode;
  iconName?: string;
  label: string;
  subject?: string;
  state?: ReactNode;
  tone?: "error" | "notice";
  noticeTone?: "warning" | "success" | "info";
  view: TimelineView;
  live?: boolean;
  renderBody?: () => ReactNode;
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  if (view === "execution") return renderBody ? renderBody() : children;
  const inline = view === "inline";
  const icon = inline ? iconOverride ?? (iconName ? workToolIcon(iconName, undefined, tone) : null) : null;
  const heading = (
    <>
      {icon ? <span className="transcript-milestone-icon">{icon}</span> : null}
      <span
        className={live ? "transcript-milestone-label live-tool-shine" : "transcript-milestone-label"}
        data-tooltip={inline ? label : undefined}
      >
        {label}
      </span>
      {subject ? (
        <span className="transcript-milestone-subject" data-tooltip={subject} data-tooltip-overflow="">
          {subject}
        </span>
      ) : null}
      {state}
      <ChevronRightIcon className="transcript-milestone-chevron size-3.5" aria-hidden="true" />
    </>
  );
  if (inline && !renderBody && !children) {
    return (
      <div
        className="transcript-milestone transcript-milestone-static"
        data-inline=""
        data-tone={tone}
        data-notice-tone={noticeTone}
      >
        {icon ? <span className="transcript-milestone-icon">{icon}</span> : null}
        <span className="transcript-milestone-label" data-tooltip={label}
          style={tone === "error" ? { whiteSpace: "normal", overflowWrap: "anywhere" } : undefined}>
          {label}
        </span>
        {subject ? (
          <span className="transcript-milestone-subject" data-tooltip={subject} data-tooltip-overflow="">
            {subject}
          </span>
        ) : null}
        {state}
      </div>
    );
  }
  const body = open ? (renderBody ? renderBody() : children) : null;
  return (
    <details
      className={className ? `transcript-milestone ${className}` : "transcript-milestone"}
      data-inline={inline ? "" : undefined}
      data-tone={tone}
      data-notice-tone={noticeTone}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>{heading}</summary>
      {body ? (inline ? <div className="transcript-activity-content">{body}</div> : body) : null}
    </details>
  );
}

function ChangedFiles({
  changes,
  onOpenFile,
  inline,
}: {
  changes: FileChange[];
  onOpenFile?: OpenFile;
  inline?: boolean;
}) {
  return (
    <div className={inline ? "transcript-activity-files" : "tool-event"}>
      {changes.map((change, index) => (
        <div key={index}>
          {!inline ? (
            <>
              <span className="tool-name">edit</span>{" "}
            </>
          ) : null}
          {onOpenFile ? (
            <button
              type="button"
              className="conversation-file-link"
              onClick={() => onOpenFile(change.path)}
            >
              {change.path}
            </button>
          ) : (
            change.path
          )}{" "}
          {change.additions ? <span className="ok">+{change.additions}</span> : null}{" "}
          {change.deletions ? <span className="err">−{change.deletions}</span> : null}
        </div>
      ))}
    </div>
  );
}

function ActivityOutput({ text, label = t("完整工具输出") }: { text: string; label?: string }) {
  return (
    <pre className="transcript-tool-output" tabIndex={0} aria-label={label}>
      {text}
    </pre>
  );
}

function isCurrentPlanStep(status: string) {
  return /^in_?progress$/i.test(status);
}

function ActionRows({ group, onOpenFile }: { group: ActionGroup; onOpenFile?: OpenFile }) {
  return group.entries.map((entry) =>
    entry.kind === "approvalReceipt" ? (
      <div className="transcript-approval-receipt" key={entry.seq}>
        {entry.text}
        {entry.title ? <span>{entry.title}</span> : null}
      </div>
    ) : (
      <ActivityRow key={entry.seq} entry={entry} view="inline" onOpenFile={onOpenFile} />
    ),
  );
}

const ActionGroupRow = memo(function ActionGroupRow({ group, onOpenFile }: { group: ActionGroup; onOpenFile?: OpenFile }) {
  const { commands, files, searches, approvals, other, states, currentTool, lastSearch } =
    summarizeActions(group.entries);
  // The group summary stays visible while its command rows are folded.
  const active = use(WorkLogToolContext)?.active;
  const runningCommand = active ? oldestRunningCommand(group.entries) : undefined;
  const runningCommandStartedAt = runningCommand ? Date.parse(runningCommand.at) : undefined;
  const clockNow = useWorkClock(Number.isFinite(runningCommandStartedAt) ? runningCommandStartedAt : undefined);
  const runningCommandLabel = runningCommand && Number.isFinite(runningCommandStartedAt)
    ? longRunningCommandLabel(runningCommand, clockNow)
    : undefined;
  const searching = currentTool?.name === "web_search";
  const searchLabel = searching ? t("正在联网搜索…") : t("联网搜索 {0} 次", searches);
  const completed = states.size === 1 && states.has("completed");
  const lastTool = [...group.entries].reverse().find((entry) => entry.kind === "tool");
  const featuredTool = currentTool ?? lastSearch ?? (lastTool?.kind === "tool" ? lastTool : undefined);
  const label = [
    searches ? searchLabel : "",
    commands ? t(completed ? "已运行 {0} 条命令" : "命令 {0} 条", commands) : "",
    files ? t("变更 {0} 个文件", files) : "",
    other ? t("工具调用 {0} 次", other) : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const iconName =
    featuredTool?.name ?? (files ? "file" : searches ? "web_search" : commands ? "bash" : "tool");
  return (
    <Milestone
      className="transcript-action-group"
      iconName={iconName}
      label={label || t("已批准 {0} 项操作", approvals)}
      subject={featuredTool && toolSubject(featuredTool)}
      view="inline"
      live={Boolean(states.has("running"))}
      state={
        <WorkLogGroupState states={states} turnInterrupted={group.turnInterrupted} showRunning={!searching}
          runningCommand={runningCommandLabel} />
      }
      renderBody={() => <ActionRows group={group} onOpenFile={onOpenFile} />}
    />
  );
});

const ActivityRow = memo(function ActivityRow({
  entry,
  view,
  onOpenFile,
  liveStrip,
}: {
  entry: ActivityEntry;
  view: TimelineView;
  onOpenFile?: OpenFile;
  liveStrip?: boolean;
}) {
  switch (entry.kind) {
    case "tool":
      return <ToolActivity entry={entry} view={view} onOpenFile={onOpenFile} liveStrip={liveStrip} />;
    case "file": {
      const status = entry.status;
      const label = t("文件变更（{0}）", entry.changes.length);
      if (view !== "inline") {
        return (
          <Milestone
            iconName="file"
            label={label}
            view={view}
            renderBody={() => <ChangedFiles changes={entry.changes} onOpenFile={onOpenFile} />}
          />
        );
      }
      const hasBody = Boolean(entry.changes.length || entry.output);
      return (
        <Milestone
          className="work-tool"
          iconName="file"
          label={entry.changes.length ? label : t("变更")}
          subject={entry.changes[0]?.path}
          tone={status === "failed" ? "error" : status === "declined" ? "notice" : undefined}
          view={view}
          state={status && status !== "completed" ? <ActivityStatus status={status} /> : null}
          renderBody={
            hasBody
              ? () => (
                  <>
                    {entry.changes.length ? (
                      <ChangedFiles changes={entry.changes} onOpenFile={onOpenFile} inline />
                    ) : null}
                    {entry.output ? <WorkLogToolOutput text={entry.output} tail={isWorkIssue(entry)} /> : null}
                  </>
                )
              : undefined
          }
        />
      );
    }
    case "plan": {
      const completed = entry.steps.filter((step) => step.status === "completed").length;
      if (view === "inline") {
        const current = entry.inactive ? undefined : entry.steps.find((step) => isCurrentPlanStep(step.status));
        return (
          <Milestone
            iconName="plan"
            label={t("任务 {0}/{1}", completed, entry.steps.length)}
            subject={current ? `· ${current.title}` : undefined}
            view={view}
            renderBody={() => (
              <ol className="transcript-activity-plan" role="list">
                {entry.steps.map((step, index) => {
                  const status =
                    step.status === "completed"
                      ? "completed"
                      : isCurrentPlanStep(step.status)
                        ? entry.inactive
                          ? "interrupted"
                          : "running"
                        : "pending";
                  return (
                    <li key={index}>
                      <span>{step.title}</span>
                      {status === "pending" || status === "running" ? (
                        <span className="transcript-milestone-state" data-state={status}>
                          {t(status === "running" ? "进行中" : "待开始")}
                        </span>
                      ) : (
                        <ActivityStatus status={status} />
                      )}
                    </li>
                  );
                })}
              </ol>
            )}
          />
        );
      }
      return (
        <Milestone
          iconName="plan"
          label={t("执行计划")}
          state={
            <span>
              {completed}/{entry.steps.length}
            </span>
          }
          view={view}
          renderBody={() => (
            <div className="tool-event">
              <span className="tool-name">plan</span>
              {"\n"}
              {entry.steps
                .map((step) => {
                  const mark =
                    step.status === "completed" ? "✓" : isCurrentPlanStep(step.status) ? "◐" : "○";
                  return `${mark} ${step.title}`;
                })
                .join("\n")}
            </div>
          )}
        />
      );
    }
  }
});

function ActivityStatus({ status }: { status: keyof typeof toolStatusLabels }) {
  return (
    <span className="transcript-milestone-state" data-state={status}>
      {t(toolStatusLabels[status])}
    </span>
  );
}

function toolSubject(entry: Extract<ActivityEntry, { kind: "tool" }>) {
  const title = entry.title.trim();
  const label = toolLabels.get(entry.name) ?? entry.name;
  return title && title !== entry.name && t(title) !== t(label)
    ? title
    : entry.changes?.[0]?.path ?? entry.readPaths?.[0];
}

const ToolActivity = memo(function ToolActivity({
  entry,
  view,
  onOpenFile,
  liveStrip,
}: {
  entry: Extract<ActivityEntry, { kind: "tool" }>;
  view: TimelineView;
  onOpenFile?: OpenFile;
  liveStrip?: boolean;
}) {
  const label = t(toolLabels.get(entry.name) ?? entry.name);
  if (view === "inline") {
    const changes = liveStrip && entry.changes?.length ? entry.changes : undefined;
    const searching = liveStrip && entry.name === "web_search" && entry.status === "running";
    return (
      <WorkLogToolRow
        entry={entry}
        liveStrip={liveStrip}
        iconName={changes ? "file" : entry.name}
        label={searching ? t("正在联网搜索…") : changes ? t("文件变更（{0}）", changes.length) : label}
        subject={changes?.[0]?.path ?? toolSubject(entry)}
        renderChanges={(files) => <ChangedFiles changes={files} onOpenFile={onOpenFile} inline />}
      />
    );
  }
  const execution = view === "execution";
  const state = <WorkLogToolOutcome entry={entry} />;
  return (
    <Milestone
      iconName={entry.name}
      label={label}
      state={state}
      view={view}
      renderBody={() => (
        <div className="tool-event">
          <span className="tool-name">{entry.name}</span> {entry.command !== entry.title ? entry.title : null} {execution ? state : null}
          {entry.command ? <WorkLogToolInput text={entry.command} command /> : null}
          {entry.cwd ? (
            <div className="transcript-tool-cwd">
              {t("工作目录")} {entry.cwd}
            </div>
          ) : null}
          <WorkLogToolOutput text={entry.output} tail={!execution || isWorkIssue(entry) || entry.status === "running"} />
        </div>
      )}
    />
  );
});

function questionStatusLabel(entry: QuestionEntry) {
  switch (entry.status) {
    case "pending": return t("待回复");
    case "answered": return t("已回答");
    case "dismissed": return t("已忽略");
    case "superseded": return t("已在下方回复");
    case "cancelled": return t("已取消");
    default: return t("已结束");
  }
}

const QuestionRow = memo(function QuestionRow({
  entry,
  sessionId,
  skillLinks,
  onOpenFile,
}: {
  entry: QuestionEntry;
  sessionId: string;
  skillLinks: SkillLinks;
  onOpenFile?: OpenFile;
}) {
  const pending = entry.status === "pending";
  const label = questionStatusLabel(entry);
  const focus = () => requestQuestionFocus(sessionId, entry.requestId);
  return (
    <div
      className={`transcript-question-card${pending ? " is-pending" : " is-resolved"}`}
      data-question-id={entry.requestId}
      data-question-status={entry.status}
      data-question-delivery={entry.delivery}
      role={pending ? "button" : undefined}
      tabIndex={pending ? 0 : undefined}
      title={pending ? t("聚焦下方答题区") : undefined}
      onClick={pending ? (event) => {
        if (event.target instanceof Element && event.target.closest("a, button, input, textarea, select")) return;
        focus();
      } : undefined}
      onKeyDown={pending ? (event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        if (event.target instanceof Element && event.target.closest("a, button, input, textarea, select")) return;
        event.preventDefault();
        focus();
      } : undefined}
    >
      <div className="transcript-question-card-head">
        <span className="transcript-question-card-icon" aria-hidden="true">
          {pending
            ? <HelpCircleIcon className="size-3.5" />
            : entry.status === "answered"
              ? <CheckIcon className="size-3.5" />
              : <InfoIcon className="size-3.5" />}
        </span>
        <span className="transcript-question-card-label">{t("提问")}</span>
        {entry.questions.length > 1
          ? <span className="transcript-question-card-count">{t("共 {0} 题", entry.questions.length)}</span>
          : null}
        <span className="transcript-question-badge" data-status={entry.status}>{label}</span>
        {pending ? <span className="transcript-question-focus-hint">{t("去回答")}</span> : null}
      </div>
      <div className="transcript-question-card-body">
        {entry.questions.map((question) => {
          const header = question.header.trim();
          const showHeader = header !== "" && header !== question.prompt.trim();
          return (
            <div key={question.id} className="transcript-question-item">
              {showHeader ? <div className="transcript-question-item-header" dir="auto">{header}</div> : null}
              <div className="question-markdown transcript-question-prompt" dir="auto">
                <Markdown skillLinks={skillLinks} text={question.prompt} onOpenFile={onOpenFile} />
              </div>
              {pending && question.options.length > 0 ? (
                <div className="transcript-question-options">
                  {question.options.map((option, index) => (
                    <span key={index} className="transcript-question-option">{option.label}</span>
                  ))}
                </div>
              ) : null}
            </div>
          );
        })}
        {/* Message-based replies already have a user bubble at the time of delivery. */}
        {entry.delivery === "rpc" && entry.status === "answered" && entry.answer ? (
          <div className="transcript-question-answer">
            <span className="transcript-question-answer-label">{t("回答")}</span>
            <div className="question-markdown" dir="auto">
              <Markdown skillLinks={skillLinks} text={entry.answer} onOpenFile={onOpenFile} />
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
});

const TimelineRow = memo(function TimelineRow({
  entry,
  view,
  onOpenFile,
}: {
  entry: Exclude<TimelineEntry, TimelineMessage | { kind: "modelHandoff" } | { kind: "question" }>;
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
  if (entry.kind === "notice" && entry.memoryContext) {
    const { count, scopes, items } = entry.memoryContext;
    if (count === 0) {
      return <div className="memory-context-strip" data-memory-context="" data-memory-count={0}>
        {t("本轮起不再带入此前的记忆")}
      </div>;
    }
    const scopeSummary = formatMemoryScopeSummary(scopes, t);
    return (
      <details className="memory-context-strip" data-memory-context="" data-memory-count={count}>
        <summary>
          <BookOpenIcon className="memory-context-icon size-3.5" aria-hidden="true" />
          <span className="memory-context-label">
            <span>{t("已自动带入 {0} 条记忆", count)}</span>
            {scopeSummary ? <span className="memory-context-scopes">（{scopeSummary}）</span> : null}
          </span>
          <ChevronRightIcon className="memory-context-chevron size-3.5" aria-hidden="true" />
        </summary>
        <div className="memory-context-body">
          {items.map((item) => {
            const title = item.title || item.headline;
            const preview = item.preview.trim();
            const showPreview = Boolean(preview && preview !== title);
            return (
              <div key={item.id} className="memory-context-item">
                <div className="memory-context-item-head">
                  <span className="memory-context-scope" data-scope={item.scope}>
                    {t(memoryScopeLabels[item.scope])}
                  </span>
                  <span className="memory-context-item-title">{title}</span>
                  {item.mode ? (
                    <span className="memory-context-mode" data-mode={item.mode}>
                      {t(memoryModeLabel(item.mode))}
                    </span>
                  ) : null}
                </div>
                {showPreview ? (
                  <div className="memory-context-item-preview">{preview}</div>
                ) : null}
              </div>
            );
          })}
          <p className="memory-context-note">
            {t("常驻规则已全文带入；参考资料仅注入目录索引，Agent 需要时读取磁盘最新内容；对话中途修改的规则会在下一轮发送前同步。")}
          </p>
        </div>
      </details>
    );
  }
  if (entry.kind === "notice" && entry.undeliveredQuestionAnswer) {
    const qa = entry.undeliveredQuestionAnswer;
    const details = [
      qa.question.trim() && `${t("问题")}：${qa.question.trim()}`,
      qa.answer.trim() && `${t("答复")}：${qa.answer.trim()}`,
    ].filter(Boolean).join("\n");
    if (view === "inline") {
      return (
        <Milestone
          icon={<TriangleAlertIcon className="size-3.5 text-warning-foreground" aria-hidden="true" />}
          label={t("问题答复未送达")}
          tone="notice"
          noticeTone="warning"
          view={view}
          renderBody={() => (
            <ActivityOutput text={[entry.text.trim(), details].filter(Boolean).join("\n\n")} label={t("未送达答复")} />
          )}
        />
      );
    }
    return (
      <div className="event notice">
        <span className="event-time">{clockTime(entry.at)}</span>
        {entry.text}
        {details ? <div style={{ whiteSpace: "pre-wrap" }}>{details}</div> : null}
      </div>
    );
  }
  if (entry.kind === "notice" && entry.kickoff) {
    return (
      <details className="kickoff-prompt-card">
        <summary>
          <span>{t("自动开工指令")}</span>
          <span className="settings-row-meta">{t("点击展开查看发送给模型的完整内容")}</span>
        </summary>
        <pre className="kickoff-prompt-body">{entry.text}</pre>
      </details>
    );
  }
  if (entry.kind === "notice" && entry.scheduledFollowup) {
    const label = t(entry.text);
    const body = entry.detail;
    if (view === "inline" || body) {
      return (
        <Milestone
          icon={<Clock3Icon className="size-3.5 text-muted-foreground" aria-hidden="true" />}
          label={label}
          tone="notice"
          view={view}
          renderBody={body ? () => <ActivityOutput text={body} label={t("定时跟进指令")} /> : undefined}
        />
      );
    }
  }
  if (view === "inline" && (entry.kind === "error" || entry.kind === "notice")) {
    const text = entry.text.trim();
    const label = text.split("\n", 1)[0];
    const hasBody = text !== label || label.length > 90;
    const watchdogState = entry.kind === "notice" && entry.watchdog === "recovered"
      ? <span className="transcript-milestone-state" data-state="completed">{t("已恢复")}</span>
      : undefined;
    const noticeTone = entry.kind === "notice"
      ? (entry.turnInterrupted ? "warning" : (entry.noticeTone ?? "info"))
      : undefined;
    const icon = entry.kind === "error"
      ? workToolIcon("approval", undefined, "error")
      : noticeTone === "warning"
        ? <TriangleAlertIcon className="size-3.5 text-warning-foreground" aria-hidden="true" />
        : noticeTone === "success"
          ? <CheckIcon className="size-3.5 text-success-foreground" aria-hidden="true" />
          : <InfoIcon className="size-3.5 text-muted-foreground" aria-hidden="true" />;
    return (
      <Milestone
        icon={icon}
        label={label}
        tone={entry.kind}
        noticeTone={noticeTone}
        view={view}
        state={watchdogState}
        renderBody={hasBody ? () => <ActivityOutput text={text} label={label} /> : undefined}
      />
    );
  }
  return (
    <div className={`event ${entry.kind === "status" ? "dim" : entry.kind}`}>
      <span className="event-time">{clockTime(entry.at)}</span>
      {entry.text}
      {entry.kind === "notice" && entry.watchdog === "recovered" ? ` · ${t("已恢复")}` : null}
    </div>
  );
});
