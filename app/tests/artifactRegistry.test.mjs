import assert from "node:assert/strict";
import test from "node:test";
import { artifactGroups, artifactKey, disambiguateArtifactLabels } from "../src/lib/conversation-artifacts.ts";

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
