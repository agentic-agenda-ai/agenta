export type ConversationChangeSource =
  | { kind: "turn"; turnId: string }
  | { kind: "uncommitted" }
  | { kind: "base"; branch: string }
  | { kind: "commit"; commit: string };

export type ConversationChangeSources = {
  git: boolean;
  baseBranch: string | null;
  branches: readonly string[];
  commits: readonly { id: string; summary: string }[];
  turns: readonly string[];
};

export type ConversationChangeDiff = { diff: string; stat: string };

export type ChangeSourceTab = "all" | "branches" | "commits" | "turns";

export function sourceKey(source: ConversationChangeSource | undefined): string {
  switch (source?.kind) {
    case "turn":
      return `turn:${source.turnId}`;
    case "base":
      return `base:${source.branch}`;
    case "commit":
      return `commit:${source.commit}`;
    case "uncommitted":
      return "uncommitted";
    default:
      return "";
  }
}

export function isManagedBranch(branch: string): boolean {
  return branch.startsWith("agenta/");
}

function isRemoteBranch(branch: string): boolean {
  return branch.startsWith("origin/") || branch.startsWith("upstream/");
}

function branchTier(
  branch: string,
  {
    taskBase,
    baseBranch,
  }: {
    taskBase?: string;
    baseBranch?: string | null;
  },
): number {
  if (taskBase && branch === taskBase) return 0;
  if (baseBranch && branch === baseBranch) return 1;
  if (branch === "main") return 2;
  if (branch === "master") return 3;
  if (isManagedBranch(branch)) return 7;
  if (isRemoteBranch(branch)) {
    if (branch === "origin/main" || branch === "origin/master") return 5;
    return 6;
  }
  return 4;
}

export function partitionChangeBranches(
  branches: readonly string[],
  options: {
    baseBranch?: string | null;
    taskBase?: string;
    selectedBranch?: string;
  } = {},
): {
  primary: string[];
  managed: string[];
} {
  const { baseBranch, taskBase, selectedBranch } = options;
  const pinned = new Set(
    [taskBase, baseBranch, selectedBranch].filter(
      (value): value is string => Boolean(value && value.trim()),
    ),
  );
  const seen = new Set<string>();
  const primaryWithIndex: { branch: string; index: number }[] = [];
  const managed: string[] = [];

  for (let index = 0; index < branches.length; index += 1) {
    const branch = branches[index];
    if (!branch || seen.has(branch)) continue;
    seen.add(branch);

    if (isManagedBranch(branch) && !pinned.has(branch)) {
      if (!taskBase) {
        managed.push(branch);
      }
      continue;
    }

    primaryWithIndex.push({ branch, index });
  }

  primaryWithIndex.sort((a, b) => {
    const tierDiff =
      branchTier(a.branch, { taskBase, baseBranch }) -
      branchTier(b.branch, { taskBase, baseBranch });
    if (tierDiff !== 0) return tierDiff;
    return a.index - b.index;
  });

  return {
    primary: primaryWithIndex.map((entry) => entry.branch),
    managed,
  };
}

export type FilterChangeSourcesParams = {
  sources: ConversationChangeSources | null | undefined;
  primaryBranches: readonly string[];
  managedBranches: readonly string[];
  allowManaged: boolean;
  showManaged: boolean;
  query: string;
  tab: ChangeSourceTab;
  turnLabels?: Readonly<Record<string, string>>;
};

export type FilteredChangeSources = {
  uncommitted: boolean;
  turns: string[];
  branches: string[];
  commits: { id: string; summary: string }[];
  showingManaged: boolean;
  totalCount: number;
};

export function filterChangeSources({
  sources,
  primaryBranches,
  managedBranches,
  allowManaged,
  showManaged,
  query,
  tab,
  turnLabels,
}: FilterChangeSourcesParams): FilteredChangeSources {
  const needle = query.trim().toLowerCase();
  const hasQuery = needle.length > 0;
  const showingManaged = allowManaged && (showManaged || needle.includes("agenta"));

  const uncommitted =
    Boolean(sources?.git) &&
    tab === "all" &&
    (!hasQuery ||
      "未提交改动".includes(needle) ||
      "uncommitted".includes(needle) ||
      "working tree".includes(needle));

  const turns =
    sources && (tab === "all" || tab === "turns")
      ? sources.turns.filter((turnId) => {
          if (!hasQuery) return true;
          const label = turnLabels?.[turnId] ?? `Turn ${turnId.slice(0, 8)}`;
          return (
            turnId.toLowerCase().includes(needle) ||
            label.toLowerCase().includes(needle) ||
            "turn".includes(needle) ||
            "回合".includes(needle)
          );
        })
      : [];

  const branchPool = showingManaged
    ? [...primaryBranches, ...managedBranches]
    : [...primaryBranches];
  const uniqueBranches: string[] = [];
  const seenBranches = new Set<string>();
  for (const branch of branchPool) {
    if (seenBranches.has(branch)) continue;
    seenBranches.add(branch);
    uniqueBranches.push(branch);
  }

  const branches =
    sources && (tab === "all" || tab === "branches")
      ? uniqueBranches.filter((branch) => !hasQuery || branch.toLowerCase().includes(needle))
      : [];

  const commits =
    sources && (tab === "all" || tab === "commits")
      ? sources.commits.filter(
          (commit) =>
            !hasQuery ||
            commit.id.toLowerCase().includes(needle) ||
            commit.summary.toLowerCase().includes(needle),
        )
      : [];

  return {
    uncommitted,
    turns,
    branches,
    commits,
    showingManaged,
    totalCount:
      (uncommitted ? 1 : 0) + turns.length + branches.length + commits.length,
  };
}

export type DiffLine = {
  text: string;
  kind?: "file" | "hunk" | "add" | "del";
  hunk?: number;
  old?: number;
  new?: number;
};

export type DiffFileStatus = "added" | "deleted" | "renamed" | "modified";

export type DiffFile = {
  header: string;
  oldPath?: string;
  newPath?: string;
  status: DiffFileStatus;
  additions: number;
  deletions: number;
  binary: boolean;
  notices: string[];
  lines: DiffLine[];
};

export type ParsedPatch = {
  files: DiffFile[];
  preamble: DiffLine[];
  totalAdditions: number;
  totalDeletions: number;
};

type RawDiffFile = DiffFile & {
  headerA?: string;
  headerB?: string;
  isNew?: boolean;
  isDeleted?: boolean;
  isRename?: boolean;
  isCopy?: boolean;
  oldMode?: string;
  newMode?: string;
  similarity?: string;
  inBinaryPatch?: boolean;
};

function gitPath(path: string): string {
  if (!path.startsWith('"') || !path.endsWith('"')) return path;
  const escapes: Record<string, string> = {
    a: "\x07",
    b: "\b",
    f: "\f",
    n: "\n",
    r: "\r",
    t: "\t",
    v: "\v",
    '"': '"',
    "\\": "\\",
  };
  return path.slice(1, -1).replace(/(?:\\[0-7]{3})+|\\[abfnrtv"\\]/g, (value) => {
    const octal = Array.from(value.matchAll(/\\([0-7]{3})/g), ([, digits]) =>
      parseInt(digits, 8),
    );
    return octal.length ? new TextDecoder().decode(Uint8Array.from(octal)) : escapes[value[1]];
  });
}

function patchPath(marked: string, prefix: string): string | undefined {
  const path = gitPath(marked.split("\t", 1)[0]);
  return path === "/dev/null" ? undefined : path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

function parseDiffGitHeader(line: string): { a?: string; b?: string; header: string } {
  const rest = line.slice("diff --git ".length);
  if (rest.startsWith('"')) {
    const match = /^("(?:[^"\\]|\\.)*") ("(?:[^"\\]|\\.)*")$/.exec(rest);
    if (match) {
      const aRaw = gitPath(match[1]);
      const bRaw = gitPath(match[2]);
      const a = aRaw.startsWith("a/") ? aRaw.slice(2) : aRaw;
      const b = bRaw.startsWith("b/") ? bRaw.slice(2) : bRaw;
      return { a, b, header: a === b ? a : `${a} → ${b}` };
    }
  }
  if (rest.startsWith("a/")) {
    const body = rest.slice(2);
    const half = Math.floor((body.length - 3) / 2);
    if (
      body.length >= 3 &&
      (body.length - 3) % 2 === 0 &&
      body.slice(half, half + 3) === " b/" &&
      body.slice(0, half) === body.slice(half + 3)
    ) {
      const same = body.slice(0, half);
      return { a: same, b: same, header: same };
    }
    const sep = body.indexOf(" b/");
    if (sep !== -1) {
      const a = body.slice(0, sep);
      const b = body.slice(sep + 3);
      return { a, b, header: a === b ? a : `${a} → ${b}` };
    }
  }
  const fallback = rest.replace(/^a\//, "").replace(/ b\//, " → ");
  return { header: fallback };
}

function finalizeFile(raw: RawDiffFile): DiffFile {
  if (!raw.oldPath && !raw.newPath) {
    if (raw.isNew) {
      raw.newPath = raw.headerB ?? raw.headerA;
    } else if (raw.isDeleted) {
      raw.oldPath = raw.headerA ?? raw.headerB;
    } else if (raw.headerA || raw.headerB) {
      raw.oldPath = raw.headerA;
      raw.newPath = raw.headerB;
    }
  }

  let status: DiffFileStatus = "modified";
  if (raw.isRename || (raw.oldPath && raw.newPath && raw.oldPath !== raw.newPath)) {
    status = "renamed";
  } else if (raw.isNew || (!raw.oldPath && raw.newPath)) {
    status = "added";
  } else if (raw.isDeleted || (raw.oldPath && !raw.newPath)) {
    status = "deleted";
  }

  const notices = [...raw.notices];
  if (raw.oldMode && raw.newMode) {
    notices.push(`Mode ${raw.oldMode} → ${raw.newMode}`);
  }
  if (raw.lines.length === 0) {
    if (raw.binary) {
      if (notices.length === 0) notices.push("Binary file differs");
    } else if (status === "renamed") {
      notices.push(raw.similarity ? `Renamed (${raw.similarity})` : "Renamed without textual changes");
    } else if (raw.isCopy) {
      notices.push("Copied without textual changes");
    } else if (status === "added") {
      notices.push("Empty file added");
    } else if (status === "deleted") {
      notices.push("Empty file deleted");
    } else if (notices.length === 0) {
      notices.push("No textual changes");
    }
  }

  return {
    header: raw.header,
    oldPath: raw.oldPath,
    newPath: raw.newPath,
    status,
    additions: raw.additions,
    deletions: raw.deletions,
    binary: raw.binary,
    notices,
    lines: raw.lines,
  };
}

export function parsePatch(diff: string): ParsedPatch {
  const rawFiles: RawDiffFile[] = [];
  const preamble: DiffLine[] = [];
  let file: RawDiffFile | undefined;
  let hunk: { row: number; old: number; new: number; oldLeft: number; newLeft: number } | undefined;
  let totalAdditions = 0;
  let totalDeletions = 0;

  const lines = diff.split("\n");
  if (lines.at(-1) === "") lines.pop();

  for (const text of lines) {
    if (text.startsWith("diff --git ")) {
      const parsedHeader = parseDiffGitHeader(text);
      file = {
        header: parsedHeader.header,
        headerA: parsedHeader.a,
        headerB: parsedHeader.b,
        status: "modified",
        additions: 0,
        deletions: 0,
        binary: false,
        notices: [],
        lines: [],
      };
      rawFiles.push(file);
      hunk = undefined;
      continue;
    }

    const rows = file?.lines ?? preamble;
    const marker = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(text);
    if (marker) {
      if (file) file.inBinaryPatch = false;
      const [, old, oldCount, next, newCount] = marker;
      hunk = {
        row: rows.length,
        old: Number(old),
        new: Number(next),
        oldLeft: Number(oldCount ?? 1),
        newLeft: Number(newCount ?? 1),
      };
      rows.push({ text, kind: "hunk" });
      continue;
    }

    if (hunk && (hunk.oldLeft > 0 || hunk.newLeft > 0) && /^[ +\-]|^$/.test(text)) {
      const row: DiffLine = { text, hunk: hunk.row };
      if (!text.startsWith("+") && hunk.oldLeft > 0) {
        row.old = hunk.old++;
        hunk.oldLeft--;
      }
      if (!text.startsWith("-") && hunk.newLeft > 0) {
        row.new = hunk.new++;
        hunk.newLeft--;
      }
      if (text.startsWith("+")) {
        row.kind = "add";
        if (file) file.additions += 1;
        totalAdditions += 1;
      } else if (text.startsWith("-")) {
        row.kind = "del";
        if (file) file.deletions += 1;
        totalDeletions += 1;
      }
      rows.push(row);
      continue;
    }

    if (file) {
      if (text.startsWith("--- ")) {
        file.oldPath = patchPath(text.slice(4), "a/");
        continue;
      }
      if (text.startsWith("+++ ")) {
        file.newPath = patchPath(text.slice(4), "b/");
        continue;
      }
      if (text.startsWith("rename from ")) {
        file.oldPath = gitPath(text.slice("rename from ".length));
        file.isRename = true;
        continue;
      }
      if (text.startsWith("rename to ")) {
        file.newPath = gitPath(text.slice("rename to ".length));
        file.isRename = true;
        continue;
      }
      if (text.startsWith("copy from ")) {
        file.oldPath = gitPath(text.slice("copy from ".length));
        file.isCopy = true;
        continue;
      }
      if (text.startsWith("copy to ")) {
        file.newPath = gitPath(text.slice("copy to ".length));
        file.isCopy = true;
        continue;
      }
      if (text.startsWith("new file mode ")) {
        file.isNew = true;
        continue;
      }
      if (text.startsWith("deleted file mode ")) {
        file.isDeleted = true;
        continue;
      }
      if (text.startsWith("old mode ")) {
        file.oldMode = text.slice("old mode ".length).trim();
        continue;
      }
      if (text.startsWith("new mode ")) {
        file.newMode = text.slice("new mode ".length).trim();
        continue;
      }
      if (text.startsWith("similarity index ")) {
        file.similarity = text.slice("similarity index ".length).trim();
        continue;
      }
      if (text.startsWith("dissimilarity index ") || text.startsWith("index ")) {
        continue;
      }
      if (text.startsWith("Binary files ")) {
        file.binary = true;
        file.notices.push(text);
        continue;
      }
      if (text === "GIT binary patch") {
        file.binary = true;
        file.inBinaryPatch = true;
        if (!file.notices.some((notice) => notice.startsWith("Binary files"))) {
          file.notices.push("Binary file differs");
        }
        continue;
      }
      if (file.inBinaryPatch) {
        continue;
      }
    }

    rows.push({
      text,
      kind: text.startsWith("\\") ? "file" : undefined,
    });
  }

  return {
    files: rawFiles.map(finalizeFile),
    preamble,
    totalAdditions,
    totalDeletions,
  };
}

export function splitFilePath(path: string): { dir: string; name: string } {
  const slash = path.lastIndexOf("/");
  if (slash === -1) return { dir: "", name: path };
  return { dir: path.slice(0, slash + 1), name: path.slice(slash + 1) };
}
