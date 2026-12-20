import assert from "node:assert/strict";
import test from "node:test";
import {
  conversationFileTarget,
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
