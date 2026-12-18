import type { ConversationArtifact } from "../protocol/index.ts";

export function artifactKey({ sessionId, source, path }: ConversationArtifact) {
  return JSON.stringify([sessionId ?? "", source, path]);
}

// Keep the server's first-seen order within each tier. Old daemons return unclassified items.
export function artifactGroups(items: readonly ConversationArtifact[]) {
  const primary: ConversationArtifact[] = [];
  const references: ConversationArtifact[] = [];
  for (const item of items) {
    (item.role === "referenced" && !item.pinned ? references : primary).push(item);
  }
  return { primary, references };
}

// Count parent suffixes once. Equal paths in separate worktrees need an owner hint too.
export function disambiguateArtifactLabels(items: readonly ConversationArtifact[]) {
  const labels = new Map<string, string>();
  const grouped = new Map<string, ConversationArtifact[]>();
  for (const item of items) {
    const group = grouped.get(item.title) ?? [];
    group.push(item);
    grouped.set(item.title, group);
  }
  for (const group of grouped.values()) {
    if (group.length < 2) continue;
    const counts = new Map<string, number>();
    const paths = group.map(({ path }) => {
      const parts = path.split("/").slice(0, -1);
      const suffixes = parts.map((_, i) => parts.slice(-i - 1).join("/"));
      for (const suffix of suffixes) counts.set(suffix, (counts.get(suffix) ?? 0) + 1);
      return { suffixes, dir: parts.join("/") || "." };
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
        const includeName = same.some(a => a !== item && a.sessionId === item.sessionId && a.source === item.source);
        hint = [dir === "." ? "" : dir, item.agentName, owner.slice(0, n),
          includeSource && item.source, includeName && item.path.split("/").at(-1)].filter(Boolean).join(" · ");
      }
      labels.set(artifactKey(item), hint);
    }
  }
  return labels;
}

export function artifactLabel(item: ConversationArtifact, labels: Map<string, string>) {
  const hint = labels.get(artifactKey(item));
  return hint ? `${item.title} · ${hint}` : item.title;
}
