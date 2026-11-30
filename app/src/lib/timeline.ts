import type { ApprovalRequest, SessionEvent } from "../protocol";
import { sessionStatusLabel } from "./format";

export type FileChange = {
  path: string;
  additions?: number;
  deletions?: number;
  kind?: unknown;
};

export type TimelineEntry =
  | { kind: "assistant"; text: string; at: string }
  | { kind: "user"; text: string; at: string }
  | {
      kind: "tool";
      name: string;
      title: string;
      output: string;
      status: string;
      itemId?: string;
      at: string;
    }
  | { kind: "file"; changes: FileChange[]; at: string }
  | { kind: "plan"; steps: Array<{ title: string; status: string }>; at: string }
  | { kind: "approval"; request: ApprovalRequest; at: string }
  | { kind: "notice"; text: string; at: string }
  | { kind: "error"; text: string; at: string }
  | { kind: "status"; text: string; at: string };

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function parsePlan(data: unknown): Array<{ title: string; status: string }> {
  const record = asRecord(data);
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

export function buildTimeline(events: SessionEvent[]): TimelineEntry[] {
  const entries: TimelineEntry[] = [];
  let buffer = "";
  let bufferAt = "";
  let lastTool: Extract<TimelineEntry, { kind: "tool" }> | null = null;

  const flush = () => {
    if (buffer.trim()) {
      entries.push({ kind: "assistant", text: buffer, at: bufferAt });
    }
    buffer = "";
    bufferAt = "";
  };

  for (const event of events) {
    const at = event.createdAt;
    if (event.kind === "assistant_delta") {
      if (!buffer) bufferAt = at;
      buffer += event.text ?? "";
      continue;
    }
    if (event.kind === "assistant_message") {
      const text = event.text ?? "";
      if (buffer.trim()) {
        entries.push({
          kind: "assistant",
          text: text.startsWith(buffer) ? text : buffer,
          at: bufferAt,
        });
        buffer = "";
        bufferAt = "";
      } else if (text) {
        entries.push({ kind: "assistant", text, at });
      }
      continue;
    }
    flush();
    switch (event.kind) {
      case "user_message":
        entries.push({ kind: "user", text: event.text ?? "", at });
        break;
      case "tool_started": {
        const data = asRecord(event.data);
        const tool = {
          kind: "tool" as const,
          name: event.tool ?? "tool",
          title: event.title ?? "",
          output: event.text ?? "",
          status: event.status ?? "running",
          itemId: typeof data.itemId === "string" ? data.itemId : undefined,
          at,
        };
        entries.push(tool);
        lastTool = tool;
        break;
      }
      case "tool_completed": {
        const data = asRecord(event.data);
        const itemId = typeof data.itemId === "string" ? data.itemId : undefined;
        const name = event.tool ?? "tool";
        const title = event.title ?? "";
        const existing = lastTool;
        if (
          existing &&
          ((itemId && existing.itemId === itemId) ||
            (!itemId && existing.name === name && existing.title === title))
        ) {
          existing.output = event.text ?? existing.output;
          existing.status = event.status ?? "completed";
          lastTool = null;
        } else {
          entries.push({
            kind: "tool",
            name,
            title,
            output: event.text ?? "",
            status: event.status ?? "completed",
            itemId,
            at,
          });
        }
        break;
      }
      case "file_change": {
        const data = asRecord(event.data);
        const changes = Array.isArray(data.changes)
          ? (data.changes as FileChange[])
          : [];
        entries.push({ kind: "file", changes, at });
        break;
      }
      case "plan": {
        const steps = parsePlan(event.data);
        if (steps.length > 0) entries.push({ kind: "plan", steps, at });
        else if (event.text) entries.push({ kind: "notice", text: event.text, at });
        break;
      }
      case "approval_requested": {
        const request = asRecord(event.data) as unknown as ApprovalRequest;
        if (request?.id) entries.push({ kind: "approval", request, at });
        break;
      }
      case "approval_resolved": {
        const data = asRecord(event.data);
        const decision = String(data.decision ?? event.status ?? "");
        entries.push({
          kind: "notice",
          text: decision === "accept" || decision === "approved" ? "已批准" : "已拒绝",
          at,
        });
        break;
      }
      case "status": {
        const status = event.status as keyof typeof sessionStatusLabel;
        if (status && sessionStatusLabel[status]) {
          entries.push({ kind: "status", text: sessionStatusLabel[status], at });
        }
        break;
      }
      case "turn_started":
        entries.push({ kind: "status", text: "开始处理", at });
        break;
      case "turn_completed":
        entries.push({
          kind: "status",
          text:
            event.status === "interrupted"
              ? "已打断"
              : event.status === "failed"
                ? "回合失败"
                : "回合结束",
          at,
        });
        break;
      case "error":
        entries.push({ kind: "error", text: event.text ?? "未知错误", at });
        break;
      case "notice":
        entries.push({ kind: "notice", text: event.text ?? "", at });
        break;
      case "reasoning":
        if (event.text) entries.push({ kind: "notice", text: event.text, at });
        break;
      default:
        break;
    }
  }
  flush();
  return entries;
}
