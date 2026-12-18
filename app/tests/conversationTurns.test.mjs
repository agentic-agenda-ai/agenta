import assert from "node:assert/strict";
import { test } from "node:test";
import { conversationTurns } from "../src/lib/conversationTurns.ts";

const at = (seq) => "2026-12-17T08:00:" + String(seq).padStart(2, "0") + "Z";
const user = (seq, fields = {}) => ({
  kind: "user",
  seq,
  at: at(seq),
  text: "",
  attachments: [],
  ...fields,
});
const assistant = (seq, text) => ({
  kind: "assistant",
  seq,
  at: at(seq),
  text,
  sourceSeqs: [seq],
});
const entry = (kind, seq, fields = {}) => ({ kind, seq, at: at(seq), ...fields });

test("groups turns by displayed user messages and keeps the latest valid assistant reply", () => {
  const timeline = [
    user(10, { text: "**第一条** 问题" }),
    assistant(11, "先查一下"),
    entry("tool", 12, { name: "bash", title: "ls", output: "工具输出", status: "completed" }),
    assistant(13, "# 最终回答\n\n[文档](https://example.com) 和 `code`"),
    user(20, { text: "第二条" }),
    assistant(21, "第二个回答"),
  ];

  assert.deepEqual(conversationTurns(timeline), [
    { seq: 10, prompt: "第一条 问题", reply: "最终回答 文档 和 code", at: at(10) },
    { seq: 20, prompt: "第二条", reply: "第二个回答", at: at(20) },
  ]);
});

test("leaves reply empty when a turn has no valid assistant text", () => {
  const timeline = [
    user(1, { text: "没有回复" }),
    assistant(2, "   "),
    entry("tool", 3, { name: "bash", title: "ls", output: "不能当回复", status: "completed" }),
    user(4, { text: "只有过程条目" }),
    entry("reasoning", 5, { text: "思考内容", status: "completed" }),
    entry("notice", 6, { text: "系统通知" }),
    entry("error", 7, { text: "错误信息" }),
    entry("proposedPlan", 8, { text: "计划正文" }),
    user(9, { text: "只有无效助手条目" }),
    assistant(10, "---"),
    assistant(11, "![](https://example.com/a.png)"),
  ];

  assert.deepEqual(
    conversationTurns(timeline).map(({ seq, reply }) => [seq, reply]),
    [[1, ""], [4, ""], [9, ""]],
  );

  const withEarlierReply = [
    user(1, { text: "问" }),
    assistant(2, "有效回复"),
    assistant(3, "   "),
    assistant(4, "---"),
    assistant(5, "![ ](https://example.com/empty.png)"),
  ];
  assert.equal(conversationTurns(withEarlierReply)[0].reply, "有效回复");
});

test("uses question answers and attachment filenames for prompts", () => {
  const timeline = [
    user(1, {
      attachments: [
        { index: 0, name: "report.pdf" },
        { index: 1, name: "截图 1.png" },
      ],
    }),
    user(2, { text: "   ", attachments: [{ index: 0, name: "only.log" }] }),
    user(3, { text: "看下附件", attachments: [{ index: 0, name: "a.png" }] }),
    user(4, {
      text: "用户已回答你在这段会话提出的问题（action-1）。\n\n问题\n要发布吗？\n\n答复\n发布",
      questionAnswer: { actionId: "action-1", question: "要发布吗？", answer: "**先不发布**，等测试通过" },
    }),
    user(5, { text: "---", attachments: [{ index: 0, name: "fallback.txt" }] }),
  ];

  assert.deepEqual(
    conversationTurns(timeline).map(({ seq, prompt }) => [seq, prompt]),
    [
      [1, "report.pdf, 截图 1.png"],
      [2, "only.log"],
      [3, "看下附件"],
      [4, "先不发布，等测试通过"],
      [5, "fallback.txt"],
    ],
  );
});

test("removes Markdown markers and never exposes external image URLs", () => {
  const markdown = [
    "## 标题",
    "",
    "**加粗**、*斜体*、~~删除~~、`inline` 和 [链接](https://example.com)",
    "",
    "> 引用",
    "",
    "- 项目一",
    "- [x] 项目二",
    "",
    "1. 有序",
    "",
    "| 列A | 列B |",
    "| --- | --- |",
    "| 值1 | 值2 |",
    "",
    "![外链图](https://cdn.example.com/secret.png)",
    "",
    "```ts",
    "const x = 1;",
    "```",
  ].join("\n");

  const [turn] = conversationTurns([user(1, { text: markdown }), assistant(2, markdown)]);
  const expected =
    "标题 加粗、斜体、删除、inline 和 链接 引用 项目一 项目二 有序 列A 列B 值1 值2 外链图 const x = 1;";
  assert.equal(turn.prompt, expected);
  assert.equal(turn.reply, expected);
  for (const marker of ["**", "~~", "`", "](", "![", "##", "> ", "|", "---", "```"]) {
    assert.equal(turn.reply.includes(marker), false, marker);
  }
  assert.equal(turn.prompt.includes("https://example.com"), false);
  assert.equal(turn.reply.includes("https://cdn.example.com/secret.png"), false);
});

test("bounds long prompts and replies and truncates by code point", () => {
  const longPrompt = "**开头** " + "长".repeat(20_000);
  const longReply = "## 结论\n\n" + "答".repeat(20_000);
  const huge = "x".repeat(500_000);
  const timeline = [
    user(1, { text: longPrompt }),
    assistant(2, longReply),
    user(3, { text: huge }),
    assistant(4, huge),
  ];

  const [first, second] = conversationTurns(timeline);
  assert.ok(first.prompt.startsWith("开头 长"));
  assert.ok(first.reply.startsWith("结论 答"));
  assert.equal(Array.from(first.prompt).length, 200);
  assert.equal(Array.from(first.reply).length, 200);
  assert.ok(first.prompt.endsWith("…"));
  assert.ok(first.reply.endsWith("…"));
  assert.equal(first.prompt.includes("**"), false);
  assert.equal(first.reply.includes("##"), false);
  assert.equal(second.prompt.length, 200);
  assert.equal(second.reply.length, 200);

  const [emoji] = conversationTurns([user(1, { text: "😀".repeat(300) })]);
  assert.equal(emoji.prompt.isWellFormed(), true);
  assert.equal(Array.from(emoji.prompt).length, 200);
  assert.ok(emoji.prompt.endsWith("…"));

  const [spanning] = conversationTurns([
    user(1, { text: "请看 **" + "长".repeat(20_000) + "**" }),
    assistant(2, "用 `**/*.ts` 匹配文件"),
  ]);
  assert.ok(spanning.prompt.startsWith("请看 长"));
  assert.equal(spanning.prompt.includes("**"), false);
  assert.equal(spanning.reply, "用 **/*.ts 匹配文件");
});

test("updates the open turn as assistant text appends and keeps earlier turns stable", () => {
  const first = conversationTurns([
    user(1, { text: "问一" }),
    assistant(2, "正在生成"),
  ]);
  const second = conversationTurns([
    user(1, { text: "问一" }),
    assistant(2, "正在生成完整回答"),
    user(3, { text: "问二" }),
    assistant(4, "回答二"),
  ]);

  assert.equal(first[0].reply, "正在生成");
  assert.deepEqual(second, [
    { seq: 1, prompt: "问一", reply: "正在生成完整回答", at: at(1) },
    { seq: 3, prompt: "问二", reply: "回答二", at: at(3) },
  ]);

  const appended = conversationTurns([
    user(1, { text: "问一" }),
    assistant(2, "先说明"),
    entry("tool", 3, { name: "bash", title: "ls", output: "工具输出", status: "completed" }),
    assistant(4, "最终回答"),
    assistant(5, "   "),
    user(6, { text: "问二" }),
    assistant(7, "答二"),
  ]);
  assert.equal(appended[0].reply, "最终回答");
  assert.equal(appended[1].reply, "答二");

  const consecutiveUsers = conversationTurns([
    user(1, { text: "第一条" }),
    user(2, { text: "第二条" }),
    assistant(3, "答第二条"),
  ]);
  assert.deepEqual(
    consecutiveUsers.map(({ seq, reply }) => [seq, reply]),
    [[1, ""], [2, "答第二条"]],
  );
});

test("never leaks reasoning, tool, notice, error or plan text into replies", () => {
  const timeline = [
    user(1, { text: "查一下" }),
    entry("reasoning", 2, { text: "内部思考 SECRET_REASONING", status: "completed" }),
    entry("tool", 3, { name: "bash", title: "ls", output: "命令输出 SECRET_TOOL", status: "completed" }),
    entry("notice", 4, { text: "系统通知 SECRET_NOTICE" }),
    entry("error", 5, { text: "错误信息 SECRET_ERROR" }),
    entry("approvalReceipt", 6, { text: "批准回执 SECRET_APPROVAL" }),
    entry("modelHandoff", 7, { from: "A", to: "B" }),
    entry("proposedPlan", 8, { text: "计划 SECRET_PLAN" }),
    assistant(9, "真正回复"),
  ];

  const [turn] = conversationTurns(timeline);
  assert.equal(turn.reply, "真正回复");
  for (const secret of [
    "SECRET_REASONING",
    "SECRET_TOOL",
    "SECRET_NOTICE",
    "SECRET_ERROR",
    "SECRET_APPROVAL",
    "SECRET_PLAN",
  ]) {
    assert.equal(turn.reply.includes(secret), false, secret);
  }
});

test("ignores assistant entries before the first displayed user message", () => {
  assert.deepEqual(conversationTurns([]), []);
  assert.deepEqual(conversationTurns([assistant(1, "孤立的回复")]), []);
  assert.deepEqual(conversationTurns([user(1)]), [
    { seq: 1, prompt: "", reply: "", at: at(1) },
  ]);
});

test("mid-turn async commentary is not treated as the closing reply", () => {
  const commentary = { ...assistant(2, "先查一下"), midTurnAsync: true };
  assert.equal(conversationTurns([user(1, { text: "问" }), commentary])[0].reply, "");
  assert.equal(
    conversationTurns([user(1, { text: "问" }), commentary, assistant(3, "最终回复")])[0].reply,
    "最终回复",
  );
});
