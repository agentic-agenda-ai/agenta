import assert from "node:assert/strict";
import test from "node:test";
import { composerCodeLanguage, detectCodeLanguage, splitHastIntoLines, withCodeLanguage } from "../src/lib/codeLanguage.ts";

test("detectCodeLanguage resolves source extensions and special filenames", () => {
  assert.deepEqual(detectCodeLanguage("mixinfer/mixinfer_server_config.py"), {
    grammar: "python",
    label: "Python",
  });
  assert.deepEqual(detectCodeLanguage("crates/agentad/src/main.rs"), {
    grammar: "rust",
    label: "Rust",
  });
  assert.deepEqual(detectCodeLanguage("app/src/components/App.tsx"), {
    grammar: "typescript",
    label: "TSX",
  });
  assert.deepEqual(detectCodeLanguage("Dockerfile"), {
    grammar: "dockerfile",
    label: "Dockerfile",
  });
  assert.deepEqual(detectCodeLanguage("Makefile"), {
    grammar: "makefile",
    label: "Makefile",
  });
  assert.equal(detectCodeLanguage("notes/README.unknown"), undefined);
});

test("splitHastIntoLines preserves token classes across multi-line comments and keeps line count exact", () => {
  const lines = splitHastIntoLines([
    {
      type: "element",
      properties: { className: ["hljs-comment"] },
      children: [{ type: "text", value: "# first\n# second" }],
    },
    { type: "text", value: "\n" },
    {
      type: "element",
      properties: { className: ["hljs-keyword"] },
      children: [{ type: "text", value: "import" }],
    },
    { type: "text", value: " os\n" },
  ]);

  assert.deepEqual(lines, [
    [{ text: "# first", classes: ["hljs-comment"] }],
    [{ text: "# second", classes: ["hljs-comment"] }],
    [{ text: "import", classes: ["hljs-keyword"] }, { text: " os" }],
    [],
  ]);
});

test("composer fence language aliases use the first token and preserve an unknown identifier", () => {
  assert.equal(composerCodeLanguage(" TS title=demo"), "typescript");
  assert.equal(composerCodeLanguage(" yml"), "yaml");
  assert.equal(composerCodeLanguage("TXT"), "");
  assert.equal(composerCodeLanguage("CustomLang flags"), "CustomLang");
  assert.equal(composerCodeLanguage("constructor"), "constructor");
});

test("changing or clearing the fence language preserves the rest of its info string", () => {
  assert.equal(withCodeLanguage("  ts\ttitle=demo", "python"), "  python\ttitle=demo");
  assert.equal(withCodeLanguage("  ts\ttitle=demo", ""), "  text\ttitle=demo");
  assert.equal(withCodeLanguage("ts", ""), "");
  assert.equal(withCodeLanguage("", "rust"), "rust");
});
