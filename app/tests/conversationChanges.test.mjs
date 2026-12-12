import assert from "node:assert/strict";
import test from "node:test";
import {
  allDiffItemsFolded,
  buildDiffFileEntries,
  buildDiffFileTree,
  diffHunks,
  filterChangeSources,
  filterDiffFiles,
  isManagedBranch,
  parsePatch,
  partitionChangeBranches,
  sourceKey,
  splitDiffRows,
  splitFilePath,
  toggleDiffFolds,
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

const patchBlock = (path, removed = "before", added = "after") => [
  `diff --git a/${path} b/${path}`,
  `--- a/${path}`,
  `+++ b/${path}`,
  "@@ -1 +1 @@",
  `-${removed}`,
  `+${added}`,
].join("\n");

// Adapted cases from T3 Code 797fc4471c1cffa7e78329e5451d072d374ff737,
// apps/web/src/lib/{diffRendering,turnDiffTree}.test.ts and StyledDiffCodeView.browser.test.tsx.
test("file identities survive another file being inserted before repeated blocks", () => {
  const patch = [patchBlock("same.ts"), patchBlock("same.ts", "later", "second")].join("\n");
  const before = buildDiffFileEntries(parsePatch(patch).files);
  const after = buildDiffFileEntries(parsePatch(`${patchBlock("earlier.ts")}\n${patch}`).files);
  assert.notEqual(before[0].key, before[1].key);
  assert.deepEqual(after.slice(1).map(({ key }) => key), before.map(({ key }) => key));
});

test("add/delete pairs at one path have distinct, order-independent identities", () => {
  const files = parsePatch([
    "diff --git a/same.ts b/same.ts", "new file mode 100644",
    "diff --git a/same.ts b/same.ts", "deleted file mode 100644",
  ].join("\n")).files;
  const keys = buildDiffFileEntries(files).map(({ key }) => key);
  assert.notEqual(keys[0], keys[1]);
  assert.deepEqual(buildDiffFileEntries(files.toReversed()).map(({ key }) => key), keys.toReversed());
});

test("file tree compacts unbranched directories and rolls up additions, deletions, and files", () => {
  const entries = buildDiffFileEntries(parsePatch([
    patchBlock("apps/server/src/two.ts"),
    patchBlock("apps/server/src/one.ts"),
    patchBlock("apps/server/index.ts"),
    patchBlock("README.md"),
  ].join("\n")).files);
  const { nodes, directoryKeys } = buildDiffFileTree(entries);
  const [server, readme] = nodes;
  assert.equal(server.name, "apps/server");
  assert.equal(server.path, "apps/server");
  assert.deepEqual([server.fileCount, server.additions, server.deletions], [3, 3, 3]);
  assert.deepEqual(server.children.map(({ name }) => name), ["src", "index.ts"]);
  assert.deepEqual(server.children[0].children.map(({ name }) => name), ["one.ts", "two.ts"]);
  assert.deepEqual(directoryKeys, ["dir:apps", "dir:apps/server/src"]);
  assert.equal(readme.name, "README.md");
});

test("tree keeps a file/directory name collision and repeated file rows individually addressable", () => {
  const entries = buildDiffFileEntries(parsePatch([
    patchBlock("docs/old.md"), patchBlock("docs"), patchBlock("docs"),
  ].join("\n")).files);
  const { nodes } = buildDiffFileTree(entries);
  assert.deepEqual(nodes.map(({ name, kind }) => [name, kind]), [
    ["docs", "directory"], ["docs", "file"], ["docs", "file"],
  ]);
  assert.equal(new Set(nodes.map(({ key }) => key)).size, 3);
  assert.equal(nodes[0].children[0].entry.index, 0);
  assert.deepEqual(nodes.slice(1).map(({ entry }) => entry.index), [1, 2]);
});

test("file search matches both decoded paths of a rename and trims mixed-case input", () => {
  const entries = buildDiffFileEntries(parsePatch([
    'diff --git "a/docs/Old Name.txt" "b/manuals/New Name.txt"',
    "similarity index 100%", "rename from docs/Old Name.txt", "rename to manuals/New Name.txt",
    patchBlock("manuals/unrelated.ts"),
  ].join("\n")).files);
  assert.deepEqual(filterDiffFiles(entries, "  DOCS/OLD NAME ").map(({ path }) => path), ["manuals/New Name.txt"]);
  assert.deepEqual(filterDiffFiles(entries, "new name").map(({ path }) => path), ["manuals/New Name.txt"]);
  assert.deepEqual(filterDiffFiles(entries, " "), entries);
  assert.deepEqual(filterDiffFiles(entries, "missing path"), []);
});

test("bulk folding affects just the current items and leaves future files expanded", () => {
  const previous = new Set(["outside", "a"]);
  const folded = toggleDiffFolds(["a", "b"], previous);
  assert.deepEqual(folded, new Set(["outside", "a", "b"]));
  assert.deepEqual(previous, new Set(["outside", "a"]));
  assert.equal(allDiffItemsFolded(["a", "b", "arrived"], folded), false);
  assert.deepEqual(toggleDiffFolds(["a", "b"], folded), new Set(["outside"]));
});

test("copied files carry their own status and notice and can be found by the old path", () => {
  const { files } = parsePatch([
    "diff --git a/samples/Example.md b/docs/example.md", "similarity index 100%",
    "copy from samples/Example.md", "copy to docs/example.md",
  ].join("\n"));
  assert.equal(files[0].status, "copied");
  assert.deepEqual(files[0].notices, ["Copied without textual changes"]);
  assert.equal(filterDiffFiles(buildDiffFileEntries(files), "samples/example").length, 1);
});

const patchWithGaps = [
  "diff --git a/code.ts b/code.ts", "old mode 100644", "new mode 100755",
  "--- a/code.ts", "+++ b/code.ts", "@@ -1,3 +1,4 @@", " context", "-old", "+first", "+second", " ending",
  "@@ -50 +51 @@", "-last old", "\\ No newline at end of file", "+last new", "\\ No newline at end of file",
].join("\n");

test("hunk counters use actual changed lines and preserve mode notices on text diffs", () => {
  const { files: [file] } = parsePatch(patchWithGaps);
  assert.deepEqual([...diffHunks(file.lines)], [
    [0, { additions: 2, deletions: 1 }],
    [6, { additions: 1, deletions: 1 }],
  ]);
  assert.deepEqual(file.notices, ["Mode 100644 → 100755"]);
});

test("split display pairs edits and context without reindexing original patch rows", () => {
  const { files: [file] } = parsePatch(patchWithGaps);
  const rows = splitDiffRows(file.lines);
  assert.deepEqual(rows.slice(0, 5), [
    { full: 0 }, { old: 1, new: 1 }, { old: 2, new: 3 }, { old: undefined, new: 4 }, { old: 5, new: 5 },
  ]);
  assert.deepEqual(rows.slice(5), [
    { full: 6 }, { old: 7, new: undefined }, { full: 8 }, { old: undefined, new: 9 }, { full: 10 },
  ]);
  assert.deepEqual([file.lines[2].old, file.lines[3].new, file.lines[9].new], [2, 2, 51]);
});
