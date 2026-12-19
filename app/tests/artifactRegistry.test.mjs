import assert from "node:assert/strict";
import test from "node:test";
import { artifactFileName, artifactGroups, artifactKey, artifactLabel, disambiguateArtifactLabels } from "../src/lib/conversation-artifacts.ts";

const item = (path, sessionId = "one") => ({ sessionId, path, title: path.split("/").at(-1), source: "workspace" });

test("directory hints use only the shortest distinguishing parent suffix", () => {
  const rows = ["one/a/shared/REPORT.md", "two/b/shared/REPORT.md", "two/c/REPORT.md", "single.md"].map(p => item(p));
  const labels = disambiguateArtifactLabels(rows);
  assert.deepEqual(rows.map(a => labels.get(artifactKey(a))), ["a/shared", "b/shared", "c", undefined]);
});

test("identical paths in different sessions and roots keep separate keys and labels", () => {
  const rows = [item("REPORT.md", "abc123-x"), item("REPORT.md", "abc123-y"),
    { ...item("REPORT.md", "abc123-x"), source: "antigravity" }];
  const labels = disambiguateArtifactLabels(rows);
  assert.equal(new Set(rows.map(artifactKey)).size, 3);
  assert.equal(new Set(labels.values()).size, 3);
});

test("pinned references stay with outputs and ordinary mentions fold away", () => {
  const pinned = { ...item("p.md"), pinned: true, role: "referenced" };
  const produced = { ...item("r.md"), role: "produced" };
  const old = { ...item("old.md"), role: "referenced" };
  assert.deepEqual(artifactGroups([pinned, produced, old]), { primary: [pinned, produced], references: [old] });
});

test("file names stay identical across registration titles and sessions", () => {
  const registered = { ...item("runs/one/REPORT.md", "session1"), title: "修正版" };
  const rows = [registered, item(registered.path, "session2"), item("runs/two/REPORT.md")];
  const labels = disambiguateArtifactLabels(rows);
  assert.deepEqual(rows.map(artifactFileName), ["REPORT.md", "REPORT.md", "REPORT.md"]);
  assert.deepEqual(rows.map(row => artifactLabel(row, labels)), [
    "REPORT.md · one · session1", "REPORT.md · one · session2", "REPORT.md · two",
  ]);
  assert.equal(registered.title, "修正版");
});

test("shared descriptions do not create collisions between different file names", () => {
  const rows = ["报告 v2.MD", "data.tar.gz"].map(name => ({ ...item("files/" + name), title: "统一说明" }));
  const labels = disambiguateArtifactLabels(rows);
  assert.equal(labels.size, 0);
  assert.deepEqual(rows.map(row => artifactLabel(row, labels)), ["报告 v2.MD", "data.tar.gz"]);
});
