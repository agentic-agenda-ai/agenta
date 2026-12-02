import { t } from "./i18n";
import type { ApprovalRequest, SessionEvent, SessionStatus } from "../protocol";
import { sessionStatusLabel } from "./format";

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

type TimelineSource = { seq: number; at: string };
type AssistantMessage = TimelineSource & { kind: "assistant"; text: string; sourceSeqs: number[]; finalSeq?: number };
export type TimelineMessage =
  | AssistantMessage
  | (TimelineSource & { kind: "user"; text: string; attachments: TranscriptAttachment[] })
  | (TimelineSource & { kind: "proposedPlan"; text: string });

type ToolEntry = TimelineSource & {
  kind: "tool";
  name: string;
  title: string;
  output: string;
  status: "running" | "completed" | "failed" | "interrupted";
};

type PlanStep = { title: string; status: string };
type PlanEntry = TimelineSource & { kind: "plan"; steps: PlanStep[] };

export type TimelineEntry =
  | TimelineMessage
  | ToolEntry
  | PlanEntry
  | (TimelineSource & { kind: "file"; changes: FileChange[] })
  | (TimelineSource & { kind: "approval"; request: ApprovalRequest })
  | (TimelineSource & { kind: "notice" | "error" | "status"; text: string });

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

function isIdleStatus(status: string | null | undefined) {
  return status === "waiting_input" || status === "completed" || status === "failed" ||
    status === "interrupted" || status === "archived";
}

function toolResult(event: SessionEvent, exitCode: unknown): ToolEntry["status"] {
  if (event.status === "interrupted" || event.status === "cancelled") return "interrupted";
  if (event.status === "failed" || event.status === "declined" || (typeof exitCode === "number" && exitCode !== 0)) {
    return "failed";
  }
  return "completed";
}

function approvalResult(decision: string, request: ApprovalRequest | undefined): string {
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
    default: {
      const option = request?.options?.find((option) => option.id === decision);
      if (option?.label) return t(option.label);
      return t("审批已处理");
    }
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
  view: "conversation" | "execution",
  sessionStatus?: SessionStatus,
): TimelineEntry[] {
  const entries: TimelineEntry[] = [];
  const assistantItems = new Map<string | undefined, AssistantItem>();
  const activeTools = new Map<string, ToolEntry>();
  const approvals = new Map<string, ApprovalRequest>();
  let activePlan: PlanEntry | undefined;
  let lastDelta: AssistantItem | undefined;

  function finishUnreportedTools() {
    for (const tool of activeTools.values()) tool.status = "interrupted";
    activeTools.clear();
  }

  for (const event of events) {
    const source = { seq: event.seq, at: event.createdAt };
    const data = asRecord(event.data);
    const itemId = typeof data.itemId === "string" && data.itemId ? data.itemId : undefined;
    if (event.kind === "assistant_delta" || event.kind === "assistant_message") {
      const text = event.text ?? "";
      const complete = event.kind === "assistant_message";
      let item = assistantItems.get(itemId);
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
        item.entry.finalSeq = event.seq;
        item.complete = true;
        if (!itemId) assistantItems.delete(undefined);
      } else if (!item.complete) {
        item.entry.text += text;
        lastDelta = item;
      }
      continue;
    }
    if (event.kind === "turn_started" || event.kind === "turn_completed") {
      assistantItems.clear();
      activePlan = undefined;
      lastDelta = undefined;
      finishUnreportedTools();
    } else if (event.kind === "user_message") {
      // Codex can insert a user message while identified items are still streaming.
      if (lastDelta === assistantItems.get(undefined)) lastDelta = undefined;
      assistantItems.delete(undefined);
    } else if (event.kind === "status" && isIdleStatus(event.status)) {
      finishUnreportedTools();
    }

    switch (event.kind) {
      case "user_message":
        entries.push({
          kind: "user",
          text: event.text ?? "",
          attachments: parseAttachments(data.attachments),
          ...source,
        });
        break;
      case "tool_started":
      case "tool_output_delta":
      case "tool_completed": {
        const name = event.tool ?? "tool";
        const title = event.title ?? "";
        const key = itemId ? `id:${itemId}` : JSON.stringify([name, title]);
        const existing = activeTools.get(key);
        if (event.kind === "tool_output_delta") {
          const tool = existing ?? (!itemId && activeTools.size === 1 ? activeTools.values().next().value : undefined);
          if (tool && event.text) tool.output += event.text;
        } else if (event.kind === "tool_started") {
          if (existing) break;
          const tool: ToolEntry = { kind: "tool", name, title, output: event.text ?? "", status: "running", ...source };
          entries.push(tool);
          activeTools.set(key, tool);
        } else if (existing) {
          if (!existing.title) existing.title = title;
          if (event.text) existing.output = event.text;
          existing.status = toolResult(event, data.exitCode);
          activeTools.delete(key);
        } else {
          entries.push({ kind: "tool", name, title, output: event.text ?? "", status: toolResult(event, data.exitCode), ...source });
        }
        break;
      }
      case "file_change": {
        const changes = Array.isArray(data.changes)
          ? (data.changes as FileChange[])
          : [];
        if (changes.length || view === "execution") entries.push({ kind: "file", changes, ...source });
        break;
      }
      case "plan": {
        if (event.text?.trim()) {
          entries.push({ kind: "proposedPlan", text: event.text, ...source });
          break;
        }
        const steps = parsePlan(data);
        if (!steps.length) break;
        if (view === "conversation" && activePlan) {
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
        entries.push({
          kind: "notice",
          text: approvalResult(decision, request),
          ...source,
        });
        break;
      }
      case "status": {
        const status = event.status as keyof typeof sessionStatusLabel;
        if (view === "execution" && status && sessionStatusLabel[status]) {
          entries.push({ kind: "status", text: t(sessionStatusLabel[status]), ...source });
        }
        break;
      }
      case "turn_started":
        if (view === "execution") entries.push({ kind: "status", text: t("开始处理"), ...source });
        break;
      case "turn_completed":
        if (view === "execution") entries.push({
          kind: "status",
          text:
            event.status === "interrupted"
              ? t("已打断")
              : event.status === "failed"
                ? t("回合失败")
                : t("回合结束"),
          ...source,
        });
        break;
      case "error":
        entries.push({ kind: "error", text: event.text ?? t("未知错误"), ...source });
        break;
      case "notice":
        if (view === "execution") entries.push({ kind: "notice", text: event.text ?? "", ...source });
        break;
      case "reasoning":
        if (view === "execution" && event.text) entries.push({ kind: "notice", text: event.text, ...source });
        break;
      default:
        break;
    }
  }
  // Restart recovery updates the snapshot and writes a notice instead of a status event.
  if (sessionStatus === "interrupted") finishUnreportedTools();
  return entries.filter((entry) => entry.kind !== "assistant" || entry.text.trim());
}
