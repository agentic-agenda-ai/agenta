import { t } from "./i18n";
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
  | { kind: "user"; text: string; attachments: string[]; at: string }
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
  | { kind: "proposedPlan"; text: string; at: string }
  | { kind: "approval"; request: ApprovalRequest; at: string }
  | { kind: "notice"; text: string; at: string }
  | { kind: "error"; text: string; at: string }
  | { kind: "status"; text: string; at: string };

type AssistantItem = {
  entry: Extract<TimelineEntry, { kind: "assistant" }>;
  complete: boolean;
};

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

export function buildTimeline(
  events: readonly SessionEvent[],
  view: "conversation" | "execution",
): TimelineEntry[] {
  const entries: TimelineEntry[] = [];
  const assistantItems = new Map<string | undefined, AssistantItem>();
  let lastDelta: AssistantItem | undefined;
  let lastTool: Extract<TimelineEntry, { kind: "tool" }> | null = null;

  for (const event of events) {
    const at = event.createdAt;
    if (event.kind === "assistant_delta" || event.kind === "assistant_message") {
      const text = event.text ?? "";
      const id = asRecord(event.data).itemId;
      const itemId = typeof id === "string" && id ? id : undefined;
      const complete = event.kind === "assistant_message";
      let item = assistantItems.get(itemId);
      // Fake streams with an ID, then sends the matching full text without one.
      if (
        !item && !itemId && complete && lastDelta && !lastDelta.complete &&
        text.startsWith(lastDelta.entry.text)
      ) {
        item = lastDelta;
      }
      if (!item) {
        if (!text) continue;
        item = { entry: { kind: "assistant", text: "", at }, complete: false };
        entries.push(item.entry);
        if (itemId || !complete) assistantItems.set(itemId, item);
      }
      if (complete) {
        if (text.trim()) item.entry.text = text;
        item.complete = true;
        if (!itemId) assistantItems.delete(undefined);
      } else if (!item.complete) {
        item.entry.text += text;
        lastDelta = item;
      }
      continue;
    }
    if (event.kind === "user_message" || event.kind === "turn_started") {
      assistantItems.clear();
      lastTool = null;
      lastDelta = undefined;
    }
    if (event.kind === "plan" && event.text?.trim()) {
      entries.push({ kind: "proposedPlan", text: event.text, at });
      continue;
    }
    if (
      view === "conversation" &&
      event.kind !== "user_message" &&
      event.kind !== "error" &&
      event.kind !== "approval_resolved"
    ) {
      continue;
    }

    switch (event.kind) {
      case "user_message": {
        const files = asRecord(event.data).attachments;
        const attachments = Array.isArray(files)
          ? files.map((file) => asRecord(file).name).filter((name): name is string => typeof name === "string")
          : [];
        entries.push({ kind: "user", text: event.text ?? "", attachments, at });
        break;
      }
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
          text: decision === "accept" || decision === "approved" ? t("已批准") : t("已拒绝"),
          at,
        });
        break;
      }
      case "status": {
        const status = event.status as keyof typeof sessionStatusLabel;
        if (status && sessionStatusLabel[status]) {
          entries.push({ kind: "status", text: t(sessionStatusLabel[status]), at });
        }
        break;
      }
      case "turn_started":
        entries.push({ kind: "status", text: t("开始处理"), at });
        break;
      case "turn_completed":
        entries.push({
          kind: "status",
          text:
            event.status === "interrupted"
              ? t("已打断")
              : event.status === "failed"
                ? t("回合失败")
                : t("回合结束"),
          at,
        });
        break;
      case "error":
        entries.push({ kind: "error", text: event.text ?? t("未知错误"), at });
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
  return entries.filter((entry) => entry.kind !== "assistant" || entry.text.trim());
}
