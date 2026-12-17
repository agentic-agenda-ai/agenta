import type { Bootstrap } from "../protocol";

type WorkRecord = {
  id: string;
  updatedAt: string;
  unread?: boolean;
  eventCount?: number;
  completionUnread?: boolean;
  completedAt?: string | null;
};

export function latestWorkRecord<T extends WorkRecord>(current: T | undefined, incoming: T): T {
  if (!current) return incoming;
  // Acknowledging a result keeps its original timestamp. A history or
  // bootstrap response for that same revision can still have the old flag.
  if (current.updatedAt === incoming.updatedAt) {
    if (current.eventCount === incoming.eventCount && current.unread === false && incoming.unread) return current;
    if (current.completedAt === incoming.completedAt && current.completionUnread === false && incoming.completionUnread) return current;
  }
  // agentad emits UTC timestamps with optional fractional seconds. Dropping Z
  // keeps chronological order even when the timestamps have different precision.
  return current.updatedAt.slice(0, -1) > incoming.updatedAt.slice(0, -1)
    ? current
    : incoming;
}

function mergeRecords<T extends WorkRecord>(current: T[], incoming: T[]): T[] {
  const byId = new Map(current.map((entry) => [entry.id, entry]));
  return incoming.map((entry) => latestWorkRecord(byId.get(entry.id), entry));
}

export function mergeWorkSnapshot(current: Bootstrap | null, incoming: Bootstrap): Bootstrap {
  if (!current) return incoming;
  return {
    ...incoming,
    todos: mergeRecords(current.todos, incoming.todos),
    sessions: mergeRecords(current.sessions, incoming.sessions),
  };
}

// Keep the authoritative snapshot intact until deletion succeeds. Failed RPCs
// reveal the latest socket revision, including any edits made in the meantime.
export function hideTodos(snapshot: Bootstrap, ids: ReadonlySet<string>): Bootstrap {
  if (!ids.size) return snapshot;
  return {
    ...snapshot,
    todos: snapshot.todos.filter(todo => !ids.has(todo.id)),
    memories: snapshot.memories.filter(memory => memory.scope !== "todo" || !ids.has(memory.scopeId)),
    routines: snapshot.routines.filter(routine => !routine.todoId || !ids.has(routine.todoId)),
  };
}
