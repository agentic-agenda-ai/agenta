import type { Agent, Group, Project, Routine, Workspace } from "../protocol";

export const cadenceLabel: Record<Routine["cadence"], string> = {
  once: "一次",
  daily: "每天",
  weekly: "每周",
};

const minute = 60_000;
const hour = 60 * minute;

export function deviceTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

function wallClockFormatter(timeZone: string): Intl.DateTimeFormat | null {
  // The daemon accepts named IANA zones. Intl also accepts numeric offsets.
  if (!/^[A-Za-z]/.test(timeZone)) return null;
  try {
    return new Intl.DateTimeFormat("en", {
      timeZone, calendar: "iso8601", numberingSystem: "latn", hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
  } catch {
    return null;
  }
}

function wallClockAt(instant: number, formatter: Intl.DateTimeFormat): string {
  const parts = Object.fromEntries(formatter.formatToParts(instant).map(({ type, value }) => [type, value]));
  return `${parts.year.padStart(4, "0")}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`;
}

/** Value for a datetime-local input in the requested time zone. */
export function localDateTimeInput(date: Date, timezone = deviceTimeZone()): string {
  const formatter = wallClockFormatter(timezone);
  return formatter && Number.isFinite(date.getTime()) ? wallClockAt(date.getTime(), formatter).slice(0, 16) : "";
}

export function inOneHour(timezone = deviceTimeZone()): string {
  const intended = Math.floor((Date.now() + hour) / minute) * minute;
  const local = localDateTimeInput(new Date(intended), timezone);
  const timing = routineTiming(local, timezone, "once", undefined, -Infinity);
  if ("error" in timing || !timing.ambiguous) return local;
  const overlap = intended - Date.parse(timing.firstRunAt);
  // A default in the second occurrence would round-trip to the earlier one.
  return overlap > 0 ? localDateTimeInput(new Date(intended + overlap), timezone) : local;
}

export type ScheduleTimeError = "zone" | "invalid" | "gap" | "past";

export function routineTiming(local: string, timezone: string, cadence: Routine["cadence"], original?: Routine, now = Date.now()):
  { firstRunAt: string; timezone: string; ambiguous: boolean } | { error: ScheduleTimeError } {
  const zone = timezone.trim();
  const formatter = wallClockFormatter(zone);
  if (!formatter) return { error: "zone" };
  const storedZone = zone === original?.timezone ? zone : formatter.resolvedOptions().timeZone;
  if (original && cadence === original.cadence && zone === original.timezone && local &&
    local === localDateTimeInput(new Date(original.firstRunAt), zone)) {
    // An edit to the instructions must preserve the original instant, including seconds or a later DST fold.
    return { firstRunAt: original.firstRunAt, timezone: storedZone, ambiguous: false };
  }

  const wallClock = `${local}:00`;
  const wall = new Date(`${wallClock}Z`);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(local) || local.startsWith("0000-") ||
    !Number.isFinite(wall.getTime()) || wall.toISOString().slice(0, 16) !== local) return { error: "invalid" };

  // Probe offsets on both sides of a clock change and keep only exact wall-clock matches.
  const offsets = new Set([-24 * hour, 0, 24 * hour].map((delta) => {
    const sample = wall.getTime() + delta;
    return Date.parse(`${wallClockAt(sample, formatter)}Z`) - sample;
  }));
  const matches = [...offsets].map((offset) => wall.getTime() - offset)
    .filter((instant) => Number.isFinite(instant) && wallClockAt(instant, formatter) === wallClock);
  if (!matches.length) return { error: "gap" };
  const firstRun = Math.min(...matches);
  if (firstRun <= now) return { error: "past" };
  return { firstRunAt: new Date(firstRun).toISOString(), timezone: storedZone, ambiguous: matches.length > 1 };
}

export function futureInstant(local: string): string | null {
  const timing = routineTiming(local, deviceTimeZone(), "once");
  return "error" in timing ? null : timing.firstRunAt;
}

export function routinePhase(routine: Routine, now: number) {
  if (routine.enabled && routine.nextRunAt) return Date.parse(routine.nextRunAt) <= now ? "due" : "scheduled";
  if (routine.cadence === "once") {
    const first = Date.parse(routine.firstRunAt);
    if (routine.lastRunAt && Date.parse(routine.lastRunAt) >= first) return "triggered";
    if (first <= now) return "missed";
  }
  return "paused";
}

export type RoutineScopeOptions = {
  agentId?: string | null;
  agent?: Agent;
  projectId?: string | null;
  project?: Project;
};

export function routineScopeError(
  groupId: string | null,
  workspaceId: string | null,
  group?: Group,
  workspace?: Workspace,
  options?: RoutineScopeOptions,
) {
  if (groupId && options?.agentId) return "例行任务执行者只能选择小组或单个 Agent";
  if (options?.projectId && !options.project) return "定时任务的所属项目已移除";
  if (options?.project?.archived) return "定时任务的所属项目已归档";
  if (workspaceId && !workspace) return "定时任务的工作区已移除";
  if (groupId && !group) return "定时任务的小组已移除";
  if (groupId && group?.archived) return "定时任务的小组已归档";
  const effectiveWorkspaceId = workspaceId || options?.project?.workspaceId || null;
  if (
    effectiveWorkspaceId
    && group
    && (group.restrictWorkspaces || group.allowedWorkspaceIds.length > 0)
    && !group.allowedWorkspaceIds.includes(effectiveWorkspaceId)
  ) {
    return "小组没有此工作区的执行权限";
  }
  if (options?.agentId && !options.agent) return "定时任务的 Agent 已移除";
  if (options?.agentId && options.agent?.archived) return "定时任务的 Agent 已归档";
  return null;
}

const day = 24 * hour;

/**
 * The next local occurrence of a weekday and wall-clock time, strictly after
 * `now`. A nonexistent wall time (spring DST gap) moves to the following week
 * instead of silently firing at a different hour.
 */
export function nextWeekdayAt(
  weekday: number,
  hourOfDay: number,
  minuteOfHour = 0,
  timezone = deviceTimeZone(),
  now = Date.now(),
): string {
  const formatter = wallClockFormatter(timezone.trim());
  if (!formatter || weekday < 1 || weekday > 7 || hourOfDay < 0 || hourOfDay > 23 || minuteOfHour < 0 || minuteOfHour > 59) {
    return "";
  }
  const parts = Object.fromEntries(formatter.formatToParts(now).map(({ type, value }) => [type, value]));
  const today = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day));
  const currentWeekday = ((new Date(today).getUTCDay() + 6) % 7) + 1;
  let daysAhead = (weekday - currentWeekday + 7) % 7;
  const wallTime = `${String(hourOfDay).padStart(2, "0")}:${String(minuteOfHour).padStart(2, "0")}`;
  for (let attempt = 0; attempt < 8; attempt += 1, daysAhead += 7) {
    const date = new Date(today + daysAhead * day).toISOString().slice(0, 10);
    const local = `${date}T${wallTime}`;
    const timing = routineTiming(local, timezone, "once", undefined, now);
    if (!("error" in timing)) return local;
    if (timing.error === "zone" || timing.error === "invalid") return "";
  }
  return "";
}

export type RoutinePreset = {
  title: string;
  prompt: string;
  cadence: Routine["cadence"];
  firstRunAt: string;
  timezone: string;
};

export const WEEKLY_REVIEW_PROMPT = "回顾过去 7 天：列出已完成的事项和它们带来的结果，标出仍在进行中的工作和下一步，指出遇到的阻塞、风险以及需要我决定的问题。对照本周目标检查进度，说明哪些目标已完成、哪些偏离了计划。最后给出下周最重要的 3 件事，并只引用能核实的事实，不确定的地方明确标注。";

export function weeklyReviewRoutineTemplate(timezone = deviceTimeZone()): RoutinePreset {
  const now = Date.now();
  const local = nextWeekdayAt(1, 9, 0, timezone, now);
  const timing = routineTiming(local, timezone, "weekly", undefined, now);
  return {
    title: "周回顾",
    prompt: WEEKLY_REVIEW_PROMPT,
    cadence: "weekly",
    firstRunAt: "firstRunAt" in timing ? timing.firstRunAt : new Date(now + 7 * day).toISOString(),
    timezone: "firstRunAt" in timing ? timing.timezone : timezone,
  };
}
