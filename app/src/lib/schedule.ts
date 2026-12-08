import type { Group, Routine, Workspace } from "../protocol";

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

export function routineScopeError(groupId: string | null, workspaceId: string | null, group?: Group, workspace?: Workspace) {
  if (workspaceId && !workspace) return "定时任务的工作区已移除";
  if (groupId && !group) return "定时任务的小组已移除";
  if (
    workspaceId
    && group
    && (group.restrictWorkspaces || group.allowedWorkspaceIds.length > 0)
    && !group.allowedWorkspaceIds.includes(workspaceId)
  ) {
    return "小组没有此工作区的执行权限";
  }
  return null;
}
