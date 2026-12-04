import type { InboxItem, SourceRef } from "../protocol";
import { sourceLabel } from "./format";

export type InboxSection = "pending" | "processed" | "snoozed" | "archive";
export type InboxFilter = "messages" | InboxSection;

export type InboxSource = "all" | "local" | Exclude<SourceRef["kind"], "manual" | "capture">;

export function inboxSource(item: InboxItem): Exclude<InboxSource, "all"> {
  const kind = item.source.kind;
  return kind === "manual" || kind === "capture" ? "local" : kind;
}

function normalizeSearch(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase();
}

export function inboxSearchTerms(query: string): string[] {
  return normalizeSearch(query).trim().split(/\s+/).filter(Boolean);
}

export function matchesInboxSearch(item: InboxItem, terms: string[]): boolean {
  if (!terms.length) return true;
  const fields = [item.title, item.body, item.sender, sourceLabel(item.source), item.source.label, item.source.detail]
    .map((field) => normalizeSearch(field ?? ""));
  return terms.every((term) => fields.some((field) => field.includes(term)));
}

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
