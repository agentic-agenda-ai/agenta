import type { InboxItem } from "../protocol";

export function inboxSection(item: InboxItem): "pending" | "processed" | "archive" {
  if (item.archived || item.status === "archived") return "archive";
  if (item.todoId || item.status === "converted" || item.status === "replied") return "processed";
  return "pending";
}
