import assert from "node:assert/strict";
import test from "node:test";
import {
  conversationFileTarget,
  createKnownArtifactMatcher,
  externalConversationUrl,
  inlineCodeConversationUrl,
  proseConversationFiles,
} from "../src/lib/conversation-links.ts";

test("file positions support ranges and columns with the daemon's positive u32 locator", () => {
  for (const [source, expected] of [
    ["src/main.rs#l12c4", "src/main.rs:12:4"],
    ["src/main.rs#L12-L19", "src/main.rs:12"],
    ["src/main.rs:012-19", "src/main.rs:12"],
    ["src/main.rs:12:4#L7", "src/main.rs:12:4"],
    ["src/main.rs#L0", "src/main.rs"],
    ["src/main.rs:17:0", "src/main.rs:17"],
    ["src/main.rs:4294967296", "src/main.rs"],
    ["Makefile:12-19", "Makefile:12"],
  ]) assert.equal(conversationFileTarget(source, true), expected, source);
});

test("Markdown file destinations preserve encoded reserved characters and local URI spelling", () => {
  for (const [source, expected] of [
    ["src/My%20notes.md?view=preview#L9", "src/My notes.md:9"],
    ["src/100%_Done%20%231.md", "src/100%_Done #1.md"],
    ["src/file%2520name.md", "src/file%20name.md"],
    ["src/a%3Fb.md#history", "src/a?b.md"],
    [" file.md ", " file.md "],
    ["file://localhost/tmp/My%20notes.md?view=preview#L5C2", "file:///tmp/My%20notes.md:5:2"],
    ["file:///tmp/report%231.md#L5-6", "file:///tmp/report%231.md:5"],
    ["sandbox:/mnt/data/report%231.csv#L2", "/mnt/data/report#1.csv:2"],
  ]) assert.equal(conversationFileTarget(source, true), expected, source);
});

test("file recognition rejects remote authorities, unsafe schemes and incomplete paths", () => {
  for (const source of [
    "#heading", "?view=raw", "//host/a.md", "%2F%2Fhost/a.md", "file://evilhost/a.md",
    "file://localhost//host/a.md", "file:///tmp/a%00b.md", "file://user@localhost/a.md",
    "sandbox://host/a.md", "sandbox:/%2fhost/a.md", "sandbox:report.md", "https://host/a.md",
    "vscode://file/tmp/a.md", "javascript%3Aalert.md", "C:/users/a.md", "src/…/a.md",
    "src/a%5cb.md", "src/a%0ab.md",
  ]) assert.equal(conversationFileTarget(source, true), undefined, source);
});

test("inline file references recognize filenames without turning ordinary code into controls", () => {
  for (const [source, expected] of [
    ["REPORT.md", "REPORT.md"], ["qwen4-b40-repro.zip", "qwen4-b40-repro.zip"],
    [" Dockerfile ", "Dockerfile"], [".gitignore", ".gitignore"],
    ["src/Makefile", "src/Makefile"], ["README:12", "README:12"],
    ["./design notes.md", "./design notes.md"], ["(group)/[id]/+page.svelte", "(group)/[id]/+page.svelte"],
    ["src/a%20b.ts", "src/a%20b.ts"], ["file:///tmp/a%20b.ts", "file:///tmp/a%20b.ts"],
  ]) assert.equal(conversationFileTarget(source), expected, source);
  for (const source of [
    "str.length", "a/b", "I/W217:220", "192.168.0.1:5000", "example.com/a.ts",
    "npm install ./lib.js", "/usr/local/bin/node server.js", "./tool --read file.ts",
  ]) assert.equal(conversationFileTarget(source), undefined, source);
});

const artifact = (path, role = "deliverable", extra = {}) => ({
  path,
  role,
  source: "workspace",
  exists: true,
  pinned: false,
  format: "file",
  title: path.split("/").at(-1) || path,
  updatedAt: "2026-12-20T00:00:00Z",
  ...extra,
});

test("known artifact matcher links registered paths, suffixes, directories and same-directory files", () => {
  const run = "_workspace/runs/20261218-q4b40-71af2e90";
  const matcher = createKnownArtifactMatcher([
    artifact(`${run}/REPORT.md`),
    artifact(`${run}/REPRODUCE.md`),
    artifact(`${run}/qwen4-b40-repro.zip`),
    artifact(`${run}/results/business-pa8/business-main.md`),
    artifact(`${run}/results/round3-pd.md`),
    artifact(`${run}/results/archive.tar.gz`),
    artifact(`${run}/results/My Report Final.md`),
    artifact(`${run}/evidence/results/accuracy-r3/summary.parquet`, "produced"),
    artifact(`${run}/evidence/results/accuracy-r3/weights.safetensors`, "produced"),
    artifact(`${run}/inputs/pa1.jsonl`, "referenced"),
  ]);
  for (const [source, expected] of [
    [`${run}/REPORT.md`, `${run}/REPORT.md`],
    ["REPORT.md", "REPORT.md"],
    ["REPRODUCE.md", "REPRODUCE.md"],
    ["qwen4-b40-repro.zip", "qwen4-b40-repro.zip"],
    ["results/business-pa8/business-main.md", "results/business-pa8/business-main.md"],
    ["business-pa8/business-main.md", "business-pa8/business-main.md"],
    ["business-main.md", "business-main.md"],
    ["results/archive.tar.gz", "results/archive.tar.gz"],
    ["archive.tar.gz", "archive.tar.gz"],
    ["results/My Report Final.md", "results/My Report Final.md"],
    ["My Report Final.md", "My Report Final.md"],
    ["evidence/results/accuracy-r3/summary.parquet", "evidence/results/accuracy-r3/summary.parquet"],
    ["summary.parquet", "summary.parquet"],
    ["weights.safetensors", "weights.safetensors"],
    ["results/business-pa8/", "results/business-pa8/"],
    ["results/business-pa9/", "results/business-pa9/"],
    ["results/business-pa8", "results/business-pa8"],
    ["business-pa8/", "business-pa8/"],
    ["evidence/results/accuracy-r3/", "evidence/results/accuracy-r3/"],
    ["results/", "results/"],
    ["results/round3-nonpd.md", "results/round3-nonpd.md"],
    ["REPORT.md:12", "REPORT.md:12"],
    ["results/round3-nonpd.md#L7", "results/round3-nonpd.md:7"],
  ]) assert.equal(matcher.matches(source), expected, source);
});

test("known artifact matcher rejects wildcards, commands, URLs and unregistered code", () => {
  const matcher = createKnownArtifactMatcher([
    artifact("results/business-pa8/business-main.md"),
    artifact("results/round3-pd.md"),
    artifact("inputs/pa1.jsonl", "referenced"),
    artifact("REPORT.md"),
    artifact("missing.bin", "deliverable", { exists: false }),
  ]);
  for (const source of [
    "service.py", "env.sh", "inputs/pa6.jsonl", "scripts/service.py",
    "results/*.md", "results/?.md", "results/[ab].md", "results/{a,b}.md",
    "cat results/round3-nonpd.md", "results/round3-nonpd.md --help",
    "results/round3-nonpd.md; rm -rf /", "results/round3-nonpd.md | cat",
    "results/round3-nonpd.md && rm", "npm install ./lib.js", "curl https://example.com/a.md",
    "https://example.com/REPORT.md", "http://example.com/a.parquet",
    "file:///tmp/REPORT.md", "sandbox:/tmp/REPORT.md", "//host/REPORT.md",
    "mailto:user@example.com", "C:/tmp/REPORT.md",
    "./REPORT.md", "../REPORT.md", "/tmp/REPORT.md", "~/REPORT.md",
    "missing.bin",
  ]) assert.equal(matcher.matches(source), undefined, source);
});

test("static fallback keeps explicit links while ignoring unregistered code and unknown extensions", () => {
  for (const [source, expected] of [
    ["src/main.ts", "src/main.ts"],
    ["src/a%20b.ts", "src/a%20b.ts"],
    ["(group)/[id]/+page.svelte", "(group)/[id]/+page.svelte"],
    ["REPORT.md", "REPORT.md"],
    ["qwen4-b40-repro.zip", "qwen4-b40-repro.zip"],
    ["Makefile:7-9", "Makefile:7"],
    ["README:12", "README:12"],
    ["./service.py", "./service.py"],
    ["/tmp/script.sh", "/tmp/script.sh"],
  ]) assert.equal(conversationFileTarget(source), expected, source);
  for (const source of [
    "service.py", "env.sh", "inputs/pa6.jsonl", "data.parquet", "archive.tar.gz", "**/*.ts",
  ]) assert.equal(conversationFileTarget(source), undefined, source);
});

test("prose paths retain balanced punctuation and leave surrounding punctuation and routes alone", () => {
  const text = "A (/tmp/a(b).rs:12), B /workspaces/app/[id].tsx。然后 /api/v1/users.json";
  assert.deepEqual(proseConversationFiles(text), ["/tmp/a(b).rs:12", "/workspaces/app/[id].tsx"].map((label) => ({
    index: text.indexOf(label), label, target: label,
  })));
  assert.deepEqual(proseConversationFiles("Read /tmp/…/a.md and /tmp/a/..."), []);
  assert.equal(proseConversationFiles("See /repo-x/main.rs#L42.")[0].target, "/repo-x/main.rs:42");
});

test("only external HTTP(S) links without credentials are navigable", () => {
  assert.equal(externalConversationUrl(" https://EXAMPLE.org/ref?q=1#L2 "), "https://example.org/ref?q=1#L2");
  assert.equal(
    inlineCodeConversationUrl(" https://huggingface.co/audnai/penclaw-Ergo-unrestricted "),
    "https://huggingface.co/audnai/penclaw-Ergo-unrestricted",
  );
  for (const source of [
    "//example.org/a", "https:///example.org", "https://user:pass@example.org/",
    "https://host\\example.org", "https://host\n.example.org", "javascript:alert(1)",
    "data:text/html,test", "file:///tmp/a.md", "sandbox:/tmp/a.md",
  ]) {
    assert.equal(externalConversationUrl(source), undefined, source);
    assert.equal(inlineCodeConversationUrl(source), undefined, source);
  }
  for (const command of ["curl https://example.com", "https://example.com --help", "  "]) {
    assert.equal(inlineCodeConversationUrl(command), undefined, command);
  }
});

test("typed file resolution only falls back for missing methods and never branches on localized errors", async () => {
  const { readFile } = await import("node:fs/promises");
  const hook = await readFile(new URL("../src/components/useOpenConversationFile.tsx", import.meta.url), "utf8");
  assert.match(hook, /switch \(result\.status\)/);
  assert.match(hook, /error\.code === -32601/);
  assert.doesNotMatch(hook, /(?:\.message|errorMessage)\s*(?:!={1,2}|={2,3})/);
});

test("inline code treats home-relative paths as explicit without expanding them on the renderer", () => {
  for (const path of ["~/.agents/skills/demo/scripts/verify_dataset.py:11:3", "~/bin/tool", "~/技能 说明/a.py", "~/data/"]) {
    assert.equal(conversationFileTarget(path), path);
  }
  assert.equal(conversationFileTarget("~other/bin/tool"), undefined);
  assert.equal(conversationFileTarget("~/bad\nname"), undefined);
});
