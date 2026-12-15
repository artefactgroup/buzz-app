import { expect, it } from "vitest";
import { hostedAttention } from "./attention";

const interest = { type: "interest", instructions: "Post the digest." };
const timer = {
  type: "timer",
  interest_id: "digest",
  prompt: "Post it.",
  enabled: true,
  armed_at: 1_767_225_600,
  interval_secs: 86_400,
  max_occurrences: null,
  expires_at: null,
};

const SCHEMA = "agent-attention/v1";
const row = (slug: string, value: unknown, schema = SCHEMA) => ({
  slug,
  schema,
  value_json: JSON.stringify({ schema, slug, value }),
});

const skip = (slug: string, value: unknown, problem: string) => ({
  slug,
  value,
  modifiedAt: 0,
  problem,
});

it("reads Builderlab's attention, keeping objects that fail their checks as skipped", () => {
  const { interval_secs: _, ...rest } = timer;
  const calendar = {
    ...rest,
    schedule: { time: "09:00", time_zone: "America/New_York" },
  };
  expect(
    hostedAttention({
      shown: true,
      objects: [
        row("interest/digest", interest),
        {
          ...row("watch/daily", timer),
          // Proto JSON sends int64 as a string.
          timer_status: {
            status: "armed",
            used: "2",
            next_due_at: "1767398400000",
          },
        },
        row("watch/bad", { type: "nope" }),
        { slug: "watch/broken", schema: SCHEMA, value_json: "{" },
        // A schema this app doesn't know.
        row("watch/future", timer, "agent-attention/v9"),
        // A calendar timer under v1, which the relay reader skips too.
        row("watch/v1-calendar", calendar),
        // The two schemas must agree.
        { ...row("watch/mismatch", timer), schema: "agent-attention/v2" },
        // The record must name the row's slug.
        { ...row("watch/other", timer), slug: "watch/elsewhere" },
        // An Interest that fails its checks takes its watch down with it.
        row("interest/p", { ...interest, paused: "yes" }),
        row("watch/of-p", { ...timer, interest_id: "p" }),

        // A bare value, without the record envelope.
        {
          slug: "watch/bare",
          schema: SCHEMA,
          value_json: JSON.stringify(timer),
        },
      ],
    }),
  ).toEqual({
    shown: true,
    attention: {
      "interest/digest": {
        slug: "interest/digest",
        value: interest,
        modifiedAt: 0,
      },
      "watch/daily": { slug: "watch/daily", value: timer, modifiedAt: 0 },
    },
    skipped: {
      "watch/bad": {
        ...skip("watch/bad", { type: "nope" }, ""),
        problem: expect.any(String),
      },
      "watch/broken": skip("watch/broken", "{", "Record content is not JSON"),
      "watch/future": skip(
        "watch/future",
        timer,
        "Unknown schema agent-attention/v9",
      ),
      "watch/v1-calendar": skip(
        "watch/v1-calendar",
        calendar,
        "Calendar timers are not part of agent-attention/v1",
      ),
      "watch/mismatch": skip(
        "watch/mismatch",
        timer,
        "Record schema does not match its row",
      ),
      "watch/elsewhere": skip(
        "watch/elsewhere",
        timer,
        "Record identity does not match its slug",
      ),
      "watch/bare": skip(
        "watch/bare",
        JSON.stringify(timer),
        "Record identity does not match its slug",
      ),
      "interest/p": {
        ...skip("interest/p", { ...interest, paused: "yes" }, ""),
        problem: expect.any(String),
      },
      "watch/of-p": skip(
        "watch/of-p",
        { ...timer, interest_id: "p" },
        "Its Interest interest/p is skipped",
      ),
    },
    timers: {
      "watch/daily": {
        armedAt: 1_767_225_600,
        nextDue: 1_767_398_400,
        used: 2,
      },
    },
  });
});

it("keeps the first 250 Interests by slug and skips the rest", () => {
  const slugs = Array.from(
    { length: 251 },
    (_, n) => `interest/i${String(n).padStart(3, "0")}`,
  );
  const { attention, skipped } = hostedAttention({
    shown: true,
    objects: slugs.map((slug) => row(slug, interest)),
  }) as { attention: object; skipped: Record<string, { problem: string }> };
  expect(Object.keys(attention)).toHaveLength(250);
  expect(skipped["interest/i250"]?.problem).toBe(
    "Over the limit of 250 Interests",
  );
});

it("reads whether Builderlab shows attention", () => {
  expect(hostedAttention({})).toEqual({ shown: false });
  expect(hostedAttention({ shown: false, objects: [] })).toEqual({
    shown: false,
  });
  expect(() => hostedAttention({ shown: true, objects: {} })).toThrow(
    "Builderlab returned invalid attention.",
  );
});
