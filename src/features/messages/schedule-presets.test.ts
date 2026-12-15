import { expect, it } from "vitest";
import { schedulePresets } from "./schedule-presets";

it("suggests an hour, a day and a week from now, to the minute", () => {
  // Thursday 1:36:40 PM.
  const now = new Date(2026, 5, 11, 13, 36, 40);
  const presets = schedulePresets(now, 120 * 86_400);
  expect(presets.map(({ label }) => label)).toEqual([
    "In 1 hour",
    "Tomorrow",
    "In 1 week",
  ]);
  expect(presets.map(({ at }) => new Date(at * 1000))).toEqual([
    new Date(2026, 5, 11, 14, 36),
    new Date(2026, 5, 12, 13, 36),
    new Date(2026, 5, 18, 13, 36),
  ]);
});

it("keeps the time of day across a daylight-saving change", () => {
  // In a zone that changes: CI runs in UTC, which never does.
  const zone = process.env.TZ;
  process.env.TZ = "America/New_York";
  try {
    // Daylight saving ends there on Sunday, November 1, 2026.
    const now = new Date(2026, 9, 31, 9, 15);
    const [, tomorrow, week] = schedulePresets(now, 120 * 86_400);
    expect(new Date((tomorrow?.at ?? 0) * 1000).getHours()).toBe(9);
    expect(new Date((week?.at ?? 0) * 1000).getHours()).toBe(9);
  } finally {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  }
});

it("leaves out suggestions past the furthest the relay accepts", () => {
  const now = new Date(2026, 5, 11, 13, 36);
  expect(schedulePresets(now, 2 * 86_400).map(({ label }) => label)).toEqual([
    "In 1 hour",
    "Tomorrow",
  ]);
  expect(schedulePresets(now, 30 * 60)).toEqual([]);
});
