import assert from "node:assert/strict";
import test from "node:test";
import { RuleType } from "markdown-to-jsx/react";
import {
  bareUrlEnd,
  delimitBareUrls,
  parseConversationMarkdown,
} from "../src/lib/conversation-markdown.ts";

const parserOptions = {
  disableParsingRawHTML: true,
  disableFrontmatter: true,
  forceBlock: true,
};

function parse(text, extra = {}) {
  return parseConversationMarkdown(text, { ...parserOptions, ...extra });
}

function collectNodes(nodes, predicate, found = []) {
  for (const node of nodes) {
    if (predicate(node)) found.push(node);
    if (node.type === RuleType.orderedList || node.type === RuleType.unorderedList) {
      for (const item of node.items) collectNodes(item, predicate, found);
    } else if (node.type === RuleType.table) {
      for (const row of [node.header, ...node.cells]) {
        for (const cell of row) collectNodes(cell, predicate, found);
      }
    } else if ("children" in node && Array.isArray(node.children)) {
      collectNodes(node.children, predicate, found);
    }
  }
  return found;
}

function plainText(nodes) {
  let text = "";
  for (const node of nodes) {
    if (node.type === RuleType.text || node.type === RuleType.codeInline || node.type === RuleType.codeBlock) {
      text += node.text;
    } else if (node.type === RuleType.orderedList || node.type === RuleType.unorderedList) {
      for (const item of node.items) text += plainText(item);
    } else if (node.type === RuleType.table) {
      for (const row of [node.header, ...node.cells]) {
        for (const cell of row) text += plainText(cell);
      }
    } else if ("children" in node && Array.isArray(node.children)) {
      text += plainText(node.children);
    }
  }
  return text;
}

test("session c541451a message splits bare URLs cleanly from CJK punctuation and inline code", () => {
  const text =
    "已创建新服务与 PSM `ecom.mixinfer.qwen4_35b_a3b_sft_1214`（服务详情：https://ml.tiktok-row.net/deployment/serviceList/service/detail/ecom.mixinfer.qwen4_35b_a3b_sft_1214），`Aliyun_VA` 镜像正在构建中（`job_id=189882333`，构建日志：https://cloud-i18n.bytedance.net/bytebuild/log/36858343）。";
  const ast = parse(text);
  const links = collectNodes(ast, (node) => node.type === RuleType.link);
  const codes = collectNodes(ast, (node) => node.type === RuleType.codeInline);

  assert.deepEqual(
    links.map((link) => ({ target: link.target, label: plainText(link.children) })),
    [
      {
        target: "https://ml.tiktok-row.net/deployment/serviceList/service/detail/ecom.mixinfer.qwen4_35b_a3b_sft_1214",
        label: "https://ml.tiktok-row.net/deployment/serviceList/service/detail/ecom.mixinfer.qwen4_35b_a3b_sft_1214",
      },
      {
        target: "https://cloud-i18n.bytedance.net/bytebuild/log/36858343",
        label: "https://cloud-i18n.bytedance.net/bytebuild/log/36858343",
      },
    ],
  );
  assert.deepEqual(
    codes.map((code) => code.text),
    ["ecom.mixinfer.qwen4_35b_a3b_sft_1214", "Aliyun_VA", "job_id=189882333"],
  );
  assert.equal(plainText(ast).includes("），Aliyun_VA 镜像"), true);
  assert.equal(plainText(ast).endsWith("）。"), true);
});

test("bare URLs followed by CJK punctuation do not swallow inline code, bold, links, or sibling URLs", () => {
  const inlineCodeAst = parse("参考 https://example.com/a），`my file.ts` 完成。");
  assert.deepEqual(
    collectNodes(inlineCodeAst, (n) => n.type === RuleType.link).map((n) => n.target),
    ["https://example.com/a"],
  );
  assert.deepEqual(
    collectNodes(inlineCodeAst, (n) => n.type === RuleType.codeInline).map((n) => n.text),
    ["my file.ts"],
  );

  const boldAst = parse("参考 https://example.com/a），**粗体 内容** 完成。");
  assert.deepEqual(
    collectNodes(boldAst, (n) => n.type === RuleType.link).map((n) => n.target),
    ["https://example.com/a"],
  );
  assert.deepEqual(
    collectNodes(boldAst, (n) => n.type === RuleType.textFormatted && n.tag === "strong").map((n) => plainText(n.children)),
    ["粗体 内容"],
  );

  const linkAst = parse("参考 https://example.com/a），[a b](https://b.com) 完成。");
  assert.deepEqual(
    collectNodes(linkAst, (n) => n.type === RuleType.link).map((n) => [n.target, plainText(n.children)]),
    [
      ["https://example.com/a", "https://example.com/a"],
      ["https://b.com", "a b"],
    ],
  );

  const wrappedBold = parse("**https://example.com/a**，其他");
  assert.deepEqual(
    collectNodes(wrappedBold, (n) => n.type === RuleType.link).map((n) => n.target),
    ["https://example.com/a"],
  );
  assert.deepEqual(
    collectNodes(wrappedBold, (n) => n.type === RuleType.textFormatted && n.tag === "strong").map((n) => plainText(n.children)),
    ["https://example.com/a"],
  );

  const consecutive = parse("（https://example.com/a(b)）和（https://example.com/c）");
  assert.deepEqual(
    collectNodes(consecutive, (n) => n.type === RuleType.link).map((n) => n.target),
    ["https://example.com/a(b)", "https://example.com/c"],
  );

  const bracketed = parse("[见 https://example.com/a）]");
  assert.deepEqual(
    collectNodes(bracketed, (n) => n.type === RuleType.link).map((n) => n.target),
    ["https://example.com/a"],
  );
  assert.equal(plainText(bracketed), "[见 https://example.com/a）]");
});

test("bare URL boundary stops at glued backticks, quotes, Unicode spaces, CJK punctuation, and trailing entities", () => {
  const glued = parse("https://example.com/a`code`");
  assert.deepEqual(
    collectNodes(glued, (n) => n.type === RuleType.link).map((n) => n.target),
    ["https://example.com/a"],
  );
  assert.deepEqual(
    collectNodes(glued, (n) => n.type === RuleType.codeInline).map((n) => n.text),
    ["code"],
  );

  for (const [sample, expected] of [
    ['"https://example.com/a"', "https://example.com/a"],
    ["'https://example.com/a'", "https://example.com/a"],
    ["“https://example.com/a”", "https://example.com/a"],
    ["‘https://example.com/a’", "https://example.com/a"],
    ["https://example.com/a\u00a0下一句", "https://example.com/a"],
    ["https://example.com/a\u3000下一句", "https://example.com/a"],
    ["https://example.com/a「标签」《书名》【方】、：；！？—…", "https://example.com/a"],
    ["https://example.com/a&amp;）", "https://example.com/a"],
  ]) {
    const ast = parse(sample);
    const links = collectNodes(ast, (n) => n.type === RuleType.link);
    assert.deepEqual(
      links.map((l) => l.target),
      [expected],
      sample,
    );
  }
});

test("valid URLs with underscores, asterisks, parens, apostrophes, and Unicode IRIs are preserved", () => {
  for (const [sample, expected] of [
    ["https://github.com/org/repo/blob/main/pkg/__init__.py", "https://github.com/org/repo/blob/main/pkg/__init__.py"],
    ["https://example.com/a/_foo_/b）", "https://example.com/a/_foo_/b"],
    ["https://example.com/a/*foo*/b）", "https://example.com/a/*foo*/b"],
    ["https://example.com/a(b)/[c]）", "https://example.com/a(b)/[c]"],
    ["https://example.com/a(b))）", "https://example.com/a(b)"],
    ["https://en.wikipedia.org/wiki/Don't_Look_Up", "https://en.wikipedia.org/wiki/Don't_Look_Up"],
    ["https://example.com/中文路径/测试）。", "https://example.com/中文路径/测试"],
    ["https://zh.wikipedia.org/wiki/史蒂夫·乔布斯）", "https://zh.wikipedia.org/wiki/史蒂夫·乔布斯"],
    ["https://example.com/?a=1&b=2）", "https://example.com/?a=1&b=2"],
  ]) {
    const ast = parse(sample);
    const links = collectNodes(ast, (n) => n.type === RuleType.link);
    assert.deepEqual(
      links.map((l) => l.target),
      [expected],
      sample,
    );
    assert.equal(collectNodes(ast, (n) => n.type === RuleType.textFormatted).length, 0, sample);
  }
});

test("www. bare URLs and invalid bare schemes behave cleanly", () => {
  const wwwClean = parse("见 www.example.com/a/_foo_/b），`my_var`");
  assert.deepEqual(
    collectNodes(wwwClean, (n) => n.type === RuleType.link).map((l) => [l.target, plainText(l.children)]),
    [["http://www.example.com/a/_foo_/b", "www.example.com/a/_foo_/b"]],
  );
  assert.deepEqual(
    collectNodes(wwwClean, (n) => n.type === RuleType.codeInline).map((c) => c.text),
    ["my_var"],
  );

  const bangWww = parse("!www.example.com）");
  assert.equal(collectNodes(bangWww, (n) => n.type === RuleType.image).length, 0);
  assert.deepEqual(
    collectNodes(bangWww, (n) => n.type === RuleType.link).map((l) => l.target),
    ["http://www.example.com"],
  );

  for (const invalid of [
    "https://），`foo`",
    "www.foo.），`foo`",
    "https://a_b.com）",
  ]) {
    const ast = parse(invalid);
    assert.equal(collectNodes(ast, (n) => n.type === RuleType.link).length, 0, invalid);
    assert.equal(bareUrlEnd(invalid), 0, invalid);
  }
  assert.deepEqual(
    collectNodes(parse("https://），`foo`"), (n) => n.type === RuleType.codeInline).map((c) => c.text),
    ["foo"],
  );
});

test("delimitBareUrls leaves code blocks, inline code, explicit links, angle autolinks, and ref defs intact", () => {
  const fenced = [
    "```md",
    "https://example.com/a），`foo`",
    "```",
    "",
    "- ~~~txt",
    "  https://example.com/b），`bar`",
    "  ~~~",
    "",
    "> ```",
    "> https://example.com/c），`baz`",
    "> ```",
  ].join("\n");
  assert.equal(delimitBareUrls(fenced), fenced);

  const indentedCode = [
    "    https://example.com/indented），`foo`",
    "",
    "- item",
    "",
    "      https://example.com/list-indented），`bar`",
  ].join("\n");
  assert.equal(delimitBareUrls(indentedCode), indentedCode);

  const listParagraph = [
    "- item",
    "",
    "    https://example.com/list-para），`bar`",
  ].join("\n");
  assert.equal(
    delimitBareUrls(listParagraph),
    ["- item", "", "    <https://example.com/list-para>），`bar`"].join("\n"),
  );

  const inlineCode = [
    "`https://example.com/a），foo`",
    "``https://example.com/b），`bar` ``",
    "`https://example.com/c），\nnext line`",
  ].join("\n\n");
  assert.equal(delimitBareUrls(inlineCode), inlineCode);

  const explicitAndAngle = [
    "[https://example.com/a），`foo`](https://example.com/b)",
    "![https://example.com/img），`foo`](https://example.com/img.png)",
    "<https://example.com/a）>",
    "[doc]: https://example.com/a）",
    "[doc2]:\n  https://example.com/b）",
  ].join("\n");
  const refs = {
    doc: { target: "https://example.com/a）", title: undefined },
    doc2: { target: "https://example.com/b）", title: undefined },
  };
  assert.equal(delimitBareUrls(explicitAndAngle, refs), explicitAndAngle);

  const refUsage = "看 [doc] 和 [label][doc] 以及 [doc2][]，但 [见 https://example.com/c）] 要修。";
  assert.equal(
    delimitBareUrls(refUsage, refs),
    "看 [doc] 和 [label][doc] 以及 [doc2][]，但 [见 <https://example.com/c>）] 要修。",
  );

  const escapedPrefix = "\\https://example.com/a），`foo`";
  const escapedAst = parse(escapedPrefix);
  assert.deepEqual(
    collectNodes(escapedAst, (n) => n.type === RuleType.link).map((l) => l.target),
    ["https://example.com/a"],
  );
  assert.equal(plainText(escapedAst), "\\https://example.com/a），foo");
  assert.deepEqual(
    collectNodes(escapedAst, (n) => n.type === RuleType.codeInline).map((c) => c.text),
    ["foo"],
  );
});

test("GFM tables split bare URLs across cells and around CJK punctuation", () => {
  const md = [
    "| 列1 | 列2 | 列3 |",
    "| --- | --- | --- |",
    "| https://a.com/x），`foo` | https://b.com/y|https://c.com/z） |",
  ].join("\n");
  const ast = parse(md);
  const links = collectNodes(ast, (n) => n.type === RuleType.link);
  assert.deepEqual(
    links.map((l) => l.target),
    ["https://a.com/x", "https://b.com/y", "https://c.com/z"],
  );
  assert.deepEqual(
    collectNodes(ast, (n) => n.type === RuleType.codeInline).map((c) => c.text),
    ["foo"],
  );
});

test("streaming mode preserves unclosed inline code suppression without swallowing CJK punctuation into links", () => {
  const trailingUnclosed = parse("参考 https://example.com/a），`Aliyun_VA", { optimizeForStreaming: true });
  assert.deepEqual(
    collectNodes(trailingUnclosed, (n) => n.type === RuleType.link).map((l) => l.target),
    ["https://example.com/a"],
  );
  assert.equal(plainText(trailingUnclosed), "参考 https://example.com/a），");

  const unclosedBeforeUrl = parse("查看 `https://example.com/a），foo", { optimizeForStreaming: true });
  assert.equal(collectNodes(unclosedBeforeUrl, (n) => n.type === RuleType.link).length, 0);
  assert.equal(plainText(unclosedBeforeUrl), "查看 ");
});
