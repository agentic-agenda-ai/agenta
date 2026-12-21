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
  plugins: [{
    name: "entity-lifecycle-test-preferences",
    enforce: "pre",
    resolveId: (id) => id === "./preferences" ? "\0test-language" : undefined,
    load: (id) => id === "\0test-language" ? 'export const interfaceLanguage = () => "zh-CN"' : undefined,
  }],
});

let lifecycle;
let todoPresentation;
let schedule;
try {
  lifecycle = await vite.ssrLoadModule("/src/lib/entityLifecycle.ts");
  todoPresentation = await vite.ssrLoadModule("/src/lib/todoPresentation.ts");
  schedule = await vite.ssrLoadModule("/src/lib/schedule.ts");
} finally {
  await vite.close();
}

const at = "2026-12-20T08:00:00Z";
const agent = (id, overrides = {}) => ({
  archived: false,
  id,
  name: `Agent ${id}`,
  title: "",
  description: "",
  avatar: "",
  color: `#${id}`,
  runtime: "fake",
  model: "fake-smart",
  effort: "medium",
  approvalReviewer: "user",
  systemPrompt: "",
  skills: [],
  skillIsolation: true,
  inheritGlobalMemory: true,
  permissions: { canWrite: true, canRunCommands: true, canNetwork: true, allowedMachines: [] },
  bot: null,
  createdAt: at,
  updatedAt: at,
  ...overrides,
});
const group = (id, overrides = {}) => ({
  archived: false,
  id,
  name: `Group ${id}`,
  emoji: "🧪",
  color: "#123456",
  description: "",
  leadAgentId: "lead",
  grantedSkills: [],
  allowedWorkspaceIds: [],
  restrictWorkspaces: false,
  permissions: { canWrite: true, canRunCommands: true, canNetwork: true },
  rules: [],
  createdAt: at,
  updatedAt: at,
  ...overrides,
});
const session = (overrides = {}) => ({
  id: "session",
  todoId: null,
  agentId: "lead",
  groupId: null,
  membershipId: null,
  workspaceId: null,
  worktreePath: null,
  branch: null,
  runtime: "fake",
  model: "fake-smart",
  effort: "medium",
  status: "waiting_input",
  title: "History",
  nativeSessionId: null,
  turnId: null,
  pendingApproval: null,
  unread: false,
  eventCount: 0,
  createdAt: at,
  updatedAt: at,
  lastEventAt: null,
  defaultApprovalReviewer: "user",
  ...overrides,
});

test("archived Agents and Groups are excluded from selectable lists without mutating input", () => {
  const agents = [agent("a"), agent("b", { archived: true }), agent("c")];
  const groups = [group("g1", { archived: true }), group("g2")];
  assert.deepEqual(lifecycle.activeAgents(agents).map((entry) => entry.id), ["a", "c"]);
  assert.deepEqual(lifecycle.activeGroups(groups).map((entry) => entry.id), ["g2"]);
  assert.equal(agents.length, 3, "input array stays intact");
  assert.equal(groups.length, 2);
  assert.deepEqual(lifecycle.activeAgents([]), []);
  assert.deepEqual(lifecycle.activeGroups([]), []);
});

test("session Agent state distinguishes active, archived, deleted-with-snapshot, and legacy deleted sessions", () => {
  const agents = [agent("active"), agent("archived", { archived: true, name: "Old Agent", color: "#abcdef" })];
  const active = lifecycle.sessionAgentState(session({ agentId: "active" }), agents);
  assert.equal(active.label, "Agent active");
  assert.equal(active.name, "Agent active");
  assert.equal(active.needsReplacement, false);
  assert.equal(active.selectable, true);
  assert.equal(active.missing, false);
  assert.equal(active.archived, false);
  assert.equal(active.color, "#active");

  const archived = lifecycle.sessionAgentState(session({ agentId: "archived", agentNameSnapshot: "Stale" }), agents);
  assert.equal(archived.label, "Old Agent（已归档）");
  assert.equal(archived.name, "Old Agent");
  assert.equal(archived.needsReplacement, true);
  assert.equal(archived.selectable, false);
  assert.equal(archived.archived, true);
  assert.equal(archived.missing, false);
  assert.equal(archived.agent?.id, "archived");
  assert.equal(archived.color, "#abcdef");

  const deleted = lifecycle.sessionAgentState(session({
    agentId: "gone",
    agentNameSnapshot: "  Original Agent  ",
    agentColorSnapshot: "#fedcba",
  }), agents);
  assert.equal(deleted.label, "Original Agent（已删除）");
  assert.equal(deleted.name, "Original Agent");
  assert.equal(deleted.color, "#fedcba");
  assert.equal(deleted.missing, true);
  assert.equal(deleted.archived, false);
  assert.equal(deleted.needsReplacement, true);
  assert.equal(deleted.selectable, false);
  assert.equal(deleted.agent, undefined, "deleted Agents are never fabricated");
  assert.equal(lifecycle.sessionAgentName(session({ agentId: "gone", agentNameSnapshot: "Original Agent" }), agents),
    "Original Agent（已删除）");

  const legacy = lifecycle.sessionAgentState(session({ agentId: "missing", agentNameSnapshot: "   " }), agents);
  assert.equal(legacy.label, "已删除的 Agent");
  assert.equal(legacy.name, "已删除的 Agent");
  assert.equal(legacy.color, undefined);
  assert.equal(legacy.needsReplacement, true);
});

test("replacement notices explain whether the original Agent was removed or archived", () => {
  const agents = [agent("active"), agent("archived", { archived: true, name: "Old Agent" })];
  assert.equal(lifecycle.sessionAgentReplacementNotice(session({ agentId: "active" }), agents), undefined);
  assert.equal(
    lifecycle.sessionAgentReplacementNotice(session({ agentId: "archived" }), agents),
    "原 Agent「Old Agent」已归档，选择其他 Agent 可继续此对话",
  );
  assert.equal(
    lifecycle.sessionAgentReplacementNotice(session({ agentId: "gone", agentNameSnapshot: "Original" }), agents),
    "原 Agent 已移除，选择其他 Agent 可继续此对话",
  );
  assert.equal(
    lifecycle.sessionAgentReplacementNotice(session({ agentId: "gone" }), agents),
    "原 Agent 已移除，选择其他 Agent 可继续此对话",
  );
});

test("session Group labels fall back to the snapshot and never lose history", () => {
  const groups = [group("active", { name: "Active Group" }), group("archived", { archived: true, name: "Old Group" })];
  assert.equal(lifecycle.sessionGroupName(session({ groupId: "active" }), groups), "Active Group");
  assert.equal(lifecycle.sessionGroupName(session({ groupId: "archived" }), groups), "Old Group（已归档）");
  assert.equal(
    lifecycle.sessionGroupName(session({ groupId: "gone", groupNameSnapshot: " Legacy Group " }), groups),
    "Legacy Group（已删除）",
  );
  assert.equal(lifecycle.sessionGroupName(session({ groupId: "gone" }), groups), "已删除的小组");
  assert.equal(lifecycle.sessionGroupName(session({ groupId: null }), groups), undefined);
  assert.equal(lifecycle.sessionGroupState(session({ groupId: "gone" }), groups).needsReplacement, true);
  assert.equal(lifecycle.sessionGroupState(session({ groupId: "active" }), groups).needsReplacement, false);
});

test("id helpers and snapshots cover archived/deleted labels and choose the latest snapshot", () => {
  const agents = [agent("active"), agent("archived", { archived: true, name: "Old Agent" })];
  const groups = [group("active", { name: "Active Group" }), group("archived", { archived: true, name: "Old Group" })];
  assert.equal(lifecycle.agentNameForId(undefined, agents), undefined);
  assert.equal(lifecycle.agentNameForId("active", agents), "Agent active");
  assert.equal(lifecycle.agentNameForId("archived", agents), "Old Agent（已归档）");
  assert.equal(lifecycle.agentNameForId("gone", agents, "Original"), "Original（已删除）");
  assert.equal(lifecycle.agentNameForId("gone", agents), "已删除的 Agent");
  assert.equal(lifecycle.groupNameForId("active", groups), "Active Group");
  assert.equal(lifecycle.groupNameForId("archived", groups), "Old Group（已归档）");
  assert.equal(lifecycle.groupNameForId("gone", groups, "Legacy"), "Legacy（已删除）");
  assert.equal(lifecycle.groupNameForId("gone", groups), "已删除的小组");
  assert.equal(lifecycle.groupNameForId(null, groups), undefined);

  const sessions = [
    session({ id: "old", agentId: "gone", updatedAt: "2026-12-01T00:00:00Z",
      agentNameSnapshot: "Older", agentColorSnapshot: "#111111", groupId: "gone", groupNameSnapshot: "Older Group" }),
    session({ id: "new", agentId: "gone", updatedAt: "2026-12-03T00:00:00Z",
      agentNameSnapshot: "Newer", agentColorSnapshot: "#222222", groupId: "gone", groupNameSnapshot: "Newer Group" }),
    session({ id: "blank", agentId: "gone", updatedAt: "2026-12-04T00:00:00Z",
      agentNameSnapshot: "   ", agentColorSnapshot: "  ", groupId: "gone", groupNameSnapshot: " " }),
    session({ id: "other", agentId: "active", updatedAt: "2026-12-05T00:00:00Z",
      agentNameSnapshot: "Other", agentColorSnapshot: "#333333", groupId: "active", groupNameSnapshot: "Other Group" }),
  ];
  assert.deepEqual(lifecycle.latestSessionAgentSnapshot("gone", sessions), { name: "Newer", color: "#222222" });
  assert.equal(lifecycle.latestSessionGroupSnapshot("gone", sessions), "Newer Group");
  assert.deepEqual(lifecycle.latestSessionAgentSnapshot("missing", sessions), { name: undefined, color: undefined });
  assert.equal(lifecycle.latestSessionGroupSnapshot("missing", sessions), undefined);
});

test("Agent switch params stay limited to the real target Agent", () => {
  const target = agent("replacement", { runtime: "codex", model: "gpt-5" });
  assert.deepEqual(lifecycle.configureAgentTargetParams(session({ id: "history" }), target), {
    sessionId: "history",
    agentId: "replacement",
    runtime: "codex",
    model: "gpt-5",
  });
  const archivedTarget = agent("archived", { archived: true });
  assert.equal(lifecycle.activeAgents([target, archivedTarget]).some((entry) => entry.id === archivedTarget.id), false);
});

test("Todo rows fall back to archived and deleted snapshots instead of hiding the owner or group", () => {
  const archivedAgents = [agent("archived", { archived: true, name: "Old Agent", color: "#abc" })];
  const archivedGroups = [group("archived", { archived: true, name: "Old Group" })];
  const todo = {
    id: "todo", title: "Todo", status: "in_progress", updatedAt: at,
    groupId: "archived", assigneeAgentId: "archived",
  };
  const step = { kind: "continue", sessionId: "s1" };
  const withArchived = todoPresentation.todoRowContext({
    agents: archivedAgents, groups: archivedGroups, sessions: [session({ id: "s1", todoId: "todo", agentId: "archived" })],
    pendingActions: [],
  })(todo, step);
  assert.equal(withArchived.name, "Old Agent（已归档）");
  assert.equal(withArchived.groupLabel, "Old Group（已归档）");
  assert.equal(withArchived.color, "#abc");

  const deleted = todoPresentation.todoRowContext({
    agents: [], groups: [],
    sessions: [session({
      id: "s2", todoId: "todo", agentId: "gone", groupId: "gone",
      agentNameSnapshot: "Original Agent", agentColorSnapshot: "#def", groupNameSnapshot: "Legacy Group",
    })],
    pendingActions: [],
  })({ ...todo, groupId: "gone", assigneeAgentId: "gone" }, { kind: "continue", sessionId: "s2" });
  assert.equal(deleted.name, "Original Agent（已删除）");
  assert.equal(deleted.groupLabel, "Legacy Group（已删除）");
  assert.equal(deleted.color, "#def");

  const deletedWithoutSnapshot = todoPresentation.todoRowContext({
    agents: [], groups: [], sessions: [], pendingActions: [],
  })({ ...todo, groupId: "gone", assigneeAgentId: "gone" });
  assert.equal(deletedWithoutSnapshot.name, "已删除的 Agent");
  assert.equal(deletedWithoutSnapshot.groupLabel, "已删除的小组");
  const unassigned = todoPresentation.todoRowContext({ agents: [], groups: [], sessions: [], pendingActions: [] })({
    ...todo, groupId: null, assigneeAgentId: null,
  });
  assert.equal(unassigned.name, undefined);
  assert.equal(unassigned.groupLabel, undefined);
});

test("routine scope validation rejects archived Agents and Groups explicitly", () => {
  const agents = [agent("archived", { archived: true })];
  const groups = [group("archived", { archived: true })];
  assert.equal(schedule.routineScopeError("archived", null, groups[0], undefined, { agentId: null }), "定时任务的小组已归档");
  assert.equal(schedule.routineScopeError(null, null, undefined, undefined, { agentId: "archived", agent: agents[0] }),
    "定时任务的 Agent 已归档");
  assert.equal(schedule.routineScopeError("missing", null, undefined, undefined, { agentId: null }), "定时任务的小组已移除");
  assert.equal(schedule.routineScopeError(null, null, undefined, undefined, { agentId: "missing" }), "定时任务的 Agent 已移除");
});
