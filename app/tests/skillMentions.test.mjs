import assert from "node:assert/strict";
import { test } from "node:test";
import { inlineComposerTrigger, insertSkill, skillMentionRanges } from "../src/lib/skillMentions.ts";

const name = "maas-mixinfer-diagnosis";
const names = new Set([name, "one", "two"]);

test("choosing a skill ends autocomplete even when the sentence continues in Chinese", () => {
  const prefix = "再查一下日志，优化 $maa";
  assert.equal(inlineComposerTrigger(prefix)[2], "maa");
  const inserted = insertSkill(prefix, prefix.length - 4, prefix.length, name);
  assert.equal(inserted.text, "再查一下日志，优化 $" + name + " ");
  for (const tail of ["", "这个技能里面", "euttp 区域", "\n再试试"]) {
    assert.equal(inlineComposerTrigger(inserted.text + tail), null);
  }
  assert.equal(inlineComposerTrigger(inserted.text + "与$tw")[2], "tw");
  assert.equal(inlineComposerTrigger("还有 $one，继续"), null);
  assert.equal(inlineComposerTrigger("金额 $24"), null);
  assert.equal(inlineComposerTrigger("mail$one"), null);
  assert.equal(inlineComposerTrigger("查看 @src/a b")[2], "src/a b");
});

test("only real skills render, with original UTF-16 offsets and no code examples", () => {
  const text = "🎯 用$one，和 $" + name + "这个技能，`$two` $unknown $one-more $one/x $20 \\$two\n"
    + "```bash\n$one\n```\n$two!";
  const found = skillMentionRanges(text, names);
  assert.deepEqual(found.map(({ name }) => name), ["one", name, "two"]);
  assert.deepEqual(found.map(({ from, to }) => text.slice(from, to)), ["$one", "$" + name, "$two"]);
  assert.deepEqual(skillMentionRanges(text, new Set()), []);
});

test("skill selection replaces the active token at the caret and preserves the rest of the prompt", () => {
  assert.deepEqual(insertSkill("A $old now", 2, 4, "one"), { text: "A $one now", cursor: 7 });
  assert.deepEqual(insertSkill("A now", 2, 2, "two"), { text: "A $two now", cursor: 7 });
});
