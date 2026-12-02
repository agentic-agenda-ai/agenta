import type { InboxItem } from "../protocol";

export function inboxSection(item: InboxItem): "pending" | "processed" | "archive" {
  if (item.archived || item.status === "archived") return "archive";
  if (item.todoId || item.status === "converted" || item.status === "replied") return "processed";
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
