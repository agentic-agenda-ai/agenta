import type { Routine, Todo } from "../protocol";
// @ts-expect-error This module is loaded directly by Node tests, which require the .ts extension.
import { isScheduledTodoFollowup } from "./todoLifecycle.ts";

export type TodayBucket = "overdue" | "today" | "followup" | "missed_start" | "planned";
export type TodayEntry = { bucket: TodayBucket; at: number; missedStart?: true };
export type TodoSort = "priority" | "due" | "recent";

const priorities: Record<Todo["priority"], number> = { urgent: 0, high: 1, medium: 2, low: 3 };

function dueTime(todo: Todo) {
  const value = todo.dueAt ? Date.parse(todo.dueAt) : NaN;
  return Number.isFinite(value) ? value : Infinity;
}

export function todayTodos(todos: Todo[], routines: Routine[], now: Date): Map<string, TodayEntry> {
  return agendaEntries(todos, routines, now, false);
}

export function upcomingTodos(todos: Todo[], routines: Routine[], now: Date): Map<string, TodayEntry> {
  return agendaEntries(todos, routines, now, true);
}

function agendaEntries(todos: Todo[], routines: Routine[], now: Date, upcoming: boolean): Map<string, TodayEntry> {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
  const todosById = new Map(todos.map((todo) => [todo.id, todo]));
  const followups = new Map<string, number>();
  for (const routine of routines) {
    const todo = routine.todoId ? todosById.get(routine.todoId) : undefined;
    if (!todo || !isScheduledTodoFollowup(todo, routine)) continue;
    const next = Date.parse(routine.nextRunAt);
    if (upcoming ? next >= end : next >= start && next < end) {
      const previous = followups.get(todo.id) ?? Infinity;
      if (next < previous) followups.set(todo.id, next);
    }
  }
  const result = new Map<string, TodayEntry>();
  for (const todo of todos) {
    if (todo.status === "archived") continue;
    const followup = followups.get(todo.id);
    if (todo.status === "done") {
      if (followup !== undefined) result.set(todo.id, { bucket: "followup", at: followup });
      continue;
    }
    const deadline = dueTime(todo);
    const planned = Date.parse(todo.plannedStartAt ?? "");
    if (upcoming) {
      const candidates: TodayEntry[] = [];
      if (Number.isFinite(deadline) && deadline >= end) candidates.push({ bucket: "today", at: deadline });
      if (followup !== undefined) candidates.push({ bucket: "followup", at: followup });
      if (planned >= end) candidates.push({ bucket: "planned", at: planned });
      const first = candidates.sort((a, b) => a.at - b.at)[0];
      if (first) result.set(todo.id, first);
      continue;
    }
    const missedStart = planned < now.getTime() && (todo.status === "ready" || todo.status === "unscheduled");
    let entry: TodayEntry;
    if (deadline <= now.getTime()) entry = { bucket: "overdue", at: deadline };
    else if (deadline < end) entry = { bucket: "today", at: deadline };
    else if (followup !== undefined) entry = { bucket: "followup", at: followup };
    else if (missedStart) entry = { bucket: "missed_start", at: planned };
    else if (planned >= start && planned < end) entry = { bucket: "planned", at: planned };
    else continue;
    if (missedStart && entry.bucket !== "missed_start") entry.missedStart = true;
    result.set(todo.id, entry);
  }
  return result;
}

export function sortTodos(todos: Todo[], sort: TodoSort, attention = false): Todo[] {
  return [...todos].sort((a, b) => {
    if (sort !== "recent") {
      const priority = priorities[a.priority] - priorities[b.priority];
      if (sort === "priority" && priority) return priority;
      const dueA = dueTime(a);
      const dueB = dueTime(b);
      if ((attention || sort === "due") && dueA !== dueB) return dueA - dueB;
      if (priority) return priority;
    }
    return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
  });
}

export function todoSearchTerms(search: string): string[] {
  return search.replace(/[、，；。]/g, " ").normalize("NFKC").toLowerCase().split(/\s+/).filter(Boolean);
}

export function matchesTodoSearch(todo: Todo, terms: string[]): boolean {
  if (!terms.length) return true;
  const text = [
    todo.id, todo.title, todo.description, todo.doneWhen, todo.needsMeReason,
    todo.source?.label, todo.source?.url, ...todo.tags,
    ...(todo.plan ?? []).map((step) => step.title),
  ].join(" ").normalize("NFKC").toLowerCase();
  return terms.every((term) => text.includes(term));
}
