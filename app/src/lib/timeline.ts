import { automaticMessage } from "./historyPage";
import { t } from "./i18n";
import type { ApprovalOption, ApprovalRequest, QuestionDelivery, Session, SessionEvent, SessionStatus } from "../protocol";
import { readInteraction } from "./interactions";
import {
  carriesQuestionAnswer,
  readQuestionAnswerActionIds,
  readQuestionAnswerText,
  readQuestionBlocking,
  readQuestionDelivery,
  readQuestionDismissible,
  readQuestionDurable,
  readQuestionRequest,
  readQuestionTextOnly,
  type QuestionItem,
} from "./question-request";
import { sessionStatusLabel } from "./format";
import { parseMemoryContext, type MemoryContextInfo } from "./memoryContext";

export type FileChange = {
  path: string;
  additions?: number;
  deletions?: number;
  kind?: unknown;
};

export type TranscriptAttachment = {
  index: number;
  name: string;
  mimeType?: string;
};

export type QuestionAnswerMeta = {
  actionId?: string;
  question: string;
  answer: string;
};

export type UndeliveredQuestionAnswerMeta = {
  actionId?: string;
  question: string;
  answer: string;
  error?: string;
};

type TimelineSource = { seq: number; at: string };
export type TimelineQuestionStatus = "pending" | "answered" | "dismissed" | "superseded" | "cancelled" | "ended";
export type QuestionEntry = TimelineSource & {
  kind: "question";
  requestId: string;
  itemId?: string;
  turnId?: string;
  delivery: QuestionDelivery;
  blocking: boolean;
  textOnly: boolean;
  allowDismiss: boolean;
  durable?: boolean;
  questions: QuestionItem[];
  status: TimelineQuestionStatus;
  outcome?: string;
  answer?: string;
};
type AssistantMessage = TimelineSource & {
  kind: "assistant";
  text: string;
  sourceSeqs: number[];
  finalSeq?: number;
  keepVisible?: boolean;
  interrupted?: boolean;
  midTurnAsync?: boolean;
};
export type TimelineMessage =
  | AssistantMessage
  | (TimelineSource & {
      kind: "user";
      text: string;
      attachments: TranscriptAttachment[];
      questionAnswer?: QuestionAnswerMeta;
    })
  | (TimelineSource & { kind: "proposedPlan"; text: string });

type AgentaAction = { label: string; outcome?: keyof typeof agentaOutcomeLabels };

export type ToolEntry = TimelineSource & {
  kind: "tool";
  name: string;
  title: string;
  output: string;
  command?: string;
  cwd?: string;
  status: "running" | "completed" | "failed" | "declined" | "interrupted";
  exitCode?: number;
  durationMs?: number;
  input?: unknown;
  agenta?: AgentaAction;
  readPaths?: string[];
  changes?: FileChange[];
};

type FileEntry = TimelineSource & { kind: "file"; changes: FileChange[]; output?: string; status?: ToolEntry["status"] };
export type WorkAction = ToolEntry | FileEntry;
type PlanStep = { title: string; status: string };
type PlanEntry = TimelineSource & { kind: "plan"; steps: PlanStep[]; inactive?: boolean };
type FeedbackEntry = TimelineSource & {
  kind: "notice" | "error" | "status";
  text: string;
  detail?: string;
  kickoff?: boolean;
  memoryContext?: MemoryContextInfo;
  undeliveredQuestionAnswer?: UndeliveredQuestionAnswerMeta;
  scheduledFollowup?: boolean;
  turnInterrupted?: boolean;
  noticeTone?: "warning" | "success" | "info";
  watchdog?: "active" | "recovered";
};
type ModelHandoff = { from: string; to: string };
type ApprovalReceipt = TimelineSource & { kind: "approvalReceipt"; text: string; title?: string };

export type TimelineView = "conversation" | "inline" | "execution";
type ActionEntry = ToolEntry | FileEntry | ApprovalReceipt;
export type ActionGroup = TimelineSource & { kind: "actions"; entries: ActionEntry[]; turnInterrupted?: boolean };
type ReasoningEntry = TimelineSource & { kind: "reasoning"; text: string; status: "running" | "completed" };
export type InlineEntry = TimelineEntry | ActionGroup | ReasoningEntry;
type FinishedWork = TimelineSource & { kind: "finishedWork"; elapsed: string; entries: InlineEntry[] };
export type CompactEntry = InlineEntry | FinishedWork;
export type TurnWorkSummary = {
  reads: number;
  files: number;
  commands: number;
  searches: number;
  webSearches: number;
  approvals: number;
  other: number;
  agenta: (AgentaAction & { subject: string })[];
  thoughts: number;
  totalTools: number;
  incompleteTools: number;
  runningTools: number;
  issues: WorkAction[];
  turnInterrupted: boolean;
  states: Set<ToolEntry["status"]>;
  activeSearch?: ToolEntry;
  lastSearch?: ToolEntry;
};
export type TurnWorkLive = {
  plan?: PlanEntry;
  reasoning?: ReasoningEntry;
  action?: WorkAction;
};
export type TurnWork = TimelineSource & {
  kind: "turnWork";
  live: boolean;
  entries: InlineEntry[];
  summary: TurnWorkSummary;
  latest: TurnWorkLive;
  hasTrailingAssistant?: boolean;
};
export type DisplayEntry = CompactEntry | TurnWork;
const acpThoughtSource = "agent_thought_chunk";
const acceptedApprovalDecisions = new Set(["accept", "approved", "acceptForSession", "approved_for_session"]);
const legacyResumeNoticePattern = /^已恢复 .+ 会话，发消息继续。?$/;
const legacyModelHandoffPattern =
  /^This session was recorded with model `([^`\r\n]+)` but is resuming with `([^`\r\n]+)`\.(?: Consider switching back to `\1` as it may affect Codex performance\.)?$/;
const legacyDaemonRestartNotices = new Set([
  "agentad 已重启，这个会话被中断；发送新消息会恢复原生会话，不会重放之前的任务。",
  "Agenta 后台服务已重启，本轮任务已中断；直接发消息即可接着原上下文继续，不会重复执行之前的任务。",
]);
const daemonRestartNotice = "Agenta 后台服务已重启，上轮执行已中断。";
const daemonRestartOutcomes = new Map([
  ["answered", "上轮已输出最终回复，未收到结束回执。可直接发新消息。"],
  ["waiting_question", "上轮仍在等待你的回答。"],
  ["completed", "Agenta 后台服务已重启，上轮执行已完成。"],
  ["failed", "Agenta 后台服务已重启，上轮执行失败。"],
  ["interrupted", daemonRestartNotice],
  ["ended", "Agenta 后台服务已重启，上轮执行已结束。"],
  ["unknown", "Agenta 后台服务已重启，上轮执行没有结束记录。"],
]);
const stalledNoticeText = "会话长时间没有新进展，请检查运行状态";
const stalledNoticePattern = /^会话长时间没有新进展，请检查运行状态[。.!！]?$/;
const watchdogMarker = "stalled_turn";

function isWatchdogNotice(event: SessionEvent, data: Record<string, unknown>) {
  if (event.kind !== "notice") return false;
  if (data.watchdog === watchdogMarker) return true;
  return stalledNoticePattern.test(event.text?.trim() ?? "");
}

// Status, lifecycle, user messages and auto-resume only describe the turn.
// Recovery requires assistant or tool output so an old reminder is not cleared
// before actual progress.
function isWatchdogProgress(event: SessionEvent, data: Record<string, unknown>) {
  if (isWatchdogNotice(event, data)) return false;
  switch (event.kind) {
    case "assistant_delta":
    case "assistant_message":
    case "reasoning":
    case "reasoning_delta":
      return Boolean(event.text?.trim());
    case "tool_started":
      return true;
    case "tool_completed":
      return event.status !== "declined" && !isInterrupted(event.status);
    case "tool_output_delta":
      return Boolean(event.text);
    case "file_change":
      return (Array.isArray(data.changes) && data.changes.length > 0) || Boolean(event.text?.trim());
    case "plan":
      return Boolean(event.text?.trim()) ||
        (Array.isArray(data.steps) && data.steps.length > 0) ||
        (Array.isArray(data.plan) && data.plan.length > 0);
    default:
      return false;
  }
}

export type TimelineEntry =
  | TimelineMessage
  | ToolEntry
  | FileEntry
  | PlanEntry
  | (TimelineSource & { kind: "approval"; request: ApprovalRequest })
  | (TimelineSource & { kind: "modelHandoff" } & ModelHandoff)
  | QuestionEntry
  | ApprovalReceipt
  | FeedbackEntry;

type AssistantItem = {
  entry: AssistantMessage;
  complete: boolean;
};

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function parsePlan(record: Record<string, unknown>): PlanStep[] {
  const raw = Array.isArray(record.steps)
    ? record.steps
    : Array.isArray(record.plan)
      ? record.plan
      : [];
  return raw
    .map((entry) => {
      const item = asRecord(entry);
      return {
        title: String(item.title ?? item.step ?? ""),
        status: String(item.status ?? "pending"),
      };
    })
    .filter((entry) => entry.title);
}

function parseAttachments(value: unknown): TranscriptAttachment[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((file, index) => {
    const { name, mimeType } = asRecord(file);
    if (typeof name !== "string" || !name.trim()) return [];
    return [{ index, name, mimeType: typeof mimeType === "string" ? mimeType : undefined }];
  });
}

function isInterrupted(status: string | null | undefined) {
  return status === "interrupted" || status === "cancelled" || status === "canceled" || status === "stopped";
}

function isIdleStatus(status: string | null | undefined) {
  return status === "waiting_input" || status === "completed" || status === "failed" ||
    isInterrupted(status) || status === "archived";
}

function closesWork(event: SessionEvent) {
  return event.kind === "turn_completed" ||
    (event.kind === "status" && isIdleStatus(event.status)) ||
    (event.kind === "notice" && asRecord(event.data).interruption === "daemonRestart");
}

function turnIdOf(event: SessionEvent) {
  const data = asRecord(event.data);
  const id = asRecord(data.turn).id ?? data.turnId;
  return typeof id === "string" && id ? id : undefined;
}

function isForAnotherTurn(event: SessionEvent, activeTurnId: string | undefined) {
  const reportedId = turnIdOf(event);
  return Boolean(activeTurnId && reportedId && reportedId !== activeTurnId);
}

function retriesTurn(recovery: Record<string, unknown>, turnId?: string, endSeq?: number) {
  if (recovery.phase !== "scheduled" && recovery.phase !== "continuing" && recovery.phase !== "resumed") return false;
  if (turnId && recovery.turnId && recovery.turnId !== turnId) return false;
  return endSeq === undefined || recovery.sourceSeq === undefined || recovery.sourceSeq === endSeq;
}

export function sessionWorkProgress(
  events: readonly SessionEvent[],
  session: Pick<Session, "status" | "pendingApproval" | "eventCount" | "updatedAt"> | undefined,
  pendingSendAt?: number,
): { startedAt?: number; beforeSeq?: number } | undefined {
  if (session?.pendingApproval || session?.status === "waiting_approval" || session?.status === "archived") return;

  let start: SessionEvent | undefined;
  let opening: SessionEvent | undefined;
  let prompt: SessionEvent | undefined;
  let end: SessionEvent | undefined;
  let waitingApproval = false;
  for (const event of events) {
    if (closesWork(event)) {
      if (event.kind === "turn_completed" && isForAnotherTurn(event, start && turnIdOf(start))) continue;
      end = event;
      start = opening = prompt = undefined;
      waitingApproval = false;
    } else if (event.kind === "turn_started") {
      start = event;
      waitingApproval = false;
    } else if (event.kind === "status" && (event.status === "running" || event.status === "starting")) {
      opening ??= event;
      waitingApproval = false;
    } else if (event.kind === "user_message" && !start) {
      prompt = event;
    } else if (event.kind === "approval_requested" || (event.kind === "status" && event.status === "waiting_approval")) {
      waitingApproval = true;
    } else if (event.kind === "approval_resolved") {
      waitingApproval = false;
    }
  }
  if (waitingApproval) return;

  const signal = start ?? opening;
  const snapshotActive = session?.status === "starting" || session?.status === "running";
  // The daemon publishes an event before updating the renderer's session snapshot.
  const eventStarted = signal !== undefined && signal.seq > (session?.eventCount ?? 0);
  const newStartup = session?.status === "starting" && end !== undefined && end.seq <= session.eventCount &&
    Date.parse(session.updatedAt) > Date.parse(end.createdAt);
  const active = eventStarted || (snapshotActive && (signal !== undefined || !end || newStartup));
  const provisional = pendingSendAt !== undefined && (!end || pendingSendAt > Date.parse(end.createdAt))
    ? pendingSendAt : undefined;
  if (!active && provisional === undefined) return;

  const observed = active ? start : undefined;
  const sentAfterStartup = prompt && provisional !== undefined && Date.parse(prompt.createdAt) >= provisional;
  const currentPrompt = active || sentAfterStartup ? prompt : undefined;
  const recorded = currentPrompt ?? (active ? opening : undefined);
  let startedAt = provisional;
  if (observed) startedAt = Date.parse(observed.createdAt);
  else if (startedAt === undefined) {
    if (recorded) startedAt = Date.parse(recorded.createdAt);
    else if (snapshotActive && (session.eventCount === 0 || newStartup)) startedAt = Date.parse(session.updatedAt);
  }
  return {
    startedAt: Number.isFinite(startedAt) ? startedAt : undefined,
    beforeSeq: observed?.seq ?? (currentPrompt ? currentPrompt.seq + 1 : active ? opening?.seq : undefined),
  };
}

export function formatWorkElapsed(startedAt: number, now: number) {
  const elapsed = Math.max(0, Math.floor((now - startedAt) / 1000));
  const hours = Math.floor(elapsed / 3600);
  const minutes = Math.floor(elapsed / 60) % 60;
  if (hours) return t("{0} 小时 {1} 分 {2} 秒", hours, minutes, elapsed % 60);
  if (minutes) return t("{0} 分 {1} 秒", minutes, elapsed % 60);
  return t("{0} 秒", elapsed);
}

export const LONG_RUNNING_COMMAND_MS = 30 * 60_000;

export function formatCommandRunningElapsed(startedAt: number, now: number) {
  const minutes = Math.max(0, Math.floor((now - startedAt) / 60_000));
  if (minutes < 60) return t("命令已运行 {0} 分钟", minutes);
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest
    ? t("命令已运行 {0} 小时 {1} 分钟", hours, rest)
    : t("命令已运行 {0} 小时", hours);
}

export function longRunningCommandLabel(entry: ToolEntry, now: number): string | undefined {
  if (entry.status !== "running" || !isCommandTool(entry.name)) return undefined;
  const startedAt = Date.parse(entry.at);
  if (!Number.isFinite(startedAt) || now - startedAt < LONG_RUNNING_COMMAND_MS) return undefined;
  return formatCommandRunningElapsed(startedAt, now);
}

export function oldestRunningCommand(entries: readonly (InlineEntry | ActionEntry)[]): ToolEntry | undefined {
  let oldest: ToolEntry | undefined;
  let oldestAt = Infinity;
  const visit = (entry: InlineEntry | ActionEntry) => {
    if (entry.kind === "actions") {
      for (const inner of entry.entries) visit(inner);
      return;
    }
    if (entry.kind !== "tool" || entry.status !== "running" || !isCommandTool(entry.name)) return;
    const startedAt = Date.parse(entry.at);
    if (Number.isFinite(startedAt) && startedAt < oldestAt) {
      oldest = entry;
      oldestAt = startedAt;
    }
  };
  for (const entry of entries) visit(entry);
  return oldest;
}

export function summarizeActions(entries: readonly ActionEntry[]) {
  let commands = 0;
  let searches = 0;
  let approvals = 0;
  let other = 0;
  const paths = new Set<string>();
  const states = new Set<ToolEntry["status"]>();
  let currentTool: ToolEntry | undefined;
  let lastSearch: ToolEntry | undefined;
  for (const entry of entries) {
    if (entry.kind === "approvalReceipt") {
      approvals++;
      continue;
    }
    if (entry.status) states.add(entry.status);
    const changes = confirmedChanges(entry);
    for (const { path } of changes) paths.add(path);
    if (entry.kind === "tool" && entry.status === "running") currentTool = entry;
    if (entry.kind === "tool" && isCommandTool(entry.name)) commands++;
    else if (entry.kind === "tool" && entry.name === "web_search") {
      searches++;
      lastSearch = entry;
    } else if (!changes.length) other++;
  }
  return { commands, files: paths.size, searches, approvals, other, states, currentTool, lastSearch };
}

export function isCommandTool(name: string) {
  return name === "bash" || name === "command" || name === "exec";
}

export function isReadTool(name: string) {
  return name === "read" || name === "files/read" || /(?:^|\/)(?:read|view)_?file$/i.test(name);
}

function isSearchTool(name: string) {
  return name === "search" || name === "grep" || name === "glob";
}

function confirmedChanges(entry: WorkAction) {
  return !entry.status || entry.status === "completed" ? entry.changes?.filter(({ path }) => path) ?? [] : [];
}

export function isWorkIssue(entry: WorkAction) {
  return entry.status === "failed" || entry.status === "declined" || entry.status === "interrupted" ||
    (entry.kind === "tool" && entry.agenta?.outcome === "paused");
}

export function summarizeWorkEntries(entries: readonly InlineEntry[]): TurnWorkSummary {
  let readsWithoutPaths = 0;
  let commands = 0;
  let searches = 0;
  let webSearches = 0;
  let approvals = 0;
  let other = 0;
  let thoughts = 0;
  let totalTools = 0;
  let incompleteTools = 0;
  let runningTools = 0;
  const issues: WorkAction[] = [];
  const agenta: TurnWorkSummary["agenta"] = [];
  let turnInterrupted = false;
  const readPaths = new Set<string>();
  const changedPaths = new Set<string>();
  const states = new Set<ToolEntry["status"]>();
  let activeSearch: ToolEntry | undefined;
  let lastSearch: ToolEntry | undefined;

  const visitAction = (entry: ActionEntry) => {
    if (entry.kind === "approvalReceipt") {
      approvals++;
      return;
    }
    totalTools++;
    if (entry.status) states.add(entry.status);
    if (isWorkIssue(entry)) issues.push(entry);
    if (entry.kind === "tool" && entry.agenta) agenta.push({ ...entry.agenta, subject: entry.title });
    const webSearch = entry.kind === "tool" && entry.name === "web_search";
    if (webSearch) {
      lastSearch = entry;
      if (entry.status === "running") activeSearch = entry;
    }
    if (entry.status && entry.status !== "completed") {
      incompleteTools++;
      if (entry.status === "running") runningTools++;
      return;
    }
    const changes = confirmedChanges(entry);
    for (const { path } of changes) changedPaths.add(path);
    if (entry.kind === "tool") {
      if (isCommandTool(entry.name)) commands++;
      else if (webSearch) webSearches++;
      else if (isSearchTool(entry.name)) searches++;
      else if (isReadTool(entry.name)) {
        if (entry.readPaths?.length) {
          for (const path of entry.readPaths) readPaths.add(path);
        } else {
          readsWithoutPaths++;
        }
      } else if (entry.agenta || !changes.length) {
        other++;
      }
    } else if (!changes.length) {
      other++;
    }
  };

  for (const entry of entries) {
    if (entry.kind === "reasoning") {
      if (entry.text.trim()) thoughts++;
    } else if (entry.kind === "actions") {
      if (entry.turnInterrupted) turnInterrupted = true;
      for (const inner of entry.entries) visitAction(inner);
    } else if (entry.kind === "tool" || entry.kind === "file" || entry.kind === "approvalReceipt") {
      visitAction(entry);
    }
  }

  return {
    reads: readPaths.size + readsWithoutPaths,
    files: changedPaths.size,
    commands,
    searches,
    webSearches,
    approvals,
    other,
    agenta,
    thoughts,
    totalTools,
    incompleteTools,
    runningTools,
    issues,
    turnInterrupted,
    states,
    activeSearch,
    lastSearch,
  };
}

export function formatWorkSummary(summary: TurnWorkSummary, english = false): string {
  const parts: string[] = [];
  const actions = new Map<string, number>();
  for (const { label, outcome, subject } of summary.agenta) {
    const state = outcome ? t(agentaOutcomeLabels[outcome]) : "";
    const action = [t(label), summary.agenta.length === 1 && subject, state].filter(Boolean).join(" · ");
    actions.set(action, (actions.get(action) ?? 0) + 1);
  }
  for (const [action, count] of actions) parts.push(count > 1 ? `${action} × ${count}` : action);
  if (summary.reads) parts.push(t("已读取 {0} 个文件", summary.reads));
  if (summary.files) parts.push(t("变更 {0} 个文件", summary.files));
  if (summary.commands) parts.push(t("已运行 {0} 条命令", summary.commands));
  if (summary.webSearches) parts.push(t("联网搜索 {0} 次", summary.webSearches));
  if (summary.activeSearch) parts.push(t("正在联网搜索…"));
  if (summary.searches) parts.push(t("已搜索 {0} 次", summary.searches));
  const calls = summary.other + summary.incompleteTools - (summary.activeSearch ? 1 : 0) - summary.agenta.length;
  if (calls) parts.push(t("工具调用 {0} 次", calls));

  if (!parts.length) {
    if (summary.approvals) return t("已批准 {0} 项操作", summary.approvals);
    if (summary.thoughts > 1) return t("已思考 {0} 次", summary.thoughts);
    if (summary.thoughts === 1) return t("思考过程");
    return "";
  }
  if (parts.length === 1) return parts[0];
  if (!english) return parts.join("，");
  const lastSep = parts.length > 2 ? ", and " : " and ";
  return `${parts.slice(0, -1).join(", ")}${lastSep}${parts.at(-1)}`;
}

export function extractLatestWork(entries: readonly InlineEntry[]): TurnWorkLive {
  let plan: PlanEntry | undefined;
  let reasoning: ReasoningEntry | undefined;
  let latestAction: ToolEntry | FileEntry | undefined;
  let latestRunningAction: ToolEntry | FileEntry | undefined;

  const visitAction = (entry: ActionEntry) => {
    if (entry.kind === "approvalReceipt") return;
    latestAction = entry;
    if (entry.status === "running") latestRunningAction = entry;
  };

  for (const entry of entries) {
    if (entry.kind === "plan" && entry.steps.length) {
      plan = entry;
    } else if (entry.kind === "reasoning" && entry.text.trim()) {
      reasoning = entry;
    } else if (entry.kind === "actions") {
      for (const inner of entry.entries) visitAction(inner);
    } else if (entry.kind === "tool" || entry.kind === "file") {
      visitAction(entry);
    }
  }
  return {
    plan,
    reasoning,
    action: latestRunningAction ?? latestAction,
  };
}

function isProcessSpanCandidate(row: CompactEntry): row is InlineEntry {
  if (row.kind === "assistant" && row.keepVisible) return false;
  return (
    row.kind === "actions" ||
    row.kind === "reasoning" ||
    row.kind === "plan" ||
    row.kind === "tool" ||
    row.kind === "file" ||
    row.kind === "approvalReceipt" ||
    row.kind === "assistant"
  );
}

function isNativeAskQuestionTool(entry: Pick<ToolEntry, "name" | "title" | "input">): boolean {
  if (entry.name === "ask_question" || entry.title === "Run ask_question") return true;
  if (!entry.title.includes("ask_question")) return false;
  return Array.isArray(asRecord(entry.input).questions);
}

function isQuestionTool(entry: ToolEntry): boolean {
  return entry.name === "agenta/ask_user" || isNativeAskQuestionTool(entry);
}

function preservePrecedingAssistant(rows: CompactEntry[], fromIndex: number) {
  for (let index = rows.length - 1; index >= fromIndex; index--) {
    const row = rows[index];
    if (row.kind === "reasoning") continue;
    if (row.kind === "assistant") {
      rows[index] = { ...row, keepVisible: true };
      continue;
    }
    break;
  }
}

export function describeTurnWork(entries: InlineEntry[], live: boolean, hasTrailingAssistant = false): TurnWork {
  return {
    kind: "turnWork",
    seq: entries[0].seq,
    at: entries[0].at,
    live,
    entries,
    summary: summarizeWorkEntries(entries),
    latest: extractLatestWork(entries),
    hasTrailingAssistant,
  };
}

export function groupTurnWork(
  rows: readonly CompactEntry[],
  activeBeforeSeq?: number,
): DisplayEntry[] {
  const result: DisplayEntry[] = [];
  let index = 0;

  while (index < rows.length) {
    const row = rows[index];
    if (!isProcessSpanCandidate(row)) {
      result.push(row);
      index++;
      continue;
    }

    const span: InlineEntry[] = [];
    while (index < rows.length && isProcessSpanCandidate(rows[index])) {
      if (
        activeBeforeSeq !== undefined &&
        span.length > 0 &&
        span[0].seq < activeBeforeSeq &&
        rows[index].seq >= activeBeforeSeq
      ) {
        break;
      }
      span.push(rows[index] as InlineEntry);
      index++;
    }

    const trailingAssistants: InlineEntry[] = [];
    while (span.length > 0 && span.at(-1)?.kind === "assistant") {
      trailingAssistants.unshift(span.pop()!);
    }

    if (span.length > 0) {
      const live = activeBeforeSeq !== undefined && span.some((entry) => entry.seq >= activeBeforeSeq);
      if (!live && span.length === 1) {
        result.push(span[0]);
      } else {
        const hasTrailingAssistant =
          trailingAssistants.length > 0 || (index < rows.length && rows[index].kind === "assistant");
        result.push(describeTurnWork(span, live, hasTrailingAssistant));
      }
    }

    for (const assistant of trailingAssistants) {
      result.push(assistant);
    }
  }

  return result;
}

export function messageTimeMarkers(timeline: readonly TimelineEntry[]) {
  const markers = new Set<number>();
  let laterMinute: number | undefined;
  for (let index = timeline.length - 1; index >= 0; index--) {
    const entry = timeline[index];
    if (!isTimelineMessage(entry)) continue;
    const minute = Math.floor(Date.parse(entry.at) / 60_000);
    if (!Number.isFinite(minute)) continue;
    if (minute !== laterMinute) markers.add(entry.seq);
    laterMinute = minute;
  }
  return markers;
}

function canFoldWork(row: CompactEntry): row is InlineEntry {
  if (row.kind === "assistant") return !row.keepVisible;
  return row.kind === "reasoning" || row.kind === "plan" ||
    (row.kind === "actions" && !row.entries.some((entry) => entry.kind !== "approvalReceipt" && isWorkIssue(entry)));
}

export function compactInlineActivity(
  timeline: readonly TimelineEntry[], events: readonly SessionEvent[], sessionStatus?: SessionStatus,
): CompactEntry[] {
  type SummarySlot = { row: ReasoningEntry; itemId: string };
  const rows: CompactEntry[] = [];
  let actions: ActionGroup | undefined;
  const turnGroups: ActionGroup[] = [];
  let turnEndSeq: number | undefined;
  let summary: SummarySlot | undefined;
  let thought: ReasoningEntry | undefined;
  let activeTurnId: string | undefined;
  let turnStart: { event: SessionEvent; firstRow: number } | undefined;
  const thoughtsByItem = new Map<string, ReasoningEntry>();
  const summariesByItem = new Map<string, {
    summary: SummarySlot;
    parts: Map<number, string>;
    complete: boolean;
  }>();
  let rowIndex = 0;

  function finishThought() {
    if (thought) thought.status = "completed";
    thought = undefined;
  }

  function finishSummary() {
    if (summary) summary.row.status = "completed";
    summary = undefined;
  }

  function finishTurn(end: SessionEvent) {
    // A stopped turn may also contain failed tools. Keep their outcomes in the details.
    turnEndSeq ??= end.seq;
    const previous = end.kind === "notice" ? asRecord(end.data).previousTurnOutcome ?? "unknown" : undefined;
    if (isInterrupted(end.status) || previous === "interrupted" || previous === "unknown") {
      for (const group of turnGroups) group.turnInterrupted = true;
    }
    const start = turnStart;
    turnStart = undefined;
    if (!start || end.kind !== "turn_completed" || (end.status !== "completed" && end.status !== "end_turn")) return;
    const startedAt = Date.parse(start.event.createdAt);
    const endedAt = Date.parse(end.createdAt);
    if (!(endedAt - startedAt >= 1000)) return;

    let answer = rows.length - 1;
    for (; answer >= start.firstRow; answer--) {
      const row = rows[answer];
      if (row.kind === "proposedPlan" || (row.kind === "assistant" && row.finalSeq !== undefined)) break;
    }
    if (answer < start.firstRow) return;
    // A user can add a clarification just after the runtime starts the turn.
    let first = start.firstRow;
    while (first < answer && rows[first].kind === "user") first++;
    const entries: InlineEntry[] = [];
    // Keep user messages, failures, and other visible interruptions in their original order.
    let next = first;
    for (; next < answer; next++) {
      const row = rows[next];
      if (!canFoldWork(row)) break;
      if (row.kind !== "reasoning" || row.text.trim()) entries.push(row);
    }
    const firstRow = rows[first];
    if (next === first && firstRow?.kind === "assistant" && firstRow.keepVisible) return;
    rows.splice(first, next - first, {
      kind: "finishedWork",
      seq: start.event.seq,
      at: start.event.createdAt,
      elapsed: formatWorkElapsed(startedAt, endedAt),
      entries,
    });
  }

  for (const event of events) {
    if (event.kind === "turn_started") {
      activeTurnId = turnIdOf(event);
      turnStart = { event, firstRow: rows.length };
    }
    if (event.kind === "turn_started" || (event.kind === "user_message" && !turnStart)) {
      turnEndSeq = undefined;
      turnGroups.length = 0;
    }
    if (event.kind === "turn_completed" && isForAnotherTurn(event, activeTurnId)) continue;
    if (event.kind === "notice" && retriesTurn(asRecord(asRecord(event.data).networkRecovery), activeTurnId, turnEndSeq)) {
      for (const group of turnGroups) group.turnInterrupted = true;
    }
    if (event.kind === "question_requested") {
      preservePrecedingAssistant(rows, turnStart?.firstRow ?? 0);
    }
    const end = closesWork(event);
    const boundary = end || event.kind === "turn_started" || event.kind === "question_requested" || event.kind === "question_resolved";
    if (end) finishTurn(event);
    if (boundary) actions = undefined;
    if (boundary || event.kind === "approval_requested") {
      finishSummary();
      finishThought();
    }
    if (event.kind === "reasoning_delta" || event.kind === "reasoning") {
      const { source, isSummary, itemId, summaryIndex } = asRecord(event.data);
      if (typeof itemId !== "string" || !itemId || isForAnotherTurn(event, activeTurnId)) continue;
      const text = event.text ?? "";
      if (source === acpThoughtSource) {
        let row = thoughtsByItem.get(itemId);
        if (event.kind === "reasoning") {
          if (row && row === thought) finishThought();
          continue;
        }
        if (!text || row?.status === "completed") continue;
        if (!row) {
          finishThought();
          row = { kind: "reasoning", seq: event.seq, at: event.createdAt, text: "", status: "running" };
          thoughtsByItem.set(itemId, row);
          thought = row;
          rows.push(row);
        }
        if (!row.text.trim() && text.trim()) {
          finishSummary();
          actions = undefined;
        }
        row.text += text;
        continue;
      }
      if (isSummary !== true) continue;
      let item = summariesByItem.get(itemId);
      if (!item) {
        if (!text.trim()) continue;
        if (!summary) {
          finishThought();
          summary = {
            row: { kind: "reasoning", seq: event.seq, at: event.createdAt, text: "", status: "running" }, itemId,
          };
          rows.push(summary.row);
          actions = undefined;
        }
        summary.itemId = itemId;
        summary.row.status = "running";
        item = { summary, parts: new Map(), complete: false };
        summariesByItem.set(itemId, item);
      }
      // A later item in the same span owns the row, even if this item's completion arrives later.
      if (item.complete || item.summary.itemId !== itemId) continue;
      if (event.kind === "reasoning") {
        if (text.trim()) item.summary.row.text = text.trim();
        item.complete = true;
        item.summary.row.status = "completed";
      } else {
        const index = typeof summaryIndex === "number" ? summaryIndex : 0;
        item.parts.set(index, (item.parts.get(index) ?? "") + text);
        item.summary.row.text = [...item.parts]
          .sort(([left], [right]) => left - right)
          .map(([, part]) => part)
          .join("\n")
          .trim();
      }
      continue;
    }

    while (timeline[rowIndex]?.seq === event.seq) {
      const row = timeline[rowIndex++];
      if (row.kind === "tool" || row.kind === "file" || row.kind === "approvalReceipt") {
        if (row.kind === "tool" && isQuestionTool(row)) {
          preservePrecedingAssistant(rows, turnStart?.firstRow ?? 0);
        }
        finishThought();
        if (summary) summary.row.status = "completed";
        if (!actions) {
          actions = { kind: "actions", seq: row.seq, at: row.at, entries: [] };
          turnGroups.push(actions);
          rows.push(actions);
        }
        actions.entries.push(row);
      } else {
        if (row.kind === "plan" || row.kind === "question" || isTimelineMessage(row)) finishThought();
        actions = undefined;
        if (row.kind !== "plan") finishSummary();
        rows.push(row);
      }
    }
  }
  if (isIdleStatus(sessionStatus) || sessionStatus === "waiting_approval") {
    finishSummary();
    finishThought();
  }
  if (sessionStatus === "interrupted" && turnEndSeq === undefined) {
    for (const group of turnGroups) group.turnInterrupted = true;
  }
  return rows.filter((row) => row.kind !== "reasoning" || row.text.trim());
}

function isMcpError(result: unknown) {
  const { isError, is_error } = asRecord(result);
  return isError === true || is_error === true;
}

function toolResult(
  event: SessionEvent, exitCode: unknown, mcpError = false, previous?: ToolEntry["status"],
): ToolEntry["status"] {
  if (event.status === "declined") return "declined";
  if (isInterrupted(event.status)) return "interrupted";
  if (event.status === "failed" || (Number.isInteger(exitCode) && exitCode !== 0) || mcpError) {
    return "failed";
  }
  return previous ?? "completed";
}

function toolBlockText(block: unknown) {
  const item = asRecord(block);
  const content = item.type === "content" ? asRecord(item.content) : item;
  return content.type === "text" && typeof content.text === "string" ? content.text : undefined;
}

function toolOutputText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value == null) return "";
  const record = asRecord(value);
  const keys = Object.keys(record).filter((key) => key !== "isError" && key !== "is_error" && key !== "_meta");
  const blocks = Array.isArray(value) ? value : keys.length === 1 && keys[0] === "content" ? record.content : undefined;
  if (Array.isArray(blocks)) {
    const text = blocks.map(toolBlockText);
    if (text.every((part) => part !== undefined)) return text.join("\n");
  }
  if (typeof value === "object" && keys.every((key) => ["exitCode", "exit_code", "durationMs", "duration_ms"].includes(key))) return "";
  return JSON.stringify(value, null, 2) ?? "";
}

// Only the session-bound Agenta server has this argument and receipt format.
const agentaToolLabels = new Map([
  ["agenta/delegate", "委派"],
  ["agenta/check_delegations", "检查分工"],
  ["agenta/steer_delegation", "指导成员"],
  ["agenta/accept_delegation", "采纳结果"],
  ["agenta/cancel_delegation", "取消分工"],
  ["agenta/get_todo_context", "读取 Todo 上下文"],
  ["agenta/ask_user", "向用户提问"],
  ["agenta/schedule_followup", "添加定时跟进"],
  ["agenta/cancel_followup", "取消跟进"],
  ["agenta/recall", "检索记忆"],
  ["agenta/report_progress", "汇报进度"],
  ["agenta/request_approval", "请求审批"],
  ["agenta/link_pull_request", "关联 PR"],
  ["agenta/create_todo", "创建 Todo"],
]);

export const agentaOutcomeLabels = {
  created: "已创建分工",
  accepted: "已采纳",
  reviewed: "已验收",
  cancelled: "已取消",
  takenOver: "已接管",
  queued: "已排队",
  paused: "队列已暂停",
  sending: "发送中",
  unconfirmed: "发送状态未确认",
  empty: "暂无分工",
  settled: "无未结案分工",
  missing: "未找到分工",
};

function agentaReceipt(...sources: unknown[]) {
  for (const source of sources) {
    const content = asRecord(source).content ?? source;
    const text = Array.isArray(content)
      ? content.map(toolBlockText).filter((part) => part !== undefined).join("\n")
      : content;
    if (typeof text === "string" && text.trim()) return text;
  }
  return "";
}

function agentaArguments(input: unknown) {
  if (typeof input !== "string") return asRecord(input);
  try {
    return asRecord(JSON.parse(input));
  } catch {
    return {};
  }
}

// Antigravity wraps the arguments even after the runtime normalizes the tool name.
// Older events have the ACP kind's generic "bash" or "tool" instead.
function acpAgentaCall(event: SessionEvent, data: Record<string, unknown>) {
  const { kind, rawInput } = data;
  if (kind != null && kind !== "execute" && kind !== "other") return;
  const name = event.tool ?? "tool";
  if (name !== "bash" && name !== "tool" && !agentaToolLabels.has(name)) return;
  const input = agentaArguments(rawInput);
  const server = input.ServerName ?? input.serverName ?? input.server_name ?? input.server;
  // DSH puts the qualified name in the title and passes arguments directly.
  const prefix = "mcp__agenta__";
  if (name === "tool" && server == null && event.title?.startsWith(prefix)) {
    const qualified = "agenta/" + event.title.slice(prefix.length);
    if (agentaToolLabels.has(qualified)) return { name: qualified, args: rawInput };
  }
  const tool = input.ToolName ?? input.toolName ?? input.tool_name ?? input.tool;
  if (server !== "agenta" || typeof tool !== "string") return;
  const qualified = `agenta/${tool}`;
  if (!agentaToolLabels.has(qualified) || (agentaToolLabels.has(name) && name !== qualified)) return;
  return { name: qualified, args: input.Arguments ?? input.arguments };
}

const opaqueId = /[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}|[a-z\d_-]{28,}|(?:assignment|todo|session|workspace|agent)[_ ]?id\s*[:=：]|^(?:assignment|todo|session|workspace|agent)[_:-]\S+$/i;
const privateSubject = /(?:https?:\/\/|\/Users\/|\bBearer\s|\bsk-|(?:token|password|secret|api[_ -]?key|密钥|密码)\s*[:=：])/i;

function subjectPart(value: unknown, limit = 36) {
  if (typeof value !== "string") return "";
  const text = value.trim().split(/[\r\n]/, 1)[0].replace(/\s+/g, " ");
  if (opaqueId.test(text) || privateSubject.test(text)) return "";
  const chars = Array.from(text);
  return chars.length > limit ? chars.slice(0, limit).join("") + "…" : text;
}

function assignmentSubject(agent: unknown, title: unknown) {
  return [subjectPart(agent, 20), subjectPart(title)].filter(Boolean).join(" · ");
}

// Match the bridge's receipt headers only. The rest can contain arbitrary member replies,
// paths and quoted instructions, including words such as "失败" and "已排队".
// Closed history rows may append a timestamp and/or cancellation reason after the id.
const assignmentHeader = /^- \[(?:[未已]采纳|已取消|组长接管|\S+ \d+%)\] (.+?) · ([^·\r\n]+?)(?: · (?:assignment_id=|Todo ID: )(\S+)(?: · [^\r\n]+)?)?$/gm;
const settledHistoryDetail = /^当前没有未结案分工\s*[（(](?:另有\s*)?([^；;。）)\r\n]+)/;

function settledHistoryTotal(receipt: string) {
  const detail = receipt.match(settledHistoryDetail)?.[1];
  if (!detail) return 0;
  let total = 0;
  for (const [, count] of detail.matchAll(/(\d+)\s*项/g)) {
    const value = Number(count);
    if (Number.isSafeInteger(value)) total += value;
  }
  return total;
}
const steerHeaders = [
  ["paused", /^(.+?) 的会话已中断，队列保持暂停/],
  ["paused", /^(.+?) 的消息队列已暂停。/],
  ["queued", /^给 (.+?) 的补充说明已排队(?:[，。]|$)/],
  ["sending", /^正在向 (.+?) 发送补充说明(?:[，。]|$)/],
  ["unconfirmed", /^已提交给 (.+?) 的补充说明，无法确认发送状态。/],
] as const;

function describeAgentaTool(tool: ToolEntry, label: string, assignments: Map<string, string>, receipt: string) {
  const args = agentaArguments(tool.input);
  const id = args.assignment_id ?? args.todo_id;
  const target = typeof id === "string" ? assignments.get(id.trim()) ?? "" : "";
  const action: AgentaAction = { label };
  tool.agenta = action;
  tool.title = "";
  switch (tool.name) {
    case "agenta/delegate":
    case "agenta/check_delegations": {
      const created = tool.name === "agenta/delegate" ? receipt.match(/^(?:已替换旧分工 [^。]+，旧分工已取消。)?已为 (.+?) 创建分工。.*(?:\r?\n|$)/) : null;
      const list = created ? receipt.slice(created[0].length) : receipt;
      const rows = list.startsWith("- [") ? [...list.matchAll(assignmentHeader)] : [];
      for (const [, title, agent, key] of rows) {
        const subject = assignmentSubject(agent, title);
        if (key && subject) assignments.set(key, subject);
      }
      const [, title, agent] = rows[0] ?? [];
      if (tool.name === "agenta/delegate") {
        if (created) action.outcome = "created";
        tool.title = assignmentSubject(agent ?? created?.[1] ?? args.agent, args.title ?? title);
      } else if (receipt.startsWith("当前 Todo 还没有成员分工。")) {
        action.outcome = "empty";
      } else if (receipt.startsWith("当前没有未结案分工")) {
        action.outcome = "settled";
        const total = settledHistoryTotal(receipt);
        if (total > 0) tool.title = t("{0} 项历史已结案", total);
      } else if (receipt.startsWith("未找到这项分工，")) {
        action.outcome = "missing";
      } else {
        tool.title = rows.length > 1 ? t("{0} 项分工", rows.length) : assignmentSubject(agent, title) || target;
      }
      break;
    }
    case "agenta/steer_delegation": {
      if (args.resume_failed === true || args.resumeFailed === true) action.label = t("重试成员");
      tool.title = target;
      for (const [outcome, header] of steerHeaders) {
        const match = receipt.match(header);
        if (!match) continue;
        action.outcome = outcome;
        tool.title = subjectPart(match[1], 20) || target;
        break;
      }
      break;
    }
    case "agenta/accept_delegation": {
      const accepted = receipt.match(/^(已采纳分工|已验收)「(.+?)」(?:[。，]|$)/);
      if (accepted) action.outcome = accepted[1] === "已采纳分工" ? "accepted" : "reviewed";
      tool.title = subjectPart(accepted?.[2]) || target;
      break;
    }
    case "agenta/cancel_delegation": {
      const takenOver = args.taken_over === true || args.takenOver === true;
      const closed = receipt.match(/^(已取消分工|已接管分工)「(.+?)」(?:[。，]|$)/);
      if (takenOver || closed?.[1] === "已接管分工") action.label = t("接管分工");
      if (closed) {
        action.outcome = closed[1] === "已接管分工" ? "takenOver" : "cancelled";
        tool.title = subjectPart(closed[2]) || target;
      } else {
        tool.title = target;
      }
      break;
    }
    case "agenta/request_approval":
    case "agenta/create_todo":
      if (tool.name === "agenta/request_approval" && agentaArguments(args.action).kind === "todoComplete") action.label = "提交验收";
      tool.title = subjectPart(args.title);
      break;
    case "agenta/report_progress":
      if (typeof args.percent === "number" && args.percent >= 0 && args.percent <= 100) tool.title = args.percent + "%";
      break;
    case "agenta/link_pull_request":
      if (typeof args.number === "number" && args.number > 0) tool.title = "#" + args.number;
      break;
  }
}

function toolReadPaths(input: unknown, locations: unknown): string[] {
  const paths = (values: unknown[]) => [...new Set(values.filter((value): value is string =>
    typeof value === "string" && Boolean(value.trim()),
  ))];
  const reported = Array.isArray(locations) ? paths(locations.map((location) => asRecord(location).path)) : [];
  if (reported.length) return reported;
  const args = asRecord(input);
  if (Array.isArray(args.paths)) return paths(args.paths);
  return paths([args.path ?? args.filePath ?? args.file_path ?? args.relativePath ?? args.fileName ?? args.filename]);
}

const approvalCancelWords = ["取消", "cancel", "abort"];
const approvalRejectWords = ["拒绝", "deny", "reject", "decline"];
const approvalApproveWords = ["批准", "允许", "approve", "allow", "accept"];

function exactApprovalWord(text: string, words: readonly string[]) {
  return words.includes(text.trim().toLowerCase());
}

function nativeApprovalText(option: ApprovalOption | undefined): string | undefined {
  const label = option?.label?.trim();
  if (!label) return undefined;
  const normalized = label.toLowerCase();
  if (exactApprovalWord(normalized, approvalCancelWords)) return t("已取消审批");
  if (exactApprovalWord(normalized, approvalRejectWords)) return t("已拒绝");
  if (exactApprovalWord(normalized, approvalApproveWords)) {
    return nativeApprovalOutcome(option) === false ? t(label) : t("已批准");
  }
  return t(label);
}

function nativeApprovalOutcome(option: ApprovalOption | undefined): boolean | undefined {
  if (!option) return undefined;
  const tone = option.tone?.trim().toLowerCase();
  if (tone === "primary") return true;
  if (tone === "danger") return false;
  const label = option.label?.trim() ?? "";
  if (exactApprovalWord(label, approvalApproveWords)) return true;
  if (exactApprovalWord(label, approvalRejectWords) || exactApprovalWord(label, approvalCancelWords)) return false;
  return undefined;
}

function approvalResult(decision: string, option?: ApprovalOption): string {
  const native = nativeApprovalText(option);
  if (native) return native;
  switch (decision) {
    case "acceptForSession":
    case "approved_for_session":
      return t("已批准本次会话");
    case "accept":
    case "approved":
      return t("已批准");
    case "decline":
    case "rejected":
    case "denied":
      return t("已拒绝");
    case "cancel":
    case "cancelled":
    case "abort":
      return t("已取消审批");
    case "expired":
      return t("审批已失效");
    default:
      return t("审批已处理");
  }
}

export function isTimelineMessage(entry: TimelineEntry): entry is TimelineMessage {
  return entry.kind === "user" || entry.kind === "assistant" || entry.kind === "proposedPlan";
}

export function findMessageAnchor(timeline: readonly TimelineEntry[], seq: number): number | undefined {
  return timeline.find((entry) =>
    isTimelineMessage(entry) && (entry.seq === seq ||
      (entry.kind === "assistant" && entry.sourceSeqs.includes(seq))),
  )?.seq;
}

export function buildTimeline(
  events: readonly SessionEvent[],
  view: TimelineView,
  sessionStatus?: SessionStatus,
  composerOnline = true,
): TimelineEntry[] {
  const inline = view === "inline";
  const entries: TimelineEntry[] = [];
  const assistantItems = new Map<string | undefined, AssistantItem>();
  const activeTools = new Map<string, ToolEntry>();
  const toolsById = new Map<string, ToolEntry>();
  const assignments = new Map<string, string>();
  const legacyToolTitles = new WeakMap<ToolEntry, string>();
  const reportedToolResults = new WeakSet<ToolEntry>();
  const pendingOutput = new Map<string, string>();
  const failureRows = new Map<string, FeedbackEntry>();
  const retryCauses = new Set<FeedbackEntry>();
  const superseded = new Set<TimelineEntry>();
  let turnEndSeq: number | undefined;
  let retrying = false;
  let cancelledRetry: FeedbackEntry | undefined;
  let interruption: FeedbackEntry | undefined;
  let stopRequested = false;
  const approvals = new Map<string, ApprovalRequest>();
  let activePlan: PlanEntry | undefined;
  let activeTurnId: string | undefined;
  let lastDelta: AssistantItem | undefined;
  let lastAcpThoughtSeq = 0;
  let earlierAssistantText = "";
  let lastModelHandoff: ModelHandoff | undefined;
  let hadMemories = false;
  const pendingWatchdogNotices: FeedbackEntry[] = [];
  const questionEntries = new Map<string, QuestionEntry>();
  const questionAliases = new Map<string, QuestionEntry>();
  const durableQuestionIds = new Set<string>();
  const durableResolvedIds = new Set<string>();
  const mediaRejectedTurns = new Set<string>();
  for (const event of events) {
    if (event.kind !== "turn_completed") continue;
    const eventData = asRecord(event.data);
    if (eventData.waitingQuestion === true && eventData.mediaRejected === true) {
      const id = asRecord(eventData.turn).id;
      if (typeof id === "string" && id) mediaRejectedTurns.add(id);
    }
  }

  function finishUnreportedTools(turnStatus?: string | null) {
    const cleanEnd = turnStatus === "end_turn" || turnStatus === "completed";
    for (const tool of activeTools.values()) {
      tool.status = cleanEnd && isNativeAskQuestionTool(tool) ? "completed" : "interrupted";
    }
    activeTools.clear();
  }

  function finishInlinePlan() {
    if (inline && activePlan) {
      activePlan.inactive = true;
      activePlan = undefined;
    }
  }

  function showInlineFailure(source: TimelineSource, message?: string | null, retryCause = false) {
    const detail = message?.trim() ?? "";
    let entry = failureRows.get(detail) ?? failureRows.get("");
    if (!entry) {
      if (!detail && failureRows.size) return;
      entry = { kind: "error", text: detail || t("回合失败"), ...source };
      entries.push(entry);
    } else if (detail && failureRows.has("")) {
      entry.text = detail;
      failureRows.delete("");
    }
    failureRows.set(detail, entry);
    if (retryCause) retryCauses.add(entry);
  }

  function showInterruption(source: TimelineSource) {
    if (interruption) return;
    interruption = { kind: "notice", text: t(stopRequested ? "已停止" : "已打断"), turnInterrupted: true, noticeTone: "warning", ...source };
    entries.push(interruption);
  }

  for (const event of events) {
    const source = { seq: event.seq, at: event.createdAt };
    const data = asRecord(event.data);
    const itemId = typeof data.itemId === "string" && data.itemId ? data.itemId : undefined;
    const interaction = readInteraction(event.data);
    if (interaction?.state === "resolved") {
      const entry = questionAliases.get(interaction.id) ?? questionEntries.get(interaction.id);
      if (entry && entry.status === "pending") {
        entry.status = questionStatusForOutcome(interaction.outcome);
        if (interaction.outcome) entry.outcome = interaction.outcome;
      }
      const resolvedRequestId = typeof data.requestId === "string" ? data.requestId : undefined;
      const durable = readQuestionDurable(event.data)
        || durableQuestionIds.has(interaction.id)
        || Boolean(resolvedRequestId && durableQuestionIds.has(resolvedRequestId))
        || Boolean(entry?.durable);
      if (durable) durableResolvedIds.add(interaction.id);
    }
    if (inline && event.kind === "turn_started") activeTurnId = turnIdOf(event);
    if (inline && event.kind === "turn_completed" && isForAnotherTurn(event, activeTurnId)) continue;
    if (pendingWatchdogNotices.length && !isForAnotherTurn(event, activeTurnId)) {
      const startsTurn = event.kind === "turn_started" ||
        (event.kind === "status" && event.status === "starting");
      if (startsTurn || closesWork(event)) {
        // A reminder from a turn that failed or stopped without progress must
        // not be recovered by the next turn's output.
        pendingWatchdogNotices.length = 0;
      } else if (isWatchdogProgress(event, data)) {
        for (const notice of pendingWatchdogNotices) {
          notice.watchdog = "recovered";
          notice.noticeTone = "success";
        }
        pendingWatchdogNotices.length = 0;
      }
    }
    if (inline && event.kind === "reasoning_delta" && data.source === acpThoughtSource && itemId &&
        event.text?.trim() && !isForAnotherTurn(event, activeTurnId)) {
      lastAcpThoughtSeq = event.seq;
    }
    if (event.kind === "assistant_delta" || event.kind === "assistant_message") {
      let text = event.text ?? "";
      const complete = event.kind === "assistant_message";
      // A Codex async mid-turn message is commentary while the turn keeps
      // running; it must not become the final answer that enables continuing.
      const midTurnAsync = complete && data.midTurnAsync === true;
      let item = assistantItems.get(itemId);
      if (inline && !itemId && item) {
        // ACP sends one final message even when activity separates its reply segments.
        if (!complete && text.trim() && (entries.at(-1) !== item.entry || lastAcpThoughtSeq > item.entry.seq)) {
          earlierAssistantText += item.entry.text;
          item = undefined;
        } else if (complete && earlierAssistantText && text.startsWith(earlierAssistantText)) {
          text = text.slice(earlierAssistantText.length);
        }
      }
      // Some runtimes stream with an ID and send the matching final text without one.
      if (!item && !itemId && complete) {
        const matches = (candidate: AssistantItem) => !candidate.complete && text.startsWith(candidate.entry.text);
        item = lastDelta && matches(lastDelta)
          ? lastDelta
          : Array.from(assistantItems.values()).reverse().find(matches);
      }
      if (!item) {
        if (!text) continue;
        item = { entry: { kind: "assistant", text: "", sourceSeqs: [], ...source }, complete: false };
        entries.push(item.entry);
        if (itemId || !complete) assistantItems.set(itemId, item);
      }
      item.entry.sourceSeqs.push(event.seq);
      if (complete) {
        if (text.trim()) item.entry.text = text;
        if (midTurnAsync) {
          item.entry.midTurnAsync = true;
          delete item.entry.finalSeq;
        } else {
          item.entry.finalSeq = event.seq;
        }
        item.complete = true;
        if (!itemId) {
          assistantItems.delete(undefined);
          earlierAssistantText = "";
        }
      } else if (!item.complete) {
        item.entry.text += text;
        lastDelta = item;
      }
      continue;
    }
    if (event.kind === "turn_started" || event.kind === "user_message") {
      failureRows.clear();
      retryCauses.clear();
      retrying = false;
      turnEndSeq = undefined;
      cancelledRetry = undefined;
      interruption = undefined;
      stopRequested = false;
    }
    if (inline && closesWork(event)) turnEndSeq ??= event.seq;
    if (inline && !isForAnotherTurn(event, activeTurnId)) {
      if (typeof data.interruptRequested === "boolean") stopRequested = data.interruptRequested;
      else if (data.stopRequested === true || (event.kind === "notice" && event.text === "已请求打断当前回合。")) {
        stopRequested = true;
      }
    }
    if (event.kind === "turn_started" || event.kind === "turn_completed") {
      if (event.kind === "turn_completed" && (isInterrupted(event.status) || event.status === "failed")) {
        for (const item of assistantItems.values()) {
          if (!item.complete && item.entry.text.trim()) item.entry.interrupted = true;
        }
      }
      assistantItems.clear();
      earlierAssistantText = "";
      finishInlinePlan();
      activePlan = undefined;
      lastDelta = undefined;
      finishUnreportedTools(event.kind === "turn_completed" ? event.status : undefined);
      for (const entry of questionEntries.values()) {
        if (entry.status !== "pending") continue;
        if (event.kind === "turn_started") {
          const startedTurnId = asRecord(data.turn).id ?? data.turnId;
          if (entry.delivery === "rpc") entry.status = "ended";
          else if (entry.delivery === "prompt"
            && !(typeof startedTurnId === "string" && mediaRejectedTurns.has(startedTurnId))) {
            entry.status = "ended";
          }
        } else {
          const completedTurnId = asRecord(data.turn).id;
          if (entry.delivery === "rpc") {
            if (!entry.turnId || typeof completedTurnId !== "string" || entry.turnId === completedTurnId) {
              entry.status = "ended";
            }
          } else if (entry.delivery === "prompt" && data.waitingQuestion !== true) {
            if (!entry.turnId || typeof completedTurnId !== "string" || entry.turnId === completedTurnId) {
              entry.status = "ended";
            }
          }
        }
      }
      if (!inline || event.kind === "turn_started") {
        toolsById.clear();
        pendingOutput.clear();
      }
    } else if (event.kind === "user_message") {
      // Codex can insert a user message while identified items are still streaming.
      if (lastDelta === assistantItems.get(undefined)) lastDelta = undefined;
      assistantItems.delete(undefined);
      earlierAssistantText = "";
    } else if (event.kind === "status" && isIdleStatus(event.status)) {
      finishUnreportedTools();
      finishInlinePlan();
    }

const legacyQuestionAnswerPattern =
  /^用户已回答你在这段会话提出的问题（([^）]+)）。\n\n问题\n([\s\S]*?)\n\n答复\n([\s\S]+)$/;

function parseQuestionAnswer(
  text: string,
  data: Record<string, unknown>,
): QuestionAnswerMeta | undefined {
  const qa = asRecord(data.questionAnswer);
  if (typeof qa.question === "string" && typeof qa.answer === "string" && qa.answer.trim()) {
    return {
      actionId: typeof qa.actionId === "string" ? qa.actionId : undefined,
      question: qa.question.trim(),
      answer: qa.answer,
    };
  }
  const match = legacyQuestionAnswerPattern.exec(text);
  if (!match) return undefined;
  return {
    actionId: match[1],
    question: match[2].trim(),
    answer: match[3],
  };
}

function parseUndeliveredQuestionAnswer(value: unknown): UndeliveredQuestionAnswerMeta | undefined {
  const raw = asRecord(value);
  if (!raw || typeof raw.answer !== "string" || !raw.answer.trim()) return undefined;
  return {
    actionId: typeof raw.actionId === "string" ? raw.actionId : undefined,
    question: typeof raw.question === "string" ? raw.question : "",
    answer: raw.answer,
    error: typeof raw.error === "string" ? raw.error : undefined,
  };
}

function questionStatusForOutcome(outcome: string | undefined): TimelineQuestionStatus {
  switch (outcome) {
    case "answered":
      return "answered";
    case "dismissed":
      return "dismissed";
    case "superseded_by_user_message":
      return "superseded";
    case "cancelled":
    case "canceled":
    case "expired":
      return "cancelled";
    default:
      return "ended";
  }
}

function questionAnswerFromResolution(data: Record<string, unknown>): string | undefined {
  if (typeof data.answer === "string" && data.answer.trim()) return data.answer.trim();
  const answers = asRecord(data.answers);
  const values = Object.values(answers).flatMap((value) => {
    if (Array.isArray(value)) {
      return value.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "");
    }
    return typeof value === "string" && value.trim() ? [value] : [];
  });
  return values.length ? values.join("、") : undefined;
}

    if (event.kind === "notice" || event.kind === "status") {
      const { from, to } = asRecord(data.modelHandoff);
      const marker = typeof from === "string" && from.trim() && typeof to === "string" && to.trim()
        ? { from, to }
        : undefined;
      const legacy = !marker && event.kind === "notice" ? legacyModelHandoffPattern.exec(event.text?.trim() ?? "") : null;
      const handoff = marker ?? (legacy && { from: legacy[1], to: legacy[2] });
      if (handoff) {
        // Codex can repeat an old resume warning until another switch is recorded.
        if (marker || handoff.from !== lastModelHandoff?.from || handoff.to !== lastModelHandoff?.to) {
          entries.push({ kind: "modelHandoff", ...handoff, ...source });
          lastModelHandoff = handoff;
        }
        if (event.kind === "notice") continue;
      }
    }

    switch (event.kind) {
      case "question_requested": {
        if (view === "execution") break;
        const request = readQuestionRequest(event.data);
        if (!request) break;
        const durable = readQuestionDurable(event.data);
        const interactionId = interaction?.id;
        if (durable && (durableResolvedIds.has(request.requestId)
          || Boolean(interactionId && durableResolvedIds.has(interactionId)))) break;
        const existing = questionEntries.get(request.requestId);
        if (existing && (existing.status === "pending" || durable)) break;
        if (durable) {
          durableQuestionIds.add(request.requestId);
          if (interactionId) durableQuestionIds.add(interactionId);
        }
        const keys = new Set<string>();
        if (itemId) keys.add(itemId);
        keys.add(request.requestId);
        let replacedIndex = -1;
        for (const key of keys) {
          const assistant = assistantItems.get(key);
          if (!assistant) continue;
          const entryIndex = entries.indexOf(assistant.entry);
          if (entryIndex >= 0) {
            entries.splice(entryIndex, 1);
            if (replacedIndex < 0) replacedIndex = entryIndex;
          }
          assistantItems.delete(key);
          if (lastDelta === assistant) lastDelta = undefined;
        }
        const turnId = typeof data.turnId === "string" && data.turnId ? data.turnId : undefined;
        const entry: QuestionEntry = {
          kind: "question",
          seq: event.seq,
          at: event.createdAt,
          requestId: request.requestId,
          ...(itemId ? { itemId } : {}),
          ...(turnId ? { turnId } : {}),
          delivery: readQuestionDelivery(event.data),
          blocking: readQuestionBlocking(event.data),
          textOnly: readQuestionTextOnly(event.data),
          allowDismiss: readQuestionDismissible(event.data),
          ...(interaction?.durability === "durable" ? { durable: true } : {}),
          questions: request.questions,
          status: "pending",
        };
        if (replacedIndex >= 0) entries.splice(replacedIndex, 0, entry);
        else entries.push(entry);
        questionEntries.set(request.requestId, entry);
        if (interaction?.id) questionAliases.set(interaction.id, entry);
        break;
      }
      case "question_resolved": {
        const rawRequestId = typeof data.requestId === "string" ? data.requestId : undefined;
        const requestId = rawRequestId ?? interaction?.id;
        const entry = (requestId
          ? questionEntries.get(requestId) ?? questionAliases.get(requestId)
          : undefined)
          ?? (interaction?.id ? questionAliases.get(interaction.id) ?? questionEntries.get(interaction.id) : undefined);
        const durable = readQuestionDurable(event.data)
          || Boolean(rawRequestId && durableQuestionIds.has(rawRequestId))
          || Boolean(interaction?.id && durableQuestionIds.has(interaction.id))
          || Boolean(entry?.durable);
        if (durable) {
          if (rawRequestId) durableResolvedIds.add(rawRequestId);
          if (interaction?.id) durableResolvedIds.add(interaction.id);
        }
        if (entry) {
          const outcome = typeof data.outcome === "string" ? data.outcome : undefined;
          const answer = questionAnswerFromResolution(data);
          entry.status = outcome ? questionStatusForOutcome(outcome) : answer ? "answered" : "ended";
          if (outcome) entry.outcome = outcome;
          if (answer) entry.answer = answer;
        }
        break;
      }
      case "user_message": {
        const text = event.text ?? "";
        const notice = automaticMessage(data);
        if (carriesQuestionAnswer(data)) {
          // Answer metadata resolves one targeted request, never sibling questions.
          const answer = readQuestionAnswerText(data);
          for (const actionId of readQuestionAnswerActionIds(data)) {
            const entry = questionEntries.get(actionId) ?? questionAliases.get(actionId);
            if (!entry) continue;
            entry.status = "answered";
            if (entry.durable || durableQuestionIds.has(actionId)) durableResolvedIds.add(actionId);
            if (answer) entry.answer = answer;
          }
        } else if (!notice && !data.queueId) {
          for (const entry of questionEntries.values()) {
            if (entry.status === "pending" && entry.delivery === "steer_or_message") {
              entry.status = "superseded";
              if (entry.durable || durableQuestionIds.has(entry.requestId)) {
                durableResolvedIds.add(entry.requestId);
              }
            }
          }
        }
        if (notice === "delegationFollowup") {
          entries.push({ kind: "notice", text: "成员已回复，Agenta 已通知组长核对交付", noticeTone: "success", ...source });
          break;
        }
        if (notice === "scheduledFollowup") {
          entries.push({
            kind: "notice",
            text: "定时跟进已触发",
            ...(text.trim() ? { detail: text.trim() } : {}),
            scheduledFollowup: true,
            ...source,
          });
          break;
        }
        if (notice === "autoResume") {
          entries.push({
            kind: "notice",
            text: data.reason === "manualResume"
              ? "已从中断处继续原会话"
              : "后台服务重启后已自动恢复原会话继续执行",
            noticeTone: "success",
            ...source,
          });
          break;
        }
        const questionAnswer = parseQuestionAnswer(text, data);
        entries.push({
          kind: "user",
          text,
          attachments: parseAttachments(data.attachments),
          ...(questionAnswer ? { questionAnswer } : {}),
          ...source,
        });
        break;
      }
      case "tool_started":
      case "tool_output_delta":
      case "tool_completed": {
        const input = asRecord(data.rawInput);
        const raw = asRecord(data.rawOutput);
        const item = asRecord(data.item);
        const command = data.command ?? item.command ?? input.CommandLine ?? input.command_line ?? input.commandLine ?? input.command;
        const cwd = data.cwd ?? item.cwd ?? input.Cwd ?? input.WorkingDirectory ?? input.working_dir ?? input.workingDir ?? input.cwd;
        const exitCode = data.exitCode ?? item.exitCode ?? raw.exitCode ?? raw.exit_code;
        const durationMs = data.durationMs ?? item.durationMs ?? raw.durationMs ?? raw.duration_ms;
        const hasCommand = typeof command === "string" && !!command.trim();
        const acp = hasCommand ? undefined : acpAgentaCall(event, data);
        const name = (!event.tool || event.tool === "tool") && hasCommand ? "bash" : acp?.name ?? event.tool ?? "tool";
        const query = inline && name === "web_search" && typeof data.query === "string" ? data.query.trim() : "";
        const title = query || (typeof command === "string" ? command : event.title ?? "");
        let key = itemId ? `id:${itemId}` : JSON.stringify([name, title]);
        if (!itemId && event.kind === "tool_completed" && event.title && !activeTools.has(key)) {
          // Older runtimes can repeat the provider title but omit the command from the result.
          const matches = [...activeTools].filter(([, tool]) =>
            tool.name === name && legacyToolTitles.get(tool) === event.title,
          );
          if (matches.length === 1) key = matches[0][0];
        }
        if (event.kind === "tool_output_delta") {
          const tool = activeTools.get(key) ?? (!itemId && activeTools.size === 1 ? activeTools.values().next().value : undefined);
          if (tool) {
            if (hasCommand && !tool.agenta) { tool.command = command; tool.title = command; }
            if (typeof cwd === "string") tool.cwd = cwd;
            if (event.text != null) tool.output = data.outputSnapshot ? event.text : tool.output + event.text;
          }
          else if (inline && itemId && !toolsById.has(itemId) && event.text != null) {
            // Codex can send file change output before reporting the changed files.
            pendingOutput.set(itemId, data.outputSnapshot ? event.text : (pendingOutput.get(itemId) ?? "") + event.text);
          }
          break;
        }

        const existing = activeTools.get(key) ?? (inline && itemId ? toolsById.get(itemId) : undefined);
        const tool: ToolEntry = existing ?? { kind: "tool", name, title, output: "", status: "running", ...source };
        if (tool.name === "tool" || (tool.name === "bash" && !tool.command && agentaToolLabels.has(name))) tool.name = name;
        const agentaLabel = agentaToolLabels.get(tool.name);
        if (hasCommand && !agentaLabel) { tool.command = command; tool.title = command; }
        if (typeof cwd === "string") tool.cwd = cwd;
        if (typeof exitCode === "number" && Number.isInteger(exitCode)) tool.exitCode = exitCode;
        const toolInput = data.arguments ?? item.arguments ?? (acp ? acp.args : data.rawInput);
        if (toolInput != null && (typeof toolInput !== "object" || Object.keys(toolInput).length ||
            (agentaLabel && tool.input == null))) tool.input = toolInput;
        if (isReadTool(tool.name)) {
          const paths = toolReadPaths(toolInput, data.locations);
          if (paths.length) tool.readPaths = paths;
        }
        if (existing && event.kind === "tool_started") break;
        if (!existing) {
          entries.push(tool);
          if (inline && itemId) {
            toolsById.set(itemId, tool);
            tool.output = pendingOutput.get(itemId) ?? "";
            pendingOutput.delete(itemId);
          }
        }
        if (!agentaLabel && (!tool.title || query)) tool.title = title;
        // Codex can repeat the tool name in text even when the reply is in result.content.
        const text = event.text?.trim();
        const echo = agentaLabel && (text === tool.name || text === tool.name.slice("agenta/".length) || text === event.title);
        let output = event.text && text && !echo ? event.text : "";
        const reported = reportedToolResults.has(tool);
        if (event.kind === "tool_started") {
          activeTools.set(key, tool);
          if (!itemId && event.title) legacyToolTitles.set(tool, event.title);
        } else {
          const result = data.result ?? item.result ?? data.rawOutput;
          const mcpError = isMcpError(result) || Boolean(agentaLabel && (raw.error || isMcpError(raw.result)));
          tool.status = toolResult(event, tool.exitCode, mcpError, reported ? tool.status : undefined);
          if (typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0) {
            tool.durationMs = durationMs;
          } else if (existing && !reported) {
            const elapsed = Date.parse(event.createdAt) - Date.parse(existing.at);
            if (elapsed > 0) tool.durationMs = elapsed;
          }
          reportedToolResults.add(tool);
          activeTools.delete(key);
          if (agentaLabel) output = agentaReceipt(result, asRecord(raw.result).content, data.content) || output;
          if (!output) {
            output = [raw.combinedOutput, raw.combined_output, raw.output, raw.text, raw.error]
              .find((part): part is string => typeof part === "string" && Boolean(part.trim())) ?? "";
            if (!output && !agentaLabel && !tool.output.trim() && inline) output = toolOutputText(result ?? data.content);
          }
        }
        if (output) tool.output = output;
        // Keep streamed text for inspection, but only a final receipt can confirm an action.
        if (agentaLabel && (!reported || output || tool.status !== "completed")) {
          const receipt = event.status === "completed" && tool.status === "completed" ? output.trim() : "";
          describeAgentaTool(tool, agentaLabel, assignments, receipt);
        }
        break;
      }
      case "file_change": {
        const changes = Array.isArray(data.changes)
          ? (data.changes as FileChange[])
          : [];
        if (inline) {
          const tool = itemId ? toolsById.get(itemId) : undefined;
          if (tool) {
            if (changes.length) tool.changes = changes;
          } else {
            const output = event.text || (itemId && pendingOutput.get(itemId)) || "";
            const status = toolResult(event, data.exitCode);
            if (changes.length || output || status !== "completed") {
              entries.push({ kind: "file", changes, output, status, ...source });
            }
            if (itemId) pendingOutput.delete(itemId);
          }
        } else if (changes.length || view === "execution") {
          entries.push({ kind: "file", changes, ...source });
        }
        break;
      }
      case "plan": {
        if (event.text?.trim()) {
          entries.push({ kind: "proposedPlan", text: event.text, ...source });
          break;
        }
        const steps = parsePlan(data);
        if (!steps.length) {
          if (inline && activePlan && (Array.isArray(data.steps) || Array.isArray(data.plan))) activePlan.steps = [];
          break;
        }
        if (view !== "execution" && activePlan) {
          activePlan.steps = steps;
        } else {
          activePlan = { kind: "plan", steps, ...source };
          entries.push(activePlan);
        }
        break;
      }
      case "approval_requested": {
        const request = data as unknown as ApprovalRequest;
        if (request.id) {
          approvals.set(request.id, request);
          if (view === "execution") entries.push({ kind: "approval", request, ...source });
        }
        break;
      }
      case "approval_resolved": {
        const decision = String(data.decision ?? event.status ?? "");
        const request = typeof data.approvalId === "string" ? approvals.get(data.approvalId) : undefined;
        const option = request?.options?.find((option) => option.id === decision);
        const text = approvalResult(decision, option);
        const outcome = nativeApprovalOutcome(option);
        const accepted = outcome ?? (option ? false : acceptedApprovalDecisions.has(decision));
        if (inline && accepted) {
          entries.push({ kind: "approvalReceipt", text, title: request?.title, ...source });
        } else {
          entries.push({ kind: "notice", text, noticeTone: "warning", ...source });
        }
        break;
      }
      case "status": {
        const status = event.status as keyof typeof sessionStatusLabel;
        if (view === "execution" && status && sessionStatusLabel[status]) {
          entries.push({ kind: "status", text: t(sessionStatusLabel[status]), ...source });
        } else if (inline && status === "failed" && !retrying) {
          showInlineFailure(source, event.text, true);
        } else if (inline && isInterrupted(status)) {
          showInterruption(source);
        }
        break;
      }
      case "turn_started":
        if (view === "execution") entries.push({ kind: "status", text: t("开始处理"), ...source });
        break;
      case "turn_completed":
        if (inline && event.status === "failed") {
          const { message } = asRecord(asRecord(data.turn).error);
          showInlineFailure(source, typeof message === "string" ? message : event.text, true);
        }
        if (inline && isInterrupted(event.status) && !data.superseded) {
          showInterruption(source);
        }
        if (view === "execution") entries.push({
          kind: "status",
          text:
            isInterrupted(event.status)
              ? t("已打断")
              : event.status === "failed"
                ? t("回合失败")
                : t("回合结束"),
          ...source,
        });
        break;
      case "error":
        if (!inline) entries.push({ kind: "error", text: event.text ?? t("未知错误"), ...source });
        else if (data.willRetry !== true) {
          showInlineFailure(source, event.text, data.modelConnectionLost === true && !isForAnotherTurn(event, activeTurnId));
        }
        break;
      case "notice": {
        if (data.interruption === "daemonRestart") {
          for (const entry of questionEntries.values()) {
            if (entry.status === "pending" && entry.delivery === "rpc" && !entry.durable) {
              entry.status = "ended";
            }
          }
        }
        if (isWatchdogNotice(event, data)) {
          if (inline || view === "execution") {
            const notice: FeedbackEntry = {
              kind: "notice",
              text: t(stalledNoticeText),
              noticeTone: "warning",
              watchdog: "active",
              ...source,
            };
            entries.push(notice);
            pendingWatchdogNotices.push(notice);
          }
          break;
        }
        const memoryContext = parseMemoryContext(data.memoryContext);
        if (memoryContext) {
          // Empty receipts still advance the sync cursor. Only a transition
          // from a visible nonempty snapshot needs a message in the chat.
          const hasMemories = memoryContext.count > 0;
          if (hasMemories || hadMemories) {
            entries.push({ kind: "notice", text: event.text ?? "", memoryContext, ...source });
          }
          hadMemories = hasMemories;
          break;
        }
        const undeliveredQuestionAnswer = parseUndeliveredQuestionAnswer(data.undeliveredQuestionAnswer);
        if (undeliveredQuestionAnswer) {
          entries.push({
            kind: "notice",
            text: event.text ?? "",
            undeliveredQuestionAnswer,
            noticeTone: "warning",
            ...source,
          });
          break;
        }
        const kickoff = data.kickoffPrompt === true ? true : undefined;
        if (view === "execution") entries.push({ kind: "notice", text: event.text ?? "", kickoff, ...source });
        else if (view === "conversation" && kickoff && event.text?.trim()) {
          entries.push({ kind: "notice", text: event.text, kickoff: true, ...source });
        }
        const restarted = data.interruption === "daemonRestart";
        const settled = data.previousTurnOutcome === "completed" || data.previousTurnOutcome === "answered"
          || data.previousTurnOutcome === "waiting_question";
        if (restarted) {
          if (!settled) {
            for (const item of assistantItems.values()) {
              if (!item.complete && item.entry.text.trim()) item.entry.interrupted = true;
            }
          }
          assistantItems.clear();
          earlierAssistantText = "";
          lastDelta = undefined;
        }
        if (inline) {
          if (restarted) {
            finishUnreportedTools();
            finishInlinePlan();
          }
          const network = asRecord(data.networkRecovery);
          if (retriesTurn(network, activeTurnId, turnEndSeq)) {
            // Scheduling follows the failed turn, but can precede its duplicate failed status.
            // Only the matching transport/turn errors are superseded, never unrelated diagnostics.
            retrying = true;
            for (const [detail, row] of failureRows) {
              if (!retryCauses.has(row)) continue;
              superseded.add(row);
              failureRows.delete(detail);
            }
            retryCauses.clear();
          }
          if (network.phase === "scheduled" || network.phase === "continuing" || network.phase === "dispatching") break;
          if (network.phase === "cancelled") {
            cancelledRetry = { kind: "notice", text: t("已取消自动续跑。"), noticeTone: "warning", ...source };
            entries.push(cancelledRetry);
            break;
          }
          if (network.phase === "resumed") {
            entries.push({ kind: "notice", text: t("已自动继续原会话。"), noticeTone: "success", ...source });
            break;
          }
          const recovery = network.phase === "continuationFailed" ? network : asRecord(data.restartRecovery);
          if (recovery.phase === "continuing") break;
          if (recovery.phase === "continuationFailed") {
            const detail = typeof recovery.error === "string" && recovery.error.trim()
              ? t("自动续跑失败（{0}）。可以手动继续。", t(recovery.error))
              : t(event.text?.trim() || "自动续跑失败，可以手动继续。");
            showInlineFailure(source, detail, true);
            break;
          }
          if (recovery.phase === "failed" && typeof recovery.error === "string" && recovery.error.trim()) {
            showInlineFailure(source, t("恢复原会话失败：{0}", t(recovery.error)));
            break;
          }
          const rawText = recovery.phase === "restored" ? "已自动接回原会话，等待你继续。" : event.text?.trim();
          if (rawText === "已打断当前回合。" || rawText === "已打断当前重试回合。") {
            showInterruption(source);
            break;
          }
          if (
            rawText &&
            !data.interruptRequested &&
            !data.stopRequested &&
            rawText !== "已请求打断当前回合。" &&
            !legacyResumeNoticePattern.test(rawText)
          ) {
            const outcome = restarted && typeof data.previousTurnOutcome === "string"
              ? daemonRestartOutcomes.get(data.previousTurnOutcome)
              : undefined;
            const text = outcome ? t(outcome)
              : typeof recovery.phase === "string" || data.reason === "daemonRestart" ? t(rawText)
              : legacyDaemonRestartNotices.has(rawText) || rawText === daemonRestartNotice
                ? t(daemonRestartNotice)
                : event.text!;
            const isWarningRestart =
              (restarted && !settled) ||
              legacyDaemonRestartNotices.has(rawText) ||
              rawText === daemonRestartNotice;
            const noticeTone: FeedbackEntry["noticeTone"] = isWarningRestart
              ? "warning"
              : !restarted && (data.autoResume === true || data.reason === "daemonRestart" || recovery.phase === "restored" || /^已(?:自动|在原|恢复)/.test(text))
                ? "success"
                : "info";
            entries.push({ kind: "notice", text, kickoff, noticeTone, ...source });
          }
        }
        break;
      }
      case "reasoning":
        if (view === "execution" && data.isSummary === true && itemId && event.text) {
          entries.push({ kind: "notice", text: event.text, ...source });
        }
        break;
      default:
        break;
    }
  }
  // Restart recovery updates the snapshot and writes a notice instead of a status event.
  if (sessionStatus === "interrupted" || (inline && isIdleStatus(sessionStatus))) {
    finishUnreportedTools();
    finishInlinePlan();
  }
  return entries.filter((entry) => {
    if (entry.kind === "assistant") return entry.text.trim();
    if (entry.kind === "plan") return entry.steps.length;
    if (superseded.has(entry)) return false;
    // The composer owns the latest outcome. Preserve past turns and diagnostic details.
    if (composerOnline && sessionStatus !== "archived" && entry === cancelledRetry) return false;
    if (composerOnline && (sessionStatus === "interrupted" || sessionStatus === "waiting_input") && entry === interruption) return false;
    if (composerOnline && (sessionStatus === "failed" || sessionStatus === "waiting_input") && entry === failureRows.get("")) return false;
    return true;
  });
}
