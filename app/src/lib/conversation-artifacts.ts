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
