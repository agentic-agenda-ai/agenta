import assert from "node:assert/strict";
import test from "node:test";
import { groupContextPreview, groupPermissionSummary } from "../src/lib/groupContext.ts";

const group = { id: "g", name: "QA", leadAgentId: "lead", description: "display", rules: [" 先查证 ", "", "再验收"] };
const agents = ["lead", "one", "two"].map(id => ({
  id, name: "A", title: "display", description: "notes", systemPrompt: "private", runtime: "codex", model: "raw-model",
}));
const member = (agentId, duty, groupId = group.id) => ({ agentId, duty, groupId });

test("lead preview matches the raw group prompt, with distinct IDs and no fallback duty", () => {
  const memberships = [
    member("two", "  "), member("lead", " 分派 "), member("missing", "stale"),
    member("one", " 审查 "), member("one", "elsewhere", "other"),
  ];
  assert.equal(groupContextPreview(group, memberships, agents), [
    "所在小组：QA（身份：组长）", "你的职责：分派", "小组规则：", "- 先查证", "- 再验收",
    "可委派的小组成员及默认配置：",
    "- A · agentId=two · runtime=codex · model=raw-model",
    "- A（审查） · agentId=one · runtime=codex · model=raw-model",
  ].join("\n"));
  assert.equal(groupContextPreview({ ...group, rules: [] }, [member("lead", "")], agents), "所在小组：QA（身份：组长）");
});

test("effective permissions respect both the member and the group ceiling", () => {
  const agent = { permissions: { canWrite: true, canRunCommands: true, canNetwork: false } };
  const team = { permissions: { canWrite: false, canRunCommands: true, canNetwork: true } };
  assert.deepEqual(groupPermissionSummary(agent, team), { canWrite: false, canRunCommands: true, canNetwork: false });
});
