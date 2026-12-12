import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const vite = await createServer({
  root: fileURLToPath(new URL("../", import.meta.url)),
  appType: "custom",
  configFile: false,
  optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true, ws: false, watch: null },
});
const {
  continueMarkdownLine,
  indentMarkdownSelection,
  wrapMarkdownCodeBlock,
  wrapMarkdownSelection,
} = await vite.ssrLoadModule("/src/lib/markdown-editing.ts").finally(() => vite.close());

test("wrapMarkdownSelection wraps, unwraps, and inserts placeholders cleanly", () => {
  const bold = wrapMarkdownSelection({ text: "hello world", start: 6, end: 11 }, "**");
  assert.equal(bold.insert, "**world**");
  assert.equal(bold.from, 6);
  assert.equal(bold.to, 11);
  assert.equal(bold.start, 8);
  assert.equal(bold.end, 13);

  const unwrappedOuter = wrapMarkdownSelection({ text: "hello **world**", start: 8, end: 13 }, "**");
  assert.equal(unwrappedOuter.insert, "world");
  assert.equal(unwrappedOuter.from, 6);
  assert.equal(unwrappedOuter.to, 15);
  assert.equal(unwrappedOuter.start, 6);
  assert.equal(unwrappedOuter.end, 11);

  const unwrappedInner = wrapMarkdownSelection({ text: "hello *world*", start: 6, end: 13 }, "*");
  assert.equal(unwrappedInner.insert, "world");
  assert.equal(unwrappedInner.start, 6);
  assert.equal(unwrappedInner.end, 11);

  const empty = wrapMarkdownSelection({ text: "a ", start: 2, end: 2 }, "`", "`", "code");
  assert.equal(empty.insert, "`code`");
  assert.equal(empty.start, 3);
  assert.equal(empty.end, 7);
});

test("wrapMarkdownCodeBlock adds clean newlines around fenced blocks", () => {
  const inline = wrapMarkdownCodeBlock({ text: "run ls here", start: 4, end: 6 });
  assert.equal(inline.insert, "\n```\nls\n```\n");
  assert.equal(inline.start, 9);
  assert.equal(inline.end, 11);

  const standalone = wrapMarkdownCodeBlock({ text: "ls", start: 0, end: 2 });
  assert.equal(standalone.insert, "```\nls\n```");
  assert.equal(standalone.start, 4);
  assert.equal(standalone.end, 6);
});

test("continueMarkdownLine continues numbered lists, bullets, tasks, and exits empty items", () => {
  const bullet = continueMarkdownLine({ text: "- item", start: 6, end: 6 });
  assert.equal(bullet?.insert, "\n- ");

  const numbered = continueMarkdownLine({ text: "1. first", start: 8, end: 8 });
  assert.equal(numbered?.insert, "\n2. ");

  const task = continueMarkdownLine({ text: "- [x] done", start: 10, end: 10 });
  assert.equal(task?.insert, "\n- [ ] ");

  const emptyItem = continueMarkdownLine({ text: "  - ", start: 4, end: 4 });
  assert.equal(emptyItem?.insert, "  ");
  assert.equal(emptyItem?.from, 0);
  assert.equal(emptyItem?.to, 4);
});

test("indentMarkdownSelection indents lists and selections and returns undefined for plain prose Tab", () => {
  const prose = indentMarkdownSelection({ text: "hello", start: 5, end: 5 }, false);
  assert.equal(prose, undefined);

  const proseShiftTab = indentMarkdownSelection({ text: "hello", start: 5, end: 5 }, true);
  assert.equal(proseShiftTab, undefined);

  const list = indentMarkdownSelection({ text: "- item", start: 6, end: 6 }, false);
  assert.equal(list?.insert, "    - item");

  const deindent = indentMarkdownSelection({ text: "    - item", start: 10, end: 10 }, true);
  assert.equal(deindent?.insert, "- item");

  const sublistRenumber = indentMarkdownSelection(
    { text: "1. a\n2. b\n3. c\n4. ", start: 18, end: 18 },
    false,
  );
  assert.equal(sublistRenumber?.insert, "    1. ");

  const liftRenumber = indentMarkdownSelection(
    { text: "1. a\n    1. b\n    2. ", start: 21, end: 21 },
    true,
  );
  assert.equal(liftRenumber?.insert, "2. ");
});
