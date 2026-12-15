/** Send-later suggestions, each a step from now that reads the same at any
 * hour: an hour, a day or a week later, at this minute. Reminders keep their
 * own presets. */
export type SchedulePreset = Readonly<{
  /** How far ahead it lands: "In 1 hour", "Tomorrow", "In 1 week". */
  label: string;
  /** Unix seconds. */
  at: number;
  /** The clock time, with its weekday or date when it isn't today. */
  hint: string;
}>;

const timeOf = (date: Date) =>
  date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

/** `now` moved by whole days on the wall clock, so a daylight-saving change
 * keeps the time of day. */
function daysLater(now: Date, days: number) {
  const date = new Date(now);
  date.setDate(date.getDate() + days);
  return date;
}

/** Up to three suggestions for `now`, soonest first, each within `maxAhead`
 * seconds: in an hour, this time tomorrow and this time next week. */
export function schedulePresets(now: Date, maxAhead: number): SchedulePreset[] {
  // Whole minutes, so the hint shows the exact time it sends.
  const base = new Date(now);
  base.setSeconds(0, 0);
  const hour = new Date(base.getTime() + 60 * 60_000);
  const tomorrow = daysLater(base, 1);
  const week = daysLater(base, 7);
  const presets = [
    { label: "In 1 hour", date: hour, hint: timeOf(hour) },
    {
      label: "Tomorrow",
      date: tomorrow,
      // The weekday shows a Friday's "tomorrow" is Saturday.
      hint: `${tomorrow.toLocaleDateString([], { weekday: "short" })} ${timeOf(tomorrow)}`,
    },
    {
      label: "In 1 week",
      date: week,
      hint: `${week.toLocaleDateString([], { month: "short", day: "numeric" })}, ${timeOf(week)}`,
    },
  ];
  const limit = now.getTime() + maxAhead * 1000;
  return presets
    .filter(({ date }) => date.getTime() <= limit)
    .map(({ label, date, hint }) => ({
      label,
      at: Math.floor(date.getTime() / 1000),
      hint,
    }));
}
