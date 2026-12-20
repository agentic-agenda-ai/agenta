import assert from "node:assert/strict";
import test from "node:test";
import {
  aggregateArtifacts, artifactCanonicalKey, artifactFileName, artifactGroups, artifactKey, artifactLabel,
  disambiguateArtifactLabels, filterArtifacts,
} from "../src/lib/conversation-artifacts.ts";

const item = (path, sessionId = "one", extra = {}) => ({
  sessionId, path, title: path.split("/").at(-1), source: "workspace",
  role: "produced", pinned: false, exists: true, ...extra,
});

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

test("instant search matches file names, paths, descriptions, members and owners", () => {
  const rows = [
    item("runs/alpha/REPORT.md", "s1", {
      title: "交付报告（修正版）", agentName: "Researcher", sessionTitle: "Round three",
    }),
    item("runs/beta/notes.md", "s2", { title: "Notes", agentName: "Writer", sessionTitle: "Draft" }),
  ];
  const owners = row => row.sessionId === "s2" ? "dsh" : "codex";
  assert.equal(filterArtifacts(rows, "").length, 2);
  assert.deepEqual(filterArtifacts(rows, "report", owners).map(artifactFileName), ["REPORT.md"]);
  assert.deepEqual(filterArtifacts(rows, "runs/beta", owners).map(artifactFileName), ["notes.md"]);
  assert.deepEqual(filterArtifacts(rows, "修正版", owners).map(artifactFileName), ["REPORT.md"]);
  assert.deepEqual(filterArtifacts(rows, "researcher round", owners).map(artifactFileName), ["REPORT.md"]);
  assert.deepEqual(filterArtifacts(rows, "writer", owners).map(artifactFileName), ["notes.md"]);
  assert.deepEqual(filterArtifacts(rows, "dsh", owners).map(artifactFileName), ["notes.md"]);
  assert.equal(filterArtifacts(rows, "missing", owners).length, 0);
});

test("todo aggregation groups only verified canonical files from the same source", () => {
  const rows = [
    item("runs/report/REPORT.md", "session1", { canonicalId: "file-1" }),
    item("runs/report/REPORT.md", "session2", { canonicalId: "file-1" }),
    { ...item("runs/report/REPORT.md", "session1", { canonicalId: "file-1" }), source: "antigravity" },
    item("REPORT.md", "session3"),
    item("REPORT.md", "session4"),
  ];
  assert.equal(artifactCanonicalKey(rows[0]), artifactCanonicalKey(rows[1]));
  assert.notEqual(artifactCanonicalKey(rows[0]), artifactCanonicalKey(rows[2]));
  assert.notEqual(artifactCanonicalKey(rows[3]), artifactCanonicalKey(rows[4]));
  const groups = aggregateArtifacts(rows);
  assert.equal(groups.length, 4);
  assert.equal(groups[0].others.length, 1);
  assert.equal(groups[0].otherSessions, 1);
  assert.equal(groups[1].primary.source, "antigravity");
});

test("aggregation keeps pinned, highest-role and latest registered records on the main row", () => {
  const [group] = aggregateArtifacts([
    item("REPORT.md", "s1", { canonicalId: "c1", role: "produced", registeredAt: "2026-12-20T09:00:00Z" }),
    item("REPORT.md", "s2", { canonicalId: "c1", role: "deliverable", registeredAt: "2026-12-19T09:00:00Z" }),
    item("REPORT.md", "s3", { canonicalId: "c1", role: "deliverable", registeredAt: "2026-12-20T10:00:00Z" }),
    item("REPORT.md", "s4", {
      canonicalId: "c1", role: "deliverable", registeredAt: "2026-12-18T09:00:00Z", pinned: true,
    }),
  ]);
  assert.equal(group.primary.sessionId, "s4");
  assert.equal(group.otherSessions, 3);
  assert.deepEqual(group.others.map(row => row.sessionId), ["s3", "s2", "s1"]);

  const [byRole] = aggregateArtifacts([
    item("REPORT.md", "s1", { canonicalId: "c2", role: "produced", registeredAt: "2026-12-20T09:00:00Z" }),
    item("REPORT.md", "s2", { canonicalId: "c2", role: "deliverable", registeredAt: "2026-12-19T09:00:00Z" }),
  ]);
  assert.equal(byRole.primary.sessionId, "s2");

  const [byLatest] = aggregateArtifacts([
    item("REPORT.md", "s1", { canonicalId: "c3", registeredAt: "2026-12-19T09:00:00Z" }),
    item("REPORT.md", "s2", { canonicalId: "c3", registeredAt: "2026-12-20T09:00:00Z" }),
  ]);
  assert.equal(byLatest.primary.sessionId, "s2");
});
