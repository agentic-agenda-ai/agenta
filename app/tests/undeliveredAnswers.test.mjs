import assert from "node:assert/strict";
import { test } from "node:test";
import {
  hasUndeliveredQuestionAnswers,
  readUndeliveredQuestionAnswers,
} from "../src/lib/undeliveredAnswers.ts";

const notice = (seq, actionId, extra = {}) => ({
  sessionId: "session",
  seq,
  kind: "notice",
  text: "问题答复未送达。原会话已中断或失败",
  data: {
    undeliveredQuestionAnswer: {
      actionId,
      question: "要发布吗？",
      answer: "先不发布",
      error: "原会话已中断或失败，问题答复未送达，请手动继续",
      ...extra,
    },
  },
});

const userMessage = (seq, data) => ({
  sessionId: "session",
  seq,
  kind: "user_message",
  text: "Continue from where you paused.",
  data,
});

test("reads undelivered question answers from visible notices", () => {
  const events = [notice(10, "action-1")];
  assert.deepEqual(readUndeliveredQuestionAnswers(events, "session"), [{
    actionId: "action-1",
    question: "要发布吗？",
    answer: "先不发布",
    error: "原会话已中断或失败，问题答复未送达，请手动继续",
    seq: 10,
  }]);
  assert.equal(hasUndeliveredQuestionAnswers(events, "session"), true);
  assert.deepEqual(readUndeliveredQuestionAnswers(events, "other"), []);
  assert.deepEqual(readUndeliveredQuestionAnswers([{ ...notice(10, "action-1"), data: {} }], "session"), []);
});

test("a reattached single answer marks the notice as consumed", () => {
  const events = [
    notice(10, "action-1"),
    userMessage(11, { questionAnswer: { actionId: "action-1", question: "要发布吗？", answer: "先不发布" } }),
  ];
  assert.deepEqual(readUndeliveredQuestionAnswers(events, "session"), []);
  // An answer from before the failure cannot consume a later notice.
  assert.equal(readUndeliveredQuestionAnswers([
    userMessage(5, { questionAnswer: { actionId: "action-1" } }),
    notice(10, "action-1"),
  ], "session").length, 1);
  // A fresh failure after a successful recovery is visible again.
  assert.equal(readUndeliveredQuestionAnswers([
    notice(10, "action-1"),
    userMessage(11, { questionAnswer: { actionId: "action-1" } }),
    notice(20, "action-1"),
  ], "session").length, 1);
});

test("a questionAnswers array consumes every matching actionId", () => {
  const events = [
    notice(10, "action-1"),
    notice(11, "action-2", { question: "是否回滚？", answer: "回滚" }),
    userMessage(20, {
      questionAnswers: [
        { actionId: "action-1", question: "要发布吗？", answer: "先不发布" },
        { actionId: "action-2", question: "是否回滚？", answer: "回滚" },
      ],
    }),
  ];
  assert.deepEqual(readUndeliveredQuestionAnswers(events, "session"), []);
  const remaining = [
    notice(10, "action-1"),
    notice(11, "action-2"),
    userMessage(20, { questionAnswers: [{ actionId: "action-1" }] }),
  ];
  assert.deepEqual(readUndeliveredQuestionAnswers(remaining, "session").map((entry) => entry.actionId), ["action-2"]);
});

test("repeated notices deduplicate by actionId and keep the latest failure", () => {
  const events = [
    notice(10, "action-1", { error: "第一次失败" }),
    notice(15, "action-1", { error: "第二次失败" }),
    notice(12, "action-2"),
  ];
  const entries = readUndeliveredQuestionAnswers(events, "session");
  assert.deepEqual(entries.map((entry) => [entry.actionId, entry.error, entry.seq]), [
    ["action-2", "原会话已中断或失败，问题答复未送达，请手动继续", 12],
    ["action-1", "第二次失败", 15],
  ]);
});

test("a rewind removes only the withdrawn undelivered answers", () => {
  const events = [notice(1, "keep"), notice(2, "withdraw"),
    { sessionId: "session", seq: 3, kind: "notice", data: { historyRewind: { afterSeq: 1, beforeSeq: 2 } } }];
  assert.deepEqual(readUndeliveredQuestionAnswers(events, "session").map(answer => answer.actionId), ["keep"]);
});
