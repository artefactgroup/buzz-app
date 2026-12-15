import { describe, expect, it, vi } from "vitest";
import type { Reminder } from "../../features/relay/reminders";
import {
  MAX_DELAY_MS,
  closedForMessage,
  completedItems,
  TIME_PRESETS,
  countDue,
  dueDateLabel,
  dueLabel,
  dueSince,
  isDue,
  navigableTarget,
  nextDelay,
  nowSeconds,
  savedForMessages,
  presetHint,
  savedCounts,
  savedGroups,
  shiftedFrom,
  shortNote,
  todayDateString,
} from "./model";

const reminder = ({
  id = "r",
  notBefore,
  status = "pending",
  target,
  label,
  createdAt = 0,
}: Partial<Reminder>): Reminder => ({
  id,
  eventId: `${id}-evt`,
  createdAt,
  status,
  ...(notBefore !== undefined ? { notBefore } : {}),
  ...(target ? { target } : {}),
  ...(label ? { label } : {}),
});
const NOW = 1000;
const target = (eventId = "e", channelId = "c") => ({
  eventId,
  channelId,
  preview: "hi",
  authorPubkey: "a",
});

describe("due reminders", () => {
  it("counts only pending reminders at or before now", () => {
    expect(isDue(reminder({ notBefore: NOW }), NOW)).toBe(true);
    expect(isDue(reminder({ notBefore: NOW + 1 }), NOW)).toBe(false);
    expect(isDue(reminder({ notBefore: NOW - 1, status: "done" }), NOW)).toBe(
      false,
    );
    expect(isDue(reminder({}), NOW)).toBe(false);
    const list = [
      reminder({ id: "a", notBefore: NOW - 1 }),
      reminder({ id: "b", notBefore: NOW }),
      reminder({ id: "c", notBefore: NOW + 1 }),
      reminder({ id: "d", notBefore: NOW - 1, status: "done" }),
      reminder({ id: "e", notBefore: NOW - 1, status: "cancelled" }),
    ];
    expect(countDue(list, NOW)).toBe(2);
    expect(countDue([], NOW)).toBe(0);
  });

  it("notifies only reminders that crossed (watermark, now]", () => {
    const list = [
      reminder({ id: "at-watermark", notBefore: 900 }),
      reminder({ id: "inside", notBefore: 950 }),
      reminder({ id: "at-now", notBefore: NOW }),
      reminder({ id: "future", notBefore: NOW + 1 }),
      reminder({ id: "done", notBefore: 950, status: "done" }),
      reminder({ id: "cancelled", notBefore: 950, status: "cancelled" }),
      reminder({ id: "undated" }),
    ];
    expect(dueSince(list, 900, NOW).map((r) => r.id)).toEqual([
      "inside",
      "at-now",
    ]);
    expect(dueSince(list, NOW, NOW)).toEqual([]);
  });

  it("schedules the next pending due time and caps long delays", () => {
    expect(
      nextDelay(
        [
          reminder({ id: "a", notBefore: NOW + 30 }),
          reminder({ id: "b", notBefore: NOW + 10 }),
          reminder({ id: "c", notBefore: NOW + 5, status: "done" }),
          reminder({ id: "d", notBefore: NOW - 5 }),
        ],
        NOW,
      ),
    ).toBe(10_000);
    expect(nextDelay([reminder({ notBefore: NOW + 60 * 86_400 })], NOW)).toBe(
      MAX_DELAY_MS,
    );
    expect(nextDelay([reminder({ notBefore: NOW - 1 })], NOW)).toBeUndefined();
  });
});

describe("saved groups", () => {
  const items = [
    reminder({ id: "later", notBefore: 3000, label: "to-do" }),
    reminder({ id: "zero", notBefore: 0, label: "keep" }),
    reminder({ id: "overdue", notBefore: 500, label: "to-do" }),
    reminder({ id: "undated-old", createdAt: 1, label: "keep" }),
    reminder({ id: "undated-new", createdAt: 2 }),
    reminder({ id: "custom", createdAt: 3, label: "travel" }),
    reminder({ id: "done", status: "done", createdAt: 1, label: "to-do" }),
    reminder({ id: "dismissed", status: "cancelled", createdAt: 2 }),
  ];
  const ids = (filter: string) =>
    savedGroups(items, NOW, filter).map((g) => [
      g.label,
      g.reminders.map((r) => r.id),
    ]);

  it("puts due items first, then scheduled, then undated newest first", () => {
    expect(ids("all")).toEqual([
      ["Due now", ["zero", "overdue"]],
      ["Later", ["later", "custom", "undated-new", "undated-old"]],
    ]);
  });

  it("filters by label, leaving unlabeled and unknown labels under All only", () => {
    expect(ids("to-do")).toEqual([
      ["Due now", ["overdue"]],
      ["Later", ["later"]],
    ]);
    expect(ids("keep")).toEqual([
      ["Due now", ["zero"]],
      ["Later", ["undated-old"]],
    ]);
    expect(savedCounts(items)).toEqual({
      all: 6,
      "to-do": 2,
      "follow-up": 0,
      keep: 2,
      completed: 2,
    });
  });

  it("lists done and dismissed items under Completed, newest first", () => {
    expect(ids("completed")).toEqual([["Completed", ["dismissed", "done"]]]);
    expect(savedGroups([], NOW, "all")).toEqual([]);
  });

  it("keeps one Completed entry per message, and none once it is saved again", () => {
    const closes = [
      reminder({
        id: "old",
        status: "done",
        createdAt: 1,
        target: target("m"),
      }),
      reminder({
        id: "new",
        status: "cancelled",
        createdAt: 2,
        target: target("m"),
      }),
      reminder({
        id: "other",
        status: "done",
        createdAt: 3,
        target: target("n"),
      }),
    ];
    const state = {
      status: "ready",
      hydrated: true,
      reminders: closes,
    } as const;
    expect(completedItems(closes).map((r) => r.id)).toEqual(["other", "new"]);
    expect(closedForMessage(state, "m")?.id).toBe("new");
    const reopened = [
      ...closes,
      reminder({ id: "again", createdAt: 4, target: target("n") }),
    ];
    expect(completedItems(reopened).map((r) => r.id)).toEqual(["new"]);
    expect(savedCounts(reopened).completed).toBe(1);
  });
});

describe("reminder targets", () => {
  it("opens only targets with a channel and message", () => {
    expect(navigableTarget(reminder({ target: target() }))).toEqual(target());
    expect(navigableTarget(reminder({}))).toBeUndefined();
    expect(
      navigableTarget(reminder({ target: target("e", "") })),
    ).toBeUndefined();
    expect(
      navigableTarget(reminder({ target: target("", "c") })),
    ).toBeUndefined();
  });

  it("marks a message only while it is saved and pending, once per snapshot", () => {
    const state = {
      status: "ready" as const,
      hydrated: true,
      reminders: [
        reminder({ id: "a", target: target("m") }),
        reminder({ id: "b", target: target("d"), status: "done" }),
        reminder({ id: "c" }),
      ],
    };
    expect([...savedForMessages(state).keys()]).toEqual(["m"]);
    expect(savedForMessages(state)).toBe(savedForMessages(state));
  });
});

describe("time presets", () => {
  it("returns strictly future times matching their labels", () => {
    const before = nowSeconds();
    const at = Object.fromEntries(TIME_PRESETS.map((p) => [p.label, p.at()]));
    for (const value of Object.values(at))
      expect(value).toBeGreaterThan(before);
    expect(
      Math.abs((at["In 30 minutes"] ?? 0) - (before + 1800)),
    ).toBeLessThanOrEqual(2);
    expect(
      Math.abs((at["In 1 hour"] ?? 0) - (before + 3600)),
    ).toBeLessThanOrEqual(2);
    expect(
      Math.abs((at["In 3 hours"] ?? 0) - (before + 10_800)),
    ).toBeLessThanOrEqual(2);
    for (const label of ["Tomorrow at 9am", "Next Monday at 9am"]) {
      const date = new Date((at[label] ?? 0) * 1000);
      expect([date.getHours(), date.getMinutes()]).toEqual([9, 0]);
    }
    expect(new Date((at["Next Monday at 9am"] ?? 0) * 1000).getDay()).toBe(1);
  });

  it("names today as a zero-padded local date", () => {
    try {
      vi.useFakeTimers({ toFake: ["Date"], now: new Date(2030, 0, 5, 23, 30) });
      expect(todayDateString()).toBe("2030-01-05");
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a custom time moved by the spring-forward gap", () => {
    const zone = process.env.TZ;
    process.env.TZ = "America/Los_Angeles";
    try {
      const local = (time: string) =>
        Math.floor(new Date(`2099-03-08T${time}`).getTime() / 1000);
      expect(shiftedFrom("02:30", local("02:30"))).toBe(true);
      expect(shiftedFrom("04:30", local("04:30"))).toBe(false);
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });
});

describe("dueLabel", () => {
  const at = (date: Date) => Math.floor(date.getTime() / 1000);
  const base = new Date(2026, 9, 13, 12, 0);
  const time = (date: Date) =>
    date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

  it("counts overdue reminders back from now", () => {
    expect(dueLabel(at(base) - 2 * 3600, at(base))).toBe(
      "Overdue · 2 hours ago",
    );
  });

  it("keeps the scheduled time and an unambiguous date for overdue reminders", () => {
    const earlier = new Date(2026, 9, 13, 10, 0);
    const yesterday = new Date(2026, 9, 12, 9, 0);
    const old = new Date(2025, 9, 1, 9, 0);
    expect(dueDateLabel(at(earlier), at(base))).toBe(
      `Today at ${time(earlier)}`,
    );
    expect(dueDateLabel(at(yesterday), at(base))).toBe(
      `Yesterday at ${time(yesterday)}`,
    );
    expect(dueDateLabel(at(old), at(base))).toBe(
      `${old.toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" })} at ${time(old)}`,
    );
  });

  it("names today, tomorrow, this week and later dates", () => {
    const later = (days: number, hours: number) => {
      const date = new Date(base);
      date.setDate(date.getDate() + days);
      date.setHours(hours, 0, 0, 0);
      return date;
    };
    const today = later(0, 15);
    const tomorrow = later(1, 9);
    const friday = later(3, 9);
    const nextMonth = later(20, 9);
    expect(dueLabel(at(today), at(base))).toBe(`Today at ${time(today)}`);
    expect(dueLabel(at(tomorrow), at(base))).toBe(
      `Tomorrow at ${time(tomorrow)}`,
    );
    expect(dueLabel(at(friday), at(base))).toBe(
      `${friday.toLocaleDateString([], { weekday: "long" })} at ${time(friday)}`,
    );
    expect(dueLabel(at(nextMonth), at(base))).toBe(
      `${nextMonth.toLocaleDateString([], { month: "short", day: "numeric" })} at ${time(nextMonth)}`,
    );
  });

  it("labels a later year's date with its year", () => {
    const december = new Date(2026, 11, 28, 12, 0);
    const january = new Date(2027, 0, 10, 9, 0);
    expect(dueLabel(at(january), at(december))).toBe(
      `${january.toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" })} at ${time(january)}`,
    );
  });

  it("hints a preset's time, with its weekday once past midnight", () => {
    const late = new Date(2026, 9, 13, 22, 0);
    const soon = new Date(late.getTime() + 3600_000);
    const afterMidnight = new Date(late.getTime() + 3 * 3600_000);
    expect(presetHint(at(soon), at(late))).toBe(time(soon));
    expect(presetHint(at(afterMidnight), at(late))).toBe(
      `${afterMidnight.toLocaleDateString([], { weekday: "short" })} ${time(afterMidnight)}`,
    );
  });
});

describe("shortNote", () => {
  it("keeps a note of up to 200 characters", () => {
    expect(shortNote("x".repeat(200))).toBe("x".repeat(200));
  });

  it("cuts a longer note at 200 code points and adds an ellipsis", () => {
    expect(shortNote(`${"x".repeat(199)} tail`)).toBe(`${"x".repeat(199)}…`);
    expect(shortNote("👍".repeat(201))).toBe(`${"👍".repeat(200)}…`);
  });
});
