import assert from "node:assert/strict";
import { test } from "node:test";
import { echoesTodoTitle } from "../src/lib/todoTitle.ts";

const title = "混合小组验收设计：分清谁在执行、当前模型和真实等待原因";

test("a request or session titled after the Todo is an echo", () => {
  assert.equal(echoesTodoTitle(title, title), true);
  assert.equal(echoesTodoTitle("混合小组验收设计 分清谁在执行、当前模型和真实等待原因", title), true, "punctuation and spaces are ignored");
  assert.equal(echoesTodoTitle("混合小组验收设计：分清谁在执行、当前模型和…", title), true, "a truncated prefix still echoes");
  assert.equal(echoesTodoTitle(`${title}（第 2 轮）`, title), true, "a suffixed copy still echoes");
});

test("distinct or short text is kept", () => {
  assert.equal(echoesTodoTitle("复验「小组协作可观测性」", "小组协作可观测性：看清分工进展和最后活动时间"), false);
  assert.equal(echoesTodoTitle("混合", title), false, "short fragments are not treated as echoes");
  assert.equal(echoesTodoTitle("", title), false);
  assert.equal(echoesTodoTitle(undefined, title), false);
  assert.equal(echoesTodoTitle("Check larkReply", "Unread fixture"), false);
});
