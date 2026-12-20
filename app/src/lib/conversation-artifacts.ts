import type { ConversationArtifact } from "../protocol/index.ts";

export function artifactKey({ sessionId, source, path }: ConversationArtifact) {
  return JSON.stringify([sessionId ?? "", source, path]);
}

// Keep the server's delivery order within each tier. Old daemons return unclassified items.
export function artifactGroups(items: readonly ConversationArtifact[]) {
  const primary: ConversationArtifact[] = [];
  const references: ConversationArtifact[] = [];
  for (const item of items) {
    (item.role === "referenced" && !item.pinned ? references : primary).push(item);
  }
  return { primary, references };
}

// Registration titles are descriptions. The same file can have a different one in each session.
export function artifactFileName(item: Pick<ConversationArtifact, "path" | "title">) {
  return item.path.split("/").at(-1) || item.title;
}

// Count parent suffixes once. Equal paths in separate worktrees need an owner hint too.
export function disambiguateArtifactLabels(items: readonly ConversationArtifact[]) {
  const labels = new Map<string, string>();
  const grouped = new Map<string, ConversationArtifact[]>();
  for (const item of items) {
    const name = artifactFileName(item);
    const group = grouped.get(name) ?? [];
    group.push(item);
    grouped.set(name, group);
  }
  for (const group of grouped.values()) {
    if (group.length < 2) continue;
    const counts = new Map<string, number>();
    const directories = new Set<string>();
    const paths = group.map(({ path }) => {
      const parts = path.split("/").slice(0, -1);
      const suffixes = parts.map((_, i) => parts.slice(-i - 1).join("/"));
      const dir = parts.join("/") || ".";
      if (!directories.has(dir)) {
        directories.add(dir);
        for (const suffix of suffixes) counts.set(suffix, (counts.get(suffix) ?? 0) + 1);
      }
      return { suffixes, dir };
    });
    for (const [i, item] of group.entries()) {
      const { suffixes, dir } = paths[i];
      const unique = suffixes.find(s => counts.get(s) === 1);
      const same = group.filter((_, j) => paths[j].dir === dir);
      let hint = unique ?? (dir === "." ? "./" : "./" + dir);
      if (same.length > 1) {
        const owner = item.sessionId ?? "";
        const rest = same.filter(other => other !== item && other.sessionId !== owner);
        let n = 6;
        while (n < owner.length && rest.some(a => a.sessionId?.slice(0, n) === owner.slice(0, n))) n++;
        const includeSource = same.some(a => a !== item && a.sessionId === item.sessionId);
        hint = [dir === "." ? "" : hint, item.agentName, owner.slice(0, n),
          includeSource && item.source].filter(Boolean).join(" · ");
      }
      labels.set(artifactKey(item), hint);
    }
  }
  return labels;
}

export function artifactLabel(item: ConversationArtifact, labels: Map<string, string>) {
  const hint = labels.get(artifactKey(item));
  const name = artifactFileName(item);
  return hint ? `${name} · ${hint}` : name;
}

const ROLE_ORDER: Record<ConversationArtifact["role"], number> = {
  referenced: 0,
  produced: 1,
  deliverable: 2,
};

function registrationTime(item: ConversationArtifact) {
  const time = item.registeredAt ? Date.parse(item.registeredAt) : NaN;
  return Number.isFinite(time) ? time : 0;
}

// Pinned items stay on top like the server, then the strongest role, then the
// latest registration. Equal records retain the server's order.
function preferRecord(a: ConversationArtifact, b: ConversationArtifact) {
  return Number(Boolean(b.pinned)) - Number(Boolean(a.pinned))
    || (ROLE_ORDER[b.role] ?? 0) - (ROLE_ORDER[a.role] ?? 0)
    || registrationTime(b) - registrationTime(a);
}

// The daemon shares canonicalId only for the same verified file from the same
// source. Without it, sessions stay separate even when paths match.
export function artifactCanonicalKey(item: ConversationArtifact) {
  return item.canonicalId
    ? JSON.stringify([item.source, item.canonicalId])
    : artifactKey(item);
}

export type ArtifactGroup = {
  key: string;
  primary: ConversationArtifact;
  others: ConversationArtifact[];
  otherSessions: number;
};

// Collapse one canonical file seen from several sessions into a single main
// row while keeping every source session available for switching.
export function aggregateArtifacts(items: readonly ConversationArtifact[]): ArtifactGroup[] {
  const grouped = new Map<string, ConversationArtifact[]>();
  for (const item of items) {
    const key = artifactCanonicalKey(item);
    const group = grouped.get(key);
    if (group) group.push(item);
    else grouped.set(key, [item]);
  }
  return [...grouped.entries()].map(([key, group]) => {
    const [primary, ...others] = [...group].sort(preferRecord);
    const sessions = new Set(others
      .map(item => item.sessionId)
      .filter((id): id is string => Boolean(id)));
    if (primary.sessionId) sessions.delete(primary.sessionId);
    return { key, primary, others, otherSessions: sessions.size || others.length };
  });
}

export function artifactSearchText(item: ConversationArtifact, owner?: string) {
  return [artifactFileName(item), item.path, item.title, item.agentName, item.sessionTitle, owner]
    .filter((value): value is string => Boolean(value))
    .join("\n")
    .toLowerCase();
}

// Every whitespace-separated term must match the file name, path, registration
// description, or the source session/member.
export function filterArtifacts(
  items: readonly ConversationArtifact[],
  query: string,
  owner?: (item: ConversationArtifact) => string | undefined,
) {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return [...items];
  return items.filter(item => {
    const text = artifactSearchText(item, owner?.(item));
    return terms.every(term => text.includes(term));
  });
}
