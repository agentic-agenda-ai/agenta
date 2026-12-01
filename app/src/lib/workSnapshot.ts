import type { Bootstrap } from "../protocol";

type WorkRecord = { id: string; updatedAt: string };

export function latestWorkRecord<T extends WorkRecord>(current: T | undefined, incoming: T): T {
  // agentad emits UTC timestamps with optional fractional seconds. Dropping Z
  // keeps chronological order even when the timestamps have different precision.
  return current && current.updatedAt.slice(0, -1) > incoming.updatedAt.slice(0, -1)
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
