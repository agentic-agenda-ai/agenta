import type { InboxItem } from "../protocol";

export type InboxSection = "pending" | "processed" | "snoozed" | "archive";
export type InboxFilter = "messages" | InboxSection;

export function hasConvertedTodo(item: InboxItem): boolean {
  // A scheduled reminder links to the Todo it concerns even while awaiting triage.
  return item.status === "converted" || (!!item.todoId && item.source.kind !== "schedule");
}

export function inboxSection(item: InboxItem): InboxSection {
  if (item.archived || item.status === "archived") return "archive";
  if (item.status === "snoozed") return "snoozed";
  if (hasConvertedTodo(item) || item.status === "replied") return "processed";
  return "pending";
}

export function compareInboxItems(a: InboxItem, b: InboxItem, filter: InboxFilter): number {
  if (filter === "snoozed") {
    const byWakeTime = wakeTime(a) - wakeTime(b);
    if (byWakeTime) return byWakeTime;
  }
  return Date.parse(b.receivedAt) - Date.parse(a.receivedAt);
}

function wakeTime(item: InboxItem): number {
  const timestamp = Date.parse(item.snoozeUntil ?? "");
  return Number.isFinite(timestamp) ? timestamp : Infinity;
}

export function inboxPreview(item: InboxItem): string {
  const body = item.body.trim();
  const title = item.title.trim();
  if (body === title) return "";
  if (body.startsWith(`${title}\n`) || body.startsWith(`${title}\r\n`)) {
    return body.slice(title.length).trimStart();
  }
  return body;
}
