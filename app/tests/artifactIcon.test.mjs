import assert from "node:assert/strict";
import test from "node:test";
import { artifactIconKind } from "../src/lib/artifactIcon.ts";

const artifact = (path, format = "file") => ({ path, format });

test("artifactIconKind resolves documents, code, and structured files", () => {
  assert.equal(artifactIconKind(artifact("docs/report.md", "markdown")), "document");
  assert.equal(artifactIconKind(artifact("notes/readme.txt", "text")), "document");
  assert.equal(artifactIconKind(artifact("app/src/main.ts")), "code");
  assert.equal(artifactIconKind(artifact("crates/agentad/src/main.rs")), "code");
  assert.equal(artifactIconKind(artifact("Dockerfile")), "code");
  assert.equal(artifactIconKind(artifact("data/config.json")), "json");
  assert.equal(artifactIconKind(artifact("assets/preview.png")), "image");
  assert.equal(artifactIconKind(artifact("assets/logo.svg")), "image");
  assert.equal(artifactIconKind(artifact("data/table.csv")), "spreadsheet");
  assert.equal(artifactIconKind(artifact("build/bundle.zip")), "archive");
  assert.equal(artifactIconKind(artifact("changes/fix.patch")), "diff");
});

test("artifactIconKind honors image and text formats for extensionless paths", () => {
  assert.equal(artifactIconKind(artifact("assets/capture.bin", "image")), "image");
  assert.equal(artifactIconKind(artifact("notes/plain", "text")), "document");
});

test("artifactIconKind falls back to a generic file for unknown binaries", () => {
  assert.equal(artifactIconKind(artifact("artifacts/blob.bin", "file")), "file");
});

test("artifactIconKind ignores trailing line and column suffixes", () => {
  assert.equal(artifactIconKind(artifact("crates/agentad/src/main.rs:12:3")), "code");
  assert.equal(artifactIconKind(artifact("docs/report.md:12:3", "markdown")), "document");
});
