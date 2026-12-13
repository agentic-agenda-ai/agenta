import assert from "node:assert/strict";
import { test } from "node:test";
import { assignmentOrigin, canDelegate, teamAssignments } from "../src/lib/teamTasks.ts";
import { todoNextSteps, todoSessionFollowups } from "../src/lib/todoLifecycle.ts";

const todo = { id: "goal", status: "in_progress", groupId: "team" };
const group = { id: "team", leadAgentId: "leader" };
const primary = { id: "main", agentId: "leader", groupId: "team", todoId: todo.id, status: "waiting_input",
  createdAt: "2026-12-12T09:00:00Z", updatedAt: "2026-12-12T09:10:00Z" };
const member = { ...primary, id: "review", agentId: "tester", lastTurnOutcome: "completed",
  assignment: { title: "Review", sourceSessionId: primary.id, sourceAgentId: primary.agentId } };
const parallel = { ...member, id: "verify", status: "running", assignment: { ...member.assignment, title: "Verify" } };
const accepted = { ...member, id: "baseline", assignment: { ...member.assignment, acceptedAt: primary.updatedAt }, unread: true };

test("one member can own parallel assignments and only its addressed thread needs an answer", () => {
  const question = { sessionId: member.id, todoId: todo.id, status: "pending", action: { kind: "askUser" } };
  const tasks = teamAssignments(todo, [primary, accepted, member, parallel, { ...member, status: "archived" },
    { ...member, todoId: "other" }, { ...member, groupId: "other" }], [question, { ...question, status: "approved" }]);
  assert.deepEqual(tasks.map(({ session, state }) => [session.id, state]),
    [["review", "question"], ["verify", "running"], ["baseline", "adopted"]]);
  assert.equal(assignmentOrigin(member, [primary]), primary);
  assert.equal(assignmentOrigin(member, [{ ...primary, todoId: "other" }]), undefined);
  assert.equal(canDelegate(todo, group, primary), true);
  assert.equal(canDelegate(todo, group, member), false);
  assert.equal(canDelegate(todo, { ...group, leadAgentId: member.agentId }, member), false);
});

test("an accepted result cannot become the main task or intercept an unbound follow-up", () => {
  const tasks = [accepted, member, { ...primary, status: "interrupted" }];
  const steps = todoNextSteps([todo], tasks, new Map(), [], []);
  assert.equal(steps.get(todo.id).sessionId, primary.id);
  const nextRunAt = "2026-12-18T09:20:00Z";
  const reminder = { enabled: true, todoId: todo.id, nextRunAt, prompt: "Check again", timezone: "Asia/Shanghai" };
  const timers = todoSessionFollowups(todo, [accepted, member, primary], [reminder,
    { ...reminder, originSessionId: accepted.id }]);
  assert.deepEqual([...timers.keys()], [primary.id]);
});
