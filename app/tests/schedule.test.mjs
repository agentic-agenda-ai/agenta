import assert from "node:assert/strict";
import { test } from "node:test";
import { deviceTimeZone, futureInstant, inOneHour, localDateTimeInput, nextWeekdayAt, routinePhase, routineScopeError, routineTiming, weeklyReviewRoutineTemplate } from "../src/lib/schedule.ts";

const now = Date.parse("2026-12-04T12:00:00Z");
const evaluate = (local, zone) => routineTiming(local, zone, "once", undefined, now);

test("a saved schedule opens in its own zone and exact timing survives an instructions edit", () => {
  const original = { firstRunAt: "2026-11-01T06:30:42.123Z", timezone: "US/Eastern", cadence: "weekly" };
  const wallTime = localDateTimeInput(new Date(original.firstRunAt), original.timezone);
  assert.equal(wallTime, "2026-11-01T01:30");
  assert.deepEqual(routineTiming(wallTime, original.timezone, original.cadence, original, now), {
    firstRunAt: original.firstRunAt, timezone: original.timezone, ambiguous: false,
  });
  assert.deepEqual(routineTiming(wallTime, original.timezone, "daily", original, now), { error: "past" });
});

test("changing zones interprets the same wall clock in the new zone", () => {
  const original = { firstRunAt: "2026-12-11T14:00:25Z", timezone: "America/New_York", cadence: "weekly" };
  assert.deepEqual(routineTiming("2026-12-11T09:00", " Asia/Shanghai ", original.cadence, original, now), {
    firstRunAt: "2026-12-11T01:00:00.000Z", timezone: "Asia/Shanghai", ambiguous: false,
  });
  assert.equal(evaluate("2026-12-11T09:00", "Asia/Kathmandu").firstRunAt, "2026-12-11T03:15:00.000Z");
});

test("invalid dates, offsets, unknown zones and elapsed minutes have distinct validation results", () => {
  for (const time of ["", "2027-02-29T09:00", "2027-01-01T24:00", "2027-01-01T09:00Z"]) {
    assert.deepEqual(evaluate(time, "UTC"), { error: "invalid" });
  }
  for (const zone of ["", "Mars/Olympus", "+05:30"]) {
    assert.deepEqual(evaluate("2027-01-01T09:00", zone), { error: "zone" });
  }
  assert.deepEqual(evaluate("2026-12-04T12:00", "UTC"), { error: "past" });
  assert.equal(evaluate("2026-12-04T12:01", "UTC").firstRunAt, "2026-12-04T12:01:00.000Z");
});

test("clock gaps are rejected and folds use the earlier instant, including half-hour transitions", () => {
  assert.deepEqual(evaluate("2027-03-14T02:30", "America/New_York"), { error: "gap" });
  assert.deepEqual(evaluate("2027-11-07T01:30", "America/New_York"), {
    firstRunAt: "2027-11-07T05:30:00.000Z", timezone: "America/New_York", ambiguous: true,
  });
  assert.deepEqual(routineTiming("2027-11-07T01:30", "America/New_York", "once", undefined, Date.parse("2027-11-07T05:45:00Z")),
    { error: "past" });
  assert.deepEqual(evaluate("2027-10-03T02:15", "Australia/Lord_Howe"), { error: "gap" });
  assert.deepEqual(evaluate("2027-04-04T01:45", "Australia/Lord_Howe"), {
    firstRunAt: "2027-04-03T14:45:00.000Z", timezone: "Australia/Lord_Howe", ambiguous: true,
  });
});

test("the inbox snooze helpers still use the device zone", (context) => {
  context.mock.method(Date, "now", () => now);
  assert.equal(inOneHour(), localDateTimeInput(new Date("2026-12-04T13:00:00Z"), deviceTimeZone()));
  assert.equal(futureInstant(inOneHour()), "2026-12-04T13:00:00.000Z");
  assert.equal(futureInstant(localDateTimeInput(new Date(now))), null);
});

test("a one-hour default during a fall clock change stays in the future", (context) => {
  const beforeFold = Date.parse("2027-11-07T05:25:30Z");
  context.mock.method(Date, "now", () => beforeFold);
  const timezone = "America/New_York";
  const local = inOneHour(timezone);
  assert.equal(local, "2027-11-07T02:25");
  assert.equal(routineTiming(local, timezone, "once").firstRunAt, "2027-11-07T07:25:00.000Z");
});

test("due schedules, missed one-shots and triggered runs remain distinct", () => {
  const firstRunAt = "2026-12-04T12:00:00Z";
  const routine = { firstRunAt, cadence: "once", enabled: true, nextRunAt: firstRunAt, lastRunAt: null };
  assert.equal(routinePhase(routine, now - 1), "scheduled");
  assert.equal(routinePhase(routine, now), "due");

  const paused = { ...routine, enabled: false, nextRunAt: null };
  assert.equal(routinePhase(paused, now - 1), "paused");
  assert.equal(routinePhase(paused, now), "missed");
  assert.equal(routinePhase({ ...paused, cadence: "weekly" }, now), "paused");
  assert.equal(routinePhase({ ...paused, lastRunAt: "2026-12-03T12:00:00Z" }, now), "missed");
  assert.equal(routinePhase({ ...paused, lastRunAt: firstRunAt }, now), "triggered");
});

test("scope checks surface missing assignments and revoked workspace access", () => {
  const group = { allowedWorkspaceIds: ["allowed"] };
  assert.equal(routineScopeError("group", null), "定时任务的小组已移除");
  assert.equal(routineScopeError("group", "workspace", group), "定时任务的工作区已移除");
  assert.equal(routineScopeError("group", "workspace", group, {}), "小组没有此工作区的执行权限");
  assert.equal(routineScopeError("group", "allowed", group, {}), null);
  assert.equal(routineScopeError("group", "workspace", { allowedWorkspaceIds: [] }, {}), null);
  assert.equal(
    routineScopeError("group", "workspace", { allowedWorkspaceIds: [], restrictWorkspaces: true }, {}),
    "小组没有此工作区的执行权限",
  );
});

test("scope checks cover agents, projects and inherited project directories", () => {
  const group = { allowedWorkspaceIds: ["allowed"] };
  assert.equal(
    routineScopeError("group", null, group, undefined, { agentId: "agent", agent: {} }),
    "例行任务执行者只能选择小组或单个 Agent",
  );
  assert.equal(
    routineScopeError(null, null, undefined, undefined, { projectId: "project" }),
    "定时任务的所属项目已移除",
  );
  assert.equal(
    routineScopeError(null, null, undefined, undefined, { projectId: "project", project: { archived: true } }),
    "定时任务的所属项目已归档",
  );
  assert.equal(
    routineScopeError(null, null, undefined, undefined, { agentId: "agent" }),
    "定时任务的 Agent 已移除",
  );
  assert.equal(routineScopeError(null, null, undefined, undefined, { agentId: "agent", agent: {} }), null);

  // The project directory is inherited for the group permission check even
  // when no explicit workspace is selected.
  assert.equal(
    routineScopeError("group", null, group, undefined, { projectId: "project", project: { workspaceId: "denied" } }),
    "小组没有此工作区的执行权限",
  );
  assert.equal(
    routineScopeError("group", null, group, undefined, { projectId: "project", project: { workspaceId: "allowed" } }),
    null,
  );
  assert.equal(
    routineScopeError(null, null, undefined, undefined, { projectId: "project", project: { workspaceId: "allowed" } }),
    null,
  );
});

test("nextWeekdayAt returns the next local wall time strictly after now", () => {
  const fridayNoon = Date.parse("2026-12-04T12:00:00Z");
  assert.equal(nextWeekdayAt(1, 9, 0, "UTC", fridayNoon), "2026-12-07T09:00");
  assert.equal(nextWeekdayAt(5, 13, 0, "UTC", fridayNoon), "2026-12-04T13:00");
  assert.equal(nextWeekdayAt(5, 11, 0, "UTC", fridayNoon), "2026-12-11T11:00");
  assert.equal(nextWeekdayAt(7, 9, 0, "UTC", fridayNoon), "2026-12-06T09:00");
  assert.equal(nextWeekdayAt(1, 9, 0, "Asia/Shanghai", fridayNoon), "2026-12-07T09:00");
  assert.equal(nextWeekdayAt(0, 9, 0, "UTC", fridayNoon), "");
  assert.equal(nextWeekdayAt(1, 9, 0, "Mars/Olympus", fridayNoon), "");
});

test("nextWeekdayAt skips spring clock gaps and keeps the first fall fold", () => {
  const saturday = Date.parse("2027-03-13T12:00:00Z");
  assert.equal(
    nextWeekdayAt(7, 2, 30, "America/New_York", saturday),
    "2027-03-21T02:30",
  );
  const beforeFold = Date.parse("2027-11-06T12:00:00Z");
  assert.equal(
    nextWeekdayAt(7, 1, 30, "America/New_York", beforeFold),
    "2027-11-07T01:30",
  );
});

test("the weekly review template targets the next Monday at nine", (context) => {
  context.mock.method(Date, "now", () => now);
  const template = weeklyReviewRoutineTemplate("UTC");
  assert.equal(template.title, "周回顾");
  assert.equal(template.cadence, "weekly");
  assert.equal(template.timezone, "UTC");
  assert.equal(template.firstRunAt, "2026-12-07T09:00:00.000Z");
  assert.match(template.prompt, /过去 7 天/);
  assert.doesNotMatch(template.prompt, /remember|report_progress/);
});
