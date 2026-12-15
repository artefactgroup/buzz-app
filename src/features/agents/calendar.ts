export const WEEKDAYS = [
  "sun",
  "mon",
  "tue",
  "wed",
  "thu",
  "fri",
  "sat",
] as const;
export type Weekday = (typeof WEEKDAYS)[number];

/** Local wall-clock recurrence: every day, or only on `days`, at `time` in `time_zone`. */
export type CalendarSchedule = Readonly<{
  time: string;
  days?: readonly Weekday[];
  time_zone: string;
}>;

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DAY_MS = 86_400_000;
const formats = new Map<string, Intl.DateTimeFormat>();

function format(timeZone: string) {
  let found = formats.get(timeZone);
  if (!found) {
    found = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    formats.set(timeZone, found);
  }
  return found;
}

/** The wall clock in `timeZone` at `ms`, read as if it were UTC. */
function wallClock(ms: number, timeZone: string) {
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((found) => found.type === type)?.value);
  const parts = format(timeZone).formatToParts(ms);
  return Date.UTC(
    part("year"),
    part("month") - 1,
    part("day"),
    part("hour"),
    part("minute"),
    part("second"),
  );
}
const offset = (ms: number, timeZone: string) => wallClock(ms, timeZone) - ms;

/** The first instant whose wall clock reads `wall`; a time skipped by a
 * transition moves forward by the gap. */
function instant(wall: number, timeZone: string) {
  const before = wall - offset(wall - DAY_MS, timeZone);
  const after = wall - offset(wall + DAY_MS, timeZone);
  const valid = [before, after].filter(
    (ms) => wallClock(ms, timeZone) === wall,
  );
  return valid.length ? Math.min(...valid) : before;
}

export function validTimeZone(timeZone: string) {
  try {
    format(timeZone);
    return true;
  } catch {
    return false;
  }
}
/** Whether `timeZone` is an IANA name or link spelled as in the database,
 * as NIP-AP requires on the relay. `validTimeZone` stays looser, because
 * Stable stored what Intl accepts locally (offsets, any case).
 * Intl gives no list of every link, so this rejects a value that differs
 * from Intl's resolved name only by case. A wrongly cased link that Intl
 * rewrites to another name (e.g. `us/eastern`) still passes. No IANA name
 * starts with `+` or `-`, so a value that does is an offset. */
export function ianaTimeZone(timeZone: string) {
  if (/^[+-]/.test(timeZone) || !validTimeZone(timeZone)) return false;
  const resolved = format(timeZone).resolvedOptions().timeZone;
  return (
    resolved === timeZone || resolved.toLowerCase() !== timeZone.toLowerCase()
  );
}
export const validTime = (time: string) => TIME.test(time);

/** The first occurrence strictly after `after` (Unix seconds). */
export function nextCalendarOccurrence(
  schedule: CalendarSchedule,
  after: number,
) {
  const [, hours, minutes] = TIME.exec(schedule.time) ?? [];
  const today = new Date(wallClock(after * 1000, schedule.time_zone));
  // A time skipped at midnight moves into the next date, so the previous
  // date's occurrence can still be ahead.
  for (let day = -1; day <= 8; day++) {
    const date = Date.UTC(
      today.getUTCFullYear(),
      today.getUTCMonth(),
      today.getUTCDate() + day,
      Number(hours),
      Number(minutes),
    );
    const weekday = WEEKDAYS[new Date(date).getUTCDay()] as Weekday;
    if (schedule.days && !schedule.days.includes(weekday)) continue;
    const at = Math.floor(instant(date, schedule.time_zone) / 1000);
    if (at > after) return at;
  }
  throw new Error("A calendar schedule has no occurrence within a week");
}

/** Whether two schedules name the same times: `days` is a set, and absent
 * means every day, so a writer's order or spelling of it changes nothing. */
export const sameSchedule = (
  a: CalendarSchedule | undefined,
  b: CalendarSchedule | undefined,
) =>
  a === b ||
  (!!a &&
    !!b &&
    a.time === b.time &&
    a.time_zone === b.time_zone &&
    runsOn(a) === runsOn(b));
const runsOn = (schedule: CalendarSchedule) =>
  WEEKDAYS.filter(
    (day) => !schedule.days || schedule.days.includes(day),
  ).join();

export function describeCalendar(schedule: CalendarSchedule) {
  const days =
    !schedule.days || schedule.days.length === 7
      ? "Daily"
      : WEEKDAYS.filter((day) => schedule.days?.includes(day))
          .map((day) => day.charAt(0).toUpperCase() + day.slice(1))
          .join(", ");
  return `${days} at ${schedule.time} (${schedule.time_zone})`;
}
