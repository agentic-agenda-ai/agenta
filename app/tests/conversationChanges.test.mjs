import assert from "node:assert/strict";
import test from "node:test";
import {
  filterChangeSources,
  isManagedBranch,
  parsePatch,
  partitionChangeBranches,
  sourceKey,
  splitFilePath,
} from "../src/lib/conversation-changes.ts";

test("isManagedBranch identifies agenta/* worktree branches", () => {
  assert.equal(isManagedBranch("agenta/todo-123"), true);
  assert.equal(isManagedBranch("main"), false);
  assert.equal(isManagedBranch("origin/agenta/todo-123"), false);
});

test("partitionChangeBranches places main #1 and separates managed agenta/* branches", () => {
  const branches = [
    "agenta/agenta-5d72f5d5",
    "agenta/todo-263c8a2a",
    "backup/old-main-20261203",
    "origin/main",
    "origin/feature",
    "wip/approval-reviewer-1201",
    "master",
    "main",
  ];

  const partitioned = partitionChangeBranches(branches, { baseBranch: "main" });
  assert.deepEqual(partitioned.primary, [
    "main",
    "master",
    "backup/old-main-20261203",
    "wip/approval-reviewer-1201",
    "origin/main",
    "origin/feature",
  ]);
  assert.deepEqual(partitioned.managed, [
    "agenta/agenta-5d72f5d5",
    "agenta/todo-263c8a2a",
  ]);
});

test("partitionChangeBranches preserves taskBase/baseBranch/selectedBranch and drops other agenta/* when taskBase is set", () => {
  const branches = [
    "agenta/other",
    "agenta/base-task",
    "feature/ui",
    "main",
  ];

  const withTaskBase = partitionChangeBranches(branches, {
    baseBranch: "main",
    taskBase: "agenta/base-task",
  });
  assert.deepEqual(withTaskBase.primary, [
    "agenta/base-task",
    "main",
    "feature/ui",
  ]);
  assert.deepEqual(withTaskBase.managed, []);

  const withSelectedManaged = partitionChangeBranches(branches, {
    baseBranch: "main",
    selectedBranch: "agenta/other",
  });
  assert.deepEqual(withSelectedManaged.primary, [
    "main",
    "feature/ui",
    "agenta/other",
  ]);
  assert.deepEqual(withSelectedManaged.managed, ["agenta/base-task"]);
});

test("filterChangeSources filters across uncommitted, turns, branches, commits, and opt-in agenta/* branches", () => {
  const sources = {
    git: true,
    baseBranch: "main",
    branches: ["main", "feature/ui", "agenta/todo-123"],
    commits: [
      { id: "94b5fbe77aa441dad13c069c8029b0dd7508a250", summary: "feat: polish sidebar hover" },
      { id: "abe328f078ee3bb35888185a02d46a3c804dc960", summary: "feat: checkout mode selector" },
    ],
    turns: ["turn-abc12345"],
  };
  const { primary, managed } = partitionChangeBranches(sources.branches, {
    baseBranch: sources.baseBranch,
  });

  const defaultView = filterChangeSources({
    sources,
    primaryBranches: primary,
    managedBranches: managed,
    allowManaged: true,
    showManaged: false,
    query: "",
    tab: "all",
    turnLabels: { "turn-abc12345": "回合 · 21:00" },
  });
  assert.equal(defaultView.uncommitted, true);
  assert.deepEqual(defaultView.branches, ["main", "feature/ui"]);
  assert.equal(defaultView.commits.length, 2);
  assert.equal(defaultView.turns.length, 1);
  assert.equal(defaultView.showingManaged, false);

  const shaSearch = filterChangeSources({
    sources,
    primaryBranches: primary,
    managedBranches: managed,
    allowManaged: true,
    showManaged: false,
    query: "94b5fb",
    tab: "all",
  });
  assert.equal(shaSearch.uncommitted, false);
  assert.deepEqual(shaSearch.branches, []);
  assert.deepEqual(shaSearch.commits.map((c) => c.id), [
    "94b5fbe77aa441dad13c069c8029b0dd7508a250",
  ]);

  const agentaSearch = filterChangeSources({
    sources,
    primaryBranches: primary,
    managedBranches: managed,
    allowManaged: true,
    showManaged: false,
    query: "agenta/todo",
    tab: "all",
  });
  assert.equal(agentaSearch.showingManaged, true);
  assert.deepEqual(agentaSearch.branches, ["agenta/todo-123"]);

  const commitsTab = filterChangeSources({
    sources,
    primaryBranches: primary,
    managedBranches: managed,
    allowManaged: true,
    showManaged: false,
    query: "checkout",
    tab: "commits",
  });
  assert.equal(commitsTab.uncommitted, false);
  assert.deepEqual(commitsTab.branches, []);
  assert.deepEqual(commitsTab.turns, []);
  assert.equal(commitsTab.commits.length, 1);
});

test("parsePatch extracts status, counts, clean line numbers, and strips plumbing lines", () => {
  const rawDiff = [
    "diff --git a/app/src/old.ts b/app/src/new.ts",
    "similarity index 80%",
    "rename from app/src/old.ts",
    "rename to app/src/new.ts",
    "index 1111111..2222222 100644",
    "--- a/app/src/old.ts",
    "+++ b/app/src/new.ts",
    "@@ -1,3 +1,4 @@",
    " const a = 1;",
    "-const b = 2;",
    "+const b = 3;",
    "+const c = 4;",
    " export { a };",
    "diff --git a/added.txt b/added.txt",
    "new file mode 100644",
    "index 0000000..3333333",
    "--- /dev/null",
    "+++ b/added.txt",
    "@@ -0,0 +1 @@",
    "+hello",
    "diff --git a/removed.txt b/removed.txt",
    "deleted file mode 100644",
    "index 4444444..0000000",
    "--- a/removed.txt",
    "+++ /dev/null",
    "@@ -1 +0,0 @@",
    "-bye",
    "diff --git a/empty.txt b/empty.txt",
    "new file mode 100644",
    "index 0000000..e69de29",
    "diff --git a/logo.png b/logo.png",
    "index 5555555..6666666 100644",
    "Binary files a/logo.png and b/logo.png differ",
  ].join("\n");

  const parsed = parsePatch(rawDiff);
  assert.equal(parsed.totalAdditions, 3);
  assert.equal(parsed.totalDeletions, 2);
  assert.equal(parsed.files.length, 5);

  const [renamed, added, deleted, empty, binary] = parsed.files;
  assert.equal(renamed.status, "renamed");
  assert.equal(renamed.oldPath, "app/src/old.ts");
  assert.equal(renamed.newPath, "app/src/new.ts");
  assert.equal(renamed.additions, 2);
  assert.equal(renamed.deletions, 1);
  assert.equal(renamed.lines.length, 6);
  assert.equal(renamed.lines[0].kind, "hunk");
  assert.deepEqual(
    renamed.lines.slice(1).map((l) => [l.kind ?? "ctx", l.old, l.new, l.hunk]),
    [
      ["ctx", 1, 1, 0],
      ["del", 2, undefined, 0],
      ["add", undefined, 2, 0],
      ["add", undefined, 3, 0],
      ["ctx", 3, 4, 0],
    ],
  );

  assert.equal(added.status, "added");
  assert.equal(added.oldPath, undefined);
  assert.equal(added.newPath, "added.txt");
  assert.equal(added.additions, 1);
  assert.equal(added.deletions, 0);

  assert.equal(deleted.status, "deleted");
  assert.equal(deleted.oldPath, "removed.txt");
  assert.equal(deleted.newPath, undefined);
  assert.equal(deleted.additions, 0);
  assert.equal(deleted.deletions, 1);

  assert.equal(empty.status, "added");
  assert.equal(empty.newPath, "empty.txt");
  assert.equal(empty.lines.length, 0);
  assert.deepEqual(empty.notices, ["Empty file added"]);

  assert.equal(binary.binary, true);
  assert.equal(binary.lines.length, 0);
  assert.equal(binary.notices[0], "Binary files a/logo.png and b/logo.png differ");
});

test("splitFilePath and sourceKey preserve path integrity and source keys", () => {
  assert.deepEqual(splitFilePath("report.md"), { dir: "", name: "report.md" });
  assert.deepEqual(splitFilePath("app/src/components/DiffView.tsx"), {
    dir: "app/src/components/",
    name: "DiffView.tsx",
  });
  assert.equal(sourceKey({ kind: "uncommitted" }), "uncommitted");
  assert.equal(sourceKey({ kind: "base", branch: "main" }), "base:main");
  assert.equal(sourceKey({ kind: "commit", commit: "abc" }), "commit:abc");
  assert.equal(sourceKey({ kind: "turn", turnId: "t1" }), "turn:t1");
});
