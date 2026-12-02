import type { InboxItem } from "../protocol";

export function hasConvertedTodo(item: InboxItem): boolean {
  // A scheduled reminder links to the Todo it concerns even while awaiting triage.
  return item.status === "converted" || (!!item.todoId && item.source.kind !== "schedule");
}

export function inboxSection(item: InboxItem): "pending" | "processed" | "snoozed" | "archive" {
  if (item.archived || item.status === "archived") return "archive";
  if (item.status === "snoozed") return "snoozed";
  if (hasConvertedTodo(item) || item.status === "replied") return "processed";
  return "pending";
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
