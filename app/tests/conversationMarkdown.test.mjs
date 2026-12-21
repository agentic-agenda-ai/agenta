import assert from "node:assert/strict";
import test from "node:test";
import { parseConversationMarkdown } from "../src/lib/conversation-markdown.ts";

function parse(text, options) {
  return parseConversationMarkdown(text, options);
}

function walk(node, predicate, found = []) {
  if (!node || typeof node !== "object") return found;
  if (predicate(node)) found.push(node);
  if (Array.isArray(node.children)) {
    for (const child of node.children) walk(child, predicate, found);
  }
  return found;
}

function findAll(root, type) {
  return walk(root, (node) => node.type === type);
}

function plainText(node) {
  if (!node) return "";
  if (
    node.type === "text"
    || node.type === "inlineCode"
    || node.type === "code"
    || node.type === "inlineMath"
    || node.type === "math"
    || node.type === "html"
  ) {
    return node.value ?? "";
  }
  if (node.type === "image" || node.type === "imageReference") return node.alt ?? "";
  if (node.type === "break") return "\n";
  if (Array.isArray(node.children)) return node.children.map(plainText).join("");
  return "";
}

function links(root) {
  return findAll(root, "link").map((node) => ({ url: node.url, label: plainText(node) }));
}

function linkUrls(root) {
  return findAll(root, "link").map((node) => node.url);
}

function inlineCodes(root) {
  return findAll(root, "inlineCode").map((node) => node.value);
}

function firstParagraph(root) {
  const node = root.children.find((child) => child.type === "paragraph");
  assert.ok(node, "expected a paragraph");
  return node;
}

function sliceOf(source, node) {
  assert.ok(node.position, "expected node position");
  return source.slice(node.position.start.offset, node.position.end.offset);
}

test("session c541451a message splits bare URLs cleanly from CJK punctuation and inline code", () => {
  const text =
    "已创建新服务与 PSM `ecom.mixinfer.qwen4_35b_a3b_sft_1214`（服务详情：https://ml.tiktok-row.net/deployment/serviceList/service/detail/ecom.mixinfer.qwen4_35b_a3b_sft_1214），`Aliyun_VA` 镜像正在构建中（`job_id=189882333`，构建日志：https://cloud-i18n.bytedance.net/bytebuild/log/36858343）。";
  const ast = parse(text);
  assert.equal(ast.type, "root");

  assert.deepEqual(links(ast), [
    {
      url: "https://ml.tiktok-row.net/deployment/serviceList/service/detail/ecom.mixinfer.qwen4_35b_a3b_sft_1214",
      label: "https://ml.tiktok-row.net/deployment/serviceList/service/detail/ecom.mixinfer.qwen4_35b_a3b_sft_1214",
    },
    {
      url: "https://cloud-i18n.bytedance.net/bytebuild/log/36858343",
      label: "https://cloud-i18n.bytedance.net/bytebuild/log/36858343",
    },
  ]);
  assert.deepEqual(inlineCodes(ast), [
    "ecom.mixinfer.qwen4_35b_a3b_sft_1214",
    "Aliyun_VA",
    "job_id=189882333",
  ]);

  const paragraph = firstParagraph(ast);
  assert.equal(plainText(paragraph).includes("），Aliyun_VA 镜像"), true);
  assert.equal(plainText(paragraph).endsWith("）。"), true);
  assert.deepEqual(
    paragraph.children.map((node) => node.type),
    ["text", "inlineCode", "text", "link", "text", "inlineCode", "text", "inlineCode", "text", "link", "text"],
  );
  for (const link of findAll(ast, "link")) assert.equal(sliceOf(text, link), link.url);
});

test("bare URLs followed by CJK punctuation do not swallow inline code, bold, links, or sibling URLs", () => {
  const inlineCodeAst = parse("参考 https://example.com/a），`my file.ts` 完成。");
  assert.deepEqual(linkUrls(inlineCodeAst), ["https://example.com/a"]);
  assert.deepEqual(inlineCodes(inlineCodeAst), ["my file.ts"]);
  assert.equal(plainText(inlineCodeAst), "参考 https://example.com/a），my file.ts 完成。");

  const boldAst = parse("参考 https://example.com/a），**粗体 内容** 完成。");
  assert.deepEqual(linkUrls(boldAst), ["https://example.com/a"]);
  assert.deepEqual(findAll(boldAst, "strong").map((node) => plainText(node)), ["粗体 内容"]);
  assert.equal(plainText(boldAst), "参考 https://example.com/a），粗体 内容 完成。");

  const linkAst = parse("参考 https://example.com/a），[a b](https://b.com) 完成。");
  assert.deepEqual(links(linkAst), [
    { url: "https://example.com/a", label: "https://example.com/a" },
    { url: "https://b.com", label: "a b" },
  ]);
  assert.equal(plainText(linkAst), "参考 https://example.com/a），a b 完成。");

  const wrappedBold = parse("**https://example.com/a**，其他");
  assert.deepEqual(linkUrls(wrappedBold), ["https://example.com/a"]);
  const strong = findAll(wrappedBold, "strong");
  assert.deepEqual(strong.map((node) => plainText(node)), ["https://example.com/a"]);
  assert.equal(strong[0].children[0].type, "link");

  const consecutive = parse("（https://example.com/a(b)）和（https://example.com/c）");
  assert.deepEqual(linkUrls(consecutive), ["https://example.com/a(b)", "https://example.com/c"]);

  const bracketed = parse("[见 https://example.com/a）]");
  assert.deepEqual(linkUrls(bracketed), ["https://example.com/a"]);
  assert.equal(plainText(bracketed), "[见 https://example.com/a）]");
  assert.deepEqual(
    firstParagraph(bracketed).children.map((node) => [node.type, plainText(node)]),
    [
      ["text", "[见 "],
      ["link", "https://example.com/a"],
      ["text", "）]"],
    ],
  );

  const explicit = parse("[https://example.com/a），`foo`](https://example.com/b)");
  assert.deepEqual(links(explicit), [
    { url: "https://example.com/b", label: "https://example.com/a），foo" },
  ]);
  assert.deepEqual(inlineCodes(explicit), ["foo"]);
  assert.equal(findAll(explicit, "link").length, 1);

  const explicitPlainUrl = parse("[https://example.com/a](https://example.com/b)");
  assert.deepEqual(links(explicitPlainUrl), [
    { url: "https://example.com/b", label: "https://example.com/a" },
  ]);
  assert.equal(findAll(explicitPlainUrl, "link").length, 1);
});

test("bare URL boundary stops at glued backticks, quotes, Unicode spaces, CJK punctuation, and trailing entities", () => {
  const glued = parse("https://example.com/a`code`");
  assert.deepEqual(linkUrls(glued), ["https://example.com/a"]);
  assert.deepEqual(inlineCodes(glued), ["code"]);
  assert.deepEqual(firstParagraph(glued).children.map((node) => node.type), ["link", "inlineCode"]);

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
    assert.deepEqual(linkUrls(ast), [expected], sample);
    assert.equal(findAll(ast, "emphasis").length + findAll(ast, "strong").length, 0, sample);
    assert.equal(plainText(ast).includes(expected), true, sample);
  }

  const quoted = parse('"https://example.com/a"');
  assert.deepEqual(
    firstParagraph(quoted).children.map((node) => [node.type, plainText(node)]),
    [
      ["text", '"'],
      ["link", "https://example.com/a"],
      ["text", '"'],
    ],
  );

  const entity = parse("https://example.com/a&amp;）");
  assert.deepEqual(
    firstParagraph(entity).children.map((node) => [node.type, plainText(node)]),
    [
      ["link", "https://example.com/a"],
      ["text", "&）"],
    ],
  );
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
    assert.deepEqual(links(ast), [{ url: expected, label: expected }], sample);
    assert.equal(findAll(ast, "emphasis").length, 0, sample);
    assert.equal(findAll(ast, "strong").length, 0, sample);
  }
});

test("www. bare URLs and invalid bare schemes behave cleanly", () => {
  const wwwClean = parse("见 www.example.com/a/_foo_/b），`my_var`");
  assert.deepEqual(links(wwwClean), [
    { url: "http://www.example.com/a/_foo_/b", label: "www.example.com/a/_foo_/b" },
  ]);
  assert.deepEqual(inlineCodes(wwwClean), ["my_var"]);
  assert.equal(findAll(wwwClean, "emphasis").length, 0);

  const bangWww = parse("!www.example.com）");
  assert.equal(findAll(bangWww, "image").length, 0);
  assert.deepEqual(links(bangWww), [{ url: "http://www.example.com", label: "www.example.com" }]);
  assert.deepEqual(
    firstParagraph(bangWww).children.map((node) => [node.type, plainText(node)]),
    [
      ["text", "!"],
      ["link", "www.example.com"],
      ["text", "）"],
    ],
  );

  const invalidScheme = parse("https://），`foo`");
  assert.equal(findAll(invalidScheme, "link").length, 0);
  assert.deepEqual(inlineCodes(invalidScheme), ["foo"]);
  assert.deepEqual(
    firstParagraph(invalidScheme).children.map((node) => [node.type, plainText(node)]),
    [
      ["text", "https://），"],
      ["inlineCode", "foo"],
    ],
  );

  const invalidWww = parse("www.foo.），`foo`");
  assert.equal(findAll(invalidWww, "link").length, 0);
  assert.deepEqual(inlineCodes(invalidWww), ["foo"]);
  assert.deepEqual(
    firstParagraph(invalidWww).children.map((node) => [node.type, plainText(node)]),
    [
      ["text", "www.foo.），"],
      ["inlineCode", "foo"],
    ],
  );

  const invalidAuthority = parse("https://a_b.com）");
  assert.equal(findAll(invalidAuthority, "link").length, 0);
  assert.equal(plainText(invalidAuthority), "https://a_b.com）");

  const guarded = parse("xhttps://example.com 和 awww.example.com 和 https://user:pass@example.com");
  assert.deepEqual(links(guarded), [
    { url: "https://user:pass@example.com", label: "https://user:pass@example.com" },
  ]);
  assert.equal(plainText(guarded).includes("xhttps://example.com"), true);
  assert.equal(plainText(guarded).includes("awww.example.com"), true);
});

test("bare URLs stay literal in code blocks, inline code, explicit links, angle autolinks, and ref defs", () => {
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
  const fencedAst = parse(fenced);
  assert.deepEqual(findAll(fencedAst, "code").map((node) => node.value), [
    "https://example.com/a），`foo`",
    "https://example.com/b），`bar`",
    "https://example.com/c），`baz`",
  ]);
  assert.equal(findAll(fencedAst, "link").length, 0);
  assert.equal(findAll(fencedAst, "inlineCode").length, 0);
  assert.equal(findAll(fencedAst, "blockquote")[0].children[0].type, "code");

  const indented = [
    "    https://example.com/indented），`foo`",
    "",
    "- item",
    "",
    "      https://example.com/list-indented），`bar`",
  ].join("\n");
  const indentedAst = parse(indented);
  assert.deepEqual(findAll(indentedAst, "code").map((node) => node.value), [
    "https://example.com/indented），`foo`",
    "https://example.com/list-indented），`bar`",
  ]);
  assert.equal(findAll(indentedAst, "link").length, 0);

  const listParagraph = ["- item", "", "    https://example.com/list-para），`bar`"].join("\n");
  const listAst = parse(listParagraph);
  assert.deepEqual(linkUrls(listAst), ["https://example.com/list-para"]);
  assert.deepEqual(inlineCodes(listAst), ["bar"]);
  assert.deepEqual(findAll(listAst, "paragraph").map((node) => plainText(node)), [
    "item",
    "https://example.com/list-para），bar",
  ]);

  const inlineCode = [
    "`https://example.com/a），foo`",
    "``https://example.com/b），`bar` ``",
    "`https://example.com/c），\nnext line`",
  ].join("\n\n");
  const inlineAst = parse(inlineCode);
  assert.deepEqual(inlineCodes(inlineAst), [
    "https://example.com/a），foo",
    "https://example.com/b），`bar` ",
    "https://example.com/c），\nnext line",
  ]);
  assert.equal(findAll(inlineAst, "link").length, 0);

  const explicitAndAngle = [
    "[https://example.com/a），`foo`](https://example.com/b)",
    "![https://example.com/img），`foo`](https://example.com/img.png)",
    "<https://example.com/a）>",
    "",
    "[doc]: https://example.com/a）",
    "[doc2]:",
    "  https://example.com/b）",
  ].join("\n");
  const explicitAst = parse(explicitAndAngle);
  assert.deepEqual(links(explicitAst), [
    { url: "https://example.com/b", label: "https://example.com/a），foo" },
    { url: "https://example.com/a）", label: "https://example.com/a）" },
  ]);
  assert.deepEqual(inlineCodes(explicitAst), ["foo"]);
  assert.deepEqual(findAll(explicitAst, "image").map((node) => ({ url: node.url, alt: node.alt })), [
    { url: "https://example.com/img.png", alt: "https://example.com/img），foo" },
  ]);
  assert.deepEqual(findAll(explicitAst, "definition").map((node) => [node.identifier, node.url]), [
    ["doc", "https://example.com/a）"],
    ["doc2", "https://example.com/b）"],
  ]);

  const refUsage = [
    "看 [doc] 和 [label][doc] 以及 [doc2][]，但 [见 https://example.com/c）] 要修。",
    "",
    "[doc]: https://example.com/a）",
    "[doc2]:",
    "  https://example.com/b）",
  ].join("\n");
  const refAst = parse(refUsage);
  const references = findAll(refAst, "linkReference");
  assert.deepEqual(
    references.map((node) => [node.identifier, node.referenceType, plainText(node)]),
    [
      ["doc", "shortcut", "doc"],
      ["doc", "full", "label"],
      ["doc2", "collapsed", "doc2"],
    ],
  );
  for (const reference of references) assert.equal(findAll(reference, "link").length, 0);
  assert.deepEqual(linkUrls(refAst), ["https://example.com/c"]);
  assert.equal(
    plainText(firstParagraph(refAst)),
    "看 doc 和 label 以及 doc2，但 [见 https://example.com/c）] 要修。",
  );

  const escaped = parse("\\https://example.com/a），`foo`");
  assert.deepEqual(linkUrls(escaped), ["https://example.com/a"]);
  assert.deepEqual(
    firstParagraph(escaped).children.map((node) => [node.type, plainText(node)]),
    [
      ["text", "\\"],
      ["link", "https://example.com/a"],
      ["text", "），"],
      ["inlineCode", "foo"],
    ],
  );
  assert.equal(plainText(escaped), "\\https://example.com/a），foo");
});

test("GFM tables split bare URLs across cells and around CJK punctuation", () => {
  const md = [
    "| 列1 | 列2 | 列3 |",
    "| --- | --- | --- |",
    "| https://a.com/x），`foo` | https://b.com/y|https://c.com/z） |",
  ].join("\n");
  const ast = parse(md);
  const tables = findAll(ast, "table");
  assert.equal(tables.length, 1);
  const rows = tables[0].children;
  assert.deepEqual(rows.map((row) => row.children.length), [3, 3]);
  assert.deepEqual(linkUrls(ast), ["https://a.com/x", "https://b.com/y", "https://c.com/z"]);
  assert.deepEqual(inlineCodes(ast), ["foo"]);

  const dataCells = rows[1].children;
  assert.deepEqual(dataCells[0].children.map((node) => [node.type, plainText(node)]), [
    ["link", "https://a.com/x"],
    ["text", "），"],
    ["inlineCode", "foo"],
  ]);
  assert.deepEqual(dataCells[1].children.map((node) => [node.type, plainText(node)]), [
    ["link", "https://b.com/y"],
  ]);
  assert.deepEqual(dataCells[2].children.map((node) => [node.type, plainText(node)]), [
    ["link", "https://c.com/z"],
    ["text", "）"],
  ]);
  for (const link of findAll(ast, "link")) assert.equal(sliceOf(md, link), link.url);
});

test("streaming mode suppresses unclosed inline code without swallowing CJK punctuation into links", () => {
  const trailingUnclosed = parse("参考 https://example.com/a），`Aliyun_VA", { optimizeForStreaming: true });
  assert.deepEqual(linkUrls(trailingUnclosed), ["https://example.com/a"]);
  assert.equal(plainText(trailingUnclosed), "参考 https://example.com/a），");
  const trailingParagraph = firstParagraph(trailingUnclosed);
  assert.deepEqual(trailingParagraph.children.map((node) => node.type), ["text", "link", "text"]);
  assert.equal(trailingParagraph.children[2].value, "），");

  const unclosedBeforeUrl = parse("查看 `https://example.com/a），foo", { optimizeForStreaming: true });
  assert.equal(findAll(unclosedBeforeUrl, "link").length, 0);
  assert.equal(plainText(unclosedBeforeUrl), "查看 ");
  assert.deepEqual(
    firstParagraph(unclosedBeforeUrl).children.map((node) => [node.type, plainText(node)]),
    [["text", "查看 "]],
  );

  const afterClosedCode = parse("code `ok` then `open", { optimizeForStreaming: true });
  assert.deepEqual(inlineCodes(afterClosedCode), ["ok"]);
  assert.equal(plainText(afterClosedCode), "code ok then ");
  assert.equal(findAll(afterClosedCode, "link").length, 0);

  const earlierBlock = parse("para one `open\n\npara two https://c.com", { optimizeForStreaming: true });
  assert.deepEqual(linkUrls(earlierBlock), ["https://c.com"]);
  assert.deepEqual(earlierBlock.children.map((node) => plainText(node)), [
    "para one `open",
    "para two https://c.com",
  ]);

  const quoted = parse("> quote `open", { optimizeForStreaming: true });
  assert.equal(plainText(quoted), "quote ");

  const table = parse("| a | b |\n| --- | --- |\n| x | `open", { optimizeForStreaming: true });
  const tableRows = findAll(table, "table")[0].children;
  assert.deepEqual(tableRows.map((row) => row.children.length), [2, 2]);
  assert.equal(plainText(tableRows[1].children[0]), "x");
  assert.equal(plainText(tableRows[1].children[1]), "");
});

test("footnotes and blockquotes parse GFM structures with bounded bare URLs", () => {
  const footnoteMd = [
    "见脚注[^u]。",
    "",
    "[^u]: 详情：https://example.com/note），`note_code`",
  ].join("\n");
  const footnoteAst = parse(footnoteMd);
  assert.deepEqual(findAll(footnoteAst, "footnoteReference").map((node) => node.identifier), ["u"]);
  const definition = findAll(footnoteAst, "footnoteDefinition")[0];
  assert.equal(definition.identifier, "u");
  assert.deepEqual(linkUrls(definition), ["https://example.com/note"]);
  assert.deepEqual(inlineCodes(definition), ["note_code"]);
  assert.deepEqual(
    findAll(definition, "paragraph")[0].children.map((node) => [node.type, plainText(node)]),
    [
      ["text", "详情："],
      ["link", "https://example.com/note"],
      ["text", "），"],
      ["inlineCode", "note_code"],
    ],
  );
  assert.equal(sliceOf(footnoteMd, findAll(definition, "link")[0]), "https://example.com/note");

  const quoteMd = [
    "> 引用 https://example.com/a），`q`",
    ">",
    "> ```",
    "> https://example.com/c），`baz`",
    "> ```",
  ].join("\n");
  const quoteAst = parse(quoteMd);
  const quote = findAll(quoteAst, "blockquote")[0];
  assert.deepEqual(quote.children.map((node) => node.type), ["paragraph", "code"]);
  assert.deepEqual(linkUrls(quote), ["https://example.com/a"]);
  assert.deepEqual(inlineCodes(quote), ["q"]);
  assert.equal(quote.children[1].value, "https://example.com/c），`baz`");
  assert.equal(findAll(quote.children[1], "link").length, 0);
});

test("remark-math, raw HTML, and source positions are preserved for the rehype stage", () => {
  const mathMd = [
    "行内公式 $a+b$ 和块级：",
    "",
    "$$",
    "https://example.com/math",
    "$$",
  ].join("\n");
  const mathAst = parse(mathMd);
  assert.deepEqual(findAll(mathAst, "inlineMath").map((node) => node.value), ["a+b"]);
  assert.deepEqual(findAll(mathAst, "math").map((node) => node.value), ["https://example.com/math"]);
  assert.equal(findAll(mathAst, "link").length, 0);

  const htmlMd = [
    "<details><summary>展开</summary>",
    "",
    "正文 https://example.com/body",
    "",
    "</details>",
  ].join("\n");
  const htmlAst = parse(htmlMd);
  assert.deepEqual(findAll(htmlAst, "html").map((node) => node.value), [
    "<details><summary>展开</summary>",
    "</details>",
  ]);
  assert.deepEqual(linkUrls(htmlAst), ["https://example.com/body"]);

  const unsafe = parse("<script>alert('x')</script>");
  assert.deepEqual(findAll(unsafe, "html").map((node) => node.value), ["<script>alert('x')</script>"]);

  const inlineHtml = parse("正文 <span>https://example.com</span>");
  assert.deepEqual(findAll(inlineHtml, "html").map((node) => node.value), ["<span>", "</span>"]);
  assert.deepEqual(linkUrls(inlineHtml), ["https://example.com"]);

  const source = "第一段\n\n第二段 https://example.com/a），[见 https://example.com/b）]";
  const positioned = parse(source);
  assert.deepEqual(
    positioned.children.map((node) => [node.type, node.position.start.offset, node.position.end.offset]),
    [
      ["paragraph", 0, 3],
      ["paragraph", 5, source.length],
    ],
  );
  const positionedLinks = findAll(positioned, "link");
  assert.deepEqual(positionedLinks.map((node) => node.url), [
    "https://example.com/a",
    "https://example.com/b",
  ]);
  for (const link of positionedLinks) {
    assert.equal(sliceOf(source, link), link.url);
    assert.equal(link.children[0].position.start.offset, link.position.start.offset);
    assert.equal(link.children[0].position.end.offset, link.position.end.offset);
  }
  assert.equal(positionedLinks[0].position.start.line, 3);
  assert.equal(positionedLinks[0].position.start.column, 5);

  const multiline = "[见\nhttps://example.com/a）]";
  const multilineLink = findAll(parse(multiline), "link")[0];
  assert.equal(multilineLink.position.start.line, 2);
  assert.equal(multilineLink.position.start.column, 1);
  assert.equal(sliceOf(multiline, multilineLink), "https://example.com/a");

  const entity = "[见 &amp; https://example.com/a）]";
  const entityLink = findAll(parse(entity), "link")[0];
  assert.equal(sliceOf(entity, entityLink), "https://example.com/a");
  assert.equal(entityLink.position.start.offset, entity.indexOf("https://"));

  const streamSource = "参考 https://example.com/a），`Aliyun_VA";
  const streamAst = parse(streamSource, { optimizeForStreaming: true });
  const trailingText = firstParagraph(streamAst).children.at(-1);
  assert.equal(trailingText.type, "text");
  assert.equal(trailingText.value, "），");
  assert.equal(trailingText.position.end.offset, streamSource.indexOf("`"));
});

test("GFM extensions remain enabled alongside custom URL parsing", () => {
  const ast = parse("~~删除~~\n\n- [x] 完成\n- [ ] 待办");
  assert.deepEqual(findAll(ast, "delete").map((node) => plainText(node)), ["删除"]);
  assert.deepEqual(findAll(ast, "listItem").map((node) => node.checked), [true, false]);
});

test("TeX delimiters preserve the source and reach KaTeX before Markdown escapes", () => {
  const display = "TPOT \\approx \\frac{T_{step}}{平均接受长度}";
  const text = "目前 C1 大致满足：\r\n\r\n\\[\r\n" + display + "\r\n\\]\r\n\r\n行内 \\(a_b + c_d\\)，$x^2$";
  const nodes = walk(parse(text), node => node.type === "math" || node.type === "inlineMath");
  assert.deepEqual(nodes.map(node => node.value), [display, "a_b + c_d", "x^2"]);
  assert.deepEqual(nodes.map(node => node.data.hProperties.className[1]), ["math-display", "math-inline", "math-inline"]);
  assert.equal(text.slice(nodes[0].position.start.offset, nodes[0].position.end.offset), "\\[\r\n" + display + "\r\n\\]");
  assert.equal(findAll(parse("> \\[\n> x=y\n> \\]"), "math")[0].value, "x=y");
  assert.equal(findAll(parse("\\[\\begin{aligned}x&=a\\\\[2pt]y&=b\\end{aligned}\\]"), "inlineMath").length, 1);
});

test("TeX leaves code, escaped delimiters, incomplete streams and link targets alone", () => {
  assert.equal(plainText(parse("\\[INFO\\] 服务已启动")), "[INFO] 服务已启动");
  const tex = "\\(x\\)";
  const code = parse("~~~\n" + tex + "\n~~~\n\n" + "`" + tex + "`");
  assert.equal(findAll(code, "code")[0].value, tex);
  assert.equal(findAll(code, "inlineCode")[0].value, tex);
  assert.equal(findAll(code, "inlineMath").length, 0);
  for (const source of ["\\\\(x\\\\)", "\\[\n2.052 \\approx", "\\(a\\]", "[doc](a\\(b\\).md)", "\\[\\]"]) {
    assert.equal(findAll(parse(source, { optimizeForStreaming: true }), "inlineMath").length, 0, source);
  }
  assert.deepEqual(findAll(parse("\\(dangling " + tex), "inlineMath").map(node => node.value), ["x"]);
});

test("math syntax selects inline or display independently of the formula body", () => {
  const body = String.raw`\sum_{i=1}^n a_i * b_i`;
  const forms = [
    ["$", "$", "inline"], ["\\(", "\\)", "inline"],
    ["$$", "$$", "display"], ["\\[", "\\]", "display"],
  ];
  for (const [left, right, style] of forms) {
    for (const context of ["", "正文 ", "> ", "- ", "1. "]) {
      const raw = left + body + right;
      const source = context + raw + "。";
      const nodes = walk(parse(source), node => node.type === "math" || node.type === "inlineMath");
      assert.deepEqual(nodes.map(n => n.value), [body], source);
      assert.equal(nodes[0].data.hProperties.className[1], "math-" + style);
      assert.equal(sliceOf(source, nodes[0]), raw);
    }
  }
  for (const name of ["equation", "equation*", "align", "align*", "gather", "bmatrix", "cases"]) {
    const raw = "\\begin{" + name + "}\n" + body + "\n\\end{" + name + "}";
    assert.deepEqual(findAll(parse(raw), "math").map(node => node.value), [raw]);
  }
});

test("prices, variables, literal code and interrupted math stay apart from valid expressions", () => {
  for (const source of [
    "Costs $34.58 and $15.00", "价格 $5 到 $20。", "一共 $10、$20，",
    "Set $HOME,$PATH and $FOO to `$BAR`.", "$HOME/$USER", "$HOME/bin and $PATH",
    "\\$5 和 \\$7", "[doc](https://example.org/$foo/$bar)", "`$x$`",
    "~~~tex\n$$x$$\n~~~", "$$x$", "$x$$", "${HOME}/${USER}", "$$\n\\frac{a}{b}", "\\begin{align}x\\end{gather}",
  ]) {
    const allMath = text => walk(parse(text), node => node.type === "math" || node.type === "inlineMath");
    assert.deepEqual(allMath(source), [], source);
    assert.deepEqual(allMath(source + "\n\n$x^2$").map(node => node.value), ["x^2"], source);
  }
  const mixed = "Costs $34.58 and $15.00, and $x^2 \\text{ for } n$ is math. $\\text{fee \\$20}$";
  assert.deepEqual(findAll(parse(mixed), "inlineMath").map(n => n.value), ["x^2 \\text{ for } n", "\\text{fee \\$20}"]);
});

test("only a complete display expression renders across stream chunk boundaries", () => {
  for (const eol of ["\n", "\r", "\r\n"]) {
    for (const [open, close] of [["$$", "$$"], ["\\[", "\\]"], ["\\begin{align*}", "\\end{align*}"]]) {
      const raw = [open, "T", "=", "\\frac{1}{2}", close].join(eol);
      for (let i = 1; i <= raw.length; i++) {
        const ast = parse(raw.slice(0, i), { optimizeForStreaming: true });
        assert.equal(walk(ast, n => n.type === "math" || n.type === "inlineMath").length, Number(i === raw.length), raw.slice(0, i));
      }
    }
  }
});

test("display math owns Markdown-looking rows and nested environments", () => {
  for (const line of ["+ y", "- y", "> 0", "=", "1. x"]) {
    const body = "x\n" + line;
    for (const source of ["$$\n" + body + "\n$$", "\\[\n" + body + "\n\\]"]) {
      assert.deepEqual(findAll(parse(source), "math").map(n => n.value), [body]);
    }
  }
  const nested = "\\begin{matrix}a&\\begin{matrix}b\\end{matrix}\\end{matrix}";
  assert.deepEqual(findAll(parse(nested), "inlineMath").map(n => n.value), [nested]);
  const mixed = parse("$5，$10，见[a](b)，$x$");
  assert.deepEqual(linkUrls(mixed), ["b"]);
  assert.deepEqual(findAll(mixed, "inlineMath").map(n => n.value), ["x"]);
});
