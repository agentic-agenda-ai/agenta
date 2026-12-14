import assert from "node:assert/strict";
import { test } from "node:test";
import {
  docToMarkdown,
  markdownToDoc,
  serializeDocWithOffsets,
} from "../src/lib/composerMarkdown.ts";

test("markdownToDoc and docToMarkdown preserve empty strings, newlines, blank lines, and trailing spaces", () => {
  for (const sample of [
    "",
    "hello world",
    "Use $fixture-skill ",
    "line 1\nline 2",
    "para 1\n\npara 2",
    "/review main",
  ]) {
    const doc = markdownToDoc(sample);
    assert.equal(docToMarkdown(doc), sample);
  }
});

test("nested ordered lists reset sublist numbering to 1 and 2", () => {
  const input = [
    "1. first",
    "2. second",
    "3. third",
    "    1. sub one",
    "    2. sub two",
    "4. fourth",
  ].join("\n");

  const doc = markdownToDoc(input);
  const rootList = doc.content[0];
  assert.equal(rootList.type, "orderedList");
  if (rootList.type !== "orderedList") throw new Error("expected orderedList");
  assert.equal(rootList.content.length, 4);
  const thirdItem = rootList.content[2];
  assert.equal(thirdItem.content.length, 2);
  const nested = thirdItem.content[1];
  assert.equal(nested.type, "orderedList");
  assert.equal(docToMarkdown(doc), input);
});

test("mixed bullet/ordered lists, code blocks, and blockquotes round-trip cleanly", () => {
  const samples = [
    "- bullet one\n- bullet two\n    1. nested num\n    2. nested num two",
    "```ts\nconst x = 1;\nconsole.log(x);\n```",
    "> quoted line\n> second line",
  ];
  for (const sample of samples) {
    assert.equal(docToMarkdown(markdownToDoc(sample)), sample);
  }
});

test("inline marks support bold, star italic, code, strike without mangling snake_case", () => {
  const input = "Check **bold**, *italic*, `code_fn`, ~~old~~, and foo_bar_baz.";
  const doc = markdownToDoc(input);
  assert.equal(docToMarkdown(doc), input);
  const firstPara = doc.content[0];
  assert.equal(firstPara.type, "paragraph");
  if (firstPara.type !== "paragraph") throw new Error("expected paragraph");
  assert.equal(
    firstPara.content?.some((n) => n.type === "text" && n.text.includes("foo_bar_baz") && !n.marks?.length),
    true,
  );
});

test("round-trips fence characters, longer closers, and blank code lines", () => {
  for (const source of [
    "~~~~ python title=example\ncode\n~~~\n\n~~~~~",
    "````ts\n```\n````",
    "> ```js\n> code\n>\n> ```",
    "1. item\n    ~~~\n    code\n    \n    ~~~",
  ]) {
    const doc = markdownToDoc(source);
    assert.equal(docToMarkdown(doc), source);
  }

  const doc = markdownToDoc("```py\na\n```");
  doc.content[0].content[0].text = "a\n  ```\n````\n";
  const safe = "`````py\na\n  ```\n````\n\n`````";
  assert.equal(docToMarkdown(doc), safe);
  assert.equal(markdownToDoc(safe).content[0].content[0].text, "a\n  ```\n````\n");
});

test("round-trips adjacent list marker families, wide nesting and prose boundaries", () => {
  for (const source of [
    "- dash\n+ plus\n* star\n07) first\n08) second\n2. dot",
    "12345. item\n       - child\n12346. next\n\n\noutside",
    "> line\n\noutside",
  ]) {
    assert.equal(docToMarkdown(markdownToDoc(source)), source);
  }
  const legacy = markdownToDoc("12345. item\n    continuation\n    - nested");
  assert.equal(legacy.content[0].content[0].content[1].content[0].text, "continuation");
  assert.equal(legacy.content[0].content[0].content[2].type, "bulletList");
});

test("serializeDocWithOffsets maps ProseMirror cursor offsets accurately across lines", () => {
  const doc = markdownToDoc("1. first\n    1. sub $fix");
  const pmLike = {
    type: { name: "doc" },
    nodeSize: 0,
    childCount: doc.content.length,
    child: () => {
      throw new Error("unused");
    },
  };
  void pmLike;
  // Walk serialized markdown vs built Json via docToMarkdown helper check:
  assert.equal(docToMarkdown(doc), "1. first\n    1. sub $fix");

  // Fake minimal PmLikeNode for two paragraphs: "hello" (pm 1..6) and "$fix" (pm 8..12)
  const p1Text = { type: { name: "text" }, isText: true, text: "hello", nodeSize: 5, childCount: 0, child: () => p1Text };
  const p1 = { type: { name: "paragraph" }, nodeSize: 7, childCount: 1, child: () => p1Text };
  const p2Text = { type: { name: "text" }, isText: true, text: "$fix", nodeSize: 4, childCount: 0, child: () => p2Text };
  const p2 = { type: { name: "paragraph" }, nodeSize: 6, childCount: 1, child: () => p2Text };
  const pmDoc = {
    type: { name: "doc" },
    nodeSize: 13,
    childCount: 2,
    child: (i) => (i === 0 ? p1 : p2),
  };
  const { markdown, pmToMd, mdToPm } = serializeDocWithOffsets(pmDoc);
  assert.equal(markdown, "hello\n$fix");
  assert.equal(pmToMd(6), 5);
  assert.equal(pmToMd(12), 10);
  assert.equal(mdToPm(5), 6);
  assert.equal(mdToPm(10), 12);
});

test("opt-in heading parsing round-trips ATX headings and inline formatting without altering prompt defaults", () => {
  const sample = [
    "# 共享资源",
    "## SG 集群与 `byte_mlsys_common`",
    "- `https://example.org/byte_ecom_ai_platform/mixinfer_models`",
    "",
    "### **注意**事项",
    "> 引用说明",
  ].join("\n");

  // Default prompt mode keeps `#` lines as ordinary paragraphs.
  const promptDoc = markdownToDoc("# 共享资源");
  assert.equal(promptDoc.content[0].type, "paragraph");

  const memoryDoc = markdownToDoc(sample, true, true, true);
  assert.equal(memoryDoc.content[0].type, "heading");
  assert.equal(memoryDoc.content[1].type, "heading");
  assert.equal(docToMarkdown(memoryDoc), sample);
});
