import type { Routine } from "../protocol";

export const cadenceLabel: Record<Routine["cadence"], string> = {
  once: "一次",
  daily: "每天",
  weekly: "每周",
};

/** Value for a datetime-local input in the device's current time zone. */
export function localDateTimeInput(date: Date): string {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

export function inOneHour(): string {
  return localDateTimeInput(new Date(Date.now() + 60 * 60_000));
}

export function futureInstant(local: string): string | null {
  const date = new Date(local);
  // A clock change can make a local time nonexistent. Date would silently move it forward.
  if (!(date.getTime() > Date.now()) || localDateTimeInput(date) !== local) return null;
  return date.toISOString();
}

export function routineTiming(local: string, cadence: Routine["cadence"], original?: Routine) {
  if (original && cadence === original.cadence && local === localDateTimeInput(new Date(original.firstRunAt))) {
    // Preserve the exact instant and original time zone when editing just the instructions or assignment.
    return { firstRunAt: original.firstRunAt, timezone: original.timezone };
  }
  const firstRunAt = futureInstant(local);
  return firstRunAt ? { firstRunAt, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone } : null;
}
